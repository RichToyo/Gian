package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	defaultWorkerStallMinutes = 15
	paSettingsStallKey        = "pa.worker_stall_minutes"
	paOriginKeyPrefix         = "pa.active_origin."
	paJobOriginPrefix         = "pa.job_origin."
	paAssignOriginPrefix      = "pa.assignment_origin."
	paEventOriginPrefix       = "pa.event_origin."
	paChannelEpochPrefix      = "pa.channel_epoch_ready."
	defaultPageSize           = 20
	maxPageSize               = 100
	DefaultDetailPageChars    = 4096
)

// EngineOptions configures the PA / Bot Orchestration Engine.
type EngineOptions struct {
	// StaleJobAfter defaults to 24 hours. It never authorizes automatic closure.
	StaleJobAfter          time.Duration
	DB                     *sqlite.DB
	DataDir                string
	Bus                    *bus.Bus
	Sessions               SessionDriver
	Approvals              ApprovalResponder
	Channel                ChannelDriver
	DeadlineScheduler      DeadlineScheduler
	AgentLister            func(ctx context.Context) ([]storage.UserAgentStatusWire, error)
	AgentMCP               func(id, pluginID string) (supported, known bool)
	CatalogOptionsProvider func(ctx context.Context, agentID, executor string) ([]proxy.ConfigOption, error)
	CatalogResolveProvider func(ctx context.Context, agentID, executor, model string) ([]proxy.ConfigOption, bool, error)
	FrontCapabilities      func(context.Context, string) map[string]int
	Clock                  func() time.Time
	// AfterFunc starts the timers of the delivery retries (default time.AfterFunc). It must not
	// call fn before it returns.
	AfterFunc func(d time.Duration, fn func()) (stop func() bool)
	// RequestWait is how long a Worker's request waits for its assistant before the owner sees
	// it too (default 15 seconds).
	RequestWait time.Duration
}

type botLockEntry struct {
	mu   sync.Mutex
	refs int
}

// Engine owns Layer-2 PA bots, work items, worker delegations, asks, jailed memory,
// active turn origin enforcement, and per-bot FIFO wakeups.
type Engine struct {
	db                     *sqlite.DB
	dataDir                string
	bus                    *bus.Bus
	sessions               SessionDriver
	approvals              ApprovalResponder
	channel                ChannelDriver
	unifiedIM              UnifiedIMBridge
	deadlineScheduler      DeadlineScheduler
	agentLister            func(ctx context.Context) ([]storage.UserAgentStatusWire, error)
	agentMCP               func(id, pluginID string) (supported, known bool)
	catalogOptionsProvider func(ctx context.Context, agentID, executor string) ([]proxy.ConfigOption, error)
	catalogResolveProvider func(ctx context.Context, agentID, executor, model string) ([]proxy.ConfigOption, bool, error)
	routeAdvisor           RouteAdvisor
	memoryReviewScheduler  MemoryReviewScheduler
	askLifecycleHook       AskLifecycleHook
	onAssignmentEnded      func(ctx context.Context, assignmentID, sessionID, reason string)
	onUndelivered          func(ctx context.Context, botSessionID string)
	clock                  func() time.Time

	staleJobAfter time.Duration
	outbox        eventOutbox
	requestWait   time.Duration
	settleMu      sync.Mutex // one settling at a time; also guards workerSends
	answerMu      sync.Mutex
	answers       map[string]*decisionFlight
	workerSends   map[string]*workerSend

	writeMu           sync.Mutex
	localGroupMu      sync.Mutex
	onBotDeleted      []func(ctx context.Context, botID string) error
	onBotResumed      []func(botID string)
	frontCapabilities func(context.Context, string) map[string]int
	frontReports      sync.Map // agent ID and canonical provider -> last isolated handshake
	requestPath       atomic.Bool
	onFrontOff        func(context.Context, string) error
	frontChangeMu     sync.Mutex
	onFrontChanged    []func()

	botLocksMu sync.Mutex
	botLocks   map[string]*botLockEntry
}

// NewEngine constructs a PA orchestration Engine backed by M1 SQLite storage.
func NewEngine(opts EngineOptions) (*Engine, error) {
	if opts.DB == nil {
		return nil, fmt.Errorf("%w: sqlite db is required", ErrInvalidArgument)
	}
	if strings.TrimSpace(opts.DataDir) == "" {
		return nil, fmt.Errorf("%w: dataDir is required", ErrInvalidArgument)
	}
	sessions := opts.Sessions
	if sessions == nil {
		sessions = NewSQLiteSessionDriver(opts.DB)
	}
	clk := opts.Clock
	if clk == nil {
		clk = time.Now
	}
	afterFunc := opts.AfterFunc
	if afterFunc == nil {
		afterFunc = func(d time.Duration, fn func()) func() bool { return time.AfterFunc(d, fn).Stop }
	}
	requestWait := opts.RequestWait
	if requestWait <= 0 {
		requestWait = defaultRequestWait
	}
	return &Engine{
		staleJobAfter:          opts.StaleJobAfter,
		db:                     opts.DB,
		dataDir:                opts.DataDir,
		bus:                    opts.Bus,
		sessions:               sessions,
		approvals:              opts.Approvals,
		channel:                opts.Channel,
		deadlineScheduler:      opts.DeadlineScheduler,
		agentLister:            opts.AgentLister,
		agentMCP:               opts.AgentMCP,
		catalogOptionsProvider: opts.CatalogOptionsProvider,
		catalogResolveProvider: opts.CatalogResolveProvider,
		frontCapabilities:      opts.FrontCapabilities,
		clock:                  clk,
		outbox: eventOutbox{
			bots: map[string]*botOutbox{}, due: map[string]bool{}, signal: make(chan struct{}, 1), afterFunc: afterFunc,
		},
		requestWait: requestWait,
		workerSends: map[string]*workerSend{},
		botLocks:    make(map[string]*botLockEntry),
	}, nil
}

// SetOnAssignmentEnded registers a lifecycle callback invoked after an
// assignment ends or is cancelled so Host can immediately tear down
// session-bound resources such as Cua Driver subprocesses.
func (e *Engine) SetOnAssignmentEnded(fn func(ctx context.Context, assignmentID, sessionID, reason string)) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.onAssignmentEnded = fn
}

// SetDeadlineScheduler attaches a DeadlineScheduler after construction to avoid circular wiring.
func (e *Engine) SetDeadlineScheduler(s DeadlineScheduler) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.deadlineScheduler = s
}

// SetChannelDriver attaches a ChannelDriver after construction.
func (e *Engine) SetChannelDriver(d ChannelDriver) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.channel = d
}

// Channel returns the configured ChannelDriver (may be nil if M5 is not attached).
func (e *Engine) Channel() ChannelDriver {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	return e.channel
}

// SetUnifiedIMBridge attaches the Unified Local/Cloud IM bridge powering /api/pa/channels/*.
func (e *Engine) SetUnifiedIMBridge(b UnifiedIMBridge) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.unifiedIM = b
}

// UnifiedIMBridge returns the configured UnifiedIMBridge (nil when running standalone without M5 IM).
func (e *Engine) UnifiedIMBridge() UnifiedIMBridge {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	return e.unifiedIM
}

// Sessions returns the configured SessionDriver (live session.Manager driver or SQLite fallback).
func (e *Engine) Sessions() SessionDriver {
	if e == nil {
		return nil
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	return e.sessions
}

// OnBotDeleted registers a cleanup callback invoked when a bot is deleted (e.g. revoking connector files).
func (e *Engine) OnBotDeleted(fn func(ctx context.Context, botID string) error) {
	if fn == nil {
		return
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.onBotDeleted = append(e.onBotDeleted, fn)
}

// OnBotResumed registers a callback for an assistant that is no longer paused.
func (e *Engine) OnBotResumed(fn func(botID string)) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.onBotResumed = append(e.onBotResumed, fn)
}

// lockBot acquires a reference-counted per-bot mutex and evicts the entry from
// the map when no goroutines hold or wait on it (P2-6).
func (e *Engine) lockBot(botID string) func() {
	e.botLocksMu.Lock()
	entry, ok := e.botLocks[botID]
	if !ok {
		entry = &botLockEntry{}
		e.botLocks[botID] = entry
	}
	entry.refs++
	e.botLocksMu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		e.botLocksMu.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(e.botLocks, botID)
		}
		e.botLocksMu.Unlock()
	}
}

// ActiveBotLockCount reports the number of currently tracked per-bot locks (for testing P2-6).
func (e *Engine) ActiveBotLockCount() int {
	e.botLocksMu.Lock()
	defer e.botLocksMu.Unlock()
	return len(e.botLocks)
}

func (e *Engine) nowISO() string {
	return e.clock().UTC().Format(time.RFC3339Nano)
}

// OnFrontChanged registers a nonblocking configuration reconciliation hook.
func (e *Engine) OnFrontChanged(fn func()) {
	e.frontChangeMu.Lock()
	defer e.frontChangeMu.Unlock()
	e.onFrontChanged = append(e.onFrontChanged, fn)
}

func (e *Engine) publishChanged(botID string) {
	e.frontChangeMu.Lock()
	hooks := append([]func(){}, e.onFrontChanged...)
	e.frontChangeMu.Unlock()
	for _, fn := range hooks {
		fn()
	}
	if e.bus == nil {
		return
	}
	e.bus.Publish(bus.Event{
		Topic: "pa:changed",
		Payload: map[string]any{
			"type":   "pa:changed",
			"bot_id": botID,
		},
		Timestamp: e.clock().UTC(),
	})
}

// SetActiveTurnOrigin persists the trusted active dispatch origin for a bot (P0-1).
func (e *Engine) SetActiveTurnOrigin(ctx context.Context, botID string, origin TurnOrigin) error {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return err
	}
	if origin.Scope != SearchScopeDM && origin.Scope != SearchScopeChannel {
		return fmt.Errorf("%w: scope must be dm or channel", ErrInvalidArgument)
	}
	b, err := json.Marshal(origin)
	if err != nil {
		return err
	}
	return e.db.Settings().SetRaw(ctx, paOriginKeyPrefix+botID, string(b))
}

// ActiveTurnOriginChecked loads the trusted active dispatch origin for a bot from SQLite
// AND cross-checks any active running turn on the bot's session in one consistent read-only
// snapshot. It FAILS CLOSED (returns error) if persisted or running origin JSON is unreadable,
// malformed, contains duplicate/case-variant keys, has mismatched embedded turn_id, or violates
// DM/channel invariants (P0-1, R12-P0-1, R13-P0-1, R13-P1-1).
func (e *Engine) ActiveTurnOriginChecked(ctx context.Context, botID string) (TurnOrigin, error) {
	return VerifyBotActiveTurnOriginDB(ctx, e.db, botID)
}

// ActiveRunningTurnOrigin returns the trusted TurnOrigin of the bot's currently LIVE
// running turn (returning hasRunning=false if the bot has no live running turn / turn drained).
// R10-P0-1 & R9-P0-2: Derives session status, running turn identity + config_json, AND stored
// turn origin from ONE single consistent read-only SQLite snapshot transaction — NEVER making
// separate unsynchronized queries and NEVER falling back to DM when idle, when running turn ID
// is absent/mismatched, or when origin cannot be positively proven as an active DM turn in that
// exact snapshot!
func (e *Engine) ActiveRunningTurnOrigin(ctx context.Context, botID string) (TurnOrigin, bool, error) {
	tx, err := e.db.Reader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return TurnOrigin{}, false, fmt.Errorf("%w: failed to begin origin snapshot: %v", ErrPermissionDenied, err)
	}
	defer func() { _ = tx.Rollback() }()

	var sessionID sql.NullString
	var sessionStatus string
	if err := tx.QueryRowContext(ctx, `
		SELECT b.session_id, COALESCE(s.status, '')
		FROM pa_bots b
		LEFT JOIN sessions s ON s.id = b.session_id
		WHERE b.id = ? AND b.deleted_at IS NULL
	`, botID).Scan(&sessionID, &sessionStatus); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TurnOrigin{}, false, ErrNotFound
		}
		return TurnOrigin{}, false, err
	}
	if !sessionID.Valid || sessionID.String == "" {
		return TurnOrigin{}, false, nil
	}

	// R11-P0-1: Enforce single-running-turn invariant — query LIMIT 2 and fail closed if > 1 running turns exist!
	tRows, tErr := tx.QueryContext(ctx, `
		SELECT id, COALESCE(config_json, '')
		FROM turns
		WHERE session_id = ? AND status = 'running'
		ORDER BY turn_number DESC LIMIT 2
	`, sessionID.String)
	if tErr != nil {
		return TurnOrigin{}, false, fmt.Errorf("%w: failed to inspect running turns: %v", ErrPermissionDenied, tErr)
	}
	type liveTurnRow struct{ id, cfg string }
	var running []liveTurnRow
	for tRows.Next() {
		var rt liveTurnRow
		if sErr := tRows.Scan(&rt.id, &rt.cfg); sErr != nil {
			_ = tRows.Close()
			return TurnOrigin{}, false, fmt.Errorf("%w: failed to scan running turn: %v", ErrPermissionDenied, sErr)
		}
		running = append(running, rt)
	}
	if rErr := tRows.Err(); rErr != nil {
		_ = tRows.Close()
		return TurnOrigin{}, false, fmt.Errorf("%w: running turn cursor error: %v", ErrPermissionDenied, rErr)
	}
	_ = tRows.Close()
	if len(running) == 0 {
		return TurnOrigin{}, false, nil
	}
	if len(running) > 1 {
		return TurnOrigin{}, false, fmt.Errorf("%w: session %q has %d simultaneously running turns (fail closed)", ErrPermissionDenied, sessionID.String, len(running))
	}
	runTurnID, cfgJSON := running[0].id, running[0].cfg
	if sessionStatus != "running" {
		return TurnOrigin{}, false, fmt.Errorf("%w: session %q status %q disagrees with running turn %q", ErrPermissionDenied, sessionID.String, sessionStatus, runTurnID)
	}

	var storedOrigin TurnOrigin
	hasStored := false
	var rawStored string
	sErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, paOriginKeyPrefix+botID).Scan(&rawStored)
	if sErr == nil && strings.TrimSpace(rawStored) != "" {
		parsed, pErr := ParseTurnOriginStrict(rawStored)
		if pErr != nil {
			return TurnOrigin{}, true, pErr
		}
		storedOrigin = parsed
		hasStored = true
	} else if sErr != nil && !errors.Is(sErr, sql.ErrNoRows) {
		return TurnOrigin{}, true, fmt.Errorf("%w: failed to read persisted turn origin: %v", ErrPermissionDenied, sErr)
	}

	// R13-P0-1: Strictly validate running turn config_json (rejecting duplicate/case-variant keys!).
	cfgOrigin, hasCfgOrigin, cErr := ExtractTurnOriginFromConfigStrict(cfgJSON)
	if cErr != nil {
		return TurnOrigin{}, true, cErr
	}
	if hasCfgOrigin && cfgOrigin != nil {
		// R12-P0-1 & R16-P0-2: NEVER overwrite a mismatched embedded turn_id AND fail closed on ANY
		// conflict between live turn metadata and persisted active origin (scope/channel/epoch/root/generation)!
		if cfgOrigin.TurnID != "" && cfgOrigin.TurnID != runTurnID {
			return TurnOrigin{}, true, fmt.Errorf("%w: running turn %q embedded origin turn_id %q mismatch", ErrPermissionDenied, runTurnID, cfgOrigin.TurnID)
		}
		reconciled, rErr := reconcileLiveAndPersistedOrigin(*cfgOrigin, storedOrigin, hasStored, runTurnID)
		if rErr != nil {
			return TurnOrigin{}, true, rErr
		}
		return reconciled, true, nil
	}
	// Running turn has NO turn_origin in config_json: ONLY accept storedOrigin if explicitly bound to this exact runTurnID!
	if hasStored && storedOrigin.TurnID == runTurnID {
		if storedOrigin.Scope == SearchScopeDM && (storedOrigin.ChannelID != "" || storedOrigin.Epoch != "" || storedOrigin.RootID != "" || storedOrigin.MembershipGeneration != 0) {
			return TurnOrigin{}, true, fmt.Errorf("%w: inconsistent persisted DM turn origin carries channel metadata", ErrPermissionDenied)
		}
		return storedOrigin, true, nil
	}
	// Fail closed: NEVER default to DM when running turn lacks positive origin provenance!
	return TurnOrigin{}, true, fmt.Errorf("%w: running turn %q lacks trusted origin provenance", ErrPermissionDenied, runTurnID)
}

// VerifiedActiveOrigin returns a positively verified LIVE active TurnOrigin for a bot from its
// currently running turn ONLY. Completed/drained turns or stale stored origins NEVER authorize
// private memory access (R8-P1-1, R7-P1-1).
func (e *Engine) VerifiedActiveOrigin(ctx context.Context, botID string) (TurnOrigin, bool, error) {
	liveOrig, hasRunning, err := e.ActiveRunningTurnOrigin(ctx, botID)
	if err != nil {
		return TurnOrigin{}, false, err
	}
	if !hasRunning {
		return TurnOrigin{}, false, nil
	}
	return liveOrig, true, nil
}

// resolveTrustedMessageOrigin derives a trusted TurnOrigin from turnSource and
// channel/thread provenance fields (including membershipGeneration) for SendBotMessage,
// WakeBot, and HTTP retry paths (P0-1, R7-P1-3, R16-P0-1).
// Enforces a strict allowlist of recognized TurnSource values BEFORE deriving any
// channel provenance so unknown sources with channel metadata are rejected (400).
func resolveTrustedMessageOrigin(turnSource, channelID, epoch, rootID string, membershipGen int) (TurnOrigin, error) {
	if membershipGen < 0 {
		return TurnOrigin{}, fmt.Errorf("%w: membership_generation cannot be negative", ErrInvalidArgument)
	}
	ts := strings.ToLower(strings.TrimSpace(turnSource))
	ch := strings.TrimSpace(channelID)
	ep := strings.TrimSpace(epoch)
	rt := strings.TrimSpace(rootID)

	switch ts {
	case "dm", "connector", "automation", "schedule", "workbench":
		// P0-4 (R6), R14-P0-2 & R16-P0-1: Explicit DM-family dispatch MUST NEVER carry channel/epoch/root/membership metadata.
		if channelID != "" || epoch != "" || rootID != "" || membershipGen != 0 {
			return TurnOrigin{}, fmt.Errorf("%w: %s dispatch cannot carry channel/epoch/root/membership metadata", ErrInvalidArgument, ts)
		}
		return TurnOrigin{Scope: SearchScopeDM}, nil

	case "channel", "thread":
		if ch == "" || ep == "" {
			return TurnOrigin{}, fmt.Errorf("%w: %s dispatch requires non-empty channel_id and epoch provenance", ErrInvalidArgument, ts)
		}
		if ts == "thread" && rt == "" {
			return TurnOrigin{}, fmt.Errorf("%w: thread dispatch requires non-empty root_id provenance", ErrInvalidArgument)
		}
		return TurnOrigin{
			Scope:                SearchScopeChannel,
			ChannelID:            ch,
			Epoch:                ep,
			RootID:               rt,
			MembershipGeneration: membershipGen,
		}, nil

	case "":
		if ch != "" || ep != "" || rt != "" || membershipGen != 0 {
			if ch == "" || ep == "" {
				return TurnOrigin{}, fmt.Errorf("%w: channel dispatch requires non-empty channel_id and epoch provenance", ErrInvalidArgument)
			}
			return TurnOrigin{
				Scope:                SearchScopeChannel,
				ChannelID:            ch,
				Epoch:                ep,
				RootID:               rt,
				MembershipGeneration: membershipGen,
			}, nil
		}
		return TurnOrigin{Scope: SearchScopeDM}, nil

	default:
		// R7-P1-3: Reject any unrecognized TurnSource BEFORE deriving channel provenance!
		return TurnOrigin{}, fmt.Errorf("%w: unsupported turn_source %q", ErrInvalidArgument, turnSource)
	}
}

// PostDeliveryError indicates that a message delivery ALREADY committed in SQLite,
// but a subsequent metadata persistence step (active turn origin or pa_events linkage)
// failed. Callers MUST NOT release retry reservations or auto-retry without reconciling
// against Delivery.DeliveryID (P1-4, P1-7).
type PostDeliveryError struct {
	Delivery DeliveryResult
	Err      error
}

func (e *PostDeliveryError) Error() string {
	return fmt.Sprintf("post-delivery persistence failed (delivery_id=%s): %v", e.Delivery.DeliveryID, e.Err)
}

func (e *PostDeliveryError) Unwrap() error { return e.Err }

// mergeEffectiveOrigin combines the bot's trusted DB active origin with an optional
// credential/caller origin. Unconditionally compares ALL non-empty identity fields
// (TurnID, ChannelID, Epoch, RootID) BEFORE any scope-specific branching so conflicting
// identities against active DM or channel turns ALWAYS fail closed (P0-3, P0-9).
func mergeEffectiveOrigin(base TurnOrigin, caller *TurnOrigin) (TurnOrigin, error) {
	if base.Scope != SearchScopeDM && base.Scope != SearchScopeChannel {
		return TurnOrigin{}, fmt.Errorf("%w: invalid active origin scope", ErrPermissionDenied)
	}
	if caller == nil {
		return base, nil
	}
	if caller.Scope != SearchScopeDM && caller.Scope != SearchScopeChannel {
		return TurnOrigin{}, fmt.Errorf("%w: invalid caller origin scope", ErrPermissionDenied)
	}
	// P0-3 (R5) & R15-P0-1: Unconditionally reject conflicting non-empty identity fields (including
	// membership_generation!) across ALL scopes!
	if base.MembershipGeneration < 0 || caller.MembershipGeneration < 0 {
		return TurnOrigin{}, fmt.Errorf("%w: negative membership_generation", ErrPermissionDenied)
	}
	if base.TurnID != "" && caller.TurnID != "" && base.TurnID != caller.TurnID {
		return TurnOrigin{}, fmt.Errorf("%w: conflicting turn_id (%q vs %q)", ErrPermissionDenied, base.TurnID, caller.TurnID)
	}
	if base.ChannelID != "" && caller.ChannelID != "" && base.ChannelID != caller.ChannelID {
		return TurnOrigin{}, fmt.Errorf("%w: conflicting channel_id (%q vs %q)", ErrPermissionDenied, base.ChannelID, caller.ChannelID)
	}
	if base.Epoch != "" && caller.Epoch != "" && base.Epoch != caller.Epoch {
		return TurnOrigin{}, fmt.Errorf("%w: conflicting epoch (%q vs %q)", ErrPermissionDenied, base.Epoch, caller.Epoch)
	}
	if base.RootID != "" && caller.RootID != "" && base.RootID != caller.RootID {
		return TurnOrigin{}, fmt.Errorf("%w: conflicting root_id (%q vs %q)", ErrPermissionDenied, base.RootID, caller.RootID)
	}
	if base.MembershipGeneration != 0 && caller.MembershipGeneration != 0 && base.MembershipGeneration != caller.MembershipGeneration {
		return TurnOrigin{}, fmt.Errorf("%w: conflicting membership_generation (%d vs %d)", ErrPermissionDenied, base.MembershipGeneration, caller.MembershipGeneration)
	}
	if base.Scope == SearchScopeChannel && caller.Scope == SearchScopeChannel {
		// Concrete channel caller (carries channel_id/epoch/root_id/turn_id OR membership_generation)
		// MUST match membership_generation exactly (Gen-0 vs Gen-N is a conflict, never a silent fill!).
		// A bare channel-scope marker ({Scope: "channel"} with all fields empty/zero) inherits base.
		callerConcrete := caller.ChannelID != "" || caller.Epoch != "" || caller.RootID != "" || caller.TurnID != "" || caller.MembershipGeneration != 0
		if callerConcrete && base.MembershipGeneration != caller.MembershipGeneration {
			return TurnOrigin{}, fmt.Errorf("%w: conflicting membership_generation (%d vs %d)", ErrPermissionDenied, base.MembershipGeneration, caller.MembershipGeneration)
		}
	}
	if caller.Scope == SearchScopeDM && (caller.ChannelID != "" || caller.Epoch != "" || caller.RootID != "" || caller.MembershipGeneration != 0) {
		return TurnOrigin{}, fmt.Errorf("%w: dm caller origin cannot carry channel metadata", ErrPermissionDenied)
	}
	if caller.Scope == SearchScopeChannel {
		if base.Scope != SearchScopeChannel {
			out := *caller
			if out.TurnID == "" {
				out.TurnID = base.TurnID
			}
			return out, nil
		}
		out := base
		if out.ChannelID == "" {
			out.ChannelID = caller.ChannelID
		}
		if out.Epoch == "" {
			out.Epoch = caller.Epoch
		}
		if out.RootID == "" {
			out.RootID = caller.RootID
		}
		if out.TurnID == "" {
			out.TurnID = caller.TurnID
		}
		return out, nil
	}
	out := base
	if out.TurnID == "" {
		out.TurnID = caller.TurnID
	}
	return out, nil
}

