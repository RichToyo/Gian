package pa_test

import (
	"context"
	"path/filepath"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestBotRollupActiveWorkersAndActivity(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Rollup Bot", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'done' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatal(err)
	}

	got, err := engine.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Activity != "idle" || got.ActiveWorkers != 0 {
		t.Fatalf("expected idle/0, got activity=%q activeWorkers=%d", got.Activity, got.ActiveWorkers)
	}

	// Non-archived running worker via pa.Delegate rolls up to activeWorkers=1 and activity=working.
	delegated, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Active child",
		Spec:         "Do work",
		Reason:       "Rollup check",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, delegated.SessionID); err != nil {
		t.Fatal(err)
	}

	// Archived running child must NOT be counted.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO sessions (id, workspace_id, executor, name, status, session_type, archived, created_by_actor_kind, created_by_actor_id)
		VALUES ('arch-worker', 'ws-1', 'codex', 'Archived', 'running', 'subtask', 1, 'internal_session', ?)
	`, bot.SessionID); err != nil {
		t.Fatal(err)
	}

	// Stale running assignment whose session is actually 'error' must NOT be counted.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO sessions (id, workspace_id, executor, name, status, session_type, archived, created_by_actor_kind, created_by_actor_id)
		VALUES ('err-worker', 'ws-1', 'codex', 'Errored', 'error', 'subtask', 0, 'internal_session', ?)
	`, bot.SessionID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_assignments (id, bot_id, session_id, title, spec, status)
		VALUES ('assign-err', ?, 'err-worker', 'Errored', '', 'running')
	`, bot.ID); err != nil {
		t.Fatal(err)
	}

	got, err = engine.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Activity != "working" || got.ActiveWorkers != 1 {
		t.Fatalf("expected working/1, got activity=%q activeWorkers=%d", got.Activity, got.ActiveWorkers)
	}

	// Completing the worker returns bot to idle/0.
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'done' WHERE id = ?`, delegated.SessionID); err != nil {
		t.Fatal(err)
	}
	got, err = engine.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Activity != "idle" || got.ActiveWorkers != 0 {
		t.Fatalf("expected idle/0 after worker done, got activity=%q activeWorkers=%d", got.Activity, got.ActiveWorkers)
	}
}

func TestSendBotMessageQuietCompletionForBackgroundSources(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Quiet Bot", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name      string
		req       pa.BotMessageRequest
		wantQuiet bool
	}{
		{name: "direct dm", req: pa.BotMessageRequest{Text: "hi", TurnSource: "dm"}, wantQuiet: false},
		{name: "workbench", req: pa.BotMessageRequest{Text: "hi", TurnSource: "workbench"}, wantQuiet: false},
		{name: "im wake dm", req: pa.BotMessageRequest{Text: "hi", TurnSource: "dm", IMWake: true}, wantQuiet: true},
		{name: "explicit quiet", req: pa.BotMessageRequest{Text: "hi", TurnSource: "dm", QuietCompletion: true}, wantQuiet: true},
		{name: "schedule", req: pa.BotMessageRequest{Text: "hi", TurnSource: "schedule"}, wantQuiet: true},
		{name: "automation", req: pa.BotMessageRequest{Text: "hi", TurnSource: "automation"}, wantQuiet: true},
		{name: "connector", req: pa.BotMessageRequest{Text: "hi", TurnSource: "connector"}, wantQuiet: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := engine.SendBotMessage(ctx, bot.ID, tc.req)
			if err != nil {
				t.Fatalf("SendBotMessage: %v", err)
			}
			var quietFlag int
			if err := db.Reader().QueryRowContext(ctx, `
				SELECT CASE WHEN json_extract(payload_json, '$.quiet_completion') = 1 THEN 1 ELSE 0 END
				FROM pa_events
				WHERE bot_id = ? AND json_extract(payload_json, '$.delivery_id') = ?
				ORDER BY rowid DESC LIMIT 1
			`, bot.ID, res.DeliveryID).Scan(&quietFlag); err != nil {
				t.Fatalf("query event: %v", err)
			}
			if (quietFlag == 1) != tc.wantQuiet {
				t.Fatalf("quiet_completion=%v, want %v", quietFlag == 1, tc.wantQuiet)
			}
			if _, err := pa.NewSQLiteSessionDriver(db).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
				t.Fatalf("complete active turn: %v", err)
			}
		})
	}
}

