package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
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

var validEfforts = map[string]bool{
	"none":   true,
	"low":    true,
	"medium": true,
	"high":   true,
	"xhigh":  true,
	"max":    true,
}

// EngineOptions configures the PA / Bot Orchestration Engine.
type EngineOptions struct {
	DB                *sqlite.DB
	DataDir           string
	Bus               *bus.Bus
	Sessions          SessionDriver
	Channel           ChannelDriver
	DeadlineScheduler DeadlineScheduler
	AgentLister       func(ctx context.Context) ([]storage.UserAgentStatusWire, error)
	Clock             func() time.Time
}

type botLockEntry struct {
	mu   sync.Mutex
	refs int
}

// Engine owns Layer-2 PA bots, work items, worker delegations, asks, jailed memory,
// active turn origin enforcement, and per-bot FIFO wakeups.
type Engine struct {
	db                *sqlite.DB
	dataDir           string
	bus               *bus.Bus
	sessions          SessionDriver
	channel           ChannelDriver
	unifiedIM         UnifiedIMBridge
	deadlineScheduler DeadlineScheduler
	agentLister       func(ctx context.Context) ([]storage.UserAgentStatusWire, error)
	clock             func() time.Time

	writeMu      sync.Mutex
	localGroupMu sync.Mutex
	onBotDeleted []func(ctx context.Context, botID string) error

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
	return &Engine{
		db:                opts.DB,
		dataDir:           opts.DataDir,
		bus:               opts.Bus,
		sessions:          sessions,
		channel:           opts.Channel,
		deadlineScheduler: opts.DeadlineScheduler,
		agentLister:       opts.AgentLister,
		clock:             clk,
		botLocks:          make(map[string]*botLockEntry),
	}, nil
}

// SetAgentLister attaches a live hydrated agent lister (e.g. session.Manager.ListHydratedAgents).
func (e *Engine) SetAgentLister(fn func(ctx context.Context) ([]storage.UserAgentStatusWire, error)) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.agentLister = fn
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

func (e *Engine) publishChanged(botID string) {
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

// ActiveTurnOrigin returns the trusted active dispatch origin for a bot, failing CLOSED
// (empty/untrusted Scope) if persisted origin state is unreadable or malformed (P0-1).
func (e *Engine) ActiveTurnOrigin(ctx context.Context, botID string) TurnOrigin {
	origin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return TurnOrigin{Scope: ""}
	}
	return origin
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

// originVisibleToCaller enforces strict conversation/channel isolation (P0-9):
// DM callers can view all bot records; channel callers MUST have exact trusted
// channel_id AND epoch provenance and exact matching root_id — failing closed
// whenever channel_id, epoch, or root provenance is missing or mismatched!
func originVisibleToCaller(rec TurnOrigin, hasRec bool, fallbackTurnSource string, caller TurnOrigin) bool {
	if caller.Scope == SearchScopeDM {
		return true
	}
	if caller.Scope != SearchScopeChannel {
		return false // fail closed on invalid/untrusted caller scope
	}
	if !hasRec || rec.Scope != SearchScopeChannel {
		return false
	}
	// P0-9: Fail closed when channel_id or epoch is missing on EITHER caller or record!
	if caller.ChannelID == "" || rec.ChannelID == "" || rec.ChannelID != caller.ChannelID {
		return false
	}
	if caller.Epoch == "" || rec.Epoch == "" || rec.Epoch != caller.Epoch {
		return false
	}
	// R15-P0-1: Enforce exact membership_generation boundary matching TS pa/engine.ts:1755!
	if rec.MembershipGeneration != caller.MembershipGeneration {
		return false
	}
	// Exact root_id isolation: thread-scoped records are invisible to non-matching roots or rootless callers,
	// and channel-root records must match exact root_id.
	if rec.RootID != caller.RootID {
		return false
	}
	_ = fallbackTurnSource
	return true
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
	return PASettings{WorkerStallMinutes: mins}, nil
}

// UpdateSettings updates global PA settings.
func (e *Engine) UpdateSettings(ctx context.Context, s PASettings) (PASettings, error) {
	if s.WorkerStallMinutes < 1 || s.WorkerStallMinutes > 1440 {
		return PASettings{}, fmt.Errorf("%w: workerStallMinutes must be between 1 and 1440", ErrInvalidArgument)
	}
	if err := e.db.Settings().SetRaw(ctx, paSettingsStallKey, strconv.Itoa(s.WorkerStallMinutes)); err != nil {
		return PASettings{}, err
	}
	return s, nil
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

	var agentID string
	var executor string
	if strings.TrimSpace(req.AgentID) != "" {
		ag, err := e.db.Agents().Get(ctx, strings.TrimSpace(req.AgentID))
		if err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return Bot{}, fmt.Errorf("%w: agent %q not found", ErrNotFound, req.AgentID)
			}
			return Bot{}, err
		}
		agentID = ag.ID
		executor = ag.Executor
	}

	if _, err := EnsureMemoryDir(e.dataDir, botID); err != nil {
		return Bot{}, err
	}

	var lookJSON sql.NullString
	if req.Look != nil {
		b, err := json.Marshal(req.Look)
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

	sessReq := CreateSessionRequest{
		WorkspaceID:        req.WorkspaceID,
		AgentID:            agentID,
		Executor:           executor,
		Name:               name,
		SessionType:        "manager",
		ApprovalMode:       "ask",
		CreatedByActorKind: "internal_session",
		CreatedByActorID:   "bot:" + botID,
	}

	// R13-P1-3: Create primary session and pa_bots row atomically in ONE SQLite transaction
	// so any failure or ignored INSERT rolls back the session too (zero orphan sessions)!
	if txCreator, ok := e.sessions.(txSessionCreator); ok {
		e.writeMu.Lock()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			e.writeMu.Unlock()
			return Bot{}, txErr
		}
		sess, err := txCreator.CreateSessionTx(ctx, tx, sessReq)
		if err == nil {
			var insRes sql.Result
			insRes, err = tx.ExecContext(ctx, `
				INSERT INTO pa_bots (
					id, name, agent_id, session_id, look_json, instructions, paused,
					allow_external_channels, mcp_opt_outs_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
			`, botID, name, nullString(agentID), sess.ID, lookJSON, req.Instructions,
				boolToInt(req.AllowExternalChannels), string(optOutsJSON), now, now)
			if err == nil {
				if n, raErr := insRes.RowsAffected(); raErr != nil || n != 1 {
					err = fmt.Errorf("failed to create bot %q (affected=%d)", botID, n)
				}
			}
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
	} else {
		sess, err := e.sessions.CreateSession(ctx, sessReq)
		if err != nil {
			return Bot{}, err
		}
		e.writeMu.Lock()
		insRes, err := e.db.Writer().ExecContext(ctx, `
			INSERT INTO pa_bots (
				id, name, agent_id, session_id, look_json, instructions, paused,
				allow_external_channels, mcp_opt_outs_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
		`, botID, name, nullString(agentID), sess.ID, lookJSON, req.Instructions,
			boolToInt(req.AllowExternalChannels), string(optOutsJSON), now, now)
		e.writeMu.Unlock()
		if err != nil {
			return Bot{}, err
		}
		if n, raErr := insRes.RowsAffected(); raErr != nil || n != 1 {
			return Bot{}, fmt.Errorf("failed to create bot %q (affected=%d)", botID, n)
		}
	}

	e.publishChanged(botID)
	return e.GetBot(ctx, botID)
}

