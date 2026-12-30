package im

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// Gian-IM v0.1 protocol constants matching RichToyo/Gian-IM/server/internal/model.
const (
	ProtocolVersion      = "0.1.0"
	SigningDomain        = "gian-im-v1"
	TimestampSkewSeconds = 60
	MaxMessageBodyBytes  = 32768
	MaxMentionsPerMsg    = 64
	EmptyBodySHA256      = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	TimestampLayout      = "2006-01-02T15:04:05.000Z"

	DefaultPageLimit       = 50
	MaxPageLimit           = 100
	MaxForwardMessages     = 50
	MaxEventsPageLimit     = 500
	MaxBotSelection        = 100
	MaxResponseBytes       = 32 << 20 // 32 MiB hard response body cap (PR #14 invariant)
	DefaultBotHopCap       = 4
	TriggerStaleTTL        = 5 * time.Minute
	DefaultWakeMaxLookback = 30 * time.Minute
	DefaultWakeCoalesceMax = 20
	MinuteTimestampLayout  = "2006-01-02 15:04 -07:00"
)

var (
	handleRegex      = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)
	clientMsgIDRegex = regexp.MustCompile(`^[A-Za-z0-9._~-]{1,64}$`)
	nonceRegex       = regexp.MustCompile(`^[A-Za-z0-9._~-]{16,64}$`)
	entityIDRegex    = regexp.MustCompile(`^[A-Za-z0-9_.~-]{1,64}$`)
	localBotIDRegex  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	// strictRFC3339Regex enforces exact canonical RFC 3339 / RFC 3339 Nano grammar and
	// field ranges: 2-digit month/day/hour(00-23)/minute(00-59)/second(00-59), dot-only
	// fractional separator (1-9 digits), and Z or [+-]HH:MM with HH(00-23), MM(00-59) (R16-P2-5).
	strictRFC3339Regex = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):([0-5][0-9]))$`)
)

// Timestamp serializes as RFC 3339 UTC with millisecond precision ("2006-01-02T15:04:05.000Z").
type Timestamp struct {
	time.Time
}

// NowTimestamp returns the current UTC time truncated to milliseconds.
func NowTimestamp() Timestamp {
	return Timestamp{Time: time.Now().UTC().Truncate(time.Millisecond)}
}

// NewTimestamp wraps t in UTC millisecond precision.
func NewTimestamp(t time.Time) Timestamp {
	return Timestamp{Time: t.UTC().Truncate(time.Millisecond)}
}

// FormatTimestamp formats t as RFC 3339 UTC with millisecond precision.
func FormatTimestamp(t time.Time) string {
	return t.UTC().Truncate(time.Millisecond).Format(TimestampLayout)
}

// ParseTimestamp strictly parses a canonical RFC 3339 / RFC 3339 Nano timestamp string,
// rejecting single-digit fields, comma fractional separators, and out-of-range offsets
// such as +24:00 or +00:60 (R16-P2-5).
func ParseTimestamp(s string) (time.Time, error) {
	if !strictRFC3339Regex.MatchString(s) {
		return time.Time{}, fmt.Errorf("non-canonical RFC3339 timestamp %q", s)
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}, err
	}
	return t.UTC().Truncate(time.Millisecond), nil
}

func (ts Timestamp) MarshalJSON() ([]byte, error) {
	return json.Marshal(ts.Time.UTC().Format(TimestampLayout))
}

func (ts *Timestamp) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	t, err := ParseTimestamp(s)
	if err != nil {
		return err
	}
	ts.Time = t
	return nil
}

// ServerErrorCode enumerates all 27 canonical Gian-IM v0.1 server error codes.
type ServerErrorCode string

const (
	CodeAuthMissingHeaders         ServerErrorCode = "AUTH_MISSING_HEADERS"
	CodeAuthInvalidTimestamp       ServerErrorCode = "AUTH_INVALID_TIMESTAMP"
	CodeAuthTimestampSkew          ServerErrorCode = "AUTH_TIMESTAMP_SKEW"
	CodeAuthNonceReplay            ServerErrorCode = "AUTH_NONCE_REPLAY"
	CodeAuthInvalidSignature       ServerErrorCode = "AUTH_INVALID_SIGNATURE"
	CodeAuthDeviceRevoked          ServerErrorCode = "AUTH_DEVICE_REVOKED"
	CodeAuthMemberOffboarded       ServerErrorCode = "AUTH_MEMBER_OFFBOARDED"
	CodeEnrollmentCodeInvalid      ServerErrorCode = "ENROLLMENT_CODE_INVALID"
	CodeEnrollmentCodeExpired      ServerErrorCode = "ENROLLMENT_CODE_EXPIRED"
	CodeEnrollmentCodeConsumed     ServerErrorCode = "ENROLLMENT_CODE_CONSUMED"
	CodePublicKeyAlreadyRegistered ServerErrorCode = "PUBLIC_KEY_ALREADY_REGISTERED"
	CodeForbidden                  ServerErrorCode = "FORBIDDEN"
	CodeNotConversationMember      ServerErrorCode = "NOT_CONVERSATION_MEMBER"
	CodeBotNotFound                ServerErrorCode = "BOT_NOT_FOUND"
	CodeBotHostMismatch            ServerErrorCode = "BOT_HOST_MISMATCH"
	CodeBotOffboarded              ServerErrorCode = "BOT_OFFBOARDED"
	CodeInvalidArgument            ServerErrorCode = "INVALID_ARGUMENT"
	CodePayloadTooLarge            ServerErrorCode = "PAYLOAD_TOO_LARGE"
	CodeNotFound                   ServerErrorCode = "NOT_FOUND"
	CodeHandleAlreadyTaken         ServerErrorCode = "HANDLE_ALREADY_TAKEN"
	CodeConflict                   ServerErrorCode = "CONFLICT"
	CodeIdempotencyConflict        ServerErrorCode = "IDEMPOTENCY_CONFLICT"
	CodeDMMutationNotAllowed       ServerErrorCode = "DM_MUTATION_NOT_ALLOWED"
	CodeMemberOffboarded           ServerErrorCode = "MEMBER_OFFBOARDED"
	CodeRateLimited                ServerErrorCode = "RATE_LIMITED"
	CodeInternalError              ServerErrorCode = "INTERNAL_ERROR"
	CodeServiceUnavailable         ServerErrorCode = "SERVICE_UNAVAILABLE"
)

// AllServerErrorCodes maps all 27 Gian-IM v0.1 server error codes to their canonical HTTP status codes.
var AllServerErrorCodes = map[ServerErrorCode]int{
	CodeAuthMissingHeaders:         http.StatusUnauthorized,
	CodeAuthInvalidTimestamp:       http.StatusUnauthorized,
	CodeAuthTimestampSkew:          http.StatusUnauthorized,
	CodeAuthNonceReplay:            http.StatusUnauthorized,
	CodeAuthInvalidSignature:       http.StatusUnauthorized,
	CodeAuthDeviceRevoked:          http.StatusUnauthorized,
	CodeAuthMemberOffboarded:       http.StatusForbidden,
	CodeEnrollmentCodeInvalid:      http.StatusUnauthorized,
	CodeEnrollmentCodeExpired:      http.StatusGone,
	CodeEnrollmentCodeConsumed:     http.StatusConflict,
	CodePublicKeyAlreadyRegistered: http.StatusConflict,
	CodeForbidden:                  http.StatusForbidden,
	CodeNotConversationMember:      http.StatusForbidden,
	CodeBotNotFound:                http.StatusNotFound,
	CodeBotHostMismatch:            http.StatusForbidden,
	CodeBotOffboarded:              http.StatusForbidden,
	CodeInvalidArgument:            http.StatusBadRequest,
	CodePayloadTooLarge:            http.StatusRequestEntityTooLarge,
	CodeNotFound:                   http.StatusNotFound,
	CodeHandleAlreadyTaken:         http.StatusConflict,
	CodeConflict:                   http.StatusConflict,
	CodeIdempotencyConflict:        http.StatusConflict,
	CodeDMMutationNotAllowed:       http.StatusConflict,
	CodeMemberOffboarded:           http.StatusConflict,
	CodeRateLimited:                http.StatusTooManyRequests,
	CodeInternalError:              http.StatusInternalServerError,
	CodeServiceUnavailable:         http.StatusServiceUnavailable,
}

// HTTPStatus returns the canonical HTTP status code for a Gian-IM server error code.
func (c ServerErrorCode) HTTPStatus() int {
	if status, ok := AllServerErrorCodes[c]; ok {
		return status
	}
	return http.StatusInternalServerError
}

// IsAuthTerminal reports whether the server error indicates permanent loss of device/member access.
func (c ServerErrorCode) IsAuthTerminal() bool {
	return c == CodeAuthDeviceRevoked || c == CodeAuthMemberOffboarded
}

// IsRetryable reports whether an operation failing with this code should be retried by the outbox.
func (c ServerErrorCode) IsRetryable() bool {
	switch c {
	case CodeRateLimited, CodeInternalError, CodeServiceUnavailable, CodeAuthTimestampSkew, CodeAuthNonceReplay:
		return true
	default:
		return false
	}
}

// WireErrorBody matches Gian-IM's error envelope body.
type WireErrorBody struct {
	Code    ServerErrorCode `json:"code"`
	Message string          `json:"message"`
	Details map[string]any  `json:"details,omitempty"`
}

// WireErrorEnvelope matches Gian-IM's top-level error JSON.
type WireErrorEnvelope struct {
	Error WireErrorBody `json:"error"`
}

// ServerError represents a structured error returned by a remote Gian-IM v0.1 server.
type ServerError struct {
	Status  int
	Code    ServerErrorCode
	Message string
	Details map[string]any
}

const maxServerErrorStringBytes = 256

// sanitizeSingleLineUTF8 strips/collapses all ASCII & Unicode control characters
// (including CR, LF, TAB, NUL, C1 controls, and U+2028/U+2029) into safe single-line
// UTF-8 text strictly bounded by maxBytes (P2-3).
func sanitizeSingleLineUTF8(raw string, maxBytes int) string {
	if maxBytes <= 0 || raw == "" {
		return ""
	}
	var b strings.Builder
	prevSpace := true // trims leading spaces/controls automatically
	for _, r := range raw {
		if r == unicode.ReplacementChar && !utf8.ValidRune(r) {
			continue
		}
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' || unicode.IsSpace(r) {
			if prevSpace {
				continue
			}
			if b.Len()+1 > maxBytes {
				break
			}
			b.WriteByte(' ')
			prevSpace = true
			continue
		}
		rl := utf8.RuneLen(r)
		if rl < 0 {
			continue
		}
		if b.Len()+rl > maxBytes {
			break
		}
		b.WriteRune(r)
		prevSpace = false
	}
	return strings.TrimRight(b.String(), " ")
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	if maxBytes <= 0 {
		return ""
	}
	n := 0
	for i := range s {
		if i > maxBytes {
			break
		}
		n = i
	}
	return strings.TrimRight(s[:n], " ")
}

func (e *ServerError) Error() string {
	code := sanitizeSingleLineUTF8(string(e.Code), 64)
	if code == "" {
		code = "UNKNOWN"
	}
	msg := sanitizeSingleLineUTF8(e.Message, 192)
	var out string
	if msg != "" {
		out = fmt.Sprintf("gian-im server error (%d %s): %s", e.Status, code, msg)
	} else {
		out = fmt.Sprintf("gian-im server error (%d %s)", e.Status, code)
	}
	return truncateUTF8Bytes(out, maxServerErrorStringBytes)
}

// Retryable reports whether this server error is transient and safe to retry.
func (e *ServerError) Retryable() bool {
	if e.Code != "" {
		return e.Code.IsRetryable()
	}
	return e.Status == http.StatusTooManyRequests || e.Status >= 500
}

// AsServerError extracts a *ServerError from err.
func AsServerError(err error) (*ServerError, bool) {
	var se *ServerError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}

// HostErrorCode enumerates the fixed 13-code Host Company IM error enum accepted by PRs #18-#26.
type HostErrorCode string

const (
	HostErrNotFound               HostErrorCode = "IM_NOT_FOUND"
	HostErrNotEnrolled            HostErrorCode = "IM_NOT_ENROLLED"
	HostErrReconciliationRequired HostErrorCode = "IM_RECONCILIATION_REQUIRED"
	HostErrBusy                   HostErrorCode = "IM_BUSY"
	HostErrDisabled               HostErrorCode = "IM_DISABLED"
	HostErrLocalOnly              HostErrorCode = "IM_LOCAL_ONLY"
	HostErrInvalidArgument        HostErrorCode = "INVALID_ARGUMENT"
	HostErrAlreadyEnrolled        HostErrorCode = "ALREADY_ENROLLED"
	HostErrEnrollmentInProgress   HostErrorCode = "ENROLLMENT_IN_PROGRESS"
	HostErrEnrollmentCodeInvalid  HostErrorCode = "ENROLLMENT_CODE_INVALID"
	HostErrEnrollmentCodeExpired  HostErrorCode = "ENROLLMENT_CODE_EXPIRED"
	HostErrEnrollmentCodeConsumed HostErrorCode = "ENROLLMENT_CODE_CONSUMED"
	HostErrUnavailable            HostErrorCode = "IM_UNAVAILABLE"
	HostErrIdempotencyConflict    HostErrorCode = "IM_IDEMPOTENCY_CONFLICT"
	HostErrUnsupported            HostErrorCode = "UNSUPPORTED"
)

// HostError represents a domain error mapped cleanly to the 13-code HTTP response contract.
type HostError struct {
	Code   HostErrorCode
	Status int
	Cause  error
}

func (e *HostError) Error() string {
	if e.Cause != nil {
		return fmt.Sprintf("%s: %v", e.Code, e.Cause)
	}
	return string(e.Code)
}

func (e *HostError) Unwrap() error { return e.Cause }

// NewHostError creates a HostError with its canonical HTTP status code.
func NewHostError(code HostErrorCode, cause error) *HostError {
	return &HostError{
		Code:   code,
		Status: HostErrorHTTPStatus(code),
		Cause:  cause,
	}
}

// HostErrorHTTPStatus maps each of the 13 HostErrorCodes to its HTTP status.
func HostErrorHTTPStatus(code HostErrorCode) int {
	switch code {
	case HostErrNotFound:
		return http.StatusNotFound
	case HostErrNotEnrolled, HostErrReconciliationRequired, HostErrBusy,
		HostErrAlreadyEnrolled, HostErrEnrollmentInProgress, HostErrEnrollmentCodeConsumed,
		HostErrIdempotencyConflict:
		return http.StatusConflict
	case HostErrDisabled, HostErrUnavailable:
		return http.StatusServiceUnavailable
	case HostErrLocalOnly:
		return http.StatusForbidden
	case HostErrInvalidArgument, HostErrEnrollmentCodeInvalid:
		return http.StatusBadRequest
	case HostErrEnrollmentCodeExpired:
		return http.StatusGone
	case HostErrUnsupported:
		return http.StatusNotImplemented
	default:
		return http.StatusServiceUnavailable
	}
}

// MapServerErrorToHostError translates a remote Gian-IM v0.1 ServerError into a safe HostError.
func MapServerErrorToHostError(err error) *HostError {
	if err == nil {
		return nil
	}
	var he *HostError
	if errors.As(err, &he) {
		return he
	}
	se, ok := AsServerError(err)
	if !ok {
		return NewHostError(HostErrUnavailable, err)
	}
	switch se.Code {
	case CodeEnrollmentCodeInvalid:
		return NewHostError(HostErrEnrollmentCodeInvalid, se)
	case CodeEnrollmentCodeExpired:
		return NewHostError(HostErrEnrollmentCodeExpired, se)
	case CodeEnrollmentCodeConsumed:
		return NewHostError(HostErrEnrollmentCodeConsumed, se)
	case CodeInvalidArgument, CodePayloadTooLarge:
		return NewHostError(HostErrInvalidArgument, se)
	case CodeNotFound, CodeBotNotFound, CodeNotConversationMember:
		return NewHostError(HostErrNotFound, se)
	case CodeConflict, CodeHandleAlreadyTaken, CodeIdempotencyConflict, CodeDMMutationNotAllowed, CodeMemberOffboarded:
		return NewHostError(HostErrBusy, se)
	default:
		return NewHostError(HostErrUnavailable, se)
	}
}

// --- Gian-IM v0.1 Wire DTOs ---

type MemberKind string

const (
	MemberKindHuman MemberKind = "human"
	MemberKindBot   MemberKind = "bot"
)

type MemberStatus string

const (
	MemberStatusActive     MemberStatus = "active"
	MemberStatusOffboarded MemberStatus = "offboarded"
)

type DevicePlatform string

const (
	DevicePlatformMacOS   DevicePlatform = "macos"
	DevicePlatformLinux   DevicePlatform = "linux"
	DevicePlatformWindows DevicePlatform = "windows"
	DevicePlatformIOS     DevicePlatform = "ios"
	DevicePlatformUnknown DevicePlatform = "unknown"
)

type DeviceStatus string

const (
	DeviceStatusActive  DeviceStatus = "active"
	DeviceStatusRevoked DeviceStatus = "revoked"
)

type ConversationKind string

const (
	ConversationKindChannel ConversationKind = "channel"
	ConversationKindDM      ConversationKind = "dm"
)

type WireEventType string

const (
	WireEventMessageCreated      WireEventType = "message.created"
	WireEventConversationCreated WireEventType = "conversation.created"
	WireEventConversationUpdated WireEventType = "conversation.updated"
	WireEventMemberUpdated       WireEventType = "member.updated"
	WireEventReadUpdated         WireEventType = "read.updated"
	WireEventReactionUpdated     WireEventType = "reaction.updated"
	WireEventAskCreated          WireEventType = "ask.created"
	WireEventAskUpdated          WireEventType = "ask.updated"
	WireEventAskAnswered         WireEventType = "ask.answered"
	WireEventAskCancelled        WireEventType = "ask.cancelled"
)

type WireMember struct {
	ID            string          `json:"id"`
	Kind          MemberKind      `json:"kind"`
	Handle        string          `json:"handle"`
	DisplayName   string          `json:"display_name"`
	AvatarURL     *string         `json:"avatar_url"`
	Status        MemberStatus    `json:"status"`
	OwnerMemberID *string         `json:"owner_member_id"`
	HostDeviceID  *string         `json:"host_device_id"`
	HostLabel     *string         `json:"host_label"`
	Metadata      json.RawMessage `json:"metadata"`
	CreatedAt     Timestamp       `json:"created_at"`
	UpdatedAt     Timestamp       `json:"updated_at"`
	OffboardedAt  *Timestamp      `json:"offboarded_at"`
}

type WireTrustedDevice struct {
	ID          string         `json:"id"`
	MemberID    string         `json:"member_id"`
	DeviceLabel string         `json:"device_label"`
	Platform    DevicePlatform `json:"platform"`
	PublicKey   string         `json:"public_key"`
	Status      DeviceStatus   `json:"status"`
	LastSeenAt  *Timestamp     `json:"last_seen_at"`
	CreatedAt   Timestamp      `json:"created_at"`
	RevokedAt   *Timestamp     `json:"revoked_at"`
}

type WireConversation struct {
	ID                string           `json:"id"`
	Kind              ConversationKind `json:"kind"`
	Name              *string          `json:"name"`
	Topic             *string          `json:"topic"`
	DMKey             *string          `json:"dm_key,omitempty"`
	CreatedByMemberID string           `json:"created_by_member_id"`
	Discoverable      bool             `json:"discoverable,omitempty"`
	MemberIDs         []string         `json:"member_ids"`
	LastMessageID     *string          `json:"last_message_id"`
	LastMessageAt     *Timestamp       `json:"last_message_at"`
	CreatedAt         Timestamp        `json:"created_at"`
	UpdatedAt         Timestamp        `json:"updated_at"`
	ArchivedAt        *Timestamp       `json:"archived_at"`
}

type WireMessage struct {
	ID             string     `json:"id"`
	ConversationID string     `json:"conversation_id"`
	SenderMemberID string     `json:"sender_member_id"`
	SenderDeviceID string     `json:"sender_device_id"`
	ClientMsgID    string     `json:"client_msg_id"`
	RootID         *string    `json:"root_id"`
	Body           string     `json:"body"`
	Mentions       []string   `json:"mentions"`
	ReplyCount     uint32     `json:"reply_count"`
	LastReplyAt    *Timestamp `json:"last_reply_at"`
	CreatedAt      Timestamp  `json:"created_at"`
	Seq            uint64     `json:"seq,omitempty"`
}

type WireReadCursor struct {
	ConversationID    string    `json:"conversation_id"`
	MemberID          string    `json:"member_id"`
	LastReadMessageID *string   `json:"last_read_message_id"`
	LastReadAt        Timestamp `json:"last_read_at"`
	UpdatedAt         Timestamp `json:"updated_at"`
}

type WireConversationSummary struct {
	Conversation WireConversation `json:"conversation"`
	LastMessage  *WireMessage     `json:"last_message"`
	ReadCursor   *WireReadCursor  `json:"read_cursor"`
}

type WireEvent struct {
	Seq        uint64          `json:"seq"`
	EventID    string          `json:"event_id"`
	Type       WireEventType   `json:"type"`
	OccurredAt Timestamp       `json:"occurred_at"`
	Payload    json.RawMessage `json:"payload"`
}

type WireMessageCreatedPayload struct {
	Message WireMessage `json:"message"`
}

type WireConversationCreatedPayload struct {
	Conversation  WireConversation `json:"conversation"`
	ActorMemberID string           `json:"actor_member_id"`
}

type WireConversationUpdatedPayload struct {
	Conversation    WireConversation `json:"conversation"`
	ActorMemberID   string           `json:"actor_member_id"`
	Change          string           `json:"change"`
	AddedMemberIDs  []string         `json:"added_member_ids,omitempty"`
	RemovedMemberID *string          `json:"removed_member_id,omitempty"`
}

type WireMemberUpdatedPayload struct {
	Member WireMember `json:"member"`
	Reason string     `json:"reason"`
}

type WireReadUpdatedPayload struct {
	ReadCursor WireReadCursor `json:"read_cursor"`
}

// Gian-IM /v1/ws control frames matching server/internal/ws/hub.go.
type WSHelloFrame struct {
	Type                string    `json:"type"`
	DeviceID            string    `json:"device_id"`
	MemberID            string    `json:"member_id"`
	LatestSeq           uint64    `json:"latest_seq"`
	HeartbeatIntervalMs int64     `json:"heartbeat_interval_ms"`
	ServerTime          Timestamp `json:"server_time"`
}

type WSReplayCompleteFrame struct {
	Type       string `json:"type"`
	ThroughSeq uint64 `json:"through_seq"`
	HasMore    bool   `json:"has_more"`
}

type WSPingPongFrame struct {
	Type string `json:"type"`
	TS   int64  `json:"ts"`
}

type WSErrorFrame struct {
	Type    string          `json:"type"`
	Code    ServerErrorCode `json:"code"`
	Message string          `json:"message"`
	Fatal   bool            `json:"fatal"`
}

// --- Unified Local + Company IM UI / Host Contract Types (PRs #18-#26) ---

type ConnectionState string

const (
	ConnDisconnected ConnectionState = "disconnected"
	ConnConnecting   ConnectionState = "connecting"
	ConnSyncing      ConnectionState = "syncing"
	ConnConnected    ConnectionState = "connected"
	ConnReconnecting ConnectionState = "reconnecting"
	ConnAuthFailed   ConnectionState = "auth_failed"
)

type AccountState string

const (
	AccountStateDisabled   AccountState = "disabled"
	AccountStateUnenrolled AccountState = "unenrolled"
	AccountStateEnrolled   AccountState = "enrolled"
)

type Identity struct {
	ID          string `json:"id"`
	Handle      string `json:"handle"`
	DisplayName string `json:"display_name"`
}

// Status serializes strictly as the 3-arm union accepted by PRs #18-#26 UI:
// - {"state":"disabled"}
// - {"state":"unenrolled"}
// - {"state":"enrolled","server_url":...,"connectionState":...,"device_id":...,"device_label":...,"member":...}
type Status struct {
	State           AccountState    `json:"state"`
	ServerURL       string          `json:"server_url,omitempty"`
	ConnectionState ConnectionState `json:"connectionState,omitempty"`
	DeviceID        string          `json:"device_id,omitempty"`
	DeviceLabel     string          `json:"device_label,omitempty"`
	Member          *Identity       `json:"member,omitempty"`
	LastError       string          `json:"last_error,omitempty"`
}

type EnrollInput struct {
	ServerURL      string `json:"server_url"`
	EnrollmentCode string `json:"enrollment_code"`
	DeviceLabel    string `json:"device_label"`
}

type BotSyncState string

const (
	BotSyncUnpublished     BotSyncState = "unpublished"
	BotSyncPublishing      BotSyncState = "publishing"
	BotSyncUnsynced        BotSyncState = "unsynced"
	BotSyncAmbiguous       BotSyncState = "ambiguous"
	BotSyncActive          BotSyncState = "active"
	BotSyncPendingOffboard BotSyncState = "pending_offboard"
)

// BotPublishFailure describes a per-bot definitive refusal from POST /v1/bots.
type BotPublishFailure struct {
	Code    string `json:"code"`
	Handle  string `json:"handle,omitempty"`
	Message string `json:"message,omitempty"`
}

type BotSync struct {
	LocalBotID       string             `json:"local_bot_id"`
	SyncState        BotSyncState       `json:"sync_state"`
	Handle           string             `json:"handle,omitempty"`
	DisplayName      string             `json:"display_name,omitempty"`
	DMSyncEnabled    bool               `json:"dm_sync_enabled,omitempty"`
	DMConversationID string             `json:"dm_conversation_id,omitempty"`
	Failure          *BotPublishFailure `json:"failure,omitempty"`
}

type BotsResponse struct {
	Bots []BotSync `json:"bots"`
}

type RemovalResponse struct {
	State string `json:"state"`
}

type SyncState string

const (
	SyncStateLocalOnly   SyncState = "local_only"
	SyncStatePendingSync SyncState = "pending_sync"
	SyncStateSynced      SyncState = "synced"
	SyncStateFailed      SyncState = "failed"
)

// SyncMode describes whether the unified IM service is currently using cloud
// authoritative sync, offline local fallback (with durable outbox backfill), or local-only mode.
type SyncMode string

const (
	SyncModeCloudAuthoritative SyncMode = "cloud_authoritative"
	SyncModeOfflineFallback    SyncMode = "offline_fallback"
	SyncModeLocalOnly          SyncMode = "local_only"
)

// BotDMVisibility defines machine/device-level DM access control for a bot.
// Once a bot joins any channel, it is ALWAYS visible inside that channel regardless of DM visibility.
type BotDMVisibility string

const (
	BotDMVisibilityPrivate BotDMVisibility = "private"
	BotDMVisibilityPublic  BotDMVisibility = "public"
)

// BotDMPolicy configures which machines/devices are allowed to DM a bot.
type BotDMPolicy struct {
	BotMemberID       string          `json:"bot_member_id"`
	Visibility        BotDMVisibility `json:"dm_visibility"`
	AllowedMachineIDs []string        `json:"allowed_machine_ids"`
	HostMachineID     string          `json:"host_machine_id,omitempty"`
	UpdatedAt         string          `json:"updated_at,omitempty"`
}

// ChannelSearchResult represents a channel returned by unified search/discovery.
type ChannelSearchResult struct {
	Conversation Conversation `json:"conversation"`
	Joined       bool         `json:"joined"`
	MemberCount  int          `json:"member_count,omitempty"`
}

// DMSearchCandidate represents a DM peer or existing DM returned by unified DM discovery.
type DMSearchCandidate struct {
	Member         Member `json:"member"`
	ConversationID string `json:"conversation_id,omitempty"`
	Joined         bool   `json:"joined"`
	CanDM          bool   `json:"can_dm"`
	Connected      bool   `json:"connected"`
}

// ConversationSearchResponse aggregates channel and DM search-and-join results.
type ConversationSearchResponse struct {
	Channels []ChannelSearchResult `json:"channels"`
	DMs      []DMSearchCandidate   `json:"dms"`
}

type Member struct {
	ID          string          `json:"id"`
	Kind        MemberKind      `json:"kind"`
	Status      MemberStatus    `json:"status"`
	Handle      string          `json:"handle"`
	DisplayName string          `json:"display_name"`
	HostLabel   *string         `json:"host_label"`
	IsLocal     bool            `json:"is_local"`
	Access      string          `json:"access,omitempty"`
	Metadata    json.RawMessage `json:"metadata,omitempty"`
	// Internal fields not exposed unless needed by store/service.
	Locality   string    `json:"-"`
	RemoteID   string    `json:"-"`
	LocalBotID string    `json:"-"`
	SyncState  SyncState `json:"-"`
}

type MembersResponse struct {
	Members []Member `json:"members"`
}

type Capabilities struct {
	Text      bool `json:"text"`
	Mentions  bool `json:"mentions"`
	Threads   bool `json:"threads"`
	ReadState bool `json:"read_state"`
}

// DefaultCapabilities returns the S6 capability flags required by the 0.8 UI.
func DefaultCapabilities() Capabilities {
	return Capabilities{Text: true, Mentions: true, Threads: true, ReadState: true}
}

type ForwardCardMessage struct {
	SenderMemberID string `json:"sender_member_id"`
	Body           string `json:"body"`
	CreatedAt      string `json:"created_at"`
}

type ForwardCard struct {
	SourceConversationID string               `json:"source_conversation_id"`
	SourceTitle          string               `json:"source_title"`
	Messages             []ForwardCardMessage `json:"messages"`
}

type Message struct {
	// Only top-level also-send mirrors carry these links; RootID stays nil.
	BroadcastRootID  string `json:"broadcast_root_id,omitempty"`
	BroadcastReplyID string `json:"broadcast_reply_id,omitempty"`

	PageSeq        int          `json:"-"` // Absolute position in conversation or thread, including its root.
	ID             string       `json:"id"`
	ConversationID string       `json:"conversation_id"`
	SenderMemberID string       `json:"sender_member_id"`
	RootID         *string      `json:"root_id"`
	Body           string       `json:"body"`
	Mentions       []string     `json:"mentions"`
	ReplyCount     int          `json:"reply_count"`
	LastReplyAt    *string      `json:"last_reply_at"`
	CreatedAt      string       `json:"created_at"`
	EditedAt       *string      `json:"edited_at,omitempty"`
	Forward        *ForwardCard `json:"forward,omitempty"`
	// Internal tracking fields.
	RemoteID    string    `json:"-"`
	ClientMsgID string    `json:"-"`
	SyncState   SyncState `json:"-"`
	ServerSeq   uint64    `json:"-"`
}

type MessagesResponse struct {
	Messages []Message `json:"messages"`
	HasMore  bool      `json:"has_more"`
}

type ThreadResponse struct {
	RootID   string    `json:"root_id"`
	Messages []Message `json:"messages"`
	HasMore  bool      `json:"has_more"`
}

type ReadCursor struct {
	ConversationID    string  `json:"conversation_id"`
	MemberID          string  `json:"member_id"`
	LastReadMessageID *string `json:"last_read_message_id"`
	LastReadAt        *string `json:"last_read_at"`
	UpdatedAt         string  `json:"updated_at"`
}

type ReadResponse struct {
	ReadCursor ReadCursor `json:"read_cursor"`
}

type Conversation struct {
	ID            string           `json:"id"`
	Kind          ConversationKind `json:"kind"`
	Name          *string          `json:"name"`
	Topic         *string          `json:"topic"`
	MemberIDs     []string         `json:"member_ids"`
	CreatedAt     string           `json:"created_at"`
	LastMessageAt *string          `json:"last_message_at"`
	ArchivedAt    *string          `json:"archived_at"`
	// Internal fields.
	RemoteID  string    `json:"-"`
	DMKey     string    `json:"-"`
	SyncState SyncState `json:"-"`
}

type ConversationSummary struct {
	Conversation Conversation `json:"conversation"`
	LastMessage  *Message     `json:"last_message"`
	ReadCursor   *ReadCursor  `json:"read_cursor"`
}

type ConversationsResponse struct {
	Conversations []ConversationSummary `json:"conversations"`
	Total         int                   `json:"total"`
	HasMore       bool                  `json:"has_more"`
	Capabilities  Capabilities          `json:"capabilities"`
}

type ConversationDetails struct {
	Conversation Conversation `json:"conversation"`
	Members      []Member     `json:"members"`
	ReadCursors  []ReadCursor `json:"read_cursors"`
	Capabilities Capabilities `json:"capabilities"`
}

type Page struct {
	BeforeID string
	AfterID  string
	Limit    int
}

type SendInput struct {
	LocalComposer     []byte   `json:"-"`
	Body              string   `json:"body"`
	RootID            *string  `json:"root_id,omitempty"`
	Mentions          []string `json:"mentions,omitempty"`
	AlsoSendToChannel bool     `json:"also_send_to_channel,omitempty"`
	AsBotID           *string  `json:"as_bot_id,omitempty"`
	ClientMsgID       string   `json:"client_msg_id,omitempty"`
	AsyncWakes        bool     `json:"-"`
}

type DeliveryStatus string

const (
	DeliverySent    DeliveryStatus = "sent"
	DeliveryPending DeliveryStatus = "pending"
	DeliveryUnknown DeliveryStatus = "unknown"
)

type SendResult struct {
	Message  Message        `json:"message"`
	Delivery DeliveryStatus `json:"delivery"`
}

type Reaction struct {
	Emoji     string   `json:"emoji"`
	MemberIDs []string `json:"member_ids"`
}

// WireReactionAggregate decodes reaction aggregate entries from both snake_case
// HTTP/event payloads ("member_ids") and PascalCase Go event payloads ("MemberIDs").
type WireReactionAggregate struct {
	Emoji     string   `json:"emoji"`
	Count     int      `json:"count"`
	Mine      bool     `json:"mine"`
	MemberIDs []string `json:"member_ids"`
}

func (a *WireReactionAggregate) UnmarshalJSON(data []byte) error {
	var raw struct {
		Emoji          string   `json:"emoji"`
		Count          int      `json:"count"`
		Mine           bool     `json:"mine"`
		MemberIDs      []string `json:"member_ids"`
		MemberIDsCamel []string `json:"MemberIDs"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	a.Emoji = raw.Emoji
	a.Count = raw.Count
	a.Mine = raw.Mine
	if raw.MemberIDs != nil {
		a.MemberIDs = raw.MemberIDs
	} else if raw.MemberIDsCamel != nil {
		a.MemberIDs = raw.MemberIDsCamel
	} else {
		a.MemberIDs = []string{}
	}
	return nil
}

