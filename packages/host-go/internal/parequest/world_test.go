package parequest

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// fakeIM is a messenger with a database of its own: it survives every crash in these tests. Like
// the real one it compares the whole command when an ID comes twice.
type fakeIM struct {
	mu       sync.Mutex
	posts    []contract.SendMessageCmd
	changed  int // how often a repeated ID came with something else
	byID     map[string]contract.SendMessageCmd
	archived map[string]bool
	fail     func(cmd contract.SendMessageCmd) error // before anything is stored
	point    func(where string)                      // for crashes around a post
}

func newFakeIM() *fakeIM {
	return &fakeIM{byID: map[string]contract.SendMessageCmd{}, archived: map[string]bool{}}
}

func (f *fakeIM) SendMessage(_ context.Context, cmd contract.SendMessageCmd) (contract.Message, error) {
	f.mu.Lock()
	fail, point := f.fail, f.point
	f.mu.Unlock()
	if point != nil {
		point("before post")
		defer point("after post")
	}
	if fail != nil {
		if err := fail(cmd); err != nil {
			return contract.Message{}, err
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	key := cmd.ConversationID + "\x00" + cmd.ClientMsgID
	if old, ok := f.byID[key]; ok {
		if !reflect.DeepEqual(old, cmd) {
			f.changed++
			return contract.Message{}, &contract.Error{Code: contract.Conflict, Message: "operation key reused with different command"}
		}
		return contract.Message{ID: cmd.ClientMsgID}, nil
	}
	if f.archived[cmd.ConversationID] {
		return contract.Message{}, &contract.Error{Code: contract.Conflict, Message: "archived"}
	}
	f.byID[key] = cmd
	f.posts = append(f.posts, cmd)
	return contract.Message{ID: cmd.ClientMsgID}, nil
}

func (f *fakeIM) GetConversation(_ context.Context, id string) (contract.Conversation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return contract.Conversation{ID: id, Archived: f.archived[id]}, nil
}

// said lists the posts: their kind, the thread if there is one, and the text.
func (f *fakeIM) said() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, p := range f.posts {
		kind := "message"
		switch {
		case strings.HasSuffix(p.ClientMsgID, ":ack"):
			kind = "ack"
		case strings.HasPrefix(p.ClientMsgID, answerPrefix):
			kind = "final"
		case strings.Contains(p.ClientMsgID, ":notice:"):
			kind = "notice"
		}
		if p.RootID != "" {
			kind += " in " + p.RootID
		}
		out = append(out, kind+": "+p.Body)
	}
	return out
}

// world is a Host around the store: the real database, a session manager that keeps its records the
// way internal/session does, and an owner who writes.
type world struct {
	*testing.T
	dir   string
	path  string
	db    *sqlite.DB
	im    *fakeIM
	store *Store
	post  *Poster
	clock *time.Time
	texts map[string]string // what System 2 wrote at the end of a turn
	alone func() (bool, error)

	answered func(Request, Turn) bool
	turns    int

	sent    []sentMessage // what the owner wrote, in the messenger
	steps   int           // writes so far, of anybody
	crashAt int           // the step at which Gian dies
}

type sentMessage struct {
	Message
	after int // posts before it
}

const (
	bot  = "b1"
	conv = "c1"
	sess = "s1"
)

// empty is a database with all migrations and two assistants. Making it takes longer than most tests.
var empty = sync.OnceValues(func() (file []byte, err error) {
	dir, err := os.MkdirTemp("", "parequest")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "gian-v2.db")
	db, err := sqlite.Open(context.Background(), sqlite.Options{Path: path, LogWriter: io.Discard})
	if err != nil {
		return nil, err
	}
	for _, query := range []string{
		`INSERT INTO workspaces (id, name, path) VALUES ('w', 'W', '/tmp/w')`,
		`INSERT INTO sessions (id, workspace_id, executor) VALUES ('s1', 'w', 'codex'), ('s2', 'w', 'codex')`,
		`INSERT INTO pa_bots (id, name, session_id) VALUES ('b1', 'Assistant 1', 's1'), ('b2', 'Assistant 2', 's2')`,
	} {
		if _, err := db.Writer().Exec(query); err != nil {
			return nil, err
		}
	}
	if err := db.Close(); err != nil {
		return nil, err
	}
	return os.ReadFile(path)
})

