package pa_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

// Every message to a Worker has its own assignment. Messages steered into a running turn end
// with that turn: all their assignments, but one report.
func TestSteeredTurnEndsAllItsAssignmentsWithOneReport(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	worker := env.worker(bot, "Build")
	for _, text := range []string{"Also run the linter", "And the race tests"} {
		if sent, err := env.followup(bot, worker.SessionID, text, "steer"); err != nil || sent.State != "steered" {
			t.Fatalf("steer: %+v, %v", sent, err)
		}
	}
	turnID := env.workerDone(worker.SessionID, "completed", "All green.")
	if got := env.statuses(worker.SessionID); got != "completed completed completed" {
		t.Fatalf("assignments = %q, want all three completed", got)
	}
	if err := env.eng.SettleWorkerTurns(ctx, worker.SessionID, turnID); err != nil {
		t.Fatal(err)
	}
	if got := env.drv.to(bot.SessionID); len(got) != 1 || strings.Count(got[0].text, "All green.") != 1 {
		t.Fatalf("the assistant got %+v, want one report", got)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); err != nil {
		t.Fatalf("FinishWork: %v", err)
	}
}

// The Worker ended a steered turn with a question. Finishing the work must still refuse until
// the question is answered, although the turn had several assignments.
func TestFinishStillWaitsForAReplyAfterASteeredTurn(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	worker := env.worker(bot, "Build")
	if _, err := env.followup(bot, worker.SessionID, "Also run the linter", "steer"); err != nil {
		t.Fatal(err)
	}
	env.workerDone(worker.SessionID, "completed", "Should I deploy to staging or production?")
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); !errors.Is(err, pa.ErrConflict) || !strings.Contains(err.Error(), "waits for a reply") {
		t.Fatalf("FinishWork = %v, want it to wait for the reply", err)
	}
	if _, err := env.followup(bot, worker.SessionID, "Staging", "queue"); err != nil {
		t.Fatal(err)
	}
	env.workerDone(worker.SessionID, "completed", "Deployed.")
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); err != nil {
		t.Fatalf("FinishWork after the reply: %v", err)
	}
}

// A queued follow-up belongs to the next turn.
func TestQueuedFollowupStaysOpenUntilItsOwnTurnEnds(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	worker := env.worker(bot, "Build")
	if _, err := env.followup(bot, worker.SessionID, "Also run the linter", "steer"); err != nil {
		t.Fatal(err)
	}
	if sent, err := env.followup(bot, worker.SessionID, "Then write the notes", "queue"); err != nil || sent.State != "queued" {
		t.Fatalf("queue: %+v, %v", sent, err)
	}
	env.workerDone(worker.SessionID, "completed", "All green.")
	if got := env.statuses(worker.SessionID); got != "completed completed running" {
		t.Fatalf("assignments = %q, want only the queued one open", got)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("FinishWork = %v, want a conflict while a message waits", err)
	}
	if next, err := env.drv.CompleteActiveTurn(ctx, worker.SessionID); err != nil || next == nil {
		t.Fatalf("the queued message did not start: %v, %v", next, err)
	}
	env.workerDone(worker.SessionID, "completed", "Notes written.")
	if got := env.statuses(worker.SessionID); got != "completed completed completed" {
		t.Fatalf("assignments = %q", got)
	}
	env.finishTurn(bot.SessionID, "completed", "")
	if got := env.drv.to(bot.SessionID); len(got) != 2 || !strings.Contains(got[1].text, "Notes written.") {
		t.Fatalf("the assistant got %+v, want a report per turn", got)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); err != nil {
		t.Fatalf("FinishWork: %v", err)
	}
}

// A steer can miss the end of the turn and then waits for the next one. Until the send is done
// its assignment must not end with the old turn.
func TestSteerThatMissesItsTurnStaysOpen(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.drv.onSent = func(req pa.SendMessageRequest) {
		if req.SessionID != worker.SessionID {
			return
		}
		env.workerDone(worker.SessionID, "completed", "All green.")
		env.exec(`INSERT INTO queue_entries (id, session_id, position, text) VALUES ('q-late', ?, 1, ?)`, req.SessionID, req.Text)
		env.exec(`UPDATE tool_deliveries SET state = 'queued', turn_id = NULL, queue_id = 'q-late' WHERE id = ?`, req.DeliveryID)
	}
	if _, err := env.followup(bot, worker.SessionID, "Also run the linter", "steer"); err != nil {
		t.Fatal(err)
	}
	if got := env.statuses(worker.SessionID); got != "completed running" {
		t.Fatalf("assignments = %q, want the late message open", got)
	}
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "All green.") {
		t.Fatalf("the assistant got %+v, want one report", got)
	}
}

