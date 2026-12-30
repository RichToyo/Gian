package schedule_test

import (
	"context"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

func TestResolveConfirmationPanicReleasesWriter(t *testing.T) {
	_, db, _, _ := setupScheduleEnv(t, time.Now())
	eng, err := schedule.NewEngine(schedule.EngineOptions{DB: db, Clock: func() time.Time { panic("clock failed") }})
	if err != nil {
		t.Fatal(err)
	}
	func() {
		defer func() {
			if got := recover(); got != "clock failed" {
				t.Fatalf("unexpected panic: %v", got)
			}
		}()
		_, _, _ = eng.ResolveConfirmation(context.Background(), "missing", "approve", nil)
	}()
	if db.Writer().Stats().InUse != 0 {
		t.Fatal("writer transaction still open")
	}
	done := make(chan struct{})
	go func() { eng.SetDispatcher(nil); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("writer remained locked after panic")
	}
}
