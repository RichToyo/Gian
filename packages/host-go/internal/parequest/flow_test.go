package parequest

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

func offline(contract.SendMessageCmd) error { return errors.New("offline") }

func TestOneMessage(t *testing.T) {
	w := newWorld(t)
	c := w.ask("m1", "")
	if !c.New || c.Ack != AckOpen || c.State != Received {
		t.Fatalf("%+v", c)
	}
	if again := w.ask("m1", ""); again.New || again.ID != c.ID {
		t.Fatalf("a second request: %+v", again)
	}
	turn := w.start(c.ID)
	if !w.ack(c.ID) || w.ack(c.ID) {
		t.Fatal("the slot takes one text")
	}
	w.end(turn, "completed")
	w.settle()
	w.is(c.ID, "done sent")
	w.posted("ack: On it", "final: answer t1")
	if waiting := must(w.store.Waiting(t.Context(), bot)); len(waiting) != 0 {
		t.Fatalf("%+v", waiting)
	}
}

func TestThreeMessagesInOneTurn(t *testing.T) {
	three := func(t *testing.T, sayAfter int) (*world, [3]string, string) {
		w := newWorld(t)
		var ids [3]string
		var turn string
		for i, m := range []string{"m1", "m2", "m3"} {
			w.pass(time.Second)
			if ids[i] = w.ask(m, "").ID; i == 0 {
				turn = w.start(ids[0])
			} else {
				w.steer(ids[i], turn)
			}
			if i+1 == sayAfter {
				w.say(turn, "m2", "for the first two")
			}
		}
		return w, ids, turn
	}
	t.Run("one text for all", func(t *testing.T) {
		w, ids, turn := three(t, 0)
		w.end(turn, "completed")
		w.settle() // the event comes twice
		w.must(w.store.turnEnded(t.Context(), turn, true, nil))
		w.settle()
		w.is(ids[0], "done skipped")
		w.is(ids[1], "merged skipped")
		w.is(ids[2], "merged skipped")
		w.posted("final: answer t1")
		if group := must(w.store.Group(t.Context(), ids[2])); len(group) != 3 || group[0].ID != ids[0] || group[2].ID != ids[2] {
			t.Fatalf("%+v", group)
		}
	})
	t.Run("a message before the third", func(t *testing.T) {
		w, ids, turn := three(t, 2)
		w.end(turn, "completed")
		for _, id := range ids {
			w.is(id, "done skipped")
		}
		w.posted("message in m2: for the first two", "final: answer t1")
		if first, third := w.get(ids[0]), w.get(ids[2]); first.Posts != 1 || third.Posts != 0 {
			t.Fatalf("%+v\n%+v", first, third)
		}
	})
	t.Run("a message after all", func(t *testing.T) {
		w, ids, turn := three(t, 3)
		w.end(turn, "completed")
		w.is(ids[2], "done skipped")
		w.posted("message in m2: for the first two")
	})
	t.Run("nothing to say", func(t *testing.T) {
		w, ids, turn := three(t, 0)
		w.texts[turn] = " \n"
		w.end(turn, "completed")
		w.is(ids[0], "done skipped")
		w.is(ids[1], "merged skipped")
		w.posted()
	})
	t.Run("a failed turn", func(t *testing.T) {
		w, ids, turn := three(t, 0)
		w.texts[turn] = ""
		w.end(turn, "failed")
		w.settle()
		w.is(ids[0], "failed turn_failed skipped")
		w.is(ids[1], "merged skipped")
		w.posted("notice: turn_failed the agent broke down")
	})
	t.Run("what a failed turn had written", func(t *testing.T) {
		w, ids, turn := three(t, 0)
		w.end(turn, "failed")
		w.is(ids[0], "failed turn_failed skipped")
		w.posted("final: answer t1", "notice: turn_failed the agent broke down")
	})
	t.Run("a stopped turn", func(t *testing.T) {
		w, ids, turn := three(t, 0)
		w.end(turn, "stopped")
		for _, id := range ids {
			w.is(id, "cancelled stopped skipped")
		}
		w.posted("final: answer t1")
	})
}

// A turn can take in a message and be over before the agent confirms it. The text it wrote is the
// answer to that one, too, and isn't posted again.
func TestConfirmedAfterItsTurn(t *testing.T) {
	w := newWorld(t)
	first, second := w.ask("m1", "").ID, w.ask("m2", "").ID
	turn := w.start(first)
	r := w.handOver(second)
	w.deliver(r.DeliveryID, "dispatching", turn, "")
	w.end(turn, "completed")
	w.is(second, "main_queued skipped")
	w.exec(`UPDATE tool_deliveries SET state = 'steered' WHERE id = ?`, r.DeliveryID)
	must(w.store.Sent(t.Context(), second))
	w.settle()
	w.is(second, "merged skipped")
	w.posted("final: answer t1")
}

