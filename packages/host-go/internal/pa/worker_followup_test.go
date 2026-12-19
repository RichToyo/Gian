package pa_test

import (
	"context"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestWorkerFollowupKeepsRoutingToOwningBot(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Follow-up supervisor", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	delegated, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Two-turn worker",
		Spec:         "Complete the first turn",
		RootID:       "root-first",
		Reason:       "Exercise follow-up routing",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := engine.CompleteAssignment(ctx, delegated.AssignmentID, "completed", "First turn done"); err != nil {
		t.Fatal(err)
	}
	var firstInput string
	if err := db.Reader().QueryRowContext(ctx, `SELECT input_json FROM turns WHERE session_id=? AND status='running'`, bot.SessionID).Scan(&firstInput); err != nil || !strings.Contains(firstInput, "root_id: root-first") {
		t.Fatalf("completion route: %s %v", firstInput, err)
	}
	if _, err := pa.NewSQLiteSessionDriver(db).CompleteActiveTurn(ctx, delegated.SessionID); err != nil {
		t.Fatal(err)
	}
	worker, err := db.Sessions().Get(ctx, delegated.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	delivery, err := engine.SendWorkerFollowup(ctx, bot.SessionID, worker, pa.SendMessageRequest{Text: "Continue with turn two"})
	if err != nil {
		t.Fatal(err)
	}
	followup, err := engine.GetAssignmentBySessionID(ctx, worker.ID)
	if err != nil {
		t.Fatal(err)
	}
	if followup.ID == delegated.AssignmentID || followup.Status != "running" {
		t.Fatalf("expected a new running follow-up assignment, got %+v", followup)
	}
	if delivery.TurnNumber != 2 {
		t.Fatalf("expected turn 2, got %+v", delivery)
	}
	routed, err := engine.RouteWorkerInteraction(ctx, pa.WorkerInteractionRequest{
		SessionID: worker.ID, InteractionID: "turn-two-approval", Kind: "approval", Description: "Allow the next command",
	})
	if err != nil || !routed {
		t.Fatalf("turn 2 approval was not routed: routed=%v err=%v", routed, err)
	}
	routed, err = engine.RouteWorkerInteraction(ctx, pa.WorkerInteractionRequest{
		SessionID: worker.ID, InteractionID: "turn-two-approval", Kind: "approval", Description: "Allow the next command",
	})
	if err != nil || !routed {
		t.Fatalf("idempotent routing failed: routed=%v err=%v", routed, err)
	}
	var approvalEvents int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_events WHERE assignment_id = ? AND kind = 'worker.approval'`, followup.ID).Scan(&approvalEvents); err != nil {
		t.Fatal(err)
	}
	if approvalEvents != 1 {
		t.Fatalf("expected one worker.approval event, got %d", approvalEvents)
	}
	_, completionEvent, err := engine.CompleteAssignment(ctx, followup.ID, "completed", "Second turn done")
	if err != nil {
		t.Fatal(err)
	}
	var kind, botID string
	if err := db.Reader().QueryRowContext(ctx, `SELECT kind, bot_id FROM pa_events WHERE id = ?`, completionEvent).Scan(&kind, &botID); err != nil {
		t.Fatal(err)
	}
	if kind != "worker.completed" || botID != bot.ID {
		t.Fatalf("completion routed incorrectly: kind=%q bot=%q", kind, botID)
	}
	if _, err := pa.NewSQLiteSessionDriver(db).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatal(err)
	}
	var botTurnInput string
	if err := db.Reader().QueryRowContext(ctx, `SELECT input_json FROM turns WHERE session_id=? AND status='running'`, bot.SessionID).Scan(&botTurnInput); err != nil || !strings.Contains(botTurnInput, "worker.approval") {
		t.Fatalf("expected separate approval turn: %s %v", botTurnInput, err)
	}
	if _, err := pa.NewSQLiteSessionDriver(db).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatal(err)
	}
	if err := db.Reader().QueryRowContext(ctx, `SELECT input_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1`, bot.SessionID).Scan(&botTurnInput); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(botTurnInput, "Second turn done") {
		t.Fatalf("owning bot did not receive turn 2 completion: %s", botTurnInput)
	}
}
