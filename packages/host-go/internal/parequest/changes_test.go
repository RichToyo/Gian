package parequest

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// Every change that can be seen is told once, in the order in which it happened, with the error
// behind it. What only the store cares about isn't told.
func TestChanges(t *testing.T) {
	w := newWorld(t)
	var got []string
	w.store.opt.Changed = func(was, is Request, detail string) {
		line := fmt.Sprintf("%s: %s > %s", is.MessageID, was.State, is.State)
		for _, extra := range []string{is.Reason, detail} {
			if extra != "" {
				line += ", " + extra
			}
		}
		got = append(got, line)
	}
	expect := func(want ...string) {
		t.Helper()
		if !slices.Equal(got, want) {
			t.Fatalf("told\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
		}
		got = nil
	}
	first := w.ask("m1", "").ID
	w.ask("m1", "") // again
	w.ack(first)
	expect("m1:  > received")
	w.exec(`UPDATE pa_requests SET message_id = 'pending-1' WHERE id = ?`, first)
	w.ask("m1", "") // it has its final ID now
	expect("m1: received > received")
	turn := w.start(first)
	second := w.ask("m2", "").ID
	w.steer(second, turn)
	w.say(turn, "elsewhere", "text")
	expect("m1: received > main_queued", "m1: main_queued > main_running", "m2:  > received", "m2: received > main_queued", "m2: main_queued > main_running")
	w.end(turn, "failed")
	expect("m2: main_running > merged", "m1: main_running > failed, turn_failed, the agent broke down")
	w.settle()
	expect()
	must(w.store.Retry(t.Context(), first, 1))
	w.handOver(first)
	must(w.store.SendFailed(t.Context(), first, "no connection"))
	expect("m1: failed > main_queued")
	if _, err := w.store.Retry(t.Context(), first, 1); err == nil {
		t.Fatal("not refused")
	}
	expect() // and nothing of what didn't happen
}

// One notice for a group, if any message of it is the owner's.
func TestNoticeForAGroup(t *testing.T) {
	for _, owners := range []bool{false, true} {
		w := newWorld(t)
		notice := w.store.opt.Notice
		w.store.opt.Notice = func(r Request, detail string) string {
			if !r.Owner {
				return ""
			}
			return notice(r, detail)
		}
		first := must(w.store.Create(t.Context(), Message{BotID: bot, ConversationID: conv, MessageID: "m1", SentAt: *w.clock})).ID
		turn := w.start(first)
		second := must(w.store.Create(t.Context(), Message{BotID: bot, ConversationID: conv, MessageID: "m2", Owner: owners, SentAt: *w.clock})).ID
		w.steer(second, turn)
		w.texts[turn] = ""
		w.end(turn, "failed")
		if owners {
			w.posted("notice: turn_failed the agent broke down")
		} else {
			w.posted()
		}
		if w.get(first).Owner {
			t.Fatal("the sender changed")
		}
	}
}

// What a start shows, and who has something to do.
func TestLists(t *testing.T) {
	w := newWorld(t)
	for _, state := range allStates {
		w.put(string(state), state, "")
	}
	w.put("with-failed", Merged, "merged_into = 'failed'")
	w.put("with-done", Merged, "merged_into = 'done'")
	var got []string
	for _, r := range must(w.store.Unanswered(t.Context())) {
		got = append(got, r.ID)
	}
	slices.Sort(got)
	if want := []string{"expired", "failed", "held", "main_queued", "main_running", "posting", "received", "with-failed"}; !slices.Equal(got, want) {
		t.Fatalf("%q", got)
	}
	if bots := must(w.store.Busy(t.Context())); !slices.Equal(bots, []string{bot}) {
		t.Fatalf("%q", bots)
	}
	if rs := must(w.store.Kept(t.Context(), bot)); len(rs) != 1 || rs[0].State != Held {
		t.Fatalf("%+v", rs)
	}
	w.exec(`UPDATE pa_requests SET finished_at = created_at`)
	if bots := must(w.store.Busy(t.Context())); len(bots) != 0 {
		t.Fatalf("%q", bots)
	}
	w.exec(`UPDATE pa_requests SET notice_state = 'due' WHERE id = 'failed'`)
	if bots := must(w.store.Busy(t.Context())); !slices.Equal(bots, []string{bot}) {
		t.Fatalf("%q", bots)
	}
	if r := must(w.store.Find(t.Context(), bot, conv, "m-held")); r.ID != "held" {
		t.Fatalf("%+v", r)
	}
}

// A message is deleted while it is being handed over: the session puts it into its queue after
// nobody waits for it any more.
func TestLeftBehind(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	r := w.handOver(id)
	left := func() *InQueueError { return must(w.store.LeftBehind(t.Context(), id)) }
	w.exec(`INSERT INTO queue_entries (id, session_id, position, text) VALUES ('q1', 's1', 1, 'x')`)
	w.deliver(r.DeliveryID, "queued", "", "q1")
	if got := left(); got != nil {
		t.Fatalf("somebody waits for it: %+v", got)
	}
	w.exec(`DELETE FROM tool_deliveries`)
	w.deleted("m1")
	if got := left(); got != nil {
		t.Fatalf("it isn't there yet: %+v", got)
	}
	w.deliver(r.DeliveryID, "queued", "", "q1")
	if got := left(); got == nil || *got != (InQueueError{sess, "q1"}) {
		t.Fatalf("%+v", got)
	}
}