type recordingSessionDriver struct {
	inner *pa.SQLiteSessionDriver

	mu             sync.Mutex
	stopped        map[string]int
	sentQuietBySID map[string][]bool
}

func (d *recordingSessionDriver) CreateSession(ctx context.Context, req pa.CreateSessionRequest) (storage.Session, error) {
	return d.inner.CreateSession(ctx, req)
}

func (d *recordingSessionDriver) SendMessage(ctx context.Context, req pa.SendMessageRequest) (pa.DeliveryResult, error) {
	quiet := session.PADispatchFromContext(ctx, req.SessionID).QuietCompletion
	d.mu.Lock()
	if d.sentQuietBySID == nil {
		d.sentQuietBySID = map[string][]bool{}
	}
	d.sentQuietBySID[req.SessionID] = append(d.sentQuietBySID[req.SessionID], quiet)
	d.mu.Unlock()
	return d.inner.SendMessage(ctx, req)
}

func (d *recordingSessionDriver) StopSession(ctx context.Context, sessionID string) (bool, error) {
	d.mu.Lock()
	if d.stopped == nil {
		d.stopped = map[string]int{}
	}
	d.stopped[sessionID]++
	d.mu.Unlock()
	return d.inner.StopSession(ctx, sessionID)
}

func (d *recordingSessionDriver) GetSession(ctx context.Context, sessionID string) (storage.Session, error) {
	return d.inner.GetSession(ctx, sessionID)
}

func setupPATestEnvWithSpy(t *testing.T) (*pa.Engine, *sqlite.DB, *bus.Bus, *recordingSessionDriver) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-1", Name: "Main", Path: filepath.Join(dir, "ws")}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID: "agent-claude", Name: "Claude", PluginID: "claude", Executor: "claude", Enabled: true,
		ConfigJSON: `{"model":"claude-opus-4-6","models":["claude-opus-4-6"],"efforts":["medium"],"capabilities":["code","review"]}`,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID: "agent-codex", Name: "Codex", PluginID: "codex", Executor: "codex", Enabled: true,
		ConfigJSON: `{"model":"gpt-5.4","models":["gpt-5.4"],"efforts":["medium"],"capabilities":["code","test"]}`,
	}); err != nil {
		t.Fatal(err)
	}
	evBus := bus.New()
	t.Cleanup(evBus.Close)
	spy := &recordingSessionDriver{inner: pa.NewSQLiteSessionDriver(db)}
	engine, err := pa.NewEngine(pa.EngineOptions{
		DB:       db,
		DataDir:  dir,
		Bus:      evBus,
		Sessions: spy,
	})
	if err != nil {
		t.Fatal(err)
	}
	return engine, db, evBus, spy
}

