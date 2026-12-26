package pa_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestDelegateCodexEffortLock(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	const model = "gpt-6.3-astra"
	// Neither the configured nor the live catalog knows the new tiers yet.
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID: "astra", Name: "Astra", Executor: "codex", PluginID: "codex", Enabled: true,
		ConfigJSON: `{"models":["gpt-6.3-astra"],"model_efforts":{"gpt-6.3-astra":["high","xhigh"]}}`,
	}); err != nil {
		t.Fatal(err)
	}
	engine.SetRouteAdvisor(&staticCapabilityAdvisor{catalogs: map[string]pa.RouteCatalog{
		"astra": {Models: []string{model}, Efforts: []string{"high", "xhigh"}},
	}})
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Supervisor", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	delegate := func(agentID, effort string) (pa.DelegateResult, error) {
		return engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
			RouteRequest: pa.RouteRequest{Difficulty: "complex", AgentID: agentID, Model: model, Effort: effort},
			Title:        "Check effort", Spec: "Run checks", Reason: "Owner preference",
		})
	}

	for _, want := range []string{"ultra", "max", "none", "xhigh", "Future-Tier.v2", strings.Repeat("a", 128)} {
		t.Run(want, func(t *testing.T) {
			agent := "astra"
			if want == "Future-Tier.v2" {
				agent = "" // Exercise selection without an agent lock.
			}
			got, err := delegate(agent, "  "+want+"  ")
			if err != nil {
				t.Fatal(err)
			}
			if got.AgentID != "astra" || got.Model != model || got.Effort != want {
				t.Fatalf("wrong owner lock: %+v", got)
			}
			sess, err := db.Sessions().Get(ctx, got.SessionID)
			if err != nil || sess.ThinkingEffort == nil || *sess.ThinkingEffort != want {
				t.Fatalf("worker effort = %v, err = %v", sess.ThinkingEffort, err)
			}
			var raw string
			if err := db.Reader().QueryRowContext(ctx, "SELECT config_json FROM turns WHERE session_id = ?", got.SessionID).Scan(&raw); err != nil {
				t.Fatal(err)
			}
			var cfg map[string]any
			if err := json.Unmarshal([]byte(raw), &cfg); err != nil || cfg["thinking_effort"] != want || cfg["model"] != model {
				t.Fatalf("wrong worker turn config: %s (%v)", raw, err)
			}
		})
	}
	for _, bad := range []string{"   ", "bad\x00tier", "x\ny", "high\t", "\x7f", strings.Repeat("b", 129)} {
		for _, agent := range []string{"astra", ""} {
			if _, err := delegate(agent, bad); !errors.Is(err, pa.ErrInvalidArgument) {
				t.Fatalf("effort %q with agent %q: expected invalid argument, got %v", bad, agent, err)
			}
		}
	}
	if got, err := delegate("astra", ""); err != nil || got.Effort != "high" {
		t.Fatalf("omitting effort should preserve automatic selection: %+v, %v", got, err)
	}
}
