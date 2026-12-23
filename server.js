const { stopRelay } = require("./lib/relay"); // first: sets addresses the other modules read
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const express = require("express");
const compression = require("compression");
const multer = require("multer");

const { getCopy, withLang } = require("./lib/i18n");
const { db, rootDir, uploadDir, getMetaInt, incrementMeta } = require("./lib/store");
const {
  allow, canManage, clearSessionCookie, clientIp, getUser, guestKey, hashPassword, isSameOrigin, login, rateLimit,
  safeEqual, setSessionCookie
} = require("./lib/security");
const {
  deleteOldRecordings, deleteVideo, finishing, getLive, getThumb, publicUrl, recoverRecordings, saveLiveClip, stopAllRelayStreams
} = require("./lib/broadcast");
const bandwidth = require("./lib/bandwidth");
const { LADDER, defaultHeights, getEncoder } = require("./lib/encoder");
const { pauseVideoWork, videoFiles, waitingVideos, workOnVideos } = require("./lib/media");
const { masterPlaylist, runs } = require("./lib/transcode");
const {
  activePoll, addCaps, attachLiveHub, broadcastMeter, broadcastToChannel, dropChannel, followersOf, kickUser, notifyUsers
} = require("./lib/liveHub");
const {
  SITE_URL, THEME_SCRIPT_HASH, VERSION, channelCard, chatColumn, escapeHtml, followButton, formatDate, formatDuration,
  getAllChannels, layout, livePlayer, notFound, parseTags, sortChannels, synth, translator, videoCard, withLiveInfo
} = require("./lib/views");
const social = require("./lib/social");

const PORT = Number(process.env.PORT || 3030);
const RTMP_PUBLIC_URL = process.env.RTMP_PUBLIC_URL || "";
const RELAY_HLS_URL = (process.env.RELAY_HLS_URL || "").replace(/\/$/, "");
const CLIP_UPLOAD_LIMIT_MB = Number(process.env.CLIP_UPLOAD_LIMIT_MB) || 250;
const ALLOW_SIGNUPS = process.env.ALLOW_SIGNUPS !== "false";
// When off, only admins can create channels and upload videos
const ALLOW_USER_CONTENT = process.env.ALLOW_USER_CONTENT === "true";
const MAX_CHANNELS_PER_USER = 3;
const SYNTH_PRESETS = {
  sejbo_tv: "Bouncing Sejbosejbo TV", sweat_rift: "Bottle Cap & Rift Radar",
  microwave_lab: "Dr. Mikrovalovka Lab", klet_radio: "Klet Bass Spectrum Visualizer"
};

const app = express();
const server = http.createServer(app);

app.disable("x-powered-by");
// Read the visitor address from X-Forwarded-For only when the proxy is on a private network
app.set("trust proxy", process.env.TRUST_PROXY || "loopback, linklocal, uniquelocal");
const wss = attachLiveHub(server, (req) => clientIp(req, app.get("trust proxy fn")));

