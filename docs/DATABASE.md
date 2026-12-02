# Database schema

PostgreSQL ≥ 14 (`pgcrypto` for `gen_random_uuid()`). Source of truth:
`apps/server/src/db/migrations/*.sql`, applied in order at server start under an
advisory lock; applied versions are recorded in `schema_migrations`.

| Table | Purpose | Notes |
|---|---|---|
| `users` | Operators of the VMS | `role ∈ {admin, operator, viewer}`, scrypt `password_hash`, case-insensitive unique username. |
| `sessions` | Login sessions | Primary key is SHA-256 of the opaque token; expired rows purged hourly. |
| `sites` | Physical locations | `mode = local` (devices reachable from the server) or `edge` (via edge agent). A default local site with id `00000000-0000-0000-0000-000000000001` is created. |
| `edge_agents` | One agent per edge site | `token_hash` (SHA-256), `revoked`, last-seen metadata, `media_host`. |
| `devices` | Cameras / NVRs / DVRs / encoders | Device service URL (vendor protocols: web base URL) + host, `adapter_id`, `kind ∈ {camera, nvr, dvr, encoder, unknown}`, `protocol ∈ {onvif, dahua, hikvision}`, `connection_options` (`rtspPort`, `channels`), identity fields, `capabilities` (jsonb, normalized), `recording_summary`, `status ∈ {online, offline, auth_failed, error, unknown}`, health fields `last_seen_at`, `latency_ms`. Unique per site by URL and by WS-Discovery endpoint reference. |
| `device_credentials` | Device login | `username_enc`, `password_enc` = AES-256-GCM envelopes `v1.<keyId>.<iv>.<tag>.<ciphertext>`. Never returned by the API. |
| `media_profiles` | Profiles per device | Media1/Media2 or `vendor` (CP Plus/Dahua, Hikvision URL schemes), encoder settings, main/sub role, credential-free stream URI. |
| `cameras` | One per video source (IP camera, or NVR channel) | `main_profile_token`, `sub_profile_token`, optional `recording_token`, optional `playback_device_id` + `playback_channel` (record-on-NVR setups), `enabled`. |
| `camera_permissions` | Viewer grants | `(user_id, camera_id)` with `can_live`, `can_playback`. Admin/operator do not need rows. |
| `alert_rules` | Per-site alert rules | `source ∈ {device, analytics}`, `camera_ids` (NULL = all), `event_kinds`, `object_types`, `geometry` (analytics), `schedule` (jsonb, IANA zone, windows may cross midnight), `severity`, `cooldown_sec`, `notify`. Four defaults are seeded per site (person-after-hours is disabled). |
| `alerts` | Rule matches | One row per (rule, camera) within the cooldown; repeats bump `count`/`last_at`. `snapshot` bytea (JPEG ≤ 512 KB), `status ∈ {new, acknowledged, resolved}`. Deleted daily after `ALERT_RETENTION_DAYS`. |
| `system_settings` | Server-generated secrets | Key/value; holds the VAPID key pair (`vapid_private_key` is a `CredentialCipher` envelope). |
| `push_subscriptions` | Web Push devices | One row per browser install (`endpoint` unique), bound to the creating session (`session_hash`, deleted with it on logout, expiry, disable or password reset), `p256dh`, `auth`, device `label`, `last_used_at`, `last_error`. Rows the push service reports as gone (404/410) are deleted. |
| `notification_settings` | Per-user notification preferences | `enabled`, `min_severity`, `site_ids`/`camera_ids` (NULL = all), quiet hours (`quiet_start`, `quiet_end`, `timezone`). No row = defaults (on, warning and above). |
| `audit_log` | Security-relevant actions | login success/failure, device/user/edge changes. |

Relationships: `sites 1─* devices 1─* cameras`, `devices 1─1 device_credentials`,
`devices 1─* media_profiles`, `sites 1─0..1 edge_agents`, `users *─* cameras` via
`camera_permissions`. Deleting a device cascades to its cameras, profiles and credentials.
