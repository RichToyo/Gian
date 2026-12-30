package parequest

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// check looks for broken promises: section 3.2 of the plan, and that no message is lost.
func (w *world) check(over bool) (wrong []string) {
	w.Helper()
	bad := func(format string, args ...any) { wrong = append(wrong, fmt.Sprintf(format, args...)) }
	list := must(w.store.list(w.Context(), w.db.Reader(), `1`))
	byMessage, byID := map[string]Request{}, map[string]Request{}
	for _, r := range list {
		byMessage[r.MessageID], byID[r.ID] = r, r
	}
	at := func(id string) []int {
		var found []int
		for i, p := range w.im.posts {
			if p.ClientMsgID == id {
				found = append(found, i)
			}
		}
		return found
	}
	if w.im.changed > 0 {
		bad("the same ID with another text, %d times", w.im.changed)
	}
	for _, m := range w.sent {
		r, ok := byMessage[m.MessageID]
		if !ok {
			bad("%s is lost", m.MessageID)
			continue
		}
		if r.State.finished() == r.Finished.IsZero() || !r.State.takesAck() && r.Ack == AckOpen {
			bad("%s doesn't fit together: %+v", m.MessageID, r)
		}
		acks := at("pa1:" + r.ID + ":ack")
		if len(acks) > 1 || len(acks) == 1 && r.Ack != AckSent {
			bad("%s: %d acknowledgements, slot %s", m.MessageID, len(acks), r.Ack)
		}
		for _, ack := range acks {
			for _, p := range w.im.posts[m.after:ack] {
				if !strings.HasPrefix(p.ClientMsgID, "pa1:") && (p.RootID == r.RootID || p.RootID == "" || r.RootID == "") {
					bad("%s: acknowledgement behind %q", m.MessageID, p.Body)
				}
			}
		}
		switch r.State {
		case Merged:
			if head, ok := byID[r.MergedInto]; !ok || head.State == Merged {
				bad("%s hangs on %q: %+v", m.MessageID, r.MergedInto, head)
			}
		case Done:
			if r.Posts == 0 && r.Started && strings.TrimSpace(w.texts[r.TurnID]) != "" && len(at(answerID(r))) != 1 {
				bad("%s is done without its answer: %+v", m.MessageID, r)
			}
		case Failed, Expired, Cancelled:
		default:
			if over {
				bad("%s never ends: %+v", m.MessageID, r)
			}
		}
		if notice := fmt.Sprintf("pa1:%s:notice:%s:%d", r.ID, r.Reason, r.Epoch); over && r.State == Failed && len(at(notice)) != 1 {
			bad("%s failed, and the owner wasn't told: %+v", m.MessageID, r)
		}
	}
	// One request stands for a turn's text in each thread; the others point to it.
	heads := map[string]string{}
	for _, r := range list {
		if (r.State == Posting || r.State == Done) && r.Reason == "" && r.Posts == 0 && r.TurnID != "" && strings.TrimSpace(w.texts[r.TurnID]) != "" {
			key := r.TurnID + " in " + r.RootID
			if heads[key] != "" {
				bad("%s and %s both stand for turn %s", heads[key], r.MessageID, key)
			}
			heads[key] = r.MessageID
		}
	}
	finals := map[string]string{}
	for _, p := range w.im.posts {
		if turn, ok := strings.CutPrefix(p.Body, "answer "); ok {
			if key := turn + " in " + p.RootID; finals[key] != "" {
				bad("the text of turn %s twice", key)
			} else {
				finals[key] = p.ClientMsgID
			}
		}
	}
	return wrong
}

// read brings the messages again: the read position moves only after their requests are stored.
func (w *world) read() {
	w.Helper()
	for _, m := range w.sent {
		must(w.store.Create(w.Context(), m.Message))
	}
}

// goOn plays a Host that has nothing in its way, until nothing is left to do.
func (w *world) goOn() {
	w.Helper()
	w.read()
	must(w.store.Resume(w.Context(), bot, Quota))
	for range 200 {
		if again := w.settle(); !again.IsZero() {
			*w.clock = later(*w.clock, again)
			continue
		}
		var queue string
		_ = w.db.Reader().QueryRow(`SELECT id FROM queue_entries WHERE id NOT IN (SELECT queue_id FROM queue_entry_holds)`).Scan(&queue)
		if queue != "" {
			w.finish(w.drain(queue), "completed")
			continue
		}
		waiting := must(w.store.Waiting(w.Context(), bot))
		if len(waiting) == 0 {
			return
		}
		*w.clock = later(*w.clock, waiting[0].Next)
		if r, send, err := w.store.HandOver(w.Context(), waiting[0].ID); err != nil {
			w.Fatal(err)
		} else if send {
			turn := w.newTurn()
			w.deliver(r.DeliveryID, "running", turn, "")
			w.reserved(turn, "", r.DeliveryID)
			w.finish(turn, "completed")
		}
	}
	w.Fatal("it never ends")
}

