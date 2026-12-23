// Live state of every channel: browser studio streams and OBS streams from the relay.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { db, uploadDir } = require("./store");
const { WebmParser, liveClusterHeader, writeSeekableWebm } = require("./webm");

const CLIP_SECONDS = 30;
const RECORD_STREAMS = process.env.RECORD_STREAMS !== "false";
const MAX_RECORDING_BYTES = (Number(process.env.MAX_RECORDING_MB) || 8192) * 1024 * 1024;
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const partsDir = path.join(uploadDir, ".parts");
fs.mkdirSync(partsDir, { recursive: true });

const studioStreams = new Map(); // slug -> StudioStream
const relayStreams = new Map(); // slug -> { startedAt }
const finishing = new Set(); // recordings being written, awaited on shutdown

const partPath = (id) => path.join(partsDir, `${id}.webm`);

function removeRecording(id) {
  db.prepare("DELETE FROM clips WHERE id = ? AND status = 'recording'").run(id);
  fs.rmSync(partPath(id), { force: true });
}

async function finishRecording(id, poster = "") {
  const part = partPath(id);
  if (!fs.existsSync(part)) return removeRecording(id);
  const filename = `vod_${id}_${crypto.randomBytes(4).toString("hex")}.webm`;
  const out = path.join(uploadDir, filename);
  try {
    const duration = await writeSeekableWebm(() => fs.createReadStream(part, { highWaterMark: 1024 * 1024 }), out);
    if (duration < 5) {
      fs.rmSync(out, { force: true });
      return removeRecording(id);
    }
    db.prepare("UPDATE clips SET status = 'ready', filename = ?, duration_sec = ?, poster_data = ? WHERE id = ?")
      .run(filename, duration, poster, id);
    fs.rmSync(part, { force: true });
  } catch (err) {
    // Keep the raw recording, so the next start can try again
    console.error(`[vod] could not finish recording ${id}:`, err.message);
    fs.rmSync(out, { force: true });
  }
}

class StudioStream {
  constructor({ channel, ws, overlay, record, send }) {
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
  }

  startRecording(channel) {
    if (!RECORD_STREAMS) return;
    const disk = fs.statfsSync(uploadDir);
    if (disk.bavail * disk.bsize < MIN_FREE_BYTES) {
      console.warn("[vod] less than 2 GB free, not recording this stream");
      return;
    }
    const info = db.prepare(`
      INSERT INTO clips (channel_slug, channel_name, title, description, creator, filename, poster_data, synth_preset,
        duration_sec, views, upvotes, downvotes, featured, created_at, kind, status, user_id)
      VALUES (?, ?, ?, '', ?, '', '', ?, 0, 0, 0, 0, 0, ?, 'vod', 'recording', ?)
    `).run(channel.slug, channel.name, channel.title, channel.name, channel.synth_preset, this.startedAt, channel.owner_id);
    this.recordingId = Number(info.lastInsertRowid);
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
    if (!this.recordingId) return;
    const { file, recordingId } = this;
    this.file = null;
    const done = new Promise((resolve) => (file ? file.end(resolve) : resolve()))
      .then(() => finishRecording(recordingId, this.poster()))
      .finally(() => finishing.delete(done));
    finishing.add(done);
  }
}

// { source, startedAt, url?, overlay? } or null when the channel is offline
function getLive(channel) {
  const studio = studioStreams.get(channel.slug);
  if (studio) return { source: "studio", startedAt: studio.startedAt, overlay: studio.overlay };
  const relay = relayStreams.get(channel.slug);
  if (relay) return { source: "hls", startedAt: relay.startedAt, url: `/hls/${channel.slug}/index.m3u8` };
  if (channel.hls_url) return { source: "hls", startedAt: channel.started_at, url: channel.hls_url };
  return null;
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
        relayStreams.set(slug, { startedAt: since ? new Date(since).toISOString() : new Date().toISOString() });
        onChange(slug, true);
      }
      for (const slug of [...relayStreams.keys()]) {
        if (online.has(slug)) continue;
        relayStreams.delete(slug);
        onChange(slug, false);
      }
    } catch (err) {
      failures += 1;
      if (failures === 3) {
        console.warn("[relay] not reachable:", err.message);
        for (const slug of [...relayStreams.keys()]) {
          relayStreams.delete(slug);
          onChange(slug, false);
        }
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
}

function deleteVideo(id) {
  const clip = db.prepare("SELECT filename FROM clips WHERE id = ? AND status = 'ready'").get(id);
  if (!clip) return;
  if (clip.filename) fs.rmSync(path.join(uploadDir, path.basename(clip.filename)), { force: true });
  db.prepare("DELETE FROM clip_votes WHERE clip_id = ?").run(id);
  db.prepare("DELETE FROM clip_comments WHERE clip_id = ?").run(id);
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

module.exports = {
  StudioStream, deleteOldRecordings, deleteVideo, finishing, getLive, recoverRecordings, studioStreams, watchRelay
};
