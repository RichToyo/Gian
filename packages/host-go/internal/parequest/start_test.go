package parequest

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
)

// What a start makes of a request that was handed over, for each state that the session manager
// can have recorded (table 3.8 of the plan), and how often System 2 gets the message after it.
func TestStartAfterAHandOver(t *testing.T) {
	for _, c := range []struct {
		name  string
		left  func(w *world, id string)
		want  string
		again bool // it is handed over again
	}{
		{"nothing recorded", func(w *world, id string) { w.handOver(id) }, "main_queued skipped", true},
		{"nothing recorded, old", func(w *world, id string) { w.handOver(id); w.pass(2 * MaxAge) }, "expired too_old skipped", false},
		{"queued", func(w *world, id string) { w.queue(id) }, "main_queued skipped", false},
		{"queued, set aside at this start", func(w *world, id string) { w.queue(id); w.pass(2 * MaxAge) }, "expired too_old skipped", false},
		{"on its way", func(w *world, id string) {
			turn := w.newTurn()
			w.deliver(w.handOver(id).DeliveryID, "dispatching", turn, "")
		}, "failed unknown_result skipped", false},
		{"on its way into a turn that is over", func(w *world, id string) {
			turn := w.newTurn()
			w.deliver("other", "running", turn, "")
			w.deliver(w.handOver(id).DeliveryID, "dispatching", turn, "")
			w.finish(turn, "completed")
		}, "failed unknown_result skipped", false},
		{"steered into a turn that is over", func(w *world, id string) {
			turn := w.newTurn()
			w.deliver("other", "running", turn, "")
			w.steer(id, turn)
			w.finish(turn, "completed")
		}, "failed no_reply skipped", false},
		{"running", func(w *world, id string) { w.start(id) }, "failed turn_failed skipped", false},
		{"steered into a turn of others", func(w *world, id string) {
			turn := w.newTurn()
			w.deliver("other", "running", turn, "")
			w.steer(id, turn)
		}, "failed turn_failed skipped", false},
		{"refused by the agent", func(w *world, id string) {
			r := w.handOver(id)
			w.deliver(r.DeliveryID, "pre_dispatch_failed", "", "")
		}, "main_queued skipped", true},
		{"completed", func(w *world, id string) { w.finish(w.start(id), "completed") }, "done skipped", false},
		{"completed long ago", func(w *world, id string) { w.finish(w.start(id), "completed"); w.pass(PostFor + time.Hour) }, "failed post_failed skipped", false},
		{"failed", func(w *world, id string) { w.finish(w.start(id), "failed") }, "failed turn_failed skipped", false},
		{"stopped", func(w *world, id string) { w.finish(w.start(id), "stopped") }, "cancelled stopped skipped", false},
		{"waiting for its next try", func(w *world, id string) {
			w.handOver(id)
			must(w.store.SendFailed(w.Context(), id, ""))
		}, "main_queued skipped", true},
		{"started by the queue", func(w *world, id string) { w.drain(w.queue(id)) }, "failed turn_failed skipped", false},
		{"started by the queue, not confirmed", func(w *world, id string) {
			queue, turn := w.queue(id), w.newTurn()
			w.exec(`INSERT INTO queue_entry_claims (queue_id, session_id, delivery_id) VALUES (?, 's1', 'try')`, queue)
			w.deliver("try", "running", turn, queue)
			w.reserved(turn, queue, "try")
		}, "failed turn_failed skipped", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newWorld(t)
			id := w.ask("m1", "").ID
			c.left(w, id)
			w.crash()
			w.restart()
			w.is(id, c.want)
			first := w.im.said()
			w.crash()
			w.restart() // a second start changes nothing
			w.is(id, c.want)
			w.posted(first...)
			waiting := must(w.store.Waiting(t.Context(), bot))
			if (len(waiting) == 1) != c.again {
				t.Fatalf("%+v", waiting)
			}
			if c.again {
				*w.clock = later(*w.clock, waiting[0].Next)
				w.end(w.start(id), "completed")
				w.is(id, "done skipped")
			}
		})
	}
}