// Retry sends all messages of the group again, in a new run that has no acknowledgement.
func TestRetryOfAFailedTurn(t *testing.T) {
	w := newWorld(t)
	first := w.ask("m1", "").ID
	turn := w.start(first)
	w.ack(first)
	w.pass(time.Second)
	second := w.ask("m2", "").ID
	w.steer(second, turn)
	w.texts[turn] = ""
	w.end(turn, "failed")

	w.pass(time.Hour)
	r := must(w.store.Retry(t.Context(), second, 1)) // on any message of the group
	if r.ID != first || r.Epoch != 2 || r.State != Queued || !r.Finished.IsZero() || r.Ack != AckSent {
		t.Fatalf("%+v", r)
	}
	if _, err := w.store.Retry(t.Context(), first, 1); !errors.Is(err, ErrRefused) {
		t.Fatalf("the second click: %v", err)
	}
	// The end of the old turn comes late and changes nothing.
	w.must(w.store.turnEnded(t.Context(), turn, true, nil))
	w.settle()
	w.is(first, "main_queued sent")
	if w.ack(first) {
		t.Fatal("a second acknowledgement")
	}
	if waiting := must(w.store.Waiting(t.Context(), bot)); len(waiting) != 1 || waiting[0].ID != first {
		t.Fatalf("%+v", waiting)
	}
	r = w.handOver(first)
	if !strings.HasSuffix(r.DeliveryID, ":main:2:1") {
		t.Fatal(r.DeliveryID)
	}
	if group := must(w.store.Group(t.Context(), first)); len(group) != 2 || group[1].ID != second {
		t.Fatalf("%+v", group)
	}
	again := w.newTurn()
	w.deliver(r.DeliveryID, "running", again, "")
	w.reserved(again, "", r.DeliveryID)
	w.texts[again] = ""
	w.end(again, "failed")
	// Somebody still looks at the first failure.
	if _, err := w.store.Retry(t.Context(), first, 1); !errors.Is(err, ErrRefused) {
		t.Fatalf("Retry of a run that is over: %v", err)
	}
	must(w.store.Retry(t.Context(), first, 2))
	again = w.start(first)
	w.end(again, "completed")
	w.is(first, "done sent")
	w.posted("ack: On it", "notice: turn_failed the agent broke down", "notice: turn_failed the agent broke down", "final: answer "+again)
}

func TestRetryPostsTheSameText(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	turn := w.start(id)
	var tried []contract.SendMessageCmd
	w.im.fail = func(cmd contract.SendMessageCmd) error { tried = append(tried, cmd); return offline(cmd) }
	w.finish(turn, "completed")
	for at := w.settle(); w.get(id).State == Posting; at = w.settle() {
		*w.clock = at
	}
	w.is(id, "failed post_failed skipped")
	w.im.fail = nil
	w.settle() // the notice may go out by now
	r := must(w.store.Retry(t.Context(), id, 1))
	if r.Epoch != 1 || r.State != Posting {
		t.Fatalf("%+v", r)
	}
	if waiting := must(w.store.Waiting(t.Context(), bot)); len(waiting) != 0 {
		t.Fatalf("System 2 would start again: %+v", waiting)
	}
	w.settle()
	w.is(id, "done skipped")
	last := w.im.posts[len(w.im.posts)-1]
	if finals := tried[:len(PostRetries)+1]; finals[0].ClientMsgID != last.ClientMsgID || finals[3].Body != last.Body {
		t.Fatalf("%+v\n%+v", tried, last)
	}
	// The messenger really refuses the ID with another text.
	last.Body = "changed"
	if _, err := w.im.SendMessage(t.Context(), last); err == nil {
		t.Fatal("not refused")
	}
}

// While the old message still waits in the session's queue, a new one could reach the agent twice.
func TestRetryNeedsTheOldMessageOutOfTheQueue(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	queue := w.queue(id)
	w.exec(`INSERT INTO queue_entry_holds (queue_id, session_id, reason) VALUES (?, 's1', 'set aside')`, queue)
	w.settle()
	w.is(id, "failed not_delivered skipped")
	var in *InQueueError
	if _, err := w.store.Retry(t.Context(), id, 1); !errors.As(err, &in) || in.QueueID != queue || in.SessionID != sess {
		t.Fatalf("%v", err)
	}
	// The owner may also send it from there.
	w.end(w.drain(queue), "completed")
	w.is(id, "done skipped")
}

