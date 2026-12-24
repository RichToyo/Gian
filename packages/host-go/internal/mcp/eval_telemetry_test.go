package mcp_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

type telemetryIMRuntime struct {
	mu      sync.Mutex
	counter int
}

func (r *telemetryIMRuntime) CallIM(_ context.Context, _, _ string, method string, params map[string]any) (any, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if method == "im.messages.send" {
		r.counter++
		convID, _ := params["conversation_id"].(string)
		if convID == "" {
			convID = "conv-dm-1"
		}
		return map[string]any{
			"message": map[string]any{
				"id":              fmt.Sprintf("msg-bot-out-%d", r.counter),
				"conversation_id": convID,
			},
			"delivery": "sent",
		}, nil
	}
	return map[string]any{"ok": true}, nil
}

func TestEvalTelemetryMCPTraceEventsAndSecretFreeGuarantee(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	st.dispatcher.SetIMRuntime(&telemetryIMRuntime{})

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-eval-trace",
		Name:        "Eval Trace Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatalf("set channel epoch ready: %v", err)
	}
	if _, err := st.paEng.WriteBotMemory(ctx, bot.ID, "MEMORY.md", "# Memory\nalpha keyword match\nbeta keyword match\n"); err != nil {
		t.Fatalf("write bot memory: %v", err)
	}

	cred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		BotID:             bot.ID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatalf("issue bot cred: %v", err)
	}
	botActor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
	if err != nil {
		t.Fatalf("auth bot cred: %v", err)
	}

	// Start an active DM turn with trigger metadata and memory injection.
	deliv, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		IMWake:       true,
		Text:         "Please check memory and reply",
		TurnSource:   "dm",
		TriggerKind:  "dm",
		TriggerMsgID: "msg-owner-in-42",
	})
	if err != nil {
		t.Fatalf("send bot message: %v", err)
	}
	if deliv.TurnID == "" {
		t.Fatalf("expected non-empty turn_id on delivery: %+v", deliv)
	}

	const (
		secretCanaryToken = "sk-live-SUPER-SECRET-TOKEN-999"
		secretCanaryBody  = "PRIVATE_MESSAGE_BODY_CANARY_XYZ"
		secretCanaryQuery = "SECRET_COOKIE_CANARY_ABC"
	)

	// 1. Successful read calls: pa.memory.read (x2) and pa.search (returning memory hits).
	for i := 0; i < 2; i++ {
		readRes := st.dispatcher.Dispatch(ctx, botActor, fmt.Sprintf("req-mem-%d", i), "pa.memory.read", map[string]any{
			"path": "MEMORY.md",
			"line": 1,
		}, "")
		if !readRes.OK {
			t.Fatalf("pa.memory.read #%d failed: %+v", i, readRes)
		}
	}
	searchRes := st.dispatcher.Dispatch(ctx, botActor, "req-search-1", "pa.search", map[string]any{
		"query": "keyword",
		"scope": "memory",
		"limit": 10,
	}, "")
	if !searchRes.OK {
		t.Fatalf("pa.search failed: %+v", searchRes)
	}

	// 2. Two successful write calls (im.messages.send) with secret canary body:
	// first_reply_at must lock to the first call, both messages must link to deliv.TurnID.
	send1 := st.dispatcher.Dispatch(ctx, botActor, "req-send-1", "im.messages.send", map[string]any{
		"text":            secretCanaryBody,
		"conversation_id": "conv-dm-1",
	}, "idem-eval-send-1")
	if !send1.OK {
		t.Fatalf("im.messages.send #1 failed: %+v", send1)
	}
	var firstReplyAfter1 sql.NullString
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT first_reply_at FROM turns WHERE id = ?`, deliv.TurnID).Scan(&firstReplyAfter1); err != nil {
		t.Fatalf("query first_reply_at after #1: %v", err)
	}
	if !firstReplyAfter1.Valid || firstReplyAfter1.String == "" {
		t.Fatalf("expected first_reply_at populated after first im.messages.send")
	}

	time.Sleep(15 * time.Millisecond)
	send2 := st.dispatcher.Dispatch(ctx, botActor, "req-send-2", "im.messages.send", map[string]any{
		"text":            "Second reply with " + secretCanaryToken,
		"conversation_id": "conv-dm-1",
	}, "idem-eval-send-2")
	if !send2.OK {
		t.Fatalf("im.messages.send #2 failed: %+v", send2)
	}

	// Verify turns enrichment fields: trigger_kind, trigger_msg_id, immutable first_reply_at, memory metrics.
	var (
		trigKind, trigMsgID, firstReplyAfter2 sql.NullString
		memInjected, memReads, memSearchHits  int
	)
	if err := st.db.Reader().QueryRowContext(ctx, `
		SELECT trigger_kind, trigger_msg_id, first_reply_at,
		       memory_injected_bytes, memory_reads, memory_search_hits
		FROM turns WHERE id = ?
	`, deliv.TurnID).Scan(&trigKind, &trigMsgID, &firstReplyAfter2, &memInjected, &memReads, &memSearchHits); err != nil {
		t.Fatalf("query enriched turn: %v", err)
	}
	if trigKind.String != "dm" || trigMsgID.String != "msg-owner-in-42" {
		t.Fatalf("unexpected trigger metadata: kind=%q msg_id=%q", trigKind.String, trigMsgID.String)
	}
	if firstReplyAfter2.String != firstReplyAfter1.String {
		t.Fatalf("first_reply_at changed on second reply: first=%q second=%q", firstReplyAfter1.String, firstReplyAfter2.String)
	}
	if memInjected <= 0 {
		t.Fatalf("expected memory_injected_bytes > 0 for DM turn, got %d", memInjected)
	}
	if memReads != 2 {
		t.Fatalf("expected memory_reads=2, got %d", memReads)
	}
	if memSearchHits != 2 {
		t.Fatalf("expected memory_search_hits=2, got %d", memSearchHits)
	}

	// Verify both outbound bot messages linked to deliv.TurnID.
	for _, msgID := range []string{"msg-bot-out-1", "msg-bot-out-2"} {
		link, ok, err := st.db.LookupMessageTurnLink(ctx, msgID)
		if err != nil || !ok {
			t.Fatalf("expected message_turn_links row for %s (ok=%v err=%v)", msgID, ok, err)
		}
		if link.TurnID != deliv.TurnID || link.BotID != bot.ID || link.SessionID != bot.SessionID {
			t.Fatalf("unexpected link for %s: %+v", msgID, link)
		}
	}

	// 3. Pre-validation failures MUST all be recorded in trace_events:
	// 3a. Missing idempotency_key on write method.
	missingIdem := st.dispatcher.Dispatch(ctx, botActor, "req-missing-idem", "im.messages.send", map[string]any{
		"text":            secretCanaryBody,
		"conversation_id": "conv-dm-1",
	}, "")
	if missingIdem.OK || missingIdem.Error == nil || missingIdem.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("expected INVALID_ARGUMENT for missing idempotency_key, got %+v", missingIdem)
	}

	// 3b. Unknown method.
	unknownRes := st.dispatcher.Dispatch(ctx, botActor, "req-unknown", "pa.does_not_exist", map[string]any{
		"z_secret": secretCanaryToken,
		"a_query":  secretCanaryQuery,
	}, "")
	if unknownRes.OK || unknownRes.Error == nil || unknownRes.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("expected INVALID_ARGUMENT for unknown method, got %+v", unknownRes)
	}

	// 3c. Schema INVALID_ARGUMENT failure on valid method.
	badArgs := st.dispatcher.Dispatch(ctx, botActor, "req-bad-args", "pa.search", map[string]any{
		"query":       secretCanaryQuery,
		"bogus_field": secretCanaryToken,
	}, "")
	if badArgs.OK || badArgs.Error == nil || badArgs.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("expected INVALID_ARGUMENT for unknown param, got %+v", badArgs)
	}

	// 3d. Scope / permission denial (external controller calling internal-only method).
	extActor := mcp.Actor{
		CallerID:    "ext:owner-cli",
		Kind:        mcp.ActorExternalController,
		ActorID:     "owner-cli",
		Role:        mcp.RoleAdmin,
		Grants:      mcp.DefaultExternalAdminGrants(),
		SearchScope: pa.SearchScopeChannel,
	}
	deniedRes := st.dispatcher.Dispatch(ctx, extActor, "req-denied", "pa.memory.read", map[string]any{
		"path": secretCanaryToken,
	}, "")
	if deniedRes.OK || deniedRes.Error == nil || deniedRes.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("expected PERMISSION_DENIED for external controller on internal tool, got %+v", deniedRes)
	}

	// 3e. DispatchGianCall malformed envelope pre-validation failure.
	badEnvelope := st.dispatcher.DispatchGianCall(ctx, botActor, "req-bad-env", map[string]any{
		"method":      "pa.search",
		"params":      "not-an-object-" + secretCanaryToken,
		"secret_flag": secretCanaryBody,
	})
	if badEnvelope.OK || badEnvelope.Error == nil || badEnvelope.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("expected INVALID_ARGUMENT for malformed gian_call, got %+v", badEnvelope)
	}

	// Query all trace_events rows and verify completeness, sorted param_keys, and ZERO secret leaks.
	rows, err := st.db.Reader().QueryContext(ctx, `
		SELECT session_id, COALESCE(turn_id, ''), COALESCE(bot_id, ''), method,
		       COALESCE(param_keys, ''), COALESCE(ok, -1), COALESCE(error_code, ''),
		       COALESCE(latency_ms, -1), data_json, created_at
		FROM trace_events
		ORDER BY rowid ASC
	`)
	if err != nil {
		t.Fatalf("query trace_events: %v", err)
	}
	defer rows.Close()

	type traceRow struct {
		sessionID, turnID, botID, method, paramKeys string
		okInt                                       int
		errCode                                     string
		latencyMS                                   int64
		dataJSON, createdAt                         string
	}
	var traces []traceRow
	canaries := []string{secretCanaryToken, secretCanaryBody, secretCanaryQuery}
	for rows.Next() {
		var tr traceRow
		if err := rows.Scan(&tr.sessionID, &tr.turnID, &tr.botID, &tr.method,
			&tr.paramKeys, &tr.okInt, &tr.errCode, &tr.latencyMS, &tr.dataJSON, &tr.createdAt); err != nil {
			t.Fatalf("scan trace_events: %v", err)
		}
		traces = append(traces, tr)
		joined := strings.Join([]string{tr.sessionID, tr.turnID, tr.botID, tr.method, tr.paramKeys, tr.errCode, tr.dataJSON}, "|")
		for _, canary := range canaries {
			if strings.Contains(joined, canary) {
				t.Fatalf("SECRET LEAK detected in trace_events row (%s): found %q", tr.method, canary)
			}
		}
		if tr.latencyMS < 0 || tr.createdAt == "" {
			t.Fatalf("expected valid latency_ms >= 0 and non-empty created_at, got %+v", tr)
		}
	}

	if len(traces) < 10 {
		t.Fatalf("expected at least 10 trace_events rows covering reads, writes, and pre-validation errors, got %d", len(traces))
	}

	// Spot-check sorted param_keys and error codes on key rows.
	foundUnknownSorted := false
	foundMissingIdem := false
	foundDenied := false
	foundReadOK := false
	for _, tr := range traces {
		if tr.method == "pa.does_not_exist" && tr.okInt == 0 && tr.errCode == mcp.ErrCodeInvalidArgument {
			var keys []string
			if err := json.Unmarshal([]byte(tr.paramKeys), &keys); err != nil {
				t.Fatalf("unmarshal param_keys: %v", err)
			}
			if len(keys) == 2 && keys[0] == "a_query" && keys[1] == "z_secret" && tr.turnID == deliv.TurnID && tr.botID == bot.ID {
				foundUnknownSorted = true
			}
		}
		if tr.method == "im.messages.send" && tr.okInt == 0 && tr.errCode == mcp.ErrCodeInvalidArgument && tr.paramKeys == `["conversation_id","text"]` {
			foundMissingIdem = true
		}
		if tr.method == "pa.memory.read" && tr.okInt == 0 && tr.errCode == mcp.ErrCodePermissionDenied && tr.sessionID == "" {
			foundDenied = true
		}
		if tr.method == "pa.memory.read" && tr.okInt == 1 && tr.errCode == "" && tr.botID == bot.ID && tr.turnID == deliv.TurnID {
			foundReadOK = true
		}
	}
	if !foundUnknownSorted {
		t.Fatalf("missing unknown method trace_events row with sorted param_keys: %+v", traces)
	}
	if !foundMissingIdem {
		t.Fatalf("missing idempotency_key failure trace_events row: %+v", traces)
	}
	if !foundDenied {
		t.Fatalf("missing permission_denied external controller trace_events row: %+v", traces)
	}
	if !foundReadOK {
		t.Fatalf("missing successful pa.memory.read trace_events row: %+v", traces)
	}
}

func TestEvalTelemetryMCPSteerStopFeedbackAndFailOpen(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)

	ownerActor := mcp.Actor{
		CallerID:    "ext:owner",
		Kind:        mcp.ActorExternalController,
		ActorID:     "owner",
		Role:        mcp.RoleAdmin,
		Grants:      mcp.DefaultExternalAdminGrants(),
		SearchScope: pa.SearchScopeChannel,
	}

	// 1. Coding session steered via MCP session.send(busy=steer) and stopped via MCP session.stop.
	createRes := st.dispatcher.Dispatch(ctx, ownerActor, "req-create-sess", "session.create", map[string]any{
		"workspace_id": "ws-main",
		"agent_id":     "agent-claude",
		"name":         "Eval Coding Session",
	}, "idem-create-sess-1")
	if !createRes.OK {
		t.Fatalf("session.create failed: %+v (err=%+v)", createRes, createRes.Error)
	}
	rawSess, _ := json.Marshal(createRes.Data)
	var createdWrap struct {
		Session struct {
			ID string `json:"id"`
		} `json:"session"`
	}
	if err := json.Unmarshal(rawSess, &createdWrap); err != nil || createdWrap.Session.ID == "" {
		t.Fatalf("decode created session: %v raw=%s", err, string(rawSess))
	}
	codingSessID := createdWrap.Session.ID

	startRes := st.dispatcher.Dispatch(ctx, ownerActor, "req-start-turn", "session.send", map[string]any{
		"session_id": codingSessID,
		"text":       "Start initial task",
		"busy":       "queue",
	}, "idem-start-1")
	if !startRes.OK {
		t.Fatalf("initial session.send failed: %+v", startRes)
	}
	codingTurnID := startRes.Data.(pa.DeliveryResult).TurnID

	steerRes := st.dispatcher.Dispatch(ctx, ownerActor, "req-steer", "session.send", map[string]any{
		"session_id": codingSessID,
		"text":       "PRIVATE_STEER_PROMPT_CANARY",
		"busy":       "steer",
	}, "idem-steer-1")
	if !steerRes.OK {
		t.Fatalf("session.send busy=steer failed: %+v", steerRes)
	}

	stopRes := st.dispatcher.Dispatch(ctx, ownerActor, "req-stop", "session.stop", map[string]any{
		"session_id": codingSessID,
	}, "idem-stop-1")
	if !stopRes.OK {
		t.Fatalf("session.stop failed: %+v", stopRes)
	}

	// 2. PA bot session steered via owner DM follow-up and stopped via MCP session.stop.
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-eval-fb",
		Name:        "Eval Feedback Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	deliv, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "Start long bot task",
		TurnSource: "dm",
	})
	if err != nil {
		t.Fatalf("start bot turn: %v", err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "PRIVATE_BOT_STEER_CANARY",
		TurnSource: "dm",
		Busy:       "steer",
		OwnerIM:    true,
	}); err != nil {
		t.Fatalf("steer bot turn: %v", err)
	}
	botStopRes := st.dispatcher.Dispatch(ctx, ownerActor, "req-bot-stop", "session.stop", map[string]any{
		"session_id": bot.SessionID,
	}, "idem-bot-stop-1")
	if !botStopRes.OK {
		t.Fatalf("bot session.stop failed: %+v", botStopRes)
	}

	rows, err := st.db.Reader().QueryContext(ctx, `
		SELECT kind, turn_id, session_id, bot_id, COALESCE(message_id, ''), COALESCE(emoji, ''), actor_kind
		FROM turn_feedback
		ORDER BY rowid ASC
	`)
	if err != nil {
		t.Fatalf("query turn_feedback: %v", err)
	}
	defer rows.Close()

	type fb struct {
		kind, turnID, sessionID, botID, msgID, emoji, actorKind string
	}
	var got []fb
	for rows.Next() {
		var r fb
		if err := rows.Scan(&r.kind, &r.turnID, &r.sessionID, &r.botID, &r.msgID, &r.emoji, &r.actorKind); err != nil {
			t.Fatalf("scan turn_feedback: %v", err)
		}
		got = append(got, r)
	}
	want := []fb{
		{"steer", codingTurnID, codingSessID, "", "", "", "owner"},
		{"stop", codingTurnID, codingSessID, "", "", "", "owner"},
		{"steer", deliv.TurnID, bot.SessionID, bot.ID, "", "", "owner"},
		{"stop", deliv.TurnID, bot.SessionID, bot.ID, "", "", "owner"},
	}
	if len(got) != len(want) {
		t.Fatalf("expected %d turn_feedback rows, got %d: %+v", len(want), len(got), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("feedback row %d mismatch: got %+v want %+v", i, got[i], want[i])
		}
	}

	// Fail-open verification: dropping trace_events must never break an MCP call.
	if _, err := st.db.Writer().ExecContext(ctx, `DROP TABLE trace_events`); err != nil {
		t.Fatalf("drop trace_events: %v", err)
	}
	res := st.dispatcher.Dispatch(ctx, ownerActor, "req-fail-open", "workspace.list", map[string]any{}, "")
	if !res.OK {
		t.Fatalf("expected MCP call to remain fail-open when trace_events is unavailable, got %+v", res)
	}
}
