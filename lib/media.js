// Prepares saved videos in the background: length, preview picture and smaller versions.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { db, uploadDir } = require("./store");
const { FFMPEG, channelHeights, encodeArgs, getEncoder, planLevels, probe, run } = require("./encoder");
const { makePoster } = require("./transcode");

const ENABLED = process.env.VIDEO_VERSIONS !== "false";
let running = null; // { id, abort }
let paused = false;

async function processVideo(clip, signal) {
  const file = path.join(uploadDir, clip.filename);
  const source = fs.existsSync(file) ? await probe(file) : null;
  if (!source) return;
  db.prepare("UPDATE clips SET height = ? WHERE id = ?").run(source.height, clip.id);
  if (source.duration) db.prepare("UPDATE clips SET duration_sec = ? WHERE id = ? AND duration_sec = 0").run(Math.max(1, Math.round(source.duration)), clip.id);
  if (!clip.poster_data) {
    const poster = await makePoster(file, Math.min(source.duration * 0.1, 30));
    if (poster) db.prepare("UPDATE clips SET poster_data = ? WHERE id = ?").run(`data:image/jpeg;base64,${poster.toString("base64")}`, clip.id);
  }
  const channel = db.prepare("SELECT qualities FROM channels WHERE slug = ?").get(clip.channel_slug);
  if (!ENABLED || channel?.qualities === "none") return;
  const encoder = await getEncoder();
  // iPhones cannot play every original (WebM), so those also get a version in full size
  const playable = source.codec === "h264" && /\.(mp4|mov)$/.test(clip.filename);
  let heights = channelHeights(channel, encoder).filter((h) => (playable ? h < source.height : h <= source.height));
  if (!playable && !heights.length) heights = [360];
  for (const level of planLevels(source, heights)) {
    if (db.prepare("SELECT 1 FROM video_files WHERE clip_id = ? AND height = ?").get(clip.id, level.height)) continue;
    const filename = `v${clip.id}_${level.height}_${crypto.randomBytes(4).toString("hex")}.mp4`;
    const part = path.join(uploadDir, ".parts", filename);
    const plan = encodeArgs({ name: encoder.name, mode: "basic" }, [level]);
    const result = await run(FFMPEG, ["-y", "-loglevel", "error", ...plan.input, "-i", file, ...plan.filter, "-map", plan.maps[0], "-map", "0:a:0?",
      ...plan.video, "-c:a", "aac", "-b:a", "160k", "-ac", "2", "-movflags", "+faststart", part], { timeout: 12 * 3600000, signal });
    const stillThere = db.prepare("SELECT 1 FROM clips WHERE id = ?").get(clip.id);
    if (!result.ok || !stillThere) {
      fs.rmSync(part, { force: true });
      if (signal.aborted) return "again";
      if (stillThere) console.error(`[video] version ${level.name} of video ${clip.id} failed:`, result.error.split("\n").at(-1));
      return;
    }
    fs.renameSync(part, path.join(uploadDir, filename));
    db.prepare("INSERT INTO video_files (clip_id, height, filename) VALUES (?, ?, ?)").run(clip.id, level.height, filename);
  }
}

async function workOnVideos() {
  if (running || paused || !(await getEncoder()).available || running || paused) return;
  const clip = db.prepare("SELECT * FROM clips WHERE status = 'ready' AND processed = 0 AND filename <> '' ORDER BY id LIMIT 1").get();
  if (!clip) return;
  const abort = new AbortController();
  running = { id: clip.id, abort };
  let outcome;
  try {
    outcome = await processVideo(clip, abort.signal);
  } catch (err) {
    console.error(`[video] video ${clip.id}:`, err.message);
  }
  running = null;
  if (outcome !== "again") db.prepare("UPDATE clips SET processed = 1 WHERE id = ?").run(clip.id);
  setImmediate(workOnVideos);
}

// Live streams need the encoder more than saved videos do
function pauseVideoWork(pause) {
  paused = pause;
  if (pause) running?.abort.abort();
  else workOnVideos();
}

function videoFiles(clipId) {
  return db.prepare("SELECT height, filename FROM video_files WHERE clip_id = ? ORDER BY height DESC").all(clipId);
}

function removeVideoFiles(clipId) {
  if (running?.id === clipId) running.abort.abort();
  for (const { filename } of videoFiles(clipId)) fs.rmSync(path.join(uploadDir, path.basename(filename)), { force: true });
  db.prepare("DELETE FROM video_files WHERE clip_id = ?").run(clipId);
}

const waitingVideos = () => db.prepare("SELECT COUNT(*) AS c FROM clips WHERE status = 'ready' AND processed = 0 AND filename <> ''").get().c;

module.exports = { pauseVideoWork, removeVideoFiles, videoFiles, waitingVideos, workOnVideos };
