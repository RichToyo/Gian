package session

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type recordedCatalogResolve struct {
	PID             int            `json:"pid"`
	CatalogRevision string         `json:"catalogRevision"`
	SessionID       string         `json:"sessionId"`
	StreamID        string         `json:"streamId"`
	TurnConfig      map[string]any `json:"turnConfig"`
}

func readRecordedCatalogResolves(t *testing.T, path string) []recordedCatalogResolve {
	t.Helper()
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatalf("read recorded catalog.resolve calls: %v", err)
	}
	var out []recordedCatalogResolve
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var rec recordedCatalogResolve
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("unmarshal recorded catalog.resolve line %q: %v", line, err)
		}
		out = append(out, rec)
	}
	return out
}

func newCatalogResolveTestManager(t *testing.T, scope, recordPath string) (*Manager, *sqlite.DB, *http.ServeMux, string) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsDir := t.TempDir()
	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{
		Name: "CatalogResolveWS",
		Path: wsDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:                 db,
		Bus:                bus.New(),
		Supervisor:         proxy.NewSupervisor(),
		DataDir:            dir,
		AutoSpawnOnInspect: true,
		ProxySpawner: func(_ context.Context, _ storage.Session, _ string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: exe,
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:      "antigravity",
					PluginDataDir: dir,
					UserHome:      dir,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":                "1",
						"GIAN_TEST_PROXY_PLUGIN_ID":              "antigravity",
						"GIAN_TEST_PROXY_SCOPE":                  scope,
						"GIAN_TEST_PROXY_RECORD_CATALOG_RESOLVE": recordPath,
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)
	return mgr, db, mux, wsRec.ID
}

