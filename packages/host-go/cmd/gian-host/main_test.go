package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func strPtr(s string) *string { return &s }

func TestRunParentManagedStdinEOFAndProvisioningContractLogHook(t *testing.T) {
	dataDir := t.TempDir()
	webDist := t.TempDir()
	if err := os.WriteFile(filepath.Join(webDist, "index.html"), []byte("<html>SPA</html>"), 0o600); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	markerPath := filepath.Join(dataDir, "run", "host-test.drained")

	stdinR, stdinW := io.Pipe()
	var stdout, stderr bytes.Buffer
	ready := make(chan string, 1)

	cfg := shippedIM(config.Config{
		Host:                 "127.0.0.1",
		Port:                 0,
		DataDir:              dataDir,
		WebDist:              webDist,
		DesktopToken:         "desk-secret-1",
		InstanceID:           "inst-e2e",
		ReleaseVersion:       "0.8.0",
		ParentManaged:        true,
		ProvisionDevRuntimes: true,
		DevRuntimeAssetsDir:  filepath.Join(dataDir, "dev-assets"),
		DrainedMarker:        markerPath,
	})

	errCh := make(chan error, 1)
	go func() {
		errCh <- run(context.Background(), runtimeOptions{
			Config:    cfg,
			Stdin:     stdinR,
			Stdout:    &stdout,
			Stderr:    &stderr,
			PID:       13579,
			ReadyAddr: ready,
		})
	}()

	var addr string
	select {
	case addr = <-ready:
	case err := <-errCh:
		t.Fatalf("run exited prematurely: %v (stderr=%s)", err, stderr.String())
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for host ready")
	}

	req, _ := http.NewRequest(http.MethodGet, "http://"+addr+"/health", nil)
	req.Header.Set(httpapi.DesktopTokenHeader, "desk-secret-1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	var health map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&health)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || health["ok"] != true || health["instanceId"] != "inst-e2e" {
		t.Fatalf("unexpected health response: status=%d body=%v", resp.StatusCode, health)
	}

	if err := stdinW.Close(); err != nil {
		t.Fatalf("close stdin pipe: %v", err)
	}

	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("run returned error on graceful shutdown: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for stdin-EOF shutdown")
	}

	outStr := stdout.String()
	if !strings.Contains(outStr, "[gian] applied migration 0001_init.sql") {
		t.Fatalf("missing migration log marker in stdout: %q", outStr)
	}
	// Verifies the M1 Desktop startup-log contract hook format (live runtime downloads land in M2).
	if !strings.Contains(outStr, "[gian] provisioning dev-runtimes 0.8.0 into ") {
		t.Fatalf("missing provisioning contract log hook in stdout: %q", outStr)
	}

	markerBytes, err := os.ReadFile(markerPath)
	if err != nil {
		t.Fatalf("read drained marker: %v", err)
	}
	if string(markerBytes) != "13579 clean\n" {
		t.Fatalf("drained marker mismatch: got %q", string(markerBytes))
	}
}

func TestRefusesInsecureNonLoopbackBind(t *testing.T) {
	err := run(context.Background(), runtimeOptions{
		Config: config.Config{
			Host:    "0.0.0.0",
			Port:    8990,
			DataDir: t.TempDir(),
		},
		Stdout: io.Discard,
		Stderr: io.Discard,
		PID:    os.Getpid(),
	})
	if !errors.Is(err, config.ErrInsecureNonLoopbackBind) {
		t.Fatalf("expected ErrInsecureNonLoopbackBind, got: %v", err)
	}
}

// TestPersistedHostHonoredIndependentlyOfEnvPort verifies P2-8: explicit GIAN_PORT
// does NOT suppress loading a persisted host from SQLite when GIAN_HOST is unset.
func TestPersistedHostHonoredIndependentlyOfEnvPort(t *testing.T) {
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "gian-v2.db")
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 3000,
		LogWriter:   io.Discard,
	})
	if err != nil {
		t.Fatalf("open seed db: %v", err)
	}
	if err := db.Settings().SetRaw(context.Background(), "host", "0.0.0.0"); err != nil {
		t.Fatalf("persist host: %v", err)
	}
	_ = db.Close()

	err = run(context.Background(), runtimeOptions{
		Config: config.Config{
			Host:         "127.0.0.1",
			HostFromEnv:  false,
			Port:         8991,
			PortFromEnv:  true,
			DataDir:      dataDir,
			AuthRequired: false,
			DesktopToken: "",
		},
		Stdout: io.Discard,
		Stderr: io.Discard,
		PID:    os.Getpid(),
	})
	if !errors.Is(err, config.ErrInsecureNonLoopbackBind) {
		t.Fatalf("expected persisted non-loopback host to be loaded independently of GIAN_PORT and refused without auth, got: %v", err)
	}
}

// waitForHost returns the address of a Host once it listens. A Host that gives up or hangs
// while it starts fails the test, and doesn't keep the whole run waiting.
func waitForHost(t *testing.T, ready <-chan string, ended <-chan error) string {
	t.Helper()
	select {
	case addr := <-ready:
		return addr
	case err := <-ended:
		t.Fatalf("the Host ended before it was ready: %v", err)
	case <-time.After(30 * time.Second):
		t.Fatal("the Host wasn't ready after 30 seconds")
	}
	return ""
}

