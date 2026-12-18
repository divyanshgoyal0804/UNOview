-- Inside cameras: recognise people anywhere in view and count the sightings for attendance.
ALTER TABLE wf_camera_configs DROP CONSTRAINT IF EXISTS wf_camera_configs_mode_check;
ALTER TABLE wf_camera_configs ADD CONSTRAINT wf_camera_configs_mode_check CHECK (mode IN ('entry', 'exit', 'bidirectional', 'monitoring', 'inner'));

-- Tracks currently in view, reported by the edge agent (an estimate of people in the room).
ALTER TABLE wf_camera_health ADD COLUMN IF NOT EXISTS people_in_view integer;
