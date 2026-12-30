// Package pafront arbitrates one short-lived System 1 grant per new PA request.
// It installs no tools, issues no regular MCP credentials and starts no sessions.
package pafront

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

type Mode string

const (
	Role               = "pa_front"
	ModeAck       Mode = "ack"
	ModeAnswer    Mode = "answer"
	RespondMethod      = "pa_front_respond"
	LookupLimit        = 4000
)

var (
	ErrDenied      = errors.New("PERMISSION_DENIED")
	ErrLate        = errors.New("too_late")
	ErrIneligible  = errors.New("ineligible")
	ErrLookupLimit = errors.New("lookup limit reached; hand off to System 2")
	ErrInvalid     = errors.New("invalid front response")
)

var reads = []string{
	"pa.status", "pa.search", "pa.memory.read", "pa.memory.list",
	"im.messages.read", "im.messages.search", "im.conversations.list",
	"schedule.list", "schedule.get",
}

// FrontGrants is for discovery only. The grant checks both method and kind at call time.
func FrontGrants(mode Mode) []string {
	switch mode {
	case ModeAck:
		return []string{RespondMethod}
	default:
		return nil
	}
}

type Input struct {
	Text                                        string
	HasAttachments, OpenQuestion, AwaitingReply bool
}

func ShouldBypassAnswer(m Input) bool {
	text := strings.TrimSpace(m.Text)
	return m.HasAttachments || m.OpenQuestion || m.AwaitingReply ||
		!utf8.ValidString(m.Text) || utf8.RuneCountInString(m.Text) > 1500 ||
		strings.HasPrefix(text, "/") || strings.EqualFold(text, "stop") ||
		strings.Contains(text, "```") || strings.Contains(text, "~~~")
}

// Scope must come from a fresh local IM read, including the Slack mapping.
// Assistant is the local IM actor resolved for Request.BotID, not the PA database ID.
// An empty SlackID means a verified absence of a link; read errors must propagate.
type Scope struct {
	Local              bool
	HostID, OwnerID    string
	Assistant          contract.Actor
	Conversation       contract.Conversation
	Members            []contract.Member
	SlackID, OwnerDMID string
	SlackSolo          bool
}

func CheckScope(r parequest.Request, s Scope) bool {
	return checkScope(r, s, false)
}

// A provisional slot may await remote proof. Both launch and posting require it.
func checkScope(r parequest.Request, s Scope, preflight bool) bool {
	c, bot := s.Conversation, s.Assistant
	if !r.Owner || r.Remote || !s.Local || c.Archived || c.ID != r.ConversationID ||
		(c.Kind != contract.DM && c.Kind != contract.Channel) || len(s.Members) != 2 ||
		bot.Kind != contract.Bot || bot.HostID != s.HostID {
		return false
	}
	for _, id := range []string{r.BotID, c.ID, s.HostID, s.OwnerID, bot.ID} {
		if strings.TrimSpace(id) == "" {
			return false
		}
	}
	if c.Kind == contract.Channel && c.Discoverable {
		return false
	}
	if s.SlackID != "" {
		if c.Kind == contract.DM {
			if strings.TrimSpace(s.SlackID) == "" || s.SlackID != s.OwnerDMID {
				return false
			}
		} else if (!preflight && !s.SlackSolo) || !(strings.HasPrefix(s.SlackID, "C") || strings.HasPrefix(s.SlackID, "G")) {
			return false
		}
	}
	human, assistant := s.Members[0], s.Members[1]
	if human.Actor.Kind != contract.Human {
		human, assistant = assistant, human
	}
	return human.Actor.Kind == contract.Human && human.Actor.ID == s.OwnerID &&
		assistant.Actor == bot && assistant.HostID == s.HostID
}

type Response struct {
	Kind   string `json:"kind"`
	Text   string `json:"text,omitempty"`
	Reason string `json:"reason,omitempty"`
	Brief  string `json:"brief,omitempty"`
}

func (r Response) validate(mode Mode) error {
	limit := 280
	switch {
	case mode == ModeAck && r.Kind == "ack":
	case mode == ModeAnswer && r.Kind == "answer":
		limit = 1500
	case mode == ModeAnswer && r.Kind == "handoff":
		if r.Text != "" || !utf8.ValidString(r.Brief) || utf8.RuneCountInString(r.Brief) > 1000 ||
			!slices.Contains([]string{"needs_work", "needs_change", "unsure", "sensitive", "owner_asked"}, r.Reason) {
			return ErrInvalid
		}
		return nil
	default:
		return ErrDenied
	}
	if r.Reason != "" || r.Brief != "" || strings.TrimSpace(r.Text) == "" ||
		!utf8.ValidString(r.Text) || utf8.RuneCountInString(r.Text) > limit {
		return ErrInvalid
	}
	return nil
}

// LimitJSON keeps small results intact. A partial document is data, never a
// purported object. Budget the serialized envelope, including JSON and HTML escapes.
func LimitJSON(raw json.RawMessage) (json.RawMessage, error) {
	if !utf8.Valid(raw) || !json.Valid(raw) {
		return nil, errors.New("invalid lookup result")
	}
	if utf8.RuneCount(raw) <= LookupLimit {
		return raw, nil
	}
	prefix := []rune(string(raw[:min(len(raw), LookupLimit*utf8.UTFMax)]))[:LookupLimit]
	preview := func(n int) []byte {
		b, _ := json.Marshal(struct {
			Truncated bool   `json:"truncated"`
			Preview   string `json:"preview"`
		}{true, string(prefix[:n])})
		return b
	}
	lo, hi := 0, len(prefix)
	for lo+1 < hi {
		mid := (lo + hi) / 2
		if utf8.RuneCount(preview(mid)) <= LookupLimit {
			lo = mid
		} else {
			hi = mid
		}
	}
	return preview(lo), nil
}
