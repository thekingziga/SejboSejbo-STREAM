// Finds FFmpeg and the best working video encoder, and builds FFmpeg arguments for it.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || (process.env.FFMPEG_PATH ? path.join(path.dirname(FFMPEG), "ffprobe") : "ffprobe");
const RENDER_DEVICE = process.env.RENDER_DEVICE || "/dev/dri/renderD128";

// Bitrates in kbit/s
const LADDER = {
  1440: { bitrate: 12000, fps: 60 }, 1080: { bitrate: 6000, fps: 60 }, 720: { bitrate: 3000, fps: 30 },
  480: { bitrate: 1200, fps: 30 }, 360: { bitrate: 700, fps: 30 }
};

// "hw" keeps the picture on the graphics card the whole way; "basic" only encodes there
const ENCODERS = {
  nvenc: {
    label: "NVIDIA", codec: "h264_nvenc", modes: ["hw", "basic"],
    options: (s) => [`-preset${s}`, "p4", `-rc${s}`, "vbr", `-forced-idr${s}`, "1"],
    input: { hw: ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"], basic: [] },
    scale: { hw: (w, h) => `scale_cuda=${w}:${h}:format=yuv420p`, basic: (w, h) => `scale=${w}:${h},format=yuv420p` }
  },
  vaapi: {
    label: "Intel / AMD", codec: "h264_vaapi", modes: ["hw", "basic"],
    options: (s) => [`-bf${s}`, "0"],
    input: {
      hw: ["-hwaccel", "vaapi", "-hwaccel_device", RENDER_DEVICE, "-hwaccel_output_format", "vaapi"],
      basic: ["-vaapi_device", RENDER_DEVICE]
    },
    scale: { hw: (w, h) => `scale_vaapi=w=${w}:h=${h}:format=nv12`, basic: (w, h) => `scale=${w}:${h},format=nv12,hwupload` }
  },
  qsv: {
    label: "Intel Quick Sync", codec: "h264_qsv", modes: ["basic"],
    options: (s) => [`-preset${s}`, "faster", `-forced_idr${s}`, "1"],
    input: { basic: [] }, scale: { basic: (w, h) => `scale=${w}:${h},format=nv12` }
  },
  amf: {
    label: "AMD", codec: "h264_amf", modes: ["basic"], options: (s) => [`-quality${s}`, "balanced"],
    input: { basic: [] }, scale: { basic: (w, h) => `scale=${w}:${h},format=nv12` }
  },
  videotoolbox: {
    label: "Apple", codec: "h264_videotoolbox", modes: ["basic"], options: () => [],
    input: { basic: [] }, scale: { basic: (w, h) => `scale=${w}:${h},format=nv12` }
  },
  cpu: {
    label: "CPU", codec: "libx264", modes: ["basic"], options: (s) => [`-preset${s}`, "veryfast", `-sc_threshold${s}`, "0"],
    input: { basic: [] }, scale: { basic: (w, h) => `scale=${w}:${h},format=yuv420p` }
  }
};

function run(command, args, { input, timeout = 60000, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, signal });
    const out = [];
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    child.stdin.on("error", () => {});
    child.on("error", (e) => { err = e.message; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout: Buffer.concat(out), error: err.trim() });
    });
    child.stdin.end(input);
  });
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// source: { width, height, fps }; heights: which versions to make
function planLevels(source, heights) {
  return heights.map((height) => {
    const { bitrate, fps } = LADDER[height];
    const frameRate = source.fps > 32 ? Math.min(fps, source.fps) : source.fps;
    return { name: `${height}p`, height, width: even(source.width * height / source.height), fps: frameRate, bitrate };
  });
}

// Arguments to turn input 0 into the given levels. `offset` is the number of video streams before them in the output.
function encodeArgs({ name, mode }, levels, offset = 0) {
  const encoder = ENCODERS[name];
  const split = levels.length > 1 ? `[0:v:0]split=${levels.length}${levels.map((_, i) => `[s${i}]`).join("")};` : "";
  const filter = split + levels.map((l, i) =>
    `${split ? `[s${i}]` : "[0:v:0]"}fps=${l.fps},${encoder.scale[mode](l.width, l.height)}[v${i}]`).join(";");
  const video = levels.flatMap((l, i) => {
    const s = `:v:${i + offset}`;
    return [
      `-c${s}`, encoder.codec, ...encoder.options(s), `-b${s}`, `${l.bitrate}k`, `-maxrate${s}`, `${Math.round(l.bitrate * 1.1)}k`,
      `-bufsize${s}`, `${l.bitrate * 2}k`, `-g${s}`, String(Math.round(l.fps * 2)), `-force_key_frames${s}`, "expr:gte(t,n_forced*2)"
    ];
  });
  return { input: encoder.input[mode], filter: ["-filter_complex", filter], maps: levels.map((_, i) => `[v${i}]`), video };
}

let detected = null;

