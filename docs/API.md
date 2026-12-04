# UNOview HTTP API

Base path `/api`. JSON unless noted. Authentication is a session cookie
(`uv_session`, httpOnly, SameSite=Strict) issued by `POST /api/auth/login`.
State-changing requests from browsers must come from an allowed origin.

Errors: `{"error": {"code": "...", "message": "...", "details"?: [...]}}`.

| Status | Meaning |
|---|---|
| 400 `BAD_REQUEST` / `POLICY_VIOLATION` | Invalid input, or address rejected by the device network policy |
| 401 `UNAUTHENTICATED` / `INVALID_CREDENTIALS` | No/expired session, wrong login |
| 403 `FORBIDDEN` / `BAD_ORIGIN` | Role or camera permission missing; cross-origin request |
| 409 `CONFLICT` | Duplicate (device, username) |
| 422 `AUTH_FAILED` | The **device** rejected its credentials |
| 429 `RATE_LIMITED` | |
| 501 `NOT_SUPPORTED` | Device lacks the ONVIF service (e.g. no Profile G) |
| 502 `DEVICE_FAULT` / `UNREACHABLE` / `MEDIA_GATEWAY` | Upstream failure |
| 503 `UNAVAILABLE` / `STREAM_UNAVAILABLE` | Edge agent offline; device stream could not be opened (message carries the cause, e.g. `connect ECONNREFUSED …:554`) |
| 504 `TIMEOUT` | Device did not answer |

Roles: **A** admin, **O** operator, **V** viewer (with per-camera grants).

## Authentication & users
| Method | Path | Role | Body / notes |
|---|---|---|---|
| POST | `/auth/login` | — | `{username, password}` → `{user, expiresAt}` + cookie. 10/min/IP. |
| POST | `/auth/logout` | — | |
| GET | `/auth/me` | any | `{user}` |
| GET | `/users` | A | |
| POST | `/users` | A | `{username, password (≥10), role, displayName?}` |
| PATCH | `/users/:id` | A | `{role?, disabled?, displayName?, password?}` — revokes sessions on security changes |
| DELETE | `/users/:id` | A | |
| GET/PUT | `/users/:id/permissions` | A | `{permissions: [{cameraId, canLive, canPlayback}]}` |

## Discovery
`GET /onvif/discover` — **A** (or unauthenticated when `DISCOVERY_DEV_UNAUTHENTICATED=true` outside production). 12/min.

Query: `siteId` (default local site), `timeoutMs` (300–15000, default 3000),
`iface` (names/addresses, comma-separated), `target` (IPv4 list for directed probes),
`sweep` (CIDR /22–/32, up to 4), `multicast=false`.

Response:
```json
{
  "siteId": "…",
  "devices": [{
    "endpointReference": "urn:uuid:…",
    "xaddrs": ["http://192.168.1.108/onvif/device_service"],
    "rejectedXaddrs": [{"xaddr": "http://169.254.169.254/", "reason": "address … is in a denied range"}],
    "types": ["dn:NetworkVideoTransmitter"],
    "scopes": ["onvif://www.onvif.org/name/…"],
    "scopeInfo": {"name": "…", "hardware": "…", "profiles": ["S", "G"], "types": ["Network_Video_Recorder"]},
    "metadataVersion": 1,
    "sourceAddress": "192.168.1.108",
    "interfaces": ["en0"],
    "firstSeenAt": "…", "lastSeenAt": "…",
    "registeredDeviceId": null
  }],
  "interfaces": [{"name": "en0", "address": "192.168.1.24", "status": "ok", "responses": 3, "sent": 4, "sendErrors": 0}],
  "stats": {"responses": 3, "malformed": 0, "rejected": 0, "durationMs": 3004},
  "warnings": []
}
```

## Devices (A)
| Method | Path | Notes |
|---|---|---|
| GET | `/devices` | List with status, capabilities, recording summary, `credentialUsername` (never passwords) |
| GET | `/devices/:id` | `{device, profiles}`; profiles include credential-free stream URIs |
| POST | `/devices` | `{protocol?: onvif\|dahua\|hikvision, deviceServiceUrl \| host (+port, https), rtspPort?, channels?, username, password, siteId?, name?, endpointReference?, scopes?}` → identifies the device (ONVIF, or the CP Plus/Dahua CGI / Hikvision ISAPI web API for recorders without ONVIF), reads channels, profiles and stream URIs, and stores it. 201 / 409 / 422 / 501… |
| POST | `/devices/:id/refresh` | Re-probe with stored credentials; updates status |
| PUT | `/devices/:id/credentials` | `{username, password}` — verified against the device before saving |
| PATCH | `/devices/:id` | `{name?, rtspPort?, channels?}` — connection settings re-identify the device and reconnect its streams |
| DELETE | `/devices/:id` | Tears down live/playback pipelines |

## Cameras
| Method | Path | Role | Notes |
|---|---|---|---|
| GET | `/cameras` | any | Permission-filtered. Non-admins get no tokens/addresses. |
| GET | `/cameras/:id` | any w/ grant | |
| GET | `/cameras/:id/snapshot` | live grant | Current still frame from the device (`image/jpeg`, `no-store`); 502 `BAD_SNAPSHOT` if the device returns something else. Used by the zone editor. |
| PATCH | `/cameras/:id` | A | `{name?, enabled?, playbackDeviceId?, playbackChannel?, recordingToken?}` |

