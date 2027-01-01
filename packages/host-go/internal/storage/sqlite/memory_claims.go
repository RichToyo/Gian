package sqlite

import (
	"context"
	"fmt"
)

const memoryClaimsSchemaSQL = `
CREATE TABLE IF NOT EXISTS pa_memory_claims (
  id                  TEXT PRIMARY KEY,
  bot_id              TEXT NOT NULL,
  subject             TEXT NOT NULL,
  scope               TEXT NOT NULL,
  kind                TEXT NOT NULL CHECK (kind IN ('fact','preference','rule','decision','status','correction')),
  content             TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','forgotten')),
  effective_at        TEXT NOT NULL,
  known_at            TEXT NOT NULL,
  supersedes_claim_id TEXT NULL REFERENCES pa_memory_claims(id) ON DELETE SET NULL,
  source_msg_id       TEXT NULL,
  source_session_id   TEXT NULL,
  source_path         TEXT NULL,
  confidence          REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0.0 AND confidence <= 1.0),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  forgotten_at        TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_pa_memory_claims_bot_status_eff
  ON pa_memory_claims(bot_id, status, effective_at DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pa_memory_claims_bot_subj_scope
  ON pa_memory_claims(bot_id, subject, scope, status);

CREATE INDEX IF NOT EXISTS idx_pa_memory_claims_bot_supersedes
  ON pa_memory_claims(bot_id, supersedes_claim_id);

CREATE VIRTUAL TABLE IF NOT EXISTS pa_memory_claims_fts USING fts5(
  claim_id UNINDEXED,
  bot_id UNINDEXED,
  subject,
  scope,
  kind,
  content,
  tokenize = 'unicode61 remove_diacritics 2'
);
`

// EnsureMemoryClaimsSchema idempotently initializes the PA memory claims table,
// indexes, and active-only FTS5 virtual table without altering numbered schema
// migration history.
func (db *DB) EnsureMemoryClaimsSchema(ctx context.Context) error {
	if db == nil || db.writer == nil {
		return fmt.Errorf("sqlite: database is not open")
	}
	if _, err := db.writer.ExecContext(ctx, memoryClaimsSchemaSQL); err != nil {
		return fmt.Errorf("sqlite: ensure pa_memory_claims schema: %w", err)
	}
	// The index keeps the words of a deleted row until it merges; not these.
	if _, err := db.writer.ExecContext(ctx, `INSERT INTO pa_memory_claims_fts (pa_memory_claims_fts, rank) VALUES ('secure-delete', 1)`); err != nil {
		return fmt.Errorf("sqlite: erase deleted words from pa_memory_claims_fts: %w", err)
	}
	return nil
}
