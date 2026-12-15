-- Gian Host 0.8.0 Migration 0004: Forward idempotent closed_at terminal-status repair (Round 6 P2-1).
-- Ensures databases upgraded through historical commit 307867c1 (and already having 0003
-- recorded from commit cb5b794e) normalize any status='pending' + non-NULL closed_at rows
-- to status='resolved' so fresh, e3da3041, 9b493efa, 307867c1, f9b730a9, and cb5b794e
-- all converge identically.
-- Note: repairAndUpgradeInboxItems executes inside this migration's transaction immediately
-- before this SQL runs. Logical table inventory remains 45 tables.

CREATE TABLE IF NOT EXISTS inbox_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision  INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO inbox_meta (singleton, revision)
VALUES (1, COALESCE((SELECT MAX(revision) FROM inbox_items), 0));
