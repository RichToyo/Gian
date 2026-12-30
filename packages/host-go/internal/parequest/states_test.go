package parequest

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
)

var allStates = []State{Received, Queued, Running, Posting, Held, Done, Merged, Failed, Expired, Cancelled}

// put writes a request straight into the table, with a delivery and a turn as they belong to its
// state. set changes columns of it.
func (w *world) put(id string, state State, set string) {
	w.Helper()
	turn := "t-" + id
	w.exec(`INSERT OR IGNORE INTO turns (id, session_id, turn_number, status) VALUES (?, 's1', (SELECT COUNT(*) + 1000 FROM turns), 'running')`, turn)
	w.texts[turn] = "answer " + turn
	w.exec(`INSERT INTO pa_requests (id, bot_id, conversation_id, message_id, message_key, sender, state, created_at, active_since, updated_at)
		VALUES (?, 'b1', 'c1', ?, ?, 'owner', ?, ?, ?, '')`, id, "m-"+id, "m-"+id, state, fixed(*w.clock), fixed(*w.clock))
	if state != Received && state != Held {
		w.exec(`UPDATE pa_requests SET s2_delivery_id = id || ':main:1:1' WHERE id = ?`, id)
	}
	if state != Received && state != Held && state != Queued {
		w.exec(`UPDATE pa_requests SET s2_turn_id = ?, s2_started = 1 WHERE id = ?`, turn, id)
	}
	if state.finished() {
		w.exec(`UPDATE pa_requests SET finished_at = ? WHERE id = ?`, fixed(*w.clock), id)
	}
	switch state {
	case Failed:
		w.exec(`UPDATE pa_requests SET reason = 'turn_failed' WHERE id = ?`, id)
	case Held:
		w.exec(`UPDATE pa_requests SET reason = 'paused' WHERE id = ?`, id)
	case Merged:
		w.exec(`UPDATE pa_requests SET merged_into = 'nobody' WHERE id = ?`, id)
	case Posting:
		w.exec(`UPDATE pa_requests SET next_attempt_at = created_at WHERE id = ?`, id)
	}
	if set != "" {
		w.exec(`UPDATE pa_requests SET `+set+` WHERE id = ?`, id)
	}
}

// record gives the delivery of a request the given state. Kinds that are no state of a delivery
// stand for what the queue made of it.
func (w *world) record(id, kind string) {
	w.Helper()
	delivery, turn, queue := id+":main:1:1", "t-"+id, ""
	switch kind {
	case "":
		return
	case "in the queue", "set aside", "set aside, old":
		queue = "q-" + id
		w.exec(`INSERT INTO queue_entries (id, session_id, position, text) VALUES (?, 's1', 1, 'x')`, queue)
		if kind != "in the queue" {
			w.exec(`INSERT INTO queue_entry_holds (queue_id, session_id, reason) VALUES (?, 's1', 'set aside')`, queue)
		}
		if kind == "set aside, old" {
			w.exec(`UPDATE pa_requests SET active_since = ? WHERE id = ?`, fixed(w.clock.Add(-2*MaxAge)), id)
		}
		kind, turn = "queued", ""
	case "taken out":
		kind, turn, queue = "stopped", "", "q-"+id
	case "from the queue":
		kind, queue = "running", "q-"+id
	case "pre_dispatch_failed", "ambiguous":
		turn = ""
	}
	w.deliver(delivery, kind, turn, queue)
}

type tableCase struct {
	ev       Event
	from     State
	set      string // columns of the request
	delivery string // see record
	turn     string // status of its turn, running if empty
	to       State
	reason   string // the reason afterwards
}

