package session

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// gatedRouter answers a routed request when the test says so.
type gatedRouter struct {
	routes bool
	asked  chan (<-chan struct{})
	answer chan bool
}

func (r *gatedRouter) ShouldRouteWorkerInteraction(context.Context, string) bool { return r.routes }

func (r *gatedRouter) RouteWorkerInteraction(ctx context.Context, _ WorkerInteractionEvent) (bool, error) {
	r.asked <- ctx.Done()
	select {
	case answer := <-r.answer:
		return answer, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

type workerRequestEnv struct {
	*testing.T
	mgr    *Manager
	db     *sqlite.DB
	router *gatedRouter
	worker storage.Session
	told   func() int // attention notifications so far
}

// newWorkerRequestEnv has a quiet Worker of an assistant that starts a turn and asks for an
// approval ("inter-1").
func newWorkerRequestEnv(t *testing.T, routes bool) *workerRequestEnv {
	t.Helper()
	ctx := context.Background()
	mgr, db, b, _, _ := newTestSessionEnv(t, "")
	att, unsub := b.Subscribe("attention", 64)
	t.Cleanup(unsub)
	env := &workerRequestEnv{T: t, mgr: mgr, db: db, router: &gatedRouter{routes: routes, asked: make(chan (<-chan struct{}), 4), answer: make(chan bool, 4)}}
	seen := 0
	env.told = func() int {
		for {
			select {
			case <-att:
				seen++
			default:
				return seen
			}
		}
	}
	mgr.SetInteractionRouter(env.router)
	wsp, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "Main", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	name := "Build"
	if env.worker, err = mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsp.ID, Executor: "codex", Name: &name, SessionType: "subtask", QuietForOwner: true}); err != nil {
		t.Fatal(err)
	}
	bot, err := db.Sessions().Create(ctx, storage.Session{ID: "s-bot", Executor: "claude", Status: "done"})
	if err != nil {
		t.Fatal(err)
	}
	env.exec(`INSERT INTO pa_bots (id, name, session_id) VALUES ('bot-1', 'Ada', ?)`, bot.ID)
	env.exec(`INSERT INTO pa_assignments (id, bot_id, session_id, title, spec, status) VALUES ('a-1', 'bot-1', ?, 'Build', '', 'running')`, env.worker.ID)
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: env.worker.ID, Text: "approval:1", Busy: "fail"}); err != nil {
		t.Fatal(err)
	}
	return env
}

func (env *workerRequestEnv) asked() <-chan struct{} {
	env.Helper()
	select {
	case done := <-env.router.asked:
		return done
	case <-time.After(20 * time.Second):
		env.Fatal("gave up waiting for the assistant request")
		return nil
	}
}

// Wait only for this request. The queue may still start work on the live manager.
func (env *workerRequestEnv) answer(done <-chan struct{}, routed bool) {
	env.Helper()
	env.router.answer <- routed
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		env.Fatal("gave up waiting for request routing")
	}
}

func (env *workerRequestEnv) exec(query string, args ...any) {
	env.Helper()
	if _, err := env.db.Writer().ExecContext(context.Background(), query, args...); err != nil {
		env.Fatalf("%s: %v", query, err)
	}
}

func (env *workerRequestEnv) inbox() string {
	env.Helper()
	var status string
	_ = env.db.Reader().QueryRowContext(context.Background(), `SELECT status FROM inbox_items WHERE id = 'approval:inter-1'`).Scan(&status)
	return status
}

// menubar is the reason the menubar shows for the Worker, or "".
func (env *workerRequestEnv) menubar() string {
	env.Helper()
	items, _, err := env.mgr.PendingItems(context.Background(), 0)
	if err != nil {
		env.Fatal(err)
	}
	for _, item := range items {
		if item.SessionID == env.worker.ID {
			return item.Reason
		}
	}
	return ""
}

// menubarTarget is where a click on the Worker's row in the menubar goes.
func (env *workerRequestEnv) menubarTarget() map[string]any {
	env.Helper()
	ctx := context.Background()
	items, _, err := env.mgr.PendingItems(ctx, 0)
	if err != nil {
		env.Fatal(err)
	}
	for _, item := range items {
		if item.SessionID != env.worker.ID {
			continue
		}
		res, err := env.mgr.MenubarNavigate(ctx, item.SessionID, item.Revision)
		if err != nil {
			env.Fatal(err)
		}
		target, _ := res["target"].(map[string]any)
		return target
	}
	return nil
}

