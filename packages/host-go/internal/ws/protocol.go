package ws

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const (
	// MaxBufferedBytes is the strict 1 MiB incremental outbound send buffer cap per WS client.
	MaxBufferedBytes = 1024 * 1024

	// MaxWholeBufferedBytes caps queued whole-frame unicast payloads (such as term:replay)
	// per WS client so explicitly requested >1 MiB frames succeed while stalled or abusive
	// clients remain strictly memory-bounded.
	MaxWholeBufferedBytes = 8 * MaxBufferedBytes

	// MaxWholeBufferedFrames caps the number of queued whole-frame unicast payloads per WS
	// client so rapid small-frame SendWhole floods cannot accumulate unbounded queue entries.
	MaxWholeBufferedFrames = 32

	// EventSubscriptionSetMax caps secondary followed sessions in events:subscribe_set.
	EventSubscriptionSetMax = 16

	// SubscriptionIDMaxLen is the maximum allowed session ID length in subscription commands.
	SubscriptionIDMaxLen = 200

	// AttentionLookupMax caps refs per attention:lookup and items per attention:control.
	AttentionLookupMax = 32

	// AttentionBadgeMax is the upper bound for attention:badge count.
	AttentionBadgeMax = 1_000_000

	// AttentionSessionNameMax matches packages/shared/src/attention.ts ATTENTION_SESSION_NAME_MAX.
	AttentionSessionNameMax = 120

	// MaxProxyPluginIDChars matches packages/shared/src/plugin-id.ts MAX_PROXY_PLUGIN_ID_CHARS.
	MaxProxyPluginIDChars = 128

	// WebSocket close codes matching packages/host/src/web/ws-handler.ts & ws-broadcast.ts.
	CloseTryAgainLater     = 1013
	CloseInternalError     = 1011
	CloseAuthRequired      = 4001
	CloseProtocolError     = 4002
	CloseAttentionReadOnly = 4003
)

var (
	// Matches packages/shared/src/plugin-id.ts PROXY_PLUGIN_ID_PATTERN verbatim.
	proxyPluginIDPattern = regexp.MustCompile(`^(?:claude|codex|kimi|grok|[a-z0-9]+(?:[.-][a-z0-9]+)+)$`)
	// Matches packages/shared/src/attention.ts path prefix rejection verbatim.
	attentionForbiddenPrefixPattern = regexp.MustCompile(`(?i)^(?:file://|~/|/|[A-Za-z]:\\)`)
	validAttentionKinds             = map[string]struct{}{
		"turn-completed": {},
		"approval":       {},
		"question":       {},
		"error":          {},
	}
)

// utf16Len returns the exact ECMAScript String.prototype.length (UTF-16 code units; P2-6).
func utf16Len(s string) int {
	return len(utf16.Encode([]rune(s)))
}

// isECMAScriptWhitespace matches the exact ECMA-262 WhiteSpace + LineTerminator set
// used by JS /\s+/gu and String.prototype.trim() (including U+FEFF, U+00A0, U+2028/2029; P2-6).
func isECMAScriptWhitespace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ',
		0x00A0, // NBSP
		0x1680, // OGHAM SPACE MARK
		0x2028, // LINE SEPARATOR
		0x2029, // PARAGRAPH SEPARATOR
		0x202F, // NARROW NO-BREAK SPACE
		0x205F, // MEDIUM MATHEMATICAL SPACE
		0x3000, // IDEOGRAPHIC SPACE
		0xFEFF: // ZERO WIDTH NO-BREAK SPACE (BOM)
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

func isBoundedString(s string, minLen, maxLen int) bool {
	if strings.ContainsRune(s, 0) {
		return false
	}
	n := utf16Len(s)
	return n >= minLen && n <= maxLen
}

// IsProxyPluginID mirrors packages/shared/src/plugin-id.ts isProxyPluginId verbatim (P2-6).
func IsProxyPluginID(s string) bool {
	n := utf16Len(s)
	return n >= 1 && n <= MaxProxyPluginIDChars && proxyPluginIDPattern.MatchString(s)
}

// IsSafeAttentionSessionName mirrors packages/shared/src/attention.ts safeAttentionSessionName(v) === v
// with exact ECMAScript /\s+/gu and String.prototype.trim() semantics (P2-6).
func IsSafeAttentionSessionName(s string) bool {
	if strings.ContainsRune(s, 0) {
		return false
	}
	return cleanSessionName(s) == s && !attentionForbiddenPrefixPattern.MatchString(s) && utf8.RuneCountInString(s) <= AttentionSessionNameMax
}