const CSP = [
  "default-src 'self'",
  `script-src 'self' https://cdn.jsdelivr.net/npm/hls.js@1.5.17/ ${THEME_SCRIPT_HASH}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: https: http:",
  "connect-src 'self' ws: wss: https: http:",
  "worker-src 'self' blob:",
  "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'"
].join("; ");

app.use((req, res, next) => {
  res.set("Content-Security-Policy", CSP);
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !isSameOrigin(req)) {
    return res.status(403).json({ error: "Cross-site request blocked" });
  }
  if (req.query.lang === "en" || req.query.lang === "sl") {
    res.cookie("sejbolive_lang", req.query.lang, { maxAge: 365 * 86400000, sameSite: "lax" });
  }
  next();
});
app.use(compression());
app.use(express.urlencoded({ extended: false, limit: "100kb" }));
app.use(express.json({ limit: "1mb" }));
app.use("/public", express.static(path.join(rootDir, "public"), { maxAge: "1h" }));
app.use("/uploads", bandwidth.paceDownloads, express.static(uploadDir, {
  maxAge: "7d",
  // Visitor files must never run as a page on this site
  setHeaders: (res) => res.set("Content-Security-Policy", "default-src 'none'; media-src 'self'; sandbox")
}));

// Pages differ per visitor
app.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

function requireLogin(req, res, next) {
  if (getUser(req)) return next();
  if (req.method !== "GET") return res.status(401).json({ error: "Login required" });
  res.redirect(withLang(req, `/login?next=${encodeURIComponent(req.originalUrl)}`));
}

function requireAdmin(req, res, next) {
  requireLogin(req, res, () => {
    if (getUser(req).role === "admin") return next();
    res.status(403);
    message(req, res, "403", translator(req)("Admins only.", "Samo za administratorje."));
  });
}
app.use(["/studio", "/account", "/following", "/browse/create", "/videos/upload"], requireLogin);
app.use("/admin", requireAdmin);

// Express 4 does not catch rejected promises
const wrap = (handler) => (req, res, next) => handler(req, res, next).catch(next);

const findChannel = (slug) => db.prepare("SELECT * FROM channels WHERE slug = ?").get(String(slug || ""));
const findVideo = (id) => db.prepare("SELECT * FROM clips WHERE id = ? AND status = 'ready'").get(Number(id) || 0);
const canCreate = (user) => Boolean(user && (user.role === "admin" || ALLOW_USER_CONTENT));
const newStreamKey = () => `sejbo_live_${crypto.randomBytes(12).toString("hex")}`;
const text = (value, max) => String(value || "").trim().slice(0, max);

function canEditVideo(user, clip) {
  return Boolean(user && (user.role === "admin" || clip.user_id === user.id || canManage(user, findChannel(clip.channel_slug))));
}

function message(req, res, title, body) {
  res.send(layout({
    title, req,
    body: `<div class="brutal-box narrow"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>
      <a class="button btn-hot" href="/">${translator(req)("Back to the stream", "Nazaj na stream")}</a></div>`
  }));
}

function sectionHead(title, sub = "", action = "") {
  return `<div class="section-head"><div><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ""}</div>${action}</div>`;
}

const grid = (cards, empty) => (cards.length ? `<div class="grid-cards">${cards.join("")}</div>` : `<p class="empty-note">${empty}</p>`);

// --- LOGIN, SIGN-UP, ACCOUNT ------------------------------------------------
function safeNext(value) {
  const next = String(value || "");
  return /^\/(?![/\\])[^\s\\]*$/.test(next) && !/^\/(login|logout|register)/.test(next) ? next : "/";
}

function renderAuth(req, res, { mode, next, error = "", username = "" }) {
  const L = translator(req);
  const t = getCopy(req);
  const isLogin = mode === "login";
  const other = isLogin ? "register" : "login";
  const title = isLogin ? L("LOG IN", "PRIJAVA") : L("CREATE ACCOUNT", "USTVARI RAČUN");
  res.send(layout({
    title, req,
    body: `
    <div class="brutal-box narrow">
      <h1>${title}</h1>
      ${isLogin ? "" : `<p>${L("Follow channels, collect Bottle Caps and keep your name in chat.", "Spremljaj kanale, zbiraj zamaške in obdrži svoje ime v klepetu.")}</p>`}
      ${error ? `<p role="alert" class="form-error">${escapeHtml(error)}</p>` : ""}
      <form method="POST" action="${withLang(req, `/${mode}`)}" class="form-grid">
        <input type="hidden" name="next" value="${escapeHtml(next)}">
        <label><b>${L("Username", "Uporabniško ime")}</b><input type="text" name="username" required minlength="3" maxlength="20" pattern="[A-Za-z0-9_]+" autocomplete="username" value="${escapeHtml(username)}"></label>
        <label><b>${t.loginPassword}</b><input type="password" name="password" required ${isLogin ? "" : `minlength="8"`} maxlength="200" autocomplete="${isLogin ? "current" : "new"}-password"></label>
        <button type="submit" class="btn-pink">${title}</button>
      </form>
      ${ALLOW_SIGNUPS || !isLogin ? `<p><a href="${withLang(req, `/${other}?next=${encodeURIComponent(next)}`)}">${isLogin ? L("No account yet? Create one", "Še nimaš računa? Ustvari ga") : L("Already have an account? Log in", "Že imaš račun? Prijavi se")}</a></p>` : ""}
    </div>`
  }));
}

app.get("/login", (req, res) => {
  const next = safeNext(req.query.next);
  if (getUser(req)) return res.redirect(next);
  renderAuth(req, res, { mode: "login", next });
});

app.post("/login", wrap(async (req, res) => {
  const t = getCopy(req);
  const next = safeNext(req.body.next);
  const username = text(req.body.username, 20);
  const fail = (status, error) => renderAuth(req, res.status(status), { mode: "login", next, error, username });
  if (!allow(`login:${req.ip}`, 10, 15 * 60000)) return fail(429, t.loginTooMany);
  const user = await login(username, req.body.password || "");
  if (!user) return fail(401, t.loginWrong);
  if (user.banned) return fail(403, translator(req)("This account is blocked.", "Ta račun je blokiran."));
  setSessionCookie(req, res, user);
  res.redirect(303, next);
}));

app.get("/register", (req, res) => {
  if (!ALLOW_SIGNUPS) return notFound(req, res);
  if (getUser(req)) return res.redirect("/");
  renderAuth(req, res, { mode: "register", next: safeNext(req.query.next) });
});

const COLORS = ["#ff66cc", "#5fe3f0", "#ffe03d", "#c4f24a", "#ff7a2f"];
app.post("/register", wrap(async (req, res) => {
  if (!ALLOW_SIGNUPS) return notFound(req, res);
  const L = translator(req);
  const next = safeNext(req.body.next);
  const username = text(req.body.username, 21);
  const password = String(req.body.password || "");
  const fail = (status, error) => renderAuth(req, res.status(status), { mode: "register", next, error, username });
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return fail(400, L("Use 3 to 20 letters, numbers or _.", "Uporabi od 3 do 20 črk, številk ali _."));
  if (password.length < 8 || password.length > 200) return fail(400, L("The password needs at least 8 characters.", "Geslo naj ima vsaj 8 znakov."));
  if (!allow(`register:${req.ip}`, 5, 3600000)) return fail(429, L("Too many new accounts. Try again later.", "Preveč novih računov. Poskusi kasneje."));
  const hash = await hashPassword(password);
  const created = db.prepare("INSERT OR IGNORE INTO users (username, pass_hash, color, created_at) VALUES (?, ?, ?, ?)")
    .run(username, hash, COLORS[crypto.randomInt(COLORS.length)], new Date().toISOString());
  if (!created.changes) return fail(409, L("That name is taken.", "To ime je že zasedeno."));
  setSessionCookie(req, res, db.prepare("SELECT * FROM users WHERE id = ?").get(created.lastInsertRowid));
  res.redirect(303, next);
}));

app.post("/logout", (req, res) => {
  clearSessionCookie(req, res);
  res.redirect(303, "/");
});

function renderAccount(req, res, error = "") {
  const L = translator(req);
  const user = getUser(req);
  const channels = db.prepare("SELECT * FROM channels WHERE owner_id = ?").all(user.id);
  const videos = db.prepare("SELECT * FROM clips WHERE user_id = ? AND status = 'ready' ORDER BY id DESC LIMIT 24").all(user.id);
  res.send(layout({
    title: L("My account", "Moj račun"), req,
    body: `
    ${sectionHead(`👤 ${escapeHtml(user.username)}`, `🧢 ${user.caps} ${L("Bottle Caps", "zamaškov")}`,
      `<form method="POST" action="/logout"><button type="submit" class="btn-hot">🚪 ${getCopy(req).logout}</button></form>`)}
    ${error ? `<p role="alert" class="form-error">${escapeHtml(error)}</p>` : ""}
    ${channels.length ? sectionHead(L("My channels", "Moji kanali")) + grid(channels.map((c) => channelCard(req, withLiveInfo(c))), "") : ""}
    ${sectionHead(L("My videos and clips", "Moji videi in izseki"))}
    ${grid(videos.map((v) => videoCard(req, v)), L("Nothing here yet. Press ✂️ during a live stream to save the last 30 seconds.", "Tu še ni ničesar. Med streamom pritisni ✂️ in shrani zadnjih 30 sekund."))}
    ${user.id === 0
      ? `<p class="empty-note">${L("This is the owner account. Its password is ADMIN_PASSWORD in the server settings.", "To je račun lastnika. Geslo je ADMIN_PASSWORD v nastavitvah strežnika.")}</p>`
      : `<div class="two-col">
      <div class="brutal-box"><h3>${L("Change password", "Spremeni geslo")}</h3>
        <form method="POST" action="/account/password" class="form-grid">
          <label><b>${L("Current password", "Trenutno geslo")}</b><input type="password" name="current" required autocomplete="current-password"></label>
          <label><b>${L("New password", "Novo geslo")}</b><input type="password" name="password" required minlength="8" maxlength="200" autocomplete="new-password"></label>
          <button type="submit" class="btn-lime">${L("Save", "Shrani")}</button>
        </form></div>
      <div class="brutal-box"><h3>${L("Delete account", "Izbriši račun")}</h3>
        <p>${L("Also deletes your channels, videos, comments and chat messages. This cannot be undone.", "Izbriše tudi tvoje kanale, videe, komentarje in sporočila. Tega ni mogoče razveljaviti.")}</p>
        <form method="POST" action="/account/delete" class="form-grid" data-confirm="${L("Delete your account for good?", "Dokončno izbrišem račun?")}">
          <label><b>${L("Current password", "Trenutno geslo")}</b><input type="password" name="current" required autocomplete="current-password"></label>
          <button type="submit" class="btn-danger">${L("Delete account", "Izbriši račun")}</button>
        </form></div>
    </div>`}`
  }));
}

app.get("/account", (req, res) => renderAccount(req, res));

async function confirmPassword(req) {
  const user = getUser(req);
  return user.id !== 0 && allow(`login:${req.ip}`, 10, 15 * 60000) && Boolean(await login(user.username, req.body.current || ""));
}

app.post("/account/password", wrap(async (req, res) => {
  const L = translator(req);
  const user = getUser(req);
  const password = String(req.body.password || "");
  if (!(await confirmPassword(req))) return renderAccount(req, res.status(401), getCopy(req).loginWrong);
  if (password.length < 8 || password.length > 200) return renderAccount(req, res.status(400), L("The password needs at least 8 characters.", "Geslo naj ima vsaj 8 znakov."));
  user.pass_hash = await hashPassword(password);
  db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(user.pass_hash, user.id);
  setSessionCookie(req, res, user);
  res.redirect(303, "/account");
}));

function deleteChannel(slug) {
  social.deleteChannelData(findChannel(slug));
  for (const { id } of db.prepare("SELECT id FROM clips WHERE channel_slug = ?").all(slug)) deleteVideo(id);
  db.prepare("DELETE FROM poll_votes WHERE poll_id IN (SELECT id FROM polls WHERE channel_slug = ?)").run(slug);
  for (const table of ["polls", "chat_messages", "chat_bans", "follows"]) db.prepare(`DELETE FROM ${table} WHERE channel_slug = ?`).run(slug);
  db.prepare("DELETE FROM channels WHERE slug = ?").run(slug);
  dropChannel(slug);
}

// Returns false while one of the user's channels is on air
function deleteUser(id) {
  const channels = db.prepare("SELECT * FROM channels WHERE owner_id = ?").all(id);
  if (channels.some(getLive)) return false;
  kickUser(id);
  for (const { slug } of channels) deleteChannel(slug);
  for (const row of db.prepare("SELECT id FROM clips WHERE user_id = ?").all(id)) deleteVideo(row.id);
  db.prepare("DELETE FROM clip_comments WHERE user_id = ?").run(id);
  db.prepare("DELETE FROM chat_messages WHERE sender = ?").run(`u${id}`);
  db.prepare("DELETE FROM follows WHERE user_id = ?").run(id);
  social.deleteUserData(db.prepare("SELECT * FROM users WHERE id = ?").get(id));
  db.prepare("DELETE FROM users WHERE id = ?").run(id);
  return true;
}

app.post("/account/delete", wrap(async (req, res) => {
  if (!(await confirmPassword(req))) return renderAccount(req, res.status(401), getCopy(req).loginWrong);
  if (!deleteUser(getUser(req).id)) return renderAccount(req, res.status(409), translator(req)("Stop your live stream first.", "Najprej ustavi svoj stream."));
  clearSessionCookie(req, res);
  res.redirect(303, "/");
}));

// --- LIVE PAGES -------------------------------------------------------------
function renderStreamPage(req, res, channel) {
  const t = getCopy(req);
  const L = translator(req);
  const ch = withLiveInfo(channel);
  const live = getAllChannels().filter((c) => c.slug !== ch.slug);
  const videos = db.prepare("SELECT * FROM clips WHERE channel_slug = ? AND status = 'ready' ORDER BY id DESC LIMIT 8").all(ch.slug);
  const latest = db.prepare("SELECT * FROM clips WHERE channel_slug <> ? AND status = 'ready' ORDER BY id DESC LIMIT 8").all(ch.slug);
  const schedule = social.upcoming(ch.slug);
  const reactions = ["🎭", "🧢", "⚡", "🔥", "💦", "🧠"];

  res.send(layout({
    title: ch.is_live ? `🔴 ${ch.name}` : ch.name,
    req, activeNav: "live", activeChannelSlug: ch.slug,
    meta: {
      description: `${ch.title} — ${ch.bio}`.slice(0, 200), type: "video.other",
      image: SITE_URL && ch.live ? `${SITE_URL}/thumb/${ch.slug}.jpg` : ""
    },
    body: `
    <div class="stream-workspace">
      <div class="stream-stage-col">
        ${livePlayer(req, ch)}
        <div class="player-bar">
          <button type="button" class="btn-hot btn-small" data-sfx-mute-btn data-on="🔊 SFX" data-off="🔇 SFX">🔊 SFX</button>
          <button type="button" class="btn-hot btn-small" data-go-live hidden>⏩ ${L("BACK TO LIVE", "NAZAJ V ŽIVO")}</button>
          <span class="bar-space"></span>
          <button type="button" class="btn-pink btn-small" data-clip-stream-btn data-title="${L("Name this clip:", "Poimenuj izsek:")}" ${ch.is_live ? "" : "disabled"}>${t.clipButton}</button>
          <button type="button" class="btn-small" data-share data-done="${L("✓ LINK COPIED", "✓ KOPIRANO")}">🔗 ${L("SHARE", "DELI")}</button>
          <button type="button" class="btn-lime btn-small" data-theater-btn>${t.theaterButton}</button>
          <button type="button" class="btn-small" data-fullscreen-btn>⛶ (F)</button>
        </div>

        <div class="stream-info-card">
          ${ch.banner ? `<img class="channel-banner" src="/uploads/${escapeHtml(ch.banner)}" alt="">` : ""}
          <div class="stream-header-row">
            <div class="streamer-identity">
              <div class="streamer-avatar" style="background:${escapeHtml(ch.avatar_color)}"><img src="${ch.avatar ? `/uploads/${escapeHtml(ch.avatar)}` : "/public/logo.png"}" alt=""></div>
              <div>
                <h1 class="stream-title" data-channel-title>${escapeHtml(ch.title)}</h1>
                <div class="stream-meta-tags">
                  <strong>${escapeHtml(ch.name)}</strong>
                  <a class="tag-badge category" href="${escapeHtml(withLang(req, `/browse?category=${encodeURIComponent(ch.category)}`))}">${escapeHtml(ch.category)}</a>
                  ${ch.tagsList.map((tag) => `<span class="tag-badge">${escapeHtml(tag)}</span>`).join("")}
                </div>
              </div>
            </div>
            <div class="stream-actions">
              ${followButton(req, ch, ch.followers)}
              ${canManage(getUser(req), ch) ? `<a class="button btn-hot" href="${withLang(req, `/studio?channel=${ch.slug}`)}">🎥 ${L("Studio", "Studio")}</a>` : ""}
            </div>
          </div>
          <p class="stream-bio">${escapeHtml(ch.bio)}</p>
          ${schedule.length ? `<p>🗓️ <b>${L("Next streams", "Naslednji streami")}:</b></p><ul>${schedule.map((s) => `<li>${social.timeTag(s.starts_at)}: ${escapeHtml(s.title)}</li>`).join("")}</ul>` : ""}
          ${social.reportMenu(req, `/live/${ch.slug}`)}
        </div>

        <div class="sejbometer-card">
          <div class="sejbometer-top"><h2>⚡ ${t.meterTitle}</h2><span>${t.meterSub}</span></div>
          <div class="meter-track">
            <div class="meter-fill ${ch.sejbometer >= 95 ? "maxed" : ""}" data-meter-fill style="width:${ch.sejbometer}%"></div>
            <div class="meter-percent-label" data-meter-label>${ch.sejbometer}% SEJBOSEJBO</div>
          </div>
          <div class="sejbometer-controls">
            <div class="vote-buttons-pair">
              <button type="button" class="btn-lime" data-sejbo-vote="up">▲ ${t.sejboVoteUp} (<span data-sejbo-up>${ch.sejbo_up}</span>)</button>
              <button type="button" class="btn-danger" data-sejbo-vote="down">▼ ${t.sejboVoteDown} (<span data-sejbo-down>${ch.sejbo_down}</span>)</button>
            </div>
            <div class="reaction-strip">
              ${reactions.map((r) => `<button type="button" class="reaction-btn" data-send-reaction="${r}" aria-label="${r}">${r}</button>`).join("")}
            </div>
          </div>
        </div>
      </div>
      ${chatColumn(req, ch)}
    </div>

    <div class="below-stream-deck">
      ${videos.length ? sectionHead(`🎞️ ${L("Videos from", "Videi kanala")} ${escapeHtml(ch.name)}`) + grid(videos.map((v) => videoCard(req, v)), "") : ""}
      ${sectionHead(`📡 ${t.browseHeading}`, "", `<a class="button btn-hot" href="${withLang(req, "/browse")}">${L("All channels", "Vsi kanali")}</a>`)}
      ${grid(live.slice(0, 8).map((c) => channelCard(req, c)), L("No other channels yet.", "Drugih kanalov še ni."))}
      ${latest.length ? sectionHead(`✂️ ${L("Latest videos", "Najnovejši videi")}`, "", `<a class="button btn-pink" href="${withLang(req, "/videos")}">${L("All videos", "Vsi videi")}</a>`) + grid(latest.map((v) => videoCard(req, v)), "") : ""}
    </div>`
  }));
}

app.get("/", (req, res) => {
  const channels = getAllChannels();
  const flagship = channels.find((c) => c.slug === "sejbosejbo");
  // The house channel goes first, unless it is off air while somebody else is live
  const featured = flagship?.is_live || !channels[0]?.is_live ? flagship || channels[0] : channels[0];
  if (!featured) return message(req, res, "SEJBOSEJBO", translator(req)("No channels yet. Create one in the studio.", "Kanalov še ni. Ustvari ga v studiu."));
  renderStreamPage(req, res, featured);
});

app.get("/live/:slug", (req, res) => {
  const channel = findChannel(req.params.slug);
  if (!channel) return notFound(req, res);
  renderStreamPage(req, res, channel);
});

// Chat on its own, for the studio and as an OBS browser dock
app.get("/chat/:slug", (req, res) => {
  const channel = findChannel(req.params.slug);
  if (!channel) return notFound(req, res);
  const page = layout({ title: `${channel.name} chat`, req, body: "" });
  res.send(page
    .replace(/<header[\s\S]*<main>[\s\S]*<\/main>[\s\S]*<\/footer>/, () => chatColumn(req, channel))
    .replace("<body ", '<body class="chat-only" '));
});

app.get("/multistream", (req, res) => {
  const L = translator(req);
  const channels = getAllChannels().slice(0, 4);
  res.send(layout({
    title: "Multi-Sejbo", req, activeNav: "multistream",
    body: `
    ${sectionHead("🎛️ MULTI-SEJBO", L("Up to four channels at once. Live channels come first.", "Do štirje kanali hkrati. Najprej tisti v živo."))}
    <div class="multistream-grid">
      ${channels.map((ch) => `
        <div class="multi-slot">
          <div class="multi-slot-head"><strong>${escapeHtml(ch.name)}</strong>
            <a class="button btn-pink btn-small" href="${withLang(req, `/live/${ch.slug}`)}">${L("Open", "Odpri")}</a></div>
          ${livePlayer(req, ch, { muted: true, hud: false })}
        </div>`).join("")}
    </div>`
  }));
});

app.get("/thumb/:slug.jpg", (req, res) => {
  const thumb = getThumb(req.params.slug);
  if (!thumb) return res.sendStatus(404);
  res.type("jpg").send(thumb);
});

app.get("/poster/:id.jpg", (req, res) => {
  const match = findVideo(req.params.id)?.poster_data.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
  if (!match) return res.sendStatus(404);
  res.set("Cache-Control", "public, max-age=86400").type(match[1]).send(Buffer.from(match[2], "base64"));
});

// Live video in several qualities. Names never repeat, so a delivery network can keep every piece.
app.get("/stream/:run/:file", (req, res) => {
  const { file } = req.params;
  const run = runs.get(req.params.run);
  if (!run || !/^[a-z0-9_]+\.(m3u8|ts)$/.test(file)) return res.sendStatus(404);
  res.set("Access-Control-Allow-Origin", "*");
  if (file === "master.m3u8") {
    const left = bandwidth.left();
    const smallest = Math.min(...run.variants.map((v) => v.bitrate));
    if (left < smallest) return res.status(503).json({ error: "Viewer limit reached" });
    const fits = run.variants.filter((v) => v.bitrate <= left).map((v) => v.height);
    // Most viewers settle at 1080p or below
    bandwidth.reserve(Math.max(...run.variants.filter((v) => v.bitrate <= left && v.height <= 1080).map((v) => v.bitrate), smallest));
    return res.type("application/vnd.apple.mpegurl").send(masterPlaylist(run, fits.length === run.variants.length ? 0 : Math.max(...fits)));
  }
  const playlist = file.endsWith(".m3u8");
  res.set("Cache-Control", playlist ? "public, max-age=1" : "public, max-age=3600, immutable");
  res.type(playlist ? "application/vnd.apple.mpegurl" : "video/mp2t");
  res.sendFile(path.join(run.dir, file), { cacheControl: false, dotfiles: "allow" }, (err) => {
    if (err && !res.headersSent) res.sendStatus(404);
    else if (!err && !playlist) bandwidth.count(Number(res.get("Content-Length")) || 0);
  });
});

// Without FFmpeg, OBS video comes straight from the relay. It travels through this site, so it works behind one HTTPS address
app.get("/hls/:slug/:file", wrap(async (req, res) => {
  const { slug, file } = req.params;
  if (!RELAY_HLS_URL || !/^[a-z0-9_-]+$/.test(slug) || !/^[\w-][\w.-]*\.(m3u8|mp4|m4s|ts)$/.test(file)) return res.sendStatus(404);
  if (file === "index.m3u8" && bandwidth.left() <= 0) return res.status(503).json({ error: "Viewer limit reached" });
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  let upstream;
  try {
    upstream = await fetch(`${RELAY_HLS_URL}/live/${slug}/${file}?${new URLSearchParams(req.query)}`, { signal: abort.signal });
  } catch {
    return res.headersSent || res.destroyed ? undefined : res.sendStatus(502);
  }
  res.status(upstream.status);
  res.type(file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : upstream.headers.get("content-type") || "video/mp4");
  if (!upstream.body) return res.end();
  await pipeline(Readable.fromWeb(upstream.body).on("data", (part) => bandwidth.count(part.length)), res).catch(() => {});
}));

// --- CHANNEL DIRECTORY, SEARCH, FOLLOWING -----------------------------------
app.get("/browse", (req, res) => {
  const t = getCopy(req);
  const L = translator(req);
  const user = getUser(req);
  const category = text(req.query.category, 48);
  const categories = db.prepare("SELECT DISTINCT category FROM channels ORDER BY category").all().map((r) => r.category);
  res.send(layout({
    title: t.browseHeading, req, activeNav: "browse",
    body: `
    ${sectionHead(`📺 ${t.browseHeading}`, t.browseSub)}
    <div class="filter-row">${["", ...categories].map((c) => `<a class="button btn-small ${c === category ? "btn-hot" : ""}" href="${escapeHtml(withLang(req, c ? `/browse?category=${encodeURIComponent(c)}` : "/browse"))}">${c ? escapeHtml(c) : L("All", "Vse")}</a>`).join("")}</div>
    ${grid(getAllChannels().filter((ch) => !category || ch.category === category).map((ch) => channelCard(req, ch)), L("No channels yet.", "Kanalov še ni."))}
    ${canCreate(user) ? `
    <div class="brutal-box medium" id="create">
      <h2>➕ ${L("CREATE A CHANNEL", "USTVARI KANAL")}</h2>
      <form method="POST" action="/browse/create" class="form-grid">
        <div class="two-col">
          <label><b>${L("Address", "Naslov")} (/live/…)</b><input type="text" name="slug" required maxlength="32" pattern="[a-zA-Z0-9_\\-]+" placeholder="burek_gaming"></label>
          <label><b>${L("Name", "Ime")}</b><input type="text" name="name" required maxlength="48" placeholder="BUREK GAMING TV"></label>
        </div>
        <label><b>${L("Stream title", "Naslov streama")}</b><input type="text" name="title" required maxlength="140"></label>
        <div class="two-col">
          <label><b>${L("Category", "Kategorija")}</b><input type="text" name="category" maxlength="48" value="Just Sejbosejbo"></label>
          <label><b>${L("Offline animation", "Animacija, ko ni streama")}</b>
            <select name="synth_preset">${Object.entries(SYNTH_PRESETS).map(([k, v]) => `<option value="${k}">${escapeHtml(v)}</option>`).join("")}</select></label>
        </div>
        <button type="submit" class="btn-pink">🚀 ${L("CREATE CHANNEL", "USTVARI KANAL")}</button>
      </form>
    </div>` : ""}`
  }));
});

app.post("/browse/create", (req, res) => {
  const L = translator(req);
  const user = getUser(req);
  const refuse = (status, reason) => message(req, res.status(status), L("Channel not created", "Kanal ni ustvarjen"), reason);
  if (!canCreate(user)) return refuse(403, L("Only admins can create channels here.", "Tu lahko kanale ustvarjajo le administratorji."));
  const slug = text(req.body.slug, 32).toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (!slug) return refuse(400, L("The address needs letters or numbers.", "Naslov mora vsebovati črke ali številke."));
  const owned = db.prepare("SELECT COUNT(*) AS c FROM channels WHERE owner_id = ?").get(user.id).c;
  if (user.role !== "admin" && owned >= MAX_CHANNELS_PER_USER) return refuse(403, L("You already have the maximum number of channels.", "Imaš že največje število kanalov."));
  const created = db.prepare(`
    INSERT OR IGNORE INTO channels (slug, name, title, category, synth_preset, stream_key, viewers_base, followers,
      sejbo_up, sejbo_down, started_at, owner_id)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1, 0, ?, ?)
  `).run(slug, text(req.body.name, 48) || slug, text(req.body.title, 140) || "LIVE SEJBOSEJBO", text(req.body.category, 48) || "Just Sejbosejbo",
    Object.hasOwn(SYNTH_PRESETS, String(req.body.synth_preset)) ? req.body.synth_preset : "sejbo_tv", newStreamKey(), new Date().toISOString(), user.id);
  if (!created.changes) return refuse(409, L("That address is taken.", "Ta naslov je že zaseden."));
  res.redirect(`/studio?channel=${slug}`);
});

app.get("/following", (req, res) => {
  const L = translator(req);
  const user = getUser(req);
  const channels = sortChannels(db.prepare("SELECT c.* FROM channels c JOIN follows f ON f.channel_slug = c.slug WHERE f.user_id = ?").all(user.id));
  const videos = db.prepare(`
    SELECT v.* FROM clips v JOIN follows f ON f.channel_slug = v.channel_slug
    WHERE f.user_id = ? AND v.status = 'ready' ORDER BY v.id DESC LIMIT 24`).all(user.id);
  res.send(layout({
    title: L("Following", "Spremljam"), req, activeNav: "following",
    body: `
    ${sectionHead(`💛 ${L("Channels you follow", "Kanali, ki jih spremljaš")}`)}
    ${grid(channels.map((c) => channelCard(req, c)), L("You do not follow anyone yet. Press 💛 on a channel.", "Ne spremljaš še nikogar. Na kanalu pritisni 💛."))}
    ${videos.length ? sectionHead(`🎞️ ${L("Their latest videos", "Njihovi najnovejši videi")}`) + grid(videos.map((v) => videoCard(req, v)), "") : ""}`
  }));
});

app.get("/search", (req, res) => {
  const L = translator(req);
  const q = text(req.query.q, 80);
  const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const channels = q ? sortChannels(db.prepare(`SELECT * FROM channels WHERE name LIKE ?1 ESCAPE '\\' OR title LIKE ?1 ESCAPE '\\' OR category LIKE ?1 ESCAPE '\\' OR tags LIKE ?1 ESCAPE '\\' OR slug LIKE ?1 ESCAPE '\\' LIMIT 24`).all(like)) : [];
  const videos = q ? db.prepare(`SELECT * FROM clips WHERE status = 'ready' AND (title LIKE ?1 ESCAPE '\\' OR description LIKE ?1 ESCAPE '\\' OR channel_name LIKE ?1 ESCAPE '\\' OR creator LIKE ?1 ESCAPE '\\') ORDER BY views DESC LIMIT 48`).all(like) : [];
  const none = L("Nothing found.", "Ni zadetkov.");
  res.send(layout({
    title: L("Search", "Iskanje"), req, activeNav: "search",
    body: `
    ${sectionHead(`🔍 ${escapeHtml(q)}`)}
    ${sectionHead(L("Channels", "Kanali"))}${grid(channels.map((c) => channelCard(req, c)), none)}
    ${sectionHead(L("Videos", "Videi"))}${grid(videos.map((v) => videoCard(req, v)), none)}`
  }));
});

// --- VIDEOS: STREAM RECORDINGS, CLIPS, UPLOADS -------------------------------
const VIDEO_TYPES = { ".mp4": "mp4", ".mov": "mp4", ".webm": "webm" };
const videoExt = (file) => path.extname(file.originalname || "").toLowerCase();

// Check the actual file contents, because the name and type are chosen by the uploader
function isRealVideo(file) {
  const head = Buffer.alloc(12);
  const fd = fs.openSync(file.path, "r");
  try {
    fs.readSync(fd, head, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }
  return VIDEO_TYPES[videoExt(file)] === "webm" ? head.readUInt32BE(0) === 0x1a45dfa3 : head.toString("latin1", 4, 8) === "ftyp";
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => cb(null, `up_${Date.now()}_${crypto.randomBytes(4).toString("hex")}${videoExt(file)}`)
  }),
  fileFilter: (_req, file, cb) => {
    if (VIDEO_TYPES[videoExt(file)]) return cb(null, true);
    cb(Object.assign(new Error("Only MP4, MOV and WebM videos are allowed"), { status: 400 }));
  },
  limits: { fileSize: CLIP_UPLOAD_LIMIT_MB * 1024 * 1024, files: 1 }
});

const PAGE_SIZE = 24;
app.get(["/videos", "/clips"], (req, res) => {
  const t = getCopy(req);
  const L = translator(req);
  const user = getUser(req);
  const kind = ["vod", "clip", "upload"].includes(req.query.kind) ? req.query.kind : "";
  const sort = req.query.sort === "top" ? "top" : "newest";
  const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
  const rows = db.prepare(`
    SELECT * FROM clips WHERE status = 'ready' AND (?1 = '' OR kind = ?1)
    ORDER BY ${sort === "top" ? "(upvotes - downvotes) DESC, views DESC," : ""} id DESC LIMIT ?2 OFFSET ?3
  `).all(kind, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE);
  const link = (changes, label, active) =>
    `<a class="button btn-small ${active ? "btn-hot" : ""}" href="${escapeHtml(withLang(req, `/videos?${new URLSearchParams({ kind, sort, ...changes })}`))}">${label}</a>`;
  const channels = canCreate(user) ? db.prepare("SELECT * FROM channels").all().filter((c) => canManage(user, c)) : [];
  res.send(layout({
    title: L("Videos", "Videi"), req, activeNav: "clips",
    body: `
    ${sectionHead(`🎞️ ${t.clipsHeading}`, t.clipsSub)}
    <div class="filter-row">
      ${link({ kind: "" }, L("All", "Vse"), !kind)}${link({ kind: "vod" }, L("Past streams", "Pretekli streami"), kind === "vod")}
      ${link({ kind: "clip" }, L("Clips", "Izseki"), kind === "clip")}${link({ kind: "upload" }, L("Uploads", "Naloženo"), kind === "upload")}
      <span class="bar-space"></span>
      ${link({ sort: "newest" }, `🕒 ${L("Newest", "Najnovejše")}`, sort === "newest")}${link({ sort: "top" }, `🔥 ${L("Top", "Najboljše")}`, sort === "top")}
    </div>
    ${grid(rows.slice(0, PAGE_SIZE).map((v) => videoCard(req, v)), L("No videos yet. Streams are saved here when they end.", "Videov še ni. Streami se shranijo sem, ko se končajo."))}
    <div class="filter-row">
      ${page > 1 ? link({ page: page - 1 }, `← ${L("Previous", "Nazaj")}`) : ""}<span class="bar-space"></span>
      ${rows.length > PAGE_SIZE ? link({ page: page + 1 }, `${L("Next", "Naprej")} →`) : ""}
    </div>
    ${channels.length ? `
    <div class="brutal-box medium">
      <h2>📤 ${t.uploadClipHeading}</h2>
      <form method="POST" action="/videos/upload" enctype="multipart/form-data" class="form-grid">
        <label><b>${L("Title", "Naslov")}</b><input type="text" name="title" required maxlength="120"></label>
        <label><b>${L("Channel", "Kanal")}</b><select name="channel_slug">${channels.map((c) => `<option value="${c.slug}">${escapeHtml(c.name)}</option>`).join("")}</select></label>
        <label><b>${L("Description", "Opis")}</b><textarea name="description" rows="2" maxlength="2000"></textarea></label>
        <label><b>${L("Video (MP4, MOV or WebM)", "Video (MP4, MOV ali WebM)")}, max ${CLIP_UPLOAD_LIMIT_MB} MB</b><input type="file" name="video" required accept="video/mp4,video/webm,video/quicktime"></label>
        <button type="submit" class="btn-pink">🚀 ${L("PUBLISH", "OBJAVI")}</button>
      </form>
    </div>` : ""}`
  }));
});

function saveVideo({ channel, title, description = "", user, filename, poster = "", duration = 0, kind }) {
  return Number(db.prepare(`
    INSERT INTO clips (channel_slug, channel_name, title, description, creator, filename, poster_data, synth_preset,
      duration_sec, views, upvotes, downvotes, featured, created_at, kind, user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)
  `).run(channel.slug, channel.name, title, description, user.username, filename, poster, channel.synth_preset, duration,
    new Date().toISOString(), kind, user.id).lastInsertRowid);
}

app.post("/videos/upload", (req, res, next) => {
  if (canCreate(getUser(req))) return next();
  message(req, res.status(403), "403", translator(req)("Only admins can upload videos here.", "Tu lahko videe nalagajo le administratorji."));
}, rateLimit("upload", 10, 10 * 60000), upload.single("video"), (req, res) => {
  const L = translator(req);
  const channel = findChannel(req.body.channel_slug);
  const problem = !req.file || !isRealVideo(req.file)
    ? L("That file is not a real MP4, MOV or WebM video.", "Ta datoteka ni pravi video MP4, MOV ali WebM.")
    : !canManage(getUser(req), channel) ? L("You cannot upload to that channel.", "Na ta kanal ne moreš nalagati.") : "";
  if (problem) {
    if (req.file) fs.rmSync(req.file.path, { force: true });
    return message(req, res.status(400), L("Upload failed", "Nalaganje ni uspelo"), problem);
  }
  const id = saveVideo({
    channel, user: getUser(req), filename: req.file.filename, kind: "upload",
    title: text(req.body.title, 120) || "Untitled Sejbosejbo", description: text(req.body.description, 2000)
  });
  notifyUsers(followersOf(channel.slug), `🎞️ ${channel.name}: ${text(req.body.title, 120)}`, `/watch/${id}`);
  workOnVideos();
  res.redirect(`/watch/${id}`);
});

// Files of a video, the one to start with first. Browsers skip types they cannot play.
function videoSources(clip) {
  const type = clip.filename.endsWith(".webm") ? "video/webm" : "video/mp4";
  const original = { url: publicUrl(`/uploads/${clip.filename}`), type, height: clip.height, label: clip.height ? `${clip.height}p (original)` : "Original" };
  const versions = videoFiles(clip.id).map((f) => ({ url: publicUrl(`/uploads/${f.filename}`), type: "video/mp4", height: f.height, label: `${f.height}p` }));
  const all = [original, ...versions];
  const first = clip.height > 1080 ? versions.find((v) => v.height <= 1080) || original : original;
  return [first, ...all.filter((f) => f !== first)];
}

app.get(["/watch/:id", "/clip/:id"], (req, res) => {
  const L = translator(req);
  const user = getUser(req);
  const clip = findVideo(req.params.id);
  if (!clip) return notFound(req, res);
  if (allow(`view:${clip.id}:${req.ip}`, 1, 3600000)) {
    db.prepare("UPDATE clips SET views = views + 1 WHERE id = ?").run(clip.id);
    clip.views += 1;
  }
  const channel = findChannel(clip.channel_slug);
  const allComments = db.prepare("SELECT * FROM clip_comments WHERE clip_id = ? ORDER BY id DESC LIMIT 400").all(clip.id);
  const comments = allComments.filter((c) => !c.parent_id);
  const list = req.query.list ? social.findPlaylist(req.query.list) : null;
  const queue = social.canSeePlaylist(user, list) ? social.playlistVideos(list.id) : null;
  const position = user ? db.prepare("SELECT position FROM history WHERE user_id = ? AND clip_id = ?").get(user.id, clip.id)?.position || 0 : 0;
  const files = clip.filename ? videoSources(clip) : [];
  const next = queue ? [...queue.slice(queue.findIndex((v) => v.id === clip.id) + 1)] : db.prepare(`
    SELECT * FROM clips WHERE status = 'ready' AND id <> ? ORDER BY channel_slug = ? DESC, id DESC LIMIT 8`).all(clip.id, clip.channel_slug);
  const editor = canEditVideo(user, clip);
  const comment = (c) => `
    <div class="chat-msg comment">
      <div><strong>${escapeHtml(c.author)}</strong> <small>${formatDate(c.created_at)}</small><br>${escapeHtml(c.body)}</div>
      ${editor || (user && c.user_id === user.id) ? `<form method="POST" action="/watch/${clip.id}/comment/${c.id}/delete"><button type="submit" class="btn-small" aria-label="${L("Delete comment", "Izbriši komentar")}">✕</button></form>` : ""}
    </div>`;
  res.send(layout({
    title: clip.title, req, activeNav: "clips", activeChannelSlug: clip.channel_slug,
    meta: {
      description: clip.description || `${clip.channel_name} — ${clip.title}`, type: "video.other",
      image: SITE_URL && clip.poster_data ? `${SITE_URL}/poster/${clip.id}.jpg` : ""
    },
    body: `
    <div class="watch-layout">
      <div>
        <div class="player-frame">
          ${clip.filename
            ? `<video class="player-video" data-watch-video data-video-id="${clip.id}" data-start="${clip.duration_sec && position > clip.duration_sec * 0.95 ? 0 : position}" ${clip.poster_data ? `poster="/poster/${clip.id}.jpg"` : ""} controls autoplay playsinline>
                ${files.map((f) => `<source src="${escapeHtml(f.url)}" type="${f.type}" data-label="${f.label}">`).join("")}</video>
              ${files.length > 1 ? `<select class="player-quality" data-watch-quality aria-label="${L("Quality", "Kakovost")}"></select>` : ""}`
            : synth(clip.synth_preset, clip.title)}
        </div>
        <div class="stream-info-card">
          <h1 class="stream-title">${escapeHtml(clip.title)}</h1>
          <p>${clip.views} ${L("views", "ogledov")} &middot; ${formatDate(clip.created_at)}${clip.kind === "clip" ? ` &middot; ${L("clipped by", "izrezal/a")} <b>${escapeHtml(clip.creator)}</b>` : ""}</p>
          <div class="stream-header-row">
            <div class="stream-actions">
              ${channel ? `<a class="button btn-hot" href="${withLang(req, `/live/${channel.slug}`)}">📺 ${escapeHtml(channel.name)}</a>${followButton(req, channel, withLiveInfo(channel).followers)}` : ""}
            </div>
            <div class="stream-actions" data-clip-vote-widget data-clip-id="${clip.id}">
              <button type="button" class="btn-lime" data-vote="1">▲ SEJ BO <span data-vote-up>${clip.upvotes}</span></button>
              <button type="button" class="btn-danger" data-vote="-1">▼ NE BO <span data-vote-down>${clip.downvotes}</span></button>
              <button type="button" data-share data-done="${L("✓ LINK COPIED", "✓ KOPIRANO")}">🔗 ${L("SHARE", "DELI")}</button>
              ${social.saveMenu(req, clip)}
              ${social.reportMenu(req, `/watch/${clip.id}`)}
            </div>
          </div>
          ${clip.description ? `<p class="video-description">${escapeHtml(clip.description)}</p>` : ""}
          ${editor ? `
          <details><summary>${L("Edit video", "Uredi video")}</summary>
            <form method="POST" action="/watch/${clip.id}/edit" class="form-grid">
              <label><b>${L("Title", "Naslov")}</b><input type="text" name="title" required maxlength="120" value="${escapeHtml(clip.title)}"></label>
              <label><b>${L("Description", "Opis")}</b><textarea name="description" rows="3" maxlength="2000">${escapeHtml(clip.description)}</textarea></label>
              <button type="submit" class="btn-lime">${L("Save", "Shrani")}</button>
            </form>
            <form method="POST" action="/watch/${clip.id}/delete" data-confirm="${L("Delete this video for good?", "Dokončno izbrišem ta video?")}">
              <button type="submit" class="btn-danger">${L("Delete video", "Izbriši video")}</button></form>
          </details>` : ""}
        </div>
        <div class="brutal-box">
          <h3>💬 ${L("COMMENTS", "KOMENTARJI")} (${allComments.length})</h3>
          ${user
            ? `<form method="POST" action="/watch/${clip.id}/comment" class="comment-form">
                <input type="text" name="body" required maxlength="400" aria-label="${L("Comment", "Komentar")}" placeholder="${L("Declare this Sejbosejbo...", "Razglasi to za Sejbosejbo...")}">
                <button type="submit" class="btn-pink">${L("Post", "Objavi")}</button></form>`
            : `<p><a href="${withLang(req, `/login?next=/watch/${clip.id}`)}">${L("Log in to comment", "Prijavi se za komentiranje")}</a></p>`}
          ${comments.map((c) => `${comment(c)}
            <div class="replies">
              ${allComments.filter((r) => r.parent_id === c.id).reverse().map(comment).join("")}
              ${user ? `<details><summary>↩ ${L("Reply", "Odgovori")}</summary><form method="POST" action="/watch/${clip.id}/comment" class="comment-form"><input type="hidden" name="parent" value="${c.id}">
                <input type="text" name="body" required maxlength="400" aria-label="${L("Reply", "Odgovori")}"><button type="submit" class="btn-pink btn-small">${L("Post", "Objavi")}</button></form></details>` : ""}
            </div>`).join("")}
        </div>
      </div>
      <aside class="up-next">
        ${social.chatReplay(req, clip)}
        <h3>${queue ? `📂 ${escapeHtml(list.name)}` : L("UP NEXT", "NAPREJ")}</h3>
        <label class="check"><input type="checkbox" data-autoplay-next> ${L("Play the next video by itself", "Samodejno predvajaj naslednjega")}</label>
        ${next.map((v) => videoCard(req, v, queue ? `?list=${list.id}` : "")).join("")}</aside>
    </div>`
  }));
});

function ownVideo(req, res, next) {
  const clip = findVideo(req.params.id);
  if (!clip) return notFound(req, res);
  if (!canEditVideo(getUser(req), clip)) return res.status(403).json({ error: "Not allowed" });
  req.clip = clip;
  next();
}

app.post("/watch/:id/edit", requireLogin, ownVideo, (req, res) => {
  db.prepare("UPDATE clips SET title = ?, description = ? WHERE id = ?")
    .run(text(req.body.title, 120) || req.clip.title, text(req.body.description, 2000), req.clip.id);
  res.redirect(303, `/watch/${req.clip.id}`);
});

app.post("/watch/:id/delete", requireLogin, ownVideo, (req, res) => {
  deleteVideo(req.clip.id);
  res.redirect(303, "/videos");
});

app.post("/watch/:id/comment", requireLogin, rateLimit("comment", 10, 60000), (req, res) => {
  const clip = findVideo(req.params.id);
  if (!clip) return notFound(req, res);
  const user = getUser(req);
  const body = text(req.body.body, 400);
  if (body) {
    let parent = db.prepare("SELECT * FROM clip_comments WHERE id = ? AND clip_id = ?").get(Number(req.body.parent) || 0, clip.id);
    const answered = parent;
    if (parent?.parent_id) parent = { id: parent.parent_id }; // one level is enough
    db.prepare("INSERT INTO clip_comments (clip_id, author, body, created_at, user_id, parent_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(clip.id, user.username, body, new Date().toISOString(), user.id, parent?.id || 0);
    const reader = answered ? answered.user_id : clip.user_id;
    if (reader !== user.id && db.prepare("SELECT 1 FROM users WHERE id = ?").get(reader)) notifyUsers([reader], `💬 ${user.username}: ${body.slice(0, 80)}`, `/watch/${clip.id}`);
  }
  res.redirect(303, `/watch/${clip.id}`);
});

app.post("/watch/:id/comment/:comment/delete", requireLogin, (req, res) => {
  const clip = findVideo(req.params.id);
  const comment = clip && db.prepare("SELECT * FROM clip_comments WHERE id = ? AND clip_id = ?").get(Number(req.params.comment) || 0, clip.id);
  if (!comment) return notFound(req, res);
  const user = getUser(req);
  if (comment.user_id !== user.id && !canEditVideo(user, clip)) return res.status(403).json({ error: "Not allowed" });
  db.prepare("DELETE FROM clip_comments WHERE id = ?1 OR parent_id = ?1").run(comment.id);
  res.redirect(303, `/watch/${clip.id}`);
});

// --- STUDIO -----------------------------------------------------------------
app.get("/studio", (req, res) => {
  const t = getCopy(req);
  const L = translator(req);
  const user = getUser(req);
  const channels = db.prepare("SELECT * FROM channels ORDER BY owner_id = ? DESC, name").all(user.id).filter((c) => canManage(user, c));
  if (!channels.length) {
    if (canCreate(user)) return res.redirect("/browse#create");
    return message(req, res, t.studioHeading, L("You do not have a channel. Ask the site owner to make you one.", "Nimaš kanala. Prosi lastnika strani, da ti ga ustvari."));
  }
  const channel = channels.find((c) => c.slug === req.query.channel) || channels.find((c) => c.slug === "sejbosejbo") || channels[0];
  const poll = activePoll(channel.slug);
  const field = (name) => `<input type="hidden" name="slug" value="${channel.slug}">${name ? `<input type="hidden" name="action" value="${name}">` : ""}`;

  res.send(layout({
    title: t.studioHeading, req, activeNav: "studio", activeChannelSlug: channel.slug, scripts: ["studio.js"],
    body: `
    ${sectionHead(`🎥 ${t.studioHeading}`, "", `
      <form action="/studio" class="filter-row">
        <select name="channel" data-auto-submit aria-label="${L("Channel", "Kanal")}">${channels.map((c) => `<option value="${c.slug}" ${c.slug === channel.slug ? "selected" : ""}>${escapeHtml(c.name)}</option>`).join("")}</select>
        <a class="button btn-lime" href="/live/${channel.slug}" target="_blank">👁️ ${L("Public page", "Javna stran")}</a>
      </form>`)}
    <div class="studio-grid">
      <div class="stack">
        <div class="brutal-box" data-studio data-channel-slug="${channel.slug}"
          data-msg-insecure="${L("Browsers only allow the camera on HTTPS addresses or localhost. Open the site through HTTPS, or stream with OBS.", "Brskalniki dovolijo kamero le na naslovih HTTPS ali localhost. Odpri stran prek HTTPS ali streamaj z OBS.")}"
          data-msg-unsupported="${L("This browser cannot broadcast. Use Chrome, Edge or Firefox on a computer.", "Ta brskalnik ne more oddajati. Uporabi Chrome, Edge ali Firefox na računalniku.")}"
          data-msg-slow="${L("Your upload is too slow for this quality.", "Tvoja povezava je prepočasna za to kakovost.")}"
          data-msg-retry="${L("Connection lost, reconnecting...", "Povezava prekinjena, ponovno povezovanje...")}"
          data-msg-failed="${L("Connection lost. Press Go live to try again.", "Povezava prekinjena. Pritisni gumb za ponovni začetek.")}">
          <div class="studio-status">
            <span class="tag-badge" data-studio-status data-live="🔴 ${L("LIVE", "V ŽIVO")}" data-standby="${L("READY", "PRIPRAVLJENO")}">${L("READY", "PRIPRAVLJENO")}</span>
            <span data-studio-stats></span>
          </div>
          <div class="player-frame">
            ${synth(channel.synth_preset, channel.title, "data-studio-canvas")}
            <video class="player-video" data-studio-video autoplay muted playsinline hidden></video>
          </div>
          <p role="alert" class="form-error" data-studio-message hidden></p>
          <div class="filter-row">
            <button type="button" class="btn-hot" data-source="camera">${t.startCamera}</button>
            <button type="button" class="btn-cyan" data-source="screen">${t.startScreen}</button>
            <button type="button" class="btn-lime" data-source="synth">${t.startSynth}</button>
          </div>
          <div class="form-grid">
            <div class="two-col">
              <label><b>${L("Camera", "Kamera")}</b><select data-camera-select></select></label>
              <label><b>${L("Microphone", "Mikrofon")}</b><select data-mic-select></select></label>
            </div>
            <div class="two-col">
              <label><b>${L("Quality", "Kakovost")}</b><select data-quality>
                <option value="480">480p, 1.2 Mbit/s</option><option value="720" selected>720p, 2.5 Mbit/s</option><option value="1080">1080p, 5 Mbit/s</option></select></label>
              <div><b>${L("Sound", "Zvok")}</b>
                <div class="filter-row"><button type="button" class="btn-small" data-mic-mute aria-pressed="false" data-on="🎙️ ${L("Mic on", "Mikrofon vklopljen")}" data-off="🔇 ${L("Mic muted", "Mikrofon izklopljen")}">🎙️ ${L("Mic on", "Mikrofon vklopljen")}</button>
                <div class="level-track" aria-hidden="true"><div data-level></div></div></div></div>
            </div>
            <label><b>${L("Banner on the video", "Napis na videu")}</b><input type="text" data-studio-overlay maxlength="120" placeholder="VOTE ▲ SEJ BO!"></label>
            <label class="check"><input type="checkbox" data-record checked> ${L("Save the stream as a video afterwards", "Po koncu shrani stream kot video")}</label>
            <button type="button" class="btn-danger btn-big" data-studio-golive>${t.goLiveBtn}</button>
            <button type="button" class="btn-hot btn-big" data-studio-stop hidden>${t.stopLiveBtn}</button>
          </div>
        </div>
        <iframe class="studio-chat" src="${withLang(req, `/chat/${channel.slug}`)}" title="${t.chatTitle}"></iframe>
      </div>

      <div class="stack">
        <div class="brutal-box">
          <h3>⚙️ ${L("STREAM SETTINGS", "NASTAVITVE STREAMA")}</h3>
          <form method="POST" action="/studio/update" class="form-grid">
            ${field()}
            <label><b>${L("Title", "Naslov")}</b><input type="text" name="title" required maxlength="140" value="${escapeHtml(channel.title)}"></label>
            <div class="two-col">
              <label><b>${L("Category", "Kategorija")}</b><input type="text" name="category" maxlength="48" value="${escapeHtml(channel.category)}"></label>
              <label><b>${L("Tags, separated by commas", "Oznake, ločene z vejico")}</b><input type="text" name="tags" maxlength="120" value="${escapeHtml(parseTags(channel.tags).join(", "))}"></label>
            </div>
            <label><b>${L("About", "O kanalu")}</b><textarea name="bio" rows="2" maxlength="500">${escapeHtml(channel.bio)}</textarea></label>
            <label><b>${L("Pinned chat message", "Pripeto sporočilo")}</b><input type="text" name="pinned_message" maxlength="200" value="${escapeHtml(channel.pinned_message)}"></label>
            <label><b>${L("Chat slow mode", "Počasni klepet")}</b><select name="slow_mode_sec">${[0, 3, 5, 10, 30, 60, 120].map((s) => `<option value="${s}" ${s === channel.slow_mode_sec ? "selected" : ""}>${s ? `${s} s` : L("Off", "Izklopljen")}</option>`).join("")}</select></label>
            ${user.role === "admin" ? `<label><b>${t.hlsUrlLabel}</b><input type="url" name="hls_url" maxlength="300" value="${escapeHtml(channel.hls_url)}" placeholder="https://example.com/live.m3u8"><small>${L("Shows this channel as always live. Leave empty for OBS and studio streams.", "Kanal bo vedno prikazan v živo. Za OBS in studio pusti prazno.")}</small></label>` : ""}
            ${user.role === "admin" ? `<fieldset class="quality-choice"><legend>🎬 ${L("Video qualities", "Kakovosti videa")}</legend>
              <input type="hidden" name="quality_form" value="1">
              <label class="check"><input type="checkbox" name="quality_auto" value="1" ${channel.qualities ? "" : "checked"}> ${L("Automatic (what this server can handle)", "Samodejno (kar zmore ta strežnik)")}</label>
              <div class="filter-row">${Object.keys(LADDER).reverse().map((h) => `<label class="check"><input type="checkbox" name="qualities" value="${h}" ${channel.qualities.split(",").includes(h) ? "checked" : ""}> ${h}p</label>`).join("")}</div>
              <small>${L("Untick Automatic to choose yourself. Your original stream is always there; tick nothing to send only that. Counts from the next stream. Each version needs a graphics card or a fast processor.", "Za lastno izbiro odznači Samodejno. Tvoj izvirni stream je vedno na voljo; če ne izbereš ničesar, se pošilja le ta. Velja od naslednjega streama. Vsaka različica potrebuje grafično kartico ali hiter procesor.")}</small></fieldset>` : ""}
            <button type="submit" class="btn-pink">💾 ${L("SAVE", "SHRANI")}</button>
          </form>
        </div>

        <div class="brutal-box">
          <h3>📡 OBS</h3>
          <p>${L("In OBS open Settings, Stream, pick Custom and fill in:", "V OBS odpri Settings, Stream, izberi Custom in vpiši:")}</p>
          <b>${t.rtmpUrlLabel}</b><div class="code-box">${escapeHtml(RTMP_PUBLIC_URL || `rtmp://${req.hostname}:1935/live`)}</div>
          <b>${t.streamKeyLabel}</b>
          <details class="code-box"><summary>${L("Show (keep it secret)", "Pokaži (ne deli z nikomer)")}</summary>${escapeHtml(`${channel.slug}?key=${channel.stream_key}`)}</details>
          <p><small>${process.env.RELAY_API_URL ? L("The channel goes live by itself a few seconds after you start OBS. Set the keyframe interval to 2 s.", "Kanal gre v živo sam, nekaj sekund po zagonu OBS. Keyframe interval nastavi na 2 s.") : L("The OBS relay is not connected on this server. Start it with Docker Compose.", "OBS relay na tem strežniku ni povezan. Zaženi ga z Docker Compose.")}</small></p>
          <form method="POST" action="/studio/action" data-confirm="${L("The old key stops working. Continue?", "Stari ključ ne bo več deloval. Nadaljujem?")}">${field("regen_key")}<button type="submit" class="btn-small">🔑 ${t.regenerateKey}</button></form>
        </div>

        <div class="brutal-box">
          <h3>📊 ${t.pollHeading}</h3>
          ${poll ? `<p><b>${escapeHtml(poll.question)}</b><br>${escapeHtml(poll.option_a)}: ${poll.votes_a} &middot; ${escapeHtml(poll.option_b)}: ${poll.votes_b}</p>
            <form method="POST" action="/studio/action">${field("close_poll")}<button type="submit" class="btn-hot">${t.pollEnd}</button></form>` : `
          <form method="POST" action="/studio/poll" class="form-grid">
            ${field()}
            <label><b>${L("Question", "Vprašanje")}</b><input type="text" name="question" required maxlength="120"></label>
            <div class="two-col"><label><b>A</b><input type="text" name="option_a" required maxlength="40" value="SEJ BO"></label>
              <label><b>B</b><input type="text" name="option_b" required maxlength="40" value="SEJ NE BO"></label></div>
            <button type="submit" class="btn-lime">📊 ${t.pollCreate}</button>
          </form>`}
        </div>

        ${social.studioExtras(req, channel, field)}

        <div class="brutal-box">
          <h3>🧹 ${L("MODERATION", "MODERIRANJE")}</h3>
          <p>${L("Point at a chat message to delete it, mute its author for 10 minutes or ban them.", "Pomakni se na sporočilo, da ga izbrišeš, avtorja utišaš za 10 minut ali mu prepoveš klepet.")}</p>
          <div class="filter-row">
            <form method="POST" action="/studio/action" data-confirm="${L("Delete all chat messages?", "Izbrišem vsa sporočila?")}">${field("clear_chat")}<button type="submit" class="btn-hot btn-small">${L("Clear chat", "Počisti klepet")}</button></form>
            <form method="POST" action="/studio/action">${field("clear_bans")}<button type="submit" class="btn-small">${L("Lift all chat bans", "Odpravi vse prepovedi")}</button></form>
            <form method="POST" action="/studio/action" data-confirm="${L("Delete this channel with all its videos and chat? This cannot be undone.", "Izbrišem kanal z vsemi videi in klepetom? Tega ni mogoče razveljaviti.")}">${field("delete_channel")}<button type="submit" class="btn-danger btn-small">${L("Delete channel", "Izbriši kanal")}</button></form>
          </div>
        </div>
      </div>
    </div>`
  }));
});

function ownChannel(req, res, next) {
  const channel = findChannel(req.body.slug);
  if (!canManage(getUser(req), channel)) return res.status(403).json({ error: "Not your channel" });
  req.channel = channel;
  next();
}

social.register(app, { findChannel, findVideo, grid, message, ownChannel, requireLogin, sectionHead });

app.post("/studio/update", ownChannel, (req, res) => {
  const { channel, body } = req;
  const hls = text(body.hls_url, 300);
  const hlsUrl = getUser(req).role !== "admin" ? channel.hls_url : /^https?:\/\//i.test(hls) ? hls : "";
  const title = text(body.title, 140) || channel.title;
  if (getUser(req).role === "admin" && body.quality_form) {
    const chosen = Object.keys(LADDER).reverse().filter((h) => [body.qualities].flat().includes(h)).join(",") || "none";
    db.prepare("UPDATE channels SET qualities = ? WHERE slug = ?").run(body.quality_auto ? "" : chosen, channel.slug);
  }
  const pinned = text(body.pinned_message, 200);
  const tags = text(body.tags, 120).split(",").map((s) => s.trim()).filter(Boolean).slice(0, 6);
  db.prepare(`UPDATE channels SET title = ?, category = ?, tags = ?, bio = ?, pinned_message = ?, slow_mode_sec = ?, hls_url = ?, started_at = ? WHERE slug = ?`)
    .run(title, text(body.category, 48) || "Just Sejbosejbo", JSON.stringify(tags), text(body.bio, 500), pinned,
      Math.min(Math.max(Math.floor(Number(body.slow_mode_sec)) || 0, 0), 600), hlsUrl,
      hlsUrl !== channel.hls_url ? new Date().toISOString() : channel.started_at, channel.slug);
  broadcastToChannel(channel.slug, { type: "channel_update", title, pinned });
  res.redirect(303, `/studio?channel=${channel.slug}`);
});

app.post("/studio/poll", ownChannel, (req, res) => {
  const { slug } = req.channel;
  db.prepare("UPDATE polls SET status = 'closed' WHERE channel_slug = ?").run(slug);
  db.prepare("INSERT INTO polls (channel_slug, question, option_a, option_b, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(slug, text(req.body.question, 120) || "SEJBOSEJBO?", text(req.body.option_a, 40) || "SEJ BO", text(req.body.option_b, 40) || "SEJ NE BO", new Date().toISOString());
  broadcastToChannel(slug, { type: "poll", poll: activePoll(slug) });
  res.redirect(303, `/studio?channel=${slug}`);
});

app.post("/studio/action", ownChannel, (req, res) => {
  const { channel } = req;
  const { slug } = channel;
  const { action } = req.body;
  if (action === "regen_key") {
    db.prepare("UPDATE channels SET stream_key = ? WHERE slug = ?").run(newStreamKey(), slug);
  } else if (action === "close_poll") {
    db.prepare("UPDATE polls SET status = 'closed' WHERE channel_slug = ?").run(slug);
    broadcastToChannel(slug, { type: "poll", poll: null });
  } else if (action === "clear_chat") {
    db.prepare("DELETE FROM chat_messages WHERE channel_slug = ?").run(slug);
    broadcastToChannel(slug, { type: "chat_clear" });
  } else if (action === "clear_bans") {
    db.prepare("DELETE FROM chat_bans WHERE channel_slug = ?").run(slug);
  } else if (action === "delete_channel") {
    if (getLive(channel)) return message(req, res.status(409), "409", translator(req)("Stop the live stream first.", "Najprej ustavi stream."));
    deleteChannel(slug);
    return res.redirect(303, "/browse");
  }
  res.redirect(303, `/studio?channel=${slug}`);
});

// --- THE SWEAT / BOTTLE CAP SHRINE (/sweat) ---------------------------------
app.get("/sweat", (req, res) => {
  const t = getCopy(req);
  const worships = getMetaInt("cap_worships", 4209);

  const body = `
    <div class="brutal-box" style="background:#0d0d12;color:#fff;border-color:var(--hot);box-shadow:8px 8px 0 var(--pink);padding:24px;">
      <div style="text-align:center;max-width:780px;margin:0 auto 20px;">
        <span class="tag-badge" style="background:var(--danger);color:#fff;">CLASSIFIED 24/7 BOTTLE CAP FEED</span>
        <h1 style="font-size:clamp(32px,5vw,58px);color:var(--hot);margin:10px 0;">🧢 ${t.sweatHeading}</h1>
        <p style="font-size:19px;">${t.sweatSub}</p>
      </div>

      <div class="player-frame" style="max-width:860px;margin:0 auto 24px;border-color:var(--hot);">
        ${synth("sweat_rift", "THE BOTTLE CAP — 0 BLINKS — NOT FOR SALE")}
        <div class="player-crt-scanlines"></div>
      </div>

      <div style="text-align:center;margin:24px 0;">
        <button type="button" class="btn-hot" style="font-size:26px;padding:16px 32px;" data-bow-cap-btn>
          🙇 BOW TO THE BOTTLE CAP (+10 🧢)
        </button>
        <p style="font-size:20px;font-weight:900;margin-top:12px;">
          The Bottle Cap has been bowed to <span data-bow-cap-count style="color:var(--hot);">${worships.toLocaleString("en-US")}</span> times.
        </p>
      </div>

      <div class="grid-clips" style="margin-top:24px;">
        <div class="brutal-box" style="background:#181822;color:#fff;border-color:var(--cyan);">
          <div style="font-size:13px;color:var(--cyan);">BOTTLE CAPS OWNED</div>
          <div style="font-size:32px;font-weight:900;">1 (ONE)</div>
          <div style="font-size:13px;opacity:0.75;">Offers made: ∞. Offers accepted: 0.</div>
        </div>
        <div class="brutal-box" style="background:#181822;color:#fff;border-color:var(--pink);">
          <div style="font-size:13px;color:var(--pink);">VERIFIED RANK</div>
          <div style="font-size:32px;font-weight:900;">ABOVE THE CHART</div>
          <div style="font-size:13px;opacity:0.75;">The ladder ran out. He kept climbing.</div>
        </div>
        <div class="brutal-box" style="background:#181822;color:#fff;border-color:var(--lime);">
          <div style="font-size:13px;color:var(--lime);">KDA & BLINK RATE</div>
          <div style="font-size:32px;font-weight:900;">YES / 0.00</div>
          <div style="font-size:13px;opacity:0.75;">He bought the whole ISP so nobody could unplug the router.</div>
        </div>
      </div>
    </div>
  `;

  res.send(layout({ title: "THE SWEAT — Bottle Cap Cam", body, req, activeNav: "sweat", activeChannelSlug: "the_sweat" }));
});

// --- ADMIN ------------------------------------------------------------------
app.get("/admin", wrap(async (req, res) => {
  const L = translator(req);
  const encoder = await getEncoder();
  const reports = db.prepare("SELECT * FROM reports ORDER BY id DESC LIMIT 100").all();
  const channels = getAllChannels();
  const videos = db.prepare("SELECT * FROM clips WHERE status = 'ready' ORDER BY id DESC LIMIT 30").all();
  const users = db.prepare("SELECT * FROM users WHERE id > 0 ORDER BY id DESC LIMIT 200").all();
  const disk = fs.statfsSync(uploadDir);
  const used = fs.readdirSync(uploadDir).reduce((sum, f) => sum + fs.statSync(path.join(uploadDir, f)).size, 0);
  const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  const action = (id, name, label, color, confirm = "") => `
    <form method="POST" action="/admin/user" ${confirm ? `data-confirm="${confirm}"` : ""}><input type="hidden" name="id" value="${id}">
      <button type="submit" name="action" value="${name}" class="btn-small ${color}">${label}</button></form>`;
  res.send(layout({
    title: "Admin", req, activeNav: "admin",
    body: `
    ${sectionHead("🛡️ ADMIN", `${L("Videos use", "Videi zasedajo")} ${gb(used)}, ${L("free on disk", "prosto na disku")}: ${gb(disk.bavail * disk.bsize)}. ${L("Viewers now", "Gledalcev zdaj")}: ${channels.reduce((sum, c) => sum + c.viewers, 0)}.`)}
    <div class="studio-grid">
      <div class="stack">
        <div class="brutal-box"><h3>🎬 ${L("VIDEO ENGINE", "VIDEO")}</h3>
          <p>${encoder.available
            ? `<b>${L("Encoder", "Kodirnik")}:</b> ${escapeHtml(encoder.label)}${encoder.name === "cpu" ? ` (${L("no graphics card found, see the GPU guide in the README", "grafične kartice ni, glej navodila za GPU v README")})` : ` GPU ✓`}<br><b>${L("Qualities", "Kakovosti")}:</b> original, ${defaultHeights(encoder).map((h) => `${h}p`).join(", ")}`
            : L("FFmpeg is not installed: viewers get only the original quality.", "FFmpeg ni nameščen: gledalci dobijo le izvirno kakovost.")}
          <br><b>${L("Video traffic now", "Video promet zdaj")}:</b> ${(bandwidth.traffic() / 1000).toFixed(1)} Mbit/s${bandwidth.LIMIT ? ` / ${bandwidth.LIMIT / 1000}` : ""}
          ${process.env.CDN_URL ? `<br><b>CDN:</b> ${escapeHtml(process.env.CDN_URL)}` : ""}
          <br><b>${L("Videos waiting for smaller versions", "Videi, ki čakajo na manjše različice")}:</b> ${waitingVideos()}</p>
        </div>
        <div class="brutal-box"><h3>🚩 ${L("REPORTS", "PRIJAVE")} (${reports.length})</h3>
          ${reports.map((r) => `<div class="admin-row"><div><a href="${escapeHtml(r.url)}"><strong>${escapeHtml(r.subject)}</strong></a><br>${escapeHtml(r.reason)}<br><small>${escapeHtml(r.reporter)} &middot; ${formatDate(r.created_at)}</small></div>
            <form method="POST" action="/admin/report"><input type="hidden" name="id" value="${r.id}"><button type="submit" class="btn-small btn-lime">${L("Done", "Urejeno")}</button></form></div>`).join("") || `<p>${L("No reports.", "Ni prijav.")}</p>`}
        </div>
        <div class="brutal-box"><h3>📡 ${L("CHANNELS", "KANALI")} (${channels.length})</h3>
          ${channels.map((c) => `<div class="admin-row"><div><strong>${c.is_live ? "🔴 " : ""}${escapeHtml(c.name)}</strong><br><small>/live/${c.slug} &middot; 💛 ${c.followers} &middot; ${L("owner", "lastnik")}: ${escapeHtml(db.prepare("SELECT username FROM users WHERE id = ?").get(c.owner_id)?.username || "?")}</small></div>
            <a class="button btn-small btn-hot" href="/studio?channel=${c.slug}">${L("Manage", "Uredi")}</a></div>`).join("")}
          <a class="button btn-pink" href="/browse#create">➕ ${L("New channel", "Nov kanal")}</a>
        </div>
        <div class="brutal-box"><h3>👥 ${L("ACCOUNTS", "RAČUNI")} (${users.length})</h3>
          ${users.map((u) => `<div class="admin-row"><div><strong>${escapeHtml(u.username)}</strong> ${u.role === "admin" ? "🛡️" : ""}${u.banned ? "🚫" : ""}<br><small>${formatDate(u.created_at)} &middot; ${u.caps} 🧢</small></div>
            <div class="filter-row">
              ${action(u.id, u.banned ? "unban" : "ban", u.banned ? L("Unblock", "Odblokiraj") : L("Block", "Blokiraj"), "btn-hot")}
              ${action(u.id, "reset", L("New password", "Novo geslo"), "")}
              ${action(u.id, "delete", L("Delete", "Izbriši"), "btn-danger", L("Delete this account with its channels and videos?", "Izbrišem račun s kanali in videi?"))}
            </div></div>`).join("") || `<p>${L("No accounts yet.", "Računov še ni.")}</p>`}
        </div>
      </div>
      <div class="brutal-box"><h3>🎞️ ${L("LATEST VIDEOS", "NAJNOVEJŠI VIDEI")}</h3>
        ${videos.map((v) => `<div class="admin-row"><div><a href="/watch/${v.id}"><strong>${escapeHtml(v.title)}</strong></a><br><small>${escapeHtml(v.creator)} &middot; ${formatDuration(v.duration_sec)} &middot; ${v.views} 👁️</small></div>
          <form method="POST" action="/watch/${v.id}/delete" data-confirm="${L("Delete this video for good?", "Dokončno izbrišem ta video?")}"><button type="submit" class="btn-danger btn-small">${L("Delete", "Izbriši")}</button></form></div>`).join("") || `<p>${L("No videos yet.", "Videov še ni.")}</p>`}
      </div>
    </div>`
  }));
}));

app.post("/admin/user", wrap(async (req, res) => {
  const L = translator(req);
  const user = db.prepare("SELECT * FROM users WHERE id = ? AND id > 0").get(Number(req.body.id) || 0);
  if (!user) return res.redirect(303, "/admin");
  const { action } = req.body;
  if (action === "ban" || action === "unban") {
    db.prepare("UPDATE users SET banned = ? WHERE id = ?").run(action === "ban" ? 1 : 0, user.id);
    if (action === "ban") kickUser(user.id);
  } else if (action === "reset") {
    const password = crypto.randomBytes(9).toString("base64url");
    db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(await hashPassword(password), user.id);
    kickUser(user.id);
    return message(req, res, L("New password", "Novo geslo"), `${user.username}: ${password}`);
  } else if (action === "delete" && !deleteUser(user.id)) {
    return message(req, res.status(409), "409", L("One of their channels is live. Block the account first.", "Eden od njihovih kanalov je v živo. Najprej blokiraj račun."));
  }
  res.redirect(303, "/admin");
}));

// --- JSON REST API (/api/v1/*) ----------------------------------------------
// Channel rows contain the secret stream key, so public fields are listed explicitly
function publicChannel(ch) {
  const { slug, name, title, category, tags, tagsList, avatar_color, banner_accent, bio, is_live, live, synth_preset, hls_url,
    followers, sejbo_up, sejbo_down, slow_mode_sec, pinned_message, viewers, sejbometer } = ch;
  return { slug, name, title, category, tags, tagsList, avatar_color, banner_accent, bio, is_live, live, synth_preset, hls_url,
    followers, sejbo_up, sejbo_down, slow_mode_sec, pinned_message, viewers, sejbometer };
}

app.get("/health", (_req, res) => {
  db.prepare("SELECT 1").get();
  res.json({ ok: true, service: "sejbosejbo-live", version: VERSION });
});

app.get("/api/v1/status", (_req, res) => {
  const channels = getAllChannels();
  const main = channels[0];
  res.json({
    online: Boolean(main?.is_live), viewerCount: main?.viewers || 0, streamTitle: main?.title || "",
    sejbometer: main?.sejbometer || 0, version: VERSION, channels: channels.map(publicChannel)
  });
});

app.get("/api/v1/channels", (_req, res) => res.json({ channels: getAllChannels().map(publicChannel) }));

app.get("/api/v1/videos", (_req, res) => {
  const videos = db.prepare(`
    SELECT id, channel_slug, channel_name, title, description, creator, kind, filename, duration_sec, views, upvotes, downvotes, created_at,
      poster_data <> '' AS has_poster FROM clips WHERE status = 'ready' ORDER BY id DESC LIMIT 50`).all();
  res.json({ videos: videos.map(({ filename, has_poster, ...v }) => ({ ...v, url: filename ? `/uploads/${filename}` : null, poster: has_poster ? `/poster/${v.id}.jpg` : null })) });
});

// MediaMTX asks here before accepting an OBS stream (authMethod: http). Watching is public.
app.post("/api/v1/ingest/auth", (req, res) => {
  const { action, path: streamPath, query } = req.body || {};
  // "api" is only reachable inside the Docker network, see docker-compose.yml
  if (["read", "playback", "api"].includes(action)) return res.sendStatus(200);
  const slug = String(streamPath || "").match(/^live\/([a-z0-9_-]+)$/)?.[1];
  const channel = action === "publish" && slug ? findChannel(slug) : null;
  const blocked = channel && db.prepare("SELECT banned FROM users WHERE id = ?").get(channel.owner_id)?.banned;
  const key = new URLSearchParams(String(query || "")).get("key") || "";
  res.sendStatus(channel && !blocked && safeEqual(key, channel.stream_key) ? 200 : 401);
});

app.post("/api/v1/channels/:slug/follow", rateLimit("follow", 30, 60000), requireLogin, (req, res) => {
  const channel = findChannel(req.params.slug);
  if (!channel) return res.status(404).json({ error: "Channel not found" });
  const { id } = getUser(req);
  const following = Boolean(req.body?.follow);
  if (following) db.prepare("INSERT OR IGNORE INTO follows (user_id, channel_slug, created_at) VALUES (?, ?, ?)").run(id, channel.slug, new Date().toISOString());
  else db.prepare("DELETE FROM follows WHERE user_id = ? AND channel_slug = ?").run(id, channel.slug);
  res.json({ ok: true, following, followers: withLiveInfo(channel).followers });
});

app.post("/api/v1/channels/:slug/vote", rateLimit("vote", 30, 60000), (req, res) => {
  const column = req.body?.direction === "down" ? "sejbo_down" : "sejbo_up";
  db.prepare(`UPDATE channels SET ${column} = ${column} + 1 WHERE slug = ?`).run(req.params.slug);
  const meter = broadcastMeter(req.params.slug);
  if (!meter) return res.status(404).json({ error: "Channel not found" });
  res.json({ ok: true, ...meter });
});

app.post("/api/v1/polls/:id/vote", rateLimit("poll", 10, 60000), (req, res) => {
  const poll = db.prepare("SELECT * FROM polls WHERE id = ? AND status = 'open'").get(Number(req.params.id) || 0);
  if (!poll) return res.status(404).json({ error: "Poll is closed" });
  const user = getUser(req);
  const voted = db.prepare("INSERT OR IGNORE INTO poll_votes (poll_id, voter) VALUES (?, ?)").run(poll.id, user ? `u${user.id}` : guestKey(req.ip));
  if (!voted.changes) return res.status(409).json({ error: "You already voted" });
  const column = req.body?.option === "b" ? "votes_b" : "votes_a";
  db.prepare(`UPDATE polls SET ${column} = ${column} + 1 WHERE id = ?`).run(poll.id);
  const updated = activePoll(poll.channel_slug);
  broadcastToChannel(poll.channel_slug, { type: "poll", poll: updated });
  res.json({ ok: true, poll: updated });
});

// Saves the last 30 seconds of a live stream
app.post("/api/v1/channels/:slug/clip", rateLimit("clip", 5, 60000), requireLogin, wrap(async (req, res) => {
  const L = translator(req);
  const channel = findChannel(req.params.slug);
  if (!channel || !getLive(channel)) return res.status(409).json({ error: L("This channel is not live.", "Ta kanal ni v živo.") });
  const clip = await saveLiveClip(channel.slug);
  if (!clip) return res.status(409).json({ error: L("Nothing to clip yet.", "Ni še česa izrezati.") });
  const id = saveVideo({ channel, user: getUser(req), kind: "clip", title: text(req.body?.title, 120) || channel.title, ...clip });
  workOnVideos();
  res.json({ ok: true, id, url: `/watch/${id}` });
}));

app.post("/api/v1/clips/:id/vote", rateLimit("clipvote", 30, 60000), (req, res) => {
  const clip = findVideo(req.params.id);
  if (!clip) return res.status(404).json({ error: "Video not found" });
  const user = getUser(req);
  const voter = user ? `u${user.id}` : guestKey(req.ip);
  const value = [1, -1].includes(Number(req.body?.value)) ? Number(req.body.value) : 0;
  const before = db.prepare("SELECT value FROM clip_votes WHERE clip_id = ? AND device_id = ?").get(clip.id, voter)?.value || 0;
  if (value) db.prepare("INSERT OR REPLACE INTO clip_votes (clip_id, device_id, value) VALUES (?, ?, ?)").run(clip.id, voter, value);
  else db.prepare("DELETE FROM clip_votes WHERE clip_id = ? AND device_id = ?").run(clip.id, voter);
  const upvotes = Math.max(0, clip.upvotes + (value === 1) - (before === 1));
  const downvotes = Math.max(0, clip.downvotes + (value === -1) - (before === -1));
  db.prepare("UPDATE clips SET upvotes = ?, downvotes = ? WHERE id = ?").run(upvotes, downvotes, clip.id);
  res.json({ ok: true, id: clip.id, value, upvotes, downvotes });
});

app.post("/api/v1/cap/worship", rateLimit("worship", 60, 60000), (req, res) => {
  const user = getUser(req);
  // The shrine pays out at most ten times an hour
  const caps = user ? addCaps(user.id, allow(`bow:${user.id}`, 10, 3600000) ? 10 : 0) : undefined;
  res.json({ ok: true, count: incrementMeta("cap_worships", 1, 4209), caps });
});

// --- SEARCH ENGINES, ERRORS, START ------------------------------------------
app.get("/robots.txt", (_req, res) => {
  res.type("txt").send(`User-agent: *\nDisallow: /admin\nDisallow: /studio\nDisallow: /account\nDisallow: /chat/\nDisallow: /search\n${SITE_URL ? `Sitemap: ${SITE_URL}/sitemap.xml\n` : ""}`);
});

app.get("/sitemap.xml", (req, res) => {
  if (!SITE_URL) return notFound(req, res);
  const urls = ["/", "/browse", "/videos", "/sweat",
    ...db.prepare("SELECT slug FROM channels").all().map((c) => `/live/${c.slug}`),
    ...db.prepare("SELECT id FROM clips WHERE status = 'ready' ORDER BY id DESC LIMIT 5000").all().map((v) => `/watch/${v.id}`)];
  res.type("xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${escapeHtml(SITE_URL + u)}</loc></url>`).join("")}</urlset>`);
});

app.use(notFound);

// Never show stack traces to visitors
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || (err.code === "LIMIT_FILE_SIZE" ? 413 : err instanceof multer.MulterError ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).send(status >= 500 ? "Something broke. Very Sejbosejbo." : escapeHtml(err.message));
});

function housekeeping() {
  deleteOldRecordings();
  // Keep the last 500 chat messages of each channel
  for (const { slug } of db.prepare("SELECT slug FROM channels").all()) {
    db.prepare(`DELETE FROM chat_messages WHERE channel_slug = ?1 AND id <= (
      SELECT id FROM chat_messages WHERE channel_slug = ?1 ORDER BY id DESC LIMIT 1 OFFSET 500)`).run(slug);
  }
  db.prepare("DELETE FROM chat_bans WHERE until < ?").run(Date.now());
  const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  db.prepare("DELETE FROM notifications WHERE created_at < ?").run(monthAgo);
  db.prepare("DELETE FROM schedule WHERE starts_at < ?").run(new Date(Date.now() - 86400000).toISOString());
}

server.listen(PORT, () => {
  console.log(`[SEJBOSEJBO.TV] Live Streaming Server running at http://localhost:${PORT}`);
  getEncoder();
  recoverRecordings().catch((err) => console.error("[vod]", err));
  housekeeping();
  setInterval(housekeeping, 3600000).unref();
});

// Finish recordings before exiting, for example during an update
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log("[SEJBOSEJBO.TV] Stopping, saving recordings...");
  server.close();
  pauseVideoWork(true);
  for (const ws of wss.clients) ws.terminate();
  stopAllRelayStreams();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await Promise.allSettled(finishing);
  stopRelay();
  db.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
