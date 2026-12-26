package pa_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// waitingSince makes the waiting messages of a Worker look as if they were sent at that time.
func (env *deliveryEnv) waitingSince(workerSession string, ago time.Duration) {
	env.Helper()
	at := time.Now().UTC().Add(-ago).Format(time.RFC3339)
	env.exec(`UPDATE queue_entries SET created_at = ? WHERE session_id = ?`, at, workerSession)
	env.exec(`UPDATE pa_assignments SET created_at = ? WHERE session_id = ? AND delivery_id IN (SELECT id FROM tool_deliveries WHERE state = 'queued')`, at, workerSession)
}

func (env *deliveryEnv) queued(bot pa.Bot, workerSession, text string) pa.DeliveryResult {
	env.Helper()
	sent, err := env.followup(bot, workerSession, text, "queue")
	if err != nil || sent.State != "queued" {
		env.Fatalf("queue %q: %+v, %v", text, sent, err)
	}
	return sent
}

// note is what the assistant is told with the message deliveryID, which reaches it as state says.
func (env *deliveryEnv) note(bot pa.Bot, deliveryID, state string) string {
	env.Helper()
	text := env.eng.SetAsideNote(context.Background(), bot.SessionID, deliveryID)
	env.exec(`INSERT OR IGNORE INTO tool_deliveries (id, session_id, state) VALUES (?, ?, ?)`, deliveryID, bot.SessionID, state)
	return text
}

func (env *deliveryEnv) waiting(bot pa.Bot) (reasons []string) {
	env.Helper()
	detail, err := env.eng.GetBotDetail(context.Background(), bot.ID)
	if err != nil {
		env.Fatal(err)
	}
	for _, worker := range detail.Workers {
		if worker.WaitingForDecision != "" {
			reasons = append(reasons, worker.WaitingForDecision)
		}
	}
	return reasons
}

// A follow-up that waited over an hour is not sent by itself after a restart. Its assignment says
// so, and the assistant hears about it once, with a message it gets anyway.
func TestFollowupThatWaitedTooLongNeedsADecision(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	worker := env.worker(bot, "Build")
	env.queued(bot, worker.SessionID, "Then write the notes")
	env.workerDone(worker.SessionID, "completed", "All green.")
	env.finishTurn(bot.SessionID, "completed", "")
	env.waitingSince(worker.SessionID, 2*time.Hour)
	env.drv.forget()

	found := env.hostRestarts()
	if found.SetAside != 1 || found.Queued != 0 || env.statuses(worker.SessionID) != "completed running" {
		t.Fatalf("recovery = %+v, assignments = %q", found, env.statuses(worker.SessionID))
	}
	if env.drv.tries() != 0 {
		t.Fatalf("the start sent %d messages, want none", env.drv.tries())
	}
	if got := env.waiting(bot); len(got) != 1 || !strings.Contains(got[0], "isn't sent by itself any more") {
		t.Fatalf("waiting for a decision = %q", got)
	}
	view, err := env.eng.GetBotActivityView(ctx, bot.ID, "", 20)
	if err != nil || len(view.Working) != 1 || view.Working[0].Workers.Active != 0 {
		t.Fatalf("activity = %+v, %v, want no Worker at work", view.Working, err)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); !errors.Is(err, pa.ErrConflict) || !strings.Contains(err.Error(), "waits for a decision") {
		t.Fatalf("FinishWork = %v", err)
	}

	// The first message didn't arrive, the second did, the third needs no note.
	for _, d := range []struct {
		id, state string
		told      bool
	}{{"d-1", "pre_dispatch_failed", true}, {"d-2", "running", true}, {"d-3", "running", false}} {
		text := env.note(bot, d.id, d.state)
		if told := strings.Contains(text, "Then write the notes") && strings.Contains(text, worker.SessionID); told != d.told || !told && text != "" {
			t.Fatalf("with %s the assistant is told %q, want told = %v", d.id, text, d.told)
		}
	}
	env.hostRestarts()
	if text := env.note(bot, "d-4", "running"); text != "" || env.drv.tries() != 0 {
		t.Fatalf("after another start: note %q, %d messages", text, env.drv.tries())
	}
}

// What waited less than an hour is sent by itself, and the report on the interrupted Worker says
// exactly that. It does not count what was set aside.
func TestReportCountsOnlyWhatIsSentByItself(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.queued(bot, worker.SessionID, "Then write the notes")
	env.waitingSince(worker.SessionID, 2*time.Hour)
	env.queued(bot, worker.SessionID, "And tag the release")
	env.drv.forget()

	if found := env.hostRestarts(); found.SetAside != 1 || found.Queued != 1 {
		t.Fatalf("recovery = %+v", found)
	}
	got := env.drv.to(bot.SessionID)
	if len(got) != 1 || !strings.Contains(got[0].text, "Messages still in its queue: 1. Gian sends them by itself") {
		t.Fatalf("the assistant got %+v", got)
	}
}

