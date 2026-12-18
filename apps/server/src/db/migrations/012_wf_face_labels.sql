-- Admins can name recurring people who are not employees (a courier, a cleaner, a regular visitor) without
-- creating an employee. A labelled group is a kept "known person": retention keeps it (capped at its newest pictures).
ALTER TABLE wf_face_clusters
  ADD COLUMN label       text,
  ADD COLUMN label_kind  text CHECK (label_kind IN ('visitor', 'contractor', 'other')),
  ADD COLUMN labelled_at timestamptz,
  ADD COLUMN labelled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT wf_face_clusters_label_pair CHECK ((label IS NULL) = (label_kind IS NULL));
