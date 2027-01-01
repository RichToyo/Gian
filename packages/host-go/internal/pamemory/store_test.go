package pamemory_test

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pamemory"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func openTestDB(t *testing.T) *sqlite.DB {
	t.Helper()
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path: filepath.Join(t.TempDir(), "claims.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func f64Ptr(v float64) *float64 { return &v }

func TestRecordClaimSupersedesAndZeroZombieSearch(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)

	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	store := pamemory.NewStore(db, pamemory.WithClock(func() time.Time {
		now = now.Add(time.Second)
		return now
	}))

	// 1. Record initial claim A.
	recA, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
		BotID:      "bot-alpha",
		Subject:    "deploy.region",
		Scope:      "project:gian",
		Kind:       pamemory.KindDecision,
		Content:    "Primary staging region is us-east-legacy-alpha.",
		SourcePath: "notes/deploy.md",
		Confidence: f64Ptr(0.9),
	})
	if err != nil {
		t.Fatalf("record A: %v", err)
	}
	if recA.Claim.Status != pamemory.StatusActive || recA.Claim.Confidence != 0.9 {
		t.Fatalf("unexpected claim A: %+v", recA.Claim)
	}

	// 2. Atomically supersede A with B.
	recB, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
		BotID:             "bot-alpha",
		Subject:           "deploy.region",
		Scope:             "project:gian",
		Kind:              pamemory.KindCorrection,
		Content:           "Primary staging region moved to eu-west-modern-beta.",
		SupersedesClaimID: recA.Claim.ID,
		SourcePath:        "MEMORY.md",
	})
	if err != nil {
		t.Fatalf("record B superseding A: %v", err)
	}
	if recB.SupersededClaimID != recA.Claim.ID || recB.Claim.SupersedesClaimID != recA.Claim.ID {
		t.Fatalf("unexpected supersede linkage: %+v", recB)
	}

	// Verify A is now superseded in storage.
	gotA, err := store.GetClaim(ctx, "bot-alpha", recA.Claim.ID)
	if err != nil || gotA.Status != pamemory.StatusSuperseded {
		t.Fatalf("expected claim A status=superseded, got %+v err=%v", gotA, err)
	}

	// 3. Zero-zombie check: searching for old token MUST return 0 active claims.
	oldRes, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
		BotID: "bot-alpha",
		Query: "us-east-legacy-alpha",
	})
	if err != nil {
		t.Fatalf("search old active: %v", err)
	}
	if len(oldRes.Claims) != 0 {
		t.Fatalf("zombie superseded claim returned in active search: %+v", oldRes.Claims)
	}

	// Verify FTS5 table itself has ZERO entries for superseded claim A.
	var ftsCount int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_memory_claims_fts WHERE claim_id = ?`, recA.Claim.ID).Scan(&ftsCount); err != nil {
		t.Fatalf("count fts for A: %v", err)
	}
	if ftsCount != 0 {
		t.Fatalf("expected 0 FTS5 rows for superseded claim A, got %d", ftsCount)
	}

	// 4. Searching for new token returns B only.
	newRes, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
		BotID: "bot-alpha",
		Query: "eu-west-modern-beta",
	})
	if err != nil || len(newRes.Claims) != 1 || newRes.Claims[0].ID != recB.Claim.ID {
		t.Fatalf("expected only claim B in active search, got %+v err=%v", newRes.Claims, err)
	}

	// 5. include_history=true surfaces superseded A for audit inspection without leaking into default search.
	histRes, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
		BotID:          "bot-alpha",
		Query:          "us-east-legacy-alpha",
		IncludeHistory: true,
	})
	if err != nil || len(histRes.Claims) != 1 || histRes.Claims[0].ID != recA.Claim.ID || histRes.Claims[0].Status != pamemory.StatusSuperseded {
		t.Fatalf("expected superseded A in history search, got %+v err=%v", histRes.Claims, err)
	}

	// 6. Attempting to supersede an already-superseded claim fails closed with ErrConflict.
	if _, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
		BotID:             "bot-alpha",
		Subject:           "deploy.region",
		Scope:             "project:gian",
		Kind:              pamemory.KindCorrection,
		Content:           "Branch attempt on superseded A.",
		SupersedesClaimID: recA.Claim.ID,
	}); !errors.Is(err, pamemory.ErrConflict) {
		t.Fatalf("expected ErrConflict superseding already-superseded claim, got %v", err)
	}
}

func TestFullChainActiveForgettingMultiGenerationAndRedactedAudit(t *testing.T) {
	for _, startTarget := range []string{"A", "B", "C", "subject_scope"} {
		t.Run("forget_from_"+startTarget, func(t *testing.T) {
			ctx := context.Background()
			db := openTestDB(t)

			var logBuf bytes.Buffer
			logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
			now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
			store := pamemory.NewStore(db,
				pamemory.WithClock(func() time.Time {
					now = now.Add(time.Second)
					return now
				}),
				pamemory.WithLogger(logger),
			)

			const secretA = "top-secret-password-alpha-111"
			const secretB = "top-secret-password-beta-222"
			const secretC = "top-secret-password-gamma-333"

			// Build 3-generation lineage: A -> B -> C.
			recA, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
				BotID:           "bot-alpha",
				Subject:         "owner.secret",
				Scope:           "global",
				Kind:            pamemory.KindFact,
				Content:         "Value one: " + secretA,
				SourcePath:      "notes/vault.md",
				SourceMsgID:     "msg-a",
				SourceSessionID: "sess-1",
			})
			if err != nil {
				t.Fatalf("record A: %v", err)
			}
			recB, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
				BotID:             "bot-alpha",
				Subject:           "owner.secret",
				Scope:             "global",
				Kind:              pamemory.KindCorrection,
				Content:           "Value two: " + secretB,
				SupersedesClaimID: recA.Claim.ID,
				SourcePath:        "MEMORY.md",
				SourceMsgID:       "msg-b",
				SourceSessionID:   "sess-1",
			})
			if err != nil {
				t.Fatalf("record B: %v", err)
			}
			recC, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
				BotID:             "bot-alpha",
				Subject:           "owner.secret",
				Scope:             "global",
				Kind:              pamemory.KindCorrection,
				Content:           "Value three: " + secretC,
				SupersedesClaimID: recB.Claim.ID,
				SourcePath:        "MEMORY.md",
				SourceMsgID:       "msg-c",
				SourceSessionID:   "sess-2",
			})
			if err != nil {
				t.Fatalf("record C: %v", err)
			}

			// Unrelated active claim that must survive untouched.
			recKeep, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
				BotID:   "bot-alpha",
				Subject: "editor.theme",
				Scope:   "global",
				Kind:    pamemory.KindPreference,
				Content: "Prefers high-contrast dark theme.",
			})
			if err != nil {
				t.Fatalf("record keep: %v", err)
			}

			var forgetIn pamemory.ForgetClaimInput
			switch startTarget {
			case "A":
				forgetIn = pamemory.ForgetClaimInput{BotID: "bot-alpha", ClaimID: recA.Claim.ID}
			case "B":
				forgetIn = pamemory.ForgetClaimInput{BotID: "bot-alpha", ClaimID: recB.Claim.ID}
			case "C":
				forgetIn = pamemory.ForgetClaimInput{BotID: "bot-alpha", ClaimID: recC.Claim.ID}
			case "subject_scope":
				forgetIn = pamemory.ForgetClaimInput{BotID: "bot-alpha", Subject: "owner.secret", Scope: "global"}
			}

			res, err := store.ForgetClaimChain(ctx, forgetIn)
			if err != nil {
				t.Fatalf("ForgetClaimChain: %v", err)
			}
			if res.ForgottenCount != 3 {
				t.Fatalf("expected 3 forgotten claims, got %+v", res)
			}
			wantIDs := []string{recA.Claim.ID, recB.Claim.ID, recC.Claim.ID}
			for _, id := range wantIDs {
				if !slices.Contains(res.ForgottenClaimIDs, id) {
					t.Fatalf("missing forgotten id %q in %+v", id, res.ForgottenClaimIDs)
				}
				c, err := store.GetClaim(ctx, "bot-alpha", id)
				if err != nil || c.Status != pamemory.StatusForgotten || c.ForgottenAt == "" {
					t.Fatalf("claim %q not marked forgotten: %+v err=%v", id, c, err)
				}
				if c.Content != pamemory.ForgottenContentPlaceholder || c.Subject != pamemory.ForgottenSubjectPlaceholder ||
					c.Scope != pamemory.DefaultScope || c.Kind != pamemory.KindFact ||
					c.SourcePath != "" || c.SourceMsgID != "" || c.SourceSessionID != "" {
					t.Fatalf("claim %q not permanently scrubbed via GetClaim: %+v", id, c)
				}
				// Verify directly against raw SQLite row that zero original plaintext remains.
				var rawSubj, rawScope, rawKind, rawContent, rawStatus string
				var rawMsg, rawSess, rawPath, rawForgotten sql.NullString
				if err := db.Reader().QueryRowContext(ctx, `
					SELECT subject, scope, kind, content, status, source_msg_id, source_session_id, source_path, forgotten_at
					FROM pa_memory_claims WHERE id = ?
				`, id).Scan(&rawSubj, &rawScope, &rawKind, &rawContent, &rawStatus, &rawMsg, &rawSess, &rawPath, &rawForgotten); err != nil {
					t.Fatalf("raw SQLite inspect %q: %v", id, err)
				}
				if rawStatus != "forgotten" || !rawForgotten.Valid || rawForgotten.String == "" {
					t.Fatalf("raw SQLite row %q missing forgotten status/timestamp: status=%q forgotten_at=%+v", id, rawStatus, rawForgotten)
				}
				if rawSubj != pamemory.ForgottenSubjectPlaceholder || rawContent != pamemory.ForgottenContentPlaceholder ||
					rawScope != pamemory.DefaultScope || rawKind != string(pamemory.KindFact) ||
					rawMsg.Valid || rawSess.Valid || rawPath.Valid {
					t.Fatalf("raw SQLite row %q retained sensitive data: subj=%q scope=%q kind=%q content=%q msg=%+v sess=%+v path=%+v",
						id, rawSubj, rawScope, rawKind, rawContent, rawMsg, rawSess, rawPath)
				}
				for _, secret := range []string{secretA, secretB, secretC, "owner.secret", "notes/vault.md", "MEMORY.md"} {
					if strings.Contains(rawContent, secret) || strings.Contains(rawSubj, secret) {
						t.Fatalf("raw SQLite row %q leaked %q", id, secret)
					}
				}
			}

			// Verify deduplicated affected refs.
			if !slices.Equal(res.AffectedRefs.SourcePaths, []string{"MEMORY.md", "notes/vault.md"}) {
				t.Fatalf("unexpected source_paths: %+v", res.AffectedRefs.SourcePaths)
			}
			if !slices.Equal(res.AffectedRefs.SourceMsgIDs, []string{"msg-a", "msg-b", "msg-c"}) {
				t.Fatalf("unexpected source_msg_ids: %+v", res.AffectedRefs.SourceMsgIDs)
			}
			if !slices.Equal(res.AffectedRefs.SourceSessionIDs, []string{"sess-1", "sess-2"}) {
				t.Fatalf("unexpected source_session_ids: %+v", res.AffectedRefs.SourceSessionIDs)
			}

			// 0% zombie resurrection across A, B, and C — both active-only AND include_history=true keyword search.
			for _, needle := range []string{secretA, secretB, secretC, "owner.secret"} {
				for _, includeHist := range []bool{false, true} {
					sr, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
						BotID:          "bot-alpha",
						Query:          needle,
						IncludeHistory: includeHist,
					})
					if err != nil {
						t.Fatalf("search %q (include_history=%t): %v", needle, includeHist, err)
					}
					if len(sr.Claims) != 0 {
						t.Fatalf("zombie resurrection for %q (include_history=%t): %+v", needle, includeHist, sr.Claims)
					}
				}
			}

			// List mode with IncludeHistory=true retains forgotten IDs, status, and forgotten_at with zero original text.
			histList, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
				BotID:          "bot-alpha",
				IncludeHistory: true,
				Limit:          20,
			})
			if err != nil {
				t.Fatalf("list include_history: %v", err)
			}
			forgottenSeen := map[string]pamemory.Claim{}
			for _, c := range histList.Claims {
				if c.Status == pamemory.StatusForgotten {
					forgottenSeen[c.ID] = c
				}
			}
			if len(forgottenSeen) != 3 {
				t.Fatalf("expected 3 forgotten tombstones in include_history list, got %+v", histList.Claims)
			}
			for _, id := range wantIDs {
				c, ok := forgottenSeen[id]
				if !ok || c.ForgottenAt == "" || c.UpdatedAt == "" || c.Content != pamemory.ForgottenContentPlaceholder || c.Subject != pamemory.ForgottenSubjectPlaceholder {
					t.Fatalf("unexpected forgotten history entry for %q: %+v", id, c)
				}
			}

			// Verify FTS5 has ZERO rows for any of A, B, C, and still has 1 row for unrelated claim.
			var ftsForgotten int
			if err := db.Reader().QueryRowContext(ctx, `
				SELECT COUNT(1) FROM pa_memory_claims_fts WHERE claim_id IN (?, ?, ?)
			`, recA.Claim.ID, recB.Claim.ID, recC.Claim.ID).Scan(&ftsForgotten); err != nil {
				t.Fatalf("count fts forgotten: %v", err)
			}
			if ftsForgotten != 0 {
				t.Fatalf("expected 0 FTS5 rows for forgotten chain, got %d", ftsForgotten)
			}
			keepRes, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
				BotID: "bot-alpha",
				Query: "contrast",
			})
			if err != nil || len(keepRes.Claims) != 1 || keepRes.Claims[0].ID != recKeep.Claim.ID {
				t.Fatalf("unrelated claim lost after forget: %+v err=%v", keepRes.Claims, err)
			}

			// Attempting to supersede a forgotten claim MUST fail closed with ErrConflict.
			if _, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
				BotID:             "bot-alpha",
				Subject:           "owner.secret",
				Scope:             "global",
				Kind:              pamemory.KindCorrection,
				Content:           "Attempted resurrection.",
				SupersedesClaimID: recC.Claim.ID,
			}); !errors.Is(err, pamemory.ErrConflict) {
				t.Fatalf("expected ErrConflict superseding forgotten claim, got %v", err)
			}

			// Verify redacted audit log contains IDs and counts but NEVER raw secret content.
			auditText := logBuf.String()
			if !strings.Contains(auditText, "forgotten_count=3") || !strings.Contains(auditText, recA.Claim.ID) {
				t.Fatalf("audit log missing metadata: %s", auditText)
			}
			for _, secret := range []string{secretA, secretB, secretC} {
				if strings.Contains(auditText, secret) {
					t.Fatalf("audit log leaked raw secret %q: %s", secret, auditText)
				}
			}
		})
	}
}

func TestFTS5CJKAndEnglishTokenizationAndOperatorEscaping(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	store := pamemory.NewStore(db)

	// Construct CJK test phrases strictly from runtime rune codepoints to keep source 100% pure English.
	cjkDatabase := string([]rune{0x6570, 0x636E, 0x5E93})       // 3-char CJK term
	cjkPreference := string([]rune{0x504F, 0x597D})             // 2-char CJK term
	cjkSingle := string([]rune{0x6570})                         // 1-char CJK term
	cjkTwoSub := string([]rune{0x636E, 0x5E93})                 // 2-char suffix bigram
	cjkReversed := string([]rune{0x5E93, 0x636E})               // reversed 2-char sequence (must NOT match)
	cjkSentence := cjkDatabase + " " + cjkPreference + " PostgreSQL 16"

	recCJK, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
		BotID:   "bot-i18n",
		Subject: "storage.engine",
		Scope:   "project:muse",
		Kind:    pamemory.KindPreference,
		Content: cjkSentence,
	})
	if err != nil {
		t.Fatalf("record CJK claim: %v", err)
	}

	// 1. 3-char CJK query matches.
	for name, q := range map[string]string{
		"cjk_3char":     cjkDatabase,
		"cjk_2char":     cjkPreference,
		"cjk_2char_sub": cjkTwoSub,
		"cjk_1char":     cjkSingle,
		"mixed_cjk_eng": cjkPreference + " postgresql",
		"english_only":  "PostgreSQL 16",
	} {
		res, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
			BotID: "bot-i18n",
			Query: q,
		})
		if err != nil {
			t.Fatalf("%s search failed: %v", name, err)
		}
		if len(res.Claims) != 1 || res.Claims[0].ID != recCJK.Claim.ID {
			t.Fatalf("%s expected match %s, got %+v", name, recCJK.Claim.ID, res.Claims)
		}
	}

	// 2. Reversed 2-char CJK bigram must NOT falsely match.
	revRes, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
		BotID: "bot-i18n",
		Query: cjkReversed,
	})
	if err != nil {
		t.Fatalf("reversed CJK query failed: %v", err)
	}
	if len(revRes.Claims) != 0 {
		t.Fatalf("reversed CJK bigram should not match: %+v", revRes.Claims)
	}

	// 3. FTS5 syntax & operator injection probes must never error or inject logic.
	specialQueries := []string{
		`"unterminated quote`,
		`postgresql OR nonexistent_term`,
		`NOT postgresql`,
		`postgresql AND (foo OR bar)`,
		`subject:storage*`,
		`NEAR/5 postgresql`,
		`*** --- ::: ((())) """`,
		`postgresql -16 +extra ^boost`,
	}
	for _, sq := range specialQueries {
		if _, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
			BotID: "bot-i18n",
			Query: sq,
		}); err != nil {
			t.Fatalf("special query %q caused FTS5 error: %v", sq, err)
		}
	}

	// 4. NUL byte in query must be rejected cleanly with ErrInvalidArgument.
	if _, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
		BotID: "bot-i18n",
		Query: "postgresql\x00evil",
	}); !errors.Is(err, pamemory.ErrInvalidArgument) {
		t.Fatalf("expected ErrInvalidArgument for NUL query, got %v", err)
	}
}

