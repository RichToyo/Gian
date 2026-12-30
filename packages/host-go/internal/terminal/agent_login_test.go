package terminal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func loginManager(t *testing.T, dir string, agents ...storage.Agent) *Manager {
	t.Helper()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(dir, "test.db")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	local := map[string]string{}
	for _, ag := range agents {
		if _, err := db.Agents().Create(t.Context(), ag); err != nil {
			t.Fatal(err)
		}
		if ag.ID != "uninstalled" {
			local[ag.PluginID] = "/usr/bin/false"
		}
	}
	sm, err := session.NewManager(t.Context(), session.ManagerOptions{
		DB: db, LocalProxies: local, Catalog: catalog.NewManager(catalog.ManagerOptions{DataDir: dir}),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sm.Close(context.Background()) })
	m := NewManager(nil)
	m.SetAgentLoginResolver(sm.ResolveAgentLogin)
	t.Cleanup(func() { _ = m.Close(context.Background()) })
	return m
}

func loginFrame(id string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"type":"term:spawn","term_id":"login","cols":90,"rows":22,"request_id":"r","target":{"kind":"agent_cli","agent_id":%q,"action":"login"}}`, id))
}

func TestLoginProviderCommands(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("PATH", dir)
	for _, tc := range []struct {
		id, bin, homeKey string
		args             []string
	}{
		{"claude", "claude", "CLAUDE_CONFIG_DIR", []string{"auth", "login"}},
		{"codex", "codex", "CODEX_HOME", []string{"login"}},
		{"kimi", "kimi", "KIMI_CODE_HOME", []string{"login"}},
		{"grok", "grok", "GROK_HOME", []string{"login"}},
		{"ai.deepseek.harness", "dsh", "DSH_HOME", []string{"--profile", "web"}},
		{"io.gian.antigravity", "agy", "GIAN_AGENT_HOME", []string{"acp", "--login"}},
		{"io.gian.antigravity", "agy_acp_server.par", "GIAN_AGENT_HOME", []string{"--login"}},
		{"com.zhipu.zcode", "zcode", "HOME", []string{"login"}},
		{"io.minimax.code", "mcode", "MINIMAX_DATA_DIR", []string{"login"}},
	} {
		t.Run(tc.bin, func(t *testing.T) {
			home := t.TempDir()
			if tc.bin == "zcode" {
				home = filepath.Join(home, ".zcode")
				if err := os.Mkdir(home, 0700); err != nil {
					t.Fatal(err)
				}
			}
			bin := filepath.Join(dir, tc.bin)
			if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
				t.Fatal(err)
			}
			ag := storage.Agent{ID: "account", Name: "Account", Enabled: true, PluginID: tc.id, HomePath: home,
				RuntimeJSON: fmt.Sprintf(`{"kind":"custom","path":%q}`, bin), LaunchJSON: `{"args":["--unsafe"]}`}
			if tc.bin == "mcode" {
				ag.RuntimeJSON = `{"kind":"managed"}` // No generation yet: use local CLI discovery.
			}
			m := loginManager(t, t.TempDir(), ag)
			cmd, err := m.loginCommand(t.Context(), loginFrame(ag.ID))
			if err != nil {
				t.Fatal(err)
			}
			if cmd.Path != bin || !slices.Equal(cmd.Args[1:], tc.args) || cmd.Dir != home {
				t.Fatalf("unexpected invocation: %q in %q", cmd.Args, cmd.Dir)
			}
			want := home
			if tc.bin == "zcode" {
				want = filepath.Dir(home)
			}
			if !slices.Contains(cmd.Env, tc.homeKey+"="+want) {
				t.Fatalf("missing %s binding", tc.homeKey)
			}
		})
	}
}

func TestLoginNodeEntryIsOneArgument(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "cli ; echo not-a-shell.cjs")
	if err := os.WriteFile(bin, nil, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIAN_NODE_BIN", "/usr/bin/false")
	m := loginManager(t, dir, storage.Agent{ID: "account", Name: "Account", PluginID: "ai.deepseek.harness",
		HomePath: dir, Enabled: true, RuntimeJSON: fmt.Sprintf(`{"cliPath":%q}`, bin)})
	cmd, err := m.loginCommand(t.Context(), loginFrame("account"))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(cmd.Args, []string{"/usr/bin/false", bin, "--profile", "web"}) {
		t.Fatalf("unexpected argv: %q", cmd.Args)
	}
}

func TestLoginFailsClosed(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("MCODE_BIN", "/usr/bin/true")
	m := loginManager(t, dir,
		storage.Agent{ID: "bad", Name: "Bad", PluginID: "io.minimax.code", Enabled: true, RuntimeJSON: `{"kind":"custom","path":"/missing/cli"}`},
		storage.Agent{ID: "relative", Name: "Relative", PluginID: "io.minimax.code", Enabled: true, RuntimeJSON: `{"kind":"custom","path":"./cli"}`},
		storage.Agent{ID: "corrupt", Name: "Corrupt", PluginID: "io.minimax.code", Enabled: true},
		storage.Agent{ID: "disabled", Name: "Disabled", PluginID: "io.minimax.code"},
		storage.Agent{ID: "other", Name: "Other", PluginID: "custom", Enabled: true},
		storage.Agent{ID: "uninstalled", Name: "Missing", PluginID: "codex", Enabled: true},
	)
	pointers := filepath.Join(dir, "runtimes", "by-plugin")
	if err := os.MkdirAll(pointers, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pointers, "io.minimax.code.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	for id, code := range map[string]string{
		"missing": "AGENT_NOT_FOUND", "bad": "RUNTIME_NOT_INSTALLED", "relative": "INVALID_RUNTIME",
		"corrupt": "RUNTIME_NOT_INSTALLED", "disabled": "AGENT_NOT_READY", "other": "AGENT_LOGIN_UNSUPPORTED", "uninstalled": "AGENT_NOT_READY",
	} {
		_, err := m.loginCommand(t.Context(), loginFrame(id))
		var ce *ws.CommandError
		if !errors.As(err, &ce) || ce.Code != code {
			t.Errorf("%s: got %v, want %s", id, err, code)
		}
	}
	for _, payload := range []string{
		`{"target":null}`, `{"target":{}}`, `{"target":{"kind":"shell","agent_id":"bad","action":"login"}}`,
		`{"target":{"kind":"agent_cli","agent_id":"bad","action":"login;uname"}}`,
		`{"target":{"kind":"agent_cli","agent_id":"bad"}}`,
		`{"target":{"kind":"agent_cli","agent_id":"../bad","action":"login"}}`,
		`{"target":{"kind":"agent_cli","agent_id":"bad","action":"login","args":["--exec"]}}`,
	} {
		_, err := m.loginCommand(t.Context(), []byte(payload))
		var ce *ws.CommandError
		if !errors.As(err, &ce) || ce.Code != "TERMINAL_TARGET_INVALID" {
			t.Errorf("%s: %v", payload, err)
		}
	}
}

func TestAgentLoginOverWebSocket(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "cli ; echo not-a-shell")
	t.Setenv("GIAN_DESKTOP_TOKEN", "test")
	t.Setenv("GIAN_TOOL_TOKEN", "test")
	if err := os.WriteFile(bin, []byte(`#!/bin/sh
