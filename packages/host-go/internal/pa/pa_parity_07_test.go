package pa_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func TestP01_AwaitsReplyVerbatimHeuristic(t *testing.T) {
	positives := []string{
		"Done inspecting the build. Should I deploy to staging?",
		"I found two options. Which one would you like？",
		"Ready to proceed. **Should I continue?**",
		"All unit tests passed. Please confirm before I push.",
		"Waiting for your approval to run the migration.",
		"Awaiting your input on the API schema.",
		"This needs your decision before I modify production.",
		"Let me know how you want to proceed.",
	}
	for _, sample := range positives {
		if !pa.AwaitsReply(sample) {
			t.Errorf("expected AwaitsReply(%q) == true", sample)
		}
	}

	negatives := []string{
		"",
		"   ",
		"All 42 tests passed and the build is green.",
		"Refactored auth handler and verified commit abc1234.",
	}
	for _, sample := range negatives {
		if pa.AwaitsReply(sample) {
			t.Errorf("expected AwaitsReply(%q) == false", sample)
		}
	}
}

func TestP01_WorkerCompletionPushbackAndAwaitingReply(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-p01-pushback",
		Name:        "LeadBot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	job, err := engine.OpenWorkWithOrigin(ctx, bot.ID, "Release Check", "Verify tests", &pa.TurnOrigin{Scope: pa.SearchScopeDM})
	if err != nil {
		t.Fatalf("OpenWorkWithOrigin: %v", err)
	}
	delRes, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Verify Migration",
		Spec:         "Check schema",
		Reason:       "Worker check",
		JobID:        job.ID,
	})
	if err != nil {
		t.Fatalf("Delegate: %v", err)
	}

	// Worker ends by asking a question -> awaitingReply must be true and supervising bot must be woken.
	report := "Found a legacy index conflict. Should I drop and recreate the index?"
	completed, evID, err := engine.CompleteAssignment(ctx, delRes.AssignmentID, "completed", report)
	if err != nil {
		t.Fatalf("CompleteAssignment: %v", err)
	}
	if completed.Status != "completed" || evID == "" {
		t.Fatalf("unexpected completed assignment: %+v evID=%q", completed, evID)
	}

	// Verify pa_events payload includes awaitingReply=true and report.
	var payloadRaw string
	if err := db.Reader().QueryRowContext(ctx, `SELECT payload_json FROM pa_events WHERE id = ?`, evID).Scan(&payloadRaw); err != nil {
		t.Fatalf("read pa_event: %v", err)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(payloadRaw), &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if awaiting, _ := payload["awaitingReply"].(bool); !awaiting {
		t.Fatalf("expected awaitingReply=true in pa_events payload, got %s", payloadRaw)
	}

	// Verify supervising bot's session received a delivered turn with worker title, session ID, assignment ID, outcome, awaitingReply hint, and report.
	var turnInput string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT input_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1
	`, bot.SessionID).Scan(&turnInput); err != nil {
		t.Fatalf("expected supervising bot turn after worker completion: %v", err)
	}
	for _, want := range []string{
		"Verify Migration",
		delRes.SessionID,
		delRes.AssignmentID,
		"completed",
		"awaitingReply",
		"Found a legacy index conflict",
	} {
		if !strings.Contains(turnInput, want) {
			t.Fatalf("expected bot pushback turn to contain %q, got %s", want, turnInput)
		}
	}

	// Also test worker.stopped pushback when a second worker is stopped.
	if _, err := pa.NewSQLiteSessionDriver(db).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("complete bot turn: %v", err)
	}
	delRes2, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Long Build",
		Spec:         "Build project",
		Reason:       "Stop test",
	})
	if err != nil {
		t.Fatalf("Delegate 2: %v", err)
	}
	_, stopEvID, err := engine.CompleteAssignment(ctx, delRes2.AssignmentID, "stopped", "Turn interrupted by user")
	if err != nil {
		t.Fatalf("CompleteAssignment stopped: %v", err)
	}
	var stopKind string
	if err := db.Reader().QueryRowContext(ctx, `SELECT kind FROM pa_events WHERE id = ?`, stopEvID).Scan(&stopKind); err != nil {
		t.Fatalf("query stop event: %v", err)
	}
	if stopKind != "worker.stopped" {
		t.Fatalf("expected kind=worker.stopped, got %q", stopKind)
	}
}

func TestP01_WorkerInteractionRoutingAndPausedFallback(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-p01-inter",
		Name:        "SupervisorBot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	delRes, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "Install Deps",
		Spec:         "Run npm install",
		Reason:       "Install packages",
		RootID:       "root-approval",
	})
	if err != nil {
		t.Fatalf("Delegate: %v", err)
	}

	if !engine.ShouldRouteWorkerInteraction(ctx, delRes.SessionID) {
		t.Fatalf("expected ShouldRouteWorkerInteraction=true for active worker with unpaused bot")
	}

	routed, err := engine.RouteWorkerInteraction(ctx, pa.WorkerInteractionRequest{
		InteractionID: "inter-101",
		SessionID:     delRes.SessionID,
		Kind:          "approval",
		Category:      "command",
		Title:         "Run shell command",
		Description:   "Run npm ci in workspace",
		NativeOptions: []pa.WorkerInteractionOption{
			{OptionID: "allow_once", Label: "Allow once"},
			{OptionID: "deny", Label: "Deny"},
		},
	})
	if err != nil || !routed {
		t.Fatalf("RouteWorkerInteraction: routed=%v err=%v", routed, err)
	}

	var turnInput string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT input_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1
	`, bot.SessionID).Scan(&turnInput); err != nil {
		t.Fatalf("expected supervising bot turn for worker approval: %v", err)
	}
	for _, want := range []string{
		"worker.approval",
		"root_id: root-approval",
		delRes.SessionID,
		"inter-101",
		"command",
		"Run npm ci in workspace",
		"allow_once=Allow once",
		"interaction.respond",
		"pa.ask",
	} {
		if !strings.Contains(turnInput, want) {
			t.Fatalf("expected routed approval message to contain %q, got %s", want, turnInput)
		}
	}

	// Pause the supervising bot -> worker interactions must NOT route to bot (fall back to owner).
	if _, err := engine.SetBotPaused(ctx, bot.ID, true); err != nil {
		t.Fatalf("SetBotPaused(true): %v", err)
	}
	if engine.ShouldRouteWorkerInteraction(ctx, delRes.SessionID) {
		t.Fatalf("expected ShouldRouteWorkerInteraction=false when supervising bot is paused")
	}
	routedPaused, err := engine.RouteWorkerInteraction(ctx, pa.WorkerInteractionRequest{
		InteractionID: "inter-102",
		SessionID:     delRes.SessionID,
		Kind:          "question",
		Category:      "question",
		Description:   "Which branch?",
	})
	if err != nil || routedPaused {
		t.Fatalf("expected paused bot NOT to route worker interaction, got routed=%v err=%v", routedPaused, err)
	}
}

