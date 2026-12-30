package slackbridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// Only established private mappings have a baseline. Keep the original IM
// name separate because Slack normalizes names and can require a suffix.
type channelState struct {
	Name, SlackName, Topic string
	Archived               bool
}

func (m *Manager) saveChannelState(cid, id string, s channelState) error {
	data, _ := json.Marshal(s)
	return m.store.SetSyncState("channel:"+cid+":"+id, string(data))
}

func (m *Manager) channelState(cid, id string) (channelState, bool, error) {
	raw, found, err := m.store.GetSyncState("channel:" + cid + ":" + id)
	var s channelState
	if found && err == nil {
		err = json.Unmarshal([]byte(raw), &s)
	}
	return s, found, err
}

func (client *SlackClient) channelInfo(ctx context.Context, id string) (SlackChannel, error) {
	var out struct {
		Channel SlackChannel `json:"channel"`
	}
	if !client.HasBotToken() {
		return out.Channel, errors.New("bot token is required")
	}
	err := client.callGet(ctx, "conversations.info", client.botToken, url.Values{"channel": {id}}, &out)
	if err == nil && out.Channel.ID != id {
		err = errors.New("invalid Slack channel response")
	}
	return out.Channel, err
}

// C-prefixed IDs can be public or private. Never infer privacy from the ID.
func (m *Manager) privateState(ctx context.Context, cid, id string, client *SlackClient) (channelState, bool, error) {
	m.workspace.RLock()
	public := m.workspace.public[id]
	m.workspace.RUnlock()
	if public {
		return channelState{}, false, nil
	}
	s, found, err := m.channelState(cid, id)
	if err != nil || found {
		return s, found, err
	}
	ch, err := client.channelInfo(ctx, id)
	if err != nil || !ch.IsPrivate || ch.IsMPIM {
		return s, false, err
	}
	s = channelState{Name: ch.Name, SlackName: ch.Name, Archived: ch.Archived}
	if ch.Topic.Value != nil {
		s.Topic = *ch.Topic.Value
	}
	return s, true, m.saveChannelState(cid, id, s)
}

func (m *Manager) asOwner(ctx context.Context, method, id string, args map[string]any) error {
	client := m.primaryClient()
	if !client.HasUserToken() {
		return errors.New("primary user token is required")
	}
	if args == nil {
		args = map[string]any{}
	}
	args["channel"] = id
	err := client.callJSON(ctx, method, client.userToken, args, nil)
	var api *SlackAPIError
	if errors.As(err, &api) {
		switch method + ":" + api.Code {
		case "conversations.archive:already_archived", "conversations.unarchive:not_archived",
			"conversations.invite:already_in_channel", "conversations.join:already_in_channel",
			"conversations.leave:not_in_channel":
			return nil
		}
	}
	return err
}

func (m *Manager) setArchive(ctx context.Context, cid, id string, archive bool) error {
	method := "conversations.archive"
	if !archive {
		method = "conversations.unarchive"
	}
	err := m.asOwner(ctx, method, id, nil)
	m.managementResult(method, cid, err)
	return err
}

// Read the latest local state in the same lane as inbound updates. This
// coalesces queued edits and suppresses events emitted by UpdateConversation.
func (m *Manager) pushChannel(ctx context.Context, cid, id string) error {
	lock := m.channelLock(id)
	lock.Lock()
	defer lock.Unlock()
	client, _ := m.channelClient(id)
	s, private, err := m.privateState(ctx, cid, id, client)
	if err != nil || !private {
		return err
	}
	conv, err := m.host.LocalClient().GetConversation(ctx, cid)
	if err != nil || conv.Kind != c.Channel {
		return err
	}
	if s.Archived && !conv.Archived {
		if m.setArchive(ctx, cid, id, false) != nil {
			return nil
		}
		s.Archived = false
	}
	if (s.Name != conv.Name || s.Topic != conv.Topic) && !client.HasBotToken() {
		return errors.New("bot token is required")
	}
	if s.Name != conv.Name {
		name := sanitizeSlackChannelName(conv.Name)
		var out struct {
			Channel SlackChannel `json:"channel"`
		}
		err = client.callJSON(ctx, "conversations.rename", client.botToken, map[string]any{"channel": id, "name": name}, &out)
		if m.managementResult("conversations.rename", cid, err) == "" {
			s.Name, s.SlackName = conv.Name, firstText(out.Channel.Name, name)
		}
	}
	if s.Topic != conv.Topic {
		err = client.callJSON(ctx, "conversations.setTopic", client.botToken, map[string]any{"channel": id, "topic": conv.Topic}, nil)
		if m.managementResult("conversations.setTopic", cid, err) == "" {
			s.Topic = conv.Topic
		}
	}
	if !s.Archived && conv.Archived && m.setArchive(ctx, cid, id, true) == nil {
		s.Archived = true
	}
	return m.saveChannelState(cid, id, s)
}

// An event is a patch, while a rescan is a complete snapshot. A topic
// pointer distinguishes explicit clearing from an unrelated edit.
type channelChange struct {
	name     string
	topic    *string
	archived *bool
}