func TestAckHintRequiresConfirmedDelivery(t *testing.T) {
	w := newWorld(t)
	first := w.ask("one", "root")
	second := w.ask("two", "root")
	if !second.Covered || w.post.AckDelivered(first.Request, false) || w.post.AckDelivered(second.Request, true) {
		t.Fatal("open slots must not silence S2")
	}
	w.im.point = func(where string) {
		if where == "before post" {
			r := w.get(first.ID)
			if r.Ack != AckSent || w.post.AckDelivered(r, false) || w.post.AckDelivered(second.Request, true) {
				t.Fatal("a reservation is not an IM receipt")
			}
		}
	}
	if !w.ack(first.ID) || !w.post.AckDelivered(first.Request, false) || !w.post.AckDelivered(second.Request, true) {
		t.Fatal("missing confirmed acknowledgement")
	}
	other := second.Request
	other.RootID = "another"
	if w.post.AckDelivered(other, true) {
		t.Fatal("receipt crossed thread boundaries")
	}
	w.pass(AckGap)
	if w.post.AckDelivered(second.Request, true) {
		t.Fatal("stale acknowledgement")
	}
}

func TestQuickMessagesGetOneAcknowledgement(t *testing.T) {
	w := newWorld(t)
	first := w.ask("m1", "")
	w.pass(time.Second)
	if second := w.ask("m2", ""); second.Ack != AckSkipped || !second.Covered {
		t.Fatalf("while the first one is being written: %+v", second)
	}
	if elsewhere := w.ask("m3", "m0"); elsewhere.Ack != AckOpen || elsewhere.Covered {
		t.Fatalf("in another thread: %+v", elsewhere)
	}
	w.handOver(first.ID)
	w.ack(first.ID)
	w.pass(AckGap - time.Second)
	if third := w.ask("m4", ""); third.Ack != AckSkipped || !third.Covered {
		t.Fatalf("within 30 seconds: %+v", third)
	}
	w.pass(2 * time.Second)
	next := w.ask("m5", "")
	if next.Ack != AckOpen || next.Covered {
		t.Fatalf("after 30 seconds: %+v", next)
	}
	// A slot whose limit is over is no reason to stay silent, even if nobody closed it.
	w.pass(FrontLimit)
	if after := w.ask("m6", ""); after.Ack != AckOpen {
		t.Fatalf("after a slot nobody closed: %+v", after)
	}
	if w.ack(next.ID) {
		t.Fatal("after its limit")
	}
}

func TestWhoGetsAnAcknowledgement(t *testing.T) {
	w := newWorld(t)
	for name, change := range map[string]func(*Message){
		"System 1 is off": func(m *Message) { m.Front = false },
		"not the owner":   func(m *Message) { m.Owner = false },
		"held":            func(m *Message) { m.Hold = Quota },
		"read late":       func(m *Message) { m.SentAt = m.SentAt.Add(-FrontLimit) },
	} {
		m := Message{BotID: bot, ConversationID: conv, RootID: name, MessageID: name, Owner: true, Front: true, SentAt: *w.clock}
		change(&m)
		if c := must(w.store.Create(t.Context(), m)); c.Ack != AckSkipped || c.Covered {
			t.Errorf("%s: %+v", name, c)
		}
	}
	// The limit counts from the message, not from when Gian read it. A clock ahead changes nothing.
	m := Message{BotID: bot, ConversationID: conv, RootID: "a", MessageID: "a", Owner: true, Front: true, SentAt: w.clock.Add(-4 * time.Second)}
	if c := must(w.store.Create(t.Context(), m)); !c.FrontDue.Equal(w.clock.Add(6 * time.Second)) {
		t.Errorf("%+v", c)
	}
	m = Message{BotID: bot, ConversationID: conv, RootID: "b", MessageID: "b", Owner: true, Front: true, SentAt: w.clock.Add(time.Hour)}
	if c := must(w.store.Create(t.Context(), m)); !c.FrontDue.Equal(w.clock.Add(FrontLimit)) || !c.ActiveSince.Equal(*w.clock) {
		t.Errorf("%+v", c)
	}
}

// An acknowledgement needs its scope at the moment it is posted, and somebody who checks it.
func TestAcknowledgementAsksForItsScope(t *testing.T) {
	for name, alone := range map[string]func() (bool, error){
		"somebody joined": func() (bool, error) { return false, nil },
		"unknown":         func() (bool, error) { return true, errors.New("no list of members") },
	} {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		w.handOver(id)
		w.alone = alone
		if ok, _ := w.post.Acknowledge(t.Context(), id, "On it"); ok {
			t.Errorf("%s: posted", name)
		}
		w.is(id, "main_queued skipped")
		w.posted()
	}
	w := newWorld(t)
	id := w.ask("m1", "").ID
	w.post.opt.Alone = nil
	if w.ack(id) {
		t.Error("without a rule: posted")
	}
}

