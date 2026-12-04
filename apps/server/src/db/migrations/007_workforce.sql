-- Workforce Intelligence: organisation tenancy, employees, consent, attendance, visitors, occupancy.
-- Employees, visits, events and attendance are never hard-deleted by the application (retention jobs aside).

CREATE TABLE wf_organisations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  timezone    text NOT NULL,
  -- Overrides of the application defaults (see modules/workforce/settings.ts).
  settings    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX wf_organisations_name ON wf_organisations (lower(name));

CREATE TABLE wf_branches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  name        text NOT NULL,
  timezone    text,
  settings    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id)
);
CREATE UNIQUE INDEX wf_branches_name ON wf_branches (org_id, lower(name));

-- A VMS site belongs to at most one branch, and therefore to at most one organisation.
ALTER TABLE sites ADD COLUMN wf_branch_id uuid REFERENCES wf_branches(id) ON DELETE SET NULL;
CREATE INDEX sites_wf_branch ON sites (wf_branch_id);

-- Buildings, floors and zones inside a site.
CREATE TABLE wf_locations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  site_id     uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  parent_id   uuid REFERENCES wf_locations(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('building', 'floor', 'zone')),
  name        text NOT NULL,
  capacity    integer CHECK (capacity > 0),
  restricted  boolean NOT NULL DEFAULT false
);
CREATE INDEX wf_locations_site ON wf_locations (site_id);

CREATE TABLE wf_members (
  org_id      uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('org_admin', 'hr_admin', 'branch_manager', 'security_manager', 'security_guard', 'employee')),
  -- NULL = every branch of the organisation.
  branch_ids  uuid[],
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX wf_members_user ON wf_members (user_id);

CREATE TABLE wf_departments (
  id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id  uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  name    text NOT NULL
);
CREATE UNIQUE INDEX wf_departments_name ON wf_departments (org_id, lower(name));

CREATE TABLE wf_shifts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  name          text NOT NULL,
  -- Local wall-clock times in the branch time zone; end <= start means the shift runs overnight.
  start_time    text NOT NULL,
  end_time      text NOT NULL,
  grace_in_min  integer NOT NULL DEFAULT 10 CHECK (grace_in_min >= 0),
  grace_out_min integer NOT NULL DEFAULT 10 CHECK (grace_out_min >= 0),
  break_min     integer NOT NULL DEFAULT 0 CHECK (break_min >= 0),
  expected_min  integer NOT NULL CHECK (expected_min > 0),
  half_day_min  integer NOT NULL CHECK (half_day_min >= 0),
  working_days  integer[] NOT NULL DEFAULT '{1,2,3,4,5}',
  archived      boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX wf_shifts_name ON wf_shifts (org_id, lower(name)) WHERE NOT archived;

CREATE TABLE wf_employees (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id         uuid NOT NULL REFERENCES wf_branches(id),
  site_id           uuid REFERENCES sites(id) ON DELETE SET NULL,
  location_id       uuid REFERENCES wf_locations(id) ON DELETE SET NULL,
  -- Login used for self-service, if the person has one.
  user_id           uuid REFERENCES users(id) ON DELETE SET NULL,
  employee_code     text NOT NULL,
  full_name         text NOT NULL,
  email             text,
  phone             text,
  department_id     uuid REFERENCES wf_departments(id) ON DELETE SET NULL,
  designation       text,
  manager_id        uuid REFERENCES wf_employees(id) ON DELETE SET NULL,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'archived')),
  joined_on         date,
  left_on           date,
  -- 'face' = camera recognition (needs consent + template); 'manual' = the non-biometric alternative.
  attendance_method text NOT NULL DEFAULT 'manual' CHECK (attendance_method IN ('face', 'manual')),
  -- Per-employee overrides of the shift.
  working_days      integer[],
  expected_min      integer CHECK (expected_min > 0),
  grace_in_min      integer CHECK (grace_in_min >= 0),
  -- Profile photograph (ID badge). Separate from biometric enrollment and never used for matching.
  photo             bytea,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX wf_employees_code ON wf_employees (org_id, lower(employee_code));
