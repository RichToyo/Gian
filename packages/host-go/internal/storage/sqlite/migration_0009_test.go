package sqlite

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

func TestMigration0009IdempotentUpgradeFromOlderSchema(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "gian-v2.db")

	db, err := Open(ctx, Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open initial db: %v", err)
	}

	// Simulate an older pre-0009 database: roll back migration 0009 marker and
	// recreate turns and trace_events with the original 0001 column set while
	// preserving existing rows.
	downgradeStmts := []string{
		`PRAGMA foreign_keys = OFF`,
		`DROP TABLE IF EXISTS turn_feedback`,
		`DROP TABLE IF EXISTS message_turn_links`,
		`DELETE FROM host_schema_migrations WHERE filename = '0009_eval_telemetry.sql'`,
		`DROP TABLE turns`,
		`CREATE TABLE turns (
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
		)`,
		`DROP TABLE trace_events`,
		`CREATE TABLE trace_events (
			id         TEXT PRIMARY KEY,
			session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
			turn_id    TEXT REFERENCES turns(id) ON DELETE CASCADE,
			method     TEXT NOT NULL,
			sequence   INTEGER NOT NULL,
			data_json  TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
		`INSERT INTO workspaces (id, name, path) VALUES ('ws-old', 'Legacy WS', '/tmp/legacy-ws')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type) VALUES ('sess-old', 'ws-old', 'codex', 'done', 'manager')`,
		`INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES ('turn-old-1', 'sess-old', 1, 'completed', '[]', '{}')`,
		`INSERT INTO trace_events (id, session_id, turn_id, method, sequence, data_json) VALUES ('te-old-1', 'sess-old', 'turn-old-1', 'step.updated', 1, '{"ok":true}')`,
		`PRAGMA foreign_keys = ON`,
	}
	for _, stmt := range downgradeStmts {
		if _, err := db.Writer().ExecContext(ctx, stmt); err != nil {
			_ = db.Close()
			t.Fatalf("downgrade exec %q: %v", stmt, err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close downgraded db: %v", err)
	}

	// Reopen: migration 0009 and idempotent turns column checks must upgrade cleanly.
	upgraded, err := Open(ctx, Options{Path: dbPath})
	if err != nil {
		t.Fatalf("reopen upgraded db: %v", err)
	}

	verifySchemaAndRows := func(handle *DB) {
		t.Helper()

		// Verify existing turn row survived and all 10 new columns exist with clean defaults.
		var (
			trigKind, trigMsgID, firstReply, routerLane sql.NullString
			ctxIn, outTok, compacted, memBytes          int64
			memReads, memHits                           int
		)
		if err := handle.Reader().QueryRowContext(ctx, `
			SELECT trigger_kind, trigger_msg_id, first_reply_at, router_lane,
			       context_tokens_in, output_tokens, compacted_before_turn,
			       memory_injected_bytes, memory_reads, memory_search_hits
			FROM turns WHERE id = 'turn-old-1'
		`).Scan(&trigKind, &trigMsgID, &firstReply, &routerLane,
			&ctxIn, &outTok, &compacted, &memBytes, &memReads, &memHits); err != nil {
			t.Fatalf("query upgraded turn row: %v", err)
		}
		if trigKind.Valid || trigMsgID.Valid || firstReply.Valid || routerLane.Valid {
			t.Fatalf("expected nullable columns NULL on legacy row, got trigKind=%+v trigMsgID=%+v firstReply=%+v routerLane=%+v",
				trigKind, trigMsgID, firstReply, routerLane)
		}
		if ctxIn != 0 || outTok != 0 || compacted != 0 || memBytes != 0 || memReads != 0 || memHits != 0 {
			t.Fatalf("expected zero numeric defaults on legacy row, got ctxIn=%d outTok=%d compacted=%d memBytes=%d memReads=%d memHits=%d",
				ctxIn, outTok, compacted, memBytes, memReads, memHits)
		}

		// Verify legacy trace_events row survived with new columns present.
		var method, dataJSON string
		var botID, paramKeys, errCode sql.NullString
		var okCol, latency sql.NullInt64
		if err := handle.Reader().QueryRowContext(ctx, `
			SELECT method, data_json, bot_id, param_keys, ok, error_code, latency_ms
			FROM trace_events WHERE id = 'te-old-1'
		`).Scan(&method, &dataJSON, &botID, &paramKeys, &okCol, &errCode, &latency); err != nil {
			t.Fatalf("query preserved trace_events row: %v", err)
		}
		if method != "step.updated" || dataJSON != `{"ok":true}` {
			t.Fatalf("unexpected preserved trace_events row: method=%q data_json=%q", method, dataJSON)
		}
	}

	verifySchemaAndRows(upgraded)

	// Reopen a second time to verify full idempotency across restarts.
	if err := upgraded.Close(); err != nil {
		t.Fatalf("close upgraded db: %v", err)
	}
	reopened, err := Open(ctx, Options{Path: dbPath})
	if err != nil {
		t.Fatalf("second reopen failed: %v", err)
	}
	defer func() { _ = reopened.Close() }()
	verifySchemaAndRows(reopened)
}

func TestTelemetryStoreHelpers(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "telemetry.db")})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer func() { _ = db.Close() }()

	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, name, path) VALUES ('ws-1', 'WS', '/tmp/ws-tel');
		INSERT INTO sessions (id, workspace_id, executor, status, session_type) VALUES ('sess-1', 'ws-1', 'codex', 'running', 'manager');
		INSERT INTO pa_bots (id, name, session_id) VALUES ('bot-1', 'Helper', 'sess-1');
		INSERT INTO turns (id, session_id, turn_number, status, trigger_kind, trigger_msg_id) VALUES ('turn-1', 'sess-1', 1, 'running', 'dm', 'msg-in-1');
	`)
	if err != nil {
		t.Fatalf("seed rows: %v", err)
	}

	// First reply timestamp must be immutable once set.
	t1 := time.Date(2026, 12, 24, 10, 0, 1, 0, time.UTC)
	t2 := time.Date(2026, 12, 24, 10, 0, 9, 0, time.UTC)
	if err := db.RecordTurnFirstReply(ctx, "turn-1", t1); err != nil {
		t.Fatalf("RecordTurnFirstReply first: %v", err)
	}
	if err := db.RecordTurnFirstReply(ctx, "turn-1", t2); err != nil {
		t.Fatalf("RecordTurnFirstReply second: %v", err)
	}
	var gotFirstReply string
	if err := db.Reader().QueryRowContext(ctx, `SELECT first_reply_at FROM turns WHERE id = 'turn-1'`).Scan(&gotFirstReply); err != nil {
		t.Fatalf("query first_reply_at: %v", err)
	}
	if gotFirstReply != t1.Format(time.RFC3339Nano) {
		t.Fatalf("first_reply_at overwritten: got %q want %q", gotFirstReply, t1.Format(time.RFC3339Nano))
	}

	// Usage, compaction, and memory metrics updates.
	if err := db.UpdateTurnMemoryInjectedBytes(ctx, "turn-1", 4096); err != nil {
		t.Fatalf("UpdateTurnMemoryInjectedBytes: %v", err)
	}
	if err := db.IncrementTurnMemoryReads(ctx, "turn-1", 2); err != nil {
		t.Fatalf("IncrementTurnMemoryReads: %v", err)
	}
	if err := db.IncrementTurnMemorySearchHits(ctx, "turn-1", 5); err != nil {
		t.Fatalf("IncrementTurnMemorySearchHits: %v", err)
	}
	if err := db.UpdateTurnUsageMetrics(ctx, "turn-1", 12000, 450, true); err != nil {
		t.Fatalf("UpdateTurnUsageMetrics: %v", err)
	}
	// Smaller update must not regress peak counters.
	if err := db.UpdateTurnUsageMetrics(ctx, "turn-1", 8000, 300, false); err != nil {
		t.Fatalf("UpdateTurnUsageMetrics lower: %v", err)
	}
	var ctxIn, outTok, compacted, memBytes, memReads, memHits int64
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT context_tokens_in, output_tokens, compacted_before_turn,
		       memory_injected_bytes, memory_reads, memory_search_hits
		FROM turns WHERE id = 'turn-1'
	`).Scan(&ctxIn, &outTok, &compacted, &memBytes, &memReads, &memHits); err != nil {
		t.Fatalf("scan turn metrics: %v", err)
	}
	if ctxIn != 12000 || outTok != 450 || compacted != 1 || memBytes != 4096 || memReads != 2 || memHits != 5 {
		t.Fatalf("unexpected turn metrics: ctxIn=%d outTok=%d compacted=%d memBytes=%d memReads=%d memHits=%d",
			ctxIn, outTok, compacted, memBytes, memReads, memHits)
	}

	// Message-turn link + reaction feedback + unlinked message ignored.
	if err := db.LinkMessageToTurn(ctx, "msg-out-1", "conv-1", "turn-1", "sess-1", "bot-1"); err != nil {
		t.Fatalf("LinkMessageToTurn: %v", err)
	}
	if err := db.RecordMessageReactionFeedback(ctx, "msg-out-1", ":thumbsup:", true, "owner"); err != nil {
		t.Fatalf("RecordMessageReactionFeedback add: %v", err)
	}
	if err := db.RecordMessageReactionFeedback(ctx, "msg-out-1", "thumbsdown", false, "owner"); err != nil {
		t.Fatalf("RecordMessageReactionFeedback remove: %v", err)
	}
	if err := db.RecordMessageReactionFeedback(ctx, "msg-human-unlinked", "thumbsup", true, "owner"); err != nil {
		t.Fatalf("RecordMessageReactionFeedback unlinked: %v", err)
	}

	rows, err := db.Reader().QueryContext(ctx, `
		SELECT kind, turn_id, session_id, bot_id, message_id, emoji, actor_kind
		FROM turn_feedback ORDER BY rowid ASC
	`)
	if err != nil {
		t.Fatalf("query turn_feedback: %v", err)
	}
	defer rows.Close()

	type fbRow struct {
		kind, turnID, sessionID, botID, msgID, emoji, actorKind string
	}
	var got []fbRow
	for rows.Next() {
		var r fbRow
		if err := rows.Scan(&r.kind, &r.turnID, &r.sessionID, &r.botID, &r.msgID, &r.emoji, &r.actorKind); err != nil {
			t.Fatalf("scan feedback: %v", err)
		}
		got = append(got, r)
	}
	if len(got) != 2 {
		t.Fatalf("expected 2 turn_feedback rows, got %d: %+v", len(got), got)
	}
	if got[0] != (fbRow{"reaction_add", "turn-1", "sess-1", "bot-1", "msg-out-1", "thumbsup", "owner"}) {
		t.Fatalf("unexpected first feedback row: %+v", got[0])
	}
	if got[1] != (fbRow{"reaction_remove", "turn-1", "sess-1", "bot-1", "msg-out-1", "thumbsdown", "owner"}) {
		t.Fatalf("unexpected second feedback row: %+v", got[1])
	}
}