func TestAckRejectedDuringCancellation(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	w.im.fail = func(contract.SendMessageCmd) error {
		cancel()
		return ErrAckNotPosted
	}
	if ok, err := w.post.Acknowledge(ctx, id, "On it"); ok || !errors.Is(err, ErrAckNotPosted) {
		t.Fatal(ok, err)
	}
	if r := w.get(id); r.Ack != AckSkipped || !r.AckAt.IsZero() {
		t.Fatalf("rejected ack: %+v", r)
	}
	w.posted()
}

// If the messenger refuses the acknowledgement or can't be reached, there is none.
func TestAcknowledgementIsNeverRepeated(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	turn := w.start(id)
	w.im.fail = offline
	if ok, err := w.post.Acknowledge(t.Context(), id, "On it"); ok || err == nil {
		t.Fatal(ok, err)
	}
	w.im.fail = nil
	if w.post.AckDelivered(w.get(id), false) || w.post.AckDelivered(w.ask("m2", "").Request, true) {
		t.Fatal("uncertain post suppressed S2")
	}
	if w.ack(id) {
		t.Fatal("repeated")
	}
	w.end(turn, "completed")
	w.posted("final: answer t1")
}

// Gap 1: System 2 answers a message in the thread below it. The request has no thread then, and
// the answer has one. Both rules have to know that, or an answer would be followed by an
// acknowledgement and by the final text.
func TestThreads(t *testing.T) {
	for _, c := range []struct {
		request, answer string
		same            bool
	}{
		{"", "", true}, {"", "m1", true}, {"m0", "", true}, {"m0", "m0", true}, {"m0", "m1", false},
	} {
		w := newWorld(t)
		r := w.ask("m1", c.request)
		turn := w.start(r.ID)
		w.say(turn, c.answer, "here")
		if got := w.get(r.ID); (got.Posts == 1) != c.same || (got.Ack == AckSkipped) != c.same {
			t.Errorf("message in %q, answer in %q: %+v", c.request, c.answer, got)
		}
		if w.ack(r.ID) == c.same {
			t.Errorf("message in %q, answer in %q: wrong acknowledgement", c.request, c.answer)
		}
		w.end(turn, "completed")
		if finals := strings.Count(strings.Join(w.im.said(), "\n"), "final"); (finals == 0) != c.same {
			t.Errorf("message in %q, answer in %q: %q", c.request, c.answer, w.im.said())
		}
	}
}

// A message of System 2 in a turn of its own closes the slot of the message that waits, but is no
// answer to it.
func TestMessageFromAnotherTurn(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	queue := w.queue(id)
	w.say("another", "", "a report")
	if w.ack(id) {
		t.Fatal("an acknowledgement behind a message of System 2")
	}
	w.end(w.drain(queue), "completed")
	w.is(id, "done skipped")
	w.posted("message: a report", "final: answer t2")
}

// The agent can answer a message before it confirms that it got it.
func TestAnswerBeforeTheConfirmation(t *testing.T) {
	w := newWorld(t)
	first, second := w.ask("m1", "").ID, w.ask("m2", "m2").ID
	turn := w.start(first)
	r := w.handOver(second)
	w.deliver(r.DeliveryID, "dispatching", turn, "")
	w.say("", "m2", "for the second")
	if got := w.get(second); got.Posts != 1 {
		t.Fatalf("%+v", got)
	}
	if got := w.get(first); got.Posts != 1 { // it has no thread, so this counts for it, too
		t.Fatalf("%+v", got)
	}
}

// If the message can't be posted, it is no answer, and the final text still goes out.
func TestMessageThatFailed(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	turn := w.start(id)
	w.im.fail = offline
	if _, err := w.post.Say(t.Context(), bot, turn, contract.SendMessageCmd{ClientMsgID: "x", ConversationID: conv}); err == nil {
		t.Fatal("no error")
	}
	w.im.fail = nil
	w.end(turn, "completed")
	w.posted("final: answer t1")
}

