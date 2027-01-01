package connector

import (
	"context"
	"encoding/json"
	"errors"
)

// Domain sentinel errors returned by the Connector subsystem.
var (
	ErrExpired          = errors.New("connector: binding expired")
	ErrNotFound         = errors.New("connector: not found")
	ErrInvalidArgument  = errors.New("connector: invalid argument")
	ErrUnauthorized     = errors.New("connector: unauthorized")
	ErrForbidden        = errors.New("connector: forbidden")
	ErrConflict         = errors.New("connector: conflict")
	ErrLimitExceeded    = errors.New("connector: limit exceeded")
	ErrRateLimited      = errors.New("connector: rate limited")
	ErrSocketInUse      = errors.New("connector: unix socket already owned by live host")
	ErrSocketUnsafePath = errors.New("connector: unsafe socket path")
	ErrWaitCapExceeded  = errors.New("connector: concurrent wait cap exceeded")
)

const (
	MaxActiveConnectorsTotal  = 64
	MaxActiveConnectorsPerBot = 8
	EventsPerMinutePerBot     = 12
	MaxEventBodyBytes         = 16 * 1024
	MaxEventDataBytes         = 12_000
	MaxRPCBodyBytes           = 1024 * 1024
	MaxConcurrentRPC          = 32
	TokenPrefix               = "pa1_"
)

// Binding represents a local inbound connector credential bound to a PA bot.
type Binding struct {
	ExpiresAt         *string        `json:"expires_at"`
	MaxEvents         *int           `json:"max_events"`
	AcceptedEvents    int            `json:"accepted_events"`
	RemainingEvents   *int           `json:"remaining_events"`
	RemainingSeconds  *int64         `json:"remaining_seconds"`
	RevocationReason  string         `json:"revocation_reason,omitempty"`
	ID                string         `json:"id"`
	BotID             string         `json:"bot_id"`
	Name              string         `json:"name"`
	Description       string         `json:"description"`
	Icon              string         `json:"icon,omitempty"`
	LastHeartbeatAt   *string        `json:"lastHeartbeatAt"`
	LastSeenAt        *string        `json:"lastSeenAt"`
	LastEventAt       *string        `json:"lastEventAt"`
	RecentEvents      []EventSummary `json:"recentEvents"`
	Wake              bool           `json:"wake"`
	CredentialVersion string         `json:"credential_version"`
	RevokedAt         string         `json:"revoked_at,omitempty"`
	CreatedAt         string         `json:"created_at"`
	UpdatedAt         string         `json:"updated_at"`
}

// EventSummary deliberately excludes payloads, routing keys and event IDs.
// EventSummary is one line of a connector's history: "ok" for an event the bot
// got (or a heartbeat), "listed" for one it isn't told about because it may not
// be woken, "pending", "failed" or "ambiguous"; "refused" with the reason and
// "repeated" for one that wasn't taken. Those two carry how many there were in a row.
type EventSummary struct {
	Time   string `json:"time"`
	Kind   string `json:"kind"`
	Result string `json:"result"`
	Reason string `json:"reason,omitempty"`
	Count  int    `json:"count,omitempty"`
}

