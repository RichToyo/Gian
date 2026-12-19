package session

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestSessionToWirePopulatesCreatedBySessionID(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	repo, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "wire", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}

	kind := "internal_session"
	parentSessID := "bot-primary-1"
	child, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID:        &repo.ID,
		Executor:           "codex",
		CreatedByActorKind: &kind,
		CreatedByActorID:   &parentSessID,
	})
	if err != nil {
		t.Fatal(err)
	}
	wire := mgr.sessionToWire(ctx, child)
	if wire.CreatedBySessionID == nil || *wire.CreatedBySessionID != parentSessID {
		t.Fatalf("expected CreatedBySessionID=%q, got %v", parentSessID, wire.CreatedBySessionID)
	}

	// bot:<id> prefix must not be exposed as a session id directly.
	botActor := "bot:b-1"
	botOwned, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID:        &repo.ID,
		Executor:           "codex",
		CreatedByActorKind: &kind,
		CreatedByActorID:   &botActor,
	})
	if err != nil {
		t.Fatal(err)
	}
	if w := mgr.sessionToWire(ctx, botOwned); w.CreatedBySessionID != nil {
		t.Fatalf("expected nil CreatedBySessionID for bot: prefix, got %q", *w.CreatedBySessionID)
	}

	// pa_assignments resolves the owning bot's current primary session_id even if
	// created_by_actor_id is missing or stale.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO sessions (id, workspace_id, executor, status, session_type)
		VALUES ('bot-new-primary', ?, 'codex', 'done', 'manager')
	`, repo.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_bots (id, name, session_id) VALUES ('b-1', 'Lead', 'bot-new-primary')
	`); err != nil {
		t.Fatal(err)
	}
	adopted, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &repo.ID,
		Executor:    "codex",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_assignments (id, bot_id, session_id, title, spec, status)
		VALUES ('a-1', 'b-1', ?, 'Adopted', '', 'running')
	`, adopted.ID); err != nil {
		t.Fatal(err)
	}
	adoptedWire := mgr.sessionToWire(ctx, adopted)
	if adoptedWire.CreatedBySessionID == nil || *adoptedWire.CreatedBySessionID != "bot-new-primary" {
		t.Fatalf("expected pa_assignments CreatedBySessionID=bot-new-primary, got %v", adoptedWire.CreatedBySessionID)
	}
	if adoptedWire.CreatedByActorKind == nil || *adoptedWire.CreatedByActorKind != "internal_session" {
		t.Fatalf("expected fallback CreatedByActorKind=internal_session, got %v", adoptedWire.CreatedByActorKind)
	}
}
