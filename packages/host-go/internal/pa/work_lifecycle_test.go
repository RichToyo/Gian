package pa_test

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

func newContextBot(t *testing.T, e *pa.Engine) pa.Bot {
	t.Helper()
	bot, err := e.CreateBot(t.Context(), pa.CreateBotRequest{Name: "Context", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.SendBotMessage(t.Context(), bot.ID, pa.BotMessageRequest{Text: "start", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}
	return bot
}

func contextJob(t *testing.T, e *pa.Engine, botID string) pa.Job {
	t.Helper()
	job, err := e.OpenWorkWithOrigin(t.Context(), botID, "Review", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	return job
}

func futureDeadline(jobID string) pa.DeadlineRequest {
	return pa.DeadlineRequest{JobID: jobID, DueAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339), Note: "Review"}
}

func TestPAContextWorkTitle(t *testing.T) {
	e, _, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	title := strings.Repeat(wide, 100)
	job, err := e.OpenWorkWithOrigin(t.Context(), bot.ID, title, "", nil)
	if err != nil || job.Title != title {
		t.Errorf("valid 100 character title: %v", err)
	}
	for _, bad := range []string{" \n ", strings.Repeat(wide, 257)} {
		if _, err := e.OpenWorkWithOrigin(t.Context(), bot.ID, bad, "", nil); !errors.Is(err, pa.ErrInvalidArgument) {
			t.Errorf("invalid title: %v", err)
		}
	}
}

func TestPAContextTerminalWork(t *testing.T) {
	for _, action := range []string{"finish", "cancel"} {
		t.Run(action, func(t *testing.T) {
			ctx := t.Context()
			e, db, _, _ := setupPATestEnv(t)
			bot := newContextBot(t, e)
			s := newStubDeadlineScheduler()
			e.SetDeadlineScheduler(s)
			job := contextJob(t, e, bot.ID)
			ask, err := e.AskOwner(ctx, bot.ID, pa.AskRequest{JobID: job.ID, Question: "Ready?"})
			if err != nil {
				t.Fatal(err)
			}
			var cancelled atomic.Int32
			e.SetAskLifecycleHook(func(_ context.Context, ev pa.AskLifecycleEvent) {
				if ev.Action == "cancelled" && ev.AskID == ask.AskID {
					cancelled.Add(1)
				}
			})
			if action == "finish" {
				_, err = e.FinishWork(ctx, bot.ID, job.ID, "Done", "")
			} else {
				_, _, err = e.CancelJob(ctx, job.ID)
			}
			if err != nil {
				t.Fatal(err)
			}
			var status string
			if err := db.Reader().QueryRowContext(ctx, "SELECT status FROM pa_asks WHERE id=?", ask.AskID).Scan(&status); err != nil {
				t.Fatal(err)
			}
			if status != "cancelled" || cancelled.Load() != 1 {
				t.Errorf("linked ask: status %s, cancellations %d", status, cancelled.Load())
			}
			if _, err := e.AnswerAsk(ctx, bot.ID, ask.AskID, "yes", ""); !errors.Is(err, pa.ErrConflict) {
				t.Errorf("late answer: %v", err)
			}
			if _, err := e.AskOwner(ctx, bot.ID, pa.AskRequest{JobID: job.ID, Question: "Again?"}); !errors.Is(err, pa.ErrConflict) {
				t.Errorf("late ask: %v", err)
			}
			if _, err := e.ScheduleDeadline(ctx, bot.ID, futureDeadline(job.ID)); !errors.Is(err, pa.ErrConflict) || len(s.scheduled) != 0 {
				t.Errorf("late deadline: %v, scheduled %d", err, len(s.scheduled))
			}
			if _, err := e.Delegate(ctx, bot.ID, pa.DelegateRequest{RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"}, JobID: job.ID, Title: "Worker", Spec: "Review", Reason: "Check"}); !errors.Is(err, pa.ErrConflict) {
				t.Errorf("late delegation: %v", err)
			}
			if _, _, err := e.CancelJob(ctx, job.ID); (action == "finish" && !errors.Is(err, pa.ErrConflict)) || (action == "cancel" && err != nil) {
				t.Errorf("cancel terminal job: %v", err)
			}
		})
	}
}

func TestPAContextAnswerAfterInteractionClosed(t *testing.T) {
	ctx := t.Context()
	e, db, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	if _, err := db.Writer().ExecContext(ctx, "INSERT INTO proxy_interactions(id,session_id,category,description,status) VALUES('request',?,'command','Review','pending')", bot.SessionID); err != nil {
		t.Fatal(err)
	}
	ask, err := e.AskOwner(ctx, bot.ID, pa.AskRequest{SessionID: bot.SessionID, InteractionID: "request", Question: "Proceed?"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, "UPDATE proxy_interactions SET status='resolved' WHERE id='request'"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.AnswerAsk(ctx, bot.ID, ask.AskID, "yes", ""); !errors.Is(err, pa.ErrConflict) {
		t.Errorf("accepted answer after resolution: %v", err)
	}
	e.CloseAnsweredRequests(ctx)
	var status string
	if err := db.Reader().QueryRowContext(ctx, "SELECT status FROM pa_asks WHERE id=?", ask.AskID).Scan(&status); err != nil || status != "cancelled" {
		t.Errorf("ask status: %q %v", status, err)
	}
}

func TestPAContextLegacyPendingAsk(t *testing.T) {
	ctx := t.Context()
	e, db, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	job := contextJob(t, e, bot.ID)
	ask, err := e.AskOwner(ctx, bot.ID, pa.AskRequest{JobID: job.ID, Question: "Still needed?"})
	if err != nil {
		t.Fatal(err)
	}
	// Older Hosts left a pending question behind when closing work.
	if _, err := db.Writer().ExecContext(ctx, "UPDATE pa_jobs SET status='done' WHERE id=?", job.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.AnswerAsk(ctx, bot.ID, ask.AskID, "yes", ""); !errors.Is(err, pa.ErrConflict) {
		t.Errorf("answered stale question: %v", err)
	}
}

func TestPAContextPausedDeadline(t *testing.T) {
	ctx := t.Context()
	e, db, bus, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	s, err := schedule.NewEngine(schedule.EngineOptions{DB: db, Bus: bus})
	if err != nil {
		t.Fatal(err)
	}
	e.SetDeadlineScheduler(s)
	job := contextJob(t, e, bot.ID)
	dl, err := e.ScheduleDeadline(ctx, bot.ID, futureDeadline(job.ID))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.SetBotPaused(ctx, bot.ID, true); err != nil {
		t.Fatal(err)
	}
	// The scheduler reserves its delivery ID before calling SendBotMessage.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO schedule_runs(id,schedule_id,status,scheduled_for,delivery_id)
		VALUES('run',?,'running',?,'held-deadline')`, dl.TimerID, dl.DueAt); err != nil {
		t.Fatal(err)
	}
	req := pa.BotMessageRequest{Text: "Check progress", TriggerKind: "deadline", DeliveryID: "held-deadline", QuietCompletion: true, TurnSource: "dm"}
	held, err := e.SendBotMessage(ctx, bot.ID, req)
	if err != nil || held.State != "pending" || held.Event == nil {
		t.Fatalf("hold reminder: %+v %v", held, err)
	}
	if _, _, err := e.CancelJob(ctx, job.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.SetBotPaused(ctx, bot.ID, false); err != nil {
		t.Fatal(err)
	}
	var state string
	if err := db.Reader().QueryRowContext(ctx, "SELECT json_extract(payload_json,'$.delivery_state') FROM pa_events WHERE id=?", held.Event.ID).Scan(&state); err != nil || state != "obsolete" {
		t.Errorf("closed reminder on resume: %s %v", state, err)
	}
	if _, err := e.SendBotMessage(ctx, bot.ID, req); !errors.Is(err, pa.ErrConflict) {
		t.Errorf("accepted late dispatch for closed job: %v", err)
	}
}

func TestPAContextCancelCompletedDeadline(t *testing.T) {
	ctx := t.Context()
	e, db, bus, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	s, err := schedule.NewEngine(schedule.EngineOptions{DB: db, Bus: bus})
	if err != nil {
		t.Fatal(err)
	}
	e.SetDeadlineScheduler(s)
	dl, err := e.ScheduleDeadline(ctx, bot.ID, futureDeadline(""))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, "UPDATE schedules SET status='completed' WHERE id=?", dl.TimerID); err != nil {
		t.Fatal(err)
	}
	if err := e.CancelDeadline(ctx, bot.ID, dl.TimerID); !errors.Is(err, pa.ErrConflict) {
		t.Errorf("cancel completed deadline: %v", err)
	}
	if got, err := s.Get(ctx, dl.TimerID); err != nil || got.Status != "completed" {
		t.Errorf("timer status: %q %v", got.Status, err)
	}
}

func TestPAContextCancelRollback(t *testing.T) {
	ctx := t.Context()
	e, db, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	job := contextJob(t, e, bot.ID)
	if _, err := db.Writer().ExecContext(ctx, "CREATE TRIGGER reject_cancel BEFORE INSERT ON pa_events WHEN NEW.kind='work.cancelled' BEGIN SELECT RAISE(IGNORE); END"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.CancelJob(ctx, job.ID); err == nil {
		t.Error("reported cancellation without event")
	}
	if _, err := e.FinishWork(ctx, bot.ID, job.ID, "Still open", ""); err != nil {
		t.Errorf("failed cancellation closed job: %v", err)
	}
}

func TestPAContextDeadlineTime(t *testing.T) {
	e, _, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	s := newStubDeadlineScheduler()
	e.SetDeadlineScheduler(s)
	ctx := t.Context()
	req := futureDeadline("")
	for _, due := range []string{"2000-01-01T12:00:00Z", "2099-01-01T1:00:00Z", "2099-01-01T01:00:00+24:00", "2099-01-01T01:00:00+00:60", "2099-01-01T01:00:00,5Z", "not a date"} {
		req.DueAt = due
		if _, err := e.ScheduleDeadline(ctx, bot.ID, req); !errors.Is(err, pa.ErrInvalidArgument) {
			t.Errorf("accepted %s: %v", due, err)
		}
	}
	req.DueAt = "2099-01-01T12:00:00.123456789+01:00"
	req.Note = " \t"
	if _, err := e.ScheduleDeadline(ctx, bot.ID, req); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Error("accepted blank note")
	}
	if len(s.scheduled) != 0 {
		t.Error("invalid deadlines reached scheduler")
	}
	req.Note = "Review"
	got, err := e.ScheduleDeadline(ctx, bot.ID, req)
	if err != nil || got.DueAt != "2099-01-01T11:00:00.123456789Z" || s.scheduled[got.TimerID] != bot.SessionID+"|"+got.DueAt {
		t.Errorf("lost precision: %+v %v", got, err)
	}
}

func TestPAContextAssignmentDeadline(t *testing.T) {
	e, _, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	s := newStubDeadlineScheduler()
	e.SetDeadlineScheduler(s)
	ctx := t.Context()
	job := contextJob(t, e, bot.ID)
	worker, err := e.Delegate(ctx, bot.ID, pa.DelegateRequest{RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"}, JobID: job.ID, Title: "Worker", Spec: "Review", Reason: "Check"})
	if err != nil {
		t.Fatal(err)
	}
	req := futureDeadline(contextJob(t, e, bot.ID).ID)
	req.AssignmentID = worker.AssignmentID
	if _, err := e.ScheduleDeadline(ctx, bot.ID, req); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Errorf("accepted unrelated job: %v", err)
	}
	req.JobID = ""
	dl, err := e.ScheduleDeadline(ctx, bot.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.CancelJob(ctx, job.ID); err != nil {
		t.Fatal(err)
	}
	if !s.cancelled[dl.TimerID] {
		t.Error("assignment-only deadline outlived job")
	}
	if _, err := e.ScheduleDeadline(ctx, bot.ID, req); !errors.Is(err, pa.ErrConflict) {
		t.Errorf("assignment on cancelled job: %v", err)
	}
}

// Close the job between scheduler acceptance and publication of the timer ID.
type closingScheduler struct {
	*stubDeadlineScheduler
	closeJob func()
}

func (s closingScheduler) ScheduleOneShotDeadline(ctx context.Context, botID, sessionID, due, note, assignmentID, jobID string) (string, string, error) {
	id, auto, err := s.stubDeadlineScheduler.ScheduleOneShotDeadline(ctx, botID, sessionID, due, note, assignmentID, jobID)
	s.closeJob()
	return id, auto, err
}

func TestPAContextDeadlinePublication(t *testing.T) {
	for _, mode := range []string{"close", "event failure"} {
		t.Run(mode, func(t *testing.T) {
			e, db, _, _ := setupPATestEnv(t)
			bot := newContextBot(t, e)
			s := newStubDeadlineScheduler()
			ctx := t.Context()
			job := contextJob(t, e, bot.ID)
			if mode == "close" {
				e.SetDeadlineScheduler(closingScheduler{s, func() {
					if _, err := e.FinishWork(ctx, bot.ID, job.ID, "Done", ""); err != nil {
						t.Fatal(err)
					}
				}})
			} else {
				e.SetDeadlineScheduler(s)
				if _, err := db.Writer().ExecContext(ctx, "CREATE TRIGGER reject_deadline BEFORE INSERT ON pa_events WHEN NEW.kind='deadline.scheduled' BEGIN SELECT RAISE(IGNORE); END"); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := e.ScheduleDeadline(ctx, bot.ID, futureDeadline(job.ID)); err == nil || !s.cancelled["timer-1"] {
				t.Errorf("untracked timer: err=%v cancelled=%v", err, s.cancelled)
			}
		})
	}
}

func TestPAContextCancelDeadlineOnce(t *testing.T) {
	e, db, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	s := newStubDeadlineScheduler()
	e.SetDeadlineScheduler(s)
	ctx := t.Context()
	dl, err := e.ScheduleDeadline(ctx, bot.ID, futureDeadline(""))
	if err != nil {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- e.CancelDeadline(ctx, bot.ID, dl.TimerID) }()
	}
	var wins, conflicts int
	for range 2 {
		if err := <-results; err == nil {
			wins++
		} else if errors.Is(err, pa.ErrConflict) {
			conflicts++
		} else {
			t.Error(err)
		}
	}
	var count int
	if err := db.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM pa_events WHERE kind='deadline.cancelled'").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if wins != 1 || conflicts != 1 || count != 1 {
		t.Errorf("%d wins, %d conflicts, %d cancellation events", wins, conflicts, count)
	}
}
