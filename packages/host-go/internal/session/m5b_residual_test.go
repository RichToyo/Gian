package session

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// TestM5B_M2_P1_01_CleanupFailedSessionAndForkUsesSessionQueueState verifies that
// compensating DELETE queries reference session_queue_state (not non-existent queue_revisions),
// deleting clean failed stubs while preserving rows that have session_queue_state entries.
func TestM5B_M2_P1_01_CleanupFailedSessionAndForkUsesSessionQueueState(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "p1-01.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	mgr, err := NewManager(ctx, ManagerOptions{DB: db, Bus: bus.New()})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(ctx) })

	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "w", Path: t.TempDir()})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	// 1. Clean failed session stub MUST be removed by cleanupFailedSessionCreate.
	stubCreate, err := db.Sessions().Create(ctx, storage.Session{
		ID: "stub-create-clean", WorkspaceID: &wsRec.ID, Executor: "codex", Status: "new",
	})
	if err != nil {
		t.Fatalf("create stub-create-clean: %v", err)
	}
	mgr.cleanupFailedSessionCreate(ctx, stubCreate.ID, stubCreate.Revision)
	if _, err := db.Sessions().Get(ctx, stubCreate.ID); !errors.Is(err, storage.ErrNotFound) {
		t.Fatalf("M2 P1-01: expected clean create stub to be deleted, got err=%v", err)
	}

	// 2. Stub with session_queue_state row MUST be preserved.
	stubProtected, err := db.Sessions().Create(ctx, storage.Session{
		ID: "stub-create-queued", WorkspaceID: &wsRec.ID, Executor: "codex", Status: "new",
	})
	if err != nil {
		t.Fatalf("create stub-create-queued: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO session_queue_state (session_id, revision) VALUES (?, 1)`, stubProtected.ID); err != nil {
		t.Fatalf("seed session_queue_state: %v", err)
	}
	mgr.cleanupFailedSessionCreate(ctx, stubProtected.ID, stubProtected.Revision)
	if _, err := db.Sessions().Get(ctx, stubProtected.ID); err != nil {
		t.Fatalf("M2 P1-01: expected stub with session_queue_state to be preserved, got err=%v", err)
	}

	// 3. Clean failed fork stub MUST be removed by cleanupFailedForkCreate.
	stubFork, err := db.Sessions().Create(ctx, storage.Session{
		ID: "stub-fork-clean", WorkspaceID: &wsRec.ID, Executor: "codex", Status: "done",
	})
	if err != nil {
		t.Fatalf("create stub-fork-clean: %v", err)
	}
	mgr.cleanupFailedForkCreate(ctx, stubFork.ID, stubFork.Revision, 0)
	if _, err := db.Sessions().Get(ctx, stubFork.ID); !errors.Is(err, storage.ErrNotFound) {
		t.Fatalf("M2 P1-01: expected clean fork stub to be deleted, got err=%v", err)
	}
}

