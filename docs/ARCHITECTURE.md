# UNOview architecture

UNOview is a modular-monolith VMS (central server) plus a separately deployable
edge agent. Both share one device-integration package, so a remote site behaves
exactly like a local one.

```
                         ┌───────────────────────────── central ─────────────────────────────┐
 Browser ──HTTPS──▶ UNOview server (Fastify)                                                   │
   │  React UI       ├─ auth / RBAC / camera permissions      PostgreSQL (devices, encrypted   │
   │                 ├─ device management, discovery API      credentials, users, audit)       │
   │                 ├─ stream manager / playback manager ──API──▶ MediaMTX (media gateway)    │
   │                 ├─ WHEP + HLS signalling proxy  ─────────────▶   │                        │
   │                 ├─ RTSP proxy (live passthrough + ONVIF replay)◀─┘ pulls rtsp://server/…  │
   │                 └─ edge hub (WebSocket, agents dial in)                                   │
   │                        ▲                                                                  │
   └──WebRTC media (ICE 8189)──────────────────────────────────▶ MediaMTX                       │
                            │ outbound WSS (token auth)                                         │
 ┌──── customer site ───────┴───────────────────────────────┐                                  │
 │ Edge agent: DeviceRuntime (discovery, ONVIF, RTSP proxy) ◀── MediaMTX pulls over VPN (proto)│
 │      │ WS-Discovery / SOAP / RTSP                         │                                  │
 │   IP cameras, NVRs                                        │                                  │
 └───────────────────────────────────────────────────────────┘                                  │
```

## Repository layout

| Path | Purpose |
|---|---|
| `packages/device-sdk` | Vendor-neutral device layer: WS-Discovery, network policy (SSRF guard), `DeviceAdapter` interface, ONVIF adapter, Dahua-compatible (CP Plus) adapter, RTSP replay proxy, `DeviceRuntime`, edge RPC protocol, ONVIF emulator (testing only). |
| `apps/server` | Central modular monolith: `modules/auth`, `devices`, `discovery`, `media`, `playback`, `edge`, `system`. |
| `apps/edge-agent` | Edge agent process: `DeviceRuntime` + outbound WebSocket client. |
| `apps/web` | React + TypeScript + Vite + Tailwind UI. |
| `infra/` | MediaMTX config, Dockerfiles. |
| `scripts/` | Emulator stack, real-binary media pipeline E2E. |

## Key design decisions

### 1. Normalized device adapter
The application only talks to `DeviceAdapter` (`packages/device-sdk/src/adapters/adapter.ts`):
device info, capabilities, video sources, media profiles, stream URI, recording
summary/search, playback source. Adapters are selected by an `AdapterRegistry`
that scores factories against `GetDeviceInformation` (manufacturer/model):

* `onvif` — generic ONVIF (Profile S/T/G), always applicable.
* `dahua-compatible` — chosen for CP Plus / Dahua. Same ONVIF behaviour plus a
  vendor playback fallback (`/cam/playback?...` RTSP URL) when ONVIF Replay is absent.

A future Hikvision ISAPI or Axis VAPIX adapter is a new factory; nothing above
the SDK changes. Adapter errors are normalized to `DeviceError` codes
(`AUTH_FAILED`, `TIMEOUT`, `UNREACHABLE`, `NOT_SUPPORTED`, `DEVICE_FAULT`, `BAD_RESPONSE`, `POLICY_VIOLATION`).

### 2. ONVIF library choice
Investigated (Nov 2026):

| Library | Status | Notes |
|---|---|---|
| `onvif` (agsh) 1.1.0 | Maintained (released Nov 2026), Node ≥18, TypeScript, zero deps | Device, Media, **Media2**, PTZ, Events, Recording, **Search**, **Replay**; WS-Security PasswordDigest with device clock compensation (`timeShift`); HTTP Digest (MD5/SHA-256); typed errors; SOAP calls always go to the configured host:port (XAddr host ignored). **Chosen.** |
| `node-onvif` 0.1.7 | Unmaintained since 2018 | No Media2 / Profile G. |
| `onvif-nvt` 0.3.3 | Last release 2022 | Partial Profile G. |

Library limitations handled by UNOview: it encodes WS-Security passwords as ASCII
(non-ASCII passwords will fail on devices requiring PasswordDigest — documented);
single-element lists collapse to objects (normalized with `asArray`); it does not
populate Profile G service URLs from `GetCapabilities` (adapter fills them in).

WS-Discovery is implemented in-house (`discovery/`) because UNOview needs
per-interface sockets, interface error reporting, directed unicast probes and
subnet sweeps (for VPN/VLANs and OS multicast restrictions), strict payload
limits and policy validation of every XAddr.