func TestDeleteBotArchivesAndStopsOwnedSessionsOnly(t *testing.T) {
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

	// Delegate a running worker under botA.
	workerA, err := engine.Delegate(ctx, botA.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Worker A",
		Spec:         "Do work",
		Reason:       "Delete test",
	})
	if err != nil {
		t.Fatal(err)
	}
	// Mark botA primary and workerA running and unread, and attach a legacy task_id to botA primary.
	stmts := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO tasks (id, name, status) VALUES ('task-a', 'Task A', 'open')`, nil},
		{`UPDATE sessions SET status = 'running', unread = 1, task_id = 'task-a' WHERE id = ?`, []any{botA.SessionID}},
		{`UPDATE sessions SET status = 'running', unread = 1 WHERE id = ?`, []any{workerA.SessionID}},
		{`INSERT INTO pa_jobs (id, bot_id, title, goal, status) VALUES ('job-a', 'bot-a', 'Job A', '', 'open')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('worker-a-job', 'ws-1', 'codex', 'done', 'subtask', 0, 1)`, nil},
		{`INSERT INTO pa_assignments (id, bot_id, job_id, session_id, title, spec, status) VALUES ('assign-a-job', 'bot-a', 'job-a', 'worker-a-job', 'Job worker', '', 'done')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('worker-a-prefix', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'bot:bot-a')`, nil},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('worker-a-id', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'bot-a')`, nil},
		{`INSERT INTO sessions (id, workspace_id, task_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('worker-a-task', 'ws-1', 'task-a', 'codex', 'done', 'subtask', 0, 1, 'internal_session', 'legacy-parent')`, nil},
		// User-created sessions (including a user coding session sharing task-a) MUST NOT be archived.
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread) VALUES ('user-sess', 'ws-1', 'codex', 'done', 'coding', 0, 1)`, nil},
		{`INSERT INTO sessions (id, workspace_id, task_id, executor, status, session_type, archived, unread) VALUES ('user-task-sess', 'ws-1', 'task-a', 'codex', 'done', 'coding', 0, 1)`, nil},
		// Active botB primary + worker + shared session owned by botB MUST NOT be archived.
		{`UPDATE sessions SET status = 'running', unread = 1 WHERE id = ?`, []any{botB.SessionID}},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('worker-b', 'ws-1', 'codex', 'running', 'subtask', 0, 1, 'internal_session', ?)`, []any{botB.SessionID}},
		{`INSERT INTO sessions (id, workspace_id, executor, status, session_type, archived, unread, created_by_actor_kind, created_by_actor_id) VALUES ('shared-with-b', 'ws-1', 'codex', 'done', 'subtask', 0, 1, 'internal_session', ?)`, []any{botA.SessionID}},
		{`INSERT INTO pa_assignments (id, bot_id, session_id, title, spec, status) VALUES ('assign-b-shared', 'bot-b', 'shared-with-b', 'Shared', '', 'running')`, nil},
	}
	for _, st := range stmts {
		if _, err := db.Writer().ExecContext(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("exec %q: %v", st.sql, err)
		}
	}

	if err := engine.DeleteBot(ctx, botA.ID); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}

	check := func(id string, wantArchived, wantUnread int) {
		t.Helper()
		var archived, unread int
		if err := db.Reader().QueryRowContext(ctx, `SELECT archived, unread FROM sessions WHERE id = ?`, id).Scan(&archived, &unread); err != nil {
			t.Fatalf("query %s: %v", id, err)
		}
		if archived != wantArchived || unread != wantUnread {
			t.Fatalf("session %s archived=%d unread=%d, want archived=%d unread=%d", id, archived, unread, wantArchived, wantUnread)
		}
	}
	for _, id := range []string{botA.SessionID, workerA.SessionID, "worker-a-job", "worker-a-prefix", "worker-a-id", "worker-a-task"} {
		check(id, 1, 0)
	}
	for _, id := range []string{"user-sess", "user-task-sess", botB.SessionID, "worker-b", "shared-with-b"} {
		check(id, 0, 1)
	}

	spy.mu.Lock()
	defer spy.mu.Unlock()
	if spy.stopped[botA.SessionID] != 1 || spy.stopped[workerA.SessionID] != 1 {
		t.Fatalf("expected StopSession for botA primary and running worker, got %v", spy.stopped)
	}
	if spy.stopped[botB.SessionID] != 0 || spy.stopped["worker-b"] != 0 || spy.stopped["user-sess"] != 0 {
		t.Fatalf("unexpected StopSession calls: %v", spy.stopped)
	}
}

func TestDelegateAndWorkerFollowupSetQuietCompletion(t *testing.T) {
	ctx := context.Background()
	engine, db, _, spy := setupPATestEnvWithSpy(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Quiet Delegate Bot", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	deliv, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Worker",
		Spec:         "Do work",
		Reason:       "Quiet check",
	})
	if err != nil {
		t.Fatal(err)
	}
	workerSess, err := db.Sessions().Get(ctx, deliv.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	if !workerSess.QuietForOwner {
		t.Fatalf("expected delegated worker to have quiet_for_owner=true")
	}
	if _, err := spy.inner.CompleteActiveTurn(ctx, deliv.SessionID); err != nil {
		t.Fatal(err)
	}
	// Simulate a migrated worker whose quiet_for_owner is false; follow-up MUST still set QuietCompletion.
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET quiet_for_owner = 0 WHERE id = ?`, deliv.SessionID); err != nil {
		t.Fatal(err)
	}
	workerSess, err = db.Sessions().Get(ctx, deliv.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.SendWorkerFollowup(ctx, bot.SessionID, workerSess, pa.SendMessageRequest{
		Text: "follow up",
		Busy: "queue",
	}); err != nil {
		t.Fatalf("SendWorkerFollowup: %v", err)
	}

	spy.mu.Lock()
	flags := append([]bool(nil), spy.sentQuietBySID[deliv.SessionID]...)
	spy.mu.Unlock()
	if len(flags) != 2 || !flags[0] || !flags[1] {
		t.Fatalf("expected QuietCompletion=true on delegate and followup sends, got %v", flags)
	}
}
