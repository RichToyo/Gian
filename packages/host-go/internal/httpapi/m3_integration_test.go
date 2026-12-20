package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/translate"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

type memTranslateKeyStore struct {
	key *string
}

func (m *memTranslateKeyStore) Available() bool { return true }
func (m *memTranslateKeyStore) TranslationKeyGet(context.Context) (*string, error) {
	if m.key == nil {
		return nil, nil
	}
	v := *m.key
	return &v, nil
}
func (m *memTranslateKeyStore) TranslationKeySet(_ context.Context, k *string) error {
	if k == nil {
		m.key = nil
		return nil
	}
	v := *k
	m.key = &v
	return nil
}

type stubTranslateProvider struct{}

func (stubTranslateProvider) Translate(_ context.Context, req translate.ProviderRequest) ([]string, error) {
	out := make([]string, len(req.Sources))
	for i, s := range req.Sources {
		out[i] = "[" + req.TargetLanguage + "] " + s
	}
	return out, nil
}
func (stubTranslateProvider) ListModels(context.Context, string) ([]string, error) {
	return []string{"gpt-6-astra"}, nil
}

// P0-13: End-to-end integration test exercising Workspace, FTS5 Search, and Translation routes
// through the REAL httpapi.NewHandler behind Desktop token & auth middleware, confirming zero
// route collisions with Company IM guards and validating live responses against TypeScript contracts.
func TestP0_13_M3ProductionWiringThroughHTTPAPI(t *testing.T) {
	ctx := context.Background()
	webDist := t.TempDir()
	_ = os.WriteFile(filepath.Join(webDist, "index.html"), []byte("<html>SPA</html>"), 0o600)

	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        filepath.Join(t.TempDir(), "gian-v2.db"),
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
		LogWriter:   io.Discard,
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	evBus := bus.New()
	defer evBus.Close()
	hub := ws.NewHub(ws.HubOptions{})
	defer hub.Close(ctx)

	keyStore := &memTranslateKeyStore{}
	trSvc := translate.NewService(translate.ServiceDeps{
		DB:       db,
		Keys:     keyStore,
		Provider: stubTranslateProvider{},
		Bus:      evBus,
		WSHub:    hub,
	})

	srv := httptest.NewUnstartedServer(nil)
	expectedOrigin := "http://" + srv.Listener.Addr().String()
	apiSrv := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{
			Host:           "127.0.0.1",
			Port:           8990,
			WebDist:        webDist,
			ReleaseVersion: "0.8.0",
			DesktopToken:   "desk-m3-tok",
		},
		Store:          db,
		Bus:            evBus,
		WSHub:          hub,
		ExpectedOrigin: expectedOrigin,
		Translate:      trSvc,
	})
	srv.Config.Handler = apiSrv
	srv.Start()
	defer func() {
		srv.Close()
		_ = apiSrv.Close()
	}()

	doReq := func(method, path string, body string) *http.Response {
		t.Helper()
		var rdr io.Reader
		if body != "" {
			rdr = bytes.NewBufferString(body)
		}
		req, err := http.NewRequest(method, srv.URL+path, rdr)
		if err != nil {
			t.Fatalf("new req %s %s: %v", method, path, err)
		}
		req.Header.Set(httpapi.DesktopTokenHeader, "desk-m3-tok")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do %s %s: %v", method, path, err)
		}
		return resp
	}

	// 1. Desktop token enforcement still applies to ALL M3 routes!
	for _, unauthPath := range []string{"/api/workspaces", "/api/search?q=hello", "/api/translation/openai/key"} {
		resp, err := http.Get(srv.URL + unauthPath)
		if err != nil {
			t.Fatalf("unauth GET %s: %v", unauthPath, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 without desktop token on %s, got %d", unauthPath, resp.StatusCode)
		}
	}

	// 2. Workspace CRUD + Safe File Write + Sandboxed Raw Preview through real httpapi.NewHandler!
	repoDir := filepath.Join(t.TempDir(), "myrepo")
	if err := os.MkdirAll(repoDir, 0o700); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "index.html"), []byte("<h1>Hello</h1>"), 0o600); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "note.txt"), []byte("initial"), 0o600); err != nil {
		t.Fatalf("write note.txt: %v", err)
	}

	createBody, _ := json.Marshal(map[string]any{"name": "myrepo", "path": repoDir})
	wsResp := doReq(http.MethodPost, "/api/workspaces", string(createBody))
	var createdWrap struct {
		Workspace map[string]any `json:"workspace"`
	}
	_ = json.NewDecoder(wsResp.Body).Decode(&createdWrap)
	wsResp.Body.Close()
	if (wsResp.StatusCode != http.StatusOK && wsResp.StatusCode != http.StatusCreated) || createdWrap.Workspace == nil {
		t.Fatalf("POST /api/workspaces failed: status=%d body=%+v", wsResp.StatusCode, createdWrap)
	}
	wsID, _ := createdWrap.Workspace["id"].(string)

	// GET /api/working_trees returns workspace primary working tree with real TS wire fields.
	wtResp := doReq(http.MethodGet, "/api/working_trees", "")
	wtRaw, _ := io.ReadAll(wtResp.Body)
	wtResp.Body.Close()
	if wtResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/working_trees failed: %d %s", wtResp.StatusCode, string(wtRaw))
	}

	// Read file -> get sha256 -> write with matching base_sha256 -> stale hash returns 409.
	fResp := doReq(http.MethodGet, "/api/workspaces/"+wsID+"/file?path=note.txt", "")
	fRaw, _ := io.ReadAll(fResp.Body)
	fResp.Body.Close()
	if fResp.StatusCode != http.StatusOK {
		t.Fatalf("GET file failed: %d %s", fResp.StatusCode, string(fRaw))
	}
	var fPayload map[string]any
	_ = json.Unmarshal(fRaw, &fPayload)
	origSHA, _ := fPayload["sha256"].(string)

	putOKBody, _ := json.Marshal(map[string]any{"path": "note.txt", "content": "updated", "base_sha256": origSHA})
	putResp := doReq(http.MethodPut, "/api/workspaces/"+wsID+"/file", string(putOKBody))
	putRaw, _ := io.ReadAll(putResp.Body)
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT file failed: %d %s", putResp.StatusCode, string(putRaw))
	}
	// Stale base_sha256 -> 409 Conflict!
	staleResp := doReq(http.MethodPut, "/api/workspaces/"+wsID+"/file", string(putOKBody))
	staleResp.Body.Close()
	if staleResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on stale base_sha256, got %d", staleResp.StatusCode)
	}

	// P0-10: Raw HTML preview carries sandbox CSP + X-Frame-Options: DENY!
	rawResp := doReq(http.MethodGet, "/api/working_trees/ws:"+wsID+"/raw?path=index.html", "")
	rawResp.Body.Close()
	if rawResp.StatusCode != http.StatusOK ||
		!strings.Contains(rawResp.Header.Get("Content-Security-Policy"), "sandbox") ||
		rawResp.Header.Get("X-Frame-Options") != "DENY" {
		t.Fatalf("expected sandboxed HTML preview headers, got status=%d csp=%q xfo=%q",
			rawResp.StatusCode, rawResp.Header.Get("Content-Security-Policy"), rawResp.Header.Get("X-Frame-Options"))
	}

	// 3. FTS5 Search through real httpapi.NewHandler (visible session indexed; hidden session excluded!).
	visSess, err := db.Sessions().Create(ctx, storage.Session{
		WorkspaceID: &wsID,
		Executor:    "claude",
		Name:        strPtr("Production Wiring Session"),
	})
	if err != nil {
		t.Fatalf("create visible session: %v", err)
	}
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES ('t-vis-1', ?, 1, 'completed', '[]', '{}')`, visSess.ID)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence) VALUES ('e-vis-1', ?, 't-vis-1', 'c1', 'assistant.message', '{"text":"hyperion-wiring-token"}', 1)`, visSess.ID)

	reidxResp := doReq(http.MethodPost, "/api/search/reindex", "")
	reidxResp.Body.Close()
	if reidxResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/search/reindex failed: %d", reidxResp.StatusCode)
	}

	searchResp := doReq(http.MethodGet, "/api/search?q=hyperion-wiring", "")
	searchRaw, _ := io.ReadAll(searchResp.Body)
	searchResp.Body.Close()
	if searchResp.StatusCode != http.StatusOK || !strings.Contains(string(searchRaw), "hyperion-wiring-token") {
		t.Fatalf("GET /api/search failed: status=%d body=%s", searchResp.StatusCode, string(searchRaw))
	}

	// 4. Translation routes + PATCH /api/settings bumping ConfigRevision + Company IM non-collision!
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name, sync_state) VALUES ('chan-m3', 'channel', 'M3 Channel', 'local_only')`); err != nil {
		t.Fatalf("seed im_conversations: %v", err)
	}
	keyResp := doReq(http.MethodPut, "/api/translation/openai/key", `{"key":"sk-m3-test-key"}`)
	keyResp.Body.Close()
	if keyResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/translation/openai/key failed: %d", keyResp.StatusCode)
	}
	patchSettingsResp := doReq(http.MethodPatch, "/api/settings", `{
		"translation": {
			"agent_id": "gian:openai-translation",
			"model": "gpt-6-astra",
			"reading_language": "fr",
			"sending_language": "en"
		}
	}`)
	patchSettingsResp.Body.Close()
	if patchSettingsResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH /api/settings translation failed: %d", patchSettingsResp.StatusCode)
	}

	enResp := doReq(http.MethodPatch, "/api/im/chan-m3/translation/state", `{"enabled":true}`)
	enResp.Body.Close()
	if enResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH /api/im/chan-m3/translation/state failed: %d", enResp.StatusCode)
	}
	trReqResp := doReq(http.MethodPost, "/api/im/chan-m3/translation/requests", `{
		"requestId": "req-m3-1",
		"purpose": "read",
		"sourceId": "msg-1",
		"text": "Hello M3"
	}`)
	trReqRaw, _ := io.ReadAll(trReqResp.Body)
	trReqResp.Body.Close()
	if trReqResp.StatusCode != http.StatusOK || !strings.Contains(string(trReqRaw), "[fr] Hello M3") {
		t.Fatalf("POST /api/im/chan-m3/translation/requests failed: status=%d body=%s", trReqResp.StatusCode, string(trReqRaw))
	}

	// Verify Company IM /api/im/status still enforces IM_LOCAL_ONLY on spoofed Host (zero collision!).
	spoofReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/im/status", nil)
	spoofReq.Host = "evil.example:8990"
	spoofReq.Header.Set(httpapi.DesktopTokenHeader, "desk-m3-tok")
	spoofResp, err := http.DefaultClient.Do(spoofReq)
	if err != nil {
		t.Fatalf("spoof /api/im/status: %v", err)
	}
	spoofResp.Body.Close()
	if spoofResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 IM_LOCAL_ONLY on spoofed Host, got %d", spoofResp.StatusCode)
	}

	// 5. P0-03: Deleting the workspace preserves visSess with workspace_id IS NULL!
	delResp := doReq(http.MethodDelete, "/api/workspaces/"+wsID, "")
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /api/workspaces/%s failed: %d", wsID, delResp.StatusCode)
	}
	var nullWS *string
	if err := db.Reader().QueryRowContext(ctx, `SELECT workspace_id FROM sessions WHERE id = ?`, visSess.ID).Scan(&nullWS); err != nil {
		t.Fatalf("session disappeared after workspace deletion: %v", err)
	}
	if nullWS != nil {
		t.Fatalf("expected workspace_id IS NULL after workspace deletion, got %q", *nullWS)
	}

	// 6. Execute the ACTUAL packages/web/src/api.ts (searchGlobal, findInSession, loadSearchContext)
	// and @gian/shared validators directly against the live httpapi.NewHandler server!
	validateLiveHTTPAPIWithRealWebApiTS(t, srv.URL, "desk-m3-tok", visSess.ID, wtRaw, putRaw)
}

func validateLiveHTTPAPIWithRealWebApiTS(t *testing.T, baseURL, desktopToken, sessionID string, workingTreesJSON, fileWriteJSON []byte) {
	t.Helper()
	nodeBin := "/Applications/Gian.app/Contents/Resources/runtime/node"
	if _, err := os.Stat(nodeBin); err != nil {
		found, lookErr := exec.LookPath("node")
		if lookErr != nil {
			t.Skip("node binary not available for live TS contract check")
		}
		nodeBin = found
	}
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	repoRoot := filepath.Clean(filepath.Join(wd, "..", "..", "..", ".."))
	webApiTS := filepath.Join(repoRoot, "packages", "web", "src", "api.ts")
	sharedSrcDir := filepath.Join(repoRoot, "packages", "shared", "src")
	if _, err := os.Stat(webApiTS); err != nil {
		t.Skipf("packages/web/src/api.ts not found at %s", webApiTS)
	}

	script := `
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [baseUrl, desktopTok, sessionId, webApiPath, sharedDir, wtRaw, fwRaw] = process.argv.slice(1);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@gian/shared') return { shortCircuit: true, url: 'gian-shared-virtual:' };
    if (specifier.endsWith('.js') && (specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const tsUrl = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(tsUrl))) return { shortCircuit: true, url: tsUrl.href };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'gian-shared-virtual:') {
      const mods = ['context.ts', 'search.ts', 'translation.ts', 'web.ts', 'runtime-contracts.ts', 'inbox.ts'];
      const src = mods.map(m => 'export * from ' + JSON.stringify(pathToFileURL(sharedDir + '/' + m).href) + ';').join('\n');
      return { shortCircuit: true, format: 'module', source: src };
    }
    return nextLoad(url, context);
  },
});

const origFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const u = typeof input === 'string' && input.startsWith('/') ? baseUrl + input : input;
  const headers = new Headers(init.headers ?? {});
  headers.set('X-Gian-Desktop-Token', desktopTok);
  return origFetch(u, { ...init, headers });
};

const api = await import(pathToFileURL(webApiPath).href);
const searchMod = await import(pathToFileURL(sharedDir + '/search.ts').href);

// 1. Exercise REAL packages/web/src/api.ts searchGlobal, findInSession, and loadSearchContext!
const sp = await api.searchGlobal({ q: 'hyperion-wiring' });
if (!Array.isArray(sp.results) || sp.results.length === 0) {
  throw new Error('searchGlobal returned empty results');
}
const fp = await api.findInSession(sessionId, { q: 'hyperion-wiring' });
if (!Array.isArray(fp.matches) || fp.matches.length === 0) {
  throw new Error('findInSession returned empty matches');
}
const cp = await api.loadSearchContext(sessionId, { turn: 1 });
if (!Array.isArray(cp.events) || cp.events.length === 0 || typeof cp.events[0].ts !== 'number') {
  throw new Error('loadSearchContext failed numeric ts or events check: ' + JSON.stringify(cp));
}

// 2. Validate live WorkingTreeListItem[] contract + real @gian/shared parseWorkingTreeId!
const trees = JSON.parse(wtRaw);
if (!Array.isArray(trees) || trees.length !== 1) throw new Error('expected 1 working tree');
const wt = trees[0];
for (const k of ['id', 'kind', 'label', 'path', 'branch', 'workspace_id', 'workspace_name', 'session_id', 'session_name']) {
  if (!(k in wt)) throw new Error('WorkingTreeListItem missing field: ' + k);
}
const parsedTree = searchMod.parseWorkingTreeId(wt.id);
if (parsedTree.kind !== 'workspace' || parsedTree.workspaceId !== wt.workspace_id) {
  throw new Error('parseWorkingTreeId mismatch: ' + JSON.stringify(parsedTree));
}

