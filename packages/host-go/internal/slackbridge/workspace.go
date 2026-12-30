package slackbridge

import (
	"context"
	"errors"
	"maps"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// A manager represents one workspace. Publish complete directory snapshots so
// live events never observe half a users.list pagination pass.
type workspaceState struct {
	sync.RWMutex
	directory   map[string]slackPerson
	expires     time.Time
	channels    map[string][]string
	public      map[string]bool
	creators    map[string]string
	rosters     map[string]channelRoster
	generation  map[string]uint64
	errCode     string
	syncing     bool
	lastSync    string
	synced      bool // a pass has finished since the bridge started
	catchUp     uint64
	reconciled  uint64
	solo        soloVerification
	soloRequest uint64
}
type slackPerson struct {
	MemberProfile
	verified             bool
	deleted              bool
	userID, botID, appID string
}
type slackUser struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	RealName string `json:"real_name"`
	IsBot    bool   `json:"is_bot"`
	Deleted  bool   `json:"deleted"`
	Profile  struct {
		AppID         string `json:"api_app_id"`
		BotID         string `json:"bot_id"`
		Display       string `json:"display_name"`
		Real          string `json:"real_name"`
		Image192      string `json:"image_192"`
		Image512      string `json:"image_512"`
		Image72       string `json:"image_72"`
		Image48       string `json:"image_48"`
		ImageOriginal string `json:"image_original"`
	} `json:"profile"`
}

type pageMetadata struct {
	Next string `json:"next_cursor"`
}

func firstText(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func slackProfileAvatarURL(values ...string) string {
	for _, v := range values {
		s := strings.TrimSpace(v)
		if s != "" && len(s) <= 2048 && isPublicHTTPSURL(s) {
			return s
		}
	}
	return ""
}

func (m *Manager) syncStatus() (bool, string, string) {
	m.workspace.RLock()
	defer m.workspace.RUnlock()
	return m.workspace.syncing, m.workspace.lastSync, m.workspace.errCode
}

// workspaceSynced reports whether the apps in each channel are known.
func (m *Manager) workspaceSynced() bool {
	m.workspace.RLock()
	defer m.workspace.RUnlock()
	return m.workspace.synced
}

func (m *Manager) requestSync() {
	select {
	case m.syncCh <- struct{}{}:
	default:
	}
}

func (m *Manager) runWorkspaceSync(ctx context.Context) {
	timer := time.NewTicker(5 * time.Minute)
	defer timer.Stop()
	m.requestSync()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		case <-m.syncCh:
		}
		if ctx.Err() != nil {
			return
		}
		m.workspace.Lock()
		m.workspace.syncing = true
		m.workspace.Unlock()
		pass, cancel := context.WithTimeout(ctx, 4*time.Minute)
		err := m.reconcile(pass)
		m.auditPrimary(pass)
		cancel()
		m.workspace.Lock()
		m.workspace.syncing = false
		m.workspace.synced = true
		m.workspace.lastSync = time.Now().UTC().Format(time.RFC3339Nano)
		m.workspace.errCode = ClassifyErrorCode(err)
		m.workspace.Unlock()
		if err != nil && ctx.Err() == nil {
			m.logger.Warn("Slack workspace sync incomplete", "code", ClassifyErrorCode(err))
		}
	}
}