CREATE UNIQUE INDEX wf_employees_user ON wf_employees (org_id, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX wf_employees_branch ON wf_employees (org_id, branch_id, status);
CREATE INDEX wf_employees_department ON wf_employees (department_id);

CREATE TABLE wf_shift_assignments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id  uuid NOT NULL REFERENCES wf_employees(id) ON DELETE CASCADE,
  shift_id     uuid NOT NULL REFERENCES wf_shifts(id),
  from_date    date NOT NULL,
  to_date      date,
  CHECK (to_date IS NULL OR to_date >= from_date)
);
CREATE INDEX wf_shift_assignments_employee ON wf_shift_assignments (employee_id, from_date);

CREATE TABLE wf_consents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id  uuid NOT NULL REFERENCES wf_employees(id) ON DELETE CASCADE,
  version      text NOT NULL,
  -- 'self' = granted by the signed-in employee; 'recorded' = HR recorded a signed form (reference required).
  method       text NOT NULL CHECK (method IN ('self', 'recorded')),
  reference    text,
  granted_at   timestamptz NOT NULL DEFAULT now(),
  granted_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_at timestamptz,
  withdrawn_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX wf_consents_employee ON wf_consents (employee_id, granted_at DESC);
CREATE UNIQUE INDEX wf_consents_active ON wf_consents (employee_id) WHERE withdrawn_at IS NULL;