func newWorld(t *testing.T) *world {
	t.Helper()
	at := time.Date(2027, 1, 4, 9, 0, 0, 0, time.UTC)
	w := &world{T: t, dir: t.TempDir(), im: newFakeIM(), clock: &at, texts: map[string]string{}}
	w.path = filepath.Join(w.dir, "gian-v2.db")
	file, err := empty()
	w.must(err)
	w.must(os.WriteFile(w.path, file, 0o600))
	w.open()
	t.Cleanup(func() { _ = w.db.Close() })
	return w
}

// Opening many databases at once takes longer than one after another.
var opening = make(chan struct{}, 4)

func (w *world) open() {
	w.Helper()
	opening <- struct{}{}
	defer func() { <-opening }()
	db, err := sqlite.Open(context.Background(), sqlite.Options{Path: w.path, LogWriter: io.Discard})
	if err != nil {
		w.Fatal(err)
	}
	w.db = db
	w.im.point = func(string) { w.step() }
	w.store = New(db, Options{Now: func() time.Time { return *w.clock }, Notice: func(r Request, detail string) string {
		return strings.TrimSpace(fmt.Sprintf("%s %s", r.Reason, detail))
	}})
	w.store.commit = func(bool) { w.step() }
	w.post = NewPoster(w.store, w.im, PosterOptions{
		Actor: func(_ context.Context, id string) (contract.Actor, error) {
			return contract.Actor{Kind: contract.Bot, ID: "bot_" + id, HostID: "h"}, nil
		},
		Text: func(_ context.Context, turn string) (string, error) { return w.texts[turn], nil },
		Alone: func(context.Context, Request) (bool, error) {
			if w.alone != nil {
				return w.alone()
			}
			return true, nil
		},
		Answered: func(_ context.Context, r Request, turn Turn) (bool, error) {
			return w.answered != nil && w.answered(r, turn), nil
		},
	})
}

func (w *world) exec(query string, args ...any) {
	w.Helper()
	if _, err := w.db.Writer().Exec(query, args...); err != nil {
		w.Fatalf("%s: %v", query, err)
	}
	w.step()
}

type died struct{}

// step is before or after every single write. At the chosen one Gian dies.
func (w *world) step() {
	if w.steps++; w.steps == w.crashAt {
		w.crash()
		panic(died{})
	}
}

// survives runs something and reports whether Gian was still alive after it.
func (w *world) survives(do func()) (alive bool) {
	db := w.db
	defer func() {
		if p := recover(); p != nil {
			if _, ok := p.(died); !ok {
				panic(p)
			}
			_ = db.Close()
		}
	}()
	do()
	return true
}

func (w *world) must(err error) {
	w.Helper()
	if err != nil {
		w.Fatal(err)
	}
}

func (w *world) pass(d time.Duration) { *w.clock = w.clock.Add(d) }

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

// ask stores a message of the owner. System 1 may answer it.
func (w *world) ask(message, root string) Created {
	w.Helper()
	m := Message{BotID: bot, ConversationID: conv, RootID: root, MessageID: message, Owner: true, Front: true, SentAt: *w.clock}
	w.sent = append(w.sent, sentMessage{m, len(w.im.posts)})
	c, err := w.store.Create(w.Context(), m)
	w.must(err)
	return c
}

func (w *world) handOver(id string) Request {
	w.Helper()
	r, send, err := w.store.HandOver(w.Context(), id)
	w.must(err)
	if !send {
		w.Fatalf("not to be sent: %+v", r)
	}
	return r
}

