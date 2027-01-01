package session

import (
	"errors"
	"sync"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

var (
	ErrNotFound              = errors.New("session: not found")
	ErrInvalidArgument       = errors.New("session: invalid argument")
	ErrConflict              = errors.New("session: conflict")
	ErrRevisionMismatch      = errors.New("session: revision mismatch")
	ErrSessionBusy           = errors.New("session: session busy")
	ErrSidechatsUnconfirmed  = errors.New("session: open sidechats require confirmation")
	ErrGenerationConflict    = errors.New("session: GENERATION_CONFLICT")
	ErrNotDone               = errors.New("session: session must be done to mark later")
	ErrAlreadyResolved       = errors.New("session: interaction already resolved")
	ErrCapabilityUnsupported = errors.New("session: CAPABILITY_NOT_SUPPORTED")
	ErrProxyNotReady         = errors.New("session: proxy client not ready")
)

// Turn represents a persisted row in the turns table.
type Turn struct {
	ID           string  `json:"id"`
	SessionID    string  `json:"session_id"`
	TurnNumber   int     `json:"turn_number"`
	SourceTurnID *string `json:"source_turn_id,omitempty"`
	Status       string  `json:"status"`
	StopReason   *string `json:"stop_reason,omitempty"`
	InputJSON    string  `json:"input_json"`
	ConfigJSON   string  `json:"config_json"`
	ErrorJSON    *string `json:"error_json,omitempty"`
	StartedAt    string  `json:"started_at"`
	CompletedAt  *string `json:"completed_at,omitempty"`
	CreatedAt    string  `json:"created_at"`
}

// QueueEntry represents a queued turn prompt in queue_entries.
type QueueEntry struct {
	SendID           string            `json:"send_id,omitempty"`
	ID               string            `json:"id"`
	SessionID        string            `json:"session_id"`
	Position         int               `json:"position"`
	Text             string            `json:"text"`
	Items            []proxy.InputItem `json:"items,omitempty"`
	ContextItems     []any             `json:"context_items,omitempty"`
	ComposerDocument map[string]any    `json:"composer_document,omitempty"`
	TranslationID    string            `json:"translation_id,omitempty"`
	CreatedAt        string            `json:"created_at"`
	UpdatedAt        string            `json:"updated_at"`
	HoldReason       string            `json:"hold_reason,omitempty"` // why it isn't sent by itself right now
}

// NativeInteractionOption matches @gian/shared NativeApprovalOption verbatim.
type NativeInteractionOption struct {
	OptionID string `json:"optionId"`
	Label    string `json:"label"`
	Style    string `json:"style,omitempty"`
	Kind     string `json:"kind"` // allow_once|allow_always|reject_once|reject_always|other
}

// Interaction is the internal persistence record for proxy_interactions.
type Interaction struct {
	ID            string
	SessionID     string
	TurnID        *string
	TurnNumber    *int
	Category      string
	Description   string
	Subject       map[string]any
	NativeOptions []NativeInteractionOption
	Status        string // pending|resolving|resolved|cancelled|expired
	Decision      *string
	Answers       map[string]any
	ResolvedBy    *string
	ResolvedAt    *string
	Revision      int
	CreatedAt     string
}

// ApprovalWire matches @gian/shared runtime-contracts.ts isApproval verbatim (P1-22).
type ApprovalWire struct {
	Description     string `json:"description"`
	InteractionKind string `json:"interactionKind,omitempty"`

	ID            string                    `json:"id"`
	SessionID     string                    `json:"session_id"`
	TurnID        string                    `json:"turn_id"`
	Category      string                    `json:"category"` // command|network|file_write_outside_ws|browser_capture|exit_plan_mode|question|other
	Title         string                    `json:"title"`
	Command       string                    `json:"command"`
	Reason        *string                   `json:"reason"`
	Status        string                    `json:"status"`      // pending|approved|approved-session|auto-approved|declined
	ResolvedBy    *string                   `json:"resolved_by"` // null|web|im|auto|tool
	ResolvedAt    *string                   `json:"resolved_at"`
	CreatedAt     string                    `json:"created_at"`
	NativeOptions []NativeInteractionOption `json:"native_options,omitempty"`
}

// ToApprovalWire maps internal Interaction persistence state to the exact @gian/shared Approval DTO.
func (i Interaction) ToApprovalWire() ApprovalWire {
	turnID := ""
	if i.TurnID != nil {
		turnID = *i.TurnID
	}
	cat := normalizeApprovalCategory(i.Category)
	title := i.Description
	if i.Subject != nil {
		if t, ok := i.Subject["title"].(string); ok && t != "" {
			title = t
		}
	}
	if title == "" {
		title = "Approval"
	}
	cmd := i.Description
	if i.Subject != nil {
		if c, ok := i.Subject["command"].(string); ok {
			cmd = c
		}
	}
	var reason *string
	if i.Subject != nil {
		if r, ok := i.Subject["reason"].(string); ok && r != "" {
			v := r
			reason = &v
		}
	}
	status := "pending"
	switch i.Status {
	case "pending", "resolving":
		status = "pending"
	case "resolved":
		status = "approved"
		if i.Decision != nil {
			switch *i.Decision {
			case "allow_session", "accept_with_auto":
				status = "approved-session"
			case "decline", "keep_planning":
				status = "declined"
			case "auto":
				status = "auto-approved"
			default:
				status = "approved"
			}
		}
	case "cancelled", "expired":
		status = "declined"
	}
	var resolvedBy *string
	if i.ResolvedBy != nil {
		switch *i.ResolvedBy {
		case "web", "im", "auto", "tool":
			v := *i.ResolvedBy
			resolvedBy = &v
		case "user":
			v := "web"
			resolvedBy = &v
		case "timeout", "turn_ended", "runtime_ended":
			v := "auto"
			resolvedBy = &v
		}
	}
	var nativeOpts []NativeInteractionOption
	if len(i.NativeOptions) > 0 {
		nativeOpts = make([]NativeInteractionOption, len(i.NativeOptions))
		for idx, opt := range i.NativeOptions {
			kind := opt.Kind
			if kind == "" {
				kind = "other"
			}
			nativeOpts[idx] = NativeInteractionOption{
				OptionID: opt.OptionID,
				Label:    opt.Label,
				Kind:     kind,
			}
		}
	}
	kind, _ := i.Subject["interactionKind"].(string)
	return ApprovalWire{
		Description:     i.Description,
		InteractionKind: interactionKind(kind),

		ID:            i.ID,
		SessionID:     i.SessionID,
		TurnID:        turnID,
		Category:      cat,
		Title:         title,
		Command:       cmd,
		Reason:        reason,
		Status:        status,
		ResolvedBy:    resolvedBy,
		ResolvedAt:    i.ResolvedAt,
		CreatedAt:     i.CreatedAt,
		NativeOptions: nativeOpts,
	}
}

func normalizeApprovalCategory(cat string) string {
	switch cat {
	case "command", "network", "file_write_outside_ws", "browser_capture", "exit_plan_mode", "question", "other":
		return cat
	default:
		return "other"
	}
}

// sidechatRecord is the internal persistence struct holding private proxy resume_ref_id (P0-05).
// It MUST NEVER be serialized directly onto public REST or WebSocket payloads.
type sidechatRecord struct {
	ID              string
	ParentSessionID string
	Ordinal         int
	Name            *string
	StreamID        *string
	ResumeRefID     string // strictly private — never exposed publicly!
	State           string
	Status          string
	Anchor          SideChatAnchor
	SessionConfig   map[string]any
	TurnConfig      map[string]any
	LastError       *string
	Events          []any
	UserInputs      []SideChatUserInput
	CreatedAt       string
	UpdatedAt       string
}

// SideChatAnchor matches packages/shared/src/runtime-contracts.ts isSideChatAnchor.
type SideChatAnchor struct {
	Type         string `json:"type"` // "empty" | "turn" | "activeInput"
	TurnID       string `json:"turn_id,omitempty"`
	SourceTurnID string `json:"source_turn_id,omitempty"`
}

// SideChatUserInput matches packages/shared/src/runtime-contracts.ts isSideChatUserInput.
type SideChatUserInput struct {
	TurnID           string         `json:"turn_id"`
	Input            any            `json:"input"`
	CreatedAt        string         `json:"created_at"`
	ContextItems     []any          `json:"context_items,omitempty"`
	ComposerDocument map[string]any `json:"composer_document,omitempty"`
}

// SideChatPublicSnapshot matches @gian/shared isSideChatPublicSnapshot verbatim (P0-05, P1-18).
// Explicitly excludes resume_ref_id and any private Proxy routing secrets.
type SideChatPublicSnapshot struct {
	ID                 string              `json:"id"`
	ParentSessionID    string              `json:"parent_session_id"`
	Ordinal            int                 `json:"ordinal"`
	Name               *string             `json:"name"`
	StreamID           *string             `json:"stream_id"`
	State              string              `json:"state"`  // idle|running|waiting_interaction|stale|closed|error
	Status             string              `json:"status"` // open|closing|unavailable
	Anchor             SideChatAnchor      `json:"anchor"`
	SessionConfig      map[string]any      `json:"session_config"`
	TurnConfig         map[string]any      `json:"turn_config,omitempty"`
	TurnConfigOptions  []any               `json:"turn_config_options,omitempty"`
	TurnConfigRevision *string             `json:"turn_config_revision,omitempty"`
	LastError          *string             `json:"last_error"`
	UncertainTurnID    *string             `json:"uncertain_turn_id"`
	Events             []any               `json:"events"`
	UserInputs         []SideChatUserInput `json:"user_inputs"`
	CreatedAt          string              `json:"created_at"`
	UpdatedAt          string              `json:"updated_at"`
}

func (r sidechatRecord) ToPublicSnapshot() SideChatPublicSnapshot {
	ord := r.Ordinal
	if ord < 1 {
		ord = 1
	}
	st := r.State
	if st == "" {
		st = "idle"
	}
	pubStatus := r.Status
	if pubStatus == "" {
		if st == "closed" {
			pubStatus = "unavailable"
		} else {
			pubStatus = "open"
		}
	}
	anchor := r.Anchor
	if anchor.Type == "" {
		anchor.Type = "empty"
	}
	sessCfg := r.SessionConfig
	if sessCfg == nil {
		sessCfg = map[string]any{}
	}
	events := r.Events
	if events == nil {
		events = []any{}
	}
	inputs := r.UserInputs
	if inputs == nil {
		inputs = []SideChatUserInput{}
	}
	return SideChatPublicSnapshot{
		ID:              r.ID,
		ParentSessionID: r.ParentSessionID,
		Ordinal:         ord,
		Name:            r.Name,
		StreamID:        r.StreamID,
		State:           st,
		Status:          pubStatus,
		Anchor:          anchor,
		SessionConfig:   sessCfg,
		TurnConfig:      r.TurnConfig,
		LastError:       r.LastError,
		UncertainTurnID: nil,
		Events:          events,
		UserInputs:      inputs,
		CreatedAt:       r.CreatedAt,
		UpdatedAt:       r.UpdatedAt,
	}
}

// TaskWire matches @gian/shared runtime-contracts.ts isTask verbatim (P1-22).
type TaskWire struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Description *string `json:"description"`
	Status      string  `json:"status"` // open|done|archived
	CreatedAt   string  `json:"created_at"`
	UpdatedAt   string  `json:"updated_at"`
	PinnedAt    *string `json:"pinned_at"`
	SortOrder   *int    `json:"sort_order,omitempty"`
}