// Every change that the table allows, with a situation in which it happens.
var tableCases = []tableCase{
	{ev: evCreated, to: Received},
	{ev: evCreated, set: "hold", to: Held, reason: Paused},
	{ev: evCreated, set: "old", to: Expired, reason: TooOld},
	{ev: evMoved, set: "open", to: Received},
	{ev: evMoved, set: "sent", to: Queued},
	{ev: evMoved, set: "in a turn", to: Running},
	{ev: evMoved, set: "kept", to: Held, reason: Paused},

	{ev: evHandOver, from: Received, to: Queued},
	{ev: evHandOver, from: Queued, set: due, to: Queued},
	{ev: evHandOver, from: Queued, set: due, delivery: "pre_dispatch_failed", to: Queued},
	{ev: evHandOver, from: Queued, set: due + ", handovers = 3", to: Failed, reason: TooOften},
	{ev: evHandOver, from: Queued, set: due, delivery: "running", to: Running},
	{ev: evHandOver, from: Queued, set: due, delivery: "ambiguous", to: Failed, reason: UnknownResult},
	{ev: evHandOver, from: Queued, set: due, delivery: "set aside, old", to: Expired, reason: TooOld},
	{ev: evHandOver, from: Queued, set: due, delivery: "taken out", to: Cancelled},

	{ev: evReturned, from: Queued, to: Queued},
	{ev: evReturned, from: Queued, set: "attempts = 4", to: Failed, reason: NotDelivered},
	{ev: evReturned, from: Queued, delivery: "pre_dispatch_failed", to: Queued},
	{ev: evReturned, from: Queued, delivery: "in the queue", to: Queued},
	{ev: evReturned, from: Queued, delivery: "steered", to: Running},
	{ev: evReturned, from: Queued, delivery: "ambiguous", to: Failed, reason: UnknownResult},
	{ev: evReturned, from: Queued, delivery: "failed", to: Failed, reason: UnknownResult},
	{ev: evReturned, from: Queued, delivery: "set aside, old", to: Expired, reason: TooOld},
	{ev: evReturned, from: Queued, delivery: "taken out", to: Cancelled},
	{ev: evReturned, from: Running, delivery: "pre_dispatch_failed", to: Queued},
	{ev: evReturned, from: Running, delivery: "running", to: Running},
	{ev: evReturned, from: Running, to: Failed, reason: UnknownResult},
	{ev: evReturned, from: Running, delivery: "set aside, old", to: Expired, reason: TooOld},
	{ev: evReturned, from: Running, delivery: "taken out", to: Cancelled},

	{ev: evReserved, from: Queued, to: Running},
	{ev: evReserved, from: Running, to: Running},
	{ev: evReserved, from: Expired, set: "reason = 'too_old'", to: Running},
	{ev: evReserved, from: Failed, set: "reason = 'not_delivered'", to: Running},
	{ev: evReserved, from: Cancelled, to: Cancelled},

	{ev: evSaid, from: Queued, delivery: "dispatching", to: Queued},
	{ev: evSaid, from: Running, to: Running},
	{ev: evSaid, from: Posting, to: Posting},

	{ev: evCompleted, from: Running, turn: "completed", to: Posting},
	{ev: evCompleted, from: Running, turn: "completed", set: "s2_posts = 1", to: Done},
	{ev: evCompleted, from: Running, turn: "completed", set: "s2_started = 0", to: Failed, reason: NoReply},
	{ev: evCompleted, from: Running, turn: "completed", set: withHead, to: Merged},
	{ev: evFailed, from: Running, turn: "failed", to: Posting, reason: TurnFailed},
	{ev: evFailed, from: Running, turn: "failed", delivery: "in the queue", to: Queued},
	{ev: evFailed, from: Running, turn: "failed", set: "s2_posts = 1", to: Failed, reason: TurnFailed},
	{ev: evFailed, from: Running, turn: "failed", set: withHead, to: Merged},
	{ev: evStopped, from: Running, turn: "stopped", to: Posting, reason: TurnStopped},
	{ev: evStopped, from: Running, turn: "stopped", set: "s2_posts = 1", to: Cancelled, reason: TurnStopped},

	{ev: evPosted, from: Posting, to: Done},
	{ev: evPosted, from: Posting, set: "reason = 'turn_failed'", to: Failed, reason: TurnFailed},
	{ev: evPosted, from: Posting, set: "reason = 'stopped'", to: Cancelled, reason: TurnStopped},
	{ev: evPostFailed, from: Posting, to: Posting},
	{ev: evPostFailed, from: Posting, set: "attempts = 3", to: Failed, reason: PostFailed},
	{ev: evPostFailed, from: Posting, set: "attempts = 3, reason = 'stopped'", to: Cancelled, reason: TurnStopped},

	{ev: evFrontText, from: Received, set: openAck, to: Received},
	{ev: evFrontText, from: Queued, set: openAck, to: Queued},
	{ev: evFrontText, from: Running, set: openAck, to: Running},
	{ev: evFrontEnd, from: Received, set: openAck, to: Received},
	{ev: evFrontEnd, from: Queued, set: openAck, to: Queued},
	{ev: evFrontEnd, from: Running, set: openAck, to: Running},

	{ev: evHeld, from: Received, to: Held, reason: Quota},
	{ev: evHeld, from: Queued, to: Held, reason: Quota},
	{ev: evResumed, from: Held, to: Queued},
	{ev: evRetry, from: Failed, to: Queued},
	{ev: evRetry, from: Failed, set: "reason = 'post_failed'", to: Posting},
	{ev: evRetry, from: Expired, to: Queued},

	{ev: evQueue, from: Queued, delivery: "in the queue", set: "handovers = 1", to: Queued},
	{ev: evQueue, from: Queued, delivery: "from the queue", to: Running},
	{ev: evQueue, from: Queued, delivery: "set aside", to: Failed, reason: NotDelivered},
	{ev: evQueue, from: Queued, delivery: "set aside, old", to: Expired, reason: TooOld},
	{ev: evQueue, from: Queued, delivery: "taken out", to: Cancelled},
	{ev: evQueue, from: Running, turn: "gone", to: Failed, reason: UnknownResult},

	{ev: evRemoved, from: Received, to: Cancelled},
	{ev: evRemoved, from: Queued, to: Cancelled},
	{ev: evRemoved, from: Held, to: Cancelled},
	{ev: evDeleted, from: Received, to: Cancelled},
	{ev: evDeleted, from: Queued, to: Cancelled},
	{ev: evDeleted, from: Held, to: Cancelled},
	{ev: evDeleted, from: Running, to: Cancelled},
	{ev: evDeleted, from: Posting, to: Cancelled},
	{ev: evDeleted, from: Merged, set: "main_queued", to: Queued},
	{ev: evDeleted, from: Merged, set: "held", to: Held, reason: Paused},
	{ev: evDeleted, from: Merged, set: "main_running", to: Running},
	{ev: evDeleted, from: Merged, set: "posting", to: Posting},
	{ev: evDeleted, from: Merged, to: Cancelled},

	{ev: evStart, from: Received, set: old, to: Expired, reason: TooOld},
	{ev: evStart, from: Queued, to: Queued},
	{ev: evStart, from: Queued, delivery: "steered", to: Running},
	{ev: evStart, from: Queued, delivery: "ambiguous", to: Failed, reason: UnknownResult},
	{ev: evStart, from: Queued, set: old, to: Expired, reason: TooOld},
	{ev: evStart, from: Queued, delivery: "taken out", to: Cancelled},
	{ev: evStart, from: Running, delivery: "in the queue", to: Queued},
	{ev: evStart, from: Running, delivery: "steered", to: Running},
	{ev: evStart, from: Running, delivery: "steered", turn: "long ago", set: "s2_posts = 1", to: Done},
	{ev: evStart, from: Running, delivery: "steered", turn: "long ago", to: Failed, reason: PostFailed},
	{ev: evStart, from: Running, delivery: "set aside, old", to: Expired, reason: TooOld},
	{ev: evStart, from: Running, delivery: "taken out", to: Cancelled},
	{ev: evStart, from: Posting, set: "attempts = 2", turn: "completed", to: Posting},
	{ev: evStart, from: Posting, turn: "long ago", to: Failed, reason: PostFailed},
	{ev: evStart, from: Posting, set: "reason = 'stopped'", turn: "stopped", to: Cancelled, reason: TurnStopped},
	{ev: evStart, from: Failed, set: "reason = 'post_failed'", turn: "completed", to: Posting},
}

