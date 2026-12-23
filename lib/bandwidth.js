// Keeps video traffic under MAX_UPLOAD_MBPS, so a busy stream does not choke the whole connection.
const WINDOW = 10; // seconds
// With a delivery network in front, viewers do not load this connection
const LIMIT = process.env.CDN_URL ? 0 : (Number(process.env.MAX_UPLOAD_MBPS) || 0) * 1000; // kbit/s
const sent = new Array(WINDOW).fill(0);
const stamps = new Array(WINDOW).fill(0);
let reservations = []; // new viewers, until their traffic shows up in the measurement

const second = () => Math.floor(Date.now() / 1000);

function count(bytes) {
  const now = second();
  const slot = now % WINDOW;
  if (stamps[slot] !== now) {
    stamps[slot] = now;
    sent[slot] = 0;
  }
  sent[slot] += bytes;
}

function reserve(kbits) {
  if (LIMIT) reservations.push({ kbits, until: Date.now() + WINDOW * 1000 });
}

// Measured video traffic in kbit/s
function traffic() {
  const oldest = second() - WINDOW;
  return Math.round(sent.reduce((sum, bytes, i) => sum + (stamps[i] > oldest ? bytes : 0), 0) * 8 / 1000 / WINDOW);
}

function left() {
  if (!LIMIT) return Infinity;
  reservations = reservations.filter((r) => r.until > Date.now());
  return LIMIT - traffic() - reservations.reduce((sum, r) => sum + r.kbits, 0);
}

// Saved videos are sent as fast as the visitor can take them, so slow those down instead of refusing them
let busyUntil = 0;
function paceDownloads(_req, res, next) {
  const { write, emit } = res;
  let resumeAt = 0;
  res.write = function pacedWrite(chunk, ...rest) {
    const size = chunk?.length || 0;
    const accepted = write.call(this, chunk, ...rest);
    count(size);
    if (!LIMIT) return accepted;
    // Live viewers go first, but downloads always keep a quarter
    const speed = Math.max(LIMIT / 4, left() + traffic() / 2);
    busyUntil = Math.max(busyUntil, Date.now() - 500) + size * 8 / speed;
    const wait = busyUntil - Date.now();
    if (wait <= 0) return accepted;
    resumeAt = busyUntil;
    if (accepted) setTimeout(() => emit.call(res, "drain"), wait);
    return false;
  };
  res.emit = function pacedEmit(event, ...args) {
    const wait = event === "drain" ? resumeAt - Date.now() : 0;
    if (wait <= 0) return emit.call(this, event, ...args);
    setTimeout(() => emit.call(res, event, ...args), wait);
    return true;
  };
  next();
}

module.exports = { LIMIT, count, left, paceDownloads, reserve, traffic };
