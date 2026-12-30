package mcp_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const permissionsPath = "/api/mcp/agent-permissions"

type permissionComputer string

func (path permissionComputer) CallComputer(ctx context.Context, method string, _ map[string]any, _, _ string) (json.RawMessage, error) {
	if method == "computer.watch" {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return json.Marshal(map[string]any{"enabled": true, "emergency_stopped": false, "installed": true, "path": path, "epoch": "test"})
}

func permissionToken(t *testing.T, f *gatewayFixture, id string, grants ...string) string {
	t.Helper()
	cred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(t.Context(), mcp.InternalCredentialOptions{SessionID: id, Grants: grants})
	if err != nil {
		t.Fatal(err)
	}
	return cred.Token
}

func checkDiscovery(t *testing.T, raw string, bot bool, disabled string) {
	t.Helper()
	var list struct {
		Result struct {
			Tools []struct {
				Name        string
				InputSchema struct {
					Properties struct {
						Method struct{ Enum []string }
					}
				}
			}
		}
	}
	if err := json.Unmarshal([]byte(raw), &list); err != nil {
		t.Fatal(err)
	}
	var tools []string
	enums := map[string][]string{}
	for _, tool := range list.Result.Tools {
		tools = append(tools, tool.Name)
		if tool.Name == "gian_call" || tool.Name == "gian_pa_call" {
			enums[tool.Name] = tool.InputSchema.Properties.Method.Enum
		}
	}
	if len(enums["gian_call"]) == 0 || (len(enums["gian_pa_call"]) > 0) != bot {
		t.Fatal("incorrect dispatcher visibility")
	}
	for source, prefix := range map[string]string{"browser": "browser.", "computer-use": "cua_", "local": connector.StdioPrefix("local")} {
		want := disabled != "all" && source != disabled
		if containsPrefix(tools, prefix) != want {
			t.Errorf("tools/list for %s: expected visible=%v", source, want)
		}
		for name, methods := range enums {
			// With typed PA tools, the PA fallback excludes Browser and
			// Computer Use even when their dedicated tools are visible.
			typedPA := name == "gian_pa_call" && slices.Contains(tools, "worker_status")
			if containsPrefix(methods, prefix) != (want && source != "local" && !typedPA) {
				t.Errorf("%s method enum does not match %s policy", name, source)
			}
		}
		if !want && strings.Contains(raw, prefix) {
			t.Errorf("hidden source %s leaked into tool definitions or hints", source)
		}
	}
}

func TestAgentMCPPermissionsAcrossRoles(t *testing.T) {
	f := gateway(t, 0)
	if err := mcp.SetComputerUseEnabled(t.Context(), f.dispatcher, true); err != nil {
		t.Fatal(err)
	}
	stdio := f.discover(t)
	coding, err := f.db.Sessions().Create(t.Context(), storage.Session{ID: "coding", Executor: "claude", AgentID: strPtr("agent-claude"), SessionType: "coding"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.paEng.SetMCPOptOuts(t.Context(), f.botID, []string{"browser", "computer-use", "local"}); err != nil {
		t.Fatal(err)
	}
	worker, err := f.paEng.Delegate(t.Context(), f.botID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-claude"},
		Title:        "Permission test", Spec: "Check agent tools", Reason: "Worker tools",
	})
	if err != nil {
		t.Fatal(err)
	}
	tokens := map[string]string{"coding": permissionToken(t, f, coding.ID), "bot": f.token, "worker": permissionToken(t, f, worker.SessionID)}
	for _, test := range []struct{ source, method, reason string }{
		{"browser", "browser.tabs", "agent_browser_opt_out"},
		{"computer-use", "cua_get_screen_size", "agent_cua_opt_out"},
		{"local", stdio, "agent_stdio_opt_out"},
	} {
		t.Run(test.source, func(t *testing.T) {
			toggle := func(enabled bool) {
				f.api(t, "PUT", permissionsPath, map[string]any{"agent_id": "agent-claude", "source_id": test.source, "enabled": enabled}, 200)
			}
			toggle(false)
			for role, token := range tokens {
				t.Run(role, func(t *testing.T) {
					checkDiscovery(t, f.rpc(t, token, "tools/list", nil), role == "bot", test.source)
					names := []string{test.method, "gian_call"}
					if role == "bot" {
						names = append(names, "gian_pa_call")
					}
					for _, name := range names {
						args := map[string]any{}
						if name != test.method {
							args = map[string]any{"method": test.method, "params": args}
						}
						start := f.log.Len()
						raw := f.rpc(t, token, "tools/call", map[string]any{"name": name, "arguments": args})
						var resp struct {
							Result struct {
								IsError           bool
								StructuredContent mcp.ToolResult
							}
						}
						if err := json.Unmarshal([]byte(raw), &resp); err != nil {
							t.Fatal(err)
						}
						failure := resp.Result.StructuredContent.Error
						if !resp.Result.IsError || failure == nil || failure.Code != mcp.ErrCodePermissionDenied || !strings.Contains(failure.Message, test.reason) {
							t.Errorf("%s did not return the expected permission denial", name)
						}
						audit := f.log.String()[start:]
						tool := test.method
						if test.source == "local" {
							tool = "stdio"
						}
						want := " tool=" + tool + " outcome=denied deny_reason=" + test.reason + " "
						if strings.Count(audit, "mcp.tool_access") != 1 || !strings.Contains(audit, want) || !strings.Contains(audit, "agent=agent-claude ") {
							t.Errorf("%s missing %s audit", name, test.reason)
						}
					}
				})
			}
			toggle(true)
			for role, token := range tokens {
				checkDiscovery(t, f.rpc(t, token, "tools/list", nil), role == "bot", "")
				if test.source == "local" {
					if _, ok := f.call(t, token, test.method, "allowed"); !ok {
						t.Errorf("%s did not regain stdio access", role)
					}
				} else {
					raw := f.rpc(t, token, "tools/call", map[string]any{"name": test.method, "arguments": map[string]any{}})
					if strings.Contains(raw, `"error":`) || strings.Contains(raw, `"isError":true`) || !strings.Contains(raw, `"result":`) {
						t.Errorf("%s did not regain %s access", role, test.source)
					}
				}
			}
		})
	}
	var raw string
	if err := f.db.Reader().QueryRow("SELECT mcp_opt_outs_json FROM pa_bots WHERE id=?", f.botID).Scan(&raw); err != nil || raw != `["browser","computer-use","local"]` {
		t.Fatal("legacy preferences were lost")
	}
	narrow := permissionToken(t, f, worker.SessionID, "pa.progress")
	checkDiscovery(t, f.rpc(t, narrow, "tools/list", nil), false, "all")
	for _, method := range []string{"browser.tabs", "cua_get_screen_size", stdio} {
		if _, ok := f.call(t, narrow, method, "blocked"); ok {
			t.Errorf("narrow worker gained %s", method)
		}
	}
}

func TestAgentMCPExternalGroup(t *testing.T) {
	f := gateway(t, 0)
	if err := mcp.SetComputerUseEnabled(t.Context(), f.dispatcher, true); err != nil {
		t.Fatal(err)
	}
	name := f.discover(t)
	actor, err := f.dispatcher.Credentials().AuthenticateBearer(t.Context(), "Bearer "+f.token)
	if err != nil {
		t.Fatal(err)
	}
	origin := pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "external"}
	if err := f.paEng.SetActiveTurnOrigin(t.Context(), f.botID, origin); err != nil {
		t.Fatal(err)
	}
	delegated, err := f.paEng.Delegate(t.Context(), f.botID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-claude"},
		Title:        "External task", Spec: "Check the channel boundary", Reason: "External group test",
		CallerOrigin: &origin, ExternalGroup: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker := permissionToken(t, f, delegated.SessionID)
	checkDiscovery(t, f.rpc(t, worker, "tools/list", nil), false, "all")
	opts := mcp.InternalCredentialOptions{SessionID: actor.SessionID, SearchScope: pa.SearchScope("external_group")}
	if _, err := f.dispatcher.Credentials().IssueInternalSessionCredential(t.Context(), opts); err == nil {
		t.Fatal("accepted external group scope")
	}
	pending, err := f.dispatcher.Credentials().IssueProvisionalInternalCredential(opts)
	if err != nil {
		t.Fatal(err)
	}
	checkDiscovery(t, f.rpc(t, pending.Token, "tools/list", nil), true, "all")
	for _, method := range []string{"browser.tabs", "cua_get_screen_size", name} {
		for _, token := range []string{pending.Token, worker} {
			if _, ok := f.call(t, token, method, "blocked"); ok {
				t.Errorf("external group gained %s", method)
			}
		}
	}
}

func TestMCPPermissionAPI(t *testing.T) {
	f := gateway(t, 0)
	f.api(t, "POST", registry, map[string]any{"id": "github", "name": "GitHub", "transport": "stdio", "command": "fixture", "enabled": false}, 201)
	f.api(t, "POST", registry, map[string]any{"id": "remote", "name": "Remote", "transport": "streamable-http", "url": "https://example.test/mcp"}, 201)
	get := func() string {
		raw := f.api(t, "GET", permissionsPath, nil, 200)
		if strings.Contains(raw, "command") || strings.Contains(raw, "secret") || strings.Contains(raw, "session") {
			t.Fatal("private metadata exposed")
		}
		return raw
	}
	initial := get()
	var response struct {
		Agents []struct {
			ID   string `json:"agent_id"`
			Name string
		}
		Sources []struct {
			ID      string `json:"source_id"`
			Name    string
			Enabled map[string]bool `json:"enabled_by_agent"`
		}
	}
	if json.Unmarshal([]byte(initial), &response) != nil || len(response.Agents) != 1 || response.Agents[0].ID != "agent-claude" || response.Agents[0].Name != "Claude" {
		t.Fatal("incorrect agent projection")
	}
	var ids []string
	for _, src := range response.Sources {
		if src.Name == "" || !src.Enabled["agent-claude"] {
			t.Fatalf("wrong defaults for %s", src.ID)
		}
		ids = append(ids, src.ID)
	}
	if !slices.Equal(ids, []string{"browser", "computer-use", "github", "local"}) {
		t.Fatalf("sources: %v", ids)
	}
	const valid = `{"source_id":"browser","agent_id":"agent-claude","enabled":false}`
	for _, body := range []string{
		"", "null", "[]", "{", valid + "{}", valid + " garbage", `{}`,
		`{"agent_id":"agent-claude","enabled":false}`, `{"source_id":"browser","enabled":false}`, `{"source_id":"browser","agent_id":"agent-claude"}`,
		strings.Replace(valid, "browser", "", 1), strings.Replace(valid, "agent-claude", " ", 1),
		strings.Replace(valid, "browser", "browser-use", 1), strings.Replace(valid, "browser", "cua_*", 1),
		strings.Replace(valid, "browser", "remote", 1), strings.Replace(valid, "browser", "gian", 1),
		strings.Replace(valid, "agent-claude", "unknown", 1), strings.Replace(valid, "source_id", "SOURCE_ID", 1),
		strings.Replace(valid, `"browser"`, "123", 1), strings.Replace(valid, `"agent-claude"`, "true", 1),
		strings.Replace(valid, "false", "null", 1), strings.Replace(valid, "false", "0", 1), strings.Replace(valid, "false", `"false"`, 1),
		strings.Replace(valid, "false", `true,"enabled":false`, 1), strings.Replace(valid, "false", `true,"bot_id":"old"`, 1),
	} {
		r := httptest.NewRequest("PUT", permissionsPath, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		f.mux.ServeHTTP(w, r)
		if w.Code != 400 || !strings.Contains(w.Body.String(), `"error":`) {
			t.Errorf("body %q returned %d", body, w.Code)
		}
	}
	r := httptest.NewRequest("PUT", permissionsPath, strings.NewReader(valid))
	r.Header.Set("Origin", "https://untrusted.test")
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, r)
	if w.Code != 403 || get() != initial {
		t.Fatal("invalid or cross-origin write accepted")
	}
	if got := f.api(t, "PUT", permissionsPath, json.RawMessage(valid), 200); strings.TrimSpace(got) != valid {
		t.Errorf("unexpected toggle result: %s", got)
	}
	if json.Unmarshal([]byte(get()), &response) != nil || response.Sources[0].Enabled["agent-claude"] || !response.Sources[1].Enabled["agent-claude"] {
		t.Fatal("toggle affected wrong source")
	}
}

func TestMCPPermissionsConcurrentUpdatesAndReload(t *testing.T) {
	f := gateway(t, 0)
	var wg sync.WaitGroup
	for i := range 12 {
		id := fmt.Sprintf("agent-%02d", i)
		if _, err := f.db.Agents().Create(t.Context(), storage.Agent{ID: id, Name: id, PluginID: "claude"}); err != nil {
			t.Fatal(err)
		}
		wg.Go(func() {
			body := fmt.Sprintf(`{"source_id":"local","agent_id":%q,"enabled":false}`, id)
			r := httptest.NewRequest("PUT", permissionsPath, strings.NewReader(body))
			w := httptest.NewRecorder()
			f.mux.ServeHTTP(w, r)
			if w.Code != 200 {
				t.Errorf("toggle %s returned %d", id, w.Code)
			}
		})
	}
	wg.Wait()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(f.dataDir, "gian.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, excluded, err := db.MCPPermissions(t.Context())
	if err != nil || len(excluded["local"]) != 12 || slices.Contains(excluded["local"], "agent-claude") {
		t.Fatalf("lost or leaked toggles after reload: %v %v", excluded, err)
	}
	if err := db.Settings().SetRaw(t.Context(), "mcp.agent_opt_outs", "null"); err != nil {
		t.Fatal(err)
	}
	f.api(t, "GET", permissionsPath, nil, 500)
	f.api(t, "PUT", permissionsPath, map[string]any{"source_id": "browser", "agent_id": "agent-claude", "enabled": false}, 500)
	checkDiscovery(t, f.rpc(t, f.token, "tools/list", nil), true, "all")
}

func TestAgentMCPLiveSessionBindingAndReplay(t *testing.T) {
	f := gateway(t, 0)
	ctx := t.Context()
	f.addStdio(t, "github", "GitHub")
	if _, err := f.db.Agents().Create(ctx, storage.Agent{ID: "second", Name: "Second", PluginID: "claude", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	bot, err := f.paEng.GetBot(ctx, f.botID)
	if err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{"browser", "local"} {
		f.api(t, "PUT", permissionsPath, map[string]any{"source_id": source, "agent_id": "second", "enabled": false}, 200)
	}
	write := func() string {
		return f.rpc(t, f.token, "tools/call", map[string]any{
			"name": "browser.open", "arguments": map[string]string{"url": "https://example.test/", "idempotency_key": "open"},
		})
	}
	if first := write(); !strings.Contains(first, `"ok":true`) {
		t.Fatal("failed to seed successful browser write")
	}
	if _, err := f.db.Writer().ExecContext(ctx, "UPDATE sessions SET agent_id='second' WHERE id=?", bot.SessionID); err != nil {
		t.Fatal(err)
	}
	listed := f.rpc(t, f.token, "tools/list", nil)
	if strings.Contains(listed, "browser.") || strings.Contains(listed, connector.StdioPrefix("local")) ||
		!strings.Contains(listed, connector.StdioPrefix("github")) || f.keychain.reads.Load() != 1 {
		t.Fatal("session agent switch did not isolate connector discovery and secret access")
	}
	if !strings.Contains(write(), "agent_browser_opt_out") {
		t.Fatal("cached write replay bypassed agent permissions")
	}
	if !strings.Contains(f.rpc(t, f.other, "tools/list", nil), connector.StdioPrefix("local")) {
		t.Fatal("agent opt-out leaked to another agent with the same executor")
	}
}
