package translate

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func strPtr(s string) *string { return &s }

func startMockRemoteBrokerUDS(t *testing.T) string {
	t.Helper()
	sockDir, err := os.MkdirTemp("/tmp", "gian-tr-*")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "remote.sock")

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	var mu sync.Mutex
	var storedKey *string

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost || r.URL.Path != desktop.RemoteBrokerPath {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			var req map[string]any
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			switch req["op"] {
			case "translation-key.get":
				mu.Lock()
				k := storedKey
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]any{"key": k})
			case "translation-key.set":
				mu.Lock()
				if req["key"] == nil {
					storedKey = nil
				} else if s, ok := req["key"].(string); ok {
					cp := s
					storedKey = &cp
				}
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return sockPath
}

func openTranslateTestDB(t *testing.T) *sqlite.DB {
	t.Helper()
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path: filepath.Join(t.TempDir(), "translate-v2.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

type mockLocalAgent struct {
	calls atomic.Int32
}

func (m *mockLocalAgent) TranslateWithAgent(ctx context.Context, req ProviderRequest) ([]string, error) {
	m.calls.Add(1)
	out := make([]string, len(req.Sources))
	for i, s := range req.Sources {
		out[i] = "[local:" + req.AgentID + "] " + s
	}
	return out, nil
}

func TestP0_12_CredentialRedactionAndP1_05_P1_07_FullLifecycle(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	evBus := bus.New()
	defer evBus.Close()

	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-eng', 'channel', 'engineering')`)
	wsObj, _ := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-1", Name: "Repo", Path: "/tmp/repo"})
	sess, _ := db.Sessions().Create(ctx, storage.Session{ID: "sess-1", WorkspaceID: &wsObj.ID, Executor: "claude", Name: strPtr("S1")})

	// Configure with exact TS agent_id "gian:openai-translation" and allowlisted model "gpt-6.1-sol" (P1-05).
	if _, err := db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         OpenAIAgentID,
			"model":            "gpt-6.1-sol",
		},
	}); err != nil {
		t.Fatalf("patch translation settings: %v", err)
	}

	sockPath := startMockRemoteBrokerUDS(t)
	brokerClient := desktop.NewRemoteBrokerClient(sockPath)

	const secretToken = "sk-top-secret-bearer-token-987654"
	var upstreamCalls atomic.Int32
	var forceLeakError atomic.Bool
	var forceRedirect atomic.Bool
	var forceModelFail atomic.Bool

	mockOpenAI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if forceRedirect.Load() {
			http.Redirect(w, r, "https://evil.example/steal", http.StatusFound)
			return
		}
		if forceLeakError.Load() {
			// P0-12: Intentionally echo Authorization header verbatim in error response!
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("echoed auth: " + r.Header.Get("Authorization")))
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+secretToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			if forceModelFail.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{
					{"id": "gpt-6.1-sol"},
					{"id": "gpt-6-astra"},
					{"id": "whisper-1"}, // Must be filtered out by allowlist!
				},
			})
		case "/v1/responses":
			upstreamCalls.Add(1)
			var req struct {
				Input string `json:"input"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			var inObj struct {
				Sources []string `json:"sources"`
			}
			_ = json.Unmarshal([]byte(req.Input), &inObj)
			out := make([]string, len(inObj.Sources))
			for i, s := range inObj.Sources {
				out[i] = "[fr] " + s
			}
			trJSON, _ := json.Marshal(map[string]any{"translations": out})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"output_text": string(trJSON),
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockOpenAI.Close()

	localAg := &mockLocalAgent{}
	testProv := NewOpenAIProvider(mockOpenAI.URL+"/v1", mockOpenAI.Client())
	testProv.AllowLoopbackForTest = true
	svc := NewService(ServiceDeps{
		DB:         db,
		Keys:       brokerClient,
		Provider:   testProv,
		LocalAgent: localAg,
		Bus:        evBus,
	})
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// 1. Store key via PUT /api/translation/openai/key.
	recSet := httptest.NewRecorder()
	mux.ServeHTTP(recSet, httptest.NewRequest(http.MethodPut, "/api/translation/openai/key",
		strings.NewReader(`{"key":"`+secretToken+`"}`)))
	if recSet.Code != http.StatusOK || !strings.Contains(recSet.Body.String(), `"configured":true`) {
		t.Fatalf("PUT key failed: %d %s", recSet.Code, recSet.Body.String())
	}

	// P1-07: PUT {} (absent key) MUST return 400 and NOT clear the stored key!
	recAbsent := httptest.NewRecorder()
	mux.ServeHTTP(recAbsent, httptest.NewRequest(http.MethodPut, "/api/translation/openai/key", strings.NewReader(`{}`)))
	if recAbsent.Code != http.StatusBadRequest {
		t.Fatalf("P1-07: PUT {} status=%d, want 400", recAbsent.Code)
	}
	configured, err := svc.KeyConfigured(ctx)
	if err != nil || !configured {
		t.Fatalf("P1-07: PUT {} cleared existing API key! configured=%v err=%v", configured, err)
	}

	// P1-07: ConfigRevision persists across new Service instances!
	revBeforeRestart := svc.ConfigRevision(ctx)
	svcRestarted := NewService(ServiceDeps{DB: db, Keys: brokerClient})
	if svcRestarted.ConfigRevision(ctx) != revBeforeRestart || revBeforeRestart < 2 {
		t.Fatalf("P1-07: ConfigRevision did not persist: before=%d after=%d", revBeforeRestart, svcRestarted.ConfigRevision(ctx))
	}

	// P1-05: GET /api/translation/openai/models returns allowlisted text models ONLY (no whisper-1).
	recModels := httptest.NewRecorder()
	mux.ServeHTTP(recModels, httptest.NewRequest(http.MethodGet, "/api/translation/openai/models", nil))
	if recModels.Code != http.StatusOK || !strings.Contains(recModels.Body.String(), "gpt-6.1-sol") || strings.Contains(recModels.Body.String(), "whisper-1") {
		t.Fatalf("P1-05 models filter failed: %d %s", recModels.Code, recModels.Body.String())
	}

	// P1-07: Model fetch failure maps to HTTP 503.
	forceModelFail.Store(true)
	recModelFail := httptest.NewRecorder()
	mux.ServeHTTP(recModelFail, httptest.NewRequest(http.MethodGet, "/api/translation/openai/models", nil))
	forceModelFail.Store(false)
	if recModelFail.Code != http.StatusServiceUnavailable {
		t.Fatalf("P1-07: model error got %d, want 503", recModelFail.Code)
	}

	// P1-05: PATCH state with gian:openai-translation + configured key MUST succeed (200, NOT 409).
	recEn := httptest.NewRecorder()
	mux.ServeHTTP(recEn, httptest.NewRequest(http.MethodPatch, "/api/im/chan-eng/translation/state", strings.NewReader(`{"enabled":true}`)))
	if recEn.Code != http.StatusOK {
		t.Fatalf("P1-05 PATCH state failed: %d %s", recEn.Code, recEn.Body.String())
	}

	// P0-12: Upstream echoing Bearer token MUST NOT leak token in HTTP response!
	forceLeakError.Store(true)
	recLeak := httptest.NewRecorder()
	mux.ServeHTTP(recLeak, httptest.NewRequest(http.MethodPost, "/api/im/chan-eng/translation/requests",
		strings.NewReader(`{"requestId":"leak-1","text":"hello","purpose":"read"}`)))
	forceLeakError.Store(false)
	if recLeak.Code == http.StatusOK || strings.Contains(recLeak.Body.String(), secretToken) {
		t.Fatalf("CRITICAL P0-12: Bearer token disclosed in HTTP response! code=%d body=%s", recLeak.Code, recLeak.Body.String())
	}

	// P1-07: Redirects MUST be rejected!
	forceRedirect.Store(true)
	recRedir := httptest.NewRecorder()
	mux.ServeHTTP(recRedir, httptest.NewRequest(http.MethodPost, "/api/im/chan-eng/translation/requests",
		strings.NewReader(`{"requestId":"redir-1","text":"hello","purpose":"read"}`)))
	forceRedirect.Store(false)
	if recRedir.Code == http.StatusOK {
		t.Fatalf("P1-07: redirect was not rejected!")
	}

	// P1-05 + P1-06: Responses API translation returns TS wire shape {sessionId, text} and caches by content+config.
	recT1 := httptest.NewRecorder()
	mux.ServeHTTP(recT1, httptest.NewRequest(http.MethodPost, "/api/im/chan-eng/translation/requests",
		strings.NewReader(`{"requestId":"req-a","text":"Deploy complete","purpose":"read","sourceId":"msg-1"}`)))
	if recT1.Code != http.StatusOK {
		t.Fatalf("POST request failed: %d %s", recT1.Code, recT1.Body.String())
	}
	var tr1 TranslationRecord
	_ = json.Unmarshal(recT1.Body.Bytes(), &tr1)
	if tr1.SessionID != "chan-eng" || tr1.Text != "[fr] Deploy complete" || upstreamCalls.Load() != 1 {
		t.Fatalf("unexpected tr1: %+v calls=%d", tr1, upstreamCalls.Load())
	}

	// Different requestId with identical content + config MUST hit SQLite cache (upstreamCalls stays 1)!
	recT2 := httptest.NewRecorder()
	mux.ServeHTTP(recT2, httptest.NewRequest(http.MethodPost, "/api/im/chan-eng/translation/requests",
		strings.NewReader(`{"requestId":"req-b","text":"Deploy complete","purpose":"read","sourceId":"msg-1"}`)))
	if recT2.Code != http.StatusOK || upstreamCalls.Load() != 1 {
		t.Fatalf("P1-06 content cache miss: code=%d calls=%d", recT2.Code, upstreamCalls.Load())
	}

	// R2-06: Real TS ComposerDocument ({version:1, segments:[...]}) preserves reference segments
	// while translating text segments, computes text via composerDocumentUserText (NO ref labels!),
	// AND hydrates back through ListRecords!
	docPayload := `{
		"requestId":"doc-1",
		"text":"Please review",
		"purpose":"send",
		"document":{
			"version":1,
			"segments":[
				{"type":"text","text":"Please review "},
				{"type":"reference","id":"ref-1","referenceType":"context","label":"file.go","kind":"file"}
			]
		}
	}`
	recDoc := httptest.NewRecorder()
	mux.ServeHTTP(recDoc, httptest.NewRequest(http.MethodPost, "/api/sessions/"+sess.ID+"/translation/requests",
		strings.NewReader(docPayload)))
	var trDoc TranslationRecord
	if recDoc.Code != http.StatusOK || json.Unmarshal(recDoc.Body.Bytes(), &trDoc) != nil ||
		trDoc.SourceDocument == nil || trDoc.TranslatedDocument == nil ||
		len(trDoc.TranslatedDocument.Segments) != 2 ||
		trDoc.TranslatedDocument.Segments[1].Type != "reference" ||
		trDoc.TranslatedDocument.Segments[1].Label == nil ||
		*trDoc.TranslatedDocument.Segments[1].Label != "file.go" {
		t.Fatalf("R2-06 ComposerDocument translation failed: code=%d body=%s", recDoc.Code, recDoc.Body.String())
	}
	if strings.Contains(trDoc.Text, "file.go") {
		t.Fatalf("R2-06 reference label must NOT enter translated text (composerDocumentUserText), got %q", trDoc.Text)
	}
	// Verify ListRecords hydrates BOTH sourceDocument and translatedDocument from SQLite!
	listed, err := svc.ListRecords(ctx, ScopeSession, sess.ID)
	if err != nil || len(listed) != 1 || listed[0].SourceDocument == nil || listed[0].TranslatedDocument == nil ||
		len(listed[0].TranslatedDocument.Segments) != 2 {
		t.Fatalf("R2-06 ListRecords failed to hydrate ComposerDocument: %+v err=%v", listed, err)
	}
	validateComposerDocWithRealSharedTS(t, trDoc.SourceDocument, trDoc.TranslatedDocument)

	// P1-05: Non-OpenAI local-agent dispatch works without OpenAI key!
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         "agent-local-claude",
			"model":            "claude-opus-4",
		},
	})
	recLocal := httptest.NewRecorder()
	mux.ServeHTTP(recLocal, httptest.NewRequest(http.MethodPost, "/api/sessions/"+sess.ID+"/translation/requests",
		strings.NewReader(`{"requestId":"loc-1","text":"Local test","purpose":"read","sourceId":"m-loc"}`)))
	if recLocal.Code != http.StatusOK || !strings.Contains(recLocal.Body.String(), "[local:agent-local-claude] Local test") || localAg.calls.Load() != 1 {
		t.Fatalf("P1-05 local agent dispatch failed: code=%d body=%s calls=%d", recLocal.Code, recLocal.Body.String(), localAg.calls.Load())
	}

	// Explicit {"key": null} clears API key cleanly.
	recClear := httptest.NewRecorder()
	mux.ServeHTTP(recClear, httptest.NewRequest(http.MethodPut, "/api/translation/openai/key", strings.NewReader(`{"key":null}`)))
	if recClear.Code != http.StatusOK || !strings.Contains(recClear.Body.String(), `"configured":false`) {
		t.Fatalf("PUT {key:null} failed: %d %s", recClear.Code, recClear.Body.String())
	}
}

// delayedIgnoreCancelProvider simulates a provider that ignores ctx.Done() and returns
// a successful translation AFTER Cancel() has already been called (P1-06 regression test!).
type delayedIgnoreCancelProvider struct {
	started chan struct{}
	release chan struct{}
}

func (d *delayedIgnoreCancelProvider) Translate(ctx context.Context, req ProviderRequest) ([]string, error) {
	select {
	case d.started <- struct{}{}:
	default:
	}
	<-d.release
	return []string{"late-result-must-not-persist"}, nil
}

func (d *delayedIgnoreCancelProvider) TranslateWithAgent(ctx context.Context, req ProviderRequest) ([]string, error) {
	return d.Translate(ctx, req)
}

func (d *delayedIgnoreCancelProvider) ListModels(ctx context.Context, apiKey string) ([]string, error) {
	return nil, nil
}

func TestP1_06_DelayedProviderAfterCancelNeverPersists(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-cancel', 'channel', 'cancel')`)
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "de",
			"agent_id":         "local-agent",
			"model":            "mock-model",
		},
	})

	dp := &delayedIgnoreCancelProvider{
		started: make(chan struct{}, 1),
		release: make(chan struct{}),
	}
	svc := NewService(ServiceDeps{DB: db, LocalAgent: dp})

	errCh := make(chan error, 1)
	go func() {
		_, err := svc.Translate(ctx, TranslateRequest{
			ScopeKind: ScopeIM,
			ScopeID:   "chan-cancel",
			RequestID: "req-late-1",
			Text:      "cancel before finish",
			Purpose:   PurposeRead,
			SourceID:  "src-late-1",
		})
		errCh <- err
	}()

	<-dp.started
	// Cancel while provider is in-flight, then allow provider to return a delayed success!
	if err := svc.Cancel(ctx, ScopeIM, "chan-cancel", "req-late-1"); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	close(dp.release)

	if err := <-errCh; err != ErrRequestCanceled {
		t.Fatalf("P1-06: expected ErrRequestCanceled, got %v", err)
	}

	// Verify ZERO rows were persisted to SQLite!
	records, err := svc.ListRecords(ctx, ScopeIM, "chan-cancel")
	if err != nil {
		t.Fatalf("ListRecords: %v", err)
	}
	if len(records) != 0 {
		t.Fatalf("CRITICAL P1-06: delayed provider persisted %d row(s) after Cancel: %+v", len(records), records)
	}
}