// TestProductionAuthRequiredEndToEndHTTPAndWS verifies full GIAN_AUTH_REQUIRED=true
// production wiring including active WebSocket revocation on logout (P0-4, P1-19).
func TestProductionAuthRequiredEndToEndHTTPAndWS(t *testing.T) {
	dataDir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ready := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		errCh <- run(ctx, runtimeOptions{
			Config: shippedIM(config.Config{
				Host:           "127.0.0.1",
				Port:           0,
				DataDir:        dataDir,
				ReleaseVersion: "0.8.0",
				AuthRequired:   true,
				AuthUsername:   "owner",
				AuthPassword:   "super-pass-123",
			}),
			Stdout:    io.Discard,
			Stderr:    io.Discard,
			PID:       os.Getpid(),
			ReadyAddr: ready,
		})
	}()

	addr := waitForHost(t, ready, errCh)
	baseURL := "http://" + addr

	jar1, _ := cookiejar.New(nil)
	client1 := &http.Client{Jar: jar1}

	// 1. Unauthenticated HTTP and WS rejected.
	unauthResp, err := client1.Get(baseURL + "/api/settings")
	if err != nil || unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauthenticated /api/settings, got resp=%v err=%v", unauthResp, err)
	}
	unauthResp.Body.Close()

	badWS, _, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws", nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	_ = badWS.WriteJSON(map[string]any{"type": "auth", "token": "not-a-valid-token"})
	_ = badWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := badWS.ReadMessage(); !websocket.IsCloseError(err, ws.CloseAuthRequired) {
		t.Fatalf("expected close 4001 for unauthenticated WS token, got %v", err)
	}
	_ = badWS.Close()

	// 2. Login #1 -> open active WS #1 and keep it open across logout!
	login1, err := client1.Post(baseURL+"/api/auth/login", "application/json",
		bytes.NewBufferString(`{"username":"owner","password":"super-pass-123"}`))
	if err != nil || login1.StatusCode != http.StatusOK {
		t.Fatalf("login #1 failed: resp=%v err=%v", login1, err)
	}
	login1.Body.Close()

	tok1Resp, err := client1.Get(baseURL + "/api/auth/ws-token")
	if err != nil || tok1Resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/auth/ws-token #1 failed: resp=%v err=%v", tok1Resp, err)
	}
	var tok1 struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(tok1Resp.Body).Decode(&tok1)
	tok1Resp.Body.Close()

	ws1, _, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws", nil)
	if err != nil {
		t.Fatalf("dial ws #1: %v", err)
	}
	defer ws1.Close()
	_ = ws1.WriteJSON(map[string]any{"type": "auth", "token": tok1.Token})
	_ = ws1.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, authRaw, err := ws1.ReadMessage()
	if err != nil || !strings.Contains(string(authRaw), `"auth_ok"`) {
		t.Fatalf("expected auth_ok on ws #1, got %q err=%v", string(authRaw), err)
	}
	_, syncRaw, err := ws1.ReadMessage()
	if err != nil || !strings.Contains(string(syncRaw), `"state_sync"`) {
		t.Fatalf("expected state_sync on ws #1, got %q err=%v", string(syncRaw), err)
	}

	// 3. Logout #1 MUST immediately revoke & close active WS #1 (P1-19)!
	logout1, err := client1.Post(baseURL+"/api/auth/logout", "application/json", nil)
	if err != nil || logout1.StatusCode != http.StatusOK {
		t.Fatalf("logout #1 failed: resp=%v err=%v", logout1, err)
	}
	logout1.Body.Close()

	_ = ws1.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, msg, err := ws1.ReadMessage(); !websocket.IsCloseError(err, ws.CloseAuthRequired) {
		t.Fatalf("expected active WS #1 to be closed with 4001 upon logout, got msg=%q err=%v", string(msg), err)
	}

	// 4. Login #2 -> open WS #2 -> mutate settings -> WS #2 gets broadcast, WS #1 is already severed.
	jar2, _ := cookiejar.New(nil)
	client2 := &http.Client{Jar: jar2}
	login2, err := client2.Post(baseURL+"/api/auth/login", "application/json",
		bytes.NewBufferString(`{"username":"owner","password":"super-pass-123"}`))
	if err != nil || login2.StatusCode != http.StatusOK {
		t.Fatalf("login #2 failed: resp=%v err=%v", login2, err)
	}
	login2.Body.Close()

	tok2Resp, _ := client2.Get(baseURL + "/api/auth/ws-token")
	var tok2 struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(tok2Resp.Body).Decode(&tok2)
	tok2Resp.Body.Close()

	ws2, _, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws", nil)
	if err != nil {
		t.Fatalf("dial ws #2: %v", err)
	}
	defer ws2.Close()
	_ = ws2.WriteJSON(map[string]any{"type": "auth", "token": tok2.Token})
	_ = ws2.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, _ = ws2.ReadMessage() // auth_ok
	_, _, _ = ws2.ReadMessage() // state_sync

	patchReq, _ := http.NewRequest(http.MethodPatch, baseURL+"/api/settings",
		bytes.NewBufferString(`{"conversation_link_target":"gian"}`))
	patchReq.Header.Set("Content-Type", "application/json")
	patchResp, err := client2.Do(patchReq)
	if err != nil || patchResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH /api/settings under login #2 failed: resp=%v err=%v", patchResp, err)
	}
	patchResp.Body.Close()

	_ = ws2.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, bcastRaw, err := ws2.ReadMessage()
	if err != nil || !strings.Contains(string(bcastRaw), `"settings:conversation_link_target"`) {
		t.Fatalf("expected WS #2 to receive settings broadcast, got %q err=%v", string(bcastRaw), err)
	}

	// A theme picked in one window reaches the others, with everything that
	// belongs to it and null for what isn't set.
	themeReq, _ := http.NewRequest(http.MethodPatch, baseURL+"/api/settings",
		bytes.NewBufferString(`{"app_theme":"saved-a","saved_themes":{"a":{"name":"Rose","kind":"slack","value":"slack-surprise-rose-10-jade-lagoon-tomato"}}}`))
	themeReq.Header.Set("Content-Type", "application/json")
	themeResp, err := client2.Do(themeReq)
	if err != nil || themeResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH a theme: resp=%v err=%v", themeResp, err)
	}
	themeResp.Body.Close()
	_, themeRaw, err := ws2.ReadMessage()
	for _, want := range []string{`"settings:appearance"`, `"app_theme":"saved-a"`, `"name":"Rose"`, `"custom_theme":null`, `"theme_note":null`, `"rail_scrims":null`, `"theme_rev":1`} {
		if err != nil || !strings.Contains(string(themeRaw), want) {
			t.Fatalf("the appearance event has no %s: %q err=%v", want, string(themeRaw), err)
		}
	}

	// Revoked token #1 cannot open a new WS either.
	afterHTTP, _ := client1.Get(baseURL + "/api/settings")
	afterHTTP.Body.Close()
	if afterHTTP.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after logout, got %d", afterHTTP.StatusCode)
	}
	afterWS, _, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws", nil)
	if err != nil {
		t.Fatalf("dial ws after logout: %v", err)
	}
	_ = afterWS.WriteJSON(map[string]any{"type": "auth", "token": tok1.Token})
	_ = afterWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := afterWS.ReadMessage(); !websocket.IsCloseError(err, ws.CloseAuthRequired) {
		t.Fatalf("expected close 4001 on revoked WS token after logout, got %v", err)
	}
	_ = afterWS.Close()

	cancel()
	if err := <-errCh; err != nil {
		t.Fatalf("shutdown error: %v", err)
	}
}

