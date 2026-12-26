package mcp_test

import (
	"context"
	"fmt"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestPADelegateEffortWire(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	if _, err := st.db.Agents().Create(ctx, storage.Agent{
		ID: "codex", Name: "Codex", Executor: "codex", PluginID: "codex", Enabled: true,
		ConfigJSON: `{"models":["gpt-6.3-astra"]}`,
	}); err != nil {
		t.Fatal(err)
	}
	bot, actor, _ := setupScopeRelaxBot(t, st, "supervisor", "Supervisor")
	startLiveBotTurn(t, st, bot, "dm", "", "", "", "Delegate a task")
	delegate := func(id string, effort any) mcp.ToolResult {
		return st.dispatcher.Dispatch(ctx, actor, id, "pa.delegate", map[string]any{
			"difficulty": "complex", "agent_id": "codex", "model": "gpt-6.3-astra", "effort": effort,
			"title": "Worker", "spec": "Check the build", "reason": "Owner request",
		}, "idem-"+id)
	}
	for i, tier := range []string{"ultra", "max", "none", "xhigh", "Future-Tier.v2"} {
		got := requireExpansionOK(t, delegate(fmt.Sprintf("valid-%d", i), " "+tier+" "))
		if got["effort"] != tier {
			t.Fatalf("pa.delegate returned effort %v, want %q", got["effort"], tier)
		}
	}
	for i, bad := range []any{"", "  ", "bad\ntier", true} {
		result := delegate(fmt.Sprintf("invalid-%d", i), bad)
		if result.OK || result.Error == nil || result.Error.Code != mcp.ErrCodeInvalidArgument {
			t.Fatalf("pa.delegate with effort %#v: %+v", bad, result)
		}
	}
}