func TestP1_06_ConcurrentSingleflightCoalescingUnderRace(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-race', 'channel', 'race')`)
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "de",
			"agent_id":         "local-agent",
			"model":            "mock-model",
		},
	})

	localAg := &mockLocalAgent{}
	svc := NewService(ServiceDeps{DB: db, LocalAgent: localAg})

	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			// 12 concurrent requests sharing 4 distinct source texts -> singleflight coalesces to 4 records!
			_, err := svc.Translate(ctx, TranslateRequest{
				ScopeKind: ScopeIM,
				ScopeID:   "chan-race",
				RequestID: fmt.Sprintf("req-%d", idx),
				Text:      fmt.Sprintf("shared text %d", idx%4),
				Purpose:   PurposeRead,
				SourceID:  fmt.Sprintf("src-%d", idx%4),
			})
			if err != nil {
				t.Errorf("concurrent Translate(%d): %v", idx, err)
			}
		}(i)
	}
	wg.Wait()

	records, err := svc.ListRecords(ctx, ScopeIM, "chan-race")
	if err != nil || len(records) != 4 {
		t.Fatalf("expected 4 deduplicated records, got %d err=%v", len(records), err)
	}
}

func validateComposerDocWithRealSharedTS(t *testing.T, srcDoc, trDoc *ComposerDocument) {
	t.Helper()
	nodeBin := "/Applications/Gian.app/Contents/Resources/runtime/node"
	if _, err := os.Stat(nodeBin); err != nil {
		found, lookErr := exec.LookPath("node")
		if lookErr != nil {
			t.Skip("node binary not available")
		}
		nodeBin = found
	}
	wd, _ := os.Getwd()
	contextTS := filepath.Clean(filepath.Join(wd, "..", "..", "..", "shared", "src", "context.ts"))
	if _, err := os.Stat(contextTS); err != nil {
		t.Skipf("packages/shared/src/context.ts not found at %s", contextTS)
	}
	srcRaw, _ := json.Marshal(srcDoc)
	trRaw, _ := json.Marshal(trDoc)
	script := `
import { pathToFileURL } from 'node:url';
const [ctxPath, srcStr, trStr] = process.argv.slice(1);
const mod = await import(pathToFileURL(ctxPath).href);
const n1 = mod.normalizeComposerDocument(JSON.parse(srcStr));
const n2 = mod.normalizeComposerDocument(JSON.parse(trStr));
if (!n1 || !n2) throw new Error('normalizeComposerDocument rejected Go ComposerDocument!');
if (n2.segments.length !== 2 || n2.segments[1].type !== 'reference' || n2.segments[1].kind !== 'file') {
  throw new Error('unexpected normalized segments: ' + JSON.stringify(n2));
}
console.log('REAL_SHARED_COMPOSER_DOC_OK');
`
	cmd := exec.Command(nodeBin, "--experimental-strip-types", "--input-type=module", "-e", script, contextTS, string(srcRaw), string(trRaw))
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "REAL_SHARED_COMPOSER_DOC_OK") {
		t.Fatalf("real @gian/shared normalizeComposerDocument failed: err=%v out=%s", err, string(out))
	}
}

