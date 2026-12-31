package storage

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strings"
)

// AttentionLookupRef identifies one Inbox occurrence for attention:lookup reconciliation (P2-5).
type AttentionLookupRef struct {
	ID         string
	Generation int
}

// AttentionControlItem matches packages/shared/src/attention.ts AttentionControlItem verbatim.
type AttentionControlItem struct {
	ID         string `json:"id"`
	Generation int    `json:"generation"`
	Revision   int    `json:"revision"`
	Read       bool   `json:"read"`
	Terminal   bool   `json:"terminal"`
}

// BadgeSession mirrors packages/shared/src/messages-badge.ts BadgeSession verbatim (P2-4).
type BadgeSession struct {
	ID                 string
	Archived           int
	Type               string
	Status             string
	Unread             int
	QuietForOwner      *bool
	CreatedByActorKind *string
}

// BadgeBot mirrors packages/shared/src/messages-badge.ts BadgeBot verbatim (P2-4).
type BadgeBot struct {
	SessionID string
	Paused    bool
	Activity  string
	OpenAsks  int
}

func isListedBadgeSession(s BadgeSession) bool {
	return s.Archived == 0 && s.Type != "manager"
}

func isQuietBadgeSession(s BadgeSession) bool {
	if s.QuietForOwner != nil {
		return *s.QuietForOwner
	}
	return s.CreatedByActorKind != nil && *s.CreatedByActorKind == "internal_session"
}

func isUnreadDoneBadgeSession(s BadgeSession) bool {
	return isListedBadgeSession(s) && !isQuietBadgeSession(s) && s.Status == "done" && s.Unread == 1
}

func isNeedsYouBadgeSession(s BadgeSession) bool {
	return isListedBadgeSession(s) && !isQuietBadgeSession(s) && s.Status == "pending"
}

func badgeBotAsks(b BadgeBot) bool {
	return !b.Paused && b.Activity != "paused" && b.OpenAsks > 0
}

// BadgeConversation is a conversation of the IM with its unread messages, each in one of the three
// numbers only: BadgeConversation in packages/shared/src/messages-badge.ts.
type BadgeConversation struct {
	Direct   int    `json:"direct"`
	Mentions int    `json:"mentions"`
	Replies  int    `json:"replies"`
	Level    string `json:"level"` // "all", "mentions", "none", or "" when nothing was chosen
	SlackOff bool   `json:"slackOff"`
	// InThreads says how many of them don't show in the conversation itself.
	InThreads int `json:"-"`
	// Default is the level that the settings amount to here, for a conversation without its own.
	Default string `json:"-"`
}

// Count is conversationBadge in packages/shared/src/messages-badge.ts. Both read the table in
// packages/shared/test/fixtures/messages-badge.json.
func (c BadgeConversation) Count() int {
	if c.Level == "none" || c.SlackOff && c.Level == "" {
		return 0
	}
	return max(0, c.Direct) + max(0, c.Mentions) + max(0, c.Replies)
}

// ComputeMessagesBadgeCount implements packages/shared/src/messages-badge.ts
// messagesBadgeCount(sessions, bots, conversations) verbatim (P2-4).
func ComputeMessagesBadgeCount(sessions []BadgeSession, bots []BadgeBot, conversations ...BadgeConversation) int {
	unread := 0
	for _, c := range conversations {
		unread += c.Count()
	}
	needsYou := make(map[string]struct{})
	byID := make(map[string]BadgeSession, len(sessions))
	for _, s := range sessions {
		byID[s.ID] = s
		if isUnreadDoneBadgeSession(s) {
			unread++
		}
		if isNeedsYouBadgeSession(s) {
			needsYou[s.ID] = struct{}{}
		}
	}
	for _, b := range bots {
		if b.SessionID == "" {
			continue
		}
		chat, ok := byID[b.SessionID]
		if ok && chat.Archived == 0 && (badgeBotAsks(b) || !isQuietBadgeSession(chat) && chat.Status == "pending") {
			needsYou[chat.ID] = struct{}{}
		}
	}
	return len(needsYou) + unread
}

