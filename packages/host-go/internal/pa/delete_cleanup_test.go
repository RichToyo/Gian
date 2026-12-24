package pa_test

import (
	"bytes"
	"context"
	"database/sql"
	"log/slog"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestDeleteBotArchivesRemoteSessionsOrphanSubtasksAndSchedules(t *testing.T) {
	ctx := context.Background()
	engine, db, _, spy := setupPATestEnvWithSpy(t)

	botA, err := engine.CreateBot(ctx, pa.CreateBotRequest{ID: "bot-a", Name: "Bot A", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	botB, err := engine.CreateBot(ctx, pa.CreateBotRequest{ID: "bot-b", Name: "Bot B", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}

	workerA, err := engine.Delegate(ctx, botA.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Worker A",
		Spec:         "Do work",
		Reason:       "Delete cleanup test",
	})
	if err != nil {
		t.Fatal(err)
	}

	stmts := []struct {
		sql  string
		args []any
	}{
		{`UPDATE pa_bots SET im_member_id = 'bot_bot-a' WHERE id = 'bot-a'`, nil},
		{`UPDATE pa_bots SET im_member_id = 'bot_bot-b' WHERE id = 'bot-b'`, nil},
		{`UPDATE sessions SET status = 'running', unread = 1 WHERE id IN (?, ?)`, []any{botA.SessionID, workerA.SessionID}},
		// Legacy remote: actor-ID sessions provably tied to bot-a (including transitive remote descendant).
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('remote-a-direct', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'remote:bot-a')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('remote-a-env-bot', 'ws-1', 'codex', 'running', 'subtask', 0, 1, 'external_controller', 'remote:env-1:bot-a')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('remote-a-env-sess', 'ws-1', 'codex', 'done', 'coding', 0, 1, 'internal_session', ?)`, []any{"remote:env-1:" + botA.SessionID}},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('remote-a-im', 'ws-1', 'codex', 'done', 'subtask', 0, 1, NULL, 'remote:env-1:bot_bot-a')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('remote-a-worker', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', ?)`, []any{"remote:env-1:" + workerA.SessionID}},
		// Transitive subtask sessions provably tied to bot-a.
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('subtask-a-child', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', ?)`, []any{workerA.SessionID}},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('subtask-a-grandchild', 'ws-1', 'codex', 'running', 'subtask', 0, 1, 'internal_session', 'subtask-a-child')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('subtask-a-null-kind', 'ws-1', 'codex', 'done', 'subtask', 0, 1, NULL, 'bot:bot-a')`, nil},
		// Active and paused schedules owned by bot-a + one completed schedule (must stay completed).
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-a-bot', ?, 'bot', 'bot-a', 'Bot A Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, []any{botA.SessionID}},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-a-pabot', NULL, 'pa_bot', 'bot-a', 'Bot A Legacy Target', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-a-paused', ?, 'bot', 'bot-a', 'Bot A Paused Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'paused', '2026-12-24T09:00:00Z')`, []any{botA.SessionID}},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-a-ctrl', ?, 'session', ?, 'Bot A Session Timer', 'check', '{"kind":"once","at":"2026-12-24T09:00:00Z"}', 'active', '2026-12-24T09:00:00Z')`, []any{botA.SessionID, botA.SessionID}},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-a-worker', ?, 'session', ?, 'Worker A Timer', 'check', '{"kind":"once","at":"2026-12-24T09:00:00Z"}', 'paused', '2026-12-24T09:00:00Z')`, []any{workerA.SessionID, workerA.SessionID}},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-a-completed', ?, 'bot', 'bot-a', 'Bot A Done', 'check', '{"kind":"once","at":"2026-12-20T09:00:00Z"}', 'completed', NULL)`, []any{botA.SessionID}},
		// Active bot-b sessions and schedules (MUST remain untouched).
		{`UPDATE sessions SET status = 'running', unread = 1 WHERE id = ?`, []any{botB.SessionID}},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('worker-b', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', ?)`, []any{botB.SessionID}},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('remote-b-env', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'remote:env-1:bot-b')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('subtask-b-child', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'worker-b')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-b-bot', ?, 'bot', 'bot-b', 'Bot B Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, []any{botB.SessionID}},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-b-paused', ?, 'bot', 'bot-b', 'Bot B Paused', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'paused', '2026-12-24T09:00:00Z')`, []any{botB.SessionID}},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-b-ctrl', ?, 'session', ?, 'Bot B Timer', 'check', '{"kind":"once","at":"2026-12-24T09:00:00Z"}', 'active', '2026-12-24T09:00:00Z')`, []any{botB.SessionID, botB.SessionID}},
		// Unrelated/unknown creator sessions and user sessions (MUST remain untouched).
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('remote-unknown', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'remote:env-1:unknown-id')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('subtask-unknown', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'nonexistent-parent')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('user-coding', 'ws-1', 'codex', 'done', 'coding', 0, 1)`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('user-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1)`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('user-internal-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'user-coding')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-user', 'user-coding', 'session', 'user-coding', 'User Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, nil},
	}
	for _, st := range stmts {
		if _, err := db.Writer().ExecContext(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("exec %q: %v", st.sql, err)
		}
	}

	var sessionsBefore, schedulesBefore int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions`).Scan(&sessionsBefore)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedules`).Scan(&schedulesBefore)

	if err := engine.DeleteBot(ctx, botA.ID); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}

	// Verify archive-only invariant: zero rows deleted.
	var sessionsAfter, schedulesAfter int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions`).Scan(&sessionsAfter)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedules`).Scan(&schedulesAfter)
	if sessionsAfter != sessionsBefore || schedulesAfter != schedulesBefore {
		t.Fatalf("DeleteBot deleted rows: sessions %d->%d schedules %d->%d", sessionsBefore, sessionsAfter, schedulesBefore, schedulesAfter)
	}

	checkSession := func(id string, wantArchived, wantUnread int) {
		t.Helper()
		var archived, unread int
		if err := db.Reader().QueryRowContext(ctx, `SELECT archived, unread FROM sessions WHERE id = ?`, id).Scan(&archived, &unread); err != nil {
			t.Fatalf("query session %s: %v", id, err)
		}
		if archived != wantArchived || unread != wantUnread {
			t.Fatalf("session %s archived=%d unread=%d, want archived=%d unread=%d", id, archived, unread, wantArchived, wantUnread)
		}
	}
	for _, id := range []string{
		botA.SessionID, workerA.SessionID,
		"remote-a-direct", "remote-a-env-bot", "remote-a-env-sess", "remote-a-im", "remote-a-worker",
		"subtask-a-child", "subtask-a-grandchild", "subtask-a-null-kind",
	} {
		checkSession(id, 1, 0)
	}
	for _, id := range []string{
		botB.SessionID, "worker-b", "remote-b-env", "subtask-b-child",
		"remote-unknown", "subtask-unknown",
		"user-coding", "user-subtask", "user-internal-subtask",
	} {
		checkSession(id, 0, 1)
	}

	checkSchedule := func(id, wantStatus string, wantNextRun bool) {
		t.Helper()
		var status string
		var nextRun sql.NullString
		if err := db.Reader().QueryRowContext(ctx, `SELECT status, next_run_at FROM schedules WHERE id = ?`, id).Scan(&status, &nextRun); err != nil {
			t.Fatalf("query schedule %s: %v", id, err)
		}
		if status != wantStatus {
			t.Fatalf("schedule %s status=%q, want %q", id, status, wantStatus)
		}
		if wantNextRun && (!nextRun.Valid || nextRun.String == "") {
			t.Fatalf("schedule %s expected non-empty next_run_at, got %v", id, nextRun)
		}
		if !wantNextRun && nextRun.Valid && nextRun.String != "" {
			t.Fatalf("schedule %s expected NULL next_run_at, got %q", id, nextRun.String)
		}
	}
	for _, id := range []string{"sched-a-bot", "sched-a-pabot", "sched-a-paused", "sched-a-ctrl", "sched-a-worker"} {
		checkSchedule(id, "archived", false)
	}
	checkSchedule("sched-a-completed", "completed", false)
	for _, id := range []string{"sched-b-bot", "sched-b-ctrl", "sched-user"} {
		checkSchedule(id, "active", true)
	}
	checkSchedule("sched-b-paused", "paused", true)

	spy.mu.Lock()
	defer spy.mu.Unlock()
	for _, id := range []string{botA.SessionID, workerA.SessionID, "remote-a-env-bot", "subtask-a-grandchild"} {
		if spy.stopped[id] != 1 {
			t.Fatalf("expected StopSession for running deleted-bot session %s, got %v", id, spy.stopped)
		}
	}
	if spy.stopped[botB.SessionID] != 0 {
		t.Fatalf("must not stop active botB session, got %v", spy.stopped)
	}
}

