package pa_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// A Worker's report survives an assistant that can't be reached: Gian tries again after 5
// seconds, 30 seconds, 2 minutes and 10 minutes, then tells the owner, and delivers it as soon
// as the assistant is ready. It arrives once.
func TestWorkerReportIsRetriedUntilTheAssistantHasIt(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	env.run()
	told := make(chan string, 8)
	env.eng.SetOnUndelivered(func(_ context.Context, sessionID string) { told <- sessionID })
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	worker := env.worker(bot, "Build")
	env.drv.set(bot.SessionID, refused)

	env.workerDone(worker.SessionID, "completed", "The build is green.")
	env.settled()
	if got := env.statuses(worker.SessionID); got != "completed" {
		t.Fatalf("assignment = %q, want completed: the Worker is done whether or not the assistant knows", got)
	}
	if got := env.reportState(worker.SessionID); got != "held_retry" {
		t.Fatalf("report = %q, want it stored for another attempt", got)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("FinishWork before the report arrived: %v, want a conflict", err)
	}
	for range 3 {
		env.timers.fire()
		env.settled()
	}
	if len(told) != 0 {
		t.Fatal("the owner was told before the retries were used up")
	}
	env.timers.fire()
	env.settled()
	if want := []time.Duration{5 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute}; !slices.Equal(env.timers.asked(), want) {
		t.Fatalf("waits = %v, want %v", env.timers.asked(), want)
	}
	if env.timers.fire() {
		t.Fatal("there is a fifth timer")
	}
	if len(told) != 1 || <-told != bot.SessionID {
		t.Fatal("the owner was not told that the assistant misses a report")
	}

	env.drv.set(bot.SessionID, "")
	env.eng.AgentReady(ctx, bot.SessionID)
	env.settled()
	env.eng.AgentReady(ctx, bot.SessionID)
	env.settled()
	got := env.drv.to(bot.SessionID)
	if len(got) != 1 || !strings.Contains(got[0].text, "The build is green.") || got[0].kind != "worker.completed" {
		t.Fatalf("the assistant got %+v, want the report once", got)
	}
	if state := env.reportState(worker.SessionID); state != "delivered" {
		t.Fatalf("report = %q, want delivered", state)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); err != nil {
		t.Fatalf("FinishWork after the report arrived: %v", err)
	}
}

func TestWorkerReportIsDeliveredAtTheNextStart(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.drv.set(bot.SessionID, refused)
	env.workerDone(worker.SessionID, "completed", "The build is green.")
	env.drv.set(bot.SessionID, "")
	env.drv.forget()

	env.restart()
	env.recover()
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "The build is green.") {
		t.Fatalf("after the start the assistant got %+v, want the report", got)
	}
	env.restart()
	env.recover()
	if got := env.drv.to(bot.SessionID); len(got) != 1 {
		t.Fatalf("the next start sent %d messages in all, want 1", len(got))
	}
}

// The Host may stop at any point of a delivery. The delivery record tells the next start
// whether the message went out.
func TestWorkerReportArrivesOnceWhenTheHostStopsWhileSending(t *testing.T) {
	for _, tc := range []struct {
		name, mode, state string
		before, after     int // messages that went out before and after the new start
	}{
		{"before the message went out", diesBefore, "delivered", 0, 1},
		{"after the message went out", diesAfter, "delivered", 1, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := newDeliveryEnv(t)
			bot := env.bot("Ada")
			worker := env.worker(bot, "Build")
			env.drv.set(bot.SessionID, tc.mode)
			env.says(worker.SessionID, "The build is green.")
			turnID := env.finishTurn(worker.SessionID, "completed", "")
			hostDies(func() { _ = env.eng.SettleWorkerTurns(context.Background(), worker.SessionID, turnID) })
			if got := env.reportState(worker.SessionID); got != "sending" {
				t.Fatalf("report = %q when the Host stopped, want sending", got)
			}
			if got := len(env.drv.to(bot.SessionID)); got != tc.before {
				t.Fatalf("%d messages went out before the stop, want %d", got, tc.before)
			}
			env.drv.set(bot.SessionID, "")
			env.drv.forget()
			env.restart()
			env.recover()
			if got := env.drv.to(bot.SessionID); len(got) != tc.after {
				t.Fatalf("after the start %d messages went out, want %d: %+v", len(got), tc.after, got)
			}
			if got := env.reportState(worker.SessionID); got != tc.state {
				t.Fatalf("report = %q, want %q", got, tc.state)
			}
		})
	}
}

