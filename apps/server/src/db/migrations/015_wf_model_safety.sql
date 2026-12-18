-- The lease token changes on every claim and is invalidated by a new selection.
ALTER TABLE wf_face_reembed ADD COLUMN lease uuid, ADD COLUMN skipped integer NOT NULL DEFAULT 0;
-- Keep the encrypted alternate on the sample itself so withdrawal, deletion and retention cover it.
ALTER TABLE wf_face_samples ADD COLUMN previous_model text, ADD COLUMN previous_vector_enc text;
ALTER TABLE wf_face_clusters ALTER COLUMN centroid_enc DROP NOT NULL;
ALTER TABLE wf_face_templates DROP CONSTRAINT wf_face_templates_pkey,
  ADD PRIMARY KEY (employee_id, model);
ALTER TABLE wf_events ADD COLUMN face_model text;
