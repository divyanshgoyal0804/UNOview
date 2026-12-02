-- PTZ control: per-user permission and an admin override of PTZ auto-detection.
ALTER TABLE camera_permissions ADD COLUMN IF NOT EXISTS can_ptz boolean NOT NULL DEFAULT false;
-- NULL = auto-detect (profile has PTZ), true = force on, false = force off.
ALTER TABLE cameras ADD COLUMN IF NOT EXISTS ptz_override boolean;
