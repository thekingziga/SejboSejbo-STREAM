// Live connection and video player, shared by the stream page, multi-view, chat and studio.

const LIVE_MIME = 'video/webm; codecs="vp8,opus"';
const HLS_JS = "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js";
const canPlayStudio = Boolean(window.MediaSource?.isTypeSupported(LIVE_MIME));

const QUALITY_KEY = "sejbosejbo_quality"; // "auto", "direct" or a height such as "720"
const AUTO_MAX_HEIGHT = 1080; // higher qualities only when the viewer picks them

function savedQuality() {
  try { return localStorage.getItem(QUALITY_KEY) || ""; } catch { return ""; }
}
function saveQuality(value) {
  try { localStorage.setItem(QUALITY_KEY, value); } catch {}
}

// WebSocket that reconnects by itself and hands events to its listeners
class LiveSocket {
  constructor(slug, { watch = false, media = false } = {}) {
    this.url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?channel=${encodeURIComponent(slug)}&watch=${watch ? 1 : 0}&media=${media ? 1 : 0}`;
    this.listeners = [];
    this.retryMs = 1000;
    this.connect();
  }

  on(listener) {
    this.listeners.push(listener);
  }

  connect() {
    this.ws = new WebSocket(this.url);
    this.ws.binaryType = "arraybuffer";
    this.ws.addEventListener("open", () => { this.retryMs = 1000; });
    this.ws.addEventListener("message", (event) => {
      const msg = typeof event.data === "string" ? JSON.parse(event.data) : { type: "media", data: event.data };
      for (const listener of this.listeners) listener(msg);
    });
    this.ws.addEventListener("close", (event) => {
      if (event.code === 1008) return; // refused or removed: retrying cannot help
      setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 15000);
    });
  }

  send(payload) {
    if (this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  // Joins the stream again from scratch
  restart() {
    this.ws.close();
  }
}

class LivePlayer {
  constructor(root, socket) {
    const find = (name) => root.querySelector(`[data-${name}]`);
    this.root = root;
    this.slug = root.dataset.channelSlug;
    this.socket = socket;
    this.canvas = find("main-stream-canvas");
    this.snapshot = find("live-snapshot");
    this.video = find("live-video");
    this.unmute = find("unmute");
    this.notice = find("player-notice");
    this.lowerThird = find("lower-third");
    this.liveBadge = find("live-badge");
    this.offlineBadge = find("offline-badge");
    this.uptime = find("uptime");
    this.quality = find("player-quality");
    this.live = null;
    this.quality.addEventListener("change", () => this.pickQuality(this.quality.value));
    this.onLiveChange = () => {};

    this.unmute.addEventListener("click", () => {
      this.video.muted = false;
      this.video.play().catch(() => {});
    });
    this.video.addEventListener("volumechange", () => {
      if (!this.video.muted) this.unmute.hidden = true;
    });
    this.video.addEventListener("pause", () => { this.wasPaused = true; });
    this.video.addEventListener("play", () => {
      if (this.wasPaused && this.live && !this.usingHls) this.jumpToLive();
      this.wasPaused = false;
    });
    // Skip over holes left by a slow connection
    this.video.addEventListener("waiting", () => {
      const { buffered, currentTime } = this.video;
      if (this.sourceBuffer && buffered.length && currentTime < buffered.start(buffered.length - 1)) this.jumpToLive();
    });
    this.video.addEventListener("error", () => {
      if (this.live && !this.usingHls && this.mediaSource) this.socket.restart();
    });
    setInterval(() => this.tick(), 1000);
    socket.on((msg) => this.handle(msg));
  }

  handle(msg) {
    if (msg.type === "init") {
      this.directOff = false; // a new connection starts with the direct stream on
      this.setLive(msg.live);
    } else if (msg.type === "live_update") this.updateLive(msg.live);
    else if (msg.type === "full") this.showNotice(this.notice.dataset.full);
    else if (msg.type === "live_start") this.setLive(msg.live);
    else if (msg.type === "live_end") this.setLive(null);
    else if (msg.type === "overlay") this.setOverlay(msg.text);
    else if (msg.type === "media_start") this.startMedia();
    else if (msg.type === "media" && this.mediaSource) {
      this.queue.push(new Uint8Array(msg.data));
      this.pump();
    }
  }

  setLive(live) {
    this.live = live;
    this.stopMedia();
    clearInterval(this.snapshotTimer);
    this.snapshot.hidden = true;
    this.notice.hidden = true;
    this.unmute.hidden = true;
    this.video.hidden = true;
    this.canvas.hidden = false;
    this.setOverlay(live?.overlay);
    if (this.liveBadge) this.liveBadge.hidden = !live;
    if (this.offlineBadge) this.offlineBadge.hidden = Boolean(live);
    this.quality.hidden = true;
    if (live && !this.usesDirect(live)) {
      if (live.source === "studio" && canPlayStudio) this.wantDirect(false);
      if (live.url) this.startHls(live.url);
      else this.startSnapshots();
    } else if (live) {
      this.wantDirect(true);
    }
    this.showQualities();
    this.tick();
    this.onLiveChange(live);
  }

  // Studio streams can come directly (about a second behind) or as HLS in several qualities
  usesDirect(live) {
    if (live?.source !== "studio" || !canPlayStudio) return false;
    return !live.url || ["", "direct"].includes(savedQuality());
  }

  // Other qualities of a running studio stream became available
  updateLive(live) {
    if (!live || !this.live) return this.setLive(live);
    const wasDirect = this.usesDirect(this.live);
    if (wasDirect !== this.usesDirect(live) || (!wasDirect && live.url !== this.live.url)) return this.setLive(live);
    this.live = live;
    this.showQualities();
  }

  wantDirect(on) {
    if (this.directOff !== on) return; // already so
    this.directOff = !on;
    this.socket.send({ type: "media", on });
  }

  showNotice(text) {
    this.notice.textContent = text;
    this.notice.hidden = false;
  }

  // For HLS the real list comes from the stream itself once it is loaded
  showQualities() {
    const direct = this.live?.source === "studio" && canPlayStudio;
    const levels = this.hls?.levels?.length ? this.hls.levels.map((l) => ({ height: l.height, fps: Math.round(l.frameRate || 0) }))
      : this.usesDirect(this.live) ? this.live.qualities || [] : [];
    const sorted = [...levels].sort((a, b) => b.height - a.height);
    this.quality.hidden = !sorted.length;
    this.quality.replaceChildren();
    const add = (value, label) => this.quality.add(new Option(label, value));
    if (direct) add("direct", this.quality.dataset.labelDirect);
    add("auto", this.quality.dataset.labelAuto);
    for (const { height, fps } of sorted) add(String(height), `${height}p${fps > 32 ? fps : ""}`);
    const wanted = savedQuality() || (direct ? "direct" : "auto");
    this.quality.value = wanted;
    if (this.quality.selectedIndex < 0) this.quality.value = "auto";
  }

  pickQuality(value) {
    const wasDirect = this.usesDirect(this.live);
    saveQuality(value);
    if (wasDirect !== this.usesDirect(this.live)) this.setLive(this.live);
    else this.applyQuality();
  }

  applyQuality() {
    const { hls } = this;
    if (!hls?.levels?.length) return;
    const index = hls.levels.findIndex((l) => String(l.height) === savedQuality());
    let cap = -1;
    hls.levels.forEach((l, i) => { if (l.height <= AUTO_MAX_HEIGHT && (cap < 0 || l.height > hls.levels[cap].height)) cap = i; });
    hls.autoLevelCapping = index < 0 ? cap : -1;
    hls.nextLevel = index;
  }

  setOverlay(text) {
    this.lowerThird.textContent = text || "";
    this.lowerThird.hidden = !text;
  }

  showVideo() {
    this.video.hidden = false;
    this.canvas.hidden = true;
    this.snapshot.hidden = true;
  }

  // Browsers block autoplay with sound until the viewer interacts, so fall back to muted
  play() {
    this.video.play().catch((err) => {
      if (err.name !== "NotAllowedError") return;
      this.video.muted = true;
      this.unmute.hidden = false;
      this.video.play().catch(() => {});
    });
  }

  // --- Studio streams: WebM pieces over the WebSocket ---
  startMedia() {
    if (!this.usesDirect(this.live)) return;
    this.notice.hidden = true;
    this.stopMedia();
    this.queue = [];
    this.started = false;
    const source = new MediaSource();
    this.mediaSource = source;
    this.objectUrl = URL.createObjectURL(source);
    this.video.src = this.objectUrl;
    source.addEventListener("sourceopen", () => {
      if (this.mediaSource !== source || this.sourceBuffer) return;
      this.sourceBuffer = source.addSourceBuffer(LIVE_MIME);
      this.sourceBuffer.addEventListener("updateend", () => this.pump());
      this.pump();
    });
  }

  pump() {
    const buffer = this.sourceBuffer;
    if (!buffer || buffer.updating || this.mediaSource?.readyState !== "open") return;
    const { buffered } = this.video;
    if (buffered.length && !this.started) {
      this.started = true;
      this.showVideo();
      this.jumpToLive();
      this.play();
    }
    if (buffered.length && this.video.currentTime - buffered.start(0) > 60) {
      buffer.remove(0, this.video.currentTime - 30);
      return;
    }
    if (!this.queue.length) return;
    const total = this.queue.reduce((sum, part) => sum + part.length, 0);
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const part of this.queue) {
      joined.set(part, offset);
      offset += part.length;
    }
    this.queue = [];
    try {
      buffer.appendBuffer(joined);
    } catch {
      this.socket.restart();
    }
  }

  stopMedia() {
    this.usingHls = false;
    this.hls?.destroy();
    this.hls = null;
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.started = false;
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    if (this.video.hasAttribute("src")) {
      this.video.removeAttribute("src");
      this.video.load();
    }
  }

  // --- OBS and external streams: HLS ---
  startHls(url) {
    this.showVideo();
    this.video.addEventListener("loadedmetadata", () => this.play(), { once: true });
    const current = this.live;
    const useNative = () => { this.video.src = url; };
    const useHlsJs = () => {
      if (this.live !== current) return;
      if (!window.Hls?.isSupported()) return useNative();
      this.hls = new window.Hls({ liveSyncDurationCount: 2, backBufferLength: 60 });
      this.hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        this.notice.hidden = true;
        this.applyQuality();
        this.showQualities();
      });
      // A relay that is still starting answers with errors for a few seconds
      this.hls.on(window.Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal || this.live !== current) return;
        const full = data.response?.code === 503;
        if (full) this.showNotice(this.notice.dataset.full);
        setTimeout(() => this.live === current && this.setLive(current), full ? 10000 : 3000);
      });
      this.hls.loadSource(url);
      this.hls.attachMedia(this.video);
    };
    this.usingHls = true;
    if (this.video.canPlayType("application/vnd.apple.mpegurl") && !window.MediaSource) return useNative();
    if (window.Hls) return useHlsJs();
    const script = document.createElement("script");
    script.src = HLS_JS;
    script.onload = useHlsJs;
    script.onerror = useNative;
    document.head.appendChild(script);
  }

  // --- Browsers that cannot play studio streams see still pictures ---
  startSnapshots() {
    this.showNotice(this.notice.dataset.unsupported);
    const refresh = () => {
      const image = new Image();
      image.onload = () => {
        if (this.live?.source !== "studio") return;
        this.snapshot.src = image.src;
        this.snapshot.hidden = false;
        this.canvas.hidden = true;
      };
      image.src = `/thumb/${this.slug}.jpg?t=${Date.now()}`;
    };
    refresh();
    this.snapshotTimer = setInterval(refresh, 5000);
  }

  liveEdge() {
    const { buffered, seekable } = this.video;
    if (!this.usingHls) return buffered.length ? buffered.end(buffered.length - 1) : 0;
    return seekable.length ? seekable.end(seekable.length - 1) : 0;
  }

  delay() {
    return this.live && !this.video.hidden ? Math.max(0, this.liveEdge() - this.video.currentTime) : 0;
  }

  jumpToLive() {
    const { buffered } = this.video;
    const edge = this.liveEdge();
    if (!edge) return;
    const target = edge - (this.usingHls ? 4 : 0.8);
    this.video.currentTime = buffered.length ? Math.max(target, this.usingHls ? 0 : buffered.start(buffered.length - 1)) : Math.max(0, target);
  }

  tick() {
    if (this.uptime) {
      const seconds = this.live ? Math.max(0, Math.floor((Date.now() - new Date(this.live.startedAt)) / 1000)) : 0;
      this.uptime.hidden = !this.live;
      this.uptime.textContent = `⏱️ ${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
    }
    // Studio streams should feel live, so catch up after a long stall
    if (this.live && !this.usingHls && this.started && !this.video.paused && this.delay() > 8) this.jumpToLive();
  }
}