// DeliveryCommitted reports that the underlying session delivery already committed
// before a subsequent metadata write failed (used by connector ingest to prevent duplicates) (P1-4 R6).
func (e *PostDeliveryError) DeliveryCommitted() bool { return true }

func saveOriginTx(ctx context.Context, tx *sql.Tx, key string, origin TurnOrigin) error {
	b, err := json.Marshal(origin)
	if err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`, key, string(b))
	if err != nil {
		return err
	}
	// P1-3 (R6): Assert RowsAffected == 1 so SQLite RAISE(IGNORE) NEVER silently drops pa.event_origin.*!
	if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
		return fmt.Errorf("save origin %q affected %d rows (expected 1)", key, n)
	}
	return nil
}

func (e *Engine) loadStoredOrigin(ctx context.Context, key string) (TurnOrigin, bool, error) {
	raw, ok, err := e.db.Settings().GetRaw(ctx, key)
	if err != nil {
		return TurnOrigin{}, false, err
	}
	if !ok || strings.TrimSpace(raw) == "" {
		return TurnOrigin{}, false, nil
	}
	o, err := parseStoredRecordOriginStrict(raw)
	if err != nil {
		return TurnOrigin{}, false, err
	}
	return o, true, nil
}

// originVisibleToCaller verifies that the caller carries a valid PA bot scope.
// In personal-use local IM, channel turns share the same PA tool scope as DM
// turns, so both SearchScopeDM and SearchScopeChannel can access the calling
// bot's own jobs, workers, events, and transcripts while invalid scopes fail closed.
func originVisibleToCaller(rec TurnOrigin, hasRec bool, fallbackTurnSource string, caller TurnOrigin) bool {
	if caller.Scope == SearchScopeDM || caller.Scope == SearchScopeChannel {
		_ = rec
		_ = hasRec
		_ = fallbackTurnSource
		return true
	}
	return false // fail closed on invalid/untrusted caller scope
}

func loadOriginTx(ctx context.Context, tx *sql.Tx, key string) (TurnOrigin, bool, error) {
	var raw string
	err := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, key).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return TurnOrigin{}, false, nil
	}
	if err != nil {
		return TurnOrigin{}, false, err
	}
	if strings.TrimSpace(raw) == "" {
		return TurnOrigin{}, false, nil
	}
	o, err := parseStoredRecordOriginStrict(raw)
	if err != nil {
		return TurnOrigin{}, false, err
	}
	return o, true, nil
}

// SetChannelEpochReady persists whether a bot's channel epoch is initialized and ready.
func (e *Engine) SetChannelEpochReady(ctx context.Context, botID string, ready bool) error {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return err
	}
	val := "false"
	if ready {
		val = "true"
	}
	return e.db.Settings().SetRaw(ctx, paChannelEpochPrefix+botID, val)
}

// IsChannelEpochReady returns whether the bot's channel epoch is ready in trusted DB state.
// When an explicit per-bot override is stored in config, that override governs; otherwise
// bots running with an attached Unified IM ChannelDriver default to ready.
func (e *Engine) IsChannelEpochReady(ctx context.Context, botID string) bool {
	raw, ok, err := e.db.Settings().GetRaw(ctx, paChannelEpochPrefix+botID)
	if err == nil && ok {
		return strings.TrimSpace(raw) == "true"
	}
	return e.Channel() != nil
}

// GetSettings returns global PA settings.
func (e *Engine) GetSettings(ctx context.Context) (PASettings, error) {
	raw, ok, err := e.db.Settings().GetRaw(ctx, paSettingsStallKey)
	if err != nil {
		return PASettings{}, err
	}
	mins := defaultWorkerStallMinutes
	if ok {
		if parsed, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil && parsed >= 1 && parsed <= 1440 {
			mins = parsed
		}
	}
	mode, _, err := e.db.Settings().GetRaw(ctx, "pa_front_mode")
	if mode != "ack" {
		mode = "off"
	}
	return PASettings{WorkerStallMinutes: mins, PAFrontMode: mode, QuickReplies: mode == "ack", RequestPath: e.requestPath.Load()}, err
}

// UpdateSettings updates global PA settings.
func (e *Engine) UpdateSettings(ctx context.Context, s PASettings) (PASettings, error) {
	return e.updateSettings(ctx, &s.WorkerStallMinutes, frontMode(s.PAFrontMode))
}

// Offline managers can be configured before a proxy connects. A completed
// handshake without Host MCP, however, is not an eligible manager.
func (e *Engine) botAgentEligible(id, pluginID string) bool {
	if e.agentMCP == nil {
		return true
	}
	supported, known := e.agentMCP(id, pluginID)
	return !known || supported
}

func (e *Engine) botAgent(ctx context.Context, id string) (storage.Agent, error) {
	if id == "" {
		return storage.Agent{}, nil
	}
	ag, err := e.db.Agents().Get(ctx, id)
	if errors.Is(err, storage.ErrNotFound) {
		return storage.Agent{}, fmt.Errorf("%w: agent %q not found", ErrNotFound, id)
	}
	if err != nil {
		return storage.Agent{}, err
	}
	if !e.botAgentEligible(ag.ID, ag.PluginID) {
		return storage.Agent{}, fmt.Errorf("%w: agent %q does not support Host MCP", ErrAgentNotReady, id)
	}
	if ag.Executor == "" {
		ag.Executor = ag.PluginID
	}
	return ag, nil
}

// CreateBot creates a new PA bot with canonical lowercase ID enforcement, initializes
// its jailed memory directory, and binds a primary session.
func (e *Engine) CreateBot(ctx context.Context, req CreateBotRequest) (Bot, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" || len(name) > 120 {
		return Bot{}, fmt.Errorf("%w: bot name must be 1..120 chars", ErrInvalidArgument)
	}

	botID := strings.TrimSpace(req.ID)
	if botID == "" {
		botID = strings.ToLower(uuid.NewString())
	} else if err := ValidateBotID(botID); err != nil {
		return Bot{}, err
	}

	// Reject case-variant collisions even across deleted/existing rows (P0-2).
	var collisionCount int
	if err := e.db.Reader().QueryRowContext(ctx,
		`SELECT COUNT(1) FROM pa_bots WHERE LOWER(id) = LOWER(?)`, botID,
	).Scan(&collisionCount); err != nil {
		return Bot{}, err
	}
	if collisionCount > 0 {
		return Bot{}, fmt.Errorf("%w: bot id %q already exists (case-insensitive)", ErrConflict, botID)
	}

	ag, err := e.botAgent(ctx, strings.TrimSpace(req.AgentID))
	if err != nil {
		return Bot{}, err
	}
	agentID, executor := ag.ID, ag.Executor

	if err := e.validateFront(ctx, agentID, "", &req.FrontOptions, false); err != nil {
		return Bot{}, err
	}
	if _, err := EnsureMemoryDir(e.dataDir, botID); err != nil {
		return Bot{}, err
	}

	chosenWorkspaceID := strings.TrimSpace(req.WorkspaceID)
	homeWorkspaceID := ""
	sessionWorkspaceID := chosenWorkspaceID
	if chosenWorkspaceID != "" {
		if _, err := e.db.Workspaces().Get(ctx, chosenWorkspaceID); err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return Bot{}, fmt.Errorf("%w: workspace %q not found", ErrNotFound, chosenWorkspaceID)
			}
			return Bot{}, err
		}
	} else {
		homeWS, err := e.ensureBotHomeWorkspace(ctx, botID, name)
		if err != nil {
			return Bot{}, err
		}
		homeWorkspaceID = homeWS.ID
		sessionWorkspaceID = homeWS.ID
	}

	var lookJSON sql.NullString
	if req.Look != nil {
		lookCopy := *req.Look
		if !lookCopy.IsSlackFilled() {
			lookCopy.Source = ""
		}
		b, err := json.Marshal(&lookCopy)
		if err != nil {
			return Bot{}, fmt.Errorf("%w: invalid look: %v", ErrInvalidArgument, err)
		}
		lookJSON = sql.NullString{String: string(b), Valid: true}
	}
	optOuts := req.MCPOptOuts
	if optOuts == nil {
		optOuts = []string{}
	}
	optOutsJSON, _ := json.Marshal(optOuts)
	now := e.nowISO()

	fullAccessMode, sessCfg, turnCfg := e.resolveFullAccess(ctx, agentID, executor)
	sessReq := CreateSessionRequest{
		WorkspaceID:        sessionWorkspaceID,
		AgentID:            agentID,
		Executor:           executor,
		Name:               name,
		SessionType:        "manager",
		ApprovalMode:       fullAccessMode,
		SessionConfig:      sessCfg,
		TurnConfig:         turnCfg,
		CreatedByActorKind: "internal_session",
		CreatedByActorID:   "bot:" + botID,
	}

	// R13-P1-3: Create primary session and pa_bots row atomically in ONE SQLite transaction
	// so any failure or ignored INSERT rolls back the session too (zero orphan sessions)!
	if txCreator, ok := e.sessions.(txSessionCreator); ok {
		releaseWrite := writeguard.Lock(&e.writeMu)
		defer releaseWrite()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			return Bot{}, txErr
		}
		defer tx.Rollback()
		sess, err := txCreator.CreateSessionTx(ctx, tx, sessReq)
		if err == nil {
			var insRes sql.Result
			insRes, err = tx.ExecContext(ctx, `
				INSERT INTO pa_bots (
					id, name, agent_id, session_id, workspace_id, home_workspace_id, look_json, instructions, paused,
					allow_external_channels, mcp_opt_outs_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
			`, botID, name, nullString(agentID), sess.ID, nullString(chosenWorkspaceID), nullString(homeWorkspaceID), lookJSON, req.Instructions,
				boolToInt(req.AllowExternalChannels), string(optOutsJSON), now, now)
			if err == nil {
				if n, raErr := insRes.RowsAffected(); raErr != nil || n != 1 {
					err = fmt.Errorf("failed to create bot %q (affected=%d)", botID, n)
				}
			}
		}
		if err == nil {
			err = req.FrontOptions.save(ctx, tx, botID)
		}
		if err == nil {
			err = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
		releaseWrite()
		if err != nil {
			return Bot{}, err
		}
	} else {
		e := e.writerScope()
		defer e.writeMu.Unlock()
		sess, err := e.sessions.CreateSession(ctx, sessReq)
		if err != nil {
			return Bot{}, err
		}
		e.writeMu.Lock()
		tx, err := e.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			e.writeMu.Unlock()
			return Bot{}, err
		}
		insRes, err := tx.ExecContext(ctx, `
			INSERT INTO pa_bots (
				id, name, agent_id, session_id, workspace_id, home_workspace_id, look_json, instructions, paused,
				allow_external_channels, mcp_opt_outs_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
		`, botID, name, nullString(agentID), sess.ID, nullString(chosenWorkspaceID), nullString(homeWorkspaceID), lookJSON, req.Instructions,
			boolToInt(req.AllowExternalChannels), string(optOutsJSON), now, now)
		if err == nil {
			if n, raErr := insRes.RowsAffected(); raErr != nil || n != 1 {
				err = fmt.Errorf("failed to create bot %q (affected=%d)", botID, n)
			}
		}
		if err == nil {
			err = req.FrontOptions.save(ctx, tx, botID)
		}
		if err == nil {
			err = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
		e.writeMu.Unlock()
		if err != nil {
			return Bot{}, err
		}
	}

	e.publishChanged(botID)
	return e.GetBot(ctx, botID)
}

// GetBot fetches an active (non-deleted) bot by ID.
func (e *Engine) GetBot(ctx context.Context, botID string) (Bot, error) {
	row := e.db.Reader().QueryRowContext(ctx, botSelectSQL+` WHERE b.id = ? AND b.deleted_at IS NULL`, botID)
	b, err := e.scanBot(ctx, row)
	if errors.Is(err, sql.ErrNoRows) {
		return Bot{}, ErrNotFound
	}
	if err == nil && b.SessionID != "" && b.WorkspaceID == nil && b.HomeWorkspaceID == nil {
		e.bindLegacyBotHomeWorkspace(ctx, &b)
	}
	return b, err
}

// CanAutoWake excludes unavailable bots rather than queueing implicit turns for resume.
func (e *Engine) CanAutoWake(ctx context.Context, id string) bool {
	var active bool
	err := e.db.Reader().QueryRowContext(ctx, "SELECT paused = 0 AND deleted_at IS NULL FROM pa_bots WHERE id = ?", id).Scan(&active)
	return err == nil && active
}

// LookupDeletedBotName returns the last known display name for a soft-deleted
// local PA bot, if a deleted_at record still exists in pa_bots.
func (e *Engine) LookupDeletedBotName(ctx context.Context, botID string) (string, bool) {
	id := strings.TrimSpace(botID)
	if e == nil || e.db == nil || id == "" {
		return "", false
	}
	var name string
	err := e.db.Reader().QueryRowContext(ctx,
		`SELECT COALESCE(name, '') FROM pa_bots WHERE id = ? AND deleted_at IS NOT NULL`,
		id,
	).Scan(&name)
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(name), true
}

// GetBotBySessionID looks up an active bot by its primary session_id.
func (e *Engine) GetBotBySessionID(ctx context.Context, sessionID string) (Bot, error) {
	if strings.TrimSpace(sessionID) == "" {
		return Bot{}, ErrNotFound
	}
	row := e.db.Reader().QueryRowContext(ctx, botSelectSQL+` WHERE b.session_id = ? AND b.deleted_at IS NULL`, sessionID)
	b, err := e.scanBot(ctx, row)
	if errors.Is(err, sql.ErrNoRows) {
		return Bot{}, ErrNotFound
	}
	return b, err
}

// ListBots returns all active (non-deleted) bots ordered by creation time.
func (e *Engine) ListBots(ctx context.Context) ([]Bot, error) {
	rows, err := e.db.Reader().QueryContext(ctx, botSelectSQL+` WHERE b.deleted_at IS NULL ORDER BY b.created_at ASC, b.id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Bot{}
	for rows.Next() {
		b, err := e.scanBot(ctx, rows)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// GetBotDetail returns the bot along with its wire session DTO, work items, asks,
// worker assignments, followups (deadlines), automations, interactions, and events (P1-3).
func (e *Engine) GetBotDetail(ctx context.Context, botID string) (BotDetail, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return BotDetail{}, err
	}
	var sessWirePtr *storage.SessionWire
	if bot.SessionID != "" {
		if s, err := e.sessions.GetSession(ctx, bot.SessionID); err == nil {
			w := s.ToWire()
			sessWirePtr = &w
		}
	}
	asks, err := e.listAsks(ctx, botID, "")
	if err != nil {
		return BotDetail{}, err
	}
	for i := range asks {
		if asks[i].Options == nil {
			asks[i].Options = []string{}
		}
	}
	workers, err := e.listAssignments(ctx, botID, "")
	if err != nil {
		return BotDetail{}, err
	}
	for i := range workers {
		switch workers[i].Status {
		case "running":
			workers[i].Status = "active"
		case "cancelled":
			workers[i].Status = "stopped"
		}
	}
	events, _, err := e.ListEvents(ctx, botID, "", defaultPageSize)
	if err != nil {
		return BotDetail{}, err
	}
	return BotDetail{
		Bot:          bot,
		Session:      sessWirePtr,
		WorkItems:    e.listBotWorkItems(ctx, bot),
		Asks:         asks,
		Workers:      workers,
		Followups:    e.listBotFollowups(ctx, bot),
		Automations:  e.listBotAutomations(ctx, bot),
		Interactions: e.listBotPendingInteractions(ctx, bot, workers),
		Events:       events,
		History:      []map[string]any{},
		Capabilities: map[string]bool{
			"paFrontEligible":  bot.Front.Eligible,
			"memory":           true,
			"connectors":       true,
			"externalChannels": bot.AllowExternalChannels,
		},
	}, nil
}

// UpdateBot applies partial metadata updates to an active bot.
func (e *Engine) UpdateBot(ctx context.Context, botID string, req UpdateBotRequest) (Bot, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return Bot{}, err
	}
	wasPaused := bot.Paused
	oldAgentID := bot.AgentID
	existingFrontModel := bot.Front.Model
	if req.Name != nil {
		n := strings.TrimSpace(*req.Name)
		if n == "" || len(n) > 120 {
			return Bot{}, fmt.Errorf("%w: bot name must be 1..120 chars", ErrInvalidArgument)
		}
		bot.Name = n
	}
	if req.AgentID != nil {
		ag, err := e.botAgent(ctx, strings.TrimSpace(*req.AgentID))
		if err != nil {
			return Bot{}, err
		}
		bot.AgentID = ag.ID
	}
	agentSwitched := req.AgentID != nil && bot.AgentID != oldAgentID
	effectiveExistingModel := existingFrontModel
	if agentSwitched {
		effectiveExistingModel = ""
	}
	if err := e.validateFront(ctx, bot.AgentID, effectiveExistingModel, &req.FrontOptions, true); err != nil {
		return Bot{}, err
	}
	if agentSwitched {
		if req.FrontOptions.model == nil {
			empty := ""
			req.FrontOptions.model = &empty
		}
		if req.FrontOptions.effort == nil {
			empty := ""
			req.FrontOptions.effort = &empty
		}
	}
	if req.Look != nil {
		lookCopy := *req.Look
		if !lookCopy.IsSlackFilled() {
			lookCopy.Source = ""
		}
		bot.Look = &lookCopy
	}
	if req.Instructions != nil {
		bot.Instructions = *req.Instructions
	}
	if req.Paused != nil {
		bot.Paused = *req.Paused
	}
	if req.AllowExternalChannels != nil {
		bot.AllowExternalChannels = *req.AllowExternalChannels
	}
	if req.MCPOptOuts != nil {
		bot.MCPOptOuts = append([]string{}, (*req.MCPOptOuts)...)
	}
	if req.WorkspaceID != nil {
		targetProjectWS := strings.TrimSpace(*req.WorkspaceID)
		var sessionTargetWS string
		if targetProjectWS != "" {
			if _, err := e.db.Workspaces().Get(ctx, targetProjectWS); err != nil {
				if errors.Is(err, storage.ErrNotFound) {
					return Bot{}, fmt.Errorf("%w: workspace %q not found", ErrNotFound, targetProjectWS)
				}
				return Bot{}, err
			}
			sessionTargetWS = targetProjectWS
			bot.WorkspaceID = &targetProjectWS
		} else {
			homeWS, err := e.ensureBotHomeWorkspace(ctx, bot.ID, bot.Name)
			if err != nil {
				return Bot{}, err
			}
			homeID := homeWS.ID
			bot.HomeWorkspaceID = &homeID
			bot.WorkspaceID = nil
			sessionTargetWS = homeID
		}
		if bot.SessionID != "" {
			if err := e.moveBotSessionWorkspace(ctx, bot.SessionID, sessionTargetWS); err != nil {
				return Bot{}, err
			}
		}
	}

	var lookJSON sql.NullString
	if bot.Look != nil {
		b, err := json.Marshal(bot.Look)
		if err != nil {
			return Bot{}, err
		}
		lookJSON = sql.NullString{String: string(b), Valid: true}
	}
	optOutsJSON, _ := json.Marshal(bot.MCPOptOuts)
	now := e.nowISO()

	resumed := wasPaused && !bot.Paused
	releaseWrite := writeguard.Lock(&e.writeMu)
	defer releaseWrite()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return Bot{}, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `
		UPDATE pa_bots
		SET name = ?, agent_id = ?, workspace_id = ?, home_workspace_id = ?, look_json = ?, instructions = ?, paused = ?,
			allow_external_channels = ?, mcp_opt_outs_json = ?, updated_at = ?
		WHERE id = ? AND deleted_at IS NULL
	`, bot.Name, nullString(bot.AgentID), nullString(derefStr(bot.WorkspaceID)), nullString(derefStr(bot.HomeWorkspaceID)),
		lookJSON, bot.Instructions,
		boolToInt(bot.Paused), boolToInt(bot.AllowExternalChannels),
		string(optOutsJSON), now, botID)
	if err == nil {
		if n, _ := res.RowsAffected(); n == 0 {
			err = ErrNotFound
		}
	}
	if err == nil && resumed {
		err = releaseHeldEventsTx(ctx, tx, botID, now)
	}
	if err == nil {
		err = req.FrontOptions.save(ctx, tx, botID)
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	hooks := append([]func(string){}, e.onBotResumed...)
	releaseWrite()
	if err != nil {
		return Bot{}, err
	}
	if req.mode != nil {
		if err := e.frontChanged(ctx, botID, *req.mode); err != nil {
			return Bot{}, err
		}
	}
	e.publishChanged(botID)
	updatedBot, err := e.GetBot(ctx, botID)
	if err != nil {
		return Bot{}, err
	}
	if resumed {
		e.sendHeldEvents(ctx, botID)
		for _, hook := range hooks {
			hook(botID)
		}
	}
	return updatedBot, nil
}

// SetBotPaused toggles a bot's paused flag.
func (e *Engine) SetBotPaused(ctx context.Context, botID string, paused bool) (Bot, error) {
	return e.UpdateBot(ctx, botID, UpdateBotRequest{Paused: &paused})
}

// SetExternalChannels toggles whether a bot may participate in external Company IM channels.
func (e *Engine) SetExternalChannels(ctx context.Context, botID string, allow bool) (Bot, error) {
	return e.UpdateBot(ctx, botID, UpdateBotRequest{AllowExternalChannels: &allow})
}

// SetMCPOptOuts persists the bot's MCP tool/server opt-out list (PR #24).
func (e *Engine) SetMCPOptOuts(ctx context.Context, botID string, optOuts []string) (Bot, error) {
	if optOuts == nil {
		optOuts = []string{}
	}
	return e.UpdateBot(ctx, botID, UpdateBotRequest{MCPOptOuts: &optOuts})
}

// DeleteBot soft-deletes a bot and revokes all of its active connector bindings (P1-9).
func (e *Engine) DeleteBot(ctx context.Context, botID string) error {
	now := e.nowISO()
	releaseWrite := writeguard.Lock(&e.writeMu)
	defer releaseWrite()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `
		UPDATE pa_bots SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL
	`, now, now, botID)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		_ = tx.Rollback()
		return ErrNotFound
	}
	// Atomically revoke ALL active connector bindings belonging to the deleted bot and verify
	// expected RowsAffected + zero remaining unrevoked bindings before commit (P1-9, R13-P1-5).
	var activeConns int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM pa_connectors WHERE bot_id = ? AND revoked_at IS NULL
	`, botID).Scan(&activeConns); err != nil {
		_ = tx.Rollback()
		return err
	}
	if activeConns > 0 {
		cRes, err := tx.ExecContext(ctx, `
			UPDATE pa_connectors SET revoked_at = ?, updated_at = ? WHERE bot_id = ? AND revoked_at IS NULL
		`, now, now, botID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if n, raErr := cRes.RowsAffected(); raErr != nil || n != int64(activeConns) {
			_ = tx.Rollback()
			return fmt.Errorf("failed to revoke active connectors for bot %q (expected=%d affected=%d)", botID, activeConns, n)
		}
		var stillActive int
		if err := tx.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM pa_connectors WHERE bot_id = ? AND revoked_at IS NULL
		`, botID).Scan(&stillActive); err != nil || stillActive != 0 {
			_ = tx.Rollback()
			return fmt.Errorf("unrevoked connectors remain for deleted bot %q (remaining=%d)", botID, stillActive)
		}
	}
	var botSessionID, botIMMemberID string
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(session_id, ''), COALESCE(im_member_id, '') FROM pa_bots WHERE id = ?`, botID).Scan(&botSessionID, &botIMMemberID); err != nil {
		_ = tx.Rollback()
		return err
	}
	// Archive all sessions (primary, workers, legacy remote: actor-ID sessions, and
	// transitive orphan subtasks) and active schedules unambiguously owned by this bot.
	archivedIDs, runningIDs, archivedSchedules, err := archiveDeletedBotResourcesTx(ctx, tx, now, botID, botSessionID, botIMMemberID)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	hooks := append([]func(context.Context, string) error{}, e.onBotDeleted...)
	releaseWrite()

	if e.sessions != nil {
		for _, sid := range runningIDs {
			_, _ = e.sessions.StopSession(ctx, sid)
		}
	}
	for _, sid := range archivedIDs {
		e.emitSessionWorkspaceUpdated(ctx, sid)
	}
	e.publishSchedulesArchived(archivedSchedules)
	for _, fn := range hooks {
		_ = fn(ctx, botID)
	}
	e.publishChanged(botID)
	return nil
}

// EnsureConversation ensures the bot has an active primary session and memory directory.
func (e *Engine) EnsureConversation(ctx context.Context, botID string) (storage.Session, error) {
	return e.ensureConversation(ctx, botID, false)
}

func (e *Engine) ensureConversation(ctx context.Context, botID string, startingTurn bool) (storage.Session, error) {
	unlock := e.lockBot(botID)
	defer unlock()

	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return storage.Session{}, err
	}
	return e.conversationLocked(ctx, bot, startingTurn)
}

func (e *Engine) conversationLocked(ctx context.Context, bot Bot, startingTurn bool) (storage.Session, error) {
	botID := bot.ID
	if _, err := EnsureMemoryDir(e.dataDir, botID); err != nil {
		return storage.Session{}, err
	}
	rotate := startingTurn && bot.PendingAgentID != ""
	ag, err := e.botAgent(ctx, bot.AgentID)
	if err != nil {
		return storage.Session{}, err
	}
	if bot.SessionID != "" && !rotate {
		if s, err := e.sessions.GetSession(ctx, bot.SessionID); err == nil {
			if strings.TrimSpace(derefStr(s.WorkspaceID)) == "" {
				if wsID, bErr := e.ensureBotWorkspaceBound(ctx, &bot, s); bErr == nil && wsID != "" {
					if refreshed, rErr := e.sessions.GetSession(ctx, bot.SessionID); rErr == nil {
						return refreshed, nil
					}
				}
			}
			return s, nil
		}
	}

	executor := ag.Executor
	fullAccessMode, sessCfg, turnCfg := e.resolveFullAccess(ctx, bot.AgentID, executor)
	targetWS, err := e.resolveBotConversationWorkspace(ctx, &bot)
	if err != nil {
		return storage.Session{}, err
	}
	sessReq := CreateSessionRequest{
		WorkspaceID:        targetWS,
		AgentID:            bot.AgentID,
		Executor:           executor,
		Name:               bot.Name,
		SessionType:        "manager",
		ApprovalMode:       fullAccessMode,
		SessionConfig:      sessCfg,
		TurnConfig:         turnCfg,
		CreatedByActorKind: "internal_session",
		CreatedByActorID:   "bot:" + bot.ID,
	}
	if rotate {
		return e.rotateBotAgent(ctx, bot, sessReq)
	}
	prevSessionID := bot.SessionID
	now := e.nowISO()
	var sess storage.Session
	// R13-P1-3 & R14-P1-2: Wrap session creation and CAS-guarded pa_bots session binding atomically
	// in ONE SQLite tx! On CAS miss (another concurrent Engine already bound a session), roll back
	// the newly inserted session (zero orphans!) and return the winning bound session.
	if txCreator, ok := e.sessions.(txSessionCreator); ok {
		releaseWrite := writeguard.Lock(&e.writeMu)
		defer releaseWrite()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			return storage.Session{}, txErr
		}
		defer tx.Rollback()
		casMissed := false
		sess, err = txCreator.CreateSessionTx(ctx, tx, sessReq)
		if err == nil {
			var updRes sql.Result
			updRes, err = tx.ExecContext(ctx, `
				UPDATE pa_bots SET session_id = ?, updated_at = ?
				WHERE id = ? AND deleted_at IS NULL AND COALESCE(session_id, '') = ?
			`, sess.ID, now, botID, prevSessionID)
			if err == nil {
				if n, raErr := updRes.RowsAffected(); raErr != nil || n != 1 {
					casMissed = true
					err = fmt.Errorf("failed to bind bot session %q (affected=%d)", botID, n)
				}
			}
		}
		if err == nil {
			err = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
		releaseWrite()
		if err != nil {
			if casMissed {
				if latestBot, bErr := e.GetBot(ctx, botID); bErr == nil && latestBot.SessionID != "" && latestBot.SessionID != prevSessionID {
					if winningSess, sErr := e.sessions.GetSession(ctx, latestBot.SessionID); sErr == nil {
						return winningSess, nil
					}
				}
			}
			return storage.Session{}, err
		}
	} else {
		sess, err = e.sessions.CreateSession(ctx, sessReq)
		if err != nil {
			return storage.Session{}, err
		}
		updRes, err := writeguard.Exec(ctx, &e.writeMu, e.db.Writer(), `
			UPDATE pa_bots SET session_id = ?, updated_at = ?
			WHERE id = ? AND deleted_at IS NULL AND COALESCE(session_id, '') = ?
		`, sess.ID, now, botID, prevSessionID)
		if err != nil {
			return storage.Session{}, err
		}
		if n, raErr := updRes.RowsAffected(); raErr != nil || n != 1 {
			if latestBot, bErr := e.GetBot(ctx, botID); bErr == nil && latestBot.SessionID != "" && latestBot.SessionID != prevSessionID {
				if winningSess, sErr := e.sessions.GetSession(ctx, latestBot.SessionID); sErr == nil {
					return winningSess, nil
				}
			}
			return storage.Session{}, fmt.Errorf("failed to bind bot session %q (affected=%d)", botID, n)
		}
	}
	e.publishChanged(botID)
	return sess, nil
}

// SendBotMessage sends an owner or channel message (preserving structured
// items/context/composer_document and trusted turn origin) into the bot's primary
// session and records a pa_event (P0-1, P0-9).
func (e *Engine) SendBotMessage(ctx context.Context, botID string, req BotMessageRequest) (DeliveryResult, error) {
	text := strings.TrimSpace(req.Text)
	if text == "" && len(req.Items) == 0 && len(req.ContextItems) == 0 && req.ComposerDocument == nil {
		return DeliveryResult{}, fmt.Errorf("%w: message text is required", ErrInvalidArgument)
	}
	rawTurnSource := strings.ToLower(strings.TrimSpace(req.TurnSource))
	origin, err := resolveTrustedMessageOrigin(rawTurnSource, req.ChannelID, req.Epoch, req.RootID, req.MembershipGeneration)
	if err != nil {
		return DeliveryResult{}, err
	}
	// P0-7 (R5): Canonicalize turnSource from the resolved trusted origin so a channel/thread
	// message with omitted TurnSource is NEVER persisted as turn_source="dm"!
	turnSource := rawTurnSource
	imWake := req.IMWake || origin.Scope == SearchScopeChannel
	quietCompletion := imWake || req.QuietCompletion || isBackgroundTurnSource(rawTurnSource)
	if origin.Scope == SearchScopeChannel {
		if turnSource == "" || turnSource == "dm" {
			if origin.RootID != "" && rawTurnSource == "thread" {
				turnSource = "thread"
			} else {
				turnSource = "channel"
			}
		}
	} else if turnSource == "" {
		turnSource = "dm"
	}

	busyPolicy := strings.TrimSpace(req.Busy)
	steerWithFallback := false
	switch busyPolicy {
	case "queue", "steer", "fail":
	case "", "steer_or_queue":
		busyPolicy = "steer"
		steerWithFallback = true
	default:
		return DeliveryResult{}, fmt.Errorf("%w: unsupported busy policy %q", ErrInvalidArgument, req.Busy)
	}
	var deadlineJobID string
	if req.TriggerKind == "deadline" && req.DeliveryID != "" {
		deadlineJobID, err = e.deadlineDeliveryJob(ctx, botID, req.DeliveryID)
		if err != nil {
			return DeliveryResult{}, err
		}
	}
	eventTurnSource, displayOrigin := e.buildTurnDisplayOrigin(
		ctx, turnSource, origin.ChannelID, req.ChannelName, origin.RootID, req.SourceLabel, req.DeliveryID,
	)
	req.Text, req.Busy, req.TurnSource = text, busyPolicy, turnSource
	req.IMWake, req.QuietCompletion = imWake, quietCompletion
	sessID, held, err := e.admitBotMessage(ctx, botID, req, origin, deadlineJobID)
	if err != nil {
		return DeliveryResult{}, err
	}
	if held != nil {
		// Never run the outbox under the bot lock. Recheck after storing: a
		// resume or turn completion may already have raced the insert.
		if held.Event.deliveryState == deliveryHeldRetry {
			e.deliverSoon(ctx, botID)
		} else {
			e.sendIfResumedMeanwhile(ctx, botID)
		}
		e.publishChanged(botID)
		return *held, nil
	}
	deliv, err := e.dispatchBotMessage(ctx, botID, sessID, req, origin, displayOrigin, steerWithFallback)
	if err != nil {
		return deliv, err
	}
	payload := messagePayload(req, deliv.DeliveryID, deliv.State)
	enrichEventPayloadOrigin(payload, deliv.DeliveryID, eventTurnSource, displayOrigin)
	if deliv.TurnID != "" {
		payload["turn_id"] = deliv.TurnID
	}
	if deliv.QueueID != "" {
		payload["queue_id"] = deliv.QueueID
	}
	now := e.nowISO()
	eventID, evErr := e.recordEventAt(ctx, botID, "", "", "bot.message", eventTurnSource, payload, origin, now)
	if evErr != nil {
		return deliv, &PostDeliveryError{Delivery: deliv, Err: fmt.Errorf("record bot.message event linkage: %w", evErr)}
	}
	raw, _ := json.Marshal(payload)
	deliv.Event = &PAEvent{ID: eventID, BotID: botID, Kind: "bot.message", TurnSource: eventTurnSource, Payload: raw, CreatedAt: now}
	// If a fast proxy turn already completed before event_origin was persisted, mirror its channel reply now (idempotent).
	if deliv.TurnID != "" && origin.Scope == SearchScopeChannel {
		var turnStatus string
		if e.db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, deliv.TurnID).Scan(&turnStatus) == nil &&
			(turnStatus == "completed" || turnStatus == "stopped") {
			_, _ = e.HandleBotTurnFinished(ctx, botID, deliv.TurnID)
		}
	}
	e.publishChanged(botID)
	return deliv, nil
}

func messagePayload(req BotMessageRequest, deliveryID, state string) map[string]any {
	payload := map[string]any{"text": req.Text, "delivery_id": deliveryID, "state": state}
	if req.IMWake {
		payload["im_wake"] = true
	}
	if req.QuietCompletion {
		payload["quiet_completion"] = true
	}
	if len(req.Items) > 0 {
		payload["items"] = req.Items
	}
	if len(req.ContextItems) > 0 {
		payload["context_items"] = req.ContextItems
	}
	if req.ComposerDocument != nil {
		payload["composer_document"] = req.ComposerDocument
	}
	if req.Key != "" {
		payload["client_key"] = req.Key
	}
	return payload
}

// Serialize the decision to rotate or join the outbox with the insert, so
// another sender cannot overtake a held message as the old turn ends.
func (e *Engine) admitBotMessage(ctx context.Context, botID string, req BotMessageRequest, origin TurnOrigin, deadlineJobID string) (string, *DeliveryResult, error) {
	unlock := e.lockBot(botID)
	defer unlock()
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return "", nil, err
	}
	if bot.Paused && req.RefusePaused {
		return "", nil, ErrBotPaused
	}
	wait, err := e.hasSwitchMessages(ctx, botID)
	if err != nil {
		return "", nil, err
	}
	if !bot.Paused && !wait {
		sess, err := e.conversationLocked(ctx, bot, true)
		if !errors.Is(err, errSwitchBusy) {
			return sess.ID, nil, err
		}
		wait = true
	}
	if bot.Paused && bot.SessionID == "" {
		if ensured, err := e.conversationLocked(ctx, bot, false); err == nil {
			bot.SessionID = ensured.ID
		}
	}
	deliveryID := strings.TrimSpace(req.DeliveryID)
	if deliveryID == "" {
		deliveryID = uuid.NewString()
	}
	payload := messagePayload(req, deliveryID, "pending")
	payload["pending_text"] = req.Text
	state := deliveryHeldPaused
	if wait || bot.PendingAgentID != "" {
		state = deliveryHeldRetry
		payload["wait_for_idle"] = true
		payload["owner_im"] = req.OwnerIM
		payload["verify_channel"] = req.VerifyActiveChannelOrigin
		payload["trigger_kind"] = req.TriggerKind
		payload["trigger_msg_id"] = req.TriggerMsgID
		payload["channelName"] = req.ChannelName
		payload["sourceLabel"] = req.SourceLabel
	}
	payload["delivery_state"] = state
	now := e.nowISO()
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", nil, err
	}
	eventID, evErr := e.recordEventAt(ctx, botID, deadlineJobID, "", "bot.message", req.TurnSource, json.RawMessage(raw), origin, now)
	if evErr != nil {
		return "", nil, fmt.Errorf("record held bot.message event: %w", evErr)
	}
	if state == deliveryHeldRetry {
		e.noteOpenEvent(botID, now)
	}
	return "", &DeliveryResult{
		Event:      &PAEvent{ID: eventID, BotID: botID, Kind: "bot.message", TurnSource: req.TurnSource, Payload: raw, CreatedAt: now, deliveryState: state},
		DeliveryID: deliveryID,
		State:      "pending",
		SessionID:  bot.SessionID,
	}, nil
}

func (e *Engine) dispatchBotMessage(ctx context.Context, botID, sessID string, req BotMessageRequest, origin TurnOrigin, displayOrigin map[string]any, steerWithFallback bool) (DeliveryResult, error) {
	triggerKind := normalizePATriggerKind(req.TriggerKind, req.TurnSource)
	triggerMsgID := strings.TrimSpace(req.TriggerMsgID)
	sendReq := SendMessageRequest{
		SessionID:               sessID,
		Text:                    req.Text,
		Busy:                    req.Busy,
		Items:                   req.Items,
		ContextItems:            req.ContextItems,
		ComposerDocument:        req.ComposerDocument,
		Origin:                  &origin,
		DeliveryID:              strings.TrimSpace(req.DeliveryID),
		DisplayOrigin:           displayOrigin,
		TriggerKind:             triggerKind,
		TriggerMsgID:            triggerMsgID,
		OwnerIM:                 req.OwnerIM,
		AllowOwnerDMWorkerSteer: req.AllowOwnerDMWorkerSteer,
	}
	if req.VerifyActiveChannelOrigin && origin.Scope == SearchScopeChannel {
		origCopy := origin
		sendReq.RequiredBotID = botID
		sendReq.RequiredChannelOrigin = &origCopy
	}
	dispatch := session.PADispatch{
		SessionID:       sessID,
		OwnerIM:         req.OwnerIM,
		QuietCompletion: req.QuietCompletion,
		Origin:          origin,
		DisplayOrigin:   displayOrigin,
		DisplayText:     wakeDisplay(ctx, botID),
		TriggerKind:     triggerKind,
		TriggerMsgID:    triggerMsgID,
		CanSteer: func(ctx context.Context, turnID string) bool {
			active, running, err := e.ActiveRunningTurnOrigin(ctx, botID)
			if err != nil || !running || active.TurnID != turnID {
				return false
			}
			active.TurnID = ""
			return active == origin && (req.MaySteer == nil || req.MaySteer(ctx, turnID))
		},
	}
	if origin.Scope == SearchScopeDM && req.TurnSource == "dm" {
		dispatch.Memory = func() string {
			mem, _ := ReadMemory(e.dataDir, botID, "MEMORY.md", 1, 0, DefaultMemoryChars)
			return mem.Text
		}
	}
	ctx = session.WithPADispatch(ctx, dispatch)
	deliv, err := e.sessions.SendMessage(ctx, sendReq)
	if steerWithFallback && (errors.Is(err, session.ErrCapabilityUnsupported) || errors.Is(err, session.ErrSessionBusy) || errors.Is(err, errSteerOrigin)) {
		// Fall back cleanly to queue if steering is unsupported by the proxy or the active turn has a different origin.
		sendReq.Busy = "queue"
		deliv, err = e.sessions.SendMessage(ctx, sendReq)
	}
	if err != nil {
		return DeliveryResult{}, err
	}
	// A steer inherits its turn's binding. A late ACK must not overwrite the next reservation.
	if deliv.State == "started" && !deliv.OriginBound {
		activeOrigin := origin
		activeOrigin.TurnID = deliv.TurnID
		if err := e.SetActiveTurnOrigin(ctx, botID, activeOrigin); err != nil {
			return deliv, &PostDeliveryError{Delivery: deliv, Err: fmt.Errorf("bind active turn origin: %w", err)}
		}
	}
	return deliv, nil
}

// OpenWork opens a new Work Item (owner-initiated) and wakes/delivers the
// work.created notification to the bot's session (unless paused), matching 0.7 openWork().
func (e *Engine) OpenWork(ctx context.Context, botID, title, goal string) (Job, error) {
	return e.openWorkInternal(ctx, botID, title, goal, nil, true)
}

// OpenWorkWithOrigin opens a new Work Item (pa.work tool called by the bot) and
// atomically records its trusted conversation origin combining active turn origin
// and caller credential origin (P0-9).
func (e *Engine) OpenWorkWithOrigin(ctx context.Context, botID, title, goal string, callerOrigin *TurnOrigin) (Job, error) {
	return e.openWorkInternal(ctx, botID, title, goal, callerOrigin, false)
}

func (e *Engine) openWorkInternal(ctx context.Context, botID, title, goal string, callerOrigin *TurnOrigin, wakeBot bool) (Job, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return Job{}, err
	}
	baseOrigin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return Job{}, err
	}
	origin, err := mergeEffectiveOrigin(baseOrigin, callerOrigin)
	if err != nil {
		return Job{}, err
	}
	title = strings.TrimSpace(title)
	if title == "" || utf8.RuneCountInString(title) > 256 {
		return Job{}, fmt.Errorf("%w: title must be 1..256 chars", ErrInvalidArgument)
	}
	trimmedGoal := strings.TrimSpace(goal)
	jobID := uuid.NewString()
	now := e.nowISO()

	turnSource := "dm"
	if origin.Scope == SearchScopeChannel {
		if origin.RootID != "" {
			turnSource = "thread"
		} else {
			turnSource = "channel"
		}
	}
	wakeText := "Owner opened work item " + jobID + ": " + title + "\nGoal: " + trimmedGoal
	evPayload := map[string]any{
		"job_id": jobID,
		"title":  title,
		"goal":   trimmedGoal,
	}
	if wakeBot && bot.Paused {
		evPayload["im_wake"] = origin.Scope == SearchScopeChannel
		evPayload["delivery_state"] = "held_paused"
		evPayload["pending_text"] = wakeText
	}

	// R13-P1-4: Execute job INSERT, origin INSERT, and work.opened pa_events INSERT atomically in ONE tx!
	releaseWrite := writeguard.Lock(&e.writeMu)
	defer releaseWrite()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		return Job{}, txErr
	}
	defer tx.Rollback()
	jInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO pa_jobs (id, bot_id, title, goal, status, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'open', ?, ?)
	`, jobID, botID, title, trimmedGoal, now, now)
	if err == nil {
		if n, raErr := jInsRes.RowsAffected(); raErr != nil || n != 1 {
			err = fmt.Errorf("failed to insert pa_jobs row (affected=%d)", n)
		}
	}
	if err == nil {
		err = saveOriginTx(ctx, tx, paJobOriginPrefix+jobID, origin)
	}
	if err == nil {
		_, err = e.recordEventWithOriginTx(ctx, tx, botID, jobID, "", "work.opened", turnSource, evPayload, origin, now)
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	releaseWrite()
	if err != nil {
		return Job{}, err
	}

	if wakeBot && !bot.Paused {
		_, _ = e.deliverBotEvent(ctx, bot, origin, wakeText, "work.opened", origin.Scope == SearchScopeChannel, "")
	}

	e.publishChanged(botID)
	e.taskChanged(ctx, botID, paJobOriginPrefix+jobID)
	return e.getJob(ctx, botID, jobID)
}

