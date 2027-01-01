package pamemory_test

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pamemory"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func openPaginationStore(t *testing.T, clock func() time.Time) *pamemory.Store {
	t.Helper()
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path: filepath.Join(t.TempDir(), "claims-pagination.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return pamemory.NewStore(db, pamemory.WithClock(clock))
}

func TestSearchClaimsListPaginationOver100WithTimestampTies(t *testing.T) {
	ctx := context.Background()
	baseTime := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	currTime := baseTime
	store := openPaginationStore(t, func() time.Time { return currTime })

	// Create 135 active claims where groups of 15 share identical effective_at and created_at
	// timestamps to exercise the deterministic id DESC tiebreaker across page boundaries.
	const totalClaims = 135
	expectedIDs := make(map[string]struct{}, totalClaims)
	for i := 0; i < totalClaims; i++ {
		if i > 0 && i%15 == 0 {
			currTime = currTime.Add(time.Minute)
		}
		scope := "global"
		kind := pamemory.KindFact
		if i%3 == 0 {
			scope = "project:alpha"
			kind = pamemory.KindDecision
		}
		rec, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
			BotID:   "bot-pag",
			Subject: fmt.Sprintf("topic.%03d", i),
			Scope:   scope,
			Kind:    kind,
			Content: fmt.Sprintf("Deterministic pagination claim number %03d", i),
		})
		if err != nil {
			t.Fatalf("record claim %d: %v", i, err)
		}
		expectedIDs[rec.Claim.ID] = struct{}{}
	}

	// Traverse all 135 claims with limit=50 -> 3 pages (50, 50, 35).
	seen := make(map[string]struct{}, totalClaims)
	var ordered []pamemory.Claim
	cursor := ""
	pages := 0
	for {
		pages++
		res, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
			BotID:  "bot-pag",
			Limit:  50,
			Cursor: cursor,
		})
		if err != nil {
			t.Fatalf("page %d: %v", pages, err)
		}
		if res.Total != totalClaims {
			t.Fatalf("page %d: expected true total=%d, got %d", pages, totalClaims, res.Total)
		}
		for _, c := range res.Claims {
			if _, dup := seen[c.ID]; dup {
				t.Fatalf("page %d: duplicate claim ID %s", pages, c.ID)
			}
			seen[c.ID] = struct{}{}
			ordered = append(ordered, c)
		}
		if res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
		if pages > 10 {
			t.Fatalf("pagination did not terminate after %d pages", pages)
		}
	}

	if pages != 3 {
		t.Fatalf("expected 3 pages for 135 claims at limit=50, got %d", pages)
	}
	if len(ordered) != totalClaims {
		t.Fatalf("expected %d unique claims, got %d", totalClaims, len(ordered))
	}
	for id := range expectedIDs {
		if _, ok := seen[id]; !ok {
			t.Fatalf("missing claim ID %s across paginated traversal", id)
		}
	}

	// Verify strict deterministic ordering: effective_at DESC, created_at DESC, id DESC.
	for i := 1; i < len(ordered); i++ {
		prev, cur := ordered[i-1], ordered[i]
		if prev.EffectiveAt < cur.EffectiveAt {
			t.Fatalf("out of order effective_at at %d: %s < %s", i, prev.EffectiveAt, cur.EffectiveAt)
		}
		if prev.EffectiveAt == cur.EffectiveAt && prev.CreatedAt < cur.CreatedAt {
			t.Fatalf("out of order created_at at %d: %s < %s", i, prev.CreatedAt, cur.CreatedAt)
		}
		if prev.EffectiveAt == cur.EffectiveAt && prev.CreatedAt == cur.CreatedAt && prev.ID <= cur.ID {
			t.Fatalf("out of order id tiebreaker at %d: %s <= %s", i, prev.ID, cur.ID)
		}
	}

	// Exact multiple of limit: 45 matching claims for scope=project:alpha, kind=decision with limit=15 -> 3 pages, final page omits next_cursor.
	const expectedFiltered = 45
	filteredSeen := make(map[string]struct{}, expectedFiltered)
	cursor = ""
	filteredPages := 0
	for {
		filteredPages++
		res, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
			BotID:  "bot-pag",
			Scope:  "project:alpha",
			Kind:   pamemory.KindDecision,
			Limit:  15,
			Cursor: cursor,
		})
		if err != nil {
			t.Fatalf("filtered page %d: %v", filteredPages, err)
		}
		if res.Total != expectedFiltered {
			t.Fatalf("filtered page %d: expected total=%d, got %d", filteredPages, expectedFiltered, res.Total)
		}
		for _, c := range res.Claims {
			if _, dup := filteredSeen[c.ID]; dup {
				t.Fatalf("filtered duplicate %s", c.ID)
			}
			filteredSeen[c.ID] = struct{}{}
		}
		if res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}
	if filteredPages != 3 || len(filteredSeen) != expectedFiltered {
		t.Fatalf("expected 3 exact pages and %d claims, got pages=%d count=%d", expectedFiltered, filteredPages, len(filteredSeen))
	}
}

