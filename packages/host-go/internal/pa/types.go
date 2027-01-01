package pa

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// Domain sentinel errors returned by the PA engine.
var (
	ErrNotFound         = errors.New("pa: not found")
	ErrInvalidArgument  = errors.New("pa: invalid argument")
	ErrConflict         = errors.New("pa: conflict")
	ErrPermissionDenied = errors.New("pa: permission denied")
	ErrAgentNotReady    = errors.New("pa: agent not ready")
	ErrPathOutsideJail  = errors.New("pa: path outside memory jail")
	ErrNotImplemented   = errors.New("pa: driver not configured")
	ErrBotPaused        = errors.New("pa: the assistant is paused") // see BotMessageRequest.RefusePaused
)

// SearchScope restricts what a bot turn is allowed to search or read.
type SearchScope string

const (
	SearchScopeDM      SearchScope = "dm"
	SearchScopeChannel SearchScope = "channel"
)

// TurnOrigin records the trusted active dispatch origin for a bot session.
type TurnOrigin struct {
	Scope                SearchScope `json:"scope"`
	ChannelID            string      `json:"channel_id,omitempty"`
	Epoch                string      `json:"epoch,omitempty"`
	RootID               string      `json:"root_id,omitempty"`
	TurnID               string      `json:"turn_id,omitempty"`
	MembershipGeneration int         `json:"membership_generation,omitempty"`
}

// BotLookSourceSlack marks a BotLook image populated one-way from a linked
// Slack bot's profile photo so subsequent Slack refreshes keep it up to date
// while owner-uploaded images or owner-chosen monograms (no marker) win.
const BotLookSourceSlack = "slack"

// BotLook stores optional Rev-4 avatar metadata for a bot.
type BotLook struct {
	Kind    string `json:"kind,omitempty"`
	Letter  string `json:"letter,omitempty"`
	Color   string `json:"color,omitempty"`
	Image   string `json:"image,omitempty"`
	DataURL string `json:"dataUrl,omitempty"`
	Source  string `json:"source,omitempty"`
}

// HasImage reports whether the look carries an image (kind "image", or a
// non-empty dataUrl or image field).
func (l *BotLook) HasImage() bool {
	if l == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(l.Kind), "image") ||
		strings.TrimSpace(l.DataURL) != "" ||
		strings.TrimSpace(l.Image) != ""
}

// IsMonogramOrEmpty reports whether the look is nil/empty or a monogram
// (letter and/or color only, with no image/dataUrl and kind not "image").
func (l *BotLook) IsMonogramOrEmpty() bool {
	if l == nil {
		return true
	}
	if l.HasImage() {
		return false
	}
	kind := strings.ToLower(strings.TrimSpace(l.Kind))
	return kind == "" || kind == "letter"
}

// IsSlackFilled reports whether the look is an image populated one-way from Slack.
func (l *BotLook) IsSlackFilled() bool {
	if l == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(l.Kind), "image") &&
		strings.TrimSpace(l.DataURL) != "" &&
		strings.EqualFold(strings.TrimSpace(l.Source), BotLookSourceSlack)
}

// Bot represents a Layer-2 Personal Assistant bot bound to a primary session.
type Bot struct {
	PAFrontMode string        `json:"pa_front_mode"`
	Front       FrontSettings `json:"front"`

	ID                    string   `json:"id"`
	Name                  string   `json:"name"`
	AgentID               string   `json:"agentId,omitempty"`
	PendingAgentID        string   `json:"pendingAgentId,omitempty"`
	SessionID             string   `json:"sessionId,omitempty"`
	WorkspaceID           *string  `json:"workspaceId"`
	HomeWorkspaceID       *string  `json:"homeWorkspaceId"`
	IMMemberID            string   `json:"imMemberId,omitempty"`
	Look                  *BotLook `json:"look,omitempty"`
	Instructions          string   `json:"instructions"`
	Paused                bool     `json:"paused"`
	PausedAt              *string  `json:"pausedAt"`
	Activity              string   `json:"activity,omitempty"`
	ActiveWorkers         int      `json:"activeWorkers"`
	OpenAsks              int      `json:"openAsks"`
	AllowExternalChannels bool     `json:"allowExternalChannels"`
	MCPOptOuts            []string `json:"mcpOptOuts"`
	DeletedAt             string   `json:"deletedAt,omitempty"`
	CreatedAt             string   `json:"createdAt"`
	UpdatedAt             string   `json:"updatedAt"`
}

