package schedule_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

func TestOnceDispatchRetry(t *testing.T) {
	for _, tc := range []struct {
		name, state string
		failure     error
		wantCalls   int
		wantStatus  string
	}{
		{"not ready", "", session.ErrProxyNotReady, 2, "succeeded"},
		{"definitely rejected", "pre_dispatch_failed", errors.New("dispatch rejected"), 2, "succeeded"},
		{"lost response", "", errors.New("transport closed"), 1, "failed"},
		{"post delivery", "", &pa.PostDeliveryError{Err: session.ErrProxyNotReady}, 1, "failed"},
		{"pending", "started", session.ErrProxyNotReady, 1, "unknown"},
		{"uncertain", "unknown", session.ErrProxyNotReady, 1, "unknown"},
		{"accepted", "completed", session.ErrProxyNotReady, 1, "succeeded"},
		{"outside window", "", session.ErrProxyNotReady, 1, "failed"},
		{"bounded", "", session.ErrProxyNotReady, 4, "failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			start := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
			eng, db, clk, _ := setupScheduleEnv(t, start)
			if _, err := db.Writer().ExecContext(ctx, "INSERT INTO sessions(id,executor) VALUES('target','fake')"); err != nil {
				t.Fatal(err)
			}
			sched, err := eng.Create(ctx, schedule.CreateScheduleRequest{
				Name: "One shot", Prompt: "Report", Timezone: "UTC",
				Trigger: schedule.ScheduleTrigger{Kind: schedule.TriggerKindOnce, At: start.Add(time.Minute).Format(time.RFC3339)},
			})
			if err != nil {
				t.Fatal(err)
			}
			var calls int
			var first schedule.ScheduleRun
			eng.SetDispatcher(dispatchFunc(func(ctx context.Context, _ schedule.Schedule, r schedule.ScheduleRun) (string, error) {
				calls++
				if calls == 1 {
					first = r
					if tc.name == "outside window" {
						clk.Advance(time.Minute)
					}
					if tc.state != "" {
						if _, err := db.Writer().ExecContext(ctx, "INSERT INTO tool_deliveries(id,session_id,state) VALUES(?,'target',?)", r.DeliveryID, tc.state); err != nil {
							t.Fatal(err)
						}
					}
					return "", tc.failure
				}
				if r.ID != first.ID || r.DeliveryID != first.DeliveryID || r.DeliveryID == "" {
					t.Fatal("retry changed claim")
				}
				if tc.name == "bounded" {
					return "", tc.failure
				}
				return r.DeliveryID, nil
			}))
			clk.Advance(time.Minute)
			if _, err := eng.Tick(ctx); err != nil {
				t.Fatal(err)
			}
			runs, _, err := eng.ListRuns(ctx, sched.ID, "", 10)
			if err != nil || len(runs) != 1 {
				t.Fatalf("runs: %v, %v", runs, err)
			}
			if calls != tc.wantCalls || runs[0].Status != tc.wantStatus {
				t.Fatalf("dispatches=%d status=%s, want %d %s", calls, runs[0].Status, tc.wantCalls, tc.wantStatus)
			}
		})
	}
}
