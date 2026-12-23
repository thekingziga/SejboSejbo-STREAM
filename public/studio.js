// Broadcasts camera, screen or the test signal, with sound, from the browser.
(() => {
  const studio = document.querySelector("[data-studio]");
  if (!studio) return;
  const $ = (name) => studio.querySelector(`[data-${name}]`);

  const slug = studio.dataset.channelSlug;
  const MIME = "video/webm;codecs=vp8,opus";
  const QUALITY = { 480: [854, 1200000], 720: [1280, 2500000], 1080: [1920, 5000000] };
  const video = $("studio-video");
  const canvas = $("studio-canvas");
  const status = $("studio-status");
  const stats = $("studio-stats");
  const message = $("studio-message");
  const goLiveButton = $("studio-golive");
  const stopButton = $("studio-stop");
  const micButton = $("mic-mute");
  const cameraSelect = $("camera-select");
  const micSelect = $("mic-select");

  let mode = "synth";
  let capture = null; // tracks from the camera, screen and microphone
  let audio = null; // { context, output, mic, analyser }
  let audioNodes = [];
  let ws = null;
  let recorder = null;
  let live = false; // what the streamer wants, also while reconnecting
  let retries = 0;
  let startedAt = 0;
  let sentBytes = 0;
  let lastBytes = 0;
  let viewers = 0;

  function showMessage(text = "") {
    message.textContent = text;
    message.hidden = !text;
  }

  // Mixes every sound source into one track, which stays the same while sources change
  function setupAudio() {
    if (audio) return;
    const context = new AudioContext();
    const output = context.createMediaStreamDestination();
    const mic = context.createGain();
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    mic.connect(output);
    mic.connect(analyser);
    audio = { context, output, mic, analyser };
    micButton.dispatchEvent(new Event("sync"));
  }

  function connectSound(stream, isMic) {
    if (!stream?.getAudioTracks().length) return;
    const node = audio.context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    node.connect(isMic ? audio.mic : audio.output);
    if (!isMic) node.connect(audio.analyser);
    audioNodes.push(node);
  }

  function releaseCapture() {
    audioNodes.forEach((node) => node.disconnect());
    audioNodes = [];
    capture?.forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
    capture = null;
  }

  async function listDevices() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    for (const [select, kind] of [[cameraSelect, "videoinput"], [micSelect, "audioinput"]]) {
      const chosen = select.value;
      select.replaceChildren(...devices.filter((d) => d.kind === kind)
        .map((d, i) => new Option(d.label || `${kind === "videoinput" ? "Camera" : "Microphone"} ${i + 1}`, d.deviceId)));
      if ([...select.options].some((o) => o.value === chosen)) select.value = chosen;
    }
  }

  const micOptions = () => ({ deviceId: micSelect.value ? { ideal: micSelect.value } : undefined, echoCancellation: true, noiseSuppression: true });

  async function useSource(next) {
    showMessage();
    if (next !== "synth" && !navigator.mediaDevices) return showMessage(studio.dataset.msgInsecure);
    const [width] = QUALITY[$("quality").value];
    const size = { width: { ideal: width }, height: { ideal: Math.round(width * 9 / 16) }, frameRate: { ideal: 30, max: 30 } };
    try {
      setupAudio();
      audio.context.resume();
      let picture = null;
      let mic = null;
      if (next === "camera") {
        picture = await navigator.mediaDevices.getUserMedia({
          video: { ...size, deviceId: cameraSelect.value ? { ideal: cameraSelect.value } : undefined }, audio: micOptions()
        });
      } else if (next === "screen") {
        picture = await navigator.mediaDevices.getDisplayMedia({ video: size, audio: true });
        mic = await navigator.mediaDevices.getUserMedia({ audio: micOptions() }).catch(() => null);
      }
      releaseCapture();
      mode = next;
      if (picture) {
        capture = [picture, mic].filter(Boolean);
        connectSound(picture, next === "camera");
        connectSound(mic, true);
        video.srcObject = new MediaStream(picture.getVideoTracks());
        // The "Stop sharing" button of the browser, or an unplugged camera
        picture.getVideoTracks()[0].addEventListener("ended", () => { if (capture?.[0] === picture) useSource("synth"); });
        listDevices();
      }
      video.hidden = !picture;
      canvas.hidden = Boolean(picture);
      studio.querySelectorAll("[data-source]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.source === next)));
      if (live) startRecorder();
    } catch (err) {
      showMessage(err.message);
    }
  }

  // Browsers send no frames from an on-page canvas while the tab is in the background,
  // so the test signal is broadcast from an off-page copy
  const signal = document.createElement("canvas");
  signal.width = 1280;
  signal.height = 720;
  function copySignal() {
    if (document.hidden) canvas._draw();
    if (canvas.height === 720) signal.getContext("2d").drawImage(canvas, 0, 0);
  }

  function outgoingStream() {
    const picture = mode === "synth" ? signal.captureStream(30) : video.srcObject;
    return new MediaStream([...picture.getVideoTracks(), ...audio.output.stream.getAudioTracks()]);
  }

  function stopRecorder() {
    if (!recorder) return;
    recorder.ondataavailable = null;
    if (recorder.state !== "inactive") recorder.stop();
    recorder = null;
  }

  // Each recorder makes its own video stream, so the server is told to start over
  function startRecorder() {
    if (ws?.readyState !== 1) return;
    if (recorder) ws.send(JSON.stringify({ type: "studio_stop" }));
    stopRecorder();
    ws.send(JSON.stringify({ type: "studio_start", overlay: $("studio-overlay").value, record: $("record").checked }));
    const socket = ws;
    recorder = new MediaRecorder(outgoingStream(), {
      mimeType: MIME, videoBitsPerSecond: QUALITY[$("quality").value][1], audioBitsPerSecond: 128000, videoKeyFrameIntervalDuration: 2000
    });
    recorder.ondataavailable = ({ data }) => {
      if (!data.size || socket.readyState !== 1) return;
      sentBytes += data.size;
      socket.send(data);
    };
    recorder.onerror = () => showMessage(studio.dataset.msgUnsupported);
    recorder.start(300);
    sendThumb();
  }

  function connect() {
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?channel=${slug}&role=broadcaster`);
    ws = socket;
    socket.addEventListener("open", () => {
      retries = 0;
      showMessage();
      startRecorder();
    });
    socket.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (typeof msg.viewers === "number") viewers = msg.viewers;
      if (msg.type === "studio_error") {
        stop();
        showMessage(msg.text);
      }
    });
    socket.addEventListener("close", (event) => {
      stopRecorder();
      if (!live || ws !== socket) return;
      retries += 1;
      if (event.code === 1008 || retries > 10) {
        stop();
        return showMessage(studio.dataset.msgFailed);
      }
      showMessage(studio.dataset.msgRetry);
      setTimeout(() => { if (live && ws === socket) connect(); }, 2000);
    });
  }

  function showState() {
    status.textContent = live ? status.dataset.live : status.dataset.standby;
    status.classList.toggle("on-air", live);
    goLiveButton.hidden = live;
    stopButton.hidden = !live;
    $("quality").disabled = live;
    $("record").disabled = live;
    if (!live) stats.textContent = "";
  }

  function stop() {
    live = false;
    stopRecorder();
    ws?.close();
    ws = null;
    showState();
  }

  goLiveButton.addEventListener("click", () => {
    if (!window.MediaRecorder?.isTypeSupported(MIME)) return showMessage(studio.dataset.msgUnsupported);
    showMessage();
    setupAudio();
    audio.context.resume();
    live = true;
    startedAt = Date.now();
    sentBytes = lastBytes = 0;
    showState();
    connect();
  });
  stopButton.addEventListener("click", stop);

  studio.querySelectorAll("[data-source]").forEach((button) => button.addEventListener("click", () => useSource(button.dataset.source)));
  for (const select of [cameraSelect, micSelect]) {
    select.addEventListener("change", () => { if (mode === "camera") useSource("camera"); });
  }

  let muted = false;
  function syncMic() {
    if (audio) audio.mic.gain.value = muted ? 0 : 1;
    micButton.textContent = muted ? micButton.dataset.off : micButton.dataset.on;
    micButton.setAttribute("aria-pressed", String(muted));
  }
  micButton.addEventListener("click", () => { muted = !muted; syncMic(); });
  micButton.addEventListener("sync", syncMic);

  $("studio-overlay").addEventListener("change", (event) => {
    if (live && ws?.readyState === 1) ws.send(JSON.stringify({ type: "overlay", text: event.target.value }));
  });

  // Preview picture for channel cards and for browsers that cannot play the stream
  const thumb = document.createElement("canvas");
  thumb.width = 640;
  thumb.height = 360;
  function sendThumb() {
    if (!live || ws?.readyState !== 1) return;
    const source = mode === "synth" ? canvas : video;
    const [w, h] = mode === "synth" ? [canvas.width, canvas.height] : [video.videoWidth, video.videoHeight];
    if (!w) return void setTimeout(sendThumb, 500);
    const scale = Math.min(640 / w, 360 / h);
    const context = thumb.getContext("2d");
    context.fillStyle = "#000";
    context.fillRect(0, 0, 640, 360);
    context.drawImage(source, (640 - w * scale) / 2, (360 - h * scale) / 2, w * scale, h * scale);
    ws.send(JSON.stringify({ type: "thumb", data: thumb.toDataURL("image/jpeg", 0.7) }));
  }
  setInterval(sendThumb, 5000);

  // Browsers slow down timers of background tabs, but not inside a worker
  const ticker = new Worker(URL.createObjectURL(new Blob(["setInterval(() => postMessage(0), 33)"])));
  ticker.onmessage = () => { if (live && mode === "synth") copySignal(); };

  const samples = new Uint8Array(256);
  setInterval(() => {
    if (!audio) return;
    audio.analyser.getByteTimeDomainData(samples);
    const peak = samples.reduce((max, v) => Math.max(max, Math.abs(v - 128)), 0);
    $("level").style.width = `${Math.min(100, peak * 1.2)}%`;
  }, 100);

  setInterval(() => {
    if (!live) return;
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    const time = `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
    stats.textContent = `⏱️ ${time}  👁️ ${viewers}  📶 ${((sentBytes - lastBytes) * 8 / 1e6 / 2).toFixed(1)} Mbit/s`;
    lastBytes = sentBytes;
    if (ws?.bufferedAmount > 2000000) showMessage(studio.dataset.msgSlow);
    else if (message.textContent === studio.dataset.msgSlow) showMessage();
  }, 2000);

  window.addEventListener("beforeunload", (event) => { if (live) event.preventDefault(); });
  if (navigator.mediaDevices) listDevices().catch(() => {});
  else showMessage(studio.dataset.msgInsecure);
})();
