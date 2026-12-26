package schedule_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock(t time.Time) *fakeClock { return &fakeClock{now: t.UTC()} }
func (c *fakeClock) Now() time.Time       { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

type recordingDispatcher struct {
	mu          sync.Mutex
	dispatched  []string
	failNext    bool
	returnEmpty bool
}

func (d *recordingDispatcher) DispatchSchedule(_ context.Context, sched schedule.Schedule, run schedule.ScheduleRun) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.failNext {
		d.failNext = false
		return "", errors.New("simulated dispatch error")
	}
	if d.returnEmpty {
		d.returnEmpty = false
		return "", nil
	}
	d.dispatched = append(d.dispatched, sched.ID+":"+run.ID)
	if run.DeliveryID != "" {
		return run.DeliveryID, nil
	}
	return "deliv-" + run.ID, nil
}

func (d *recordingDispatcher) Count() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.dispatched)
}

func setupScheduleEnv(t *testing.T, start time.Time) (*schedule.Engine, *sqlite.DB, *fakeClock, *recordingDispatcher) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	evBus := bus.New()
	t.Cleanup(evBus.Close)

	clk := newFakeClock(start)
	disp := &recordingDispatcher{}
	eng, err := schedule.NewEngine(schedule.EngineOptions{
		DB:                 db,
		Bus:                evBus,
		Dispatcher:         disp,
		Clock:              clk.Now,
		MisfireGraceWindow: 60 * time.Second,
		TickInterval:       10 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("new schedule engine: %v", err)
	}
	return eng, db, clk, disp
}

func TestCronTimezonesVixieSemanticsStepOverflowAndPaceGuard(t *testing.T) {
	// 2026-12-13 is a Sunday (00:30 UTC == 08:30 Asia/Shanghai).
	start := time.Date(2026, 12, 13, 0, 30, 0, 0, time.UTC)
	eng, _, _, _ := setupScheduleEnv(t, start)

	// Timezone evaluation across Asia/Shanghai.
	prev, err := eng.Preview(schedule.PreviewRequest{
		Trigger:  schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 9 * * *"},
		Timezone: "Asia/Shanghai",
		After:    start.Format(time.RFC3339),
		Limit:    3,
	})
	if err != nil || len(prev.Occurrences) != 3 || prev.Occurrences[0] != "2026-12-13T09:00:00+08:00" {
		t.Fatalf("Preview Asia/Shanghai failed: %+v err=%v", prev, err)
	}

	// P2-5: Vixie wildcard-step day semantics: `0 9 */1 * 1` MUST match Monday ONLY, NOT Sunday!
	expr, err := schedule.ParseCron("0 9 */1 * 1")
	if err != nil {
		t.Fatalf("ParseCron 0 9 */1 * 1: %v", err)
	}
	next, err := expr.Next(start, time.UTC)
	if err != nil {
		t.Fatalf("expr.Next: %v", err)
	}
	if next.Weekday() != time.Monday || next.Day() != 14 {
		t.Fatalf("P2-5: expected Monday 2026-12-14 for `0 9 */1 * 1`, got %v (%s)", next, next.Weekday())
	}

	// P2-5: Century leap-year gap (2096-03-01 -> 2104-02-29 = 8 years) MUST succeed!
	feb29, err := schedule.ParseCron("0 0 29 2 *")
	if err != nil {
		t.Fatalf("ParseCron feb29: %v", err)
	}
	centuryStart := time.Date(2096, 3, 1, 0, 0, 0, 0, time.UTC)
	nextLeap, err := feb29.Next(centuryStart, time.UTC)
	if err != nil || nextLeap.Year() != 2104 || nextLeap.Month() != time.February || nextLeap.Day() != 29 {
		t.Fatalf("P2-5: expected 2104-02-29 across century leap gap, got %v err=%v", nextLeap, err)
	}

	// P2-5: Named weekdays/months MUST be rejected matching TS trigger.ts.
	for _, named := range []string{"0 9 * * MON-FRI", "0 9 1 JAN *", "0 9 ? * 1"} {
		if _, err := schedule.ParseCron(named); !errors.Is(err, schedule.ErrInvalidArgument) {
			t.Fatalf("P2-5: expected ErrInvalidArgument for %q, got %v", named, err)
		}
	}

	// P1-18: Huge cron step MUST NOT panic or integer-overflow.
	for _, huge := range []string{"*/9223372036854775807 * * * *", "0/999999999 * * * *", "*/0 * * * *"} {
		if _, err := schedule.ParseCron(huge); !errors.Is(err, schedule.ErrInvalidArgument) {
			t.Fatalf("P1-18: expected ErrInvalidArgument for huge/zero step %q, got %v", huge, err)
		}
	}

	// P1-14: Overly frequent cron (< 5 min) and interval (< 300000 ms or missing anchor_at) MUST be rejected.
	if _, err := eng.Preview(schedule.PreviewRequest{
		Trigger: schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "*/2 * * * *"}, Timezone: "UTC",
	}); !errors.Is(err, schedule.ErrIntervalTooFrequent) {
		t.Fatalf("P1-14: expected ErrIntervalTooFrequent for */2 cron, got %v", err)
	}
	if _, err := eng.Preview(schedule.PreviewRequest{
		Trigger: schedule.ScheduleTrigger{Kind: schedule.TriggerKindInterval, EveryMs: 60000, AnchorAt: start.Format(time.RFC3339)}, Timezone: "UTC",
	}); !errors.Is(err, schedule.ErrIntervalTooFrequent) {
		t.Fatalf("P1-14: expected ErrIntervalTooFrequent for <5m interval, got %v", err)
	}
	if _, err := eng.Preview(schedule.PreviewRequest{
		Trigger: schedule.ScheduleTrigger{Kind: schedule.TriggerKindInterval, EveryMs: 300000}, Timezone: "UTC",
	}); !errors.Is(err, schedule.ErrInvalidArgument) {
		t.Fatalf("P1-14: expected ErrInvalidArgument when interval anchor_at missing, got %v", err)
	}
}

func TestP115ConcurrentTicksSingleFireAndMisfirePolicies(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	eng, _, clk, disp := setupScheduleEnv(t, start)

	// Canonical TS fields: once.at and interval.every_ms + anchor_at (P1-14).
	onceSched, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		Name:          "One Shot",
		Prompt:        "Send release ping",
		Trigger:       schedule.ScheduleTrigger{Kind: schedule.TriggerKindOnce, At: start.Add(5 * time.Minute).Format(time.RFC3339)},
		Timezone:      "UTC",
		MisfirePolicy: schedule.MisfireRunOnce,
	})
	if err != nil {
		t.Fatalf("create once: %v", err)
	}
	skipSched, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		Name:          "Skip Misfire",
		Prompt:        "Poll every 5m",
		Trigger:       schedule.ScheduleTrigger{Kind: schedule.TriggerKindInterval, EveryMs: 300000, AnchorAt: start.Format(time.RFC3339)},
		Timezone:      "UTC",
		MisfirePolicy: schedule.MisfireSkip,
	})
	if err != nil {
		t.Fatalf("create skip interval: %v", err)
	}
	runOnceSched, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		Name:          "RunOnce Misfire",
		Prompt:        "Digest every 5m",
		Trigger:       schedule.ScheduleTrigger{Kind: schedule.TriggerKindInterval, EveryMs: 300000, AnchorAt: start.Format(time.RFC3339)},
		Timezone:      "UTC",
		MisfirePolicy: schedule.MisfireRunOnce,
	})
	if err != nil {
		t.Fatalf("create run_once interval: %v", err)
	}

	// Jump clock ahead 22m and fire 8 CONCURRENT Tick() calls (P1-15 race probe!).
	clk.Advance(22 * time.Minute)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = eng.Tick(ctx)
		}()
	}
	wg.Wait()

	// Exactly 2 dispatches total (1 for onceSched, 1 for runOnceSched; skipSched skipped).
	if disp.Count() != 2 {
		t.Fatalf("P1-15: concurrent ticks double-fired! expected 2 total dispatches, got %d", disp.Count())
	}
	onceRuns, _, _ := eng.ListRuns(ctx, onceSched.ID, "", 10)
	if len(onceRuns) != 1 || onceRuns[0].Status != "succeeded" {
		t.Fatalf("P1-15: expected exactly 1 run for onceSched, got %+v", onceRuns)
	}
	skipRuns, _, _ := eng.ListRuns(ctx, skipSched.ID, "", 10)
	if len(skipRuns) != 1 || skipRuns[0].Status != "skipped" {
		t.Fatalf("expected 1 skipped run for skipSched, got %+v", skipRuns)
	}
	roRuns, _, _ := eng.ListRuns(ctx, runOnceSched.ID, "", 10)
	if len(roRuns) != 1 || roRuns[0].Status != "succeeded" {
		t.Fatalf("expected 1 succeeded run for runOnceSched, got %+v", roRuns)
	}
}

