package mcp_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
)

func TestSlackOwnerOnlyGrantsAndSchemas(t *testing.T) {
	for _, name := range []string{"slack.app.create", "slack.app.audit", "slack.app.update", "slack.bot.configure"} {
		def, ok := mcp.LookupTool(name)
		if !ok || !mcp.InternalOnlyMethod(name) || !slices.Contains(mcp.PABotToolGrants(false), name) || slices.Contains(mcp.DefaultExternalAdminGrants(), name) || slices.Contains(mcp.DefaultInternalSessionGrants(), name) || slices.Contains(mcp.PAWorkerToolGrants(), name) {
			t.Fatalf("incorrect grants: %s", name)
		}
		p := map[string]any{"bot_id": "one"}
		if name != "slack.app.create" {
			p["app_id"] = "A123"
		}
		if name == "slack.bot.configure" {
			p["channel_ids"] = []any{"C123"}
		}
		if err := mcp.ValidateToolParams(def, p); err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{"access_token", "refresh_token", "bot_token", "app_token"} {
			p[key] = "forbidden"
			if mcp.ValidateToolParams(def, p) == nil {
				t.Fatalf("%s accepted %s", name, key)
			}
			delete(p, key)
		}
	}
}

type onboardingHost struct{ slackbridge.HostAdapter }

func (onboardingHost) LookupLocalBot(id string) (slackbridge.LocalBotInfo, bool) {
	return slackbridge.LocalBotInfo{ID: "one", DisplayName: "Owner Bot"}, id == "one"
}

type privateBrowser struct {
	t     *testing.T
	calls int
}

func (b *privateBrowser) CallBrowser(_ context.Context, method string, p map[string]any, callerID, sessionID string) (json.RawMessage, error) {
	b.calls++
	tab := p["tab_id"].(string)
	if method != "browser.evaluate" || callerID != "internal-session:"+sessionID || !strings.Contains(p["expression"].(string), `location.href !== "https://api.slack.com/apps/A123/`+tab+`"`) {
		b.t.Fatal("unexpected browser access")
	}
	return json.Marshal(map[string]string{"tab_id": tab, "value": map[string]string{"general": "xapp-1-A123-private", "oauth": "xoxb-private"}[tab]})
}

func TestSlackOwnerDMDispatchAndReplay(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	bot, actor := setupExpansionBot(t, st)
	var creates atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/apps.manifest.validate":
			fmt.Fprint(w, `{"ok":true}`)
		case "/apps.manifest.create":
			creates.Add(1)
			fmt.Fprint(w, `{"ok":true,"app_id":"A123","credentials":{"client_secret":"private"}}`)
		case "/auth.test":
			if r.Header.Get("Authorization") != "Bearer xoxb-private" {
				t.Error("bot handoff failed")
			}
			fmt.Fprint(w, `{"ok":false,"error":"xoxb-private"}`)
		case "/apps.connections.open":
			if r.Header.Get("Authorization") != "Bearer xapp-1-A123-private" {
				t.Error("app handoff failed")
			}
			fmt.Fprint(w, `{"ok":false,"error":"xapp-1-A123-private"}`)
		default:
			t.Error("unexpected Slack request")
		}
	}))
	defer srv.Close()
	vault, err := im.NewAEADKeyVault(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	bridge, err := slackbridge.NewManager(slackbridge.ManagerOptions{DataDir: t.TempDir(), KeyVault: vault, Host: onboardingHost{}, SlackAPIBaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	bridge.Start(ctx)
	defer bridge.Close(ctx)
	mux := http.NewServeMux()
	bridge.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("PUT", "/api/slack-bridge/config-token", strings.NewReader(`{"access_token":"xoxe.xoxp-private","refresh_token":"xoxe-1-private"}`)))
	if rec.Code != 200 {
		t.Fatal("failed to set fixture")
	}
	browser := &privateBrowser{t: t}
	d, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, PA: st.paEng, Browser: browser})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	d.SetSlackBridge(bridge)
	create := func(a mcp.Actor) mcp.ToolResult {
		return d.DispatchGianCall(ctx, a, "req", map[string]any{"method": "slack.app.create", "params": map[string]any{"bot_id": "one"}, "idempotency_key": "create-1"})
	}
	requireExpansionDenied(t, create(actor))
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := st.db.Writer().ExecContext(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE sessions SET status='running' WHERE id=?`, bot.SessionID)
	exec(`INSERT INTO turns (id,session_id,turn_number,status,trigger_kind,config_json) VALUES ('dm-turn',?,1,'running','dm','{}')`, bot.SessionID)
	requireExpansionDenied(t, create(actor))
	exec(`UPDATE turns SET config_json='{"owner_dm_turn_id":"dm-turn"}' WHERE id='dm-turn'`)
	for _, mutate := range []func(*mcp.Actor){
		func(a *mcp.Actor) { a.SearchScope = pa.SearchScopeChannel },
		func(a *mcp.Actor) { a.Kind = mcp.ActorExternalController; a.Role = mcp.RoleAdmin },
		func(a *mcp.Actor) { a.Role = mcp.RolePAWorker },
		func(a *mcp.Actor) { a.Role = mcp.RoleStandard },
		func(a *mcp.Actor) { a.SessionID = "other" },
		func(a *mcp.Actor) { a.Grants = nil },
	} {
		bad := actor
		mutate(&bad)
		for _, method := range []string{"slack.app.create", "slack.app.audit", "slack.app.update", "slack.bot.configure"} {
			requireExpansionDenied(t, d.Dispatch(ctx, bad, "req", method, nil, "test"))
		}
	}
	for range 2 {
		res := create(actor)
		raw, _ := json.Marshal(res)
		if !res.OK || strings.Contains(string(raw), "private") || !strings.Contains(string(raw), "https://api.slack.com/apps/A123/general") || !strings.Contains(string(raw), "https://api.slack.com/apps/A123/oauth") {
			t.Fatal("unsafe or incorrect creation report")
		}
	}
	if creates.Load() != 1 {
		t.Fatal("replayed creation")
	}
	res := d.Dispatch(ctx, actor, "req", "slack.bot.configure", map[string]any{"bot_id": "one", "app_id": "A123", "general_tab_id": "general", "oauth_tab_id": "oauth", "enable_bridge": true}, "bind-1")
	raw, _ := json.Marshal(res)
	if res.OK || browser.calls != 2 || strings.Contains(string(raw), "private") {
		t.Fatal("credential error was not contained")
	}
	exec(`UPDATE turns SET trigger_kind='connector' WHERE id='dm-turn'`)
	requireExpansionDenied(t, create(actor))
	exec(`UPDATE turns SET trigger_kind='dm',config_json='{"owner_dm_turn_id":"other-turn"}' WHERE id='dm-turn'`)
	requireExpansionDenied(t, create(actor))
}
