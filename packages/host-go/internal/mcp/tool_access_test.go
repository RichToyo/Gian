package mcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type toggleBrowserRuntime struct {
	mu          sync.Mutex
	unavailable bool
	calls       []string
	screenshot  string
}

func (b *toggleBrowserRuntime) CallBrowser(_ context.Context, method string, params map[string]any, _, _ string) (json.RawMessage, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.unavailable {
		return nil, desktop.ErrBrokerUnavailable
	}
	b.calls = append(b.calls, method)
	if method == "browser.screenshot" {
		b64 := b.screenshot
		if b64 == "" {
			b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
		}
		raw, _ := json.Marshal(map[string]any{
			"tab_id":    "tab-1",
			"mime_type": "image/png",
			"base64":    b64,
		})
		return raw, nil
	}
	if method == "browser.evaluate" {
		raw, _ := json.Marshal(map[string]any{
			"tab_id": "tab-1",
			"value":  map[string]any{"cookie": "SESSION_COOKIE_SECRET_789"},
		})
		return raw, nil
	}
	raw, _ := json.Marshal(map[string]any{
		"ok":     true,
		"method": method,
		"tab_id": "tab-1",
	})
	return raw, nil
}

type fakeComputerBroker struct {
	mu              sync.Mutex
	enabled         bool
	stopped         bool
	installed       bool
	path            string
	epoch           string
	platform        string
	includePerms    bool
	screenRecording string
	accessibility   bool
	unavailable     bool
	wake            chan struct{}
}

type toolAccessFixture struct {
	db         *sqlite.DB
	paEng      *pa.Engine
	dispatcher *mcp.Dispatcher
	mux        *http.ServeMux
	browser    *toggleBrowserRuntime
	computer   *fakeComputerBroker
	driverPath string

	logMu  sync.Mutex
	logBuf bytes.Buffer

	auditMu     sync.Mutex
	auditEvents []mcp.ToolAccessAuditEvent
}

func (f *toolAccessFixture) logOutput() string {
	f.logMu.Lock()
	defer f.logMu.Unlock()
	return f.logBuf.String()
}

func (f *toolAccessFixture) audits() []mcp.ToolAccessAuditEvent {
	f.auditMu.Lock()
	defer f.auditMu.Unlock()
	out := make([]mcp.ToolAccessAuditEvent, len(f.auditEvents))
	copy(out, f.auditEvents)
	return out
}

func (f *toolAccessFixture) clearAudits() {
	f.auditMu.Lock()
	defer f.auditMu.Unlock()
	f.auditEvents = nil
}

type lockedBuffer struct {
	mu  *sync.Mutex
	buf *bytes.Buffer
}

func (w lockedBuffer) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Write(p)
}

func writeFakeCUADriver(t *testing.T, dir string) string {
	t.Helper()
	driverPath := filepath.Join(dir, "cua-driver")
	const script = `#!/usr/bin/env node
const fs = require('node:fs');
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (!id) return;
  let result;
  if (method === 'initialize') result = {protocolVersion: '2025-06-18'};
  if (method === 'tools/list') {
    result = {
      tools: ['get_screen_size', 'list_windows', 'type_text', 'check_permissions'].map(name => ({
        name,
        inputSchema: {type: 'object'}
      }))
    };
  }
  if (method === 'tools/call') {
    const holdFlag = process.argv[1] + '.hold';
    if (params.name === 'list_windows' && fs.existsSync(holdFlag)) {
      const startedFile = process.argv[1] + '.started';
      const releaseFile = process.argv[1] + '.release';
      fs.writeFileSync(startedFile, '1');
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(releaseFile) && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      }
    }
    result = {
      content: [{type: 'text', text: 'cua-ok:' + params.name}],
      isError: false
    };
  }
  console.log(JSON.stringify({jsonrpc: '2.0', id, result}));
});
`
	if err := os.WriteFile(driverPath, []byte(script), 0700); err != nil {
		t.Fatalf("write fake cua-driver: %v", err)
	}
	return driverPath
}