func TestCrossBotIsolation(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	store := pamemory.NewStore(db)

	recA, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
		BotID:   "bot-a",
		Subject: "release.codename",
		Scope:   "global",
		Kind:    pamemory.KindFact,
		Content: "Codename is Aurora-Alpha.",
	})
	if err != nil {
		t.Fatalf("record bot-a: %v", err)
	}
	recB, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
		BotID:   "bot-b",
		Subject: "release.codename",
		Scope:   "global",
		Kind:    pamemory.KindFact,
		Content: "Codename is Borealis-Beta.",
	})
	if err != nil {
		t.Fatalf("record bot-b: %v", err)
	}

	// Bot A cannot search Bot B's claims.
	resA, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{BotID: "bot-a", Query: "Borealis"})
	if err != nil || len(resA.Claims) != 0 {
		t.Fatalf("cross-bot search leak: %+v err=%v", resA.Claims, err)
	}
	// Bot A cannot fetch Bot B's claim by ID.
	if _, err := store.GetClaim(ctx, "bot-a", recB.Claim.ID); !errors.Is(err, pamemory.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on cross-bot GetClaim, got %v", err)
	}
	// Bot A cannot supersede Bot B's claim.
	if _, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
		BotID:             "bot-a",
		Subject:           "release.codename",
		Scope:             "global",
		Kind:              pamemory.KindCorrection,
		Content:           "Hijack attempt.",
		SupersedesClaimID: recB.Claim.ID,
	}); !errors.Is(err, pamemory.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on cross-bot supersede, got %v", err)
	}
	// Bot A cannot forget Bot B's claim.
	if _, err := store.ForgetClaimChain(ctx, pamemory.ForgetClaimInput{
		BotID:   "bot-a",
		ClaimID: recB.Claim.ID,
	}); !errors.Is(err, pamemory.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on cross-bot forget, got %v", err)
	}
	// Bot B's claim remains active and intact.
	gotB, err := store.GetClaim(ctx, "bot-b", recB.Claim.ID)
	if err != nil || gotB.Status != pamemory.StatusActive || recA.Claim.ID == recB.Claim.ID {
		t.Fatalf("bot-b claim unexpectedly affected: %+v err=%v", gotB, err)
	}
}

