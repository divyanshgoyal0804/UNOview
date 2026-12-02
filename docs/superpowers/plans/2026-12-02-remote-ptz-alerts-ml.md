# Plan: remote access, PTZ, UI, alerts, notifications, edge AI

Spec: `docs/superpowers/specs/2026-12-02-remote-ptz-alerts-ml-design.md` (binding). Branch: `feature/remote-ptz-alerts-ml`.

## Global Constraints
- Read the spec section named in your task before coding; the spec wins over this plan.
- Never contact 192.168.0.200 or any real camera/NVR. Tests use emulators/fixtures only.
- No credentials in logs, errors, API responses, push payloads or the browser.
- `npm run typecheck` clean and `npm test` passing at the end of every task (PostgreSQL: the docker one, see `apps/server/test/helpers.ts`).
- Follow existing patterns (zod routes, DeviceError, numbered SQL migrations, admin-only config routes, RBAC by camera).
- New dependencies/models must be MIT/Apache/BSD/ISC.
- Local (non-edge) site behaviour must not regress.
- Commit on the current branch with clear messages; do not push.

### Task 1: Edge-hosted media — WebRTC direct from the edge (spec §A)
Deliver:
1. Move `MediaMtxClient` into `packages/device-sdk/src/media/` (re-export; server imports it from the SDK).
2. `MediaGateway` interface + `LocalMediaGateway` + `EdgeMediaGateway`; `ctx.media.forSite(siteId)`; StreamManager, PlaybackManager and WHEP/HLS routes use it. WHEP registry stores siteId.
3. Edge RPC methods `mediaUpsertPath, mediaDeletePath, mediaHasPath, mediaPathState, mediaListPaths, mediaWhepOffer, mediaWhepSession`; protocol v2; edge agent builds a MediaMtxClient for its local MediaMTX from env (`EDGE_MEDIAMTX_API_URL`, `EDGE_MEDIAMTX_WEBRTC_URL`, `EDGE_MEDIAMTX_USER/PASS`), `EDGE_MEDIA_HOST` default `127.0.0.1`.
4. `infra/mediamtx/edge.yml` (API/WHEP on 127.0.0.1, ICE 8189 udp+tcp, STUN, internal auth user from env).
5. `GET /api/media/ice-servers` (+ TURN REST creds when configured); player uses it; HLS for remote-site cameras → 409 `REMOTE_WEBRTC_ONLY`, player shows message, no HLS retry loop.
6. `scripts/edge/setup-windows.ps1`, `scripts/edge/setup-unix.sh`, `docs/REMOTE_ACCESS.md`.
Tests: edge test (real WebSocket, fake MediaMTX HTTP server on the edge side) proving live WHEP offer for a remote-site camera reaches the edge gateway and NOT the central MediaMTX; ice-servers route; HLS 409 for remote; TURN credential format. Existing tests green.

### Task 2: PTZ control (spec §B)
Deliver adapter `ptz` controllers (ONVIF + Dahua CGI), dead-man stop in DeviceRuntime, RPC methods, migration (`camera_permissions.can_ptz`, `cameras.ptz_override`), routes, permission checks, camera DTO `ptz` reflecting override, UI PTZ pad + presets on camera detail and on a focused live tile, admin toggle.
Tests: Dahua ptz.cgi requests (emulated HTTP server: codes, speed, channel, presets parse), ONVIF ContinuousMove/Stop against the in-repo emulator (extend emulator if needed), dead-man auto-stop with fake timers, RBAC (viewer without can_ptz → 403), remote site via edge RPC.

### Task 3: UI redesign (spec §C)
Use the `impeccable` and `frontend-design` skills. Design system + restyle all pages + mobile shell + PWA manifest/icons. No behaviour/API changes. `DESIGN.md` at repo root of web app. Verify in a browser at 1440 px and 390 px (screenshots to the scratch report folder), typecheck + build clean.

### Task 4: Device events → rules → alerts backend (spec §D)
Dahua event stream client + parser (fixtures), `watchEvents/unwatchEvents/getSnapshot` on gateway + edge `event` message, EventService, migrations (`alert_rules`, `alerts`), default rules seeding, rule engine (schedule w/ timezone, cooldown/dedupe, camera filter), alerts + rules API, SSE stream, retention job.
Tests: parser fixtures (multipart chunks split at arbitrary boundaries, heartbeats, data JSON), reconnect, schedule edge cases (overnight window 22:00–06:00, timezone), cooldown dedupe, RBAC filtering of list and SSE, edge event delivery.

### Task 5: Notifications + alerts/rules UI (spec §E)
Web Push (VAPID, subscriptions, sw.js, manifest), per-user notification settings, SSE toasts/badge, Alerts page + detail + "view clip", Rules UI incl. schedule editor and zone/line drawing on snapshot. Uses the Task 3 design system.
Tests: push fan-out respects permissions/settings/quiet hours (web-push mocked), settings API; browser check of alerts page and rule editor.

### Task 6: Edge analytics (spec §F)
Frame pipeline, motion gate, YOLOX-s via onnxruntime-node, tracker, zone/line/dwell evaluation, analytics events with annotated JPEG, `setAnalyticsConfig` RPC + central push, model download in setup scripts, metrics logging.
Tests: tracker + geometry unit tests, YOLOX post-processing on a fixture tensor, pipeline test with an FFmpeg-generated synthetic clip (moving box) if FFmpeg available (skip otherwise), config push via edge.
