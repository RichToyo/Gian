package mcp_test

import (
	"context"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type providerResolvingRuntime struct {
	stack    *testStack
	decision string
	actor    string
}

func (r *providerResolvingRuntime) RespondInteraction(ctx context.Context, req mcp.InteractionRespondRequest) error {
	decision := r.decision
	if decision == "" {
		decision = req.NativeOptionID
	}
	actor := r.actor
	if actor == "" {
		actor = "auto"
	}
	_, err := r.stack.db.Writer().ExecContext(ctx, `
		UPDATE proxy_interactions
		SET status = 'resolved', decision = ?, resolved_by = ?, resolved_at = datetime('now'), revision = revision + 1
		WHERE id = ? AND session_id = ? AND status = 'resolving'
	`, decision, actor, req.InteractionID, req.SessionID)
	return err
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

func TestInteractionRespondAcceptsProviderSideResolution(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	actor := adminActorForRegression(t, st, "provider-resolution-admin")
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "provider-resolution-session", Executor: "codex", Status: "idle"})
	if err != nil {
		t.Fatal(err)
	}
	runtime := &providerResolvingRuntime{stack: st, decision: "allow_session"}
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, InteractionRuntime: runtime})
	if err != nil {
		t.Fatal(err)
	}
	defer disp.Close()
	cred, err := disp.Credentials().IssueExternalCredential(ctx, "provider-runtime-admin", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	actor, err = disp.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, native_options_json, status, revision)
		VALUES ('provider-resolution', ?, 'native_choice', 'Allow command', '[{"optionId":"acceptForSession","label":"Allow for session"}]', 'pending', 1)
	`, sess.ID); err != nil {
		t.Fatal(err)
	}
	result := disp.Dispatch(ctx, actor, "provider-resolution-request", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "provider-resolution", "native_option_id": "acceptForSession",
	}, "provider-resolution-idempotency")
	if !result.OK {
		t.Fatalf("provider-side resolution must be an idempotent success: %+v", result)
	}

	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, native_options_json, status, revision)
		VALUES ('provider-mismatch', ?, 'native_choice', 'Allow command', '[{"optionId":"accept","label":"Allow"}]', 'pending', 1)
	`, sess.ID); err != nil {
		t.Fatal(err)
	}
	runtime.decision = "different-decision"
	mismatch := disp.Dispatch(ctx, actor, "provider-mismatch-request", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "provider-mismatch", "native_option_id": "accept",
	}, "provider-mismatch-idempotency")
	if mismatch.OK || mismatch.Error == nil || mismatch.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("a different provider decision must not be accepted: %+v", mismatch)
	}

	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, native_options_json, status, revision)
		VALUES ('provider-actor-mismatch', ?, 'native_choice', 'Allow command', '[{"optionId":"accept","label":"Allow"}]', 'pending', 1)
	`, sess.ID); err != nil {
		t.Fatal(err)
	}
	runtime.decision = "accept"
	runtime.actor = "different-actor"
	actorMismatch := disp.Dispatch(ctx, actor, "provider-actor-mismatch-request", "interaction.respond", map[string]any{
		"session_id": sess.ID, "interaction_id": "provider-actor-mismatch", "native_option_id": "accept",
	}, "provider-actor-mismatch-idempotency")
	if actorMismatch.OK || actorMismatch.Error == nil || actorMismatch.Error.Code != mcp.ErrCodeUnknownOutcome {
		t.Fatalf("a different resolving actor must not be accepted: %+v", actorMismatch)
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
