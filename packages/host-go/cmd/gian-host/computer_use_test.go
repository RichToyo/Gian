package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func computerRequest(t *testing.T, h http.Handler, method, path string, code int) map[string]any {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	if rec.Code != code || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Body)
	}
	var response map[string]any
	if code < 300 {
		if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
	}
	return response
}

func TestComputerInstallUnavailable(t *testing.T) {
	h, _, _, rt := bootPhase2Runtime(t, false, shippedIM)
	for _, broker := range []*desktop.ComputerBrokerClient{nil, desktop.NewComputerBrokerClient(filepath.Join(t.TempDir(), "absent"))} {
		rt.Computer = broker
		status := computerRequest(t, h, "GET", "/api/computer-use", 200)
		if status["install_supported"] != false || status["managed_install"] != false || status["status"] != nil || status["install"].(map[string]any)["state"] != "idle" {
			t.Fatal(status)
		}
		computerRequest(t, h, "POST", "/api/computer-use/install", 503)
		computerRequest(t, h, "DELETE", "/api/computer-use/install", 503)
	}
}

func TestComputerInstallLifecycle(t *testing.T) {
	h, _, _, rt := bootPhase2Runtime(t, false, shippedIM)
	ctx := context.Background()
	driver := filepath.Join(t.TempDir(), "driver")
	const script = `#!/usr/bin/env node
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const {id, method} = JSON.parse(line);
 if (!id) return;
 const result = method === 'initialize' ? {protocolVersion:'2025-06-18'} :
   {tools:[{name:'get_screen_size',inputSchema:{type:'object'}}]};
 console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});
`
	if err := os.WriteFile(driver, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("", "cua-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	var state atomic.Value
	state.Store("idle")
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var call desktop.ComputerCallRequest
		if json.NewDecoder(req.Body).Decode(&call) != nil || req.URL.Path != desktop.ComputerBrokerPath {
			t.Error("invalid broker request")
			w.WriteHeader(400)
			return
		}
		if call.Method == "computer.watch" {
			<-req.Context().Done()
			return
		}
		if call.Method != "computer.lease" && call.Actor != computerActor() {
			t.Errorf("unexpected actor for %s", call.Method)
		}
		switch call.Method {
		case "computer.install":
			state.Store("downloading")
		case "computer.uninstall":
			if on, err := mcp.ComputerUseEnabled(ctx, rt.Dispatcher); err != nil || on || len(rt.Dispatcher.ComputerToolNames()) > 0 {
				t.Error("driver still active at uninstall")
			}
			state.Store("idle")
		case "computer.status", "computer.lease", "computer.install.status":
		default:
			t.Errorf("unexpected method %q", call.Method)
		}
		progress := state.Load()
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": map[string]any{
			"installed": true, "path": driver, "epoch": "test", "enabled": true, "emergency_stopped": false,
			"install_url": "https://github.com/trycua/cua/releases", "install_supported": true,
			"managed_install": progress != "idle", "install": map[string]any{"state": progress, "bytes_downloaded": 42},
		}})
	})}
	go server.Serve(listener)
	t.Cleanup(func() { rt.Dispatcher.StopComputerUse(); server.Close() })
	rt.Computer = desktop.NewComputerBrokerClient(socket)
	rt.Dispatcher.SetComputerClient(rt.Computer)
	actor := desktop.ComputerActor{CallerID: "internal-session:worker", SessionID: "worker"}
	if _, err := rt.Computer.Call(ctx, "computer.install", nil, actor); err == nil {
		t.Fatal("ordinary actor could install")
	}
	computerRequest(t, h, "DELETE", "/api/computer-use/install", 409)
	started := computerRequest(t, h, "POST", "/api/computer-use/install", 202)
	if started["install"].(map[string]any)["state"] != "downloading" {
		t.Fatal(started)
	}
	computerRequest(t, h, "DELETE", "/api/computer-use/install", 409)
	for _, path := range []string{"/api/computer-use", "/api/connectors/computer-use"} {
		status := computerRequest(t, h, "GET", path, 200)
		if status["install_supported"] != true || status["install"].(map[string]any)["bytes_downloaded"] != float64(42) || status["status"].(map[string]any)["install_url"] == nil {
			t.Fatal(status)
		}
	}
	state.Store("installed")
	if err := mcp.SetComputerUseEnabled(ctx, rt.Dispatcher, true); err != nil {
		t.Fatal(err)
	}
	bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Computer Bot"})
	if err != nil {
		t.Fatal(err)
	}
	cred, err := rt.Creds.IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{SessionID: bot.SessionID, Role: mcp.RolePABot})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", rt.MCPServer.EndpointURL(), strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+cred.Token)
	rec := httptest.NewRecorder()
	rt.OutOfBandMux().ServeHTTP(rec, req)
	if len(rt.Dispatcher.ComputerToolNames()) != 1 {
		t.Fatalf("fake driver did not start: %d %.200s", rec.Code, rec.Body.String())
	}
	result := computerRequest(t, h, "DELETE", "/api/computer-use/install", 200)
	if result["enabled"] != false || result["managed_install"] != false || state.Load() != "idle" || result["status"].(map[string]any)["installed"] != true {
		t.Fatal(result)
	}
}