// Keep ownership local to a single call when a write has several explicit
// release points. Promoted Engine methods still use the shared mutex.
type engineWriter struct {
	*Engine
	writeMu *writeguard.Scope
}

func (e *Engine) writerScope() *engineWriter {
	return &engineWriter{Engine: e, writeMu: writeguard.NewScope(&e.writeMu)}
}

// FinishWork closes an open Work Item (pa.finish) under the bot's active turn origin.
func (e *Engine) FinishWork(ctx context.Context, botID, jobID, summary, outcome string) (Job, error) {
	return e.FinishWorkWithOrigin(ctx, botID, jobID, summary, outcome, nil)
}

// FinishWorkWithOrigin serializes resolution, guards and closure. Only the
// winning transition publishes work.finished and retires pending work.
func (e *Engine) FinishWorkWithOrigin(ctx context.Context, botID, jobID, summary, outcome string, callerOrigin *TurnOrigin) (Job, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return Job{}, err
	}
	baseOrigin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return Job{}, err
	}
	origin, err := mergeEffectiveOrigin(baseOrigin, callerOrigin)
	if err != nil {
		return Job{}, err
	}
	return e.writerScope().finishWork(ctx, botID, jobID, summary, outcome, origin)
}

func (e *engineWriter) finishWork(ctx context.Context, botID, jobID, summary, outcome string, origin TurnOrigin) (Job, error) {
	defer e.writeMu.Unlock()
	// A panic before commit must also return the single writer connection to the pool.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	summary = strings.TrimSpace(summary)
	if summary == "" {
		return Job{}, fmt.Errorf("%w: summary is required", ErrInvalidArgument)
	}
	if outcome == "" {
		outcome = "succeeded"
	}
	if outcome != "succeeded" && outcome != "failed" {
		return Job{}, fmt.Errorf("%w: outcome must be succeeded or failed", ErrInvalidArgument)
	}

	job, cancelled, changed, err := e.finishJob(ctx, botID, strings.TrimSpace(jobID), summary, outcome, origin)
	if err != nil || !changed {
		return job, err
	}
	e.cancelJobDeadlines(ctx, botID, job.ID)
	for _, id := range cancelled {
		e.NotifyAskCancelled(ctx, botID, id)
	}
	e.publishChanged(botID)
	e.taskChanged(ctx, botID, paJobOriginPrefix+job.ID)
	return job, nil
}

func (e *Engine) finishJob(ctx context.Context, botID, jobID, summary, outcome string, origin TurnOrigin) (Job, []string, bool, error) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return Job{}, nil, false, err
	}
	defer tx.Rollback()
	job, err := resolveWorkTx(ctx, tx, botID, jobID, origin)
	if err != nil {
		return Job{}, nil, false, err
	}
	if job.Status == "done" && job.Outcome == outcome && job.Summary == summary {
		return job, nil, false, nil
	}
	if !jobAcceptsWork(job.Status) {
		return Job{}, nil, false, fmt.Errorf("%w: work item %q is already %s", ErrConflict, job.ID, job.Status)
	}
	now := e.nowISO()
	if err := checkFinishTx(ctx, tx, botID, job.ID, now); err != nil {
		return Job{}, nil, false, err
	}
	job, err = scanJob(tx.QueryRowContext(ctx, `
		UPDATE pa_jobs SET status = 'done', outcome = ?, summary = ?, updated_at = ?
		WHERE id = ? AND bot_id = ? AND status = ?
		RETURNING id, bot_id, title, goal, status, outcome, summary, created_at, updated_at
	`, outcome, summary, now, job.ID, botID, job.Status))
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, nil, false, fmt.Errorf("%w: work item changed during finish", ErrConflict)
	}
	if err != nil {
		return Job{}, nil, false, err
	}
	if _, err = e.recordEventWithOriginTx(ctx, tx, botID, job.ID, "", "work.finished", string(origin.Scope), map[string]any{
		"job_id": job.ID, "outcome": outcome, "summary": summary,
	}, origin, now); err != nil {
		return Job{}, nil, false, err
	}
	cancelled, err := closeJobPendingTx(ctx, tx, botID, job.ID, now)
	if err != nil {
		return Job{}, nil, false, err
	}
	if err = tx.Commit(); err != nil {
		return Job{}, nil, false, err
	}
	return job, cancelled, true, nil
}

