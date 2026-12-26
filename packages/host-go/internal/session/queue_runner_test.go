package session

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// Hooks for tests in session_test, which can use the real origin check of the pa package.
var (
	StopQueueRunner = func(m *Manager) { m.queue.mu.Lock(); m.queue.off = true; m.queue.mu.Unlock() }
	EndTestTurn     = func(m *Manager, sessionID, turnID string) error {
		return m.finishTurnTransaction(context.Background(), sessionID, turnID, "completed", "completed", "")
	}
	RestartTestManager = restartTestManager
	WaitUntil          = waitUntil
)

// beforeTurnAccepted lets the stub agent fail before it accepts a turn. It reports whether the
// stub goes on normally.
func beforeTurnAccepted(text string, fail func(code int, message string)) bool {
	switch {
	case strings.HasPrefix(text, "reject:"):
		fail(-32000, "input refused")
		return false
	case strings.HasPrefix(text, "lost:"):
		os.Exit(1)
	case strings.HasPrefix(text, "mute:"):
		return false
	}
	return true
}

type queueEnv struct {
	*Manager
	t      *testing.T
	db     *sqlite.DB
	sess   storage.Session
	mu     sync.Mutex
	delays []time.Duration
}

// newQueueEnv has one session. Retries run at once; their delays are recorded.
func newQueueEnv(t *testing.T) *queueEnv { return newQueueEnvWithLimit(t, 0) }

func newQueueEnvWithLimit(t *testing.T, callLimit time.Duration) *queueEnv {
	t.Helper()
	mgr, db, _, _, _ := newTestSessionEnv(t, "session.replay,session.fork,session.fork.atTurn")
	spawn := mgr.proxySpawner
	mgr.proxySpawner = func(ctx context.Context, s storage.Session, path string) (proxy.SpawnSpec, error) {
		spec, err := spawn(ctx, s, path)
		spec.CallLimit = callLimit
		return spec, err
	}
	ctx := context.Background()
	w, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "queue", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	ag, err := db.Agents().Create(ctx, storage.Agent{Name: "Queue", PluginID: "codex", Executor: "codex", Enabled: true, HomeMode: "default"})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &w.ID, AgentID: &ag.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	e := &queueEnv{Manager: mgr, t: t, db: db, sess: sess}
	mgr.queue.mu.Lock()
	mgr.queue.after = func(d time.Duration, fn func()) *time.Timer {
		e.mu.Lock()
		e.delays = append(e.delays, d)
		e.mu.Unlock()
		return time.AfterFunc(0, fn)
	}
	mgr.queue.mu.Unlock()
	return e
}

func (e *queueEnv) send(text string) DeliveryReceipt {
	e.t.Helper()
	in := SendMessageInput{SessionID: e.sess.ID, Text: text, Busy: "queue"}
	r, err := e.SendMessage(context.Background(), in)
	for range 50 { // like every caller in the Host: get the agent back, then send again
		if !errors.Is(err, ErrProxyNotReady) {
			break
		}
		if _, rErr := e.RecoverSession(context.Background(), e.sess.ID); rErr != nil && !errors.Is(rErr, ErrSessionBusy) && !errors.Is(rErr, ErrConflict) {
			e.t.Fatal(rErr)
		}
		r, err = e.SendMessage(context.Background(), in)
	}
	if err != nil {
		e.t.Fatalf("send %q: %v", text, err)
	}
	return r
}

// turns lists the messages that reached a turn, in order.
func (e *queueEnv) turns() []string {
	e.t.Helper()
	rows, err := e.db.Reader().Query(`SELECT json_extract(input_json, '$[0].text') FROM turns WHERE session_id = ? ORDER BY turn_number`, e.sess.ID)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var text string
		if err := rows.Scan(&text); err != nil {
			e.t.Fatal(err)
		}
		out = append(out, text)
	}
	return out
}

func (e *queueEnv) waiting() []string {
	q, _, err := e.ListQueue(context.Background(), e.sess.ID)
	if err != nil {
		e.t.Fatal(err)
	}
	var out []string
	for _, entry := range q {
		out = append(out, entry.Text)
	}
	return out
}

func (e *queueEnv) wantTurns(want ...string) {
	e.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) && !slices.Equal(e.turns(), want) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := e.turns(); !slices.Equal(got, want) {
		e.t.Fatalf("turns: %q, want %q (waiting: %q)", got, want, e.waiting())
	}
}