// BotWorkItem mirrors packages/web BotWorkItem for BotDetail.workItems.
type BotWorkItem struct {
	ID        string  `json:"id"`
	BotID     string  `json:"botId"`
	Title     string  `json:"title"`
	Goal      string  `json:"goal"`
	Status    string  `json:"status"`
	Outcome   string  `json:"outcome,omitempty"`
	Summary   string  `json:"summary,omitempty"`
	SessionID *string `json:"sessionId"`
	CreatedAt int64   `json:"createdAt"`
	UpdatedAt int64   `json:"updatedAt"`
}

// BotFollowup mirrors packages/web PaTimer for BotDetail.followups (deadlines).
type BotFollowup struct {
	ID           string  `json:"id"`
	Key          string  `json:"key"`
	DueAt        int64   `json:"dueAt"`
	Note         string  `json:"note"`
	AssignmentID *string `json:"assignmentId"`
	Status       string  `json:"status"` // "scheduled" | "fired" | "cancelled"
}

// BotAutomation mirrors @gian/shared Schedule for BotDetail.automations.
type BotAutomation struct {
	ID               string          `json:"id"`
	ControlSessionID string          `json:"control_session_id,omitempty"`
	TargetKind       string          `json:"target_kind"`
	TargetID         string          `json:"target_id"`
	Name             string          `json:"name"`
	Prompt           string          `json:"prompt"`
	Trigger          json.RawMessage `json:"trigger"`
	Timezone         string          `json:"timezone"`
	OverlapPolicy    string          `json:"overlap_policy"`
	MisfirePolicy    string          `json:"misfire_policy"`
	Status           string          `json:"status"`
	StatusReason     *string         `json:"status_reason"`
	CreatedBy        string          `json:"created_by"`
	Revision         int             `json:"revision"`
	NextRunAt        string          `json:"next_run_at,omitempty"`
	LastRunAt        string          `json:"last_run_at,omitempty"`
	CreatedAt        string          `json:"created_at"`
	UpdatedAt        string          `json:"updated_at"`
}

// BotDetail aggregates a bot with its live wire session, work items, asks, workers,
// followups (deadlines), automations, interactions, events, and capabilities.
type BotDetail struct {
	Bot          Bot                  `json:"bot"`
	Session      *storage.SessionWire `json:"session,omitempty"`
	WorkItems    []BotWorkItem        `json:"workItems"`
	Asks         []Ask                `json:"asks"`
	Workers      []Assignment         `json:"workers"`
	Followups    []BotFollowup        `json:"followups"`
	Automations  []BotAutomation      `json:"automations"`
	Interactions []map[string]any     `json:"interactions"`
	Events       []PAEvent            `json:"events"`
	History      []map[string]any     `json:"history"`
	Capabilities map[string]bool      `json:"capabilities"`
}

// BotActivityCounts mirrors PaBotActivityView.counts.
type BotActivityCounts struct {
	Working  int `json:"working"`
	NeedsYou int `json:"needsYou"`
	Watching int `json:"watching"`
}

// BotNeedsYouItem mirrors @gian/shared PaNeedsYouItem.
type BotNeedsYouItem struct {
	Kind          string   `json:"kind"` // "ask" | "approval"
	ID            string   `json:"id"`
	Title         string   `json:"title"`
	Detail        string   `json:"detail"`
	Options       []string `json:"options"`
	At            int64    `json:"at"`
	TaskID        *string  `json:"taskId"`
	SessionID     *string  `json:"sessionId"`
	InteractionID *string  `json:"interactionId"`
}

// BotTaskCurrentStep mirrors PaTaskSummary.currentStep.
type BotTaskCurrentStep struct {
	Index int    `json:"index"`
	Total int    `json:"total"`
	Title string `json:"title"`
}

// BotTaskWorkersCount mirrors PaTaskSummary.workers.
type BotTaskWorkersCount struct {
	Active int `json:"active"`
	Total  int `json:"total"`
}

// BotTaskArtifacts mirrors @gian/shared PaArtifacts.
type BotTaskArtifacts struct {
	FilesChanged *int  `json:"filesChanged"`
	Checks       []any `json:"checks"`
	Links        []any `json:"links"`
}

