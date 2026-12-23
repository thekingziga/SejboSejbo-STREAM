// Starts the real server on a temporary database and uses it like visitors, streamers and attackers do.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { setTimeout: sleep } = require("timers/promises");
const WebSocket = require("ws");

const PORT = 3977;
const BASE = `http://localhost:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sejbo-test-"));
let server;
let relay;
let relayLive = false;
let nextIp = 1;
const freshIp = () => `8.8.${nextIp >> 8}.${nextIp++ & 255}`;

function request(url, { cookie, ip = freshIp(), form, json, headers = {}, ...options } = {}) {
  const h = { "X-Forwarded-For": ip, ...headers };
  if (cookie) h.cookie = cookie;
  if (form) Object.assign(options, { method: "POST", body: new URLSearchParams(form) });
  if (json) {
    h["Content-Type"] = "application/json";
    Object.assign(options, { method: "POST", body: JSON.stringify(json) });
  }
  return fetch(BASE + url, { redirect: "manual", ...options, headers: h });
}
const cookieOf = (res) => res.headers.get("set-cookie")?.match(/sejbolive_session=[^;]+/)?.[0];
const login = async (username, password) => cookieOf(await request("/login", { form: { username, password } }));
const register = async (username) => cookieOf(await request("/register", { form: { username, password: "long enough" } }));

async function socket(query, { cookie, origin, ip = freshIp() } = {}) {
  const headers = { "X-Forwarded-For": ip };
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  const ws = new WebSocket(`ws://localhost:${PORT}/ws?${query}`, { headers });
  ws.messages = [];
  ws.binary = 0;
  ws.on("message", (data, isBinary) => { if (isBinary) ws.binary += data.length; else ws.messages.push(JSON.parse(data)); });
  ws.on("close", (code) => { ws.code = code; });
  ws.on("error", () => {});
  await new Promise((resolve) => ws.on("open", resolve));
  await sleep(80);
  ws.json = (value) => ws.send(JSON.stringify(value));
  ws.find = (type) => ws.messages.filter((m) => m.type === type);
  return ws;
}

let admin;
test.before(async () => {
  relay = http.createServer((req, res) => {
    if (req.url.startsWith("/v3/paths/list")) return res.end(JSON.stringify({ items: relayLive ? [{ name: "live/klet_fm", ready: true, readyTime: new Date().toISOString() }] : [] }));
    if (req.url.startsWith("/live/klet_fm/index.m3u8")) return res.end(`#EXTM3U ${req.headers.cookie ? "LEAKED COOKIE" : "ok"} ${req.url}`);
    res.statusCode = 404;
    res.end();
  }).listen(3978);
  server = spawn(process.execPath, ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env, PORT, DATA_DIR: path.join(dir, "data"), UPLOAD_DIR: path.join(dir, "uploads"), ADMIN_PASSWORD: "owner-password",
      DEMO_CONTENT: "true", SITE_URL: "https://tv.example.com", RELAY_API_URL: "http://localhost:3978", RELAY_HLS_URL: "http://localhost:3978"
    },
    stdio: ["ignore", "ignore", "inherit"]
  });
  for (let i = 0; i < 50; i += 1) {
    if (await fetch(`${BASE}/health`).then((r) => r.ok, () => false)) break;
    await sleep(100);
  }
  admin = await login("admin", "owner-password");
});
test.after(() => {
  server.kill();
  relay.close();
});

test("every page opens", async () => {
  for (const url of ["/", "/live/the_sweat", "/browse", "/videos", "/videos?kind=clip&sort=top&page=2", "/clips", "/watch/1", "/clip/1", "/multistream",
    "/sweat", "/login", "/register", "/search?q=cap%25", "/search", "/chat/klet_fm", "/robots.txt", "/sitemap.xml", "/health", "/api/v1/status", "/api/v1/videos", "/?lang=sl"]) {
    assert.equal((await request(url)).status, 200, url);
  }
  for (const url of ["/studio", "/studio?channel=the_sweat", "/admin", "/account", "/following", "/notifications", "/history", "/playlists", "/browse?category=x"]) {
    assert.equal((await request(url, { cookie: admin })).status, 200, url);
  }
  for (const url of ["/nope", "/live/nope", "/watch/999", "/thumb/klet_fm.jpg", "/hls/klet_fm/..%2fsecret.m3u8"]) {
    assert.equal((await request(url)).status, 404, url);
  }
});

