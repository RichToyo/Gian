package session_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestPAReservedOriginMCP(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := session.NewTestSessionEnv(t, "")
	mgr.SetPAOriginBinder(pa.BindReservedTurnOrigin)
	session.StopQueueRunner(mgr) // this test starts every queued message itself
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "origin", Path: t.TempDir()})
	check(err)
	s, err := mgr.CreateSession(ctx, session.CreateSessionInput{WorkspaceID: &ws.ID, Executor: "codex"})
	check(err)
	_, err = db.Writer().ExecContext(ctx, `INSERT INTO pa_bots(id,name,session_id) VALUES('bot','Bot',?)`, s.ID)
	check(err)
	eng, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: t.TempDir()})
	check(err)
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: db, PA: eng})
	check(err)
	cred, err := disp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: s.ID, BotID: "bot", Role: mcp.RolePABot, SearchScope: pa.SearchScopeDM,
	})
	check(err)
	srv, err := mcp.NewServer(mcp.ServerOptions{Host: "127.0.0.1", Port: 8990, Dispatcher: disp})
	check(err)
	mux := http.NewServeMux()
	srv.RegisterRoutes(mux)
	send := func(kind string, origin pa.TurnOrigin) session.DeliveryReceipt {
		t.Helper()
		d := session.PADispatch{SessionID: s.ID, Origin: origin, InternalEventKind: kind, OwnerIM: kind == ""}
		r, err := mgr.SendMessage(session.WithPADispatch(ctx, d), session.SendMessageInput{SessionID: s.ID, Text: "hold:" + kind, Busy: "queue"})
		check(err)
		return r
	}
	verify := func(r session.DeliveryReceipt, want pa.TurnOrigin) string {
		t.Helper()
		var id, raw string
		check(db.Reader().QueryRowContext(ctx, `SELECT turn_id FROM tool_deliveries WHERE id=? AND state='running'`, r.DeliveryID).Scan(&id))
		check(db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key='pa.active_origin.bot'`).Scan(&raw))
		var got pa.TurnOrigin
		check(json.Unmarshal([]byte(raw), &got))
		want.TurnID = id
		if id == "" || got != want {
			t.Fatalf("origin %+v, want %+v", got, want)
		}
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990/internal/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+cred.Token)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"tools"`) {
			t.Fatalf("MCP response: %d %s", rec.Code, rec.Body)
		}
		return id
	}
	dm := pa.TurnOrigin{Scope: pa.SearchScopeDM}
	thread := pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "channel", RootID: "root", Epoch: "7", MembershipGeneration: 3}
	id := verify(send("", dm), dm)
	for _, tc := range []struct {
		kind   string
		origin pa.TurnOrigin
	}{
		{"worker.approval", dm}, {"worker.completed", thread}, {"", thread},
	} {
		r := send(tc.kind, tc.origin)
		if r.State != "queued" {
			t.Fatal(r.State)
		}
		check(session.FinishTestTurn(mgr, ctx, s.ID, id, "completed", "", ""))
		_, _, _, err = mgr.SendQueueNow(ctx, s.ID, nil)
		check(err)
		id = verify(r, tc.origin)
	}
	r := send("worker.completed", dm)
	check(session.FinishTestTurn(mgr, ctx, s.ID, id, "completed", "", ""))
	for _, sql := range []string{
		`CREATE TRIGGER block_origin BEFORE INSERT ON config WHEN NEW.key='pa.active_origin.bot' BEGIN SELECT RAISE(IGNORE); END`,
		`UPDATE tool_deliveries SET config_snapshot_json='{}' WHERE state='queued'`,
	} {
		_, err = db.Writer().ExecContext(ctx, sql)
		check(err)
		if _, _, _, err = mgr.SendQueueNow(ctx, s.ID, nil); err == nil || !strings.Contains(err.Error(), "bind PA turn origin") {
			t.Fatalf("reservation error: %v", err)
		}
		var n int
		check(db.Reader().QueryRowContext(ctx, `SELECT (SELECT count(*) FROM turns WHERE status='running')+(SELECT count(*) FROM queue_entry_claims WHERE queue_id=?)`, r.QueueID).Scan(&n))
		if n != 0 {
			t.Fatal("reservation or claim leaked")
		}
		_, err = db.Writer().ExecContext(ctx, `DROP TRIGGER IF EXISTS block_origin`)
		check(err)
	}
}
