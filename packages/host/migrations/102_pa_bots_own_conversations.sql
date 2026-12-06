-- migration:no-transaction
-- Bots own their work (docs/bots-design.md, owner decisions 2026-12-04).
--
-- Before: every job had its own chat; events, Workers, follow-up timers and
-- connectors belonged to the job. After: a bot has exactly one conversation
-- with the owner and owns its Workers, events, follow-ups and connectors.
-- Jobs stay as work items (title, goal, status) without a chat of their own.
--
-- What this migration does, without dropping any row:
--   * pa_bots gains its conversation, workspace and Task columns. The
--     conversation itself needs a live Agent, so the Host creates it at
--     runtime (PaBotConversations); the workspace is taken from the bot's
--     most recent job chat.
--   * pa_jobs.session_id becomes nullable: a pre-0.7 job chat stays linked as
--     read-only history (the chat is marked completed, which the clients
--     already treat as read-only); new work items have no chat.
--   * pa_assignments, pa_events and pa_timers are re-keyed to the bot, keeping
--     the job as an optional work-item link. An event or timer key that two
--     jobs of one bot happened to share keeps its first owner and is prefixed
--     with the job id for the others, so idempotency stays exact.
--   * A claimed (in-flight) event is resolved from the Tool ledger: adopted
--     when its delivery exists, failed when the outcome is unknown, released
--     otherwise. Events are never replayed blindly.
--   * pa_connectors move from the job to its bot. Connectors of a job that was
--     already closed (they answered 409) are revoked rather than allowed to
--     wake the bot.
--   * pa_asks holds the bot's Needs-you items for the owner.
-- Every rebuilt table is checked to hold exactly as many rows as before; a
-- mismatch aborts the migration (CHECK on a temporary table).
PRAGMA legacy_alter_table = 1;
PRAGMA foreign_keys = OFF;

BEGIN TRANSACTION;

CREATE TEMP TABLE pa_migration_check (ok INTEGER NOT NULL CHECK (ok = 1));

-- Bots ----------------------------------------------------------------------
ALTER TABLE pa_bots ADD COLUMN session_id TEXT;
ALTER TABLE pa_bots ADD COLUMN workspace_id TEXT;
ALTER TABLE pa_bots ADD COLUMN task_id TEXT;
ALTER TABLE pa_bots ADD COLUMN conversation_error TEXT;
CREATE UNIQUE INDEX pa_bots_session ON pa_bots(session_id) WHERE session_id IS NOT NULL;
UPDATE pa_bots SET workspace_id = (
  SELECT s.workspace_id FROM pa_jobs j JOIN sessions s ON s.id = j.session_id
   WHERE j.bot_id = pa_bots.id AND s.workspace_id IS NOT NULL
   ORDER BY j.updated_at DESC, j.rowid DESC LIMIT 1
) WHERE workspace_id IS NULL;

-- Work items ------------------------------------------------------------------
CREATE TABLE pa_jobs_new (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES pa_bots(id),
  title TEXT NOT NULL, goal TEXT NOT NULL,
  -- The pre-0.7 job chat, kept as read-only history. NULL for new work items.
  session_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('open','working','waiting','needs_user','done','cancelled')),
  -- Idempotency key of the owner request that opened the work item.
  request_key TEXT UNIQUE,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
INSERT INTO pa_jobs_new (id, bot_id, title, goal, session_id, status, request_key, created_at, updated_at)
SELECT j.id, j.bot_id, j.title, j.goal, j.session_id, j.status,
  (SELECT r.request_key FROM pa_create_requests r WHERE r.session_id = j.session_id LIMIT 1),
  j.created_at, j.updated_at
FROM pa_jobs j;
INSERT INTO pa_migration_check SELECT (SELECT count(*) FROM pa_jobs) = (SELECT count(*) FROM pa_jobs_new);

