package schedule_test

import (
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

func TestCronTransitionSlots(t *testing.T) {
	// Gap times shift by the offset change. Fold times fire only at the first
	// instant. Check both sides of the transition, including non-hour changes.
	for _, tc := range []struct {
		zone, expr, after, first, following string
	}{
		{"Pacific/Chatham", "50 3 * * *", "2026-09-26T13:00Z", "2026-09-26T14:05Z", "2026-09-27T14:05Z"},
		{"Pacific/Chatham", "50 2 * * *", "2026-09-26T13:59Z", "2026-09-26T14:05Z", "2026-09-27T13:05Z"},
		{"Pacific/Chatham", "15 3 * * *", "2026-04-04T13:00Z", "2026-04-04T13:30Z", "2026-04-05T14:30Z"},
		{"Pacific/Chatham", "50 3 * * *", "2026-04-04T13:50Z", "2026-04-04T15:05Z", "2026-04-05T15:05Z"},
		{"America/New_York", "30 2 * * *", "2026-03-08T06:00Z", "2026-03-08T07:30Z", "2026-03-09T06:30Z"},
		{"America/New_York", "30 1 * * *", "2026-11-01T04:00Z", "2026-11-01T05:30Z", "2026-11-02T06:30Z"},
		{"Europe/Berlin", "30 2 * * *", "2026-10-25T00:00Z", "2026-10-25T00:30Z", "2026-10-26T01:30Z"},
		{"Australia/Lord_Howe", "10 2 * * *", "2026-10-03T15:00Z", "2026-10-03T15:40Z", "2026-10-04T15:10Z"},
		{"America/New_York", "30 2,3 * * *", "2026-03-08T07:00Z", "2026-03-08T07:30Z", "2026-03-09T06:30Z"},
	} {
		t.Run(tc.zone+"/"+tc.after+"/"+tc.expr, func(t *testing.T) {
			const layout = "2006-01-02T15:04Z"
			start, err := time.Parse(layout, tc.after)
			if err != nil {
				t.Fatal(err)
			}
			clk := newFakeClock(start)
			tr := schedule.ScheduleTrigger{Kind: "cron", Expression: tc.expr}
			for _, want := range []string{tc.first, tc.following} {
				next, ok, err := schedule.NextFire(tr, tc.zone, clk.Now())
				if err != nil || !ok || next.UTC().Format(layout) != want || !next.After(clk.Now()) {
					t.Fatalf("after %v: got %v ok=%v err=%v, want %s", clk.Now(), next, ok, err, want)
				}
				clk.Advance(next.Sub(clk.Now()))
			}
		})
	}
}
