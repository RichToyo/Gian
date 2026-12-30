package slackbridge

import (
	"context"
	"errors"
	"slices"
	"strings"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func membershipKey(cid, id, mid string) string { return "membership:" + cid + ":" + id + ":" + mid }
func membershipValue(join bool) string {
	if join {
		return "in"
	}
	return "out"
}

// Remember the source of a membership mutation before the SDK publishes its
// event. The outbound lane checks both this mirror and current IM membership.
func (m *Manager) rememberMember(cid, id, mid string, join bool) error {
	return m.store.SetSyncState(membershipKey(cid, id, mid), membershipValue(join))
}

func (m *Manager) noteRosterChange(id, uid, mid string, join bool) {
	m.workspace.Lock()
	defer m.workspace.Unlock()
	m.workspace.invalidateRoster(id)
	m.updateRosterBot(id, uid, mid, join)
}

// The caller holds workspace.Lock. Publishing a complete roster must not
// invalidate the very snapshot that solo routing is about to read.
func (m *Manager) updateRosterBot(id, uid, mid string, join bool) {
	w := &m.workspace
	if mid == "" {
		return
	}
	if w.channels == nil {
		w.channels = map[string][]string{}
	}
	bots := slices.Clone(w.channels[id])
	if join && !slices.Contains(bots, mid) {
		bots = append(bots, mid)
	}
	if !join {
		bots = slices.DeleteFunc(bots, func(b string) bool { return b == mid })
		if w.creators[id] == mid {
			delete(w.creators, id)
		}
		m.invitedMu.Lock()
		delete(m.invitedBots, id+":"+uid)
		m.invitedMu.Unlock()
	}
	w.channels[id] = bots
}

func (m *Manager) pushMember(ctx context.Context, cid, id string, member c.Member, join bool) error {
	lock := m.channelLock(id)
	lock.Lock()
	defer lock.Unlock()
	mid := member.Actor.ID
	known, _, err := m.store.GetSyncState(membershipKey(cid, id, mid))
	if err != nil || known == membershipValue(join) {
		return err
	}
	lc := m.host.LocalClient()
	conv, err := lc.GetConversation(ctx, cid)
	if err != nil || conv.Kind != c.Channel || conv.Archived {
		return err
	}
	members, err := lc.ListMembers(ctx, cid)
	if err != nil || slices.ContainsFunc(members, func(v c.Member) bool { return v.Actor.ID == mid }) != join {
		return err
	}

	app := m.botAppByMemberOrBotID(mid)
	uid := strings.TrimPrefix(mid, "slack_")
	local := ""
	client, _ := m.channelClient(id)
	if app != nil {
		cfg := app.config()
		uid, local = cfg.SlackBotUserID, cfg.GianMemberID
		if !join {
			client = app.client
		}
	} else if uid == mid || !reSlackMemberID.MatchString(uid) {
		return nil
	}
	if _, private, err := m.privateState(ctx, cid, id, client); err != nil || !private {
		return err
	}
	var method string
	switch {
	case app != nil && !join:
		method = "conversations.leave"
		if !client.HasBotToken() {
			err = errors.New("paired bot token is required")
		} else {
			err = client.callJSON(ctx, method, client.botToken, map[string]any{"channel": id}, nil)
			var api *SlackAPIError
			if errors.As(err, &api) && api.Code == "not_in_channel" {
				err = nil
			}
		}
	case app != nil:
		method = "conversations.invite"
		if uid == "" {
			err = errors.New("missing Slack bot identity")
		} else {
			err = client.InviteToConversation(ctx, id, uid)
		}
	case join:
		method = "conversations.invite"
		err = m.asOwner(ctx, method, id, map[string]any{"users": uid})
	default:
		method = "conversations.kick"
		err = m.asOwner(ctx, method, id, map[string]any{"user": uid})
	}
	if m.managementResult(method, cid, err) != "" {
		return nil
	}
	m.noteRosterChange(id, uid, local, join)
	return m.rememberMember(cid, id, mid, join)
}

func (m *Manager) pullMember(ctx context.Context, ev SlackEvent) error {
	id, uid := ev.Channel, ev.User
	if m.store == nil || !isChannel(id) || uid == "" || uid == m.ownerSlackUserID() || uid == "USLACKBOT" {
		return nil
	}
	cid, ok, err := m.store.GianConvForSlack(id)
	if err != nil || !ok || !m.host.IsLocalConversation(cid) {
		return err
	}
	m.mu.RLock()
	primary := m.primaryBotUserID
	m.mu.RUnlock()
	if uid == primary {
		return nil
	}
	lock := m.channelLock(id)
	lock.Lock()
	defer lock.Unlock()
	client, _ := m.channelClient(id)
	if _, private, err := m.privateState(ctx, cid, id, client); err != nil || !private {
		return err
	}
	join := ev.Type == "member_joined_channel"
	actor := c.Actor{ID: "slack_" + uid, HostID: "slack", Kind: c.Human}
	local := ""
	for _, app := range m.botAppConfigs() {
		if uid == app.SlackBotUserID {
			local = app.GianMemberID
			actor = c.Actor{ID: local, HostID: m.host.LocalOwner().HostID, Kind: c.Bot}
			break
		}
	}
	if join && local == "" {
		if err = m.refreshDirectory(ctx, client); err != nil {
			return err
		}
		actor = m.sender(ev)
	}
	m.noteRosterChange(id, uid, local, join)
	lc := m.host.LocalClient()
	conv, err := lc.GetConversation(ctx, cid)
	if err != nil || conv.Kind != c.Channel || conv.Archived {
		return err
	}
	members, err := lc.ListMembers(ctx, cid)
	if err != nil {
		return err
	}
	present := slices.ContainsFunc(members, func(v c.Member) bool { return v.Actor.ID == actor.ID })
	if err = m.rememberMember(cid, id, actor.ID, join); err != nil || present == join {
		return err
	}
	if join {
		err = m.addMissingMembers(ctx, cid, members, []c.Actor{actor})
	} else {
		err = lc.RemoveMember(ctx, c.RemoveMemberCmd{OpID: newOpID("slack-leave"), Actor: m.host.LocalOwner(), ConversationID: cid, MemberID: actor.ID})
	}
	if err == nil {
		m.host.SlackChannelReady(ctx, conv)
	}
	return err
}