func checkFinishTx(ctx context.Context, tx *sql.Tx, botID, targetID, now string) error {
	var activeWorkers, setAside int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1), COUNT(`+setAsideReasonSQL+`) FROM pa_assignments a
		WHERE a.bot_id = ? AND a.job_id = ? AND a.status IN ('active', 'running')
	`, botID, targetID).Scan(&activeWorkers, &setAside); err != nil {
		return err
	}
	if activeWorkers > 0 {
		if setAside == activeWorkers {
			return fmt.Errorf("%w: a message to a Worker was set aside and waits for a decision; take it out of the Worker's queue with queue.remove first", ErrConflict)
		}
		return fmt.Errorf("%w: a Worker is still active", ErrConflict)
	}
	var awaitingTitle string
	awaitingErr := tx.QueryRowContext(ctx, `
		SELECT a.title FROM pa_assignments a
		WHERE a.bot_id = ? AND a.job_id = ? AND a.id = (
			SELECT latest.id FROM pa_assignments latest
			WHERE latest.session_id = a.session_id AND latest.bot_id = a.bot_id AND latest.job_id = a.job_id
			ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1
		) AND (
			SELECT COALESCE(json_extract(ev.payload_json, '$.awaitingReply'), json_extract(ev.payload_json, '$.awaiting_reply'))
			FROM pa_events ev WHERE ev.assignment_id = a.id AND ev.kind = 'worker.completed'
			ORDER BY ev.created_at DESC, ev.rowid DESC LIMIT 1
		) = 1 AND NOT EXISTS (
			SELECT 1 FROM pa_events timer WHERE timer.bot_id = a.bot_id AND timer.kind = 'deadline.scheduled'
			AND timer.assignment_id = a.id
			AND julianday(json_extract(timer.payload_json, '$.due_at')) > julianday(?)
			AND NOT EXISTS (SELECT 1 FROM pa_events stopped WHERE stopped.bot_id = timer.bot_id AND stopped.kind = 'deadline.cancelled'
				AND json_extract(stopped.payload_json, '$.timer_id') = json_extract(timer.payload_json, '$.timer_id'))
		) ORDER BY a.created_at, a.rowid LIMIT 1
	`, botID, targetID, now).Scan(&awaitingTitle)
	if awaitingErr != nil && !errors.Is(awaitingErr, sql.ErrNoRows) {
		return awaitingErr
	}
	if awaitingErr == nil {
		return fmt.Errorf("%w: Worker %q ended by asking something and waits for a reply", ErrConflict, awaitingTitle)
	}
	pendingRows, pendingErr := tx.QueryContext(ctx, `
		SELECT ev.kind, d.state FROM pa_events ev
		LEFT JOIN tool_deliveries d ON d.id = json_extract(ev.payload_json, '$.delivery_id')
		WHERE ev.bot_id = ? AND (
			(ev.kind IN ('message', 'owner.message', 'user.message') AND (ev.job_id IS NULL OR ev.job_id = ?)) OR
			(ev.job_id = ? AND ev.kind LIKE 'worker.%' AND ((json_extract(ev.payload_json, '$.wake') = 1
				AND COALESCE(json_extract(ev.payload_json, '$.delivery_state'),'') NOT IN ('delivered','undeliverable','obsolete'))
				OR (ev.kind NOT IN ('worker.approval', 'worker.question')
					AND json_extract(ev.payload_json, '$.delivery_state') IN ('held_paused', 'held_retry', 'sending')
					AND NOT EXISTS (SELECT 1 FROM tool_deliveries sent WHERE sent.id = json_extract(ev.payload_json, '$.wake_delivery_id')
						AND sent.state <> 'pre_dispatch_failed'))))
		) ORDER BY ev.created_at, ev.rowid
	`, botID, targetID, targetID)
	if pendingErr != nil {
		return pendingErr
	}
	defer pendingRows.Close()
	for pendingRows.Next() {
		var kind string
		var state sql.NullString
		if err := pendingRows.Scan(&kind, &state); err != nil {
			return err
		}
		if !state.Valid || (state.String != "started" && state.String != "steered" && state.String != "completed") {
			if strings.HasPrefix(kind, "worker.") {
				return fmt.Errorf("%w: a Worker report has not reached the bot; review it before closing", ErrConflict)
			}
			return fmt.Errorf("%w: unconsumed owner message; read it before closing", ErrConflict)
		}
	}
	return pendingRows.Err()
}

func (e *Engine) cancelJobDeadlines(ctx context.Context, botID, jobID string) {
	// The job is already closed. A disconnected caller must not strand timers.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT json_extract(timer.payload_json, '$.timer_id') FROM pa_events timer
		WHERE timer.bot_id = ? AND timer.kind = 'deadline.scheduled' AND timer.job_id = ?
		AND NOT EXISTS (SELECT 1 FROM pa_events stopped WHERE stopped.bot_id = timer.bot_id AND stopped.kind = 'deadline.cancelled'
			AND json_extract(stopped.payload_json, '$.timer_id') = json_extract(timer.payload_json, '$.timer_id'))
	`, botID, jobID)
	if err != nil {
		return
	}
	var timers []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil && id != "" {
			timers = append(timers, id)
		}
	}
	_ = rows.Close()
	for _, id := range timers {
		_ = e.CancelDeadline(ctx, botID, id)
	}
}

func (e *Engine) CancelJob(ctx context.Context, jobID string) (Job, []string, error) {
	return e.cancelJob(ctx, jobID, false)
}

// CancelStaleJob never stops active Workers and only closes an old live item.
func (e *Engine) CancelStaleJob(ctx context.Context, jobID string) (Job, []string, error) {
	return e.cancelJob(ctx, jobID, true)
}

