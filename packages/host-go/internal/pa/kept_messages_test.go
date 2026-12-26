package pa_test

import (
	"context"
	"fmt"
	"slices"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// keep sends a message from a conversation to a paused assistant.
func keep(env *deliveryEnv, bot pa.Bot, id, channel string) {
	env.Helper()
	req := pa.BotMessageRequest{IMWake: true, Text: "message " + id, Busy: "queue", DeliveryID: id, TurnSource: "dm"}
	if channel != "" {
		req.TurnSource, req.ChannelID, req.Epoch = "channel", channel, "1"
	}
	if res, err := env.eng.SendBotMessage(context.Background(), bot.ID, req); err != nil || res.State != "pending" {
		env.Fatalf("a message for a paused assistant: %+v %v", res, err)
	}
}

// The answer to a message from a conversation finds its way back by the delivery ID, and may only
// tell what belongs there. So each goes alone, for its own place, between the other news.
func TestKeptMessagesKeepTheirPlace(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	workers := make([]string, 3)
	for i := range workers {
		workers[i] = env.worker(bot, fmt.Sprintf("Part %d", i)).SessionID
	}
	if _, err := env.eng.SetBotPaused(context.Background(), bot.ID, true); err != nil {
		t.Fatal(err)
	}
	keep(env, bot, "d-1", "")
	env.workerDone(workers[0], "completed", "The build is green.")
	env.workerDone(workers[1], "completed", "The docs are done.")
	keep(env, bot, "d-2", "chan-1")
	keep(env, bot, "d-3", "chan-1")
	env.workerDone(workers[2], "completed", "The tests pass.")

	var got []string
	env.drv.mu.Lock()
	env.drv.onSend = func(req pa.SendMessageRequest) {
		id := req.DeliveryID
		if len(id) > 3 {
			id = "report"
		}
		got = append(got, id+" "+string(req.Origin.Scope)+" "+req.Origin.ChannelID)
	}
	env.drv.mu.Unlock()
	if _, err := env.eng.SetBotPaused(context.Background(), bot.ID, false); err != nil {
		t.Fatal(err)
	}
	env.settled()
	if want := []string{"d-1 dm ", "report dm ", "d-2 channel chan-1", "d-3 channel chan-1", "report dm "}; !slices.Equal(got, want) {
		t.Fatalf("resuming sent %q, want %q", got, want)
	}
}

// An attempt that didn't arrive, or a Host that stops while sending, neither loses nor repeats it.
func TestKeptMessageArrivesOnce(t *testing.T) {
	for _, mode := range []string{refused, diesBefore, diesAfter} {
		t.Run(mode, func(t *testing.T) {
			env := newDeliveryEnv(t)
			bot := env.bot("Ada")
			if _, err := env.eng.SetBotPaused(context.Background(), bot.ID, true); err != nil {
				t.Fatal(err)
			}
			keep(env, bot, "d-1", "chan-1")
			env.drv.set(bot.SessionID, mode)
			hostDies(func() { _, _ = env.eng.SetBotPaused(context.Background(), bot.ID, false) })
			env.drv.set(bot.SessionID, "")
			for range 2 {
				env.restart()
				env.recover()
			}
			if got := env.drv.to(bot.SessionID); len(got) != 1 || got[0].deliveryID != "d-1" || got[0].text != "message d-1" {
				t.Fatalf("the assistant got %+v, want the message once", got)
			}
		})
	}
}
