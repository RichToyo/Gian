package session

import (
	"context"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestSessionSpawnedChildQuietCompletionPreservesOwnerApprovalAlerts(t *testing.T) {
	ctx := context.Background()
	mgr, db, events, _, _ := newTestSessionEnv(t, "")
	attCh, unsubAtt := events.Subscribe("attention", 32)
	defer unsubAtt()

	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "Main", Path: t.TempDir()})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	parentName := "Parent coding session"
	parent, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &wsRec.ID,
		Executor:    "codex",
		Name:        &parentName,
		SessionType: "coding",
	})
	if err != nil {
		t.Fatalf("create parent session: %v", err)
	}

	// Simulate a child session spawned by another internal session via MCP session.create.
	childKind := "internal_session"
	childName := "Child helper session"
	child, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID:        &wsRec.ID,
		Executor:           "codex",
		Name:               &childName,
		SessionType:        "coding",
		QuietForOwner:      true,
		CreatedByActorKind: &childKind,
		CreatedByActorID:   &parent.ID,
	})
	if err != nil {
		t.Fatalf("create child session: %v", err)
	}

	// 1. Pending approval on the quiet session-spawned child MUST still notify the Owner.
	if _, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: child.ID,
		Text:      "approval:1",
		Busy:      "fail",
	}); err != nil {
		t.Fatalf("send approval turn to child: %v", err)
	}

	var approvalMsg ws.SessionAttentionMessage
	select {
	case ev := <-attCh:
		var ok bool
		approvalMsg, ok = ev.Payload.(ws.SessionAttentionMessage)
		if !ok {
			t.Fatalf("unexpected attention payload: %T %+v", ev.Payload, ev.Payload)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for Owner approval attention from session-spawned child")
	}
	if approvalMsg.SessionID != child.ID || approvalMsg.Event != "approval_needed" || approvalMsg.InboxRef == nil || approvalMsg.Validate() != nil {
		t.Fatalf("unexpected approval attention message: %+v", approvalMsg)
	}

	var inboxStatus string
	var inboxUnread int
	if err := db.Reader().QueryRowContext(ctx, `SELECT status, unread FROM inbox_items WHERE id = 'approval:inter-1'`).Scan(&inboxStatus, &inboxUnread); err != nil {
		t.Fatalf("expected owner inbox item for child approval: %v", err)
	}
	if inboxStatus != "pending" || inboxUnread != 1 {
		t.Fatalf("unexpected child approval inbox state: status=%q unread=%d", inboxStatus, inboxUnread)
	}

	pendingItems, _, err := mgr.PendingItems(ctx, 20)
	if err != nil {
		t.Fatalf("PendingItems: %v", err)
	}
	foundChildApproval := false
	for _, item := range pendingItems {
		if item.SessionID == child.ID && item.Reason == "approval" {
			foundChildApproval = true
		}
	}
	if !foundChildApproval {
		t.Fatalf("expected session-spawned child pending approval in PendingItems, got %+v", pendingItems)
	}

	// Owner answers the approval; inbox item closes and menubar item disappears.
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:     child.ID,
		InteractionID: "inter-1",
		Decision:      "allow_once",
		ResolvedBy:    "user",
	}); err != nil {
		t.Fatalf("RespondInteraction on child approval: %v", err)
	}
	if err := db.Reader().QueryRowContext(ctx, `SELECT status, unread FROM inbox_items WHERE id = 'approval:inter-1'`).Scan(&inboxStatus, &inboxUnread); err != nil {
		t.Fatalf("read resolved inbox item: %v", err)
	}
	if inboxStatus != "resolved" || inboxUnread != 0 {
		t.Fatalf("expected resolved inbox item, got status=%q unread=%d", inboxStatus, inboxUnread)
	}

	// Wait for the approval turn to finish cleanly after Owner answered inter-1, and verify it completed quietly.
	deadline := time.Now().Add(10 * time.Second)
	for {
		s, gErr := mgr.GetSession(ctx, child.ID)
		if gErr == nil && s.Status == "done" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for child approval turn to finish; last status=%v err=%v", s.Status, gErr)
		}
		time.Sleep(10 * time.Millisecond)
	}
	childAfterApprovalTurn, err := mgr.GetSession(ctx, child.ID)
	if err != nil {
		t.Fatalf("get child after approval turn: %v", err)
	}
	if childAfterApprovalTurn.Unread {
		t.Fatalf("expected child unread=false after approval turn completion")
	}
	select {
	case ev := <-attCh:
		t.Fatalf("expected no completion attention after child approval turn, got %+v", ev.Payload)
	default:
	}

	// Start a held turn to verify question alerts and explicit quiet completion.
	heldTurn, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: child.ID,
		Text:      "hold:question",
		Busy:      "fail",
	})
	if err != nil {
		t.Fatalf("send held turn to child: %v", err)
	}
	childCur, err := mgr.GetSession(ctx, child.ID)
	if err != nil {
		t.Fatalf("get child session: %v", err)
	}
	inserted, err := mgr.handleInteractionRequested(ctx, childCur, &proxy.Notification{SessionID: child.ID, TurnID: heldTurn.TurnID}, proxy.InteractionRequestedData{
		InteractionID: "child-q-1",
		Title:         "Confirm path",
		Description:   "Which target directory?",
		Presentation:  proxy.InteractionPresentation{Kind: "question"},
		Actions:       []proxy.InteractionAction{{ID: "answer", Label: "Answer"}},
	}, NewInteractionKindRegistry())
	if err != nil || !inserted {
		t.Fatalf("handleInteractionRequested question failed: inserted=%v err=%v", inserted, err)
	}
	select {
	case ev := <-attCh:
		qMsg := ev.Payload.(ws.SessionAttentionMessage)
		if qMsg.SessionID != child.ID || qMsg.Event != "answer_needed" {
			t.Fatalf("unexpected question attention: %+v", qMsg)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("missing Owner question attention for session-spawned child")
	}

	// 2. Completing the child session turn MUST stay quiet (no completion notification, unread=0, badge=0).
	if err := mgr.finishTurnTransaction(ctx, child.ID, heldTurn.TurnID, "completed", "completed", ""); err != nil {
		t.Fatalf("finish child turn completed: %v", err)
	}
	childAfterDone, err := mgr.GetSession(ctx, child.ID)
	if err != nil {
		t.Fatalf("get child after completion: %v", err)
	}
	if childAfterDone.Unread {
		t.Fatalf("expected session-spawned child unread=false after completion")
	}
	select {
	case ev := <-attCh:
		t.Fatalf("expected no completion attention for session-spawned child, got %+v", ev.Payload)
	default:
	}
	if badge, err := db.MessagesBadgeCount(ctx); err != nil || badge != 0 {
		t.Fatalf("expected Dock badge count 0 after child completion, got %d err=%v", badge, err)
	}
	if todos, _, err := mgr.PendingItems(ctx, 20); err != nil || len(todos) != 0 {
		t.Fatalf("expected empty PendingItems after child completion, got %+v err=%v", todos, err)
	}

	// Failing a turn on the child session also stays quiet.
	failTurn, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: child.ID,
		Text:      "hold:fail",
		Busy:      "fail",
	})
	if err != nil {
		t.Fatalf("send second child turn: %v", err)
	}
	if err := mgr.finishTurnTransaction(ctx, child.ID, failTurn.TurnID, "failed", "other", "child error"); err != nil {
		t.Fatalf("finish child turn failed: %v", err)
	}
	childAfterFail, err := mgr.GetSession(ctx, child.ID)
	if err != nil {
		t.Fatalf("get child after failure: %v", err)
	}
	if childAfterFail.Unread {
		t.Fatalf("expected session-spawned child unread=false after failure")
	}
	select {
	case ev := <-attCh:
		t.Fatalf("expected no failure attention for session-spawned child, got %+v", ev.Payload)
	default:
	}
	if badge, err := db.MessagesBadgeCount(ctx); err != nil || badge != 0 {
		t.Fatalf("expected Dock badge count 0 after child failure, got %d err=%v", badge, err)
	}

	// 3. Normal visible user session MUST retain normal completion notification and Dock badge count.
	visibleTurn, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: parent.ID,
		Text:      "hold:visible",
		Busy:      "fail",
	})
	if err != nil {
		t.Fatalf("send turn to visible parent session: %v", err)
	}
	if err := mgr.finishTurnTransaction(ctx, parent.ID, visibleTurn.TurnID, "completed", "completed", ""); err != nil {
		t.Fatalf("finish visible parent turn: %v", err)
	}
	parentAfterDone, err := mgr.GetSession(ctx, parent.ID)
	if err != nil {
		t.Fatalf("get visible parent after completion: %v", err)
	}
	if !parentAfterDone.Unread {
		t.Fatalf("expected visible user session unread=true after completion")
	}
	select {
	case ev := <-attCh:
		msg := ev.Payload.(ws.SessionAttentionMessage)
		if msg.SessionID != parent.ID || msg.Event != "turn_complete" || msg.Validate() != nil {
			t.Fatalf("unexpected visible completion attention: %+v", msg)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("missing completion attention for normal visible user session")
	}
	if badge, err := db.MessagesBadgeCount(ctx); err != nil || badge != 1 {
		t.Fatalf("expected Dock badge count 1 for normal visible user session, got %d err=%v", badge, err)
	}
	todos, _, err := mgr.PendingItems(ctx, 20)
	if err != nil || len(todos) != 1 || todos[0].SessionID != parent.ID || todos[0].Reason != "unread" {
		t.Fatalf("expected visible session unread in PendingItems, got %+v err=%v", todos, err)
	}
}