func (w *world) deliver(delivery, state, turn, queue string) {
	w.Helper()
	w.exec(`INSERT INTO tool_deliveries (id, session_id, turn_id, queue_id, state) VALUES (?, ?, ?, ?, ?)`, delivery, sess, orNull(turn), orNull(queue), state)
}

func (w *world) newTurn() string {
	w.Helper()
	w.turns++
	id := fmt.Sprintf("t%d", w.turns)
	w.exec(`INSERT INTO turns (id, session_id, turn_number, status, started_at) VALUES (?, ?, ?, 'running', ?)`, id, sess, w.turns, w.clock.Format(time.RFC3339))
	w.texts[id] = "answer " + id
	return id
}

// start hands a request over, and the agent begins a turn with it.
func (w *world) start(id string) string {
	w.Helper()
	r := w.handOver(id)
	turn := w.newTurn()
	w.deliver(r.DeliveryID, "running", turn, "")
	w.reserved(turn, "", r.DeliveryID)
	return turn
}

func (w *world) reserved(turn, queue, delivery string) Request {
	w.Helper()
	r, ok, err := w.store.TurnReserved(w.Context(), sess, turn, queue, delivery)
	w.must(err)
	if !ok {
		w.Fatal("nobody waits for this turn")
	}
	return r
}

// steer hands a request over into a running turn.
func (w *world) steer(id, turn string) Request {
	w.Helper()
	r := w.handOver(id)
	w.deliver(r.DeliveryID, "steered", turn, "")
	r, err := w.store.Sent(w.Context(), id)
	w.must(err)
	return r
}

// queue hands a request over while the assistant is busy.
func (w *world) queue(id string) (queueID string) {
	w.Helper()
	r := w.handOver(id)
	queueID = "q-" + r.DeliveryID
	w.exec(`INSERT INTO queue_entries (id, session_id, position, text) VALUES (?, 's1', 1, 'x');
		INSERT INTO tool_deliveries (id, session_id, queue_id, state) VALUES (?, 's1', ?, 'queued')`, queueID, r.DeliveryID, queueID)
	return queueID
}

// drain starts a queued message, with a delivery of its own.
func (w *world) drain(queueID string) (turn string) {
	w.Helper()
	turn = w.newTurn()
	try := "try-" + turn
	w.exec(`INSERT INTO queue_entry_claims (queue_id, session_id, delivery_id) VALUES (?, ?, ?)`, queueID, sess, try)
	w.deliver(try, "running", turn, queueID)
	w.reserved(turn, queueID, try)
	w.confirmDrain(queueID, try)
	return turn
}

func (w *world) confirmDrain(queueID, try string) {
	w.Helper()
	w.exec(`UPDATE tool_deliveries SET state = (SELECT state FROM tool_deliveries WHERE id = ?), turn_id = (SELECT turn_id FROM tool_deliveries WHERE id = ?)
		WHERE queue_id = ? AND state = 'queued'; DELETE FROM queue_entries WHERE id = ?`, try, try, queueID, queueID)
}

// finish ends a turn in the records of the session manager only.
func (w *world) finish(turn, status string) {
	w.Helper()
	var failure any
	if status == "failed" {
		failure = `{"message":"the agent broke down"}`
	}
	w.exec(`UPDATE turns SET status = ?, completed_at = ?, error_json = ? WHERE id = ?`, status, w.clock.Format(time.RFC3339), failure, turn)
	w.exec(`UPDATE tool_deliveries SET state = ? WHERE turn_id = ? AND state <> 'pre_dispatch_failed'`, status, turn)
}

func (w *world) settle() time.Time {
	w.Helper()
	again, err := w.post.Settle(w.Context(), bot)
	w.must(err)
	return again
}

func (w *world) end(turn, status string) {
	w.Helper()
	w.finish(turn, status)
	w.settle()
}

