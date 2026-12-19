package sqlite

import (
	"context"
	"path/filepath"
	"testing"
)

func TestMigration0007ClearsStaleBotUnreadOnly(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "gian.db")
	db, err := Open(ctx, Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}

	// Simulate an upgraded database right before 0007 runs.
	stmts := []string{
		`DELETE FROM host_schema_migrations WHERE filename = '0007_clear_stale_bot_unread.sql'`,
		`INSERT INTO workspaces (id, name, path) VALUES ('ws-1', 'Repo', '/tmp/repo')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, unread) VALUES ('bot-sess', 'ws-1', 'codex', 'done', 'manager', 1)`,
		`INSERT INTO pa_bots (id, name, session_id) VALUES ('bot-1', 'Bot', 'bot-sess')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, unread, created_by_actor_kind, created_by_actor_id) VALUES ('worker-sess', 'ws-1', 'codex', 'done', 'subtask', 1, 'internal_session', 'bot-sess')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, unread) VALUES ('user-sess', 'ws-1', 'codex', 'done', 'coding', 1)`,
	}
	for _, stmt := range stmts {
		if _, err := db.Writer().ExecContext(ctx, stmt); err != nil {
			_ = db.Close()
			t.Fatalf("exec %q: %v", stmt, err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close db: %v", err)
	}

	reopened, err := Open(ctx, Options{Path: dbPath})
	if err != nil {
		t.Fatalf("reopen db: %v", err)
	}
	defer func() { _ = reopened.Close() }()

	checkUnread := func(id string, want int) {
		t.Helper()
		var got int
		if err := reopened.Reader().QueryRowContext(ctx, `SELECT unread FROM sessions WHERE id = ?`, id).Scan(&got); err != nil {
			t.Fatalf("query %s: %v", id, err)
		}
		if got != want {
			t.Fatalf("session %s unread=%d, want %d", id, got, want)
		}
	}
	checkUnread("bot-sess", 0)
	checkUnread("worker-sess", 0)
	checkUnread("user-sess", 1)
}