// DeliveryReceipt describes the outcome of SendMessage (started, queued, or steered).
type DeliveryReceipt struct {
	OriginBound bool   `json:"-"`
	DeliveryID  string `json:"delivery_id"`
	State       string `json:"state"` // started|queued|steered
	SessionID   string `json:"session_id"`
	TurnID      string `json:"turn_id,omitempty"`
	TurnNumber  int    `json:"turn_number,omitempty"`
	QueueID     string `json:"queue_id,omitempty"`
}

// ---- Menubar, Usage & Official Quota Wire DTOs matching @gian/shared/src/menubar.ts verbatim (P1-24) ----

type UsageSelection struct {
	Mode   string `json:"mode"`   // "calendar" | "rolling"
	Period string `json:"period"` // "day" | "week" | "month"
}

type UsageTotals struct {
	ActiveTokens     *int64 `json:"activeTokens,omitempty"`
	TotalTokens      int64  `json:"totalTokens"`
	InputTokens      *int64 `json:"inputTokens"`
	OutputTokens     *int64 `json:"outputTokens"`
	CacheReadTokens  *int64 `json:"cacheReadTokens"`
	CacheWriteTokens *int64 `json:"cacheWriteTokens"`
	ReasoningTokens  *int64 `json:"reasoningTokens"`
}