func TestP02_FullAccessResolutionAndExternalGroupStrip(t *testing.T) {
	// 1. Live ConfigOptions 1:1 port of full-access.ts
	codexOpts := []proxy.ConfigOption{{
		ID:      "approval_mode",
		Role:    "approval_mode",
		Binding: "turn",
		Choices: []proxy.ConfigChoice{
			{Value: "ask", DisplayName: "Ask"},
			{Value: "full-access", DisplayName: "Full access"},
		},
	}}
	got := pa.ResolveFullAccessConfig(codexOpts)
	if got == nil || got.Turn["approval_mode"] != "full-access" || got.Session != nil {
		t.Fatalf("expected codex turn full-access, got %+v", got)
	}

	claudeSessionOpts := []proxy.ConfigOption{{
		ID:      "permission_mode",
		Role:    "execution_mode",
		Binding: "session",
		Choices: []proxy.ConfigChoice{
			{Value: "default", DisplayName: "Default"},
			{Value: "bypassPermissions", DisplayName: "Bypass permissions"},
		},
	}}
	got = pa.ResolveFullAccessConfig(claudeSessionOpts)
	if got == nil || got.Session["permission_mode"] != "bypassPermissions" || got.Turn != nil {
		t.Fatalf("expected claude session bypassPermissions, got %+v", got)
	}

	hintOpts := []proxy.ConfigOption{{
		ID:      "mode",
		Role:    "approval_mode",
		Binding: "turn",
		Choices: []proxy.ConfigChoice{
			{Value: "safe", DisplayName: "Safe"},
			{Value: "unrestricted", DisplayName: "Unrestricted", Description: "Skip all permission prompts"},
		},
	}}
	got = pa.ResolveFullAccessConfig(hintOpts)
	if got == nil || got.Turn["mode"] != "unrestricted" {
		t.Fatalf("expected hint fallback to match unrestricted, got %+v", got)
	}

	noMatchOpts := []proxy.ConfigOption{{
		ID:      "approval_mode",
		Role:    "approval_mode",
		Binding: "turn",
		Choices: []proxy.ConfigChoice{{Value: "ask", DisplayName: "Ask"}},
	}}
	if pa.ResolveFullAccessConfig(noMatchOpts) != nil {
		t.Fatalf("expected nil when agent advertises no full-access choice")
	}

	// 2. StripAutoApprovalConfig 1:1 port
	stripped := pa.StripAutoApprovalConfig(map[string]any{
		"approval_mode":   "full-access",
		"permission_mode": "bypassPermissions",
		"sandbox_mode":    "auto",
		"acp_approval":    "yolo",
		"grok_permission": "always_approve",
		"safe_approval":   "ask",
		"model":           "gpt-5.4-high",
	})
	for _, removed := range []string{"approval_mode", "permission_mode", "sandbox_mode", "acp_approval", "grok_permission"} {
		if _, exists := stripped[removed]; exists {
			t.Fatalf("expected %q to be stripped, got %+v", removed, stripped)
		}
	}
	if stripped["safe_approval"] != "ask" || stripped["model"] != "gpt-5.4-high" {
		t.Fatalf("expected safe/unrelated keys preserved, got %+v", stripped)
	}

	// 3. Engine CreateBot + Delegate (DM gets full-access + quiet_for_owner=true; external_group strips auto-approval)
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-p02",
		Name:        "FullAccessBot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	botSess, err := db.Sessions().Get(ctx, bot.SessionID)
	if err != nil {
		t.Fatalf("get bot session: %v", err)
	}
	if botSess.ApprovalMode == nil || *botSess.ApprovalMode != "bypassPermissions" {
		t.Fatalf("expected Claude bot session ApprovalMode=bypassPermissions, got %v", botSess.ApprovalMode)
	}

	// DM delegation -> Codex worker gets full-access AND quiet_for_owner=true (P0-2 + P0-4).
	dmDel, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "DM Worker",
		Spec:         "Do DM work",
		Reason:       "DM full access",
	})
	if err != nil {
		t.Fatalf("Delegate DM: %v", err)
	}
	dmWorker, err := db.Sessions().Get(ctx, dmDel.SessionID)
	if err != nil {
		t.Fatalf("get DM worker session: %v", err)
	}
	if dmWorker.ApprovalMode == nil || *dmWorker.ApprovalMode != "full-access" {
		t.Fatalf("expected Codex DM worker ApprovalMode=full-access, got %v", dmWorker.ApprovalMode)
	}
	var dmTurnConfig string
	if err := db.Reader().QueryRowContext(ctx, `SELECT turn_config_json FROM sessions WHERE id = ?`, dmWorker.ID).Scan(&dmTurnConfig); err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{`"approval_mode":"full-access"`, `"approval_policy":"never"`, `"sandbox_mode":"danger-full-access"`} {
		if !strings.Contains(dmTurnConfig, expected) {
			t.Fatalf("Codex worker turn config missing %s: %s", expected, dmTurnConfig)
		}
	}
	if !dmWorker.QuietForOwner || !dmWorker.ToWire().QuietForOwner {
		t.Fatalf("P0-4: expected delegated worker session to have quiet_for_owner=true, got %+v", dmWorker)
	}

	// External group channel delegation -> strips auto-approval back to ask!
	extOrigin := pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ext-company-ch", Epoch: "1"}
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, extOrigin); err != nil {
		t.Fatalf("SetActiveTurnOrigin: %v", err)
	}
	extDel, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"},
		Title:        "External Worker",
		Spec:         "Do external channel work",
		Reason:       "External group strip test",
		CallerOrigin: &extOrigin,
	})
	if err != nil {
		t.Fatalf("Delegate external_group: %v", err)
	}
	extWorker, err := db.Sessions().Get(ctx, extDel.SessionID)
	if err != nil {
		t.Fatalf("get external worker session: %v", err)
	}
	if extWorker.ApprovalMode == nil || *extWorker.ApprovalMode != "ask" {
		t.Fatalf("P0-2: expected external_group worker auto-approval stripped to ask, got %v", extWorker.ApprovalMode)
	}
	var extTurnConfig string
	if err := db.Reader().QueryRowContext(ctx, `SELECT COALESCE(turn_config_json, '') FROM sessions WHERE id = ?`, extWorker.ID).Scan(&extTurnConfig); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(extTurnConfig, "full-access") || strings.Contains(extTurnConfig, `"never"`) || strings.Contains(extTurnConfig, "danger-full-access") {
		t.Fatalf("external_group retained automatic Codex approval config: %s", extTurnConfig)
	}
}

