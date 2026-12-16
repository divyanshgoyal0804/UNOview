-- Opt-in face crops of people the edge could not identify, for a human to look at in the review screen.
-- Personal data: encrypted with the biometric key, access-checked and audited per view, deleted after
-- the organisation's retention period (retention.facesDays, default 7).
CREATE TABLE wf_face_snapshots (
  -- The crossing event the pictures belong to. No foreign key: the pictures can arrive before the event.
  event_id    uuid NOT NULL,
  seq         smallint NOT NULL,
  org_id      uuid NOT NULL REFERENCES wf_organisations(id) ON DELETE CASCADE,
  branch_id   uuid NOT NULL,
  site_id     uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  camera_id   uuid,
  captured_at timestamptz NOT NULL,
  image_enc   text NOT NULL,
  PRIMARY KEY (event_id, seq)
);
CREATE INDEX wf_face_snapshots_org_time_idx ON wf_face_snapshots (org_id, captured_at);
