package main

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
)

// imv2SlackBridgeAdapter binds the embedded slackbridge.Manager directly to
// gian-host's in-process imv2.Runtime local SQLite plane and bus receipt events.
type imv2SlackBridgeAdapter struct {
	rt    *imv2.Runtime
	evBus *bus.Bus
}

var _ slackbridge.HostAdapter = (*imv2SlackBridgeAdapter)(nil)

func (a *imv2SlackBridgeAdapter) SetSlackDirectory(profiles []slackbridge.MemberProfile) {
	members := map[string]imv2.RemoteMemberInfo{}
	for _, p := range profiles {
		if !strings.HasPrefix(p.ID, "slack_") {
			continue
		}
		var metadata json.RawMessage
		if strings.TrimSpace(p.AvatarURL) != "" {
			metadata, _ = json.Marshal(map[string]string{"avatar_url": p.AvatarURL})
		}
		members[p.ID] = imv2.RemoteMemberInfo{ID: p.ID, Handle: p.Handle, DisplayName: p.DisplayName, Kind: im.MemberKind(p.Kind), Metadata: metadata, AvatarURL: p.AvatarURL, HostDeviceID: "slack", HostLabel: "Slack"}
	}
	a.rt.SetSlackDirectory(members)
}

func (a *imv2SlackBridgeAdapter) SyncLocalBotSlackAvatar(ctx context.Context, botID, avatarURL string) {
	if a == nil || a.rt == nil {
		return
	}
	a.rt.SyncLocalBotSlackAvatar(ctx, botID, avatarURL)
}

func (a *imv2SlackBridgeAdapter) SlackChannelReady(ctx context.Context, conv contract.Conversation) {
	a.rt.SlackChannelReady(ctx, conv)
}

func (a *imv2SlackBridgeAdapter) LocalChannelMembers(ctx context.Context, id string) ([]contract.Member, error) {
	return a.rt.LocalChannelMembers(ctx, id)
}

func (a *imv2SlackBridgeAdapter) LocalClient() sdk.Client {
	if a == nil || a.rt == nil {
		return nil
	}
	return a.rt.LocalClient()
}

func (a *imv2SlackBridgeAdapter) SendLocalMessageAt(ctx context.Context, cmd contract.SendMessageCmd, createdAt time.Time) (contract.Message, error) {
	if a == nil || a.rt == nil {
		return contract.Message{}, &contract.Error{Code: contract.Unavailable, Message: "local IM client unavailable"}
	}
	return a.rt.SendLocalMessageAt(ctx, cmd, createdAt)
}

func (a *imv2SlackBridgeAdapter) LocalCompanyID() string {
	if a == nil || a.rt == nil {
		return imv2.DefaultLocalCompanyID
	}
	return a.rt.LocalCompanyID()
}

func (a *imv2SlackBridgeAdapter) LocalOwner() contract.Actor {
	if a == nil || a.rt == nil {
		return contract.Actor{Kind: contract.Human, ID: imv2.DefaultLocalOwnerID}
	}
	return a.rt.LocalOwner()
}

func (a *imv2SlackBridgeAdapter) OwnerProfile() slackbridge.MemberProfile {
	owner := a.LocalOwner()
	return slackbridge.MemberProfile{
		ID:          owner.ID,
		Kind:        contract.Human,
		Handle:      "owner",
		DisplayName: "Owner",
	}
}

func (a *imv2SlackBridgeAdapter) ListLocalBots() []slackbridge.LocalBotInfo {
	if a == nil || a.rt == nil {
		return nil
	}
	raw := a.rt.ListLocalBots()
	out := make([]slackbridge.LocalBotInfo, 0, len(raw))
	for _, b := range raw {
		out = append(out, slackbridge.LocalBotInfo{
			ID:          b.ID,
			MemberID:    "bot_" + b.ID,
			Handle:      b.Handle,
			DisplayName: b.DisplayName,
			AvatarURL:   b.AvatarURL,
		})
	}
	return out
}

func (a *imv2SlackBridgeAdapter) LookupLocalBot(idOrMemberID string) (slackbridge.LocalBotInfo, bool) {
	if a == nil || a.rt == nil {
		return slackbridge.LocalBotInfo{}, false
	}
	b, ok := a.rt.LookupLocalBot(idOrMemberID)
	if !ok {
		return slackbridge.LocalBotInfo{}, false
	}
	return slackbridge.LocalBotInfo{
		ID:          b.ID,
		MemberID:    "bot_" + b.ID,
		Handle:      b.Handle,
		DisplayName: b.DisplayName,
		AvatarURL:   b.AvatarURL,
	}, true
}

func (a *imv2SlackBridgeAdapter) OpenLocalDM(ctx context.Context, botID string) (contract.Conversation, error) {
	conv, _, err := a.rt.OpenLocalDM(ctx, botID)
	return conv, err
}

func (a *imv2SlackBridgeAdapter) IsLocalConversation(convID string) bool {
	if a == nil || a.rt == nil {
		return false
	}
	return a.rt.IsLocalConversation(convID)
}

func (a *imv2SlackBridgeAdapter) SubscribeReceipts(buf int) (<-chan slackbridge.WorkingStatusEvent, func()) {
	if a == nil || a.evBus == nil {
		return nil, func() {}
	}
	if buf <= 0 {
		buf = 64
	}
	rawCh, unsub := a.evBus.Subscribe("im:receipt", buf)
	out := make(chan slackbridge.WorkingStatusEvent, buf)
	go func() {
		defer close(out)
		for ev := range rawCh {
			re, ok := ev.Payload.(imv2.ReceiptEvent)
			if !ok {
				continue
			}
			we := slackbridge.WorkingStatusEvent{
				ConversationID: re.ConversationID,
				MessageID:      re.MessageID,
				RootID:         re.RootID,
				BotMemberID:    re.BotMemberID,
				LocalBotID:     re.LocalBotID,
				Phase:          string(re.Phase),
				StatusDetail:   re.StatusDetail,
			}
			select {
			case out <- we:
			default:
			}
		}
	}()
	return out, unsub
}
