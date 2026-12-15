# Configuration

All configuration is environment-based and validated at startup (the process
exits with a list of problems if anything is invalid). See `.env.example`.

## Central server (`apps/server`)

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `production` enforces `COOKIE_SECURE=true` and refuses `DISCOVERY_DEV_UNAUTHENTICATED`. |
| `HOST` / `PORT` | `0.0.0.0` / `8080` | HTTP listener. |
| `LOG_LEVEL` | `info` | pino level. Secrets are redacted. |
| `DATABASE_URL` | **required** | PostgreSQL URL. Migrations run automatically on start. |
| `CREDENTIAL_ENCRYPTION_KEY` | **required** | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts device credentials (AES-256-GCM). Losing it makes stored device passwords unrecoverable. |
| `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS` | — | Old key during rotation (decrypt only). |
| `SESSION_TTL_HOURS` | `12` | User session lifetime. |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS (required in production). |
| `ALLOWED_ORIGINS` | same host | Comma-separated origins allowed to make POST/PUT/PATCH/DELETE. |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-*` from a reverse proxy. |
| `BOOTSTRAP_ADMIN_USERNAME` / `_PASSWORD` | — | Creates the first admin when the users table is empty. Or use `npm run create-user -w @unoview/server`. |
| `DEVICE_ALLOWED_CIDRS` | RFC1918, `100.64.0.0/10`, `169.254.0.0/16` | Networks devices may live in (SSRF guard). Add `127.0.0.0/8` only for local emulators. |
| `DEVICE_DENIED_CIDRS` | loopback, metadata, multicast, reserved | Always refused, even inside allowed ranges. |
| `DEVICE_DENIED_PORTS` | — | Ports never targeted (e.g. `22,5432`). |
| `DEVICE_TIMEOUT_MS` | `8000` | Per ONVIF / vendor API request. |
| `HEALTH_CHECK_INTERVAL_SEC` | `60` | Background device health check (one authenticated request per device). `0` disables. Devices with rejected credentials are never retried automatically (NVR account lockout). |
| `ANALYTICS_FPS` | `2` | On-edge analytics: frames per second analysed per camera (the edge clamps to 1-5). Pushed to edge agents with the analytics config. |
| `ANALYTICS_MOTION_THRESHOLD` | `0.01` | On-edge analytics: changed-pixel ratio above which the detector runs (otherwise at least every 5 s). |
| `EDGE_LOG_RETENTION_HOURS` | `72` | Edge machine log lines older than this are deleted hourly (also capped at 200 000 lines per site). |
| `ALERT_RETENTION_DAYS` | `30` | Alerts (and their snapshots) whose last activity is older are deleted daily. |
| `SITE_TIMEZONE` | `Asia/Kolkata` | IANA zone for rule schedules that do not name one. |
| `ALERT_STREAM_HEARTBEAT_MS` | `25000` | Comment heartbeat on `GET /api/alerts/stream`; also how often the stream re-checks its session. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | generated | Web Push (VAPID) key pair, base64url (`private` = 32-byte scalar). When unset, a pair is generated on first use and stored in `system_settings` (private half encrypted with `CREDENTIAL_ENCRYPTION_KEY`). Changing keys invalidates existing browser subscriptions. |
| `VAPID_SUBJECT` | `mailto:unoview-admin@example.com` | Contact URI sent to push services; set a real `mailto:` or `https://` address. |
| `DISCOVERY_DEV_UNAUTHENTICATED` | `false` | Opens `GET /api/onvif/discover` without auth in development only. |
| `MEDIAMTX_API_URL` | `http://127.0.0.1:9997` | MediaMTX control API (internal). |
| `MEDIAMTX_WEBRTC_URL` | `http://127.0.0.1:8889` | MediaMTX WHEP endpoint (internal). |
| `MEDIAMTX_HLS_URL` | `http://127.0.0.1:8888` | MediaMTX HLS endpoint (internal). |
| `MEDIAMTX_API_USER` / `MEDIAMTX_API_PASS` | `unoview` / **required** | Must match the MediaMTX internal user (`MTX_AUTHINTERNALUSERS_0_PASS`). |
| `RTSP_PROXY_LISTEN_HOST` / `RTSP_PROXY_PORT` | `127.0.0.1` / `8555` | RTSP proxy listener (live passthrough + ONVIF replay). Keep internal. |
| `RTSP_PROXY_ADVERTISE_HOST` | `127.0.0.1` | Host MediaMTX uses to reach the proxy (`server` in docker compose). |
| `RTSP_PROXY_ALLOWED_CLIENTS` | any | IPs/CIDRs allowed to connect to the proxy — set to the MediaMTX address. |
| `WEB_DIST_DIR` | — | Serve the built UI from this directory (single origin). |

