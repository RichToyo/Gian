package schedule

import (
	"context"
	"encoding/json"
	"errors"
)

// Domain sentinel errors returned by the Schedules engine.
var (
	ErrNotFound             = errors.New("schedule: not found")
	ErrInvalidArgument      = errors.New("schedule: invalid argument")
	ErrIntervalTooFrequent  = errors.New("schedule: interval too frequent (minimum 5 minutes)")
	ErrRevisionConflict     = errors.New("schedule: revision conflict")
	ErrConflict             = errors.New("schedule: conflict")
	ErrConfirmationExpired  = errors.New("schedule: confirmation expired")
	ErrConfirmationRejected = errors.New("schedule: confirmation rejected")
	ErrPermissionDenied     = errors.New("schedule: permission denied")
)

const (
	StatusActive    = "active"
	StatusPaused    = "paused"
	StatusCompleted = "completed"
	StatusArchived  = "archived"

	MisfireSkip    = "skip"
	MisfireRunOnce = "run_once"

	TriggerKindCron     = "cron"
	TriggerKindOnce     = "once"
	TriggerKindInterval = "interval"

	ConfirmationPending  = "pending"
	ConfirmationApproved = "approved"
	ConfirmationRejected = "rejected"
	ConfirmationExpired  = "expired"

	MinIntervalMs = 5 * 60 * 1000          // 300,000 ms (5 minutes)
	MaxIntervalMs = 365 * 24 * 3600 * 1000 // 31,536,000,000 ms (365 days)
)

// ScheduleTrigger specifies when a schedule fires using canonical TS field names (P1-14):
// - kind="once":     {kind:"once", at:"<RFC3339>"}
// - kind="cron":     {kind:"cron", expression:"<5-field Vixie cron>"}
// - kind="interval": {kind:"interval", every_ms:300000..31536000000, anchor_at:"<RFC3339>"}
type ScheduleTrigger struct {
	Kind       string `json:"kind"`
	At         string `json:"at,omitempty"`
	Expression string `json:"expression,omitempty"`
	EveryMs    int64  `json:"every_ms,omitempty"`
	AnchorAt   string `json:"anchor_at,omitempty"`
}