var (
	validInboxSourceKinds = map[string]struct{}{
		"session.question":      {},
		"session.approval":      {},
		"system.repair":         {},
		"system.pairing":        {},
		"product.update":        {},
		"schedule.confirmation": {},
	}
	validInboxStatuses = map[string]struct{}{
		"pending":   {},
		"resolved":  {},
		"rejected":  {},
		"cancelled": {},
		"expired":   {},
	}
	validInboxActions = map[string]struct{}{
		"open":         {},
		"answer":       {},
		"cancel":       {},
		"approve":      {},
		"reject":       {},
		"skip_version": {},
		"retry":        {},
	}
	validInboxApprovalCategories = map[string]struct{}{
		"command":    {},
		"permission": {},
		"browser":    {},
		"plan":       {},
		"schedule":   {},
	}
	validInboxRepairScopes = map[string]struct{}{
		"account":  {},
		"runtime":  {},
		"schedule": {},
	}
	validInboxUpdateProducts = map[string]struct{}{
		"gian":        {},
		"integration": {},
	}
	validInboxUpdatePhases = map[string]struct{}{
		"available":  {},
		"downloaded": {},
		"failed":     {},
	}
	validInboxUnavailableReasons = map[string]struct{}{
		"missing": {},
		"revoked": {},
		"unknown": {},
	}
)

// ValidateInboxItemPublic strictly enforces packages/shared/src/inbox.ts
// isInboxItemPublic, isInboxTarget, and isInboxDisplay invariants (P1-3).
func ValidateInboxItemPublic(item InboxItemPublic) error {
	if item.ID == "" {
		return fmt.Errorf("%w: inbox item id is required", ErrInvalid)
	}
	if _, ok := validInboxSourceKinds[item.SourceKind]; !ok {
		return fmt.Errorf("%w: invalid inbox source_kind %q", ErrInvalid, item.SourceKind)
	}
	if _, ok := validInboxStatuses[item.Status]; !ok {
		return fmt.Errorf("%w: invalid inbox status %q", ErrInvalid, item.Status)
	}
	if item.Generation < 1 {
		return fmt.Errorf("%w: inbox generation must be >= 1", ErrInvalid)
	}
	if item.Revision < 1 {
		return fmt.Errorf("%w: inbox revision must be >= 1", ErrInvalid)
	}
	for _, act := range item.Actions {
		if _, ok := validInboxActions[act]; !ok {
			return fmt.Errorf("%w: invalid inbox action %q", ErrInvalid, act)
		}
	}
	if err := ValidateInboxTarget(item.Target); err != nil {
		return err
	}
	// P2-3: Match packages/shared/src/inbox.ts isInboxItemPublic verbatim: validate
	// source_kind, target, and display independently without requiring display.kind == source_kind.
	if _, err := ValidateInboxDisplay(item.Display); err != nil {
		return err
	}
	return nil
}