type WireReactionUpdatedPayload struct {
	Type           string          `json:"type"`
	ConversationID string          `json:"conversation_id"`
	MessageID      string          `json:"message_id"`
	MemberID       string          `json:"member_id"`
	Emoji          string          `json:"emoji"`
	On             bool            `json:"on"`
	Reactions      json.RawMessage `json:"reactions"`
}

type MentionCandidate struct {
	Member             Member `json:"member"`
	ConversationMember bool   `json:"conversation_member"`
}

type CreateChannelInput struct {
	Name         string   `json:"name"`
	Topic        *string  `json:"topic,omitempty"`
	MemberIDs    []string `json:"member_ids"`
	AsBotID      *string  `json:"as_bot_id,omitempty"`
	Discoverable bool     `json:"discoverable,omitempty"`
}

type UpdateConversationInput struct {
	Name         *string `json:"name,omitempty"`
	Topic        *string `json:"topic,omitempty"`
	AsBotID      *string `json:"as_bot_id,omitempty"`
	Discoverable *bool   `json:"discoverable,omitempty"`
}

type HomeKind string

const (
	HomeKindNeedsYou    HomeKind = "needs_you"
	HomeKindMention     HomeKind = "mention"
	HomeKindThreadReply HomeKind = "thread_reply"
)

