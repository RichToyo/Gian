package slackbridge

import (
	"context"
	"errors"
	"strings"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// DefaultThinkingTTL is the safety auto-clear timeout so a thinking indicator
// can never remain stuck indefinitely if a bot fails to reply or emit done.
const DefaultThinkingTTL = 5 * time.Minute

const (
	thinkingModeAssistantStatus = "assistant_status"
	thinkingModeReaction        = "reaction"

	defaultAssistantStatus = "is thinking..."
)

var defaultAssistantLoadingMessages = []string{
	"Thinking...",
	"Working on it...",
	"Putting the reply together...",
}

type thinkingKey struct {
	GianConvID  string
	ThreadScope string
	BotMemberID string
}

type thinkingEntry struct {
	Mode           string // "assistant_status" or "reaction"
	SlackChannelID string
	SlackTS        string
	SlackThreadTS  string
	EmojiName      string
	StatusText     string
	BotMemberID    string
	StartedAt      time.Time
	cancelTimer    *time.Timer
	gen            uint64
	isRootMsg      bool
}

type ownerMsgScopeKey struct {
	GianConvID  string
	ThreadScope string
}

type ownerSlackMsg struct {
	SlackChannelID string
	SlackTS        string
	SlackThreadTS  string
	GianMsgID      string
	UpdatedAt      time.Time
}

type convMetaCacheEntry struct {
	Kind        c.ConversationKind
	DMPeerBotID string
}

// SetThinkingTTL overrides the safety auto-clear timer duration (primarily for unit tests).
func (m *Manager) SetThinkingTTL(d time.Duration) {
	m.thinkingMu.Lock()
	m.thinkingTTL = d
	m.thinkingMu.Unlock()
}

func (m *Manager) thinkingTTLDuration() time.Duration {
	m.thinkingMu.Lock()
	d := m.thinkingTTL
	m.thinkingMu.Unlock()
	if d <= 0 {
		return DefaultThinkingTTL
	}
	return d
}

func (m *Manager) thinkingEmoji() string {
	m.mu.RLock()
	raw := m.cfg.ThinkingEmoji
	m.mu.RUnlock()
	v := NormalizeThinkingEmoji(raw)
	if v == "off" || v == "none" {
		return ""
	}
	return v
}

func (m *Manager) doneEmoji() string {
	m.mu.RLock()
	raw := m.cfg.DoneEmoji
	m.mu.RUnlock()
	v := NormalizeDoneEmoji(raw)
	if v == "off" || v == "none" {
		return ""
	}
	return v
}

func (m *Manager) slackClientForBot(botMemberID string) *SlackClient {
	if ba := m.botAppByMemberOrBotID(botMemberID); ba != nil && ba.client != nil && ba.client.HasBotToken() {
		return ba.client
	}
	return m.primaryClient()
}

func (m *Manager) stopAllThinkingTimers() {
	m.thinkingMu.Lock()
	defer m.thinkingMu.Unlock()
	for k, entry := range m.thinkingActive {
		if entry.cancelTimer != nil {
			entry.cancelTimer.Stop()
		}
		delete(m.thinkingActive, k)
	}
}

func (m *Manager) recordLatestOwnerMessage(convID, msgID, rootID, slackChannelID, slackTS, slackThreadTS string) {
	if convID == "" || slackChannelID == "" || slackTS == "" {
		return
	}
	rec := ownerSlackMsg{
		SlackChannelID: slackChannelID,
		SlackTS:        slackTS,
		SlackThreadTS:  slackThreadTS,
		GianMsgID:      msgID,
		UpdatedAt:      time.Now(),
	}
	threadScope := rootID
	if threadScope == "" {
		threadScope = msgID
	}

	m.thinkingMu.Lock()
	if threadScope != "" {
		m.latestOwnerMsgs[ownerMsgScopeKey{GianConvID: convID, ThreadScope: threadScope}] = rec
	}
	m.latestOwnerMsgs[ownerMsgScopeKey{GianConvID: convID, ThreadScope: ""}] = rec
	m.thinkingMu.Unlock()
}

func (m *Manager) latestOwnerMessage(convID, rootID string) (ownerSlackMsg, bool) {
	if convID == "" {
		return ownerSlackMsg{}, false
	}
	m.thinkingMu.Lock()
	defer m.thinkingMu.Unlock()
	if rootID != "" {
		if msg, ok := m.latestOwnerMsgs[ownerMsgScopeKey{GianConvID: convID, ThreadScope: rootID}]; ok {
			return msg, true
		}
	}
	msg, ok := m.latestOwnerMsgs[ownerMsgScopeKey{GianConvID: convID, ThreadScope: ""}]
	return msg, ok
}

func (m *Manager) resolveConvMeta(ctx context.Context, convID string) (convMetaCacheEntry, bool) {
	if convID == "" {
		return convMetaCacheEntry{}, false
	}
	m.thinkingMu.Lock()
	cached, ok := m.convMetaCache[convID]
	m.thinkingMu.Unlock()
	if ok {
		return cached, true
	}

	lc := m.host.LocalClient()
	if lc == nil {
		return convMetaCacheEntry{}, false
	}
	conv, err := lc.GetConversation(ctx, convID)
	if err != nil {
		return convMetaCacheEntry{}, false
	}
	entry := convMetaCacheEntry{Kind: conv.Kind}
	if conv.Kind == c.DM {
		entry.DMPeerBotID = m.dmPeerBotID(ctx, convID)
	}
	m.thinkingMu.Lock()
	m.convMetaCache[convID] = entry
	m.thinkingMu.Unlock()
	return entry, true
}

func (m *Manager) dmPeerBotID(ctx context.Context, convID string) string {
	lc := m.host.LocalClient()
	if lc == nil {
		return ""
	}
	members, err := lc.ListMembers(ctx, convID)
	if err != nil {
		return ""
	}
	ownerID := m.host.LocalOwner().ID
	for _, mem := range members {
		if mem.Actor.ID == "" || mem.Actor.ID == ownerID {
			continue
		}
		if mem.Actor.Kind == c.Bot {
			return mem.Actor.ID
		}
		if _, isLocal := m.host.LookupLocalBot(mem.Actor.ID); isLocal {
			return mem.Actor.ID
		}
		if mem.Actor.Kind == "" {
			return mem.Actor.ID
		}
	}
	return ""
}

func (m *Manager) resolveTargetBotsForOwnerMessage(ctx context.Context, convID, slackChannelID string, mentions []c.Actor) []string {
	if ba := m.botAppByDMChannel(slackChannelID); ba != nil && ba.cfg.GianMemberID != "" {
		return []string{ba.cfg.GianMemberID}
	}

	meta, ok := m.resolveConvMeta(ctx, convID)
	if !ok {
		return nil
	}
	if meta.Kind == c.DM {
		if meta.DMPeerBotID != "" {
			return []string{meta.DMPeerBotID}
		}
		return nil
	}

	if len(mentions) == 0 {
		return nil
	}
	ownerID := m.host.LocalOwner().ID
	seen := make(map[string]struct{}, len(mentions))
	targets := make([]string, 0, len(mentions))
	for _, actor := range mentions {
		if actor.ID == "" || actor.ID == ownerID {
			continue
		}
		isBot := actor.Kind == c.Bot
		if !isBot {
			if _, ok := m.host.LookupLocalBot(actor.ID); ok {
				isBot = true
			}
		}
		if !isBot {
			continue
		}
		memberID := m.canonicalLocalBotMemberID(actor.ID)
		if _, dup := seen[memberID]; dup {
			continue
		}
		seen[memberID] = struct{}{}
		targets = append(targets, memberID)
	}
	return targets
}

// onOwnerMessageMirrored records the owner message as the latest owner message for its scope
// and immediately triggers thinking indicators for target bots (Trigger A).
func (m *Manager) onOwnerMessageMirrored(ctx context.Context, convID, msgID, rootID, slackChannelID, slackTS, slackThreadTS string, mentions []c.Actor) {
	m.recordLatestOwnerMessage(convID, msgID, rootID, slackChannelID, slackTS, slackThreadTS)
	if m.thinkingEmoji() == "" {
		return
	}
	targets := m.resolveTargetBotsForOwnerMessage(ctx, convID, slackChannelID, mentions)
	if len(targets) == 0 {
		return
	}
	threadScope := rootID
	isRoot := false
	if threadScope == "" {
		threadScope = msgID
		isRoot = true
	}
	for _, botMemberID := range targets {
		m.startThinking(ctx, convID, threadScope, botMemberID, slackChannelID, slackTS, slackThreadTS, "", isRoot)
	}
}

func (m *Manager) startThinking(ctx context.Context, convID, threadScope, botMemberID, slackChannelID, slackTS, slackThreadTS, statusLabel string, isRootMsg bool) {
	if m.thinkingEmoji() == "" || convID == "" || botMemberID == "" || slackChannelID == "" || slackTS == "" {
		return
	}
	botMemberID = m.canonicalLocalBotMemberID(botMemberID)
	effectiveThreadTS := strings.TrimSpace(slackThreadTS)
	if effectiveThreadTS == "" {
		effectiveThreadTS = strings.TrimSpace(slackTS)
	}
	trimmedLabel := strings.TrimSpace(statusLabel)
	statusText := trimmedLabel
	if statusText == "" {
		statusText = defaultAssistantStatus
	}

	ba := m.botAppByMemberOrBotID(botMemberID)
	hasNativeBotApp := ba != nil && ba.client != nil && ba.client.HasBotToken()

	key := thinkingKey{
		GianConvID:  convID,
		ThreadScope: threadScope,
		BotMemberID: botMemberID,
	}
	ttl := m.thinkingTTLDuration()

	var staleEntry *thinkingEntry
	m.thinkingMu.Lock()
	for k, existing := range m.thinkingActive {
		if k.GianConvID == convID && k.BotMemberID == botMemberID &&
			existing.SlackChannelID == slackChannelID && existing.SlackTS == slackTS {
			if existing.cancelTimer != nil {
				existing.cancelTimer.Stop()
			}
			m.thinkingGen++
			gen := m.thinkingGen
			existing.gen = gen
			existing.StartedAt = time.Now()
			keyCopy := k
			existing.cancelTimer = time.AfterFunc(ttl, func() {
				m.expireThinking(keyCopy, gen)
			})
			updateStatus := false
			targetThreadTS := existing.SlackThreadTS
			if targetThreadTS == "" {
				targetThreadTS = effectiveThreadTS
			}
			if existing.Mode == thinkingModeAssistantStatus && trimmedLabel != "" && trimmedLabel != existing.StatusText {
				existing.StatusText = trimmedLabel
				updateStatus = true
			}
			m.thinkingMu.Unlock()
			if updateStatus && hasNativeBotApp && targetThreadTS != "" {
				if err := ba.client.SetAssistantThreadStatus(ctx, existing.SlackChannelID, targetThreadTS, trimmedLabel, defaultAssistantLoadingMessages); err != nil {
					m.logger.Warn("update slack assistant thread status failed", "bot", botMemberID, "channel", existing.SlackChannelID, "error", SanitizeError(err))
				}
			}
			return
		}
	}

	if existing, ok := m.thinkingActive[key]; ok {
		if existing.cancelTimer != nil {
			existing.cancelTimer.Stop()
		}
		staleCopy := *existing
		staleEntry = &staleCopy
		delete(m.thinkingActive, key)
	}
	m.thinkingMu.Unlock()

	if staleEntry != nil {
		m.clearThinkingIndicator(ctx, staleEntry)
	}

	mode := thinkingModeReaction
	actualEmoji := ""
	activeStatus := ""

	if hasNativeBotApp && effectiveThreadTS != "" {
		if err := ba.client.SetAssistantThreadStatus(ctx, slackChannelID, effectiveThreadTS, statusText, defaultAssistantLoadingMessages); err == nil {
			mode = thinkingModeAssistantStatus
			activeStatus = statusText
		} else {
			m.logger.Debug("assistant.threads.setStatus failed, falling back to reaction", "bot", botMemberID, "error", SanitizeError(err))
		}
	}

	if m.thinkingEmoji() != "" {
		var err error
		actualEmoji, err = m.addThinkingReaction(ctx, botMemberID, slackChannelID, slackTS)
		if err != nil {
			m.logger.Warn("add thinking reaction failed", "bot", botMemberID, "channel", slackChannelID, "error", SanitizeError(err))
			if mode == thinkingModeReaction {
				return
			}
		} else if actualEmoji == "" && mode == thinkingModeReaction {
			return
		}
	}

	m.thinkingMu.Lock()
	if prev, ok := m.thinkingActive[key]; ok && prev.cancelTimer != nil {
		prev.cancelTimer.Stop()
	}
	m.thinkingGen++
	gen := m.thinkingGen
	entry := &thinkingEntry{
		Mode:           mode,
		SlackChannelID: slackChannelID,
		SlackTS:        slackTS,
		SlackThreadTS:  effectiveThreadTS,
		EmojiName:      actualEmoji,
		StatusText:     activeStatus,
		BotMemberID:    botMemberID,
		StartedAt:      time.Now(),
		gen:            gen,
		isRootMsg:      isRootMsg,
	}
	entry.cancelTimer = time.AfterFunc(ttl, func() {
		m.expireThinking(key, gen)
	})
	m.thinkingActive[key] = entry
	m.thinkingMu.Unlock()
}

func (m *Manager) addThinkingReaction(ctx context.Context, botMemberID, slackChannelID, slackTS string) (string, error) {
	emoji := m.thinkingEmoji()
	if emoji == "" {
		return "", nil
	}
	client := m.slackClientForBot(botMemberID)
	if !client.HasBotToken() {
		return "", errors.New("no slack bot client available")
	}
	err := client.AddReaction(ctx, slackChannelID, slackTS, emoji, false)
	if err != nil {
		var apiErr *SlackAPIError
		if errors.As(err, &apiErr) && apiErr.Code == "not_in_channel" {
			if ba := m.botAppByMemberOrBotID(botMemberID); ba != nil && ba.cfg.SlackBotUserID != "" {
				m.ensureBotInvited(ctx, slackChannelID, ba.cfg.SlackBotUserID)
				err = client.AddReaction(ctx, slackChannelID, slackTS, emoji, false)
			}
		}
	}
	if err != nil {
		var apiErr *SlackAPIError
		if errors.As(err, &apiErr) && apiErr.Code == "invalid_name" && emoji != DefaultFallbackThinkingEmoji {
			fallbackErr := client.AddReaction(ctx, slackChannelID, slackTS, DefaultFallbackThinkingEmoji, false)
			if fallbackErr != nil {
				return "", fallbackErr
			}
			return DefaultFallbackThinkingEmoji, nil
		}
		return "", err
	}
	return emoji, nil
}

func (m *Manager) clearThinkingIndicator(ctx context.Context, entry *thinkingEntry) {
	if entry == nil || entry.SlackChannelID == "" {
		return
	}
	if entry.Mode == thinkingModeAssistantStatus {
		threadTS := entry.SlackThreadTS
		if threadTS == "" {
			threadTS = entry.SlackTS
		}
		if threadTS != "" {
			if client := m.slackClientForBot(entry.BotMemberID); client.HasBotToken() {
				if err := client.SetAssistantThreadStatus(ctx, entry.SlackChannelID, threadTS, "", nil); err != nil {
					m.logger.Warn("clear slack assistant thread status failed", "bot", entry.BotMemberID, "error", SanitizeError(err))
				}
			}
		}
		if entry.EmojiName != "" {
			m.removeThinkingReaction(ctx, entry)
		}
		return
	}
	m.removeThinkingReaction(ctx, entry)
}

func (m *Manager) removeThinkingReaction(ctx context.Context, entry *thinkingEntry) {
	if entry == nil || entry.SlackChannelID == "" || entry.SlackTS == "" || entry.EmojiName == "" {
		return
	}
	client := m.slackClientForBot(entry.BotMemberID)
	if !client.HasBotToken() {
		return
	}
	if err := client.RemoveReaction(ctx, entry.SlackChannelID, entry.SlackTS, entry.EmojiName, false); err != nil {
		m.logger.Warn("remove thinking reaction failed", "bot", entry.BotMemberID, "emoji", entry.EmojiName, "error", SanitizeError(err))
	}
}

func (m *Manager) addDoneReaction(ctx context.Context, entry *thinkingEntry) {
	emoji := m.doneEmoji()
	if emoji == "" || entry == nil || entry.SlackChannelID == "" || entry.SlackTS == "" {
		return
	}
	client := m.slackClientForBot(entry.BotMemberID)
	if !client.HasBotToken() {
		return
	}
	err := client.AddReaction(ctx, entry.SlackChannelID, entry.SlackTS, emoji, false)
	if err != nil {
		var apiErr *SlackAPIError
		if errors.As(err, &apiErr) && apiErr.Code == "not_in_channel" {
			if ba := m.botAppByMemberOrBotID(entry.BotMemberID); ba != nil && ba.cfg.SlackBotUserID != "" {
				m.ensureBotInvited(ctx, entry.SlackChannelID, ba.cfg.SlackBotUserID)
				err = client.AddReaction(ctx, entry.SlackChannelID, entry.SlackTS, emoji, false)
			}
		}
	}
	if err != nil {
		m.logger.Warn("add done reaction failed", "bot", entry.BotMemberID, "emoji", emoji, "error", SanitizeError(err))
	}
}

func (m *Manager) stopThinking(ctx context.Context, convID, rootID, botMemberID string, markDone bool) {
	if convID == "" || botMemberID == "" {
		return
	}
	botMemberID = m.canonicalLocalBotMemberID(botMemberID)

	var toRemove []*thinkingEntry
	m.thinkingMu.Lock()
	if rootID != "" {
		for _, scope := range []string{rootID, ""} {
			k := thinkingKey{GianConvID: convID, ThreadScope: scope, BotMemberID: botMemberID}
			if entry, ok := m.thinkingActive[k]; ok {
				if entry.cancelTimer != nil {
					entry.cancelTimer.Stop()
				}
				toRemove = append(toRemove, entry)
				delete(m.thinkingActive, k)
			}
		}
	} else {
		latestMsgID := ""
		if latest, ok := m.latestOwnerMsgs[ownerMsgScopeKey{GianConvID: convID, ThreadScope: ""}]; ok {
			latestMsgID = latest.GianMsgID
		}
		for k, entry := range m.thinkingActive {
			if k.GianConvID != convID || k.BotMemberID != botMemberID {
				continue
			}
			if k.ThreadScope == "" || entry.isRootMsg || (latestMsgID != "" && k.ThreadScope == latestMsgID) {
				if entry.cancelTimer != nil {
					entry.cancelTimer.Stop()
				}
				toRemove = append(toRemove, entry)
				delete(m.thinkingActive, k)
			}
		}
	}
	m.thinkingMu.Unlock()

	for _, entry := range toRemove {
		m.clearThinkingIndicator(ctx, entry)
		if markDone {
			m.addDoneReaction(ctx, entry)
		}
	}
}

func (m *Manager) expireThinking(k thinkingKey, gen uint64) {
	m.thinkingMu.Lock()
	entry, ok := m.thinkingActive[k]
	if !ok || entry.gen != gen {
		m.thinkingMu.Unlock()
		return
	}
	delete(m.thinkingActive, k)
	m.thinkingMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// TTL timeout clears thinking indicator WITHOUT adding :white_check_mark:.
	m.clearThinkingIndicator(ctx, entry)
}

// HandleWorkingStatus processes a local gian-host bot receipt / working-status event
// (Trigger B) to start, update, or clear Slack thinking indicators.
func (m *Manager) HandleWorkingStatus(ctx context.Context, ev WorkingStatusEvent) {
	convID := strings.TrimSpace(ev.ConversationID)
	if convID == "" || !m.host.IsLocalConversation(convID) {
		return
	}
	botID := strings.TrimSpace(ev.LocalBotID)
	if botID == "" {
		botID = strings.TrimSpace(ev.BotMemberID)
	}
	if botID == "" {
		return
	}
	botMemberID := m.canonicalLocalBotMemberID(botID)
	if botMemberID == m.host.LocalOwner().ID {
		return
	}
	rootID := strings.TrimSpace(ev.RootID)
	phase := strings.ToLower(strings.TrimSpace(ev.Phase))

	switch phase {
	case "picked_up", "thinking", "working", "delegating", "needs_you":
		if m.thinkingEmoji() == "" {
			return
		}
		target, ok := m.resolveThinkingTargetMessage(convID, ev.MessageID, rootID)
		if !ok {
			return
		}
		label := defaultAssistantStatus
		switch phase {
		case "working":
			label = "is working..."
		case "delegating":
			label = "is delegating..."
		case "needs_you":
			label = "is waiting for your input..."
		}
		threadScope := rootID
		isRoot := false
		if threadScope == "" {
			threadScope = target.GianMsgID
			isRoot = true
		}
		m.startThinking(ctx, convID, threadScope, botMemberID, target.SlackChannelID, target.SlackTS, target.SlackThreadTS, label, isRoot)
	case "done":
		m.stopThinking(ctx, convID, rootID, botMemberID, true)
	case "failed":
		// Failed bot turns clear thinking indicators WITHOUT adding a completion checkmark.
		m.stopThinking(ctx, convID, rootID, botMemberID, false)
	}
}

func (m *Manager) resolveThinkingTargetMessage(convID, msgID, rootID string) (ownerSlackMsg, bool) {
	if msgID != "" {
		if mapping, ok, err := m.store.GetMessageByGianID(msgID); err == nil && ok && !mapping.Deleted {
			return ownerSlackMsg{
				SlackChannelID: mapping.SlackChannelID,
				SlackTS:        mapping.SlackTS,
				SlackThreadTS:  mapping.SlackThreadTS,
				GianMsgID:      mapping.GianMsgID,
			}, true
		}
	}
	return m.latestOwnerMessage(convID, rootID)
}

func (m *Manager) isManagedThinkingReaction(slackChannelID, slackTS, reactionName string) bool {
	rx := strings.Trim(strings.TrimSpace(reactionName), ":")
	if rx == "" {
		return false
	}
	if te := m.thinkingEmoji(); te != "" && strings.EqualFold(rx, te) {
		return true
	}
	m.thinkingMu.Lock()
	defer m.thinkingMu.Unlock()
	for _, entry := range m.thinkingActive {
		if entry.SlackChannelID == slackChannelID && entry.SlackTS == slackTS && strings.EqualFold(entry.EmojiName, rx) {
			return true
		}
	}
	return false
}