// R2-06: Imported translation rows with legacy metadata hydrate sourceDocument & translatedDocument via ListRecords!
func TestR2_06_ImportedTranslationDocumentsHydratedInListRecords(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-imp', 'channel', 'imported')`)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO translations (id, scope_kind, scope_id, request_id, purpose, source_id, source_text, translated_text, target_language, agent_id, model)
		VALUES ('tr-legacy-1', 'im', 'chan-imp', 'ck-1', 'read', 'm-1', 'Hello', 'Bonjour', 'fr', 'gian:openai-translation', 'gpt-6-astra')
	`)
	legacyMeta := `{
		"cache_key": "ck-1",
		"sourceDocument": {"version":1,"segments":[{"type":"text","text":"Hello"}]},
		"translatedDocument": {"version":1,"segments":[{"type":"text","text":"Bonjour"}]}
	}`
	if err := db.Settings().SetRaw(ctx, legacyTransMetaPrefix+"tr-legacy-1", legacyMeta); err != nil {
		t.Fatalf("set legacy meta: %v", err)
	}

	svc := NewService(ServiceDeps{DB: db})
	records, err := svc.ListRecords(ctx, ScopeIM, "chan-imp")
	if err != nil || len(records) != 1 {
		t.Fatalf("ListRecords failed: %+v err=%v", records, err)
	}
	if records[0].SourceDocument == nil || records[0].TranslatedDocument == nil ||
		len(records[0].SourceDocument.Segments) != 1 ||
		records[0].TranslatedDocument.Segments[0].Text == nil ||
		*records[0].TranslatedDocument.Segments[0].Text != "Bonjour" {
		t.Fatalf("R2-06 imported ComposerDocuments were not hydrated: %+v", records[0])
	}
}

type perSourceGateProvider struct {
	mu      sync.Mutex
	started map[string]chan struct{}
	release map[string]chan struct{}
	calls   atomic.Int32
}

func (p *perSourceGateProvider) Translate(ctx context.Context, req ProviderRequest) ([]string, error) {
	p.calls.Add(1)
	key := req.Sources[0]
	p.mu.Lock()
	st := p.started[key]
	rel := p.release[key]
	p.mu.Unlock()
	if st != nil {
		close(st)
	}
	if rel != nil {
		select {
		case <-rel:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	out := make([]string, len(req.Sources))
	for i, s := range req.Sources {
		out[i] = "[fr] " + s
	}
	return out, nil
}
func (p *perSourceGateProvider) ListModels(context.Context, string) ([]string, error) {
	return nil, nil
}

// R2-07: Identical text with distinct sourceId does NOT collide in cache, AND cancelling job A
// does NOT bleed into or cancel unrelated concurrent job B in the same scope!
func TestR2_07_SourceIDCacheIsolationAndPerJobCancelIsolation(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-iso', 'channel', 'iso')`)
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         OpenAIAgentID,
			"model":            "gpt-6-astra",
		},
	})
	sockPath := startMockRemoteBrokerUDS(t)
	brokerClient := desktop.NewRemoteBrokerClient(sockPath)
	_, _ = NewService(ServiceDeps{DB: db, Keys: brokerClient}).SetKey(ctx, strPtr("sk-iso"))

	prov := &perSourceGateProvider{
		started: map[string]chan struct{}{
			"Job A text": make(chan struct{}),
			"Job B text": make(chan struct{}),
		},
		release: map[string]chan struct{}{
			"Job A text": make(chan struct{}),
			"Job B text": make(chan struct{}),
		},
	}
	svc := NewService(ServiceDeps{DB: db, Keys: brokerClient, Provider: prov})

	// Part 1: Identical text for m1 and m2 MUST produce distinct cached records with matching sourceId!
	r1, err := svc.Translate(ctx, TranslateRequest{ScopeKind: ScopeIM, ScopeID: "chan-iso", RequestID: "r1", Text: "Same text", Purpose: PurposeRead, SourceID: "m1"})
	if err != nil || r1.SourceID != "m1" {
		t.Fatalf("translate m1 failed: %+v err=%v", r1, err)
	}
	r2, err := svc.Translate(ctx, TranslateRequest{ScopeKind: ScopeIM, ScopeID: "chan-iso", RequestID: "r2", Text: "Same text", Purpose: PurposeRead, SourceID: "m2"})
	if err != nil || r2.SourceID != "m2" || r2.ID == r1.ID {
		t.Fatalf("R2-07 cache collision between m1 and m2! r1=%+v r2=%+v err=%v", r1, r2, err)
	}

	// Part 2: Concurrent Job A and Job B in the SAME scope; cancel A -> B MUST still complete and persist!
	var errA, errB error
	var recB TranslationRecord
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, errA = svc.Translate(ctx, TranslateRequest{ScopeKind: ScopeIM, ScopeID: "chan-iso", RequestID: "req-jobA", Text: "Job A text", Purpose: PurposeRead, SourceID: "src-A"})
	}()
	go func() {
		defer wg.Done()
		recB, errB = svc.Translate(ctx, TranslateRequest{ScopeKind: ScopeIM, ScopeID: "chan-iso", RequestID: "req-jobB", Text: "Job B text", Purpose: PurposeRead, SourceID: "src-B"})
	}()

	<-prov.started["Job A text"]
	<-prov.started["Job B text"]

	// Cancel ONLY Job A, then release both providers!
	_ = svc.Cancel(ctx, ScopeIM, "chan-iso", "req-jobA")
	close(prov.release["Job A text"])
	close(prov.release["Job B text"])
	wg.Wait()

	if !errors.Is(errA, ErrRequestCanceled) {
		t.Fatalf("expected Job A canceled, got %v", errA)
	}
	if errB != nil || recB.Text != "[fr] Job B text" || recB.SourceID != "src-B" {
		t.Fatalf("R2-07: cancelling Job A bled into Job B! recB=%+v errB=%v", recB, errB)
	}
}

