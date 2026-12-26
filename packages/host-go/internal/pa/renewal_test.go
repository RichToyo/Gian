package pa_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

// Stop at the dispatch boundary, after the real manager's idle check.
type renewalDriver struct {
	*pa.SQLiteSessionDriver
	manager      *session.Manager
	beforeCommit func()
}

func (d *renewalDriver) RenewIdleBotSession(ctx context.Context, c session.PARenewal) error {
	if d.beforeCommit != nil {
		d.beforeCommit()
	}
	return d.manager.RenewIdleBotSession(ctx, c)
}

func (d *renewalDriver) SendMessage(_ context.Context, req pa.SendMessageRequest) (pa.DeliveryResult, error) {
	return pa.DeliveryResult{SessionID: req.SessionID, State: "started"}, nil
}

func TestNativeRenewalPolicy(t *testing.T) {
	ctx := t.Context()
	_, db, _, dir := setupPATestEnv(t)
	m, err := session.NewManager(ctx, session.ManagerOptions{DB: db})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close(context.Background())
	driver := &renewalDriver{SQLiteSessionDriver: pa.NewSQLiteSessionDriver(db), manager: m}
	midnight := time.Date(2026, 12, 26, 0, 0, 0, 0, time.FixedZone("owner", 8*3600))
	now := midnight.Add(-time.Minute)
	e, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir, Sessions: driver, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.RecoverAfterStart(ctx); err != nil {
		t.Fatal(err)
	}
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "Archivist", Instructions: "Check sources.", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	id := bot.SessionID
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Writer().ExecContext(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("UPDATE sessions SET status='done',native_session_id='old' WHERE id=?", id)
	if _, err = e.NativeContext(ctx, id, "old"); err != nil {
		t.Fatal(err)
	}
	assertDelivery := func(reason string) {
		t.Helper()
		if _, err := e.Sessions().SendMessage(ctx, pa.SendMessageRequest{Text: "Hello", SessionID: id, DeliveryID: "delivery", Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM}}); err != nil {
			t.Fatal(err)
		}
		var native, marker string
		if err := db.Reader().QueryRowContext(ctx, `SELECT COALESCE(native_session_id,''), COALESCE((
			 SELECT json_extract(data,'$.reason') FROM events WHERE session_id=?1 AND type='activity.notice' ORDER BY sequence DESC LIMIT 1),'')
			 FROM sessions WHERE id=?1`, id).Scan(&native, &marker); err != nil {
			t.Fatal(err)
		}
		if marker != reason || (native == "") != (reason != "") {
			t.Fatalf("native=%q reason=%q, want renewal %q", native, marker, reason)
		}
	}
	now = midnight
	assertDelivery("") // A native ID alone is not a completed turn.
	for i := 1; i <= 7; i++ {
		turn := fmt.Sprintf("turn-%d", i)
		exec("INSERT INTO turns(id,session_id,turn_number,status) VALUES(?,?,?,'completed')", turn, id, i)
		exec(`INSERT INTO events(id,session_id,turn_id,call_id,type,data) VALUES(?,?,?,?,'user_message',json_object('text',?))`, turn, id, turn, turn, turn)
	}
	for _, block := range []struct{ insert, remove string }{
		{"UPDATE sessions SET status='running' WHERE id=?", "UPDATE sessions SET status='done' WHERE id=?"},
		{"UPDATE turns SET status='running' WHERE session_id=? AND turn_number=7", "UPDATE turns SET status='completed' WHERE session_id=?"},
		{"UPDATE turns SET status='waiting_interaction' WHERE session_id=? AND turn_number=7", "UPDATE turns SET status='completed' WHERE session_id=?"},
		{"INSERT INTO queue_entries(id,session_id,position,text) VALUES('queued',?,1,'waiting')", "DELETE FROM queue_entries WHERE session_id=?"},
		{"INSERT INTO proxy_interactions(id,session_id,category) VALUES('ask',?,'approval')", "DELETE FROM proxy_interactions WHERE session_id=?"},
		{"INSERT INTO proxy_interactions(id,session_id,category,status) VALUES('ask',?,'question','resolving')", "DELETE FROM proxy_interactions WHERE session_id=?"},
		{"INSERT INTO pa_asks(id,bot_id,question) SELECT 'q',id,'decision?' FROM pa_bots WHERE session_id=?", "DELETE FROM pa_asks WHERE bot_id IN (SELECT id FROM pa_bots WHERE session_id=?)"},
		{"INSERT INTO schedule_confirmations(id,control_session_id,payload_json,expires_at) VALUES('check',?,'{}','2030-01-01')", "DELETE FROM schedule_confirmations WHERE control_session_id=?"},
		{"INSERT INTO tool_deliveries(id,session_id,state) VALUES('delivery',?,'completed')", "DELETE FROM tool_deliveries WHERE session_id=?"},
	} {
		// Simulate a competing writer after the policy read, before the SQL CAS.
		driver.beforeCommit = func() { exec(block.insert, id) }
		assertDelivery("")
		exec(block.remove, id)
	}
	driver.beforeCommit = nil
	exec("INSERT INTO sessions(id,executor) VALUES('worker','fake')")
	exec("INSERT INTO pa_assignments(id,bot_id,session_id,title) VALUES('assignment',?,'worker','Verify')", bot.ID)
	exec("INSERT INTO proxy_interactions(id,session_id,category) VALUES('approval','worker','approval')")
	assertDelivery("")
	exec("DELETE FROM proxy_interactions WHERE id='approval'")
	exec(`CREATE TRIGGER fail_marker BEFORE INSERT ON events WHEN NEW.type='activity.notice'
		  BEGIN SELECT RAISE(ABORT,'marker failed'); END`)
	if _, err := e.Sessions().SendMessage(ctx, pa.SendMessageRequest{SessionID: id, Text: "Hello", Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM}}); err == nil {
		t.Fatal("expected marker failure to abort renewal")
	}
	exec("DROP TRIGGER fail_marker")
	// The failed transaction must have kept both the native ID and its receipt.
	assertDelivery("daily")
	exec("UPDATE sessions SET native_session_id='new' WHERE id=?", id)
	exec("INSERT INTO turns(id,session_id,turn_number,status) VALUES('next',?,8,'running')", id)
	if _, err := pa.WriteMemory(dir, bot.ID, "MEMORY.md", "Remember violet."); err != nil {
		t.Fatal(err)
	}
	if err := pa.AppendJournal(dir, bot.ID, "Yesterday's note", midnight.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := pa.AppendJournal(dir, bot.ID, "Today's note", now); err != nil {
		t.Fatal(err)
	}
	fresh, err := e.NativeContext(ctx, id, "new")
	if err != nil || !fresh.FirstTurn || strings.Contains(fresh.Primer, "turn-1") {
		t.Fatalf("fresh seed: %v, first=%v", err, fresh.FirstTurn)
	}
	for _, part := range []string{"Remember violet.", "Yesterday's note", "Today's note", "turn-2", "turn-3", "turn-4", "turn-5", "turn-6", "turn-7"} {
		if !strings.Contains(fresh.Primer, part) {
			t.Errorf("missing %q", part)
		}
	}
	again, err := e.NativeContext(ctx, id, "new")
	if err != nil || again.FirstTurn || again.Primer != "" {
		t.Fatal("repeated the full primer")
	}
	exec("UPDATE turns SET status='failed',stop_reason='other' WHERE id='next'")
	exec("INSERT INTO tool_deliveries(id,session_id,turn_id,state) VALUES('refused',?,'next','pre_dispatch_failed')", id)
	exec("INSERT INTO turns(id,session_id,turn_number,status) VALUES('retry',?,9,'running')", id)
	retry, err := e.NativeContext(ctx, id, "new")
	if err != nil || !retry.FirstTurn || !strings.Contains(retry.Primer, "Remember violet.") {
		t.Fatal("lost the primer after a failed first send")
	}
	exec("UPDATE turns SET status='failed',stop_reason='other' WHERE id='retry'")
	exec("INSERT INTO events(id,session_id,turn_id,call_id,type,data) VALUES('started',?,'retry','retry','state.turn-started','{}')", id)
	accepted, err := e.NativeContext(ctx, id, "new")
	if err != nil || accepted.FirstTurn || accepted.Primer != "" {
		t.Fatal("replayed the primer of an accepted turn after interruption")
	}
}

