-- Persistent cache for official account quota snapshots across Host restarts.
-- Hydrated rows start marked stale until refreshed in the current Host lifecycle.
CREATE TABLE IF NOT EXISTS official_quota_snapshots (
  scope_key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  source TEXT,
  label TEXT NOT NULL,
  eligibility TEXT NOT NULL,
  status TEXT NOT NULL,
  fetched_at INTEGER,
  error TEXT,
  excluded INTEGER NOT NULL DEFAULT 0,
  windows_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(windows_json)),
  balances_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(balances_json)),
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_official_quota_snapshots_agent
  ON official_quota_snapshots(agent_id);
