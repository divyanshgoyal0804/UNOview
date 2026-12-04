# Workforce Intelligence — design and implementation plan

Date: 2026-12-04. Status: user asked for implementation without an approval round; calls below are marked as such.

## What exists today (and is reused)

* Central: Fastify modular monolith, PostgreSQL, numbered SQL migrations, cookie sessions, roles
  `admin | operator | viewer`, camera permissions, `audit_log`, `CredentialCipher` (AES-256-GCM).
* `sites` (local | edge) are the only grouping. **There is no organisation/branch tenancy.**
* Edge agent: outbound WSS, JSON-RPC, `setAnalyticsConfig`; FFmpeg -> motion gate -> YOLOX-s -> IoU tracker -> rules.
* Notifications: alerts, SSE, Web Push. **There is no email delivery.**
* Web: React + Tailwind design system (`apps/web/DESIGN.md`), no chart library, no UI test setup.

## Approaches considered

1. Separate attendance service — rejected: duplicates auth, camera management and the edge link.
2. Run face recognition centrally — rejected: needs frames or crops to leave the site, and a model runtime in the server.
3. **Chosen:** a `workforce` module inside the server and one inside the edge agent. Edge does all vision
   (including enrollment feature extraction over an RPC); central owns identity records, attendance rules and history.

## Calls

* Tenancy is enforced **inside the workforce module** (`wf_organisations`, `wf_members`, branch scoping).
  The existing platform `admin` manages organisations. VMS permissions are unchanged.
* Models: YuNet 2023mar (MIT) and SFace 2021dec (Apache-2.0) from OpenCV Zoo, SHA-256 pinned.
* Templates: encrypted at rest, sent to the edge over the authenticated socket, held in memory only.
* Edge events are batched, persisted in a bounded on-disk outbox, acknowledged by central, idempotent by event id.
* The edge never decides attendance status.
* Protocol version stays 2: the new messages and RPCs are additive, so old agents keep working for video.
* Email: optional SMTP (`nodemailer`), off unless configured.
* Web QR: `qrcode-generator`. Charts: small SVG components. CSV/XLSX: small in-house reader/writer.
* No liveness / anti-spoofing is claimed.

## Order of work

1. Migration 007 and shared protocol types.
2. Pure logic, test first: time zones, attendance engine, occupancy replay, tabular files.
3. Server services, routes, edge ingest, config push, jobs, notifications.
4. Edge: face detect/align/quality/embed/match, crossing pipeline, outbox, wiring.
5. Web pages.
6. Docs, setup scripts, full test/build verification.