func TestRecordAndForgetTellTheApp(t *testing.T) {
	ctx := context.Background()
	events := bus.New()
	defer events.Close()
	ch, stop := events.Subscribe("pa:changed", 8)
	defer stop()
	store := pamemory.NewStore(openTestDB(t), pamemory.WithBus(events))
	told := func(what string, want bool) {
		t.Helper()
		select {
		case ev := <-ch:
			if payload, _ := ev.Payload.(map[string]any); !want || payload["bot_id"] != "bot-a" {
				t.Fatalf("%s: event %+v", what, ev.Payload)
			}
		case <-time.After(200 * time.Millisecond):
			if want {
				t.Fatalf("%s: no event", what)
			}
		}
	}
	in := pamemory.RecordClaimInput{BotID: "bot-a", Subject: "Release day", Scope: "global", Kind: pamemory.KindFact, Content: "It ships on Fridays."}
	first, err := store.RecordClaim(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	told("record", true)
	in.Kind = "guess"
	if _, err := store.RecordClaim(ctx, in); err == nil {
		t.Fatal("a wrong kind was taken")
	}
	told("a refused record", false)
	if _, err := store.ForgetClaimChain(ctx, pamemory.ForgetClaimInput{BotID: "bot-a", ClaimID: first.Claim.ID}); err != nil {
		t.Fatal(err)
	}
	told("forget", true)
}

func TestConcurrentRecordSearchForgetUnderRace(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	store := pamemory.NewStore(db)

	var wg sync.WaitGroup
	for w := 0; w < 3; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				rec, err := store.RecordClaim(ctx, pamemory.RecordClaimInput{
					BotID:   "bot-race",
					Subject: fmt.Sprintf("topic.%d.%d", worker, i),
					Scope:   "global",
					Kind:    pamemory.KindFact,
					Content: fmt.Sprintf("Concurrent claim payload worker %d item %d", worker, i),
				})
				if err != nil {
					t.Errorf("record failed: %v", err)
					continue
				}
				if i%3 == 0 {
					if _, err := store.ForgetClaimChain(ctx, pamemory.ForgetClaimInput{
						BotID:   "bot-race",
						ClaimID: rec.Claim.ID,
					}); err != nil {
						t.Errorf("forget failed: %v", err)
					}
				}
			}
		}(w)
	}
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				if _, err := store.SearchClaims(ctx, pamemory.SearchClaimsInput{
					BotID: "bot-race",
					Query: "Concurrent payload",
				}); err != nil {
					t.Errorf("search failed: %v", err)
				}
			}
		}()
	}
	wg.Wait()
}
