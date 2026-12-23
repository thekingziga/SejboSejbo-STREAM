# SEJBOSEJBO.TV API

JSON over HTTP under `/api/v1`, and a WebSocket at `/ws`. Write endpoints are rate limited per IP address (`429`). Browser requests from other websites are refused (`403`). Endpoints marked 🔒 need a login cookie (`401`).

## HTTP

| Endpoint | Description |
|---|---|
| `GET /health` | `{ ok, service, version }` |
| `GET /api/v1/status` | `{ online, viewerCount, streamTitle, sejbometer, version, channels }` for the busiest channel, plus all channels |
| `GET /api/v1/channels` | `{ channels }`. `live` is `null` or `{ source: "studio" \| "hls", startedAt, url?, qualities?, overlay? }` |
| `GET /api/v1/videos` | The 50 newest videos with `url`, `poster` and `kind` (`vod`, `clip`, `upload`) |
| `POST /api/v1/channels/:slug/vote` | `{ direction: "up" \| "down" }`, moves the Sejbometer |
| `POST /api/v1/channels/:slug/follow` 🔒 | `{ follow: true \| false }` |
| `POST /api/v1/channels/:slug/clip` 🔒 | `{ title? }`, saves the last 30 seconds of a live stream, returns `{ id, url }` |
| `POST /api/v1/polls/:id/vote` | `{ option: "a" \| "b" }`, one vote per person (`409` after that) |
| `POST /api/v1/clips/:id/vote` | `{ value: 1 \| -1 \| 0 }`, one vote per person |
| `POST /api/v1/cap/worship` | Bows to the Bottle Cap |
| `POST /api/v1/ingest/auth` | Called by MediaMTX (`authMethod: http`). Allows publishing to `live/<channel>` only with that channel's `key` in the query |
| `GET /thumb/:slug.jpg` | Current preview picture of a live stream |
| `GET /stream/:run/master.m3u8` | Live stream in all qualities (HLS). The address is in `live.url` and changes with every stream. `503` when the viewer limit is reached |
| `GET /hls/:slug/index.m3u8` | OBS stream straight from the relay, used when FFmpeg is missing |
| `GET /api/v1/videos/:id/chat` | Chat replay of a recording: `{ messages: [{ at_sec, author, color, badge, body }] }` |
| `POST /api/v1/videos/:id/progress` 🔒 | `{ position }`, remembers where you stopped |

## WebSocket `/ws?channel=<slug>`

Query options: `watch=1` counts as a viewer, `media=1` receives studio video, `role=broadcaster` 🔒 broadcasts (channel owner or admin).

**Client to server**

- `{ type: "chat", body, author?, color? }` (name and color are used for guests only)
- `{ type: "reaction", emoji }`
- `{ type: "redeem", reward }` 🔒 with `microwave`, `cap`, `brain`, `confetti` or `siren`
- `{ type: "mod_delete", id }`, `{ type: "mod_ban", id, minutes }` 🔒 channel owner or admin
- Broadcaster: `{ type: "studio_start", overlay?, record? }`, then binary WebM pieces (VP8 and Opus) from `MediaRecorder`; `overlay`, `thumb`, `studio_stop`

**Server to client**

`init`, `viewers`, `live_start`, `live_end`, `overlay`, `media_start` (binary WebM follows, starting with a new header), `chat`, `chat_delete`, `chat_clear`, `system`, `meter`, `poll`, `reaction`, `alert`, `caps`, `channel_update`, `notify`, `studio_ready`, `studio_error`.
