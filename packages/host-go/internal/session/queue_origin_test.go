package session_test

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type botEnv struct {
	*session.Manager
	t    *testing.T
	db   *sqlite.DB
	sess storage.Session
}

func newBotEnv(t *testing.T) *botEnv {
	t.Helper()
	ctx := context.Background()
	mgr, db, _, _, _ := session.NewTestSessionEnv(t, "session.replay,session.fork,session.fork.atTurn")
	mgr.SetPAOriginBinder(pa.BindReservedTurnOrigin)
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "bot", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	s, err := mgr.CreateSession(ctx, session.CreateSessionInput{WorkspaceID: &ws.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().Exec(`INSERT INTO pa_bots (id, name, session_id) VALUES ('bot', 'Bot', ?)`, s.ID); err != nil {
		t.Fatal(err)
	}
	return &botEnv{Manager: mgr, t: t, db: db, sess: s}
}

func (e *botEnv) send(ctx context.Context, text string) session.DeliveryReceipt {
	e.t.Helper()
	r, err := e.SendMessage(ctx, session.SendMessageInput{SessionID: e.sess.ID, Text: text, Busy: "queue"})
	if err != nil {
		e.t.Fatal(err)
	}
	return r
}

func (e *botEnv) fromDM(text string) session.DeliveryReceipt {
	return e.send(session.WithPADispatch(context.Background(), session.PADispatch{SessionID: e.sess.ID, Origin: pa.TurnOrigin{Scope: pa.SearchScopeDM}}), text)
}

// oldEntry is a queue entry as builds before 0.8.2 stored it: without an origin.
func (e *botEnv) oldEntry(i int, text, age string) {
	e.t.Helper()
	id := fmt.Sprintf("old-%d", i)
	if _, err := e.db.Writer().Exec(`INSERT INTO queue_entries (id, session_id, position, text, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, datetime('now', ?5), datetime('now', ?5))`, id, e.sess.ID, i, text, age); err != nil {
		e.t.Fatal(err)
	}
	if _, err := e.db.Writer().Exec(`INSERT INTO tool_deliveries (id, session_id, queue_id, state, config_snapshot_json) VALUES (?, ?, ?, 'queued', '{"quiet_completion":true}')`, "delivery-"+id, e.sess.ID, id); err != nil {
		e.t.Fatal(err)
	}
}

func (e *botEnv) column(query string) []string {
	e.t.Helper()
	rows, err := e.db.Reader().Query(query, e.sess.ID)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			e.t.Fatal(err)
		}
		out = append(out, v)
	}
	return out
}

func (e *botEnv) wantTurns(want ...string) {
	e.t.Helper()
	const q = `SELECT json_extract(input_json, '$[0].text') FROM turns WHERE session_id = ? ORDER BY turn_number`
	session.WaitUntil(e.t, 10*time.Second, func() bool { return slices.Equal(e.column(q), want) }, fmt.Sprintf("turns %q", want))
}

// What happened to a busy assistant: entries stored without an origin sat at the front of its
// queue. Each start was refused, and everything behind them waited for good.
func TestOldEntriesDoNotBlockTheQueue(t *testing.T) {
	e := newBotEnv(t)
	first := e.fromDM("hold:turn")
	for i := 1; i <= 30; i++ {
		e.oldEntry(i, fmt.Sprintf("old %d", i), "-3 days")
	}
	e.fromDM("arrived meanwhile")
	if err := session.EndTestTurn(e.Manager, e.sess.ID, first.TurnID); err != nil {
		t.Fatal(err)
	}
	e.wantTurns("hold:turn", "arrived meanwhile")
	var q []session.QueueEntry
	session.WaitUntil(t, 5*time.Second, func() bool {
		q, _, _ = e.ListQueue(context.Background(), e.sess.ID)
		return len(q) == 30
	}, "30 waiting messages")
	if !strings.Contains(q[0].HoldReason, "which conversation") {
		t.Fatalf("no reason: %+v", q[0])
	}
}

