# SEJBOSEJBO.TV (`sejbosejbo-live`) 🎭🔴

> A deliberately chaotic, self-hosted live streaming platform combining the best of **Twitch**, **YouTube Live**, and **Owncast** in pure Neo-Brutalist **Sejbosejbo** style.

[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen.svg)](https://nodejs.org/)
[![Docker Image](https://img.shields.io/badge/docker-thekingziga%2Fsejbosejbo--stream-blue.svg)](https://hub.docker.com/r/thekingziga/sejbosejbo-stream)
[![Database](https://img.shields.io/badge/database-SQLite%20WAL-blue.svg)](https://nodejs.org/api/sqlite.html)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

---

## ✨ Features

- 🎥 **Go live from the browser** with camera, screen share or a test signal, with sound, up to 1080p. Viewers are about one to two seconds behind.
- 📡 **Go live from OBS** over RTMP. The channel switches to live by itself.
- 🎞️ **Streams become videos**: studio streams are saved, seekable, and listed on the channel.
- ✂️ **Real clips**: one click saves the last 30 seconds of a studio stream.
- 👤 **Accounts, following, search, watch pages, comments and votes**, plus a notice when a followed channel goes live.
- 💬 **Live chat** with emotes, polls, pinned message, slow mode, delete, mute and ban.
- 🧢 **Bottle Caps**: signed-in viewers earn them by watching and spend them on stream alerts. The **Sejbometer™** measures the rest.
- 🎛️ **Multi-view** of up to four channels, light and dark mode, English and Slovenian.
- 🔐 One Docker stack with automatic HTTPS, no external database.

---

## 🚀 Put it online

You need a server with [Docker](https://docs.docker.com/engine/install/) and, for a public site, a domain that points to it.

```bash
git clone https://github.com/thekingziga/SejboSejbo-STREAM.git
cd SejboSejbo-STREAM
cp .env.example .env
```

Edit `.env`:

| Setting | What to put there |
|---|---|
| `ADMIN_PASSWORD` | A strong password for the owner account `admin` |
| `SESSION_SECRET` | A long random text, for example from `openssl rand -hex 32` |
| `SITE_URL` | `https://tv.yourdomain.com` |
| `DOMAIN` | `tv.yourdomain.com` (enables automatic HTTPS) |
| `RTMP_PUBLIC_URL` | `rtmp://tv.yourdomain.com:1935/live` |

Open ports **80**, **443** and **1935** (OBS) in your firewall or router, then:

```bash
docker compose --profile https up -d
```

Log in as `admin` and open the studio. Without a domain, leave out `--profile https` and use `http://localhost:3030`.

> **HTTPS matters:** browsers only allow the camera and screen sharing on HTTPS addresses or on `localhost`.
>
> **Already have a reverse proxy?** Point it at port 3030, with WebSocket support on, and leave out the `https` profile.
>
> **Forgot to set a password?** The server never accepts the example value. It prints a random one: `docker compose logs stream`.

### Upload speed

Every viewer receives their own copy of the video. At 720p that is about 2.6 Mbit/s each, so 20 viewers need about 52 Mbit/s of upload. A home connection fits a small audience.

---

## 🎥 Streaming

**From the browser:** open `/studio`, pick a source and press the red button. Use Chrome, Edge or Firefox on a computer.

**From OBS:** in **Settings → Stream** choose *Custom* and copy the server and stream key from `/studio` (the key looks like `<channel>?key=<secret>`). In **Output**, set the keyframe interval to 2 s.

| | Browser studio | OBS |
|---|---|---|
| Delay | 1 to 2 s | around 5 to 10 s |
| Viewers on iPhone | still pictures | video |
| Saved as video, clips | yes | not yet |

### Upgrading from 1.1.0 or older

- Set `ADMIN_PASSWORD`; the user name is `admin`. The old default no longer works.
- Stream keys used to be public. Press **Regenerate Key** in the studio for every channel and update OBS.
- Clear the *External HLS* field of channels that stream with OBS; it is no longer needed.
- Replace your `docker-compose.yml` with the new one.

---

## 🛠️ Development

Needs Node.js 22.9 or newer.

```bash
npm install
npm run dev     # http://localhost:3030, reads .env when present
npm test        # starts its own server with a temporary database
```

Data lives in `data/` (SQLite) and `uploads/`. To back up, stop the server and copy both folders.

---

## ⚙️ Settings

| Variable | Default | Description |
|---|---|---|
| `SITE_URL` | *(empty)* | Public address, for share previews and the sitemap. |
| `SITE_NAME` | `SEJBOSEJBO.TV` | Name in browser tabs. |
| `SITE_TIMEZONE` | `Europe/Ljubljana` | Time zone for dates. |
| `HOST_PORT` / `PORT` | `3030` | Port on the host (Docker) / port of the server (without Docker). |
| `DOMAIN` | *(empty)* | Domain for the `https` profile. |
| `ADMIN_PASSWORD` | *(random, printed in the log)* | Password of the account `admin`. |
| `SESSION_SECRET` | *(random)* | Signs logins. If unset, a restart logs everyone out. |
| `ALLOW_SIGNUPS` | `true` | Visitors can create accounts. |
| `ALLOW_USER_CONTENT` | `false` | Every account can create channels, go live and upload. When off, only admins can. |
| `RECORD_STREAMS` | `true` | Save studio streams as videos. Needs at least 2 GB of free disk. |
| `MAX_RECORDING_MB` | `8192` | Recording stops at this size; the stream goes on. |
| `VOD_KEEP_DAYS` | `0` | Delete recorded streams after this many days, 0 keeps them. |
| `CLIP_UPLOAD_LIMIT_MB` | `250` | Largest upload. |
| `RTMP_PUBLIC_URL` | `rtmp://<host>:1935/live` | OBS server address shown in the studio. |
| `RELAY_API_URL`, `RELAY_HLS_URL` | *(set by Docker Compose)* | Internal addresses of MediaMTX. |
| `DEFAULT_HLS_URL` | *(empty)* | External stream for the main channel of a new database. |
| `DEMO_CONTENT` | `false` | Fill a new database with example chat, polls and clips. |
| `TRUST_PROXY` | private networks | Reverse proxies whose `X-Forwarded-For` is trusted. |
| `DATA_DIR`, `UPLOAD_DIR` | `data`, `uploads` | Where data is stored. |

The API is described in [`docs/api.md`](docs/api.md).

---

## 🤝 Contributing & License

Contributions, bug reports, and pull requests are welcome!

Distributed under the **MIT License**. See [`LICENSE`](LICENSE) for details.