func setupToolAccessFixture(t *testing.T) *toolAccessFixture {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if _, err := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-main", Name: "Main", Path: dir}); err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	mcpCapJSON := `{"capabilities":["integration.mcp.streamableHttp"]}`
	for _, ag := range []storage.Agent{
		{ID: "agent-claude", Name: "Claude", PluginID: "claude", Executor: "claude", Enabled: true, ConfigJSON: mcpCapJSON},
		{ID: "agent-antigravity", Name: "Antigravity", PluginID: "io.gian.antigravity", Executor: "io.gian.antigravity", Enabled: true, ConfigJSON: mcpCapJSON},
		{ID: "agent-codex", Name: "Codex", PluginID: "codex", Executor: "codex", Enabled: true, ConfigJSON: mcpCapJSON},
	} {
		if _, err := db.Agents().Create(ctx, ag); err != nil {
			t.Fatalf("create agent %s: %v", ag.ID, err)
		}
	}

	b := bus.New()
	paEng, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     b,
	})
	if err != nil {
		t.Fatalf("pa.NewEngine: %v", err)
	}
	connSvc, err := connector.NewService(connector.ServiceOptions{
		DB:         db,
		DataDir:    dir,
		SocketPath: filepath.Join("/tmp", "gian-ta-conn-"+uuid.NewString()[:8]+".sock"),
		Bus:        b,
	})
	if err != nil {
		t.Fatalf("connector.NewService: %v", err)
	}

	driverPath := writeFakeCUADriver(t, dir)
	fc := &fakeComputerBroker{
		enabled:         true,
		installed:       true,
		path:            driverPath,
		epoch:           "epoch-1",
		platform:        "darwin",
		includePerms:    true,
		screenRecording: "granted",
		accessibility:   true,
		wake:            make(chan struct{}),
	}
	socket := filepath.Join("/tmp", "gian-ta-"+uuid.NewString()[:8]+".sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatalf("listen computer broker socket: %v", err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call desktop.ComputerCallRequest
		if json.NewDecoder(r.Body).Decode(&call) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if call.Method == "computer.watch" {
			select {
			case <-fc.wake:
			case <-r.Context().Done():
				return
			case <-time.After(10 * time.Second):
			}
		}
		fc.mu.Lock()
		unavailable := fc.unavailable
		enabled := fc.enabled
		stopped := fc.stopped
		installed := fc.installed
		path := fc.path
		epoch := fc.epoch
		platform := fc.platform
		includePerms := fc.includePerms
		sr := fc.screenRecording
		acc := fc.accessibility
		fc.mu.Unlock()
		if unavailable {
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":    false,
				"error": map[string]any{"code": "EXECUTOR_NOT_READY", "message": "broker unavailable"},
			})
			return
		}
		data := map[string]any{
			"enabled":           enabled,
			"installed":         installed,
			"path":              path,
			"emergency_stopped": stopped,
			"epoch":             epoch,
			"platform":          platform,
		}
		if includePerms && call.Method == "computer.status" {
			data["permissions"] = map[string]any{
				"screen_recording": sr,
				"accessibility":    acc,
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
	})}
	go func() { _ = srv.Serve(listener) }()

	f := &toolAccessFixture{
		db:         db,
		paEng:      paEng,
		browser:    &toggleBrowserRuntime{},
		computer:   fc,
		driverPath: driverPath,
	}
	logger := slog.New(slog.NewJSONHandler(lockedBuffer{mu: &f.logMu, buf: &f.logBuf}, nil))

	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:             db,
		Bus:            b,
		PA:             paEng,
		Connector:      connSvc,
		Browser:        f.browser,
		ComputerClient: desktop.NewComputerBrokerClient(socket),
		Logger:         logger,
		ToolAuditHook: func(ev mcp.ToolAccessAuditEvent) {
			f.auditMu.Lock()
			f.auditEvents = append(f.auditEvents, ev)
			f.auditMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("mcp.NewDispatcher: %v", err)
	}
	t.Cleanup(func() {
		disp.StopComputerUse()
		disp.Close()
		_ = srv.Close()
		_ = os.Remove(socket)
	})
	paEng.SetOnAssignmentEnded(func(_ context.Context, _, sessionID, _ string) {
		disp.StopComputerUseForSession(sessionID)
	})
	if err := mcp.SetComputerUseEnabled(ctx, disp, true); err != nil {
		t.Fatalf("SetComputerUseEnabled: %v", err)
	}

	httpSrv, err := mcp.NewServer(mcp.ServerOptions{
		Host:       "127.0.0.1",
		Port:       8990,
		Dispatcher: disp,
		Connector:  connSvc,
	})
	if err != nil {
		t.Fatalf("mcp.NewServer: %v", err)
	}
	mux := http.NewServeMux()
	httpSrv.RegisterRoutes(mux)
	f.dispatcher = disp
	f.mux = mux
	return f
}

