# SEJBOSEJBO.TV (`sejbosejbo-live`) 🎭🔴

> A deliberately chaotic, self-hosted live streaming platform combining the best of **Twitch**, **YouTube Live**, and **Owncast** in pure Neo-Brutalist **Sejbosejbo** style.

[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.9-brightgreen.svg)](https://nodejs.org/)
[![Docker Image](https://img.shields.io/badge/docker-thekingziga%2Fsejbosejbo--stream-blue.svg)](https://hub.docker.com/r/thekingziga/sejbosejbo-stream)
[![Database](https://img.shields.io/badge/database-SQLite%20WAL-blue.svg)](https://nodejs.org/api/sqlite.html)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

---

## ✨ Features

- 🎥 **Go live from the browser** with camera, screen share or a test signal, with sound, up to 1080p. Viewers are about one to two seconds behind.
- 📡 **Go live from OBS** over RTMP. The channel switches to live by itself.
- 🎬 **Several qualities** with automatic switching, made by NVIDIA, Intel or AMD graphics or by the processor. Viewers can rewind live streams.
- 🎞️ **Streams become videos** with chat replay, and one click clips the last 30 seconds.
- 👤 **Accounts, following, notifications, search, playlists, watch history, comments with replies and votes.**
- 💬 **Live chat** with emotes, polls, pinned message, slow mode, moderators, delete, mute and ban.
- 📈 **For streamers**: raids, schedule, channel pictures, and viewer numbers for each stream.
- 🧢 **Bottle Caps**: signed-in viewers earn them by watching and spend them on stream alerts. The **Sejbometer™** measures the rest.
- 🎛️ **Multi-view** of up to four channels, light and dark mode, English and Slovenian.
- 🔐 Runs with or without Docker, automatic HTTPS, no external database, optional CDN.

---

## 🚀 Install

```bash
git clone https://github.com/thekingziga/SejboSejbo-STREAM.git
cd SejboSejbo-STREAM
```

| Your system | Command |
|---|---|
| Linux with [Docker](https://docs.docker.com/engine/install/) | `./install.sh` |
| Linux without Docker (installs a service) | `./install.sh --native` |
| Windows without Docker | `powershell -ExecutionPolicy Bypass -File install.ps1` |

The installer creates `.env` with random passwords, finds your graphics card and starts the site at `http://localhost:3030`. Log in as `admin` with the password it prints. On Windows, start the site with `start.cmd`.

On Linux without Docker, FFmpeg is installed for you on Debian and Ubuntu; elsewhere install `ffmpeg` first.

### Make it public

Set these in `.env`, then run the installer again:

| Setting | What to put there |
|---|---|
| `SITE_URL` | `https://tv.yourdomain.com` |
| `DOMAIN` | `tv.yourdomain.com` (automatic HTTPS, Docker only) |
| `RTMP_PUBLIC_URL` | `rtmp://tv.yourdomain.com:1935/live` |
| `MAX_UPLOAD_MBPS` | About 80% of your upload speed |

Open ports **80**, **443** and **1935** (OBS) in your firewall or router. With Docker, turn on HTTPS with `docker compose --profile https up -d`. Without Docker, put a reverse proxy such as [Caddy](https://caddyserver.com/) in front: `caddy reverse-proxy --from tv.yourdomain.com --to localhost:3030`.

> **HTTPS matters:** browsers only allow the camera and screen sharing on HTTPS addresses or on `localhost`.
>
> **Already have a reverse proxy?** Point it at port 3030, with WebSocket support on.

---

## 🎬 Qualities and graphics cards

Your stream is passed on untouched, and the server makes smaller versions of it. The player picks the one that fits each viewer's connection, up to 1080p; higher qualities are in its menu. Saved videos get smaller versions too.

Making them takes a graphics card or a fast processor. The site tests what works when it starts and shows the result on the admin page.

| Hardware | Docker | Without Docker |
|---|---|---|
| NVIDIA | Install the driver and the [Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), run `./install.sh` | Install the driver |
| Intel, AMD | Run `./install.sh` | Nothing to do |
| None | Nothing to do, but fewer qualities | Nothing to do, but fewer qualities |

**In a virtual machine** the graphics chip must be passed through to the VM first; `ls /dev/dri` then shows `renderD128`.

To choose yourself, open the studio as admin and tick the versions you want under **Video qualities**, for example only 1080p. Your original stream is always available. `QUALITIES` in `.env` sets what "Automatic" means, for example `720,480`. If the machine cannot keep up during a stream, the highest version is dropped.

**OBS settings for 2K:** 2560x1440, 60 fps, 16000 kbit/s, H.264, keyframe interval 2 s, B-frames 0 to 2.

---

## 🌍 Upload speed and CDN

Every viewer receives their own copy of the video: about 6 Mbit/s for 1080p, 3 for 720p, 1.2 for 480p. With 80 Mbit/s of upload that is 13 viewers at 1080p or 26 at 720p. `MAX_UPLOAD_MBPS` keeps the rest of your connection usable: new viewers get lower qualities as it fills, then a "full" message.

For more viewers, use a **CDN** (content delivery network): a company with servers around the world. Your server sends each piece of video to the CDN once, and the CDN sends it to all viewers. You pay per GB.

1. Open an account with a CDN that allows video, such as Bunny, and create a *pull zone* with your site's address as the origin.
2. Keep its default of respecting the origin's cache headers.
3. Put its address in `.env`: `CDN_URL=https://yourname.b-cdn.net`, and restart.

Pages, chat and the "direct" quality of studio streams still come from your server. Some CDNs do not allow video on their free plans, so check the terms.

---

## 🎥 Streaming

**From the browser:** open `/studio`, pick a source and press the red button. Use Chrome, Edge or Firefox on a computer.

**From OBS:** in **Settings → Stream** choose *Custom* and copy the server and stream key from `/studio` (the key looks like `<channel>?key=<secret>`). In **Output**, set the keyframe interval to 2 s.

| | Browser studio | OBS |
|---|---|---|
| Highest quality | 1080p | what you send, for example 2K or 4K |
| Delay | 1 to 2 s, more in other qualities | around 8 to 15 s |
| Saved as video, clips, qualities | yes | yes |

### Upgrading from 2.0.0

Replace `docker-compose.yml`; the new line `RELAY_RTMP_URL` turns on qualities, recording and clips for OBS streams.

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
| `RECORD_STREAMS` | `true` | Save streams as videos. Needs at least 2 GB of free disk. |
| `MAX_RECORDING_MB` | `8192` | Recording stops at this size; the stream goes on. |
| `VOD_KEEP_DAYS` | `0` | Delete recorded streams after this many days, 0 keeps them. |
| `CLIP_UPLOAD_LIMIT_MB` | `250` | Largest upload. |
| `RTMP_PUBLIC_URL` | `rtmp://<host>:1935/live` | OBS server address shown in the studio. |
| `VIDEO_ENCODER` | `auto` | `nvenc`, `vaapi`, `qsv`, `amf`, `videotoolbox` or `cpu`. |
| `QUALITIES` | `auto` | Heights to make besides the original: any of `1440,1080,720,480,360`. |
| `VIDEO_VERSIONS` | `true` | Also make smaller versions of saved videos. |
| `TRANSCODE_STUDIO` | `true` | Make qualities of browser streams too. When off, iPhones see still pictures of them. |
| `REWIND_MINUTES` | `5` | How far viewers can rewind a live stream. Needs disk space. |
| `MAX_UPLOAD_MBPS` | *(no limit)* | Most video traffic to viewers. Approximate. |
| `CDN_URL` | *(empty)* | Address of a CDN that has this site as its origin. |
| `FFMPEG_PATH`, `MEDIAMTX_PATH`, `RTMP_PORT` | `ffmpeg`, `bin/mediamtx`, `1935` | Programs and OBS port when running without Docker. |
| `RELAY_API_URL`, `RELAY_HLS_URL`, `RELAY_RTMP_URL` | *(set automatically)* | Internal addresses of MediaMTX. |
| `DEFAULT_HLS_URL` | *(empty)* | External stream for the main channel of a new database. |
| `DEMO_CONTENT` | `false` | Fill a new database with example chat, polls and clips. |
| `TRUST_PROXY` | private networks | Reverse proxies whose `X-Forwarded-For` is trusted. |
| `DATA_DIR`, `UPLOAD_DIR` | `data`, `uploads` | Where data is stored. |

The API is described in [`docs/api.md`](docs/api.md).

---

## 🤝 Contributing & License

Contributions, bug reports, and pull requests are welcome!

Distributed under the **MIT License**. See [`LICENSE`](LICENSE) for details.
