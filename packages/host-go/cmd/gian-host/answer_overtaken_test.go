package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
)

// stubAsk is a question of a stub agent.
type stubAsk struct {
	Kind    string           `json:"kind"`
	Actions []string         `json:"actions"`
	Inputs  []map[string]any `json:"inputs"`
	Cancels []string         `json:"cancels"` // reported as cancelled, as Grok and Kimi do with a "no" to a question
	Held    bool             `json:"held"`    // the report of the answer waits for the file "event"
}

// answerRuntime takes an assistant's answer to the Worker's agent. replied runs when the agent's reply
// is there and the Host's own bookkeeping has not begun.
type answerRuntime struct {
	mcp.InteractionRuntime
	replied func(context.Context)
}

func (r answerRuntime) RespondInteraction(ctx context.Context, req mcp.InteractionRespondRequest) error {
	err := r.InteractionRuntime.RespondInteraction(ctx, req)
	r.replied(ctx)
	return err
}

// A connector reports an answer right behind its reply to it. Whenever the Host handles that report, the
// assistant's answer is a success and is written down as the assistant's, with what it said.
func TestHostRecordsAnAssistantsAnswerWheneverItIsReported(t *testing.T) {
	h := newWorkerHost(t)
	bot := h.assistant("Ada")
	where := []map[string]any{{"id": "where", "label": "Where to?", "type": "text", "required": true}}
	for _, c := range []struct {
		name     string
		ask      stubAsk
		pick     string
		answers  map[string]any
		reported string // the decision in the report
	}{
		{"once", stubAsk{Kind: "permission", Actions: []string{"allow_once", "reject_once"}}, "allow_once", nil, "allow_once"},
		{"for the session", stubAsk{Kind: "permission", Actions: []string{"accept", "acceptForSession", "decline"}}, "acceptForSession", nil, "allow_session"},
		{"no", stubAsk{Kind: "permission", Actions: []string{"allow_once", "reject_once"}}, "reject_once", nil, "decline"},
		{"the connector's own word", stubAsk{Kind: "approval", Actions: []string{"approved", "rejected"}}, "approved", nil, "approved"},
		{"typed", stubAsk{Kind: "question", Actions: []string{"submit", "cancel"}, Inputs: where}, "submit", map[string]any{"where": "north"}, "submit"},
		{"no, reported as cancelled", stubAsk{Kind: "question", Actions: []string{"submit", "cancel"}, Cancels: []string{"cancel"}}, "cancel", nil, "decline"},
	} {
		for _, moment := range []string{"before", "in the middle", "after"} {
			t.Run(c.name+", "+moment, func(t *testing.T) {
				h.T = t
				ctx := context.Background()
				c.ask.Held = moment != "before"
				spec, err := json.Marshal(c.ask)
				if err != nil {
					t.Fatal(err)
				}
				worker := h.delegate(bot, "STUB-ASK-WITH "+string(spec))
				id := ""
				h.eventually("the question", func() bool {
					id = h.str(`SELECT id FROM proxy_interactions WHERE session_id = ? AND status = 'pending'`, worker.SessionID)
					return id != ""
				})
				event := filepath.Join(h.agentDir("codex"), "event")
				report := func() {
					if err := os.WriteFile(event, nil, 0o600); err != nil {
						t.Error(err)
					}
				}
				var replied atomic.Bool
				written := 0
				renewal := time.Hour
				if moment == "before" {
					renewal = time.Millisecond
				}
				dispatcher, err := mcp.NewDispatcher(mcp.DispatcherOptions{
					DB: h.db, Bus: h.bus, PA: h.m45.PA, Credentials: h.m45.Creds, LeaseRenewalInterval: renewal,
					InteractionRuntime: answerRuntime{&sessionInteractionRuntimeAdapter{sessMgr: h.m2.Sessions}, func(ctx context.Context) {
						if moment == "before" {
							h.eventually("the report", func() bool { return h.str(`SELECT status FROM proxy_interactions WHERE id = ?`, id) != "resolving" })
							select { // some renewals of the lease meet a question that is closed
							case <-ctx.Done():
							case <-time.After(20 * time.Millisecond):
							}
						}
						replied.Store(true)
					}},
					// The bookkeeping reads the clock inside its two transactions. The report comes during the second
					// one, which closes the question, and has to wait for the database.
					Clock: func() time.Time {
						if moment == "in the middle" && replied.Load() {
							if written++; written == 2 {
								report()
								h.eventually("the report", func() bool { _, err := os.Stat(event); return err != nil })
							}
						}
						return time.Now()
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				defer dispatcher.Close()

				actor := h.asAssistant(bot)
				params := map[string]any{"session_id": worker.SessionID, "interaction_id": id, "native_option_id": c.pick}
				if c.answers != nil {
					params["answers"] = c.answers
				}
				key := uuid.NewString()
				for _, try := range []string{"the answer", "the same again"} {
					if res := dispatcher.Dispatch(ctx, actor, try, "interaction.respond", params, key); !res.OK {
						t.Fatalf("%s: %+v", try, res.Error)
					}
				}
				if res := dispatcher.Dispatch(ctx, actor, "r", "interaction.respond", params, uuid.NewString()); res.OK || res.Error.Code != mcp.ErrCodeInteractionAlreadyResolved {
					t.Fatalf("a second answer: %+v", res)
				}
				if moment == "after" {
					report()
				}
				// Who closes the question first writes the decision in its own words.
				decision, revision := c.pick, 2
				if moment == "before" {
					decision = c.reported
					if c.ask.Cancels != nil {
						revision = 3 // a cancelled question counts as a change of its own
					}
				}
				h.eventually("the Worker's end", func() bool {
					return h.str(`SELECT status FROM turns WHERE session_id = ?`, worker.SessionID) == "completed"
				})

				typed, _ := json.Marshal(c.answers)
				got := h.str(`SELECT json_array(status, decision, COALESCE(answers_json, 'null'), resolved_by, revision) FROM proxy_interactions WHERE id = ?`, id)
				want, _ := json.Marshal([]any{"resolved", decision, string(typed), actor.CallerID, revision})
				if got != string(want) {
					t.Errorf("the question is %s, want %s", got, want)
				}
				if left := h.str(`SELECT group_concat(key || ' ' || value) FROM config WHERE key LIKE 'mcp.interaction%' AND instr(key, ?)`, id); left != "" {
					t.Errorf("a marker stayed behind: %s", left)
				}
			})
		}
	}
}
