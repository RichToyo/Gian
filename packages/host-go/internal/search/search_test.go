package search

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/importer"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func strPtr(s string) *string { return &s }

func openSearchTestDB(t *testing.T) *sqlite.DB {
	t.Helper()
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path: filepath.Join(t.TempDir(), "search-v2.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestP1_03_LongQueryNoPanicAndUnicodeUTF16Offsets(t *testing.T) {
	// P1-03: 162-char and 256-char queries MUST NOT panic when len(query) > maxRunes (160).
	longQuery := strings.Repeat("a", 162)
	body := "prefix " + longQuery + " suffix"
	snippet, ranges := BuildPlainSnippet(body, longQuery, 160)
	if strings.Contains(snippet, "<mark>") {
		t.Fatalf("P1-03: snippet must be plain text without <mark>, got %q", snippet)
	}
	if len(ranges) == 0 || ranges[0].Start < 0 || ranges[0].End <= ranges[0].Start {
		t.Fatalf("P1-03: invalid ranges for 162-char query: %+v snippet=%q", ranges, snippet)
	}

	// 256-char query at exact start and middle.
	q256 := strings.Repeat("b", 256)
	s2, r2 := BuildPlainSnippet(q256+" tail", q256, 160)
	if len(s2) == 0 || len(r2) == 0 {
		t.Fatalf("256-char snippet failed: s2=%q r2=%+v", s2, r2)
	}

	// Emoji UTF-16 surrogate pair (🚀 takes 2 UTF-16 code units!) + Turkish İ case-folding.
	textWithEmoji := "Go 🚀 İstanbul launch"
	// "Go " = 3 UTF-16 units; "🚀" = 2 UTF-16 units; " " = 1 UTF-16 unit => "İstanbul" starts at UTF-16 offset 6, length 8 => [6, 14).
	emojiRanges := FindLiteralUTF16Ranges(textWithEmoji, "istanbul", 10)
	if len(emojiRanges) != 1 || emojiRanges[0].Start != 6 || emojiRanges[0].End != 14 {
		t.Fatalf("P1-03: expected UTF-16 range [6,14) across emoji+Turkish I, got %+v", emojiRanges)
	}
}

func TestP0_11_HiddenSessionExposureAndIncludeArchived(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)
	svc := NewService(db)

	wsObj, err := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-vis", Name: "VisWS", Path: "/tmp/vis-ws"})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	// 1. Visible active session
	visSess, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-visible", WorkspaceID: &wsObj.ID, Executor: "claude", Name: strPtr("Visible Session"),
	})
	if err != nil {
		t.Fatalf("create visible session: %v", err)
	}
	// 2. Hidden session (hidden=1)
	hidSess, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-hidden", WorkspaceID: &wsObj.ID, Executor: "claude", Name: strPtr("Hidden Secret Session"), Hidden: true,
	})
	if err != nil {
		t.Fatalf("create hidden session: %v", err)
	}
	// 3. Archived session (archived=1, hidden=0) + Unfiled session (workspace_id=NULL)
	archSess, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-archived", WorkspaceID: nil, Executor: "codex", Name: strPtr("Archived Unfiled Session"), Archived: true,
	})
	if err != nil {
		t.Fatalf("create archived session: %v", err)
	}

	w := db.Writer()
	if _, err := w.ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES
			('t-vis', ?, 1, 'completed', '[{"type":"text","text":"shared-needle visible turn"}]'),
			('t-hid', ?, 1, 'completed', '[{"type":"text","text":"shared-needle top-secret-hidden-turn"}]'),
			('t-arc', ?, 1, 'completed', '[{"type":"text","text":"shared-needle archived-unfiled-turn"}]');
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence) VALUES
			('e-vis', ?, 't-vis', 'c1', 'assistant.message', '{"text":"shared-needle visible event"}', 1),
			('e-hid', ?, 't-hid', 'c1', 'assistant.message', '{"text":"shared-needle top-secret-hidden-event"}', 1),
			('e-arc', ?, 't-arc', 'c1', 'assistant.message', '{"text":"shared-needle archived-unfiled-event"}', 1);
	`, visSess.ID, hidSess.ID, archSess.ID, visSess.ID, hidSess.ID, archSess.ID); err != nil {
		t.Fatalf("seed turns/events: %v", err)
	}

	if _, err := svc.ReindexAll(ctx); err != nil {
		t.Fatalf("ReindexAll: %v", err)
	}

	// Global search for hidden secret token MUST return 0 results!
	hidRes, err := svc.Search(ctx, QueryInput{Query: "top-secret-hidden", IncludeArchived: true})
	if err != nil {
		t.Fatalf("Search hidden: %v", err)
	}
	if len(hidRes.Results) != 0 {
		t.Fatalf("P0-11: hidden session leaked in global search: %+v", hidRes.Results)
	}

	// Even if a document was manually upserted for a hidden session, Search MUST filter it out!
	_ = svc.UpsertDocument(ctx, storage.SearchDocument{
		DocumentID: "event:e-hid-manual", Kind: "message", SessionID: hidSess.ID, TurnID: "t-hid",
		Title: "Sneaky", Body: "top-secret-hidden-manual",
	})
	hidRes2, err := svc.Search(ctx, QueryInput{Query: "top-secret-hidden-manual", IncludeArchived: true})
	if err != nil || len(hidRes2.Results) != 0 {
		t.Fatalf("P0-11: live visibility filter missed hidden session doc: %+v err=%v", hidRes2.Results, err)
	}

	// Find & Context on hidden session MUST return 404!
	if _, err := svc.FindInSession(ctx, hidSess.ID, "shared-needle", 10, ""); err == nil || !strings.Contains(err.Error(), "not_found") {
		t.Fatalf("P0-11: FindInSession on hidden session expected not_found, got %v", err)
	}
	turnOne := 1
	if _, err := svc.ReadContext(ctx, ContextRequest{SessionID: hidSess.ID, TurnNumber: &turnOne}); err == nil || !strings.Contains(err.Error(), "not_found") {
		t.Fatalf("P0-11: ReadContext on hidden session expected not_found, got %v", err)
	}

	// Default Search (IncludeArchived=false) excludes archived session; IncludeArchived=true includes it!
	activeOnly, err := svc.Search(ctx, QueryInput{Query: "archived-unfiled-event", IncludeArchived: false})
	if err != nil || len(activeOnly.Results) != 0 {
		t.Fatalf("expected archived session excluded by default, got %+v err=%v", activeOnly.Results, err)
	}
	withArch, err := svc.Search(ctx, QueryInput{Query: "archived-unfiled-event", IncludeArchived: true})
	if err != nil || len(withArch.Results) != 1 || !withArch.Results[0].Archived {
		t.Fatalf("expected archived unfiled session returned with include_archived=true, got %+v err=%v", withArch.Results, err)
	}
}

func TestP1_01_P1_02_P1_04_ContractAndLiveTSValidators(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)
	svc := NewService(db)

	wsObj, _ := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-1", Name: "AlphaWorkbench", Path: "/tmp/alpha"})
	sess, _ := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-1", WorkspaceID: &wsObj.ID, Executor: "claude", Name: strPtr("Refactor Search"),
		WorktreePath: strPtr("/tmp/wt-search"), WorktreeBranch: strPtr("feat/search"),
	})

	w := db.Writer()
	_, err := w.ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES
			('t-1', ?, 1, 'completed', '[{"type":"text","text":"Launch quantum-reactor calibration now"}]'),
			('t-2', ?, 2, 'completed', '[{"type":"text","text":"Verify quantum-reactor report"}]');
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence) VALUES
			('ev-1', ?, 't-1', 'c-1', 'assistant.message', '{"text":"Calibration quantum-reactor succeeded"}', 1),
			('ev-2', ?, 't-2', 'c-2', 'assistant.message', '{"text":"Report verified"}', 2);
	`, sess.ID, sess.ID, sess.ID, sess.ID)
	if err != nil {
		t.Fatalf("seed: %v", err)
	}

	if _, err := svc.ReindexAll(ctx); err != nil {
		t.Fatalf("ReindexAll: %v", err)
	}

	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// 1. GET /api/search
	recSearch := httptest.NewRecorder()
	mux.ServeHTTP(recSearch, httptest.NewRequest(http.MethodGet, "/api/search?q=quantum-reactor&types=message&limit=2", nil))
	if recSearch.Code != http.StatusOK {
		t.Fatalf("GET /api/search code=%d body=%s", recSearch.Code, recSearch.Body.String())
	}
	var searchPage SearchPage
	if err := json.Unmarshal(recSearch.Body.Bytes(), &searchPage); err != nil {
		t.Fatalf("decode SearchPage: %v", err)
	}
	if len(searchPage.Results) != 2 || searchPage.NextCursor == nil || searchPage.IndexRevision == "" {
		t.Fatalf("unexpected SearchPage: %+v", searchPage)
	}

	// P1-02: malformed cursor MUST return 400 invalid_argument (not 409).
	recBadCur := httptest.NewRecorder()
	mux.ServeHTTP(recBadCur, httptest.NewRequest(http.MethodGet, "/api/search?q=quantum-reactor&cursor=!!!not-base64!!!", nil))
	if recBadCur.Code != http.StatusBadRequest || !strings.Contains(recBadCur.Body.String(), "invalid_argument") {
		t.Fatalf("P1-02: malformed cursor got code=%d body=%s, want 400 invalid_argument", recBadCur.Code, recBadCur.Body.String())
	}

	// Mutating the index bumps persistent index_revision -> old valid cursor returns 409 stale_cursor!
	if err := svc.UpsertDocument(ctx, storage.SearchDocument{
		DocumentID: "workspace:ws-extra", Kind: "workspace", Title: "Extra", Body: "extra",
	}); err != nil {
		t.Fatalf("P1-02: upsert extra doc: %v", err)
	}
	recStaleCur := httptest.NewRecorder()
	mux.ServeHTTP(recStaleCur, httptest.NewRequest(http.MethodGet,
		"/api/search?q=quantum-reactor&types=message&limit=2&cursor="+*searchPage.NextCursor, nil))
	if recStaleCur.Code != http.StatusConflict || !strings.Contains(recStaleCur.Body.String(), "stale_cursor") {
		t.Fatalf("P1-02: stale cursor got code=%d body=%s, want 409 stale_cursor", recStaleCur.Code, recStaleCur.Body.String())
	}

	// 2. GET /api/search/status
	recStatus := httptest.NewRecorder()
	mux.ServeHTTP(recStatus, httptest.NewRequest(http.MethodGet, "/api/search/status", nil))
	if recStatus.Code != http.StatusOK {
		t.Fatalf("GET /api/search/status code=%d body=%s", recStatus.Code, recStatus.Body.String())
	}

	// 3. GET /api/sessions/{id}/find (also test bounded scan budget -> partial coverage)
	recFind := httptest.NewRecorder()
	mux.ServeHTTP(recFind, httptest.NewRequest(http.MethodGet, "/api/sessions/"+sess.ID+"/find?q=quantum-reactor&limit=2", nil))
	if recFind.Code != http.StatusOK {
		t.Fatalf("GET /find code=%d body=%s", recFind.Code, recFind.Body.String())
	}
	var findPage FindPage
	if err := json.Unmarshal(recFind.Body.Bytes(), &findPage); err != nil {
		t.Fatalf("decode FindPage: %v", err)
	}
	if len(findPage.Matches) != 2 || findPage.QueryRevision == "" {
		t.Fatalf("unexpected FindPage: %+v", findPage)
	}

	// 4. GET /api/sessions/{id}/context (by document_id, by message_id, missing message_id -> 404, mismatch -> 409)
	firstMatch := findPage.Matches[0]
	msgID, _ := firstMatch.Target["message_id"].(string)
	textRev, _ := firstMatch.Target["text_revision"].(string)

	recCtx := httptest.NewRecorder()
	mux.ServeHTTP(recCtx, httptest.NewRequest(http.MethodGet,
		"/api/sessions/"+sess.ID+"/context?turn=1&before=0&after=1&message_id="+msgID+"&text_revision="+textRev, nil))
	if recCtx.Code != http.StatusOK {
		t.Fatalf("GET /context by message_id code=%d body=%s", recCtx.Code, recCtx.Body.String())
	}

	// Missing message_id MUST return 404 (P1-02).
	recMissMsg := httptest.NewRecorder()
	mux.ServeHTTP(recMissMsg, httptest.NewRequest(http.MethodGet,
		"/api/sessions/"+sess.ID+"/context?turn=1&message_id=1:assistant:nonexistent", nil))
	if recMissMsg.Code != http.StatusNotFound {
		t.Fatalf("P1-02: missing message_id code=%d body=%s, want 404", recMissMsg.Code, recMissMsg.Body.String())
	}

	// Wrong text_revision MUST return 409 text_revision_mismatch.
	recBadRev := httptest.NewRecorder()
	mux.ServeHTTP(recBadRev, httptest.NewRequest(http.MethodGet,
		"/api/sessions/"+sess.ID+"/context?turn=1&document_id="+firstMatch.DocumentID+"&text_revision="+strings.Repeat("f", 64), nil))
	if recBadRev.Code != http.StatusConflict {
		t.Fatalf("wrong text_revision code=%d, want 409", recBadRev.Code)
	}

	// 5. Bounded scan budget test on FindInSession (P1-04).
	svc.SetScanBudget(1)
	recBounded := httptest.NewRecorder()
	mux.ServeHTTP(recBounded, httptest.NewRequest(http.MethodGet, "/api/sessions/"+sess.ID+"/find?q=quantum-reactor&limit=10", nil))
	var boundedPage FindPage
	_ = json.Unmarshal(recBounded.Body.Bytes(), &boundedPage)
	if boundedPage.TotalComplete || boundedPage.Coverage.State != "partial" || boundedPage.NextCursor == nil {
		t.Fatalf("P1-04: bounded scan expected partial/total_complete=false/next_cursor, got %+v", boundedPage)
	}

	// 6. Live Node.js validation of all 4 Go JSON payloads against packages/web/src/api.ts shape validators!
	validateResponsesWithNodeTS(t, recSearch.Body.Bytes(), recFind.Body.Bytes(), recCtx.Body.Bytes(), recStatus.Body.Bytes())
}

