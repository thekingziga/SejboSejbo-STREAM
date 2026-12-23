const { WebSocketServer } = require("ws");
const { db, incrementMeta, getMetaInt } = require("./store");
const { allow, canManage, getUser, guestKey, isSameOrigin } = require("./security");
const { StudioStream, getLive, liveRecording, studioStreams, updatePause, watchRelay, whenVideoReady } = require("./broadcast");
const bandwidth = require("./bandwidth");

const MAX_CONNECTIONS_PER_IP = 50;
const SLOW_VIEWER_BYTES = 6 * 1024 * 1024;
const REWARDS = {
  microwave: [20, (a) => `⚡ ${a} REDEEMED: MICROWAVE ICE ALERT!`],
  cap: [25, (a) => `🧢 ${a} BOWED TO THE BOTTLE CAP ON STREAM!`],
  brain: [30, (a) => `🧠 ${a} TRIGGERED: BRAIN.EXE STOPPED WORKING!`],
  confetti: [35, (a) => `🎉 ${a} UNLEASHED A SEJBOSEJBO EMOJI STORM!`],
  siren: [50, (a) => `🚨 ${a} SOUNDED THE MAXIMUM SEJBOSEJBO SIREN!`]
};

const rooms = new Map(); // channelSlug -> Set<ws>
const connectionsByIp = new Map(); // ip -> open sockets

const findChannel = (slug) => db.prepare("SELECT * FROM channels WHERE slug = ?").get(slug);

function sendTo(ws, payload) {
  if (ws.readyState === 1) ws.send(JSON.stringify(payload));
}

function broadcastToChannel(slug, payload) {
  const text = JSON.stringify(payload);
  for (const client of rooms.get(slug) || []) {
    if (client.readyState === 1) client.send(text);
  }
}

function getLiveViewerCount(slug) {
  let count = 0;
  for (const client of rooms.get(slug) || []) if (client.watching) count += 1;
  return count;
}

function computeSejbometer(ch) {
  const up = Number(ch.sejbo_up || 0);
  const down = Number(ch.sejbo_down || 0);
  return Math.max(5, Math.min(100, Math.round((up / Math.max(1, up + down)) * 100)));
}

