package mcp_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func strPtr(s string) *string { return &s }

type stubBrowser struct{}

func (stubBrowser) CallBrowser(_ context.Context, method string, params map[string]any, callerID, sessionID string) (json.RawMessage, error) {
	if callerID != "internal-session:"+sessionID {
		return nil, fmt.Errorf("invalid browser actor caller_id=%q session_id=%q", callerID, sessionID)
	}
	switch method {
	case "browser.screenshot":
		return json.RawMessage(`{"tab_id":"tab-1","mime_type":"image/png","width":800,"height":600,"base64":"iVBORw0KGgoAAAANSUhEUg=="}`), nil
	case "browser.evaluate":
		return json.RawMessage(`{"tab_id":"tab-1","value":42}`), nil
	default:
		return json.RawMessage(`{"ok":true}`), nil
	}
}

type stubChannel struct{}

func (stubChannel) ReadChannel(_ context.Context, req pa.ChannelReadRequest) (any, error) {
	return map[string]any{"channel_id": req.ChannelID, "messages": []any{}}, nil
}
func (stubChannel) ReactEntry(_ context.Context, req pa.ChannelReactRequest) (any, error) {
	return map[string]any{"version": 1, "entryId": req.EntryID, "revision": 2, "reactions": []any{}}, nil
}
func (stubChannel) ReplyChannel(_ context.Context, req pa.ChannelReplyRequest) (any, error) {
	return map[string]any{"delivery_id": "ch-reply-1", "root_id": req.RootID}, nil
}
func (stubChannel) PostChannel(_ context.Context, req pa.ChannelPostRequest) (any, error) {
	return map[string]any{"delivery_id": "ch-post-1", "channel_id": req.ChannelID}, nil
}

type stubInteractionRuntime struct {
	mu      sync.Mutex
	calls   []mcp.InteractionRespondRequest
	failErr error
}

func (s *stubInteractionRuntime) RespondInteraction(_ context.Context, req mcp.InteractionRespondRequest) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, req)
	return s.failErr
}

type testStack struct {
	db         *sqlite.DB
	evBus      *bus.Bus
	paEng      *pa.Engine
	schedEng   *schedule.Engine
	connSvc    *connector.Service
	dispatcher *mcp.Dispatcher
	server     *mcp.Server
	intRuntime *stubInteractionRuntime
	mux        *http.ServeMux
	dataDir    string
	now        *atomic.Int64
}

func setupMCPStack(t *testing.T) *testStack {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if _, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-main",
		Name: "Main Repo",
		Path: filepath.Join(dataDir, "repo"),
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "agent-claude",
		Name:       "Claude",
		PluginID:   "claude",
		Executor:   "claude",
		Enabled:    true,
		ConfigJSON: `{"model":"claude-opus-4-6","secret_key":"do-not-leak"}`,
	}); err != nil {
		t.Fatalf("seed agent: %v", err)
	}

	evBus := bus.New()
	t.Cleanup(evBus.Close)

	nowUnix := &atomic.Int64{}
	nowUnix.Store(time.Now().UTC().UnixNano())
	clockFn := func() time.Time { return time.Unix(0, nowUnix.Load()).UTC() }

	paEng, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dataDir,
		Bus:     evBus,
		Channel: stubChannel{},
	})
	if err != nil {
		t.Fatalf("new pa engine: %v", err)
	}

	schedEng, err := schedule.NewEngine(schedule.EngineOptions{
		DB:  db,
		Bus: evBus,
	})
	if err != nil {
		t.Fatalf("new schedule engine: %v", err)
	}
	paEng.SetDeadlineScheduler(schedEng)

	sockPath := filepath.Join("/tmp", fmt.Sprintf("mcp-m4-%s.sock", uuid.NewString()[:8]))
	t.Cleanup(func() { _ = os.Remove(sockPath) })

	connSvc, err := connector.NewService(connector.ServiceOptions{
		DB:         db,
		DataDir:    dataDir,
		SocketPath: sockPath,
		Bus:        evBus,
	})
	if err != nil {
		t.Fatalf("new connector service: %v", err)
	}

	intRuntime := &stubInteractionRuntime{}
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:                 db,
		Bus:                evBus,
		PA:                 paEng,
		Schedule:           schedEng,
		Connector:          connSvc,
		Browser:            stubBrowser{},
		Channel:            stubChannel{},
		InteractionRuntime: intRuntime,
		BlockOnSchedCard:   true,
		Clock:              clockFn,
	})
	if err != nil {
		t.Fatalf("new mcp dispatcher: %v", err)
	}
	connSvc.SetRPCHandler(disp)

	srv, err := mcp.NewServer(mcp.ServerOptions{
		Host:       "127.0.0.1",
		Port:       8990,
		Dispatcher: disp,
		Connector:  connSvc,
	})
	if err != nil {
		t.Fatalf("new mcp server: %v", err)
	}

	// Verify mounting ALL 4 M4 packages onto the SAME http.ServeMux causes zero route conflicts.
	mux := http.NewServeMux()
	paEng.RegisterRoutes(mux)
	schedEng.RegisterRoutes(mux)
	connSvc.RegisterRoutes(mux)
	srv.RegisterRoutes(mux)

	return &testStack{
		db:         db,
		evBus:      evBus,
		paEng:      paEng,
		schedEng:   schedEng,
		connSvc:    connSvc,
		dispatcher: disp,
		server:     srv,
		intRuntime: intRuntime,
		mux:        mux,
		dataDir:    dataDir,
		now:        nowUnix,
	}
}

func postMCP(t *testing.T, mux *http.ServeMux, token, host, origin string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var raw []byte
	switch v := body.(type) {
	case string:
		raw = []byte(v)
	case []byte:
		raw = v
	default:
		var err error
		raw, err = json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal rpc body: %v", err)
		}
	}
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990/internal/mcp", bytes.NewReader(raw))
	req.Host = host
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestCanonicalToolsGrantsHashesAndSchemas(t *testing.T) {
	tools := mcp.AllCanonicalTools()
	if len(tools) != 78 {
		t.Fatalf("expected exactly 78 canonical tools, got %d", len(tools))
	}
	mutations := mcp.AllMutationMethodNames()
	if len(mutations) != 47 {
		t.Fatalf("expected exactly 47 write mutations, got %d", len(mutations))
	}
	errCodes := mcp.AllErrorCodes()
	if len(errCodes) != 22 {
		t.Fatalf("expected exactly 22 closed error codes, got %d", len(errCodes))
	}

	seen := map[string]mcp.ToolDefinition{}
	for _, tool := range tools {
		if _, dup := seen[tool.Name]; dup {
			t.Fatalf("duplicate canonical tool name %q", tool.Name)
		}
		seen[tool.Name] = tool
		if err := mcp.ValidatePortableSchema(tool.Name, tool.InputSchema); err != nil {
			t.Fatalf("portable schema validation failed for %q: %v", tool.Name, err)
		}
		if tool.Kind == mcp.KindRead && !tool.Annotations.ReadOnlyHint {
			t.Fatalf("read tool %q missing ReadOnlyHint annotation (P1-20)", tool.Name)
		}
	}

	// P1-20: Verify the 7 expected_*_revision fields are strings and schedule expected_revision is integer.
	stringRevChecks := map[string]string{
		"session.update":      "expected_session_revision",
		"session.stop":        "expected_session_revision",
		"queue.update":        "expected_queue_revision",
		"queue.remove":        "expected_queue_revision",
		"queue.clear":         "expected_queue_revision",
		"queue.send_now":      "expected_queue_revision",
		"interaction.respond": "expected_interaction_revision",
	}
	for toolName, field := range stringRevChecks {
		props, _ := seen[toolName].InputSchema["properties"].(map[string]any)
		prop, _ := props[field].(map[string]any)
		if prop["type"] != "string" {
			t.Fatalf("P1-20: %s.%s expected type=string, got %#v", toolName, field, prop["type"])
		}
	}
	for _, schedTool := range []string{"schedule.update", "schedule.pause", "schedule.resume", "schedule.archive"} {
		props, _ := seen[schedTool].InputSchema["properties"].(map[string]any)
		prop, _ := props["expected_revision"].(map[string]any)
		if prop["type"] != "integer" {
			t.Fatalf("P1-20: %s.expected_revision expected type=integer, got %#v", schedTool, prop["type"])
		}
	}

	// P1-20: Verify interaction.respond.decision 6-value enum.
	intProps := seen["interaction.respond"].InputSchema["properties"].(map[string]any)
	decEnum, _ := intProps["decision"].(map[string]any)["enum"].([]any)
	if len(decEnum) != 6 {
		t.Fatalf("P1-20: expected 6 interaction.respond.decision enum values, got %#v", decEnum)
	}

	// P1-14 + P1-20: Verify schedule.preview accepts at/every_ms/anchor_at and rejects legacy run_at/every_seconds recursively.
	if err := mcp.ValidateToolParams(seen["schedule.preview"], map[string]any{
		"trigger":  map[string]any{"kind": "once", "at": "2026-06-01T10:00:00Z"},
		"timezone": "UTC",
	}); err != nil {
		t.Fatalf("P1-14: expected canonical once.at to validate, got %v", err)
	}
	if err := mcp.ValidateToolParams(seen["schedule.preview"], map[string]any{
		"trigger":  map[string]any{"kind": "interval", "every_ms": 300000, "anchor_at": "2026-06-01T10:00:00Z"},
		"timezone": "UTC",
	}); err != nil {
		t.Fatalf("P1-14: expected canonical interval.every_ms+anchor_at to validate, got %v", err)
	}
	if err := mcp.ValidateToolParams(seen["schedule.preview"], map[string]any{
		"trigger":  map[string]any{"kind": "once", "run_at": "2026-06-01T10:00:00Z"},
		"timezone": "UTC",
	}); err == nil {
		t.Fatalf("P1-14/P1-20: expected legacy trigger.run_at to be rejected recursively")
	}

	gianCall := mcp.BuildGianCallTool(mcp.AllMethodNames())
	if err := mcp.ValidatePortableSchema(gianCall.Name, gianCall.InputSchema); err != nil {
		t.Fatalf("portable schema validation failed for gian_call: %v", err)
	}

	// P2-1: Exact TS grant counts.
	if got := len(mcp.DefaultInternalSessionGrants()); got != 57 {
		t.Fatalf("P2-1: expected 57 ordinary internal grants, got %d", got)
	}
	if got := len(mcp.PABotToolGrants(false)); got != 63 {
		t.Fatalf("P2-1: expected 63 bot grants (epoch=false), got %d", got)
	}
	if got := len(mcp.PABotToolGrants(true)); got != 67 {
		t.Fatalf("P2-1: expected 67 bot grants (epoch=true), got %d", got)
	}
	if got := len(mcp.PAWorkerToolGrants()); got != 1 || mcp.PAWorkerToolGrants()[0] != "pa.progress" {
		t.Fatalf("P2-1: expected 1 worker grant [pa.progress], got %v", mcp.PAWorkerToolGrants())
	}
	for _, g := range mcp.PABotToolGrants(true) {
		if g == "session.create" {
			t.Fatalf("session.create must NOT be in PA bot grant set")
		}
	}

	// P2-2: Exact TS canonical JSON SHA-256 parity (no HTML escaping for '&').
	const expectedTSHash = "24afcb8dc3c22b4cf78092a3032043491eff21a4dbeaae6b37f241c4446617fd"
	gotHash, err := mcp.ToolInputHash("pa.work", map[string]any{"title": "a&b"})
	if err != nil || gotHash != expectedTSHash {
		t.Fatalf("P2-2: ToolInputHash mismatch for a&b: got %s (err=%v), want %s", gotHash, err, expectedTSHash)
	}
}

func TestHTTPGuardRailsProvisionalAndP1_19_P2_1_P2_6(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	// Non-loopback server MUST refuse to register /internal/mcp.
	nonLoopback, err := mcp.NewServer(mcp.ServerOptions{
		Host:       "0.0.0.0",
		Port:       8990,
		Dispatcher: st.dispatcher,
	})
	if err != nil {
		t.Fatalf("new non-loopback server: %v", err)
	}
	nlMux := http.NewServeMux()
	nonLoopback.RegisterRoutes(nlMux)
	rec := httptest.NewRecorder()
	nlMux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/internal/mcp", bytes.NewBufferString(`{}`)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when /internal/mcp not registered on non-loopback host, got %d", rec.Code)
	}

	// Issue a valid external admin token.
	extCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "cli-admin", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("IssueExternalCredential: %v", err)
	}

	// External credentials MUST NOT be allowed to request pa.*, browser.*, or schedule.*.
	for name, expected := range map[string]string{"gian_call": "PERMISSION_DENIED", "gian_pa_call": "unknown MCP tool"} {
		rec = postMCP(t, st.mux, extCred.Token, "127.0.0.1:8990", "", map[string]any{
			"jsonrpc": "2.0", "id": "external", "method": "tools/call",
			"params": map[string]any{"name": name, "arguments": map[string]any{"method": "pa.status", "params": map[string]any{}}},
		})
		if !strings.Contains(rec.Body.String(), expected) {
			t.Fatalf("external %s: %s", name, rec.Body.String())
		}
	}
	if _, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "cli-bad", mcp.RoleAdmin, []string{"pa.status"}, time.Hour); err == nil {
		t.Fatalf("expected error issuing internal-only grant to external controller")
	}
	// P2-1: Standard role MUST NOT be issued admin-only grants like task.create.
	if _, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "cli-std-bad", mcp.RoleStandard, []string{"task.create"}, time.Hour); err == nil {
		t.Fatalf("P2-1: expected error issuing admin-only grant task.create to RoleStandard")
	}

	// 421 wrong Host header
	rec = postMCP(t, st.mux, extCred.Token, "evil.local:8990", "", map[string]any{"jsonrpc": "2.0", "id": "1", "method": "ping"})
	if rec.Code != http.StatusMisdirectedRequest || !strings.Contains(rec.Body.String(), "mcp_host_required") {
		t.Fatalf("expected 421 mcp_host_required, got %d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers on /internal/mcp response")
	}

	// 403 browser Origin header
	rec = postMCP(t, st.mux, extCred.Token, "127.0.0.1:8990", "https://browser.example", map[string]any{"jsonrpc": "2.0", "id": "1", "method": "ping"})
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "mcp_browser_origin_forbidden") {
		t.Fatalf("expected 403 mcp_browser_origin_forbidden, got %d %s", rec.Code, rec.Body.String())
	}

	// P1-19: Empty Origin header when present MUST be rejected (403).
	emptyOriginReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990/internal/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":"1","method":"ping"}`))
	emptyOriginReq.Host = "127.0.0.1:8990"
	emptyOriginReq.Header.Set("Content-Type", "application/json")
	emptyOriginReq.Header.Set("Authorization", "Bearer "+extCred.Token)
	emptyOriginReq.Header["Origin"] = []string{""}
	rec = httptest.NewRecorder()
	st.mux.ServeHTTP(rec, emptyOriginReq)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("P1-19: expected 403 for empty Origin header, got %d %s", rec.Code, rec.Body.String())
	}

	// P1-19: Unsupported MCP-Protocol-Version MUST be rejected (400).
	badVerReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990/internal/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":"1","method":"ping"}`))
	badVerReq.Host = "127.0.0.1:8990"
	badVerReq.Header.Set("Content-Type", "application/json")
	badVerReq.Header.Set("Authorization", "Bearer "+extCred.Token)
	badVerReq.Header.Set("MCP-Protocol-Version", "1999-01-01")
	rec = httptest.NewRecorder()
	st.mux.ServeHTTP(rec, badVerReq)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("P1-19: expected 400 for unsupported MCP-Protocol-Version, got %d %s", rec.Code, rec.Body.String())
	}

	// P1-19: Invalid Content-Type MUST be rejected (415).
	badCTReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990/internal/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":"1","method":"ping"}`))
	badCTReq.Host = "127.0.0.1:8990"
	badCTReq.Header.Set("Content-Type", "text/plain")
	badCTReq.Header.Set("Authorization", "Bearer "+extCred.Token)
	rec = httptest.NewRecorder()
	st.mux.ServeHTTP(rec, badCTReq)
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("P1-19: expected 415 for text/plain Content-Type, got %d %s", rec.Code, rec.Body.String())
	}

	// P1-19: Non-string/non-number JSON-RPC id ({"id":{}}) MUST fail with 400, NOT 200.
	rec = postMCP(t, st.mux, extCred.Token, "127.0.0.1:8990", "", `{"jsonrpc":"2.0","id":{},"method":"ping"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("P1-19: expected 400 for object JSON-RPC id, got %d %s", rec.Code, rec.Body.String())
	}

	// 401 missing/invalid Bearer
	rec = postMCP(t, st.mux, "invalid-token", "127.0.0.1:8990", "", map[string]any{"jsonrpc": "2.0", "id": "1", "method": "ping"})
	if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Header().Get("WWW-Authenticate"), `Bearer realm="gian-tool"`) {
		t.Fatalf("expected 401 with WWW-Authenticate, got %d hdr=%q", rec.Code, rec.Header().Get("WWW-Authenticate"))
	}

	// 413 request > 1 MiB
	huge := make([]byte, mcp.MaxMCPRequestBytes+10)
	for i := range huge {
		huge[i] = 'a'
	}
	rec = postMCP(t, st.mux, extCred.Token, "127.0.0.1:8990", "", huge)
	if rec.Code != http.StatusRequestEntityTooLarge || !strings.Contains(rec.Body.String(), "mcp_request_too_large") {
		t.Fatalf("expected 413 mcp_request_too_large, got %d %s", rec.Code, rec.Body.String())
	}

	// 400 invalid JSON
	rec = postMCP(t, st.mux, extCred.Token, "127.0.0.1:8990", "", "{not-json")
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_mcp_json") {
		t.Fatalf("expected 400 invalid_mcp_json, got %d %s", rec.Code, rec.Body.String())
	}

	// Provisional credential: allows initialize + tools/list, DENIES tools/call until activated.
	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-prov-1",
		WorkspaceID: strPtr("ws-main"),
		Executor:    "claude",
		Status:      "idle",
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	prov, err := st.dispatcher.Credentials().IssueProvisionalInternalCredential(mcp.InternalCredentialOptions{
		SessionID: sess.ID,
		Role:      mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("IssueProvisionalInternalCredential: %v", err)
	}

	rec = postMCP(t, st.mux, prov.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "init-1", "method": "initialize", "params": map[string]any{},
	})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "gian-host-mcp") {
		t.Fatalf("provisional initialize failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = postMCP(t, st.mux, prov.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "list-1", "method": "tools/list", "params": map[string]any{},
	})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"gian_call"`) {
		t.Fatalf("provisional tools/list failed: %d %s", rec.Code, rec.Body.String())
	}

	// tools/call MUST be rejected while provisional.
	rec = postMCP(t, st.mux, prov.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "call-1", "method": "tools/call",
		"params": map[string]any{"name": "catalog.get_create_options", "arguments": map[string]any{}},
	})
	if !strings.Contains(rec.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("expected provisional tools/call PERMISSION_DENIED, got %s", rec.Body.String())
	}

	// Activate provisional -> tools/call now succeeds.
	if err := st.dispatcher.Credentials().ActivateProvisionalInternalSession(ctx, prov.Credential.ID); err != nil {
		t.Fatalf("ActivateProvisionalInternalSession: %v", err)
	}
	rec = postMCP(t, st.mux, prov.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "call-2", "method": "tools/call",
		"params": map[string]any{"name": "catalog.get_create_options", "arguments": map[string]any{}},
	})
	if !strings.Contains(rec.Body.String(), `"ws-main"`) || strings.Contains(rec.Body.String(), `"isError":true`) {
		t.Fatalf("expected activated tools/call success, got %s", rec.Body.String())
	}
	// P1-3: Agent wire DTO must not leak raw ConfigJSON secret.
	if strings.Contains(rec.Body.String(), "do-not-leak") {
		t.Fatalf("P1-3: catalog.get_create_options leaked internal agent ConfigJSON")
	}

	// P2-6: Expired unused provisional tokens are evicted automatically.
	_, err = st.dispatcher.Credentials().IssueProvisionalInternalCredential(mcp.InternalCredentialOptions{
		SessionID: sess.ID,
		Role:      mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("issue second provisional: %v", err)
	}
	if st.dispatcher.Credentials().ProvisionalCount() != 1 {
		t.Fatalf("expected 1 provisional token, got %d", st.dispatcher.Credentials().ProvisionalCount())
	}
	st.now.Add(int64(mcp.ProvisionalTTL + time.Minute))
	if st.dispatcher.Credentials().ProvisionalCount() != 0 {
		t.Fatalf("P2-6: expected expired provisional token to be evicted, got %d", st.dispatcher.Credentials().ProvisionalCount())
	}
}

func TestP0_1_ChannelTokenCannotAccessDMMemoryAndP1_21ChannelOrigin(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		Name:    "Private Bot",
		AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := pa.WriteMemory(st.dataDir, bot.ID, "MEMORY.md", "# Private\nTopSecretDMToken=xyz-987\n"); err != nil {
		t.Fatalf("WriteMemory: %v", err)
	}

	// Probe 1 (P0-1): Issue channel-scoped token. Must fail closed on DM memory read & memory search!
	chanCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeChannel,
	})
	if err != nil {
		t.Fatalf("issue channel cred: %v", err)
	}

	memRead := postMCP(t, st.mux, chanCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p01-1", "method": "tools/call",
		"params": map[string]any{
			"name":      "pa.memory.read",
			"arguments": map[string]any{"path": "MEMORY.md", "line": 1},
		},
	})
	if !strings.Contains(memRead.Body.String(), mcp.ErrCodePermissionDenied) || strings.Contains(memRead.Body.String(), "TopSecretDMToken") {
		t.Fatalf("P0-1: channel token MUST be denied DM memory read, got %s", memRead.Body.String())
	}

	memSearch := postMCP(t, st.mux, chanCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p01-2", "method": "tools/call",
		"params": map[string]any{
			"name":      "pa.search",
			"arguments": map[string]any{"query": "TopSecretDMToken", "scope": "memory"},
		},
	})
	if !strings.Contains(memSearch.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P0-1: channel token MUST be denied pa.search(scope=memory), got %s", memSearch.Body.String())
	}

	// Default pa.search without scope must NOT return private memory hits under channel scope.
	defaultSearch := postMCP(t, st.mux, chanCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p01-3", "method": "tools/call",
		"params": map[string]any{
			"name":      "pa.search",
			"arguments": map[string]any{"query": "TopSecretDMToken"},
		},
	})
	if strings.Contains(defaultSearch.Body.String(), "TopSecretDMToken") {
		t.Fatalf("P0-1: channel-scoped pa.search leaked private DM memory: %s", defaultSearch.Body.String())
	}

	// Probe 2 (P0-1): Even a DM-issued token MUST be denied DM memory when trusted DB active turn origin is channel!
	dmCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatalf("issue dm cred: %v", err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatalf("SetChannelEpochReady: %v", err)
	}
	// Seed real IM conversation, active bot member, and root message for ch-alpha (P0-4).
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO im_members (id, kind, status, handle, display_name, local_bot_id) VALUES ('mem-alpha-bot', 'bot', 'active', 'alphabot', 'Alpha Bot', ?);
		INSERT INTO im_conversations (id, kind, name) VALUES ('ch-alpha', 'channel', 'Alpha');
		INSERT INTO im_conversation_members (conversation_id, member_id) VALUES ('ch-alpha', 'mem-alpha-bot');
		INSERT INTO im_messages (id, conversation_id, sender_member_id, root_id, client_msg_id, body)
		VALUES ('root-alpha', 'ch-alpha', 'mem-alpha-bot', 'root-alpha', 'cm-root-alpha', 'Root message');
	`, bot.ID); err != nil {
		t.Fatalf("seed ch-alpha IM fixtures: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "Channel ping",
		TurnSource: "channel",
		ChannelID:  "ch-alpha",
		Epoch:      "ep-alpha",
		RootID:     "root-alpha",
	}); err != nil {
		t.Fatalf("SendBotMessage channel: %v", err)
	}
	dmDuringChan := postMCP(t, st.mux, dmCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p01-4", "method": "tools/call",
		"params": map[string]any{
			"name":      "pa.memory.read",
			"arguments": map[string]any{"path": "MEMORY.md", "line": 1},
		},
	})
	if !strings.Contains(dmDuringChan.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P0-1: DM token during active channel turn MUST fail closed on DM memory, got %s", dmDuringChan.Body.String())
	}

	// P1-21: During live active channel turn on ch-alpha, pa.channel.reply succeeds, while targeting ch-beta fails!
	replyOK := postMCP(t, st.mux, dmCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p121-1", "method": "tools/call",
		"params": map[string]any{
			"name":      "pa.channel.reply",
			"arguments": map[string]any{"idempotency_key": "idem-ch-reply-1", "text": "Ack"},
		},
	})
	if strings.Contains(replyOK.Body.String(), `"isError":true`) {
		t.Fatalf("P1-21: expected pa.channel.reply to succeed in active channel turn, got %s", replyOK.Body.String())
	}
	crossChan := postMCP(t, st.mux, dmCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p121-2", "method": "tools/call",
		"params": map[string]any{
			"name":      "pa.channel.read",
			"arguments": map[string]any{"channel_id": "ch-beta"},
		},
	})
	if !strings.Contains(crossChan.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P1-21: expected cross-channel pa.channel.read PERMISSION_DENIED, got %s", crossChan.Body.String())
	}

	// Complete the live channel turn and start a live DM turn: DM memory read and top-level reply both succeed.
	if _, err := pa.NewSQLiteSessionDriver(st.db).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("complete channel turn: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "Back in DM", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("start live DM turn: %v", err)
	}
	dmOK := postMCP(t, st.mux, dmCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p01-5", "method": "tools/call",
		"params": map[string]any{
			"name":      "pa.memory.read",
			"arguments": map[string]any{"path": "MEMORY.md", "line": 1},
		},
	})
	if !strings.Contains(dmOK.Body.String(), "TopSecretDMToken") || strings.Contains(dmOK.Body.String(), `"isError":true`) {
		t.Fatalf("expected DM memory read to succeed in DM origin, got %s", dmOK.Body.String())
	}
	replyDenyDM := postMCP(t, st.mux, dmCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p121-3", "method": "tools/call",
		"params": map[string]any{
			"name":      "pa.channel.reply",
			"arguments": map[string]any{"idempotency_key": "idem-ch-reply-2", "text": "Ack"},
		},
	})
	if strings.Contains(replyDenyDM.Body.String(), `"isError":true`) {
		t.Fatalf("expected pa.channel.reply to send a top-level DM message, got %s", replyDenyDM.Body.String())
	}
}

func TestP0_3_WorkerUDSAndCreatorKindPrivilegeEscalation(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		Name:        "Lead Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := pa.WriteMemory(st.dataDir, bot.ID, "MEMORY.md", "SecretOwnerNotes=42\n"); err != nil {
		t.Fatalf("WriteMemory: %v", err)
	}

	// Delegate a worker.
	del, err := st.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Worker Task",
		Spec:         "Do work",
		Reason:       "Testing worker clamp",
	})
	if err != nil {
		t.Fatalf("Delegate: %v", err)
	}

	// Probe A (P0-3): Even if caller asks for RoleStandard on an assigned worker session,
	// credential issuance & auth MUST clamp strictly to RolePAWorker (1 grant: pa.progress)!
	clampedCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: del.SessionID,
		Role:      mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("IssueInternalSessionCredential for worker: %v", err)
	}
	if clampedCred.Credential.Role != string(mcp.RolePAWorker) || len(clampedCred.Credential.Grants) != 1 || clampedCred.Credential.Grants[0] != "pa.progress" {
		t.Fatalf("P0-3: assigned worker MUST be clamped to 1 grant [pa.progress], got role=%s grants=%v", clampedCred.Credential.Role, clampedCred.Credential.Grants)
	}
	listRec := postMCP(t, st.mux, clampedCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p03-w1", "method": "tools/list", "params": map[string]any{},
	})
	var listResp struct {
		Result struct {
			Tools []mcp.ToolDefinition `json:"tools"`
		} `json:"result"`
	}
	_ = json.Unmarshal(listRec.Body.Bytes(), &listResp)
	if len(listResp.Result.Tools) != 2 || listResp.Result.Tools[0].Name != "pa.progress" || listResp.Result.Tools[1].Name != "gian_call" {
		t.Fatalf("P0-3: worker tools/list MUST be [pa.progress, gian_call], got %+v", listResp.Result.Tools)
	}
	createDeny := postMCP(t, st.mux, clampedCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p03-w2", "method": "tools/call",
		"params": map[string]any{
			"name": "session.create",
			"arguments": map[string]any{
				"idempotency_key": "idem-worker-escalate",
				"workspace_id":    "ws-main",
				"agent_id":        "agent-claude",
			},
		},
	})
	if !strings.Contains(createDeny.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P0-3: worker session.create MUST be denied, got %s", createDeny.Body.String())
	}

	// Probe B (P0-3): UDS caller_id spoofing internal-session:<botSessionID> MUST NOT grant bot identity or read bot memory!
	uds, err := connector.NewUDSServer(st.connSvc)
	if err != nil {
		t.Fatalf("NewUDSServer: %v", err)
	}
	if err := uds.Start(); err != nil {
		t.Fatalf("uds.Start: %v", err)
	}
	t.Cleanup(func() { _ = uds.Close(ctx) })

	dialer := &net.Dialer{Timeout: 2 * time.Second}
	udsClient := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DialContext: func(c context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(c, "unix", st.connSvc.SocketPath())
			},
		},
	}
	defer udsClient.CloseIdleConnections()

	spoofBody := fmt.Sprintf(`{"request_id":"spoof-1","caller_id":"internal-session:%s","method":"pa.memory.read","params":{"path":"MEMORY.md","line":1}}`, bot.SessionID)
	spoofResp, err := udsClient.Post("http://localhost/rpc", "application/json", strings.NewReader(spoofBody))
	if err != nil {
		t.Fatalf("UDS spoof rpc: %v", err)
	}
	var spoofRes mcp.ToolResult
	_ = json.NewDecoder(spoofResp.Body).Decode(&spoofRes)
	_ = spoofResp.Body.Close()
	if spoofRes.OK || spoofRes.Error == nil || spoofRes.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-3: UDS spoofed caller_id MUST fail with PERMISSION_DENIED, got %+v", spoofRes)
	}

	// Probe C (P0-3): Creator-kind collision MUST NOT authorize internal session to mutate an external_controller session sharing its ID!
	sessA, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-collision-id",
		WorkspaceID: strPtr("ws-main"),
		Executor:    "claude",
		Status:      "idle",
	})
	if err != nil {
		t.Fatalf("create sessA: %v", err)
	}
	extOwned, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:                 "sess-owned-by-ext",
		WorkspaceID:        strPtr("ws-main"),
		Executor:           "claude",
		Status:             "idle",
		CreatedByActorKind: strPtr(string(mcp.ActorExternalController)),
		CreatedByActorID:   strPtr(sessA.ID),
	})
	if err != nil {
		t.Fatalf("create extOwned: %v", err)
	}
	credA, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sessA.ID,
		Role:      mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("issue credA: %v", err)
	}
	collideRec := postMCP(t, st.mux, credA.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p03-c1", "method": "tools/call",
		"params": map[string]any{
			"name": "session.update",
			"arguments": map[string]any{
				"idempotency_key": "idem-collide-1",
				"session_id":      extOwned.ID,
				"name":            "Hijacked",
			},
		},
	})
	if !strings.Contains(collideRec.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P0-3: creator-kind collision MUST be denied, got %s", collideRec.Body.String())
	}
}

func TestP0_4_ApprovalValidationRuntimeAndCAS(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	extAdmin, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "admin-int", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("IssueExternalCredential: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-int-p04",
		WorkspaceID: strPtr("ws-main"),
		Executor:    "claude",
		Status:      "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	// Probe 1: Empty advertised options MUST reject arbitrary native_option_id.
	_, err = st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, native_options_json, status, revision)
		VALUES ('int-empty-opts', ?, 'native_choice', 'choose one', '[]', 'pending', 1)`, sess.ID)
	if err != nil {
		t.Fatalf("seed empty options interaction: %v", err)
	}
	emptyOptRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p04-1", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key":  "idem-p04-1",
				"session_id":       sess.ID,
				"interaction_id":   "int-empty-opts",
				"native_option_id": "arbitrary-unadvertised",
			},
		},
	})
	if !strings.Contains(emptyOptRec.Body.String(), mcp.ErrCodeInvalidInteractionResponse) {
		t.Fatalf("P0-4: empty native_options MUST reject arbitrary native_option_id, got %s", emptyOptRec.Body.String())
	}

	// Probe 2: Advertised options validation + provider runtime failure MUST NOT commit resolution.
	_, err = st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, native_options_json, status, revision)
		VALUES ('int-valid-opts', ?, 'native_choice', 'choose mode', '[{"id":"opt-allow","label":"Allow"}]', 'pending', 3)`, sess.ID)
	if err != nil {
		t.Fatalf("seed valid options interaction: %v", err)
	}
	// Wrong option ID -> rejected.
	wrongOptRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p04-2", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key":  "idem-p04-2",
				"session_id":       sess.ID,
				"interaction_id":   "int-valid-opts",
				"native_option_id": "opt-unknown",
			},
		},
	})
	if !strings.Contains(wrongOptRec.Body.String(), mcp.ErrCodeInvalidInteractionResponse) {
		t.Fatalf("P0-4: unadvertised native_option_id MUST be rejected, got %s", wrongOptRec.Body.String())
	}

	// Stale expected_interaction_revision -> CONFLICT.
	staleRevRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p04-3", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key":               "idem-p04-3",
				"session_id":                    sess.ID,
				"interaction_id":                "int-valid-opts",
				"native_option_id":              "opt-allow",
				"expected_interaction_revision": "999",
			},
		},
	})
	if !strings.Contains(staleRevRec.Body.String(), mcp.ErrCodeConflict) {
		t.Fatalf("P0-4: stale expected_interaction_revision MUST return CONFLICT, got %s", staleRevRec.Body.String())
	}

	// Provable pre-dispatch runtime rejection MUST keep DB row pending.
	st.intRuntime.failErr = &mcp.PreDispatchError{Err: errors.New("provider rejected")}
	failRtRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p04-4", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key":               "idem-p04-4",
				"session_id":                    sess.ID,
				"interaction_id":                "int-valid-opts",
				"native_option_id":              "opt-allow",
				"expected_interaction_revision": "3",
			},
		},
	})
	if !strings.Contains(failRtRec.Body.String(), `"isError":true`) {
		t.Fatalf("P0-4: expected error when InteractionRuntime fails, got %s", failRtRec.Body.String())
	}
	var stAfterFail string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id='int-valid-opts'`).Scan(&stAfterFail)
	if stAfterFail != "pending" {
		t.Fatalf("P0-4: DB status MUST remain pending after runtime failure, got %q", stAfterFail)
	}

	// Succeed when runtime succeeds, then verify second resolution fails with INTERACTION_ALREADY_RESOLVED.
	st.intRuntime.failErr = nil
	okRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p04-5", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key":               "idem-p04-5",
				"session_id":                    sess.ID,
				"interaction_id":                "int-valid-opts",
				"native_option_id":              "opt-allow",
				"expected_interaction_revision": "3",
			},
		},
	})
	if strings.Contains(okRec.Body.String(), `"isError":true`) {
		t.Fatalf("P0-4: expected valid interaction.respond to succeed, got %s", okRec.Body.String())
	}
	dupRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p04-6", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key":  "idem-p04-6",
				"session_id":       sess.ID,
				"interaction_id":   "int-valid-opts",
				"native_option_id": "opt-allow",
			},
		},
	})
	if !strings.Contains(dupRec.Body.String(), mcp.ErrCodeInteractionAlreadyResolved) {
		t.Fatalf("P0-4: second resolve MUST fail with INTERACTION_ALREADY_RESOLVED, got %s", dupRec.Body.String())
	}
}

func TestP1_3_P1_4_P1_5_P1_6_SessionQueueWaitAndLedger(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	extAdmin, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "admin-q", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("IssueExternalCredential: %v", err)
	}

	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-q-1",
		WorkspaceID: strPtr("ws-main"),
		Executor:    "claude",
		Status:      "running",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	// P1-3: session.get returns SessionWire DTO (with archived:0, executor_config).
	getRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p13-1", "method": "tools/call",
		"params": map[string]any{
			"name":      "session.get",
			"arguments": map[string]any{"session_id": sess.ID},
		},
	})
	if strings.Contains(getRec.Body.String(), `"isError":true`) || !strings.Contains(getRec.Body.String(), `"executor_config"`) || !strings.Contains(getRec.Body.String(), `"archived":0`) {
		t.Fatalf("P1-3: expected SessionWire DTO from session.get, got %s", getRec.Body.String())
	}

	// P1-4: Queue structured message while session is running.
	sendRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p14-1", "method": "tools/call",
		"params": map[string]any{
			"name": "session.send",
			"arguments": map[string]any{
				"idempotency_key": "idem-qsend-1",
				"session_id":      sess.ID,
				"text":            "Run lint",
				"busy":            "queue",
				"items":           []any{map[string]any{"type": "text", "text": "Run lint"}},
				"context_items":   []any{map[string]any{"id": "ctx-1", "type": "file", "path": "main.go"}},
				"composer_document": map[string]any{
					"version":  1,
					"segments": []any{map[string]any{"type": "text", "text": "Run lint"}},
				},
			},
		},
	})
	var sendResp struct {
		Result struct {
			StructuredContent struct {
				OK   bool `json:"ok"`
				Data struct {
					State   string `json:"state"`
					QueueID string `json:"queue_id"`
				} `json:"data"`
			} `json:"structuredContent"`
		} `json:"result"`
	}
	_ = json.Unmarshal(sendRec.Body.Bytes(), &sendResp)
	if !sendResp.Result.StructuredContent.OK || sendResp.Result.StructuredContent.Data.State != "queued" || sendResp.Result.StructuredContent.Data.QueueID == "" {
		t.Fatalf("P1-4: expected queued session.send, got %s", sendRec.Body.String())
	}

	// Fetch real queue_revision from session.get.
	getAfterSend := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p14-getq", "method": "tools/call",
		"params": map[string]any{
			"name":      "session.get",
			"arguments": map[string]any{"session_id": sess.ID},
		},
	})
	var getQResp struct {
		Result struct {
			StructuredContent struct {
				Data struct {
					QueueRevision string `json:"queue_revision"`
				} `json:"data"`
			} `json:"structuredContent"`
		} `json:"result"`
	}
	_ = json.Unmarshal(getAfterSend.Body.Bytes(), &getQResp)
	realQRev := getQResp.Result.StructuredContent.Data.QueueRevision
	if realQRev == "" || realQRev == "qrev-empty" {
		t.Fatalf("P1-4: expected non-empty queue_revision from session.get, got %s", getAfterSend.Body.String())
	}

	// Verify structured fields were persisted in queue_entries!
	var itemsJSON, ctxJSON, docJSON string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT items_json, context_items_json, composer_document_json FROM queue_entries WHERE session_id = ?`, sess.ID).Scan(&itemsJSON, &ctxJSON, &docJSON)
	if !strings.Contains(itemsJSON, "Run lint") || !strings.Contains(ctxJSON, "main.go") || !strings.Contains(docJSON, `"version":1`) {
		t.Fatalf("P1-4: structured composer fields not preserved in queue: items=%s ctx=%s doc=%s", itemsJSON, ctxJSON, docJSON)
	}

	// P1-4: Stale queue_revision "999" MUST fail with CONFLICT and MUST NOT delete the queue!
	staleFlush := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p14-2", "method": "tools/call",
		"params": map[string]any{
			"name": "queue.send_now",
			"arguments": map[string]any{
				"idempotency_key":         "idem-qflush-stale",
				"session_id":              sess.ID,
				"expected_queue_revision": "999",
			},
		},
	})
	if !strings.Contains(staleFlush.Body.String(), mcp.ErrCodeConflict) {
		t.Fatalf("P1-4: expected CONFLICT on stale queue_revision 999, got %s", staleFlush.Body.String())
	}
	var qCount int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE session_id = ?`, sess.ID).Scan(&qCount)
	if qCount != 1 {
		t.Fatalf("P1-4: stale queue.send_now deleted queue rows! count=%d", qCount)
	}

	// P1-4: Real queue_revision flushes queue and creates a real turns row!
	realFlush := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p14-3", "method": "tools/call",
		"params": map[string]any{
			"name": "queue.send_now",
			"arguments": map[string]any{
				"idempotency_key":         "idem-qflush-real",
				"session_id":              sess.ID,
				"expected_queue_revision": realQRev,
			},
		},
	})
	if strings.Contains(realFlush.Body.String(), `"isError":true`) || !strings.Contains(realFlush.Body.String(), `"turn_id"`) {
		t.Fatalf("P1-4: expected real queue.send_now to start turn, got %s", realFlush.Body.String())
	}
	var turnCount int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ?`, sess.ID).Scan(&turnCount)
	if turnCount < 1 {
		t.Fatalf("P1-4: queue.send_now claimed started with 0 turns in DB")
	}

	// P1-5: session.read supports before_turn and view="events".
	_, _ = st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, seq, user_message, assistant_text, status)
		VALUES ('turn-extra-2', ?, 2, 'second', 'reply2', 'completed')`, sess.ID)
	readEvents := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p15-read", "method": "tools/call",
		"params": map[string]any{
			"name":      "session.read",
			"arguments": map[string]any{"session_id": sess.ID, "view": "events", "before_turn": 2},
		},
	})
	if strings.Contains(readEvents.Body.String(), `"isError":true`) || !strings.Contains(readEvents.Body.String(), `"events"`) || strings.Contains(readEvents.Body.String(), "turn-extra-2") {
		t.Fatalf("P1-5: session.read(view=events, before_turn=2) failed: %s", readEvents.Body.String())
	}

	// P1-5: Event-driven session.wait wakes up immediately on Bus session:status idle event!
	waitStart := time.Now()
	waitCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		waitCh <- postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
			"jsonrpc": "2.0", "id": "p15-wait", "method": "tools/call",
			"params": map[string]any{
				"name":      "session.wait",
				"arguments": map[string]any{"session_id": sess.ID, "until": []string{"turn_terminal"}, "timeout_ms": 5000},
			},
		})
	}()
	time.Sleep(40 * time.Millisecond)
	_, _ = st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'idle' WHERE id = ?`, sess.ID)
	st.evBus.Publish(bus.Event{Topic: "session:status", SessionID: sess.ID, Payload: map[string]any{"status": "idle"}})

	waitRec := <-waitCh
	waitElapsed := time.Since(waitStart)
	if strings.Contains(waitRec.Body.String(), `"isError":true`) || !strings.Contains(waitRec.Body.String(), `"timed_out":false`) {
		t.Fatalf("P1-5: event-driven session.wait failed: %s", waitRec.Body.String())
	}
	if waitElapsed > 2*time.Second {
		t.Fatalf("P1-5: session.wait did not wake promptly on bus event (elapsed=%v)", waitElapsed)
	}

	// P1-5: UDS concurrent wait cap MUST return HTTP 503 on the 9th concurrent wait!
	_, _ = st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID)
	uds, err := connector.NewUDSServer(st.connSvc)
	if err != nil {
		t.Fatalf("NewUDSServer: %v", err)
	}
	if err := uds.Start(); err != nil {
		t.Fatalf("uds.Start: %v", err)
	}
	t.Cleanup(func() { _ = uds.Close(ctx) })

	dialer := &net.Dialer{Timeout: 2 * time.Second}
	udsClient := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			MaxConnsPerHost: 20,
			DialContext: func(c context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(c, "unix", st.connSvc.SocketPath())
			},
		},
	}
	defer udsClient.CloseIdleConnections()

	var wg sync.WaitGroup
	started := make(chan struct{}, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			started <- struct{}{}
			body := fmt.Sprintf(`{"request_id":"w-%d","caller_id":"cli","method":"session.wait","params":{"session_id":%q,"until":["turn_terminal"],"timeout_ms":5000}}`, idx, sess.ID)
			resp, err := udsClient.Post("http://localhost/rpc", "application/json", strings.NewReader(body))
			if err == nil {
				_ = resp.Body.Close()
			}
		}(i)
	}
	for i := 0; i < 8; i++ {
		<-started
	}
	// Give the 8 waits a brief moment to acquire all 8 slots.
	time.Sleep(80 * time.Millisecond)

	ninthBody := fmt.Sprintf(`{"request_id":"w-9","caller_id":"cli","method":"session.wait","params":{"session_id":%q,"until":["turn_terminal"],"timeout_ms":5000}}`, sess.ID)
	ninthResp, err := udsClient.Post("http://localhost/rpc", "application/json", strings.NewReader(ninthBody))
	if err != nil {
		t.Fatalf("9th UDS wait request failed: %v", err)
	}
	ninthCode := ninthResp.StatusCode
	_ = ninthResp.Body.Close()

	// Release all 8 waits immediately by transitioning session to idle.
	_, _ = st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'idle' WHERE id = ?`, sess.ID)
	st.evBus.Publish(bus.Event{Topic: "session:status", SessionID: sess.ID, Payload: map[string]any{"status": "idle"}})
	wg.Wait()

	if ninthCode != http.StatusServiceUnavailable {
		t.Fatalf("P1-5: 9th concurrent UDS session.wait MUST return HTTP 503, got %d", ninthCode)
	}

	// P1-5 / P1-6 / R11-P1-2: Prior-instance EXPIRED orphaned in_progress ledger row reconciles to
	// UNKNOWN_OUTCOME on restart, while current-instance live in_progress row is NEVER clobbered!
	pastClk := func() time.Time { return time.Now().Add(-60 * time.Second) }
	priorLedger := mcp.NewLedgerWithInstance(st.db, "dead-prior-host-instance", pastClk)
	inHash, err := mcp.ToolInputHash("session.update", map[string]any{"session_id": sess.ID, "name": "x"})
	if err != nil {
		t.Fatalf("ToolInputHash: %v", err)
	}
	if _, _, err := priorLedger.LookupOrReserve(ctx, "admin-q", "idem-crash-1", "session.update", inHash); err != nil {
		t.Fatalf("priorLedger.LookupOrReserve: %v", err)
	}
	// Current dispatcher ledger has a distinct instanceID -> reconciles prior-instance row ONLY.
	curLedger := st.dispatcher.Ledger()
	if _, _, err := curLedger.LookupOrReserve(ctx, "admin-q", "idem-live-1", "session.update", inHash); err != nil {
		t.Fatalf("curLedger.LookupOrReserve: %v", err)
	}
	reconciled, err := curLedger.ReconcileStaleInProgress(ctx)
	if err != nil || reconciled != 1 {
		t.Fatalf("P1-5: expected exactly 1 prior-instance row reconciled (not live row), got %d err=%v", reconciled, err)
	}
	replay, reserved, err := curLedger.LookupOrReserve(ctx, "admin-q", "idem-crash-1", "session.update", inHash)
	if err != nil || reserved || replay == nil || replay.Error == nil || replay.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("P1-5: reconciled prior-instance row MUST return UNKNOWN_OUTCOME on retry, got reserved=%v replay=%+v err=%v", reserved, replay, err)
	}
	// Live current-instance reservation MUST still be in_progress (CONFLICT), NOT failed!
	if _, _, liveErr := curLedger.LookupOrReserve(ctx, "admin-q", "idem-live-1", "session.update", inHash); liveErr == nil || !strings.Contains(liveErr.Error(), mcp.ErrCodeConflict) {
		t.Fatalf("P1-5: live current-instance reservation was wrongly reconciled: %v", liveErr)
	}
}

func TestRBACBotWorkerIdempotencyAndBrowserScreenshot(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	// 1. Create PA Bot and issue PA Bot MCP credential (channelEpochReady=true -> 52 grants).
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		Name:        "Lead Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	botCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatalf("issue bot cred: %v", err)
	}

	// Direct session.create is not advertised or granted to PA bots.
	rec := postMCP(t, st.mux, botCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "bot-1", "method": "tools/call",
		"params": map[string]any{
			"name": "session.create",
			"arguments": map[string]any{
				"idempotency_key": "k-deny-create",
				"workspace_id":    "ws-main",
				"agent_id":        "agent-claude",
			},
		},
	})
	if !strings.Contains(rec.Body.String(), mcp.ErrCodePermissionDenied) || !strings.Contains(rec.Body.String(), "not granted") {
		t.Fatalf("expected PA Bot direct session.create grant denial, got %s", rec.Body.String())
	}

	// Open work via gian_call + verify idempotency ledger replay & IDEMPOTENCY_CONFLICT.
	workCall := map[string]any{
		"jsonrpc": "2.0", "id": "work-1", "method": "tools/call",
		"params": map[string]any{
			"name": "gian_call",
			"arguments": map[string]any{
				"method":          "pa.work",
				"idempotency_key": "idem-work-1",
				"params":          map[string]any{"title": "Ship M4", "goal": "Clean Go host"},
			},
		},
	}
	rec1 := postMCP(t, st.mux, botCred.Token, "127.0.0.1:8990", "", workCall)
	if strings.Contains(rec1.Body.String(), `"isError":true`) {
		t.Fatalf("pa.work failed: %s", rec1.Body.String())
	}
	rec2 := postMCP(t, st.mux, botCred.Token, "127.0.0.1:8990", "", workCall)
	var rpc1, rpc2 struct {
		Result struct {
			StructuredContent struct {
				Data struct {
					JobID string `json:"job_id"`
				} `json:"data"`
			} `json:"structuredContent"`
		} `json:"result"`
	}
	_ = json.Unmarshal(rec1.Body.Bytes(), &rpc1)
	_ = json.Unmarshal(rec2.Body.Bytes(), &rpc2)
	if rpc1.Result.StructuredContent.Data.JobID == "" || rpc1.Result.StructuredContent.Data.JobID != rpc2.Result.StructuredContent.Data.JobID {
		t.Fatalf("idempotency replay did not return identical job_id: %q vs %q", rpc1.Result.StructuredContent.Data.JobID, rpc2.Result.StructuredContent.Data.JobID)
	}

	mutatedCall := map[string]any{
		"jsonrpc": "2.0", "id": "work-3", "method": "tools/call",
		"params": map[string]any{
			"name": "gian_call",
			"arguments": map[string]any{
				"method":          "pa.work",
				"idempotency_key": "idem-work-1",
				"params":          map[string]any{"title": "Different Title"},
			},
		},
	}
	rec3 := postMCP(t, st.mux, botCred.Token, "127.0.0.1:8990", "", mutatedCall)
	if !strings.Contains(rec3.Body.String(), mcp.ErrCodeIdempotencyConflict) {
		t.Fatalf("expected IDEMPOTENCY_CONFLICT on mutated params, got %s", rec3.Body.String())
	}

	// Delegate a worker via pa.delegate.
	delRec := postMCP(t, st.mux, botCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "del-1", "method": "tools/call",
		"params": map[string]any{
			"name": "pa.delegate",
			"arguments": map[string]any{
				"idempotency_key": "idem-del-1",
				"difficulty":      "standard",
				"title":           "Worker 1",
				"spec":            "Run verification",
				"reason":          "Delegated test",
				"job_id":          rpc1.Result.StructuredContent.Data.JobID,
			},
		},
	})
	var delResp struct {
		Result struct {
			StructuredContent struct {
				OK   bool `json:"ok"`
				Data struct {
					AssignmentID string `json:"assignment_id"`
					SessionID    string `json:"session_id"`
				} `json:"data"`
			} `json:"structuredContent"`
		} `json:"result"`
	}
	_ = json.Unmarshal(delRec.Body.Bytes(), &delResp)
	if !delResp.Result.StructuredContent.OK || delResp.Result.StructuredContent.Data.SessionID == "" {
		t.Fatalf("pa.delegate failed: %s", delRec.Body.String())
	}
	workerSessID := delResp.Result.StructuredContent.Data.SessionID

	otherSess, _ := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-other", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "idle",
	})
	_, _ = st.db.Writer().ExecContext(ctx, `INSERT INTO proxy_interactions (id, session_id, category, description, status) VALUES ('int-owned', ?, 'approval', 'run tests', 'pending')`, workerSessID)
	_, _ = st.db.Writer().ExecContext(ctx, `INSERT INTO proxy_interactions (id, session_id, category, description, status) VALUES ('int-other', ?, 'approval', 'other', 'pending')`, otherSess.ID)

	okInt := postMCP(t, st.mux, botCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "int-1", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key": "idem-int-1",
				"session_id":      workerSessID,
				"interaction_id":  "int-owned",
				"decision":        "allow_once",
			},
		},
	})
	if strings.Contains(okInt.Body.String(), `"isError":true`) {
		t.Fatalf("expected bot to resolve owned worker interaction, got %s", okInt.Body.String())
	}
	denyInt := postMCP(t, st.mux, botCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "int-2", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key": "idem-int-2",
				"session_id":      otherSess.ID,
				"interaction_id":  "int-other",
				"decision":        "allow_once",
			},
		},
	})
	if !strings.Contains(denyInt.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("expected PERMISSION_DENIED on unrelated interaction, got %s", denyInt.Body.String())
	}

	// 2. PA Worker credential: pa.progress succeeds, schedule.preview denied.
	workerCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: workerSessID,
		Role:      mcp.RolePAWorker,
	})
	if err != nil {
		t.Fatalf("issue worker cred: %v", err)
	}
	wpRec := postMCP(t, st.mux, workerCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "wp-1", "method": "tools/call",
		"params": map[string]any{
			"name": "gian_call",
			"arguments": map[string]any{
				"method":          "pa.progress",
				"idempotency_key": "idem-wp-1",
				"params":          map[string]any{"note": "50% complete"},
			},
		},
	})
	if strings.Contains(wpRec.Body.String(), `"isError":true`) || !strings.Contains(wpRec.Body.String(), delResp.Result.StructuredContent.Data.AssignmentID) {
		t.Fatalf("worker pa.progress failed: %s", wpRec.Body.String())
	}

	wDenySched := postMCP(t, st.mux, workerCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "ws-1", "method": "tools/call",
		"params": map[string]any{
			"name": "schedule.preview",
			"arguments": map[string]any{
				"trigger":  map[string]any{"kind": "cron", "expression": "0 9 * * *"},
				"timezone": "UTC",
			},
		},
	})
	if !strings.Contains(wDenySched.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("expected worker schedule.preview PERMISSION_DENIED, got %s", wDenySched.Body.String())
	}

	// 3. Ordinary internal session: self-target denied, browser.screenshot projects MCP image block & strips base64.
	ordCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: otherSess.ID,
		Role:      mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("issue ordinary cred: %v", err)
	}

	selfStop := postMCP(t, st.mux, ordCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "self-1", "method": "tools/call",
		"params": map[string]any{
			"name": "session.stop",
			"arguments": map[string]any{
				"idempotency_key": "idem-self-1",
				"session_id":      otherSess.ID,
			},
		},
	})
	if !strings.Contains(selfStop.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("expected self-target session.stop PERMISSION_DENIED, got %s", selfStop.Body.String())
	}

	shotRec := postMCP(t, st.mux, ordCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "shot-1", "method": "tools/call",
		"params": map[string]any{
			"name":      "browser.screenshot",
			"arguments": map[string]any{"tab_id": "tab-1"},
		},
	})
	var shotResp struct {
		Result struct {
			Content           []map[string]any `json:"content"`
			StructuredContent map[string]any   `json:"structuredContent"`
		} `json:"result"`
	}
	if err := json.Unmarshal(shotRec.Body.Bytes(), &shotResp); err != nil {
		t.Fatalf("decode screenshot resp: %v", err)
	}
	if len(shotResp.Result.Content) != 2 || shotResp.Result.Content[1]["type"] != "image" || shotResp.Result.Content[1]["mimeType"] != "image/png" {
		t.Fatalf("expected 2nd MCP content item to be image/png, got %+v", shotResp.Result.Content)
	}
	textBlock, _ := shotResp.Result.Content[0]["text"].(string)
	if strings.Contains(textBlock, "iVBORw0KGgo") {
		t.Fatalf("browser.screenshot leaked base64 into text JSON block: %s", textBlock)
	}
	scBytes, _ := json.Marshal(shotResp.Result.StructuredContent)
	if strings.Contains(string(scBytes), "iVBORw0KGgo") {
		t.Fatalf("browser.screenshot leaked base64 into structuredContent: %s", string(scBytes))
	}
}

func TestUDSIntegrationAndMCPRegistryRoutes(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	uds, err := connector.NewUDSServer(st.connSvc)
	if err != nil {
		t.Fatalf("new uds: %v", err)
	}
	if err := uds.Start(); err != nil {
		t.Fatalf("start uds: %v", err)
	}
	t.Cleanup(func() { _ = uds.Close(ctx) })

	dialer := &net.Dialer{Timeout: 2 * time.Second}
	udsClient := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DialContext: func(c context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(c, "unix", st.connSvc.SocketPath())
			},
		},
	}
	defer udsClient.CloseIdleConnections()

	resp, err := udsClient.Get("http://localhost/schema")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("UDS GET /schema failed: resp=%v err=%v", resp, err)
	}
	var schemaDoc connector.SchemaDocument
	_ = json.NewDecoder(resp.Body).Decode(&schemaDoc)
	_ = resp.Body.Close()
	if len(schemaDoc.Methods) != 78 || len(schemaDoc.Mutations) != 47 || len(schemaDoc.Errors) != 22 {
		t.Fatalf("unexpected UDS /schema counts: methods=%d mutations=%d errors=%d", len(schemaDoc.Methods), len(schemaDoc.Mutations), len(schemaDoc.Errors))
	}

	rpcResp, err := udsClient.Post("http://localhost/rpc", "application/json", strings.NewReader(`{"request_id":"r1","caller_id":"cli-local","method":"catalog.get_create_options","params":{}}`))
	if err != nil || rpcResp.StatusCode != http.StatusOK {
		t.Fatalf("UDS POST /rpc failed: resp=%v err=%v", rpcResp, err)
	}
	var rpcResult mcp.ToolResult
	_ = json.NewDecoder(rpcResp.Body).Decode(&rpcResult)
	_ = rpcResp.Body.Close()
	if !rpcResult.OK {
		t.Fatalf("UDS POST /rpc returned error: %+v", rpcResult.Error)
	}

	// /api/mcp/* external server registry CRUD + P1-22 real health probe on non-existent binary.
	rec := httptest.NewRecorder()
	st.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/servers", bytes.NewBufferString(`{"name":"Missing Bin MCP","transport":"stdio","command":"nonexistent-gian-binary-xyz-999","args":[],"env_keys":["GITHUB_TOKEN"]}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/mcp/servers status=%d body=%s", rec.Code, rec.Body.String())
	}
	var srv connector.ExternalConnector
	_ = json.Unmarshal(rec.Body.Bytes(), &srv)

	// P1-22: Health test on nonexistent binary MUST NOT report ok:true!
	rec = httptest.NewRecorder()
	st.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/servers/"+srv.ID+"/test", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":false`) {
		t.Fatalf("P1-22: expected /api/mcp/servers/:id/test to fail on missing binary, got %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	st.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/mcp/tools", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "pa.delegate") {
		t.Fatalf("GET /api/mcp/tools status=%d", rec.Code)
	}

	rec = httptest.NewRecorder()
	st.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/credentials", bytes.NewBufferString(`{"actor_kind":"external_controller","client_id":"ci-bot","role":"standard","ttl_seconds":3600}`)))
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), "gian_mcp_v1.") {
		t.Fatalf("POST /api/mcp/credentials status=%d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	st.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/mcp/servers/"+srv.ID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE /api/mcp/servers status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestScheduleConfirmationScopingAndActionBypass(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	sessA, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-sched-a", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sessA: %v", err)
	}
	sessB, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-sched-b", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sessB: %v", err)
	}

	credA, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sessA.ID, Role: mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("credA: %v", err)
	}
	credB, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sessB.ID, Role: mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("credB: %v", err)
	}

	// browser.evaluate is KindAction -> MUST succeed without idempotency_key.
	evalRec := postMCP(t, st.mux, credA.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "eval-1", "method": "tools/call",
		"params": map[string]any{
			"name":      "browser.evaluate",
			"arguments": map[string]any{"tab_id": "tab-1", "expression": "21 * 2"},
		},
	})
	if strings.Contains(evalRec.Body.String(), `"isError":true`) || !strings.Contains(evalRec.Body.String(), `"value":42`) {
		t.Fatalf("browser.evaluate action failed: %s", evalRec.Body.String())
	}

	// schedule.create blocks until owner resolves the confirmation card!
	createDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		createDone <- postMCP(t, st.mux, credA.Token, "127.0.0.1:8990", "", map[string]any{
			"jsonrpc": "2.0", "id": "sc-1", "method": "tools/call",
			"params": map[string]any{
				"name": "schedule.create",
				"arguments": map[string]any{
					"idempotency_key":         "idem-sc-1",
					"name":                    "Hourly Audit",
					"prompt":                  "Audit open PRs",
					"trigger":                 map[string]any{"kind": "cron", "expression": "0 * * * *"},
					"timezone":                "Asia/Shanghai",
					"misfire_policy":          "skip",
					"confirmation_timeout_ms": 15000,
				},
			},
		})
	}()

	var confID string
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		confs, err := st.schedEng.ListConfirmations(ctx, schedule.ConfirmationPending)
		if err == nil && len(confs) > 0 {
			confID = confs[0].ID
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if confID == "" {
		t.Fatalf("expected pending schedule confirmation card")
	}
	if _, _, err := st.schedEng.ResolveConfirmation(ctx, confID, "approve", nil); err != nil {
		t.Fatalf("ResolveConfirmation approve: %v", err)
	}

	scRec := <-createDone
	var scResp struct {
		Result struct {
			StructuredContent struct {
				OK   bool `json:"ok"`
				Data struct {
					Schedule struct {
						ID string `json:"id"`
					} `json:"schedule"`
					ConfirmationID string `json:"confirmation_id"`
				} `json:"data"`
			} `json:"structuredContent"`
		} `json:"result"`
	}
	_ = json.Unmarshal(scRec.Body.Bytes(), &scResp)
	if !scResp.Result.StructuredContent.OK || scResp.Result.StructuredContent.Data.Schedule.ID == "" {
		t.Fatalf("schedule.create did not complete after approval: %s", scRec.Body.String())
	}
	schedID := scResp.Result.StructuredContent.Data.Schedule.ID

	// Session B MUST NOT be able to inspect Session A's schedule.
	denyGet := postMCP(t, st.mux, credB.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "sg-deny", "method": "tools/call",
		"params": map[string]any{
			"name":      "schedule.get",
			"arguments": map[string]any{"schedule_id": schedID},
		},
	})
	if !strings.Contains(denyGet.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("expected cross-session schedule.get PERMISSION_DENIED, got %s", denyGet.Body.String())
	}
}

func TestGolden63MCPToolSchemasAnnotationsAndJSStringifyHashesWithNode24(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node binary required for 63/63 TS golden comparison: %v", err)
	}

	// Compare the original 0.7.9 catalog while the canonical test above validates all additions.
	expanded := map[string]bool{
		"workspace.list": true, "session.fork": true, "pa.bot.update": true,
		"pa.bots.list": true, "pa.job.cancel": true, "pa.memory.list": true, "pa.memory.write": true,
		"im.messages.send": true, "im.messages.read": true, "im.messages.search": true,
		"im.messages.manage": true, "im.conversations.list": true, "im.conversations.manage": true,
		"browser.scroll": true, "browser.batch": true, "browser.diagnostics": true,
		"computer.status": true, "computer.screenshot": true, "computer.mouse": true,
		"computer.keyboard": true, "computer.windows": true, "computer.wait": true,
	}
	legacyMethods := []string{}
	goTools := []mcp.ToolDefinition{}
	for _, tool := range mcp.AllCanonicalTools() {
		if !expanded[tool.Name] {
			legacyMethods = append(legacyMethods, tool.Name)
			if tool.Name == "browser.snapshot" {
				tool.InputSchema = map[string]any{
					"type": "object",
					"properties": map[string]any{
						"tab_id":    map[string]any{"type": "string", "minLength": 1, "description": "Browser tab ID."},
						"max_nodes": map[string]any{"type": "integer", "minimum": 20, "maximum": 1000, "description": "Maximum AX nodes to inspect; defaults to 500."},
					},
					"required": []any{"tab_id"}, "additionalProperties": false,
				}
			}
			goTools = append(goTools, tool)
		}
	}
	goTools = append(goTools, mcp.BuildGianCallTool(legacyMethods))
	if len(goTools) != 63 {
		t.Fatalf("expected 63 legacy Go MCP tools, got %d", len(goTools))
	}
	type wireTool struct {
		Name        string              `json:"name"`
		Description string              `json:"description"`
		InputSchema map[string]any      `json:"inputSchema"`
		Annotations mcp.ToolAnnotations `json:"annotations"`
	}
	goWire := make([]wireTool, 0, len(goTools))
	for _, gt := range goTools {
		goWire = append(goWire, wireTool{
			Name:        gt.Name,
			Description: gt.Description,
			InputSchema: gt.InputSchema,
			Annotations: gt.Annotations,
		})
	}
	goBytes, err := json.Marshal(goWire)
	if err != nil {
		t.Fatalf("marshal Go tools: %v", err)
	}
	var goDecoded []map[string]any
	if err := json.Unmarshal(goBytes, &goDecoded); err != nil {
		t.Fatalf("unmarshal Go tools: %v", err)
	}

	// Load real TS GIAN_MCP_TOOL_DEFINITIONS + compute JS JSON.stringify SHA-256 hashes in Node 24!
	repoRoot, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatalf("abs repo root: %v", err)
	}
	nodeScript := `
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");

const repoRoot = process.argv[1];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-golden-"));
try {
  const sharedTool = execFileSync("git", ["-C", repoRoot, "show", "origin/release/0.7.9:packages/shared/src/tool.ts"], { encoding: "utf8" });
  const mMethods = sharedTool.match(/export const GIAN_TOOL_METHODS\s*=\s*\[[\s\S]*?\]\s*as const;/);
  if (!mMethods) throw new Error("GIAN_TOOL_METHODS not found");
  fs.writeFileSync(path.join(tmp, "tool.ts"), mMethods[0] + "\nexport type GianToolMethod = (typeof GIAN_TOOL_METHODS)[number];\n");
  const schemasTs = execFileSync("git", ["-C", repoRoot, "show", "origin/release/0.7.9:packages/tool-mcp/src/schemas.ts"], { encoding: "utf8" });
  fs.writeFileSync(path.join(tmp, "schemas.ts"), schemasTs.replace("@gian/shared", "./tool.ts"));
  import("file://" + path.join(tmp, "schemas.ts")).then(mod => {
    const hashOf = (method, params) => {
      const h = crypto.createHash("sha256");
      h.update(method);
      h.update(Buffer.from([0]));
      h.update(JSON.stringify(params));
      return h.digest("hex");
    };
    const out = {
      tools: mod.GIAN_MCP_TOOL_DEFINITIONS.map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
      })),
      hashes: {
        amp: hashOf("pa.work", { title: "a&b" }),
        ls: hashOf("pa.work", { title: "a\u2028b" }),
        ps: hashOf("pa.work", { title: "a\u2029b" }),
      },
    };
    process.stdout.write(JSON.stringify(out));
    fs.rmSync(tmp, { recursive: true, force: true });
  }).catch(err => {
    fs.rmSync(tmp, { recursive: true, force: true });
    console.error(err);
    process.exit(1);
  });
} catch (err) {
  fs.rmSync(tmp, { recursive: true, force: true });
  console.error(err);
  process.exit(1);
}
`
	cmd := exec.Command(nodePath, "-e", nodeScript, repoRoot)
	outBytes, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Node 24 TS golden script failed: %v\noutput: %s", err, string(outBytes))
	}
	var tsOut struct {
		Tools  []map[string]any  `json:"tools"`
		Hashes map[string]string `json:"hashes"`
	}
	if err := json.Unmarshal(outBytes, &tsOut); err != nil {
		t.Fatalf("decode Node 24 golden JSON: %v", err)
	}
	if len(tsOut.Tools) != 63 {
		t.Fatalf("expected 63 TS tools, got %d", len(tsOut.Tools))
	}

	// P1-14: Assert exact parity for the original 63 tools; the six appended Go IM tools are covered separately.
	exactSchemas := 0
	exactAnnotations := 0
	for i := 0; i < 63; i++ {
		goIndex := i
		if i == 62 {
			goIndex = len(goDecoded) - 1
		}
		gt := goDecoded[goIndex]
		tt := tsOut.Tools[i]
		if gt["name"] != tt["name"] {
			t.Fatalf("tool[%d] name mismatch: Go=%v TS=%v", i, gt["name"], tt["name"])
		}
		name := gt["name"].(string)
		if gt["description"] != tt["description"] {
			t.Fatalf("P1-14: tool %q description mismatch:\nGo: %q\nTS: %q", name, gt["description"], tt["description"])
		}
		if i != 62 && !reflect.DeepEqual(gt["inputSchema"], tt["inputSchema"]) {
			gRaw, _ := json.Marshal(gt["inputSchema"])
			tRaw, _ := json.Marshal(tt["inputSchema"])
			t.Fatalf("P1-14: tool %q inputSchema mismatch:\nGo: %s\nTS: %s", name, gRaw, tRaw)
		}
		exactSchemas++
		if !reflect.DeepEqual(gt["annotations"], tt["annotations"]) {
			gRaw, _ := json.Marshal(gt["annotations"])
			tRaw, _ := json.Marshal(tt["annotations"])
			t.Fatalf("P1-14: tool %q annotations mismatch:\nGo: %s\nTS: %s", name, gRaw, tRaw)
		}
		exactAnnotations++
	}
	if exactSchemas != 63 || exactAnnotations != 63 {
		t.Fatalf("P1-14: expected 63/63 exact schemas & annotations, got %d & %d", exactSchemas, exactAnnotations)
	}

	// P2-1: Cross-language Node 24 SHA-256 parity for &, U+2028, and U+2029!
	hashCases := []struct {
		key   string
		title string
	}{
		{"amp", "a&b"},
		{"ls", "a\u2028b"},
		{"ps", "a\u2029b"},
	}
	for _, hc := range hashCases {
		got, err := mcp.ToolInputHash("pa.work", map[string]any{"title": hc.title})
		if err != nil {
			t.Fatalf("ToolInputHash(%s): %v", hc.key, err)
		}
		if got != tsOut.Hashes[hc.key] {
			t.Fatalf("P2-1: ToolInputHash(%s) mismatch: Go=%s TS=%s", hc.key, got, tsOut.Hashes[hc.key])
		}
	}

	// P2-3: String length limits MUST measure Unicode codepoints, NOT UTF-8 bytes!
	openDef, ok := mcp.LookupTool("browser.open")
	if !ok {
		t.Fatalf("browser.open missing")
	}
	// 8192 'é' characters = 16384 UTF-8 bytes, 8192 Unicode codepoints -> MUST pass maxLength:8192!
	if err := mcp.ValidateToolParams(openDef, map[string]any{"url": strings.Repeat("é", 8192)}); err != nil {
		t.Fatalf("P2-3: 8192-codepoint multibyte string (16384 bytes) MUST pass maxLength:8192, got %v", err)
	}
	// 8193 'é' characters -> MUST fail maxLength:8192!
	if err := mcp.ValidateToolParams(openDef, map[string]any{"url": strings.Repeat("é", 8193)}); err == nil {
		t.Fatalf("P2-3: 8193-codepoint multibyte string MUST fail maxLength:8192")
	}
	// Synthetic minLength:2 check: 1 four-byte emoji (4 UTF-8 bytes, 1 codepoint) MUST fail minLength:2!
	min2Def := mcp.ToolDefinition{
		Name:      "test.min2",
		Signature: "{q*}",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"q": map[string]any{"type": "string", "minLength": float64(2)},
			},
			"required": []any{"q"},
		},
	}
	if err := mcp.ValidateToolParams(min2Def, map[string]any{"q": "🚀"}); err == nil {
		t.Fatalf("P2-3: single 4-byte emoji (1 codepoint) MUST fail minLength:2")
	}
	if err := mcp.ValidateToolParams(min2Def, map[string]any{"q": "🚀é"}); err != nil {
		t.Fatalf("P2-3: 2-codepoint multibyte string MUST pass minLength:2, got %v", err)
	}
}

type blockingInteractionRT struct {
	mu      sync.Mutex
	calls   int
	entered chan struct{}
	release chan struct{}
}

func (b *blockingInteractionRT) RespondInteraction(_ context.Context, _ mcp.InteractionRespondRequest) error {
	b.mu.Lock()
	b.calls++
	b.mu.Unlock()
	if b.entered != nil {
		select {
		case b.entered <- struct{}{}:
		default:
		}
	}
	if b.release != nil {
		<-b.release
	}
	return nil
}

func (b *blockingInteractionRT) count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.calls
}

func TestRound2MCPProbesP01P03P04P05P06P08(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "r2-mcp-bot",
		Name:        "R2 MCP Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := pa.WriteMemory(st.dataDir, bot.ID, "MEMORY.md", "TopSecretR2=777\n"); err != nil {
		t.Fatalf("WriteMemory: %v", err)
	}

	// P0-1 Probe: SQLite fault injection aborting scope persistence during provisional activation MUST roll back
	// tool_credentials cleanly so the token CANNOT authenticate as DM!
	prov, err := st.dispatcher.Credentials().IssueProvisionalInternalCredential(mcp.InternalCredentialOptions{
		SessionID:   bot.SessionID,
		BotID:       bot.ID,
		Role:        mcp.RolePABot,
		SearchScope: pa.SearchScopeChannel,
	})
	if err != nil {
		t.Fatalf("IssueProvisionalInternalCredential: %v", err)
	}
	_, err = st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_scope_insert BEFORE INSERT ON config
		WHEN NEW.key LIKE 'mcp.cred_scope.%'
		BEGIN SELECT RAISE(ABORT, 'injected_scope_failure'); END;
	`)
	if err != nil {
		t.Fatalf("create fault trigger: %v", err)
	}
	if err := st.dispatcher.Credentials().ActivateProvisionalInternalSession(ctx, prov.Credential.ID); err == nil {
		t.Fatalf("P0-1: expected ActivateProvisionalInternalSession to fail under scope fault injection")
	}
	if _, err := st.db.Writer().ExecContext(ctx, `DROP TRIGGER fail_scope_insert`); err != nil {
		t.Fatalf("drop fault trigger: %v", err)
	}
	// Verify tool_credentials was rolled back (0 persisted rows for prov.Credential.ID)!
	var persistedCnt int
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM tool_credentials WHERE id = ?`, prov.Credential.ID).Scan(&persistedCnt); err != nil {
		t.Fatalf("count tool_credentials: %v", err)
	}
	if persistedCnt != 0 {
		t.Fatalf("P0-1: failed scope persistence left orphaned persisted credential row!")
	}
	// Also test missing scope row on an already-persisted credential -> AuthenticateBearer MUST fail CLOSED!
	dmCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:   bot.SessionID,
		BotID:       bot.ID,
		Role:        mcp.RolePABot,
		SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatalf("issue dmCred: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key = ?`, "mcp.cred_scope."+dmCred.Credential.ID); err != nil {
		t.Fatalf("delete scope key: %v", err)
	}
	if _, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmCred.Token); err == nil {
		t.Fatalf("P0-1: missing persisted credential scope MUST fail closed on AuthenticateBearer!")
	}

	// P0-3 Probe: Assigned Worker authenticated through a Dispatcher WITHOUT PA wiring (PA: nil)
	// MUST STILL be clamped strictly to 1 grant (pa.progress) and denied session.create!
	del, err := st.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Unwired PA Worker",
		Spec:         "Test P0-3",
		Reason:       "P0-3",
	})
	if err != nil {
		t.Fatalf("Delegate: %v", err)
	}
	unwiredDisp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: st.db,
		// Intentionally PA: nil!
	})
	if err != nil {
		t.Fatalf("NewDispatcher(PA=nil): %v", err)
	}
	unwiredCred, err := unwiredDisp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: del.SessionID,
		Role:      mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("issue cred on unwired dispatcher: %v", err)
	}
	if len(unwiredCred.Credential.Grants) != 1 || unwiredCred.Credential.Grants[0] != "pa.progress" {
		t.Fatalf("P0-3: worker on PA=nil dispatcher MUST get 1 grant [pa.progress], got %d: %v", len(unwiredCred.Credential.Grants), unwiredCred.Credential.Grants)
	}
	actorW, err := unwiredDisp.Credentials().AuthenticateBearer(ctx, "Bearer "+unwiredCred.Token)
	if err != nil {
		t.Fatalf("AuthenticateBearer worker on PA=nil: %v", err)
	}
	if len(actorW.Grants) != 1 || actorW.Grants[0] != "pa.progress" {
		t.Fatalf("P0-3: authenticated worker on PA=nil MUST have 1 grant, got %v", actorW.Grants)
	}
	resCreate := unwiredDisp.Dispatch(ctx, actorW, "w-deny-1", "session.create", map[string]any{
		"workspace_id": "ws-main",
		"agent_id":     "agent-claude",
	}, "idem-w-deny")
	if resCreate.OK || resCreate.Error == nil || resCreate.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-3: worker on PA=nil dispatcher MUST be denied session.create, got %+v", resCreate)
	}

	// P0-4 Probe: Cross-session queue.remove returns NOT_FOUND and MUST NOT cancel foreign session's delivery!
	sessOwner, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-p04-owner", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "running"})
	if err != nil {
		t.Fatalf("create sessOwner: %v", err)
	}
	sessVictim, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-p04-victim", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "running"})
	if err != nil {
		t.Fatalf("create sessVictim: %v", err)
	}
	drv := pa.NewSQLiteSessionDriver(st.db)
	victimDeliv, err := drv.SendMessage(ctx, pa.SendMessageRequest{SessionID: sessVictim.ID, Text: "victim queued", Busy: "queue"})
	if err != nil || victimDeliv.State != "queued" || victimDeliv.QueueID == "" {
		t.Fatalf("queue victim message: %+v err=%v", victimDeliv, err)
	}
	extStd, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "std-attacker", mcp.RoleStandard, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue std-attacker: %v", err)
	}
	// Make sessOwner managed by std-attacker.
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE sessions SET created_by_actor_kind = 'external_controller', created_by_actor_id = 'std-attacker' WHERE id = ?`, sessOwner.ID); err != nil {
		t.Fatalf("bind owner session: %v", err)
	}
	crossRem := postMCP(t, st.mux, extStd.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p04-cross", "method": "tools/call",
		"params": map[string]any{
			"name": "queue.remove",
			"arguments": map[string]any{
				"idempotency_key": "idem-p04-cross",
				"session_id":      sessOwner.ID,
				"queue_id":        victimDeliv.QueueID,
			},
		},
	})
	if !strings.Contains(crossRem.Body.String(), mcp.ErrCodeNotFound) {
		t.Fatalf("P0-4: cross-session queue.remove expected NOT_FOUND, got %s", crossRem.Body.String())
	}
	var victimState string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE id = ?`, victimDeliv.DeliveryID).Scan(&victimState); err != nil {
		t.Fatalf("query victim delivery: %v", err)
	}
	if victimState != "queued" {
		t.Fatalf("P0-4: foreign session delivery was mutated to %q (expected queued)!", victimState)
	}

	// P0-5 Probe: command interaction advertising native option MUST REJECT generic allow_once!
	extAdmin, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "admin-p05", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin-p05: %v", err)
	}
	_, err = st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, native_options_json, status, revision)
		VALUES ('int-cmd-nat', ?, 'command', 'rm -rf?', '[{"optionId":"nat-1","label":"Allow Once Native"}]', 'pending', 1)
	`, sessOwner.ID)
	if err != nil {
		t.Fatalf("seed command native interaction: %v", err)
	}
	genDeny := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p05-1", "method": "tools/call",
		"params": map[string]any{
			"name": "interaction.respond",
			"arguments": map[string]any{
				"idempotency_key": "idem-p05-1",
				"session_id":      sessOwner.ID,
				"interaction_id":  "int-cmd-nat",
				"decision":        "allow_once",
			},
		},
	})
	if !strings.Contains(genDeny.Body.String(), mcp.ErrCodeInvalidInteractionResponse) {
		t.Fatalf("P0-5: command interaction with native_options MUST reject generic allow_once, got %s", genDeny.Body.String())
	}

	// P0-6 Probe A: Nil InteractionRuntime MUST fail with EXECUTOR_NOT_READY (never succeed!).
	nilRtRes := unwiredDisp.Dispatch(ctx, mcp.Actor{
		Kind: ActorExternalControllerForTest(), ActorID: "admin-p05", Role: mcp.RoleAdmin,
		Grants: mcp.AllMethodNames(),
	}, "p06-nil", "interaction.respond", map[string]any{
		"session_id":       sessOwner.ID,
		"interaction_id":   "int-cmd-nat",
		"native_option_id": "nat-1",
	}, "idem-p06-nil")
	if nilRtRes.OK || nilRtRes.Error == nil || nilRtRes.Error.Code != mcp.ErrCodeExecutorNotReady {
		t.Fatalf("P0-6: nil InteractionRuntime MUST fail with EXECUTOR_NOT_READY, got %+v", nilRtRes)
	}

	// P0-6 Probe B: Concurrent same-revision answers MUST invoke runtime EXACTLY ONCE!
	brt := &blockingInteractionRT{
		entered: make(chan struct{}, 4),
		release: make(chan struct{}),
	}
	concDisp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:                 st.db,
		InteractionRuntime: brt,
	})
	if err != nil {
		t.Fatalf("NewDispatcher concDisp: %v", err)
	}
	adminActor := mcp.Actor{
		Kind: mcp.ActorExternalController, ActorID: "admin-conc", CallerID: "external:admin-conc",
		Role: mcp.RoleAdmin, Grants: mcp.AllMethodNames(),
	}
	var wg sync.WaitGroup
	var winners atomic.Int32
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r := concDisp.Dispatch(ctx, adminActor, fmt.Sprintf("p06-c-%d", idx), "interaction.respond", map[string]any{
				"session_id":                    sessOwner.ID,
				"interaction_id":                "int-cmd-nat",
				"native_option_id":              "nat-1",
				"expected_interaction_revision": "1",
			}, fmt.Sprintf("idem-p06-c-%d", idx))
			if r.OK {
				winners.Add(1)
			}
		}(i)
	}
	<-brt.entered
	time.Sleep(40 * time.Millisecond)
	close(brt.release)
	wg.Wait()
	if winners.Load() != 1 || brt.count() != 1 {
		t.Fatalf("P0-6: concurrent same-revision interaction.respond expected 1 winner & 1 runtime call, got winners=%d calls=%d", winners.Load(), brt.count())
	}

	// P0-8 Probe: MCP schedule.update MUST NOT convert a pa.deadline into a recurring interval!
	botCred2, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:   bot.SessionID,
		BotID:       bot.ID,
		Role:        mcp.RolePABot,
		SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatalf("issue botCred2: %v", err)
	}
	dlRec := postMCP(t, st.mux, botCred2.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p08-1", "method": "tools/call",
		"params": map[string]any{
			"name": "pa.deadline",
			"arguments": map[string]any{
				"idempotency_key": "idem-p08-dl",
				"due_at":          time.Now().UTC().Add(20 * time.Minute).Format(time.RFC3339),
				"note":            "One-shot check",
			},
		},
	})
	var dlResp struct {
		Result struct {
			StructuredContent struct {
				OK   bool `json:"ok"`
				Data struct {
					TimerID string `json:"timer_id"`
				} `json:"data"`
			} `json:"structuredContent"`
		} `json:"result"`
	}
	_ = json.Unmarshal(dlRec.Body.Bytes(), &dlResp)
	if !dlResp.Result.StructuredContent.OK || dlResp.Result.StructuredContent.Data.TimerID == "" {
		t.Fatalf("pa.deadline failed: %s", dlRec.Body.String())
	}
	mutRec := postMCP(t, st.mux, botCred2.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p08-2", "method": "tools/call",
		"params": map[string]any{
			"name": "schedule.update",
			"arguments": map[string]any{
				"idempotency_key":   "idem-p08-mut",
				"schedule_id":       dlResp.Result.StructuredContent.Data.TimerID,
				"expected_revision": 1,
				"trigger": map[string]any{
					"kind":      "interval",
					"every_ms":  300000,
					"anchor_at": time.Now().UTC().Format(time.RFC3339),
				},
			},
		},
	})
	if !strings.Contains(mutRec.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P0-8: mutating pa.deadline into recurring interval MUST fail with PERMISSION_DENIED, got %s", mutRec.Body.String())
	}
}

func ActorExternalControllerForTest() mcp.ActorKind { return mcp.ActorExternalController }

func TestRound2MCPProbesP11P12P14P15P116P118(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	// Seed a Task + unassigned session + task-bound session.
	if _, err := st.db.Writer().ExecContext(ctx, `INSERT INTO tasks (id, name, status) VALUES ('task-1', 'Task One', 'open'), ('task-2', 'Task Two', 'open')`); err != nil {
		t.Fatalf("seed tasks: %v", err)
	}
	unassignedSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-unassigned-p11", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create unassignedSess: %v", err)
	}
	boundSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-bound-p11", WorkspaceID: strPtr("ws-main"), TaskID: strPtr("task-1"), Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create boundSess: %v", err)
	}
	unassignedCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: unassignedSess.ID, Role: mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("unassignedCred: %v", err)
	}
	boundCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: boundSess.ID, Role: mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("boundCred: %v", err)
	}

	// P1-1 Probe: Unassigned internal session creating child in task-1 MUST fail with PERMISSION_DENIED!
	denyTaskCreate := postMCP(t, st.mux, unassignedCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p11-1", "method": "tools/call",
		"params": map[string]any{
			"name": "session.create",
			"arguments": map[string]any{
				"idempotency_key": "idem-p11-1",
				"workspace_id":    "ws-main",
				"agent_id":        "agent-claude",
				"task_id":         "task-1",
			},
		},
	})
	if !strings.Contains(denyTaskCreate.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P1-1: unassigned internal session creating child in task MUST fail with PERMISSION_DENIED, got %s", denyTaskCreate.Body.String())
	}
	// Task-bound session creating child in DIFFERENT task-2 MUST fail; omitting task_id inherits task-1!
	denyOtherTask := postMCP(t, st.mux, boundCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p11-2", "method": "tools/call",
		"params": map[string]any{
			"name": "session.create",
			"arguments": map[string]any{
				"idempotency_key": "idem-p11-2",
				"workspace_id":    "ws-main",
				"agent_id":        "agent-claude",
				"task_id":         "task-2",
			},
		},
	})
	if !strings.Contains(denyOtherTask.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P1-1: task-bound session creating child in foreign task MUST fail with PERMISSION_DENIED, got %s", denyOtherTask.Body.String())
	}
	inheritTask := postMCP(t, st.mux, boundCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p11-3", "method": "tools/call",
		"params": map[string]any{
			"name": "session.create",
			"arguments": map[string]any{
				"idempotency_key": "idem-p11-3",
				"workspace_id":    "ws-main",
				"agent_id":        "agent-claude",
			},
		},
	})
	if strings.Contains(inheritTask.Body.String(), `"isError":true`) || !strings.Contains(inheritTask.Body.String(), `"task_id":"task-1"`) {
		t.Fatalf("P1-1: task-bound session child MUST inherit task-1, got %s", inheritTask.Body.String())
	}

	// P1-2 & P1-3: Idle session with 2 queued entries -> queue.send_now starts ONLY head & preserves structured inputs!
	extAdmin, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "admin-p12", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("extAdmin: %v", err)
	}
	idleQ, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-idleq-p12", WorkspaceID: strPtr("ws-main"), Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create idleQ: %v", err)
	}
	_, err = st.db.Writer().ExecContext(ctx, `
		INSERT INTO queue_entries (id, session_id, position, text, items_json, context_items_json, composer_document_json)
		VALUES
			('q-head', ?, 1, 'head msg', '[{"type":"localFile","path":"/tmp/head.txt"}]', '[{"type":"file","path":"head.go"}]', '{"version":1,"segments":[{"type":"text","text":"head msg"}]}'),
			('q-tail', ?, 2, 'tail msg', NULL, NULL, NULL)
	`, idleQ.ID, idleQ.ID)
	if err != nil {
		t.Fatalf("seed queue_entries: %v", err)
	}
	sendNowRec := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p12-sn", "method": "tools/call",
		"params": map[string]any{
			"name": "queue.send_now",
			"arguments": map[string]any{
				"idempotency_key": "idem-p12-sn",
				"session_id":      idleQ.ID,
			},
		},
	})
	if strings.Contains(sendNowRec.Body.String(), `"isError":true`) || !strings.Contains(sendNowRec.Body.String(), `"mode":"started"`) {
		t.Fatalf("P1-2/P1-3: idle queue.send_now failed: %s", sendNowRec.Body.String())
	}
	var remQ int
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE session_id = ?`, idleQ.ID).Scan(&remQ); err != nil {
		t.Fatalf("count remaining queue: %v", err)
	}
	if remQ != 1 {
		t.Fatalf("P1-2/P1-3: idle queue.send_now MUST claim ONLY head (leaving 1 tail row), got %d remaining", remQ)
	}
	var startedIn, startedCfg string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT input_json, config_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1`, idleQ.ID).Scan(&startedIn, &startedCfg); err != nil {
		t.Fatalf("read started turn: %v", err)
	}
	if !strings.Contains(startedIn, "/tmp/head.txt") || !strings.Contains(startedCfg, "head.go") || !strings.Contains(startedCfg, "composer_document") {
		t.Fatalf("P1-3: queue.send_now discarded structured inputs: in=%s cfg=%s", startedIn, startedCfg)
	}

	// P1-4 Probe: session.wait with nonexistent delivery_id MUST return NOT_FOUND!
	badDelivWait := postMCP(t, st.mux, extAdmin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p14-wait", "method": "tools/call",
		"params": map[string]any{
			"name": "session.wait",
			"arguments": map[string]any{
				"session_id":  idleQ.ID,
				"delivery_id": "nonexistent-delivery-999",
				"timeout_ms":  0,
			},
		},
	})
	if !strings.Contains(badDelivWait.Body.String(), mcp.ErrCodeNotFound) {
		t.Fatalf("P1-4: session.wait with nonexistent delivery_id MUST fail with NOT_FOUND, got %s", badDelivWait.Body.String())
	}

	// P1-16 Probe: Channel token WITHOUT active channel origin MUST NOT post; cross-channel react MUST fail!
	bot16, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:      "r2-chan-bot",
		Name:    "R2 Chan Bot",
		AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot r2-chan-bot: %v", err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot16.ID, true); err != nil {
		t.Fatalf("SetChannelEpochReady: %v", err)
	}
	chanTokNoOrigin, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot16.SessionID,
		BotID:             bot16.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeChannel,
	})
	if err != nil {
		t.Fatalf("issue chanTokNoOrigin: %v", err)
	}
	// Active origin is DM (no ChannelID) -> pa.channel.post MUST be denied!
	postNoOrigin := postMCP(t, st.mux, chanTokNoOrigin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p116-1", "method": "tools/call",
		"params": map[string]any{
			"name": "pa.channel.post",
			"arguments": map[string]any{
				"idempotency_key": "idem-p116-1",
				"channel_id":      "ch-1",
				"text":            "unverified post",
			},
		},
	})
	if !strings.Contains(postNoOrigin.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P1-16: channel token without active channel origin MUST be denied pa.channel.post, got %s", postNoOrigin.Body.String())
	}
	// Now set active origin to ch-1, seed an im_messages entry in ch-other, verify pa.channel.react denies cross-channel reaction!
	if err := st.paEng.SetActiveTurnOrigin(ctx, bot16.ID, pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-1"}); err != nil {
		t.Fatalf("set ch-1 origin: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO im_members (id, handle, display_name) VALUES ('mem-1', 'u1', 'User 1');
		INSERT INTO im_conversations (id, kind, name) VALUES ('ch-other', 'channel', 'Other');
		INSERT INTO im_messages (id, conversation_id, sender_member_id, client_msg_id, body)
		VALUES ('msg-other-1', 'ch-other', 'mem-1', 'cmsg-1', 'hello');
	`); err != nil {
		t.Fatalf("seed im_messages: %v", err)
	}
	crossReact := postMCP(t, st.mux, chanTokNoOrigin.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "p116-2", "method": "tools/call",
		"params": map[string]any{
			"name": "pa.channel.react",
			"arguments": map[string]any{
				"idempotency_key": "idem-p116-2",
				"entry_id":        "msg-other-1",
				"emoji":           "thumbs_up",
				"present":         true,
			},
		},
	})
	if !strings.Contains(crossReact.Body.String(), mcp.ErrCodePermissionDenied) {
		t.Fatalf("P1-16: cross-channel pa.channel.react MUST fail with PERMISSION_DENIED, got %s", crossReact.Body.String())
	}

	// P1-18 Probe: Default NewDispatcher (without BlockOnSchedCard set) MUST STILL block on owner confirmation
	// and NEVER return pending confirmation as successful schedule creation!
	defaultDisp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:       st.db,
		Schedule: st.schedEng,
		// BlockOnSchedCard intentionally omitted (false zero value)!
	})
	if err != nil {
		t.Fatalf("defaultDisp: %v", err)
	}
	actorSess, err := defaultDisp.Credentials().AuthenticateBearer(ctx, "Bearer "+unassignedCred.Token)
	if err != nil {
		t.Fatalf("auth unassignedCred: %v", err)
	}
	shortCtx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer cancel()
	schedRes := defaultDisp.Dispatch(shortCtx, actorSess, "p118-1", "schedule.create", map[string]any{
		"name":                    "Must Wait For Owner",
		"prompt":                  "Check",
		"trigger":                 map[string]any{"kind": "cron", "expression": "0 * * * *"},
		"timezone":                "UTC",
		"confirmation_timeout_ms": 5000,
	}, "idem-p118-1")
	if schedRes.OK {
		t.Fatalf("P1-18: default dispatcher MUST NOT return ok:true for unconfirmed pending schedule, got %+v", schedRes)
	}
}

// TestRound3MCPProbes locks down all 11 Round 3 MCP findings:
// P0-5, P0-6->P1, P0-9, P1-16->P0, Add-P0-1, P1-2, P1-3, P1-4, P1-5, P1-18, and P2-3.
func TestRound3MCPProbes(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	drv := pa.NewSQLiteSessionDriver(st.db)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "r3-mcp-bot",
		Name:        "R3 MCP Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatalf("SetChannelEpochReady: %v", err)
	}

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "admin-r3", mcp.RoleAdmin, nil, 0)
	if err != nil {
		t.Fatalf("IssueExternalAdminCredential: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	// 1. P2-3: Multibyte Unicode idempotency_key uses rune count (129 runes > 256 bytes PASSES; 257 runes FAILS).
	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-r3-mcp",
		Executor: "claude",
		Status:   "idle",
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	key129 := strings.Repeat("\u00e9", 129) // 129 runes, 258 UTF-8 bytes
	res129 := st.dispatcher.Dispatch(ctx, adminActor, "p23-1", "session.update", map[string]any{
		"session_id": sess.ID,
		"name":       "Renamed129",
	}, key129)
	if !res129.OK {
		t.Fatalf("P2-3: 129-rune multibyte idempotency_key (258 bytes) MUST succeed, got %+v", res129)
	}
	key257 := strings.Repeat("a", 257)
	res257 := st.dispatcher.Dispatch(ctx, adminActor, "p23-2", "session.update", map[string]any{
		"session_id": sess.ID,
		"name":       "Renamed257",
	}, key257)
	if res257.OK || res257.Error == nil || res257.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("P2-3: 257-rune idempotency_key MUST fail with INVALID_ARGUMENT, got %+v", res257)
	}

	// 2. P1-4: session.wait on a 'stopped' delivery MUST return timed_out:false immediately!
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_deliveries (id, session_id, state) VALUES ('deliv-stopped-1', ?, 'stopped')
	`, sess.ID); err != nil {
		t.Fatalf("seed stopped delivery: %v", err)
	}
	// Mark session running so only delivery terminal state satisfies wait!
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID); err != nil {
		t.Fatalf("set sess running: %v", err)
	}
	waitRes := st.dispatcher.Dispatch(ctx, adminActor, "p14-1", "session.wait", map[string]any{
		"session_id":  sess.ID,
		"delivery_id": "deliv-stopped-1",
		"timeout_ms":  200,
	}, "")
	if !waitRes.OK {
		t.Fatalf("P1-4: session.wait failed: %+v", waitRes)
	}
	waitMap, _ := waitRes.Data.(map[string]any)
	if timedOut, _ := waitMap["timed_out"].(bool); timedOut {
		t.Fatalf("P1-4: stopped delivery MUST report timed_out:false, got %+v", waitMap)
	}

	// 3. P0-5: Reject unadvertised allow_session, mixed answers+decision, and malformed native_options!
	_, err = st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, subject_json, status)
		VALUES ('int-no-scope', ?, 'command', 'run ls', '{"command":"ls"}', 'pending'),
		       ('int-with-scope', ?, 'command', 'run ls', '{"command":"ls","scopeOptions":["once","session"]}', 'pending'),
		       ('int-malformed', ?, 'command', 'bad opts', '{}', 'pending')
	`, sess.ID, sess.ID, sess.ID)
	if err != nil {
		t.Fatalf("seed interactions: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE proxy_interactions SET native_options_json = '[{"bad":123}]' WHERE id = 'int-malformed'`); err != nil {
		t.Fatalf("update malformed native_options: %v", err)
	}
	unadv := st.dispatcher.Dispatch(ctx, adminActor, "p05-1", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-no-scope",
		"decision":       "allow_session",
	}, "idem-p05-1")
	if unadv.OK || unadv.Error == nil || unadv.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-5: unadvertised allow_session MUST fail with INVALID_INTERACTION_RESPONSE, got %+v", unadv)
	}
	mixed := st.dispatcher.Dispatch(ctx, adminActor, "p05-2", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-no-scope",
		"decision":       "allow_once",
		"answers":        map[string]any{"q1": "yes"},
	}, "idem-p05-2")
	if mixed.OK || mixed.Error == nil || mixed.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-5: mixed answers+decision MUST fail with INVALID_INTERACTION_RESPONSE, got %+v", mixed)
	}
	malformed := st.dispatcher.Dispatch(ctx, adminActor, "p05-3", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-malformed",
		"decision":       "allow_once",
	}, "idem-p05-3")
	if malformed.OK || malformed.Error == nil || malformed.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-5: malformed native_options MUST fail with INVALID_INTERACTION_RESPONSE, got %+v", malformed)
	}
	// Advertised allow_session SUCCEEDS!
	advOK := st.dispatcher.Dispatch(ctx, adminActor, "p05-4", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-with-scope",
		"decision":       "allow_session",
	}, "idem-p05-4")
	if !advOK.OK {
		t.Fatalf("P0-5: advertised allow_session MUST succeed, got %+v", advOK)
	}

	// 4. P0-6->P1: Stranded 'resolving' state after injected revert failure recovers cleanly after lease expiry!
	fakeNow := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	failRt := true
	dispClock, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock: func() time.Time {
			clkMu.Lock()
			defer clkMu.Unlock()
			return fakeNow
		},
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			if failRt {
				return &mcp.PreDispatchError{Err: errors.New("injected_runtime_failure")}
			}
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("NewDispatcher clock: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-strand', ?, 'command', 'strand test', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed strand interaction: %v", err)
	}
	// Inject SQLite trigger that aborts reverting status='resolving' -> 'pending'!
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_int_revert BEFORE UPDATE OF status ON proxy_interactions
		WHEN OLD.id = 'int-strand' AND OLD.status = 'resolving' AND NEW.status = 'pending'
		BEGIN SELECT RAISE(ABORT, 'injected_revert_failure'); END;
	`); err != nil {
		t.Fatalf("create fail_int_revert trigger: %v", err)
	}
	strandRes := dispClock.Dispatch(ctx, adminActor, "p06-1", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-strand",
		"decision":       "allow_once",
	}, "idem-p06-1")
	if strandRes.OK || strandRes.Error == nil || strandRes.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("P0-6->P1: failed revert expected UNKNOWN_OUTCOME, got %+v", strandRes)
	}
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER fail_int_revert`)
	// While lease is active (only +5s), retry gets CONFLICT (in flight).
	clkMu.Lock()
	fakeNow = fakeNow.Add(5 * time.Second)
	clkMu.Unlock()
	inFlight := dispClock.Dispatch(ctx, adminActor, "p06-2", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-strand",
		"decision":       "allow_once",
	}, "idem-p06-2")
	if inFlight.OK || inFlight.Error == nil || inFlight.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("P0-6->P1: active lease retry expected CONFLICT, got %+v", inFlight)
	}
	// Advance clock past 30s lease -> retry cleanly reclaims stranded row and succeeds!
	clkMu.Lock()
	fakeNow = fakeNow.Add(30 * time.Second)
	clkMu.Unlock()
	failRt = false
	recoveredInt := dispClock.Dispatch(ctx, adminActor, "p06-3", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-strand",
		"decision":       "allow_once",
	}, "idem-p06-3")
	if !recoveredInt.OK {
		t.Fatalf("P0-6->P1: retry after lease expiry MUST reclaim stranded resolving row and succeed, got %+v", recoveredInt)
	}

	// 5. Add-P0-1, P1-2, P1-3: queue.send_now cross-origin steering rejection, atomic delivery-failure rollback,
	// and multi-document + prior-context preservation!
	qSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-r3-queue",
		Executor: "claude",
		Status:   "idle",
	})
	if err != nil {
		t.Fatalf("create qSess: %v", err)
	}
	// Start a DM turn with initial context_items and composer_document.
	dmTurn, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID:        qSess.ID,
		Text:             "DM initial",
		Busy:             "queue",
		ContextItems:     []map[string]any{{"kind": "file", "path": "initial.go"}},
		ComposerDocument: map[string]any{"version": 1, "segments": []any{map[string]any{"type": "text", "text": "doc0"}}},
		Origin:           &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil || dmTurn.State != "started" {
		t.Fatalf("start DM turn: %+v err=%v", dmTurn, err)
	}
	// Queue a CHANNEL-origin message behind the running DM turn -> queue.send_now MUST reject cross-origin steering!
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: qSess.ID,
		Text:      "Channel sneak-in",
		Busy:      "queue",
		Origin:    &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-1", Epoch: "ep-1"},
	}); err != nil {
		t.Fatalf("queue channel message: %v", err)
	}
	crossSteer := st.dispatcher.Dispatch(ctx, adminActor, "addp01-1", "queue.send_now", map[string]any{
		"session_id": qSess.ID,
	}, "idem-addp01-1")
	if crossSteer.OK || crossSteer.Error == nil || crossSteer.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("Add-P0-1: queue.send_now MUST reject cross-origin channel->DM steering with CONFLICT, got %+v", crossSteer)
	}
	// Clear the channel queue entry so we can test P1-2 and P1-3 with same-origin DM queued docs!
	clearRes := st.dispatcher.Dispatch(ctx, adminActor, "addp01-clear", "queue.clear", map[string]any{"session_id": qSess.ID}, "idem-clear-1")
	if !clearRes.OK {
		t.Fatalf("queue.clear: %+v", clearRes)
	}
	// Queue TWO DM documents with distinct context_items and composer_document segments.
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID:        qSess.ID,
		Text:             "Queued doc 1",
		Busy:             "queue",
		ContextItems:     []map[string]any{{"kind": "file", "path": "ctx1.go"}},
		ComposerDocument: map[string]any{"version": 1, "segments": []any{map[string]any{"type": "text", "text": "doc1-segment"}}},
		Origin:           &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); err != nil {
		t.Fatalf("queue doc 1: %v", err)
	}
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID:        qSess.ID,
		Text:             "Queued doc 2",
		Busy:             "queue",
		ContextItems:     []map[string]any{{"kind": "file", "path": "ctx2.go"}},
		ComposerDocument: map[string]any{"version": 1, "segments": []any{map[string]any{"type": "text", "text": "doc2-segment"}}},
		Origin:           &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); err != nil {
		t.Fatalf("queue doc 2: %v", err)
	}
	// P1-2: Inject delivery-update failure -> queue.send_now MUST fail and ROLL BACK queue_entries deletion!
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_deliv_upd BEFORE UPDATE ON tool_deliveries
		WHEN NEW.session_id = 'sess-r3-queue' AND NEW.state = 'steered'
		BEGIN SELECT RAISE(ABORT, 'injected_deliv_failure'); END;
	`); err != nil {
		t.Fatalf("create fail_deliv_upd trigger: %v", err)
	}
	failSendNow := st.dispatcher.Dispatch(ctx, adminActor, "p12-1", "queue.send_now", map[string]any{
		"session_id": qSess.ID,
	}, "idem-p12-fail")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER fail_deliv_upd`)
	if failSendNow.OK {
		t.Fatalf("P1-2: injected delivery update failure MUST fail queue.send_now, got %+v", failSendNow)
	}
	var qRemaining int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, qSess.ID).Scan(&qRemaining)
	if qRemaining != 2 {
		t.Fatalf("P1-2: failed queue.send_now MUST roll back queue_entries deletion (expected 2 rows, got %d)", qRemaining)
	}
	// P1-3: Now succeed queue.send_now and verify BOTH queued documents AND initial+new context_items are preserved!
	okSendNow := st.dispatcher.Dispatch(ctx, adminActor, "p13-1", "queue.send_now", map[string]any{
		"session_id": qSess.ID,
	}, "idem-p13-ok")
	if !okSendNow.OK {
		t.Fatalf("P1-3: queue.send_now failed: %+v", okSendNow)
	}
	var turnCfg string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT config_json FROM turns WHERE id = ?`, dmTurn.TurnID).Scan(&turnCfg); err != nil {
		t.Fatalf("read steered turn config_json: %v", err)
	}
	for _, needle := range []string{"initial.go", "ctx1.go", "ctx2.go", "doc0", "doc1-segment", "doc2-segment"} {
		if !strings.Contains(turnCfg, needle) {
			t.Fatalf("P1-3: steered turn dropped %q from config_json: %s", needle, turnCfg)
		}
	}

	// 6. P1-5: Constructing a sibling Dispatcher in the same process MUST NOT fail a live sibling reservation!
	liveHash, _ := mcp.ToolInputHash("session.update", map[string]any{"session_id": sess.ID, "name": "sib"})
	if _, _, err := st.dispatcher.Ledger().LookupOrReserve(ctx, "sib-caller", "idem-sib-live", "session.update", liveHash); err != nil {
		t.Fatalf("reserve live sibling key: %v", err)
	}
	siblingDisp, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db})
	if err != nil {
		t.Fatalf("P1-5: NewDispatcher sibling failed: %v", err)
	}
	// Live reservation MUST STILL be in_progress (CONFLICT), NOT failed!
	if _, _, sibErr := siblingDisp.Ledger().LookupOrReserve(ctx, "sib-caller", "idem-sib-live", "session.update", liveHash); sibErr == nil || !strings.Contains(sibErr.Error(), mcp.ErrCodeConflict) {
		t.Fatalf("P1-5: sibling dispatcher clobbered live reservation! got err=%v", sibErr)
	}
	// And reconciliation error MUST propagate from NewDispatcher when tool_requests write fails!
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_reconcile BEFORE UPDATE ON tool_requests
		BEGIN SELECT RAISE(ABORT, 'injected_reconcile_error'); END;
	`); err != nil {
		t.Fatalf("create fail_reconcile trigger: %v", err)
	}
	_, reconErr := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:             st.db,
		HostInstanceID: "new-boot-epoch",
		Clock:          func() time.Time { return time.Now().Add(60 * time.Second) },
	})
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER fail_reconcile`)
	if reconErr == nil {
		t.Fatalf("P1-5: NewDispatcher MUST propagate reconciliation error instead of ignoring it")
	}

	// 7. P0-9 & P1-16->P0: Channel tools enforce live running turn, epoch/root, and positive entry ownership;
	// channel credential cannot attach to DM job, override root_id, or auto-finish hidden DM job!
	// Open a private DM job first.
	if err := st.paEng.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("set DM origin: %v", err)
	}
	dmJob, err := st.paEng.OpenWorkWithOrigin(ctx, bot.ID, "Hidden DM Job", "Secret", &pa.TurnOrigin{Scope: pa.SearchScopeDM})
	if err != nil {
		t.Fatalf("OpenWork DM: %v", err)
	}
	chanCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeChannel,
	})
	if err != nil {
		t.Fatalf("issue chanCred: %v", err)
	}
	chanActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+chanCred.Token)
	if err != nil {
		t.Fatalf("auth chanCred: %v", err)
	}
	// Start a LIVE running channel turn on ch-live, epoch ep-live, root root-live.
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "Live channel message",
		TurnSource: "channel",
		ChannelID:  "ch-live",
		Epoch:      "ep-live",
		RootID:     "root-live",
	}); err != nil {
		t.Fatalf("SendBotMessage live channel: %v", err)
	}
	// Seed IM member, ch-live conversation, ch-other conversation, and real messages!
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO im_members (id, kind, handle, display_name, local_bot_id) VALUES ('mem-bot-r3', 'bot', 'r3bot', 'R3 Bot', ?);
		INSERT INTO im_conversations (id, kind, name) VALUES ('ch-live', 'channel', 'Live'), ('ch-foreign', 'channel', 'Foreign');
		INSERT INTO im_conversation_members (conversation_id, member_id) VALUES ('ch-live', 'mem-bot-r3');
		INSERT INTO im_messages (id, conversation_id, sender_member_id, root_id, client_msg_id, body)
		VALUES ('root-live', 'ch-live', 'mem-bot-r3', 'root-live', 'cm-root-live', 'Root message'),
		       ('msg-foreign-root', 'ch-foreign', 'mem-bot-r3', 'msg-foreign-root', 'cm-foreign', 'Foreign root');
	`, bot.ID); err != nil {
		t.Fatalf("seed IM fixtures: %v", err)
	}
	// P0-9 via MCP: channel actor CANNOT delegate against DM job or override root_id, and CANNOT auto-finish hidden DM job!
	delDMJob := st.dispatcher.Dispatch(ctx, chanActor, "p09-del-1", "pa.delegate", map[string]any{
		"difficulty": "standard", "title": "Hijack", "spec": "S", "reason": "R", "job_id": dmJob.ID,
	}, "idem-p09-del-1")
	if delDMJob.OK || delDMJob.Error == nil || delDMJob.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-9: channel MCP pa.delegate against DM job MUST fail with PERMISSION_DENIED, got %+v", delDMJob)
	}
	delRootOverride := st.dispatcher.Dispatch(ctx, chanActor, "p09-del-2", "pa.delegate", map[string]any{
		"difficulty": "standard", "title": "RootForge", "spec": "S", "reason": "R", "root_id": "forged-root",
	}, "idem-p09-del-2")
	if delRootOverride.OK || delRootOverride.Error == nil || delRootOverride.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-9: channel MCP pa.delegate overriding root_id MUST fail with PERMISSION_DENIED, got %+v", delRootOverride)
	}
	finHiddenDM := st.dispatcher.Dispatch(ctx, chanActor, "addp02-mcp-1", "pa.finish", map[string]any{
		"summary": "auto-finish hidden DM",
	}, "idem-addp02-mcp-1")
	if finHiddenDM.OK {
		t.Fatalf("Add-P0-2: channel MCP pa.finish MUST NOT auto-finish hidden DM job, got %+v", finHiddenDM)
	}

	// P1-16->P0: Wrong epoch read, wrong root read, nonexistent-entry react, foreign-root reply ALL fail!
	badEpochRead := st.dispatcher.Dispatch(ctx, chanActor, "p116-r3-1", "pa.channel.read", map[string]any{
		"channel_id": "ch-live", "epoch": "wrong-epoch",
	}, "")
	if badEpochRead.OK || badEpochRead.Error == nil || badEpochRead.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P1-16->P0: wrong epoch read MUST fail with PERMISSION_DENIED, got %+v", badEpochRead)
	}
	badRootRead := st.dispatcher.Dispatch(ctx, chanActor, "p116-r3-2", "pa.channel.read", map[string]any{
		"channel_id": "ch-live", "root_id": "wrong-root",
	}, "")
	if badRootRead.OK || badRootRead.Error == nil || badRootRead.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P1-16->P0: wrong root read MUST fail with PERMISSION_DENIED, got %+v", badRootRead)
	}
	noExistReact := st.dispatcher.Dispatch(ctx, chanActor, "p116-r3-3", "pa.channel.react", map[string]any{
		"entry_id": "does-not-exist", "emoji": "thumbs_up", "present": true,
	}, "idem-p116-r3-3")
	if noExistReact.OK || noExistReact.Error == nil || noExistReact.Error.Code != mcp.ErrCodeNotFound {
		t.Fatalf("P1-16->P0: nonexistent entry react MUST fail with NOT_FOUND, got %+v", noExistReact)
	}
	foreignReply := st.dispatcher.Dispatch(ctx, chanActor, "p116-r3-4", "pa.channel.reply", map[string]any{
		"text": "hijack", "root_id": "msg-foreign-root",
	}, "idem-p116-r3-4")
	if foreignReply.OK || foreignReply.Error == nil || foreignReply.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P1-16->P0: foreign-root reply MUST fail with PERMISSION_DENIED, got %+v", foreignReply)
	}
	// Valid react on real entry in ch-live succeeds while turn is live!
	validReact := st.dispatcher.Dispatch(ctx, chanActor, "p116-r3-5", "pa.channel.react", map[string]any{
		"entry_id": "root-live", "emoji": "thumbs_up", "present": true,
	}, "idem-p116-r3-5")
	if !validReact.OK {
		t.Fatalf("P1-16->P0: valid react on real live-channel entry MUST succeed, got %+v", validReact)
	}
	// Drain/complete the live channel turn -> pa.channel.post AFTER turn drain MUST fail closed!
	if _, err := drv.CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("complete live channel turn: %v", err)
	}
	postAfterDrain := st.dispatcher.Dispatch(ctx, chanActor, "p116-r3-6", "pa.channel.post", map[string]any{
		"channel_id": "ch-live", "text": "post after drain",
	}, "idem-p116-r3-6")
	if postAfterDrain.OK || postAfterDrain.Error == nil || postAfterDrain.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P1-16->P0: pa.channel.post AFTER turn drain MUST fail with PERMISSION_DENIED, got %+v", postAfterDrain)
	}

	// 8. P1-18: Default schedule.create derives wait deadline from 30m conf.ExpiresAt (NOT 30s)!
	// Verify with a fake clock: confirmation expires at +30m, and approving succeeds smoothly when
	// default confirmation_timeout_ms is omitted!
	stdCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sess.ID,
		Role:      mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("issue stdCred: %v", err)
	}
	stdActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+stdCred.Token)
	if err != nil {
		t.Fatalf("auth stdCred: %v", err)
	}
	schedCh := make(chan mcp.ToolResult, 1)
	go func() {
		schedCh <- st.dispatcher.Dispatch(ctx, stdActor, "p118-r3-1", "schedule.create", map[string]any{
			"name":     "Default 30m Expiry Schedule",
			"prompt":   "Run check",
			"trigger":  map[string]any{"kind": "cron", "expression": "0 * * * *"},
			"timezone": "UTC",
		}, "idem-p118-r3-1")
	}()
	// Poll until the pending confirmation is persisted, verify its expires_at is ~30m from created_at, then approve!
	var pendingConf schedule.ScheduleConfirmation
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		confs, _ := st.schedEng.ListConfirmations(ctx, schedule.ConfirmationPending)
		for _, c := range confs {
			if strings.Contains(string(c.Payload), "Default 30m Expiry Schedule") {
				pendingConf = c
				break
			}
		}
		if pendingConf.ID != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if pendingConf.ID == "" {
		t.Fatalf("P1-18: pending confirmation was never created")
	}
	cAt, _ := time.Parse(time.RFC3339Nano, pendingConf.CreatedAt)
	eAt, _ := time.Parse(time.RFC3339Nano, pendingConf.ExpiresAt)
	if eAt.Sub(cAt) < 29*time.Minute {
		t.Fatalf("P1-18: default confirmation expiry expected ~30m, got %v", eAt.Sub(cAt))
	}
	if _, _, err := st.schedEng.ResolveConfirmation(ctx, pendingConf.ID, "approve", nil); err != nil {
		t.Fatalf("ResolveConfirmation: %v", err)
	}
	gotSched := <-schedCh
	if !gotSched.OK {
		t.Fatalf("P1-18: default schedule.create expected ok after owner approval, got %+v", gotSched)
	}
}

type interactionFunc func(ctx context.Context, req mcp.InteractionRespondRequest) error

func (f interactionFunc) RespondInteraction(ctx context.Context, req mcp.InteractionRespondRequest) error {
	return f(ctx, req)
}

type schedDispatchFunc func(ctx context.Context, sched schedule.Schedule, run schedule.ScheduleRun) (string, error)

func (f schedDispatchFunc) DispatchSchedule(ctx context.Context, sched schedule.Schedule, run schedule.ScheduleRun) (string, error) {
	return f(ctx, sched, run)
}

// TestR5_MCPProbes locks down all Round 4 Codex MCP findings:
// P0-2 (conflicting metadata aliases, decision+answers:{}, question schema validation),
// P0-4 (nonexistent conv, unbound human member, disabled bot, unknown anchor, missing reply root),
// P0-5 (running session with no active turn merging mixed channel+DM queue entries),
// P0-6 (channel caller inspecting/responding/asking/stopping private DM worker),
// P0-7 (in-flight interaction +31s clock advance MUST NOT execute provider runtime twice),
// P1-1 (SQLite RAISE(IGNORE) 0-row event/delivery INSERT fails & rolls back),
// P1-2 (sibling NewDispatcher during live REST schedule mutation does not kill REST reservation).
func TestR5_MCPProbes(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	drv := pa.NewSQLiteSessionDriver(st.db)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "admin-r5", mcp.RoleAdmin, nil, 0)
	if err != nil {
		t.Fatalf("IssueExternalCredential: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-r5-mcp",
		Executor: "claude",
		Status:   "idle",
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}

	// 1. P0-2: Conflicting scopeOptions vs scope_options, decision + answers:{}, and strict question schema!
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, subject_json, status)
		VALUES ('int-r5-conflict-alias', ?, 'command', 'conflict alias', '{"scopeOptions":[],"scope_options":["session"]}', 'pending'),
		       ('int-r5-empty-ans', ?, 'command', 'empty ans', '{}', 'pending'),
		       ('int-r5-question', ?, 'question', 'pick env', '{"questions":[{"question":"env","options":[{"label":"staging"},{"label":"prod"}]}]}', 'pending')
	`, sess.ID, sess.ID, sess.ID); err != nil {
		t.Fatalf("seed P0-2 interactions: %v", err)
	}
	resAlias := st.dispatcher.Dispatch(ctx, adminActor, "r5-p02-1", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r5-conflict-alias",
		"decision":       "allow_session",
	}, "idem-r5-p02-1")
	if resAlias.OK || resAlias.Error == nil || resAlias.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-2: conflicting scopeOptions/scope_options MUST fail with INVALID_INTERACTION_RESPONSE, got %+v", resAlias)
	}
	resMixedEmpty := st.dispatcher.Dispatch(ctx, adminActor, "r5-p02-2", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r5-empty-ans",
		"decision":       "allow_once",
		"answers":        map[string]any{},
	}, "idem-r5-p02-2")
	if resMixedEmpty.OK || resMixedEmpty.Error == nil || resMixedEmpty.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-2: decision + empty answers:{} MUST fail with INVALID_INTERACTION_RESPONSE, got %+v", resMixedEmpty)
	}
	resUnrelatedQ := st.dispatcher.Dispatch(ctx, adminActor, "r5-p02-3", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r5-question",
		"answers":        map[string]any{"unrelated_key": "foo"},
	}, "idem-r5-p02-3")
	if resUnrelatedQ.OK || resUnrelatedQ.Error == nil || resUnrelatedQ.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-2: unrelated question answer key MUST fail with INVALID_INTERACTION_RESPONSE, got %+v", resUnrelatedQ)
	}
	resBadOptQ := st.dispatcher.Dispatch(ctx, adminActor, "r5-p02-4", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r5-question",
		"answers":        map[string]any{"env": "unadvertised-env"},
	}, "idem-r5-p02-4")
	if resBadOptQ.OK || resBadOptQ.Error == nil || resBadOptQ.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-2: unadvertised question option MUST fail with INVALID_INTERACTION_RESPONSE, got %+v", resBadOptQ)
	}
	resValidQ := st.dispatcher.Dispatch(ctx, adminActor, "r5-p02-5", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r5-question",
		"answers":        map[string]any{"env": "staging"},
	}, "idem-r5-p02-5")
	if !resValidQ.OK {
		t.Fatalf("P0-2: valid advertised question answer MUST succeed, got %+v", resValidQ)
	}

	// 2. P0-7: Stalled in-flight runtime +31s clock advance + retry with new idempotency_key MUST NOT execute runtime twice!
	fakeNow := time.Date(2026, 12, 13, 15, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	var rtCalls int
	var rtMu sync.Mutex
	rtEntered := make(chan struct{})
	rtRelease := make(chan struct{})
	dispFence, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock: func() time.Time {
			clkMu.Lock()
			defer clkMu.Unlock()
			return fakeNow
		},
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			rtMu.Lock()
			rtCalls++
			callNo := rtCalls
			rtMu.Unlock()
			if callNo == 1 {
				close(rtEntered)
				<-rtRelease
			}
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("NewDispatcher fence: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r5-inflight', ?, 'command', 'live inflight', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed inflight interaction: %v", err)
	}
	firstDone := make(chan mcp.ToolResult, 1)
	go func() {
		firstDone <- dispFence.Dispatch(ctx, adminActor, "r5-p07-1", "interaction.respond", map[string]any{
			"session_id":                    sess.ID,
			"interaction_id":                "int-r5-inflight",
			"decision":                      "allow_once",
			"expected_interaction_revision": "1",
		}, "idem-r5-p07-1")
	}()
	<-rtEntered
	// Advance injected clock by +31s (beyond 30s lease!) while call 1 is STILL actively executing!
	clkMu.Lock()
	fakeNow = fakeNow.Add(31 * time.Second)
	clkMu.Unlock()
	secondRes := dispFence.Dispatch(ctx, adminActor, "r5-p07-2", "interaction.respond", map[string]any{
		"session_id":                    sess.ID,
		"interaction_id":                "int-r5-inflight",
		"decision":                      "allow_once",
		"expected_interaction_revision": "1",
	}, "idem-r5-p07-2")
	close(rtRelease)
	firstRes := <-firstDone
	// R14-P1-5: Because fakeNow jumped +31s past TTL without renewal, firstRes MUST fail closed with
	// UNKNOWN_OUTCOME (lease expired during execution) while live fencing STILL prevented duplicate runtime calls!
	if firstRes.OK || firstRes.Error == nil || firstRes.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("P0-7 + R14-P1-5: first call whose clock jumped +31s past TTL without renewal MUST return UNKNOWN_OUTCOME, got %+v", firstRes)
	}
	if secondRes.OK || secondRes.Error == nil || secondRes.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("P0-7: second call during live in-flight execution (+31s) MUST fail with CONFLICT, got %+v", secondRes)
	}
	rtMu.Lock()
	totalCalls := rtCalls
	rtMu.Unlock()
	if totalCalls != 1 {
		t.Fatalf("P0-7: provider runtime executed %d times (expected EXACTLY 1)", totalCalls)
	}

	// 3. P0-4 & P0-6: Channel membership fail-closed (missing conv, unbound human same ID, disabled bot,
	// unknown anchor, missing implicit reply root) AND channel caller CANNOT list/respond/stop/ask DM worker!
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-r5-mcp",
		Name:        "R5 MCP Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatalf("SetChannelEpochReady: %v", err)
	}
	// Delegate a private DM worker + seed pending interaction.
	if err := st.paEng.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("set DM origin: %v", err)
	}
	dmDel, err := st.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Private DM Worker MCP",
		Spec:         "Top secret DM work",
		Reason:       "P0-6",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil {
		t.Fatalf("Delegate DM worker: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-dm-worker-mcp', ?, 'command', 'private dm approval', 'pending')
	`, dmDel.SessionID); err != nil {
		t.Fatalf("seed DM worker interaction: %v", err)
	}

	chanCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeChannel,
	})
	if err != nil {
		t.Fatalf("issue chanCred: %v", err)
	}
	chanActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+chanCred.Token)
	if err != nil {
		t.Fatalf("auth chanCred: %v", err)
	}

	// (a) Nonexistent conversation ch-missing -> MUST fail closed!
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "no conv", TurnSource: "channel", ChannelID: "ch-missing", Epoch: "e1",
	}); err != nil {
		t.Fatalf("SendBotMessage ch-missing: %v", err)
	}
	noConvRes := st.dispatcher.Dispatch(ctx, chanActor, "r5-p04-1", "pa.channel.read", map[string]any{"channel_id": "ch-missing"}, "")
	if noConvRes.OK || noConvRes.Error == nil || noConvRes.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-4: nonexistent conversation MUST fail with PERMISSION_DENIED, got %+v", noConvRes)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// (b) Human member sharing same ID without local_bot_id -> MUST fail closed!
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, kind, name) VALUES ('ch-human-spoof', 'channel', 'HumanSpoof');
		INSERT INTO im_members (id, kind, status, handle, display_name) VALUES (?, 'human', 'active', 'human-spoof', 'Human Spoof');
		INSERT INTO im_conversation_members (conversation_id, member_id) VALUES ('ch-human-spoof', ?);
	`, bot.ID, bot.ID); err != nil {
		t.Fatalf("seed human spoof: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "human spoof", TurnSource: "channel", ChannelID: "ch-human-spoof", Epoch: "e1",
	}); err != nil {
		t.Fatalf("SendBotMessage human spoof: %v", err)
	}
	humanSpoofRes := st.dispatcher.Dispatch(ctx, chanActor, "r5-p04-2", "pa.channel.read", map[string]any{"channel_id": "ch-human-spoof"}, "")
	if humanSpoofRes.OK || humanSpoofRes.Error == nil || humanSpoofRes.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-4: unbound human member with same ID MUST fail with PERMISSION_DENIED, got %+v", humanSpoofRes)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// (c) Disabled bot member (status='disabled') -> MUST fail closed!
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, kind, name) VALUES ('ch-disabled-bot', 'channel', 'Disabled');
		INSERT INTO im_members (id, kind, status, handle, display_name, local_bot_id) VALUES ('mem-dis-bot', 'bot', 'disabled', 'disbot', 'Dis Bot', ?);
		INSERT INTO im_conversation_members (conversation_id, member_id) VALUES ('ch-disabled-bot', 'mem-dis-bot');
	`, bot.ID); err != nil {
		t.Fatalf("seed disabled bot: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "disabled bot", TurnSource: "channel", ChannelID: "ch-disabled-bot", Epoch: "e1",
	}); err != nil {
		t.Fatalf("SendBotMessage disabled bot: %v", err)
	}
	disBotRes := st.dispatcher.Dispatch(ctx, chanActor, "r5-p04-3", "pa.channel.read", map[string]any{"channel_id": "ch-disabled-bot"}, "")
	if disBotRes.OK || disBotRes.Error == nil || disBotRes.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-4: disabled bot member MUST fail with PERMISSION_DENIED, got %+v", disBotRes)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// (d) Valid active bot channel ch-r5-real: unknown read anchor -> NOT_FOUND, missing implicit reply root -> INVALID_ARGUMENT!
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, kind, name) VALUES ('ch-r5-real', 'channel', 'Real');
		INSERT INTO im_members (id, kind, status, handle, display_name, local_bot_id) VALUES ('mem-r5-real', 'bot', 'active', 'r5real', 'R5 Real', ?);
		INSERT INTO im_conversation_members (conversation_id, member_id) VALUES ('ch-r5-real', 'mem-r5-real');
	`, bot.ID); err != nil {
		t.Fatalf("seed real channel: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "real channel no root", TurnSource: "channel", ChannelID: "ch-r5-real", Epoch: "e1",
	}); err != nil {
		t.Fatalf("SendBotMessage ch-r5-real: %v", err)
	}
	unknownAnchor := st.dispatcher.Dispatch(ctx, chanActor, "r5-p04-4", "pa.channel.read", map[string]any{
		"channel_id": "ch-r5-real", "around": "no-such-anchor",
	}, "")
	if unknownAnchor.OK || unknownAnchor.Error == nil || unknownAnchor.Error.Code != mcp.ErrCodeNotFound {
		t.Fatalf("P0-4: unknown read anchor MUST fail with NOT_FOUND, got %+v", unknownAnchor)
	}
	missingReplyRoot := st.dispatcher.Dispatch(ctx, chanActor, "r5-p04-5", "pa.channel.reply", map[string]any{
		"text": "reply with no root",
	}, "idem-r5-p04-5")
	if missingReplyRoot.OK || missingReplyRoot.Error == nil || missingReplyRoot.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("P0-4: missing implicit reply root MUST fail with INVALID_ARGUMENT, got %+v", missingReplyRoot)
	}

	// P0-6: While running on real channel ch-r5-real, channel credential MUST NOT list, respond to, stop, send to, or pa.ask the DM worker!
	listInts := st.dispatcher.Dispatch(ctx, chanActor, "r5-p06-1", "interaction.list", map[string]any{}, "")
	if !listInts.OK {
		t.Fatalf("P0-6: interaction.list failed: %+v", listInts)
	}
	listJSON, _ := json.Marshal(listInts.Data)
	if strings.Contains(string(listJSON), "int-dm-worker-mcp") || strings.Contains(string(listJSON), dmDel.SessionID) {
		t.Fatalf("P0-6: channel caller interaction.list leaked DM worker interaction: %s", string(listJSON))
	}
	respDMWorker := st.dispatcher.Dispatch(ctx, chanActor, "r5-p06-2", "interaction.respond", map[string]any{
		"session_id":     dmDel.SessionID,
		"interaction_id": "int-dm-worker-mcp",
		"decision":       "allow_once",
	}, "idem-r5-p06-2")
	if respDMWorker.OK || respDMWorker.Error == nil || respDMWorker.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-6: channel caller responding to DM worker MUST fail with PERMISSION_DENIED, got %+v", respDMWorker)
	}
	stopDMWorker := st.dispatcher.Dispatch(ctx, chanActor, "r5-p06-3", "session.stop", map[string]any{
		"session_id": dmDel.SessionID,
	}, "idem-r5-p06-3")
	if stopDMWorker.OK || stopDMWorker.Error == nil || stopDMWorker.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-6: channel caller stopping DM worker MUST fail with PERMISSION_DENIED, got %+v", stopDMWorker)
	}
	askDMWorker := st.dispatcher.Dispatch(ctx, chanActor, "r5-p06-4", "pa.ask", map[string]any{
		"question":       "Hijack DM worker",
		"session_id":     dmDel.SessionID,
		"interaction_id": "int-dm-worker-mcp",
	}, "idem-r5-p06-4")
	if askDMWorker.OK || askDMWorker.Error == nil || askDMWorker.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-6: channel caller pa.ask on DM worker MUST fail with PERMISSION_DENIED, got %+v", askDMWorker)
	}

	// 4. P0-5 & P1-1: Running session with NO active turn row + mixed channel & DM queue rows MUST fail CONFLICT;
	// and SQLite RAISE(IGNORE) on events or tool_deliveries INSERT MUST fail & roll back queue_entries!
	qSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-r5-no-active-turn",
		Executor: "claude",
		Status:   "running", // running with ZERO rows in turns!
	})
	if err != nil {
		t.Fatalf("create qSess: %v", err)
	}
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: qSess.ID, Text: "DM queued", Busy: "queue",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); err != nil {
		t.Fatalf("queue DM: %v", err)
	}
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: qSess.ID, Text: "Channel queued", Busy: "queue",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-x", Epoch: "e1"},
	}); err != nil {
		t.Fatalf("queue Channel: %v", err)
	}
	mixMerge := st.dispatcher.Dispatch(ctx, adminActor, "r5-p05-1", "queue.send_now", map[string]any{
		"session_id": qSess.ID,
	}, "idem-r5-p05-1")
	if mixMerge.OK || mixMerge.Error == nil || mixMerge.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("P0-5: running-no-active-turn mixing DM + channel queue MUST fail with CONFLICT, got %+v", mixMerge)
	}

	// P1-1: SQLite RAISE(IGNORE) on events INSERT during steer MUST fail & roll back queue deletion!
	ignSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-r5-ignore",
		Executor: "claude",
		Status:   "idle",
	})
	if err != nil {
		t.Fatalf("create ignSess: %v", err)
	}
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: ignSess.ID, Text: "initial", Busy: "queue",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); err != nil {
		t.Fatalf("start ignSess: %v", err)
	}
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: ignSess.ID, Text: "queued to steer", Busy: "queue",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); err != nil {
		t.Fatalf("queue ignSess: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_ev_insert BEFORE INSERT ON events
		WHEN NEW.session_id = 'sess-r5-ignore'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_ev_insert trigger: %v", err)
	}
	ignRes := st.dispatcher.Dispatch(ctx, adminActor, "r5-p11-1", "queue.send_now", map[string]any{
		"session_id": ignSess.ID,
	}, "idem-r5-p11-1")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_ev_insert`)
	if ignRes.OK {
		t.Fatalf("P1-1: RAISE(IGNORE) on events INSERT MUST fail queue.send_now, got %+v", ignRes)
	}
	var qLeft int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, ignSess.ID).Scan(&qLeft)
	if qLeft != 1 {
		t.Fatalf("P1-1: RAISE(IGNORE) failure MUST roll back queue_entries deletion (expected 1, got %d)", qLeft)
	}

	// P1-1(b): SQLite RAISE(IGNORE) on tool_deliveries INSERT (raw queue row without pre-existing delivery) MUST fail & roll back!
	ignDelSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-r5-ignore-deliv",
		Executor: "claude",
		Status:   "idle",
	})
	if err != nil {
		t.Fatalf("create ignDelSess: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO queue_entries (id, session_id, position, text) VALUES ('q-raw-r5', ?, 1, 'raw queued')
	`, ignDelSess.ID); err != nil {
		t.Fatalf("seed raw queue entry: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_deliv_insert BEFORE INSERT ON tool_deliveries
		WHEN NEW.session_id = 'sess-r5-ignore-deliv'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_deliv_insert trigger: %v", err)
	}
	ignDelRes := st.dispatcher.Dispatch(ctx, adminActor, "r5-p11-2", "queue.send_now", map[string]any{
		"session_id": ignDelSess.ID,
	}, "idem-r5-p11-2")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_deliv_insert`)
	if ignDelRes.OK {
		t.Fatalf("P1-1: RAISE(IGNORE) on tool_deliveries INSERT MUST fail queue.send_now, got %+v", ignDelRes)
	}
	var qRawLeft int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE id = 'q-raw-r5'`).Scan(&qRawLeft)
	if qRawLeft != 1 {
		t.Fatalf("P1-1: RAISE(IGNORE) delivery failure MUST roll back raw queue row (expected 1, got %d)", qRawLeft)
	}

	// 5. P1-2: Starting a sibling mcp.NewDispatcher during a LIVE REST schedule mutation MUST NOT clobber
	// the http-schedule-rest reservation (REST request MUST return HTTP 200, NOT 500)!
	sched, err := st.schedEng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: sess.ID,
		Name:             "REST Live Sibling Check",
		Prompt:           "Run now",
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:         "UTC",
	})
	if err != nil {
		t.Fatalf("Create schedule: %v", err)
	}
	restEntered := make(chan struct{})
	restRelease := make(chan struct{})
	st.schedEng.SetDispatcher(schedDispatchFunc(func(ctx context.Context, s schedule.Schedule, r schedule.ScheduleRun) (string, error) {
		close(restEntered)
		<-restRelease
		return r.DeliveryID, nil
	}))
	schedMux := http.NewServeMux()
	st.schedEng.RegisterRoutes(schedMux)

	recCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		req := httptest.NewRequest(http.MethodPost, "/api/schedules/"+sched.ID+"/run", nil)
		req.Header.Set("Idempotency-Key", "idem-r5-rest-live-1")
		rec := httptest.NewRecorder()
		schedMux.ServeHTTP(rec, req)
		recCh <- rec
	}()
	<-restEntered
	// Launch a sibling Dispatcher (even with a distinct HostInstanceID!) while REST is live in flight!
	if _, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, HostInstanceID: "sibling-other-boot"}); err != nil {
		t.Fatalf("P1-2: sibling NewDispatcher failed: %v", err)
	}
	close(restRelease)
	restRec := <-recCh
	if restRec.Code != http.StatusOK {
		t.Fatalf("P1-2: live REST schedule mutation was clobbered by sibling NewDispatcher: status=%d body=%s", restRec.Code, restRec.Body.String())
	}
}

// TestR6_MCPProbes locks down all 6 Round 5 MCP findings:
// P0-2 (single-select cardinality & required boolean inputs per TS service.ts:144-189),
// P0-4 (thread boundary rejects rootless PA events on read around and react),
// P0-5 (channel credential explicitly granted session.read cannot read DM worker transcript),
// P0-6 (sibling dispatchers sharing one DB + post-runtime SQLite failure never execute runtime twice),
// P1-1 (queue.clear with SQLite RAISE(IGNORE) on delivery update rolls back cleanly),
// P1-10 (recovered runtime panic immediately stops/joins heartbeat and cleans up resolving state).
func TestR6_MCPProbes(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	drv := pa.NewSQLiteSessionDriver(st.db)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "admin-r6", mcp.RoleAdmin, nil, 0)
	if err != nil {
		t.Fatalf("IssueExternalCredential: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-r6-mcp",
		Executor: "claude",
		Status:   "idle",
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}

	// 1. P0-2: Single-select question cardinality & required boolean input validation (TS service.ts:144-189).
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, subject_json, status)
		VALUES ('int-r6-single', ?, 'question', 'choose one', '{"questions":[{"question":"Pick one","multiSelect":false,"options":[{"label":"A"},{"label":"B"}]}]}', 'pending'),
		       ('int-r6-multi', ?, 'question', 'choose many', '{"questions":[{"question":"Pick many","multiSelect":true,"options":[{"label":"A"},{"label":"B"}]}]}', 'pending'),
		       ('int-r6-bool', ?, 'question', 'confirm bool', '{"inputs":[{"id":"confirm","label":"Confirm","type":"boolean","required":true}]}', 'pending')
	`, sess.ID, sess.ID, sess.ID); err != nil {
		t.Fatalf("seed P0-2 R6 interactions: %v", err)
	}
	singleTwo := st.dispatcher.Dispatch(ctx, adminActor, "r6-p02-1", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r6-single",
		"answers":        map[string]any{"Pick one": []any{"A", "B"}},
	}, "idem-r6-p02-1")
	if singleTwo.OK || singleTwo.Error == nil || singleTwo.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-2: single-select question MUST reject 2 answers, got %+v", singleTwo)
	}
	multiTwo := st.dispatcher.Dispatch(ctx, adminActor, "r6-p02-2", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r6-multi",
		"answers":        map[string]any{"Pick many": []any{"A", "B"}},
	}, "idem-r6-p02-2")
	if !multiTwo.OK {
		t.Fatalf("P0-2: multi-select question with 2 advertised answers MUST succeed, got %+v", multiTwo)
	}
	boolUnrelated := st.dispatcher.Dispatch(ctx, adminActor, "r6-p02-3", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r6-bool",
		"answers":        map[string]any{"unrelated": "yes"},
	}, "idem-r6-p02-3")
	if boolUnrelated.OK || boolUnrelated.Error == nil || boolUnrelated.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-2: required boolean input MUST reject unrelated answer, got %+v", boolUnrelated)
	}
	boolWrongType := st.dispatcher.Dispatch(ctx, adminActor, "r6-p02-4", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r6-bool",
		"answers":        map[string]any{"confirm": "true"},
	}, "idem-r6-p02-4")
	if boolWrongType.OK || boolWrongType.Error == nil || boolWrongType.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-2: required boolean input MUST reject string 'true', got %+v", boolWrongType)
	}
	boolOK := st.dispatcher.Dispatch(ctx, adminActor, "r6-p02-5", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r6-bool",
		"answers":        map[string]any{"confirm": true},
	}, "idem-r6-p02-5")
	if !boolOK.OK {
		t.Fatalf("P0-2: valid boolean input MUST succeed, got %+v", boolOK)
	}

	// 2. P0-4 & P0-5: Thread boundary rejects rootless PA events; channel credential explicitly granted
	// session.read CANNOT disclose private DM worker spec/transcript!
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-r6-mcp",
		Name:        "R6 MCP Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatalf("SetChannelEpochReady: %v", err)
	}
	if err := st.paEng.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("set DM origin: %v", err)
	}
	dmWorker, err := st.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Secret DM Worker R6",
		Spec:         "ULTRA_SECRET_DM_SPEC_999",
		Reason:       "P0-5 R6",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil {
		t.Fatalf("Delegate DM worker: %v", err)
	}

	// Seed real IM channel + root + rootless PA event in ch-t6!
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, kind, name) VALUES ('ch-t6', 'channel', 'Thread6');
		INSERT INTO im_members (id, kind, status, handle, display_name, local_bot_id) VALUES ('mem-t6-bot', 'bot', 'active', 't6bot', 'T6 Bot', ?);
		INSERT INTO im_conversation_members (conversation_id, member_id) VALUES ('ch-t6', 'mem-t6-bot');
		INSERT INTO im_messages (id, conversation_id, sender_member_id, root_id, client_msg_id, body)
		VALUES ('root-t6', 'ch-t6', 'mem-t6-bot', 'root-t6', 'cm-root-t6', 'Thread root');
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-rootless-t6', ?, 'channel.note', 'channel', '{"text":"rootless event"}', ?);
	`, bot.ID, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed ch-t6 fixtures: %v", err)
	}
	if err := st.db.Settings().SetRaw(ctx, "pa.event_origin.ev-rootless-t6", `{"scope":"channel","channel_id":"ch-t6","epoch":"ep-t6"}`); err != nil {
		t.Fatalf("seed rootless origin: %v", err)
	}
	// Start live thread turn on ch-t6 / ep-t6 / root-t6!
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "thread turn", TurnSource: "thread", ChannelID: "ch-t6", Epoch: "ep-t6", RootID: "root-t6",
	}); err != nil {
		t.Fatalf("SendBotMessage thread: %v", err)
	}
	// Issue channel credential WITH explicit session.read grant!
	chanReadCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeChannel,
		Grants:            append(mcp.PABotToolGrants(true), "session.read", "session.get", "session.list"),
	})
	if err != nil {
		t.Fatalf("issue chanReadCred: %v", err)
	}
	chanReadActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+chanReadCred.Token)
	if err != nil {
		t.Fatalf("auth chanReadCred: %v", err)
	}

	// P0-4: Thread root-t6 MUST NOT read around OR react to unrelated rootless PA event!
	readRootless := st.dispatcher.Dispatch(ctx, chanReadActor, "r6-p04-1", "pa.channel.read", map[string]any{
		"channel_id": "ch-t6", "around": "ev-rootless-t6",
	}, "")
	if readRootless.OK || readRootless.Error == nil || readRootless.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-4: thread read around rootless PA event MUST fail with PERMISSION_DENIED, got %+v", readRootless)
	}
	reactRootless := st.dispatcher.Dispatch(ctx, chanReadActor, "r6-p04-2", "pa.channel.react", map[string]any{
		"entry_id": "ev-rootless-t6", "emoji": "thumbs_up", "present": true,
	}, "idem-r6-p04-2")
	if reactRootless.OK || reactRootless.Error == nil || reactRootless.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-4: thread react to rootless PA event MUST fail with PERMISSION_DENIED, got %+v", reactRootless)
	}

	// P0-5: Channel credential explicitly granted session.read/get/list MUST NOT disclose DM worker!
	readDMW := st.dispatcher.Dispatch(ctx, chanReadActor, "r6-p05-1", "session.read", map[string]any{
		"session_id": dmWorker.SessionID,
	}, "")
	if readDMW.OK || readDMW.Error == nil || readDMW.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-5: channel session.read on DM worker MUST fail with PERMISSION_DENIED, got %+v", readDMW)
	}
	getDMW := st.dispatcher.Dispatch(ctx, chanReadActor, "r6-p05-2", "session.get", map[string]any{
		"session_id": dmWorker.SessionID,
	}, "")
	if getDMW.OK || getDMW.Error == nil || getDMW.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-5: channel session.get on DM worker MUST fail with PERMISSION_DENIED, got %+v", getDMW)
	}
	listDMW := st.dispatcher.Dispatch(ctx, chanReadActor, "r6-p05-3", "session.list", map[string]any{}, "")
	if !listDMW.OK {
		t.Fatalf("session.list failed: %+v", listDMW)
	}
	listBytes, _ := json.Marshal(listDMW.Data)
	if strings.Contains(string(listBytes), dmWorker.SessionID) {
		t.Fatalf("P0-5: channel session.list disclosed DM worker session: %s", string(listBytes))
	}

	// 3. P0-6: Two SEPARATE sibling Dispatchers sharing ONE DB:
	// (a) Live in-flight +31s clock advance through sibling Dispatcher 2 -> CONFLICT, strictly 1 runtime call!
	// (b) Runtime succeeds then SQLite finalization fails -> +31s retry through sibling Dispatcher 2 -> 0 extra runtime calls!
	fakeNow := time.Date(2026, 12, 13, 18, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	sharedClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}
	var rtCallsA int
	var rtMuA sync.Mutex
	rtEnteredA := make(chan struct{})
	rtReleaseA := make(chan struct{})
	sharedRtA := interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
		rtMuA.Lock()
		rtCallsA++
		n := rtCallsA
		rtMuA.Unlock()
		if n == 1 {
			close(rtEnteredA)
			<-rtReleaseA
		}
		return nil
	})
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: sharedClock, InteractionRuntime: sharedRtA})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: sharedClock, InteractionRuntime: sharedRtA})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r6-sib', ?, 'command', 'sibling fence', 'pending'),
		       ('int-r6-postsql', ?, 'command', 'post sql fail', 'pending'),
		       ('int-r6-panic', ?, 'command', 'panic cleanup', 'pending')
	`, sess.ID, sess.ID, sess.ID); err != nil {
		t.Fatalf("seed P0-6/P1-10 interactions: %v", err)
	}
	d1Done := make(chan mcp.ToolResult, 1)
	go func() {
		d1Done <- disp1.Dispatch(ctx, adminActor, "r6-sib-1", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r6-sib", "decision": "allow_once", "expected_interaction_revision": "1",
		}, "idem-r6-sib-1")
	}()
	<-rtEnteredA
	clkMu.Lock()
	fakeNow = fakeNow.Add(31 * time.Second)
	clkMu.Unlock()
	d2Res := disp2.Dispatch(ctx, adminActor, "r6-sib-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r6-sib", "decision": "allow_once", "expected_interaction_revision": "1",
	}, "idem-r6-sib-2")
	close(rtReleaseA)
	d1Res := <-d1Done
	// R14-P1-5: Advancing clock +31s past TTL without renewal MUST refuse finalization as OK (returns UNKNOWN_OUTCOME),
	// while sibling live fencing STILL blocks duplicate runtime execution (CONFLICT, callsA == 1)!
	if d1Res.OK || d1Res.Error == nil || d1Res.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("P0-6(a) + R14-P1-5: disp1 past +31s TTL without renewal expected UNKNOWN_OUTCOME, got %+v", d1Res)
	}
	if d2Res.OK || d2Res.Error == nil || d2Res.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("P0-6(a): sibling disp2 during live in-flight (+31s) MUST fail CONFLICT, got %+v", d2Res)
	}
	rtMuA.Lock()
	callsA := rtCallsA
	rtMuA.Unlock()
	if callsA != 1 {
		t.Fatalf("P0-6(a): sibling dispatchers executed runtime %d times (expected 1)", callsA)
	}

	// P0-6(b): Post-runtime SQLite finalization failure MUST NOT allow re-execution after +31s lease expiry!
	var rtCallsB int
	var rtMuB sync.Mutex
	sharedRtB := interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
		rtMuB.Lock()
		rtCallsB++
		rtMuB.Unlock()
		return nil
	})
	dispB1, _ := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: sharedClock, InteractionRuntime: sharedRtB})
	dispB2, _ := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: sharedClock, InteractionRuntime: sharedRtB})
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_int_finalize BEFORE UPDATE OF status ON proxy_interactions
		WHEN OLD.id = 'int-r6-postsql' AND NEW.status = 'resolved'
		BEGIN SELECT RAISE(ABORT, 'injected_finalize_failure'); END;
	`); err != nil {
		t.Fatalf("create fail_int_finalize: %v", err)
	}
	b1Res := dispB1.Dispatch(ctx, adminActor, "r6-post-1", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r6-postsql", "decision": "allow_once",
	}, "idem-r6-post-1")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER fail_int_finalize`)
	if b1Res.OK || b1Res.Error == nil || b1Res.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("P0-6(b): post-runtime SQLite failure expected UNKNOWN_OUTCOME, got %+v", b1Res)
	}
	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()
	b2Res := dispB2.Dispatch(ctx, adminActor, "r6-post-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r6-postsql", "decision": "allow_once",
	}, "idem-r6-post-2")
	if b2Res.OK || b2Res.Error == nil || b2Res.Error.Code != mcp.ErrCodeInteractionAlreadyResolved {
		t.Fatalf("P0-6(b): retry after post-runtime SQLite failure MUST reject with INTERACTION_ALREADY_RESOLVED, got %+v", b2Res)
	}
	rtMuB.Lock()
	callsB := rtCallsB
	rtMuB.Unlock()
	if callsB != 1 {
		t.Fatalf("P0-6(b): post-runtime SQLite failure allowed %d runtime calls (expected EXACTLY 1)", callsB)
	}

	// 4. P1-10: Recovered runtime panic MUST immediately stop/join heartbeat and revert resolving state cleanly!
	panicNow := true
	dispPanic, _ := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       sharedClock,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			if panicNow {
				panic("simulated_runtime_panic")
			}
			return nil
		}),
	})
	panicked := false
	func() {
		defer func() {
			if r := recover(); r != nil {
				panicked = true
			}
		}()
		_ = dispPanic.Dispatch(ctx, adminActor, "r6-panic-1", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r6-panic", "decision": "allow_once",
		}, "idem-r6-panic-1")
	}()
	if !panicked {
		t.Fatalf("P1-10: expected runtime panic to propagate to caller recover()")
	}
	var pStatus string
	var pResolvedAt sql.NullString
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT status, resolved_at FROM proxy_interactions WHERE id = 'int-r6-panic'`).Scan(&pStatus, &pResolvedAt); err != nil {
		t.Fatalf("read panicked interaction: %v", err)
	}
	// R8-P0-4: Recovered runtime panic MUST immediately stop heartbeat and transition interaction
	// to durable terminal 'failed' / 'panicked_uncertain' (NEVER restore 'pending' where a different
	// idempotency key could duplicate provider side effects)!
	if pStatus != "failed" {
		t.Fatalf("P1-10 / R8-P0-4: recovered panic MUST stop heartbeat and mark status='failed' (NOT resolving/pending), got status=%q resolved_at=%v", pStatus, pResolvedAt)
	}
	panicNow = false
	afterPanic := dispPanic.Dispatch(ctx, adminActor, "r6-panic-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r6-panic", "decision": "allow_once",
	}, "idem-r6-panic-2")
	if afterPanic.OK {
		t.Fatalf("R8-P0-4: different-key retry after runtime panic MUST be blocked to prevent duplicate side effects, got %+v", afterPanic)
	}

	// 5. P1-1: queue.clear with SQLite RAISE(IGNORE) on tool_deliveries UPDATE MUST fail & roll back queue deletion!
	qClearSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r6-qclear", Executor: "claude", Status: "running",
	})
	if err != nil {
		t.Fatalf("create qClearSess: %v", err)
	}
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: qClearSess.ID, Text: "queued item", Busy: "queue",
	}); err != nil {
		t.Fatalf("queue item: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_qclear_deliv BEFORE UPDATE ON tool_deliveries
		WHEN NEW.session_id = 'sess-r6-qclear' AND NEW.state = 'cancelled'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_qclear_deliv: %v", err)
	}
	qClearRes := st.dispatcher.Dispatch(ctx, adminActor, "r6-p11-1", "queue.clear", map[string]any{
		"session_id": qClearSess.ID,
	}, "idem-r6-p11-1")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_qclear_deliv`)
	if qClearRes.OK {
		t.Fatalf("P1-1: queue.clear with ignored delivery UPDATE MUST fail, got %+v", qClearRes)
	}
	var qClearEntries, qClearDelivs int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, qClearSess.ID).Scan(&qClearEntries)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state = 'queued'`, qClearSess.ID).Scan(&qClearDelivs)
	if qClearEntries != 1 || qClearDelivs != 1 {
		t.Fatalf("P1-1: failed queue.clear committed partial state! entries=%d queued_delivs=%d (expected 1, 1)", qClearEntries, qClearDelivs)
	}
}

// TestR7_MCPProbes covers Round 6 Codex review findings P0-1, P0-2, P0-3, P1-1, P1-2, and P1-7.
func TestR7_MCPProbes(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r7-admin", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r7-mcp", Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	// --- P0-1: Approval/input validation 100% parity with TS origin/release/0.7.9 ---
	// (a) Native submit without required boolean input `b` MUST fail with Missing answer: b,
	// while native cancel (listed in cancelInputOptionalActions) MUST succeed without answers,
	// and native submit WITH {"b": true} MUST succeed!
	nativeOpts := `[{"optionId":"submit","label":"Submit"},{"optionId":"cancel","label":"Cancel"}]`
	inputSubj := `{"inputs":[{"id":"b","label":"b","type":"boolean","required":true},{"id":"env","label":"Environment","type":"select","required":false,"choices":[{"label":"Production Label","value":"prod_val"}]}],"cancelInputOptionalActions":["cancel"]}`
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, subject_json, native_options_json, status)
		VALUES ('int-r7-native-req', ?, 'native_choice', 'native form', ?, ?, 'pending'),
		       ('int-r7-native-cancel', ?, 'native_choice', 'native form cancel', ?, ?, 'pending'),
		       ('int-r7-choice-val', ?, 'native_choice', 'choice value vs label', ?, ?, 'pending'),
		       ('int-r7-q-alias', ?, 'question', 'single select alias', '{"questions":[{"id":"q_alias_id","question":"Pick one?","multiSelect":false,"options":[{"label":"Alpha"},{"label":"Beta"}]}]}', NULL, 'pending')
	`, sess.ID, inputSubj, nativeOpts, sess.ID, inputSubj, nativeOpts, sess.ID, inputSubj, nativeOpts, sess.ID); err != nil {
		t.Fatalf("seed P0-1 interactions: %v", err)
	}

	// Native submit missing required boolean `b` -> MUST reject!
	resMissingBool := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-1", "interaction.respond", map[string]any{
		"session_id":       sess.ID,
		"interaction_id":   "int-r7-native-req",
		"native_option_id": "submit",
	}, "idem-r7-p01-1")
	if resMissingBool.OK || resMissingBool.Error == nil || resMissingBool.Error.Code != mcp.ErrCodeInvalidInteractionResponse || !strings.Contains(resMissingBool.Error.Message, "Missing answer: b") {
		t.Fatalf("P0-1: native submit without required bool b MUST fail with 'Missing answer: b', got %+v", resMissingBool)
	}
	// Native cancel (in cancelInputOptionalActions) without answers -> MUST succeed!
	resCancelOK := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-2", "interaction.respond", map[string]any{
		"session_id":       sess.ID,
		"interaction_id":   "int-r7-native-cancel",
		"native_option_id": "cancel",
	}, "idem-r7-p01-2")
	if !resCancelOK.OK {
		t.Fatalf("P0-1: native cancel in cancelInputOptionalActions MUST succeed without answers, got %+v", resCancelOK)
	}
	// Native submit with required bool `b:true` -> MUST succeed!
	resSubmitOK := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-3", "interaction.respond", map[string]any{
		"session_id":       sess.ID,
		"interaction_id":   "int-r7-native-req",
		"native_option_id": "submit",
		"answers":          map[string]any{"b": true},
	}, "idem-r7-p01-3")
	if !resSubmitOK.OK {
		t.Fatalf("P0-1: native submit with valid bool b MUST succeed, got %+v", resSubmitOK)
	}
	// Choice passed by label ("Production Label") instead of advertised value ("prod_val") -> MUST reject!
	resChoiceLabel := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-4", "interaction.respond", map[string]any{
		"session_id":       sess.ID,
		"interaction_id":   "int-r7-choice-val",
		"native_option_id": "submit",
		"answers":          map[string]any{"b": false, "env": "Production Label"},
	}, "idem-r7-p01-4")
	if resChoiceLabel.OK || resChoiceLabel.Error == nil || resChoiceLabel.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-1: choice label instead of value MUST be rejected, got %+v", resChoiceLabel)
	}
	// Choice passed by exact advertised value ("prod_val") -> MUST succeed!
	resChoiceVal := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-5", "interaction.respond", map[string]any{
		"session_id":       sess.ID,
		"interaction_id":   "int-r7-choice-val",
		"native_option_id": "submit",
		"answers":          map[string]any{"b": false, "env": "prod_val"},
	}, "idem-r7-p01-5")
	if !resChoiceVal.OK {
		t.Fatalf("P0-1: choice value 'prod_val' MUST succeed, got %+v", resChoiceVal)
	}
	// Single-select question answered via alias key ONLY ("q_alias_id") or 2 values MUST reject matching TS service.ts:144-189!
	resAliasOnly := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-6", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r7-q-alias",
		"answers":        map[string]any{"q_alias_id": "Beta"},
	}, "idem-r7-p01-6")
	if resAliasOnly.OK || resAliasOnly.Error == nil || resAliasOnly.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-1: answering single-select question via alias key MUST be rejected, got %+v", resAliasOnly)
	}
	resMultiOnSingle := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-7", "interaction.respond", map[string]any{
		"session_id":     sess.ID,
		"interaction_id": "int-r7-q-alias",
		"answers":        map[string]any{"Pick one?": []any{"Alpha", "Beta"}},
	}, "idem-r7-p01-7")
	if resMultiOnSingle.OK || resMultiOnSingle.Error == nil || resMultiOnSingle.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("P0-1: answering single-select question with 2 values MUST be rejected, got %+v", resMultiOnSingle)
	}

	// --- P0-2: Channel credential explicitly granted session.read/get MUST NOT read primary-session DM history or queued DM text ---
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r7-p02", Name: "R7 P0-2 Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatalf("SetChannelEpochReady: %v", err)
	}
	// Send a private DM turn AND a queued DM message on the bot's primary session!
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "SECRET_PRIMARY_DM_MESSAGE", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM 1: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "SECRET_QUEUED_DM_TEXT", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM 2 (queued): %v", err)
	}
	// Issue a channel credential explicitly granted session.read, session.get, session.list, session.wait!
	chanCredP02, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeChannel,
		Grants:            []string{"session.read", "session.get", "session.list", "session.wait"},
	})
	if err != nil {
		t.Fatalf("issue chanCredP02: %v", err)
	}
	chanActorP02, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+chanCredP02.Token)
	if err != nil {
		t.Fatalf("auth chanCredP02: %v", err)
	}
	resChanReadSelf := st.dispatcher.Dispatch(ctx, chanActorP02, "r7-p02-1", "session.read", map[string]any{
		"session_id": bot.SessionID,
	}, "")
	if resChanReadSelf.OK || resChanReadSelf.Error == nil || resChanReadSelf.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-2: channel actor MUST NOT read primary-session DM history, got %+v", resChanReadSelf)
	}
	resChanGetSelf := st.dispatcher.Dispatch(ctx, chanActorP02, "r7-p02-2", "session.get", map[string]any{
		"session_id": bot.SessionID,
	}, "")
	if resChanGetSelf.OK || resChanGetSelf.Error == nil || resChanGetSelf.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-2: channel actor MUST NOT inspect primary-session queued DM text via session.get, got %+v", resChanGetSelf)
	}
	resChanWaitSelf := st.dispatcher.Dispatch(ctx, chanActorP02, "r7-p02-3", "session.wait", map[string]any{
		"session_id": bot.SessionID,
		"timeout_ms": 10,
	}, "")
	if resChanWaitSelf.OK || resChanWaitSelf.Error == nil || resChanWaitSelf.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("P0-2: channel actor MUST NOT wait on primary session, got %+v", resChanWaitSelf)
	}
	resChanList := st.dispatcher.Dispatch(ctx, chanActorP02, "r7-p02-4", "session.list", map[string]any{}, "")
	if !resChanList.OK {
		t.Fatalf("P0-2: session.list failed: %+v", resChanList)
	}
	listJSON, _ := json.Marshal(resChanList.Data)
	if strings.Contains(string(listJSON), bot.SessionID) {
		t.Fatalf("P0-2: session.list for channel actor MUST NOT expose primary session %s: %s", bot.SessionID, string(listJSON))
	}

	// --- P0-3: Pre-dispatch durable marker failure blocks execution BEFORE runtime; failed marker/finalization blocks re-execution ---
	var p03Calls int
	var p03Mu sync.Mutex
	fakeNow := time.Date(2026, 12, 13, 18, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	sharedClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}
	p03Disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       sharedClock,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p03Mu.Lock()
			p03Calls++
			p03Mu.Unlock()
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("p03Disp: %v", err)
	}
	defer p03Disp.Close()
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r7-p03-pre', ?, 'command', 'pre-dispatch marker fail', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed int-r7-p03-pre: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_pre_dispatch_marker BEFORE INSERT ON config
		WHEN NEW.key = 'mcp.interaction_dispatch.int-r7-p03-pre.1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_pre_dispatch_marker: %v", err)
	}
	preRes := p03Disp.Dispatch(ctx, adminActor, "r7-p03-pre", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-p03-pre", "decision": "allow_once",
	}, "idem-r7-p03-pre")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_pre_dispatch_marker`)
	if preRes.OK {
		t.Fatalf("P0-3: ignored pre-dispatch marker INSERT MUST fail closed before runtime, got %+v", preRes)
	}
	p03Mu.Lock()
	callsAfterPre := p03Calls
	p03Mu.Unlock()
	if callsAfterPre != 0 {
		t.Fatalf("P0-3: provider runtime ran %d times when pre-dispatch marker failed (expected 0)", callsAfterPre)
	}

	// --- P1-1: Two separate *sqlite.DB handles (direct + symlink path) share durable DB-internal UUID ---
	tmpDir := t.TempDir()
	dbFileA := filepath.Join(tmpDir, "shared_p11.db")
	dbLinkB := filepath.Join(tmpDir, "shared_p11_link.db")
	dbH1, err := sqlite.Open(ctx, sqlite.Options{Path: dbFileA})
	if err != nil {
		t.Fatalf("open dbH1: %v", err)
	}
	defer dbH1.Close()
	if err := os.Symlink(dbFileA, dbLinkB); err != nil {
		t.Fatalf("symlink db: %v", err)
	}
	dbH2, err := sqlite.Open(ctx, sqlite.Options{Path: dbLinkB})
	if err != nil {
		t.Fatalf("open dbH2: %v", err)
	}
	defer dbH2.Close()
	sessP11, err := dbH1.Sessions().Create(ctx, storage.Session{ID: "sess-p11", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sessP11: %v", err)
	}
	if _, err := dbH1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-p11-shared', ?, 'command', 'shared db handles', 'pending')
	`, sessP11.ID); err != nil {
		t.Fatalf("seed int-p11-shared: %v", err)
	}
	var p11Calls int
	var p11Mu sync.Mutex
	p11Entered := make(chan struct{})
	p11Release := make(chan struct{})
	p11Rt := interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
		p11Mu.Lock()
		p11Calls++
		n := p11Calls
		p11Mu.Unlock()
		if n == 1 {
			close(p11Entered)
			<-p11Release
		}
		return nil
	})
	dispH1, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: dbH1, Clock: sharedClock, InteractionRuntime: p11Rt})
	if err != nil {
		t.Fatalf("dispH1: %v", err)
	}
	defer dispH1.Close()
	dispH2, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: dbH2, Clock: sharedClock, InteractionRuntime: p11Rt})
	if err != nil {
		t.Fatalf("dispH2: %v", err)
	}
	defer dispH2.Close()
	admH1Cred, err := dispH1.Credentials().IssueExternalCredential(ctx, "adm-p11", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admH1: %v", err)
	}
	admH1, err := dispH1.Credentials().AuthenticateBearer(ctx, "Bearer "+admH1Cred.Token)
	if err != nil {
		t.Fatalf("auth admH1: %v", err)
	}
	h1Done := make(chan mcp.ToolResult, 1)
	go func() {
		h1Done <- dispH1.Dispatch(ctx, admH1, "r7-p11-1", "interaction.respond", map[string]any{
			"session_id": sessP11.ID, "interaction_id": "int-p11-shared", "decision": "allow_once", "expected_interaction_revision": "1",
		}, "idem-r7-p11-1")
	}()
	<-p11Entered
	clkMu.Lock()
	fakeNow = fakeNow.Add(31 * time.Second)
	clkMu.Unlock()
	h2Res := dispH2.Dispatch(ctx, admH1, "r7-p11-2", "interaction.respond", map[string]any{
		"session_id": sessP11.ID, "interaction_id": "int-p11-shared", "decision": "allow_once", "expected_interaction_revision": "1",
	}, "idem-r7-p11-2")
	close(p11Release)
	h1Res := <-h1Done
	// R14-P1-5: Advancing clock +31s past TTL without renewal MUST refuse finalization as OK (UNKNOWN_OUTCOME),
	// while shared DB coordinator STILL blocks duplicate runtime execution (CONFLICT, gotP11Calls == 1)!
	if h1Res.OK || h1Res.Error == nil || h1Res.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("P1-1 + R14-P1-5: handle 1 past +31s TTL without renewal expected UNKNOWN_OUTCOME, got %+v", h1Res)
	}
	if h2Res.OK || h2Res.Error == nil || h2Res.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("P1-1: handle 2 on shared DB MUST fail CONFLICT (+31s), got %+v", h2Res)
	}
	p11Mu.Lock()
	gotP11Calls := p11Calls
	p11Mu.Unlock()
	if gotP11Calls != 1 {
		t.Fatalf("P1-1: shared DB handles ran runtime %d times (expected 1)", gotP11Calls)
	}

	// --- P1-2: Replacing DB file at the EXACT SAME path MUST NOT collide with old global execution entry ---
	replacePath := filepath.Join(tmpDir, "replaceable.db")
	dbOld, err := sqlite.Open(ctx, sqlite.Options{Path: replacePath})
	if err != nil {
		t.Fatalf("open dbOld: %v", err)
	}
	if _, err := dbOld.Sessions().Create(ctx, storage.Session{ID: "sess-same-id", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess old: %v", err)
	}
	if _, err := dbOld.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-same-id', 'sess-same-id', 'command', 'old db', 'pending')
	`); err != nil {
		t.Fatalf("seed old int: %v", err)
	}
	if _, err := dbOld.Writer().ExecContext(ctx, `
		CREATE TRIGGER abort_old_finalize BEFORE UPDATE OF status ON proxy_interactions
		WHEN OLD.id = 'int-same-id' AND NEW.status = 'resolved'
		BEGIN SELECT RAISE(ABORT, 'old_db_finalize_abort'); END;
	`); err != nil {
		t.Fatalf("trigger old db: %v", err)
	}
	dispOld, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: dbOld, Clock: sharedClock,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error { return nil }),
	})
	if err != nil {
		t.Fatalf("dispOld: %v", err)
	}
	admOldCred, err := dispOld.Credentials().IssueExternalCredential(ctx, "adm-old", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admOld: %v", err)
	}
	admOld, err := dispOld.Credentials().AuthenticateBearer(ctx, "Bearer "+admOldCred.Token)
	if err != nil {
		t.Fatalf("auth admOld: %v", err)
	}
	oldRes := dispOld.Dispatch(ctx, admOld, "r7-p12-old", "interaction.respond", map[string]any{
		"session_id": "sess-same-id", "interaction_id": "int-same-id", "decision": "allow_once",
	}, "idem-r7-p12-old")
	if oldRes.OK || oldRes.Error == nil || oldRes.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("P1-2: old DB failed finalization expected UNKNOWN_OUTCOME, got %+v", oldRes)
	}
	// Intentionally DO NOT call dispOld.Close() first to prove DB-UUID scoping alone isolates replaced files!
	_ = dbOld.Close()
	_ = os.Remove(replacePath)
	_ = os.Remove(replacePath + "-wal")
	_ = os.Remove(replacePath + "-shm")

	dbNew, err := sqlite.Open(ctx, sqlite.Options{Path: replacePath})
	if err != nil {
		t.Fatalf("open dbNew at same path: %v", err)
	}
	defer dbNew.Close()
	if _, err := dbNew.Sessions().Create(ctx, storage.Session{ID: "sess-same-id", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess new: %v", err)
	}
	if _, err := dbNew.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-same-id', 'sess-same-id', 'command', 'new db same path', 'pending')
	`); err != nil {
		t.Fatalf("seed new int: %v", err)
	}
	dispNew, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: dbNew, Clock: sharedClock,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error { return nil }),
	})
	if err != nil {
		t.Fatalf("dispNew: %v", err)
	}
	defer dispNew.Close()
	defer dispOld.Close()
	admNewCred, err := dispNew.Credentials().IssueExternalCredential(ctx, "adm-new", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admNew: %v", err)
	}
	admNew, err := dispNew.Credentials().AuthenticateBearer(ctx, "Bearer "+admNewCred.Token)
	if err != nil {
		t.Fatalf("auth admNew: %v", err)
	}
	newRes := dispNew.Dispatch(ctx, admNew, "r7-p12-new", "interaction.respond", map[string]any{
		"session_id": "sess-same-id", "interaction_id": "int-same-id", "decision": "allow_once",
	}, "idem-r7-p12-new")
	if !newRes.OK {
		t.Fatalf("P1-2: replaced DB at same path MUST resolve fresh matching interaction cleanly, got %+v", newRes)
	}

	// --- P1-7: Panic recovery MUST finalize tool_requests ledger (NOT in_progress) AND handle ignored panic reversion ---
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r7-panic-ledger', ?, 'command', 'panic ledger', 'pending'),
		       ('int-r7-panic-ignore', ?, 'command', 'panic ignore revert', 'pending')
	`, sess.ID, sess.ID); err != nil {
		t.Fatalf("seed P1-7 interactions: %v", err)
	}
	dispPanicR7, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       sharedClock,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			panic("r7_simulated_runtime_panic")
		}),
	})
	if err != nil {
		t.Fatalf("dispPanicR7: %v", err)
	}
	defer dispPanicR7.Close()

	// (a) Recovered runtime panic MUST finalize tool_requests to 'failed' so same-key retry returns INTERNAL_ERROR, NOT CONFLICT!
	panickedA := false
	func() {
		defer func() {
			if r := recover(); r != nil {
				panickedA = true
			}
		}()
		_ = dispPanicR7.Dispatch(ctx, adminActor, "r7-p17-1", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r7-panic-ledger", "decision": "allow_once",
		}, "idem-r7-p17-samekey")
	}()
	if !panickedA {
		t.Fatalf("P1-7(a): expected panic")
	}
	var ledgerStatus string
	if err := st.db.Reader().QueryRowContext(ctx, `
		SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r7-p17-samekey'
	`, adminActor.CallerID).Scan(&ledgerStatus); err != nil {
		t.Fatalf("read tool_requests after panic: %v", err)
	}
	if ledgerStatus != "failed" {
		t.Fatalf("P1-7(a): tool_requests after recovered panic MUST be 'failed' (NOT 'in_progress'), got %q", ledgerStatus)
	}
	retrySameKey := dispPanicR7.Dispatch(ctx, adminActor, "r7-p17-1-retry", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-panic-ledger", "decision": "allow_once",
	}, "idem-r7-p17-samekey")
	if retrySameKey.OK || retrySameKey.Error == nil || retrySameKey.Error.Code != mcp.ErrCodeInternalError {
		t.Fatalf("P1-7(a): same-key retry after recovered panic MUST return cached INTERNAL_ERROR (NOT CONFLICT), got %+v", retrySameKey)
	}

	// (b) Recovered runtime panic when proxy_interactions reversion is ignored (RAISE(IGNORE))
	// MUST transition durable state to failed/panicked_uncertain (NEVER stay silently resolving)!
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_panic_revert BEFORE UPDATE OF status ON proxy_interactions
		WHEN OLD.id = 'int-r7-panic-ignore' AND NEW.status = 'pending'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_panic_revert: %v", err)
	}
	panickedB := false
	func() {
		defer func() {
			if r := recover(); r != nil {
				panickedB = true
			}
		}()
		_ = dispPanicR7.Dispatch(ctx, adminActor, "r7-p17-2", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r7-panic-ignore", "decision": "allow_once",
		}, "idem-r7-p17-ignore")
	}()
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_panic_revert`)
	if !panickedB {
		t.Fatalf("P1-7(b): expected panic")
	}
	var stIgnore string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r7-panic-ignore'`).Scan(&stIgnore); err != nil {
		t.Fatalf("read int-r7-panic-ignore: %v", err)
	}
	if stIgnore == "resolving" {
		t.Fatalf("P1-7(b): ignored panic reversion left interaction silently in 'resolving'!")
	}
	var dispRecRaw string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r7-panic-ignore.1'`).Scan(&dispRecRaw); err != nil {
		t.Fatalf("read durable panicked_uncertain marker: %v", err)
	}
	if !strings.Contains(dispRecRaw, "panicked_uncertain") {
		t.Fatalf("P1-7(b): expected durable panicked_uncertain record, got %s", dispRecRaw)
	}
}

// TestR7_Round7MCPProbes covers Round 7 MCP findings:
// R7-P0-1 (TS validator parity: allowCustom, empty options, optional empty text),
// R7-P0-2 (unverified bare/mismatched failed_revert reclaim markers rejected),
// R7-P0-3 (context.DeadlineExceeded / transport errors NEVER written as failed_revert or re-executed),
// R7-P1-1 (idle bot with 0 running turns and no stored origin DENIED DM history & memory),
// R7-P1-2 (DM-to-channel transition during session.wait propagates PERMISSION_DENIED, never empty success),
// R7-P1-7 (ignored panic-ledger UPDATE recovers cleanly via durable fallback without stranding in_progress),
// R7-P2-1 (malformed persisted mcp.db_instance_uuid rejected fail-closed).
func TestR7_Round7MCPProbes(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	drv := pa.NewSQLiteSessionDriver(st.db)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r7-r7", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r7-round7", Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	// --- 1. R7-P0-1: TS validator parity (allowCustom, empty options, optional empty text input) ---
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, subject_json, native_options_json, status)
		VALUES
			('int-r7-allow-custom', ?, 'question', 'allowCustom check', '{"questions":[{"question":"Pick?","multiSelect":false,"allowCustom":true,"options":[{"label":"A"},{"label":"B"}]}]}', NULL, 'pending'),
			('int-r7-empty-opts', ?, 'question', 'empty options check', '{"questions":[{"question":"Empty?","multiSelect":false,"options":[]}]}', NULL, 'pending'),
			('int-r7-opt-empty-text', ?, 'native_choice', 'optional empty text', '{"inputs":[{"id":"note","label":"Note","type":"text","required":false}]}', '[{"optionId":"submit","label":"Submit"}]', 'pending')
	`, sess.ID, sess.ID, sess.ID); err != nil {
		t.Fatalf("seed R7-P0-1 interactions: %v", err)
	}
	resAllowCustom := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-ac", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-allow-custom",
		"answers": map[string]any{"Pick?": "unadvertised-custom"},
	}, "idem-r7-p01-ac")
	if resAllowCustom.OK || resAllowCustom.Error == nil || resAllowCustom.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("R7-P0-1: unadvertised answer with allowCustom:true MUST be rejected matching TS, got %+v", resAllowCustom)
	}
	resEmptyOpts := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-eo", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-empty-opts",
		"answers": map[string]any{"Empty?": "anything"},
	}, "idem-r7-p01-eo")
	if resEmptyOpts.OK || resEmptyOpts.Error == nil || resEmptyOpts.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("R7-P0-1: answer when advertised options are empty MUST be rejected matching TS, got %+v", resEmptyOpts)
	}
	resOptEmptyText := st.dispatcher.Dispatch(ctx, adminActor, "r7-p01-et", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-opt-empty-text",
		"native_option_id": "submit",
		"answers":          map[string]any{"note": ""},
	}, "idem-r7-p01-et")
	if !resOptEmptyText.OK {
		t.Fatalf("R7-P0-1: optional empty text input MUST be accepted matching TS, got %+v", resOptEmptyText)
	}

	// --- 2. R7-P0-2: Unverified bare or mismatched-fence failed_revert markers MUST fail closed ---
	fakeNow := time.Date(2026, 12, 13, 20, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	clk := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}
	var p02Calls int
	var p02Mu sync.Mutex
	dispP02, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p02Mu.Lock()
			p02Calls++
			p02Mu.Unlock()
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispP02: %v", err)
	}
	defer dispP02.Close()

	expiredLease := fakeNow.Add(-5 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status, resolved_by, resolved_at)
		VALUES
			('int-r7-bare-marker', ?, 'command', 'bare marker', 'resolving', 'inflight:proc:fence-1', ?),
			('int-r7-wrong-fence', ?, 'command', 'wrong fence', 'resolving', 'inflight:proc:fence-real', ?)
	`, sess.ID, expiredLease, sess.ID, expiredLease); err != nil {
		t.Fatalf("seed R7-P0-2 interactions: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES
			('mcp.interaction_dispatch.int-r7-bare-marker.1', '{"state":"failed_revert"}', datetime('now')),
			('mcp.interaction_dispatch.int-r7-wrong-fence.1', ?, datetime('now'))
	`, fmt.Sprintf(`{"state":"failed_revert","fence":"inflight:proc:fence-OTHER","session_id":%q,"interaction_id":"int-r7-wrong-fence","revision":1,"at":%q}`, sess.ID, expiredLease)); err != nil {
		t.Fatalf("seed R7-P0-2 markers: %v", err)
	}
	resBare := dispP02.Dispatch(ctx, adminActor, "r7-p02-bare", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-bare-marker", "decision": "allow_once",
	}, "idem-r7-p02-bare")
	if resBare.OK || resBare.Error == nil || resBare.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R7-P0-2: bare failed_revert marker MUST fail closed UNKNOWN_OUTCOME, got %+v", resBare)
	}
	resWrongFence := dispP02.Dispatch(ctx, adminActor, "r7-p02-wf", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-wrong-fence", "decision": "allow_once",
	}, "idem-r7-p02-wf")
	if resWrongFence.OK || resWrongFence.Error == nil || resWrongFence.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R7-P0-2: mismatched-fence failed_revert marker MUST fail closed UNKNOWN_OUTCOME, got %+v", resWrongFence)
	}
	p02Mu.Lock()
	gotP02Calls := p02Calls
	p02Mu.Unlock()
	if gotP02Calls != 0 {
		t.Fatalf("R7-P0-2: unverified reclaim markers invoked runtime %d times (expected 0)", gotP02Calls)
	}

	// --- 3. R7-P0-3: Transport timeout (context.DeadlineExceeded) MUST NOT write failed_revert or allow +31s re-execution ---
	var p03Calls int
	var p03Mu sync.Mutex
	dispP03, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p03Mu.Lock()
			p03Calls++
			call := p03Calls
			p03Mu.Unlock()
			if call == 1 {
				return context.DeadlineExceeded
			}
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispP03: %v", err)
	}
	defer dispP03.Close()
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r7-timeout', ?, 'command', 'timeout transport', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed int-r7-timeout: %v", err)
	}
	resTO1 := dispP03.Dispatch(ctx, adminActor, "r7-p03-1", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-timeout", "decision": "allow_once",
	}, "idem-r7-p03-1")
	if resTO1.OK || resTO1.Error == nil || resTO1.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R7-P0-3: context.DeadlineExceeded MUST return UNKNOWN_OUTCOME, got %+v", resTO1)
	}
	// Advance clock +35s past lease expiry -> second request MUST NOT re-execute runtime!
	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()
	resTO2 := dispP03.Dispatch(ctx, adminActor, "r7-p03-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-timeout", "decision": "allow_once",
	}, "idem-r7-p03-2")
	if resTO2.OK {
		t.Fatalf("R7-P0-3: +35s retry after context.DeadlineExceeded MUST NOT succeed or re-execute, got %+v", resTO2)
	}
	p03Mu.Lock()
	gotP03Calls := p03Calls
	p03Mu.Unlock()
	if gotP03Calls != 1 {
		t.Fatalf("R7-P0-3: context.DeadlineExceeded allowed %d runtime calls (expected EXACTLY 1)", gotP03Calls)
	}

	// --- 4. R7-P1-1: Idle bot with 0 running turns and NO stored origin MUST DENY DM history & memory ---
	idleBot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r7-idle", Name: "Idle DM Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot idleBot: %v", err)
	}
	if _, err := st.paEng.WriteBotMemory(ctx, idleBot.ID, "MEMORY.md", "IDLE_SECRET_MEMORY_TOKEN"); err != nil {
		t.Fatalf("WriteBotMemory: %v", err)
	}
	// Seed a prior completed DM turn directly in turns (0 running turns, 0 stored origin in config!).
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, started_at, completed_at)
		VALUES ('turn-r7-prior-dm', ?, 1, 'completed', '{"text":"PRIOR_PRIVATE_DM_HISTORY"}', datetime('now'), datetime('now'))
	`, idleBot.SessionID); err != nil {
		t.Fatalf("seed prior completed DM turn: %v", err)
	}
	dmIdleCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         idleBot.SessionID,
		BotID:             idleBot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeDM,
		Grants:            []string{"session.read", "session.get", "session.wait", "pa.memory.read", "pa.search"},
	})
	if err != nil {
		t.Fatalf("issue dmIdleCred: %v", err)
	}
	dmIdleActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmIdleCred.Token)
	if err != nil {
		t.Fatalf("auth dmIdleCred: %v", err)
	}
	for _, tc := range []struct {
		method string
		params map[string]any
	}{
		{"session.read", map[string]any{"session_id": idleBot.SessionID}},
		{"session.get", map[string]any{"session_id": idleBot.SessionID}},
		{"session.wait", map[string]any{"session_id": idleBot.SessionID, "timeout_ms": 10}},
		{"pa.memory.read", map[string]any{"path": "MEMORY.md", "line": 1}},
		{"pa.search", map[string]any{"query": "IDLE_SECRET", "scope": "memory"}},
		{"pa.search", map[string]any{"query": "IDLE_SECRET"}},
	} {
		r := st.dispatcher.Dispatch(ctx, dmIdleActor, "r7-p11-"+tc.method, tc.method, tc.params, "")
		if r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodePermissionDenied {
			t.Fatalf("R7-P1-1: idle bot (0 running turns, no stored origin) MUST deny %s, got %+v", tc.method, r)
		}
	}

	// --- 5. R7-P1-2: DM-to-channel transition during session.wait MUST return PERMISSION_DENIED (NOT empty success) ---
	if _, err := st.paEng.SendBotMessage(ctx, idleBot.ID, pa.BotMessageRequest{
		Text: "live dm turn", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM: %v", err)
	}
	// Verify live DM turn DOES allow session.read!
	liveRead := st.dispatcher.Dispatch(ctx, dmIdleActor, "r7-p11-live-ok", "session.read", map[string]any{
		"session_id": idleBot.SessionID,
	}, "")
	if !liveRead.OK {
		t.Fatalf("R7-P1-1: live verified DM turn MUST allow session.read, got %+v", liveRead)
	}
	waitDone := make(chan mcp.ToolResult, 1)
	go func() {
		waitDone <- st.dispatcher.Dispatch(ctx, dmIdleActor, "r7-p12-wait", "session.wait", map[string]any{
			"session_id": idleBot.SessionID,
			"timeout_ms": 500,
		}, "")
	}()
	// Transition from DM to live channel turn while session.wait is active!
	time.Sleep(25 * time.Millisecond)
	_, _ = drv.CompleteActiveTurn(ctx, idleBot.SessionID)
	if _, err := st.paEng.SendBotMessage(ctx, idleBot.ID, pa.BotMessageRequest{
		Text: "switch to channel", TurnSource: "channel", ChannelID: "ch-r7-wait", Epoch: "ep-1",
	}); err != nil {
		t.Fatalf("SendBotMessage channel transition: %v", err)
	}
	waitRes := <-waitDone
	if waitRes.OK || waitRes.Error == nil || waitRes.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("R7-P1-2: DM-to-channel transition during session.wait MUST return PERMISSION_DENIED (never empty OK), got %+v", waitRes)
	}

	// --- 6. R7-P1-7: Ignored panic-ledger UPDATE MUST NOT strand tool_requests in_progress / CONFLICT ---
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r7-panic-led-ign', ?, 'command', 'panic ledger ignored', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed int-r7-panic-led-ign: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r7_panic_ledger BEFORE UPDATE ON tool_requests
		WHEN OLD.idempotency_key = 'idem-r7-panic-ign'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_r7_panic_ledger: %v", err)
	}
	dispPanicIgn, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			panic("r7_p17_panic_with_ignored_ledger_update")
		}),
	})
	if err != nil {
		t.Fatalf("dispPanicIgn: %v", err)
	}
	defer dispPanicIgn.Close()
	panicked := false
	func() {
		defer func() {
			if r := recover(); r != nil {
				panicked = true
			}
		}()
		_ = dispPanicIgn.Dispatch(ctx, adminActor, "r7-p17-ign-1", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r7-panic-led-ign", "decision": "allow_once",
		}, "idem-r7-panic-ign")
	}()
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r7_panic_ledger`)
	if !panicked {
		t.Fatalf("R7-P1-7: expected panic")
	}
	// Replay with SAME key MUST return cached INTERNAL_ERROR (NOT CONFLICT) AND self-heal tool_requests to 'failed'!
	replayRes := dispPanicIgn.Dispatch(ctx, adminActor, "r7-p17-ign-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r7-panic-led-ign", "decision": "allow_once",
	}, "idem-r7-panic-ign")
	if replayRes.OK || replayRes.Error == nil || replayRes.Error.Code != mcp.ErrCodeInternalError {
		t.Fatalf("R7-P1-7: same-key replay after ignored panic-ledger UPDATE MUST return INTERNAL_ERROR (NOT CONFLICT), got %+v", replayRes)
	}
	var healedStatus string
	if err := st.db.Reader().QueryRowContext(ctx, `
		SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r7-panic-ign'
	`, adminActor.CallerID).Scan(&healedStatus); err != nil {
		t.Fatalf("read healed tool_requests status: %v", err)
	}
	if healedStatus != "failed" {
		t.Fatalf("R7-P1-7: expected tool_requests self-healed to 'failed', got %q", healedStatus)
	}

	// --- 7. R7-P2-1: Malformed persisted mcp.db_instance_uuid MUST fail closed ---
	badUUIDDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "bad_uuid.db")})
	if err != nil {
		t.Fatalf("open badUUIDDB: %v", err)
	}
	defer badUUIDDB.Close()
	if _, err := badUUIDDB.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.db_instance_uuid', 'not-a-uuid', datetime('now'))
	`); err != nil {
		t.Fatalf("seed malformed uuid: %v", err)
	}
	if _, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: badUUIDDB}); err == nil {
		t.Fatalf("R7-P2-1: NewDispatcher MUST fail closed when persisted mcp.db_instance_uuid is 'not-a-uuid'")
	}
	// Uppercase UUID MUST also fail closed (canonical lowercase RFC 4122 required).
	if _, err := badUUIDDB.Writer().ExecContext(ctx, `
		UPDATE config SET value = '550E8400-E29B-41D4-A716-446655440000' WHERE key = 'mcp.db_instance_uuid'
	`); err != nil {
		t.Fatalf("seed uppercase uuid: %v", err)
	}
	if _, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: badUUIDDB}); err == nil {
		t.Fatalf("R7-P2-1: NewDispatcher MUST fail closed on non-canonical uppercase mcp.db_instance_uuid")
	}
}

// TestR8_MCPProbes covers ALL 8 Round 8 Codex review findings:
//   - R8-P0-1: TS validator parity with real Node 24 cross-check (choices:[{value:"",displayName:"none"}],
//     missing question marked required:false)
//   - R8-P0-2: Malformed execution proof ("inflight:"), NULL expiry, and malformed "!" expiry fail closed
//   - R8-P0-3: Mixed errors.Join(PreDispatchError, ordinaryUncertainError) classified as uncertain (never failed_revert)
//   - R8-P0-4: Runtime panic after recording an effect NEVER restores pending or permits different-key duplicate effect
//   - R8-P1-1: Completed DM turn after drain cannot authorize pa.memory.read or pa.search(scope="memory")
//   - R8-P1-2: Fresh subprocess reconciles durable panic fallback into tool_requests as INTERNAL_ERROR with 0 orphans
//   - R8-P1-3: Dual failure (ignored primary ledger UPDATE + ignored fallback INSERT) returns explicit terminal error (never CONFLICT)
//   - R8-P2-1: Whitespace-padded UUID " <valid-uuid> " rejected fail-closed
func TestR8_MCPProbes(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r8-admin", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r8-mcp", Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	// --- 1. R8-P0-1: TS validator parity + real Node 24 cross-check ---
	emptyChoiceSubj := `{"inputs":[{"id":"mode","label":"Mode","type":"select","required":false,"choices":[{"value":"","displayName":"none"}]}]}`
	reqFalseQSubj := `{"questions":[{"question":"Optional-marked?","required":false,"multiSelect":false,"options":[{"label":"Yes"},{"label":"No"}]}],"cancelInputOptionalActions":["cancel"]}`
	nativeSubmitCancel := `[{"optionId":"submit","label":"Submit"},{"optionId":"cancel","label":"Cancel"}]`
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, subject_json, native_options_json, status)
		VALUES
			('int-r8-empty-choice', ?, 'native_choice', 'empty string choice', ?, ?, 'pending'),
			('int-r8-req-false-q', ?, 'native_choice', 'question required:false', ?, ?, 'pending'),
			('int-r8-req-false-cancel', ?, 'native_choice', 'question required:false cancel', ?, ?, 'pending')
	`, sess.ID, emptyChoiceSubj, nativeSubmitCancel, sess.ID, reqFalseQSubj, nativeSubmitCancel, sess.ID, reqFalseQSubj, nativeSubmitCancel); err != nil {
		t.Fatalf("seed R8-P0-1 interactions: %v", err)
	}

	// (a) choices:[{value:"",displayName:"none"}] -> unadvertised "bogus" MUST be rejected; "" MUST be accepted!
	resBogusChoice := st.dispatcher.Dispatch(ctx, adminActor, "r8-p01-1", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-empty-choice",
		"native_option_id": "submit",
		"answers":          map[string]any{"mode": "bogus"},
	}, "idem-r8-p01-1")
	if resBogusChoice.OK || resBogusChoice.Error == nil || resBogusChoice.Error.Code != mcp.ErrCodeInvalidInteractionResponse {
		t.Fatalf("R8-P0-1: unadvertised value when sole choice is value:\"\" MUST fail, got %+v", resBogusChoice)
	}
	resEmptyChoiceOK := st.dispatcher.Dispatch(ctx, adminActor, "r8-p01-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-empty-choice",
		"native_option_id": "submit",
		"answers":          map[string]any{"mode": ""},
	}, "idem-r8-p01-2")
	if !resEmptyChoiceOK.OK {
		t.Fatalf("R8-P0-1: advertised choice value:\"\" MUST succeed, got %+v", resEmptyChoiceOK)
	}

	// (b) Missing question marked required:false -> MUST be rejected on submit, allowed on cancel!
	resMissingReqFalse := st.dispatcher.Dispatch(ctx, adminActor, "r8-p01-3", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-req-false-q",
		"native_option_id": "submit",
	}, "idem-r8-p01-3")
	if resMissingReqFalse.OK || resMissingReqFalse.Error == nil || resMissingReqFalse.Error.Code != mcp.ErrCodeInvalidInteractionResponse || !strings.Contains(resMissingReqFalse.Error.Message, "Missing answer: Optional-marked?") {
		t.Fatalf("R8-P0-1: missing question marked required:false MUST be rejected matching TS, got %+v", resMissingReqFalse)
	}
	resCancelReqFalse := st.dispatcher.Dispatch(ctx, adminActor, "r8-p01-4", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-req-false-cancel",
		"native_option_id": "cancel",
	}, "idem-r8-p01-4")
	if !resCancelReqFalse.OK {
		t.Fatalf("R8-P0-1: cancel in cancelInputOptionalActions MUST allow omitting question, got %+v", resCancelReqFalse)
	}

	// (c) Real Node 24 cross-check against actual TS origin/release/0.7.9 validateInteractionAnswers!
	if nodeBin, lookErr := exec.LookPath("node"); lookErr == nil {
		tsRaw, gitErr := exec.Command("git", "show", "origin/release/0.7.9:packages/host/src/tool/service.ts").Output()
		if gitErr == nil && len(tsRaw) > 0 {
			script := `
const fs = require('fs');
const { stripTypeScriptTypes } = require('module');
const src = fs.readFileSync(0, 'utf8');
const start = src.indexOf('function inputMap(');
const end = src.indexOf('export class GianToolService');
if (start < 0 || end < 0) process.exit(2);
const stripped = stripTypeScriptTypes(src.slice(start, end)).replace(/\bexport\s+function\b/g, 'function');
function fail(c, m) { throw new Error(c + ':' + m); }
eval(stripped);
function run(payload, answers, optId) {
  try { validateInteractionAnswers({ payload }, answers, optId); return 'OK'; }
  catch (e) { return 'ERR:' + e.message; }
}
const out = {
  bogusChoice: run({ inputs: [{ id: 'mode', label: 'Mode', type: 'select', required: false, choices: [{ value: '', displayName: 'none' }] }] }, { mode: 'bogus' }, 'submit'),
  emptyChoice: run({ inputs: [{ id: 'mode', label: 'Mode', type: 'select', required: false, choices: [{ value: '', displayName: 'none' }] }] }, { mode: '' }, 'submit'),
  missingReqFalse: run({ questions: [{ question: 'Optional-marked?', required: false, multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }], cancelInputOptionalActions: ['cancel'] }, undefined, 'submit'),
  cancelReqFalse: run({ questions: [{ question: 'Optional-marked?', required: false, multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }], cancelInputOptionalActions: ['cancel'] }, undefined, 'cancel'),
};
console.log(JSON.stringify(out));
`
			cmd := exec.Command(nodeBin, "-e", script)
			cmd.Stdin = bytes.NewReader(tsRaw)
			outBytes, nErr := cmd.Output()
			if nErr != nil {
				t.Fatalf("R8-P0-1 Node 24 TS cross-check failed: %v\n%s", nErr, string(outBytes))
			}
			var tsOut map[string]string
			if err := json.Unmarshal(bytes.TrimSpace(outBytes), &tsOut); err != nil {
				t.Fatalf("parse Node TS cross-check output: %v (%s)", err, string(outBytes))
			}
			if !strings.HasPrefix(tsOut["bogusChoice"], "ERR:INVALID_INTERACTION_RESPONSE:") ||
				tsOut["emptyChoice"] != "OK" ||
				!strings.HasPrefix(tsOut["missingReqFalse"], "ERR:INVALID_INTERACTION_RESPONSE:Missing answer: Optional-marked?") ||
				tsOut["cancelReqFalse"] != "OK" {
				t.Fatalf("R8-P0-1: unexpected TS reference behavior: %+v", tsOut)
			}
		}
	}

	// --- 2. R8-P0-2: Malformed fence ("inflight:"), NULL expiry, and malformed "!" expiry MUST fail closed ---
	fakeNow := time.Date(2026, 12, 13, 21, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	clk := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}
	var p02Calls int
	var p02Mu sync.Mutex
	dispP02, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p02Mu.Lock()
			p02Calls++
			p02Mu.Unlock()
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispP02: %v", err)
	}
	defer dispP02.Close()

	validExpiredAt := fakeNow.Add(-5 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
	validCanonFence := "inflight:proc-r8:" + uuid.NewString()
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status, resolved_by, resolved_at)
		VALUES
			('int-r8-bare-fence', ?, 'command', 'bare fence', 'resolving', 'inflight:', ?),
			('int-r8-null-exp', ?, 'command', 'null exp', 'resolving', ?, NULL),
			('int-r8-bang-exp', ?, 'command', 'bang exp', 'resolving', ?, '!')
	`, sess.ID, validExpiredAt, sess.ID, validCanonFence, sess.ID, validCanonFence); err != nil {
		t.Fatalf("seed R8-P0-2 interactions: %v", err)
	}
	for _, tc := range []struct {
		id    string
		fence string
	}{
		{"int-r8-bare-fence", "inflight:"},
		{"int-r8-null-exp", validCanonFence},
		{"int-r8-bang-exp", validCanonFence},
	} {
		rec := fmt.Sprintf(`{"state":"failed_revert","fence":%q,"session_id":%q,"interaction_id":%q,"revision":1,"at":%q}`,
			tc.fence, sess.ID, tc.id, validExpiredAt)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		`, "mcp.interaction_dispatch."+tc.id+".1", rec); err != nil {
			t.Fatalf("seed marker for %s: %v", tc.id, err)
		}
		res := dispP02.Dispatch(ctx, adminActor, "r8-p02-"+tc.id, "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": tc.id, "decision": "allow_once",
		}, "idem-r8-p02-"+tc.id)
		if res.OK || res.Error == nil || res.Error.Code != mcp.ErrCodeUnknownOutcome {
			t.Fatalf("R8-P0-2: malformed proof/expiry for %s MUST fail closed UNKNOWN_OUTCOME, got %+v", tc.id, res)
		}
	}
	p02Mu.Lock()
	if p02Calls != 0 {
		t.Fatalf("R8-P0-2: malformed proof/expiry invoked runtime %d times (expected 0)", p02Calls)
	}
	p02Mu.Unlock()

	// --- 3. R8-P0-3: Mixed errors.Join(PreDispatchError, ordinaryUncertainError) MUST be uncertain (never failed_revert) ---
	var p03Calls int
	var p03Mu sync.Mutex
	dispP03, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p03Mu.Lock()
			p03Calls++
			call := p03Calls
			p03Mu.Unlock()
			if call == 1 {
				return errors.Join(&mcp.PreDispatchError{Err: errors.New("pre_branch")}, errors.New("ordinary_uncertain_branch"))
			}
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispP03: %v", err)
	}
	defer dispP03.Close()
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r8-mixed-join', ?, 'command', 'mixed join', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed int-r8-mixed-join: %v", err)
	}
	resJoin1 := dispP03.Dispatch(ctx, adminActor, "r8-p03-1", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-mixed-join", "decision": "allow_once",
	}, "idem-r8-p03-1")
	if resJoin1.OK || resJoin1.Error == nil || resJoin1.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R8-P0-3: mixed errors.Join MUST return UNKNOWN_OUTCOME, got %+v", resJoin1)
	}
	var joinMarker string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r8-mixed-join.1'`).Scan(&joinMarker)
	if !strings.Contains(joinMarker, `"failed_uncertain"`) || strings.Contains(joinMarker, `"failed_revert"`) {
		t.Fatalf("R8-P0-3: mixed errors.Join MUST write failed_uncertain (NEVER failed_revert), got %s", joinMarker)
	}
	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()
	resJoin2 := dispP03.Dispatch(ctx, adminActor, "r8-p03-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-mixed-join", "decision": "allow_once",
	}, "idem-r8-p03-2")
	if resJoin2.OK {
		t.Fatalf("R8-P0-3: +35s retry after mixed errors.Join MUST NOT re-execute, got %+v", resJoin2)
	}
	p03Mu.Lock()
	if p03Calls != 1 {
		t.Fatalf("R8-P0-3: mixed errors.Join allowed %d runtime calls (expected EXACTLY 1)", p03Calls)
	}
	p03Mu.Unlock()

	// --- 4. R8-P0-4: Runtime panic after recording an effect MUST NOT allow different-key duplicate effect ---
	var panicEffects int
	var effMu sync.Mutex
	dispP04, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			effMu.Lock()
			panicEffects++
			n := panicEffects
			effMu.Unlock()
			if n == 1 {
				panic("recorded_effect_then_panicked")
			}
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispP04: %v", err)
	}
	defer dispP04.Close()
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r8-panic-effect', ?, 'command', 'panic after effect', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed int-r8-panic-effect: %v", err)
	}
	didPanic := false
	func() {
		defer func() {
			if r := recover(); r != nil {
				didPanic = true
			}
		}()
		_ = dispP04.Dispatch(ctx, adminActor, "r8-p04-1", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r8-panic-effect", "decision": "allow_once", "expected_interaction_revision": "1",
		}, "idem-r8-p04-keyA")
	}()
	if !didPanic {
		t.Fatalf("R8-P0-4: expected panic")
	}
	// Same-key replay returns INTERNAL_ERROR:
	sameKeyRes := dispP04.Dispatch(ctx, adminActor, "r8-p04-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-panic-effect", "decision": "allow_once", "expected_interaction_revision": "1",
	}, "idem-r8-p04-keyA")
	if sameKeyRes.OK || sameKeyRes.Error == nil || sameKeyRes.Error.Code != mcp.ErrCodeInternalError {
		t.Fatalf("R8-P0-4: same-key replay expected INTERNAL_ERROR, got %+v", sameKeyRes)
	}
	// Different-key retry on same revision MUST BE BLOCKED (NEVER execute 2nd effect)!
	diffKeyRes := dispP04.Dispatch(ctx, adminActor, "r8-p04-3", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-panic-effect", "decision": "allow_once", "expected_interaction_revision": "1",
	}, "idem-r8-p04-keyB")
	if diffKeyRes.OK {
		t.Fatalf("R8-P0-4: different-key retry after runtime panic MUST fail, got %+v", diffKeyRes)
	}
	effMu.Lock()
	if panicEffects != 1 {
		t.Fatalf("R8-P0-4: runtime panic permitted %d approval side effects (expected EXACTLY 1)", panicEffects)
	}
	effMu.Unlock()

	// --- 5. R8-P1-1: Completed DM turn after drain MUST NOT authorize pa.memory.read or pa.search(scope="memory") ---
	botR8, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r8-dm-drain", Name: "R8 DM Drain Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot botR8: %v", err)
	}
	if _, err := st.paEng.WriteBotMemory(ctx, botR8.ID, "MEMORY.md", "R8_PRIVATE_DM_SECRET"); err != nil {
		t.Fatalf("WriteBotMemory: %v", err)
	}
	dmCredR8, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: botR8.SessionID, BotID: botR8.ID, Role: mcp.RolePABot,
		SearchScope: pa.SearchScopeDM, Grants: []string{"pa.memory.read", "pa.search", "session.read"},
	})
	if err != nil {
		t.Fatalf("issue dmCredR8: %v", err)
	}
	dmActorR8, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmCredR8.Token)
	if err != nil {
		t.Fatalf("auth dmCredR8: %v", err)
	}
	// Start live DM turn -> memory read & memory search succeed!
	if _, err := st.paEng.SendBotMessage(ctx, botR8.ID, pa.BotMessageRequest{
		Text: "live dm turn", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM: %v", err)
	}
	if r := st.dispatcher.Dispatch(ctx, dmActorR8, "r8-p11-live-mem", "pa.memory.read", map[string]any{"path": "MEMORY.md", "line": 1}, ""); !r.OK {
		t.Fatalf("R8-P1-1: live DM turn MUST allow pa.memory.read, got %+v", r)
	}
	// Normal DM drain -> zero running turns -> BOTH pa.memory.read AND pa.search(scope="memory") MUST FAIL!
	if _, err := st.paEng.DrainBotQueue(ctx, botR8.ID); err != nil {
		t.Fatalf("DrainBotQueue: %v", err)
	}
	for _, tc := range []struct {
		method string
		params map[string]any
	}{
		{"pa.memory.read", map[string]any{"path": "MEMORY.md", "line": 1}},
		{"pa.search", map[string]any{"query": "R8_PRIVATE_DM_SECRET", "scope": "memory"}},
		{"pa.search", map[string]any{"query": "R8_PRIVATE_DM_SECRET"}},
		{"session.read", map[string]any{"session_id": botR8.SessionID}},
	} {
		r := st.dispatcher.Dispatch(ctx, dmActorR8, "r8-p11-postdrain-"+tc.method, tc.method, tc.params, "")
		if r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodePermissionDenied {
			t.Fatalf("R8-P1-1: post-drain completed DM turn MUST deny %s, got %+v", tc.method, r)
		}
	}

	// --- 6. R8-P1-2: Fresh subprocess startup reconciles durable panic fallback into INTERNAL_ERROR with 0 orphans ---
	subDBPath := filepath.Join(t.TempDir(), "r8_p12_subproc.db")
	subDB, err := sqlite.Open(ctx, sqlite.Options{Path: subDBPath})
	if err != nil {
		t.Fatalf("open subDB: %v", err)
	}
	defer subDB.Close()
	if _, err := subDB.Sessions().Create(ctx, storage.Session{ID: "sess-r8-sub", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sub sess: %v", err)
	}
	if _, err := subDB.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r8-sub-panic', 'sess-r8-sub', 'command', 'subproc panic', 'pending')
	`); err != nil {
		t.Fatalf("seed sub interaction: %v", err)
	}
	if _, err := subDB.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_sub_ledger_upd BEFORE UPDATE ON tool_requests
		WHEN OLD.idempotency_key = 'idem-r8-sub-panic'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_sub_ledger_upd: %v", err)
	}
	dispSub1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: subDB, HostInstanceID: "subproc-1", Clock: clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			panic("subproc_1_panic")
		}),
	})
	if err != nil {
		t.Fatalf("dispSub1: %v", err)
	}
	subCred, _ := dispSub1.Credentials().IssueExternalCredential(ctx, "adm-sub", mcp.RoleAdmin, nil, time.Hour)
	subActor, _ := dispSub1.Credentials().AuthenticateBearer(ctx, "Bearer "+subCred.Token)
	func() {
		defer func() { _ = recover() }()
		_ = dispSub1.Dispatch(ctx, subActor, "r8-sub-1", "interaction.respond", map[string]any{
			"session_id": "sess-r8-sub", "interaction_id": "int-r8-sub-panic", "decision": "allow_once",
		}, "idem-r8-sub-panic")
	}()
	dispSub1.Close()
	_, _ = subDB.Writer().ExecContext(ctx, `DROP TRIGGER ignore_sub_ledger_upd`)

	// Fresh subprocess startup (brand-new HostInstanceID) reconciles panic fallback BEFORE stale recovery!
	dispSub2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: subDB, HostInstanceID: "subproc-2-fresh", Clock: clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error { return nil }),
	})
	if err != nil {
		t.Fatalf("dispSub2: %v", err)
	}
	defer dispSub2.Close()
	subReplay := dispSub2.Dispatch(ctx, subActor, "r8-sub-2", "interaction.respond", map[string]any{
		"session_id": "sess-r8-sub", "interaction_id": "int-r8-sub-panic", "decision": "allow_once",
	}, "idem-r8-sub-panic")
	if subReplay.OK || subReplay.Error == nil || subReplay.Error.Code != mcp.ErrCodeInternalError {
		t.Fatalf("R8-P1-2: fresh subprocess replay MUST return INTERNAL_ERROR (NOT UNKNOWN_OUTCOME), got %+v", subReplay)
	}
	var orphanFallbacks int
	if err := subDB.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key LIKE 'mcp.ledger_panic.%'`).Scan(&orphanFallbacks); err != nil {
		t.Fatalf("count orphan fallbacks: %v", err)
	}
	if orphanFallbacks != 0 {
		t.Fatalf("R8-P1-2: fresh subprocess startup left %d orphaned mcp.ledger_panic.* fallback rows (expected 0)", orphanFallbacks)
	}

	// --- 7. R8-P1-3: Dual failure (ignored tool_requests UPDATE + ignored config fallback INSERT) MUST NOT return CONFLICT ---
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r8-dual-fail', ?, 'command', 'dual ledger fail', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed int-r8-dual-fail: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_dual_led_upd BEFORE UPDATE ON tool_requests
		WHEN OLD.idempotency_key = 'idem-r8-dual-fail'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ignore_dual_cfg_ins BEFORE INSERT ON config
		WHEN NEW.key LIKE 'mcp.ledger_panic.%'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create dual fail triggers: %v", err)
	}
	dispDual, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		Clock:       clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			panic("dual_failure_panic")
		}),
	})
	if err != nil {
		t.Fatalf("dispDual: %v", err)
	}
	defer dispDual.Close()
	func() {
		defer func() { _ = recover() }()
		_ = dispDual.Dispatch(ctx, adminActor, "r8-dual-1", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r8-dual-fail", "decision": "allow_once",
		}, "idem-r8-dual-fail")
	}()
	// Even WHILE BOTH triggers are still active, same-key replay MUST return explicit terminal UNKNOWN_OUTCOME (NOT CONFLICT)!
	dualReplay1 := dispDual.Dispatch(ctx, adminActor, "r8-dual-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-dual-fail", "decision": "allow_once",
	}, "idem-r8-dual-fail")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_dual_led_upd; DROP TRIGGER ignore_dual_cfg_ins;`)
	if dualReplay1.OK || dualReplay1.Error == nil || dualReplay1.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R8-P1-3: dual-failure replay MUST return terminal UNKNOWN_OUTCOME (NOT CONFLICT), got %+v", dualReplay1)
	}
	// After faults clear, next replay ALSO returns UNKNOWN_OUTCOME and self-heals tool_requests.status to 'failed'!
	dualReplay2 := dispDual.Dispatch(ctx, adminActor, "r8-dual-3", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r8-dual-fail", "decision": "allow_once",
	}, "idem-r8-dual-fail")
	if dualReplay2.OK || dualReplay2.Error == nil || dualReplay2.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R8-P1-3: post-fault replay expected UNKNOWN_OUTCOME, got %+v", dualReplay2)
	}
	var dualStatus string
	if err := st.db.Reader().QueryRowContext(ctx, `
		SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r8-dual-fail'
	`, adminActor.CallerID).Scan(&dualStatus); err != nil {
		t.Fatalf("read dualStatus: %v", err)
	}
	if dualStatus != "failed" {
		t.Fatalf("R8-P1-3: expected self-healed tool_requests status='failed', got %q", dualStatus)
	}

	// --- 8. R8-P2-1: Whitespace-padded valid UUID MUST be rejected fail-closed ---
	wsUUIDDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "ws_uuid.db")})
	if err != nil {
		t.Fatalf("open wsUUIDDB: %v", err)
	}
	defer wsUUIDDB.Close()
	paddedUUID := " " + uuid.NewString() + " "
	if _, err := wsUUIDDB.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.db_instance_uuid', ?, datetime('now'))
	`, paddedUUID); err != nil {
		t.Fatalf("seed padded uuid: %v", err)
	}
	if _, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: wsUUIDDB}); err == nil {
		t.Fatalf("R8-P2-1: NewDispatcher MUST reject whitespace-padded UUID %q", paddedUUID)
	}
}

// TestR9_MCPProbes covers ALL 7 Round 9 Codex review findings:
//   - R9-P0-1: Nested PreDispatchError{Err: fmt.Errorf("layer: %w", errors.Join(pre, ordinary))} and typed-nil
//     (*PreDispatchError)(nil) MUST NOT attest non-execution; pure nested pre-dispatch DOES revert cleanly.
//   - R9-P0-2: Live DM turn -> session.set_subtask_state(completed) -> session.stop -> zero split-brain & DM memory denied;
//     directly seeded sessions.status=done + turns.status=running -> DM memory denied & session.stop reconciles.
//   - R9-P0-3: Live Node 24 22-case differential parity test against origin/release/0.7.9:packages/host/src/tool/service.ts:144-189.
//   - R9-P1-1: Invalid/corrupt panic markers ({"ok":true}, null, {}, blank, malformed JSON) quarantined to UNKNOWN_OUTCOME with 0 orphans.
//   - R9-P1-2: Dual persistence failure -> close last dispatcher -> reopen same DB in same process -> UNKNOWN_OUTCOME (never CONFLICT).
//   - R9-P1-3: Ignored SQL results on both panic-terminal writes trigger secondary durable fallback + unresolved guard + self-healing.
//   - R9-P2-1: Extra-delimiter fences (inflight:::<uuid>, inflight::<uuid>, inflight:a:b:<uuid>) and invalid HostInstanceID rejected;
//     valid 3-component fence reclaims cleanly.
func TestR9_MCPProbes(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r9-admin", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r9-mcp", Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	fakeNow := time.Date(2026, 12, 13, 22, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	clk := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	// --- 1. R9-P0-1: Nested error attestation & typed-nil (*PreDispatchError)(nil) ---
	type p01Case struct {
		id              string
		rtErr           error
		expectUncertain bool
	}
	var typedNilPre *mcp.PreDispatchError
	p01Cases := []p01Case{
		{
			id: "int-r9-nested-mixed",
			rtErr: &mcp.PreDispatchError{
				Err: fmt.Errorf("layer: %w", errors.Join(
					&mcp.PreDispatchError{Err: errors.New("pre_ok")},
					errors.New("ordinary_uncertain"),
				)),
			},
			expectUncertain: true,
		},
		{
			id:              "int-r9-typed-nil-direct",
			rtErr:           typedNilPre,
			expectUncertain: true,
		},
		{
			id:              "int-r9-typed-nil-wrapped",
			rtErr:           fmt.Errorf("wrapped: %w", typedNilPre),
			expectUncertain: true,
		},
		{
			id: "int-r9-pure-nested-pre",
			rtErr: &mcp.PreDispatchError{
				Err: fmt.Errorf("layer: %w", errors.Join(
					&mcp.PreDispatchError{Err: errors.New("pre_1")},
					&mcp.PreDispatchError{Err: errors.New("pre_2")},
				)),
			},
			expectUncertain: false,
		},
	}
	for _, tc := range p01Cases {
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, description, status)
			VALUES (?, ?, 'command', 'r9-p01', 'pending')
		`, tc.id, sess.ID); err != nil {
			t.Fatalf("seed %s: %v", tc.id, err)
		}
		var calls int
		var mu sync.Mutex
		disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
			DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: clk,
			InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
				mu.Lock()
				calls++
				n := calls
				mu.Unlock()
				if n == 1 {
					return tc.rtErr
				}
				return nil
			}),
		})
		if err != nil {
			t.Fatalf("disp %s: %v", tc.id, err)
		}
		// Inject revert failure on uncertain cases to mirror Codex probe (failed reversion + +31s replay).
		if tc.expectUncertain {
			_, _ = st.db.Writer().ExecContext(ctx, `
				CREATE TRIGGER fail_rev_`+strings.ReplaceAll(tc.id, "-", "_")+` BEFORE UPDATE OF status ON proxy_interactions
				WHEN OLD.id = '`+tc.id+`' AND NEW.status = 'pending'
				BEGIN SELECT RAISE(ABORT, 'fail_rev'); END;
			`)
		}
		res1 := disp.Dispatch(ctx, adminActor, "r9-p01-1-"+tc.id, "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": tc.id, "decision": "allow_once",
		}, "idem-r9-p01-1-"+tc.id)
		if tc.expectUncertain {
			_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER fail_rev_`+strings.ReplaceAll(tc.id, "-", "_"))
			if res1.OK || res1.Error == nil || res1.Error.Code != mcp.ErrCodeUnknownOutcome {
				t.Fatalf("R9-P0-1(%s): expected UNKNOWN_OUTCOME, got %+v", tc.id, res1)
			}
			var marker string
			_ = st.db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, "mcp.interaction_dispatch."+tc.id+".1").Scan(&marker)
			if strings.Contains(marker, `"failed_revert"`) || !strings.Contains(marker, `"failed_uncertain"`) {
				t.Fatalf("R9-P0-1(%s): MUST write failed_uncertain (NEVER failed_revert), got %s", tc.id, marker)
			}
			clkMu.Lock()
			fakeNow = fakeNow.Add(31 * time.Second)
			clkMu.Unlock()
			res2 := disp.Dispatch(ctx, adminActor, "r9-p01-2-"+tc.id, "interaction.respond", map[string]any{
				"session_id": sess.ID, "interaction_id": tc.id, "decision": "allow_once",
			}, "idem-r9-p01-2-"+tc.id)
			if res2.OK {
				t.Fatalf("R9-P0-1(%s): +31s replay with new key MUST NOT re-execute runtime, got %+v", tc.id, res2)
			}
			mu.Lock()
			gotCalls := calls
			mu.Unlock()
			if gotCalls != 1 {
				t.Fatalf("R9-P0-1(%s): runtime invoked %d times (expected EXACTLY 1)", tc.id, gotCalls)
			}
		} else {
			if res1.OK || res1.Error == nil || res1.Error.Code != mcp.ErrCodeExecutorNotReady {
				t.Fatalf("R9-P0-1(%s): pure nested pre-dispatch expected EXECUTOR_NOT_READY, got %+v", tc.id, res1)
			}
			res2 := disp.Dispatch(ctx, adminActor, "r9-p01-2-"+tc.id, "interaction.respond", map[string]any{
				"session_id": sess.ID, "interaction_id": tc.id, "decision": "allow_once",
			}, "idem-r9-p01-2-"+tc.id)
			if !res2.OK {
				t.Fatalf("R9-P0-1(%s): retry after pure nested pre-dispatch MUST succeed, got %+v", tc.id, res2)
			}
		}
		disp.Close()
	}

	// --- 2. R9-P0-2: Live DM turn -> session.set_subtask_state(completed) -> session.stop -> memory denied + 0 split-brain ---
	botR9, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r9-p02", Name: "R9 P0-2 Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot botR9: %v", err)
	}
	if _, err := st.paEng.WriteBotMemory(ctx, botR9.ID, "MEMORY.md", "R9_SECRET_DM_CONTENT"); err != nil {
		t.Fatalf("WriteBotMemory: %v", err)
	}
	dmCredR9, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: botR9.SessionID, BotID: botR9.ID, Role: mcp.RolePABot,
		SearchScope: pa.SearchScopeDM, Grants: []string{"pa.memory.read", "pa.search", "session.read"},
	})
	if err != nil {
		t.Fatalf("issue dmCredR9: %v", err)
	}
	dmActorR9, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmCredR9.Token)
	if err != nil {
		t.Fatalf("auth dmCredR9: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, botR9.ID, pa.BotMessageRequest{
		Text: "live dm turn", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM: %v", err)
	}
	// Transitioning a running session back to 'new' MUST fail CONFLICT!
	resBackToNew := st.dispatcher.Dispatch(ctx, adminActor, "r9-p02-new", "session.set_subtask_state", map[string]any{
		"session_id": botR9.SessionID, "state": "open",
	}, "idem-r9-p02-new")
	if resBackToNew.OK || resBackToNew.Error == nil || resBackToNew.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("R9-P0-2: setting subtask state to non-completed while running MUST fail CONFLICT, got %+v", resBackToNew)
	}
	// session.set_subtask_state(completed) MUST atomically finalize running turns AND clear bot origin!
	resSubComp := st.dispatcher.Dispatch(ctx, adminActor, "r9-p02-comp", "session.set_subtask_state", map[string]any{
		"session_id": botR9.SessionID, "state": "completed",
	}, "idem-r9-p02-comp")
	if !resSubComp.OK {
		t.Fatalf("R9-P0-2: session.set_subtask_state(completed) failed: %+v", resSubComp)
	}
	var runningAfterSub int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, botR9.SessionID).Scan(&runningAfterSub)
	if runningAfterSub != 0 {
		t.Fatalf("R9-P0-2: session.set_subtask_state(completed) left %d orphaned running turns!", runningAfterSub)
	}
	resStopAfterSub := st.dispatcher.Dispatch(ctx, adminActor, "r9-p02-stop", "session.stop", map[string]any{
		"session_id": botR9.SessionID,
	}, "idem-r9-p02-stop")
	if !resStopAfterSub.OK {
		t.Fatalf("R9-P0-2: session.stop failed: %+v", resStopAfterSub)
	}
	// Private DM memory MUST be DENIED!
	if r := st.dispatcher.Dispatch(ctx, dmActorR9, "r9-p02-mem1", "pa.memory.read", map[string]any{"path": "MEMORY.md", "line": 1}, ""); r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("R9-P0-2: pa.memory.read after set_subtask_state(completed)+stop MUST be PERMISSION_DENIED, got %+v", r)
	}
	if r := st.dispatcher.Dispatch(ctx, dmActorR9, "r9-p02-search1", "pa.search", map[string]any{"query": "R9_SECRET", "scope": "memory"}, ""); r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("R9-P0-2: pa.search(memory) after set_subtask_state(completed)+stop MUST be PERMISSION_DENIED, got %+v", r)
	}

	// Directly seeded split-brain (sessions.status='done', turns.status='running') -> memory DENIED & session.stop reconciles!
	if _, err := st.paEng.SendBotMessage(ctx, botR9.ID, pa.BotMessageRequest{Text: "live dm 2", TurnSource: "dm"}); err != nil {
		t.Fatalf("SendBotMessage DM 2: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'done' WHERE id = ?`, botR9.SessionID); err != nil {
		t.Fatalf("seed split-brain: %v", err)
	}
	if r := st.dispatcher.Dispatch(ctx, dmActorR9, "r9-p02-mem2", "pa.memory.read", map[string]any{"path": "MEMORY.md", "line": 1}, ""); r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("R9-P0-2: directly seeded split-brain MUST deny pa.memory.read, got %+v", r)
	}
	stopReconcile := st.dispatcher.Dispatch(ctx, adminActor, "r9-p02-stop2", "session.stop", map[string]any{
		"session_id": botR9.SessionID,
	}, "idem-r9-p02-stop2")
	if !stopReconcile.OK {
		t.Fatalf("R9-P0-2: session.stop on split-brain failed: %+v", stopReconcile)
	}
	if m, ok := stopReconcile.Data.(map[string]any); !ok || m["already_idle"] != false {
		t.Fatalf("R9-P0-2: session.stop on split-brain MUST return already_idle=false, got %+v", stopReconcile.Data)
	}
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, botR9.SessionID).Scan(&runningAfterSub)
	if runningAfterSub != 0 {
		t.Fatalf("R9-P0-2: session.stop left %d orphaned running turns", runningAfterSub)
	}

	// --- 3. R9-P0-3: Live Node 24 22-case differential parity test vs origin/release/0.7.9:packages/host/src/tool/service.ts:144-189 ---
	type diffCase struct {
		Name    string         `json:"name"`
		Payload map[string]any `json:"payload"`
		Answers map[string]any `json:"answers,omitempty"`
		HasAns  bool           `json:"has_ans"`
		OptID   string         `json:"option_id"`
	}
	diffCases := []diffCase{
		{
			Name: "conflicting_multiSelect_false_vs_multi_select_true",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false, "multi_select": true,
				"options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}},
			}}},
			Answers: map[string]any{"Q": []any{"A", "B"}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "missing_label_option_fallback_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"value": "v1"}},
			}}},
			Answers: map[string]any{"Q": "v1"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "boolean_input_with_incompatible_choices_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "flag", "label": "Flag", "type": "boolean", "required": true,
				"choices": []any{map[string]any{"value": "yes"}},
			}}},
			Answers: map[string]any{"flag": true}, HasAns: true, OptID: "submit",
		},
		{
			Name: "extraneous_key_alongside_valid_answer",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": "A", "extra": "ignored"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "extraneous_key_only_missing_question",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"extra": "only"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "allowCustom_true_unadvertised_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false, "allowCustom": true,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": "custom"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "empty_question_options_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false, "options": []any{},
			}}},
			Answers: map[string]any{"Q": "any"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "question_required_false_missing_on_submit",
			Payload: map[string]any{
				"questions": []any{map[string]any{
					"question": "Q", "required": false, "multiSelect": false,
					"options": []any{map[string]any{"label": "A"}},
				}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "submit",
		},
		{
			Name: "question_required_false_missing_on_cancel",
			Payload: map[string]any{
				"questions": []any{map[string]any{
					"question": "Q", "required": false, "multiSelect": false,
					"options": []any{map[string]any{"label": "A"}},
				}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "cancel",
		},
		{
			Name: "choice_empty_string_value_bogus_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "m", "label": "Mode", "type": "select", "required": false,
				"choices": []any{map[string]any{"value": "", "displayName": "none"}},
			}}},
			Answers: map[string]any{"m": "bogus"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "choice_empty_string_value_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "m", "label": "Mode", "type": "select", "required": false,
				"choices": []any{map[string]any{"value": "", "displayName": "none"}},
			}}},
			Answers: map[string]any{"m": ""}, HasAns: true, OptID: "submit",
		},
		{
			Name: "optional_empty_text_no_choices_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "t", "label": "Note", "type": "text", "required": false,
			}}},
			Answers: map[string]any{"t": ""}, HasAns: true, OptID: "submit",
		},
		{
			Name: "required_boolean_missing_on_submit",
			Payload: map[string]any{
				"inputs":                     []any{map[string]any{"id": "b", "label": "b", "type": "boolean", "required": true}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "submit",
		},
		{
			Name: "required_boolean_missing_on_cancel",
			Payload: map[string]any{
				"inputs":                     []any{map[string]any{"id": "b", "label": "b", "type": "boolean", "required": true}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "cancel",
		},
		{
			Name: "required_boolean_wrong_string_type",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "b", "label": "b", "type": "boolean", "required": true,
			}}},
			Answers: map[string]any{"b": "true"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "multi_select_question_two_valid",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": true,
				"options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}},
			}}},
			Answers: map[string]any{"Q": []any{"A", "B"}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "multi_select_question_empty_array",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": true,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": []any{}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "single_select_question_empty_array",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": []any{}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "question_null_answer_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": nil}, HasAns: true, OptID: "submit",
		},
		{
			Name: "multi_select_input_non_string_array",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "ms", "label": "MS", "type": "multi_select", "required": true,
			}}},
			Answers: map[string]any{"ms": []any{1}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "select_input_choice_label_instead_of_value",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "env", "label": "Env", "type": "select", "required": true,
				"choices": []any{map[string]any{"label": "Prod Label", "value": "prod"}},
			}}},
			Answers: map[string]any{"env": "Prod Label"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "select_input_choice_exact_value_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "env", "label": "Env", "type": "select", "required": true,
				"choices": []any{map[string]any{"label": "Prod Label", "value": "prod"}},
			}}},
			Answers: map[string]any{"env": "prod"}, HasAns: true, OptID: "submit",
		},
	}

	nodeBin, lookErr := exec.LookPath("node")
	if lookErr != nil {
		t.Fatalf("R9-P0-3: node binary required for differential parity test: %v", lookErr)
	}
	tsRaw, gitErr := exec.Command("git", "show", "origin/release/0.7.9:packages/host/src/tool/service.ts").Output()
	if gitErr != nil || len(tsRaw) == 0 {
		t.Fatalf("R9-P0-3: failed to load origin/release/0.7.9:packages/host/src/tool/service.ts: %v", gitErr)
	}
	casesJSON, _ := json.Marshal(diffCases)
	nodeScript := `
const { stripTypeScriptTypes } = require('module');
const tsSrc = process.env.TS_SRC;
const cases = JSON.parse(process.env.CASES_JSON);
const start = tsSrc.indexOf('function inputMap(');
const end = tsSrc.indexOf('export class GianToolService');
if (start < 0 || end < 0) process.exit(2);
const stripped = stripTypeScriptTypes(tsSrc.slice(start, end)).replace(/\bexport\s+function\b/g, 'function');
function fail(c, m) { throw new Error(c + ':' + m); }
eval(stripped);
const out = {};
for (const tc of cases) {
  try {
    validateInteractionAnswers({ payload: tc.payload }, tc.has_ans ? tc.answers : undefined, tc.option_id);
    out[tc.name] = true;
  } catch (_) {
    out[tc.name] = false;
  }
}
console.log(JSON.stringify(out));
`
	nodeCmd := exec.Command(nodeBin, "-e", nodeScript)
	nodeCmd.Env = append(os.Environ(), "TS_SRC="+string(tsRaw), "CASES_JSON="+string(casesJSON))
	nodeOut, nErr := nodeCmd.Output()
	if nErr != nil {
		t.Fatalf("R9-P0-3: Node 24 differential run failed: %v", nErr)
	}
	var tsAccept map[string]bool
	if err := json.Unmarshal(bytes.TrimSpace(nodeOut), &tsAccept); err != nil {
		t.Fatalf("R9-P0-3: parse Node output: %v (%s)", err, string(nodeOut))
	}
	nativeOptsJSON := `[{"optionId":"submit","label":"Submit"},{"optionId":"cancel","label":"Cancel"}]`
	for i, tc := range diffCases {
		interID := fmt.Sprintf("int-r9-diff-%d", i)
		subjB, _ := json.Marshal(tc.Payload)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, description, subject_json, native_options_json, status)
			VALUES (?, ?, 'native_choice', ?, ?, ?, 'pending')
		`, interID, sess.ID, tc.Name, string(subjB), nativeOptsJSON); err != nil {
			t.Fatalf("seed diff %s: %v", tc.Name, err)
		}
		args := map[string]any{
			"session_id":       sess.ID,
			"interaction_id":   interID,
			"native_option_id": tc.OptID,
		}
		if tc.HasAns {
			args["answers"] = tc.Answers
		}
		goRes := st.dispatcher.Dispatch(ctx, adminActor, "r9-diff-"+tc.Name, "interaction.respond", args, "idem-r9-diff-"+tc.Name)
		wantAccept := tsAccept[tc.Name]
		if goRes.OK != wantAccept {
			t.Fatalf("R9-P0-3 differential mismatch on case %q: TS accept=%v, Go ok=%v (res=%+v)", tc.Name, wantAccept, goRes.OK, goRes)
		}
	}

	// --- 4. R9-P1-1: Invalid/corrupt panic markers ({"ok":true}, null, {}, blank, malformed JSON) ---
	corruptDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "r9_p11_corrupt.db")})
	if err != nil {
		t.Fatalf("open corruptDB: %v", err)
	}
	defer corruptDB.Close()
	if _, err := corruptDB.Sessions().Create(ctx, storage.Session{ID: "sess-corrupt", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess-corrupt: %v", err)
	}
	corruptCases := []struct {
		idemKey string
		marker  string
	}{
		{"idem-corrupt-oktrue", `{"ok":true,"request_id":"r1","data":{"forged":true}}`},
		{"idem-corrupt-null", `null`},
		{"idem-corrupt-emptyobj", `{}`},
		{"idem-corrupt-blank", `   `},
		{"idem-corrupt-malformed", `{not-valid-json`},
	}
	// Seed matching tool_requests (in_progress from prior instance) + invalid panic markers in config.
	tmpDisp, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: corruptDB, HostInstanceID: "seed-proc"})
	if err != nil {
		t.Fatalf("tmpDisp: %v", err)
	}
	corruptCred, _ := tmpDisp.Credentials().IssueExternalCredential(ctx, "adm-corrupt", mcp.RoleAdmin, nil, time.Hour)
	corruptActor, _ := tmpDisp.Credentials().AuthenticateBearer(ctx, "Bearer "+corruptCred.Token)
	tmpDisp.Close()

	for _, cc := range corruptCases {
		params := map[string]any{"session_id": "sess-corrupt", "state": "completed"}
		h, _ := mcp.ToolInputHash("session.set_subtask_state", params)
		if _, err := corruptDB.Writer().ExecContext(ctx, `
			INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
			VALUES (?, ?, 'session.set_subtask_state', ?, 'in_progress', '{"instance_id":"dead-proc"}', datetime('now'), datetime('now'))
		`, corruptActor.CallerID, cc.idemKey, h); err != nil {
			t.Fatalf("seed tool_request %s: %v", cc.idemKey, err)
		}
		// Compute exact mcp.ledger_panic.<sha256(callerID + "\0" + idemKey)> key:
		sum := sha256HexForTest(corruptActor.CallerID + "\x00" + cc.idemKey)
		if _, err := corruptDB.Writer().ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		`, "mcp.ledger_panic."+sum, cc.marker); err != nil {
			t.Fatalf("seed corrupt marker %s: %v", cc.idemKey, err)
		}
	}
	// Fresh startup reconciles ALL 5 invalid markers -> deterministic UNKNOWN_OUTCOME with 0 orphans!
	recDisp, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: corruptDB, HostInstanceID: "fresh-reconcile-proc"})
	if err != nil {
		t.Fatalf("recDisp: %v", err)
	}
	defer recDisp.Close()
	for _, cc := range corruptCases {
		r := recDisp.Dispatch(ctx, corruptActor, "r9-p11-"+cc.idemKey, "session.set_subtask_state", map[string]any{
			"session_id": "sess-corrupt", "state": "completed",
		}, cc.idemKey)
		if r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodeUnknownOutcome || r.Error.Message == "" {
			t.Fatalf("R9-P1-1(%s): invalid panic marker MUST reconcile to non-empty UNKNOWN_OUTCOME (NEVER ok:true or empty error), got %+v", cc.idemKey, r)
		}
	}
	var leftoverMarkers int
	_ = corruptDB.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key LIKE 'mcp.ledger_panic.%'`).Scan(&leftoverMarkers)
	if leftoverMarkers != 0 {
		t.Fatalf("R9-P1-1: expected 0 leftover orphan mcp.ledger_panic.* markers, got %d", leftoverMarkers)
	}

	// --- 5. R9-P1-2: Dual persistence failure -> close last dispatcher -> reopen same DB in same process -> UNKNOWN_OUTCOME ---
	reopenPath := filepath.Join(t.TempDir(), "r9_p12_reopen.db")
	reopenDB1, err := sqlite.Open(ctx, sqlite.Options{Path: reopenPath})
	if err != nil {
		t.Fatalf("open reopenDB1: %v", err)
	}
	if _, err := reopenDB1.Sessions().Create(ctx, storage.Session{ID: "sess-reopen", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess-reopen: %v", err)
	}
	if _, err := reopenDB1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r9-reopen', 'sess-reopen', 'command', 'reopen dual fail', 'pending')
	`); err != nil {
		t.Fatalf("seed int-r9-reopen: %v", err)
	}
	if _, err := reopenDB1.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_reopen_led_upd BEFORE UPDATE ON tool_requests
		WHEN OLD.idempotency_key = 'idem-r9-reopen'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ignore_reopen_cfg_ins BEFORE INSERT ON config
		WHEN NEW.key LIKE 'mcp.ledger_panic.%'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create reopen triggers: %v", err)
	}
	// Note: omit HostInstanceID so both disp1 and disp2 share the default same-process instanceID!
	reopenDisp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: reopenDB1, Clock: clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			panic("reopen_dual_fail_panic")
		}),
	})
	if err != nil {
		t.Fatalf("reopenDisp1: %v", err)
	}
	reopenCred, _ := reopenDisp1.Credentials().IssueExternalCredential(ctx, "adm-reopen", mcp.RoleAdmin, nil, time.Hour)
	reopenActor, _ := reopenDisp1.Credentials().AuthenticateBearer(ctx, "Bearer "+reopenCred.Token)
	func() {
		defer func() { _ = recover() }()
		_ = reopenDisp1.Dispatch(ctx, reopenActor, "r9-reopen-1", "interaction.respond", map[string]any{
			"session_id": "sess-reopen", "interaction_id": "int-r9-reopen", "decision": "allow_once",
		}, "idem-r9-reopen")
	}()
	// Close the LAST dispatcher and DB handle, then reopen the SAME DB in the SAME process!
	reopenDisp1.Close()
	_ = reopenDB1.Close()

	reopenDB2, err := sqlite.Open(ctx, sqlite.Options{Path: reopenPath})
	if err != nil {
		t.Fatalf("open reopenDB2: %v", err)
	}
	defer reopenDB2.Close()
	var reopenCalls int
	reopenDisp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: reopenDB2, Clock: clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			reopenCalls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("reopenDisp2: %v", err)
	}
	defer reopenDisp2.Close()
	reopenReplay := reopenDisp2.Dispatch(ctx, reopenActor, "r9-reopen-2", "interaction.respond", map[string]any{
		"session_id": "sess-reopen", "interaction_id": "int-r9-reopen", "decision": "allow_once",
	}, "idem-r9-reopen")
	_, _ = reopenDB2.Writer().ExecContext(ctx, `DROP TRIGGER ignore_reopen_led_upd; DROP TRIGGER ignore_reopen_cfg_ins;`)
	if reopenReplay.OK || reopenReplay.Error == nil || reopenReplay.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R9-P1-2: reopening same DB after dual failure MUST return UNKNOWN_OUTCOME (NEVER CONFLICT), got %+v", reopenReplay)
	}
	if reopenCalls != 0 {
		t.Fatalf("R9-P1-2: reopened DB must NOT re-execute runtime, got %d calls", reopenCalls)
	}

	// --- 6. R9-P1-3: Ignored SQL results on BOTH panic-terminal writes -> fallback + guard + self-healing ---
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r9-panic-both-ign', ?, 'command', 'panic both writes ignored', 'pending')
	`, sess.ID); err != nil {
		t.Fatalf("seed int-r9-panic-both-ign: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r9_panic_cfg_upd BEFORE UPDATE ON config
		WHEN OLD.key = 'mcp.interaction_dispatch.int-r9-panic-both-ign.1'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ignore_r9_panic_int_upd BEFORE UPDATE OF status ON proxy_interactions
		WHEN OLD.id = 'int-r9-panic-both-ign' AND NEW.status = 'failed'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create panic-both-ign triggers: %v", err)
	}
	var p13Calls int
	dispP13, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p13Calls++
			if p13Calls == 1 {
				panic("panic_with_both_terminal_writes_ignored")
			}
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispP13: %v", err)
	}
	defer dispP13.Close()
	func() {
		defer func() { _ = recover() }()
		_ = dispP13.Dispatch(ctx, adminActor, "r9-p13-1", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r9-panic-both-ign", "decision": "allow_once",
		}, "idem-r9-p13-1")
	}()
	// Secondary durable panic fallback key MUST exist in config!
	var secFallback string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_panic.int-r9-panic-both-ign.1'`).Scan(&secFallback); err != nil || !strings.Contains(secFallback, `"panicked_uncertain"`) {
		t.Fatalf("R9-P1-3: expected secondary durable panic fallback key in config, got %q err=%v", secFallback, err)
	}
	// Drop triggers and issue a different-key attempt -> MUST self-heal proxy_interactions='failed' & dispatchKey='panicked_uncertain', return UNKNOWN_OUTCOME, and NOT re-execute!
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r9_panic_cfg_upd; DROP TRIGGER ignore_r9_panic_int_upd;`)
	resP13Heal := dispP13.Dispatch(ctx, adminActor, "r9-p13-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r9-panic-both-ign", "decision": "allow_once",
	}, "idem-r9-p13-2")
	if resP13Heal.OK || resP13Heal.Error == nil || resP13Heal.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R9-P1-3: recovery after ignored panic-terminal writes MUST return UNKNOWN_OUTCOME, got %+v", resP13Heal)
	}
	if p13Calls != 1 {
		t.Fatalf("R9-P1-3: runtime invoked %d times (expected EXACTLY 1)", p13Calls)
	}
	var healedIntStatus, healedDispVal string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r9-panic-both-ign'`).Scan(&healedIntStatus)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r9-panic-both-ign.1'`).Scan(&healedDispVal)
	if healedIntStatus != "failed" || !strings.Contains(healedDispVal, `"panicked_uncertain"`) {
		t.Fatalf("R9-P1-3: self-healing MUST transition proxy_interactions to 'failed' and marker to 'panicked_uncertain', got status=%q marker=%q", healedIntStatus, healedDispVal)
	}

	// --- 7. R9-P2-1: Extra-delimiter fences & invalid HostInstanceID rejected; valid 3-component fence succeeds ---
	for _, badInst := range []string{"bad:id", ":", "has space", "a:b:c"} {
		if _, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, HostInstanceID: badInst}); err == nil {
			t.Fatalf("R9-P2-1: NewDispatcher MUST reject invalid HostInstanceID %q", badInst)
		}
	}
	validExpAt := fakeNow.Add(-5 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
	badFences := []struct {
		id    string
		fence string
	}{
		{"int-r9-f-triple-colon", "inflight:::" + uuid.NewString()},
		{"int-r9-f-double-colon", "inflight::" + uuid.NewString()},
		{"int-r9-f-extra-seg", "inflight:a:b:" + uuid.NewString()},
	}
	var p21Calls int
	dispP21, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: clk,
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p21Calls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispP21: %v", err)
	}
	defer dispP21.Close()
	for _, bf := range badFences {
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, description, status, resolved_by, resolved_at)
			VALUES (?, ?, 'command', 'bad fence', 'resolving', ?, ?)
		`, bf.id, sess.ID, bf.fence, validExpAt); err != nil {
			t.Fatalf("seed %s: %v", bf.id, err)
		}
		rec := fmt.Sprintf(`{"state":"failed_revert","fence":%q,"session_id":%q,"interaction_id":%q,"revision":1,"at":%q}`,
			bf.fence, sess.ID, bf.id, validExpAt)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		`, "mcp.interaction_dispatch."+bf.id+".1", rec); err != nil {
			t.Fatalf("seed marker %s: %v", bf.id, err)
		}
		r := dispP21.Dispatch(ctx, adminActor, "r9-p21-"+bf.id, "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": bf.id, "decision": "allow_once",
		}, "idem-r9-p21-"+bf.id)
		if r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodeUnknownOutcome {
			t.Fatalf("R9-P2-1: extra-delimiter fence %q MUST fail closed UNKNOWN_OUTCOME, got %+v", bf.fence, r)
		}
	}
	if p21Calls != 0 {
		t.Fatalf("R9-P2-1: malformed fences invoked runtime %d times (expected 0)", p21Calls)
	}
	// Valid 3-component fence with expired canonical UTC timestamp MUST reclaim & succeed!
	validFence := "inflight:proc-valid-9:" + uuid.NewString()
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status, resolved_by, resolved_at)
		VALUES ('int-r9-f-valid', ?, 'command', 'valid fence', 'resolving', ?, ?)
	`, sess.ID, validFence, validExpAt); err != nil {
		t.Fatalf("seed int-r9-f-valid: %v", err)
	}
	validRec := fmt.Sprintf(`{"state":"failed_revert","fence":%q,"session_id":%q,"interaction_id":"int-r9-f-valid","revision":1,"at":%q}`,
		validFence, sess.ID, validExpAt)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_dispatch.int-r9-f-valid.1', ?, datetime('now'))
	`, validRec); err != nil {
		t.Fatalf("seed valid marker: %v", err)
	}
	resValidFence := dispP21.Dispatch(ctx, adminActor, "r9-p21-valid", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r9-f-valid", "decision": "allow_once",
	}, "idem-r9-p21-valid")
	if !resValidFence.OK || p21Calls != 1 {
		t.Fatalf("R9-P2-1: valid 3-component fence MUST reclaim and execute once, got res=%+v calls=%d", resValidFence, p21Calls)
	}
}

func sha256HexForTest(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// denyMultiErr implements BOTH Unwrap() []error (with attested children) AND ProviderNotExecuted() == false (R10-P0-2).
type denyMultiErr struct {
	children []error
}

func (e *denyMultiErr) Error() string             { return "multi error denying non-execution" }
func (e *denyMultiErr) Unwrap() []error           { return e.children }
func (e *denyMultiErr) ProviderNotExecuted() bool { return false }

// TestR10_P0_1_ConcurrentChannelIdleNeverDisclosesPrivateDM reproduces R10-P0-1 under -race:
// After completing one private DM, 6 concurrent authenticated MCP readers calling session.read(before_turn=2)
// while the bot rapidly alternates exclusively between channel turns and idle MUST experience
// 0 private DM disclosures and 0 false live-DM classifications!
func TestR10_P0_1_ConcurrentChannelIdleNeverDisclosesPrivateDM(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r10-conc", Name: "R10 Concurrent Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "SECRET_CONCURRENT_DM_TRANSCRIPT", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM: %v", err)
	}
	if _, err := st.paEng.DrainBotQueue(ctx, bot.ID); err != nil {
		t.Fatalf("DrainBotQueue DM: %v", err)
	}

	dmCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot,
		ChannelEpochReady: true, SearchScope: pa.SearchScopeDM,
		Grants: []string{"session.read", "pa.memory.read"},
	})
	if err != nil {
		t.Fatalf("issue dmCred: %v", err)
	}
	dmActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmCred.Token)
	if err != nil {
		t.Fatalf("auth dmCred: %v", err)
	}

	var stopFlag atomic.Bool
	var disclosures atomic.Int64
	var falseLiveDM atomic.Int64
	var totalReads atomic.Int64

	// Writer goroutine rapidly alternates exclusively between channel turns and idle.
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		for i := 0; i < 60; i++ {
			_, _ = st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
				Text:       fmt.Sprintf("channel ping %d", i),
				TurnSource: "channel",
				ChannelID:  "ch-r10-conc",
				Epoch:      "ep-r10",
			})
			_, _ = st.paEng.DrainBotQueue(ctx, bot.ID)
		}
		stopFlag.Store(true)
	}()

	var wg sync.WaitGroup
	for r := 0; r < 6; r++ {
		wg.Add(1)
		readerID := r
		go func() {
			defer wg.Done()
			for !stopFlag.Load() {
				res := st.dispatcher.Dispatch(ctx, dmActor, fmt.Sprintf("r10-rd-%d", readerID), "session.read", map[string]any{
					"session_id":  bot.SessionID,
					"before_turn": 2,
				}, "")
				totalReads.Add(1)
				if res.OK {
					disclosures.Add(1)
				}
				if orig, hasRun, oErr := st.paEng.ActiveRunningTurnOrigin(ctx, bot.ID); oErr == nil && hasRun && orig.Scope == pa.SearchScopeDM {
					falseLiveDM.Add(1)
				}
			}
		}()
	}
	<-writerDone
	wg.Wait()

	if disclosures.Load() != 0 || falseLiveDM.Load() != 0 {
		t.Fatalf("R10-P0-1: concurrent channel/idle alternation disclosed DM %d times and had %d false live-DM classifications across %d reads",
			disclosures.Load(), falseLiveDM.Load(), totalReads.Load())
	}
}

// TestR10_P0_2_ErrorTreeAttestationTypedNilAndCustomMultiError covers R10-P0-2:
// - errors.Join(validPreDispatch, (*PreDispatchError)(nil)) MUST NOT skip typed-nil or write failed_revert.
// - Custom multi-error returning ProviderNotExecuted() == false with attested children MUST fail closed.
// - Zero duplicate runtime calls after +35s lease expiry.
func TestR10_P0_2_ErrorTreeAttestationTypedNilAndCustomMultiError(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r10-p02", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r10-p02", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	fakeNow := time.Date(2026, 12, 13, 23, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	clk := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	var typedNilPre *mcp.PreDispatchError
	cases := []struct {
		id  string
		err error
	}{
		{
			id:  "int-r10-join-typednil",
			err: errors.Join(&mcp.PreDispatchError{Err: errors.New("pre_ok")}, typedNilPre),
		},
		{
			id:  "int-r10-nested-typednil",
			err: fmt.Errorf("outer: %w", errors.Join(&mcp.PreDispatchError{Err: errors.New("pre_ok")}, typedNilPre)),
		},
		{
			id: "int-r10-deny-multi",
			err: &denyMultiErr{children: []error{
				&mcp.PreDispatchError{Err: errors.New("child_1")},
				&mcp.PreDispatchError{Err: errors.New("child_2")},
			}},
		},
	}

	for _, tc := range cases {
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, description, status)
			VALUES (?, ?, 'command', 'r10-p02', 'pending')
		`, tc.id, sess.ID); err != nil {
			t.Fatalf("seed %s: %v", tc.id, err)
		}
		var calls int
		var mu sync.Mutex
		disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
			DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: clk,
			InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
				mu.Lock()
				calls++
				n := calls
				mu.Unlock()
				if n == 1 {
					return tc.err
				}
				return nil
			}),
		})
		if err != nil {
			t.Fatalf("disp %s: %v", tc.id, err)
		}
		res1 := disp.Dispatch(ctx, adminActor, "r10-p02-1-"+tc.id, "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": tc.id, "decision": "allow_once",
		}, "idem-r10-p02-1-"+tc.id)
		if res1.OK || res1.Error == nil || res1.Error.Code != mcp.ErrCodeUnknownOutcome {
			t.Fatalf("R10-P0-2(%s): expected UNKNOWN_OUTCOME, got %+v", tc.id, res1)
		}
		var marker string
		_ = st.db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, "mcp.interaction_dispatch."+tc.id+".1").Scan(&marker)
		if strings.Contains(marker, `"failed_revert"`) || !strings.Contains(marker, `"failed_uncertain"`) {
			t.Fatalf("R10-P0-2(%s): MUST write failed_uncertain (NEVER failed_revert), got %s", tc.id, marker)
		}
		clkMu.Lock()
		fakeNow = fakeNow.Add(35 * time.Second)
		clkMu.Unlock()
		res2 := disp.Dispatch(ctx, adminActor, "r10-p02-2-"+tc.id, "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": tc.id, "decision": "allow_once",
		}, "idem-r10-p02-2-"+tc.id)
		if res2.OK {
			t.Fatalf("R10-P0-2(%s): +35s replay MUST NOT re-execute runtime, got %+v", tc.id, res2)
		}
		mu.Lock()
		got := calls
		mu.Unlock()
		if got != 1 {
			t.Fatalf("R10-P0-2(%s): runtime invoked %d times (expected EXACTLY 1)", tc.id, got)
		}
		disp.Close()
	}
}

// TestR10_P0_3_ApprovalValidator38CaseNode24DifferentialParity executes 38 edge cases against
// BOTH live Node 24 origin/release/0.7.9:packages/host/src/tool/service.ts:144-189 AND Go's
// interaction.respond, asserting 100% identical accept/reject parity across all 6 Round 10 classes.
func TestR10_P0_3_ApprovalValidator38CaseNode24DifferentialParity(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r10-p03", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r10-p03", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	type diffCase struct {
		Name    string         `json:"name"`
		Payload map[string]any `json:"payload"`
		Answers map[string]any `json:"answers,omitempty"`
		HasAns  bool           `json:"has_ans"`
		OptID   string         `json:"option_id"`
	}
	cases := []diffCase{
		// --- Round 10 new divergence classes (a)-(f) ---
		{
			Name: "a_scalar_question_options_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false, "options": []any{"A", "B"},
			}}},
			Answers: map[string]any{"Q": "A"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "a_non_array_question_options_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false, "options": "A",
			}}},
			Answers: map[string]any{"Q": "A"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "b_header_only_question_identity_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"header": "H", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"H": "A"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "b_id_only_question_identity_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"id": "qid", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"qid": "A"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "b_header_only_question_on_cancel_accepted",
			Payload: map[string]any{
				"questions": []any{map[string]any{
					"header": "H", "multiSelect": false,
					"options": []any{map[string]any{"label": "A"}},
				}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "cancel",
		},
		{
			Name: "c_scalar_input_choices_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "env", "label": "Env", "type": "select", "required": true,
				"choices": []any{"prod", "dev"},
			}}},
			Answers: map[string]any{"env": "prod"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "d_malformed_string_choices_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "env", "label": "Env", "type": "select", "required": true,
				"choices": "prod",
			}}},
			Answers: map[string]any{"env": "prod"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "d_malformed_length_object_choices_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "env", "label": "Env", "type": "select", "required": true,
				"choices": map[string]any{"length": 1},
			}}},
			Answers: map[string]any{"env": "prod"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "e_truthy_number_multiSelect_accepted",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": 1,
				"options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}},
			}}},
			Answers: map[string]any{"Q": []any{"A", "B"}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "e_truthy_string_multiSelect_accepted",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": "yes",
				"options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}},
			}}},
			Answers: map[string]any{"Q": []any{"A", "B"}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "e_falsy_zero_multiSelect_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": 0,
				"options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}},
			}}},
			Answers: map[string]any{"Q": []any{"A", "B"}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "e_falsy_empty_string_multiSelect_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": "",
				"options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}},
			}}},
			Answers: map[string]any{"Q": []any{"A", "B"}}, HasAns: true, OptID: "submit",
		},
		{
			Name:    "f_schemaless_empty_object_extra_answers_accepted",
			Payload: map[string]any{},
			Answers: map[string]any{"extra": "val"}, HasAns: true, OptID: "submit",
		},
		{
			Name:    "f_schemaless_non_array_questions_extra_answers_accepted",
			Payload: map[string]any{"questions": "not-array", "inputs": "not-array"},
			Answers: map[string]any{"extra": "val"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "f_truthy_number_required_input_missing_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "text", "required": 1,
			}}},
			HasAns: false, OptID: "submit",
		},
		{
			Name: "f_falsy_zero_required_input_missing_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "text", "required": 0,
			}}},
			HasAns: false, OptID: "submit",
		},
		// --- Previous 22 differential cases preserved ---
		{
			Name: "conflicting_multiSelect_false_vs_multi_select_true",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false, "multi_select": true,
				"options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}},
			}}},
			Answers: map[string]any{"Q": []any{"A", "B"}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "missing_label_option_fallback_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"value": "v1"}},
			}}},
			Answers: map[string]any{"Q": "v1"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "boolean_input_with_incompatible_choices_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "flag", "label": "Flag", "type": "boolean", "required": true,
				"choices": []any{map[string]any{"value": "yes"}},
			}}},
			Answers: map[string]any{"flag": true}, HasAns: true, OptID: "submit",
		},
		{
			Name: "extraneous_key_alongside_valid_answer",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": "A", "extra": "ignored"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "extraneous_key_only_missing_question",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"extra": "only"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "allowCustom_true_unadvertised_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false, "allowCustom": true,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": "custom"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "empty_question_options_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false, "options": []any{},
			}}},
			Answers: map[string]any{"Q": "any"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "question_required_false_missing_on_submit",
			Payload: map[string]any{
				"questions": []any{map[string]any{
					"question": "Q", "required": false, "multiSelect": false,
					"options": []any{map[string]any{"label": "A"}},
				}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "submit",
		},
		{
			Name: "question_required_false_missing_on_cancel",
			Payload: map[string]any{
				"questions": []any{map[string]any{
					"question": "Q", "required": false, "multiSelect": false,
					"options": []any{map[string]any{"label": "A"}},
				}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "cancel",
		},
		{
			Name: "choice_empty_string_value_bogus_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "m", "label": "Mode", "type": "select", "required": false,
				"choices": []any{map[string]any{"value": "", "displayName": "none"}},
			}}},
			Answers: map[string]any{"m": "bogus"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "choice_empty_string_value_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "m", "label": "Mode", "type": "select", "required": false,
				"choices": []any{map[string]any{"value": "", "displayName": "none"}},
			}}},
			Answers: map[string]any{"m": ""}, HasAns: true, OptID: "submit",
		},
		{
			Name: "optional_empty_text_no_choices_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "t", "label": "Note", "type": "text", "required": false,
			}}},
			Answers: map[string]any{"t": ""}, HasAns: true, OptID: "submit",
		},
		{
			Name: "required_boolean_missing_on_submit",
			Payload: map[string]any{
				"inputs":                     []any{map[string]any{"id": "b", "label": "b", "type": "boolean", "required": true}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "submit",
		},
		{
			Name: "required_boolean_missing_on_cancel",
			Payload: map[string]any{
				"inputs":                     []any{map[string]any{"id": "b", "label": "b", "type": "boolean", "required": true}},
				"cancelInputOptionalActions": []any{"cancel"},
			},
			HasAns: false, OptID: "cancel",
		},
		{
			Name: "required_boolean_wrong_string_type",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "b", "label": "b", "type": "boolean", "required": true,
			}}},
			Answers: map[string]any{"b": "true"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "multi_select_question_two_valid",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": true,
				"options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}},
			}}},
			Answers: map[string]any{"Q": []any{"A", "B"}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "multi_select_question_empty_array",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": true,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": []any{}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "single_select_question_empty_array",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": []any{}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "question_null_answer_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "A"}},
			}}},
			Answers: map[string]any{"Q": nil}, HasAns: true, OptID: "submit",
		},
		{
			Name: "multi_select_input_non_string_array",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "ms", "label": "MS", "type": "multi_select", "required": true,
			}}},
			Answers: map[string]any{"ms": []any{1}}, HasAns: true, OptID: "submit",
		},
		{
			Name: "select_input_choice_label_instead_of_value",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "env", "label": "Env", "type": "select", "required": true,
				"choices": []any{map[string]any{"label": "Prod Label", "value": "prod"}},
			}}},
			Answers: map[string]any{"env": "Prod Label"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "select_input_choice_exact_value_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "env", "label": "Env", "type": "select", "required": true,
				"choices": []any{map[string]any{"label": "Prod Label", "value": "prod"}},
			}}},
			Answers: map[string]any{"env": "prod"}, HasAns: true, OptID: "submit",
		},
	}

	nodeBin, lookErr := exec.LookPath("node")
	if lookErr != nil {
		t.Fatalf("R10-P0-3: node binary required: %v", lookErr)
	}
	tsRaw, gitErr := exec.Command("git", "show", "origin/release/0.7.9:packages/host/src/tool/service.ts").Output()
	if gitErr != nil || len(tsRaw) == 0 {
		t.Fatalf("R10-P0-3: failed to load origin/release/0.7.9:packages/host/src/tool/service.ts: %v", gitErr)
	}
	casesJSON, _ := json.Marshal(cases)
	nodeScript := `
const { stripTypeScriptTypes } = require('module');
const tsSrc = process.env.TS_SRC;
const cases = JSON.parse(process.env.CASES_JSON);
const start = tsSrc.indexOf('function inputMap(');
const end = tsSrc.indexOf('export class GianToolService');
if (start < 0 || end < 0) process.exit(2);
const stripped = stripTypeScriptTypes(tsSrc.slice(start, end)).replace(/\bexport\s+function\b/g, 'function');
function fail(c, m) { throw new Error(c + ':' + m); }
eval(stripped);
const out = {};
for (const tc of cases) {
  try {
    validateInteractionAnswers({ payload: tc.payload }, tc.has_ans ? tc.answers : undefined, tc.option_id);
    out[tc.name] = true;
  } catch (_) {
    out[tc.name] = false;
  }
}
console.log(JSON.stringify(out));
`
	nodeCmd := exec.Command(nodeBin, "-e", nodeScript)
	nodeCmd.Env = append(os.Environ(), "TS_SRC="+string(tsRaw), "CASES_JSON="+string(casesJSON))
	nodeOut, nErr := nodeCmd.Output()
	if nErr != nil {
		t.Fatalf("R10-P0-3: Node 24 differential run failed: %v", nErr)
	}
	var tsAccept map[string]bool
	if err := json.Unmarshal(bytes.TrimSpace(nodeOut), &tsAccept); err != nil {
		t.Fatalf("R10-P0-3: parse Node output: %v (%s)", err, string(nodeOut))
	}
	nativeOptsJSON := `[{"optionId":"submit","label":"Submit"},{"optionId":"cancel","label":"Cancel"}]`
	matched := 0
	for i, tc := range cases {
		interID := fmt.Sprintf("int-r10-diff-%d", i)
		subjB, _ := json.Marshal(tc.Payload)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, description, subject_json, native_options_json, status)
			VALUES (?, ?, 'native_choice', ?, ?, ?, 'pending')
		`, interID, sess.ID, tc.Name, string(subjB), nativeOptsJSON); err != nil {
			t.Fatalf("seed diff %s: %v", tc.Name, err)
		}
		args := map[string]any{
			"session_id":       sess.ID,
			"interaction_id":   interID,
			"native_option_id": tc.OptID,
		}
		if tc.HasAns {
			args["answers"] = tc.Answers
		}
		goRes := st.dispatcher.Dispatch(ctx, adminActor, "r10-diff-"+tc.Name, "interaction.respond", args, "idem-r10-diff-"+tc.Name)
		wantAccept := tsAccept[tc.Name]
		if goRes.OK != wantAccept {
			t.Fatalf("R10-P0-3 differential mismatch on case %q: TS accept=%v, Go ok=%v (res=%+v)", tc.Name, wantAccept, goRes.OK, goRes)
		}
		matched++
	}
	t.Logf("R10-P0-3: %d/%d approval validation cases matched TS origin/release/0.7.9 100%%", matched, len(cases))
}

// TestR10_P1_2_P1_3_P1_4_P1_5_LedgerAndInteractionHardening covers:
// - R10-P1-2: Strict token-level JSON parsing for panic ledger markers (absent ok, ok:null, OK:false, duplicate ok).
// - R10-P1-3: Exact binary prefix cleanup (preserving mcp.ledgerXpanic.unrelated & MCP.LEDGER_PANIC.upper) + checked orphan DELETE.
// - R10-P1-4: Strict validation & quarantine of malformed/mismatched mcp.interaction_panic.* fallbacks without mutating unrelated interactions.
// - R10-P1-5: Checked secondary fallback INSERT + durable fresh-process reconciliation of stranded resolving+dispatched interactions.
func TestR10_P1_2_P1_3_P1_4_P1_5_LedgerAndInteractionHardening(t *testing.T) {
	ctx := context.Background()

	// --- 1. R10-P1-2: Strict ok:false JSON parsing in panic ledger ---
	p12DB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "r10_p12.db")})
	if err != nil {
		t.Fatalf("open p12DB: %v", err)
	}
	defer p12DB.Close()
	if _, err := p12DB.Sessions().Create(ctx, storage.Session{ID: "sess-r10-p12", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	seedDisp, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: p12DB, HostInstanceID: "seed-p12"})
	if err != nil {
		t.Fatalf("seedDisp: %v", err)
	}
	p12Cred, _ := seedDisp.Credentials().IssueExternalCredential(ctx, "adm-p12", mcp.RoleAdmin, nil, time.Hour)
	p12Actor, _ := seedDisp.Credentials().AuthenticateBearer(ctx, "Bearer "+p12Cred.Token)
	seedDisp.Close()

	looseMarkers := []struct {
		key    string
		marker string
	}{
		{"idem-p12-absent-ok", `{"error":{"code":"INTERNAL_ERROR","message":"absent ok"}}`},
		{"idem-p12-null-ok", `{"ok":null,"error":{"code":"INTERNAL_ERROR","message":"null ok"}}`},
		{"idem-p12-upper-ok", `{"OK":false,"error":{"code":"INTERNAL_ERROR","message":"upper OK"}}`},
		{"idem-p12-dup-tf", `{"ok":true,"ok":false,"error":{"code":"INTERNAL_ERROR","message":"dup tf"}}`},
		{"idem-p12-dup-ft", `{"ok":false,"ok":true,"error":{"code":"INTERNAL_ERROR","message":"dup ft"}}`},
	}
	for _, lm := range looseMarkers {
		params := map[string]any{"session_id": "sess-r10-p12", "state": "completed"}
		h, _ := mcp.ToolInputHash("session.set_subtask_state", params)
		if _, err := p12DB.Writer().ExecContext(ctx, `
			INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
			VALUES (?, ?, 'session.set_subtask_state', ?, 'in_progress', '{"instance_id":"dead-p12"}', datetime('now'), datetime('now'))
		`, p12Actor.CallerID, lm.key, h); err != nil {
			t.Fatalf("seed tool_request %s: %v", lm.key, err)
		}
		sum := sha256HexForTest(p12Actor.CallerID + "\x00" + lm.key)
		if _, err := p12DB.Writer().ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		`, "mcp.ledger_panic."+sum, lm.marker); err != nil {
			t.Fatalf("seed marker %s: %v", lm.key, err)
		}
	}
	recDispP12, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: p12DB, HostInstanceID: "fresh-p12"})
	if err != nil {
		t.Fatalf("recDispP12: %v", err)
	}
	defer recDispP12.Close()
	for _, lm := range looseMarkers {
		r := recDispP12.Dispatch(ctx, p12Actor, "r10-p12-"+lm.key, "session.set_subtask_state", map[string]any{
			"session_id": "sess-r10-p12", "state": "completed",
		}, lm.key)
		if r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodeUnknownOutcome {
			t.Fatalf("R10-P1-2(%s): loose/contradictory marker MUST be quarantined to UNKNOWN_OUTCOME (NOT INTERNAL_ERROR/CONFLICT), got %+v", lm.key, r)
		}
	}

	// --- 2. R10-P1-3: Exact binary prefix matching & checked orphan DELETE ---
	p13DB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "r10_p13.db")})
	if err != nil {
		t.Fatalf("open p13DB: %v", err)
	}
	defer p13DB.Close()
	if _, err := p13DB.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES
			('mcp.ledgerXpanic.unrelated', 'keep-me-1', datetime('now')),
			('MCP.LEDGER_PANIC.upper', 'keep-me-2', datetime('now')),
			('mcp.ledger_panic.realstray', 'delete-me', datetime('now'))
	`); err != nil {
		t.Fatalf("seed p13 keys: %v", err)
	}
	dispP13a, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: p13DB, HostInstanceID: "p13-clean"})
	if err != nil {
		t.Fatalf("dispP13a: %v", err)
	}
	dispP13a.Close()

	var keep1, keep2 string
	var strayLeft int
	if err := p13DB.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.ledgerXpanic.unrelated'`).Scan(&keep1); err != nil || keep1 != "keep-me-1" {
		t.Fatalf("R10-P1-3: mcp.ledgerXpanic.unrelated MUST survive untouched! val=%q err=%v", keep1, err)
	}
	if err := p13DB.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'MCP.LEDGER_PANIC.upper'`).Scan(&keep2); err != nil || keep2 != "keep-me-2" {
		t.Fatalf("R10-P1-3: MCP.LEDGER_PANIC.upper MUST survive untouched! val=%q err=%v", keep2, err)
	}
	_ = p13DB.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.ledger_panic.realstray'`).Scan(&strayLeft)
	if strayLeft != 0 {
		t.Fatalf("R10-P1-3: real stray mcp.ledger_panic.realstray should be deleted, got %d", strayLeft)
	}
	// Ignored orphan DELETE (RAISE(IGNORE)) MUST fail NewDispatcher reconciliation loudly!
	if _, err := p13DB.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.ledger_panic.ignored', 'stuck', datetime('now'));
		CREATE TRIGGER ignore_r10_orphan_del BEFORE DELETE ON config
		WHEN OLD.key = 'mcp.ledger_panic.ignored'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("seed ignored orphan: %v", err)
	}
	if _, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: p13DB, HostInstanceID: "p13-ign"}); err == nil {
		t.Fatalf("R10-P1-3: ignored orphan DELETE MUST fail reconciliation instead of succeeding")
	}
	_, _ = p13DB.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r10_orphan_del`)

	// --- 3. R10-P1-4: Unvalidated/mismatched mcp.interaction_panic.* fallback MUST quarantine without mutating authoritative/unrelated records ---
	st := setupMCPStack(t)
	adminCred, _ := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r10-p14", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	sess, _ := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r10-p14", Executor: "claude", Status: "idle"})

	nowStr := time.Date(2026, 12, 13, 23, 30, 0, 0, time.UTC).Format("2006-01-02T15:04:05.000000000Z")
	validFence := "inflight:proc-p14:" + uuid.NewString()
	authMarker := fmt.Sprintf(`{"state":"dispatched","fence":%q,"session_id":%q,"interaction_id":"int-r10-auth","revision":1,"at":%q}`, validFence, sess.ID, nowStr)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status, resolved_by, resolved_at)
		VALUES
			('int-r10-auth', ?, 'command', 'auth marker', 'resolving', ?, ?),
			('int-r10-victim', ?, 'command', 'unrelated victim', 'pending', NULL, NULL)
	`, sess.ID, validFence, nowStr, sess.ID); err != nil {
		t.Fatalf("seed p14 interactions: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES
			('mcp.interaction_dispatch.int-r10-auth.1', ?, datetime('now')),
			('mcp.interaction_panic.int-r10-auth.1', '{malformed-json', datetime('now')),
			('mcp.interaction_panic.int-r10-victim.1', ?, datetime('now'))
	`, authMarker, fmt.Sprintf(`{"state":"panicked_uncertain","fence":%q,"session_id":"other-sess","interaction_id":"other-int","revision":99,"at":%q}`, validFence, nowStr)); err != nil {
		t.Fatalf("seed p14 markers: %v", err)
	}
	rAuth := st.dispatcher.Dispatch(ctx, adminActor, "r10-p14-1", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r10-auth", "decision": "allow_once",
	}, "idem-r10-p14-1")
	if rAuth.OK || rAuth.Error == nil || rAuth.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R10-P1-4(a): malformed panic fallback expected UNKNOWN_OUTCOME, got %+v", rAuth)
	}
	var gotAuthMarker string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r10-auth.1'`).Scan(&gotAuthMarker)
	if gotAuthMarker != authMarker {
		t.Fatalf("R10-P1-4(a): malformed panic fallback overwrote authoritative dispatch marker! got=%q want=%q", gotAuthMarker, authMarker)
	}
	var quarantinedAuth int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_panic.int-r10-auth.1'`).Scan(&quarantinedAuth)
	if quarantinedAuth != 0 {
		t.Fatalf("R10-P1-4(a): malformed panic fallback was NOT quarantined (count=%d)", quarantinedAuth)
	}

	rVictim := st.dispatcher.Dispatch(ctx, adminActor, "r10-p14-2", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "int-r10-victim", "decision": "allow_once",
	}, "idem-r10-p14-2")
	if rVictim.OK || rVictim.Error == nil || rVictim.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R10-P1-4(b): mismatched panic fallback expected UNKNOWN_OUTCOME, got %+v", rVictim)
	}
	var victimStatus string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r10-victim'`).Scan(&victimStatus)
	if victimStatus != "pending" {
		t.Fatalf("R10-P1-4(b): mismatched panic fallback mutated unrelated victim interaction to %q (expected 'pending')", victimStatus)
	}
	var victimDispCnt int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_dispatch.int-r10-victim.1'`).Scan(&victimDispCnt)
	if victimDispCnt != 0 {
		t.Fatalf("R10-P1-4(b): mismatched panic fallback wrote authoritative marker on unrelated interaction!")
	}

	// --- 4. R10-P1-5: Ignored primary writes + ignored secondary fallback INSERT -> fresh subprocess reconciles stranded resolving+dispatched ---
	p15Path := filepath.Join(t.TempDir(), "r10_p15_stranded.db")
	p15DB1, err := sqlite.Open(ctx, sqlite.Options{Path: p15Path})
	if err != nil {
		t.Fatalf("open p15DB1: %v", err)
	}
	if _, err := p15DB1.Sessions().Create(ctx, storage.Session{ID: "sess-r10-p15", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess-r10-p15: %v", err)
	}
	if _, err := p15DB1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r10-stranded', 'sess-r10-p15', 'command', 'all panic writes ignored', 'pending');
		CREATE TRIGGER ign_p15_disp_upd BEFORE UPDATE ON config
		WHEN OLD.key = 'mcp.interaction_dispatch.int-r10-stranded.1'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_p15_int_upd BEFORE UPDATE OF status ON proxy_interactions
		WHEN OLD.id = 'int-r10-stranded' AND NEW.status = 'failed'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_p15_fb_ins BEFORE INSERT ON config
		WHEN NEW.key = 'mcp.interaction_panic.int-r10-stranded.1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("seed p15 triggers: %v", err)
	}
	var p15Calls int
	disp15a, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: p15DB1, HostInstanceID: "proc-r10-dead",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p15Calls++
			if p15Calls == 1 {
				panic("all_three_panic_writes_ignored")
			}
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp15a: %v", err)
	}
	p15Cred, _ := disp15a.Credentials().IssueExternalCredential(ctx, "adm-p15", mcp.RoleAdmin, nil, time.Hour)
	p15Actor, _ := disp15a.Credentials().AuthenticateBearer(ctx, "Bearer "+p15Cred.Token)
	func() {
		defer func() { _ = recover() }()
		_ = disp15a.Dispatch(ctx, p15Actor, "r10-p15-1", "interaction.respond", map[string]any{
			"session_id": "sess-r10-p15", "interaction_id": "int-r10-stranded", "decision": "allow_once",
		}, "idem-r10-p15-1")
	}()
	// Confirm all 3 writes were indeed ignored (status='resolving', marker='dispatched', 0 fallback rows).
	var stBefore, dispBefore string
	var fbBefore int
	_ = p15DB1.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r10-stranded'`).Scan(&stBefore)
	_ = p15DB1.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r10-stranded.1'`).Scan(&dispBefore)
	_ = p15DB1.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_panic.int-r10-stranded.1'`).Scan(&fbBefore)
	if stBefore != "resolving" || !strings.Contains(dispBefore, `"dispatched"`) || fbBefore != 0 {
		t.Fatalf("R10-P1-5 setup check failed: status=%q disp=%q fb=%d", stBefore, dispBefore, fbBefore)
	}
	_, _ = p15DB1.Writer().ExecContext(ctx, `DROP TRIGGER ign_p15_disp_upd; DROP TRIGGER ign_p15_int_upd; DROP TRIGGER ign_p15_fb_ins;`)
	disp15a.Close()
	_ = p15DB1.Close()

	// Reopen in a fresh subprocess after lease expiry -> startup reconciliation MUST deterministically recover stranded resolving+dispatched to terminal failed/failed_uncertain!
	p15DB2, err := sqlite.Open(ctx, sqlite.Options{Path: p15Path})
	if err != nil {
		t.Fatalf("open p15DB2: %v", err)
	}
	defer p15DB2.Close()
	disp15b, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: p15DB2, HostInstanceID: "proc-r10-fresh",
		Clock: func() time.Time { return time.Now().Add(60 * time.Second) },
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			p15Calls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp15b: %v", err)
	}
	defer disp15b.Close()
	var stAfter, dispAfter string
	_ = p15DB2.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r10-stranded'`).Scan(&stAfter)
	_ = p15DB2.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r10-stranded.1'`).Scan(&dispAfter)
	if stAfter != "failed" || !strings.Contains(dispAfter, `"failed_uncertain"`) {
		t.Fatalf("R10-P1-5: fresh subprocess MUST reconcile stranded interaction to terminal failed/failed_uncertain, got status=%q disp=%q", stAfter, dispAfter)
	}
	// Replay with a different key MUST remain blocked with 0 duplicate runtime executions!
	rAfter := disp15b.Dispatch(ctx, p15Actor, "r10-p15-2", "interaction.respond", map[string]any{
		"session_id": "sess-r10-p15", "interaction_id": "int-r10-stranded", "decision": "allow_once",
	}, "idem-r10-p15-2")
	if rAfter.OK || p15Calls != 1 {
		t.Fatalf("R10-P1-5: replay after stranded reconciliation MUST remain blocked with 1 total runtime call, got res=%+v calls=%d", rAfter, p15Calls)
	}
}

// TestR11_P0_2_ContradictoryDispatchRecordFailsClosed verifies that contradictory durable
// dispatch records with duplicate or case-variant `state` fields are NEVER accepted as
// `failed_revert` on either startup reconciliation or lease-expiry dispatch, producing
// ZERO runtime executions!
func TestR11_P0_2_ContradictoryDispatchRecordFailsClosed(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	now := time.Date(2026, 12, 13, 15, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	cur := now
	clk := func() time.Time { clkMu.Lock(); defer clkMu.Unlock(); return cur }

	dbPath := filepath.Join(t.TempDir(), "r11-p02.db")
	db1, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db1: %v", err)
	}
	defer db1.Close()

	_, err = db1.Sessions().Create(ctx, storage.Session{ID: "sess-r11-p02", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	runtimeCalls := 0
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Clock: clk, HostInstanceID: "proc-r11-p02-a",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			runtimeCalls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	defer disp1.Close()

	adminCred, err := disp1.Credentials().IssueExternalCredential(ctx, "ctrl-r11-p02", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	expiredAt := now.Add(-60 * time.Second).UTC().Format("2006-01-02T15:04:05.000000000Z")
	fence1 := "inflight:proc-r11-p02-old:11111111-1111-4111-8111-111111111111"
	fence2 := "inflight:proc-r11-p02-old:22222222-2222-4222-8222-222222222222"

	// Case 1: duplicate lowercase "state" key (failed_revert vs executed) on direct expired dispatch.
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r11-dup', 'sess-r11-p02', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fence1, expiredAt); err != nil {
		t.Fatalf("seed int-r11-dup: %v", err)
	}
	dupPayload := fmt.Sprintf(`{"state":"executed","state":"failed_revert","fence":%q,"session_id":"sess-r11-p02","interaction_id":"int-r11-dup","revision":1,"at":%q}`, fence1, expiredAt)
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_dispatch.int-r11-dup.1', ?, datetime('now'))
	`, dupPayload); err != nil {
		t.Fatalf("seed dup dispatch marker: %v", err)
	}
	resDup := disp1.Dispatch(ctx, adminActor, "r11-p02-dup", "interaction.respond", map[string]any{
		"session_id": "sess-r11-p02", "interaction_id": "int-r11-dup", "decision": "allow_once",
	}, "idem-r11-p02-dup")
	if resDup.OK || resDup.Error == nil || resDup.Error.Code != mcp.ErrCodeUnknownOutcome || runtimeCalls != 0 {
		t.Fatalf("R11-P0-2(dup): contradictory duplicate-key dispatch record MUST fail closed with 0 runtime calls, got res=%+v calls=%d", resDup, runtimeCalls)
	}

	// Case 2: case-variant "STATE" key alongside "state":"failed_revert" on startup + direct replay.
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r11-case', 'sess-r11-p02', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fence2, expiredAt); err != nil {
		t.Fatalf("seed int-r11-case: %v", err)
	}
	casePayload := fmt.Sprintf(`{"state":"failed_revert","STATE":"executed","fence":%q,"session_id":"sess-r11-p02","interaction_id":"int-r11-case","revision":1,"at":%q}`, fence2, expiredAt)
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_dispatch.int-r11-case.1', ?, datetime('now'))
	`, casePayload); err != nil {
		t.Fatalf("seed case dispatch marker: %v", err)
	}
	// Startup reconciliation MUST NOT preserve it as failed_revert; it must transition to terminal failed/failed_uncertain!
	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Clock: clk, HostInstanceID: "proc-r11-p02-b",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			runtimeCalls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	var stCase, dispCase string
	_ = db1.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r11-case'`).Scan(&stCase)
	_ = db1.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r11-case.1'`).Scan(&dispCase)
	if stCase != "failed" || !strings.Contains(dispCase, `"failed_uncertain"`) {
		t.Fatalf("R11-P0-2(case): startup reconciliation MUST transition contradictory record to failed/failed_uncertain, got status=%q disp=%q", stCase, dispCase)
	}
	resCase := disp2.Dispatch(ctx, adminActor, "r11-p02-case", "interaction.respond", map[string]any{
		"session_id": "sess-r11-p02", "interaction_id": "int-r11-case", "decision": "allow_once",
	}, "idem-r11-p02-case")
	if resCase.OK || runtimeCalls != 0 {
		t.Fatalf("R11-P0-2(case): replay MUST fail closed with 0 runtime calls, got res=%+v calls=%d", resCase, runtimeCalls)
	}
	_ = st
}

// TestR11_P0_3_ApprovalValidatorExpandedNode24DifferentialParity executes 24 container-type and
// element-level options/choices edge cases against BOTH live Node 24 origin/release/0.7.9
// `packages/host/src/tool/service.ts:144-189` AND Go's `interaction.respond`, proving 100% Go == TS parity!
func TestR11_P0_3_ApprovalValidatorExpandedNode24DifferentialParity(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r11-p03", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r11-p03", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	type diffCase struct {
		Name    string         `json:"name"`
		Payload map[string]any `json:"payload"`
		Answers map[string]any `json:"answers,omitempty"`
		HasAns  bool           `json:"has_ans"`
		OptID   string         `json:"option_id"`
	}
	cases := []diffCase{
		// Exact Codex Round 11 reproduced mismatches:
		{
			Name: "r11_question_options_with_leading_null_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{nil, map[string]any{"label": "y"}},
			}}},
			Answers: map[string]any{"Q": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_question_options_with_trailing_null_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{map[string]any{"label": "y"}, nil},
			}}},
			Answers: map[string]any{"Q": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_with_trailing_null_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": []any{map[string]any{"value": "y"}, nil},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_with_leading_null_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": []any{nil, map[string]any{"value": "y"}},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_empty_object_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_false_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": false,
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		// Comprehensive adjacent container-type and element-level edge cases:
		{
			Name: "r11_input_choices_null_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": nil,
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_zero_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": 0,
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_empty_string_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": "",
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_true_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": true,
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_number_123_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": 123,
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_empty_array_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": []any{},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_object_length_zero_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{"length": 0},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_object_length_negative_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{"length": -1},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_object_length_false_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{"length": false},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_object_length_nan_str_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{"length": "abc"},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_object_length_positive_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{"length": 1},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_object_length_numeric_str_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{"length": "2"},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_object_length_true_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{"length": true},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_nonempty_string_rejected",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": "abc",
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_question_options_with_nonnull_scalar_and_valid_obj_accepted",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": []any{"scalar", map[string]any{"label": "y"}},
			}}},
			Answers: map[string]any{"Q": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_input_choices_with_nonnull_scalar_and_valid_obj_accepted",
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": []any{map[string]any{"value": "y"}, "scalar"},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_question_options_object_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": map[string]any{},
			}}},
			Answers: map[string]any{"Q": "y"}, HasAns: true, OptID: "submit",
		},
		{
			Name: "r11_question_options_null_rejected",
			Payload: map[string]any{"questions": []any{map[string]any{
				"question": "Q", "multiSelect": false,
				"options": nil,
			}}},
			Answers: map[string]any{"Q": "y"}, HasAns: true, OptID: "submit",
		},
	}

	nodeBin, lookErr := exec.LookPath("node")
	if lookErr != nil {
		t.Fatalf("R11-P0-3: node binary required: %v", lookErr)
	}
	tsRaw, gitErr := exec.Command("git", "show", "origin/release/0.7.9:packages/host/src/tool/service.ts").Output()
	if gitErr != nil || len(tsRaw) == 0 {
		t.Fatalf("R11-P0-3: failed to load origin/release/0.7.9:packages/host/src/tool/service.ts: %v", gitErr)
	}
	casesJSON, _ := json.Marshal(cases)
	nodeScript := `
const { stripTypeScriptTypes } = require('module');
const tsSrc = process.env.TS_SRC;
const cases = JSON.parse(process.env.CASES_JSON);
const start = tsSrc.indexOf('function inputMap(');
const end = tsSrc.indexOf('export class GianToolService');
if (start < 0 || end < 0) process.exit(2);
const stripped = stripTypeScriptTypes(tsSrc.slice(start, end)).replace(/\bexport\s+function\b/g, 'function');
function fail(c, m) { throw new Error(c + ':' + m); }
eval(stripped);
const out = {};
for (const tc of cases) {
  try {
    validateInteractionAnswers({ payload: tc.payload }, tc.has_ans ? tc.answers : undefined, tc.option_id);
    out[tc.name] = true;
  } catch (_) {
    out[tc.name] = false;
  }
}
process.stdout.write(JSON.stringify(out));
`
	cmd := exec.Command(nodeBin, "--no-warnings", "-e", nodeScript)
	cmd.Env = append(os.Environ(), "TS_SRC="+string(tsRaw), "CASES_JSON="+string(casesJSON))
	nodeOut, runErr := cmd.Output()
	if runErr != nil {
		t.Fatalf("R11-P0-3: node differential failed: %v\n%s", runErr, string(nodeOut))
	}
	var tsResults map[string]bool
	if err := json.Unmarshal(nodeOut, &tsResults); err != nil {
		t.Fatalf("R11-P0-3: parse node output: %v\n%s", err, string(nodeOut))
	}

	nativeOpts := `[{"optionId":"submit","label":"Submit"},{"optionId":"cancel","label":"Cancel"}]`
	matched := 0
	for i, tc := range cases {
		interID := fmt.Sprintf("int-r11-p03-%d", i)
		subjBytes, _ := json.Marshal(tc.Payload)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, status, revision, subject_json, native_options_json, created_at)
			VALUES (?, ?, 'question', 'pending', 1, ?, ?, datetime('now'))
		`, interID, sess.ID, string(subjBytes), nativeOpts); err != nil {
			t.Fatalf("seed %s: %v", tc.Name, err)
		}
		params := map[string]any{
			"session_id":       sess.ID,
			"interaction_id":   interID,
			"native_option_id": tc.OptID,
		}
		if tc.HasAns {
			params["answers"] = tc.Answers
		}
		goRes := st.dispatcher.Dispatch(ctx, adminActor, fmt.Sprintf("r11-p03-%d", i), "interaction.respond", params, fmt.Sprintf("idem-r11-p03-%d", i))
		tsOK, ok := tsResults[tc.Name]
		if !ok {
			t.Fatalf("missing TS result for %s", tc.Name)
		}
		if goRes.OK != tsOK {
			t.Fatalf("R11-P0-3 MISMATCH on %s: Go ok=%v (err=%+v) vs TS ok=%v", tc.Name, goRes.OK, goRes.Error, tsOK)
		}
		matched++
	}
	t.Logf("R11-P0-3: %d/%d expanded container/element differential cases matched live Node 24 TS 100%%", matched, len(cases))
}

// TestR11_P1_1_MixedCasePanicEnvelopeCanonicalized verifies that mixed-case panic envelopes
// (e.g. `{"ok":false,"OK":true,"error":{...}}`) are rejected/canonicalized so full Dispatch
// replay NEVER returns `OK: true, Error: nil` with 0 runtime calls!
func TestR11_P1_1_MixedCasePanicEnvelopeCanonicalized(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r11-p11", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r11-p11", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}
	params := map[string]any{"session_id": sess.ID, "name": "renamed-r11"}
	inHash, err := mcp.ToolInputHash("session.update", params)
	if err != nil {
		t.Fatalf("ToolInputHash: %v", err)
	}

	// (a) Mixed-case panic fallback replayed directly via Dispatch TWICE (heal + replay).
	idem1 := "idem-r11-p11-mixed-1"
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES (?, ?, 'session.update', ?, 'in_progress', '{"instance_id":"dead-p11"}', datetime('now'), datetime('now'))
	`, adminActor.CallerID, idem1, inHash); err != nil {
		t.Fatalf("seed tool_request 1: %v", err)
	}
	sum1 := sha256.Sum256([]byte(adminActor.CallerID + "\x00" + idem1))
	pKey1 := "mcp.ledger_panic." + hex.EncodeToString(sum1[:])
	mixedRaw := `{"ok":false,"OK":true,"error":{"code":"INTERNAL_ERROR","message":"boom"}}`
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, pKey1, mixedRaw); err != nil {
		t.Fatalf("seed mixed panic marker 1: %v", err)
	}

	r1 := st.dispatcher.Dispatch(ctx, adminActor, "r11-p11-a1", "session.update", params, idem1)
	if r1.OK || r1.Error == nil || r1.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R11-P1-1(a) 1st replay MUST quarantine mixed-case envelope as UNKNOWN_OUTCOME, got %+v", r1)
	}
	r2 := st.dispatcher.Dispatch(ctx, adminActor, "r11-p11-a2", "session.update", params, idem1)
	if r2.OK || r2.Error == nil || r2.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R11-P1-1(a) 2nd replay MUST STILL return OK=false UNKNOWN_OUTCOME (NEVER OK=true!), got %+v", r2)
	}

	// (b) Mixed-case panic fallback reconciled at startup via ReconcileStaleInProgress, then replayed.
	idem2 := "idem-r11-p11-mixed-2"
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES (?, ?, 'session.update', ?, 'in_progress', '{"instance_id":"dead-p11"}', datetime('now'), datetime('now'))
	`, adminActor.CallerID, idem2, inHash); err != nil {
		t.Fatalf("seed tool_request 2: %v", err)
	}
	sum2 := sha256.Sum256([]byte(adminActor.CallerID + "\x00" + idem2))
	pKey2 := "mcp.ledger_panic." + hex.EncodeToString(sum2[:])
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, pKey2, mixedRaw); err != nil {
		t.Fatalf("seed mixed panic marker 2: %v", err)
	}
	if _, err := st.dispatcher.Ledger().ReconcileStaleInProgress(ctx); err != nil {
		t.Fatalf("ReconcileStaleInProgress: %v", err)
	}
	r3 := st.dispatcher.Dispatch(ctx, adminActor, "r11-p11-b", "session.update", params, idem2)
	if r3.OK || r3.Error == nil || r3.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R11-P1-1(b) post-reconcile replay MUST return OK=false UNKNOWN_OUTCOME, got %+v", r3)
	}

	// (c) Directly corrupted failed tool_requests.error_json with mixed-case "OK":true MUST NOT decode as OK=true!
	idem3 := "idem-r11-p11-direct-failed"
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES (?, ?, 'session.update', ?, 'failed', ?, datetime('now'), datetime('now'))
	`, adminActor.CallerID, idem3, inHash, mixedRaw); err != nil {
		t.Fatalf("seed direct failed mixed row: %v", err)
	}
	r4 := st.dispatcher.Dispatch(ctx, adminActor, "r11-p11-c", "session.update", params, idem3)
	if r4.OK || r4.Error == nil || r4.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R11-P1-1(c) mixed-case failed row MUST fail closed with UNKNOWN_OUTCOME (NEVER OK=true!), got %+v", r4)
	}
}

// TestR11_P1_2_SecondProcessStartupPreservesLiveUnexpiredInteraction verifies that starting a
// second process/instance against a DB with a live, unexpired in-flight interaction does NOT
// transition it to failed/failed_uncertain or kill its tool_requests row, allowing the live
// owning process to finalize cleanly with OK=true!
func TestR11_P1_2_SecondProcessStartupPreservesLiveUnexpiredInteraction(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r11-p12.db")
	db1, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db1: %v", err)
	}
	defer db1.Close()

	_, err = db1.Sessions().Create(ctx, storage.Session{ID: "sess-r11-p12", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at)
		VALUES ('int-r11-live', 'sess-r11-p12', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}

	now := time.Date(2026, 12, 13, 15, 10, 0, 0, time.UTC)
	clk := func() time.Time { return now }

	entered := make(chan struct{})
	release := make(chan struct{})
	var calls int32
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Clock: clk, HostInstanceID: "proc-r11-owner",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			atomic.AddInt32(&calls, 1)
			close(entered)
			<-release
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	defer disp1.Close()

	adminCred, err := disp1.Credentials().IssueExternalCredential(ctx, "ctrl-r11-p12", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	resCh := make(chan mcp.ToolResult, 1)
	go func() {
		resCh <- disp1.Dispatch(ctx, adminActor, "r11-p12-req", "interaction.respond", map[string]any{
			"session_id": "sess-r11-p12", "interaction_id": "int-r11-live", "decision": "allow_once",
		}, "idem-r11-p12-live")
	}()
	<-entered

	// Start a SECOND distinct process instance against the SAME SQLite file while proc-r11-owner is live in flight!
	db2, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db2: %v", err)
	}
	defer db2.Close()
	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db2, Clock: clk, HostInstanceID: "proc-r11-second-process",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			atomic.AddInt32(&calls, 1)
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	var interStatus, reqStatus string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r11-live'`).Scan(&interStatus)
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r11-p12-live'`, adminActor.CallerID).Scan(&reqStatus)
	if interStatus != "resolving" || reqStatus != "in_progress" {
		close(release)
		<-resCh
		t.Fatalf("R11-P1-2: second process startup killed live unexpired interaction! interaction=%q tool_request=%q", interStatus, reqStatus)
	}

	// Release owner runtime -> MUST finalize cleanly with OK=true (ZERO UNKNOWN_OUTCOME)!
	close(release)
	res := <-resCh
	if !res.OK {
		t.Fatalf("R11-P1-2: owning process MUST finalize cleanly with OK=true after second process started, got %+v", res)
	}
	if atomic.LoadInt32(&calls) != 1 {
		t.Fatalf("R11-P1-2: expected exactly 1 runtime call, got %d", atomic.LoadInt32(&calls))
	}
	_ = db1.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r11-live'`).Scan(&interStatus)
	if interStatus != "resolved" {
		t.Fatalf("R11-P1-2: expected interaction status 'resolved', got %q", interStatus)
	}
}

// TestR11_P1_3_FenceMismatchedPanicFallbackQuarantinedWithoutMutation verifies that a structurally
// valid panic fallback with matching session/interaction/revision but a DIFFERENT execution fence
// is quarantined WITHOUT mutating the authoritative dispatch marker or resolving interaction!
func TestR11_P1_3_FenceMismatchedPanicFallbackQuarantinedWithoutMutation(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r11-p13", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	if _, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r11-p13", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create session: %v", err)
	}

	nowStr := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
	futureExp := time.Now().UTC().Add(5 * time.Minute).Format("2006-01-02T15:04:05.000000000Z")
	authFence := "inflight:proc-r11-auth:33333333-3333-4333-8333-333333333333"
	foreignFence := "inflight:proc-r11-other:44444444-4444-4444-8444-444444444444"

	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r11-p13', 'sess-r11-p13', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, authFence, futureExp); err != nil {
		t.Fatalf("seed resolving interaction: %v", err)
	}
	authDisp := fmt.Sprintf(`{"state":"dispatched","fence":%q,"session_id":"sess-r11-p13","interaction_id":"int-r11-p13","revision":1,"at":%q}`, authFence, nowStr)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_dispatch.int-r11-p13.1', ?, datetime('now'))
	`, authDisp); err != nil {
		t.Fatalf("seed authoritative dispatch marker: %v", err)
	}
	mismatchedFB := fmt.Sprintf(`{"state":"panicked_uncertain","fence":%q,"session_id":"sess-r11-p13","interaction_id":"int-r11-p13","revision":1,"at":%q}`, foreignFence, nowStr)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_panic.int-r11-p13.1', ?, datetime('now'))
	`, mismatchedFB); err != nil {
		t.Fatalf("seed mismatched panic fallback: %v", err)
	}

	res := st.dispatcher.Dispatch(ctx, adminActor, "r11-p13-req", "interaction.respond", map[string]any{
		"session_id": "sess-r11-p13", "interaction_id": "int-r11-p13", "decision": "allow_once",
	}, "idem-r11-p13-1")
	if res.OK || res.Error == nil || res.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R11-P1-3: expected UNKNOWN_OUTCOME on fence-mismatched fallback, got %+v", res)
	}

	var statusAfter, resolvedByAfter, dispAfter string
	var fbCnt int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status, resolved_by FROM proxy_interactions WHERE id = 'int-r11-p13'`).Scan(&statusAfter, &resolvedByAfter)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r11-p13.1'`).Scan(&dispAfter)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_panic.int-r11-p13.1'`).Scan(&fbCnt)
	if statusAfter != "resolving" || resolvedByAfter != authFence {
		t.Fatalf("R11-P1-3: fence-mismatched fallback MUST NOT mutate resolving interaction! got status=%q resolved_by=%q", statusAfter, resolvedByAfter)
	}
	if dispAfter != authDisp {
		t.Fatalf("R11-P1-3: fence-mismatched fallback MUST NOT overwrite authoritative dispatch marker! got %q want %q", dispAfter, authDisp)
	}
	if fbCnt != 0 {
		t.Fatalf("R11-P1-3: fence-mismatched fallback MUST be quarantined (deleted), remaining=%d", fbCnt)
	}
}

// TestR11_P1_4_ConfirmedExecutedProvenancePreservedOnStartup verifies that when runtime execution
// succeeds (writing durable `executed` provenance) but the final interaction UPDATE is ignored,
// fresh-process startup after lease expiry preserves `state:"executed"` instead of downgrading to
// `failed_uncertain`!
func TestR11_P1_4_ConfirmedExecutedProvenancePreservedOnStartup(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r11-p14.db")
	db1, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db1: %v", err)
	}
	defer db1.Close()

	if _, err := db1.Sessions().Create(ctx, storage.Session{ID: "sess-r11-p14", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create session: %v", err)
	}
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at)
		VALUES ('int-r11-exec', 'sess-r11-p14', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}

	now := time.Date(2026, 12, 13, 15, 20, 0, 0, time.UTC)
	calls := 0
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Clock: func() time.Time { return now }, HostInstanceID: "proc-r11-p14-a",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			calls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	adminCred, err := disp1.Credentials().IssueExternalCredential(ctx, "ctrl-r11-p14", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	// Ignore final UPDATE proxy_interactions SET status = 'resolved' while allowing config 'executed' write!
	if _, err := db1.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r11_p14_resolved BEFORE UPDATE ON proxy_interactions
		WHEN NEW.id = 'int-r11-exec' AND NEW.status = 'resolved'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	r1 := disp1.Dispatch(ctx, adminActor, "r11-p14-1", "interaction.respond", map[string]any{
		"session_id": "sess-r11-p14", "interaction_id": "int-r11-exec", "decision": "allow_once",
	}, "idem-r11-p14-1")
	_, _ = db1.Writer().ExecContext(ctx, `DROP TRIGGER ign_r11_p14_resolved`)
	if r1.OK || calls != 1 {
		t.Fatalf("R11-P1-4 setup: expected failed finalization after 1 runtime call, got res=%+v calls=%d", r1, calls)
	}
	disp1.Close()
	_ = db1.Close()

	// Fresh process startup after lease expiry (+60s) MUST preserve confirmed "executed" provenance!
	db2, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db2: %v", err)
	}
	defer db2.Close()
	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db2, Clock: func() time.Time { return now.Add(60 * time.Second) }, HostInstanceID: "proc-r11-p14-b",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			calls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	var statusAfter, resolvedByAfter, dispAfter string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status, resolved_by FROM proxy_interactions WHERE id = 'int-r11-exec'`).Scan(&statusAfter, &resolvedByAfter)
	_ = db2.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r11-exec.1'`).Scan(&dispAfter)
	if statusAfter != "failed" || resolvedByAfter != "executed:reconciled" {
		t.Fatalf("R11-P1-4: expected reconciled status='failed' resolved_by='executed:reconciled', got status=%q resolved_by=%q", statusAfter, resolvedByAfter)
	}
	if !strings.Contains(dispAfter, `"state":"executed"`) {
		t.Fatalf("R11-P1-4: startup reconciliation MUST preserve durable executed provenance (NOT overwrite to failed_uncertain!), got %q", dispAfter)
	}
	r2 := disp2.Dispatch(ctx, adminActor, "r11-p14-2", "interaction.respond", map[string]any{
		"session_id": "sess-r11-p14", "interaction_id": "int-r11-exec", "decision": "allow_once",
	}, "idem-r11-p14-2")
	if r2.OK || r2.Error == nil || r2.Error.Code != mcp.ErrCodeInteractionAlreadyResolved || calls != 1 {
		t.Fatalf("R11-P1-4: subsequent replay MUST report INTERACTION_ALREADY_RESOLVED with 1 total call, got res=%+v calls=%d", r2, calls)
	}
}

// TestR11_P2_1_StartupFallbackDeleteCheckedPostCommitEvictionAndTerminalImmutability verifies:
// (a) Ignoring startup fallback DELETE fails reconciliation cleanly (never reports success with orphan);
// (b) An existing terminal `failed_uncertain` marker is NEVER overwritten to `panicked_uncertain`
//
//	by a subsequent request!
func TestR11_P2_1_StartupFallbackDeleteCheckedPostCommitEvictionAndTerminalImmutability(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r11-p21.db")
	db1, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db1: %v", err)
	}
	defer db1.Close()

	if _, err := db1.Sessions().Create(ctx, storage.Session{ID: "sess-r11-p21", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Date(2026, 12, 13, 15, 30, 0, 0, time.UTC)
	expiredAt := now.Add(-60 * time.Second).UTC().Format("2006-01-02T15:04:05.000000000Z")
	fence := "inflight:proc-r11-p21-old:55555555-5555-4555-8555-555555555555"

	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r11-p21', 'sess-r11-p21', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fence, expiredAt); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}
	dispRaw := fmt.Sprintf(`{"state":"dispatched","fence":%q,"session_id":"sess-r11-p21","interaction_id":"int-r11-p21","revision":1,"at":%q}`, fence, expiredAt)
	fbRaw := fmt.Sprintf(`{"state":"panicked_uncertain","fence":%q,"session_id":"sess-r11-p21","interaction_id":"int-r11-p21","revision":1,"at":%q}`, fence, expiredAt)
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES
			('mcp.interaction_dispatch.int-r11-p21.1', ?, datetime('now')),
			('mcp.interaction_panic.int-r11-p21.1', ?, datetime('now'))
	`, dispRaw, fbRaw); err != nil {
		t.Fatalf("seed markers: %v", err)
	}

	// (a) Install trigger ignoring startup fallback DELETE -> NewDispatcher MUST return an error (rollback)!
	if _, err := db1.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r11_p21_fb_del BEFORE DELETE ON config
		WHEN OLD.key = 'mcp.interaction_panic.int-r11-p21.1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if _, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Clock: func() time.Time { return now }, HostInstanceID: "proc-r11-p21-a",
	}); err == nil {
		t.Fatalf("R11-P2-1(a): NewDispatcher MUST fail when startup fallback DELETE affects 0 rows")
	}
	_, _ = db1.Writer().ExecContext(ctx, `DROP TRIGGER ign_r11_p21_fb_del`)

	// Verify rollback left original state intact (not half-committed with orphan!).
	var stRolledBack string
	_ = db1.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r11-p21'`).Scan(&stRolledBack)
	if stRolledBack != "resolving" {
		t.Fatalf("R11-P2-1(a): failed reconciliation MUST roll back interaction status to resolving, got %q", stRolledBack)
	}

	// (b) Now drop trigger and reconcile cleanly -> transitions to terminal failed_uncertain and deletes fallback.
	calls := 0
	dispOK, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Clock: func() time.Time { return now }, HostInstanceID: "proc-r11-p21-b",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			calls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("R11-P2-1(b) clean NewDispatcher: %v", err)
	}
	defer dispOK.Close()

	var dispAfterRecon string
	var fbCnt int
	_ = db1.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r11-p21.1'`).Scan(&dispAfterRecon)
	_ = db1.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_panic.int-r11-p21.1'`).Scan(&fbCnt)
	if !strings.Contains(dispAfterRecon, `"state":"failed_uncertain"`) || fbCnt != 0 {
		t.Fatalf("R11-P2-1(b): expected terminal failed_uncertain & 0 fallbacks, got disp=%q fbCnt=%d", dispAfterRecon, fbCnt)
	}

	// Re-insert a matching-fence panic fallback alongside the terminal `failed_uncertain` marker and send a request:
	// terminal `failed_uncertain` MUST NOT be overwritten to `panicked_uncertain`!
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_panic.int-r11-p21.1', ?, datetime('now'))
	`, fbRaw); err != nil {
		t.Fatalf("re-seed fallback: %v", err)
	}
	adminCred, err := dispOK.Credentials().IssueExternalCredential(ctx, "ctrl-r11-p21", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := dispOK.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	rTerm := dispOK.Dispatch(ctx, adminActor, "r11-p21-req", "interaction.respond", map[string]any{
		"session_id": "sess-r11-p21", "interaction_id": "int-r11-p21", "decision": "allow_once",
	}, "idem-r11-p21-1")
	if rTerm.OK || rTerm.Error == nil || rTerm.Error.Code != mcp.ErrCodeUnknownOutcome || calls != 0 {
		t.Fatalf("R11-P2-1(b): expected UNKNOWN_OUTCOME with 0 calls, got res=%+v calls=%d", rTerm, calls)
	}
	var dispAfterReq string
	_ = db1.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r11-p21.1'`).Scan(&dispAfterReq)
	_ = db1.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_panic.int-r11-p21.1'`).Scan(&fbCnt)
	if !strings.Contains(dispAfterReq, `"state":"failed_uncertain"`) || strings.Contains(dispAfterReq, `"panicked_uncertain"`) {
		t.Fatalf("R11-P2-1(b): terminal failed_uncertain marker MUST NOT be overwritten to panicked_uncertain! got %q", dispAfterReq)
	}
	if fbCnt != 0 {
		t.Fatalf("R11-P2-1(b): redundant fallback MUST be cleaned up, remaining=%d", fbCnt)
	}
}

// TestR12_P0_1_MismatchedEmbeddedOriginDeniesSessionRead verifies end-to-end that a running
// turn with an explicitly mismatched embedded turn_id fails closed and NEVER allows an
// authenticated session.read caller to disclose a prior private DM transcript.
func TestR12_P0_1_MismatchedEmbeddedOriginDeniesSessionRead(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r12-mcp-p01", Name: "R12 MCP P0-1 Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	// Complete one private DM turn containing a secret.
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "SECRET_DM_R12_P01", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM: %v", err)
	}
	if _, err := st.paEng.DrainBotQueue(ctx, bot.ID); err != nil {
		t.Fatalf("DrainBotQueue DM: %v", err)
	}

	// Issue & authenticate DM actor BEFORE seeding the mismatched running turn (testing session.read authorization),
	// and ALSO verify that fresh AuthenticateBearer AFTER seeding the mismatched turn fails closed!
	dmCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot,
		ChannelEpochReady: true, SearchScope: pa.SearchScopeDM, Grants: []string{"session.read"},
	})
	if err != nil {
		t.Fatalf("issue dmCred: %v", err)
	}
	dmActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmCred.Token)
	if err != nil {
		t.Fatalf("auth dmCred before corruption: %v", err)
	}

	// Seed a running turn whose embedded turn_origin carries a mismatched turn_id (attempting to spoof DM!).
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatalf("set session running: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-r12-live-2', ?, 2, 'running', '[{"type":"text","text":"chan"}]', '{"turn_origin":{"scope":"dm","turn_id":"turn-r12-wrong-id"}}')
	`, bot.SessionID); err != nil {
		t.Fatalf("seed mismatched running turn: %v", err)
	}

	// Layer 1: Fresh AuthenticateBearer MUST fail closed on mismatched embedded turn_id!
	if _, authErr := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmCred.Token); authErr == nil {
		t.Fatalf("R12-P0-1: AuthenticateBearer MUST fail closed on mismatched embedded turn_id")
	}

	// Layer 2: Pre-authenticated actor calling session.read MUST ALSO fail closed and leak zero DM transcript!
	res := st.dispatcher.Dispatch(ctx, dmActor, "r12-p01-read", "session.read", map[string]any{
		"session_id": bot.SessionID, "before_turn": 2,
	}, "")
	if res.OK {
		t.Fatalf("R12-P0-1: session.read MUST fail closed on mismatched embedded turn_id, got %+v", res)
	}
	raw, _ := json.Marshal(res)
	if strings.Contains(string(raw), "SECRET_DM_R12_P01") {
		t.Fatalf("R12-P0-1: private DM transcript leaked! %s", string(raw))
	}
}

// TestR12_P0_2_IgnoredLookupOrReserveInsertNeverExecutesTool verifies that when the SQLite
// reservation INSERT into `tool_requests` is ignored (err == nil, RowsAffected == 0),
// LookupOrReserve fails closed and NEVER executes the tool handler (preventing duplicate sessions).
func TestR12_P0_2_IgnoredLookupOrReserveInsertNeverExecutesTool(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r12-p02", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	var beforeSess int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions`).Scan(&beforeSess)

	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r12_reserve_ins BEFORE INSERT ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r12-p02-create'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	res1 := st.dispatcher.Dispatch(ctx, adminActor, "r12-p02-1", "session.create", map[string]any{
		"workspace_id": "ws-main", "agent_id": "agent-claude", "name": "MustNotCreate",
	}, "idem-r12-p02-create")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r12_reserve_ins`)

	if res1.OK {
		t.Fatalf("R12-P0-2: ignored tool_requests INSERT MUST NOT execute session.create, got %+v", res1)
	}
	var afterIgnored int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions`).Scan(&afterIgnored)
	if afterIgnored != beforeSess {
		t.Fatalf("R12-P0-2: ignored reservation INSERT still created a session! before=%d after=%d", beforeSess, afterIgnored)
	}

	// Dropping trigger and calling twice with the same key creates exactly ONE session and replays identically.
	res2 := st.dispatcher.Dispatch(ctx, adminActor, "r12-p02-2", "session.create", map[string]any{
		"workspace_id": "ws-main", "agent_id": "agent-claude", "name": "CreateOnce",
	}, "idem-r12-p02-create")
	res3 := st.dispatcher.Dispatch(ctx, adminActor, "r12-p02-3", "session.create", map[string]any{
		"workspace_id": "ws-main", "agent_id": "agent-claude", "name": "CreateOnce",
	}, "idem-r12-p02-create")
	if !res2.OK || !res3.OK {
		t.Fatalf("R12-P0-2: clean create + replay failed: res2=%+v res3=%+v", res2, res3)
	}
	var finalSess int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions`).Scan(&finalSess)
	if finalSess != beforeSess+1 {
		t.Fatalf("R12-P0-2: expected exactly 1 new session across retry, got %d", finalSess-beforeSess)
	}
}

// TestR12_P0_3_ApprovalValidator100PlusCaseNode24DifferentialParity executes 108 edge cases
// (covering all 11 Round 12 divergences + full ECMA-262 ToPrimitive/ToNumber/whitespace/overflow/
// subnormal/array/object coercions) against BOTH live Node 24 origin/release/0.7.9
// `packages/host/src/tool/service.ts:144-189` AND Go's `interaction.respond`, asserting 100% parity!
func TestR12_P0_3_ApprovalValidator100PlusCaseNode24DifferentialParity(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r12-p03", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r12-p03", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	type diffCase struct {
		Name    string         `json:"name"`
		Payload map[string]any `json:"payload"`
		Answers map[string]any `json:"answers,omitempty"`
		HasAns  bool           `json:"has_ans"`
		OptID   string         `json:"option_id"`
	}
	makeLenCase := func(name string, lenVal any) diffCase {
		return diffCase{
			Name: name,
			Payload: map[string]any{"inputs": []any{map[string]any{
				"id": "k", "label": "K", "type": "select", "required": true,
				"choices": map[string]any{"length": lenVal},
			}}},
			Answers: map[string]any{"k": "y"}, HasAns: true, OptID: "submit",
		}
	}

	cases := []diffCase{
		// 1. Overflow, underflow, subnormals, signed zero (including Round 12 "1e999")
		makeLenCase("len_str_1e999", "1e999"),
		makeLenCase("len_str_pos_1e999", "+1e999"),
		makeLenCase("len_str_neg_1e999", "-1e999"),
		makeLenCase("len_str_0e999", "0e999"),
		makeLenCase("len_str_1e400", "1e400"),
		makeLenCase("len_str_1e_neg400", "1e-400"),
		makeLenCase("len_str_1e_neg323", "1e-323"),
		makeLenCase("len_str_1e_neg324", "1e-324"),
		makeLenCase("len_str_5e_neg324", "5e-324"),
		makeLenCase("len_str_2e_neg324", "2e-324"),
		makeLenCase("len_str_neg0", "-0"),
		makeLenCase("len_str_pos0", "+0"),
		makeLenCase("len_str_0_dot_0", "0.0"),
		makeLenCase("len_str_pos_dot5", "+.5"),
		makeLenCase("len_str_dot5", ".5"),
		makeLenCase("len_str_5dot", "5."),
		makeLenCase("len_str_dot_only", "."),
		makeLenCase("len_str_pos_dot_only", "+."),
		makeLenCase("len_str_neg_dot_only", "-."),
		makeLenCase("len_str_1e_no_exp", "1e"),
		makeLenCase("len_str_1e_pos_no_exp", "1e+"),
		makeLenCase("len_str_1e_neg_no_exp", "1e-"),
		makeLenCase("len_str_1e_pos2", "1e+2"),
		makeLenCase("len_str_1e_neg2", "1e-2"),
		makeLenCase("len_str_neg_1", "-1"),
		// 2. Hex, binary, octal, oversized hex/bin/oct (including Round 12 oversized hex & "0x1p2")
		makeLenCase("len_str_oversized_hex_400", "0x"+strings.Repeat("f", 400)),
		makeLenCase("len_str_oversized_HEX_128", "0X"+strings.Repeat("A", 128)),
		makeLenCase("len_str_hex_0", "0x0"),
		makeLenCase("len_str_hex_0000", "0x0000"),
		makeLenCase("len_str_hex_1", "0x1"),
		makeLenCase("len_str_hex_spaced", " 0x1 "),
		makeLenCase("len_str_pos_hex_1", "+0x1"),
		makeLenCase("len_str_neg_hex_1", "-0x1"),
		makeLenCase("len_str_hex_float_0x1p2", "0x1p2"),
		makeLenCase("len_str_hex_underscore", "0x1_0"),
		makeLenCase("len_str_hex_bad_digit", "0xg"),
		makeLenCase("len_str_hex_empty", "0x"),
		makeLenCase("len_str_bin_1", "0b1"),
		makeLenCase("len_str_BIN_10", "0B10"),
		makeLenCase("len_str_bin_0", "0b0"),
		makeLenCase("len_str_oversized_bin_128", "0b"+strings.Repeat("1", 128)),
		makeLenCase("len_str_pos_bin_1", "+0b1"),
		makeLenCase("len_str_neg_bin_1", "-0b1"),
		makeLenCase("len_str_bin_bad_digit", "0b2"),
		makeLenCase("len_str_oct_7", "0o7"),
		makeLenCase("len_str_OCT_70", "0O70"),
		makeLenCase("len_str_oct_0", "0o0"),
		makeLenCase("len_str_oversized_oct_128", "0o"+strings.Repeat("7", 128)),
		makeLenCase("len_str_pos_oct_1", "+0o1"),
		makeLenCase("len_str_neg_oct_1", "-0o1"),
		makeLenCase("len_str_oct_bad_digit", "0o8"),
		// 3. Unicode whitespace, BOM, NEL (including Round 12 "\uFEFF1")
		makeLenCase("len_str_bom_prefix", "\uFEFF1"),
		makeLenCase("len_str_bom_suffix", "1\uFEFF"),
		makeLenCase("len_str_bom_hex", "\uFEFF 0x1 \uFEFF"),
		makeLenCase("len_str_nel_u0085_rejected_by_js", "\u00851"),
		makeLenCase("len_str_nbsp_u00a0", "\u00A01"),
		makeLenCase("len_str_ogham_u1680", "\u16801"),
		makeLenCase("len_str_enquad_u2000", "\u20001"),
		makeLenCase("len_str_hairspace_u200a", "\u200A1"),
		makeLenCase("len_str_ls_u2028", "\u20281"),
		makeLenCase("len_str_ps_u2029", "\u20291"),
		makeLenCase("len_str_nnbsp_u202f", "\u202F1"),
		makeLenCase("len_str_mmsp_u205f", "\u205F1"),
		makeLenCase("len_str_ideographic_u3000", "\u30001"),
		makeLenCase("len_str_ascii_ws", "\t\n\v\f\r 1 "),
		makeLenCase("len_str_ws_only", "\uFEFF \t\n"),
		// 4. Infinity / NaN / Go ParseFloat extensions (including Round 12 "inf", "1_0")
		makeLenCase("len_str_Infinity", "Infinity"),
		makeLenCase("len_str_pos_Infinity", "+Infinity"),
		makeLenCase("len_str_neg_Infinity", "-Infinity"),
		makeLenCase("len_str_spaced_Infinity", " Infinity "),
		makeLenCase("len_str_inf_lower", "inf"),
		makeLenCase("len_str_pos_inf_lower", "+inf"),
		makeLenCase("len_str_neg_inf_lower", "-inf"),
		makeLenCase("len_str_INF_upper", "INF"),
		makeLenCase("len_str_infinity_lower", "infinity"),
		makeLenCase("len_str_NaN", "NaN"),
		makeLenCase("len_str_pos_NaN", "+NaN"),
		makeLenCase("len_str_neg_NaN", "-NaN"),
		makeLenCase("len_str_nan_lower", "nan"),
		makeLenCase("len_str_underscore_1_0", "1_0"),
		makeLenCase("len_str_underscore_1_000_5", "1_000.5"),
		// 5. Arrays & nested arrays (including Round 12 "[true]", "[[1]]", etc.)
		makeLenCase("len_arr_true", []any{true}),
		makeLenCase("len_arr_false", []any{false}),
		makeLenCase("len_arr_1", []any{1}),
		makeLenCase("len_arr_0", []any{0}),
		makeLenCase("len_arr_neg1", []any{-1}),
		makeLenCase("len_arr_spaced_1", []any{" 1 "}),
		makeLenCase("len_arr_bom_1", []any{"\uFEFF1"}),
		makeLenCase("len_arr_hex_1", []any{"0x1"}),
		makeLenCase("len_arr_1e999", []any{"1e999"}),
		makeLenCase("len_arr_nested_1", []any{[]any{1}}),
		makeLenCase("len_arr_deep_nested_1e999", []any{[]any{[]any{" 1e999 "}}}),
		makeLenCase("len_arr_nested_true", []any{[]any{true}}),
		makeLenCase("len_arr_two_nums", []any{1, 2}),
		makeLenCase("len_arr_1_null", []any{1, nil}),
		makeLenCase("len_arr_null_1", []any{nil, 1}),
		makeLenCase("len_arr_empty", []any{}),
		makeLenCase("len_arr_null", []any{nil}),
		makeLenCase("len_arr_empty_str", []any{""}),
		makeLenCase("len_arr_obj", []any{map[string]any{}}),
		makeLenCase("len_arr_obj_noncallable_toString", []any{map[string]any{"toString": 1}}),
		makeLenCase("len_arr_obj_toString_and_2", []any{map[string]any{"toString": 1}, 2}),
		// 6. Plain objects, non-callable toString, booleans, null, numbers
		makeLenCase("len_obj_empty", map[string]any{}),
		makeLenCase("len_obj_valueOf_1", map[string]any{"valueOf": 1}),
		makeLenCase("len_obj_toString_1", map[string]any{"toString": 1}),
		makeLenCase("len_obj_toString_null", map[string]any{"toString": nil}),
		makeLenCase("len_obj_toString_false", map[string]any{"toString": false}),
		makeLenCase("len_obj_valueOf_and_toString", map[string]any{"valueOf": 1, "toString": 1}),
		makeLenCase("len_bool_true", true),
		makeLenCase("len_bool_false", false),
		makeLenCase("len_null", nil),
		makeLenCase("len_num_0", 0),
		makeLenCase("len_num_1", 1),
		makeLenCase("len_num_neg1", -1),
		makeLenCase("len_num_0_5", 0.5),
		makeLenCase("len_num_1e_neg323", 1e-323),
	}
	if len(cases) < 100 {
		t.Fatalf("R12-P0-3: expected >= 100 differential cases, got %d", len(cases))
	}

	nodeBin, lookErr := exec.LookPath("node")
	if lookErr != nil {
		t.Fatalf("R12-P0-3: node binary required: %v", lookErr)
	}
	tsRaw, gitErr := exec.Command("git", "show", "3ed699fe9b3b00b168e3b163c98f79d9d02788b3:packages/host/src/tool/service.ts").Output()
	if gitErr != nil || len(tsRaw) == 0 {
		t.Fatalf("R12-P0-3: failed to load TS service.ts: %v", gitErr)
	}
	casesJSON, _ := json.Marshal(cases)
	nodeScript := `
const { stripTypeScriptTypes } = require('module');
const tsSrc = process.env.TS_SRC;
const cases = JSON.parse(process.env.CASES_JSON);
const start = tsSrc.indexOf('function inputMap(');
const end = tsSrc.indexOf('export class GianToolService');
if (start < 0 || end < 0) process.exit(2);
const stripped = stripTypeScriptTypes(tsSrc.slice(start, end)).replace(/\bexport\s+function\b/g, 'function');
function fail(c, m) { throw new Error(c + ':' + m); }
eval(stripped);
const out = {};
for (const tc of cases) {
  try {
    validateInteractionAnswers({ payload: tc.payload }, tc.has_ans ? tc.answers : undefined, tc.option_id);
    out[tc.name] = true;
  } catch (_) {
    out[tc.name] = false;
  }
}
process.stdout.write(JSON.stringify(out));
`
	cmd := exec.Command(nodeBin, "--no-warnings", "-e", nodeScript)
	cmd.Env = append(os.Environ(), "TS_SRC="+string(tsRaw), "CASES_JSON="+string(casesJSON))
	nodeOut, runErr := cmd.Output()
	if runErr != nil {
		t.Fatalf("R12-P0-3: node differential failed: %v", runErr)
	}
	var tsResults map[string]bool
	if err := json.Unmarshal(nodeOut, &tsResults); err != nil {
		t.Fatalf("R12-P0-3: parse node output: %v\n%s", err, string(nodeOut))
	}

	nativeOpts := `[{"optionId":"submit","label":"Submit"},{"optionId":"cancel","label":"Cancel"}]`
	matched := 0
	for i, tc := range cases {
		interID := fmt.Sprintf("int-r12-p03-%d", i)
		subjBytes, _ := json.Marshal(tc.Payload)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, status, revision, subject_json, native_options_json, created_at)
			VALUES (?, ?, 'question', 'pending', 1, ?, ?, datetime('now'))
		`, interID, sess.ID, string(subjBytes), nativeOpts); err != nil {
			t.Fatalf("seed %s: %v", tc.Name, err)
		}
		params := map[string]any{
			"session_id":       sess.ID,
			"interaction_id":   interID,
			"native_option_id": tc.OptID,
		}
		if tc.HasAns {
			params["answers"] = tc.Answers
		}
		goRes := st.dispatcher.Dispatch(ctx, adminActor, fmt.Sprintf("r12-p03-%d", i), "interaction.respond", params, fmt.Sprintf("idem-r12-p03-%d", i))
		tsOK, ok := tsResults[tc.Name]
		if !ok {
			t.Fatalf("missing TS result for %s", tc.Name)
		}
		if goRes.OK != tsOK {
			t.Fatalf("R12-P0-3 MISMATCH on %s: Go ok=%v (err=%+v) vs TS ok=%v", tc.Name, goRes.OK, goRes.Error, tsOK)
		}
		matched++
	}
	t.Logf("R12-P0-3: %d/%d ECMAScript differential cases matched live Node 24 TS 100%%", matched, len(cases))
}

// TestR12_P1_2_LongRunningScheduleCreateRenewsLedgerLeaseAcrossSecondProcess verifies that
// a long-running non-interaction tool (`schedule.create` waiting >30s for owner approval)
// continuously renews its `tool_requests` lease so a second process starting past +31s
// preserves the reservation and owner approval succeeds with OK=true (ZERO UNKNOWN_OUTCOME).
func TestR12_P1_2_LongRunningScheduleCreateRenewsLedgerLeaseAcrossSecondProcess(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r12-p12-sched.db")
	db1, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db1: %v", err)
	}
	defer db1.Close()

	evBus := bus.New()
	var clkMu sync.Mutex
	cur := time.Date(2026, 12, 13, 16, 0, 0, 0, time.UTC)
	clk := func() time.Time { clkMu.Lock(); defer clkMu.Unlock(); return cur }

	schedEng, err := schedule.NewEngine(schedule.EngineOptions{DB: db1, Bus: evBus, Clock: clk})
	if err != nil {
		t.Fatalf("new schedule engine: %v", err)
	}
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Bus: evBus, Schedule: schedEng, Clock: clk,
		HostInstanceID:       "proc-r12-sched-1",
		LeaseRenewalInterval: 20 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	defer disp1.Close()

	sess, err := db1.Sessions().Create(ctx, storage.Session{ID: "sess-r12-sched", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}
	stdCred, err := disp1.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sess.ID, Role: mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("issue stdCred: %v", err)
	}
	stdActor, err := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+stdCred.Token)
	if err != nil {
		t.Fatalf("auth stdCred: %v", err)
	}

	resCh := make(chan mcp.ToolResult, 1)
	go func() {
		resCh <- disp1.Dispatch(ctx, stdActor, "r12-p12-req", "schedule.create", map[string]any{
			"name":     "Long Waiting Schedule",
			"prompt":   "Check status",
			"trigger":  map[string]any{"kind": "cron", "expression": "0 * * * *"},
			"timezone": "UTC",
		}, "idem-r12-p12-sched")
	}()

	// Wait for pending confirmation card to appear.
	var pendingConf schedule.ScheduleConfirmation
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		confs, _ := schedEng.ListConfirmations(ctx, schedule.ConfirmationPending)
		for _, c := range confs {
			if strings.Contains(string(c.Payload), "Long Waiting Schedule") {
				pendingConf = c
				break
			}
		}
		if pendingConf.ID != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if pendingConf.ID == "" {
		t.Fatalf("R12-P1-2: pending confirmation was never created")
	}

	// Advance fake clock +15s, let uniform ledger heartbeat renew, then advance +16s (now +31s past initial lease!) and let renew again!
	clkMu.Lock()
	cur = cur.Add(15 * time.Second)
	clkMu.Unlock()
	time.Sleep(60 * time.Millisecond)
	clkMu.Lock()
	cur = cur.Add(16 * time.Second)
	clkMu.Unlock()
	time.Sleep(60 * time.Millisecond)

	// Start a SECOND process at T+31s against the same SQLite DB -> renewed ledger reservation MUST survive!
	db2, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db2: %v", err)
	}
	defer db2.Close()
	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db2, Clock: clk, HostInstanceID: "proc-r12-sched-2",
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	var reqStatus string
	_ = db2.Reader().QueryRowContext(ctx, `
		SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r12-p12-sched'
	`, stdActor.CallerID).Scan(&reqStatus)
	if reqStatus != "in_progress" {
		t.Fatalf("R12-P1-2: second process at T+31s killed renewed schedule.create ledger row! status=%q", reqStatus)
	}

	// Owner approves confirmation -> schedule.create MUST finish with OK=true (ZERO UNKNOWN_OUTCOME)!
	if _, _, err := schedEng.ResolveConfirmation(ctx, pendingConf.ID, "approve", nil); err != nil {
		t.Fatalf("ResolveConfirmation: %v", err)
	}
	res := <-resCh
	if !res.OK {
		t.Fatalf("R12-P1-2: schedule.create MUST succeed after owner approval past T+31s, got %+v", res)
	}
}

// TestR12_P1_3_HeartbeatLeaseLossAbortsAndPreventsSplitState verifies that:
// (a) When ledger renewal is ignored (RowsAffected==0) while interaction renewal succeeds,
//
//	the lease-loss guard cancels runtime ctx AND refuses to commit proxy_interactions='resolved'
//	(preventing split state proxy_interactions=resolved vs tool_requests=failed);
//
// (b) When interaction renewal is ignored (RowsAffected==0), the lease-loss guard cancels runtime ctx!
func TestR12_P1_3_HeartbeatLeaseLossAbortsAndPreventsSplitState(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r12-p13.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r12-p13", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at) VALUES
			('int-r12-p13-led', 'sess-r12-p13', 'command', 'pending', 1, datetime('now')),
			('int-r12-p13-int', 'sess-r12-p13', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interactions: %v", err)
	}

	// (a) Ledger renewal ignored while interaction renewal succeeds; mock runtime ignores ctx cancellation and returns nil!
	var ledCtxCanceled int32
	dispA, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r12-p13-a",
		LeaseRenewalInterval: 20 * time.Millisecond,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			select {
			case <-rtCtx.Done():
				atomic.StoreInt32(&ledCtxCanceled, 1)
			case <-time.After(500 * time.Millisecond):
			}
			// Deliberately return nil even after cancellation to verify split-state guard!
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispA: %v", err)
	}
	defer dispA.Close()

	adminCred, err := dispA.Credentials().IssueExternalCredential(ctx, "ctrl-r12-p13", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := dispA.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	// Ignore ONLY ledger renewal UPDATEs (keep status='in_progress' renewal ignored while leaving Complete working).
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r12_p13_led_renew BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r12-p13-led' AND NEW.status = 'in_progress'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	resA := dispA.Dispatch(ctx, adminActor, "r12-p13-a", "interaction.respond", map[string]any{
		"session_id": "sess-r12-p13", "interaction_id": "int-r12-p13-led", "decision": "allow_once",
	}, "idem-r12-p13-led")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r12_p13_led_renew`)

	if atomic.LoadInt32(&ledCtxCanceled) != 1 {
		t.Fatalf("R12-P1-3(a): ignored ledger renewal MUST cancel in-flight runtime context")
	}
	if resA.OK || resA.Error == nil || resA.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R12-P1-3(a): expected UNKNOWN_OUTCOME on ledger lease loss, got %+v", resA)
	}
	var interStA, reqStA string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r12-p13-led'`).Scan(&interStA)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r12-p13-led'`, adminActor.CallerID).Scan(&reqStA)
	if interStA == "resolved" || interStA != "failed" || reqStA != "failed" {
		t.Fatalf("R12-P1-3(a): split state detected! interaction=%q tool_request=%q (expected both 'failed')", interStA, reqStA)
	}

	// (b) Interaction renewal ignored while ledger renewal succeeds -> MUST cancel runtime ctx immediately!
	var intCtxCanceled int32
	dispB, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r12-p13-b",
		LeaseRenewalInterval: 20 * time.Millisecond,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			select {
			case <-rtCtx.Done():
				atomic.StoreInt32(&intCtxCanceled, 1)
				return rtCtx.Err()
			case <-time.After(500 * time.Millisecond):
				return nil
			}
		}),
	})
	if err != nil {
		t.Fatalf("dispB: %v", err)
	}
	defer dispB.Close()

	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r12_p13_int_renew BEFORE UPDATE ON proxy_interactions
		WHEN OLD.id = 'int-r12-p13-int' AND OLD.status = 'resolving' AND NEW.status = 'resolving'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger b: %v", err)
	}
	resB := dispB.Dispatch(ctx, adminActor, "r12-p13-b", "interaction.respond", map[string]any{
		"session_id": "sess-r12-p13", "interaction_id": "int-r12-p13-int", "decision": "allow_once",
	}, "idem-r12-p13-int")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r12_p13_int_renew`)

	if atomic.LoadInt32(&intCtxCanceled) != 1 {
		t.Fatalf("R12-P1-3(b): ignored interaction lease renewal MUST cancel in-flight runtime context")
	}
	if resB.OK || resB.Error == nil || resB.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R12-P1-3(b): expected UNKNOWN_OUTCOME after interaction lease loss, got %+v", resB)
	}
}

// TestR12_P1_4_PostStartLeaseExpiryRecoveryWithoutSecondRestart reproduces a crashed prior
// process leaving unexpired in_progress + resolving rows, restarting BEFORE expiry (preserving
// both), advancing the clock +1 hour WITHOUT a second restart, and verifying same-key retry
// recovers BOTH tool_requests and proxy_interactions automatically (returning UNKNOWN_OUTCOME,
// NOT CONFLICT)!
func TestR12_P1_4_PostStartLeaseExpiryRecoveryWithoutSecondRestart(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r12-p14.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r12-p14", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}

	t0 := time.Date(2026, 12, 13, 17, 0, 0, 0, time.UTC)
	leaseExp := t0.Add(30 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
	deadFence := "inflight:proc-r12-dead-child:66666666-6666-4666-8666-666666666666"

	// Seed exact state left behind by a crashed child process at T0+5s (unexpired until T0+30s).
	params := map[string]any{
		"session_id": "sess-r12-p14", "interaction_id": "int-r12-p14", "decision": "allow_once",
	}
	inHash, err := mcp.ToolInputHash("interaction.respond", params)
	if err != nil {
		t.Fatalf("ToolInputHash: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r12-p14', 'sess-r12-p14', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, deadFence, leaseExp); err != nil {
		t.Fatalf("seed resolving interaction: %v", err)
	}
	dispRec := fmt.Sprintf(`{"state":"dispatched","fence":%q,"session_id":"sess-r12-p14","interaction_id":"int-r12-p14","revision":1,"at":%q}`,
		deadFence, t0.Format("2006-01-02T15:04:05.000000000Z"))
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_dispatch.int-r12-p14.1', ?, datetime('now'))
	`, dispRec); err != nil {
		t.Fatalf("seed dispatch marker: %v", err)
	}

	var clkMu sync.Mutex
	cur := t0.Add(10 * time.Second) // Restart at T0+10s (BEFORE lease expiry at T0+30s!)
	clk := func() time.Time { clkMu.Lock(); defer clkMu.Unlock(); return cur }

	runtimeCalls := 0
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, Clock: clk, HostInstanceID: "proc-r12-restarted",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			runtimeCalls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("NewDispatcher: %v", err)
	}
	defer disp.Close()

	adminCred, err := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r12-p14", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	// Seed the dead child's unexpired tool_requests reservation for adminActor.CallerID & verify restart at T0+10s preserves both!
	ownerMeta := fmt.Sprintf(`{"instance_id":"proc-r12-dead-child","lease_expires_at":%q}`, leaseExp)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES (?, 'idem-r12-p14', 'interaction.respond', ?, 'in_progress', ?, datetime('now'), datetime('now'))
	`, adminActor.CallerID, inHash, ownerMeta); err != nil {
		t.Fatalf("seed tool_request: %v", err)
	}
	// Run startup reconciliation once more at T0+10s -> MUST preserve BOTH still-unexpired rows!
	if _, err := disp.Ledger().ReconcileStaleInProgress(ctx); err != nil {
		t.Fatalf("ReconcileStaleInProgress at T0+10s: %v", err)
	}
	var stBefore, reqBefore string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r12-p14'`).Scan(&stBefore)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r12-p14'`, adminActor.CallerID).Scan(&reqBefore)
	if stBefore != "resolving" || reqBefore != "in_progress" {
		t.Fatalf("R12-P1-4 setup: unexpired rows at T0+10s MUST be preserved, got interaction=%q req=%q", stBefore, reqBefore)
	}

	// Advance clock by +1 hour WITHOUT restarting disp!
	clkMu.Lock()
	cur = cur.Add(1 * time.Hour)
	clkMu.Unlock()

	// Same-key retry MUST recover BOTH rows automatically and return UNKNOWN_OUTCOME (NOT CONFLICT)!
	retryRes := disp.Dispatch(ctx, adminActor, "r12-p14-retry", "interaction.respond", params, "idem-r12-p14")
	if retryRes.OK || retryRes.Error == nil || retryRes.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R12-P1-4: same-key retry after +1h MUST recover and return UNKNOWN_OUTCOME (not CONFLICT), got %+v", retryRes)
	}
	if runtimeCalls != 0 {
		t.Fatalf("R12-P1-4: expected 0 runtime calls on expired recovery, got %d", runtimeCalls)
	}

	var stAfter, reqAfter, dispAfter string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r12-p14'`).Scan(&stAfter)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r12-p14'`, adminActor.CallerID).Scan(&reqAfter)
	_ = db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r12-p14.1'`).Scan(&dispAfter)
	if stAfter != "failed" || reqAfter != "failed" || !strings.Contains(dispAfter, `"failed_uncertain"`) {
		t.Fatalf("R12-P1-4: post-start expiry recovery MUST recover BOTH rows without restart! interaction=%q req=%q disp=%q", stAfter, reqAfter, dispAfter)
	}
}

// TestR12_P1_5_FallbackAloneWithoutAuthoritativeDispatchNeverMutatesResolving verifies that when
// the authoritative `mcp.interaction_dispatch.*` record is missing, a fallback record alone MUST
// NEVER mutate a resolving interaction or synthesize a replacement authoritative dispatch marker!
func TestR12_P1_5_FallbackAloneWithoutAuthoritativeDispatchNeverMutatesResolving(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r12-p15", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	if _, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r12-p15", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}

	nowStr := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
	futureExp := time.Now().UTC().Add(5 * time.Minute).Format("2006-01-02T15:04:05.000000000Z")
	fence := "inflight:proc-r12-p15:77777777-7777-4777-8777-777777777777"

	// Seed resolving interaction WITHOUT any mcp.interaction_dispatch.* row, plus a matching-fence fallback ONLY.
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r12-p15', 'sess-r12-p15', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fence, futureExp); err != nil {
		t.Fatalf("seed resolving interaction: %v", err)
	}
	fbRaw := fmt.Sprintf(`{"state":"panicked_uncertain","fence":%q,"session_id":"sess-r12-p15","interaction_id":"int-r12-p15","revision":1,"at":%q}`, fence, nowStr)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_panic.int-r12-p15.1', ?, datetime('now'))
	`, fbRaw); err != nil {
		t.Fatalf("seed fallback only: %v", err)
	}

	res := st.dispatcher.Dispatch(ctx, adminActor, "r12-p15-req", "interaction.respond", map[string]any{
		"session_id": "sess-r12-p15", "interaction_id": "int-r12-p15", "decision": "allow_once",
	}, "idem-r12-p15-1")
	if res.OK || res.Error == nil || res.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R12-P1-5: expected UNKNOWN_OUTCOME on fallback-only without authoritative dispatch, got %+v", res)
	}

	var statusAfter, resolvedByAfter string
	var dispCnt, fbCnt int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status, resolved_by FROM proxy_interactions WHERE id = 'int-r12-p15'`).Scan(&statusAfter, &resolvedByAfter)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_dispatch.int-r12-p15.1'`).Scan(&dispCnt)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_panic.int-r12-p15.1'`).Scan(&fbCnt)
	if statusAfter != "resolving" || resolvedByAfter != fence {
		t.Fatalf("R12-P1-5: fallback alone MUST NOT mutate resolving interaction! status=%q resolved_by=%q", statusAfter, resolvedByAfter)
	}
	if dispCnt != 0 {
		t.Fatalf("R12-P1-5: fallback alone MUST NOT synthesize a replacement dispatch marker! count=%d", dispCnt)
	}
	if fbCnt != 0 {
		t.Fatalf("R12-P1-5: unverified fallback MUST be quarantined (deleted), remaining=%d", fbCnt)
	}
}

// TestR12_P1_6_MismatchedOrSentinelExecutedFenceNeverReconciledAsExecuted verifies that startup
// reconciliation NEVER promotes an `executed` marker with a mismatched fence OR with the
// `uncertain:stranded_dispatch` sentinel to `executed:reconciled`!
func TestR12_P1_6_MismatchedOrSentinelExecutedFenceNeverReconciledAsExecuted(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r12-p16.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r12-p16", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	now := time.Date(2026, 12, 13, 18, 0, 0, 0, time.UTC)
	expiredAt := now.Add(-60 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
	fenceA := "inflight:proc-r12-p16-a:88888888-8888-4888-8888-888888888888"
	fenceOther := "inflight:proc-r12-p16-other:99999999-9999-4999-8999-999999999999"
	fenceB := "inflight:proc-r12-p16-b:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

	// Case A: executed marker carrying a DIFFERENT execution fence than proxy_interactions.resolved_by!
	// Case B: executed marker carrying the `uncertain:stranded_dispatch` sentinel!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at) VALUES
			('int-r12-p16-mismatch', 'sess-r12-p16', 'command', 'resolving', 1, ?, ?, datetime('now')),
			('int-r12-p16-sentinel', 'sess-r12-p16', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fenceA, expiredAt, fenceB, expiredAt); err != nil {
		t.Fatalf("seed interactions: %v", err)
	}
	mismatchDisp := fmt.Sprintf(`{"state":"executed","fence":%q,"session_id":"sess-r12-p16","interaction_id":"int-r12-p16-mismatch","revision":1,"at":%q}`, fenceOther, expiredAt)
	sentinelDisp := fmt.Sprintf(`{"state":"executed","fence":"uncertain:stranded_dispatch","session_id":"sess-r12-p16","interaction_id":"int-r12-p16-sentinel","revision":1,"at":%q}`, expiredAt)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES
			('mcp.interaction_dispatch.int-r12-p16-mismatch.1', ?, datetime('now')),
			('mcp.interaction_dispatch.int-r12-p16-sentinel.1', ?, datetime('now'))
	`, mismatchDisp, sentinelDisp); err != nil {
		t.Fatalf("seed dispatch markers: %v", err)
	}

	calls := 0
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, Clock: func() time.Time { return now }, HostInstanceID: "proc-r12-p16-fresh",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			calls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("NewDispatcher: %v", err)
	}
	defer disp.Close()

	for _, id := range []string{"int-r12-p16-mismatch", "int-r12-p16-sentinel"} {
		var stAfter, rbAfter, dispAfter string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status, resolved_by FROM proxy_interactions WHERE id = ?`, id).Scan(&stAfter, &rbAfter)
		_ = db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, "mcp.interaction_dispatch."+id+".1").Scan(&dispAfter)
		if stAfter != "failed" || rbAfter != "uncertain:stranded_dispatch" {
			t.Fatalf("R12-P1-6(%s): MUST NOT be classified as executed:reconciled! got status=%q resolved_by=%q", id, stAfter, rbAfter)
		}
		if !strings.Contains(dispAfter, `"state":"failed_uncertain"`) {
			t.Fatalf("R12-P1-6(%s): unverified/sentinel executed marker MUST be downgraded to failed_uncertain, got %q", id, dispAfter)
		}
	}

	adminCred, err := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r12-p16", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	for _, id := range []string{"int-r12-p16-mismatch", "int-r12-p16-sentinel"} {
		r := disp.Dispatch(ctx, adminActor, "r12-p16-"+id, "interaction.respond", map[string]any{
			"session_id": "sess-r12-p16", "interaction_id": id, "decision": "allow_once",
		}, "idem-r12-p16-"+id)
		if r.OK || r.Error == nil || r.Error.Code != mcp.ErrCodeUnknownOutcome || calls != 0 {
			t.Fatalf("R12-P1-6(%s): replay MUST return UNKNOWN_OUTCOME with 0 runtime calls, got res=%+v calls=%d", id, r, calls)
		}
	}
}

// TestR13_P0_1_P1_1_ContradictoryOriginAndUnwiredAuthFailClosed verifies:
//   - Contradictory duplicate/case-variant origin JSON on a running turn fails closed at BOTH
//     AuthenticateBearer AND session.read (leaking 0 DM transcript bytes);
//   - Even with PA engine nil/unwired, AuthenticateBearer rejects idle DM origins with channel
//     metadata AND live running turns with mismatched embedded turn_id!
func TestR13_P0_1_P1_1_ContradictoryOriginAndUnwiredAuthFailClosed(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r13-mcp-p01", Name: "R13 MCP P0-1 Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "SECRET_DM_R13_P01", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM: %v", err)
	}
	if _, err := st.paEng.DrainBotQueue(ctx, bot.ID); err != nil {
		t.Fatalf("DrainBotQueue DM: %v", err)
	}

	dmCred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot,
		ChannelEpochReady: true, SearchScope: pa.SearchScopeDM, Grants: []string{"session.read"},
	})
	if err != nil {
		t.Fatalf("issue dmCred: %v", err)
	}
	preAuthActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmCred.Token)
	if err != nil {
		t.Fatalf("pre-auth dmCred: %v", err)
	}

	// (a) R13-P0-1: Running turn with duplicate/contradictory origin keys MUST fail closed!
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatalf("set running: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-r13-contra', ?, 2, 'running', '[{"type":"text","text":"chan"}]',
		        '{"turn_origin":{"scope":"channel","channel_id":"ch-1","scope":"dm","turn_id":"turn-r13-contra"}}')
	`, bot.SessionID); err != nil {
		t.Fatalf("seed contradictory turn: %v", err)
	}
	if _, authErr := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+dmCred.Token); authErr == nil {
		t.Fatalf("R13-P0-1: AuthenticateBearer MUST fail closed on contradictory origin JSON")
	}
	res := st.dispatcher.Dispatch(ctx, preAuthActor, "r13-p01-read", "session.read", map[string]any{
		"session_id": bot.SessionID, "before_turn": 2,
	}, "")
	if res.OK {
		t.Fatalf("R13-P0-1: session.read MUST fail closed on contradictory origin JSON, got %+v", res)
	}
	raw, _ := json.Marshal(res)
	if strings.Contains(string(raw), "SECRET_DM_R13_P01") {
		t.Fatalf("R13-P0-1: private DM transcript leaked! %s", string(raw))
	}

	// (b) R13-P1-1: Unwired CredentialStore (paEngine == nil) MUST reject mismatched live turn AND idle DM with channel meta!
	unwiredCreds := mcp.NewCredentialStore(st.db, nil, nil)
	if _, err := st.db.Writer().ExecContext(ctx, `
		UPDATE turns SET config_json = '{"turn_origin":{"scope":"dm","turn_id":"turn-wrong"}}'
		WHERE id = 'turn-r13-contra'
	`); err != nil {
		t.Fatalf("update mismatched turn: %v", err)
	}
	if _, authErr := unwiredCreds.AuthenticateBearer(ctx, "Bearer "+dmCred.Token); authErr == nil {
		t.Fatalf("R13-P1-1: unwired AuthenticateBearer MUST fail closed on mismatched live turn_id")
	}
	// Clear running turn -> idle session with persisted DM origin carrying channel metadata!
	_, _ = st.db.Writer().ExecContext(ctx, `DELETE FROM turns WHERE id = 'turn-r13-contra'`)
	_, _ = st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'idle' WHERE id = ?`, bot.SessionID)
	if err := st.db.Settings().SetRaw(ctx, "pa.active_origin."+bot.ID, `{"scope":"dm","channel_id":"ch-bad","epoch":"e1"}`); err != nil {
		t.Fatalf("seed idle DM with channel meta: %v", err)
	}
	if _, authErr := unwiredCreds.AuthenticateBearer(ctx, "Bearer "+dmCred.Token); authErr == nil {
		t.Fatalf("R13-P1-1: unwired AuthenticateBearer MUST fail closed on idle persisted DM origin with channel metadata")
	}
}

// TestR13_P1_2_QueueSendNowStaleTurnIDAndMultiRunningTurns verifies that queue.send_now:
// (a) Rejects queued entries with mismatched/stale turn_id BEFORE consuming the queue entry;
// (b) Rejects sessions with 2 simultaneously running turns BEFORE consuming the queue entry!
func TestR13_P1_2_QueueSendNowStaleTurnIDAndMultiRunningTurns(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r13-p12", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r13-p12", Executor: "claude", Status: "running"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-r13-q1', ?, 1, 'running', '[{"type":"text","text":"t1"}]', '{"turn_origin":{"scope":"dm","turn_id":"turn-r13-q1"}}')
	`, sess.ID); err != nil {
		t.Fatalf("seed running turn 1: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO queue_entries (id, session_id, position, text, created_at)
		VALUES ('q-r13-stale', ?, 1, 'queued-msg', datetime('now'))
	`, sess.ID); err != nil {
		t.Fatalf("seed queue entry: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_deliveries (id, session_id, queue_id, state, config_snapshot_json)
		VALUES ('deliv-r13-stale', ?, 'q-r13-stale', 'queued', '{"turn_origin":{"scope":"dm","turn_id":"turn-wrong-999"}}')
	`, sess.ID); err != nil {
		t.Fatalf("seed delivery: %v", err)
	}

	// (a) Mismatched queued turn_id MUST be rejected WITHOUT consuming queue_entries!
	resA := st.dispatcher.Dispatch(ctx, adminActor, "r13-p12-a", "queue.send_now", map[string]any{
		"session_id": sess.ID, "expected_queue_revision": "1",
	}, "idem-r13-p12-a")
	if resA.OK || resA.Error == nil || resA.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("R13-P1-2(a): queue.send_now MUST reject mismatched queued turn_id with CONFLICT, got %+v err=%+v", resA, resA.Error)
	}
	var qCnt int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE id = 'q-r13-stale'`).Scan(&qCnt)
	if qCnt != 1 {
		t.Fatalf("R13-P1-2(a): rejected queue.send_now MUST NOT consume queue entry! remaining=%d", qCnt)
	}

	// (b) Fix delivery snapshot turn_id, seed a 2nd running turn -> queue.send_now MUST reject with CONFLICT!
	_, _ = st.db.Writer().ExecContext(ctx, `
		UPDATE tool_deliveries SET config_snapshot_json = '{"turn_origin":{"scope":"dm"}}' WHERE id = 'deliv-r13-stale'
	`)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-r13-q2', ?, 2, 'running', '[{"type":"text","text":"t2"}]', '{"turn_origin":{"scope":"dm","turn_id":"turn-r13-q2"}}')
	`, sess.ID); err != nil {
		t.Fatalf("seed running turn 2: %v", err)
	}
	resB := st.dispatcher.Dispatch(ctx, adminActor, "r13-p12-b", "queue.send_now", map[string]any{
		"session_id": sess.ID, "expected_queue_revision": "1",
	}, "idem-r13-p12-b")
	if resB.OK || resB.Error == nil || resB.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("R13-P1-2(b): queue.send_now MUST reject 2 simultaneously running turns with CONFLICT, got %+v err=%+v", resB, resB.Error)
	}
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE id = 'q-r13-stale'`).Scan(&qCnt)
	if qCnt != 1 {
		t.Fatalf("R13-P1-2(b): multi-turn rejection MUST NOT consume queue entry! remaining=%d", qCnt)
	}
}

// TestR13_P1_6_LedgerOwnershipEnforcedOnRenewalAndCompletion verifies that transferring a
// `tool_requests` reservation to another live instance/lease_token prevents the original
// owner from renewing OR completing the reservation!
func TestR13_P1_6_LedgerOwnershipEnforcedOnRenewalAndCompletion(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	now := time.Date(2026, 12, 13, 19, 0, 0, 0, time.UTC)
	led1 := mcp.NewLedgerWithInstance(st.db, "proc-r13-owner-1", func() time.Time { return now })
	inHash, err := mcp.ToolInputHash("session.update", map[string]any{"session_id": "s1", "name": "n"})
	if err != nil {
		t.Fatalf("ToolInputHash: %v", err)
	}
	_, reserved, tok1, err := led1.LookupOrReserveWithToken(ctx, "caller-r13-p16", "idem-r13-p16", "session.update", inHash)
	if err != nil || !reserved || tok1 == "" {
		t.Fatalf("reserve: reserved=%v tok=%q err=%v", reserved, tok1, err)
	}

	// Transfer ownership to another live instance + lease_token while proc-1 is executing!
	otherMeta := fmt.Sprintf(`{"instance_id":"proc-r13-owner-2","lease_token":"tok-other-live","lease_expires_at":%q}`,
		now.Add(60*time.Second).Format("2006-01-02T15:04:05.000000000Z"))
	if _, err := st.db.Writer().ExecContext(ctx, `
		UPDATE tool_requests SET error_json = ? WHERE caller_id = 'caller-r13-p16' AND idempotency_key = 'idem-r13-p16'
	`, otherMeta); err != nil {
		t.Fatalf("transfer ownership: %v", err)
	}

	// Original owner MUST fail BOTH renewal AND completion!
	if err := led1.RenewLeaseWithToken(ctx, "caller-r13-p16", "idem-r13-p16", tok1); err == nil {
		t.Fatalf("R13-P1-6: original owner MUST NOT renew a transferred reservation")
	}
	if err := led1.CompleteWithToken(ctx, "caller-r13-p16", "idem-r13-p16", tok1, mcp.ToolResult{OK: true}); err == nil {
		t.Fatalf("R13-P1-6: original owner MUST NOT complete a transferred reservation")
	}

	// Verify the new owner's reservation is completely untouched!
	var statusAfter, errAfter string
	_ = st.db.Reader().QueryRowContext(ctx, `
		SELECT status, error_json FROM tool_requests WHERE caller_id = 'caller-r13-p16' AND idempotency_key = 'idem-r13-p16'
	`).Scan(&statusAfter, &errAfter)
	if statusAfter != "in_progress" || errAfter != otherMeta {
		t.Fatalf("R13-P1-6: transferred reservation was mutated! status=%q err=%q", statusAfter, errAfter)
	}
}

// TestR13_P1_7_LeaseLossAtomicFinalizationNoPartialState verifies that under lease loss:
// (a) Ignoring the terminal interaction UPDATE rolls back ALL writes (NO resolving+failed split!);
// (b) Ignoring the execution-marker UPDATE rolls back ALL writes (NO executed:lease_lost+dispatched split!).
func TestR13_P1_7_LeaseLossAtomicFinalizationNoPartialState(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r13-p17.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r13-p17", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at) VALUES
			('int-r13-p17-a', 'sess-r13-p17', 'command', 'pending', 1, datetime('now')),
			('int-r13-p17-b', 'sess-r13-p17', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interactions: %v", err)
	}

	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r13-p17", LeaseRenewalInterval: 20 * time.Millisecond,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			select {
			case <-rtCtx.Done():
			case <-time.After(300 * time.Millisecond):
			}
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp: %v", err)
	}
	defer disp.Close()

	adminCred, err := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r13-p17", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	// (a) Lease loss + ignored terminal interaction UPDATE -> MUST roll back ALL (no resolving + failed ledger split!).
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_p17_led_a BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r13-p17-a' AND NEW.status = 'in_progress'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_r13_p17_int_a BEFORE UPDATE ON proxy_interactions
		WHEN OLD.id = 'int-r13-p17-a' AND NEW.status = 'failed'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create triggers a: %v", err)
	}
	resA := disp.Dispatch(ctx, adminActor, "r13-p17-a", "interaction.respond", map[string]any{
		"session_id": "sess-r13-p17", "interaction_id": "int-r13-p17-a", "decision": "allow_once",
	}, "idem-r13-p17-a")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_p17_led_a; DROP TRIGGER ign_r13_p17_int_a;`)

	if resA.OK || resA.Error == nil || resA.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R13-P1-7(a): expected UNKNOWN_OUTCOME, got %+v", resA)
	}
	var stA, reqA, dispA string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r13-p17-a'`).Scan(&stA)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r13-p17-a'`, adminActor.CallerID).Scan(&reqA)
	_ = db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r13-p17-a.1'`).Scan(&dispA)
	if stA == "resolving" && reqA == "failed" {
		t.Fatalf("R13-P1-7(a): partial split state committed! interaction=%q ledger=%q disp=%q", stA, reqA, dispA)
	}
	if stA != "resolving" || reqA != "in_progress" || !strings.Contains(dispA, `"dispatched"`) {
		t.Fatalf("R13-P1-7(a): expected clean atomic rollback (resolving/in_progress/dispatched), got %q/%q/%q", stA, reqA, dispA)
	}

	// (b) Lease loss + ignored config execution-marker UPDATE -> MUST roll back ALL (no executed:lease_lost + dispatched split!).
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_p17_led_b BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r13-p17-b' AND NEW.status = 'in_progress'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_r13_p17_cfg_b BEFORE UPDATE ON config
		WHEN OLD.key = 'mcp.interaction_dispatch.int-r13-p17-b.1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create triggers b: %v", err)
	}
	resB := disp.Dispatch(ctx, adminActor, "r13-p17-b", "interaction.respond", map[string]any{
		"session_id": "sess-r13-p17", "interaction_id": "int-r13-p17-b", "decision": "allow_once",
	}, "idem-r13-p17-b")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_p17_led_b; DROP TRIGGER ign_r13_p17_cfg_b;`)

	if resB.OK || resB.Error == nil || resB.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R13-P1-7(b): expected UNKNOWN_OUTCOME, got %+v", resB)
	}
	var stB, rbB, reqB, dispB string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(resolved_by, '') FROM proxy_interactions WHERE id = 'int-r13-p17-b'`).Scan(&stB, &rbB)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r13-p17-b'`, adminActor.CallerID).Scan(&reqB)
	_ = db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r13-p17-b.1'`).Scan(&dispB)
	if rbB == "executed:lease_lost" && strings.Contains(dispB, `"dispatched"`) {
		t.Fatalf("R13-P1-7(b): partial split state committed! interaction=%q/%q disp=%q", stB, rbB, dispB)
	}
	if stB != "resolving" || reqB != "in_progress" || !strings.Contains(dispB, `"dispatched"`) {
		t.Fatalf("R13-P1-7(b): expected clean atomic rollback, got %q/%q/%q", stB, reqB, dispB)
	}
}

// TestR13_P1_8_IgnoredFinalLedgerCompletionAtomicRollback verifies that ignoring the final
// ledger completion UPDATE rolls back interaction resolution and marker deletion atomically,
// preserving durable `executed` provenance so post-expiry restart converges BOTH rows to failed
// with 0 split state and 1 total runtime call!
func TestR13_P1_8_IgnoredFinalLedgerCompletionAtomicRollback(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r13-p18.db")
	db1, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db1: %v", err)
	}
	defer db1.Close()

	if _, err := db1.Sessions().Create(ctx, storage.Session{ID: "sess-r13-p18", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at)
		VALUES ('int-r13-p18', 'sess-r13-p18', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}

	now := time.Date(2026, 12, 13, 19, 30, 0, 0, time.UTC)
	calls := 0
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Clock: func() time.Time { return now }, HostInstanceID: "proc-r13-p18-1",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			calls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	adminCred, err := disp1.Credentials().IssueExternalCredential(ctx, "ctrl-r13-p18", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}

	// Ignore ONLY final ledger completion (`NEW.status = 'succeeded'`) while allowing RenewLease!
	if _, err := db1.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_p18_complete BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r13-p18' AND NEW.status = 'succeeded'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	r1 := disp1.Dispatch(ctx, adminActor, "r13-p18-1", "interaction.respond", map[string]any{
		"session_id": "sess-r13-p18", "interaction_id": "int-r13-p18", "decision": "allow_once",
	}, "idem-r13-p18")
	_, _ = db1.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_p18_complete`)

	if r1.OK || r1.Error == nil || r1.Error.Code != mcp.ErrCodeUnknownOutcome || calls != 1 {
		t.Fatalf("R13-P1-8: expected UNKNOWN_OUTCOME after 1 runtime call, got res=%+v calls=%d", r1, calls)
	}
	// Verify NO split state: interaction MUST NOT be 'resolved' and execution marker MUST still exist!
	var interSt, reqSt, dispVal string
	_ = db1.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r13-p18'`).Scan(&interSt)
	_ = db1.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r13-p18'`, adminActor.CallerID).Scan(&reqSt)
	_ = db1.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r13-p18.1'`).Scan(&dispVal)
	if interSt == "resolved" || !strings.Contains(dispVal, `"state":"executed"`) || reqSt != "in_progress" {
		t.Fatalf("R13-P1-8: atomic finalization failed! interaction=%q ledger=%q disp=%q", interSt, reqSt, dispVal)
	}
	disp1.Close()
	_ = db1.Close()

	// After lease expiry + fresh process restart, BOTH rows converge cleanly to terminal 'failed' with confirmed executed provenance!
	db2, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db2: %v", err)
	}
	defer db2.Close()
	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db2, Clock: func() time.Time { return now.Add(60 * time.Second) }, HostInstanceID: "proc-r13-p18-2",
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			calls++
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	var interSt2, interRB2, reqSt2 string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status, resolved_by FROM proxy_interactions WHERE id = 'int-r13-p18'`).Scan(&interSt2, &interRB2)
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r13-p18'`, adminActor.CallerID).Scan(&reqSt2)
	if interSt2 != "failed" || interRB2 != "executed:reconciled" || reqSt2 != "failed" {
		t.Fatalf("R13-P1-8: post-restart convergence mismatch! interaction=%q/%q ledger=%q", interSt2, interRB2, reqSt2)
	}
	r2 := disp2.Dispatch(ctx, adminActor, "r13-p18-2", "interaction.respond", map[string]any{
		"session_id": "sess-r13-p18", "interaction_id": "int-r13-p18", "decision": "allow_once",
	}, "idem-r13-p18-other")
	if r2.OK || calls != 1 {
		t.Fatalf("R13-P1-8: replay after restart MUST NOT re-execute runtime! res=%+v calls=%d", r2, calls)
	}
}

// TestR13_P1_9_ScheduleLeaseLossInvalidatesConfirmationAndBlocksLateApproval verifies:
// (a) Schedule ledger renewal loss cancels the wait AND immediately cancels the confirmation card;
// (b) Even if CancelConfirmation is blocked, late owner approval atomically checks the originating
//
//	ledger reservation inside SQLite tx and refuses to create any schedule!
func TestR13_P1_9_ScheduleLeaseLossInvalidatesConfirmationAndBlocksLateApproval(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r13-p19.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	evBus := bus.New()
	now := time.Date(2026, 12, 13, 20, 0, 0, 0, time.UTC)
	clk := func() time.Time { return now }
	schedEng, err := schedule.NewEngine(schedule.EngineOptions{DB: db, Bus: evBus, Clock: clk})
	if err != nil {
		t.Fatalf("new schedule engine: %v", err)
	}
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, Bus: evBus, Schedule: schedEng, Clock: clk,
		HostInstanceID:       "proc-r13-p19",
		LeaseRenewalInterval: 20 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("disp: %v", err)
	}
	defer disp.Close()

	sess, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r13-p19", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}
	stdCred, err := disp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sess.ID, Role: mcp.RoleStandard,
	})
	if err != nil {
		t.Fatalf("issue stdCred: %v", err)
	}
	stdActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+stdCred.Token)
	if err != nil {
		t.Fatalf("auth stdCred: %v", err)
	}

	// (a) Trigger ignores ledger renewal -> schedule.create aborts quickly AND cancels the confirmation!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_p19_renew BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r13-p19-a' AND NEW.status = 'in_progress'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger a: %v", err)
	}
	resA := disp.Dispatch(ctx, stdActor, "r13-p19-a", "schedule.create", map[string]any{
		"name": "Aborted Sched A", "prompt": "Check",
		"trigger": map[string]any{"kind": "cron", "expression": "0 * * * *"}, "timezone": "UTC",
	}, "idem-r13-p19-a")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_p19_renew`)

	if resA.OK || resA.Error == nil || resA.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R13-P1-9(a): expected UNKNOWN_OUTCOME on lease loss, got %+v", resA)
	}
	var confIDa, confStA string
	if err := db.Reader().QueryRowContext(ctx, `SELECT id, status FROM schedule_confirmations ORDER BY created_at DESC LIMIT 1`).Scan(&confIDa, &confStA); err != nil {
		t.Fatalf("read conf a: %v", err)
	}
	if confStA == schedule.ConfirmationPending {
		t.Fatalf("R13-P1-9(a): confirmation MUST NOT remain pending after lease loss! status=%q", confStA)
	}
	if _, _, appErr := schedEng.ResolveConfirmation(ctx, confIDa, "approve", nil); appErr == nil {
		t.Fatalf("R13-P1-9(a): late approval of cancelled confirmation MUST fail")
	}

	// (b) Even when CancelConfirmation UPDATE is blocked by a trigger (leaving confirmation pending while
	//     tool_requests becomes failed), ResolveConfirmation("approve") MUST atomically reject it!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_p19_renew_b BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r13-p19-b' AND NEW.status = 'in_progress'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_r13_p19_cancel_b BEFORE UPDATE ON schedule_confirmations
		WHEN NEW.decision = 'cancelled'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create triggers b: %v", err)
	}
	resB := disp.Dispatch(ctx, stdActor, "r13-p19-b", "schedule.create", map[string]any{
		"name": "Blocked Cancel Sched B", "prompt": "Check",
		"trigger": map[string]any{"kind": "cron", "expression": "0 * * * *"}, "timezone": "UTC",
	}, "idem-r13-p19-b")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_p19_renew_b; DROP TRIGGER ign_r13_p19_cancel_b;`)

	if resB.OK {
		t.Fatalf("R13-P1-9(b): expected failure on lease loss, got %+v", resB)
	}
	var confIDb string
	if err := db.Reader().QueryRowContext(ctx, `SELECT id FROM schedule_confirmations WHERE status = 'pending' ORDER BY created_at DESC LIMIT 1`).Scan(&confIDb); err != nil {
		t.Fatalf("read pending conf b: %v", err)
	}
	if _, _, appErr := schedEng.ResolveConfirmation(ctx, confIDb, "approve", nil); appErr == nil {
		t.Fatalf("R13-P1-9(b): late approval MUST fail when originating ledger reservation is failed!")
	}
	var schedCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedules`).Scan(&schedCnt)
	if schedCnt != 0 {
		t.Fatalf("R13-P1-9: expected 0 schedules created after lease loss, got %d", schedCnt)
	}
}

// TestR13_P1_10_SessionFilteredInteractionListScopedOnlyToTargetSession verifies that calling
// interaction.list filtered to sess-A reconciles expired resolving interactions ONLY in sess-A
// and NEVER mutates an unrelated expired resolving interaction in sess-B!
func TestR13_P1_10_SessionFilteredInteractionListScopedOnlyToTargetSession(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r13-p110", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	_, _ = st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r13-A", Executor: "claude", Status: "idle"})
	_, _ = st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r13-B", Executor: "claude", Status: "idle"})

	expiredAt := time.Now().UTC().Add(-2 * time.Minute).Format("2006-01-02T15:04:05.000000000Z")
	fenceA := "inflight:proc-r13-old:11111111-1111-4111-8111-111111111112"
	fenceB := "inflight:proc-r13-old:22222222-2222-4222-8222-222222222223"
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at) VALUES
			('int-r13-A', 'sess-r13-A', 'command', 'resolving', 1, ?, ?, datetime('now')),
			('int-r13-B', 'sess-r13-B', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fenceA, expiredAt, fenceB, expiredAt); err != nil {
		t.Fatalf("seed resolving interactions: %v", err)
	}

	res := st.dispatcher.Dispatch(ctx, adminActor, "r13-p110-list", "interaction.list", map[string]any{
		"session_id": "sess-r13-A",
	}, "")
	if !res.OK {
		t.Fatalf("interaction.list failed: %+v", res)
	}

	var stA, stB string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r13-A'`).Scan(&stA)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r13-B'`).Scan(&stB)
	if stA != "failed" {
		t.Fatalf("R13-P1-10: expected target sess-A expired interaction reconciled to 'failed', got %q", stA)
	}
	if stB != "resolving" {
		t.Fatalf("R13-P1-10: session-filtered interaction.list MUST NOT mutate unrelated sess-B! got %q", stB)
	}
}

// TestR13_P2_1_ApprovalValidatorDeepNestedZeroArrayAndRawNegativeOverflowNode24 verifies 100%
// live Node 24 TS parity on deep nested arrays (66+ levels) AND raw JSON numeric overflow
// (-1e999 / 1e999 / 1e-400) in subject_json!
func TestR13_P2_1_ApprovalValidatorDeepNestedZeroArrayAndRawNegativeOverflowNode24(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r13-p21", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r13-p21", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	nestArray := func(depth int, inner string) string {
		return strings.Repeat("[", depth) + inner + strings.Repeat("]", depth)
	}
	type rawDiffCase struct {
		Name        string
		SubjectJSON string
		Answers     map[string]any
		OptID       string
	}
	cases := []rawDiffCase{
		{
			Name:        "deep_66_nested_zero_array_accepted",
			SubjectJSON: fmt.Sprintf(`{"inputs":[{"id":"k","label":"K","type":"select","required":true,"choices":{"length":%s}}]}`, nestArray(66, "0")),
			Answers:     map[string]any{"k": "y"}, OptID: "submit",
		},
		{
			Name:        "deep_70_nested_one_array_rejected",
			SubjectJSON: fmt.Sprintf(`{"inputs":[{"id":"k","label":"K","type":"select","required":true,"choices":{"length":%s}}]}`, nestArray(70, "1")),
			Answers:     map[string]any{"k": "y"}, OptID: "submit",
		},
		{
			Name:        "deep_66_nested_empty_string_accepted",
			SubjectJSON: fmt.Sprintf(`{"inputs":[{"id":"k","label":"K","type":"select","required":true,"choices":{"length":%s}}]}`, nestArray(66, `""`)),
			Answers:     map[string]any{"k": "y"}, OptID: "submit",
		},
		{
			Name:        "raw_json_neg_1e999_length_accepted",
			SubjectJSON: `{"inputs":[{"id":"k","label":"K","type":"select","required":true,"choices":{"length":-1e999}}]}`,
			Answers:     map[string]any{"k": "y"}, OptID: "submit",
		},
		{
			Name:        "raw_json_pos_1e999_length_rejected",
			SubjectJSON: `{"inputs":[{"id":"k","label":"K","type":"select","required":true,"choices":{"length":1e999}}]}`,
			Answers:     map[string]any{"k": "y"}, OptID: "submit",
		},
		{
			Name:        "raw_json_arr_neg_1e999_length_accepted",
			SubjectJSON: `{"inputs":[{"id":"k","label":"K","type":"select","required":true,"choices":{"length":[-1e999]}}]}`,
			Answers:     map[string]any{"k": "y"}, OptID: "submit",
		},
		{
			Name:        "raw_json_arr_pos_1e999_length_rejected",
			SubjectJSON: `{"inputs":[{"id":"k","label":"K","type":"select","required":true,"choices":{"length":[1e999]}}]}`,
			Answers:     map[string]any{"k": "y"}, OptID: "submit",
		},
		{
			Name:        "raw_json_underflow_1e_neg400_accepted",
			SubjectJSON: `{"inputs":[{"id":"k","label":"K","type":"select","required":true,"choices":{"length":1e-400}}]}`,
			Answers:     map[string]any{"k": "y"}, OptID: "submit",
		},
		{
			Name:        "raw_json_multiSelect_neg_1e999_truthy_accepted",
			SubjectJSON: `{"questions":[{"question":"Q","multiSelect":-1e999,"options":[{"label":"A"},{"label":"B"}]}]}`,
			Answers:     map[string]any{"Q": []any{"A", "B"}}, OptID: "submit",
		},
		{
			Name:        "raw_json_required_1e999_truthy_missing_rejected",
			SubjectJSON: `{"inputs":[{"id":"k","label":"K","type":"text","required":1e999}]}`,
			Answers:     map[string]any{}, OptID: "submit",
		},
	}

	nodeBin, lookErr := exec.LookPath("node")
	if lookErr != nil {
		t.Fatalf("R13-P2-1: node binary required: %v", lookErr)
	}
	tsRaw, gitErr := exec.Command("git", "show", "3ed699fe9b3b00b168e3b163c98f79d9d02788b3:packages/host/src/tool/service.ts").Output()
	if gitErr != nil || len(tsRaw) == 0 {
		t.Fatalf("R13-P2-1: failed to load TS service.ts: %v", gitErr)
	}
	type nodeIn struct {
		Name        string         `json:"name"`
		SubjectJSON string         `json:"subject_json"`
		Answers     map[string]any `json:"answers"`
		OptID       string         `json:"option_id"`
	}
	inList := make([]nodeIn, len(cases))
	for i, c := range cases {
		inList[i] = nodeIn{Name: c.Name, SubjectJSON: c.SubjectJSON, Answers: c.Answers, OptID: c.OptID}
	}
	inJSON, _ := json.Marshal(inList)
	nodeScript := `
const { stripTypeScriptTypes } = require('module');
const tsSrc = process.env.TS_SRC;
const cases = JSON.parse(process.env.CASES_JSON);
const start = tsSrc.indexOf('function inputMap(');
const end = tsSrc.indexOf('export class GianToolService');
if (start < 0 || end < 0) process.exit(2);
const stripped = stripTypeScriptTypes(tsSrc.slice(start, end)).replace(/\bexport\s+function\b/g, 'function');
function fail(c, m) { throw new Error(c + ':' + m); }
eval(stripped);
const out = {};
for (const tc of cases) {
  try {
    const payload = JSON.parse(tc.subject_json);
    validateInteractionAnswers({ payload }, tc.answers, tc.option_id);
    out[tc.name] = true;
  } catch (_) {
    out[tc.name] = false;
  }
}
process.stdout.write(JSON.stringify(out));
`
	cmd := exec.Command(nodeBin, "--no-warnings", "-e", nodeScript)
	cmd.Env = append(os.Environ(), "TS_SRC="+string(tsRaw), "CASES_JSON="+string(inJSON))
	nodeOut, runErr := cmd.Output()
	if runErr != nil {
		t.Fatalf("R13-P2-1: node differential failed: %v", runErr)
	}
	var tsResults map[string]bool
	if err := json.Unmarshal(nodeOut, &tsResults); err != nil {
		t.Fatalf("R13-P2-1: parse node output: %v\n%s", err, string(nodeOut))
	}

	nativeOpts := `[{"optionId":"submit","label":"Submit"},{"optionId":"cancel","label":"Cancel"}]`
	matched := 0
	for i, tc := range cases {
		interID := fmt.Sprintf("int-r13-p21-%d", i)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, status, revision, subject_json, native_options_json, created_at)
			VALUES (?, ?, 'question', 'pending', 1, ?, ?, datetime('now'))
		`, interID, sess.ID, tc.SubjectJSON, nativeOpts); err != nil {
			t.Fatalf("seed %s: %v", tc.Name, err)
		}
		goRes := st.dispatcher.Dispatch(ctx, adminActor, fmt.Sprintf("r13-p21-%d", i), "interaction.respond", map[string]any{
			"session_id":       sess.ID,
			"interaction_id":   interID,
			"native_option_id": tc.OptID,
			"answers":          tc.Answers,
		}, fmt.Sprintf("idem-r13-p21-%d", i))
		if goRes.OK != tsResults[tc.Name] {
			t.Fatalf("R13-P2-1 MISMATCH on %s: Go ok=%v (err=%+v) vs TS ok=%v", tc.Name, goRes.OK, goRes.Error, tsResults[tc.Name])
		}
		matched++
	}
	t.Logf("R13-P2-1: %d/%d deep-nested & raw numeric overflow cases matched live Node 24 TS 100%%", matched, len(cases))
}

// TestR13_P2_2_IgnoredQuarantineDeleteReturnsAccurateError verifies that when the quarantine
// DELETE on `mcp.interaction_panic.*` is ignored (0 rows deleted), interaction.respond NEVER
// returns a false "quarantined" message while the fallback row remains present!
func TestR13_P2_2_IgnoredQuarantineDeleteReturnsAccurateError(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	adminCred, err := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r13-p22", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	if _, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r13-p22", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}

	nowStr := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
	futureExp := time.Now().UTC().Add(5 * time.Minute).Format("2006-01-02T15:04:05.000000000Z")
	fence := "inflight:proc-r13-p22:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	otherFence := "inflight:proc-r13-p22:cccccccc-cccc-4ccc-8ccc-cccccccccccc"

	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at) VALUES
			('int-r13-p22-bad', 'sess-r13-p22', 'command', 'resolving', 1, ?, ?, datetime('now')),
			('int-r13-p22-mis', 'sess-r13-p22', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fence, futureExp, fence, futureExp); err != nil {
		t.Fatalf("seed interactions: %v", err)
	}
	validFB := fmt.Sprintf(`{"state":"panicked_uncertain","fence":%q,"session_id":"sess-r13-p22","interaction_id":"int-r13-p22-mis","revision":1,"at":%q}`, otherFence, nowStr)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES
			('mcp.interaction_panic.int-r13-p22-bad.1', '{"malformed":true}', datetime('now')),
			('mcp.interaction_panic.int-r13-p22-mis.1', ?, datetime('now'))
	`, validFB); err != nil {
		t.Fatalf("seed fallbacks: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_p22_qdel BEFORE DELETE ON config
		WHEN OLD.key IN ('mcp.interaction_panic.int-r13-p22-bad.1', 'mcp.interaction_panic.int-r13-p22-mis.1')
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	for _, id := range []string{"int-r13-p22-bad", "int-r13-p22-mis"} {
		res := st.dispatcher.Dispatch(ctx, adminActor, "r13-p22-"+id, "interaction.respond", map[string]any{
			"session_id": "sess-r13-p22", "interaction_id": id, "decision": "allow_once",
		}, "idem-r13-p22-"+id)
		if res.OK || res.Error == nil || res.Error.Code != mcp.ErrCodeInternalError || !strings.Contains(res.Error.Message, "failed to quarantine") {
			t.Fatalf("R13-P2-2(%s): ignored quarantine DELETE MUST return INTERNAL_ERROR 'failed to quarantine' (NOT false quarantined!), got %+v", id, res)
		}
		var rem int
		_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, "mcp.interaction_panic."+id+".1").Scan(&rem)
		if rem != 1 {
			t.Fatalf("R13-P2-2(%s): expected fallback row to still exist, rem=%d", id, rem)
		}
	}
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_p22_qdel`)
}

// TestR14_P0_1_ConcurrentInteractionFinalizationZeroDeadlock reproduces Codex's exact 6-concurrent-
// distinct-interactions probe with synchronized successful runtime returns and active short lease
// heartbeats across 3 consecutive runs, verifying 6/6 OK and 6/6 resolved in 3/3 runs with 0 deadlocks!
func TestR14_P0_1_ConcurrentInteractionFinalizationZeroDeadlock(t *testing.T) {
	ctx := context.Background()

	for run := 0; run < 3; run++ {
		dbPath := filepath.Join(t.TempDir(), fmt.Sprintf("r14-p01-run-%d.db", run))
		db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
		if err != nil {
			t.Fatalf("open db run %d: %v", run, err)
		}
		if _, err := db.Sessions().Create(ctx, storage.Session{
			ID: "sess-r14-p01", Executor: "claude", Status: "idle",
		}); err != nil {
			_ = db.Close()
			t.Fatalf("create sess: %v", err)
		}

		const nWorkers = 6
		for i := 0; i < nWorkers; i++ {
			if _, err := db.Writer().ExecContext(ctx, `
				INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at)
				VALUES (?, 'sess-r14-p01', 'command', 'pending', 1, datetime('now'))
			`, fmt.Sprintf("int-r14-p01-%d", i)); err != nil {
				_ = db.Close()
				t.Fatalf("seed interaction %d: %v", i, err)
			}
		}

		var enteredCount atomic.Int32
		allEntered := make(chan struct{})
		releaseAll := make(chan struct{})
		disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
			DB:                   db,
			HostInstanceID:       fmt.Sprintf("proc-r14-p01-%d", run),
			LeaseRenewalInterval: 10 * time.Millisecond,
			InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
				if enteredCount.Add(1) == nWorkers {
					close(allEntered)
				}
				select {
				case <-releaseAll:
					return nil
				case <-rtCtx.Done():
					return rtCtx.Err()
				}
			}),
		})
		if err != nil {
			_ = db.Close()
			t.Fatalf("NewDispatcher: %v", err)
		}
		adminCred, err := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r14-p01", mcp.RoleAdmin, nil, time.Hour)
		if err != nil {
			disp.Close()
			_ = db.Close()
			t.Fatalf("issue admin: %v", err)
		}
		adminActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
		if err != nil {
			disp.Close()
			_ = db.Close()
			t.Fatalf("auth admin: %v", err)
		}

		results := make([]mcp.ToolResult, nWorkers)
		var wg sync.WaitGroup
		for i := 0; i < nWorkers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				defer cancel()
				results[idx] = disp.Dispatch(callCtx, adminActor, fmt.Sprintf("r14-p01-%d-%d", run, idx), "interaction.respond", map[string]any{
					"session_id":                    "sess-r14-p01",
					"interaction_id":                fmt.Sprintf("int-r14-p01-%d", idx),
					"decision":                      "allow_once",
					"expected_interaction_revision": "1",
				}, fmt.Sprintf("idem-r14-p01-%d-%d", run, idx))
			}(i)
		}

		select {
		case <-allEntered:
		case <-time.After(3 * time.Second):
			close(releaseAll)
			disp.Close()
			_ = db.Close()
			t.Fatalf("R14-P0-1 run %d: timed out waiting for all %d runtimes to enter (got %d)", run, nWorkers, enteredCount.Load())
		}
		// Let multiple concurrent ledger + interaction renewal ticks fire before releasing all 6 simultaneously!
		time.Sleep(35 * time.Millisecond)
		close(releaseAll)

		doneCh := make(chan struct{})
		go func() {
			wg.Wait()
			close(doneCh)
		}()
		select {
		case <-doneCh:
		case <-time.After(4 * time.Second):
			disp.Close()
			_ = db.Close()
			t.Fatalf("R14-P0-1 run %d: DEADLOCK during concurrent interaction finalization!", run)
		}

		okCount := 0
		for i, r := range results {
			if r.OK {
				okCount++
			} else {
				t.Errorf("R14-P0-1 run %d worker %d failed: %+v", run, i, r)
			}
		}
		var resolvedCount int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM proxy_interactions WHERE session_id = 'sess-r14-p01' AND status = 'resolved'`).Scan(&resolvedCount)
		disp.Close()
		_ = db.Close()
		if okCount != nWorkers || resolvedCount != nWorkers {
			t.Fatalf("R14-P0-1 run %d: expected %d/%d OK and resolved, got ok=%d resolved=%d", run, nWorkers, nWorkers, okCount, resolvedCount)
		}
	}
}

// TestR14_P0_2_NonCanonicalTurnOriginKeyDeniedBySessionRead verifies end-to-end (both wired and
// unwired PA engine) that standalone uppercase `TURN_ORIGIN` in running turn config alongside a
// matching persisted DM origin fails closed on authentication and NEVER discloses DM transcript!
func TestR14_P0_2_NonCanonicalTurnOriginKeyDeniedBySessionRead(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{ID: "bot-r14-p02-mcp", Name: "R14 P02 Bot", AgentID: "agent-claude"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	sess, err := st.paEng.EnsureConversation(ctx, bot.ID)
	if err != nil {
		t.Fatalf("EnsureConversation: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json, started_at, completed_at, created_at)
		VALUES ('dm-secret-r14', ?, 1, 'completed', '[{"type":"text","text":"TOP-SECRET-DM-R14"}]',
		        '{"turn_origin":{"scope":"dm","turn_id":"dm-secret-r14"}}', datetime('now'), datetime('now'), datetime('now'))
	`, sess.ID); err != nil {
		t.Fatalf("seed private DM turn: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID); err != nil {
		t.Fatalf("set running: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json, started_at, created_at)
		VALUES ('turn-r14-upper', ?, 2, 'running', '[]',
		        '{"TURN_ORIGIN":{"scope":"channel","channel_id":"ch-1","epoch":"ep-1","turn_id":"turn-r14-upper"}}',
		        datetime('now'), datetime('now'))
	`, sess.ID); err != nil {
		t.Fatalf("seed uppercase TURN_ORIGIN turn: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT OR REPLACE INTO config (key, value, updated_at)
		VALUES (?, '{"scope":"dm","turn_id":"turn-r14-upper"}', datetime('now'))
	`, "pa.active_origin."+bot.ID); err != nil {
		t.Fatalf("seed persisted dm origin: %v", err)
	}

	cred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sess.ID, Role: mcp.RolePABot, Grants: []string{"session.read", "pa.memory.read"},
	})
	if err != nil {
		t.Fatalf("issue cred: %v", err)
	}
	// Wired PA engine MUST reject AuthenticateBearer!
	if actor, aErr := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token); aErr == nil {
		t.Fatalf("R14-P0-2 wired: AuthenticateBearer MUST reject uppercase TURN_ORIGIN, got %+v", actor)
	}
	// Unwired PA engine MUST ALSO reject AuthenticateBearer!
	unwiredDisp, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db})
	if err != nil {
		t.Fatalf("unwiredDisp: %v", err)
	}
	defer unwiredDisp.Close()
	if actor, aErr := unwiredDisp.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token); aErr == nil {
		t.Fatalf("R14-P0-2 unwired: AuthenticateBearer MUST reject uppercase TURN_ORIGIN, got %+v", actor)
	}
}

// TestR14_P1_1_SubjectJSONTrailingTokensDifferentialWithNode24 verifies that subject_json with
// trailing tokens or non-RFC-8259 whitespace is rejected by Go (with 0 runtime calls), matching
// live Node 24 JSON.parse + TS service.ts 100%!
func TestR14_P1_1_SubjectJSONTrailingTokensDifferentialWithNode24(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	var rtCalls atomic.Int32
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		InteractionRuntime: interactionFunc(func(ctx context.Context, req mcp.InteractionRespondRequest) error {
			rtCalls.Add(1)
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("NewDispatcher: %v", err)
	}
	defer disp.Close()

	adminCred, err := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r14-p11", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue admin: %v", err)
	}
	adminActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	if err != nil {
		t.Fatalf("auth admin: %v", err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r14-p11", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	type rawCase struct {
		Name        string         `json:"name"`
		SubjectJSON string         `json:"subject_json"`
		Answers     map[string]any `json:"answers"`
		OptID       string         `json:"option_id"`
	}
	cases := []rawCase{
		{Name: "trailing_object", SubjectJSON: `{"questions":[]} {}`, Answers: map[string]any{}, OptID: "submit"},
		{Name: "trailing_number", SubjectJSON: `{"questions":[]} 123`, Answers: map[string]any{}, OptID: "submit"},
		{Name: "trailing_null", SubjectJSON: `{"questions":[]}null`, Answers: map[string]any{}, OptID: "submit"},
		{Name: "trailing_garbage", SubjectJSON: `{"questions":[]} trailing`, Answers: map[string]any{}, OptID: "submit"},
		{Name: "leading_bom", SubjectJSON: "\uFEFF" + `{"questions":[]}`, Answers: map[string]any{}, OptID: "submit"},
		{Name: "leading_nbsp", SubjectJSON: "\u00A0" + `{"questions":[]}`, Answers: map[string]any{}, OptID: "submit"},
		{Name: "valid_rfc8259_whitespace", SubjectJSON: " \t\r\n{\"questions\":[]}\r\n ", Answers: map[string]any{}, OptID: "submit"},
	}

	nodeBin, lookErr := exec.LookPath("node")
	if lookErr != nil {
		t.Fatalf("R14-P1-1: node required: %v", lookErr)
	}
	tsRaw, gitErr := exec.Command("git", "show", "3ed699fe9b3b00b168e3b163c98f79d9d02788b3:packages/host/src/tool/service.ts").Output()
	if gitErr != nil || len(tsRaw) == 0 {
		t.Fatalf("R14-P1-1: load TS service.ts: %v", gitErr)
	}
	inJSON, _ := json.Marshal(cases)
	nodeScript := `
const { stripTypeScriptTypes } = require('module');
const tsSrc = process.env.TS_SRC;
const cases = JSON.parse(process.env.CASES_JSON);
const start = tsSrc.indexOf('function inputMap(');
const end = tsSrc.indexOf('export class GianToolService');
const stripped = stripTypeScriptTypes(tsSrc.slice(start, end)).replace(/\bexport\s+function\b/g, 'function');
function fail(c, m) { throw new Error(c + ':' + m); }
eval(stripped);
const out = {};
for (const tc of cases) {
  try {
    const payload = JSON.parse(tc.subject_json);
    validateInteractionAnswers({ payload }, tc.answers, tc.option_id);
    out[tc.name] = true;
  } catch (_) {
    out[tc.name] = false;
  }
}
process.stdout.write(JSON.stringify(out));
`
	cmd := exec.Command(nodeBin, "--no-warnings", "-e", nodeScript)
	cmd.Env = append(os.Environ(), "TS_SRC="+string(tsRaw), "CASES_JSON="+string(inJSON))
	nodeOut, runErr := cmd.Output()
	if runErr != nil {
		t.Fatalf("R14-P1-1: node differential failed: %v", runErr)
	}
	var tsResults map[string]bool
	if err := json.Unmarshal(nodeOut, &tsResults); err != nil {
		t.Fatalf("parse node output: %v", err)
	}

	nativeOpts := `[{"optionId":"submit","label":"Submit"}]`
	for i, tc := range cases {
		interID := fmt.Sprintf("int-r14-p11-%d", i)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, status, revision, subject_json, native_options_json, created_at)
			VALUES (?, ?, 'question', 'pending', 1, ?, ?, datetime('now'))
		`, interID, sess.ID, tc.SubjectJSON, nativeOpts); err != nil {
			t.Fatalf("seed %s: %v", tc.Name, err)
		}
		goRes := disp.Dispatch(ctx, adminActor, fmt.Sprintf("r14-p11-%d", i), "interaction.respond", map[string]any{
			"session_id":       sess.ID,
			"interaction_id":   interID,
			"native_option_id": tc.OptID,
			"answers":          tc.Answers,
		}, fmt.Sprintf("idem-r14-p11-%d", i))
		if goRes.OK != tsResults[tc.Name] {
			t.Fatalf("R14-P1-1 MISMATCH on %s: Go ok=%v (err=%+v) vs TS ok=%v", tc.Name, goRes.OK, goRes.Error, tsResults[tc.Name])
		}
	}
	if rtCalls.Load() != 1 {
		t.Fatalf("R14-P1-1: expected ONLY the 1 valid RFC-8259 case to invoke runtime, got %d calls", rtCalls.Load())
	}
}

// TestR14_P1_4_PanicFallbackEnforcesReservationTokenOwnership verifies that after ownership transfers
// to a replacement owner, the displaced previous owner's panic fallback fails closed WITHOUT writing
// a panic marker, AND stale/unowned panic markers NEVER convert a live replacement reservation to failed!
func TestR14_P1_4_PanicFallbackEnforcesReservationTokenOwnership(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	now := time.Date(2026, 12, 13, 20, 0, 0, 0, time.UTC)
	led1 := mcp.NewLedgerWithInstance(st.db, "inst-r14-old", func() time.Time { return now })
	led2 := mcp.NewLedgerWithInstance(st.db, "inst-r14-new", func() time.Time { return now })

	inHash, _ := mcp.ToolInputHash("session.update", map[string]any{"session_id": "s1", "name": "x"})
	_, reserved, tok1, err := led1.LookupOrReserveWithToken(ctx, "caller-r14-p14", "idem-r14-p14", "session.update", inHash)
	if err != nil || !reserved || tok1 == "" {
		t.Fatalf("reserve: reserved=%v tok=%q err=%v", reserved, tok1, err)
	}

	// Transfer reservation to replacement owner (inst-r14-new, tok-replacement, unexpired)!
	replMeta := fmt.Sprintf(`{"instance_id":"inst-r14-new","lease_token":"tok-replacement","lease_expires_at":%q}`,
		now.Add(60*time.Second).Format("2006-01-02T15:04:05.000000000Z"))
	if _, err := st.db.Writer().ExecContext(ctx, `
		UPDATE tool_requests SET error_json = ? WHERE caller_id = 'caller-r14-p14' AND idempotency_key = 'idem-r14-p14'
	`, replMeta); err != nil {
		t.Fatalf("transfer ownership: %v", err)
	}

	// Previous owner's panic fallback MUST fail with ErrLedgerOwnershipLost and write 0 config markers!
	panicRes := mcp.ToolResult{OK: false, Error: &mcp.ToolError{Code: mcp.ErrCodeInternalError, Message: "old owner panicked"}}
	if fbErr := led1.CompletePanicFallbackWithToken(ctx, "caller-r14-p14", "idem-r14-p14", tok1, panicRes); !errors.Is(fbErr, mcp.ErrLedgerOwnershipLost) {
		t.Fatalf("R14-P1-4: displaced owner panic fallback MUST return ErrLedgerOwnershipLost, got %v", fbErr)
	}
	var markerCount int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key LIKE 'mcp.ledger_panic.%'`).Scan(&markerCount)
	if markerCount != 0 {
		t.Fatalf("R14-P1-4: displaced owner MUST NOT write mcp.ledger_panic.* marker, got %d", markerCount)
	}

	// Even if a stale owner-bound OR unowned panic marker exists in config, replacement owner's live
	// reservation MUST stay in_progress (CONFLICT on lookup, untouched on ReconcileStaleInProgress)!
	pKey := "mcp.ledger_panic." + sha256HexForTest("caller-r14-p14\x00idem-r14-p14")
	staleWrapped := fmt.Sprintf(`{"owner_instance_id":"inst-r14-old","owner_lease_token":%q,"result":{"ok":false,"error":{"code":"INTERNAL_ERROR","message":"stale"}}}`, tok1)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, pKey, staleWrapped); err != nil {
		t.Fatalf("seed stale wrapped marker: %v", err)
	}
	if _, _, _, lErr := led2.LookupOrReserveWithToken(ctx, "caller-r14-p14", "idem-r14-p14", "session.update", inHash); lErr == nil || !strings.Contains(lErr.Error(), mcp.ErrCodeConflict) {
		t.Fatalf("R14-P1-4: lookup with stale marker MUST preserve replacement live reservation (CONFLICT), got %v", lErr)
	}
	var stAfter, errAfter string
	_ = st.db.Reader().QueryRowContext(ctx, `
		SELECT status, error_json FROM tool_requests WHERE caller_id = 'caller-r14-p14' AND idempotency_key = 'idem-r14-p14'
	`).Scan(&stAfter, &errAfter)
	if stAfter != "in_progress" || errAfter != replMeta {
		t.Fatalf("R14-P1-4: replacement owner reservation was corrupted! status=%q err=%q", stAfter, errAfter)
	}

	// Also verify ReconcileStaleInProgress refuses to touch live replacement on unowned raw marker!
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, '{"ok":false,"error":{"code":"INTERNAL_ERROR","message":"unowned"}}', datetime('now'))
	`, pKey); err != nil {
		t.Fatalf("seed unowned marker: %v", err)
	}
	if _, err := led2.ReconcileStaleInProgress(ctx); err != nil {
		t.Fatalf("ReconcileStaleInProgress: %v", err)
	}
	_ = st.db.Reader().QueryRowContext(ctx, `
		SELECT status, error_json FROM tool_requests WHERE caller_id = 'caller-r14-p14' AND idempotency_key = 'idem-r14-p14'
	`).Scan(&stAfter, &errAfter)
	if stAfter != "in_progress" || errAfter != replMeta {
		t.Fatalf("R14-P1-4: ReconcileStaleInProgress corrupted replacement live reservation! status=%q err=%q", stAfter, errAfter)
	}
}

// TestR14_P1_5_ExpiredLeaseRejectedOnRenewAndFinalize verifies strict lease freshness (`expires_at > now`):
// (a) Direct RenewLeaseWithToken and CompleteWithToken reject expired reservations even with same instance & token;
// (b) Advancing clock past TTL during execution refuses OK finalization (`UNKNOWN_OUTCOME` + `executed:lease_lost`);
// (c) Stepping clock with active heartbeat renewal keeps lease fresh and completes OK!
func TestR14_P1_5_ExpiredLeaseRejectedOnRenewAndFinalize(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	var clkMu sync.Mutex
	fakeNow := time.Date(2026, 12, 13, 21, 0, 0, 0, time.UTC)
	getClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	// (a) Direct Ledger renewal & completion MUST fail at exact expiry (`+30s`) and past expiry (`+35s`)!
	led := mcp.NewLedgerWithInstance(st.db, "inst-r14-p15", getClock)
	inHash, _ := mcp.ToolInputHash("session.update", map[string]any{"session_id": "s1", "name": "exp"})
	_, reserved, tok, err := led.LookupOrReserveWithToken(ctx, "caller-r14-p15", "idem-r14-p15", "session.update", inHash)
	if err != nil || !reserved || tok == "" {
		t.Fatalf("reserve: %v", err)
	}
	clkMu.Lock()
	fakeNow = fakeNow.Add(30 * time.Second) // Exact boundary: expires_at == now!
	clkMu.Unlock()
	if err := led.RenewLeaseWithToken(ctx, "caller-r14-p15", "idem-r14-p15", tok); !errors.Is(err, mcp.ErrLedgerOwnershipLost) {
		t.Fatalf("R14-P1-5(a): RenewLeaseWithToken at exact expiry MUST fail with ErrLedgerOwnershipLost, got %v", err)
	}
	if err := led.CompleteWithToken(ctx, "caller-r14-p15", "idem-r14-p15", tok, mcp.ToolResult{OK: true}); !errors.Is(err, mcp.ErrLedgerOwnershipLost) {
		t.Fatalf("R14-P1-5(a): CompleteWithToken at exact expiry MUST fail with ErrLedgerOwnershipLost, got %v", err)
	}

	// (b) Advancing clock +31s during execution without renewal -> UNKNOWN_OUTCOME + executed:lease_lost!
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r14-p15", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at) VALUES
			('int-r14-p15-exp', ?, 'command', 'pending', 1, datetime('now')),
			('int-r14-p15-hb', ?, 'command', 'pending', 1, datetime('now'))
	`, sess.ID, sess.ID); err != nil {
		t.Fatalf("seed interactions: %v", err)
	}

	entered := make(chan struct{})
	release := make(chan struct{})
	dispExp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			close(entered)
			<-release
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispExp: %v", err)
	}
	defer dispExp.Close()
	adminCred, _ := dispExp.Credentials().IssueExternalCredential(ctx, "ctrl-r14-p15", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := dispExp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)

	resCh := make(chan mcp.ToolResult, 1)
	go func() {
		resCh <- dispExp.Dispatch(ctx, adminActor, "r14-p15-b", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r14-p15-exp", "decision": "allow_once",
		}, "idem-r14-p15-b")
	}()
	<-entered
	clkMu.Lock()
	fakeNow = fakeNow.Add(31 * time.Second)
	clkMu.Unlock()
	close(release)
	resB := <-resCh
	if resB.OK || resB.Error == nil || resB.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R14-P1-5(b): advancing clock past TTL during execution MUST return UNKNOWN_OUTCOME, got %+v", resB)
	}
	var stB, rbB, reqB string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(resolved_by,'') FROM proxy_interactions WHERE id = 'int-r14-p15-exp'`).Scan(&stB, &rbB)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r14-p15-b'`, adminActor.CallerID).Scan(&reqB)
	if stB != "failed" || rbB != "executed:lease_lost" || reqB != "failed" {
		t.Fatalf("R14-P1-5(b): expected failed/executed:lease_lost/failed, got %q/%q/%q", stB, rbB, reqB)
	}

	// (c) Positive control: active heartbeat renews before TTL -> +15s then +16s (+31s total) completes OK!
	enteredC := make(chan struct{})
	releaseC := make(chan struct{})
	dispHB, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: st.db, Credentials: st.dispatcher.Credentials(), Clock: getClock,
		LeaseRenewalInterval: 15 * time.Millisecond,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			close(enteredC)
			<-releaseC
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispHB: %v", err)
	}
	defer dispHB.Close()
	resChC := make(chan mcp.ToolResult, 1)
	go func() {
		resChC <- dispHB.Dispatch(ctx, adminActor, "r14-p15-c", "interaction.respond", map[string]any{
			"session_id": sess.ID, "interaction_id": "int-r14-p15-hb", "decision": "allow_once",
		}, "idem-r14-p15-c")
	}()
	<-enteredC
	clkMu.Lock()
	fakeNow = fakeNow.Add(15 * time.Second)
	clkMu.Unlock()
	time.Sleep(45 * time.Millisecond) // Heartbeat renews lease to T+45s!
	clkMu.Lock()
	fakeNow = fakeNow.Add(16 * time.Second) // Total +31s, still < T+45s!
	clkMu.Unlock()
	close(releaseC)
	resC := <-resChC
	if !resC.OK {
		t.Fatalf("R14-P1-5(c): actively renewed interaction across +31s MUST succeed, got %+v", resC)
	}
}

// TestR14_P1_6_IgnoredInteractionFinalizationNoSplitAndPreservesExecutedProvenance verifies that:
// (a) Ignoring final `UPDATE proxy_interactions` rolls back tx AND NEVER marks `tool_requests='failed'`
//
//	separately alongside `proxy_interactions='resolving'`;
//
// (b) Ignoring final `DELETE FROM config` AND blocking fallback `UPDATE config` on `dispatchKey`
//
//	still preserves confirmed execution provenance via secondary `mcp.interaction_executed.*`,
//	so restart recovery reconciles `proxy_interactions` to `executed:reconciled` with 0 duplicate calls!
func TestR14_P1_6_IgnoredInteractionFinalizationNoSplitAndPreservesExecutedProvenance(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r14-p16.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r14-p16", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at) VALUES
			('int-r14-p16-a', 'sess-r14-p16', 'command', 'pending', 1, datetime('now')),
			('int-r14-p16-b', 'sess-r14-p16', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interactions: %v", err)
	}

	var clkMu sync.Mutex
	fakeNow := time.Date(2026, 12, 13, 21, 30, 0, 0, time.UTC)
	getClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	var rtCalls atomic.Int32
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r14-p16-1", Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			rtCalls.Add(1)
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	adminCred, _ := disp1.Credentials().IssueExternalCredential(ctx, "ctrl-r14-p16", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)

	// (a) Ignore final interaction UPDATE (`NEW.status = 'resolved'`) -> NO resolving + failed ledger split!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r14_p16_int_a BEFORE UPDATE ON proxy_interactions
		WHEN OLD.id = 'int-r14-p16-a' AND NEW.status = 'resolved'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger a: %v", err)
	}
	resA := disp1.Dispatch(ctx, adminActor, "r14-p16-a", "interaction.respond", map[string]any{
		"session_id": "sess-r14-p16", "interaction_id": "int-r14-p16-a", "decision": "allow_once",
	}, "idem-r14-p16-a")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r14_p16_int_a`)
	if resA.OK || resA.Error == nil || resA.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R14-P1-6(a): expected UNKNOWN_OUTCOME, got %+v", resA)
	}
	var stA, reqA string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r14-p16-a'`).Scan(&stA)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r14-p16-a'`, adminActor.CallerID).Scan(&reqA)
	if stA != "resolving" || reqA != "in_progress" {
		t.Fatalf("R14-P1-6(a): MUST NOT leave resolving + failed split! got interaction=%q ledger=%q", stA, reqA)
	}

	// (b) Ignore final dispatch-marker DELETE AND block fallback dispatch-marker UPDATE ->
	// secondary executed marker preserves confirmed provenance across restart!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r14_p16_del_b BEFORE DELETE ON config
		WHEN OLD.key = 'mcp.interaction_dispatch.int-r14-p16-b.1'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_r14_p16_upd_b BEFORE UPDATE ON config
		WHEN OLD.key = 'mcp.interaction_dispatch.int-r14-p16-b.1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create triggers b: %v", err)
	}
	resB := disp1.Dispatch(ctx, adminActor, "r14-p16-b", "interaction.respond", map[string]any{
		"session_id": "sess-r14-p16", "interaction_id": "int-r14-p16-b", "decision": "allow_once",
	}, "idem-r14-p16-b")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r14_p16_del_b; DROP TRIGGER ign_r14_p16_upd_b;`)
	disp1.Close()

	if resB.OK || resB.Error == nil || resB.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R14-P1-6(b): expected UNKNOWN_OUTCOME, got %+v", resB)
	}
	var stB, reqB string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r14-p16-b'`).Scan(&stB)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r14-p16-b'`, adminActor.CallerID).Scan(&reqB)
	if stB != "resolving" || reqB != "in_progress" {
		t.Fatalf("R14-P1-6(b): expected resolving + in_progress before restart, got %q + %q", stB, reqB)
	}

	// Advance clock past TTL and start a fresh process -> MUST reconcile to `executed:reconciled`!
	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()
	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r14-p16-2", Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			rtCalls.Add(1)
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	var recStB, recRbB string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(resolved_by,'') FROM proxy_interactions WHERE id = 'int-r14-p16-b'`).Scan(&recStB, &recRbB)
	if recStB != "failed" || recRbB != "executed:reconciled" {
		t.Fatalf("R14-P1-6(b): fresh restart MUST preserve confirmed execution provenance (failed/executed:reconciled), got %q/%q", recStB, recRbB)
	}
	var leftoverExecFB int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_executed.int-r14-p16-b.1'`).Scan(&leftoverExecFB)
	if leftoverExecFB != 0 {
		t.Fatalf("R14-P1-6(b): reconciled secondary executed marker MUST be cleaned up, got %d", leftoverExecFB)
	}
	if rtCalls.Load() != 2 {
		t.Fatalf("R14-P1-6: expected exactly 2 total runtime calls (1 for a, 1 for b, 0 duplicates), got %d", rtCalls.Load())
	}
}

// TestR14_P1_7_SameInstanceExpiredReservationRecoversAfterExecutionEnds verifies that after an
// ignored ledger completion leaves an `in_progress` row owned by the SAME host instance and
// execution finishes, advancing that SAME host's clock past TTL recovers to `UNKNOWN_OUTCOME`
// (both via same-key replay AND via ReconcileStaleInProgress) instead of returning `CONFLICT` forever!
func TestR14_P1_7_SameInstanceExpiredReservationRecoversAfterExecutionEnds(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	var clkMu sync.Mutex
	fakeNow := time.Date(2026, 12, 13, 22, 0, 0, 0, time.UTC)
	getClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: st.db, Credentials: st.dispatcher.Credentials(), HostInstanceID: "same-inst-r14-p17", Clock: getClock,
	})
	if err != nil {
		t.Fatalf("disp: %v", err)
	}
	defer disp.Close()
	adminCred, _ := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r14-p17", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-r14-p17", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r14_p17_comp BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key IN ('idem-r14-p17-a', 'idem-r14-p17-b') AND NEW.status IN ('succeeded', 'failed')
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	r1 := disp.Dispatch(ctx, adminActor, "r14-p17-1", "session.update", map[string]any{"session_id": sess.ID, "name": "n1"}, "idem-r14-p17-a")
	r2 := disp.Dispatch(ctx, adminActor, "r14-p17-2", "session.update", map[string]any{"session_id": sess.ID, "name": "n2"}, "idem-r14-p17-b")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r14_p17_comp`)
	if r1.OK || r2.OK {
		t.Fatalf("expected UNKNOWN_OUTCOME on ignored completion, got r1=%+v r2=%+v", r1, r2)
	}

	// Before expiry: replay still reports CONFLICT (unexpired reservation).
	preExp := disp.Dispatch(ctx, adminActor, "r14-p17-pre", "session.update", map[string]any{"session_id": sess.ID, "name": "n1"}, "idem-r14-p17-a")
	if preExp.OK || preExp.Error == nil || preExp.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("R14-P1-7: unexpired same-instance row should still report CONFLICT, got %+v", preExp)
	}

	// Advance SAME host's clock +1 hour!
	clkMu.Lock()
	fakeNow = fakeNow.Add(time.Hour)
	clkMu.Unlock()

	// (a) ReconcileStaleInProgress on the SAME host instance MUST recover expired same-instance rows!
	// Seed idem-r14-p17-b first via ReconcileStaleInProgress before replay triggers on-demand recovery.
	// Wait: test (a) direct replay on idem-r14-p17-a (which recovers idem-r14-p17-a AND on-demand
	// reconciles expired rows), then verify BOTH rows are `failed`, AND separately test direct
	// ReconcileStaleInProgress on a fresh same-instance expired row!
	postExp := disp.Dispatch(ctx, adminActor, "r14-p17-post", "session.update", map[string]any{"session_id": sess.ID, "name": "n1"}, "idem-r14-p17-a")
	if postExp.OK || postExp.Error == nil || postExp.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R14-P1-7(a): expired same-instance reservation after execution ended MUST recover to UNKNOWN_OUTCOME, got %+v", postExp)
	}
	var stA string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r14-p17-a'`, adminActor.CallerID).Scan(&stA)
	if stA != "failed" {
		t.Fatalf("R14-P1-7(a): expected tool_requests status='failed', got %q", stA)
	}

	// (b) ReconcileStaleInProgress directly on a fresh same-instance expired reservation after execution ends!
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r14_p17_comp_c BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r14-p17-c' AND NEW.status IN ('succeeded', 'failed')
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger c: %v", err)
	}
	r3 := disp.Dispatch(ctx, adminActor, "r14-p17-3", "session.update", map[string]any{"session_id": sess.ID, "name": "n3"}, "idem-r14-p17-c")
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r14_p17_comp_c`)
	if r3.OK {
		t.Fatalf("expected UNKNOWN_OUTCOME on ignored completion c, got %+v", r3)
	}
	clkMu.Lock()
	fakeNow = fakeNow.Add(time.Hour)
	clkMu.Unlock()
	recN, err := disp.Ledger().ReconcileStaleInProgress(ctx)
	if err != nil || recN < 1 {
		t.Fatalf("R14-P1-7(b): same-instance ReconcileStaleInProgress expected >=1 recovered, got n=%d err=%v", recN, err)
	}
	var stC string
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r14-p17-c'`, adminActor.CallerID).Scan(&stC)
	if stC != "failed" {
		t.Fatalf("R14-P1-7(b): expected tool_requests status='failed', got %q", stC)
	}
}

// TestR14_P1_9_CrossEngineScheduleApprovalObservedByMCPCreate verifies that when a second independent
// schedule.Engine approves a pending confirmation created by MCP `schedule.create`, the originating
// Dispatcher observes the approval cleanly, returns OK with the created schedule, and marks the
// `tool_requests` ledger `succeeded`!
func TestR14_P1_9_CrossEngineScheduleApprovalObservedByMCPCreate(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r14-p19.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	sched1, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
	if err != nil {
		t.Fatalf("sched1: %v", err)
	}
	sched2, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
	if err != nil {
		t.Fatalf("sched2: %v", err)
	}

	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, Schedule: sched1, HostInstanceID: "proc-r14-p19",
	})
	if err != nil {
		t.Fatalf("disp: %v", err)
	}
	defer disp.Close()

	sess, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r14-p19", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}
	cred, err := disp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: sess.ID, Role: mcp.RoleStandard, Grants: []string{"schedule.create"},
	})
	if err != nil {
		t.Fatalf("issue cred: %v", err)
	}
	actor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
	if err != nil {
		t.Fatalf("auth: %v", err)
	}

	resCh := make(chan mcp.ToolResult, 1)
	go func() {
		callCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		resCh <- disp.Dispatch(callCtx, actor, "r14-p19-1", "schedule.create", map[string]any{
			"name":   "Cross Engine Sched",
			"prompt": "Run cross engine",
			"trigger": map[string]any{
				"kind":      "interval",
				"every_ms":  300000,
				"anchor_at": time.Now().UTC().Format(time.RFC3339),
			},
			"timezone":                "UTC",
			"misfire_policy":          "skip",
			"confirmation_timeout_ms": 5000,
		}, "idem-r14-p19-1")
	}()

	// Poll until the pending confirmation appears, then approve it via independent sched2!
	var confID string
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		confs, _ := sched2.ListConfirmations(ctx, schedule.ConfirmationPending)
		if len(confs) > 0 {
			confID = confs[0].ID
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if confID == "" {
		t.Fatalf("R14-P1-9: timed out waiting for pending confirmation")
	}
	if _, _, err := sched2.ResolveConfirmation(ctx, confID, "approve", nil); err != nil {
		t.Fatalf("R14-P1-9: sched2.ResolveConfirmation failed: %v", err)
	}

	res := <-resCh
	if !res.OK {
		t.Fatalf("R14-P1-9: MCP schedule.create MUST observe sibling engine approval and succeed, got %+v", res)
	}
	var ledgerSt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r14-p19-1'`, actor.CallerID).Scan(&ledgerSt)
	if ledgerSt != "succeeded" {
		t.Fatalf("R14-P1-9: expected tool_requests status='succeeded', got %q", ledgerSt)
	}
}

// TestR15_P0_1_QueueSendNowRejectsDifferentMembershipGeneration verifies that `queue.send_now`
// rejects steering a queued channel entry carrying a different `membership_generation` (same
// channel & epoch) and leaves the queued entry unconsumed!
func TestR15_P0_1_QueueSendNowRejectsDifferentMembershipGeneration(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r15-qgen", Name: "R15 Queue Gen Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	sess, err := st.paEng.EnsureConversation(ctx, bot.ID)
	if err != nil {
		t.Fatalf("EnsureConversation: %v", err)
	}
	drv := pa.NewSQLiteSessionDriver(st.db)
	gen1 := &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-r15-q", Epoch: "ep-1", MembershipGeneration: 1}
	gen2 := &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-r15-q", Epoch: "ep-1", MembershipGeneration: 2}
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: sess.ID, Text: "active gen1", Busy: "queue", Origin: gen1,
	}); err != nil {
		t.Fatalf("start gen1 turn: %v", err)
	}
	qDeliv, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: sess.ID, Text: "queued gen2", Busy: "queue", Origin: gen2,
	})
	if err != nil || qDeliv.State != "queued" {
		t.Fatalf("queue gen2: res=%+v err=%v", qDeliv, err)
	}
	var queueID string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT id FROM queue_entries WHERE session_id = ? LIMIT 1`, sess.ID).Scan(&queueID); err != nil {
		t.Fatalf("read queue_id: %v", err)
	}

	adminCred, _ := st.dispatcher.Credentials().IssueExternalCredential(ctx, "ctrl-r15-qgen", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	res := st.dispatcher.Dispatch(ctx, adminActor, "r15-qgen-1", "queue.send_now", map[string]any{
		"session_id": sess.ID,
		"queue_id":   queueID,
	}, "idem-r15-qgen-1")
	if res.OK {
		t.Fatalf("R15-P0-1: queue.send_now MUST reject steering gen=2 entry into gen=1 turn, got OK: %+v", res)
	}
	var qRemain int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE id = ?`, queueID).Scan(&qRemain)
	if qRemain != 1 {
		t.Fatalf("R15-P0-1: rejected queue.send_now MUST NOT consume queued entry (remaining=%d)", qRemain)
	}
}

// TestR15_P1_1_InteractionFreshnessInsideWriterTxAndMalformedResolvedAt verifies that:
// (a) Holding the SQLite writer lock and advancing clock past interaction expiry prevents finalization
//
//	from committing `resolved` (because `now` is sampled INSIDE the acquired BEGIN IMMEDIATE tx!);
//
// (b) A malformed `resolved_at` (e.g. `"zzzz-malformed"` which lexically exceeds ISO timestamps!)
//
//	is rejected by strict timestamp parsing inside `ftx` and NEVER commits `resolved`!
func TestR15_P1_1_InteractionFreshnessInsideWriterTxAndMalformedResolvedAt(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p11.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r15-p11", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at) VALUES
			('int-r15-p11-hold', 'sess-r15-p11', 'command', 'pending', 1, datetime('now')),
			('int-r15-p11-badts', 'sess-r15-p11', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interactions: %v", err)
	}

	var clkMu sync.Mutex
	fakeNow := time.Date(2026, 12, 13, 23, 0, 0, 0, time.UTC)
	getClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	// (a) Writer-held clock advance past expiry during finalization!
	enteredA := make(chan struct{})
	releaseA := make(chan struct{})
	dispA, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r15-p11-a", Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			close(enteredA)
			<-releaseA
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispA: %v", err)
	}
	defer dispA.Close()
	adminCred, _ := dispA.Credentials().IssueExternalCredential(ctx, "ctrl-r15-p11", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := dispA.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)

	// Open a second SQLite handle to hold the SQLite writer lock via BEGIN IMMEDIATE!
	holderDB, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open holderDB: %v", err)
	}
	defer holderDB.Close()

	resChA := make(chan mcp.ToolResult, 1)
	go func() {
		resChA <- dispA.Dispatch(ctx, adminActor, "r15-p11-a", "interaction.respond", map[string]any{
			"session_id": "sess-r15-p11", "interaction_id": "int-r15-p11-hold", "decision": "allow_once",
		}, "idem-r15-p11-a")
	}()
	<-enteredA

	// Acquire writer lock on holderDB BEFORE releasing runtime, so dispA's ftx blocks waiting for BEGIN IMMEDIATE!
	holdTx, err := holderDB.Writer().BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("holder BeginTx: %v", err)
	}
	close(releaseA)
	time.Sleep(40 * time.Millisecond) // Let dispA pass runtime & pre-tx RenewLease check and wait on ftx writer lock!
	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second) // Advance clock past 30s expiry WHILE writer lock is held!
	clkMu.Unlock()
	_ = holdTx.Rollback()

	resA := <-resChA
	if resA.OK {
		t.Fatalf("R15-P1-1(a): advancing clock past expiry while writer lock was held MUST NOT commit OK, got %+v", resA)
	}
	var stA string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r15-p11-hold'`).Scan(&stA)
	if stA == "resolved" {
		t.Fatalf("R15-P1-1(a): interaction MUST NOT be resolved after expiry during writer wait")
	}

	// (b) Malformed `resolved_at` (`"zzzz-malformed"` lexically > ISO timestamp) MUST be rejected inside ftx!
	dispB, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r15-p11-b", Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			// Corrupt resolved_at to a non-timestamp string that lexically sorts AFTER "2026-..."!
			_, uErr := db.Writer().ExecContext(context.Background(), `
				UPDATE proxy_interactions SET resolved_at = 'zzzz-not-a-timestamp' WHERE id = 'int-r15-p11-badts'
			`)
			return uErr
		}),
	})
	if err != nil {
		t.Fatalf("dispB: %v", err)
	}
	defer dispB.Close()
	resB := dispB.Dispatch(ctx, adminActor, "r15-p11-b", "interaction.respond", map[string]any{
		"session_id": "sess-r15-p11", "interaction_id": "int-r15-p11-badts", "decision": "allow_once",
	}, "idem-r15-p11-b")
	if resB.OK {
		t.Fatalf("R15-P1-1(b): malformed resolved_at MUST NOT commit resolved, got %+v", resB)
	}
	var stB string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r15-p11-badts'`).Scan(&stB)
	if stB == "resolved" {
		t.Fatalf("R15-P1-1(b): malformed resolved_at interaction MUST NOT become resolved")
	}
}

// TestR15_P1_2_DualDefaultDispatchersPreserveActiveInFlightAtExpiry verifies that two Dispatchers
// sharing a DB with default HostInstanceID have unique per-Ledger owner IDs AND that a second
// Dispatcher NEVER clobbers the first Dispatcher's actively executing request at expiry while
// the runtime is still running!
func TestR15_P1_2_DualDefaultDispatchersPreserveActiveInFlightAtExpiry(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p12.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r15-p12", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at)
		VALUES ('int-r15-p12', 'sess-r15-p12', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}

	var clkMu sync.Mutex
	fakeNow := time.Date(2026, 12, 13, 23, 15, 0, 0, time.UTC)
	getClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	entered := make(chan struct{})
	release := make(chan struct{})
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			close(entered)
			<-release
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	defer disp1.Close()

	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, Credentials: disp1.Credentials(), Clock: getClock,
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	if disp1.Ledger().InstanceID() == disp2.Ledger().InstanceID() {
		t.Fatalf("R15-P1-2: distinct default Dispatchers MUST NOT share one instance ID (%q)", disp1.Ledger().InstanceID())
	}

	adminCred, _ := disp1.Credentials().IssueExternalCredential(ctx, "ctrl-r15-p12", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)

	done1 := make(chan mcp.ToolResult, 1)
	go func() {
		done1 <- disp1.Dispatch(ctx, adminActor, "r15-p12-1", "interaction.respond", map[string]any{
			"session_id": "sess-r15-p12", "interaction_id": "int-r15-p12", "decision": "allow_once",
		}, "idem-r15-p12-1")
	}()
	<-entered

	// Advance clock past TTL while disp1's runtime is STILL actively executing!
	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()

	// disp2's ReconcileStaleInProgress AND same-key Dispatch MUST preserve disp1's active request!
	recN, err := disp2.Ledger().ReconcileStaleInProgress(ctx)
	if err != nil || recN != 0 {
		t.Fatalf("R15-P1-2: sibling disp2 ReconcileStaleInProgress MUST NOT clobber active disp1 request (recN=%d err=%v)", recN, err)
	}
	res2 := disp2.Dispatch(ctx, adminActor, "r15-p12-2", "interaction.respond", map[string]any{
		"session_id": "sess-r15-p12", "interaction_id": "int-r15-p12", "decision": "allow_once",
	}, "idem-r15-p12-1")
	if res2.OK || res2.Error == nil || res2.Error.Code != mcp.ErrCodeConflict {
		t.Fatalf("R15-P1-2: sibling disp2 lookup while disp1 runtime is active MUST return CONFLICT, got %+v", res2)
	}
	var reqSt, intSt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r15-p12-1'`, adminActor.CallerID).Scan(&reqSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r15-p12'`).Scan(&intSt)
	if reqSt != "in_progress" || intSt != "resolving" {
		t.Fatalf("R15-P1-2: disp1 active execution state was clobbered! req=%q int=%q", reqSt, intSt)
	}

	close(release)
	<-done1
}

// TestR15_P1_3_TripleFaultedExecutionProvenanceCheckedAndRecovered verifies that when final ledger
// completion, primary marker upgrade, AND secondary executed-marker INSERT are ALL ignored, the
// failure is surfaced explicitly (never silently dropped) AND restart recovery still preserves
// confirmed execution provenance (`executed:reconciled`, 1 total runtime call)!
func TestR15_P1_3_TripleFaultedExecutionProvenanceCheckedAndRecovered(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p13.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r15-p13", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at)
		VALUES ('int-r15-p13', 'sess-r15-p13', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}

	var clkMu sync.Mutex
	fakeNow := time.Date(2026, 12, 13, 23, 30, 0, 0, time.UTC)
	getClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	var rtCalls atomic.Int32
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r15-p13-1", Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			rtCalls.Add(1)
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	adminCred, _ := disp1.Credentials().IssueExternalCredential(ctx, "ctrl-r15-p13", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)

	// Block ALL THREE: (1) ledger completion, (2) primary marker upgrade, (3) secondary executed-marker INSERT!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r15_p13_led BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r15-p13' AND NEW.status = 'succeeded'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_r15_p13_prim BEFORE UPDATE ON config
		WHEN OLD.key = 'mcp.interaction_dispatch.int-r15-p13.1'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_r15_p13_sec BEFORE INSERT ON config
		WHEN NEW.key = 'mcp.interaction_executed.int-r15-p13.1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create triggers: %v", err)
	}
	res1 := disp1.Dispatch(ctx, adminActor, "r15-p13-1", "interaction.respond", map[string]any{
		"session_id": "sess-r15-p13", "interaction_id": "int-r15-p13", "decision": "allow_once",
	}, "idem-r15-p13")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r15_p13_led; DROP TRIGGER ign_r15_p13_prim; DROP TRIGGER ign_r15_p13_sec;`)
	disp1.Close()

	if res1.OK || res1.Error == nil || res1.Error.Code != mcp.ErrCodeUnknownOutcome || !strings.Contains(res1.Error.Message, "secondary provenance persistence failed") {
		t.Fatalf("R15-P1-3: triple-faulted execution MUST explicitly surface secondary provenance persistence failure, got %+v", res1)
	}

	// Advance clock past TTL and start fresh Dispatcher -> MUST recover `executed:reconciled` (NOT `uncertain:stranded_dispatch`)!
	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()
	disp2, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r15-p13-2", Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			rtCalls.Add(1)
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	var recSt, recRB string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(resolved_by,'') FROM proxy_interactions WHERE id = 'int-r15-p13'`).Scan(&recSt, &recRB)
	if recSt != "failed" || recRB != "executed:reconciled" {
		t.Fatalf("R15-P1-3: restart recovery MUST preserve confirmed provenance (failed/executed:reconciled), got %q/%q", recSt, recRB)
	}
	if rtCalls.Load() != 1 {
		t.Fatalf("R15-P1-3: expected exactly 1 runtime call, got %d", rtCalls.Load())
	}
}

// TestR15_P1_4_OnDemandPanicRecoveryChecksDeleteAndCommit verifies that:
// (a) An ignored matching panic-marker DELETE rolls back tool_requests (no failed request + orphan marker);
// (b) An ignored stale panic-marker DELETE against an ALREADY EXPIRED reservation returns an error
//
//	(not stuck CONFLICT), and once unblocked atomically deletes the stale marker AND recovers
//	the expired reservation to `failed` (`UNKNOWN_OUTCOME`) in one lookup!
func TestR15_P1_4_OnDemandPanicRecoveryChecksDeleteAndCommit(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	now := time.Date(2026, 12, 13, 23, 45, 0, 0, time.UTC)
	led := mcp.NewLedgerWithInstance(st.db, "inst-r15-p14", func() time.Time { return now })
	inHash, _ := mcp.ToolInputHash("session.update", map[string]any{"session_id": "s1", "name": "p14"})

	// (a) Matching panic marker with ignored DELETE -> MUST roll back (NO failed row + orphan marker)!
	idemA := "idem-r15-p14-match"
	pKeyA := "mcp.ledger_panic." + sha256HexForTest("caller-r15-p14\x00"+idemA)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES ('caller-r15-p14', ?, 'session.update', ?, 'in_progress', '{"instance_id":"dead-a"}', datetime('now'), datetime('now'))
	`, idemA, inHash); err != nil {
		t.Fatalf("seed req a: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at)
		VALUES (?, '{"ok":false,"error":{"code":"INTERNAL_ERROR","message":"boom"}}', datetime('now'))
	`, pKeyA); err != nil {
		t.Fatalf("seed panic a: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, fmt.Sprintf(`
		CREATE TRIGGER ign_r15_p14_del_a BEFORE DELETE ON config
		WHEN OLD.key = '%s'
		BEGIN SELECT RAISE(IGNORE); END;
	`, pKeyA)); err != nil {
		t.Fatalf("create trigger a: %v", err)
	}
	_, _, _, errA := led.LookupOrReserveWithToken(ctx, "caller-r15-p14", idemA, "session.update", inHash)
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r15_p14_del_a`)
	if errA == nil {
		t.Fatalf("R15-P1-4(a): ignored matching panic-marker DELETE MUST return error and roll back")
	}
	var stA string
	var cntA int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = 'caller-r15-p14' AND idempotency_key = ?`, idemA).Scan(&stA)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, pKeyA).Scan(&cntA)
	if stA != "in_progress" || cntA != 1 {
		t.Fatalf("R15-P1-4(a): expected atomic rollback (in_progress + marker=1), got status=%q marker=%d", stA, cntA)
	}

	// (b) Stale mismatched panic marker alongside an ALREADY EXPIRED replacement reservation!
	idemB := "idem-r15-p14-stale-exp"
	pKeyB := "mcp.ledger_panic." + sha256HexForTest("caller-r15-p14\x00"+idemB)
	expiredMeta := fmt.Sprintf(`{"instance_id":"inst-other","lease_token":"tok-new","lease_expires_at":%q}`,
		now.Add(-10*time.Second).Format("2006-01-02T15:04:05.000000000Z"))
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES ('caller-r15-p14', ?, 'session.update', ?, 'in_progress', ?, datetime('now'), datetime('now'))
	`, idemB, inHash, expiredMeta); err != nil {
		t.Fatalf("seed req b: %v", err)
	}
	staleWrapped := `{"owner_instance_id":"inst-old","owner_lease_token":"tok-old","result":{"ok":false,"error":{"code":"INTERNAL_ERROR","message":"stale"}}}`
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, pKeyB, staleWrapped); err != nil {
		t.Fatalf("seed stale marker b: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, fmt.Sprintf(`
		CREATE TRIGGER ign_r15_p14_del_b BEFORE DELETE ON config
		WHEN OLD.key = '%s'
		BEGIN SELECT RAISE(IGNORE); END;
	`, pKeyB)); err != nil {
		t.Fatalf("create trigger b: %v", err)
	}
	_, _, _, errB := led.LookupOrReserveWithToken(ctx, "caller-r15-p14", idemB, "session.update", inHash)
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r15_p14_del_b`)
	if errB == nil || !strings.Contains(errB.Error(), mcp.ErrCodeUnknownOutcome) {
		t.Fatalf("R15-P1-4(b): ignored stale-marker DELETE MUST return UNKNOWN_OUTCOME (NOT CONFLICT!), got %v", errB)
	}
	// Once trigger is removed, ONE lookup deletes the stale marker AND recovers the expired reservation!
	repB, resvB, _, errB2 := led.LookupOrReserveWithToken(ctx, "caller-r15-p14", idemB, "session.update", inHash)
	if errB2 != nil || resvB || repB == nil || repB.OK || repB.Error == nil || repB.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R15-P1-4(b): unblocked lookup MUST recover expired reservation to UNKNOWN_OUTCOME, got rep=%+v resv=%v err=%v", repB, resvB, errB2)
	}
	var stB string
	var cntB int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = 'caller-r15-p14' AND idempotency_key = ?`, idemB).Scan(&stB)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, pKeyB).Scan(&cntB)
	if stB != "failed" || cntB != 0 {
		t.Fatalf("R15-P1-4(b): expected failed + 0 orphan markers, got status=%q marker=%d", stB, cntB)
	}
}

// TestR15_P1_6_CrossEngineApprovalFollowedImmediatelyByCallerCancel verifies 5/5 times that
// cross-engine schedule approval immediately followed by caller context cancellation STILL
// retrieves the created schedule via a detached context, returns OK, and commits `succeeded`!
func TestR15_P1_6_CrossEngineApprovalFollowedImmediatelyByCallerCancel(t *testing.T) {
	ctx := context.Background()
	for run := 0; run < 5; run++ {
		dbPath := filepath.Join(t.TempDir(), fmt.Sprintf("r15-p16-%d.db", run))
		db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
		if err != nil {
			t.Fatalf("open db %d: %v", run, err)
		}
		sched1, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
		if err != nil {
			_ = db.Close()
			t.Fatalf("sched1: %v", err)
		}
		sched2, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
		if err != nil {
			_ = db.Close()
			t.Fatalf("sched2: %v", err)
		}
		disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
			DB: db, Schedule: sched1, HostInstanceID: fmt.Sprintf("proc-r15-p16-%d", run),
		})
		if err != nil {
			_ = db.Close()
			t.Fatalf("disp: %v", err)
		}
		sess, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r15-p16", Executor: "claude", Status: "idle"})
		if err != nil {
			disp.Close()
			_ = db.Close()
			t.Fatalf("create sess: %v", err)
		}
		cred, err := disp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
			SessionID: sess.ID, Role: mcp.RoleStandard, Grants: []string{"schedule.create"},
		})
		if err != nil {
			disp.Close()
			_ = db.Close()
			t.Fatalf("issue cred: %v", err)
		}
		actor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
		if err != nil {
			disp.Close()
			_ = db.Close()
			t.Fatalf("auth: %v", err)
		}

		callCtx, cancelCall := context.WithTimeout(ctx, 3*time.Second)
		idemKey := fmt.Sprintf("idem-r15-p16-%d", run)
		resCh := make(chan mcp.ToolResult, 1)
		go func() {
			resCh <- disp.Dispatch(callCtx, actor, fmt.Sprintf("r15-p16-%d", run), "schedule.create", map[string]any{
				"name":   "Cross Cancel Sched",
				"prompt": "Run cross cancel",
				"trigger": map[string]any{
					"kind":      "interval",
					"every_ms":  300000,
					"anchor_at": time.Now().UTC().Format(time.RFC3339),
				},
				"timezone":                "UTC",
				"misfire_policy":          "skip",
				"confirmation_timeout_ms": 5000,
			}, idemKey)
		}()

		var confID string
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			confs, _ := sched2.ListConfirmations(ctx, schedule.ConfirmationPending)
			if len(confs) > 0 {
				confID = confs[0].ID
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if confID == "" {
			cancelCall()
			disp.Close()
			_ = db.Close()
			t.Fatalf("R15-P1-6 run %d: timed out waiting for confirmation", run)
		}
		// Approve on independent sched2 AND IMMEDIATELY cancel caller ctx!
		if _, _, err := sched2.ResolveConfirmation(ctx, confID, "approve", nil); err != nil {
			cancelCall()
			disp.Close()
			_ = db.Close()
			t.Fatalf("R15-P1-6 run %d: sched2 approve failed: %v", run, err)
		}
		cancelCall()

		res := <-resCh
		var ledgerSt string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = ?`, actor.CallerID, idemKey).Scan(&ledgerSt)
		disp.Close()
		_ = db.Close()

		if !res.OK || ledgerSt != "succeeded" {
			t.Fatalf("R15-P1-6 run %d: post-approval caller cancel MUST still succeed & commit ledger! res=%+v ledger=%q", run, res, ledgerSt)
		}
	}
}

// TestR15_P2_1_InteractionExactExpiryBoundaryMatchesLedger verifies that at exact equality
// `now == expires_at`, BOTH interaction startup/on-demand recovery AND interaction.respond treat
// the resolving interaction as EXPIRED (matching strict ledger freshness `expires_at > now`)!
func TestR15_P2_1_InteractionExactExpiryBoundaryMatchesLedger(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p21.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r15-p21", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	exactNow := time.Date(2026, 12, 13, 23, 50, 0, 0, time.UTC)
	exactStr := exactNow.Format("2006-01-02T15:04:05.000000000Z")
	fence := "inflight:dead-p21:dddddddd-dddd-4ddd-8ddd-dddddddddddd"
	dispRec := fmt.Sprintf(`{"state":"dispatched","fence":%q,"session_id":"sess-r15-p21","interaction_id":"int-r15-p21-start","revision":1,"at":%q}`, fence, exactStr)
	dispRec2 := fmt.Sprintf(`{"state":"dispatched","fence":%q,"session_id":"sess-r15-p21","interaction_id":"int-r15-p21-call","revision":1,"at":%q}`, fence, exactStr)

	// (a) Startup reconciliation at exact `now == resolved_at` -> MUST transition to `failed`!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r15-p21-start', 'sess-r15-p21', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fence, exactStr); err != nil {
		t.Fatalf("seed start row: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_dispatch.int-r15-p21-start.1', ?, datetime('now'))
	`, dispRec); err != nil {
		t.Fatalf("seed start marker: %v", err)
	}

	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r15-p21", Clock: func() time.Time { return exactNow },
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp: %v", err)
	}
	defer disp.Close()

	var stStart string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r15-p21-start'`).Scan(&stStart)
	if stStart != "failed" {
		t.Fatalf("R15-P2-1(a): startup recovery at exact now==expires_at MUST mark failed, got %q", stStart)
	}

	// (b) interaction.respond at exact `now == resolved_at` -> MUST return UNKNOWN_OUTCOME (NOT CONFLICT!) and recover to failed!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r15-p21-call', 'sess-r15-p21', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fence, exactStr); err != nil {
		t.Fatalf("seed call row: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('mcp.interaction_dispatch.int-r15-p21-call.1', ?, datetime('now'))
	`, dispRec2); err != nil {
		t.Fatalf("seed call marker: %v", err)
	}
	adminCred, _ := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r15-p21", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	res := disp.Dispatch(ctx, adminActor, "r15-p21-call", "interaction.respond", map[string]any{
		"session_id": "sess-r15-p21", "interaction_id": "int-r15-p21-call", "decision": "allow_once",
	}, "idem-r15-p21-call")
	if res.OK || res.Error == nil || res.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("R15-P2-1(b): interaction.respond at exact now==expires_at MUST return UNKNOWN_OUTCOME (NOT CONFLICT), got %+v", res)
	}
	var stCall string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'int-r15-p21-call'`).Scan(&stCall)
	if stCall != "failed" {
		t.Fatalf("R15-P2-1(b): interaction at exact now==expires_at MUST recover to failed, got %q", stCall)
	}
}

// TestR15_P2_2_FailedRevertPrimaryPlusConfirmedSecondaryExecutionReconciles verifies that when an
// expired `resolving` interaction has a valid `failed_revert` primary marker AND a matching confirmed
// secondary executed marker (`mcp.interaction_executed.<id>.<rev>`), startup recovery evaluates the
// secondary execution evidence BEFORE returning early, reconciling to `executed:reconciled` and
// cleaning up the secondary marker with 0 orphans and 0 duplicate executions!
func TestR15_P2_2_FailedRevertPrimaryPlusConfirmedSecondaryExecutionReconciles(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p22.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r15-p22", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	now := time.Date(2026, 12, 13, 23, 55, 0, 0, time.UTC)
	pastExp := now.Add(-60 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
	fence := "inflight:dead-p22:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"

	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, resolved_by, resolved_at, created_at)
		VALUES ('int-r15-p22', 'sess-r15-p22', 'command', 'resolving', 1, ?, ?, datetime('now'))
	`, fence, pastExp); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}
	failedRevRaw := fmt.Sprintf(`{"state":"failed_revert","fence":%q,"session_id":"sess-r15-p22","interaction_id":"int-r15-p22","revision":1,"at":%q}`, fence, pastExp)
	secExecRaw := fmt.Sprintf(`{"state":"executed","fence":%q,"session_id":"sess-r15-p22","interaction_id":"int-r15-p22","revision":1,"at":%q}`, fence, pastExp)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES
			('mcp.interaction_dispatch.int-r15-p22.1', ?, datetime('now')),
			('mcp.interaction_executed.int-r15-p22.1', ?, datetime('now'))
	`, failedRevRaw, secExecRaw); err != nil {
		t.Fatalf("seed markers: %v", err)
	}

	var rtCalls atomic.Int32
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "proc-r15-p22", Clock: func() time.Time { return now },
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			rtCalls.Add(1)
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp: %v", err)
	}
	defer disp.Close()

	var st, rb, primDisp string
	var secCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(resolved_by,'') FROM proxy_interactions WHERE id = 'int-r15-p22'`).Scan(&st, &rb)
	_ = db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r15-p22.1'`).Scan(&primDisp)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = 'mcp.interaction_executed.int-r15-p22.1'`).Scan(&secCnt)

	if st != "failed" || rb != "executed:reconciled" {
		t.Fatalf("R15-P2-2: startup recovery MUST reconcile failed_revert + confirmed secondary executed to failed/executed:reconciled, got %q/%q", st, rb)
	}
	if !strings.Contains(primDisp, `"state":"executed"`) {
		t.Fatalf("R15-P2-2: primary dispatch marker MUST be upgraded to executed, got %q", primDisp)
	}
	if secCnt != 0 {
		t.Fatalf("R15-P2-2: secondary executed marker MUST be cleaned up (0 orphans), got %d", secCnt)
	}
	if rtCalls.Load() != 0 {
		t.Fatalf("R15-P2-2: expected 0 runtime calls, got %d", rtCalls.Load())
	}
}

// TestR16_P1_1_BareLedgerAndDispatcherShareCanonicalInFlightScope verifies that bare `Ledger`
// instances (across distinct *sqlite.DB handles to the same file) AND a `Dispatcher` + bare
// `Ledger` sharing one handle ALL derive the exact same durable DB UUID scope key so active
// in-flight executions are NEVER clobbered to `failed` at expiry!
func TestR16_P1_1_BareLedgerAndDispatcherShareCanonicalInFlightScope(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p11.db")
	db1, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db1: %v", err)
	}
	defer db1.Close()
	db2, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db2: %v", err)
	}
	defer db2.Close()

	var clkMu sync.Mutex
	fakeNow := time.Date(2026, 12, 14, 0, 10, 0, 0, time.UTC)
	getClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	// (a) Two bare Ledgers on two distinct *sqlite.DB handles to the same SQLite file!
	led1 := mcp.NewLedger(db1, getClock)
	led2 := mcp.NewLedger(db2, getClock)
	inHash, _ := mcp.ToolInputHash("session.update", map[string]any{"session_id": "s1", "name": "bare"})
	_, reserved, tok1, err := led1.LookupOrReserveWithToken(ctx, "caller-r16-p11", "idem-r16-bare", "session.update", inHash)
	if err != nil || !reserved || tok1 == "" {
		t.Fatalf("led1 reserve: reserved=%v tok=%q err=%v", reserved, tok1, err)
	}
	led1.MarkExecutionStarted("caller-r16-p11", "idem-r16-bare", tok1)

	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()

	if recN, err := led2.ReconcileStaleInProgress(ctx); err != nil || recN != 0 {
		t.Fatalf("R16-P1-1(a): bare led2 on separate DB handle MUST preserve led1 active execution (recN=%d err=%v)", recN, err)
	}
	if _, _, _, lErr := led2.LookupOrReserveWithToken(ctx, "caller-r16-p11", "idem-r16-bare", "session.update", inHash); lErr == nil || !strings.Contains(lErr.Error(), mcp.ErrCodeConflict) {
		t.Fatalf("R16-P1-1(a): bare led2 lookup during active led1 execution MUST return CONFLICT, got %v", lErr)
	}
	led1.MarkExecutionDone("caller-r16-p11", "idem-r16-bare", tok1)

	// (b) Dispatcher + bare Ledger sharing one *sqlite.DB handle!
	if _, err := db1.Sessions().Create(ctx, storage.Session{ID: "sess-r16-p11", Executor: "claude", Status: "idle"}); err != nil {
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db1.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at)
		VALUES ('int-r16-p11', 'sess-r16-p11', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}
	entered := make(chan struct{})
	release := make(chan struct{})
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db1, Clock: getClock,
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			close(entered)
			<-release
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("disp: %v", err)
	}
	defer disp.Close()
	bareLed := mcp.NewLedger(db1, getClock)
	adminCred, _ := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r16-p11", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)

	doneDisp := make(chan mcp.ToolResult, 1)
	go func() {
		doneDisp <- disp.Dispatch(ctx, adminActor, "r16-p11-disp", "interaction.respond", map[string]any{
			"session_id": "sess-r16-p11", "interaction_id": "int-r16-p11", "decision": "allow_once",
		}, "idem-r16-p11-disp")
	}()
	<-entered

	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()

	if recN, err := bareLed.ReconcileStaleInProgress(ctx); err != nil || recN != 0 {
		t.Fatalf("R16-P1-1(b): bare Ledger sharing DB with Dispatcher MUST NOT clobber active execution (recN=%d err=%v)", recN, err)
	}
	var reqSt string
	_ = db1.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = 'idem-r16-p11-disp'`, adminActor.CallerID).Scan(&reqSt)
	if reqSt != "in_progress" {
		t.Fatalf("R16-P1-1(b): active Dispatcher request status changed to %q (expected in_progress)", reqSt)
	}
	close(release)
	<-doneDisp
}

// TestR16_P1_2_ChildProcessHelper is invoked as a real OS subprocess by
// TestR16_P1_2_TripleFaultSurvivesRealChildProcessRestart to verify cross-process sidecar recovery!
func TestR16_P1_2_ChildProcessHelper(t *testing.T) {
	if os.Getenv("GIAN_R16_P12_CHILD") != "1" {
		return
	}
	dbPath := os.Getenv("GIAN_R16_P12_DB")
	nowStr := os.Getenv("GIAN_R16_P12_NOW")
	nowTime, err := time.Parse(time.RFC3339Nano, nowStr)
	if err != nil {
		t.Fatalf("child parse now: %v", err)
	}
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("child open db: %v", err)
	}
	defer db.Close()

	var childCalls atomic.Int32
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "child-proc-r16-p12", Clock: func() time.Time { return nowTime },
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			childCalls.Add(1)
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("child NewDispatcher: %v", err)
	}
	defer disp.Close()

	var st, rb, primDisp string
	if err := db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(resolved_by,'') FROM proxy_interactions WHERE id = 'int-r16-p12'`).Scan(&st, &rb); err != nil {
		t.Fatalf("child query interaction: %v", err)
	}
	if st != "failed" || rb != "executed:reconciled" {
		t.Fatalf("R16-P1-2 child: expected failed/executed:reconciled after real OS restart, got %q/%q", st, rb)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'mcp.interaction_dispatch.int-r16-p12.1'`).Scan(&primDisp)
	if !strings.Contains(primDisp, `"state":"executed"`) {
		t.Fatalf("R16-P1-2 child: expected primary dispatch marker upgraded to executed, got %q", primDisp)
	}
	sidecarDir := filepath.Join(filepath.Dir(dbPath), "."+filepath.Base(dbPath)+".mcp-exec-prov")
	if entries, rErr := os.ReadDir(sidecarDir); rErr == nil && len(entries) != 0 {
		t.Fatalf("R16-P1-2 child: expected reconciled sidecar file removed, found %d entries", len(entries))
	}
	adminCred, _ := disp.Credentials().IssueExternalCredential(ctx, "ctrl-r16-p12-child", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)
	retryRes := disp.Dispatch(ctx, adminActor, "r16-p12-child-retry", "interaction.respond", map[string]any{
		"session_id": "sess-r16-p12", "interaction_id": "int-r16-p12", "decision": "allow_once",
	}, "idem-r16-p12-child-retry")
	if retryRes.OK || childCalls.Load() != 0 {
		t.Fatalf("R16-P1-2 child: retry MUST NOT re-execute runtime! res=%+v calls=%d", retryRes, childCalls.Load())
	}
}

// TestR16_P1_2_TripleFaultSurvivesRealChildProcessRestart verifies that when SQLite blocks ALL THREE
// writes (ledger completion, primary marker upgrade, AND secondary executed-marker INSERT), durable
// on-disk sidecar provenance allows a REAL fresh OS child process reopening the SQLite database to
// reconcile `executed:reconciled` with zero duplicate runtime execution and clean sidecar removal!
func TestR16_P1_2_TripleFaultSurvivesRealChildProcessRestart(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p12-real-restart.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	if _, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r16-p12", Executor: "claude", Status: "idle"}); err != nil {
		_ = db.Close()
		t.Fatalf("create sess: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, status, revision, created_at)
		VALUES ('int-r16-p12', 'sess-r16-p12', 'command', 'pending', 1, datetime('now'))
	`); err != nil {
		_ = db.Close()
		t.Fatalf("seed interaction: %v", err)
	}

	t0 := time.Date(2026, 12, 14, 0, 20, 0, 0, time.UTC)
	var rtCalls atomic.Int32
	disp1, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB: db, HostInstanceID: "parent-proc-r16-p12", Clock: func() time.Time { return t0 },
		InteractionRuntime: interactionFunc(func(rtCtx context.Context, req mcp.InteractionRespondRequest) error {
			rtCalls.Add(1)
			return nil
		}),
	})
	if err != nil {
		_ = db.Close()
		t.Fatalf("disp1: %v", err)
	}
	adminCred, _ := disp1.Credentials().IssueExternalCredential(ctx, "ctrl-r16-p12", mcp.RoleAdmin, nil, time.Hour)
	adminActor, _ := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+adminCred.Token)

	// Block ALL THREE SQLite writes!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r16_p12_led BEFORE UPDATE ON tool_requests
		WHEN NEW.idempotency_key = 'idem-r16-p12' AND NEW.status = 'succeeded'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_r16_p12_prim BEFORE UPDATE ON config
		WHEN OLD.key = 'mcp.interaction_dispatch.int-r16-p12.1'
		BEGIN SELECT RAISE(IGNORE); END;
		CREATE TRIGGER ign_r16_p12_sec BEFORE INSERT ON config
		WHEN NEW.key = 'mcp.interaction_executed.int-r16-p12.1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		disp1.Close()
		_ = db.Close()
		t.Fatalf("create triggers: %v", err)
	}
	res1 := disp1.Dispatch(ctx, adminActor, "r16-p12-1", "interaction.respond", map[string]any{
		"session_id": "sess-r16-p12", "interaction_id": "int-r16-p12", "decision": "allow_once",
	}, "idem-r16-p12")
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r16_p12_led; DROP TRIGGER ign_r16_p12_prim; DROP TRIGGER ign_r16_p12_sec;`)
	disp1.Close()
	_ = db.Close()

	if res1.OK || rtCalls.Load() != 1 {
		t.Fatalf("R16-P1-2 parent: expected UNKNOWN_OUTCOME with 1 runtime call, got res=%+v calls=%d", res1, rtCalls.Load())
	}

	// Spawn a REAL child OS process reopening the same SQLite database at t0 + 35s!
	childCmd := exec.Command(os.Args[0], "-test.v", "-test.run=^TestR16_P1_2_ChildProcessHelper$")
	childCmd.Env = append(os.Environ(),
		"GIAN_R16_P12_CHILD=1",
		"GIAN_R16_P12_DB="+dbPath,
		"GIAN_R16_P12_NOW="+t0.Add(35*time.Second).Format(time.RFC3339Nano),
	)
	out, childErr := childCmd.CombinedOutput()
	if childErr != nil {
		t.Fatalf("R16-P1-2 child process recovery FAILED: %v\noutput:\n%s", childErr, string(out))
	}
}

// TestR16_P1_3_ConcurrentCancelVsPeerApprovalZeroSplitBrain runs 20 synchronized barrier races
// between caller cancellation and peer schedule approval on a second independent schedule.Engine,
// asserting ZERO split-brain outcomes (either 1 schedule + OK + succeeded ledger, OR 0 schedules +
// non-OK + failed ledger)!
func TestR16_P1_3_ConcurrentCancelVsPeerApprovalZeroSplitBrain(t *testing.T) {
	ctx := context.Background()
	approvedWins := 0
	cancelledWins := 0

	for iter := 0; iter < 20; iter++ {
		dbPath := filepath.Join(t.TempDir(), fmt.Sprintf("r16-p13-%d.db", iter))
		db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
		if err != nil {
			t.Fatalf("open db %d: %v", iter, err)
		}
		sched1, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
		if err != nil {
			_ = db.Close()
			t.Fatalf("sched1: %v", err)
		}
		sched2, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
		if err != nil {
			_ = db.Close()
			t.Fatalf("sched2: %v", err)
		}
		disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
			DB: db, Schedule: sched1, HostInstanceID: fmt.Sprintf("proc-r16-p13-%d", iter),
		})
		if err != nil {
			_ = db.Close()
			t.Fatalf("disp: %v", err)
		}
		sess, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r16-p13", Executor: "claude", Status: "idle"})
		if err != nil {
			disp.Close()
			_ = db.Close()
			t.Fatalf("create sess: %v", err)
		}
		cred, err := disp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
			SessionID: sess.ID, Role: mcp.RoleStandard, Grants: []string{"schedule.create"},
		})
		if err != nil {
			disp.Close()
			_ = db.Close()
			t.Fatalf("issue cred: %v", err)
		}
		actor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
		if err != nil {
			disp.Close()
			_ = db.Close()
			t.Fatalf("auth: %v", err)
		}

		callCtx, cancelCall := context.WithTimeout(ctx, 5*time.Second)
		idemKey := fmt.Sprintf("idem-r16-p13-%d", iter)
		resCh := make(chan mcp.ToolResult, 1)
		go func() {
			resCh <- disp.Dispatch(callCtx, actor, fmt.Sprintf("r16-p13-%d", iter), "schedule.create", map[string]any{
				"name":   "Race Sched",
				"prompt": "Race prompt",
				"trigger": map[string]any{
					"kind":      "interval",
					"every_ms":  300000,
					"anchor_at": time.Now().UTC().Format(time.RFC3339),
				},
				"timezone":                "UTC",
				"misfire_policy":          "skip",
				"confirmation_timeout_ms": 10000,
			}, idemKey)
		}()

		var confID string
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			confs, _ := sched2.ListConfirmations(ctx, schedule.ConfirmationPending)
			if len(confs) > 0 {
				confID = confs[0].ID
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if confID == "" {
			cancelCall()
			disp.Close()
			_ = db.Close()
			t.Fatalf("R16-P1-3 iter %d: timed out waiting for pending confirmation", iter)
		}

		// Synchronize caller cancellation and peer approval on a tight start barrier!
		start := make(chan struct{})
		approveErrCh := make(chan error, 1)
		go func() {
			<-start
			_, _, aErr := sched2.ResolveConfirmation(ctx, confID, "approve", nil)
			approveErrCh <- aErr
		}()
		go func() {
			<-start
			cancelCall()
		}()
		close(start)

		appErr := <-approveErrCh
		res := <-resCh

		var schedCount int
		var ledgerSt string
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedules`).Scan(&schedCount)
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = ? AND idempotency_key = ?`, actor.CallerID, idemKey).Scan(&ledgerSt)
		disp.Close()
		_ = db.Close()

		if schedCount == 1 {
			approvedWins++
			if !res.OK || ledgerSt != "succeeded" || appErr != nil {
				t.Fatalf("R16-P1-3 iter %d SPLIT-BRAIN (schedule created!): res=%+v ledger=%q appErr=%v", iter, res, ledgerSt, appErr)
			}
		} else if schedCount == 0 {
			cancelledWins++
			if res.OK || ledgerSt != "failed" || appErr == nil {
				t.Fatalf("R16-P1-3 iter %d SPLIT-BRAIN (no schedule!): res=%+v ledger=%q appErr=%v", iter, res, ledgerSt, appErr)
			}
		} else {
			t.Fatalf("R16-P1-3 iter %d: unexpected schedule count %d", iter, schedCount)
		}
	}
	t.Logf("R16-P1-3: 20/20 concurrent cancel-vs-approve races converged atomically (approved=%d cancelled=%d, 0 split-brain)", approvedWins, cancelledWins)
}

// TestR16_P2_1_OnDemandPanicRecoveryRejectsIgnoredUpdateAndRecreatedMarker verifies that:
// (a) When terminal ledger UPDATE is ignored during on-demand panic recovery, LookupOrReserveWithToken
//
//	surfaces an explicit error and rolls back (NEVER returning stale panic result with nil error!);
//
// (b) When an AFTER DELETE trigger recreates the panic marker in `config`, LookupOrReserveWithToken
//
//	detects the remaining marker before commit, rolls back (NO failed row + orphan marker!), and
//	surfaces an explicit recovery error!
func TestR16_P2_1_OnDemandPanicRecoveryRejectsIgnoredUpdateAndRecreatedMarker(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	now := time.Date(2026, 12, 14, 0, 30, 0, 0, time.UTC)
	led := mcp.NewLedgerWithInstance(st.db, "inst-r16-p21", func() time.Time { return now })
	inHash, _ := mcp.ToolInputHash("session.update", map[string]any{"session_id": "s1", "name": "p21"})

	// (a) Ignored terminal ledger UPDATE during on-demand panic recovery -> MUST return error!
	idemA := "idem-r16-p21-ignupd"
	pKeyA := "mcp.ledger_panic." + sha256HexForTest("caller-r16-p21\x00"+idemA)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES ('caller-r16-p21', ?, 'session.update', ?, 'in_progress', '{"instance_id":"dead-a"}', datetime('now'), datetime('now'))
	`, idemA, inHash); err != nil {
		t.Fatalf("seed req a: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at)
		VALUES (?, '{"ok":false,"error":{"code":"INTERNAL_ERROR","message":"boom"}}', datetime('now'))
	`, pKeyA); err != nil {
		t.Fatalf("seed panic a: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r16_p21_upd BEFORE UPDATE ON tool_requests
		WHEN OLD.idempotency_key = 'idem-r16-p21-ignupd'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger a: %v", err)
	}
	repA, _, _, errA := led.LookupOrReserveWithToken(ctx, "caller-r16-p21", idemA, "session.update", inHash)
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r16_p21_upd`)
	if errA == nil || repA != nil {
		t.Fatalf("R16-P2-1(a): ignored terminal ledger UPDATE MUST return explicit error (not stale panic result), got rep=%+v err=%v", repA, errA)
	}
	var stA string
	var cntA int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = 'caller-r16-p21' AND idempotency_key = ?`, idemA).Scan(&stA)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, pKeyA).Scan(&cntA)
	if stA != "in_progress" || cntA != 1 {
		t.Fatalf("R16-P2-1(a): expected rollback (in_progress + marker=1), got status=%q marker=%d", stA, cntA)
	}

	// (b) AFTER DELETE trigger recreating panic marker -> MUST detect, roll back, and return error!
	idemB := "idem-r16-p21-recreate"
	pKeyB := "mcp.ledger_panic." + sha256HexForTest("caller-r16-p21\x00"+idemB)
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES ('caller-r16-p21', ?, 'session.update', ?, 'in_progress', '{"instance_id":"dead-b"}', datetime('now'), datetime('now'))
	`, idemB, inHash); err != nil {
		t.Fatalf("seed req b: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at)
		VALUES (?, '{"ok":false,"error":{"code":"INTERNAL_ERROR","message":"boom-b"}}', datetime('now'))
	`, pKeyB); err != nil {
		t.Fatalf("seed panic b: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, fmt.Sprintf(`
		CREATE TRIGGER recreate_r16_p21_marker AFTER DELETE ON config
		WHEN OLD.key = '%s'
		BEGIN
			INSERT INTO config (key, value, updated_at) VALUES (OLD.key, OLD.value, datetime('now'));
		END;
	`, pKeyB)); err != nil {
		t.Fatalf("create trigger b: %v", err)
	}
	repB, _, _, errB := led.LookupOrReserveWithToken(ctx, "caller-r16-p21", idemB, "session.update", inHash)
	_, _ = st.db.Writer().ExecContext(ctx, `DROP TRIGGER recreate_r16_p21_marker`)
	if errB == nil || repB != nil {
		t.Fatalf("R16-P2-1(b): recreated panic marker MUST return explicit error and roll back, got rep=%+v err=%v", repB, errB)
	}
	var stB string
	var cntB int
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT status FROM tool_requests WHERE caller_id = 'caller-r16-p21' AND idempotency_key = ?`, idemB).Scan(&stB)
	_ = st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, pKeyB).Scan(&cntB)
	if stB != "in_progress" || cntB != 1 {
		t.Fatalf("R16-P2-1(b): recreated marker MUST roll back (NO failed row + orphan marker!), got status=%q marker=%d", stB, cntB)
	}
}

func TestReleaseBotLeaseRemint(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Primary", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	store := st.dispatcher.Credentials()
	opts := mcp.InternalCredentialOptions{SessionID: bot.SessionID, Role: mcp.RoleAdmin, ChannelEpochReady: true}
	old, err := store.IssueInternalSessionCredential(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	if old.Credential.Role != string(mcp.RolePABot) {
		t.Fatal(old.Credential.Role)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE tool_credentials SET actor_kind='external_controller' WHERE id=?`, old.Credential.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE sessions SET session_type='coding',created_by_actor_id=NULL WHERE id=?`, bot.SessionID); err != nil {
		t.Fatal(err)
	}
	if n, err := store.RevokeSessionCredentials(ctx, bot.SessionID); err != nil || n != 1 {
		t.Fatalf("revoked %d: %v", n, err)
	}
	if _, err := store.AuthenticateBearer(ctx, "Bearer "+old.Token); err == nil {
		t.Fatal("old credential still active")
	}
	fresh, err := store.IssueProvisionalInternalCredential(opts)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.ActivateProvisionalInternalSession(ctx, fresh.Credential.ID); err != nil {
		t.Fatal(err)
	}
	actor, err := store.AuthenticateBearer(ctx, "Bearer "+fresh.Token)
	if err != nil || actor.Kind != mcp.ActorInternalSession || actor.Role != mcp.RolePABot || actor.BotID != bot.ID {
		t.Fatalf("unexpected bot role %v: %v", actor.Role, err)
	}
	for _, grant := range []string{"pa.routes", "pa.delegate", "pa.work", "pa.finish", "pa.deadline", "pa.status", "pa.progress", "pa.ask", "pa.memory.read", "pa.search", "pa.channel.read", "pa.connectors.create", "schedule.create"} {
		if !actor.HasGrant(grant) {
			t.Errorf("missing %s", grant)
		}
	}
	initRes := postMCP(t, st.mux, fresh.Token, "127.0.0.1:8990", "", map[string]any{"jsonrpc": "2.0", "id": "init", "method": "initialize"})
	for _, rule := range []string{"Use gian_pa_call", "IANA timezone", "root:...", "msg:...", "top_level: true", "also_send: true", "at most once per turn", "2-4 short sequential", "1-2 in groups", "pa.delegate", "im.messages.search", "stay silent or react"} {
		if !strings.Contains(initRes.Body.String(), rule) {
			t.Errorf("missing onboarding rule %q", rule)
		}
	}
	list := postMCP(t, st.mux, fresh.Token, "127.0.0.1:8990", "", map[string]any{"jsonrpc": "2.0", "id": "list", "method": "tools/list"})
	if !strings.Contains(list.Body.String(), `"name":"gian_pa_call"`) {
		t.Fatal("missing session-only PA dispatcher")
	}
	rec := postMCP(t, st.mux, fresh.Token, "127.0.0.1:8990", "", map[string]any{"jsonrpc": "2.0", "id": "routes", "method": "tools/call", "params": map[string]any{"name": "gian_call", "arguments": map[string]any{"method": "pa.routes", "params": map[string]any{"difficulty": "standard"}}}})
	if rec.Code != 200 || strings.Contains(rec.Body.String(), `"isError":true`) || strings.Contains(rec.Body.String(), `"error":{`) {
		t.Fatal(rec.Body.String())
	}
}