// BotTaskOutcome mirrors PaTaskSummary.outcome.
type BotTaskOutcome struct {
	Summary   string           `json:"summary"`
	Artifacts BotTaskArtifacts `json:"artifacts"`
}

// BotTaskSummary mirrors @gian/shared PaTaskSummary.
type BotTaskSummary struct {
	ID               string              `json:"id"`
	BotID            string              `json:"botId"`
	Title            string              `json:"title"`
	Goal             string              `json:"goal"`
	State            string              `json:"state"` // "working" | "needs_you" | "waiting" | "done" | "failed" | "cancelled"
	StartedAt        int64               `json:"startedAt"`
	UpdatedAt        int64               `json:"updatedAt"`
	FinishedAt       *int64              `json:"finishedAt"`
	StartedBy        string              `json:"startedBy"` // "owner" | "automation" | "connector" | "bot"
	CurrentStep      *BotTaskCurrentStep `json:"currentStep"`
	Workers          BotTaskWorkersCount `json:"workers"`
	OpenAsks         int                 `json:"openAsks"`
	Outcome          *BotTaskOutcome     `json:"outcome"`
	HistorySessionID *string             `json:"historySessionId"`
}

// BotWatchItem mirrors @gian/shared PaWatchItem.
type BotWatchItem struct {
	Kind        string `json:"kind"` // "automation" | "connector"
	ID          string `json:"id"`
	Title       string `json:"title"`
	Detail      string `json:"detail"`
	Status      string `json:"status"` // "active" | "paused"
	LastFiredAt *int64 `json:"lastFiredAt"`
	NextRunAt   *int64 `json:"nextRunAt"`
	BuiltIn     bool   `json:"builtIn,omitempty"`
}

// BotActivityContext mirrors PaBotActivityView.context.
type BotActivityContext struct {
	Used      int64  `json:"used"`
	Window    *int64 `json:"window"`
	UpdatedAt *int64 `json:"updatedAt"`
}

// BotActivityView matches @gian/shared PaBotActivityView while preserving
// non-conflicting legacy fields (tasks, events, nextCursor).
type BotActivityView struct {
	BotID           string              `json:"botId"`
	Activity        string              `json:"activity"` // "idle" | "working" | "needs_you" | "paused"
	Counts          BotActivityCounts   `json:"counts"`
	NeedsYou        []BotNeedsYouItem   `json:"needsYou"`
	Working         []BotTaskSummary    `json:"working"`
	Watching        []BotWatchItem      `json:"watching"`
	Done            []BotTaskSummary    `json:"done"`
	MemoryUpdatedAt *int64              `json:"memoryUpdatedAt"`
	Context         *BotActivityContext `json:"context"`
	Tasks           []ActivityTask      `json:"tasks"`
	Events          []PAEvent           `json:"events"`
	NextCursor      any                 `json:"nextCursor"`
}

// PASettings holds global PA orchestration preferences persisted in config KV.
type PASettings struct {
	WorkerStallMinutes int    `json:"workerStallMinutes"`
	PAFrontMode        string `json:"pa_front_mode"`
	QuickReplies       bool   `json:"quickReplies"`
	RequestPath        bool   `json:"requestPathEnabled"`
}

// Job is a bot-managed work item opened via pa.work and closed via pa.finish.
type Job struct {
	ActiveWorkers    int     `json:"activeWorkers"`
	CompletedWorkers int     `json:"completedWorkers"`
	FailedWorkers    int     `json:"failedWorkers"`
	LastWorkerAt     *string `json:"lastWorkerAt"`
	StaleCandidate   bool    `json:"staleCandidate"`
	ID               string  `json:"id"`
	BotID            string  `json:"botId"`
	Title            string  `json:"title"`
	Goal             string  `json:"goal"`
	Status           string  `json:"status"`
	Outcome          string  `json:"outcome,omitempty"`
	Summary          string  `json:"summary,omitempty"`
	CreatedAt        string  `json:"createdAt"`
	UpdatedAt        string  `json:"updatedAt"`
}