func (e *queueEnv) wantWaiting(reason string, want ...string) {
	e.t.Helper()
	waitUntil(e.t, 10*time.Second, func() bool {
		q, _, _ := e.ListQueue(context.Background(), e.sess.ID)
		return slices.Equal(e.waiting(), want) && (len(q) == 0 || strings.Contains(q[0].HoldReason, reason))
	}, fmt.Sprintf("waiting %q with reason %q", want, reason))
}

func (e *queueEnv) agentReports(turnID, method string, data any) {
	ls := e.getLiveSession(e.sess.ID)
	e.handleProxyNotification(&proxy.Notification{
		Client: ls.client, Method: method, Scope: proxy.ScopeTurn, EventID: "end-" + turnID, StreamID: ls.streamID,
		SessionID: e.sess.ID, TurnID: turnID, SourceTurnID: turnID, EmittedAt: time.Now().UTC().Format(time.RFC3339Nano), Data: data,
	})
}

func TestQueueContinuesAfterEveryTurnEnd(t *testing.T) {
	ends := map[string]func(*queueEnv, DeliveryReceipt){
		"completed": func(e *queueEnv, r DeliveryReceipt) {
			e.agentReports(r.TurnID, proxy.NotifyTurnCompleted, proxy.TurnCompletedData{StopReason: "completed"})
		},
		"the agent reports a failure": func(e *queueEnv, r DeliveryReceipt) {
			e.agentReports(r.TurnID, proxy.NotifyTurnFailed, proxy.TurnFailedData{Error: proxy.RuntimeErrorData{DomainCode: proxy.DomainRuntimeError, Message: "quota"}})
		},
		"stopped by the fallback": func(e *queueEnv, r DeliveryReceipt) {
			_ = e.finishTurnTransaction(context.Background(), e.sess.ID, r.TurnID, "stopped", "interrupted", "")
		},
		"the agent process dies": func(e *queueEnv, _ DeliveryReceipt) {
			_ = syscall.Kill(-e.getLiveSession(e.sess.ID).client.PID(), syscall.SIGKILL)
		},
		"protocol fault": func(e *queueEnv, _ DeliveryReceipt) {
			ls := e.getLiveSession(e.sess.ID)
			e.handleSessionFault(proxy.SessionFault{Client: ls.client, SessionID: e.sess.ID, StreamID: ls.streamID, Err: errors.New("gap")})
		},
		"the owner restarts the agent": func(e *queueEnv, _ DeliveryReceipt) {
			if stopped, err := e.StopAgentClientsWithReport(context.Background(), e.getLiveSession(e.sess.ID).agentID); err != nil || len(stopped) != 1 {
				e.t.Fatalf("stopped %v: %v", stopped, err)
			}
		},
		"end stored on a retry": func(e *queueEnv, r DeliveryReceipt) {
			if _, err := e.db.Writer().Exec(`CREATE TRIGGER no_end BEFORE UPDATE ON turns BEGIN SELECT RAISE(ABORT, 'disk'); END`); err != nil {
				e.t.Fatal(err)
			}
			if err := EndTestTurn(e.Manager, e.sess.ID, r.TurnID); err == nil {
				e.t.Fatal("the first attempt should fail")
			}
			if _, err := e.db.Writer().Exec(`DROP TRIGGER no_end`); err != nil {
				e.t.Fatal(err)
			}
		},
	}
	for name, end := range ends {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			e := newQueueEnv(t)
			first := e.send("hold:first")
			e.send("second")
			e.send("third")
			end(e, first)
			e.wantTurns("hold:first", "second", "third")
			e.wantWaiting("")
		})
	}
}

func TestQueueNewMessageDoesNotOvertake(t *testing.T) {
	e := newQueueEnv(t)
	first := e.send("hold:first")
	e.send("second")
	StopQueueRunner(e.Manager)
	if err := EndTestTurn(e.Manager, e.sess.ID, first.TurnID); err != nil {
		t.Fatal(err)
	}
	if r := e.send("third"); r.State != "queued" {
		t.Fatalf("a new message must line up behind the waiting one, got %q", r.State)
	}
	if _, err := e.SendMessage(context.Background(), SendMessageInput{SessionID: e.sess.ID, Text: "now or never", Busy: "fail"}); !errors.Is(err, ErrSessionBusy) {
		t.Fatalf("busy=fail with a waiting message: %v", err)
	}
	e.queue.mu.Lock()
	e.queue.off = false
	e.queue.mu.Unlock()
	if r := e.send("fourth"); r.State != "queued" {
		t.Fatalf("got %q", r.State)
	}
	e.wantTurns("hold:first", "second", "third", "fourth")
}

