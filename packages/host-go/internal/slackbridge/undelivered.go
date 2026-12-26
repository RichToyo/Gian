package slackbridge

import (
	"errors"
	"sort"
	"strings"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

const (
	// The status names this many conversations with lost messages, and counts the others.
	shownUndelivered = 5
	maxUndelivered   = 50
)

// Why a message never reached Slack, for the one line that tells the owner.
// The other reasons are the stable error codes of ClassifyErrorCode.
const (
	reasonArchived   = "channel_archived"
	reasonNotAllowed = "not_allowed"
	reasonTooLong    = "message_too_long"
	reasonFiles      = "files" // the text arrived, its files didn't
	reasonBadFile    = "bad_file"
	reasonNoApp      = "no_app"
)

func undeliveredReason(err error) string {
	var api *SlackAPIError
	if errors.As(err, &api) {
		code := strings.ToLower(strings.TrimSpace(api.Code))
		switch {
		case code == "is_archived":
			return reasonArchived
		case code == "msg_too_long", code == "msg_blocks_too_long":
			return reasonTooLong
		case strings.HasPrefix(code, "restricted_action"), code == "posting_to_channel_denied":
			return reasonNotAllowed
		}
	}
	var attachment *attachmentError
	if errors.As(err, &attachment) {
		return reasonBadFile
	}
	if errors.Is(err, errNoSlackApp) {
		return reasonNoApp
	}
	return ClassifyErrorCode(err)
}

// UndeliveredReply names a conversation with messages that never reached Slack.
type UndeliveredReply struct {
	GianConvID string `json:"gianConvId"`
	Name       string `json:"name,omitempty"`
	Kind       string `json:"kind,omitempty"`
	// Deleted is set when the conversation is no longer there to open.
	Deleted bool   `json:"deleted,omitempty"`
	At      string `json:"at"` // when the last one was given up
	Reason  string `json:"reason"`
	Count   int    `json:"count"`
}

// noteUndelivered shows in the bridge's status that a message didn't reach
// Slack, until the owner syncs or a day has passed.
func (m *Manager) noteUndelivered(conversationID, reason, code string) {
	if err := m.addUndelivered(conversationID, reason, code); err != nil {
		m.logger.Warn("slackbridge undelivered message not recorded", "error", SanitizeError(err))
	}
	m.mu.RLock()
	enabled := m.cfg.Enabled
	m.mu.RUnlock()
	m.emitStatusChangeAsync("bridge", "", liveConnStatus{}, true, enabled)
}

func (m *Manager) addUndelivered(conversationID, reason, code string) error {
	m.undeliveredMu.Lock()
	defer m.undeliveredMu.Unlock()
	now := m.clock.Now()
	// An unreadable record is replaced: the new message matters more.
	u, _ := m.store.loadUndelivered()
	next := []undeliveredReply{{ConversationID: conversationID, At: now.UnixMilli(), Reason: reason, Count: 1}}
	for _, r := range u.Replies {
		switch {
		case !undeliveredShown(r.At, now):
		case r.ConversationID == conversationID:
			next[0].Count += r.Count
		default:
			next = append(next, r)
		}
	}
	next = next[:min(len(next), maxUndelivered)]
	return m.store.saveUndelivered(undelivered{At: now.UnixMilli(), Code: code, Replies: next})
}

func (m *Manager) clearUndelivered() {
	m.undeliveredMu.Lock()
	defer m.undeliveredMu.Unlock()
	if err := m.store.saveUndelivered(undelivered{}); err != nil {
		m.logger.Warn("slackbridge undelivered message not cleared", "error", SanitizeError(err))
	}
}

func undeliveredShown(at int64, now time.Time) bool {
	return now.Sub(time.UnixMilli(at)) < outboundMaxAge
}

// undeliveredStatus returns the conversations with lost messages, newest
// first, and how many more there are. For a record of an earlier version, which
// doesn't know where the message was written, it returns the error code instead.
func (m *Manager) undeliveredStatus(conversations map[string]c.Conversation, listed bool, bots []BotStatus) (shown []UndeliveredReply, more int, code string) {
	m.undeliveredMu.Lock()
	u, err := m.store.loadUndelivered()
	m.undeliveredMu.Unlock()
	now := m.clock.Now()
	if err != nil || !undeliveredShown(u.At, now) {
		return nil, 0, ""
	}
	if len(u.Replies) == 0 {
		return nil, 0, u.Code
	}
	sort.SliceStable(u.Replies, func(i, j int) bool { return u.Replies[i].At > u.Replies[j].At })
	for _, r := range u.Replies {
		if !undeliveredShown(r.At, now) {
			continue
		}
		if len(shown) == shownUndelivered {
			more++
			continue
		}
		item := UndeliveredReply{GianConvID: r.ConversationID, At: time.UnixMilli(r.At).UTC().Format(time.RFC3339), Reason: r.Reason, Count: r.Count}
		if conv, ok := conversations[r.ConversationID]; ok {
			item.Name, item.Kind = conv.Name, string(conv.Kind)
		} else {
			item.Deleted = listed
		}
		if item.Name == "" {
			for _, bot := range bots {
				if bot.GianConvID == r.ConversationID {
					item.Name = bot.DisplayName
				}
			}
		}
		shown = append(shown, item)
	}
	return shown, more, ""
}
