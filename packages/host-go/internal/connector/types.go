package connector

import (
	"context"
	"encoding/json"
	"errors"
)

// Domain sentinel errors returned by the Connector subsystem.
var (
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
	ID                string `json:"id"`
	BotID             string `json:"bot_id"`
	Name              string `json:"name"`
	Description       string `json:"description"`
	Wake              bool   `json:"wake"`
	CredentialVersion string `json:"credential_version"`
	RevokedAt         string `json:"revoked_at,omitempty"`
	CreatedAt         string `json:"created_at"`
	UpdatedAt         string `json:"updated_at"`
}

// CreateBindingRequest configures a new inbound connector for a bot.
// Wake defaults to false matching TS (P1-9).
type CreateBindingRequest struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Wake        *bool  `json:"wake,omitempty"`
}

// ProvisionResult is returned by CreateBinding and RotateBinding.
type ProvisionResult struct {
	Binding     Binding `json:"binding"`
	Token       string  `json:"token,omitempty"`
	SendCommand string  `json:"send_command"` // Shell-quoted send script path matching TS (P2-3)
	SendPath    string  `json:"-"`            // Raw filesystem path to send script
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
// backed by the mcp_servers SQLite table (env var names only, never secret values).
type ExternalConnector struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Transport string   `json:"transport"` // "stdio" | "streamable-http" | "sse"
	Command   string   `json:"command,omitempty"`
	Args      []string `json:"args"`
	URL       string   `json:"url,omitempty"`
	EnvKeys   []string `json:"env_keys"`
	Enabled   bool     `json:"enabled"`
	CreatedAt string   `json:"created_at"`
	UpdatedAt string   `json:"updated_at"`
}

// ConnectorHealth is returned by POST /api/connectors/{id}/health.
type ConnectorHealth struct {
	ID        string `json:"id"`
	Status    string `json:"status"` // "healthy" | "unhealthy" | "disabled" | "misconfigured"
	Detail    string `json:"detail,omitempty"`
	CheckedAt string `json:"checked_at"`
}

// ConnectorTestResult is returned by POST /api/connectors/{id}/test.
type ConnectorTestResult struct {
	ID        string `json:"id"`
	OK        bool   `json:"ok"`
	LatencyMs int64  `json:"latency_ms"`
	Message   string `json:"message"`
}
