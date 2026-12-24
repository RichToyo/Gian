package pa_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestP1FinishGuardsAndDeadlineCancellation(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	scheduler := newStubDeadlineScheduler()
	engine.SetDeadlineScheduler(scheduler)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Parity", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "start", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}
	job, err := engine.OpenWork(ctx, bot.ID, "guarded", "verify finish")
	if err != nil {
		t.Fatal(err)
	}
	worker, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"},
		JobID:        job.ID, Title: "active worker", Spec: "work", Reason: "test",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, job.ID, "too soon", "succeeded"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("active Worker must block finish: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE pa_assignments SET status = 'completed' WHERE id = ?`, worker.AssignmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_events(id, bot_id, job_id, assignment_id, kind, turn_source, payload_json) VALUES(?, ?, ?, ?, 'worker.completed', 'dm', ?)`,
		"awaiting-event", bot.ID, job.ID, worker.AssignmentID, `{"awaiting_reply":true}`); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, job.ID, "still waiting", "succeeded"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("awaiting reply without follow-up must block finish: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events(id, bot_id, job_id, assignment_id, kind, turn_source, payload_json)
		VALUES ('expired', ?, ?, ?, 'deadline.scheduled', 'dm', '{"timer_id":"past","due_at":"2000-01-01T00:00:00Z"}')
	`, bot.ID, job.ID, worker.AssignmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, job.ID, "expired", "succeeded"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("expired deadline must not bypass a pending question: %v", err)
	}
	deadline, err := engine.ScheduleDeadline(ctx, bot.ID, pa.DeadlineRequest{
		JobID: job.ID, AssignmentID: worker.AssignmentID, DueAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339), Note: "reply follow-up",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, job.ID, "finished", "succeeded"); err != nil {
		t.Fatalf("finish with follow-up: %v", err)
	}
	if !scheduler.cancelled[deadline.TimerID] {
		t.Fatalf("finish did not cancel deadline %q", deadline.TimerID)
	}
}

func TestP1CancelJobEndpointStopsOnlyOwnedTurn(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	scheduler := newStubDeadlineScheduler()
	engine.SetDeadlineScheduler(scheduler)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Cancel", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "start", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}
	job, err := engine.OpenWork(ctx, bot.ID, "cancel", "stop worker")
	if err != nil {
		t.Fatal(err)
	}
	worker, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"}, JobID: job.ID, Title: "worker", Spec: "work", Reason: "test",
	})
	if err != nil {
		t.Fatal(err)
	}
	deadline, err := engine.ScheduleDeadline(ctx, bot.ID, pa.DeadlineRequest{JobID: job.ID, DueAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339), Note: "cancel me"})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/pa/jobs/"+job.ID+"/cancel", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("cancel status=%d body=%s", rec.Code, rec.Body.String())
	}
	var response struct {
		Job        pa.Job   `json:"job"`
		StopErrors []string `json:"stopErrors"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.Job.Status != "cancelled" || len(response.StopErrors) != 0 {
		t.Fatalf("unexpected cancel response: %+v", response)
	}
	var workerStatus string
	if err := db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE session_id = ?`, worker.SessionID).Scan(&workerStatus); err != nil {
		t.Fatal(err)
	}
	if workerStatus != "stopped" || !scheduler.cancelled[deadline.TimerID] {
		t.Fatalf("worker=%q deadline cancelled=%v", workerStatus, scheduler.cancelled[deadline.TimerID])
	}
	var botTurnStatus string
	if err := db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&botTurnStatus); err != nil {
		t.Fatal(err)
	}
	if botTurnStatus != "running" {
		t.Fatalf("cancel stopped the bot's own turn: %q", botTurnStatus)
	}
}

func TestP1SearchIncludesBotAndWorkerTranscripts(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Search", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	delivery, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "start", TurnSource: "dm"})
	if err != nil {
		t.Fatal(err)
	}
	job, err := engine.OpenWork(ctx, bot.ID, "search", "search transcripts")
	if err != nil {
		t.Fatal(err)
	}
	worker, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"}, JobID: job.ID, Title: "worker", Spec: "work", Reason: "test",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct{ id, sessionID, turnID, body string }{
		{"bot-doc", bot.SessionID, delivery.TurnID, "Unique bot transcript needle"},
		{"worker-doc", worker.SessionID, worker.DeliveryID, "Unique worker transcript needle"},
	} {
		turnID := row.turnID
		if row.id == "worker-doc" {
			if err := db.Reader().QueryRowContext(ctx, `SELECT turn_id FROM tool_deliveries WHERE id = ?`, worker.DeliveryID).Scan(&turnID); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := db.Writer().ExecContext(ctx, `INSERT INTO search_documents(document_id, kind, session_id, turn_id, title, body, normalized) VALUES(?, 'message', ?, ?, 'Transcript', ?, ?)`,
			row.id, row.sessionID, turnID, row.body, row.body); err != nil {
			t.Fatal(err)
		}
	}
	result, err := engine.Search(ctx, bot.ID, pa.SearchRequest{Query: "Unique", Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, hit := range result.Results {
		found[hit.Scope] = true
	}
	if !found["bot"] || !found["worker"] {
		t.Fatalf("missing bot or Worker transcript: %+v", result.Results)
	}
	channelOrigin := pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "other", Epoch: "epoch"}
	result, err = engine.Search(ctx, bot.ID, pa.SearchRequest{Query: "Unique", CallerScope: pa.SearchScopeChannel, CallerOrigin: &channelOrigin})
	if err != nil {
		t.Fatal(err)
	}
	chanFound := map[string]bool{}
	for _, hit := range result.Results {
		if hit.Source == "transcript" {
			chanFound[hit.Scope] = true
		}
	}
	if !chanFound["bot"] || !chanFound["worker"] {
		t.Fatalf("channel search should match DM scope and include bot/worker transcripts: %+v", result.Results)
	}
}
