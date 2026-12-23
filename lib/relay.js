// Without Docker, the site starts the OBS relay (MediaMTX) itself when its program is in bin/.
// Must be loaded first: it fills in the RELAY_* settings the other modules read.
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const program = path.resolve(process.env.MEDIAMTX_PATH || path.join(__dirname, "..", "bin", process.platform === "win32" ? "mediamtx.exe" : "mediamtx"));
let child = null;
let stopped = false;

function start() {
  const port = process.env.PORT || 3030;
  child = spawn(program, [], {
    cwd: path.dirname(program), windowsHide: true, stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      MTX_LOGLEVEL: "warn", MTX_AUTHMETHOD: "http", MTX_AUTHHTTPADDRESS: `http://127.0.0.1:${port}/api/v1/ingest/auth`,
      MTX_API: "yes", MTX_APIADDRESS: "127.0.0.1:9997", MTX_HLSADDRESS: "127.0.0.1:8888", MTX_HLSALWAYSREMUX: "yes", MTX_HLSVARIANT: "fmp4",
      MTX_RTMPADDRESS: `:${process.env.RTMP_PORT || 1935}`, MTX_RTSP: "no", MTX_WEBRTC: "no", MTX_SRT: "no", MTX_MOQ: "no"
    }
  });
  child.on("error", (err) => console.error("[relay]", err.message));
  child.on("close", (code) => {
    if (stopped) return;
    console.error(`[relay] MediaMTX stopped (${code}), starting it again in 5 s`);
    setTimeout(() => { if (!stopped) start(); }, 5000);
  });
}

if (!process.env.RELAY_API_URL && fs.existsSync(program)) {
  process.env.RELAY_API_URL = "http://127.0.0.1:9997";
  process.env.RELAY_HLS_URL = "http://127.0.0.1:8888";
  process.env.RELAY_RTMP_URL = `rtmp://127.0.0.1:${process.env.RTMP_PORT || 1935}`;
  start();
}

process.on("exit", () => child?.kill());

module.exports = { stopRelay: () => { stopped = true; child?.kill(); } };