const (
	due      = "next_attempt_at = created_at"
	openAck  = "ack_state = 'open', front_due_at = '2027-01-04T09:00:10.000000000Z'"
	old      = "active_since = '2027-01-04T06:00:00.000000000Z'"
	withHead = "s2_started = 0 /* with an older one */"
)

// happen lets an event happen to a request, through the function that it has in this package.
func (w *world) happen(ev Event, id string) error {
	w.Helper()
	ctx, turn := w.Context(), "t-"+id
	var err error
	switch ev {
	case evHandOver:
		_, _, err = w.store.HandOver(ctx, id)
	case evReturned:
		_, err = w.store.SendFailed(ctx, id, "refused")
	case evReserved:
		_, _, err = w.store.TurnReserved(ctx, sess, "t-new", "", id+":main:1:1")
	case evSaid:
		err = w.store.said(ctx, bot, "", conv, "")
	case evCompleted, evFailed, evStopped:
		err = w.store.turnEnded(ctx, turn, true, nil)
	case evPosted:
		_, err = w.store.posted(ctx, id)
	case evPostFailed:
		_, err = w.store.notPosted(ctx, id, false, "offline")
	case evFrontText:
		_, err = w.store.takeAck(ctx, id)
	case evFrontEnd:
		err = w.store.SkipAck(ctx, id)
	case evHeld:
		_, err = w.store.Hold(ctx, id, Quota, "")
	case evResumed:
		_, err = w.store.Resume(ctx, bot, Paused)
	case evRetry:
		_, err = w.store.Retry(ctx, id, 1)
	case evQueue:
		_, err = w.store.endedTurns(ctx, bot)
	case evRemoved:
		_, err = w.store.Remove(ctx, id)
	case evDeleted:
		_, _, err = w.store.MessageDeleted(ctx, conv, "m-"+id)
	case evStart:
		err = w.store.Start(ctx)
	default:
		w.Fatalf("no function for %q", ev)
	}
	return err
}

