package parequest

import (
	"fmt"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
)

// Every state becomes the wake from which the old path does the right thing: it sends what surely
// didn't arrive, follows a delivery that exists, and leaves alone what is finished.
func TestHandBack(t *testing.T) {
	w := newWorld(t)
	sent, later := fixed(*w.clock), fixed(w.clock.Add(time.Hour))
	want := map[string]string{}
	put := func(id string, state State, set, wake string) {
		w.put(id, state, set)
		want["m-"+id] = wake
	}
	put("received", Received, "", "open 0 '' false "+sent)
	put("held", Held, "handovers = 1, s2_delivery_id = 'held:main:1:2'", "open 1 '' false "+later)
	put("next-try", Queued, "handovers = 0, next_attempt_at = created_at", "open 0 '' false "+sent)
	put("on-its-way", Queued, "handovers = 2", "open 2 'on-its-way:main:1:1' false "+sent)
	put("running", Running, "", "open 0 'running:main:1:1' false "+sent)
	put("answered", Running, "s2_posts = 1", "open 0 'answered:main:1:1' true "+sent)
	put("posting", Posting, "", "open 0 'posting:main:1:1' false "+sent)
	put("with-it", Merged, "merged_into = 'posting'", "open 0 'posting:main:1:1' false "+sent)
	put("unposted", Failed, "reason = 'post_failed'", "open 0 'unposted:main:1:1' false "+sent)
	put("failed", Failed, "", "failed 0 'failed:main:1:1' false "+sent)
	put("with-failed", Merged, "merged_into = 'failed'", "failed 0 'failed:main:1:1' false "+sent)
	put("expired", Expired, "s2_delivery_id = NULL", "missed 0 '' false "+sent)
	put("done", Done, "", "done 0 'done:main:1:1' false "+sent)
	put("cancelled", Cancelled, "", "done 0 'cancelled:main:1:1' false "+sent)
	put("moved", Received, "root_id = 'm0', remote = 1", "open 0 '' false "+sent)
	w.wake("m-moved", nil)
	w.exec(`UPDATE im_wakes SET state = 'done'`)

	w.pass(time.Hour)
	w.must(w.store.HandBack(t.Context()))
	w.must(w.store.HandBack(t.Context())) // nothing left
	old := imwake.New(w.db)
	for _, state := range []string{imwake.Open, imwake.Accepted, imwake.Done, imwake.Failed, imwake.Missed} {
		for _, k := range must(old.List(t.Context(), state)) {
			got := fmt.Sprintf("%s %d '%s' %t %s", k.State, k.Attempts, k.DeliveryID, k.Posted, fixed(k.SentAt))
			if got != want[k.Key] {
				t.Errorf("%s\n got %s\nwant %s", k.Key, got, want[k.Key])
			}
			if k.BotID != bot || k.ConversationID != conv || k.MessageID != k.Key || k.Key != "m-moved" && k.MemberID != "bot_"+bot {
				t.Errorf("%+v", k)
			}
			delete(want, k.Key)
		}
	}
	if left := must(w.store.list(t.Context(), w.db.Reader(), `1`)); len(want) > 0 || len(left) > 0 {
		t.Fatalf("no wake for %v, requests left: %+v", want, left)
	}
	// The way there again: the message goes on from the wake.
	w.move()
	if rs := must(w.store.Waiting(t.Context(), bot)); len(rs) != 10 {
		t.Fatalf("%+v", rs)
	}
}
