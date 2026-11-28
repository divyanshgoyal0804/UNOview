# Implementation status

Last updated: 2026-11-27. Verification levels used below:

* **Unit/protocol** — automated tests against fixtures or the in-process ONVIF emulator.
* **Pipeline (emulated)** — real binaries (MediaMTX 1.21.4, FFmpeg 8, PostgreSQL 18, Chrome) with an EMULATED device.
* **Hardware** — a physical device. **Nothing has reached this level yet.** No ONVIF device was present on the development network (checked: LAN ARP table and camera ports).

## Phases

| Phase | Feature | State | Verified by |
|---|---|---|---|
| 1 | WS-Discovery Probe (SOAP 1.2, NVT + tds:Device), ProbeMatch parsing, multi-interface sockets, dedup by EPR, XAddr policy validation, timeouts, malformed input, interface errors, coalesced repeat requests | Done | Unit/protocol (real UDP on loopback). Real-LAN run executed: multicast blocked by macOS Local Network permission (`EHOSTUNREACH`), unicast sweep of 192.168.1.0/24 ran, no ONVIF devices present. |
| 1 | Directed unicast probes and subnet sweep (/22–/32) | Done | Unit/protocol, real LAN run |
| 1 | `GET /api/onvif/discover` | Done | API tests |
| 2 | WS-Security PasswordDigest, HTTP Digest, clock-offset compensation, auth error mapping | Done (via `onvif` lib) | Emulator enforces digest, nonce replay and clock window (+2 h skew test) |
| 2 | GetDeviceInformation, GetServices → GetCapabilities fallback, Media1/Media2, profiles, stream URIs, PTZ / Recording / Search / Replay detection, explicit unsupported services | Done | Unit/protocol |
| 2 | NVR channel → camera mapping, device kind classification, vendor adapter selection | Done | Unit/protocol, API tests |
| 3 | Live: RTSP proxy (passthrough) → MediaMTX → WebRTC (WHEP) / LL-HLS; one upstream per camera stream; on-demand | Done | Pipeline (emulated): ffprobe through gateway; Chrome 2×2 / 3×3 WebRTC tiles rendering advancing frames |
| 3 | Single, 2×2, 3×3, 4×4 layouts, fullscreen tile & wall, main/sub selection, status, auto-reconnect with backoff, stall detection, HLS fallback | Done | Chrome (emulated). Reconnect after real camera loss: not exercised. |
| 3 | No credentials in browser / MediaMTX config | Done | API tests assert proxy URLs only |
| 4 | Recording capability detection, FindRecordings + FindEvents (DataPresence) segments, coarse fallback, GetReplayUri | Done | Unit/protocol |
| 4 | Replay via RTSP proxy injecting `Require: onvif-replay`, `Range: clock=`, `Scale`; upstream Digest; URL/SDP rewriting | Done | Unit/protocol (fake RTSP NVR); pipeline (emulated) — the emulated RTSP server ignores Range, so **positioning accuracy is unverified** |
| 4 | Pause/resume, seek, speed (pipeline rebuild), NVR-as-playback-device for a camera | Done | API tests, Chrome |
| 4 | CP Plus / Dahua vendor playback URL fallback | Done | Unit only — **unverified on hardware** |
| 5 | UI: login, overview, live, discovery (+ add), devices, device detail, camera detail, playback timeline, settings (system, users, permissions, sites/edge tokens) | Done | Chrome screenshots (desktop + 390 px mobile) |
| Remote | Edge agent (outbound WSS, token auth, JSON-RPC DeviceGateway, reconnect backoff), edge RTSP proxy advertising VPN host | Done | Integration tests with a real WebSocket. VPN media pull not exercised. |
| DVR/NVR | Recorders **without ONVIF**: CP Plus / Dahua (CGI: magicBox, devVideoInput, mediaFileFind) and Hikvision (ISAPI: deviceInfo, Streaming/channels, ContentMgmt/search) — channels, live URLs, recording search, playback URLs; device-local time handling | Done | Unit/protocol (emulated vendor APIs with HTTP Digest); Docker + Chrome: emulated 8-ch DVR live (4 WebRTC tiles) and playback. **Vendor API formats unverified on hardware.** |
| DVR/NVR | ONVIF Dahua-platform recorders without Profile G: recording search via the Dahua API, playback via vendor URL | Done | Unit/protocol |
| Continuous | Health monitor (60 s, no auto-retry after rejected credentials), sliding user sessions for 24/7 walls, self-healing live paths after media-gateway restart, live status polling in UI, clear stream errors | Done | Server tests |
| Continuous | Playback resumes from the current position after a recorder/network drop (ONVIF `Range`, vendor `starttime` rewrite); long playback windows | Done | Proxy tests (drop + reconnect) |
| Infra | Docker Compose (postgres, mediamtx, server, edge profile), host-network override, Dockerfiles | Done | Server image built and running on Docker Desktop (macOS); WebRTC live and playback verified in Chrome against it. Edge-agent image not built. |