func TestNativeRenewalThresholds(t *testing.T) {
	ctx := t.Context()
	_, db, _, dir := setupPATestEnv(t)
	m, err := session.NewManager(ctx, session.ManagerOptions{DB: db})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close(context.Background())
	d := &renewalDriver{SQLiteSessionDriver: pa.NewSQLiteSessionDriver(db), manager: m}
	e, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir, Sessions: d, Clock: func() time.Time { return time.Unix(100, 0) }})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.RecoverAfterStart(ctx); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		used, window int
		want         bool
	}{
		{599, 1000, false}, {600, 1000, true}, {600, 1001, false}, {601, 1001, true},
		{149999, 0, false}, {150000, 0, true}, {150000, 500000, false},
	} {
		bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: fmt.Sprintf("Usage %d/%d", tc.used, tc.window), AgentID: "agent-claude", WorkspaceID: "ws-1"})
		if err != nil {
			t.Fatal(err)
		}
		id := bot.SessionID
		if _, err := e.NativeContext(ctx, id, "current"); err != nil {
			t.Fatal(err)
		}
		usage := proxy.UsageContextInfo{Used: int64(tc.used)}
		if tc.window != 0 {
			window := int64(tc.window)
			usage.Window = &window
		}
		data, err := json.Marshal(proxy.UsageUpdatedData{Context: &usage})
		if err != nil {
			t.Fatal(err)
		}
		for _, q := range []string{
			"UPDATE sessions SET status='done',native_session_id='current' WHERE id=?1",
			"INSERT INTO turns(id,session_id,turn_number,status) VALUES(?1,?1,1,'completed')",
		} {
			if _, err := db.Writer().ExecContext(ctx, q, id); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := db.Writer().ExecContext(ctx, `INSERT INTO events(id,session_id,turn_id,call_id,type,data)
			VALUES(?1,?1,?1,?1,'usage.updated',?2)`, id, string(data)); err != nil {
			t.Fatal(err)
		}
		if _, err := e.Sessions().SendMessage(ctx, pa.SendMessageRequest{SessionID: id, Text: "New message", Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM}}); err != nil {
			t.Fatal(err)
		}
		s, err := db.Sessions().Get(ctx, id)
		if err != nil || (s.NativeSessionID == nil) != tc.want {
			t.Errorf("usage %d/%d: renewed=%v err=%v", tc.used, tc.window, s.NativeSessionID == nil, err)
		}
	}
}
