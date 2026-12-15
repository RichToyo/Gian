-- Gian Host 0.8.0 M2 Schema Extension:
-- Local Usage Accounting (matching packages/host/src/usage/recorder.ts) &
-- Durable Session Queue Revisions (P1-15, P1-23, P2-04).

CREATE TABLE IF NOT EXISTS usage_tracking_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL DEFAULT 1,
  revision   INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  cleared_at INTEGER
);

CREATE TABLE IF NOT EXISTS usage_origins (
  source_key TEXT PRIMARY KEY,
  baseline   TEXT NOT NULL CHECK (baseline IN ('zero', 'anchor')),
  bound_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_sources (
  source_key      TEXT PRIMARY KEY,
  agent_id        TEXT,
  agent_label     TEXT NOT NULL DEFAULT '',
  plugin_id       TEXT,
  epoch           TEXT NOT NULL DEFAULT 'initial',
  anchor_required INTEGER NOT NULL DEFAULT 0,
  partial         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS usage_receipts (
  source_key TEXT NOT NULL,
  epoch      TEXT NOT NULL,
  sample_key TEXT NOT NULL,
  model_key  TEXT NOT NULL,
  PRIMARY KEY (source_key, epoch, sample_key, model_key)
);

CREATE TABLE IF NOT EXISTS usage_cursors (
  source_key    TEXT NOT NULL,
  epoch         TEXT NOT NULL,
  model_key     TEXT NOT NULL,
  counters_json TEXT NOT NULL,
  occurred_at   INTEGER NOT NULL,
  host_turn     TEXT NOT NULL,
  PRIMARY KEY (source_key, epoch, model_key)
);

CREATE TABLE IF NOT EXISTS usage_samples (
  source_key        TEXT NOT NULL,
  epoch             TEXT NOT NULL,
  sample_key        TEXT NOT NULL,
  model_key         TEXT NOT NULL,
  model_id          TEXT,
  generation        INTEGER NOT NULL,
  occurred_at       INTEGER NOT NULL,
  observed_at       INTEGER NOT NULL,
  time_basis        TEXT NOT NULL,
  total_tokens      INTEGER NOT NULL,
  input_tokens      INTEGER,
  output_tokens     INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  reasoning_tokens  INTEGER,
  PRIMARY KEY (source_key, epoch, sample_key, model_key)
);
CREATE INDEX IF NOT EXISTS idx_usage_samples_gen_time ON usage_samples(generation, occurred_at);

CREATE TABLE IF NOT EXISTS usage_clear_requests (
  request_key         TEXT PRIMARY KEY,
  expected_generation INTEGER NOT NULL,
  result_generation   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_queue_state (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  revision   INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- P1-13: Transactional queue-head claim table preventing duplicate delivery under concurrent send-now.
CREATE TABLE IF NOT EXISTS queue_entry_claims (
  queue_id    TEXT PRIMARY KEY REFERENCES queue_entries(id) ON DELETE CASCADE,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL,
  claimed_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- P1-15 & P1-12: Durable SideChat events, user inputs, provider-derived anchor, and persistent ordinal.
CREATE TABLE IF NOT EXISTS sidechat_anchors (
  sidechat_id       TEXT PRIMARY KEY REFERENCES sidechat_transients(id) ON DELETE CASCADE,
  parent_session_id TEXT NOT NULL DEFAULT '',
  ordinal           INTEGER NOT NULL DEFAULT 1,
  anchor_json       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sidechat_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  sidechat_id TEXT NOT NULL REFERENCES sidechat_transients(id) ON DELETE CASCADE,
  turn_id     TEXT NOT NULL,
  event_type  TEXT NOT NULL,
  call_id     TEXT NOT NULL DEFAULT '',
  data_json   TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sidechat_events_sc ON sidechat_events(sidechat_id, id);

CREATE TABLE IF NOT EXISTS sidechat_user_inputs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  sidechat_id        TEXT NOT NULL REFERENCES sidechat_transients(id) ON DELETE CASCADE,
  turn_id            TEXT NOT NULL,
  input_json         TEXT NOT NULL,
  context_items_json TEXT,
  composer_doc_json  TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sidechat_inputs_sc ON sidechat_user_inputs(sidechat_id, id);

-- P0-04: Durable response_id persistence before proxy delivery so ambiguous failures never reopen with fresh IDs.
CREATE TABLE IF NOT EXISTS proxy_interaction_responses (
  interaction_id TEXT PRIMARY KEY REFERENCES proxy_interactions(id) ON DELETE CASCADE,
  response_id    TEXT NOT NULL,
  action_id      TEXT NOT NULL,
  decision       TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
