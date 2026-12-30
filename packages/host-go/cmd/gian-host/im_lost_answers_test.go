package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// adding waits until the agent is asked to take a message into its running turn.
func (h *imHost) adding() {
	h.Helper()
	h.eventually("a message on its way into the turn", func() bool { return h.count(`tool_deliveries WHERE state = 'dispatching'`) == 1 })
}

// agentReplies lets the agent say whether the turn has the message.
func (h *imHost) agentReplies() {
	_ = os.WriteFile(filepath.Join(h.root, "agent", "steered"), nil, 0o600)
}

func (h *imHost) count(from string, args ...any) (n int) {
	h.Helper()
	if err := h.db.Reader().QueryRow(`SELECT COUNT(*) FROM `+from, args...).Scan(&n); err != nil {
		h.Fatal(err)
	}
	return n
}

func (h *imHost) pause(bot pa.Bot, on bool) {
	h.Helper()
	if _, err := h.m45.PA.SetBotPaused(h.Context(), bot.ID, on); err != nil {
		h.Fatal(err)
	}
}

// The owner adds a message to a turn that ends in the same moment. The agent doesn't take it any
// more, so it gets a turn of its own. The end of the old turn must not count it as answered.
func TestMessageThatComesWhenATurnEndsIsAnswered(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	first := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	late := h.say(conv, "q-late", "")
	h.adding()
	h.release()
	h.answered(conv, "", "answer q-hold") // the end of the turn is dealt with
	h.marked(first, "done")
	h.agentReplies()
	h.answered(conv, "", "answer q-hold", "answer q-late")
	h.marked(late, "done")
	h.nothingMore("turn q-hold", "turn q-late")
	if got := h.answers(conv, ""); len(got) != 2 || h.state(late) != "done" {
		t.Fatalf("answers %q, state %s", got, h.state(late))
	}
}

// The same moment, but the turn did take the message. Its answer is the answer to both.
func TestMessageThatATurnTookAtItsEndIsDone(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	first := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	slow := h.say(conv, "q-slow", "")
	h.agentGets("turn q-hold", "steer q-slow")
	h.release()
	h.answered(conv, "", "answer q-hold q-slow")
	h.agentReplies()
	h.marked(first, "done")
	h.marked(slow, "done")
	h.nothingMore("turn q-hold", "steer q-slow")
	if got := h.answers(conv, ""); len(got) != 1 || h.state(slow) != "done" {
		t.Fatalf("answers %q, state %s", got, h.state(slow))
	}
}

// The assistant writes to the conversation itself while the next message is on its way. That can't
// be the answer to a message it hasn't seen.
func TestOwnPostIsNoAnswerToTheNextMessage(t *testing.T) {
	h := newIMHost(t)
	bot, conv := h.assistant("Ada")
	first := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	late := h.say(conv, "q-late", "")
	h.adding()
	h.m45.imWakes.MarkExplicitPosted(bot.ID, conv)
	h.agentReplies()
	h.eventually("the message to wait", func() bool { return h.count(`queue_entries`) == 1 })
	h.release()
	h.answered(conv, "", "answer q-late")
	h.marked(first, "done")
	h.marked(late, "done")
	h.nothingMore("turn q-hold", "turn q-late")
}

// A message waited behind a turn and got its own. Gian ends before that answer is posted.
func TestUnpostedAnswerToAMessageThatWaitedIsPosted(t *testing.T) {
	h := newIMHost(t)
	bot, conv := h.assistant("Ada")
	h.say(h.channel("work", bot), "q-hold", "")
	h.agentGets("turn q-hold")
	m := h.say(conv, "q-2", "")
	h.eventually("the message to wait", func() bool { return h.state(m) == "accepted" })
	h.m45.imFlow.(*imReplies).unsub()
	h.release()
	h.eventually("both turns to end", func() bool { return h.count(`turns WHERE status = 'completed'`) == 2 })
	h.eventually("the queue to be empty", func() bool { return h.count(`queue_entries`) == 0 })
	h.crash()
	h.start()
	h.answered(conv, "", "answer q-2")
	h.marked(m, "done")
	h.quit()
	h.start()
	h.nothingMore("turn q-hold", "turn q-2")
	h.answered(conv, "", "answer q-2")
}

