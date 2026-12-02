# Remote access, PTZ, alerts and on-edge AI — design

Date: 2026-12-02. Status: approved direction (user opted to skip further questions; calls below marked *Architect call*).

## Intent

UNOview is becoming a low-cost cloud VMS for CP Plus/Dahua-based sites. The prototype uses an Intel i5/i7 16 GB
laptop as the on-site **edge** (instead of a dedicated box). Goals:

1. Watch live and recorded footage from anywhere, with video flowing **edge → viewer's browser directly**
   (WebRTC, peer-to-peer). The central server only carries login, API and signalling. Central bandwidth cost ≈ 0.
2. Full PTZ control of the office PTZ cameras (connected through the CP Plus NVR).
3. Incident alerts from the CP Plus NVR's own analytics (person/vehicle, line crossing, intrusion, tamper, video loss, disk).
4. Our own detection (people/vehicles) on the edge laptop, with site rules: zones, lines, loitering, schedules.
5. Notifications to customers on any device via the web link (installable PWA + Web Push + live in-app). No native app.
6. A redesigned client UI (current one "looks off", including colours).

## Non-goals (this round)

- Cloud recording, clip export, multi-tenant billing, native mobile apps, face recognition, weapon detection.
- HLS fallback for remote sites (HLS would push media through central). Remote = WebRTC only (+ optional TURN).
- Running analytics on the central server.

## Anti-goals

- Media for remote sites passing through the central server.
- Camera/NVR ports exposed to the internet; device credentials leaving the edge in logs.
- Alert spam: every alert path has schedule, cooldown and dedupe.
- Shipping AGPL/GPL/non-commercial model weights.

## Topology (prototype)

```
 viewer browser ──HTTPS (UI, API, WHEP signalling)──▶ central UNOview (Docker, any host)
        │                                                 ▲   exposed by an HTTPS tunnel
        │                                                 │   (e.g. `cloudflared tunnel --url`)
        │                                   outbound WSS  │   — signalling only, no media
        │                                                 │
        └──── WebRTC media (DTLS-SRTP, ICE via STUN; ───▶ office laptop = edge
              TURN optional fallback)                     edge-agent + MediaMTX(edge) + analytics
                                                              │ LAN
                                                          CP Plus NVR 192.168.0.200 (+ PTZ cams)
```

Local (non-edge) sites keep today's behaviour unchanged: central MediaMTX, WebRTC + HLS.

## Architecture decisions

### A. Media location per site (Task 1)
- New interface `MediaGateway` (server) = the operations StreamManager/PlaybackManager/WHEP routes need:
  `upsertPath, deletePath, hasPath, pathState, listConfiguredPaths, whepOffer(path, sdp) → {answer, sessionKey, etag?, link?}, whepSession(sessionKey, 'PATCH'|'DELETE', body?, contentType?, ifMatch?)`.
- `LocalMediaGateway` wraps today's `MediaMtxClient`. `EdgeMediaGateway` forwards the same calls over edge RPC.
- `ctx.media.forSite(siteId)` resolves it (same rule as `ctx.gateways.forSite`).
- Edge runs its own MediaMTX (config `infra/mediamtx/edge.yml`): API and WHEP HTTP bound to **127.0.0.1 only**;
  WebRTC ICE on UDP+TCP 8189; `webrtcICEServers2` = STUN (default `stun:stun.l.google.com:19302`) + optional TURN.
  Edge RTSP proxy advertises `127.0.0.1` to its local MediaMTX (env `EDGE_MEDIA_HOST` default `127.0.0.1`).
- New RPC methods on the edge: `mediaUpsertPath, mediaDeletePath, mediaHasPath, mediaPathState, mediaListPaths, mediaWhepOffer, mediaWhepSession`.
  `EDGE_PROTOCOL_VERSION` → 2. MediaMtxClient moves to (or is duplicated as a thin copy in) a place both server and edge can import — *Architect call:* move it into `packages/device-sdk/src/media/mediamtx-client.ts` and re-export; server imports from the SDK.
- WHEP registry entries remember `siteId` so PATCH/DELETE go to the right gateway.
- Browser ICE: server exposes ICE servers (`GET /api/media/ice-servers`, auth required) from config
  `WEBRTC_STUN_URLS` (csv, default Google STUN) and optional TURN (`TURN_URLS`, `TURN_SHARED_SECRET` → time-limited
  REST credentials, 1 h). Player passes them to `RTCPeerConnection`.