## Automated test results

`npm test` (Vitest) — **125 passed / 0 failed** (8 files; requires local PostgreSQL):

| File | Tests | Scope |
|---|---|---|
| `packages/device-sdk/test/discovery.test.ts` | 31 | Probe generation, ProbeMatch parsing, malformed XML, dedup, multiple interfaces, interface errors, timeouts, coalescing, network policy |
| `packages/device-sdk/test/onvif-adapter.test.ts` | 28 | Auth, clock skew, unreachable/timeout, capabilities, Media1/2 profiles, stream URI handling, recording search, playback URI, vendor fallback, probeDevice |
| `packages/device-sdk/test/replay-proxy.test.ts` | 10 | ONVIF replay handshake, header injection, digest, URL/SDP rewriting, UDP refusal, session security, RTSP framing |
| `apps/server/test/api.test.ts` | 22 | Login/logout/CSRF, SSRF, device add/auth failure, credential encryption at rest, live path wiring, recording search & playback lifecycle, 501 on Profile-S-only, RBAC, per-camera permissions, WHEP session ownership |
| `apps/server/test/edge.test.ts` | 5 | Edge offline, bad token, provisioning, RPC discovery/probe/live via edge, error propagation, revocation |
| `packages/device-sdk/test/vendor-adapters.test.ts` | 11 | Dahua/CP Plus CGI and Hikvision ISAPI adapters (no ONVIF), ONVIF Dahua search fallback, time zones, digest auth, playback resume after drops |
| `apps/server/test/continuous.test.ts` | 8 | DVR add by protocol, vendor live/search/playback, health monitor offline→online, lockout-safe retries, sliding sessions, live path self-heal |
| `apps/server/test/security-units.test.ts` | 10 | AES-GCM envelopes, tampering, key rotation, scrypt, production config guards, RPC codec, CIDR sweep |

Pipeline E2E `npm run test:e2e` (real MediaMTX + FFmpeg + PostgreSQL, emulated device): **9/9 checks passed**.
Browser run (Chrome headless via puppeteer): login, add device through UI, 4 WebRTC tiles playing 640×360 with advancing time, playback started from timeline at 1280×720, pause.

Typecheck: `npm run typecheck` clean for all four workspaces. `npm run build` succeeds; compiled server smoke-tested under `node`.

## Known limitations
* No hardware validation (see HARDWARE_TEST_CHECKLIST.md).
* macOS blocks multicast discovery unless the hosting app has Local Network permission; Docker bridge networks never pass multicast.
* WS-Security passwords are encoded as ASCII by the `onvif` library: non-ASCII device passwords may fail.
* Playback position is estimated from wall time × scale after the upstream PLAY; no RTP-timestamp/clock correlation yet.
* Seek/resume rebuild the pipeline (≈1–3 s); no in-session RTSP PAUSE/PLAY.
* Vendor APIs (Dahua CGI, Hikvision ISAPI) follow public documentation and are only tested against emulators. Hikvision firmwares differ in whether ISAPI times are UTC or local; UNOview assumes local wall-clock.
* Vendor-URL playback has no speed control. ONVIF-only cameras with SD-card recording need Profile G.
* Speed control depends on device `Scale` support; WebRTC playback at >1× is untested on hardware.
* H.265 streams play over WebRTC only in browsers with HEVC WebRTC support; use H.264 substreams otherwise.
* Recording-to-channel matching is heuristic when an NVR returns several recordings without source video tokens (override per camera).
* Live/playback/WHEP state is in-memory: a server restart drops sessions (clients reconnect automatically; paths are reconciled at startup). Single-instance only.
* Remote media uses a VPN pull in the prototype.
* PTZ is detected but not controllable. No events/alarms, no server-side recording, no export.
* TLS is expected from a reverse proxy; the server itself speaks HTTP.
* No MFA / SSO; no password reset flow beyond admin action.

## Remaining implementation tasks (suggested order)
1. **Hardware test pass** on CP Plus cameras and NVRs using the checklist; capture ProbeMatch/SOAP/RTSP traces into fixtures.
2. Replay accuracy: correlate RTP timestamps / `RTP-Info` with `Range` to report true media time; in-session PAUSE/PLAY and Scale changes.
3. Push device/stream health events to the UI (SSE/WebSocket) instead of 30 s polling; alerting (e-mail/webhook) on device offline.
4. Edge media publish over TLS (replace VPN pull); edge-held encrypted credentials.
5. Multi-tenant model (tenants → sites → devices), tenant-scoped RBAC, per-tenant keys.
6. PTZ control, ONVIF events (motion/tamper), snapshot thumbnails.
7. Hikvision (ISAPI) / Axis (VAPIX) adapters; Dahua HTTP API for richer NVR search.
8. Clip export (MP4) from replay sessions.
9. HA: shared session store (Redis) and multiple server instances; MediaMTX clustering.
10. Security hardening: CSP headers, MFA, session listing/revocation UI, credential key rotation job, penetration test.
