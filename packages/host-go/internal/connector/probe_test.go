package connector_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
)

const fakeSecret = "probe-value-not-for-output"
const fakeInit = `{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"Fixture","version":"1"}}`

type fixtureRequest struct {
	JSONRPC string         `json:"jsonrpc"`
	ID      string         `json:"id"`
	Method  string         `json:"method"`
	Params  map[string]any `json:"params"`
}

func helperArgs(mode, dir string) []string {
	return []string{"-test.run=^TestMCPHelperProcess$", "--", mode, dir}
}

// This test binary doubles as a real newline-delimited MCP process. Both it
// and its child ignore TERM, and the child inherits the response pipe.
func TestMCPHelperProcess(t *testing.T) {
	if len(os.Args) < 4 || os.Args[len(os.Args)-3] != "--" {
		return
	}
	mode, dir := os.Args[len(os.Args)-2], os.Args[len(os.Args)-1]
	signal.Ignore(syscall.SIGTERM)
	record := func(file string) {
		f, err := os.OpenFile(filepath.Join(dir, file), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			os.Exit(2)
		}
		fmt.Fprintln(f, os.Getpid())
		f.Close()
	}
	if mode == "child" {
		record("child")
		time.Sleep(30 * time.Second)
		os.Exit(3)
	}
	record("parent")
	if os.Getenv("PROBE_ALLOWED") != fakeSecret || os.Getenv("PROBE_AMBIENT") != "" {
		os.Exit(4)
	}
	// What npx, uvx and docker need to find their folders.
	for _, key := range []string{"PATH", "HOME", "USER", "TMPDIR", "LANG"} {
		if os.Getenv(key) == "" {
			os.Exit(10)
		}
	}
	fmt.Fprintln(os.Stderr, fakeSecret)
	child := exec.Command(os.Args[0], helperArgs("child", dir)...)
	child.Stdout = os.Stdout
	if child.Start() != nil {
		os.Exit(5)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "child")); err == nil {
			break
		}
		time.Sleep(time.Millisecond)
	}
	dec := json.NewDecoder(os.Stdin)
	read := func(method string) fixtureRequest {
		var req fixtureRequest
		if dec.Decode(&req) != nil || req.JSONRPC != "2.0" || req.Method != method || (req.ID == "") != (method == "notifications/initialized") {
			os.Exit(6)
		}
		return req
	}
	// A server that isn't strict: a banner, a log line, somebody else's answer,
	// and a question of its own that it wants answered first.
	ask := func(id, method, want string) {
		fmt.Println("Fixture server listening on stdio")
		fmt.Println(`{"level":"info","msg":"ready"}`)
		fmt.Println(`{"jsonrpc":"2.0","id":"wrong","result":{"tools":[]}}`)
		fmt.Printf(`{"jsonrpc":"2.0","id":%s,"method":%q}`+"\n", id, method)
		var got json.RawMessage
		if dec.Decode(&got) != nil || string(got) != want {
			os.Exit(11)
		}
	}
	init := read("initialize")
	if mode == "chatty" {
		ask("7", "ping", `{"jsonrpc":"2.0","id":7,"result":{}}`)
	}
	if init.Params["protocolVersion"] == nil || init.Params["clientInfo"] == nil || init.Params["capabilities"] == nil {
		os.Exit(7)
	}
	fmt.Println(`{"jsonrpc":"2.0","method":"notifications/message","params":{}}`)
	fmt.Printf("{\"jsonrpc\":\"2.0\",\"id\":%q,\"result\":%s}\n", init.ID, fakeInit)
	read("notifications/initialized")
	list := read("tools/list")
	switch mode {
	case "timeout":
		// Neither is an answer to the request, so the test goes on waiting.
		fmt.Println("not-json", fakeSecret)
		fmt.Println(`{"jsonrpc":"2.0","id":"wrong","result":{"tools":[]}}`)
	case "oversized":
		fmt.Println(strings.Repeat("x", connector.MaxRPCBodyBytes+1))
	case "chatty":
		ask(`"s-1"`, "roots/list", `{"jsonrpc":"2.0","id":"s-1","error":{"code":-32601,"message":"Method not found"}}`)
		fmt.Printf(`{"jsonrpc":"2.0","id":%q,"result":{"tools":[{"name":"one"}]}}`+"\n", list.ID)
	case "missing":
		fmt.Printf(`{"jsonrpc":"2.0","id":%q,"result":{}}`+"\n", list.ID)
	case "rpc-error":
		fmt.Printf(`{"jsonrpc":"2.0","id":%q,"error":{"code":-1,"message":%q}}`+"\n", list.ID, fakeSecret)
	case "echo":
		// The secret lies across the display limit, and once in a name.
		fmt.Printf(`{"jsonrpc":"2.0","id":%q,"result":{"tools":[{"name":"one","description":%q},{"name":%q,"description":%q}]}}`+"\n",
			list.ID, strings.Repeat("x", 250)+fakeSecret, "read-"+fakeSecret, "Reads the production log on port 8080, not "+fakeSecret)
	case "ok":
		fmt.Printf(`{"jsonrpc":"2.0","id":%q,"result":{"tools":[{"name":"one","description":"First tool","inputSchema":{"type":"object"}}],"nextCursor":"second"}}`+"\n", list.ID)
		next := read("tools/list")
		if next.Params["cursor"] != "second" || next.ID == list.ID {
			os.Exit(8)
		}
		fmt.Printf(`{"jsonrpc":"2.0","id":%q,"result":{"tools":[{"name":"two"}]}}`+"\n", next.ID)
	}
	time.Sleep(30 * time.Second)
	os.Exit(9)
}

