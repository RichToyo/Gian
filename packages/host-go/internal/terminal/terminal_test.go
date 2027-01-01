package terminal

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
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

func TestTerminalReplayRequestLargeBufferOverWS(t *testing.T) {
	hub := ws.NewHub(ws.HubOptions{
		MaxBufferedBytes: ws.MaxBufferedBytes, // exact 1 MiB production incremental cap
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

	const termID = "large-replay-tab"
	if err := conn.WriteJSON(map[string]any{
		"type":       "term:open",
		"request_id": "open-large-1",
		"term_id":    termID,
		"cwd":        t.TempDir(),
		"cols":       100,
		"rows":       30,
		"shell":      "/bin/cat",
	}); err != nil {
		t.Fatalf("write term:open: %v", err)
	}

	openDeadline := time.Now().Add(5 * time.Second)
	var gotInitialReplay, gotOpenOp bool
	for (!gotInitialReplay || !gotOpenOp) && time.Now().Before(openDeadline) {
		_ = conn.SetReadDeadline(openDeadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read after term:open: %v", err)
		}
		var env map[string]any
		_ = json.Unmarshal(raw, &env)
		switch env["type"] {
		case "term:replay":
			if env["term_id"] == termID {
				gotInitialReplay = true
			}
		case "operation:result":
			if env["request_id"] == "open-large-1" && env["ok"] == true {
				gotOpenOp = true
			}
		}
	}
	if !gotInitialReplay || !gotOpenOp {
		t.Fatalf("term:open did not complete: replay=%v op=%v", gotInitialReplay, gotOpenOp)
	}

	sess := mgr.get(termID)
	if sess == nil {
		t.Fatalf("expected live session %q", termID)
	}

	// Fill the ring buffer with 1000 KiB of deterministic chunks (within the 1 MiB
	// ring cap, which base64+JSON encodes into ~1.36 MiB > 1 MiB ws.MaxBufferedBytes).
	var expected bytes.Buffer
	for i := range 250 {
		line := fmt.Sprintf("chunk-%04d:%s\n", i, strings.Repeat("0123456789abcdef", 256))
		chunk := []byte(line)[:4096]
		sess.ring.push(chunk)
		expected.Write(chunk)
	}

	// Request replay twice to confirm the large >1 MiB term:replay succeeds repeatedly
	// without triggering slow-client eviction or a reconnect loop.
	for attempt := range 2 {
		if err := conn.WriteJSON(map[string]any{
			"type":    "term:replay-request",
			"term_id": termID,
		}); err != nil {
			t.Fatalf("write term:replay-request #%d: %v", attempt, err)
		}

		replayDeadline := time.Now().Add(5 * time.Second)
		var gotReplay bool
		for !gotReplay && time.Now().Before(replayDeadline) {
			_ = conn.SetReadDeadline(replayDeadline)
			_, raw, err := conn.ReadMessage()
			if err != nil {
				t.Fatalf("read term:replay #%d failed (client disconnected?): %v", attempt, err)
			}
			var env struct {
				Type   string   `json:"type"`
				TermID string   `json:"term_id"`
				Chunks []string `json:"chunks"`
				Alive  bool     `json:"alive"`
			}
			if err := json.Unmarshal(raw, &env); err != nil {
				t.Fatalf("unmarshal frame #%d: %v", attempt, err)
			}
			if env.Type != "term:replay" {
				continue
			}
			if int64(len(raw)) <= ws.MaxBufferedBytes {
				t.Fatalf("expected term:replay #%d frame > 1 MiB (%d), got %d bytes", attempt, ws.MaxBufferedBytes, len(raw))
			}
			if env.TermID != termID || !env.Alive {
				t.Fatalf("unexpected term:replay #%d header: term_id=%q alive=%v", attempt, env.TermID, env.Alive)
			}
			var decoded bytes.Buffer
			for idx, b64 := range env.Chunks {
				part, err := base64.StdEncoding.DecodeString(b64)
				if err != nil {
					t.Fatalf("decode chunk %d on attempt %d: %v", idx, attempt, err)
				}
				decoded.Write(part)
			}
			if !bytes.Equal(decoded.Bytes(), expected.Bytes()) {
				t.Fatalf("term:replay #%d payload truncated or mismatched: decoded=%d expected=%d", attempt, decoded.Len(), expected.Len())
			}
			gotReplay = true
		}
		if !gotReplay {
			t.Fatalf("timed out waiting for term:replay #%d", attempt)
		}
	}

	// Verify the WebSocket connection remains alive and responsive after large replays.
	if err := conn.WriteJSON(map[string]any{"type": "ping"}); err != nil {
		t.Fatalf("write ping after large term:replay: %v", err)
	}
	pongDeadline := time.Now().Add(3 * time.Second)
	var gotPong bool
	for !gotPong && time.Now().Before(pongDeadline) {
		_ = conn.SetReadDeadline(pongDeadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read pong after large term:replay: %v", err)
		}
		var env struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(raw, &env)
		if env.Type == "pong" {
			gotPong = true
		}
	}
	if !gotPong {
		t.Fatal("expected pong after large term:replay")
	}
	if hub.ClientCount() != 1 {
		t.Fatalf("expected client to remain active in hub, got count=%d", hub.ClientCount())
	}
}
