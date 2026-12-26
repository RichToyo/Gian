package schedule_test

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

func TestDispatchExcludesOverlappingClaims(t *testing.T) {
	for _, first := range []string{"manual", "scheduled"} {
		t.Run(first, func(t *testing.T) {
			ctx := t.Context()
			start := time.Date(2026, 1, 1, 8, 0, 0, 0, time.UTC)
			eng, db, clk, _ := setupScheduleEnv(t, start)
			s, err := eng.Create(ctx, schedule.CreateScheduleRequest{
				Name: "Poll", Prompt: "Check", Timezone: "UTC",
				Trigger: schedule.ScheduleTrigger{Kind: "interval", EveryMs: 300000, AnchorAt: start.Format(time.RFC3339)},
			})
			if err != nil {
				t.Fatal(err)
			}
			var calls atomic.Int32
			entered, release := make(chan struct{}), make(chan struct{})
			disp := dispatchFunc(func(ctx context.Context, _ schedule.Schedule, run schedule.ScheduleRun) (string, error) {
				if calls.Add(1) == 1 {
					close(entered)
					<-release
				}
				return run.DeliveryID, nil
			})
			eng.SetDispatcher(disp)
			peer, err := schedule.NewEngine(schedule.EngineOptions{DB: db, Clock: clk.Now, Dispatcher: disp})
			if err != nil {
				t.Fatal(err)
			}

			clk.Advance(5 * time.Minute)
			done := make(chan error, 1)
			go func() {
				if first == "manual" {
					_, err := eng.RunNow(ctx, s.ID)
					done <- err
				} else {
					_, err := eng.Tick(ctx)
					done <- err
				}
			}()
			select {
			case <-entered:
			case err := <-done:
				t.Fatalf("first claim did not dispatch: %v", err)
			}
			if first == "scheduled" {
				clk.Advance(5 * time.Minute)
			}
			_, manualErr := eng.RunNow(ctx, s.ID)
			summary, tickErr := eng.Tick(ctx)
			if got := calls.Load(); got != 1 {
				t.Errorf("overlapping dispatches = %d, want 1", got)
			}
			_, peerErr := peer.RunNow(ctx, s.ID)
			close(release)
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if !errors.Is(manualErr, schedule.ErrConflict) || !errors.Is(peerErr, schedule.ErrConflict) {
				t.Errorf("busy manual claims: local=%v peer=%v, want conflicts", manualErr, peerErr)
			}
			if tickErr != nil || summary.FiredRuns != 0 || calls.Load() != 1 {
				t.Fatalf("busy tick: %+v err=%v total dispatches=%d", summary, tickErr, calls.Load())
			}
			// The manual slot is independent, and the next scheduled slot stays due.
			if summary, err := eng.Tick(ctx); err != nil || summary.FiredRuns != 1 || calls.Load() != 2 {
				t.Fatalf("tick after release: %+v err=%v total dispatches=%d", summary, err, calls.Load())
			}
		})
	}
}