func TestReconcileDeletedBotOrphansScopedIdempotentAndSkipsRunning(t *testing.T) {
	ctx := context.Background()
	engine, db, _, spy := setupPATestEnvWithSpy(t)

	botLive, err := engine.CreateBot(ctx, pa.CreateBotRequest{ID: "bot-live", Name: "Live Bot", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}

	stmts := []struct {
		sql  string
		args []any
	}{
		// Soft-deleted bot from an earlier version with multi-level subtask chain, remote: sessions,
		// running/pending orphans (must be skipped at boot), and active/paused/completed schedules.
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('old-primary', 'ws-1', 'codex', 'done', 'manager', 0, 1)`, nil},
		{`INSERT INTO pa_bots (id, name, session_id, im_member_id, deleted_at) VALUES ('bot-old', 'Old Bot', 'old-primary', 'bot_bot-old', '2026-12-01T00:00:00Z')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('old-remote-bot', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'remote:env-old:bot-old')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('old-remote-sess', 'ws-1', 'codex', 'done', 'coding', 0, 1, 'external_controller', 'remote:env-old:old-primary')`, nil},
		// Multi-level chain under bot-old: old-primary -> old-child-subtask -> old-grandchild-subtask -> old-greatgrandchild-subtask.
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('old-child-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'old-primary')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('old-grandchild-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'old-child-subtask')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('old-greatgrandchild-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'old-grandchild-subtask')`, nil},
		// Running and pending orphans of bot-old: MUST be skipped at boot (neither archived nor stopped).
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('old-running-worker', 'ws-1', 'codex', 'running', 'subtask', 0, 1, 'internal_session', 'old-primary')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('old-pending-worker', 'ws-1', 'codex', 'pending', 'subtask', 0, 1, 'internal_session', 'bot:bot-old')`, nil},
		// Schedules owned by bot-old: active and paused MUST be archived; completed MUST stay completed.
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-old-active', 'old-primary', 'bot', 'bot-old', 'Old Bot Active Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-old-paused', 'old-primary', 'bot', 'bot-old', 'Old Bot Paused Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'paused', '2026-12-24T09:00:00Z')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-old-sess', 'old-primary', 'session', 'old-primary', 'Old Session Timer', 'check', '{"kind":"once","at":"2026-12-24T09:00:00Z"}', 'active', '2026-12-24T09:00:00Z')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-old-completed', 'old-primary', 'bot', 'bot-old', 'Old Completed Timer', 'check', '{"kind":"once","at":"2026-12-20T09:00:00Z"}', 'completed', NULL)`, nil},
		// NOT tied to any deleted bot — MUST NOT be archived:
		// 1) Subtask of a user-archived parent session.
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('user-archived-parent', 'ws-1', 'codex', 'done', 'coding', 1, 0)`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('user-archived-parent-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'user-archived-parent')`, nil},
		// 2) Subtasks/remote sessions with unknown or nonexistent creator IDs (no deleted_at IS NOT NULL bot).
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('unknown-bot-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'bot:never-existed')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('unknown-internal-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'nonexistent-parent-session')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('unknown-remote-session', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'remote:env-1:never-existed')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-unknown-bot', NULL, 'bot', 'never-existed', 'Unknown Bot Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, nil},
		// 3) Live bot sessions and schedules (including an earlier archived control session of bot-live with an active worker).
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('live-worker', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', ?)`, []any{botLive.SessionID}},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('live-remote', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'remote:env-1:bot-live')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('live-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'live-worker')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-live-active', ?, 'bot', 'bot-live', 'Live Bot Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, []any{botLive.SessionID}},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-live-paused', ?, 'bot', 'bot-live', 'Live Bot Paused', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'paused', '2026-12-24T09:00:00Z')`, []any{botLive.SessionID}},
		// 4) Ordinary user sessions and schedules.
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('user-coding', 'ws-1', 'codex', 'done', 'coding', 0, 1)`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('user-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1)`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('user-child-subtask', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'user-coding')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-user-coding', 'user-coding', 'session', 'user-coding', 'User Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, nil},
		{`INSERT INTO schedules (id, control_session_id, target_kind, target_id, name, prompt, trigger_json, status, next_run_at) VALUES ('sched-user-archived', 'user-archived-parent', 'session', 'user-archived-parent', 'User Archived Session Cron', 'check', '{"kind":"cron","expression":"0 9 * * *"}', 'active', '2026-12-24T09:00:00Z')`, nil},
	}
	for _, st := range stmts {
		if _, err := db.Writer().ExecContext(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("exec %q: %v", st.sql, err)
		}
	}

	var sessionsBefore, schedulesBefore int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions`).Scan(&sessionsBefore)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedules`).Scan(&schedulesBefore)

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))

	// Pass 1: archives non-running deleted-bot orphans (including multi-level chain),
	// skips running/pending ones, archives active+paused schedules, and logs counts.
	counts1, err := engine.ReconcileDeletedBotOrphans(ctx, logger)
	if err != nil {
		t.Fatalf("ReconcileDeletedBotOrphans pass 1: %v", err)
	}
	if counts1.SessionsArchived != 6 ||
		counts1.RemoteSessionsArchived != 2 ||
		counts1.OrphanSubtasksArchived != 4 ||
		counts1.RunningSessionsSkipped != 2 ||
		counts1.SchedulesArchived != 3 {
		t.Fatalf("unexpected pass 1 counts: %+v", counts1)
	}
	logOut := logBuf.String()
	for _, want := range []string{
		"reconciled deleted bot orphans",
		"sessions_archived=6",
		"remote_sessions_archived=2",
		"orphan_subtasks_archived=4",
		"running_sessions_skipped=2",
		"schedules_archived=3",
	} {
		if !strings.Contains(logOut, want) {
			t.Fatalf("expected reconciliation log to contain %q, got:\n%s", want, logOut)
		}
	}

	// Verify archive-only invariant: zero rows deleted, zero sessions stopped at boot.
	var sessionsAfter, schedulesAfter int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions`).Scan(&sessionsAfter)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedules`).Scan(&schedulesAfter)
	if sessionsAfter != sessionsBefore || schedulesAfter != schedulesBefore {
		t.Fatalf("reconciliation deleted rows: sessions %d->%d schedules %d->%d", sessionsBefore, sessionsAfter, schedulesBefore, schedulesAfter)
	}
	spy.mu.Lock()
	if len(spy.stopped) != 0 {
		spy.mu.Unlock()
		t.Fatalf("reconciliation must not stop sessions at boot, got %v", spy.stopped)
	}
	spy.mu.Unlock()

	checkSession := func(id string, wantArchived int) int {
		t.Helper()
		var archived, rev int
		if err := db.Reader().QueryRowContext(ctx, `SELECT archived, revision FROM sessions WHERE id = ?`, id).Scan(&archived, &rev); err != nil {
			t.Fatalf("query session %s: %v", id, err)
		}
		if archived != wantArchived {
			t.Fatalf("session %s archived=%d, want %d", id, archived, wantArchived)
		}
		return rev
	}
	archivedIDs := []string{
		"old-primary", "old-remote-bot", "old-remote-sess",
		"old-child-subtask", "old-grandchild-subtask", "old-greatgrandchild-subtask",
	}
	sessRevs := make(map[string]int, len(archivedIDs))
	for _, id := range archivedIDs {
		sessRevs[id] = checkSession(id, 1)
	}
	untouchedIDs := []string{
		"old-running-worker", "old-pending-worker",
		"user-archived-parent-subtask",
		"unknown-bot-subtask", "unknown-internal-subtask", "unknown-remote-session",
		botLive.SessionID, "live-worker", "live-remote", "live-subtask",
		"user-coding", "user-subtask", "user-child-subtask",
	}
	for _, id := range untouchedIDs {
		checkSession(id, 0)
	}

	checkSchedule := func(id, wantStatus string) int {
		t.Helper()
		var status string
		var rev int
		if err := db.Reader().QueryRowContext(ctx, `SELECT status, revision FROM schedules WHERE id = ?`, id).Scan(&status, &rev); err != nil {
			t.Fatalf("query schedule %s: %v", id, err)
		}
		if status != wantStatus {
			t.Fatalf("schedule %s status=%q, want %q", id, status, wantStatus)
		}
		return rev
	}
	schedRevs := make(map[string]int)
	for _, id := range []string{"sched-old-active", "sched-old-paused", "sched-old-sess"} {
		schedRevs[id] = checkSchedule(id, "archived")
	}
	checkSchedule("sched-old-completed", "completed")
	for _, id := range []string{"sched-unknown-bot", "sched-live-active", "sched-user-coding", "sched-user-archived"} {
		checkSchedule(id, "active")
	}
	checkSchedule("sched-live-paused", "paused")

	// Pass 2: strictly idempotent (zero new archives, revisions unchanged, still skips the 2 running/pending rows).
	counts2, err := engine.ReconcileDeletedBotOrphans(ctx, logger)
	if err != nil {
		t.Fatalf("ReconcileDeletedBotOrphans pass 2: %v", err)
	}
	if counts2.SessionsArchived != 0 ||
		counts2.RemoteSessionsArchived != 0 ||
		counts2.OrphanSubtasksArchived != 0 ||
		counts2.SchedulesArchived != 0 ||
		counts2.RunningSessionsSkipped != 2 {
		t.Fatalf("expected zero new archives on second pass, got %+v", counts2)
	}
	for id, wantRev := range sessRevs {
		if gotRev := checkSession(id, 1); gotRev != wantRev {
			t.Fatalf("session %s revision mutated on second pass: %d -> %d", id, wantRev, gotRev)
		}
	}
	for id, wantRev := range schedRevs {
		if gotRev := checkSchedule(id, "archived"); gotRev != wantRev {
			t.Fatalf("schedule %s revision mutated on second pass: %d -> %d", id, wantRev, gotRev)
		}
	}
}