type HomeItem struct {
	ID             string   `json:"id"`
	Kind           HomeKind `json:"kind"`
	ConversationID string   `json:"conversation_id"`
	Message        Message  `json:"message"`
	Done           bool     `json:"done"`
}

// ReceiptPhase matches PR #25 ImReceiptPhase (local 7-stage ladder + remote 4-stage subset).
type ReceiptPhase string

const (
	PhasePickedUp   ReceiptPhase = "picked_up"
	PhaseThinking   ReceiptPhase = "thinking"
	PhaseWorking    ReceiptPhase = "working"
	PhaseDelegating ReceiptPhase = "delegating"
	PhaseNeedsYou   ReceiptPhase = "needs_you"
	PhaseDone       ReceiptPhase = "done"
	PhaseFailed     ReceiptPhase = "failed"
)

// DispatchState matches PR #25 ImDispatch.
type DispatchState string

const (
	DispatchQueued    DispatchState = "queued"
	DispatchFailed    DispatchState = "failed"
	DispatchOffline   DispatchState = "offline"
	DispatchPaused    DispatchState = "paused"
	DispatchCancelled DispatchState = "cancelled"
)

// Receipt matches PR #25 ImReceipt.
type Receipt struct {
	MessageID     string         `json:"message_id"`
	BotMemberID   string         `json:"bot_member_id"`
	Phase         *ReceiptPhase  `json:"phase"`
	Dispatch      *DispatchState `json:"dispatch"`
	StatusDetail  string         `json:"status_detail,omitempty"`
	QueuePosition *int           `json:"queue_position"`
	UpdatedAt     string         `json:"updated_at"`
	Request       *RequestInfo   `json:"request,omitempty"` // only with messages that run on the request store
}