// Tries every encoder on a one-second clip and keeps the first that really works
async function detectEncoder() {
  const version = await run(FFMPEG, ["-hide_banner", "-version"], { timeout: 10000 });
  if (!version.ok) return { available: false, tried: [] };
  const known = (await run(FFMPEG, ["-hide_banner", "-encoders"], { timeout: 10000 })).stdout.toString();
  const wanted = String(process.env.VIDEO_ENCODER || "auto").toLowerCase();
  const names = ENCODERS[wanted] ? [wanted, "cpu"] : Object.keys(ENCODERS);
  const clip = path.join(os.tmpdir(), `sejbo-encoder-${process.pid}.mp4`);
  const tried = [];
  await run(FFMPEG, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-t", "1", "-c:v", "libx264",
    "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip]);
  try {
    for (const name of names) {
      const encoder = ENCODERS[name];
      if (!known.includes(` ${encoder.codec} `)) continue;
      for (const mode of encoder.modes) {
        const plan = encodeArgs({ name, mode }, planLevels({ width: 1280, height: 720, fps: 30 }, [480, 360]));
        const test = await run(FFMPEG, ["-loglevel", "error", ...plan.input, "-i", clip, ...plan.filter,
          ...plan.maps.flatMap((m) => ["-map", m]), ...plan.video, "-f", "null", "-"], { timeout: 20000 });
        tried.push({ name, mode, ok: test.ok, error: test.ok ? "" : test.error.split("\n").at(-1).slice(0, 200) });
        if (test.ok) return { available: true, name, mode, label: encoder.label, tried };
      }
    }
  } finally {
    fs.rmSync(clip, { force: true });
  }
  return { available: false, tried };
}

function getEncoder() {
  detected ??= detectEncoder().then((result) => {
    if (result.available) console.log(`[video] encoder: ${result.label} (${ENCODERS[result.name].codec}), qualities: ${defaultHeights(result).join(", ") || "original only"}`);
    else console.warn("[video] FFmpeg not found or not working: no quality versions, OBS recordings or OBS clips");
    return result;
  });
  return detected;
}

// A graphics card failed during a stream: use the simpler mode, then the processor
function downgradeEncoder(current) {
  const next = current.mode === "hw" ? { ...current, mode: "basic" } : { ...current, name: "cpu", mode: "basic", label: ENCODERS.cpu.label };
  if (current.name === "cpu") return current;
  console.warn(`[video] ${current.label} encoding failed, switching to ${next.name} (${next.mode})`);
  detected = Promise.resolve(next);
  return next;
}

const parseHeights = (text) => String(text).split(",").map((v) => parseInt(v, 10)).filter((h) => LADDER[h]).sort((a, b) => b - a);

// What the streamer ticked in the studio, or else what suits this machine
function channelHeights(channel, encoder) {
  return channel?.qualities ? parseHeights(channel.qualities) : defaultHeights(encoder);
}

function defaultHeights(encoder) {
  const configured = process.env.QUALITIES;
  if (configured !== undefined && configured !== "" && configured !== "auto") {
    return parseHeights(configured);
  }
  if (encoder.name !== "cpu") return [1080, 720, 480];
  const cores = os.availableParallelism();
  return cores < 4 ? [480] : cores < 8 ? [720, 480] : [1080, 720, 480];
}

// { width, height, fps, codec, audio, duration } or null
async function probe(input, options = {}) {
  const args = ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", ...(options.input ? ["-i", "pipe:0"] : ["-i", input])];
  const result = await run(FFPROBE, args, { timeout: 20000, ...options });
  try {
    const { streams, format } = JSON.parse(result.stdout.toString());
    const video = streams.find((s) => s.codec_type === "video");
    if (!video?.width) return null;
    const rate = (text) => { const [a, b] = String(text || "").split("/").map(Number); return a && b ? a / b : 0; };
    let fps = rate(video.avg_frame_rate) || rate(video.r_frame_rate);
    if (!(fps >= 5 && fps <= 130)) fps = 30; // browser recordings do not say
    // Live streams are measured, so 60 can come out as 62
    const standard = [24, 25, 30, 48, 50, 60, 120].sort((a, b) => Math.abs(a - fps) - Math.abs(b - fps))[0];
    if (Math.abs(standard - fps) < standard * 0.05) fps = standard;
    const turned = Math.abs(video.side_data_list?.find((d) => d.rotation)?.rotation || 0) % 180 === 90;
    return {
      width: turned ? video.height : video.width, height: turned ? video.width : video.height, fps: Math.round(fps * 100) / 100,
      codec: video.codec_name, audio: streams.find((s) => s.codec_type === "audio")?.codec_name || "",
      duration: Number(format?.duration) || 0
    };
  } catch {
    return null;
  }
}

module.exports = { ENCODERS, FFMPEG, LADDER, channelHeights, defaultHeights, downgradeEncoder, encodeArgs, getEncoder, planLevels, probe, run };
