package pa_test

import (
	"context"
	"database/sql"
	"errors"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// deliveryEnv is an engine with a clock, retry timers and an agent connection the test controls.
type deliveryEnv struct {
	*testing.T
	eng    *pa.Engine
	db     *sqlite.DB
	dir    string
	drv    *flakyDriver
	clock  *testClock
	timers *testTimers
	jobs   map[string]string // the work item that a bot's new Workers belong to
}

func newDeliveryEnv(t *testing.T) *deliveryEnv {
	t.Helper()
	_, db, _, dir := setupPATestEnv(t)
	env := &deliveryEnv{T: t, db: db, dir: dir, clock: &testClock{now: time.Now().UTC()}, jobs: map[string]string{}}
	env.drv = &flakyDriver{SQLiteSessionDriver: pa.NewSQLiteSessionDriver(db), db: db, fail: map[string]string{}}
	env.restart()
	return env
}

// restart replaces the engine, as a new Host on the same database would. Nothing the old
// engine knew in memory survives.
func (env *deliveryEnv) restart() {
	env.Helper()
	env.timers = &testTimers{}
	eng, err := pa.NewEngine(pa.EngineOptions{
		DB: env.db, DataDir: env.dir, Sessions: env.drv, Clock: env.clock.Now, AfterFunc: env.timers.AfterFunc, RequestWait: time.Minute,
	})
	if err != nil {
		env.Fatal(err)
	}
	env.eng = eng
}

// recover does what a Host start does, and returns once everything due was tried.
func (env *deliveryEnv) recover() pa.StartRecovery {
	env.Helper()
	found, err := env.eng.RecoverAfterStart(context.Background())
	if err != nil {
		env.Fatal(err)
	}
	env.run()
	env.settled()
	return found
}

// run starts the background delivery until the test ends.
func (env *deliveryEnv) run() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	eng := env.eng
	go func() {
		defer close(done)
		eng.RunEventDelivery(ctx)
	}()
	env.Cleanup(func() { cancel(); <-done })
	env.eventually("the delivery to start", func() bool { return pa.EventDeliveryRunning(eng) })
}

// settled waits until no delivery is due or under way.
func (env *deliveryEnv) settled() {
	env.Helper()
	env.eventually("the delivery to settle", func() bool { return pa.EventDeliveryIdle(env.eng) })
}

func (env *deliveryEnv) eventually(what string, ok func() bool) {
	env.Helper()
	for deadline := time.Now().Add(20 * time.Second); !ok(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			env.Fatalf("gave up waiting for %s", what)
		}
	}
}

func (env *deliveryEnv) bot(name string) pa.Bot {
	env.Helper()
	bot, err := env.eng.CreateBot(context.Background(), pa.CreateBotRequest{Name: name, AgentID: "agent-claude"})
	if err != nil {
		env.Fatal(err)
	}
	return bot
}

func (env *deliveryEnv) job(bot pa.Bot, title string) pa.Job {
	env.Helper()
	job, err := env.eng.OpenWork(context.Background(), bot.ID, title, "goal")
	if err != nil {
		env.Fatal(err)
	}
	env.finishTurn(bot.SessionID, "completed", "")
	env.drv.forget()
	env.jobs[bot.ID] = job.ID
	return job
}

func (env *deliveryEnv) delegate(bot pa.Bot, title string) (pa.DelegateResult, error) {
	return env.eng.Delegate(context.Background(), bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"}, JobID: env.jobs[bot.ID], Title: title, Spec: "Do " + title, Reason: "test",
	})
}

func (env *deliveryEnv) worker(bot pa.Bot, title string) pa.DelegateResult {
	env.Helper()
	worker, err := env.delegate(bot, title)
	if err != nil {
		env.Fatal(err)
	}
	return worker
}

func (env *deliveryEnv) followup(bot pa.Bot, workerSession, text, busy string) (pa.DeliveryResult, error) {
	env.Helper()
	target, err := env.db.Sessions().Get(context.Background(), workerSession)
	if err != nil {
		env.Fatal(err)
	}
	return env.eng.SendWorkerFollowup(context.Background(), bot.SessionID, target, pa.SendMessageRequest{Text: text, Busy: busy})
}

// finishTurn ends the running turn of a session the way session.Manager does, without starting
// the next queued message.
func (env *deliveryEnv) finishTurn(sessionID, status, errMsg string) string {
	env.Helper()
	turnID := env.str(`SELECT id FROM turns WHERE session_id = ? AND status = 'running'`, sessionID)
	if turnID == "" {
		return ""
	}
	var errJSON any
	if errMsg != "" {
		errJSON = `{"message":"` + errMsg + `"}`
	}
	now := env.clock.Now().Format(time.RFC3339)
	env.exec(`UPDATE turns SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`, status, errJSON, now, turnID)
	env.exec(`UPDATE tool_deliveries SET state = ? WHERE turn_id = ? AND state <> 'pre_dispatch_failed'`, status, turnID)
	env.exec(`UPDATE sessions SET status = 'done' WHERE id = ?`, sessionID)
	return turnID
}

// workerDone lets a Worker's turn end with a text and settles it.
func (env *deliveryEnv) workerDone(sessionID, status, text string) string {
	env.Helper()
	env.says(sessionID, text)
	turnID := env.finishTurn(sessionID, status, "")
	if err := env.eng.SettleWorkerTurns(context.Background(), sessionID, turnID); err != nil {
		env.Fatal(err)
	}
	return turnID
}

func (env *deliveryEnv) says(sessionID, text string) {
	env.Helper()
	env.exec(`
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at)
		SELECT ?1, session_id, id, ?1, 'message', json_object('role', 'assistant', 'text', ?2), ?3
		FROM turns WHERE session_id = ?4 AND status = 'running'
	`, uuid.NewString(), text, env.clock.Now().Format(time.RFC3339), sessionID)
}