func (e *Engine) cancelJob(ctx context.Context, jobID string, staleOnly bool) (Job, []string, error) {
	job, cancelled, changed, err := e.cancelOpenJob(ctx, jobID, staleOnly)
	if err != nil {
		return Job{}, nil, err
	}
	e.cancelJobDeadlines(ctx, job.BotID, job.ID)
	// Session-wide cleanup belongs only to the winning closure. A retry must
	// not tear down a browser or computer lease acquired by later work.
	if !changed {
		return job, []string{}, nil
	}
	for _, id := range cancelled {
		e.NotifyAskCancelled(ctx, job.BotID, id)
	}
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT DISTINCT a.session_id FROM pa_assignments a
		JOIN pa_events delegated ON delegated.assignment_id = a.id AND delegated.kind = 'worker.delegated'
		JOIN tool_deliveries d ON d.id = json_extract(delegated.payload_json, '$.delivery_id')
		JOIN turns t ON t.session_id = a.session_id AND t.status = 'running' AND d.turn_id = t.id
		WHERE a.bot_id = ? AND a.job_id = ? AND a.status IN ('active', 'running')
	`, job.BotID, job.ID)
	if err != nil {
		return Job{}, nil, err
	}
	var sessionIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return Job{}, nil, err
		}
		sessionIDs = append(sessionIDs, id)
	}
	if err := rows.Close(); err != nil {
		return Job{}, nil, err
	}
	stopErrors := make([]string, 0)
	e.writeMu.Lock()
	cancelEndedFn := e.onAssignmentEnded
	e.writeMu.Unlock()
	if cancelEndedFn != nil {
		if assignRows, aErr := e.db.Reader().QueryContext(ctx, `SELECT a.id, a.session_id FROM pa_assignments a
   WHERE a.bot_id=? AND a.job_id=? AND a.status IN ('active','running')
   AND EXISTS(SELECT 1 FROM pa_events delegated
    JOIN tool_deliveries d ON d.id=json_extract(delegated.payload_json,'$.delivery_id')
    JOIN turns t ON t.session_id=a.session_id AND t.id=d.turn_id AND t.status='running'
    WHERE delegated.assignment_id=a.id AND delegated.kind='worker.delegated')`, job.BotID, job.ID); aErr == nil {
			type assignRef struct{ id, sessionID string }
			var refs []assignRef
			for assignRows.Next() {
				var r assignRef
				if assignRows.Scan(&r.id, &r.sessionID) == nil {
					refs = append(refs, r)
				}
			}
			_ = assignRows.Close()
			for _, ref := range refs {
				cancelEndedFn(ctx, ref.id, ref.sessionID, "job_cancelled")
			}
		}
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, sessionID := range sessionIDs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := e.sessions.StopSession(ctx, sessionID); err != nil {
				mu.Lock()
				stopErrors = append(stopErrors, sessionID+": "+err.Error())
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	updated, err := e.getJob(ctx, job.BotID, job.ID)
	e.publishChanged(job.BotID)
	e.taskChanged(ctx, job.BotID, paJobOriginPrefix+job.ID)
	return updated, stopErrors, err
}

type agentCatalogMeta struct {
	Model        string              `json:"model"`
	Models       []string            `json:"models"`
	Efforts      []string            `json:"efforts"`
	ModelEfforts map[string][]string `json:"model_efforts"`
	Capabilities []string            `json:"capabilities"`
}

func parseAgentCatalogMeta(ag storage.Agent) agentCatalogMeta {
	var meta agentCatalogMeta
	if strings.TrimSpace(ag.ConfigJSON) != "" {
		_ = json.Unmarshal([]byte(ag.ConfigJSON), &meta)
	}
	return meta
}

func normalizeEffort(raw string) (string, bool) {
	effort := strings.TrimSpace(raw)
	return effort, effort != "" && len(effort) <= 128 && utf8.ValidString(effort) && strings.IndexFunc(raw, unicode.IsControl) < 0
}

func pickCatalogEffort(advertised []string, desired string) (string, bool) {
	if len(advertised) == 0 {
		return desired, true
	}
	// Rank automatic defaults only. Unranked tiers retain provider order.
	rank := map[string]int{"none": 0, "low": 1, "medium": 2, "high": 3, "xhigh": 4, "ultra": 5, "max": 6}
	desiredRank := rank[desired]
	bestBelow := ""
	bestBelowRank := -1
	bestAny := ""
	bestAnyRank := len(rank) + 1
	for _, raw := range advertised {
		ef, valid := normalizeEffort(raw)
		if !valid {
			continue
		}
		r, known := rank[ef]
		if !known {
			r = len(rank)
		}
		if r <= desiredRank && r > bestBelowRank {
			bestBelow = ef
			bestBelowRank = r
		}
		if r < bestAnyRank {
			bestAny = ef
			bestAnyRank = r
		}
	}
	if bestBelow != "" {
		return bestBelow, true
	}
	if bestAny != "" {
		return bestAny, true
	}
	return "", false
}

func validateAgentCombination(ag storage.Agent, lockedModel, lockedEffort, defaultEffort string, requiredCaps []string) (string, string, error) {
	meta := parseAgentCatalogMeta(ag)

	// Validate required capabilities when requested (P1-10).
	// Host-provided MCP tool hints ("cua", "browser") are routing hints verified
	// against live proxy MCP support rather than native agent catalog capabilities.
	_, agentRequiredCaps := SplitHostToolCapabilities(requiredCaps)
	if len(agentRequiredCaps) > 0 {
		capSet := map[string]bool{}
		for _, c := range meta.Capabilities {
			capSet[c] = true
		}
		for _, reqCap := range agentRequiredCaps {
			if !capSet[reqCap] {
				return "", "", fmt.Errorf("%w: agent %q lacks required capability %q", ErrAgentNotReady, ag.ID, reqCap)
			}
		}
	}

	// Validate selected/default model against advertised models list (P1-7, P1-10).
	model := lockedModel
	if model == "" {
		if meta.Model != "" {
			model = meta.Model
		} else if len(meta.Models) > 0 {
			model = meta.Models[0]
		} else {
			model = ag.Executor + "-default"
		}
	}
	if len(meta.Models) > 0 {
		found := false
		for _, m := range meta.Models {
			if m == model {
				found = true
				break
			}
		}
		if !found {
			if lockedModel != "" {
				return "", "", fmt.Errorf("%w: model %q is not advertised by agent %q", ErrInvalidArgument, model, ag.ID)
			}
			// Default model was not in advertised models list; fall back strictly to first advertised model.
			model = meta.Models[0]
		}
	}

	// Determine allowed efforts for this model/agent (P1-7).
	advertisedEfforts := meta.Efforts
	if len(meta.ModelEfforts) > 0 {
		if perModel, ok := meta.ModelEfforts[model]; ok && len(perModel) > 0 {
			advertisedEfforts = perModel
		}
	}

	effort := lockedEffort
	if effort != "" {
		// Codex catalogs can lag the CLI. Preserve the owner's exact lock.
		if proxy.CanonicalProviderID(ag.Executor) != "codex" && len(advertisedEfforts) > 0 {
			found := false
			for _, ef := range advertisedEfforts {
				if ef == effort {
					found = true
					break
				}
			}
			if !found {
				return "", "", fmt.Errorf("%w: effort %q is not advertised by agent %q", ErrInvalidArgument, effort, ag.ID)
			}
		}
	} else {
		// Validate/clamp default effort against advertised catalog efforts so low-only
		// catalogs NEVER select unsupported "high" for complex work (P1-7).
		picked, ok := pickCatalogEffort(advertisedEfforts, defaultEffort)
		if !ok {
			return "", "", fmt.Errorf("%w: agent %q advertises no valid thinking efforts", ErrAgentNotReady, ag.ID)
		}
		effort = picked
	}
	return model, effort, nil
}

// SelectRoutes ranks worker candidates for pa.routes while strictly validating
// resolved catalog combinations and enforcing owner-locked agent_id/model/effort (P1-7, P1-10).
func (e *Engine) SelectRoutes(ctx context.Context, botID string, req RouteRequest) ([]RouteCandidate, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return nil, err
	}
	return e.PreviewRoutes(ctx, req)
}

// PreviewRoutes ranks global worker candidates across all configured agents without requiring a bot ID.
func (e *Engine) PreviewRoutes(ctx context.Context, req RouteRequest) ([]RouteCandidate, error) {
	if err := validateRouteTiming(req, e.clock()); err != nil {
		return nil, err
	}
	switch req.Difficulty {
	case "simple", "standard", "complex":
	default:
		return nil, fmt.Errorf("%w: difficulty must be simple, standard, or complex", ErrInvalidArgument)
	}

	tags, err := storage.NormalizeRoutingTags(req.Tags)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidArgument, err)
	}
	req.Tags = tags
	defaultEffort := map[string]string{
		"simple":   "low",
		"standard": "medium",
		"complex":  "high",
	}[req.Difficulty]

	lockedEffort, valid := normalizeEffort(req.Effort)
	if req.Effort != "" && !valid {
		return nil, fmt.Errorf("%w: effort must be non-blank, at most 128 bytes and contain no control characters", ErrInvalidArgument)
	}

	agents, err := e.db.Agents().List(ctx)
	if err != nil {
		return nil, err
	}

	lockedAgentID := strings.TrimSpace(req.AgentID)
	lockedModel := strings.TrimSpace(req.Model)
	if (req.AgentID != "" && lockedAgentID == "") || (req.Model != "" && lockedModel == "") {
		return nil, fmt.Errorf("%w: agent_id and model locks must not be blank", ErrInvalidArgument)
	}

	// Exact owner agent lock: NEVER silently substitute another agent when agent_id is locked.
	if lockedAgentID != "" {
		var matched *storage.Agent
		for i := range agents {
			if agents[i].ID == lockedAgentID {
				matched = &agents[i]
				break
			}
		}
		if matched == nil {
			return nil, fmt.Errorf("%w: locked agent %q not found", ErrNotFound, lockedAgentID)
		}
		if !matched.Enabled {
			return nil, fmt.Errorf("%w: locked agent %q is disabled", ErrAgentNotReady, lockedAgentID)
		}
		model, effort, err := validateAgentCombination(*matched, lockedModel, lockedEffort, defaultEffort, req.RequiredCapabilities)
		if err != nil {
			return nil, err
		}
		reasons := []string{"Pinned to this agent as requested"}
		if lockedModel != "" {
			reasons = append(reasons, fmt.Sprintf("Pinned to model %s as requested", model))
		}
		return e.enrichRouteCandidates(ctx, req, agents, []RouteCandidate{{
			AgentID:   matched.ID,
			AgentName: matched.Name,
			Model:     model,
			Effort:    effort,
			Reasons:   reasons,
		}})
	}

	candidates := []RouteCandidate{}
	for _, ag := range agents {
		if !ag.Enabled {
			continue
		}
		model, effort, err := validateAgentCombination(ag, lockedModel, lockedEffort, defaultEffort, req.RequiredCapabilities)
		if err != nil {
			continue
		}
		reasons := []string{}
		if lockedModel != "" {
			reasons = append(reasons, fmt.Sprintf("Pinned to model %s as requested", model))
		}
		candidates = append(candidates, RouteCandidate{
			AgentID:   ag.ID,
			AgentName: ag.Name,
			Model:     model,
			Effort:    effort,
			Reasons:   reasons,
		})
	}
	if len(candidates) == 0 {
		return nil, fmt.Errorf("%w: no enabled agents match requested route constraints", ErrAgentNotReady)
	}
	return e.enrichRouteCandidates(ctx, req, agents, candidates)
}

// Delegate selects a route (strictly honoring catalog combinations and owner locks),
// inherits the bot's workspace (failing closed on workspace lookup errors), creates a
// supervised worker session, verifies the created worker honors exact locks, persists
// pa_assignments + trusted origin atomically, and sends the spec (P0-9, P1-7, P1-10).
func (e *Engine) Delegate(ctx context.Context, botID string, req DelegateRequest) (DelegateResult, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return DelegateResult{}, err
	}
	baseOrigin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return DelegateResult{}, err
	}
	origin, err := mergeEffectiveOrigin(baseOrigin, req.CallerOrigin)
	if err != nil {
		return DelegateResult{}, err
	}
	title := strings.TrimSpace(req.Title)
	spec := strings.TrimSpace(req.Spec)
	reason := strings.TrimSpace(req.Reason)
	if title == "" || spec == "" || reason == "" {
		return DelegateResult{}, fmt.Errorf("%w: title, spec, and reason are required", ErrInvalidArgument)
	}
	reqRootID := strings.TrimSpace(req.RootID)
	if len(reqRootID) > 128 {
		return DelegateResult{}, fmt.Errorf("%w: root_id must be <= 128 chars", ErrInvalidArgument)
	}
	if req.JobID != "" {
		job, err := e.getJob(ctx, botID, req.JobID)
		if err != nil {
			return DelegateResult{}, err
		}
		// Enforce conversation ownership on linked job_id (P0-9).
		jobOrigin, hasJobOrigin, jErr := e.loadStoredOrigin(ctx, paJobOriginPrefix+req.JobID)
		if jErr != nil || !originVisibleToCaller(jobOrigin, hasJobOrigin, "dm", origin) {
			return DelegateResult{}, fmt.Errorf("%w: job_id %q is not accessible from current conversation origin", ErrPermissionDenied, req.JobID)
		}
		if !jobAcceptsWork(job.Status) {
			return DelegateResult{}, fmt.Errorf("%w: work item is already %s", ErrConflict, job.Status)
		}
	}

	candidates, err := e.SelectRoutes(ctx, botID, req.RouteRequest)
	if err != nil {
		return DelegateResult{}, err
	}
	chosen := candidates[0]
	if chosen.Excluded {
		return DelegateResult{}, fmt.Errorf("%w: no eligible worker: %s", ErrAgentNotReady, chosen.ExcludedReason)
	}

	if req.AgentID != "" && chosen.AgentID != strings.TrimSpace(req.AgentID) {
		return DelegateResult{}, fmt.Errorf("%w: owner agent lock mismatch", ErrConflict)
	}
	if req.Model != "" && chosen.Model != strings.TrimSpace(req.Model) {
		return DelegateResult{}, fmt.Errorf("%w: owner model lock mismatch", ErrConflict)
	}
	if req.Effort != "" && chosen.Effort != strings.TrimSpace(req.Effort) {
		return DelegateResult{}, fmt.Errorf("%w: owner effort lock mismatch", ErrConflict)
	}

	// Inherit bot's workspace; if an existing legacy bot session has no workspace bound,
	// auto-resolve and bind its dedicated home workspace instead of failing or using ws-main.
	if bot.SessionID == "" {
		return DelegateResult{}, fmt.Errorf("%w: bot %q has no session/workspace to inherit", ErrConflict, bot.ID)
	}
	botSess, sErr := e.sessions.GetSession(ctx, bot.SessionID)
	if sErr != nil {
		return DelegateResult{}, fmt.Errorf("%w: failed to inherit workspace from bot session %q: %v", ErrConflict, bot.SessionID, sErr)
	}
	workspaceID, wsErr := e.ensureBotWorkspaceBound(ctx, &bot, botSess)
	if wsErr != nil || workspaceID == "" {
		return DelegateResult{}, fmt.Errorf("%w: failed to bind workspace for bot session %q: %v", ErrConflict, bot.SessionID, wsErr)
	}

	var executor string
	if ag, err := e.db.Agents().Get(ctx, chosen.AgentID); err == nil {
		executor = ag.Executor
	}

	assignOrigin := origin
	effectiveRootID := origin.RootID
	if reqRootID != "" {
		assignOrigin.RootID = reqRootID
		effectiveRootID = reqRootID
	}

	workerApprovalMode, workerSessCfg, workerTurnCfg := e.resolveFullAccess(ctx, chosen.AgentID, executor)
	externalGroup := e.isExternalGroupDelegation(ctx, origin, req)
	if externalGroup {
		workerSessCfg = StripAutoApprovalConfig(workerSessCfg)
		workerTurnCfg = StripAutoApprovalConfig(workerTurnCfg)
		if IsAutoApprovalMode(workerApprovalMode) {
			workerApprovalMode = "ask"
		}
	}

	workerSessReq := CreateSessionRequest{
		WorkspaceID:        workspaceID,
		AgentID:            chosen.AgentID,
		Executor:           executor,
		Name:               title,
		SessionType:        "subtask",
		ApprovalMode:       workerApprovalMode,
		Model:              chosen.Model,
		ThinkingEffort:     chosen.Effort,
		SessionConfig:      workerSessCfg,
		TurnConfig:         workerTurnCfg,
		QuietForOwner:      true,
		CreatedByActorKind: "internal_session",
		CreatedByActorID:   bot.SessionID,
	}
	verifyWorkerLocks := func(ws storage.Session) error {
		if derefStr(ws.AgentID) != chosen.AgentID {
			return fmt.Errorf("%w: created worker session violated locked agent_id", ErrConflict)
		}
		if derefStr(ws.Model) != chosen.Model {
			return fmt.Errorf("%w: created worker session violated locked model", ErrConflict)
		}
		if derefStr(ws.ThinkingEffort) != chosen.Effort {
			return fmt.Errorf("%w: created worker session violated locked effort", ErrConflict)
		}
		if derefStr(ws.WorkspaceID) != workspaceID {
			return fmt.Errorf("%w: created worker session failed workspace inheritance", ErrConflict)
		}
		return nil
	}

	assignmentID, deliveryID := uuid.NewString(), uuid.NewString()
	now := e.nowISO()
	var workerSess storage.Session

	// R13-P1-3: Create worker session AND pa_assignments + assign_origin atomically in ONE SQLite tx
	// so any lock mismatch, SQL error, or ignored INSERT rolls back the worker session too (zero orphan sessions)!
	if txCreator, ok := e.sessions.(txSessionCreator); ok {
		releaseWrite := writeguard.Lock(&e.writeMu)
		defer releaseWrite()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			return DelegateResult{}, txErr
		}
		defer tx.Rollback()
		if err = requireLiveJobTx(ctx, tx, botID, req.JobID); err == nil {
			workerSess, err = txCreator.CreateSessionTx(ctx, tx, workerSessReq)
		}
		if err == nil {
			err = verifyWorkerLocks(workerSess)
		}
		if err == nil {
			var aInsRes sql.Result
			aInsRes, err = tx.ExecContext(ctx, `
				INSERT INTO pa_assignments (
					id, bot_id, job_id, session_id, root_id, title, spec, status, delivery_id, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
			`, assignmentID, botID, nullString(req.JobID), workerSess.ID, nullString(effectiveRootID), title, spec, deliveryID, now, now)
			if err == nil {
				if n, raErr := aInsRes.RowsAffected(); raErr != nil || n != 1 {
					err = fmt.Errorf("failed to insert pa_assignments row (affected=%d)", n)
				}
			}
		}
		if err == nil {
			err = saveDelegationOriginTx(ctx, tx, assignmentID, assignOrigin, externalGroup)
		}
		// R15-P1-7: Re-read and verify persisted worker session locks AFTER ALL dependent inserts
		// (pa_assignments + assign_origin) immediately prior to tx.Commit() so any AFTER INSERT
		// trigger on dependent tables mutating locked agent/model/effort/workspace rolls back cleanly!
		if err == nil {
			var postSess storage.Session
			postSess, err = readSessionTx(ctx, tx, workerSess.ID)
			if err == nil {
				if lErr := verifyWorkerLocks(postSess); lErr != nil {
					err = lErr
				} else {
					workerSess = postSess
				}
			}
		}
		if err == nil {
			err = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
		releaseWrite()
		if err != nil {
			return DelegateResult{}, err
		}
	} else {
		workerSess, err = e.sessions.CreateSession(ctx, workerSessReq)
		if err != nil {
			return DelegateResult{}, err
		}
		if err := verifyWorkerLocks(workerSess); err != nil {
			return DelegateResult{}, err
		}
		releaseWrite := writeguard.Lock(&e.writeMu)
		defer releaseWrite()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			return DelegateResult{}, txErr
		}
		defer tx.Rollback()
		if err := requireLiveJobTx(ctx, tx, botID, req.JobID); err != nil {
			_ = tx.Rollback()
			return DelegateResult{}, err
		}
		aInsRes, err := tx.ExecContext(ctx, `
			INSERT INTO pa_assignments (
				id, bot_id, job_id, session_id, root_id, title, spec, status, delivery_id, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
		`, assignmentID, botID, nullString(req.JobID), workerSess.ID, nullString(effectiveRootID), title, spec, deliveryID, now, now)
		if err == nil {
			if n, raErr := aInsRes.RowsAffected(); raErr != nil || n != 1 {
				err = fmt.Errorf("failed to insert pa_assignments row (affected=%d)", n)
			}
		}
		if err == nil {
			err = saveDelegationOriginTx(ctx, tx, assignmentID, assignOrigin, externalGroup)
		}
		if err == nil {
			if postSess, rErr := readSessionTx(ctx, tx, workerSess.ID); rErr == nil {
				if lErr := verifyWorkerLocks(postSess); lErr != nil {
					err = lErr
				} else {
					workerSess = postSess
				}
			}
		}
		if err == nil {
			err = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
		releaseWrite()
		if err != nil {
			return DelegateResult{}, err
		}
	}

	prompt := fmt.Sprintf("[Supervised Gian Worker] %s\n\n%s", title, spec)
	workerCtx := session.WithPADispatch(ctx, session.PADispatch{
		SessionID:       workerSess.ID,
		QuietCompletion: true,
	})
	deliv, err := e.sendToWorker(workerCtx, assignmentID, SendMessageRequest{
		SessionID:  workerSess.ID,
		Text:       prompt,
		Busy:       "queue",
		DeliveryID: deliveryID,
	})
	if err != nil {
		return DelegateResult{}, err
	}

	turnSource := "dm"
	if strings.TrimSpace(req.RootID) != "" {
		turnSource = "thread"
	} else if assignOrigin.Scope == SearchScopeChannel {
		turnSource = "channel"
	}
	_, _ = e.recordEventWithOrigin(ctx, botID, req.JobID, assignmentID, "worker.delegated", turnSource, map[string]any{
		"assignment_id": assignmentID,
		"session_id":    workerSess.ID,
		"delivery_id":   deliv.DeliveryID,
		"agent_id":      chosen.AgentID,
		"model":         chosen.Model,
		"effort":        chosen.Effort,
		"reason":        reason,
		"step":          req.Step,
	}, assignOrigin)
	e.publishChanged(botID)
	e.taskChanged(ctx, botID, paAssignOriginPrefix+assignmentID)

	return DelegateResult{
		AssignmentID: assignmentID,
		SessionID:    workerSess.ID,
		DeliveryID:   deliv.DeliveryID,
		AgentID:      chosen.AgentID,
		Model:        chosen.Model,
		Effort:       chosen.Effort,
	}, nil
}

// RecordProgress records an intermediate worker progress note (pa.progress) inside a
// single transaction verifying assignment.status == 'running' so it can NEVER race
// terminal completion (P1-8, P1-12).
func (e *Engine) RecordProgress(ctx context.Context, workerSessionID, note string) (ProgressResult, error) {
	note = strings.TrimSpace(note)
	if note == "" {
		return ProgressResult{}, fmt.Errorf("%w: note is required", ErrInvalidArgument)
	}
	if strings.TrimSpace(workerSessionID) == "" {
		return ProgressResult{}, ErrNotFound
	}

	evID := uuid.NewString()
	now := e.nowISO()
	var assignID, botID string

	releaseWrite := writeguard.Lock(&e.writeMu)
	defer releaseWrite()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		return ProgressResult{}, txErr
	}
	defer tx.Rollback()
	var jobIDNull, rootIDNull sql.NullString
	var status string
	qErr := tx.QueryRowContext(ctx, `
		SELECT id, bot_id, job_id, root_id, status
		FROM pa_assignments WHERE session_id = ?
		ORDER BY created_at DESC LIMIT 1
	`, workerSessionID).Scan(&assignID, &botID, &jobIDNull, &rootIDNull, &status)
	if errors.Is(qErr, sql.ErrNoRows) {
		_ = tx.Rollback()
		return ProgressResult{}, ErrNotFound
	}
	if qErr != nil {
		_ = tx.Rollback()
		return ProgressResult{}, qErr
	}
	if status != "running" {
		_ = tx.Rollback()
		return ProgressResult{}, fmt.Errorf("%w: assignment %q is already %s; post-completion progress rejected", ErrConflict, assignID, status)
	}

	var assignOrigin TurnOrigin
	hasOrigin := false
	var rawOrigin string
	if oErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, paAssignOriginPrefix+assignID).Scan(&rawOrigin); oErr == nil {
		if json.Unmarshal([]byte(rawOrigin), &assignOrigin) == nil {
			hasOrigin = true
		}
	}
	if !hasOrigin {
		assignOrigin = TurnOrigin{Scope: SearchScopeDM, RootID: rootIDNull.String}
	}
	turnSource := "dm"
	if rootIDNull.String != "" {
		turnSource = "thread"
	} else if assignOrigin.Scope == SearchScopeChannel {
		turnSource = "channel"
	}
	payloadBytes, _ := json.Marshal(map[string]any{
		"assignment_id": assignID,
		"session_id":    workerSessionID,
		"note":          note,
	})
	evInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at)
		VALUES (?, ?, ?, ?, 'worker.progress', ?, ?, ?)
	`, evID, botID, jobIDNull, assignID, turnSource, string(payloadBytes), now)
	if err == nil {
		if n, raErr := evInsRes.RowsAffected(); raErr != nil || n != 1 {
			err = fmt.Errorf("failed to insert worker progress event (affected=%d)", n)
		}
	}
	if err == nil {
		err = saveOriginTx(ctx, tx, paEventOriginPrefix+evID, assignOrigin)
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	releaseWrite()
	if err != nil {
		return ProgressResult{}, err
	}

	e.publishChanged(botID)
	e.taskChanged(ctx, botID, paAssignOriginPrefix+assignID)
	return ProgressResult{
		AssignmentID: assignID,
		EventID:      evID,
	}, nil
}

// CompleteAssignment marks a worker assignment completed/failed/stopped/cancelled using
// strict transactional CAS (WHERE id = ? AND status = 'running', RowsAffected == 1)
// so terminal states are NEVER overwritten, stores the FULL lossless completion
// report in pa_events atomically in the same transaction (P1-8, P1-13), detects
// awaitingReply (0.7 parity), and wakes/delivers the worker outcome back to the
// supervising PA bot session (unless paused).
func (e *Engine) CompleteAssignment(ctx context.Context, assignmentID, outcome, evidence string) (Assignment, string, error) {
	if outcome == "" {
		outcome = "completed"
	}
	if outcome != "completed" && outcome != "failed" && outcome != "cancelled" && outcome != "stopped" {
		return Assignment{}, "", fmt.Errorf("%w: invalid outcome %q", ErrInvalidArgument, outcome)
	}
	end, err := e.endAssignments(ctx, []string{assignmentID}, outcome, evidence, nil)
	if err != nil {
		return Assignment{}, "", err
	}
	e.afterAssignmentsEnded(ctx, end)
	updated, err := e.GetAssignment(ctx, assignmentID)
	return updated, end.eventID, err
}

// GetAssignment fetches a single worker assignment by ID.
func (e *Engine) GetAssignment(ctx context.Context, assignmentID string) (Assignment, error) {
	row := e.db.Reader().QueryRowContext(ctx, assignmentSelectSQL+` WHERE a.id = ?`, assignmentID)
	a, err := scanAssignment(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Assignment{}, ErrNotFound
	}
	return a, err
}

// SendWorkerFollowup creates the assignment for a follow-up turn before dispatching it,
// so interactions and completion events keep routing to the owning PA bot.
func (e *Engine) SendWorkerFollowup(ctx context.Context, botSessionID string, target storage.Session, req SendMessageRequest) (DeliveryResult, error) {
	bot, err := e.GetBotBySessionID(ctx, botSessionID)
	if err != nil {
		return DeliveryResult{}, ErrPermissionDenied
	}
	direct := derefStr(target.CreatedByActorKind) == "internal_session" && derefStr(target.CreatedByActorID) == botSessionID
	previous, previousErr := e.GetAssignmentBySessionID(ctx, target.ID)
	hasPrevious := previousErr == nil && previous.BotID == bot.ID
	if !direct && !hasPrevious {
		return DeliveryResult{}, ErrPermissionDenied
	}
	if strings.TrimSpace(req.DeliveryID) == "" {
		req.DeliveryID = uuid.NewString()
	}
	req.SessionID = target.ID

	jobID := ""
	rootID := ""
	title := derefStr(target.Name)
	origin := TurnOrigin{Scope: SearchScopeDM}
	if hasPrevious {
		jobID = previous.JobID
		rootID = previous.RootID
		title = previous.Title
		if stored, ok, loadErr := e.loadStoredOrigin(ctx, paAssignOriginPrefix+previous.ID); loadErr == nil && ok {
			origin = stored
		}
	}
	if title == "" {
		title = "Worker"
	}
	if jobID != "" {
		var status string
		if err := e.db.Reader().QueryRowContext(ctx, `SELECT status FROM pa_jobs WHERE id = ? AND bot_id = ?`, jobID, bot.ID).Scan(&status); err != nil || status == "done" || status == "closed" || status == "cancelled" || status == "failed" {
			jobID = ""
		}
	}
	if jobID == "" {
		_ = e.db.Reader().QueryRowContext(ctx, `
			SELECT id FROM pa_jobs
			WHERE bot_id = ? AND status NOT IN ('done', 'closed', 'cancelled', 'failed')
			ORDER BY created_at DESC, rowid DESC LIMIT 1
		`, bot.ID).Scan(&jobID)
	}

	assignmentID := uuid.NewString()
	now := e.nowISO()
	err = func() error {
		e.writeMu.Lock()
		defer e.writeMu.Unlock()
		tx, err := e.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		_, err = tx.ExecContext(ctx, `
			INSERT INTO pa_assignments (id, bot_id, job_id, session_id, root_id, title, spec, status, delivery_id, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
		`, assignmentID, bot.ID, nullString(jobID), target.ID, nullString(rootID), title, req.Text, req.DeliveryID, now, now)
		if err != nil {
			return err
		}
		if err := saveOriginTx(ctx, tx, paAssignOriginPrefix+assignmentID, origin); err != nil {
			return err
		}
		return tx.Commit()
	}()
	if err != nil {
		return DeliveryResult{}, err
	}

	workerCtx := session.WithPADispatch(ctx, session.PADispatch{
		SessionID:       target.ID,
		QuietCompletion: true,
	})
	delivery, err := e.sendToWorker(workerCtx, assignmentID, req)
	if err != nil {
		return DeliveryResult{}, err
	}
	e.publishChanged(bot.ID)
	e.taskChanged(ctx, bot.ID, paAssignOriginPrefix+assignmentID)
	return delivery, nil
}

// sendToWorker sends the message an assignment was stored for. If the message surely did not
// arrive, the assignment is removed again; if it may have, the end of the turn ends it.
func (e *Engine) sendToWorker(ctx context.Context, assignmentID string, req SendMessageRequest) (DeliveryResult, error) {
	e.beginWorkerSend(req.SessionID)
	defer e.endWorkerSend(ctx, req.SessionID)
	delivery, err := e.sessions.SendMessage(ctx, req)
	if err != nil {
		if !e.undoUnsentAssignment(ctx, assignmentID, req.DeliveryID) {
			return DeliveryResult{}, fmt.Errorf("%w (the Worker may have got the message; if it did, its report follows)", err)
		}
		return DeliveryResult{}, err
	}
	return delivery, nil
}

// GetAssignmentBySessionID looks up the worker assignment bound to a session ID.
func (e *Engine) GetAssignmentBySessionID(ctx context.Context, sessionID string) (Assignment, error) {
	if strings.TrimSpace(sessionID) == "" {
		return Assignment{}, ErrNotFound
	}
	row := e.db.Reader().QueryRowContext(ctx, assignmentSelectSQL+` WHERE a.session_id = ? ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`, sessionID)
	a, err := scanAssignment(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Assignment{}, ErrNotFound
	}
	return a, err
}

// OwnsWorkerSessionForOrigin verifies BOTH bot ownership AND conversation-origin visibility
// of a worker assignment so channel/thread callers can NEVER inspect, message, stop, or
// answer interactions belonging to private DM workers (P0-6).
func (e *Engine) OwnsWorkerSessionForOrigin(ctx context.Context, botID, workerSessionID string, callerOrigin *TurnOrigin) (bool, error) {
	baseOrigin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return false, err
	}
	effectiveOrigin, err := mergeEffectiveOrigin(baseOrigin, callerOrigin)
	if err != nil {
		return false, err
	}
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT id FROM pa_assignments WHERE bot_id = ? AND session_id = ?
	`, botID, workerSessionID)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var assignID string
		if sErr := rows.Scan(&assignID); sErr != nil {
			return false, sErr
		}
		aOrig, hasAOrig, lErr := e.loadStoredOrigin(ctx, paAssignOriginPrefix+assignID)
		if lErr != nil {
			return false, lErr
		}
		if originVisibleToCaller(aOrig, hasAOrig, "dm", effectiveOrigin) {
			return true, nil
		}
	}
	return false, rows.Err()
}

// AskOwner records an owner-facing question (pa.ask), verifying job_id, session_id,
// conversation visibility, and pending interaction_id atomically inside ONE SQLite
// write transaction so concurrent interaction resolution can NEVER create a stale ask (P0-9, P1-8, P1-12).
func (e *Engine) AskOwner(ctx context.Context, botID string, req AskRequest) (AskResult, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return AskResult{}, err
	}
	baseOrigin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return AskResult{}, err
	}
	origin, err := mergeEffectiveOrigin(baseOrigin, req.CallerOrigin)
	if err != nil {
		return AskResult{}, err
	}
	q := strings.TrimSpace(req.Question)
	if q == "" {
		return AskResult{}, fmt.Errorf("%w: question is required", ErrInvalidArgument)
	}
	targetJob := strings.TrimSpace(req.JobID)
	targetSess := strings.TrimSpace(req.SessionID)
	targetInt := strings.TrimSpace(req.InteractionID)

	askID := uuid.NewString()
	var optsJSON sql.NullString
	if len(req.Options) > 0 {
		b, _ := json.Marshal(req.Options)
		optsJSON = sql.NullString{String: string(b), Valid: true}
	}
	now := e.nowISO()

	// P1-8: Perform job/session/interaction verification AND pa_asks INSERT atomically in ONE transaction!
	releaseWrite := writeguard.Lock(&e.writeMu)
	defer releaseWrite()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		return AskResult{}, txErr
	}
	defer tx.Rollback()
	if targetJob != "" {
		jOrig, hasJOrig, lErr := loadOriginTx(ctx, tx, paJobOriginPrefix+targetJob)
		if lErr != nil || !originVisibleToCaller(jOrig, hasJOrig, "dm", origin) {
			_ = tx.Rollback()
			return AskResult{}, fmt.Errorf("%w: job_id %q is not accessible from current conversation origin", ErrPermissionDenied, targetJob)
		}
		if err := requireLiveJobTx(ctx, tx, botID, targetJob); err != nil {
			_ = tx.Rollback()
			releaseWrite()
			if errors.Is(err, ErrNotFound) {
				return AskResult{}, fmt.Errorf("%w: job_id %q does not belong to bot", ErrPermissionDenied, targetJob)
			}
			return AskResult{}, err
		}
	}
	ownsWorkerTx := func(sessID string) (bool, error) {
		if sessID == bot.SessionID {
			return true, nil
		}
		// P0-6: Enforce assignment-origin visibility (not just bot ownership) so channel callers
		// can NEVER attach pa.ask to a private DM worker or its pending interaction!
		aRows, qErr := tx.QueryContext(ctx, `SELECT id FROM pa_assignments WHERE bot_id = ? AND session_id = ?`, botID, sessID)
		if qErr != nil {
			return false, qErr
		}
		var assignIDs []string
		for aRows.Next() {
			var aid string
			if sErr := aRows.Scan(&aid); sErr != nil {
				_ = aRows.Close()
				return false, sErr
			}
			assignIDs = append(assignIDs, aid)
		}
		_ = aRows.Close()
		for _, aid := range assignIDs {
			aOrig, hasAOrig, lErr := loadOriginTx(ctx, tx, paAssignOriginPrefix+aid)
			if lErr != nil {
				return false, lErr
			}
			if originVisibleToCaller(aOrig, hasAOrig, "dm", origin) {
				return true, nil
			}
		}
		return false, nil
	}
	if targetSess != "" {
		owns, oErr := ownsWorkerTx(targetSess)
		if oErr != nil || !owns {
			_ = tx.Rollback()
			return AskResult{}, fmt.Errorf("%w: session_id %q does not belong to bot", ErrPermissionDenied, targetSess)
		}
	}
	if targetInt != "" {
		var intSessID, intStatus string
		iErr := tx.QueryRowContext(ctx, `SELECT session_id, status FROM proxy_interactions WHERE id = ?`, targetInt).Scan(&intSessID, &intStatus)
		if errors.Is(iErr, sql.ErrNoRows) {
			_ = tx.Rollback()
			return AskResult{}, fmt.Errorf("%w: interaction_id %q not found", ErrNotFound, targetInt)
		}
		if iErr != nil {
			_ = tx.Rollback()
			return AskResult{}, iErr
		}
		if intStatus != "pending" {
			_ = tx.Rollback()
			return AskResult{}, fmt.Errorf("%w: interaction_id %q is not pending (%s)", ErrConflict, targetInt, intStatus)
		}
		if targetSess != "" && intSessID != targetSess {
			_ = tx.Rollback()
			return AskResult{}, fmt.Errorf("%w: interaction_id %q does not belong to session %q", ErrPermissionDenied, targetInt, targetSess)
		}
		owns, oErr := ownsWorkerTx(intSessID)
		if oErr != nil || !owns {
			_ = tx.Rollback()
			return AskResult{}, fmt.Errorf("%w: interaction_id %q belongs to a foreign session", ErrPermissionDenied, targetInt)
		}
	}

	turnSource := "dm"
	if origin.Scope == SearchScopeChannel {
		turnSource = "channel"
	}
	askInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO pa_asks (
			id, bot_id, job_id, session_id, interaction_id, question, options_json, status, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
	`, askID, botID, nullString(targetJob), nullString(targetSess),
		nullString(targetInt), q, optsJSON, now)
	if err == nil {
		if n, raErr := askInsRes.RowsAffected(); raErr != nil || n != 1 {
			err = fmt.Errorf("failed to insert pa_asks row (affected=%d)", n)
		}
	}
	if err == nil {
		_, err = e.recordEventWithOriginTx(ctx, tx, botID, targetJob, "", "ask.created", turnSource, map[string]any{
			"ask_id":   askID,
			"question": q,
			"options":  req.Options,
		}, origin, now)
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	releaseWrite()
	if err != nil {
		return AskResult{}, err
	}

	e.publishChanged(botID)
	e.notifyAskLifecycle(ctx, AskLifecycleEvent{Action: "created", BotID: botID, AskID: askID, Request: req})
	return AskResult{AskID: askID, Status: "pending"}, nil
}

// AnswerAsk resolves a pending owner question and delivers the owner's answer
// back to the bot's session (unless paused), matching 0.7 answerAsk().
func (e *Engine) AnswerAsk(ctx context.Context, botID, askID, answer, optionID string) (Ask, error) {
	return e.answerAsk(ctx, botID, askID, answer, optionID, nil)
}

func (e *Engine) answerAsk(ctx context.Context, botID, askID, answer, optionID string, reserve func(*sql.Tx, string) error) (Ask, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return Ask{}, err
	}
	val := strings.TrimSpace(answer)
	if val == "" {
		val = strings.TrimSpace(optionID)
	}
	if val == "" {
		return Ask{}, fmt.Errorf("%w: answer or optionId is required", ErrInvalidArgument)
	}

	// The answer and the event that brings it to the assistant are stored together.
	now := e.nowISO()
	answeredAsk, err := e.answerAskTx(ctx, bot, askID, val, optionID, now, reserve)
	if err != nil {
		return Ask{}, err
	}
	e.notifyAskLifecycle(ctx, AskLifecycleEvent{Action: "answered", BotID: botID, AskID: askID})
	if bot.Paused {
		e.sendIfResumedMeanwhile(ctx, botID)
	} else {
		e.noteOpenEvent(botID, now)
		e.deliverSoon(ctx, botID)
	}
	e.publishChanged(botID)
	return answeredAsk, nil
}

func (e *Engine) answerAskTx(ctx context.Context, bot Bot, askID, val, optionID, now string, reserve func(*sql.Tx, string) error) (Ask, error) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return Ask{}, err
	}
	defer func() { _ = tx.Rollback() }()
	res, err := tx.ExecContext(ctx, `
		UPDATE pa_asks SET status = 'answered', answer = ?, answered_at = ?
		WHERE id = ? AND bot_id = ? AND status IN ('pending','open')
		AND (interaction_id IS NULL OR EXISTS (
			SELECT 1 FROM proxy_interactions i WHERE i.id = pa_asks.interaction_id AND i.status = 'pending'
		))
	`, val, now, askID, bot.ID)
	if err != nil {
		return Ask{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		var status string
		qErr := tx.QueryRowContext(ctx, `SELECT status FROM pa_asks WHERE id = ? AND bot_id = ?`, askID, bot.ID).Scan(&status)
		if errors.Is(qErr, sql.ErrNoRows) {
			return Ask{}, ErrNotFound
		}
		if qErr != nil {
			return Ask{}, qErr
		}
		if status == "pending" {
			return Ask{}, fmt.Errorf("%w: linked interaction is no longer pending", ErrConflict)
		}
		return Ask{}, fmt.Errorf("%w: ask %q is already %s", ErrConflict, askID, status)
	}
	ask, err := scanAsk(tx.QueryRowContext(ctx, askSelectSQL+` WHERE id = ? AND bot_id = ?`, askID, bot.ID))
	if err != nil {
		return Ask{}, err
	}
	payload := map[string]any{
		"ask_id":         askID,
		"askId":          askID,
		"question":       ask.Question,
		"answer":         val,
		"option_id":      optionID,
		"delivery_state": deliveryHeldRetry,
		"pending_text":   formatAskAnsweredMessage(ask),
	}
	if bot.Paused {
		payload["delivery_state"] = deliveryHeldPaused
	}
	if ask.SessionID != "" {
		payload["session_id"] = ask.SessionID
		payload["sessionId"] = ask.SessionID
	}
	if ask.InteractionID != "" {
		payload["interaction_id"] = ask.InteractionID
		payload["interactionId"] = ask.InteractionID
	}
	if reserve != nil {
		if err := reserve(tx, ""); err != nil {
			return Ask{}, err
		}
	}
	origin, err := askOrigin(ctx, tx, bot.ID, ask.ID)
	if err != nil {
		return Ask{}, err
	}
	if _, err := e.recordEventWithOriginTx(ctx, tx, bot.ID, ask.JobID, "", "ask.answered", string(origin.Scope), payload, origin, now); err != nil {
		return Ask{}, err
	}
	return ask, tx.Commit()
}

// time.Parse also accepts single-digit hours, comma fractions and zone
// offsets such as +24:00. Check wire syntax before calendar validation.
var deadlineInstant = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)

