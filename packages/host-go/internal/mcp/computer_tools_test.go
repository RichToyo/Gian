package mcp_test

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/google/uuid"
)

func computerBroker(t *testing.T) *desktop.ComputerBrokerClient {
	t.Helper()
	socket := filepath.Join("/tmp", "gian-computer-"+uuid.NewString()[:8]+".sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != desktop.ComputerBrokerPath {
			http.NotFound(w, r)
			return
		}
		var call desktop.ComputerCallRequest
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil || call.Actor.CallerID != "internal-session:"+call.Actor.SessionID {
			http.Error(w, `{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"invalid actor","retryable":false}}`, http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": map[string]any{"method": call.Method, "session_id": call.Actor.SessionID}})
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return desktop.NewComputerBrokerClient(socket)
}

func computerActor(scope pa.SearchScope) mcp.Actor {
	return mcp.Actor{
		CallerID: "internal-session:session-computer", Kind: mcp.ActorInternalSession,
		SessionID: "session-computer", Role: mcp.RoleAdmin,
		Grants: mcp.DefaultInternalSessionGrants(), SearchScope: scope,
	}
}

func TestComputerToolsDefaultDisabledAndDMRoundTrip(t *testing.T) {
	stack := setupMCPStack(t)
	stack.dispatcher.SetComputerClient(computerBroker(t))
	actor := computerActor(pa.SearchScopeDM)
	result := stack.dispatcher.Dispatch(context.Background(), actor, "req-disabled", "computer.status", map[string]any{}, "")
	if result.OK || result.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("default-disabled result = %+v", result)
	}
	if err := mcp.SetComputerUseEnabled(context.Background(), stack.dispatcher, true); err != nil {
		t.Fatal(err)
	}
	enabled, err := mcp.ComputerUseEnabled(context.Background(), stack.dispatcher)
	if err != nil || !enabled {
		t.Fatalf("persisted enabled = %v, %v", enabled, err)
	}
	result = stack.dispatcher.Dispatch(context.Background(), actor, "req-dm", "computer.status", map[string]any{}, "")
	if !result.OK {
		t.Fatalf("DM status failed = %+v", result)
	}
	data := result.Data.(map[string]any)
	if data["method"] != "computer.status" || data["session_id"] != "session-computer" {
		t.Fatalf("UDS round-trip data = %+v", data)
	}
}

func TestComputerToolsDenyGroupAndExternalGroupWritesAndScreenshots(t *testing.T) {
	stack := setupMCPStack(t)
	stack.dispatcher.SetComputerClient(computerBroker(t))
	if err := mcp.SetComputerUseEnabled(context.Background(), stack.dispatcher, true); err != nil {
		t.Fatal(err)
	}
	for _, scope := range []pa.SearchScope{pa.SearchScopeChannel, pa.SearchScope("external_group")} {
		for _, tc := range []struct {
			method string
			params map[string]any
			idem   string
		}{
			{method: "computer.screenshot", params: map[string]any{}},
			{method: "computer.mouse", params: map[string]any{"action": "click", "x": 1.0, "y": 1.0}, idem: "mouse-1"},
			{method: "computer.keyboard", params: map[string]any{"action": "type", "text": "hello"}, idem: "keyboard-1"},
			{method: "computer.windows", params: map[string]any{"action": "list"}, idem: "windows-1"},
		} {
			result := stack.dispatcher.Dispatch(context.Background(), computerActor(scope), "req-group", tc.method, tc.params, tc.idem)
			if result.OK || result.Error.Code != mcp.ErrCodePermissionDenied {
				t.Fatalf("scope=%s method=%s result=%+v", scope, tc.method, result)
			}
		}
	}
}

func TestComputerToolsPABotGrant(t *testing.T) {
	grants := mcp.PABotToolGrants(true)
	for _, method := range []string{"computer.status", "computer.screenshot", "computer.mouse", "computer.keyboard", "computer.windows", "computer.wait"} {
		found := false
		for _, grant := range grants {
			found = found || grant == method
		}
		if !found {
			t.Errorf("PABot grants missing %s", method)
		}
	}
}
