-- The work and its evidence survive the Provider session being archived or removed.
CREATE TABLE pa_bots (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL, agent_id TEXT NOT NULL,
  model_id TEXT, effort TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE pa_jobs (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES pa_bots(id),
  title TEXT NOT NULL, goal TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('open','working','waiting','needs_user','done','cancelled')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX pa_jobs_bot ON pa_jobs(bot_id, updated_at);
CREATE TABLE pa_assignments (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES pa_jobs(id),
  session_id TEXT NOT NULL, delivery_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  agent_id TEXT, model_id TEXT, effort TEXT, reason TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','completed','failed','stopped','unknown')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX pa_assignments_work ON pa_assignments(job_id, status);
CREATE TABLE pa_events (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES pa_jobs(id),
  source TEXT NOT NULL CHECK(source IN ('worker','timer','connector','user')),
  kind TEXT NOT NULL, event_key TEXT NOT NULL, payload TEXT NOT NULL, wake INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','claimed','dispatched','handled','suppressed','failed')),
  delivery_id TEXT, error TEXT, created_at INTEGER NOT NULL,
  UNIQUE(job_id, source, event_key)
);
CREATE INDEX pa_events_pending ON pa_events(state, created_at);
CREATE INDEX pa_events_job ON pa_events(job_id, created_at);
CREATE TABLE pa_timers (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES pa_jobs(id),
  timer_key TEXT NOT NULL, due_at INTEGER NOT NULL, note TEXT NOT NULL,
  assignment_id TEXT REFERENCES pa_assignments(id),
  status TEXT NOT NULL CHECK(status IN ('scheduled','fired','cancelled')),
  created_at INTEGER NOT NULL, UNIQUE(job_id, timer_key)
);
CREATE INDEX pa_timers_due ON pa_timers(status, due_at);