func (m *Manager) refreshDirectory(ctx context.Context, client *SlackClient) error {
	m.workspace.RLock()
	fresh := time.Now().Before(m.workspace.expires)
	m.workspace.RUnlock()
	if fresh {
		return nil
	}
	people := make(map[string]slackPerson)
	q := url.Values{"limit": {"200"}}
	for {
		var page struct {
			Members  []slackUser  `json:"members"`
			Metadata pageMetadata `json:"response_metadata"`
		}
		if err := client.callGet(ctx, "users.list", client.botToken, q, &page); err != nil {
			return err
		}
		if page.Members == nil {
			return errors.New("missing Slack directory members")
		}
		for _, u := range page.Members {
			if u.ID == "" {
				continue
			}
			p := slackPerson{userID: u.ID, botID: u.Profile.BotID, appID: u.Profile.AppID, verified: true, deleted: u.Deleted}
			p.ID = "slack_" + u.ID
			p.Kind = c.Human
			if u.IsBot || p.botID != "" {
				p.Kind = c.Bot
			}
			p.Handle = u.Name
			p.DisplayName = firstText(u.Profile.Display, u.Profile.Real, u.RealName, u.Name, "Slack member")
			p.AvatarURL = slackProfileAvatarURL(u.Profile.Image192, u.Profile.Image512, u.Profile.Image72, u.Profile.Image48, u.Profile.ImageOriginal)
			people[u.ID] = p
			if p.botID != "" {
				people[p.botID] = p
			}
		}
		if page.Metadata.Next == "" {
			break
		}
		q.Set("cursor", page.Metadata.Next)
	}
	m.workspace.Lock()
	m.workspace.directory = people
	m.workspace.expires = time.Now().Add(10 * time.Minute)
	m.workspace.Unlock()
	// Socket-only bindings use the primary app's workspace directory.
	m.botAppsMu.Lock()
	for _, ba := range m.botAppsByBotID {
		if ba.client.HasBotToken() {
			continue
		}
		ba.mu.Lock()
		for _, person := range people {
			if person.appID != "" && person.appID == ba.cfg.SlackAppID && !person.deleted && person.Kind == c.Bot {
				ba.cfg.SlackBotUserID, ba.cfg.SlackBotID = person.userID, person.botID
				break
			}
		}
		ba.mu.Unlock()
	}
	m.rebuildBotAppIndexesLocked()
	m.botAppsMu.Unlock()
	if m.host != nil {
		members, _ := m.mentionDirectory()
		m.host.SetSlackDirectory(members)
		m.syncLocalBotAvatars(ctx)
	}
	return nil
}

// syncLocalBotAvatars performs one-way Slack -> Gian avatar propagation for local
// Gian bots bound to a Slack app. The host adapter enforces the no-overwrite rule
// so any avatar the user set in Gian is never replaced.
func (m *Manager) syncLocalBotAvatars(ctx context.Context) {
	if m.host == nil {
		return
	}
	apps := m.botAppConfigs()
	if len(apps) == 0 {
		return
	}
	m.workspace.RLock()
	updates := make(map[string]string, len(apps))
	for _, app := range apps {
		if app.BotID == "" {
			continue
		}
		var p slackPerson
		var ok bool
		if app.SlackBotUserID != "" {
			p, ok = m.workspace.directory[app.SlackBotUserID]
		}
		if (!ok || p.AvatarURL == "") && app.SlackBotID != "" {
			p, ok = m.workspace.directory[app.SlackBotID]
		}
		if ok && !p.deleted && p.AvatarURL != "" {
			updates[app.BotID] = p.AvatarURL
		}
	}
	m.workspace.RUnlock()
	for botID, avatarURL := range updates {
		m.host.SyncLocalBotSlackAvatar(ctx, botID, avatarURL)
	}
}

type channelRoster struct {
	users   map[string]bool
	expires time.Time
}

// Caller holds the workspace write lock.
func (w *workspaceState) invalidateRoster(id string) {
	if w.generation == nil {
		w.generation = make(map[string]uint64)
	}
	w.generation[id]++
	delete(w.rosters, id)
}

// A join or leave also invalidates any pagination already in flight.
func (m *Manager) channelUsers(ctx context.Context, id string, client *SlackClient) (map[string]bool, uint64) {
	w := &m.workspace
	w.RLock()
	entry, gen := w.rosters[id], w.generation[id]
	w.RUnlock()
	if time.Now().Before(entry.expires) {
		return entry.users, gen
	}
	users := map[string]bool{}
	q := url.Values{"channel": {id}, "limit": {"200"}}
	for {
		var page struct {
			Members  []string     `json:"members"`
			Metadata pageMetadata `json:"response_metadata"`
		}
		if err := client.callGet(ctx, "conversations.members", client.botToken, q, &page); err != nil || page.Members == nil {
			return nil, gen
		}
		for _, uid := range page.Members {
			if uid != "USLACKBOT" {
				users[uid] = true
			}
		}
		if page.Metadata.Next == "" {
			break
		}
		q.Set("cursor", page.Metadata.Next)
	}
	w.Lock()
	defer w.Unlock()
	if gen != w.generation[id] {
		return nil, gen
	}
	if w.rosters == nil {
		w.rosters = map[string]channelRoster{}
	}
	w.rosters[id] = channelRoster{users, time.Now().Add(time.Minute)}
	return users, gen
}

