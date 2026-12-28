package im

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

const supplementarySchemaSQL = `
-- Supplementary IM tables built idempotently on top of M1's 0001_init.sql.
-- Never mutates M1 migration files.

CREATE TABLE IF NOT EXISTS im_local_composers (
  message_id TEXT PRIMARY KEY REFERENCES im_messages(id) ON DELETE CASCADE,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS im_thread_reads (
  root_id TEXT NOT NULL REFERENCES im_messages(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES im_members(id) ON DELETE CASCADE,
  last_id TEXT NOT NULL REFERENCES im_messages(id) ON DELETE CASCADE,
  PRIMARY KEY(root_id, member_id)
);

CREATE TABLE IF NOT EXISTS im_account_meta (
  account_id    TEXT PRIMARY KEY REFERENCES im_accounts(id) ON DELETE CASCADE,
  enrollment_id TEXT NOT NULL DEFAULT '',
  company_id    TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS im_entity_scope (
  entity_kind   TEXT NOT NULL,
  entity_id     TEXT NOT NULL,
  scope         TEXT NOT NULL DEFAULT 'local', -- local | company
  enrollment_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (entity_kind, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_im_entity_scope_lookup ON im_entity_scope(entity_kind, scope, enrollment_id);

CREATE TABLE IF NOT EXISTS im_outbox_meta (
  outbox_id     TEXT PRIMARY KEY REFERENCES im_outbox(id) ON DELETE CASCADE,
  enrollment_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS im_conversation_meta (
  conversation_id      TEXT PRIMARY KEY REFERENCES im_conversations(id) ON DELETE CASCADE,
  created_by_member_id TEXT NOT NULL DEFAULT '',
  last_message_id      TEXT,
  last_message_at      TEXT,
  archived_at          TEXT,
  preserve_on_unenroll INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS im_message_meta (
  message_id    TEXT PRIMARY KEY REFERENCES im_messages(id) ON DELETE CASCADE,
  reply_count   INTEGER NOT NULL DEFAULT 0,
  last_reply_at TEXT,
  forward_json  TEXT,
  server_seq    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS im_message_idempotency (
  conversation_id  TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  sender_member_id TEXT NOT NULL,
  client_msg_id    TEXT NOT NULL,
  message_id       TEXT NOT NULL REFERENCES im_messages(id) ON DELETE CASCADE,
  request_hash     TEXT NOT NULL,
  PRIMARY KEY (conversation_id, sender_member_id, client_msg_id)
);

CREATE TABLE IF NOT EXISTS im_wake_intent_state (
  intent_id     TEXT PRIMARY KEY REFERENCES im_wake_intents(id) ON DELETE CASCADE,
  attempts      INTEGER NOT NULL DEFAULT 0,
  lease_owner   TEXT NOT NULL DEFAULT '',
  claimed_at    TEXT,
  dispatched_at TEXT,
  completed_at  TEXT
);

CREATE TABLE IF NOT EXISTS im_receipts (
  message_id     TEXT NOT NULL REFERENCES im_messages(id) ON DELETE CASCADE,
  bot_member_id  TEXT NOT NULL REFERENCES im_members(id) ON DELETE CASCADE,
  phase          TEXT,
  dispatch       TEXT,
  queue_position INTEGER,
  status_detail  TEXT NOT NULL DEFAULT '',
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (message_id, bot_member_id)
);
CREATE INDEX IF NOT EXISTS idx_im_receipts_updated ON im_receipts(updated_at DESC);

CREATE TABLE IF NOT EXISTS im_receipt_meta (
  message_id    TEXT NOT NULL REFERENCES im_messages(id) ON DELETE CASCADE,
  bot_member_id TEXT NOT NULL REFERENCES im_members(id) ON DELETE CASCADE,
  is_remote     INTEGER NOT NULL DEFAULT 0,
  hop_count     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (message_id, bot_member_id)
);

CREATE TABLE IF NOT EXISTS im_wake_intents (
  id              TEXT PRIMARY KEY,
  enrollment_id   TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL REFERENCES im_messages(id) ON DELETE CASCADE,
  bot_member_id   TEXT NOT NULL REFERENCES im_members(id) ON DELETE CASCADE,
  local_bot_id    TEXT NOT NULL DEFAULT '',
  is_remote       INTEGER NOT NULL DEFAULT 0,
  hop_count       INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | done | failed | expired
  expires_at      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE(message_id, bot_member_id)
);
CREATE INDEX IF NOT EXISTS idx_im_wake_intents_bot_status ON im_wake_intents(bot_member_id, status, created_at);

CREATE TABLE IF NOT EXISTS im_later_items (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL UNIQUE REFERENCES im_messages(id) ON DELETE CASCADE,
  saved_at        TEXT NOT NULL,
  done            INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_im_later_saved ON im_later_items(saved_at DESC);

CREATE TABLE IF NOT EXISTS im_drafts (
  conversation_id TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  root_id         TEXT NOT NULL DEFAULT '',
  body            TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, root_id)
);
CREATE INDEX IF NOT EXISTS idx_im_drafts_updated ON im_drafts(updated_at DESC);

-- Keep the counter across draft removal so a recreated draft never reuses
-- a revision still held by another window. Existing drafts start at one.
CREATE TABLE IF NOT EXISTS im_draft_revisions (
  conversation_id TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, root_id)
);

CREATE TABLE IF NOT EXISTS im_home_done (
  item_id    TEXT PRIMARY KEY,
  done       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS im_id_map (
  entity_kind TEXT NOT NULL,
  local_id    TEXT NOT NULL,
  remote_id   TEXT NOT NULL,
  PRIMARY KEY (entity_kind, local_id),
  UNIQUE (entity_kind, remote_id)
);

CREATE TABLE IF NOT EXISTS im_bot_sync (
  local_bot_id     TEXT PRIMARY KEY,
  remote_member_id TEXT NOT NULL DEFAULT '',
  handle           TEXT NOT NULL DEFAULT '',
  display_name     TEXT NOT NULL DEFAULT '',
  sync_state       TEXT NOT NULL DEFAULT 'unpublished',
  dm_sync_enabled  INTEGER NOT NULL DEFAULT 0,
  updated_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS im_thread_hops (
  conversation_id TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  root_id         TEXT NOT NULL DEFAULT '',
  bot_hop_count   INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, root_id)
);

CREATE TABLE IF NOT EXISTS im_pins (
  conversation_id TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL REFERENCES im_messages(id) ON DELETE CASCADE,
  pinned_by       TEXT NOT NULL,
  pinned_at       TEXT NOT NULL,
  PRIMARY KEY (conversation_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_im_pins_conv ON im_pins(conversation_id, pinned_at DESC);

CREATE TABLE IF NOT EXISTS im_bot_dm_policy (
  bot_member_id         TEXT PRIMARY KEY REFERENCES im_members(id) ON DELETE CASCADE,
  dm_visibility         TEXT NOT NULL DEFAULT 'private', -- private | public
  allowed_machines_json TEXT NOT NULL DEFAULT '[]',
  host_machine_id       TEXT NOT NULL DEFAULT '',
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS im_bot_channel_watermarks (
  conversation_id TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
  bot_member_id   TEXT NOT NULL REFERENCES im_members(id) ON DELETE CASCADE,
  joined_at       TEXT NOT NULL,
  high_water_rowid INTEGER NOT NULL DEFAULT 0,
  high_water_seq  INTEGER NOT NULL DEFAULT 0,
  last_wake_at    TEXT,
  last_wake_seq   INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, bot_member_id)
);

CREATE TABLE IF NOT EXISTS im_wake_intent_coalesce (
  child_intent_id   TEXT PRIMARY KEY REFERENCES im_wake_intents(id) ON DELETE CASCADE,
  primary_intent_id TEXT NOT NULL REFERENCES im_wake_intents(id) ON DELETE CASCADE,
  lease_owner       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_im_wake_coalesce_primary ON im_wake_intent_coalesce(primary_intent_id);
`