// R2-08 & P2-2: Local agent MUST NEVER fall through to OpenAI when LocalAgent==nil;
// revision persistence error is propagated; production OpenAIProvider rejects loopback & non-443 ports!
func TestR2_08_NoOpenAIFallthroughRevisionErrAndP2_2_StrictProductionOrigin(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-loc', 'channel', 'loc')`)
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         "agent-local-claude",
			"model":            "claude-opus-4",
		},
	})

	openAICalled := false
	sentinelProv := &perSourceGateProvider{}
	// Wire NO LocalAgent (nil), WITH an OpenAI provider present: local agent MUST return 503 ErrLocalAgentUnavail!
	svc := NewService(ServiceDeps{DB: db, Provider: sentinelProv})
	if _, err := svc.SetEnabled(ctx, ScopeIM, "chan-loc", true); !errors.Is(err, ErrLocalAgentUnavail) {
		t.Fatalf("R2-08: SetEnabled for local agent without runtime expected ErrLocalAgentUnavail, got %v", err)
	}
	if _, err := svc.Translate(ctx, TranslateRequest{
		ScopeKind: ScopeIM, ScopeID: "chan-loc", RequestID: "r-loc", Text: "Hello", Purpose: PurposeRead, SourceID: "m1",
	}); !errors.Is(err, ErrLocalAgentUnavail) {
		t.Fatalf("R2-08: Translate for local agent without runtime expected ErrLocalAgentUnavail, got %v", err)
	}
	if sentinelProv.calls.Load() != 0 || openAICalled {
		t.Fatalf("R2-08: local agent fell through to OpenAI provider!")
	}

	// P2-2: Production NewOpenAIProvider rejects loopback HTTP AND non-443 OpenAI ports!
	prodLoopback := NewOpenAIProvider("http://127.0.0.1:9999/v1", nil)
	if prodLoopback.AllowLoopbackForTest {
		t.Fatalf("P2-2: NewOpenAIProvider must NOT auto-enable AllowLoopbackForTest!")
	}
	if err := prodLoopback.validateEndpointURL("http://127.0.0.1:9999/v1/responses"); !errors.Is(err, ErrProviderUnavail) {
		t.Fatalf("P2-2: production provider allowed loopback URL: %v", err)
	}
	prodBadPort := NewOpenAIProvider("https://api.openai.com:8443/v1", nil)
	if err := prodBadPort.validateEndpointURL("https://api.openai.com:8443/v1/responses"); !errors.Is(err, ErrProviderUnavail) {
		t.Fatalf("P2-2: production provider allowed non-443 OpenAI port: %v", err)
	}
	prodCanonical := NewOpenAIProvider(DefaultOpenAIBaseURL, nil)
	if err := prodCanonical.validateEndpointURL("https://api.openai.com/v1/responses"); err != nil {
		t.Fatalf("P2-2: canonical https://api.openai.com rejected: %v", err)
	}

	// R2-08: BumpConfigRevision propagates storage error when DB is closed!
	closedDB := openTranslateTestDB(t)
	_ = closedDB.Close()
	svcClosed := NewService(ServiceDeps{DB: closedDB})
	if _, err := svcClosed.BumpConfigRevision(ctx); err == nil {
		t.Fatalf("R2-08: expected BumpConfigRevision to propagate DB error on closed DB")
	}
}