- HLS routes for remote-site cameras return 409 `REMOTE_WEBRTC_ONLY`; player shows a clear message instead of retrying HLS.
- Edge install for the laptop: native processes (no Docker — Docker Desktop breaks WebRTC UDP on Windows/macOS).
  Scripts `scripts/edge/setup-windows.ps1`, `scripts/edge/setup-unix.sh`: download pinned MediaMTX release for the OS,
  write `.env.edge`, start MediaMTX + agent. Docs: `docs/REMOTE_ACCESS.md` (central behind a tunnel, `TRUST_PROXY`,
  `COOKIE_SECURE`, creating a remote site + token, moving the NVR to that site, firewall prompt for UDP 8189).

### B. PTZ (Task 2)
- `DeviceAdapter` gains optional `ptz?: PtzController` with: `move(channel|profileToken, {pan, tilt, zoom} in [-1,1])`,
  `stop`, `getPresets`, `gotoPreset`, `setPreset`, `removePreset`, `focus(dir)`, `iris(dir)` (focus/iris optional).
- ONVIF: ContinuousMove/Stop/GetPresets/GotoPreset/SetPreset/RemovePreset via the `onvif` lib on the profile token.
- Dahua HTTP (`dahua-http`, `dahua-compatible`): `/cgi-bin/ptz.cgi?action=start|stop&channel=N&code=Up|Down|Left|Right|LeftUp|RightUp|LeftDown|RightDown|ZoomTele|ZoomWide|FocusNear|FocusFar|IrisLarge|IrisSmall&arg1=0&arg2=<speed 1-8>&arg3=0`,
  presets `code=GotoPreset|SetPreset|ClearPreset&arg2=<n>`, list `action=getPresets&channel=N`. Channel is 1-based.
- **Dead-man stop:** the runtime auto-issues `stop` if no new move/keepalive arrives within 1500 ms (network drop never leaves a camera spinning).
- PTZ availability: auto-detected where possible (ONVIF `has_ptz`; Dahua best-effort `ptz.cgi?action=getCurrentProtocolCaps`),
  plus an admin toggle per camera (`cameras.ptz_override` boolean null = auto). *Architect call* — Dahua detection is unverified on hardware.
- Permission: new `camera_permissions.can_ptz` (default false); admins always allowed.
- API: `POST /api/cameras/:id/ptz/move` `{pan,tilt,zoom}` (also serves as keepalive), `POST .../ptz/stop`,
  `GET .../ptz/presets`, `POST .../ptz/presets/:token/goto`, `PUT .../ptz/presets` `{name}` (save current), `DELETE .../ptz/presets/:token`, `POST .../ptz/focus|iris`.
  Rate limit generous (moves are frequent) but bounded.
- UI: on-video PTZ pad (press-and-hold, keepalive every 500 ms while held, stop on release/blur/visibilitychange),
  zoom ±, speed slider, presets list (go / save / delete), keyboard arrows. Works on touch.

### C. UI redesign (Task 3)
- Done with the installed `impeccable` and `frontend-design` skills by a design-focused subagent.
- Produces a design system (tokens in `apps/web/src/index.css` `@theme`, components in `components/ui.tsx`) and restyles every page.
- Must include: mobile-first shell (bottom nav on phones), PWA manifest + icons, light/dark only if cheap (dark default for video),
  accessible contrast, status colours that read on video.
- Must keep every existing behaviour and API call; purely presentational + layout. Writes `DESIGN.md`.

### D. Device events → alerts (Task 4)
- Dahua event stream: `GET /cgi-bin/eventManager.cgi?action=attach&codes=[All]&heartbeat=5` (Digest auth, long-lived
  `multipart/x-mixed-replace` body; parts contain `Code=<code>;action=Start|Stop|Pulse;index=<0-based channel>[;data={json}]`).
  Reconnect with backoff; heartbeat timeout 30 s. Parser is a pure function with fixtures.
- Normalized `DeviceEvent { deviceKey, channel (1-based), code, kind, action: 'start'|'stop'|'pulse', at, data? }` where
  `kind` ∈ `person | vehicle | motion | line_crossing | intrusion | loitering | object_left | object_removed | face | tamper | video_loss | storage | login_failure | other`.
  Map: SmartMotionHuman→person, SmartMotionVehicle→vehicle, VideoMotion→motion, CrossLineDetection→line_crossing,
  CrossRegionDetection→intrusion, WanderDetection→loitering, LeftDetection→object_left, TakenAwayDetection→object_removed,
  FaceDetection→face, VideoBlind→tamper, VideoLoss→video_loss, StorageFailure|StorageNotExist|StorageLowSpace→storage, LoginFailure→login_failure.
  (Where `data.Object.ObjectType` = Human/Vehicle refine line_crossing/intrusion with an `objectType` field.)