func validateResponsesWithNodeTS(t *testing.T, searchJSON, findJSON, contextJSON, statusJSON []byte) {
	t.Helper()
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not available for live TS validator check")
	}
	script := `
const payload = JSON.parse(process.argv[1]);

function isSearchCoverage(value) {
  if (!value || typeof value !== 'object') return false;
  return ['ready', 'building', 'partial', 'error'].includes(String(value.state))
    && typeof value.complete === 'boolean'
    && typeof value.indexed === 'number'
    && typeof value.pending === 'number';
}
function isSearchResult(value) {
  if (!value || typeof value !== 'object') return false;
  return typeof value.id === 'string'
    && typeof value.kind === 'string'
    && typeof value.title === 'string'
    && Array.isArray(value.ranges)
    && value.ranges.every(r => typeof r.start === 'number' && typeof r.end === 'number')
    && !!value.target && typeof value.target === 'object'
    && typeof value.updated_at === 'string'
    && typeof value.archived === 'boolean'
    && (!value.snippet || !value.snippet.includes('<mark>'));
}

const s = payload.search;
if (!s || !Array.isArray(s.results) || !s.results.every(isSearchResult) || !isSearchCoverage(s.coverage) || typeof s.index_revision !== 'string') {
  throw new Error('SearchPage failed packages/web/src/api.ts validator');
}
const f = payload.find;
if (!f || !Array.isArray(f.matches) || typeof f.total !== 'number' || typeof f.total_complete !== 'boolean' || typeof f.query_revision !== 'string' || !isSearchCoverage(f.coverage)) {
  throw new Error('FindPage failed packages/web/src/api.ts validator');
}
const c = payload.context;
if (!c || !Array.isArray(c.events) || !c.session || c.session.projection !== 'search-context' || !c.window || typeof c.history_complete !== 'boolean') {
  throw new Error('SearchContextPage failed packages/web/src/api.ts validator');
}
const st = payload.status;
if (!st || typeof st.schema_version !== 'number' || typeof st.index_revision !== 'string' || typeof st.backfill_complete !== 'boolean' || !isSearchCoverage(st.coverage)) {
  throw new Error('SearchStatus failed packages/web/src/api.ts validator');
}
console.log('TS_VALIDATORS_OK');
`
	bundle, _ := json.Marshal(map[string]json.RawMessage{
		"search":  searchJSON,
		"find":    findJSON,
		"context": contextJSON,
		"status":  statusJSON,
	})
	cmd := exec.Command(nodePath, "-e", script, string(bundle))
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		t.Fatalf("Live TS validator check failed: %v\n%s", err, out.String())
	}
	if !strings.Contains(out.String(), "TS_VALIDATORS_OK") {
		t.Fatalf("unexpected node output: %s", out.String())
	}
}