// ScheduleDeadline schedules a one-shot reminder/deadline (pa.deadline).
// Enforces conversation visibility on linked job_id/assignment_id and fails closed
// if no DeadlineScheduler is attached (Add-P0-2, P1-12).
func (e *Engine) ScheduleDeadline(ctx context.Context, botID string, req DeadlineRequest) (DeadlineResult, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return DeadlineResult{}, err
	}
	baseOrigin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return DeadlineResult{}, err
	}
	origin, err := mergeEffectiveOrigin(baseOrigin, req.CallerOrigin)
	if err != nil {
		return DeadlineResult{}, err
	}
	dueStr := strings.TrimSpace(req.DueAt)
	note := strings.TrimSpace(req.Note)
	if dueStr == "" || note == "" {
		return DeadlineResult{}, fmt.Errorf("%w: due_at and note are required", ErrInvalidArgument)
	}
	parsed, err := time.Parse(time.RFC3339Nano, dueStr)
	if err != nil || !deadlineInstant.MatchString(dueStr) || parsed.UTC().Year() > 9999 {
		return DeadlineResult{}, fmt.Errorf("%w: due_at must be RFC3339", ErrInvalidArgument)
	}
	if !parsed.After(e.clock()) {
		return DeadlineResult{}, fmt.Errorf("%w: due_at must be in the future", ErrInvalidArgument)
	}
	if req.AssignmentID != "" {
		a, err := e.GetAssignment(ctx, req.AssignmentID)
		if err != nil || a.BotID != botID {
			return DeadlineResult{}, fmt.Errorf("%w: assignment_id %q does not belong to bot", ErrPermissionDenied, req.AssignmentID)
		}
		aOrig, hasAOrig, lErr := e.loadStoredOrigin(ctx, paAssignOriginPrefix+req.AssignmentID)
		if lErr != nil || !originVisibleToCaller(aOrig, hasAOrig, "dm", origin) {
			return DeadlineResult{}, fmt.Errorf("%w: assignment_id %q is not accessible from current conversation origin", ErrPermissionDenied, req.AssignmentID)
		}
		if a.JobID != "" {
			if req.JobID != "" && req.JobID != a.JobID {
				return DeadlineResult{}, fmt.Errorf("%w: assignment_id does not match job_id", ErrInvalidArgument)
			}
			req.JobID = a.JobID
		}
	}
	if req.JobID != "" {
		job, err := e.getJob(ctx, botID, req.JobID)
		if err != nil {
			return DeadlineResult{}, fmt.Errorf("%w: job_id %q does not belong to bot", ErrPermissionDenied, req.JobID)
		}
		jOrig, hasJOrig, lErr := e.loadStoredOrigin(ctx, paJobOriginPrefix+req.JobID)
		if lErr != nil || !originVisibleToCaller(jOrig, hasJOrig, "dm", origin) {
			return DeadlineResult{}, fmt.Errorf("%w: job_id %q is not accessible from current conversation origin", ErrPermissionDenied, req.JobID)
		}
		if !jobAcceptsWork(job.Status) {
			return DeadlineResult{}, fmt.Errorf("%w: work item is already %s", ErrConflict, job.Status)
		}
	}

	e.writeMu.Lock()
	sched := e.deadlineScheduler
	e.writeMu.Unlock()
	if sched == nil {
		return DeadlineResult{}, fmt.Errorf("%w: deadline scheduler is not configured", ErrNotImplemented)
	}

	canonicalDue := parsed.UTC().Format(time.RFC3339Nano)
	var timerID, automationID string
	if req.CancelOnConnectorBindingID != "" {
		linked, ok := sched.(interface {
			ScheduleConnectorDeadline(context.Context, string, string, string, string, string, string, string, string) (string, string, error)
		})
		if !ok {
			return DeadlineResult{}, fmt.Errorf("%w: scheduler does not support connector deadlines", ErrNotImplemented)
		}
		if err := e.validateDeadlineBinding(ctx, botID, req.CancelOnConnectorBindingID, req.CancelOnEventKind); err != nil {
			return DeadlineResult{}, err
		}
		timerID, automationID, err = linked.ScheduleConnectorDeadline(ctx, botID, bot.SessionID, canonicalDue, note, req.AssignmentID, req.JobID, req.CancelOnConnectorBindingID, req.CancelOnEventKind)
		err = connectorDeadlineError(err)
	} else {
		if req.CancelOnEventKind != "" {
			return DeadlineResult{}, fmt.Errorf("%w: cancel_on_event_kind requires cancel_on_connector_binding_id", ErrInvalidArgument)
		}
		timerID, automationID, err = sched.ScheduleOneShotDeadline(ctx, botID, bot.SessionID, canonicalDue, note, req.AssignmentID, req.JobID)
	}
	if err != nil {
		return DeadlineResult{}, err
	}

	_, err = e.recordEvent(ctx, botID, req.JobID, req.AssignmentID, "deadline.scheduled", "dm", map[string]any{
		"timer_id":                       timerID,
		"due_at":                         canonicalDue,
		"note":                           note,
		"automation_id":                  automationID,
		"cancel_on_connector_binding_id": req.CancelOnConnectorBindingID,
		"cancel_on_event_kind":           req.CancelOnEventKind,
	})
	if err != nil {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if cancelErr := sched.CancelDeadline(cleanup, bot.SessionID, timerID); cancelErr != nil {
			return DeadlineResult{}, errors.Join(err, fmt.Errorf("cancel unpublished deadline %q: %w", timerID, cancelErr))
		}
		return DeadlineResult{}, err
	}
	e.publishChanged(botID)
	return DeadlineResult{TimerID: timerID, DueAt: canonicalDue, AutomationID: automationID}, nil
}