func (w *world) say(turn, root, text string) {
	w.Helper()
	w.turns++
	_, err := w.post.Say(w.Context(), bot, turn, contract.SendMessageCmd{ClientMsgID: fmt.Sprintf("m%d", w.turns),
		Actor: contract.Actor{Kind: contract.Bot, ID: "bot_" + bot}, ConversationID: conv, RootID: root, Body: text})
	if err != nil && w.im.fail == nil {
		w.Fatal(err)
	}
}

func (w *world) ack(id string) bool {
	w.Helper()
	ok, err := w.post.Acknowledge(w.Context(), id, "On it")
	w.must(err)
	return ok
}

// deleted takes a message out of the messenger.
func (w *world) deleted(message string) []Request {
	w.Helper()
	rs, _, err := w.store.MessageDeleted(w.Context(), conv, message)
	w.must(err)
	return rs
}

func (w *world) get(id string) Request {
	w.Helper()
	r, err := w.store.Get(w.Context(), id)
	w.must(err)
	return r
}

// is compares state, reason and slot of a request, like "failed turn_failed skipped".
func (w *world) is(id, want string) {
	w.Helper()
	r := w.get(id)
	if got := strings.Join(strings.Fields(fmt.Sprintf("%s %s %s", r.State, r.Reason, r.Ack)), " "); got != want {
		w.Fatalf("request is %q, want %q\n%+v", got, want, r)
	}
}

func (w *world) posted(want ...string) {
	w.Helper()
	if got := w.im.said(); !slices.Equal(got, want) {
		w.Fatalf("posted\n%q\nwant\n%q", got, want)
	}
}

// clean does what the session manager does at a start.
func (w *world) clean() {
	w.Helper()
	w.exec(`UPDATE turns SET status = 'failed', completed_at = ?, error_json = '{"message":"host restarted while turn was running"}' WHERE status IN ('running', 'waiting_interaction')`, w.clock.Format(time.RFC3339))
	w.exec(`UPDATE tool_deliveries SET state = 'failed' WHERE state IN ('running', 'started', 'pending')`)
	w.exec(`UPDATE tool_deliveries SET state = 'ambiguous' WHERE state = 'dispatching'`)
	w.exec(`UPDATE tool_deliveries AS o SET state = a.state, turn_id = a.turn_id FROM queue_entry_claims c JOIN tool_deliveries a ON a.id = c.delivery_id
		WHERE o.state = 'queued' AND o.queue_id = c.queue_id AND a.state NOT IN ('queued', 'pre_dispatch_failed')`)
	w.exec(`DELETE FROM queue_entries WHERE id IN (SELECT c.queue_id FROM queue_entry_claims c JOIN tool_deliveries d ON d.id = c.delivery_id WHERE d.state <> 'pre_dispatch_failed')`)
	w.exec(`DELETE FROM queue_entry_claims`)
	w.exec(`INSERT OR IGNORE INTO queue_entry_holds (queue_id, session_id, reason) SELECT q.id, q.session_id, 'old' FROM queue_entries q
		JOIN tool_deliveries d ON d.queue_id = q.id JOIN pa_requests r ON r.s2_delivery_id = d.id WHERE r.active_since < ?`, fixed(w.clock.Add(-MaxAge)))
}

// crash leaves the files as they are at this moment, open transactions and all, for the next Host.
func (w *world) crash() {
	w.Helper()
	dir, err := os.MkdirTemp(w.dir, "")
	w.must(err)
	path := filepath.Join(dir, "gian-v2.db")
	for _, end := range []string{"", "-wal"} {
		raw, err := os.ReadFile(w.path + end)
		if err != nil && !(end != "" && errors.Is(err, os.ErrNotExist)) {
			w.Fatal(err)
		}
		w.must(os.WriteFile(path+end, raw, 0o600))
	}
	w.path = path
}

// restart opens what the last Host left behind and recovers.
func (w *world) restart() {
	w.Helper()
	w.open()
	w.recover()
}

func (w *world) recover() {
	w.Helper()
	w.clean()
	w.must(w.store.Start(w.Context()))
	w.settle()
}