// TestR3_06_ExactComposerDocumentParityUserTextAndAtomicPersist reproduces Codex Round 3 R2-06 probes:
// 1. Exact parity against real @gian/shared normalizeComposerDocument (rejects missing text, null kind, etc.).
// 2. Rejects mismatched document vs request text with HTTP 400.
// 3. Computes translated text via composerDocumentUserText (NO reference labels in translated text!).
// 4. Atomic persistence: injected document-write failure rolls back the translations row too (0 documentless rows!).
func TestR3_06_ExactComposerDocumentParityUserTextAndAtomicPersist(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-r306', 'channel', 'r306')`)
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         OpenAIAgentID,
			"model":            "gpt-6-astra",
		},
	})
	sockPath := startMockRemoteBrokerUDS(t)
	brokerClient := desktop.NewRemoteBrokerClient(sockPath)
	_, _ = NewService(ServiceDeps{DB: db, Keys: brokerClient}).SetKey(ctx, strPtr("sk-r306"))

	prov := &perSourceGateProvider{}
	svc := NewService(ServiceDeps{DB: db, Keys: brokerClient, Provider: prov})
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// 1. Verify positive & negative parity matrix directly against real @gian/shared normalizeComposerDocument!
	parityCases := []struct {
		name      string
		rawDoc    string
		wantValid bool
	}{
		{name: "missing_text_field", rawDoc: `{"version":1,"segments":[{"type":"text"}]}`, wantValid: false},
		{name: "null_text_field", rawDoc: `{"version":1,"segments":[{"type":"text","text":null}]}`, wantValid: false},
		{name: "null_ref_kind", rawDoc: `{"version":1,"segments":[{"type":"reference","id":"r1","referenceType":"context","label":"a.go","kind":null}]}`, wantValid: false},
		{name: "empty_ref_kind", rawDoc: `{"version":1,"segments":[{"type":"reference","id":"r1","referenceType":"context","label":"a.go","kind":""}]}`, wantValid: false},
		{name: "valid_mixed", rawDoc: `{"version":1,"segments":[{"type":"text","text":"Check "},{"type":"reference","id":"r1","referenceType":"context","label":"a.go","kind":"file"}]}`, wantValid: true},
	}
	for _, tc := range parityCases {
		var doc ComposerDocument
		unmarshalErr := json.Unmarshal([]byte(tc.rawDoc), &doc)
		var normErr error
		if unmarshalErr == nil {
			_, normErr = NormalizeComposerDocument(&doc)
		}
		gotValid := unmarshalErr == nil && normErr == nil
		if gotValid != tc.wantValid {
			t.Fatalf("Go NormalizeComposerDocument(%s) gotValid=%v want=%v (unmarshalErr=%v normErr=%v)", tc.name, gotValid, tc.wantValid, unmarshalErr, normErr)
		}
	}
	// Run the exact same matrix against real @gian/shared in Node.js!
	validateNegativeAndPositiveComposerParityWithRealSharedTS(t, parityCases)

	// HTTP check: missing text field in document returns 400!
	recMissing := httptest.NewRecorder()
	mux.ServeHTTP(recMissing, httptest.NewRequest(http.MethodPost, "/api/im/chan-r306/translation/requests",
		strings.NewReader(`{"requestId":"bad-1","text":"hi","purpose":"send","document":{"version":1,"segments":[{"type":"text"}]}}`)))
	if recMissing.Code != http.StatusBadRequest {
		t.Fatalf("missing text field in document expected 400, got %d body=%s", recMissing.Code, recMissing.Body.String())
	}

	// 2. Request text vs document mismatch MUST return 400!
	recMismatch := httptest.NewRecorder()
	mux.ServeHTTP(recMismatch, httptest.NewRequest(http.MethodPost, "/api/im/chan-r306/translation/requests",
		strings.NewReader(`{"requestId":"bad-2","text":"Different text","purpose":"send","document":{"version":1,"segments":[{"type":"text","text":"Actual text"}]}}`)))
	if recMismatch.Code != http.StatusBadRequest {
		t.Fatalf("mismatched text vs document expected 400, got %d body=%s", recMismatch.Code, recMismatch.Body.String())
	}

	// 3. Valid document with reference chip: record.Text MUST equal composerDocumentUserText (NO ref label!).
	recOK := httptest.NewRecorder()
	mux.ServeHTTP(recOK, httptest.NewRequest(http.MethodPost, "/api/im/chan-r306/translation/requests",
		strings.NewReader(`{"requestId":"ok-1","text":"Inspect now","purpose":"send","document":{"version":1,"segments":[{"type":"text","text":"Inspect "},{"type":"reference","id":"r1","referenceType":"context","label":"secret-chip.go","kind":"file"},{"type":"text","text":"now"}]}}`)))
	var trOK TranslationRecord
	if recOK.Code != http.StatusOK || json.Unmarshal(recOK.Body.Bytes(), &trOK) != nil {
		t.Fatalf("valid doc request failed: code=%d body=%s", recOK.Code, recOK.Body.String())
	}
	if trOK.Text != "[fr] Inspect [fr] now" || strings.Contains(trOK.Text, "secret-chip.go") {
		t.Fatalf("R2-06 composerDocumentUserText mismatch: got %q", trOK.Text)
	}

	// 4. Atomic persistence: inject a real SQLite trigger aborting translation_doc:* writes ->
	// translations row MUST roll back cleanly (0 documentless cached rows left!).
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_translation_doc_write
		BEFORE INSERT ON config
		WHEN NEW.key LIKE 'translation_doc:%'
		BEGIN
			SELECT RAISE(ABORT, 'injected translation doc write failure');
		END;
	`); err != nil {
		t.Fatalf("create doc failure trigger: %v", err)
	}
	recAtom := httptest.NewRecorder()
	mux.ServeHTTP(recAtom, httptest.NewRequest(http.MethodPost, "/api/im/chan-r306/translation/requests",
		strings.NewReader(`{"requestId":"atom-1","text":"Atomic check","purpose":"send","document":{"version":1,"segments":[{"type":"text","text":"Atomic check"}]}}`)))
	if recAtom.Code == http.StatusOK {
		t.Fatalf("expected failure when translation_doc write aborts, got 200 body=%s", recAtom.Body.String())
	}
	var orphanCount int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM translations WHERE source_text = 'Atomic check'`).Scan(&orphanCount); err != nil {
		t.Fatalf("query orphan translations: %v", err)
	}
	if orphanCount != 0 {
		t.Fatalf("R2-06 non-atomic persist left %d documentless cached translation row(s) after doc-write failure!", orphanCount)
	}
}

func validateNegativeAndPositiveComposerParityWithRealSharedTS(t *testing.T, cases []struct {
	name      string
	rawDoc    string
	wantValid bool
}) {
	t.Helper()
	nodeBin := "/Applications/Gian.app/Contents/Resources/runtime/node"
	if _, err := os.Stat(nodeBin); err != nil {
		found, lookErr := exec.LookPath("node")
		if lookErr != nil {
			t.Skip("node not available")
		}
		nodeBin = found
	}
	wd, _ := os.Getwd()
	contextTS := filepath.Clean(filepath.Join(wd, "..", "..", "..", "shared", "src", "context.ts"))
	if _, err := os.Stat(contextTS); err != nil {
		t.Skipf("context.ts not found at %s", contextTS)
	}
	type payloadCase struct {
		Name      string `json:"name"`
		RawDoc    string `json:"rawDoc"`
		WantValid bool   `json:"wantValid"`
	}
	arr := make([]payloadCase, 0, len(cases))
	for _, c := range cases {
		arr = append(arr, payloadCase{Name: c.name, RawDoc: c.rawDoc, WantValid: c.wantValid})
	}
	casesJSON, _ := json.Marshal(arr)
	script := `
import { pathToFileURL } from 'node:url';
const [ctxPath, casesRaw] = process.argv.slice(1);
const mod = await import(pathToFileURL(ctxPath).href);
for (const tc of JSON.parse(casesRaw)) {
  const res = mod.normalizeComposerDocument(JSON.parse(tc.rawDoc));
  const gotValid = res !== null;
  if (gotValid !== tc.wantValid) {
    throw new Error('TS normalizeComposerDocument(' + tc.name + ') gotValid=' + gotValid + ' want=' + tc.wantValid);
  }
}
console.log('COMPOSER_PARITY_MATRIX_OK');
`
	cmd := exec.Command(nodeBin, "--experimental-transform-types", "--input-type=module", "-e", script, contextTS, string(casesJSON))
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "COMPOSER_PARITY_MATRIX_OK") {
		t.Fatalf("real @gian/shared parity matrix failed: err=%v out=%s", err, string(out))
	}
}