-- Workers ---------------------------------------------------------------------
CREATE TABLE pa_assignments_new (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES pa_bots(id),
  job_id TEXT REFERENCES pa_jobs(id),
  session_id TEXT NOT NULL, delivery_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  agent_id TEXT, model_id TEXT, effort TEXT, reason TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','completed','failed','stopped','unknown')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
INSERT INTO pa_assignments_new (id, bot_id, job_id, session_id, delivery_id, title, agent_id, model_id,
  effort, reason, status, created_at, updated_at)
SELECT a.id, j.bot_id, a.job_id, a.session_id, a.delivery_id, a.title, a.agent_id, a.model_id,
  a.effort, a.reason, a.status, a.created_at, a.updated_at
FROM pa_assignments a JOIN pa_jobs j ON j.id = a.job_id;
INSERT INTO pa_migration_check
SELECT (SELECT count(*) FROM pa_assignments) = (SELECT count(*) FROM pa_assignments_new);

-- Events ----------------------------------------------------------------------
CREATE TABLE pa_events_new (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES pa_bots(id),
  job_id TEXT REFERENCES pa_jobs(id),
  source TEXT NOT NULL CHECK(source IN ('worker','timer','connector','user','bot')),
  kind TEXT NOT NULL, event_key TEXT NOT NULL, payload TEXT NOT NULL, wake INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','claimed','dispatched','handled','suppressed','failed')),
  delivery_id TEXT, error TEXT, created_at INTEGER NOT NULL,
  -- Tool idempotency key of the delivery attempt that claimed the event.
  attempt_key TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  -- When the bot's conversation received it (a turn started with it, or it
  -- was steered into a running turn).
  seen_at INTEGER,
  UNIQUE(bot_id, source, event_key)
);
INSERT INTO pa_events_new (id, bot_id, job_id, source, kind, event_key, payload, wake, state,
  delivery_id, error, created_at)
SELECT e.id, j.bot_id, e.job_id, e.source, e.kind,
  CASE WHEN EXISTS (
    SELECT 1 FROM pa_events o JOIN pa_jobs oj ON oj.id = o.job_id
     WHERE oj.bot_id = j.bot_id AND o.source = e.source AND o.event_key = e.event_key
       AND o.rowid < e.rowid
  ) THEN e.job_id || ':' || e.event_key ELSE e.event_key END,
  e.payload, e.wake, e.state, e.delivery_id, e.error, e.created_at
FROM pa_events e JOIN pa_jobs j ON j.id = e.job_id
ORDER BY e.rowid;
INSERT INTO pa_migration_check SELECT (SELECT count(*) FROM pa_events) = (SELECT count(*) FROM pa_events_new);

-- A claimed event may have crossed into its job chat before the upgrade.
UPDATE pa_events_new SET state = 'dispatched', delivery_id = (
  SELECT d.id FROM tool_requests r JOIN tool_deliveries d ON d.request_id = r.id
   WHERE r.caller_id = 'pa:' || pa_events_new.job_id
     AND (r.idempotency_key = pa_events_new.id OR r.idempotency_key LIKE pa_events_new.id || '#%')
   ORDER BY r.created_at DESC LIMIT 1)
WHERE state = 'claimed' AND EXISTS (
  SELECT 1 FROM tool_requests r JOIN tool_deliveries d ON d.request_id = r.id
   WHERE r.caller_id = 'pa:' || pa_events_new.job_id
     AND (r.idempotency_key = pa_events_new.id OR r.idempotency_key LIKE pa_events_new.id || '#%'));
UPDATE pa_events_new SET state = 'failed',
  error = 'Delivery outcome unknown across the bots upgrade; not replaying'
WHERE state = 'claimed' AND EXISTS (
  SELECT 1 FROM tool_requests r
   WHERE r.caller_id = 'pa:' || pa_events_new.job_id AND r.status = 'in_progress'
     AND (r.idempotency_key = pa_events_new.id OR r.idempotency_key LIKE pa_events_new.id || '#%'));
UPDATE pa_events_new SET state = 'pending' WHERE state = 'claimed';

-- Follow-ups --------------------------------------------------------------------
CREATE TABLE pa_timers_new (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES pa_bots(id),
  job_id TEXT REFERENCES pa_jobs(id),
  timer_key TEXT NOT NULL, due_at INTEGER NOT NULL, note TEXT NOT NULL,
  assignment_id TEXT REFERENCES pa_assignments(id),
  -- A follow-up registered from 0.7 is a one-shot Automation on the bot's
  -- conversation. NULL: a pre-0.7 timer, still fired by the assistant engine.
  schedule_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('scheduled','fired','cancelled')),
  created_at INTEGER NOT NULL, UNIQUE(bot_id, timer_key)
);
INSERT INTO pa_timers_new (id, bot_id, job_id, timer_key, due_at, note, assignment_id, schedule_id,
  status, created_at)
