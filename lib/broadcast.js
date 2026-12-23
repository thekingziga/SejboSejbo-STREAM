// Live state of every channel: browser studio streams and OBS streams from the relay.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { db, uploadDir } = require("./store");
const { pauseVideoWork, removeVideoFiles, workOnVideos } = require("./media");
const { Transcoder, joinToMp4, makePoster } = require("./transcode");
const { WebmParser, liveClusterHeader, writeSeekableWebm } = require("./webm");

const CLIP_SECONDS = 30;
const RECORD_STREAMS = process.env.RECORD_STREAMS !== "false";
const MAX_RECORDING_BYTES = (Number(process.env.MAX_RECORDING_MB) || 8192) * 1024 * 1024;
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const TRANSCODE_STUDIO = process.env.TRANSCODE_STUDIO !== "false";
const partsDir = path.join(uploadDir, ".parts");
fs.mkdirSync(partsDir, { recursive: true });

const studioStreams = new Map(); // slug -> StudioStream
const relayStreams = new Map(); // slug -> { startedAt, transcoder, recordingId, visible }
const finishing = new Set(); // recordings being written, awaited on shutdown

// Studio streams are recorded as one WebM, OBS streams as numbered MPEG-TS parts
const partPath = (id) => path.join(partsDir, `${id}.webm`);
const relayPartPath = (id, n) => path.join(partsDir, `${id}-${String(n).padStart(4, "0")}.ts`);

function partFiles(id) {
  return fs.readdirSync(partsDir).filter((f) => f === `${id}.webm` || f.startsWith(`${id}-`)).sort().map((f) => path.join(partsDir, f));
}

const removeParts = (id) => partFiles(id).forEach((file) => fs.rmSync(file, { force: true }));

function removeRecording(id) {
  db.prepare("DELETE FROM clips WHERE id = ? AND status = 'recording'").run(id);
  db.prepare("DELETE FROM vod_chat WHERE clip_id = ?").run(id);
  removeParts(id);
}

function hasDiskSpace() {
  const disk = fs.statfsSync(uploadDir);
  if (disk.bavail * disk.bsize >= MIN_FREE_BYTES) return true;
  console.warn("[vod] less than 2 GB free, not recording this stream");
  return false;
}

function createRecording(channel, startedAt) {
  if (!RECORD_STREAMS || !hasDiskSpace()) return 0;
  return Number(db.prepare(`
    INSERT INTO clips (channel_slug, channel_name, title, description, creator, filename, poster_data, synth_preset,
      duration_sec, views, upvotes, downvotes, featured, created_at, kind, status, user_id)
    VALUES (?, ?, ?, '', ?, '', '', ?, 0, 0, 0, 0, 0, ?, 'vod', 'recording', ?)
  `).run(channel.slug, channel.name, channel.title, channel.name, channel.synth_preset, startedAt, channel.owner_id).lastInsertRowid);
}

let onVideoReady = () => {};

async function finishRecording(id, poster = "") {
  const parts = partFiles(id).filter((file) => fs.statSync(file).size > 0);
  if (!parts.length) return removeRecording(id);
  const webm = parts[0].endsWith(".webm");
  const filename = `vod_${id}_${crypto.randomBytes(4).toString("hex")}.${webm ? "webm" : "mp4"}`;
  const out = path.join(uploadDir, filename);
  try {
    const duration = webm
      ? await writeSeekableWebm(() => fs.createReadStream(parts[0], { highWaterMark: 1024 * 1024 }), out)
      : await joinToMp4(parts, out);
    if (!webm && !duration) throw new Error("FFmpeg could not join the parts");
    if (duration < 5) {
      fs.rmSync(out, { force: true });
      return removeRecording(id);
    }
    db.prepare("UPDATE clips SET status = 'ready', filename = ?, duration_sec = ?, poster_data = ? WHERE id = ?")
      .run(filename, duration, poster, id);
    removeParts(id);
    onVideoReady(id);
    workOnVideos();
  } catch (err) {
    // Keep the raw recording, so the next start can try again
    console.error(`[vod] could not finish recording ${id}:`, err.message);
    fs.rmSync(out, { force: true });
  }
}

class StudioStream {
  constructor({ channel, ws, overlay, record, send, onQualities }) {
    this.slug = channel.slug;
    this.ws = ws;
    this.overlay = overlay;
    this.send = send; // (viewerFilter) hooks supplied by the hub
    this.startedAt = new Date().toISOString();
    this.init = null;
    this.gops = []; // [{ time, parts }] newest last; covers the last CLIP_SECONDS
    this.outbox = [];
    this.newGop = false;
    this.clusterTime = -1;
    this.thumb = null;
    this.recordingId = 0;
    this.recordedBytes = 0;
    this.parser = new WebmParser({
      onInit: (init) => { this.init = init; this.record(init); },
      onBlock: (b) => this.onBlock(b)
    });
    if (record) this.startRecording(channel);
    // Other qualities, and video for browsers that cannot play the direct stream
    if (TRANSCODE_STUDIO && channel.qualities !== "none") {
      this.transcoder = new Transcoder({ channel });
      this.transcoder.on("ready", onQualities);
      this.transcoder.on("failed", onQualities);
    }
  }