// A message taken out of the queue ends its assignment without a report.
func TestWithdrawnFollowupEndsQuietly(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	sent, err := env.followup(bot, worker.SessionID, "Then write the notes", "queue")
	if err != nil {
		t.Fatal(err)
	}
	env.exec(`DELETE FROM queue_entries WHERE id = ?`, sent.QueueID)
	env.exec(`UPDATE tool_deliveries SET state = 'stopped' WHERE id = ?`, sent.DeliveryID)
	if err := env.eng.SettleWorkerTurns(ctx, worker.SessionID, ""); err != nil {
		t.Fatal(err)
	}
	if got := env.statuses(worker.SessionID); got != "running cancelled" {
		t.Fatalf("assignments = %q, want the withdrawn one cancelled", got)
	}
	if got := env.drv.to(bot.SessionID); len(got) != 0 {
		t.Fatalf("the assistant was woken: %+v", got)
	}
}

// Nothing is left behind if the Worker surely never got the message.
func TestFailedDispatchLeavesNoAssignment(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	env.drv.set("*", refused)
	if _, err := env.delegate(bot, "Build"); err == nil {
		t.Fatal("Delegate reported success")
	}
	env.drv.set("*", "")
	if got := env.str(`SELECT COUNT(*) FROM pa_assignments`); got != "0" {
		t.Fatalf("%s assignments are left", got)
	}

	worker := env.worker(bot, "Build")
	env.workerDone(worker.SessionID, "completed", "All green.")
	env.drv.set(worker.SessionID, refused)
	if _, err := env.followup(bot, worker.SessionID, "One more thing", "queue"); err == nil {
		t.Fatal("the follow-up reported success")
	}
	if got := env.statuses(worker.SessionID); got != "completed" {
		t.Fatalf("assignments = %q, want only the finished one", got)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); err != nil {
		t.Fatalf("FinishWork: %v", err)
	}
}

// If the Worker may have got the message, the assignment stays and ends with its turn.
func TestUnconfirmedDispatchEndsWithItsTurn(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	env.drv.set("*", unconfirmed) // the new Worker's session has no name yet
	env.drv.set(bot.SessionID, works)
	_, err := env.delegate(bot, "Build")
	if err == nil || !strings.Contains(err.Error(), "may have got the message") {
		t.Fatalf("Delegate = %v, want it to say that the Worker may have the message", err)
	}
	if got := env.str(`SELECT status FROM pa_assignments`); got != "failed" {
		t.Fatalf("assignment = %q, want failed with its turn", got)
	}
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "no answer") {
		t.Fatalf("the assistant got %+v, want one report with the reason", got)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "gave up", "failed"); err != nil {
		t.Fatalf("FinishWork: %v", err)
	}
}

// A Worker may finish before the send returns. Its turn must not be missed, and not be
// mistaken for a failed send.
func TestWorkerThatFinishesDuringTheSendIsReportedOnce(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	env.drv.onSent = func(req pa.SendMessageRequest) {
		if req.SessionID != bot.SessionID {
			env.workerDone(req.SessionID, "completed", "Already done.")
		}
	}
	worker := env.worker(bot, "Build")
	if got := env.statuses(worker.SessionID); got != "completed" {
		t.Fatalf("assignment = %q, want completed", got)
	}
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "Already done.") {
		t.Fatalf("the assistant got %+v, want one report", got)
	}
}

// Turn events can be dropped or come twice. The next one catches up, and nothing is reported
// twice even if several arrive at once.
func TestMissedAndRepeatedTurnEventsReportOnce(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	missed, other := env.worker(bot, "Build"), env.worker(bot, "Docs")
	env.says(missed.SessionID, "The build is green.")
	env.finishTurn(missed.SessionID, "completed", "") // nobody hears of it
	env.says(other.SessionID, "The docs are done.")
	turnID := env.finishTurn(other.SessionID, "completed", "")
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = env.eng.SettleWorkerTurns(ctx, other.SessionID, turnID)
		}()
	}
	wg.Wait()
	<-env.eng.DeliverOpenEvents(ctx, bot.ID)
	all := ""
	for _, m := range env.drv.to(bot.SessionID) {
		all += m.text
	}
	if strings.Count(all, "The build is green.") != 1 || strings.Count(all, "The docs are done.") != 1 {
		t.Fatalf("the assistant got %q, want both reports once", all)
	}
	if env.statuses(missed.SessionID) != "completed" || env.statuses(other.SessionID) != "completed" {
		t.Fatal("an assignment is still open")
	}
}