// TestR3_07_PerSubscriberCancelAndDuplicateActiveRequestID reproduces Codex Round 3 R2-07 probes:
//  1. Two subscribers A & B sharing one coalesced job: cancelling A unblocks ONLY A with ErrRequestCanceled
//     while B still finishes and receives the translated record!
//  2. Duplicate active requestId is rejected (409) without cancelling existing subscribers!
func TestR3_07_PerSubscriberCancelAndDuplicateActiveRequestID(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-r307', 'channel', 'r307')`)
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         OpenAIAgentID,
			"model":            "gpt-6-astra",
		},
	})
	sockPath := startMockRemoteBrokerUDS(t)
	brokerClient := desktop.NewRemoteBrokerClient(sockPath)
	_, _ = NewService(ServiceDeps{DB: db, Keys: brokerClient}).SetKey(ctx, strPtr("sk-r307"))

	prov := &perSourceGateProvider{
		started: map[string]chan struct{}{"Shared text": make(chan struct{})},
		release: map[string]chan struct{}{"Shared text": make(chan struct{})},
	}
	svc := NewService(ServiceDeps{DB: db, Keys: brokerClient, Provider: prov})

	var errA, errB error
	var recB TranslationRecord
	subADone := make(chan struct{})
	subBDone := make(chan struct{})

	go func() {
		defer close(subADone)
		_, errA = svc.Translate(ctx, TranslateRequest{
			ScopeKind: ScopeIM, ScopeID: "chan-r307", RequestID: "sub-A",
			Text: "Shared text", Purpose: PurposeRead, SourceID: "m-shared",
		})
	}()
	<-prov.started["Shared text"]

	// Coalesce subscriber B onto the exact same in-flight job!
	go func() {
		defer close(subBDone)
		recB, errB = svc.Translate(ctx, TranslateRequest{
			ScopeKind: ScopeIM, ScopeID: "chan-r307", RequestID: "sub-B",
			Text: "Shared text", Purpose: PurposeRead, SourceID: "m-shared",
		})
	}()

	// Wait until sub-B is registered on the shared job.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		svc.mu.Lock()
		resB, hasB := svc.reservations[ScopeIM+"\x00chan-r307\x00sub-B"]
		boundB := hasB && resB != nil && resB.jobKey != ""
		svc.mu.Unlock()
		if boundB {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Duplicate active requestId ("sub-B") MUST fail with 409 WITHOUT cancelling sub-B!
	_, dupErr := svc.Translate(ctx, TranslateRequest{
		ScopeKind: ScopeIM, ScopeID: "chan-r307", RequestID: "sub-B",
		Text: "Shared text", Purpose: PurposeRead, SourceID: "m-shared",
	})
	var se *SafeError
	if !errors.As(dupErr, &se) || se.Status != http.StatusConflict {
		t.Fatalf("duplicate active requestId expected 409 SafeError, got %v", dupErr)
	}

	// Cancel subscriber A ONLY -> A MUST unblock immediately with ErrRequestCanceled while job keeps running!
	if err := svc.Cancel(ctx, ScopeIM, "chan-r307", "sub-A"); err != nil {
		t.Fatalf("cancel sub-A: %v", err)
	}
	select {
	case <-subADone:
	case <-time.After(2 * time.Second):
		t.Fatalf("subscriber A did not unblock immediately after Cancel(sub-A)!")
	}
	if !errors.Is(errA, ErrRequestCanceled) {
		t.Fatalf("subscriber A expected ErrRequestCanceled, got %v", errA)
	}

	// Now release provider -> subscriber B MUST succeed normally with only 1 provider call!
	close(prov.release["Shared text"])
	select {
	case <-subBDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("subscriber B did not finish after provider release")
	}
	if errB != nil || recB.Text != "[fr] Shared text" || prov.calls.Load() != 1 {
		t.Fatalf("subscriber B failed or did not coalesce! recB=%+v errB=%v calls=%d", recB, errB, prov.calls.Load())
	}
}

// TestR4_06_UTF16LengthParityAndExplicitNullDocumentRejected reproduces Codex Round 4 R2-06 probes:
// 1. 80-char accented reference ID (160 UTF-8 bytes, 80 UTF-16 units) accepted matching TS.
// 2. 120-emoji label truncated to 200 UTF-16 units (100 emoji), matching real @gian/shared byte-for-byte.
// 3. Explicit "document": null rejected with HTTP 400 (distinct from omitted "document").
func TestR4_06_UTF16LengthParityAndExplicitNullDocumentRejected(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-r406', 'channel', 'r406')`)
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         OpenAIAgentID,
			"model":            "gpt-6-astra",
		},
	})
	sockPath := startMockRemoteBrokerUDS(t)
	brokerClient := desktop.NewRemoteBrokerClient(sockPath)
	_, _ = NewService(ServiceDeps{DB: db, Keys: brokerClient}).SetKey(ctx, strPtr("sk-r406"))

	svc := NewService(ServiceDeps{DB: db, Keys: brokerClient, Provider: &perSourceGateProvider{}})
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	accentID := strings.Repeat("é", 80)    // 80 UTF-16 code units, 160 UTF-8 bytes!
	emojiLabel := strings.Repeat("😀", 120) // 240 UTF-16 code units -> must truncate to 200 (100 emoji)!
	wantTruncLabel := strings.Repeat("😀", 100)

	doc := &ComposerDocument{
		Version: 1,
		Segments: []ComposerSegment{
			TextSegment("Hello"),
			ReferenceSegment(accentID, "context", emojiLabel, "file"),
		},
	}
	norm, err := NormalizeComposerDocument(doc)
	if err != nil {
		t.Fatalf("R2-06 80-char accented ID rejected unexpectedly: %v", err)
	}
	if len(norm.Segments) != 2 || norm.Segments[1].ID == nil || *norm.Segments[1].ID != accentID {
		t.Fatalf("R2-06 accented ID mismatch: %+v", norm.Segments)
	}
	if norm.Segments[1].Label == nil || *norm.Segments[1].Label != wantTruncLabel || utf16Len(*norm.Segments[1].Label) != 200 {
		t.Fatalf("R2-06 emoji label UTF-16 truncation mismatch: lenUTF16=%d want=200", utf16Len(*norm.Segments[1].Label))
	}

	// Verify exact byte-for-byte parity against real @gian/shared normalizeComposerDocument in Node.js!
	nodeBin := "/Applications/Gian.app/Contents/Resources/runtime/node"
	if _, err := os.Stat(nodeBin); err != nil {
		if found, lerr := exec.LookPath("node"); lerr == nil {
			nodeBin = found
		} else {
			nodeBin = ""
		}
	}
	if nodeBin != "" {
		wd, _ := os.Getwd()
		contextTS := filepath.Clean(filepath.Join(wd, "..", "..", "..", "shared", "src", "context.ts"))
		if _, err := os.Stat(contextTS); err == nil {
			rawInput, _ := json.Marshal(doc)
			rawGoNorm, _ := json.Marshal(norm)
			script := `
import { pathToFileURL } from 'node:url';
const [ctxPath, rawIn, rawGo] = process.argv.slice(1);
const mod = await import(pathToFileURL(ctxPath).href);
const tsNorm = mod.normalizeComposerDocument(JSON.parse(rawIn));
const goNorm = JSON.parse(rawGo);
if (!tsNorm || tsNorm.segments[1].id !== goNorm.segments[1].id || tsNorm.segments[1].label !== goNorm.segments[1].label || tsNorm.segments[1].label.length !== 200) {
  throw new Error('UTF-16 parity mismatch: ts=' + JSON.stringify(tsNorm) + ' go=' + rawGo);
}
console.log('UTF16_COMPOSER_PARITY_OK');
`
			cmd := exec.Command(nodeBin, "--experimental-transform-types", "--input-type=module", "-e", script, contextTS, string(rawInput), string(rawGoNorm))
			out, err := cmd.CombinedOutput()
			if err != nil || !strings.Contains(string(out), "UTF16_COMPOSER_PARITY_OK") {
				t.Fatalf("Node @gian/shared UTF-16 parity failed: err=%v out=%s", err, string(out))
			}
		}
	}

	// Explicit "document": null MUST return HTTP 400!
	recNull := httptest.NewRecorder()
	mux.ServeHTTP(recNull, httptest.NewRequest(http.MethodPost, "/api/im/chan-r406/translation/requests",
		strings.NewReader(`{"requestId":"null-doc","text":"Hello","purpose":"send","document":null}`)))
	if recNull.Code != http.StatusBadRequest {
		t.Fatalf("R2-06 explicit document:null expected HTTP 400, got %d body=%s", recNull.Code, recNull.Body.String())
	}
}

