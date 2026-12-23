// Notifications, history, playlists, reports, and the channel extras: pictures, schedule, moderators, raids.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { withLang } = require("./i18n");
const { db, uploadDir } = require("./store");
const { getUser, rateLimit } = require("./security");
const { getLive } = require("./broadcast");
const { broadcastToChannel, refreshModerators } = require("./liveHub");
const { escapeHtml, formatDate, formatDuration, layout, notFound, translator, videoCard } = require("./views");

const now = () => new Date().toISOString();
const text = (value, max) => String(value || "").trim().slice(0, max);
const MAX_PLAYLISTS = 100;

const IMAGES = { jpg: (b) => b.readUInt16BE(0) === 0xffd8, png: (b) => b.readUInt32BE(0) === 0x89504e47, webp: (b) => b.toString("latin1", 8, 12) === "WEBP" };
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024, files: 2 } });

function removeImage(name) {
  if (name) fs.rmSync(path.join(uploadDir, path.basename(name)), { force: true });
}

const findPlaylist = (id) => db.prepare("SELECT p.*, u.username FROM playlists p JOIN users u ON u.id = p.user_id WHERE p.id = ?").get(Number(id) || 0);
const canSeePlaylist = (user, list) => Boolean(list && (list.is_public || list.user_id === user?.id));
const playlistVideos = (id) => db.prepare(`
  SELECT v.* FROM playlist_items i JOIN clips v ON v.id = i.clip_id
  WHERE i.playlist_id = ? AND v.status = 'ready' ORDER BY i.added_at, i.rowid`).all(id);

function deletePlaylist(id) {
  db.prepare("DELETE FROM playlist_items WHERE playlist_id = ?").run(id);
  db.prepare("DELETE FROM playlists WHERE id = ?").run(id);
}

function deleteUserData(user) {
  for (const { id } of db.prepare("SELECT id FROM playlists WHERE user_id = ?").all(user.id)) deletePlaylist(id);
  for (const table of ["notifications", "history", "moderators"]) db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(user.id);
  db.prepare("DELETE FROM vod_chat WHERE author = ? COLLATE NOCASE AND badge <> 'GUEST'").run(user.username);
  db.prepare("DELETE FROM reports WHERE reporter = ?").run(user.username);
}

function deleteChannelData(channel) {
  for (const table of ["stream_stats", "moderators", "schedule"]) db.prepare(`DELETE FROM ${table} WHERE channel_slug = ?`).run(channel.slug);
  removeImage(channel.avatar);
  removeImage(channel.banner);
}

const upcoming = (slug) => db.prepare("SELECT * FROM schedule WHERE channel_slug = ? AND starts_at > ? ORDER BY starts_at LIMIT 10")
  .all(slug, new Date(Date.now() - 3600000).toISOString());

// The browser rewrites the text to the visitor's own time zone
const timeTag = (iso) => `<time datetime="${escapeHtml(iso)}" data-local-time>${formatDate(iso)}</time>`;

// Buttons under a video: save to playlist, report
function saveMenu(req, clip) {
  const L = translator(req);
  const user = getUser(req);
  if (!user) return "";
  const lists = db.prepare(`SELECT p.*, EXISTS (SELECT 1 FROM playlist_items i WHERE i.playlist_id = p.id AND i.clip_id = ?) AS saved
    FROM playlists p WHERE p.user_id = ? ORDER BY p.id`).all(clip.id, user.id);
  const later = L("Watch later", "Glej kasneje");
  return `
    <details class="inline-menu"><summary class="button">➕ ${L("SAVE", "SHRANI")}</summary>
      <div class="brutal-box form-grid">
        ${lists.map((p) => `<form method="POST" action="/watch/${clip.id}/save"><input type="hidden" name="playlist" value="${p.id}">
          <button type="submit" class="btn-small ${p.saved ? "btn-lime" : ""}">${p.saved ? "✓" : "+"} ${escapeHtml(p.name)}</button></form>`).join("")}
        ${lists.some((p) => p.name === later) ? "" : `<form method="POST" action="/watch/${clip.id}/save"><input type="hidden" name="name" value="${later}"><button type="submit" class="btn-small">+ ${later}</button></form>`}
        <form method="POST" action="/watch/${clip.id}/save" class="comment-form"><input type="text" name="name" required maxlength="60" placeholder="${L("New playlist", "Nov seznam")}" aria-label="${L("New playlist", "Nov seznam")}">
          <button type="submit" class="btn-small btn-pink">+</button></form>
      </div>
    </details>`;
}