func (env *workerRequestEnv) eventually(what string, ok func() bool) {
	env.Helper()
	for deadline := time.Now().Add(20 * time.Second); !ok(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(deadline) {
			env.Fatalf("gave up waiting for %s", what)
		}
	}
}

func (env *workerRequestEnv) requested() {
	env.Helper()
	env.eventually("the request", func() bool {
		inter, err := env.mgr.GetInteraction(context.Background(), "inter-1")
		return err == nil && inter.Status == "pending"
	})
}

func (env *workerRequestEnv) respond() error {
	_, err := env.mgr.RespondInteraction(context.Background(), RespondInteractionInput{
		SessionID: env.worker.ID, InteractionID: "inter-1", Decision: "allow_once", ResolvedBy: "user",
	})
	return err
}

// Workers are quiet for the owner because their assistant looks after them. If the assistant
// can't be reached, its Worker's request goes to the owner: inbox, notification and menubar.
func TestUnreachableAssistantLeavesTheRequestToTheOwner(t *testing.T) {
	for _, tc := range []struct {
		name   string
		routes bool
	}{{"the assistant did not get it", true}, {"the assistant is paused or deleted", false}} {
		t.Run(tc.name, func(t *testing.T) {
			env := newWorkerRequestEnv(t, tc.routes)
			env.requested()
			if tc.routes {
				done := env.asked()
				if env.inbox() != "" || env.menubar() != "" || env.told() != 0 {
					t.Fatal("the owner was asked before the assistant had its chance")
				}
				env.answer(done, false)
			}
			env.eventually("the owner's copy", func() bool { return env.inbox() == "pending" && env.told() == 1 })
			if got := env.menubar(); got != "approval" {
				t.Fatalf("menubar = %q, want approval", got)
			}
			if got := env.menubarTarget(); got["session_id"] != env.worker.ID || got["interaction_id"] != "inter-1" {
				t.Fatalf("the menubar opens %v, want the Worker's chat at its request", got)
			}

			// The owner answers: the copy closes, and a second answer is refused.
			if err := env.respond(); err != nil {
				t.Fatal(err)
			}
			if env.inbox() != "resolved" || env.menubar() != "" {
				t.Fatalf("after the answer: inbox %q, menubar %q, want it closed", env.inbox(), env.menubar())
			}
			if err := env.respond(); err == nil {
				t.Fatal("the request was answered twice")
			}
		})
	}
}

// The assistant got the request after all and answers it. The tool server records that answer,
// before or after the agent confirms it; the owner's copy closes either way.
func TestAssistantsAnswerClosesTheOwnersCopy(t *testing.T) {
	ctx := context.Background()
	env := newWorkerRequestEnv(t, true)
	env.answer(env.asked(), false)
	env.eventually("the owner's copy", func() bool { return env.inbox() == "pending" })
	env.mgr.CloseSettledRequests(ctx)
	if env.inbox() != "pending" {
		t.Fatal("an open request was closed")
	}
	env.exec(`UPDATE proxy_interactions SET status = 'resolved', decision = 'allow_once', resolved_by = 'bot-1' WHERE id = 'inter-1'`)
	if got := env.menubar(); got != "" {
		t.Fatalf("menubar = %q for an answered request", got)
	}
	env.mgr.CloseSettledRequests(ctx)
	if env.inbox() != "resolved" {
		t.Fatalf("inbox = %q, want resolved", env.inbox())
	}
	if err := env.respond(); err == nil {
		t.Fatal("the owner could answer a second time")
	}
}