func TestSearchClaimsFTSAndHistoryCursorPagination(t *testing.T) {
	ctx := context.Background()
	fixedTime := time.Date(2026, 12, 30, 15, 0, 0, 0, time.UTC)
	store := openPaginationStore(t, func() time.Time { return fixedTime })

	// Create 12 active claims matching "aurora" (all with identical timestamp and identical BM25 score)
	// plus 5 superseded claims and 3 forgotten claims matching "aurora".
	expectedActive := make(map[string]struct{})
	expectedAll := make(map[string]struct{})

	for i := 0; i < 12; i++ {
		rec, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
			BotID:   "bot-fts",
			Subject: "aurora.signal",
			Scope:   "global",
			Kind:    pamemory.KindFact,
			Content: "Aurora telemetry reading steady",
		})
		if err != nil {
			t.Fatalf("record active %d: %v", i, err)
		}
		expectedActive[rec.Claim.ID] = struct{}{}
		expectedAll[rec.Claim.ID] = struct{}{}
	}

	// Create 5 superseded claims by superseding each with a non-matching claim.
	for i := 0; i < 5; i++ {
		oldRec, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
			BotID:   "bot-fts",
			Subject: fmt.Sprintf("aurora.old.%d", i),
			Scope:   "global",
			Kind:    pamemory.KindFact,
			Content: "Aurora historical superseded note",
		})
		if err != nil {
			t.Fatalf("record old %d: %v", i, err)
		}
		if _, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
			BotID:             "bot-fts",
			Subject:           fmt.Sprintf("horizon.new.%d", i),
			Scope:             "global",
			Kind:              pamemory.KindCorrection,
			Content:           "Replaced with unrelated horizon note",
			SupersedesClaimID: oldRec.Claim.ID,
		}); err != nil {
			t.Fatalf("supersede %d: %v", i, err)
		}
		expectedAll[oldRec.Claim.ID] = struct{}{}
	}

	// Create 3 forgotten claims (their original text is permanently scrubbed upon forget).
	expectedForgotten := make(map[string]struct{})
	for i := 0; i < 3; i++ {
		fgRec, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
			BotID:   "bot-fts",
			Subject: fmt.Sprintf("aurora.fg.%d", i),
			Scope:   "global",
			Kind:    pamemory.KindFact,
			Content: "Aurora forgotten note",
		})
		if err != nil {
			t.Fatalf("record forgotten %d: %v", i, err)
		}
		if _, err := store.ForgetClaimChain(ctx, pamemory.ForgetClaimInput{
			BotID:   "bot-fts",
			ClaimID: fgRec.Claim.ID,
		}); err != nil {
			t.Fatalf("forget %d: %v", i, err)
		}
		expectedForgotten[fgRec.Claim.ID] = struct{}{}
	}

	// 1. Active-only FTS5 search pagination with limit=5 (12 total -> 5, 5, 2).
	activeSeen := make(map[string]struct{})
	cursor := ""
	for {
		res, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
			BotID:  "bot-fts",
			Query:  "aurora",
			Limit:  5,
			Cursor: cursor,
		})
		if err != nil {
			t.Fatalf("active search page: %v", err)
		}
		if res.Total != 12 {
			t.Fatalf("expected active total=12, got %d", res.Total)
		}
		for _, c := range res.Claims {
			if c.Status != pamemory.StatusActive {
				t.Fatalf("unexpected non-active claim %s (%s)", c.ID, c.Status)
			}
			if _, dup := activeSeen[c.ID]; dup {
				t.Fatalf("duplicate active claim %s", c.ID)
			}
			activeSeen[c.ID] = struct{}{}
		}
		if res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}
	if len(activeSeen) != len(expectedActive) {
		t.Fatalf("expected %d active claims, got %d", len(expectedActive), len(activeSeen))
	}

	// 2. IncludeHistory=true keyword search pagination with limit=6 (12 active + 5 superseded = 17 total;
	//    forgotten claims are scrubbed and must NEVER match their erased "aurora" wording).
	//    Notice limit=6 hits the exact boundary between active (12) and historical (5) at the end of page 2!
	rankOf := func(s pamemory.ClaimStatus) int {
		switch s {
		case pamemory.StatusActive:
			return 0
		case pamemory.StatusSuperseded:
			return 1
		default:
			return 2
		}
	}
	for _, limit := range []int{6, 5} {
		allSeen := make(map[string]struct{})
		var statuses []pamemory.ClaimStatus
		cursor = ""
		for {
			res, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
				BotID:          "bot-fts",
				Query:          "aurora",
				IncludeHistory: true,
				Limit:          limit,
				Cursor:         cursor,
			})
			if err != nil {
				t.Fatalf("history search (limit=%d): %v", limit, err)
			}
			if res.Total != 17 {
				t.Fatalf("history search (limit=%d): expected total=17 (excluding scrubbed forgotten), got %d", limit, res.Total)
			}
			for _, c := range res.Claims {
				if c.Status == pamemory.StatusForgotten {
					t.Fatalf("history search (limit=%d): scrubbed forgotten claim %s matched erased query", limit, c.ID)
				}
				if _, dup := allSeen[c.ID]; dup {
					t.Fatalf("history search (limit=%d): duplicate claim %s", limit, c.ID)
				}
				allSeen[c.ID] = struct{}{}
				statuses = append(statuses, c.Status)
			}
			if res.NextCursor == "" {
				break
			}
			cursor = res.NextCursor
		}
		if len(allSeen) != len(expectedAll) {
			t.Fatalf("history search (limit=%d): expected %d claims, got %d", limit, len(expectedAll), len(allSeen))
		}
		if !sort.SliceIsSorted(statuses, func(i, j int) bool { return rankOf(statuses[i]) < rankOf(statuses[j]) }) {
			t.Fatalf("history search (limit=%d): statuses not ordered active->superseded: %v", limit, statuses)
		}
	}

	// 3. List-mode IncludeHistory=true pagination includes all 25 claims (17 active + 5 superseded + 3 scrubbed forgotten)
	//    ordered active -> superseded -> forgotten with deterministic keyset cursors.
	listSeen := make(map[string]struct{})
	var listStatuses []pamemory.ClaimStatus
	forgottenFound := 0
	cursor = ""
	for {
		res, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
			BotID:          "bot-fts",
			IncludeHistory: true,
			Limit:          7,
			Cursor:         cursor,
		})
		if err != nil {
			t.Fatalf("history list page: %v", err)
		}
		if res.Total != 25 {
			t.Fatalf("history list: expected total=25, got %d", res.Total)
		}
		for _, c := range res.Claims {
			if _, dup := listSeen[c.ID]; dup {
				t.Fatalf("history list duplicate %s", c.ID)
			}
			listSeen[c.ID] = struct{}{}
			listStatuses = append(listStatuses, c.Status)
			if c.Status == pamemory.StatusForgotten {
				forgottenFound++
				if _, ok := expectedForgotten[c.ID]; !ok || c.Content != pamemory.ForgottenContentPlaceholder || c.Subject != pamemory.ForgottenSubjectPlaceholder || c.ForgottenAt == "" {
					t.Fatalf("unexpected scrubbed forgotten tombstone: %+v", c)
				}
			}
		}
		if res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}
	if len(listSeen) != 25 || forgottenFound != 3 {
		t.Fatalf("history list expected 25 total and 3 forgotten, got total=%d forgotten=%d", len(listSeen), forgottenFound)
	}
	if !sort.SliceIsSorted(listStatuses, func(i, j int) bool { return rankOf(listStatuses[i]) < rankOf(listStatuses[j]) }) {
		t.Fatalf("history list statuses not ordered active->superseded->forgotten: %v", listStatuses)
	}
}