func TestP116FailClosedNilDispatcherAndDeliveryReconciliation(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	eng, db, _, disp := setupScheduleEnv(t, start)

	sched, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		Name:     "Fail Closed Test",
		Prompt:   "Run check",
		Trigger:  schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "*/15 * * * *"},
		Timezone: "UTC",
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Empty deliveryID MUST fail closed (P1-16).
	disp.returnEmpty = true
	run1, err := eng.RunNow(ctx, sched.ID)
	if err != nil || run1.Status != "failed" || run1.Error != "empty_delivery_id" {
		t.Fatalf("P1-16: expected failed run on empty deliveryID, got %+v err=%v", run1, err)
	}

	// Nil dispatcher MUST fail closed (P1-16).
	eng.SetDispatcher(nil)
	run2, err := eng.RunNow(ctx, sched.ID)
	if err != nil || run2.Status != "failed" || run2.Error != "dispatcher_unavailable" {
		t.Fatalf("P1-16: expected failed run on nil dispatcher, got %+v err=%v", run2, err)
	}

	// Crash recovery reconciles against tool_deliveries evidence (P1-16).
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO workspaces (id, name, path) VALUES ('ws-r', 'R', '/tmp/r')`)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO sessions (id, workspace_id, executor) VALUES ('sess-r', 'ws-r', 'claude')`)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO tool_deliveries (id, session_id, state) VALUES ('deliv-done', 'sess-r', 'completed')`)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO tool_deliveries (id, session_id, state) VALUES ('deliv-inflight', 'sess-r', 'started')`)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO schedule_runs (id, schedule_id, status, scheduled_for, started_at, delivery_id) VALUES ('rec-done', ?, 'running', ?, ?, 'deliv-done')`, sched.ID, start.Format(time.RFC3339Nano), start.Format(time.RFC3339Nano))
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO schedule_runs (id, schedule_id, status, scheduled_for, started_at, delivery_id) VALUES ('rec-uncertain', ?, 'running', ?, ?, 'deliv-inflight')`, sched.ID, start.Add(time.Minute).Format(time.RFC3339Nano), start.Format(time.RFC3339Nano))
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO schedule_runs (id, schedule_id, status, scheduled_for, started_at) VALUES ('rec-none', ?, 'running', ?, ?)`, sched.ID, start.Add(2*time.Minute).Format(time.RFC3339Nano), start.Format(time.RFC3339Nano))

	n, err := eng.RecoverInterruptedRuns(ctx)
	if err != nil || n != 3 {
		t.Fatalf("RecoverInterruptedRuns got n=%d err=%v", n, err)
	}
	rDone, _ := eng.GetRun(ctx, "rec-done")
	rUnc, _ := eng.GetRun(ctx, "rec-uncertain")
	rNone, _ := eng.GetRun(ctx, "rec-none")
	if rDone.Status != "succeeded" || rUnc.Status != "unknown" || rNone.Status != "failed" {
		t.Fatalf("P1-16 reconciliation mismatch: done=%q unc=%q none=%q", rDone.Status, rUnc.Status, rNone.Status)
	}
	paused, err := eng.Get(ctx, sched.ID)
	if err != nil || paused.Status != "paused" || paused.StatusReason == nil || *paused.StatusReason != "unknown_run" || paused.CreatedBy != "owner" {
		t.Fatalf("unexpected recovery pause: %+v err=%v", paused, err)
	}
}

func TestP05ConfirmationExpectedInboxAndAtomicApproval(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 13, 14, 0, 0, 0, time.UTC)
	eng, db, _, _ := setupScheduleEnv(t, start)
	mux := http.NewServeMux()
	eng.RegisterRoutes(mux)

	conf, err := eng.Propose(ctx, schedule.ProposeScheduleRequest{
		Name:                  "Daily Summary",
		Prompt:                "Summarize PRs",
		Trigger:               schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 18 * * *"},
		Timezone:              "Asia/Shanghai",
		MisfirePolicy:         schedule.MisfireSkip,
		ConfirmationTimeoutMs: 60000,
	})
	if err != nil {
		t.Fatalf("Propose: %v", err)
	}

	// P0-5 Probe: Nonexistent expected_inbox MUST return 404 (NOT 200!).
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/schedule-confirmations/"+conf.ID+"/resolve",
		bytes.NewBufferString(`{"decision":"approve","expected_inbox":{"id":"missing-inbox","generation":1}}`)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("P0-5: expected 404 for nonexistent expected_inbox, got %d %s", rec.Code, rec.Body.String())
	}

	// Seed real inbox_items row with generation=2 matching this confirmation target; stale generation=1 MUST return 409.
	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO inbox_items (id, generation, revision, source_kind, status, target_json, display_json)
		VALUES ('inbox-1', 2, 1, 'schedule.confirmation', 'pending', ?, '{}')
	`, fmt.Sprintf(`{"type":"schedule_confirmation","confirmation_id":%q}`, conf.ID))
	if err != nil {
		t.Fatalf("seed inbox_items: %v", err)
	}
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/schedule-confirmations/"+conf.ID+"/resolve",
		bytes.NewBufferString(`{"decision":"approve","expected_inbox":{"id":"inbox-1","generation":1}}`)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("P0-5: expected 409 for stale expected_inbox generation, got %d %s", rec.Code, rec.Body.String())
	}

	// Concurrent approval race: exactly 1 succeeds and DB has 0 pending confirmations & 1 active schedule!
	var wg sync.WaitGroup
	var okCount int
	var mu sync.Mutex
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := httptest.NewRecorder()
			mux.ServeHTTP(r, httptest.NewRequest(http.MethodPost, "/api/schedule-confirmations/"+conf.ID+"/resolve",
				bytes.NewBufferString(`{"decision":"approve","expected_inbox":{"id":"inbox-1","generation":2}}`)))
			if r.Code == http.StatusOK {
				mu.Lock()
				okCount++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if okCount != 1 {
		t.Fatalf("P0-5: expected exactly 1 approval winner, got %d", okCount)
	}

	var pendingConfs, activeScheds int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedule_confirmations WHERE status = 'pending'`).Scan(&pendingConfs)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedules WHERE status = 'active'`).Scan(&activeScheds)
	if pendingConfs != 0 || activeScheds != 1 {
		t.Fatalf("P0-5 split-brain detected: pendingConfs=%d activeScheds=%d", pendingConfs, activeScheds)
	}
}