  startRecording(channel) {
    this.recordingId = createRecording(channel, this.startedAt);
    if (!this.recordingId) return;
    this.file = fs.createWriteStream(partPath(this.recordingId));
    this.file.on("error", (err) => {
      console.error("[vod] recording stopped:", err.message);
      this.file = null;
    });
  }

  record(buf) {
    if (!this.file) return;
    this.recordedBytes += buf.length;
    if (this.recordedBytes > MAX_RECORDING_BYTES) {
      this.file.end();
      this.file = null;
      return;
    }
    this.file.write(buf);
  }

  onBlock(b) {
    if (b.key) {
      this.gops.push({ time: b.time, parts: [] });
      while (this.gops.length > 1 && b.time - this.gops[1].time >= CLIP_SECONDS * 1000) this.gops.shift();
      this.newGop = true;
      this.clusterTime = -1;
    }
    const gop = this.gops.at(-1);
    if (!gop) return; // nothing is playable before the first key frame
    if (this.clusterTime !== b.clusterTime) {
      this.clusterTime = b.clusterTime;
      this.emit(gop, liveClusterHeader(b.clusterTime));
    }
    this.emit(gop, b.data);
  }

  emit(gop, buf) {
    gop.parts.push(buf);
    this.outbox.push(buf);
  }

  push(chunk) {
    this.parser.push(chunk);
    if (!this.outbox.length) return;
    const data = Buffer.concat(this.outbox);
    this.outbox = [];
    this.record(data);
    this.send(data, this.newGop);
    this.transcoder?.write(data, this.newGop, this.newGop ? this.joinData() : null);
    this.newGop = false;
  }

  // Everything a new viewer needs to start playing now
  joinData() {
    const gop = this.gops.at(-1);
    return this.init && gop ? Buffer.concat([this.init, ...gop.parts]) : null;
  }

  poster() {
    return this.thumb ? `data:image/jpeg;base64,${this.thumb.toString("base64")}` : "";
  }

  async saveClip() {
    if (!this.init || !this.gops.length) return null;
    const data = Buffer.concat([this.init, ...this.gops.flatMap((g) => g.parts)]);
    const filename = `clip_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.webm`;
    const duration = await writeSeekableWebm(async function* () { yield data; }, path.join(uploadDir, filename));
    return duration ? { filename, duration, poster: this.poster() } : null;
  }

  stop() {
    this.transcoder?.stop();
    if (!this.recordingId) return;
    const { file, recordingId } = this;
    this.file = null;
    const done = new Promise((resolve) => (file ? file.end(resolve) : resolve()))
      .then(() => finishRecording(recordingId, this.poster()))
      .finally(() => finishing.delete(done));
    finishing.add(done);
  }
}

// A content delivery network in front of the site takes over video traffic
const CDN_URL = (process.env.CDN_URL || "").replace(/\/$/, "");
const publicUrl = (url) => CDN_URL + url;

// { source, startedAt, url?, qualities?, overlay? } or null when the channel is offline
function getLive(channel) {
  const studio = studioStreams.get(channel.slug);
  if (studio) {
    const { url, qualities } = studio.transcoder || {};
    return { source: "studio", startedAt: studio.startedAt, overlay: studio.overlay, ...(url ? { url: publicUrl(url), qualities } : {}) };
  }
  const relay = relayStreams.get(channel.slug);
  if (relay?.visible) {
    const { url, qualities } = relay.transcoder || {};
    return { source: "hls", startedAt: relay.startedAt, url: url ? publicUrl(url) : `/hls/${channel.slug}/index.m3u8`, qualities: url ? qualities : [] };
  }
  if (channel.hls_url) return { source: "hls", startedAt: channel.started_at, url: channel.hls_url };
  return null;
}

function startRelayStream(slug, startedAt, onChange) {
  const channel = db.prepare("SELECT * FROM channels WHERE slug = ?").get(slug);
  const stream = { startedAt, visible: false, recordingId: 0, transcoder: null };
  relayStreams.set(slug, stream);
  const show = () => {
    if (relayStreams.get(slug) !== stream) return;
    stream.visible = true;
    onChange(slug);
  };
  const rtmp = (process.env.RELAY_RTMP_URL || "").replace(/\/$/, "");
  if (!rtmp || !channel) return show();
  stream.recordingId = createRecording(channel, startedAt);
  stream.transcoder = new Transcoder({
    channel,
    input: `${rtmp}/live/${slug}`,
    recordTo: (n) => (stream.recordingId ? relayPartPath(stream.recordingId, n) : null),
    maxRecordingBytes: MAX_RECORDING_BYTES
  });
  // Go live when the qualities are there; without a working FFmpeg fall back to the relay's own video
  stream.transcoder.on("ready", show);
  stream.transcoder.on("failed", show);
  stream.transcoder.start();
  updatePause();
}

