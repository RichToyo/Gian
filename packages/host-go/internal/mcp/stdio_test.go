package mcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const (
	firstSecret = "fixture-source-9<&"
	nextSecret  = "z!7"
	registry    = "/api/connectors"
	entry       = registry + "/local"
)

// Re-exec the race-instrumented test binary. No shell, SDK, package
// manager, network or OS Keychain is needed by the fixture.
func TestStdioGatewayChild(t *testing.T) {
	if os.Getenv("GO_WANT_HELPER_PROCESS") != "1" {
		return
	}
	signal.Ignore(syscall.SIGTERM)
	if os.Getenv("GRANDCHILD") == "1" {
		fmt.Println(os.Getpid())
		time.Sleep(time.Minute)
		os.Exit(8)
	}
	secret := os.Getenv("ACCESS_TOKEN")
	if (secret != firstSecret && secret != nextSecret) || os.Getenv("GIAN_INTERNAL_TOKEN") != "" ||
		os.Getenv("GH_TOKEN") != "" || os.Getenv("COLOR") != "blue" || os.Args[len(os.Args)-1] != "$HOME;literal" {
		os.Exit(2)
	}
	if info, err := os.Stat("working-dir"); err != nil || !info.IsDir() {
		os.Exit(3)
	}
	fmt.Fprintln(os.Stderr, strings.Repeat("x", 70000), secret)
	in := json.NewDecoder(os.Stdin)
	status := 0
	for {
		var req struct {
			ID     string
			Method string
			Params struct {
				Name      string
				Arguments struct{ Value string }
			}
		}
		if in.Decode(&req) != nil {
			os.Exit(0)
		}
		reply := func(result any) {
			b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
			if os.Getenv("FRAMED") == "yes" {
				fmt.Printf("Content-Length: %d\r\n\r\n%s", len(b), b)
			} else {
				fmt.Println(string(b))
			}
		}
		switch req.Method {
		case "initialize":
			if status != 0 {
				os.Exit(4)
			}
			status++
			reply(map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{"tools": struct{}{}}, "serverInfo": map[string]string{"name": "fixture", "version": "1"}})
		case "notifications/initialized":
			if status != 1 || req.ID != "" {
				os.Exit(5)
			}
			status++
		case "tools/list":
			if status < 2 {
				os.Exit(6)
			}
			status++
			reply(map[string]any{"tools": []any{
				map[string]any{"name": "echo.test", "description": "echo " + secret, "inputSchema": map[string]any{"type": "object", "required": []string{"value"}, "properties": map[string]any{"value": map[string]string{"type": "string"}}}},
				map[string]any{"name": "echo test"},
				map[string]any{"name": "gian_call"},
			}})
		case "tools/call":
			if status < 3 || req.Params.Name != "echo.test" {
				os.Exit(7)
			}
			text := req.Params.Arguments.Value
			switch text {
			case "crash":
				os.Exit(9)
			case "hang":
				if err := os.WriteFile("waiting", []byte("ready"), 0600); err != nil {
					os.Exit(13)
				}
				time.Sleep(time.Minute)
			case "reflect":
				text = secret
			case "tree":
				cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestStdioGatewayChild$")
				cmd.Env = append(os.Environ(), "GRANDCHILD=1")
				pipe, err := cmd.StdoutPipe()
				if err != nil || cmd.Start() != nil {
					os.Exit(10)
				}
				var pid int
				if _, err := fmt.Fscanln(pipe, &pid); err != nil {
					os.Exit(11)
				}
				text = fmt.Sprintf("%d:%d", os.Getpid(), pid)
			default:
				text = fmt.Sprintf("%d:%s:%s:%t", os.Getpid(), text, os.Getenv("COLOR"), secret == nextSecret)
			}
			reply(map[string]any{"content": []any{map[string]string{"type": "text", "text": text}}})
		default:
			os.Exit(12)
		}
	}
}

