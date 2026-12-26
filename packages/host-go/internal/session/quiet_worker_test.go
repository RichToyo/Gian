package session

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func TestQuietWorkerApprovalStaysInspectableWithoutOwnerAttention(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	worker, err := mgr.CreateSession(ctx, CreateSessionInput{Executor: "codex", QuietForOwner: true})
	if err != nil {
		t.Fatal(err)
	}
	inserted, err := mgr.handleInteractionRequested(ctx, worker, &proxy.Notification{
		SessionID: worker.ID,
	}, proxy.InteractionRequestedData{
		InteractionID: "quiet-approval",
		Title:         "Approve worker command",
		Description:   "Run the worker command",
		Presentation:  proxy.InteractionPresentation{Kind: "approval"},
	}, NewInteractionKindRegistry())
	if err != nil || !inserted {
		t.Fatalf("expected quiet approval to be persisted: %v", err)
	}
	if _, err := mgr.GetInteraction(ctx, "quiet-approval"); err != nil {
		t.Fatalf("worker approval must remain inspectable: %v", err)
	}
	var inboxRows int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM inbox_items WHERE id = 'approval:quiet-approval'`).Scan(&inboxRows); err != nil {
		t.Fatal(err)
	}
	if inboxRows != 0 {
		t.Fatal("quiet worker approval leaked into the owner inbox")
	}
	pending, _, err := mgr.PendingItems(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range pending {
		if item.SessionID == worker.ID {
			t.Fatalf("quiet worker appeared in owner menubar pending items: %+v", item)
		}
	}
}
