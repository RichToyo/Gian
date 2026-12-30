package imv2

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest/requesttest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// requestRun is a messenger with one assistant on the request store, with a clock that only the
// test moves.
type requestRun struct {
	*testing.T
	rt   *Runtime
	q    *Requests
	db   *sqlite.DB
	conv string

	mu     sync.Mutex
	now    time.Time
	timers map[int]timer
	set    int // timers so far
	calls  []string
	passes int
	agent  func(im.BotWakeRequest) error
	hold   Hold
}

type timer struct {
	at time.Time
	do func()
}

func newRequestRun(t *testing.T) *requestRun {
	r := &requestRun{T: t, db: requesttest.Open(t, "one"), now: time.Now(), timers: map[int]timer{}}
	call := func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
		r.mu.Lock()
		r.calls = append(r.calls, req.Message.Body)
		agent := r.agent
		r.mu.Unlock()
		if agent != nil {
			return im.BotWakeResult{}, agent(req)
		}
		return im.BotWakeResult{}, nil
	}
	works := requesttest.Agent(t, r.db, call)
	rt, err := NewRuntime(t.Context(), Options{DataDir: t.TempDir(), StandaloneHostID: "fixture",
		WakeFunc: func(ctx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			if req.Message.Body == "not started" { // no record, so it surely didn't arrive
				return call(ctx, req)
			}
			return works(ctx, req)
		},
		Requests: &RequestOptions{DB: r.db, Now: r.time, After: r.after,
			Hold: func(context.Context, string) (Hold, error) {
				r.mu.Lock()
				defer r.mu.Unlock()
				r.passes++
				return r.hold, nil
			}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rt.Close(context.Background()) })
	rt.RegisterLocalBot(LocalBot{ID: "one", MemberID: "bot_one", Handle: "one"})
	conv, _, err := rt.OpenLocalDM(t.Context(), "one")
	if err != nil {
		t.Fatal(err)
	}
	r.rt, r.q, r.conv = rt, rt.Requests(), conv.ID
	rt.Start(t.Context())
	r.idle()
	return r
}

func (r *requestRun) time() time.Time {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.now
}

func (r *requestRun) after(d time.Duration, do func()) func() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.set++
	id := r.set
	r.timers[id] = timer{r.now.Add(d), do}
	return func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		_, waits := r.timers[id]
		delete(r.timers, id)
		return waits
	}
}

// idle waits until both lanes have nothing to do. That has to come, or they keep each other busy.
func (r *requestRun) idle() {
	r.Helper()
	before := r.looks()
	for quiet := 0; quiet < 3; quiet++ {
		if r.looks()-before > 50 {
			r.Fatal("the lanes don't come to rest")
		}
		for _, p := range []*passes{r.q.sends, r.q.ends} {
			p.mu.Lock()
			if p.waiting["one"] {
				quiet = -1
			}
			p.mu.Unlock()
			through := make(chan struct{})
			p.lanes.Go("one", func(context.Context) { close(through) })
			<-through
		}
	}
}

// looks counts how often sends looked whether the assistant may work.
func (r *requestRun) looks() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.passes
}

func (r *requestRun) wait(d time.Duration) {
	r.Helper()
	r.mu.Lock()
	r.now = r.now.Add(d)
	var due []func()
	for id, t := range r.timers {
		if !t.at.After(r.now) {
			due = append(due, t.do)
			delete(r.timers, id)
		}
	}
	r.mu.Unlock()
	for _, do := range due {
		do()
	}
	r.idle()
}

func (r *requestRun) send(body string) contract.Message {
	r.Helper()
	msg, err := r.rt.LocalClient().SendMessage(r.Context(), contract.SendMessageCmd{ClientMsgID: body, Actor: r.rt.LocalOwner(), ConversationID: r.conv, Body: body})
	if err != nil {
		r.Fatal(err)
	}
	for until := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		if _, err := r.q.store.Find(r.Context(), "one", msg.ConversationID, msg.ID); err == nil {
			break
		} else if time.Now().After(until) {
			r.Fatal(err)
		}
	}
	r.q.Look("one") // the messenger does it as well, a moment later
	r.idle()
	return msg
}

func (r *requestRun) expect(m contract.Message, state parequest.State, attempts, calls int) {
	r.Helper()
	req, err := r.q.store.Find(r.Context(), "one", m.ConversationID, m.ID)
	if err != nil {
		r.Fatal(err)
	}
	got := 0
	r.mu.Lock()
	for _, body := range r.calls {
		if body == m.Body {
			got++
		}
	}
	r.mu.Unlock()
	if req.State != state || req.Attempts != attempts || got != calls {
		r.Fatalf("%s: %s %s, %d attempts, %d calls; want %s, %d attempts, %d calls", m.Body, req.State, req.Reason, req.Attempts, got, state, attempts, calls)
	}
}