// CreateBindingRequest configures a new inbound connector for a bot.
// Wake defaults to false matching TS (P1-9).
type CreateBindingRequest struct {
	TTLSeconds  *int64 `json:"ttl_seconds,omitempty"`
	ExpiresAt   string `json:"expires_at,omitempty"`
	MaxEvents   *int   `json:"max_events,omitempty"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Wake        *bool  `json:"wake,omitempty"`
}

// UpdateBindingRequest changes what is given and leaves the rest: neither the
// token nor the files of the connector are touched.
type UpdateBindingRequest struct {
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
	Icon        *string `json:"icon,omitempty"`
	Wake        *bool   `json:"wake,omitempty"`
}

// ProvisionResult is returned by CreateBinding and RotateBinding.
type ProvisionResult struct {
	Binding     Binding `json:"binding"`
	Token       string  `json:"token,omitempty"`
	SendCommand string  `json:"send_command"` // Shell-quoted send script path matching TS (P2-3)
	CurlCommand string  `json:"curl_command,omitempty"`
	SendPath    string  `json:"-"` // Raw filesystem path to send script
	Example     string  `json:"example"`
	IngressURL  string  `json:"ingress_url"`
}

// IngestedEvent is passed to BotWaker when an authenticated, non-duplicate event arrives.
type IngestedEvent struct {
	ConnectorID string         `json:"connector_id"`
	BotID       string         `json:"bot_id"`
	EventID     string         `json:"event_id"`
	Kind        string         `json:"kind"` // prefixed with "connector."
	ThreadKey   string         `json:"thread_key,omitempty"`
	ThreadRoute string         `json:"thread_route,omitempty"` // "connector-thread:<bindingId>:<threadKey>"
	Wake        bool           `json:"wake"`
	Data        map[string]any `json:"data"`
}

// BotWaker decouples connector event ingress from internal/pa.
type BotWaker interface {
	HandleConnectorEvent(ctx context.Context, ev IngestedEvent) error
}

// RPCRequest is the UDS POST /rpc request envelope.
type RPCRequest struct {
	RequestID      string          `json:"request_id"`
	CallerID       string          `json:"caller_id"`
	Method         string          `json:"method"`
	Params         json.RawMessage `json:"params"`
	IdempotencyKey string          `json:"idempotency_key,omitempty"`
}

// SchemaDocument is served by UDS GET /schema.
type SchemaDocument struct {
	Protocol  string   `json:"protocol"`
	Version   int      `json:"version"`
	Methods   []string `json:"methods"`
	Mutations []string `json:"mutations"`
	Errors    []string `json:"errors"`
}

// RPCHandler decouples UDS /rpc and /schema from internal/mcp.
type RPCHandler interface {
	Schema() SchemaDocument
	HandleRPC(ctx context.Context, req RPCRequest) (any, error)
}

// ExternalConnector represents an external MCP/connector registry entry (PR #24)
// backed by the mcp_servers SQLite table. Env is public configuration.
type ExternalConnector struct {
	ID               string            `json:"id"`
	Name             string            `json:"name"`
	Description      string            `json:"description,omitempty"`
	Icon             string            `json:"icon,omitempty"`
	Transport        string            `json:"transport"` // "stdio" | "streamable-http" | "sse"
	Command          string            `json:"command,omitempty"`
	Args             []string          `json:"args"`
	URL              string            `json:"url,omitempty"`
	EnvKeys          []string          `json:"env_keys"`
	Cwd              string            `json:"cwd,omitempty"`
	Env              map[string]string `json:"env,omitempty"`
	SecretEnvKeys    []string          `json:"secret_env_keys,omitempty"`
	Headers          map[string]string `json:"headers,omitempty"`
	SecretHeaderKeys []string          `json:"secret_header_keys,omitempty"`
	secretHeaderRefs map[string]string
	secretRefs       map[string]string
	Enabled          bool   `json:"enabled"`
	CreatedAt        string `json:"created_at"`
	UpdatedAt        string `json:"updated_at"`
}

// ExternalConnectorInput is never used as a response or persisted.
type ExternalConnectorInput struct {
	ExternalConnector
	SecretEnv     map[string]string `json:"secret_env,omitempty"`
	SecretHeaders map[string]string `json:"secret_headers,omitempty"`
	// onlySwitched: nothing but enabled changes, so no field can reveal a secret.
	onlySwitched bool
}

// ConnectorHealth is returned by POST /api/connectors/{id}/health.
type ConnectorHealth struct {
	ID         string `json:"id"`
	Status     string `json:"status"` // "healthy" | "unhealthy" | "disabled" | "misconfigured"
	Detail     string `json:"detail"`
	CheckedAt  string `json:"checked_at"`
	DurationMs int64  `json:"duration_ms"`
	// Reason names what is wrong for programs: disabled, bad_config, not_found,
	// no_start, secret_unavailable, exited, timeout, refused, no_host, certificate, no_connection,
	// http_status, not_mcp, version or tools. Empty when it is healthy.
	Reason     string `json:"reason,omitempty"`
	ExitCode   *int   `json:"exit_code,omitempty"`
	HTTPStatus int    `json:"http_status,omitempty"`
	// Scope says how far the check went: "command" only looked the command up,
	// "mcp" got an answer from the server.
	Scope string `json:"scope,omitempty"`
	// For a command: the file that is started, and the names of the variables
	// the entry asks for, given to it or not set where the Host runs.
	Command    string   `json:"command,omitempty"`
	Env        []string `json:"env,omitempty"`
	EnvMissing []string `json:"env_missing,omitempty"`
}

// ConnectorTestResult is returned by POST /api/connectors/{id}/test.
type ConnectorTestResult struct {
	ConnectorHealth
	OK        bool          `json:"ok"`
	Tools     []ToolSummary `json:"tools"`
	LatencyMs int64         `json:"latency_ms"`
	Message   string        `json:"message"`
}

type ToolSummary struct {
	Name        string `json:"name"`
	Description string `json:"description"`
}
