package mcp_test

import (
	"encoding/json"
	"regexp"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
)

func TestLifecycleTypedToolsSchemasAndEventCancellation(t *testing.T) {
	f := newTypedPAFixture(t)
	rec := postMCP(t, f.mux, f.token, "127.0.0.1:8990", "", paArgs{"jsonrpc": "2.0", "id": "list-lifecycle", "method": "tools/list"})
	var listing struct {
		Result struct {
			Tools []struct {
				Name        string         `json:"name"`
				InputSchema map[string]any `json:"inputSchema"`
				Annotations map[string]any `json:"annotations"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	validName := regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	seen := map[string]bool{}
	for _, tool := range listing.Result.Tools {
		if tool.Name == "timer_set" || tool.Name == "work_manage" || tool.Name == "gian_pa_call" {
			if !validName.MatchString(tool.Name) {
				t.Errorf("invalid tool name: %s", tool.Name)
			}
			seen[tool.Name] = true
			for _, key := range []string{"destructiveHint", "openWorldHint"} {
				if v, ok := tool.Annotations[key]; !ok || v != false {
					t.Errorf("%s annotation %s=%v", tool.Name, key, v)
				}
			}
			props := tool.InputSchema["properties"].(map[string]any)
			if tool.Name == "timer_set" && (props["cancel_on_connector_binding_id"] == nil || props["cancel_on_event_kind"] == nil) {
				t.Errorf("timer schema missing cancellation link: %+v", props)
			}
			if tool.Name == "work_manage" && props["stale_only"] == nil {
				t.Error("work_manage schema missing stale_only")
			}
		}
	}
	if len(seen) != 3 {
		t.Fatalf("missing typed tools: %+v", seen)
	}
	canonical, ok := mcp.LookupTool("pa.connectors.create")
	if !ok || canonical.Annotations.DestructiveHint || canonical.Annotations.OpenWorldHint {
		t.Fatal("unsafe canonical connector annotations")
	}
	for _, name := range []string{"ttl_seconds", "expires_at", "max_events"} {
		if canonical.InputSchema["properties"].(map[string]any)[name] == nil {
			t.Errorf("missing %s", name)
		}
	}
	created := requireExpansionOK(t, f.call(t, "connector-lifecycle", "gian_pa_call", paArgs{"method": "pa.connectors.create", "params": paArgs{"name": "Bound watcher", "ttl_seconds": 600, "max_events": 1}}))
	binding := created["binding"].(map[string]any)
	bindingID := binding["id"].(string)
	if binding["max_events"] != float64(1) || binding["expires_at"] == nil {
		t.Fatalf("bounds lost at MCP dispatch: %+v", binding)
	}
	due := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	timer := requireExpansionOK(t, f.call(t, "linked-lifecycle", "timer_set", paArgs{"due_at": due, "note": "Fallback", "cancel_on_connector_binding_id": bindingID, "cancel_on_event_kind": "build.done"}))
	standalone := requireExpansionOK(t, f.call(t, "standalone-lifecycle", "timer_set", paArgs{"due_at": due, "note": "Independent"}))
	bindings, err := f.connSvc.ListBindings(t.Context(), f.bot.ID)
	if err != nil || len(bindings) != 1 {
		t.Fatalf("binding lookup: %v", err)
	}
	if _, err := f.connSvc.IngestEvent(t.Context(), bindings[0], []byte(`{"id":"completed-lifecycle","kind":"build.done","data":{}}`)); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{timer["timer_id"].(string): "archived", standalone["timer_id"].(string): "active"} {
		s, err := f.schedEng.Get(t.Context(), id)
		if err != nil || s.Status != want {
			t.Errorf("timer status: %+v %v", s, err)
		}
	}
	job := requireExpansionOK(t, f.call(t, "job-lifecycle", "work_manage", paArgs{"action": "create", "title": "Review"}))["job_id"]
	requireExpansionOK(t, f.call(t, "cancel-lifecycle", "work_manage", paArgs{"action": "cancel", "job_id": job}))
	requireExpansionOK(t, f.call(t, "cancel-lifecycle-again", "work_manage", paArgs{"action": "cancel", "job_id": job}))
}