// GetBot fetches an active (non-deleted) bot by ID.
func (e *Engine) GetBot(ctx context.Context, botID string) (Bot, error) {
	row := e.db.Reader().QueryRowContext(ctx, botSelectSQL+` WHERE id = ? AND deleted_at IS NULL`, botID)
	b, err := scanBot(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Bot{}, ErrNotFound
	}
	return b, err
}

// GetBotBySessionID looks up an active bot by its primary session_id.
func (e *Engine) GetBotBySessionID(ctx context.Context, sessionID string) (Bot, error) {
	if strings.TrimSpace(sessionID) == "" {
		return Bot{}, ErrNotFound
	}
	row := e.db.Reader().QueryRowContext(ctx, botSelectSQL+` WHERE session_id = ? AND deleted_at IS NULL`, sessionID)
	b, err := scanBot(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Bot{}, ErrNotFound
	}
	return b, err
}

// ListBots returns all active (non-deleted) bots ordered by creation time.
func (e *Engine) ListBots(ctx context.Context) ([]Bot, error) {
	rows, err := e.db.Reader().QueryContext(ctx, botSelectSQL+` WHERE deleted_at IS NULL ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Bot{}
	for rows.Next() {
		b, err := scanBot(rows)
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
	if req.Name != nil {
		n := strings.TrimSpace(*req.Name)
		if n == "" || len(n) > 120 {
			return Bot{}, fmt.Errorf("%w: bot name must be 1..120 chars", ErrInvalidArgument)
		}
		bot.Name = n
	}
	if req.AgentID != nil {
		aid := strings.TrimSpace(*req.AgentID)
		if aid != "" {
			if _, err := e.db.Agents().Get(ctx, aid); err != nil {
				if errors.Is(err, storage.ErrNotFound) {
					return Bot{}, fmt.Errorf("%w: agent %q not found", ErrNotFound, aid)
				}
				return Bot{}, err
			}
		}
		bot.AgentID = aid
	}
	if req.Look != nil {
		bot.Look = req.Look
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

	e.writeMu.Lock()
	res, err := e.db.Writer().ExecContext(ctx, `
		UPDATE pa_bots
		SET name = ?, agent_id = ?, look_json = ?, instructions = ?, paused = ?,
			allow_external_channels = ?, mcp_opt_outs_json = ?, updated_at = ?
		WHERE id = ? AND deleted_at IS NULL
	`, bot.Name, nullString(bot.AgentID), lookJSON, bot.Instructions,
		boolToInt(bot.Paused), boolToInt(bot.AllowExternalChannels),
		string(optOutsJSON), now, botID)
	e.writeMu.Unlock()
	if err != nil {
		return Bot{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Bot{}, ErrNotFound
	}
	e.publishChanged(botID)
	return e.GetBot(ctx, botID)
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
	e.writeMu.Lock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		e.writeMu.Unlock()
		return err
	}
	res, err := tx.ExecContext(ctx, `
		UPDATE pa_bots SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL
	`, now, now, botID)
	if err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return ErrNotFound
	}
	// Atomically revoke ALL active connector bindings belonging to the deleted bot and verify
	// expected RowsAffected + zero remaining unrevoked bindings before commit (P1-9, R13-P1-5).
	var activeConns int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM pa_connectors WHERE bot_id = ? AND revoked_at IS NULL
	`, botID).Scan(&activeConns); err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return err
	}
	if activeConns > 0 {
		cRes, err := tx.ExecContext(ctx, `
			UPDATE pa_connectors SET revoked_at = ?, updated_at = ? WHERE bot_id = ? AND revoked_at IS NULL
		`, now, now, botID)
		if err != nil {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return err
		}
		if n, raErr := cRes.RowsAffected(); raErr != nil || n != int64(activeConns) {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return fmt.Errorf("failed to revoke active connectors for bot %q (expected=%d affected=%d)", botID, activeConns, n)
		}
		var stillActive int
		if err := tx.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM pa_connectors WHERE bot_id = ? AND revoked_at IS NULL
		`, botID).Scan(&stillActive); err != nil || stillActive != 0 {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return fmt.Errorf("unrevoked connectors remain for deleted bot %q (remaining=%d)", botID, stillActive)
		}
	}
	if err := tx.Commit(); err != nil {
		e.writeMu.Unlock()
		return err
	}
	hooks := append([]func(context.Context, string) error{}, e.onBotDeleted...)
	e.writeMu.Unlock()

	for _, fn := range hooks {
		_ = fn(ctx, botID)
	}
	e.publishChanged(botID)
	return nil
}

// EnsureConversation ensures the bot has an active primary session and memory directory.
func (e *Engine) EnsureConversation(ctx context.Context, botID string) (storage.Session, error) {
	unlock := e.lockBot(botID)
	defer unlock()

	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return storage.Session{}, err
	}
	if _, err := EnsureMemoryDir(e.dataDir, botID); err != nil {
		return storage.Session{}, err
	}
	if bot.SessionID != "" {
		if s, err := e.sessions.GetSession(ctx, bot.SessionID); err == nil {
			return s, nil
		}
	}

	var executor string
	if bot.AgentID != "" {
		if ag, err := e.db.Agents().Get(ctx, bot.AgentID); err == nil {
			executor = ag.Executor
		}
	}
	sessReq := CreateSessionRequest{
		AgentID:            bot.AgentID,
		Executor:           executor,
		Name:               bot.Name,
		SessionType:        "manager",
		ApprovalMode:       "ask",
		CreatedByActorKind: "internal_session",
		CreatedByActorID:   "bot:" + bot.ID,
	}
	prevSessionID := bot.SessionID
	now := e.nowISO()
	var sess storage.Session
	// R13-P1-3 & R14-P1-2: Wrap session creation and CAS-guarded pa_bots session binding atomically
	// in ONE SQLite tx! On CAS miss (another concurrent Engine already bound a session), roll back
	// the newly inserted session (zero orphans!) and return the winning bound session.
	if txCreator, ok := e.sessions.(txSessionCreator); ok {
		e.writeMu.Lock()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			e.writeMu.Unlock()
			return storage.Session{}, txErr
		}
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
		e.writeMu.Unlock()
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
		e.writeMu.Lock()
		updRes, err := e.db.Writer().ExecContext(ctx, `
			UPDATE pa_bots SET session_id = ?, updated_at = ?
			WHERE id = ? AND deleted_at IS NULL AND COALESCE(session_id, '') = ?
		`, sess.ID, now, botID, prevSessionID)
		e.writeMu.Unlock()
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

	sess, err := e.EnsureConversation(ctx, botID)
	if err != nil {
		return DeliveryResult{}, err
	}
	busyPolicy := strings.TrimSpace(req.Busy)
	steerWithFallback := false
	switch busyPolicy {
	case "queue", "steer", "fail":
		// Use as requested.
	case "", "steer_or_queue":
		busyPolicy = "steer"
		steerWithFallback = true
	default:
		return DeliveryResult{}, fmt.Errorf("%w: unsupported busy policy %q", ErrInvalidArgument, req.Busy)
	}
	sendReq := SendMessageRequest{
		SessionID:        sess.ID,
		Text:             text,
		Busy:             busyPolicy,
		Items:            req.Items,
		ContextItems:     req.ContextItems,
		ComposerDocument: req.ComposerDocument,
		Origin:           &origin,
		DeliveryID:       strings.TrimSpace(req.DeliveryID),
	}
	if req.VerifyActiveChannelOrigin && origin.Scope == SearchScopeChannel {
		origCopy := origin
		sendReq.RequiredBotID = botID
		sendReq.RequiredChannelOrigin = &origCopy
	}
	dispatch := session.PADispatch{SessionID: sess.ID, Origin: origin, CanSteer: func(ctx context.Context, turnID string) bool {
		active, running, err := e.ActiveRunningTurnOrigin(ctx, botID)
		if err != nil || !running || active.TurnID != turnID {
			return false
		}
		active.TurnID = ""
		return active == origin
	}}
	if origin.Scope == SearchScopeDM && turnSource == "dm" {
		if mem, err := ReadMemory(e.dataDir, botID, "MEMORY.md", 1, 0, 8192); err == nil {
			dispatch.Memory = mem.Text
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
	// Bind trusted active turn origin immediately when this message starts/steers the active turn (P0-1, P1-7).
	if deliv.State == "started" || deliv.State == "steered" {
		activeOrigin := origin
		activeOrigin.TurnID = deliv.TurnID
		if err := e.SetActiveTurnOrigin(ctx, botID, activeOrigin); err != nil {
			return deliv, &PostDeliveryError{Delivery: deliv, Err: fmt.Errorf("bind active turn origin: %w", err)}
		}
	}
	payload := map[string]any{
		"text":        text,
		"delivery_id": deliv.DeliveryID,
	}
	// P1-4: Persist actual turn_id when created immediately so channel/locate resolves by turnId!
	if deliv.TurnID != "" {
		payload["turn_id"] = deliv.TurnID
	}
	if deliv.QueueID != "" {
		payload["queue_id"] = deliv.QueueID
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
	// P1-4 (R5): Check pa_events + origin persistence error; never return (deliv, nil) without lookup linkage!
	payload["state"] = deliv.State
	if req.Key != "" {
		payload["client_key"] = req.Key
	}
	now := e.nowISO()
	eventID, evErr := e.recordEventAt(ctx, botID, "", "", "bot.message", turnSource, payload, origin, now)
	if evErr != nil {
		return deliv, &PostDeliveryError{Delivery: deliv, Err: fmt.Errorf("record bot.message event linkage: %w", evErr)}
	}
	raw, _ := json.Marshal(payload)
	deliv.Event = &PAEvent{ID: eventID, BotID: botID, Kind: "bot.message", TurnSource: turnSource, Payload: raw, CreatedAt: now}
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

// OpenWork opens a new Work Item (pa.work) under the bot's active turn origin.
func (e *Engine) OpenWork(ctx context.Context, botID, title, goal string) (Job, error) {
	return e.OpenWorkWithOrigin(ctx, botID, title, goal, nil)
}

// OpenWorkWithOrigin opens a new Work Item (pa.work) and atomically records its trusted
// conversation origin combining active turn origin and caller credential origin (P0-9).
func (e *Engine) OpenWorkWithOrigin(ctx context.Context, botID, title, goal string, callerOrigin *TurnOrigin) (Job, error) {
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
	title = strings.TrimSpace(title)
	if title == "" || len(title) > 256 {
		return Job{}, fmt.Errorf("%w: title must be 1..256 chars", ErrInvalidArgument)
	}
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

	// R13-P1-4: Execute job INSERT, origin INSERT, and work.opened pa_events INSERT atomically in ONE tx!
	e.writeMu.Lock()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		e.writeMu.Unlock()
		return Job{}, txErr
	}
	jInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO pa_jobs (id, bot_id, title, goal, status, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'open', ?, ?)
	`, jobID, botID, title, strings.TrimSpace(goal), now, now)
	if err == nil {
		if n, raErr := jInsRes.RowsAffected(); raErr != nil || n != 1 {
			err = fmt.Errorf("failed to insert pa_jobs row (affected=%d)", n)
		}
	}
	if err == nil {
		err = saveOriginTx(ctx, tx, paJobOriginPrefix+jobID, origin)
	}
	if err == nil {
		_, err = e.recordEventWithOriginTx(ctx, tx, botID, jobID, "", "work.opened", turnSource, map[string]any{
			"job_id": jobID,
			"title":  title,
			"goal":   strings.TrimSpace(goal),
		}, origin, now)
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	e.writeMu.Unlock()
	if err != nil {
		return Job{}, err
	}

	e.publishChanged(botID)
	return e.getJob(ctx, botID, jobID)
}