// Assignment tracks a supervised worker session delegated by a bot.
type Assignment struct {
	LastActivityAt        *string `json:"lastActivityAt"`
	HasPendingInteraction bool    `json:"hasPendingInteraction"`
	ID                    string  `json:"id"`
	BotID                 string  `json:"botId"`
	JobID                 string  `json:"jobId,omitempty"`
	SessionID             string  `json:"sessionId"`
	RootID                string  `json:"rootId,omitempty"`
	Title                 string  `json:"title"`
	Spec                  string  `json:"spec"`
	Status                string  `json:"status"`
	AgentID               string  `json:"agentId,omitempty"`
	Model                 string  `json:"model,omitempty"`
	Effort                string  `json:"effort,omitempty"`
	CreatedAt             string  `json:"createdAt"`
	UpdatedAt             string  `json:"updatedAt"`
	// WaitingForDecision says why the message of an open assignment was set aside. It stays in
	// the Worker's queue until somebody sends or removes it.
	WaitingForDecision string `json:"waitingForDecision,omitempty"`
}

// Ask represents an owner question surfaced via pa.ask.
type Ask struct {
	ID            string   `json:"id"`
	BotID         string   `json:"botId"`
	JobID         string   `json:"jobId,omitempty"`
	SessionID     string   `json:"sessionId,omitempty"`
	InteractionID string   `json:"interactionId,omitempty"`
	Question      string   `json:"question"`
	Options       []string `json:"options,omitempty"`
	Status        string   `json:"status"`
	Answer        string   `json:"answer,omitempty"`
	CreatedAt     string   `json:"createdAt"`
	AnsweredAt    string   `json:"answeredAt,omitempty"`
}

// PAEvent is a structured bot activity/timeline event in pa_events.
type PAEvent struct {
	deliveryState string
	ID            string          `json:"id"`
	BotID         string          `json:"botId"`
	JobID         string          `json:"jobId,omitempty"`
	AssignmentID  string          `json:"assignmentId,omitempty"`
	Kind          string          `json:"kind"`
	TurnSource    string          `json:"turnSource"`
	Payload       json.RawMessage `json:"payload"`
	CreatedAt     string          `json:"createdAt"`
}

// CreateBotRequest carries parameters for creating a new PA bot.
type CreateBotRequest struct {
	FrontOptions
	ID                    string   `json:"id,omitempty"`
	Name                  string   `json:"name"`
	AgentID               string   `json:"agentId"`
	WorkspaceID           string   `json:"workspaceId,omitempty"`
	Look                  *BotLook `json:"look,omitempty"`
	Instructions          string   `json:"instructions,omitempty"`
	AllowExternalChannels bool     `json:"allowExternalChannels,omitempty"`
	MCPOptOuts            []string `json:"mcpOptOuts,omitempty"`
}

// UpdateBotRequest carries partial updates for an existing PA bot.
type UpdateBotRequest struct {
	FrontOptions
	Name                  *string   `json:"name,omitempty"`
	AgentID               *string   `json:"agentId,omitempty"`
	WorkspaceID           *string   `json:"workspaceId,omitempty"`
	Look                  *BotLook  `json:"look,omitempty"`
	Instructions          *string   `json:"instructions,omitempty"`
	Paused                *bool     `json:"paused,omitempty"`
	AllowExternalChannels *bool     `json:"allowExternalChannels,omitempty"`
	MCPOptOuts            *[]string `json:"mcpOptOuts,omitempty"`
}

// RouteRequest mirrors pa.routes parameters.
type RouteRequest struct {
	Tags                 []string `json:"tags,omitempty"`
	Difficulty           string   `json:"difficulty"`
	AgentID              string   `json:"agent_id,omitempty"`
	Model                string   `json:"model,omitempty"`
	Effort               string   `json:"effort,omitempty"`
	RequiredCapabilities []string `json:"required_capabilities,omitempty"`
	DeadlineAt           string   `json:"deadline_at,omitempty"`
	EstimatedMinutes     int      `json:"estimated_minutes,omitempty"`
}