// Messages from a direct conversation, a channel and a thread come while the assistant is paused.
// Afterwards each is answered where it came from, in order, also when Gian started again meanwhile.
func TestMessagesDuringAPauseAreAnsweredWhereTheyCameFrom(t *testing.T) {
	for name, meanwhile := range map[string]func(*imHost){
		"nothing":  func(*imHost) {},
		"restarts": func(h *imHost) { h.crash(); h.start(); h.quit(); h.start() },
		// An older version closed the record of a message that it still kept for the assistant.
		"an older version": func(h *imHost) { h.exec(`UPDATE im_wakes SET state = 'done'`); h.crash(); h.start() },
	} {
		t.Run(name, func(t *testing.T) {
			h := newIMHost(t)
			bot, conv := h.assistant("Ada")
			ada, _ := h.m45.IMV2.LookupLocalBot(bot.ID) // in a channel, only a mention reaches a paused assistant
			work := h.channel("work", bot)
			root := h.say(work, "q-root", "")
			h.answered(work, "", "answer q-root")
			h.pause(bot, true)
			var kept []contract.Message
			for i, at := range []struct{ conv, root string }{{conv, ""}, {work, ""}, {work, root.ID}, {conv, ""}} {
				m := h.say(at.conv, fmt.Sprintf("@%s q-%d", ada.Handle, i+1), at.root)
				h.eventually("the message to be kept", func() bool { return h.state(m) == "accepted" })
				kept = append(kept, m)
			}
			meanwhile(h)
			for _, m := range kept {
				h.marked(m, "picked_up")
				if h.state(m) != "accepted" {
					t.Fatalf("state %s", h.state(m))
				}
			}
			h.nothingMore("turn q-root")
			h.pause(bot, false)
			h.agentGets("turn q-root", "turn q-1", "turn q-2", "turn q-3", "turn q-4")
			h.answered(conv, "", "answer q-1", "answer q-4")
			h.answered(work, "", "answer q-root", "answer q-2")
			h.answered(work, root.ID, "answer q-3")
			for _, m := range kept {
				h.marked(m, "done")
				if h.state(m) != "done" {
					t.Fatalf("state %s", h.state(m))
				}
			}
			var scopes string
			if err := h.db.Reader().QueryRow(`SELECT group_concat(json_extract(config_json, '$.turn_origin.scope'), ' ') FROM (SELECT * FROM turns ORDER BY turn_number)`).Scan(&scopes); err != nil || scopes != "channel dm channel channel dm" {
				t.Fatalf("the turns ran for %q %v", scopes, err)
			}
			h.quit()
			h.start()
			h.nothingMore("turn q-root", "turn q-1", "turn q-2", "turn q-3", "turn q-4")
			if got := append(h.answers(conv, ""), h.answers(work, root.ID)...); !slices.Equal(got, []string{"answer q-1", "answer q-4", "answer q-3"}) {
				t.Fatalf("answers %q", got)
			}
		})
	}
}

// The pause ends while the assistant still has a turn. What was kept follows in order.
func TestPauseThatEndsDuringATurnKeepsTheOrder(t *testing.T) {
	h := newIMHost(t)
	bot, conv := h.assistant("Ada")
	work := h.channel("work", bot)
	h.say(work, "q-hold", "")
	h.agentGets("turn q-hold")
	h.pause(bot, true)
	var kept []contract.Message
	for i := range 3 {
		m := h.say(conv, fmt.Sprintf("q-%d", i+1), "")
		h.eventually("the message to be kept", func() bool { return h.state(m) == "accepted" })
		kept = append(kept, m)
	}
	h.pause(bot, false)
	h.eventually("all to wait", func() bool { return h.count(`queue_entries`) == 3 })
	h.release()
	h.answered(work, "", "answer q-hold")
	h.answered(conv, "", "answer q-1", "answer q-2", "answer q-3")
	for _, m := range kept {
		h.marked(m, "done")
	}
	h.nothingMore("turn q-hold", "turn q-1", "turn q-2", "turn q-3")
}

// A message is in the session's queue when the assistant is paused, and Gian starts again. The
// start leaves out paused assistants, so the end of the pause has to go on with the queue.
func TestWaitingMessageIsAnsweredAfterRestartAndPause(t *testing.T) {
	h := newIMHost(t)
	bot, conv := h.assistant("Ada")
	h.say(h.channel("work", bot), "q-hold", "")
	h.agentGets("turn q-hold")
	m := h.say(conv, "q-1", "")
	h.eventually("the message to wait", func() bool { return h.state(m) == "accepted" })
	h.pause(bot, true)
	h.crash()
	h.start()
	h.nothingMore("turn q-hold")
	h.pause(bot, false)
	h.answered(conv, "", "answer q-1")
	h.marked(m, "done")
	h.nothingMore("turn q-hold", "turn q-1")
}