// FinishWork closes an open Work Item (pa.finish) under the bot's active turn origin.
func (e *Engine) FinishWork(ctx context.Context, botID, jobID, summary, outcome string) (Job, error) {
	return e.FinishWorkWithOrigin(ctx, botID, jobID, summary, outcome, nil)
}

// FinishWorkWithOrigin closes an open Work Item (pa.finish) using transactional CAS (RowsAffected == 1),
// applying conversation visibility filtering BEFORE implicit open-job selection AND before explicit
// job mutation so channel callers can NEVER auto-finish or close hidden DM jobs (Add-P0-2, P1-8, P1-12).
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

	targetID := strings.TrimSpace(jobID)
	now := e.nowISO()

	e.writeMu.Lock()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		e.writeMu.Unlock()
		return Job{}, txErr
	}
	if targetID == "" {
		rows, qErr := tx.QueryContext(ctx, `SELECT id FROM pa_jobs WHERE bot_id = ? AND status = 'open' ORDER BY created_at DESC`, botID)
		if qErr != nil {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return Job{}, qErr
		}
		var allOpenIDs []string
		for rows.Next() {
			var id string
			if sErr := rows.Scan(&id); sErr == nil {
				allOpenIDs = append(allOpenIDs, id)
			}
		}
		_ = rows.Close()
		// Add-P0-2: Filter open jobs by caller conversation visibility BEFORE implicit selection!
		var visibleOpenIDs []string
		for _, id := range allOpenIDs {
			jOrig, hasJOrig, lErr := loadOriginTx(ctx, tx, paJobOriginPrefix+id)
			if lErr != nil {
				_ = tx.Rollback()
				e.writeMu.Unlock()
				return Job{}, lErr
			}
			if originVisibleToCaller(jOrig, hasJOrig, "dm", origin) {
				visibleOpenIDs = append(visibleOpenIDs, id)
			}
		}
		if len(visibleOpenIDs) == 0 {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return Job{}, fmt.Errorf("%w: no visible open work item for conversation", ErrNotFound)
		}
		if len(visibleOpenIDs) > 1 {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return Job{}, fmt.Errorf("%w: multiple open work items (%d); specify job_id explicitly", ErrConflict, len(visibleOpenIDs))
		}
		targetID = visibleOpenIDs[0]
	}

	var curStatus string
	if sErr := tx.QueryRowContext(ctx, `SELECT status FROM pa_jobs WHERE id = ? AND bot_id = ?`, targetID, botID).Scan(&curStatus); errors.Is(sErr, sql.ErrNoRows) {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, ErrNotFound
	} else if sErr != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, sErr
	}
	// Add-P0-2: Enforce conversation visibility on explicit job_id mutations too!
	jOrig, hasJOrig, lErr := loadOriginTx(ctx, tx, paJobOriginPrefix+targetID)
	if lErr != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, lErr
	}
	if !originVisibleToCaller(jOrig, hasJOrig, "dm", origin) {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, fmt.Errorf("%w: work item %q is not accessible from current conversation origin", ErrPermissionDenied, targetID)
	}
	if curStatus != "open" {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, fmt.Errorf("%w: work item %q is already %s", ErrConflict, targetID, curStatus)
	}

	res, err := tx.ExecContext(ctx, `
		UPDATE pa_jobs SET status = 'done', outcome = ?, summary = ?, updated_at = ?
		WHERE id = ? AND bot_id = ? AND status = 'open'
	`, outcome, summary, now, targetID, botID)
	if err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, err
	}
	affected, raErr := res.RowsAffected()
	if raErr != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, raErr
	}
	if affected != 1 {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, fmt.Errorf("%w: work item %q was concurrently modified", ErrConflict, targetID)
	}
	turnSource := "dm"
	if origin.Scope == SearchScopeChannel {
		turnSource = "channel"
	}
	if _, evErr := e.recordEventWithOriginTx(ctx, tx, botID, targetID, "", "work.finished", turnSource, map[string]any{
		"job_id":  targetID,
		"outcome": outcome,
		"summary": summary,
	}, origin, now); evErr != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Job{}, evErr
	}
	if err := tx.Commit(); err != nil {
		e.writeMu.Unlock()
		return Job{}, err
	}
	e.writeMu.Unlock()

	e.publishChanged(botID)
	return e.getJob(ctx, botID, targetID)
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