// RouteCandidate is a ranked routing option returned by pa.routes.
type RouteCandidate struct {
	Rank                  int                         `json:"rank"`
	Score                 float64                     `json:"score"`
	Recommended           bool                        `json:"recommended"`
	RecommendedEffort     string                      `json:"recommendedEffort"`
	Profile               storage.AgentRoutingProfile `json:"profile"`
	Warnings              []string                    `json:"warnings"`
	Excluded              bool                        `json:"excluded"`
	ExcludedReason        string                      `json:"excludedReason"`
	AgentID               string                      `json:"agentId"`
	AgentName             string                      `json:"agentName"`
	Model                 string                      `json:"model"`
	Effort                string                      `json:"effort"`
	Capabilities          []string                    `json:"capabilities"`
	ActiveSessions        int                         `json:"activeSessions"`
	ActiveAccountSessions int                         `json:"activeAccountSessions"`
	QuotaStatus           string                      `json:"quotaStatus"`
	Quota                 RouteQuota                  `json:"quota"`
	Reasons               []string                    `json:"reasons"`
}

// DelegateRequest mirrors pa.delegate parameters.
type DelegateRequest struct {
	RouteRequest
	Title         string      `json:"title"`
	Spec          string      `json:"spec"`
	Reason        string      `json:"reason"`
	JobID         string      `json:"job_id,omitempty"`
	RootID        string      `json:"root_id,omitempty"`
	Step          string      `json:"step,omitempty"`
	CallerOrigin  *TurnOrigin `json:"-"`
	ExternalGroup bool        `json:"-"`
}

// WorkerInteractionOption describes one native choice on a Worker approval or question.
type WorkerInteractionOption struct {
	OptionID string `json:"optionId"`
	Label    string `json:"label"`
	Kind     string `json:"kind,omitempty"`
}

// WorkerInteractionRequest carries a pending approval/question from a PA Worker session
// routed to its supervising bot.
type WorkerInteractionRequest struct {
	InteractionID string                    `json:"interaction_id"`
	SessionID     string                    `json:"session_id"`
	TurnID        string                    `json:"turn_id,omitempty"`
	TurnNumber    int                       `json:"turn_number,omitempty"`
	Kind          string                    `json:"kind,omitempty"`
	Category      string                    `json:"category,omitempty"`
	Title         string                    `json:"title,omitempty"`
	Description   string                    `json:"description,omitempty"`
	Subject       map[string]any            `json:"subject,omitempty"`
	NativeOptions []WorkerInteractionOption `json:"native_options,omitempty"`
}

// DelegateResult is the wire result returned by pa.delegate.
type DelegateResult struct {
	AssignmentID string `json:"assignment_id"`
	SessionID    string `json:"session_id"`
	DeliveryID   string `json:"delivery_id"`
	AgentID      string `json:"agent_id"`
	Model        string `json:"model"`
	Effort       string `json:"effort"`
}

// ProgressResult is returned by pa.progress.
type ProgressResult struct {
	AssignmentID string `json:"assignment_id"`
	EventID      string `json:"event_id"`
}

// AskRequest mirrors pa.ask parameters.
type AskRequest struct {
	Question      string      `json:"question"`
	Options       []string    `json:"options,omitempty"`
	JobID         string      `json:"job_id,omitempty"`
	SessionID     string      `json:"session_id,omitempty"`
	InteractionID string      `json:"interaction_id,omitempty"`
	CallerOrigin  *TurnOrigin `json:"-"`
}

// AskResult is returned by pa.ask.
type AskResult struct {
	AskID  string `json:"ask_id"`
	Status string `json:"status"`
}

// DeadlineRequest mirrors pa.deadline parameters.
type DeadlineRequest struct {
	CancelOnConnectorBindingID string      `json:"cancel_on_connector_binding_id,omitempty"`
	CancelOnEventKind          string      `json:"cancel_on_event_kind,omitempty"`
	DueAt                      string      `json:"due_at"`
	Note                       string      `json:"note"`
	AssignmentID               string      `json:"assignment_id,omitempty"`
	JobID                      string      `json:"job_id,omitempty"`
	CallerOrigin               *TurnOrigin `json:"-"`
}

// DeadlineResult is returned by pa.deadline.
type DeadlineResult struct {
	TimerID      string `json:"timer_id"`
	DueAt        string `json:"due_at"`
	AutomationID string `json:"automation_id,omitempty"`
}