// ValidateInboxTarget validates an InboxTarget discriminated union JSON payload (P1-3).
func ValidateInboxTarget(raw json.RawMessage) error {
	obj, err := parseStrictJSONObject(raw)
	if err != nil {
		return fmt.Errorf("%w: inbox target must be a JSON object", ErrInvalid)
	}
	typ, ok := jsonStringField(obj, "type")
	if !ok {
		return fmt.Errorf("%w: inbox target missing string type", ErrInvalid)
	}
	switch typ {
	case "session":
		if sid, ok := jsonStringField(obj, "session_id"); !ok || sid == "" {
			return fmt.Errorf("%w: session target requires non-empty session_id", ErrInvalid)
		}
		if !jsonNullOrIntegerField(obj, "turn") {
			return fmt.Errorf("%w: session target turn must be integer or null", ErrInvalid)
		}
		if !jsonNullOrStringField(obj, "interaction_id") {
			return fmt.Errorf("%w: session target interaction_id must be string or null", ErrInvalid)
		}
		return nil
	case "system_repair":
		repair, ok := jsonStringField(obj, "repair")
		if !ok {
			return fmt.Errorf("%w: system_repair target missing repair", ErrInvalid)
		}
		if _, ok := validInboxRepairScopes[repair]; !ok {
			return fmt.Errorf("%w: invalid system_repair target repair %q", ErrInvalid, repair)
		}
		if sub, ok := jsonStringField(obj, "subject_id"); !ok || sub == "" {
			return fmt.Errorf("%w: system_repair target requires non-empty subject_id", ErrInvalid)
		}
		return nil
	case "pairing":
		if reqID, ok := jsonStringField(obj, "request_id"); !ok || reqID == "" {
			return fmt.Errorf("%w: pairing target requires non-empty request_id", ErrInvalid)
		}
		return nil
	case "update":
		prod, ok := jsonStringField(obj, "product")
		if !ok {
			return fmt.Errorf("%w: update target missing product", ErrInvalid)
		}
		if _, ok := validInboxUpdateProducts[prod]; !ok {
			return fmt.Errorf("%w: invalid update target product %q", ErrInvalid, prod)
		}
		for _, k := range []string{"target_id", "version", "channel"} {
			if v, ok := jsonStringField(obj, k); !ok || v == "" {
				return fmt.Errorf("%w: update target requires non-empty %s", ErrInvalid, k)
			}
		}
		return nil
	case "schedule_confirmation":
		if cid, ok := jsonStringField(obj, "confirmation_id"); !ok || cid == "" {
			return fmt.Errorf("%w: schedule_confirmation target requires non-empty confirmation_id", ErrInvalid)
		}
		return nil
	case "unavailable":
		reason, ok := jsonStringField(obj, "reason")
		if !ok {
			return fmt.Errorf("%w: unavailable target missing reason", ErrInvalid)
		}
		if _, ok := validInboxUnavailableReasons[reason]; !ok {
			return fmt.Errorf("%w: invalid unavailable target reason %q", ErrInvalid, reason)
		}
		return nil
	default:
		return fmt.Errorf("%w: unsupported inbox target type %q", ErrInvalid, typ)
	}
}