// Gap 2: the age counts from the message, and from a Retry or the end of a hold.
func TestAge(t *testing.T) {
	w := newWorld(t)
	started := *w.clock
	old := Message{BotID: bot, ConversationID: conv, MessageID: "old", Owner: true, SentAt: started.Add(-MaxAge - time.Second)}
	c := must(w.store.Create(t.Context(), old))
	w.is(c.ID, "expired too_old skipped")
	young := Message{BotID: bot, ConversationID: conv, MessageID: "young", Owner: true, SentAt: started.Add(-MaxAge)}
	y := must(w.store.Create(t.Context(), young))
	w.is(y.ID, "received skipped")

	// Gian runs on. A message that waits is not dropped, however long it takes.
	waits := w.ask("m1", "").ID
	w.pass(3 * MaxAge)
	w.is(w.handOver(waits).ID, "main_queued open")

	// Nor one that was read late, because the messenger was away meanwhile.
	late := Message{BotID: bot, ConversationID: conv, MessageID: "late", Owner: true, Front: true, SentAt: started.Add(time.Minute)}
	if c := must(w.store.Create(t.Context(), late)); c.State != Received || c.Ack != AckSkipped {
		t.Fatalf("%+v", c)
	}

	// Then Gian starts again. What the owner sent off again isn't old, nor is what was held.
	held := w.ask("m2", "").ID
	must(w.store.Hold(t.Context(), held, Paused, ""))
	w.pass(48 * time.Hour)
	must(w.store.Resume(t.Context(), bot, Paused))
	r := must(w.store.Retry(t.Context(), c.ID, 1))
	if !r.Sent.Equal(old.SentAt) {
		t.Fatalf("the order of the messages changed: %+v", r)
	}
	w.pass(time.Minute)
	w.crash()
	w.restart()
	w.is(held, "main_queued skipped")
	w.is(c.ID, "main_queued skipped")
	w.is(waits, "expired too_old skipped")
}

// Gap 3: retry steps and crashes are counted apart, and both start anew when something else is due.
func TestTwoCounters(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	var waits []time.Duration
	for w.get(id).State != Failed {
		w.handOver(id)
		if r := must(w.store.SendFailed(t.Context(), id, "no connection")); r.State == Queued {
			waits = append(waits, r.Next.Sub(*w.clock))
			w.clock = &r.Next
		}
	}
	w.is(id, "failed not_delivered skipped")
	if len(waits) != 4 || waits[0] != 5*time.Second || waits[1] != 30*time.Second || waits[2] != 2*time.Minute || waits[3] != 10*time.Minute {
		t.Fatalf("%v", waits)
	}
	// Five hand-overs that came back with an error are no crash.
	must(w.store.Retry(t.Context(), id, 1))
	for i := 1; i <= MaxHandovers; i++ {
		if r := w.handOver(id); r.Handovers != i || r.Attempts != 0 {
			t.Fatalf("%+v", r)
		}
		w.crash()
		w.restart()
	}
	if _, send, _ := w.store.HandOver(t.Context(), id); send {
		t.Fatal("sent a fourth time")
	}
	w.is(id, "failed too_often skipped")

	// The steps used for sending don't count for posting.
	id = w.ask("m2", "").ID
	w.handOver(id)
	w.pass(must(w.store.SendFailed(t.Context(), id, "")).Next.Sub(*w.clock))
	turn := w.start(id)
	w.im.fail = offline
	w.finish(turn, "completed")
	w.settle()
	if r := w.get(id); r.Attempts != 1 || r.State != Posting {
		t.Fatalf("%+v", r)
	}
}

// Gap 5: a message for an assistant that may not work now is held from the start. It has no slot,
// and only the first of them tells the owner.
func TestHeldFromTheStart(t *testing.T) {
	w := newWorld(t)
	hold := func(id string) string {
		c := must(w.store.Create(t.Context(), Message{BotID: bot, ConversationID: conv, MessageID: id, Owner: true, Front: true, Hold: Quota, Detail: "until 5", SentAt: *w.clock}))
		w.pass(time.Second)
		return c.ID
	}
	first, second := hold("m1"), hold("m2")
	w.is(first, "held quota skipped")
	w.settle()
	w.posted("notice: quota until 5")
	if _, _, err := w.store.HandOver(t.Context(), first); !errors.Is(err, ErrRefused) {
		t.Fatal(err)
	}
	w.pass(time.Hour)
	w.crash()
	w.restart()
	w.is(second, "held quota skipped") // a start doesn't let it go
	if rs := must(w.store.Resume(t.Context(), bot, Paused)); len(rs) != 0 {
		t.Fatalf("%+v", rs)
	}
	if rs := must(w.store.Resume(t.Context(), bot, Quota)); len(rs) != 2 || rs[0].ID != first || rs[0].Epoch != 1 {
		t.Fatalf("%+v", rs)
	}
	w.end(w.start(first), "completed")
	w.end(w.start(second), "completed")
	w.is(second, "done skipped")
	w.posted("notice: quota until 5", "final: answer t1", "final: answer t2")
}