func TestSearchClaimsRejectsInvalidAndMismatchedCursors(t *testing.T) {
	ctx := context.Background()
	store := openPaginationStore(t, func() time.Time { return time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC) })

	for i := 0; i < 5; i++ {
		if _, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
			BotID:   "bot-cur",
			Subject: fmt.Sprintf("sub.%d", i),
			Scope:   "global",
			Kind:    pamemory.KindFact,
			Content: fmt.Sprintf("Cursor validation claim %d", i),
		}); err != nil {
			t.Fatalf("record %d: %v", i, err)
		}
	}

	listPage, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{BotID: "bot-cur", Limit: 2})
	if err != nil || listPage.NextCursor == "" {
		t.Fatalf("list page 1: err=%v next=%q", err, listPage.NextCursor)
	}
	searchPage, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{BotID: "bot-cur", Query: "validation", Limit: 2})
	if err != nil || searchPage.NextCursor == "" {
		t.Fatalf("search page 1: err=%v next=%q", err, searchPage.NextCursor)
	}

	badPayload := base64.RawURLEncoding.EncodeToString([]byte(`{"v":1,"m":"list","f":"deadbeef","e":"2026-01-01T00:00:00Z","c":"2026-01-01T00:00:00Z","i":"clm_1","extra":true}`))
	cases := []struct {
		name string
		in   pamemory.SearchClaimsInput
	}{
		{"garbage", pamemory.SearchClaimsInput{BotID: "bot-cur", Cursor: "not-valid-base64!!!"}},
		{"whitespace_only", pamemory.SearchClaimsInput{BotID: "bot-cur", Cursor: "   "}},
		{"unknown_field", pamemory.SearchClaimsInput{BotID: "bot-cur", Cursor: badPayload}},
		{"list_cursor_in_search_mode", pamemory.SearchClaimsInput{BotID: "bot-cur", Query: "validation", Cursor: listPage.NextCursor}},
		{"search_cursor_in_list_mode", pamemory.SearchClaimsInput{BotID: "bot-cur", Cursor: searchPage.NextCursor}},
		{"filter_mismatch_scope", pamemory.SearchClaimsInput{BotID: "bot-cur", Scope: "project:other", Cursor: listPage.NextCursor}},
		{"filter_mismatch_history", pamemory.SearchClaimsInput{BotID: "bot-cur", IncludeHistory: true, Cursor: listPage.NextCursor}},
		{"invalid_cursor_with_punctuation_query", pamemory.SearchClaimsInput{BotID: "bot-cur", Query: "!!!", Cursor: "bad-cursor"}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := store.SearchClaims(ctx, tc.in); !errors.Is(err, pamemory.ErrInvalidArgument) {
				t.Fatalf("expected ErrInvalidArgument for %s, got %v", tc.name, err)
			}
		})
	}
}
