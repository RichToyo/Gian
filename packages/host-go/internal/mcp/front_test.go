package mcp_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
)

func TestFrontRespondWireAnnotations(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "http://localhost/mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"tools/list","id":1}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer test")
	rec := httptest.NewRecorder()
	mcp.FrontHandler(req.Host, "Bearer test", nil).ServeHTTP(rec, req)
	var reply struct {
		Result struct {
			Tools []struct {
				Name        string
				Annotations map[string]bool
			}
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil || len(reply.Result.Tools) != 1 || reply.Result.Tools[0].Name != "pa_front_respond" {
		t.Fatalf("unexpected front tools: %s", rec.Body)
	}
	hints := reply.Result.Tools[0].Annotations
	for key, want := range map[string]bool{
		"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false,
	} {
		if got, ok := hints[key]; !ok || got != want {
			t.Errorf("expected explicit %s=%t, got %v", key, want, hints)
		}
	}
}
