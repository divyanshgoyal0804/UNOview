-- UNOview initial schema

CREATE EXTENSION IF NOT EXISTS pgcrypto; -- gen_random_uuid()

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username      text NOT NULL,
  display_name  text,
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
  disabled      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);
CREATE UNIQUE INDEX users_username_lower ON users (lower(username));

-- Opaque session tokens; only the SHA-256 of the token is stored.
CREATE TABLE sessions (
  token_hash  text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  ip          text,
  user_agent  text
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expiry ON sessions (expires_at);

-- A site is a physical location. 'local' = devices reachable from the central server,
-- 'edge' = devices reachable only through an edge agent at that site.
CREATE TABLE sites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  mode        text NOT NULL CHECK (mode IN ('local', 'edge')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE edge_agents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id        uuid NOT NULL UNIQUE REFERENCES sites(id) ON DELETE CASCADE,
  name           text NOT NULL,
  token_hash     text NOT NULL,
  revoked        boolean NOT NULL DEFAULT false,
  last_seen_at   timestamptz,
  agent_version  text,
  agent_hostname text,
  media_host     text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE devices (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id             uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  name                text NOT NULL,
  endpoint_reference  text,
  device_service_url  text NOT NULL,
  host                text NOT NULL,
  adapter_id          text NOT NULL DEFAULT 'onvif',
  kind                text NOT NULL DEFAULT 'unknown' CHECK (kind IN ('camera', 'nvr', 'encoder', 'unknown')),
  manufacturer        text,
  model               text,
  firmware_version    text,
  serial_number       text,
  hardware_id         text,
  scopes              jsonb NOT NULL DEFAULT '[]',
  capabilities        jsonb,
  recording_summary   jsonb,
  status              text NOT NULL DEFAULT 'unknown' CHECK (status IN ('online', 'offline', 'auth_failed', 'error', 'unknown')),
  status_message      text,
  last_probe_at       timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (site_id, device_service_url)
);
CREATE UNIQUE INDEX devices_site_epr ON devices (site_id, endpoint_reference) WHERE endpoint_reference IS NOT NULL;

-- Encrypted at rest (AES-256-GCM envelope, see CredentialCipher). Never returned by the API.
CREATE TABLE device_credentials (
  device_id     uuid PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  username_enc  text NOT NULL,
  password_enc  text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE media_profiles (
  device_id          uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  token              text NOT NULL,
  name               text NOT NULL,
  media_service      text NOT NULL CHECK (media_service IN ('media1', 'media2')),
  video_source_token text,
  encoding           text,
  width              integer,
  height             integer,
  frame_rate         real,
  bitrate_kbps       integer,
  role               text,
  has_ptz            boolean NOT NULL DEFAULT false,
  -- Credential-free URI as returned (and host-normalized) from the device.
  stream_uri         text,
  PRIMARY KEY (device_id, token)
);

-- A camera is one video source: a standalone IP camera, or one NVR channel.
CREATE TABLE cameras (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id           uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  channel             integer NOT NULL,
  video_source_token  text NOT NULL,
  name                text NOT NULL,
  main_profile_token  text,
  sub_profile_token   text,
  -- Recording that holds this channel's footage (NVR), if known.
  recording_token     text,
  -- Optional: device (usually an NVR) that records this camera, for playback
  -- independent from live streaming.
  playback_device_id  uuid REFERENCES devices(id) ON DELETE SET NULL,
  playback_channel    integer,
  enabled             boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (device_id, video_source_token)
);

CREATE TABLE camera_permissions (
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  camera_id     uuid NOT NULL REFERENCES cameras(id) ON DELETE CASCADE,
  can_live      boolean NOT NULL DEFAULT true,
  can_playback  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, camera_id)
);

CREATE TABLE audit_log (
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  action    text NOT NULL,
  target    text,
  detail    jsonb,
  ip        text
);
CREATE INDEX audit_log_at ON audit_log (at DESC);

-- Default local site so a single-site deployment works out of the box.
INSERT INTO sites (id, name, mode) VALUES ('00000000-0000-0000-0000-000000000001', 'Local site', 'local');