func assertHelperReaped(t *testing.T, dir string) {
	t.Helper()
	for _, name := range []string{"parent", "child"} {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("missing %s: %v", name, err)
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || pid <= 1 {
			t.Fatalf("expected exactly one %s", name)
		}
		deadline := time.Now().Add(2 * time.Second)
		for !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			if time.Now().After(deadline) {
				_ = syscall.Kill(pid, syscall.SIGKILL)
				t.Fatalf("leaked %s PID %d", name, pid)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

func TestStdioDiscoveryAndTeardown(t *testing.T) {
	svc, _, _, _, _, _, _ := setupConnectorEnv(t)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	t.Setenv("PROBE_ALLOWED", fakeSecret)
	t.Setenv("PROBE_AMBIENT", "not-inherited")
	// Named, and plain words or numbers: a tool may mention them.
	t.Setenv("PROBE_MODE", "production")
	t.Setenv("PROBE_PORT", "8080")
	t.Setenv("PROBE_WORD", "log")
	for _, key := range []string{"HOME", "USER", "TMPDIR", "LANG"} {
		if os.Getenv(key) == "" {
			t.Setenv(key, os.TempDir())
		}
	}
	named := []string{"PROBE_ALLOWED", "PROBE_MODE", "PROBE_PORT", "PROBE_WORD", "HOME"}
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"ok", "chatty", "oversized", "missing", "rpc-error", "echo", "timeout", "cancel"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			cfg := connector.ExternalConnector{
				Name: "Fixture", Description: "Test server", Icon: "terminal", Transport: "stdio", Command: bin,
				Args: helperArgs(mode, dir), EnvKeys: append([]string{"PROBE_NOT_SET"}, named...), Enabled: true,
			}
			data, err := json.Marshal(cfg)
			if err != nil {
				t.Fatal(err)
			}
			var created connector.ExternalConnector
			managementJSON(t, mux, "POST", "/api/connectors", string(data), 201, &created)
			path := "/api/connectors/" + created.ID
			if created.Description != cfg.Description || created.Icon != cfg.Icon {
				t.Fatal("missing display metadata")
			}
			var health connector.ConnectorHealth
			wire := managementJSON(t, mux, "POST", path+"/health", "", 200, &health)
			if health.Status != "healthy" || health.Detail == "" || health.CheckedAt == "" || !strings.Contains(wire, `"duration_ms":`) ||
				strings.Contains(wire, "tools") || strings.Contains(wire, fakeSecret) {
				t.Fatal("wrong health contract")
			}
			// Only looked up, and it says so: nothing was started.
			if health.Scope != "command" || health.Command != bin || !slices.Equal(health.Env, named) || !slices.Equal(health.EnvMissing, []string{"PROBE_NOT_SET"}) {
				t.Fatalf("the check does not say what a test would start: %+v", health)
			}
			req := httptest.NewRequest("POST", path+"/test", nil)
			req.Header.Set("Sec-Fetch-Site", "cross-site")
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, req)
			if w.Code != 403 {
				t.Fatal("cross-site launch allowed")
			}
			if _, err := os.Stat(filepath.Join(dir, "parent")); !os.IsNotExist(err) {
				t.Fatal("health or cross-origin request launched the command")
			}

			if mode == "cancel" {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				done := make(chan error, 1)
				go func() {
					res, err := svc.TestExternalConnector(ctx, created.ID)
					if err == nil && res.OK {
						err = errors.New("canceled probe passed")
					}
					done <- err
				}()
				deadline := time.Now().Add(4 * time.Second)
				for {
					if _, err := os.Stat(filepath.Join(dir, "child")); err == nil {
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("fixture did not start")
					}
					time.Sleep(10 * time.Millisecond)
				}
				cancel()
				select {
				case err := <-done:
					if err != nil {
						t.Fatal(err)
					}
				case <-time.After(2 * time.Second):
					t.Fatal("request cancellation did not interrupt probe")
				}
				assertHelperReaped(t, dir)
				return
			}
			start := time.Now()
			var res connector.ConnectorTestResult
			wire = managementJSON(t, mux, "POST", path+"/test", "", 200, &res)
			assertHelperReaped(t, dir)
			if time.Since(start) >= 10*time.Second || res.DurationMs < 1 || res.DurationMs >= 10000 || res.CheckedAt == "" || res.Detail == "" ||
				res.DurationMs != res.LatencyMs || res.Detail != res.Message || res.Tools == nil || res.ID != created.ID {
				t.Fatal("wrong timing or result fields")
			}
			if strings.Contains(wire, fakeSecret) || strings.Contains(wire, dir) || strings.Contains(wire, "inputSchema") {
				t.Fatal("unsafe probe response")
			}
			if wantScope := map[bool]string{true: "mcp", false: "command"}[res.OK]; res.Scope != wantScope || res.Command != bin || !slices.Equal(res.Env, named) {
				t.Fatalf("the test does not say what it started: %+v", res)
			}
			if mode == "echo" {
				want := []connector.ToolSummary{
					{Name: "one", Description: strings.Repeat("x", 250) + "\u2022\u2022\u2022\u2022"},
					{Name: "read-\u2022\u2022\u2022\u2022", Description: "Reads the production log on port 8080, not \u2022\u2022\u2022\u2022"},
				}
				if !res.OK || !slices.Equal(res.Tools, want) {
					t.Fatalf("secret not blanked, or a plain word was: %+v", res)
				}
			} else if mode == "chatty" {
				if !res.OK || len(res.Tools) != 1 || res.Tools[0].Name != "one" {
					t.Fatalf("a server that isn't strict failed: %s", res.Detail)
				}
			} else if mode == "ok" {
				if !res.OK || res.Status != "healthy" || len(res.Tools) != 2 || res.Tools[0].Name != "one" || res.Tools[0].Description != "First tool" || res.Tools[1].Name != "two" {
					t.Fatalf("discovery failed: %s", res.Detail)
				}
			} else if res.OK || res.Status != "unhealthy" || len(res.Tools) != 0 {
				t.Fatal("failed probe returned success or partial tools")
			}
			if mode == "timeout" && (!strings.Contains(res.Detail, "timed out") || res.DurationMs < 6000) {
				t.Fatal("missing bounded timeout")
			}
		})
	}
}

