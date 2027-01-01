package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestRouteAdvisorReadsCachedQuota(t *testing.T) {
	_, db, m2, _, _ := setupQAR1TestStack(t)
	ctx := t.Context()
	ag, err := db.Agents().Create(ctx, storage.Agent{ID: "quota-cli", PluginID: "io.gian.antigravity", Executor: "io.gian.antigravity", Name: "CLI", Enabled: true, HomeMode: "default"})
	if err != nil {
		t.Fatal(err)
	}
	adviser := sessionRouteAdvisor{sessMgr: m2.Sessions}
	used, lower := .75, .25
	duration := int64(300)
	reset := time.Now().Add(time.Hour).UnixMilli()
	if err := m2.Sessions.Usage().SaveOfficialQuotaSnapshot(ctx, ag.ID, proxy.AccountQuotaReadResult{
		Status: "ready", Source: "cli", Windows: []proxy.QuotaWindow{{UsedRatio: &lower}, {UsedRatio: &used, ResetAt: &reset, WindowDurationMinutes: &duration}},
	}); err != nil {
		t.Fatal(err)
	}
	q, err := adviser.RouteQuota(ctx, ag, time.Now())
	if err != nil || q.State != "fresh" || q.Source != "cli" || len(q.Windows) != 2 || q.RemainingRatio == nil || *q.RemainingRatio != .25 || q.ResetAt == nil || *q.ResetAt != reset {
		t.Fatal(q, err)
	}
	if q.Windows[1].WindowDurationMinutes == nil || *q.Windows[1].WindowDurationMinutes != duration {
		t.Fatalf("reported duration lost: %+v", q.Windows[1])
	}
}

// The whole way from what a proxy reports to the choice of a Worker's agent.
func TestAnotherModelsUsedUpWindowKeepsTheAgent(t *testing.T) {
	_, db, m2, m45, _ := setupQAR1TestStack(t)
	ctx := t.Context()
	ag, err := db.Agents().Create(ctx, storage.Agent{ID: "quota-claude", PluginID: "claude", Executor: "claude", Name: "Claude", Enabled: true, HomeMode: "default",
		ConfigJSON: `{"models":["claude-sonnet-5-6","claude-opus-5-6"]}`})
	if err != nil {
		t.Fatal(err)
	}
	bot, err := m45.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Routes", AgentID: ag.ID})
	if err != nil {
		t.Fatal(err)
	}
	some, all := .4, 1.
	if err := m2.Sessions.Usage().SaveOfficialQuotaSnapshot(ctx, ag.ID, proxy.AccountQuotaReadResult{Status: "ready", Windows: []proxy.QuotaWindow{
		{ID: "seven_day", Label: "Weekly", UsedRatio: &some}, {ID: "seven_day_opus", Label: "Weekly Opus", UsedRatio: &all}, {ID: "extra_usage", Label: "Extra usage", UsedRatio: &all},
	}}); err != nil {
		t.Fatal(err)
	}
	m45.PA.SetRouteAdvisor(quotaOnly{&sessionRouteAdvisor{sessMgr: m2.Sessions}})
	routes, err := m45.PA.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard", AgentID: ag.ID, Model: "claude-sonnet-5-6"})
	if err != nil || len(routes) != 1 || routes[0].QuotaStatus != "fresh" || *routes[0].Quota.RemainingRatio != .6 || len(routes[0].Quota.Windows) != 1 {
		t.Fatalf("routes %+v, %v", routes, err)
	}
	if routes, err := m45.PA.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard", AgentID: ag.ID, Model: "claude-opus-5-6"}); !errors.Is(err, pa.ErrAgentNotReady) {
		t.Fatalf("routes %+v, %v", routes, err)
	}

	// Verify GET /api/pa/routes works through the full httpapi + m45.RegisterExtraRoutes stack.
	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config:              config.Config{Host: "127.0.0.1", Port: 8990, ReleaseVersion: "0.8.7"},
		Store:               db,
		RegisterExtraRoutes: m45.RegisterExtraRoutes,
	})
	defer func() { _ = srv.Close() }()

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/pa/routes?difficulty=standard&agent_id="+ag.ID+"&model=claude-sonnet-5-6", nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/pa/routes: %d %s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Candidates []pa.RouteCandidate `json:"candidates"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil || len(payload.Candidates) != 1 || payload.Candidates[0].QuotaStatus != "fresh" {
		t.Fatalf("unexpected GET /api/pa/routes payload: %+v err=%v", payload, err)
	}
}

// quotaOnly leaves out the live catalog, which needs a running agent.
type quotaOnly struct{ *sessionRouteAdvisor }

func (quotaOnly) RouteCatalog(context.Context, storage.Agent) (pa.RouteCatalog, error) {
	return pa.RouteCatalog{}, nil
}
