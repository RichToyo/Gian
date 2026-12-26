package pa_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestHostE2E04_BotPaneActivityAndBotDetailContracts(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	evBus := bus.New()
	defer evBus.Close()

	fixedNow := time.Date(2026, 12, 14, 15, 0, 0, 0, time.UTC)
	clockFn := func() time.Time { return fixedNow }

	ws, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-botpane",
		Name: "BotPane WS",
		Path: dataDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	ag, err := db.Agents().Create(ctx, storage.Agent{
		ID:       "ag-botpane",
		Name:     "Kimi",
		PluginID: "kimi",
		Executor: "kimi",
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	paEng, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dataDir,
		Bus:     evBus,
		Clock:   clockFn,
	})
	if err != nil {
		t.Fatalf("new pa engine: %v", err)
	}
	schedEng, err := schedule.NewEngine(schedule.EngineOptions{
		DB:    db,
		Bus:   evBus,
		Clock: clockFn,
	})
	if err != nil {
		t.Fatalf("new schedule engine: %v", err)
	}
	paEng.SetDeadlineScheduler(schedEng)

	bot, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		Name:        "DeepOpsBot",
		AgentID:     ag.ID,
		WorkspaceID: ws.ID,
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}

	// Start an active DM turn so pa.work / pa.delegate / pa.ask / pa.deadline / pa.finish succeed.
	if _, err := paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "Run deep E2E orchestration",
		TurnSource: "dm",
	}); err != nil {
		t.Fatalf("send bot DM: %v", err)
	}

	// 1. Open a work item via pa.work.
	job, err := paEng.OpenWork(ctx, bot.ID, "Deep E2E Orchestration Job", "Verify BotPane contract")
	if err != nil {
		t.Fatalf("open work: %v", err)
	}

	// 2. Delegate an active worker under the work item.
	delegated, err := paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{
			Difficulty: "simple",
			AgentID:    ag.ID,
		},
		JobID:  job.ID,
		Title:  "DeepE2E Proof Worker",
		Spec:   "Write proof artifact",
		Reason: "Run proof",
	})
	if err != nil {
		t.Fatalf("delegate worker: %v", err)
	}

	// 3. Create a pending pa.ask.
	ask, err := paEng.AskOwner(ctx, bot.ID, pa.AskRequest{
		JobID:     job.ID,
		SessionID: delegated.SessionID,
		Question:  "Approve deployment?",
		Options:   []string{"Approve", "Reject"},
	})
	if err != nil {
		t.Fatalf("create ask: %v", err)
	}

	// 4. Register a one-shot deadline (pa.deadline -> BotDetail.followups).
	dueAt := fixedNow.Add(2 * time.Hour).Format(time.RFC3339)
	deadlineRes, err := paEng.ScheduleDeadline(ctx, bot.ID, pa.DeadlineRequest{
		JobID:        job.ID,
		AssignmentID: delegated.AssignmentID,
		DueAt:        dueAt,
		Note:         "DEEP_E2E_DEADLINE_NOTE",
	})
	if err != nil {
		t.Fatalf("schedule deadline: %v", err)
	}

	// 5. Register a recurring automation (schedule -> BotDetail.automations + activity.watching).
	autoSched, err := schedEng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: bot.SessionID,
		Target: &schedule.ScheduleTarget{
			Kind:  "bot",
			BotID: bot.ID,
		},
		Name:   "Nightly Digest",
		Prompt: "Summarize work",
		Trigger: schedule.ScheduleTrigger{
			Kind:       schedule.TriggerKindCron,
			Expression: "0 9 * * *",
		},
		Timezone: "UTC",
	})
	if err != nil {
		t.Fatalf("create recurring automation: %v", err)
	}

	// 6. Seed an active connector binding (pa_connectors -> activity.watching).
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_connectors (id, bot_id, name, description, wake, token_hash, credential_version)
		VALUES ('conn-1', ?, 'e2e-connector', 'Webhook trigger', 1, 'hash-conn-1', 'v1')
	`, bot.ID); err != nil {
		t.Fatalf("insert connector: %v", err)
	}

	mux := http.NewServeMux()
	paEng.RegisterRoutes(mux)

	// --- Verify GET /api/pa/bots/{id}/activity while work is open and ask is pending ---
	recAct := httptest.NewRecorder()
	mux.ServeHTTP(recAct, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/activity", nil))
	if recAct.Code != http.StatusOK {
		t.Fatalf("GET /activity status=%d body=%s", recAct.Code, recAct.Body.String())
	}
	var act pa.BotActivityView
	if err := json.Unmarshal(recAct.Body.Bytes(), &act); err != nil {
		t.Fatalf("unmarshal activity: %v", err)
	}
	if act.BotID != bot.ID {
		t.Fatalf("expected botId=%q, got %q", bot.ID, act.BotID)
	}
	if act.Activity != "needs_you" {
		t.Fatalf("expected activity='needs_you' with pending ask, got %q", act.Activity)
	}
	if act.Counts.Working != 1 || act.Counts.NeedsYou != 1 || act.Counts.Watching != 2 {
		t.Fatalf("unexpected counts: %+v (want working=1, needsYou=1, watching=2)", act.Counts)
	}
	if len(act.Working) != 1 || act.Working[0].ID != job.ID || act.Working[0].Title != job.Title {
		t.Fatalf("expected open job in activity.working, got %+v", act.Working)
	}
	if act.Working[0].State != "needs_you" || act.Working[0].Workers.Active != 1 || act.Working[0].Workers.Total != 1 || act.Working[0].OpenAsks != 1 {
		t.Fatalf("unexpected working task summary: %+v", act.Working[0])
	}
	if act.Working[0].StartedAt <= 0 || act.Working[0].UpdatedAt <= 0 || act.Working[0].FinishedAt != nil {
		t.Fatalf("unexpected working timestamps: started=%d updated=%d finished=%v", act.Working[0].StartedAt, act.Working[0].UpdatedAt, act.Working[0].FinishedAt)
	}
	if len(act.NeedsYou) != 1 || act.NeedsYou[0].ID != ask.AskID || act.NeedsYou[0].Kind != "ask" || act.NeedsYou[0].Title != "Approve deployment?" || len(act.NeedsYou[0].Options) != 2 {
		t.Fatalf("unexpected needsYou items: %+v", act.NeedsYou)
	}
	if len(act.Watching) != 2 {
		t.Fatalf("expected 2 watching items (1 automation + 1 connector, excluding deadline), got %+v", act.Watching)
	}
	if len(act.Done) != 0 {
		t.Fatalf("expected 0 done items before finish, got %+v", act.Done)
	}

	// --- Verify GET /api/pa/bots/{id} (BotDetail) ---
	recDet := httptest.NewRecorder()
	mux.ServeHTTP(recDet, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID, nil))
	if recDet.Code != http.StatusOK {
		t.Fatalf("GET /bots/{id} status=%d body=%s", recDet.Code, recDet.Body.String())
	}
	var detail pa.BotDetail
	if err := json.Unmarshal(recDet.Body.Bytes(), &detail); err != nil {
		t.Fatalf("unmarshal BotDetail: %v", err)
	}
	if len(detail.WorkItems) != 1 || detail.WorkItems[0].ID != job.ID {
		t.Fatalf("expected workItems populated on BotDetail, got %+v", detail.WorkItems)
	}
	if len(detail.Workers) != 1 || detail.Workers[0].Status != "active" {
		t.Fatalf("expected active worker normalized to status='active' on BotDetail, got %+v", detail.Workers)
	}
	if len(detail.Followups) != 1 || detail.Followups[0].ID != deadlineRes.TimerID || detail.Followups[0].Note != "DEEP_E2E_DEADLINE_NOTE" || detail.Followups[0].Status != "scheduled" || detail.Followups[0].DueAt <= 0 {
		t.Fatalf("expected deadline followup on BotDetail.followups, got %+v", detail.Followups)
	}
	if len(detail.Automations) != 1 || detail.Automations[0].ID != autoSched.ID || detail.Automations[0].Name != "Nightly Digest" {
		t.Fatalf("expected non-deadline automation on BotDetail.automations, got %+v", detail.Automations)
	}
	auto := detail.Automations[0]
	var trigger map[string]any
	if auto.CreatedBy != "owner" || auto.StatusReason != nil || json.Unmarshal(auto.Trigger, &trigger) != nil {
		t.Fatalf("invalid automation metadata: %+v", auto)
	}
	for _, field := range []string{"created_by", "status_reason"} {
		if _, found := trigger[field]; found {
			t.Fatalf("unexpected %s in public trigger", field)
		}
	}

	// --- Answer ask + finish work item -> verify activity.working empties and activity.done populates ---
	if _, err := paEng.AnswerAsk(ctx, bot.ID, ask.AskID, "Approve", ""); err != nil {
		t.Fatalf("answer ask: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE pa_assignments SET status = 'completed', updated_at = datetime('now') WHERE id = ?`, delegated.AssignmentID); err != nil {
		t.Fatalf("settle worker: %v", err)
	}
	if _, err := paEng.FinishWork(ctx, bot.ID, job.ID, "All verification steps succeeded", "succeeded"); err != nil {
		t.Fatalf("finish work: %v", err)
	}

	recActDone := httptest.NewRecorder()
	mux.ServeHTTP(recActDone, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/activity", nil))
	if recActDone.Code != http.StatusOK {
		t.Fatalf("GET /activity after finish status=%d body=%s", recActDone.Code, recActDone.Body.String())
	}
	var actDone pa.BotActivityView
	if err := json.Unmarshal(recActDone.Body.Bytes(), &actDone); err != nil {
		t.Fatalf("unmarshal post-finish activity: %v", err)
	}
	if len(actDone.NeedsYou) != 0 {
		t.Fatalf("expected 0 needsYou after answering ask, got %+v", actDone.NeedsYou)
	}
	if len(actDone.Working) != 0 {
		t.Fatalf("expected 0 working after pa.finish, got %+v", actDone.Working)
	}
	if len(actDone.Done) != 1 || actDone.Done[0].ID != job.ID || actDone.Done[0].State != "done" || actDone.Done[0].FinishedAt == nil || *actDone.Done[0].FinishedAt <= 0 {
		t.Fatalf("expected finished job in activity.done, got %+v", actDone.Done)
	}
	if actDone.Done[0].Outcome == nil || actDone.Done[0].Outcome.Summary != "All verification steps succeeded" {
		t.Fatalf("expected closing summary in activity.done[0].outcome, got %+v", actDone.Done[0].Outcome)
	}

	recDetDone := httptest.NewRecorder()
	mux.ServeHTTP(recDetDone, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID, nil))
	var detailDone pa.BotDetail
	if err := json.Unmarshal(recDetDone.Body.Bytes(), &detailDone); err != nil {
		t.Fatalf("unmarshal post-finish BotDetail: %v", err)
	}
	if len(detailDone.WorkItems) != 1 || detailDone.WorkItems[0].Outcome != "succeeded" || detailDone.WorkItems[0].Summary != "All verification steps succeeded" {
		t.Fatalf("expected outcome and summary in BotDetail.workItems, got %+v", detailDone.WorkItems)
	}
}