-- Encrypted face template (AES-256-GCM envelope). Deleted on withdrawal; never returned by any API.
CREATE TABLE wf_face_templates (
  employee_id  uuid PRIMARY KEY REFERENCES wf_employees(id) ON DELETE CASCADE,
  consent_id   uuid NOT NULL REFERENCES wf_consents(id) ON DELETE CASCADE,
  vector_enc   text NOT NULL,
  model        text NOT NULL,
  samples      integer NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE wf_camera_configs (
  camera_id        uuid PRIMARY KEY REFERENCES cameras(id) ON DELETE CASCADE,
  org_id           uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  enabled          boolean NOT NULL DEFAULT true,
  mode             text NOT NULL CHECK (mode IN ('entry', 'exit', 'bidirectional', 'monitoring')),
  line             jsonb,
  -- 'premises' = crossing enters/leaves the premises (drives attendance); 'internal' = moves between zones.
  boundary         text NOT NULL DEFAULT 'premises' CHECK (boundary IN ('premises', 'internal')),
  -- Zone on the "in" side and on the "out" side of the line.
  location_id      uuid REFERENCES wf_locations(id) ON DELETE SET NULL,
  from_location_id uuid REFERENCES wf_locations(id) ON DELETE SET NULL,
  fps              real NOT NULL DEFAULT 4,
  frame_width      integer NOT NULL DEFAULT 1280,
  cooldown_sec     integer NOT NULL DEFAULT 30,
  min_person_score real NOT NULL DEFAULT 0.5,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE wf_visits (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id        uuid NOT NULL REFERENCES wf_branches(id),
  site_id          uuid REFERENCES sites(id) ON DELETE SET NULL,
  location_id      uuid REFERENCES wf_locations(id) ON DELETE SET NULL,
  full_name        text NOT NULL,
  phone            text,
  company          text,
  purpose          text,
  category         text NOT NULL CHECK (category IN ('guest', 'vendor', 'contractor', 'delivery', 'interview', 'maintenance', 'other')),
  host_employee_id uuid REFERENCES wf_employees(id) ON DELETE SET NULL,
  status           text NOT NULL CHECK (status IN ('pending_approval', 'approved', 'rejected', 'checked_in', 'checked_out', 'cancelled')),
  source           text NOT NULL DEFAULT 'reception' CHECK (source IN ('reception', 'pre_registration', 'camera_review')),
  pass_code        text NOT NULL,
  approved_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at      timestamptz,
  expected_at      timestamptz,
  expected_min     integer NOT NULL DEFAULT 120 CHECK (expected_min > 0),
  checked_in_at    timestamptz,
  checked_out_at   timestamptz,
  close_reason     text,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  anonymised_at    timestamptz
);
CREATE UNIQUE INDEX wf_visits_pass ON wf_visits (pass_code);
CREATE INDEX wf_visits_org ON wf_visits (org_id, created_at DESC);
CREATE INDEX wf_visits_active ON wf_visits (org_id, status) WHERE status IN ('pending_approval', 'approved', 'checked_in');

-- Every observation that can affect attendance or occupancy. `id` is the edge event id (idempotency).
CREATE TABLE wf_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id        uuid NOT NULL REFERENCES wf_branches(id),
  site_id          uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  camera_id        uuid REFERENCES cameras(id) ON DELETE SET NULL,
  boundary         text NOT NULL DEFAULT 'premises' CHECK (boundary IN ('premises', 'internal')),
  location_id      uuid REFERENCES wf_locations(id) ON DELETE SET NULL,
  from_location_id uuid REFERENCES wf_locations(id) ON DELETE SET NULL,
  direction        text NOT NULL CHECK (direction IN ('in', 'out', 'seen')),
  occurred_at      timestamptz NOT NULL,
  received_at      timestamptz NOT NULL DEFAULT now(),
  source           text NOT NULL CHECK (source IN ('camera', 'manual', 'pass')),
  person_type      text NOT NULL CHECK (person_type IN ('employee', 'visitor', 'contractor', 'unknown')),
  employee_id      uuid REFERENCES wf_employees(id) ON DELETE SET NULL,
  visit_id         uuid REFERENCES wf_visits(id) ON DELETE SET NULL,
  identity         text NOT NULL CHECK (identity IN ('matched', 'uncertain', 'unknown', 'no_face', 'not_evaluated', 'manual')),
  score            real,
  person_score     real,
  track_id         integer,
  review           text NOT NULL DEFAULT 'none' CHECK (review IN ('none', 'pending', 'confirmed', 'rejected')),
  reviewed_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at      timestamptz,
  -- Duplicate of another observation: kept for audit, ignored by attendance and occupancy.
  suppressed       boolean NOT NULL DEFAULT false,
  note             text,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX wf_events_org_time ON wf_events (org_id, occurred_at DESC, id);
CREATE INDEX wf_events_employee_time ON wf_events (employee_id, occurred_at) WHERE employee_id IS NOT NULL;
CREATE INDEX wf_events_site_time ON wf_events (site_id, occurred_at);
CREATE INDEX wf_events_pending ON wf_events (org_id, occurred_at DESC) WHERE review = 'pending';

CREATE TABLE wf_attendance_days (
  employee_id   uuid NOT NULL REFERENCES wf_employees(id) ON DELETE CASCADE,
  work_date     date NOT NULL,
  org_id        uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL REFERENCES wf_branches(id),
  department_id uuid REFERENCES wf_departments(id) ON DELETE SET NULL,
  shift_id      uuid REFERENCES wf_shifts(id) ON DELETE SET NULL,
  status        text NOT NULL CHECK (status IN ('present', 'late', 'absent', 'half_day', 'on_leave', 'holiday', 'weekly_off', 'pending_verification', 'incomplete', 'expected')),
  scheduled     boolean NOT NULL,
  closed        boolean NOT NULL,
  inside        boolean NOT NULL,
  late          boolean NOT NULL,
  early         boolean NOT NULL,
  first_in      timestamptz,
  last_out      timestamptz,
  premises_sec  integer NOT NULL,
  outside_sec   integer,
  work_sec      integer NOT NULL,
  expected_sec  integer NOT NULL,
  late_sec      integer NOT NULL,
  early_sec     integer NOT NULL,
  overtime_sec  integer NOT NULL,
  sessions      jsonb NOT NULL DEFAULT '[]',
  flags         text[] NOT NULL DEFAULT '{}',
  verification  text NOT NULL CHECK (verification IN ('verified', 'pending', 'manual', 'none')),
  computed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, work_date)
);
CREATE INDEX wf_attendance_days_org ON wf_attendance_days (org_id, work_date);
CREATE INDEX wf_attendance_days_branch ON wf_attendance_days (branch_id, work_date);

-- Manual corrections and employee correction requests. Raw events are never edited.
CREATE TABLE wf_adjustments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL REFERENCES wf_employees(id) ON DELETE CASCADE,
  work_date     date NOT NULL,
  first_in      timestamptz,
  last_out      timestamptz,
  status        text CHECK (status IN ('present', 'absent', 'half_day', 'on_leave')),
  reason        text NOT NULL,
  state         text NOT NULL CHECK (state IN ('pending', 'approved', 'rejected')),
  requested_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  decided_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at    timestamptz
);
CREATE INDEX wf_adjustments_employee ON wf_adjustments (employee_id, work_date);
CREATE INDEX wf_adjustments_pending ON wf_adjustments (org_id) WHERE state = 'pending';