function activePoll(slug) {
  return db.prepare("SELECT * FROM polls WHERE channel_slug = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(slug) || null;
}

function addCaps(userId, amount) {
  db.prepare("UPDATE users SET caps = caps + ? WHERE id = ?").run(amount, userId);
  return db.prepare("SELECT caps FROM users WHERE id = ?").get(userId)?.caps ?? 0;
}

// Kept in the bell menu, and shown at once to those who have a live page open
function notifyUsers(userIds, text, url, exceptRoom = "") {
  const ids = new Set(userIds);
  const insert = db.prepare("INSERT INTO notifications (user_id, text, url, created_at) VALUES (?, ?, ?, ?)");
  const now = new Date().toISOString();
  db.exec("BEGIN");
  for (const id of ids) insert.run(id, text, url, now);
  db.exec("COMMIT");
  for (const [slug, room] of rooms) {
    if (slug === exceptRoom) continue;
    for (const client of room) if (client.user && ids.has(client.user.id)) sendTo(client, { type: "notify", text, url });
  }
}

const followersOf = (slug) => db.prepare("SELECT user_id FROM follows WHERE channel_slug = ?").all(slug).map((r) => r.user_id);

whenVideoReady((id) => {
  const video = db.prepare("SELECT * FROM clips WHERE id = ?").get(id);
  if (video) notifyUsers(followersOf(video.channel_slug), `🎞️ ${video.channel_name}: ${video.title}`, `/watch/${id}`);
});

// --- Statistics of each stream, shown in the studio ---
db.prepare("UPDATE stream_stats SET ended_at = ? WHERE ended_at = ''").run(new Date().toISOString());
const statRows = new Map(); // slug -> row id of the running stream

function trackStream(channel, live) {
  const { slug } = channel;
  if (live && !statRows.has(slug)) {
    // A short break, such as switching the camera, continues the same stream
    const recent = db.prepare("SELECT id FROM stream_stats WHERE channel_slug = ? AND ended_at > ? ORDER BY id DESC LIMIT 1")
      .get(slug, new Date(Date.now() - 120000).toISOString());
    if (recent) db.prepare("UPDATE stream_stats SET ended_at = '' WHERE id = ?").run(recent.id);
    const id = recent?.id || db.prepare("INSERT INTO stream_stats (channel_slug, title, started_at) VALUES (?, ?, ?)")
      .run(slug, channel.title, live.startedAt).lastInsertRowid;
    statRows.set(slug, id);
    trackViewers(slug);
  } else if (!live && statRows.has(slug)) {
    db.prepare("UPDATE stream_stats SET ended_at = ? WHERE id = ?").run(new Date().toISOString(), statRows.get(slug));
    statRows.delete(slug);
  }
}

function trackViewers(slug) {
  if (statRows.has(slug)) db.prepare("UPDATE stream_stats SET peak_viewers = MAX(peak_viewers, ?) WHERE id = ?").run(getLiveViewerCount(slug), statRows.get(slug));
}

function showViewers(slug) {
  trackViewers(slug);
  broadcastToChannel(slug, { type: "viewers", viewers: getLiveViewerCount(slug) });
}

// Tell the channel, and followers elsewhere
function announceLive(slug) {
  const channel = findChannel(slug);
  const live = channel && getLive(channel);
  if (channel) trackStream(channel, live);
  if (!live) return broadcastToChannel(slug, { type: "live_end" });
  broadcastToChannel(slug, { type: "live_start", live });
  // Switching the camera restarts the stream, which is not news
  if (!allow(`notify:${slug}`, 1, 10 * 60000)) return;
  notifyUsers(followersOf(slug), `🔴 ${channel.name}: ${channel.title}`, `/live/${slug}`, slug);
}

function sendMediaStart(ws, stream) {
  const data = stream.joinData();
  if (!data) return;
  if (bandwidth.left() <= 0) return sendTo(ws, { type: "full" }); // tried again at the next key frame
  bandwidth.reserve(2500);
  bandwidth.count(data.length);
  ws.mediaReady = true;
  sendTo(ws, { type: "media_start" });
  ws.send(data);
}

function startStudioStream(ws, channel, msg) {
  if (studioStreams.has(channel.slug)) {
    return sendTo(ws, { type: "studio_error", text: "This channel is already live from another studio." });
  }
  const stream = new StudioStream({
    channel,
    ws,
    overlay: String(msg.overlay || "").trim().slice(0, 120),
    record: msg.record !== false,
    onQualities: () => broadcastToChannel(channel.slug, { type: "live_update", live: getLive(findChannel(channel.slug) || channel) }),
    send: (data, newGop) => {
      for (const client of rooms.get(channel.slug) || []) {
        if (!client.wantsMedia || client.readyState !== 1) continue;
        if (client.mediaReady && client.bufferedAmount > SLOW_VIEWER_BYTES) client.mediaReady = false;
        if (client.mediaReady) {
          client.send(data);
          bandwidth.count(data.length);
        }
        else if (newGop && client.bufferedAmount < 1024 * 1024) sendMediaStart(client, stream);
      }
    }
  });
  studioStreams.set(channel.slug, stream);
  updatePause();
  ws.stream = stream;
  sendTo(ws, { type: "studio_ready", recording: Boolean(stream.recordingId) });
  announceLive(channel.slug);
}

function stopStudioStream(ws) {
  const { stream } = ws;
  if (!stream) return;
  ws.stream = null;
  studioStreams.delete(stream.slug);
  updatePause();
  for (const client of rooms.get(stream.slug) || []) client.mediaReady = false;
  stream.stop();
  announceLive(stream.slug); // an OBS stream may still be running
}

function kickUser(userId) {
  for (const room of rooms.values()) {
    for (const client of room) if (client.user?.id === userId) client.close(1008, "Account closed");
  }
}

function dropChannel(slug) {
  for (const client of [...(rooms.get(slug) || [])]) client.close(1008, "Channel deleted");
}

function isModerator(user, slug) {
  return Boolean(user && db.prepare("SELECT 1 FROM moderators WHERE channel_slug = ? AND user_id = ?").get(slug, user.id));
}

// After a change to the moderator list
function refreshModerators(slug) {
  for (const ws of rooms.get(slug) || []) ws.moderator = ws.manager || isModerator(ws.user, slug);
}

function attachLiveHub(server, getIp) {
  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 4 * 1024 * 1024 });

  wss.on("connection", (ws, req) => {
    // Without a listener, one oversized or malformed frame would take the whole server down
    ws.on("error", () => ws.terminate());

    const params = new URL(req.url, "http://localhost").searchParams;
    const slug = params.get("channel") || "sejbosejbo";
    const wantsStudio = params.get("role") === "broadcaster";
    const ip = getIp(req);
    const channel = findChannel(slug);
    // Another website must not act as the signed-in visitor
    ws.user = isSameOrigin(req) ? getUser(req) : null;
    ws.manager = canManage(ws.user, channel);
    ws.moderator = ws.manager || isModerator(ws.user, slug);
    ws.sender = ws.user ? `u${ws.user.id}` : guestKey(ip);

    if (!channel) return ws.close(1008, "Unknown channel");
    if (wantsStudio && !ws.manager) return ws.close(1008, "Login required");
    const open = connectionsByIp.get(ip) || 0;
    if (open >= MAX_CONNECTIONS_PER_IP) return ws.close(1013, "Too many connections");
    connectionsByIp.set(ip, open + 1);

    ws.wantsMedia = !wantsStudio && params.get("media") === "1";
    ws.watching = !wantsStudio && params.get("watch") === "1";
    if (!rooms.has(slug)) rooms.set(slug, new Set());
    rooms.get(slug).add(ws);
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });

    sendTo(ws, {
      type: "init",
      viewers: getLiveViewerCount(slug),
      sejbometer: computeSejbometer(channel),
      sejboUp: channel.sejbo_up,
      sejboDown: channel.sejbo_down,
      pinnedMessage: channel.pinned_message,
      slowModeSec: channel.slow_mode_sec,
      live: getLive(channel),
      poll: activePoll(slug)
    });
    if (ws.wantsMedia && studioStreams.has(slug)) sendMediaStart(ws, studioStreams.get(slug));
    if (ws.watching) showViewers(slug);

    ws.on("message", (raw, isBinary) => {
      try {
        if (isBinary) {
          ws.stream?.push(raw);
          return;
        }
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (msg && typeof msg === "object") handleMessage(ws, slug, ip, msg);
      } catch (err) {
        console.error("[ws] message failed:", err.message);
        if (isBinary) {
          sendTo(ws, { type: "studio_error", text: "The video could not be read. Use Chrome, Edge or Firefox." });
          stopStudioStream(ws);
        }
      }
    });

    ws.on("close", () => {
      stopStudioStream(ws);
      const room = rooms.get(slug);
      room?.delete(ws);
      if (room?.size === 0) rooms.delete(slug);
      const left = connectionsByIp.get(ip) - 1;
      if (left > 0) connectionsByIp.set(ip, left);
      else connectionsByIp.delete(ip);
      if (ws.watching) showViewers(slug);
    });
  });

  // Drop connections that died without saying so
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 20000).unref();

  // Signed-in viewers earn Bottle Caps while watching something live
  setInterval(() => {
    const earners = new Map(); // userId -> sockets
    for (const [slug, room] of rooms) {
      const channel = findChannel(slug);
      if (!channel || !getLive(channel)) continue;
      for (const ws of room) {
        if (ws.watching && ws.user) earners.set(ws.user.id, [...(earners.get(ws.user.id) || []), ws]);
      }
    }
    for (const [userId, sockets] of earners) {
      const caps = addCaps(userId, 5);
      for (const ws of sockets) sendTo(ws, { type: "caps", caps });
    }
  }, 15000).unref();

  watchRelay(announceLive);
  return wss;
}