// TestR4_07_ActiveRequestDuplicateRejectedEvenOnCacheHit reproduces Codex Round 4 R2-07:
// reusing an active requestId with ALREADY-CACHED content MUST return 409 (not 200)!
func TestR4_07_ActiveRequestDuplicateRejectedEvenOnCacheHit(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-r407', 'channel', 'r407')`)
	_, _ = db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         OpenAIAgentID,
			"model":            "gpt-6-astra",
		},
	})
	sockPath := startMockRemoteBrokerUDS(t)
	brokerClient := desktop.NewRemoteBrokerClient(sockPath)
	_, _ = NewService(ServiceDeps{DB: db, Keys: brokerClient}).SetKey(ctx, strPtr("sk-r407"))

	prov := &perSourceGateProvider{
		started: map[string]chan struct{}{"Slow text": make(chan struct{})},
		release: map[string]chan struct{}{"Slow text": make(chan struct{})},
	}
	svc := NewService(ServiceDeps{DB: db, Keys: brokerClient, Provider: prov})

	// 1. Seed cache with "Cached text".
	if _, err := svc.Translate(ctx, TranslateRequest{
		ScopeKind: ScopeIM, ScopeID: "chan-r407", RequestID: "seed-1",
		Text: "Cached text", Purpose: PurposeRead, SourceID: "m-cached",
	}); err != nil {
		t.Fatalf("seed cache: %v", err)
	}

	// 2. Start an in-flight request with RequestID="active-req-1" on "Slow text".
	doneSlow := make(chan error, 1)
	go func() {
		_, err := svc.Translate(ctx, TranslateRequest{
			ScopeKind: ScopeIM, ScopeID: "chan-r407", RequestID: "active-req-1",
			Text: "Slow text", Purpose: PurposeRead, SourceID: "m-slow",
		})
		doneSlow <- err
	}()
	<-prov.started["Slow text"]

	// 3. Reusing "active-req-1" on ALREADY-CACHED "Cached text" MUST return 409 (not 200)!
	_, dupErr := svc.Translate(ctx, TranslateRequest{
		ScopeKind: ScopeIM, ScopeID: "chan-r407", RequestID: "active-req-1",
		Text: "Cached text", Purpose: PurposeRead, SourceID: "m-cached",
	})
	var se *SafeError
	if !errors.As(dupErr, &se) || se.Status != http.StatusConflict {
		t.Fatalf("R2-07 duplicate active requestId on cached content expected 409 SafeError, got %v", dupErr)
	}

	// Original in-flight request MUST still complete cleanly!
	close(prov.release["Slow text"])
	if err := <-doneSlow; err != nil {
		t.Fatalf("original active request failed: %v", err)
	}
}

// TestR4_08_ConcurrentTransactionalAndStandaloneConfigRevisionBumpsLinearizable reproduces Codex Round 4 R2-08:
// concurrent transactional (PatchWithHook + BumpConfigRevisionTx) and standalone BumpConfigRevision
// MUST be strictly linearizable with zero lost increments (e.g. 3 -> 4, 5, ..., 3+N)!
func TestR4_08_ConcurrentTransactionalAndStandaloneConfigRevisionBumpsLinearizable(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	if err := db.Settings().SetRaw(ctx, configRevisionKey, "3"); err != nil {
		t.Fatalf("seed revision 3: %v", err)
	}
	svc := NewService(ServiceDeps{DB: db})

	const half = 6
	results := make(chan int64, half*2)
	errs := make(chan error, half*2)
	start := make(chan struct{})
	var wg sync.WaitGroup

	for i := 0; i < half; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			rev, err := svc.BumpConfigRevision(ctx)
			if err != nil {
				errs <- err
				return
			}
			results <- rev
		}()
		go func(idx int) {
			defer wg.Done()
			<-start
			var rev int64
			_, err := db.Settings().(*sqlite.SettingsRepo).PatchWithHook(ctx, map[string]any{
				"translation": map[string]any{
					"sending_language": "en",
					"reading_language": "fr",
					"agent_id":         OpenAIAgentID,
					"model":            fmt.Sprintf("gpt-6-m%d", idx),
				},
			}, func(tx *sql.Tx) error {
				var bErr error
				rev, bErr = svc.BumpConfigRevisionTx(ctx, tx)
				return bErr
			})
			if err != nil {
				errs <- err
				return
			}
			results <- rev
		}(i)
	}
	close(start)
	wg.Wait()
	close(results)
	close(errs)

	for err := range errs {
		t.Fatalf("concurrent revision bump error: %v", err)
	}
	seen := map[int64]bool{}
	for rev := range results {
		if seen[rev] {
			t.Fatalf("R2-08 duplicate revision %d returned under concurrent transactional+standalone bumps!", rev)
		}
		seen[rev] = true
	}
	wantFinal := int64(3 + half*2)
	if got := svc.ConfigRevision(ctx); got != wantFinal {
		t.Fatalf("R2-08 lost increment! final revision=%d want=%d (seen=%v)", got, wantFinal, seen)
	}
}

type blockingKeyStore struct {
	key     string
	armed   atomic.Bool
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (b *blockingKeyStore) Available() bool { return true }
func (b *blockingKeyStore) TranslationKeyGet(ctx context.Context) (*string, error) {
	if b.armed.Load() {
		// Deliberately ignore ctx to reproduce worst-case blocking broker probe (R2-07)!
		b.once.Do(func() { close(b.entered) })
		<-b.release
	}
	k := b.key
	return &k, nil
}
func (b *blockingKeyStore) TranslationKeySet(ctx context.Context, key *string) error { return nil }

type deadlineKeyStore struct{ blockingKeyStore }

func (*deadlineKeyStore) TranslationKeyGet(ctx context.Context) (*string, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

func TestRequestDeadlineDuringKeyLookup(t *testing.T) {
	db := openTranslateTestDB(t)
	if _, err := db.Settings().Patch(t.Context(), map[string]any{
		"translation": map[string]any{
			"sending_language": "en", "reading_language": "fr",
			"agent_id": OpenAIAgentID, "model": "gpt-6-astra",
		},
	}); err != nil {
		t.Fatal(err)
	}
	prov := &countingFailProvider{}
	svc := NewService(ServiceDeps{
		DB: db, Keys: &deadlineKeyStore{}, Provider: prov,
		IMScopeChecker: func(context.Context, string) bool { return true },
	})
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	_, err := svc.Translate(ctx, TranslateRequest{
		ScopeKind: ScopeIM, ScopeID: "channel", RequestID: "deadline", Text: "Hello", Purpose: PurposeRead,
	})
	if !errors.Is(err, ErrRequestCanceled) || prov.calls.Load() != 0 {
		t.Fatalf("expired request: %v, provider calls: %d", err, prov.calls.Load())
	}
}

type countingFailProvider struct {
	calls atomic.Int32
}

func (c *countingFailProvider) Translate(ctx context.Context, req ProviderRequest) ([]string, error) {
	c.calls.Add(1)
	return []string{"SHOULD NOT RUN"}, nil
}

func (c *countingFailProvider) ListModels(ctx context.Context, apiKey string) ([]string, error) {
	return []string{"gpt-6-astra"}, nil
}

// TestR5_07_CancelReservationDuringBlockingBrokerNeverExecutesOrPersists reproduces Codex Round 5 R2-07:
// cancelling a reserved translation request while TranslationKeyGet is blocked MUST return
// ErrRequestCanceled when the broker releases, and MUST NEVER invoke the provider or persist any row!
func TestR5_07_CancelReservationDuringBlockingBrokerNeverExecutesOrPersists(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO im_conversations (id, kind, name) VALUES ('chan-r507', 'channel', 'r507')`); err != nil {
		t.Fatalf("seed channel: %v", err)
	}
	if _, err := db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "fr",
			"agent_id":         OpenAIAgentID,
			"model":            "gpt-6-astra",
		},
	}); err != nil {
		t.Fatalf("patch translation settings: %v", err)
	}

	runCase := func(t *testing.T, cancelFn func(svc *Service)) {
		ks := &blockingKeyStore{
			key:     "sk-r507-test",
			entered: make(chan struct{}),
			release: make(chan struct{}),
		}
		prov := &countingFailProvider{}

		svc := NewService(ServiceDeps{DB: db, Keys: ks, Provider: prov})
		if _, err := svc.SetEnabled(ctx, ScopeIM, "chan-r507", true); err != nil {
			t.Fatalf("enable scope: %v", err)
		}
		// Arm broker blocking strictly for the Translate() call (after SetEnabled checks key).
		ks.armed.Store(true)

		done := make(chan struct{})
		var gotErr error
		go func() {
			defer close(done)
			_, gotErr = svc.Translate(ctx, TranslateRequest{
				ScopeKind: ScopeIM,
				ScopeID:   "chan-r507",
				RequestID: "req-r507",
				Text:      "Blocked in broker",
				Purpose:   PurposeRead,
				SourceID:  "m-r507",
			})
		}()

		select {
		case <-ks.entered:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for TranslationKeyGet to block")
		}

		// Cancel while TranslationKeyGet is blocked, then release the broker!
		cancelFn(svc)
		close(ks.release)

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("Translate did not return after broker released")
		}

		if !errors.Is(gotErr, ErrRequestCanceled) {
			t.Fatalf("R2-07 expected ErrRequestCanceled after broker-phase cancel, got %v", gotErr)
		}
		if n := prov.calls.Load(); n != 0 {
			t.Fatalf("R2-07 provider MUST NOT be invoked after reservation cancel; got %d calls", n)
		}
		var persisted int
		if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM translations`).Scan(&persisted); err != nil {
			t.Fatalf("count translations: %v", err)
		}
		if persisted != 0 {
			t.Fatalf("R2-07 expected 0 persisted translations after reservation cancel, got %d", persisted)
		}
	}

	t.Run("explicit_cancel_request", func(t *testing.T) {
		runCase(t, func(svc *Service) {
			if err := svc.Cancel(ctx, ScopeIM, "chan-r507", "req-r507"); err != nil {
				t.Fatalf("Cancel: %v", err)
			}
		})
	})
	t.Run("scope_disable_cancels_unbound_reservation", func(t *testing.T) {
		runCase(t, func(svc *Service) {
			if _, err := svc.SetEnabled(ctx, ScopeIM, "chan-r507", false); err != nil {
				t.Fatalf("SetEnabled(false): %v", err)
			}
		})
	})
}