// SoloTarget never falls back to the additive IM mirror for mapped channels.
func (m *Manager) SoloTarget(ctx context.Context, msg c.Message) (string, bool) {
	id, mapped, err := m.store.SlackChannelForGian(msg.ConversationID)
	if err != nil {
		return "", true
	}
	if !mapped {
		return "", false
	}
	m.mu.RLock()
	enabled := m.cfg.Enabled
	m.mu.RUnlock()
	if !enabled || !isChannel(id) || msg.Sender.Kind != c.Human || strings.Contains(msg.Body, "<@") {
		return "", true
	}
	client, _ := m.channelClient(id)
	if client == nil || !client.HasBotToken() {
		return "", true
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	users, gen := m.channelUsers(ctx, id, client)
	if len(users) == 0 || m.refreshDirectory(ctx, client) != nil {
		return "", true
	}
	apps := m.botAppConfigs()
	owner := m.host.LocalOwner()
	w := &m.workspace
	w.RLock()
	defer w.RUnlock()
	if gen != w.generation[id] {
		return "", true
	}
	human := msg.Sender.ID == owner.ID
	var bot string
	for uid := range users {
		p := w.directory[uid]
		if !p.verified {
			return "", true
		}
		if p.Kind == c.Bot {
			if bot != "" {
				return "", true
			}
			bot = uid
		} else if p.ID == msg.Sender.ID {
			human = true
		}
	}
	if human && bot != "" {
		for _, app := range apps {
			if app.SlackBotUserID == bot {
				return app.GianMemberID, true
			}
		}
	}
	return "", true
}

func (m *Manager) channelClient(id string) (*SlackClient, string) {
	m.workspace.RLock()
	bots := m.workspace.channels[id]
	if len(bots) == 0 && m.workspace.creators[id] != "" {
		bots = []string{m.workspace.creators[id]}
	}
	m.workspace.RUnlock()
	for _, bot := range bots {
		if app := m.botAppByMemberOrBotID(bot); app != nil && app.client.HasBotToken() {
			return app.client, TokenKindBotAppPrefix + bot
		}
	}
	return m.primaryClient(), TokenKindBot
}

func (m *Manager) mentionDirectory() ([]MemberProfile, []BotAppConfig) {
	members, apps := m.allMembers(), m.botAppConfigs()
	local := map[string]bool{}
	for _, a := range apps {
		local[a.SlackBotUserID] = true
	}
	if id := m.ownerSlackUserID(); id != "" {
		local[id] = true
		apps = append(apps, BotAppConfig{GianMemberID: m.host.LocalOwner().ID, SlackBotUserID: id})
	}
	m.workspace.RLock()
	for id, p := range m.workspace.directory {
		if id != p.userID || local[id] || p.deleted {
			continue
		}
		members = append(members, p.MemberProfile)
		if strings.HasPrefix(id, "U") || strings.HasPrefix(id, "W") {
			apps = append(apps, BotAppConfig{GianMemberID: p.ID, SlackBotUserID: id, DisplayName: p.DisplayName})
		}
	}
	m.workspace.RUnlock()
	sort.SliceStable(apps, func(i, j int) bool { return apps[i].GianMemberID < apps[j].GianMemberID })
	return members, apps
}

func (m *Manager) sender(ev SlackEvent) c.Actor {
	ownerSlackID := m.ownerSlackUserID()
	if ownerSlackID != "" && ev.User == ownerSlackID && ev.User != "USLACKBOT" && ev.Subtype != "bot_message" {
		return m.host.LocalOwner()
	}
	automated := ev.User == "USLACKBOT" || ev.Subtype == "bot_message" || ev.BotID != "" || ev.AppID != "" || ev.BotProfile.Name != ""
	for _, app := range m.botAppConfigs() {
		if (ev.User != "" && ev.User == app.SlackBotUserID) || (ev.BotID != "" && ev.BotID == app.SlackBotID) {
			return c.Actor{Kind: c.Bot, ID: app.GianMemberID, HostID: m.host.LocalOwner().HostID}
		}
	}
	m.workspace.RLock()
	p, ok := m.workspace.directory[ev.User]
	if !ok {
		p, ok = m.workspace.directory[ev.BotID]
	}
	m.workspace.RUnlock()
	if !ok {
		p.ID = "slack_" + firstText(ev.User, ev.BotID)
		p.Kind = c.Human
		if automated {
			p.Kind = c.Bot
		}
		p.DisplayName = firstText(ev.BotProfile.Name, ev.Username, "Slack member")
		p.Handle = ev.Username
		p.userID = firstText(ev.User, ev.BotID)
		p.botID = ev.BotID
		m.workspace.Lock()
		if m.workspace.directory == nil {
			m.workspace.directory = map[string]slackPerson{}
		}
		if _, exists := m.workspace.directory[p.userID]; !exists {
			m.workspace.directory[p.userID] = p
		}
		m.workspace.Unlock()
		members, _ := m.mentionDirectory()
		m.host.SetSlackDirectory(members)
	}
	actor := p.Actor()
	if automated {
		actor.Kind = c.Bot
	}
	actor.HostID = "slack"
	return actor
}

func (m *Manager) reconcile(ctx context.Context) error {
	m.workspace.RLock()
	generation := m.workspace.catchUp
	m.workspace.RUnlock()
	err := m.syncTimelines(ctx)
	m.workspace.Lock()
	m.workspace.reconciled = generation
	m.workspace.Unlock()
	return errors.Join(err, m.replayInbound(ctx))
}

func (m *Manager) syncTimelines(ctx context.Context) error {
	if m.host.LocalClient() == nil {
		return errors.New("local IM unavailable")
	}
	apps := m.botAppConfigs()
	owner := m.ownerSlackUserID()
	for _, app := range apps {
		if app.SlackBotToken == "" && app.SlackAppToken != "" {
			if primary := m.primaryClient(); primary.HasBotToken() {
				if err := m.refreshDirectory(ctx, primary); err != nil {
					return err
				}
			}
			continue
		}
		if app.SlackBotUserID == "" || (owner != "" && app.SlackDMChannelID == "" && app.SlackAppToken != "") {
			m.initBotApps(ctx)
			break
		}
	}
	apps = m.botAppConfigs()
	sort.Slice(apps, func(i, j int) bool { return apps[i].BotID < apps[j].BotID })
	// Snapshot existing bindings before listing. A room created during a
	// paginated pass cannot be treated as a departure.
	previous, err := m.store.ListChannelMaps()
	if err != nil {
		return err
	}
	m.workspace.RLock()
	before := maps.Clone(m.workspace.generation)
	m.workspace.RUnlock()
	listed := map[string]bool{}
	channels := map[string][]string{}
	details := map[string]SlackChannel{}
	var failures []error
	var directoryErr error
	for _, app := range apps {
		ba := m.botAppByMemberOrBotID(app.BotID)
		if ba == nil || !ba.client.HasBotToken() {
			continue
		}
		directoryErr = m.refreshDirectory(ctx, ba.client)
		list, err := ba.client.listChannels(ctx, "users.conversations")
		if err != nil {
			failures = append(failures, err)
			continue
		}
		listed[app.GianMemberID] = true
		for _, ch := range list {
			if ch.IsMPIM || !isChannel(ch.ID) {
				continue
			}
			channels[ch.ID] = append(channels[ch.ID], app.GianMemberID)
			details[ch.ID] = ch
		}
	}
	m.workspace.Lock()
	m.workspace.channels = maps.Clone(channels)
	m.workspace.public = map[string]bool{}
	for id, ch := range details {
		m.workspace.public[id] = !ch.IsPrivate
	}
	for id := range channels {
		delete(m.workspace.creators, id)
	}
	m.workspace.Unlock()
	members, _ := m.mentionDirectory()
	m.host.SetSlackDirectory(members)
	m.syncLocalBotAvatars(ctx)
	// Native DMs are not returned by users.conversations. Only the
	// configured app can read its DM; never enumerate arbitrary IMs.
	for _, app := range apps {
		id := app.SlackDMChannelID
		if owner == "" || !strings.HasPrefix(id, "D") {
			continue
		}
		ba := m.botAppByDMChannel(id)
		if ba == nil || ba.config().BotID != app.BotID || !ba.client.HasBotToken() {
			continue
		}
		if err := m.backfill(ctx, ba.client, id); err != nil {
			failures = append(failures, err)
		}
	}
	for id := range channels {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		ch := details[id]
		convID, mapped, err := m.store.GianConvForSlack(id)
		if err == nil && !mapped && !ch.Archived {
			// A users.conversations listing can predate a leave. Only the
			// complete roster below may set current membership.
			convID, err = m.bindChannel(ctx, id, firstText(ch.Name, id), nil)
		}
		if err == nil && convID != "" && m.host.IsLocalConversation(convID) {
			err = m.scanChannel(ctx, convID, ch)
		} else if err == nil {
			continue
		}
		if ch.Archived {
			if err != nil {
				failures = append(failures, err)
			}
			continue
		}
		if err == nil && convID != "" {
			client, _ := m.channelClient(id)
			err = m.backfill(ctx, client, id)
			// History needs its original senders, including bots that have since left.
			m.workspace.Lock()
			m.workspace.invalidateRoster(id)
			m.workspace.Unlock()
			if directoryErr == nil {
				err = errors.Join(err, m.syncRemoteBots(ctx, client, id, convID))
			}
		}
		if err != nil {
			failures = append(failures, err)
		}
	}
	// When the last bot leaves, conversations.members may no longer be
	// readable. Only a complete successful listing by that bot is evidence.
	for _, mapping := range previous {
		id, cid := mapping.SlackChannelID, mapping.GianConvID
		if !isChannel(id) || len(channels[id]) != 0 || !m.host.IsLocalConversation(cid) {
			continue
		}
		s, private, err := m.channelState(cid, id)
		if err != nil || !private || s.Archived {
			continue
		}
		m.workspace.RLock()
		current := before[id] == m.workspace.generation[id]
		m.workspace.RUnlock()
		if !current {
			continue
		}
		for _, app := range apps {
			if !listed[app.GianMemberID] || app.SlackBotUserID == "" {
				continue
			}
			known, _, err := m.store.GetSyncState(membershipKey(cid, id, app.GianMemberID))
			if err == nil && known == "in" {
				if err = m.pullMember(ctx, SlackEvent{Type: "member_left_channel", Channel: id, User: app.SlackBotUserID}); err != nil {
					failures = append(failures, err)
				}
			}
		}
	}
	// Explicit mappings may be visible only to the primary app.
	if primary := m.primaryClient(); primary.HasBotToken() {
		maps, err := m.store.ListChannelMaps()
		if err != nil {
			failures = append(failures, err)
		}
		for _, mapping := range maps {
			id := mapping.SlackChannelID
			dm := owner != "" && strings.HasPrefix(id, "D") && m.botAppByDMChannel(id) == nil
			if (!isChannel(id) && !dm) || len(channels[id]) != 0 || !m.host.IsLocalConversation(mapping.GianConvID) {
				continue
			}
			conv, err := m.host.LocalClient().GetConversation(ctx, mapping.GianConvID)
			if err == nil && dm && conv.Kind == c.DM && !conv.Archived {
				err = m.backfill(ctx, primary, id)
			} else if err == nil && !dm && conv.Kind == c.Channel {
				ch, infoErr := primary.channelInfo(ctx, id)
				err = infoErr
				if err == nil {
					err = m.scanChannel(ctx, conv.ID, ch)
				}
				if err == nil && !ch.Archived {
					err = m.backfill(ctx, primary, id)
					if ch.IsPrivate && !ch.IsMPIM {
						m.workspace.Lock()
						m.workspace.invalidateRoster(id)
						m.workspace.Unlock()
						err = errors.Join(err, m.refreshDirectory(ctx, primary), m.syncRemoteBots(ctx, primary, id, conv.ID))
					}
				}
			}
			if err != nil {
				failures = append(failures, err)
			}
		}
	}
	return errors.Join(append(failures, directoryErr)...)
}

func (m *Manager) syncRemoteBots(ctx context.Context, client *SlackClient, id, cid string) error {
	users, generation := m.channelUsers(ctx, id, client)
	if users == nil {
		return errors.New("incomplete Slack channel roster")
	}
	lock := m.channelLock(id)
	lock.Lock()
	defer lock.Unlock()
	if current, ok, err := m.store.GianConvForSlack(id); err != nil || !ok || current != cid {
		return err
	}
	m.mu.RLock()
	local := map[string]bool{m.primaryBotUserID: true, m.primaryBotID: true, m.cfg.OwnerSlackUserID: true}
	m.mu.RUnlock()
	bindings := map[string]BotAppConfig{}
	for _, app := range m.botAppConfigs() {
		if app.SlackBotUserID != "" {
			bindings[app.GianMemberID] = app
		}
		local[app.SlackBotUserID] = true
		local[app.SlackBotID] = true
	}
	delete(local, "")
	_, private, err := m.channelState(cid, id)
	if err != nil {
		return err
	}
	w := &m.workspace
	w.RLock()
	private = private && !w.public[id]
	if generation != w.generation[id] {
		w.RUnlock()
		return nil
	}
	wanted := make(map[string]bool)
	var actors []c.Actor
	for mid, app := range bindings {
		if users[app.SlackBotUserID] {
			wanted[mid] = true
			actors = append(actors, c.Actor{Kind: c.Bot, ID: mid, HostID: m.host.LocalOwner().HostID})
		}
	}
	for uid := range users {
		p := w.directory[uid]
		if local[uid] || local[p.botID] || p.deleted {
			continue
		}
		if !p.verified {
			// Never drop a live sender just because users.list is behind.
			wanted["slack_"+uid] = true
			continue
		}
		if private || p.Kind == c.Bot {
			wanted[p.ID] = true
			actors = append(actors, c.Actor{Kind: p.Kind, ID: p.ID, HostID: "slack"})
		}
	}
	w.RUnlock()
	lc := m.host.LocalClient()
	conv, err := lc.GetConversation(ctx, cid)
	if err != nil || conv.Archived || conv.Kind != c.Channel {
		return err
	}
	members, err := lc.ListMembers(ctx, cid)
	if err != nil {
		return err
	}
	for _, member := range members {
		mid := member.Actor.ID
		app, bound := bindings[mid]
		remote := member.HostID == "slack" && strings.HasPrefix(mid, "slack_")
		if (private && bound || remote && (private || member.Actor.Kind == c.Bot)) && !wanted[mid] {
			if err := m.rememberMember(cid, id, mid, false); err != nil {
				return err
			}
			if bound {
				m.workspace.Lock()
				m.updateRosterBot(id, app.SlackBotUserID, mid, false)
				m.workspace.Unlock()
			}
			if err := lc.RemoveMember(ctx, c.RemoveMemberCmd{OpID: newOpID("slack-leave"), Actor: m.host.LocalOwner(), ConversationID: cid, MemberID: member.Actor.ID}); err != nil {
				return err
			}
		}
	}
	if private {
		for mid, app := range bindings {
			if wanted[mid] {
				if err := m.rememberMember(cid, id, mid, true); err != nil {
					return err
				}
				m.workspace.Lock()
				m.updateRosterBot(id, app.SlackBotUserID, mid, true)
				m.workspace.Unlock()
			}
		}
	}
	if err := m.addMissingMembers(ctx, cid, members, actors); err != nil {
		return err
	}
	m.host.SlackChannelReady(ctx, conv)
	return nil
}

func isChannel(id string) bool { return strings.HasPrefix(id, "C") || strings.HasPrefix(id, "G") }

func (m *Manager) bindChannel(ctx context.Context, id, name string, bots []string) (string, error) {
	m.bindingMu.Lock()
	defer m.bindingMu.Unlock()
	lock := m.channelLock(id)
	lock.Lock()
	defer lock.Unlock()
	lc := m.host.LocalClient()
	if lc == nil {
		return "", errors.New("local IM unavailable")
	}
	if paused, err := m.store.paused(id); err != nil || paused {
		return "", err
	}
	cid, ok, err := m.store.GianConvForSlack(id)
	if err != nil {
		return "", err
	}
	if !ok {
		conv, err := lc.CreateConversation(ctx, c.CreateConversationCmd{OpID: "slack-channel-" + id, Actor: m.host.LocalOwner(), CompanyID: m.host.LocalCompanyID(), Kind: c.Channel, Name: name})
		if err != nil {
			return "", err
		}
		cid = conv.ID
		if err = m.store.SetChannelMap(cid, id); err != nil {
			return "", err
		}
	}
	conv, err := lc.GetConversation(ctx, cid)
	if err != nil || conv.Kind != c.Channel || conv.Archived {
		return "", err
	}
	actors := make([]c.Actor, 0, len(bots))
	for _, bot := range bots {
		actors = append(actors, c.Actor{Kind: c.Bot, ID: bot, HostID: m.host.LocalOwner().HostID})
	}
	if err = m.ensureMembers(ctx, cid, actors); err != nil {
		return "", err
	}
	m.host.SlackChannelReady(ctx, conv)
	return cid, nil
}

func (m *Manager) ensureMembers(ctx context.Context, cid string, actors []c.Actor) error {
	members, err := m.host.LocalClient().ListMembers(ctx, cid)
	if err != nil {
		return err
	}
	return m.addMissingMembers(ctx, cid, members, actors)
}

func (m *Manager) addMissingMembers(ctx context.Context, cid string, members []c.Member, actors []c.Actor) error {
	lc := m.host.LocalClient()
	seen := map[string]bool{}
	for _, member := range members {
		seen[member.Actor.ID] = true
	}
	for _, actor := range actors {
		if seen[actor.ID] {
			continue
		}
		if id, ok, err := m.store.SlackChannelForGian(cid); err != nil {
			return err
		} else if ok && isChannel(id) {
			if err = m.rememberMember(cid, id, actor.ID, true); err != nil {
				return err
			}
		}
		err := lc.UpsertMember(ctx, c.UpsertMemberCmd{OpID: newOpID("slack-member"), Actor: m.host.LocalOwner(), ConversationID: cid, Member: c.Member{Actor: actor, HostID: actor.HostID, Role: c.Participant}})
		if err != nil {
			return err
		}
		seen[actor.ID] = true
	}
	return nil
}

func (m *Manager) readTimeline(ctx context.Context, client *SlackClient, id, root, watermark string) ([]SlackEvent, error) {
	method := "conversations.history"
	q := url.Values{"channel": {id}, "limit": {"100"}}
	if root != "" {
		method = "conversations.replies"
		q.Set("ts", root)
	} else if !isChannel(id) && watermark != "" {
		q.Set("oldest", watermark)
	}
	token := client.botToken
	var messages []SlackEvent
	seen := map[string]bool{}
	since, _ := parseSlackTS(watermark)
	scanned := 0
	for {
		var page struct {
			Messages []SlackEvent `json:"messages"`
			Metadata pageMetadata `json:"response_metadata"`
			More     bool         `json:"has_more"`
		}
		err := client.callGet(ctx, method, token, q, &page)
		if err != nil && root != "" && isSlackUserTokenFallbackError(err) && m.primaryClient().HasUserToken() && token == client.botToken {
			token = m.primaryClient().userToken
			continue
		}
		if err != nil {
			return nil, err
		}
		if page.Messages == nil || (page.More && page.Metadata.Next == "") {
			return nil, errors.New("incomplete Slack history page")
		}
		for _, ev := range page.Messages {
			ts, ok := parseSlackTS(ev.TS)
			if !ok {
				return nil, errors.New("invalid Slack history timestamp")
			}
			// Retain the existing recent channel window for thread repair.
			// Beyond it, page only as far as the last complete scan.
			if root == "" {
				scanned++
				if !ts.After(since) {
					if scanned > 100 {
						return messages, nil
					}
					if !isChannel(id) || ev.ReplyCount == 0 {
						continue
					}
				}
			}
			messages = append(messages, ev)
			if root == "" && watermark == "" && scanned == 100 {
				return messages, nil
			}
		}
		if page.Metadata.Next == "" {
			break
		}
		if seen[page.Metadata.Next] {
			return nil, errors.New("repeated Slack history cursor")
		}
		seen[page.Metadata.Next] = true
		q.Set("cursor", page.Metadata.Next)
	}
	return messages, nil
}

func (m *Manager) backfill(ctx context.Context, client *SlackClient, id string) error {
	lane := m.channelLock("inbound:" + id)
	lane.Lock()
	defer lane.Unlock()
	key := "inbound-history:" + id
	watermark, _, err := m.store.GetSyncState(key)
	if err != nil {
		return err
	}
	if watermark == "" && !isChannel(id) {
		// On upgrade, start at the last known DM message. For a new
		// binding never import an entire pre-bridge DM. Pin the floor
		// before fetching so a failed first read cannot move it forward.
		err := m.store.db.QueryRowContext(ctx, `SELECT COALESCE((SELECT slack_ts FROM message_map
			WHERE slack_channel_id=? AND slack_ts GLOB '[0-9]*'
			ORDER BY CAST(slack_ts AS REAL) DESC LIMIT 1),?)`, id,
			slackSeconds(m.clock.Now().Add(-5*time.Minute))).Scan(&watermark)
		if err != nil {
			return err
		}
		if err := m.store.SetSyncState(key, watermark); err != nil {
			return err
		}
	}
	timeline, err := m.readTimeline(ctx, client, id, "", watermark)
	if err != nil {
		return err
	}
	var failures []error
	newest, _ := parseSlackTS(watermark)
	next := watermark
	for _, root := range timeline {
		if ts, _ := parseSlackTS(root.TS); ts.After(newest) {
			next, newest = root.TS, ts
		}
		if root.ReplyCount < 1 || root.TS == "" {
			continue
		}
		replies, err := m.readTimeline(ctx, client, id, root.TS, "")
		if err != nil {
			failures = append(failures, err)
		}
		timeline = append(timeline, replies...)
	}
	// Slack returns history newest first, but replies oldest first. Import in
	// timestamp order so parent mappings exist before their children.
	sort.SliceStable(timeline, func(i, j int) bool {
		ti, oki := parseSlackTS(timeline[i].TS)
		tj, okj := parseSlackTS(timeline[j].TS)
		if oki && okj && !ti.Equal(tj) {
			return ti.Before(tj)
		}
		a, _, _ := strings.Cut(timeline[i].TS, ".")
		b, _, _ := strings.Cut(timeline[j].TS, ".")
		if len(a) != len(b) {
			return len(a) < len(b)
		}
		return timeline[i].TS < timeline[j].TS
	})
	for _, ev := range timeline {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		ev.Channel = id
		ev.history = true
		if supportedMessage(ev.Subtype) {
			if err := m.handleSlackMessageCreated(ctx, ev); err != nil {
				return errors.Join(append(failures, err)...)
			}
		}
	}
	if err := errors.Join(failures...); err != nil {
		return err
	}
	if next == "" {
		next = "0" // Empty channel, not a first import on the next scan.
	}
	if next == watermark {
		return nil
	}
	return m.store.SetSyncState(key, next)
}

// parseSlackTS converts a Slack message timestamp ("<seconds>[.<fraction>]")
// into a UTC time.Time preserving sub-second precision.
func parseSlackTS(ts string) (time.Time, bool) {
	raw := strings.TrimSpace(ts)
	if raw == "" {
		return time.Time{}, false
	}
	secStr, fracStr, _ := strings.Cut(raw, ".")
	sec, err := strconv.ParseInt(secStr, 10, 64)
	if err != nil || sec <= 0 {
		return time.Time{}, false
	}
	var nsec int64
	if fracStr != "" {
		for i := 0; i < len(fracStr); i++ {
			if fracStr[i] < '0' || fracStr[i] > '9' {
				return time.Time{}, false
			}
		}
		if len(fracStr) > 9 {
			fracStr = fracStr[:9]
		} else if len(fracStr) < 9 {
			fracStr += strings.Repeat("0", 9-len(fracStr))
		}
		n, err := strconv.ParseInt(fracStr, 10, 64)
		if err != nil {
			return time.Time{}, false
		}
		nsec = n
	}
	return time.Unix(sec, nsec).UTC(), true
}

// Preserve historical mentions without executing old requests on first import.
func staleHistory(ts string) bool {
	t, ok := parseSlackTS(ts)
	return !ok || time.Since(t) > 5*time.Minute
}

func supportedMessage(subtype string) bool {
	switch subtype {
	case "", "file_share", "thread_broadcast", "bot_message":
		return true
	}
	return false
}