// story has everything in it that writes: messages in one turn, one from the queue, a failed turn
// and its Retry, a message that can't be posted at first, one that the agent refuses, one that is held.
func (w *world) story() {
	first := w.ask("m1", "").ID
	turn := w.start(first)
	w.ack(first)
	second := w.ask("m2", "").ID
	w.steer(second, turn)
	w.say(turn, "", "in between")
	third := w.ask("m3", "").ID
	w.steer(third, turn)
	fourth := w.ask("m4", "").ID
	queue := w.queue(fourth)
	w.end(turn, "completed")

	turn = w.drain(queue)
	w.end(turn, "failed")
	must(w.store.Retry(w.Context(), fourth, 1))
	w.im.fail = offline
	w.end(w.start(fourth), "completed")
	w.im.fail = nil
	w.pass(time.Second)
	w.settle()

	fifth := w.ask("m5", "").ID
	w.handOver(fifth)
	w.pass(must(w.store.SendFailed(w.Context(), fifth, "")).Next.Sub(*w.clock))
	r := w.handOver(fifth)
	w.deliver(r.DeliveryID, "pre_dispatch_failed", "", "")
	must(w.store.SendFailed(w.Context(), fifth, ""))
	must(w.store.Hold(w.Context(), fifth, Quota, ""))
	w.settle()
	must(w.store.Resume(w.Context(), bot, Quota))
	w.end(w.start(fifth), "completed")
}

// Gian dies before or after each single write, and once more during the start after it.
func TestCrashAtEveryWrite(t *testing.T) {
	w := newWorld(t)
	begin := w.steps
	w.story()
	writes := w.steps - begin
	if wrong := w.check(true); wrong != nil {
		t.Fatal(strings.Join(wrong, "\n"))
	}
	if writes < 80 {
		t.Fatalf("only %d places to die", writes)
	}
	t.Logf("%d places to die", writes)
	for at := 1; at <= writes; at++ {
		for _, again := range []int{0, 1 + at%23} {
			t.Run(fmt.Sprintf("%d and %d", at, again), func(t *testing.T) {
				t.Parallel()
				w := newWorld(t)
				w.crashAt = w.steps + at
				if w.survives(w.story) {
					t.Fatal("it didn't die")
				}
				w.im.fail = nil
				if again > 0 {
					w.crashAt = w.steps + again
				}
				if !w.survives(func() { w.restart(); w.read() }) {
					w.restart()
					w.read()
				}
				if wrong := w.check(false); wrong != nil {
					t.Fatal(strings.Join(wrong, "\n"))
				}
				if !w.survives(w.goOn) {
					w.restart()
					w.goOn()
				}
				if wrong := w.check(true); wrong != nil {
					t.Fatalf("%s\n%q", strings.Join(wrong, "\n"), w.im.said())
				}
				w.crash()
				w.restart()
				if wrong := w.check(true); wrong != nil {
					t.Fatalf("after another start: %s\n%q", strings.Join(wrong, "\n"), w.im.said())
				}
			})
		}
	}
}

// chance lets things happen in a random order, as long as they can happen in a real Host.
type chance struct {
	*world
	*rand.Rand
	log      []string
	turn     string            // that runs now
	place    string            // its thread
	steering map[string]string // requests on their way into a turn, with that turn
	unsent   []string          // requests whose turn the agent refused, before the caller knows
	messages int
}

func (c *chance) some(state ...State) string {
	list := must(c.store.list(c.Context(), c.db.Reader(), `1`))
	list = slices.DeleteFunc(list, func(r Request) bool { return !slices.Contains(state, r.State) })
	if len(list) == 0 {
		return ""
	}
	return list[c.IntN(len(list))].ID
}

func (c *chance) scalar(query string, args ...any) (s string) {
	_ = c.db.Reader().QueryRow(query, args...).Scan(&s)
	return s
}

// tolerate accepts that an event comes at a time at which it is refused.
func (c *chance) tolerate(err error) {
	var in *InQueueError
	if err != nil && !errors.Is(err, ErrRefused) && !errors.As(err, &in) {
		c.Fatal(err)
	}
}

