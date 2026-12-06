-- A local adapter may submit facts to one job. It never receives a Desktop
-- credential, the right to choose a different target, or permission to act.
CREATE TABLE pa_connectors (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES pa_jobs(id),
  name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, wake INTEGER NOT NULL,
  created_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE INDEX pa_connectors_job ON pa_connectors(job_id, revoked_at);
