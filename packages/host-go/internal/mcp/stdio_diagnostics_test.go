package mcp_test

import (
	"strings"
	"testing"
)

func TestStdioDiscoveryDiagnosticHasOnlySafeFields(t *testing.T) {
	f := gateway(t, 0)
	f.api(t, "POST", registry, map[string]any{"id": "broken", "name": "Broken", "transport": "stdio", "command": "/bin/sh", "args": []string{"-c", "echo fixture-private-environment >&2; exit 1"}, "env": map[string]string{"COLOR": "fixture-private-environment"}}, 201)
	f.rpc(t, f.token, "tools/list", map[string]any{})
	logs := f.log.String()
	if !strings.Contains(logs, "stdio discovery failed") || !strings.Contains(logs, "connector_id=broken") || !strings.Contains(logs, "category=connector_failed") || !strings.Contains(logs, "elapsed_ms=") {
		t.Fatal("missing structured discovery warning")
	}
	if strings.Contains(logs, "fixture-private-environment") || strings.Contains(logs, "COLOR") || strings.Contains(logs, "echo ") {
		t.Fatal("diagnostic contains subprocess data")
	}
}

func TestHTTPAndSSEPermissionAPI(t *testing.T) {
	f := gateway(t, 0)
	for _, transport := range []string{"streamable-http", "sse"} {
		f.api(t, "POST", registry, map[string]any{"id": transport, "name": transport, "transport": transport, "url": "https://example.test/mcp"}, 201)
		f.api(t, "PUT", permissionsPath, map[string]any{"source_id": transport, "agent_id": "agent-claude", "enabled": false}, 200)
	}
	out := f.api(t, "GET", permissionsPath, nil, 200)
	for _, transport := range []string{"streamable-http", "sse"} {
		if !strings.Contains(out, `"source_id":"`+transport+`"`) {
			t.Fatal("remote permission source missing")
		}
	}
	var sessionID string
	if err := f.db.Reader().QueryRow("SELECT session_id FROM pa_bots WHERE id=?", f.botID).Scan(&sessionID); err != nil {
		t.Fatal(err)
	}
	disabled, err := f.db.SessionMCPOptOuts(t.Context(), sessionID)
	if err != nil || !disabled["sse"] || !disabled["streamable-http"] {
		t.Fatal("HTTP opt-outs not stored for running agent")
	}
}

func TestHTTPSecretHeaderAPINeverLogsValues(t *testing.T) {
	f := gateway(t, 0)
	path := registry + "/remote-secret"
	f.api(t, "POST", registry, map[string]any{"id": "remote-secret", "name": "Remote", "transport": "sse", "url": "https://example.test/sse", "secret_headers": map[string]string{"Authorization": firstSecret}}, 201)
	f.api(t, "GET", path, nil, 200)
	f.api(t, "GET", registry, nil, 200)
	f.api(t, "PATCH", path, map[string]any{"secret_headers": map[string]string{"Authorization": nextSecret}}, 200)
	f.api(t, "PATCH", path, map[string]any{"headers": map[string]string{"X-Copy": nextSecret}}, 400)
	f.api(t, "DELETE", path, nil, 200)
	checkPublic(t, f.log.String())
}

func TestStdioDiscoveryTimeoutDiagnostic(t *testing.T) {
	f := gateway(t, 0)
	f.api(t, "POST", registry, map[string]any{"id": "slow", "name": "Slow", "transport": "stdio", "command": "/bin/sh", "args": []string{"-c", "echo fixture-timeout-private >&2; sleep 20"}, "env": map[string]string{"COLOR": "fixture-timeout-private"}}, 201)
	f.rpc(t, f.token, "tools/list", map[string]any{})
	logs := f.log.String()
	if !strings.Contains(logs, "connector_id=slow") || !strings.Contains(logs, "category=timeout") || !strings.Contains(logs, "elapsed_ms=") {
		t.Fatal("timeout was silently dropped")
	}
	if strings.Contains(logs, "fixture-timeout-private") || strings.Contains(logs, "COLOR") {
		t.Fatal("timeout diagnostic leaked subprocess data")
	}
}
