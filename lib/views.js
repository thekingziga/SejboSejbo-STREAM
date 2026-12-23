// Shared HTML: page frame, cards and the live page.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { getCopy, getLang, withLang } = require("./i18n");
const { db, rootDir, getMetaInt, incrementMeta } = require("./store");
const { canManage, getUser } = require("./security");
const { getLive, publicUrl } = require("./broadcast");
const { REWARDS, activePoll, computeSejbometer, getLiveViewerCount, isModerator } = require("./liveHub");

const VERSION = require("../package.json").version;
const SITE_NAME = process.env.SITE_NAME || "SEJBOSEJBO.TV";
const SITE_URL = (process.env.SITE_URL || "").replace(/\/$/, "");
const TIMEZONE = process.env.SITE_TIMEZONE || "Europe/Ljubljana";

// Runs before first paint, so dark mode does not flash. Allowed in the CSP by its hash.
const THEME_SCRIPT = `try{if(localStorage.getItem("sejbosejbo_theme")==="dark")document.documentElement.setAttribute("data-theme","dark")}catch(e){}`;
const THEME_SCRIPT_HASH = `'sha256-${crypto.createHash("sha256").update(THEME_SCRIPT).digest("base64")}'`;

const assetVersions = new Map();
function assetUrl(file) {
  if (!assetVersions.has(file)) {
    const content = fs.readFileSync(path.join(rootDir, "public", file));
    assetVersions.set(file, crypto.createHash("sha1").update(content).digest("hex").slice(0, 10));
  }
  return `/public/${file}?v=${assetVersions.get(file)}`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Picks the text for the visitor's language
function translator(req) {
  const sl = getLang(req) === "sl";
  return (en, slovenian) => (sl ? slovenian : en);
}

function formatDate(iso) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: TIMEZONE
  }).format(new Date(iso));
}

