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
		crossAllowed := st.dispatcher.Dispatch(ctx, channelActor, "im-channel-cross", "im.messages.send", map[string]any{"conversation_id": conversationID, "text": "cross-conversation allowed"}, "idem-im-channel-cross-"+conversationID)
		if !crossAllowed.OK {
			t.Fatalf("cross-conversation %d (%s) should succeed in channel turn: %+v", index, conversationID, crossAllowed)
		}
	}
	listDMs := st.dispatcher.Dispatch(ctx, channelActor, "im-channel-list-dms", "im.conversations.list", map[string]any{"kind": "dm"}, "")
	if !listDMs.OK {
		t.Fatalf("channel DM listing should succeed: %+v", listDMs)
	}
	openDM := st.dispatcher.Dispatch(ctx, channelActor, "im-channel-open-dm", "im.conversations.manage", map[string]any{"action": "open_dm", "target_bot_id": "other"}, "idem-im-channel-open-dm")
	if !openDM.OK {
		t.Fatalf("channel open_dm should succeed: %+v", openDM)
	}
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if len(runtime.calls) != 6 {
		t.Fatalf("expected 6 runtime calls (dm send + channel default + 2 cross sends + list dms + open_dm), got %v", runtime.calls)
	}
	if got := runtime.params[1]["conversation_id"]; got != "conv-active" {
		t.Fatalf("omitted channel conversation defaulted to %v instead of active channel", got)
	}
	if got := runtime.params[2]["conversation_id"]; got != "conv-foreign" {
		t.Fatalf("explicit foreign channel conversation got %v", got)
	}
	if got := runtime.params[3]["conversation_id"]; got != "conv-dm" {
		t.Fatalf("explicit DM conversation got %v", got)
	}
	if _, forced := runtime.params[4]["conversation_id"]; forced {
		t.Fatalf("im.conversations.list should not force active channel conversation_id, got %v", runtime.params[4])
	}
}

func TestIMMessagesManageReactNormalizesThumbsDownAliases(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	runtime := &recordingIMRuntime{}
	st.dispatcher.SetIMRuntime(runtime)
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{ID: "bot-im-react", Name: "IM React", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.paEng.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatal(err)
	}
	cred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot,
		ChannelEpochReady: true, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "react test", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		id    string
		emoji string
		want  string
	}{
		{"down-glyph", "👎", "👎"},
		{"down-name", "thumbsdown", "👎"},
		{"down-snake", "thumbs_down", "👎"},
		{"down-minus-one", "-1", "👎"},
		{"down-colon", ":-1:", "👎"},
		{"down-skin", "-1::skin-tone-2", "👎"},
		{"up-plus-one", "+1", "👍"},
		{"up-name", "thumbsup", "👍"},
	}
	for _, tc := range cases {
		res := st.dispatcher.Dispatch(ctx, actor, "req-"+tc.id, "im.messages.manage", map[string]any{
			"conversation_id": "conv-dm",
			"message_id":      "msg-1",
			"action":          "react",
			"emoji":           tc.emoji,
			"present":         true,
		}, "idem-"+tc.id)
		if !res.OK {
			t.Fatalf("im.messages.manage(%s) failed: %+v", tc.emoji, res)
		}
	}

	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if len(runtime.params) != len(cases) {
		t.Fatalf("expected %d runtime calls, got %d", len(cases), len(runtime.params))
	}
	for i, tc := range cases {
		if got := runtime.params[i]["emoji"]; got != tc.want {
			t.Fatalf("case %s (%q): forwarded emoji = %v, want %q", tc.id, tc.emoji, got, tc.want)
		}
	}
}