SELECT t.id, j.bot_id, t.job_id,
  CASE WHEN EXISTS (
    SELECT 1 FROM pa_timers o JOIN pa_jobs oj ON oj.id = o.job_id
     WHERE oj.bot_id = j.bot_id AND o.timer_key = t.timer_key AND o.rowid < t.rowid
  ) THEN t.job_id || ':' || t.timer_key ELSE t.timer_key END,
  t.due_at, t.note, t.assignment_id, NULL, t.status, t.created_at
FROM pa_timers t JOIN pa_jobs j ON j.id = t.job_id
ORDER BY t.rowid;
INSERT INTO pa_migration_check SELECT (SELECT count(*) FROM pa_timers) = (SELECT count(*) FROM pa_timers_new);

-- Connectors ----------------------------------------------------------------------
CREATE TABLE pa_connectors_new (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES pa_bots(id),
  -- The job a pre-0.7 connector was issued for; facts now go to the bot.
  origin_job_id TEXT,
  name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, wake INTEGER NOT NULL,
  created_at INTEGER NOT NULL, revoked_at INTEGER
);
INSERT INTO pa_connectors_new (id, bot_id, origin_job_id, name, token_hash, wake, created_at, revoked_at)
SELECT c.id, j.bot_id, c.job_id, c.name, c.token_hash, c.wake, c.created_at,
  CASE WHEN c.revoked_at IS NULL AND j.status IN ('done','cancelled')
    THEN CAST(strftime('%s','now') AS INTEGER) * 1000 ELSE c.revoked_at END
FROM pa_connectors c JOIN pa_jobs j ON j.id = c.job_id;
INSERT INTO pa_migration_check
SELECT (SELECT count(*) FROM pa_connectors) = (SELECT count(*) FROM pa_connectors_new);

-- Needs-you items -------------------------------------------------------------------
CREATE TABLE pa_asks (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES pa_bots(id),
  job_id TEXT REFERENCES pa_jobs(id),
  ask_key TEXT NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL,
  -- The Worker request the question is about, if any.
  session_id TEXT, interaction_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('open','answered','closed')),
  answer TEXT, created_at INTEGER NOT NULL, answered_at INTEGER,
  UNIQUE(bot_id, ask_key)
);

-- Swap ----------------------------------------------------------------------------
DROP TABLE pa_connectors;
DROP TABLE pa_timers;
DROP TABLE pa_events;
DROP TABLE pa_assignments;
DROP TABLE pa_jobs;
ALTER TABLE pa_jobs_new RENAME TO pa_jobs;
ALTER TABLE pa_assignments_new RENAME TO pa_assignments;
ALTER TABLE pa_events_new RENAME TO pa_events;
ALTER TABLE pa_timers_new RENAME TO pa_timers;
ALTER TABLE pa_connectors_new RENAME TO pa_connectors;

CREATE INDEX pa_jobs_bot ON pa_jobs(bot_id, updated_at);
CREATE INDEX pa_assignments_work ON pa_assignments(bot_id, status);
CREATE INDEX pa_assignments_session ON pa_assignments(session_id);
CREATE INDEX pa_assignments_job ON pa_assignments(job_id);
CREATE INDEX pa_events_pending ON pa_events(state, created_at);
CREATE INDEX pa_events_bot ON pa_events(bot_id, created_at);
CREATE INDEX pa_events_job ON pa_events(job_id, created_at);
CREATE INDEX pa_timers_due ON pa_timers(status, due_at);
CREATE INDEX pa_timers_bot ON pa_timers(bot_id, due_at);
CREATE INDEX pa_connectors_bot ON pa_connectors(bot_id, revoked_at);
CREATE INDEX pa_asks_bot ON pa_asks(bot_id, status);

-- Pre-0.7 job chats are read-only history now; the bot's conversation takes
-- over. The clients already show a completed conversation as read-only.
UPDATE sessions SET completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE completed_at IS NULL AND id IN (SELECT session_id FROM pa_jobs WHERE session_id IS NOT NULL);

DROP TABLE pa_migration_check;

COMMIT;
PRAGMA legacy_alter_table = 0;
PRAGMA foreign_keys = ON;
PRAGMA foreign_key_check;