func (r *requestRun) sql(query string, args ...any) {
	r.Helper()
	if _, err := r.db.Writer().Exec(query, args...); err != nil {
		r.Fatal(err)
	}
}

func (r *requestRun) agentDoes(do func(im.BotWakeRequest) error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.agent = do
}

// The database can't be written right after the agent took a message, or didn't start. Nobody else
// knows about that, so it is recorded as soon as the database works. The agent isn't called again
// for it, and gets nothing else before.
func TestResultOfAHandOverIsRecordedLater(t *testing.T) {
	r := newRequestRun(t)
	full := func(err error) func(im.BotWakeRequest) error {
		return func(im.BotWakeRequest) error {
			r.sql(`CREATE TRIGGER IF NOT EXISTS disk_full BEFORE UPDATE ON pa_requests WHEN OLD.state = 'main_queued' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
			return err
		}
	}
	works := func() { r.sql(`DROP TRIGGER disk_full`) }

	r.agentDoes(full(nil))
	first, second := r.send("taken"), r.send("next")
	r.expect(first, parequest.Queued, 0, 1)
	r.wait(lookAgain)
	r.expect(first, parequest.Queued, 0, 1)
	r.expect(second, parequest.Received, 0, 0)
	works()
	r.agentDoes(nil)
	r.wait(lookAgain)
	r.expect(first, parequest.Done, 0, 1)
	r.expect(second, parequest.Done, 0, 1)

	r.agentDoes(full(errors.New("no program")))
	lost := r.send("not started")
	r.expect(lost, parequest.Queued, 0, 1)
	works()
	r.agentDoes(nil)
	r.wait(lookAgain)
	r.expect(lost, parequest.Queued, 1, 1) // it is tried again in time
}

// A message that the session has already can't be held, and still waits for a pass. As long as the
// assistant is paused, the lanes have nothing to do for it.
func TestNothingRunsWhileAnAssistantIsPaused(t *testing.T) {
	r := newRequestRun(t)
	r.agentDoes(func(im.BotWakeRequest) error { return errors.New("no program") })
	m := r.send("not started")
	r.expect(m, parequest.Queued, 1, 1)
	r.sql(`INSERT INTO tool_deliveries (id, session_id, state) SELECT s2_delivery_id, 'session-one', 'dispatching' FROM pa_requests`)
	r.mu.Lock()
	r.hold = Hold{Reason: parequest.Paused}
	r.mu.Unlock()
	r.q.Look("one")
	r.idle()
	r.expect(m, parequest.Queued, 1, 1)
}

// Messages that are sent together keep their order, and so do their files.
func TestFilesOfMessagesThatAreSentTogether(t *testing.T) {
	r := newRequestRun(t)
	with := func(id string, names ...string) wakeup {
		return wakeup{msg: contract.Message{ID: id, Sender: r.rt.LocalOwner(), Body: id}, attachments: func() (items []map[string]any, notes []string) {
			for _, name := range names {
				items = append(items, map[string]any{"name": name})
			}
			return items, nil
		}}
	}
	req := r.q.message(t.Context(), parequest.Request{BotID: "one", Epoch: 1}, []wakeup{with("m-1", "a", "b"), with("m-2"), with("m-3", "c")})
	if got := fmt.Sprint(req.Items); got != "[map[name:a] map[name:b] map[name:c]]" {
		t.Fatal(got)
	}
}

// The owner sees at once that a message is taken care of, before anything waits for the agent.
func TestMarkComesBeforeTheAgentIsCalled(t *testing.T) {
	r := newRequestRun(t)
	marks := make(chan string, 1)
	r.agentDoes(func(req im.BotWakeRequest) error {
		marks <- r.mark(req.Message.ID)
		return nil
	})
	m := r.send("hello")
	if got := <-marks; got != "picked_up" {
		t.Fatalf("mark during the call: %q", got)
	}
	r.expect(m, parequest.Done, 0, 1)
	if got := r.mark(m.ID); got != "done" {
		t.Fatalf("mark after the turn: %q", got)
	}
}

func (r *requestRun) mark(messageID string) string {
	for _, receipt := range r.rt.ListReceipts(r.conv) {
		if receipt.MessageID == messageID && receipt.Phase != nil {
			return string(*receipt.Phase)
		}
	}
	return ""
}

// A message that surely didn't reach the agent is tried again after 5 seconds, 30 seconds, 2 and 10
// minutes. Only then it has failed. It stays picked up until then.
func TestStepsOfTheRetry(t *testing.T) {
	r := newRequestRun(t)
	r.agentDoes(func(im.BotWakeRequest) error { return errors.New("no program") })
	m := r.send("not started")
	r.expect(m, parequest.Queued, 1, 1)
	for i, step := range parequest.SendRetries {
		r.wait(step - time.Second)
		r.expect(m, parequest.Queued, i+1, i+1)
		if got := r.mark(m.ID); got != "picked_up" {
			t.Fatalf("mark %q", got)
		}
		if i < len(parequest.SendRetries)-1 {
			r.wait(time.Second)
			r.expect(m, parequest.Queued, i+2, i+2)
		}
	}
	r.wait(time.Second)
	r.expect(m, parequest.Failed, 0, len(parequest.SendRetries)+1)
	if got := r.mark(m.ID); got != "failed" {
		t.Fatalf("mark %q", got)
	}
}

// Nobody has to say that an assistant may work again: when the time has come, it is looked at.
func TestHeldForAWhile(t *testing.T) {
	r := newRequestRun(t)
	r.hold = Hold{Reason: parequest.Quota, Until: r.now.Add(lookAround / 3)}
	m := r.send("hello")
	r.expect(m, parequest.Held, 0, 0)
	r.mu.Lock()
	r.hold = Hold{}
	r.mu.Unlock()
	r.wait(lookAround / 3)
	r.expect(m, parequest.Done, 0, 1)
}

// A turn may end without anybody noticing, because the bus is full or already closed. When Gian closes
// it is looked at once more.
func TestClosingPostsWhatIsLeft(t *testing.T) {
	r := newRequestRun(t)
	r.sql(`CREATE TRIGGER still_working AFTER UPDATE OF status ON turns WHEN NEW.status = 'completed' BEGIN
		UPDATE turns SET status = 'running', completed_at = NULL WHERE id = NEW.id; END`)
	r.sql(`CREATE TRIGGER confirmed AFTER UPDATE OF state ON tool_deliveries WHEN NEW.state = 'completed' BEGIN
		UPDATE tool_deliveries SET state = 'running' WHERE id = NEW.id; END`)
	m := r.send("hello")
	r.expect(m, parequest.Running, 0, 1)
	r.sql(`DROP TRIGGER still_working`)
	r.sql(`DROP TRIGGER confirmed`)
	r.sql(`UPDATE turns SET status = 'completed', completed_at = strftime('%Y-%m-%dT%H:%M:%SZ')`)
	r.sql(`UPDATE tool_deliveries SET state = 'completed'`)
	if err := r.rt.Close(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.expect(m, parequest.Done, 0, 1)
}

// The agent gets the text that a message has when it is handed over, whether it was held or waited
// behind another one.
func TestEditedMessage(t *testing.T) {
	r := newRequestRun(t)
	edit := func(m contract.Message, body string) contract.Message {
		t.Helper()
		if err := r.rt.LocalClient().EditMessage(t.Context(), contract.EditMessageCmd{OpID: body, Actor: r.rt.LocalOwner(), ConversationID: r.conv, MessageID: m.ID, Body: body}); err != nil {
			t.Fatal(err)
		}
		r.send("after: " + body) // events come in order, so the edit is through by then
		m.Body = body
		return m
	}
	r.hold.Reason = parequest.Paused
	held := r.send("held")
	r.expect(held, parequest.Held, 0, 0)
	now := edit(held, "held, new")
	r.mu.Lock()
	r.hold.Reason = ""
	r.mu.Unlock()
	r.q.Look("one")
	r.idle()
	r.expect(held, parequest.Done, 0, 0)
	r.expect(now, parequest.Done, 0, 1)

	r.agentDoes(func(im.BotWakeRequest) error {
		r.sql(`CREATE TRIGGER disk_full BEFORE UPDATE ON pa_requests WHEN OLD.state = 'main_queued' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
		return nil
	})
	r.send("first") // nothing is handed over until its result is recorded
	behind := r.send("behind")
	r.expect(behind, parequest.Received, 0, 0)
	now = edit(behind, "behind, new")
	r.sql(`DROP TRIGGER disk_full`)
	r.agentDoes(nil)
	r.wait(lookAgain)
	r.expect(behind, parequest.Done, 0, 0)
	r.expect(now, parequest.Done, 0, 1)
}
