package connector_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
)

const webAnswers = "../../../web/test/fixtures/connector-host-answers.json"

var (
	anyTime     = regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z`)
	anyDuration = regexp.MustCompile(`"(duration_ms|latency_ms)": \d+`)
	anyUUID     = regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)
	anyPort     = regexp.MustCompile(`127\.0\.0\.1:\d+`)
)

// The web page is tested with what the Host really answers: this writes it down
// (GIAN_WRITE_FIXTURES=1) and fails when the Host says something else.
func TestAnswersTheWebPageIsTestedWith(t *testing.T) {
	svc, _, _, db, dir, botID, socket := setupConnectorEnv(t)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	svc.RegisterIngressRoutes(mux)
	t.Setenv("PROBE_ALLOWED", fakeSecret)
	// The fixture command wants them, and not every shell has them.
	t.Setenv("LANG", "C")
	t.Setenv("USER", "tester")

	mcp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req fixtureRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%q,"result":%s}`, req.ID, fakeInit)
		case "tools/list":
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%q,"result":{"tools":[{"name":"search","description":"Searches the notes"},{"name":"read"}]}}`, req.ID)
		default:
			w.WriteHeader(http.StatusAccepted)
		}
	}))
	defer mcp.Close()
	signIn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "", http.StatusUnauthorized) }))
	defer signIn.Close()
	untrusted := httptest.NewUnstartedServer(http.NotFoundHandler())
	untrusted.Config.ErrorLog = log.New(io.Discard, "", 0)
	untrusted.StartTLS()
	defer untrusted.Close()
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()

	command := func(name string, args ...string) connector.ExternalConnector {
		return connector.ExternalConnector{Transport: "stdio", Command: name, Args: args}
	}
	at := func(url string) connector.ExternalConnector {
		return connector.ExternalConnector{Transport: "streamable-http", URL: url}
	}
	works := command(os.Args[0], helperArgs("ok", t.TempDir())...)
	works.EnvKeys = []string{"PROBE_ALLOWED", "PROBE_NOT_SET"}
	off := at(mcp.URL)
	answers := map[string]json.RawMessage{}
	for _, tc := range []struct {
		name, ask string
		c         connector.ExternalConnector
		disabled  bool
	}{
		{name: "health_command", ask: "health", c: works},
		{name: "test_command", ask: "test", c: works},
		{name: "health_command_missing", ask: "health", c: command("no-such-command-here")},
		{name: "test_command_exited", ask: "test", c: command("/bin/sh", "-c", "exit 3")},
		{name: "health_http", ask: "health", c: at(mcp.URL)},
		{name: "test_http", ask: "test", c: at(mcp.URL)},
		{name: "health_http_refused", ask: "health", c: at(gone.URL)},
		{name: "health_http_sign_in", ask: "health", c: at(signIn.URL)},
		{name: "health_http_certificate", ask: "health", c: at(untrusted.URL)},
		{name: "health_http_misconfigured", ask: "health", c: at("ftp://files.example.test")},
		{name: "health_disabled", ask: "health", c: off, disabled: true},
	} {
		tc.c.Name, tc.c.Enabled = "Fixture", true
		legacyURL := ""
		if tc.name == "health_http_misconfigured" {
			legacyURL = tc.c.URL
			tc.c.URL = mcp.URL
		}
		c, err := svc.CreateExternalConnector(t.Context(), tc.c)
		if err != nil {
			t.Fatal(tc.name, err)
		}
		if legacyURL != "" {
			if _, err := db.Writer().Exec("UPDATE mcp_servers SET url=? WHERE id=?", legacyURL, c.ID); err != nil {
				t.Fatal(err)
			}
		}
		if tc.disabled {
			managementJSON(t, mux, "PATCH", "/api/connectors/"+c.ID, `{"enabled":false}`, 200, nil)
		}
		answers[tc.name] = json.RawMessage(managementJSON(t, mux, "POST", "/api/connectors/"+c.ID+"/"+tc.ask, "", 200, nil))
	}

	var bound connector.ProvisionResult
	created := managementJSON(t, mux, "POST", "/api/pa/bots/"+botID+"/connectors", `{"name":"Build monitor","description":"Build status","icon":"bell","wake":true}`, 201, &bound)
	// Where a new connector's commands stand; the token is only in these two.
	issued := func(name, token, answer string) {
		if token == "" || !strings.Contains(answer, token) {
			t.Fatal("no token in", name)
		}
		answers[name] = json.RawMessage(strings.ReplaceAll(answer, token, "pa1_made-up"))
	}
	send := func(body string) {
		req := httptest.NewRequest("POST", "/integrations/pa/events", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+bound.Token)
		mux.ServeHTTP(httptest.NewRecorder(), req)
	}
	issued("created", bound.Token, created)
	send(`{"id":"beat-1","kind":"heartbeat"}`)
	send(`{"id":"build-1","kind":"build.done","data":{"summary":"Build finished"}}`)
	send(`{"id":"build-1","kind":"build.done","data":{"summary":"Build finished"}}`)
	managementJSON(t, mux, "PATCH", "/api/pa/bots/"+botID+"/connectors/"+bound.Binding.ID, `{"wake":false}`, 200, nil)
	send(`{"id":"build-2","kind":"build.done","data":{"summary":"Build finished"}}`)
	send(`{"id":"build-3","kind":"build.done","data":"Build finished"}`)
	answers["inbound"] = json.RawMessage(managementJSON(t, mux, "GET", "/api/pa/bots/"+botID+"/connectors", "", 200, nil))
	var again connector.ProvisionResult
	rotated := managementJSON(t, mux, "POST", "/api/pa/bots/"+botID+"/connectors/"+bound.Binding.ID+"/rotate", "{}", 200, &again)
	issued("rotated", again.Token, rotated)

	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(answers); err != nil {
		t.Fatal(err)
	}
	// The legacy web fixture ignores these additive fields. Host lifecycle tests assert them.
	got := regexp.MustCompile(`(?m)^[ \t]*"(?:expires_at|max_events|accepted_events|remaining_events|remaining_seconds|revocation_reason)": [^\n]*\n`).ReplaceAllString(out.String(), "")
	if strings.Contains(got, bound.Token) || strings.Contains(got, again.Token) || strings.Contains(got, fakeSecret) {
		t.Fatal("a secret is in the answers")
	}
	for from, to := range map[string]string{os.Args[0]: "/opt/tools/search-mcp", socket: "/data/gian test/run/gian-tool-v1.sock", dir: "/data/gian test", botID: "bot-1"} {
		got = strings.ReplaceAll(got, from, to)
	}
	got = anyTime.ReplaceAllString(got, "2026-12-25T12:00:00Z")
	got = anyDuration.ReplaceAllString(got, `"$1": 12`)
	got = anyUUID.ReplaceAllString(got, "id")
	got = anyPort.ReplaceAllString(got, "tools.example.test")
	if os.Getenv("GIAN_WRITE_FIXTURES") == "1" {
		if err := os.WriteFile(webAnswers, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(webAnswers)
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		t.Fatalf("the Host answers something else than %s has; write it again with GIAN_WRITE_FIXTURES=1:\n%s", webAnswers, got)
	}
}
