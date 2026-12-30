package pa_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestBotAgentMCPEligibility(t *testing.T) {
	ctx := t.Context()
	_, db, events, dir := setupPATestEnv(t)
	const zcode, minimax = "com.zhipu.zcode", "io.minimax.code"
	plugins := map[string]string{
		"account7": zcode, "account8": minimax, "future": "example.future",
		"no-mcp": minimax, "offline": "example.offline",
	}
	for id, plugin := range plugins {
		if _, err := db.Agents().Create(ctx, storage.Agent{ID: id, Name: id, PluginID: plugin, Enabled: true}); err != nil {
			t.Fatal(err)
		}
	}
	advertised := map[string]bool{"account7": true, "account8": true, "future": true, "no-mcp": false}
	newEngine := func() *pa.Engine {
		t.Helper()
		e, err := pa.NewEngine(pa.EngineOptions{
			DB: db, DataDir: dir, Bus: events,
			AgentMCP: func(id, plugin string) (bool, bool) {
				if want, ok := plugins[id]; ok && plugin != want {
					t.Errorf("wrong plugin for %s: %s", id, plugin)
				}
				supported, known := advertised[id]
				return supported, known
			},
			CatalogOptionsProvider: func(_ context.Context, id, executor string) ([]proxy.ConfigOption, error) {
				if id != "account8" {
					return nil, nil
				}
				return []proxy.ConfigOption{{ID: "native_policy", Role: "approval_mode", Binding: "turn", Choices: []proxy.ConfigChoice{{Value: "autonomous", DisplayName: "Full access"}}}}, nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		return e
	}
	e := newEngine()
	mux := http.NewServeMux()
	e.RegisterRoutes(mux)
	request := func(method, suffix, body string, status int, dst any) {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, "/api/pa/bots"+suffix, strings.NewReader(body)))
		if rec.Code != status {
			t.Fatalf("%s %s: %d %s", method, suffix, rec.Code, rec.Body.String())
		}
		if dst != nil {
			if err := json.Unmarshal(rec.Body.Bytes(), dst); err != nil {
				t.Fatal(err)
			}
		}
	}
	var list struct {
		Agents []storage.UserAgentStatusWire
		Bots   []pa.Bot
	}
	request("GET", "", "", 200, &list)
	seen := map[string]bool{}
	for _, ag := range list.Agents {
		seen[ag.ID] = true
	}
	for id := range plugins {
		if seen[id] != (id != "no-mcp") {
			t.Errorf("agent %s listed=%t", id, seen[id])
		}
	}
	request("POST", "", `{"name":"Invalid","agentId":"no-mcp"}`, 409, nil)
	var created struct{ Bot pa.Bot }
	request("POST", "", `{"name":"Manager","agentId":"account7","workspaceId":"ws-1"}`, 201, &created)
	bot := created.Bot
	check := func(s storage.Session, id, executor, mode string) {
		t.Helper()
		if s.AgentID == nil || *s.AgentID != id || s.Executor != executor || s.SessionType != "manager" {
			t.Fatalf("wrong manager binding: %+v", s)
		}
		if mode == "" && s.ApprovalMode != nil || mode != "" && (s.ApprovalMode == nil || *s.ApprovalMode != mode) {
			t.Fatalf("wrong approval mode for %s: want %q, got %v", id, mode, s.ApprovalMode)
		}
	}
	s, err := e.EnsureConversation(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	check(s, "account7", zcode, "yolo")
	request("PATCH", "/"+bot.ID, `{"agentId":"no-mcp"}`, 409, nil)
	request("GET", "", "", 200, &list)
	if len(list.Bots) != 1 || list.Bots[0].AgentID != "account7" {
		t.Fatalf("invalid write changed bindings: %+v", list.Bots)
	}
	request("PATCH", "/"+bot.ID, `{"agentId":"account8"}`, 200, nil)
	// Restart before dispatch, and recheck a capability change before archiving anything.
	e = newEngine()
	advertised["account8"] = false
	send := func() (pa.DeliveryResult, error) {
		return e.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "hello"})
	}
	if _, err = send(); !errors.Is(err, pa.ErrAgentNotReady) {
		t.Fatalf("unsupported rotation: %v", err)
	}
	if old, err := e.Sessions().GetSession(ctx, s.ID); err != nil || old.Archived {
		t.Fatalf("lost original session: %+v %v", old, err)
	}
	advertised["account8"] = true
	delivery, err := send()
	if err != nil || delivery.SessionID == s.ID {
		t.Fatalf("switch: %+v %v", delivery, err)
	}
	e = newEngine()
	s, err = e.EnsureConversation(ctx, bot.ID)
	if err != nil || s.ID != delivery.SessionID {
		t.Fatalf("restore: %+v %v", s, err)
	}
	check(s, "account8", minimax, "autonomous")
	for _, id := range []string{"account8", "future", "offline"} {
		b, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: id, AgentID: id, WorkspaceID: "ws-1"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Writer().ExecContext(ctx, "UPDATE pa_bots SET session_id=NULL WHERE id=?", b.ID); err != nil {
			t.Fatal(err)
		}
		recovered, err := newEngine().EnsureConversation(ctx, b.ID)
		if err != nil || recovered.ID == b.SessionID {
			t.Fatalf("rebuild %s: %+v %v", id, recovered, err)
		}
		mode := ""
		if id == "account8" {
			mode = "autonomous"
		}
		check(recovered, id, plugins[id], mode)
	}
}