test("private areas need the right account", async () => {
  const user = await register("visitor_one");
  for (const url of ["/admin", "/Admin/", "/studio", "/account", "/following"]) assert.equal((await request(url)).status, 302, url);
  assert.equal((await request("/admin", { cookie: user })).status, 403);
  assert.equal((await request("/admin/user", { cookie: user, form: { id: 1, action: "ban" } })).status, 403);
  assert.equal((await request("/studio/update", { cookie: user, form: { slug: "klet_fm", title: "hacked" } })).status, 403);
  assert.equal((await request("/studio/action", { cookie: user, form: { slug: "klet_fm", action: "delete_channel" } })).status, 403);
  assert.equal((await request("/browse/create", { cookie: user, form: { slug: "mine", name: "m", title: "t" } })).status, 403);
  assert.equal((await request("/watch/1/delete", { cookie: user, form: {} })).status, 403);
  assert.equal((await request("/watch/1/edit", { form: { title: "x" } })).status, 401);
  assert.equal((await request("/watch/1")).status, 200);
});

test("login resists guessing, forging and other websites", async () => {
  assert.equal((await request("/login", { form: { username: "admin", password: "sejbosejbo" } })).status, 401);
  assert.equal((await request("/login", { form: { username: "nobody", password: "x" } })).status, 401);
  assert.equal((await request("/admin", { cookie: `sejbolive_session=0.${Date.now() + 1e9}.AAAA` })).status, 302);
  assert.equal((await request("/login", { form: { username: "admin", password: "owner-password" }, headers: { origin: "https://evil.example" } })).status, 403);
  for (const next of ["//evil.example", "/\\evil.example", "https://evil.example"]) {
    const res = await request("/login", { form: { username: "admin", password: "owner-password", next } });
    assert.equal(res.headers.get("location"), "/");
  }
  const ip = freshIp();
  let last;
  for (let i = 0; i < 11; i += 1) last = await request("/login", { ip, form: { username: "admin", password: "bad" } });
  assert.equal(last.status, 429);
});

test("accounts: rules, password change, block, delete", async () => {
  assert.equal((await request("/register", { form: { username: "ADMIN", password: "long enough" } })).status, 409);
  assert.equal((await request("/register", { form: { username: "<b>", password: "long enough" } })).status, 400);
  assert.equal((await request("/register", { form: { username: "shorty", password: "1234" } })).status, 400);
  const cookie = await register("changer");
  const changed = await request("/account/password", { cookie, form: { current: "long enough", password: "another one" } });
  assert.equal(changed.status, 303);
  assert.equal((await request("/account", { cookie })).status, 302, "old session ends");
  const fresh = cookieOf(changed);
  assert.equal((await request("/account", { cookie: fresh })).status, 200);
  const id = fresh.match(/=(\d+)/)[1];
  await request("/admin/user", { cookie: admin, form: { id, action: "ban" } });
  assert.equal((await request("/account", { cookie: fresh })).status, 302);
  await request("/admin/user", { cookie: admin, form: { id, action: "unban" } });
  assert.equal((await request("/account/delete", { cookie: fresh, form: { current: "wrong" } })).status, 401);
  assert.equal((await request("/account/delete", { cookie: fresh, form: { current: "another one" } })).status, 303);
  assert.equal(await login("changer", "another one"), undefined);
});

test("stream keys stay secret and are checked for OBS", async () => {
  for (const url of ["/", "/browse", "/api/v1/status", "/api/v1/channels", "/live/sejbosejbo"]) {
    assert.doesNotMatch(await (await request(url)).text(), /sejbo_live_|stream_key/, url);
  }
  const key = (await (await request("/studio?channel=sejbosejbo", { cookie: admin })).text()).match(/sejbosejbo\?(key=sejbo_live_\w+)/)[1];
  const ask = async (json) => (await request("/api/v1/ingest/auth", { json })).status;
  assert.equal(await ask({ action: "publish", path: "live/sejbosejbo", query: key }), 200);
  assert.equal(await ask({ action: "publish", path: "live/klet_fm", query: key }), 401);
  assert.equal(await ask({ action: "publish", path: "live/sejbosejbo", query: "" }), 401);
  assert.equal(await ask({ action: "publish", path: "other", query: key }), 401);
  assert.equal(await ask({ action: "read", path: "live/sejbosejbo" }), 200);
});