func TestIntervalMisfireUsesLatestDueSlot(t *testing.T) {
	for _, tc := range []struct {
		name, policy, status string
		late                 time.Duration
		wantCalls            int
	}{
		{"skip stale", "skip", "skipped", 2 * time.Minute, 0},
		{"skip within grace", "skip", "succeeded", time.Minute, 1},
		{"run once", "run_once", "succeeded", 2 * time.Minute, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			start := time.Date(2026, 1, 1, 8, 0, 0, 123456789, time.UTC)
			eng, _, clk, disp := setupScheduleEnv(t, start)
			s, err := eng.Create(ctx, schedule.CreateScheduleRequest{
				Name: "Poll", Prompt: "Check", Timezone: "UTC", MisfirePolicy: tc.policy,
				Trigger: schedule.ScheduleTrigger{Kind: "interval", EveryMs: 300000, AnchorAt: start.Format(time.RFC3339Nano)},
			})
			if err != nil {
				t.Fatal(err)
			}
			clk.Advance(20*time.Minute + tc.late)
			for range 3 {
				if _, err := eng.Tick(ctx); err != nil {
					t.Fatal(err)
				}
			}
			runs, _, err := eng.ListRuns(ctx, s.ID, "", 10)
			wantSlot := start.Add(20 * time.Minute).Format(time.RFC3339Nano)
			if err != nil || len(runs) != 1 || runs[0].ScheduledFor != wantSlot || runs[0].Status != tc.status || disp.Count() != tc.wantCalls {
				t.Errorf("want one %s slot at %s, got runs=%+v dispatches=%d err=%v", tc.status, wantSlot, runs, disp.Count(), err)
			}
			got, err := eng.Get(ctx, s.ID)
			if err != nil || got.NextRunAt != start.Add(25*time.Minute).Format(time.RFC3339Nano) {
				t.Fatalf("next slot = %s err=%v", got.NextRunAt, err)
			}
			clk.Advance(5*time.Minute - tc.late)
			if _, err := eng.Tick(ctx); err != nil || disp.Count() != tc.wantCalls+1 {
				t.Fatalf("next on-time tick: dispatches=%d err=%v", disp.Count(), err)
			}
		})
	}
}

func TestIntervalLongAnchorDoesNotOverflow(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 1, 1, 8, 22, 0, 0, time.UTC))
	tr := schedule.ScheduleTrigger{Kind: "interval", EveryMs: 300000, AnchorAt: "1600-01-01T00:00:00.123456789Z"}
	next, ok, err := schedule.NextFire(tr, "UTC", clk.Now())
	if err != nil || !ok || next.Format(time.RFC3339Nano) != "2026-01-01T08:25:00.123456789Z" {
		t.Fatalf("next = %v ok=%v err=%v", next, ok, err)
	}
}

func TestActiveOnceAlwaysHasSlot(t *testing.T) {
	for _, mode := range []string{"resume overdue", "update due now", "repair empty on rename"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			start := time.Date(2026, 1, 1, 8, 0, 0, 0, time.UTC)
			eng, db, clk, disp := setupScheduleEnv(t, start)
			due := start.Add(time.Minute)
			s, err := eng.Create(ctx, schedule.CreateScheduleRequest{
				Name: "Reminder", Prompt: "Check", Timezone: "UTC", MisfirePolicy: "run_once",
				Trigger: schedule.ScheduleTrigger{Kind: "once", At: due.Format(time.RFC3339)},
			})
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "resume overdue":
				if _, err := eng.Pause(ctx, s.ID, nil); err != nil {
					t.Fatal(err)
				}
				clk.Advance(5 * time.Minute)
				s, err = eng.Resume(ctx, s.ID, nil)
			case "update due now":
				due = start
				s, err = eng.Update(ctx, s.ID, schedule.UpdateScheduleRequest{
					Trigger: &schedule.ScheduleTrigger{Kind: "once", At: due.Format(time.RFC3339)},
				})
			case "repair empty on rename":
				if _, err := db.Writer().Exec("UPDATE schedules SET next_run_at = NULL WHERE id = ?", s.ID); err != nil {
					t.Fatal(err)
				}
				name := "Changed"
				s, err = eng.Update(ctx, s.ID, schedule.UpdateScheduleRequest{Name: &name})
				clk.Advance(time.Minute)
			}
			got, parseErr := time.Parse(time.RFC3339Nano, s.NextRunAt)
			if err != nil || s.Status != schedule.StatusActive || parseErr != nil || !got.Equal(due) {
				t.Fatalf("status=%q next=%q want active at %v err=%v", s.Status, s.NextRunAt, due, err)
			}
			for range 2 {
				if _, err := eng.Tick(ctx); err != nil {
					t.Fatal(err)
				}
			}
			gotSchedule, err := eng.Get(ctx, s.ID)
			if err != nil || gotSchedule.Status != schedule.StatusCompleted || gotSchedule.NextRunAt != "" || disp.Count() != 1 {
				t.Fatalf("after ticks: %+v dispatches=%d err=%v", gotSchedule, disp.Count(), err)
			}
		})
	}
}