func TestHoldBeforeItIsSent(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	w.handOver(id)
	must(w.store.Hold(t.Context(), id, Quota, "")) // the session manager refused because of the quota
	w.is(id, "held quota skipped")
	must(w.store.Resume(t.Context(), bot, Quota))
	w.settle()
	w.posted() // it was over before the notice went out
	w.queue(id)
	if _, err := w.store.Hold(t.Context(), id, Quota, ""); !errors.Is(err, ErrRefused) {
		t.Fatalf("the session has it already: %v", err)
	}
}

// A message of a turn that wasn't about it is answered there with a message, or not at all.
func TestBackgroundTurn(t *testing.T) {
	steered := func(t *testing.T) (*world, string, string) {
		w := newWorld(t)
		turn := w.newTurn()
		w.deliver("worker-report", "running", turn, "")
		id := w.ask("m1", "").ID
		w.steer(id, turn)
		return w, id, turn
	}
	t.Run("no answer", func(t *testing.T) {
		w, id, turn := steered(t)
		w.end(turn, "completed")
		w.is(id, "failed no_reply skipped")
		w.posted("notice: no_reply")
	})
	t.Run("a message", func(t *testing.T) {
		w, id, turn := steered(t)
		w.say(turn, "", "here")
		w.end(turn, "completed")
		w.is(id, "done skipped")
		w.posted("message: here")
	})
	t.Run("a reaction", func(t *testing.T) {
		w, id, turn := steered(t)
		w.answered = func(r Request, turn Turn) bool { return r.ID == id && turn.Background && !turn.Late }
		w.end(turn, "completed")
		w.is(id, "done skipped")
		w.posted()
	})
	t.Run("nothing written", func(t *testing.T) {
		w, id, turn := steered(t)
		w.texts[turn] = ""
		w.end(turn, "completed")
		w.is(id, "done skipped")
	})
	t.Run("failed", func(t *testing.T) {
		w, id, turn := steered(t)
		w.end(turn, "failed")
		w.is(id, "failed turn_failed skipped")
		w.posted("notice: turn_failed the agent broke down")
	})
}

// If a turn has messages of several threads, nobody can tell what its text is about.
func TestSeveralThreadsInOneTurn(t *testing.T) {
	w := newWorld(t)
	first, second := w.ask("m1", "a").ID, w.ask("m2", "b").ID
	turn := w.start(first)
	w.steer(second, turn)
	w.say(turn, "b", "for the second")
	w.end(turn, "completed")
	w.is(first, "failed no_reply skipped")
	w.is(second, "done skipped")
	w.posted("message in b: for the second", "notice in a: no_reply")
}

func TestQueue(t *testing.T) {
	t.Run("sent later", func(t *testing.T) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		queue := w.queue(id)
		w.settle()
		w.is(id, "main_queued open")
		if waiting := must(w.store.Waiting(t.Context(), bot)); len(waiting) != 0 {
			t.Fatal("it would be sent twice")
		}
		w.end(w.drain(queue), "completed")
		w.is(id, "done skipped")
	})
	t.Run("the agent refuses the first try", func(t *testing.T) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		queue := w.queue(id)
		bad := w.newTurn()
		w.exec(`INSERT INTO queue_entry_claims (queue_id, session_id, delivery_id) VALUES (?, 's1', 'try')`, queue)
		w.deliver("try", "running", bad, queue)
		w.reserved(bad, queue, "try")
		w.exec(`UPDATE tool_deliveries SET state = 'pre_dispatch_failed' WHERE id = 'try'`)
		w.end(bad, "failed")
		w.is(id, "main_queued open")
		w.exec(`DELETE FROM queue_entry_claims`)
		w.end(w.drain(queue), "completed")
		w.is(id, "done skipped")
		w.posted("final: answer t2")
	})
	t.Run("its turn ends before the queue notes that it started", func(t *testing.T) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		queue, turn := w.queue(id), w.newTurn()
		w.exec(`INSERT INTO queue_entry_claims (queue_id, session_id, delivery_id) VALUES (?, 's1', 'try')`, queue)
		w.deliver("try", "running", turn, queue)
		w.reserved(turn, queue, "try")
		w.texts[turn] = ""
		w.end(turn, "failed")
		w.is(id, "failed turn_failed skipped") // not waiting: the agent had it
	})
	t.Run("taken out by the owner", func(t *testing.T) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		queue := w.queue(id)
		if _, err := w.store.Remove(t.Context(), id); !errors.Is(err, ErrRefused) {
			t.Fatalf("the queue has it: %v", err)
		}
		w.exec(`DELETE FROM queue_entries WHERE id = ?`, queue)
		w.exec(`UPDATE tool_deliveries SET state = 'stopped' WHERE queue_id = ?`, queue)
		w.settle()
		w.is(id, "cancelled skipped")
		w.posted()
	})
	t.Run("sent into the running turn", func(t *testing.T) {
		w := newWorld(t)
		first, second := w.ask("m1", "").ID, w.ask("m2", "").ID
		turn := w.start(first)
		w.queue(second)
		w.exec(`UPDATE tool_deliveries SET state = 'steered', turn_id = ? WHERE id = ?`, turn, w.get(second).DeliveryID)
		w.exec(`DELETE FROM queue_entries`)
		w.end(turn, "completed")
		w.is(first, "done skipped")
		w.is(second, "merged skipped")
		w.posted("final: answer t1")
	})
}

