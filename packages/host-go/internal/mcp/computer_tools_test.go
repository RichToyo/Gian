package mcp_test

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/google/uuid"
)

type computerFixture struct {
	*testStack
	token, channel, worker, provisional, narrow string
	stopped                                     atomic.Bool
	wake                                        chan struct{}
}

func setupComputer(t *testing.T, path string) *computerFixture {
	t.Helper()
	f := &computerFixture{testStack: setupMCPStack(t), wake: make(chan struct{})}
	socket := filepath.Join("/tmp", "gian-computer-"+uuid.NewString()[:8]+".sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call desktop.ComputerCallRequest
		if json.NewDecoder(r.Body).Decode(&call) != nil || call.Actor.CallerID != "internal-session:"+call.Actor.SessionID {
			w.WriteHeader(400)
			return
		}
		if call.Method == "computer.watch" {
			select {
			case <-f.wake:
			case <-r.Context().Done():
				return
			case <-time.After(10 * time.Second):
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": map[string]any{
			"enabled": true, "installed": true, "path": path, "emergency_stopped": f.stopped.Load(), "epoch": "test",
		}})
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { f.dispatcher.StopComputerUse(); _ = server.Close() })
	f.dispatcher.SetComputerClient(desktop.NewComputerBrokerClient(socket))
	ctx := context.Background()
	bot, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Computer Bot", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	issue := func(id string, role mcp.ActorRole, scope pa.SearchScope) string {
		cred, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{SessionID: id, Role: role, SearchScope: scope})
		if err != nil {
			t.Fatal(err)
		}
		return cred.Token
	}
	f.token = issue(bot.SessionID, mcp.RolePABot, pa.SearchScopeDM)
	prov, err := f.dispatcher.Credentials().IssueProvisionalInternalCredential(mcp.InternalCredentialOptions{SessionID: bot.SessionID, Role: mcp.RolePABot})
	if err != nil {
		t.Fatal(err)
	}
	f.provisional = prov.Token
	narrow, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{SessionID: bot.SessionID, Role: mcp.RolePABot, Grants: []string{"session.list"}})
	if err != nil {
		t.Fatal(err)
	}
	f.narrow = narrow.Token
	f.channel = issue(bot.SessionID, mcp.RolePABot, pa.SearchScopeChannel)
	worker, err := f.db.Sessions().Create(ctx, storage.Session{ID: "worker", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatal(err)
	}
	f.worker = issue(worker.ID, mcp.RolePAWorker, pa.SearchScopeDM)
	return f
}

