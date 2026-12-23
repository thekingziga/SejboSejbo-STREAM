# Changelog

## 2.1.0

### New
- Several qualities for every stream and saved video, with automatic switching and a quality menu
- Choose in the studio which qualities each channel makes
- Graphics card encoding for NVIDIA, Intel and AMD, found automatically
- OBS streams are recorded and can be clipped; viewers can rewind live streams
- Installation without Docker on Linux and Windows
- Limit for viewer traffic, and support for a CDN
- Notifications, playlists, watch history with resume, comment replies, chat replay, reports
- Moderators, raids, schedule, channel pictures and numbers for each stream

### Upgrading from 2.0.0
Replace `docker-compose.yml`. The new line `RELAY_RTMP_URL` turns on qualities, recording and clips for OBS streams.

## 2.0.0

SEJBOSEJBO.TV is now a full streaming platform.

### New
- Go live from the browser with real video and sound, up to 1080p, about one to two seconds behind
- OBS streams go live by themselves and play through the site
- Studio streams are saved as seekable videos; clips save the last 30 seconds
- Accounts, following with live notices, search, watch pages, comments and sharing
- Chat moderation: delete, mute, ban and slow mode
- Automatic HTTPS with `docker compose --profile https up -d`

### Security
- Login for admin, studio and broadcasting
- Stream keys are no longer public and are checked before an OBS stream is accepted
- Upload checks, rate limits, protection against requests from other websites
- One malformed message can no longer crash the server
- Updated libraries with known denial-of-service problems

### Upgrading from 1.x
1. Back up your `data` and `uploads` volumes. The database is upgraded on the first start.
2. Replace `docker-compose.yml` with the new one.
3. Set `ADMIN_PASSWORD` and `SESSION_SECRET` in `.env`. The user name is `admin`; the old default password no longer works.
4. Press **Regenerate Key** in the studio for every channel, because old keys were public, then copy the new key to OBS.
5. Clear the *External HLS* field of channels that stream with OBS.
