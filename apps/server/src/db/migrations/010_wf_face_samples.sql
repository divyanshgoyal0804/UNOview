-- Learning faces from the cameras. Each face crop the edge sends (with its fingerprint) is a sample.
-- Samples of people the edge could not identify are put into anonymous groups ("clusters") that an admin names.
-- Named samples are what each employee is recognised against. All personal data here is encrypted with the
-- biometric key, access-checked and audited per view, and deleted by retention or on consent withdrawal.

CREATE TABLE wf_face_clusters (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id             uuid NOT NULL,
  model                 text NOT NULL,
  -- Encrypted base64 float32 mean fingerprint of the group's samples.
  centroid_enc          text NOT NULL,
  size                  integer NOT NULL DEFAULT 0,
  first_seen            timestamptz NOT NULL,
  last_seen             timestamptz NOT NULL,
  -- The edge thought it might be this employee (uncertain match), best score seen.
  suggested_employee_id uuid REFERENCES wf_employees(id) ON DELETE SET NULL,
  suggested_score       real
);
CREATE INDEX wf_face_clusters_org_idx ON wf_face_clusters (org_id, branch_id, model);

CREATE TABLE wf_face_samples (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL,
  site_id      uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  camera_id    uuid,
  -- The crossing event the crop belongs to. No foreign key: crops can arrive before the event.
  event_id     uuid NOT NULL,
  seq          smallint NOT NULL,
  captured_at  timestamptz NOT NULL,
  image_enc    text NOT NULL,
  -- Null only for pictures from agents that predate fingerprints (never grouped or matched).
  vector_enc   text,
  model        text,
  quality      real NOT NULL DEFAULT 0,
  -- Five face landmarks [[x,y]...] in the crop's pixels: lets a later face model re-align the stored crop.
  landmarks    jsonb,
  match_score  real,
  cluster_id   uuid REFERENCES wf_face_clusters(id) ON DELETE SET NULL,
  employee_id  uuid REFERENCES wf_employees(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
  source       text NOT NULL DEFAULT 'camera',
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, seq)
);
CREATE INDEX wf_face_samples_org_time_idx ON wf_face_samples (org_id, captured_at);
CREATE INDEX wf_face_samples_cluster_idx ON wf_face_samples (cluster_id) WHERE cluster_id IS NOT NULL;
CREATE INDEX wf_face_samples_employee_idx ON wf_face_samples (employee_id, status) WHERE employee_id IS NOT NULL;

-- "These two samples are different people", from admin corrections. Keeps groups apart when merging.
CREATE TABLE wf_face_negatives (
  a          uuid NOT NULL REFERENCES wf_face_samples(id) ON DELETE CASCADE,
  b          uuid NOT NULL REFERENCES wf_face_samples(id) ON DELETE CASCADE,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (a < b),
  PRIMARY KEY (a, b)
);
CREATE INDEX wf_face_negatives_b_idx ON wf_face_negatives (b);

-- The same marks between groups, so they outlive the pictures they were made on (retention removes pictures
-- by age while a group lives on). Re-pointed when groups merge; gone when a group is named or deleted.
CREATE TABLE wf_face_cluster_negatives (
  a uuid NOT NULL REFERENCES wf_face_clusters(id) ON DELETE CASCADE,
  b uuid NOT NULL REFERENCES wf_face_clusters(id) ON DELETE CASCADE,
  CHECK (a < b),
  PRIMARY KEY (a, b)
);
CREATE INDEX wf_face_cluster_negatives_b_idx ON wf_face_cluster_negatives (b);

-- Pictures captured before fingerprints existed: kept for review until retention removes them.
INSERT INTO wf_face_samples (org_id, branch_id, site_id, camera_id, event_id, seq, captured_at, image_enc)
  SELECT org_id, branch_id, site_id, camera_id, event_id, seq, captured_at, image_enc FROM wf_face_snapshots;
DROP TABLE wf_face_snapshots;
