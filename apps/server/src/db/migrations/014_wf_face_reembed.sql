-- Switching an organisation's face model: stored camera fingerprints are recomputed from the stored crops in the
-- background. One row per organisation; persisted so that a restart resumes where it stopped.
CREATE TABLE wf_face_reembed (
  org_id     uuid PRIMARY KEY REFERENCES wf_organisations(id) ON DELETE CASCADE,
  -- The model being switched to.
  model      text NOT NULL,
  -- pending: queued; running: a batch is in flight; waiting: no edge online or the agent failed (retried by the jobs tick); done.
  status     text NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'done')),
  done       integer NOT NULL DEFAULT 0,
  total      integer NOT NULL DEFAULT 0,
  error      text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
