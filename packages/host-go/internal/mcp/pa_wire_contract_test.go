package mcp

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

// Check serialized keys so a missing false value cannot pass as a Go zero value.
func TestPAWireNamesAndAnnotations(t *testing.T) {
	valid := regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	check := func(raw []byte) {
		t.Helper()
		var tool struct {
			Name        string
			Annotations map[string]any
		}
		if err := json.Unmarshal(raw, &tool); err != nil {
			t.Fatal(err)
		}
		if !valid.MatchString(tool.Name) {
			t.Errorf("invalid PA tool name %q", tool.Name)
		}
		for _, key := range []string{"destructiveHint", "openWorldHint"} {
			if tool.Annotations[key] != false {
				t.Errorf("%s must explicitly set %s to false", tool.Name, key)
			}
		}
	}
	req := httptest.NewRequest(http.MethodPost, "http://localhost/internal/mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"tools/list","id":1}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer test")
	rec := httptest.NewRecorder()
	FrontHandler(req.Host, "Bearer test", nil).ServeHTTP(rec, req)
	var front struct {
		Result struct{ Tools []json.RawMessage }
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &front); err != nil || len(front.Result.Tools) != 1 {
		t.Fatalf("unexpected front discovery: %s", rec.Body)
	}
	check(front.Result.Tools[0])
	actor := Actor{Grants: PABotToolGrants(true)}
	tools := []ToolDefinition{buildCallTool(botCall, actor.Grants)}
	for _, spec := range paTools {
		def, ok := spec.definition(actor)
		if !ok {
			t.Fatalf("missing PA tool %s", spec.name)
		}
		tools = append(tools, def)
	}
	if len(tools) != 18 {
		t.Fatalf("expected 17 typed tools and one fallback, got %d", len(tools))
	}
	for _, tool := range tools {
		raw, err := json.Marshal(tool)
		if err != nil {
			t.Fatal(err)
		}
		check(raw)
	}
}