test -t 0 && test -t 1 && test "$PWD" = "$CODEX_HOME" || exit 1
test -z "$GIAN_DESKTOP_TOKEN$GIAN_TOOL_TOKEN" || exit 2
printf '%s:%s' "$#" "$1" > invoked
read -r line
`), 0700); err != nil {
		t.Fatal(err)
	}
	m := loginManager(t, dir, storage.Agent{ID: "account", Name: "Account", PluginID: "codex", Enabled: true, HomePath: dir,
		RuntimeJSON: fmt.Sprintf(`{"path":%q}`, bin)})
	hub := ws.NewHub(ws.HubOptions{ValidateToken: func(string, ws.ClientMode) (string, bool) { return "user", true }})
	defer hub.Close(context.Background())
	m.RegisterWSCommands(hub)
	srv := httptest.NewServer(http.HandlerFunc(hub.ServeHTTP))
	defer srv.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	request := func(frame any, response string) bool {
		t.Helper()
		if err := conn.WriteJSON(frame); err != nil {
			t.Fatal(err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			var msg struct {
				Type string
				OK   bool
			}
			if err := conn.ReadJSON(&msg); err != nil {
				t.Fatal(err)
			}
			if msg.Type == response {
				return msg.OK
			}
		}
	}
	request(map[string]string{"type": "auth", "token": "test"}, "auth_ok")
	if !request(loginFrame("account"), "operation:result") {
		t.Fatal("login was refused")
	}
	waitFor(t, func() bool {
		got, _ := os.ReadFile(filepath.Join(dir, "invoked"))
		return string(got) == "1:login"
	})
	original := m.get("login")
	for _, key := range []string{"args", "command", "shell", "cwd", "env"} {
		var frame map[string]any
		if err := json.Unmarshal(loginFrame("account"), &frame); err != nil {
			t.Fatal(err)
		}
		frame["type"] = "term:open"
		frame[key] = "unsafe"
		if request(frame, "operation:result") || m.get("login") != original {
			t.Fatalf("override %q replaced login", key)
		}
	}
	if !request(map[string]string{
		"type": "term:spawn", "request_id": "shell", "term_id": "ordinary", "shell": "/bin/sh", "cwd": dir,
	}, "operation:result") {
		t.Fatal("ordinary shell was refused")
	}
	shell := m.get("ordinary")
	if shell == nil || shell.cmd.Dir != dir || !slices.Equal(shell.cmd.Args, []string{"/bin/sh"}) {
		t.Fatal("ordinary shell lost its cwd or shell override")
	}
}

var loginVariants = []struct {
	agent, variant string
	args           []string // nil means the Host must reject the request before spawning.
}{
	{"minimax", "", []string{"login"}},
	{"minimax", "global", []string{"login", "--region", "global"}},
	{"minimax", "cn", []string{"login", "--region", "cn"}},
	{"zcode", "", []string{"login"}},
	{"zcode", "zai", []string{"login", "zai"}},
	{"zcode", "bigmodel", []string{"login", "bigmodel"}},
	{"minimax", "zai", nil},
	{"minimax", "global; touch injected", nil},
	{"minimax", "cn\n--help", nil},
	{"minimax", "GLOBAL", nil},
	{"zcode", "global", nil},
	{"zcode", "$(touch injected)", nil},
	{"zcode", " zai", nil},
	{"zcode", "--help", nil},
	{"codex", "cn", nil},
	{"pi", "bigmodel", nil},
}

func variantManager(t *testing.T) (*Manager, string) {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "fake login")
	if err := os.WriteFile(bin, []byte(`#!/bin/sh