type UsageGroup struct {
	UsageTotals
	ID       *string `json:"id"`
	Label    string  `json:"label"`
	PluginID *string `json:"pluginId"`
}

type UsageBucket struct {
	From     int64  `json:"from"`
	To       int64  `json:"to"`
	Tokens   *int64 `json:"tokens"`
	Coverage string `json:"coverage"` // "complete" | "partial" | "no_data"
}

// UsageSummary matches @gian/shared isUsageSummary exact 20 keys verbatim!
type UsageSummary struct {
	UsageTotals
	ByProvider        *[]UsageGroup  `json:"byProvider,omitempty"`
	Selection         UsageSelection `json:"selection"`
	From              int64          `json:"from"`
	To                int64          `json:"to"`
	Timezone          string         `json:"timezone"`
	AsOf              int64          `json:"asOf"`
	TrackingStartedAt int64          `json:"trackingStartedAt"`
	Generation        int            `json:"generation"`
	Revision          int            `json:"revision"`
	Coverage          string         `json:"coverage"` // "complete" | "partial" | "no_data"
	ByAgent           []UsageGroup   `json:"byAgent"`
	ByModel           []UsageGroup   `json:"byModel"`
	Buckets           []UsageBucket  `json:"buckets"`
}

// MenubarTodo matches @gian/shared isMenubarPending item exact 6 keys verbatim!
type MenubarTodo struct {
	SessionID string  `json:"sessionId"`
	Revision  string  `json:"revision"` // opaque string freshness token!
	Title     string  `json:"title"`
	AgentID   *string `json:"agentId"`
	PluginID  *string `json:"pluginId"`
	Reason    string  `json:"reason"` // "approval" | "reply" | "failed" | "unread"

	interactionID string // the open request behind "approval" and "reply"
}