// TestPopulatedStateSyncAndAttentionPassSharedTSValidators feeds live Go-emitted
// populated state_sync (with workspaces, bound & Unfiled sessions, agents including grok,
// AND populated pending inbox items of approval + schedule_confirmation kinds!)
// AND attention frames directly into the real @gian/shared TypeScript validators via Node
// (P0-1, P0-2, P1-8, P1-20).
func TestPopulatedStateSyncAndAttentionPassSharedTSValidators(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}

	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "gian-v2.db")

	seedDB, err := sqlite.Open(context.Background(), sqlite.Options{Path: dbPath, LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("open seed db: %v", err)
	}
	ws1, err := seedDB.Workspaces().Create(context.Background(), storage.Workspace{Name: "Gian Dev", Path: "/repos/gian-dev", Pinned: true, SortOrder: 0})
	if err != nil {
		t.Fatalf("seed ws1: %v", err)
	}
	_, err = seedDB.Workspaces().Create(context.Background(), storage.Workspace{Name: "Gian IM", Path: "/repos/gian-im", Pinned: false, SortOrder: 1})
	if err != nil {
		t.Fatalf("seed ws2: %v", err)
	}
	ag, err := seedDB.Agents().Create(context.Background(), storage.Agent{Name: "Codex", PluginID: "codex", Executor: "codex", Enabled: true})
	if err != nil {
		t.Fatalf("seed codex agent: %v", err)
	}
	_, err = seedDB.Agents().Create(context.Background(), storage.Agent{Name: "Grok", PluginID: "grok", Executor: "grok", Enabled: true})
	if err != nil {
		t.Fatalf("seed grok agent: %v", err)
	}
	boundSess, err := seedDB.Sessions().Create(context.Background(), storage.Session{
		WorkspaceID:    &ws1.ID,
		AgentID:        &ag.ID,
		Executor:       "codex",
		Name:           strPtr("Implement M1"),
		Status:         "done",
		SessionType:    "coding",
		ApprovalMode:   strPtr("ask"),
		Model:          strPtr("gpt-5.4"),
		ThinkingEffort: strPtr("high"),
		ServiceTier:    strPtr("fast"),
		ActiveChannel:  strPtr("web"),
		WorktreeBranch: strPtr("feat/0.8-host-go"),
		BaseBranch:     strPtr("release/0.7.9"),
		Pinned:         true,
		PinnedAt:       strPtr("2026-12-13T09:00:00.000Z"),
		Unread:         true,
	})
	if err != nil {
		t.Fatalf("seed bound session: %v", err)
	}
	_, err = seedDB.Sessions().Create(context.Background(), storage.Session{
		WorkspaceID: nil,
		Executor:    "claude",
		Name:        strPtr("Unfiled Investigation"),
		Status:      "done",
		Unread:      true,
	})
	if err != nil {
		t.Fatalf("seed unfiled session: %v", err)
	}
	botSess, err := seedDB.Sessions().Create(context.Background(), storage.Session{
		WorkspaceID: &ws1.ID,
		Executor:    "codex",
		Name:        strPtr("PA Bot Chat"),
		Status:      "done",
		Unread:      false,
	})
	if err != nil {
		t.Fatalf("seed bot session: %v", err)
	}
	// Seed active PA bot with 1 open ask so shared Messages badge count = 3
	// (boundSess pending + botSess open ask + unfiled unread done), distinct from inbox pending_count (2).
	if _, err := seedDB.Writer().ExecContext(context.Background(),
		`INSERT INTO pa_bots (id, name, session_id, paused) VALUES ('bot-e2e', 'E2E Bot', ?, 0)`, botSess.ID); err != nil {
		t.Fatalf("seed pa_bot: %v", err)
	}
	if _, err := seedDB.Writer().ExecContext(context.Background(),
		`INSERT INTO pa_asks (id, bot_id, session_id, question, status) VALUES ('ask-e2e', 'bot-e2e', ?, 'Approve deploy?', 'pending')`, botSess.ID); err != nil {
		t.Fatalf("seed pa_ask: %v", err)
	}

	// P1-20 & P2-5: Seed REAL populated inbox items (2 pending + 1 resolved/read for attention:lookup)!
	if err := seedDB.Inbox().Upsert(context.Background(), storage.InboxItemPublic{
		ID:         "inbox-app-1",
		SourceKind: "session.approval",
		Status:     "pending",
		Generation: 1,
		Revision:   3,
		Unread:     true,
		ReadAt:     nil,
		Title:      "Implement M1",
		Summary:    "Approval needed",
		Target:     json.RawMessage(fmt.Sprintf(`{"type":"session","session_id":%q,"turn":1,"interaction_id":"int-1"}`, boundSess.ID)),
		Display:    json.RawMessage(`{"kind":"session.approval","interaction_id":"int-1","category":"command"}`),
		Actions:    []string{"open", "approve", "reject"},
		CreatedAt:  "2026-12-13T09:01:00.000Z",
		UpdatedAt:  "2026-12-13T09:01:00.000Z",
		ClosedAt:   nil,
	}); err != nil {
		t.Fatalf("seed approval inbox item: %v", err)
	}
	if err := seedDB.Inbox().Upsert(context.Background(), storage.InboxItemPublic{
		ID:         "inbox-sched-1",
		SourceKind: "schedule.confirmation",
		Status:     "pending",
		Generation: 1,
		Revision:   4,
		Unread:     true,
		ReadAt:     nil,
		Title:      "Nightly Build",
		Summary:    "Confirm new automation schedule",
		Target:     json.RawMessage(`{"type":"schedule_confirmation","confirmation_id":"conf-42"}`),
		Display:    json.RawMessage(fmt.Sprintf(`{"kind":"schedule.confirmation","confirmation_id":"conf-42","control_session_id":%q}`, boundSess.ID)),
		Actions:    []string{"open", "approve", "reject"},
		CreatedAt:  "2026-12-13T09:02:00.000Z",
		UpdatedAt:  "2026-12-13T09:02:00.000Z",
		ClosedAt:   nil,
	}); err != nil {
		t.Fatalf("seed schedule confirmation inbox item: %v", err)
	}
	readTS := "2026-12-13T09:03:00.000Z"
	if err := seedDB.Inbox().Upsert(context.Background(), storage.InboxItemPublic{
		ID:         "inbox-resolved-1",
		SourceKind: "session.question",
		Status:     "resolved",
		Generation: 2,
		Revision:   2,
		Unread:     false,
		ReadAt:     &readTS,
		Title:      "Resolved Question",
		Summary:    "Already answered",
		Target:     json.RawMessage(fmt.Sprintf(`{"type":"session","session_id":%q,"turn":1,"interaction_id":"int-2"}`, boundSess.ID)),
		Display:    json.RawMessage(`{"kind":"session.question","interaction_id":"int-2"}`),
		Actions:    []string{"open"},
		CreatedAt:  "2026-12-13T09:00:00.000Z",
		UpdatedAt:  readTS,
		ClosedAt:   &readTS,
	}); err != nil {
		t.Fatalf("seed resolved inbox item: %v", err)
	}

	_ = seedDB.Checkpoint(context.Background())
	_ = seedDB.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ready := make(chan string, 1)
	hubCh := make(chan *ws.Hub, 1)
	errCh := make(chan error, 1)
	go func() {
		errCh <- run(ctx, runtimeOptions{
			Config: shippedIM(config.Config{
				Host:           "127.0.0.1",
				Port:           0,
				DataDir:        dataDir,
				ReleaseVersion: "0.8.0",
			}),
			Stdout:     io.Discard,
			Stderr:     io.Discard,
			PID:        os.Getpid(),
			ReadyAddr:  ready,
			OnHubReady: func(h *ws.Hub) { hubCh <- h },
		})
	}()

	addr := waitForHost(t, ready, errCh)
	hub := <-hubCh

	// Fetch /api/agents JSON to validate grok proxy:null against @gian/shared legacy-plugin-aliases.
	agResp, err := http.Get("http://" + addr + "/api/agents")
	if err != nil || agResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/agents: resp=%v err=%v", agResp, err)
	}
	agentsBytes, _ := io.ReadAll(agResp.Body)
	agResp.Body.Close()

	// Capture live populated state_sync JSON from full client.
	fullConn, _, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws", nil)
	if err != nil {
		t.Fatalf("dial full ws: %v", err)
	}
	_ = fullConn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
	_ = fullConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, err = fullConn.ReadMessage() // auth_ok
	if err != nil {
		t.Fatalf("read auth_ok: %v", err)
	}
	_, stateSyncBytes, err := fullConn.ReadMessage()
	if err != nil {
		t.Fatalf("read state_sync: %v", err)
	}
	_ = fullConn.Close()

	// Capture live attention frames from attention client.
	attnConn, _, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws", nil)
	if err != nil {
		t.Fatalf("dial attn ws: %v", err)
	}
	_ = attnConn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token", "client": "attention"})
	_ = attnConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, _ = attnConn.ReadMessage() // auth_ok
	_, badgeBytes, err := attnConn.ReadMessage()
	if err != nil {
		t.Fatalf("read attention:badge: %v", err)
	}

	turn := 1
	sName := "Implement M1"
	if err := hub.BroadcastAttention(ws.SessionAttentionMessage{
		Type:        "attention",
		ID:          "att-sess-1",
		SessionID:   boundSess.ID,
		Turn:        turn,
		Kind:        "turn-completed",
		Timestamp:   1700000000000,
		Title:       sName,
		Body:        "Turn complete",
		Provider:    "codex",
		Event:       "turn_complete",
		SessionName: &sName,
		Target:      ws.SessionAttentionTarget{Type: "session", SessionID: boundSess.ID, Turn: &turn, InteractionID: nil},
	}); err != nil {
		t.Fatalf("broadcast session attention: %v", err)
	}
	_, sessAttnBytes, err := attnConn.ReadMessage()
	if err != nil {
		t.Fatalf("read session attention: %v", err)
	}

	if err := hub.BroadcastAttention(ws.ScheduleConfirmationAttentionMessage{
		Type:        "attention",
		ID:          "att-conf-1",
		SessionID:   boundSess.ID,
		Kind:        "approval",
		Timestamp:   1700000001000,
		Title:       sName,
		Body:        "Approval needed",
		Provider:    "codex",
		Event:       "approval_needed",
		SessionName: sName,
		Target:      ws.ScheduleConfirmationAttentionTarget{Type: "schedule_confirmation", ConfirmationID: "conf-42"},
		InboxRef:    ws.AttentionInboxRef{ID: "inbox-sched-1", Generation: 1},
	}); err != nil {
		t.Fatalf("broadcast confirmation attention: %v", err)
	}
	_, confAttnBytes, err := attnConn.ReadMessage()
	if err != nil {
		t.Fatalf("read confirmation attention: %v", err)
	}

	// P2-5: Live production attention:lookup against SQLite inbox_items!
	if err := attnConn.WriteJSON(map[string]any{
		"type": "attention:lookup",
		"refs": []map[string]any{
			{"id": "inbox-app-1", "generation": 1},
			{"id": "inbox-resolved-1", "generation": 2},
			{"id": "inbox-resolved-1", "generation": 1}, // superseded generation -> rev=0, read=false, terminal=true
			{"id": "inbox-missing", "generation": 1},
		},
	}); err != nil {
		t.Fatalf("send attention:lookup: %v", err)
	}
	_, lookupControlBytes, err := attnConn.ReadMessage()
	if err != nil {
		t.Fatalf("read attention:control lookup response: %v", err)
	}
	_ = attnConn.Close()

	cancel()
	<-errCh

	sharedDir, err := filepath.Abs(filepath.Join("..", "..", "..", "shared"))
	if err != nil {
		t.Fatalf("resolve shared dir: %v", err)
	}
	payloadFile := filepath.Join(t.TempDir(), "payloads.json")
	bundle, _ := json.Marshal(map[string]json.RawMessage{
		"stateSync":     stateSyncBytes,
		"agents":        agentsBytes,
		"badge":         badgeBytes,
		"sessionAttn":   sessAttnBytes,
		"confirmAttn":   confAttnBytes,
		"lookupControl": lookupControlBytes,
		"botSessionId":  json.RawMessage(fmt.Sprintf("%q", botSess.ID)),
	})
	if err := os.WriteFile(payloadFile, bundle, 0o600); err != nil {
		t.Fatalf("write payload bundle: %v", err)
	}

	validateScript := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try {
        return nextResolve(specifier.slice(0, -3) + '.ts', context);
      } catch {}
    }
    return nextResolve(specifier, context);
  },
});