// CancelDeadline cancels a previously scheduled deadline owned by botID (P1-12).
func (e *Engine) CancelDeadline(ctx context.Context, botID, timerID string) error {
	// Serialize explicit cancellation with job cleanup, without holding
	// the engine writer lock across a call into the scheduler.
	unlock := e.lockBot("deadline:" + timerID)
	defer unlock()
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return err
	}
	e.writeMu.Lock()
	sched := e.deadlineScheduler
	e.writeMu.Unlock()
	if sched == nil {
		return fmt.Errorf("%w: deadline scheduler is not configured", ErrNotImplemented)
	}
	var jobID, status string
	err = e.db.Reader().QueryRowContext(ctx, `
		SELECT COALESCE(ev.job_id,''), COALESCE(s.status,'')
		FROM pa_events ev LEFT JOIN schedules s ON s.id = ?
		WHERE ev.bot_id = ? AND ev.kind = 'deadline.scheduled'
		AND json_extract(ev.payload_json,'$.timer_id') = ?
	`, timerID, botID, timerID).Scan(&jobID, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	var cancelled bool
	if err := e.db.Reader().QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM pa_events WHERE bot_id=? AND kind='deadline.cancelled'
			AND json_extract(payload_json,'$.timer_id')=?)
	`, botID, timerID).Scan(&cancelled); err != nil {
		return err
	}
	if cancelled || status == "completed" || status == "archived" {
		return fmt.Errorf("%w: deadline is already closed", ErrConflict)
	}
	if err := sched.CancelDeadline(ctx, bot.SessionID, timerID); err != nil {
		return err
	}
	payload := map[string]any{"timer_id": timerID}
	if jobID != "" {
		payload["job_id"] = jobID
	}
	if _, err := e.recordEvent(ctx, botID, jobID, "", "deadline.cancelled", "dm", payload); err != nil {
		return err
	}
	e.publishChanged(botID)
	return nil
}

// GetStatus implements pa.status across full (default), summary, and detail modes
// with strict conversation/channel isolation so channel turns NEVER disclose DM goals
// or other channels' records (P0-1, P0-9, P1-13).
func (e *Engine) GetStatus(ctx context.Context, botID string, req StatusRequest) (any, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return nil, err
	}
	mode := strings.TrimSpace(req.Mode)
	if mode == "" {
		// Default mode is "full" matching TS pa.status (P1-13).
		mode = "full"
	}

	// Derive authoritative turn origin; fail closed if persisted state is corrupt/unreadable (P0-1, P0-9).
	origin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return nil, err
	}
	origin, err = mergeEffectiveOrigin(origin, req.CallerOrigin)
	if err != nil {
		return nil, err
	}
	// Both DM and channel turns share full bot-level visibility over the bot's own records.
	fullScope := origin.Scope == SearchScopeDM || origin.Scope == SearchScopeChannel

	filterJobs := func(in []Job) ([]Job, error) {
		if fullScope {
			return in, nil
		}
		out := make([]Job, 0, len(in))
		for _, j := range in {
			recOrig, hasRec, lErr := e.loadStoredOrigin(ctx, paJobOriginPrefix+j.ID)
			if lErr != nil {
				return nil, lErr
			}
			if originVisibleToCaller(recOrig, hasRec, "dm", origin) {
				out = append(out, j)
			}
		}
		return out, nil
	}

	filterAssignments := func(in []Assignment) ([]Assignment, error) {
		if fullScope {
			return in, nil
		}
		out := make([]Assignment, 0, len(in))
		for _, a := range in {
			recOrig, hasRec, lErr := e.loadStoredOrigin(ctx, paAssignOriginPrefix+a.ID)
			if lErr != nil {
				return nil, lErr
			}
			if originVisibleToCaller(recOrig, hasRec, "dm", origin) {
				out = append(out, a)
			}
		}
		return out, nil
	}

	var activeConnectors int
	if fullScope {
		_ = e.db.Reader().QueryRowContext(ctx,
			`SELECT COUNT(1) FROM pa_connectors WHERE bot_id = ? AND revoked_at IS NULL`, botID,
		).Scan(&activeConnectors)
	}

	switch mode {
	case "summary":
		openJobs, err := e.listJobs(ctx, botID, "open")
		if err != nil {
			return nil, err
		}
		openJobs, err = filterJobs(openJobs)
		if err != nil {
			return nil, err
		}
		assignments, err := e.listAssignments(ctx, botID, "")
		if err != nil {
			return nil, err
		}
		assignments, err = filterAssignments(assignments)
		if err != nil {
			return nil, err
		}
		var pendingAsks int
		if fullScope {
			_ = e.db.Reader().QueryRowContext(ctx,
				`SELECT COUNT(1) FROM pa_asks WHERE bot_id = ? AND status = 'pending'`, botID,
			).Scan(&pendingAsks)
		}
		running := map[string]bool{} // a Worker with several messages under way counts once
		blockers := []StatusBlocker{}
		for _, a := range assignments {
			if a.Status == "running" {
				running[a.SessionID] = true
			}
			if a.Status == "failed" {
				blockers = append(blockers, StatusBlocker{
					Kind: "worker",
					ID:   a.ID,
					Text: a.Title,
				})
			}
		}
		return StatusSummary{
			Mode:    "summary",
			BotID:   bot.ID,
			BotName: bot.Name,
			Paused:  bot.Paused,
			Counts: StatusSummaryCounts{
				OpenJobs:         len(openJobs),
				RunningWorkers:   len(running),
				PendingAsks:      pendingAsks,
				ActiveConnectors: activeConnectors,
			},
			Blockers:      blockers,
			OverflowCount: 0,
			OpenJobs:      openJobs,
			Assignments:   assignments,
		}, nil

	case "full":
		jobs, err := e.listJobs(ctx, botID, "")
		if err != nil {
			return nil, err
		}
		jobs, err = filterJobs(jobs)
		if err != nil {
			return nil, err
		}
		assignments, err := e.listAssignments(ctx, botID, "")
		if err != nil {
			return nil, err
		}
		assignments, err = filterAssignments(assignments)
		if err != nil {
			return nil, err
		}
		asks := []Ask{}
		if fullScope {
			asks, err = e.listAsks(ctx, botID, "")
			if err != nil {
				return nil, err
			}
		}
		offset, err := parseStrictOffsetCursor(req.Cursor)
		if err != nil {
			return nil, err
		}
		var events []PAEvent
		var nextCursor string
		if fullScope {
			events, _, nextCursor, err = e.queryEventsPage(ctx, `WHERE bot_id = ?`, []any{botID}, offset, defaultPageSize)
			if err != nil {
				return nil, err
			}
		} else {
			// Add-P1-2: Stream all non-DM bot events and filter by conversation visibility BEFORE pagination
			// so newer foreign-channel events NEVER hide older authorized events!
			rows, qErr := e.db.Reader().QueryContext(ctx, `
				SELECT id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at
				FROM pa_events WHERE bot_id = ? AND turn_source <> 'dm'
				ORDER BY created_at DESC, rowid DESC
			`, botID)
			if qErr != nil {
				return nil, qErr
			}
			need := offset + defaultPageSize + 1
			visible := make([]PAEvent, 0, defaultPageSize+1)
			for rows.Next() {
				var ev PAEvent
				var jobIDNull, assignIDNull sql.NullString
				var payloadStr string
				if sErr := rows.Scan(&ev.ID, &ev.BotID, &jobIDNull, &assignIDNull, &ev.Kind, &ev.TurnSource, &payloadStr, &ev.CreatedAt); sErr != nil {
					_ = rows.Close()
					return nil, sErr
				}
				recOrig, hasRec, lErr := e.loadStoredOrigin(ctx, paEventOriginPrefix+ev.ID)
				if lErr != nil {
					_ = rows.Close()
					return nil, lErr
				}
				if !originVisibleToCaller(recOrig, hasRec, ev.TurnSource, origin) {
					continue
				}
				if jobIDNull.Valid {
					ev.JobID = jobIDNull.String
				}
				if assignIDNull.Valid {
					ev.AssignmentID = assignIDNull.String
				}
				ev.Payload = json.RawMessage(payloadStr)
				visible = append(visible, ev)
				if len(visible) >= need {
					break
				}
			}
			rErr := rows.Err()
			_ = rows.Close()
			if rErr != nil {
				return nil, rErr
			}
			if offset >= len(visible) {
				events = []PAEvent{}
			} else {
				end := offset + defaultPageSize
				if end < len(visible) {
					nextCursor = strconv.Itoa(end)
					events = visible[offset:end]
				} else {
					events = visible[offset:]
				}
			}
		}
		return StatusFull{
			Mode:             "full",
			BotID:            bot.ID,
			BotName:          bot.Name,
			Paused:           bot.Paused,
			Jobs:             jobs,
			Assignments:      assignments,
			Asks:             asks,
			Events:           events,
			ActiveConnectors: activeConnectors,
			NextCursor:       nextCursor,
		}, nil

	case "detail":
		detailID := strings.TrimSpace(req.DetailID)
		if detailID == "" {
			return nil, fmt.Errorf("%w: detail_id is required when mode=detail", ErrInvalidArgument)
		}
		pageChars := req.PageChars
		if pageChars <= 0 {
			pageChars = DefaultDetailPageChars
		}
		return e.getEvidenceDetailPage(ctx, botID, detailID, req.Cursor, pageChars, origin)

	default:
		return nil, fmt.Errorf("%w: unsupported status mode %q", ErrInvalidArgument, mode)
	}
}

// getEvidenceDetailPage resolves an authorized evidence event (pa_events.id) and
// returns a complete lossless character-offset text slice with strict cursor and
// conversation-origin validation (P0-9, P1-13).
func (e *Engine) getEvidenceDetailPage(ctx context.Context, botID, detailID, cursor string, pageChars int, callerOrigin TurnOrigin) (EvidencePage, error) {
	offset, err := parseStrictOffsetCursor(cursor)
	if err != nil {
		return EvidencePage{}, err
	}

	var ev PAEvent
	var jobID, assignID sql.NullString
	var payloadStr string
	err = e.db.Reader().QueryRowContext(ctx, `
		SELECT id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at
		FROM pa_events WHERE id = ? AND bot_id = ?
	`, detailID, botID).Scan(&ev.ID, &ev.BotID, &jobID, &assignID, &ev.Kind, &ev.TurnSource, &payloadStr, &ev.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return EvidencePage{}, fmt.Errorf("%w: evidence event %q not found for bot", ErrNotFound, detailID)
	}
	if err != nil {
		return EvidencePage{}, err
	}
	recOrig, hasRec, lErr := e.loadStoredOrigin(ctx, paEventOriginPrefix+ev.ID)
	if lErr != nil {
		return EvidencePage{}, lErr
	}
	if !originVisibleToCaller(recOrig, hasRec, ev.TurnSource, callerOrigin) {
		return EvidencePage{}, fmt.Errorf("%w: evidence event %q is not accessible from caller conversation origin", ErrPermissionDenied, detailID)
	}
	if jobID.Valid {
		ev.JobID = jobID.String
	}
	if assignID.Valid {
		ev.AssignmentID = assignID.String
	}

	fullText := extractLosslessEvidenceText(payloadStr)
	runes := []rune(fullText)
	total := len(runes)
	if offset > total {
		return EvidencePage{}, fmt.Errorf("%w: cursor offset %d exceeds evidence length %d", ErrInvalidArgument, offset, total)
	}
	end := offset + pageChars
	if end > total {
		end = total
	}
	hasMore := end < total
	var nextCursor string
	if hasMore {
		nextCursor = strconv.Itoa(end)
	}
	return EvidencePage{
		Mode:         "detail",
		DetailID:     ev.ID,
		Kind:         ev.Kind,
		AssignmentID: ev.AssignmentID,
		JobID:        ev.JobID,
		Text:         string(runes[offset:end]),
		Offset:       offset,
		TotalChars:   total,
		NextCursor:   nextCursor,
		HasMore:      hasMore,
	}, nil
}

func extractLosslessEvidenceText(payloadJSON string) string {
	var m map[string]any
	if err := json.Unmarshal([]byte(payloadJSON), &m); err == nil && m != nil {
		for _, key := range []string{"evidence", "note", "summary", "text"} {
			if s, ok := m[key].(string); ok {
				return s
			}
		}
	}
	return payloadJSON
}

// ReadBotMemory reads a jailed bot memory file with strict path jail and valid PA origin enforcement.
func (e *Engine) ReadBotMemory(ctx context.Context, botID, relPath string, line, column, maxChars int) (MemoryReadResult, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return MemoryReadResult{}, err
	}
	origin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return MemoryReadResult{}, err
	}
	if origin.Scope != SearchScopeDM && origin.Scope != SearchScopeChannel {
		return MemoryReadResult{}, fmt.Errorf("%w: pa.memory.read requires a valid PA dispatch origin", ErrPermissionDenied)
	}
	return ReadMemory(e.dataDir, botID, relPath, line, column, maxChars)
}

// WriteBotMemory writes a jailed bot memory file.
func (e *Engine) WriteBotMemory(ctx context.Context, botID, relPath, content string) (string, error) {
	return e.WriteBotMemoryMode(ctx, botID, relPath, content, "overwrite")
}

// WriteBotMemoryMode overwrites or appends to a jailed bot memory file.
func (e *Engine) WriteBotMemoryMode(ctx context.Context, botID, relPath, content, mode string) (string, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return "", err
	}
	return WriteMemoryMode(e.dataDir, botID, relPath, content, mode)
}

// ListBotMemory lists files inside a bot's jailed memory directory.
func (e *Engine) ListBotMemory(ctx context.Context, botID string) ([]MemoryTreeEntry, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return nil, err
	}
	return ListMemoryTree(e.dataDir, botID)
}

// Search implements pa.search with strict BotSearchScope, fail-closed active turn origin,
// and trusted conversation isolation (P0-1, P0-9).
func (e *Engine) Search(ctx context.Context, botID string, req SearchRequest) (SearchResult, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return SearchResult{}, err
	}
	q := strings.TrimSpace(req.Query)
	if qLen := utf8.RuneCountInString(q); qLen < 2 || qLen > 200 {
		return SearchResult{}, fmt.Errorf("%w: query must be 2..200 chars", ErrInvalidArgument)
	}
	limit := req.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}

	// Effective origin is the MORE restrictive of trusted DB active origin and caller origin; fail closed on errors (P0-1, P0-9).
	effectiveOrigin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return SearchResult{}, err
	}
	if req.CallerScope == SearchScopeChannel && req.CallerOrigin == nil {
		effectiveOrigin.Scope = SearchScopeChannel
	}
	effectiveOrigin, err = mergeEffectiveOrigin(effectiveOrigin, req.CallerOrigin)
	if err != nil {
		return SearchResult{}, err
	}

	fullScope := effectiveOrigin.Scope == SearchScopeDM || effectiveOrigin.Scope == SearchScopeChannel

	if req.Scope == "memory" {
		if !fullScope {
			return SearchResult{}, fmt.Errorf("%w: memory search requires a valid PA dispatch scope", ErrPermissionDenied)
		}
		hits, complete, err := SearchMemory(e.dataDir, botID, q, limit)
		if err != nil {
			return SearchResult{}, err
		}
		return SearchResult{Results: hits, Complete: complete}, nil
	}

	if req.Scope != "" {
		return SearchResult{}, fmt.Errorf("%w: unsupported search scope %q", ErrInvalidArgument, req.Scope)
	}

	hits := []SearchHit{}
	complete := true

	if fullScope {
		memHits, memComplete, err := SearchMemory(e.dataDir, botID, q, limit)
		if err != nil {
			return SearchResult{}, err
		}
		hits = append(hits, memHits...)
		complete = memComplete
	}

	transcriptHits, transcriptComplete, err := e.searchTranscripts(ctx, botID, q, limit-len(hits), effectiveOrigin)
	if err != nil {
		return SearchResult{}, err
	}
	hits = append(hits, transcriptHits...)
	complete = complete && transcriptComplete
	remaining := limit - len(hits)
	if remaining <= 0 {
		return SearchResult{Results: hits, Complete: false}, nil
	}

	likePattern := "%" + strings.ToLower(q) + "%"
	var rows *sql.Rows
	if fullScope {
		rows, err = e.db.Reader().QueryContext(ctx, `
			SELECT id, kind, turn_source, payload_json FROM pa_events
			WHERE bot_id = ? AND (LOWER(kind) LIKE ? OR LOWER(payload_json) LIKE ?)
			ORDER BY created_at DESC, rowid DESC LIMIT ?
		`, botID, likePattern, likePattern, remaining+1)
	} else {
		// Scan matching events in order until `limit + 1` authorized hits are gathered or source is exhausted.
		rows, err = e.db.Reader().QueryContext(ctx, `
			SELECT id, kind, turn_source, payload_json FROM pa_events
			WHERE bot_id = ? AND turn_source <> 'dm' AND (LOWER(kind) LIKE ? OR LOWER(payload_json) LIKE ?)
			ORDER BY created_at DESC, rowid DESC
		`, botID, likePattern, likePattern)
	}
	if err != nil {
		return SearchResult{}, err
	}
	defer rows.Close()

	for rows.Next() {
		var id, kind, turnSource, payload string
		if err := rows.Scan(&id, &kind, &turnSource, &payload); err != nil {
			return SearchResult{}, err
		}
		if !fullScope {
			recOrig, hasRec, lErr := e.loadStoredOrigin(ctx, paEventOriginPrefix+id)
			if lErr != nil || !originVisibleToCaller(recOrig, hasRec, turnSource, effectiveOrigin) {
				continue
			}
		}
		if len(hits) >= limit {
			complete = false
			break
		}
		hits = append(hits, SearchHit{
			Source:  "event",
			ID:      id,
			Kind:    kind,
			Snippet: utf8Prefix(payload, 240),
		})
	}
	if err := rows.Err(); err != nil {
		return SearchResult{}, err
	}
	return SearchResult{Results: hits, Complete: complete}, nil
}

func transcriptOriginVisible(ctx context.Context, e *Engine, origin TurnOrigin, scope, assignmentID, config string) bool {
	if origin.Scope == SearchScopeDM || origin.Scope == SearchScopeChannel {
		return true
	}
	if scope == "worker" && assignmentID != "" {
		stored, ok, err := e.loadStoredOrigin(ctx, paAssignOriginPrefix+assignmentID)
		return err == nil && originVisibleToCaller(stored, ok, "channel", origin)
	}
	var cfg struct {
		Origin *TurnOrigin `json:"turn_origin"`
	}
	if json.Unmarshal([]byte(config), &cfg) != nil || cfg.Origin == nil {
		return false
	}
	return originVisibleToCaller(*cfg.Origin, true, map[bool]string{true: "channel", false: "dm"}[cfg.Origin.Scope == SearchScopeChannel], origin)
}

// utf8Prefix keeps the byte budget without splitting a code point.
func utf8Prefix(text string, maxBytes int) string {
	if len(text) <= maxBytes {
		return text
	}
	for maxBytes > 0 && !utf8.RuneStart(text[maxBytes]) {
		maxBytes--
	}
	return text[:maxBytes]
}

func transcriptExcerpt(body, query string) string {
	needle := strings.ToLower(strings.TrimSpace(query))
	lower := strings.ToLower(body)
	at := strings.Index(lower, needle)
	if at > 0 {
		// Lowercasing preserves rune count but can change byte widths.
		remaining := utf8.RuneCountInString(lower[:at])
		for i := range body {
			if remaining == 0 {
				at = i
				break
			}
			remaining--
		}
	}
	start := max(0, at-80)
	for start < len(body) && !utf8.RuneStart(body[start]) {
		start++
	}
	return strings.TrimSpace(utf8Prefix(body[start:], 240))
}

func (e *Engine) searchTranscripts(ctx context.Context, botID, query string, limit int, origin TurnOrigin) ([]SearchHit, bool, error) {
	if limit <= 0 {
		return nil, false, nil
	}
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return nil, false, err
	}
	type sessionScope struct{ scope, assignmentID string }
	scopes := map[string]sessionScope{}
	rows, err := e.db.Reader().QueryContext(ctx, `SELECT session_id, id FROM pa_assignments WHERE bot_id = ?`, botID)
	if err != nil {
		return nil, false, err
	}
	for rows.Next() {
		var sessionID, assignmentID string
		if err := rows.Scan(&sessionID, &assignmentID); err != nil {
			_ = rows.Close()
			return nil, false, err
		}
		scopes[sessionID] = sessionScope{scope: "worker", assignmentID: assignmentID}
	}
	if err := rows.Close(); err != nil {
		return nil, false, err
	}
	if bot.SessionID != "" {
		scopes[bot.SessionID] = sessionScope{scope: "bot"}
	}
	if len(scopes) == 0 {
		return []SearchHit{}, true, nil
	}
	ids := make([]string, 0, len(scopes))
	args := make([]any, 0, len(scopes)+2)
	placeholders := make([]string, 0, len(scopes))
	for id := range scopes {
		ids = append(ids, id)
		placeholders = append(placeholders, "?")
		args = append(args, id)
	}
	like := "%" + strings.ToLower(query) + "%"
	args = append(args, like, like)
	docRows, err := e.db.Reader().QueryContext(ctx, `
		SELECT sd.document_id, sd.session_id, sd.title, sd.body, sd.turn_id, t.turn_number, t.config_json, sd.updated_at
		FROM search_documents sd LEFT JOIN turns t ON t.id = sd.turn_id AND t.session_id = sd.session_id
		WHERE sd.kind = 'message' AND sd.session_id IN (`+strings.Join(placeholders, ",")+`)
		AND (LOWER(sd.body) LIKE ? OR LOWER(sd.normalized) LIKE ?)
		ORDER BY sd.updated_at DESC, sd.id DESC
	`, args...)
	if err != nil {
		return nil, false, err
	}
	hits := make([]SearchHit, 0, limit)
	seen := map[string]bool{}
	complete := true
	for docRows.Next() {
		var id, sessionID, title, body, updatedAt string
		var turnID, config sql.NullString
		var turn sql.NullInt64
		if err := docRows.Scan(&id, &sessionID, &title, &body, &turnID, &turn, &config, &updatedAt); err != nil {
			_ = docRows.Close()
			return nil, false, err
		}
		scope := scopes[sessionID]
		if !transcriptOriginVisible(ctx, e, origin, scope.scope, scope.assignmentID, config.String) {
			continue
		}
		if len(hits) >= limit {
			complete = false
			break
		}
		seen[id] = true
		excerpt := transcriptExcerpt(body, query)
		hit := SearchHit{Source: "transcript", ID: id, Kind: "message", Snippet: excerpt, SessionID: sessionID,
			Scope: scope.scope, Title: title, Role: "message", Excerpt: excerpt, At: updatedAt}
		if turn.Valid {
			n := int(turn.Int64)
			hit.Turn = &n
		}
		hits = append(hits, hit)
	}
	if err := docRows.Close(); err != nil {
		return nil, false, err
	}
	if len(hits) >= limit {
		return hits, complete, nil
	}
	eventArgs := append([]any{}, args...)
	eventRows, err := e.db.Reader().QueryContext(ctx, `
		SELECT ev.id, ev.session_id, ev.type, ev.data, ev.turn_id, t.turn_number, t.config_json, ev.created_at
		FROM events ev LEFT JOIN turns t ON t.id = ev.turn_id AND t.session_id = ev.session_id
		WHERE ev.session_id IN (`+strings.Join(placeholders, ",")+`)
		AND (LOWER(ev.type) LIKE ? OR LOWER(ev.data) LIKE ?)
		ORDER BY ev.created_at DESC, ev.id DESC
	`, eventArgs...)
	if err != nil {
		return nil, false, err
	}
	defer eventRows.Close()
	for eventRows.Next() {
		var id, sessionID, kind, payload, createdAt string
		var turnID, config sql.NullString
		var turn sql.NullInt64
		if err := eventRows.Scan(&id, &sessionID, &kind, &payload, &turnID, &turn, &config, &createdAt); err != nil {
			return nil, false, err
		}
		if seen[id] {
			continue
		}
		scope := scopes[sessionID]
		if !transcriptOriginVisible(ctx, e, origin, scope.scope, scope.assignmentID, config.String) {
			continue
		}
		if len(hits) >= limit {
			complete = false
			break
		}
		excerpt := transcriptExcerpt(payload, query)
		hit := SearchHit{Source: "transcript", ID: id, Kind: kind, Snippet: excerpt, SessionID: sessionID,
			Scope: scope.scope, Role: kind, Excerpt: excerpt, At: createdAt}
		if turn.Valid {
			n := int(turn.Int64)
			hit.Turn = &n
		}
		hits = append(hits, hit)
	}
	return hits, complete, eventRows.Err()
}

// WakeBot handles connector or scheduled wake events in a durable completion-aware
// per-bot FIFO: if the bot's primary session already has a running turn, the wake
// is durably queued instead of starting a second concurrent turn, and send failures
// are propagated cleanly (P1-11).
func (e *Engine) WakeBot(ctx context.Context, botID string, ev WakeEvent) (string, error) {
	unlock := e.lockBot(botID)
	defer unlock()

	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return "", err
	}
	turnSource := strings.TrimSpace(ev.TurnSource)
	if turnSource == "" {
		turnSource = "connector"
	}
	kind := ev.Kind
	if kind == "" {
		kind = "bot.wake"
	}

	// P0-1 (R5): Derive trusted origin EXCLUSIVELY from trusted WakeEvent routing/envelope fields,
	// NEVER from arbitrary connector payload JSON keys (such as payload["epoch"] or payload["channel_id"])!
	wakeOrigin, origErr := resolveTrustedMessageOrigin(turnSource, ev.ChannelID, ev.Epoch, ev.RootID, ev.MembershipGeneration)
	if origErr != nil {
		return "", origErr
	}
	if wakeOrigin.Scope == SearchScopeChannel && (turnSource == "" || turnSource == "dm" || turnSource == "connector") {
		turnSource = "channel"
	}

	var deliveryID, deliveryState, turnID string
	var committedDeliv *DeliveryResult
	eventTurnSource, wakeDisplayOrigin := e.buildTurnDisplayOrigin(ctx, turnSource, wakeOrigin.ChannelID, "", wakeOrigin.RootID, kind, "")
	if ev.Wake && !bot.Paused {
		sess, err := e.ensureConversationLocked(ctx, bot)
		if err != nil {
			return "", err
		}
		msg := ev.Summary
		if msg == "" {
			b, _ := json.Marshal(ev.Payload)
			msg = fmt.Sprintf("[%s] %s", kind, string(b))
		}
		wakeTrigKind := normalizePATriggerKind(ev.TriggerKind, turnSource)
		wakeTrigMsgID := strings.TrimSpace(ev.TriggerMsgID)
		var displayText string
		if wakeDisplayOrigin["kind"] == "automation" {
			displayText = strings.TrimSpace(ev.Summary)
			if displayText == "" || strings.HasPrefix(displayText, "[Gian ") {
				displayText = "Automation: " + kind
			}
		}
		wakeCtx := session.WithPADispatch(ctx, session.PADispatch{
			SessionID:       sess.ID,
			Origin:          wakeOrigin,
			QuietCompletion: true,
			DisplayOrigin:   wakeDisplayOrigin,
			DisplayText:     displayText,
			TriggerKind:     wakeTrigKind,
			TriggerMsgID:    wakeTrigMsgID,
		})
		deliv, err := e.sessions.SendMessage(wakeCtx, SendMessageRequest{
			SessionID:     sess.ID,
			Text:          msg,
			Busy:          "queue",
			Origin:        &wakeOrigin,
			DisplayOrigin: wakeDisplayOrigin,
			TriggerKind:   wakeTrigKind,
			TriggerMsgID:  wakeTrigMsgID,
		})
		if err != nil {
			// Never swallow send failures (P1-11).
			return "", fmt.Errorf("pa wake send: %w", err)
		}
		delivCopy := deliv
		committedDeliv = &delivCopy
		deliveryID = deliv.DeliveryID
		deliveryState = deliv.State
		turnID = deliv.TurnID
		if deliv.State == "started" && !deliv.OriginBound {
			activeOrigin := wakeOrigin
			activeOrigin.TurnID = deliv.TurnID
			if err := e.SetActiveTurnOrigin(ctx, botID, activeOrigin); err != nil {
				return "", &PostDeliveryError{Delivery: deliv, Err: fmt.Errorf("wake bind active origin: %w", err)}
			}
		}
	}

	payload := map[string]any{
		"wake":           ev.Wake,
		"thread_route":   ev.ThreadRoute,
		"summary":        ev.Summary,
		"data":           ev.Payload,
		"delivery_id":    deliveryID,
		"delivery_state": deliveryState,
	}
	enrichEventPayloadOrigin(payload, deliveryID, eventTurnSource, wakeDisplayOrigin)
	if turnID != "" {
		payload["turn_id"] = turnID
	}
	eventID, err := e.recordEventWithOrigin(ctx, botID, "", "", kind, eventTurnSource, payload, wakeOrigin)
	if err != nil {
		// P1-4 (R6): Propagate committed-delivery uncertainty via PostDeliveryError so connector
		// ingest preserves non-reclaimable audit state and NEVER triggers a duplicate wake!
		if committedDeliv != nil {
			return "", &PostDeliveryError{Delivery: *committedDeliv, Err: fmt.Errorf("wake record event linkage: %w", err)}
		}
		return "", err
	}
	e.publishChanged(botID)
	return eventID, nil
}

// DrainBotQueue completes the active turn on the bot's primary session and starts
// the next queued FIFO wake turn if one is waiting (P1-11).
func (e *Engine) DrainBotQueue(ctx context.Context, botID string) (*DeliveryResult, error) {
	// The SQLite driver has no session:turn-finished bus event.
	var idle bool
	defer func() {
		if idle {
			e.botTurnEnded(ctx, botID)
		}
	}()
	unlock := e.lockBot(botID)
	defer unlock()

	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return nil, err
	}
	if bot.SessionID == "" {
		return nil, nil
	}
	if sq, ok := e.sessions.(*SQLiteSessionDriver); ok {
		res, err := sq.CompleteActiveTurn(ctx, bot.SessionID)
		if err != nil {
			return nil, err
		}
		idle = res == nil
		e.publishChanged(botID)
		return res, nil
	}
	return nil, nil
}

func (e *Engine) ensureConversationLocked(ctx context.Context, bot Bot) (storage.Session, error) {
	ag, err := e.botAgent(ctx, bot.AgentID)
	if err != nil {
		return storage.Session{}, err
	}
	if bot.SessionID != "" && bot.PendingAgentID == "" {
		if s, err := e.sessions.GetSession(ctx, bot.SessionID); err == nil {
			if strings.TrimSpace(derefStr(s.WorkspaceID)) == "" {
				if wsID, bErr := e.ensureBotWorkspaceBound(ctx, &bot, s); bErr == nil && wsID != "" {
					if refreshed, rErr := e.sessions.GetSession(ctx, bot.SessionID); rErr == nil {
						return refreshed, nil
					}
				}
			}
			return s, nil
		}
	}
	executor := ag.Executor
	fullAccessMode, sessCfg, turnCfg := e.resolveFullAccess(ctx, bot.AgentID, executor)
	targetWS, err := e.resolveBotConversationWorkspace(ctx, &bot)
	if err != nil {
		return storage.Session{}, err
	}
	sessReq := CreateSessionRequest{
		WorkspaceID:        targetWS,
		AgentID:            bot.AgentID,
		Executor:           executor,
		Name:               bot.Name,
		SessionType:        "manager",
		ApprovalMode:       fullAccessMode,
		SessionConfig:      sessCfg,
		TurnConfig:         turnCfg,
		CreatedByActorKind: "internal_session",
		CreatedByActorID:   "bot:" + bot.ID,
	}
	if bot.PendingAgentID != "" {
		return e.rotateBotAgent(ctx, bot, sessReq)
	}
	prevSessionID := bot.SessionID
	now := e.nowISO()
	if txCreator, ok := e.sessions.(txSessionCreator); ok {
		releaseWrite := writeguard.Lock(&e.writeMu)
		defer releaseWrite()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			return storage.Session{}, txErr
		}
		defer tx.Rollback()
		casMissed := false
		sess, err := txCreator.CreateSessionTx(ctx, tx, sessReq)
		if err == nil {
			var updRes sql.Result
			updRes, err = tx.ExecContext(ctx, `
				UPDATE pa_bots SET session_id = ?, updated_at = ?
				WHERE id = ? AND deleted_at IS NULL AND COALESCE(session_id, '') = ?
			`, sess.ID, now, bot.ID, prevSessionID)
			if err == nil {
				if n, raErr := updRes.RowsAffected(); raErr != nil || n != 1 {
					casMissed = true
					err = fmt.Errorf("failed to bind bot session %q (affected=%d)", bot.ID, n)
				}
			}
		}
		if err == nil {
			err = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
		releaseWrite()
		if err != nil {
			if casMissed {
				if latestBot, bErr := e.GetBot(ctx, bot.ID); bErr == nil && latestBot.SessionID != "" && latestBot.SessionID != prevSessionID {
					if winningSess, sErr := e.sessions.GetSession(ctx, latestBot.SessionID); sErr == nil {
						return winningSess, nil
					}
				}
			}
			return storage.Session{}, err
		}
		return sess, nil
	}
	sess, err := e.sessions.CreateSession(ctx, sessReq)
	if err != nil {
		return storage.Session{}, err
	}
	updRes, err := writeguard.Exec(ctx, &e.writeMu, e.db.Writer(), `
		UPDATE pa_bots SET session_id = ?, updated_at = ?
		WHERE id = ? AND deleted_at IS NULL AND COALESCE(session_id, '') = ?
	`, sess.ID, now, bot.ID, prevSessionID)
	if err != nil {
		return storage.Session{}, err
	}
	if n, raErr := updRes.RowsAffected(); raErr != nil || n != 1 {
		if latestBot, bErr := e.GetBot(ctx, bot.ID); bErr == nil && latestBot.SessionID != "" && latestBot.SessionID != prevSessionID {
			if winningSess, sErr := e.sessions.GetSession(ctx, latestBot.SessionID); sErr == nil {
				return winningSess, nil
			}
		}
		return storage.Session{}, fmt.Errorf("failed to bind bot session %q (affected=%d)", bot.ID, n)
	}
	return sess, nil
}

// ListEvents returns paginated PA events for a bot with strict cursor validation (P2-4).
func (e *Engine) ListEvents(ctx context.Context, botID, cursor string, limit int) ([]PAEvent, string, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return nil, "", err
	}
	offset, err := parseStrictOffsetCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	if limit <= 0 {
		limit = defaultPageSize
	}
	if limit > maxPageSize {
		limit = maxPageSize
	}
	items, _, nextCursor, err := e.queryEventsPage(ctx, `WHERE bot_id = ?`, []any{botID}, offset, limit)
	return items, nextCursor, err
}

// ListTaskProjections returns paginated work item projections for a bot (P1-21).
func (e *Engine) ListTaskProjections(ctx context.Context, botID, cursor string, limit int) ([]TaskProjection, string, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return nil, "", err
	}
	offset, err := parseStrictOffsetCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	if limit <= 0 {
		limit = defaultPageSize
	}
	if limit > maxPageSize {
		limit = maxPageSize
	}
	jobs, err := e.listJobs(ctx, botID, "")
	if err != nil {
		return nil, "", err
	}
	if offset > len(jobs) {
		return []TaskProjection{}, "", nil
	}
	end := offset + limit
	var nextCursor string
	if end < len(jobs) {
		nextCursor = strconv.Itoa(end)
	} else {
		end = len(jobs)
	}
	items, err := e.chatTasks(ctx, botID, jobs, offset, end)
	return items, nextCursor, err
}

func (e *Engine) GetTaskProjection(ctx context.Context, botID, jobID string) (TaskProjection, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return TaskProjection{}, err
	}
	job, err := e.getJob(ctx, botID, jobID)
	if err != nil {
		return TaskProjection{}, err
	}
	items, err := e.chatTasks(ctx, botID, []Job{job}, 0, 1)
	if err != nil {
		return TaskProjection{}, err
	}
	return items[0], nil
}

func (e *Engine) activityTasks(ctx context.Context, botID string) ([]ActivityTask, error) {
	jobs, err := e.listJobs(ctx, botID, "")
	if err != nil {
		return nil, err
	}
	jobs = jobs[:min(len(jobs), maxPageSize)]
	out := make([]ActivityTask, 0, len(jobs))
	for _, job := range jobs {
		item, err := e.activityTask(ctx, job)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, nil
}

func (e *Engine) activityTask(ctx context.Context, job Job) (ActivityTask, error) {
	botID, jobID := job.BotID, job.ID
	assignments, err := e.listAssignments(ctx, botID, jobID)
	if err != nil {
		return ActivityTask{}, err
	}
	asks, err := e.listAsks(ctx, botID, jobID)
	if err != nil {
		return ActivityTask{}, err
	}
	var count int
	_ = e.db.Reader().QueryRowContext(ctx,
		`SELECT COUNT(1) FROM pa_events WHERE bot_id = ? AND job_id = ?`, botID, jobID,
	).Scan(&count)
	return ActivityTask{
		Job:         job,
		Assignments: assignments,
		Asks:        asks,
		EventCount:  count,
	}, nil
}

// GetTaskActivity returns paginated activity events for a specific bot job.
func (e *Engine) GetTaskActivity(ctx context.Context, botID, jobID, cursor string, limit int) ([]PAEvent, string, error) {
	if _, err := e.getJob(ctx, botID, jobID); err != nil {
		return nil, "", err
	}
	offset, err := parseStrictOffsetCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	if limit <= 0 {
		limit = defaultPageSize
	}
	if limit > maxPageSize {
		limit = maxPageSize
	}
	items, _, nextCursor, err := e.queryEventsPage(ctx, `WHERE bot_id = ? AND job_id = ?`, []any{botID, jobID}, offset, limit)
	return items, nextCursor, err
}

func (e *Engine) recordEvent(ctx context.Context, botID, jobID, assignmentID, kind, turnSource string, payload any) (string, error) {
	origin := TurnOrigin{Scope: SearchScopeDM}
	if turnSource != "" && turnSource != "dm" {
		origin.Scope = SearchScopeChannel
	}
	return e.recordEventWithOrigin(ctx, botID, jobID, assignmentID, kind, turnSource, payload, origin)
}

func (e *Engine) recordEventWithOriginTx(ctx context.Context, tx *sql.Tx, botID, jobID, assignmentID, kind, turnSource string, payload any, origin TurnOrigin, now string) (string, error) {
	// Job closure and the publication of new pending work must be ordered
	// by the same transaction, including answers to legacy pending asks.
	switch kind {
	case "deadline.scheduled", "bot.message", "ask.answered":
		if err := requireLiveJobTx(ctx, tx, botID, jobID); err != nil {
			return "", err
		}
	}
	if kind == "bot.message" {
		payload = pendingWakePayload(payload, wakeDisplay(ctx, botID))
	}
	id := uuid.NewString()
	if err := e.insertEventTx(ctx, tx, id, botID, jobID, assignmentID, kind, turnSource, payload, origin, now); err != nil {
		return "", err
	}
	return id, nil
}

func (e *Engine) insertEventTx(ctx context.Context, tx *sql.Tx, id, botID, jobID, assignmentID, kind, turnSource string, payload any, origin TurnOrigin, now string) error {
	b, err := json.Marshal(payload)
	if err != nil {
		b = []byte("{}")
	}
	evRes, err := tx.ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, id, botID, nullString(jobID), nullString(assignmentID), kind, turnSource, string(b), now)
	if err != nil {
		return err
	}
	if n, raErr := evRes.RowsAffected(); raErr != nil || n != 1 {
		return fmt.Errorf("pa_events insert affected %d rows", n)
	}
	return saveOriginTx(ctx, tx, paEventOriginPrefix+id, origin)
}

func (e *Engine) recordEventWithOrigin(ctx context.Context, botID, jobID, assignmentID, kind, turnSource string, payload any, origin TurnOrigin) (string, error) {
	return e.recordEventAt(ctx, botID, jobID, assignmentID, kind, turnSource, payload, origin, e.nowISO())
}

func (e *Engine) recordEventAt(ctx context.Context, botID, jobID, assignmentID, kind, turnSource string, payload any, origin TurnOrigin, now string) (string, error) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		return "", txErr
	}
	defer tx.Rollback()
	id, err := e.recordEventWithOriginTx(ctx, tx, botID, jobID, assignmentID, kind, turnSource, payload, origin, now)
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	return id, err
}

func (e *Engine) queryEventsPage(ctx context.Context, whereSQL string, args []any, offset, limit int) ([]PAEvent, bool, string, error) {
	// Resolve queue transitions without rewriting the immutable event payload.
	q := `SELECT id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at,
		COALESCE((SELECT d.state FROM tool_deliveries d JOIN pa_bots b ON b.session_id=d.session_id
			WHERE b.id=pa_events.bot_id AND d.id=json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END,'$.delivery_id')),'')
		FROM pa_events ` + whereSQL + ` ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
	queryArgs := append(append([]any{}, args...), limit+1, offset)
	rows, err := e.db.Reader().QueryContext(ctx, q, queryArgs...)
	if err != nil {
		return nil, false, "", err
	}
	defer rows.Close()

	items := []PAEvent{}
	for rows.Next() {
		var ev PAEvent
		var jobID, assignID sql.NullString
		var payloadStr string
		if err := rows.Scan(&ev.ID, &ev.BotID, &jobID, &assignID, &ev.Kind, &ev.TurnSource, &payloadStr, &ev.CreatedAt, &ev.deliveryState); err != nil {
			return nil, false, "", err
		}
		if jobID.Valid {
			ev.JobID = jobID.String
		}
		if assignID.Valid {
			ev.AssignmentID = assignID.String
		}
		ev.Payload = json.RawMessage(payloadStr)
		items = append(items, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, false, "", err
	}
	hasMore := len(items) > limit
	var nextCursor string
	if hasMore {
		items = items[:limit]
		nextCursor = strconv.Itoa(offset + limit)
	}
	return items, hasMore, nextCursor, nil
}

// parseStrictOffsetCursor validates non-negative integer cursors instead of silently resetting (P1-13 & P2-4).
func parseStrictOffsetCursor(cursor string) (int, error) {
	trimmed := strings.TrimSpace(cursor)
	if trimmed == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%w: invalid cursor %q", ErrInvalidArgument, cursor)
	}
	return n, nil
}

func (e *Engine) getJob(ctx context.Context, botID, jobID string) (Job, error) {
	row := e.db.Reader().QueryRowContext(ctx, `
		SELECT id, bot_id, title, goal, status, outcome, summary, created_at, updated_at
		FROM pa_jobs WHERE id = ? AND bot_id = ?
	`, jobID, botID)
	j, err := scanJob(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrNotFound
	}
	return j, err
}