function formatDuration(totalSeconds) {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = String(Math.floor(totalSeconds % 60)).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function parseTags(text) {
  try {
    const tags = JSON.parse(text || "[]");
    return Array.isArray(tags) ? tags : [];
  } catch {
    return [];
  }
}

function withLiveInfo(ch) {
  const live = getLive(ch);
  return {
    ...ch,
    live,
    is_live: live ? 1 : 0,
    viewers: getLiveViewerCount(ch.slug),
    followers: db.prepare("SELECT COUNT(*) AS c FROM follows WHERE channel_slug = ?").get(ch.slug).c,
    sejbometer: computeSejbometer(ch),
    tagsList: parseTags(ch.tags)
  };
}

// Live channels first, busiest first
function sortChannels(rows) {
  return rows.map(withLiveInfo).sort((a, b) => b.is_live - a.is_live || b.viewers - a.viewers || b.followers - a.followers);
}

function getAllChannels() {
  return sortChannels(db.prepare("SELECT * FROM channels").all());
}

function layout({ title, body, req, activeNav = "", activeChannelSlug = "", meta = {}, scripts = [] }) {
  const lang = getLang(req);
  const t = getCopy(req);
  const L = translator(req);
  const user = getUser(req);
  const channels = getAllChannels();
  const currentPath = escapeHtml(req.originalUrl.split("?")[0]);
  const query = new URLSearchParams(req.query);
  const langLink = (code) => {
    query.set("lang", code);
    return `${currentPath}?${escapeHtml(query.toString())}`;
  };
  const nav = (key, href, label, extra = "") =>
    `<a class="${extra} ${activeNav === key ? "active" : ""}" href="${withLang(req, href)}">${label}</a>`;
  const pageUrl = SITE_URL ? SITE_URL + req.originalUrl.split("?")[0] : "";
  const image = meta.image || (SITE_URL ? `${SITE_URL}/public/logo.png` : "");
  const description = meta.description || t.tagline;
  const unseen = user ? db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND seen = 0").get(user.id).c : 0;
  const visits = incrementMeta("visits", 1, 14820);
  const videos = db.prepare("SELECT COUNT(*) AS c FROM clips WHERE status = 'ready'").get().c;

  return `<!doctype html>
<html lang="${t.htmlLang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | ${escapeHtml(SITE_NAME)}</title>
  <link rel="icon" type="image/png" href="/public/favicon.png">
  <link rel="apple-touch-icon" href="/public/apple-touch-icon.png">
  <meta name="theme-color" content="#ff66cc">
  <meta name="description" content="${escapeHtml(description)}">
  <meta property="og:site_name" content="${escapeHtml(SITE_NAME)}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:type" content="${meta.type || "website"}">
  ${pageUrl ? `<meta property="og:url" content="${escapeHtml(pageUrl)}"><link rel="canonical" href="${escapeHtml(pageUrl)}">` : ""}
  ${image ? `<meta property="og:image" content="${escapeHtml(image)}"><meta name="twitter:card" content="summary_large_image">` : ""}
  <script>${THEME_SCRIPT}</script>
  <link rel="stylesheet" href="${assetUrl("styles.css")}">
</head>
<body data-user="${user ? escapeHtml(user.username) : ""}">
  <header class="topbar">
    <a href="${withLang(req, "/")}" class="brand">
      <img class="brand-mark" src="/public/logo.png" alt="">
      <span>SEJBOSEJBO</span>
      <span class="brand-tv-pill">LIVE TV</span>
    </a>
    <form class="search-form" action="/search" role="search">
      <input type="search" name="q" value="${escapeHtml(activeNav === "search" ? req.query.q : "")}" maxlength="80" required
        placeholder="${L("Search", "Išči")}" aria-label="${L("Search channels and videos", "Išči kanale in videe")}">
      <button type="submit" class="btn-hot" aria-label="${L("Search", "Išči")}">🔍</button>
    </form>
    <div class="topbar-right">
      ${user
        ? `<a class="cap-wallet" href="${withLang(req, "/account")}" title="${t.capsBalance}">🧢 <span data-caps-balance>${user.caps}</span></a>
           <a class="bell" href="${withLang(req, "/notifications")}" aria-label="${L("Notifications", "Obvestila")}">🔔${unseen ? `<span>${unseen > 99 ? "99+" : unseen}</span>` : ""}</a>
           <a class="user-pill" href="${withLang(req, "/account")}">${escapeHtml(user.username)}</a>`
        : `<a class="button btn-pink btn-small" href="${withLang(req, `/login?next=${encodeURIComponent(req.originalUrl)}`)}">${L("Log in", "Prijava")}</a>`}
      <button type="button" class="music-toggle" data-music-toggle hidden aria-pressed="false" title="${t.musicToggle}"><span data-music-icon>🔈</span></button>
      <button type="button" class="theme-toggle" data-theme-toggle aria-pressed="false" title="${t.themeToggle}"><span data-theme-icon>🌙</span></button>
      <div class="language-switch" aria-label="Language switch">
        <a class="${lang === "en" ? "active" : ""}" href="${langLink("en")}">ENG</a>
        <span>/</span>
        <a class="${lang === "sl" ? "active" : ""}" href="${langLink("sl")}">SLO</a>
      </div>
    </div>
    <nav class="main-nav">
      ${nav("live", "/", `🔴 ${t.navLive}`)}
      ${nav("browse", "/browse", `📺 ${t.navBrowse}`)}
      ${nav("clips", "/videos", `🎞️ ${L("videos", "videi")}`)}
      ${user ? nav("following", "/following", `💛 ${L("following", "spremljam")}`) + nav("playlists", "/playlists", `📂 ${L("playlists", "seznami")}`) + nav("history", "/history", `🕘 ${L("history", "zgodovina")}`) : ""}
      ${nav("multistream", "/multistream", `🎛️ ${t.navMultistream}`)}
      ${nav("sweat", "/sweat", `🧢 ${t.navSweat}`)}
      ${nav("studio", "/studio", `🎥 ${t.navStudio}`, "nav-studio")}
      ${user?.role === "admin" ? nav("admin", "/admin", `🛡️ ${t.navAdmin}`) : ""}
    </nav>
  </header>

  <div class="channel-ribbon" aria-label="Channels">
    ${channels.slice(0, 20).map((ch) => `
      <a class="channel-pill ${ch.slug === activeChannelSlug ? "active" : ""}" href="${withLang(req, `/live/${ch.slug}`)}">
        <span class="channel-dot ${ch.is_live ? "" : "offline"}"></span>
        <span>${escapeHtml(ch.name)}</span>
        ${ch.is_live ? `<span class="channel-pill-viewers">${ch.viewers}</span>` : ""}
      </a>`).join("")}
  </div>

  <audio data-music-audio loop preload="none">
    <source src="/public/theme.m4a" type="audio/mp4">
    <source src="/public/theme.mp3" type="audio/mpeg">
  </audio>

  <main>
    ${body}
    <section class="alive">
      <div><b>${t.visitors}:</b> ${visits.toLocaleString("en-US")}</div>
      <div><b>${t.totalStreams}:</b> ${channels.length}</div>
      <div><b>${t.clipsArchived}:</b> ${videos}</div>
      <div><b>${t.capWorships}:</b> ${getMetaInt("cap_worships", 4209).toLocaleString("en-US")}</div>
      <div><b>${t.randomQuote}:</b> ${escapeHtml(t.quotes[Math.floor(Math.random() * t.quotes.length)])}</div>
    </section>
  </main>

  <footer>
    ${t.official}
    <p class="footer-links">
      <a href="${withLang(req, "/studio")}">OBS / RTMP</a> &middot;
      <a href="/api/v1/status">JSON API</a> &middot;
      <a href="${withLang(req, "/sweat")}">The Bottle Cap Shrine</a>
    </p>
    <p class="footer-version">sejbosejbo-live v${VERSION}</p>
  </footer>

  ${["player.js", "main.js", ...scripts].map((file) => `<script src="${assetUrl(file)}"></script>`).join("\n  ")}
</body>
</html>`;
}

function synth(preset, title, extra = "") {
  return `<canvas class="player-canvas" ${extra} data-synth-canvas data-synth-preset="${escapeHtml(preset)}" data-stream-title="${escapeHtml(title)}"></canvas>`;
}

function channelCard(req, ch) {
  const t = getCopy(req);
  return `
    <a class="card" href="${withLang(req, `/live/${ch.slug}`)}">
      <div class="card-media">
        ${synth(ch.synth_preset, ch.title)}
        ${ch.live ? `<img class="card-thumb" src="/thumb/${ch.slug}.jpg" alt="" data-live-thumb hidden>` : ""}
        <div class="card-overlay-top">
          ${ch.is_live
            ? `<span class="hud-live-badge small">● ${t.liveBadge}</span><span class="hud-viewer-badge small">👁️ ${ch.viewers}</span>`
            : `<span class="hud-viewer-badge small">${t.offlineBadge}</span>`}
        </div>
        <div class="card-overlay-bottom"><span class="tag-badge">⚡ ${ch.sejbometer}% SEJBO</span></div>
      </div>
      <strong>${escapeHtml(ch.name)}</strong>
      <span class="card-sub">${escapeHtml(ch.title)}</span>
      <div class="card-tags">
        <span class="tag-badge category">${escapeHtml(ch.category)}</span>
        <span class="tag-badge">💛 ${ch.followers}</span>
      </div>
    </a>`;
}

const KIND_LABEL = { vod: ["STREAM", "STREAM"], clip: ["CLIP", "IZSEK"], upload: ["VIDEO", "VIDEO"] };

function videoCard(req, clip, query = "") {
  const L = translator(req);
  const media = clip.poster_data
    ? `<img class="card-thumb" src="/poster/${clip.id}.jpg" alt="" loading="lazy">`
    : clip.filename
      ? `<video class="card-thumb" src="${escapeHtml(publicUrl(`/uploads/${clip.filename}`))}#t=1" preload="metadata" muted playsinline tabindex="-1"></video>`
      : synth(clip.synth_preset, clip.title);
  return `
    <a class="card" href="${withLang(req, `/watch/${clip.id}${query}`)}">
      <div class="card-media">
        ${media}
        <div class="card-overlay-top"><span class="tag-badge">${L(...(KIND_LABEL[clip.kind] || KIND_LABEL.clip))}</span></div>
        ${clip.position && clip.duration_sec ? `<div class="watched-bar" style="width:${Math.min(100, Math.round(clip.position / clip.duration_sec * 100))}%"></div>` : ""}
        ${clip.duration_sec ? `<div class="card-overlay-bottom"><span class="hud-uptime-badge small">${formatDuration(clip.duration_sec)}</span></div>` : ""}
      </div>
      <strong>${escapeHtml(clip.title)}</strong>
      <span class="card-sub">${escapeHtml(clip.channel_name)}</span>
      <span class="card-sub">${clip.views} ${L("views", "ogledov")} &middot; ▲ ${clip.upvotes} &middot; ${formatDate(clip.created_at)}</span>
    </a>`;
}

function followButton(req, channel, followers) {
  const L = translator(req);
  const user = getUser(req);
  const following = user && db.prepare("SELECT 1 FROM follows WHERE user_id = ? AND channel_slug = ?").get(user.id, channel.slug);
  const label = following ? L("✓ FOLLOWING", "✓ SPREMLJAŠ") : L("💛 FOLLOW", "💛 SPREMLJAJ");
  return `<button type="button" class="${following ? "btn-lime" : "btn-pink"}" data-follow="${escapeHtml(channel.slug)}"
    data-label-on="${L("✓ FOLLOWING", "✓ SPREMLJAŠ")}" data-label-off="${L("💛 FOLLOW", "💛 SPREMLJAJ")}" aria-pressed="${Boolean(following)}">
    <span data-follow-label>${label}</span> <span data-follow-count>${followers}</span></button>`;
}

function chatColumn(req, channel) {
  const t = getCopy(req);
  const L = translator(req);
  const user = getUser(req);
  const manager = canManage(user, channel) || isModerator(user, channel.slug);
  const messages = db.prepare("SELECT * FROM chat_messages WHERE channel_slug = ? ORDER BY id DESC LIMIT 60").all(channel.slug).reverse();
  const poll = activePoll(channel.slug);
  const emotes = [[":sejbo:", "🎭"], [":nebo:", "🚫"], [":cap:", "🧢"], [":sweat:", "💦"], [":brain:", "🧠"], [":microwave:", "⚡"], [":cat:", "🐱"], [":fire:", "🔥"]];
  const rewards = [["microwave", "⚡", t.redeemAlertMicrowave, "hot"], ["cap", "🧢", t.redeemAlertCap, "lime"], ["brain", "🧠", t.redeemAlertBrain, "pink"],
    ["confetti", "🎉", t.redeemAlertConfetti, "orange"], ["siren", "🚨", t.redeemAlertSiren, "danger"]];
  return `
    <aside class="chat-column" data-chat data-channel-slug="${escapeHtml(channel.slug)}" ${manager ? "data-moderator" : ""}
      data-label-delete="${L("Delete message", "Izbriši sporočilo")}" data-label-timeout="${L("Mute for 10 minutes", "Utišaj za 10 minut")}" data-label-ban="${L("Ban from chat", "Prepovej klepet")}">
      <div class="chat-header"><span>💬 ${t.chatTitle}</span><span>#${escapeHtml(channel.slug)}</span></div>
      <div class="chat-pinned-banner" data-pinned-banner ${channel.pinned_message ? "" : "hidden"}>📌 <span data-pinned-text>${escapeHtml(channel.pinned_message)}</span></div>
      <div class="chat-poll-box" data-poll ${poll ? `data-poll-id="${poll.id}"` : "hidden"}>
        <div class="chat-poll-title"><span>📊 ${t.pollHeading}: <span data-poll-question>${escapeHtml(poll?.question)}</span></span></div>
        <div class="poll-options-grid">
          ${["a", "b"].map((o) => `
            <button type="button" class="poll-opt-btn ${o === "a" ? "btn-lime" : "btn-pink"}" data-poll-vote="${o}">
              <span data-poll-option-${o}>${escapeHtml(poll?.[`option_${o}`])}</span>
              <strong data-poll-votes-${o}>${poll?.[`votes_${o}`] ?? 0}</strong>
            </button>`).join("")}
        </div>
      </div>
      <div class="chat-messages" data-chat-messages aria-live="polite">
        ${messages.map((m) => `
          <div class="chat-msg ${m.is_alert ? "alert-msg" : ""}" data-message-id="${m.id}">
            ${m.badge ? `<span class="chat-badge ${escapeHtml(m.badge)}">${escapeHtml(m.badge)}</span>` : ""}
            <span class="chat-author" style="color:${escapeHtml(m.color)}">${escapeHtml(m.author)}:</span>
            <span data-raw-body="${escapeHtml(m.body)}">${escapeHtml(m.body)}</span>
          </div>`).join("")}
      </div>
      <div class="chat-drawer" data-emotes-drawer hidden>
        <div class="emote-picker-grid">
          ${emotes.map(([code, icon]) => `<button type="button" class="emote-pick-btn" data-insert-emote="${code}">${icon} ${code}</button>`).join("")}
        </div>
      </div>
      <div class="chat-drawer" data-rewards-drawer hidden>
        ${user
          ? `<strong class="drawer-title">🧢 ${t.redeemTitle}</strong>
             <div class="rewards-grid">
               ${rewards.map(([key, icon, label, color]) => `
                 <button type="button" class="reward-btn btn-${color}" data-redeem-reward="${key}"><span>${icon} ${label}</span> <span>${REWARDS[key][0]} 🧢</span></button>`).join("")}
             </div>`
          : `<p>${L("Create an account to earn Bottle Caps while watching, and spend them on stream alerts.", "Ustvari račun, z gledanjem zbiraj zamaške in jih zapravi za opozorila na streamu.")}</p>
             <a class="button btn-pink" href="${withLang(req, "/register")}">${L("Create account", "Ustvari račun")}</a>`}
      </div>
      <form class="chat-composer" data-chat-form>
        <div class="chat-composer-top">
          ${user
            ? `<strong class="chat-author" style="color:${escapeHtml(user.color)}">${escapeHtml(user.username)}</strong>`
            : `<input type="text" class="chat-nick-input" data-chat-nick maxlength="24" placeholder="Nickname" aria-label="Nickname">`}
          <button type="button" class="btn-hot btn-small" data-toggle-emotes>🎭 ${t.emotesTitle}</button>
          <button type="button" class="btn-lime btn-small" data-toggle-rewards>🧢 ${L("Rewards", "Nagrade")}</button>
        </div>
        <div class="chat-input-row">
          <input type="text" data-chat-input maxlength="360" placeholder="${escapeHtml(t.chatPlaceholder)}" aria-label="${t.chatTitle}" autocomplete="off">
          <button type="submit" class="btn-pink">${t.chatSend}</button>
        </div>
      </form>
    </aside>`;
}

// The player shows, in order of preference: live video, live snapshots, channel animation
function livePlayer(req, channel, { muted = false, hud = true } = {}) {
  const t = getCopy(req);
  const L = translator(req);
  const live = getLive(channel);
  return `
    <div class="player-frame" data-live-player data-channel-slug="${escapeHtml(channel.slug)}" ${muted ? "data-muted" : ""}>
      ${synth(channel.synth_preset, channel.title, "data-main-stream-canvas")}
      <img class="player-live-img" data-live-snapshot hidden alt="">
      <video class="player-video" data-live-video controls playsinline ${muted ? "muted" : ""} hidden></video>
      <div class="player-crt-scanlines"></div>
      ${hud ? `
      <div class="player-top-hud">
        <div class="hud-badges">
          <span class="hud-live-badge" data-live-badge ${live ? "" : "hidden"}><span class="channel-dot"></span> ${t.liveBadge}</span>
          <span class="hud-viewer-badge" data-offline-badge ${live ? "hidden" : ""}>${t.offlineBadge}</span>
          <span class="hud-viewer-badge">👁️ <span data-main-viewers>${getLiveViewerCount(channel.slug)}</span></span>
          <span class="hud-uptime-badge" data-uptime hidden></span>
        </div>
      </div>
      <div class="stream-alert-overlay" data-alert-overlay hidden></div>
      <div class="emoji-rain-layer" data-emoji-layer></div>` : ""}
      <div class="player-lower-third" data-lower-third hidden></div>
      <select class="player-quality" data-player-quality aria-label="${L("Quality", "Kakovost")}" data-label-direct="${L("Direct (least delay)", "Neposredno (najmanj zamika)")}" data-label-auto="${L("Auto", "Samodejno")}" hidden></select>
      <button type="button" class="player-unmute btn-hot" data-unmute hidden>🔊 ${L("TAP FOR SOUND", "VKLOPI ZVOK")}</button>
      <div class="player-notice" data-player-notice data-full="${L("The server is at its viewer limit. You get in as soon as there is room.", "Strežnik je poln. Stream se začne, ko se sprosti prostor.")}" data-unsupported="${L("This browser cannot play this stream, so you see still pictures. Try Chrome, Edge or Firefox on a computer or Android.", "Ta brskalnik ne podpira tega streama, zato vidiš slike. Poskusi Chrome, Edge ali Firefox na računalniku ali Androidu.")}" hidden></div>
    </div>`;
}

function notFound(req, res) {
  const L = translator(req);
  res.status(404).send(layout({
    title: "404",
    req,
    body: `<div class="brutal-box narrow"><h1>404 — SEJ NE BO</h1>
      <p>${L("This page does not exist, or somebody microwaved it.", "Ta stran ne obstaja ali pa jo je nekdo pogrel v mikrovalovki.")}</p>
      <a class="button btn-pink" href="/">${L("Back to the stream", "Nazaj na stream")}</a></div>`
  }));
}

module.exports = {
  SITE_NAME, SITE_URL, THEME_SCRIPT_HASH, VERSION, channelCard, chatColumn, escapeHtml, followButton, formatDate,
  formatDuration, getAllChannels, layout, livePlayer, notFound, parseTags, sortChannels, synth, translator, videoCard, withLiveInfo
};
