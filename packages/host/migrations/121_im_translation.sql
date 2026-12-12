CREATE TABLE im_translation_results (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(scope_id, cache_key)
);
CREATE INDEX im_translation_results_scope_idx
  ON im_translation_results(scope_id, created_at);

CREATE TABLE im_translation_preferences (
  scope_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 0
);
