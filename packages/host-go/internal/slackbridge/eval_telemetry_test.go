package slackbridge

import (
	"context"
	"path/filepath"
	"testing"

	c "github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestEvalTelemetrySlackBridgedOwnerReactionsBindToTurn(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()

	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	host := newTestHostAdapter(t, LocalBotInfo{
		ID:          "bot-slack-1",
		MemberID:    "bot_bot-slack-1",
		Handle:      "slackbot",
		DisplayName: "SlackBot",
	})
	conv, err := host.OpenLocalDM(ctx, "bot-slack-1")
	if err != nil {
		t.Fatalf("open local DM: %v", err)
	}
	botMsg, err := host.LocalClient().SendMessage(ctx, c.SendMessageCmd{
		ClientMsgID:    "slk-bot-msg-1",
		Actor:          c.Actor{Kind: c.Bot, ID: "bot_bot-slack-1", HostID: "host-test"},
		ConversationID: conv.ID,
		Body:           "Bot response bridged to Slack.",
	})
	if err != nil {
		t.Fatalf("send bot message: %v", err)
	}
	if err := db.LinkMessageToTurn(ctx, botMsg.ID, conv.ID, "turn-slk-7", "sess-slk-1", "bot-slack-1"); err != nil {
		t.Fatalf("link message to turn: %v", err)
	}

	mgr, err := NewManager(ManagerOptions{
		DataDir: dir,
		Host:    host,
		OnOwnerReaction: func(rCtx context.Context, messageID, emoji string, added bool) {
			_ = db.RecordMessageReactionFeedback(context.WithoutCancel(rCtx), messageID, emoji, added, "owner")
		},
	})
	if err != nil {
		t.Fatalf("new slackbridge manager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(ctx) })

	mgr.mu.Lock()
	mgr.cfg.OwnerSlackUserID = "U_OWNER_1"
	mgr.mu.Unlock()

	if err := mgr.store.SetChannelMap(conv.ID, "D_SLACK_1"); err != nil {
		t.Fatalf("set channel map: %v", err)
	}
	if err := mgr.store.PutMessageMap(MessageMapping{
		GianMsgID:      botMsg.ID,
		GianConvID:     conv.ID,
		SlackChannelID: "D_SLACK_1",
		SlackTS:        "1735000001.000100",
		Origin:         "gian",
		SlackTokenKind: TokenKindBot,
	}); err != nil {
		t.Fatalf("put message map: %v", err)
	}

	// Simulate Slack-bridged owner reaction_added (+1) and reaction_removed (+1), then reaction_added (thumbsdown).
	for _, ev := range []struct {
		evType   string
		reaction string
		ts       string
		added    bool
	}{
		{"reaction_added", "+1", "1735000002.000100", true},
		{"reaction_removed", "+1", "1735000003.000100", false},
		{"reaction_added", "thumbsdown", "1735000004.000100", true},
	} {
		if err := mgr.handleSlackReaction(ctx, SlackEvent{
			Type:     ev.evType,
			User:     "U_OWNER_1",
			Reaction: ev.reaction,
			EventTS:  ev.ts,
			Item: &SlackReactionItem{
				Type:    "message",
				Channel: "D_SLACK_1",
				TS:      "1735000001.000100",
			},
		}, ev.added); err != nil {
			t.Fatalf("handleSlackReaction %s/%s: %v", ev.evType, ev.reaction, err)
		}
	}

	rows, err := db.Reader().QueryContext(ctx, `
		SELECT kind, turn_id, session_id, bot_id, message_id, emoji, actor_kind
		FROM turn_feedback
		ORDER BY rowid ASC
	`)
	if err != nil {
		t.Fatalf("query turn_feedback: %v", err)
	}
	defer rows.Close()

	type fb struct {
		kind, turnID, sessID, botID, msgID, emoji, actorKind string
	}
	var got []fb
	for rows.Next() {
		var r fb
		if err := rows.Scan(&r.kind, &r.turnID, &r.sessID, &r.botID, &r.msgID, &r.emoji, &r.actorKind); err != nil {
			t.Fatalf("scan turn_feedback: %v", err)
		}
		got = append(got, r)
	}
	want := []fb{
		{"reaction_add", "turn-slk-7", "sess-slk-1", "bot-slack-1", botMsg.ID, "👍", "owner"},
		{"reaction_remove", "turn-slk-7", "sess-slk-1", "bot-slack-1", botMsg.ID, "👍", "owner"},
		{"reaction_add", "turn-slk-7", "sess-slk-1", "bot-slack-1", botMsg.ID, "👎", "owner"},
	}
	if len(got) != len(want) {
		t.Fatalf("expected %d Slack reaction feedback rows, got %d: %+v", len(want), len(got), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("row %d mismatch: got %+v want %+v", i, got[i], want[i])
		}
	}
}