// EnsureSchema idempotently initializes all supplementary IM tables, indexes, and
// IM-owned schema refinements (such as scoping im_messages client_msg_id uniqueness
// to (conversation_id, sender_member_id, client_msg_id) per P1-4) on top of M1's
// 0001_init.sql without editing any M1 migration file.
func EnsureSchema(ctx context.Context, db *sql.DB) error {
	if db == nil {
		return fmt.Errorf("im: nil sql.DB passed to EnsureSchema")
	}
	if err := migrateMessagesClientMsgIDScope(ctx, db); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("im: begin EnsureSchema tx: %w", err)
	}
	if _, err := tx.ExecContext(ctx, supplementarySchemaSQL); err != nil {
		_ = tx.Rollback()
		return fmt.Errorf("im: apply supplementary schema: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("im: commit EnsureSchema tx: %w", err)
	}
	if err := migrateBroadcastLinks(ctx, db); err != nil {
		return fmt.Errorf("im: migrate broadcast links: %w", err)
	}
	if err := migrateWakeIntentStateColumns(ctx, db); err != nil {
		return err
	}
	if err := migrateSyncColumns(ctx, db); err != nil {
		return err
	}
	if err := ensureOwnerProfileSchema(ctx, db); err != nil {
		return fmt.Errorf("im: ensure owner profile schema: %w", err)
	}
	return nil
}