func pickCatalogEffort(advertised []string, desired string) (string, bool) {
	if len(advertised) == 0 {
		return desired, true
	}
	for _, ef := range advertised {
		if ef == desired {
			return desired, true
		}
	}
	// Rank efforts so a low-only catalog picks "low" instead of unsupported "high" (P1-7).
	rank := map[string]int{"none": 0, "low": 1, "medium": 2, "high": 3, "xhigh": 4, "max": 5}
	desiredRank := rank[desired]
	bestBelow := ""
	bestBelowRank := -1
	bestAny := ""
	bestAnyRank := 99
	for _, ef := range advertised {
		if !validEfforts[ef] {
			continue
		}
		r := rank[ef]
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
	if len(requiredCaps) > 0 {
		capSet := map[string]bool{}
		for _, c := range meta.Capabilities {
			capSet[c] = true
		}
		for _, reqCap := range requiredCaps {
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
		if !validEfforts[effort] {
			return "", "", fmt.Errorf("%w: unsupported thinking effort %q", ErrInvalidArgument, effort)
		}
		if len(advertisedEfforts) > 0 {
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
	switch req.Difficulty {
	case "simple", "standard", "complex":
	default:
		return nil, fmt.Errorf("%w: difficulty must be simple, standard, or complex", ErrInvalidArgument)
	}

	defaultEffort := map[string]string{
		"simple":   "low",
		"standard": "medium",
		"complex":  "high",
	}[req.Difficulty]

	agents, err := e.db.Agents().List(ctx)
	if err != nil {
		return nil, err
	}

	lockedAgentID := strings.TrimSpace(req.AgentID)
	lockedModel := strings.TrimSpace(req.Model)
	lockedEffort := strings.TrimSpace(req.Effort)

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
		reasons := []string{"exact_owner_agent_lock"}
		if lockedModel != "" {
			reasons = append(reasons, "exact_owner_model_lock")
		}
		if lockedEffort != "" {
			reasons = append(reasons, "exact_owner_effort_lock")
		}
		return []RouteCandidate{{
			AgentID:   matched.ID,
			AgentName: matched.Name,
			Model:     model,
			Effort:    effort,
			Reasons:   reasons,
		}}, nil
	}

	if lockedEffort != "" && !validEfforts[lockedEffort] {
		return nil, fmt.Errorf("%w: unsupported thinking effort %q", ErrInvalidArgument, lockedEffort)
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
		reasons := []string{"enabled_agent", "difficulty:" + req.Difficulty}
		if lockedModel != "" {
			reasons = append(reasons, "exact_owner_model_lock")
		}
		if lockedEffort != "" {
			reasons = append(reasons, "exact_owner_effort_lock")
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
	return candidates, nil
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
	// P0-9: In channel scope, require trusted channel+epoch provenance and forbid overriding root_id!
	if origin.Scope == SearchScopeChannel {
		if origin.ChannelID == "" || origin.Epoch == "" {
			return DelegateResult{}, fmt.Errorf("%w: channel delegation requires trusted channel_id and epoch provenance", ErrPermissionDenied)
		}
		if reqRootID != "" && reqRootID != origin.RootID {
			return DelegateResult{}, fmt.Errorf("%w: channel delegation cannot override root_id %q with %q", ErrPermissionDenied, origin.RootID, reqRootID)
		}
	}
	if req.JobID != "" {
		if _, err := e.getJob(ctx, botID, req.JobID); err != nil {
			return DelegateResult{}, err
		}
		// Enforce conversation ownership on linked job_id (P0-9).
		jobOrigin, hasJobOrigin, jErr := e.loadStoredOrigin(ctx, paJobOriginPrefix+req.JobID)
		if jErr != nil || !originVisibleToCaller(jobOrigin, hasJobOrigin, "dm", origin) {
			return DelegateResult{}, fmt.Errorf("%w: job_id %q is not accessible from current conversation origin", ErrPermissionDenied, req.JobID)
		}
	}

	candidates, err := e.SelectRoutes(ctx, botID, req.RouteRequest)
	if err != nil {
		return DelegateResult{}, err
	}
	chosen := candidates[0]

	if req.AgentID != "" && chosen.AgentID != strings.TrimSpace(req.AgentID) {
		return DelegateResult{}, fmt.Errorf("%w: owner agent lock mismatch", ErrConflict)
	}
	if req.Model != "" && chosen.Model != strings.TrimSpace(req.Model) {
		return DelegateResult{}, fmt.Errorf("%w: owner model lock mismatch", ErrConflict)
	}
	if req.Effort != "" && chosen.Effort != strings.TrimSpace(req.Effort) {
		return DelegateResult{}, fmt.Errorf("%w: owner effort lock mismatch", ErrConflict)
	}

	// P1-7: Inherit bot's workspace strictly; reject unfiled bots with no workspace instead of falling back to ws-main!
	if bot.SessionID == "" {
		return DelegateResult{}, fmt.Errorf("%w: bot %q has no session/workspace to inherit", ErrConflict, bot.ID)
	}
	botSess, sErr := e.sessions.GetSession(ctx, bot.SessionID)
	if sErr != nil {
		return DelegateResult{}, fmt.Errorf("%w: failed to inherit workspace from bot session %q: %v", ErrConflict, bot.SessionID, sErr)
	}
	workspaceID := strings.TrimSpace(derefStr(botSess.WorkspaceID))
	if workspaceID == "" {
		return DelegateResult{}, fmt.Errorf("%w: unfiled bot session %q has no workspace to inherit", ErrConflict, bot.SessionID)
	}

	var executor string
	if ag, err := e.db.Agents().Get(ctx, chosen.AgentID); err == nil {
		executor = ag.Executor
	}

	assignOrigin := origin
	effectiveRootID := origin.RootID
	if origin.Scope == SearchScopeDM && reqRootID != "" {
		assignOrigin.RootID = reqRootID
		effectiveRootID = reqRootID
	}

	workerSessReq := CreateSessionRequest{
		WorkspaceID:        workspaceID,
		AgentID:            chosen.AgentID,
		Executor:           executor,
		Name:               title,
		SessionType:        "subtask",
		ApprovalMode:       "ask",
		Model:              chosen.Model,
		ThinkingEffort:     chosen.Effort,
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

	assignmentID := uuid.NewString()
	now := e.nowISO()
	var workerSess storage.Session

	// R13-P1-3: Create worker session AND pa_assignments + assign_origin atomically in ONE SQLite tx
	// so any lock mismatch, SQL error, or ignored INSERT rolls back the worker session too (zero orphan sessions)!
	if txCreator, ok := e.sessions.(txSessionCreator); ok {
		e.writeMu.Lock()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			e.writeMu.Unlock()
			return DelegateResult{}, txErr
		}
		workerSess, err = txCreator.CreateSessionTx(ctx, tx, workerSessReq)
		if err == nil {
			err = verifyWorkerLocks(workerSess)
		}
		if err == nil {
			var aInsRes sql.Result
			aInsRes, err = tx.ExecContext(ctx, `
				INSERT INTO pa_assignments (
					id, bot_id, job_id, session_id, root_id, title, spec, status, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)
			`, assignmentID, botID, nullString(req.JobID), workerSess.ID, nullString(effectiveRootID), title, spec, now, now)
			if err == nil {
				if n, raErr := aInsRes.RowsAffected(); raErr != nil || n != 1 {
					err = fmt.Errorf("failed to insert pa_assignments row (affected=%d)", n)
				}
			}
		}
		if err == nil {
			err = saveOriginTx(ctx, tx, paAssignOriginPrefix+assignmentID, assignOrigin)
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
		e.writeMu.Unlock()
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
		e.writeMu.Lock()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			e.writeMu.Unlock()
			return DelegateResult{}, txErr
		}
		aInsRes, err := tx.ExecContext(ctx, `
			INSERT INTO pa_assignments (
				id, bot_id, job_id, session_id, root_id, title, spec, status, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)
		`, assignmentID, botID, nullString(req.JobID), workerSess.ID, nullString(effectiveRootID), title, spec, now, now)
		if err == nil {
			if n, raErr := aInsRes.RowsAffected(); raErr != nil || n != 1 {
				err = fmt.Errorf("failed to insert pa_assignments row (affected=%d)", n)
			}
		}
		if err == nil {
			err = saveOriginTx(ctx, tx, paAssignOriginPrefix+assignmentID, assignOrigin)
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
		e.writeMu.Unlock()
		if err != nil {
			return DelegateResult{}, err
		}
	}

	prompt := fmt.Sprintf("[Supervised Gian Worker] %s\n\n%s", title, spec)
	deliv, err := e.sessions.SendMessage(ctx, SendMessageRequest{
		SessionID: workerSess.ID,
		Text:      prompt,
		Busy:      "queue",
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

	e.writeMu.Lock()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		e.writeMu.Unlock()
		return ProgressResult{}, txErr
	}
	var jobIDNull, rootIDNull sql.NullString
	var status string
	qErr := tx.QueryRowContext(ctx, `
		SELECT id, bot_id, job_id, root_id, status
		FROM pa_assignments WHERE session_id = ?
		ORDER BY created_at DESC LIMIT 1
	`, workerSessionID).Scan(&assignID, &botID, &jobIDNull, &rootIDNull, &status)
	if errors.Is(qErr, sql.ErrNoRows) {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return ProgressResult{}, ErrNotFound
	}
	if qErr != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return ProgressResult{}, qErr
	}
	if status != "running" {
		_ = tx.Rollback()
		e.writeMu.Unlock()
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
	e.writeMu.Unlock()
	if err != nil {
		return ProgressResult{}, err
	}

	e.publishChanged(botID)
	return ProgressResult{
		AssignmentID: assignID,
		EventID:      evID,
	}, nil
}

// CompleteAssignment marks a worker assignment completed/failed/cancelled using
// strict transactional CAS (WHERE id = ? AND status = 'running', RowsAffected == 1)
// so terminal states are NEVER overwritten, and stores the FULL lossless completion
// report in pa_events atomically in the same transaction (P1-8, P1-13).
func (e *Engine) CompleteAssignment(ctx context.Context, assignmentID, outcome, evidence string) (Assignment, string, error) {
	if outcome == "" {
		outcome = "completed"
	}
	if outcome != "completed" && outcome != "failed" && outcome != "cancelled" {
		return Assignment{}, "", fmt.Errorf("%w: invalid outcome %q", ErrInvalidArgument, outcome)
	}

	now := e.nowISO()
	evID := uuid.NewString()
	var botID string

	e.writeMu.Lock()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		e.writeMu.Unlock()
		return Assignment{}, "", txErr
	}
	var jobIDNull, rootIDNull sql.NullString
	var curStatus string
	qErr := tx.QueryRowContext(ctx, `
		SELECT bot_id, job_id, root_id, status FROM pa_assignments WHERE id = ?
	`, assignmentID).Scan(&botID, &jobIDNull, &rootIDNull, &curStatus)
	if errors.Is(qErr, sql.ErrNoRows) {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Assignment{}, "", ErrNotFound
	}
	if qErr != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Assignment{}, "", qErr
	}
	if curStatus != "running" {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Assignment{}, "", fmt.Errorf("%w: assignment %q is already terminal (%s)", ErrConflict, assignmentID, curStatus)
	}

	res, err := tx.ExecContext(ctx, `
		UPDATE pa_assignments SET status = ?, updated_at = ? WHERE id = ? AND status = 'running'
	`, outcome, now, assignmentID)
	if err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Assignment{}, "", err
	}
	affected, raErr := res.RowsAffected()
	if raErr != nil || affected != 1 {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return Assignment{}, "", fmt.Errorf("%w: assignment %q was concurrently completed", ErrConflict, assignmentID)
	}

	kind := "worker.completed"
	if outcome == "failed" {
		kind = "worker.failed"
	} else if outcome == "cancelled" {
		kind = "worker.cancelled"
	}
	var assignOrigin TurnOrigin
	hasOrigin := false
	var rawOrigin string
	if oErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, paAssignOriginPrefix+assignmentID).Scan(&rawOrigin); oErr == nil {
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
		"assignment_id": assignmentID,
		"outcome":       outcome,
		"evidence":      evidence,
	})
	evInsRes, err := tx.ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, evID, botID, jobIDNull, assignmentID, kind, turnSource, string(payloadBytes), now)
	if err == nil {
		if n, raErr := evInsRes.RowsAffected(); raErr != nil || n != 1 {
			err = fmt.Errorf("failed to insert assignment completion event (affected=%d)", n)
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
	e.writeMu.Unlock()
	if err != nil {
		return Assignment{}, "", err
	}

	e.publishChanged(botID)
	updated, err := e.GetAssignment(ctx, assignmentID)
	return updated, evID, err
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

// GetAssignmentBySessionID looks up the worker assignment bound to a session ID.
func (e *Engine) GetAssignmentBySessionID(ctx context.Context, sessionID string) (Assignment, error) {
	if strings.TrimSpace(sessionID) == "" {
		return Assignment{}, ErrNotFound
	}
	row := e.db.Reader().QueryRowContext(ctx, assignmentSelectSQL+` WHERE a.session_id = ? ORDER BY a.created_at DESC LIMIT 1`, sessionID)
	a, err := scanAssignment(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Assignment{}, ErrNotFound
	}
	return a, err
}

// OwnsWorkerSession reports whether workerSessionID is an assignment owned by botID.
func (e *Engine) OwnsWorkerSession(ctx context.Context, botID, workerSessionID string) (bool, error) {
	var count int
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(1) FROM pa_assignments WHERE bot_id = ? AND session_id = ?
	`, botID, workerSessionID).Scan(&count)
	return count > 0, err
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

// IsWorkerSession reports whether sessionID belongs to any PA worker assignment.
func (e *Engine) IsWorkerSession(ctx context.Context, sessionID string) (bool, error) {
	var count int
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(1) FROM pa_assignments WHERE session_id = ?
	`, sessionID).Scan(&count)
	return count > 0, err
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
	e.writeMu.Lock()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		e.writeMu.Unlock()
		return AskResult{}, txErr
	}
	if targetJob != "" {
		var jCnt int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_jobs WHERE id = ? AND bot_id = ?`, targetJob, botID).Scan(&jCnt); err != nil || jCnt == 0 {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return AskResult{}, fmt.Errorf("%w: job_id %q does not belong to bot", ErrPermissionDenied, targetJob)
		}
		jOrig, hasJOrig, lErr := loadOriginTx(ctx, tx, paJobOriginPrefix+targetJob)
		if lErr != nil || !originVisibleToCaller(jOrig, hasJOrig, "dm", origin) {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return AskResult{}, fmt.Errorf("%w: job_id %q is not accessible from current conversation origin", ErrPermissionDenied, targetJob)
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
			e.writeMu.Unlock()
			return AskResult{}, fmt.Errorf("%w: session_id %q does not belong to bot", ErrPermissionDenied, targetSess)
		}
	}
	if targetInt != "" {
		var intSessID, intStatus string
		iErr := tx.QueryRowContext(ctx, `SELECT session_id, status FROM proxy_interactions WHERE id = ?`, targetInt).Scan(&intSessID, &intStatus)
		if errors.Is(iErr, sql.ErrNoRows) {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return AskResult{}, fmt.Errorf("%w: interaction_id %q not found", ErrNotFound, targetInt)
		}
		if iErr != nil {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return AskResult{}, iErr
		}
		if intStatus != "pending" {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return AskResult{}, fmt.Errorf("%w: interaction_id %q is not pending (%s)", ErrConflict, targetInt, intStatus)
		}
		if targetSess != "" && intSessID != targetSess {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return AskResult{}, fmt.Errorf("%w: interaction_id %q does not belong to session %q", ErrPermissionDenied, targetInt, targetSess)
		}
		owns, oErr := ownsWorkerTx(intSessID)
		if oErr != nil || !owns {
			_ = tx.Rollback()
			e.writeMu.Unlock()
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
	e.writeMu.Unlock()
	if err != nil {
		return AskResult{}, err
	}

	e.publishChanged(botID)
	return AskResult{AskID: askID, Status: "pending"}, nil
}

// AnswerAsk resolves a pending owner question.
func (e *Engine) AnswerAsk(ctx context.Context, botID, askID, answer, optionID string) (Ask, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return Ask{}, err
	}
	val := strings.TrimSpace(answer)
	if val == "" {
		val = strings.TrimSpace(optionID)
	}
	if val == "" {
		return Ask{}, fmt.Errorf("%w: answer or optionId is required", ErrInvalidArgument)
	}

	now := e.nowISO()
	e.writeMu.Lock()
	res, err := e.db.Writer().ExecContext(ctx, `
		UPDATE pa_asks SET status = 'answered', answer = ?, answered_at = ?
		WHERE id = ? AND bot_id = ? AND status = 'pending'
	`, val, now, askID, botID)
	e.writeMu.Unlock()
	if err != nil {
		return Ask{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		var status string
		qErr := e.db.Reader().QueryRowContext(ctx, `SELECT status FROM pa_asks WHERE id = ? AND bot_id = ?`, askID, botID).Scan(&status)
		if errors.Is(qErr, sql.ErrNoRows) {
			return Ask{}, ErrNotFound
		}
		return Ask{}, fmt.Errorf("%w: ask %q is already %s", ErrConflict, askID, status)
	}

	_, _ = e.recordEvent(ctx, botID, "", "", "ask.answered", "dm", map[string]any{
		"ask_id":    askID,
		"answer":    val,
		"option_id": optionID,
	})
	e.publishChanged(botID)

	row := e.db.Reader().QueryRowContext(ctx, askSelectSQL+` WHERE id = ? AND bot_id = ?`, askID, botID)
	return scanAsk(row)
}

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
	parsed, err := time.Parse(time.RFC3339, dueStr)
	if err != nil {
		return DeadlineResult{}, fmt.Errorf("%w: due_at must be RFC3339: %v", ErrInvalidArgument, err)
	}
	if req.JobID != "" {
		if _, err := e.getJob(ctx, botID, req.JobID); err != nil {
			return DeadlineResult{}, fmt.Errorf("%w: job_id %q does not belong to bot", ErrPermissionDenied, req.JobID)
		}
		jOrig, hasJOrig, lErr := e.loadStoredOrigin(ctx, paJobOriginPrefix+req.JobID)
		if lErr != nil || !originVisibleToCaller(jOrig, hasJOrig, "dm", origin) {
			return DeadlineResult{}, fmt.Errorf("%w: job_id %q is not accessible from current conversation origin", ErrPermissionDenied, req.JobID)
		}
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
	}

	e.writeMu.Lock()
	sched := e.deadlineScheduler
	e.writeMu.Unlock()
	if sched == nil {
		return DeadlineResult{}, fmt.Errorf("%w: deadline scheduler is not configured", ErrNotImplemented)
	}

	canonicalDue := parsed.UTC().Format(time.RFC3339)
	timerID, automationID, err := sched.ScheduleOneShotDeadline(ctx, botID, bot.SessionID, canonicalDue, note, req.AssignmentID, req.JobID)
	if err != nil {
		return DeadlineResult{}, err
	}

	_, _ = e.recordEvent(ctx, botID, req.JobID, req.AssignmentID, "deadline.scheduled", "dm", map[string]any{
		"timer_id":      timerID,
		"due_at":        canonicalDue,
		"note":          note,
		"automation_id": automationID,
	})
	e.publishChanged(botID)
	return DeadlineResult{
		TimerID:      timerID,
		DueAt:        canonicalDue,
		AutomationID: automationID,
	}, nil
}

// CancelDeadline cancels a previously scheduled deadline owned by botID (P1-12).
func (e *Engine) CancelDeadline(ctx context.Context, botID, timerID string) error {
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
	if err := sched.CancelDeadline(ctx, bot.SessionID, timerID); err != nil {
		return err
	}
	_, _ = e.recordEvent(ctx, botID, "", "", "deadline.cancelled", "dm", map[string]any{
		"timer_id": timerID,
	})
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
	isDM := origin.Scope == SearchScopeDM

	filterJobs := func(in []Job) ([]Job, error) {
		if isDM {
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
		if isDM {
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
	if isDM {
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
		if isDM {
			_ = e.db.Reader().QueryRowContext(ctx,
				`SELECT COUNT(1) FROM pa_asks WHERE bot_id = ? AND status = 'pending'`, botID,
			).Scan(&pendingAsks)
		}
		runningWorkers := 0
		blockers := []StatusBlocker{}
		for _, a := range assignments {
			if a.Status == "running" {
				runningWorkers++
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
				RunningWorkers:   runningWorkers,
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
		if isDM {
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
		if isDM {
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

// ReadBotMemory reads a jailed bot memory file with strict path jail & fail-closed DM origin enforcement (P0-1, P0-2).
func (e *Engine) ReadBotMemory(ctx context.Context, botID, relPath string, line, column, maxChars int) (MemoryReadResult, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return MemoryReadResult{}, err
	}
	origin, err := e.ActiveTurnOriginChecked(ctx, botID)
	if err != nil {
		return MemoryReadResult{}, err
	}
	if origin.Scope != SearchScopeDM {
		return MemoryReadResult{}, fmt.Errorf("%w: pa.memory.read is restricted to DM dispatch", ErrPermissionDenied)
	}
	return ReadMemory(e.dataDir, botID, relPath, line, column, maxChars)
}

// WriteBotMemory writes a jailed bot memory file.
func (e *Engine) WriteBotMemory(ctx context.Context, botID, relPath, content string) (string, error) {
	if _, err := e.GetBot(ctx, botID); err != nil {
		return "", err
	}
	return WriteMemory(e.dataDir, botID, relPath, content)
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

	if req.Scope == "memory" {
		if effectiveOrigin.Scope != SearchScopeDM {
			return SearchResult{}, fmt.Errorf("%w: memory search is restricted to DM scope", ErrPermissionDenied)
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

	if effectiveOrigin.Scope == SearchScopeDM {
		memHits, memComplete, err := SearchMemory(e.dataDir, botID, q, limit)
		if err != nil {
			return SearchResult{}, err
		}
		hits = append(hits, memHits...)
		complete = memComplete
	}

	remaining := limit - len(hits)
	if remaining <= 0 {
		return SearchResult{Results: hits, Complete: false}, nil
	}

	likePattern := "%" + strings.ToLower(q) + "%"
	var rows *sql.Rows
	if effectiveOrigin.Scope == SearchScopeDM {
		rows, err = e.db.Reader().QueryContext(ctx, `
			SELECT id, kind, turn_source, payload_json FROM pa_events
			WHERE bot_id = ? AND (LOWER(kind) LIKE ? OR LOWER(payload_json) LIKE ?)
			ORDER BY created_at DESC, rowid DESC LIMIT ?
		`, botID, likePattern, likePattern, remaining+1)
	} else {
		// Add-P1-2: Do NOT apply a pre-filter SQL LIMIT before conversation visibility filtering!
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
		if effectiveOrigin.Scope != SearchScopeDM {
			recOrig, hasRec, lErr := e.loadStoredOrigin(ctx, paEventOriginPrefix+id)
			if lErr != nil || !originVisibleToCaller(recOrig, hasRec, turnSource, effectiveOrigin) {
				continue
			}
		}
		if len(hits) >= limit {
			complete = false
			break
		}
		snippet := payload
		if len(snippet) > 240 {
			snippet = snippet[:240]
		}
		hits = append(hits, SearchHit{
			Source:  "event",
			ID:      id,
			Kind:    kind,
			Snippet: snippet,
		})
	}
	if err := rows.Err(); err != nil {
		return SearchResult{}, err
	}
	return SearchResult{Results: hits, Complete: complete}, nil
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
		deliv, err := e.sessions.SendMessage(ctx, SendMessageRequest{
			SessionID: sess.ID,
			Text:      msg,
			Busy:      "queue",
			Origin:    &wakeOrigin,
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
		if deliv.State == "started" || deliv.State == "steered" {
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
	if turnID != "" {
		payload["turn_id"] = turnID
	}
	eventID, err := e.recordEventWithOrigin(ctx, botID, "", "", kind, turnSource, payload, wakeOrigin)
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
		e.publishChanged(botID)
		return res, nil
	}
	return nil, nil
}

func (e *Engine) ensureConversationLocked(ctx context.Context, bot Bot) (storage.Session, error) {
	if bot.SessionID != "" {
		if s, err := e.sessions.GetSession(ctx, bot.SessionID); err == nil {
			return s, nil
		}
	}
	sessReq := CreateSessionRequest{
		AgentID:            bot.AgentID,
		Name:               bot.Name,
		SessionType:        "manager",
		ApprovalMode:       "ask",
		CreatedByActorKind: "internal_session",
		CreatedByActorID:   "bot:" + bot.ID,
	}
	prevSessionID := bot.SessionID
	now := e.nowISO()
	if txCreator, ok := e.sessions.(txSessionCreator); ok {
		e.writeMu.Lock()
		tx, txErr := e.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			e.writeMu.Unlock()
			return storage.Session{}, txErr
		}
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
		e.writeMu.Unlock()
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
	e.writeMu.Lock()
	updRes, err := e.db.Writer().ExecContext(ctx, `
		UPDATE pa_bots SET session_id = ?, updated_at = ?
		WHERE id = ? AND deleted_at IS NULL AND COALESCE(session_id, '') = ?
	`, sess.ID, now, bot.ID, prevSessionID)
	e.writeMu.Unlock()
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
	slice := jobs[offset:end]
	out := make([]TaskProjection, 0, len(slice))
	for _, j := range slice {
		proj, err := e.GetTaskProjection(ctx, botID, j.ID)
		if err != nil {
			return nil, "", err
		}
		out = append(out, proj)
	}
	return out, nextCursor, nil
}

// GetTaskProjection returns a single job projection with its assignments, asks, and event count.
func (e *Engine) GetTaskProjection(ctx context.Context, botID, jobID string) (TaskProjection, error) {
	job, err := e.getJob(ctx, botID, jobID)
	if err != nil {
		return TaskProjection{}, err
	}
	assignments, err := e.listAssignments(ctx, botID, jobID)
	if err != nil {
		return TaskProjection{}, err
	}
	asks, err := e.listAsks(ctx, botID, jobID)
	if err != nil {
		return TaskProjection{}, err
	}
	var count int
	_ = e.db.Reader().QueryRowContext(ctx,
		`SELECT COUNT(1) FROM pa_events WHERE bot_id = ? AND job_id = ?`, botID, jobID,
	).Scan(&count)
	return TaskProjection{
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
	id := uuid.NewString()
	b, err := json.Marshal(payload)
	if err != nil {
		b = []byte("{}")
	}
	evRes, err := tx.ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, id, botID, nullString(jobID), nullString(assignmentID), kind, turnSource, string(b), now)
	if err != nil {
		return "", err
	}
	if n, raErr := evRes.RowsAffected(); raErr != nil || n != 1 {
		return "", fmt.Errorf("pa_events insert affected %d rows", n)
	}
	if err := saveOriginTx(ctx, tx, paEventOriginPrefix+id, origin); err != nil {
		return "", err
	}
	return id, nil
}

func (e *Engine) recordEventWithOrigin(ctx context.Context, botID, jobID, assignmentID, kind, turnSource string, payload any, origin TurnOrigin) (string, error) {
	return e.recordEventAt(ctx, botID, jobID, assignmentID, kind, turnSource, payload, origin, e.nowISO())
}

func (e *Engine) recordEventAt(ctx context.Context, botID, jobID, assignmentID, kind, turnSource string, payload any, origin TurnOrigin, now string) (string, error) {
	e.writeMu.Lock()
	tx, txErr := e.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		e.writeMu.Unlock()
		return "", txErr
	}
	id, err := e.recordEventWithOriginTx(ctx, tx, botID, jobID, assignmentID, kind, turnSource, payload, origin, now)
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	e.writeMu.Unlock()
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
	return out, rows.Err()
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
	SELECT id, name, agent_id, session_id, im_member_id, look_json, instructions,
		paused, allow_external_channels, mcp_opt_outs_json, deleted_at, created_at, updated_at
	FROM pa_bots
`

const assignmentSelectSQL = `
	SELECT a.id, a.bot_id, a.job_id, a.session_id, a.root_id, a.title, a.spec, a.status,
		COALESCE(s.agent_id, ''), COALESCE(s.model, ''), COALESCE(s.thinking_effort, ''),
		a.created_at, a.updated_at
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

func scanBot(row rowScanner) (Bot, error) {
	var b Bot
	var agentID, sessionID, imMemberID, lookJSON, deletedAt sql.NullString
	var optOutsJSON string
	var paused, allowExt int
	err := row.Scan(
		&b.ID, &b.Name, &agentID, &sessionID, &imMemberID, &lookJSON, &b.Instructions,
		&paused, &allowExt, &optOutsJSON, &deletedAt, &b.CreatedAt, &b.UpdatedAt,
	)
	if err != nil {
		return Bot{}, err
	}
	if agentID.Valid {
		b.AgentID = agentID.String
	}
	if sessionID.Valid {
		b.SessionID = sessionID.String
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
	if b.Paused {
		ts := b.UpdatedAt
		b.PausedAt = &ts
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
		&a.AgentID, &a.Model, &a.Effort, &a.CreatedAt, &a.UpdatedAt,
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