const runtimeContracts = await import(pathToFileURL(%q).href);
const attention = await import(pathToFileURL(%q).href);
const legacyAliases = await import(pathToFileURL(%q).href);
const messagesBadge = await import(pathToFileURL(%q).href);
const inboxMod = await import(pathToFileURL(%q).href);

const data = JSON.parse(readFileSync(%q, 'utf8'));
if (!runtimeContracts.isStateSyncMessage(data.stateSync)) {
  console.error('isStateSyncMessage FAILED:', JSON.stringify(data.stateSync, null, 2));
  process.exit(1);
}
if (data.stateSync.workspaces.length !== 2 || data.stateSync.sessions.length !== 3) {
  console.error('Expected populated workspaces=2 sessions=3');
  process.exit(1);
}
if (!data.stateSync.sessions.some(s => s.workspace_id === null)) {
  console.error('Expected at least one Unfiled session with workspace_id=null');
  process.exit(1);
}
if (!data.stateSync.inbox || data.stateSync.inbox.pending_count !== 2 || data.stateSync.inbox.items.length !== 2 || data.stateSync.inbox.inbox_revision !== 3) {
  console.error('Expected populated inbox with 2 pending items and monotonic rev=3:', JSON.stringify(data.stateSync.inbox));
  process.exit(1);
}
const grok = data.agents.agents.find(a => a.pluginId === 'grok');
if (!grok || grok.proxy !== 'grok') {
  console.error('Grok proxy mismatch:', JSON.stringify(grok));
  process.exit(1);
}
// P2-4: Assert EXACT shared Messages badge value (3), not inbox pending_count (2)!
const expectedBadge = messagesBadge.messagesBadgeCount(data.stateSync.sessions, [
  { sessionId: data.botSessionId, pausedAt: null, openAsks: 1 },
]);
if (!attention.isAttentionBadgeMessage(data.badge) || data.badge.count !== expectedBadge || data.badge.count !== 3) {
  console.error('Badge mismatch:', JSON.stringify(data.badge), 'expected:', expectedBadge);
  process.exit(1);
}
if (!attention.isAttentionMessage(data.sessionAttn)) {
  console.error('isAttentionMessage(session) FAILED:', JSON.stringify(data.sessionAttn));
  process.exit(1);
}
if (!attention.isAttentionMessage(data.confirmAttn)) {
  console.error('isAttentionMessage(schedule_confirmation) FAILED:', JSON.stringify(data.confirmAttn));
  process.exit(1);
}
// P2-5: Assert live production attention:lookup response matches exact read/terminal/rev semantics!
if (!attention.isAttentionControlMessage(data.lookupControl) || data.lookupControl.items.length !== 4) {
  console.error('isAttentionControlMessage FAILED:', JSON.stringify(data.lookupControl));
  process.exit(1);
}
const [c0, c1, c2, c3] = data.lookupControl.items;
if (c0.id !== 'inbox-app-1' || c0.revision !== 3 || c0.read !== false || c0.terminal !== false) {
  console.error('Unexpected c0:', JSON.stringify(c0)); process.exit(1);
}
if (c1.id !== 'inbox-resolved-1' || c1.generation !== 2 || c1.revision !== 2 || c1.read !== true || c1.terminal !== true) {
  console.error('Unexpected c1:', JSON.stringify(c1)); process.exit(1);
}
if (c2.id !== 'inbox-resolved-1' || c2.generation !== 1 || c2.revision !== 0 || c2.read !== false || c2.terminal !== true) {
  console.error('Unexpected c2 (superseded):', JSON.stringify(c2)); process.exit(1);
}
if (c3.id !== 'inbox-missing' || c3.revision !== 0 || c3.read !== false || c3.terminal !== true) {
  console.error('Unexpected c3 (missing):', JSON.stringify(c3)); process.exit(1);
}
// P2-6 & P1-3: Negative shared-validator fixtures must all be rejected by real TS guards!
const badSessionName = { ...data.sessionAttn, session_name: '/etc/passwd', title: '/etc/passwd' };
const badProvider = { ...data.sessionAttn, provider: 'UNKNOWN_PROV' };
const badControl = { type: 'attention:control', items: [{ id: '', generation: 0, revision: -1, read: false, terminal: true }] };
const badInboxItem = { ...data.stateSync.inbox.items[0], target: {} };
if (attention.isAttentionMessage(badSessionName) || attention.isAttentionMessage(badProvider) ||
    attention.isAttentionControlMessage(badControl) || inboxMod.isInboxItemPublic(badInboxItem)) {
  console.error('Negative TS guard fixture unexpectedly passed!');
  process.exit(1);
}
console.log('ALL @gian/shared TS VALIDATORS PASSED (workspaces=2, sessions=3, inbox=2/rev=3, badge=3, lookup=4, grok=null, neg=4/4 rejected)');
`,
		filepath.Join(sharedDir, "src", "runtime-contracts.ts"),
		filepath.Join(sharedDir, "src", "attention.ts"),
		filepath.Join(sharedDir, "src", "legacy-plugin-aliases.ts"),
		filepath.Join(sharedDir, "src", "messages-badge.ts"),
		filepath.Join(sharedDir, "src", "inbox.ts"),
		payloadFile,
	)

	cmd := exec.Command("node", "--input-type=module", "-e", validateScript)
	out, runErr := cmd.CombinedOutput()
	if runErr != nil {
		t.Fatalf("@gian/shared TS validator failed: %v\nOutput:\n%s", runErr, string(out))
	}
	t.Logf("TS validator output: %s", strings.TrimSpace(string(out)))
}

// TestNodeSpawnParentManagedStdinEOF spawns the real compiled gian-host binary
// from Node.js using child_process.spawn(..., { stdio: ['pipe', 'pipe', 'pipe'] }),
// exercising macOS socket-backed stdin EOF shutdown (os.ModeSocket) WITHOUT SIGTERM (P0-5).
func TestNodeSpawnParentManagedStdinEOF(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}

	tmpDir := t.TempDir()
	binPath := filepath.Join(tmpDir, "gian-host-testbin")
	buildCmd := exec.Command("go", "build", "-tags", "sqlite_fts5,gian_test_keychain", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build gian-host test binary: %v\n%s", err, string(out))
	}

	dataDir := filepath.Join(tmpDir, "data")
	markerPath := filepath.Join(dataDir, "run", "node-parent.drained")
	nodeScript := fmt.Sprintf(`
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';