// hostRestarts is a stop with work under way, and a new start: what session.Manager and the
// engine do then.
func (env *deliveryEnv) hostRestarts() pa.StartRecovery {
	env.Helper()
	env.restart()
	mgr, err := session.NewManager(context.Background(), session.ManagerOptions{DB: env.db, DataDir: env.dir})
	if err != nil {
		env.Fatal(err)
	}
	env.Cleanup(func() { _ = mgr.Close(context.Background()) })
	return env.recover()
}

// A restart cuts off running Workers. Their assistant hears of all of them in one message, and
// the work can be finished.
func TestRestartReportsInterruptedWorkersInOneMessage(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	job := env.job(bot, "Release")
	build, docs := env.worker(bot, "Build"), env.worker(bot, "Docs")
	if _, err := env.followup(bot, build.SessionID, "Also run the linter", "steer"); err != nil {
		t.Fatal(err)
	}
	env.says(build.SessionID, "Half of the tests ran.")
	env.drv.forget()

	found := env.hostRestarts()
	if found.Interrupted != 2 || found.AffectedBots != 1 {
		t.Fatalf("recovery = %+v, want two interrupted Workers of one assistant", found)
	}
	if env.statuses(build.SessionID) != "stopped stopped" || env.statuses(docs.SessionID) != "stopped" {
		t.Fatalf("assignments = %q and %q, want all stopped", env.statuses(build.SessionID), env.statuses(docs.SessionID))
	}
	got := env.drv.to(bot.SessionID)
	if len(got) != 1 || strings.Count(got[0].text, "Gian restarted while this Worker was working") != 2 || !strings.Contains(got[0].text, "Half of the tests ran.") {
		t.Fatalf("the assistant got %+v, want one message about both Workers", got)
	}
	if n := env.drv.tries(); n != 1 {
		t.Fatalf("%d messages were sent, want 1: no Worker may be started again", n)
	}
	if _, err := env.eng.FinishWork(ctx, bot.ID, job.ID, "stopped here", "failed"); err != nil {
		t.Fatalf("FinishWork: %v", err)
	}
	env.finishTurn(bot.SessionID, "completed", "")
	if found := env.hostRestarts(); found != (pa.StartRecovery{}) {
		t.Fatalf("the next start found %+v, want nothing", found)
	}
	if n := env.drv.tries(); n != 1 {
		t.Fatalf("the next start sent %d messages", n-1)
	}
}

// The Host stopped after the assignment was stored but before the message went to the Worker.
func TestRestartReportsAWorkerThatNeverStarted(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	env.drv.set("*", diesBefore)
	hostDies(func() { _, _ = env.delegate(bot, "Build") })
	env.drv.set("*", "")
	env.hostRestarts()
	if got := env.str(`SELECT status FROM pa_assignments`); got != "stopped" {
		t.Fatalf("assignment = %q, want stopped", got)
	}
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "before this message reached the Worker") {
		t.Fatalf("the assistant got %+v, want one report", got)
	}
}

// Follow-ups that wait in a Worker's queue survive the restart with their assignment.
func TestRestartKeepsQueuedFollowups(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	if _, err := env.followup(bot, worker.SessionID, "Then write the notes", "queue"); err != nil {
		t.Fatal(err)
	}
	found := env.hostRestarts()
	if found.Queued != 1 || env.statuses(worker.SessionID) != "stopped running" {
		t.Fatalf("recovery = %+v, assignments = %q, want the queued one open", found, env.statuses(worker.SessionID))
	}
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "Messages still in its queue: 1") {
		t.Fatalf("the assistant got %+v", got)
	}
}