func TestDecisionSettlesTheAssignment(t *testing.T) {
	ctx := context.Background()
	setAside := func(t *testing.T) (*deliveryEnv, pa.Bot, string, string) {
		env := newDeliveryEnv(t)
		bot := env.bot("Ada")
		worker := env.worker(bot, "Build")
		queueID := env.queued(bot, worker.SessionID, "Then write the notes").QueueID
		env.workerDone(worker.SessionID, "completed", "All green.")
		env.finishTurn(bot.SessionID, "completed", "")
		env.waitingSince(worker.SessionID, 2*time.Hour)
		env.hostRestarts()
		env.drv.forget()
		if len(env.waiting(bot)) != 1 {
			t.Fatal("nothing was set aside")
		}
		return env, bot, worker.SessionID, queueID
	}
	t.Run("removed", func(t *testing.T) {
		env, bot, workerSession, queueID := setAside(t)
		env.exec(`DELETE FROM queue_entries WHERE id = ?`, queueID)
		env.exec(`UPDATE tool_deliveries SET state = 'cancelled' WHERE queue_id = ?`, queueID)
		if err := env.eng.SettleWorkerTurns(ctx, workerSession, ""); err != nil {
			t.Fatal(err)
		}
		if env.statuses(workerSession) != "completed cancelled" || len(env.waiting(bot)) != 0 || env.note(bot, "d-1", "running") != "" || env.drv.tries() != 0 {
			t.Fatalf("assignments = %q, %d messages", env.statuses(workerSession), env.drv.tries())
		}
	})
	t.Run("sent", func(t *testing.T) {
		env, bot, workerSession, queueID := setAside(t)
		// As session.Manager does it: a new delivery with the same queue ID starts a turn.
		env.exec(`INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('t-late', ?, 9, 'running', '[]')`, workerSession)
		env.exec(`INSERT INTO tool_deliveries (id, session_id, turn_id, turn_number, queue_id, state) VALUES ('d-late', ?, 't-late', 9, ?, 'running')`, workerSession, queueID)
		env.exec(`DELETE FROM queue_entries WHERE id = ?`, queueID)
		if len(env.waiting(bot)) != 0 || env.note(bot, "d-1", "running") != "" {
			t.Fatal("it is sent, but still waits for a decision")
		}
		env.workerDone(workerSession, "completed", "Notes written.")
		env.settled()
		if got := env.drv.to(bot.SessionID); env.statuses(workerSession) != "completed completed" || len(got) != 1 || !strings.Contains(got[0].text, "Notes written.") {
			t.Fatalf("assignments = %q, the assistant got %+v", env.statuses(workerSession), got)
		}
	})
}

// After three days the assignment ends without a word, as before. The message stays in the queue.
func TestSetAsideAssignmentStillEndsAfterThreeDays(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.queued(bot, worker.SessionID, "Then write the notes")
	env.workerDone(worker.SessionID, "completed", "All green.")
	env.finishTurn(bot.SessionID, "completed", "")
	env.waitingSince(worker.SessionID, 73*time.Hour)
	env.drv.forget()
	if found := env.hostRestarts(); found.ClosedOld != 1 || found.SetAside != 0 {
		t.Fatalf("recovery = %+v", found)
	}
	if env.statuses(worker.SessionID) != "completed stopped" || env.note(bot, "d-1", "running") != "" || env.drv.tries() != 0 {
		t.Fatalf("assignments = %q, %d messages", env.statuses(worker.SessionID), env.drv.tries())
	}
	if env.str(`SELECT COUNT(*) FROM queue_entries JOIN queue_entry_holds ON queue_id = id`) != "1" {
		t.Fatal("the message is no longer in the queue")
	}
}

func TestSetAsideNoteStaysShort(t *testing.T) {
	env := newDeliveryEnv(t)
	bot, other := env.bot("Ada"), env.bot("Ben")
	worker := env.worker(bot, "Build")
	for i := range 14 {
		env.queued(bot, worker.SessionID, fmt.Sprintf("Message %d %s", i, strings.Repeat("and more ", 500)))
	}
	env.waitingSince(worker.SessionID, 2*time.Hour)
	env.hostRestarts()
	text := env.note(bot, "d-1", "running")
	if n := strings.Count(text, "- Worker "); n != 10 || !strings.Contains(text, "- and 4 more") || len(text) > 6000 {
		t.Fatalf("%d messages in %d bytes: %s", n, len(text), text)
	}
	if env.note(bot, "d-2", "running") != "" || env.note(other, "d-3", "running") != "" {
		t.Fatal("told twice, or told the wrong assistant")
	}
}