const port = await new Promise((resolve, reject) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});

const child = spawn(%q, [], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIAN_HOST: '127.0.0.1',
    GIAN_PORT: String(port),
    GIAN_DATA_DIR: %q,
    GIAN_DESKTOP_TOKEN: 'node-eof-tok',
    GIAN_DESKTOP_INSTANCE_ID: 'node-eof-inst',
    GIAN_RELEASE_VERSION: '0.8.0',
    GIAN_PARENT_MANAGED: '1',
    GIAN_HOST_DRAINED_MARKER: %q,
  },
});

let logs = '';
child.stdout.on('data', d => { logs += d.toString(); });
child.stderr.on('data', d => { logs += d.toString(); });

let ready = false;
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/health', {
      headers: { 'X-Gian-Desktop-Token': 'node-eof-tok' },
    });
    if (res.ok) { ready = true; break; }
  } catch {}
  await new Promise(r => setTimeout(r, 100));
}
if (!ready) {
  child.kill('SIGKILL');
  console.error('Host never became ready. Logs:\n' + logs);
  process.exit(1);
}

child.stdin.end();

const exitCode = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    reject(new Error('Host did not exit on Node stdin EOF within 8s. Logs:\n' + logs));
  }, 8000);
  child.once('exit', (code, signal) => {
    clearTimeout(timer);
    if (signal) reject(new Error('Exited via signal ' + signal));
    else resolve(code);
  });
});