func TestConcurrentSearchAndReindexUnderRace(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)
	svc := NewService(db)

	for i := 0; i < 15; i++ {
		if err := svc.UpsertDocument(ctx, storage.SearchDocument{
			DocumentID: fmt.Sprintf("workspace:seed-%d", i),
			Kind:       "workspace",
			Title:      fmt.Sprintf("Seed %d", i),
			Body:       fmt.Sprintf("concurrent search payload number %d", i),
		}); err != nil {
			t.Fatalf("seed upsert: %v", err)
		}
	}

	var wg sync.WaitGroup
	for w := 0; w < 3; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				id := fmt.Sprintf("workspace:w%d-doc%d", worker, i)
				if err := svc.UpsertDocument(ctx, storage.SearchDocument{
					DocumentID: id,
					Kind:       "workspace",
					Title:      "Concurrent Doc",
					Body:       fmt.Sprintf("concurrent search payload worker %d iter %d", worker, i),
				}); err != nil {
					t.Errorf("UpsertDocument(%s): %v", id, err)
				}
				if i%3 == 0 {
					if err := svc.DeleteDocument(ctx, id); err != nil {
						t.Errorf("DeleteDocument(%s): %v", id, err)
					}
				}
			}
		}(w)
	}
	for r := 0; r < 5; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				if _, err := svc.Search(ctx, QueryInput{Query: "payload", Limit: 10}); err != nil {
					t.Errorf("concurrent Search: %v", err)
				}
				if _, err := svc.Status(ctx); err != nil {
					t.Errorf("concurrent Status: %v", err)
				}
			}
		}()
	}
	wg.Wait()
}

