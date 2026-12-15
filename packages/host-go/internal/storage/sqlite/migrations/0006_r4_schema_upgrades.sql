-- Gian Host 0.8.0 M2 Forward Upgrade Migration (P2-02, P1-01):
-- Idempotently ensures Round 3 / Round 4 tables exist on DBs that already applied an earlier
-- revision of 0002_usage_and_queue.sql. Column additions are guarded via PRAGMA table_info in db.go.

CREATE TABLE IF NOT EXISTS queue_entry_claims (
  queue_id    TEXT PRIMARY KEY REFERENCES queue_entries(id) ON DELETE CASCADE,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL,
  claimed_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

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

CREATE TABLE IF NOT EXISTS proxy_interaction_responses (
  interaction_id TEXT PRIMARY KEY REFERENCES proxy_interactions(id) ON DELETE CASCADE,
  response_id    TEXT NOT NULL,
  action_id      TEXT NOT NULL,
  decision       TEXT NOT NULL,
  answers_json   TEXT NOT NULL DEFAULT '{}',
  occurrence_key TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