func (c *chance) handOverNext() string {
	waiting := must(c.store.Waiting(c.Context(), bot))
	if len(waiting) == 0 || waiting[0].Next.After(*c.clock) || len(c.steering)+len(c.unsent) > 0 {
		return "nothing to hand over"
	}
	r, send, err := c.store.HandOver(c.Context(), waiting[0].ID)
	c.tolerate(err)
	if !send {
		return "handed over already"
	}
	name := r.MessageID
	switch what := c.IntN(10); {
	case what == 0:
		must(c.store.SendFailed(c.Context(), r.ID, "no connection"))
		return "no connection for " + name
	case c.turn != "" && (what < 4 || r.RootID != c.place):
		c.exec(`INSERT INTO queue_entries (id, session_id, position, text) VALUES (?, 's1', 1, 'x')`, "q-"+r.DeliveryID)
		c.deliver(r.DeliveryID, "queued", "", "q-"+r.DeliveryID)
		return "queued " + name
	case c.turn != "":
		c.deliver(r.DeliveryID, "dispatching", c.turn, "")
		c.steering[r.ID] = c.turn
		return "steering " + name
	case what == 1:
		c.deliver(r.DeliveryID, "running", c.begin(r.RootID), "")
		c.reserved(c.turn, "", r.DeliveryID)
		c.exec(`UPDATE tool_deliveries SET state = 'pre_dispatch_failed' WHERE id = ?`, r.DeliveryID)
		c.finish(c.turn, "failed")
		c.turn, c.unsent = "", append(c.unsent, r.ID)
		return "the agent refuses " + name
	}
	c.deliver(r.DeliveryID, "running", c.begin(r.RootID), "")
	c.reserved(c.turn, "", r.DeliveryID)
	return "turn " + c.turn + " with " + name
}

func (c *chance) begin(place string) string {
	c.turn, c.place = c.newTurn(), place
	if c.IntN(5) == 0 {
		c.texts[c.turn] = ""
	}
	return c.turn
}