func TestFirstStartWithThirtyOldMessages(t *testing.T) {
	e := newBotEnv(t)
	for i := 1; i <= 30; i++ {
		e.oldEntry(i, fmt.Sprintf("old %d", i), fmt.Sprintf("-%d hours", 2+170-5*i))
	}
	_ = e.Close(context.Background())
	e.Manager = session.RestartTestManager(t, e.Manager)
	e.SetPAOriginBinder(pa.BindReservedTurnOrigin)
	e.ResumeQueues()
	if _, err := e.RecoverSession(context.Background(), e.sess.ID); err != nil {
		t.Fatal(err)
	}
	e.fromDM("new")
	e.fromDM("newer")
	e.wantTurns("new", "newer")
	// The turn row precedes the proxy ACK that removes its queue entry.
	session.WaitUntil(t, 5*time.Second, func() bool {
		q, _, err := e.ListQueue(context.Background(), e.sess.ID)
		return err == nil && len(q) == 30
	}, "only the 30 old messages remain")
	states := e.column(`SELECT DISTINCT state FROM tool_deliveries WHERE session_id = ? AND queue_id LIKE 'old-%'`)
	if !slices.Equal(states, []string{"queued"}) {
		t.Fatalf("delivery records of old messages changed: %q", states)
	}
	// The owner can still send the oldest one from the app.
	session.WaitUntil(t, 5*time.Second, func() bool {
		s, _ := e.GetSession(context.Background(), e.sess.ID)
		return s.Status == "done"
	}, "idle")
	if _, _, _, err := e.SendQueueNow(session.WithOwnerComposer(context.Background()), e.sess.ID, nil); err != nil {
		t.Fatal(err)
	}
	e.wantTurns("new", "newer", "old 1")
}

// What the owner writes into an assistant's own chat belongs to the direct conversation.
func TestComposerMessageInBotChatIsNotStuck(t *testing.T) {
	e := newBotEnv(t)
	first := e.fromDM("hold:turn")
	owner := session.WithOwnerComposer(context.Background())
	e.send(owner, "from the composer")
	if _, _, _, err := e.AddQueue(owner, e.sess.ID, "from the queue box", nil, nil, nil, ""); err != nil {
		t.Fatal(err)
	}
	// A message nobody can place would wait for good, so it isn't taken.
	if _, err := e.SendMessage(context.Background(), session.SendMessageInput{SessionID: e.sess.ID, Text: "from somewhere else", Busy: "queue"}); err == nil {
		t.Fatal("took a message without an origin")
	}
	e.fromDM("behind it")
	if err := session.EndTestTurn(e.Manager, e.sess.ID, first.TurnID); err != nil {
		t.Fatal(err)
	}
	e.wantTurns("hold:turn", "from the composer", "from the queue box", "behind it")
	session.WaitUntil(t, 5*time.Second, func() bool {
		return len(e.column(`SELECT text FROM queue_entries WHERE session_id = ?`)) == 0
	}, "nothing waits")
}

// The nightly review runs in a session of its own (pa.SendBotMaintenanceMessage). With the real
// session manager its turn has to start, and the bot's own origin stays that of its conversation.
func TestMaintenanceSessionTurnBindsWithoutTouchingTheBotsOrigin(t *testing.T) {
	e := newBotEnv(t)
	ctx := context.Background()
	review, err := e.CreateSession(ctx, session.CreateSessionInput{WorkspaceID: e.sess.WorkspaceID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	send := func() (session.DeliveryReceipt, error) {
		return e.SendMessage(session.WithPADispatch(ctx, session.PADispatch{SessionID: review.ID, Origin: pa.TurnOrigin{Scope: pa.SearchScopeDM}}),
			session.SendMessageInput{SessionID: review.ID, Text: "Review the notes.", Busy: "queue"})
	}
	if _, err := send(); err == nil {
		t.Fatal("a session that is no bot's took a bot's origin")
	}
	if err := e.db.Settings().SetRaw(ctx, "pa.active_origin.bot", "as it was"); err != nil {
		t.Fatal(err)
	}
	if err := e.db.Settings().SetRaw(ctx, "pa.maintenance_session.bot", review.ID); err != nil {
		t.Fatal(err)
	}
	r, err := send()
	if err != nil {
		t.Fatal(err)
	}
	if r.State != "started" || r.TurnID == "" {
		t.Fatalf("receipt %+v", r)
	}
	if raw, _, err := e.db.Settings().GetRaw(ctx, "pa.active_origin.bot"); err != nil || raw != "as it was" {
		t.Fatalf("the bot's origin is %q, %v", raw, err)
	}
	var cfg string
	if err := e.db.Reader().QueryRowContext(ctx, `SELECT config_json FROM turns WHERE id = ?`, r.TurnID).Scan(&cfg); err != nil {
		t.Fatal(err)
	}
	if origin, ok, err := pa.ExtractTurnOriginFromConfigStrict(cfg); err != nil || !ok || origin.Scope != pa.SearchScopeDM {
		t.Fatalf("the turn's own origin: %+v %v %v", origin, ok, err)
	}
}
