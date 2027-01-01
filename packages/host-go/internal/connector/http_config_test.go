package connector

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/testkeychain"
)

func headerService(t *testing.T) (*Service, *sqlite.DB, *agentlaunch.KeychainSecretStore) {
	t.Helper()
	if !testkeychain.Enabled() {
		t.Fatal("tests require the process-local Keychain double")
	}
	dir := t.TempDir()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(dir, "test.db")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	secrets := agentlaunch.NewKeychainSecretStore(dir)
	svc, err := NewService(ServiceOptions{DB: db, DataDir: dir, StdioSecrets: secrets})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.CloseStdio)
	return svc, db, secrets
}

func TestHTTPHeaderKeychainLifecycle(t *testing.T) {
	for _, transport := range []string{"streamable-http", "sse"} {
		t.Run(transport, func(t *testing.T) {
			svc, db, secrets := headerService(t)
			const first = "fixture-header-one<&"
			const second = "fixture-header-two"
			in := ExternalConnectorInput{ExternalConnector: ExternalConnector{ID: "remote", Name: "Remote", Transport: transport, URL: "https://example.test/mcp", Enabled: true, Headers: map[string]string{"X-Region": "west"}}, SecretHeaders: map[string]string{"Authorization": first}}
			c, err := svc.CreateExternalConnectorWithSecrets(t.Context(), in)
			if err != nil {
				t.Fatal(err)
			}
			ref := c.secretHeaderRefs["Authorization"]
			read := func() string {
				var raw string
				if err := db.Reader().QueryRow("SELECT stdio_json FROM mcp_servers WHERE id='remote'").Scan(&raw); err != nil {
					t.Fatal(err)
				}
				return raw
			}
			check := func() {
				mux := http.NewServeMux()
				svc.RegisterRoutes(mux)
				for _, path := range []string{"/api/connectors", "/api/connectors/remote"} {
					rec := httptest.NewRecorder()
					mux.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
					body := rec.Body.String()
					if rec.Code != 200 || strings.Contains(body, first) || strings.Contains(body, second) || strings.Contains(body, "secret_header_refs") || strings.Contains(body, ref) || strings.Contains(body, `"secret_headers"`) {
						t.Fatal("unsafe GET response")
					}
					if !strings.Contains(body, `"secret_header_keys":["Authorization"]`) {
						t.Fatal("missing secret metadata")
					}
				}
				if strings.Contains(read(), first) || strings.Contains(read(), second) {
					t.Fatal("SQLite contains a secret header")
				}
			}
			check()
			headers, err := ResolveHTTPHeaders(t.Context(), read(), secrets)
			if err != nil || headers["Authorization"] != first || headers["X-Region"] != "west" {
				t.Fatal("runtime headers missing")
			}
			for _, patch := range []map[string]any{{"headers": map[string]string{"X-Copy": first}}, {"description": first}, {"secret_headers": map[string]string{"Authorization": second}, "headers": map[string]string{"X-Copy": first}}, {"secret_header_keys": []string{}, "headers": map[string]string{"X-Copy": first}}, {"headers": map[string]string{"Authorization": "plain"}}, {"headers": map[string]string{"X-Test": "x\r\nInjected: yes"}}, {"headers": map[string]string{"Host": "other"}}, {"headers": map[string]string{"X-Test": "a", "x-test": "b"}}, {"secret_header_keys": []string{"Missing"}}, {"secret_headers": map[string]string{"Cookie": "bad\nvalue"}}, {"url": "https://user:password@example.test"}} {
				if _, err := svc.UpdateExternalConnector(t.Context(), c.ID, patch); !errors.Is(err, ErrInvalidArgument) {
					t.Fatal("unsafe update accepted")
				}
			}
			c, err = svc.UpdateExternalConnector(t.Context(), c.ID, map[string]any{"secret_headers": map[string]string{"Authorization": second}})
			if err != nil {
				t.Fatal(err)
			}
			if _, ok, _ := secrets.Get(t.Context(), ref, "Authorization"); ok {
				t.Fatal("rotated secret retained")
			}
			ref = c.secretHeaderRefs["Authorization"]
			check()
			// Failed SQL writes retire staged values and preserve committed references.
			db.Writer().Exec(`CREATE TRIGGER fail_header_update BEFORE UPDATE ON mcp_servers BEGIN SELECT RAISE(ABORT,'fixture'); END`)
			if _, err = svc.UpdateExternalConnector(t.Context(), c.ID, map[string]any{"secret_headers": map[string]string{"Authorization": first}}); err == nil {
				t.Fatal("expected SQL failure")
			}
			if value, ok, _ := secrets.Get(t.Context(), ref, "Authorization"); !ok || value != second {
				t.Fatal("committed secret lost")
			}
			db.Writer().Exec("DROP TRIGGER fail_header_update")
			c, err = svc.UpdateExternalConnector(t.Context(), c.ID, map[string]any{"headers": map[string]string{}, "secret_header_keys": []string{}})
			if err != nil {
				t.Fatal(err)
			}
			if len(c.Headers)+len(c.SecretHeaderKeys) != 0 {
				t.Fatal("header removal failed")
			}
			if _, ok, _ := secrets.Get(t.Context(), ref, "Authorization"); ok {
				t.Fatal("removed secret retained")
			}
			c, err = svc.UpdateExternalConnector(t.Context(), c.ID, map[string]any{"secret_headers": map[string]string{"Authorization": second}})
			if err != nil {
				t.Fatal(err)
			}
			ref = c.secretHeaderRefs["Authorization"]
			if err = svc.DeleteExternalConnector(t.Context(), c.ID); err != nil {
				t.Fatal(err)
			}
			if _, ok, _ := secrets.Get(t.Context(), ref, "Authorization"); ok {
				t.Fatal("deleted server secret retained")
			}
		})
	}
}

func TestHTTPHeadersFailClosedWithoutKeychain(t *testing.T) {
	_, err := ResolveHTTPHeaders(context.Background(), `{"secret_header_refs":{"Authorization":"missing"}}`, nil)
	if err == nil {
		t.Fatal("unavailable secret silently omitted")
	}
}

func TestStdioToolNamesKeepReadableIdentity(t *testing.T) {
	names := []string{"get_weather", "get weather", "get.weather", strings.Repeat("long_tool", 20), strings.Repeat("long_tool", 20) + "other"}
	p := &stdioProcess{}
	for _, name := range names {
		p.tools = append(p.tools, mcpTool{ToolSummary: ToolSummary{Name: name}, InputSchema: json.RawMessage(`{"type":"object"}`)})
	}
	seen := map[string]bool{}
	valid := regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	for _, id := range []string{"one", "two"} {
		for _, tool := range p.publicTools(id) {
			if !valid.MatchString(tool.Name) || len(tool.Name) > 48 || seen[tool.Name] {
				t.Fatalf("invalid or colliding name %s", tool.Name)
			}
			seen[tool.Name] = true
			if strings.Contains(tool.original, "get") && !strings.Contains(tool.Name, "get_weather") {
				t.Fatal("lost readable name")
			}
		}
	}
	if len(seen) != 2*len(names) {
		t.Fatal("distinct tools suppressed")
	}
}