// RequestInfo is what Retry needs to know about the request behind a message.
type RequestInfo struct {
	ID     string `json:"id"`
	Epoch  int    `json:"epoch"` // the run that Retry has to name
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
	Retry  bool   `json:"retry"` // whether Retry is possible now
}

// WorkingBarItem represents an active bot work-item chip for the PR #25 Working Bar.
type WorkingBarItem struct {
	ConversationID string         `json:"conversation_id"`
	MessageID      string         `json:"message_id"`
	BotMemberID    string         `json:"bot_member_id"`
	BotDisplayName string         `json:"bot_display_name"`
	IsLocal        bool           `json:"is_local"`
	Phase          *ReceiptPhase  `json:"phase"`
	Dispatch       *DispatchState `json:"dispatch"`
	QueuePosition  *int           `json:"queue_position"`
	StatusDetail   string         `json:"status_detail,omitempty"`
	UpdatedAt      string         `json:"updated_at"`
}

// LaterItem matches PR #26 ImLaterItem.
type LaterItem struct {
	ID             string  `json:"id"`
	ConversationID string  `json:"conversation_id"`
	Message        Message `json:"message"`
	SavedAt        string  `json:"saved_at"`
	Done           bool    `json:"done"`
}

// Draft matches PR #26 ImDraft.
type Draft struct {
	Revision       int64   `json:"revision"`
	ConversationID string  `json:"conversation_id"`
	RootID         *string `json:"root_id"`
	Body           string  `json:"body"`
	UpdatedAt      string  `json:"updated_at"`
}

