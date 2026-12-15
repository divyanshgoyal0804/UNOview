-- Log lines shipped from edge machines, so operators can read them in the web interface without shell access.
-- Bounded: time-based retention plus a per-site row cap, both enforced by the application.
CREATE TABLE edge_logs (
  id      bigserial PRIMARY KEY,
  site_id uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  ts      timestamptz NOT NULL,
  level   text NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
  source  text NOT NULL,
  message text NOT NULL
);
CREATE INDEX edge_logs_site_id_idx ON edge_logs (site_id, id DESC);
CREATE INDEX edge_logs_ts_idx ON edge_logs (ts);
