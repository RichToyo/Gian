package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pamemory"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func setupClaimsHTTPServer(t *testing.T, authRequired bool) (*httpapi.Server, *sqlite.DB) {
	t.Helper()
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path: filepath.Join(t.TempDir(), "http-claims.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	// Seed two active PA bots and one soft-deleted bot.
	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO pa_bots (id, name, instructions, created_at, updated_at) VALUES
			('bot-one', 'Bot One', '', datetime('now'), datetime('now')),
			('bot-two', 'Bot Two', '', datetime('now'), datetime('now')),
			('bot-del', 'Deleted Bot', '', datetime('now'), datetime('now'));
		UPDATE pa_bots SET deleted_at = datetime('now') WHERE id = 'bot-del';
	`)
	if err != nil {
		t.Fatalf("seed bots: %v", err)
	}

	cfg := config.Config{
		Host:         "127.0.0.1",
		Port:         8990,
		AuthRequired: authRequired,
		DesktopToken: "desk-secret-token",
	}
	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config: cfg,
		Store:  db,
		ValidateToken: func(token string) (string, bool) {
			return "owner", token == "valid-session-token"
		},
	})
	t.Cleanup(func() { _ = srv.Close() })
	return srv, db
}

func doClaimsReq(srv http.Handler, method, path, body string, authed bool) *httptest.ResponseRecorder {
	var reader *bytes.Reader
	if body != "" {
		reader = bytes.NewReader([]byte(body))
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Host = "127.0.0.1:8990"
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if authed {
		req.Header.Set("X-Gian-Desktop-Token", "desk-secret-token")
		req.Header.Set("Authorization", "Bearer valid-session-token")
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

func TestMemoryClaimsRESTAuthValidationAndLifecycle(t *testing.T) {
	srv, db := setupClaimsHTTPServer(t, true)

	// 1. Unauthenticated requests are rejected by Desktop/Web auth middleware.
	unauth := doClaimsReq(srv, http.MethodGet, "/api/pa/bots/bot-one/claims", "", false)
	if unauth.Code != http.StatusUnauthorized && unauth.Code != http.StatusForbidden {
		t.Fatalf("expected 401/403 without auth, got %d body=%s", unauth.Code, unauth.Body.String())
	}

	// 2. Non-existent or deleted bot returns 404.
	for _, botID := range []string{"missing-bot", "bot-del"} {
		rec := doClaimsReq(srv, http.MethodGet, "/api/pa/bots/"+botID+"/claims", "", true)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("bot %q expected 404, got %d body=%s", botID, rec.Code, rec.Body.String())
		}
	}

	// 3. Invalid inputs return 400.
	badCases := []struct {
		method, path, body string
	}{
		{http.MethodPost, "/api/pa/bots/bot-one/claims", `{"subject":"a","kind":"bogus","content":"hello"}`},
		{http.MethodPost, "/api/pa/bots/bot-one/claims", `{"subject":"a","kind":"fact","content":"hello","confidence":1.5}`},
		{http.MethodPost, "/api/pa/bots/bot-one/claims", `{"subject":"","kind":"fact","content":"hello"}`},
		{http.MethodGet, "/api/pa/bots/bot-one/claims?limit=999", ""},
		{http.MethodGet, "/api/pa/bots/bot-one/claims?include_history=notabool", ""},
		{http.MethodGet, "/api/pa/bots/bot-one/claims?kind=unknown", ""},
	}
	for i, tc := range badCases {
		rec := doClaimsReq(srv, tc.method, tc.path, tc.body, true)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("bad case %d (%s %s): expected 400, got %d body=%s", i, tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 4. Record claim A -> 201 Created.
	recA := doClaimsReq(srv, http.MethodPost, "/api/pa/bots/bot-one/claims", `{
		"subject": "schedule.timezone",
		"scope": "global",
		"kind": "preference",
		"content": "Owner prefers America/New_York timezone.",
		"source_path": "MEMORY.md",
		"source_msg_id": "im-1",
		"confidence": 0.95
	}`, true)
	if recA.Code != http.StatusCreated {
		t.Fatalf("POST claim A: code=%d body=%s", recA.Code, recA.Body.String())
	}
	var outA pamemory.RecordClaimResult
	if err := json.Unmarshal(recA.Body.Bytes(), &outA); err != nil {
		t.Fatalf("decode A: %v", err)
	}

	// 5. Supersede A with B -> 201 Created.
	recB := doClaimsReq(srv, http.MethodPost, "/api/pa/bots/bot-one/claims", `{
		"subject": "schedule.timezone",
		"scope": "global",
		"kind": "correction",
		"content": "Owner moved to Asia/Tokyo timezone.",
		"supersedes_claim_id": "`+outA.Claim.ID+`",
		"source_path": "notes/profile.md",
		"source_msg_id": "im-2"
	}`, true)
	if recB.Code != http.StatusCreated {
		t.Fatalf("POST claim B: code=%d body=%s", recB.Code, recB.Body.String())
	}
	var outB pamemory.RecordClaimResult
	if err := json.Unmarshal(recB.Body.Bytes(), &outB); err != nil {
		t.Fatalf("decode B: %v", err)
	}
	if outB.SupersededClaimID != outA.Claim.ID {
		t.Fatalf("expected superseded_claim_id=%q, got %+v", outA.Claim.ID, outB)
	}

	// Superseding already-superseded A returns 409 conflict.
	recConflict := doClaimsReq(srv, http.MethodPost, "/api/pa/bots/bot-one/claims", `{
		"subject": "schedule.timezone",
		"scope": "global",
		"kind": "correction",
		"content": "Conflicting branch.",
		"supersedes_claim_id": "`+outA.Claim.ID+`"
	}`, true)
	if recConflict.Code != http.StatusConflict {
		t.Fatalf("expected 409 on re-supersede, got %d body=%s", recConflict.Code, recConflict.Body.String())
	}

	// 6. Active search returns B only; old value returns 0; include_history=true returns both.
	recSearch := doClaimsReq(srv, http.MethodGet, "/api/pa/bots/bot-one/claims?q=timezone&scope=global", "", true)
	if recSearch.Code != http.StatusOK {
		t.Fatalf("GET search: code=%d body=%s", recSearch.Code, recSearch.Body.String())
	}
	var searchOut pamemory.SearchClaimsResult
	if err := json.Unmarshal(recSearch.Body.Bytes(), &searchOut); err != nil {
		t.Fatalf("decode search: %v", err)
	}
	if len(searchOut.Claims) != 1 || searchOut.Claims[0].ID != outB.Claim.ID {
		t.Fatalf("expected only active claim B, got %+v", searchOut.Claims)
	}

	recHist := doClaimsReq(srv, http.MethodGet, "/api/pa/bots/bot-one/claims?q=timezone&include_history=true", "", true)
	var histOut pamemory.SearchClaimsResult
	if err := json.Unmarshal(recHist.Body.Bytes(), &histOut); err != nil || len(histOut.Claims) != 2 {
		t.Fatalf("expected 2 claims with include_history=true, got %+v err=%v", histOut.Claims, err)
	}

	// 7. Cross-bot isolation on REST: bot-two cannot see or forget bot-one's claims.
	recCrossGet := doClaimsReq(srv, http.MethodGet, "/api/pa/bots/bot-two/claims?q=Tokyo", "", true)
	var crossOut pamemory.SearchClaimsResult
	_ = json.Unmarshal(recCrossGet.Body.Bytes(), &crossOut)
	if recCrossGet.Code != http.StatusOK || len(crossOut.Claims) != 0 {
		t.Fatalf("cross-bot REST search leak: code=%d out=%+v", recCrossGet.Code, crossOut)
	}
	recCrossForget := doClaimsReq(srv, http.MethodPost, "/api/pa/bots/bot-two/claims/"+outB.Claim.ID+"/forget", "{}", true)
	if recCrossForget.Code != http.StatusNotFound {
		t.Fatalf("expected 404 on cross-bot REST forget, got %d body=%s", recCrossForget.Code, recCrossForget.Body.String())
	}

	// 8. Full-chain forget on bot-one forgets both A and B and removes them from active recall.
	recForget := doClaimsReq(srv, http.MethodPost, "/api/pa/bots/bot-one/claims/"+outB.Claim.ID+"/forget", "{}", true)
	if recForget.Code != http.StatusOK {
		t.Fatalf("POST forget: code=%d body=%s", recForget.Code, recForget.Body.String())
	}
	var forgetOut pamemory.ForgetClaimResult
	if err := json.Unmarshal(recForget.Body.Bytes(), &forgetOut); err != nil {
		t.Fatalf("decode forget: %v", err)
	}
	if forgetOut.ForgottenCount != 2 || len(forgetOut.AffectedRefs.SourcePaths) != 2 {
		t.Fatalf("unexpected forget output: %+v", forgetOut)
	}

	recPostSearch := doClaimsReq(srv, http.MethodGet, "/api/pa/bots/bot-one/claims?q=timezone", "", true)
	var postOut pamemory.SearchClaimsResult
	_ = json.Unmarshal(recPostSearch.Body.Bytes(), &postOut)
	if len(postOut.Claims) != 0 {
		t.Fatalf("expected 0 active claims after forget, got %+v", postOut.Claims)
	}

	// 9. History REST responses and raw SQLite rows must contain ZERO original wording after forget.
	for _, queryPath := range []string{
		"/api/pa/bots/bot-one/claims?include_history=true",
		"/api/pa/bots/bot-one/claims?status=forgotten",
	} {
		recPostHist := doClaimsReq(srv, http.MethodGet, queryPath, "", true)
		if recPostHist.Code != http.StatusOK {
			t.Fatalf("GET %s: code=%d body=%s", queryPath, recPostHist.Code, recPostHist.Body.String())
		}
		rawBody := recPostHist.Body.String()
		for _, leaked := range []string{"New_York", "Tokyo", "timezone", "schedule.timezone", "MEMORY.md", "notes/profile.md", "im-1", "im-2"} {
			if strings.Contains(rawBody, leaked) {
				t.Fatalf("GET %s leaked forgotten text %q: %s", queryPath, leaked, rawBody)
			}
		}
		var hOut pamemory.SearchClaimsResult
		if err := json.Unmarshal(recPostHist.Body.Bytes(), &hOut); err != nil || len(hOut.Claims) != 2 {
			t.Fatalf("GET %s expected 2 forgotten tombstones, got %+v err=%v", queryPath, hOut, err)
		}
		for _, c := range hOut.Claims {
			if c.Status != pamemory.StatusForgotten || c.ForgottenAt == "" || c.UpdatedAt == "" ||
				c.Content != pamemory.ForgottenContentPlaceholder || c.Subject != pamemory.ForgottenSubjectPlaceholder ||
				c.Scope != pamemory.DefaultScope {
				t.Fatalf("GET %s unexpected forgotten claim shape: %+v", queryPath, c)
			}
		}
	}
	var scrubbedMatches int
	if err := db.Reader().QueryRowContext(context.Background(), `
		SELECT COUNT(1) FROM pa_memory_claims
		WHERE bot_id = 'bot-one' AND (content LIKE '%Tokyo%' OR content LIKE '%New_York%' OR subject LIKE '%timezone%')
	`).Scan(&scrubbedMatches); err != nil || scrubbedMatches != 0 {
		t.Fatalf("SQLite retained forgotten plaintext: count=%d err=%v", scrubbedMatches, err)
	}
}

func TestMemoryClaimsRESTTrueTotalAndCursorPagination(t *testing.T) {
	srv, db := setupClaimsHTTPServer(t, true)
	ctx := context.Background()

	// Seed 135 claims with groups sharing identical timestamps to test >100 traversal and tiebreaking.
	baseTime := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	currTime := baseTime
	store := pamemory.NewStore(db, pamemory.WithClock(func() time.Time { return currTime }))

	const totalClaims = 135
	expectedIDs := make(map[string]struct{}, totalClaims)
	for i := 0; i < totalClaims; i++ {
		if i > 0 && i%15 == 0 {
			currTime = currTime.Add(time.Minute)
		}
		scope := "global"
		kind := pamemory.KindFact
		content := fmt.Sprintf("REST pagination baseline claim %03d", i)
		if i%5 == 0 {
			scope = "project:apollo"
			kind = pamemory.KindRule
			content = fmt.Sprintf("Apollo launch rule claim %03d", i)
		}
		rec, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
			BotID:   "bot-one",
			Subject: fmt.Sprintf("rest.item.%03d", i),
			Scope:   scope,
			Kind:    kind,
			Content: content,
		})
		if err != nil {
			t.Fatalf("seed claim %d: %v", i, err)
		}
		expectedIDs[rec.Claim.ID] = struct{}{}
	}

	// 1. Backward compatibility when cursor is omitted: default limit=20 returns true total=135 and non-empty next_cursor.
	recDefault := doClaimsReq(srv, http.MethodGet, "/api/pa/bots/bot-one/claims", "", true)
	if recDefault.Code != http.StatusOK {
		t.Fatalf("default GET: code=%d body=%s", recDefault.Code, recDefault.Body.String())
	}
	var defaultOut pamemory.SearchClaimsResult
	if err := json.Unmarshal(recDefault.Body.Bytes(), &defaultOut); err != nil {
		t.Fatalf("decode default: %v", err)
	}
	if len(defaultOut.Claims) != pamemory.DefaultLimit || defaultOut.Total != totalClaims || defaultOut.NextCursor == "" {
		t.Fatalf("unexpected default page: len=%d total=%d next_cursor=%q", len(defaultOut.Claims), defaultOut.Total, defaultOut.NextCursor)
	}

	// 2. Full traversal over 135 claims with limit=50 -> 3 pages, 0 duplicates, 0 gaps, true total=135 on every page, final page omits next_cursor.
	seen := make(map[string]struct{}, totalClaims)
	cursor := ""
	pages := 0
	for {
		pages++
		path := "/api/pa/bots/bot-one/claims?limit=50"
		if cursor != "" {
			path += "&cursor=" + url.QueryEscape(cursor)
		}
		rec := doClaimsReq(srv, http.MethodGet, path, "", true)
		if rec.Code != http.StatusOK {
			t.Fatalf("page %d: code=%d body=%s", pages, rec.Code, rec.Body.String())
		}
		var rawMap map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &rawMap); err != nil {
			t.Fatalf("decode raw page %d: %v", pages, err)
		}
		var out pamemory.SearchClaimsResult
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode page %d: %v", pages, err)
		}
		if out.Total != totalClaims {
			t.Fatalf("page %d: expected total=%d, got %d", pages, totalClaims, out.Total)
		}
		for _, c := range out.Claims {
			if _, dup := seen[c.ID]; dup {
				t.Fatalf("page %d: duplicate claim %s", pages, c.ID)
			}
			seen[c.ID] = struct{}{}
		}
		if out.NextCursor == "" {
			if _, exists := rawMap["next_cursor"]; exists {
				t.Fatalf("final page must omit next_cursor from JSON, got body=%s", rec.Body.String())
			}
			break
		}
		cursor = out.NextCursor
	}
	if pages != 3 || len(seen) != totalClaims {
		t.Fatalf("expected 3 pages and %d claims, got pages=%d count=%d", totalClaims, pages, len(seen))
	}
	for id := range expectedIDs {
		if _, ok := seen[id]; !ok {
			t.Fatalf("missing claim ID %s across REST pages", id)
		}
	}

	// 3. Filtered + query pagination: 27 matching "Apollo" claims (i%5==0 for 0..134), limit=10 -> 3 pages (10, 10, 7).
	const expectedApollo = 27
	apolloSeen := make(map[string]struct{}, expectedApollo)
	cursor = ""
	var firstSearchCursor string
	for {
		path := "/api/pa/bots/bot-one/claims?q=Apollo&scope=project:apollo&kind=rule&limit=10"
		if cursor != "" {
			path += "&cursor=" + url.QueryEscape(cursor)
		}
		rec := doClaimsReq(srv, http.MethodGet, path, "", true)
		if rec.Code != http.StatusOK {
			t.Fatalf("filtered search: code=%d body=%s", rec.Code, rec.Body.String())
		}
		var out pamemory.SearchClaimsResult
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode filtered search: %v", err)
		}
		if out.Total != expectedApollo {
			t.Fatalf("expected filtered total=%d, got %d", expectedApollo, out.Total)
		}
		if firstSearchCursor == "" && out.NextCursor != "" {
			firstSearchCursor = out.NextCursor
		}
		for _, c := range out.Claims {
			if _, dup := apolloSeen[c.ID]; dup {
				t.Fatalf("duplicate filtered search claim %s", c.ID)
			}
			apolloSeen[c.ID] = struct{}{}
		}
		if out.NextCursor == "" {
			break
		}
		cursor = out.NextCursor
	}
	if len(apolloSeen) != expectedApollo {
		t.Fatalf("expected %d filtered search claims, got %d", expectedApollo, len(apolloSeen))
	}

	// 4. Malformed, tampered, wrong-mode, and filter-mismatched cursors return HTTP 400 invalid_argument.
	badCursorURLs := []string{
		"/api/pa/bots/bot-one/claims?cursor=not-a-valid-cursor!!!",
		"/api/pa/bots/bot-one/claims?cursor=" + url.QueryEscape(defaultOut.NextCursor+"tampered"),
		"/api/pa/bots/bot-one/claims?q=Apollo&cursor=" + url.QueryEscape(defaultOut.NextCursor),
		"/api/pa/bots/bot-one/claims?cursor=" + url.QueryEscape(firstSearchCursor),
		"/api/pa/bots/bot-one/claims?scope=project:apollo&cursor=" + url.QueryEscape(defaultOut.NextCursor),
	}
	for _, u := range badCursorURLs {
		rec := doClaimsReq(srv, http.MethodGet, u, "", true)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("GET %s: expected 400, got %d body=%s", u, rec.Code, rec.Body.String())
		}
		var errBody map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil || errBody["code"] != "invalid_argument" {
			t.Fatalf("GET %s: expected code=invalid_argument, got %s", u, rec.Body.String())
		}
	}
}