// ForwardInput matches PR #26 ImForwardInput.
type ForwardInput struct {
	SourceConversationID      string   `json:"source_conversation_id"`
	MessageIDs                []string `json:"message_ids"`
	DestinationConversationID string   `json:"destination_conversation_id"`
	Note                      *string  `json:"note,omitempty"`
	AsBotID                   *string  `json:"as_bot_id,omitempty"`
}

// PinRecord represents a pinned message in a conversation.
type PinRecord struct {
	ConversationID string  `json:"conversation_id"`
	MessageID      string  `json:"message_id"`
	PinnedBy       string  `json:"pinned_by"`
	PinnedAt       string  `json:"pinned_at"`
	Message        Message `json:"message"`
}

// --- Clean Dependency Interfaces (Zero Circular Imports for M5 Assembly) ---

// WSBroadcaster delivers typed outbound frames to connected Web/Desktop WS clients.
type WSBroadcaster interface {
	Broadcast(msg ws.OutboundMessage)
}

// EventPublisher publishes domain events onto the in-process Host event bus.
type EventPublisher interface {
	Publish(ev bus.Event)
}

// BotWakeRequest describes a local Bot wake triggered by an IM DM or @mention.
// IntentID is the stable durable wake-intent identifier for downstream deduplication (R2-14).
// When multiple backlogged messages exist for the same bot and conversation, they are coalesced
// into a single BotWakeRequest with Messages in chronological order and a prompt-cache-friendly
// PromptEnvelope carrying immutable minute-level absolute timestamps and a pa.channel.read hint.
type BotWakeRequest struct {
	SelfMemberID   string `json:"-"`
	DeliveryID     string // set by the caller when it keeps track of the delivery
	IntentID       string
	Attempt        int
	Conversation   Conversation
	Message        Message
	Messages       []Message
	CoalescedCount int
	TruncatedCount int
	DeliveredAt    time.Time
	PromptEnvelope string
	DisplayText    string // Original message before local prompt-only notes.
	Items          []map[string]any
	BotMember      Member
	LocalBotID     string
	IsRemote       bool
	HopCount       int
}