// The first start after the update meets a database in which years of restarts, failed sends
// and lost reports left their marks. Only what this very restart cut off is reported.
func TestFirstStartAfterTheUpdateWakesNobodyForOldLeftovers(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bots := []pa.Bot{env.bot("Ada"), env.bot("Ben"), env.bot("Cleo"), env.bot("Dana")}
	paused := true
	if _, err := env.eng.UpdateBot(ctx, bots[3].ID, pa.UpdateBotRequest{Paused: &paused}); err != nil {
		t.Fatal(err)
	}
	old := env.clock.Now().Add(-20 * 24 * time.Hour).Format(time.RFC3339)
	at := env.clock.Now().Add(-10 * time.Minute).Format(time.RFC3339)
	n := 0
	seedWorker := func(bot pa.Bot, when, assignment, turnStatus, turnError string) string {
		n++
		id := fmt.Sprintf("old-%03d", n)
		env.exec(`
			INSERT INTO sessions (id, executor, name, status, session_type, quiet_for_owner, created_by_actor_kind, created_by_actor_id)
			VALUES (?, 'codex', ?, 'done', 'subtask', 1, 'internal_session', ?)
		`, "s-"+id, id, bot.SessionID)
		if turnStatus != "" {
			var completed any
			if turnStatus != "running" {
				completed = when
			}
			env.exec(`
				INSERT INTO turns (id, session_id, turn_number, status, input_json, error_json, started_at, completed_at)
				VALUES (?, ?, 1, ?, '[]', NULLIF(?, ''), ?, ?)
			`, "t-"+id, "s-"+id, turnStatus, turnError, when, completed)
		}
		env.exec(`
			INSERT INTO pa_assignments (id, bot_id, session_id, title, spec, status, created_at, updated_at)
			VALUES (?, ?, ?, ?, 'spec', ?, ?, ?)
		`, "a-"+id, bot.ID, "s-"+id, id, assignment, when, when)
		return "s-" + id
	}
	interrupted := `{"message":"` + session.InterruptedTurnMessage + `"}`
	var leftovers []string
	for _, bot := range bots {
		for range 12 {
			leftovers = append(leftovers,
				seedWorker(bot, old, "running", "failed", interrupted), // cut off by an earlier restart
				seedWorker(bot, at, "running", "failed", interrupted),  // by a restart a moment ago
				seedWorker(bot, old, "running", "completed", ""),       // steered or missed
				seedWorker(bot, old, "running", "", ""),                // the send failed
			)
		}
		seedWorker(bot, old, "completed", "completed", "")
		// A report the old version held for a paused assistant and never sent.
		env.exec(`
			INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
			VALUES (?, ?, 'worker.completed', 'dm', '{"delivery_state":"held_paused","pending_text":"an old report"}', ?)
		`, "e-old-"+bot.ID, bot.ID, old)
	}
	// This restart cuts off two Workers of the first assistant and one of the second. One of
	// them is a chat with old leftovers of its own.
	cut := []string{
		seedWorker(bots[0], at, "running", "running", ""),
		seedWorker(bots[0], at, "running", "running", ""),
		seedWorker(bots[1], at, "running", "running", ""),
	}
	env.exec(`
		INSERT INTO pa_assignments (id, bot_id, session_id, title, spec, status, created_at, updated_at)
		VALUES ('a-extra', ?, ?, 'x', 'spec', 'running', ?, ?)
	`, bots[0].ID, cut[0], old, old)
	env.drv.forget()

	found := env.hostRestarts()
	if found.Interrupted != 3 || found.ClosedOld != len(leftovers) || found.AffectedBots != 2 {
		t.Fatalf("recovery = %+v, want 3 interrupted, %d closed, 2 assistants", found, len(leftovers))
	}
	for i, want := range []int{2, 1, 0, 0} {
		got := env.drv.to(bots[i].SessionID)
		if want == 0 {
			if len(got) != 0 {
				t.Fatalf("assistant %d was woken for old leftovers: %+v", i, got)
			}
			continue
		}
		if len(got) != 1 || strings.Count(got[0].text, "Gian restarted while this Worker was working") != want {
			t.Fatalf("assistant %d got %+v, want one message about %d Workers", i, got, want)
		}
	}
	if env.drv.tries() != 2 {
		t.Fatalf("%d messages were sent, want 2", env.drv.tries())
	}
	if got := env.str(`SELECT COUNT(*) FROM pa_assignments WHERE status IN ('running', 'active')`); got != "0" {
		t.Fatalf("%s assignments are still open", got)
	}
	if got := env.str(`SELECT updated_at FROM pa_assignments WHERE session_id = ?`, leftovers[0]); got != old {
		t.Fatalf("an old assignment now says it was active at %s, want %s", got, old)
	}
	if got := env.str(`SELECT COUNT(*) FROM turns WHERE status = 'running' AND session_id NOT IN (SELECT session_id FROM pa_bots)`); got != "0" {
		t.Fatalf("%s Worker turns run after the start", got)
	}

	env.drv.forget()
	for _, bot := range bots {
		env.finishTurn(bot.SessionID, "completed", "")
	}
	if again := env.hostRestarts(); again != (pa.StartRecovery{}) || env.drv.tries() != 0 {
		t.Fatalf("the second start found %+v and sent %d messages, want nothing", again, env.drv.tries())
	}
}