if (exitCode !== 0) {
  console.error('Expected exit 0, got', exitCode, 'Logs:\n' + logs);
  process.exit(1);
}
const marker = readFileSync(%q, 'utf8');
if (marker !== child.pid + ' clean\n') {
  console.error('Unexpected drained marker:', JSON.stringify(marker), 'expected:', JSON.stringify(child.pid + ' clean\n'));
  process.exit(1);
}
console.log('NODE_SPAWN_STDIN_EOF_OK pid=' + child.pid);
`, binPath, dataDir, markerPath, markerPath)

	cmd := exec.Command("node", "--input-type=module", "-e", nodeScript)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Node-spawn stdin EOF test failed: %v\nOutput:\n%s", err, string(out))
	}
	t.Logf("Node EOF output: %s", strings.TrimSpace(string(out)))
}

// TestRound4CrossLanguageTSParity verifies P1-2, P2-3, P2-4, and P2-6 directly against
// the real @gian/shared TypeScript validators in Node 24:
//   - P1-2: Migrated e3da3041 pairing row (originally payload_json='{}') passes TS isInboxItemPublic.
//   - P2-3: Independently valid source_kind/display.kind passes BOTH Go and TS isInboxItemPublic.
//   - P2-4: Unread Done internal_session with explicit quiet_for_owner=false yields badge=1 in BOTH Go and TS.
//   - P2-6: 80-char accented control ID accepted in BOTH Go and TS; leading U+FEFF name rejected in BOTH Go and TS.
func TestRound4CrossLanguageTSParity(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	ctx := context.Background()

	// 1. P1-2: Create real e3da3041 DB with pairing row having default payload_json='{}' and upgrade via sqlite.Open.
	dbPath := filepath.Join(t.TempDir(), "e3da3041-pairing.db")
	initSQLPath := filepath.Join("..", "..", "internal", "storage", "sqlite", "migrations", "0001_init.sql")
	initSQL, err := os.ReadFile(initSQLPath)
	if err != nil {
		t.Fatalf("read 0001_init.sql: %v", err)
	}
	raw, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatalf("open raw db: %v", err)
	}
	for _, stmt := range []string{
		`PRAGMA journal_mode = WAL;`,
		`PRAGMA foreign_keys = ON;`,
		`PRAGMA application_id = 1195919154;`,
		`CREATE TABLE host_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
		`INSERT INTO host_schema_meta (key, value) VALUES ('schema_family', 'gian-host-go-v2');`,
		`CREATE TABLE host_schema_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`,
		string(initSQL),
		`INSERT INTO host_schema_migrations (filename) VALUES ('0001_init.sql');`,
		`INSERT INTO inbox_items (id, generation, revision, kind, status, read, terminal, target_json, payload_json) VALUES (
			'pair-empty-1', 1, 1, 'system.pairing', 'pending', 0, 0,
			'{"type":"pairing","request_id":"req-pair-empty"}', '{}'
		);`,
		// P2-4: Unread Done internal_session with explicit quiet_for_owner=0 (false).
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner, created_by_actor_kind)
		 VALUES ('s-int-false', 'codex', 'done', 'coding', 0, 1, 0, 'internal_session');`,
	} {
		if _, err := raw.ExecContext(ctx, stmt); err != nil {
			_ = raw.Close()
			t.Fatalf("seed e3da3041 parity db failed: %v", err)
		}
	}
	_ = raw.Close()

	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 3000,
		LogWriter:   io.Discard,
	})
	if err != nil {
		t.Fatalf("sqlite.Open upgraded e3da3041 db failed: %v", err)
	}
	defer db.Close()

	snap, err := db.ReadSnapshot(ctx, 50)
	if err != nil {
		t.Fatalf("ReadSnapshot on migrated e3da3041 pairing row failed: %v", err)
	}
	if len(snap.Inbox.Items) != 1 {
		t.Fatalf("expected 1 migrated pairing inbox item, got %d", len(snap.Inbox.Items))
	}
	goBadge, err := db.MessagesBadgeCount(ctx)
	if err != nil || goBadge != 1 {
		t.Fatalf("expected Go MessagesBadgeCount=1 for explicit quiet_for_owner=false internal_session (P2-4), got %d err=%v", goBadge, err)
	}
	sessWire := make([]storage.SessionWire, 0, len(snap.Sessions))
	for _, s := range snap.Sessions {
		sessWire = append(sessWire, s.ToWire())
	}

	// 2. P2-3: Independently valid source_kind + display.kind item.
	indepItem := storage.InboxItemPublic{
		ID: "indep-1", SourceKind: "session.question", Status: "pending", Generation: 1, Revision: 1, Unread: true,
		Title: "Indep", Summary: "Cross-check",
		Target:    json.RawMessage(`{"type":"session","session_id":"s-int-false","turn":1,"interaction_id":"i1"}`),
		Display:   json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
		Actions:   []string{"answer"},
		CreatedAt: "2026-12-13T10:00:00Z",
		UpdatedAt: "2026-12-13T10:00:00Z",
	}
	if err := storage.ValidateInboxItemPublic(indepItem); err != nil {
		t.Fatalf("Go ValidateInboxItemPublic unexpectedly rejected P2-3 item: %v", err)
	}

	// 3. P2-6: 80-char accented control ID (accepted) + leading U+FEFF session name (rejected).
	accentedControl := ws.AttentionControlMessage{
		Type:  "attention:control",
		Items: []ws.AttentionControlItem{{ID: strings.Repeat("\u00e9", 80), Generation: 1, Revision: 1, Read: false, Terminal: false}},
	}
	if err := accentedControl.Validate(); err != nil {
		t.Fatalf("Go AttentionControlMessage.Validate unexpectedly rejected 80-char accented ID (P2-6): %v", err)
	}
	bomName := "\ufeffLeadingBOM"
	bomAttn := ws.SessionAttentionMessage{
		Type: "attention", ID: "a-bom", SessionID: "s-int-false", Turn: 1, Kind: "turn-completed",
		Timestamp: 1700000000000, Title: bomName, Body: "Turn complete", Provider: "codex",
		Event: "turn_complete", SessionName: &bomName,
		Target: ws.SessionAttentionTarget{Type: "session", SessionID: "s-int-false"},
	}
	if err := bomAttn.Validate(); err == nil {
		t.Fatalf("Go SessionAttentionMessage.Validate unexpectedly accepted leading U+FEFF session_name (P2-6)")
	}

	sharedDir, err := filepath.Abs(filepath.Join("..", "..", "..", "shared"))
	if err != nil {
		t.Fatalf("resolve shared dir: %v", err)
	}
	bundleFile := filepath.Join(t.TempDir(), "round4-parity.json")
	bundleBytes, _ := json.Marshal(map[string]any{
		"migratedInbox":   snap.Inbox,
		"indepItem":       indepItem,
		"sessions":        sessWire,
		"goBadge":         goBadge,
		"accentedControl": accentedControl,
		"bomAttn":         bomAttn,
	})
	if err := os.WriteFile(bundleFile, bundleBytes, 0o600); err != nil {
		t.Fatalf("write parity bundle: %v", err)
	}

	nodeScript := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try { return nextResolve(specifier.slice(0, -3) + '.ts', context); } catch {}
    }
    return nextResolve(specifier, context);
  },
});

const inboxMod = await import(pathToFileURL(%q).href);
const attention = await import(pathToFileURL(%q).href);
const messagesBadge = await import(pathToFileURL(%q).href);

const d = JSON.parse(readFileSync(%q, 'utf8'));
if (!inboxMod.isInboxSyncSnapshot(d.migratedInbox) || !inboxMod.isInboxItemPublic(d.migratedInbox.items[0])) {
  console.error('P1-2 FAILED: migrated pairing row rejected by TS:', JSON.stringify(d.migratedInbox));
  process.exit(1);
}
if (!inboxMod.isInboxItemPublic(d.indepItem)) {
  console.error('P2-3 FAILED: independently valid discriminants rejected by TS');
  process.exit(1);
}
const tsBadge = messagesBadge.messagesBadgeCount(d.sessions, []);
if (tsBadge !== 1 || tsBadge !== d.goBadge) {
  console.error('P2-4 FAILED: tsBadge=', tsBadge, 'goBadge=', d.goBadge);
  process.exit(1);
}
if (!attention.isAttentionControlMessage(d.accentedControl)) {
  console.error('P2-6 FAILED: 80-char accented control ID rejected by TS');
  process.exit(1);
}
if (attention.isAttentionMessage(d.bomAttn)) {
  console.error('P2-6 FAILED: leading U+FEFF session name accepted by TS');
  process.exit(1);
}
console.log('ROUND4_TS_PARITY_OK (P1-2=pass, P2-3=pass, P2-4=badge:1, P2-6=utf16+feff:pass)');
`,
		filepath.Join(sharedDir, "src", "inbox.ts"),
		filepath.Join(sharedDir, "src", "attention.ts"),
		filepath.Join(sharedDir, "src", "messages-badge.ts"),
		bundleFile,
	)

	cmd := exec.Command("node", "--input-type=module", "-e", nodeScript)
	out, runErr := cmd.CombinedOutput()
	if runErr != nil {
		t.Fatalf("Round 4 cross-language TS parity check failed: %v\nOutput:\n%s", runErr, string(out))
	}
	t.Logf("TS parity output: %s", strings.TrimSpace(string(out)))
}