test("an OBS stream turns the channel live and plays through the site", async () => {
  const viewer = await socket("channel=klet_fm&watch=1");
  const fan = await register("fan_one");
  await request("/api/v1/channels/klet_fm/follow", { cookie: fan, json: { follow: true } });
  const elsewhere = await socket("channel=sejbosejbo&watch=1", { cookie: fan });
  relayLive = true;
  await sleep(4500);
  assert.equal(viewer.find("live_start")[0].live.url, "/hls/klet_fm/index.m3u8");
  assert.equal(elsewhere.find("notify")[0].url, "/live/klet_fm");
  assert.equal((await (await request("/api/v1/status")).json()).channels[0].slug, "klet_fm");
  assert.match(await (await request("/hls/klet_fm/index.m3u8?a=1", { cookie: admin })).text(), /^#EXTM3U ok .*a=1/);
  assert.equal((await request("/studio/action", { cookie: admin, form: { slug: "klet_fm", action: "delete_channel" } })).status, 409);
  relayLive = false;
  await sleep(4500);
  assert.equal(viewer.find("live_end").length, 1);
  viewer.close();
  elsewhere.close();
});

test("only the channel owner can broadcast", async () => {
  const user = await register("visitor_two");
  assert.equal((await socket("channel=sejbosejbo&role=broadcaster")).code, 1008);
  assert.equal((await socket("channel=sejbosejbo&role=broadcaster", { cookie: user })).code, 1008);
  assert.equal((await socket("channel=sejbosejbo&role=broadcaster", { cookie: admin, origin: "https://evil.example" })).code, 1008);
  assert.equal((await socket("channel=nope")).code, 1008);
  const viewer = await socket("channel=sejbosejbo&watch=1&media=1");
  const stranger = await socket("channel=sejbosejbo", { cookie: user });
  stranger.json({ type: "studio_start" });
  stranger.send(Buffer.from("data"));
  const owner = await socket("channel=sejbosejbo&role=broadcaster", { cookie: admin });
  owner.json({ type: "studio_start", overlay: "HI" });
  await sleep(150);
  assert.equal(viewer.find("live_start").length, 1);
  const second = await socket("channel=sejbosejbo&role=broadcaster", { cookie: admin });
  second.json({ type: "studio_start" });
  await sleep(100);
  assert.equal(second.find("studio_error").length, 1);
  owner.send(Buffer.from("this is not a video at all"));
  await sleep(150);
  assert.equal(owner.find("studio_error").length, 1);
  assert.equal(viewer.find("live_end").length, 1);
  assert.equal(viewer.binary, 0);
  for (const ws of [viewer, stranger, owner, second]) ws.close();
});

test("chat: names, badges, moderation, limits", async () => {
  const name = "chatter_one";
  const user = await register(name);
  const mod = await socket("channel=the_sweat", { cookie: admin });
  const guest = await socket("channel=the_sweat");
  const member = await socket("channel=the_sweat", { cookie: user });
  guest.json({ type: "chat", author: name, badge: "STREAMER", body: "fake" });
  member.json({ type: "chat", author: "someone else", body: "real" });
  mod.json({ type: "chat", body: "boss" });
  await sleep(150);
  const messages = mod.find("chat").map((m) => m.message);
  const by = (body) => messages.find((m) => m.body === body);
  assert.equal(by("fake").badge, "GUEST");
  assert.deepEqual([by("real").author, by("real").badge], [name, "CERTIFIED"]);
  assert.equal(by("boss").badge, "STREAMER");
  assert.ok(messages.every((m) => !("sender" in m)));

  member.json({ type: "mod_delete", id: by("boss").id });
  await sleep(80);
  assert.equal(mod.find("chat_delete").length, 0, "viewers cannot moderate");
  mod.json({ type: "mod_ban", id: by("real").id, minutes: 10 });
  await sleep(80);
  assert.deepEqual(member.find("chat_delete")[0].ids, [by("real").id]);
  member.json({ type: "chat", body: "still here" });
  await sleep(80);
  assert.equal(member.find("system").length, 1);

  for (let i = 0; i < 30; i += 1) guest.json({ type: "chat", body: `spam${i}` });
  await sleep(200);
  assert.equal(mod.find("chat").filter((m) => m.message.body.startsWith("spam")).length, 9);
  await request("/studio/update", { cookie: admin, form: { slug: "the_sweat", title: "Slow", slow_mode_sec: 30 } });
  const slow = await socket("channel=the_sweat");
  slow.json({ type: "chat", body: "one" });
  slow.json({ type: "chat", body: "two" });
  await sleep(100);
  assert.equal(slow.find("chat").length, 1);
  assert.equal(mod.find("channel_update")[0].title, "Slow");
  for (const ws of [mod, guest, member, slow]) ws.close();
});

test("bad messages never stop the server", async () => {
  const ws = await socket("channel=sejbosejbo");
  for (const m of ["null", "1", "{", "[]", '{"type":"chat","body":{"toString":1}}', '{"type":"redeem","reward":"constructor"}']) ws.send(m);
  await sleep(80);
  ws.send("x".repeat(5e6));
  await sleep(200);
  assert.equal(ws.readyState, 3);
  assert.equal((await request("/health")).status, 200);
  const bad = await request("/api/v1/clips/1/vote", { method: "POST", body: "{bad", headers: { "Content-Type": "application/json" } });
  assert.doesNotMatch(await bad.text(), /node_modules/);
});

test("Bottle Caps are kept by the server", async () => {
  const user = await register("cap_fan");
  const guest = await socket("channel=sejbosejbo");
  const rich = await socket("channel=sejbosejbo", { cookie: user });
  guest.json({ type: "redeem", reward: "siren" });
  for (let i = 0; i < 4; i += 1) rich.json({ type: "redeem", reward: "siren" });
  await sleep(200);
  assert.equal(guest.find("system").length, 1);
  assert.deepEqual(rich.find("caps").map((m) => m.caps), [100, 50, 0]);
  assert.equal(rich.find("system").length, 1);
  guest.close();
  rich.close();
});

test("one vote per person", async () => {
  const ip = freshIp();
  const poll = (option, o = {}) => request("/api/v1/polls/1/vote", { json: { option }, ip, ...o });
  assert.equal((await (await poll("a")).json()).poll.votes_a, 65);
  assert.equal((await poll("b")).status, 409);
  const vote = async (value) => {
    const { upvotes, downvotes } = await (await request("/api/v1/clips/1/vote", { json: { value }, ip })).json();
    return [upvotes, downvotes];
  };
  assert.deepEqual(await vote(1), [190, 4]);
  assert.deepEqual(await vote(1), [190, 4]);
  assert.deepEqual(await vote(-1), [189, 5]);
  assert.deepEqual(await vote(0), [189, 4]);
});

test("uploads, comments and deleting", async () => {
  const user = await register("commenter");
  const upload = (name, content, cookie = admin) => {
    const body = new FormData();
    body.set("title", "My video");
    body.set("channel_slug", "klet_fm");
    body.set("video", new Blob([content]), name);
    return request("/videos/upload", { method: "POST", body, cookie });
  };
  const files = () => fs.readdirSync(path.join(dir, "uploads")).filter((f) => f.startsWith("up_")).length;
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(40)]);
  assert.equal((await upload("a.html", "<script>")).status, 400);
  assert.equal((await upload("a.mp4", "<script>")).status, 400);
  assert.equal((await upload("a.mp4", mp4, user)).status, 403);
  assert.equal(files(), 0);
  const url = (await upload("a.MP4", mp4)).headers.get("location");
  assert.equal(files(), 1);
  await request(`${url}/comment`, { cookie: user, form: { body: "<img src=x>" } });
  const page = await (await request(url)).text();
  assert.match(page, /&lt;img src=x&gt;/);
  const file = await request(page.match(/src="(\/uploads\/[^"]+)"/)[1]);
  assert.match(file.headers.get("content-security-policy"), /sandbox/);
  assert.equal((await request(`${url}/delete`, { cookie: admin, form: {} })).status, 303);
  assert.equal(files(), 0);
});

