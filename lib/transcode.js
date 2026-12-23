// Turns one live stream into several qualities (HLS) with a single FFmpeg process.
const { spawn } = require("child_process");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { uploadDir } = require("./store");
const { FFMPEG, LADDER, channelHeights, downgradeEncoder, encodeArgs, getEncoder, planLevels, probe, run } = require("./encoder");

const HLS_DIR = path.resolve(process.env.HLS_DIR || path.join(uploadDir, ".hls"));
const SEGMENT_SECONDS = 2;
const REWIND_MINUTES = Math.min(Math.max(Number(process.env.REWIND_MINUTES) || 5, 1), 240);
const MAX_INPUT_BUFFER = 24 * 1024 * 1024;

const runs = new Map(); // run id -> { dir, variants }
fs.rmSync(HLS_DIR, { recursive: true, force: true }); // left over from a crash
fs.mkdirSync(HLS_DIR, { recursive: true });

function playlistSegments(dir, name) {
  try {
    return fs.readFileSync(path.join(dir, `${name}.m3u8`), "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith("#"));
  } catch {
    return [];
  }
}

// Events: "ready" (url and qualities changed), "failed" (gave up)
class Transcoder extends EventEmitter {
  // input: address FFmpeg reads from, or null when data comes through write()
  // recordTo(n): file for the n-th part of the recording, or null
  constructor({ channel, input = null, recordTo = null, maxRecordingBytes = 0 }) {
    super();
    Object.assign(this, { channel, label: channel.slug, input, recordTo, maxRecordingBytes });
    this.part = 0;
    this.failures = 0;
    this.dropped = 0; // qualities given up because the machine was too slow
    this.stopped = false;
    this.url = "";
    this.qualities = [];
    this.thumb = null;
    this.waitingForData = !input;
  }

  // Studio streams: `join` is everything needed to start at the newest key frame
  write(data, newGop, join) {
    if (this.stopped) return;
    if (this.waitingForData) {
      if (!newGop) return;
      this.waitingForData = false;
      this.start(join);
    } else if (this.child) {
      this.child.stdin.write(data);
      if (this.child.stdin.writableLength > MAX_INPUT_BUFFER) this.child.kill("SIGKILL"); // restarts at the next key frame
    } else {
      this.early.push(data);
    }
  }

  async start(join = null) {
    this.early = join ? [join] : [];
    const encoder = await getEncoder();
    if (!encoder.available) return this.giveUp();
    const source = join ? await probe(null, { input: join }) : await probe(this.input);
    if (this.stopped) return;
    if (!source) return this.retry();
    const copy = source.codec === "h264";
    // The original is passed through untouched when browsers can play it
    let heights = channelHeights(this.channel, encoder).filter((h) => (copy ? h < source.height : h <= source.height));
    heights = heights.slice(this.dropped);
    if (!copy && !heights.length) {
      const possible = Object.keys(LADDER).map(Number).filter((h) => h <= source.height); // smallest first
      heights = [(this.dropped ? possible[0] : possible.at(-1)) || 360];
    }
    this.launch({ ...encoder, mode: copy ? encoder.mode : encoder.mode === "hw" ? "basic" : encoder.mode }, encoder, source, copy, heights);
  }

  launch(encoder, configured, source, copy, heights) {
    const id = crypto.randomBytes(9).toString("hex");
    const dir = path.join(HLS_DIR, id);
    fs.mkdirSync(dir);
    const levels = planLevels(source, heights);
    const variants = [
      ...(copy ? [{ name: "source", height: source.height, width: source.width, fps: source.fps, bitrate: 0 }] : []), ...levels
    ];
    const plan = levels.length ? encodeArgs(encoder, levels, copy ? 1 : 0) : { input: [], filter: [], maps: [], video: [] };
    const maps = [...(copy ? ["0:v:0"] : []), ...plan.maps];
    const args = [
      "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
      ...plan.input, "-fflags", "+genpts", "-i", this.input || "pipe:0", ...plan.filter,
      ...maps.flatMap((m) => ["-map", m, ...(source.audio ? ["-map", "0:a:0"] : [])]),
      ...(copy ? ["-c:v:0", "copy"] : []), ...plan.video,
      ...(source.audio ? ["-c:a", "aac", "-b:a", "160k", "-ac", "2", "-ar", "48000"] : []),
      "-f", "hls", "-hls_time", String(SEGMENT_SECONDS), "-hls_list_size", String(Math.ceil(REWIND_MINUTES * 60 / SEGMENT_SECONDS)),
      "-hls_delete_threshold", "8", "-hls_flags", "delete_segments+independent_segments+program_date_time+temp_file",
      "-hls_segment_type", "mpegts", "-hls_segment_filename", path.join(dir, "%v_%06d.ts"),
      "-var_stream_map", variants.map((v, i) => `v:${i}${source.audio ? `,a:${i}` : ""},name:${v.name}`).join(" "),
      path.join(dir, "%v.m3u8")
    ];
    const recording = copy && this.recordTo?.(this.part);
    if (recording) {
      this.recordingSince ??= Date.now();
      this.part += 1;
      args.push("-map", "0:v:0", ...(source.audio ? ["-map", "0:a:0"] : []), "-c", "copy");
      if (this.maxRecordingBytes) args.push("-fs", String(this.maxRecordingBytes));
      args.push("-f", "mpegts", "-y", recording);
    }

    const child = spawn(FFMPEG, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    try { os.setPriority(child.pid, 5); } catch {} // the website itself goes first
    child.stdin.on("error", () => {});
    for (const data of this.early) child.stdin.write(data);
    this.early = [];

    let errors = "";
    child.stderr.on("data", (d) => { errors = (errors + d).slice(-2000); });
    child.on("error", (err) => { errors = err.message; });
    const startedAt = Date.now();
    let lag = null;
    let encoded = 0;
    child.stdout.on("data", (d) => {
      const time = String(d).match(/out_time_us=(\d+)/g)?.at(-1);
      if (time) encoded = Number(time.slice(12)) / 1e6;
    });

    let ready = false;
    let ticks = 0;
    const watch = setInterval(() => {
      ticks += 1;
      if (!ready && variants.every((v) => playlistSegments(dir, v.name).length >= 2)) {
        ready = true;
        this.failures = 0;
        if (copy) variants[0].bitrate = this.measure(dir, "source");
        this.run = { id, dir, variants };
        runs.set(id, this.run);
        this.url = `/stream/${id}/master.m3u8`;
        this.qualities = variants.map((v) => ({ height: v.height, fps: Math.round(v.fps), original: v.name === "source" }));
        this.emit("ready");
      }
      if (ready && ticks % 20 === 0) this.takeThumb(dir, variants.at(-1).name);
      if (ready && copy && ticks % 60 === 0) variants[0].bitrate = this.measure(dir, "source");
      // Falling further and further behind means the machine is too slow
      const seconds = (Date.now() - startedAt) / 1000;
      if (seconds > 15 && encoded) {
        lag ??= seconds - encoded;
        if (seconds - encoded - lag > 8 && levels.length && this.child === child) {
          this.dropped += 1;
          console.warn(`[video] ${this.label}: too slow, dropping ${levels[0].name}`);
          child.kill("SIGKILL");
        }
      }
    }, 500);

    child.on("close", () => {
      clearInterval(watch);
      if (this.child === child) this.child = null;
      // Viewers may still be loading the last pieces
      setTimeout(() => {
        runs.delete(id);
        fs.rmSync(dir, { recursive: true, force: true });
      }, 30000).unref();
      this.emit("exit");
      if (this.stopped) return;
      if (!ready && levels.length && /encod|cuda|nvenc|vaapi|qsv|device|hwaccel|filter/i.test(errors)) downgradeEncoder(configured);
      if (!ready) console.warn(`[video] ${this.label}: ${errors.trim().split("\n").at(-1) || "stopped"}`);
      this.retry();
    });
  }

  retry() {
    this.failures += 1;
    if (this.failures > 6) return this.giveUp();
    if (!this.input) {
      this.waitingForData = true; // continues at the next key frame
      return;
    }
    setTimeout(() => { if (!this.stopped) this.start(); }, Math.min(500 * 2 ** this.failures, 8000));
  }

  giveUp() {
    this.stopped = true;
    this.url = "";
    this.emit("failed");
  }

  // Peak bitrate of the newest pieces in kbit/s
  measure(dir, name) {
    const sizes = playlistSegments(dir, name).slice(-10).map((f) => {
      try { return fs.statSync(path.join(dir, f)).size; } catch { return 0; }
    });
    return Math.max(500, Math.round(sizes.reduce((a, b) => a + b, 0) * 8 / 1000 / (sizes.length * SEGMENT_SECONDS || 1) * 1.1));
  }

  async takeThumb(dir, name) {
    if (this.thumbing) return;
    const file = playlistSegments(dir, name).at(-1);
    if (!file) return;
    this.thumbing = true;
    const image = await makePoster(path.join(dir, file), 0);
    this.thumbing = false;
    if (image) this.thumb = image;
  }

  // The last seconds in original quality as an MP4
  async saveClip(seconds, outPath) {
    if (!this.run) return 0;
    const { dir, variants } = this.run;
    const files = playlistSegments(dir, variants[0].name).slice(-Math.ceil(seconds / SEGMENT_SECONDS)).map((f) => path.join(dir, f));
    return files.length ? joinToMp4(files, outPath) : 0;
  }

  // Resolves when FFmpeg has finished writing
  stop() {
    this.stopped = true;
    const { child } = this;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      child.on("close", resolve);
      if (this.input) child.stdin.write("q");
      child.stdin.end();
      setTimeout(() => child.kill("SIGKILL"), 8000).unref();
    });
  }
}