func (e *Engine) listJobs(ctx context.Context, botID, status string) ([]Job, error) {
	q := `SELECT id, bot_id, title, goal, status, outcome, summary, created_at, updated_at FROM pa_jobs WHERE bot_id = ?`
	args := []any{botID}
	if status != "" {
		q += ` AND status = ?`
		args = append(args, status)
	}
	q += ` ORDER BY created_at DESC`
	rows, err := e.db.Reader().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Job{}
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	for i := range out {
		if err := e.enrichJob(ctx, &out[i]); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (e *Engine) listAssignments(ctx context.Context, botID, jobID string) ([]Assignment, error) {
	q := assignmentSelectSQL + ` WHERE a.bot_id = ?`
	args := []any{botID}
	if jobID != "" {
		q += ` AND a.job_id = ?`
		args = append(args, jobID)
	}
	q += ` ORDER BY a.created_at DESC`
	rows, err := e.db.Reader().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Assignment{}
	for rows.Next() {
		a, err := scanAssignment(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (e *Engine) listAsks(ctx context.Context, botID, jobID string) ([]Ask, error) {
	q := askSelectSQL + ` WHERE bot_id = ?`
	args := []any{botID}
	if jobID != "" {
		q += ` AND job_id = ?`
		args = append(args, jobID)
	}
	q += ` ORDER BY created_at DESC`
	rows, err := e.db.Reader().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Ask{}
	for rows.Next() {
		a, err := scanAsk(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

const botSelectSQL = `
	SELECT b.id, b.name, b.agent_id, b.session_id,
		CASE WHEN s.id IS NOT NULL AND COALESCE(s.agent_id,'') <> b.agent_id THEN b.agent_id ELSE '' END,
		b.workspace_id, b.home_workspace_id, s.workspace_id,
		b.im_member_id, b.look_json, b.instructions,
		b.paused, b.allow_external_channels, b.mcp_opt_outs_json, b.deleted_at, b.created_at, b.updated_at,
		COALESCE(s.status, ''),
		(
			SELECT COUNT(DISTINCT cs.id)
			FROM sessions cs
			WHERE cs.archived = 0
			  AND cs.status = 'running'
			  AND cs.id != COALESCE(b.session_id, '')
			  AND (
				EXISTS (SELECT 1 FROM pa_assignments a WHERE a.bot_id = b.id AND a.session_id = cs.id)
				OR (cs.created_by_actor_kind = 'internal_session' AND cs.created_by_actor_id IN (COALESCE(b.session_id, ''), 'bot:' || b.id, b.id))
			  )
		),
		(
			SELECT COUNT(1) FROM proxy_interactions i WHERE ` + ownerApprovalSQL + `
		) + (
			SELECT COUNT(1) FILTER (WHERE ` + liveBackingSQL + `)
			FROM pa_asks ak
			WHERE ak.bot_id = b.id AND ak.status IN ('pending', 'open')
		),
		COALESCE((SELECT value FROM config WHERE key = 'pa_front_mode:' || b.id),
		         (SELECT value FROM config WHERE key = 'pa_front_mode'), 'off'),
		COALESCE((SELECT value FROM config WHERE key = 'pa_front_model:' || b.id),
		         (SELECT value FROM config WHERE key = 'pa_front_model'), ''),
		COALESCE((SELECT value FROM config WHERE key = 'pa_front_effort:' || b.id),
		         (SELECT value FROM config WHERE key = 'pa_front_effort'), ''),
		EXISTS(SELECT 1 FROM config WHERE key = 'pa_front_mode:' || b.id),
		COALESCE(a.plugin_id,''), COALESCE(a.executor,''), COALESCE(a.enabled,0),
		COALESCE(a.config_json,''), COALESCE(s.executor,'')
	FROM pa_bots b
	LEFT JOIN agents a ON a.id = b.agent_id
	LEFT JOIN sessions s ON s.id = b.session_id
`

const assignmentSelectSQL = `
	SELECT a.id, a.bot_id, a.job_id, a.session_id, a.root_id, a.title, a.spec, a.status,
		COALESCE(s.agent_id, ''), COALESCE(s.model, ''), COALESCE(s.thinking_effort, ''),
		a.created_at, a.updated_at, COALESCE(` + setAsideReasonSQL + `, ''), ` + workerLastActivitySQL + `, ` + workerPendingInteractionSQL + `
	FROM pa_assignments a
	LEFT JOIN sessions s ON s.id = a.session_id
`

const askSelectSQL = `
	SELECT id, bot_id, job_id, session_id, interaction_id, question, options_json,
		status, answer, created_at, answered_at
	FROM pa_asks
`

type rowScanner interface {
	Scan(dest ...any) error
}

func (e *Engine) scanBot(ctx context.Context, row rowScanner) (Bot, error) {
	var b Bot
	var agentID, sessionID, wsID, homeWSID, sessWSID, imMemberID, lookJSON, deletedAt sql.NullString
	var optOutsJSON, primaryStatus, sessionExecutor string
	var agent storage.Agent
	var paused, allowExt int
	err := row.Scan(
		&b.ID, &b.Name, &agentID, &sessionID, &b.PendingAgentID, &wsID, &homeWSID, &sessWSID, &imMemberID, &lookJSON, &b.Instructions,
		&paused, &allowExt, &optOutsJSON, &deletedAt, &b.CreatedAt, &b.UpdatedAt,
		&primaryStatus, &b.ActiveWorkers, &b.OpenAsks, &b.PAFrontMode, &b.Front.Model, &b.Front.Effort, &b.Front.Override,
		&agent.PluginID, &agent.Executor, &agent.Enabled, &agent.ConfigJSON, &sessionExecutor,
	)
	if err != nil {
		return Bot{}, err
	}
	if agentID.Valid {
		b.AgentID = agentID.String
	}
	if b.PAFrontMode != "ack" {
		b.PAFrontMode = "off"
	}
	if sessionID.Valid {
		b.SessionID = sessionID.String
	}
	if homeWSID.Valid && strings.TrimSpace(homeWSID.String) != "" {
		v := strings.TrimSpace(homeWSID.String)
		b.HomeWorkspaceID = &v
	}
	if wsID.Valid && strings.TrimSpace(wsID.String) != "" {
		v := strings.TrimSpace(wsID.String)
		b.WorkspaceID = &v
	} else if sessWSID.Valid && strings.TrimSpace(sessWSID.String) != "" {
		v := strings.TrimSpace(sessWSID.String)
		if b.HomeWorkspaceID == nil || v != *b.HomeWorkspaceID {
			b.WorkspaceID = &v
		}
	}
	if imMemberID.Valid {
		b.IMMemberID = imMemberID.String
	}
	if lookJSON.Valid && lookJSON.String != "" {
		var look BotLook
		if err := json.Unmarshal([]byte(lookJSON.String), &look); err == nil {
			b.Look = &look
		}
	}
	if deletedAt.Valid {
		b.DeletedAt = deletedAt.String
	}
	b.CreatedAt = storage.NormalizeTimestamp(b.CreatedAt)
	b.UpdatedAt = storage.NormalizeTimestamp(b.UpdatedAt)
	b.Paused = paused != 0
	e.describeFront(ctx, &b, agent, sessionExecutor)
	if b.Paused {
		ts := b.UpdatedAt
		b.PausedAt = &ts
		b.Activity = "paused"
	} else if b.OpenAsks > 0 {
		b.Activity = "needs_you"
	} else if strings.EqualFold(strings.TrimSpace(primaryStatus), "running") || b.ActiveWorkers > 0 {
		b.Activity = "working"
	} else {
		b.Activity = "idle"
	}
	b.AllowExternalChannels = allowExt != 0
	b.MCPOptOuts = []string{}
	if optOutsJSON != "" {
		_ = json.Unmarshal([]byte(optOutsJSON), &b.MCPOptOuts)
	}
	return b, nil
}

func scanJob(row rowScanner) (Job, error) {
	var j Job
	var outcome, summary sql.NullString
	err := row.Scan(&j.ID, &j.BotID, &j.Title, &j.Goal, &j.Status, &outcome, &summary, &j.CreatedAt, &j.UpdatedAt)
	if err != nil {
		return Job{}, err
	}
	if outcome.Valid {
		j.Outcome = outcome.String
	}
	if summary.Valid {
		j.Summary = summary.String
	}
	return j, nil
}

func scanAssignment(row rowScanner) (Assignment, error) {
	var a Assignment
	var jobID, rootID sql.NullString
	err := row.Scan(
		&a.ID, &a.BotID, &jobID, &a.SessionID, &rootID, &a.Title, &a.Spec, &a.Status,
		&a.AgentID, &a.Model, &a.Effort, &a.CreatedAt, &a.UpdatedAt, &a.WaitingForDecision, &a.LastActivityAt, &a.HasPendingInteraction,
	)
	if err != nil {
		return Assignment{}, err
	}
	if jobID.Valid {
		a.JobID = jobID.String
	}
	if rootID.Valid {
		a.RootID = rootID.String
	}
	if a.LastActivityAt != nil {
		normalized := storage.NormalizeTimestamp(*a.LastActivityAt)
		a.LastActivityAt = &normalized
	}
	return a, nil
}

func scanAsk(row rowScanner) (Ask, error) {
	var a Ask
	var jobID, sessionID, interactionID, optsJSON, answer, answeredAt sql.NullString
	err := row.Scan(
		&a.ID, &a.BotID, &jobID, &sessionID, &interactionID, &a.Question, &optsJSON,
		&a.Status, &answer, &a.CreatedAt, &answeredAt,
	)
	if err != nil {
		return Ask{}, err
	}
	if jobID.Valid {
		a.JobID = jobID.String
	}
	if sessionID.Valid {
		a.SessionID = sessionID.String
	}
	if interactionID.Valid {
		a.InteractionID = interactionID.String
	}
	if optsJSON.Valid && optsJSON.String != "" {
		_ = json.Unmarshal([]byte(optsJSON.String), &a.Options)
	}
	if answer.Valid {
		a.Answer = answer.String
	}
	if answeredAt.Valid {
		a.AnsweredAt = answeredAt.String
	}
	return a, nil
}

// awaitsReplyRe mirrors ASKS in packages/host/src/pa/engine.ts verbatim.
var awaitsReplyRe = regexp.MustCompile(`(?i)\b(let me know|please (confirm|advise|reply|answer|choose|decide|let me know)|should i|shall i|do you want|would you like|which (one|option) (do|would|should)|waiting for (your|input|confirmation|approval|a reply|an answer)|awaiting (your )?(input|reply|response|confirmation|decision|approval)|needs? your (input|decision|confirmation|approval|answer))\b`)

// AwaitsReply returns true when a Worker's final message ends by asking
// something or waiting for input: its turn ended, but the work is not done.
// Ported 1:1 from awaitsReply() in packages/host/src/pa/engine.ts.
func AwaitsReply(report string) bool {
	text := strings.TrimSpace(report)
	if text == "" {
		return false
	}
	var lastLine string
	for _, line := range strings.Split(text, "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			lastLine = trimmed
		}
	}
	plain := strings.TrimRight(lastLine, "*_`\"'\u2019\u201d)] \t\r\n")
	if strings.HasSuffix(plain, "?") || strings.HasSuffix(plain, "\uFF1F") {
		return true
	}
	runes := []rune(text)
	tail := text
	if len(runes) > 500 {
		tail = string(runes[len(runes)-500:])
	}
	return awaitsReplyRe.MatchString(tail)
}

func trimPA(text string, max int) string {
	if max <= 0 {
		return ""
	}
	runes := []rune(text)
	if len(runes) <= max {
		return text
	}
	return string(runes[:max]) + " [truncated]"
}

func workerRouteHeader(origin TurnOrigin) string {
	var route string
	if origin.ChannelID != "" {
		route += " conversation_id: " + origin.ChannelID
	}
	if origin.RootID != "" {
		route += " root_id: " + origin.RootID
	}
	return route
}

func formatWorkerCompletionMessage(evID, kind, jobID, title, workerSessionID, assignmentID, outcome string, awaitingReply bool, report string, origin TurnOrigin) string {
	if strings.TrimSpace(title) == "" {
		title = "Worker"
	}
	work := ""
	if strings.TrimSpace(jobID) != "" {
		work = " (work item " + strings.TrimSpace(jobID) + ")"
	}
	var b strings.Builder
	b.WriteString("[Gian event / worker / ")
	b.WriteString(kind)
	b.WriteString(" / ")
	b.WriteString(evID)
	b.WriteString("]")
	b.WriteString(work)
	b.WriteString(workerRouteHeader(origin))
	b.WriteString("\nWorker \"")
	b.WriteString(title)
	b.WriteString("\" (session ")
	b.WriteString(workerSessionID)
	b.WriteString(", assignment ")
	b.WriteString(assignmentID)
	b.WriteString(") ")
	b.WriteString(outcome)
	if awaitingReply {
		b.WriteString(" and waits for a reply (awaitingReply)")
	}
	b.WriteString(".")
	trimmedReport := strings.TrimSpace(report)
	if trimmedReport != "" {
		b.WriteString("\nReport:\n")
		b.WriteString(trimPA(trimmedReport, 8000))
	}
	return b.String()
}

func formatAskAnsweredMessage(ask Ask) string {
	var b strings.Builder
	b.WriteString("Owner answered your question ")
	b.WriteString(ask.ID)
	b.WriteString(" \"")
	b.WriteString(trimPA(ask.Question, 2000))
	b.WriteString("\": ")
	b.WriteString(ask.Answer)
	if ask.SessionID != "" {
		b.WriteString("\nIt concerns Worker session ")
		b.WriteString(ask.SessionID)
		if ask.InteractionID != "" {
			b.WriteString(", request ")
			b.WriteString(ask.InteractionID)
		}
		b.WriteString("; resolve it with interaction.respond.")
	}
	return b.String()
}

func formatWorkerInteractionMessage(evID, kind, jobID, workerTitle, workerSessionID, assignmentID string, req WorkerInteractionRequest, origin TurnOrigin) string {
	if strings.TrimSpace(workerTitle) == "" {
		workerTitle = "Worker"
	}
	work := ""
	if strings.TrimSpace(jobID) != "" {
		work = " (work item " + strings.TrimSpace(jobID) + ")"
	}
	actionPhrase := "asks for approval"
	if kind == "worker.question" {
		actionPhrase = "asks"
	}
	desc := strings.TrimSpace(req.Description)
	if desc == "" {
		desc = strings.TrimSpace(req.Title)
	}
	var b strings.Builder
	b.WriteString("[Gian event / worker / ")
	b.WriteString(kind)
	b.WriteString(" / ")
	b.WriteString(evID)
	b.WriteString("]")
	b.WriteString(work)
	b.WriteString(workerRouteHeader(origin))
	b.WriteString("\nWorker \"")
	b.WriteString(workerTitle)
	b.WriteString("\" (session ")
	b.WriteString(workerSessionID)
	b.WriteString(", assignment ")
	b.WriteString(assignmentID)
	b.WriteString(") ")
	b.WriteString(actionPhrase)
	b.WriteString(": ")
	b.WriteString(trimPA(desc, 4000))
	if req.Category != "" {
		b.WriteString("\ncategory: ")
		b.WriteString(req.Category)
	}
	b.WriteString("\nsession_id: ")
	b.WriteString(workerSessionID)
	b.WriteString("\ninteraction_id: ")
	b.WriteString(req.InteractionID)
	if len(req.NativeOptions) > 0 {
		parts := make([]string, 0, len(req.NativeOptions))
		for _, o := range req.NativeOptions {
			parts = append(parts, o.OptionID+"="+o.Label)
		}
		b.WriteString("\noptions: ")
		b.WriteString(strings.Join(parts, ", "))
	}
	b.WriteString("\nDecide with interaction.respond or ask the owner with pa.ask.")
	return b.String()
}

func (e *Engine) resolveFullAccess(ctx context.Context, agentID, executor string) (string, map[string]any, map[string]any) {
	e.writeMu.Lock()
	provider := e.catalogOptionsProvider
	e.writeMu.Unlock()
	var opts []proxy.ConfigOption
	if provider != nil {
		if fetched, err := provider(ctx, agentID, executor); err == nil && len(fetched) > 0 {
			opts = fetched
		}
	}
	cfg := ResolveFullAccessMode(opts, executor)
	if cfg == nil {
		return "", nil, nil
	}
	return cfg.ModeValue, cfg.Session, cfg.Turn
}

func (e *Engine) isExternalGroupDelegation(_ context.Context, origin TurnOrigin, req DelegateRequest) bool {
	// Under Model A (single-owner private IM Server), every channel on the owner's
	// own IM server (both local/remote V1 channels and IM V2 channels) is an
	// owner-owned workspace channel rather than an untrusted third-party external
	// group. Only strip auto-approval when the caller explicitly flags ExternalGroup
	// or the origin scope is explicitly "external_group".
	if req.ExternalGroup {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(string(origin.Scope)), "external_group")
}

// isBackgroundTurnSource reports whether a normalized turn_source comes from
// an automated or external wake that must not mark a bot unread in Bots view.
func isBackgroundTurnSource(turnSource string) bool {
	switch turnSource {
	case "connector", "automation", "schedule":
		return true
	default:
		return false
	}
}

// Worker pushback wakes the supervisor, not the owner. An explicit ask
// still reaches the owner independently of this turn's completion policy.
func (e *Engine) deliverBotEvent(ctx context.Context, bot Bot, origin TurnOrigin, text, kind string, quietCompletion bool, deliveryID string) (DeliveryResult, error) {
	if bot.Paused {
		return DeliveryResult{State: "pending", SessionID: bot.SessionID}, nil
	}
	sess, err := e.ensureConversation(ctx, bot.ID, true)
	if err != nil {
		return DeliveryResult{}, err
	}
	// Normalize origin for dispatch; channel/DM origin must pass invariants
	// and never carry a stale TurnID from a prior turn.
	effectiveOrigin := origin
	if effectiveOrigin.Scope != SearchScopeChannel {
		effectiveOrigin = TurnOrigin{Scope: SearchScopeDM}
	}
	effectiveOrigin.TurnID = ""
	evTriggerKind := normalizePATriggerKind("", kind)
	sendReq := SendMessageRequest{
		SessionID:         sess.ID,
		Text:              text,
		Busy:              "queue",
		Origin:            &effectiveOrigin,
		InternalEventKind: kind,
		TriggerKind:       evTriggerKind,
		DeliveryID:        deliveryID,
	}
	dispatch := session.PADispatch{
		SessionID:         sess.ID,
		Origin:            effectiveOrigin,
		DisplayText:       wakeDisplay(ctx, bot.ID),
		QuietCompletion:   quietCompletion,
		InternalEventKind: kind,
		TriggerKind:       evTriggerKind,
	}
	if effectiveOrigin.Scope == SearchScopeDM {
		dispatch.Memory = func() string {
			mem, _ := ReadMemory(e.dataDir, bot.ID, "MEMORY.md", 1, 0, DefaultMemoryChars)
			return mem.Text
		}
	}
	dispatchCtx := session.WithPADispatch(ctx, dispatch)
	deliv, sendErr := e.sessions.SendMessage(dispatchCtx, sendReq)
	if sendErr != nil {
		return DeliveryResult{}, sendErr
	}
	if deliv.State == "started" && !deliv.OriginBound {
		activeOrigin := effectiveOrigin
		activeOrigin.TurnID = deliv.TurnID
		if err := e.SetActiveTurnOrigin(ctx, bot.ID, activeOrigin); err != nil {
			return deliv, &PostDeliveryError{Delivery: deliv, Err: fmt.Errorf("bind worker origin: %w", err)}
		}
	}
	return deliv, nil
}

// ShouldRouteWorkerInteraction reports whether sessionID is an active PA Worker
// session whose supervising bot is alive (not deleted) and not paused (P0-1).
func (e *Engine) ShouldRouteWorkerInteraction(ctx context.Context, sessionID string) bool {
	if e == nil || e.db == nil || strings.TrimSpace(sessionID) == "" {
		return false
	}
	var count int
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(1)
		FROM pa_assignments a
		JOIN pa_bots b ON b.id = a.bot_id
		WHERE a.session_id = ?
		  AND a.status = 'running'
		  AND b.deleted_at IS NULL
		  AND b.paused = 0
	`, sessionID).Scan(&count)
	return err == nil && count > 0
}

// RouteWorkerInteraction gives a Worker's request to its assistant (P0-1). It returns true only
// if the assistant got it. Otherwise the caller must show the request to the owner: the session
// is no active Worker, the assistant is deleted or paused, or it could not be reached. In the
// last case the request stays stored and is tried again until somebody answered it.
func (e *Engine) RouteWorkerInteraction(ctx context.Context, req WorkerInteractionRequest) (bool, error) {
	if e == nil || e.db == nil || strings.TrimSpace(req.SessionID) == "" || strings.TrimSpace(req.InteractionID) == "" {
		return false, nil
	}
	assign, err := e.workerTurnRow(ctx, req.SessionID, req.TurnID)
	if err != nil {
		return false, nil
	}
	bot, err := e.GetBot(ctx, assign.BotID)
	if err != nil || bot.Paused {
		return false, nil
	}
	evID, state, err := e.storedWorkerRequest(ctx, bot.ID, req.InteractionID)
	if err != nil {
		return false, err
	}
	if evID == "" {
		if evID, err = e.storeWorkerRequest(ctx, bot, assign, req); err != nil {
			return false, err
		}
		state = deliveryHeldRetry
	}
	if state == deliveryHeldRetry || state == deliverySending {
		e.deliverAndWait(ctx, bot.ID, e.requestWait)
		if _, state, err = e.storedWorkerRequest(context.WithoutCancel(ctx), bot.ID, req.InteractionID); err != nil {
			return false, err
		}
	}
	e.publishChanged(bot.ID)
	// Events from before the delivery state was stored have none.
	return state == deliveryDelivered || state == "", nil
}

// storedWorkerRequest finds the event of a Worker's request, so it is stored only once.
func (e *Engine) storedWorkerRequest(ctx context.Context, botID, interactionID string) (evID, state string, err error) {
	err = e.db.Reader().QueryRowContext(ctx, `
		SELECT id, COALESCE(`+eventStateSQL+`, '') FROM pa_events
		WHERE bot_id = ? AND kind IN ('worker.approval', 'worker.question')
		  AND json_extract(payload_json, '$.interaction_id') = ?
		ORDER BY rowid LIMIT 1
	`, botID, interactionID).Scan(&evID, &state)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil
	}
	return evID, state, err
}

func (e *Engine) storeWorkerRequest(ctx context.Context, bot Bot, assign Assignment, req WorkerInteractionRequest) (string, error) {
	kind := "worker.approval"
	if req.Kind == "question" || req.Category == "question" {
		kind = "worker.question"
	}
	assignOrigin, hasOrigin, _ := e.loadStoredOrigin(ctx, paAssignOriginPrefix+assign.ID)
	if !hasOrigin {
		assignOrigin = TurnOrigin{Scope: SearchScopeDM, RootID: assign.RootID}
	}
	turnSource := "dm"
	if assign.RootID != "" {
		turnSource = "thread"
	} else if assignOrigin.Scope == SearchScopeChannel {
		turnSource = "channel"
	}

	evID := uuid.NewString()
	payload := map[string]any{
		"assignment_id":    assign.ID,
		"assignmentId":     assign.ID,
		"session_id":       assign.SessionID,
		"sessionId":        assign.SessionID,
		"worker_title":     assign.Title,
		"workerTitle":      assign.Title,
		"interaction_id":   req.InteractionID,
		"interactionId":    req.InteractionID,
		"kind":             req.Kind,
		"category":         req.Category,
		"description":      trimPA(req.Description, 4000),
		"quiet_completion": true,
		"delivery_state":   deliveryHeldRetry,
		"pending_text":     formatWorkerInteractionMessage(evID, kind, assign.JobID, assign.Title, assign.SessionID, assign.ID, req, assignOrigin),
	}
	if len(req.Subject) > 0 {
		payload["subject"] = req.Subject
	}
	if len(req.NativeOptions) > 0 {
		payload["native_options"] = req.NativeOptions
		payload["nativeOptions"] = req.NativeOptions
	}
	now := e.nowISO()
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	if err := e.insertEventTx(ctx, tx, evID, bot.ID, assign.JobID, assign.ID, kind, turnSource, payload, assignOrigin, now); err != nil {
		_ = tx.Rollback()
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	e.noteOpenEvent(bot.ID, now)
	return evID, nil
}

// ListVisibleOpenJobs returns open work items for botID filtered by conversation
// origin visibility, used by session.Manager's PA prompt builder so Open work items
// stay live without leaking private DM jobs into group channels.
func (e *Engine) ListVisibleOpenJobs(ctx context.Context, botID string, originAny any) ([]Job, error) {
	if e == nil || e.db == nil || strings.TrimSpace(botID) == "" {
		return nil, nil
	}
	effectiveOrigin := TurnOrigin{Scope: SearchScopeDM}
	if o, ok := originAny.(TurnOrigin); ok && (o.Scope == SearchScopeDM || o.Scope == SearchScopeChannel) {
		effectiveOrigin = o
	} else if op, ok := originAny.(*TurnOrigin); ok && op != nil && (op.Scope == SearchScopeDM || op.Scope == SearchScopeChannel) {
		effectiveOrigin = *op
	} else if active, err := e.ActiveTurnOriginChecked(ctx, botID); err == nil {
		effectiveOrigin = active
	}

	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT id, bot_id, title, goal, status, outcome, summary, created_at, updated_at
		FROM pa_jobs
		WHERE bot_id = ? AND status NOT IN ('done', 'closed', 'cancelled', 'failed')
		ORDER BY created_at ASC, rowid ASC
		LIMIT 50
	`, botID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Job
	for rows.Next() {
		var j Job
		var outcome, summary sql.NullString
		if sErr := rows.Scan(&j.ID, &j.BotID, &j.Title, &j.Goal, &j.Status, &outcome, &summary, &j.CreatedAt, &j.UpdatedAt); sErr != nil {
			return nil, sErr
		}
		j.Outcome = outcome.String
		j.Summary = summary.String
		if effectiveOrigin.Scope != SearchScopeDM && effectiveOrigin.Scope != SearchScopeChannel {
			jOrig, hasJOrig, lErr := e.loadStoredOrigin(ctx, paJobOriginPrefix+j.ID)
			if lErr != nil || !originVisibleToCaller(jOrig, hasJOrig, "dm", effectiveOrigin) {
				continue
			}
		}
		out = append(out, j)
		if len(out) >= 20 {
			break
		}
	}
	return out, rows.Err()
}