func TestResolvedNotificationBeforeResponseAck(t *testing.T) {
	ctx := context.Background()
	env := newWorkerRequestEnv(t, false)
	env.requested()
	// RespondInteraction reserves the next revision before making the RPC.
	env.exec(`UPDATE proxy_interactions SET status = 'resolving', revision = revision + 1 WHERE id = 'inter-1'`)
	if err := env.mgr.handleInteractionResolved(ctx, env.worker, nil, proxy.InteractionResolvedData{
		InteractionID: "inter-1", Outcome: "submitted", ActionID: "allow",
	}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := env.mgr.finalizeInteractionAtomic(ctx, env.worker.ID, "inter-1", "resolved", nil, nil, false); err != nil {
		t.Fatal(err)
	}
	got, err := env.mgr.GetInteraction(ctx, "inter-1")
	if err != nil || got.Status != "resolved" || got.Revision != 2 || env.inbox() != "resolved" {
		t.Fatalf("after notification and ACK: status %q revision %d inbox %q: %v", got.Status, got.Revision, env.inbox(), err)
	}
}

// Some agents report a "no" to a question as cancelled. When that overtakes the reply it is still the
// owner's answer; a question that was closed for another reason is not.
func TestCancelledNotificationBeforeResponseAck(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct{ name, decision, by, want string }{
		{"a no", "decline", "im", "resolved"},
		{"keep planning", "keep_planning", "web", "resolved"},
		{"a yes", "allow_once", "im", "cancelled"},
		{"the turn ended", "decline", "auto", "cancelled"},
	} {
		t.Run(c.name, func(t *testing.T) {
			env := newWorkerRequestEnv(t, false)
			env.requested()
			// RespondInteraction reserves the question with the answer before making the RPC.
			env.exec(`UPDATE proxy_interactions SET status = 'resolving', decision = '` + c.decision + `', resolved_by = 'im', revision = revision + 1 WHERE id = 'inter-1'`)
			if err := env.mgr.handleInteractionResolved(ctx, env.worker, nil, proxy.InteractionResolvedData{InteractionID: "inter-1", Outcome: "cancelled"}, nil); err != nil {
				t.Fatal(err)
			}
			env.exec(`UPDATE proxy_interactions SET resolved_by = '` + c.by + `' WHERE id = 'inter-1'`)
			if _, err := env.mgr.finalizeInteractionAtomic(ctx, env.worker.ID, "inter-1", "resolved", nil, nil, false); err != nil {
				t.Fatal(err)
			}
			got, err := env.mgr.GetInteraction(ctx, "inter-1")
			if err != nil || got.Status != c.want || got.Decision == nil || *got.Decision != c.decision {
				t.Fatalf("after notification and ACK: %+v, want it %s: %v", got, c.want, err)
			}
		})
	}
}

func TestReachedAssistantKeepsTheRequestFromTheOwner(t *testing.T) {
	env := newWorkerRequestEnv(t, true)
	env.answer(env.asked(), true)
	if env.inbox() != "" || env.menubar() != "" || env.told() != 0 {
		t.Fatalf("the owner was asked too: inbox %q, menubar %q", env.inbox(), env.menubar())
	}
}

// The request was answered, or its Worker stopped, while Gian still tried to reach the
// assistant. It must not appear as open afterwards.
func TestSettledRequestNeverShowsUpAsOpen(t *testing.T) {
	ctx := context.Background()
	t.Run("answered", func(t *testing.T) {
		env := newWorkerRequestEnv(t, true)
		done := env.asked()
		if err := env.respond(); err != nil {
			t.Fatal(err)
		}
		env.answer(done, false)
		if env.inbox() != "" || env.told() != 0 {
			t.Fatalf("an answered request reached the owner: inbox %q", env.inbox())
		}
	})
	t.Run("the Worker stopped first", func(t *testing.T) {
		env := newWorkerRequestEnv(t, true)
		done := env.asked()
		if _, err := env.mgr.StopSession(ctx, env.worker.ID, nil); err != nil {
			t.Fatal(err)
		}
		env.answer(done, false)
		if env.inbox() != "" || env.told() != 0 {
			t.Fatalf("a cancelled request reached the owner: inbox %q", env.inbox())
		}
	})
	t.Run("the Worker stops later", func(t *testing.T) {
		env := newWorkerRequestEnv(t, true)
		env.answer(env.asked(), false)
		env.eventually("the owner's copy", func() bool { return env.inbox() == "pending" })
		if _, err := env.mgr.StopSession(ctx, env.worker.ID, nil); err != nil {
			t.Fatal(err)
		}
		if env.inbox() != "cancelled" || env.menubar() != "" {
			t.Fatalf("inbox %q, menubar %q, want the request cancelled", env.inbox(), env.menubar())
		}
	})
}

// Only what this start cut off counts as interrupted, and the note survives a start that did
// not get far enough to use it.
func TestInterruptedTurnsAreOnlyThoseOfThisStart(t *testing.T) {
	ctx := context.Background()
	_, db, _, _, dir := newTestSessionEnv(t, "")
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	start := func() []InterruptedTurn {
		t.Helper()
		mgr, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dir})
		if err != nil {
			t.Fatal(err)
		}
		defer mgr.Close(ctx)
		turns, err := InterruptedTurns(ctx, db)
		if err != nil {
			t.Fatal(err)
		}
		return turns
	}
	for _, id := range []string{"earlier", "now", "later"} {
		if _, err := db.Sessions().Create(ctx, storage.Session{ID: "s-" + id, Executor: "codex", Status: "running"}); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO turns (id, session_id, turn_number, status, input_json, error_json) VALUES ('t-earlier', 's-earlier', 1, 'failed', '[]', '{"message":"` + InterruptedTurnMessage + `"}')`)
	exec(`INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('t-now', 's-now', 1, 'running', '[]')`)
	if got := start(); len(got) != 1 || got[0] != (InterruptedTurn{"s-now", "t-now"}) {
		t.Fatalf("interrupted = %v, want only the running turn", got)
	}
	exec(`INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('t-later', 's-later', 1, 'waiting_interaction', '[]')`)
	if got := start(); len(got) != 2 {
		t.Fatalf("interrupted = %v, want the unused note kept and the new turn added", got)
	}
	if err := ForgetInterruptedTurns(ctx, db); err != nil {
		t.Fatal(err)
	}
	if got := start(); len(got) != 0 {
		t.Fatalf("interrupted = %v, want none", got)
	}
}

// When a message surely did not reach the agent, its record says so, also after the end of the
// turn that was reserved for it.
func TestUnsentDeliveryStaysUnsentWhenItsTurnEnds(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "s-1", Executor: "codex", Status: "running"}); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES ('t-1', 's-1', 1, 'running', '[]', '{}')`,
		`INSERT INTO tool_deliveries (id, session_id, turn_id, state) VALUES ('d-unsent', 's-1', 't-1', 'pre_dispatch_failed')`,
		`INSERT INTO tool_deliveries (id, session_id, turn_id, state) VALUES ('d-sent', 's-1', 't-1', 'running')`,
	} {
		if _, err := db.Writer().ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	if err := mgr.finishTurnTransaction(ctx, "s-1", "t-1", "failed", "other", "refused"); err != nil {
		t.Fatal(err)
	}
	var states string
	if err := db.Reader().QueryRowContext(ctx, `SELECT group_concat(state, ' ') FROM (SELECT state FROM tool_deliveries ORDER BY id)`).Scan(&states); err != nil {
		t.Fatal(err)
	}
	if states != "failed pre_dispatch_failed" {
		t.Fatalf("states = %q", states)
	}
}

