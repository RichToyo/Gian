// Package slackbridge implements the embedded Local Gian Host Direct-to-Slack Bridge.
//
// Per-bot Slack apps connect local SQLite conversations across hosts.
// The legacy remote IM plane is never mirrored.
package slackbridge

import (
	"context"
	"errors"
	"fmt"
	"net"
	"regexp"
	"strings"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

const (
	DefaultSlackAPIBaseURL       = "https://slack.com/api"
	DefaultThinkingEmoji         = "eyes"
	DefaultFallbackThinkingEmoji = "hourglass_flowing_sand"
	DefaultDoneEmoji             = "white_check_mark"
	DefaultKeychainServiceName   = "ai.gian.host.slack-bridge"
	EventTopicStatus             = "slack_bridge:status"
)

// Stable machine-readable error codes returned alongside human-readable error strings.
const (
	ErrCodeInvalidAuth     = "invalid_auth"
	ErrCodeMissingScope    = "missing_scope"
	ErrCodeUserNotFound    = "user_not_found"
	ErrCodeChannelNotFound = "channel_not_found"
	ErrCodeRateLimited     = "rate_limited"
	ErrCodeNetwork         = "network"
	ErrCodeHTTPError       = "http_error"
	ErrCodeMissingToken    = "missing_token"
	ErrCodeAuthFailed      = "auth_failed"
	ErrCodeSlackError      = "slack_error"
	ErrCodeUnknown         = "unknown"
)

// ConnectionState describes the live Socket Mode status of a Slack app stream.
type ConnectionState string

const (
	ConnStateUnconfigured ConnectionState = "unconfigured"
	ConnStateStopped      ConnectionState = "stopped"
	ConnStateConnecting   ConnectionState = "connecting"
	ConnStateConnected    ConnectionState = "connected"
	ConnStateError        ConnectionState = "error"
)

// MemberProfile describes a Gian-IM member (human owner or local bot) for formatting and mentions.
type MemberProfile struct {
	ID          string
	Kind        c.ActorKind
	Handle      string
	DisplayName string
	AvatarURL   string
}

// Actor returns the contract.Actor identity for this profile.
func (m MemberProfile) Actor() c.Actor {
	kind := m.Kind
	if kind == "" {
		kind = c.Human
	}
	return c.Actor{Kind: kind, ID: m.ID}
}

// LocalBotInfo describes a local PA bot hosted on this machine.
type LocalBotInfo struct {
	ID          string
	MemberID    string
	Handle      string
	DisplayName string
	AvatarURL   string
}

// WorkingStatusEvent represents a live bot receipt / working-phase transition
// emitted by local gian-host.
type WorkingStatusEvent struct {
	ConversationID string
	MessageID      string
	RootID         string
	BotMemberID    string
	LocalBotID     string
	Phase          string // picked_up, thinking, working, delegating, needs_you, done, failed
	StatusDetail   string
}

// HostAdapter binds the embedded Slack bridge directly to gian-host's local IM V2 plane
// and receipt/working-status stream without any loopback HTTP hop or VPS enrollment.
type HostAdapter interface {
	SetSlackDirectory([]MemberProfile)
	SyncLocalBotSlackAvatar(ctx context.Context, botID, avatarURL string)
	SlackChannelReady(context.Context, c.Conversation)
	LocalClient() sdk.Client
	SendLocalMessageAt(ctx context.Context, cmd c.SendMessageCmd, createdAt time.Time) (c.Message, error)
	LocalChannelMembers(context.Context, string) ([]c.Member, error)
	LocalCompanyID() string
	LocalOwner() c.Actor
	OwnerProfile() MemberProfile
	ListLocalBots() []LocalBotInfo
	LookupLocalBot(idOrMemberID string) (LocalBotInfo, bool)
	OpenLocalDM(ctx context.Context, botID string) (c.Conversation, error)
	IsLocalConversation(convID string) bool
	SubscribeReceipts(buf int) (<-chan WorkingStatusEvent, func())
}

// BridgeConfig stores non-secret configuration persisted in SQLite.
// Slack tokens are NEVER stored here; they live exclusively in SecretStore.
type BridgeConfig struct {
	Enabled          bool              `json:"enabled"`
	OwnerSlackUserID string            `json:"ownerSlackUserId"`
	ThinkingEmoji    string            `json:"thinkingEmoji"`
	DoneEmoji        string            `json:"doneEmoji"`
	AutoChannels     bool              `json:"autoChannels"`
	ChannelMap       map[string]string `json:"channelMap,omitempty"`
}

// BotBinding stores non-secret metadata for a local bot's dedicated Slack App.
// Tokens live exclusively in SecretStore.
type BotBinding struct {
	BotID            string `json:"botId"`
	GianMemberID     string `json:"gianMemberId"`
	DisplayName      string `json:"displayName"`
	SlackAppID       string `json:"slackAppId"`
	SlackBotUserID   string `json:"slackBotUserId"`
	SlackBotID       string `json:"slackBotId"`
	SlackDMChannelID string `json:"dmChannelId"`
	UpdatedAt        string `json:"updatedAt,omitempty"`
}

// BotAppConfig combines non-secret BotBinding metadata with in-memory tokens
// resolved from SecretStore for runtime execution only (never serialized to API/logs/SQLite).
type BotAppConfig struct {
	BotID            string
	GianMemberID     string
	DisplayName      string
	SlackAppID       string
	SlackBotUserID   string
	SlackBotID       string
	SlackDMChannelID string
	SlackBotToken    string
	SlackAppToken    string
}

// PrimaryAppStatus reports redacted live status for the optional primary Slack App
// (used for optional local-channel bridging and/or owner user-token posting).
type PrimaryAppStatus struct {
	Configured      bool            `json:"configured"`
	BotTokenSet     bool            `json:"botTokenSet"`
	BotTokenMasked  string          `json:"botTokenMasked,omitempty"`
	AppTokenSet     bool            `json:"appTokenSet"`
	AppTokenMasked  string          `json:"appTokenMasked,omitempty"`
	SlackBotUserID  string          `json:"slackBotUserId,omitempty"`
	SlackBotID      string          `json:"slackBotId,omitempty"`
	ConnectionState ConnectionState `json:"connectionState"`
	LastError       string          `json:"lastError,omitempty"`
	ErrorCode       string          `json:"errorCode,omitempty"`
	ConnectedAt     string          `json:"connectedAt,omitempty"`
}

// BotStatus reports redacted live status for a single local Gian bot.
type BotStatus struct {
	BotID           string          `json:"botId"`
	MemberID        string          `json:"memberId"`
	DisplayName     string          `json:"displayName"`
	Handle          string          `json:"handle,omitempty"`
	Configured      bool            `json:"configured"`
	SlackAppID      string          `json:"slackAppId,omitempty"`
	SlackBotUserID  string          `json:"slackBotUserId,omitempty"`
	SlackBotID      string          `json:"slackBotId,omitempty"`
	DMChannelID     string          `json:"dmChannelId,omitempty"`
	DMError         string          `json:"dmError,omitempty"`
	DMErrorCode     string          `json:"dmErrorCode,omitempty"`
	GianConvID      string          `json:"gianConvId,omitempty"`
	BotTokenSet     bool            `json:"botTokenSet"`
	BotTokenMasked  string          `json:"botTokenMasked,omitempty"`
	AppTokenSet     bool            `json:"appTokenSet"`
	AppTokenMasked  string          `json:"appTokenMasked,omitempty"`
	ConnectionState ConnectionState `json:"connectionState"`
	LastError       string          `json:"lastError,omitempty"`
	ErrorCode       string          `json:"errorCode,omitempty"`
	ConnectedAt     string          `json:"connectedAt,omitempty"`
}

// LocalChannelMappingStatus describes a local-only conversation mapped to a Slack channel.
type LocalChannelMappingStatus struct {
	GianConvID     string `json:"gianConvId"`
	SlackChannelID string `json:"slackChannelId"`
	Name           string `json:"name,omitempty"`
	Kind           string `json:"kind,omitempty"`
}

// LocalChannelInfo describes a non-archived local-only channel conversation that is not yet mapped to Slack.
type LocalChannelInfo struct {
	GianConvID string `json:"gianConvId"`
	Name       string `json:"name,omitempty"`
	Kind       string `json:"kind,omitempty"`
}

// BridgeStatus is the redacted JSON response for GET /api/slack-bridge/status.
type BridgeStatus struct {
	PrimaryAudit          PrimaryAudit                `json:"primaryManifestAudit"`
	ManagementWarning     *ManagementWarning          `json:"managementWarning,omitempty"`
	ManagementWarnings    []ManagementWarning         `json:"managementWarnings,omitempty"`
	Syncing               bool                        `json:"syncing"`
	LastSyncAt            string                      `json:"lastSyncAt,omitempty"`
	HasUserToken          bool                        `json:"hasUserToken"`
	HasConfigurationToken bool                        `json:"hasConfigurationToken"`
	HasRefreshToken       bool                        `json:"hasRefreshToken"`
	SyncErrorCode         string                      `json:"syncErrorCode,omitempty"`
	UndeliveredReplies    []UndeliveredReply          `json:"undeliveredReplies,omitempty"`
	UndeliveredMore       int                         `json:"undeliveredMore,omitempty"`
	Enabled               bool                        `json:"enabled"`
	Running               bool                        `json:"running"`
	OwnerSlackUserID      string                      `json:"ownerSlackUserId"`
	ThinkingEmoji         string                      `json:"thinkingEmoji"`
	DoneEmoji             string                      `json:"doneEmoji"`
	AutoChannels          bool                        `json:"autoChannels"`
	SecretBackend         string                      `json:"secretBackend"`
	PrimaryApp            PrimaryAppStatus            `json:"primaryApp"`
	Bots                  []BotStatus                 `json:"bots"`
	LocalChannelMappings  []LocalChannelMappingStatus `json:"localChannelMappings"`
	UnmappedLocalChannels []LocalChannelInfo          `json:"unmappedLocalChannels"`
}

// StatusChangeEvent is published on the host event bus / WebSocket (topic "slack_bridge:status")
// whenever the bridge, primary app, or a bot changes live connection state.
type StatusChangeEvent struct {
	Type            string          `json:"type"`
	Target          string          `json:"target"` // "bot", "primary", or "bridge"
	BotID           string          `json:"botId,omitempty"`
	ConnectionState ConnectionState `json:"connectionState,omitempty"`
	LastError       string          `json:"lastError,omitempty"`
	ErrorCode       string          `json:"errorCode,omitempty"`
	ConnectedAt     string          `json:"connectedAt,omitempty"`
	Running         bool            `json:"running"`
	Enabled         bool            `json:"enabled"`
}

// ConfigUpdateRequest is the request payload for PUT /api/slack-bridge/config.
type ConfigUpdateRequest struct {
	ConfigurationToken *string           `json:"configurationToken,omitempty"`
	RefreshToken       *string           `json:"refreshToken,omitempty"`
	UserToken          *string           `json:"userToken,omitempty"`
	Enabled            *bool             `json:"enabled,omitempty"`
	OwnerSlackUserID   *string           `json:"ownerSlackUserId,omitempty"`
	PrimaryBotToken    *string           `json:"primaryBotToken,omitempty"`
	PrimaryAppToken    *string           `json:"primaryAppToken,omitempty"`
	PrimaryUserToken   *string           `json:"primaryUserToken,omitempty"`
	ThinkingEmoji      *string           `json:"thinkingEmoji,omitempty"`
	DoneEmoji          *string           `json:"doneEmoji,omitempty"`
	AutoChannels       *bool             `json:"autoChannels,omitempty"`
	ChannelMap         map[string]string `json:"channelMap,omitempty"`
}

// BotUpsertRequest is the request payload for PUT /api/slack-bridge/bots/{botId}.
type BotUpsertRequest struct {
	SlackAppID  *string `json:"slackAppId,omitempty"`
	BotToken    *string `json:"botToken,omitempty"`
	AppToken    *string `json:"appToken,omitempty"`
	DMChannelID *string `json:"dmChannelId,omitempty"`
	Verify      bool    `json:"verify,omitempty"`
}

// BotTestRequest is the optional request payload for POST /api/slack-bridge/bots/{botId}/test.
type BotTestRequest struct {
	BotToken         string `json:"botToken,omitempty"`
	AppToken         string `json:"appToken,omitempty"`
	OwnerSlackUserID string `json:"ownerSlackUserId,omitempty"`
}

// VerificationStepResult reports the outcome of one Slack API verification step.
type VerificationStepResult struct {
	OK        bool   `json:"ok"`
	Skipped   bool   `json:"skipped,omitempty"`
	Error     string `json:"error,omitempty"`
	ErrorCode string `json:"errorCode,omitempty"`
}

// BotTestResult is the redacted response for POST /api/slack-bridge/bots/{botId}/test
// and optional verification on PUT /api/slack-bridge/bots/{botId}.
type BotTestResult struct {
	OK             bool                   `json:"ok"`
	BotID          string                 `json:"botId"`
	Team           string                 `json:"team,omitempty"`
	TeamID         string                 `json:"teamId,omitempty"`
	BotUser        string                 `json:"botUser,omitempty"`
	SlackBotUserID string                 `json:"slackBotUserId,omitempty"`
	SlackBotID     string                 `json:"slackBotId,omitempty"`
	DMChannelID    string                 `json:"dmChannelId,omitempty"`
	AuthTest       VerificationStepResult `json:"authTest"`
	SocketMode     VerificationStepResult `json:"socketMode"`
	DMOpen         VerificationStepResult `json:"dmOpen"`
}

// PrimaryTestRequest is the optional request payload for POST /api/slack-bridge/primary/test.
type PrimaryTestRequest struct {
	BotToken  string `json:"botToken,omitempty"`
	AppToken  string `json:"appToken,omitempty"`
	UserToken string `json:"userToken,omitempty"`
}

// PrimaryTestResult is the redacted response for POST /api/slack-bridge/primary/test.
type PrimaryTestResult struct {
	OK             bool                   `json:"ok"`
	Team           string                 `json:"team,omitempty"`
	TeamID         string                 `json:"teamId,omitempty"`
	BotUser        string                 `json:"botUser,omitempty"`
	SlackBotUserID string                 `json:"slackBotUserId,omitempty"`
	SlackBotID     string                 `json:"slackBotId,omitempty"`
	UserDisplay    string                 `json:"userDisplay,omitempty"`
	UserID         string                 `json:"userId,omitempty"`
	AuthTest       VerificationStepResult `json:"authTest"`
	SocketMode     VerificationStepResult `json:"socketMode"`
	UserAuth       VerificationStepResult `json:"userAuth"`
}

// NormalizeThinkingEmoji trims whitespace and optional leading/trailing ':' characters.
// Empty input defaults to DefaultThinkingEmoji; "off" or "none" normalize to "off".
func NormalizeThinkingEmoji(raw string) string {
	return normalizeEmojiSetting(raw, DefaultThinkingEmoji)
}

// NormalizeDoneEmoji trims whitespace and optional leading/trailing ':' characters.
// Empty input defaults to DefaultDoneEmoji; "off" or "none" normalize to "off".
func NormalizeDoneEmoji(raw string) string {
	return normalizeEmojiSetting(raw, DefaultDoneEmoji)
}

func normalizeEmojiSetting(raw, defaultVal string) string {
	v := strings.TrimSpace(raw)
	v = strings.Trim(v, ":")
	v = strings.TrimSpace(v)
	if v == "" {
		return defaultVal
	}
	if strings.EqualFold(v, "off") || strings.EqualFold(v, "none") {
		return "off"
	}
	return v
}

// RedactToken returns a safe masked representation (prefix + last 4 characters)
// for UI display. Plaintext Slack tokens are never returned over HTTP APIs.
func RedactToken(tok string) string {
	t := strings.TrimSpace(tok)
	if t == "" {
		return ""
	}
	if len(t) < 12 {
		return "****"
	}
	prefix := t[:4]
	if idx := strings.IndexByte(t, '-'); idx > 0 && idx <= 6 {
		prefix = t[:idx+1]
	}
	return prefix + "..." + t[len(t)-4:]
}

var (
	reSlackSecretToken = regexp.MustCompile(`(?:xoxe\.xoxp|xox[baprse]|xapp)-[A-Za-z0-9_.-]+`)
	reSlackWSSURL      = regexp.MustCompile(`wss://[^\s"'<>]+`)
	reSlackMemberID    = regexp.MustCompile(`^[UW][A-Z0-9_]{3,31}$`)
)

// ValidateOwnerSlackUserID validates that a non-empty Slack member ID starts with U or W
// and contains only uppercase ASCII letters, digits, or underscores. Empty string is allowed (clears it).
func ValidateOwnerSlackUserID(raw string) error {
	v := strings.TrimSpace(raw)
	if v == "" {
		return nil
	}
	if !reSlackMemberID.MatchString(v) {
		return &ValidationError{Message: fmt.Sprintf("ownerSlackUserId must be a Slack member ID starting with U or W (e.g. U0123456789)")}
	}
	return nil
}

// ClassifyErrorCode maps a Slack API, HTTP, or transport error into a stable machine-readable code
// for UI error banners and field highlighting.
func ClassifyErrorCode(err error) string {
	if err == nil {
		return ""
	}
	var apiErr *SlackAPIError
	if errors.As(err, &apiErr) {
		switch strings.ToLower(strings.TrimSpace(apiErr.Code)) {
		case "invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive", "invalid_token", "org_login_required":
			return ErrCodeInvalidAuth
		case "missing_scope", "not_allowed_token_type":
			return ErrCodeMissingScope
		case "user_not_found", "users_not_found", "cannot_dm_bot", "user_disabled":
			return ErrCodeUserNotFound
		case "channel_not_found", "not_in_channel", "is_archived", "cant_invite_self":
			return ErrCodeChannelNotFound
		case "ratelimited":
			return ErrCodeRateLimited
		default:
			return ErrCodeSlackError
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return ErrCodeNetwork
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return ErrCodeNetwork
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "token required"), strings.Contains(msg, "token is required") || strings.Contains(msg, "token missing"):
		return ErrCodeMissingToken
	case strings.Contains(msg, "http 429") || strings.Contains(msg, "ratelimited"):
		return ErrCodeRateLimited
	case strings.Contains(msg, "http 401") || strings.Contains(msg, "invalid_auth") || strings.Contains(msg, "not_authed") || strings.Contains(msg, "token_revoked"):
		return ErrCodeInvalidAuth
	case strings.Contains(msg, "missing_scope") || strings.Contains(msg, "not_allowed_token_type"):
		return ErrCodeMissingScope
	case strings.Contains(msg, "user_not_found") || strings.Contains(msg, "users_not_found"):
		return ErrCodeUserNotFound
	case strings.Contains(msg, "channel_not_found") || strings.Contains(msg, "not_in_channel"):
		return ErrCodeChannelNotFound
	case strings.Contains(msg, "transport error") || strings.Contains(msg, "dial ") || strings.Contains(msg, "connection refused") || strings.Contains(msg, "no such host") || strings.Contains(msg, "timeout") || strings.Contains(msg, "eof"):
		return ErrCodeNetwork
	case strings.Contains(msg, "http "):
		return ErrCodeHTTPError
	default:
		return ErrCodeUnknown
	}
}

// SanitizeError scrubs any Slack tokens or signed Socket Mode WSS URLs from error strings.
func SanitizeError(err error) string {
	if err == nil {
		return ""
	}
	return SanitizeString(err.Error())
}

// SanitizeString scrubs any Slack tokens or signed Socket Mode WSS URLs from a string.
func SanitizeString(s string) string {
	s = reSlackSecretToken.ReplaceAllString(s, "[REDACTED]")
	s = reSlackWSSURL.ReplaceAllString(s, "wss://[REDACTED]")
	return s
}
