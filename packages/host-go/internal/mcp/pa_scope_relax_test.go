package mcp_test

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func setupScopeRelaxBot(t *testing.T, st *testStack, id, name string) (pa.Bot, mcp.Actor, mcp.Actor) {
	t.Helper()
	ctx := context.Background()
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:           id,
		Name:         name,
		AgentID:      "agent-claude",
		WorkspaceID:  "ws-main",
		Instructions: "Coordinate tasks",
	})
	if err != nil {
		t.Fatalf("create bot %s: %v", id, err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatalf("set channel epoch ready: %v", err)
	}
	issue := func(scope pa.SearchScope) mcp.Actor {
		cred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
			SessionID:         bot.SessionID,
			BotID:             bot.ID,
			Role:              mcp.RolePABot,
			ChannelEpochReady: true,
			SearchScope:       scope,
		})
		if err != nil {
			t.Fatalf("issue cred (%s): %v", scope, err)
		}
		actor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
		if err != nil {
			t.Fatalf("auth cred (%s): %v", scope, err)
		}
		return actor
	}
	return bot, issue(pa.SearchScopeDM), issue(pa.SearchScopeChannel)
}

func startLiveBotTurn(t *testing.T, st *testStack, bot pa.Bot, turnSource, channelID, epoch, rootID, text string) {
	t.Helper()
	ctx := context.Background()
	drv := pa.NewSQLiteSessionDriver(st.db)
	for {
		next, err := drv.CompleteActiveTurn(ctx, bot.SessionID)
		if err != nil {
			t.Fatalf("complete active turn: %v", err)
		}
		if next == nil {
			break
		}
	}
	_, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       text,
		TurnSource: turnSource,
		ChannelID:  channelID,
		Epoch:      epoch,
		RootID:     rootID,
	})
	if err != nil {
		t.Fatalf("start live turn (%s): %v", turnSource, err)
	}
}