func TestQueueStopsAfterRepeatedCrashes(t *testing.T) {
	e := newQueueEnv(t)
	first := e.send("hold:first")
	for _, text := range []string{"crash:1", "crash:2", "crash:3", "after"} {
		e.send(text)
	}
	_ = EndTestTurn(e.Manager, e.sess.ID, first.TurnID)
	e.wantWaiting("3 times in a row", "after")
	e.wantTurns("hold:first", "crash:1", "crash:2", "crash:3")
	e.mu.Lock()
	if want := []time.Duration{2 * time.Second, 10 * time.Second}; !slices.Equal(e.delays, want) {
		t.Errorf("delays %v, want %v", e.delays, want)
	}
	e.mu.Unlock()
	// The next message gives the queue a new chance, and the older one goes first.
	e.send("new")
	e.wantTurns("hold:first", "crash:1", "crash:2", "crash:3", "after", "new")
	e.wantWaiting("")
}

func TestQueueStopsWhenTheAgentCannotStart(t *testing.T) {
	e := newQueueEnv(t)
	spawn := e.proxySpawner
	var mu sync.Mutex
	broken, starts := true, 0
	e.proxySpawner = func(ctx context.Context, s storage.Session, path string) (proxy.SpawnSpec, error) {
		mu.Lock()
		defer mu.Unlock()
		starts++
		if broken {
			return proxy.SpawnSpec{}, errors.New("no such program")
		}
		return spawn(ctx, s, path)
	}
	e.send("hold:first")
	e.send("second")
	_ = syscall.Kill(-e.getLiveSession(e.sess.ID).client.PID(), syscall.SIGKILL)
	e.wantWaiting("no such program", "second")
	e.wantTurns("hold:first")
	mu.Lock()
	if starts != 2 { // the crash was the first failure
		t.Errorf("%d starts, want 2", starts)
	}
	broken = false
	mu.Unlock()
	e.send("third")
	e.wantTurns("hold:first", "second", "third")
}

func TestQueueNewsBeforeFailedRunnerReturns(t *testing.T) {
	e := newQueueEnv(t)
	ctx, id := context.Background(), e.sess.ID
	// Attaching the agent starts an initial check of the empty queue.
	waitUntil(t, 5*time.Second, func() bool {
		e.queue.mu.Lock()
		defer e.queue.mu.Unlock()
		return e.queue.lanes[id] == nil
	}, "initial queue check")
	if _, _, _, err := e.AddQueue(ctx, id, "reject:bad", nil, nil, nil, ""); err != nil {
		t.Fatal(err)
	}
	// Step the runner up to the gap between recording its final failure and
	// clearing running. The hold reason is already visible to new senders.
	e.queue.mu.Lock()
	lane := e.queue.laneLocked(id)
	lane.running = true
	e.queue.mu.Unlock()
	for range maxQueueStartFailures {
		e.startNextQueued(ctx, id)
	}
	if e.queue.waitReason(id) == "" {
		t.Fatal("expected a stopped queue")
	}
	if r := e.send("next"); r.State != "queued" {
		t.Fatalf("new message did not line up: %s", r.State)
	}
	if reason := e.queue.waitReason(id); reason != "" {
		t.Fatalf("new message lost its retry: %s", reason)
	}
	e.runQueue(id, lane)
	e.wantTurns("reject:bad", "reject:bad", "reject:bad", "reject:bad", "next")
	e.wantWaiting("didn't take this message", "reject:bad")
}

func TestQueueSetsRejectedMessageAside(t *testing.T) {
	e := newQueueEnv(t)
	first := e.send("hold:first")
	e.send("reject:bad")
	e.send("second")
	_ = EndTestTurn(e.Manager, e.sess.ID, first.TurnID)
	e.wantWaiting("3 times in a row", "reject:bad", "second")
	e.send("third")
	e.wantTurns("hold:first", "reject:bad", "reject:bad", "reject:bad", "reject:bad", "second", "third")
	e.wantWaiting("didn't take this message", "reject:bad")
	// It stays out of the way, and the owner can still send or remove it.
	e.send("fourth")
	e.wantTurns("hold:first", "reject:bad", "reject:bad", "reject:bad", "reject:bad", "second", "third", "fourth")
	e.wantWaiting("didn't take this message", "reject:bad")
	q, _, _ := e.ListQueue(context.Background(), e.sess.ID)
	if _, _, err := e.RemoveQueue(context.Background(), e.sess.ID, q[0].ID, nil); err != nil {
		t.Fatal(err)
	}
	e.wantWaiting("")
}