// MenubarPending matches @gian/shared isMenubarPending exact 2 keys verbatim!
type MenubarPending struct {
	PendingTotal int           `json:"pendingTotal"`
	Pending      []MenubarTodo `json:"pending"`
}

// MenubarSnapshot matches @gian/shared isMenubarSnapshot exact 5 keys verbatim!
type MenubarSnapshot struct {
	AsOf          int64         `json:"asOf"`
	Today         UsageSummary  `json:"today"`
	SelectedRange UsageSummary  `json:"selectedRange"`
	PendingTotal  int           `json:"pendingTotal"`
	Pending       []MenubarTodo `json:"pending"`
}

// OfficialQuotaWindow matches @gian/shared isOfficialQuotaData window exact 5 keys.
type OfficialQuotaWindow struct {
	ID                    string   `json:"id"`
	Label                 string   `json:"label"`
	UsedRatio             *float64 `json:"usedRatio"`
	ResetAt               *int64   `json:"resetAt"`
	WindowDurationMinutes *int64   `json:"windowDurationMinutes"`
}

// OfficialQuotaBalance matches @gian/shared isOfficialQuotaData balance exact 4 keys.
type OfficialQuotaBalance struct {
	Currency string  `json:"currency"`
	Total    string  `json:"total"`
	Granted  *string `json:"granted"`
	ToppedUp *string `json:"toppedUp"`
}

// OfficialQuotaAccount matches @gian/shared isOfficialQuotaSnapshot account exact keys.
type OfficialQuotaAccount struct {
	Source      string                 `json:"source,omitempty"`
	AccountKey  string                 `json:"accountKey"`
	AgentIDs    []string               `json:"agentIds"`
	PluginID    string                 `json:"pluginId"`
	Label       string                 `json:"label"`
	Eligibility string                 `json:"eligibility"` // eligible|unverified|auth_required|unsupported|not_implemented
	Status      string                 `json:"status"`      // ready|unverified|loading|stale|auth_required|unsupported|not_implemented|error
	FetchedAt   *int64                 `json:"fetchedAt"`
	Freshness   string                 `json:"freshness"` // fresh|stale|none
	Error       *string                `json:"error"`     // null|unavailable|auth_required|rate_limited|timeout|invalid_response
	Windows     []OfficialQuotaWindow  `json:"windows"`
	Balances    []OfficialQuotaBalance `json:"balances"`
}

// OfficialQuotaSnapshot matches @gian/shared isOfficialQuotaSnapshot exact 2 keys verbatim!
type OfficialQuotaSnapshot struct {
	AsOf     int64                  `json:"asOf"`
	Accounts []OfficialQuotaAccount `json:"accounts"`
}

// InteractionKindMeta records the kind and optionId->ACP permissionKind mapping
// for a live interaction so interaction.resolved maps allow_always -> allow_session cleanly.
type InteractionKindMeta struct {
	Category              string
	PermissionOptionKinds map[string]string
}

type InteractionKindRegistry struct {
	mu      sync.RWMutex
	entries map[string]InteractionKindMeta
}

func NewInteractionKindRegistry() *InteractionKindRegistry {
	return &InteractionKindRegistry{
		entries: make(map[string]InteractionKindMeta),
	}
}

func (r *InteractionKindRegistry) Register(interactionID string, meta InteractionKindMeta) {
	r.mu.Lock()
	r.entries[interactionID] = meta
	r.mu.Unlock()
}

func (r *InteractionKindRegistry) Lookup(interactionID string) (InteractionKindMeta, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	m, ok := r.entries[interactionID]
	return m, ok
}

func (r *InteractionKindRegistry) Delete(interactionID string) {
	r.mu.Lock()
	delete(r.entries, interactionID)
	r.mu.Unlock()
}

func (r *InteractionKindRegistry) MapResolvedDecision(interactionID, actionID string) string {
	meta, ok := r.Lookup(interactionID)
	if ok && meta.PermissionOptionKinds != nil {
		if kind, found := meta.PermissionOptionKinds[actionID]; found {
			switch kind {
			case "allow_once":
				return "allow_once"
			case "allow_always":
				return "allow_session"
			case "reject_once", "reject_always":
				return "decline"
			}
		}
	}
	switch actionID {
	case "allow_always":
		return "allow_session"
	case "reject_once", "reject_always":
		return "decline"
	default:
		return actionID
	}
}