func postCatalogResolve(t *testing.T, mux *http.ServeMux, path string, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestHandleResolveProxyCatalog_SessionAndStreamInvariant(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	recordPath := filepath.Join(t.TempDir(), "catalog-resolve.jsonl")
	mgr, _, mux, wsID := newCatalogResolveTestManager(t, "shared", recordPath)

	name := "AGY Session"
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &wsID,
		Executor:    "antigravity",
		Name:        &name,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	mgr.liveMu.RLock()
	liveStreamID := mgr.live[sess.ID].streamID
	liveClient := mgr.live[sess.ID].client
	mgr.liveMu.RUnlock()
	if liveStreamID == "" {
		t.Fatalf("expected non-empty live streamID")
	}

	// 1. Live session: browser sends sessionId only (no streamId) -> host attaches streamId.
	rec := postCatalogResolve(t, mux, "/api/proxy/antigravity/catalog/resolve", map[string]any{
		"catalogRevision": "cat-live",
		"sessionId":       sess.ID,
		"sessionConfig":   map[string]any{},
		"turnConfig":      map[string]any{"thinking": "high"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("live session catalog.resolve: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Idle/restarted session (no active stream in m.live) -> host omits both sessionId and streamId.
	rec = postCatalogResolve(t, mux, "/api/proxy/antigravity/catalog/resolve", map[string]any{
		"catalogRevision": "cat-idle",
		"sessionId":       "idle-or-restarted-session",
		"sessionConfig":   map[string]any{},
		"turnConfig":      map[string]any{"thinking": "medium"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("idle session catalog.resolve: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Live entry with empty streamId -> host omits both sessionId and streamId.
	mgr.liveMu.Lock()
	mgr.live[sess.ID].streamID = ""
	mgr.liveMu.Unlock()
	rec = postCatalogResolve(t, mux, "/api/proxy/antigravity/catalog/resolve", map[string]any{
		"catalogRevision": "cat-empty-stream",
		"sessionId":       sess.ID,
		"sessionConfig":   map[string]any{},
		"turnConfig":      map[string]any{"thinking": "low"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("empty-stream session catalog.resolve: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Stray streamId without sessionId -> 400 Bad Request, not forwarded to proxy.
	rec = postCatalogResolve(t, mux, "/api/proxy/antigravity/catalog/resolve", map[string]any{
		"catalogRevision": "cat-stray-stream",
		"streamId":        liveStreamID,
		"sessionConfig":   map[string]any{},
		"turnConfig":      map[string]any{},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("stray streamId: expected 400, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Direct Client.CatalogResolve still enforces protocol invariant.
	_, err = liveClient.CatalogResolve(ctx, proxy.CatalogResolveParams{
		CatalogRevision: "cat-1",
		SessionID:       sess.ID,
	})
	if !errors.Is(err, proxy.ErrProtocolViolation) {
		t.Fatalf("expected ErrProtocolViolation for direct sessionId-only call, got %v", err)
	}

	calls := readRecordedCatalogResolves(t, recordPath)
	if len(calls) != 3 {
		t.Fatalf("expected 3 forwarded catalog.resolve calls, got %d: %+v", len(calls), calls)
	}
	if calls[0].SessionID != sess.ID || calls[0].StreamID != liveStreamID {
		t.Fatalf("call[0] (live) = %+v, want sessionId=%q streamId=%q", calls[0], sess.ID, liveStreamID)
	}
	if calls[1].SessionID != "" || calls[1].StreamID != "" {
		t.Fatalf("call[1] (idle) = %+v, want both sessionId and streamId omitted", calls[1])
	}
	if calls[2].SessionID != "" || calls[2].StreamID != "" {
		t.Fatalf("call[2] (empty stream) = %+v, want both sessionId and streamId omitted", calls[2])
	}
}

func TestHandleResolveProxyCatalog_SessionScopedRoutesToOwningClient(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	recordPath := filepath.Join(t.TempDir(), "catalog-resolve-scoped.jsonl")
	mgr, _, mux, wsID := newCatalogResolveTestManager(t, "session", recordPath)

	s1, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsID, Executor: "antigravity"})
	if err != nil {
		t.Fatalf("CreateSession s1: %v", err)
	}
	s2, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsID, Executor: "antigravity"})
	if err != nil {
		t.Fatalf("CreateSession s2: %v", err)
	}

	mgr.liveMu.RLock()
	st1 := mgr.live[s1.ID].streamID
	st2 := mgr.live[s2.ID].streamID
	mgr.liveMu.RUnlock()

	for _, tc := range []struct {
		sessID   string
		streamID string
	}{
		{s1.ID, st1},
		{s2.ID, st2},
	} {
		rec := postCatalogResolve(t, mux, "/api/proxy/antigravity/catalog/resolve", map[string]any{
			"catalogRevision": "cat-scoped",
			"sessionId":       tc.sessID,
			"sessionConfig":   map[string]any{},
			"turnConfig":      map[string]any{"thinking": "high"},
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("session-scoped catalog.resolve for %s: status=%d body=%s", tc.sessID, rec.Code, rec.Body.String())
		}
	}

	calls := readRecordedCatalogResolves(t, recordPath)
	if len(calls) != 2 {
		t.Fatalf("expected 2 calls, got %d: %+v", len(calls), calls)
	}
	if calls[0].SessionID != s1.ID || calls[0].StreamID != st1 {
		t.Fatalf("call[0] = %+v, want s1=%q st1=%q", calls[0], s1.ID, st1)
	}
	if calls[1].SessionID != s2.ID || calls[1].StreamID != st2 {
		t.Fatalf("call[1] = %+v, want s2=%q st2=%q", calls[1], s2.ID, st2)
	}
	if calls[0].PID == calls[1].PID {
		t.Fatalf("expected session-scoped calls to hit distinct proxy processes, both hit pid=%d", calls[0].PID)
	}
}

func TestHandleResolveProxyCatalog_AgentScopeIsolation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	recordPath := filepath.Join(t.TempDir(), "catalog-resolve-agent.jsonl")
	mgr, _, mux, wsID := newCatalogResolveTestManager(t, "shared", recordPath)

	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsID, Executor: "antigravity"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Simulate an agent-owned live session while calling the agentless route.
	mgr.liveMu.Lock()
	mgr.live[sess.ID].agentID = "agent-other"
	mgr.liveMu.Unlock()

	rec := postCatalogResolve(t, mux, "/api/proxy/antigravity/catalog/resolve", map[string]any{
		"catalogRevision": "cat-agent-iso",
		"sessionId":       sess.ID,
		"sessionConfig":   map[string]any{},
		"turnConfig":      map[string]any{"thinking": "high"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("agent-isolated catalog.resolve: status=%d body=%s", rec.Code, rec.Body.String())
	}

	calls := readRecordedCatalogResolves(t, recordPath)
	if len(calls) != 1 {
		t.Fatalf("expected 1 call, got %d: %+v", len(calls), calls)
	}
	if calls[0].SessionID != "" || calls[0].StreamID != "" {
		t.Fatalf("expected foreign agent session identifiers to be omitted, got %+v", calls[0])
	}
}

func TestStaleThinkingCatalogReattachesOnce(t *testing.T) {
	for _, scope := range []string{"shared", "session"} {
		t.Run(scope, func(t *testing.T) {
			log := filepath.Join(t.TempDir(), "calls")
			m, _, mux, ws := newCatalogResolveTestManager(t, scope, log)
			spawn := m.proxySpawner
			m.proxySpawner = func(ctx context.Context, s storage.Session, cwd string) (proxy.SpawnSpec, error) {
				spec, err := spawn(ctx, s, cwd)
				if _, statErr := os.Stat(log); os.IsNotExist(statErr) {
					spec.EnvOptions.ExtraOverrides["GIAN_TEST_STALE_CATALOG"] = "1"
				}
				spec.EnvOptions.ExtraOverrides["GIAN_TEST_PROXY_DISABLE_CAPS"] = "session.replay,session.fork,session.fork.atTurn"
				return spec, err
			}
			sess, err := m.CreateSession(t.Context(), CreateSessionInput{WorkspaceID: &ws, Executor: "antigravity"})
			if err != nil {
				t.Fatal(err)
			}
			rec := postCatalogResolve(t, mux, "/api/proxy/antigravity/catalog/resolve", map[string]any{"sessionId": sess.ID, "turnConfig": map[string]any{"thinking": "high"}})
			calls := readRecordedCatalogResolves(t, log)
			if rec.Code != 200 || len(calls) != 2 || (calls[0].StreamID == calls[1].StreamID && calls[0].PID == calls[1].PID) || calls[1].SessionID != sess.ID || calls[1].TurnConfig["thinking"] != "high" {
				t.Fatalf("status %d: %s calls=%+v", rec.Code, rec.Body.String(), calls)
			}
		})
	}
}
