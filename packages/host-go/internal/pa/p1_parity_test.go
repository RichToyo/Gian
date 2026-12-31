package pa_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type p1RouteAdvisor struct{ quota map[string]pa.RouteQuota }

func (a p1RouteAdvisor) RouteQuota(_ context.Context, agent storage.Agent, _ time.Time) (pa.RouteQuota, error) {
	if q, ok := a.quota[agent.ID]; ok {
		return q, nil
	}
	return pa.RouteQuota{State: "unknown"}, nil
}
func (a p1RouteAdvisor) RouteCatalog(_ context.Context, _ storage.Agent) (pa.RouteCatalog, error) {
	return pa.RouteCatalog{}, nil
}

func ratio(value float64) *float64 { return &value }

func TestP1RoutingQuotaLoadAndDeadlines(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Routes", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	engine.SetRouteAdvisor(p1RouteAdvisor{quota: map[string]pa.RouteQuota{
		"agent-claude": {State: "exhausted", RemainingRatio: ratio(0)},
		"agent-codex":  {State: "fresh", RemainingRatio: ratio(.75)},
	}})
	if _, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard", AgentID: "agent-claude"}); !errors.Is(err, pa.ErrAgentNotReady) {
		t.Fatalf("exhausted exact lock should have no candidate: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO sessions(id,agent_id,executor,name,status) VALUES('loaded','agent-codex','codex','Loaded','idle')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO turns(id,session_id,turn_number,status) VALUES('running','loaded',1,'running')`); err != nil {
		t.Fatal(err)
	}
	routes, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard"})
	if err != nil || len(routes) != 1 || routes[0].AgentID != "agent-codex" || routes[0].ActiveSessions != 1 || routes[0].QuotaStatus != "fresh" {
		t.Fatalf("routes=%+v err=%v", routes, err)
	}
	if _, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "simple", DeadlineAt: time.Now().Add(time.Minute).Format(time.RFC3339), EstimatedMinutes: 2}); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("impossible deadline: %v", err)
	}
}

func TestP1JournalStaysOnDiskAndNewPrimerReadsCurrentMemory(t *testing.T) {
	ctx := context.Background()
	engine, db, _, dir := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Memory", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_events(id,bot_id,kind,turn_source,payload_json) VALUES('owner-1',?,'message','dm','{"text":"remember this"}')`, bot.ID); err != nil {
		t.Fatal(err)
	}
	first, err := engine.NativeContext(ctx, bot.ID, true)
	if err != nil || strings.Contains(first, "Owner: remember this") || !strings.Contains(first, "MEMORY.md") {
		t.Fatalf("first=%q err=%v", first, err)
	}
	if _, err := pa.WriteMemory(dir, bot.ID, "MEMORY.md", "Owner prefers concise answers."); err != nil {
		t.Fatal(err)
	}
	if next, err := engine.NativeContext(ctx, bot.ID, false); err != nil || next != "" {
		t.Fatalf("steady state=%q err=%v", next, err)
	}
	if fresh, err := engine.NativeContext(ctx, bot.ID, true); err != nil || !strings.Contains(fresh, "Owner prefers concise answers.") {
		t.Fatalf("fresh=%q err=%v", fresh, err)
	}
	journal, err := os.ReadFile(filepath.Join(dir, "bots", bot.ID, "memory", "journal", time.Now().Format("2006-01-02")+".md"))
	if err != nil || strings.Count(string(journal), "Owner: remember this") != 1 {
		t.Fatalf("journal=%q err=%v", journal, err)
	}
}

type p1ReviewScheduler struct {
	calls int
	req   pa.MemoryReviewRequest
}

func (s *p1ReviewScheduler) EnsureMemoryReview(_ context.Context, req pa.MemoryReviewRequest) (string, error) {
	s.calls++
	s.req = req
	return "review-1", nil
}

func TestP1MemoryReviewIsIdempotent(t *testing.T) {
	ctx := context.Background()
	engine, _, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Review", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	scheduler := &p1ReviewScheduler{}
	engine.SetMemoryReviewScheduler(scheduler)
	for range 2 {
		id, err := engine.EnsureMemoryReviewSchedule(ctx, bot.ID)
		if err != nil || id != "review-1" {
			t.Fatalf("id=%q err=%v", id, err)
		}
	}
	if scheduler.calls != 1 {
		t.Fatalf("scheduler calls=%d", scheduler.calls)
	}
}