// If the agent did not confirm a message, it may have it. Gian never sends it again; the owner
// sees in the assistant's conversation that the delivery is uncertain.
func TestUnconfirmedWorkerReportIsNeverSentAgain(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	env.run()
	told := make(chan string, 8)
	env.eng.SetOnUndelivered(func(_ context.Context, sessionID string) { told <- sessionID })
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	worker := env.worker(bot, "Build")
	env.drv.set(bot.SessionID, unconfirmed)
	env.workerDone(worker.SessionID, "completed", "The build is green.")
	env.settled()
	if got := env.reportState(worker.SessionID); got != "undeliverable" {
		t.Fatalf("report = %q, want undeliverable", got)
	}
	if len(told) != 1 {
		t.Fatalf("the owner was told %d times, want once", len(told))
	}

	env.drv.set(bot.SessionID, "")
	env.drv.forget()
	if env.timers.fire() {
		t.Fatal("a retry is scheduled")
	}
	env.eng.AgentReady(ctx, bot.SessionID)
	env.settled()
	env.restart()
	env.recover()
	if env.drv.tries() != 0 {
		t.Fatalf("the report was sent again: %+v", env.drv.to(bot.SessionID))
	}
	events, _, err := env.eng.ListEvents(ctx, bot.ID, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	i := slices.IndexFunc(events, func(ev pa.PAEvent) bool { return ev.Kind == "worker.completed" })
	if i < 0 {
		t.Fatal("the report is missing in the assistant's events")
	}
	wire, _ := json.Marshal(events[i])
	if !strings.Contains(string(wire), `"delivery":"failed"`) || !strings.Contains(string(wire), "Not delivered to the assistant (the agent did not confirm it") {
		t.Fatalf("the owner sees %s, want a failed delivery with its reason", wire)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); err != nil {
		t.Fatalf("FinishWork: %v, want no wait for a report that will never come", err)
	}
}

// Reports of one assistant arrive in the order they were written, in as few messages as
// possible, and an assistant that can't be reached does not hold up another one.
func TestWorkerReportsKeepTheirOrder(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	env.run()
	ada, ben := env.bot("Ada"), env.bot("Ben")
	env.drv.set(ada.SessionID, refused)
	const n = 23
	for i := range n {
		worker := env.worker(ada, fmt.Sprintf("Part %02d", i))
		env.workerDone(worker.SessionID, "completed", fmt.Sprintf("result-%02d", i))
	}
	other := env.worker(ben, "Other")
	env.workerDone(other.SessionID, "completed", "other result")
	env.eventually("the other assistant's report", func() bool { return len(env.drv.to(ben.SessionID)) == 1 })
	env.settled()

	env.drv.set(ada.SessionID, "")
	env.eng.AgentReady(ctx, "")
	env.settled()
	got := env.drv.to(ada.SessionID)
	if len(got) != 2 {
		t.Fatalf("%d reports came in %d messages, want 2", n, len(got))
	}
	all := got[0].text + got[1].text
	last := -1
	for i := range n {
		mark := fmt.Sprintf("result-%02d", i)
		at := strings.Index(all, mark)
		if at <= last || strings.Count(all, mark) != 1 {
			t.Fatalf("%s is missing, doubled or out of order", mark)
		}
		last = at
	}
	if len(env.drv.to(ben.SessionID)) != 1 {
		t.Fatal("the other assistant got its report twice")
	}
}

func TestPausingAndResumingDeliversOnce(t *testing.T) {
	ctx := context.Background()
	pause := func(env *deliveryEnv, bot pa.Bot, paused bool) {
		env.Helper()
		if _, err := env.eng.UpdateBot(ctx, bot.ID, pa.UpdateBotRequest{Paused: &paused}); err != nil {
			env.Fatal(err)
		}
	}
	t.Run("while a retry waits", func(t *testing.T) {
		env := newDeliveryEnv(t)
		env.run()
		bot := env.bot("Ada")
		worker := env.worker(bot, "Build")
		env.drv.set(bot.SessionID, refused)
		env.workerDone(worker.SessionID, "completed", "The build is green.")
		env.settled()
		pause(env, bot, true)
		env.drv.set(bot.SessionID, "")
		env.drv.forget()
		env.timers.fire()
		env.eng.AgentReady(ctx, bot.SessionID)
		env.settled()
		if env.drv.tries() != 0 {
			t.Fatal("a paused assistant was woken")
		}
		pause(env, bot, false)
		env.settled()
		pause(env, bot, true)
		pause(env, bot, false)
		env.settled()
		if got := env.drv.to(bot.SessionID); len(got) != 1 {
			t.Fatalf("resuming sent %d messages, want 1", len(got))
		}
	})
	t.Run("the Host stops right after resuming sent it", func(t *testing.T) {
		env := newDeliveryEnv(t)
		bot := env.bot("Ada")
		first, second := env.worker(bot, "Build"), env.worker(bot, "Docs")
		pause(env, bot, true)
		env.workerDone(first.SessionID, "completed", "The build is green.")
		env.workerDone(second.SessionID, "completed", "The docs are done.")
		if env.reportState(first.SessionID) != "held_paused" || len(env.drv.to(bot.SessionID)) != 0 {
			t.Fatal("a paused assistant must not be woken")
		}
		env.drv.set(bot.SessionID, diesAfter)
		hostDies(func() { pause(env, bot, false) })
		env.drv.set(bot.SessionID, "")
		env.restart()
		env.recover()
		pause(env, bot, true)
		pause(env, bot, false)
		got := env.drv.to(bot.SessionID)
		if len(got) != 1 || !strings.Contains(got[0].text, "[Gian: 2 items arrived]") {
			t.Fatalf("the assistant got %d messages, want one with both reports: %+v", len(got), got)
		}
	})
	t.Run("the Host stops before resuming sent it", func(t *testing.T) {
		env := newDeliveryEnv(t)
		bot := env.bot("Ada")
		worker := env.worker(bot, "Build")
		pause(env, bot, true)
		env.workerDone(worker.SessionID, "completed", "The build is green.")
		env.drv.set(bot.SessionID, diesBefore)
		hostDies(func() { pause(env, bot, false) })
		env.drv.set(bot.SessionID, "")
		env.restart()
		env.recover()
		if got := env.drv.to(bot.SessionID); len(got) != 1 {
			t.Fatalf("the assistant got %d messages, want 1", len(got))
		}
	})
	t.Run("paused while the Worker ends", func(t *testing.T) {
		env := newDeliveryEnv(t)
		env.run()
		bot := env.bot("Ada")
		worker := env.worker(bot, "Build")
		env.drv.set(bot.SessionID, refused)
		var paused bool
		env.drv.onSend = func(req pa.SendMessageRequest) {
			if req.SessionID == bot.SessionID && !paused {
				paused = true
				pause(env, bot, true)
			}
		}
		env.workerDone(worker.SessionID, "completed", "The build is green.")
		env.settled()
		env.drv.set(bot.SessionID, "")
		env.timers.fire()
		env.settled()
		if len(env.drv.to(bot.SessionID)) != 0 {
			t.Fatal("a paused assistant was woken")
		}
		pause(env, bot, false)
		env.settled()
		if got := env.drv.to(bot.SessionID); len(got) != 1 {
			t.Fatalf("the assistant got %d messages, want 1", len(got))
		}
	})
}

// After three days without the assistant Gian stops trying and says so.
func TestWorkerReportIsGivenUpAfterThreeDays(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	env.run()
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.drv.set(bot.SessionID, refused)
	env.workerDone(worker.SessionID, "completed", "The build is green.")
	env.settled()
	env.clock.advance(71 * time.Hour)
	env.eng.AgentReady(ctx, "")
	env.settled()
	if got := env.reportState(worker.SessionID); got != "held_retry" {
		t.Fatalf("report = %q after 71 hours, want it still open", got)
	}
	env.drv.set(bot.SessionID, "")
	env.drv.forget()
	env.clock.advance(2 * time.Hour)
	env.eng.AgentReady(ctx, "")
	env.settled()
	if got := env.reportState(worker.SessionID); got != "undeliverable" || env.drv.tries() != 0 {
		t.Fatalf("report = %q after 73 hours with %d attempts, want it given up", got, env.drv.tries())
	}
}

// The owner's answer to an assistant's question is retried like a report.
func TestOwnersAnswerIsRetried(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	env.run()
	bot := env.bot("Ada")
	ask, err := env.eng.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "Ship it?"})
	if err != nil {
		t.Fatal(err)
	}
	env.drv.set(bot.SessionID, refused)
	if _, err := env.eng.AnswerAsk(ctx, bot.ID, ask.AskID, "yes, ship it", ""); err != nil {
		t.Fatal(err)
	}
	env.settled()
	env.drv.set(bot.SessionID, "")
	env.timers.fire()
	env.settled()
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "yes, ship it") {
		t.Fatalf("the assistant got %+v, want the answer once", got)
	}
}