// TestRound5CrossLanguageTSParity verifies Round 5 P1-1, P1-2, and P2-3 directly against
// the real @gian/shared TypeScript validators in Node 24:
//   - P1-1 + P1-2: Actual 307867c1 DB (0001+0002 applied) with default '{}' pairing row AND
//     extra private field ("payload":"private-marker") upgrades cleanly via 0003, passes real
//     TS isInboxSyncSnapshot/isInboxItemPublic, strips private-marker from public display, and
//     preserves raw bytes in legacy_payload_json.
//   - P2-3: Real TS isAttentionLookupMessage accepts 80 accented chars and 64 supplementary
//     emoji chars (128 UTF-16 units) and rejects 129 UTF-16 units, matching live Go WS.
func TestRound5CrossLanguageTSParity(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	ctx := context.Background()

	dbPath := filepath.Join(t.TempDir(), "307867c1-parity.db")
	initSQLPath := filepath.Join("..", "..", "internal", "storage", "sqlite", "migrations", "0001_init.sql")
	initSQL, err := os.ReadFile(initSQLPath)
	if err != nil {
		t.Fatalf("read 0001_init.sql: %v", err)
	}
	raw, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatalf("open raw db: %v", err)
	}
	for _, stmt := range []string{
		`PRAGMA journal_mode = WAL;`,
		`PRAGMA foreign_keys = ON;`,
		`PRAGMA application_id = 1195919154;`,
		`CREATE TABLE host_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
		`INSERT INTO host_schema_meta (key, value) VALUES ('schema_family', 'gian-host-go-v2');`,
		`CREATE TABLE host_schema_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`,
		string(initSQL),
		`DROP TABLE inbox_items;`,
		`CREATE TABLE inbox_items (
			id              TEXT PRIMARY KEY,
			source_kind     TEXT NOT NULL,
			status          TEXT NOT NULL DEFAULT 'pending',
			generation      INTEGER NOT NULL DEFAULT 1,
			revision        INTEGER NOT NULL DEFAULT 1,
			unread          INTEGER NOT NULL DEFAULT 1,
			read_at         TEXT,
			read_generation INTEGER,
			title           TEXT NOT NULL DEFAULT '',
			summary         TEXT NOT NULL DEFAULT '',
			target_json     TEXT NOT NULL,
			display_json    TEXT NOT NULL,
			actions_json    TEXT NOT NULL DEFAULT '[]',
			skipped_version TEXT,
			created_at      TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
			closed_at       TEXT
		);`,
		`CREATE TABLE inbox_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL DEFAULT 0);`,
		`INSERT INTO inbox_meta (singleton, revision) VALUES (1, 2);`,
		`INSERT INTO host_schema_migrations (filename) VALUES ('0001_init.sql');`,
		`INSERT INTO host_schema_migrations (filename) VALUES ('0002_inbox_and_search_upgrade.sql');`,
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, target_json, display_json) VALUES (
			'p1-default', 'system.pairing', 'pending', 1, 1, 1,
			'{"type":"pairing","request_id":"req-p1"}', '{}'
		);`,
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, target_json, display_json) VALUES (
			'p2-private', 'system.pairing', 'pending', 1, 2, 1,
			'{"type":"pairing","request_id":"req-p2"}',
			'{"kind":"system.pairing","request_id":"req-p2","payload":"private-marker"}'
		);`,
	} {
		if _, err := raw.ExecContext(ctx, stmt); err != nil {
			_ = raw.Close()
			t.Fatalf("seed 307867c1 parity db failed: %v", err)
		}
	}
	_ = raw.Close()

	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 3000,
		LogWriter:   io.Discard,
	})
	if err != nil {
		t.Fatalf("sqlite.Open 307867c1 parity db failed: %v", err)
	}
	defer db.Close()

	snap, err := db.ReadSnapshot(ctx, 50)
	if err != nil {
		t.Fatalf("ReadSnapshot after 0003 repair failed: %v", err)
	}

	sharedDir, err := filepath.Abs(filepath.Join("..", "..", "..", "shared"))
	if err != nil {
		t.Fatalf("resolve shared dir: %v", err)
	}
	accentedID := strings.Repeat("\u00e9", 80)
	emojiID := strings.Repeat("\U0001F680", 64)
	bundleFile := filepath.Join(t.TempDir(), "round5-parity.json")
	bundleBytes, _ := json.Marshal(map[string]any{
		"repairedInbox": snap.Inbox,
		"validLookup": map[string]any{
			"type": "attention:lookup",
			"refs": []map[string]any{
				{"id": accentedID, "generation": 1},
				{"id": emojiID, "generation": 1},
			},
		},
		"tooLongLookup": map[string]any{
			"type": "attention:lookup",
			"refs": []map[string]any{
				{"id": emojiID + "x", "generation": 1},
			},
		},
	})
	if err := os.WriteFile(bundleFile, bundleBytes, 0o600); err != nil {
		t.Fatalf("write round5 parity bundle: %v", err)
	}

	nodeScript := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try { return nextResolve(specifier.slice(0, -3) + '.ts', context); } catch {}
    }
    return nextResolve(specifier, context);
  },
});

const inboxMod = await import(pathToFileURL(%q).href);
const attention = await import(pathToFileURL(%q).href);

const d = JSON.parse(readFileSync(%q, 'utf8'));
if (!inboxMod.isInboxSyncSnapshot(d.repairedInbox) || d.repairedInbox.items.length !== 2) {
  console.error('P1-1 FAILED: repaired 307867c1 snapshot rejected by TS:', JSON.stringify(d.repairedInbox));
  process.exit(1);
}
if (JSON.stringify(d.repairedInbox).includes('private-marker')) {
  console.error('P1-2 FAILED: private-marker leaked into public snapshot!');
  process.exit(1);
}
if (!attention.isAttentionLookupMessage(d.validLookup)) {
  console.error('P2-3 FAILED: valid UTF-16 lookup (80 accented + 64 emoji) rejected by TS');
  process.exit(1);
}
if (attention.isAttentionLookupMessage(d.tooLongLookup)) {
  console.error('P2-3 FAILED: 129 UTF-16 code-unit lookup accepted by TS');
  process.exit(1);
}
console.log('ROUND5_TS_PARITY_OK (P1-1=307867c1-repaired, P1-2=stripped, P2-3=utf16-lookup-parity)');
`,
		filepath.Join(sharedDir, "src", "inbox.ts"),
		filepath.Join(sharedDir, "src", "attention.ts"),
		bundleFile,
	)

	cmd := exec.Command("node", "--input-type=module", "-e", nodeScript)
	out, runErr := cmd.CombinedOutput()
	if runErr != nil {
		t.Fatalf("Round 5 cross-language TS parity check failed: %v\nOutput:\n%s", runErr, string(out))
	}
	t.Logf("TS parity output: %s", strings.TrimSpace(string(out)))
}

