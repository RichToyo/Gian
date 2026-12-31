package mcp_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
)

var (
	antigravityRelayTokenRe  = regexp.MustCompile(`^gian_mcp_v1\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$`)
	antigravityRelayBearerRe = regexp.MustCompile(`^Bearer gian_mcp_v1\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$`)
)

func TestFrontRespondWireAnnotations(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "http://localhost/internal/mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"tools/list","id":1}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer test")
	rec := httptest.NewRecorder()
	mcp.FrontHandler(req.Host, "Bearer test", nil).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /internal/mcp, got %d: %s", rec.Code, rec.Body)
	}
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

func TestFrontTokenMatchesAntigravityRelayContract(t *testing.T) {
	seen := make(map[string]struct{}, 8)
	for i := range 8 {
		tok, err := mcp.FrontToken()
		if err != nil {
			t.Fatalf("call %d: FrontToken returned error: %v", i, err)
		}
		if tok == "" {
			t.Fatalf("call %d: FrontToken returned empty token", i)
		}
		if !antigravityRelayTokenRe.MatchString(tok) {
			t.Fatalf("call %d: FrontToken %q does not match Antigravity relay token regex", i, tok)
		}
		bearer := "Bearer " + tok
		if !antigravityRelayBearerRe.MatchString(bearer) {
			t.Fatalf("call %d: bearer %q does not match Antigravity relay bearer regex", i, bearer)
		}
		if _, dup := seen[tok]; dup {
			t.Fatalf("call %d: FrontToken returned duplicate token", i)
		}
		seen[tok] = struct{}{}
	}
}

func TestFrontHandlerInternalMCPPathValidation(t *testing.T) {
	tok, err := mcp.FrontToken()
	if err != nil {
		t.Fatalf("FrontToken: %v", err)
	}
	bearer := "Bearer " + tok
	handler := mcp.FrontHandler("127.0.0.1:43210", bearer, nil)
	const body = `{"jsonrpc":"2.0","method":"ping","id":1}`

	newReq := func(path, auth string) *http.Request {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:43210"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		return req
	}

	t.Run("accepts_internal_mcp_with_valid_bearer", func(t *testing.T) {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, newReq("/internal/mcp", bearer))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 on /internal/mcp, got %d: %s", rec.Code, rec.Body)
		}
	})

	for _, badPath := range []string{"/mcp", "/", "/internal/mcp/extra", "/api/mcp"} {
		t.Run("rejects_path_"+strings.Trim(strings.ReplaceAll(badPath, "/", "_"), "_"), func(t *testing.T) {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, newReq(badPath, bearer))
			if rec.Code != http.StatusForbidden {
				t.Fatalf("expected 403 for path %q, got %d", badPath, rec.Code)
			}
		})
	}

	t.Run("rejects_invalid_bearer_on_internal_mcp", func(t *testing.T) {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, newReq("/internal/mcp", "Bearer wrong"))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for wrong bearer, got %d", rec.Code)
		}
	})
}