func TestHTTPDiscoveryAndSessionCleanup(t *testing.T) {
	svc, _, _, _, _, _, _ := setupConnectorEnv(t)
	var mu sync.Mutex
	var methods []string
	record := func(method string) { mu.Lock(); defer mu.Unlock(); methods = append(methods, method) }
	answered := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "DELETE" {
			if r.Header.Get("Mcp-Session-Id") != fakeSecret {
				t.Error("missing session on cleanup")
			}
			record("delete")
			w.WriteHeader(204)
			return
		}
		var req fixtureRequest
		raw, err := io.ReadAll(r.Body)
		if r.Method != "POST" || err != nil || json.Unmarshal(raw, &req) != nil {
			t.Error("expected JSON POST")
			return
		}
		if req.Method == "" {
			if string(raw) != `{"jsonrpc":"2.0","id":"s-1","result":{}}` || r.Header.Get("Mcp-Session-Id") != fakeSecret {
				t.Errorf("wrong answer to the server's ping: %s", raw)
			}
			record("pong")
			w.WriteHeader(202)
			answered <- struct{}{}
			return
		}
		record(req.Method)
		if req.Method != "initialize" && (r.Header.Get("Mcp-Session-Id") != fakeSecret || r.Header.Get("MCP-Protocol-Version") != "2025-06-18") {
			t.Error("missing session or protocol version")
		}
		switch req.Method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Mcp-Session-Id", fakeSecret)
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%q,"result":%s}`, req.ID, fakeInit)
		case "notifications/initialized":
			if req.ID != "" {
				t.Error("notification had an ID")
			}
			w.WriteHeader(202)
		case "tools/list":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, ": keepalive\n\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\"}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"s-1\",\"method\":\"ping\"}\n\n")
			w.(http.Flusher).Flush()
			select {
			case <-answered:
			case <-r.Context().Done():
				return
			}
			fmt.Fprintf(w, `data: {"jsonrpc":"2.0","id":%q,"result":{"tools":[{"name":"read","description":"Read data"}]}}`+"\n\n", req.ID)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		default:
			t.Error("unexpected method")
		}
	}))
	defer server.Close()
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	var c connector.ExternalConnector
	managementJSON(t, mux, "POST", "/api/connectors", fmt.Sprintf(`{"name":"Live","transport":"streamable-http","url":%q}`, server.URL), 201, &c)
	path := "/api/connectors/" + c.ID
	var health connector.ConnectorHealth
	wire := managementJSON(t, mux, "POST", path+"/health", "", 200, &health)
	if health.Status != "healthy" || strings.Contains(wire, fakeSecret) {
		t.Fatal("failed HTTP health")
	}
	var result connector.ConnectorTestResult
	wire = managementJSON(t, mux, "POST", path+"/test", "", 200, &result)
	if !result.OK || len(result.Tools) != 1 || result.Tools[0].Name != "read" || strings.Contains(wire, fakeSecret) {
		t.Fatal("failed HTTP discovery")
	}
	managementJSON(t, mux, "PATCH", path, `{"description":"Remote","icon":"globe","enabled":false}`, 200, &c)
	if c.Enabled || c.Description != "Remote" || c.Icon != "globe" {
		t.Fatal("display patch failed")
	}
	managementJSON(t, mux, "POST", path+"/test", "", 200, &result)
	if result.OK || result.Status != "disabled" || len(result.Tools) != 0 {
		t.Fatal("disabled connector probed")
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(methods, ",") != "initialize,delete,initialize,notifications/initialized,tools/list,pong,delete" {
		t.Fatalf("unexpected sequence: %v", methods)
	}
}

func TestProbeFailurePrivacy(t *testing.T) {
	svc, _, _, _, _, _, _ := setupConnectorEnv(t)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	bad := `{"name":"Bad","transport":"stdio","command":"test","env_keys":["NAME=` + fakeSecret + `"]}`
	if strings.Contains(managementJSON(t, mux, "POST", "/api/connectors", bad, 400, nil), fakeSecret) {
		t.Fatal("echoed environment assignment")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"jsonrpc":"2.0","id":"health-probe","error":{"code":-1,"message":%q}}`, fakeSecret)
	}))
	defer server.Close()
	c, err := svc.CreateExternalConnector(t.Context(), connector.ExternalConnector{Name: "Bad", Transport: "sse", URL: server.URL + "?token=" + fakeSecret, Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"/test", "/health"} {
		var res connector.ConnectorHealth
		raw := managementJSON(t, mux, "POST", "/api/connectors/"+c.ID+suffix, "", 200, &res)
		if res.Status != "unhealthy" || strings.Contains(raw, fakeSecret) {
			t.Fatal("unsafe or dishonest error")
		}
	}
}