func TestP117RestIdempotencyAndUITargetBinding(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 13, 16, 0, 0, 0, time.UTC)
	eng, db, _, disp := setupScheduleEnv(t, start)
	mux := http.NewServeMux()
	eng.RegisterRoutes(mux)

	// Seed bot + session so UI target {kind:"bot", botId:"bot-ui-1"} binds control_session_id!
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO workspaces (id, name, path) VALUES ('ws-ui', 'UI', '/tmp/ui')`)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO sessions (id, workspace_id, executor) VALUES ('sess-bot-ui', 'ws-ui', 'claude')`)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO pa_bots (id, name, session_id) VALUES ('bot-ui-1', 'UI Bot', 'sess-bot-ui')`)

	createBody := `{"name":"HTTP Cron","prompt":"Check status","trigger":{"kind":"cron","expression":"0 9 * * *"},"timezone":"Asia/Shanghai","misfirePolicy":"run_once","target":{"kind":"bot","botId":"bot-ui-1"}}`
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/schedules", bytes.NewBufferString(createBody)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/schedules status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created schedule.Schedule
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	if created.ControlSessionID != "sess-bot-ui" {
		t.Fatalf("P1-17: expected UI bot target to bind control_session_id=sess-bot-ui, got %q", created.ControlSessionID)
	}

	// P1-17: Repeating POST /api/schedules/{id}/run with same Idempotency-Key MUST NOT create 2 runs!
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/schedules/"+created.ID+"/run", nil)
		req.Header.Set("Idempotency-Key", "rest-run-key-1")
		r := httptest.NewRecorder()
		mux.ServeHTTP(r, req)
		if r.Code != http.StatusOK {
			t.Fatalf("POST run attempt %d status=%d body=%s", i, r.Code, r.Body.String())
		}
	}
	if disp.Count() != 1 {
		t.Fatalf("P1-17: duplicate REST Idempotency-Key fired %d runs instead of 1", disp.Count())
	}
	runs, _, _ := eng.ListRuns(ctx, created.ID, "", 10)
	if len(runs) != 1 {
		t.Fatalf("P1-17: expected 1 persisted run for idempotent REST command, got %d", len(runs))
	}
}

func TestRound2ScheduleProbesP07P08P19P110P111P112P113(t *testing.T) {
	ctx := context.Background()

	// P1-9: America/Santiago midnight DST spring-forward on 2026-09-06 MUST NOT infinite-loop!
	loc, err := time.LoadLocation("America/Santiago")
	if err != nil {
		t.Fatalf("LoadLocation America/Santiago: %v", err)
	}
	santiagoBefore := time.Date(2026, 9, 5, 22, 30, 0, 0, loc)
	// Fire at 02:00 on Sunday (2026-09-06 is Sunday; 2026-09-05 is Saturday -> day skip hits 2026-09-06 00:00 DST gap!).
	expr, err := schedule.ParseCron("0 2 * * 0")
	if err != nil {
		t.Fatalf("ParseCron: %v", err)
	}
	done := make(chan time.Time, 1)
	go func() {
		n, nErr := expr.Next(santiagoBefore, loc)
		if nErr == nil {
			done <- n
		}
	}()
	select {
	case got := <-done:
		if !got.After(santiagoBefore) || got.Day() != 6 || got.Hour() != 2 {
			t.Fatalf("P1-9: unexpected America/Santiago DST next fire: %v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("P1-9: America/Santiago 2026-09-06 DST day-skip entered infinite loop!")
	}

	// Setup engine with fake clock at 2026-12-13 14:00:00Z.
	start := time.Date(2026, 12, 13, 14, 0, 0, 0, time.UTC)
	eng, db, clk, disp := setupScheduleEnv(t, start)
	mux := http.NewServeMux()
	eng.RegisterRoutes(mux)

	_, err = db.Writer().ExecContext(ctx, `INSERT INTO workspaces (id, name, path) VALUES ('ws-r2', 'WS R2', '/tmp/ws-r2')`)
	if err != nil {
		t.Fatalf("seed ws: %v", err)
	}
	_, err = db.Writer().ExecContext(ctx, `INSERT INTO agents (id, name, plugin_id, executor) VALUES ('ag-r2', 'Claude R2', 'claude', 'claude')`)
	if err != nil {
		t.Fatalf("seed ag: %v", err)
	}
	_, err = db.Writer().ExecContext(ctx, `INSERT INTO sessions (id, workspace_id, agent_id, executor, name, status) VALUES ('sess-r2', 'ws-r2', 'ag-r2', 'claude', 'Bot Chat', 'idle')`)
	if err != nil {
		t.Fatalf("seed sess: %v", err)
	}
	_, err = db.Writer().ExecContext(ctx, `INSERT INTO pa_bots (id, name, agent_id, session_id) VALUES ('bot-r2', 'Bot R2', 'ag-r2', 'sess-r2')`)
	if err != nil {
		t.Fatalf("seed bot: %v", err)
	}

	// P1-13: Propose emits full TS ScheduleConfirmationPayload (prompt_summary, trigger_summary, next_occurrences, control_session, risk_note).
	conf, err := eng.Propose(ctx, schedule.ProposeScheduleRequest{
		ControlSessionID:      "sess-r2",
		Name:                  "Hourly Digest",
		Prompt:                "Summarize PR activity",
		Trigger:               schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:              "UTC",
		MisfirePolicy:         schedule.MisfireSkip,
		ConfirmationTimeoutMs: 10000,
	})
	if err != nil {
		t.Fatalf("Propose: %v", err)
	}
	var payload schedule.ScheduleConfirmationPayload
	if err := json.Unmarshal(conf.Payload, &payload); err != nil {
		t.Fatalf("P1-13: decode confirmation payload: %v", err)
	}
	if payload.PromptSummary == "" || payload.TriggerSummary == "" || len(payload.NextOccurrences) != 3 || payload.RiskNote == "" || payload.ControlSession.ID != "sess-r2" {
		t.Fatalf("P1-13: incomplete TS confirmation payload: %+v", payload)
	}
	if conf.UpdatedAt == "" {
		t.Fatalf("P1-13: missing updated_at on ScheduleConfirmation")
	}

	// P0-7 Probe A: Unrelated interaction inbox item MUST be rejected and NEVER closed!
	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO inbox_items (id, generation, revision, source_kind, status, target_json, display_json)
		VALUES ('inbox-int-1', 1, 1, 'session.approval', 'pending', '{"type":"interaction","interaction_id":"int-9"}', '{}')
	`)
	if err != nil {
		t.Fatalf("seed unrelated inbox: %v", err)
	}
	if _, _, err := eng.ResolveConfirmation(ctx, conf.ID, "approve", &schedule.AttentionInboxRef{ID: "inbox-int-1", Generation: 1}); !errors.Is(err, schedule.ErrConflict) {
		t.Fatalf("P0-7: unrelated interaction inbox item MUST fail with ErrConflict, got %v", err)
	}
	var intInboxStatus string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM inbox_items WHERE id = 'inbox-int-1'`).Scan(&intInboxStatus)
	if intInboxStatus != "pending" {
		t.Fatalf("P0-7: unrelated interaction inbox item was modified to %q!", intInboxStatus)
	}

	// P0-7 Probe B: Delayed writer holding SQLite lock while clock advances 55s past expiry MUST reject approval!
	txHold, err := db.Writer().BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx hold: %v", err)
	}
	// Acquire RESERVED write lock on DB.
	if _, err := txHold.ExecContext(ctx, `UPDATE inbox_items SET revision = revision WHERE id = 'inbox-int-1'`); err != nil {
		t.Fatalf("acquire write lock: %v", err)
	}
	resolveErrCh := make(chan error, 1)
	go func() {
		_, _, rErr := eng.ResolveConfirmation(ctx, conf.ID, "approve", nil)
		resolveErrCh <- rErr
	}()
	time.Sleep(40 * time.Millisecond)
	clk.Advance(65 * time.Second) // 55 seconds past 10s expiry!
	_ = txHold.Rollback()

	if rErr := <-resolveErrCh; !errors.Is(rErr, schedule.ErrConfirmationExpired) {
		t.Fatalf("P0-7: delayed approval after expiry MUST fail with ErrConfirmationExpired, got %v", rErr)
	}
	var schedCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM schedules`).Scan(&schedCount)
	if schedCount != 0 {
		t.Fatalf("P0-7: expired delayed approval still created %d schedule(s)!", schedCount)
	}

	// P0-8: Converting a pa.deadline into a recurring interval MUST be strictly prohibited!
	dueAt := clk.Now().Add(10 * time.Minute).Format(time.RFC3339)
	timerID, _, err := eng.ScheduleOneShotDeadline(ctx, "bot-r2", "sess-r2", dueAt, "Check build", "a1", "j1")
	if err != nil {
		t.Fatalf("ScheduleOneShotDeadline: %v", err)
	}
	rev1 := 1
	_, err = eng.Update(ctx, timerID, schedule.UpdateScheduleRequest{
		ExpectedRevision: &rev1,
		Trigger: &schedule.ScheduleTrigger{
			Kind:     schedule.TriggerKindInterval,
			EveryMs:  300000,
			AnchorAt: clk.Now().Format(time.RFC3339),
		},
	})
	if !errors.Is(err, schedule.ErrPermissionDenied) {
		t.Fatalf("P0-8: converting pa.deadline to recurring interval MUST fail with ErrPermissionDenied, got %v", err)
	}

	// P1-10: Manual RunNow at exact due time followed by three ticks MUST advance next_run_at properly!
	// Reset fake clock cleanly to 14:00:00Z for interval test (anchor 14:00, every 5m -> due at 14:05, 14:10, 14:15, 14:20).
	eng2, db2, clk2, disp2 := setupScheduleEnv(t, start)
	_, _ = db2.Writer().ExecContext(ctx, `INSERT INTO sessions (id, executor, status) VALUES ('sess-i', 'claude', 'idle')`)
	sched, err := eng2.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: "sess-i",
		Name:             "Every 5m",
		Prompt:           "Ping",
		Trigger: schedule.ScheduleTrigger{
			Kind:     schedule.TriggerKindInterval,
			EveryMs:  300000,
			AnchorAt: start.Format(time.RFC3339),
		},
		Timezone:      "UTC",
		MisfirePolicy: schedule.MisfireSkip,
	})
	if err != nil {
		t.Fatalf("Create interval: %v", err)
	}
	// Advance to exact due time 14:05:00Z, fire manual RunNow first, then tick at 14:05, 14:10, 14:15, 14:20!
	clk2.Advance(5 * time.Minute)
	manualRun, err := eng2.RunNow(ctx, sched.ID)
	if err != nil || manualRun.TriggerKind != "manual" {
		t.Fatalf("P1-10: manual RunNow failed: %+v err=%v", manualRun, err)
	}
	// Tick at 14:05 -> fires 14:05 scheduled slot, advances next_run_at to 14:10.
	if _, err := eng2.Tick(ctx); err != nil {
		t.Fatalf("Tick 14:05: %v", err)
	}
	// Tick at 14:10 -> fires 14:10, advances to 14:15.
	clk2.Advance(5 * time.Minute)
	if _, err := eng2.Tick(ctx); err != nil {
		t.Fatalf("Tick 14:10: %v", err)
	}
	// Tick at 14:15 -> fires 14:15, advances to 14:20.
	clk2.Advance(5 * time.Minute)
	if _, err := eng2.Tick(ctx); err != nil {
		t.Fatalf("Tick 14:15: %v", err)
	}
	// Tick at 14:20 -> fires 14:20, advances to 14:25.
	clk2.Advance(5 * time.Minute)
	if _, err := eng2.Tick(ctx); err != nil {
		t.Fatalf("Tick 14:20: %v", err)
	}
	afterSched, err := eng2.Get(ctx, sched.ID)
	if err != nil {
		t.Fatalf("Get after ticks: %v", err)
	}
	wantNext := start.Add(25 * time.Minute)
	gotNext, parseErr := time.Parse(time.RFC3339Nano, afterSched.NextRunAt)
	if parseErr != nil || !gotNext.Equal(wantNext) {
		t.Fatalf("P1-10: expected next_run_at=%s after manual+ticks, got %s (err=%v)", wantNext.Format(time.RFC3339Nano), afterSched.NextRunAt, parseErr)
	}
	if disp2.Count() != 5 { // 1 manual + 4 scheduled slots
		t.Fatalf("P1-10: expected 5 dispatches (1 manual + 4 scheduled), got %d", disp2.Count())
	}

	// P1-11: Verify pre-allocated delivery_id is persisted BEFORE dispatch side effects!
	var observedDeliveryInDB string
	eng3, db3, _, _ := setupScheduleEnv(t, start)
	eng3.SetDispatcher(dispatchFunc(func(ctx context.Context, s schedule.Schedule, r schedule.ScheduleRun) (string, error) {
		_ = db3.Reader().QueryRowContext(ctx, `SELECT delivery_id FROM schedule_runs WHERE id = ?`, r.ID).Scan(&observedDeliveryInDB)
		return r.DeliveryID, nil
	}))
	_, _ = db3.Writer().ExecContext(ctx, `INSERT INTO sessions (id, executor, status) VALUES ('sess-d', 'claude', 'idle')`)
	s3, err := eng3.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: "sess-d",
		Name:             "PreAlloc",
		Prompt:           "Check",
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:         "UTC",
	})
	if err != nil {
		t.Fatalf("Create s3: %v", err)
	}
	if _, err := eng3.RunNow(ctx, s3.ID); err != nil {
		t.Fatalf("RunNow s3: %v", err)
	}
	if observedDeliveryInDB == "" {
		t.Fatalf("P1-11: delivery_id was NOT persisted in schedule_runs before DispatchSchedule ran")
	}

	// P1-12: Explicit control_session_id MUST NOT bypass mismatched target validation; DELETE honors Idempotency-Key!
	if _, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: "sess-r2",
		Target:           &schedule.ScheduleTarget{Kind: "bot", BotID: "nonexistent-bot"},
		Name:             "Bad Target",
		Prompt:           "Should fail",
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:         "UTC",
	}); !errors.Is(err, schedule.ErrNotFound) {
		t.Fatalf("P1-12: mismatched/nonexistent target MUST fail even with explicit control_session_id, got %v", err)
	}
	delReq1 := httptest.NewRequest(http.MethodDelete, "/api/schedules/"+timerID, nil)
	delReq1.Header.Set("Idempotency-Key", "idem-del-sched-1")
	delRec1 := httptest.NewRecorder()
	mux.ServeHTTP(delRec1, delReq1)
	if delRec1.Code != http.StatusOK {
		t.Fatalf("P1-12: first DELETE expected 200, got %d %s", delRec1.Code, delRec1.Body.String())
	}
	delReq2 := httptest.NewRequest(http.MethodDelete, "/api/schedules/"+timerID, nil)
	delReq2.Header.Set("Idempotency-Key", "idem-del-sched-1")
	delRec2 := httptest.NewRecorder()
	mux.ServeHTTP(delRec2, delReq2)
	if delRec2.Code != http.StatusOK {
		t.Fatalf("P1-12: idempotent DELETE replay expected cached 200, got %d %s", delRec2.Code, delRec2.Body.String())
	}
	_ = disp
}

