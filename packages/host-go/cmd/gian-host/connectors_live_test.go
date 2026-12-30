package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// An event sent with the Host's own script reaches an open page as a hint with
// the bot's id, and the token appears in no log, answer or table on the way.
func TestConnectorLive(t *testing.T) {
	ctx := context.Background()
	dir, err := os.MkdirTemp("/tmp", "gian live ")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db"), LogWriter: &logs})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	evBus, hub := bus.New(), ws.NewHub(ws.HubOptions{Logger: logger})
	defer evBus.Close()
	defer hub.Close(ctx)
	cfg := shippedIM(config.Config{Host: "127.0.0.1", Port: 8995, DataDir: dir})
	rt, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, evBus, hub, nil, nil, logger)
	if err != nil {
		t.Fatal(err)
	}
	stopped := false
	defer func() {
		if !stopped {
			_ = rt.Close(ctx)
		}
	}()
	bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Ops"})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	rt.Connector.RegisterRoutes(mux)
	call := func(method, path, body string) string {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		if w.Code >= 300 {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body)
		}
		return w.Body.String()
	}
	path := "/api/pa/bots/" + bot.ID + "/connectors"
	var p connector.ProvisionResult
	if err := json.Unmarshal([]byte(call("POST", path, `{"name":"Builds"}`)), &p); err != nil || p.Token == "" {
		t.Fatalf("no token: %v", err)
	}

	server := httptest.NewServer(hub)
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.WriteJSON(map[string]string{"type": "auth", "token": "test"}); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	next := func(kind string) map[string]any {
		t.Helper()
		for {
			var frame map[string]any
			if err := conn.ReadJSON(&frame); err != nil {
				t.Fatalf("no %s frame: %v", kind, err)
			}
			if frame["type"] == kind {
				return frame
			}
		}
	}
	next("auth_ok")
	out, err := exec.Command("/bin/sh", "-c", `printf '{"id":"e-1","kind":"build.done","data":{"summary":"Done"}}' | `+p.SendCommand).CombinedOutput()
	if err != nil {
		t.Fatalf("the send script: %v: %s", err, out)
	}
	for {
		// Making the connector was a change as well.
		frame := next("connectors:changed")
		if len(frame) != 2 || frame["bot_id"] != bot.ID {
			t.Fatalf("frame: %v", frame)
		}
		if list := call("GET", path, ""); strings.Contains(list, `"kind":"build.done","result":"listed"`) {
			if strings.Contains(list, p.Token) || strings.Contains(list, "Done") {
				t.Fatal("the token or the content is in the list")
			}
			break
		}
	}

	if err := rt.Close(ctx); err != nil {
		t.Fatal(err)
	}
	stopped = true
	if strings.Contains(string(out)+logs.String(), p.Token) {
		t.Fatal("the token is in a log or an answer")
	}
	// The database file itself, with everything the audit keeps.
	if _, err := db.Writer().Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "gian-v2.db"))
	if err != nil || bytes.Contains(raw, []byte(p.Token)) || !bytes.Contains(raw, []byte("build.done")) {
		t.Fatalf("the token is in the database, or the event is not (err %v)", err)
	}
}
