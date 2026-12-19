package sqlite

import (
	"context"
	"path/filepath"
	"testing"
)

func TestMigration0008ArchivesDeletedBotSessionsOnly(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "gian.db")
	db, err := Open(ctx, Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}

	// Simulate an upgraded database right before 0008 runs.
	stmts := []string{
		`DELETE FROM host_schema_migrations WHERE filename = '0008_archive_deleted_bot_sessions.sql'`,
		`INSERT INTO workspaces (id, name, path) VALUES ('ws-1', 'Repo', '/tmp/repo')`,
		`INSERT INTO tasks (id, name, status) VALUES ('task-del', 'Deleted Bot Task', 'open')`,
		// Deleted bot with migrated subtask primary, assignment worker, prefix worker, and task-linked subtask.
		`INSERT INTO sessions (id, workspace_id, task_id, executor, status, session_type, archived, unread) VALUES ('del-primary', 'ws-1', 'task-del', 'codex', 'done', 'subtask', 0, 1)`,
		`INSERT INTO pa_bots (id, name, session_id, deleted_at) VALUES ('bot-del', 'Deleted', 'del-primary', '2026-12-01T00:00:00Z')`,
		`INSERT INTO pa_jobs (id, bot_id, title, goal, status) VALUES ('job-del', 'bot-del', 'Job', '', 'open')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('del-worker-assign', 'ws-1', 'codex', 'done', 'subtask', 0, 1)`,
		`INSERT INTO pa_assignments (id, bot_id, job_id, session_id, title, spec, status) VALUES ('assign-del', 'bot-del', 'job-del', 'del-worker-assign', 'W1', '', 'done')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('del-worker-prefix', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'bot:bot-del')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('del-worker-primary', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'del-primary')`,
		`INSERT INTO sessions (id, workspace_id, task_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('del-worker-task', 'ws-1', 'task-del', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'legacy')`,
		// Active bot and its worker + a session shared with deleted bot's primary creator must stay unarchived.
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('act-primary', 'ws-1', 'codex', 'done', 'manager', 0, 1)`,
		`INSERT INTO pa_bots (id, name, session_id) VALUES ('bot-act', 'Active', 'act-primary')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('act-worker', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'act-primary')`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('shared-worker', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'del-primary')`,
		`INSERT INTO pa_assignments (id, bot_id, session_id, title, spec, status) VALUES ('assign-act-shared', 'bot-act', 'shared-worker', 'Shared', '', 'running')`,
		// User sessions (including migrated subtask with NULL creator and coding session in task-del) must stay unarchived.
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('user-coding', 'ws-1', 'codex', 'done', 'coding', 0, 1)`,
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('user-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1)`,
		`INSERT INTO sessions (id, workspace_id, task_id, executor, status, session_type, archived, unread) VALUES ('user-task-coding', 'ws-1', 'task-del', 'codex', 'done', 'coding', 0, 1)`,
		// Non-bot internal_session row must stay untouched.
		`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('non-bot-internal', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'user-coding')`,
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

	check := func(handle *DB, id string, wantArchived, wantUnread int) {
		t.Helper()
		var archived, unread int
		if err := handle.Reader().QueryRowContext(ctx, `SELECT archived, unread FROM sessions WHERE id = ?`, id).Scan(&archived, &unread); err != nil {
			t.Fatalf("query %s: %v", id, err)
		}
		if archived != wantArchived || unread != wantUnread {
			t.Fatalf("session %s archived=%d unread=%d, want archived=%d unread=%d", id, archived, unread, wantArchived, wantUnread)
		}
	}
	for _, id := range []string{"del-primary", "del-worker-assign", "del-worker-prefix", "del-worker-primary", "del-worker-task"} {
		check(reopened, id, 1, 0)
	}
	for _, id := range []string{"act-primary", "act-worker", "shared-worker", "user-coding", "user-subtask", "user-task-coding", "non-bot-internal"} {
		check(reopened, id, 0, 1)
	}

	// Verify idempotency on reopen.
	if err := reopened.Close(); err != nil {
		t.Fatalf("close reopened: %v", err)
	}
	reopened2, err := Open(ctx, Options{Path: dbPath})
	if err != nil {
		t.Fatalf("second reopen: %v", err)
	}
	defer func() { _ = reopened2.Close() }()
	check(reopened2, "del-primary", 1, 0)
	check(reopened2, "user-coding", 0, 1)
}