test("creating and deleting a channel", async () => {
  assert.equal((await request("/browse/create", { cookie: admin, form: { slug: "New One!", name: "N", title: "T" } })).headers.get("location"), "/studio?channel=newone");
  assert.equal((await request("/browse/create", { cookie: admin, form: { slug: "newone", name: "N", title: "T" } })).status, 409);
  assert.equal((await request("/live/newone")).status, 200);
  await request("/studio/action", { cookie: admin, form: { slug: "newone", action: "delete_channel" } });
  assert.equal((await request("/live/newone")).status, 404);
});

test("moderators can clean the chat but not run the channel", async () => {
  const helper = await register("mod_helper");
  await request("/studio/moderators", { cookie: admin, form: { slug: "klet_fm", username: "mod_helper" } });
  const mod = await socket("channel=klet_fm", { cookie: helper });
  const guest = await socket("channel=klet_fm");
  const owner = await socket("channel=klet_fm", { cookie: admin });
  guest.json({ type: "chat", author: "Rude", body: "bad words" });
  owner.json({ type: "chat", body: "hello from the owner" });
  mod.json({ type: "chat", body: "mod here" });
  await sleep(200);
  const [bad, own, modMessage] = ["bad words", "hello from the owner", "mod here"].map((body) => mod.find("chat").find((m) => m.message.body === body).message);
  assert.equal(modMessage.badge, "MOD");
  mod.json({ type: "mod_ban", id: own.id });
  mod.json({ type: "mod_ban", id: bad.id });
  mod.json({ type: "studio_start" });
  await sleep(200);
  assert.deepEqual(guest.find("chat_delete").flatMap((m) => m.ids), [bad.id]);
  assert.equal(mod.find("studio_ready").length, 0);
  assert.equal((await request("/studio/moderators", { cookie: helper, form: { slug: "klet_fm", username: "mod_helper" } })).status, 403);
  await request("/studio/moderators", { cookie: admin, form: { slug: "klet_fm", remove: "mod_helper" } });
  guest.json({ type: "chat", author: "Rude", body: "still banned" });
  owner.json({ type: "chat", body: "second" });
  await sleep(200);
  mod.json({ type: "mod_delete", id: mod.find("chat").find((m) => m.message.body === "second").message.id });
  await sleep(150);
  assert.equal(guest.find("chat_delete").length, 1, "a removed moderator has no power");
  for (const ws of [mod, guest, owner]) ws.close();
});

