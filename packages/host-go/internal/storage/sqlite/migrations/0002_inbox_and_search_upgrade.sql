-- Gian Host 0.8.0 Migration 0002: Monotonic inbox_revision counter and
-- search_documents workspace/composite-FK upgrade (P1-1, P1-2, P1-12, P2-2, P2-7).
-- Note: Schema-aware inbox_items upgrade (supporting fresh 0001_init.sql, e3da3041,
-- and 9b493efa databases) executes inside the same transaction via upgradeInboxItems0002
-- immediately before this SQL runs.
-- Resulting logical table inventory: 42 domain tables (41 from 0001 + inbox_meta) +
-- 1 FTS5 virtual table (search_fts) + 2 metadata tables = 45 logical tables.

-- 1. Monotonic collection revision counter for InboxSyncSnapshot.inbox_revision (P2-7).
CREATE TABLE IF NOT EXISTS inbox_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision  INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO inbox_meta (singleton, revision)
VALUES (1, COALESCE((SELECT MAX(revision) FROM inbox_items), 0));

-- 2. Upgrade search_documents with nullable workspace_id ON DELETE SET NULL,
-- composite FK (session_id, turn_id) -> turns(session_id, id), and workspace clear trigger (P1-12).
DROP TRIGGER IF EXISTS search_documents_ai;
DROP TRIGGER IF EXISTS search_documents_ad;
DROP TRIGGER IF EXISTS search_documents_au;
DROP TRIGGER IF EXISTS sessions_sync_search_workspace_null;

CREATE TABLE search_documents_v2 (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id   TEXT NOT NULL UNIQUE,
  kind          TEXT NOT NULL,
  workspace_id  TEXT NULL REFERENCES workspaces(id) ON DELETE SET NULL,
  session_id    TEXT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id       TEXT NULL,
  title         TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL DEFAULT '',
  normalized    TEXT NOT NULL DEFAULT '',
  text_revision TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (turn_id IS NULL OR session_id IS NOT NULL),
  FOREIGN KEY (session_id, turn_id) REFERENCES turns(session_id, id) ON DELETE CASCADE
);

INSERT INTO search_documents_v2 (
  id, document_id, kind, workspace_id, session_id, turn_id,
  title, body, normalized, text_revision, updated_at
)
SELECT
  sd.id,
  sd.document_id,
  sd.kind,
  CASE
    WHEN sd.workspace_id IS NOT NULL AND sd.workspace_id != ''
      AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = sd.workspace_id)
    THEN sd.workspace_id
    ELSE NULL
  END,
  sd.session_id,
  CASE
    WHEN sd.session_id IS NOT NULL AND sd.turn_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM turns t WHERE t.session_id = sd.session_id AND t.id = sd.turn_id)
    THEN sd.turn_id
    ELSE NULL
  END,
  sd.title,
  sd.body,
  sd.normalized,
  sd.text_revision,
  sd.updated_at
FROM search_documents sd;

DROP INDEX IF EXISTS idx_search_documents_kind_ws;
DROP INDEX IF EXISTS idx_search_documents_session;
DROP INDEX IF EXISTS idx_search_documents_turn;
DROP TABLE search_documents;
ALTER TABLE search_documents_v2 RENAME TO search_documents;

CREATE INDEX IF NOT EXISTS idx_search_documents_kind_ws ON search_documents(kind, workspace_id);
CREATE INDEX IF NOT EXISTS idx_search_documents_session ON search_documents(session_id);
CREATE INDEX IF NOT EXISTS idx_search_documents_turn ON search_documents(session_id, turn_id);

CREATE TRIGGER IF NOT EXISTS search_documents_ai AFTER INSERT ON search_documents BEGIN
  INSERT INTO search_fts(rowid, normalized) VALUES (new.id, new.normalized);
END;

CREATE TRIGGER IF NOT EXISTS search_documents_ad AFTER DELETE ON search_documents BEGIN
  INSERT INTO search_fts(search_fts, rowid, normalized) VALUES ('delete', old.id, old.normalized);
END;

CREATE TRIGGER IF NOT EXISTS search_documents_au AFTER UPDATE ON search_documents BEGIN
  INSERT INTO search_fts(search_fts, rowid, normalized) VALUES ('delete', old.id, old.normalized);
  INSERT INTO search_fts(rowid, normalized) VALUES (new.id, new.normalized);
END;

CREATE TRIGGER IF NOT EXISTS sessions_sync_search_workspace_null
AFTER UPDATE OF workspace_id ON sessions
WHEN NEW.workspace_id IS NULL
BEGIN
  UPDATE search_documents
  SET workspace_id = NULL, updated_at = datetime('now')
  WHERE session_id = NEW.id AND workspace_id IS NOT NULL;
END;

INSERT INTO search_fts(search_fts) VALUES ('rebuild');