// AttentionSessionName is attentionSessionName in packages/shared/src/attention.ts: a session's name as
// a notification may show it. Without a safe one it is "", for which the desktop has words.
func AttentionSessionName(s string) string {
	cleaned := cleanSessionName(s)
	if attentionForbiddenPrefixPattern.MatchString(cleaned) {
		return ""
	}
	if runes := []rune(cleaned); len(runes) > AttentionSessionNameMax {
		cleaned = strings.TrimSpace(string(runes[:AttentionSessionNameMax]))
	}
	return cleaned
}

func cleanSessionName(s string) string {
	// Replace ASCII control chars (0x00..0x1f, 0x7f) and ECMA-262 whitespace runs with
	// a single ASCII space and trim leading/trailing whitespace.
	var b strings.Builder
	b.Grow(len(s))
	inSpace := false
	for _, r := range s {
		if r <= 0x1f || r == 0x7f || isECMAScriptWhitespace(r) {
			if b.Len() > 0 && !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		b.WriteRune(r)
		inSpace = false
	}
	return strings.TrimRight(b.String(), " ")
}

// ClientMode discriminates full UI sockets from Desktop attention-only sockets.
type ClientMode string

const (
	ModeFull      ClientMode = "full"
	ModeAttention ClientMode = "attention"
)

// OutboundMessage represents a canonical server->client frame with an explicit type.
type OutboundMessage struct {
	Type      string
	SessionID string     // populated for "event" frames to apply subscription filtering
	Only      ClientMode // set: no other kind of client gets it
	Payload   any        // JSON-serializable struct carrying exact wire keys
}

// AuthOKMessage matches exactKeys: {"type","user"}.
type AuthOKMessage struct {
	Type string `json:"type"`
	User string `json:"user"`
}

// AttentionBadgeMessage matches exactKeys: {"type","count"}.
type AttentionBadgeMessage struct {
	Type  string `json:"type"`
	Count int    `json:"count"`
}

// AttentionInboxRef matches exactKeys: {"id","generation"}.
type AttentionInboxRef struct {
	ID         string `json:"id"`
	Generation int    `json:"generation"`
}

func (r AttentionInboxRef) Validate() error {
	if !isBoundedString(r.ID, 1, 128) {
		return fmt.Errorf("invalid inbox_ref.id")
	}
	if r.Generation < 1 {
		return fmt.Errorf("invalid inbox_ref.generation")
	}
	return nil
}

// AttentionControlItem matches exactKeys: {"id","generation","revision","read","terminal"}.
type AttentionControlItem struct {
	ID         string `json:"id"`
	Generation int    `json:"generation"`
	Revision   int    `json:"revision"`
	Read       bool   `json:"read"`
	Terminal   bool   `json:"terminal"`
}

// Validate enforces packages/shared/src/attention.ts isAttentionControlItem verbatim (P2-6).
func (item AttentionControlItem) Validate() error {
	if !isBoundedString(item.ID, 1, 128) {
		return fmt.Errorf("invalid attention:control item id")
	}
	if item.Generation < 1 {
		return fmt.Errorf("invalid attention:control item generation")
	}
	if item.Revision < 0 {
		return fmt.Errorf("invalid attention:control item revision")
	}
	return nil
}

// AttentionControlMessage matches exactKeys: {"type","items"}.
type AttentionControlMessage struct {
	Type  string                 `json:"type"`
	Items []AttentionControlItem `json:"items"`
}

// Validate enforces packages/shared/src/attention.ts isAttentionControlMessage verbatim (P2-6).
func (m AttentionControlMessage) Validate() error {
	if m.Type != "attention:control" || m.Items == nil || len(m.Items) > AttentionLookupMax {
		return fmt.Errorf("invalid attention:control envelope")
	}
	for _, it := range m.Items {
		if err := it.Validate(); err != nil {
			return err
		}
	}
	return nil
}

// AttentionScheduleRef matches exactKeys: {"schedule_id","run_id"}.
type AttentionScheduleRef struct {
	ScheduleID string `json:"schedule_id"`
	RunID      string `json:"run_id"`
}

// AttentionTarget is a closed discriminated union matching packages/shared/src/attention.ts TARGET_KEYS.
type AttentionTarget interface {
	attentionTargetKind() string
	validateAttentionTarget() error
}

// SessionAttentionTarget matches exactKeys: {"type","session_id","turn","interaction_id"}.
type SessionAttentionTarget struct {
	Type          string  `json:"type"`
	SessionID     string  `json:"session_id"`
	Turn          *int    `json:"turn"`
	InteractionID *string `json:"interaction_id"`
}

func (t SessionAttentionTarget) attentionTargetKind() string { return "session" }
func (t SessionAttentionTarget) validateAttentionTarget() error {
	if t.Type != "session" || t.SessionID == "" {
		return fmt.Errorf("invalid session target")
	}
	return nil
}

// SideChatAttentionTarget matches exactKeys: {"type","parent_session_id","sidechat_id","turn","interaction_id"}.
type SideChatAttentionTarget struct {
	Type            string  `json:"type"`
	ParentSessionID string  `json:"parent_session_id"`
	SideChatID      string  `json:"sidechat_id"`
	Turn            *int    `json:"turn"`
	InteractionID   *string `json:"interaction_id"`
}

func (t SideChatAttentionTarget) attentionTargetKind() string { return "side_chat" }
func (t SideChatAttentionTarget) validateAttentionTarget() error {
	if t.Type != "side_chat" || !isBoundedString(t.ParentSessionID, 1, 512) || !isBoundedString(t.SideChatID, 1, 512) {
		return fmt.Errorf("invalid side_chat target")
	}
	if t.Turn != nil && *t.Turn < 1 {
		return fmt.Errorf("side_chat turn must be >= 1")
	}
	if t.InteractionID != nil && len(*t.InteractionID) < 1 {
		return fmt.Errorf("side_chat interaction_id must be non-empty when set")
	}
	return nil
}

// ChannelEntryAttentionTarget matches exactKeys: {"type","channel_id","epoch","root_id","entry_id"}.
type ChannelEntryAttentionTarget struct {
	Type      string  `json:"type"`
	ChannelID string  `json:"channel_id"`
	Epoch     string  `json:"epoch"`
	RootID    *string `json:"root_id"`
	EntryID   string  `json:"entry_id"`
}

func (t ChannelEntryAttentionTarget) attentionTargetKind() string { return "channel_entry" }
func (t ChannelEntryAttentionTarget) validateAttentionTarget() error {
	if t.Type != "channel_entry" || !isBoundedString(t.ChannelID, 1, 128) || !isBoundedString(t.Epoch, 1, 128) || !isBoundedString(t.EntryID, 1, 128) {
		return fmt.Errorf("invalid channel_entry target")
	}
	if t.RootID != nil && !isBoundedString(*t.RootID, 1, 128) {
		return fmt.Errorf("invalid channel_entry root_id")
	}
	return nil
}

// ScheduleConfirmationAttentionTarget matches exactKeys: {"type","confirmation_id"}.
type ScheduleConfirmationAttentionTarget struct {
	Type           string `json:"type"`
	ConfirmationID string `json:"confirmation_id"`
}

func (t ScheduleConfirmationAttentionTarget) attentionTargetKind() string {
	return "schedule_confirmation"
}
func (t ScheduleConfirmationAttentionTarget) validateAttentionTarget() error {
	if t.Type != "schedule_confirmation" || t.ConfirmationID == "" {
		return fmt.Errorf("invalid schedule_confirmation target")
	}
	return nil
}

// UnavailableAttentionTarget matches exactKeys: {"type","reason"}.
type UnavailableAttentionTarget struct {
	Type   string `json:"type"`
	Reason string `json:"reason"`
}

func (t UnavailableAttentionTarget) attentionTargetKind() string { return "unavailable" }
func (t UnavailableAttentionTarget) validateAttentionTarget() error {
	if t.Type != "unavailable" || (t.Reason != "missing" && t.Reason != "revoked" && t.Reason != "unknown") {
		return fmt.Errorf("invalid unavailable target")
	}
	return nil
}

var attentionEventKinds = map[string]string{
	"turn_complete":      "turn-completed",
	"answer_needed":      "question",
	"approval_needed":    "approval",
	"plan_review_needed": "approval",
	"turn_failed":        "error",
}

var attentionEventLabels = map[string]string{
	"turn_complete":      "Turn complete",
	"answer_needed":      "Answer needed",
	"approval_needed":    "Approval needed",
	"plan_review_needed": "Plan review needed",
	"turn_failed":        "Turn failed",
}

// AttentionEnvelope is a closed union of validated session and schedule-confirmation attention frames.
type AttentionEnvelope interface {
	Validate() error
	attentionEnvelopeMarker()
}

// SessionAttentionMessage matches @gian/shared SessionAttentionMessage exactKeys.
type SessionAttentionMessage struct {
	Type        string                `json:"type"`
	ID          string                `json:"id"`
	SessionID   string                `json:"session_id"`
	Turn        int                   `json:"turn"`
	Kind        string                `json:"kind"`
	Timestamp   int64                 `json:"timestamp"`
	Title       string                `json:"title"`
	Body        string                `json:"body"`
	Provider    string                `json:"provider"`
	Schedule    *AttentionScheduleRef `json:"schedule,omitempty"`
	Event       string                `json:"event,omitempty"`
	SessionName *string               `json:"session_name,omitempty"`
	Target      AttentionTarget       `json:"target,omitempty"`
	InboxRef    *AttentionInboxRef    `json:"inbox_ref,omitempty"`
}

func (SessionAttentionMessage) attentionEnvelopeMarker() {}

// Validate strictly enforces packages/shared/src/attention.ts isAttentionMessage invariants (P2-6).
func (m SessionAttentionMessage) Validate() error {
	if m.Type != "attention" {
		return fmt.Errorf("attention type must be 'attention'")
	}
	if !isBoundedString(m.ID, 1, 512) || !isBoundedString(m.SessionID, 1, 512) {
		return fmt.Errorf("invalid attention id or session_id")
	}
	if m.Turn < 1 {
		return fmt.Errorf("session attention turn must be >= 1")
	}
	if _, ok := validAttentionKinds[m.Kind]; !ok {
		return fmt.Errorf("invalid attention kind %q", m.Kind)
	}
	if !IsProxyPluginID(m.Provider) {
		return fmt.Errorf("invalid attention provider %q", m.Provider)
	}
	if !isBoundedString(m.Body, 1, 512) {
		return fmt.Errorf("invalid attention body")
	}
	if m.Schedule != nil && (!isBoundedString(m.Schedule.ScheduleID, 1, 512) || !isBoundedString(m.Schedule.RunID, 1, 512)) {
		return fmt.Errorf("invalid attention schedule ref")
	}
	hasEvent := m.Event != ""
	hasName := m.SessionName != nil
	hasTarget := m.Target != nil
	if hasEvent != hasName || hasEvent != hasTarget {
		return fmt.Errorf("event, session_name, and target must be set together")
	}
	if !hasEvent {
		if m.InboxRef != nil || !isBoundedString(m.Title, 1, 256) {
			return fmt.Errorf("legacy session attention invalid")
		}
		return nil
	}
	wantKind, ok := attentionEventKinds[m.Event]
	if !ok || m.Kind != wantKind {
		return fmt.Errorf("attention event/kind mismatch: %q vs %q", m.Event, m.Kind)
	}
	if !IsSafeAttentionSessionName(*m.SessionName) {
		return fmt.Errorf("unsafe attention session_name %q", *m.SessionName)
	}
	if m.Body != attentionEventLabels[m.Event] {
		return fmt.Errorf("attention body must equal canonical label %q", attentionEventLabels[m.Event])
	}
	if m.Title != *m.SessionName {
		return fmt.Errorf("attention title must equal session_name")
	}
	if m.Target.attentionTargetKind() == "schedule_confirmation" {
		return fmt.Errorf("session attention cannot carry schedule_confirmation target")
	}
	if err := m.Target.validateAttentionTarget(); err != nil {
		return err
	}
	if m.InboxRef != nil {
		if err := m.InboxRef.Validate(); err != nil {
			return err
		}
	}
	return nil
}

// ScheduleConfirmationAttentionMessage matches @gian/shared ScheduleConfirmationAttentionMessage.
// It strictly omits `turn` and `schedule`, requires `event == "approval_needed"`,
// `kind == "approval"`, `target.type == "schedule_confirmation"`, and `inbox_ref`.
type ScheduleConfirmationAttentionMessage struct {
	Type        string                              `json:"type"`
	ID          string                              `json:"id"`
	SessionID   string                              `json:"session_id"`
	Kind        string                              `json:"kind"`
	Timestamp   int64                               `json:"timestamp"`
	Title       string                              `json:"title"`
	Body        string                              `json:"body"`
	Provider    string                              `json:"provider"`
	Event       string                              `json:"event"`
	SessionName string                              `json:"session_name"`
	Target      ScheduleConfirmationAttentionTarget `json:"target"`
	InboxRef    AttentionInboxRef                   `json:"inbox_ref"`
}

func (ScheduleConfirmationAttentionMessage) attentionEnvelopeMarker() {}

// Validate strictly enforces packages/shared/src/attention.ts scheduleConfirmationAttentionValid (P2-6).
func (m ScheduleConfirmationAttentionMessage) Validate() error {
	if m.Type != "attention" {
		return fmt.Errorf("type must be 'attention'")
	}
	if !isBoundedString(m.ID, 1, 512) || !isBoundedString(m.SessionID, 1, 512) || !IsProxyPluginID(m.Provider) {
		return fmt.Errorf("invalid confirmation attention ids or provider")
	}
	if m.Kind != "approval" || m.Event != "approval_needed" {
		return fmt.Errorf("schedule confirmation requires kind='approval' and event='approval_needed'")
	}
	if !IsSafeAttentionSessionName(m.SessionName) {
		return fmt.Errorf("unsafe schedule confirmation session_name %q", m.SessionName)
	}
	if m.Body != attentionEventLabels["approval_needed"] {
		return fmt.Errorf("schedule confirmation body must be 'Approval needed'")
	}
	if m.Title != m.SessionName {
		return fmt.Errorf("schedule confirmation title must equal session_name")
	}
	if err := m.Target.validateAttentionTarget(); err != nil {
		return err
	}
	return m.InboxRef.Validate()
}

var validMessageEvents = map[string]bool{"direct_message": true, "mention": true, "thread_reply": true, "channel_message": true}

// MessageRefID is messageRefId in packages/shared/src/attention.ts: a conversation of the IM, or one of
// its threads, as an inbox_ref names it. Its generation is a message's number.
func MessageRefID(conversationID, rootID string) string {
	if rootID == "" {
		return messageRefPrefix + conversationID
	}
	return messageRefPrefix + conversationID + "/" + rootID
}

const messageRefPrefix = "im:"

// ParseMessageRef tells which conversation and thread a reference is about.
func ParseMessageRef(id string) (conversationID, rootID string, ok bool) {
	rest, ok := strings.CutPrefix(id, messageRefPrefix)
	conversationID, rootID, _ = strings.Cut(rest, "/")
	return conversationID, rootID, ok && conversationID != ""
}

// SessionRefID names all notifications of a session's turns, in attention:control and to look up.
func SessionRefID(sessionID string) string { return "session:" + sessionID }

// MessageAttentionMessage matches @gian/shared MessageAttentionMessage: a message in the IM. A client
// from before v0.8.7 drops it, and a page gets it as "im:attention", which an older page doesn't know.
type MessageAttentionMessage struct {
	Type         string                      `json:"type"`
	ID           string                      `json:"id"`
	Kind         string                      `json:"kind"`
	Event        string                      `json:"event"`
	Timestamp    int64                       `json:"timestamp"`
	Title        string                      `json:"title"`
	Body         string                      `json:"body"`
	Conversation string                      `json:"conversation"`
	Target       ChannelEntryAttentionTarget `json:"target"`
	InboxRef     AttentionInboxRef           `json:"inbox_ref"`
}

func (MessageAttentionMessage) attentionEnvelopeMarker() {}

// Validate enforces packages/shared/src/attention.ts isMessageAttentionMessage.
func (m MessageAttentionMessage) Validate() error {
	if m.Type != "attention" || m.Kind != "message" || !validMessageEvents[m.Event] {
		return fmt.Errorf("invalid message attention kind %q, event %q", m.Kind, m.Event)
	}
	if !isBoundedString(m.ID, 1, 512) || !isBoundedString(m.Title, 1, 256) || !isBoundedString(m.Body, 1, 512) || !isBoundedString(m.Conversation, 1, 256) {
		return fmt.Errorf("invalid message attention text")
	}
	if err := m.Target.validateAttentionTarget(); err != nil {
		return err
	}
	if _, _, ok := ParseMessageRef(m.InboxRef.ID); !ok {
		return fmt.Errorf("invalid message attention reference")
	}
	return m.InboxRef.Validate()
}

// RunnerInfo matches state_sync.runner in packages/shared/src/runtime-contracts.ts.
type RunnerInfo struct {
	Host         string `json:"host"`
	Latency      int    `json:"latency"`
	StartedAgo   string `json:"started_ago"`
	Agents       int    `json:"agents"`
	Disk         string `json:"disk"`
	CodexVersion string `json:"codex_version"`
	CCVersion    string `json:"cc_version"`
	WSRoot       string `json:"ws_root"`
}

// InboxSyncSnapshot matches packages/shared/src/inbox.ts isInboxSyncSnapshot verbatim (P0-1, P1-20).
type InboxSyncSnapshot = storage.InboxSyncSnapshot

// StateSyncMessage matches packages/shared/src/runtime-contracts.ts isStateSyncMessage verbatim (P0-2).
type StateSyncMessage struct {
	Type       string                  `json:"type"`
	Runner     RunnerInfo              `json:"runner"`
	Sessions   []storage.SessionWire   `json:"sessions"`
	Sidechats  []any                   `json:"sidechats"`
	Workspaces []storage.WorkspaceWire `json:"workspaces"`
	Tasks      []any                   `json:"tasks"`
	Approvals  []any                   `json:"approvals"`
	Config     storage.SystemConfig    `json:"config"`
	Inbox      *InboxSyncSnapshot      `json:"inbox,omitempty"`
}

// EventsSubscribedMessage matches events:subscribe_set acknowledgement.
type EventsSubscribedMessage struct {
	Type       string   `json:"type"`
	SessionIDs []string `json:"session_ids"`
	Primary    *string  `json:"primary"`
	Added      []string `json:"added"`
	Removed    []string `json:"removed"`
	Dropped    []string `json:"dropped"`
}

// OperationError carries structured error info in operation:result.
type OperationError struct {
	Status  int    `json:"status,omitempty"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// OperationResultMessage matches the §3.3 operation:result envelope.
type OperationResultMessage struct {
	Type        string          `json:"type"`
	RequestID   string          `json:"request_id"`
	RequestType string          `json:"request_type"`
	OK          bool            `json:"ok"`
	Error       *OperationError `json:"error,omitempty"`
	Result      any             `json:"result,omitempty"`
}

// ErrorMessage matches the §3.3 unicast error envelope.
type ErrorMessage struct {
	Type        string `json:"type"`
	Code        string `json:"code"`
	Message     string `json:"message"`
	SessionID   string `json:"session_id,omitempty"`
	RequestType string `json:"request_type,omitempty"`
	RequestID   string `json:"request_id,omitempty"`
}

// PongMessage responds to client JSON ping frames if sent.
type PongMessage struct {
	Type string `json:"type"`
}

// validateAttentionLookup strictly validates {"type":"attention:lookup","refs":[{id,generation}]}
// with exactKeys matching @gian/shared isAttentionLookupMessage.
func validateAttentionLookup(raw []byte) ([]AttentionInboxRef, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil, err
	}
	if len(top) != 2 {
		return nil, fmt.Errorf("expected exact 2 keys")
	}
	var typ string
	if err := json.Unmarshal(top["type"], &typ); err != nil || typ != "attention:lookup" {
		return nil, fmt.Errorf("invalid type")
	}
	var rawRefs []map[string]json.RawMessage
	if err := json.Unmarshal(top["refs"], &rawRefs); err != nil || rawRefs == nil {
		return nil, fmt.Errorf("refs must be an array")
	}
	if len(rawRefs) > AttentionLookupMax {
		return nil, fmt.Errorf("refs exceeds max %d", AttentionLookupMax)
	}
	refs := make([]AttentionInboxRef, 0, len(rawRefs))
	for _, item := range rawRefs {
		if len(item) != 2 {
			return nil, fmt.Errorf("ref must have exact 2 keys")
		}
		var id string
		var gen int
		if err := json.Unmarshal(item["id"], &id); err != nil {
			return nil, fmt.Errorf("invalid ref id")
		}
		if err := json.Unmarshal(item["generation"], &gen); err != nil {
			return nil, fmt.Errorf("invalid ref generation")
		}
		ref := AttentionInboxRef{ID: id, Generation: gen}
		// P2-3: Enforce exact JS UTF-16 code-unit length (1..128) via AttentionInboxRef.Validate().
		if err := ref.Validate(); err != nil {
			return nil, err
		}
		refs = append(refs, ref)
	}
	return refs, nil
}

func isValidSubscriptionSessionID(id string) bool {
	return isBoundedString(id, 1, SubscriptionIDMaxLen)
}
