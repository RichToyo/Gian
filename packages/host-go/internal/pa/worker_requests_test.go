package pa_test

import (
	"context"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// request stores a Worker's open approval request as session.Manager does.
func (env *deliveryEnv) request(workerSession, id string) pa.WorkerInteractionRequest {
	env.Helper()
	turnID := env.str(`SELECT id FROM turns WHERE session_id = ? AND status = 'running'`, workerSession)
	env.exec(`
		INSERT INTO proxy_interactions (id, session_id, turn_id, turn_number, category, description, status, revision)
		VALUES (?, ?, ?, 1, 'command', 'run the tests', 'pending', 1)
	`, id, workerSession, turnID)
	return pa.WorkerInteractionRequest{InteractionID: id, SessionID: workerSession, TurnID: turnID, Kind: "approval", Category: "command", Description: "run the tests"}
}

func (env *deliveryEnv) answered(id, status, by string) {
	env.Helper()
	env.exec(`UPDATE proxy_interactions SET status = ?, resolved_by = ? WHERE id = ?`, status, by, id)
}

func (env *deliveryEnv) route(req pa.WorkerInteractionRequest) bool {
	env.Helper()
	routed, err := env.eng.RouteWorkerInteraction(context.Background(), req)
	if err != nil {
		env.Fatal(err)
	}
	return routed
}

// A Worker's request counts as handled only when the assistant has it. Until then the caller
// shows it to the owner, and Gian keeps trying.
func TestWorkerRequestReachesTheAssistantLater(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	env.run()
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	req := env.request(worker.SessionID, "ask-1")
	env.drv.set(bot.SessionID, refused)

	if env.route(req) {
		t.Fatal("the request counts as handled although the assistant never got it")
	}
	if env.route(req) {
		t.Fatal("the same request, asked again, counts as handled")
	}
	env.drv.set(bot.SessionID, "")
	env.eng.AgentReady(ctx, bot.SessionID)
	env.settled()
	if !env.route(req) {
		t.Fatal("the request is not handled although the assistant has it")
	}
	got := env.drv.to(bot.SessionID)
	if len(got) != 1 || strings.Count(got[0].text, "ask-1") == 0 || got[0].kind != "worker.approval" {
		t.Fatalf("the assistant got %+v, want the request once", got)
	}
	if n := env.str(`SELECT COUNT(*) FROM pa_events WHERE kind = 'worker.approval'`); n != "1" {
		t.Fatalf("%s events for one request", n)
	}
}

// Somebody else answered, or the Worker stopped, while the request waited for the assistant:
// the assistant is not asked any more.
func TestAnsweredWorkerRequestIsNotSent(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct{ name, status, by string }{
		{"answered by the owner", "resolved", "user"},
		{"cancelled with its Worker", "cancelled", "auto"},
		{"expired", "expired", "timeout"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := newDeliveryEnv(t)
			env.run()
			bot := env.bot("Ada")
			worker := env.worker(bot, "Build")
			env.drv.set(bot.SessionID, refused)
			env.route(env.request(worker.SessionID, "ask-1"))
			env.answered("ask-1", tc.status, tc.by)
			env.drv.set(bot.SessionID, "")
			env.drv.forget()
			env.eng.AgentReady(ctx, bot.SessionID)
			env.settled()
			if env.drv.tries() != 0 {
				t.Fatalf("the assistant was asked: %+v", env.drv.to(bot.SessionID))
			}
			if got := env.str(`SELECT json_extract(payload_json, '$.delivery_state') FROM pa_events WHERE kind = 'worker.approval'`); got != "obsolete" {
				t.Fatalf("request event = %q, want obsolete", got)
			}
		})
	}
}