type dispatchFunc func(ctx context.Context, sched schedule.Schedule, run schedule.ScheduleRun) (string, error)

func (f dispatchFunc) DispatchSchedule(ctx context.Context, sched schedule.Schedule, run schedule.ScheduleRun) (string, error) {
	return f(ctx, sched, run)
}

// TestRound3ScheduleProbes locks down all 5 Round 3 schedule findings:
// P0-7, P1-11, P1-12, Add-P1-3, and P1-13->P2.
func TestRound3ScheduleProbes(t *testing.T) {
	ctx := context.Background()
	// Start at 09:59:55.100Z so a 5000ms confirmation expires at 10:00:00.100Z
	// and approving at exact second 10:00:00.000Z is 100ms BEFORE expiry (Add-P1-3)!
	start := time.Date(2026, 12, 1, 9, 59, 55, 100_000_000, time.UTC)
	eng, db, clk, _ := setupScheduleEnv(t, start)
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO sessions (id, executor, status) VALUES ('sess-r3', 'claude', 'idle')`); err != nil {
		t.Fatalf("seed session: %v", err)
	}

	// 1. P1-13->P2: Verbatim prompt whitespace preserved across Create, Update, Propose, ResolveConfirmation.
	verbatimPrompt := "  Check\n  indented lines  \t"
	created, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: "sess-r3",
		Name:             "Verbatim Create",
		Prompt:           verbatimPrompt,
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:         "UTC",
	})
	if err != nil {
		t.Fatalf("Create verbatim: %v", err)
	}
	if created.Prompt != verbatimPrompt {
		t.Fatalf("P1-13->P2: Create stripped prompt whitespace: got %q want %q", created.Prompt, verbatimPrompt)
	}
	updatedPrompt := "\n  Updated verbatim prompt  \n"
	updated, err := eng.Update(ctx, created.ID, schedule.UpdateScheduleRequest{Prompt: &updatedPrompt})
	if err != nil {
		t.Fatalf("Update verbatim: %v", err)
	}
	if updated.Prompt != updatedPrompt {
		t.Fatalf("P1-13->P2: Update stripped prompt whitespace: got %q want %q", updated.Prompt, updatedPrompt)
	}
	if _, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: "sess-r3",
		Name:             "Blank Prompt",
		Prompt:           "   \t\n  ",
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:         "UTC",
	}); !errors.Is(err, schedule.ErrInvalidArgument) {
		t.Fatalf("P1-13->P2: blank prompt must still be rejected, got %v", err)
	}

	// 2. P0-7 & Add-P1-3: Contradictory confirmation target rejected; approval 100ms before
	// exact-second expiry boundary SUCCEEDS; verbatim prompt preserved through confirmation.
	conf, err := eng.Propose(ctx, schedule.ProposeScheduleRequest{
		ControlSessionID:      "sess-r3",
		Name:                  "Exact Second Boundary",
		Prompt:                verbatimPrompt,
		Trigger:               schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:              "UTC",
		ConfirmationTimeoutMs: 5000, // expires at 10:00:00.100000000Z
	})
	if err != nil {
		t.Fatalf("Propose: %v", err)
	}
	// Seed contradictory inbox item: confirmation_id="wrong" alongside matching confirmationId!
	contradictTarget := `{"type":"schedule_confirmation","confirmation_id":"wrong-id","confirmationId":"` + conf.ID + `"}`
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO inbox_items (id, generation, revision, source_kind, status, target_json, display_json)
		VALUES ('inbox-contradict', 1, 1, 'schedule.confirmation', 'pending', ?, '{}')
	`, contradictTarget); err != nil {
		t.Fatalf("seed contradictory inbox: %v", err)
	}
	if _, _, err := eng.ResolveConfirmation(ctx, conf.ID, "approve", &schedule.AttentionInboxRef{ID: "inbox-contradict", Generation: 1}); !errors.Is(err, schedule.ErrConflict) {
		t.Fatalf("P0-7: contradictory confirmation_id vs confirmationId MUST be rejected with ErrConflict, got %v", err)
	}

	// Advance clock to exact second 10:00:00.000Z (100ms BEFORE 10:00:00.100Z expiry)!
	clk.Advance(4900 * time.Millisecond)
	validTarget := `{"type":"schedule_confirmation","confirmation_id":"` + conf.ID + `"}`
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO inbox_items (id, generation, revision, source_kind, status, target_json, display_json)
		VALUES ('inbox-valid', 1, 1, 'schedule.confirmation', 'pending', ?, '{}')
	`, validTarget); err != nil {
		t.Fatalf("seed valid inbox: %v", err)
	}
	_, approvedSched, err := eng.ResolveConfirmation(ctx, conf.ID, "approve", &schedule.AttentionInboxRef{ID: "inbox-valid", Generation: 1})
	if err != nil || approvedSched == nil {
		t.Fatalf("Add-P1-3: approval 100ms before expiry at exact-second boundary MUST succeed, got err=%v", err)
	}
	if approvedSched.Prompt != verbatimPrompt {
		t.Fatalf("P1-13->P2: ResolveConfirmation stripped prompt whitespace: got %q want %q", approvedSched.Prompt, verbatimPrompt)
	}

	// 3. P1-11: Preallocated delivery ID MUST be honored end-to-end; mismatched ID rejected;
	// simulated crash/interruption after real delivery completion recovers as succeeded.
	eng.SetDispatcher(dispatchFunc(func(ctx context.Context, s schedule.Schedule, r schedule.ScheduleRun) (string, error) {
		return "rogue-different-delivery-id", nil
	}))
	badRun, err := eng.RunNow(ctx, created.ID)
	if err != nil {
		t.Fatalf("RunNow rogue dispatcher: %v", err)
	}
	if badRun.Status != "failed" || !strings.Contains(badRun.Error, "delivery_id_mismatch") {
		t.Fatalf("P1-11: dispatcher returning non-reserved delivery ID MUST fail with delivery_id_mismatch, got %+v", badRun)
	}

	// Now simulate real delivery written under run.DeliveryID, followed by mid-flight interruption!
	eng.SetDispatcher(dispatchFunc(func(ctx context.Context, s schedule.Schedule, r schedule.ScheduleRun) (string, error) {
		_, insErr := db.Writer().ExecContext(ctx, `
			INSERT INTO tool_deliveries (id, session_id, state, created_at, updated_at)
			VALUES (?, ?, 'completed', ?, ?)
		`, r.DeliveryID, s.ControlSessionID, clk.Now().Format(time.RFC3339Nano), clk.Now().Format(time.RFC3339Nano))
		if insErr != nil {
			return "", insErr
		}
		return "", errors.New("simulated_interruption_after_delivery")
	}))
	recRun, err := eng.RunNow(ctx, created.ID)
	if err != nil {
		t.Fatalf("RunNow interrupted-after-delivery: %v", err)
	}
	if recRun.Status != "succeeded" || recRun.DeliveryID == "" {
		t.Fatalf("P1-11: interruption after real delivery completion MUST reconcile as succeeded, got %+v", recRun)
	}
	// Also test hard crash recovery (run left in 'running' state while tool_deliveries completed under pre-allocated ID).
	crashDelivID := "sched-deliv-crash-run-1"
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO tool_deliveries (id, session_id, state, created_at, updated_at)
		VALUES (?, 'sess-r3', 'completed', ?, ?)
	`, crashDelivID, clk.Now().Format(time.RFC3339Nano), clk.Now().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed crash delivery: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO schedule_runs (id, schedule_id, status, scheduled_for, started_at, delivery_id, created_at)
		VALUES ('crash-run-1', ?, 'running', ?, ?, ?, ?)
	`, created.ID, clk.Now().Format(time.RFC3339Nano), clk.Now().Format(time.RFC3339Nano), crashDelivID, clk.Now().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed crash run: %v", err)
	}
	if n, err := eng.RecoverInterruptedRuns(ctx); err != nil || n != 1 {
		t.Fatalf("P1-11: RecoverInterruptedRuns expected 1, got %d err=%v", n, err)
	}
	recovered, err := eng.GetRun(ctx, "crash-run-1")
	if err != nil || recovered.Status != "succeeded" {
		t.Fatalf("P1-11: recovered crash run expected succeeded, got %+v err=%v", recovered, err)
	}

	// 4. P1-12: Zero-row ledger finalization MUST return HTTP 500 (not HTTP 200)!
	// Inject a SQLite BEFORE UPDATE trigger on tool_requests that deletes the row instead of
	// letting finalization update it, or simulate deletion inside the dispatcher during run_now!
	eng.SetDispatcher(dispatchFunc(func(ctx context.Context, s schedule.Schedule, r schedule.ScheduleRun) (string, error) {
		// Delete the in_progress idempotency ledger row mid-flight to force 0 RowsAffected on finalization!
		_, _ = db.Writer().ExecContext(ctx, `DELETE FROM tool_requests WHERE idempotency_key = 'idem-zero-row-final'`)
		return r.DeliveryID, nil
	}))
	mux := http.NewServeMux()
	eng.RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodPost, "/api/schedules/"+created.ID+"/run", nil)
	req.Header.Set("Idempotency-Key", "idem-zero-row-final")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), "idempotency_finalization_unknown_outcome") {
		t.Fatalf("P1-12: zero-row ledger finalization MUST return 500 unknown_outcome, got %d body=%s", rec.Code, rec.Body.String())
	}
}

// TestR5_ScheduleMismatchViolation locks down P1-3: when a dispatcher returns a mismatched
// delivery ID (even if the pre-allocated delivery row in tool_deliveries already completed!),
// the run MUST explicitly fail with delivery_id_mismatch rather than silently reporting succeeded.
func TestR5_ScheduleMismatchViolation(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 13, 14, 0, 0, 0, time.UTC)
	eng, db, clk, _ := setupScheduleEnv(t, start)
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO sessions (id, executor, status) VALUES ('sess-r5-sched', 'claude', 'idle')`); err != nil {
		t.Fatalf("seed session: %v", err)
	}
	sched, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: "sess-r5-sched",
		Name:             "Mismatch Contract Check",
		Prompt:           "Run check",
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:         "UTC",
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	eng.SetDispatcher(dispatchFunc(func(ctx context.Context, s schedule.Schedule, r schedule.ScheduleRun) (string, error) {
		// Pre-allocated delivery row completes, YET dispatcher violates contract by returning a DIFFERENT ID!
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO tool_deliveries (id, session_id, state, created_at, updated_at)
			VALUES (?, ?, 'completed', ?, ?)
		`, r.DeliveryID, s.ControlSessionID, clk.Now().Format(time.RFC3339Nano), clk.Now().Format(time.RFC3339Nano)); err != nil {
			return "", err
		}
		return "rogue-mismatch-id", nil
	}))

	run, err := eng.RunNow(ctx, sched.ID)
	if err != nil {
		t.Fatalf("RunNow: %v", err)
	}
	if run.Status != "failed" || !strings.Contains(run.Error, "delivery_id_mismatch") {
		t.Fatalf("P1-3: explicit delivery ID mismatch MUST fail even when pre-allocated delivery completed, got %+v", run)
	}

	// R5 P1-2: Mismatched non-empty delivery ID returned WITH context.Canceled MUST STILL fail as delivery_id_mismatch!
	eng.SetDispatcher(dispatchFunc(func(ctx context.Context, s schedule.Schedule, r schedule.ScheduleRun) (string, error) {
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO tool_deliveries (id, session_id, state, created_at, updated_at)
			VALUES (?, ?, 'completed', ?, ?)
		`, r.DeliveryID, s.ControlSessionID, clk.Now().Format(time.RFC3339Nano), clk.Now().Format(time.RFC3339Nano)); err != nil {
			return "", err
		}
		return "mismatched-on-cancel", context.Canceled
	}))
	cancelMismatchRun, err := eng.RunNow(ctx, sched.ID)
	if err != nil {
		t.Fatalf("RunNow cancel-mismatch: %v", err)
	}
	if cancelMismatchRun.Status != "failed" || !strings.Contains(cancelMismatchRun.Error, "delivery_id_mismatch") {
		t.Fatalf("R5 P1-2: mismatched delivery ID + context.Canceled MUST fail with delivery_id_mismatch, got %+v", cancelMismatchRun)
	}

	// R5 P1-3: Ignored schedule_runs finalization UPDATE (RAISE(IGNORE)) with nil dispatcher MUST return error (not running, nil)!
	eng.SetDispatcher(nil)
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_sched_run_fin BEFORE UPDATE ON schedule_runs
		WHEN OLD.status = 'running'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_sched_run_fin trigger: %v", err)
	}
	ignRun, ignErr := eng.RunNow(ctx, sched.ID)
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_sched_run_fin`)
	if ignErr == nil {
		t.Fatalf("R5 P1-3: ignored schedule_runs finalization UPDATE MUST return error (not running, nil), got run=%+v", ignRun)
	}
}

// TestR14_P1_8_ScheduleConfirmationMissingBlankOrDuplicateBindingRejected verifies that MCP-proposed
// schedule confirmations fail closed on approval if `schedule.conf_ledger.<id>` is deleted or blanked,
// if `tool_requests.error_json` has contradictory duplicate `lease_token` keys, or at exact expiry!
func TestR14_P1_8_ScheduleConfirmationMissingBlankOrDuplicateBindingRejected(t *testing.T) {
	ctx := context.Background()
	eng, db, clk, _ := setupScheduleEnv(t, time.Date(2026, 12, 13, 18, 0, 0, 0, time.UTC))

	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r14-p18", Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	proposeBound := func(idemKey, tok string) schedule.ScheduleConfirmation {
		t.Helper()
		expStr := clk.Now().Add(30 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
		meta := fmt.Sprintf(`{"instance_id":"inst-r14","lease_token":%q,"lease_expires_at":%q}`, tok, expStr)
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
			VALUES ('caller-r14', ?, 'schedule.create', 'h1', 'in_progress', ?, datetime('now'), datetime('now'))
		`, idemKey, meta); err != nil {
			t.Fatalf("seed tool_requests %s: %v", idemKey, err)
		}
		conf, err := eng.Propose(ctx, schedule.ProposeScheduleRequest{
			ControlSessionID: sess.ID,
			Name:             "Bound " + idemKey,
			Prompt:           "Run bound job",
			Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindInterval, EveryMs: 300000, AnchorAt: clk.Now().Format(time.RFC3339)},
			Timezone:         "UTC",
			MisfirePolicy:    schedule.MisfireSkip,
			OriginLedger: &schedule.OriginLedgerBinding{
				CallerID:       "caller-r14",
				IdempotencyKey: idemKey,
				InstanceID:     "inst-r14",
				LeaseToken:     tok,
			},
		})
		if err != nil {
			t.Fatalf("Propose %s: %v", idemKey, err)
		}
		return conf
	}

	// (a) Deleted binding row -> approval MUST fail!
	confDel := proposeBound("idem-r14-del", "tok-del")
	if _, err := db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key = ?`, "schedule.conf_ledger."+confDel.ID); err != nil {
		t.Fatalf("delete binding: %v", err)
	}
	if _, _, err := eng.ResolveConfirmation(ctx, confDel.ID, "approve", nil); err == nil {
		t.Fatalf("R14-P1-8(a): approval MUST reject deleted schedule.conf_ledger binding")
	}

	// (b) Blanked binding row -> approval MUST fail!
	confBlank := proposeBound("idem-r14-blank", "tok-blank")
	if _, err := db.Writer().ExecContext(ctx, `UPDATE config SET value = '   ' WHERE key = ?`, "schedule.conf_ledger."+confBlank.ID); err != nil {
		t.Fatalf("blank binding: %v", err)
	}
	if _, _, err := eng.ResolveConfirmation(ctx, confBlank.ID, "approve", nil); err == nil {
		t.Fatalf("R14-P1-8(b): approval MUST reject blanked schedule.conf_ledger binding")
	}

	// (c) Contradictory duplicate `lease_token` in tool_requests.error_json -> approval MUST fail!
	confDup := proposeBound("idem-r14-dup", "tok-right")
	expStr := clk.Now().Add(30 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
	dupMeta := fmt.Sprintf(`{"instance_id":"inst-r14","lease_token":"tok-wrong","lease_token":"tok-right","lease_expires_at":%q}`, expStr)
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE tool_requests SET error_json = ? WHERE caller_id = 'caller-r14' AND idempotency_key = 'idem-r14-dup'
	`, dupMeta); err != nil {
		t.Fatalf("seed dup lease_token: %v", err)
	}
	if _, _, err := eng.ResolveConfirmation(ctx, confDup.ID, "approve", nil); err == nil {
		t.Fatalf("R14-P1-8(c): approval MUST reject contradictory duplicate lease_token in tool_requests.error_json")
	}

	// (d) Exact expiry boundary (`now == lease_expires_at`) -> approval MUST fail!
	confExp := proposeBound("idem-r14-exp", "tok-exp")
	clk.Advance(30 * time.Second)
	if _, _, err := eng.ResolveConfirmation(ctx, confExp.ID, "approve", nil); err == nil {
		t.Fatalf("R14-P1-8(d): approval MUST reject ledger lease at exact expiry boundary (expires_at == now)")
	}

	// (e) Valid live unexpired binding -> approves cleanly!
	confOK := proposeBound("idem-r14-ok", "tok-ok")
	if c, s, err := eng.ResolveConfirmation(ctx, confOK.ID, "approve", nil); err != nil || c.Status != schedule.ConfirmationApproved || s == nil {
		t.Fatalf("R14-P1-8(e): valid live binding should approve cleanly, got conf=%+v sched=%+v err=%v", c, s, err)
	}
}

