package mcp_test

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type runtimeFunc func(context.Context, mcp.InteractionRespondRequest) error

func (f runtimeFunc) RespondInteraction(ctx context.Context, req mcp.InteractionRespondRequest) error {
	return f(ctx, req)
}

func adminActorForRegression(t *testing.T, st *testStack, id string) mcp.Actor {
	t.Helper()
	cred, err := st.dispatcher.Credentials().IssueExternalCredential(context.Background(), id, mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := st.dispatcher.Credentials().AuthenticateBearer(context.Background(), "Bearer "+cred.Token)
	if err != nil {
		t.Fatal(err)
	}
	return actor
}

// The agent's report of an answer can close the question before the answer is written down. The Host then
// leaves the name of the attempt in the row; everybody else who closes it writes their own.
func TestInteractionRespondAcceptsProviderSideResolution(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "provider-resolution-session", Executor: "codex", Status: "idle"})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name, options, pick string
		answers             map[string]any
		status, decision    string
		by                  string // empty: the name stays
		want                string // the decision that is written down, or empty when the answer is refused
	}{
		{"for the session", `[{"optionId":"acceptForSession","label":"Allow for session"}]`, "acceptForSession", nil, "resolved", "allow_session", "", "allow_session"},
		{"typed", `[{"optionId":"submit","label":"Submit","kind":"submit"}]`, "submit", map[string]any{"where": "north"}, "resolved", "submit", "", "submit"},
		{"no word about the decision", `[{"optionId":"submit","label":"Submit","kind":"submit"}]`, "submit", nil, "resolved", "", "", "submit"},
		{"a no", `[{"optionId":"cancel","label":"Cancel","kind":"cancel"}]`, "cancel", nil, "cancelled", "", "", "decline"},
		{"a different decision", `[{"optionId":"accept","label":"Allow"}]`, "accept", nil, "resolved", "decline", "", ""},
		{"a yes to a cancelled question", `[{"optionId":"accept","label":"Allow"}]`, "accept", nil, "cancelled", "", "", ""},
		{"somebody else, the same decision", `[{"optionId":"accept","label":"Allow"}]`, "accept", nil, "resolved", "accept", "im", ""},
		{"the turn ended", `[{"optionId":"cancel","label":"Cancel","kind":"cancel"}]`, "cancel", nil, "cancelled", "", "auto", ""},
		{"expired", `[{"optionId":"accept","label":"Allow"}]`, "accept", nil, "expired", "", "auto", ""},
	} {
		for _, moment := range []string{"before", "in the middle"} {
			t.Run(c.name+", "+moment, func(t *testing.T) {
				id := "provider-resolution " + t.Name()
				if _, err := st.db.Writer().ExecContext(ctx, `
					INSERT INTO proxy_interactions (id, session_id, category, description, native_options_json, status, revision)
					VALUES (?, ?, 'native_choice', 'Allow command', ?, 'pending', 1)
				`, id, sess.ID, c.options); err != nil {
					t.Fatal(err)
				}
				closed := make(chan error, 1)
				closeQuestion := func() {
					_, err := st.db.Writer().ExecContext(ctx, `
						UPDATE proxy_interactions
						SET status = ?, decision = NULLIF(?, ''), resolved_by = COALESCE(NULLIF(?, ''), resolved_by)
						WHERE id = ? AND status = 'resolving'
					`, c.status, c.decision, c.by, id)
					closed <- err
				}
				var replied atomic.Bool
				disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
					DB: st.db, LeaseRenewalInterval: time.Hour,
					InteractionRuntime: runtimeFunc(func(context.Context, mcp.InteractionRespondRequest) error {
						if moment == "before" {
							closeQuestion()
						}
						replied.Store(true)
						return nil
					}),
					// The bookkeeping reads the clock inside its first transaction. What waits for the database then
					// is served before the next one, which closes the question.
					Clock: func() time.Time {
						if replied.CompareAndSwap(true, false) && moment == "in the middle" {
							waiting := st.db.Writer().Stats().WaitCount
							go closeQuestion()
							for deadline := time.Now().Add(20 * time.Second); st.db.Writer().Stats().WaitCount == waiting; time.Sleep(time.Millisecond) {
								if time.Now().After(deadline) {
									t.Error("nothing waits for the database")
									break
								}
							}
						}
						return time.Now()
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				defer disp.Close()
				cred, err := disp.Credentials().IssueExternalCredential(ctx, id, mcp.RoleAdmin, nil, time.Hour)
				if err != nil {
					t.Fatal(err)
				}
				actor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
				if err != nil {
					t.Fatal(err)
				}
				params := map[string]any{"session_id": sess.ID, "interaction_id": id, "native_option_id": c.pick}
				if c.answers != nil {
					params["answers"] = c.answers
				}
				result := disp.Dispatch(ctx, actor, "request", "interaction.respond", params, id)
				if err := <-closed; err != nil {
					t.Fatal(err)
				}
				row := func() string {
					var row string
					if err := st.db.Reader().QueryRowContext(ctx, `
						SELECT json_array(status, decision, answers_json, CASE WHEN resolved_by LIKE 'inflight:%' THEN 'the attempt' ELSE resolved_by END)
						FROM proxy_interactions WHERE id = ?
					`, id).Scan(&row); err != nil {
						t.Fatal(err)
					}
					return row
				}
				if c.want == "" {
					var decision, by any = nil, "the attempt"
					if c.decision != "" {
						decision = c.decision
					}
					if c.by != "" {
						by = c.by
					}
					if result.OK || result.Error.Code != mcp.ErrCodeUnknownOutcome {
						t.Errorf("the answer must be refused: %+v", result)
					}
					if want, _ := json.Marshal([]any{c.status, decision, nil, by}); row() != string(want) {
						t.Errorf("the question is %s, want it untouched: %s", row(), want)
					}
					return
				}
				if !result.OK {
					t.Errorf("the answer must be a success: %+v", result.Error)
				}
				var answers any
				if c.answers != nil {
					raw, _ := json.Marshal(c.answers)
					answers = string(raw)
				}
				if want, _ := json.Marshal([]any{"resolved", c.want, answers, actor.CallerID}); row() != string(want) {
					t.Errorf("the question is %s, want %s", row(), want)
				}
				var left int
				if err := st.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM config WHERE key LIKE 'mcp.interaction%' AND instr(key, ?)`, id).Scan(&left); err != nil || left != 0 {
					t.Errorf("%d markers stayed behind (%v)", left, err)
				}
			})
		}
	}
}

func TestSessionGetHydratesAgent(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	actor := adminActorForRegression(t, st, "hydration-admin")
	id := "agent-claude"
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "hydrated", Executor: "claude", AgentID: &id, Status: "done"})
	if err != nil {
		t.Fatal(err)
	}
	d, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, PA: st.paEng, HydrateAgent: func(_ context.Context, ag storage.Agent) storage.UserAgentStatusWire {
		wire := ag.ToUserAgentStatus()
		wire.CLI.State, wire.Plugin.State = "ready", "ready"
		return wire
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	result := d.Dispatch(ctx, actor, "hydration", "session.get", map[string]any{"session_id": sess.ID}, "")
	if !result.OK {
		t.Fatal(result.Error)
	}
	wire := result.Data.(map[string]any)["agent"].(storage.UserAgentStatusWire)
	if wire.CLI.State != "ready" || wire.Plugin.State != "ready" {
		t.Fatal("agent was not hydrated")
	}
}

func TestSessionGetReturnsDelegatedCodexApprovalConfig(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	actor := adminActorForRegression(t, st, "session-config-admin")
	if _, err := st.db.Agents().Create(ctx, storage.Agent{
		ID: "agent-codex", Name: "Codex", PluginID: "codex", Executor: "codex", Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Config supervisor", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	delegated, err := st.paEng.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Codex config worker", Spec: "Run without interactive approvals", Reason: "Verify worker config",
	})
	if err != nil {
		t.Fatal(err)
	}
	result := st.dispatcher.Dispatch(ctx, actor, "session-config-request", "session.get", map[string]any{"session_id": delegated.SessionID}, "")
	if !result.OK {
		t.Fatalf("session.get failed: %+v", result)
	}
	data := result.Data.(map[string]any)
	sessionWire := data["session"].(storage.SessionWire)
	if sessionWire.ApprovalMode == nil || *sessionWire.ApprovalMode != "full-access" {
		t.Fatalf("approval mode was not persisted: %+v", sessionWire.ApprovalMode)
	}
	values := sessionWire.ExecutorConfig.Values
	if values["approval_mode"] != "full-access" || values["approval_policy"] != "never" || values["sandbox_mode"] != "danger-full-access" {
		t.Fatalf("Codex native approval config missing from session.get: %+v", values)
	}
}
