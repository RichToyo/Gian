package imv2_test

import (
	"context"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestEvalTelemetryOwnerReactionsBindToOriginatingTurn(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()

	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:     dir,
		LocalHostID: "host-eval-1",
		WSHub:       &captureBroadcaster{},
		Bus:         bus.New(),
		OnOwnerReaction: func(rCtx context.Context, messageID, emoji string, added bool) {
			_ = db.RecordMessageReactionFeedback(context.WithoutCancel(rCtx), messageID, emoji, added, "owner")
		},
	})
	if err != nil {
		t.Fatalf("new imv2 runtime: %v", err)
	}
	t.Cleanup(func() { _ = rt.Close(ctx) })

	rt.RegisterLocalBot(imv2.LocalBot{
		ID:          "bot-alpha",
		MemberID:    "bot_bot-alpha",
		Handle:      "alpha",
		DisplayName: "Alpha",
	})

	// Open DM and send a bot message.
	conv, _, err := rt.OpenLocalDM(ctx, "bot-alpha")
	if err != nil {
		t.Fatalf("open local DM: %v", err)
	}
	botMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "bot-msg-eval-1",
		Actor:          contract.Actor{Kind: contract.Bot, ID: "bot_bot-alpha", HostID: "host-eval-1"},
		ConversationID: conv.ID,
		Body:           "Here is your summary.",
	})
	if err != nil {
		t.Fatalf("send bot message: %v", err)
	}
	if err := db.LinkMessageToTurn(ctx, botMsg.ID, conv.ID, "turn-alpha-99", "sess-alpha", "bot-alpha"); err != nil {
		t.Fatalf("link message to turn: %v", err)
	}

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	// Owner adds thumbsup, removes thumbsup, then adds thumbsdown via HTTP IM API.
	for _, tc := range []struct {
		emoji string
		on    bool
	}{
		{"👍", true},
		{"👍", false},
		{"👎", true},
	} {
		rec := doIMJSON(t, mux, http.MethodPost, "/api/im/conversations/"+conv.ID+"/messages/"+botMsg.ID+"/reactions", map[string]any{
			"emoji": tc.emoji,
			"on":    tc.on,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("toggle reaction (%s, %v) status=%d body=%s", tc.emoji, tc.on, rec.Code, rec.Body.String())
		}
	}

	// Bot reacting to its own message via MCP channel driver must NOT create owner feedback.
	drv := rt.NewChannelDriver()
	if _, err := drv.CallIM(ctx, "bot-alpha", "turn-alpha-99", "im.messages.manage", map[string]any{
		"conversation_id": conv.ID,
		"message_id":      botMsg.ID,
		"action":          "react",
		"emoji":           "✅",
		"present":         true,
	}); err != nil {
		t.Fatalf("bot react failed: %v", err)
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
		{"reaction_add", "turn-alpha-99", "sess-alpha", "bot-alpha", botMsg.ID, "👍", "owner"},
		{"reaction_remove", "turn-alpha-99", "sess-alpha", "bot-alpha", botMsg.ID, "👍", "owner"},
		{"reaction_add", "turn-alpha-99", "sess-alpha", "bot-alpha", botMsg.ID, "👎", "owner"},
	}
	if len(got) != len(want) {
		t.Fatalf("expected %d feedback rows, got %d: %+v", len(want), len(got), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("row %d mismatch: got %+v want %+v", i, got[i], want[i])
		}
	}
}
