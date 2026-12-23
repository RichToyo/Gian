package pa_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestFinishWorkAfterWorkerReply(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Supervisor", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	job, err := engine.OpenWork(ctx, bot.ID, "Worker reply", "Verify the answer")
	if err != nil {
		t.Fatal(err)
	}
	first, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		JobID:        job.ID, Title: "Reviewer", Spec: "Review the change", Reason: "Check the tests",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := engine.CompleteAssignment(ctx, first.AssignmentID, "completed", "Should I run the tests?"); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, job.ID, "Too soon", "succeeded"); !errors.Is(err, pa.ErrConflict) || !strings.Contains(err.Error(), "waits for a reply") {
		t.Fatalf("expected a pending question, got %v", err)
	}
	driver := pa.NewSQLiteSessionDriver(db)
	for _, id := range []string{first.SessionID, bot.SessionID} {
		if _, err := driver.CompleteActiveTurn(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	worker, err := db.Sessions().Get(ctx, first.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.SendWorkerFollowup(ctx, bot.SessionID, worker, pa.SendMessageRequest{Text: "Yes, run them."}); err != nil {
		t.Fatal(err)
	}
	next, err := engine.GetAssignmentBySessionID(ctx, worker.ID)
	if err != nil || next.JobID != job.ID || next.ID == first.AssignmentID {
		t.Fatalf("expected a new assignment for the same job: %+v, %v", next, err)
	}
	if _, _, err := engine.CompleteAssignment(ctx, next.ID, "completed", "All tests passed."); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, job.ID, "Reviewed", "succeeded"); err != nil {
		t.Fatalf("answered question must not block finish: %v", err)
	}
}

func TestFinishWorkUsesLatestCompletion(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Supervisor", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	job, err := engine.OpenWork(ctx, bot.ID, "Completion history", "Check event ordering")
	if err != nil {
		t.Fatal(err)
	}
	worker, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		JobID:        job.ID, Title: "Reviewer", Spec: "Review", Reason: "Check the tests",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := engine.CompleteAssignment(ctx, worker.AssignmentID, "completed", "Review complete."); err != nil {
		t.Fatal(err)
	}
	for i, payload := range []string{`{"awaitingReply":true}`, `{}`} {
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO pa_events(id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at)
			VALUES (?, ?, ?, ?, 'worker.completed', 'dm', ?, '2099-01-01T00:00:00Z')
		`, i, bot.ID, job.ID, worker.AssignmentID, payload); err != nil {
			t.Fatal(err)
		}
		_, err := engine.FinishWork(ctx, bot.ID, job.ID, "Reviewed", "succeeded")
		if (i == 0 && !errors.Is(err, pa.ErrConflict)) || (i == 1 && err != nil) {
			t.Fatalf("unexpected finish result for latest payload %s: %v", payload, err)
		}
	}
}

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