func (c *chance) next() string {
	ctx := c.Context()
	switch what := c.IntN(100); {
	case what < 18:
		c.messages++
		name := fmt.Sprintf("m%d", c.messages)
		m := Message{BotID: bot, ConversationID: conv, RootID: []string{"", "", "m0"}[c.IntN(3)], MessageID: name, Owner: c.IntN(6) > 0, Front: c.IntN(4) > 0, SentAt: *c.clock}
		if c.IntN(8) == 0 {
			m.Hold = Quota
		}
		c.sent = append(c.sent, sentMessage{m, len(c.im.posts)})
		must(c.store.Create(ctx, m))
		return "message " + name + " in " + m.RootID
	case what < 38:
		return c.handOverNext()
	case what < 46:
		for id, turn := range c.steering {
			delete(c.steering, id)
			delivery := c.get(id).DeliveryID
			if c.IntN(5) == 0 {
				c.exec(`UPDATE tool_deliveries SET state = 'ambiguous' WHERE id = ? AND state = 'dispatching'`, delivery)
				_, err := c.store.SendFailed(ctx, id, "no answer")
				c.tolerate(err)
				return "steering not confirmed"
			}
			c.exec(`UPDATE tool_deliveries SET state = 'steered' WHERE id = ? AND state = 'dispatching'`, delivery)
			_, err := c.store.Sent(ctx, id)
			c.tolerate(err)
			return "steered into " + turn
		}
		for _, id := range c.unsent {
			_, err := c.store.SendFailed(ctx, id, "refused")
			c.tolerate(err)
		}
		c.unsent = nil
		return "refusal known"
	case what < 52:
		if c.turn == "" {
			c.say("", []string{"", "m0"}[c.IntN(2)], "a report")
			return "a report"
		}
		c.say([]string{"", c.turn}[c.IntN(2)], c.place, "from "+c.turn)
		return "explicit message"
	case what < 60:
		if id := c.some(Received, Queued, Running); id != "" {
			_, err := c.post.Acknowledge(ctx, id, "On it")
			if c.im.fail == nil {
				c.tolerate(err)
			}
			return "System 1 writes for " + id
		}
	case what < 62:
		if id := c.some(allStates...); id != "" {
			c.tolerate(c.store.SkipAck(ctx, id))
			return "System 1's limit"
		}
	case what < 72:
		if turn := c.turn; turn != "" {
			status := []string{"completed", "completed", "completed", "failed", "stopped"}[c.IntN(5)]
			c.turn = ""
			c.finish(turn, status)
			if c.IntN(2) == 0 {
				c.settle()
			}
			return turn + " " + status
		}
		if c.IntN(4) == 0 {
			c.deliver("worker-"+c.begin("m9"), "running", c.turn, "")
			c.place = ""
			return "background turn " + c.turn
		}
	case what < 78:
		c.settle()
		return "settled"
	case what < 84:
		queue := c.scalar(`SELECT id FROM queue_entries ORDER BY rowid LIMIT 1`)
		if queue == "" || c.turn != "" {
			return "nothing in the queue"
		}
		delivery := c.scalar(`SELECT id FROM tool_deliveries WHERE queue_id = ? AND state = 'queued'`, queue)
		place := c.scalar(`SELECT root_id FROM pa_requests WHERE s2_delivery_id = ?`, delivery)
		if c.scalar(`SELECT queue_id FROM queue_entry_holds WHERE queue_id = ?`, queue) == "" || c.IntN(3) == 0 { // or the owner sends it
			c.exec(`DELETE FROM queue_entry_holds WHERE queue_id = ?`, queue)
			turn := c.begin(place)
			c.exec(`INSERT INTO queue_entry_claims (queue_id, session_id, delivery_id) VALUES (?, 's1', ?)`, queue, "try-"+turn)
			c.deliver("try-"+turn, "running", turn, queue)
			_, _, err := c.store.TurnReserved(ctx, sess, turn, queue, "try-"+turn)
			c.tolerate(err)
			c.confirmDrain(queue, "try-"+turn)
			return turn + " from the queue"
		}
	case what < 85:
		if queue := c.scalar(`SELECT id FROM queue_entries LIMIT 1`); queue != "" {
			c.exec(`UPDATE tool_deliveries SET state = 'stopped' WHERE queue_id = ? AND state = 'queued'`, queue)
			c.exec(`DELETE FROM queue_entries WHERE id = ?`, queue)
			return "taken out of the queue"
		}
	case what < 89:
		if id := c.some(Failed, Expired, Merged); id != "" {
			_, err := c.store.Retry(ctx, id, 1+c.IntN(3))
			c.tolerate(err)
			return "Retry of " + id
		}
	case what < 91:
		if id := c.some(Received, Queued); id != "" && c.steering[id] == "" {
			_, err := c.store.Hold(ctx, id, Quota, "")
			c.tolerate(err)
			return "held"
		}
	case what < 93:
		must(c.store.Resume(ctx, bot, Quota))
		return "resumed"
	case what < 94:
		if id := c.some(allStates...); id != "" {
			_, err := c.store.Remove(ctx, id)
			c.tolerate(err)
			return "removed " + id
		}
	case what < 97:
		if len(c.sent) > 0 {
			m := c.sent[c.IntN(len(c.sent))].MessageID
			if head := c.scalar(`SELECT message_id FROM pa_requests WHERE finished_at IS NULL AND id IN (SELECT merged_into FROM pa_requests)`); head != "" {
				m = head // the rare case is the interesting one
			}
			rs, queued, err := c.store.MessageDeleted(ctx, conv, m)
			c.must(err)
			for _, r := range rs {
				if left := must(c.store.list(ctx, c.db.Reader(), `merged_into = ?`, r.ID)); len(left) > 0 {
					c.Fatalf("%s was deleted, and %s still waits for its answer", m, left[0].MessageID)
				}
			}
			for _, q := range queued { // whoever deletes it takes it out of the queue as well
				c.exec(`UPDATE tool_deliveries SET state = 'stopped' WHERE queue_id = ?`, q.QueueID)
				c.exec(`DELETE FROM queue_entries WHERE id = ?`, q.QueueID)
			}
			return "deleted " + m
		}
	case what < 98:
		if c.im.fail = nil; c.IntN(2) == 0 {
			c.im.fail = offline
		}
		return "messenger comes or goes"
	case what < 99 || c.IntN(3) > 0:
	default:
		c.dies()
		return "Gian starts again"
	}
	return "nothing"
}

// forget makes the world new without a new database.
func (c *chance) forget(t *testing.T, seed int) {
	c.T, c.Rand = t, rand.New(rand.NewPCG(uint64(seed), 90))
	c.exec(`DELETE FROM pa_requests; DELETE FROM queue_entries; DELETE FROM tool_deliveries; DELETE FROM turns`)
	c.im.posts, c.im.byID, c.im.fail = nil, map[string]contract.SendMessageCmd{}, nil
	c.sent, c.log, c.turn, c.unsent, c.turns, c.messages = nil, nil, "", nil, 0, 0
	clear(c.steering)
}