// Add both columns and recover legacy mirrors atomically. Never infer links
// for new remote messages on subsequent opens.
func migrateBroadcastLinks(ctx context.Context, db *sql.DB) error {
	cols, err := tableColumnSet(ctx, db, "im_messages")
	if err != nil || (cols["broadcast_root_id"] && cols["broadcast_reply_id"]) {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, col := range []string{"broadcast_root_id", "broadcast_reply_id"} {
		if !cols[col] {
			if _, err := tx.ExecContext(ctx, "ALTER TABLE im_messages ADD COLUMN "+col+" TEXT"); err != nil {
				return err
			}
		}
	}
	// Only primary sends have idempotency records. Match canonical UTC
	// milliseconds exactly, including carries across second boundaries.
	if _, err := tx.ExecContext(ctx, `
		UPDATE im_messages SET broadcast_root_id = pairs.root_id, broadcast_reply_id = pairs.reply_id
		FROM (
			SELECT m.id AS mirror_id, r.root_id, r.id AS reply_id
			FROM im_messages r
			JOIN im_message_idempotency i ON i.message_id = r.id
			 AND i.conversation_id = r.conversation_id AND i.sender_member_id = r.sender_member_id
			 AND i.client_msg_id = r.client_msg_id
			JOIN im_messages m ON m.conversation_id = r.conversation_id
			 AND m.created_at = strftime('%Y-%m-%dT%H:%M:%fZ', r.created_at, '+0.001 seconds')
			 AND m.sender_member_id = r.sender_member_id AND m.body = r.body
			WHERE r.root_id IS NOT NULL AND m.root_id IS NULL
			 AND r.created_at = strftime('%Y-%m-%dT%H:%M:%fZ', r.created_at)
			 AND m.broadcast_root_id IS NULL AND m.broadcast_reply_id IS NULL
			 AND (m.client_msg_id IS NULL OR m.client_msg_id <> r.client_msg_id)
			 AND m.id NOT IN (SELECT message_id FROM im_message_idempotency)
			GROUP BY m.id HAVING count(*) = 1
		) AS pairs WHERE im_messages.id = pairs.mirror_id`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateWakeIntentStateColumns idempotently adds lease_owner and dispatched_at
// columns to im_wake_intent_state for pre-dispatch crash recovery (P1-6).
func migrateWakeIntentStateColumns(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(im_wake_intent_state)`)
	if err != nil {
		return fmt.Errorf("im: inspect im_wake_intent_state: %w", err)
	}
	cols := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			_ = rows.Close()
			return err
		}
		cols[strings.ToLower(name)] = true
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	if !cols["lease_owner"] {
		if _, err := db.ExecContext(ctx, `ALTER TABLE im_wake_intent_state ADD COLUMN lease_owner TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("im: add lease_owner column: %w", err)
		}
	}
	if !cols["dispatched_at"] {
		if _, err := db.ExecContext(ctx, `ALTER TABLE im_wake_intent_state ADD COLUMN dispatched_at TEXT`); err != nil {
			return fmt.Errorf("im: add dispatched_at column: %w", err)
		}
	}
	return nil
}

// migrateSyncColumns idempotently adds preserve_on_unenroll to im_conversation_meta
// (backfilling existing local_only DMs) and dm_sync_enabled to im_bot_sync.
func migrateSyncColumns(ctx context.Context, db *sql.DB) error {
	metaCols, err := tableColumnSet(ctx, db, "im_conversation_meta")
	if err != nil {
		return fmt.Errorf("im: inspect im_conversation_meta: %w", err)
	}
	if !metaCols["preserve_on_unenroll"] {
		if _, err := db.ExecContext(ctx, `ALTER TABLE im_conversation_meta ADD COLUMN preserve_on_unenroll INTEGER NOT NULL DEFAULT 0`); err != nil {
			return fmt.Errorf("im: add preserve_on_unenroll column: %w", err)
		}
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO im_conversation_meta (conversation_id, preserve_on_unenroll)
		SELECT id, 1 FROM im_conversations
		WHERE kind = 'dm' AND sync_state = 'local_only' AND (remote_id IS NULL OR remote_id = '')
		ON CONFLICT(conversation_id) DO UPDATE SET preserve_on_unenroll = 1
	`); err != nil {
		return fmt.Errorf("im: backfill preserve_on_unenroll for local_only DMs: %w", err)
	}

	botCols, err := tableColumnSet(ctx, db, "im_bot_sync")
	if err != nil {
		return fmt.Errorf("im: inspect im_bot_sync: %w", err)
	}
	if !botCols["dm_sync_enabled"] {
		if _, err := db.ExecContext(ctx, `ALTER TABLE im_bot_sync ADD COLUMN dm_sync_enabled INTEGER NOT NULL DEFAULT 0`); err != nil {
			return fmt.Errorf("im: add dm_sync_enabled column: %w", err)
		}
	}

	memberCols, err := tableColumnSet(ctx, db, "im_members")
	if err != nil {
		return fmt.Errorf("im: inspect im_members: %w", err)
	}
	if !memberCols["metadata_json"] {
		if _, err := db.ExecContext(ctx, `ALTER TABLE im_members ADD COLUMN metadata_json TEXT`); err != nil {
			return fmt.Errorf("im: add metadata_json column: %w", err)
		}
	}

	accountMetaCols, err := tableColumnSet(ctx, db, "im_account_meta")
	if err != nil {
		return fmt.Errorf("im: inspect im_account_meta: %w", err)
	}
	if !accountMetaCols["company_id"] {
		if _, err := db.ExecContext(ctx, `ALTER TABLE im_account_meta ADD COLUMN company_id TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("im: add company_id column: %w", err)
		}
	}
	return nil
}