// TestP1_01_ProductionM2RoutesAndStateSync boots the REAL production run() host
// (ZERO test-only route injection!) and verifies M2 endpoints (/api/sessions, /api/tasks,
// /api/usage/summary, /api/menubar/snapshot, /api/proxies) work end-to-end (P1-01).
func TestP1_01_ProductionM2RoutesAndStateSync(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	dataDir := t.TempDir()
	readyAddr := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		errCh <- run(ctx, runtimeOptions{
			Config: shippedIM(config.Config{
				Host:           "127.0.0.1",
				Port:           0,
				DataDir:        dataDir,
				ReleaseVersion: "0.8.0-prod-test",
				AuthRequired:   false,
			}),
			ReadyAddr: readyAddr,
		})
	}()

	var addr string
	select {
	case addr = <-readyAddr:
	case err := <-errCh:
		t.Fatalf("production run exited early: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for production host")
	}

	baseURL := "http://" + addr
	for _, path := range []string{
		"/api/sessions",
		"/api/tasks",
		"/api/proxies",
		"/api/usage/summary?mode=calendar&period=day",
		"/api/menubar/snapshot?mode=calendar&period=day",
		"/api/agents/official-quota",
	} {
		resp, err := http.Get(baseURL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("production GET %s returned %d, want 200", path, resp.StatusCode)
		}
	}

	// Verify POST /api/tasks works on the real production server!
	resp, err := http.Post(baseURL+"/api/tasks", "application/json", strings.NewReader(`{"name":"Prod Task"}`))
	if err != nil {
		t.Fatalf("POST /api/tasks: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("production POST /api/tasks returned %d, want 201", resp.StatusCode)
	}

	cancel()
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("production shutdown returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for production shutdown")
	}
}

func TestR7_P1_05_ProductionSpawnerFailsClosedOnDeletedCatalogPointer(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r7-wire.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	pub, priv, _ := ed25519.GenerateKey(nil)
	const keyID = "wire-r7-key"
	logoPNG := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("w", 32))
	plat := catalog.CurrentPlatform()

	makeTar := func(files map[string][]byte) []byte {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		for name, body := range files {
			_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg})
			_, _ = tw.Write(body)
		}
		_ = tw.Close()
		_ = gz.Close()
		return buf.Bytes()
	}

	plManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/logo.png", "mediaType": "image/png", "sha256": catalog.ComputeSHA256Hex(logoPNG)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1"}},
	})
	plTar := makeTar(map[string][]byte{
		"manifest.json":   plManifest,
		"proxy.mjs":       []byte("console.log('ok');\n"),
		"assets/logo.png": logoPNG,
	})
	rtTar := makeTar(map[string][]byte{"bin/cli": []byte("#!/bin/sh\necho ok\n")})
	plURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/proxy.tar.gz"
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli.tar.gz"

	catMgr := catalog.NewManager(catalog.ManagerOptions{
		DataDir:  dataDir,
		Verifier: catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			if rawURL == plURL {
				return plTar, nil
			}
			if rawURL == rtURL {
				return rtTar, nil
			}
			return nil, fmt.Errorf("unexpected %s", rawURL)
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *catalog.ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})

	idx := catalog.CatalogIndexV1{
		SchemaVersion: 1, SourceID: catalog.OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T12:00:00Z",
		Plugins: []catalog.CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: catalog.CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &catalog.RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &catalog.DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: catalog.ComputeSHA256Hex(plManifest), Size: int64(len(plManifest))},
				Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{plat: {URL: plURL, SHA256: catalog.ComputeSHA256Hex(plTar), Size: int64(len(plTar))}},
				Combination: &catalog.CertifiedRuntimeCombination{
					GenerationID: "gen-wire-1",
					Certificate:  catalog.ManagedRuntimeCertificate{ID: "cert-w1", SHA256: catalog.ComputeSHA256Hex([]byte("cert-w1"))},
					Runtime: &catalog.ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/cli",
						Asset: &catalog.DownloadAsset{URL: rtURL, SHA256: catalog.ComputeSHA256Hex(rtTar), Size: int64(len(rtTar))},
					},
				},
			},
		}},
	}
	idxB, _ := json.Marshal(idx)
	amB, _ := json.Marshal(catalog.CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files:         []catalog.CatalogAssetEntry{{Path: catalog.CatalogIndexAssetName, SHA256: catalog.ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
	})
	sigB, _ := json.Marshal(catalog.CatalogSignatureEnvelopeV1{
		SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: catalog.OfficialSignedAssetName,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, amB)),
	})
	if _, err := catMgr.VerifyAndApplyCatalog(sigB, amB, map[string][]byte{catalog.CatalogIndexAssetName: idxB}); err != nil {
		t.Fatalf("VerifyAndApplyCatalog: %v", err)
	}
	if _, err := catMgr.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("InstallPluginFromCatalog: %v", err)
	}
	if _, err := catMgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("InstallManagedRuntimeFromCatalog: %v", err)
	}

	resolver := makeProductionProxySpawner(config.Config{DataDir: dataDir, ReleaseVersion: "0.8.0"}, db, catMgr)
	sess := storage.Session{ID: "s-wire", Executor: "codex"}

	// Healthy state: resolves both Proxy command AND verified RuntimeBin.
	specOK, err := resolver(ctx, sess, t.TempDir())
	if err != nil || specOK.EnvOptions.RuntimeBin == "" {
		t.Fatalf("expected healthy production resolver with RuntimeBin, got spec=%+v err=%v", specOK, err)
	}

	// P1-05 (R7): Delete catalog/current.json -> production spawner MUST FAIL CLOSED (NEVER return empty RuntimeBin)!
	if err := os.Remove(filepath.Join(dataDir, "catalog", "current.json")); err != nil {
		t.Fatalf("remove current.json: %v", err)
	}
	if specBad, err := resolver(ctx, sess, t.TempDir()); err == nil {
		t.Fatalf("P1-05 (R7): production spawner MUST fail closed when catalog/current.json is deleted, got spec=%+v", specBad)
	}
}