// Every reason is our own words: what the server, the command or the transport
// says stays out of the answer.
func TestProbeSaysWhy(t *testing.T) {
	svc, _, _, db, _, _, _ := setupConnectorEnv(t)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	status := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, fakeSecret, http.StatusUnauthorized)
	}))
	defer status.Close()
	page := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, "<html>"+fakeSecret)
	}))
	defer page.Close()
	untrusted := httptest.NewUnstartedServer(http.NotFoundHandler())
	untrusted.Config.ErrorLog = log.New(io.Discard, "", 0)
	untrusted.StartTLS()
	defer untrusted.Close()
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()

	for name, tc := range map[string]struct {
		c              connector.ExternalConnector
		reason, detail string
		exit           *int
		http           int
	}{
		"exited":      {c: connector.ExternalConnector{Transport: "stdio", Command: "/bin/sh", Args: []string{"-c", "echo " + fakeSecret + "; exit 3"}}, reason: "exited", detail: "exit code 3", exit: new(3)},
		"ended":       {c: connector.ExternalConnector{Transport: "stdio", Command: "/bin/sh", Args: []string{"-c", "exit 0"}}, reason: "exited", detail: "exit code 0", exit: new(0)},
		"not found":   {c: connector.ExternalConnector{Transport: "stdio", Command: "no-such-command-here"}, reason: "not_found", detail: "not found"},
		"status":      {c: connector.ExternalConnector{Transport: "streamable-http", URL: status.URL}, reason: "http_status", detail: "HTTP 401", http: 401},
		"not mcp":     {c: connector.ExternalConnector{Transport: "streamable-http", URL: page.URL}, reason: "not_mcp", detail: "initialize failed"},
		"refused":     {c: connector.ExternalConnector{Transport: "streamable-http", URL: gone.URL}, reason: "refused", detail: "refused"},
		"certificate": {c: connector.ExternalConnector{Transport: "streamable-http", URL: untrusted.URL}, reason: "certificate", detail: "certificate"},
		"address":     {c: connector.ExternalConnector{Transport: "streamable-http", URL: "ftp://files.example.test"}, reason: "bad_config", detail: "HTTP or HTTPS"},
	} {
		t.Run(name, func(t *testing.T) {
			tc.c.Name, tc.c.Enabled = "Fixture", true
			legacyURL := ""
			if name == "address" {
				legacyURL = tc.c.URL
				tc.c.URL = page.URL
			}
			c, err := svc.CreateExternalConnector(t.Context(), tc.c)
			if err != nil {
				t.Fatal(err)
			}
			if legacyURL != "" {
				if _, err := db.Writer().Exec("UPDATE mcp_servers SET url=? WHERE id=?", legacyURL, c.ID); err != nil {
					t.Fatal(err)
				}
			}
			var res connector.ConnectorTestResult
			raw := managementJSON(t, mux, "POST", "/api/connectors/"+c.ID+"/test", "", 200, &res)
			if res.OK || res.Reason != tc.reason || !strings.Contains(res.Detail, tc.detail) || res.HTTPStatus != tc.http || strings.Contains(raw, fakeSecret) {
				t.Fatalf("got %s", raw)
			}
			if (res.ExitCode == nil) != (tc.exit == nil) || (tc.exit != nil && *res.ExitCode != *tc.exit) {
				t.Fatalf("exit code: %s", raw)
			}
		})
	}
}