// R2-09: Canonical fold.ts identity (user_message -> 1:user:<call_id>), strict anchor validation
// (invalid message_id -> 400, nonexistent turn=999 -> 404), numeric ms event timestamps, and
// Event Storage v3 artifact hydration!
func TestR2_09_CanonicalFoldAnchorsNumericTimestampsAndArtifactHydration(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)
	wsObj, _ := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-fold", Name: "FoldRepo", Path: "/tmp/fold"})
	sess, _ := db.Sessions().Create(ctx, storage.Session{ID: "sess-fold", WorkspaceID: &wsObj.ID, Executor: "claude", Name: strPtr("Fold Session")})
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES ('turn-f1', ?, 1, 'completed', '[]', '{}')`, sess.ID)

	// Seed canonical TS user_message + assistant display.type==="message" + reasoning (must NOT be indexed!) + artifact link!
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO event_artifacts (id, mime_type, format, encoding, byte_length, stored_size, chunk_count, created_at)
		VALUES ('art-1', 'text/plain', 'text', 'identity', 17, 17, 1, '2026-10-05T10:01:00Z');
		INSERT INTO event_artifact_chunks (artifact_id, chunk_index, data)
		VALUES ('art-1', 0, CAST('hydrated-payload!' AS BLOB));
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at) VALUES
			('ev-u1', ?, 'turn-f1', 'call-u1', 'user_message', '{"text":"Deploy fold-needle now","artifact":{"__gian_artifact":1,"id":"art-1","format":"text"}}', 1, '2026-10-05T10:01:00Z'),
			('ev-r1', ?, 'turn-f1', 'call-r1', 'reasoning', '{"display":{"type":"reasoning","data":{"text":"secret-reasoning-must-not-index"}}}', 2, '2026-10-05T10:01:05Z'),
			('ev-a1', ?, 'turn-f1', 'call-a1', 'message', '{"display":{"type":"message","data":{"role":"assistant","itemId":"item-9","delta":true,"text":"Assistant reply fold-needle"}}}', 3, '2026-10-05T10:01:10Z');
	`, sess.ID, sess.ID, sess.ID)

	svc := NewService(db)
	if _, err := svc.ReindexAll(ctx); err != nil {
		t.Fatalf("ReindexAll: %v", err)
	}
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// 1. Reasoning MUST NOT be indexed as a searchable message!
	resReason, err := svc.Search(ctx, QueryInput{Query: "secret-reasoning-must-not-index"})
	if err != nil || len(resReason.Results) != 0 {
		t.Fatalf("R2-09: reasoning event was wrongly indexed: %+v err=%v", resReason.Results, err)
	}

	// 2. user_message MUST fold to canonical "1:user:call-u1" (NOT "1:assistant:ev-u1"!) and assistant to "1:assistant:item-9"!
	resFold, err := svc.Search(ctx, QueryInput{Query: "fold-needle", Types: []string{"message"}})
	if err != nil || len(resFold.Results) != 2 {
		t.Fatalf("R2-09: expected 2 folded message hits, got %+v err=%v", resFold.Results, err)
	}
	gotMsgIDs := map[string]string{}
	for _, r := range resFold.Results {
		mid, _ := r.Target["message_id"].(string)
		mk, _ := r.Target["message_kind"].(string)
		gotMsgIDs[mid] = mk
	}
	if gotMsgIDs["1:user:call-u1"] != "user" || gotMsgIDs["1:assistant:item-9"] != "assistant" {
		t.Fatalf("R2-09: canonical fold message_id mismatch: %+v", gotMsgIDs)
	}

	// 3. Invalid message_id MUST return 400 (NOT 200!); nonexistent turn=999 MUST return 404 (NOT 200!)!
	recBadMsg := httptest.NewRecorder()
	mux.ServeHTTP(recBadMsg, httptest.NewRequest(http.MethodGet, "/api/sessions/"+sess.ID+"/context?message_id=not-a-valid-id&turn=1", nil))
	if recBadMsg.Code != http.StatusBadRequest {
		t.Fatalf("R2-09: invalid message_id expected 400, got %d (%s)", recBadMsg.Code, recBadMsg.Body.String())
	}

	recBadTurn := httptest.NewRecorder()
	mux.ServeHTTP(recBadTurn, httptest.NewRequest(http.MethodGet, "/api/sessions/"+sess.ID+"/context?turn=999", nil))
	if recBadTurn.Code != http.StatusNotFound {
		t.Fatalf("R2-09: nonexistent turn=999 expected 404, got %d (%s)", recBadTurn.Code, recBadTurn.Body.String())
	}

	// 4. Valid context request returns numeric ms timestamps AND hydrated Event Storage v3 artifact!
	recOK := httptest.NewRecorder()
	mux.ServeHTTP(recOK, httptest.NewRequest(http.MethodGet, "/api/sessions/"+sess.ID+"/context?message_id=1:user:call-u1&turn=1", nil))
	if recOK.Code != http.StatusOK {
		t.Fatalf("R2-09: valid context failed: %d %s", recOK.Code, recOK.Body.String())
	}
	var ctxPage SearchContextPage
	if err := json.Unmarshal(recOK.Body.Bytes(), &ctxPage); err != nil {
		t.Fatalf("decode SearchContextPage: %v", err)
	}
	if len(ctxPage.Events) != 3 || ctxPage.Events[0].TS <= 0 {
		t.Fatalf("R2-09: expected numeric ms timestamp > 0 and 3 events, got %+v", ctxPage.Events)
	}
	ev0Data, _ := ctxPage.Events[0].Data.(map[string]any)
	if ev0Data["artifact"] != "hydrated-payload!" {
		t.Fatalf("R2-09: artifact was not hydrated! got %#v", ev0Data["artifact"])
	}
}

// R2-10: 1,001 matches in ONE document MUST report total_complete=false with a valid continuation
// cursor (NOT total=1000, total_complete=true!), AND negative cursor offsets MUST return 400!
func TestR2_10_LongDocOverflowTotalCompleteFalseAndNegativeCursorRejected(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)
	wsObj, _ := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-many", Name: "Many", Path: "/tmp/many"})
	sess, _ := db.Sessions().Create(ctx, storage.Session{ID: "sess-many", WorkspaceID: &wsObj.ID, Executor: "claude", Name: strPtr("Many")})
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES ('turn-m1', ?, 1, 'completed', '[]', '{}')`, sess.ID)

	longText := strings.Repeat("needle ", 1001)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence)
		VALUES ('ev-many', ?, 'turn-m1', 'call-many', 'user_message', ?, 1)
	`, sess.ID, fmt.Sprintf(`{"text":%q}`, longText))

	svc := NewService(db)
	if _, err := svc.ReindexAll(ctx); err != nil {
		t.Fatalf("ReindexAll: %v", err)
	}

	page1, err := svc.FindInSession(ctx, sess.ID, "needle", 20, "")
	if err != nil {
		t.Fatalf("FindInSession page1: %v", err)
	}
	if page1.TotalComplete {
		t.Fatalf("R2-10: 1,001 matches in one doc MUST set total_complete=false (got total=%d complete=true)", page1.Total)
	}
	if page1.NextCursor == nil || page1.Coverage.State != "partial" {
		t.Fatalf("R2-10: expected non-nil continuation cursor and partial coverage, got cursor=%v cov=%+v", page1.NextCursor, page1.Coverage)
	}

	// Verify continuation cursor advances cleanly inside the same long document!
	page2, err := svc.FindInSession(ctx, sess.ID, "needle", 20, *page1.NextCursor)
	if err != nil || len(page2.Matches) != 20 || page2.Matches[0].ID == page1.Matches[0].ID {
		t.Fatalf("R2-10: continuation cursor failed: err=%v len=%d", err, len(page2.Matches))
	}

	// Negative occOffset / docOffset / offset in cursor MUST be rejected with 400 invalid_argument!
	badCur := encodeCursor(cursorPayload{
		V:             1,
		Endpoint:      "find",
		Schema:        SearchSchemaVersion,
		IndexRevision: svc.currentIndexRevision(ctx),
		QueryRevision: page1.QueryRevision,
		DocOffset:     0,
		OccOffset:     -5,
	})
	if _, err := svc.FindInSession(ctx, sess.ID, "needle", 20, badCur); err == nil {
		t.Fatalf("R2-10: expected 400 error on negative occOffset cursor")
	} else {
		var ce *ContractError
		if !errors.As(err, &ce) || ce.Status != 400 {
			t.Fatalf("R2-10: expected 400 ContractError on negative occOffset, got %v", err)
		}
	}
}