func TestIMV2ScopeCheckerAllowsV2ConversationTranslation(t *testing.T) {
	ctx := context.Background()
	db := openTranslateTestDB(t)
	if _, err := db.Settings().Patch(ctx, map[string]any{
		"translation": map[string]any{
			"sending_language": "en",
			"reading_language": "zh-CN",
			"agent_id":         OpenAIAgentID,
			"model":            "gpt-6-luna",
		},
	}); err != nil {
		t.Fatalf("patch translation settings: %v", err)
	}

	const v2ChannelID = "01797687083731822450-XSN5DIBRI77LEKZFL2WMRDEA7L"
	const unknownChannelID = "01797687083731822450-UNKNOWNCHANNEL000000000000"

	sockPath := startMockRemoteBrokerUDS(t)
	brokerClient := desktop.NewRemoteBrokerClient(sockPath)
	if err := brokerClient.TranslationKeySet(ctx, strPtr("sk-imv2-test-key")); err != nil {
		t.Fatalf("set translation key: %v", err)
	}

	var calls atomic.Int32
	mockOpenAI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		trJSON, _ := json.Marshal(map[string]any{"translations": []string{"[zh-CN] Hello IM V2"}})
		_ = json.NewEncoder(w).Encode(map[string]any{"output_text": string(trJSON)})
	}))
	defer mockOpenAI.Close()

	prov := NewOpenAIProvider(mockOpenAI.URL+"/v1", mockOpenAI.Client())
	prov.AllowLoopbackForTest = true

	// Without IMScopeChecker, a V2 conversation ID absent from V1 im_conversations returns 404.
	svcWithoutChecker := NewService(ServiceDeps{
		DB:       db,
		Keys:     brokerClient,
		Provider: prov,
	})
	muxWithout := http.NewServeMux()
	svcWithoutChecker.RegisterRoutes(muxWithout)
	rec404 := httptest.NewRecorder()
	muxWithout.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/api/im/"+v2ChannelID+"/translation/state", nil))
	if rec404.Code != http.StatusNotFound {
		t.Fatalf("without IMScopeChecker expected 404, got %d %s", rec404.Code, rec404.Body.String())
	}

	// With IMScopeChecker wired (as cmd/gian-host does with imv2.PABridge.HasConversation),
	// GET/PATCH/POST/DELETE all succeed for V2 IDs while unknown IDs still fail closed with 404.
	svc := NewService(ServiceDeps{
		DB:       db,
		Keys:     brokerClient,
		Provider: prov,
		IMScopeChecker: func(_ context.Context, scopeID string) bool {
			return scopeID == v2ChannelID
		},
	})
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	recUnknown := httptest.NewRecorder()
	mux.ServeHTTP(recUnknown, httptest.NewRequest(http.MethodGet, "/api/im/"+unknownChannelID+"/translation/state", nil))
	if recUnknown.Code != http.StatusNotFound {
		t.Fatalf("unknown V2 channel expected 404, got %d %s", recUnknown.Code, recUnknown.Body.String())
	}

	recState := httptest.NewRecorder()
	mux.ServeHTTP(recState, httptest.NewRequest(http.MethodGet, "/api/im/"+v2ChannelID+"/translation/state", nil))
	if recState.Code != http.StatusOK {
		t.Fatalf("GET V2 translation state failed: %d %s", recState.Code, recState.Body.String())
	}

	recPatch := httptest.NewRecorder()
	mux.ServeHTTP(recPatch, httptest.NewRequest(http.MethodPatch, "/api/im/"+v2ChannelID+"/translation/state", strings.NewReader(`{"enabled":true}`)))
	if recPatch.Code != http.StatusOK || !strings.Contains(recPatch.Body.String(), `"enabled":true`) {
		t.Fatalf("PATCH V2 translation state failed: %d %s", recPatch.Code, recPatch.Body.String())
	}

	recPost := httptest.NewRecorder()
	mux.ServeHTTP(recPost, httptest.NewRequest(http.MethodPost, "/api/im/"+v2ChannelID+"/translation/requests",
		strings.NewReader(`{"requestId":"v2-req-1","text":"Hello IM V2","purpose":"read","sourceId":"01797688820681541594-R4KDAPBTNZ52FQCW5E3WDF5W2Y"}`)))
	if recPost.Code != http.StatusOK {
		t.Fatalf("POST V2 translation request failed: %d %s", recPost.Code, recPost.Body.String())
	}
	var tr TranslationRecord
	if err := json.Unmarshal(recPost.Body.Bytes(), &tr); err != nil {
		t.Fatalf("decode V2 translation response: %v", err)
	}
	if tr.SessionID != v2ChannelID || tr.Text != "[zh-CN] Hello IM V2" || tr.TargetLanguage != "zh-CN" || calls.Load() != 1 {
		t.Fatalf("unexpected V2 translation record: %+v calls=%d", tr, calls.Load())
	}

	// Second request with same content + sourceId hits SQLite cache cleanly.
	recCached := httptest.NewRecorder()
	mux.ServeHTTP(recCached, httptest.NewRequest(http.MethodPost, "/api/im/"+v2ChannelID+"/translation/requests",
		strings.NewReader(`{"requestId":"v2-req-2","text":"Hello IM V2","purpose":"read","sourceId":"01797688820681541594-R4KDAPBTNZ52FQCW5E3WDF5W2Y"}`)))
	if recCached.Code != http.StatusOK || calls.Load() != 1 {
		t.Fatalf("expected cached V2 translation hit: code=%d calls=%d body=%s", recCached.Code, calls.Load(), recCached.Body.String())
	}

	// DELETE cancel route also resolves V2 scope cleanly.
	recDel := httptest.NewRecorder()
	mux.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/api/im/"+v2ChannelID+"/translation/requests/v2-req-nonexistent", nil))
	if recDel.Code != http.StatusOK {
		t.Fatalf("DELETE V2 translation request failed: %d %s", recDel.Code, recDel.Body.String())
	}
}