function reportMenu(req, url) {
  const L = translator(req);
  if (!getUser(req)) return "";
  return `
    <details class="inline-menu"><summary class="button btn-small">🚩 ${L("Report", "Prijavi")}</summary>
      <form method="POST" action="/report" class="brutal-box form-grid"><input type="hidden" name="url" value="${escapeHtml(url)}">
        <label><b>${L("What is wrong?", "Kaj je narobe?")}</b><textarea name="reason" required maxlength="500" rows="2"></textarea></label>
        <button type="submit" class="btn-danger btn-small">${L("Send report", "Pošlji prijavo")}</button></form>
    </details>`;
}

function chatReplay(req, clip) {
  const rows = db.prepare("SELECT at_sec, author, color, badge, body FROM vod_chat WHERE clip_id = ? ORDER BY message_id LIMIT 20000").all(clip.id);
  if (!rows.length) return "";
  return `<div class="brutal-box"><h3>💬 ${translator(req)("CHAT REPLAY", "POSNETEK KLEPETA")}</h3>
    <div class="chat-messages chat-replay" data-chat-replay="/api/v1/videos/${clip.id}/chat"></div></div>`;
}

// Extra boxes in the studio
function studioExtras(req, channel, field) {
  const L = translator(req);
  const mods = db.prepare("SELECT u.username FROM moderators m JOIN users u ON u.id = m.user_id WHERE m.channel_slug = ? ORDER BY u.username").all(channel.slug);
  const targets = db.prepare("SELECT * FROM channels WHERE slug <> ?").all(channel.slug).filter(getLive);
  const stats = db.prepare("SELECT * FROM stream_stats WHERE channel_slug = ? ORDER BY id DESC LIMIT 10").all(channel.slug);
  const length = (s) => formatDuration(Math.max(0, (new Date(s.ended_at || Date.now()) - new Date(s.started_at)) / 1000));
  return `
    <div class="brutal-box"><h3>📈 ${L("LAST STREAMS", "ZADNJI STREAMI")}</h3>
      ${stats.length ? `<div class="table-scroll"><table class="stats-table"><thead><tr><th>${L("Started", "Začetek")}</th><th>${L("Length", "Trajanje")}</th><th>${L("Most viewers", "Največ gledalcev")}</th><th>${L("Messages", "Sporočila")}</th></tr></thead><tbody>
        ${stats.map((s) => `<tr><td>${timeTag(s.started_at)}</td><td>${s.ended_at ? "" : "🔴 "}${length(s)}</td><td>${s.peak_viewers}</td><td>${s.messages}</td></tr>`).join("")}</tbody></table></div>`
        : `<p>${L("Numbers appear after your first stream.", "Številke se pokažejo po prvem streamu.")}</p>`}
    </div>
    <div class="brutal-box"><h3>🚀 ${L("RAID", "RAID")}</h3>
      ${targets.length ? `<form method="POST" action="/studio/raid" class="form-grid">${field()}
        <label><b>${L("Send your viewers to", "Pošlji svoje gledalce na")}</b><select name="target">${targets.map((c) => `<option value="${c.slug}">${escapeHtml(c.name)}</option>`).join("")}</select></label>
        <button type="submit" class="btn-hot">🚀 ${L("START RAID", "ZAČNI RAID")}</button></form>`
        : `<p>${L("When another channel is live, you can send your viewers there.", "Ko je v živo še kakšen kanal, lahko tja pošlješ svoje gledalce.")}</p>`}
    </div>
    <div class="brutal-box"><h3>🗓️ ${L("SCHEDULE", "URNIK")}</h3>
      ${upcoming(channel.slug).map((s) => `<div class="admin-row"><div><b>${escapeHtml(s.title)}</b><br><small>${timeTag(s.starts_at)}</small></div>
        <form method="POST" action="/studio/schedule">${field()}<input type="hidden" name="remove" value="${s.id}"><button type="submit" class="btn-small btn-danger" aria-label="${L("Remove", "Odstrani")}">✕</button></form></div>`).join("")}
      <form method="POST" action="/studio/schedule" class="form-grid">${field()}
        <label><b>${L("Title", "Naslov")}</b><input type="text" name="title" required maxlength="120"></label>
        <label><b>${L("When (your time)", "Kdaj (tvoj čas)")}</b><input type="datetime-local" data-utc-input="starts_at" required><input type="hidden" name="starts_at"></label>
        <button type="submit" class="btn-lime">${L("Add", "Dodaj")}</button></form>
    </div>
    <div class="brutal-box"><h3>🖼️ ${L("PICTURES", "SLIKE")}</h3>
      <form method="POST" action="/studio/images?channel=${channel.slug}" enctype="multipart/form-data" class="form-grid">
        <label><b>${L("Channel picture (square)", "Slika kanala (kvadratna)")}</b><input type="file" name="avatar" accept="image/jpeg,image/png,image/webp"></label>
        <label><b>${L("Banner (wide)", "Pasica (široka)")}</b><input type="file" name="banner" accept="image/jpeg,image/png,image/webp"></label>
        <button type="submit" class="btn-pink">${L("Upload", "Naloži")}</button></form>
    </div>
    <div class="brutal-box"><h3>🛡️ ${L("MODERATORS", "MODERATORJI")}</h3>
      <p>${L("They can delete messages, mute and ban in your chat.", "V tvojem klepetu lahko brišejo sporočila, utišajo in prepovejo klepet.")}</p>
      ${mods.map((m) => `<div class="admin-row"><b>${escapeHtml(m.username)}</b><form method="POST" action="/studio/moderators">${field()}<input type="hidden" name="remove" value="${escapeHtml(m.username)}"><button type="submit" class="btn-small btn-danger" aria-label="${L("Remove", "Odstrani")}">✕</button></form></div>`).join("")}
      <form method="POST" action="/studio/moderators" class="comment-form">${field()}<input type="text" name="username" required maxlength="20" placeholder="${L("Username", "Uporabniško ime")}" aria-label="${L("Username", "Uporabniško ime")}"><button type="submit" class="btn-lime">+</button></form>
    </div>`;
}