// BotWakeResult reports the immediate dispatch outcome from the PA Bot engine.
type BotWakeResult struct {
	Phase         *ReceiptPhase
	Dispatch      *DispatchState
	QueuePosition *int
	StatusDetail  string
}

// BotWakeDriver integrates with internal/pa without creating a package import cycle.
type BotWakeDriver interface {
	WakeBot(ctx context.Context, req BotWakeRequest) (BotWakeResult, error)
}

// TranslationDriver integrates optionally with internal/translate without circular imports.
type TranslationDriver interface {
	TranslateOutgoing(ctx context.Context, conversationID, body string) (string, bool, error)
}

// --- Validation Helpers ---

func ValidateHandle(handle string) error {
	if !handleRegex.MatchString(handle) {
		return NewHostError(HostErrInvalidArgument, errors.New("invalid handle"))
	}
	return nil
}

func ValidateDisplayName(name string) error {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > 128 || len(trimmed) > 128 {
		return NewHostError(HostErrInvalidArgument, errors.New("invalid display_name"))
	}
	return nil
}

func ValidateDeviceLabel(label string) error {
	trimmed := strings.TrimSpace(label)
	if trimmed == "" || len(trimmed) > 128 {
		return NewHostError(HostErrInvalidArgument, errors.New("invalid device_label"))
	}
	return nil
}