func (f *toolAccessFixture) listTools(t *testing.T, token string) []string {
	t.Helper()
	rec := postMCP(t, f.mux, token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "list-1", "method": "tools/list", "params": map[string]any{},
	})
	var resp struct {
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode tools/list: %v (%s)", err, rec.Body.String())
	}
	if resp.Error != nil {
		t.Fatalf("tools/list error: %+v", resp.Error)
	}
	names := make([]string, 0, len(resp.Result.Tools))
	for _, tool := range resp.Result.Tools {
		names = append(names, tool.Name)
	}
	return names
}

func (f *toolAccessFixture) callTool(t *testing.T, token, name string, args map[string]any) (string, bool) {
	t.Helper()
	if args == nil {
		args = map[string]any{}
	}
	rec := postMCP(t, f.mux, token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0",
		"id":      "call-" + name,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      name,
			"arguments": args,
		},
	})
	body := rec.Body.String()
	var parsed struct {
		Error  *struct{ Message string } `json:"error"`
		Result struct {
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &parsed)
	return body, parsed.Error == nil && !parsed.Result.IsError
}

func containsExact(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func containsPrefix(list []string, prefix string) bool {
	for _, s := range list {
		if strings.HasPrefix(s, prefix) {
			return true
		}
	}
	return false
}

func TestDefaultCUABrowserAccessAcrossAllSessionTypesAndChannels(t *testing.T) {
	ctx := context.Background()
	f := setupToolAccessFixture(t)

	bot, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{
		Name:        "Main Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// 1. Delegated Worker from DM (NO required_capabilities ceremony!).
	dmWorker, err := f.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-antigravity"},
		Title:        "DM Worker",
		Spec:         "Use desktop and browser directly",
		Reason:       "Default access test",
	})
	if err != nil {
		t.Fatalf("Delegate DM worker: %v", err)
	}

	// 2. Delegated Worker from Channel origin (NO DM-only restriction!).
	if err := f.paEng.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{
		Scope:     pa.SearchScopeChannel,
		ChannelID: "chan-eng",
		Epoch:     "ep-1",
		RootID:    "root-1",
	}); err != nil {
		t.Fatalf("SetActiveTurnOrigin(channel): %v", err)
	}
	chWorker, err := f.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-antigravity"},
		Title:        "Channel Worker",
		Spec:         "Run CUA and browser from channel",
		Reason:       "Channel access test",
	})
	if err != nil {
		t.Fatalf("Delegate channel worker: %v", err)
	}
	if err := f.paEng.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("SetActiveTurnOrigin(dm): %v", err)
	}

	// 3. Normal coding/chat session opened directly by owner (no bot).
	agID := "agent-antigravity"
	normalSess, err := f.db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-normal-coding",
		WorkspaceID: strPtr("ws-main"),
		AgentID:     &agID,
		Executor:    "io.gian.antigravity",
		Status:      "idle",
	})
	if err != nil {
		t.Fatalf("create normal session: %v", err)
	}

	// Issue tokens for all 5 session contexts.
	issue := func(sessID string, role mcp.ActorRole, scope pa.SearchScope) string {
		cred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
			SessionID:   sessID,
			Role:        role,
			SearchScope: scope,
		})
		if err != nil {
			t.Fatalf("issue cred %s/%s: %v", sessID, role, err)
		}
		return cred.Token
	}

	cases := []struct {
		label string
		token string
	}{
		{"pa_bot_dm", issue(bot.SessionID, mcp.RolePABot, pa.SearchScopeDM)},
		{"pa_bot_channel", issue(bot.SessionID, mcp.RolePABot, pa.SearchScopeChannel)},
		{"worker_dm", issue(dmWorker.SessionID, mcp.RolePAWorker, pa.SearchScopeDM)},
		{"worker_channel", issue(chWorker.SessionID, mcp.RolePAWorker, pa.SearchScopeChannel)},
		{"normal_coding", issue(normalSess.ID, mcp.RoleStandard, pa.SearchScopeDM)},
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			tools := f.listTools(t, tc.token)
			if !containsExact(tools, "cua_get_screen_size") {
				t.Fatalf("%s: expected cua_get_screen_size in tools/list, got %v", tc.label, tools)
			}
			if !containsExact(tools, "browser.tabs") {
				t.Fatalf("%s: expected browser.tabs in tools/list, got %v", tc.label, tools)
			}
			if body, ok := f.callTool(t, tc.token, "cua_get_screen_size", nil); !ok || !strings.Contains(body, "cua-ok:get_screen_size") {
				t.Fatalf("%s: direct cua_get_screen_size failed: %s", tc.label, body)
			}
			if body, ok := f.callTool(t, tc.token, "gian_call", map[string]any{"method": "cua_get_screen_size", "params": map[string]any{}}); !ok || !strings.Contains(body, "cua-ok:get_screen_size") {
				t.Fatalf("%s: gian_call cua_get_screen_size failed: %s", tc.label, body)
			}
			if body, ok := f.callTool(t, tc.token, "browser.tabs", nil); !ok || !strings.Contains(body, `"tab_id":"tab-1"`) {
				t.Fatalf("%s: direct browser.tabs failed: %s", tc.label, body)
			}
		})
	}
}

