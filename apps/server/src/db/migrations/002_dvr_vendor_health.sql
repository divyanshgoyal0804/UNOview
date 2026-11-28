-- DVR support, vendor-API (non-ONVIF) devices, background health monitoring.

ALTER TABLE devices DROP CONSTRAINT IF EXISTS devices_kind_check;
ALTER TABLE devices ADD CONSTRAINT devices_kind_check CHECK (kind IN ('camera', 'nvr', 'dvr', 'encoder', 'unknown'));

-- Per-device settings for vendor adapters: { "rtspPort": 554, "channels": 8 }
ALTER TABLE devices ADD COLUMN IF NOT EXISTS connection_options jsonb NOT NULL DEFAULT '{}';
-- How the device is integrated: 'onvif' (adapter auto-selected) or a fixed vendor API.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS protocol text NOT NULL DEFAULT 'onvif' CHECK (protocol IN ('onvif', 'dahua', 'hikvision'));
-- Health monitor bookkeeping.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS latency_ms integer;

ALTER TABLE media_profiles DROP CONSTRAINT IF EXISTS media_profiles_media_service_check;
ALTER TABLE media_profiles ADD CONSTRAINT media_profiles_media_service_check CHECK (media_service IN ('media1', 'media2', 'vendor'));