// Thousands of random orders. A failure names its seed and what happened; to see it again, run
// -run 'TestRandomOrders/./seed=N$'.
func TestRandomOrders(t *testing.T) {
	const groups = 4 // more are not faster
	seeds := 2000
	if testing.Short() {
		seeds = 200
	}
	for group := range groups {
		t.Run(fmt.Sprint(group), func(t *testing.T) {
			t.Parallel()
			c := &chance{world: newWorld(t), steering: map[string]string{}}
			for seed := group; seed < seeds; seed += groups {
				if !t.Run(fmt.Sprintf("seed=%d", seed), func(t *testing.T) { c.order(t, seed) }) {
					return
				}
			}
		})
	}
}

func (c *chance) order(t *testing.T, seed int) {
	c.forget(t, seed)
	c.alone = func() (bool, error) { return c.IntN(8) > 0, nil }
	fail := func(wrong []string) {
		t.Helper()
		if wrong != nil {
			t.Fatalf("seed %d:\n%s\n\n%s\n\n%s", seed, strings.Join(wrong, "\n"), strings.Join(c.log, "\n"), strings.Join(c.im.said(), "\n"))
		}
	}
	defer func() {
		if p := recover(); p != nil {
			t.Fatalf("seed %d: %v\n%s", seed, p, strings.Join(c.log, "\n"))
		}
	}()
	for range 40 {
		c.log = append(c.log, c.next())
		c.pass(time.Duration(c.IntN(8000)) * time.Millisecond)
		if c.IntN(40) == 0 {
			c.pass(2 * MaxAge)
		}
		fail(c.check(false))
	}
	// Now everything works again.
	c.im.fail = nil
	if c.turn != "" {
		c.finish(c.turn, "completed")
	}
	// Nobody is left to confirm what was on its way, and a notice that failed four times waits for a start.
	waits := c.scalar(`SELECT id FROM pa_requests WHERE notice_state = 'due' AND next_attempt_at IS NULL`) != ""
	if c.IntN(3) == 0 || len(c.steering)+len(c.unsent) > 0 || waits {
		c.dies()
	}
	c.goOn()
	fail(c.check(true))
}

func (c *chance) dies() {
	db := c.db
	c.crash()
	_ = db.Close()
	c.turn, c.unsent = "", nil
	clear(c.steering)
	c.restart()
}

