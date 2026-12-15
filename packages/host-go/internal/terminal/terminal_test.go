package terminal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestQAR1_Case6_PTYOpenInputResizeCloseOverWS(t *testing.T) {
	hub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(token string, _ ws.ClientMode) (string, bool) {
			return "test-user", token == "dev-token"
		},
	})
	defer func() { _ = hub.Close(context.Background()) }()

	mgr := NewManager(hub)
	mgr.RegisterWSCommands(hub)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mgr.Close(ctx)
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("/ws", hub.ServeHTTP)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer conn.Close()

	// Auth handshake
	if err := conn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"}); err != nil {
		t.Fatalf("write auth: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read auth frame: %v", err)
		}
		var env struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(raw, &env)
		if env.Type == "auth_ok" {
			break
		}
	}

	// 1. Open PTY via `term:open` (QA Case #6 exact frame)
	cwd := t.TempDir()
	if err := conn.WriteJSON(map[string]any{
		"type":       "term:open",
		"request_id": "qa-term-1",
		"term_id":    "qa-term-tab-1",
		"cwd":        cwd,
		"cols":       100,
		"rows":       30,
		"shell":      "/bin/sh",
	}); err != nil {
		t.Fatalf("write term:open: %v", err)
	}

	var gotReplay, gotOpResult bool
	deadline := time.Now().Add(5 * time.Second)
	for (!gotReplay || !gotOpResult) && time.Now().Before(deadline) {
		_ = conn.SetReadDeadline(deadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read after term:open: %v", err)
		}
		var env map[string]any
		_ = json.Unmarshal(raw, &env)
		switch env["type"] {
		case "error":
			t.Fatalf("unexpected ws error on term:open: %s", string(raw))
		case "term:replay":
			if env["term_id"] == "qa-term-tab-1" && env["alive"] == true {
				gotReplay = true
			}
		case "operation:result":
			if env["request_id"] == "qa-term-1" && env["ok"] == true {
				gotOpResult = true
			}
		}
	}
	if !gotReplay || !gotOpResult {
		t.Fatalf("expected term:replay and operation:result ok, got replay=%v opResult=%v", gotReplay, gotOpResult)
	}

	sess := mgr.get("qa-term-tab-1")
	if sess == nil || sess.pid <= 0 {
		t.Fatalf("expected live PTY session with valid pid")
	}
	pid := sess.pid

	// 2. Resize PTY
	if err := conn.WriteJSON(map[string]any{
		"type":    "term:resize",
		"term_id": "qa-term-tab-1",
		"cols":    120,
		"rows":    40,
	}); err != nil {
		t.Fatalf("write term:resize: %v", err)
	}

	// 3. Send `echo TERM_PTY_OK` over `term:input`
	cmdBytes := base64.StdEncoding.EncodeToString([]byte("echo TERM_PTY_OK\n"))
	if err := conn.WriteJSON(map[string]any{
		"type":    "term:input",
		"term_id": "qa-term-tab-1",
		"data":    cmdBytes,
	}); err != nil {
		t.Fatalf("write term:input: %v", err)
	}

	var acc strings.Builder
	outDeadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(acc.String(), "TERM_PTY_OK") && time.Now().Before(outDeadline) {
		_ = conn.SetReadDeadline(outDeadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read term:output: %v (accumulated=%q)", err, acc.String())
		}
		var env struct {
			Type   string `json:"type"`
			TermID string `json:"term_id"`
			Data   string `json:"data"`
		}
		_ = json.Unmarshal(raw, &env)
		if env.Type == "term:output" && env.TermID == "qa-term-tab-1" {
			dec, err := base64.StdEncoding.DecodeString(env.Data)
			if err == nil {
				acc.Write(dec)
			}
		}
	}
	if !strings.Contains(acc.String(), "TERM_PTY_OK") {
		t.Fatalf("did not receive TERM_PTY_OK in PTY output, got %q", acc.String())
	}

	// 4. Close PTY cleanly via `term:close` and verify zero orphan process survives
	if err := conn.WriteJSON(map[string]any{
		"type":       "term:close",
		"request_id": "qa-term-close-1",
		"term_id":    "qa-term-tab-1",
	}); err != nil {
		t.Fatalf("write term:close: %v", err)
	}
	closeDeadline := time.Now().Add(5 * time.Second)
	closedOK := false
	for !closedOK && time.Now().Before(closeDeadline) {
		_ = conn.SetReadDeadline(closeDeadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read after term:close: %v", err)
		}
		var env map[string]any
		_ = json.Unmarshal(raw, &env)
		if env["type"] == "operation:result" && env["request_id"] == "qa-term-close-1" && env["ok"] == true {
			closedOK = true
		}
	}
	if !closedOK {
		t.Fatal("expected operation:result ok for term:close")
	}

	// Verify the shell PID no longer exists.
	time.Sleep(50 * time.Millisecond)
	if err := syscall.Kill(pid, 0); err == nil {
		t.Fatalf("expected PTY process pid=%d to have exited cleanly after term:close", pid)
	}
}
