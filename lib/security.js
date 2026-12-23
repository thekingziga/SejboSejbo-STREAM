const crypto = require("crypto");

const COOKIE_NAME = "sejbolive_admin";
const SESSION_MS = 7 * 24 * 3600 * 1000;

// Values shipped in .env.example or older versions are public, so they never count as secrets
const PUBLIC_VALUES = new Set(["", "change-this-password", "change-this-to-a-long-random-string", "sejbosejbo"]);

function secretFromEnv(name) {
  const value = String(process.env[name] || "");
  return PUBLIC_VALUES.has(value) ? "" : value;
}

let adminPassword = secretFromEnv("ADMIN_PASSWORD");
if (!adminPassword) {
  adminPassword = crypto.randomBytes(9).toString("base64url");
  console.warn(`[security] ADMIN_PASSWORD is not set (or is still the example value). Password until restart: ${adminPassword}`);
}

// Mixing in the password means changing it logs everyone out
const sessionKey = crypto
  .createHmac("sha256", secretFromEnv("SESSION_SECRET") || crypto.randomBytes(32))
  .update(adminPassword)
  .digest();

function safeEqual(a, b) {
  const hash = (v) => crypto.createHash("sha256").update(String(v)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

function sign(expires) {
  return crypto.createHmac("sha256", sessionKey).update(`admin.${expires}`).digest("base64url");
}

function checkPassword(value) {
  return safeEqual(value, adminPassword);
}

function setSessionCookie(req, res) {
  const expires = Date.now() + SESSION_MS;
  res.cookie(COOKIE_NAME, `${expires}.${sign(expires)}`, {
    httpOnly: true, sameSite: "lax", secure: req.secure, path: "/", maxAge: SESSION_MS
  });
}

function clearSessionCookie(req, res) {
  res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: "lax", secure: req.secure, path: "/" });
}

// Works for Express requests and raw WebSocket upgrade requests
function isAdmin(req) {
  const match = String(req.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=(\\d+)\\.([\\w-]+)`));
  if (!match || Number(match[1]) < Date.now()) return false;
  return safeEqual(match[2], sign(match[1]));
}

// Requests without Origin (native apps, curl) are fine: only browsers attach cookies on another site's behalf
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).host;
    if (host === req.headers.host) return true;
    return Boolean(process.env.SITE_URL) && host === new URL(process.env.SITE_URL).host;
  } catch {
    return false;
  }
}

// Same walk as Express req.ip, usable for WebSocket upgrade requests too
function clientIp(req, trust) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  const chain = [req.socket.remoteAddress || "", ...forwarded.reverse()];
  const index = chain.findIndex((addr, i) => !trust(addr, i));
  return index === -1 ? chain[chain.length - 1] : chain[index];
}

// --- In-memory rate limiting (fixed window) ---------------------------------
const hits = new Map(); // key -> { count, resetAt }

function allow(key, max, windowMs) {
  const now = Date.now();
  let entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    hits.set(key, entry);
  }
  entry.count += 1;
  return entry.count <= max;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of hits) {
    if (entry.resetAt <= now) hits.delete(key);
  }
}, 60000).unref();

function rateLimit(name, max, windowMs) {
  return (req, res, next) => {
    if (allow(`${name}:${req.ip}`, max, windowMs)) return next();
    res.status(429).json({ error: "Too many requests. Slow down." });
  };
}

module.exports = {
  allow, checkPassword, clearSessionCookie, clientIp, isAdmin, isSameOrigin, rateLimit, safeEqual, setSessionCookie
};