// A message whose delivery has an unknown result is never sent again, and doesn't block others.
func TestQueueNeverRepeatsAnUnknownDelivery(t *testing.T) {
	e := newQueueEnv(t)
	first := e.send("hold:first")
	e.send("lost:maybe")
	e.send("second")
	_ = EndTestTurn(e.Manager, e.sess.ID, first.TurnID)
	e.wantTurns("hold:first", "lost:maybe", "second")
	e.send("third")
	e.wantTurns("hold:first", "lost:maybe", "second", "third")
	e.wantWaiting("whether the agent got", "lost:maybe")
	e.restart()
	e.ResumeQueues()
	e.send("fourth")
	e.wantTurns("hold:first", "lost:maybe", "second", "third", "fourth")
	e.wantWaiting("")
}

func (e *queueEnv) restart() {
	e.t.Helper()
	_ = e.Manager.Close(context.Background())
	e.Manager = restartTestManager(e.t, e.Manager)
}

// restartTestManager starts a new Manager on the same data, as a Host start does.
func restartTestManager(t *testing.T, old *Manager) *Manager {
	t.Helper()
	mgr, err := NewManager(context.Background(), ManagerOptions{
		DB: old.db, Bus: bus.New(), WSHub: ws.NewHub(ws.HubOptions{}), Supervisor: proxy.NewSupervisor(),
		Catalog: catalog.NewManager(catalog.ManagerOptions{DataDir: old.dataDir}), DataDir: old.dataDir, ProxySpawner: old.proxySpawner,
	})
	if err != nil {
		t.Fatal(err)
	}
	mgr.SetHostServices(newStubHostServiceIssuer("http://example.test/mcp"))
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })
	return mgr
}

func (e *queueEnv) age(text string, by time.Duration) {
	e.t.Helper()
	if _, err := e.db.Writer().Exec(`UPDATE queue_entries SET created_at = datetime('now', ?) WHERE text = ?`, fmt.Sprintf("-%d seconds", int(by.Seconds())), text); err != nil {
		e.t.Fatal(err)
	}
}

func TestHostStartResumesRecentMessagesOnly(t *testing.T) {
	e := newQueueEnv(t)
	e.send("hold:first")
	for _, text := range []string{"days old", "over an hour old", "50 minutes old", "just now"} {
		e.send(text)
	}
	e.age("days old", 7*24*time.Hour)
	e.age("over an hour old", 61*time.Minute)
	e.age("50 minutes old", 50*time.Minute)
	e.restart()
	e.ResumeQueues()
	e.wantTurns("hold:first", "50 minutes old", "just now")
	e.wantWaiting("before the last start", "days old", "over an hour old")

	// A second start changes nothing, and new messages pass.
	e.restart()
	e.ResumeQueues()
	e.send("new")
	e.wantTurns("hold:first", "50 minutes old", "just now", "new")
	e.wantWaiting("before the last start", "days old", "over an hour old")

	// "Send now" sends the first one only.
	waitUntil(t, 5*time.Second, func() bool { return !e.hasActiveTurn(e.sess.ID) }, "turn over")
	if _, _, _, err := e.SendQueueNow(context.Background(), e.sess.ID, nil); err != nil {
		t.Fatal(err)
	}
	e.wantTurns("hold:first", "50 minutes old", "just now", "new", "days old")
	e.wantWaiting("before the last start", "over an hour old")
}

func TestHostStartLeavesPausedAndArchivedAlone(t *testing.T) {
	for name, stmt := range map[string]string{
		"paused bot":       `INSERT INTO pa_bots (id, name, session_id, paused) VALUES ('b', 'B', ?, 1)`,
		"archived session": `UPDATE sessions SET archived = 1 WHERE id = ?`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			e := newQueueEnv(t)
			e.send("hold:first")
			e.send("second")
			e.restart()
			if _, err := e.db.Writer().Exec(stmt, e.sess.ID); err != nil {
				t.Fatal(err)
			}
			e.ResumeQueues()
			_ = e.Manager.Close(context.Background()) // waits for ResumeQueues
			e.wantTurns("hold:first")
			e.wantWaiting("", "second")
		})
	}
}