func ValidatePublicKey(pub string) (ed25519.PublicKey, error) {
	if len(pub) != 43 {
		return nil, NewHostError(HostErrInvalidArgument, errors.New("public_key must be 43 base64url chars"))
	}
	raw, err := base64.RawURLEncoding.DecodeString(pub)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, NewHostError(HostErrInvalidArgument, errors.New("invalid ed25519 public_key"))
	}
	return ed25519.PublicKey(raw), nil
}

func ValidateClientMsgID(id string) error {
	if !clientMsgIDRegex.MatchString(id) {
		return NewHostError(HostErrInvalidArgument, errors.New("invalid client_msg_id"))
	}
	return nil
}

func ValidateNonce(nonce string) bool {
	return nonceRegex.MatchString(nonce)
}

func ValidateEntityID(id string) bool {
	return entityIDRegex.MatchString(id)
}

func ValidateLocalBotID(id string) bool {
	return localBotIDRegex.MatchString(id)
}

func ValidateBotSelection(ids []string) bool {
	if len(ids) < 1 || len(ids) > MaxBotSelection {
		return false
	}
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if !ValidateLocalBotID(id) {
			return false
		}
		if _, dup := seen[id]; dup {
			return false
		}
		seen[id] = struct{}{}
	}
	return true
}

