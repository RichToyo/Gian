package pa_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type staticCapabilityAdvisor struct {
	catalogs map[string]pa.RouteCatalog
}

func (a *staticCapabilityAdvisor) RouteQuota(_ context.Context, _ storage.Agent, _ time.Time) (pa.RouteQuota, error) {
	return pa.RouteQuota{State: "unknown", Windows: []pa.RouteQuotaWindow{}}, nil
}

func (a *staticCapabilityAdvisor) RouteCatalog(_ context.Context, ag storage.Agent) (pa.RouteCatalog, error) {
	if cat, ok := a.catalogs[ag.ID]; ok {
		return cat, nil
	}
	return pa.RouteCatalog{}, nil
}

func TestRoutingCapabilityHintsFilterLiveMCPProxiesWithoutGrants(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	if _, err := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-main", Name: "Main", Path: dir}); err != nil {
		t.Fatal(err)
	}
	agents := []storage.Agent{
		{ID: "agent-mcp", Name: "MCP Agent", PluginID: "io.gian.antigravity", Executor: "io.gian.antigravity", Enabled: true, ConfigJSON: `{"capabilities":["vision"]}`},
		{ID: "agent-no-mcp", Name: "No MCP Agent", PluginID: "custom", Executor: "custom", Enabled: true, ConfigJSON: `{"capabilities":["vision"]}`},
		{ID: "agent-unknown", Name: "Unknown Caps Agent", PluginID: "other", Executor: "other", Enabled: true, ConfigJSON: `{}`},
	}
	for _, ag := range agents {
		if _, err := db.Agents().Create(ctx, ag); err != nil {
			t.Fatalf("create agent %s: %v", ag.ID, err)
		}
	}

	eng, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     bus.New(),
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.SetRouteAdvisor(&staticCapabilityAdvisor{
		catalogs: map[string]pa.RouteCatalog{
			"agent-mcp":     {Capabilities: []string{proxy.CapIntegrationMCPStreamHTTP, "vision"}},
			"agent-no-mcp":  {Capabilities: []string{"vision"}},
			"agent-unknown": {Capabilities: nil}, // unknown -> must be excluded for cua/browser hints
		},
	})

	bot, err := eng.CreateBot(ctx, pa.CreateBotRequest{Name: "Router Bot", AgentID: "agent-mcp", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}

	// 1. pa.routes with required_capabilities: ["cua"] or ["browser"] returns ONLY live MCP-capable agents.
	for _, capHint := range []string{"cua", "browser"} {
		routes, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
			Difficulty:           "standard",
			RequiredCapabilities: []string{capHint},
		})
		if err != nil {
			t.Fatalf("SelectRoutes(%s): %v", capHint, err)
		}
		if len(routes) != 1 || routes[0].AgentID != "agent-mcp" {
			t.Fatalf("SelectRoutes(%s) expected only agent-mcp, got %+v", capHint, routes)
		}
	}

	// 2. Unknown or non-MCP agent explicitly locked with ["cua"] MUST be rejected.
	if _, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		Difficulty:           "standard",
		AgentID:              "agent-unknown",
		RequiredCapabilities: []string{"cua"},
	}); err == nil {
		t.Fatal("expected agent with unknown live proxy capabilities to be excluded for cua hint")
	}
	if _, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		Difficulty:           "standard",
		AgentID:              "agent-no-mcp",
		RequiredCapabilities: []string{"browser"},
	}); err == nil {
		t.Fatal("expected non-MCP agent to be excluded for browser hint")
	}

	// 3. Route queries WITHOUT cua/browser leave non-MCP & unknown agents eligible as before.
	plainRoutes, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard"})
	if err != nil {
		t.Fatalf("SelectRoutes(plain): %v", err)
	}
	if len(plainRoutes) != 3 {
		t.Fatalf("expected all 3 agents eligible for plain route query, got %d", len(plainRoutes))
	}

	// 4. pa.delegate with required_capabilities: ["cua", "browser"] from a CHANNEL origin succeeds
	//    as a pure routing hint and writes ZERO pa.assignment_grants.* rows to SQLite config.
	if err := eng.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{
		Scope:     pa.SearchScopeChannel,
		ChannelID: "chan-ops",
		Epoch:     "ep-1",
		RootID:    "root-9",
	}); err != nil {
		t.Fatalf("SetActiveTurnOrigin(channel): %v", err)
	}
	del, err := eng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{
			Difficulty:           "standard",
			RequiredCapabilities: []string{"cua", "browser", "vision"},
		},
		Title:  "Channel GUI Task",
		Spec:   "Inspect app window and browser tab",
		Reason: "Routing hint test",
	})
	if err != nil {
		t.Fatalf("Delegate with cua/browser hints from channel failed: %v", err)
	}
	if del.AgentID != "agent-mcp" {
		t.Fatalf("expected agent-mcp to be chosen, got %s", del.AgentID)
	}

	var grantRows int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM config WHERE key LIKE 'pa.assignment_grants.%'`).Scan(&grantRows); err != nil {
		t.Fatal(err)
	}
	if grantRows != 0 {
		t.Fatalf("expected 0 pa.assignment_grants.* rows (hints are not grants), got %d", grantRows)
	}
}

func TestRoutingLiveModelRoleDefault(t *testing.T) {
	ctx := context.Background()
	eng, db, _, _ := setupPATestEnv(t)
	if _, err := db.Agents().Create(ctx, storage.Agent{ID: "mcode", Name: "MiniMax", Executor: "io.minimax.code", PluginID: "io.minimax.code", Enabled: true, ConfigJSON: "{}"}); err != nil {
		t.Fatal(err)
	}
	bot, err := eng.CreateBot(ctx, pa.CreateBotRequest{Name: "Router", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	var cat pa.RouteCatalog
	cat.AddConfigOption(proxy.ConfigOption{Role: "model", DefaultValue: "pro", Choices: []proxy.ConfigChoice{{Value: "base"}, {Value: "pro"}}})
	eng.SetRouteAdvisor(&staticCapabilityAdvisor{catalogs: map[string]pa.RouteCatalog{"mcode": cat}})
	for _, model := range []string{"", "base", "unknown"} {
		routes, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{AgentID: "mcode", Difficulty: "standard", Model: model})
		if model == "unknown" {
			if err == nil {
				t.Fatal("unsupported explicit model accepted")
			}
			continue
		}
		want := model
		if want == "" {
			want = "pro"
		}
		if err != nil || len(routes) != 1 || routes[0].Model != want {
			t.Fatalf("model %q: routes %v, error %v", model, routes, err)
		}
	}
}

type errCatalogAdvisor struct {
	err error
}

func (a errCatalogAdvisor) RouteQuota(_ context.Context, _ storage.Agent, _ time.Time) (pa.RouteQuota, error) {
	return pa.RouteQuota{State: "unknown", Windows: []pa.RouteQuotaWindow{}}, nil
}

func (a errCatalogAdvisor) RouteCatalog(_ context.Context, _ storage.Agent) (pa.RouteCatalog, error) {
	return pa.RouteCatalog{}, a.err
}

func TestRoutingLiveCatalogEmptyModelsRejectsExplicitModelLock(t *testing.T) {
	ctx := context.Background()
	eng, db, _, _ := setupPATestEnv(t)

	for _, ag := range []storage.Agent{
		{ID: "agent-pi", Name: "Pi", Executor: "works.earendil.pi", PluginID: "works.earendil.pi", Enabled: true, ConfigJSON: `{}`},
		{ID: "agent-zcode", Name: "ZCode", Executor: "com.zhipu.zcode", PluginID: "com.zhipu.zcode", Enabled: true, ConfigJSON: `{}`},
		{ID: "agent-empty-role", Name: "EmptyRole", Executor: "works.earendil.pi", PluginID: "works.earendil.pi", Enabled: true, ConfigJSON: `{}`},
		{ID: "agent-offline", Name: "Offline", Executor: "works.earendil.pi", PluginID: "works.earendil.pi", Enabled: true, ConfigJSON: `{}`},
	} {
		if _, err := db.Agents().Create(ctx, ag); err != nil {
			t.Fatalf("create %s: %v", ag.ID, err)
		}
	}

	bot, err := eng.CreateBot(ctx, pa.CreateBotRequest{Name: "Router", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}

	var emptyModelRole pa.RouteCatalog
	emptyModelRole.AddConfigOption(proxy.ConfigOption{Role: "model", Choices: []proxy.ConfigChoice{}})

	eng.SetRouteAdvisor(&staticCapabilityAdvisor{
		catalogs: map[string]pa.RouteCatalog{
			"agent-pi":         {Capabilities: []string{proxy.CapIntegrationMCPStreamHTTP}, Models: []string{}},
			"agent-zcode":      {Capabilities: []string{proxy.CapIntegrationMCPStreamHTTP}},
			"agent-empty-role": emptyModelRole,
			// agent-offline intentionally omitted so RouteCatalog returns zero RouteCatalog{} (no live snapshot).
		},
	})

	// 1. Live catalog present with empty model list MUST reject explicit nonexistent model lock.
	for _, agentID := range []string{"agent-pi", "agent-zcode", "agent-empty-role"} {
		routes, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
			AgentID:    agentID,
			Difficulty: "standard",
			Model:      "nonexistent-model-xyz",
		})
		if !errors.Is(err, pa.ErrAgentNotReady) {
			t.Fatalf("agent %s with empty live model list accepted explicit nonexistent model: routes=%+v err=%v", agentID, routes, err)
		}
	}

	// 2. Without explicit model lock, live catalog with empty model list preserves valid default behavior.
	for _, tc := range []struct {
		agentID   string
		wantModel string
	}{
		{"agent-pi", "works.earendil.pi-default"},
		{"agent-zcode", "com.zhipu.zcode-default"},
		{"agent-empty-role", "works.earendil.pi-default"},
	} {
		routes, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
			AgentID:    tc.agentID,
			Difficulty: "standard",
		})
		if err != nil || len(routes) != 1 || routes[0].Model != tc.wantModel {
			t.Fatalf("agent %s without explicit model: routes=%+v err=%v", tc.agentID, routes, err)
		}
	}

	// 3. Unavailable live catalog snapshot (zero RouteCatalog{}) preserves valid behavior for explicit model lock.
	routes, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		AgentID:    "agent-offline",
		Difficulty: "standard",
		Model:      "custom-offline-model",
	})
	if err != nil || len(routes) != 1 || routes[0].Model != "custom-offline-model" {
		t.Fatalf("agent-offline with unavailable live catalog: routes=%+v err=%v", routes, err)
	}

	// 4. Nil RouteAdvisor (no live catalog wired) preserves valid default behavior.
	eng.SetRouteAdvisor(nil)
	routes, err = eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		AgentID:    "agent-pi",
		Difficulty: "standard",
		Model:      "custom-unwired-model",
	})
	if err != nil || len(routes) != 1 || routes[0].Model != "custom-unwired-model" {
		t.Fatalf("nil advisor with explicit model: routes=%+v err=%v", routes, err)
	}

	// 5. RouteCatalog error continues to fail closed.
	eng.SetRouteAdvisor(errCatalogAdvisor{err: errors.New("proxy unreachable")})
	if routes, err := eng.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		AgentID:    "agent-pi",
		Difficulty: "standard",
	}); !errors.Is(err, pa.ErrAgentNotReady) {
		t.Fatalf("catalog error should reject candidate: routes=%+v err=%v", routes, err)
	}
}