func (m *Manager) pullChannel(ctx context.Context, cid, id string, d channelChange, fromScan bool) error {
	lock := m.channelLock(id)
	lock.Lock()
	defer lock.Unlock()
	if current, ok, err := m.store.GianConvForSlack(id); err != nil || !ok || current != cid {
		return err
	}
	lc := m.host.LocalClient()
	conv, err := lc.GetConversation(ctx, cid)
	if err != nil || conv.Kind != c.Channel {
		return err
	}
	s, known, err := m.channelState(cid, id)
	if err != nil {
		return err
	}
	if !fromScan {
		m.workspace.RLock()
		public := m.workspace.public[id]
		m.workspace.RUnlock()
		if public {
			return nil
		}
	}
	if !known {
		if !fromScan {
			client, _ := m.channelClient(id)
			if _, private, err := m.privateState(ctx, cid, id, client); err != nil || !private {
				return err
			}
		}
		s = channelState{conv.Name, conv.Name, conv.Topic, conv.Archived}
	}
	// A scan started before an IM edit must not overwrite a queued change.
	next := conv
	if d.name != "" && d.name != s.SlackName && conv.Name == s.Name {
		next.Name, s.Name, s.SlackName = d.name, d.name, d.name
	}
	if d.topic != nil && conv.Topic == s.Topic {
		next.Topic, s.Topic = *d.topic, *d.topic
	}
	if d.archived != nil && conv.Archived == s.Archived {
		next.Archived, s.Archived = *d.archived, *d.archived
	}
	if next != conv {
		err = lc.UpdateConversation(ctx, c.UpdateConversationCmd{OpID: newOpID("slack-channel"), Actor: m.host.LocalOwner(), ConversationID: cid, Name: next.Name, Topic: next.Topic, Discoverable: conv.Discoverable, Archived: next.Archived})
		if err != nil {
			return err
		}
		m.host.SlackChannelReady(ctx, next)
	}
	return m.saveChannelState(cid, id, s)
}

func (m *Manager) scanChannel(ctx context.Context, cid string, ch SlackChannel) error {
	m.workspace.Lock()
	if m.workspace.public == nil {
		m.workspace.public = map[string]bool{}
	}
	m.workspace.public[ch.ID] = !ch.IsPrivate || ch.IsMPIM
	m.workspace.Unlock()
	if !ch.IsPrivate || ch.IsMPIM {
		return nil
	}
	return m.pullChannel(ctx, cid, ch.ID, channelChange{ch.Name, ch.Topic.Value, &ch.Archived}, true)
}

func (m *Manager) channelEvent(ctx context.Context, ev SlackEvent, d channelChange) error {
	cid, ok, err := m.store.GianConvForSlack(ev.Channel)
	if err != nil || !ok || !isChannel(ev.Channel) || !m.host.IsLocalConversation(cid) {
		return err
	}
	return m.pullChannel(ctx, cid, ev.Channel, d, false)
}

// IM fixes the owner role. Use its host join/leave actions for Slack,
// independently of whether an IM membership row was removed.
func (m *Manager) OwnerMembership(ctx context.Context, cid string, join bool) string {
	m.mu.RLock()
	enabled := m.cfg.Enabled
	m.mu.RUnlock()
	if !enabled {
		return ""
	}
	id, ok, err := m.store.SlackChannelForGian(cid)
	if err != nil || !ok || !isChannel(id) {
		return ""
	}
	method := "conversations.leave"
	if join {
		method = "conversations.join"
	}
	client, _ := m.channelClient(id)
	_, private, err := m.privateState(ctx, cid, id, client)
	if err == nil && private {
		err = m.asOwner(ctx, method, id, nil)
		// Private rooms can require an invitation from a current member.
		var api *SlackAPIError
		if join && errors.As(err, &api) && (api.Code == "method_not_supported_for_channel_type" || api.Code == "channel_not_found") && m.ownerSlackUserID() != "" {
			err = client.InviteToConversation(ctx, id, m.ownerSlackUserID())
		}
	}
	return m.managementResult(method, cid, err)
}

// Run only after IM has accepted a local channel deletion. Unbinding pauses
// rediscovery even when the owner chose to keep the Slack channel active.
func (m *Manager) ChannelDeleted(ctx context.Context, cid string, archive bool) string {
	id, ok, err := m.store.SlackChannelForGian(cid)
	if err != nil {
		return m.managementResult("channel.delete", cid, err)
	}
	if !ok || !isChannel(id) {
		if archive {
			return ErrCodeChannelNotFound
		}
		return ""
	}
	if archive {
		client, _ := m.channelClient(id)
		_, private, check := m.privateState(ctx, cid, id, client)
		if check != nil {
			err = check
		} else if !private {
			err = errors.New("expected a private Slack channel")
		} else {
			err = m.setArchive(ctx, cid, id, true)
		}
	}
	return m.managementResult("channel.delete", cid, errors.Join(err, m.DeleteChannelMapping(ctx, cid)))
}
