package pa_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestRoutingProfilesEligibilityLocksAndDelegate(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Routing", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	put := func(p storage.AgentRoutingProfile) {
		t.Helper()
		if _, err := db.RoutingProfiles().Put(ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	p := storage.DefaultRoutingProfile("agent-codex")
	p.PoolWeight = 4
	p.Specialties = []string{"Go"}
	put(p)
	routes, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard", Tags: []string{" GO ", "go"}})
	if err != nil || routes[0].AgentID != "agent-codex" || !routes[0].Recommended || routes[0].Rank != 1 || routes[0].RecommendedEffort != "medium" {
		t.Fatalf("%+v %v", routes, err)
	}
	for i, c := range routes {
		if c.Rank != i+1 || c.Warnings == nil {
			t.Fatal(c)
		}
	}
	for _, tc := range []struct {
		name    string
		disable bool
		allowed []string
		reason  string
	}{
		{"corporate disabled", true, nil, "Corporate account"},
		{"difficulty excluded", false, []string{"complex"}, "difficulty"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p.PADelegationEnabled = !tc.disable
			p.ExclusionReason = tc.reason
			p.AllowedDifficulties = tc.allowed
			put(p)
			routes, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard"})
			if err != nil || len(routes) != 2 || routes[0].Excluded || !routes[1].Excluded || routes[1].Recommended || !strings.Contains(routes[1].ExcludedReason, tc.reason) {
				t.Fatalf("%+v %v", routes, err)
			}
			locked := pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex", Model: "gpt-5.4", Effort: "xhigh"}
			if _, err := engine.SelectRoutes(ctx, bot.ID, locked); !errors.Is(err, pa.ErrAgentNotReady) || !strings.Contains(err.Error(), tc.reason) {
				t.Fatalf("lock rejection: %v", err)
			}
			if _, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{RouteRequest: locked, Title: "Task", Spec: "Check", Reason: "Owner lock"}); !errors.Is(err, pa.ErrAgentNotReady) {
				t.Fatalf("delegate lock: %v", err)
			}
		})
	}
	p.PADelegationEnabled = true
	p.AllowedDifficulties = nil
	p.MaxEffort = "medium"
	put(p)
	if _, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "complex", AgentID: p.AgentID, Effort: "xhigh"}); !errors.Is(err, pa.ErrAgentNotReady) {
		t.Fatalf("cap conflict: %v", err)
	}
	p.MaxEffort = ""
	put(p)
	locks := pa.RouteRequest{Difficulty: "simple", AgentID: p.AgentID, Model: "gpt-5.4-high", Effort: "xhigh"}
	routes, err = engine.SelectRoutes(ctx, bot.ID, locks)
	if err != nil || len(routes) != 1 || routes[0].AgentID != locks.AgentID || routes[0].Model != locks.Model || routes[0].Effort != locks.Effort {
		t.Fatalf("locks changed: %+v %v", routes, err)
	}
	result, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{RouteRequest: locks, Title: "Locked task", Spec: "Check", Reason: "Owner request"})
	if err != nil || result.AgentID != locks.AgentID || result.Model != locks.Model || result.Effort != locks.Effort {
		t.Fatalf("delegate locks: %+v %v", result, err)
	}
	// All routes excluded are diagnostic only. Delegation must never choose one.
	for _, id := range []string{"agent-claude", "agent-codex"} {
		p := storage.DefaultRoutingProfile(id)
		p.PADelegationEnabled = false
		put(p)
	}
	routes, err = engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard"})
	if err != nil || len(routes) != 2 || !routes[0].Excluded || routes[0].Recommended {
		t.Fatalf("%+v %v", routes, err)
	}
	if _, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{RouteRequest: pa.RouteRequest{Difficulty: "standard"}, Title: "Task", Spec: "Check", Reason: "Check exclusions"}); !errors.Is(err, pa.ErrAgentNotReady) {
		t.Fatalf("excluded fallback: %v", err)
	}
	if _, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard", Tags: []string{"bad tag"}}); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatal(err)
	}
	for _, lock := range []pa.RouteRequest{{Difficulty: "standard", AgentID: " "}, {Difficulty: "standard", Model: " "}} {
		if _, err := engine.SelectRoutes(ctx, bot.ID, lock); !errors.Is(err, pa.ErrInvalidArgument) {
			t.Fatalf("blank lock relaxed: %v", err)
		}
	}

}

func TestRoutingPoolWeightRanksReportedCapacity(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Capacity", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	engine.SetRouteAdvisor(p1RouteAdvisor{quota: map[string]pa.RouteQuota{"agent-claude": {State: "fresh", RemainingRatio: ratio(.8)}, "agent-codex": {State: "fresh", RemainingRatio: ratio(.5)}}})
	p := storage.DefaultRoutingProfile("agent-codex")
	p.PoolWeight = 4
	if _, err := db.RoutingProfiles().Put(ctx, p); err != nil {
		t.Fatal(err)
	}
	routes, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard"})
	if err != nil || routes[0].AgentID != p.AgentID {
		t.Fatalf("wider pool did not absorb load: %+v %v", routes, err)
	}
	if err := db.RoutingProfiles().Delete(ctx, p.AgentID); err != nil {
		t.Fatal(err)
	}
	routes, err = engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard"})
	if err != nil || routes[0].AgentID != "agent-claude" {
		t.Fatalf("default capacity ordering: %+v %v", routes, err)
	}
}
