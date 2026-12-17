package session

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestMoveSessionWorkspaceUpdatesWorkspaceClearsNativeAndRejectsBusy(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "session-ws.db")})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	ws1, err := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-a", Name: "Repo A", Path: filepath.Join(t.TempDir(), "a")})
	if err != nil {
		t.Fatalf("create ws-a: %v", err)
	}
	ws2, err := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-b", Name: "Repo B", Path: filepath.Join(t.TempDir(), "b")})
	if err != nil {
		t.Fatalf("create ws-b: %v", err)
	}

	nativeID := "native-sess-1"
	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID:              "sess-move-1",
		WorkspaceID:     &ws1.ID,
		Executor:        "claude",
		Status:          "done",
		SessionType:     "manager",
		NativeSessionID: &nativeID,
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}

	m, err := NewManager(ctx, ManagerOptions{DB: db})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer m.Close(ctx)

	updated, err := m.MoveSessionWorkspace(ctx, sess.ID, ws2.ID)
	if err != nil {
		t.Fatalf("MoveSessionWorkspace: %v", err)
	}
	if updated.WorkspaceID == nil || *updated.WorkspaceID != ws2.ID {
		t.Fatalf("expected workspace_id=%q, got %v", ws2.ID, updated.WorkspaceID)
	}
	if updated.NativeSessionID != nil && *updated.NativeSessionID != "" {
		t.Fatalf("expected native_session_id cleared, got %q", *updated.NativeSessionID)
	}

	// Mark session running and verify MoveSessionWorkspace rejects with ErrSessionBusy.
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID); err != nil {
		t.Fatalf("set running status: %v", err)
	}
	if _, err := m.MoveSessionWorkspace(ctx, sess.ID, ws1.ID); !errors.Is(err, ErrSessionBusy) {
		t.Fatalf("expected ErrSessionBusy while running, got %v", err)
	}
}

func TestResolveUserMessageOriginForBotAndRegularSessions(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "origin.db")})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	botActor := "bot:bot-origin-1"
	botSess, err := db.Sessions().Create(ctx, storage.Session{
		ID:                 "sess-bot-origin",
		Executor:           "claude",
		Status:             "done",
		SessionType:        "manager",
		CreatedByActorID:   &botActor,
	})
	if err != nil {
		t.Fatalf("create bot session: %v", err)
	}
	regSess, err := db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-regular",
		Executor:    "claude",
		Status:      "done",
		SessionType: "coding",
	})
	if err != nil {
		t.Fatalf("create regular session: %v", err)
	}

	m := &Manager{db: db}

	// 1. Direct Bot Page send (no PADispatch, no DisplayOrigin) -> workbench.
	gotDirect := m.resolveUserMessageOrigin(ctx, botSess, SendMessageInput{SessionID: botSess.ID})
	if gotDirect == nil || gotDirect["kind"] != "workbench" {
		t.Fatalf("expected workbench origin for direct bot composer send, got %+v", gotDirect)
	}

	// 2. Explicit PADispatch DisplayOrigin overrides workbench.
	ctxDM := WithPADispatch(ctx, PADispatch{
		SessionID:     botSess.ID,
		DisplayOrigin: map[string]any{"kind": "dm"},
	})
	gotDM := m.resolveUserMessageOrigin(ctxDM, botSess, SendMessageInput{SessionID: botSess.ID})
	if gotDM == nil || gotDM["kind"] != "dm" {
		t.Fatalf("expected dm origin from PADispatch, got %+v", gotDM)
	}

	// 3. Regular coding session gets nil (no spurious origin field).
	if gotReg := m.resolveUserMessageOrigin(ctx, regSess, SendMessageInput{SessionID: regSess.ID}); gotReg != nil {
		t.Fatalf("expected nil origin for non-bot coding session, got %+v", gotReg)
	}
}