test("playlists, history, notifications, replies and reports", async () => {
  const [one, two] = [await register("list_one"), await register("list_two")];
  assert.equal((await request("/watch/1/save", { cookie: one, form: { name: "<b>mine" } })).status, 303);
  const list = (await (await request("/playlists", { cookie: one })).text()).match(/playlist\/(\d+)/)[1];
  const page = await (await request(`/playlist/${list}`, { cookie: one })).text();
  assert.match(page, /&lt;b&gt;mine/);
  assert.match(page, new RegExp(`/watch/1\\?list=${list}`));
  for (const cookie of [undefined, two]) assert.equal((await request(`/playlist/${list}`, { cookie })).status, 404);
  assert.equal((await request(`/playlist/${list}/edit`, { cookie: two, form: { delete: 1 } })).status, 404);
  assert.equal((await request("/watch/1/save", { cookie: two, form: { playlist: list } })).status, 403);
  await request(`/playlist/${list}/edit`, { cookie: one, form: { name: "shared", is_public: 1 } });
  assert.equal((await request(`/playlist/${list}`)).status, 200);
  assert.equal((await request(`/watch/1?list=${list}`)).status, 200);

  assert.equal((await request("/api/v1/videos/1/progress", { json: { position: 7 } })).status, 401);
  await request("/api/v1/videos/1/progress", { cookie: one, json: { position: 7 } });
  assert.match(await (await request("/history", { cookie: one })).text(), /class="watched-bar"/); // demo clips have no file to resume
  assert.match(await (await request("/history", { cookie: one })).text(), /\/watch\/1"/);
  await request("/history/clear", { cookie: one, form: {} });
  assert.doesNotMatch(await (await request("/history", { cookie: one })).text(), /\/watch\/1"/);

  await request("/watch/1/comment", { cookie: one, form: { body: "first!" } });
  const parent = (await (await request("/watch/1", { cookie: one })).text()).match(/name="parent" value="(\d+)"/)[1];
  await request("/watch/1/comment", { cookie: two, form: { body: "answer", parent } });
  const bell = await (await request("/", { cookie: one })).text();
  assert.match(bell, /class="bell"[^>]*>🔔<span>1</);
  assert.match(await (await request("/notifications", { cookie: one })).text(), /list_two: answer/);
  assert.match(await (await request("/", { cookie: one })).text(), /class="bell"[^>]*>🔔</);

  assert.equal((await request("/report", { cookie: one, form: { url: "https://evil.example", reason: "x" } })).status, 404);
  assert.equal((await request("/report", { cookie: one, form: { url: "/watch/1", reason: "<script>spam" } })).status, 200);
  const adminPage = await (await request("/admin", { cookie: admin })).text();
  assert.match(adminPage, /&lt;script&gt;spam/);
  assert.equal((await request("/admin/report", { cookie: one, form: { id: 1 } })).status, 403);
});

test("the streamer chooses the video qualities", async () => {
  const save = (fields) => request("/studio/update", { method: "POST", cookie: admin, body: new URLSearchParams([["slug", "klet_fm"], ["title", "t"], ...fields]) });
  const ticked = async () => [...(await (await request("/studio?channel=klet_fm", { cookie: admin })).text()).matchAll(/name="(?:quality_auto|qualities)" value="(\d+)" checked/g)].map((m) => m[1]);
  assert.deepEqual(await ticked(), ["1"]);
  await save([["quality_form", 1], ["qualities", 1080], ["qualities", 1440], ["qualities", 9999]]);
  assert.deepEqual(await ticked(), ["1440", "1080"]);
  await save([]);
  assert.deepEqual(await ticked(), ["1440", "1080"], "other forms leave the choice alone");
  await save([["quality_form", 1]]);
  assert.deepEqual(await ticked(), []);
  await save([["quality_form", 1], ["quality_auto", 1], ["qualities", 480]]);
  assert.deepEqual(await ticked(), ["1"]);
});

test("schedule, pictures and raids", async () => {
  await request("/studio/schedule", { cookie: admin, form: { slug: "klet_fm", title: "Big show", starts_at: new Date(Date.now() + 864e5).toISOString() } });
  await request("/studio/schedule", { cookie: admin, form: { slug: "klet_fm", title: "Nonsense", starts_at: "yesterday" } });
  const page = await (await request("/live/klet_fm")).text();
  assert.match(page, /Big show/);
  assert.doesNotMatch(page, /Nonsense/);

  const send = (bytes, cookie) => {
    const body = new FormData();
    body.append("avatar", new Blob([bytes]), "a.png");
    return request("/studio/images?channel=klet_fm", { method: "POST", body, cookie });
  };
  const user = await register("picture_thief");
  assert.equal((await send(Buffer.alloc(40), user)).status, 403);
  assert.equal((await send(Buffer.from("<svg onload=alert(1)>".padEnd(40)), admin)).status, 400);
  assert.equal((await send(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(40)]), admin)).status, 303);
  assert.match(await (await request("/live/klet_fm")).text(), /\/uploads\/img_[0-9a-f]+\.png/);

  assert.equal((await request("/studio/raid", { cookie: admin, form: { slug: "klet_fm", target: "the_sweat" } })).status, 409);
  assert.equal((await request("/studio/raid", { cookie: user, form: { slug: "klet_fm", target: "the_sweat" } })).status, 403);
  for (const url of ["/stream/nope/master.m3u8", "/uploads/.hls/x.ts", "/uploads/.parts/1.webm"]) assert.equal((await request(url)).status, 404, url);
});
