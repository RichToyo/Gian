package mcp_test

import (
	"context"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

type recordingIMRuntime struct {
	mu     sync.Mutex
	calls  []string
	params []map[string]any
}

func (r *recordingIMRuntime) CallIM(_ context.Context, _, _ string, method string, params map[string]any) (any, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, method)
	r.params = append(r.params, params)
	return map[string]any{"ok": true}, nil
}

func TestIMToolsDMAndBackgroundAccessAndChannelIsolation(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	runtime := &recordingIMRuntime{}
	st.dispatcher.SetIMRuntime(runtime)
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{ID: "bot-im-autonomy", Name: "IM Autonomy", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatal(err)
	}
	issueActor := func(scope pa.SearchScope) mcp.Actor {
		cred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
			SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot,
			ChannelEpochReady: true, SearchScope: scope,
		})
		if err != nil {
			t.Fatal(err)
		}
		actor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
		if err != nil {
			t.Fatal(err)
		}
		return actor
	}
	dmActor := issueActor(pa.SearchScopeDM)
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "worker.completed: finished", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}
	result := st.dispatcher.Dispatch(ctx, dmActor, "im-dm-send", "im.messages.send", map[string]any{"text": "Worker finished", "root_id": "msg-task"}, "idem-im-dm-send")
	if !result.OK {
		t.Fatalf("background DM im.messages.send failed: %+v", result)
	}
	legacy := st.dispatcher.Dispatch(ctx, dmActor, "im-dm-legacy", "pa.channel.reply", map[string]any{"text": "quick acknowledgment"}, "idem-im-dm-legacy")
	if !legacy.OK {
		t.Fatalf("DM legacy top-level reply failed: %+v", legacy)
	}

	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE turns SET status = 'completed', completed_at = datetime('now') WHERE session_id = ? AND status = 'running'`, bot.SessionID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO im_members (id, kind, status, handle, display_name, local_bot_id) VALUES ('bot_im-autonomy', 'bot', 'active', 'imautonomy', 'IM Autonomy', 'bot-im-autonomy');
		INSERT INTO im_conversations (id, kind, name) VALUES ('conv-active', 'channel', 'active'), ('conv-foreign', 'channel', 'foreign'), ('conv-dm', 'dm', '');
		INSERT INTO im_conversation_members (conversation_id, member_id) VALUES ('conv-active', 'bot_im-autonomy'), ('conv-foreign', 'bot_im-autonomy'), ('conv-dm', 'bot_im-autonomy');
	`); err != nil {
		t.Fatal(err)
	}
	channelActor := issueActor(pa.SearchScopeChannel)
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "channel turn", TurnSource: "channel", ChannelID: "conv-active", Epoch: "1"}); err != nil {
		t.Fatal(err)
	}
	allowed := st.dispatcher.Dispatch(ctx, channelActor, "im-channel-send", "im.messages.send", map[string]any{"text": "channel update"}, "idem-im-channel-send")
	if !allowed.OK {
		t.Fatalf("active channel send failed: %+v", allowed)
	}
	for index, conversationID := range []string{"conv-foreign", "conv-dm"} {
		denied := st.dispatcher.Dispatch(ctx, channelActor, "im-channel-denied", "im.messages.send", map[string]any{"conversation_id": conversationID, "text": "must not leak"}, "idem-im-channel-denied-"+conversationID)
		if denied.OK || denied.Error == nil || denied.Error.Code != mcp.ErrCodePermissionDenied {
			t.Fatalf("foreign conversation %d was not denied: %+v", index, denied)
		}
	}
	listDMs := st.dispatcher.Dispatch(ctx, channelActor, "im-channel-list-dms", "im.conversations.list", map[string]any{"kind": "dm"}, "")
	if listDMs.OK || listDMs.Error == nil || listDMs.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("channel DM listing was not denied: %+v", listDMs)
	}
	openDM := st.dispatcher.Dispatch(ctx, channelActor, "im-channel-open-dm", "im.conversations.manage", map[string]any{"action": "open_dm", "target_bot_id": "other"}, "idem-im-channel-open-dm")
	if openDM.OK || openDM.Error == nil || openDM.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("channel open_dm was not denied: %+v", openDM)
	}
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if len(runtime.calls) != 2 {
		t.Fatalf("expected exactly two runtime calls, got %v", runtime.calls)
	}
	if got := runtime.params[1]["conversation_id"]; got != "conv-active" {
		t.Fatalf("omitted channel conversation defaulted to %v instead of active channel", got)
	}
}