// TestEveryChangeOfTheTable reads the table that the store asks. Every change in it happens, every
// event that it doesn't list for a state is refused and leaves the request as it was.
func TestEveryChangeOfTheTable(t *testing.T) {
	seen := map[string]bool{}
	name := func(ev Event, from, to State) string { return fmt.Sprintf("%s: %s to %s", ev, from, to) }
	for _, c := range tableCases {
		seen[name(c.ev, c.from, c.to)] = true
		t.Run(strings.ReplaceAll(fmt.Sprintf("%s %s", name(c.ev, c.from, c.to), c.delivery), "/", " "), func(t *testing.T) {
			w := newWorld(t)
			if !slices.Contains(changes[c.ev][c.from], c.to) {
				t.Fatal("not in the table")
			}
			var r Request
			switch {
			case c.ev == evCreated:
				m := Message{BotID: bot, ConversationID: conv, MessageID: "m", Owner: true, SentAt: *w.clock}
				if c.set == "old" {
					m.SentAt = w.clock.Add(-2 * MaxAge)
				} else if c.set == "hold" {
					m.Hold = Paused
				}
				r = must(w.store.Create(t.Context(), m)).Request
			case c.ev == evMoved:
				wake := imwake.Wake{Key: "m", BotID: bot, ConversationID: conv, MessageID: "m", SentAt: *w.clock}
				if must(imwake.New(w.db).Add(t.Context(), wake)); c.set != "open" {
					must(imwake.New(w.db).Attempt(t.Context(), wake, "d1"))
				}
				if c.set == "kept" {
					w.exec(`INSERT INTO pa_events (id, bot_id, kind, payload_json) VALUES ('e1', 'b1', 'bot.message', '{"delivery_id":"d1","delivery_state":"held_paused"}')`)
				}
				if c.set == "in a turn" {
					w.deliver("d1", "running", w.newTurn(), "")
					w.must(imwake.New(w.db).Accept(t.Context(), "d1"))
				}
				w.must(w.store.MoveWakes(t.Context(), func(imwake.Wake) bool { return true }))
				r = must(one(w.store.list(t.Context(), w.db.Reader(), `message_id = 'm'`)))
			default:
				w.table(c)
				w.must(w.happen(c.ev, "r"))
				r = w.get("r")
			}
			if r.State != c.to || r.Reason != c.reason {
				t.Fatalf("got %s %q, want %s %q\n%+v", r.State, r.Reason, c.to, c.reason, r)
			}
			if r.State.finished() == r.Finished.IsZero() {
				t.Fatalf("finished_at doesn't fit the state: %+v", r)
			}
			if !r.State.takesAck() && r.Ack == AckOpen {
				t.Fatalf("a slot is open: %+v", r)
			}
		})
	}
	for ev, table := range changes {
		for from, tos := range table {
			for _, to := range tos {
				if !seen[name(ev, from, to)] {
					t.Errorf("no case shows %s", name(ev, from, to))
				}
			}
		}
	}
	silent := []Event{evSaid, evCompleted, evFailed, evStopped, evResumed, evQueue, evDeleted, evStart} // they look for requests themselves
	for ev := range changes {
		for _, from := range allStates {
			if ev == evCreated || ev == evMoved || len(changes[ev][from]) > 0 {
				continue
			}
			t.Run(fmt.Sprintf("refused, %s: %s", ev, from), func(t *testing.T) {
				w := newWorld(t)
				turn := map[Event]string{evCompleted: "completed", evFailed: "failed", evStopped: "stopped"}[ev]
				w.table(tableCase{ev: ev, from: from, turn: turn, delivery: "running"})
				// So that it is found in any state.
				w.exec(`UPDATE pa_requests SET s2_turn_id = 't-r', s2_delivery_id = 'r:main:1:1' WHERE id = 'r'`)
				before := w.get("r")
				if err := w.happen(ev, "r"); !errors.Is(err, ErrRefused) && (err != nil || !slices.Contains(silent, ev)) {
					t.Fatalf("not refused: %v", err)
				}
				if after := w.get("r"); after != before {
					t.Fatalf("changed\n%+v\n%+v", before, after)
				}
			})
		}
	}
	// The last guard: whatever a function wants, save asks the table.
	w := newWorld(t)
	w.put("r", Received, "")
	for ev := range changes {
		for _, from := range allStates {
			for _, to := range allStates {
				w.exec(`UPDATE pa_requests SET state = ?, reason = '' WHERE id = 'r'`, from)
				_, err := w.store.change(t.Context(), ev, "r", func(_ *tx, r *Request) error { r.State, r.Reason = to, "x"; return nil })
				if listed := slices.Contains(changes[ev][from], to); errors.Is(err, ErrRefused) == listed || (w.get("r").Reason == "x") != listed {
					t.Errorf("%s: %v", name(ev, from, to), err)
				}
			}
		}
	}
}