// StatusRequest mirrors pa.status parameters plus caller origin scope.
type StatusRequest struct {
	Mode         string      `json:"mode,omitempty"`
	DetailID     string      `json:"detail_id,omitempty"`
	Cursor       string      `json:"cursor,omitempty"`
	PageChars    int         `json:"-"` // Optional override for detail slice size (defaults to DefaultDetailPageChars)
	CallerOrigin *TurnOrigin `json:"-"`
}

// StatusSummaryCounts matches TS BotStatusSummary.counts.
type StatusSummaryCounts struct {
	OpenJobs         int `json:"openJobs"`
	RunningWorkers   int `json:"runningWorkers"`
	PendingAsks      int `json:"pendingAsks"`
	ActiveConnectors int `json:"activeConnectors"`
}

// StatusBlocker is a compact actionable item in BotStatusSummary.blockers.
type StatusBlocker struct {
	Kind     string `json:"kind"`
	ID       string `json:"id"`
	DetailID string `json:"detail_id,omitempty"`
	Text     string `json:"text"`
}

// StatusSummary matches TS BotStatusSummary returned when pa.status mode=="summary".
type StatusSummary struct {
	Mode          string              `json:"mode"`
	BotID         string              `json:"bot_id"`
	BotName       string              `json:"bot_name"`
	Paused        bool                `json:"paused"`
	Counts        StatusSummaryCounts `json:"counts"`
	Blockers      []StatusBlocker     `json:"blockers"`
	OverflowCount int                 `json:"overflowCount"`
	OpenJobs      []Job               `json:"open_jobs"`
	Assignments   []Assignment        `json:"assignments"`
}

// StatusFull is returned when pa.status is called with mode=="full" (the default).
type StatusFull struct {
	Mode             string       `json:"mode"`
	BotID            string       `json:"bot_id"`
	BotName          string       `json:"bot_name"`
	Paused           bool         `json:"paused"`
	Jobs             []Job        `json:"jobs"`
	Assignments      []Assignment `json:"assignments"`
	Asks             []Ask        `json:"asks"`
	Events           []PAEvent    `json:"events"`
	ActiveConnectors int          `json:"active_connectors"`
	NextCursor       string       `json:"next_cursor,omitempty"`
}

// EvidencePage is returned when pa.status is called with mode=="detail".
// It returns complete, lossless text slices of an authorized evidence event
// paginated strictly by character offset cursor.
type EvidencePage struct {
	Mode         string `json:"mode"`
	DetailID     string `json:"detail_id"`
	Kind         string `json:"kind"`
	AssignmentID string `json:"assignment_id,omitempty"`
	JobID        string `json:"job_id,omitempty"`
	Text         string `json:"text"`
	Offset       int    `json:"offset"`
	TotalChars   int    `json:"total_chars"`
	NextCursor   string `json:"next_cursor,omitempty"`
	HasMore      bool   `json:"has_more"`
}

// MemoryTreeEntry describes a file or directory inside a bot's jailed memory root.
type MemoryTreeEntry struct {
	Path       string `json:"path"`
	Name       string `json:"name"`
	IsDir      bool   `json:"isDir"`
	Size       int64  `json:"size,omitempty"`
	ModifiedAt int64  `json:"modifiedAt,omitempty"`
}

// MemoryCursor indicates the next line/column offset for paged memory reads.
type MemoryCursor struct {
	Line   int `json:"line"`
	Column int `json:"column"`
}

// MemoryReadResult matches pa.memory.read wire shape.
type MemoryReadResult struct {
	Path      string        `json:"path"`
	StartLine int           `json:"start_line"`
	EndLine   int           `json:"end_line"`
	Text      string        `json:"text"`
	Next      *MemoryCursor `json:"next,omitempty"`
}

// SearchRequest mirrors pa.search parameters plus caller visibility scope.
type SearchRequest struct {
	Query        string      `json:"query"`
	Scope        string      `json:"scope,omitempty"`
	Limit        int         `json:"limit,omitempty"`
	CallerScope  SearchScope `json:"-"`
	CallerOrigin *TurnOrigin `json:"-"`
}

// SearchHit represents a single memory or history search match.
type SearchHit struct {
	Source    string `json:"source"`
	ID        string `json:"id,omitempty"`
	Path      string `json:"path,omitempty"`
	Line      int    `json:"line,omitempty"`
	Kind      string `json:"kind,omitempty"`
	Snippet   string `json:"snippet"`
	SessionID string `json:"session_id,omitempty"`
	Scope     string `json:"scope,omitempty"`
	Title     string `json:"title,omitempty"`
	Turn      *int   `json:"turn,omitempty"`
	Role      string `json:"role,omitempty"`
	Excerpt   string `json:"excerpt,omitempty"`
	At        string `json:"at,omitempty"`
}