### 3. Media path: credentials never leave the server process
```
camera RTSP ──▶ UNOview RTSP proxy (session URL, holds credentials, rewrites URLs)
           ──▶ MediaMTX path (sourceOnDemand) ──▶ WebRTC (WHEP) / LL-HLS ──▶ browser
```
* MediaMTX is configured through its v3 API with `source = rtsp://<proxy>/replay/<128-bit session id>/o0/<path>`.
  MediaMTX config therefore contains no camera credentials or addresses.
* One MediaMTX path per camera × stream: one upstream connection fans out to all viewers.
  `sourceOnDemand` pulls the camera only while someone watches.
* The browser never talks to MediaMTX HTTP: WHEP offers and HLS playlists are
  proxied by the server after authentication and camera-permission checks. Only
  the WebRTC ICE port (8189 udp/tcp) is exposed.

### 4. ONVIF recorded playback (Profile G)
ONVIF replay requires RTSP extensions (Streaming Spec): `Require: onvif-replay`
and `Range: clock=<start>-[end]` on PLAY, optional `Scale`, TCP interleaved.
MediaMTX and FFmpeg cannot send these as RTSP clients, so the **RTSP replay
proxy** (`packages/device-sdk/src/rtsp/replay-proxy.ts`) injects them, performs
upstream Digest/Basic auth, rewrites every `rtsp://` URL in headers/SDP into the
proxy namespace, refuses UDP transport, and forwards interleaved RTP untouched.

Search: `FindRecordings` (recording containers, no time filter) →
overlap filter on Earliest/LatestRecording → `FindEvents` for
`tns1:RecordingHistory/Track/DataPresence` to build exact segments; when
FindEvents is unsupported, segments are reported as `coarse` (recording span).
Seek / resume / speed change rebuild the pipeline with a new `PLAY Range`
(portable across NVRs); the UI reconnects on `generation` change.

Playback can come from a different device than live view
(`cameras.playback_device_id` + `playback_channel`): typical "camera live, NVR records" setups.

### 5. Remote / hybrid deployment
* The edge agent dials **out** to `wss://central/api/edge/connect` with a
  per-site token (`<agentId>.<secret>`, SHA-256 hash stored). No inbound ports at the customer site.
* Central → edge calls are JSON-RPC over that socket; the agent executes them
  with the same `DeviceRuntime` used locally (`DeviceGateway` interface).
* On-edge analytics (`apps/edge-agent/src/analytics/`): central pushes `setAnalyticsConfig`
  (enabled analytics rules x cameras, with device refs) on connect and on every rule/device change. Per camera:
  FFmpeg (reads a loopback RTSP proxy session; 640 px, 2 fps, rgb24) -> motion gate -> one shared YOLOX-s
  (onnxruntime, CPU) -> IoU tracker -> zone / line / dwell / schedule evaluation -> `DeviceEvent{source:'analytics'}`
  with an annotated JPEG -> the same central rule engine, cooldown and notifications as device events.
* Media (prototype): the edge's RTSP proxy advertises its VPN address
  (e.g. Tailscale `100.x`), and central MediaMTX pulls from it. Camera RTSP ports
  are never exposed; only the edge proxy port is reachable, over the VPN, and
  restricted to the media gateway's IP (`RTSP_PROXY_ALLOWED_CLIENTS`).
* Production path: replace the VPN pull with edge-initiated publish (RTSP/SRT
  push from an edge MediaMTX to central over TLS), keeping the same session API.

### 6. Security model
* Network policy (`security/network-policy.ts`) gates every XAddr, device URL,
  stream URI, replay URI and proxy upstream: IP literals only, allowed CIDRs,
  explicit deny list (loopback, metadata, multicast), scheme per purpose.
  Device-returned stream URIs are rewritten to the authenticated device host.
* Device credentials: AES-256-GCM envelopes with key id (rotation supported).
  Never returned by the API, never in MediaMTX config, redacted in logs.
* Users: scrypt hashes; opaque session tokens (SHA-256 stored), httpOnly
  SameSite=Strict cookie; Origin check on mutating requests; rate-limited login;
  sessions revoked on password/role/disable change.
* RBAC: `admin` (everything), `operator` (all cameras, live + playback),
  `viewer` (explicit per-camera live/playback grants). Non-admins never receive
  device addresses, profile tokens or stream URIs.
* Discovery endpoint requires admin; a development flag can open it and is refused in production.
* Audit log for logins, device/user/edge changes.

## Data model
See `apps/server/src/db/migrations/001_init.sql` and [DATABASE.md](DATABASE.md).