test -t 0 && test -t 1 || exit 1
printf '%s\n' "$@" > invoked
read -r line
`), 0700); err != nil {
		t.Fatal(err)
	}
	var agents []storage.Agent
	for id, plugin := range map[string]string{"minimax": "io.minimax.code", "zcode": "com.zhipu.zcode", "codex": "codex", "pi": "works.earendil.pi"} {
		home := filepath.Join(dir, "."+id)
		if err := os.Mkdir(home, 0700); err != nil {
			t.Fatal(err)
		}
		agents = append(agents, storage.Agent{ID: id, Name: id, PluginID: plugin, Enabled: true, HomePath: home,
			RuntimeJSON: fmt.Sprintf(`{"kind":"custom","path":%q}`, bin), LaunchJSON: `{"args":["--unsafe"]}`})
	}
	return loginManager(t, dir, agents...), dir
}

func variantFrame(agent, variant string) json.RawMessage {
	target := map[string]string{"agent_id": agent, "kind": "agent_cli", "action": "login", "variant": variant}
	frame, _ := json.Marshal(map[string]any{"type": "term:spawn", "request_id": "r", "term_id": "login", "target": target})
	return frame
}

func TestLoginVariantArguments(t *testing.T) {
	m, dir := variantManager(t)
	for _, tc := range loginVariants {
		t.Run(tc.agent+"/"+tc.variant, func(t *testing.T) {
			cmd, err := m.loginCommand(t.Context(), variantFrame(tc.agent, tc.variant))
			if tc.args == nil {
				var ce *ws.CommandError
				if cmd != nil || !errors.As(err, &ce) || ce.Code != "AGENT_LOGIN_VARIANT_INVALID" || ce.Status != 400 {
					t.Fatalf("expected a variant error, got %v, %v", cmd, err)
				}
				return
			}
			if err != nil || cmd.Path != filepath.Join(dir, "fake login") || !slices.Equal(cmd.Args[1:], tc.args) {
				t.Fatalf("unexpected login command %v, %v", cmd, err)
			}
		})
	}
}

func TestLoginVariantHTTP(t *testing.T) {
	m, _ := variantManager(t)
	mux := http.NewServeMux()
	m.RegisterLoginRoute(mux)
	post := func(id, body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/agents/"+id+"/login-terminal", strings.NewReader(body)))
		return rec
	}
	for _, tc := range loginVariants {
		t.Run(tc.agent+"/"+tc.variant, func(t *testing.T) {
			prev := m.get("login")
			body, _ := json.Marshal(map[string]string{"term_id": "login", "variant": tc.variant})
			rec := post(tc.agent, string(body))
			if tc.args == nil {
				var response struct{ Error string }
				if rec.Code != 400 || json.Unmarshal(rec.Body.Bytes(), &response) != nil || response.Error != "AGENT_LOGIN_VARIANT_INVALID" || prev != m.get("login") {
					t.Fatalf("invalid variant changed the PTY or returned %d %s", rec.Code, rec.Body.String())
				}
				return
			}
			if rec.Code != 200 || m.get("login") == nil || !slices.Equal(m.get("login").cmd.Args[1:], tc.args) {
				t.Fatalf("unexpected login response %d %s", rec.Code, rec.Body.String())
			}
		})
	}
	if rec := post("minimax", `{"term_id":"login"}`); rec.Code != 200 || !slices.Equal(m.get("login").cmd.Args[1:], []string{"login"}) {
		t.Fatal("omitted variant did not use default login")
	}
	for _, body := range []string{
		`{"term_id":"login","variant":null}`, `{"term_id":"login","variant":["cn"]}`,
		`{"term_id":"login","variant":"bad","variant":"cn"}`, `{"term_id":"login","shell":"sh"}`,
		`{"term_id":"login","args":["--exec"]}`, `{"term_id":"login"}{}`,
	} {
		prev := m.get("login")
		if rec := post("minimax", body); rec.Code != 400 || prev != m.get("login") {
			t.Errorf("accepted malformed login: %s", body)
		}
	}
}

func TestLoginVariantsOverWebSocket(t *testing.T) {
	m, dir := variantManager(t)
	hub := ws.NewHub(ws.HubOptions{ValidateToken: func(string, ws.ClientMode) (string, bool) { return "user", true }})
	defer hub.Close(context.Background())
	m.RegisterWSCommands(hub)
	srv := httptest.NewServer(http.HandlerFunc(hub.ServeHTTP))
	defer srv.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	request := func(t *testing.T, frame any, response string) ws.OperationResultMessage {
		t.Helper()
		if err := conn.WriteJSON(frame); err != nil {
			t.Fatal(err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			var msg ws.OperationResultMessage
			if err := conn.ReadJSON(&msg); err != nil {
				t.Fatal(err)
			}
			if msg.Type == response {
				return msg
			}
		}
	}
	request(t, map[string]string{"type": "auth", "token": "test"}, "auth_ok")
	for _, tc := range loginVariants {
		t.Run(tc.agent+"/"+tc.variant, func(t *testing.T) {
			prev := m.get("login")
			result := request(t, variantFrame(tc.agent, tc.variant), "operation:result")
			if tc.args == nil {
				if result.OK || result.Error == nil || result.Error.Code != "AGENT_LOGIN_VARIANT_INVALID" || result.Error.Status != 400 || prev != m.get("login") {
					t.Fatalf("invalid variant changed the PTY or returned %+v", result)
				}
				return
			}
			if !result.OK {
				t.Fatalf("login failed: %+v", result.Error)
			}
			invoked := filepath.Join(dir, "."+tc.agent, "invoked")
			waitFor(t, func() bool {
				got, _ := os.ReadFile(invoked)
				return string(got) == strings.Join(tc.args, "\n")+"\n"
			})
			if err := os.Remove(invoked); err != nil {
				t.Fatal(err)
			}
		})
	}
}
