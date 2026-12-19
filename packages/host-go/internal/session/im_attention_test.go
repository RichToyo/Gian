package session

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestIMWakeAttention(t *testing.T) {
	ctx := context.Background()
	mgr, db, events, _, _ := newTestSessionEnv(t, "")
	attention, unsub := events.Subscribe("attention", 16)
	defer unsub()
	repo, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "attention", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	create := func(quiet bool) string {
		s, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &repo.ID, Executor: "codex", QuietForOwner: quiet})
		if err != nil {
			t.Fatal(err)
		}
		return s.ID
	}
	send := func(id, scope string, im bool) DeliveryReceipt {
		dispatch := PADispatch{SessionID: id, QuietCompletion: im, Origin: map[string]string{"scope": scope}}
		r, err := mgr.SendMessage(WithPADispatch(ctx, dispatch), SendMessageInput{
			SessionID: id, Text: "hold:test", Busy: "queue",
		})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	finish := func(id, tid, status string, unread, notify bool) {
		t.Helper()
		if err := mgr.finishTurnTransaction(ctx, id, tid, status, "completed", ""); err != nil {
			t.Fatal(err)
		}
		s, err := mgr.GetSession(ctx, id)
		if err != nil || s.Unread != unread {
			t.Fatalf("unread = %v, want %v: %v", s.Unread, unread, err)
		}
		select {
		case ev := <-attention:
			msg := ev.Payload.(ws.SessionAttentionMessage)
			if !notify || msg.SessionID != id || msg.Event != "turn_complete" || msg.Validate() != nil {
				t.Fatalf("unexpected attention: %+v", msg)
			}
		default:
			if notify {
				t.Fatal("missing owner completion attention")
			}
		}
	}
	id := create(false)
	dm := send(id, "dm", true)
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: id, Text: "owner", Busy: "steer"}); err != ErrSessionBusy {
		t.Fatalf("direct owner message must not steer an IM turn: %v", err)
	}
	channel := send(id, "channel", true)
	if channel.State != "queued" {
		t.Fatalf("expected queued channel, got %+v", channel)
	}
	finish(id, dm.TurnID, "completed", false, false)
	if _, _, _, err := mgr.SendQueueNow(ctx, id, nil); err != nil {
		t.Fatal(err)
	}
	var tid string
	if err := db.Reader().QueryRowContext(ctx, "SELECT id FROM turns WHERE session_id = ? AND status = 'running'", id).Scan(&tid); err != nil {
		t.Fatal(err)
	}
	finish(id, tid, "failed", false, false)
	worker := create(true)
	finish(worker, send(worker, "dm", false).TurnID, "completed", false, false)
	// Migrated worker with quiet_for_owner=false stays read when dispatched with QuietCompletion.
	legacyWorker := create(false)
	finish(legacyWorker, send(legacyWorker, "dm", true).TurnID, "completed", false, false)
	// Archiving a running session before turn completion prevents flipping unread back to 1.
	archID := create(false)
	archTurn := send(archID, "dm", false)
	if _, err := mgr.ArchiveSession(ctx, archID, true, 0); err != nil {
		t.Fatal(err)
	}
	finish(archID, archTurn.TurnID, "stopped", false, false)
	if todos, _, err := mgr.PendingItems(ctx, 20); err != nil || len(todos) != 0 {
		t.Fatalf("unexpected menubar items: %v, %v", todos, err)
	}
	if n, err := db.MessagesBadgeCount(ctx); err != nil || n != 0 {
		t.Fatalf("unexpected dock count %d: %v", n, err)
	}
	finish(id, send(id, "dm", false).TurnID, "completed", true, true)
	finish(id, send(id, "dm", true).TurnID, "completed", true, false)
	finish(id, send(id, "channel", true).TurnID, "completed", true, false)
	if n, err := db.MessagesBadgeCount(ctx); err != nil || n != 1 {
		t.Fatalf("owner unread lost: %d, %v", n, err)
	}
}