## MediaMTX (`infra/mediamtx/mediamtx.yml`)
Overrides via env (MediaMTX convention):
* `MTX_AUTHINTERNALUSERS_0_PASS` — password of the internal `unoview` user (= `MEDIAMTX_API_PASS`).
* `MTX_WEBRTCADDITIONALHOSTS` — this host's LAN/public IP for WebRTC ICE (Docker).

## Edge agent (`apps/edge-agent`)

| Variable | Default | Description |
|---|---|---|
| `CENTRAL_URL` | **required** | `wss://central.example.com/api/edge/connect` |
| `EDGE_TOKEN` | **required** | `<agentId>.<secret>` from Settings → Sites or `POST /api/sites/:id/edge-agent`. |
| `EDGE_MEDIA_HOST` | `127.0.0.1` | Address the edge MediaMTX uses to reach this agent's RTSP proxy. See `docs/REMOTE_ACCESS.md`. |
| `EDGE_MEDIAMTX_API_URL` / `EDGE_MEDIAMTX_WEBRTC_URL` | `http://127.0.0.1:9997` / `:8889` | MediaMTX on the edge machine (WebRTC for the remote site). |
| `EDGE_MEDIAMTX_USER` / `EDGE_MEDIAMTX_PASS` | `unoview` / unset | Internal MediaMTX credentials; remote video is disabled without a password. |
| `EDGE_LOG_SHIPPING` | on | Send this machine's logs to the web interface (Edge logs). `false` keeps them local. |
| `EDGE_LOG_JOURNAL_UNITS` | — | Comma-separated systemd units whose journal is shipped too (Linux), e.g. `mediamtx,unoview-edge`. Needs permission to read the journal. |
| `EDGE_LOG_FILES` | — | Comma-separated plain log files to follow (new lines only). `setup-unix.sh` sets this to the MediaMTX log it writes. |
| `RTSP_PROXY_LISTEN_HOST` / `RTSP_PROXY_PORT` | `0.0.0.0` / `8555` | Edge RTSP proxy. |
| `RTSP_PROXY_ALLOWED_CLIENTS` | any (warns) | Restrict to the central MediaMTX VPN address. |
| `DEVICE_ALLOWED_CIDRS` / `DEVICE_DENIED_CIDRS` | as server | Device network policy at the site. |
| `CENTRAL_CA_FILE` | — | PEM CA to pin the central server certificate. |
| `FFMPEG_PATH` | `ffmpeg` on PATH | FFmpeg used by on-edge analytics (not bundled: install it with the setup script, `winget install Gyan.FFmpeg`, `brew install ffmpeg` or `apt install ffmpeg`). Analytics turns itself off with a log line when it is missing. |
| `ANALYTICS_MODEL_PATH` | `models/yolox_s.onnx` | YOLOX-s ONNX model (downloaded and SHA-256 verified by the setup scripts; not committed). |
| `ANALYTICS_SCORE_THRESHOLD` | `0.4` | Detection score threshold (objectness x class score). |
| `ANALYTICS_THREADS` | `min(4, cores)` | CPU threads for one inference. |

### On-edge analytics
Analytics rules (rule source "analytics") run on the edge agent only: people and vehicles are detected with YOLOX-s (Apache-2.0, CPU, `onnxruntime-node`) on the camera's sub stream (main stream when there is none), read through a local RTSP proxy session by an FFmpeg child process (camera credentials never appear on a command line). Central pushes the configuration (`setAnalyticsConfig` RPC) when the agent connects and after every rule, camera or device change. One inference runs at a time per process; stale frames are dropped. Every 60 s each camera logs `analytics metrics` (frames read/analysed, average inference ms, events). Sites without an edge agent do not run analytics.

## Workforce Intelligence
Server (`WORKFORCE_FACE_RECOGNITION`, `BIOMETRIC_ENCRYPTION_KEY[_PREVIOUS]`, `SMTP_URL`, `SMTP_FROM`) and edge
(`WORKFORCE_*`) variables are listed in [WORKFORCE.md](WORKFORCE.md#3-setup).

## Browser ICE (server)
`WEBRTC_STUN_URLS` (default `stun:stun.l.google.com:19302`), `TURN_URLS`, `TURN_SHARED_SECRET` (coturn `use-auth-secret`, 1 h credentials) back `GET /api/media/ice-servers`. See `docs/REMOTE_ACCESS.md`.