// R2-11: Freshly imported DB MUST NOT report ready/empty before backfill, auto-backfills on search,
// and excludes archived tasks unless include_archived=true!
func TestR2_11_FreshImportBackfillAndArchivedTaskFiltering(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)

	// Simulate freshly imported DB rows with ZERO manual ReindexAll call!
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO tasks (id, name, description, status) VALUES
			('task-open', 'Active Rocket Task', 'fresh-import-needle open', 'open'),
			('task-arch', 'Archived Rocket Task', 'fresh-import-needle archived', 'archived');
	`)

	svc := NewService(db)

	// 1. Before backfill runs, Status MUST NOT claim ready/complete with 0 indexed docs!
	stBefore, err := svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status before backfill: %v", err)
	}
	if stBefore.Coverage.State != "building" || stBefore.Coverage.Complete || stBefore.Coverage.Pending == 0 {
		t.Fatalf("R2-11: fresh imported DB falsely reported ready/empty before backfill: %+v", stBefore)
	}

	// 2. Live Search auto-backfills AND excludes archived tasks when include_archived=false!
	resActive, err := svc.Search(ctx, QueryInput{Query: "fresh-import-needle", IncludeArchived: false})
	if err != nil {
		t.Fatalf("Search active: %v", err)
	}
	if len(resActive.Results) != 1 || resActive.Results[0].ID != "task:task-open" {
		t.Fatalf("R2-11: expected ONLY active task (excluding archived), got %+v", resActive.Results)
	}

	// 3. With include_archived=true, archived task IS returned with Archived=true!
	resAll, err := svc.Search(ctx, QueryInput{Query: "fresh-import-needle", IncludeArchived: true})
	if err != nil || len(resAll.Results) != 2 {
		t.Fatalf("R2-11: expected 2 tasks with include_archived=true, got %+v err=%v", resAll.Results, err)
	}
	foundArchived := false
	for _, r := range resAll.Results {
		if r.ID == "task:task-arch" && r.Archived {
			foundArchived = true
		}
	}
	if !foundArchived {
		t.Fatalf("R2-11: archived task missing Archived=true flag: %+v", resAll.Results)
	}
}

// TestR3_09_CanonicalV3DataURLAndNestedArtifactHydration reproduces Codex Round 3 R2-09 probes:
//  1. v3 data-url artifact (mime_type='image/png', bytes='abc') hydrates to exact 'data:image/png;base64,YWJj'.
//  2. Nested JSON artifact containing an inner text artifact AND an inner data-url artifact hydrates
//     identically across BOTH search indexing (foldTurnRawEvents) AND context retrieval (ReadContext)!
func TestR3_09_CanonicalV3DataURLAndNestedArtifactHydration(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)

	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "ArtWS", Path: filepath.Join(t.TempDir(), "art-ws")})
	if err != nil {
		t.Fatalf("create ws: %v", err)
	}
	sess, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: strPtr(ws.ID), Executor: "claude", Name: strPtr("Artifact V3")})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json)
		VALUES ('turn-v3', ?, 1, 'completed', '[]');

		INSERT INTO event_artifacts (id, mime_type, format, encoding, byte_length, stored_size, chunk_count)
		VALUES
			('art-img', 'image/png', 'data-url', 'identity', 3, 3, 1),
			('art-text', 'text/plain', 'text', 'identity', 30, 30, 1),
			('art-outer', 'application/json', 'json', 'identity', 200, 200, 1);

		INSERT INTO event_artifact_chunks (artifact_id, chunk_index, data)
		VALUES
			('art-img', 0, X'616263'),
			('art-text', 0, CAST('nested-artifact-quantum-beacon' AS BLOB)),
			('art-outer', 0, CAST('{"display":{"type":"message","data":{"role":"assistant","itemId":"a-v3","text":{"__gian_artifact":1,"id":"art-text","format":"text"}}},"attachment":{"__gian_artifact":1,"id":"art-img","format":"data-url"}}' AS BLOB));

		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at)
		VALUES (
			'ev-v3', ?, 'turn-v3', 'call-v3', 'assistant_message',
			'{"__gian_event":3,"payload":{"__gian_artifact":1,"id":"art-outer","format":"json"}}',
			1, '2026-10-05T10:00:00Z'
		);
	`, sess.ID, sess.ID)
	if err != nil {
		t.Fatalf("seed v3 artifacts: %v", err)
	}

	svc := NewService(db)

	// 1. Search MUST index the hydrated nested artifact text and return canonical 1:assistant:a-v3!
	res, err := svc.Search(ctx, QueryInput{Query: "nested-artifact-quantum-beacon"})
	if err != nil {
		t.Fatalf("Search nested artifact: %v", err)
	}
	if len(res.Results) != 1 || res.Results[0].Target["message_id"] != "1:assistant:a-v3" {
		t.Fatalf("R2-09 search failed to fold hydrated nested artifact! got %+v", res.Results)
	}

	// 2. ReadContext MUST hydrate BOTH the nested text AND the data-url to exact 'data:image/png;base64,YWJj'!
	turnOne := 1
	cp, err := svc.ReadContext(ctx, ContextRequest{SessionID: sess.ID, TurnNumber: &turnOne, Before: 0, After: 0})
	if err != nil || len(cp.Events) != 1 {
		t.Fatalf("ReadContext failed: len=%d err=%v", len(cp.Events), err)
	}
	dataMap, ok := cp.Events[0].Data.(map[string]any)
	if !ok {
		t.Fatalf("expected hydrated map payload, got %T (%#v)", cp.Events[0].Data, cp.Events[0].Data)
	}
	if gotImg, _ := dataMap["attachment"].(string); gotImg != "data:image/png;base64,YWJj" {
		t.Fatalf("R2-09 data-url hydration mismatch! want %q, got %q", "data:image/png;base64,YWJj", gotImg)
	}
	dispMap, _ := dataMap["display"].(map[string]any)
	dispData, _ := dispMap["data"].(map[string]any)
	if gotTxt, _ := dispData["text"].(string); gotTxt != "nested-artifact-quantum-beacon" {
		t.Fatalf("R2-09 nested text hydration mismatch! got %q", gotTxt)
	}
}