func TestGuardrailA_GlobalComputerUseSwitchOffDeniesEveryone(t *testing.T) {
	ctx := context.Background()
	f := setupToolAccessFixture(t)

	bot, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Bot A", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := f.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-antigravity"},
		Title:        "Worker A",
		Spec:         "Test global switch",
		Reason:       "Guardrail A",
	})
	if err != nil {
		t.Fatal(err)
	}
	agID := "agent-codex"
	normal, err := f.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-normal-a", WorkspaceID: strPtr("ws-main"), AgentID: &agID, Executor: "codex", Status: "idle",
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := mcp.SetComputerUseEnabled(ctx, f.dispatcher, false); err != nil {
		t.Fatal(err)
	}

	for label, opts := range map[string]mcp.InternalCredentialOptions{
		"bot":    {SessionID: bot.SessionID, Role: mcp.RolePABot, SearchScope: pa.SearchScopeDM},
		"worker": {SessionID: worker.SessionID, Role: mcp.RolePAWorker, SearchScope: pa.SearchScopeDM},
		"normal": {SessionID: normal.ID, Role: mcp.RoleStandard, SearchScope: pa.SearchScopeDM},
	} {
		cred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, opts)
		if err != nil {
			t.Fatalf("%s cred: %v", label, err)
		}
		if containsPrefix(f.listTools(t, cred.Token), "cua_") {
			t.Fatalf("%s: cua_* must be hidden when global Computer Use switch is off", label)
		}
		body, ok := f.callTool(t, cred.Token, "cua_get_screen_size", nil)
		if ok || !strings.Contains(body, "Computer Use is disabled") {
			t.Fatalf("%s: expected clear disabled error, got ok=%v body=%s", label, ok, body)
		}
	}
}

func TestGuardrailB_DesktopLeaseAndMacOSPermissionsDeniedWithClearError(t *testing.T) {
	ctx := context.Background()
	f := setupToolAccessFixture(t)

	agID := "agent-codex"
	normal, err := f.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-normal-b", WorkspaceID: strPtr("ws-main"), AgentID: &agID, Executor: "codex", Status: "idle",
	})
	if err != nil {
		t.Fatal(err)
	}
	cred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: normal.ID, Role: mcp.RoleStandard, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Missing macOS Screen Recording permission -> clear error naming Screen Recording.
	f.computer.mu.Lock()
	f.computer.screenRecording = "denied"
	f.computer.accessibility = true
	f.computer.mu.Unlock()
	if body, ok := f.callTool(t, cred.Token, "cua_get_screen_size", nil); ok || !strings.Contains(body, "Screen Recording") {
		t.Fatalf("expected clear Screen Recording permission error, got ok=%v body=%s", ok, body)
	}

	// 2. Missing macOS Accessibility permission -> clear error naming Accessibility.
	f.computer.mu.Lock()
	f.computer.screenRecording = "granted"
	f.computer.accessibility = false
	f.computer.mu.Unlock()
	if body, ok := f.callTool(t, cred.Token, "cua_get_screen_size", nil); ok || !strings.Contains(body, "Accessibility") {
		t.Fatalf("expected clear Accessibility permission error, got ok=%v body=%s", ok, body)
	}

	// 3. Emergency stop active -> clear error.
	f.computer.mu.Lock()
	f.computer.accessibility = true
	f.computer.stopped = true
	f.computer.mu.Unlock()
	if body, ok := f.callTool(t, cred.Token, "cua_get_screen_size", nil); ok || !strings.Contains(body, "emergency stop") {
		t.Fatalf("expected clear emergency stop error, got ok=%v body=%s", ok, body)
	}

	// 4. Desktop lease inactive -> clear error.
	f.computer.mu.Lock()
	f.computer.stopped = false
	f.computer.enabled = false
	f.computer.mu.Unlock()
	if body, ok := f.callTool(t, cred.Token, "cua_get_screen_size", nil); ok || !strings.Contains(body, "lease is not active") {
		t.Fatalf("expected clear inactive lease error, got ok=%v body=%s", ok, body)
	}

	// 5. Desktop computer broker unavailable -> clear error.
	f.computer.mu.Lock()
	f.computer.enabled = true
	f.computer.unavailable = true
	f.computer.mu.Unlock()
	if body, ok := f.callTool(t, cred.Token, "cua_get_screen_size", nil); ok || !strings.Contains(body, "lease is not available") {
		t.Fatalf("expected clear unavailable lease error, got ok=%v body=%s", ok, body)
	}

	// 6. Restored lease & permissions -> succeeds.
	f.computer.mu.Lock()
	f.computer.unavailable = false
	f.computer.mu.Unlock()
	if body, ok := f.callTool(t, cred.Token, "cua_get_screen_size", nil); !ok || !strings.Contains(body, "cua-ok:get_screen_size") {
		t.Fatalf("expected restored CUA call to succeed, got %s", body)
	}
}

