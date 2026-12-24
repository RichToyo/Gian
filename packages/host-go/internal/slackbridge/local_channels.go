package slackbridge

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func (m *Manager) syncLocalChannel(ctx context.Context, ev c.Event) {
	m.mu.RLock()
	enabled := m.cfg.Enabled
	m.mu.RUnlock()
	if !enabled || ctx.Err() != nil {
		return
	}
	if ev.Type == c.MemberUpdated {
		var member c.Member
		if json.Unmarshal(ev.Payload, &member) != nil || member.Actor.Kind != c.Bot {
			return
		}
		app := m.botAppByMemberOrBotID(member.Actor.ID)
		if app == nil {
			return
		}
		id, mapped, err := m.store.SlackChannelForGian(ev.ConversationID)
		if err != nil || !mapped || !isChannel(id) {
			return
		}
		conv, err := m.host.LocalClient().GetConversation(ctx, ev.ConversationID)
		if err == nil && conv.Kind == c.Channel && !conv.Archived {
			m.ensureChannelMember(ctx, id, app.config())
		}
		return
	}
	conv, err := m.host.LocalClient().GetConversation(ctx, ev.ConversationID)
	if err != nil || conv.Archived {
		return
	}
	switch conv.Kind {
	case c.DM:
		if err := m.bindLocalDM(ctx, conv.ID); err != nil {
			m.logger.Warn("Slack DM binding failed", "conversation", conv.ID, "error", SanitizeError(err))
		}
	case c.Channel:
		m.createPrivateChannel(ctx, conv, nil)
	}
}

// Prefer a connected initial member, then a connected local app, in bot ID order.
func (m *Manager) channelCreator(members []c.Member) (*SlackClient, BotAppConfig) {
	initial := map[string]bool{}
	for _, member := range members {
		if member.Actor.Kind == c.Bot {
			initial[m.canonicalLocalBotMemberID(member.Actor.ID)] = true
		}
	}
	apps := m.botAppConfigs()
	sort.Slice(apps, func(i, j int) bool {
		a, b := apps[i], apps[j]
		if initial[a.GianMemberID] != initial[b.GianMemberID] {
			return initial[a.GianMemberID]
		}
		return a.BotID < b.BotID
	})
	for _, cfg := range apps {
		if _, local := m.host.LookupLocalBot(cfg.BotID); !local {
			continue
		}
		ba := m.botAppByMemberOrBotID(cfg.GianMemberID)
		if ba == nil || !ba.client.HasBotToken() {
			continue
		}
		ba.mu.Lock()
		connected := ba.status.state == ConnStateConnected
		ba.mu.Unlock()
		if connected {
			return ba.client, cfg
		}
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.primaryStatus.state == ConnStateConnected {
		return m.primary, BotAppConfig{SlackBotUserID: m.primaryBotUserID}
	}
	return nil, BotAppConfig{}
}

func (m *Manager) createPrivateChannel(ctx context.Context, conv c.Conversation, legacy *SlackClient) {
	members, err := m.host.LocalChannelMembers(ctx, conv.ID)
	if err != nil {
		m.logger.Warn("Slack initial member lookup failed", "conversation", conv.ID, "error", SanitizeError(err))
		return
	}
	client, creator := m.channelCreator(members)
	if client == nil {
		client = legacy
	}
	if !client.HasBotToken() {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	id, err := m.createAndBind(ctx, conv, client, creator)
	if err != nil {
		m.logger.Warn("Slack channel creation failed", "conversation", conv.ID, "code", ClassifyErrorCode(err), "error", SanitizeError(err))
		return
	}
	if id == "" {
		return
	}
	users := []string{m.ownerSlackUserID()}
	for _, member := range members {
		if member.Actor.Kind == c.Bot {
			if app := m.botAppByMemberOrBotID(member.Actor.ID); app != nil {
				users = append(users, app.config().SlackBotUserID)
			}
		}
	}
	for _, user := range users {
		if user != creator.SlackBotUserID {
			m.inviteUser(ctx, client, id, user)
		}
	}
}

// Share the discovery lock from before the HTTP request through SQLite commit.
// Slack may announce the creator's join even before the create response arrives.
func (m *Manager) createAndBind(ctx context.Context, conv c.Conversation, client *SlackClient, creator BotAppConfig) (string, error) {
	m.bindingMu.Lock()
	defer m.bindingMu.Unlock()
	if _, mapped, err := m.store.SlackChannelForGian(conv.ID); err != nil || mapped {
		return "", err
	}
	if paused, err := m.store.pausedLocal(conv.ID); err != nil || paused {
		return "", err
	}
	digest := sha256.Sum256([]byte(conv.ID))
	suffix := fmt.Sprintf("-%x", digest[:4])
	name := sanitizeSlackChannelName(conv.Name)
	if name == "" {
		name = "gian" + suffix
	}
	ch, err := client.CreateConversation(ctx, name, true)
	var apiErr *SlackAPIError
	if errors.As(err, &apiErr) && isSlackChannelNameInvalidError(apiErr.Code) {
		fallback := sanitizeASCIISlackChannelName(conv.Name)
		if fallback == "" || fallback == name {
			fallback = "gian" + suffix
		}
		name = fallback
		ch, err = client.CreateConversation(ctx, name, true)
	}
	if errors.As(err, &apiErr) && apiErr.Code == "name_taken" {
		ch, err = client.CreateConversation(ctx, slackChannelNameWithSuffix(name, suffix), true)
	}
	if err != nil {
		return "", err
	}
	if !isChannel(ch.ID) {
		return "", errors.New("Slack returned an invalid private channel ID")
	}
	if err := m.store.SetChannelMap(conv.ID, ch.ID); err != nil {
		return "", err
	}
	// A concurrent users.conversations snapshot may not yet include this app.
	if creator.GianMemberID != "" {
		m.workspace.Lock()
		if m.workspace.creators == nil {
			m.workspace.creators = make(map[string]string)
		}
		m.workspace.creators[ch.ID] = creator.GianMemberID
		m.workspace.Unlock()
	}
	return ch.ID, nil
}

func isSlackChannelNameInvalidError(code string) bool {
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "invalid_name", "invalid_name_specials", "invalid_name_punctuation", "invalid_name_maxlength", "invalid_name_reserved", "invalid_emoji_not_allowed":
		return true
	}
	return false
}