function stopRelayStream(slug, onChange) {
  const stream = relayStreams.get(slug);
  relayStreams.delete(slug);
  updatePause();
  if (stream.visible) onChange(slug);
  if (!stream.transcoder) return;
  const poster = stream.transcoder.thumb;
  const done = stream.transcoder.stop()
    .then(() => (stream.recordingId ? finishRecording(stream.recordingId, poster ? `data:image/jpeg;base64,${poster.toString("base64")}` : "") : null))
    .finally(() => finishing.delete(done));
  finishing.add(done);
}

const updatePause = () => pauseVideoWork(studioStreams.size + relayStreams.size > 0);

function getThumb(slug) {
  return studioStreams.get(slug)?.thumb || relayStreams.get(slug)?.transcoder?.thumb || null;
}

// Id of the video a live channel is being recorded to, with the seconds since the recording started
function liveRecording(slug) {
  const stream = studioStreams.get(slug) || relayStreams.get(slug);
  if (!stream?.recordingId) return null;
  // OBS recordings begin a little after the stream, once FFmpeg is running
  const since = stream.transcoder?.recordingSince || new Date(stream.startedAt);
  return { id: stream.recordingId, seconds: Math.floor((Date.now() - since) / 1000) };
}

async function saveLiveClip(slug) {
  const studio = studioStreams.get(slug);
  if (studio) return studio.saveClip();
  const transcoder = relayStreams.get(slug)?.transcoder;
  if (!transcoder?.url) return null;
  const filename = `clip_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.mp4`;
  const file = path.join(uploadDir, filename);
  const duration = await transcoder.saveClip(CLIP_SECONDS, file);
  if (!duration) return null;
  const poster = await makePoster(file, Math.floor(duration / 2));
  return { filename, duration, poster: poster ? `data:image/jpeg;base64,${poster.toString("base64")}` : "" };
}

// --- OBS streams: ask MediaMTX which channels are on air ---------------------
function watchRelay(onChange) {
  const api = process.env.RELAY_API_URL;
  if (!api) return;
  let failures = 0;
  const poll = async () => {
    try {
      const res = await fetch(`${api.replace(/\/$/, "")}/v3/paths/list?itemsPerPage=1000`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { items = [] } = await res.json();
      failures = 0;
      const online = new Map();
      for (const item of items) {
        const slug = String(item.name).match(/^live\/([a-z0-9_-]+)$/)?.[1];
        if (slug && (item.ready ?? item.available ?? item.online)) online.set(slug, item.readyTime || item.availableTime);
      }
      for (const [slug, since] of online) {
        if (relayStreams.has(slug)) continue;
        startRelayStream(slug, since ? new Date(since).toISOString() : new Date().toISOString(), onChange);
      }
      for (const slug of [...relayStreams.keys()]) {
        if (!online.has(slug)) stopRelayStream(slug, onChange);
      }
    } catch (err) {
      failures += 1;
      if (failures === 3) {
        console.warn("[relay] not reachable:", err.message);
        for (const slug of [...relayStreams.keys()]) stopRelayStream(slug, onChange);
      }
    }
  };
  setInterval(poll, 4000).unref();
  poll();
}

// Recordings interrupted by a crash or power cut
async function recoverRecordings() {
  for (const row of db.prepare("SELECT id FROM clips WHERE status = 'recording'").all()) {
    await finishRecording(row.id);
  }
  workOnVideos();
}

function deleteVideo(id) {
  const clip = db.prepare("SELECT filename FROM clips WHERE id = ? AND status = 'ready'").get(id);
  if (!clip) return;
  if (clip.filename) fs.rmSync(path.join(uploadDir, path.basename(clip.filename)), { force: true });
  removeVideoFiles(id);
  for (const table of ["clip_votes", "clip_comments", "vod_chat", "history", "playlist_items"]) {
    db.prepare(`DELETE FROM ${table} WHERE clip_id = ?`).run(id);
  }
  db.prepare("DELETE FROM clips WHERE id = ?").run(id);
}

function deleteOldRecordings() {
  const days = Number(process.env.VOD_KEEP_DAYS) || 0;
  if (!days) return;
  const before = new Date(Date.now() - days * 86400000).toISOString();
  for (const row of db.prepare("SELECT id FROM clips WHERE kind = 'vod' AND status = 'ready' AND created_at < ?").all(before)) {
    deleteVideo(row.id);
  }
}

function stopAllRelayStreams() {
  for (const slug of [...relayStreams.keys()]) stopRelayStream(slug, () => {});
}

module.exports = {
  StudioStream, deleteOldRecordings, deleteVideo, finishing, getLive, getThumb, liveRecording, publicUrl, recoverRecordings, saveLiveClip,
  stopAllRelayStreams, studioStreams, updatePause, watchRelay, whenVideoReady: (callback) => { onVideoReady = callback; }
};