func ValidateMessageBody(body string) error {
	if !utf8.ValidString(body) {
		return NewHostError(HostErrInvalidArgument, errors.New("message body must be valid UTF-8"))
	}
	if len(body) > MaxMessageBodyBytes {
		return NewHostError(HostErrInvalidArgument, errors.New("message body exceeds 32768 bytes"))
	}
	if strings.TrimSpace(body) == "" {
		return NewHostError(HostErrInvalidArgument, errors.New("message body must not be empty"))
	}
	return nil
}

func ValidateChannelName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || len(trimmed) > 128 {
		return "", NewHostError(HostErrInvalidArgument, errors.New("invalid channel name"))
	}
	return trimmed, nil
}

func ValidateTopic(topic *string) error {
	if topic == nil {
		return nil
	}
	if len(*topic) > 512 {
		return NewHostError(HostErrInvalidArgument, errors.New("topic exceeds 512 bytes"))
	}
	return nil
}

// ValidateServerURL enforces PR #20/#26 origin-only server address rules:
// https:// origin only, or http:// strictly on loopback (localhost, 127.0.0.1, ::1),
// with no path (except optional "/"), query, fragment, or userinfo.
func ValidateServerURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", NewHostError(HostErrInvalidArgument, errors.New("server_url is required"))
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", NewHostError(HostErrInvalidArgument, errors.New("invalid server_url"))
	}
	if u.Path != "" && u.Path != "/" {
		return "", NewHostError(HostErrInvalidArgument, errors.New("server_url must not include a path"))
	}
	scheme := strings.ToLower(u.Scheme)
	host := u.Hostname()
	if host == "" {
		return "", NewHostError(HostErrInvalidArgument, errors.New("server_url missing host"))
	}
	switch scheme {
	case "https":
		// Allowed for any host.
	case "http":
		if !isLoopbackHostname(host) {
			return "", NewHostError(HostErrInvalidArgument, errors.New("http server_url requires loopback host"))
		}
	default:
		return "", NewHostError(HostErrInvalidArgument, errors.New("server_url scheme must be https or loopback http"))
	}
	origin := scheme + "://" + strings.ToLower(u.Host)
	return origin, nil
}

// isStrictLoopbackHost enforces the exact M0 loopback allowlist (127.0.0.1, localhost, ::1)
// rather than the entire 127.0.0.0/8 range (P2-4).
func isStrictLoopbackHost(host string) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

func isLoopbackHostname(host string) bool {
	return isStrictLoopbackHost(host)
}

// NormalizePage validates S6 pagination parameters (before_id XOR after_id, limit 1..100 default 50).
func NormalizePage(p Page) (Page, error) {
	if p.BeforeID != "" && p.AfterID != "" {
		return Page{}, NewHostError(HostErrInvalidArgument, errors.New("before_id and after_id are mutually exclusive"))
	}
	if p.BeforeID != "" && !validReadID(p.BeforeID) {
		return Page{}, NewHostError(HostErrInvalidArgument, errors.New("invalid before_id"))
	}
	if p.AfterID != "" && !validReadID(p.AfterID) {
		return Page{}, NewHostError(HostErrInvalidArgument, errors.New("invalid after_id"))
	}
	if p.Limit == 0 {
		p.Limit = DefaultPageLimit
	}
	if p.Limit < 1 || p.Limit > MaxPageLimit {
		return Page{}, NewHostError(HostErrInvalidArgument, errors.New("limit must be between 1 and 100"))
	}
	return p, nil
}

// CanonicalDMKey returns the deterministic sorted DM pair key.
func CanonicalDMKey(a, b string) string {
	if a < b {
		return a + ":" + b
	}
	return b + ":" + a
}

// DedupStrings returns a non-nil deduplicated slice preserving first-seen order.
func DedupStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}