// ValidateInboxDisplay validates an InboxDisplay discriminated union JSON payload (P1-3).
func ValidateInboxDisplay(raw json.RawMessage) (string, error) {
	obj, err := parseStrictJSONObject(raw)
	if err != nil {
		return "", fmt.Errorf("%w: inbox display must be a JSON object", ErrInvalid)
	}
	kind, ok := jsonStringField(obj, "kind")
	if !ok {
		return "", fmt.Errorf("%w: inbox display missing string kind", ErrInvalid)
	}
	switch kind {
	case "session.question":
		if iid, ok := jsonStringField(obj, "interaction_id"); !ok || iid == "" {
			return "", fmt.Errorf("%w: session.question display requires non-empty interaction_id", ErrInvalid)
		}
		return kind, nil
	case "session.approval":
		if iid, ok := jsonStringField(obj, "interaction_id"); !ok || iid == "" {
			return "", fmt.Errorf("%w: session.approval display requires non-empty interaction_id", ErrInvalid)
		}
		cat, ok := jsonStringField(obj, "category")
		if !ok {
			return "", fmt.Errorf("%w: session.approval display missing category", ErrInvalid)
		}
		if _, ok := validInboxApprovalCategories[cat]; !ok {
			return "", fmt.Errorf("%w: invalid session.approval category %q", ErrInvalid, cat)
		}
		return kind, nil
	case "system.repair":
		scope, ok := jsonStringField(obj, "scope")
		if !ok {
			return "", fmt.Errorf("%w: system.repair display missing scope", ErrInvalid)
		}
		if _, ok := validInboxRepairScopes[scope]; !ok {
			return "", fmt.Errorf("%w: invalid system.repair scope %q", ErrInvalid, scope)
		}
		subjectID, ok := jsonStringField(obj, "subject_id")
		if !ok || subjectID == "" {
			return "", fmt.Errorf("%w: system.repair display requires non-empty subject_id", ErrInvalid)
		}
		if entryRaw, hasEntry := obj["entry"]; hasEntry {
			if scope != "account" {
				return "", fmt.Errorf("%w: system.repair entry only permitted for scope=account", ErrInvalid)
			}
			entryObj, err := parseStrictJSONObject(entryRaw)
			if err != nil {
				return "", fmt.Errorf("%w: system.repair entry must be an object", ErrInvalid)
			}
			ek, ok := jsonStringField(entryObj, "kind")
			if !ok || (ek != "agent_login" && ek != "agent_settings") {
				return "", fmt.Errorf("%w: invalid system.repair entry kind", ErrInvalid)
			}
			aid, ok := jsonStringField(entryObj, "agent_id")
			if !ok || aid != subjectID {
				return "", fmt.Errorf("%w: system.repair entry agent_id must equal subject_id", ErrInvalid)
			}
		}
		return kind, nil
	case "system.pairing":
		if reqID, ok := jsonStringField(obj, "request_id"); !ok || reqID == "" {
			return "", fmt.Errorf("%w: system.pairing display requires non-empty request_id", ErrInvalid)
		}
		return kind, nil
	case "product.update":
		prod, ok := jsonStringField(obj, "product")
		if !ok {
			return "", fmt.Errorf("%w: product.update display missing product", ErrInvalid)
		}
		if _, ok := validInboxUpdateProducts[prod]; !ok {
			return "", fmt.Errorf("%w: invalid product.update product %q", ErrInvalid, prod)
		}
		for _, k := range []string{"target_id", "version", "channel"} {
			if v, ok := jsonStringField(obj, k); !ok || v == "" {
				return "", fmt.Errorf("%w: product.update display requires non-empty %s", ErrInvalid, k)
			}
		}
		phase, ok := jsonStringField(obj, "phase")
		if !ok {
			return "", fmt.Errorf("%w: product.update display missing phase", ErrInvalid)
		}
		if _, ok := validInboxUpdatePhases[phase]; !ok {
			return "", fmt.Errorf("%w: invalid product.update phase %q", ErrInvalid, phase)
		}
		if !jsonNullOrStringField(obj, "skipped_version") {
			return "", fmt.Errorf("%w: product.update display skipped_version must be string or null", ErrInvalid)
		}
		return kind, nil
	case "schedule.confirmation":
		if cid, ok := jsonStringField(obj, "confirmation_id"); !ok || cid == "" {
			return "", fmt.Errorf("%w: schedule.confirmation display requires non-empty confirmation_id", ErrInvalid)
		}
		if csid, ok := jsonStringField(obj, "control_session_id"); !ok || csid == "" {
			return "", fmt.Errorf("%w: schedule.confirmation display requires non-empty control_session_id", ErrInvalid)
		}
		return kind, nil
	default:
		return "", fmt.Errorf("%w: unsupported inbox display kind %q", ErrInvalid, kind)
	}
}

func parseStrictJSONObject(raw json.RawMessage) (map[string]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, fmt.Errorf("not a JSON object")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return nil, fmt.Errorf("invalid JSON object")
	}
	return obj, nil
}

func jsonStringField(obj map[string]json.RawMessage, key string) (string, bool) {
	raw, ok := obj[key]
	if !ok {
		return "", false
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", false
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return "", false
	}
	return s, true
}

func jsonNullOrStringField(obj map[string]json.RawMessage, key string) bool {
	raw, ok := obj[key]
	if !ok {
		return false
	}
	trimmed := bytes.TrimSpace(raw)
	if bytes.Equal(trimmed, []byte("null")) {
		return true
	}
	_, isStr := jsonStringField(obj, key)
	return isStr
}

func jsonNullOrIntegerField(obj map[string]json.RawMessage, key string) bool {
	raw, ok := obj[key]
	if !ok {
		return false
	}
	trimmed := bytes.TrimSpace(raw)
	if bytes.Equal(trimmed, []byte("null")) {
		return true
	}
	if len(trimmed) == 0 || (trimmed[0] != '-' && (trimmed[0] < '0' || trimmed[0] > '9')) {
		return false
	}
	if strings.ContainsAny(string(trimmed), ".eE") {
		var f float64
		if err := json.Unmarshal(trimmed, &f); err != nil {
			return false
		}
		return !math.IsNaN(f) && !math.IsInf(f, 0) && math.Trunc(f) == f
	}
	var n int64
	return json.Unmarshal(trimmed, &n) == nil
}