// Stopping an agent ends its turns. Whoever waits for them hears of it, like of any other end.
func TestStoppedAgentAnnouncesTheEndOfItsTurns(t *testing.T) {
	ctx := context.Background()
	mgr, db, b, _, _ := newTestSessionEnv(t, "")
	wsp, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "Main", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsp.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	sent, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:work", Busy: "fail"})
	if err != nil {
		t.Fatal(err)
	}
	ends, unsub := b.Subscribe("session:turn-finished", 8)
	defer unsub()
	if err := mgr.reconcileSessionsOnIntentionalStop(ctx, []string{sess.ID}, "the agent was stopped"); err != nil {
		t.Fatal(err)
	}
	select {
	case ev := <-ends:
		payload, _ := ev.Payload.(map[string]any)
		if payload["turn_id"] != sent.TurnID || payload["status"] != "stopped" || !strings.Contains(payload["error"].(string), "stopped") {
			t.Fatalf("announced %v", payload)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("nobody hears that the turn ended")
	}
}

func TestRecoveredSessionCallsItsHook(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, strings.Join([]string{proxy.CapSessionReplay, proxy.CapSessionFork, proxy.CapSessionForkAtTurn}, ","))
	wsp, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "Main", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "s-1", Executor: "codex", Status: "error", WorkspaceID: &wsp.ID}); err != nil {
		t.Fatal(err)
	}
	ready := make(chan string, 4)
	mgr.SetOnSessionRecovered(func(_ context.Context, id string) { ready <- id })
	if _, err := mgr.RecoverSession(ctx, "s-1"); err != nil {
		t.Fatal(err)
	}
	if len(ready) != 1 || <-ready != "s-1" {
		t.Fatal("the hook was not called once for the session")
	}
}