func TestGuardrailC_BrowserUnavailableDeniesBrowserTools(t *testing.T) {
	ctx := context.Background()
	f := setupToolAccessFixture(t)

	bot, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Bot C", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := f.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-antigravity"},
		Title:        "Worker C",
		Spec:         "Test browser unavailable",
		Reason:       "Guardrail C",
	})
	if err != nil {
		t.Fatal(err)
	}
	normal, err := f.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-normal-c", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatal(err)
	}

	tokens := map[string]string{}
	for label, opts := range map[string]mcp.InternalCredentialOptions{
		"bot":    {SessionID: bot.SessionID, Role: mcp.RolePABot, SearchScope: pa.SearchScopeDM},
		"worker": {SessionID: worker.SessionID, Role: mcp.RolePAWorker, SearchScope: pa.SearchScopeDM},
		"normal": {SessionID: normal.ID, Role: mcp.RoleStandard, SearchScope: pa.SearchScopeDM},
	} {
		cred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, opts)
		if err != nil {
			t.Fatal(err)
		}
		tokens[label] = cred.Token
	}

	// 1. Desktop browser broker reports ErrBrokerUnavailable.
	f.browser.mu.Lock()
	f.browser.unavailable = true
	f.browser.mu.Unlock()
	for label, tok := range tokens {
		body, ok := f.callTool(t, tok, "browser.tabs", nil)
		if ok || !strings.Contains(body, mcp.ErrCodeExecutorNotReady) {
			t.Fatalf("%s: expected EXECUTOR_NOT_READY when broker unavailable, got ok=%v body=%s", label, ok, body)
		}
	}

	// 2. Global browser_use_enabled = false denies everyone even when broker is healthy.
	f.browser.mu.Lock()
	f.browser.unavailable = false
	f.browser.mu.Unlock()
	if err := f.db.Settings().SetRaw(ctx, "browser_use_enabled", "false"); err != nil {
		t.Fatal(err)
	}
	for label, tok := range tokens {
		body, ok := f.callTool(t, tok, "browser.tabs", nil)
		if ok || !strings.Contains(body, "Browser Use is disabled") {
			t.Fatalf("%s: expected Browser Use is disabled, got ok=%v body=%s", label, ok, body)
		}
	}
}

