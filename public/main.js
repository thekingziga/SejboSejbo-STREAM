// ============================================================================
// SEJBOSEJBO.TV — Client Runtime (Theme, Music, Live WebSocket, Synth, Studio)
// ============================================================================

const NICK_KEY = "sejbosejbo_nick";
const COLOR_KEY = "sejbosejbo_color";

function showCaps(caps) {
  if (typeof caps !== "number") return;
  document.querySelectorAll("[data-caps-balance]").forEach((el) => { el.textContent = caps.toLocaleString("en-US"); });
}

async function postJson(url, body = {}) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (res.status === 401) {
    location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
    throw new Error("login");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function toast(text, url = "") {
  const el = document.createElement(url ? "a" : "div");
  el.className = "toast";
  el.textContent = text;
  el.setAttribute("role", "status");
  if (url) el.href = url;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 7000);
}

const reportError = (err) => { if (err.message !== "login") toast(err.message); };

// --- Theme Toggle (identical to sejbosejbo.fyi) -----------------------------
(() => {
  const KEY = "sejbosejbo_theme";
  const toggle = document.querySelector("[data-theme-toggle]");
  const icon = document.querySelector("[data-theme-icon]");
  if (!toggle || !icon) return;

  function isDark() {
    return document.documentElement.getAttribute("data-theme") === "dark";
  }

  function paint() {
    const dark = isDark();
    icon.textContent = dark ? "☀️" : "🌙";
    toggle.setAttribute("aria-pressed", String(dark));
  }

  toggle.addEventListener("click", () => {
    const next = isDark() ? "light" : "dark";
    if (next === "dark") document.documentElement.setAttribute("data-theme", "dark");
    else document.documentElement.removeAttribute("data-theme");
    try { localStorage.setItem(KEY, next); } catch {}
    paint();
  });

  paint();
})();

// --- Theme Music Toggle (theme.m4a / theme.mp3) -----------------------------
(() => {
  const btn = document.querySelector("[data-music-toggle]");
  const icon = document.querySelector("[data-music-icon]");
  const audio = document.querySelector("[data-music-audio]");
  if (!btn || !audio) return;

  btn.hidden = false;
  btn.addEventListener("click", async () => {
    if (audio.paused) {
      try {
        await audio.play();
        btn.setAttribute("aria-pressed", "true");
        if (icon) icon.textContent = "🔊";
      } catch {}
    } else {
      audio.pause();
      btn.setAttribute("aria-pressed", "false");
      if (icon) icon.textContent = "🔈";
    }
  });
})();

// --- WebAudio Chaos SFX Generator -------------------------------------------
let audioCtx = null;
let sfxMuted = false;

function playChaosSfx(kind) {
  if (sfxMuted) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const now = audioCtx.currentTime;

    if (kind === "siren") {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.linearRampToValueAtTime(880, now + 0.25);
      osc.frequency.linearRampToValueAtTime(440, now + 0.5);
      osc.frequency.linearRampToValueAtTime(920, now + 0.75);
      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.85);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.85);
    } else if (kind === "microwave") {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(2050, now);
      gain.gain.setValueAtTime(0.15, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.45);
    } else if (kind === "brain") {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "square";
      osc.frequency.setValueAtTime(320, now);
      osc.frequency.setValueAtTime(160, now + 0.12);
      osc.frequency.setValueAtTime(90, now + 0.24);
      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.45);
    } else if (kind === "cap") {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(528, now);
      osc.frequency.exponentialRampToValueAtTime(264, now + 0.7);
      gain.gain.setValueAtTime(0.16, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.75);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.75);
    }
  } catch {}
}

// --- Emote Parser -----------------------------------------------------------
const EMOTE_MAP = {
  ":sejbo:": "🎭 SEJBO",
  ":nebo:": "🚫 NE BO",
  ":cap:": "🧢 CAP",
  ":sweat:": "💦 SWEAT",
  ":brain:": "🧠 BRAIN.EXE",
  ":microwave:": "⚡ MICROWAVE",
  ":cat:": "🐱 MEOW",
  ":fire:": "🔥 100%"
};