function saveMessage(slug, ws, { author, color, badge, body, isAlert = 0 }) {
  const now = new Date().toISOString();
  const info = db.prepare(`
    INSERT INTO chat_messages (channel_slug, author, color, badge, body, is_alert, created_at, sender)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(slug, author, color, badge, body, isAlert, now, ws.sender);
  const id = Number(info.lastInsertRowid);
  // Shown next to the recording later, at the same moment
  const recording = liveRecording(slug);
  if (recording) {
    db.prepare("INSERT INTO vod_chat (clip_id, message_id, at_sec, author, color, badge, body) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(recording.id, id, recording.seconds, author, color, badge, body);
  }
  if (statRows.has(slug)) db.prepare("UPDATE stream_stats SET messages = messages + 1 WHERE id = ?").run(statRows.get(slug));
  return { id, author, color, badge, body, is_alert: isAlert, created_at: now };
}

function handleMessage(ws, slug, ip, msg) {
  const system = (text) => sendTo(ws, { type: "system", text });

  if (msg.type === "chat") {
    const body = String(msg.body || "").trim().slice(0, 360);
    if (!body) return;
    if (!allow(`chat:${ip}`, 10, 10000)) return system("Too many messages. Take a breath.");
    const channel = findChannel(slug);
    if (!channel) return;
    if (!ws.moderator) {
      const ban = db.prepare("SELECT until FROM chat_bans WHERE channel_slug = ? AND sender = ?").get(slug, ws.sender);
      if (ban && ban.until > Date.now()) return system("You cannot chat in this channel right now.");
      if (channel.slow_mode_sec > 0 && !allow(`slow:${slug}:${ws.sender}`, 1, channel.slow_mode_sec * 1000)) {
        return system(`Slow mode: one message every ${channel.slow_mode_sec} seconds.`);
      }
    }
    // Guests pick a nickname; it is always marked, so it cannot pass for an account
    const author = ws.user ? ws.user.username : String(msg.author || "").trim().slice(0, 24) || "AnonSejbo";
    const color = ws.user ? ws.user.color : /^#[0-9a-fA-F]{6}$/.test(msg.color || "") ? msg.color : "#ff66cc";
    const badge = !ws.user ? "GUEST" : ws.user.id === channel.owner_id ? "STREAMER" : ws.user.role === "admin" ? "ADMIN" : ws.moderator ? "MOD" : "CERTIFIED";
    broadcastToChannel(slug, { type: "chat", message: saveMessage(slug, ws, { author, color, badge, body }) });

    if (/sej\s*bo|:sejbo:/i.test(body)) {
      db.prepare("UPDATE channels SET sejbo_up = sejbo_up + 1 WHERE slug = ?").run(slug);
      broadcastMeter(slug);
    }
  } else if (msg.type === "reaction") {
    if (!allow(`reaction:${ip}`, 30, 10000)) return;
    broadcastToChannel(slug, { type: "reaction", emoji: String(msg.emoji || "🎭").slice(0, 8), x: Math.floor(15 + Math.random() * 70) });
  } else if (msg.type === "redeem") {
    if (!ws.user) return system("Log in to collect and spend Bottle Caps.");
    if (!Object.hasOwn(REWARDS, String(msg.reward)) || !allow(`redeem:${ws.sender}`, 5, 10000)) return;
    const [cost, title] = REWARDS[msg.reward];
    const paid = db.prepare("UPDATE users SET caps = caps - ? WHERE id = ? AND caps >= ?").run(cost, ws.user.id, cost);
    if (!paid.changes) return system(`Not enough Bottle Caps, you need ${cost} 🧢.`);
    if (msg.reward === "cap") incrementMeta("cap_worships", 1, 4209);
    sendTo(ws, { type: "caps", caps: addCaps(ws.user.id, 0) });
    const text = title(ws.user.username);
    broadcastToChannel(slug, {
      type: "alert",
      reward: msg.reward,
      text,
      capWorships: getMetaInt("cap_worships", 4209),
      message: saveMessage(slug, ws, { author: ws.user.username, color: "#ffe03d", badge: "ALERT", body: text, isAlert: 1 })
    });
  } else if (msg.type === "media") {
    // The viewer switched between the direct stream and another quality
    ws.wantsMedia = Boolean(msg.on);
    ws.mediaReady = false;
    if (ws.wantsMedia && studioStreams.has(slug)) sendMediaStart(ws, studioStreams.get(slug));
  } else if (!ws.moderator) {
    // Everything below is for moderators, the channel owner and admins
  } else if (msg.type === "mod_delete" || msg.type === "mod_ban") {
    const target = db.prepare("SELECT sender FROM chat_messages WHERE id = ? AND channel_slug = ?").get(Number(msg.id), slug);
    if (!target) return;
    if (msg.type === "mod_delete" || !target.sender) {
      db.prepare("DELETE FROM chat_messages WHERE id = ?").run(Number(msg.id));
      db.prepare("DELETE FROM vod_chat WHERE message_id = ?").run(Number(msg.id));
      return broadcastToChannel(slug, { type: "chat_delete", ids: [Number(msg.id)] });
    }
    const owner = `u${findChannel(slug)?.owner_id}`;
    if (!ws.manager && (target.sender === owner || target.sender === "u0")) return system("Moderators cannot ban the streamer.");
    if (target.sender === ws.sender) return system("You cannot ban yourself. Very Sejbosejbo though.");
    const minutes = Math.min(Math.max(Number(msg.minutes) || 10, 1), 60 * 24 * 3650);
    db.prepare("INSERT OR REPLACE INTO chat_bans (channel_slug, sender, until) VALUES (?, ?, ?)")
      .run(slug, target.sender, Date.now() + minutes * 60000);
    const ids = db.prepare("SELECT id FROM chat_messages WHERE channel_slug = ? AND sender = ?").all(slug, target.sender).map((r) => r.id);
    db.prepare("DELETE FROM vod_chat WHERE message_id IN (SELECT id FROM chat_messages WHERE channel_slug = ? AND sender = ?)").run(slug, target.sender);
    db.prepare("DELETE FROM chat_messages WHERE channel_slug = ? AND sender = ?").run(slug, target.sender);
    broadcastToChannel(slug, { type: "chat_delete", ids });
  } else if (!ws.manager) {
    // Everything below is for the channel owner and admins
  } else if (msg.type === "studio_start") {
    const channel = findChannel(slug);
    if (channel && !ws.stream) startStudioStream(ws, channel, msg);
  } else if (msg.type === "studio_stop") {
    stopStudioStream(ws);
  } else if (ws.stream && msg.type === "overlay") {
    ws.stream.overlay = String(msg.text || "").trim().slice(0, 120);
    broadcastToChannel(slug, { type: "overlay", text: ws.stream.overlay });
  } else if (ws.stream && msg.type === "thumb") {
    const match = String(msg.data || "").match(/^data:image\/jpeg;base64,([\w+/=]+)$/);
    if (match && match[1].length < 400000) ws.stream.thumb = Buffer.from(match[1], "base64");
  }
}

function broadcastMeter(slug) {
  const ch = findChannel(slug);
  if (!ch) return null;
  const meter = { sejbometer: computeSejbometer(ch), sejboUp: ch.sejbo_up, sejboDown: ch.sejbo_down };
  broadcastToChannel(slug, { type: "meter", ...meter });
  return meter;
}

module.exports = {
  REWARDS, activePoll, addCaps, attachLiveHub, broadcastMeter, broadcastToChannel, computeSejbometer, dropChannel,
  followersOf, getLiveViewerCount, isModerator, kickUser, notifyUsers, refreshModerators, sendTo
};
