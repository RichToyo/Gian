package mcp

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type r7RuntimeFunc func(ctx context.Context, req InteractionRespondRequest) error

func (f r7RuntimeFunc) RespondInteraction(ctx context.Context, req InteractionRespondRequest) error {
	return f(ctx, req)
}

// TestR7_FreshProcessRestartSharedInMemoryAndEviction verifies white-box invariants for:
//   - P0-3: Finalization RAISE(ABORT) + marker UPDATE RAISE(IGNORE) + fresh-process restart (cleared
//     in-memory maps + +35s lease expiry) MUST NOT re-execute provider runtime.
//   - P1-1: Two separate *sql.DB handles sharing a named in-memory SQLite DB derive the exact same
//     durable DB-internal coordination UUID (never pointer addresses).
//   - P1-2: Dispatcher.Close evicts globalExecutedInteractions entries for that dbKey once the last
//     dispatcher sharing it closes.
func TestR7_FreshProcessRestartSharedInMemoryAndEviction(t *testing.T) {
	ctx := context.Background()

	// 1. P0-3: Fresh-process restart after finalization RAISE(ABORT) + marker UPDATE RAISE(IGNORE).
	dbPath := filepath.Join(t.TempDir(), "r7_restart.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r7-restart", Executor: "claude", Status: "idle",
	}); err != nil {
		t.Fatalf("create session: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r7-restart', 'sess-r7-restart', 'command', 'restart fence', 'pending')
	`); err != nil {
		t.Fatalf("seed interaction: %v", err)
	}
	// Inject BOTH finalization RAISE(ABORT) AND marker UPDATE RAISE(IGNORE) (exact Round 6 Codex probe!).
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER abort_r7_restart_fin BEFORE UPDATE OF status ON proxy_interactions
		WHEN OLD.id = 'int-r7-restart' AND NEW.status = 'resolved'
		BEGIN SELECT RAISE(ABORT, 'injected_finalize_abort'); END;
	`); err != nil {
		t.Fatalf("create abort_r7_restart_fin: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r7_restart_marker_upd BEFORE UPDATE ON config
		WHEN OLD.key = 'mcp.interaction_dispatch.int-r7-restart.1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_r7_restart_marker_upd: %v", err)
	}

	fakeNow := time.Date(2026, 12, 13, 19, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	clk := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fakeNow
	}

	var calls int
	var callsMu sync.Mutex
	rt := r7RuntimeFunc(func(ctx context.Context, req InteractionRespondRequest) error {
		callsMu.Lock()
		calls++
		callsMu.Unlock()
		return nil
	})

	disp1, err := NewDispatcher(DispatcherOptions{
		DB:                 db,
		HostInstanceID:     "proc-1",
		Clock:              clk,
		InteractionRuntime: rt,
	})
	if err != nil {
		t.Fatalf("disp1: %v", err)
	}
	admCred, err := disp1.Credentials().IssueExternalCredential(ctx, "adm-r7-restart", RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue adm: %v", err)
	}
	admActor, err := disp1.Credentials().AuthenticateBearer(ctx, "Bearer "+admCred.Token)
	if err != nil {
		t.Fatalf("auth adm: %v", err)
	}

	res1 := disp1.Dispatch(ctx, admActor, "r7-rest-1", "interaction.respond", map[string]any{
		"session_id":                    "sess-r7-restart",
		"interaction_id":                "int-r7-restart",
		"decision":                      "allow_once",
		"expected_interaction_revision": "1",
	}, "idem-r7-rest-1")
	if res1.OK || res1.Error == nil || res1.Error.Code != ErrCodeUnknownOutcome {
		t.Fatalf("P0-3: first call under finalization ABORT + marker UPDATE IGNORE expected UNKNOWN_OUTCOME, got %+v", res1)
	}

	// Verify P1-2 eviction on Close() AND simulate a brand-new OS process restart!
	dbKey1 := disp1.dbKey
	execKey1 := interactionExecutedKey(dbKey1, "sess-r7-restart", "int-r7-restart", 1)
	globalInteractionMu.Lock()
	hadInMem := globalExecutedInteractions[execKey1]
	globalInteractionMu.Unlock()
	if !hadInMem {
		t.Fatalf("P0-3/P1-2: expected in-memory execution fence before Close()")
	}
	disp1.Close()
	globalInteractionMu.Lock()
	stillInMemAfterClose := globalExecutedInteractions[execKey1]
	globalInteractionMu.Unlock()
	if stillInMemAfterClose {
		t.Fatalf("P1-2: Dispatcher.Close() MUST evict globalExecutedInteractions for closed dbKey %s", dbKey1)
	}

	// Drop fault triggers, advance clock +35s past lease expiry, and start a fresh process Dispatcher!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER abort_r7_restart_fin`)
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r7_restart_marker_upd`)
	clkMu.Lock()
	fakeNow = fakeNow.Add(35 * time.Second)
	clkMu.Unlock()

	disp2, err := NewDispatcher(DispatcherOptions{
		DB:                 db,
		HostInstanceID:     "proc-2-fresh-restart",
		Clock:              clk,
		InteractionRuntime: rt,
	})
	if err != nil {
		t.Fatalf("disp2: %v", err)
	}
	defer disp2.Close()

	res2 := disp2.Dispatch(ctx, admActor, "r7-rest-2", "interaction.respond", map[string]any{
		"session_id":                    "sess-r7-restart",
		"interaction_id":                "int-r7-restart",
		"decision":                      "allow_once",
		"expected_interaction_revision": "1",
	}, "idem-r7-rest-2")
	if res2.OK || res2.Error == nil || (res2.Error.Code != ErrCodeUnknownOutcome && res2.Error.Code != ErrCodeInteractionAlreadyResolved) {
		t.Fatalf("P0-3: fresh process after lease expiry MUST refuse automatic re-execution, got %+v", res2)
	}
	callsMu.Lock()
	totalCalls := calls
	callsMu.Unlock()
	if totalCalls != 1 {
		t.Fatalf("P0-3: fresh process restart re-executed provider runtime (%d calls, expected EXACTLY 1)", totalCalls)
	}

	// 2. P1-1: Two separate *sql.DB handles sharing a named in-memory SQLite DB MUST derive the same DB-internal UUID!
	dsn := fmt.Sprintf("file:r7_shared_mem_%s?mode=memory&cache=shared", strings.ReplaceAll(uuid.NewString(), "-", ""))
	mem1, err := sql.Open("sqlite3", dsn)
	if err != nil {
		t.Fatalf("open mem1: %v", err)
	}
	defer mem1.Close()
	mem2, err := sql.Open("sqlite3", dsn)
	if err != nil {
		t.Fatalf("open mem2: %v", err)
	}
	defer mem2.Close()
	if _, err := mem1.ExecContext(ctx, `CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`); err != nil {
		t.Fatalf("create config table on shared in-memory db: %v", err)
	}
	resolveRaw := func(conn *sql.DB) string {
		cand := uuid.NewString()
		if _, err := conn.ExecContext(ctx, `INSERT OR IGNORE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))`, dbCoordinationUUIDKey, cand); err != nil {
			t.Fatalf("insert coordination uuid: %v", err)
		}
		var got string
		if err := conn.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, dbCoordinationUUIDKey).Scan(&got); err != nil {
			t.Fatalf("select coordination uuid: %v", err)
		}
		return got
	}
	id1 := resolveRaw(mem1)
	id2 := resolveRaw(mem2)
	if id1 == "" || id1 != id2 || strings.HasPrefix(id1, "ptr:") {
		t.Fatalf("P1-1: two handles to shared named in-memory DB MUST share identical durable DB UUID, got id1=%q id2=%q", id1, id2)
	}
}

// TestR7_EarlyCloseAndDurableResolutionEviction verifies R7-P1-4 white-box invariants:
//   - Closing the last Dispatcher WHILE an interaction call is in flight (whose finalization aborts)
//     MUST evict globalExecutedInteractions immediately when the live fence releases (refs==0 && !live).
//   - Observing a durably resolved row in SQLite MUST evict stale globalExecutedInteractions BEFORE
//     returning a cached rejection.
func TestR7_EarlyCloseAndDurableResolutionEviction(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r7_p14_evict.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if _, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r7-p14", Executor: "claude", Status: "idle",
	}); err != nil {
		t.Fatalf("create session: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-r7-early-close', 'sess-r7-p14', 'command', 'early close', 'pending'),
		       ('int-r7-durable-res', 'sess-r7-p14', 'command', 'durable res', 'pending')
	`); err != nil {
		t.Fatalf("seed interactions: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER abort_r7_early_close BEFORE UPDATE OF status ON proxy_interactions
		WHEN OLD.id = 'int-r7-early-close' AND NEW.status = 'resolved'
		BEGIN SELECT RAISE(ABORT, 'injected_abort'); END;
	`); err != nil {
		t.Fatalf("create abort trigger: %v", err)
	}

	// (a) Early Close() while live in-flight execution is active -> after finalization fails and fence releases,
	// refs==0, live==false, AND cached MUST be false (no leak)!
	entered := make(chan struct{})
	release := make(chan struct{})
	dispA, err := NewDispatcher(DispatcherOptions{
		DB: db,
		InteractionRuntime: r7RuntimeFunc(func(ctx context.Context, req InteractionRespondRequest) error {
			close(entered)
			<-release
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispA: %v", err)
	}
	admCred, err := dispA.Credentials().IssueExternalCredential(ctx, "adm-p14", RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatalf("issue adm: %v", err)
	}
	admActor, err := dispA.Credentials().AuthenticateBearer(ctx, "Bearer "+admCred.Token)
	if err != nil {
		t.Fatalf("auth adm: %v", err)
	}
	doneCh := make(chan ToolResult, 1)
	go func() {
		doneCh <- dispA.Dispatch(ctx, admActor, "r7-p14-1", "interaction.respond", map[string]any{
			"session_id": "sess-r7-p14", "interaction_id": "int-r7-early-close", "decision": "allow_once",
		}, "idem-r7-p14-1")
	}()
	<-entered
	// Close the last dispatcher WHILE the interaction is still live in flight!
	dispA.Close()
	close(release)
	resA := <-doneCh
	if resA.OK || resA.Error == nil || resA.Error.Code != ErrCodeUnknownOutcome {
		t.Fatalf("R7-P1-4(a): expected UNKNOWN_OUTCOME on aborted finalization, got %+v", resA)
	}
	execKeyA := interactionExecutedKey(dispA.dbKey, "sess-r7-p14", "int-r7-early-close", 1)
	fenceKeyA := interactionFenceKey(dispA.dbKey, "sess-r7-p14", "int-r7-early-close")
	globalInteractionMu.Lock()
	refsA := globalDBRefCounts[dispA.dbKey]
	_, liveA := globalInFlightFences[fenceKeyA]
	cachedA := globalExecutedInteractions[execKeyA]
	globalInteractionMu.Unlock()
	if refsA != 0 || liveA || cachedA {
		t.Fatalf("R7-P1-4(a): early Close during live execution leaked cache! refs=%d live=%v cached=%v (expected 0, false, false)", refsA, liveA, cachedA)
	}

	// (b) Durable resolution in SQLite MUST evict stale cached globalExecutedInteractions BEFORE returning!
	dispB, err := NewDispatcher(DispatcherOptions{
		DB: db,
		InteractionRuntime: r7RuntimeFunc(func(ctx context.Context, req InteractionRespondRequest) error {
			return nil
		}),
	})
	if err != nil {
		t.Fatalf("dispB: %v", err)
	}
	defer dispB.Close()
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE proxy_interactions SET status = 'resolved', decision = 'allow_once', revision = 2
		WHERE id = 'int-r7-durable-res'
	`); err != nil {
		t.Fatalf("durably resolve int-r7-durable-res: %v", err)
	}
	staleExecKey1 := interactionExecutedKey(dispB.dbKey, "sess-r7-p14", "int-r7-durable-res", 1)
	staleExecKey2 := interactionExecutedKey(dispB.dbKey, "sess-r7-p14", "int-r7-durable-res", 2)
	globalInteractionMu.Lock()
	globalExecutedInteractions[staleExecKey1] = true
	globalExecutedInteractions[staleExecKey2] = true
	globalInteractionMu.Unlock()

	resB := dispB.Dispatch(ctx, admActor, "r7-p14-2", "interaction.respond", map[string]any{
		"session_id": "sess-r7-p14", "interaction_id": "int-r7-durable-res", "decision": "allow_once",
	}, "idem-r7-p14-2")
	if resB.OK || resB.Error == nil || resB.Error.Code != ErrCodeInteractionAlreadyResolved {
		t.Fatalf("R7-P1-4(b): expected INTERACTION_ALREADY_RESOLVED, got %+v", resB)
	}
	globalInteractionMu.Lock()
	still1 := globalExecutedInteractions[staleExecKey1]
	still2 := globalExecutedInteractions[staleExecKey2]
	globalInteractionMu.Unlock()
	if still1 || still2 {
		t.Fatalf("R7-P1-4(b): durable resolution failed to evict stale cache entries! still1=%v still2=%v", still1, still2)
	}
}
