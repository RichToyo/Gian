package main

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// The assistant works on a message in a direct chat. What the owner adds in the same thread joins
// that turn. A message in another thread waits, before everything that isn't from the owner, and
// gets its own answer in its own thread.
func TestEachThreadGetsItsOwnAnswer(t *testing.T) {
	for _, threadFirst := range []bool{false, true} {
		h := newIMHost(t)
		bot, conv := h.assistant("Ada")
		older := h.say(conv, "q-older", "")
		h.answered(conv, "", "answer q-older")

		here, there := "", older.ID
		if threadFirst {
			here, there = there, here
		}
		before := h.answers(conv, there)
		first := h.say(conv, "q-hold", here)
		h.agentGets("turn q-older", "turn q-hold")
		if _, err := h.m45.PA.SendBotMessage(t.Context(), bot.ID, pa.BotMessageRequest{Text: "q-note", Busy: "queue"}); err != nil {
			t.Fatal(err)
		}
		other := h.say(conv, "q-other", there)
		more := h.say(conv, "q-more", here)
		h.agentGets("turn q-older", "turn q-hold", "steer q-more")
		h.eventually("the other message to wait", func() bool { return h.mark(other) == "picked_up" || h.state(other) == "accepted" })
		h.nothingMore("turn q-older", "turn q-hold", "steer q-more")
		h.release()
		h.agentGets("turn q-older", "turn q-hold", "steer q-more", "turn q-other", "turn q-note")
		h.eventually("one answer in each thread", func() bool {
			got := h.answers(conv, here)
			return len(got) > 0 && got[len(got)-1] == "answer q-hold q-more" && slices.Equal(h.answers(conv, there), append(before, "answer q-other"))
		})
		for _, m := range []contract.Message{first, other, more} {
			h.marked(m, "done")
		}
	}
}

// A turn that nobody started from a chat takes the owner's message in. Its text is about something
// else and isn't posted, so the message is done only if the assistant answered it itself.
func TestMessageWithoutAnAnswerIsNotDone(t *testing.T) {
	const unanswered = "failed The assistant got this while it was working on something else"
	for name, c := range map[string]struct {
		turn, mark string
		answer     func(h *imHost, bot contract.Actor, m contract.Message) error
	}{
		"no answer": {"q-hold", unanswered, nil},
		"a post": {"q-hold", "done", func(h *imHost, bot contract.Actor, m contract.Message) error {
			id := strings.TrimPrefix(bot.ID, "bot_")
			full, err := h.m45.PA.GetBot(h.Context(), id)
			if err != nil {
				return err
			}
			cred, err := h.m45.Creds.IssueInternalSessionCredential(h.Context(), mcp.InternalCredentialOptions{
				SessionID: full.SessionID, BotID: id, Role: mcp.RolePABot, ChannelEpochReady: true, SearchScope: pa.SearchScopeDM})
			if err != nil {
				return err
			}
			actor, err := h.m45.Creds.AuthenticateBearer(h.Context(), "Bearer "+cred.Token)
			if err != nil {
				return err
			}
			if res := h.m45.Dispatcher.Dispatch(h.Context(), actor, "r-1", "im.messages.send",
				map[string]any{"conversation_id": m.ConversationID, "text": "here you are"}, "k-1"); !res.OK {
				return fmt.Errorf("im.messages.send: %+v", res.Error)
			}
			return nil
		}},
		"a reaction": {"q-hold", "done", func(h *imHost, bot contract.Actor, m contract.Message) error {
			return h.m45.IMV2.LocalClient().ToggleReaction(h.Context(), contract.ToggleReactionCmd{
				OpID: "r-1", Actor: bot, ConversationID: m.ConversationID, MessageID: m.ID, Emoji: "👍"})
		}},
		"nothing to say": {"q-hold q-silent", "done", nil},
	} {
		t.Run(name, func(t *testing.T) {
			h := newIMHost(t)
			bot, conv := h.assistant("Ada")
			if _, err := h.m45.PA.SendBotMessage(t.Context(), bot.ID, pa.BotMessageRequest{Text: c.turn}); err != nil {
				t.Fatal(err)
			}
			h.agentGets("turn " + c.turn)
			m := h.say(conv, "q-1", "")
			h.agentGets("turn "+c.turn, "steer q-1")
			h.eventually("the turn to have it", func() bool { return h.state(m) == "accepted" })
			if c.answer != nil {
				if err := c.answer(h, contract.Actor{Kind: contract.Bot, ID: "bot_" + bot.ID, HostID: h.m45.IMV2.LocalHostID()}, m); err != nil {
					t.Fatal(err)
				}
			}
			h.release()
			h.marked(m, c.mark)
			if c.mark != unanswered {
				return
			}
			if got := h.answers(conv, ""); len(got) != 0 {
				t.Fatalf("posted %q", got)
			}
			if _, err := h.m45.IMV2.RetryReceipt(t.Context(), conv, m.ID, "bot_"+bot.ID); err != nil {
				t.Fatal(err)
			}
			h.answered(conv, "", "answer q-1")
			h.marked(m, "done")
		})
	}
}

// The turn is over before the call that started it has returned.
func TestAnswerOfAVeryShortTurnIsPosted(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	m := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("the turn to have it", func() bool { return h.state(m) == "accepted" })
	h.m45.imWakes.mu.Lock()
	for _, e := range h.m45.imWakes.entries {
		e.TurnID, e.Primary = "", false
	}
	h.m45.imWakes.mu.Unlock()
	h.release()
	h.answered(conv, "", "answer q-hold")
	h.marked(m, "done")
}
