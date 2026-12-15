package bus_test

import (
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
)

func TestBusPubSubWildcardAndNonBlockingDrop(t *testing.T) {
	b := bus.New()
	defer b.Close()

	settingsCh, unsubSettings := b.Subscribe("settings:updated", 4)
	defer unsubSettings()

	wildCh, unsubWild := b.Subscribe(bus.TopicWildcard, 4)
	defer unsubWild()

	slowCh, unsubSlow := b.Subscribe("settings:updated", 1)
	defer unsubSlow()

	b.Publish(bus.Event{Topic: "settings:updated", Payload: "v1"})
	b.Publish(bus.Event{Topic: "settings:updated", Payload: "v2"})
	b.Publish(bus.Event{Topic: "session:updated", SessionID: "s1", Payload: "s-v1"})

	// settingsCh gets v1 and v2.
	for _, want := range []string{"v1", "v2"} {
		select {
		case ev := <-settingsCh:
			if ev.Payload != want {
				t.Fatalf("expected %q, got %v", want, ev.Payload)
			}
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for %q", want)
		}
	}

	// wildCh gets all 3 events.
	for i := range 3 {
		select {
		case <-wildCh:
		case <-time.After(time.Second):
			t.Fatalf("wildcard missed event %d", i)
		}
	}

	// slowCh buffered 1 event and dropped the second without blocking Publish.
	ev := <-slowCh
	if ev.Payload != "v1" {
		t.Fatalf("expected v1 in slowCh, got %v", ev.Payload)
	}
	if b.Dropped() == 0 {
		t.Fatalf("expected non-zero drop counter for full slow subscriber")
	}
}