// TestR3_11_SecondImportAfterReadyInvalidatesBackfillAndIndexesNewSession reproduces Codex Round 3 R2-11:
// After search reaches ready/complete=true, a second importer.Import adding a new session MUST
// invalidate backfill completion state so Status no longer claims ready/complete=true and the
// next Search immediately indexes and returns the newly imported session!
func TestR3_11_SecondImportAfterReadyInvalidatesBackfillAndIndexesNewSession(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)
	svc := NewService(db)

	makeLegacy := func(sessID, sessName string) string {
		t.Helper()
		dir := t.TempDir()
		p := filepath.Join(dir, "gian.db")
		ldb, err := sql.Open("sqlite3", p)
		if err != nil {
			t.Fatalf("open legacy: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT,
				created_at TEXT, updated_at TEXT
			);
			INSERT INTO sessions VALUES (?, NULL, 'claude', ?, 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		`, sessID, sessName)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()
		return p
	}

	// 1. First import + Search reaches ready/complete=true.
	leg1 := makeLegacy("s-imp-1", "AlphaInitialToken")
	if _, err := importer.Import(ctx, db, importer.Options{LegacyDBPath: leg1}); err != nil {
		t.Fatalf("first import: %v", err)
	}
	res1, err := svc.Search(ctx, QueryInput{Query: "AlphaInitialToken"})
	if err != nil || len(res1.Results) != 1 {
		t.Fatalf("first search failed: res=%+v err=%v", res1, err)
	}
	stReady, err := svc.Status(ctx)
	if err != nil || stReady.Coverage.State != "ready" || !stReady.Coverage.Complete || !stReady.BackfillComplete {
		t.Fatalf("expected ready/complete=true after first search, got %+v err=%v", stReady, err)
	}

	// 2. Second import adds a brand new session!
	leg2 := makeLegacy("s-imp-2", "OmegaSecondImportToken")
	if _, err := importer.Import(ctx, db, importer.Options{LegacyDBPath: leg2}); err != nil {
		t.Fatalf("second import: %v", err)
	}

	// Status MUST immediately reflect building/complete=false (NOT stale ready/complete=true!).
	stAfterImp2, err := svc.Status(ctx)
	if err != nil {
		t.Fatalf("status after 2nd import: %v", err)
	}
	if stAfterImp2.Coverage.State == "ready" || stAfterImp2.Coverage.Complete || stAfterImp2.BackfillComplete {
		t.Fatalf("R2-11: status still claimed ready/complete=true after 2nd import! got %+v", stAfterImp2)
	}

	// Next Search MUST immediately reindex and return the newly imported session!
	res2, err := svc.Search(ctx, QueryInput{Query: "OmegaSecondImportToken"})
	if err != nil || len(res2.Results) != 1 || res2.Results[0].ID != "session:s-imp-2" {
		t.Fatalf("R2-11: second import session not searchable immediately! got %+v err=%v", res2, err)
	}
}

// TestR4_09_StrictArtifactMarkerValidationAndSingleReaderNoDeadlock reproduces Codex Round 4 R2-09 probes:
//  1. Ordinary JSON objects with __gian_artifact: 0, missing format, or unrecognized format are NOT hydrated.
//  2. With Reader pool restricted to SetMaxOpenConns(1), ReadContext with artifact hydration completes
//     cleanly without deadlocking!
func TestR4_09_StrictArtifactMarkerValidationAndSingleReaderNoDeadlock(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	db := openSearchTestDB(t)
	// Restrict reader pool to ONE connection to reproduce the single-reader deadlock probe!
	db.Reader().SetMaxOpenConns(1)
	db.Reader().SetMaxIdleConns(1)

	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "StrictArt", Path: filepath.Join(t.TempDir(), "sa")})
	if err != nil {
		t.Fatalf("create ws: %v", err)
	}
	sess, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: strPtr(ws.ID), Executor: "claude", Name: strPtr("StrictArt")})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json)
		VALUES ('turn-sa', ?, 1, 'completed', '[]');

		INSERT INTO event_artifacts (id, mime_type, format, encoding, byte_length, stored_size, chunk_count)
		VALUES ('art-real', 'text/plain', 'text', 'identity', 13, 13, 1);

		INSERT INTO event_artifact_chunks (artifact_id, chunk_index, data)
		VALUES ('art-real', 0, CAST('HYDRATED_REAL' AS BLOB));

		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at)
		VALUES (
			'ev-sa', ?, 'turn-sa', 'c-sa', 'assistant_message',
			'{"fakeZero":{"__gian_artifact":0,"id":"art-real","format":"text"},"missingFmt":{"__gian_artifact":1,"id":"art-real"},"badFmt":{"__gian_artifact":1,"id":"art-real","format":"binary"},"realRef":{"__gian_artifact":1,"id":"art-real","format":"text"}}',
			1, '2026-10-05T10:00:00Z'
		);
	`, sess.ID, sess.ID)
	if err != nil {
		t.Fatalf("seed strict artifact test: %v", err)
	}

	svc := NewService(db)
	turnOne := 1
	cp, err := svc.ReadContext(ctx, ContextRequest{SessionID: sess.ID, TurnNumber: &turnOne, Before: 0, After: 0})
	if err != nil || len(cp.Events) != 1 {
		t.Fatalf("R2-09 ReadContext with MaxOpenConns=1 failed/deadlocked: err=%v len=%d", err, len(cp.Events))
	}
	m, ok := cp.Events[0].Data.(map[string]any)
	if !ok {
		t.Fatalf("expected map payload, got %T", cp.Events[0].Data)
	}
	if _, isMap := m["fakeZero"].(map[string]any); !isMap {
		t.Fatalf("R2-09 __gian_artifact:0 was incorrectly hydrated! got %#v", m["fakeZero"])
	}
	if _, isMap := m["missingFmt"].(map[string]any); !isMap {
		t.Fatalf("R2-09 missing format was incorrectly hydrated! got %#v", m["missingFmt"])
	}
	if _, isMap := m["badFmt"].(map[string]any); !isMap {
		t.Fatalf("R2-09 unrecognized format was incorrectly hydrated! got %#v", m["badFmt"])
	}
	if gotReal, _ := m["realRef"].(string); gotReal != "HYDRATED_REAL" {
		t.Fatalf("R2-09 valid artifact ref failed to hydrate! got %#v", m["realRef"])
	}
}

func TestUserSteerIndexedAndSearchable(t *testing.T) {
	ctx := context.Background()
	db := openSearchTestDB(t)

	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "SteerWS", Path: filepath.Join(t.TempDir(), "steer-ws")})
	if err != nil {
		t.Fatalf("create ws: %v", err)
	}
	sess, err := db.Sessions().Create(ctx, storage.Session{
		WorkspaceID: strPtr(ws.ID),
		Executor:    "claude",
		Name:        strPtr("Steer Search Session"),
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	// Turn 1: regular user_message + two mid-turn user.steer events (sharing call_id = turn-1) + assistant message.
	// Turn 2: legacy turn whose prompt is only in turns.input_json + a mid-turn user.steer event.
	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, created_at) VALUES
			('turn-1', ?, 1, 'completed', '[{"type":"text","text":"initial prompt alpha"}]', '2026-10-06T10:00:00Z'),
			('turn-2', ?, 2, 'completed', '[{"type":"text","text":"legacy fallback prompt gamma"}]', '2026-10-06T10:05:00Z');

		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at) VALUES
			('ev-u1', ?, 'turn-1', 'turn-1', 'user_message', '{"text":"initial prompt alpha"}', 1, '2026-10-06T10:00:01Z'),
			('ev-steer-1', ?, 'turn-1', 'turn-1', 'user.steer', '{"text":"steer directive zephyr"}', 2, '2026-10-06T10:00:02Z'),
			('ev-steer-2', ?, 'turn-1', 'turn-1', 'user.steer', '{"text":"","input":[{"type":"text","text":"second steer solstice"}]}', 3, '2026-10-06T10:00:03Z'),
			('ev-a1', ?, 'turn-1', 'msg-a1', 'message', '{"text":"assistant reply acknowledged","itemId":"msg-a1","delta":false}', 4, '2026-10-06T10:00:04Z'),
			('ev-steer-legacy', ?, 'turn-2', 'turn-2', 'user.steer', '{"text":"legacy turn steer comet"}', 5, '2026-10-06T10:05:01Z');
	`, sess.ID, sess.ID, sess.ID, sess.ID, sess.ID, sess.ID, sess.ID)
	if err != nil {
		t.Fatalf("seed steer events: %v", err)
	}

	svc := NewService(db)
	for _, mode := range []string{"IndexSession", "ReindexAll"} {
		t.Run(mode, func(t *testing.T) {
			if mode == "IndexSession" {
				if _, err := svc.ReindexAll(ctx); err != nil {
					t.Fatalf("initial ReindexAll: %v", err)
				}
				if err := svc.IndexSession(ctx, sess.ID); err != nil {
					t.Fatalf("IndexSession: %v", err)
				}
			} else {
				if _, err := svc.ReindexAll(ctx); err != nil {
					t.Fatalf("ReindexAll: %v", err)
				}
			}

			// Verify both user.steer events are found by FindInSession with <turn>:user:<event_id> message IDs.
			for _, tc := range []struct {
				query     string
				wantMsgID string
			}{
				{"steer directive zephyr", "1:user:ev-steer-1"},
				{"second steer solstice", "1:user:ev-steer-2"},
				{"initial prompt alpha", "1:user:turn-1"},
				{"legacy fallback prompt gamma", "2:user:turn-2"},
				{"legacy turn steer comet", "2:user:ev-steer-legacy"},
			} {
				found, err := svc.FindInSession(ctx, sess.ID, tc.query, 10, "")
				if err != nil {
					t.Fatalf("FindInSession(%q): %v", tc.query, err)
				}
				if found.Total != 1 || len(found.Matches) != 1 {
					t.Fatalf("FindInSession(%q): expected 1 match (not 0/0), got total=%d matches=%+v", tc.query, found.Total, found.Matches)
				}
				if gotMsgID, _ := found.Matches[0].Target["message_id"].(string); gotMsgID != tc.wantMsgID {
					t.Fatalf("FindInSession(%q): message_id=%q, want %q", tc.query, gotMsgID, tc.wantMsgID)
				}

				res, err := svc.Search(ctx, QueryInput{Query: tc.query, Types: []string{"message"}})
				if err != nil {
					t.Fatalf("Search(%q): %v", tc.query, err)
				}
				if len(res.Results) != 1 || res.Results[0].Target["message_id"] != tc.wantMsgID {
					t.Fatalf("Search(%q): unexpected results=%+v", tc.query, res.Results)
				}
			}

			// Verify ReadContext resolves a user.steer message_id cleanly.
			turnOne := 1
			cp, err := svc.ReadContext(ctx, ContextRequest{
				SessionID:  sess.ID,
				MessageID:  "1:user:ev-steer-1",
				TurnNumber: &turnOne,
				Before:     0,
				After:      0,
			})
			if err != nil {
				t.Fatalf("ReadContext(1:user:ev-steer-1): %v", err)
			}
			foundSteerEvent := false
			for _, ev := range cp.Events {
				if ev.Event == "user.steer" {
					foundSteerEvent = true
					break
				}
			}
			if !foundSteerEvent {
				t.Fatalf("ReadContext did not return user.steer event: %+v", cp.Events)
			}
		})
	}
}

func TestPersistedSessionsReindexForSteerWithoutHistoryLoss(t *testing.T) {
	ctx := context.Background()

	seedOldIndexDB := func(t *testing.T) (*sqlite.DB, string, string) {
		t.Helper()
		db := openSearchTestDB(t)
		ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "PersistWS", Path: filepath.Join(t.TempDir(), "persist-ws")})
		if err != nil {
			t.Fatalf("create ws: %v", err)
		}
		histSess, err := db.Sessions().Create(ctx, storage.Session{
			WorkspaceID: strPtr(ws.ID),
			Executor:    "claude",
			Name:        strPtr("Historical Session"),
		})
		if err != nil {
			t.Fatalf("create histSess: %v", err)
		}
		steerSess, err := db.Sessions().Create(ctx, storage.Session{
			WorkspaceID: strPtr(ws.ID),
			Executor:    "claude",
			Name:        strPtr("Steered Session"),
		})
		if err != nil {
			t.Fatalf("create steerSess: %v", err)
		}

		_, err = db.Writer().ExecContext(ctx, `
			INSERT INTO turns (id, session_id, turn_number, status, input_json, created_at) VALUES
				('t-hist-1', ?, 1, 'completed', '[{"type":"text","text":"historical archive lantern"}]', '2026-10-01T10:00:00Z'),
				('t-steer-1', ?, 1, 'completed', '[{"type":"text","text":"original steered question"}]', '2026-10-02T10:00:00Z');

			INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at) VALUES
				('ev-hist-u1', ?, 't-hist-1', 't-hist-1', 'user_message', '{"text":"historical archive lantern"}', 1, '2026-10-01T10:00:01Z'),
				('ev-hist-a1', ?, 't-hist-1', 'hist-a1', 'message', '{"text":"historical assistant reply","itemId":"hist-a1","delta":false}', 2, '2026-10-01T10:00:02Z'),
				('ev-st-u1', ?, 't-steer-1', 't-steer-1', 'user_message', '{"text":"original steered question"}', 1, '2026-10-02T10:00:01Z'),
				('ev-st-1', ?, 't-steer-1', 't-steer-1', 'user.steer', '{"text":"persisted steer nebula"}', 2, '2026-10-02T10:00:02Z');

			-- Simulate a pre-fix persisted index (backfill_complete='1', no search.index_version,
			-- historical docs present, user.steer doc missing).
			INSERT INTO search_documents (document_id, kind, workspace_id, session_id, turn_id, title, body, normalized, text_revision, updated_at) VALUES
				('session:' || ?, 'session', ?, ?, NULL, 'Historical Session', 'claude', 'historical session claude', 'rev-h0', '2026-10-01T10:00:02Z'),
				('msg:t-hist-1:1:user:t-hist-1', 'message', ?, ?, 't-hist-1', 'Historical Session', 'historical archive lantern', 'historical session historical archive lantern', 'rev-h1', '2026-10-01T10:00:01Z'),
				('msg:t-steer-1:1:user:t-steer-1', 'message', ?, ?, 't-steer-1', 'Steered Session', 'original steered question', 'steered session original steered question', 'rev-s1', '2026-10-02T10:00:01Z');

			INSERT INTO config (key, value, updated_at) VALUES ('search.backfill_complete', '1', datetime('now'))
			ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now');
			DELETE FROM config WHERE key = 'search.index_version';
		`, histSess.ID, steerSess.ID,
			histSess.ID, histSess.ID, steerSess.ID, steerSess.ID,
			histSess.ID, ws.ID, histSess.ID,
			ws.ID, histSess.ID,
			ws.ID, steerSess.ID)
		if err != nil {
			t.Fatalf("seed old index db: %v", err)
		}
		return db, histSess.ID, steerSess.ID
	}

	t.Run("startup_EnsureBackfillIfNeeded_reindexes_safely_and_is_idempotent", func(t *testing.T) {
		db, histSessID, steerSessID := seedOldIndexDB(t)
		svc := NewService(db)

		if err := svc.EnsureBackfillIfNeeded(ctx); err != nil {
			t.Fatalf("EnsureBackfillIfNeeded: %v", err)
		}

		// Index version must now be persisted at CurrentSearchIndexVersion.
		ver, ok, err := db.Settings().GetRaw(ctx, indexVersionConfigKey)
		if err != nil || !ok || ver != strconv.Itoa(CurrentSearchIndexVersion) {
			t.Fatalf("index_version=%q ok=%v err=%v, want %d", ver, ok, err, CurrentSearchIndexVersion)
		}

		// Steer message is now indexed and searchable.
		steerFound, err := svc.FindInSession(ctx, steerSessID, "persisted steer nebula", 10, "")
		if err != nil || steerFound.Total != 1 || steerFound.Matches[0].Target["message_id"] != "1:user:ev-st-1" {
			t.Fatalf("steer not found after reindex: found=%+v err=%v", steerFound, err)
		}

		// Historical session entries remain intact.
		histFound, err := svc.FindInSession(ctx, histSessID, "historical archive lantern", 10, "")
		if err != nil || histFound.Total != 1 {
			t.Fatalf("historical entry lost after reindex: found=%+v err=%v", histFound, err)
		}
		histReply, err := svc.FindInSession(ctx, histSessID, "historical assistant reply", 10, "")
		if err != nil || histReply.Total != 1 {
			t.Fatalf("historical assistant reply lost after reindex: found=%+v err=%v", histReply, err)
		}

		// Second EnsureBackfillIfNeeded call must be a no-op (index_revision unchanged).
		revBefore := svc.currentIndexRevision(ctx)
		if err := svc.EnsureBackfillIfNeeded(ctx); err != nil {
			t.Fatalf("second EnsureBackfillIfNeeded: %v", err)
		}
		if revAfter := svc.currentIndexRevision(ctx); revAfter != revBefore {
			t.Fatalf("EnsureBackfillIfNeeded reindexed redundantly: rev %s -> %s", revBefore, revAfter)
		}
	})

	t.Run("query_auto_reindexes_stale_version_without_losing_history", func(t *testing.T) {
		db, histSessID, steerSessID := seedOldIndexDB(t)
		svc := NewService(db)

		// Direct FindInSession without prior EnsureBackfillIfNeeded auto-reindexes stale version.
		steerFound, err := svc.FindInSession(ctx, steerSessID, "persisted steer nebula", 10, "")
		if err != nil || steerFound.Total != 1 || steerFound.Matches[0].Target["message_id"] != "1:user:ev-st-1" {
			t.Fatalf("auto-reindex on FindInSession failed: found=%+v err=%v", steerFound, err)
		}

		histFound, err := svc.FindInSession(ctx, histSessID, "historical archive lantern", 10, "")
		if err != nil || histFound.Total != 1 {
			t.Fatalf("historical entry missing after auto-reindex: found=%+v err=%v", histFound, err)
		}
	})
}