CREATE TABLE wf_holidays (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id uuid REFERENCES wf_branches(id) ON DELETE CASCADE,
  date      date NOT NULL,
  name      text NOT NULL
);
CREATE UNIQUE INDEX wf_holidays_unique ON wf_holidays (org_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), date);

CREATE TABLE wf_leaves (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES wf_employees(id) ON DELETE CASCADE,
  from_date   date NOT NULL,
  to_date     date NOT NULL,
  type        text NOT NULL,
  status      text NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'cancelled')),
  CHECK (to_date >= from_date)
);
CREATE INDEX wf_leaves_employee ON wf_leaves (employee_id, from_date);

-- Operator override of the number of unidentified people inside a site at a given moment.
CREATE TABLE wf_occupancy_corrections (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  site_id       uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  unknown_count integer NOT NULL CHECK (unknown_count >= 0),
  reason        text NOT NULL,
  at            timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX wf_occupancy_corrections_site ON wf_occupancy_corrections (site_id, at);

CREATE TABLE wf_occupancy_snapshots (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id   uuid NOT NULL REFERENCES wf_branches(id) ON DELETE CASCADE,
  site_id     uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  at          timestamptz NOT NULL,
  total       integer NOT NULL,
  employees   integer NOT NULL,
  visitors    integer NOT NULL,
  contractors integer NOT NULL,
  unknown     integer NOT NULL,
  freshness   text NOT NULL
);
CREATE INDEX wf_occupancy_snapshots_org ON wf_occupancy_snapshots (org_id, at);

CREATE TABLE wf_camera_health (
  camera_id       uuid PRIMARY KEY REFERENCES cameras(id) ON DELETE CASCADE,
  reported_at     timestamptz NOT NULL,
  last_frame_at   timestamptz,
  frames_analysed integer NOT NULL DEFAULT 0,
  avg_ms          integer NOT NULL DEFAULT 0,
  errors          integer NOT NULL DEFAULT 0,
  last_error      text
);

CREATE TABLE wf_edge_health (
  site_id     uuid PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  reported_at timestamptz,
  models      jsonb,
  queued      integer NOT NULL DEFAULT 0,
  dropped     integer NOT NULL DEFAULT 0,
  status      jsonb
);

-- Periods in which a premises camera was not observing: attendance evidence for them is incomplete.
CREATE TABLE wf_coverage_gaps (
  id        bigserial PRIMARY KEY,
  site_id   uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  camera_id uuid NOT NULL REFERENCES cameras(id) ON DELETE CASCADE,
  from_at   timestamptz NOT NULL,
  to_at     timestamptz,
  reason    text NOT NULL
);
CREATE INDEX wf_coverage_gaps_site ON wf_coverage_gaps (site_id, from_at);
CREATE UNIQUE INDEX wf_coverage_gaps_open ON wf_coverage_gaps (camera_id) WHERE to_at IS NULL;

CREATE TABLE wf_notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id  uuid REFERENCES wf_branches(id) ON DELETE CASCADE,
  type       text NOT NULL,
  severity   text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  title      text NOT NULL,
  body       text NOT NULL,
  dedupe_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, dedupe_key)
);
CREATE INDEX wf_notifications_org ON wf_notifications (org_id, created_at DESC);

CREATE TABLE wf_notification_reads (
  notification_id uuid NOT NULL REFERENCES wf_notifications(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (notification_id, user_id)
);

CREATE TABLE wf_reports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id    uuid REFERENCES wf_branches(id) ON DELETE CASCADE,
  report_date  date NOT NULL,
  data         jsonb NOT NULL,
  summary      text NOT NULL,
  generated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX wf_reports_unique ON wf_reports (org_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), report_date);