func later(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

// A turn that was over before this start may have been run by an older version, which didn't count
// what System 2 said. Then the messenger is asked.
func TestAnsweredUnderAnOlderVersion(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	w.finish(w.start(id), "completed")
	w.pass(time.Minute)
	w.crash()
	w.answered = func(r Request, turn Turn) bool { return r.ID == id && turn.Late && !turn.Background }
	w.restart()
	w.is(id, "done skipped")
	w.posted()
}

// While the turn of this start still runs, nobody has to ask. That is also true within the second in
// which Gian started.
func TestOwnTurnsAreCounted(t *testing.T) {
	w := newWorld(t)
	*w.clock = w.clock.Truncate(time.Second).Add(400 * time.Millisecond)
	w.restart()
	id := w.ask("m1", "").ID
	w.answered = func(Request, Turn) bool { t.Error("asked"); return false }
	w.end(w.start(id), "completed")
	w.is(id, "done skipped")
}

func (w *world) wake(key string, change func(*imwake.Wake)) imwake.Wake {
	w.Helper()
	wake := imwake.Wake{Key: key, BotID: bot, MessageID: key, ConversationID: conv, SentAt: *w.clock}
	if change != nil {
		change(&wake)
	}
	must(imwake.New(w.db).Add(w.Context(), wake))
	return wake
}

func (w *world) move() {
	w.Helper()
	w.must(w.store.MoveWakes(w.Context(), func(k imwake.Wake) bool { return k.MemberID == "" }))
}

func TestMoveWakes(t *testing.T) {
	w := newWorld(t)
	old := imwake.New(w.db)
	attempt := func(wake imwake.Wake) string {
		delivery := "d-" + wake.Key
		must(old.Attempt(t.Context(), wake, delivery))
		return delivery
	}
	w.wake("open", func(k *imwake.Wake) { k.RootID, k.Remote = "m0", true })
	w.wake("open, not the owner", func(k *imwake.Wake) { k.MemberID = "somebody" })
	attempt(w.wake("open, tried", nil))
	turn := w.newTurn()
	running := attempt(w.wake("accepted", nil))
	w.deliver(running, "running", turn, "")
	w.must(old.Accept(t.Context(), running))
	posted := attempt(w.wake("accepted, answered", nil))
	w.deliver(posted, "steered", turn, "")
	w.must(old.Accept(t.Context(), posted))
	w.must(old.MarkPosted(t.Context(), posted))
	for _, state := range []string{imwake.Done, imwake.Failed, imwake.Missed} {
		w.must(old.Finish(t.Context(), attempt(w.wake(state, nil)), state))
	}
	before := must(old.List(t.Context(), imwake.Done))

	w.move()
	w.move() // twice
	rs := must(w.store.list(t.Context(), w.db.Reader(), `1`))
	got := map[string]string{}
	for _, r := range rs {
		got[r.Key] = fmt.Sprintf("%s %s root=%s remote=%t owner=%t posts=%d handovers=%d ack=%s", r.State, r.DeliveryID, r.RootID, r.Remote, r.Owner, r.Posts, r.Handovers, r.Ack)
	}
	want := map[string]string{
		"open":                "received  root=m0 remote=true owner=true posts=0 handovers=0 ack=skipped",
		"open, not the owner": "received  root= remote=false owner=false posts=0 handovers=0 ack=skipped",
		"open, tried":         "main_queued d-open, tried root= remote=false owner=true posts=0 handovers=1 ack=skipped",
		"accepted":            "main_running d-accepted root= remote=false owner=true posts=0 handovers=0 ack=skipped",
		"accepted, answered":  "main_running d-accepted, answered root= remote=false owner=true posts=1 handovers=0 ack=skipped",
	}
	if len(got) != len(want) {
		t.Errorf("%d requests, want %d", len(got), len(want))
	}
	for key, line := range want {
		if got[key] != line {
			t.Errorf("%s:\n%q\n%q", key, got[key], line)
		}
	}
	for state, n := range map[string]int{imwake.Open: 0, imwake.Accepted: 0, imwake.Done: len(before) + 5, imwake.Failed: 1, imwake.Missed: 1} {
		if list := must(old.List(t.Context(), state)); len(list) != n {
			t.Errorf("%s: %d rows, want %d", state, len(list), n)
		}
	}
	// A message that comes again, for instance because the read position is older, is known.
	for _, id := range []string{"open", "done", "failed", "missed"} {
		if c := must(w.store.Create(t.Context(), Message{BotID: bot, ConversationID: conv, MessageID: id, SentAt: *w.clock})); c.New {
			t.Errorf("%s: a second request", id)
		}
	}
	// The start goes on where the older version stopped.
	w.recover()
	for _, r := range rs {
		switch r = w.get(r.ID); r.Key {
		case "accepted", "accepted, answered":
			if r.State != Failed && r.State != Merged || r.TurnID != turn {
				t.Errorf("%+v", r)
			}
		}
	}
}

// Gap 4: for a paused assistant the older version keeps the message in pa_events and sends it from
// there, but then nobody posts the answer. So it is taken out there, or the assistant gets it twice.
// What was sent from there already stays as it is.
func TestMoveWakesOfPausedAssistants(t *testing.T) {
	w := newWorld(t)
	old := imwake.New(w.db)
	for _, key := range []string{"sent", "paused", "resumed", "lost", "gone", "twice", "answered", "withdrawn"} {
		wake := w.wake(key, nil)
		if key == "withdrawn" {
			w.must(old.GiveUp(t.Context(), wake, imwake.Done))
			continue
		}
		must(old.Attempt(t.Context(), wake, "d-"+key))
		if key == "gone" { // the agent had it, and its record was deleted with the session
			w.must(old.Accept(t.Context(), "d-gone"))
		}
		if key == "twice" || key == "answered" { // that version started twice, or the message is really done
			w.must(old.Finish(t.Context(), "d-"+key, imwake.Done))
		}
	}
	w.exec(`INSERT INTO pa_events (id, bot_id, kind, payload_json) VALUES ('e1', 'b1', 'bot.message', '{"delivery_id":"d-sent"}'),
		('e2', 'b1', 'bot.message', '{"delivery_id":"d-paused","delivery_state":"held_paused"}'),
		('e3', 'b1', 'bot.message', '{"delivery_id":"d-resumed","delivery_state":"held_retry"}'),
		('e4', 'b1', 'worker.completed', '{"delivery_id":"d-other","delivery_state":"held_paused"}'),
		('e5', 'b1', 'bot.message', '{"delivery_id":"d-twice","delivery_state":"held_paused"}'),
		('e6', 'b1', 'bot.message', '{"delivery_state":"held_paused"}'), ('e7', 'b1', 'bot.message', 'not JSON')`)
	w.move()
	var got []string
	for _, r := range must(w.store.list(t.Context(), w.db.Reader(), `1`)) {
		got = append(got, strings.TrimSpace(fmt.Sprintf("%s %s %s %t", r.Key, r.State, r.Reason, r.Next.IsZero())))
	}
	if want := []string{"paused held paused true", "resumed held paused true", "lost main_queued  false", "twice held paused true"}; !slices.Equal(got, want) {
		t.Fatalf("%q", got)
	}
	var left string
	w.must(w.db.Reader().QueryRow(`SELECT group_concat(id || ' ' || COALESCE(json_extract(payload_json, '$.delivery_state'), '-'), ', ') FROM (SELECT * FROM pa_events WHERE json_valid(payload_json) ORDER BY id)`).Scan(&left))
	if left != "e1 -, e2 obsolete, e3 obsolete, e4 held_paused, e5 obsolete, e6 held_paused" {
		t.Fatal(left)
	}
	for _, r := range must(w.store.Resume(t.Context(), bot, Paused)) {
		w.end(w.start(r.ID), "completed")
	}
	w.posted("final: answer t1", "final: answer t2", "final: answer t3")
	w.move()
	if n := len(must(w.store.list(t.Context(), w.db.Reader(), `1`))); n != 4 {
		t.Fatalf("%d requests after another start", n)
	}
	for _, state := range []string{imwake.Open, imwake.Accepted} {
		if left := must(old.List(t.Context(), state)); len(left) != 0 {
			t.Fatalf("still to be done by the older code: %+v", left)
		}
	}
}

func TestMoveWakesLeavesOldTurns(t *testing.T) {
	w := newWorld(t)
	old := imwake.New(w.db)
	turn := w.newTurn()
	must(old.Attempt(t.Context(), w.wake("m1", nil), "d1"))
	w.deliver("d1", "running", turn, "")
	w.must(old.Accept(t.Context(), "d1"))
	w.finish(turn, "completed")
	w.pass(PostFor + time.Hour)
	w.move()
	if rs := must(w.store.list(t.Context(), w.db.Reader(), `1`)); len(rs) != 0 {
		t.Fatalf("%+v", rs)
	}
}

// One message with an ID of its own and, later, its final one.
func TestMessageThatGetsItsID(t *testing.T) {
	w := newWorld(t)
	m := Message{BotID: bot, ConversationID: conv, MessageID: "local-1", Key: "op-1", Owner: true, SentAt: *w.clock}
	c := must(w.store.Create(t.Context(), m))
	m.MessageID = "m1"
	if again := must(w.store.Create(t.Context(), m)); again.New || again.ID != c.ID || w.get(c.ID).MessageID != "m1" {
		t.Fatalf("%+v", again)
	}
	// The same message for another assistant is another request.
	m.BotID = "b2"
	if other := must(w.store.Create(t.Context(), m)); !other.New {
		t.Fatalf("%+v", other)
	}
	// An assistant that doesn't exist must not look like a message that is known.
	m.BotID = "nobody"
	if _, err := w.store.Create(t.Context(), m); err == nil {
		t.Fatal("no error")
	}
}

func TestDeletedAssistantAtAStart(t *testing.T) {
	w := newWorld(t)
	first, second, waits := w.ask("m1", "").ID, w.ask("m2", "").ID, w.ask("m3", "").ID
	turn := w.start(first)
	w.steer(second, turn)
	w.im.fail = offline
	w.end(turn, "completed")
	w.im.fail = nil
	w.is(second, "merged skipped")
	w.exec(`UPDATE pa_bots SET deleted_at = datetime('now') WHERE id = 'b1'`)
	w.crash()
	w.restart()
	w.is(first, "cancelled skipped")
	w.is(second, "merged skipped") // it must not take the place of the first
	w.is(waits, "cancelled skipped")
	w.posted()
}

func TestPrune(t *testing.T) {
	w := newWorld(t)
	first, second := w.ask("m1", "").ID, w.ask("m2", "").ID
	turn := w.start(first)
	w.steer(second, turn)
	w.texts[turn] = ""
	w.end(turn, "failed")
	w.pass(keepFinished - time.Hour)
	must(w.store.Retry(t.Context(), first, 1))
	open := w.ask("m3", "").ID
	w.pass(2 * time.Hour)
	w.must(w.store.Prune(t.Context()))
	w.get(second) // its group is at work again
	w.get(open)
	w.end(w.start(first), "completed")
	w.pass(keepFinished + time.Hour)
	w.must(w.store.Prune(t.Context()))
	if rs := must(w.store.list(context.Background(), w.db.Reader(), `1`)); len(rs) != 1 || rs[0].ID != open {
		t.Fatalf("%+v", rs)
	}
}

// Nobody wants to be told a week later.
func TestLateNotices(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	w.im.fail = offline
	turn := w.start(id)
	w.texts[turn] = ""
	w.end(turn, "failed")
	w.pass(PostFor + time.Hour)
	w.im.fail = nil
	w.crash()
	w.restart()
	w.is(id, "failed turn_failed skipped")
	w.posted()
}