// Gian was closed for weeks while a Worker ran. That is old news too.
func TestInterruptedWorkerFromWeeksAgoEndsQuietly(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	then := env.clock.Now().Format(time.RFC3339)
	env.exec(`UPDATE turns SET started_at = ? WHERE session_id = ?`, then, worker.SessionID)
	env.exec(`UPDATE events SET created_at = ? WHERE session_id = ?`, then, worker.SessionID)
	env.clock.advance(15 * 24 * time.Hour)
	env.drv.forget()
	if found := env.hostRestarts(); found.Interrupted != 0 || found.ClosedOld != 1 || env.drv.tries() != 0 {
		t.Fatalf("recovery = %+v with %d messages, want it closed quietly", found, env.drv.tries())
	}
	if got := env.statuses(worker.SessionID); got != "stopped" {
		t.Fatalf("assignment = %q, want stopped", got)
	}
}

// An event that an older version held and then failed to send is sent if it is recent and the
// conversation does not have it yet.
func TestHeldEventsOfAnOlderVersion(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	at := env.clock.Now().Add(-time.Hour).Format(time.RFC3339)
	for _, id := range []string{"ev-missing", "ev-known"} {
		env.exec(`
			INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
			VALUES (?1, ?2, 'worker.completed', 'dm', json_object('delivery_state', 'held_paused', 'pending_text', 'report of ' || ?1), ?3)
		`, id, bot.ID, at)
	}
	env.exec(`
		INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('t-known', ?, 1, 'completed', '[{"type":"text","text":"report of ev-known"}]')
	`, bot.SessionID)
	env.hostRestarts()
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "ev-missing") || strings.Contains(got[0].text, "ev-known") {
		t.Fatalf("the assistant got %+v, want only the missing report", got)
	}
}

// The owner went back to the older version for a while and then updated again. The older
// version ends only the newest assignment of a turn and knows nothing of the links; what it
// already reported is not reported again.
func TestComingBackFromAnOlderVersionRepeatsNothing(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	if _, err := env.followup(bot, worker.SessionID, "Also run the linter", "steer"); err != nil {
		t.Fatal(err)
	}
	waiting := env.worker(bot, "Docs")
	env.drv.set(bot.SessionID, refused)
	env.workerDone(waiting.SessionID, "completed", "The docs are done.")
	env.drv.set(bot.SessionID, "")

	// The older version: the turn ends, the newest row with it, and the report goes out.
	env.says(worker.SessionID, "All green.")
	env.finishTurn(worker.SessionID, "completed", "")
	newest := env.str(`SELECT id FROM pa_assignments WHERE session_id = ? ORDER BY rowid DESC LIMIT 1`, worker.SessionID)
	now := env.clock.Now().Format(time.RFC3339Nano)
	env.exec(`UPDATE pa_assignments SET status = 'completed' WHERE id = ?`, newest)
	env.exec(`INSERT INTO pa_events (id, bot_id, assignment_id, kind, turn_source, payload_json, created_at) VALUES ('ev-older', ?, ?, 'worker.completed', 'dm', '{}', ?)`, bot.ID, newest, now)
	env.drv.forget()

	found := env.hostRestarts()
	if found.Reported != 0 || found.ClosedOld != 1 {
		t.Fatalf("recovery = %+v, want the leftover closed quietly", found)
	}
	if got := env.statuses(worker.SessionID); got != "stopped completed" {
		t.Fatalf("assignments = %q", got)
	}
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "The docs are done.") {
		t.Fatalf("the assistant got %+v, want only the report it still misses", got)
	}
}

// The Host stopped after a Worker's turn ended but before its assignment was ended.
func TestRestartReportsATurnThatEndedJustBefore(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.says(worker.SessionID, "All green.")
	env.finishTurn(worker.SessionID, "completed", "")
	found := env.hostRestarts()
	if found.Reported != 1 || env.statuses(worker.SessionID) != "completed" {
		t.Fatalf("recovery = %+v, assignment = %q", found, env.statuses(worker.SessionID))
	}
	if got := env.drv.to(bot.SessionID); len(got) != 1 || !strings.Contains(got[0].text, "All green.") {
		t.Fatalf("the assistant got %+v, want the real result", got)
	}
}