// Joins MPEG-TS files into one MP4 without re-encoding. Resolves to the length in seconds, 0 on failure.
async function joinToMp4(files, outPath) {
  const result = await run(FFMPEG, ["-y", "-loglevel", "error", "-fflags", "+genpts", "-i", `concat:${files.join("|")}`, "-map", "0:v:0", "-map", "0:a:0?",
    "-c", "copy", "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart", outPath], { timeout: 30 * 60000 });
  const info = result.ok ? await probe(outPath) : null;
  if (info) return Math.max(1, Math.round(info.duration));
  if (result.error) console.error("[video] joining failed:", result.error.split("\n").at(-1));
  fs.rmSync(outPath, { force: true });
  return 0;
}

async function makePoster(file, atSeconds) {
  const result = await run(FFMPEG, ["-loglevel", "error", ...(atSeconds ? ["-ss", String(atSeconds)] : []), "-i", file, "-frames:v", "1",
    "-vf", "scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2", "-q:v", "5", "-f", "mjpeg", "-"], { timeout: 20000 });
  return result.ok && result.stdout.length ? result.stdout : null;
}

// Playlist with all qualities up to maxHeight (0 = all)
function masterPlaylist(run, maxHeight) {
  let list = run.variants;
  if (maxHeight) {
    list = list.filter((v) => v.height <= maxHeight);
    if (!list.length) list = [run.variants.at(-1)];
  }
  return ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS", ...list.flatMap((v) => {
    const bandwidth = Math.round((v.bitrate * (v.name === "source" ? 1 : 1.1) + 170) * 1000);
    return [`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${v.width}x${v.height},FRAME-RATE=${v.fps.toFixed(3)},NAME="${v.name}"`, `${v.name}.m3u8`];
  })].join("\n") + "\n";
}

module.exports = { Transcoder, joinToMp4, makePoster, masterPlaylist, runs };