// The agent surely didn't get the message, although its turn was reserved.
func TestRefusedTurn(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	turn := w.start(id)
	w.exec(`UPDATE tool_deliveries SET state = 'pre_dispatch_failed'`)
	w.end(turn, "failed") // this comes first
	w.is(id, "main_running open")
	r := must(w.store.SendFailed(t.Context(), id, "refused"))
	if r.State != Queued || r.TurnID != "" || !r.Next.Equal(w.clock.Add(5*time.Second)) {
		t.Fatalf("%+v", r)
	}
	*w.clock = r.Next
	w.end(w.start(id), "completed")
	w.posted("final: answer t2")
}

func TestDeletedMessage(t *testing.T) {
	t.Run("the first of a group", func(t *testing.T) {
		w := newWorld(t)
		first, second, third := w.ask("m1", "").ID, w.ask("m2", "").ID, w.ask("m3", "").ID
		turn := w.start(first)
		w.steer(second, turn)
		w.steer(third, turn)
		w.im.fail = offline
		w.end(turn, "completed")
		w.im.fail = nil
		if rs := w.deleted("m1"); len(rs) != 1 || rs[0].State != Posting {
			t.Fatalf("%+v", rs)
		}
		w.is(first, "cancelled skipped")
		w.is(second, "posting skipped")
		if r := w.get(third); r.MergedInto != second {
			t.Fatalf("%+v", r)
		}
		w.pass(time.Second)
		w.settle()
		w.is(second, "done skipped")
		w.posted("final: answer t1")
	})
	t.Run("the second of a group that failed", func(t *testing.T) {
		w := newWorld(t)
		first, second := w.ask("m1", "").ID, w.ask("m2", "").ID
		turn := w.start(first)
		w.steer(second, turn)
		w.texts[turn] = ""
		w.end(turn, "failed")
		w.deleted("m2")
		w.is(second, "cancelled skipped")
		must(w.store.Retry(t.Context(), first, 1))
		if group := must(w.store.Group(t.Context(), first)); len(group) != 1 {
			t.Fatalf("sent again: %+v", group)
		}
	})
	t.Run("the one that started the turn", func(t *testing.T) {
		w := newWorld(t)
		first, second := w.ask("m1", "").ID, w.ask("m2", "").ID
		turn := w.start(first)
		w.steer(second, turn)
		w.deleted("m1")
		w.end(turn, "completed")
		w.is(second, "done skipped")
		w.posted("final: answer t1")
	})
	t.Run("while its answer is being posted", func(t *testing.T) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		turn := w.start(id)
		w.im.fail = func(contract.SendMessageCmd) error {
			w.deleted("m1")
			return nil
		}
		w.end(turn, "completed")
		w.is(id, "cancelled skipped")
	})
	t.Run("the assistant", func(t *testing.T) {
		w := newWorld(t)
		waits, runs := w.ask("m1", "").ID, w.ask("m2", "").ID
		turn := w.start(runs)
		w.must(w.store.BotDeleted(t.Context(), bot))
		w.end(turn, "completed")
		w.is(waits, "cancelled skipped")
		w.is(runs, "cancelled skipped")
		w.posted()
	})
}