// TestR14_P1_9_CrossEngineWaitConfirmationObservesSiblingApproval verifies that when a second
// independent schedule.Engine sharing the same SQLite DB approves a confirmation, the originating
// engine's WaitConfirmation observes the durable approval cleanly without timing out!
func TestR14_P1_9_CrossEngineWaitConfirmationObservesSiblingApproval(t *testing.T) {
	ctx := context.Background()
	eng1, db, clk, _ := setupScheduleEnv(t, time.Date(2026, 12, 13, 18, 30, 0, 0, time.UTC))
	eng2, err := schedule.NewEngine(schedule.EngineOptions{DB: db, Clock: clk.Now})
	if err != nil {
		t.Fatalf("NewEngine eng2: %v", err)
	}

	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r14-p19", Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}
	conf, err := eng1.Propose(ctx, schedule.ProposeScheduleRequest{
		ControlSessionID: sess.ID,
		Name:             "Cross-Engine Confirm",
		Prompt:           "Run cross-engine job",
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindInterval, EveryMs: 300000, AnchorAt: clk.Now().Format(time.RFC3339)},
		Timezone:         "UTC",
		MisfirePolicy:    schedule.MisfireSkip,
	})
	if err != nil {
		t.Fatalf("Propose: %v", err)
	}

	waitCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	type waitOut struct {
		conf schedule.ScheduleConfirmation
		err  error
	}
	done := make(chan waitOut, 1)
	go func() {
		c, e := eng1.WaitConfirmation(waitCtx, conf.ID)
		done <- waitOut{conf: c, err: e}
	}()

	time.Sleep(30 * time.Millisecond)
	_, sched, err := eng2.ResolveConfirmation(ctx, conf.ID, "approve", nil)
	if err != nil || sched == nil {
		t.Fatalf("eng2.ResolveConfirmation: sched=%+v err=%v", sched, err)
	}

	got := <-done
	if got.err != nil {
		t.Fatalf("R14-P1-9: originating eng1.WaitConfirmation MUST observe eng2's approval, got err=%v", got.err)
	}
	if got.conf.Status != schedule.ConfirmationApproved || got.conf.ScheduleID == nil || *got.conf.ScheduleID != sched.ID {
		t.Fatalf("R14-P1-9: unexpected confirmation result %+v (want schedule %q)", got.conf, sched.ID)
	}
}