// table builds the situation of a case.
func (w *world) table(c tableCase) {
	w.Helper()
	takesOver := c.ev == evDeleted && c.from == Merged && c.to != Cancelled
	switch {
	case c.set == withHead:
		w.put("older", Running, "s2_turn_id = 't-r', created_at = '2027-01-04T08:00:00.000000000Z'")
		c.set = "s2_started = 0"
	case takesOver:
		w.put("head", State(c.set), "")
		c.set = "merged_into = 'head'"
	case c.from == Merged:
		w.put("head", Done, "")
		c.set = "merged_into = 'head'"
	}
	w.put("r", c.from, c.set)
	w.record("r", c.delivery)
	switch c.turn {
	case "":
	case "gone":
		w.exec(`DELETE FROM turns WHERE id = 't-r'`)
	case "long ago":
		w.exec(`UPDATE turns SET status = 'completed', completed_at = ? WHERE id = 't-r'`, w.clock.Add(-PostFor-time.Hour).Format(time.RFC3339))
	default:
		w.exec(`UPDATE turns SET status = ?, completed_at = ? WHERE id = 't-r'`, c.turn, w.clock.Format(time.RFC3339))
	}
	if takesOver {
		// The head is what gets deleted.
		w.exec(`UPDATE pa_requests SET message_id = 'x' WHERE id = 'r'`)
		w.exec(`UPDATE pa_requests SET message_id = 'm-r' WHERE id = 'head'`)
	}
}
