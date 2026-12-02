-- Device events -> rules -> alerts (spec section D).

CREATE TABLE alert_rules (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id        uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  name           text NOT NULL,
  enabled        boolean NOT NULL DEFAULT true,
  -- 'device' = the recorder's own analytics; 'analytics' = on-edge ML (events carry the rule id).
  source         text NOT NULL DEFAULT 'device' CHECK (source IN ('device', 'analytics')),
  -- NULL = every camera in the site.
  camera_ids     uuid[],
  event_kinds    text[] NOT NULL DEFAULT '{}',
  -- Human | Vehicle | ...; empty = any.
  object_types   text[] NOT NULL DEFAULT '{}',
  -- Analytics only: {zone?: [[x,y],...], line?: {a:[x,y], b:[x,y], direction}} in normalized 0..1 coordinates.
  geometry       jsonb,
  min_dwell_sec  integer NOT NULL DEFAULT 0 CHECK (min_dwell_sec >= 0),
  -- {timezone?: IANA, windows: [{days: [0-6], start: 'HH:MM', end: 'HH:MM'}]}; no windows = always.
  schedule       jsonb NOT NULL DEFAULT '{"windows": []}',
  severity       text NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
  cooldown_sec   integer NOT NULL DEFAULT 120 CHECK (cooldown_sec >= 0),
  notify         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX alert_rules_site ON alert_rules (site_id);

CREATE TABLE alerts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id         uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  -- Kept (NULL) when the camera/device/rule is deleted so history survives; such alerts are admin-only.
  camera_id       uuid REFERENCES cameras(id) ON DELETE SET NULL,
  device_id       uuid REFERENCES devices(id) ON DELETE SET NULL,
  rule_id         uuid REFERENCES alert_rules(id) ON DELETE SET NULL,
  -- Device-level alerts (storage, login failure) have no camera by nature; they are admin-only too.
  device_level    boolean NOT NULL DEFAULT false,
  source          text NOT NULL DEFAULT 'device' CHECK (source IN ('device', 'analytics')),
  kind            text NOT NULL,
  severity        text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  title           text NOT NULL,
  detail          jsonb,
  started_at      timestamptz NOT NULL DEFAULT now(),
  last_at         timestamptz NOT NULL DEFAULT now(),
  count           integer NOT NULL DEFAULT 1,
  snapshot        bytea,
  status          text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'acknowledged', 'resolved')),
  acknowledged_by uuid REFERENCES users(id) ON DELETE SET NULL,
  acknowledged_at timestamptz,
  resolved_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  resolved_at     timestamptz
);
CREATE INDEX alerts_started ON alerts (started_at DESC, id DESC);
CREATE INDEX alerts_last ON alerts (last_at);
CREATE INDEX alerts_dedupe ON alerts (rule_id, camera_id, last_at DESC);
CREATE INDEX alerts_site_status ON alerts (site_id, status);

-- Default rules for every existing site (new sites are seeded by the application).
INSERT INTO alert_rules (site_id, name, enabled, source, event_kinds, object_types, schedule, severity, cooldown_sec)
SELECT s.id, r.name, r.enabled, 'device', r.kinds, r.objs, r.schedule::jsonb, r.severity, r.cooldown
FROM sites s
CROSS JOIN (VALUES
  ('Camera tampered',            true,  ARRAY['tamper']::text[],                                   ARRAY[]::text[],        '{"windows": []}',                                                                    'critical', 300),
  ('Video lost',                 true,  ARRAY['video_loss']::text[],                               ARRAY[]::text[],        '{"windows": []}',                                                                    'critical', 300),
  ('Recorder storage problem',   true,  ARRAY['storage']::text[],                                  ARRAY[]::text[],        '{"windows": []}',                                                                    'critical', 3600),
  ('Person after hours',         false, ARRAY['person','intrusion','line_crossing']::text[],       ARRAY['Human']::text[], '{"windows": [{"days": [0,1,2,3,4,5,6], "start": "22:00", "end": "06:00"}]}',        'warning',  120)
) AS r(name, enabled, kinds, objs, schedule, severity, cooldown);