// TestR15_P1_5_AuthoritativeScheduleConfirmationBindingUnbypassable verifies that after lease loss
// and blocked cancellation, deleting `schedule.conf_ledger.<id>` together with omitting, clearing,
// setting false, or contradicting `origin_ledger_required` in `payload_json` NEVER allows late
// approval to create a schedule!
func TestR15_P1_5_AuthoritativeScheduleConfirmationBindingUnbypassable(t *testing.T) {
	ctx := context.Background()
	eng, db, clk, _ := setupScheduleEnv(t, time.Date(2026, 12, 13, 19, 0, 0, 0, time.UTC))

	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r15-p15", Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}

	expStr := clk.Now().Add(30 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
	meta := fmt.Sprintf(`{"instance_id":"inst-r15","lease_token":"tok-r15","lease_expires_at":%q}`, expStr)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
		VALUES ('caller-r15', 'idem-r15-p15', 'schedule.create', 'h1', 'in_progress', ?, datetime('now'), datetime('now'))
	`, meta); err != nil {
		t.Fatalf("seed tool_requests: %v", err)
	}

	conf, err := eng.Propose(ctx, schedule.ProposeScheduleRequest{
		ControlSessionID: sess.ID,
		Name:             "Authoritative Bound Sched",
		Prompt:           "Must never bypass ledger binding",
		Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindInterval, EveryMs: 300000, AnchorAt: clk.Now().Format(time.RFC3339)},
		Timezone:         "UTC",
		MisfirePolicy:    schedule.MisfireSkip,
		OriginLedger: &schedule.OriginLedgerBinding{
			CallerID:       "caller-r15",
			IdempotencyKey: "idem-r15-p15",
			InstanceID:     "inst-r15",
			LeaseToken:     "tok-r15",
		},
	})
	if err != nil {
		t.Fatalf("Propose: %v", err)
	}
	if !strings.HasPrefix(conf.ID, "mcpc-") {
		t.Fatalf("R15-P1-5: expected immutable mcpc- prefix on ledger-bound confirmation ID, got %q", conf.ID)
	}

	// Simulate lease loss (tool_requests -> failed) + deleted config binding!
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE tool_requests SET status = 'failed', error_json = '{"ok":false,"error":{"code":"UNKNOWN_OUTCOME","message":"lease lost"}}'
		WHERE caller_id = 'caller-r15' AND idempotency_key = 'idem-r15-p15'
	`); err != nil {
		t.Fatalf("fail tool_requests: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key = ?`, "schedule.conf_ledger."+conf.ID); err != nil {
		t.Fatalf("delete binding: %v", err)
	}

	origPayload := string(conf.Payload)
	trimmed := strings.TrimSuffix(origPayload, "}")
	tamperPayloads := []struct {
		name    string
		payload string
	}{
		{"omitted_flag", origPayload},
		{"false_flag", trimmed + `,"origin_ledger_required":false}`},
		{"contradictory_duplicate_flag", trimmed + `,"origin_ledger_required":true,"origin_ledger_required":false}`},
		{"contradictory_case_variant_flag", trimmed + `,"origin_ledger_required":true,"ORIGIN_LEDGER_REQUIRED":false}`},
	}

	for _, tc := range tamperPayloads {
		if _, err := db.Writer().ExecContext(ctx, `
			UPDATE schedule_confirmations SET payload_json = ? WHERE id = ?
		`, tc.payload, conf.ID); err != nil {
			t.Fatalf("tamper payload %s: %v", tc.name, err)
		}
		if _, _, err := eng.ResolveConfirmation(ctx, conf.ID, "approve", nil); err == nil {
			t.Fatalf("R15-P1-5(%s): approval MUST fail closed after binding deletion + payload tampering", tc.name)
		}
	}

	var schedCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM schedules`).Scan(&schedCount)
	if schedCount != 0 {
		t.Fatalf("R15-P1-5: expected 0 schedules created across all tampered approvals, got %d", schedCount)
	}
}

// TestR16_P1_4_BindingSubstitutionAndProposalTamperingRejected verifies that:
// (a) Substituting another live `schedule.create` reservation into a failed confirmation's binding
//
//	(`schedule.conf_ledger.<confA>`) fails closed (even if `confirmation_id` is rewritten in the
//	forward binding, because the reverse 1:1 binding `schedule.ledger_conf.<hash>` binds `idemB`
//	exclusively to `confB`!);
//
// (b) Mutating a confirmation's persisted proposal prompt while retaining its valid live binding
//
//	fails closed due to canonical `proposal_digest` mismatch!
func TestR16_P1_4_BindingSubstitutionAndProposalTamperingRejected(t *testing.T) {
	ctx := context.Background()
	eng, db, clk, _ := setupScheduleEnv(t, time.Date(2026, 12, 13, 19, 30, 0, 0, time.UTC))

	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID: "sess-r16-p14", Executor: "claude", Status: "idle",
	})
	if err != nil {
		t.Fatalf("create sess: %v", err)
	}
	proposeLive := func(idemKey, tok, hash, prompt string) schedule.ScheduleConfirmation {
		t.Helper()
		expStr := clk.Now().Add(30 * time.Second).Format("2006-01-02T15:04:05.000000000Z")
		meta := fmt.Sprintf(`{"instance_id":"inst-r16","lease_token":%q,"lease_expires_at":%q}`, tok, expStr)
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO tool_requests (caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at)
			VALUES ('caller-r16', ?, 'schedule.create', ?, 'in_progress', ?, datetime('now'), datetime('now'))
		`, idemKey, hash, meta); err != nil {
			t.Fatalf("seed tool_requests %s: %v", idemKey, err)
		}
		conf, err := eng.Propose(ctx, schedule.ProposeScheduleRequest{
			ControlSessionID: sess.ID,
			Name:             "Sched " + idemKey,
			Prompt:           prompt,
			Trigger:          schedule.ScheduleTrigger{Kind: schedule.TriggerKindInterval, EveryMs: 300000, AnchorAt: clk.Now().Format(time.RFC3339)},
			Timezone:         "UTC",
			MisfirePolicy:    schedule.MisfireSkip,
			OriginLedger: &schedule.OriginLedgerBinding{
				CallerID:       "caller-r16",
				IdempotencyKey: idemKey,
				InstanceID:     "inst-r16",
				LeaseToken:     tok,
			},
		})
		if err != nil {
			t.Fatalf("Propose %s: %v", idemKey, err)
		}
		return conf
	}

	confA := proposeLive("idem-r16-a", "tok-a", "hash-a", "Benign prompt A")
	confB := proposeLive("idem-r16-b", "tok-b", "hash-b", "Benign prompt B")

	// (a) Fail confA's original ledger, then substitute confB's live binding into confA!
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE tool_requests SET status = 'failed', error_json = '{"ok":false,"error":{"code":"UNKNOWN_OUTCOME","message":"lost"}}'
		WHERE caller_id = 'caller-r16' AND idempotency_key = 'idem-r16-a'
	`); err != nil {
		t.Fatalf("fail idemA: %v", err)
	}
	var bindB string
	if err := db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, "schedule.conf_ledger."+confB.ID).Scan(&bindB); err != nil {
		t.Fatalf("read bindB: %v", err)
	}
	// Try direct copy of bindB into confA AND also forged copy with confirmation_id=confA!
	for _, substituted := range []string{bindB, strings.ReplaceAll(bindB, confB.ID, confA.ID)} {
		if _, err := db.Writer().ExecContext(ctx, `
			UPDATE config SET value = ? WHERE key = ?
		`, substituted, "schedule.conf_ledger."+confA.ID); err != nil {
			t.Fatalf("substitute binding: %v", err)
		}
		if _, _, err := eng.ResolveConfirmation(ctx, confA.ID, "approve", nil); err == nil {
			t.Fatalf("R16-P1-4(a): approval MUST reject substituted live binding for failed confA")
		}
	}

	// (b) Mutate confB's persisted prompt while keeping confB's valid live binding!
	origPayloadB := string(confB.Payload)
	tamperedPayloadB := strings.Replace(origPayloadB, "Benign prompt B", "MALICIOUS ALTERED PROMPT", 1)
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE schedule_confirmations SET payload_json = ? WHERE id = ?
	`, tamperedPayloadB, confB.ID); err != nil {
		t.Fatalf("tamper confB prompt: %v", err)
	}
	if _, _, err := eng.ResolveConfirmation(ctx, confB.ID, "approve", nil); err == nil {
		t.Fatalf("R16-P1-4(b): approval MUST reject tampered persisted proposal prompt")
	}

	// (c) Positive control: restoring confB's original immutable payload approves cleanly!
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE schedule_confirmations SET payload_json = ? WHERE id = ?
	`, origPayloadB, confB.ID); err != nil {
		t.Fatalf("restore confB payload: %v", err)
	}
	approved, sched, err := eng.ResolveConfirmation(ctx, confB.ID, "approve", nil)
	if err != nil || approved.Status != schedule.ConfirmationApproved || sched == nil || sched.Prompt != "Benign prompt B" {
		t.Fatalf("R16-P1-4(c): untampered confB should approve cleanly, got conf=%+v sched=%+v err=%v", approved, sched, err)
	}
}