func (f *computerFixture) rpc(t *testing.T, token, name string) string {
	method := "tools/call"
	args := map[string]any{}
	if name == "" {
		method = "tools/list"
	}
	if name == "gian_pa_call" || name == "gian_call" {
		args = map[string]any{"method": "cua_get_screen_size", "params": map[string]any{}}
	}
	rec := postMCP(t, f.mux, token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": method, "params": map[string]any{"name": name, "arguments": args}})
	return rec.Body.String()
}

func (f *computerFixture) deny(t *testing.T, token, label string) {
	t.Helper()
	list := f.rpc(t, token, "")
	if !strings.Contains(list, `"tools":`) || strings.Contains(list, "cua_") {
		t.Fatalf("%s: bad discovery", label)
	}
	for _, name := range []string{"cua_get_screen_size", "gian_pa_call"} {
		if !strings.Contains(f.rpc(t, token, name), `"error":`) {
			t.Fatalf("%s: %s not denied", label, name)
		}
	}
	t.Log(label + ": hidden and denied")
}

func (f *computerFixture) enable(t *testing.T) {
	if err := mcp.SetComputerUseEnabled(context.Background(), f.dispatcher, true); err != nil {
		t.Fatal(err)
	}
}

func TestLiveCUADriverReadOnly(t *testing.T) {
	path := os.Getenv("GIAN_TEST_LIVE_CUA")
	if path == "" {
		t.Skip("opt in with an absolute cua-driver path")
	}
	f := setupComputer(t, path)
	f.deny(t, f.token, "disabled")
	f.enable(t)
	if !strings.Contains(f.rpc(t, f.channel, ""), "cua_get_screen_size") {
		t.Fatal("channel session should discover cua_* when Computer Use is enabled")
	}
	if !strings.Contains(f.rpc(t, f.worker, ""), "cua_get_screen_size") {
		t.Fatal("worker session should discover cua_* when Computer Use is enabled")
	}
	var list struct {
		Result struct{ Tools []struct{ Name string } }
	}
	if err := json.Unmarshal([]byte(f.rpc(t, f.token, "")), &list); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tool := range list.Result.Tools {
		if strings.HasPrefix(tool.Name, "cua_") {
			names = append(names, tool.Name)
		}
	}
	t.Logf("initialize + tools/list: %d native / %d total: %v", len(names), len(list.Result.Tools), names)
	if len(names) == 0 {
		t.Fatal("no Cua Driver tools")
	}
	for _, name := range []string{"cua_check_permissions", "cua_get_screen_size", "cua_list_windows"} {
		var reply struct {
			Result struct {
				IsError bool
				Content []struct{ Type, Text string }
			}
		}
		if json.Unmarshal([]byte(f.rpc(t, f.token, name)), &reply) != nil || reply.Result.IsError || len(reply.Result.Content) == 0 || reply.Result.Content[0].Text == "" {
			t.Fatalf("%s missing content or failed", name)
		}
		t.Logf("%s: isError=false blocks=%d type=%s textBytes=%d", name, len(reply.Result.Content), reply.Result.Content[0].Type, len(reply.Result.Content[0].Text))
	}
	f.stopped.Store(true)
	close(f.wake)
	f.deny(t, f.token, "emergency stop")
	f.dispatcher.StopComputerUse()
	if len(f.dispatcher.ComputerToolNames()) != 0 {
		t.Fatal("driver not reaped")
	}
}

func TestCUAGateway(t *testing.T) {
	path := filepath.Join(t.TempDir(), "driver")
	const driver = `#!/usr/bin/env node
const fs = require('node:fs');
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
 const {id,method,params} = JSON.parse(line);
 if (!id) return;
 let result;
 if (method === 'initialize') result = {protocolVersion:'2025-06-18'};
 if (method === 'tools/list') result = {tools:['get_screen_size','list_windows','browser_click','install_ffmpeg','run_script','get_accessibility_tree'].map(name => ({name,inputSchema:{type:'object'}}))};
 if (method === 'tools/call') {
   if (params.name === 'list_windows') { fs.writeFileSync(process.argv[1]+'.started','1'); return; }
   result = {content:[{type:'text',text:params.name},{type:'image',mimeType:'image/png',data:'YWJj'}],isError:true};
 }
 console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});
`
	if err := os.WriteFile(path, []byte(driver), 0700); err != nil {
		t.Fatal(err)
	}
	for _, stop := range []bool{false, true} {
		f := setupComputer(t, path)
		f.deny(t, f.token, "disabled")
		f.enable(t)
		f.deny(t, f.narrow, "narrow grants")
		for label, tok := range map[string]string{"channel": f.channel, "worker": f.worker} {
			if !strings.Contains(f.rpc(t, tok, ""), "cua_get_screen_size") {
				t.Fatalf("%s: expected cua_get_screen_size discovery", label)
			}
			reply := f.rpc(t, tok, "cua_get_screen_size")
			if !strings.Contains(reply, `"text":"get_screen_size"`) {
				t.Fatalf("%s: expected cua_get_screen_size call to succeed, got %s", label, reply)
			}
		}
		if !strings.Contains(f.rpc(t, f.provisional, ""), "cua_get_screen_size") || !strings.Contains(f.rpc(t, f.provisional, "cua_get_screen_size"), `"error":`) {
			t.Fatal("provisional discovery must not allow execution")
		}
		list := f.rpc(t, f.token, "")
		if !strings.Contains(list, "cua_get_screen_size") || len(f.dispatcher.ComputerToolNames()) != 2 {
			t.Fatal("bad native allowlist")
		}
		if reply := f.rpc(t, f.token, "gian_pa_call"); !strings.Contains(reply, "use the dedicated computer tool") {
			t.Fatalf("PA fallback accepted a native tool: %s", reply)
		}
		for _, name := range []string{"gian_call", "cua_get_screen_size"} {
			reply := f.rpc(t, f.token, name)
			if !strings.Contains(reply, `"isError":true`) || !strings.Contains(reply, `"data":"YWJj"`) || !strings.Contains(reply, `"text":"get_screen_size"`) {
				t.Fatal(reply)
			}
		}
		done := make(chan string, 1)
		go func() { done <- f.rpc(t, f.token, "cua_list_windows") }()
		deadline := time.Now().Add(4 * time.Second)
		for {
			if os.Remove(path+".started") == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("no request in flight")
			}
			time.Sleep(10 * time.Millisecond)
		}
		if stop {
			f.stopped.Store(true)
			close(f.wake)
		} else if err := mcp.SetComputerUseEnabled(context.Background(), f.dispatcher, false); err != nil {
			t.Fatal(err)
		}
		select {
		case reply := <-done:
			if !strings.Contains(reply, `"error":`) {
				t.Fatal(reply)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("call was not aborted")
		}
		f.deny(t, f.token, "revoked")
	}
}
