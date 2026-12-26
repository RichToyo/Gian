package slackbridge

import (
	"context"
	"testing"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestEmojiShortcodeMappingThumbsDownParity(t *testing.T) {
	toSlack := []struct {
		in   string
		want string
	}{
		{"👎", "-1"},
		{"👎\ufe0f", "-1"},
		{"-1", "-1"},
		{":-1:", "-1"},
		{"-1::skin-tone-2", "-1"},
		{"thumbsdown", "-1"},
		{":thumbsdown:", "-1"},
		{"thumbs_down", "-1"},
		{"THUMBSDOWN", "-1"},
		{"👍", "+1"},
		{"👍\ufe0f", "+1"},
		{"+1", "+1"},
		{":+1:", "+1"},
		{"+1::skin-tone-3", "+1"},
		{"thumbsup", "+1"},
		{":thumbsup:", "+1"},
		{"thumbs_up", "+1"},
		{":custom_parrot:", "custom_parrot"},
	}
	for _, tc := range toSlack {
		if got := UnicodeToSlackShortcode(tc.in); got != tc.want {
			t.Fatalf("UnicodeToSlackShortcode(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	toUnicode := []struct {
		in   string
		want string
	}{
		{"-1", "👎"},
		{":-1:", "👎"},
		{"-1::skin-tone-4", "👎"},
		{"thumbsdown", "👎"},
		{":thumbsdown:", "👎"},
		{"thumbs_down", "👎"},
		{"THUMBSDOWN", "👎"},
		{"👎", "👎"},
		{"👎\ufe0f", "👎"},
		{"+1", "👍"},
		{":+1:", "👍"},
		{"+1::skin-tone-2", "👍"},
		{"thumbsup", "👍"},
		{"thumbs_up", "👍"},
		{"👍", "👍"},
	}
	for _, tc := range toUnicode {
		if got := SlackShortcodeToUnicode(tc.in); got != tc.want {
			t.Fatalf("SlackShortcodeToUnicode(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestBidirectionalThumbsDownReactionSyncAndDedup(t *testing.T) {
	ctx := context.Background()
	host := newTestHostAdapter(t, LocalBotInfo{ID: "bot-ops", Handle: "ops", DisplayName: "Ops Bot"})
	slackSrv := newMockSlackServer(t)
	mgr := newTestManager(t, host, slackSrv)

	ownerID := "U_OWNER"
	_, _ = mgr.UpdateConfig(ctx, ConfigUpdateRequest{OwnerSlackUserID: &ownerID})
	botTok := "xoxb-111111-222222-opsToken1234"
	appTok := "xapp-FAKE-reaction-test"
	if _, _, err := mgr.UpsertBot(ctx, "bot-ops", BotUpsertRequest{
		BotToken: &botTok,
		AppToken: &appTok,
		Verify:   true,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	// Seed a mapped message via Slack -> Gian.
	mgr.HandleSlackEvent(ctx, SlackEvent{
		Type:        "message",
		Channel:     "D_BOT1_DM",
		ChannelType: "im",
		User:        "U_OWNER",
		Text:        "Feedback target",
		TS:          "3000.001",
	})
	mapping, ok, err := mgr.Store().GetMessageBySlackTS("D_BOT1_DM", "3000.001")
	if err != nil || !ok {
		t.Fatalf("expected mapped message, ok=%v err=%v", ok, err)
	}

	// 1. Gian -> Slack: reacting with 👎 (or thumbsdown / -1) sends Slack reactions.add with name "-1" exactly once.
	slackSrv.clearCalls()
	msg, err := host.LocalClient().GetMessage(ctx, mapping.GianConvID, mapping.GianMsgID)
	if err != nil {
		t.Fatalf("GetMessage: %v", err)
	}
	msg.Reactions = []c.Reaction{
		{Emoji: "👎", Count: 1, MemberIDs: []string{host.LocalOwner().ID}},
	}
	if err := mgr.handleGianReactionUpdated(ctx, nil, msg); err != nil {
		t.Fatalf("handleGianReactionUpdated(👎): %v", err)
	}
	// Repeating with alias "thumbsdown" and "-1" must NOT re-add to Slack.
	msg.Reactions = []c.Reaction{
		{Emoji: "thumbsdown", Count: 1, MemberIDs: []string{host.LocalOwner().ID}},
		{Emoji: "-1", Count: 1, MemberIDs: []string{host.LocalOwner().ID}},
	}
	if err := mgr.handleGianReactionUpdated(ctx, nil, msg); err != nil {
		t.Fatalf("handleGianReactionUpdated(aliases): %v", err)
	}
	addCount := 0
	for _, call := range slackSrv.snapshotCalls() {
		if call.Method == "reactions.add" {
			addCount++
			if call.Payload["name"] != "-1" {
				t.Fatalf("expected Slack reactions.add name \"-1\", got %q", call.Payload["name"])
			}
			if call.Payload["timestamp"] != "3000.001" {
				t.Fatalf("expected timestamp 3000.001, got %v", call.Payload["timestamp"])
			}
		}
	}
	if addCount != 1 {
		t.Fatalf("expected exactly 1 Slack reactions.add call for -1, got %d (%+v)", addCount, slackSrv.snapshotCalls())
	}

	// Removing in Gian calls Slack reactions.remove with name "-1".
	slackSrv.clearCalls()
	msg.Reactions = nil
	if err := mgr.handleGianReactionUpdated(ctx, nil, msg); err != nil {
		t.Fatalf("handleGianReactionUpdated(remove): %v", err)
	}
	removeCount := 0
	for _, call := range slackSrv.snapshotCalls() {
		if call.Method == "reactions.remove" {
			removeCount++
			if call.Payload["name"] != "-1" {
				t.Fatalf("expected Slack reactions.remove name \"-1\", got %q", call.Payload["name"])
			}
		}
	}
	if removeCount != 1 {
		t.Fatalf("expected exactly 1 Slack reactions.remove call for -1, got %d (%+v)", removeCount, slackSrv.snapshotCalls())
	}

	// 2. Slack -> Gian: receiving "-1", then "thumbsdown", then "-1::skin-tone-2" produces one canonical 👎 pill.
	for idx, slackReaction := range []string{"-1", "thumbsdown", "-1::skin-tone-2"} {
		mgr.HandleSlackEvent(ctx, SlackEvent{
			Type:     "reaction_added",
			User:     "U_OWNER",
			Reaction: slackReaction,
			EventTS:  "3000.01" + string(rune('1'+idx)),
			Item:     &SlackReactionItem{Type: "message", Channel: "D_BOT1_DM", TS: "3000.001"},
		})
	}
	gotMsg, err := host.LocalClient().GetMessage(ctx, mapping.GianConvID, mapping.GianMsgID)
	if err != nil {
		t.Fatalf("GetMessage after Slack reaction_added: %v", err)
	}
	if len(gotMsg.Reactions) != 1 || gotMsg.Reactions[0].Emoji != "👎" || len(gotMsg.Reactions[0].MemberIDs) != 1 {
		t.Fatalf("expected single canonical 👎 reaction with 1 member, got %+v", gotMsg.Reactions)
	}

	// 3. Slack -> Gian: removing via "thumbsdown" removes the canonical 👎 reaction cleanly.
	mgr.HandleSlackEvent(ctx, SlackEvent{
		Type:     "reaction_removed",
		User:     "U_OWNER",
		Reaction: "thumbsdown",
		EventTS:  "3000.020",
		Item:     &SlackReactionItem{Type: "message", Channel: "D_BOT1_DM", TS: "3000.001"},
	})
	gotMsg, err = host.LocalClient().GetMessage(ctx, mapping.GianConvID, mapping.GianMsgID)
	if err != nil {
		t.Fatalf("GetMessage after Slack reaction_removed: %v", err)
	}
	if len(gotMsg.Reactions) != 0 {
		t.Fatalf("expected 0 reactions after Slack reaction_removed, got %+v", gotMsg.Reactions)
	}
}