- Where events are watched: the gateway that owns the site. `DeviceGateway` gains `watchEvents(ref)` / `unwatchEvents(key)` and
  `getSnapshot(ref, channel) → {contentType, base64}` (Dahua `/cgi-bin/snapshot.cgi?channel=N`; ONVIF GetSnapshotUri).
  Local runtime delivers events by callback; edge sends a new edge→central message `{type:'event', event}` (protocol v2).
  Central `EventService` subscribes for every enabled device whose adapter supports events, on startup and on add/remove.
- ONVIF PullPoint events: out of scope this round (*Architect call*: NVR is on the Dahua API; add later).
- **Rules** (`alert_rules` table): `{id, site_id, name, enabled, source: 'device'|'analytics', camera_ids (null=all in site),
  event_kinds[], object_types[] (analytics), zone/line geometry (analytics, normalized 0..1 coords), min_dwell_sec,
  schedule {timezone, windows:[{days:[0-6], start:'HH:MM', end:'HH:MM'}]} (empty = always), severity: info|warning|critical,
  cooldown_sec (default 120), notify: boolean}`.
  Default rules seeded per site on creation/migration: tamper, video_loss, storage (critical, always on); person after-hours (warning, disabled until a schedule is set).
- **Alerts** (`alerts` table): rule match → one alert per (rule, camera) within cooldown; repeated matches bump `count` and `last_at`.
  Fields: id, site_id, camera_id, device_id, rule_id, kind, severity, title, started_at, last_at, count, snapshot (bytea, ≤ 512 KB, JPEG),
  status `new|acknowledged|resolved`, acknowledged_by/at. Retention: 30 days (config), snapshots purged with alerts.
- API: list alerts (filters: site, camera, severity, status, time; permission-filtered by camera live access), get snapshot,
  acknowledge/resolve, CRUD rules (admin), `GET /api/alerts/stream` (SSE, permission-filtered).

### E. Notifications + alert/rule UI (Task 5)
- In-app: SSE-driven toast + badge, Alerts page (timeline grid with snapshots, filters, "view clip" → playback at `started_at - 10 s`), alert detail.
- Web Push: VAPID (`web-push` npm; keys generated on first start and stored in DB `system_settings`, or env `VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY`),
  `push_subscriptions` table per user/device, service worker `sw.js` (push → notification with snapshot image URL behind auth via
  short-lived signed URL; click → opens alert), PWA manifest. Works on Android/desktop browsers and iOS 16.4+ when installed to home screen.
- Per-user notification settings: on/off, minimum severity, sites/cameras (only those they may view), quiet hours.
  Push payload contains no device addresses or credentials.
- Rules UI (admin): list/create/edit rules, schedule editor, cameras, severity, cooldown; zone/line drawing on a live snapshot (used by Task 6).

### F. On-edge analytics (Task 6)
- Runs inside the edge agent process (module `apps/edge-agent/src/analytics/`), only for cameras with ≥1 enabled analytics rule.
- Frames: FFmpeg child process per camera reading the **sub-stream** via the local RTSP proxy session, scaled to 640 px wide, 2 fps
  (configurable 1–5), raw RGB over stdout. FFmpeg from `ffmpeg-static` or system PATH.
- Motion gate: cheap frame difference on a downscaled grey frame; run detection only when motion > threshold or every 5 s.
- Detector: **YOLOX-s ONNX (Apache-2.0)** via `onnxruntime-node` (CPU). COCO classes kept: person, bicycle, car, motorcycle, bus, truck.
  Model downloaded by the setup script into `models/` with SHA-256 check; not committed.
- Tracker: IoU/centroid tracker (pure TS) giving track ids, dwell time, direction.
- Rule geometry evaluated on the edge (zone containment of box bottom-centre, line crossing with direction, dwell ≥ min_dwell_sec, schedule);
  matches are sent as `DeviceEvent` with `kind` from the rule and `source:'analytics'`, plus a JPEG of the frame with boxes drawn.
  Central applies cooldown/dedupe and notifications exactly as for device events.
- Central pushes analytics config to the edge (`setAnalyticsConfig` RPC) on connect and on rule change.
- CPU budget on i5/i7: target ≤ 50% of one core per camera average; log per-camera inference ms and frames analysed.

## Constraints (all tasks)

- Never contact the physical NVR (192.168.0.200) or any real device in tests or during development; use emulators/fixtures.
  Hardware verification is done by the controller/user at the end.
- No credentials in logs, errors, API responses, push payloads or the browser.
- Existing tests must keep passing (`npm test` needs local PostgreSQL; `npm run typecheck` must be clean).
- Follow existing patterns: zod-validated routes, `DeviceError` codes, SQL migrations numbered `00N_*.sql`, admin-only for config.
- Only commercially usable licences for new dependencies and models (MIT/Apache/BSD/ISC).
- Local (non-edge) site behaviour must not regress.