// Everything that can happen to a new message at once: 1,000 rounds of System 1's text, a message
// of System 2, System 1's limit, the end of the turn, and a second message. Whatever wins, an
// acknowledgement never stands behind a message of System 2.
func TestRaces(t *testing.T) {
	w := newWorld(t)
	w.im.point = nil
	w.store.commit = nil
	w.clock = new(time.Time)
	*w.clock = time.Date(2027, 1, 4, 9, 0, 0, 0, time.UTC)
	acks, finals := 0, 0
	for round := range 1000 {
		place := fmt.Sprintf("c-%d", round)
		m := Message{BotID: bot, ConversationID: place, MessageID: "m1", Key: place + "-1", Owner: true, Front: true, SentAt: *w.clock}
		first := must(w.store.Create(t.Context(), m))
		w.sent = append(w.sent[:0], sentMessage{m, len(w.im.posts)})
		turn := w.start(first.ID)
		said := round%2 == 0
		begin := make(chan struct{})
		done := make(chan error)
		together := []func() error{
			func() error { _, err := w.post.Acknowledge(t.Context(), first.ID, "On it"); return err },
			func() error {
				if err := w.store.SkipAck(t.Context(), first.ID); round%3 == 0 && !errors.Is(err, ErrRefused) {
					return err
				}
				return nil
			},
			func() error {
				if !said {
					return nil
				}
				_, err := w.post.Say(t.Context(), bot, turn, contract.SendMessageCmd{ClientMsgID: "say", ConversationID: place, Body: "here"})
				return err
			},
			func() error {
				if _, err := w.db.Writer().Exec(`UPDATE turns SET status = 'completed', completed_at = ? WHERE id = ?`, w.clock.Format(time.RFC3339), turn); err != nil {
					return err
				}
				_, err := w.post.Settle(t.Context(), bot)
				return err
			},
			func() error { _, err := w.post.Settle(t.Context(), bot); return err },
			func() error {
				m := m
				m.MessageID, m.Key, m.RootID = "m2", place+"-2", "m1"
				second, err := w.store.Create(t.Context(), m)
				if err == nil {
					_, err = w.post.Acknowledge(t.Context(), second.ID, "On it")
				}
				return err
			},
		}
		for _, one := range together {
			go func() { <-begin; done <- one() }()
		}
		if round%3 != 0 {
			together[1] = nil
		}
		close(begin)
		for range together {
			if err := <-done; err != nil {
				t.Error(err)
			}
		}
		w.settle()
		posts := w.im.posts[w.sent[0].after:]
		rs := must(w.store.list(t.Context(), w.db.Reader(), `conversation_id = ?`, place))
		if len(rs) != 2 || rs[0].State != Done {
			t.Fatalf("round %d: %+v", round, rs)
		}
		answers, spoken := 0, false
		for _, p := range posts {
			switch {
			case !strings.HasSuffix(p.ClientMsgID, ":ack"):
				spoken = true
				if strings.HasPrefix(p.ClientMsgID, answerPrefix) {
					answers++
				}
			case spoken && p.ClientMsgID == "pa1:"+first.ID+":ack":
				t.Fatalf("round %d: an acknowledgement behind a message of System 2: %+v", round, posts)
			default:
				acks++
			}
		}
		if answers > 1 || answers == 0 && !said || answers == 1 && rs[0].Posts > 0 {
			t.Fatalf("round %d: %d final texts, %d messages", round, answers, rs[0].Posts)
		}
		finals += answers
		for _, r := range rs {
			handed := slices.ContainsFunc(posts, func(p contract.SendMessageCmd) bool { return p.ClientMsgID == "pa1:"+r.ID+":ack" })
			if handed != (r.Ack == AckSent) {
				t.Fatalf("round %d: posted %t, slot %s", round, handed, r.Ack)
			}
		}
		w.must(func() error { _, err := w.store.Remove(t.Context(), rs[1].ID); return err }())
		w.pass(time.Minute)
	}
	if acks == 0 || finals < 500 || finals == 1000 {
		t.Fatalf("the race is always won by the same: %d acknowledgements, %d final texts", acks, finals)
	}
	t.Logf("%d acknowledgements, %d final texts", acks, finals)
}

// Many clicks, many callers: one of them gets through.
func TestOnlyOneGetsThrough(t *testing.T) {
	w := newWorld(t)
	w.im.point = nil
	w.store.commit = nil
	for round := range 100 {
		id := ""
		race := func(name string, one func() (bool, error)) {
			t.Helper()
			begin, done := make(chan struct{}), make(chan bool)
			for range 8 {
				go func() {
					<-begin
					ok, err := one()
					if err != nil && !errors.Is(err, ErrRefused) {
						t.Error(err)
					}
					done <- ok && err == nil
				}()
			}
			close(begin)
			won := 0
			for range 8 {
				if <-done {
					won++
				}
			}
			if won != 1 {
				t.Fatalf("round %d, %s: %d got through", round, name, won)
			}
		}
		m := Message{BotID: bot, ConversationID: conv, RootID: fmt.Sprint(round), MessageID: fmt.Sprintf("m%d", round), Owner: true, Front: true, SentAt: *w.clock}
		race("message", func() (bool, error) { c, err := w.store.Create(t.Context(), m); return c.New, err })
		id = must(one(w.store.list(t.Context(), w.db.Reader(), `message_id = ?`, m.MessageID))).ID
		race("hand-over", func() (bool, error) { _, send, err := w.store.HandOver(t.Context(), id); return send, err })
		race("acknowledgement", func() (bool, error) { return w.post.Acknowledge(t.Context(), id, "On it") })
		must(w.store.SendFailed(t.Context(), id, ""))
		w.exec(`UPDATE pa_requests SET state = 'failed', finished_at = updated_at WHERE id = ?`, id)
		race("Retry", func() (bool, error) { r, err := w.store.Retry(t.Context(), id, 1); return r.Epoch == 2, err })
		turn := w.start(id)
		w.finish(turn, "completed")
		posts := len(w.im.posts)
		race("answer", func() (bool, error) {
			_, err := w.post.Settle(t.Context(), bot)
			w.im.mu.Lock()
			defer w.im.mu.Unlock()
			if err == nil && len(w.im.posts) == posts+1 {
				posts = -1
				return true, nil
			}
			return false, err
		})
		if w.im.changed != 0 || len(w.im.byID) != len(w.im.posts) {
			t.Fatal("posted twice")
		}
	}
}
