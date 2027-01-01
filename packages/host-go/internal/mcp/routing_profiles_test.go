package mcp_test

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestWorkerRoutesProfileSchemaAndFailClosedLocks(t *testing.T) {
	f := newTypedPAFixture(t)
	rec := postMCP(t, f.mux, f.token, "127.0.0.1:8990", "", paArgs{"jsonrpc": "2.0", "id": "list", "method": "tools/list"})
	var reply struct {
		Result struct {
			Tools []struct {
				Name        string         `json:"name"`
				InputSchema map[string]any `json:"inputSchema"`
				Annotations map[string]any `json:"annotations"`
			}
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	found := false
	namePattern := regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	for _, def := range reply.Result.Tools {
		if def.Name != "worker_routes" {
			continue
		}
		found = true
		if !namePattern.MatchString(def.Name) {
			t.Fatal(def.Name)
		}
		for key, want := range map[string]bool{"readOnlyHint": true, "idempotentHint": true, "destructiveHint": false, "openWorldHint": false} {
			if got, ok := def.Annotations[key]; !ok || got != want {
				t.Fatalf("explicit %s=%t missing: %v", key, want, def.Annotations)
			}
		}
		props := def.InputSchema["properties"].(map[string]any)
		tags := props["tags"].(map[string]any)
		if tags["type"] != "array" || tags["maxItems"] != float64(32) || tags["items"].(map[string]any)["type"] != "string" {
			t.Fatal(tags)
		}
	}
	if !found {
		t.Fatal("worker_routes missing")
	}
	ctx := context.Background()
	if _, err := f.db.Agents().Create(ctx, storage.Agent{ID: "agent-codex", Name: "Codex", PluginID: "codex", Executor: "codex", Enabled: true, ConfigJSON: `{"models":["gpt-5.4"],"efforts":["medium","high","xhigh"]}`}); err != nil {
		t.Fatal(err)
	}
	p := storage.DefaultRoutingProfile("agent-codex")
	p.PoolWeight = 4
	p.Specialties = []string{"go"}
	if _, err := f.db.RoutingProfiles().Put(ctx, p); err != nil {
		t.Fatal(err)
	}
	success := f.call(t, "tagged", "worker_routes", paArgs{"tags": []string{"GO", "go"}})
	if !success.OK {
		t.Fatalf("tags rejected: %+v", success)
	}
	raw, _ := json.Marshal(success.Data)
	if !strings.Contains(string(raw), "Matches requested specialty: go") || !strings.Contains(string(raw), `"recommendedEffort":"medium"`) {
		t.Fatal(string(raw))
	}
	for _, legacy := range []string{"enabled_agent", "difficulty:", "exact_owner_", "Pool weight "} {
		if strings.Contains(string(raw), legacy) {
			t.Fatalf("legacy machine reason %q leaked into worker_routes response: %s", legacy, string(raw))
		}
	}
	if result := f.call(t, "bad-tags", "worker_routes", paArgs{"tags": []string{"bad tag"}}); result.OK || result.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("invalid tags accepted: %+v", result)
	}
	p.PADelegationEnabled = false
	p.ExclusionReason = "Corporate account"
	if _, err := f.db.RoutingProfiles().Put(ctx, p); err != nil {
		t.Fatal(err)
	}
	for _, tool := range []string{"worker_routes", "worker_delegate"} {
		args := paArgs{"agent_id": p.AgentID, "difficulty": "standard", "model": "gpt-5.4", "effort": "xhigh"}
		if tool == "worker_delegate" {
			args["title"] = "Check"
			args["spec"] = "Run checks"
			args["reason"] = "Owner lock"
		}
		result := f.call(t, tool, tool, args)
		if result.OK || result.Error == nil || !strings.Contains(result.Error.Message, "PA delegation disabled") {
			t.Fatalf("%s bypassed exclusion: %+v", tool, result)
		}
	}
}