// 3. Validate live FileWriteResult contract matching packages/host/src/workspace/file-write.ts!
const fw = JSON.parse(fwRaw);
if (fw.ok !== true || typeof fw.path !== 'string' || typeof fw.size !== 'number' || typeof fw.sha256 !== 'string' || fw.sha256.length !== 64 || typeof fw.mtime_ms !== 'number') {
  throw new Error('invalid FileWriteResult shape: ' + fwRaw);
}
console.log('LIVE_HTTPAPI_REAL_WEB_API_TS_OK');
`
	cmd := exec.Command(nodeBin, "--experimental-transform-types", "--input-type=module", "-e", script,
		baseURL, desktopToken, sessionID, webApiTS, sharedSrcDir, string(workingTreesJSON), string(fileWriteJSON))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("live Node.js real packages/web/src/api.ts check failed: %v\noutput:\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "LIVE_HTTPAPI_REAL_WEB_API_TS_OK") {
		t.Fatalf("unexpected validator output: %s", string(out))
	}
}

// TestR3_08_AtomicSettingsAndRevisionRollbackBeforeNotify reproduces Codex Round 3 R2-08 probe:
// injecting a translation config revision persistence failure during PATCH /api/settings returns
// HTTP 500, rolls back the settings change atomically (persisted settings untouched!), and
// emits ZERO translation:updated notifications.
func TestR3_08_AtomicSettingsAndRevisionRollbackBeforeNotify(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	// Seed initial translation preferences.
	if _, err := db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         translate.OpenAIAgentID,
			"model":            "gpt-6-astra",
		},
	}); err != nil {
		t.Fatalf("seed settings: %v", err)
	}

	evBus := bus.New()
	defer evBus.Close()
	hub := ws.NewHub(ws.HubOptions{})
	defer hub.Close(ctx)
	transSvc := translate.NewService(translate.ServiceDeps{DB: db, Bus: evBus, WSHub: hub})
	srv := httptest.NewUnstartedServer(nil)
	apiSrv := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{
			Host:         "127.0.0.1",
			Port:         8990,
			DataDir:      dataDir,
			DesktopToken: "desk-r308",
		},
		Store:          db,
		Bus:            evBus,
		WSHub:          hub,
		ExpectedOrigin: "http://" + srv.Listener.Addr().String(),
		Translate:      transSvc,
	})
	srv.Config.Handler = apiSrv
	srv.Start()
	defer func() {
		srv.Close()
		_ = apiSrv.Close()
	}()

	evCh, unsub := evBus.Subscribe("translation:updated", 8)
	defer unsub()

	// Inject a real SQLite trigger failing writes to translation.config_revision!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_translation_revision_write
		BEFORE INSERT ON config
		WHEN NEW.key = 'translation.config_revision'
		BEGIN
			SELECT RAISE(ABORT, 'injected revision write failure');
		END;
	`); err != nil {
		t.Fatalf("install revision failure trigger: %v", err)
	}

	patchReq, _ := http.NewRequest(http.MethodPatch, srv.URL+"/api/settings", strings.NewReader(`{
		"translation": {
			"sending_language": "en",
			"reading_language": "de",
			"agent_id": "gian:openai-translation",
			"model": "gpt-6-nano"
		}
	}`))
	patchReq.Header.Set(httpapi.DesktopTokenHeader, "desk-r308")
	patchReq.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatalf("PATCH /api/settings: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 when revision persistence fails, got %d", resp.StatusCode)
	}

	// Settings MUST remain completely untouched (atomic rollback!) and ZERO notifications emitted!
	loaded, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("load settings after failed patch: %v", err)
	}
	if loaded.Translation.Model != "gpt-6-astra" || loaded.Translation.ReadingLanguage != "fr" {
		t.Fatalf("R2-08 non-atomic settings patch! settings mutated despite 500: %+v", loaded.Translation)
	}
	select {
	case ev := <-evCh:
		t.Fatalf("R2-08 emitted unexpected translation:updated event despite failed commit: %+v", ev)
	default:
	}
}