// TestM5B_M2_P1_03_DeleteDedicatedParentDetachesSidechatsAndStopsProxy verifies that
// deleting a dedicated (sessionScoped) parent session with open SideChats detaches/closes
// all dependent SideChats before releasing the parent proxy client so zero live handles leak.
func TestM5B_M2_P1_03_DeleteDedicatedParentDetachesSidechatsAndStopsProxy(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "p1-03.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	sup := proxy.NewSupervisor()
	mgr, err := NewManager(ctx, ManagerOptions{
		DB:         db,
		Bus:        bus.New(),
		Supervisor: sup,
		ProxySpawner: func(_ context.Context, sess storage.Session, workspacePath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0],
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: workspacePath,
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: sess.Executor,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY": "1",
						"GIAN_TEST_PROXY_SCOPE":   "session",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(ctx) })

	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "w", Path: t.TempDir()})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	parent, err := mgr.CreateSession(ctx, CreateSessionInput{
		ID: "parent-ded", WorkspaceID: &wsRec.ID, Executor: "codex",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	sc, err := mgr.CreateSidechat(ctx, parent.ID, "sc-ded-1")
	if err != nil {
		t.Fatalf("CreateSidechat: %v", err)
	}

	mgr.liveMu.RLock()
	parentLive := mgr.live[parent.ID]
	var parentClient *proxy.Client
	if parentLive != nil {
		parentClient = parentLive.client
	}
	mgr.liveMu.RUnlock()
	if parentClient == nil {
		t.Fatalf("expected live parent client")
	}

	if err := mgr.DeleteSession(ctx, parent.ID, []string{sc.ID}); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}

	mgr.liveMu.RLock()
	_, parentStillLive := mgr.live[parent.ID]
	_, scStillLive := mgr.live[sc.ID]
	_, metaStillPresent := mgr.clientMeta[parentClient]
	mgr.liveMu.RUnlock()

	if parentStillLive || scStillLive {
		t.Fatalf("M2 P1-03: expected both parent and sidechat detached from live map, got parent=%v sc=%v", parentStillLive, scStillLive)
	}
	if metaStillPresent {
		t.Fatalf("M2 P1-03: expected dedicated parent clientMeta cleaned up after sidechat detach")
	}
	if !parentClient.IsClosed() {
		t.Fatalf("M2 P1-03: expected dedicated parent proxy client to be closed after DeleteSession")
	}
}

// TestM5B_M2_P0_01_ForkFencesSourceIncarnationAndWorkspace verifies that
// cloneTurnsAndEventsForFork refuses to clone turns when the source session's incarnation
// changed or the same session ID was recreated in a different workspace.
func TestM5B_M2_P0_01_ForkFencesSourceIncarnationAndWorkspace(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "p0-01.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	mgr, err := NewManager(ctx, ManagerOptions{DB: db, Bus: bus.New()})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(ctx) })

	wsA, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "wsA", Path: t.TempDir()})
	wsB, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "wsB", Path: t.TempDir()})

	src, err := db.Sessions().Create(ctx, storage.Session{
		ID: "reuse-id", WorkspaceID: &wsA.ID, Executor: "codex", Status: "done",
	})
	if err != nil {
		t.Fatalf("create src: %v", err)
	}
	dst, err := db.Sessions().Create(ctx, storage.Session{
		ID: "fork-dst", WorkspaceID: &wsA.ID, Executor: "codex", Status: "done",
	})
	if err != nil {
		t.Fatalf("create dst: %v", err)
	}
	startInc := mgr.currentSessionIncarnation(src.ID)

	// Delete src in wsA and recreate the exact same ID in wsB with a confidential turn.
	if err := mgr.DeleteSession(ctx, src.ID, nil); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
	if _, err := db.Sessions().Create(ctx, storage.Session{
		ID: src.ID, WorkspaceID: &wsB.ID, Executor: "codex", Status: "done",
	}); err != nil {
		t.Fatalf("recreate src in wsB: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-secret-wsB', ?, 1, 'done', '[{"type":"text","text":"secret wsB"}]', '{}')
	`, src.ID); err != nil {
		t.Fatalf("seed turn in wsB: %v", err)
	}

	// 1. Stale incarnation MUST fail closed with ErrConflict.
	if err := mgr.cloneTurnsAndEventsForFork(ctx, src.ID, startInc, wsA.ID, dst.ID, 0); !errors.Is(err, ErrConflict) {
		t.Fatalf("M2 P0-01: expected ErrConflict on stale incarnation, got %v", err)
	}
	// 2. Even with current incarnation, mismatched workspace MUST fail closed with ErrConflict.
	curInc := mgr.currentSessionIncarnation(src.ID)
	if err := mgr.cloneTurnsAndEventsForFork(ctx, src.ID, curInc, wsA.ID, dst.ID, 0); !errors.Is(err, ErrConflict) {
		t.Fatalf("M2 P0-01: expected ErrConflict on workspace mismatch, got %v", err)
	}
	// Verify zero leaked turns in dst.
	var dstTurns int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ?`, dst.ID).Scan(&dstTurns)
	if dstTurns != 0 {
		t.Fatalf("M2 P0-01: leaked %d turns into fork destination", dstTurns)
	}
}
