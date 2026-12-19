package main

import (
	"context"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestIMSendResponseHint(t *testing.T) {
	short := strings.Repeat("\u00e9", 500)
	long := short + "x"
	for text, want := range map[string]bool{short: false, long: true, long + "```": false, long + "| ---": false, long + "|---": false} {
		result, hinted := imSendResponse(im.SendResult{}, text).(hintedIMSend)
		if hinted != want || hinted && result.Hint == "" {
			t.Errorf("unexpected hint for %q: %v", text[len(short):], result.Hint)
		}
	}
}

func TestPAIMAutonomyDMBackgroundAndManagement(t *testing.T) {
	ctx := context.Background()
	_, db, _, rt := bootPhase2Runtime(t, false)
	bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "AutonomyBot"})
	if err != nil {
		t.Fatal(err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, bot, nil)
	other, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "OtherBot"})
	if err != nil {
		t.Fatal(err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, other, nil)
	cred, err := rt.Creds.IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot,
		ChannelEpochReady: true, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := rt.Creds.AuthenticateBearer(ctx, "Bearer "+cred.Token)
	if err != nil {
		t.Fatal(err)
	}
	var revoked *string
	if err := db.Reader().QueryRowContext(ctx, `SELECT revoked_at FROM tool_credentials WHERE id = ?`, cred.Credential.ID).Scan(&revoked); err != nil || revoked != nil {
		t.Fatalf("background turn credential is not active: %v %v", revoked, err)
	}
	dm, err := rt.IM.OpenDM(ctx, "bot_"+bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	incoming, err := rt.IM.SendMessage(ctx, dm.ID, im.SendInput{Body: "please handle this task"})
	if err != nil {
		t.Fatal(err)
	}
	startTurn := func(text string) pa.DeliveryResult {
		t.Helper()
		delivery, err := rt.PA.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: text, TurnSource: "dm"})
		if err != nil {
			t.Fatal(err)
		}
		return delivery
	}
	finishTurn := func(turnID string) {
		t.Helper()
		if _, err := db.Writer().ExecContext(ctx, `UPDATE turns SET status = 'completed', completed_at = datetime('now') WHERE id = ?`, turnID); err != nil {
			t.Fatal(err)
		}
	}

	delivery := startTurn("DM task")
	token := rt.imWakes.BeginWake(bot.ID, "bot_"+bot.ID, dm.ID, im.ConversationKindDM, "", []string{incoming.Message.ID})
	rt.imWakes.BindDelivery(token, delivery)
	sent := rt.Dispatcher.Dispatch(ctx, actor, "dm-top", "im.messages.send", map[string]any{"text": "quick acknowledgment"}, "idem-dm-top")
	if !sent.OK {
		t.Fatalf("DM send failed: %+v", sent)
	}
	if root := sent.Data.(im.SendResult).Message.RootID; root == nil || *root != incoming.Message.ID {
		t.Fatalf("missing automatic DM root: %+v", sent)
	}
	if rt.imWakes.replyRoot(bot.ID, delivery.TurnID, "other") != "" || rt.imWakes.replyRoot(bot.ID, "other", dm.ID) != "" {
		t.Fatal("implicit root crossed conversation or turn")
	}
	replyID := sent.Data.(im.SendResult).Message.ID
	token = rt.imWakes.BeginWake(bot.ID, "bot_"+bot.ID, dm.ID, im.ConversationKindDM, incoming.Message.ID, []string{replyID})
	rt.imWakes.BindDelivery(token, delivery)
	send := func(id string, params map[string]any) mcp.ToolResult {
		params["text"] = id
		return rt.Dispatcher.Dispatch(ctx, actor, id, "im.messages.send", params, "idem-"+id)
	}
	destination, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "other-topic", MemberIDs: []string{"bot_" + bot.ID}})
	if err != nil {
		t.Fatal(err)
	}
	cross := send("cross", map[string]any{"conversation_id": destination.ID})
	if !cross.OK || cross.Data.(im.SendResult).Message.RootID != nil {
		t.Fatalf("expected independent cross-conversation post: %+v", cross)
	}
	nested := send("nested", map[string]any{})
	if !nested.OK || nested.Data.(im.SendResult).Message.RootID == nil || *nested.Data.(im.SendResult).Message.RootID != incoming.Message.ID {
		t.Fatalf("missing thread root: %+v", nested)
	}
	top := send("new-topic", map[string]any{"top_level": true})
	if !top.OK || top.Data.(im.SendResult).Message.RootID != nil {
		t.Fatalf("expected top-level message: %+v", top)
	}
	if send("conflict", map[string]any{"top_level": true, "root_id": incoming.Message.ID}).OK {
		t.Fatal("accepted conflicting threading options")
	}
	before, _ := rt.IM.ListMessages(ctx, dm.ID, im.Page{Limit: 20})
	completeIMWakeOnTurnFinished(ctx, db, rt.PA, rt.IM, rt.imWakes, bot, delivery.TurnID, "completed", "", nil)
	after, _ := rt.IM.ListMessages(ctx, dm.ID, im.Page{Limit: 20})
	if len(after.Messages) != len(before.Messages) {
		t.Fatalf("explicit DM send duplicated at turn completion: before=%d after=%d", len(before.Messages), len(after.Messages))
	}
	finishTurn(delivery.TurnID)

	delivery = startTurn("worker.completed: task finished")
	threaded := rt.Dispatcher.Dispatch(ctx, actor, "dm-thread", "im.messages.send", map[string]any{
		"conversation_id": dm.ID, "root_id": incoming.Message.ID, "text": "worker completed", "also_send": true,
	}, "idem-dm-thread")
	if !threaded.OK {
		t.Fatalf("background threaded send failed: %+v", threaded)
	}
	threadResult, ok := threaded.Data.(im.SendResult)
	if !ok || threadResult.Message.RootID == nil || *threadResult.Message.RootID != incoming.Message.ID {
		t.Fatalf("background send did not use the requested root: %#v", threaded.Data)
	}
	finishTurn(delivery.TurnID)

	delivery = startTurn("manage IM")
	read := rt.Dispatcher.Dispatch(ctx, actor, "read", "im.messages.read", map[string]any{"conversation_id": dm.ID, "root_id": incoming.Message.ID}, "")
	if !read.OK {
		t.Fatalf("thread read failed: %+v", read)
	}
	search := rt.Dispatcher.Dispatch(ctx, actor, "search", "im.messages.search", map[string]any{"query": "worker completed", "limit": 10}, "")
	if !search.OK {
		t.Fatalf("message search failed: %+v", search)
	}
	for index, params := range []map[string]any{
		{"conversation_id": dm.ID, "message_id": threadResult.Message.ID, "action": "edit", "text": "worker completed and verified"},
		{"conversation_id": dm.ID, "message_id": incoming.Message.ID, "action": "react", "emoji": "✅", "present": true},
		{"conversation_id": dm.ID, "message_id": incoming.Message.ID, "action": "pin"},
		{"conversation_id": dm.ID, "message_id": incoming.Message.ID, "action": "later"},
		{"conversation_id": dm.ID, "message_id": incoming.Message.ID, "action": "done"},
		{"conversation_id": dm.ID, "message_id": incoming.Message.ID, "action": "unpin"},
	} {
		result := rt.Dispatcher.Dispatch(ctx, actor, "manage", "im.messages.manage", params, "idem-manage-"+params["action"].(string))
		if !result.OK {
			t.Fatalf("message manage %d (%s) failed: %+v", index, params["action"], result)
		}
	}
	otherMessage, err := rt.IM.SendMessage(ctx, dm.ID, im.SendInput{Body: "not owned by autonomy bot"})
	if err != nil {
		t.Fatal(err)
	}
	denied := rt.Dispatcher.Dispatch(ctx, actor, "edit-other", "im.messages.manage", map[string]any{
		"conversation_id": dm.ID, "message_id": otherMessage.Message.ID, "action": "edit", "text": "not allowed",
	}, "idem-edit-other")
	if denied.OK || denied.Error == nil || denied.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("editing another sender's message was not denied: %+v", denied)
	}
	deleted := rt.Dispatcher.Dispatch(ctx, actor, "delete-own", "im.messages.manage", map[string]any{
		"conversation_id": dm.ID, "message_id": threadResult.Message.ID, "action": "delete",
	}, "idem-delete-own")
	if !deleted.OK {
		t.Fatalf("delete own message failed: %+v", deleted)
	}

	created := rt.Dispatcher.Dispatch(ctx, actor, "create-channel", "im.conversations.manage", map[string]any{
		"action": "create_channel", "name": "autonomy-test", "topic": "initial", "discoverable": true,
	}, "idem-create-channel")
	if !created.OK {
		t.Fatalf("create channel failed: %+v", created)
	}
	channel, ok := created.Data.(im.Conversation)
	if !ok {
		t.Fatalf("unexpected create channel result: %#v", created.Data)
	}
	for _, params := range []map[string]any{
		{"action": "update_channel", "conversation_id": channel.ID, "topic": "updated", "discoverable": false},
		{"action": "add_members", "conversation_id": channel.ID, "member_ids": []any{other.ID}},
		{"action": "remove_member", "conversation_id": channel.ID, "target_bot_id": other.ID},
		{"action": "open_dm", "target_bot_id": other.ID},
	} {
		result := rt.Dispatcher.Dispatch(ctx, actor, "conversation", "im.conversations.manage", params, "idem-conversation-"+params["action"].(string))
		if !result.OK {
			t.Fatalf("conversation action %s failed: %+v", params["action"], result)
		}
	}
	joinChannel, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "join-autonomy"})
	if err != nil {
		t.Fatal(err)
	}
	joined := rt.Dispatcher.Dispatch(ctx, actor, "join", "im.conversations.manage", map[string]any{
		"action": "join", "conversation_id": joinChannel.ID,
	}, "idem-join")
	if !joined.OK {
		t.Fatalf("join channel failed: %+v", joined)
	}
	listed := rt.Dispatcher.Dispatch(ctx, actor, "list", "im.conversations.list", map[string]any{"query": "autonomy", "kind": "channel", "include_discoverable": true}, "")
	if !listed.OK {
		t.Fatalf("conversation list failed: %+v", listed)
	}
	left := rt.Dispatcher.Dispatch(ctx, actor, "leave", "im.conversations.manage", map[string]any{
		"action": "leave", "conversation_id": joinChannel.ID,
	}, "idem-leave")
	if !left.OK {
		t.Fatalf("leave channel failed: %+v", left)
	}
	finishTurn(delivery.TurnID)
}