func (env *deliveryEnv) exec(query string, args ...any) {
	env.Helper()
	if _, err := env.db.Writer().ExecContext(context.Background(), query, args...); err != nil {
		env.Fatalf("%s: %v", query, err)
	}
}

func (env *deliveryEnv) str(query string, args ...any) string {
	env.Helper()
	var out sql.NullString
	if err := env.db.Reader().QueryRowContext(context.Background(), query, args...).Scan(&out); err != nil && !errors.Is(err, sql.ErrNoRows) {
		env.Fatalf("%s: %v", query, err)
	}
	return out.String
}

func (env *deliveryEnv) statuses(workerSession string) string {
	env.Helper()
	return env.str(`SELECT COALESCE(group_concat(status, ' '), '') FROM (SELECT status FROM pa_assignments WHERE session_id = ? ORDER BY rowid)`, workerSession)
}

func (env *deliveryEnv) reportState(workerSession string) string {
	env.Helper()
	return env.str(`
		SELECT json_extract(payload_json, '$.delivery_state') FROM pa_events
		WHERE json_extract(payload_json, '$.session_id') = ? AND kind IN ('worker.completed', 'worker.failed', 'worker.stopped')
		ORDER BY rowid DESC LIMIT 1
	`, workerSession)
}

// Ways a send can fail.
const (
	works       = "works"
	refused     = "refused"     // nothing was recorded, the agent could not start
	unconfirmed = "unconfirmed" // the turn was reserved, the agent never answered
	diesBefore  = "dies before" // the Host stops right before the message goes out
	diesAfter   = "dies after"  // the Host stops right after the message went out
)

type sentMessage struct{ sessionID, text, deliveryID, kind, state string }

type flakyDriver struct {
	*pa.SQLiteSessionDriver
	db *sqlite.DB

	mu       sync.Mutex
	fail     map[string]string // by session ID, or "*"
	attempts int
	sent     []sentMessage
	onSend   func(pa.SendMessageRequest) // before the send
	onSent   func(pa.SendMessageRequest) // after it, before the sender knows
}

func (d *flakyDriver) SendMessage(ctx context.Context, req pa.SendMessageRequest) (pa.DeliveryResult, error) {
	d.mu.Lock()
	d.attempts++
	mode, onSend, onSent := d.fail["*"], d.onSend, d.onSent
	if m := d.fail[req.SessionID]; m != "" {
		mode = m
	}
	d.mu.Unlock()
	if onSend != nil {
		onSend(req)
	}
	switch mode {
	case refused:
		return pa.DeliveryResult{}, errors.New("the agent could not start")
	case diesBefore:
		runtime.Goexit()
	case unconfirmed:
		turnID := uuid.NewString()
		if _, err := d.db.Writer().ExecContext(ctx, `
			INSERT INTO turns (id, session_id, turn_number, status, input_json, error_json, completed_at)
			VALUES (?1, ?2, 1 + (SELECT COUNT(*) FROM turns WHERE session_id = ?2), 'failed', '[]', '{"message":"no answer"}', datetime('now'))
		`, turnID, req.SessionID); err != nil {
			return pa.DeliveryResult{}, err
		}
		if _, err := d.db.Writer().ExecContext(ctx, `
			INSERT INTO tool_deliveries (id, session_id, turn_id, turn_number, state) VALUES (?, ?, ?, 1, 'failed')
		`, req.DeliveryID, req.SessionID, turnID); err != nil {
			return pa.DeliveryResult{}, err
		}
		return pa.DeliveryResult{}, errors.New("the agent did not answer in time")
	}
	res, err := d.SQLiteSessionDriver.SendMessage(ctx, req)
	if err != nil {
		return res, err
	}
	d.mu.Lock()
	d.sent = append(d.sent, sentMessage{req.SessionID, req.Text, req.DeliveryID, req.InternalEventKind, res.State})
	d.mu.Unlock()
	if onSent != nil {
		onSent(req)
	}
	if mode == diesAfter {
		runtime.Goexit()
	}
	return res, nil
}

func (d *flakyDriver) set(sessionID, mode string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.fail[sessionID] = mode
}

func (d *flakyDriver) forget() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.sent, d.attempts = nil, 0
}

func (d *flakyDriver) tries() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.attempts
}

func (d *flakyDriver) to(sessionID string) []sentMessage {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out []sentMessage
	for _, m := range d.sent {
		if m.sessionID == sessionID {
			out = append(out, m)
		}
	}
	return out
}

type testClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *testClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// testTimers keeps the retry timers until the test fires them.
type testTimers struct {
	mu      sync.Mutex
	delays  []time.Duration
	pending func()
}

func (tt *testTimers) AfterFunc(d time.Duration, fn func()) func() bool {
	tt.mu.Lock()
	defer tt.mu.Unlock()
	tt.delays = append(tt.delays, d)
	tt.pending = fn
	return func() bool {
		tt.mu.Lock()
		defer tt.mu.Unlock()
		active := tt.pending != nil
		tt.pending = nil
		return active
	}
}

// fire runs the pending timer and reports whether there was one.
func (tt *testTimers) fire() bool {
	tt.mu.Lock()
	fn := tt.pending
	tt.pending = nil
	tt.mu.Unlock()
	if fn != nil {
		fn()
	}
	return fn != nil
}

func (tt *testTimers) asked() []time.Duration {
	tt.mu.Lock()
	defer tt.mu.Unlock()
	return append([]time.Duration(nil), tt.delays...)
}

// hostDies runs fn like a Host that stops somewhere inside it: the goroutine ends there, and
// nothing after that point happens.
func hostDies(fn func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	<-done
}