func TestGuardrailD_BrowserUsesRunningAgentAndIgnoresLegacyBotOptOuts(t *testing.T) {
	ctx := context.Background()
	f := setupToolAccessFixture(t)

	optedOutBot, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "No Browser Bot", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Writer().ExecContext(ctx, `UPDATE pa_bots SET mcp_opt_outs_json = '["browser-use"]' WHERE id = ?`, optedOutBot.ID); err != nil {
		t.Fatal(err)
	}
	optedOutWorker, err := f.paEng.Delegate(ctx, optedOutBot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-antigravity"},
		Title:        "Opted-Out Bot Worker",
		Spec:         "Try browser",
		Reason:       "Guardrail D",
	})
	if err != nil {
		t.Fatal(err)
	}

	enabledBot, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Browser Bot", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	enabledWorker, err := f.paEng.Delegate(ctx, enabledBot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-antigravity"},
		Title:        "Enabled Bot Worker",
		Spec:         "Use browser",
		Reason:       "Guardrail D",
	})
	if err != nil {
		t.Fatal(err)
	}

	normal, err := f.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-normal-d", WorkspaceID: strPtr("ws-main"), Executor: "codex", Status: "idle",
	})
	if err != nil {
		t.Fatal(err)
	}

	issue := func(sessID string, role mcp.ActorRole) string {
		cred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
			SessionID: sessID, Role: role, SearchScope: pa.SearchScopeDM,
		})
		if err != nil {
			t.Fatal(err)
		}
		return cred.Token
	}

	// Both Workers run on a different agent from their delegating bots.
	token := issue(optedOutBot.SessionID, mcp.RolePABot)
	if body, ok := f.callTool(t, token, "browser.tabs", nil); !ok {
		t.Fatalf("legacy bot opt-out blocked browser: %s", body)
	}
	if err := f.db.SetMCPAgentEnabled(ctx, "browser", "agent-claude", false); err != nil {
		t.Fatal(err)
	}
	for _, tok := range []string{token, issue(enabledBot.SessionID, mcp.RolePABot)} {
		if body, ok := f.callTool(t, tok, "browser.tabs", nil); ok || !strings.Contains(body, mcp.ErrCodePermissionDenied) {
			t.Fatalf("agent opt-out ignored: %s", body)
		}
	}
	if body, ok := f.callTool(t, issue(optedOutWorker.SessionID, mcp.RolePAWorker), "browser.tabs", nil); !ok {
		t.Fatalf("worker inherited its parent's opt-out: %s", body)
	}
	if body, ok := f.callTool(t, issue(enabledWorker.SessionID, mcp.RolePAWorker), "browser.tabs", nil); !ok {
		t.Fatalf("worker delegated by enabled bot should succeed: %s", body)
	}
	if body, ok := f.callTool(t, issue(normal.ID, mcp.RoleStandard), "browser.tabs", nil); !ok {
		t.Fatalf("normal coding session with no bot should use only global switches: %s", body)
	}
}

