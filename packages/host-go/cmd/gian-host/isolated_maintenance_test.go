package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestNightlyMemoryReviewRunsInIsolatedMaintenanceSessionWithoutPollutingPrimary(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	evBus := bus.New()
	defer evBus.Close()
	var clockMu sync.Mutex
	curTime := time.Date(2026, 12, 30, 2, 59, 30, 0, time.UTC)
	clockFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}

	paEng, err := pa.NewEngine(pa.EngineOptions{
		DB:      store,
		DataDir: dataDir,
		Bus:     evBus,
		Clock:   clockFn,
	})
	if err != nil {
		t.Fatalf("new pa engine: %v", err)
	}

	adapter := &scheduleTriggerAdapter{pa: paEng, store: store}
	schedEng, err := schedule.NewEngine(schedule.EngineOptions{
		DB:         store,
		Bus:        evBus,
		Dispatcher: adapter,
		Clock:      clockFn,
	})
	if err != nil {
		t.Fatalf("new schedule engine: %v", err)
	}
	paEng.SetMemoryReviewScheduler(&memoryReviewScheduler{schedules: schedEng})

	bot, err := paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "IsolatedReviewBot"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}

	// 1. Default EnsureMemoryReviewSchedule creates the 03:00 schedule with isolated_session=true.
	reviewSchedID, err := paEng.EnsureMemoryReviewSchedule(ctx, bot.ID)
	if err != nil {
		t.Fatalf("EnsureMemoryReviewSchedule: %v", err)
	}
	reviewSched, err := schedEng.Get(ctx, reviewSchedID)
	if err != nil {
		t.Fatalf("get review schedule: %v", err)
	}
	if !reviewSched.IsolatedSession {
		t.Fatalf("expected nightly memory review schedule isolated_session=true by default, got %+v", reviewSched)
	}
	if !strings.Contains(reviewSched.Prompt, "[Gian memory review]") {
		t.Fatalf("unexpected review prompt: %q", reviewSched.Prompt)
	}

	// 2. Advance wall-clock past 03:00 UTC and tick scheduler.
	clockMu.Lock()
	curTime = curTime.Add(45 * time.Second)
	clockMu.Unlock()

	summary, err := schedEng.Tick(ctx)
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if summary.FiredRuns != 1 || summary.FailedRuns != 0 {
		t.Fatalf("expected 1 fired run, got %+v", summary)
	}

	runs, _, err := schedEng.ListRuns(ctx, reviewSchedID, "", 10)
	if err != nil || len(runs) != 1 {
		t.Fatalf("list runs: len=%d err=%v", len(runs), err)
	}
	run := runs[0]
	if run.Status != "succeeded" {
		t.Fatalf("expected succeeded run, got %+v", run)
	}
	if run.ExecutionMode != "isolated_session" {
		t.Fatalf("expected execution_mode=isolated_session, got %q", run.ExecutionMode)
	}
	if run.TargetSessionID == nil || *run.TargetSessionID == "" {
		t.Fatalf("expected non-empty target_session_id on isolated run, got %+v", run)
	}
	maintSessID := *run.TargetSessionID
	if maintSessID == bot.SessionID {
		t.Fatalf("isolated review ran inside primary session %q instead of dedicated maintenance session", bot.SessionID)
	}

	// 3. Primary PA session MUST have 0 turns, 0 events, and 0 queued items!
	var primaryTurns, primaryQueue int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&primaryTurns); err != nil {
		t.Fatal(err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&primaryQueue); err != nil {
		t.Fatal(err)
	}
	if primaryTurns != 0 || primaryQueue != 0 {
		t.Fatalf("primary PA session polluted by isolated maintenance: turns=%d queue=%d", primaryTurns, primaryQueue)
	}

	// 4. Dedicated maintenance session is hidden, owned by bot, and has the review turn + audit event.
	var maintTurns, maintHidden int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, maintSessID).Scan(&maintTurns); err != nil {
		t.Fatal(err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT hidden FROM sessions WHERE id = ?`, maintSessID).Scan(&maintHidden); err != nil {
		t.Fatal(err)
	}
	if maintTurns != 1 || maintHidden != 1 {
		t.Fatalf("expected 1 turn and hidden=1 on maintenance session, got turns=%d hidden=%d", maintTurns, maintHidden)
	}
	var auditCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_events WHERE bot_id = ? AND kind = 'bot.maintenance_message'`, bot.ID).Scan(&auditCount); err != nil {
		t.Fatal(err)
	}
	if auditCount != 1 {
		t.Fatalf("expected 1 bot.maintenance_message audit event, got %d", auditCount)
	}

	// 5. Maintenance session credential resolves as RolePABot for this bot with verified turn origin.
	creds := mcp.NewCredentialStore(store, paEng, clockFn)
	opts, err := creds.HostSessionOptions(ctx, maintSessID)
	if err != nil {
		t.Fatalf("HostSessionOptions for maintenance session: %v", err)
	}
	if opts.Role != mcp.RolePABot || opts.BotID != bot.ID {
		t.Fatalf("expected RolePABot for bot %q, got %+v", bot.ID, opts)
	}
	if _, verified, err := paEng.VerifiedSessionTurnOrigin(ctx, bot.ID, maintSessID); err != nil || !verified {
		t.Fatalf("expected verified maintenance turn origin, got verified=%v err=%v", verified, err)
	}

	// 6. Normal scheduled tasks (isolated_session=false) still execute on primary session cleanly.
	normalSched, err := schedEng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: bot.SessionID,
		Target:           &schedule.ScheduleTarget{Kind: "bot", BotID: bot.ID},
		Name:             "Normal bound schedule",
		Prompt:           "Check daily status",
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 9 * * *"},
		Timezone:         "UTC",
		IsolatedSession:  false,
	})
	if err != nil {
		t.Fatalf("create normal schedule: %v", err)
	}
	normalRun, err := schedEng.RunNow(ctx, normalSched.ID)
	if err != nil {
		t.Fatalf("run_now normal schedule: %v", err)
	}
	if normalRun.Status != "succeeded" || normalRun.ExecutionMode != "bound_session" {
		t.Fatalf("expected normal run bound_session/succeeded, got %+v", normalRun)
	}
	if normalRun.TargetSessionID == nil || *normalRun.TargetSessionID != bot.SessionID {
		t.Fatalf("expected normal schedule to target primary session %q, got %v", bot.SessionID, normalRun.TargetSessionID)
	}

	// 7. Config toggle pa.memory_review.isolated_session=false cleanly opts out for new bots.
	if err := store.Settings().SetRaw(ctx, "pa.memory_review.isolated_session", "false"); err != nil {
		t.Fatal(err)
	}
	botOptOut, err := paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "OptOutReviewBot"})
	if err != nil {
		t.Fatal(err)
	}
	optOutID, err := paEng.EnsureMemoryReviewSchedule(ctx, botOptOut.ID)
	if err != nil {
		t.Fatal(err)
	}
	optOutSched, err := schedEng.Get(ctx, optOutID)
	if err != nil {
		t.Fatal(err)
	}
	if optOutSched.IsolatedSession {
		t.Fatalf("expected isolated_session=false when config toggle is disabled, got %+v", optOutSched)
	}
}