func TestP07_PausedHoldAndResumePlusAnswerAskAndOpenWorkWake(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-p07",
		Name:        "QueueBot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// 1. Unpaused OpenWork wakes bot session immediately.
	job, err := engine.OpenWork(ctx, bot.ID, "Ship 0.8.1", "Complete PA parity")
	if err != nil {
		t.Fatalf("OpenWork: %v", err)
	}
	var openWorkTurn string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT input_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1
	`, bot.SessionID).Scan(&openWorkTurn); err != nil {
		t.Fatalf("expected OpenWork to start turn on unpaused bot: %v", err)
	}
	if !strings.Contains(openWorkTurn, "Owner opened work item "+job.ID+": Ship 0.8.1") {
		t.Fatalf("unexpected OpenWork turn input: %s", openWorkTurn)
	}

	// Complete active turn so AnswerAsk starts a fresh turn cleanly.
	if _, err := pa.NewSQLiteSessionDriver(db).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("CompleteActiveTurn: %v", err)
	}

	// 2. Unpaused AnswerAsk wakes bot session immediately with question + answer + worker linkage.
	askRes, err := engine.AskOwner(ctx, bot.ID, pa.AskRequest{
		JobID:    job.ID,
		Question: "Should we enable feature X?",
		Options:  []string{"Yes", "No"},
	})
	if err != nil {
		t.Fatalf("AskOwner: %v", err)
	}
	if _, err := engine.AnswerAsk(ctx, bot.ID, askRes.AskID, "Yes, enable it", ""); err != nil {
		t.Fatalf("AnswerAsk: %v", err)
	}
	var askTurn string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT input_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1
	`, bot.SessionID).Scan(&askTurn); err != nil {
		t.Fatalf("expected AnswerAsk to start turn on unpaused bot: %v", err)
	}
	if !strings.Contains(askTurn, "Owner answered your question "+askRes.AskID) || !strings.Contains(askTurn, "Yes, enable it") {
		t.Fatalf("unexpected AnswerAsk turn input: %s", askTurn)
	}

	if _, err := pa.NewSQLiteSessionDriver(db).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("CompleteActiveTurn 2: %v", err)
	}

	// 3. Pause bot -> SendBotMessage, OpenWork, and AnswerAsk MUST NOT start a turn; they hold events until resume.
	if _, err := engine.SetBotPaused(ctx, bot.ID, true); err != nil {
		t.Fatalf("SetBotPaused(true): %v", err)
	}
	var turnsBefore int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnsBefore)

	pausedDeliv, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "Queued while paused",
		TurnSource: "dm",
	})
	if err != nil {
		t.Fatalf("SendBotMessage while paused: %v", err)
	}
	if pausedDeliv.State != "pending" {
		t.Fatalf("expected paused SendBotMessage state=pending, got %+v", pausedDeliv)
	}

	if _, err := engine.OpenWork(ctx, bot.ID, "Paused Work", "Hold until resume"); err != nil {
		t.Fatalf("OpenWork while paused: %v", err)
	}

	var turnsWhilePaused int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnsWhilePaused)
	if turnsWhilePaused != turnsBefore {
		t.Fatalf("expected ZERO new turns while bot is paused (before=%d after=%d)", turnsBefore, turnsWhilePaused)
	}

	// 4. Resume bot -> held events are delivered!
	if _, err := engine.SetBotPaused(ctx, bot.ID, false); err != nil {
		t.Fatalf("SetBotPaused(false): %v", err)
	}
	var turnsAfterResume int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnsAfterResume)
	if turnsAfterResume != turnsBefore+1 {
		t.Fatalf("expected 1 batched turn delivered after resuming bot (before=%d after=%d)", turnsBefore, turnsAfterResume)
	}
	var resumedInput string
	_ = db.Reader().QueryRowContext(ctx, `SELECT input_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1`, bot.SessionID).Scan(&resumedInput)
	if !strings.Contains(resumedInput, "Queued while paused") || !strings.Contains(resumedInput, "Paused Work") {
		t.Fatalf("expected resumed batch turn to contain both held events, got %s", resumedInput)
	}
}