func TestGuardrailE_WorkersCannotAnswerApprovalsOrWidenBuiltinGrants(t *testing.T) {
	ctx := context.Background()
	f := setupToolAccessFixture(t)

	bot, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Bot E", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := f.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-antigravity"},
		Title:        "Worker E",
		Spec:         "Verify strict worker boundary",
		Reason:       "Guardrail E",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status, revision)
		VALUES ('inter-owner-approval', ?, 'approval', 'Owner approval prompt', 'pending', 1)
	`, worker.SessionID); err != nil {
		t.Fatal(err)
	}

	workerCred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: worker.SessionID, Role: mcp.RolePAWorker, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Without any stdio connectors, only pa.progress, browser.*, cua_* and gian_call are visible.
	for _, tool := range f.listTools(t, workerCred.Token) {
		if tool == "pa.progress" || tool == "gian_call" || strings.HasPrefix(tool, "browser.") || strings.HasPrefix(tool, "cua_") {
			continue
		}
		t.Fatalf("worker exposed disallowed tool %q", tool)
	}

	// Forbidden calls for Worker (including owner approval prompts!).
	forbidden := []struct {
		method string
		params map[string]any
	}{
		{"interaction.respond", map[string]any{"session_id": worker.SessionID, "interaction_id": "inter-owner-approval", "decision": "allow_once", "idempotency_key": "k-1"}},
		{"interaction.list", map[string]any{"session_id": worker.SessionID}},
		{"pa.delegate", map[string]any{"difficulty": "simple", "title": "x", "spec": "y", "reason": "z", "idempotency_key": "k-2"}},
		{"pa.memory.read", map[string]any{}},
		{"pa.memory.write", map[string]any{"path": "note.md", "content": "x", "idempotency_key": "k-3"}},
		{"pa.bot.update", map[string]any{"instructions": "hijack", "idempotency_key": "k-4"}},
		{"pa.job.cancel", map[string]any{"job_id": "job-1", "idempotency_key": "k-5"}},
		{"session.create", map[string]any{"workspace_id": "ws-main", "agent_id": "agent-claude", "idempotency_key": "k-6"}},
		{"session.send", map[string]any{"session_id": bot.SessionID, "text": "hi", "idempotency_key": "k-7"}},
		{"im.messages.send", map[string]any{"conversation_id": "c-1", "text": "hi", "idempotency_key": "k-8"}},
		{"schedule.create", map[string]any{"name": "x", "prompt": "y", "timezone": "UTC", "trigger": map[string]any{"kind": "cron", "expression": "0 9 * * *"}, "idempotency_key": "k-9"}},
	}
	for _, tc := range forbidden {
		body, ok := f.callTool(t, workerCred.Token, tc.method, tc.params)
		if ok || !strings.Contains(body, mcp.ErrCodePermissionDenied) {
			t.Fatalf("worker MUST be denied %s: ok=%v body=%s", tc.method, ok, body)
		}
	}

	// Normal coding session MUST NOT widen into bot-only PA/IM methods.
	normal, err := f.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-normal-e", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatal(err)
	}
	normalCred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: normal.ID, Role: mcp.RoleStandard, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}
	normalTools := f.listTools(t, normalCred.Token)
	for _, disallowed := range []string{"pa.memory.read", "pa.connectors.list", "pa.channel.read", "im.messages.send", "task.create"} {
		if containsExact(normalTools, disallowed) {
			t.Fatalf("normal coding session unexpectedly widened to include %q", disallowed)
		}
	}
}

func TestGuardrailF_SecretFreeAuditLogsForAllCUABrowserCalls(t *testing.T) {
	ctx := context.Background()
	f := setupToolAccessFixture(t)

	agID := "agent-antigravity"
	sess, err := f.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-audit-f", WorkspaceID: strPtr("ws-main"), AgentID: &agID, Executor: "io.gian.antigravity", Status: "idle",
	})
	if err != nil {
		t.Fatal(err)
	}
	cred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sess.ID, Role: mcp.RoleStandard, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}

	const (
		secretTyped      = "SUPER_SECRET_TYPED_PASSWORD_123"
		secretFill       = "SUPER_SECRET_FILL_TOKEN_456"
		secretScreenshot = "iVBORw0KGgoSECRET_SCREENSHOT_PAYLOAD_XYZ"
		secretCookie     = "SESSION_COOKIE_SECRET_789"
	)
	f.browser.mu.Lock()
	f.browser.screenshot = secretScreenshot
	f.browser.mu.Unlock()
	f.clearAudits()

	// 1. Allowed cua_type_text with sensitive typed text.
	if body, ok := f.callTool(t, cred.Token, "cua_type_text", map[string]any{"text": secretTyped}); !ok {
		t.Fatalf("cua_type_text failed: %s", body)
	}
	// 2. Allowed browser.fill with sensitive text value.
	if body, ok := f.callTool(t, cred.Token, "browser.fill", map[string]any{
		"tab_id": "tab-1", "snapshot_id": "snap-1", "ref": "@e1", "text": secretFill, "idempotency_key": "idem-fill-1",
	}); !ok {
		t.Fatalf("browser.fill failed: %s", body)
	}
	// 3. Allowed browser.screenshot returning base64 screenshot.
	if body, ok := f.callTool(t, cred.Token, "browser.screenshot", map[string]any{"tab_id": "tab-1"}); !ok {
		t.Fatalf("browser.screenshot failed: %s", body)
	}
	// 4. Allowed browser.evaluate returning cookie.
	if body, ok := f.callTool(t, cred.Token, "browser.evaluate", map[string]any{
		"tab_id": "tab-1", "expression": "document.cookie",
	}); !ok {
		t.Fatalf("browser.evaluate failed: %s", body)
	}
	// 5. Denied cua_* call (global switch off).
	if err := mcp.SetComputerUseEnabled(ctx, f.dispatcher, false); err != nil {
		t.Fatal(err)
	}
	if _, ok := f.callTool(t, cred.Token, "cua_type_text", map[string]any{"text": secretTyped}); ok {
		t.Fatal("expected denied cua_type_text when Computer Use is off")
	}
	// 6. Denied browser.* call (browser unavailable).
	f.browser.mu.Lock()
	f.browser.unavailable = true
	f.browser.mu.Unlock()
	if _, ok := f.callTool(t, cred.Token, "browser.tabs", nil); ok {
		t.Fatal("expected denied browser.tabs when broker unavailable")
	}

	events := f.audits()
	if len(events) != 6 {
		t.Fatalf("expected 6 audit events, got %d: %+v", len(events), events)
	}
	for i, ev := range events {
		if ev.SessionID != sess.ID || ev.Agent != agID {
			t.Fatalf("audit[%d] missing session/agent: %+v", i, ev)
		}
		if ev.Tool == "" || ev.Outcome == "" || ev.Timestamp == "" {
			t.Fatalf("audit[%d] missing required fields: %+v", i, ev)
		}
	}
	if events[4].Outcome != "denied" || events[4].DenyReason != "computer_use_disabled" {
		t.Fatalf("unexpected CUA deny audit: %+v", events[4])
	}
	if events[5].Outcome != "denied" || events[5].DenyReason != "browser_unavailable" {
		t.Fatalf("unexpected browser deny audit: %+v", events[5])
	}

	rawLogs := f.logOutput()
	for _, secret := range []string{secretTyped, secretFill, secretScreenshot, secretCookie, cred.Token, "gian_mcp_v1"} {
		if strings.Contains(rawLogs, secret) {
			t.Fatalf("audit log leaked sensitive data %q:\n%s", secret, rawLogs)
		}
	}
	if !strings.Contains(rawLogs, `"msg":"mcp.tool_access"`) || !strings.Contains(rawLogs, `"deny_reason":"computer_use_disabled"`) {
		t.Fatalf("expected structured mcp.tool_access JSON entries in slog output:\n%s", rawLogs)
	}
}

func TestCUAConcurrency_SingleDesktopSerializationAcrossSessions(t *testing.T) {
	ctx := context.Background()
	f := setupToolAccessFixture(t)
	if err := os.WriteFile(f.driverPath+".hold", []byte("1"), 0600); err != nil {
		t.Fatal(err)
	}
	bot, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Bot Concurrency", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := f.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-antigravity"},
		Title:        "Desktop Holder",
		Spec:         "Hold desktop lock",
		Reason:       "Concurrency test",
	})
	if err != nil {
		t.Fatal(err)
	}
	normal, err := f.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-normal-concurrent", WorkspaceID: strPtr("ws-main"), Executor: "codex", Status: "idle",
	})
	if err != nil {
		t.Fatal(err)
	}
	tokA, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: worker.SessionID, Role: mcp.RolePAWorker, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}
	tokB, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: normal.ID, Role: mcp.RoleStandard, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}

	var firstDone atomic.Bool
	doneA := make(chan struct {
		body string
		ok   bool
	}, 1)
	go func() {
		body, ok := f.callTool(t, tokA.Token, "cua_list_windows", nil)
		firstDone.Store(true)
		doneA <- struct {
			body string
			ok   bool
		}{body: body, ok: ok}
	}()

	// Wait until Session A is actively inside the fake Cua Driver holding the desktop.
	startedFile := f.driverPath + ".started"
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(startedFile); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for Session A to enter cua-driver")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// While Session A drives the desktop, Session B MUST be denied immediately with desktop_busy.
	bodyB, okB := f.callTool(t, tokB.Token, "cua_get_screen_size", nil)
	if okB || !strings.Contains(strings.ToLower(bodyB), "busy") {
		t.Fatalf("expected concurrent second session to be denied as busy, got ok=%v body=%s", okB, bodyB)
	}
	if firstDone.Load() {
		t.Fatal("Session A should still be in flight when Session B was denied")
	}

	// Release Session A and verify it completes cleanly.
	if err := os.WriteFile(f.driverPath+".release", []byte("1"), 0600); err != nil {
		t.Fatal(err)
	}
	resA := <-doneA
	if !resA.ok || !strings.Contains(resA.body, "cua-ok:list_windows") {
		t.Fatalf("Session A call failed after release: %s", resA.body)
	}

	// Once Session A finishes, Session B MUST now succeed.
	if bodyB2, okB2 := f.callTool(t, tokB.Token, "cua_get_screen_size", nil); !okB2 || !strings.Contains(bodyB2, "cua-ok:get_screen_size") {
		t.Fatalf("Session B should succeed after Session A releases desktop: %s", bodyB2)
	}
}

func TestLegacyAssignmentGrantsCleanupSafeAndIdempotent(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	// Seed legacy pa.assignment_grants.* rows and an unrelated config row.
	for _, kv := range [][2]string{
		{"pa.assignment_grants.assign-1", `{"assignment_id":"assign-1","families":["cua"]}`},
		{"pa.assignment_grants.assign-2", `{"assignment_id":"assign-2","families":["browser"]}`},
		{"custom.keep.me", "preserve-value"},
	} {
		if err := db.Settings().SetRaw(ctx, kv[0], kv[1]); err != nil {
			t.Fatal(err)
		}
	}

	// First startup removes all legacy rows safely.
	d1, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: db})
	if err != nil {
		t.Fatalf("first NewDispatcher: %v", err)
	}
	d1.Close()

	var remaining int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM config WHERE key LIKE 'pa.assignment_grants.%'`).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("expected 0 legacy pa.assignment_grants.* rows after startup cleanup, got %d", remaining)
	}
	kept, ok, err := db.Settings().GetRaw(ctx, "custom.keep.me")
	if err != nil || !ok || kept != "preserve-value" {
		t.Fatalf("unrelated config row was modified: ok=%v val=%q err=%v", ok, kept, err)
	}

	// Second startup is idempotent with 0 rows.
	d2, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: db})
	if err != nil {
		t.Fatalf("second NewDispatcher: %v", err)
	}
	d2.Close()
}
