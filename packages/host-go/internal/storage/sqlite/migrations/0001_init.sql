-- Gian Host 0.8.0 Clean-Slate Initial Schema (gian-host-go-v2)
-- Zero legacy migrations; starts directly on Event Storage v3, Unified Local-First IM,
-- Proxy v2.x bindings, MCP RBAC/ledger, PA Bots/Connectors, Schedules, and FTS5 trigram search.
-- Schema inventory: 39 domain tables + 1 FTS5 virtual table (search_fts) + 2 schema metadata
-- tables (host_schema_meta, host_schema_migrations) created by the migration runner.

-- 1. Core & Workspaces (4 tables)
CREATE TABLE IF NOT EXISTS config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workspaces (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  path       TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  hidden     INTEGER NOT NULL DEFAULT 0,
  pinned     INTEGER NOT NULL DEFAULT 0,
  revision   INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_workspaces_sort ON workspaces(sort_order, name);

CREATE TABLE IF NOT EXISTS agents (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  plugin_id    TEXT NOT NULL,
  executor     TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  home_mode    TEXT NOT NULL DEFAULT 'managed',
  home_path    TEXT,
  runtime_json TEXT,
  config_json  TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agents_plugin ON agents(plugin_id, sort_order);

CREATE TABLE IF NOT EXISTS tasks (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  status      TEXT NOT NULL DEFAULT 'open',
  pinned      INTEGER NOT NULL DEFAULT 0,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tasks_sort ON tasks(sort_order, created_at);

-- 2. Sessions & Execution (7 tables)
-- Deleting a workspace preserves sessions as Unfiled (workspace_id = NULL) matching 0.7.9 behavior.
CREATE TABLE IF NOT EXISTS sessions (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NULL REFERENCES workspaces(id) ON DELETE SET NULL,
  task_id               TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  agent_id              TEXT REFERENCES agents(id) ON DELETE SET NULL,
  executor              TEXT NOT NULL,
  name                  TEXT,
  status                TEXT NOT NULL DEFAULT 'new',
  session_type          TEXT NOT NULL DEFAULT 'coding',
  approval_mode         TEXT,
  model                 TEXT,
  thinking_effort       TEXT,
  service_tier          TEXT,
  native_session_id     TEXT,
  worktree_path         TEXT,
  worktree_branch       TEXT,
  base_branch           TEXT,
  worktree_outcome      TEXT,
  summary               TEXT,
  completed_at          TEXT,
  proxy_binding_json    TEXT,
  runtime_profile_json  TEXT,
  fork_origin_json      TEXT,
  session_config_json   TEXT,
  turn_config_json      TEXT,
  active_channel        TEXT,
  pinned                INTEGER NOT NULL DEFAULT 0,
  pinned_at             TEXT,
  archived              INTEGER NOT NULL DEFAULT 0,
  hidden                INTEGER NOT NULL DEFAULT 0,
  unread                INTEGER NOT NULL DEFAULT 0,
  quiet_for_owner       INTEGER NOT NULL DEFAULT 0,
  later                 INTEGER NOT NULL DEFAULT 0,
  later_at              TEXT,
  remind_at             TEXT,
  sort_order            INTEGER NOT NULL DEFAULT 0,
  revision              INTEGER NOT NULL DEFAULT 1,
  created_by_actor_kind TEXT,
  created_by_actor_id   TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_active_order ON sessions(archived, pinned DESC, sort_order ASC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id, archived, sort_order);
CREATE INDEX IF NOT EXISTS idx_sessions_task ON sessions(task_id);
CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id);

CREATE TABLE IF NOT EXISTS turns (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_number    INTEGER NOT NULL,
  source_turn_id TEXT,
  status         TEXT NOT NULL DEFAULT 'running',
  stop_reason    TEXT,
  input_json     TEXT NOT NULL DEFAULT '[]',
  config_json    TEXT NOT NULL DEFAULT '{}',
  error_json     TEXT,
  started_at     TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at   TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(session_id, turn_number),
  UNIQUE(session_id, id)
);

CREATE TABLE IF NOT EXISTS queue_entries (
  id                     TEXT PRIMARY KEY,
  session_id             TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  position               INTEGER NOT NULL,
  text                   TEXT NOT NULL,
  items_json             TEXT,
  context_items_json     TEXT,
  composer_document_json TEXT,
  translation_id         TEXT,
  created_at             TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_queue_entries_session ON queue_entries(session_id, position);

CREATE TABLE IF NOT EXISTS proxy_interactions (
  id                  TEXT PRIMARY KEY,
  session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id             TEXT REFERENCES turns(id) ON DELETE CASCADE,
  turn_number         INTEGER,
  category            TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  subject_json        TEXT,
  native_options_json TEXT,
  status              TEXT NOT NULL DEFAULT 'pending',
  decision            TEXT,
  answers_json        TEXT,
  resolved_by         TEXT,
  resolved_at         TEXT,
  revision            INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_proxy_interactions_session ON proxy_interactions(session_id, status);

CREATE TABLE IF NOT EXISTS proxy_replay_streams (
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  stream_id        TEXT NOT NULL,
  replay_stream_id TEXT NOT NULL,
  cursor           TEXT,
  last_sequence    INTEGER NOT NULL DEFAULT 0,
  updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (session_id, stream_id)
);

CREATE TABLE IF NOT EXISTS sidechat_transients (
  id                TEXT PRIMARY KEY,
  parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  stream_id         TEXT,
  resume_ref_id     TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'idle',
  turn_config_json  TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sidechat_parent ON sidechat_transients(parent_session_id);

CREATE TABLE IF NOT EXISTS trace_events (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id    TEXT REFERENCES turns(id) ON DELETE CASCADE,
  method     TEXT NOT NULL,
  sequence   INTEGER NOT NULL,
  data_json  TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_trace_events_session_turn ON trace_events(session_id, turn_id, sequence);

-- 3. Event Storage v3 (4 tables, canonical, zero v1/v2 migrators)
-- Composite FK (session_id, turn_id) -> turns(session_id, id) guarantees an event
-- can never reference a turn belonging to another session.
CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id    TEXT NOT NULL,
  call_id    TEXT NOT NULL,
  type       TEXT NOT NULL,
  data       TEXT NOT NULL,
  sequence   INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (session_id, turn_id) REFERENCES turns(session_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_session_sequence ON events(session_id, sequence);
CREATE INDEX IF NOT EXISTS idx_events_snapshot_identity ON events(session_id, turn_id, type, call_id, sequence);
CREATE INDEX IF NOT EXISTS idx_events_turn ON events(turn_id);
CREATE INDEX IF NOT EXISTS idx_events_call ON events(call_id);

CREATE TRIGGER IF NOT EXISTS events_assign_sequence
AFTER INSERT ON events WHEN NEW.sequence IS NULL
BEGIN
  UPDATE events
  SET sequence = (SELECT COALESCE(MAX(sequence), 0) + 1 FROM events WHERE session_id = NEW.session_id AND id <> NEW.id)
  WHERE id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS event_artifacts (
  id          TEXT PRIMARY KEY,
  mime_type   TEXT NOT NULL,
  format      TEXT NOT NULL,
  encoding    TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  stored_size INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS event_artifact_chunks (
  artifact_id TEXT NOT NULL REFERENCES event_artifacts(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  data        BLOB NOT NULL,
  PRIMARY KEY (artifact_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS event_artifact_links (
  event_id    TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES event_artifacts(id) ON DELETE RESTRICT,
  path        TEXT NOT NULL,
  PRIMARY KEY (event_id, path)
);
CREATE INDEX IF NOT EXISTS idx_event_artifact_links_artifact ON event_artifact_links(artifact_id);

CREATE TRIGGER IF NOT EXISTS event_artifact_links_delete_orphan
AFTER DELETE ON event_artifact_links
BEGIN
  DELETE FROM event_artifacts
  WHERE id = OLD.artifact_id
    AND NOT EXISTS (SELECT 1 FROM event_artifact_links WHERE artifact_id = OLD.artifact_id);
END;

CREATE TRIGGER IF NOT EXISTS event_artifact_links_update_orphan
AFTER UPDATE OF artifact_id ON event_artifact_links
WHEN OLD.artifact_id <> NEW.artifact_id
BEGIN
  DELETE FROM event_artifacts
  WHERE id = OLD.artifact_id
    AND NOT EXISTS (SELECT 1 FROM event_artifact_links WHERE artifact_id = OLD.artifact_id);
END;

-- 4. MCP Tool, Registry & RBAC (4 tables)
CREATE TABLE IF NOT EXISTS tool_credentials (
  id          TEXT PRIMARY KEY,
  actor_kind  TEXT NOT NULL,
  actor_id    TEXT NOT NULL,
  session_id  TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'standard',
  token_hash  TEXT NOT NULL UNIQUE,
  grants_json TEXT NOT NULL,
  renewable   INTEGER NOT NULL DEFAULT 0,
  expires_at  TEXT NOT NULL,
  revoked_at  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tool_credentials_session ON tool_credentials(session_id);

CREATE TABLE IF NOT EXISTS tool_requests (
  caller_id       TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  method          TEXT NOT NULL,
  input_hash      TEXT NOT NULL,
  status          TEXT NOT NULL,
  result_json     TEXT,
  error_json      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (caller_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS tool_deliveries (
  id                   TEXT PRIMARY KEY,
  session_id           TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id              TEXT REFERENCES turns(id) ON DELETE SET NULL,
  turn_number          INTEGER,
  queue_id             TEXT,
  state                TEXT NOT NULL,
  config_snapshot_json TEXT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tool_deliveries_session ON tool_deliveries(session_id, state);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  transport     TEXT NOT NULL,
  command       TEXT NOT NULL DEFAULT '',
  args_json     TEXT NOT NULL DEFAULT '[]',
  url           TEXT NOT NULL DEFAULT '',
  env_keys_json TEXT NOT NULL DEFAULT '[]',
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 5. Schedules / Automations (3 tables)
CREATE TABLE IF NOT EXISTS schedules (
  id                 TEXT PRIMARY KEY,
  control_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  target_kind        TEXT NOT NULL DEFAULT 'session',
  target_id          TEXT NOT NULL DEFAULT '',
  name               TEXT NOT NULL,
  prompt             TEXT NOT NULL,
  trigger_json       TEXT NOT NULL,
  timezone           TEXT NOT NULL DEFAULT 'UTC',
  misfire_policy     TEXT NOT NULL DEFAULT 'skip',
  status             TEXT NOT NULL DEFAULT 'active',
  revision           INTEGER NOT NULL DEFAULT 1,
  next_run_at        TEXT,
  last_run_at        TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_schedules_status_next ON schedules(status, next_run_at);

CREATE TABLE IF NOT EXISTS schedule_runs (
  id            TEXT PRIMARY KEY,
  schedule_id   TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  status        TEXT NOT NULL,
  scheduled_for TEXT NOT NULL,
  started_at    TEXT,
  finished_at   TEXT,
  delivery_id   TEXT,
  error         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule ON schedule_runs(schedule_id, created_at);

CREATE TABLE IF NOT EXISTS schedule_confirmations (
  id                 TEXT PRIMARY KEY,
  schedule_id        TEXT REFERENCES schedules(id) ON DELETE CASCADE,
  control_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  payload_json       TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending',
  decision           TEXT,
  resolved_at        TEXT,
  expires_at         TEXT NOT NULL,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_schedule_confirmations_status ON schedule_confirmations(status);

-- 6. PA Bots, Workers & Connectors (7 tables)
CREATE TABLE IF NOT EXISTS pa_bots (
  id                      TEXT PRIMARY KEY,
  name                    TEXT NOT NULL,
  agent_id                TEXT REFERENCES agents(id) ON DELETE SET NULL,
  session_id              TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  im_member_id            TEXT,
  look_json               TEXT,
  instructions            TEXT NOT NULL DEFAULT '',
  paused                  INTEGER NOT NULL DEFAULT 0,
  allow_external_channels INTEGER NOT NULL DEFAULT 0,
  mcp_opt_outs_json       TEXT NOT NULL DEFAULT '[]',
  deleted_at              TEXT,
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pa_bots_active ON pa_bots(deleted_at);

CREATE TABLE IF NOT EXISTS pa_jobs (
  id         TEXT PRIMARY KEY,
  bot_id     TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  goal       TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'open',
  outcome    TEXT,
  summary    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pa_jobs_bot ON pa_jobs(bot_id, status);

CREATE TABLE IF NOT EXISTS pa_assignments (
  id         TEXT PRIMARY KEY,
  bot_id     TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  job_id     TEXT REFERENCES pa_jobs(id) ON DELETE SET NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  root_id    TEXT,
  title      TEXT NOT NULL,
  spec       TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'running',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pa_assignments_bot ON pa_assignments(bot_id, status);
CREATE INDEX IF NOT EXISTS idx_pa_assignments_session ON pa_assignments(session_id);

CREATE TABLE IF NOT EXISTS pa_asks (
  id             TEXT PRIMARY KEY,
  bot_id         TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  job_id         TEXT REFERENCES pa_jobs(id) ON DELETE SET NULL,
  session_id     TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  interaction_id TEXT,
  question       TEXT NOT NULL,
  options_json   TEXT,
  status         TEXT NOT NULL DEFAULT 'pending',
  answer         TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  answered_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_pa_asks_bot ON pa_asks(bot_id, status);

CREATE TABLE IF NOT EXISTS pa_events (
  id            TEXT PRIMARY KEY,
  bot_id        TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  job_id        TEXT REFERENCES pa_jobs(id) ON DELETE SET NULL,
  assignment_id TEXT REFERENCES pa_assignments(id) ON DELETE SET NULL,
  kind          TEXT NOT NULL,
  turn_source   TEXT NOT NULL DEFAULT 'dm',
  payload_json  TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pa_events_bot ON pa_events(bot_id, created_at);

CREATE TABLE IF NOT EXISTS pa_connectors (
  id                 TEXT PRIMARY KEY,
  bot_id             TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  wake               INTEGER NOT NULL DEFAULT 1,
  token_hash         TEXT NOT NULL UNIQUE,
  credential_version TEXT NOT NULL,
  revoked_at         TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pa_connectors_bot ON pa_connectors(bot_id, revoked_at);

CREATE TABLE IF NOT EXISTS pa_connector_audit (
  id           TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL REFERENCES pa_connectors(id) ON DELETE CASCADE,
  bot_id       TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  event_id     TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status       TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(connector_id, event_id)
);

-- 7. Unified Local-First & Remote Company IM (8 tables)
CREATE TABLE IF NOT EXISTS im_accounts (
  id                  TEXT PRIMARY KEY,
  server_url          TEXT NOT NULL DEFAULT '',
  device_id           TEXT NOT NULL DEFAULT '',
  device_label        TEXT NOT NULL DEFAULT '',
  member_id           TEXT NOT NULL DEFAULT '',
  member_handle       TEXT NOT NULL DEFAULT '',
  member_display_name TEXT NOT NULL DEFAULT '',
  state               TEXT NOT NULL DEFAULT 'unenrolled',
  connection_state    TEXT NOT NULL DEFAULT 'disconnected',
  held                INTEGER NOT NULL DEFAULT 0,
  last_event_seq      INTEGER NOT NULL DEFAULT 0,
  clearing_marker     TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS im_members (
  id           TEXT PRIMARY KEY,
  locality     TEXT NOT NULL DEFAULT 'local',
  remote_id    TEXT UNIQUE,
  kind         TEXT NOT NULL DEFAULT 'human',
  status       TEXT NOT NULL DEFAULT 'active',
  handle       TEXT NOT NULL,
  display_name TEXT NOT NULL,
  host_label   TEXT,
  is_local     INTEGER NOT NULL DEFAULT 1,
  local_bot_id TEXT REFERENCES pa_bots(id) ON DELETE SET NULL,
  sync_state   TEXT NOT NULL DEFAULT 'local_only',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_im_members_local_bot ON im_members(local_bot_id);

CREATE TABLE IF NOT EXISTS im_conversations (
  id         TEXT PRIMARY KEY,
  remote_id  TEXT UNIQUE,
  kind       TEXT NOT NULL DEFAULT 'channel',
  name       TEXT NOT NULL DEFAULT '',
  topic      TEXT NOT NULL DEFAULT '',
  dm_key     TEXT UNIQUE,
  sync_state TEXT NOT NULL DEFAULT 'local_only',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS im_conversation_members (
  conversation_id TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  member_id       TEXT NOT NULL REFERENCES im_members(id) ON DELETE CASCADE,
  role            TEXT NOT NULL DEFAULT 'member',
  joined_at       TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (conversation_id, member_id)
);

CREATE TABLE IF NOT EXISTS im_messages (
  id               TEXT PRIMARY KEY,
  remote_id        TEXT UNIQUE,
  conversation_id  TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  sender_member_id TEXT NOT NULL REFERENCES im_members(id) ON DELETE RESTRICT,
  root_id          TEXT,
  client_msg_id    TEXT NOT NULL UNIQUE,
  body             TEXT NOT NULL,
  mentions_json    TEXT NOT NULL DEFAULT '[]',
  reactions_json   TEXT NOT NULL DEFAULT '[]',
  sync_state       TEXT NOT NULL DEFAULT 'local_only',
  edited_at        TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_im_messages_conv ON im_messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_im_messages_thread ON im_messages(conversation_id, root_id, created_at);

CREATE TABLE IF NOT EXISTS im_read_cursors (
  conversation_id      TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  member_id            TEXT NOT NULL REFERENCES im_members(id) ON DELETE CASCADE,
  last_read_message_id TEXT NOT NULL,
  last_read_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (conversation_id, member_id)
);

CREATE TABLE IF NOT EXISTS im_outbox (
  id              TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  operation       TEXT NOT NULL,
  conversation_id TEXT REFERENCES im_conversations(id) ON DELETE CASCADE,
  payload_json    TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_im_outbox_status ON im_outbox(status, created_at);

CREATE TABLE IF NOT EXISTS im_sync_receipts (
  seq               INTEGER PRIMARY KEY,
  event_id          TEXT NOT NULL UNIQUE,
  event_type        TEXT NOT NULL,
  conversation_id   TEXT,
  message_id        TEXT,
  root_id           TEXT,
  bot_hop_count     INTEGER NOT NULL DEFAULT 0,
  payload_encrypted BLOB,
  processed_at      TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 8. Auxiliary Read Models: Inbox, Official Quota, Translations, FTS5 Trigram Search (4 tables + 1 FTS5)
CREATE TABLE IF NOT EXISTS inbox_items (
  id              TEXT PRIMARY KEY,
  generation      INTEGER NOT NULL DEFAULT 1,
  revision        INTEGER NOT NULL DEFAULT 1,
  kind            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  read            INTEGER NOT NULL DEFAULT 0,
  terminal        INTEGER NOT NULL DEFAULT 0,
  target_json     TEXT NOT NULL,
  payload_json    TEXT NOT NULL DEFAULT '{}',
  skipped_version TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_inbox_items_status ON inbox_items(status, read);

CREATE TABLE IF NOT EXISTS official_quota_snapshots (
  agent_id      TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  status        TEXT NOT NULL,
  auth_revision TEXT,
  error_code    TEXT,
  windows_json  TEXT NOT NULL DEFAULT '[]',
  balances_json TEXT NOT NULL DEFAULT '[]',
  observed_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS translations (
  id              TEXT PRIMARY KEY,
  scope_kind      TEXT NOT NULL,
  scope_id        TEXT NOT NULL,
  request_id      TEXT NOT NULL,
  purpose         TEXT NOT NULL,
  source_id       TEXT,
  source_text     TEXT NOT NULL,
  translated_text TEXT NOT NULL,
  target_language TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  model           TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(scope_kind, scope_id, request_id)
);

-- Stable integer primary key (`id`) backs the external-content FTS5 trigram table so
-- updates, explicit deletes, and session/turn ON DELETE CASCADE use indexed rowid sync
-- with zero full virtual-table scans.
CREATE TABLE IF NOT EXISTS search_documents (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id   TEXT NOT NULL UNIQUE,
  kind          TEXT NOT NULL,
  workspace_id  TEXT NOT NULL DEFAULT '',
  session_id    TEXT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id       TEXT NULL REFERENCES turns(id) ON DELETE CASCADE,
  title         TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL DEFAULT '',
  normalized    TEXT NOT NULL DEFAULT '',
  text_revision TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_search_documents_kind_ws ON search_documents(kind, workspace_id);
CREATE INDEX IF NOT EXISTS idx_search_documents_session ON search_documents(session_id);
CREATE INDEX IF NOT EXISTS idx_search_documents_turn ON search_documents(turn_id);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  normalized,
  content = 'search_documents',
  content_rowid = 'id',
  tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS search_documents_ai
AFTER INSERT ON search_documents
BEGIN
  INSERT INTO search_fts(rowid, normalized) VALUES (NEW.id, NEW.normalized);
END;

CREATE TRIGGER IF NOT EXISTS search_documents_ad
AFTER DELETE ON search_documents
BEGIN
  INSERT INTO search_fts(search_fts, rowid, normalized) VALUES ('delete', OLD.id, OLD.normalized);
END;

CREATE TRIGGER IF NOT EXISTS search_documents_au
AFTER UPDATE OF normalized ON search_documents
BEGIN
  INSERT INTO search_fts(search_fts, rowid, normalized) VALUES ('delete', OLD.id, OLD.normalized);
  INSERT INTO search_fts(rowid, normalized) VALUES (NEW.id, NEW.normalized);
END;