function escapeHtmlClient(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderMessageBody(raw) {
  let safe = escapeHtmlClient(raw);
  for (const [code, label] of Object.entries(EMOTE_MAP)) {
    const reg = new RegExp(code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    safe = safe.replace(reg, `<span class="emote-token">${label}</span>`);
  }
  return safe;
}

// --- Procedural 60fps Canvas Stream Synthesizer -----------------------------
const logoImg = new Image();
logoImg.src = "/public/logo.png";

function attachSynthCanvas(canvas) {
  const ctx = canvas.getContext("2d");
  const preset = canvas.dataset.synthPreset || "sejbo_tv";
  const titleText = canvas.dataset.streamTitle || "SEJBOSEJBO LIVE";
  let t = Math.random() * 100;
  let dvdX = 80, dvdY = 60, dvdVx = 2.4, dvdVy = 1.9;
  let lastOverlayMsg = "CERTIFIED SEJBOSEJBO SIGNAL";
  let glitchFrames = 0;

  canvas._triggerGlitch = (msg) => {
    glitchFrames = 45;
    if (msg) lastOverlayMsg = msg;
  };

  const isStudio = canvas.hasAttribute("data-studio-canvas");
  let visible = true;
  if (!isStudio) new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; }).observe(canvas);

  function loop() {
    if (isStudio || (visible && !canvas.hidden)) draw();
    requestAnimationFrame(loop);
  }

  // The studio calls this itself while its tab is in the background
  canvas._draw = draw;

  function draw() {
    const w = canvas.width = isStudio ? 1280 : canvas.clientWidth ? Math.min(960, Math.max(480, canvas.clientWidth)) : 640;
    const h = canvas.height = Math.round(w * 9 / 16);
    t += 0.03;

    // Background
    if (preset === "sweat_rift") {
      ctx.fillStyle = "#08090f";
      ctx.fillRect(0, 0, w, h);
      // Grid radar lines
      ctx.strokeStyle = "rgba(255, 224, 61, 0.16)";
      ctx.lineWidth = 1;
      for (let x = 0; x < w; x += 40) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      }
      for (let y = 0; y < h; y += 40) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      }
      // Rotating Bottle Cap Shrine in center
      ctx.save();
      ctx.translate(w / 2, h / 2 - 10);
      const r = Math.min(w, h) * 0.22;
      // Ridges of the bottle cap
      ctx.rotate(t * 0.45);
      for (let i = 0; i < 21; i++) {
        const ang = (i / 21) * Math.PI * 2;
        ctx.fillStyle = i % 2 === 0 ? "#ffe03d" : "#ff7a2f";
        ctx.beginPath();
        ctx.arc(Math.cos(ang) * r, Math.sin(ang) * r, r * 0.18, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = "#000";
        ctx.stroke();
      }
      ctx.fillStyle = "#ffe03d";
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.92, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = "#000";
      ctx.stroke();

      ctx.rotate(-t * 0.45);
      ctx.fillStyle = "#000";
      ctx.font = `900 ${Math.round(r * 0.28)}px "Comic Sans MS", "Comic Neue", sans-serif`;
      ctx.textAlign = "center";
      ctx.fillText("THE CAP", 0, -4);
      ctx.font = `700 ${Math.round(r * 0.19)}px "Comic Sans MS", "Comic Neue", sans-serif`;
      ctx.fillText("NOT FOR SALE", 0, r * 0.28);
      ctx.restore();

      // Telemetry text
      ctx.fillStyle = "#5fe3f0";
      ctx.font = `900 14px monospace`;
      ctx.fillText(`BLINKS: 0 | TILT: 0.00% | SWEAT: ${(14.2 + Math.sin(t) * 0.05).toFixed(3)} L`, 16, h - 48);
      ctx.fillStyle = "#ff66cc";
      ctx.fillText(`VALUATION: ∞ EUR | LP: ABOVE THE CHART`, 16, h - 26);

    } else if (preset === "microwave_lab") {
      ctx.fillStyle = "#071418";
      ctx.fillRect(0, 0, w, h);

      // Microwave window frame
      const mwW = w * 0.62, mwH = h * 0.58;
      const mwX = (w - mwW) / 2, mwY = (h - mwH) / 2 - 10;
      ctx.fillStyle = "#102830";
      ctx.fillRect(mwX, mwY, mwW, mwH);
      ctx.lineWidth = 5;
      ctx.strokeStyle = "#5fe3f0";
      ctx.strokeRect(mwX, mwY, mwW, mwH);

      // Rotating ice cubes / salad on turntable
      ctx.save();
      ctx.translate(w / 2, mwY + mwH * 0.62);
      ctx.scale(1, 0.42);
      ctx.beginPath();
      ctx.arc(0, 0, mwW * 0.32, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(95, 227, 240, 0.25)";
      ctx.fill();
      ctx.strokeStyle = "#ffe03d";
      ctx.lineWidth = 4;
      ctx.stroke();

      for (let i = 0; i < 4; i++) {
        const a = t * 1.6 + (i * Math.PI / 2);
        const ix = Math.cos(a) * mwW * 0.16;
        const iy = Math.sin(a) * mwW * 0.16;
        ctx.fillStyle = i % 2 === 0 ? "#77f7ff" : "#c4f24a";
        ctx.fillRect(ix - 18, iy - 18, 36, 36);
        ctx.strokeStyle = "#000";
        ctx.strokeRect(ix - 18, iy - 18, 36, 36);
      }
      ctx.restore();

      // Plasma arcs
      ctx.strokeStyle = "#ff66cc";
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (let x = mwX + 12; x < mwX + mwW - 12; x += 8) {
        const y = mwY + mwH * 0.35 + Math.sin(x * 0.08 + t * 5) * 18;
        if (x === mwX + 12) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      ctx.fillStyle = "#ffe03d";
      ctx.font = `900 15px "Comic Sans MS", "Comic Neue", sans-serif`;
      ctx.fillText(`⚡ CORE TEMP: ${(420 + Math.sin(t * 3) * 19).toFixed(1)}°C | ICE STATUS: CONFUSED`, 16, h - 26);

    } else if (preset === "klet_radio") {
      ctx.fillStyle = "#150b1e";
      ctx.fillRect(0, 0, w, h);

      // 28-bar brutalist spectrum visualizer
      const bars = 24;
      const barW = (w - 80) / bars;
      const colors = ["#ffe03d", "#ff66cc", "#5fe3f0", "#c4f24a", "#ff7a2f"];
      for (let i = 0; i < bars; i++) {
        const amp = Math.abs(Math.sin(t * 2.2 + i * 0.45) * Math.cos(t * 1.3 - i * 0.2));
        const bh = Math.max(14, amp * (h * 0.55));
        const bx = 40 + i * barW;
        const by = h - 55 - bh;
        ctx.fillStyle = colors[i % colors.length];
        ctx.fillRect(bx, by, barW - 5, bh);
        ctx.strokeStyle = "#000";
        ctx.lineWidth = 2.5;
        ctx.strokeRect(bx, by, barW - 5, bh);
      }

      ctx.fillStyle = "#c4f24a";
      ctx.font = `900 18px "Comic Sans MS", "Comic Neue", sans-serif`;
      ctx.fillText("🎵 NOW PLAYING: SEJBOSEJBO.FYI OFFICIAL ANTHEM (BASS BOOSTED)", 20, 42);

    } else {
      // Default flagship: sejbo_tv (Bouncing Cat Logo + Sejbometer Oscilloscope)
      ctx.fillStyle = "#101018";
      ctx.fillRect(0, 0, w, h);

      // Diagonal Neo-Brutalist background stripes
      ctx.fillStyle = "rgba(255, 102, 204, 0.08)";
      for (let i = -h; i < w; i += 48) {
        ctx.beginPath();
        ctx.moveTo(i, 0);
        ctx.lineTo(i + 24, 0);
        ctx.lineTo(i + 24 + h, h);
        ctx.lineTo(i + h, h);
        ctx.closePath();
        ctx.fill();
      }

      // Bouncing DVD Cat Logo box
      const boxS = Math.min(w, h) * 0.25;
      dvdX += dvdVx;
      dvdY += dvdVy;
      if (dvdX <= 12 || dvdX + boxS >= w - 12) dvdVx *= -1;
      if (dvdY <= 42 || dvdY + boxS >= h - 56) dvdVy *= -1;
      dvdX = Math.max(12, Math.min(w - boxS - 12, dvdX));
      dvdY = Math.max(42, Math.min(h - boxS - 56, dvdY));

      ctx.fillStyle = "#ffe03d";
      ctx.fillRect(dvdX + 5, dvdY + 5, boxS, boxS);
      ctx.fillStyle = "#ff66cc";
      ctx.fillRect(dvdX, dvdY, boxS, boxS);
      ctx.lineWidth = 4;
      ctx.strokeStyle = "#000";
      ctx.strokeRect(dvdX, dvdY, boxS, boxS);

      if (logoImg.complete && logoImg.naturalWidth > 0) {
        ctx.drawImage(logoImg, dvdX + 8, dvdY + 8, boxS - 16, boxS - 16);
      } else {
        ctx.fillStyle = "#000";
        ctx.font = "900 18px sans-serif";
        ctx.fillText("SEJBO", dvdX + 12, dvdY + boxS / 2);
      }

      // Live Waveform
      ctx.strokeStyle = "#5fe3f0";
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (let x = 20; x < w - 20; x += 6) {
        const y = h * 0.5 + Math.sin(x * 0.03 + t * 3) * 26 * Math.cos(t + x * 0.01);
        if (x === 20) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    // Glitch / Alert flash
    if (glitchFrames > 0) {
      glitchFrames--;
      ctx.fillStyle = glitchFrames % 4 < 2 ? "rgba(255, 224, 61, 0.28)" : "rgba(255, 102, 204, 0.28)";
      ctx.fillRect(0, 0, w, h);
    }

    // Brutalist Lower-Third Ticker Bar on Stream
    const barH = 34;
    ctx.fillStyle = "#ffe03d";
    ctx.fillRect(0, h - barH, w, barH);
    ctx.strokeStyle = "#000";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, h - barH);
    ctx.lineTo(w, h - barH);
    ctx.stroke();

    ctx.fillStyle = "#000";
    ctx.font = `900 ${Math.max(12, Math.round(w * 0.021))}px "Comic Sans MS", "Comic Neue", sans-serif`;
    ctx.textAlign = "left";
    ctx.fillText(`⚡ ${lastOverlayMsg} — ${titleText}`.slice(0, 78), 12, h - 11);
  }

  requestAnimationFrame(loop);
}

document.querySelectorAll("[data-synth-canvas]").forEach(attachSynthCanvas);

// --- Live pages: player, chat, meter, alerts --------------------------------
(() => {
  const players = [...document.querySelectorAll("[data-live-player]")];
  const chat = document.querySelector("[data-chat]");
  const isStreamPage = Boolean(document.querySelector(".stream-workspace"));

  if (!isStreamPage) {
    for (const root of players) new LivePlayer(root, new LiveSocket(root.dataset.channelSlug, { watch: true, media: canPlayStudio }));
  }
  if (!chat) return;

  const slug = chat.dataset.channelSlug;
  const socket = new LiveSocket(slug, { watch: isStreamPage, media: isStreamPage && canPlayStudio });
  const player = isStreamPage ? new LivePlayer(players[0], socket) : null;
  const page = document;
  const $ = (name) => page.querySelector(`[data-${name}]`);

  // --- Chat ---
  const list = $("chat-messages");
  const form = $("chat-form");
  const input = $("chat-input");
  const nick = $("chat-nick");
  const canModerate = chat.hasAttribute("data-moderator");

  const PALETTE = ["#ff66cc", "#5fe3f0", "#ffe03d", "#c4f24a", "#ff7a2f"];
  let color = localStorage.getItem(COLOR_KEY);
  if (!color) {
    color = PALETTE[Math.floor(Math.random() * PALETTE.length)];
    localStorage.setItem(COLOR_KEY, color);
  }
  if (nick) {
    nick.value = localStorage.getItem(NICK_KEY) || `Sejbo_${Math.floor(100 + Math.random() * 899)}`;
    nick.addEventListener("change", () => localStorage.setItem(NICK_KEY, nick.value.trim()));
  }

  function addModTools(row) {
    if (!canModerate || !row.dataset.messageId) return;
    const tools = document.createElement("span");
    tools.className = "mod-tools";
    for (const [icon, label, payload] of [
      ["✕", chat.dataset.labelDelete, { type: "mod_delete" }],
      ["🔇", chat.dataset.labelTimeout, { type: "mod_ban", minutes: 10 }],
      ["⛔", chat.dataset.labelBan, { type: "mod_ban", minutes: 60 * 24 * 3650 }]
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = icon;
      button.title = label;
      button.setAttribute("aria-label", label);
      button.addEventListener("click", () => socket.send({ ...payload, id: Number(row.dataset.messageId) }));
      tools.appendChild(button);
    }
    row.appendChild(tools);
  }

  function appendMessage(m) {
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const row = document.createElement("div");
    row.className = `chat-msg${m.is_alert ? " alert-msg" : ""}`;
    if (m.id) row.dataset.messageId = m.id;
    const badge = m.badge ? `<span class="chat-badge ${escapeHtmlClient(m.badge)}">${escapeHtmlClient(m.badge)}</span> ` : "";
    row.innerHTML = `${badge}<span class="chat-author" style="color:${escapeHtmlClient(m.color)}">${escapeHtmlClient(m.author)}:</span> <span>${renderMessageBody(m.body)}</span>`;
    addModTools(row);
    list.appendChild(row);
    while (list.children.length > 150) list.firstElementChild.remove();
    if (atBottom) list.scrollTop = list.scrollHeight; // do not pull away someone reading back
  }

  list.querySelectorAll("[data-raw-body]").forEach((el) => { el.innerHTML = renderMessageBody(el.dataset.rawBody); });
  list.querySelectorAll("[data-message-id]").forEach(addModTools);
  list.scrollTop = list.scrollHeight;

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (!body) return;
    if (nick) localStorage.setItem(NICK_KEY, nick.value.trim());
    if (socket.send({ type: "chat", author: nick?.value, color, body })) input.value = "";
  });

  page.querySelectorAll("[data-insert-emote]").forEach((button) => button.addEventListener("click", () => {
    input.value = `${input.value} ${button.dataset.insertEmote} `.trimStart();
    input.focus();
  }));

  const drawers = { emotes: $("emotes-drawer"), rewards: $("rewards-drawer") };
  for (const name of Object.keys(drawers)) {
    $(`toggle-${name}`).addEventListener("click", () => {
      for (const [key, drawer] of Object.entries(drawers)) drawer.hidden = key !== name || !drawer.hidden;
    });
  }
  page.querySelectorAll("[data-redeem-reward]").forEach((button) => {
    button.addEventListener("click", () => socket.send({ type: "redeem", reward: button.dataset.redeemReward }));
  });

  // --- Poll ---
  const pollBox = $("poll");
  function showPoll(poll) {
    pollBox.hidden = !poll;
    if (!poll) return;
    pollBox.dataset.pollId = poll.id;
    $("poll-question").textContent = poll.question;
    for (const o of ["a", "b"]) {
      $(`poll-option-${o}`).textContent = poll[`option_${o}`];
      $(`poll-votes-${o}`).textContent = poll[`votes_${o}`];
    }
  }
  page.querySelectorAll("[data-poll-vote]").forEach((button) => button.addEventListener("click", () => {
    postJson(`/api/v1/polls/${pollBox.dataset.pollId}/vote`, { option: button.dataset.pollVote })
      .then((data) => showPoll(data.poll)).catch(reportError);
  }));

  // --- Meter, alerts, reactions ---
  const alertBox = $("alert-overlay");
  const emojiLayer = $("emoji-layer");
  let lastMeter = null;

  function floatEmoji(emoji, x) {
    if (!emojiLayer) return;
    const span = document.createElement("span");
    span.className = "floating-emoji";
    span.textContent = emoji;
    span.style.left = `${x}%`;
    emojiLayer.appendChild(span);
    setTimeout(() => span.remove(), 2300);
  }

  function showAlert(text, reward) {
    if (!alertBox) return;
    playChaosSfx(reward);
    player?.canvas._triggerGlitch?.(text);
    document.body.classList.remove("screen-shake");
    void document.body.offsetWidth;
    document.body.classList.add("screen-shake");
    alertBox.textContent = text;
    alertBox.hidden = false;
    clearTimeout(alertBox._timer);
    alertBox._timer = setTimeout(() => { alertBox.hidden = true; }, 4200);
    if (reward === "confetti" || reward === "siren") {
      const icons = ["🎭", "🧢", "⚡", "🔥", "💦", "🧠"];
      for (let i = 0; i < 16; i += 1) setTimeout(() => floatEmoji(icons[i % icons.length], 10 + Math.random() * 80), i * 90);
    }
  }

  function showMeter({ sejbometer, sejboUp, sejboDown }) {
    const fill = $("meter-fill");
    if (!fill) return;
    fill.style.width = `${sejbometer}%`;
    fill.classList.toggle("maxed", sejbometer >= 95);
    $("meter-label").textContent = sejbometer >= 95 ? `${sejbometer}% — MAXIMUM SEJBOSEJBO!!` : `${sejbometer}% SEJBOSEJBO`;
    $("sejbo-up").textContent = sejboUp;
    $("sejbo-down").textContent = sejboDown;
    // Only when the line is crossed, not on every vote above it
    if (lastMeter !== null && lastMeter < 95 && sejbometer >= 95) showAlert("🚨 MAXIMUM SEJBOSEJBO ACHIEVED! 🚨", "siren");
    lastMeter = sejbometer;
  }

  page.querySelectorAll("[data-sejbo-vote]").forEach((button) => button.addEventListener("click", () => {
    postJson(`/api/v1/channels/${slug}/vote`, { direction: button.dataset.sejboVote }).then(showMeter).catch(reportError);
  }));
  page.querySelectorAll("[data-send-reaction]").forEach((button) => {
    button.addEventListener("click", () => socket.send({ type: "reaction", emoji: button.dataset.sendReaction }));
  });

  socket.on((msg) => {
    if (msg.type === "init") {
      showMeter(msg);
      showPoll(msg.poll);
    }
    if (msg.type === "init" || msg.type === "viewers") {
      page.querySelectorAll("[data-main-viewers]").forEach((el) => { el.textContent = msg.viewers; });
    } else if (msg.type === "chat") {
      appendMessage(msg.message);
      player?.canvas._triggerGlitch?.(`${msg.message.author}: ${msg.message.body}`);
    } else if (msg.type === "chat_delete") {
      for (const id of msg.ids) list.querySelector(`[data-message-id="${id}"]`)?.remove();
    } else if (msg.type === "chat_clear") {
      list.textContent = "";
    } else if (msg.type === "system") {
      appendMessage({ author: "SYSTEM", color: "#ff7a2f", body: msg.text });
    } else if (msg.type === "meter") {
      showMeter(msg);
    } else if (msg.type === "poll") {
      showPoll(msg.poll);
    } else if (msg.type === "reaction") {
      floatEmoji(msg.emoji, msg.x);
    } else if (msg.type === "alert") {
      appendMessage(msg.message);
      showAlert(msg.text, msg.reward);
    } else if (msg.type === "caps") {
      showCaps(msg.caps);
    } else if (msg.type === "channel_update") {
      const title = $("channel-title");
      if (title) title.textContent = msg.title;
      $("pinned-text").textContent = msg.pinned;
      $("pinned-banner").hidden = !msg.pinned;
    } else if (msg.type === "raid" && player) {
      startRaid(msg);
    } else if (msg.type === "notify") {
      const bell = document.querySelector(".bell");
      if (bell && !bell.querySelector("span")) bell.append(Object.assign(document.createElement("span"), { textContent: "!" }));
      toast(msg.text, msg.url);
    }
  });

  // The streamer sends everyone to another channel. A click on the message keeps the viewer here.
  function startRaid({ name, url }) {
    let seconds = 10;
    const box = document.createElement("button");
    box.type = "button";
    box.className = "toast raid-toast";
    const paint = () => { box.textContent = `🚀 RAID → ${name} (${seconds}) ✕`; };
    const timer = setInterval(() => {
      seconds -= 1;
      paint();
      if (seconds <= 0) location.assign(url);
    }, 1000);
    box.addEventListener("click", () => {
      clearInterval(timer);
      box.remove();
    });
    paint();
    document.body.appendChild(box);
  }

  if (!player) return;

  // --- Player buttons ---
  const clipButton = $("clip-stream-btn");
  const goLive = $("go-live");
  player.onLiveChange = (live) => { clipButton.disabled = !live; };
  goLive.addEventListener("click", () => {
    player.jumpToLive();
    player.video.play().catch(() => {});
  });
  setInterval(() => { goLive.hidden = player.delay() < 15; }, 1000);

  const sfx = $("sfx-mute-btn");
  sfx.addEventListener("click", () => {
    sfxMuted = !sfxMuted;
    sfx.textContent = sfxMuted ? sfx.dataset.off : sfx.dataset.on;
  });

  const toggleTheater = () => document.body.classList.toggle("theater-mode");
  const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : player.root.requestFullscreen?.());
  $("theater-btn").addEventListener("click", toggleTheater);
  $("fullscreen-btn").addEventListener("click", toggleFullscreen);
  document.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
    if (event.key.toLowerCase() === "t") toggleTheater();
    if (event.key.toLowerCase() === "f") toggleFullscreen();
  });

  clipButton.addEventListener("click", async () => {
    if (!document.body.dataset.user) return location.assign(`/login?next=${encodeURIComponent(location.pathname)}`);
    // Save first, ask later: the moment would be gone by the time a name is typed
    clipButton.disabled = true;
    try {
      const { id, url } = await postJson(`/api/v1/channels/${slug}/clip`);
      const title = prompt(clipButton.dataset.title, $("channel-title").textContent);
      if (title?.trim()) {
        await fetch(`/watch/${id}/edit`, { method: "POST", body: new URLSearchParams({ title: title.trim() }) });
      }
      toast(`✂️ ${title?.trim() || "OK"}`, url);
    } catch (err) {
      reportError(err);
    }
    clipButton.disabled = !player.live;
  });
})();