// TestWSF3_ChannelTurnEqualsDMScopeAllMethodGroups verifies that a PA bot in a
// channel turn has the exact same tool scope as in a DM turn across IM, workers,
// jobs, status, memory, search, bot settings, connectors, and schedules.
func TestWSF3_ChannelTurnEqualsDMScopeAllMethodGroups(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	connSvc, err := connector.NewService(connector.ServiceOptions{
		DB:      st.db,
		DataDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("new connector service: %v", err)
	}
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:        st.db,
		Bus:       st.evBus,
		PA:        st.paEng,
		Schedule:  st.schedEng,
		Connector: connSvc,
	})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}
	defer disp.Close()
	imRT := &recordingIMRuntime{}
	disp.SetIMRuntime(imRT)
	st.dispatcher = disp

	bot, dmActor, chanActor := setupScopeRelaxBot(t, st, "bot-parity", "Parity Bot")

	// Start a DM turn and create baseline DM-origin resources (job, worker, memory, connector, schedule).
	startLiveBotTurn(t, st, bot, "dm", "", "", "", "DM baseline prompt with DM_NEEDLE_77")
	dmActor, err = disp.Credentials().AuthenticateBearer(ctx, "Bearer "+mustIssueToken(t, disp, bot, pa.SearchScopeDM))
	if err != nil {
		t.Fatalf("auth dm: %v", err)
	}

	dmWork := disp.Dispatch(ctx, dmActor, "dm-work", "pa.work", map[string]any{
		"title": "DM Tracked Job", "goal": "DM_GOAL_PARITY",
	}, "idem-dm-work")
	if !dmWork.OK {
		t.Fatalf("dm pa.work failed: %+v", dmWork)
	}
	dmJobID := expansionData(t, dmWork)["job_id"].(string)

	dmDel := disp.Dispatch(ctx, dmActor, "dm-del", "pa.delegate", map[string]any{
		"difficulty": "standard",
		"title":      "DM Worker",
		"spec":       "Inspect DM parity",
		"reason":     "Parity test",
		"job_id":     dmJobID,
	}, "idem-dm-del")
	if !dmDel.OK {
		t.Fatalf("dm pa.delegate failed: %+v", dmDel)
	}
	dmWorkerSessID := expansionData(t, dmDel)["session_id"].(string)
	dmAssignID := expansionData(t, dmDel)["assignment_id"].(string)

	if res := disp.Dispatch(ctx, dmActor, "dm-mem-write", "pa.memory.write", map[string]any{
		"path": "notes/parity.md", "content": "SECRET_MEMORY_PARITY_LINE\n",
	}, "idem-dm-mem-write"); !res.OK {
		t.Fatalf("dm pa.memory.write failed: %+v", res)
	}
	if res := disp.Dispatch(ctx, dmActor, "dm-conn-create", "pa.connectors.create", map[string]any{
		"name": "dm-hook", "description": "DM webhook",
	}, "idem-dm-conn-create"); !res.OK {
		t.Fatalf("dm pa.connectors.create failed: %+v", res)
	}
	dmSched := disp.Dispatch(ctx, dmActor, "dm-sched-create", "schedule.create", map[string]any{
		"name":     "DM Cron",
		"prompt":   "Run DM check",
		"trigger":  map[string]any{"kind": "cron", "expression": "0 * * * *"},
		"timezone": "UTC",
	}, "idem-dm-sched-create")
	if !dmSched.OK {
		t.Fatalf("dm schedule.create failed: %+v", dmSched)
	}
	dmSchedID := expansionData(t, dmSched)["schedule"].(map[string]any)["id"].(string)

	// Switch to a LIVE CHANNEL TURN and re-authenticate token (which resolves SearchScopeChannel).
	startLiveBotTurn(t, st, bot, "channel", "conv-ch-1", "1", "root-ch-1", "Channel turn prompt")
	chanActor, err = disp.Credentials().AuthenticateBearer(ctx, "Bearer "+mustIssueToken(t, disp, bot, pa.SearchScopeChannel))
	if err != nil {
		t.Fatalf("auth channel: %v", err)
	}
	if chanActor.SearchScope != pa.SearchScopeChannel {
		t.Fatalf("expected channel SearchScope, got %q", chanActor.SearchScope)
	}

	// 1. Cross-channel and DM IM access from a channel turn.
	imCases := []struct {
		method string
		params map[string]any
		idem   string
	}{
		{"im.messages.send", map[string]any{"text": "reply in triggering channel"}, "idem-ch-im-default"},
		{"im.messages.send", map[string]any{"conversation_id": "conv-other-ch", "text": "cross channel post"}, "idem-ch-im-cross"},
		{"im.messages.send", map[string]any{"conversation_id": "conv-owner-dm", "text": "cross DM post"}, "idem-ch-im-dm"},
		{"im.messages.read", map[string]any{"conversation_id": "conv-owner-dm"}, ""},
		{"im.messages.search", map[string]any{"query": "deploy"}, ""},
		{"im.messages.manage", map[string]any{"conversation_id": "conv-other-ch", "message_id": "msg-99", "action": "react", "emoji": "thumbs_up", "present": true}, "idem-ch-im-manage"},
		{"im.conversations.list", map[string]any{"kind": "dm"}, ""},
		{"im.conversations.list", map[string]any{"kind": "all"}, ""},
		{"im.conversations.manage", map[string]any{"action": "open_dm", "target_bot_id": "peer-bot"}, "idem-ch-im-open-dm"},
	}
	for i, tc := range imCases {
		res := disp.Dispatch(ctx, chanActor, "ch-im-"+tc.method, tc.method, tc.params, tc.idem)
		if !res.OK {
			t.Fatalf("channel IM case %d (%s) failed: %+v", i, tc.method, res)
		}
	}
	imRT.mu.Lock()
	if got := imRT.params[0]["conversation_id"]; got != "conv-ch-1" {
		t.Fatalf("omitted conversation_id on channel send should default to conv-ch-1, got %v", got)
	}
	if got := imRT.params[1]["conversation_id"]; got != "conv-other-ch" {
		t.Fatalf("explicit cross-channel conversation_id got %v", got)
	}
	if got := imRT.params[2]["conversation_id"]; got != "conv-owner-dm" {
		t.Fatalf("explicit DM conversation_id got %v", got)
	}
	if _, forced := imRT.params[4]["conversation_id"]; forced {
		t.Fatalf("im.messages.search without conversation_id must not force active channel, got %v", imRT.params[4])
	}
	if _, forced := imRT.params[6]["conversation_id"]; forced {
		t.Fatalf("im.conversations.list must not force active channel, got %v", imRT.params[6])
	}
	imRT.mu.Unlock()

	// 2. Own Workers, jobs, and status from a channel turn.
	sessList := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sess-list", "session.list", map[string]any{}, ""))
	sessListJSON := mustJSON(t, sessList)
	if !strings.Contains(sessListJSON, bot.SessionID) || !strings.Contains(sessListJSON, dmWorkerSessID) {
		t.Fatalf("channel session.list missing own primary or DM worker session: %s", sessListJSON)
	}
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sess-get-self", "session.get", map[string]any{"session_id": bot.SessionID}, ""))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sess-get-worker", "session.get", map[string]any{"session_id": dmWorkerSessID}, ""))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sess-read-self", "session.read", map[string]any{"session_id": bot.SessionID}, ""))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sess-read-worker", "session.read", map[string]any{"session_id": dmWorkerSessID}, ""))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sess-send-worker", "session.send", map[string]any{"session_id": dmWorkerSessID, "text": "follow up from channel"}, "idem-ch-send-w"))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sess-stop-worker", "session.stop", map[string]any{"session_id": dmWorkerSessID}, "idem-ch-stop-w"))

	statusFull := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-status-full", "pa.status", map[string]any{"mode": "full"}, ""))
	statusFullJSON := mustJSON(t, statusFull)
	if !strings.Contains(statusFullJSON, dmJobID) || !strings.Contains(statusFullJSON, dmAssignID) || !strings.Contains(statusFullJSON, "DM_GOAL_PARITY") {
		t.Fatalf("channel pa.status(full) missing DM job/assignment: %s", statusFullJSON)
	}
	if ac, _ := statusFull["active_connectors"].(float64); ac < 1 {
		t.Fatalf("channel pa.status(full) missing active_connectors: %s", statusFullJSON)
	}
	statusSummary := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-status-sum", "pa.status", map[string]any{"mode": "summary"}, ""))
	if !strings.Contains(mustJSON(t, statusSummary), dmJobID) {
		t.Fatalf("channel pa.status(summary) missing DM job: %s", mustJSON(t, statusSummary))
	}

	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-ask", "pa.ask", map[string]any{
		"question": "Approve next step?", "job_id": dmJobID, "session_id": dmWorkerSessID,
	}, "idem-ch-ask"))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-deadline", "pa.deadline", map[string]any{
		"due_at": time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339),
		"note":   "Check worker progress", "job_id": dmJobID, "assignment_id": dmAssignID,
	}, "idem-ch-deadline"))
	chWork := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-work", "pa.work", map[string]any{
		"title": "Channel Job To Cancel", "goal": "Cancel check",
	}, "idem-ch-work"))
	chJobID := chWork["job_id"].(string)
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-job-cancel", "pa.job.cancel", map[string]any{
		"job_id": chJobID,
	}, "idem-ch-job-cancel"))
	// Mark all assignments on dmJobID done so pa.finish can close dmJobID cleanly from channel turn.
	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE pa_assignments SET status = 'done' WHERE bot_id = ? AND job_id = ?`, bot.ID, dmJobID); err != nil {
		t.Fatal(err)
	}
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-finish", "pa.finish", map[string]any{
		"job_id": dmJobID, "summary": "Completed from channel turn", "outcome": "succeeded",
	}, "idem-ch-finish"))

	// 3. Own memory and search from a channel turn.
	memRead := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-mem-read", "pa.memory.read", map[string]any{
		"path": "notes/parity.md", "line": 1,
	}, ""))
	if !strings.Contains(mustJSON(t, memRead), "SECRET_MEMORY_PARITY_LINE") {
		t.Fatalf("channel pa.memory.read missing content: %s", mustJSON(t, memRead))
	}
	memList := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-mem-list", "pa.memory.list", map[string]any{}, ""))
	if !strings.Contains(mustJSON(t, memList), "notes/parity.md") {
		t.Fatalf("channel pa.memory.list missing file: %s", mustJSON(t, memList))
	}
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-mem-write", "pa.memory.write", map[string]any{
		"path": "notes/parity.md", "content": "CHANNEL_APPENDED_LINE\n", "mode": "append",
	}, "idem-ch-mem-write"))
	searchMem := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-search-mem", "pa.search", map[string]any{
		"query": "SECRET_MEMORY_PARITY_LINE", "scope": "memory",
	}, ""))
	if !strings.Contains(mustJSON(t, searchMem), "notes/parity.md") {
		t.Fatalf("channel pa.search(memory) missing hit: %s", mustJSON(t, searchMem))
	}
	searchAll := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-search-all", "pa.search", map[string]any{
		"query": "DM_GOAL_PARITY",
	}, ""))
	if !strings.Contains(mustJSON(t, searchAll), "DM_GOAL_PARITY") {
		t.Fatalf("channel pa.search(default) missing DM event hit: %s", mustJSON(t, searchAll))
	}

	// 4. Bot settings, bot list, connectors, and schedules from a channel turn.
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-bot-update", "pa.bot.update", map[string]any{
		"name": "Parity Bot Updated",
	}, "idem-ch-bot-update"))
	botsList := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-bots-list", "pa.bots.list", map[string]any{}, ""))
	if !strings.Contains(mustJSON(t, botsList), bot.ID) {
		t.Fatalf("channel pa.bots.list missing bot: %s", mustJSON(t, botsList))
	}
	connList := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-conn-list", "pa.connectors.list", map[string]any{}, ""))
	if !strings.Contains(mustJSON(t, connList), "dm-hook") {
		t.Fatalf("channel pa.connectors.list missing DM connector: %s", mustJSON(t, connList))
	}
	chConn := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-conn-create", "pa.connectors.create", map[string]any{
		"name": "chan-hook", "description": "Channel webhook",
	}, "idem-ch-conn-create"))
	chBindingID := chConn["binding"].(map[string]any)["id"].(string)
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-conn-rotate", "pa.connectors.rotate", map[string]any{
		"binding_id": chBindingID,
	}, "idem-ch-conn-rotate"))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-conn-revoke", "pa.connectors.revoke", map[string]any{
		"binding_id": chBindingID,
	}, "idem-ch-conn-revoke"))

	schedList := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sched-list", "schedule.list", map[string]any{}, ""))
	if !strings.Contains(mustJSON(t, schedList), dmSchedID) {
		t.Fatalf("channel schedule.list missing DM schedule: %s", mustJSON(t, schedList))
	}
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sched-get", "schedule.get", map[string]any{"schedule_id": dmSchedID}, ""))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sched-pause", "schedule.pause", map[string]any{"schedule_id": dmSchedID}, "idem-ch-sched-pause"))
	requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sched-resume", "schedule.resume", map[string]any{"schedule_id": dmSchedID}, "idem-ch-sched-resume"))
	chSched := requireExpansionOK(t, disp.Dispatch(ctx, chanActor, "ch-sched-create", "schedule.create", map[string]any{
		"name":                    "Channel Cron",
		"prompt":                  "Run channel check",
		"trigger":                 map[string]any{"kind": "cron", "expression": "*/15 * * * *"},
		"timezone":                "America/Los_Angeles",
		"confirmation_timeout_ms": 60000,
	}, "idem-ch-sched-create"))
	if chSched["schedule"].(map[string]any)["status"] != schedule.StatusActive {
		t.Fatalf("channel schedule.create did not create active schedule directly: %+v", chSched)
	}
}

// TestWSF3_DirectScheduleCreateValidationAuditAndLegacyConfirmations verifies:
// - immediate creation for PA bots and normal sessions without confirmation modal
// - confirmation_timeout_ms accepted & ignored (deprecated compatibility)
// - full trigger/cron/timezone/required-field validation preserved
// - secret-free structured audit logs written (no prompt body or bearer tokens)
// - server initialize instructions & schema match direct creation (no wait-for-confirmation)
// - pre-existing pending confirmations expire cleanly on Tick without blocking new schedules
func TestWSF3_DirectScheduleCreateValidationAuditAndLegacyConfirmations(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	var auditMu sync.Mutex
	var auditEvents []mcp.ToolAccessAuditEvent
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))

	var clkMu sync.Mutex
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	clk := func() time.Time { clkMu.Lock(); defer clkMu.Unlock(); return now }

	schedEng, err := schedule.NewEngine(schedule.EngineOptions{
		DB:    st.db,
		Bus:   st.evBus,
		Clock: clk,
	})
	if err != nil {
		t.Fatalf("new schedule engine: %v", err)
	}
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:       st.db,
		Bus:      st.evBus,
		PA:       st.paEng,
		Schedule: schedEng,
		Clock:    clk,
		Logger:   logger,
		ToolAuditHook: func(ev mcp.ToolAccessAuditEvent) {
			auditMu.Lock()
			auditEvents = append(auditEvents, ev)
			auditMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}
	defer disp.Close()
	mcpSrv, err := mcp.NewServer(mcp.ServerOptions{Dispatcher: disp})
	if err != nil {
		t.Fatalf("new mcp server: %v", err)
	}
	mux := http.NewServeMux()
	mcpSrv.RegisterRoutes(mux)

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-sched-direct", Name: "Schedule Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatal(err)
	}
	normalSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-sched-normal", WorkspaceID: strPtr("ws-main"), AgentID: strPtr("agent-claude"),
		Executor: "claude", Name: strPtr("Normal Coding Session"), Status: "idle", SessionType: "coding",
	})
	if err != nil {
		t.Fatal(err)
	}

	botCred, err := disp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot,
	})
	if err != nil {
		t.Fatal(err)
	}
	botActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+botCred.Token)
	if err != nil {
		t.Fatal(err)
	}
	normCred, err := disp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: normalSess.ID, Role: mcp.RoleStandard,
	})
	if err != nil {
		t.Fatal(err)
	}
	normActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+normCred.Token)
	if err != nil {
		t.Fatal(err)
	}

	// Verify MCP initialize instructions do NOT instruct agents to wait for owner confirmation.
	initRec := postMCP(t, mux, botCred.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0", "id": "init-sched", "method": "initialize",
	})
	if initRec.Code != http.StatusOK {
		t.Fatalf("initialize status=%d body=%s", initRec.Code, initRec.Body.String())
	}
	if strings.Contains(strings.ToLower(initRec.Body.String()), "wait for owner confirmation") {
		t.Fatalf("initialize instructions still mention waiting for owner confirmation: %s", initRec.Body.String())
	}

	// Verify canonical schedule.create signature stays intact (PR #97 PACallHints parity).
	def, ok := mcp.LookupTool("schedule.create")
	if !ok {
		t.Fatal("missing canonical schedule.create definition")
	}
	wantSig := "schedule.create (write) {name*, prompt*, trigger*:{kind*=once|cron|interval, at, expression, every_ms:integer, anchor_at}, timezone*, misfire_policy=skip|run_once, confirmation_timeout_ms:integer}"
	if def.Signature != wantSig {
		t.Fatalf("schedule.create signature drifted:\nwant: %s\ngot:  %s", wantSig, def.Signature)
	}

	// Direct creation for PA bot (with deprecated confirmation_timeout_ms ignored).
	secretPrompt := "TOP_SECRET_SCHEDULE_PROMPT_DO_NOT_LOG_9911"
	botRes := disp.Dispatch(ctx, botActor, "sc-bot-1", "schedule.create", map[string]any{
		"name":                    "Bot Morning Brief",
		"prompt":                  secretPrompt,
		"trigger":                 map[string]any{"kind": "cron", "expression": "0 9 * * *"},
		"timezone":                "America/New_York",
		"misfire_policy":          "run_once",
		"confirmation_timeout_ms": 60000,
	}, "idem-sc-bot-1")
	botData := requireExpansionOK(t, botRes)
	botSched := botData["schedule"].(map[string]any)
	if botSched["created_by"] != bot.ID || botSched["status_reason"] != nil {
		t.Fatalf("unexpected bot creator or reason: %v, %v", botSched["created_by"], botSched["status_reason"])
	}
	if botSched["status"] != schedule.StatusActive || botSched["control_session_id"] != bot.SessionID ||
		botSched["target_kind"] != "bot" || botSched["target_id"] != bot.ID {
		t.Fatalf("unexpected bot schedule ownership/status: %+v", botSched)
	}

	// Direct creation for normal session (confirmation_timeout_ms omitted).
	normRes := disp.Dispatch(ctx, normActor, "sc-norm-1", "schedule.create", map[string]any{
		"name":     "Normal Session Check",
		"prompt":   "Check repo status",
		"trigger":  map[string]any{"kind": "interval", "every_ms": 600000, "anchor_at": now.Format(time.RFC3339)},
		"timezone": "UTC",
	}, "idem-sc-norm-1")
	normData := requireExpansionOK(t, normRes)
	normSched := normData["schedule"].(map[string]any)
	if normSched["created_by"] != normalSess.ID {
		t.Fatalf("unexpected session creator: %v", normSched["created_by"])
	}
	list := requireExpansionOK(t, disp.Dispatch(ctx, normActor, "sc-list", "schedule.list", map[string]any{}, ""))
	items := list["schedules"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["created_by"] != normalSess.ID {
		t.Fatal("schedule.list lost session attribution")
	}
	if normSched["status"] != schedule.StatusActive || normSched["control_session_id"] != normalSess.ID ||
		normSched["target_kind"] != "session" || normSched["target_id"] != normalSess.ID {
		t.Fatalf("unexpected normal session schedule ownership/status: %+v", normSched)
	}

	// Zero pending confirmation cards created by direct schedule.create.
	if confs, err := schedEng.ListConfirmations(ctx, schedule.ConfirmationPending); err != nil || len(confs) != 0 {
		t.Fatalf("expected 0 pending confirmations, got %d err=%v", len(confs), err)
	}

	// Validation errors kept: bad cron, bad timezone, missing fields, too-frequent interval.
	badCases := []struct {
		name   string
		params map[string]any
		idem   string
	}{
		{
			name: "bad_cron",
			params: map[string]any{
				"name": "Bad Cron", "prompt": "Run",
				"trigger":  map[string]any{"kind": "cron", "expression": "99 99 * * *"},
				"timezone": "UTC",
			},
			idem: "idem-bad-cron",
		},
		{
			name: "bad_timezone",
			params: map[string]any{
				"name": "Bad TZ", "prompt": "Run",
				"trigger":  map[string]any{"kind": "cron", "expression": "0 * * * *"},
				"timezone": "Mars/Olympus_Mons",
			},
			idem: "idem-bad-tz",
		},
		{
			name: "missing_name",
			params: map[string]any{
				"prompt":   "Run",
				"trigger":  map[string]any{"kind": "cron", "expression": "0 * * * *"},
				"timezone": "UTC",
			},
			idem: "idem-missing-name",
		},
		{
			name: "missing_timezone",
			params: map[string]any{
				"name":    "No TZ",
				"prompt":  "Run",
				"trigger": map[string]any{"kind": "cron", "expression": "0 * * * *"},
			},
			idem: "idem-missing-tz",
		},
		{
			name: "interval_too_frequent",
			params: map[string]any{
				"name": "Too Fast", "prompt": "Run",
				"trigger":  map[string]any{"kind": "interval", "every_ms": 60000, "anchor_at": now.Format(time.RFC3339)},
				"timezone": "UTC",
			},
			idem: "idem-too-fast",
		},
	}
	for _, bc := range badCases {
		res := disp.Dispatch(ctx, botActor, "bad-"+bc.name, "schedule.create", bc.params, bc.idem)
		if res.OK || res.Error == nil || res.Error.Code != mcp.ErrCodeInvalidArgument {
			t.Fatalf("validation case %s expected INVALID_ARGUMENT, got %+v", bc.name, res)
		}
	}

	// Secret-free audit verification: audit hook recorded allowed + denied/error events,
	// and JSON log contains mcp.schedule_created & mcp.tool_access with ZERO prompt text or bearer tokens!
	auditMu.Lock()
	gotAuditCount := len(auditEvents)
	var allowedCount int
	for _, ev := range auditEvents {
		if ev.Tool == "schedule.create" && ev.Outcome == "allowed" {
			allowedCount++
		}
	}
	auditMu.Unlock()
	if allowedCount < 2 || gotAuditCount < 7 {
		t.Fatalf("expected audit events for allowed and rejected schedule.create calls, got allowed=%d total=%d", allowedCount, gotAuditCount)
	}
	logStr := logBuf.String()
	if !strings.Contains(logStr, "mcp.schedule_created") || !strings.Contains(logStr, "mcp.tool_access") {
		t.Fatalf("expected structured audit log entries, got: %s", logStr)
	}
	if strings.Contains(logStr, secretPrompt) || strings.Contains(logStr, botCred.Token) || strings.Contains(logStr, normCred.Token) {
		t.Fatalf("audit logs leaked secret prompt or bearer token! logs=%s", logStr)
	}

	// Existing pending confirmations (e.g. from pre-upgrade DB rows) expire safely on Tick.
	legacyConf, err := schedEng.Propose(ctx, schedule.ProposeScheduleRequest{
		ControlSessionID:      normalSess.ID,
		Target:                &schedule.ScheduleTarget{Kind: "session", SessionID: normalSess.ID},
		Name:                  "Pre-Upgrade Pending Card",
		Prompt:                "Legacy pending prompt",
		Trigger:               schedule.ScheduleTrigger{Kind: schedule.TriggerKindCron, Expression: "0 * * * *"},
		Timezone:              "UTC",
		ConfirmationTimeoutMs: 10000,
	})
	if err != nil {
		t.Fatalf("seed legacy pending confirmation: %v", err)
	}
	clkMu.Lock()
	now = now.Add(20 * time.Second)
	clkMu.Unlock()
	summary, err := schedEng.Tick(ctx)
	if err != nil {
		t.Fatalf("Tick: %v", err)
	}
	if summary.ExpiredConfirmations != 1 {
		t.Fatalf("expected 1 expired legacy confirmation on Tick, got %+v", summary)
	}
	gotLegacy, err := schedEng.GetConfirmation(ctx, legacyConf.ID)
	if err != nil || gotLegacy.Status != schedule.ConfirmationExpired {
		t.Fatalf("expected legacy confirmation expired, got %+v err=%v", gotLegacy, err)
	}
}

// TestWSF3_PABotSessionUpdateOwnAndWorkersAndCrossBotDenial verifies that a PA bot
// can update its own session and its delegated Workers (name, model, effort, config)
// in both DM and channel turns, while updates to another bot's sessions/Workers or
// unrelated owner sessions are denied with a clear error.
func TestWSF3_PABotSessionUpdateOwnAndWorkersAndCrossBotDenial(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	botA, dmA, chanA := setupScopeRelaxBot(t, st, "bot-upd-a", "Update Bot A")
	botB, dmB, _ := setupScopeRelaxBot(t, st, "bot-upd-b", "Update Bot B")

	// Start live turns so delegation works cleanly.
	startLiveBotTurn(t, st, botA, "dm", "", "", "", "DM turn A")
	startLiveBotTurn(t, st, botB, "dm", "", "", "", "DM turn B")

	// Delegate a Worker for Bot A and a Worker for Bot B.
	delA := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, dmA, "del-a", "pa.delegate", map[string]any{
		"difficulty": "standard", "title": "Bot A Worker", "spec": "Work A", "reason": "Test",
	}, "idem-del-a"))
	workerASessID := delA["session_id"].(string)

	delB := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, dmB, "del-b", "pa.delegate", map[string]any{
		"difficulty": "standard", "title": "Bot B Worker", "spec": "Work B", "reason": "Test",
	}, "idem-del-b"))
	workerBSessID := delB["session_id"].(string)

	// Unrelated owner coding session.
	ownerSess, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "sess-owner-unrelated", WorkspaceID: strPtr("ws-main"), AgentID: strPtr("agent-claude"),
		Executor: "claude", Name: strPtr("Owner Coding"), Status: "idle", SessionType: "coding",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Switch Bot A into a channel turn and verify both DM and channel actors can update own session + own Worker.
	startLiveBotTurn(t, st, botA, "channel", "conv-upd-1", "1", "root-upd-1", "Channel turn A")
	chanA, err = st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+mustIssueToken(t, st.dispatcher, botA, pa.SearchScopeChannel))
	if err != nil {
		t.Fatal(err)
	}

	// 1. Update Bot A's OWN primary session (name + model + thinking_effort + approval_mode + service_tier + session/turn config).
	updSelf := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, chanA, "upd-self-1", "session.update", map[string]any{
		"session_id": botA.SessionID,
		"name":       "Bot A Primary Renamed",
		"config": map[string]any{
			"model":           "claude-sonnet-4-6",
			"thinking_effort": "high",
			"approval_mode":   "auto",
			"service_tier":    "fast",
			"session":         map[string]any{"custom_flag": "enabled"},
			"turn":            map[string]any{"effort": "high"},
		},
	}, "idem-upd-self-1"))
	selfWire := updSelf["session"].(map[string]any)
	if selfWire["name"] != "Bot A Primary Renamed" || selfWire["model"] != "claude-sonnet-4-6" ||
		selfWire["thinking_effort"] != "high" || selfWire["approval_mode"] != "auto" || selfWire["service_tier"] != "fast" {
		t.Fatalf("own session update did not persist fields: %+v", selfWire)
	}
	execCfg, _ := selfWire["executor_config"].(map[string]any)
	execVals, _ := execCfg["values"].(map[string]any)
	if execVals["custom_flag"] != "enabled" || execVals["effort"] != "high" {
		t.Fatalf("own session update did not persist session/turn config JSON: %+v", execCfg)
	}
	rc := updSelf["resolved_config"].(map[string]any)
	if rc["model"] != "claude-sonnet-4-6" || rc["thinking_effort"] != "high" {
		t.Fatalf("unexpected resolved_config: %+v", rc)
	}

	// 2. Update Bot A's OWN delegated Worker session (model, effort, name, config) from channel turn!
	updWorker := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, chanA, "upd-worker-1", "session.update", map[string]any{
		"session_id": workerASessID,
		"name":       "Bot A Worker Tuned",
		"config": map[string]any{
			"model":           "claude-opus-4-6",
			"thinking_effort": "max",
		},
	}, "idem-upd-worker-1"))
	workerWire := updWorker["session"].(map[string]any)
	if workerWire["name"] != "Bot A Worker Tuned" || workerWire["model"] != "claude-opus-4-6" || workerWire["thinking_effort"] != "max" {
		t.Fatalf("own worker update did not persist fields: %+v", workerWire)
	}

	// 3. Denied: Bot B's primary session, Bot B's Worker session, and unrelated owner session.
	for _, tc := range []struct {
		label     string
		sessionID string
	}{
		{"other_bot_primary", botB.SessionID},
		{"other_bot_worker", workerBSessID},
		{"unrelated_owner_session", ownerSess.ID},
	} {
		res := st.dispatcher.Dispatch(ctx, chanA, "deny-"+tc.label, "session.update", map[string]any{
			"session_id": tc.sessionID,
			"name":       "Hijacked",
			"config":     map[string]any{"model": "claude-opus-4-6"},
		}, "idem-deny-"+tc.label)
		requireExpansionDenied(t, res)
		if !strings.Contains(res.Error.Message, "own sessions and delegated Worker sessions") {
			t.Fatalf("%s expected clear error message, got: %q", tc.label, res.Error.Message)
		}
	}
}

// TestWSF3_KeptGuardrails verifies every security guardrail that must NOT be relaxed:
// - Workers cannot call interaction.respond/list, schedule.*, or session.update
// - PA bots cannot call raw session.create bypassing pa.delegate (in DM or channel turns)
// - Cross-bot isolation across sessions, Workers, schedules, connectors, memory, jobs, and bot settings
// - External controllers stay InternalOnly (rejected for pa.*, im.*, browser.*, cua_*, schedule.*)
func TestWSF3_KeptGuardrails(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	connSvc, err := connector.NewService(connector.ServiceOptions{
		DB:      st.db,
		DataDir: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:        st.db,
		Bus:       st.evBus,
		PA:        st.paEng,
		Schedule:  st.schedEng,
		Connector: connSvc,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer disp.Close()
	st.dispatcher = disp

	botA, dmA, _ := setupScopeRelaxBot(t, st, "bot-guard-a", "Guard Bot A")
	botB, dmB, _ := setupScopeRelaxBot(t, st, "bot-guard-b", "Guard Bot B")
	startLiveBotTurn(t, st, botA, "dm", "", "", "", "DM turn A")
	startLiveBotTurn(t, st, botB, "dm", "", "", "", "DM turn B")

	// Seed resources owned by Bot B.
	jobB := requireExpansionOK(t, disp.Dispatch(ctx, dmB, "g-job-b", "pa.work", map[string]any{
		"title": "Bot B Secret Job", "goal": "BOT_B_SECRET_GOAL",
	}, "idem-g-job-b"))
	jobBID := jobB["job_id"].(string)

	delB := requireExpansionOK(t, disp.Dispatch(ctx, dmB, "g-del-b", "pa.delegate", map[string]any{
		"difficulty": "standard", "title": "Bot B Worker", "spec": "Bot B secret work", "reason": "Guard", "job_id": jobBID,
	}, "idem-g-del-b"))
	workerBSessID := delB["session_id"].(string)

	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-guard-b', ?, 'command', 'bot B approval', 'pending')
	`, workerBSessID); err != nil {
		t.Fatal(err)
	}

	requireExpansionOK(t, disp.Dispatch(ctx, dmB, "g-mem-b", "pa.memory.write", map[string]any{
		"path": "MEMORY.md", "content": "BOT_B_PRIVATE_MEMORY_SECRET\n",
	}, "idem-g-mem-b"))
	connB := requireExpansionOK(t, disp.Dispatch(ctx, dmB, "g-conn-b", "pa.connectors.create", map[string]any{
		"name": "bot-b-hook", "description": "Bot B connector",
	}, "idem-g-conn-b"))
	bindingBID := connB["binding"].(map[string]any)["id"].(string)
	schedB := requireExpansionOK(t, disp.Dispatch(ctx, dmB, "g-sched-b", "schedule.create", map[string]any{
		"name": "Bot B Schedule", "prompt": "Bot B prompt",
		"trigger": map[string]any{"kind": "cron", "expression": "0 * * * *"}, "timezone": "UTC",
	}, "idem-g-sched-b"))
	schedBID := schedB["schedule"].(map[string]any)["id"].(string)

	// Switch Bot A into a channel turn for testing guardrails from channel scope too.
	startLiveBotTurn(t, st, botA, "channel", "conv-guard-ch", "1", "root-guard", "Channel turn A")
	chanA, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+mustIssueToken(t, disp, botA, pa.SearchScopeChannel))
	if err != nil {
		t.Fatal(err)
	}

	// Guardrail 1: Workers CANNOT answer owner approval prompts or call schedule.* / session.update.
	delA := requireExpansionOK(t, disp.Dispatch(ctx, chanA, "g-del-a", "pa.delegate", map[string]any{
		"difficulty": "standard", "title": "Bot A Worker", "spec": "Work A", "reason": "Guard",
	}, "idem-g-del-a"))
	workerASessID := delA["session_id"].(string)
	workerCred, err := disp.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: workerASessID, Role: mcp.RolePAWorker,
	})
	if err != nil {
		t.Fatal(err)
	}
	workerActor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+workerCred.Token)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method string
		params map[string]any
		idem   string
	}{
		{"interaction.list", map[string]any{}, ""},
		{"interaction.respond", map[string]any{"session_id": workerASessID, "interaction_id": "int-guard-b", "decision": "allow_once"}, "idem-w-int"},
		{"schedule.create", map[string]any{"name": "Worker Sched", "prompt": "Nope", "trigger": map[string]any{"kind": "cron", "expression": "0 * * * *"}, "timezone": "UTC"}, "idem-w-sc"},
		{"schedule.list", map[string]any{}, ""},
		{"session.update", map[string]any{"session_id": workerASessID, "name": "Self Mutate"}, "idem-w-upd"},
		{"session.create", map[string]any{"workspace_id": "ws-main", "agent_id": "agent-claude"}, "idem-w-create"},
	} {
		requireExpansionDenied(t, disp.Dispatch(ctx, workerActor, "w-deny-"+tc.method, tc.method, tc.params, tc.idem))
	}

	// Guardrail 2: No raw session.create bypassing pa.delegate (in BOTH DM and channel turns).
	for _, a := range []mcp.Actor{dmA, chanA} {
		res := disp.Dispatch(ctx, a, "bot-no-create", "session.create", map[string]any{
			"workspace_id": "ws-main", "agent_id": "agent-claude", "name": "Bypass",
		}, "idem-bot-no-create-"+string(a.SearchScope))
		requireExpansionDenied(t, res)
	}

	// Guardrail 3: Cross-bot isolation (Bot A in channel turn cannot touch Bot B's sessions, Workers, schedules, connectors, memory, jobs, or settings).
	crossBotDenials := []struct {
		method string
		params map[string]any
		idem   string
	}{
		{"session.get", map[string]any{"session_id": botB.SessionID}, ""},
		{"session.get", map[string]any{"session_id": workerBSessID}, ""},
		{"session.read", map[string]any{"session_id": botB.SessionID}, ""},
		{"session.read", map[string]any{"session_id": workerBSessID}, ""},
		{"session.send", map[string]any{"session_id": workerBSessID, "text": "hijack"}, "idem-cb-send"},
		{"session.stop", map[string]any{"session_id": workerBSessID}, "idem-cb-stop"},
		{"session.update", map[string]any{"session_id": botB.SessionID, "name": "hijack"}, "idem-cb-upd-bot"},
		{"session.update", map[string]any{"session_id": workerBSessID, "name": "hijack"}, "idem-cb-upd-w"},
		{"interaction.respond", map[string]any{"session_id": workerBSessID, "interaction_id": "int-guard-b", "decision": "allow_once"}, "idem-cb-int"},
		{"schedule.get", map[string]any{"schedule_id": schedBID}, ""},
		{"schedule.update", map[string]any{"schedule_id": schedBID, "name": "hijack", "expected_revision": 1}, "idem-cb-sched-upd"},
		{"schedule.pause", map[string]any{"schedule_id": schedBID}, "idem-cb-sched-pause"},
		{"schedule.archive", map[string]any{"schedule_id": schedBID}, "idem-cb-sched-arch"},
		{"schedule.run_now", map[string]any{"schedule_id": schedBID}, "idem-cb-sched-run"},
		{"pa.job.cancel", map[string]any{"job_id": jobBID}, "idem-cb-job-cancel"},
		{"pa.bot.update", map[string]any{"bot_id": botB.ID, "name": "hijack"}, "idem-cb-bot-upd"},
	}
	for _, tc := range crossBotDenials {
		requireExpansionDenied(t, disp.Dispatch(ctx, chanA, "cb-"+tc.method, tc.method, tc.params, tc.idem))
	}

	// Bot A cannot rotate or revoke Bot B's connector, nor see it in pa.connectors.list.
	if r := disp.Dispatch(ctx, chanA, "cb-conn-rot", "pa.connectors.rotate", map[string]any{"binding_id": bindingBID}, "idem-cb-conn-rot"); r.OK {
		t.Fatalf("Bot A rotated Bot B connector: %+v", r)
	}
	if r := disp.Dispatch(ctx, chanA, "cb-conn-rev", "pa.connectors.revoke", map[string]any{"binding_id": bindingBID}, "idem-cb-conn-rev"); r.OK {
		t.Fatalf("Bot A revoked Bot B connector: %+v", r)
	}
	listConnA := requireExpansionOK(t, disp.Dispatch(ctx, chanA, "cb-conn-list", "pa.connectors.list", map[string]any{}, ""))
	if strings.Contains(mustJSON(t, listConnA), bindingBID) || strings.Contains(mustJSON(t, listConnA), "bot-b-hook") {
		t.Fatalf("Bot A pa.connectors.list leaked Bot B connector: %s", mustJSON(t, listConnA))
	}

	// Bot A cannot see Bot B's sessions, schedules, or private memory in list/search/read.
	listSessA := requireExpansionOK(t, disp.Dispatch(ctx, chanA, "cb-sess-list", "session.list", map[string]any{}, ""))
	if strings.Contains(mustJSON(t, listSessA), botB.SessionID) || strings.Contains(mustJSON(t, listSessA), workerBSessID) {
		t.Fatalf("Bot A session.list leaked Bot B session: %s", mustJSON(t, listSessA))
	}
	listSchedA := requireExpansionOK(t, disp.Dispatch(ctx, chanA, "cb-sched-list", "schedule.list", map[string]any{}, ""))
	if strings.Contains(mustJSON(t, listSchedA), schedBID) {
		t.Fatalf("Bot A schedule.list leaked Bot B schedule: %s", mustJSON(t, listSchedA))
	}
	searchA := requireExpansionOK(t, disp.Dispatch(ctx, chanA, "cb-search-mem", "pa.search", map[string]any{
		"query": "BOT_B_PRIVATE_MEMORY_SECRET", "scope": "memory",
	}, ""))
	if strings.Contains(mustJSON(t, searchA), "BOT_B_PRIVATE_MEMORY_SECRET") {
		t.Fatalf("Bot A pa.search(memory) leaked Bot B private memory: %s", mustJSON(t, searchA))
	}
	traversalA := disp.Dispatch(ctx, chanA, "cb-mem-trav", "pa.memory.read", map[string]any{
		"path": "../../" + botB.ID + "/memory/MEMORY.md", "line": 1,
	}, "")
	if traversalA.OK {
		t.Fatalf("Bot A path traversal into Bot B memory succeeded: %+v", traversalA)
	}

	// Guardrail 4: External controllers stay InternalOnly (rejected for pa.*, im.*, browser.*, cua_*, schedule.*).
	for _, forbiddenMethod := range []string{"pa.status", "im.messages.send", "browser.tabs", "cua_get_screen_size", "schedule.create"} {
		if _, err := disp.Credentials().IssueExternalCredential(ctx, "ext-client", mcp.RoleAdmin, []string{forbiddenMethod}, time.Hour); err == nil {
			t.Fatalf("IssueExternalCredential should reject internal-only method %q", forbiddenMethod)
		}
	}
	extActor := mcp.Actor{
		CallerID: "external:guard-ext", Kind: mcp.ActorExternalController, ActorID: "guard-ext",
		Role: mcp.RoleAdmin, Grants: []string{"pa.status", "im.messages.send", "browser.tabs", "schedule.create"},
	}
	for _, tc := range []struct {
		method string
		params map[string]any
		idem   string
	}{
		{"pa.status", map[string]any{}, ""},
		{"im.messages.send", map[string]any{"text": "hi"}, "idem-ext-im"},
		{"browser.tabs", map[string]any{}, ""},
		{"schedule.create", map[string]any{"name": "Ext", "prompt": "No", "trigger": map[string]any{"kind": "cron", "expression": "0 * * * *"}, "timezone": "UTC"}, "idem-ext-sc"},
	} {
		requireExpansionDenied(t, disp.Dispatch(ctx, extActor, "ext-deny-"+tc.method, tc.method, tc.params, tc.idem))
	}
}

func mustIssueToken(t *testing.T, disp *mcp.Dispatcher, bot pa.Bot, scope pa.SearchScope) string {
	t.Helper()
	cred, err := disp.Credentials().IssueInternalSessionCredential(context.Background(), mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       scope,
	})
	if err != nil {
		t.Fatalf("issue token (%s): %v", scope, err)
	}
	return cred.Token
}
