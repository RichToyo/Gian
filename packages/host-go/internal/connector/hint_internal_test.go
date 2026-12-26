package connector

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
)

// However many events arrive, open pages are told at most four times a second,
// and once more after the last one.
func TestManyEventsAreOneHint(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		events := bus.New()
		defer events.Close()
		hints, stop := events.Subscribe("connectors:changed", 64)
		defer stop()
		s := &Service{bus: events, clock: time.Now, hinted: map[string]bool{}}
		// A thousand in one second, for two bots.
		for range 500 {
			s.changed("bot-1")
			s.changed("bot-2")
			time.Sleep(2 * time.Millisecond)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if got := len(hints); got != 8 {
			t.Fatalf("%d hints for two bots in one second, want 8", got)
		}
		s.changed("bot-1")
		time.Sleep(time.Second)
		synctest.Wait()
		if got := len(hints); got != 9 {
			t.Fatalf("no hint for the event after a rest: %d", got)
		}
	})
}
