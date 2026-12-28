package main

import (
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestSlackOnboardingOwnerTurnAuthority(t *testing.T) {
	for _, tc := range []struct {
		source string
		owner  bool
		want   string
	}{
		{"dm", true, mcp.ErrCodeInvalidArgument},
		{"dm", false, mcp.ErrCodePermissionDenied},
		{"connector", false, mcp.ErrCodePermissionDenied},
		{"channel", true, mcp.ErrCodePermissionDenied},
	} {
		t.Run(tc.source, func(t *testing.T) {
			h := newWorkerHost(t)
			ctx := t.Context()
			bot, err := h.m45.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Onboarding", AgentID: "agent-claude", WorkspaceID: "ws-1"})
			if err != nil {
				t.Fatal(err)
			}
			req := pa.BotMessageRequest{Text: "STUB-HOLD", TurnSource: tc.source, OwnerIM: tc.owner}
			if tc.source == "channel" {
				req.ChannelID = "channel-1"
				req.Epoch = "1"
			}
			delivery, err := h.m45.PA.SendBotMessage(ctx, bot.ID, req)
			if err != nil || delivery.State != "started" {
				t.Fatalf("start stub turn: %v", err)
			}
			// Even a DM credential with all grants must not override live provenance.
			actor := mcp.Actor{CallerID: "internal-session:" + bot.SessionID, Kind: mcp.ActorInternalSession, Role: mcp.RolePABot, BotID: bot.ID, SessionID: bot.SessionID, SearchScope: pa.SearchScopeDM, Grants: mcp.PABotToolGrants(true)}
			// Only a real owner DM reaches schema validation. No Slack request can run.
			result := h.m45.Dispatcher.Dispatch(ctx, actor, "request", "slack.app.create", nil, "create")
			if result.OK || result.Error == nil || result.Error.Code != tc.want {
				t.Fatalf("wrong Slack authority: %v", result.Error)
			}
		})
	}
}
