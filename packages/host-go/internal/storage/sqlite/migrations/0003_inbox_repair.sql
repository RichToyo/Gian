-- Gian Host 0.8.0 Migration 0003: Forward idempotent inbox_items repair (P1-1, P1-2, P2-1, P2-2).
-- Ensures databases that already applied an earlier 0002 migration (such as commit 307867c1)
-- gain the legacy_payload_json column, strictly allowlisted public display_json projections,
-- verbatim preservation of converted/stripped legacy payloads (including empty/whitespace),
-- and consistent unread/read_at/read_generation metadata.
-- Note: repairAndUpgradeInboxItems executes inside this migration's transaction immediately
-- before this SQL runs. Logical table inventory remains 45 tables.

CREATE TABLE IF NOT EXISTS inbox_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision  INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO inbox_meta (singleton, revision)
VALUES (1, COALESCE((SELECT MAX(revision) FROM inbox_items), 0));