// ScheduleTarget binds a schedule to either a bot or a coding session (PR #24).
type ScheduleTarget struct {
	Kind      string `json:"kind"` // "bot" | "session"
	BotID     string `json:"botId,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
}

// AttentionInboxRef identifies an inbox item and generation for CAS resolution (P0-5).
type AttentionInboxRef struct {
	ID         string `json:"id"`
	Generation int    `json:"generation"`
}

// Schedule is a persisted automation rule.
type Schedule struct {
	ID                  string          `json:"id"`
	ControlSessionID    string          `json:"control_session_id,omitempty"`
	ControlSessionTitle *string         `json:"control_session_title"`
	TargetKind          string          `json:"target_kind"`
	TargetID            string          `json:"target_id"`
	Name                string          `json:"name"`
	Prompt              string          `json:"prompt"`
	Trigger             ScheduleTrigger `json:"trigger"`
	Timezone            string          `json:"timezone"`
	OverlapPolicy       string          `json:"overlap_policy"`
	MisfirePolicy       string          `json:"misfire_policy"`
	IsolatedSession     bool            `json:"isolated_session,omitempty"`
	Status              string          `json:"status"`
	StatusReason        *string         `json:"status_reason"`
	CreatedBy           string          `json:"created_by"`
	Revision            int             `json:"revision"`
	NextRunAt           string          `json:"next_run_at,omitempty"`
	LastRunAt           string          `json:"last_run_at,omitempty"`
	ArchivedAt          *string         `json:"archived_at"`
	CreatedAt           string          `json:"created_at"`
	UpdatedAt           string          `json:"updated_at"`
}

// ScheduleRun records a single execution attempt in the crash-safe run ledger.
type ScheduleRun struct {
	ID              string  `json:"id"`
	ScheduleID      string  `json:"schedule_id"`
	TriggerKind     string  `json:"trigger_kind"` // "scheduled" | "manual"
	ExecutionMode   string  `json:"execution_mode"`
	TargetSessionID *string `json:"target_session_id"`
	TurnID          *string `json:"turn_id"`
	Status          string  `json:"status"` // "running" | "succeeded" | "failed" | "skipped" | "unknown"
	ScheduledFor    string  `json:"scheduled_for"`
	StartedAt       string  `json:"started_at,omitempty"`
	FinishedAt      string  `json:"finished_at,omitempty"`
	Summary         *string `json:"summary"`
	DeliveryID      string  `json:"delivery_id,omitempty"`
	Error           string  `json:"error,omitempty"`
	ErrorCode       *string `json:"error_code"`
	ErrorMessage    *string `json:"error_message"`
	Revision        int     `json:"revision"`
	CreatedAt       string  `json:"created_at"`
	UpdatedAt       string  `json:"updated_at"`
}

// ScheduleConfirmationControlSession carries live display metadata for the bound control session (P1-13).
type ScheduleConfirmationControlSession struct {
	ID            string  `json:"id"`
	Title         *string `json:"title"`
	AgentName     *string `json:"agent_name"`
	WorkspaceName *string `json:"workspace_name"`
}

// ScheduleConfirmationPayload matches TS @gian/shared ScheduleConfirmationPayload (P1-13).
type ScheduleConfirmationPayload struct {
	Name            string                             `json:"name"`
	Prompt          string                             `json:"prompt"`
	PromptSummary   string                             `json:"prompt_summary"`
	Trigger         ScheduleTrigger                    `json:"trigger"`
	TriggerSummary  string                             `json:"trigger_summary"`
	Timezone        string                             `json:"timezone"`
	MisfirePolicy   string                             `json:"misfire_policy"`
	IsolatedSession bool                               `json:"isolated_session,omitempty"`
	NextOccurrences []string                           `json:"next_occurrences"`
	ControlSession  ScheduleConfirmationControlSession `json:"control_session"`
	RiskNote        string                             `json:"risk_note"`
	Target          *ScheduleTarget                    `json:"target,omitempty"`
}

// ScheduleConfirmation matches TS @gian/shared ScheduleConfirmation (P1-13).
type ScheduleConfirmation struct {
	ID               string          `json:"id"`
	Status           string          `json:"status"` // "pending" | "approved" | "rejected" | "expired"
	Payload          json.RawMessage `json:"payload"`
	ControlSessionID string          `json:"control_session_id"`
	ScheduleID       *string         `json:"schedule_id"`
	Decision         string          `json:"decision,omitempty"`
	ExpiresAt        string          `json:"expires_at"`
	CreatedAt        string          `json:"created_at"`
	UpdatedAt        string          `json:"updated_at"`
	ResolvedAt       *string         `json:"resolved_at"`
}

// CreateScheduleRequest creates an active schedule directly (HTTP API / deadlines).
type CreateScheduleRequest struct {
	CreatedBy        string          `json:"-"` // Trusted caller only; REST always acts as owner.
	ControlSessionID string          `json:"control_session_id,omitempty"`
	Target           *ScheduleTarget `json:"target,omitempty"`
	Name             string          `json:"name"`
	Prompt           string          `json:"prompt"`
	Trigger          ScheduleTrigger `json:"trigger"`
	Timezone         string          `json:"timezone"`
	MisfirePolicy    string          `json:"misfire_policy,omitempty"`
	MisfirePolicyAlt string          `json:"misfirePolicy,omitempty"`
	IsolatedSession  bool            `json:"isolated_session,omitempty"`
	IdempotencyKey   string          `json:"idempotency_key,omitempty"`
}

// OriginLedgerBinding binds a bot-proposed schedule confirmation card cryptographically to its
// originating MCP `tool_requests` ledger reservation, exact confirmation ID, and immutable
// canonical proposal digest so neither binding substitution nor persisted proposal tampering can
// bypass owner confirmation invariants (R13-P1-9, R16-P1-4).
type OriginLedgerBinding struct {
	CallerID       string `json:"caller_id"`
	IdempotencyKey string `json:"idempotency_key"`
	InstanceID     string `json:"instance_id"`
	LeaseToken     string `json:"lease_token"`
	ConfirmationID string `json:"confirmation_id,omitempty"`
	ProposalDigest string `json:"proposal_digest,omitempty"`
}

// ProposeScheduleRequest creates a pending schedule confirmation card (MCP schedule.create).
type ProposeScheduleRequest struct {
	ControlSessionID      string               `json:"control_session_id,omitempty"`
	Target                *ScheduleTarget      `json:"target,omitempty"`
	Name                  string               `json:"name"`
	Prompt                string               `json:"prompt"`
	Trigger               ScheduleTrigger      `json:"trigger"`
	Timezone              string               `json:"timezone"`
	MisfirePolicy         string               `json:"misfire_policy,omitempty"`
	IsolatedSession       bool                 `json:"isolated_session,omitempty"`
	ConfirmationTimeoutMs int64                `json:"confirmation_timeout_ms,omitempty"`
	OriginLedger          *OriginLedgerBinding `json:"-"`
}

// UpdateScheduleRequest mutates an existing schedule with optimistic revision locking.
type UpdateScheduleRequest struct {
	ExpectedRevision *int             `json:"expected_revision,omitempty"`
	Name             *string          `json:"name,omitempty"`
	Prompt           *string          `json:"prompt,omitempty"`
	Trigger          *ScheduleTrigger `json:"trigger,omitempty"`
	Timezone         *string          `json:"timezone,omitempty"`
	MisfirePolicy    *string          `json:"misfire_policy,omitempty"`
	IsolatedSession  *bool            `json:"isolated_session,omitempty"`
	IdempotencyKey   string           `json:"idempotency_key,omitempty"`
}

// PreviewRequest evaluates upcoming fire times for a trigger + timezone.
type PreviewRequest struct {
	Trigger  ScheduleTrigger `json:"trigger"`
	Timezone string          `json:"timezone"`
	After    string          `json:"after,omitempty"`
	Limit    int             `json:"limit,omitempty"`
}

// PreviewResponse matches TS @gian/shared SchedulePreviewResponse (P1-13).
type PreviewResponse struct {
	Trigger     ScheduleTrigger `json:"trigger"`
	Timezone    string          `json:"timezone"`
	Occurrences []string        `json:"occurrences"`
}

// ListFilter filters schedules returned by List.
type ListFilter struct {
	Statuses         []string
	ControlSessionID string
	Limit            int
	Cursor           string
}

// TickSummary reports what a deterministic Tick invocation processed.
type TickSummary struct {
	ExpiredConfirmations int
	FiredRuns            int
	SkippedRuns          int
	FailedRuns           int
}

// TriggerDispatcher delivers a fired schedule's prompt to its target bot/session.
type TriggerDispatcher interface {
	DispatchSchedule(ctx context.Context, sched Schedule, run ScheduleRun) (deliveryID string, err error)
}
