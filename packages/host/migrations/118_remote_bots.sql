-- 0.7.6 Remote bots: Host B trust gates, Host A remote bot members/revocations,
-- and Host B external-channel dispatch & durable delivery outbox.

ALTER TABLE pa_bots ADD COLUMN allow_external_channels INTEGER NOT NULL DEFAULT 0;
ALTER TABLE remote_devices ADD COLUMN allow_channel_controller INTEGER NOT NULL DEFAULT 0;

CREATE TABLE remote_bot_members (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES remote_controller_environments(id),
  remote_bot_id TEXT NOT NULL,
  name TEXT NOT NULL,
  icon TEXT NOT NULL,
  color TEXT NOT NULL,
  last_state TEXT NOT NULL DEFAULT 'unknown',
  last_sync_seq INTEGER NOT NULL DEFAULT 0,
  history_truncated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  unlinked_at INTEGER,
  UNIQUE(environment_id, remote_bot_id)
);

CREATE INDEX idx_remote_bot_members_env
  ON remote_bot_members(environment_id, unlinked_at);

CREATE TABLE pa_remote_channel_revocations (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES remote_controller_environments(id),
  remote_bot_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('member_removed', 'channel_deleted', 'owner_stop')),
  dispatch_id TEXT,
  created_at INTEGER NOT NULL,
  acked_at INTEGER
);

CREATE INDEX idx_pa_remote_channel_revocations_pending
  ON pa_remote_channel_revocations(environment_id, acked_at, created_at);

CREATE TABLE pa_remote_channel_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  membership_generation INTEGER NOT NULL,
  root_id TEXT NOT NULL,
  trigger_entry_id TEXT NOT NULL,
  session_id TEXT,
  status TEXT NOT NULL,
  turn_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_pa_remote_channel_dispatches_bot
  ON pa_remote_channel_dispatches(device_id, bot_id, status, created_at);

CREATE INDEX idx_pa_remote_channel_dispatches_channel
  ON pa_remote_channel_dispatches(device_id, bot_id, channel_id, epoch, status);

CREATE TABLE pa_remote_channel_deliveries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_pa_remote_channel_deliveries_member
  ON pa_remote_channel_deliveries(device_id, bot_id, seq);

CREATE INDEX idx_pa_remote_channel_deliveries_created
  ON pa_remote_channel_deliveries(created_at);
