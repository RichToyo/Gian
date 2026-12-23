package mcp

import (
	"context"
	"encoding/json"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// MethodKind classifies each canonical Gian Tool method.
type MethodKind string

const (
	KindRead   MethodKind = "read"
	KindWrite  MethodKind = "write"
	KindAction MethodKind = "action" // Non-idempotent action (browser.evaluate); bypasses ledger
)

// Closed 22-code GianToolErrorCode set (02-proxy-mcp-im-contract.md Section 2.3).
const (
	ErrCodeInvalidArgument            = "INVALID_ARGUMENT"
	ErrCodePermissionDenied           = "PERMISSION_DENIED"
	ErrCodeNotFound                   = "NOT_FOUND"
	ErrCodeConflict                   = "CONFLICT"
	ErrCodeSessionBusy                = "SESSION_BUSY"
	ErrCodeSessionClosed              = "SESSION_CLOSED"
	ErrCodeTaskNotOpen                = "TASK_NOT_OPEN"
	ErrCodeTaskHasActiveSubtasks      = "TASK_HAS_ACTIVE_SUBTASKS"
	ErrCodeExecutorNotReady           = "EXECUTOR_NOT_READY"
	ErrCodeAgentNotReady              = "AGENT_NOT_READY"
	ErrCodeAgentDeleted               = "AGENT_DELETED"
	ErrCodeCapabilityNotSupported     = "CAPABILITY_NOT_SUPPORTED"
	ErrCodeInteractionAlreadyResolved = "INTERACTION_ALREADY_RESOLVED"
	ErrCodeInvalidInteractionResponse = "INVALID_INTERACTION_RESPONSE"
	ErrCodeDeliveryNotCancelable      = "DELIVERY_NOT_CANCELABLE"
	ErrCodeIdempotencyConflict        = "IDEMPOTENCY_CONFLICT"
	ErrCodePreconditionFailed         = "PRECONDITION_FAILED"
	ErrCodeUnknownOutcome             = "UNKNOWN_OUTCOME"
	ErrCodeCommandExpired             = "COMMAND_EXPIRED"
	ErrCodeScheduleCreateRejected     = "SCHEDULE_CREATE_REJECTED"
	ErrCodeTimeout                    = "TIMEOUT"
	ErrCodeInternalError              = "INTERNAL_ERROR"
)

// AllErrorCodes returns the exact closed 22-code error set.
func AllErrorCodes() []string {
	return []string{
		ErrCodeInvalidArgument,
		ErrCodePermissionDenied,
		ErrCodeNotFound,
		ErrCodeConflict,
		ErrCodeSessionBusy,
		ErrCodeSessionClosed,
		ErrCodeTaskNotOpen,
		ErrCodeTaskHasActiveSubtasks,
		ErrCodeExecutorNotReady,
		ErrCodeAgentNotReady,
		ErrCodeAgentDeleted,
		ErrCodeCapabilityNotSupported,
		ErrCodeInteractionAlreadyResolved,
		ErrCodeInvalidInteractionResponse,
		ErrCodeDeliveryNotCancelable,
		ErrCodeIdempotencyConflict,
		ErrCodePreconditionFailed,
		ErrCodeUnknownOutcome,
		ErrCodeCommandExpired,
		ErrCodeScheduleCreateRejected,
		ErrCodeTimeout,
		ErrCodeInternalError,
	}
}

var retryableErrorCodes = map[string]bool{
	ErrCodeSessionBusy:      true,
	ErrCodeExecutorNotReady: true,
	ErrCodeAgentNotReady:    true,
	ErrCodeTimeout:          true,
	ErrCodeInternalError:    true,
}

// ToolError is the structured error envelope inside GianToolResult.
type ToolError struct {
	Code      string         `json:"code"`
	Message   string         `json:"message"`
	Retryable bool           `json:"retryable"`
	Details   map[string]any `json:"details,omitempty"`
}

// ToolResult is the canonical GianToolResult wire envelope.
type ToolResult struct {
	OK        bool       `json:"ok"`
	RequestID string     `json:"request_id,omitempty"`
	Data      any        `json:"data,omitempty"`
	Error     *ToolError `json:"error,omitempty"`
}

func okResult(reqID string, data any) ToolResult {
	return ToolResult{
		OK:        true,
		RequestID: reqID,
		Data:      data,
	}
}

func errResult(reqID, code, msg string, details ...map[string]any) ToolResult {
	var det map[string]any
	if len(details) > 0 {
		det = details[0]
	}
	return ToolResult{
		OK:        false,
		RequestID: reqID,
		Error: &ToolError{
			Code:      code,
			Message:   msg,
			Retryable: retryableErrorCodes[code],
			Details:   det,
		},
	}
}

func retryableErrResult(reqID, code, msg string) ToolResult {
	return ToolResult{
		OK:        false,
		RequestID: reqID,
		Error: &ToolError{
			Code:      code,
			Message:   msg,
			Retryable: true,
		},
	}
}

// ActorKind identifies the credential provenance.
type ActorKind string

const (
	ActorExternalController ActorKind = "external_controller"
	ActorInternalSession    ActorKind = "internal_session"
)

// ActorRole classifies authorization tiers within ActorKind.
type ActorRole string

const (
	RoleAdmin    ActorRole = "admin"
	RoleStandard ActorRole = "standard"
	RolePABot    ActorRole = "pa_bot"
	RolePAWorker ActorRole = "pa_worker"
)

// Actor describes the authenticated caller for an MCP or UDS RPC invocation.
type Actor struct {
	CredentialID      string
	CallerID          string
	Kind              ActorKind
	ActorID           string
	SessionID         string
	BotID             string
	Role              ActorRole
	Grants            []string
	Provisional       bool
	ChannelEpochReady bool
	SearchScope       pa.SearchScope
}

// HasGrant reports whether method is in actor.Grants.
func (a Actor) HasGrant(method string) bool {
	for _, g := range a.Grants {
		if g == method {
			return true
		}
	}
	return false
}

// ToolAnnotations matches TS GianMcpToolDefinition.annotations (P1-20).
type ToolAnnotations struct {
	ReadOnlyHint    bool `json:"readOnlyHint"`
	DestructiveHint bool `json:"destructiveHint"`
	IdempotentHint  bool `json:"idempotentHint"`
	OpenWorldHint   bool `json:"openWorldHint"`
}

// ToolDefinition defines a canonical Gian MCP tool schema.
type ToolDefinition struct {
	Name        string          `json:"name"`
	Kind        MethodKind      `json:"-"`
	Description string          `json:"description"`
	Signature   string          `json:"-"`
	InputSchema map[string]any  `json:"inputSchema"`
	Annotations ToolAnnotations `json:"annotations"`
}

// BrowserRuntime decouples browser.* MCP tools from Desktop's BrowserBrokerClient.
type BrowserRuntime interface {
	CallBrowser(ctx context.Context, method string, params map[string]any, callerID, sessionID string) (json.RawMessage, error)
}

// ComputerRuntime decouples Cua Driver access checks from Desktop's ComputerBrokerClient.
type ComputerRuntime interface {
	CallComputer(ctx context.Context, method string, params map[string]any, callerID, sessionID string) (json.RawMessage, error)
}

// ChannelRuntime decouples pa.channel.* MCP tools from M5 Unified IM.
type ChannelRuntime interface {
	ReadChannel(ctx context.Context, req pa.ChannelReadRequest) (any, error)
	ReactEntry(ctx context.Context, req pa.ChannelReactRequest) (any, error)
	ReplyChannel(ctx context.Context, req pa.ChannelReplyRequest) (any, error)
	PostChannel(ctx context.Context, req pa.ChannelPostRequest) (any, error)
}

// IMRuntime decouples unified im.* MCP methods from the host's IM service.
type IMRuntime interface {
	CallIM(ctx context.Context, botID, turnID, method string, params map[string]any) (any, error)
}

// IMVerifier is optionally implemented by IMRuntime backends (such as IM V2) whose
// conversations and messages live outside legacy V1 SQLite tables.
type IMVerifier interface {
	VerifyBotConversationMembership(ctx context.Context, botID, conversationID string) error
	VerifyBotMessageMembership(ctx context.Context, botID, messageID string) error
	CheckChannelEntryOwnership(ctx context.Context, botID, targetID string, live pa.TurnOrigin) (found bool, owns bool, err error)
}

// InteractionRespondRequest carries validated interaction resolution parameters
// forwarded to an attached M2 Proxy/Session runtime before DB commit (P0-4).
type InteractionRespondRequest struct {
	SessionID      string
	InteractionID  string
	Category       string
	Decision       string
	NativeOptionID string
	Answers        map[string]any
	CallerID       string
}

// InteractionRuntime decouples interaction.respond provider execution from M2 (P0-4).
type InteractionRuntime interface {
	RespondInteraction(ctx context.Context, req InteractionRespondRequest) error
}