func TestMaintenanceSessionHiddenFirstWSFrameAndRESTVisibility(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	evBus := bus.New()
	defer evBus.Close()
	createdCh, unsubCreated := evBus.Subscribe("session:created", 16)
	defer unsubCreated()
	updatedCh, unsubUpdated := evBus.Subscribe("session:updated", 16)
	defer unsubUpdated()

	sessMgr, err := session.NewManager(ctx, session.ManagerOptions{DB: store, Bus: evBus})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer sessMgr.Close(ctx)

	paEng, err := pa.NewEngine(pa.EngineOptions{
		DB:      store,
		DataDir: dataDir,
		Bus:     evBus,
		Sessions: &sessionManagerPADriver{
			sessMgr:  sessMgr,
			fallback: pa.NewSQLiteSessionDriver(store),
		},
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	if _, err := store.Agents().Create(ctx, storage.Agent{
		ID:       "agent-codex",
		Name:     "Codex",
		PluginID: "codex",
		Executor: "codex",
		Enabled:  true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}

	bot, err := paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "HiddenWireBot", AgentID: "agent-codex"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// Drain any session:created frame emitted for the bot's primary session.
drainPrimary:
	for {
		select {
		case <-createdCh:
		default:
			break drainPrimary
		}
	}

	maintSessID, err := paEng.EnsureMaintenanceSession(ctx, bot.ID)
	if err != nil {
		t.Fatalf("EnsureMaintenanceSession: %v", err)
	}

	// The VERY FIRST session:created frame for maintSessID MUST carry "hidden": true.
	select {
	case ev := <-createdCh:
		raw, err := json.Marshal(ev.Payload)
		if err != nil {
			t.Fatalf("marshal session:created: %v", err)
		}
		var frame struct {
			Type    string         `json:"type"`
			Session map[string]any `json:"session"`
		}
		if err := json.Unmarshal(raw, &frame); err != nil {
			t.Fatalf("unmarshal session:created: %v", err)
		}
		if frame.Type != "session:created" || frame.Session["id"] != maintSessID {
			t.Fatalf("unexpected first session:created frame: %s", string(raw))
		}
		if hidden, ok := frame.Session["hidden"].(bool); !ok || !hidden {
			t.Fatalf("first session:created frame lacked hidden=true (race not fixed): %s", string(raw))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for maintenance session:created frame")
	}

	// Patching the maintenance session emits session:updated with "hidden": true preserved.
	renamed := "HiddenWireBot (Maintenance Renamed)"
	if _, err := sessMgr.PatchSession(ctx, maintSessID, session.SessionPatch{Name: &renamed}); err != nil {
		t.Fatalf("PatchSession maintenance: %v", err)
	}
	select {
	case ev := <-updatedCh:
		raw, _ := json.Marshal(ev.Payload)
		var frame struct {
			Session map[string]any `json:"session"`
		}
		_ = json.Unmarshal(raw, &frame)
		if hidden, ok := frame.Session["hidden"].(bool); !ok || !hidden {
			t.Fatalf("session:updated lost hidden=true: %s", string(raw))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for maintenance session:updated frame")
	}

	// GET /api/sessions keeps the hidden maintenance session with "hidden": true and omits "hidden" on primary.
	mux := http.NewServeMux()
	sessMgr.RegisterRoutes(mux)

	listRec := httptest.NewRecorder()
	mux.ServeHTTP(listRec, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	if listRec.Code != http.StatusOK {
		t.Fatalf("GET /api/sessions status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var sessionsList []map[string]any
	if err := json.Unmarshal(listRec.Body.Bytes(), &sessionsList); err != nil {
		t.Fatalf("decode GET /api/sessions: %v", err)
	}
	byID := make(map[string]map[string]any, len(sessionsList))
	for _, s := range sessionsList {
		byID[s["id"].(string)] = s
	}
	if got, ok := byID[maintSessID]["hidden"].(bool); !ok || !got {
		t.Fatalf("GET /api/sessions missing hidden=true on maintenance session: %v", byID[maintSessID])
	}
	if _, exists := byID[bot.SessionID]["hidden"]; exists {
		t.Fatalf("GET /api/sessions must omit hidden on primary session: %v", byID[bot.SessionID])
	}

	// GET /api/sessions/{id} returns hidden=true for maintenance and omits hidden for primary.
	for id, wantHidden := range map[string]bool{
		maintSessID:   true,
		bot.SessionID: false,
	} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/sessions/%s status=%d body=%s", id, rec.Code, rec.Body.String())
		}
		var obj map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &obj); err != nil {
			t.Fatalf("decode session %s: %v", id, err)
		}
		got, exists := obj["hidden"]
		if wantHidden && (exists != true || got != true) {
			t.Fatalf("GET /api/sessions/%s expected hidden=true, got %v", id, obj)
		}
		if !wantHidden && exists {
			t.Fatalf("GET /api/sessions/%s expected hidden omitted, got %v", id, obj)
		}
	}
}
