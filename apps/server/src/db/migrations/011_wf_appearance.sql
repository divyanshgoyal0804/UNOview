-- Clothing-colour signature of the person at each crossing (base64 Float32, not personal biometric data), used to
-- attribute a faceless crossing to an employee recognised by face elsewhere the same day.
ALTER TABLE wf_events ADD COLUMN appearance text;
ALTER TABLE wf_events DROP CONSTRAINT wf_events_identity_check;
ALTER TABLE wf_events ADD CONSTRAINT wf_events_identity_check
  CHECK (identity IN ('matched', 'uncertain', 'unknown', 'no_face', 'not_evaluated', 'manual', 'appearance'));
CREATE INDEX wf_events_branch_time_appearance ON wf_events (org_id, branch_id, occurred_at) WHERE appearance IS NOT NULL;