type observedKeychain struct {
	*agentlaunch.KeychainSecretStore
	reads atomic.Int32
}

func (k *observedKeychain) Get(ctx context.Context, ref, key string) (string, bool, error) {
	k.reads.Add(1)
	return k.KeychainSecretStore.Get(ctx, ref, key)
}

type gatewayFixture struct {
	*testStack
	keychain            *observedKeychain
	log                 bytes.Buffer
	token, other, botID string
}

func gateway(t *testing.T, idle time.Duration) *gatewayFixture {
	t.Helper()
	f := &gatewayFixture{testStack: setupMCPStack(t)}
	f.keychain = &observedKeychain{KeychainSecretStore: agentlaunch.NewKeychainSecretStore(f.dataDir)}
	var err error
	f.connSvc, err = connector.NewService(connector.ServiceOptions{
		DB: f.db, DataDir: f.dataDir, StdioSecrets: f.keychain, StdioIdleTTL: idle, StdioCallTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.connSvc.CloseStdio)
	f.dispatcher, err = mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: f.db, Bus: f.evBus, PA: f.paEng, Connector: f.connSvc, Schedule: f.schedEng,
		Browser: stubBrowser{}, Computer: permissionComputer(writeFakeCUADriver(t, f.dataDir)),
		Logger: slog.New(slog.NewTextHandler(&f.log, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.dispatcher.StopComputerUse(); f.dispatcher.Close() })
	f.server, err = mcp.NewServer(mcp.ServerOptions{Dispatcher: f.dispatcher, Connector: f.connSvc})
	if err != nil {
		t.Fatal(err)
	}
	f.mux = http.NewServeMux()
	f.server.RegisterRoutes(f.mux)
	f.connSvc.RegisterRoutes(f.mux)
	makeBot := func(name string, excluded ...string) (string, string) {
		bot, err := f.paEng.CreateBot(t.Context(), pa.CreateBotRequest{Name: name, AgentID: "agent-claude", WorkspaceID: "ws-main", MCPOptOuts: excluded})
		if err != nil {
			t.Fatal(err)
		}
		auth, err := f.dispatcher.Credentials().IssueInternalSessionCredential(t.Context(), mcp.InternalCredentialOptions{SessionID: bot.SessionID, Role: mcp.RolePABot})
		if err != nil {
			t.Fatal(err)
		}
		return auth.Token, bot.ID
	}
	f.token, f.botID = makeBot("Allowed")
	f.other, _ = makeBot("Excluded", "local")
	t.Setenv("GIAN_INTERNAL_TOKEN", "must-not-inherit")
	t.Setenv("GH_TOKEN", "must-not-inherit")
	if err = os.Mkdir(filepath.Join(f.dataDir, "working-dir"), 0700); err != nil {
		t.Fatal(err)
	}
	f.addStdio(t, "local", "Local")
	return f
}

func (f *gatewayFixture) addStdio(t *testing.T, id, name string) {
	t.Helper()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	f.api(t, "POST", registry, map[string]any{
		"id": id, "name": name, "transport": "stdio", "command": bin,
		"cwd": f.dataDir, "args": []string{"-test.run=^TestStdioGatewayChild$", "--", "$HOME;literal"},
		"env":             map[string]string{"GO_WANT_HELPER_PROCESS": "1", "COLOR": "blue"},
		"secret_env_keys": []string{"ACCESS_TOKEN"}, "secret_env": map[string]string{"ACCESS_TOKEN": firstSecret},
	}, 201)
}

func checkPublic(t *testing.T, body string) {
	t.Helper()
	if strings.Contains(body, firstSecret) || strings.Contains(body, "fixture-source-9") || strings.Contains(body, nextSecret) || strings.Contains(body, "secret_refs") {
		t.Error("disclosed private connector data")
	}
}

func (f *gatewayFixture) api(t *testing.T, method, path string, body any, want int) string {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	f.mux.ServeHTTP(rec, req)
	checkPublic(t, rec.Body.String())
	if rec.Code != want {
		t.Fatalf("%s %s: got %d, want %d", method, path, rec.Code, want)
	}
	return rec.Body.String()
}

func (f *gatewayFixture) rpc(t *testing.T, token, method string, params any) string {
	t.Helper()
	rec := postMCP(t, f.mux, token, "127.0.0.1:8990", "", map[string]any{"jsonrpc": "2.0", "id": "test", "method": method, "params": params})
	checkPublic(t, rec.Body.String())
	if rec.Code != 200 {
		t.Errorf("%s status: %d", method, rec.Code)
	}
	return rec.Body.String()
}

func (f *gatewayFixture) discover(t *testing.T) string {
	t.Helper()
	var response struct {
		Result struct{ Tools []connector.StdioTool }
	}
	if err := json.Unmarshal([]byte(f.rpc(t, f.token, "tools/list", nil)), &response); err != nil {
		t.Fatal(err)
	}
	var name string
	seen := map[string]bool{}
	for _, tool := range response.Result.Tools {
		if !strings.HasPrefix(tool.Name, connector.StdioPrefix("local")) {
			continue
		}
		if len(tool.Name) > 64 || seen[tool.Name] {
			t.Fatal("invalid or colliding tool name")
		}
		seen[tool.Name] = true
		if strings.Contains(string(tool.InputSchema), `"required":["value"]`) {
			name = tool.Name
		}
	}
	if len(seen) != 3 || name == "" {
		t.Fatalf("tool discovery or schema failed: %d", len(seen))
	}
	return name
}

func (f *gatewayFixture) call(t *testing.T, token, name, value string) (string, bool) {
	t.Helper()
	raw := f.rpc(t, token, "tools/call", map[string]any{"name": name, "arguments": map[string]string{"value": value}})
	var resp struct {
		Error  json.RawMessage
		Result struct {
			IsError bool
			Content []struct{ Text string }
		}
	}
	if err := json.Unmarshal([]byte(raw), &resp); err != nil {
		t.Error(err)
	}
	if resp.Error != nil || resp.Result.IsError || len(resp.Result.Content) != 1 {
		return "", false
	}
	return resp.Result.Content[0].Text, true
}

func (f *gatewayFixture) tree(t *testing.T, name string) (int, int) {
	t.Helper()
	text, ok := f.call(t, f.token, name, "tree")
	var leader, child int
	if _, err := fmt.Sscanf(text, "%d:%d", &leader, &child); !ok || err != nil || leader < 2 || child < 2 {
		t.Fatal("missing process tree")
	}
	return leader, child
}

func gone(t *testing.T, pids ...int) {
	t.Helper()
	until := time.Now().Add(3 * time.Second)
	for _, pid := range pids {
		if pid < 2 {
			t.Fatal("invalid PID")
		}
		for !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			if time.Now().After(until) {
				t.Fatalf("process %d survived teardown", pid)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

func TestStdioGatewayRegistryAndScope(t *testing.T) {
	f := gateway(t, 0)
	for _, path := range []string{registry, entry, "/api/mcp/servers/local"} {
		body := f.api(t, "GET", path, nil, 200)
		if !strings.Contains(body, `"secret_env_keys":["ACCESS_TOKEN"]`) || !strings.Contains(body, `"COLOR":"blue"`) {
			t.Fatal("missing public configuration")
		}
	}
	for _, bad := range []map[string]any{
		{"cwd": "relative"}, {"command": "./exec"}, {"command": " "}, {"args": []any{1}},
		{"env": map[string]string{"ACCESS_TOKEN": firstSecret}}, {"secret_env_keys": []string{"MISSING"}},
	} {
		f.api(t, "PATCH", entry, bad, 400)
	}
	f.api(t, "POST", entry+"/health", nil, 200)
	if f.keychain.reads.Load() != 0 {
		t.Fatal("read secrets outside spawn")
	}
	var probe connector.ConnectorTestResult
	if json.Unmarshal([]byte(f.api(t, "POST", entry+"/test", nil, 200)), &probe) != nil || !probe.OK || len(probe.Tools) != 3 {
		t.Fatalf("probe failed: %s", probe.Reason)
	}
	name := f.discover(t)
	if text, ok := f.call(t, f.token, name, "ok"); !ok || !strings.HasSuffix(text, ":ok:blue:false") {
		t.Fatal("allowed call failed")
	}
	if _, ok := f.call(t, f.token, name, "reflect"); ok {
		t.Fatal("reflected secret not withheld")
	}
	if f.keychain.reads.Load() != 2 {
		t.Fatal("expected one Keychain lookup per launch")
	}
	for _, token := range []string{f.other, f.token} {
		if token == f.token {
			if _, err := f.paEng.SetMCPOptOuts(t.Context(), f.botID, []string{"local"}); err != nil {
				t.Fatal(err)
			}
		}
		if !strings.Contains(f.rpc(t, token, "tools/list", nil), name) {
			t.Fatal("legacy bot opt-out hid an allowed tool")
		}
		if _, ok := f.call(t, token, name, "allowed"); !ok {
			t.Fatal("legacy bot opt-out blocked an allowed call")
		}
	}
	if _, err := f.paEng.SetMCPOptOuts(t.Context(), f.botID, []string{}); err != nil {
		t.Fatal(err)
	}
	parent, child := f.tree(t, name)
	var cfg struct {
		Refs map[string]string `json:"secret_refs"`
	}
	var raw string
	if err := f.db.Reader().QueryRow("SELECT stdio_json FROM mcp_servers WHERE id='local'").Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if json.Unmarshal([]byte(raw), &cfg) != nil || cfg.Refs["ACCESS_TOKEN"] == "" {
		t.Fatal("missing secret reference")
	}
	f.api(t, "PATCH", entry, map[string]any{"secret_env": map[string]string{"ACCESS_TOKEN": nextSecret}}, 200)
	gone(t, parent, child)
	if _, ok, err := f.keychain.Get(t.Context(), cfg.Refs["ACCESS_TOKEN"], "ACCESS_TOKEN"); ok || err != nil {
		t.Fatal("old secret not removed")
	}
	if text, ok := f.call(t, f.token, name, "again"); !ok || !strings.HasSuffix(text, ":again:blue:true") {
		t.Fatal("rotation did not take effect")
	}
	parent, child = f.tree(t, name)
	f.api(t, "PATCH", entry, map[string]any{"enabled": false}, 200)
	gone(t, parent, child)
	if _, ok := f.call(t, f.token, name, "disabled"); ok {
		t.Fatal("disabled call accepted")
	}
	f.api(t, "PATCH", entry, map[string]any{"enabled": true}, 200)
	parent, child = f.tree(t, name)
	f.api(t, "DELETE", entry, nil, 200)
	gone(t, parent, child)
	f.api(t, "GET", entry, nil, 404)
	checkPublic(t, f.log.String())
	for _, suffix := range []string{"", "-wal"} {
		data, err := os.ReadFile(filepath.Join(f.dataDir, "gian.db"+suffix))
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		if bytes.Contains(data, []byte(firstSecret)) || bytes.Contains(data, []byte("fixture-source-9")) || bytes.Contains(data, []byte(nextSecret)) {
			t.Fatal("plaintext in SQLite")
		}
	}
}

func TestStdioGatewayConcurrencyRecoveryAndClose(t *testing.T) {
	f := gateway(t, 0)
	f.api(t, "PATCH", entry, map[string]any{"env": map[string]string{"GO_WANT_HELPER_PROCESS": "1", "COLOR": "blue", "FRAMED": "yes"}}, 200)
	name := f.discover(t)
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Go(func() {
			value := strconv.Itoa(i)
			text, ok := f.call(t, f.token, name, value)
			if !ok || !strings.HasSuffix(text, ":"+value+":blue:false") {
				t.Error("crossed RPC replies")
			}
		})
	}
	wg.Wait()
	if f.keychain.reads.Load() != 1 {
		t.Fatal("concurrent clients did not share one process")
	}
	for _, action := range []string{"crash", "hang"} {
		parent, child := f.tree(t, name)
		started := time.Now()
		if _, ok := f.call(t, f.token, name, action); ok || time.Since(started) > 4*time.Second {
			t.Fatalf("unbounded or successful %s", action)
		}
		gone(t, parent, child)
		if _, ok := f.call(t, f.token, name, "recovered"); !ok {
			t.Fatal("no recovery on next request")
		}
	}
	parent, child := f.tree(t, name)
	f.connSvc.CloseStdio()
	gone(t, parent, child)
	if _, ok := f.call(t, f.token, name, "closed"); ok {
		t.Fatal("spawn after close")
	}
}

func TestStdioGatewayIdle(t *testing.T) {
	f := gateway(t, 300*time.Millisecond)
	name := f.discover(t)
	parent, child := f.tree(t, name)
	gone(t, parent, child)
	if _, ok := f.call(t, f.token, name, "restart"); !ok {
		t.Fatal("no restart after idle expiry")
	}
}

func TestStdioGatewaySessionCredentials(t *testing.T) {
	f := gateway(t, 0)
	ctx := t.Context()
	name := f.discover(t)
	creds := f.dispatcher.Credentials()
	for _, executor := range []string{"claude", "codex", "antigravity", "kimi", "dsh", "grok"} {
		t.Run(executor, func(t *testing.T) {
			sess, err := f.db.Sessions().Create(ctx, storage.Session{ID: "session-" + executor, WorkspaceID: strPtr("ws-main"), Executor: executor, Status: "running", SessionType: "coding"})
			if err != nil {
				t.Fatal(err)
			}
			opts, err := creds.HostSessionOptions(ctx, sess.ID)
			if err != nil {
				t.Fatal(err)
			}
			issued, err := creds.IssueInternalSessionCredential(ctx, opts)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(f.rpc(t, issued.Token, "tools/list", nil), name) {
				t.Fatal("not advertised")
			}
			if _, ok := f.call(t, issued.Token, name, "hello"); !ok {
				t.Fatal("call denied")
			}
			opts.Grants = []string{"session.list"}
			narrow, err := creds.IssueInternalSessionCredential(ctx, opts)
			if err != nil {
				t.Fatal(err)
			}
			if _, ok := f.call(t, narrow.Token, name, "blocked"); ok {
				t.Fatal("narrow credential gained stdio")
			}
		})
	}
	external, err := creds.IssueExternalCredential(ctx, "controller", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(f.rpc(t, external.Token, "tools/list", nil), name) {
		t.Fatal("external tool discovery")
	}
	if _, ok := f.call(t, external.Token, name, "blocked"); ok {
		t.Fatal("external call allowed")
	}
	if f.keychain.reads.Load() != 7 {
		t.Fatal("sessions did not have isolated processes")
	}
}

func TestStdioGatewayInvalidateRunningCall(t *testing.T) {
	f := gateway(t, 0)
	name := f.discover(t)
	parent, child := f.tree(t, name)
	done := make(chan bool, 1)
	go func() {
		_, ok := f.call(t, f.token, name, "hang")
		done <- ok
	}()
	until := time.Now().Add(time.Second)
	for {
		if _, err := os.Stat(filepath.Join(f.dataDir, "waiting")); err == nil {
			break
		}
		if time.Now().After(until) {
			t.Fatal("call never started")
		}
		time.Sleep(time.Millisecond)
	}
	f.api(t, "PATCH", entry, map[string]any{"enabled": false}, 200)
	select {
	case ok := <-done:
		if ok {
			t.Fatal("disabled request succeeded")
		}
	case <-time.After(time.Second):
		t.Fatal("disable failed to cancel request")
	}
	gone(t, parent, child)
}
