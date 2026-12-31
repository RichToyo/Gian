package session

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestEvalTelemetryTurnMetricsAndSteerStopFeedback(t *testing.T) {
	ctx := context.Background()
	mgr, db, evBus, _, _ := newTestSessionEnv(t, "")
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "eval-telemetry-ws", Path: t.TempDir()})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &ws.ID,
		Executor:    "codex",
		SessionType: "manager",
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_bots (id, name, session_id, instructions) VALUES ('bot-sess-eval', 'EvalBot', ?, 'Be concise')
	`, sess.ID); err != nil {
		t.Fatalf("insert pa_bot: %v", err)
	}

	evCh, unsub := evBus.Subscribe("event", 128)
	defer unsub()

	// 1. Dispatch a DM turn with memory injected and trigger metadata.
	memBody := "# Memory\nUser prefers concise answers.\n"
	dmCtx := WithPADispatch(ctx, PADispatch{
		SessionID:    sess.ID,
		OwnerIM:      true,
		TriggerKind:  "dm",
		TriggerMsgID: "msg-dm-100",
		Memory:       func() string { return memBody },
	})
	turn1, err := mgr.SendMessage(dmCtx, SendMessageInput{
		SessionID:    sess.ID,
		Text:         "Hello eval turn 1",
		TriggerKind:  "dm",
		TriggerMsgID: "msg-dm-100",
	})
	if err != nil {
		t.Fatalf("send turn 1: %v", err)
	}
	waitForTurnReply(t, evBus, evCh, sess.ID, "Reply: Hello eval turn 1")

	var trigKind, trigMsgID sql.NullString
	var memBytes, ctxIn, outTok, compacted int64
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT trigger_kind, trigger_msg_id, memory_injected_bytes,
		       context_tokens_in, output_tokens, compacted_before_turn
		FROM turns WHERE id = ?
	`, turn1.TurnID).Scan(&trigKind, &trigMsgID, &memBytes, &ctxIn, &outTok, &compacted); err != nil {
		t.Fatalf("query turn 1: %v", err)
	}
	if trigKind.String != "dm" || trigMsgID.String != "msg-dm-100" {
		t.Fatalf("unexpected turn 1 trigger metadata: kind=%q msg=%q", trigKind.String, trigMsgID.String)
	}
	if memBytes != int64(len(memBody)) {
		t.Fatalf("expected memory_injected_bytes=%d, got %d", len(memBody), memBytes)
	}
	if compacted != 0 {
		t.Fatalf("expected compacted_before_turn=0 before compaction, got %d", compacted)
	}

	// 2. Simulate pre-turn compaction via history.changed(reason="compaction") and
	// verify the next turn records compacted_before_turn=1, context_tokens_in, and output_tokens.
	mgr.liveMu.RLock()
	ls := mgr.live[sess.ID]
	client := ls.client
	streamID := ls.streamID
	mgr.liveMu.RUnlock()

	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		Method:    proxy.NotifyHistoryChanged,
		FrameType: proxy.FrameHistoryChanged,
		Scope:     proxy.ScopeSession,
		EventID:   "ev-compact-before-t2",
		StreamID:  streamID,
		SessionID: sess.ID,
		EmittedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Data:      proxy.HistoryChangedData{Reason: "compaction"},
	})

	// Start a held turn so we can inject usage.updated, steer, and stop while running.
	schedCtx := WithPADispatch(ctx, PADispatch{
		SessionID:   sess.ID,
		TriggerKind: "worker_completed",
	})
	turn2, err := mgr.SendMessage(schedCtx, SendMessageInput{
		SessionID:   sess.ID,
		Text:        "hold:through-steer",
		TriggerKind: "worker_completed",
	})
	if err != nil {
		t.Fatalf("send turn 2: %v", err)
	}

	inTok := int64(24500)
	outTokVal := int64(640)
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		Method:    proxy.NotifyUsageUpdated,
		FrameType: proxy.FrameUsageUpdated,
		Scope:     proxy.ScopeTurn,
		EventID:   "ev-usage-t2-1",
		StreamID:  streamID,
		SessionID: sess.ID,
		TurnID:    turn2.TurnID,
		EmittedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Data: proxy.UsageUpdatedData{
			ContextPresent: true,
			Context:        &proxy.UsageContextInfo{Used: inTok},
			Conversation: &proxy.UsageConversationInfo{
				Mode:         "delta",
				InputTokens:  &inTok,
				OutputTokens: &outTokVal,
			},
		},
	})

	// Steer the running turn, then stop it.
	steerReceipt, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: sess.ID,
		Text:      "Please adjust direction",
		Busy:      "steer",
	})
	if err != nil || steerReceipt.State != "steered" || steerReceipt.TurnID != turn2.TurnID {
		t.Fatalf("expected steer on turn 2 (%s), got receipt=%+v err=%v", turn2.TurnID, steerReceipt, err)
	}
	alreadyIdle, err := mgr.StopSession(ctx, sess.ID, nil)
	if err != nil || alreadyIdle {
		t.Fatalf("expected active stop on turn 2, got alreadyIdle=%v err=%v", alreadyIdle, err)
	}

	var t2TrigKind sql.NullString
	var t2CtxIn, t2OutTok, t2Compacted int64
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT trigger_kind, context_tokens_in, output_tokens, compacted_before_turn
		FROM turns WHERE id = ?
	`, turn2.TurnID).Scan(&t2TrigKind, &t2CtxIn, &t2OutTok, &t2Compacted); err != nil {
		t.Fatalf("query turn 2: %v", err)
	}
	if t2TrigKind.String != "worker_completed" {
		t.Fatalf("expected trigger_kind=worker_completed, got %q", t2TrigKind.String)
	}
	if t2CtxIn != 24500 || t2OutTok != 640 || t2Compacted != 1 {
		t.Fatalf("unexpected turn 2 usage/compaction snapshot: ctxIn=%d outTok=%d compacted=%d", t2CtxIn, t2OutTok, t2Compacted)
	}

	rows, err := db.Reader().QueryContext(ctx, `
		SELECT kind, turn_id, session_id, bot_id, actor_kind
		FROM turn_feedback
		WHERE turn_id = ?
		ORDER BY rowid ASC
	`, turn2.TurnID)
	if err != nil {
		t.Fatalf("query turn_feedback: %v", err)
	}
	defer rows.Close()

	type fb struct {
		kind, turnID, sessID, botID, actorKind string
	}
	var feedbacks []fb
	for rows.Next() {
		var r fb
		if err := rows.Scan(&r.kind, &r.turnID, &r.sessID, &r.botID, &r.actorKind); err != nil {
			t.Fatalf("scan feedback: %v", err)
		}
		feedbacks = append(feedbacks, r)
	}
	if len(feedbacks) != 2 {
		t.Fatalf("expected 2 feedback rows (steer + stop) on turn 2, got %d: %+v", len(feedbacks), feedbacks)
	}
	if feedbacks[0] != (fb{"steer", turn2.TurnID, sess.ID, "bot-sess-eval", "owner"}) {
		t.Fatalf("unexpected steer feedback: %+v", feedbacks[0])
	}
	if feedbacks[1] != (fb{"stop", turn2.TurnID, sess.ID, "bot-sess-eval", "owner"}) {
		t.Fatalf("unexpected stop feedback: %+v", feedbacks[1])
	}
}