// --- Watch page: qualities, resume, chat replay, next video --------------------
(() => {
  const video = document.querySelector("[data-watch-video]");
  if (!video) return;
  const sources = [...video.querySelectorAll("source")];
  const menu = document.querySelector("[data-watch-quality]");
  const saved = savedQuality();

  function play(source, at) {
    video.src = source.src;
    video.addEventListener("loadedmetadata", () => { if (at) video.currentTime = at; }, { once: true });
    video.play().catch(() => {});
  }

  const playable = sources.filter((s) => video.canPlayType(s.type));
  if (menu) {
    for (const s of [...playable].sort((a, b) => parseInt(b.dataset.label, 10) - parseInt(a.dataset.label, 10))) menu.add(new Option(s.dataset.label, s.src));
    menu.addEventListener("change", () => {
      const source = playable.find((s) => s.src === menu.value);
      saveQuality(String(parseInt(source.dataset.label, 10) || "auto"));
      play(source, video.currentTime);
    });
  }
  const start = playable.find((s) => String(parseInt(s.dataset.label, 10)) === saved) || playable[0];
  if (start && start !== playable[0]) play(start, Number(video.dataset.start));
  else if (Number(video.dataset.start)) {
    const seek = () => { video.currentTime = Number(video.dataset.start); };
    if (video.readyState) seek();
    else video.addEventListener("loadedmetadata", seek, { once: true });
  }
  if (menu && start) menu.value = start.src;

  if (document.body.dataset.user) {
    const save = () => {
      if (video.currentTime < 3) return;
      const body = JSON.stringify({ position: Math.floor(video.currentTime) });
      fetch(`/api/v1/videos/${video.dataset.videoId}/progress`, { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
    };
    setInterval(() => { if (!video.paused) save(); }, 15000);
    video.addEventListener("pause", save);
    window.addEventListener("pagehide", save);
  }

  const auto = document.querySelector("[data-autoplay-next]");
  const next = document.querySelector(".up-next .card");
  try { auto.checked = localStorage.getItem("sejbosejbo_autoplay") !== "off"; } catch {}
  auto.addEventListener("change", () => { try { localStorage.setItem("sejbosejbo_autoplay", auto.checked ? "on" : "off"); } catch {} });
  video.addEventListener("ended", () => { if (auto.checked && next) location.assign(next.href); });

  const replay = document.querySelector("[data-chat-replay]");
  if (!replay) return;
  fetch(replay.dataset.chatReplay).then((r) => r.json()).then(({ messages }) => {
    let shown = 0;
    const update = () => {
      const count = messages.findIndex((m) => m.at_sec > video.currentTime);
      const target = count < 0 ? messages.length : count;
      if (target < shown) {
        replay.replaceChildren();
        shown = 0;
      }
      if (target === shown) return;
      for (const m of messages.slice(Math.max(shown, target - 150), target)) {
        const row = document.createElement("div");
        row.className = "chat-msg";
        row.innerHTML = `<span class="chat-badge ${escapeHtmlClient(m.badge)}">${escapeHtmlClient(m.badge)}</span> <span class="chat-author" style="color:${escapeHtmlClient(m.color)}">${escapeHtmlClient(m.author)}:</span> <span>${renderMessageBody(m.body)}</span>`;
        replay.appendChild(row);
      }
      while (replay.children.length > 150) replay.firstElementChild.remove();
      shown = target;
      replay.scrollTop = replay.scrollHeight;
    };
    video.addEventListener("timeupdate", update);
    video.addEventListener("seeked", update);
    update();
  }).catch(() => {});
})();

// --- Dates in the visitor's own time zone ------------------------------------
document.querySelectorAll("time[data-local-time]").forEach((el) => {
  el.textContent = new Date(el.dateTime).toLocaleString(document.documentElement.lang || undefined, { dateStyle: "medium", timeStyle: "short" });
});
document.querySelectorAll("[data-utc-input]").forEach((input) => input.addEventListener("change", () => {
  const date = new Date(input.value);
  input.form.elements[input.dataset.utcInput].value = Number.isNaN(date.getTime()) ? "" : date.toISOString();
}));

// --- Buttons used on several pages ------------------------------------------
document.querySelectorAll("[data-follow]").forEach((button) => button.addEventListener("click", async () => {
  try {
    const follow = button.getAttribute("aria-pressed") !== "true";
    const data = await postJson(`/api/v1/channels/${button.dataset.follow}/follow`, { follow });
    button.setAttribute("aria-pressed", String(data.following));
    button.classList.toggle("btn-lime", data.following);
    button.classList.toggle("btn-pink", !data.following);
    button.querySelector("[data-follow-label]").textContent = data.following ? button.dataset.labelOn : button.dataset.labelOff;
    button.querySelector("[data-follow-count]").textContent = data.followers;
  } catch (err) {
    reportError(err);
  }
}));

document.querySelectorAll("[data-share]").forEach((button) => button.addEventListener("click", async () => {
  const url = location.origin + location.pathname;
  // Copying needs HTTPS, so offer the link as text otherwise
  if (!navigator.clipboard) return void prompt("Link:", url);
  await navigator.clipboard.writeText(url);
  const label = button.textContent;
  button.textContent = button.dataset.done;
  setTimeout(() => { button.textContent = label; }, 2000);
}));

document.querySelectorAll("[data-clip-vote-widget]").forEach((widget) => {
  let current = 0;
  widget.querySelectorAll("[data-vote]").forEach((button) => button.addEventListener("click", async () => {
    const vote = Number(button.dataset.vote);
    try {
      const data = await postJson(`/api/v1/clips/${widget.dataset.clipId}/vote`, { value: current === vote ? 0 : vote });
      current = data.value;
      widget.querySelector("[data-vote-up]").textContent = data.upvotes;
      widget.querySelector("[data-vote-down]").textContent = data.downvotes;
      widget.querySelectorAll("[data-vote]").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.vote) === current)));
    } catch (err) {
      reportError(err);
    }
  }));
});

document.querySelectorAll("form[data-confirm]").forEach((form) => form.addEventListener("submit", (event) => {
  if (!confirm(form.dataset.confirm)) event.preventDefault();
}));

document.querySelectorAll("select[data-auto-submit]").forEach((select) => {
  select.addEventListener("change", () => select.form.submit());
});

document.querySelectorAll("img[data-live-thumb]").forEach((img) => {
  img.addEventListener("error", () => { img.hidden = true; });
  img.addEventListener("load", () => { img.hidden = false; });
  setInterval(() => { if (!document.hidden) img.src = `${img.src.split("?")[0]}?t=${Date.now()}`; }, 10000);
});

document.querySelector("[data-bow-cap-btn]")?.addEventListener("click", async (event) => {
  event.target.disabled = true;
  try {
    const data = await postJson("/api/v1/cap/worship");
    document.querySelector("[data-bow-cap-count]").textContent = data.count.toLocaleString("en-US");
    playChaosSfx("cap");
    showCaps(data.caps);
  } catch (err) {
    reportError(err);
  }
  event.target.disabled = false;
});