func TestPostErrors(t *testing.T) {
	post := func(t *testing.T, fail func(contract.SendMessageCmd) error) (*world, string) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		w.im.fail = fail
		w.end(w.start(id), "completed")
		return w, id
	}
	code := func(c contract.ErrorCode) func(contract.SendMessageCmd) error {
		return func(cmd contract.SendMessageCmd) error {
			if strings.HasPrefix(cmd.ClientMsgID, answerPrefix) {
				return &contract.Error{Code: c}
			}
			return nil
		}
	}
	for _, c := range []contract.ErrorCode{contract.NotFound, contract.Forbidden, contract.Invalid} {
		w, id := post(t, code(c))
		w.is(id, "failed post_refused skipped")
		if said := w.im.said(); len(said) != 1 || !strings.HasPrefix(said[0], "notice: post_refused") {
			t.Errorf("%s: %q", c, said)
		}
	}
	t.Run("there already", func(t *testing.T) {
		w, id := post(t, code(contract.Conflict))
		w.is(id, "done skipped")
	})
	t.Run("archived", func(t *testing.T) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		w.im.archived[conv] = true
		w.end(w.start(id), "completed")
		w.is(id, "failed post_refused skipped")
		w.settle() // the notice is refused, too, and not tried for ever
		if r := w.get(id); r.noticeIs != noticeSent {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("offline", func(t *testing.T) {
		w := newWorld(t)
		first, second := w.ask("m1", "").ID, w.ask("m2", "").ID
		w.im.fail = offline
		w.end(w.start(first), "completed")
		again := w.settle()
		if want := w.clock.Add(time.Second); !again.Equal(want) {
			t.Fatalf("again at %v, want %v", again, want)
		}
		w.im.fail = nil
		w.end(w.start(second), "completed")
		w.posted() // the first one goes first
		*w.clock = again
		if again := w.settle(); !again.IsZero() {
			t.Fatal(again)
		}
		w.posted("final: answer t1", "final: answer t2")
	})
	t.Run("the text can't be read", func(t *testing.T) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		read := w.post.opt.Text
		w.post.opt.Text = func(context.Context, string) (string, error) { return "", errors.New("database is locked") }
		w.end(w.start(id), "completed")
		w.is(id, "posting skipped") // this must not look like an answer without a text
		w.post.opt.Text = read
		w.pass(time.Second)
		w.settle()
		w.posted("final: answer t1")
	})
	t.Run("Gian is closing", func(t *testing.T) {
		w := newWorld(t)
		id := w.ask("m1", "").ID
		turn := w.start(id)
		w.finish(turn, "completed")
		ctx, cancel := context.WithCancel(t.Context())
		w.im.fail = func(cmd contract.SendMessageCmd) error { cancel(); return offline(cmd) }
		if _, err := w.post.Settle(ctx, bot); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		if r := w.get(id); r.State != Posting || r.Attempts != 0 {
			t.Fatalf("%+v", r)
		}
	})
}

// Another message is stored while a message of System 2 is on its way to the conversation. Its
// acknowledgement would stand behind that one.
func TestStoredWhileSystem2Posts(t *testing.T) {
	for name, post := range map[string]func(w *world, turn string){
		"a message": func(w *world, turn string) { w.say(turn, "", "here") },
		"an answer": func(w *world, turn string) { w.end(turn, "completed") },
	} {
		w := newWorld(t)
		first := w.ask("m1", "").ID
		turn := w.start(first)
		w.must(w.store.SkipAck(t.Context(), first))
		var second Created
		w.im.fail = func(cmd contract.SendMessageCmd) error {
			if second.ID == "" {
				second = w.ask("m2", "")
			}
			return nil
		}
		post(w, turn)
		w.im.fail = nil
		if second.Ack != AckOpen {
			t.Fatalf("%s: %+v", name, second)
		}
		if w.ack(second.ID) {
			t.Errorf("%s: %q", name, w.im.said())
		}
	}
}

// The message is there, but the database didn't take the note about it. The caller hears that, and
// there is still no acknowledgement behind the message.
func TestMessageThatIsNotRecorded(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	turn := w.start(id)
	w.exec(`CREATE TRIGGER broken BEFORE UPDATE ON pa_requests WHEN NEW.s2_posts <> OLD.s2_posts BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
	var noted *NotCountedError
	msg, err := w.post.Say(t.Context(), bot, turn, contract.SendMessageCmd{ClientMsgID: "x", ConversationID: conv, Body: "here"})
	if !errors.As(err, &noted) || msg.ID == "" {
		t.Fatalf("%+v %v", msg, err)
	}
	if w.ack(id) {
		t.Fatalf("%q", w.im.said())
	}
}

// While Gian closes, its agents end their turns. Only an answer that is complete still counts.
func TestClosing(t *testing.T) {
	w := newWorld(t)
	id := w.ask("m1", "").ID
	turn := w.start(id)
	w.post.Closing()
	w.end(turn, "stopped")
	w.is(id, "main_running open")
	w.posted()
	w.crash()
	w.restart()
	w.is(id, "cancelled stopped skipped")

	id = w.ask("m2", "").ID
	turn = w.start(id)
	w.post.Closing()
	w.end(turn, "completed")
	w.is(id, "done skipped")
	w.posted("final: answer t2")
}
