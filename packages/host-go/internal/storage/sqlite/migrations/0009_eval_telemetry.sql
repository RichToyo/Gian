-- Gian Host 0.8.4 Migration 0009: Online Eval Telemetry schema.
-- 1. Upgrade trace_events to support secret-free MCP call telemetry (including
--    external-controller and pre-validation calls without a backing session row)
--    while preserving all existing rows and indexes.
-- 2. Add message_turn_links to map outbound bot IM messages to originating turns.
-- 3. Add turn_feedback to store secret-free owner reaction, steer, and stop feedback.
-- Additive columns on turns (trigger_kind, trigger_msg_id, first_reply_at, router_lane,
-- context_tokens_in, output_tokens, compacted_before_turn, memory_injected_bytes,
-- memory_reads, memory_search_hits) are applied idempotently via PRAGMA table_info in db.go.

CREATE TABLE IF NOT EXISTS trace_events_v084 (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL DEFAULT '',
  turn_id    TEXT,
  bot_id     TEXT,
  method     TEXT NOT NULL,
  sequence   INTEGER NOT NULL DEFAULT 0,
  param_keys TEXT,
  ok         INTEGER,
  error_code TEXT,
  latency_ms INTEGER,
  data_json  TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO trace_events_v084 (id, session_id, turn_id, method, sequence, data_json, created_at)
SELECT id, COALESCE(session_id, ''), turn_id, method, sequence, data_json, created_at
FROM trace_events;

DROP TABLE trace_events;
ALTER TABLE trace_events_v084 RENAME TO trace_events;

CREATE INDEX IF NOT EXISTS idx_trace_events_session_turn ON trace_events(session_id, turn_id, sequence);
CREATE INDEX IF NOT EXISTS idx_trace_events_bot_created ON trace_events(bot_id, created_at);
CREATE INDEX IF NOT EXISTS idx_trace_events_method_created ON trace_events(method, created_at);

CREATE TABLE IF NOT EXISTS message_turn_links (
  message_id      TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL DEFAULT '',
  turn_id         TEXT NOT NULL,
  session_id      TEXT NOT NULL DEFAULT '',
  bot_id          TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_message_turn_links_turn ON message_turn_links(turn_id);
CREATE INDEX IF NOT EXISTS idx_message_turn_links_bot ON message_turn_links(bot_id, created_at);

CREATE TABLE IF NOT EXISTS turn_feedback (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  turn_id    TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  bot_id     TEXT NOT NULL DEFAULT '',
  message_id TEXT,
  emoji      TEXT,
  actor_kind TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_turn_feedback_turn ON turn_feedback(turn_id, created_at);
CREATE INDEX IF NOT EXISTS idx_turn_feedback_bot ON turn_feedback(bot_id, created_at);
CREATE INDEX IF NOT EXISTS idx_turn_feedback_created ON turn_feedback(created_at);