// SearchResult is returned by pa.search.
type SearchResult struct {
	Results  []SearchHit `json:"results"`
	Complete bool        `json:"complete"`
}

// ActivityTask retains the legacy aggregates on the activity endpoint only.
type ActivityTask struct {
	Job         Job          `json:"job"`
	Assignments []Assignment `json:"assignments"`
	Asks        []Ask        `json:"asks"`
	EventCount  int          `json:"eventCount"`
}

// WakeEvent represents an external or scheduled stimulus targeting a bot.
type WakeEvent struct {
	Kind                 string         `json:"kind"`
	TurnSource           string         `json:"turn_source"`
	ChannelID            string         `json:"channel_id,omitempty"`
	Epoch                string         `json:"epoch,omitempty"`
	RootID               string         `json:"root_id,omitempty"`
	MembershipGeneration int            `json:"membership_generation,omitempty"`
	ThreadRoute          string         `json:"thread_route,omitempty"`
	Wake                 bool           `json:"wake"`
	Summary              string         `json:"summary,omitempty"`
	Payload              map[string]any `json:"payload,omitempty"`
	TriggerKind          string         `json:"-"`
	TriggerMsgID         string         `json:"-"`
}

// BotMessageRequest carries structured owner or channel messages sent to a bot.
type BotMessageRequest struct {
	// IM DMs and direct owner messages share the same search scope.
	IMWake bool `json:"-"`
	// QuietCompletion says that the end of this turn is no news: it neither flips the
	// unread flag of the bot's own session nor notifies. It says nothing about what the bot
	// posts into a conversation meanwhile: a message there reaches the owner by the rules of
	// imv2/attention.go, also in a turn that nobody but the bot knows of. So a background
	// turn that posts nothing stays silent, and a bot's answer to somebody doesn't.
	QuietCompletion      bool             `json:"-"`
	Key                  string           `json:"key,omitempty"`
	Text                 string           `json:"text"`
	Busy                 string           `json:"busy,omitempty"` // "queue" | "steer" | "steer_or_queue" (default) | "fail"
	TurnSource           string           `json:"turnSource,omitempty"`
	ChannelID            string           `json:"channelId,omitempty"`
	ChannelName          string           `json:"channelName,omitempty"`
	SourceLabel          string           `json:"sourceLabel,omitempty"`
	Epoch                string           `json:"epoch,omitempty"`
	RootID               string           `json:"rootId,omitempty"`
	MembershipGeneration int              `json:"membershipGeneration,omitempty"`
	Items                []map[string]any `json:"items,omitempty"`
	ContextItems         []map[string]any `json:"context_items,omitempty"`
	ComposerDocument     map[string]any   `json:"composer_document,omitempty"`
	// VerifyActiveChannelOrigin enforces transactional active channel epoch/generation
	// revalidation inside the delivery claim transaction (M4 P0-1).
	VerifyActiveChannelOrigin bool `json:"-"`
	OwnerIM                   bool `json:"-"`
	// AllowOwnerDMWorkerSteer is set only by trusted owner DM entry points.
	AllowOwnerDMWorkerSteer bool `json:"-"`
	// MaySteer keeps a message out of a running turn it doesn't belong to, although the origin is
	// the same: threads of a direct conversation share theirs. nil allows every such turn.
	MaySteer func(ctx context.Context, turnID string) bool `json:"-"`
	// RefusePaused is for a caller that keeps the message itself while the assistant is paused. The
	// answer is then ErrBotPaused, and nothing is stored here.
	RefusePaused bool `json:"-"`
	// DeliveryID optionally specifies a caller-reserved stable delivery ID (e.g. sched-deliv-<runID>)
	// for idempotent dispatch linkage across schedule/internal callers.
	DeliveryID string `json:"-"`
	// TriggerKind and TriggerMsgID record trusted telemetry metadata for the resulting turn.
	TriggerKind  string `json:"-"`
	TriggerMsgID string `json:"-"`
}
