package connector

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestHTTPAndSSEProbeResolvedHeadersAndRedaction(t *testing.T) {
	for _, transport := range []string{"streamable-http", "sse"} {
		t.Run(transport, func(t *testing.T) {
			svc, _, _ := headerService(t)
			const secret = "fixture-probe-secret"
			messages := make(chan string, 8)
			var requests atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				if r.Header.Get("Authorization") != secret || r.Header.Get("X-Region") != "west" {
					http.Error(w, "missing headers", 401)
					return
				}
				if r.Method == "GET" {
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprint(w, "event: endpoint\ndata: /messages\n\n")
					w.(http.Flusher).Flush()
					for {
						select {
						case msg := <-messages:
							fmt.Fprintf(w, "event: message\ndata: %s\n\n", msg)
							w.(http.Flusher).Flush()
						case <-r.Context().Done():
							return
						}
					}
				}
				if r.Method == "DELETE" {
					w.WriteHeader(204)
					return
				}
				var req probeRequest
				if json.NewDecoder(r.Body).Decode(&req) != nil {
					http.Error(w, "bad request", 400)
					return
				}
				if req.ID == "" {
					w.WriteHeader(202)
					return
				}
				result := `{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}}`
				if req.Method == "tools/list" {
					result = `{"tools":[{"name":"lookup","description":"` + secret + `","inputSchema":{"type":"object"}}]}`
				}
				msg := fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"result":%s}`, req.ID, result)
				if transport == "sse" {
					messages <- msg
					w.WriteHeader(202)
				} else {
					w.Header().Set("Content-Type", "application/json")
					fmt.Fprint(w, msg)
				}
			}))
			defer srv.Close()
			c, err := svc.CreateExternalConnectorWithSecrets(t.Context(), ExternalConnectorInput{ExternalConnector: ExternalConnector{Name: "Probe", Transport: transport, URL: srv.URL, Enabled: true, Headers: map[string]string{"X-Region": "west"}}, SecretHeaders: map[string]string{"Authorization": secret}})
			if err != nil {
				t.Fatal(err)
			}
			result, err := svc.TestExternalConnector(t.Context(), c.ID)
			raw, _ := json.Marshal(result)
			if err != nil || !result.OK || len(result.Tools) != 1 || strings.Contains(string(raw), secret) || requests.Load() < 3 {
				t.Fatalf("probe failed or leaked metadata: status=%s reason=%s err=%v", result.Status, result.Reason, err)
			}
		})
	}
}
func TestSSEEndpointCannotRedirectCredentials(t *testing.T) {
	var cross atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { cross.Add(1) }))
	defer target.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "event: endpoint\ndata: %s/messages\n\n", target.URL)
	}))
	defer source.Close()
	if _, err := probeSSE(t.Context(), source.URL, true, map[string]string{"Authorization": "fixture-private"}); err == nil {
		t.Fatal("cross-origin endpoint accepted")
	}
	if cross.Load() != 0 {
		t.Fatal("credentials forwarded to another origin")
	}
	redirect := httptest.NewServer(http.RedirectHandler(target.URL, 302))
	defer redirect.Close()
	if _, err := probeHTTP(t.Context(), redirect.URL, true, map[string]string{"Authorization": "fixture-private"}); err == nil || cross.Load() != 0 {
		t.Fatal("credential redirect followed")
	}
}

func TestHTTPAndSSEProbeMissingKeychainSecretNamesServerWithoutLeakingSecrets(t *testing.T) {
	for _, transport := range []string{"streamable-http", "sse"} {
		t.Run(transport, func(t *testing.T) {
			svc, db, _ := headerService(t)
			const secret = "fixture-billing-secret-token-123"
			c, err := svc.CreateExternalConnectorWithSecrets(t.Context(), ExternalConnectorInput{
				ExternalConnector: ExternalConnector{
					ID:        "billing-mcp",
					Name:      "Billing MCP",
					Transport: transport,
					URL:       "https://billing.example.test/mcp",
					Enabled:   true,
					Headers:   map[string]string{"X-Region": "west"},
				},
				SecretHeaders: map[string]string{"Authorization": secret},
			})
			if err != nil {
				t.Fatal(err)
			}
			// Point the stored secret ref to a missing Keychain entry.
			if _, err := db.Writer().Exec(`UPDATE mcp_servers SET stdio_json=? WHERE id=?`,
				`{"headers":{"X-Region":"west"},"secret_header_refs":{"Authorization":"missing-keychain-ref"}}`, c.ID); err != nil {
				t.Fatal(err)
			}

			health, err := svc.CheckExternalHealth(t.Context(), c.ID)
			if err != nil {
				t.Fatalf("CheckExternalHealth error: %v", err)
			}
			rawHealth, _ := json.Marshal(health)
			if health.Status != "unhealthy" || health.Reason != "secret_unavailable" {
				t.Fatalf("unexpected health response: %+v", health)
			}
			if !strings.Contains(health.Detail, "Billing MCP") || !strings.Contains(health.Detail, "billing-mcp") {
				t.Fatalf("expected health detail to name server, got: %q", health.Detail)
			}
			if strings.Contains(string(rawHealth), secret) {
				t.Fatalf("secret value leaked in health response: %s", string(rawHealth))
			}

			testRes, err := svc.TestExternalConnector(t.Context(), c.ID)
			if err != nil {
				t.Fatalf("TestExternalConnector error: %v", err)
			}
			rawTest, _ := json.Marshal(testRes)
			if testRes.OK || testRes.Status != "unhealthy" || testRes.Reason != "secret_unavailable" {
				t.Fatalf("unexpected test response: %+v", testRes)
			}
			if !strings.Contains(testRes.Detail, "Billing MCP") || !strings.Contains(testRes.Detail, "billing-mcp") {
				t.Fatalf("expected test detail to name server, got: %q", testRes.Detail)
			}
			if strings.Contains(string(rawTest), secret) {
				t.Fatalf("secret value leaked in test response: %s", string(rawTest))
			}
		})
	}
}