// While an answer is on its way to the Worker, the request is neither sent nor dropped.
func TestWorkerRequestWaitsForAnAnswerInFlight(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	env.run()
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.drv.set(bot.SessionID, refused)
	env.route(env.request(worker.SessionID, "ask-1"))
	env.answered("ask-1", "resolving", "user")
	env.drv.set(bot.SessionID, "")
	env.drv.forget()
	env.eng.AgentReady(ctx, bot.SessionID)
	env.settled()
	if env.drv.tries() != 0 {
		t.Fatal("the assistant was asked while the owner's answer was on its way")
	}
	env.answered("ask-1", "pending", "") // the Worker's agent rejected the answer
	env.timers.fire()
	env.settled()
	if got := env.drv.to(bot.SessionID); len(got) != 1 {
		t.Fatalf("the assistant got %d messages, want the request that is open again", len(got))
	}
}

// Requests go out before reports: they hold up a Worker.
func TestWorkerRequestsGoFirst(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	env.run()
	bot := env.bot("Ada")
	build, docs := env.worker(bot, "Build"), env.worker(bot, "Docs")
	env.drv.set(bot.SessionID, refused)
	env.workerDone(build.SessionID, "completed", "The build is green.")
	env.route(env.request(docs.SessionID, "ask-1"))
	env.settled()
	env.drv.set(bot.SessionID, "")
	env.eng.AgentReady(ctx, "")
	env.settled()
	got := env.drv.to(bot.SessionID)
	if len(got) != 2 || got[0].kind != "worker.approval" || got[1].kind != "worker.completed" {
		t.Fatalf("the assistant got %+v, want the request, then the report", got)
	}
}

// An assistant passed the request on to the owner. When it is settled elsewhere, the owner's
// copy closes too, once.
func TestLinkedQuestionClosesWithItsRequest(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.route(env.request(worker.SessionID, "ask-1"))
	var closed []string
	env.eng.SetAskLifecycleHook(func(_ context.Context, ev pa.AskLifecycleEvent) {
		if ev.Action == "cancelled" {
			closed = append(closed, ev.AskID)
		}
	})
	linked, err := env.eng.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "May it run?", SessionID: worker.SessionID, InteractionID: "ask-1"})
	if err != nil {
		t.Fatal(err)
	}
	free, err := env.eng.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "Which name?"})
	if err != nil {
		t.Fatal(err)
	}
	env.eng.CloseAnsweredRequests(ctx)
	if len(closed) != 0 {
		t.Fatal("the question was closed while the request is open")
	}
	env.answered("ask-1", "resolved", "user")
	env.eng.CloseAnsweredRequests(ctx)
	env.eng.CloseAnsweredRequests(ctx)
	if len(closed) != 1 || closed[0] != linked.AskID {
		t.Fatalf("closed %v, want only %s", closed, linked.AskID)
	}
	if got := env.str(`SELECT status FROM pa_asks WHERE id = ?`, free.AskID); got != "pending" {
		t.Fatalf("an unrelated question is %q", got)
	}
}

// The assistant's activity shows a Worker's request while the owner is the one to answer it.
func TestActivityShowsRequestsTheOwnerMustAnswer(t *testing.T) {
	ctx := context.Background()
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	worker := env.worker(bot, "Build")
	env.request(worker.SessionID, "ask-1")
	needs := func() []pa.BotNeedsYouItem {
		view, err := env.eng.GetBotActivityView(ctx, bot.ID, "", 20)
		if err != nil {
			t.Fatal(err)
		}
		return view.NeedsYou
	}
	if got := needs(); len(got) != 0 {
		t.Fatalf("the owner is asked for a request the assistant handles: %+v", got)
	}
	env.exec(`INSERT INTO inbox_items (id, source_kind, status, title, target_json, display_json, actions_json) VALUES ('approval:ask-1', 'session.approval', 'pending', 'Run', '{}', '{}', '[]')`)
	got := needs()
	if len(got) != 1 || got[0].ID != "ask-1" || got[0].Kind != "approval" || got[0].Detail != "Worker: Build" || *got[0].SessionID != worker.SessionID {
		t.Fatalf("activity = %+v, want the Worker's request", got)
	}
	env.answered("ask-1", "resolved", "user")
	if got := needs(); len(got) != 0 {
		t.Fatalf("an answered request is still shown: %+v", got)
	}
}