func TestHTTPAPI_IMScopeCheckerRoutesIMV2TranslationWithoutMiddlewareCollision(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path: filepath.Join(t.TempDir(), "imv2-translate-v2.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	const v2ChannelID = "01797687083731822450-XSN5DIBRI77LEKZFL2WMRDEA7L"
	if _, err := db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "zh-CN",
			"agent_id":         "agent-local-test",
			"model":            "test-model",
		},
	}); err != nil {
		t.Fatalf("patch settings: %v", err)
	}

	handler := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{
			Host:         "127.0.0.1",
			Port:         8990,
			DesktopToken: "desk-imv2-tok",
		},
		Store:           db,
		LocalTranslator: stubLocalTranslator{},
		IMScopeChecker: func(_ context.Context, scopeID string) bool {
			return scopeID == v2ChannelID
		},
	})
	defer handler.Close()

	srv := httptest.NewServer(handler)
	defer srv.Close()

	doReq := func(method, path, body string) *http.Response {
		t.Helper()
		var r io.Reader
		if body != "" {
			r = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, srv.URL+path, r)
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		req.Header.Set(httpapi.DesktopTokenHeader, "desk-imv2-tok")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do %s %s: %v", method, path, err)
		}
		return resp
	}

	stResp := doReq(http.MethodGet, "/api/im/"+v2ChannelID+"/translation/state", "")
	stBody, _ := io.ReadAll(stResp.Body)
	stResp.Body.Close()
	if stResp.StatusCode != http.StatusOK {
		t.Fatalf("GET V2 translation state: status=%d body=%s", stResp.StatusCode, string(stBody))
	}

	trResp := doReq(http.MethodPost, "/api/im/"+v2ChannelID+"/translation/requests", `{
		"requestId": "imv2-http-1",
		"purpose": "read",
		"sourceId": "01797688820681541594-R4KDAPBTNZ52FQCW5E3WDF5W2Y",
		"text": "Hello from IM V2"
	}`)
	trBody, _ := io.ReadAll(trResp.Body)
	trResp.Body.Close()
	if trResp.StatusCode != http.StatusOK || !strings.Contains(string(trBody), "[zh-CN] Hello from IM V2") {
		t.Fatalf("POST V2 translation request: status=%d body=%s", trResp.StatusCode, string(trBody))
	}

	missResp := doReq(http.MethodGet, "/api/im/01797687083731822450-NOTFOUND/translation/state", "")
	missResp.Body.Close()
	if missResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown IM V2 channel, got %d", missResp.StatusCode)
	}
}

type stubLocalTranslator struct{}

func (stubLocalTranslator) TranslateWithAgent(_ context.Context, req translate.ProviderRequest) ([]string, error) {
	out := make([]string, len(req.Sources))
	for i, s := range req.Sources {
		out[i] = "[" + req.TargetLanguage + "] " + s
	}
	return out, nil
}