function register(app, { findChannel, findVideo, grid, message, ownChannel, requireLogin, sectionHead }) {
  app.use(["/notifications", "/history", "/playlists"], requireLogin);

  // --- Notifications ---
  app.get("/notifications", (req, res) => {
    const L = translator(req);
    const { id } = getUser(req);
    const rows = db.prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 60").all(id);
    db.prepare("UPDATE notifications SET seen = 1 WHERE user_id = ?").run(id);
    res.send(layout({
      title: L("Notifications", "Obvestila"), req, activeNav: "notifications",
      body: `${sectionHead(`🔔 ${L("Notifications", "Obvestila")}`)}
      <div class="brutal-box medium">${rows.map((n) => `<a class="admin-row notice-row ${n.seen ? "" : "unseen"}" href="${escapeHtml(withLang(req, n.url))}"><span>${escapeHtml(n.text)}</span><small>${timeTag(n.created_at)}</small></a>`).join("")
        || `<p>${L("Nothing yet. Follow channels to hear when they go live.", "Še ničesar. Spremljaj kanale in izvedel boš, ko gredo v živo.")}</p>`}</div>`
    }));
  });

  // --- History ---
  app.get("/history", (req, res) => {
    const L = translator(req);
    const rows = db.prepare(`SELECT v.*, h.position FROM history h JOIN clips v ON v.id = h.clip_id
      WHERE h.user_id = ? AND v.status = 'ready' ORDER BY h.updated_at DESC LIMIT 96`).all(getUser(req).id);
    res.send(layout({
      title: L("History", "Zgodovina"), req, activeNav: "history",
      body: `${sectionHead(`🕘 ${L("Watch history", "Zgodovina ogledov")}`, "", rows.length ? `<form method="POST" action="/history/clear" data-confirm="${L("Clear your history?", "Počistim zgodovino?")}"><button type="submit" class="btn-hot">${L("Clear", "Počisti")}</button></form>` : "")}
      ${grid(rows.map((v) => videoCard(req, v)), L("Videos you watch show up here.", "Tu se pokažejo videi, ki si jih gledal/a."))}`
    }));
  });

  app.post("/history/clear", (req, res) => {
    db.prepare("DELETE FROM history WHERE user_id = ?").run(getUser(req).id);
    res.redirect(303, "/history");
  });

  app.post("/api/v1/videos/:id/progress", rateLimit("progress", 60, 60000), requireLogin, (req, res) => {
    const clip = findVideo(req.params.id);
    if (!clip) return res.status(404).json({ error: "Video not found" });
    const position = Math.min(Math.max(Math.floor(Number(req.body?.position)) || 0, 0), 1e6);
    db.prepare("INSERT OR REPLACE INTO history (user_id, clip_id, position, updated_at) VALUES (?, ?, ?, ?)").run(getUser(req).id, clip.id, position, now());
    res.json({ ok: true });
  });

  app.get("/api/v1/videos/:id/chat", (req, res) => {
    const clip = findVideo(req.params.id);
    if (!clip) return res.status(404).json({ error: "Video not found" });
    res.json({ messages: db.prepare("SELECT at_sec, author, color, badge, body FROM vod_chat WHERE clip_id = ? ORDER BY message_id LIMIT 20000").all(clip.id) });
  });

  // --- Playlists ---
  app.get("/playlists", (req, res) => {
    const L = translator(req);
    const lists = db.prepare("SELECT p.*, (SELECT COUNT(*) FROM playlist_items i WHERE i.playlist_id = p.id) AS size FROM playlists p WHERE user_id = ? ORDER BY id DESC").all(getUser(req).id);
    res.send(layout({
      title: L("Playlists", "Seznami"), req, activeNav: "playlists",
      body: `${sectionHead(`📂 ${L("My playlists", "Moji seznami")}`)}
      <div class="brutal-box medium">${lists.map((p) => `<a class="admin-row notice-row" href="${withLang(req, `/playlist/${p.id}`)}"><b>${escapeHtml(p.name)}</b><small>${p.size} ${L("videos", "videov")} &middot; ${p.is_public ? `🌍 ${L("public", "javno")}` : `🔒 ${L("private", "zasebno")}`}</small></a>`).join("")
        || `<p>${L("Press ➕ SAVE under a video to start a playlist.", "Pod videom pritisni ➕ SHRANI in začni seznam.")}</p>`}</div>`
    }));
  });

  app.get("/playlist/:id", (req, res) => {
    const L = translator(req);
    const user = getUser(req);
    const list = findPlaylist(req.params.id);
    if (!canSeePlaylist(user, list)) return notFound(req, res);
    const videos = playlistVideos(list.id);
    res.send(layout({
      title: list.name, req, activeNav: "playlists",
      body: `${sectionHead(`📂 ${escapeHtml(list.name)}`, `${escapeHtml(list.username)} &middot; ${videos.length} ${L("videos", "videov")}`,
        videos.length ? `<a class="button btn-pink" href="${withLang(req, `/watch/${videos[0].id}?list=${list.id}`)}">▶ ${L("Play all", "Predvajaj vse")}</a>` : "")}
      ${list.user_id === user?.id ? `<div class="brutal-box medium"><form method="POST" action="/playlist/${list.id}/edit" class="form-grid">
          <label><b>${L("Name", "Ime")}</b><input type="text" name="name" required maxlength="60" value="${escapeHtml(list.name)}"></label>
          <label class="check"><input type="checkbox" name="is_public" value="1" ${list.is_public ? "checked" : ""}> ${L("Anyone with the link can see it", "Vidi ga lahko vsak s povezavo")}</label>
          <div class="filter-row"><button type="submit" class="btn-lime">${L("Save", "Shrani")}</button>
          <button type="submit" name="delete" value="1" class="btn-danger">${L("Delete playlist", "Izbriši seznam")}</button></div></form></div>` : ""}
      ${grid(videos.map((v) => videoCard(req, v, `?list=${list.id}`)), L("This playlist is empty.", "Ta seznam je prazen."))}`
    }));
  });

  app.post("/playlist/:id/edit", requireLogin, (req, res) => {
    const list = findPlaylist(req.params.id);
    if (list?.user_id !== getUser(req).id) return notFound(req, res);
    if (req.body.delete) {
      deletePlaylist(list.id);
      return res.redirect(303, "/playlists");
    }
    db.prepare("UPDATE playlists SET name = ?, is_public = ? WHERE id = ?").run(text(req.body.name, 60) || list.name, req.body.is_public ? 1 : 0, list.id);
    res.redirect(303, `/playlist/${list.id}`);
  });

  app.post("/watch/:id/save", requireLogin, rateLimit("save", 60, 60000), (req, res) => {
    const user = getUser(req);
    const clip = findVideo(req.params.id);
    if (!clip) return notFound(req, res);
    let list = findPlaylist(req.body.playlist);
    const name = text(req.body.name, 60);
    if (!list && name) {
      if (db.prepare("SELECT COUNT(*) AS c FROM playlists WHERE user_id = ?").get(user.id).c >= MAX_PLAYLISTS) return res.status(409).json({ error: "Too many playlists" });
      list = findPlaylist(db.prepare("INSERT INTO playlists (user_id, name, created_at) VALUES (?, ?, ?)").run(user.id, name, now()).lastInsertRowid);
    }
    if (list?.user_id !== user.id) return res.status(403).json({ error: "Not your playlist" });
    // Pressing it again takes the video out
    const removed = db.prepare("DELETE FROM playlist_items WHERE playlist_id = ? AND clip_id = ?").run(list.id, clip.id).changes;
    if (!removed) db.prepare("INSERT INTO playlist_items (playlist_id, clip_id, added_at) VALUES (?, ?, ?)").run(list.id, clip.id, now());
    res.redirect(303, `/watch/${clip.id}`);
  });

  // --- Reports ---
  app.post("/report", requireLogin, rateLimit("report", 5, 10 * 60000), (req, res) => {
    const L = translator(req);
    const target = String(req.body.url || "").match(/^\/(watch|live)\/([a-z0-9_-]+)$/);
    const subject = target && (target[1] === "watch" ? findVideo(target[2])?.title : findChannel(target[2])?.name);
    const reason = text(req.body.reason, 500);
    if (!subject || !reason) return notFound(req, res);
    db.prepare("INSERT INTO reports (url, subject, reason, reporter, created_at) VALUES (?, ?, ?, ?, ?)").run(target[0], subject, reason, getUser(req).username, now());
    message(req, res, L("Thank you", "Hvala"), L("The admins will look at your report.", "Administratorji bodo pregledali tvojo prijavo."));
  });

  app.post("/admin/report", (req, res) => {
    db.prepare("DELETE FROM reports WHERE id = ?").run(Number(req.body.id) || 0);
    res.redirect(303, "/admin");
  });

  // --- Studio extras ---
  const back = (req, res) => res.redirect(303, `/studio?channel=${req.channel.slug}`);

  app.post("/studio/moderators", ownChannel, (req, res) => {
    const L = translator(req);
    const { slug } = req.channel;
    const user = db.prepare("SELECT id FROM users WHERE username = ?").get(text(req.body.remove || req.body.username, 20));
    if (!user) return message(req, res.status(404), "404", L("There is no account with that name.", "Računa s tem imenom ni."));
    if (req.body.remove) db.prepare("DELETE FROM moderators WHERE channel_slug = ? AND user_id = ?").run(slug, user.id);
    else db.prepare("INSERT OR IGNORE INTO moderators (channel_slug, user_id) VALUES (?, ?)").run(slug, user.id);
    refreshModerators(slug);
    back(req, res);
  });

  app.post("/studio/schedule", ownChannel, (req, res) => {
    const { slug } = req.channel;
    const starts = new Date(String(req.body.starts_at || ""));
    if (req.body.remove) db.prepare("DELETE FROM schedule WHERE id = ? AND channel_slug = ?").run(Number(req.body.remove) || 0, slug);
    else if (starts > Date.now() && upcoming(slug).length < 10) {
      db.prepare("INSERT INTO schedule (channel_slug, starts_at, title) VALUES (?, ?, ?)").run(slug, starts.toISOString(), text(req.body.title, 120) || req.channel.title);
    }
    back(req, res);
  });

  app.post("/studio/raid", ownChannel, rateLimit("raid", 5, 60000), (req, res) => {
    const target = findChannel(req.body.target);
    if (!target || target.slug === req.channel.slug || !getLive(target)) return message(req, res.status(409), "409", translator(req)("That channel is not live.", "Ta kanal ni v živo."));
    broadcastToChannel(req.channel.slug, { type: "raid", name: target.name, url: `/live/${target.slug}` });
    broadcastToChannel(target.slug, { type: "system", text: `🚀 RAID: ${req.channel.name}!` });
    back(req, res);
  });

  // The channel is in the address, because the form fields arrive after the files
  app.post("/studio/images", (req, res, next) => {
    req.body = { slug: req.query.channel };
    ownChannel(req, res, next);
  }, rateLimit("images", 10, 10 * 60000), imageUpload.fields([{ name: "avatar", maxCount: 1 }, { name: "banner", maxCount: 1 }]), (req, res) => {
    const L = translator(req);
    for (const column of ["avatar", "banner"]) {
      const file = req.files?.[column]?.[0];
      if (!file) continue;
      const type = file.size > 16 && Object.keys(IMAGES).find((key) => IMAGES[key](file.buffer));
      if (!type) return message(req, res.status(400), L("Upload failed", "Nalaganje ni uspelo"), L("Use a JPG, PNG or WebP picture.", "Uporabi sliko JPG, PNG ali WebP."));
      const name = `img_${crypto.randomBytes(8).toString("hex")}.${type}`;
      fs.writeFileSync(path.join(uploadDir, name), file.buffer);
      removeImage(req.channel[column]);
      db.prepare(`UPDATE channels SET ${column} = ? WHERE slug = ?`).run(name, req.channel.slug);
    }
    back(req, res);
  });
}

module.exports = { canSeePlaylist, chatReplay, deleteChannelData, deleteUserData, findPlaylist, playlistVideos, register, reportMenu, saveMenu, studioExtras, timeTag, upcoming };
