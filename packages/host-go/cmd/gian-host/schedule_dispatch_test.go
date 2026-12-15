package main

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestHostE2E02_ScheduleTriggerAdapterHonorsReservedDeliveryID(t *testing.T) {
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
	curTime := time.Date(2026, 12, 14, 15, 0, 0, 0, time.UTC)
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

	bot, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		Name: "ScheduleTestBot",
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}

	// 1. Scheduled wall-clock firing for a one-shot schedule.
	runAt := curTime.Add(30 * time.Second).Format(time.RFC3339)
	onceSched, err := schedEng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: bot.SessionID,
		Target: &schedule.ScheduleTarget{
			Kind:  "bot",
			BotID: bot.ID,
		},
		Name:   "One-shot wall-clock test",
		Prompt: "Reply ONCE_SCHEDULE_FIRED_OK",
		Trigger: schedule.ScheduleTrigger{
			Kind: schedule.TriggerKindOnce,
			At:   runAt,
		},
		Timezone: "UTC",
	})
	if err != nil {
		t.Fatalf("create once schedule: %v", err)
	}

	clockMu.Lock()
	curTime = curTime.Add(31 * time.Second)
	clockMu.Unlock()

	summary, err := schedEng.Tick(ctx)
	if err != nil {
		t.Fatalf("schedule tick: %v", err)
	}
	if summary.FiredRuns != 1 || summary.FailedRuns != 0 {
		t.Fatalf("expected 1 fired run and 0 failed runs, got %+v", summary)
	}

	onceRuns, _, err := schedEng.ListRuns(ctx, onceSched.ID, "", 10)
	if err != nil {
		t.Fatalf("list once runs: %v", err)
	}
	if len(onceRuns) != 1 {
		t.Fatalf("expected 1 once run, got %d", len(onceRuns))
	}
	r1 := onceRuns[0]
	expectedDeliv1 := "sched-deliv-" + r1.ID
	if r1.Status != "succeeded" {
		t.Fatalf("expected wall-clock once run status=succeeded, got status=%q error=%q", r1.Status, r1.Error)
	}
	if r1.DeliveryID != expectedDeliv1 {
		t.Fatalf("expected delivery_id=%q, got %q", expectedDeliv1, r1.DeliveryID)
	}
	if strings.Contains(r1.Error, "delivery_id_mismatch") {
		t.Fatalf("unexpected delivery_id_mismatch error: %q", r1.Error)
	}
	if r1.TargetSessionID == nil || *r1.TargetSessionID != bot.SessionID {
		t.Fatalf("expected target_session_id=%q, got %v", bot.SessionID, r1.TargetSessionID)
	}
	if r1.TurnID == nil || *r1.TurnID == "" {
		t.Fatalf("expected non-empty turn_id on succeeded schedule run, got %v", r1.TurnID)
	}

	// Complete the active bot turn before manual run_now.
	if _, err := pa.NewSQLiteSessionDriver(store).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("complete active turn: %v", err)
	}

	// 2. Manual RunNow on a cron schedule.
	cronSched, err := schedEng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: bot.SessionID,
		Target: &schedule.ScheduleTarget{
			Kind:  "bot",
			BotID: bot.ID,
		},
		Name:   "Cron run_now test",
		Prompt: "Reply CRON_SCHEDULE_RUN_OK",
		Trigger: schedule.ScheduleTrigger{
			Kind:       schedule.TriggerKindCron,
			Expression: "0 */6 * * *",
		},
		Timezone: "UTC",
	})
	if err != nil {
		t.Fatalf("create cron schedule: %v", err)
	}

	r2, err := schedEng.RunNow(ctx, cronSched.ID)
	if err != nil {
		t.Fatalf("run_now cron schedule: %v", err)
	}
	expectedDeliv2 := "sched-deliv-" + r2.ID
	if r2.Status != "succeeded" {
		t.Fatalf("expected run_now status=succeeded, got status=%q error=%q", r2.Status, r2.Error)
	}
	if r2.DeliveryID != expectedDeliv2 {
		t.Fatalf("expected run_now delivery_id=%q, got %q", expectedDeliv2, r2.DeliveryID)
	}
	if r2.TargetSessionID == nil || *r2.TargetSessionID != bot.SessionID {
		t.Fatalf("expected run_now target_session_id=%q, got %v", bot.SessionID, r2.TargetSessionID)
	}

	// 3. Idempotent retry with the same reserved delivery_id must return the same delivery ID without creating a duplicate turn.
	var turnsBefore int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnsBefore); err != nil {
		t.Fatalf("count turns before retry: %v", err)
	}
	retryDelivID, err := adapter.DispatchSchedule(ctx, cronSched, r2)
	if err != nil {
		t.Fatalf("idempotent DispatchSchedule retry failed: %v", err)
	}
	if retryDelivID != expectedDeliv2 {
		t.Fatalf("expected idempotent retry delivery_id=%q, got %q", expectedDeliv2, retryDelivID)
	}
	var turnsAfter int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnsAfter); err != nil {
		t.Fatalf("count turns after retry: %v", err)
	}
	if turnsAfter != turnsBefore {
		t.Fatalf("expected idempotent retry not to create duplicate turn (before=%d after=%d)", turnsBefore, turnsAfter)
	}
}
