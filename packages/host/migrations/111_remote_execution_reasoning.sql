-- wire.execution_activity_v1: the Agent's reasoning in an exported session,
-- journaled beside its history for controllers that negotiated it. A row
-- takes no history sequence: `after_sequence` is the history sequence it
-- follows, so the history every other controller syncs is unchanged.
-- `item_id` is the remote id of the stretch its fragments build; `item_key`
-- (`<item id>:<content hash>`) keeps a re-broadcast whole text from being
-- journaled twice, like remote_execution_events.item_key.
CREATE TABLE remote_execution_reasoning (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES remote_execution_exports(session_id) ON DELETE CASCADE,
  after_sequence INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  item_key TEXT,
  event_json TEXT NOT NULL
);
CREATE INDEX remote_execution_reasoning_after ON remote_execution_reasoning(session_id, after_sequence);
CREATE INDEX remote_execution_reasoning_item ON remote_execution_reasoning(session_id, item_id);

-- The controller's copy: one row per stretch, replaced as it grows.
CREATE TABLE remote_execution_replica_reasoning (
  local_session_id TEXT NOT NULL REFERENCES remote_execution_replicas(local_session_id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  after_sequence INTEGER NOT NULL,
  entry_json TEXT NOT NULL,
  PRIMARY KEY (local_session_id, id)
);
