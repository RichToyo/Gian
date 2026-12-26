package schedule_test

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

type hangingDispatcher struct {
	mu      sync.Mutex
	started []string
	hang    chan struct{}
}

func (d *hangingDispatcher) DispatchSchedule(ctx context.Context, sched schedule.Schedule, run schedule.ScheduleRun) (string, error) {
	d.mu.Lock()
	d.started = append(d.started, sched.Prompt)
	d.mu.Unlock()
	if sched.Prompt == "hangs" {
		select {
		case <-d.hang:
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	return run.DeliveryID, nil
}

func (d *hangingDispatcher) got() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return slices.Clone(d.started)
}

func TestHangingTargetOnlyDelaysItsOwnSchedules(t *testing.T) {
	start := time.Date(2026, 1, 1, 8, 0, 0, 0, time.UTC)
	eng, db, clk, _ := setupScheduleEnv(t, start)
	disp := &hangingDispatcher{hang: make(chan struct{})}
	eng.SetDispatcher(disp)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for _, id := range []string{"stuck", "fine"} {
		if _, err := db.Writer().Exec(`INSERT INTO sessions (id, executor, name, status) VALUES (?, 'codex', ?, 'done')`, id, id); err != nil {
			t.Fatal(err)
		}
	}
	once := func(session, prompt string, in time.Duration) {
		if _, err := eng.Create(ctx, schedule.CreateScheduleRequest{
			ControlSessionID: session, Name: prompt, Prompt: prompt, Timezone: "UTC", MisfirePolicy: schedule.MisfireSkip,
			Trigger: schedule.ScheduleTrigger{Kind: schedule.TriggerKindOnce, At: start.Add(in).Format(time.RFC3339)},
		}); err != nil {
			t.Fatal(err)
		}
	}
	once("stuck", "hangs", time.Second)
	once("stuck", "second", 2*time.Second)
	once("stuck", "third", 3*time.Second)
	once("fine", "other", 4*time.Second)
	stopped := make(chan struct{})
	go func() { _ = eng.Run(ctx); close(stopped) }()

	wait := func(want ...string) {
		t.Helper()
		same := func() bool { // the two sessions are independent, so "other" has no fixed place
			got := disp.got()
			i := slices.Index(got, "other")
			return i >= 0 && slices.Equal(slices.Delete(got, i, i+1), want)
		}
		for deadline := time.Now().Add(10 * time.Second); !same(); time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("got %q, want %q", disp.got(), want)
			}
		}
	}
	clk.Advance(10 * time.Second)
	wait("hangs")
	time.Sleep(50 * time.Millisecond) // a few more ticks
	wait("hangs")
	// Late because the assistant was busy is not a missed schedule.
	clk.Advance(10 * time.Minute)
	time.Sleep(50 * time.Millisecond)
	close(disp.hang)
	wait("hangs", "second", "third")
	cancel()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("Run didn't return")
	}
}