func tableColumnSet(ctx context.Context, db *sql.DB, table string) (map[string]bool, error) {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			return nil, err
		}
		cols[strings.ToLower(name)] = true
	}
	return cols, rows.Err()
}

// migrateMessagesClientMsgIDScope updates M1's im_messages table (which defines a
// global `client_msg_id TEXT NOT NULL UNIQUE`) to a composite
// `UNIQUE(conversation_id, sender_member_id, client_msg_id)` constraint (P1-4).
// Idempotent: skips when already migrated.
func migrateMessagesClientMsgIDScope(ctx context.Context, db *sql.DB) error {
	var createSQL string
	err := db.QueryRowContext(ctx, `
		SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'im_messages'
	`).Scan(&createSQL)
	if err != nil {
		return fmt.Errorf("im: inspect im_messages DDL: %w", err)
	}
	norm := strings.ToLower(strings.Join(strings.Fields(createSQL), " "))
	if strings.Contains(norm, "unique(conversation_id, sender_member_id, client_msg_id)") ||
		strings.Contains(norm, "unique (conversation_id, sender_member_id, client_msg_id)") {
		return nil
	}

	conn, err := db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("im: acquire conn for im_messages migration: %w", err)
	}
	defer conn.Close()

	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys = OFF;`); err != nil {
		return fmt.Errorf("im: disable foreign_keys for migration: %w", err)
	}
	defer func() {
		_, _ = conn.ExecContext(context.Background(), `PRAGMA foreign_keys = ON;`)
	}()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("im: begin im_messages migration tx: %w", err)
	}
	stmts := []string{
		`CREATE TABLE im_messages_v2 (
			id               TEXT PRIMARY KEY,
			remote_id        TEXT UNIQUE,
			conversation_id  TEXT NOT NULL REFERENCES im_conversations(id) ON DELETE CASCADE,
			sender_member_id TEXT NOT NULL REFERENCES im_members(id) ON DELETE RESTRICT,
			root_id          TEXT,
			client_msg_id    TEXT NOT NULL,
			body             TEXT NOT NULL,
			mentions_json    TEXT NOT NULL DEFAULT '[]',
			reactions_json   TEXT NOT NULL DEFAULT '[]',
			sync_state       TEXT NOT NULL DEFAULT 'local_only',
			edited_at        TEXT,
			created_at       TEXT NOT NULL DEFAULT (datetime('now')),
			UNIQUE(conversation_id, sender_member_id, client_msg_id)
		);`,
		`INSERT INTO im_messages_v2 (
			id, remote_id, conversation_id, sender_member_id, root_id,
			client_msg_id, body, mentions_json, reactions_json, sync_state,
			edited_at, created_at
		) SELECT
			id, remote_id, conversation_id, sender_member_id, root_id,
			client_msg_id, body, mentions_json, reactions_json, sync_state,
			edited_at, created_at
		FROM im_messages;`,
		`DROP TABLE im_messages;`,
		`ALTER TABLE im_messages_v2 RENAME TO im_messages;`,
		`CREATE INDEX IF NOT EXISTS idx_im_messages_conv ON im_messages(conversation_id, created_at);`,
		`CREATE INDEX IF NOT EXISTS idx_im_messages_thread ON im_messages(conversation_id, root_id, created_at);`,
	}
	for _, stmt := range stmts {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("im: migrate im_messages: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("im: commit im_messages migration: %w", err)
	}
	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys = ON;`); err != nil {
		return fmt.Errorf("im: re-enable foreign_keys after migration: %w", err)
	}
	return nil
}