## Live video
| Method | Path | Notes |
|---|---|---|
| POST | `/cameras/:id/live/{main\|sub}/whep` | `Content-Type: application/sdp`, body = SDP offer → `201` SDP answer, `Location: /api/media/whep/<id>` |
| PATCH | `/media/whep/:sid` | trickle ICE (`application/trickle-ice-sdpfrag`) |
| DELETE | `/media/whep/:sid` | close session (only the creating user) |
| GET | `/cameras/:id/live/{main\|sub}/hls/:file` | LL-HLS fallback (`index.m3u8`, segments) |
| GET | `/cameras/:id/live/{main\|sub}/status` | `{state: idle\|starting\|live\|error, ready, readers, tracks, error}` |

## Recordings & playback (requires `canPlayback`)
| Method | Path | Notes |
|---|---|---|
| GET | `/cameras/:id/recordings?from=ISO&to=ISO` | ≤ 31 days. `{recordings, segments: [{recordingToken, start, end, precision: exact\|coarse}], notes, channel}` |
| POST | `/cameras/:id/playback` | `{start, end?, scale?, recordingToken?}` → `{playback}` |
| GET | `/playback/:id` | `{playback: {state, position, scale, generation, ready, error, sourceKind, supportsScale, supportsReverse, …}}` |
| POST | `/playback/:id/pause` · `/resume` | |
| POST | `/playback/:id/seek` | `{position}` |
| POST | `/playback/:id/speed` | `{scale}` (non-zero, \|scale\| ≤ 16; 501 if unsupported) |
| DELETE | `/playback/:id` | |
| POST | `/playback/:id/whep` | as live WHEP; reconnect when `generation` changes |
| GET | `/playback/:id/hls/:file` | |

## Sites & edge agents (A)
| Method | Path | Notes |
|---|---|---|
| GET | `/sites` | includes agent online state |
| POST | `/sites` | `{name, mode: local\|edge}` |
| POST | `/sites/:id/edge-agent` | `{name?}` → `{agentId, token}` (token shown once; rotates existing) |
| DELETE | `/sites/:id/edge-agent` | revoke + disconnect |
| GET (WS) | `/edge/connect` | edge agents only: `Authorization: Bearer <agentId>.<secret>` |

## Alerts & rules (D)
Device events (the NVR's own analytics: person/vehicle, line crossing, intrusion, tamper, video loss, storage) and on-edge analytics are matched against per-site rules and stored as alerts. Alerts are visible to any signed-in user for cameras they may watch live; device-level alerts (storage, login failure) and alerts of deleted cameras are admin-only. Hidden alerts answer 404.
| Method | Path | Notes |
|---|---|---|
| GET | `/alerts` | `?siteId&cameraId&severity&status&from&to&limit(1-200, 50)&cursor` → `{alerts, nextCursor}`, newest `startedAt` first |
| GET | `/alerts/summary` | last 24 h: `{since, total, unresolved, bySeverity, byStatus}` (permission-filtered) |
| GET | `/alerts/stream` | SSE: `alert.created` / `alert.updated` with `{reason, alert}`; `: hb` comment every 25 s; ends on logout/session expiry |
| GET | `/alerts/:id` · `/alerts/:id/snapshot` | snapshot is `image/jpeg`, `Cache-Control: private`. The snapshot also accepts `?exp=<unix s>&sig=<HMAC>` (a signed link valid 10 min, bound to the alert id, no cookie needed; 403 when invalid or expired). Push notifications carry such a link. |
| POST | `/alerts/:id/ack` · `/alerts/:id/resolve` | `{alert}`; audited |
| GET | `/alerts/watchers` | A: state of each device event watch (`connected`, `reconnecting`, `auth_failed`, ...) |
| GET/POST | `/sites/:siteId/rules` | A. Rule: `{name, enabled, source: device\|analytics, cameraIds: uuid[]\|null, eventKinds[], objectTypes[], geometry: {zone?, line?}\|null, minDwellSec, schedule: {timezone?, windows: [{days:[0-6], start:'HH:MM', end:'HH:MM'}]}, severity: info\|warning\|critical, cooldownSec, notify}` |
| GET/PATCH/PUT/DELETE | `/sites/:siteId/rules/:ruleId` | A (PATCH and PUT are both partial) |

## Web Push and notification settings (E)
Any signed-in user. A user is pushed an alert only when they may watch its camera live (device-level alerts: admins), notifications are enabled, severity is at least their minimum, site/camera filters include it and, except for `critical`, they are not inside their quiet hours. Push payloads contain only `{alertId, title, body, severity, cameraName, at, tag, image?}`; `image` is a signed relative snapshot link.
| Method | Path | Notes |
|---|---|---|
| GET | `/push/public-key` | `{publicKey}`: the VAPID `applicationServerKey` |
| GET | `/push/subscriptions` | the caller's devices `{id, endpoint, label, createdAt, lastUsedAt, lastError}` |
| POST | `/push/subscriptions` | `{endpoint, keys: {p256dh, auth}}` (PushSubscription JSON); upsert by endpoint; the label comes from the User-Agent. Only public `https` endpoints (no IPs, no internal names) are accepted. |
| DELETE | `/push/subscriptions` | body `{endpoint}`: remove this device |
| DELETE | `/push/subscriptions/:id` | remove one of the caller's other devices |
| POST | `/push/test` | send a test notification to the caller's devices: `{sent, failed, removed}` |
| GET/PUT | `/push/settings` | `{enabled, minSeverity, siteIds: uuid[]\|null, cameraIds: uuid[]\|null, quietHours: {start:'HH:MM', end:'HH:MM', timezone?}\|null}`; GET also returns `options: {sites, cameras}` (only what the user may watch) |

## Workforce Intelligence
See [WORKFORCE.md](WORKFORCE.md#8-api).

## System
| Method | Path | Role |
|---|---|---|
| GET | `/health` | — (`{ok, db}`) |
| GET | `/system/info` | A |
| GET | `/system/audit` | A (last 200 entries) |
