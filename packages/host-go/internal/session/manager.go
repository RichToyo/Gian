package session

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// ProxySpawnResolver resolves a SpawnSpec for a session when attaching a live proxy.
type ProxySpawnResolver func(ctx context.Context, sess storage.Session, workspacePath string) (proxy.SpawnSpec, error)

// IsolatedProxySpec uses the configured agent launch policy without attaching
// a transient turn to the assistant's shared client, history or MCP lease.
func (m *Manager) IsolatedProxySpec(ctx context.Context, agentID, provider, dir string) (proxy.SpawnSpec, error) {
	if m.proxySpawner == nil || agentID == "" {
		return proxy.SpawnSpec{}, ErrProxyNotReady
	}
	agent, err := m.db.Agents().Get(ctx, agentID)
	if err != nil || !agent.Enabled || proxy.FrontTier(provider) == "" ||
		proxy.CanonicalProviderID(agent.Executor) != provider || proxy.CanonicalProviderID(agent.PluginID) != provider {
		return proxy.SpawnSpec{}, ErrProxyNotReady
	}
	return m.proxySpawner(ctx, storage.Session{Executor: agent.Executor, AgentID: &agentID}, dir)
}

// OnIsolatedAgentChanged registers a nonblocking isolated-session invalidation hook.
func (m *Manager) OnIsolatedAgentChanged(fn func()) {
	m.isolatedChangeMu.Lock()
	defer m.isolatedChangeMu.Unlock()
	m.isolatedAgentChanged = append(m.isolatedAgentChanged, fn)
}

func (m *Manager) isolatedAgentChange() {
	m.isolatedChangeMu.Lock()
	hooks := append([]func(){}, m.isolatedAgentChanged...)
	m.isolatedChangeMu.Unlock()
	for _, fn := range hooks {
		fn()
	}
}

// HostServiceLease tracks one issued gian_mcp_v1 Streamable HTTP MCP credential lease for a session.
type HostServiceLease struct {
	Descriptor   proxy.HostServiceDescriptor
	CredentialID string
	Provisional  bool
	Activate     func(ctx context.Context) error
	Revoke       func(ctx context.Context) error
}

// HostServiceIssuer prepares and revokes per-session HostServices (gian_mcp_v1) leases.
type HostServiceIssuer interface {
	Prepare(ctx context.Context, sessionID string, provisional bool) (*HostServiceLease, error)
	RevokeSession(ctx context.Context, sessionID string) error
}

// WorkerInteractionEvent carries a newly requested approval/question on a session
// so PA can route Worker interactions to their supervising bot and suppress owner
// inbox/attention alerts (P0-1).
type WorkerInteractionEvent struct {
	InteractionID string
	SessionID     string
	TurnID        string
	TurnNumber    int
	Kind          string
	Category      string
	Title         string
	Description   string
	Subject       map[string]any
	NativeOptions []NativeInteractionOption
}

// InteractionRouter decouples session.Manager from pa.Engine for routing
// PA Worker approval/question requests to their supervising bot.
type InteractionRouter interface {
	ShouldRouteWorkerInteraction(ctx context.Context, sessionID string) bool
	RouteWorkerInteraction(ctx context.Context, ev WorkerInteractionEvent) (bool, error)
}

// ManagerOptions configures the Session/Turn/Event/Interaction/Task/Usage core.
type ManagerOptions struct {
	DB                 *sqlite.DB
	Bus                *bus.Bus
	WSHub              *ws.Hub
	Supervisor         *proxy.Supervisor
	Catalog            *catalog.Manager
	ProxySpawner       ProxySpawnResolver
	HostServices       HostServiceIssuer
	LocalProxies       map[string]string
	BundledProxies     map[string]string
	DevRuntimeBins     map[string]string
	AutoSpawnOnInspect bool
	BackgroundQuota    bool
	InteractionTimeout time.Duration
	DataDir            string
	SecretStore        agentlaunch.SecretStore
}

type liveSession struct {
	sidechatParent     string
	sidechatRequests   map[string]Interaction
	client             *proxy.Client
	supervisorKey      string
	sessionScoped      bool
	agentID            string
	agentHome          string
	agentGen           uint64
	agentFingerprint   string
	executor           string
	streamID           string
	streamFaultDone    chan struct{} // non-nil permanently fences this binding
	activeTurnID       string
	finishingTurnID    string
	activeTurnNumber   int
	activeTurnStarted  int64
	workspacePath      string
	nativeSessionID    string
	usageSourceKey     string
	kindReg            *InteractionKindRegistry
	turnConfigOptions  []proxy.ConfigOption
	levelCheck         thinkingLevelCheck
	turnConfigRevision string
	slashCommands      []proxy.SlashCommand
	stopWaitTurnID         string
	stopWaitCh             chan error
	hostLease              *HostServiceLease
	activeTurnContextIn    int64
	activeTurnOutputTokens int64
	lastContextUsed        int64
	lastConvInputTokens    int64
	hasConvInputCursor     bool
	lastConvOutputTokens   int64
	hasConvOutputCursor    bool
	compactedPending       bool
}

type clientBindingMeta struct {
	agentID          string
	agentHome        string
	agentGen         uint64
	agentFingerprint string
	executor         string
}

func agentBindingFingerprint(ag storage.Agent) string {
	return fmt.Sprintf("enabled=%v|plugin=%s|exec=%s|mode=%s|home=%s|runtime=%s|launch=%s",
		ag.Enabled,
		proxy.CanonicalProviderID(ag.PluginID),
		proxy.CanonicalProviderID(ag.Executor),
		ag.HomeMode,
		ag.HomePath,
		ag.RuntimeJSON,
		ag.LaunchJSON,
	)
}

func agentSupervisorKey(agentID string) string {
	return "agent:" + agentID
}

func executorSupervisorKey(executor string) string {
	return "executor:" + proxy.CanonicalProviderID(executor)
}

func bootstrapSupervisorKey(executor string) string {
	return "bootstrap:" + proxy.CanonicalProviderID(executor)
}

func sessionSupervisorKey(sessionID string) string {
	return "session:" + sessionID
}

type proxyOperationState struct {
	Kind            string `json:"kind"`      // "install" | "update" | "uninstall" | "rollback"
	Operation       string `json:"operation"` // alias of kind for backward compatibility
	Stage           string `json:"stage"`     // "downloading" | "verifying" | "extracting" | "testing" | "activating" | "error"
	Version         string `json:"version,omitempty"`
	BytesDownloaded int64  `json:"bytesDownloaded,omitempty"`
	TotalBytes      int64  `json:"totalBytes,omitempty"`
	Message         string `json:"message,omitempty"`
	ErrorCode       string `json:"errorCode,omitempty"`
	ErrorMessage    string `json:"errorMessage,omitempty"`
	StartedAt       string `json:"startedAt,omitempty"`
	UpdatedAt       string `json:"updatedAt"`
}

// Manager orchestrates sessions, turns, Event Storage v3, durable queues/steering,
// interactive approvals + Desktop attention emission, sidechats, tasks, usage, and quotas.
type Manager struct {
	isolatedChangeMu     sync.Mutex
	isolatedAgentChanged []func()
	lastBadge            atomic.Int64 // the number on the Dock that was sent last

	db                      *sqlite.DB
	bus                     *bus.Bus
	wsHub                   *ws.Hub
	supervisor              *proxy.Supervisor
	catalogMgr              *catalog.Manager
	proxySpawner            ProxySpawnResolver
	hostServicesMu          sync.RWMutex
	hostServices            HostServiceIssuer
	onTurnReserved          func(ctx context.Context, sessionID, turnID, queueID, deliveryID string)
	bindPAOrigin            PAOriginBinder
	onSessionRecovered      func(ctx context.Context, sessionID string)
	interactionRouter       InteractionRouter
	paOpenWorkProvider      PAOpenWorkItemsProvider
	paTurnNote              PATurnNoteProvider
	paNativeContextProvider PANativeContextProvider
	paSeedsReady            atomic.Bool
	localProxies            map[string]string
	bundledProxies          map[string]string
	devRuntimeBins          map[string]string
	autoSpawnOnInspect      bool
	interactionTimeout      time.Duration
	dataDir                 string
	secretStore             agentlaunch.SecretStore

	writeMu   sync.Mutex
	events    *EventStore
	usage     *UsageStore
	quotaBusy sync.Map

	liveMu             sync.RWMutex
	closed             bool
	live               map[string]*liveSession
	clientMeta         map[*proxy.Client]clientBindingMeta // tracks exact (agentID, agentHome, gen, fp, executor) per proxy client (P0-01, P0-02)
	clientAttachRefs   map[*proxy.Client]int               // in-flight attach refcount per client so shared retirement never kills adopted clients (P2-01)
	clientRetireOnZero map[*proxy.Client]bool              // marks newly spawned shared clients whose spawner failed while another attach held a ref (P2-01)
	agentGen           map[string]uint64                   // monotonic per-agent config/lifecycle generation counter (P0-01)
	pluginGen          map[string]uint64                   // monotonic per-plugin lifecycle generation fenced by StopPluginClients/Close (R10-P1-02)
	sessionIncarnation map[string]uint64                   // monotonic per-session incarnation bumped on create/fork/delete (R10-P0-01)
	pendingIDs         map[string]bool                     // reserves in-flight session/sidechat IDs atomically (P0-01, P0-02)
	creatingSessions   map[string]bool                     // tracks in-flight CreateSession/ForkSession IDs so RecoverSession/mutations cannot hijack or race (P0-01, R10-P0-02, R10-P0-03)
	timers             map[string]*time.Timer
	sends              sendTracker
	queue              queueRunner // continues waiting messages, see queue_runner.go
	attachOpMu         sync.Mutex
	attachOps          map[string]*sync.Mutex // serializes per-session proxy attach/recovery ownership (lock order: attachOps -> sessionOps -> agentOps -> supervisor.LockKey -> writeMu -> liveMu) (P1-01)
	sessionOpMu        sync.Mutex
	sessionOps         map[string]*sync.Mutex // serializes per-session lifecycle/worktree/patch mutations (P0-02, P1-01)
	agentOpMu          sync.Mutex
	agentOps           map[string]*sync.Mutex // serializes per-agent HOME/enable/delete/attach publication (P0-01)
	proxyOpsMu         sync.RWMutex
	proxyOps           map[string]proxyOperationState // tracks in-flight/failed proxy download/install operations for GET /api/proxies
	bgCtx              context.Context
	bgCancel           context.CancelFunc
	bgWG               sync.WaitGroup
}

func NewManager(ctx context.Context, opts ManagerOptions) (*Manager, error) {
	if opts.DB == nil {
		return nil, fmt.Errorf("%w: sqlite DB is required", ErrInvalidArgument)
	}
	sup := opts.Supervisor
	if sup == nil {
		sup = proxy.NewSupervisor()
	}
	bgCtx, bgCancel := context.WithCancel(context.Background())
	secStore := opts.SecretStore
	if secStore == nil && strings.TrimSpace(opts.DataDir) != "" {
		if fs, fsErr := agentlaunch.NewEncryptedFileSecretStore(opts.DataDir); fsErr == nil {
			secStore = fs
		}
	}
	m := &Manager{
		db:                 opts.DB,
		bus:                opts.Bus,
		wsHub:              opts.WSHub,
		supervisor:         sup,
		catalogMgr:         opts.Catalog,
		proxySpawner:       opts.ProxySpawner,
		hostServices:       opts.HostServices,
		localProxies:       cloneStringMap(opts.LocalProxies),
		bundledProxies:     cloneStringMap(opts.BundledProxies),
		devRuntimeBins:     cloneStringMap(opts.DevRuntimeBins),
		autoSpawnOnInspect: opts.AutoSpawnOnInspect,
		interactionTimeout: opts.InteractionTimeout,
		dataDir:            opts.DataDir,
		secretStore:        secStore,
		live:               make(map[string]*liveSession),
		clientMeta:         make(map[*proxy.Client]clientBindingMeta),
		clientAttachRefs:   make(map[*proxy.Client]int),
		clientRetireOnZero: make(map[*proxy.Client]bool),
		agentGen:           make(map[string]uint64),
		pluginGen:          make(map[string]uint64),
		sessionIncarnation: make(map[string]uint64),
		pendingIDs:         make(map[string]bool),
		creatingSessions:   make(map[string]bool),
		timers:             make(map[string]*time.Timer),
		attachOps:          make(map[string]*sync.Mutex),
		sessionOps:         make(map[string]*sync.Mutex),
		agentOps:           make(map[string]*sync.Mutex),
		proxyOps:           make(map[string]proxyOperationState),
		bgCtx:              bgCtx,
		bgCancel:           bgCancel,
	}
	m.events = NewEventStore(opts.DB, &m.writeMu)
	usageStore, err := NewUsageStore(ctx, opts.DB, &m.writeMu)
	if err != nil {
		bgCancel()
		return nil, err
	}
	m.usage = usageStore
	// P1-02: Reconcile ONLY orphaned session/turn/delivery/sidechat/approval state on boot,
	// propagating any SQLite error instead of swallowing it!
	if err := m.reconcileOrphanedStateOnBoot(ctx); err != nil {
		bgCancel()
		return nil, fmt.Errorf("session: startup reconciliation failed: %w", err)
	}
	if m.wsHub != nil {
		m.wsHub.OnSubscribe(m.showQueueTo)
	}
	if err := m.holdOldQueueEntries(ctx); err != nil {
		bgCancel()
		return nil, fmt.Errorf("session: set aside old waiting messages: %w", err)
	}
	if opts.BackgroundQuota && m.autoSpawnOnInspect && m.proxySpawner != nil && m.catalogMgr != nil {
		m.bgWG.Go(func() {
			runCtx, cancel := context.WithCancel(m.bgCtx)
			defer cancel()
			stop := context.AfterFunc(ctx, cancel)
			defer stop()
			m.runQuotaRefresh(runCtx)
		})
	}
	return m, nil
}

func (m *Manager) setProxyOpState(pluginID string, st proxyOperationState) {
	canon := proxy.CanonicalProviderID(pluginID)
	if st.Kind == "" {
		st.Kind = st.Operation
	}
	if st.Operation == "" {
		st.Operation = st.Kind
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if st.UpdatedAt == "" {
		st.UpdatedAt = now
	}
	m.proxyOpsMu.Lock()
	if m.proxyOps == nil {
		m.proxyOps = make(map[string]proxyOperationState)
	}
	if prev, ok := m.proxyOps[canon]; ok && prev.Kind == st.Kind && prev.Stage != "error" && prev.StartedAt != "" && st.StartedAt == "" {
		st.StartedAt = prev.StartedAt
	}
	if st.StartedAt == "" {
		st.StartedAt = st.UpdatedAt
	}
	m.proxyOps[canon] = st
	m.proxyOpsMu.Unlock()

	status := "downloading"
	if st.Stage == "error" {
		status = "error"
	}
	m.emit("proxy:status", "", map[string]any{
		"pluginId":        canon,
		"status":          status,
		"kind":            st.Kind,
		"operation":       st.Operation,
		"stage":           st.Stage,
		"version":         st.Version,
		"bytesDownloaded": st.BytesDownloaded,
		"totalBytes":      st.TotalBytes,
		"message":         st.Message,
		"errorCode":       st.ErrorCode,
		"error":           st.ErrorMessage,
		"startedAt":       st.StartedAt,
		"updatedAt":       st.UpdatedAt,
	})
}

func (m *Manager) clearProxyOpState(pluginID, finalStatus, version string) {
	canon := proxy.CanonicalProviderID(pluginID)
	m.proxyOpsMu.Lock()
	delete(m.proxyOps, canon)
	m.proxyOpsMu.Unlock()
	if finalStatus != "" {
		m.emit("proxy:status", "", map[string]any{
			"pluginId":  canon,
			"status":    finalStatus,
			"version":   version,
			"updatedAt": time.Now().UTC().Format(time.RFC3339),
		})
	}
}

func (m *Manager) getProxyOpState(pluginID string) (proxyOperationState, bool) {
	canon := proxy.CanonicalProviderID(pluginID)
	m.proxyOpsMu.RLock()
	defer m.proxyOpsMu.RUnlock()
	st, ok := m.proxyOps[canon]
	return st, ok
}

// lockSessionAttach serializes proxy attach/recovery ownership per session (P1-01 Round 9).
// Strict lock order: attachOps -> sessionOps -> agentOps -> supervisor.LockKey -> writeMu -> liveMu.
func (m *Manager) lockSessionAttach(sessionID string) func() {
	m.attachOpMu.Lock()
	mu := m.attachOps[sessionID]
	if mu == nil {
		mu = &sync.Mutex{}
		m.attachOps[sessionID] = mu
	}
	m.attachOpMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

// lockSessionOp serializes lifecycle/worktree/revision mutations per session (P0-02).
func (m *Manager) lockSessionOp(sessionID string) func() {
	m.sessionOpMu.Lock()
	mu := m.sessionOps[sessionID]
	if mu == nil {
		mu = &sync.Mutex{}
		m.sessionOps[sessionID] = mu
	}
	m.sessionOpMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

func (m *Manager) markSessionCreating(id string) {
	m.liveMu.Lock()
	m.creatingSessions[id] = true
	m.sessionIncarnation[id]++
	m.liveMu.Unlock()
}

func (m *Manager) clearSessionCreating(id string) {
	m.liveMu.Lock()
	delete(m.creatingSessions, id)
	m.liveMu.Unlock()
}

func (m *Manager) isSessionCreating(id string) bool {
	m.liveMu.RLock()
	creating := m.creatingSessions[id]
	m.liveMu.RUnlock()
	return creating
}

func (m *Manager) currentSessionIncarnation(id string) uint64 {
	m.liveMu.RLock()
	inc := m.sessionIncarnation[id]
	m.liveMu.RUnlock()
	return inc
}

func (m *Manager) bumpSessionIncarnation(id string) uint64 {
	m.liveMu.Lock()
	m.sessionIncarnation[id]++
	inc := m.sessionIncarnation[id]
	m.liveMu.Unlock()
	return inc
}

func (m *Manager) currentPluginGen(pluginID string) uint64 {
	canon := proxy.CanonicalProviderID(pluginID)
	m.liveMu.RLock()
	g := m.pluginGen[canon]
	m.liveMu.RUnlock()
	return g
}

// releaseLiveSessionClient detaches a live session's reference to its proxy client.
// For dedicated (session-scoped) clients — including those shared between a parent and forked
// descendants — it stops the client AND removes its clientMeta entry ONLY when zero remaining live
// sessions or in-flight attaches reference that client (R10-P1-01, R10-P1-03, R10-P2-01).
func (m *Manager) releaseLiveSessionClient(ctx context.Context, ls *liveSession) {
	if ls == nil || ls.client == nil {
		return
	}
	client := ls.client
	supKey := ls.supervisorKey
	if !ls.sessionScoped {
		if client.IsClosed() {
			m.liveMu.Lock()
			if !m.isClientInUseLocked(client) && m.clientAttachRefs[client] == 0 {
				delete(m.clientMeta, client)
				delete(m.clientRetireOnZero, client)
			}
			m.liveMu.Unlock()
		}
		return
	}
	m.liveMu.Lock()
	stillReferenced := m.isClientInUseLocked(client) || m.clientAttachRefs[client] > 0
	if !stillReferenced {
		delete(m.clientMeta, client)
		delete(m.clientRetireOnZero, client)
	}
	m.liveMu.Unlock()
	if !stillReferenced && m.supervisor != nil {
		stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		_ = m.supervisor.StopClient(stopCtx, supKey, client)
		cancel()
	}
}

// isClientInUseLocked reports whether any live session or SideChat currently references client.
// Caller MUST hold m.liveMu.
func (m *Manager) isClientInUseLocked(client *proxy.Client) bool {
	for _, ls := range m.live {
		if ls != nil && ls.client == client {
			return true
		}
	}
	return false
}

// cleanupFailedSessionCreate performs a strictly conditional compensating DELETE for a failed
// CreateSession: it deletes the stub row ONLY when no live handle exists, status is still 'new',
// revision matches the exact creation revision, and zero dependent rows (turns, events, deliveries,
// queues, queue revisions, interactions, sidechats) exist (P0-01 Round 9, R10-P0-02).
func (m *Manager) cleanupFailedSessionCreate(ctx context.Context, sessionID string, expectedRev int) {
	unlock := m.lockSessionOp(sessionID)
	defer unlock()

	m.liveMu.RLock()
	hasLive := m.live[sessionID] != nil
	m.liveMu.RUnlock()
	if hasLive {
		return
	}

	cleanCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	tx, err := m.db.Writer().BeginTx(cleanCtx, nil)
	if err == nil {
		defer tx.Rollback()
		res, execErr := tx.ExecContext(cleanCtx, `
			DELETE FROM sessions
			WHERE id = ?
			  AND revision = ?
			  AND status = 'new'
			  AND NOT EXISTS (SELECT 1 FROM turns WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM events WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM tool_deliveries WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM queue_entries WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM session_queue_state WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM proxy_interactions WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM sidechat_transients WHERE parent_session_id = ?)
		`, sessionID, expectedRev, sessionID, sessionID, sessionID, sessionID, sessionID, sessionID, sessionID)
		if execErr == nil {
			_, _ = res.RowsAffected()
			_ = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
	}
}

// cleanupFailedForkCreate performs a strictly conditional compensating DELETE for a failed
// ForkSession destination: refuses deletion if any live handle exists, revision changed, status
// changed from 'done', any queue/delivery/interaction/sidechat exists, or any additional turns were
// added beyond clonedTurnCount (R10-P0-03).
func (m *Manager) cleanupFailedForkCreate(ctx context.Context, sessionID string, expectedRev int, clonedTurnCount int) {
	unlock := m.lockSessionOp(sessionID)
	defer unlock()

	m.liveMu.RLock()
	hasLive := m.live[sessionID] != nil
	m.liveMu.RUnlock()
	if hasLive {
		return
	}

	cleanCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	tx, err := m.db.Writer().BeginTx(cleanCtx, nil)
	if err == nil {
		defer tx.Rollback()
		res, execErr := tx.ExecContext(cleanCtx, `
			DELETE FROM sessions
			WHERE id = ?
			  AND revision = ?
			  AND status = 'done'
			  AND (SELECT COUNT(*) FROM turns WHERE session_id = ?) <= ?
			  AND NOT EXISTS (SELECT 1 FROM tool_deliveries WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM queue_entries WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM session_queue_state WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM proxy_interactions WHERE session_id = ?)
			  AND NOT EXISTS (SELECT 1 FROM sidechat_transients WHERE parent_session_id = ?)
		`, sessionID, expectedRev, sessionID, clonedTurnCount, sessionID, sessionID, sessionID, sessionID, sessionID)
		if execErr == nil {
			_, _ = res.RowsAffected()
			_ = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
	}
}

// reserveGlobalID atomically checks and reserves a globally unique ID across ALL active and
// persisted sessions & SideChats BEFORE provider creation or DB commit (P0-01).
func (m *Manager) reserveGlobalID(ctx context.Context, id string) (func(), error) {
	if strings.TrimSpace(id) == "" {
		return nil, fmt.Errorf("%w: id is required", ErrInvalidArgument)
	}
	m.liveMu.Lock()
	if _, liveExists := m.live[id]; liveExists || m.pendingIDs[id] {
		m.liveMu.Unlock()
		return nil, fmt.Errorf("%w: id %q already in use by an active session or sidechat", ErrConflict, id)
	}
	m.pendingIDs[id] = true
	m.liveMu.Unlock()

	release := func() {
		m.liveMu.Lock()
		delete(m.pendingIDs, id)
		m.liveMu.Unlock()
	}

	var existingCount int
	if err := m.db.Reader().QueryRowContext(ctx, `
		SELECT (SELECT COUNT(*) FROM sessions WHERE id = ?) + (SELECT COUNT(*) FROM sidechat_transients WHERE id = ?)
	`, id, id).Scan(&existingCount); err != nil {
		release()
		return nil, err
	}
	if existingCount > 0 {
		release()
		return nil, fmt.Errorf("%w: id %q collides with existing session or sidechat", ErrConflict, id)
	}
	return release, nil
}

// reconcileOrphanedStateOnBoot atomically reconciles orphaned running turns, deliveries, sessions,
// SideChats, and ONLY approval inbox items belonging to cancelled interactions — NEVER touching
// unrelated catalog_update or non-session inbox items, and preserving ambiguous queue delivery
// claims that already have a tool_deliveries row (P1-02, P1-04).
func (m *Manager) reconcileOrphanedStateOnBoot(ctx context.Context) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	tx, err := m.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)

	if err := recordInterruptedTurnsTx(ctx, tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE turns
		SET status = 'failed', stop_reason = 'other',
			error_json = COALESCE(error_json, '{"message":"`+InterruptedTurnMessage+`"}'),
			completed_at = COALESCE(completed_at, ?)
		WHERE status IN ('running', 'waiting_interaction')
	`, nowStr); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE tool_deliveries
		SET state = 'failed', updated_at = datetime('now')
		WHERE state IN ('running', 'started', 'pending')
	`); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE sessions
		SET status = 'error', revision = revision + 1, updated_at = datetime('now')
		WHERE status IN ('running', 'pending')
	`); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE sidechat_transients
		SET state = 'error', updated_at = datetime('now')
		WHERE state IN ('running', 'waiting_interaction')
	`); err != nil {
		_ = tx.Rollback()
		return err
	}

	// Collect ONLY the specific pending/resolving interaction IDs being cancelled so we close
	// ONLY their exact approval inbox items (never unrelated catalog_update inbox items!).
	var cancelledInterIDs []string
	rows, err := tx.QueryContext(ctx, `SELECT id FROM proxy_interactions WHERE status IN ('pending', 'resolving')`)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			_ = rows.Close()
			_ = tx.Rollback()
			return scanErr
		}
		cancelledInterIDs = append(cancelledInterIDs, id)
	}
	if err := rows.Close(); err != nil {
		_ = tx.Rollback()
		return err
	}

	if len(cancelledInterIDs) > 0 {
		if _, err := tx.ExecContext(ctx, `
			UPDATE proxy_interactions
			SET status = 'cancelled', resolved_by = COALESCE(resolved_by, 'auto'), resolved_at = COALESCE(resolved_at, ?), revision = revision + 1
			WHERE status IN ('pending', 'resolving')
		`, nowStr); err != nil {
			_ = tx.Rollback()
			return err
		}
		for _, cid := range cancelledInterIDs {
			if _, err := tx.ExecContext(ctx, `
				UPDATE inbox_items
				SET status = 'cancelled', unread = 0, read_at = COALESCE(read_at, datetime('now')), read_generation = generation, closed_at = COALESCE(closed_at, datetime('now')), revision = revision + 1, updated_at = datetime('now')
				WHERE id = ? AND source_kind IN ('session.approval', 'session.question', 'approval', 'question') AND status = 'pending'
			`, "approval:"+cid); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
	}

	// P1-04 (Round 6): Any steering/turn delivery still in 'dispatching' across restart had an
	// ambiguous/unacknowledged transport outcome — mark 'ambiguous' explicitly rather than releasing.
	if _, err := tx.ExecContext(ctx, `
		UPDATE tool_deliveries SET state = 'ambiguous', updated_at = datetime('now')
		WHERE state = 'dispatching'
	`); err != nil {
		_ = tx.Rollback()
		return err
	}

	if err := reconcileClaim(ctx, tx, ""); err != nil {
		_ = tx.Rollback()
		return err
	}
	// P1-04 (Round 5 & Round 6): Distinguish already-dispatched/ambiguous queue claims from definite
	// pre-dispatch failures.
	// 1. If a claimed queue entry has a linked tool_deliveries row with state <> 'pre_dispatch_failed'
	//    (running, steered, ambiguous, done, stopped, failed), the provider may already have received
	//    it; remove the queue_entries row (cascading the claim) so restart NEVER auto-redelivers!
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM queue_entries
		WHERE id IN (
			SELECT qec.queue_id
			FROM queue_entry_claims qec
			INNER JOIN tool_deliveries td ON td.id = qec.delivery_id
			WHERE td.state <> 'pre_dispatch_failed'
		)
	`); err != nil {
		_ = tx.Rollback()
		return err
	}
	// 2. Remaining claims have either no tool_deliveries row (crashed before dispatch) or a definite
	//    pre_dispatch_failed delivery; release those claims so unsent items stay preserved in queue_entries.
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM queue_entry_claims
		WHERE delivery_id NOT IN (SELECT id FROM tool_deliveries WHERE state <> 'pre_dispatch_failed')
	`); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

func (m *Manager) Events() *EventStore { return m.events }
func (m *Manager) Usage() *UsageStore  { return m.usage }

// SetHostServices wires the gian_mcp_v1 HostServiceIssuer after Manager construction.
func (m *Manager) SetHostServices(issuer HostServiceIssuer) {
	m.hostServicesMu.Lock()
	m.hostServices = issuer
	m.hostServicesMu.Unlock()
}

func (m *Manager) getHostServices() HostServiceIssuer {
	m.hostServicesMu.RLock()
	defer m.hostServicesMu.RUnlock()
	return m.hostServices
}

var errPAOriginReservation = errors.New("bind PA turn origin")

// PAOriginBinder persists trusted dispatch metadata inside the turn reservation.
type PAOriginBinder func(context.Context, *sql.Tx, string, string, any) error

func (m *Manager) SetPAOriginBinder(fn PAOriginBinder) {
	m.hostServicesMu.Lock()
	m.bindPAOrigin = fn
	m.hostServicesMu.Unlock()
}

// SetOnTurnReserved registers an optional synchronous hook invoked right after a turn
// and its tool_deliveries row are durably committed and before client.TurnStart is sent.
func (m *Manager) SetOnTurnReserved(fn func(ctx context.Context, sessionID, turnID, queueID, deliveryID string)) {
	m.hostServicesMu.Lock()
	m.onTurnReserved = fn
	m.hostServicesMu.Unlock()
}

func (m *Manager) getOnTurnReserved() func(ctx context.Context, sessionID, turnID, queueID, deliveryID string) {
	m.hostServicesMu.RLock()
	defer m.hostServicesMu.RUnlock()
	return m.onTurnReserved
}

// SetOnSessionRecovered registers a hook that runs, before RecoverSession returns, when a
// session has its agent back. It must not send anything itself.
func (m *Manager) SetOnSessionRecovered(fn func(ctx context.Context, sessionID string)) {
	m.hostServicesMu.Lock()
	m.onSessionRecovered = fn
	m.hostServicesMu.Unlock()
}

// SetInteractionRouter attaches an InteractionRouter (PA) that intercepts
// Worker approval/question interactions before owner inbox/attention emission.
func (m *Manager) SetInteractionRouter(r InteractionRouter) {
	m.hostServicesMu.Lock()
	m.interactionRouter = r
	m.hostServicesMu.Unlock()
}

func (m *Manager) getInteractionRouter() InteractionRouter {
	m.hostServicesMu.RLock()
	defer m.hostServicesMu.RUnlock()
	return m.interactionRouter
}

// SetPAOpenWorkItemsProvider attaches a provider supplying visible open work items
// for the PA standing prompt in pa_context.go.
func (m *Manager) SetPAOpenWorkItemsProvider(fn PAOpenWorkItemsProvider) {
	m.hostServicesMu.Lock()
	m.paOpenWorkProvider = fn
	m.hostServicesMu.Unlock()
}

// SetPATurnNoteProvider attaches what adds a note for an assistant to the message that starts
// its turn. The note goes to the agent only, not into the conversation.
func (m *Manager) SetPATurnNoteProvider(fn PATurnNoteProvider) {
	m.hostServicesMu.Lock()
	m.paTurnNote = fn
	m.hostServicesMu.Unlock()
}

func (m *Manager) turnNote(ctx context.Context, sessionID, deliveryID string) string {
	m.hostServicesMu.RLock()
	note := m.paTurnNote
	m.hostServicesMu.RUnlock()
	if note == nil || !m.isBoundBotSession(ctx, sessionID) {
		return ""
	}
	return note(ctx, sessionID, deliveryID)
}

func (m *Manager) getPAOpenWorkProvider() PAOpenWorkItemsProvider {
	m.hostServicesMu.RLock()
	defer m.hostServicesMu.RUnlock()
	return m.paOpenWorkProvider
}

// lookupLiveClientForAgent resolves an already-running proxy client for
// agentID/executor in strict priority order: supervisor-cached agent client,
// agent-bound live session client (such as a per-session Bot proxy), and
// finally a generic executor-level proxy client.
func (m *Manager) lookupLiveClientForAgent(ctx context.Context, agentID, executor string) *proxy.Client {
	if m == nil {
		return nil
	}
	var client *proxy.Client
	if agentID != "" && m.supervisor != nil {
		if c, ok := m.supervisor.Get(agentSupervisorKey(agentID)); ok && c != nil && !c.IsClosed() {
			client = c
		}
	}
	if client == nil && agentID != "" && m.db != nil {
		if ag, err := m.db.Agents().Get(ctx, agentID); err == nil {
			if c, ok := m.lookupAgentBoundClient(ag); ok && c != nil && !c.IsClosed() {
				client = c
			}
		}
	}
	if client == nil && executor != "" {
		if c, ok := m.lookupProxyClient(ctx, executor); ok && c != nil && !c.IsClosed() {
			client = c
		}
	}
	return client
}

// CatalogConfigOptionsForAgent returns live advertised proxy ConfigOptions for an
// agent/executor when a proxy client is already running, or nil if none is live.
func (m *Manager) CatalogConfigOptionsForAgent(ctx context.Context, agentID, executor string) ([]proxy.ConfigOption, error) {
	client := m.lookupLiveClientForAgent(ctx, agentID, executor)
	if client == nil {
		return nil, nil
	}
	cat, err := client.CatalogList(ctx)
	if err != nil {
		return nil, err
	}
	return cat.ConfigOptions, nil
}

// ProxyCapabilitiesForAgent returns the advertised capability map of the live
// proxy handling agentID/executor, or nil when no live proxy metadata is known.
func (m *Manager) ProxyCapabilitiesForAgent(ctx context.Context, agentID, executor string) map[string]int {
	if m == nil {
		return nil
	}
	client := m.lookupLiveClientForAgent(ctx, agentID, executor)
	if client != nil {
		if info, ok := client.ServerInfo(); ok && len(info.Capabilities) > 0 {
			out := make(map[string]int, len(info.Capabilities))
			for k, v := range info.Capabilities {
				out[k] = v
			}
			return out
		}
	}
	if executor != "" {
		canon := proxy.CanonicalProviderID(executor)
		m.liveMu.RLock()
		defer m.liveMu.RUnlock()
		for c, meta := range m.clientMeta {
			if c != nil && !c.IsClosed() && proxy.CanonicalProviderID(meta.executor) == canon {
				if info, ok := c.ServerInfo(); ok && len(info.Capabilities) > 0 {
					out := make(map[string]int, len(info.Capabilities))
					for k, v := range info.Capabilities {
						out[k] = v
					}
					return out
				}
			}
		}
	}
	return nil
}

func (m *Manager) revokeHostServices(ctx context.Context, sessionID string) {
	if issuer := m.getHostServices(); issuer != nil && strings.TrimSpace(sessionID) != "" {
		revokeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		_ = issuer.RevokeSession(revokeCtx, sessionID)
		cancel()
	}
}

func isPASessionType(sessType string) bool {
	switch strings.ToLower(strings.TrimSpace(sessType)) {
	case "manager", "pa_bot", "pa_worker", "subtask":
		return true
	default:
		return false
	}
}

// Attach Gian's streamable-HTTP MCP service to every non-text-only session on
// any proxy that advertises integration.mcp.streamableHttp (PA bots, delegated
// Workers, and normal coding/chat sessions alike).
func shouldAttachHostServices(sess storage.Session, sessionCfg map[string]any, client *proxy.Client) bool {
	return clientSupportsStreamableHTTPMCP(client) && !isTextOnlySession(sess, sessionCfg)
}

func (m *Manager) sessionHasPersistedHistory(ctx context.Context, sessionID string) bool {
	if m == nil || m.db == nil || sessionID == "" {
		return false
	}
	var count int
	if err := m.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? LIMIT 1`, sessionID).Scan(&count); err == nil && count > 0 {
		return true
	}
	if err := m.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM events WHERE session_id = ? LIMIT 1`, sessionID).Scan(&count); err == nil && count > 0 {
		return true
	}
	return false
}

func clientSupportsStreamableHTTPMCP(client *proxy.Client) bool {
	if client == nil {
		return false
	}
	info, ok := client.ServerInfo()
	if !ok || info.Capabilities == nil {
		return false
	}
	return info.Capabilities[proxy.CapIntegrationMCPStreamHTTP] > 0
}

func isTextOnlySession(sess storage.Session, cfg map[string]any) bool {
	if strings.EqualFold(strings.TrimSpace(sess.SessionType), "translation") {
		return true
	}
	if cfg != nil {
		if v, ok := cfg["gian.translation"].(bool); ok && v {
			return true
		}
	}
	return false
}

func (m *Manager) Close(ctx context.Context) error {
	m.bgCancel()
	var liveSessionIDs []string
	m.liveMu.Lock()
	m.closed = true
	for sid := range m.live {
		liveSessionIDs = append(liveSessionIDs, sid)
	}
	for id, t := range m.timers {
		t.Stop()
		delete(m.timers, id)
	}
	m.liveMu.Unlock()
	for _, sid := range liveSessionIDs {
		m.revokeHostServices(ctx, sid)
	}
	var supErr error
	if m.supervisor != nil {
		supErr = m.supervisor.ShutdownAll(ctx)
	}
	return errors.Join(supErr, m.waitForBackground(ctx))
}

// ---- Broadcast & Attention Helpers ----

func (m *Manager) emit(topic string, sessionID string, wsPayload any) {
	if m.bus != nil {
		m.bus.Publish(bus.Event{
			Topic:     topic,
			SessionID: sessionID,
			Payload:   wsPayload,
		})
	}
	if m.wsHub != nil {
		m.wsHub.Broadcast(ws.OutboundMessage{
			Type:      topic,
			SessionID: sessionID,
			Payload:   wsPayload,
		})
	}
}

// emitSessionAttention validates and publishes an exact @gian/shared SessionAttentionMessage
// onto both internal/bus and internal/ws (M1 Rebase Item 3).
func (m *Manager) emitSessionAttention(ctx context.Context, msg ws.SessionAttentionMessage) error {
	msg.Type = "attention"
	if err := msg.Validate(); err != nil {
		return err
	}
	if cfg, err := m.db.Settings().Load(ctx); err == nil && !cfg.Notifications.Wants(msg.Kind) {
		m.emitAttentionBadge(ctx) // the number is about what is unread, not about what notifies
		return nil
	}
	if m.bus != nil {
		m.bus.Publish(bus.Event{
			Topic:     "attention",
			SessionID: msg.SessionID,
			Payload:   msg,
		})
	}
	if m.wsHub != nil {
		if err := m.wsHub.BroadcastAttention(msg); err != nil {
			return err
		}
	}
	m.emitAttentionBadge(ctx)
	return nil
}

// RefreshBadge sends the number on the Dock when it isn't the one that was sent last.
func (m *Manager) RefreshBadge(ctx context.Context) {
	if int64(m.BadgeCount(ctx)) != m.lastBadge.Load() {
		m.emitAttentionBadge(ctx)
	}
}

func (m *Manager) emitAttentionBadge(ctx context.Context) {
	count := m.BadgeCount(ctx)
	m.lastBadge.Store(int64(count))
	badge := ws.AttentionBadgeMessage{Type: "attention:badge", Count: count}
	if m.bus != nil {
		m.bus.Publish(bus.Event{
			Topic:   "attention:badge",
			Payload: badge,
		})
	}
	if m.wsHub != nil {
		m.wsHub.BroadcastBadge(count)
	}
}

func (m *Manager) emitAttentionControl(items []ws.AttentionControlItem) {
	if len(items) == 0 {
		return
	}
	ctrl := ws.AttentionControlMessage{Type: "attention:control", Items: items}
	if m.bus != nil {
		m.bus.Publish(bus.Event{
			Topic:   "attention:control",
			Payload: ctrl,
		})
	}
	if m.wsHub != nil {
		m.wsHub.BroadcastAttentionControl(items)
	}
}

func (m *Manager) BadgeCount(ctx context.Context) int {
	if count, err := m.db.MessagesBadgeCount(ctx); err == nil {
		return count
	}
	var count int
	_ = m.db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*) FROM inbox_items WHERE status = 'pending' AND unread = 1
	`).Scan(&count)
	return count
}

// BuildStateSync loads durable state from SQLite to populate full-mode WS state_sync (P1-21).
func (m *Manager) BuildStateSync(ctx context.Context, runner ws.RunnerInfo) (ws.StateSyncMessage, error) {
	cfg, err := m.db.Settings().Load(ctx)
	if err != nil {
		return ws.StateSyncMessage{}, err
	}
	workspaces, err := m.db.Workspaces().List(ctx)
	if err != nil {
		return ws.StateSyncMessage{}, err
	}
	sessions, err := m.db.Sessions().List(ctx, storage.SessionArchiveActive)
	if err != nil {
		return ws.StateSyncMessage{}, err
	}
	tasks, err := m.ListTasks(ctx)
	if err != nil {
		return ws.StateSyncMessage{}, err
	}
	interactions, err := m.ListInteractions(ctx, "", true)
	if err != nil {
		return ws.StateSyncMessage{}, err
	}

	wsWire := make([]storage.WorkspaceWire, 0, len(workspaces))
	for _, w := range workspaces {
		wsWire = append(wsWire, w.ToWire())
	}
	sessWire := make([]storage.SessionWire, 0, len(sessions))
	for _, s := range sessions {
		sessWire = append(sessWire, m.sessionToWire(ctx, s))
	}
	tasksAny := make([]any, 0, len(tasks))
	for _, t := range tasks {
		tasksAny = append(tasksAny, t)
	}
	approvalsAny := make([]any, 0, len(interactions))
	for _, inter := range interactions {
		approvalsAny = append(approvalsAny, inter.ToApprovalWire())
	}
	sidechatsAny := []any{}
	for _, s := range sessions {
		if scs, err := m.ListSidechats(ctx, s.ID); err == nil {
			for _, sc := range scs {
				sidechatsAny = append(sidechatsAny, sc)
			}
		}
	}

	inboxSnap, err := m.db.Inbox().Snapshot(ctx, 50)
	if err != nil {
		inboxSnap = storage.InboxSyncSnapshot{
			InboxRevision: 0,
			PendingCount:  0,
			Items:         []storage.InboxItemPublic{},
			Truncated:     false,
		}
	}

	return ws.StateSyncMessage{
		Type:       "state_sync",
		Runner:     runner,
		Sessions:   sessWire,
		Sidechats:  sidechatsAny,
		Workspaces: wsWire,
		Tasks:      tasksAny,
		Approvals:  approvalsAny,
		Config:     cfg,
		Inbox:      &inboxSnap,
	}, nil
}

// convertProxyConfigOptionToShared converts a Proxy v2 ConfigOption into the exact
// @gian/shared NativeConfigOption DTO required by isNativeConfigOption/isSession (P1-11).
func convertProxyConfigOptionToShared(o proxy.ConfigOption, turnValues map[string]any) map[string]any {
	optType := o.Control
	switch optType {
	case "select", "boolean", "number", "text":
	default:
		optType = "text"
	}
	scope := o.Binding
	if scope != "session" && scope != "turn" {
		scope = "turn"
	}
	name := o.DisplayName
	if name == "" {
		name = o.ID
	}
	curVal := o.DefaultValue
	if turnValues != nil {
		if v, exists := turnValues[o.ID]; exists {
			curVal = v
		}
	}
	switch curVal.(type) {
	case nil, string, bool, float64, float32, int, int64, int32:
	default:
		curVal = nil
	}
	m := map[string]any{
		"id":           o.ID,
		"name":         name,
		"type":         optType,
		"currentValue": curVal,
		"scope":        scope,
	}
	if o.Role != "" {
		m["category"] = o.Role
	} else if o.Presentation != nil && o.Presentation.Group != "" {
		m["category"] = o.Presentation.Group
	}
	if o.Description != "" {
		m["description"] = o.Description
	}
	if len(o.Choices) > 0 {
		choices := make([]map[string]any, 0, len(o.Choices))
		for _, ch := range o.Choices {
			lbl := ch.DisplayName
			if lbl == "" {
				lbl = fmt.Sprintf("%v", ch.Value)
			}
			cm := map[string]any{
				"value": ch.Value,
				"label": lbl,
			}
			if ch.Description != "" {
				cm["description"] = ch.Description
			}
			if ch.Group != "" {
				cm["group"] = ch.Group
			}
			choices = append(choices, cm)
		}
		m["choices"] = choices
	}
	return m
}

// sessionToWire enriches storage.Session.ToWire() with persisted executor_config / turn_config,
// strictly typed @gian/shared NativeConfigOption DTOs, and available_actions (M1 Rebase Item 4, P1-11, P2-03).
func (m *Manager) sessionToWire(ctx context.Context, s storage.Session) storage.SessionWire {
	w := s.ToWire()
	var sessCfgStr, turnCfgStr, assignBotID, assignBotSessID sql.NullString
	_ = m.db.Reader().QueryRowContext(ctx, `
		SELECT s.session_config_json, s.turn_config_json,
			(SELECT a.bot_id FROM pa_assignments a WHERE a.session_id = s.id ORDER BY a.updated_at DESC, a.rowid DESC LIMIT 1),
			(SELECT b.session_id FROM pa_assignments a JOIN pa_bots b ON b.id = a.bot_id WHERE a.session_id = s.id ORDER BY a.updated_at DESC, a.rowid DESC LIMIT 1)
		FROM sessions s WHERE s.id = ?
	`, s.ID).Scan(&sessCfgStr, &turnCfgStr, &assignBotID, &assignBotSessID)
	if assignBotSessID.Valid {
		if v := strings.TrimSpace(assignBotSessID.String); v != "" {
			w.CreatedBySessionID = &v
		}
	}
	if assignBotID.Valid && w.CreatedByActorID == nil {
		if bid := strings.TrimSpace(assignBotID.String); bid != "" {
			kind := "internal_session"
			actor := "bot:" + bid
			w.CreatedByActorKind = &kind
			w.CreatedByActorID = &actor
		}
	}
	if sessCfgStr.Valid && sessCfgStr.String != "" {
		w.ExecutorConfig.Values = storage.NormalizeExecutorConfigValues(sessCfgStr.String)
		if s.Executor == "claude" {
			delete(w.ExecutorConfig.Values, "permission_mode")
			delete(w.ExecutorConfig.Values, "approval_mode")
		}
	}
	var turnVals map[string]any
	if turnCfgStr.Valid && turnCfgStr.String != "" {
		_ = json.Unmarshal([]byte(turnCfgStr.String), &turnVals)
	}
	if len(turnVals) > 0 {
		w.TurnConfig = maps.Clone(turnVals)
	}
	var caps map[string]int
	if ls := m.getLiveSession(s.ID); ls != nil {
		m.liveMu.RLock()
		if len(ls.turnConfigOptions) > 0 {
			cfgOpts := make([]any, 0, len(ls.turnConfigOptions))
			for _, o := range ls.turnConfigOptions {
				cfgOpts = append(cfgOpts, o)
			}
			w.TurnConfigOptions = cfgOpts
		}
		if rev := strings.TrimSpace(ls.turnConfigRevision); rev != "" {
			w.TurnConfigRevision = &rev
		}
		opts := make([]any, 0, len(ls.turnConfigOptions))
		for _, o := range ls.turnConfigOptions {
			if o.ID == "permission_mode" && s.Executor == "claude" && s.ApprovalMode != nil {
				mode := claudePermissionMode(strings.TrimSpace(*s.ApprovalMode), turnVals)
				if mode == "default" && o.DefaultValue == "manual" {
					mode = "manual"
				}
				if turnVals == nil {
					turnVals = make(map[string]any)
				}
				turnVals[o.ID] = mode
			}
			opts = append(opts, convertProxyConfigOptionToShared(o, turnVals))
		}
		w.NativeConfigOptions = opts
		if ls.client != nil {
			if info, ok := ls.client.ServerInfo(); ok {
				caps = info.Capabilities
			}
		}
		m.liveMu.RUnlock()
	}
	if caps == nil {
		canon := proxy.CanonicalProviderID(w.Executor)
		m.liveMu.RLock()
		for c, meta := range m.clientMeta {
			if c != nil && proxy.CanonicalProviderID(meta.executor) == canon {
				if info, ok := c.ServerInfo(); ok {
					caps = info.Capabilities
					break
				}
			}
		}
		m.liveMu.RUnlock()
	}
	if len(caps) > 0 {
		actions := map[string]storage.SessionActionStateWire{}
		if caps[proxy.CapSidechat] > 0 {
			actions["sidechat.create"] = storage.SessionActionStateWire{Enabled: true}
		}
		if caps[proxy.CapSessionFork] > 0 {
			actions["session.fork"] = storage.SessionActionStateWire{Enabled: true}
			actions["session.fork.atTurn"] = storage.SessionActionStateWire{Enabled: true}
		}
		if len(actions) > 0 {
			w.AvailableActions = actions
		}
	} else {
		// Known bundled proxy capabilities before proxy process is spawned on demand.
		switch proxy.CanonicalProviderID(w.Executor) {
		case "works.earendil.pi":
			w.AvailableActions = map[string]storage.SessionActionStateWire{
				"session.fork":        {Enabled: true},
				"session.fork.atTurn": {Enabled: true},
			}
		case "claude", "codex", "kimi", "io.gian.antigravity", "ai.deepseek.harness", "com.zhipu.zcode":
			w.AvailableActions = map[string]storage.SessionActionStateWire{
				"sidechat.create":     {Enabled: true},
				"session.fork":        {Enabled: true},
				"session.fork.atTurn": {Enabled: true},
			}
		}
	}
	return w
}

// ---- Session Lifecycle ----

type CreateSessionInput struct {
	RequestID          string         `json:"request_id,omitempty"`
	ID                 string         `json:"id,omitempty"`
	WorkspaceID        *string        `json:"workspace_id,omitempty"`
	TaskID             *string        `json:"task_id,omitempty"`
	AgentID            *string        `json:"agent_id,omitempty"`
	Executor           string         `json:"executor"`
	Name               *string        `json:"name,omitempty"`
	SessionType        string         `json:"session_type,omitempty"`
	ApprovalMode       *string        `json:"approval_mode,omitempty"`
	Model              *string        `json:"model,omitempty"`
	ThinkingEffort     *string        `json:"thinking_effort,omitempty"`
	ServiceTier        *string        `json:"service_tier,omitempty"`
	NativeSessionID    *string        `json:"native_session_id,omitempty"`
	SessionConfig      map[string]any `json:"session_config,omitempty"`
	TurnConfig         map[string]any `json:"turn_config,omitempty"`
	QuietForOwner      bool           `json:"quiet_for_owner,omitempty"`
	Hidden             bool           `json:"-"`
	Origin             string         `json:"-"`
	CreatedByActorKind *string        `json:"-"`
	CreatedByActorID   *string        `json:"-"`
}

func (m *Manager) CreateSession(ctx context.Context, in CreateSessionInput) (storage.Session, error) {
	var workspacePath string
	if in.WorkspaceID != nil && strings.TrimSpace(*in.WorkspaceID) != "" {
		wsRow, err := m.db.Workspaces().Get(ctx, *in.WorkspaceID)
		if err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return storage.Session{}, fmt.Errorf("%w: workspace not found", ErrNotFound)
			}
			return storage.Session{}, err
		}
		workspacePath = wsRow.Path
	}

	executor := strings.TrimSpace(in.Executor)
	if in.AgentID != nil && *in.AgentID != "" {
		ag, err := m.db.Agents().Get(ctx, *in.AgentID)
		if err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return storage.Session{}, fmt.Errorf("%w: agent %q not found", ErrNotFound, *in.AgentID)
			}
			return storage.Session{}, err
		}
		// P1-02 (Round 6): Enforce agent.Enabled == true on session create/connect!
		if !ag.Enabled {
			return storage.Session{}, fmt.Errorf("%w: agent %q is disabled", ErrInvalidArgument, ag.ID)
		}
		if executor == "" {
			executor = ag.Executor
		} else if proxy.CanonicalProviderID(executor) != proxy.CanonicalProviderID(ag.PluginID) &&
			proxy.CanonicalProviderID(executor) != proxy.CanonicalProviderID(ag.Executor) {
			return storage.Session{}, fmt.Errorf("%w: agent %q (plugin=%q) does not match executor %q", ErrInvalidArgument, ag.ID, ag.PluginID, executor)
		}
	}
	if executor == "" {
		return storage.Session{}, fmt.Errorf("%w: executor is required", ErrInvalidArgument)
	}

	sessID := in.ID
	if sessID == "" {
		sessID = uuid.NewString()
	}
	// P0-01: Unified atomic global ID reservation across sessions AND SideChats!
	releasePending, err := m.reserveGlobalID(ctx, sessID)
	if err != nil {
		return storage.Session{}, err
	}
	defer releasePending()
	// P0-01 (Round 9): Mark session as in-flight creation BEFORE DB insert so RecoverSession /
	// concurrent lifecycle mutations reject racing against a pending creation, AND compensate ONLY
	// conditionally on unchanged ownership/revision!
	m.markSessionCreating(sessID)
	defer m.clearSessionCreating(sessID)

	if executor == "claude" {
		in.SessionConfig, in.TurnConfig = splitClaudeConfig(in.SessionConfig, in.TurnConfig)
	}
	created, err := m.db.Sessions().Create(ctx, storage.Session{
		ID:                 sessID,
		WorkspaceID:        in.WorkspaceID,
		TaskID:             in.TaskID,
		AgentID:            in.AgentID,
		Executor:           executor,
		Name:               in.Name,
		Status:             "new",
		SessionType:        in.SessionType,
		ApprovalMode:       in.ApprovalMode,
		Model:              in.Model,
		ThinkingEffort:     in.ThinkingEffort,
		ServiceTier:        in.ServiceTier,
		NativeSessionID:    in.NativeSessionID,
		Hidden:             in.Hidden,
		QuietForOwner:      in.QuietForOwner,
		CreatedByActorKind: in.CreatedByActorKind,
		CreatedByActorID:   in.CreatedByActorID,
	})
	if err != nil {
		return storage.Session{}, err
	}
	createdRev := created.Revision

	if in.SessionConfig != nil || in.TurnConfig != nil {
		if err := m.mergeSessionJSONFieldsInternal(ctx, created.ID, in.SessionConfig, in.TurnConfig, nil, nil); err != nil {
			m.cleanupFailedSessionCreate(ctx, created.ID, createdRev)
			return storage.Session{}, err
		}
		if refreshed, gErr := m.db.Sessions().Get(ctx, created.ID); gErr == nil {
			created = refreshed
			createdRev = refreshed.Revision
		}
	}

	if m.proxySpawner != nil {
		if workspacePath == "" {
			workspacePath = m.resolveSessionWorkspacePath(ctx, created)
		}
		if err := m.attachLiveProxySession(ctx, &created, workspacePath, in.SessionConfig, nil, true); err != nil {
			m.cleanupFailedSessionCreate(ctx, created.ID, createdRev)
			return storage.Session{}, err
		}
	}

	m.clearSessionCreating(sessID)

	origin := in.Origin
	if origin == "" {
		origin = "interactive-create"
	}
	frame := map[string]any{
		"type":    "session:created",
		"session": m.sessionToWire(ctx, created),
		"origin":  origin,
	}
	if in.RequestID != "" {
		frame["request_id"] = in.RequestID
	}
	m.emit("session:created", created.ID, frame)
	return created, nil
}

func (m *Manager) lockAgentOp(agentID string) func() {
	if agentID == "" {
		return func() {}
	}
	m.agentOpMu.Lock()
	mu, ok := m.agentOps[agentID]
	if !ok {
		mu = &sync.Mutex{}
		m.agentOps[agentID] = mu
	}
	m.agentOpMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

func (m *Manager) currentAgentGen(agentID string) uint64 {
	if agentID == "" {
		return 0
	}
	m.liveMu.RLock()
	g := m.agentGen[agentID]
	m.liveMu.RUnlock()
	return g
}

func (m *Manager) bumpAgentGen(agentID string) uint64 {
	if agentID == "" {
		return 0
	}
	m.liveMu.Lock()
	m.agentGen[agentID]++
	g := m.agentGen[agentID]
	m.liveMu.Unlock()
	return g
}

// hasActiveTurn reads liveSession.activeTurnID strictly under liveMu.RLock (eliminating data races, P1-01).
func (m *Manager) hasActiveTurn(sessionID string) bool {
	m.liveMu.RLock()
	ls := m.live[sessionID]
	busy := ls != nil && ls.activeTurnID != ""
	m.liveMu.RUnlock()
	return busy
}

func derefStrPtr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (m *Manager) attachLiveProxySession(ctx context.Context, sess *storage.Session, workspacePath string, sessionCfg map[string]any, forkBoundaries []proxy.ForkBoundary, callerIsCreate bool) error {
	unlockAttach := m.lockSessionAttach(sess.ID)
	defer unlockAttach()
	if err := m.attachLiveProxySessionLocked(ctx, sess, workspacePath, sessionCfg, forkBoundaries, callerIsCreate, nil); err != nil {
		return err
	}
	m.activateLiveStream(sess.ID)
	return nil
}

// The attach lock prevents a second open while buffered updates are drained.
func (m *Manager) activateLiveStream(sessionID string) {
	if ls := m.getLiveSession(sessionID); ls != nil && ls.client != nil {
		ls.client.ActivateStream(sessionID, ls.streamID)
		m.queueHasNews(sessionID, true)
	}
}

// attachLiveProxySessionLocked performs proxy spawn/adopt, SessionCreate, checked native_session_id
// persistence, and live publication while the caller holds lockSessionAttach(sess.ID)
// (R10-P0-01, R10-P1-02, P1-01, P1-02, P2-01).
func (m *Manager) attachLiveProxySessionLocked(ctx context.Context, sess *storage.Session, workspacePath string, sessionCfg map[string]any, forkBoundaries []proxy.ForkBoundary, callerIsCreate bool, reserved *liveSession) error {
	// Capture authoritative persisted session incarnation & identity (incarnation token, workspace_id,
	// workspacePath, created_at, agent_id, executor, revision) AND plugin/agent generations BEFORE
	// spawning/resolving spec, then revalidate ALL atomically under lockSessionOp -> lockAgentOp
	// before persisting native_session_id or publishing m.live[sess.ID]!
	startIncarnation := m.currentSessionIncarnation(sess.ID)
	startSess, err := m.db.Sessions().Get(ctx, sess.ID)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return fmt.Errorf("%w: session %q not found", ErrNotFound, sess.ID)
		}
		return err
	}
	startSessRev := startSess.Revision
	startSessExecutor := startSess.Executor
	startWorkspaceID := derefStrPtr(startSess.WorkspaceID)
	startCreatedAt := startSess.CreatedAt
	canonExec := proxy.CanonicalProviderID(startSessExecutor)
	startPluginGen := m.currentPluginGen(canonExec)
	sess.AgentID = startSess.AgentID
	sess.Revision = startSess.Revision

	var boundAgent *storage.Agent
	var startAgentGen uint64
	var startAgentFP string
	agentID := derefStrPtr(startSess.AgentID)
	if agentID != "" {
		ag, err := m.db.Agents().Get(ctx, agentID)
		if err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return fmt.Errorf("%w: agent %q not found", ErrNotFound, agentID)
			}
			return err
		}
		if !ag.Enabled {
			return fmt.Errorf("%w: agent %q is disabled", ErrInvalidArgument, ag.ID)
		}
		boundAgent = &ag
		startAgentGen = m.currentAgentGen(agentID)
		startAgentFP = agentBindingFingerprint(ag)
	}

	spec, err := m.proxySpawner(ctx, *sess, workspacePath)
	if err != nil {
		return err
	}
	spec.DeferStreamNotifications = true
	spec.OnNotification = m.handleProxyNotification
	spec.OnSessionFault = m.handleSessionFault
	origExit := spec.OnExit
	spec.OnExit = func(info proxy.ExitInfo) {
		m.reconcileProxyExit(info)
		if origExit != nil {
			origExit(info)
		}
	}

	// P0-02 (Round 5): Strictly namespace supervisor keys by type (`agent:<id>`, `executor:<id>`, `session:<id>`)
	// so an Agent ID matching an executor name (e.g. id="codex") can NEVER collide with an agentless session!
	sharedKey := executorSupervisorKey(sess.Executor)
	if agentID != "" {
		sharedKey = agentSupervisorKey(agentID)
	}
	resolvedHome := spec.EnvOptions.AgentHome
	if resolvedHome == "" && boundAgent != nil {
		resolvedHome = boundAgent.HomePath
	}

	validateAgentUnchanged := func() error {
		if agentID == "" {
			return nil
		}
		curAg, gErr := m.db.Agents().Get(ctx, agentID)
		if gErr != nil {
			if errors.Is(gErr, storage.ErrNotFound) {
				return fmt.Errorf("%w: agent %q was deleted during attach", ErrConflict, agentID)
			}
			return gErr
		}
		if !curAg.Enabled {
			return fmt.Errorf("%w: agent %q was disabled during attach", ErrConflict, agentID)
		}
		if agentBindingFingerprint(curAg) != startAgentFP || m.currentAgentGen(agentID) != startAgentGen {
			return fmt.Errorf("%w: agent %q configuration changed concurrently during attach", ErrConflict, agentID)
		}
		if curAg.HomePath != "" && resolvedHome != "" && curAg.HomePath != resolvedHome {
			return fmt.Errorf("%w: agent %q HOME mismatch (%q != %q)", ErrConflict, agentID, resolvedHome, curAg.HomePath)
		}
		return nil
	}

	var client *proxy.Client
	var supKey string
	var isSessionScoped bool
	var registeredNew bool

	// P0-01 (Round 7) + P1-03 + P2-01 (Round 9): Serialize agent config/attach under lockAgentOp ->
	// supervisor.LockKey -> liveMu, track exact RegisterOrAdopt ownership (registeredNew), and hold
	// an in-flight attach refcount on client until live publication or teardown!
	unlockAgentSpawn := m.lockAgentOp(agentID)
	if err := validateAgentUnchanged(); err != nil {
		unlockAgentSpawn()
		return err
	}
	unlockShared := m.supervisor.LockKey(sharedKey)
	if existing, ok := m.supervisor.Get(sharedKey); ok {
		if info, hasInfo := existing.ServerInfo(); hasInfo && info.Process.Scope == proxy.ProcessScopeShared {
			m.liveMu.RLock()
			meta, hasMeta := m.clientMeta[existing]
			m.liveMu.RUnlock()
			if agentID == "" || !hasMeta || (meta.agentFingerprint == startAgentFP && meta.agentGen == startAgentGen) {
				client = existing
				supKey = sharedKey
				registeredNew = false
			}
		}
	}
	if client == nil {
		spawned, err := proxy.Spawn(ctx, spec)
		if err != nil {
			unlockShared()
			unlockAgentSpawn()
			return err
		}
		initRes, err := spawned.Initialize(ctx)
		if err != nil {
			_ = spawned.Close(context.Background())
			unlockShared()
			unlockAgentSpawn()
			return err
		}
		if initRes.Process.Scope == proxy.ProcessScopeSession {
			supKey = sessionSupervisorKey(sess.ID)
			isSessionScoped = true
			m.supervisor.Register(supKey, spawned)
			client = spawned
			registeredNew = true
		} else {
			supKey = sharedKey
			// P2-01 (Round 9): RegisterOrAdopt returns (winner, registeredNew) — true iff newly registered!
			client, registeredNew = m.supervisor.RegisterOrAdopt(supKey, spawned)
		}
		m.liveMu.Lock()
		if m.closed || m.pluginGen[canonExec] != startPluginGen || client.IsClosed() {
			m.liveMu.Unlock()
			unlockShared()
			unlockAgentSpawn()
			if isSessionScoped || registeredNew {
				_ = m.supervisor.StopClient(context.Background(), supKey, client)
			}
			return fmt.Errorf("%w: plugin %q was stopped concurrently during attach", ErrConflict, canonExec)
		}
		if registeredNew {
			m.clientMeta[client] = clientBindingMeta{
				agentID:          agentID,
				agentHome:        resolvedHome,
				agentGen:         startAgentGen,
				agentFingerprint: startAgentFP,
				executor:         canonExec,
			}
		}
		m.clientAttachRefs[client]++
		m.liveMu.Unlock()
	} else {
		m.liveMu.Lock()
		if m.closed || m.pluginGen[canonExec] != startPluginGen || client.IsClosed() {
			m.liveMu.Unlock()
			unlockShared()
			unlockAgentSpawn()
			return fmt.Errorf("%w: plugin %q was stopped concurrently during attach", ErrConflict, canonExec)
		}
		m.clientAttachRefs[client]++
		m.liveMu.Unlock()
	}
	unlockShared()
	unlockAgentSpawn()

	attachRefHeld := true
	releaseAttachRefLocked := func() {
		if !attachRefHeld {
			return
		}
		attachRefHeld = false
		if n := m.clientAttachRefs[client]; n <= 1 {
			delete(m.clientAttachRefs, client)
		} else {
			m.clientAttachRefs[client] = n - 1
		}
	}

	teardownAttach := func(streamID string) {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer closeCancel()
		if streamID != "" {
			_, _ = client.SessionClose(closeCtx, sess.ID, streamID)
		}
		if isSessionScoped {
			m.liveMu.Lock()
			releaseAttachRefLocked()
			delete(m.clientMeta, client)
			delete(m.clientRetireOnZero, client)
			m.liveMu.Unlock()
			// P1-01 (Round 9): Identity-checked teardown so a losing attach can NEVER kill a replacement client by key!
			_ = m.supervisor.StopClient(closeCtx, supKey, client)
			return
		}
		// P2-01 (Round 9): Shared client retirement — hold supervisor.LockKey(supKey) to prevent concurrent
		// adoption races, and retire unused newly-spawned clients ONLY when zero in-flight attaches AND zero
		// live sessions reference client!
		unlockRetire := m.supervisor.LockKey(supKey)
		m.liveMu.Lock()
		releaseAttachRefLocked()
		inUse := m.isClientInUseLocked(client)
		refs := m.clientAttachRefs[client]
		if registeredNew && !inUse && refs > 0 {
			m.clientRetireOnZero[client] = true
		}
		shouldRetire := !inUse && refs == 0 && (registeredNew || m.clientRetireOnZero[client])
		if shouldRetire {
			delete(m.clientMeta, client)
			delete(m.clientRetireOnZero, client)
		}
		m.liveMu.Unlock()
		if shouldRetire {
			_ = m.supervisor.StopClient(closeCtx, supKey, client)
		}
		unlockRetire()
	}

	var hostLease *HostServiceLease
	var hostServices []proxy.HostServiceDescriptor
	attachServices := shouldAttachHostServices(*sess, sessionCfg, client)
	// A new bot can attach before its pa_bots row exists. Older primary
	// sessions may have only the persisted binding, not the creator marker.
	bot := (sess.SessionType == "manager" || sess.SessionType == "pa_bot") &&
		sess.CreatedByActorID != nil && strings.HasPrefix(*sess.CreatedByActorID, "bot:")
	if !bot {
		if err := m.db.Reader().QueryRowContext(ctx,
			`SELECT EXISTS(SELECT 1 FROM pa_bots WHERE session_id=? AND deleted_at IS NULL)`, sess.ID).Scan(&bot); err != nil {
			teardownAttach("")
			return fmt.Errorf("session: check bot binding: %w", err)
		}
	}
	if bot {
		attachServices = clientSupportsStreamableHTTPMCP(client) && !isTextOnlySession(*sess, sessionCfg)
	}
	if issuer := m.getHostServices(); issuer != nil && attachServices {
		lease, lErr := issuer.Prepare(ctx, sess.ID, true)
		if lErr != nil {
			teardownAttach("")
			return fmt.Errorf("session: prepare host services for %q: %w", sess.ID, lErr)
		}
		if lease != nil {
			hostLease = lease
			hostServices = []proxy.HostServiceDescriptor{lease.Descriptor}
		}
	}
	hostServices, err = appendExternalMCPServices(ctx, m, *sess, hostServices)
	if err != nil {
		teardownAttach("")
		return fmt.Errorf("session: prepare external MCP services: %w", err)
	}
	if bot && hostLease == nil {
		teardownAttach("")
		return errors.New("session: PA bot requires a session-scoped Gian MCP service; check proxy runtime support")
	}
	var nativeRef *proxy.NativeSessionRef
	isNewSource := true
	hasPersistedHistory := m.sessionHasPersistedHistory(ctx, sess.ID)
	if reserved != nil && reserved.activeTurnNumber == 1 && len(forkBoundaries) == 0 {
		// MiniMax may reserve a native ID without creating it on disk until
		// the first prompt. Our rejected start alone is not provider history.
		var empty bool
		if err := m.db.Reader().QueryRowContext(ctx, `
			SELECT NOT EXISTS (SELECT 1 FROM turns WHERE session_id = ? AND id <> ?)
			   AND NOT EXISTS (SELECT 1 FROM events WHERE session_id = ? AND (turn_id IS NOT ? OR type <> 'user_message'))
		`, sess.ID, reserved.activeTurnID, sess.ID, reserved.activeTurnID).Scan(&empty); err == nil && empty {
			hasPersistedHistory = false
		}
	}
	if sess.NativeSessionID != nil && *sess.NativeSessionID != "" {
		historyMode := "replay"
		if reserved != nil || hasPersistedHistory ||
			(proxy.CanonicalProviderID(sess.Executor) == "kimi" && len(hostServices) > 0) ||
			!client.HasCapability(proxy.CapSessionReplay) {
			historyMode = "none"
		}
		nativeRef = &proxy.NativeSessionRef{ID: *sess.NativeSessionID, History: historyMode}
		isNewSource = false
	}
	revokeUnpublishedLease := func() {
		if hostLease != nil && hostLease.Revoke != nil {
			rCtx, rCancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = hostLease.Revoke(rCtx)
			rCancel()
			hostLease = nil
		}
	}
	clearedStaleNative := false
	createRes, err := client.SessionCreate(ctx, proxy.SessionCreateParams{
		SessionID:      sess.ID,
		Workspace:      proxy.WorkspaceSpec{CWD: workspacePath, Roots: []string{workspacePath}},
		NativeSession:  nativeRef,
		ForkBoundaries: forkBoundaries,
		Config:         proxy.ConfigMap(sessionCfg),
		HostServices:   hostServices,
	})
	if err != nil && nativeRef != nil && isNativeSessionNotFoundErr(err) && !hasPersistedHistory {
		// Unused native sessions (e.g., Codex thread/start before any turn was ever sent)
		// have no rollout persisted on disk across host/proxy restarts. Fall back cleanly
		// to creating a fresh native session when zero turns/events have ever been recorded.
		nativeRef = nil
		isNewSource = true
		clearedStaleNative = true
		createRes, err = client.SessionCreate(ctx, proxy.SessionCreateParams{
			SessionID:      sess.ID,
			Workspace:      proxy.WorkspaceSpec{CWD: workspacePath, Roots: []string{workspacePath}},
			NativeSession:  nil,
			ForkBoundaries: forkBoundaries,
			Config:         proxy.ConfigMap(sessionCfg),
			HostServices:   hostServices,
		})
	}
	if err != nil {
		revokeUnpublishedLease()
		teardownAttach("")
		if errors.Is(err, proxy.ErrNoAnswer) {
			m.agentIsSilent(sess.ID, client, supKey)
		}
		return err
	}

	nativeID := sess.ID
	var pendingNativeID string
	if createRes.Session.NativeSession != nil && createRes.Session.NativeSession.ID != "" {
		pendingNativeID = createRes.Session.NativeSession.ID
		nativeID = pendingNativeID
	}

	pluginID := proxy.CanonicalProviderID(sess.Executor)
	if info, ok := client.ServerInfo(); ok && info.Plugin.ID != "" {
		pluginID = info.Plugin.ID
	}
	srcKey := m.resolveUsageSourceKey(ctx, *sess, pluginID, nativeID)

	var slashCmds []proxy.SlashCommand
	var catalogTurnOpts []proxy.ConfigOption
	var catalogTurnRev string
	if cat, err := client.CatalogList(ctx); err == nil {
		slashCmds = cat.SlashCommands
		for _, opt := range cat.ConfigOptions {
			if opt.Binding == "" || opt.Binding == "turn" {
				catalogTurnOpts = append(catalogTurnOpts, opt)
			}
		}
		catalogTurnRev = cat.CatalogRevision
	}

	// R10-P0-01 + R10-P1-02 + P1-01 (Round 8) + P0-01 (Round 7) + P1-02 (Round 9):
	// Serialize publication under strict lock order (attachOps -> sessionOps -> agentOps -> writeMu -> liveMu).
	// Revalidate immutable session incarnation, workspace/agent/executor/revision, plugin generation fence,
	// and live non-closed client identity BEFORE persisting native_session_id or publishing m.live[sess.ID]!
	// A rejected turn keeps its operation lock and reservation through reattachment.
	unlockSessPub := func() {}
	if reserved == nil {
		unlockSessPub = m.lockSessionOp(sess.ID)
	}
	unlockAgentPub := m.lockAgentOp(agentID)

	curSess, curSessErr := m.db.Sessions().Get(ctx, sess.ID)
	var pubErr error
	if curSessErr != nil {
		if errors.Is(curSessErr, storage.ErrNotFound) {
			pubErr = fmt.Errorf("%w: session %q was deleted during attach", ErrConflict, sess.ID)
		} else {
			pubErr = curSessErr
		}
	} else if !callerIsCreate && m.isSessionCreating(sess.ID) {
		pubErr = fmt.Errorf("%w: session %q is being recreated concurrently", ErrConflict, sess.ID)
	} else if m.currentSessionIncarnation(sess.ID) != startIncarnation {
		pubErr = fmt.Errorf("%w: session %q incarnation changed concurrently during attach (deleted or recreated)", ErrConflict, sess.ID)
	} else if derefStrPtr(curSess.WorkspaceID) != startWorkspaceID {
		pubErr = fmt.Errorf("%w: session %q workspace changed concurrently during attach (%q -> %q)", ErrConflict, sess.ID, startWorkspaceID, derefStrPtr(curSess.WorkspaceID))
	} else if curSess.CreatedAt != startCreatedAt {
		pubErr = fmt.Errorf("%w: session %q creation timestamp changed concurrently during attach", ErrConflict, sess.ID)
	} else if derefStrPtr(curSess.AgentID) != agentID {
		pubErr = fmt.Errorf("%w: session %q agent binding changed concurrently during attach (%q -> %q)", ErrConflict, sess.ID, agentID, derefStrPtr(curSess.AgentID))
	} else if curSess.Executor != startSessExecutor {
		pubErr = fmt.Errorf("%w: session %q executor changed concurrently during attach", ErrConflict, sess.ID)
	} else if curSess.Revision != startSessRev {
		pubErr = fmt.Errorf("%w: session %q revision changed concurrently during attach (%d -> %d)", ErrConflict, sess.ID, startSessRev, curSess.Revision)
	} else if aErr := validateAgentUnchanged(); aErr != nil {
		pubErr = aErr
	} else if startWorkspaceID != "" {
		wsRow, wErr := m.db.Workspaces().Get(ctx, startWorkspaceID)
		if wErr != nil || wsRow.Path != workspacePath {
			pubErr = fmt.Errorf("%w: session %q workspace path changed concurrently during attach", ErrConflict, sess.ID)
		}
	}
	if pubErr == nil {
		if curSup, supOK := m.supervisor.Get(supKey); !supOK || curSup != client || client.IsClosed() {
			pubErr = fmt.Errorf("%w: proxy client for session %q was stopped or replaced before publication", ErrConflict, sess.ID)
		}
	}
	if pubErr == nil {
		m.liveMu.RLock()
		if m.closed || m.pluginGen[canonExec] != startPluginGen {
			pubErr = fmt.Errorf("%w: plugin %q was stopped concurrently before publication", ErrConflict, canonExec)
		}
		m.liveMu.RUnlock()
	}
	if pubErr != nil {
		unlockAgentPub()
		unlockSessPub()
		revokeUnpublishedLease()
		teardownAttach(createRes.Session.StreamID)
		return pubErr
	}

	m.liveMu.RLock()
	alreadyLive := m.live[sess.ID] != nil && m.live[sess.ID].client != nil && !m.live[sess.ID].client.IsClosed()
	m.liveMu.RUnlock()
	if alreadyLive {
		unlockAgentPub()
		unlockSessPub()
		revokeUnpublishedLease()
		teardownAttach(createRes.Session.StreamID)
		return fmt.Errorf("%w: session %q already attached concurrently", ErrConflict, sess.ID)
	}

	if pendingNativeID != "" || clearedStaleNative {
		var dbNative any
		if pendingNativeID != "" {
			dbNative = pendingNativeID
		}
		res, nErr := writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
			UPDATE sessions SET native_session_id = ?, updated_at = datetime('now')
			WHERE id = ? AND revision = ?
		`, dbNative, sess.ID, startSessRev)
		var rowsAff int64
		if nErr == nil {
			rowsAff, nErr = res.RowsAffected()
		}
		if nErr != nil || rowsAff != 1 {
			unlockAgentPub()
			unlockSessPub()
			revokeUnpublishedLease()
			teardownAttach(createRes.Session.StreamID)
			if nErr != nil {
				return fmt.Errorf("session: persist native_session_id for %q: %w", sess.ID, nErr)
			}
			return fmt.Errorf("%w: session %q changed while persisting native_session_id (rows=%d)", ErrConflict, sess.ID, rowsAff)
		}
		if pendingNativeID != "" {
			nid := pendingNativeID
			sess.NativeSessionID = &nid
		} else {
			sess.NativeSessionID = nil
		}
	}

	// Never publish a live proxy with a provisional or failed credential.
	if hostLease != nil && hostLease.Activate != nil {
		if actErr := hostLease.Activate(ctx); actErr != nil {
			unlockAgentPub()
			unlockSessPub()
			revokeUnpublishedLease()
			teardownAttach(createRes.Session.StreamID)
			return fmt.Errorf("session: activate host services for %q: %w", sess.ID, actErr)
		}
	}

	// Re-verify supervisor identity right before taking liveMu.Lock so StopPluginClients cannot slip in.
	curSup, supOK := m.supervisor.Get(supKey)
	m.liveMu.Lock()
	if m.closed || m.pluginGen[canonExec] != startPluginGen || !supOK || curSup != client || client.IsClosed() {
		m.liveMu.Unlock()
		unlockAgentPub()
		unlockSessPub()
		revokeUnpublishedLease()
		teardownAttach(createRes.Session.StreamID)
		return fmt.Errorf("%w: plugin %q or client was stopped concurrently during publication", ErrConflict, canonExec)
	}
	if existingLive := m.live[sess.ID]; existingLive != nil && existingLive.client != nil && !existingLive.client.IsClosed() {
		m.liveMu.Unlock()
		unlockAgentPub()
		unlockSessPub()
		revokeUnpublishedLease()
		teardownAttach(createRes.Session.StreamID)
		return fmt.Errorf("%w: session %q already attached concurrently", ErrConflict, sess.ID)
	}
	turnOpts := createRes.Session.TurnConfigOptions
	turnRev := createRes.Session.TurnConfigRevision
	if turnOpts == nil && len(catalogTurnOpts) > 0 {
		turnOpts = catalogTurnOpts
		if turnRev == "" {
			turnRev = catalogTurnRev
		}
	}
	m.live[sess.ID] = &liveSession{
		client:             client,
		supervisorKey:      supKey,
		sessionScoped:      isSessionScoped,
		agentID:            agentID,
		agentHome:          resolvedHome,
		agentGen:           startAgentGen,
		agentFingerprint:   startAgentFP,
		executor:           canonExec,
		streamID:           createRes.Session.StreamID,
		workspacePath:      workspacePath,
		nativeSessionID:    derefStrPtr(sess.NativeSessionID),
		usageSourceKey:     srcKey,
		kindReg:            NewInteractionKindRegistry(),
		turnConfigOptions:  turnOpts,
		turnConfigRevision: turnRev,
		slashCommands:      slashCmds,
		hostLease:          hostLease,
	}
	if reserved != nil {
		fresh := m.live[sess.ID]
		fresh.activeTurnID = reserved.activeTurnID
		fresh.activeTurnNumber = reserved.activeTurnNumber
		fresh.activeTurnStarted = reserved.activeTurnStarted
	}
	delete(m.clientRetireOnZero, client)
	releaseAttachRefLocked()
	m.liveMu.Unlock()
	unlockAgentPub()
	unlockSessPub()

	_ = m.usage.BindSource(ctx, srcKey, isNewSource)
	return nil
}

// reconcileSessionsOnIntentionalStop atomically reconciles active turns, deliveries, pending
// interactions, approval inbox items, dependent SideChats, and running sessions inside ONE SQLite
// transaction per session — propagating ANY SQL/commit failure so callers NEVER return 200 on
// partial reconciliation (P1-02 Round 7).
func (m *Manager) reconcileSessionsOnIntentionalStop(ctx context.Context, sessionIDs []string, reason string) error {
	if len(sessionIDs) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(sessionIDs))
	unique := make([]string, 0, len(sessionIDs))
	for _, sid := range sessionIDs {
		if sid == "" {
			continue
		}
		if _, dup := seen[sid]; dup {
			continue
		}
		seen[sid] = struct{}{}
		unique = append(unique, sid)
	}

	reconcileCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	nowStr := time.Now().UTC().Format(time.RFC3339)
	errJSONBytes, _ := json.Marshal(map[string]string{"message": reason})
	errJSON := string(errJSONBytes)

	var firstErr error
	for _, sid := range unique {
		var cancelledInterIDs, stoppedTurnIDs []string
		txErr := func() error {
			m.writeMu.Lock()
			defer m.writeMu.Unlock()
			tx, err := m.db.Writer().BeginTx(reconcileCtx, nil)
			if err != nil {
				return err
			}
			defer tx.Rollback()
			// 1. Collect pending/resolving interactions for this session so approval inbox items close atomically.
			rows, err := tx.QueryContext(reconcileCtx, `
				SELECT id FROM proxy_interactions WHERE session_id = ? AND status IN ('pending', 'resolving')
			`, sid)
			if err != nil {
				_ = tx.Rollback()
				return err
			}
			for rows.Next() {
				var id string
				if sErr := rows.Scan(&id); sErr != nil {
					_ = rows.Close()
					_ = tx.Rollback()
					return sErr
				}
				cancelledInterIDs = append(cancelledInterIDs, id)
			}
			if err := rows.Close(); err != nil {
				_ = tx.Rollback()
				return err
			}
			// 2. Finalize all running/waiting turns atomically.
			stopped, err := tx.QueryContext(reconcileCtx, `
				UPDATE turns SET status = 'stopped', stop_reason = 'interrupted', error_json = ?, completed_at = ?
				WHERE session_id = ? AND status IN ('running', 'waiting_interaction')
				RETURNING id
			`, errJSON, nowStr, sid)
			if err != nil {
				_ = tx.Rollback()
				return err
			}
			for stopped.Next() {
				var id string
				if sErr := stopped.Scan(&id); sErr != nil {
					_ = stopped.Close()
					_ = tx.Rollback()
					return sErr
				}
				stoppedTurnIDs = append(stoppedTurnIDs, id)
			}
			if err := errors.Join(stopped.Err(), stopped.Close()); err != nil {
				_ = tx.Rollback()
				return err
			}
			// 3. Cancel pending/resolving interactions & close their approval inbox items.
			if len(cancelledInterIDs) > 0 {
				if _, err := tx.ExecContext(reconcileCtx, `
					UPDATE proxy_interactions
					SET status = 'cancelled', resolved_by = 'auto', resolved_at = ?, revision = revision + 1
					WHERE session_id = ? AND status IN ('pending', 'resolving')
				`, nowStr, sid); err != nil {
					_ = tx.Rollback()
					return err
				}
				for _, cid := range cancelledInterIDs {
					if _, err := tx.ExecContext(reconcileCtx, `
						UPDATE inbox_items
						SET status = 'cancelled', unread = 0, read_at = COALESCE(read_at, datetime('now')), read_generation = generation, closed_at = COALESCE(closed_at, datetime('now')), revision = revision + 1, updated_at = datetime('now')
						WHERE id = ? AND source_kind IN ('session.approval', 'session.question', 'approval', 'question') AND status = 'pending'
					`, "approval:"+cid); err != nil {
						_ = tx.Rollback()
						return err
					}
				}
			}
			// 4. Finalize running/dispatching tool deliveries.
			if _, err := tx.ExecContext(reconcileCtx, `
				UPDATE tool_deliveries SET state = 'stopped', updated_at = datetime('now')
				WHERE session_id = ? AND state IN ('running', 'dispatching')
			`, sid); err != nil {
				_ = tx.Rollback()
				return err
			}
			// 5. Close any dependent SideChats owned by this session (including any non-closed or non-null stream row).
			if _, err := tx.ExecContext(reconcileCtx, `
				UPDATE sidechat_transients SET state = 'closed', stream_id = NULL, updated_at = datetime('now')
				WHERE parent_session_id = ? AND (state <> 'closed' OR stream_id IS NOT NULL)
			`, sid); err != nil {
				_ = tx.Rollback()
				return err
			}
			// 6. Transition running/pending session cleanly to done.
			if _, err := tx.ExecContext(reconcileCtx, `
				UPDATE sessions SET status = 'done', revision = revision + 1, updated_at = datetime('now')
				WHERE id = ? AND status IN ('running', 'pending')
			`, sid); err != nil {
				_ = tx.Rollback()
				return err
			}
			return tx.Commit()
		}()
		if txErr != nil {
			if firstErr == nil {
				firstErr = fmt.Errorf("session: reconcile stopped session %q: %w", sid, txErr)
			}
			continue
		}

		// Clear live timers & publish updates ONLY after SQLite commit succeeded!
		if len(cancelledInterIDs) > 0 {
			m.liveMu.Lock()
			for _, cid := range cancelledInterIDs {
				if t, ok := m.timers[cid]; ok {
					t.Stop()
					delete(m.timers, cid)
				}
			}
			m.liveMu.Unlock()
			m.emitCancelledApprovals(reconcileCtx, sid, cancelledInterIDs)
		}
		if updated, gErr := m.GetSession(reconcileCtx, sid); gErr == nil {
			m.emitSessionUpdated(reconcileCtx, updated)
		}
		if m.bus != nil {
			for _, turnID := range stoppedTurnIDs {
				m.bus.Publish(bus.Event{
					Topic:     "session:turn-finished",
					SessionID: sid,
					Payload: map[string]any{
						"session_id": sid, "turn_id": turnID, "status": "stopped", "stop_reason": "interrupted", "error": reason,
					},
				})
			}
		}
	}
	return firstErr
}

// ActiveAgentSessionIDs returns the deduplicated sorted list of session IDs
// currently active/running for agentID (combining in-memory live sessions and
// persisted DB active turns/deliveries/interactions/sidechats).
func (m *Manager) ActiveAgentSessionIDs(ctx context.Context, agentID string) ([]string, error) {
	if agentID == "" {
		return []string{}, nil
	}
	seen := map[string]struct{}{}
	m.liveMu.RLock()
	for sid, ls := range m.live {
		if ls != nil && ls.agentID == agentID {
			seen[sid] = struct{}{}
		}
	}
	m.liveMu.RUnlock()

	rows, err := m.db.Reader().QueryContext(context.WithoutCancel(ctx), `
		SELECT DISTINCT s.id FROM sessions s
		LEFT JOIN turns t ON t.session_id = s.id AND t.status IN ('running', 'waiting_interaction')
		LEFT JOIN tool_deliveries td ON td.session_id = s.id AND td.state IN ('running', 'dispatching')
		LEFT JOIN proxy_interactions pi ON pi.session_id = s.id AND pi.status IN ('pending', 'resolving')
		LEFT JOIN sidechat_transients sc ON sc.parent_session_id = s.id AND (sc.state <> 'closed' OR sc.stream_id IS NOT NULL)
		WHERE s.agent_id = ? AND (s.status IN ('running', 'pending') OR t.id IS NOT NULL OR td.id IS NOT NULL OR pi.id IS NOT NULL OR sc.id IS NOT NULL)
	`, agentID)
	if err != nil {
		return nil, fmt.Errorf("session: query active sessions for agent %q: %w", agentID, err)
	}
	defer rows.Close()
	for rows.Next() {
		var sid string
		if sErr := rows.Scan(&sid); sErr != nil {
			return nil, fmt.Errorf("session: scan active session for agent %q: %w", agentID, sErr)
		}
		seen[sid] = struct{}{}
	}
	if rErr := rows.Err(); rErr != nil {
		return nil, fmt.Errorf("session: iterate active sessions for agent %q: %w", agentID, rErr)
	}
	out := make([]string, 0, len(seen))
	for sid := range seen {
		out = append(out, sid)
	}
	slices.Sort(out)
	return out, nil
}

// StopAgentClients terminates EVERY supervisor client associated with agentID — both the shared
// `agent:<id>` client (even when idle/cached!) AND every `session:<sid>` client & SideChat owned
// by that agent — and atomically reconciles SQLite state, returning any reconciliation error (P1-02).
func (m *Manager) StopAgentClients(ctx context.Context, agentID string) error {
	_, err := m.StopAgentClientsWithReport(ctx, agentID)
	return err
}

// StopAgentClientsWithReport performs StopAgentClients and returns the deduplicated
// sorted list of affected running session IDs (BE-2 / B6).
func (m *Manager) StopAgentClientsWithReport(ctx context.Context, agentID string) ([]string, error) {
	if agentID == "" {
		return []string{}, nil
	}
	m.bumpAgentGen(agentID)
	keysToStop := map[string]struct{}{
		agentSupervisorKey(agentID): {},
	}
	var stoppedClients []*proxy.Client
	seenSessions := map[string]struct{}{}

	m.liveMu.Lock()
	for sid, ls := range m.live {
		if ls == nil || ls.agentID != agentID {
			continue
		}
		seenSessions[sid] = struct{}{}
		if ls.supervisorKey != "" {
			keysToStop[ls.supervisorKey] = struct{}{}
		}
		if ls.client != nil {
			stoppedClients = append(stoppedClients, ls.client)
		}
		delete(m.live, sid)
	}
	for c, meta := range m.clientMeta {
		if meta.agentID == agentID {
			stoppedClients = append(stoppedClients, c)
			delete(m.clientMeta, c)
		}
	}
	for _, c := range stoppedClients {
		delete(m.clientMeta, c)
	}
	m.liveMu.Unlock()

	// P1-03 (Round 8): Locate ALL DB-persisted sessions owned by this agent that have running/pending
	// status, active turns, unfinished deliveries, pending/resolving interactions, OR open/non-null-stream
	// SideChats — and propagate ANY discovery error instead of ignoring it!
	var discoveryErr error
	rows, err := m.db.Reader().QueryContext(context.WithoutCancel(ctx), `
		SELECT DISTINCT s.id FROM sessions s
		LEFT JOIN turns t ON t.session_id = s.id AND t.status IN ('running', 'waiting_interaction')
		LEFT JOIN tool_deliveries td ON td.session_id = s.id AND td.state IN ('running', 'dispatching')
		LEFT JOIN proxy_interactions pi ON pi.session_id = s.id AND pi.status IN ('pending', 'resolving')
		LEFT JOIN sidechat_transients sc ON sc.parent_session_id = s.id AND (sc.state <> 'closed' OR sc.stream_id IS NOT NULL)
		WHERE s.agent_id = ? AND (s.status IN ('running', 'pending') OR t.id IS NOT NULL OR td.id IS NOT NULL OR pi.id IS NOT NULL OR sc.id IS NOT NULL)
	`, agentID)
	if err != nil {
		discoveryErr = fmt.Errorf("session: discover sessions for agent %q stop: %w", agentID, err)
	} else {
		for rows.Next() {
			var sid string
			if sErr := rows.Scan(&sid); sErr != nil {
				discoveryErr = fmt.Errorf("session: scan session for agent %q stop: %w", agentID, sErr)
				break
			}
			seenSessions[sid] = struct{}{}
		}
		if rErr := rows.Err(); rErr != nil && discoveryErr == nil {
			discoveryErr = fmt.Errorf("session: iterate sessions for agent %q stop: %w", agentID, rErr)
		}
		_ = rows.Close()
	}

	affectedSessionIDs := make([]string, 0, len(seenSessions))
	for sid := range seenSessions {
		affectedSessionIDs = append(affectedSessionIDs, sid)
	}
	slices.Sort(affectedSessionIDs)

	if m.supervisor != nil {
		for key := range keysToStop {
			_ = m.supervisor.Stop(ctx, key)
		}
		_, _ = m.supervisor.StopMatching(ctx, func(key string, c *proxy.Client) bool {
			if _, ok := keysToStop[key]; ok {
				return true
			}
			for _, sc := range stoppedClients {
				if sc == c {
					return true
				}
			}
			return false
		})
	}
	for _, c := range stoppedClients {
		if c != nil && !c.IsClosed() {
			_ = c.Close(ctx)
		}
	}
	reconcileErr := m.reconcileSessionsOnIntentionalStop(ctx, affectedSessionIDs, "agent runtime stopped")
	m.queueAgentStopped(affectedSessionIDs)
	if discoveryErr != nil {
		return affectedSessionIDs, discoveryErr
	}
	return affectedSessionIDs, reconcileErr
}

// StopPluginClients terminates ALL supervisor clients (executor, agent, and session scoped —
// INCLUDING idle cached clients after the last session was deleted!) running pluginID and
// atomically reconciles active SQLite state, propagating any SQL reconciliation error (P1-02).
func (m *Manager) StopPluginClients(ctx context.Context, pluginID string) error {
	canon := proxy.CanonicalProviderID(pluginID)
	keysToStop := map[string]struct{}{
		executorSupervisorKey(pluginID): {},
	}
	var stoppedClients []*proxy.Client
	var affectedSessionIDs []string
	matchedClients := map[*proxy.Client]bool{}

	m.liveMu.Lock()
	// R10-P1-02: Bump monotonic plugin generation atomically under liveMu BEFORE clearing/stopping
	// clients so any concurrent blocked publication is fenced and fails closed!
	m.pluginGen[canon]++
	for sid, ls := range m.live {
		if ls == nil {
			continue
		}
		matches := ls.executor == canon
		if !matches && ls.client != nil {
			if info, ok := ls.client.ServerInfo(); ok && (info.Plugin.ID == pluginID || proxy.CanonicalProviderID(info.Plugin.ID) == canon) {
				matches = true
			}
		}
		if !matches {
			continue
		}
		affectedSessionIDs = append(affectedSessionIDs, sid)
		if ls.agentID != "" {
			m.agentGen[ls.agentID]++
		}
		if ls.supervisorKey != "" {
			keysToStop[ls.supervisorKey] = struct{}{}
		}
		if ls.client != nil {
			stoppedClients = append(stoppedClients, ls.client)
			matchedClients[ls.client] = true
			delete(m.clientMeta, ls.client)
		}
		delete(m.live, sid)
	}
	for c, meta := range m.clientMeta {
		matches := meta.executor == canon
		if !matches && c != nil {
			if info, ok := c.ServerInfo(); ok && (info.Plugin.ID == pluginID || proxy.CanonicalProviderID(info.Plugin.ID) == canon) {
				matches = true
			}
		}
		if matches {
			stoppedClients = append(stoppedClients, c)
			matchedClients[c] = true
			if meta.agentID != "" {
				m.agentGen[meta.agentID]++
				keysToStop[agentSupervisorKey(meta.agentID)] = struct{}{}
			}
			delete(m.clientMeta, c)
		}
	}
	m.liveMu.Unlock()

	// P1-03 (Round 8): Durable retry discovery for plugin uninstall MUST include active turns,
	// unfinished tool deliveries, pending/resolving interactions, AND open or non-null-stream SideChats
	// (both running and idle) — and propagate discovery errors instead of ignoring them!
	var discoveryErr error
	rows, err := m.db.Reader().QueryContext(context.WithoutCancel(ctx), `
		SELECT DISTINCT s.id FROM sessions s
		LEFT JOIN agents a ON a.id = s.agent_id
		LEFT JOIN turns t ON t.session_id = s.id AND t.status IN ('running', 'waiting_interaction')
		LEFT JOIN tool_deliveries td ON td.session_id = s.id AND td.state IN ('running', 'dispatching')
		LEFT JOIN proxy_interactions pi ON pi.session_id = s.id AND pi.status IN ('pending', 'resolving')
		LEFT JOIN sidechat_transients sc ON sc.parent_session_id = s.id AND (sc.state <> 'closed' OR sc.stream_id IS NOT NULL)
		WHERE (s.executor IN (?, ?) OR a.plugin_id IN (?, ?) OR a.executor IN (?, ?))
		  AND (s.status IN ('running', 'pending') OR t.id IS NOT NULL OR td.id IS NOT NULL OR pi.id IS NOT NULL OR sc.id IS NOT NULL)
	`, pluginID, canon, pluginID, canon, pluginID, canon)
	if err != nil {
		discoveryErr = fmt.Errorf("session: discover sessions for plugin %q uninstall: %w", pluginID, err)
	} else {
		for rows.Next() {
			var sid string
			if sErr := rows.Scan(&sid); sErr != nil {
				discoveryErr = fmt.Errorf("session: scan session for plugin %q uninstall: %w", pluginID, sErr)
				break
			}
			affectedSessionIDs = append(affectedSessionIDs, sid)
		}
		if rErr := rows.Err(); rErr != nil && discoveryErr == nil {
			discoveryErr = fmt.Errorf("session: iterate sessions for plugin %q uninstall: %w", pluginID, rErr)
		}
		_ = rows.Close()
	}

	if m.supervisor != nil {
		for key := range keysToStop {
			_ = m.supervisor.Stop(ctx, key)
		}
		_, _ = m.supervisor.StopMatching(ctx, func(key string, c *proxy.Client) bool {
			if _, ok := keysToStop[key]; ok || matchedClients[c] {
				return true
			}
			if c != nil {
				if info, ok := c.ServerInfo(); ok && (info.Plugin.ID == pluginID || proxy.CanonicalProviderID(info.Plugin.ID) == canon) {
					return true
				}
			}
			return false
		})
	}
	for _, c := range stoppedClients {
		if c != nil && !c.IsClosed() {
			_ = c.Close(ctx)
		}
	}
	reconcileErr := m.reconcileSessionsOnIntentionalStop(ctx, affectedSessionIDs, "plugin uninstalled")
	if discoveryErr != nil {
		return discoveryErr
	}
	return reconcileErr
}

// mergeSessionJSONFields merges partial session_config / turn_config JSON atomically
// and enforces optional expectedRev CAS inside a single SQLite write transaction (P1-01, P1-12, P1-14).
func (m *Manager) mergeSessionJSONFields(ctx context.Context, sessionID string, sessionCfgPatch, turnCfgPatch, forkOrigin map[string]any, expectedRev *int) error {
	if m.isSessionCreating(sessionID) {
		return fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	return m.mergeSessionJSONFieldsInternal(ctx, sessionID, sessionCfgPatch, turnCfgPatch, forkOrigin, expectedRev)
}

func (m *Manager) mergeSessionJSONFieldsInternal(ctx context.Context, sessionID string, sessionCfgPatch, turnCfgPatch, forkOrigin map[string]any, expectedRev *int) error {
	unlock := m.lockSessionOp(sessionID)
	defer unlock()
	m.writeMu.Lock()
	defer m.writeMu.Unlock()

	tx, err := m.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	var curSessJSON, curTurnJSON, curModel sql.NullString
	var curRev int
	var executor string
	if err := tx.QueryRowContext(ctx, `SELECT session_config_json, turn_config_json, revision, executor, model FROM sessions WHERE id = ?`, sessionID).Scan(&curSessJSON, &curTurnJSON, &curRev, &executor, &curModel); err != nil {
		_ = tx.Rollback()
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if expectedRev != nil && curRev != *expectedRev {
		_ = tx.Rollback()
		return revisionMismatch("mergeSessionJSONFields", *expectedRev, curRev)
	}

	if executor == "claude" {
		sessionCfgPatch, turnCfgPatch = splitClaudeConfig(sessionCfgPatch, turnCfgPatch)
	}
	nextSessJSON := curSessJSON
	if sessionCfgPatch != nil {
		merged := map[string]any{}
		if curSessJSON.Valid && curSessJSON.String != "" {
			_ = json.Unmarshal([]byte(curSessJSON.String), &merged)
		}
		for k, v := range sessionCfgPatch {
			merged[k] = v
		}
		if executor == "claude" {
			delete(merged, "permission_mode")
			delete(merged, "approval_mode")
		}
		raw, err := json.Marshal(merged)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		nextSessJSON = sql.NullString{String: string(raw), Valid: true}
	}
	syncCols := extractTurnConfigLegacyColumns(executor, turnCfgPatch)
	nextTurnJSON := curTurnJSON
	if turnCfgPatch != nil {
		merged := map[string]any{}
		if curTurnJSON.Valid && curTurnJSON.String != "" {
			_ = json.Unmarshal([]byte(curTurnJSON.String), &merged)
		}
		prevModel := ""
		if curModel.Valid {
			prevModel = strings.TrimSpace(curModel.String)
		} else if oldM, ok := merged["model"]; ok && oldM != nil {
			prevModel = strings.TrimSpace(fmt.Sprint(oldM))
		}
		for k, v := range turnCfgPatch {
			merged[k] = v
		}
		if syncCols.modelSet && !syncCols.effortSet && syncCols.model.String != prevModel {
			advertisedOpts := m.snapshotAdvertisedTurnOptions(sessionID)
			if len(collectExistingThinkingKeys(turnCfgPatch, advertisedOpts)) == 0 {
				for _, key := range collectExistingThinkingKeys(merged, advertisedOpts) {
					delete(merged, key)
				}
				syncCols.effortSet = true
				syncCols.effort = sql.NullString{}
			}
		}
		raw, err := json.Marshal(merged)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		nextTurnJSON = sql.NullString{String: string(raw), Valid: true}
	}

	if sessionCfgPatch != nil || turnCfgPatch != nil {
		// Keep legacy columns in sync with turn_config_json on the same revision
		// so subsequent turn dispatch respects whichever control was updated last.
		res, err := tx.ExecContext(ctx, `
			UPDATE sessions
			SET session_config_json = ?, turn_config_json = ?,
			    model = CASE WHEN ? THEN ? ELSE model END,
			    thinking_effort = CASE WHEN ? THEN ? ELSE thinking_effort END,
			    approval_mode = CASE WHEN ? THEN ? ELSE approval_mode END,
			    service_tier = CASE WHEN ? THEN ? ELSE service_tier END,
			    revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND revision = ?
		`, nextSessJSON, nextTurnJSON,
			syncCols.modelSet, syncCols.model,
			syncCols.effortSet, syncCols.effort,
			syncCols.modeSet, syncCols.mode,
			syncCols.tierSet, syncCols.tier,
			sessionID, curRev)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			_ = tx.Rollback()
			return ErrRevisionMismatch
		}
	}
	if forkOrigin != nil {
		raw, err := json.Marshal(forkOrigin)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE sessions SET fork_origin_json = ?, updated_at = datetime('now') WHERE id = ?`, string(raw), sessionID); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

type legacyTurnColumnSync struct {
	modelSet, effortSet, modeSet, tierSet bool
	model, effort, mode, tier             sql.NullString
}

func optionalTrimmedNullString(v any) (sql.NullString, bool) {
	if v == nil {
		return sql.NullString{}, true
	}
	s, ok := v.(string)
	if !ok {
		return sql.NullString{}, false
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return sql.NullString{}, true
	}
	return sql.NullString{String: s, Valid: true}, true
}

func extractTurnConfigLegacyColumns(executor string, patch map[string]any) legacyTurnColumnSync {
	var out legacyTurnColumnSync
	if patch == nil {
		return out
	}
	if v, ok := patch["model"]; ok {
		if ns, valid := optionalTrimmedNullString(v); valid {
			out.modelSet, out.model = true, ns
		}
	}
	for _, key := range knownThinkingOptionIDs {
		if v, ok := patch[key]; ok {
			if ns, valid := optionalTrimmedNullString(v); valid {
				out.effortSet, out.effort = true, ns
				break
			}
		}
	}
	if proxy.CanonicalProviderID(executor) == "claude" {
		if mode, changed := claudeApprovalSelection(patch); changed {
			out.modeSet = true
			if s := strings.TrimSpace(mode); s != "" {
				out.mode = sql.NullString{String: s, Valid: true}
			}
		}
	} else if v, ok := patch["approval_mode"]; ok {
		if ns, valid := optionalTrimmedNullString(v); valid {
			out.modeSet, out.mode = true, ns
		}
	}
	if v, ok := patch["service_tier"]; ok {
		if ns, valid := optionalTrimmedNullString(v); valid {
			out.tierSet, out.tier = true, ns
		}
	} else if v, ok := patch["fast"]; ok {
		if v == nil {
			out.tierSet = true
		} else if b, isBool := v.(bool); isBool {
			out.tierSet = true
			if b {
				out.tier = sql.NullString{String: "fast", Valid: true}
			}
		}
	}
	return out
}

func (m *Manager) snapshotAdvertisedTurnOptions(sessionID string) []proxy.ConfigOption {
	m.liveMu.RLock()
	defer m.liveMu.RUnlock()
	if ls := m.live[sessionID]; ls != nil && len(ls.turnConfigOptions) > 0 {
		return append([]proxy.ConfigOption(nil), ls.turnConfigOptions...)
	}
	return nil
}

func collectExistingThinkingKeys(merged map[string]any, advertisedOpts []proxy.ConfigOption) []string {
	var existingKeys []string
	for _, key := range knownThinkingOptionIDs {
		if _, exists := merged[key]; exists {
			existingKeys = append(existingKeys, key)
		}
	}
	for _, opt := range advertisedOpts {
		if isThinkingOptionRole(opt.Role) && opt.ID != "" {
			if _, exists := merged[opt.ID]; exists && !slices.Contains(existingKeys, opt.ID) {
				existingKeys = append(existingKeys, opt.ID)
			}
		}
	}
	return existingKeys
}

// syncLegacyTurnConfig keeps existing matching keys in sessions.turn_config_json aligned
// with a legacy WS setter (session:set_model/set_effort/set_mode/set_service_tier) without
// mutating PatchSession or bumping the session revision a second time.
func (m *Manager) syncLegacyTurnConfig(ctx context.Context, updated storage.Session, field, rawVal string) {
	val := strings.TrimSpace(rawVal)
	emitNeeded := false

	func() {
		unlock := m.lockSessionOp(updated.ID)
		defer unlock()
		m.writeMu.Lock()
		defer m.writeMu.Unlock()

		var curTurnJSON sql.NullString
		if err := m.db.Writer().QueryRowContext(
			ctx,
			`SELECT turn_config_json FROM sessions WHERE id = ? AND revision = ?`,
			updated.ID, updated.Revision,
		).Scan(&curTurnJSON); err != nil || !curTurnJSON.Valid || strings.TrimSpace(curTurnJSON.String) == "" {
			return
		}
		var merged map[string]any
		if err := json.Unmarshal([]byte(curTurnJSON.String), &merged); err != nil || len(merged) == 0 {
			return
		}
		changed := false
		switch field {
		case "model":
			cur, exists := merged["model"]
			modelChanged := false
			if exists {
				if val == "" {
					delete(merged, "model")
					changed = true
					modelChanged = strings.TrimSpace(fmt.Sprint(cur)) != ""
				} else if cur != val {
					merged["model"] = val
					changed = true
					modelChanged = true
				}
			} else if updated.ThinkingEffort == nil {
				modelChanged = true
			}
			if modelChanged {
				for _, key := range collectExistingThinkingKeys(merged, m.snapshotAdvertisedTurnOptions(updated.ID)) {
					delete(merged, key)
					changed = true
				}
			}
		case "thinking_effort":
			advertisedOpts := m.snapshotAdvertisedTurnOptions(updated.ID)
			existingKeys := collectExistingThinkingKeys(merged, advertisedOpts)
			if len(existingKeys) > 0 {
				if val == "" {
					for _, key := range existingKeys {
						delete(merged, key)
					}
					changed = true
				} else {
					targetID := existingKeys[0]
					if len(advertisedOpts) > 0 {
						selectedModel := ""
						if curModel, ok := merged["model"]; ok && curModel != nil {
							selectedModel = strings.TrimSpace(fmt.Sprint(curModel))
						} else if updated.Model != nil {
							selectedModel = strings.TrimSpace(*updated.Model)
						}
						if resolved, ok := resolveLegacyThinkingOptionIDForModel(advertisedOpts, selectedModel, val); ok {
							targetID = resolved
						}
					}
					for _, key := range existingKeys {
						if key != targetID {
							delete(merged, key)
							changed = true
						}
					}
					if merged[targetID] != val {
						merged[targetID] = val
						changed = true
					}
				}
			}
		case "approval_mode":
			if proxy.CanonicalProviderID(updated.Executor) == "claude" {
				if cur, exists := merged["permission_mode"]; exists {
					nextMode := claudePermissionMode(val, merged)
					if cur != nextMode {
						merged["permission_mode"] = nextMode
						changed = true
					}
				}
				if _, exists := merged["approval_mode"]; exists {
					delete(merged, "approval_mode")
					changed = true
				}
			} else if cur, exists := merged["approval_mode"]; exists {
				if val == "" {
					delete(merged, "approval_mode")
					changed = true
				} else if cur != val {
					merged["approval_mode"] = val
					changed = true
				}
			}
		case "service_tier":
			if cur, exists := merged["service_tier"]; exists {
				if val == "" {
					delete(merged, "service_tier")
					changed = true
				} else if cur != val {
					merged["service_tier"] = val
					changed = true
				}
			}
			if cur, exists := merged["fast"]; exists {
				nextFast := val == "fast"
				if cur != nextFast {
					merged["fast"] = nextFast
					changed = true
				}
			}
		}
		if !changed {
			return
		}
		raw, err := json.Marshal(merged)
		if err != nil {
			return
		}
		if res, err := m.db.Writer().ExecContext(
			ctx,
			`UPDATE sessions SET turn_config_json = ? WHERE id = ? AND revision = ?`,
			string(raw), updated.ID, updated.Revision,
		); err == nil {
			if n, _ := res.RowsAffected(); n > 0 {
				emitNeeded = true
			}
		}
	}()

	if emitNeeded {
		m.emitSessionUpdated(ctx, updated)
	}
}

func (m *Manager) ListSessions(ctx context.Context, filter storage.SessionArchiveFilter) ([]storage.Session, error) {
	return m.db.Sessions().List(ctx, filter)
}

func (m *Manager) GetSession(ctx context.Context, id string) (storage.Session, error) {
	s, err := m.db.Sessions().Get(ctx, id)
	if errors.Is(err, storage.ErrNotFound) {
		return storage.Session{}, ErrNotFound
	}
	return s, err
}

func (m *Manager) RenameSession(ctx context.Context, id, name string, expectedRev *int) (storage.Session, error) {
	if m.isSessionCreating(id) {
		return storage.Session{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, id)
	}
	// P1-01 (Round 5): Serialize ALL session revision-mutating write paths under lockSessionOp!
	unlock := m.lockSessionOp(id)
	defer unlock()

	s, err := m.GetSession(ctx, id)
	if err != nil {
		return storage.Session{}, err
	}
	if expectedRev != nil && s.Revision != *expectedRev {
		return storage.Session{}, revisionMismatch("RenameSession", *expectedRev, s.Revision)
	}
	n := name
	s.Name = &n
	updated, err := m.db.Sessions().Update(ctx, s)
	if err != nil {
		return storage.Session{}, mapStorageErr(err)
	}
	if ls := m.getLiveSession(id); ls != nil && ls.client != nil && ls.client.HasCapability(proxy.CapSessionRename) {
		_, _ = ls.client.SessionRename(ctx, proxy.SessionRenameParams{
			SessionID: id, StreamID: ls.streamID, Name: name,
		})
	}
	m.emitSessionUpdated(ctx, updated)
	return updated, nil
}

func (m *Manager) ArchiveSession(ctx context.Context, id string, archived bool, expectedRev int) (storage.Session, error) {
	if m.isSessionCreating(id) {
		return storage.Session{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, id)
	}
	unlock := m.lockSessionOp(id)
	defer unlock()

	updated, err := m.db.Sessions().SetArchived(ctx, id, archived, expectedRev)
	if err != nil {
		return storage.Session{}, mapStorageErr(err)
	}
	m.emitSessionUpdated(ctx, updated)
	return updated, nil
}

type SessionPatch struct {
	Name             *string
	Status           *string
	Completed        *bool
	TaskID           **string
	AgentID          *string
	ApprovalMode     *string
	Model            *string
	ThinkingEffort   *string
	ServiceTier      *string
	Pinned           *bool
	Unread           *bool
	Later            *bool
	RemindAt         **string
	WorktreeOutcome  *string
	ExpectedRevision *int
}

// PatchSession updates session metadata atomically preserving M1 CAS, pinned_at, later_at, and completed_at (P0-02, P1-14).
func (m *Manager) PatchSession(ctx context.Context, id string, patch SessionPatch) (storage.Session, error) {
	if m.isSessionCreating(id) {
		return storage.Session{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, id)
	}
	unlock := m.lockSessionOp(id)
	defer unlock()
	return m.patchSessionLocked(ctx, id, patch)
}

func revisionMismatch(caller string, expected, actual int) error {
	slog.Warn("session: revision mismatch", "caller", caller, "expected", expected, "actual", actual)
	return fmt.Errorf("%w: expected revision %d, actual %d", ErrRevisionMismatch, expected, actual)
}

// Compare and update only the requested field in one statement. Proxy notifications
// may arrive while a session operation is in progress, outside lockSessionOp.
func (m *Manager) updateSessionFlag(ctx context.Context, id string, patch SessionPatch) (storage.Session, error) {
	s, _, err := m.updateSessionFlagChanged(ctx, id, patch)
	return s, err
}

func (m *Manager) updateSessionFlagChanged(ctx context.Context, id string, patch SessionPatch) (storage.Session, bool, error) {
	query := `UPDATE sessions SET unread = ?1, revision = revision + 1
		WHERE id = ?2 AND unread <> ?1`
	var value any
	if patch.Status != nil {
		query = `UPDATE sessions SET status = ?1, revision = revision + 1, updated_at = datetime('now')
			WHERE id = ?2 AND status <> ?1`
		value = normalizeSessionStatus(*patch.Status)
	} else {
		value = *patch.Unread
	}
	res, err := writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), query, value, id)
	if err != nil {
		return storage.Session{}, false, mapStorageErr(err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return storage.Session{}, false, err
	}
	s, err := m.GetSession(ctx, id)
	changed := n != 0
	if err == nil && changed {
		m.emitSessionUpdated(ctx, s)
		if patch.Unread != nil {
			m.emitAttentionBadge(ctx)
		}
	}
	return s, changed, err
}

func (m *Manager) patchSessionLocked(ctx context.Context, id string, patch SessionPatch) (storage.Session, error) {
	if (patch.Unread != nil && patch == (SessionPatch{Unread: patch.Unread})) ||
		(patch.Status != nil && patch == (SessionPatch{Status: patch.Status})) {
		return m.updateSessionFlag(ctx, id, patch)
	}
	s, err := m.GetSession(ctx, id)
	if err != nil {
		return storage.Session{}, err
	}
	if patch.ExpectedRevision != nil && s.Revision != *patch.ExpectedRevision {
		return storage.Session{}, revisionMismatch("PatchSession", *patch.ExpectedRevision, s.Revision)
	}
	if patch.Later != nil && *patch.Later && s.Status != "done" {
		return storage.Session{}, ErrNotDone
	}

	nowStr := time.Now().UTC().Format(time.RFC3339)
	if patch.Name != nil {
		v := *patch.Name
		s.Name = &v
	}
	if patch.Status != nil {
		st := normalizeSessionStatus(*patch.Status)
		s.Status = st
	}
	if patch.Completed != nil {
		if *patch.Completed {
			s.CompletedAt = &nowStr
		} else {
			s.CompletedAt = nil
		}
	}
	if patch.ApprovalMode != nil {
		v := *patch.ApprovalMode
		s.ApprovalMode = &v
	}
	if patch.Model != nil {
		prev := ""
		if s.Model != nil {
			prev = strings.TrimSpace(*s.Model)
		}
		v := *patch.Model
		s.Model = &v
		if patch.ThinkingEffort == nil && strings.TrimSpace(v) != prev {
			s.ThinkingEffort = nil
		}
	}
	if patch.ThinkingEffort != nil {
		v := *patch.ThinkingEffort
		if v == "" {
			s.ThinkingEffort = nil
		} else {
			s.ThinkingEffort = &v
		}
	}
	if patch.ServiceTier != nil {
		v := *patch.ServiceTier
		if v == "" {
			s.ServiceTier = nil
		} else {
			s.ServiceTier = &v
		}
	}
	if patch.Pinned != nil {
		s.Pinned = *patch.Pinned
		if *patch.Pinned {
			s.PinnedAt = &nowStr
		} else {
			s.PinnedAt = nil
		}
	}
	if patch.Unread != nil {
		s.Unread = *patch.Unread
	}
	if patch.Later != nil {
		s.Later = *patch.Later
		if *patch.Later {
			s.LaterAt = &nowStr
		} else {
			s.LaterAt = nil
			s.RemindAt = nil
		}
	}
	if patch.RemindAt != nil {
		s.RemindAt = *patch.RemindAt
	}

	// P1-12: Execute ALL field mutations, FK validations, and optimistic revision CAS inside ONE
	// single SQLite write transaction so an invalid task/agent FK NEVER partially mutates name or bumps revision!
	taskIDVal := s.TaskID
	if patch.TaskID != nil {
		taskIDVal = *patch.TaskID
	}
	agentIDVal := s.AgentID
	agentChanged := false
	if patch.AgentID != nil {
		v := *patch.AgentID
		prevAgent := ""
		if s.AgentID != nil {
			prevAgent = *s.AgentID
		}
		if v != prevAgent {
			agentChanged = true
		}
		agentIDVal = &v
	}
	// P0-02 (Round 6 & Round 7): Reject rebinding a session while the session OR any dependent SideChat
	// has an active turn; collect dependent SideChat IDs to atomically close & detach on idle rebind!
	var dependentSidechatIDs []string
	if agentChanged {
		m.liveMu.RLock()
		activeLS := m.live[id]
		hasActiveTurn := activeLS != nil && activeLS.activeTurnID != ""
		m.liveMu.RUnlock()
		if hasActiveTurn || s.Status == "running" {
			return storage.Session{}, fmt.Errorf("%w: cannot rebind agent while a turn is active", ErrSessionBusy)
		}
	}
	worktreeOutcomeVal := s.WorktreeOutcome
	if patch.WorktreeOutcome != nil {
		v := *patch.WorktreeOutcome
		worktreeOutcomeVal = &v
	}
	pinnedInt := 0
	if s.Pinned {
		pinnedInt = 1
	}
	unreadInt := 0
	if s.Unread {
		unreadInt = 1
	}
	laterInt := 0
	if s.Later {
		laterInt = 1
	}

	txErr := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if patch.TaskID != nil && *patch.TaskID != nil && **patch.TaskID != "" {
			var exists int
			if err := tx.QueryRowContext(ctx, `SELECT 1 FROM tasks WHERE id = ?`, **patch.TaskID).Scan(&exists); err != nil {
				_ = tx.Rollback()
				if errors.Is(err, sql.ErrNoRows) {
					return fmt.Errorf("%w: task %q not found", ErrNotFound, **patch.TaskID)
				}
				return err
			}
		}
		if patch.AgentID != nil && *patch.AgentID != "" {
			var agPlugin, agExec string
			var agEnabled int
			if err := tx.QueryRowContext(ctx, `SELECT plugin_id, executor, enabled FROM agents WHERE id = ?`, *patch.AgentID).Scan(&agPlugin, &agExec, &agEnabled); err != nil {
				_ = tx.Rollback()
				if errors.Is(err, sql.ErrNoRows) {
					return fmt.Errorf("%w: agent %q not found", ErrNotFound, *patch.AgentID)
				}
				return err
			}
			// P0-02 + P1-02 (Round 6): Reject disabled agent or executor-mismatched agent on rebind!
			if agEnabled == 0 {
				_ = tx.Rollback()
				return fmt.Errorf("%w: agent %q is disabled", ErrInvalidArgument, *patch.AgentID)
			}
			if s.Executor != "" &&
				proxy.CanonicalProviderID(agPlugin) != proxy.CanonicalProviderID(s.Executor) &&
				proxy.CanonicalProviderID(agExec) != proxy.CanonicalProviderID(s.Executor) {
				_ = tx.Rollback()
				return fmt.Errorf("%w: agent %q (plugin=%q) does not match session executor %q", ErrInvalidArgument, *patch.AgentID, agPlugin, s.Executor)
			}
		}
		if agentChanged {
			// P0-02 (Round 7): Inspect all dependent SideChats atomically inside the rebind transaction!
			scRows, err := tx.QueryContext(ctx, `
				SELECT id, state FROM sidechat_transients WHERE parent_session_id = ? AND state <> 'closed'
			`, id)
			if err != nil {
				_ = tx.Rollback()
				return err
			}
			for scRows.Next() {
				var scID, scState string
				if sErr := scRows.Scan(&scID, &scState); sErr != nil {
					_ = scRows.Close()
					_ = tx.Rollback()
					return sErr
				}
				if scState == "running" || m.hasActiveTurn(scID) {
					_ = scRows.Close()
					_ = tx.Rollback()
					return fmt.Errorf("%w: cannot rebind agent while sidechat %q has an active turn", ErrSessionBusy, scID)
				}
				dependentSidechatIDs = append(dependentSidechatIDs, scID)
			}
			if err := scRows.Close(); err != nil {
				_ = tx.Rollback()
				return err
			}
			if len(dependentSidechatIDs) > 0 {
				if _, err := tx.ExecContext(ctx, `
					UPDATE sidechat_transients SET state = 'closed', stream_id = NULL, updated_at = datetime('now')
					WHERE parent_session_id = ? AND state <> 'closed'
				`, id); err != nil {
					_ = tx.Rollback()
					return err
				}
			}
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE sessions
			SET name = ?, status = ?, task_id = ?, agent_id = ?,
			    approval_mode = ?, model = ?, thinking_effort = ?, service_tier = ?,
			    pinned = ?, pinned_at = ?, unread = ?, later = ?, later_at = ?, remind_at = ?,
			    completed_at = ?, worktree_outcome = ?,
			    revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND revision = ?
		`,
			nullStrPtr(s.Name), s.Status, nullStrPtr(taskIDVal), nullStrPtr(agentIDVal),
			nullStrPtr(s.ApprovalMode), nullStrPtr(s.Model), nullStrPtr(s.ThinkingEffort), nullStrPtr(s.ServiceTier),
			pinnedInt, nullStrPtr(s.PinnedAt), unreadInt, laterInt, nullStrPtr(s.LaterAt), nullStrPtr(s.RemindAt),
			nullStrPtr(s.CompletedAt), nullStrPtr(worktreeOutcomeVal),
			id, s.Revision,
		)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			var actual int
			readErr := tx.QueryRowContext(ctx, "SELECT revision FROM sessions WHERE id = ?", id).Scan(&actual)
			_ = tx.Rollback()
			if readErr == nil {
				return revisionMismatch("PatchSession", s.Revision, actual)
			}
			return ErrRevisionMismatch
		}
		return tx.Commit()
	}()
	if txErr != nil {
		return storage.Session{}, mapStorageErr(txErr)
	}

	// P0-02 (Round 6 & Round 7): When agent binding changed on a live session, atomically detach & close
	// BOTH the parent's old live handle AND every dependent SideChat's live handle while holding lockSessionOp!
	if agentChanged {
		for _, scID := range dependentSidechatIDs {
			if scLS := m.takeLiveSession(scID); scLS != nil && scLS.client != nil && !scLS.client.IsClosed() && scLS.streamID != "" {
				closeCtx, closeCancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
				_, _ = scLS.client.SidechatClose(closeCtx, proxy.SidechatCloseParams{
					SidechatID: scID,
					StreamID:   scLS.streamID,
				})
				closeCancel()
			}
		}
		if oldLS := m.takeLiveSession(id); oldLS != nil {
			if oldLS.client != nil && !oldLS.client.IsClosed() {
				closeCtx, closeCancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
				_, _ = oldLS.client.SessionClose(closeCtx, id, oldLS.streamID)
				closeCancel()
			}
			// R10-P1-01 + R10-P1-03 + R10-P2-01: Identity-checked, ref-aware teardown + clientMeta cleanup!
			m.releaseLiveSessionClient(ctx, oldLS)
		}
	}

	updated, err := m.GetSession(ctx, id)
	if err != nil {
		return storage.Session{}, err
	}
	m.emitSessionUpdated(ctx, updated)
	if patch.Unread != nil {
		m.emitAttentionBadge(ctx)
	}
	return updated, nil
}

// MoveSessionWorkspace moves an idle session to another workspace, clearing native_session_id
// and detaching any live proxy session so the next turn starts cleanly in the new workspace.
func (m *Manager) MoveSessionWorkspace(ctx context.Context, sessionID, workspaceID string) (storage.Session, error) {
	sessionID = strings.TrimSpace(sessionID)
	workspaceID = strings.TrimSpace(workspaceID)
	if sessionID == "" || workspaceID == "" {
		return storage.Session{}, fmt.Errorf("%w: session_id and workspace_id are required", ErrInvalidArgument)
	}
	if m.isSessionCreating(sessionID) {
		return storage.Session{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	unlock := m.lockSessionOp(sessionID)
	defer unlock()

	sess, err := m.GetSession(ctx, sessionID)
	if err != nil {
		return storage.Session{}, err
	}
	if derefStrPtr(sess.WorkspaceID) == workspaceID {
		return sess, nil
	}
	if _, err := m.db.Workspaces().Get(ctx, workspaceID); err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return storage.Session{}, fmt.Errorf("%w: workspace %q not found", ErrNotFound, workspaceID)
		}
		return storage.Session{}, err
	}
	if sess.WorktreePath != nil && strings.TrimSpace(*sess.WorktreePath) != "" {
		return storage.Session{}, fmt.Errorf("%w: a conversation in a worktree cannot change workspace", ErrConflict)
	}
	if m.hasActiveTurn(sessionID) || sess.Status == "running" {
		return storage.Session{}, fmt.Errorf("%w: cannot change workspace while a turn is running", ErrSessionBusy)
	}
	var runningCount int
	if qErr := m.db.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM turns WHERE session_id = ? AND status IN ('running', 'waiting_interaction')`,
		sessionID,
	).Scan(&runningCount); qErr == nil && runningCount > 0 {
		return storage.Session{}, fmt.Errorf("%w: cannot change workspace while a turn is running", ErrSessionBusy)
	}

	m.bumpSessionIncarnation(sessionID)
	_, err = writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
		UPDATE sessions
		SET workspace_id = ?, native_session_id = NULL, revision = revision + 1, updated_at = datetime('now')
		WHERE id = ?
	`, workspaceID, sessionID)
	if err != nil {
		return storage.Session{}, err
	}

	if oldLS := m.takeLiveSession(sessionID); oldLS != nil {
		if oldLS.client != nil && !oldLS.client.IsClosed() {
			closeCtx, closeCancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			_, _ = oldLS.client.SessionClose(closeCtx, sessionID, oldLS.streamID)
			closeCancel()
		}
		m.releaseLiveSessionClient(ctx, oldLS)
	}

	updated, err := m.GetSession(ctx, sessionID)
	if err != nil {
		return storage.Session{}, err
	}
	m.emitSessionUpdated(ctx, updated)
	return updated, nil
}

// normalizeSessionStatus maps any internal/proxy state strictly to the closed 5-value
// @gian/shared SessionStatus union: 'new' | 'running' | 'pending' | 'error' | 'done' (P1-22).
func normalizeSessionStatus(st string) string {
	switch st {
	case "new", "running", "pending", "error", "done":
		return st
	case "waiting_interaction":
		return "pending"
	case "idle", "completed", "stopped", "abandoned":
		return "done"
	case "stale", "closed":
		return "error"
	default:
		return "done"
	}
}

func (m *Manager) RecoverSession(ctx context.Context, sessionID string) (storage.Session, error) {
	return m.recoverSession(ctx, sessionID, false)
}

func (m *Manager) recoverSession(ctx context.Context, sessionID string, force bool) (storage.Session, error) {
	return m.recoverSessionIfCurrent(ctx, sessionID, force, nil)
}

func (m *Manager) recoverSessionIfCurrent(ctx context.Context, sessionID string, force bool, expected *liveSession) (storage.Session, error) {
	// P0-01 (Round 9): Never race against or adopt an in-flight CreateSession!
	if m.isSessionCreating(sessionID) {
		return storage.Session{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	// P1-01 (Round 9): Serialize per-session proxy recovery/attachment ownership so concurrent
	// recoveries cannot spawn colliding session-scoped clients or stop each other's replacements!
	unlockAttach := m.lockSessionAttach(sessionID)
	defer unlockAttach()
	if done := m.streamFaultDone(sessionID); done != nil {
		select {
		case <-done:
		case <-ctx.Done():
			return storage.Session{}, ctx.Err()
		}
	}
	if m.isSessionCreating(sessionID) {
		return storage.Session{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}

	sess, err := m.GetSession(ctx, sessionID)
	if err != nil {
		return storage.Session{}, err
	}
	origAgentID := derefStrPtr(sess.AgentID)
	origRev := sess.Revision
	// P1-02 (Round 6): Enforce agent.Enabled == true on session recovery/reconnect!
	if origAgentID != "" {
		ag, agErr := m.db.Agents().Get(ctx, origAgentID)
		if agErr != nil {
			if errors.Is(agErr, storage.ErrNotFound) {
				return storage.Session{}, fmt.Errorf("%w: bound agent %q not found", ErrNotFound, origAgentID)
			}
			return storage.Session{}, agErr
		}
		if !ag.Enabled {
			return storage.Session{}, fmt.Errorf("%w: agent %q is disabled", ErrInvalidArgument, ag.ID)
		}
	}

	// P1-03 (Round 9): Inspect current live state & active turn/interaction status BEFORE deciding
	// whether to attach or update status. Reject busy recovery when a session is already live with
	// an active turn, running/pending status, or active DB turn/interaction!
	m.liveMu.RLock()
	curLive := m.live[sessionID]
	liveHealthy := curLive != nil && curLive.streamFaultDone == nil && curLive.client != nil &&
		curLive.client.StreamReady(sessionID, curLive.streamID) && curLive.agentID == origAgentID
	liveBusy := curLive != nil && curLive.activeTurnID != ""
	staleLive := curLive != nil && !liveHealthy
	m.liveMu.RUnlock()

	if expected != nil && curLive != expected {
		return storage.Session{}, ErrConflict
	}
	if liveBusy {
		return storage.Session{}, fmt.Errorf("%w: cannot recover session %q while a turn is active", ErrSessionBusy, sessionID)
	}
	if liveHealthy {
		if sess.Status == "running" || sess.Status == "pending" {
			return storage.Session{}, fmt.Errorf("%w: cannot recover already-live %s session %q", ErrSessionBusy, sess.Status, sessionID)
		}
		var activeRows int
		if qErr := m.db.Reader().QueryRowContext(ctx, `
			SELECT (SELECT COUNT(*) FROM turns WHERE session_id = ? AND status IN ('running', 'waiting_interaction'))
			     + (SELECT COUNT(*) FROM proxy_interactions WHERE session_id = ? AND status IN ('pending', 'resolving'))
		`, sessionID, sessionID).Scan(&activeRows); qErr != nil {
			return storage.Session{}, qErr
		}
		if activeRows > 0 {
			return storage.Session{}, fmt.Errorf("%w: cannot recover live session %q with active turn or pending interaction", ErrSessionBusy, sessionID)
		}
	}

	if force {
		if m.proxySpawner == nil {
			return storage.Session{}, ErrProxyNotReady
		}
		staleLive, liveHealthy = curLive != nil, false
	}
	persistedCfg, boundaries := m.recoveryConfig(ctx, sess)
	if staleLive {
		// A send can reserve a turn after the initial health check.
		m.liveMu.Lock()
		if m.live[sessionID] != curLive || curLive.activeTurnID != "" {
			m.liveMu.Unlock()
			return storage.Session{}, ErrSessionBusy
		}
		delete(m.live, sessionID)
		m.liveMu.Unlock()
		m.closeDetachedSession(ctx, sessionID, curLive)
	}

	if !liveHealthy && m.proxySpawner != nil {
		wsPath := m.resolveSessionWorkspacePath(ctx, sess)
		if err := m.attachLiveProxySessionLocked(ctx, &sess, wsPath, persistedCfg, boundaries, false, nil); err != nil {
			return storage.Session{}, err
		}
	}
	alreadyDone := liveHealthy && sess.Status == "done"
	recovered, err := m.finishRecovery(ctx, sessionID, origRev, alreadyDone)
	if !liveHealthy && m.proxySpawner != nil {
		// An early session.updated can bump revision. Deliver it after the
		// recovery CAS, even when replay fails, before announcing readiness.
		m.activateLiveStream(sessionID)
	}
	if err == nil && !alreadyDone {
		m.hostServicesMu.RLock()
		onRecovered := m.onSessionRecovered
		m.hostServicesMu.RUnlock()
		if onRecovered != nil {
			onRecovered(ctx, sessionID)
		}
	}
	return recovered, err
}

func (m *Manager) recoveryConfig(ctx context.Context, sess storage.Session) (map[string]any, []proxy.ForkBoundary) {
	sessionID := sess.ID
	// P1-11: Load persisted session_config_json and fork_origin_json before reattaching!
	var sessCfgJSON, forkOriginJSON sql.NullString
	_ = m.db.Reader().QueryRowContext(ctx, `
		SELECT session_config_json, fork_origin_json FROM sessions WHERE id = ?
	`, sessionID).Scan(&sessCfgJSON, &forkOriginJSON)
	var persistedCfg map[string]any
	if sessCfgJSON.Valid && sessCfgJSON.String != "" {
		_ = json.Unmarshal([]byte(sessCfgJSON.String), &persistedCfg)
		// Do not reactivate a stale session-bound bypass on recovery.
		if sess.Executor == "claude" {
			delete(persistedCfg, "permission_mode")
			delete(persistedCfg, "approval_mode")
		}
	}
	var boundaries []proxy.ForkBoundary
	if forkOriginJSON.Valid && forkOriginJSON.String != "" {
		var origin struct {
			SessionID    string `json:"session_id"`
			TurnID       string `json:"turn_id"`
			SourceTurnID string `json:"source_turn_id"`
		}
		if json.Unmarshal([]byte(forkOriginJSON.String), &origin) == nil && origin.TurnID != "" {
			boundaries = []proxy.ForkBoundary{{
				TurnID:       origin.TurnID,
				SourceTurnID: origin.SourceTurnID,
			}}
		}
	}
	return persistedCfg, boundaries
}

func (m *Manager) closeDetachedSession(ctx context.Context, sessionID string, old *liveSession) {
	if old.streamFaultDone == nil && old.client != nil && !old.client.IsClosed() {
		closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		_, _ = old.client.SessionClose(closeCtx, sessionID, old.streamID)
		cancel()
	}
	m.releaseLiveSessionClient(ctx, old)
}

func (m *Manager) finishRecovery(ctx context.Context, sessionID string, origRev int, alreadyDone bool) (storage.Session, error) {
	if ls := m.getLiveSession(sessionID); ls != nil && ls.client != nil && ls.client.HasCapability(proxy.CapSessionReplay) {
		var savedCursor sql.NullString
		_ = m.db.Reader().QueryRowContext(ctx, `
			SELECT cursor FROM proxy_replay_streams WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1
		`, sessionID).Scan(&savedCursor)
		var cursorPtr *string
		if savedCursor.Valid && savedCursor.String != "" {
			v := savedCursor.String
			cursorPtr = &v
		}
		for range 32 {
			rep, repErr := m.ReplaySession(ctx, sessionID, cursorPtr, 200)
			if repErr != nil {
				// Some proxies advertise session.replay globally at initialize time
				// but reject replay on specific session lanes (e.g., Kimi ACP with
				// Gian tools). Treat CAPABILITY_NOT_SUPPORTED as non-fatal during
				// recovery so the resumed session remains usable.
				if isCapabilityNotSupportedErr(repErr) {
					break
				}
				return storage.Session{}, repErr
			}
			if rep.NextCursor == nil || *rep.NextCursor == "" {
				break
			}
			cursorPtr = rep.NextCursor
		}
	}

	// P1-03 (Round 9): Re-verify no active turn started concurrently before touching status!
	if m.hasActiveTurn(sessionID) {
		return storage.Session{}, fmt.Errorf("%w: session %q became busy during recovery", ErrSessionBusy, sessionID)
	}
	if alreadyDone {
		return m.GetSession(ctx, sessionID)
	}
	// P1-01 (Round 8): Revalidate ownership & revision via CAS so recovery never succeeds over a concurrent rebind!
	st := "done"
	return m.PatchSession(ctx, sessionID, SessionPatch{Status: &st, ExpectedRevision: &origRev})
}

func (m *Manager) ReorderSessions(ctx context.Context, ids []string) error {
	for _, id := range ids {
		if m.isSessionCreating(id) {
			return fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, id)
		}
	}
	return m.db.Sessions().Reorder(ctx, ids)
}

func (m *Manager) DeleteSession(ctx context.Context, id string, confirmedSidechatIDs []string) error {
	if m.isSessionCreating(id) {
		return fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, id)
	}
	unlock := m.lockSessionOp(id)
	defer unlock()
	if m.isSessionCreating(id) {
		return fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, id)
	}

	if _, err := m.GetSession(ctx, id); err != nil {
		return err
	}
	sidechats, err := m.ListSidechats(ctx, id)
	if err != nil {
		return err
	}
	for _, sc := range sidechats {
		if sc.State != "closed" && !slices.Contains(confirmedSidechatIDs, sc.ID) {
			return ErrSidechatsUnconfirmed
		}
	}

	// R10-P0-01: Bump session incarnation under lockSessionOp so any paused recovery from this
	// incarnation can NEVER publish into a recreated session with the same ID!
	m.bumpSessionIncarnation(id)

	// M5-B (M2 P1-03): Detach and close dependent SideChats BEFORE releasing the parent live
	// proxy client so dedicated (session-scoped) proxy clients have zero lingering live
	// SideChat references and shut down cleanly without leaking handles.
	for _, sc := range sidechats {
		if scLive := m.takeLiveSession(sc.ID); scLive != nil {
			if scLive.client != nil && !scLive.client.IsClosed() {
				var resumeRef proxy.SidechatResumeRef
				if rec, rErr := m.getSidechatInternal(ctx, sc.ID); rErr == nil && rec.ResumeRefID != "" {
					resumeRef = proxy.SidechatResumeRef{ID: rec.ResumeRefID}
				}
				_, _ = scLive.client.SidechatClose(ctx, proxy.SidechatCloseParams{
					SidechatID: sc.ID,
					StreamID:   scLive.streamID,
					ResumeRef:  resumeRef,
				})
			}
			m.releaseLiveSessionClient(ctx, scLive)
		}
	}

	if ls := m.takeLiveSession(id); ls != nil {
		if ls.client != nil && !ls.client.IsClosed() {
			_, _ = ls.client.SessionClose(ctx, id, ls.streamID)
		}
		// R10-P1-03 + R10-P2-01: Ref-aware release keeps client alive if forked children still use it,
		// and cleans clientMeta when the last live reference detaches!
		m.releaseLiveSessionClient(ctx, ls)
	}
	m.revokeHostServices(ctx, id)

	if err := m.db.Sessions().Delete(ctx, id); err != nil {
		return mapStorageErr(err)
	}
	m.emit("session:deleted", id, map[string]any{
		"type":       "session:deleted",
		"session_id": id,
	})
	return nil
}

// ---- Fork (P1-17: snake_case + camelCase anchor, fail closed, paginated lossless clone) ----

type ForkAnchorInput struct {
	Type          string `json:"type"`
	TurnID        string `json:"turn_id,omitempty"`
	TurnIDCamel   string `json:"turnId,omitempty"`
	SourceTurnID  string `json:"source_turn_id,omitempty"`
	SourceTurnCam string `json:"sourceTurnId,omitempty"`
}

func (a ForkAnchorInput) Normalized() proxy.ForkAnchor {
	tid := a.TurnID
	if tid == "" {
		tid = a.TurnIDCamel
	}
	stid := a.SourceTurnID
	if stid == "" {
		stid = a.SourceTurnCam
	}
	if stid == "" {
		stid = tid
	}
	t := a.Type
	if t == "" {
		t = "head"
	}
	return proxy.ForkAnchor{Type: t, TurnID: tid, SourceTurnID: stid}
}

type ForkSessionInput struct {
	SourceSessionID string          `json:"source_session_id"`
	NewSessionID    string          `json:"session_id,omitempty"`
	Anchor          ForkAnchorInput `json:"anchor"`
	Name            string          `json:"name,omitempty"`
}

func (m *Manager) ForkSession(ctx context.Context, in ForkSessionInput) (storage.Session, map[string]any, error) {
	if in.SourceSessionID == "" {
		return storage.Session{}, nil, fmt.Errorf("%w: source_session_id is required", ErrInvalidArgument)
	}
	if m.isSessionCreating(in.SourceSessionID) {
		return storage.Session{}, nil, fmt.Errorf("%w: source session %q creation is still in progress", ErrConflict, in.SourceSessionID)
	}
	anchor := in.Anchor.Normalized()
	if anchor.Type != "head" && anchor.Type != "turn" {
		return storage.Session{}, nil, fmt.Errorf("%w: anchor.type must be head or turn", ErrInvalidArgument)
	}
	if anchor.Type == "turn" && anchor.TurnID == "" {
		return storage.Session{}, nil, fmt.Errorf("%w: anchor.turn_id required for turn fork", ErrInvalidArgument)
	}

	src, err := m.GetSession(ctx, in.SourceSessionID)
	if err != nil {
		return storage.Session{}, nil, err
	}

	// P1-14 + P1-17: Validate BOTH anchor.TurnID AND anchor.SourceTurnID belong to src session BEFORE calling proxy!
	anchorTurnNumber := 0
	if anchor.Type == "turn" {
		var dbSourceTurnID sql.NullString
		err := m.db.Reader().QueryRowContext(ctx, `
			SELECT turn_number, source_turn_id FROM turns WHERE session_id = ? AND id = ?
		`, src.ID, anchor.TurnID).Scan(&anchorTurnNumber, &dbSourceTurnID)
		if errors.Is(err, sql.ErrNoRows) {
			return storage.Session{}, nil, fmt.Errorf("%w: anchor turn %q not found", ErrNotFound, anchor.TurnID)
		}
		if err != nil {
			return storage.Session{}, nil, err
		}
		expectedSrcTurn := anchor.TurnID
		if dbSourceTurnID.Valid && dbSourceTurnID.String != "" {
			expectedSrcTurn = dbSourceTurnID.String
		}
		if proxy.CanonicalProviderID(src.Executor) == "com.zhipu.zcode" {
			// Before stable bubble IDs, ZCode stored the transient execution
			// ID. Resolve only from this turn's own persisted assistant events.
			if anchor.SourceTurnID == anchor.TurnID {
				anchor.SourceTurnID = expectedSrcTurn
			}
			if strings.HasPrefix(expectedSrcTurn, "turn_") {
				var itemID string
				err := m.db.Reader().QueryRowContext(ctx, `
					SELECT call_id FROM events
					WHERE session_id = ? AND turn_id = ? AND type = 'message'
					  AND call_id GLOB 'msg_*' ORDER BY sequence DESC LIMIT 1
				`, src.ID, anchor.TurnID).Scan(&itemID)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return storage.Session{}, nil, err
				}
				if itemID != "" {
					if anchor.SourceTurnID == expectedSrcTurn {
						anchor.SourceTurnID = itemID
					}
					expectedSrcTurn = itemID
				}
			}
		}
		if anchor.SourceTurnID != "" && anchor.SourceTurnID != expectedSrcTurn {
			return storage.Session{}, nil, fmt.Errorf("%w: anchor source_turn_id %q does not match turn %q (%q)", ErrInvalidArgument, anchor.SourceTurnID, anchor.TurnID, expectedSrcTurn)
		}
		anchor.SourceTurnID = expectedSrcTurn
	}

	// P1-17 + R10-P1-02 + R10-P1-03 + M5-B (M2 P0-01): Snapshot parent live handle, plugin
	// generation, source incarnation, and source workspace under liveMu so deleting & recreating
	// src.ID in another workspace mid-fork can never leak turns into the fork!
	canonExec := proxy.CanonicalProviderID(src.Executor)
	startPluginGen := m.currentPluginGen(canonExec)
	srcWorkspaceID := derefStrPtr(src.WorkspaceID)
	m.liveMu.RLock()
	startSrcIncarnation := m.sessionIncarnation[src.ID]
	ls := m.live[src.ID]
	var parentClient *proxy.Client
	var parentSupKey, parentStreamID, parentAgentID, parentAgentHome, parentAgentFP, parentExecutor, parentWSPath string
	var parentAgentGen uint64
	var parentSessionScoped bool
	if ls != nil {
		parentClient = ls.client
		parentSupKey = ls.supervisorKey
		parentSessionScoped = ls.sessionScoped
		parentStreamID = ls.streamID
		parentAgentID = ls.agentID
		parentAgentHome = ls.agentHome
		parentAgentGen = ls.agentGen
		parentAgentFP = ls.agentFingerprint
		parentExecutor = ls.executor
		parentWSPath = ls.workspacePath
	}
	m.liveMu.RUnlock()
	if ls == nil || parentClient == nil || parentClient.IsClosed() {
		return storage.Session{}, nil, fmt.Errorf("%w: no live proxy attached for fork", ErrProxyNotReady)
	}
	neededCap := proxy.CapSessionFork
	if anchor.Type == "turn" {
		neededCap = proxy.CapSessionForkAtTurn
	}
	if !parentClient.HasCapability(neededCap) {
		return storage.Session{}, nil, fmt.Errorf("%w: %s", ErrCapabilityUnsupported, neededCap)
	}

	newID := in.NewSessionID
	if newID == "" {
		newID = uuid.NewString()
	}
	// P0-01 + R10-P0-03: Enforce unified atomic global ID reservation AND in-flight creation ownership
	// BEFORE provider fork or DB insertion so RecoverSession/SendMessage/AddQueue cannot hijack newID!
	releasePending, err := m.reserveGlobalID(ctx, newID)
	if err != nil {
		return storage.Session{}, nil, err
	}
	defer releasePending()

	m.markSessionCreating(newID)
	defer m.clearSessionCreating(newID)

	// Hold an in-flight attach ref on parentClient so deleting parent mid-fork cannot kill parentClient!
	m.liveMu.Lock()
	m.clientAttachRefs[parentClient]++
	m.liveMu.Unlock()
	parentRefHeld := true
	releaseParentRefLocked := func() {
		if !parentRefHeld {
			return
		}
		parentRefHeld = false
		if n := m.clientAttachRefs[parentClient]; n <= 1 {
			delete(m.clientAttachRefs, parentClient)
		} else {
			m.clientAttachRefs[parentClient] = n - 1
		}
	}
	defer func() {
		if parentRefHeld {
			m.liveMu.Lock()
			releaseParentRefLocked()
			stillRef := m.isClientInUseLocked(parentClient) || m.clientAttachRefs[parentClient] > 0
			if parentSessionScoped && !stillRef {
				delete(m.clientMeta, parentClient)
				delete(m.clientRetireOnZero, parentClient)
			}
			m.liveMu.Unlock()
			if parentSessionScoped && !stillRef && m.supervisor != nil {
				stopCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = m.supervisor.StopClient(stopCtx, parentSupKey, parentClient)
				cancel()
			}
		}
	}()

	forkName := in.Name
	if forkName == "" {
		if src.Name != nil && *src.Name != "" {
			forkName = *src.Name + " (fork)"
		} else {
			forkName = "Forked session"
		}
	}

	var forkHostLease *HostServiceLease
	var forkHostServices []proxy.HostServiceDescriptor
	if issuer := m.getHostServices(); issuer != nil && shouldAttachHostServices(src, nil, parentClient) {
		lease, lErr := issuer.Prepare(ctx, newID, true)
		if lErr != nil {
			return storage.Session{}, nil, fmt.Errorf("session: prepare host services for forked session %q: %w", newID, lErr)
		}
		if lease != nil {
			forkHostLease = lease
			forkHostServices = []proxy.HostServiceDescriptor{lease.Descriptor}
		}
	}
	revokeForkLease := func() {
		if forkHostLease != nil && forkHostLease.Revoke != nil {
			rCtx, rCancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = forkHostLease.Revoke(rCtx)
			rCancel()
			forkHostLease = nil
		}
	}

	res, err := parentClient.SessionFork(ctx, proxy.SessionForkParams{
		SourceSessionID: src.ID,
		SourceStreamID:  parentStreamID,
		SessionID:       newID,
		Anchor:          anchor,
		HostServices:    forkHostServices,
	})
	if err != nil {
		revokeForkLease()
		return storage.Session{}, nil, err
	}

	closeForkedProviderStream := func() {
		revokeForkLease()
		cleanCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, _ = parentClient.SessionClose(cleanCtx, newID, res.Session.StreamID)
		cancel()
	}

	// M5-B (M2 P0-01): Fail closed if source session incarnation changed while SessionFork RPC ran.
	if m.currentSessionIncarnation(src.ID) != startSrcIncarnation {
		closeForkedProviderStream()
		return storage.Session{}, nil, fmt.Errorf("%w: source session %q changed or was deleted during fork", ErrConflict, src.ID)
	}

	var forkedNativeID *string
	if res.Session.NativeSession != nil && res.Session.NativeSession.ID != "" {
		nid := res.Session.NativeSession.ID
		forkedNativeID = &nid
	}
	originObj := map[string]any{
		"kind":           "fork",
		"session_id":     src.ID,
		"turn_id":        res.Origin.TurnID,
		"source_turn_id": res.Origin.SourceTurnID,
	}
	if anchorTurnNumber > 0 {
		originObj["turn_number"] = anchorTurnNumber
	}

	created, err := m.db.Sessions().Create(ctx, storage.Session{
		ID:              newID,
		WorkspaceID:     src.WorkspaceID,
		TaskID:          src.TaskID,
		AgentID:         src.AgentID,
		Executor:        src.Executor,
		Name:            &forkName,
		Status:          "done",
		SessionType:     src.SessionType,
		ApprovalMode:    src.ApprovalMode,
		Model:           src.Model,
		ThinkingEffort:  src.ThinkingEffort,
		ServiceTier:     src.ServiceTier,
		NativeSessionID: forkedNativeID,
	})
	if err != nil {
		closeForkedProviderStream()
		return storage.Session{}, nil, err
	}
	createdRev := created.Revision
	if err := m.mergeSessionJSONFieldsInternal(ctx, created.ID, nil, nil, originObj, nil); err != nil {
		m.cleanupFailedForkCreate(ctx, created.ID, createdRev, 0)
		closeForkedProviderStream()
		return storage.Session{}, nil, err
	}
	if refreshed, gErr := m.db.Sessions().Get(ctx, created.ID); gErr == nil {
		created = refreshed
		createdRev = refreshed.Revision
	}

	// Clone ALL turns & events up to anchor with lossless paginated loop (no 2,000 cap, P1-14, P1-17)
	// fenced against source session incarnation & workspace identity (M2 P0-01).
	if err := m.cloneTurnsAndEventsForFork(ctx, src.ID, startSrcIncarnation, srcWorkspaceID, created.ID, anchorTurnNumber); err != nil {
		var clonedCount int
		_ = m.db.Reader().QueryRowContext(context.WithoutCancel(ctx), `SELECT COUNT(*) FROM turns WHERE session_id = ?`, created.ID).Scan(&clonedCount)
		m.cleanupFailedForkCreate(ctx, created.ID, createdRev, clonedCount)
		closeForkedProviderStream()
		return storage.Session{}, nil, err
	}
	var clonedTurnCount int
	_ = m.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ?`, created.ID).Scan(&clonedTurnCount)

	pluginID := canonExec
	if info, ok := parentClient.ServerInfo(); ok && info.Plugin.ID != "" {
		pluginID = info.Plugin.ID
	}
	nativeKey := created.ID
	if forkedNativeID != nil {
		nativeKey = *forkedNativeID
	}
	// P2-02: Always resolve HOME consistently on fork just like normal attach!
	srcKey := m.resolveUsageSourceKey(ctx, created, pluginID, nativeKey)
	_ = m.usage.BindSource(ctx, srcKey, false) // Forked session anchors usage (never zero baseline!)

	// R10-P0-03 + R10-P1-02 + R10-P1-03: Serialize destination publication, verify plugin generation &
	// live non-closed client, propagate sessionScoped for shared ref-counted teardown, and compensate
	// ONLY conditionally on failure!
	unlockDst := m.lockSessionOp(created.ID)
	m.liveMu.Lock()
	if m.closed || m.pluginGen[canonExec] != startPluginGen || m.sessionIncarnation[src.ID] != startSrcIncarnation || parentClient.IsClosed() {
		m.liveMu.Unlock()
		unlockDst()
		m.cleanupFailedForkCreate(ctx, created.ID, createdRev, clonedTurnCount)
		closeForkedProviderStream()
		return storage.Session{}, nil, fmt.Errorf("%w: source session, plugin %q, or parent client changed during fork", ErrConflict, canonExec)
	}
	if _, already := m.live[created.ID]; already {
		m.liveMu.Unlock()
		unlockDst()
		m.cleanupFailedForkCreate(ctx, created.ID, createdRev, clonedTurnCount)
		closeForkedProviderStream()
		return storage.Session{}, nil, fmt.Errorf("%w: live routing collision for %q", ErrConflict, created.ID)
	}
	delete(m.pendingIDs, created.ID)
	forkTurnOpts := append([]proxy.ConfigOption(nil), res.Session.TurnConfigOptions...)
	forkTurnRev := res.Session.TurnConfigRevision
	var forkSlashCmds []proxy.SlashCommand
	if parentLive := m.live[src.ID]; parentLive != nil {
		if len(forkTurnOpts) == 0 && len(parentLive.turnConfigOptions) > 0 {
			forkTurnOpts = append([]proxy.ConfigOption(nil), parentLive.turnConfigOptions...)
			if forkTurnRev == "" {
				forkTurnRev = parentLive.turnConfigRevision
			}
		}
		if len(parentLive.slashCommands) > 0 {
			forkSlashCmds = append([]proxy.SlashCommand(nil), parentLive.slashCommands...)
		}
	}
	m.live[created.ID] = &liveSession{
		client:             parentClient,
		supervisorKey:      parentSupKey,
		agentID:            parentAgentID,
		agentHome:          parentAgentHome,
		agentGen:           parentAgentGen,
		agentFingerprint:   parentAgentFP,
		executor:           parentExecutor,
		sessionScoped:      parentSessionScoped,
		streamID:           res.Session.StreamID,
		workspacePath:      parentWSPath,
		usageSourceKey:     srcKey,
		kindReg:            NewInteractionKindRegistry(),
		turnConfigOptions:  forkTurnOpts,
		turnConfigRevision: forkTurnRev,
		slashCommands:      forkSlashCmds,
	}
	releaseParentRefLocked()
	delete(m.creatingSessions, newID)
	m.liveMu.Unlock()
	unlockDst()
	parentClient.ActivateStream(created.ID, res.Session.StreamID)

	if forkHostLease != nil && forkHostLease.Activate != nil {
		if actErr := forkHostLease.Activate(ctx); actErr != nil {
			_ = forkHostLease.Revoke(ctx)
		}
	}

	m.emit("session:created", created.ID, map[string]any{
		"type":    "session:created",
		"session": m.sessionToWire(ctx, created),
		"origin":  "session-fork",
	})
	return created, originObj, nil
}

func (m *Manager) cloneTurnsAndEventsForFork(ctx context.Context, srcSessionID string, expectedSrcIncarnation uint64, expectedSrcWorkspaceID string, dstSessionID string, maxTurnNumber int) error {
	verifySourceFence := func() error {
		if m.currentSessionIncarnation(srcSessionID) != expectedSrcIncarnation {
			return fmt.Errorf("%w: source session %q incarnation changed during fork", ErrConflict, srcSessionID)
		}
		var wsID sql.NullString
		err := m.db.Reader().QueryRowContext(ctx, `SELECT workspace_id FROM sessions WHERE id = ?`, srcSessionID).Scan(&wsID)
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("%w: source session %q deleted during fork", ErrConflict, srcSessionID)
		}
		if err != nil {
			return err
		}
		gotWS := ""
		if wsID.Valid {
			gotWS = wsID.String
		}
		if gotWS != expectedSrcWorkspaceID {
			return fmt.Errorf("%w: source session %q workspace changed during fork", ErrConflict, srcSessionID)
		}
		return nil
	}

	if err := verifySourceFence(); err != nil {
		return err
	}

	rtx, err := m.db.Reader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return err
	}
	defer func() { _ = rtx.Rollback() }()

	var snapWS sql.NullString
	if err := rtx.QueryRowContext(ctx, `SELECT workspace_id FROM sessions WHERE id = ?`, srcSessionID).Scan(&snapWS); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("%w: source session %q deleted during fork", ErrConflict, srcSessionID)
		}
		return err
	}
	if snapWS.String != expectedSrcWorkspaceID {
		return fmt.Errorf("%w: source session %q workspace changed during fork", ErrConflict, srcSessionID)
	}

	var rows *sql.Rows
	if maxTurnNumber > 0 {
		rows, err = rtx.QueryContext(ctx, `
			SELECT id, turn_number, source_turn_id, status, stop_reason, input_json, config_json
			FROM turns WHERE session_id = ? AND turn_number <= ? ORDER BY turn_number ASC
		`, srcSessionID, maxTurnNumber)
	} else {
		rows, err = rtx.QueryContext(ctx, `
			SELECT id, turn_number, source_turn_id, status, stop_reason, input_json, config_json
			FROM turns WHERE session_id = ? ORDER BY turn_number ASC
		`, srcSessionID)
	}
	if err != nil {
		return err
	}
	type turnRow struct {
		oldID        string
		newID        string
		turnNumber   int
		sourceTurnID sql.NullString
		status       string
		stopReason   sql.NullString
		inputJSON    string
		configJSON   string
	}
	var copiedTurns []turnRow
	turnMap := map[string]string{}
	for rows.Next() {
		var tr turnRow
		if err := rows.Scan(&tr.oldID, &tr.turnNumber, &tr.sourceTurnID, &tr.status, &tr.stopReason, &tr.inputJSON, &tr.configJSON); err != nil {
			_ = rows.Close()
			return err
		}
		tr.newID = uuid.NewString()
		if !tr.sourceTurnID.Valid || tr.sourceTurnID.String == "" {
			tr.sourceTurnID = sql.NullString{String: tr.oldID, Valid: true}
		}
		turnMap[tr.oldID] = tr.newID
		copiedTurns = append(copiedTurns, tr)
	}
	_ = rows.Close()
	_ = rtx.Rollback()

	if err := verifySourceFence(); err != nil {
		return err
	}

	releaseWrite := writeguard.Lock(&m.writeMu)
	defer releaseWrite()
	tx, err := m.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, tr := range copiedTurns {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO turns (id, session_id, turn_number, source_turn_id, status, stop_reason, input_json, config_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`, tr.newID, dstSessionID, tr.turnNumber, tr.sourceTurnID, tr.status, tr.stopReason, tr.inputJSON, tr.configJSON); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	releaseWrite()

	// Paginate through ALL events using AfterSeq so forks never truncate past 2,000 events (P1-17).
	afterSeq := 0
	for {
		if err := verifySourceFence(); err != nil {
			return err
		}
		batch, hasMore, err := m.events.ListEvents(ctx, srcSessionID, ListEventsOptions{
			preserveEnvelope: true,
			Limit:            500,
			AfterSeq:         afterSeq,
		})
		if err != nil {
			return err
		}
		if err := verifySourceFence(); err != nil {
			return err
		}
		for _, ev := range batch {
			if ev.Sequence > afterSeq {
				afterSeq = ev.Sequence
			}
			newTurnID, ok := turnMap[ev.TurnID]
			if !ok {
				continue
			}
			callID := ev.CallID
			if mappedCallID, mapped := turnMap[callID]; mapped {
				callID = mappedCallID
			} else if ev.Type == "state.turn-started" || ev.Type == "state.turn-completed" {
				callID = newTurnID
			}
			data, _ := remapForkedEventData(ev.Data, ev.Type, newTurnID, turnMap)
			if _, err := m.events.AppendEvent(ctx, dstSessionID, newTurnID, callID, ev.Type, data); err != nil {
				return err
			}
		}
		if !hasMore || len(batch) == 0 {
			break
		}
	}
	return nil
}

// remapForkedEventData clones only modified maps and remaps session-local turn ID
// fields (turnId, turn_id) to the forked child session's turn ID while preserving
// provider/fork lineage fields (sourceTurnId, source_turn_id) verbatim.
func remapForkedEventData(data map[string]any, evType, newTurnID string, turnMap map[string]string) (map[string]any, bool) {
	if len(data) == 0 {
		return data, false
	}
	var out map[string]any
	ensureClone := func() {
		if out == nil {
			out = make(map[string]any, len(data))
			for k, v := range data {
				out[k] = v
			}
		}
	}
	isTurnLifecycle := evType == "state.turn-started" || evType == "state.turn-completed"
	for k, v := range data {
		switch k {
		case "turnId", "turn_id":
			if oldID, ok := v.(string); ok {
				if mapped, exists := turnMap[oldID]; exists && mapped != oldID {
					ensureClone()
					out[k] = mapped
				} else if isTurnLifecycle && newTurnID != "" && oldID != "" && oldID != newTurnID {
					ensureClone()
					out[k] = newTurnID
				}
			}
		case "sourceTurnId", "source_turn_id":
			continue
		default:
			if nested, ok := v.(map[string]any); ok {
				if remapped, changed := remapForkedEventData(nested, evType, newTurnID, turnMap); changed {
					ensureClone()
					out[k] = remapped
				}
			}
		}
	}
	if out != nil {
		return out, true
	}
	return data, false
}

// ReplaySession validates contiguous stream/sequence identity, projects every replayed event
// through ProjectProxyNotificationWithContext, and commits turn creation + Event Storage v3
// ingestion (including artifacts & trace events) + replay cursor atomically in ONE SQLite tx (P1-01, P1-11).
func (m *Manager) ReplaySession(ctx context.Context, sessionID string, cursor *string, limit int) (proxy.SessionReplayResult, error) {
	if m.isSessionCreating(sessionID) {
		return proxy.SessionReplayResult{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	ls := m.getLiveSession(sessionID)
	if ls == nil || ls.client == nil || ls.client.IsClosed() {
		return proxy.SessionReplayResult{}, ErrProxyNotReady
	}
	if limit <= 0 {
		limit = 200
	}
	res, err := ls.client.SessionReplay(ctx, proxy.SessionReplayParams{
		SessionID: sessionID,
		StreamID:  ls.streamID,
		Cursor:    cursor,
		Limit:     limit,
	})
	if err != nil {
		return proxy.SessionReplayResult{}, err
	}

	var prevLastSeq int
	_ = m.db.Reader().QueryRowContext(ctx, `
		SELECT COALESCE(last_sequence, 0) FROM proxy_replay_streams WHERE session_id = ? AND stream_id = ?
	`, sessionID, ls.streamID).Scan(&prevLastSeq)

	type projectedReplayEvent struct {
		eventID      string
		sourceTurnID string
		localTurnID  string
		callID       string
		evType       string
		payload      map[string]any
		method       string
		sequence     int
		rawData      json.RawMessage
		traceOnly    bool
		emittedAt    string
	}
	prepared := make([]projectedReplayEvent, 0, len(res.Events))
	lastSeq := prevLastSeq
	replayKinds := NewInteractionKindRegistry()
	cwd := ls.workspacePath

	for _, ev := range res.Events {
		if ev.SessionID != sessionID {
			return proxy.SessionReplayResult{}, fmt.Errorf("%w: replay event session mismatch %q != %q", proxy.ErrProtocolViolation, ev.SessionID, sessionID)
		}
		if ev.ReplayStreamID != "" && res.ReplayStreamID != "" && ev.ReplayStreamID != res.ReplayStreamID {
			return proxy.SessionReplayResult{}, fmt.Errorf("%w: replay event stream mismatch %q != %q", proxy.ErrProtocolViolation, ev.ReplayStreamID, res.ReplayStreamID)
		}
		// P1-03: Enforce strictly contiguous replay sequence!
		expectedSeq := lastSeq + 1
		if ev.Sequence != expectedSeq {
			return proxy.SessionReplayResult{}, fmt.Errorf("%w: replay event unexpected sequence %d (expected %d)", proxy.ErrProtocolViolation, ev.Sequence, expectedSeq)
		}
		sourceTurnID := ev.SourceTurnID
		if sourceTurnID == "" {
			sourceTurnID = "replay-seq-" + strconv.Itoa(ev.Sequence)
		}
		// P1-03: Allocate session-scoped local turn ID so two sessions sharing the same provider
		// sourceTurnId NEVER collide on turns.id PRIMARY KEY or composite FK!
		localTurnID := "replay:" + sessionID + ":" + sourceTurnID
		paramsBytes, _ := json.Marshal(map[string]any{
			"eventId":      ev.EventID,
			"streamId":     ls.streamID,
			"sequence":     ev.Sequence,
			"sessionId":    ev.SessionID,
			"turnId":       localTurnID,
			"sourceTurnId": sourceTurnID,
			"emittedAt":    ev.EmittedAt,
			"data":         ev.Data,
		})
		parsedNotif, parseErr := proxy.ParseNotificationWithMode(ev.Method, paramsBytes, nil, false)
		if parseErr != nil {
			return proxy.SessionReplayResult{}, parseErr
		}
		evType, callID, payload, traceOnly := ProjectProxyNotificationWithContext(parsedNotif, replayKinds, cwd)
		if !traceOnly && evType == "" {
			lastSeq = ev.Sequence
			continue
		}
		if callID == "" {
			callID = ev.EventID
		}
		prepared = append(prepared, projectedReplayEvent{
			eventID:      "replay:" + sessionID + ":" + ev.EventID,
			sourceTurnID: sourceTurnID,
			localTurnID:  localTurnID,
			callID:       callID,
			evType:       evType,
			payload:      payload,
			method:       ev.Method,
			sequence:     ev.Sequence,
			rawData:      parsedNotif.RawData,
			traceOnly:    traceOnly,
			emittedAt:    ev.EmittedAt,
		})
		lastSeq = ev.Sequence
	}

	// Atomically commit session-scoped turns, Event Storage v3 events/artifacts/traces, and replay cursor in ONE tx!
	txErr := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		localTurnBySource := map[string]string{}
		for _, item := range prepared {
			resolvedTurnID, ok := localTurnBySource[item.sourceTurnID]
			if !ok {
				var existingID string
				qErr := tx.QueryRowContext(ctx, `
					SELECT id FROM turns WHERE session_id = ? AND source_turn_id = ? LIMIT 1
				`, sessionID, item.sourceTurnID).Scan(&existingID)
				if qErr == nil && existingID != "" {
					resolvedTurnID = existingID
				} else {
					resolvedTurnID = item.localTurnID
					if _, err := tx.ExecContext(ctx, `
						INSERT OR IGNORE INTO turns (id, session_id, turn_number, source_turn_id, status, input_json, config_json)
						VALUES (?, ?, (SELECT COALESCE(MAX(turn_number), 0) + 1 FROM turns WHERE session_id = ?), ?, 'completed', '[]', '{}')
					`, resolvedTurnID, sessionID, sessionID, item.sourceTurnID); err != nil {
						_ = tx.Rollback()
						return err
					}
				}
				localTurnBySource[item.sourceTurnID] = resolvedTurnID
			}
			if item.traceOnly {
				if err := m.events.AppendTraceEventTx(ctx, tx, "trace:"+item.eventID, sessionID, resolvedTurnID, item.method, item.sequence, item.rawData); err != nil {
					_ = tx.Rollback()
					return err
				}
				continue
			}
			if _, err := m.events.AppendEventTx(ctx, tx, item.eventID, sessionID, resolvedTurnID, item.callID, item.evType, item.payload, item.emittedAt); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO proxy_replay_streams (session_id, stream_id, replay_stream_id, cursor, last_sequence, updated_at)
			VALUES (?, ?, ?, ?, ?, datetime('now'))
			ON CONFLICT(session_id, stream_id) DO UPDATE SET
				replay_stream_id = excluded.replay_stream_id,
				cursor = excluded.cursor,
				last_sequence = MAX(proxy_replay_streams.last_sequence, excluded.last_sequence),
				updated_at = datetime('now')
		`, sessionID, ls.streamID, res.ReplayStreamID, nullStrPtr(res.NextCursor), lastSeq); err != nil {
			_ = tx.Rollback()
			return err
		}
		return tx.Commit()
	}()
	if txErr != nil {
		return proxy.SessionReplayResult{}, txErr
	}
	return res, nil
}

// ---- Turn Execution, Atomic Reservation, Queue & Steer (P0-06, P1-15) ----

type SendMessageInput struct {
	SendID           string            `json:"send_id,omitempty"`
	SessionID        string            `json:"session_id"`
	Text             string            `json:"text"`
	Busy             string            `json:"busy,omitempty"` // "queue" | "fail" | "steer"
	Items            []proxy.InputItem `json:"items,omitempty"`
	ContextItems     []any             `json:"context_items,omitempty"`
	ComposerDocument map[string]any    `json:"composer_document,omitempty"`
	TranslationID    string            `json:"translation_id,omitempty"`
	TurnConfig       map[string]any    `json:"turn_config,omitempty"`
	// Internal stable delivery linkage shared between queue_entry_claims and tool_deliveries (P1-04).
	DeliveryID          string         `json:"-"`
	QueueID             string         `json:"-"`
	DisplayOrigin       map[string]any `json:"-"`
	TriggerKind         string         `json:"-"`
	TriggerMsgID        string         `json:"-"`
	CompactedBeforeTurn bool           `json:"-"`
}

func (m *Manager) SendMessage(ctx context.Context, in SendMessageInput) (receipt DeliveryReceipt, err error) {
	m.liveMu.RLock()
	if m.closed {
		m.liveMu.RUnlock()
		return DeliveryReceipt{}, ErrProxyNotReady
	}
	m.bgWG.Add(1)
	m.liveMu.RUnlock()
	defer m.bgWG.Done()
	if in.SendID != "" && !validSendID(in.SendID) {
		return DeliveryReceipt{}, fmt.Errorf("%w: invalid send_id", ErrInvalidArgument)
	}
	if in.SendID != "" && in.DeliveryID == "" {
		in.DeliveryID = uuid.NewString()
	}
	finish := m.sends.begin(in)
	defer func() { finish(receipt, err) }()
	if in.Busy == "steer" {
		var cancel context.CancelFunc
		ctx, cancel = m.dispatchContext(ctx)
		defer cancel()
	}
	return m.sendMessage(ctx, in)
}

func (m *Manager) sendMessage(ctx context.Context, in SendMessageInput) (DeliveryReceipt, error) {
	if in.SessionID == "" {
		return DeliveryReceipt{}, fmt.Errorf("%w: session_id is required", ErrInvalidArgument)
	}
	if m.isSessionCreating(in.SessionID) {
		return DeliveryReceipt{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, in.SessionID)
	}
	if strings.TrimSpace(in.Text) == "" && len(in.Items) == 0 && len(in.ContextItems) == 0 && in.ComposerDocument == nil {
		return DeliveryReceipt{}, fmt.Errorf("%w: text or items is required", ErrInvalidArgument)
	}
	busyPolicy := in.Busy
	if busyPolicy == "" {
		busyPolicy = "queue"
	}
	if busyPolicy != "queue" && busyPolicy != "fail" && busyPolicy != "steer" {
		return DeliveryReceipt{}, fmt.Errorf("%w: invalid busy policy %q", ErrInvalidArgument, busyPolicy)
	}

	// Recovery takes the attach lock before the session operation lock.
	if m.streamFaultDone(in.SessionID) != nil {
		if _, err := m.RecoverSession(ctx, in.SessionID); err != nil {
			return DeliveryReceipt{}, err
		}
	}

	// P1-01 (Round 6): Serialize Send/Steer/Turn reservation under the SAME per-session lock as
	// destructive Git worktree merge/drop operations so turn dispatch can NEVER race worktree drop!
	unlockSessOp := m.lockSessionOp(in.SessionID)
	defer func() { unlockSessOp() }()

	sess, err := m.GetSession(ctx, in.SessionID)
	if err != nil {
		// P1-15: Route live SideChat sends when SessionID matches a persisted SideChat!
		if errors.Is(err, ErrNotFound) {
			if sc, scErr := m.getSidechatInternal(ctx, in.SessionID); scErr == nil {
				return m.sendSidechatMessage(ctx, sc, in)
			}
		}
		return DeliveryReceipt{}, err
	}
	if sess.WorktreeOutcome != nil && *sess.WorktreeOutcome == "discarded" {
		return DeliveryReceipt{}, fmt.Errorf("%w: session worktree has been discarded", ErrConflict)
	}
	if proxy.CanonicalProviderID(sess.Executor) == "claude" {
		cfg, err := m.claudeTurnConfig(ctx, sess, in.TurnConfig)
		if err != nil {
			return DeliveryReceipt{}, err
		}
		in.TurnConfig = cfg
	}
	reqDeliveryID := strings.TrimSpace(in.DeliveryID)
	if reqDeliveryID != "" && strings.TrimSpace(in.QueueID) == "" {
		var exSessID, exState string
		var exTurnID, exQueueID sql.NullString
		var exTurnNum sql.NullInt64
		qErr := m.db.Reader().QueryRowContext(ctx, `
			SELECT session_id, turn_id, turn_number, queue_id, state
			FROM tool_deliveries WHERE id = ?
		`, reqDeliveryID).Scan(&exSessID, &exTurnID, &exTurnNum, &exQueueID, &exState)
		if qErr == nil {
			if exSessID != in.SessionID {
				return DeliveryReceipt{}, fmt.Errorf("%w: delivery_id %q already bound to session %q", ErrConflict, reqDeliveryID, exSessID)
			}
			if exState == "pre_dispatch_failed" {
				_, _ = writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `DELETE FROM tool_deliveries WHERE id = ? AND state = 'pre_dispatch_failed'`, reqDeliveryID)
			} else {
				return DeliveryReceipt{
					DeliveryID: reqDeliveryID,
					State:      exState,
					SessionID:  exSessID,
					TurnID:     exTurnID.String,
					TurnNumber: int(exTurnNum.Int64),
					QueueID:    exQueueID.String,
				}, nil
			}
		} else if !errors.Is(qErr, sql.ErrNoRows) {
			return DeliveryReceipt{}, qErr
		}
	}
	// P0-01 + P1-02 (Round 6 & Round 7): Enforce agent.Enabled == true AND revalidate complete Agent
	// binding (HOME/plugin/executor/generation) before dispatching any turn/message!
	var boundAg *storage.Agent
	if sess.AgentID != nil && *sess.AgentID != "" {
		ag, agErr := m.db.Agents().Get(ctx, *sess.AgentID)
		if agErr != nil {
			if errors.Is(agErr, storage.ErrNotFound) {
				return DeliveryReceipt{}, fmt.Errorf("%w: bound agent %q not found", ErrProxyNotReady, *sess.AgentID)
			}
			return DeliveryReceipt{}, agErr
		}
		if !ag.Enabled {
			return DeliveryReceipt{}, fmt.Errorf("%w: agent %q is disabled", ErrInvalidArgument, ag.ID)
		}
		boundAg = &ag
	}
	items := in.Items
	if len(items) == 0 && in.Text != "" {
		items = []proxy.InputItem{{Type: "text", Text: in.Text}}
	}

	// A new message never overtakes one that waits. The queue itself comes with a queue ID.
	var lineUp bool
	if in.QueueID == "" {
		if lineUp, err = m.hasWaitingMessages(ctx, in.SessionID); err != nil {
			return DeliveryReceipt{}, err
		}
	}

	// P0-06: Atomically inspect live client AND reserve activeTurnID under a SINGLE critical section!
	turnID := uuid.NewString()
	nowMs := time.Now().UnixMilli()

	m.liveMu.Lock()
	ls := m.live[in.SessionID]
	if ls == nil || ls.streamFaultDone != nil || ls.client == nil || ls.client.IsClosed() {
		m.liveMu.Unlock()
		return DeliveryReceipt{}, ErrProxyNotReady
	}
	// P0-01 + P0-02 (Round 6 & Round 7): Verify live session agent binding, HOME, fingerprint, and generation!
	expectedAgent := ""
	if sess.AgentID != nil {
		expectedAgent = *sess.AgentID
	}
	if ls.agentID != expectedAgent {
		m.liveMu.Unlock()
		return DeliveryReceipt{}, fmt.Errorf("%w: live session agent binding diverged from persisted agent", ErrProxyNotReady)
	}
	if boundAg != nil {
		curFP := agentBindingFingerprint(*boundAg)
		if (boundAg.HomePath != "" && ls.agentHome != "" && ls.agentHome != boundAg.HomePath) ||
			(ls.agentFingerprint != "" && ls.agentFingerprint != curFP) ||
			ls.agentGen != m.agentGen[boundAg.ID] {
			m.liveMu.Unlock()
			return DeliveryReceipt{}, fmt.Errorf("%w: live session agent HOME or configuration is stale", ErrProxyNotReady)
		}
	}
	isBusy := ls.activeTurnID != ""
	lineUp = lineUp && !isBusy
	activeTurnID := ls.activeTurnID
	activeTurnNum := ls.activeTurnNumber
	turnFinishing := isBusy && ls.finishingTurnID == activeTurnID
	client := ls.client
	streamID := ls.streamID
	hostLease := ls.hostLease
	if hostLease != nil && hostLease.Activate != nil {
		if err := hostLease.Activate(ctx); err != nil {
			if !isBusy {
				ls.activeTurnID = ""
				ls.activeTurnStarted = 0
			}
			m.liveMu.Unlock()
			return DeliveryReceipt{}, fmt.Errorf("%w: activate Gian MCP credential: %v", ErrProxyNotReady, err)
		}
	}
	if !isBusy && !lineUp {
		// Reserve immediately so zero concurrent callers can race into startTurn!
		ls.activeTurnID = turnID
		ls.activeTurnStarted = nowMs
		ls.finishingTurnID = ""
	}
	m.liveMu.Unlock()

	if lineUp {
		if busyPolicy == "fail" {
			return DeliveryReceipt{}, ErrSessionBusy
		}
		receipt, err := m.queueMissedSteer(ctx, in, items, "", "")
		m.queueHasNews(in.SessionID, false)
		return receipt, err
	}
	if isBusy {
		// Owner attention policy never overrides PA conversation isolation.
		// A restored queue snapshot has no live verifier and needs a fresh turn.
		if d := dispatchContext(ctx, in.SessionID); busyPolicy == "steer" {
			if d.Origin != nil && d.CanSteer == nil {
				return DeliveryReceipt{}, ErrSessionBusy
			}
			if d.CanSteer != nil && !d.CanSteer(ctx, activeTurnID) {
				busyPolicy = "queue"
			}
		}
		switch busyPolicy {
		case "fail":
			return DeliveryReceipt{}, ErrSessionBusy

		case "steer":
			// P1-15: Reject unsupported steer instead of faking "steered"!
			if !client.HasCapability(proxy.CapTurnSteer) {
				return DeliveryReceipt{}, fmt.Errorf("%w: %s", ErrCapabilityUnsupported, proxy.CapTurnSteer)
			}
			// Guard the end-of-turn steer race: if the active turn is already finishing
			// or terminal, never steer a dead turn — queue as the next turn instead.
			if turnFinishing || !m.isTurnStillActive(in.SessionID, activeTurnID) {
				return m.queueMissedSteer(ctx, in, items, activeTurnID, "")
			}
			// Only verified owner IM can interrupt across attention policies.
			var activeStatus string
			var activeQuiet bool
			if err := m.db.Reader().QueryRowContext(ctx, `
				SELECT status, `+quietCompletionSQL+` FROM turns WHERE id = ? AND session_id = ?
			`, activeTurnID, in.SessionID).Scan(&activeStatus, &activeQuiet); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					return m.queueMissedSteer(ctx, in, items, activeTurnID, "")
				}
				return DeliveryReceipt{}, err
			}
			if activeStatus != "running" && activeStatus != "waiting_interaction" {
				return m.queueMissedSteer(ctx, in, items, activeTurnID, "")
			}
			if d := dispatchContext(ctx, in.SessionID); activeQuiet != d.QuietCompletion && !d.OwnerIM {
				return DeliveryReceipt{}, ErrSessionBusy
			}
			if !m.isTurnStillActive(in.SessionID, activeTurnID) {
				return m.queueMissedSteer(ctx, in, items, activeTurnID, "")
			}
			steerDeliveryID := in.DeliveryID
			if steerDeliveryID == "" {
				steerDeliveryID = uuid.NewString()
			}
			// P1-04 (Round 6): Persist steering delivery intent ('dispatching') BEFORE writing turn.steer
			// RPC to the proxy so a withheld ACK / timeout can NEVER lose linkage or auto-redeliver on restart!
			if err := m.recordToolDeliveryErr(context.WithoutCancel(ctx), steerDeliveryID, in.SessionID, activeTurnID, activeTurnNum, in.QueueID, "dispatching"); err != nil {
				return DeliveryReceipt{}, err
			}
			steerInput, _, accepted := m.providerInput(ctx, in, items)
			if _, err := client.TurnSteer(ctx, proxy.TurnSteerParams{
				SessionID: in.SessionID,
				StreamID:  streamID,
				TurnID:    activeTurnID,
				Input:     steerInput,
			}); err != nil {
				// TURN_NOT_FOUND always means this turn ended. Other rejections must
				// not change meaning depending on notification scheduling.
				if isTurnEndedSteerErr(err) {
					return m.queueMissedSteer(ctx, in, items, activeTurnID, steerDeliveryID)
				}
				nextState := "ambiguous"
				if isDefinitePreAckError(err) {
					nextState = "pre_dispatch_failed"
				}
				_, _ = writeguard.Exec(context.WithoutCancel(ctx), &m.writeMu, m.db.Writer(), `
					UPDATE tool_deliveries SET state = ?, updated_at = datetime('now') WHERE id = ?
				`, nextState, steerDeliveryID)
				if errors.Is(err, proxy.ErrCapabilityNotSupported) {
					return DeliveryReceipt{}, fmt.Errorf("%w: %w", ErrCapabilityUnsupported, err)
				}
				return DeliveryReceipt{}, err
			}
			_, _ = writeguard.Exec(context.WithoutCancel(ctx), &m.writeMu, m.db.Writer(), `
				UPDATE tool_deliveries SET state = 'steered', updated_at = datetime('now') WHERE id = ? AND state = 'dispatching'
			`, steerDeliveryID)
			steerData := map[string]any{
				"text": in.Text, "input": items, "context_items": in.ContextItems, "composer_document": in.ComposerDocument,
			}
			if accepted != nil {
				accepted()
			}
			addMessageMetadata(steerData, in.SessionID, in.SendID, items, imFilesFor(ctx, steerDeliveryID))
			if steerDeliveryID != "" {
				steerData["delivery_id"] = steerDeliveryID
			}
			if originMeta := m.resolveUserMessageOrigin(ctx, sess, in); originMeta != nil {
				steerData["origin"] = originMeta
			}
			persistCtx, persistCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			ev, persistErr := m.events.AppendEvent(persistCtx, in.SessionID, activeTurnID, activeTurnID, "user.steer", steerData)
			persistCancel()
			if persistErr != nil {
				return DeliveryReceipt{DeliveryID: steerDeliveryID, State: "steered", SessionID: in.SessionID, TurnID: activeTurnID, TurnNumber: activeTurnNum}, persistErr
			}
			m.emitEventRecord(ev, sess.Executor)
			m.recordTurnFeedbackBestEffort(ctx, "steer", activeTurnID, in.SessionID)
			return DeliveryReceipt{
				DeliveryID: steerDeliveryID,
				State:      "steered",
				SessionID:  in.SessionID,
				TurnID:     activeTurnID,
				TurnNumber: activeTurnNum,
			}, nil

		case "queue":
			deliveryID := strings.TrimSpace(in.DeliveryID)
			if deliveryID == "" {
				deliveryID = uuid.NewString()
			}
			entry, _, _, err := m.addQueueLocked(ctx, in.SessionID, in.Text, items, in.ContextItems, in.ComposerDocument, in.TranslationID, deliveryID, in.SendID)
			if err != nil {
				return DeliveryReceipt{}, err
			}
			return DeliveryReceipt{
				DeliveryID: deliveryID,
				State:      "queued",
				SessionID:  in.SessionID,
				QueueID:    entry.ID,
			}, nil
		}
	}

	// Only a definite rejection can retry. Retake the locks in attachment order
	// and verify ownership again before replacing the stream.
	retry := func(params proxy.TurnStartParams) error {
		unlockSessOp()
		unlockAttach := m.lockSessionAttach(in.SessionID)
		defer unlockAttach()
		unlockSessOp = m.lockSessionOp(in.SessionID)
		return m.retryRejectedStart(ctx, ls, params)
	}
	return m.dispatchReservedTurn(ctx, sess, ls, client, streamID, turnID, items, in, retry)
}

func isTurnEndedSteerErr(err error) bool {
	if err == nil {
		return false
	}
	var rpcErr *proxy.RPCError
	if errors.As(err, &rpcErr) && rpcErr.DomainCodeValue() == proxy.DomainTurnNotFound {
		return true
	}
	return false
}

var errSteerMissedTurn = errors.New("steer missed finishing turn")

func (m *Manager) isTurnStillActive(sessionID, turnID string) bool {
	m.liveMu.RLock()
	ls := m.live[sessionID]
	ok := ls != nil && ls.activeTurnID == turnID && ls.finishingTurnID != turnID
	m.liveMu.RUnlock()
	return ok
}

// queueMissedSteer deterministically converts a steer that missed a finishing turn
// into a queued next turn (or preserves an already-queued SendQueueNow head) so
// the message is never dropped or stranded. Caller must hold lockSessionOp.
func (m *Manager) queueMissedSteer(
	ctx context.Context,
	in SendMessageInput,
	items []proxy.InputItem,
	missedTurnID string,
	priorDeliveryID string,
) (DeliveryReceipt, error) {
	if strings.TrimSpace(in.QueueID) != "" {
		if priorDeliveryID != "" {
			_, _ = writeguard.Exec(context.WithoutCancel(ctx), &m.writeMu, m.db.Writer(), `
				UPDATE tool_deliveries SET state = 'pre_dispatch_failed', updated_at = datetime('now')
				WHERE id = ? AND session_id = ? AND turn_id = ?
			`, priorDeliveryID, in.SessionID, missedTurnID)
		}
		return DeliveryReceipt{}, errSteerMissedTurn
	}
	deliveryID := strings.TrimSpace(priorDeliveryID)
	if deliveryID != "" {
		_, _ = writeguard.Exec(context.WithoutCancel(ctx), &m.writeMu, m.db.Writer(), `
			DELETE FROM tool_deliveries WHERE id = ? AND session_id = ? AND turn_id = ?
		`, deliveryID, in.SessionID, missedTurnID)
	} else {
		deliveryID = strings.TrimSpace(in.DeliveryID)
		if deliveryID == "" {
			deliveryID = uuid.NewString()
		}
	}
	entry, _, _, err := m.addQueueLocked(ctx, in.SessionID, in.Text, items, in.ContextItems, in.ComposerDocument, in.TranslationID, deliveryID, in.SendID)
	if err != nil {
		return DeliveryReceipt{}, err
	}
	if !m.hasActiveTurn(in.SessionID) {
		m.drainNextQueuedTurn(in.SessionID)
	}
	return DeliveryReceipt{
		DeliveryID: deliveryID,
		State:      "queued",
		SessionID:  in.SessionID,
		QueueID:    entry.ID,
	}, nil
}

func isCapabilityNotSupportedErr(err error) bool {
	if errors.Is(err, proxy.ErrCapabilityNotSupported) || errors.Is(err, ErrCapabilityUnsupported) {
		return true
	}
	var rpcErr *proxy.RPCError
	if errors.As(err, &rpcErr) && rpcErr.DomainCodeValue() == proxy.DomainCapabilityNotSupported {
		return true
	}
	return false
}

func isNativeSessionNotFoundErr(err error) bool {
	var rpcErr *proxy.RPCError
	if errors.As(err, &rpcErr) && rpcErr.DomainCodeValue() == proxy.DomainNativeSessionNotFound {
		return true
	}
	return false
}

// isDefinitePreAckError distinguishes definite pre-execution rejections (safe to release queue claim
// and preserve unsent queue item) from ambiguous transport/timeout failures where the proxy may have
// already accepted the turn/steer (P1-04, P1-05).
func isDefinitePreAckError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errStartRecovery) || errors.Is(err, proxy.ErrPreDispatch) || errors.Is(err, proxy.ErrCapabilityNotSupported) ||
		errors.Is(err, proxy.ErrNotInitialized) ||
		errors.Is(err, ErrProxyNotReady) || errors.Is(err, ErrSessionBusy) ||
		errors.Is(err, ErrCapabilityUnsupported) || errors.Is(err, ErrInvalidArgument) ||
		errors.Is(err, ErrNotFound) {
		return true
	}
	var rpcErr *proxy.RPCError
	if !errors.As(err, &rpcErr) {
		return false
	}
	// Only structured rejections with pre-acceptance semantics are safe to retry.
	// Runtime failures, cancellation and unknown RPC errors may follow delivery.
	switch rpcErr.DomainCodeValue() {
	case proxy.DomainSessionBusy, proxy.DomainTurnNotFound,
		proxy.DomainSessionNotFound, proxy.DomainSessionClosed, proxy.DomainSessionStale,
		proxy.DomainNativeSessionNotFound, proxy.DomainNotInitialized,
		proxy.DomainCapabilityNotSupported, proxy.DomainConfigRequired,
		proxy.DomainConfigValueInvalid, proxy.DomainConfigBindingInvalid,
		proxy.DomainConflict, proxy.DomainInteractionNotFound, proxy.DomainInteractionActionNotFound:
		return true
	}
	return rpcErr.Code == proxy.RPCInvalidParams || rpcErr.Code == proxy.RPCMethodNotFound
}

var knownThinkingOptionIDs = []string{
	"effort",
	"thinkingEffort",
	"thinking",
	"reasoning_effort",
	"thought_level",
	"thinking_level",
}

func isThinkingOptionRole(role string) bool {
	switch role {
	case "effort", "thinking", "reasoning_effort", "thought_level", "thinking_level":
		return true
	default:
		return false
	}
}

func configOptionSupportsValue(opt proxy.ConfigOption, val string) bool {
	if len(opt.Choices) == 0 {
		return true
	}
	for _, ch := range opt.Choices {
		if fmt.Sprint(ch.Value) == val {
			return true
		}
	}
	return false
}

func isValidExplicitThinkingValue(val string) bool {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" || len(trimmed) > 128 {
		return false
	}
	for _, r := range val {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return false
		}
	}
	return true
}

func configOptionMatchesModel(opt proxy.ConfigOption, selectedModel string) bool {
	if selectedModel == "" {
		return true
	}
	check := func(conds []proxy.ConfigCondition) bool {
		for _, cond := range conds {
			if cond.OptionID != "model" || len(cond.OneOf) == 0 {
				continue
			}
			matched := false
			for _, v := range cond.OneOf {
				if strings.TrimSpace(fmt.Sprint(v)) == selectedModel {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
		return true
	}
	return check(opt.VisibleWhen) && check(opt.EnabledWhen)
}

func selectThinkingOptionID(candidates []proxy.ConfigOption, selectedModel, val string) (string, bool) {
	if len(candidates) == 0 {
		return "", false
	}
	if selectedModel != "" {
		for _, opt := range candidates {
			if configOptionMatchesModel(opt, selectedModel) && configOptionSupportsValue(opt, val) {
				return opt.ID, true
			}
		}
		for _, opt := range candidates {
			if configOptionMatchesModel(opt, selectedModel) {
				return opt.ID, true
			}
		}
	}
	for _, opt := range candidates {
		if configOptionSupportsValue(opt, val) {
			return opt.ID, true
		}
	}
	return candidates[0].ID, true
}

// resolveLegacyThinkingOptionID maps a legacy session.ThinkingEffort value to
// the provider's advertised turn config option ID, preferring explicit role
// metadata before falling back to known canonical thinking option IDs. When
// advertisedOpts is empty, it returns "effort" to preserve legacy fallback
// behavior for unhydrated sessions. When a thinking/effort option key is
// advertised, explicit valid values are passed through under that key even if
// they are absent from the initial default-model choice list so the proxy can
// validate them for the selected model.
func resolveLegacyThinkingOptionID(advertisedOpts []proxy.ConfigOption, val string) (string, bool) {
	return resolveLegacyThinkingOptionIDForModel(advertisedOpts, "", val)
}

func resolveLegacyThinkingOptionIDForModel(advertisedOpts []proxy.ConfigOption, selectedModel, val string) (string, bool) {
	if !isValidExplicitThinkingValue(val) {
		return "", false
	}
	trimmedVal := strings.TrimSpace(val)
	if len(advertisedOpts) == 0 {
		return "effort", true
	}
	trimmedModel := strings.TrimSpace(selectedModel)

	var roleCandidates []proxy.ConfigOption
	for _, opt := range advertisedOpts {
		if isThinkingOptionRole(opt.Role) && opt.ID != "" {
			roleCandidates = append(roleCandidates, opt)
		}
	}
	if len(roleCandidates) > 0 {
		return selectThinkingOptionID(roleCandidates, trimmedModel, trimmedVal)
	}

	var knownCandidates []proxy.ConfigOption
	for _, candidateID := range knownThinkingOptionIDs {
		for _, opt := range advertisedOpts {
			if opt.ID == candidateID {
				knownCandidates = append(knownCandidates, opt)
			}
		}
	}
	if len(knownCandidates) > 0 {
		return selectThinkingOptionID(knownCandidates, trimmedModel, trimmedVal)
	}
	return "", false
}

func hasExplicitTurnConfigValue(turnCfg map[string]any, key string) bool {
	v, ok := turnCfg[key]
	if !ok || v == nil {
		return false
	}
	if s, ok := v.(string); ok && strings.TrimSpace(s) == "" {
		return false
	}
	return true
}

func hasExplicitThinkingConfig(turnCfg map[string]any, targetID string) bool {
	if targetID != "" && hasExplicitTurnConfigValue(turnCfg, targetID) {
		return true
	}
	for _, key := range knownThinkingOptionIDs {
		if hasExplicitTurnConfigValue(turnCfg, key) {
			return true
		}
	}
	return false
}

// dispatchReservedTurn persists turn, session='running', and tool_deliveries BEFORE calling
// client.TurnStart so an immediate terminal notification can never race ahead of delivery creation (P0-06, P1-04).
func (m *Manager) dispatchReservedTurn(
	ctx context.Context,
	sess storage.Session,
	ls *liveSession,
	client *proxy.Client,
	streamID string,
	turnID string,
	items []proxy.InputItem,
	in SendMessageInput,
	retry func(proxy.TurnStartParams) error,
) (DeliveryReceipt, error) {
	turnCfg, inDeliveryID, inQueueID := in.TurnConfig, in.DeliveryID, in.QueueID
	inputBytes, _ := json.Marshal(items)
	m.liveMu.RLock()
	advertisedOpts := append([]proxy.ConfigOption(nil), ls.turnConfigOptions...)
	m.liveMu.RUnlock()
	supportsLegacyTurnOption := func(id, val string) bool {
		if len(advertisedOpts) == 0 {
			return true
		}
		for _, opt := range advertisedOpts {
			if opt.ID == id {
				return configOptionSupportsValue(opt, val)
			}
		}
		return false
	}

	hasAdvertisedTurnOption := func(id string) bool {
		if len(advertisedOpts) == 0 {
			return true
		}
		for _, opt := range advertisedOpts {
			if opt.ID == id {
				return true
			}
		}
		return false
	}

	var persistedTurnJSON sql.NullString
	_ = m.db.Reader().QueryRowContext(ctx, `SELECT turn_config_json FROM sessions WHERE id = ?`, sess.ID).Scan(&persistedTurnJSON)
	var persistedTurnCfg map[string]any
	if persistedTurnJSON.Valid && strings.TrimSpace(persistedTurnJSON.String) != "" {
		_ = json.Unmarshal([]byte(persistedTurnJSON.String), &persistedTurnCfg)
	}

	effectiveTurnCfg := make(map[string]any, len(persistedTurnCfg)+len(turnCfg)+4)
	for k, v := range persistedTurnCfg {
		if v == nil || !hasAdvertisedTurnOption(k) {
			continue
		}
		if s, ok := v.(string); ok && strings.TrimSpace(s) == "" {
			continue
		}
		effectiveTurnCfg[k] = v
	}
	if sess.Model != nil {
		if v := strings.TrimSpace(*sess.Model); v != "" && supportsLegacyTurnOption("model", v) {
			effectiveTurnCfg["model"] = v
		}
	}
	selectedModel := ""
	if rawModel, ok := turnCfg["model"]; ok && rawModel != nil {
		if s, ok := rawModel.(string); ok {
			selectedModel = strings.TrimSpace(s)
		}
	}
	if selectedModel == "" {
		if rawModel, ok := effectiveTurnCfg["model"]; ok && rawModel != nil {
			if s, ok := rawModel.(string); ok {
				selectedModel = strings.TrimSpace(s)
			}
		}
	}
	if selectedModel == "" && sess.Model != nil {
		selectedModel = strings.TrimSpace(*sess.Model)
	}
	if sess.ThinkingEffort != nil {
		if v := strings.TrimSpace(*sess.ThinkingEffort); v != "" {
			optID, ok := resolveLegacyThinkingOptionIDForModel(advertisedOpts, selectedModel, v)
			if !ok && proxy.CanonicalProviderID(sess.Executor) == "codex" && isValidExplicitThinkingValue(v) {
				// Never silently drop a Codex effort lock because the catalog is stale.
				optID, ok = "effort", true
			}
			if ok && !hasExplicitThinkingConfig(turnCfg, optID) {
				model, _ := turnCfg["model"].(string)
				if model = strings.TrimSpace(model); model == "" {
					model, _ = effectiveTurnCfg["model"].(string)
				}
				ok = !m.leaveOutThinkingLevel(ctx, sess, ls, client, advertisedOpts, strings.TrimSpace(model), optID, v)
			}
			if ok && !hasExplicitThinkingConfig(turnCfg, optID) {
				if len(advertisedOpts) == 0 {
					for _, key := range knownThinkingOptionIDs {
						if hasExplicitTurnConfigValue(effectiveTurnCfg, key) {
							optID = key
							break
						}
					}
				} else {
					for _, key := range collectExistingThinkingKeys(effectiveTurnCfg, advertisedOpts) {
						if key != optID {
							delete(effectiveTurnCfg, key)
						}
					}
				}
				effectiveTurnCfg[optID] = v
			}
		}
	}
	if sess.ApprovalMode != nil && proxy.CanonicalProviderID(sess.Executor) != "claude" {
		if v := strings.TrimSpace(*sess.ApprovalMode); v != "" && supportsLegacyTurnOption("approval_mode", v) {
			effectiveTurnCfg["approval_mode"] = v
		}
	}
	if sess.ServiceTier != nil {
		if v := strings.TrimSpace(*sess.ServiceTier); v != "" && supportsLegacyTurnOption("service_tier", v) {
			effectiveTurnCfg["service_tier"] = v
		}
	}
	for k, v := range turnCfg {
		if v == nil {
			continue
		}
		if s, ok := v.(string); ok && strings.TrimSpace(s) == "" {
			continue
		}
		effectiveTurnCfg[k] = v
	}
	turnCfg = effectiveTurnCfg
	storedCfg := make(map[string]any, len(turnCfg)+1)
	for k, v := range turnCfg {
		storedCfg[k] = v
	}
	// Only the host dispatch may set this bit; never trust provider options.
	delete(storedCfg, "quiet_completion")
	d := dispatchContext(ctx, sess.ID)
	// DM scope also covers schedules and connectors. Bind owner authority to
	// this exact turn, never to provider options or a copied turn snapshot.
	delete(storedCfg, "owner_dm_turn_id")
	if d.OwnerIM && d.TriggerKind == "dm" && d.Origin != nil && d.InternalEventKind == "" {
		storedCfg["owner_dm_turn_id"] = turnID
	}
	if d.QuietCompletion {
		storedCfg["quiet_completion"] = true
	}
	if d.Origin != nil {
		storedCfg["turn_origin"] = d.Origin
		if strings.HasPrefix(d.InternalEventKind, "worker.") {
			storedCfg["internal_event_kind"] = d.InternalEventKind
		}
	}
	cfgBytes, cfgErr := json.Marshal(storedCfg)
	m.hostServicesMu.RLock()
	bind := m.bindPAOrigin
	m.hostServicesMu.RUnlock()
	bindOrigin := bind != nil && (d.Origin != nil || inQueueID != "" || d.OwnerIM || d.InternalEventKind != "")
	deliveryID := inDeliveryID
	if deliveryID == "" {
		deliveryID = uuid.NewString()
	}

	releaseReservation := func() {
		m.liveMu.Lock()
		if ls.activeTurnID == turnID {
			ls.activeTurnID = ""
			ls.activeTurnNumber = 0
		}
		m.liveMu.Unlock()
	}

	var turnNumber int
	triggerKind := resolveTurnTriggerKind(in.TriggerKind, d.TriggerKind, d.InternalEventKind, in.DisplayOrigin, d.DisplayOrigin)
	triggerMsgID := strings.TrimSpace(in.TriggerMsgID)
	if triggerMsgID == "" {
		triggerMsgID = strings.TrimSpace(d.TriggerMsgID)
	}
	compactedBefore := in.CompactedBeforeTurn || d.CompactedBeforeTurn
	m.liveMu.Lock()
	if ls != nil {
		if ls.compactedPending {
			compactedBefore = true
			ls.compactedPending = false
		}
		ls.activeTurnContextIn = 0
		ls.activeTurnOutputTokens = 0
	}
	m.liveMu.Unlock()
	compactedInt := 0
	if compactedBefore {
		compactedInt = 1
	}
	err := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		if cfgErr != nil {
			return cfgErr
		}
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(turn_number), 0) + 1 FROM turns WHERE session_id = ?`, sess.ID).Scan(&turnNumber); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO turns (
				id, session_id, turn_number, source_turn_id, status, input_json, config_json,
				trigger_kind, trigger_msg_id, compacted_before_turn
			)
			VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
		`, turnID, sess.ID, turnNumber, turnID, string(inputBytes), string(cfgBytes),
			nullStr(triggerKind), nullStr(triggerMsgID), compactedInt); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE sessions SET status = 'running', revision = revision + 1, updated_at = datetime('now') WHERE id = ?
		`, sess.ID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO tool_deliveries (id, session_id, turn_id, turn_number, queue_id, state)
			VALUES (?, ?, ?, ?, ?, 'running')
		`, deliveryID, sess.ID, turnID, turnNumber, nullStr(inQueueID)); err != nil {
			_ = tx.Rollback()
			return err
		}
		if bindOrigin {
			if err := bind(ctx, tx, sess.ID, turnID, d.Origin); err != nil {
				_ = tx.Rollback()
				return fmt.Errorf("%w: %w", errPAOriginReservation, err)
			}
		}
		return tx.Commit()
	}()
	if err != nil {
		releaseReservation()
		return DeliveryReceipt{}, err
	}

	m.liveMu.Lock()
	if ls.activeTurnID == turnID {
		ls.activeTurnNumber = turnNumber
	}
	m.liveMu.Unlock()

	if updated, err := m.GetSession(ctx, sess.ID); err == nil {
		m.emitSessionUpdated(ctx, updated)
	}

	var userTextParts []string
	for _, item := range items {
		if item.Text != "" {
			userTextParts = append(userTextParts, item.Text)
		}
	}
	userMsgData := map[string]any{
		"text": strings.Join(userTextParts, "\n"), "context_items": in.ContextItems, "composer_document": in.ComposerDocument,
		"input": items,
	}
	if deliveryID != "" {
		userMsgData["delivery_id"] = deliveryID
	}
	addMessageMetadata(userMsgData, sess.ID, in.SendID, items, imFilesFor(ctx, deliveryID))
	if originMeta := m.resolveUserMessageOrigin(ctx, sess, in); originMeta != nil {
		userMsgData["origin"] = originMeta
	}
	ev, _ := m.events.AppendEvent(ctx, sess.ID, turnID, turnID, "user_message", userMsgData)
	m.emitEventRecord(ev, sess.Executor)

	if onTurnReserved := m.getOnTurnReserved(); onTurnReserved != nil {
		onTurnReserved(ctx, sess.ID, turnID, inQueueID, deliveryID)
	}

	provInput, memInjectedBytes, accepted := m.providerInput(ctx, in, items)
	if note := m.turnNote(ctx, sess.ID, deliveryID); note != "" {
		provInput = append(provInput, proxy.InputItem{Type: "text", Text: note})
	}
	if memInjectedBytes > 0 && m.db != nil {
		if mErr := m.db.UpdateTurnMemoryInjectedBytes(context.WithoutCancel(ctx), turnID, memInjectedBytes); mErr != nil {
			slog.Debug("session: failed to record turn memory_injected_bytes", "turn_id", turnID, "error", mErr)
		}
	}

	params := proxy.TurnStartParams{
		SessionID: sess.ID,
		StreamID:  streamID,
		TurnID:    turnID,
		Input:     provInput,
		Config:    proxy.ConfigMap(turnCfg),
	}
	_, startErr := m.startTurn(ctx, client, params)
	if staleStart(startErr) && m.proxySpawner != nil {
		startErr = retry(params)
	}
	if err := startErr; err != nil {
		// Before the end of the turn is announced, so nobody takes the message for delivered.
		if isDefinitePreAckError(err) {
			_, _ = writeguard.Exec(context.WithoutCancel(ctx), &m.writeMu, m.db.Writer(), `
				UPDATE tool_deliveries SET state = 'pre_dispatch_failed', updated_at = datetime('now') WHERE id = ?
			`, deliveryID)
		}
		m.finishTurnTransaction(ctx, sess.ID, turnID, "failed", "other", proxy.RedactDiagnosticText(err.Error()))
		return DeliveryReceipt{}, err
	}

	if accepted != nil {
		accepted()
	}
	return DeliveryReceipt{
		OriginBound: bindOrigin && d.Origin != nil,
		DeliveryID:  deliveryID,
		State:       "started",
		SessionID:   sess.ID,
		TurnID:      turnID,
		TurnNumber:  turnNumber,
	}, nil
}

func (m *Manager) recordToolDeliveryErr(ctx context.Context, id, sessionID, turnID string, turnNum int, queueID, state string) error {
	var turnNumArg any
	if turnNum > 0 {
		turnNumArg = turnNum
	}
	_, err := writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
		INSERT INTO tool_deliveries (id, session_id, turn_id, turn_number, queue_id, state)
		VALUES (?, ?, ?, ?, ?, ?)
	`, id, sessionID, nullStr(turnID), turnNumArg, nullStr(queueID), state)
	return err
}

// StopSession checks revision, propagates TurnInterrupt errors (P1-14), and finalizes transactionally.
func (m *Manager) StopSession(ctx context.Context, sessionID string, expectedRev *int) (bool, error) {
	if ls := m.getLiveSession(sessionID); ls != nil && ls.sidechatParent != "" {
		if expectedRev != nil {
			return false, ErrRevisionMismatch
		}
		return m.stopSidechat(ctx, sessionID, ls)
	}
	if m.isSessionCreating(sessionID) {
		return false, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	sess, err := m.GetSession(ctx, sessionID)
	if err != nil {
		return false, err
	}
	if expectedRev != nil && sess.Revision != *expectedRev {
		return false, revisionMismatch("StopSession", *expectedRev, sess.Revision)
	}

	var waitCh chan error
	m.liveMu.Lock()
	ls := m.live[sessionID]
	var activeTurnID, streamID string
	var client *proxy.Client
	if ls != nil {
		activeTurnID = ls.activeTurnID
		streamID = ls.streamID
		client = ls.client
		if activeTurnID != "" && client != nil && !client.IsClosed() {
			waitCh = make(chan error, 1)
			ls.stopWaitTurnID = activeTurnID
			ls.stopWaitCh = waitCh
		}
	}
	m.liveMu.Unlock()

	if activeTurnID == "" {
		return true, nil
	}
	m.recordTurnFeedbackBestEffort(ctx, "stop", activeTurnID, sessionID)

	clearStopWaiter := func() {
		m.liveMu.Lock()
		if cur := m.live[sessionID]; cur != nil && cur.stopWaitCh == waitCh {
			cur.stopWaitTurnID = ""
			cur.stopWaitCh = nil
		}
		m.liveMu.Unlock()
	}

	if client != nil && !client.IsClosed() {
		wait := 10 * time.Second
		if _, err := client.TurnInterrupt(ctx, proxy.TurnInterruptParams{
			SessionID: sessionID,
			StreamID:  streamID,
			TurnID:    activeTurnID,
		}); errors.Is(err, proxy.ErrNoAnswer) {
			m.agentIsSilent(sessionID, client, m.supervisorKeyOf(sessionID, client))
			wait = 0
		} else if err != nil {
			clearStopWaiter()
			return false, err
		}
		// Wait for the Proxy's authoritative turn.completed/turn.failed notification so
		// state.turn-completed is persisted/broadcast AND any terminal SQL failure is
		// propagated synchronously to StopSession callers (R3-P1-04 / R4-P1-05).
		waitTimer := time.NewTimer(wait)
		defer waitTimer.Stop()
		select {
		case finishErr := <-waitCh:
			return false, finishErr
		case <-ctx.Done():
			clearStopWaiter()
			return false, ctx.Err()
		case <-waitTimer.C:
			clearStopWaiter()
		}
	}

	if err := m.finishTurnTransaction(ctx, sessionID, activeTurnID, "stopped", "interrupted", ""); err != nil {
		return false, err
	}
	return false, nil
}

// ---- Durable SQLite Queue Operations (P1-15) ----

func (m *Manager) readQueueRevision(ctx context.Context, sessionID string) int {
	var rev int
	_ = m.db.Reader().QueryRowContext(ctx, `SELECT revision FROM session_queue_state WHERE session_id = ?`, sessionID).Scan(&rev)
	return rev
}

func (m *Manager) checkAndBumpQueueRevisionTx(ctx context.Context, tx *sql.Tx, sessionID string, expected *int) (int, error) {
	if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO session_queue_state (session_id, revision) VALUES (?, 0)`, sessionID); err != nil {
		return 0, err
	}
	var cur int
	if err := tx.QueryRowContext(ctx, `SELECT revision FROM session_queue_state WHERE session_id = ?`, sessionID).Scan(&cur); err != nil {
		return 0, err
	}
	if expected != nil && cur != *expected {
		return cur, fmt.Errorf("%w: expected queue revision %d, actual %d", ErrRevisionMismatch, *expected, cur)
	}
	next := cur + 1
	res, err := tx.ExecContext(ctx, `UPDATE session_queue_state SET revision = ?, updated_at = datetime('now') WHERE session_id = ? AND revision = ?`, next, sessionID, cur)
	if err != nil {
		return 0, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return 0, ErrRevisionMismatch
	}
	return next, nil
}

func (m *Manager) ListQueue(ctx context.Context, sessionID string) ([]QueueEntry, int, error) {
	rows, err := m.db.Reader().QueryContext(ctx, `
		SELECT id, session_id, position, text, items_json, context_items_json, composer_document_json, translation_id, created_at, updated_at,
			`+queueHoldReasonSQL+`, `+queueSendIDSQL+`
		FROM queue_entries
		WHERE session_id = ?
		ORDER BY `+QueueOrderSQL+`, created_at ASC
	`, sessionID)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	entries := []QueueEntry{}
	for rows.Next() {
		var e QueueEntry
		var itemsJSON, ctxJSON, compJSON, transID sql.NullString
		if err := rows.Scan(&e.ID, &e.SessionID, &e.Position, &e.Text, &itemsJSON, &ctxJSON, &compJSON, &transID, &e.CreatedAt, &e.UpdatedAt, &e.HoldReason, &e.SendID); err != nil {
			return nil, 0, err
		}
		if itemsJSON.Valid {
			_ = json.Unmarshal([]byte(itemsJSON.String), &e.Items)
		}
		if ctxJSON.Valid {
			_ = json.Unmarshal([]byte(ctxJSON.String), &e.ContextItems)
		}
		if compJSON.Valid {
			_ = json.Unmarshal([]byte(compJSON.String), &e.ComposerDocument)
		}
		if transID.Valid {
			e.TranslationID = transID.String
		}
		entries = append(entries, e)
	}
	if len(entries) > 0 && entries[0].HoldReason == "" {
		entries[0].HoldReason = m.queue.waitReason(sessionID)
	}
	return entries, m.readQueueRevision(ctx, sessionID), rows.Err()
}

func (m *Manager) AddQueue(ctx context.Context, sessionID, text string, items []proxy.InputItem, ctxItems []any, composerDoc map[string]any, translationID string) (QueueEntry, []QueueEntry, int, error) {
	return m.addQueueWithSendID(ctx, sessionID, text, items, ctxItems, composerDoc, translationID, "")
}

func (m *Manager) addQueueWithSendID(ctx context.Context, sessionID, text string, items []proxy.InputItem, ctxItems []any, composerDoc map[string]any, translationID, sendID string) (QueueEntry, []QueueEntry, int, error) {
	if sendID != "" && !validSendID(sendID) {
		return QueueEntry{}, nil, 0, fmt.Errorf("%w: invalid send_id", ErrInvalidArgument)
	}
	// R10-P0-02: Reject queue mutations against any session still in flight during creation/fork!
	if m.isSessionCreating(sessionID) {
		return QueueEntry{}, nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	unlock := m.lockSessionOp(sessionID)
	defer unlock()
	return m.addQueueLocked(ctx, sessionID, text, items, ctxItems, composerDoc, translationID, "", sendID)
}

func (m *Manager) addQueueLocked(ctx context.Context, sessionID, text string, items []proxy.InputItem, ctxItems []any, composerDoc map[string]any, translationID, deliveryID, sendID string) (QueueEntry, []QueueEntry, int, error) {
	if m.isSessionCreating(sessionID) {
		return QueueEntry{}, nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	if _, err := m.GetSession(ctx, sessionID); err != nil {
		return QueueEntry{}, nil, 0, err
	}
	id := uuid.NewString()
	var itemsStr, ctxStr, compStr string
	if len(items) > 0 {
		b, _ := json.Marshal(items)
		itemsStr = string(b)
	}
	if len(ctxItems) > 0 {
		b, _ := json.Marshal(ctxItems)
		ctxStr = string(b)
	}
	if len(composerDoc) > 0 {
		b, _ := json.Marshal(composerDoc)
		compStr = string(b)
	}

	composerOrigin := m.composerOrigin(ctx, sessionID)
	if composerOrigin == nil && dispatchContext(ctx, sessionID).Origin == nil && m.needsOrigin(ctx, sessionID) {
		return QueueEntry{}, nil, 0, errQueueNoOrigin // it could never start
	}
	if (composerOrigin != nil || sendID != "") && deliveryID == "" {
		deliveryID = uuid.NewString()
	}

	var pos, rev int
	err := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(position), 0) + 1 FROM queue_entries WHERE session_id = ?`, sessionID).Scan(&pos); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO queue_entries (id, session_id, position, text, items_json, context_items_json, composer_document_json, translation_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`, id, sessionID, pos, text, nullStr(itemsStr), nullStr(ctxStr), nullStr(compStr), nullStr(translationID)); err != nil {
			_ = tx.Rollback()
			return err
		}
		// Persist the delivery policy before the queue becomes visible to a fast drain.
		if deliveryID != "" {
			d := dispatchContext(ctx, sessionID)
			if d.Origin == nil {
				d.Origin = composerOrigin
			}
			raw, err := json.Marshal(queueSnapshot{
				SendID:       sendID,
				IMFiles:      imFilesFor(ctx, deliveryID),
				Quiet:        d.QuietCompletion,
				Owner:        d.OwnerIM,
				Kind:         d.InternalEventKind,
				TriggerKind:  d.TriggerKind,
				TriggerMsgID: d.TriggerMsgID,
				Origin:       d.Origin,
				Display:      d.DisplayOrigin,
				DisplayText:  d.DisplayText,
			})
			if err != nil {
				_ = tx.Rollback()
				return err
			}
			snapshot := string(raw)
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO tool_deliveries (id, session_id, queue_id, state, config_snapshot_json)
				VALUES (?, ?, ?, 'queued', ?)
			`, deliveryID, sessionID, id, snapshot); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		rev, err = m.checkAndBumpQueueRevisionTx(ctx, tx, sessionID, nil)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		return tx.Commit()
	}()
	if err != nil {
		return QueueEntry{}, nil, 0, err
	}

	queue, _, _ := m.ListQueue(ctx, sessionID)
	m.emitQueueUpdated(sessionID, rev, queue)

	var added QueueEntry
	for _, e := range queue {
		if e.ID == id {
			added = e
			break
		}
	}
	return added, queue, rev, nil
}

func (m *Manager) UpdateQueue(ctx context.Context, sessionID, queueID, text string, expectedRev *int) (QueueEntry, []QueueEntry, int, error) {
	if m.isSessionCreating(sessionID) {
		return QueueEntry{}, nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	unlock := m.lockSessionOp(sessionID)
	defer unlock()
	if m.isSessionCreating(sessionID) {
		return QueueEntry{}, nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	itemsBytes, _ := json.Marshal([]proxy.InputItem{{Type: "text", Text: text}})
	var rev int
	err := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		// P1-04: Reject mutating an actively claimed queue entry!
		var claimed int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ? AND session_id = ?`, queueID, sessionID).Scan(&claimed); err != nil {
			_ = tx.Rollback()
			return err
		}
		if claimed > 0 {
			_ = tx.Rollback()
			return fmt.Errorf("%w: queue entry %q is currently claimed for delivery", ErrConflict, queueID)
		}
		rev, err = m.checkAndBumpQueueRevisionTx(ctx, tx, sessionID, expectedRev)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE queue_entries SET text = ?, items_json = ?, updated_at = datetime('now')
			WHERE id = ? AND session_id = ?
		`, text, string(itemsBytes), queueID, sessionID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			_ = tx.Rollback()
			return ErrNotFound
		}
		return tx.Commit()
	}()
	if err != nil {
		return QueueEntry{}, nil, 0, err
	}

	queue, _, _ := m.ListQueue(ctx, sessionID)
	m.emitQueueUpdated(sessionID, rev, queue)
	var updated QueueEntry
	for _, e := range queue {
		if e.ID == queueID {
			updated = e
			break
		}
	}
	return updated, queue, rev, nil
}

func (m *Manager) RemoveQueue(ctx context.Context, sessionID, queueID string, expectedRev *int) ([]QueueEntry, int, error) {
	if m.isSessionCreating(sessionID) {
		return nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	unlock := m.lockSessionOp(sessionID)
	defer unlock()
	if m.isSessionCreating(sessionID) {
		return nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	var rev int
	err := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		// P1-04: Reject removing an actively claimed queue entry!
		var claimed int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ? AND session_id = ?`, queueID, sessionID).Scan(&claimed); err != nil {
			_ = tx.Rollback()
			return err
		}
		if claimed > 0 {
			_ = tx.Rollback()
			return fmt.Errorf("%w: queue entry %q is currently claimed for delivery", ErrConflict, queueID)
		}
		rev, err = m.checkAndBumpQueueRevisionTx(ctx, tx, sessionID, expectedRev)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE tool_deliveries SET state='stopped',updated_at=datetime('now') WHERE queue_id=? AND session_id=? AND state='queued'`, queueID, sessionID); err != nil {
			_ = tx.Rollback()
			return err
		}
		res, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE id = ? AND session_id = ?`, queueID, sessionID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			_ = tx.Rollback()
			return ErrNotFound
		}
		return tx.Commit()
	}()
	if err != nil {
		return nil, 0, err
	}
	queue, _, _ := m.ListQueue(ctx, sessionID)
	m.emitQueueUpdated(sessionID, rev, queue)
	return queue, rev, nil
}

func (m *Manager) ClearQueue(ctx context.Context, sessionID string, expectedRev *int) ([]QueueEntry, int, error) {
	if m.isSessionCreating(sessionID) {
		return nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	unlock := m.lockSessionOp(sessionID)
	defer unlock()
	if m.isSessionCreating(sessionID) {
		return nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	prev, _, err := m.ListQueue(ctx, sessionID)
	if err != nil {
		return nil, 0, err
	}
	var rev int
	err = func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		// P1-04: Reject clearing queue while any entry is actively claimed for delivery!
		var claimed int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE session_id = ?`, sessionID).Scan(&claimed); err != nil {
			_ = tx.Rollback()
			return err
		}
		if claimed > 0 {
			_ = tx.Rollback()
			return fmt.Errorf("%w: cannot clear queue while a delivery claim is active", ErrConflict)
		}
		rev, err = m.checkAndBumpQueueRevisionTx(ctx, tx, sessionID, expectedRev)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE tool_deliveries SET state='stopped',updated_at=datetime('now') WHERE session_id=? AND state='queued' AND queue_id IN (SELECT id FROM queue_entries WHERE session_id=?)`, sessionID, sessionID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE session_id = ?`, sessionID); err != nil {
			_ = tx.Rollback()
			return err
		}
		return tx.Commit()
	}()
	if err != nil {
		return nil, 0, err
	}
	m.emitQueueUpdated(sessionID, rev, []QueueEntry{})
	return prev, rev, nil
}

// Mirror the exact claimed attempt, including a terminal state if completion
// beat the ACK. An empty ID reconciles all retained claims during recovery.
func reconcileClaim(ctx context.Context, tx interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, id string) error {
	_, err := tx.ExecContext(ctx, `UPDATE tool_deliveries AS original
		SET state=attempt.state, turn_id=attempt.turn_id, turn_number=attempt.turn_number, updated_at=datetime('now')
		FROM queue_entry_claims c JOIN tool_deliveries attempt ON attempt.id=c.delivery_id
		WHERE original.state='queued' AND original.queue_id=c.queue_id AND original.session_id=c.session_id
		  AND attempt.state NOT IN ('queued','pre_dispatch_failed') AND (?='' OR c.queue_id=?)`, id, id)
	return err
}

// claimAndDispatchQueue is the SINGLE unified queue-head claim + dispatch + finalization
// implementation shared by both manual SendQueueNow and the queue runner (P1-02, P1-13, P1-15).
//
// byOwner: the owner asked for it. Then a message that is set aside may go too, after the others.
func (m *Manager) claimAndDispatchQueue(ctx context.Context, sessionID string, expectedRev *int, busyPolicy, deliveryID string, byOwner bool) (string, []QueueEntry, int, error) {
	if m.isSessionCreating(sessionID) {
		return "", nil, 0, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessionID)
	}
	candidates := QueueStartableSQL
	if byOwner {
		candidates = `NOT ` + queueRetainedSQL
	}
	var head QueueEntry
	var snapshot queueSnapshot
	var entries []QueueEntry
	var claimedRev int

	claimErr := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var curRev int
		_ = tx.QueryRowContext(ctx, `SELECT revision FROM session_queue_state WHERE session_id = ?`, sessionID).Scan(&curRev)
		if expectedRev != nil && curRev != *expectedRev {
			_ = tx.Rollback()
			return fmt.Errorf("%w: expected queue revision %d, actual %d", ErrRevisionMismatch, *expectedRev, curRev)
		}
		rows, err := tx.QueryContext(ctx, `
			SELECT id, session_id, position, text, items_json, context_items_json, composer_document_json, translation_id, created_at, updated_at, `+candidates+`, `+queueSendIDSQL+`
			FROM queue_entries WHERE session_id = ? ORDER BY `+QueueOrderSQL+`
		`, sessionID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		for rows.Next() {
			var e QueueEntry
			var itemsJSON, ctxJSON, compJSON, transID sql.NullString
			var candidate bool
			if err := rows.Scan(&e.ID, &e.SessionID, &e.Position, &e.Text, &itemsJSON, &ctxJSON, &compJSON, &transID, &e.CreatedAt, &e.UpdatedAt, &candidate, &e.SendID); err != nil {
				_ = rows.Close()
				_ = tx.Rollback()
				return err
			}
			if itemsJSON.Valid {
				_ = json.Unmarshal([]byte(itemsJSON.String), &e.Items)
			}
			if ctxJSON.Valid {
				_ = json.Unmarshal([]byte(ctxJSON.String), &e.ContextItems)
			}
			if compJSON.Valid {
				_ = json.Unmarshal([]byte(compJSON.String), &e.ComposerDocument)
			}
			if transID.Valid {
				e.TranslationID = transID.String
			}
			entries = append(entries, e)
			if candidate && head.ID == "" {
				head = e
			}
		}
		_ = rows.Close()
		if head.ID == "" {
			_ = tx.Rollback()
			claimedRev = curRev
			if byOwner && len(entries) > 0 {
				return errQueueHeadClaimed
			}
			return nil
		}
		var raw string
		err = tx.QueryRowContext(ctx, `SELECT COALESCE((SELECT config_snapshot_json FROM tool_deliveries WHERE session_id=? AND queue_id=? AND state='queued'),'{}')`, sessionID, head.ID).Scan(&raw)
		if err == nil {
			err = json.Unmarshal([]byte(raw), &snapshot)
		}
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		// Atomically claim head entry in queue_entry_claims; any concurrent or preclaimed head fails cleanly!
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO queue_entry_claims (queue_id, session_id, delivery_id)
			VALUES (?, ?, ?)
		`, head.ID, sessionID, deliveryID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			_ = tx.Rollback()
			return fmt.Errorf("%w: %q", errQueueHeadClaimed, head.ID)
		}
		// Bump queue revision immediately so any concurrent caller with the old expectedRev also fails CAS.
		newRev, err := m.checkAndBumpQueueRevisionTx(ctx, tx, sessionID, expectedRev)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		claimedRev = newRev
		return tx.Commit()
	}()
	if claimErr != nil {
		return "", nil, 0, claimErr
	}
	if head.ID == "" {
		return "noop", entries, claimedRev, nil
	}

	releaseClaim := func() {
		_, _ = writeguard.Exec(context.WithoutCancel(ctx), &m.writeMu, m.db.Writer(), `
			DELETE FROM queue_entry_claims WHERE queue_id = ? AND delivery_id = ?
		`, head.ID, deliveryID)
	}

	if snapshot.Origin == nil && !m.hasActiveTurn(sessionID) {
		snapshot.Origin = m.composerOrigin(ctx, sessionID)
		if snapshot.Origin == nil && !byOwner && m.needsOrigin(ctx, sessionID) {
			releaseClaim()
			return "", entries, claimedRev, errQueueNoOrigin
		}
	}
	if snapshot.IMFiles != nil {
		// The queue claim has its own delivery ID.
		ctx = context.WithValue(ctx, imAttachmentsKey(deliveryID), snapshot.IMFiles)
	}
	ctx = WithPADispatch(ctx, PADispatch{
		SessionID:         sessionID,
		QuietCompletion:   snapshot.Quiet,
		OwnerIM:           snapshot.Owner,
		Origin:            snapshot.Origin,
		InternalEventKind: snapshot.Kind,
		TriggerKind:       snapshot.TriggerKind,
		TriggerMsgID:      snapshot.TriggerMsgID,
		DisplayText:       snapshot.DisplayText,
		DisplayOrigin:     snapshot.Display,
	})
	receipt, err := m.SendMessage(ctx, SendMessageInput{
		SendID:           snapshot.SendID,
		SessionID:        sessionID,
		Text:             head.Text,
		Items:            head.Items,
		ContextItems:     head.ContextItems,
		ComposerDocument: head.ComposerDocument,
		TranslationID:    head.TranslationID,
		Busy:             busyPolicy,
		DeliveryID:       deliveryID,
		QueueID:          head.ID,
		TriggerKind:      snapshot.TriggerKind,
		TriggerMsgID:     snapshot.TriggerMsgID,
	})
	if err != nil {
		if errors.Is(err, errSteerMissedTurn) {
			releaseClaim()
			if !m.hasActiveTurn(sessionID) {
				m.drainNextQueuedTurn(sessionID)
			}
			return "queued", entries, claimedRev, nil
		}
		// P1-04 (Round 5): Release claim ONLY on definite pre-ACK rejection; retain claim on
		// ambiguous transport/timeout errors so an already-accepted turn cannot be duplicated!
		if errors.Is(err, errPAOriginReservation) || isDefinitePreAckError(err) {
			releaseClaim()
		} else {
			syncErr := func() error {
				m.writeMu.Lock()
				defer m.writeMu.Unlock()
				return reconcileClaim(context.WithoutCancel(ctx), m.db.Writer(), head.ID)
			}()
			if syncErr != nil {
				err = errors.Join(err, syncErr)
			}
		}
		m.publishQueue(context.WithoutCancel(ctx), sessionID)
		return "", entries, claimedRev, err
	}

	// Remove ONLY our owned claimed queue row after provider acknowledgement!
	var finalRev int
	rmErr := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(context.WithoutCancel(ctx), nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var owned int
		if err := tx.QueryRowContext(context.WithoutCancel(ctx), `
			SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ? AND delivery_id = ?
		`, head.ID, deliveryID).Scan(&owned); err != nil || owned == 0 {
			_ = tx.Rollback()
			return ErrConflict
		}
		if err := reconcileClaim(context.WithoutCancel(ctx), tx, head.ID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(context.WithoutCancel(ctx), `DELETE FROM queue_entries WHERE id = ? AND session_id = ?`, head.ID, sessionID); err != nil {
			_ = tx.Rollback()
			return err
		}
		var bumpErr error
		finalRev, bumpErr = m.checkAndBumpQueueRevisionTx(context.WithoutCancel(ctx), tx, sessionID, nil)
		if bumpErr != nil {
			_ = tx.Rollback()
			return bumpErr
		}
		return tx.Commit()
	}()
	if rmErr != nil {
		return receipt.State, entries, claimedRev, rmErr
	}
	remaining, _, _ := m.ListQueue(ctx, sessionID)
	m.emitQueueUpdated(sessionID, finalRev, remaining)
	return receipt.State, remaining, finalRev, nil
}

// SendQueueNow transactionally claims/reserves the head queue entry with a stable delivery ID
// BEFORE provider dispatch (rejecting concurrent claimers on the same head/revision, P1-02, P1-13).
func (m *Manager) SendQueueNow(ctx context.Context, sessionID string, expectedRev *int) (string, []QueueEntry, int, error) {
	ctx, cancel := m.dispatchContext(ctx)
	defer cancel()
	defer m.lockQueueStart(sessionID)()
	return m.claimAndDispatchQueue(ctx, sessionID, expectedRev, "steer", uuid.NewString(), true)
}

func (m *Manager) drainNextQueuedTurn(sessionID string) { m.startQueue(sessionID, 0) }

// ---- Interaction / Approval Engine (P0-04, P1-16) ----

type RespondInteractionInput struct {
	// Reserve binds a local owner's receipt to the durable provider response before dispatch.
	Reserve                     func(*sql.Tx, string) error `json:"-"`
	SessionID                   string                      `json:"session_id"`
	InteractionID               string                      `json:"interaction_id"`
	Decision                    string                      `json:"decision,omitempty"`
	Answers                     map[string]any              `json:"answers,omitempty"`
	NativeOptionID              string                      `json:"native_option_id,omitempty"`
	ExpectedInteractionRevision *int                        `json:"expected_interaction_revision,omitempty"`
	ExpectedInbox               *ws.AttentionInboxRef       `json:"expected_inbox,omitempty"`
	ResolvedBy                  string                      `json:"resolved_by,omitempty"`
}

var validDecisions = map[string]bool{
	"allow_once":       true,
	"allow_session":    true,
	"decline":          true,
	"accept_with_auto": true,
	"accept_with_ask":  true,
	"keep_planning":    true,
}

func isAllowDecision(dec string) bool {
	return dec == "allow_once" || dec == "allow_session" || dec == "accept_with_auto" || dec == "accept_with_ask"
}

func isDeclineDecision(dec string) bool {
	return dec == "decline" || dec == "keep_planning"
}

// NativeOptionDecision returns an empty string for buttons without approval
// semantics. Permission kinds take precedence over display hints.
func NativeOptionDecision(opt NativeInteractionOption) string {
	kind := effectiveOptionKind(opt)
	if kind == "allow_session" || kind == "acceptForSession" || kind == "grantForSession" {
		return "allow_session"
	}
	if decision := decisionForACPKind(kind); decision != "" {
		return decision
	}
	for _, word := range []string{opt.Kind, opt.OptionID} {
		id := strings.ToLower(strings.TrimSpace(word))
		switch id {
		case "decline", "deny", "cancel", "cancelled", "dismiss", "keep_planning":
			return "decline"
		}
		if strings.HasPrefix(id, "reject") {
			return "decline"
		}
	}
	id := strings.ToLower(strings.TrimSpace(opt.OptionID))
	if strings.HasPrefix(id, "allow") || strings.HasPrefix(id, "accept") ||
		strings.HasPrefix(id, "approve") || strings.HasPrefix(id, "grant") {
		if strings.Contains(id, "always") || strings.Contains(id, "session") {
			return "allow_session"
		}
		return "allow_once"
	}
	if opt.Style == "danger" {
		return "decline"
	}
	return ""
}

func isPlanCategory(category string) bool {
	return category == "exit_plan_mode" || category == "plan"
}

func isPlanDecision(dec string) bool {
	return dec == "accept_with_auto" || dec == "accept_with_ask" || dec == "keep_planning"
}

// effectiveOptionKind normalizes recognized bare ACP action IDs (allow_once, allow_always,
// reject_once, reject_always, allow_session) to their canonical ACP permission option kind matching
// packages/host/src/event/project-protocol-v2.ts:327 so legacy proxies omitting permissionOptionKinds
// can NEVER bypass scope-escalation validation (P0-01).
func effectiveOptionKind(opt NativeInteractionOption) string {
	k := strings.TrimSpace(opt.Kind)
	if acpPermissionKinds[k] {
		return k
	}
	id := strings.TrimSpace(opt.OptionID)
	if acpPermissionKinds[id] {
		return id
	}
	if id == "allow_session" || id == "acceptForSession" || id == "grantForSession" {
		return "allow_always"
	}
	if k != "" && k != "other" {
		return k
	}
	if id != "" {
		return id
	}
	return "other"
}

// validateDecisionMatchesOption enforces P0-01 (Round 5 & Round 6) & P0-03 exact ACP permission-kind
// correspondence (including normalized bare ACP action IDs!) and plan-mode category enforcement across
// BOTH explicit native_option_id and implicit decision-only paths so allow_once can NEVER escalate to allow_always!
func validateDecisionMatchesOption(decision string, category string, opt NativeInteractionOption) error {
	if decision == "" {
		return nil
	}
	if isPlanDecision(decision) && !isPlanCategory(category) {
		return fmt.Errorf("%w: plan decision %q is not valid for interaction category %q", ErrInvalidArgument, decision, category)
	}
	kind := effectiveOptionKind(opt)
	if acpPermissionKinds[kind] {
		expectedDec := decisionForACPKind(kind)
		if isPlanCategory(category) {
			planAllowOK := (decision == "accept_with_auto" || decision == "accept_with_ask") &&
				(kind == "allow_once" || kind == "allow_always")
			planDenyOK := decision == "keep_planning" &&
				(kind == "reject_once" || kind == "reject_always")
			if decision != expectedDec && !planAllowOK && !planDenyOK {
				return fmt.Errorf("%w: decision %q does not match advertised ACP option kind %q (expected %q)", ErrInvalidArgument, decision, kind, expectedDec)
			}
			return nil
		}
		if decision != expectedDec {
			return fmt.Errorf("%w: decision %q does not match advertised ACP option kind %q (expected %q)", ErrInvalidArgument, decision, kind, expectedDec)
		}
		return nil
	}
	mapped := NativeOptionDecision(opt)
	if isDeclineDecision(decision) && isAllowDecision(mapped) {
		return fmt.Errorf("%w: contradictory decision %q with allow option %q", ErrInvalidArgument, decision, opt.OptionID)
	}
	if isAllowDecision(decision) && mapped == "decline" {
		return fmt.Errorf("%w: contradictory decision %q with reject option %q", ErrInvalidArgument, decision, opt.OptionID)
	}
	return nil
}

// validateApprovalChoice enforces P0-01 (Round 5 & Round 6) & P0-04 advertised option membership, exact ACP
// scope correspondence, category checks, and mutually exclusive decision semantics before reserving
// or dispatching to the proxy.
func validateApprovalChoice(in RespondInteractionInput, cur Interaction) (actionID string, decision string, err error) {
	if in.Decision != "" && isPlanDecision(in.Decision) && !isPlanCategory(cur.Category) {
		return "", "", fmt.Errorf("%w: plan decision %q is not valid for interaction category %q", ErrInvalidArgument, in.Decision, cur.Category)
	}
	if in.NativeOptionID != "" {
		var matched *NativeInteractionOption
		for i := range cur.NativeOptions {
			if cur.NativeOptions[i].OptionID == in.NativeOptionID {
				matched = &cur.NativeOptions[i]
				break
			}
		}
		if matched == nil {
			return "", "", fmt.Errorf("%w: native_option_id %q is not an advertised option", ErrInvalidArgument, in.NativeOptionID)
		}
		if err := validateDecisionMatchesOption(in.Decision, cur.Category, *matched); err != nil {
			return "", "", err
		}
		actionID = matched.OptionID
		decision = in.Decision
		if decision == "" {
			decision = NativeOptionDecision(*matched)
			if decision == "" {
				// Storage only: never treat an unclassified answer as a grant.
				decision = "answered"
			}
		}
		return actionID, decision, nil
	}

	decision = in.Decision
	if decision == "" {
		decision = "allow_once"
	}
	if isPlanDecision(decision) && !isPlanCategory(cur.Category) {
		return "", "", fmt.Errorf("%w: plan decision %q is not valid for interaction category %q", ErrInvalidArgument, decision, cur.Category)
	}
	actionID = mapDecisionToActionID(decision, cur.Category, cur.NativeOptions)
	if len(cur.NativeOptions) > 0 {
		var matched *NativeInteractionOption
		for i := range cur.NativeOptions {
			if cur.NativeOptions[i].OptionID == actionID {
				matched = &cur.NativeOptions[i]
				break
			}
		}
		if matched == nil {
			return "", "", fmt.Errorf("%w: decision %q has no compatible advertised native option", ErrInvalidArgument, decision)
		}
		if err := validateDecisionMatchesOption(decision, cur.Category, *matched); err != nil {
			return "", "", err
		}
	}
	return actionID, decision, nil
}

type DispatchInteractionResponseInput struct {
	SessionID      string
	InteractionID  string
	Decision       string
	NativeOptionID string
	Answers        map[string]any
}

// DispatchInteractionResponse sends a response for an interaction whose persistence
// and reservation are owned by the MCP dispatcher.
func (m *Manager) DispatchInteractionResponse(ctx context.Context, in DispatchInteractionResponseInput) error {
	cur, err := m.GetInteraction(ctx, in.InteractionID)
	if err != nil {
		return err
	}
	if cur.SessionID != in.SessionID || cur.TurnID == nil || *cur.TurnID == "" {
		return ErrNotFound
	}
	actionID, _, err := validateApprovalChoice(RespondInteractionInput{
		SessionID: in.SessionID, InteractionID: in.InteractionID, Decision: in.Decision,
		NativeOptionID: in.NativeOptionID, Answers: in.Answers,
	}, cur)
	if err != nil {
		return err
	}
	m.liveMu.RLock()
	ls := m.live[in.SessionID]
	var client *proxy.Client
	var streamID, activeTurnID string
	if ls != nil {
		client, streamID, activeTurnID = ls.client, ls.streamID, ls.activeTurnID
	}
	m.liveMu.RUnlock()
	if client == nil || client.IsClosed() || streamID == "" {
		return fmt.Errorf("%w: no live proxy attached for approval delivery", ErrProxyNotReady)
	}
	if !client.HasCapability(proxy.CapInteraction) {
		return fmt.Errorf("%w: %s", ErrCapabilityUnsupported, proxy.CapInteraction)
	}
	if activeTurnID != *cur.TurnID {
		return fmt.Errorf("%w: interaction turn %q does not match active turn %q", ErrConflict, *cur.TurnID, activeTurnID)
	}
	values := in.Answers
	if values == nil {
		values = map[string]any{}
	}
	responseID := uuid.NewString()
	ack, err := client.InteractionRespond(ctx, proxy.InteractionRespondParams{
		SessionID: in.SessionID, StreamID: streamID, TurnID: *cur.TurnID,
		ResponseID: responseID, InteractionID: in.InteractionID, ActionID: actionID, Values: values,
	})
	if err != nil {
		return err
	}
	if !ack.Accepted || ack.InteractionID != in.InteractionID || ack.ResponseID != responseID {
		return fmt.Errorf("%w: provider returned an uncorrelated interaction acknowledgement", ErrConflict)
	}
	return nil
}

// RespondInteraction enforces advertised options, durable response identity,
// inbox revision checks, and correlated provider delivery.
func (m *Manager) RespondInteraction(ctx context.Context, in RespondInteractionInput) (Interaction, error) {
	if m.isSessionCreating(in.SessionID) {
		return Interaction{}, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, in.SessionID)
	}
	if in.SessionID == "" || in.InteractionID == "" {
		return Interaction{}, fmt.Errorf("%w: session_id and interaction_id are required", ErrInvalidArgument)
	}
	if in.Decision != "" && !validDecisions[in.Decision] {
		return Interaction{}, fmt.Errorf("%w: invalid decision %q", ErrInvalidArgument, in.Decision)
	}
	if in.Decision == "" && in.NativeOptionID == "" && len(in.Answers) == 0 {
		return Interaction{}, fmt.Errorf("%w: decision, native_option_id, or answers is required", ErrInvalidArgument)
	}
	if ls := m.getLiveSession(in.SessionID); ls != nil && ls.sidechatParent != "" {
		return m.respondSidechat(ctx, in, ls)
	}

	cur, err := m.GetInteraction(ctx, in.InteractionID)
	if err != nil {
		return Interaction{}, err
	}
	if cur.SessionID != in.SessionID {
		return Interaction{}, ErrNotFound
	}
	if cur.Status != "pending" && cur.Status != "resolving" {
		return Interaction{}, ErrAlreadyResolved
	}
	if in.ExpectedInteractionRevision != nil && cur.Revision != *in.ExpectedInteractionRevision {
		return Interaction{}, fmt.Errorf("%w: expected interaction revision %d, actual %d", ErrRevisionMismatch, *in.ExpectedInteractionRevision, cur.Revision)
	}

	// P0-04: Strictly validate advertised native option membership & non-contradictory decisions!
	actionID, decision, err := validateApprovalChoice(in, cur)
	if err != nil {
		return Interaction{}, err
	}

	inboxID := "approval:" + in.InteractionID
	// P0-04: Validate expected_inbox occurrence identity & generation BEFORE dispatching!
	if in.ExpectedInbox != nil {
		if err := in.ExpectedInbox.Validate(); err != nil {
			return Interaction{}, fmt.Errorf("%w: %v", ErrInvalidArgument, err)
		}
		if in.ExpectedInbox.ID != inboxID {
			return Interaction{}, fmt.Errorf("%w: expected_inbox.id mismatch", ErrConflict)
		}
		var dbGen int
		var dbStatus string
		err := m.db.Reader().QueryRowContext(ctx, `SELECT generation, status FROM inbox_items WHERE id = ?`, inboxID).Scan(&dbGen, &dbStatus)
		if err != nil || dbGen != in.ExpectedInbox.Generation || dbStatus != "pending" {
			return Interaction{}, fmt.Errorf("%w: stale expected_inbox occurrence", ErrConflict)
		}
	}

	// P0-02: Require matching live proxy client, stream, persisted interaction turn, and capability
	// BEFORE reserving `resolving`! Never resolve an interaction without correlated provider delivery.
	if cur.TurnID == nil || *cur.TurnID == "" {
		return Interaction{}, fmt.Errorf("%w: interaction missing persisted turn identity", ErrConflict)
	}
	persistedTurnID := *cur.TurnID

	m.liveMu.Lock()
	ls := m.live[in.SessionID]
	var client *proxy.Client
	var streamID, activeTurnID string
	if ls != nil {
		client = ls.client
		streamID = ls.streamID
		activeTurnID = ls.activeTurnID
	}
	m.liveMu.Unlock()

	if client == nil || client.IsClosed() || streamID == "" {
		return Interaction{}, fmt.Errorf("%w: no live proxy attached for approval delivery", ErrProxyNotReady)
	}
	if !client.HasCapability(proxy.CapInteraction) {
		return Interaction{}, fmt.Errorf("%w: %s", ErrCapabilityUnsupported, proxy.CapInteraction)
	}
	if activeTurnID != persistedTurnID {
		return Interaction{}, fmt.Errorf("%w: interaction turn %q does not match active turn %q", ErrConflict, persistedTurnID, activeTurnID)
	}

	turnID := persistedTurnID
	resolvedBy := in.ResolvedBy
	if resolvedBy == "" {
		resolvedBy = "web"
	}
	var ansStr string
	canonAnswersJSON := "{}"
	if len(in.Answers) > 0 {
		b, err := json.Marshal(in.Answers)
		if err != nil {
			return Interaction{}, fmt.Errorf("%w: invalid answers payload: %v", ErrInvalidArgument, err)
		}
		ansStr = string(b)
		canonAnswersJSON = string(b)
	}
	occurrenceKey := fmt.Sprintf("%s|%s|%s", in.SessionID, persistedTurnID, in.InteractionID)

	// P0-04 + P1-01 + P1-16: Step 1 — Persist response_id AND canonical payload (action, decision,
	// canonical answers, occurrence) durably BEFORE proxy dispatch!
	// If already `resolving` after an ambiguous failure, ONLY allow an idempotent retry when
	// EVERY canonical field matches identically; changed answers MUST fail with ErrConflict!
	var respID string
	resolvingRev := cur.Revision
	err = func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var existingRespID, existingAction, existingDec, existingAnswers, existingOcc string
		rowErr := tx.QueryRowContext(ctx, `
			SELECT response_id, action_id, decision, COALESCE(answers_json, '{}'), COALESCE(occurrence_key, '')
			FROM proxy_interaction_responses WHERE interaction_id = ?
		`, in.InteractionID).Scan(&existingRespID, &existingAction, &existingDec, &existingAnswers, &existingOcc)
		if rowErr == nil {
			if in.Reserve != nil {
				_ = tx.Rollback()
				return ErrAlreadyResolved
			}
			if existingAction != actionID || existingDec != decision || existingAnswers != canonAnswersJSON ||
				(existingOcc != "" && existingOcc != occurrenceKey) {
				_ = tx.Rollback()
				return fmt.Errorf("%w: interaction already in-flight with different action/decision/answers; cannot alter payload", ErrConflict)
			}
			respID = existingRespID
			return tx.Commit()
		}
		if cur.Status != "pending" {
			_ = tx.Rollback()
			return ErrAlreadyResolved
		}
		respID = uuid.NewString()
		resolvingRev = cur.Revision + 1
		res, err := tx.ExecContext(ctx, `
			UPDATE proxy_interactions
			SET status = 'resolving', decision = ?, answers_json = ?, resolved_by = ?, revision = revision + 1
			WHERE id = ? AND session_id = ? AND turn_id = ? AND status = 'pending' AND revision = ?
		`, decision, nullStr(ansStr), resolvedBy, in.InteractionID, in.SessionID, persistedTurnID, cur.Revision)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			_ = tx.Rollback()
			return ErrAlreadyResolved
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO proxy_interaction_responses (interaction_id, response_id, action_id, decision, answers_json, occurrence_key)
			VALUES (?, ?, ?, ?, ?, ?)
		`, in.InteractionID, respID, actionID, decision, canonAnswersJSON, occurrenceKey); err != nil {
			_ = tx.Rollback()
			return err
		}
		if in.Reserve != nil {
			if err := in.Reserve(tx, respID); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		return tx.Commit()
	}()
	if err != nil {
		return Interaction{}, err
	}

	// P0-02 + P0-04: Step 2 — Mandatory provider delivery & correlated acknowledgement BEFORE finalizing resolved!
	values := in.Answers
	if values == nil {
		values = map[string]any{}
	}
	ack, err := client.InteractionRespond(ctx, proxy.InteractionRespondParams{
		SessionID:     in.SessionID,
		StreamID:      streamID,
		TurnID:        turnID,
		ResponseID:    respID,
		InteractionID: in.InteractionID,
		ActionID:      actionID,
		Values:        values,
	})
	if err != nil || !ack.Accepted || ack.InteractionID != in.InteractionID || ack.ResponseID != respID {
		// P0-04: Only roll back to pending on a definitive synchronous RPC rejection (proxy explicitly
		// rejected the request before applying it). For ambiguous delivery errors (timeouts, cancellations,
		// transport/process drops), DO NOT reopen `pending` or delete the persisted response_id!
		definitiveReject := isDefinitePreAckError(err)
		if definitiveReject {
			// P1-05 (Round 9): Execute response deletion and pending restoration in ONE checked atomic
			// SQL transaction (checking every error and RowsAffected). On rollback failure, keep both
			// records consistent so idempotent retry works after fault removal; re-arm expiry ONLY after commit!
			rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			rbErr := func() error {
				m.writeMu.Lock()
				defer m.writeMu.Unlock()
				tx, tErr := m.db.Writer().BeginTx(rbCtx, nil)
				if tErr != nil {
					return tErr
				}
				defer tx.Rollback()
				delRes, dErr := tx.ExecContext(rbCtx, `
					DELETE FROM proxy_interaction_responses WHERE interaction_id = ? AND response_id = ?
				`, in.InteractionID, respID)
				if dErr != nil {
					_ = tx.Rollback()
					return dErr
				}
				if n, rErr := delRes.RowsAffected(); rErr != nil || n != 1 {
					_ = tx.Rollback()
					if rErr != nil {
						return rErr
					}
					return fmt.Errorf("rollback response delete affected %d rows", n)
				}
				updRes, uErr := tx.ExecContext(rbCtx, `
					UPDATE proxy_interactions
					SET status = 'pending', decision = NULL, answers_json = NULL, resolved_by = NULL, revision = revision + 1
					WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ?
				`, in.InteractionID, in.SessionID, resolvingRev)
				if uErr != nil {
					_ = tx.Rollback()
					return uErr
				}
				if n, rErr := updRes.RowsAffected(); rErr != nil || n != 1 {
					_ = tx.Rollback()
					if rErr != nil {
						return rErr
					}
					return fmt.Errorf("rollback interaction restore affected %d rows", n)
				}
				return tx.Commit()
			}()
			rbCancel()
			if rbErr != nil {
				return Interaction{}, fmt.Errorf("session: interaction rejected (%v) and atomic rollback failed: %w", err, rbErr)
			}
			// P2-01 (Round 8) + P1-05 (Round 9): Re-arm expiry ONLY after atomic rollback to pending committed!
			if m.interactionTimeout > 0 {
				interID := in.InteractionID
				sessIDCopy := in.SessionID
				m.liveMu.Lock()
				if !m.closed {
					if _, exists := m.timers[interID]; !exists {
						m.timers[interID] = time.AfterFunc(m.interactionTimeout, func() {
							m.expireInteraction(m.bgCtx, sessIDCopy, interID)
						})
					}
				}
				m.liveMu.Unlock()
			}
		}
		if err != nil {
			return Interaction{}, err
		}
		return Interaction{}, fmt.Errorf("%w: interaction.respond unacknowledged", proxy.ErrProtocolViolation)
	}

	// Step 3 — P1-03 (Round 5 & Round 6): Route through the SINGLE shared atomic finalizer so both
	// direct ACK and provider interaction.resolved notifications enforce all SQL & Commit checks identically!
	if _, finalizeErr := m.finalizeInteractionAtomic(ctx, in.SessionID, in.InteractionID, "resolved", nil, nil, false); finalizeErr != nil {
		return Interaction{}, fmt.Errorf("session: finalize resolved interaction %q: %w", in.InteractionID, finalizeErr)
	}
	// P2-01 (Round 8): Stop and remove the pending expiry timer ONLY AFTER finalization commits!
	m.liveMu.Lock()
	if t, ok := m.timers[in.InteractionID]; ok {
		t.Stop()
		delete(m.timers, in.InteractionID)
	}
	m.liveMu.Unlock()

	updated, err := m.GetInteraction(ctx, in.InteractionID)
	if err != nil {
		return Interaction{}, err
	}

	m.emit("approval:updated", in.SessionID, map[string]any{
		"type":     "approval:updated",
		"approval": updated.ToApprovalWire(),
	})
	m.emitAttentionControl([]ws.AttentionControlItem{{
		ID:         inboxID,
		Generation: 1,
		Revision:   updated.Revision,
		Read:       true,
		Terminal:   true,
	}})
	m.emitAttentionBadge(ctx)
	return updated, nil
}

// closeApprovalInboxAndResumeSessionTx enforces RowsAffected() AND transactional postconditions
// on both inbox_items and sessions so SQLite RAISE(IGNORE) triggers can NEVER commit split state
// (R10-P1-04).
func closeApprovalInboxAndResumeSessionTx(ctx context.Context, tx *sql.Tx, sessionID, inboxID string) error {
	var openInbox int64
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM inbox_items WHERE id = ? AND status = 'pending'`, inboxID).Scan(&openInbox); err != nil {
		return err
	}
	if openInbox > 0 {
		res, err := tx.ExecContext(ctx, `
			UPDATE inbox_items
			SET status = 'resolved', unread = 0, read_at = COALESCE(read_at, datetime('now')), read_generation = generation, closed_at = COALESCE(closed_at, datetime('now')), revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND status = 'pending'
		`, inboxID)
		if err != nil {
			return err
		}
		aff, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if aff != openInbox {
			return fmt.Errorf("session: inbox close update affected %d rows (expected %d)", aff, openInbox)
		}
		var stillOpen int64
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM inbox_items WHERE id = ? AND status = 'pending'`, inboxID).Scan(&stillOpen); err != nil {
			return err
		}
		if stillOpen != 0 {
			return fmt.Errorf("session: inbox item %q remained non-terminal after close update", inboxID)
		}
	}

	var sessStatus string
	if err := tx.QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sessionID).Scan(&sessStatus); err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	} else if sessStatus == "pending" {
		res, err := tx.ExecContext(ctx, `
			UPDATE sessions SET status = 'running', revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND status = 'pending'
		`, sessionID)
		if err != nil {
			return err
		}
		aff, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if aff != 1 {
			return fmt.Errorf("session: pending session %q resume update affected %d rows (expected 1)", sessionID, aff)
		}
		var afterStatus string
		if err := tx.QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sessionID).Scan(&afterStatus); err != nil {
			return err
		}
		if afterStatus != "running" {
			return fmt.Errorf("session: session %q remained %q after resume update", sessionID, afterStatus)
		}
	}
	return nil
}

// finalizeInteractionAtomic is the SINGLE shared transactional finalizer used by BOTH direct
// RespondInteraction ACK (allowPending=false, from='resolving') AND provider interaction.resolved
// notification (allowPending=true, from IN ('pending','resolving')). Every SQL statement,
// RowsAffected, postcondition, and Commit error is checked and rolls back atomically (R10-P1-04).
func (m *Manager) finalizeInteractionAtomic(
	ctx context.Context,
	sessionID string,
	interactionID string,
	targetStatus string,
	decision *string,
	resolvedBy *string,
	allowPending bool,
) (int64, error) {
	nowStr := time.Now().UTC().Format(time.RFC3339)
	inboxID := "approval:" + interactionID
	txCtx, txCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer txCancel()

	// Grok and Kimi report a "no" to a question as cancelled. When that closed the row before the reply was
	// handled, the row still has the name of the one who answered: it was the answer, not the end of a turn.
	const answered = `(status = 'resolving' OR (status = 'cancelled' AND resolved_by <> 'auto' AND decision IN ('decline', 'keep_planning')))`
	var affected int64
	err := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(txCtx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var preEligible int64
		if allowPending {
			if err := tx.QueryRowContext(txCtx, `
				SELECT COUNT(*) FROM proxy_interactions WHERE id = ? AND session_id = ? AND status IN ('pending', 'resolving')
			`, interactionID, sessionID).Scan(&preEligible); err != nil {
				_ = tx.Rollback()
				return err
			}
		} else {
			if err := tx.QueryRowContext(txCtx, `
				SELECT COUNT(*) FROM proxy_interactions WHERE id = ? AND session_id = ? AND `+answered+`
			`, interactionID, sessionID).Scan(&preEligible); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		var res sql.Result
		if allowPending {
			decVal := ""
			if decision != nil {
				decVal = *decision
			}
			rbVal := "auto"
			if resolvedBy != nil && *resolvedBy != "" {
				rbVal = *resolvedBy
			}
			// A matching resolution consumes the revision reserved before the
			// RPC, just as it would if the direct ACK arrived first.
			res, err = tx.ExecContext(txCtx, `
				UPDATE proxy_interactions
				SET status = ?, decision = COALESCE(decision, ?), resolved_by = COALESCE(resolved_by, ?),
				    resolved_at = COALESCE(resolved_at, ?),
				    revision = revision + CASE WHEN status = 'resolving' AND ? = 'resolved' THEN 0 ELSE 1 END
				WHERE id = ? AND session_id = ? AND status IN ('pending', 'resolving')
			`, targetStatus, nullStr(decVal), rbVal, nowStr, targetStatus, interactionID, sessionID)
		} else {
			res, err = tx.ExecContext(txCtx, `
				UPDATE proxy_interactions
				SET status = ?, resolved_at = COALESCE(resolved_at, ?)
				WHERE id = ? AND session_id = ? AND `+answered+`
			`, targetStatus, nowStr, interactionID, sessionID)
		}
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		affected, err = res.RowsAffected()
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if preEligible > 0 && affected != preEligible {
			_ = tx.Rollback()
			return fmt.Errorf("session: interaction %q finalize affected %d rows (expected %d)", interactionID, affected, preEligible)
		}
		if affected > 0 || !allowPending {
			if err := closeApprovalInboxAndResumeSessionTx(txCtx, tx, sessionID, inboxID); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		return tx.Commit()
	}()
	if err != nil {
		return 0, err
	}
	return affected, nil
}

func mapDecisionToActionID(decision string, category string, opts []NativeInteractionOption) string {
	if decision == "" {
		if len(opts) > 0 {
			return opts[0].OptionID
		}
		return "submit"
	}
	// Pass 1: Match strictly by compatible normalized ACP kind first (prevents bare action ID
	// allow_always or optionId="allow" with kind="allow_always" from matching allow_once, P0-01).
	for _, opt := range opts {
		if !acpPermissionKinds[effectiveOptionKind(opt)] {
			continue
		}
		if validateDecisionMatchesOption(decision, category, opt) != nil {
			continue
		}
		return opt.OptionID
	}
	// Pass 2: Match non-ACP options by option ID, still gated by validateDecisionMatchesOption!
	for _, opt := range opts {
		if acpPermissionKinds[effectiveOptionKind(opt)] {
			continue
		}
		if validateDecisionMatchesOption(decision, category, opt) != nil {
			continue
		}
		switch decision {
		case "allow_once", "accept_with_auto", "accept_with_ask":
			if opt.OptionID == decision || opt.OptionID == "allow_once" || opt.OptionID == "allow" ||
				opt.OptionID == "accept" || opt.OptionID == "grantForTurn" || opt.OptionID == "approved" || opt.OptionID == "approve" {
				return opt.OptionID
			}
		case "allow_session":
			if opt.OptionID == "allow_session" || opt.OptionID == "allow_always" ||
				opt.OptionID == "acceptForSession" || opt.OptionID == "grantForSession" {
				return opt.OptionID
			}
		case "decline", "keep_planning":
			if opt.OptionID == decision || opt.OptionID == "decline" || opt.OptionID == "deny" ||
				opt.OptionID == "rejected" || opt.OptionID == "reject" || opt.OptionID == "cancel" {
				return opt.OptionID
			}
		}
	}
	return ""
}

func (m *Manager) GetInteraction(ctx context.Context, id string) (Interaction, error) {
	row := m.db.Reader().QueryRowContext(ctx, `
		SELECT id, session_id, turn_id, turn_number, category, description, subject_json,
		       native_options_json, status, decision, answers_json, resolved_by, resolved_at, revision, created_at
		FROM proxy_interactions WHERE id = ?
	`, id)
	inter, err := scanInteraction(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Interaction{}, ErrNotFound
	}
	return inter, err
}

func (m *Manager) ListInteractions(ctx context.Context, sessionID string, pendingOnly bool) ([]Interaction, error) {
	where := []string{"1=1"}
	args := []any{}
	if sessionID != "" {
		where = append(where, "session_id = ?")
		args = append(args, sessionID)
	}
	if pendingOnly {
		where = append(where, "status IN ('pending', 'resolving')")
	}
	q := fmt.Sprintf(`
		SELECT id, session_id, turn_id, turn_number, category, description, subject_json,
		       native_options_json, status, decision, answers_json, resolved_by, resolved_at, revision, created_at
		FROM proxy_interactions
		WHERE %s
		ORDER BY created_at ASC
	`, strings.Join(where, " AND "))

	rows, err := m.db.Reader().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Interaction{}
	for rows.Next() {
		inter, err := scanInteraction(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, inter)
	}
	return out, rows.Err()
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanInteraction(r rowScanner) (Interaction, error) {
	var inter Interaction
	var turnID, subjJSON, optJSON, decision, ansJSON, resolvedBy, resolvedAt sql.NullString
	var turnNum sql.NullInt64
	if err := r.Scan(
		&inter.ID, &inter.SessionID, &turnID, &turnNum, &inter.Category, &inter.Description,
		&subjJSON, &optJSON, &inter.Status, &decision, &ansJSON, &resolvedBy, &resolvedAt,
		&inter.Revision, &inter.CreatedAt,
	); err != nil {
		return Interaction{}, err
	}
	if turnID.Valid {
		v := turnID.String
		inter.TurnID = &v
	}
	if turnNum.Valid {
		v := int(turnNum.Int64)
		inter.TurnNumber = &v
	}
	if subjJSON.Valid {
		_ = json.Unmarshal([]byte(subjJSON.String), &inter.Subject)
	}
	if optJSON.Valid {
		_ = json.Unmarshal([]byte(optJSON.String), &inter.NativeOptions)
	}
	if decision.Valid {
		v := decision.String
		inter.Decision = &v
	}
	if ansJSON.Valid {
		_ = json.Unmarshal([]byte(ansJSON.String), &inter.Answers)
	}
	if resolvedBy.Valid {
		v := resolvedBy.String
		inter.ResolvedBy = &v
	}
	if resolvedAt.Valid {
		v := resolvedAt.String
		inter.ResolvedAt = &v
	}
	return inter, nil
}

// ---- Strict Ownership-Verified Proxy Notification Handling (P0-03, P0-04, P0-06) ----

func (m *Manager) handleProxyNotification(n *proxy.Notification) {
	ctx := m.bgCtx
	if n == nil {
		return
	}

	if n.FrameType == proxy.FrameCatalogChanged {
		payload := map[string]any{"type": "catalog:changed", "data": n.Data}
		if n.Client != nil {
			m.liveMu.RLock()
			meta, ok := m.clientMeta[n.Client]
			m.liveMu.RUnlock()
			if ok {
				if meta.executor != "" {
					payload["executor"] = meta.executor
				}
				if meta.agentID != "" {
					payload["agentId"] = meta.agentID
				}
			}
		}
		m.emit("catalog:changed", "", payload)
		return
	}
	if n.FrameType == proxy.FrameProcessRuntimeError {
		// P1-13: Redact all secret env vars, tokens, and structured JSON credentials before WS broadcast!
		var safeErr any
		if rd, ok := n.Data.(proxy.RuntimeErrorData); ok {
			safeErr = map[string]any{
				"domainCode": string(rd.DomainCode),
				"message":    proxy.RedactDiagnosticText(rd.Message),
				"retryable":  rd.Retryable,
				"details":    proxy.RedactDiagnosticValue(rd.Details),
			}
		} else {
			safeErr = proxy.RedactDiagnosticValue(n.Data)
		}
		m.emit("runner:updated", "", map[string]any{"type": "runner:updated", "error": safeErr})
		return
	}

	sessID := n.SessionID
	if sessID == "" {
		return
	}

	// P0-03: Enforce originating client + exact stream generation + active turn ownership!
	m.liveMu.RLock()
	ls := m.live[sessID]
	var validOwnership bool
	var activeTurnID string
	var activeTurnStarted int64
	var workspacePath string
	var usageSourceKey string
	var kindReg *InteractionKindRegistry
	if ls != nil {
		clientMatches := n.Client == nil || ls.client == n.Client
		streamMatches := n.StreamID == "" || ls.streamID == n.StreamID
		turnMatches := n.Scope != proxy.ScopeTurn || (n.TurnID != "" && ls.activeTurnID == n.TurnID)
		validOwnership = ls.streamFaultDone == nil && clientMatches && streamMatches && turnMatches
		activeTurnID = ls.activeTurnID
		activeTurnStarted = ls.activeTurnStarted
		workspacePath = ls.workspacePath
		usageSourceKey = ls.usageSourceKey
		kindReg = ls.kindReg
	}
	m.liveMu.RUnlock()

	if !validOwnership {
		// Drop spoofed, stale-stream, or cross-session notifications completely!
		return
	}

	// P1-15: Check if this notification targets an active live SideChat stream first!
	if sc, scErr := m.getSidechatInternal(ctx, sessID); scErr == nil {
		if usage, ok := n.Data.(proxy.UsageUpdatedData); ok && usage.Conversation != nil {
			// A sidechat inherits the agent, not the parent's cumulative cursor.
			if parent, err := m.GetSession(ctx, sc.ParentSessionID); err == nil {
				source := m.resolveUsageSourceKey(ctx, parent, proxy.CanonicalProviderID(parent.Executor), "sidechat:"+sc.ID)
				m.recordProxyUsage(ctx, parent, n, usage, source, activeTurnStarted)
			}
		}
		m.handleSidechatNotification(ctx, sc, ls, n)
		return
	}

	sess, err := m.GetSession(ctx, sessID)
	if err != nil {
		return
	}

	switch d := n.Data.(type) {
	case proxy.SessionUpdatedData:
		nativeChanged := false
		if ref := d.NativeSession; ref != nil && strings.TrimSpace(ref.ID) != "" {
			nativeChanged = m.persistNativeSession(ctx, &sess, ls, ref.ID)
		}
		// P1-11: Honor explicit empty replacement slice `[]` (clearing stale options!) as well as non-empty slices.
		// Update live turnConfigOptions/turnConfigRevision before emitSessionUpdated so listeners see the new snapshot.
		turnCfgChanged := false
		if d.TurnConfigOptions != nil || d.TurnConfigRevision != "" {
			m.liveMu.Lock()
			if cur := m.live[sessID]; cur == ls {
				if d.TurnConfigOptions != nil {
					if !(len(ls.turnConfigOptions) == 0 && len(d.TurnConfigOptions) == 0) &&
						!reflect.DeepEqual(ls.turnConfigOptions, d.TurnConfigOptions) {
						turnCfgChanged = true
					}
					ls.turnConfigOptions = append([]proxy.ConfigOption(nil), d.TurnConfigOptions...)
				}
				if d.TurnConfigRevision != "" && ls.turnConfigRevision != d.TurnConfigRevision {
					ls.turnConfigRevision = d.TurnConfigRevision
					turnCfgChanged = true
				}
			}
			m.liveMu.Unlock()
		}
		emitted := false
		if d.State != "" {
			if updated, changed, err := m.updateSessionFlagChanged(ctx, sessID, SessionPatch{Status: &d.State}); err == nil {
				sess = updated
				emitted = changed
			}
		}
		if (nativeChanged || turnCfgChanged) && !emitted {
			m.emitSessionUpdated(ctx, sess)
		}
		return

	case proxy.HistoryChangedData:
		if isCompactionHistoryReason(d.Reason) {
			m.recordCompactionSignal(ctx, sessID, activeTurnID)
		}
		m.emit("session:history-rebuilt", sessID, map[string]any{
			"type":       "session:history-rebuilt",
			"session_id": sessID,
		})
		return

	case proxy.InteractionRequestedData:
		inserted, err := m.handleInteractionRequested(ctx, sess, n, d, kindReg)
		if err != nil {
			slog.Error("session: approval creation failed", "session_id", sessID, "interaction_id", d.InteractionID, "error", err)
			return
		}
		if !inserted {
			return // duplicate/replayed interaction
		}

	case proxy.UsageUpdatedData:
		m.recordProxyUsage(ctx, sess, n, d, usageSourceKey, activeTurnStarted)
		m.recordTurnUsageTelemetry(ctx, sessID, activeTurnID, n.TurnID, d)
	}

	// P1-14 + P1-20: Project with workspace CWD BEFORE handleInteractionResolved deletes kindReg metadata!
	evType, callID, payload, traceOnly := ProjectProxyNotificationWithContext(n, kindReg, workspacePath)

	if d, isResolved := n.Data.(proxy.InteractionResolvedData); isResolved {
		// P1-03 (Round 7): ONLY persist/publish interaction.resolved transcript event after the
		// shared SQLite finalizer commits cleanly; if SQL rolled back, abort ingestion immediately!
		if err := m.handleInteractionResolved(ctx, sess, n, d, kindReg); err != nil {
			return
		}
	}

	if traceOnly {
		_, _ = m.events.AppendTraceEvent(ctx, sessID, n.TurnID, n.Method, n.Sequence, n.RawData)
		return
	}
	if evType == "" {
		return
	}
	if n.TurnID != "" {
		rec, err := m.events.AppendEvent(ctx, sessID, n.TurnID, callID, evType, payload)
		if err == nil {
			m.emitEventRecord(rec, sess.Executor)
		}
	} else if n.FrameType == proxy.FrameSessionRuntimeError {
		// P1-16: Session-scoped runtime.error without an active turn MUST NOT be dropped!
		turnID := "runtime-err-" + n.EventID
		_, _ = writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
			INSERT OR IGNORE INTO turns (id, session_id, turn_number, source_turn_id, status, input_json, config_json)
			VALUES (?, ?, (SELECT COALESCE(MAX(turn_number), 0) + 1 FROM turns WHERE session_id = ?), ?, 'failed', '{}', '{}')
		`, turnID, sessID, sessID, turnID)
		// The unread transition needs the incoming event's persistent ID.
		rec, err := m.events.AppendEvent(ctx, sessID, turnID, callID, evType, payload)
		_, _ = writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
			UPDATE sessions SET status = 'error', unread = CASE WHEN quiet_for_owner != 0 OR archived != 0 THEN 0
				WHEN (SELECT `+quietCompletionSQL+` FROM turns WHERE id = ? AND session_id = sessions.id) THEN unread ELSE 1 END,
				revision = revision + 1, updated_at = datetime('now')
			WHERE id = ?
		`, activeTurnID, sessID)
		if err == nil {
			m.emitEventRecord(rec, sess.Executor)
		}
		if updated, err := m.GetSession(ctx, sessID); err == nil {
			m.emitSessionUpdated(ctx, updated)
		}
	}

	switch d := n.Data.(type) {
	case proxy.TurnCompletedData:
		status := "completed"
		if d.StopReason == "interrupted" || d.StopReason == "cancelled" {
			status = "stopped"
		}
		finishErr := m.finishTurnTransactionInternal(ctx, sessID, n.TurnID, status, d.StopReason, "", strings.TrimSpace(n.SourceTurnID), true)
		m.notifyStopWaiter(sessID, n.TurnID, finishErr)

	case proxy.TurnFailedData:
		finishErr := m.finishTurnTransaction(ctx, sessID, n.TurnID, "failed", "other", proxy.RedactDiagnosticText(d.Error.Message))
		m.notifyStopWaiter(sessID, n.TurnID, finishErr)
	}
}

func (m *Manager) notifyStopWaiter(sessionID, turnID string, err error) {
	m.liveMu.Lock()
	var ch chan error
	if ls := m.live[sessionID]; ls != nil && ls.stopWaitCh != nil && (turnID == "" || ls.stopWaitTurnID == turnID) {
		ch = ls.stopWaitCh
		ls.stopWaitTurnID = ""
		ls.stopWaitCh = nil
	}
	m.liveMu.Unlock()
	if ch != nil {
		select {
		case ch <- err:
		default:
		}
	}
}

// Pi can assign its native ID only after the first prompt. Fence the write
// against stream replacement and switch usage accounting to the same ID.
func (m *Manager) persistNativeSession(ctx context.Context, sess *storage.Session, ls *liveSession, id string) bool {
	pluginID := proxy.CanonicalProviderID(sess.Executor)
	if ls.client != nil {
		if info, ok := ls.client.ServerInfo(); ok && info.Plugin.ID != "" {
			pluginID = info.Plugin.ID
		}
	}
	key := m.resolveUsageSourceKey(ctx, *sess, pluginID, id)
	m.writeMu.Lock()
	m.liveMu.Lock()
	if m.live[sess.ID] != ls || ls.streamFaultDone != nil || ls.nativeSessionID == id {
		m.liveMu.Unlock()
		m.writeMu.Unlock()
		return false
	}
	result, err := m.db.Writer().ExecContext(ctx, `UPDATE sessions SET native_session_id = ?, updated_at = datetime('now') WHERE id = ?`, id, sess.ID)
	var rows int64
	if err == nil {
		rows, err = result.RowsAffected()
	}
	if err == nil && rows == 1 {
		ls.nativeSessionID, ls.usageSourceKey = id, key
		sess.NativeSessionID = &id
	}
	m.liveMu.Unlock()
	m.writeMu.Unlock()
	if err != nil || rows != 1 {
		slog.Warn("session: could not persist native session", "session_id", sess.ID, "error", err)
		return false
	}
	_ = m.usage.BindSource(ctx, key, true)
	return true
}

func (m *Manager) recordProxyUsage(ctx context.Context, sess storage.Session, n *proxy.Notification, d proxy.UsageUpdatedData, sourceKey string, turnStartedMs int64) {
	if d.Conversation == nil {
		return
	}
	nowMs := time.Now().UnixMilli()
	occMs := parseSQLiteTimestampMs(n.EmittedAt)
	if occMs > nowMs {
		occMs = nowMs
	}
	if turnStartedMs <= 0 {
		turnStartedMs = occMs
	}
	mode := d.Conversation.Mode
	if mode == "absolute" {
		mode = "cumulative"
	}
	var total int64
	if d.Conversation.TotalTokens != nil {
		total = *d.Conversation.TotalTokens
	} else {
		if d.Conversation.InputTokens != nil {
			total += *d.Conversation.InputTokens
		}
		if d.Conversation.OutputTokens != nil {
			total += *d.Conversation.OutputTokens
		}
	}
	pluginID := proxy.CanonicalProviderID(sess.Executor)
	agLabel := pluginID
	if sess.AgentID != nil && *sess.AgentID != "" {
		if ag, err := m.db.Agents().Get(ctx, *sess.AgentID); err == nil {
			agLabel = ag.Name
			pluginID = ag.PluginID
		}
	}
	if sourceKey == "" {
		nativeID := sess.ID
		if sess.NativeSessionID != nil && *sess.NativeSessionID != "" {
			nativeID = *sess.NativeSessionID
		}
		// P2-02: Always resolve HOME consistently on fallback path!
		sourceKey = m.resolveUsageSourceKey(ctx, sess, pluginID, nativeID)
	}
	err := m.usage.RecordSample(ctx, UsageSample{
		SourceKey:     sourceKey,
		SampleKey:     n.EventID,
		AgentID:       sess.AgentID,
		AgentLabel:    agLabel,
		PluginID:      &pluginID,
		ModelID:       sess.Model,
		Mode:          mode,
		HostTurn:      n.TurnID,
		TurnStartedAt: turnStartedMs,
		OccurredAt:    occMs,
		ObservedAt:    nowMs,
		TimeBasis:     "provider",
		Totals: UsageTotals{
			TotalTokens:      total,
			InputTokens:      d.Conversation.InputTokens,
			OutputTokens:     d.Conversation.OutputTokens,
			CacheReadTokens:  d.Conversation.CachedInputTokens,
			CacheWriteTokens: d.Conversation.CacheWriteTokens,
			ReasoningTokens:  d.Conversation.ReasoningTokens,
		},
	})
	if err != nil {
		slog.Warn("session: usage sample not recorded", "plugin", pluginID, "error", err)
	}
}

func approvalWrite(result sql.Result, err error) error {
	if err != nil {
		return err
	}
	rows, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if rows != 1 {
		return fmt.Errorf("approval write affected %d rows, want 1", rows)
	}
	return nil
}

// handleInteractionRequested returns false, nil only for an existing interaction.
func interactionOptions(d proxy.InteractionRequestedData) ([]NativeInteractionOption, map[string]string) {
	optKinds := map[string]string{}
	if d.Context != nil {
		if rawMap, ok := d.Context["permissionOptionKinds"].(map[string]any); ok {
			for k, v := range rawMap {
				if s, ok := v.(string); ok && acpPermissionKinds[s] {
					optKinds[k] = s
				}
			}
		}
	}
	nativeOpts := make([]NativeInteractionOption, 0, len(d.Actions))
	for _, a := range d.Actions {
		// P0-01 (Round 6): Match packages/host/src/event/project-protocol-v2.ts:327 — prefer explicit
		// permissionOptionKinds[a.ID], else normalize recognized bare ACP action IDs (e.g. allow_always,
		// allow_once, reject_once, reject_always) BEFORE persisting & validating!
		k := optKinds[a.ID]
		if k == "" {
			k = effectiveOptionKind(NativeInteractionOption{OptionID: a.ID, Kind: ""})
		}
		if acpPermissionKinds[k] {
			optKinds[a.ID] = k
		}
		nativeOpts = append(nativeOpts, NativeInteractionOption{
			OptionID: a.ID,
			Label:    a.Label,
			Style:    a.Style,
			Kind:     k,
		})
	}
	return nativeOpts, optKinds
}

func (m *Manager) handleInteractionRequested(ctx context.Context, sess storage.Session, n *proxy.Notification, d proxy.InteractionRequestedData, kindReg *InteractionKindRegistry) (bool, error) {
	category, preview, _ := approvalPreview(d)
	d.Title = proxy.RedactApprovalText(d.Title)
	d.Description = proxy.RedactApprovalText(d.Description)
	nativeOpts, optKinds := interactionOptions(d)
	var turnNum int
	m.liveMu.RLock()
	if ls := m.live[sess.ID]; ls != nil {
		turnNum = ls.activeTurnNumber
	}
	m.liveMu.RUnlock()
	if turnNum < 1 {
		turnNum = 1
	}

	desc := d.Description
	if desc == "" {
		desc = d.Title
	}
	d.Context = approvalContext(d, preview)
	subj := map[string]any{"title": d.Title, "command": desc}
	for k, v := range d.Context {
		subj[k] = v
	}
	if len(d.Inputs) != 0 {
		subj["inputs"] = d.Inputs
	}
	optsBytes, _ := json.Marshal(nativeOpts)
	subjBytes, _ := json.Marshal(subj)

	inboxID := "approval:" + d.InteractionID
	targetJSON, _ := json.Marshal(map[string]any{
		"type":           "session",
		"session_id":     sess.ID,
		"turn":           turnNum,
		"interaction_id": d.InteractionID,
	})
	inboxSourceKind := "session.approval"
	inboxActions := `["approve","reject"]`
	inboxDisplayMap := map[string]any{
		"kind":           "session.approval",
		"interaction_id": d.InteractionID,
		"category":       category,
	}
	if category == "question" {
		inboxSourceKind = "session.question"
		inboxActions = `["answer","cancel"]`
		inboxDisplayMap = map[string]any{
			"kind":           "session.question",
			"interaction_id": d.InteractionID,
		}
	} else {
		switch category {
		case "command", "permission", "browser", "plan", "schedule":
		default:
			inboxDisplayMap["category"] = "permission"
		}
	}
	displayJSON, _ := json.Marshal(inboxDisplayMap)

	router := m.getInteractionRouter()
	routeToSupervisor := router != nil && router.ShouldRouteWorkerInteraction(ctx, sess.ID)
	// A Worker is quiet for the owner because its assistant looks after it, and a session-spawned
	// child session is quiet on completion because it is hidden from the owner's session list.
	// When no assistant handles a pending request, the owner is the only one left who can.
	ownerCanSee := !sess.QuietForOwner || m.isAssistantWorker(ctx, sess.ID) || isSessionSpawnedChild(sess)
	notifyOwner := ownerCanSee && !routeToSupervisor
	showToOwner := func(ctx context.Context, tx *sql.Tx) error {
		if err := approvalWrite(tx.ExecContext(ctx, `
			INSERT INTO inbox_items (
				id, source_kind, status, generation, revision, unread,
				title, summary, target_json, display_json, actions_json
			) VALUES (?, ?, 'pending', 1, 1, 1, ?, ?, ?, ?, ?)
		`, inboxID, inboxSourceKind, d.Title, desc, string(targetJSON), string(displayJSON), inboxActions)); err != nil {
			return fmt.Errorf("insert approval inbox item: %w", err)
		}
		if err := approvalWrite(tx.ExecContext(ctx, `
			INSERT INTO inbox_meta (singleton, revision) VALUES (1, 1)
			ON CONFLICT(singleton) DO UPDATE SET revision = revision + 1
		`)); err != nil {
			return fmt.Errorf("update approval inbox revision: %w", err)
		}
		return nil
	}

	persist := func() (bool, error) {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return false, err
		}
		defer tx.Rollback()

		// Only an existing ID is a replay. Never replace a resolved approval.
		var exists bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM proxy_interactions WHERE id = ?)`, d.InteractionID).Scan(&exists); err != nil || exists {
			return false, err
		}
		// Keep milliseconds so an approval cannot predate an earlier PA ask
		// by being rounded down to the start of the same second.
		if err := approvalWrite(tx.ExecContext(ctx, `
			INSERT INTO proxy_interactions
				(id, session_id, turn_id, turn_number, category, description, subject_json, native_options_json, status, revision, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, strftime('%Y-%m-%d %H:%M:%f', 'now'))
		`, d.InteractionID, sess.ID, nullStr(n.TurnID), turnNum, category, desc, string(subjBytes), string(optsBytes))); err != nil {
			return false, fmt.Errorf("insert approval: %w", err)
		}
		if notifyOwner {
			if err := showToOwner(ctx, tx); err != nil {
				return false, err
			}
		}
		if err := approvalWrite(tx.ExecContext(ctx, `
			UPDATE sessions SET status = 'pending', revision = revision + 1, updated_at = datetime('now') WHERE id = ?
		`, sess.ID)); err != nil {
			return false, fmt.Errorf("update approval session: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return false, fmt.Errorf("commit approval: %w", err)
		}
		return true, nil
	}
	if inserted, err := persist(); err != nil || !inserted {
		return false, err
	}
	if kindReg != nil {
		kindReg.Register(d.InteractionID, InteractionKindMeta{
			Category:              category,
			PermissionOptionKinds: optKinds,
		})
	}

	if inter, err := m.GetInteraction(ctx, d.InteractionID); err == nil {
		m.emit("approval:created", sess.ID, map[string]any{
			"type":     "approval:created",
			"approval": inter.ToApprovalWire(),
		})
	}
	if updated, err := m.GetSession(ctx, sess.ID); err == nil {
		m.emitSessionUpdated(ctx, updated)
	}

	emitOwnerAttention := func(attCtx context.Context) {
		// M1 Rebase Item 3: Strictly valid ws.SessionAttentionMessage passing @gian/shared isAttentionMessage!
		sessName := ""
		if sess.Name != nil {
			sessName = ws.AttentionSessionName(*sess.Name)
		}
		attKind := "approval"
		attEvent := "approval_needed"
		attBody := "Approval needed"
		if category == "question" {
			attKind = "question"
			attEvent = "answer_needed"
			attBody = "Answer needed"
		} else if category == "exit_plan_mode" {
			attEvent = "plan_review_needed"
			attBody = "Plan review needed"
		}
		interIDCopy := d.InteractionID
		turnCopy := turnNum
		_ = m.emitSessionAttention(attCtx, ws.SessionAttentionMessage{
			Type:        "attention",
			ID:          d.InteractionID,
			SessionID:   sess.ID,
			Turn:        turnNum,
			Kind:        attKind,
			Timestamp:   time.Now().UnixMilli(),
			Title:       sessName,
			Body:        attBody,
			Provider:    sess.Executor,
			Event:       attEvent,
			SessionName: &sessName,
			Target: ws.SessionAttentionTarget{
				Type:          "session",
				SessionID:     sess.ID,
				Turn:          &turnCopy,
				InteractionID: &interIDCopy,
			},
			InboxRef: &ws.AttentionInboxRef{
				ID:         inboxID,
				Generation: 1,
			},
		})
	}

	if routeToSupervisor {
		evKind := "approval"
		if category == "question" {
			evKind = "question"
		}
		workerEv := WorkerInteractionEvent{
			InteractionID: d.InteractionID,
			SessionID:     sess.ID,
			TurnID:        n.TurnID,
			TurnNumber:    turnNum,
			Kind:          evKind,
			Category:      category,
			Title:         d.Title,
			Description:   desc,
			Subject:       subj,
			NativeOptions: nativeOpts,
		}
		// Dispatch off the proxy readLoop goroutine so waking a supervising bot on
		// the same shared proxy client never deadlocks waiting for RPC responses.
		m.inBackground(func() {
			// The request lives through the owner fallback, not the entire session.
			routeCtx, cancel := context.WithCancel(m.bgCtx)
			defer cancel()
			routed, rErr := router.RouteWorkerInteraction(routeCtx, workerEv)
			if rErr == nil && routed {
				return
			}
			if ownerCanSee && m.addWhilePending(routeCtx, d.InteractionID, showToOwner) {
				if m.bus != nil {
					m.bus.Publish(bus.Event{Topic: "approval:handoff", SessionID: sess.ID, Payload: d.InteractionID})
				}
				emitOwnerAttention(routeCtx)
				if updated, err := m.GetSession(routeCtx, sess.ID); err == nil {
					m.emitSessionUpdated(routeCtx, updated)
				}
			}
		})
	} else if notifyOwner {
		emitOwnerAttention(ctx)
	}

	if m.interactionTimeout > 0 {
		interID := d.InteractionID
		m.liveMu.Lock()
		if !m.closed {
			m.timers[interID] = time.AfterFunc(m.interactionTimeout, func() {
				m.expireInteraction(m.bgCtx, sess.ID, interID)
			})
		}
		m.liveMu.Unlock()
	}
	return true, nil
}

// isAssistantWorker reports whether an assistant put this session to work.
func (m *Manager) isAssistantWorker(ctx context.Context, sessionID string) bool {
	var worker bool
	_ = m.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_assignments WHERE session_id = ?)`, sessionID).Scan(&worker)
	return worker
}

// isSessionSpawnedChild reports whether this session was created by another internal session.
func isSessionSpawnedChild(sess storage.Session) bool {
	return sess.CreatedByActorKind != nil && *sess.CreatedByActorKind == "internal_session"
}

// addWhilePending runs add in one transaction with a check that nobody has answered the
// request yet, so an answered request never shows up as open. It reports whether add took
// effect.
func (m *Manager) addWhilePending(ctx context.Context, interactionID string, add func(context.Context, *sql.Tx) error) bool {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	tx, err := m.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return false
	}
	defer func() { _ = tx.Rollback() }()
	var pending bool
	if err := tx.QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM proxy_interactions WHERE id = ? AND status IN ('pending', 'resolving'))
	`, interactionID).Scan(&pending); err != nil || !pending {
		return false
	}
	return add(ctx, tx) == nil && tx.Commit() == nil
}

// CloseSettledRequests closes the owner's copy of every request that is not open any more. The
// turn and the owner's own answer close it themselves; this covers an assistant's answer, which
// the tool server records.
func (m *Manager) CloseSettledRequests(ctx context.Context) {
	rows, err := m.db.Reader().QueryContext(ctx, `
		SELECT i.id, i.session_id FROM inbox_items item JOIN proxy_interactions i ON item.id = 'approval:' || i.id
		WHERE item.status = 'pending' AND i.status NOT IN ('pending', 'resolving')
	`)
	if err != nil {
		return
	}
	var settled [][2]string
	for rows.Next() {
		var row [2]string
		if rows.Scan(&row[0], &row[1]) == nil {
			settled = append(settled, row)
		}
	}
	_ = rows.Close()
	for _, row := range settled {
		inboxID := "approval:" + row[0]
		res, err := writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
			UPDATE inbox_items
			SET status = 'resolved', unread = 0, read_at = COALESCE(read_at, datetime('now')), read_generation = generation, closed_at = COALESCE(closed_at, datetime('now')), revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND status = 'pending'
		`, inboxID)
		if err != nil {
			continue
		}
		if n, _ := res.RowsAffected(); n != 1 {
			continue
		}
		if inter, err := m.GetInteraction(ctx, row[0]); err == nil {
			m.emit("approval:updated", row[1], map[string]any{"type": "approval:updated", "approval": inter.ToApprovalWire()})
			m.emitAttentionControl([]ws.AttentionControlItem{{ID: inboxID, Generation: 1, Revision: inter.Revision, Read: true, Terminal: true}})
		}
		m.emitAttentionBadge(ctx)
	}
}

func (m *Manager) emitCancelledApprovals(ctx context.Context, sessionID string, ids []string) {
	for _, id := range ids {
		if item, err := m.GetInteraction(ctx, id); err == nil {
			m.emit("approval:updated", sessionID, map[string]any{"type": "approval:updated", "approval": item.ToApprovalWire()})
		}
	}
}

func (m *Manager) expireInteraction(ctx context.Context, sessionID, interactionID string) {
	m.expireInteractionAttempt(ctx, sessionID, interactionID, 0)
}

// expireInteractionAttempt executes interaction expiry inside ONE checked atomic SQLite transaction
// (checking every SQL error, RowsAffected, and tx.Commit), suppresses ALL broadcasts on failure,
// and cleanly reschedules bounded retry until the transient fault clears (P1-06 Round 9).
func (m *Manager) expireInteractionAttempt(ctx context.Context, sessionID, interactionID string, attempt int) {
	m.liveMu.Lock()
	delete(m.timers, interactionID)
	m.liveMu.Unlock()

	inboxID := "approval:" + interactionID
	nowStr := time.Now().UTC().Format(time.RFC3339)
	txCtx, txCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer txCancel()

	var affected int64
	txErr := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(txCtx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var prePending int64
		if err := tx.QueryRowContext(txCtx, `
			SELECT COUNT(*) FROM proxy_interactions WHERE id = ? AND session_id = ? AND status = 'pending'
		`, interactionID, sessionID).Scan(&prePending); err != nil {
			_ = tx.Rollback()
			return err
		}
		res, err := tx.ExecContext(txCtx, `
			UPDATE proxy_interactions
			SET status = 'expired', resolved_by = 'auto', resolved_at = ?, revision = revision + 1
			WHERE id = ? AND session_id = ? AND status = 'pending'
		`, nowStr, interactionID, sessionID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		affected, err = res.RowsAffected()
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if prePending > 0 && affected != prePending {
			_ = tx.Rollback()
			return fmt.Errorf("session: expiry update on %q affected %d rows (expected %d)", interactionID, affected, prePending)
		}
		if affected > 0 {
			// R10-P1-04: Verify RowsAffected & postconditions on inbox_items and sessions so RAISE(IGNORE)
			// rolls back instead of committing split state or broadcasting bogus success!
			if err := closeApprovalInboxAndResumeSessionTx(txCtx, tx, sessionID, inboxID); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		return tx.Commit()
	}()

	if txErr != nil {
		// Suppress ALL broadcasts on failure and reschedule bounded retry so expiry completes once fault clears.
		if attempt < 40 && ctx.Err() == nil {
			retryDelay := time.Duration(min(50*(attempt+1), 500)) * time.Millisecond
			m.liveMu.Lock()
			if !m.closed {
				if _, exists := m.timers[interactionID]; !exists {
					m.timers[interactionID] = time.AfterFunc(retryDelay, func() {
						m.expireInteractionAttempt(m.bgCtx, sessionID, interactionID, attempt+1)
					})
				}
			}
			m.liveMu.Unlock()
		}
		return
	}

	if affected > 0 {
		if updated, err := m.GetInteraction(ctx, interactionID); err == nil {
			m.emit("approval:updated", sessionID, map[string]any{
				"type":     "approval:updated",
				"approval": updated.ToApprovalWire(),
			})
			m.emitAttentionControl([]ws.AttentionControlItem{{
				ID: inboxID, Generation: 1, Revision: updated.Revision, Read: true, Terminal: true,
			}})
		}
		if s, err := m.GetSession(ctx, sessionID); err == nil {
			m.emitSessionUpdated(ctx, s)
		}
		m.emitAttentionBadge(ctx)
	}
}

func (m *Manager) handleInteractionResolved(ctx context.Context, sess storage.Session, _ *proxy.Notification, d proxy.InteractionResolvedData, kindReg *InteractionKindRegistry) error {
	status := "resolved"
	if d.Outcome == "cancelled" || d.Outcome == "turn_ended" || d.Outcome == "runtime_ended" {
		status = "cancelled"
	} else if d.Outcome == "expired" {
		status = "expired"
	}
	decision := d.ActionID
	if kindReg != nil {
		decision = kindReg.MapResolvedDecision(d.InteractionID, d.ActionID)
	}

	inboxID := "approval:" + d.InteractionID
	// P1-03 (Round 6 & Round 7): Route provider interaction.resolved through the SINGLE shared atomic
	// finalizer and propagate any SQL/commit error so caller NEVER persists a transcript event on rollback!
	resolvedBy := "auto"
	affected, err := m.finalizeInteractionAtomic(ctx, sess.ID, d.InteractionID, status, &decision, &resolvedBy, true)
	if err != nil {
		return err
	}
	// P2-01 (Round 8): Stop and remove the pending expiry timer ONLY AFTER finalization commits!
	// If finalizeInteractionAtomic rolled back, the existing expiry timer stays active and expires on schedule.
	m.liveMu.Lock()
	if t, ok := m.timers[d.InteractionID]; ok {
		t.Stop()
		delete(m.timers, d.InteractionID)
	}
	m.liveMu.Unlock()
	if kindReg != nil {
		kindReg.Delete(d.InteractionID)
	}

	if affected > 0 {
		if updated, err := m.GetInteraction(ctx, d.InteractionID); err == nil {
			m.emit("approval:updated", sess.ID, map[string]any{
				"type":     "approval:updated",
				"approval": updated.ToApprovalWire(),
			})
			m.emitAttentionControl([]ws.AttentionControlItem{{
				ID: inboxID, Generation: 1, Revision: updated.Revision, Read: true, Terminal: true,
			}})
		}
		if s, err := m.GetSession(ctx, sess.ID); err == nil {
			m.emitSessionUpdated(ctx, s)
		}
		m.emitAttentionBadge(ctx)
	}
	return nil
}

// resolveUsageSourceKey consistently resolves HOME across normal attach, fork, and fallback paths (P2-02).
func (m *Manager) resolveUsageSourceKey(ctx context.Context, sess storage.Session, pluginID, nativeID string) string {
	var configHome *string
	if sess.AgentID != nil && *sess.AgentID != "" {
		if ag, err := m.db.Agents().Get(ctx, *sess.AgentID); err == nil && ag.HomePath != "" {
			hp := ag.HomePath
			configHome = &hp
		}
	}
	if configHome == nil {
		if h, err := os.UserHomeDir(); err == nil && h != "" {
			configHome = &h
		}
	}
	return UsageSourceKey(pluginID, configHome, nativeID)
}

const quietCompletionSQL = `CASE WHEN json_valid(config_json) THEN json_type(config_json, '$.quiet_completion') IS 'true' ELSE 0 END`

// finishTurnTransaction atomically completes a non-terminal turn under an independent bounded
// context (context.WithoutCancel + 10s), enforces non-terminal CAS on turns & sessions, checks
// every SQL/Commit error, returns errors to callers (and schedules full reconciliation on failure),
// and clears live activeTurnID ONLY after commit succeeds (P0-03, P1-04, P1-05).
func (m *Manager) finishTurnTransaction(ctx context.Context, sessionID, turnID, turnStatus, stopReason, errMsg string) error {
	return m.finishTurnTransactionInternal(ctx, sessionID, turnID, turnStatus, stopReason, errMsg, "", true)
}

func (m *Manager) finishTurnTransactionInternal(ctx context.Context, sessionID, turnID, turnStatus, stopReason, errMsg, sourceTurnID string, scheduleOnFail bool) error {
	if ctx == nil {
		ctx = context.Background()
	}
	txCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()

	sessStatus := "done"
	if turnStatus == "failed" {
		sessStatus = "error"
	}
	var errJSON string
	if errMsg != "" {
		b, _ := json.Marshal(map[string]any{"message": errMsg})
		errJSON = string(b)
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)

	var cancelledIDs []string
	var committed bool
	var transitioned bool
	var quietCompletion, sessionUpdated bool
	var turnNumber int

	// Mark the turn as finishing before committing so concurrent busy=steer sends
	// immediately queue as the next turn instead of steering a dying turn.
	var markedFinishing bool
	m.liveMu.Lock()
	if ls := m.live[sessionID]; ls != nil && ls.activeTurnID == turnID && ls.finishingTurnID == "" {
		ls.finishingTurnID = turnID
		markedFinishing = true
	}
	m.liveMu.Unlock()

	txErr := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(txCtx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		// P0-03: Non-terminal turn CAS prevents repeated terminal transitions from flipping error -> done!
		res, err := tx.ExecContext(txCtx, `
			UPDATE turns SET status = ?, stop_reason = ?, error_json = ?, completed_at = ?,
				source_turn_id = CASE WHEN source_turn_id IS NULL OR source_turn_id = '' OR source_turn_id = id
					THEN COALESCE(NULLIF(?, ''), source_turn_id) ELSE source_turn_id END
			WHERE id = ? AND session_id = ? AND status IN ('running', 'waiting_interaction')
		`, turnStatus, nullStr(stopReason), nullStr(errJSON), nowStr, sourceTurnID, turnID, sessionID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if n == 0 {
			// P1-08 (Round 5): Turn was already terminal (or does not belong to sessionID).
			// Commit idempotently and mark committed=true so we return nil with zero duplicate broadcasts!
			if err := tx.Commit(); err != nil {
				return err
			}
			committed = true
			return nil
		}
		transitioned = true
		if err := tx.QueryRowContext(txCtx, `
			SELECT turn_number, `+quietCompletionSQL+` FROM turns WHERE id = ? AND session_id = ?
		`, turnID, sessionID).Scan(&turnNumber, &quietCompletion); err != nil {
			_ = tx.Rollback()
			return err
		}

		rows, err := tx.QueryContext(txCtx, `
			SELECT id FROM proxy_interactions WHERE session_id = ? AND turn_id = ? AND status IN ('pending', 'resolving')
		`, sessionID, turnID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				_ = rows.Close()
				_ = tx.Rollback()
				return err
			}
			cancelledIDs = append(cancelledIDs, id)
		}
		if err := rows.Close(); err != nil {
			_ = tx.Rollback()
			return err
		}

		if len(cancelledIDs) > 0 {
			if _, err := tx.ExecContext(txCtx, `
				UPDATE proxy_interactions
				SET status = 'cancelled', resolved_by = 'auto', resolved_at = ?, revision = revision + 1
				WHERE session_id = ? AND turn_id = ? AND status IN ('pending', 'resolving')
			`, nowStr, sessionID, turnID); err != nil {
				_ = tx.Rollback()
				return err
			}
			for _, cid := range cancelledIDs {
				if _, err := tx.ExecContext(txCtx, `
					UPDATE inbox_items
					SET status = 'cancelled', unread = 0, read_at = COALESCE(read_at, datetime('now')), read_generation = generation, closed_at = COALESCE(closed_at, datetime('now')), revision = revision + 1, updated_at = datetime('now')
					WHERE id = ? AND status = 'pending'
				`, "approval:"+cid); err != nil {
					_ = tx.Rollback()
					return err
				}
			}
		}

		// Non-terminal session CAS ensures an already-errored session cannot be flipped to done.
		// Finishing a turn transitions status to "done" (idle/ready for next turn) without locking
		// completed_at (which is reserved strictly for explicit session/subtask completion).
		// A quiet completion neither creates nor clears an older owner unread.
		res, err = tx.ExecContext(txCtx, `
			UPDATE sessions SET status = ?, unread = CASE WHEN quiet_for_owner != 0 OR archived != 0 THEN 0 WHEN ? THEN unread ELSE 1 END, revision = revision + 1, updated_at = ?
			WHERE id = ? AND status IN ('new', 'running', 'pending')
		`, sessStatus, quietCompletion || turnStatus == "stopped", nowStr, sessionID)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		n, err = res.RowsAffected()
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		sessionUpdated = n > 0
		if _, err := tx.ExecContext(txCtx, `
			UPDATE tool_deliveries SET state = ?, updated_at = datetime('now')
			WHERE session_id = ? AND turn_id = ? AND state <> 'pre_dispatch_failed'
		`, turnStatus, sessionID, turnID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		committed = true
		return nil
	}()

	if txErr != nil || !committed {
		if markedFinishing {
			m.liveMu.Lock()
			if ls := m.live[sessionID]; ls != nil && ls.finishingTurnID == turnID {
				ls.finishingTurnID = ""
			}
			m.liveMu.Unlock()
		}
		// P0-03 + P1-04: Commit failed — do NOT clear live activeTurnID, schedule full reconciliation, and propagate error!
		if scheduleOnFail {
			m.scheduleTurnReconcile(sessionID, turnID, turnStatus, stopReason, errMsg, sourceTurnID)
		}
		if txErr != nil {
			return txErr
		}
		return fmt.Errorf("session: terminal turn transaction did not commit")
	}
	if !transitioned {
		if markedFinishing {
			m.liveMu.Lock()
			if ls := m.live[sessionID]; ls != nil && ls.finishingTurnID == turnID {
				ls.finishingTurnID = ""
			}
			m.liveMu.Unlock()
		}
		return nil
	}

	m.liveMu.Lock()
	for _, cid := range cancelledIDs {
		if t, ok := m.timers[cid]; ok {
			t.Stop()
			delete(m.timers, cid)
		}
	}
	if ls := m.live[sessionID]; ls != nil && ls.activeTurnID == turnID {
		ls.activeTurnID = ""
		ls.activeTurnNumber = 0
		if ls.finishingTurnID == turnID {
			ls.finishingTurnID = ""
		}
	}
	m.liveMu.Unlock()

	if len(cancelledIDs) > 0 {
		m.emitCancelledApprovals(txCtx, sessionID, cancelledIDs)
		ctrl := make([]ws.AttentionControlItem, 0, len(cancelledIDs))
		for _, cid := range cancelledIDs {
			ctrl = append(ctrl, ws.AttentionControlItem{
				ID: "approval:" + cid, Generation: 1, Revision: 2, Read: true, Terminal: true,
			})
		}
		m.emitAttentionControl(ctrl)
		m.emitAttentionBadge(txCtx)
	}
	if updated, err := m.GetSession(txCtx, sessionID); err == nil {
		m.emitSessionUpdated(txCtx, updated)
		if sessionUpdated && !quietCompletion && !updated.QuietForOwner && updated.Unread && !updated.Archived {
			if turnStatus == "completed" || turnStatus == "failed" {
				m.emitTurnAttention(txCtx, updated, turnID, turnNumber, turnStatus)
			} else {
				m.emitAttentionBadge(txCtx)
			}
		}
	}
	if m.bus != nil {
		m.bus.Publish(bus.Event{
			Topic:     "session:turn-finished",
			SessionID: sessionID,
			Payload: map[string]any{
				"session_id":  sessionID,
				"turn_id":     turnID,
				"status":      turnStatus,
				"stop_reason": stopReason,
				"error":       errMsg,
			},
		})
	}
	m.queueTurnEnded(sessionID, turnID, turnStatus)
	return nil
}

func (m *Manager) emitTurnAttention(ctx context.Context, sess storage.Session, turnID string, turn int, status string) {
	name := ""
	if sess.Name != nil {
		name = ws.AttentionSessionName(*sess.Name)
	}
	kind, event, body := "turn-completed", "turn_complete", "Turn complete"
	if status == "failed" {
		kind, event, body = "error", "turn_failed", "Turn failed"
	}
	_ = m.emitSessionAttention(ctx, ws.SessionAttentionMessage{
		ID: turnID, SessionID: sess.ID, Turn: turn, Timestamp: time.Now().UnixMilli(),
		Kind: kind, Event: event, Body: body, Provider: sess.Executor, Title: name, SessionName: &name,
		Target: ws.SessionAttentionTarget{Type: "session", SessionID: sess.ID, Turn: &turn},
	})
}

// EnsureExecutorProxy returns an active proxy client for executor, spawning and
// initializing one on demand when AutoSpawnOnInspect is enabled.
func (m *Manager) EnsureExecutorProxy(ctx context.Context, executor string) (*proxy.Client, error) {
	if c, ok := m.lookupProxyClient(ctx, executor); ok {
		return c, nil
	}
	if !m.autoSpawnOnInspect || m.proxySpawner == nil || m.supervisor == nil {
		return nil, ErrProxyNotReady
	}
	canon := proxy.CanonicalProviderID(executor)
	if canon == "" {
		return nil, fmt.Errorf("%w: executor is required", ErrInvalidArgument)
	}
	supKey := executorSupervisorKey(canon)
	unlock := m.supervisor.LockKey(supKey)
	defer unlock()

	if existing, ok := m.supervisor.Get(supKey); ok && !existing.IsClosed() {
		return existing, nil
	}

	startPluginGen := m.currentPluginGen(canon)
	workDir := m.dataDir
	if workDir == "" {
		workDir = "/"
	}
	spec, err := m.proxySpawner(ctx, storage.Session{Executor: canon}, workDir)
	if err != nil {
		return nil, err
	}
	spec.DeferStreamNotifications = true
	spec.OnNotification = m.handleProxyNotification
	spec.OnSessionFault = m.handleSessionFault
	origExit := spec.OnExit
	spec.OnExit = func(info proxy.ExitInfo) {
		m.reconcileProxyExit(info)
		if origExit != nil {
			origExit(info)
		}
	}
	spawned, err := proxy.Spawn(ctx, spec)
	if err != nil {
		return nil, err
	}
	if _, err := spawned.Initialize(ctx); err != nil {
		_ = spawned.Close(context.Background())
		return nil, err
	}
	client, registeredNew := m.supervisor.RegisterOrAdopt(supKey, spawned)
	m.liveMu.Lock()
	if m.closed || m.pluginGen[canon] != startPluginGen || client.IsClosed() {
		m.liveMu.Unlock()
		if registeredNew {
			_ = m.supervisor.StopClient(context.Background(), supKey, client)
		}
		return nil, ErrProxyNotReady
	}
	if registeredNew {
		m.clientMeta[client] = clientBindingMeta{
			executor: canon,
		}
	}
	m.liveMu.Unlock()
	return client, nil
}

// EnsureBootstrapProxy returns a GIAN_RUNTIME_BOOTSTRAP=1 proxy client for pluginID
// (used by runtime.discover / runtime.probe when no managed runtime is active yet).
func (m *Manager) EnsureBootstrapProxy(ctx context.Context, pluginID string) (*proxy.Client, error) {
	if !m.autoSpawnOnInspect || m.proxySpawner == nil || m.supervisor == nil {
		return nil, ErrProxyNotReady
	}
	canon := proxy.CanonicalProviderID(pluginID)
	if canon == "" {
		return nil, fmt.Errorf("%w: pluginId is required", ErrInvalidArgument)
	}
	supKey := bootstrapSupervisorKey(canon)
	unlock := m.supervisor.LockKey(supKey)
	defer unlock()

	if existing, ok := m.supervisor.Get(supKey); ok && !existing.IsClosed() {
		return existing, nil
	}

	startPluginGen := m.currentPluginGen(canon)
	workDir := m.dataDir
	if workDir == "" {
		workDir = "/"
	}
	spec, err := m.proxySpawner(ctx, storage.Session{Executor: canon}, workDir)
	if err != nil {
		return nil, err
	}
	spec.EnvOptions.RuntimeBootstrap = true
	spec.EnvOptions.RuntimeBin = ""
	spec.EnvOptions.ProtocolVersions = []string{"2.3", "2.2"}
	spec.DeferStreamNotifications = true
	spec.OnNotification = m.handleProxyNotification
	spec.OnSessionFault = m.handleSessionFault
	origExit := spec.OnExit
	spec.OnExit = func(info proxy.ExitInfo) {
		m.reconcileProxyExit(info)
		if origExit != nil {
			origExit(info)
		}
	}
	spawned, err := proxy.Spawn(ctx, spec)
	if err != nil {
		return nil, err
	}
	if _, err := spawned.Initialize(ctx); err != nil {
		_ = spawned.Close(context.Background())
		return nil, err
	}
	client, registeredNew := m.supervisor.RegisterOrAdopt(supKey, spawned)
	m.liveMu.Lock()
	if m.closed || m.pluginGen[canon] != startPluginGen || client.IsClosed() {
		m.liveMu.Unlock()
		if registeredNew {
			_ = m.supervisor.StopClient(context.Background(), supKey, client)
		}
		return nil, ErrProxyNotReady
	}
	if registeredNew {
		m.clientMeta[client] = clientBindingMeta{
			executor: canon,
		}
	}
	m.liveMu.Unlock()
	return client, nil
}

// EnsureAgentProxy returns an active proxy client strictly bound to ag (never
// substituting another agent or an agentless client), spawning and initializing
// one on demand when AutoSpawnOnInspect is enabled.
func (m *Manager) EnsureAgentProxy(ctx context.Context, ag storage.Agent) (*proxy.Client, error) {
	if ag.ID == "" || !ag.Enabled {
		return nil, ErrProxyNotReady
	}
	if c, ok := m.lookupAgentBoundClient(ag); ok {
		return c, nil
	}
	if !m.autoSpawnOnInspect || m.proxySpawner == nil || m.supervisor == nil {
		return nil, ErrProxyNotReady
	}
	unlockAgent := m.lockAgentOp(ag.ID)
	defer unlockAgent()

	curAg, err := m.db.Agents().Get(ctx, ag.ID)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if !curAg.Enabled {
		return nil, fmt.Errorf("%w: agent %q is disabled", ErrInvalidArgument, curAg.ID)
	}

	supKey := agentSupervisorKey(curAg.ID)
	unlockSup := m.supervisor.LockKey(supKey)
	defer unlockSup()

	if existing, ok := m.supervisor.Get(supKey); ok && m.clientMatchesAgent(existing, curAg) {
		return existing, nil
	}

	canon := proxy.CanonicalProviderID(curAg.PluginID)
	if canon == "" {
		canon = proxy.CanonicalProviderID(curAg.Executor)
	}
	startPluginGen := m.currentPluginGen(canon)
	startAgentGen := m.currentAgentGen(curAg.ID)
	startAgentFP := agentBindingFingerprint(curAg)

	workDir := m.dataDir
	if workDir == "" {
		workDir = "/"
	}
	agID := curAg.ID
	spec, err := m.proxySpawner(ctx, storage.Session{Executor: curAg.Executor, AgentID: &agID}, workDir)
	if err != nil {
		return nil, err
	}
	spec.DeferStreamNotifications = true
	spec.OnNotification = m.handleProxyNotification
	spec.OnSessionFault = m.handleSessionFault
	origExit := spec.OnExit
	spec.OnExit = func(info proxy.ExitInfo) {
		m.reconcileProxyExit(info)
		if origExit != nil {
			origExit(info)
		}
	}
	spawned, err := proxy.Spawn(ctx, spec)
	if err != nil {
		return nil, err
	}
	if _, err := spawned.Initialize(ctx); err != nil {
		_ = spawned.Close(context.Background())
		return nil, err
	}
	resolvedHome := spec.EnvOptions.AgentHome
	if resolvedHome == "" {
		resolvedHome = curAg.HomePath
	}
	client, registeredNew := m.supervisor.RegisterOrAdopt(supKey, spawned)
	m.liveMu.Lock()
	if m.closed || m.pluginGen[canon] != startPluginGen || m.agentGen[curAg.ID] != startAgentGen || client.IsClosed() {
		m.liveMu.Unlock()
		if registeredNew {
			_ = m.supervisor.StopClient(context.Background(), supKey, client)
		}
		return nil, ErrProxyNotReady
	}
	if registeredNew {
		m.clientMeta[client] = clientBindingMeta{
			agentID:          curAg.ID,
			agentHome:        resolvedHome,
			agentGen:         startAgentGen,
			agentFingerprint: startAgentFP,
			executor:         canon,
		}
	}
	m.liveMu.Unlock()
	return client, nil
}

// scheduleTurnReconcile retries the COMPLETE terminal transaction asynchronously with bounded backoff
// (turns + deliveries + interaction cancellations + approval inbox closure + WS broadcasts, P1-05).
func (m *Manager) scheduleTurnReconcile(sessionID, turnID, turnStatus, stopReason, errMsg, sourceTurnID string) {
	m.liveMu.RLock()
	if m.closed {
		m.liveMu.RUnlock()
		return
	}
	m.bgWG.Add(1)
	m.liveMu.RUnlock()
	go func() {
		defer m.bgWG.Done()
		for _, delay := range []time.Duration{100 * time.Millisecond, 500 * time.Millisecond, 1500 * time.Millisecond} {
			select {
			case <-m.bgCtx.Done():
				return
			case <-time.After(delay):
			}
			if err := m.finishTurnTransactionInternal(m.bgCtx, sessionID, turnID, turnStatus, stopReason, errMsg, sourceTurnID, false); err == nil {
				return
			}
		}
	}()
}

// reconcileProxyExit cleans up closed client metadata on ANY proxy exit (R10-P2-01) and fails
// active turns belonging to an unexpectedly crashed proxy client (P0-06).
func (m *Manager) reconcileProxyExit(info proxy.ExitInfo) {
	if info.Client == nil {
		return
	}
	type crashedTurn struct {
		sessionID string
		turnID    string
	}
	var affected []crashedTurn
	var exitedSessionIDs []string
	m.liveMu.Lock()
	for sid, ls := range m.live {
		if ls != nil && ls.client == info.Client {
			exitedSessionIDs = append(exitedSessionIDs, sid)
			if info.Unexpected && ls.activeTurnID != "" {
				affected = append(affected, crashedTurn{sessionID: sid, turnID: ls.activeTurnID})
			}
			delete(m.live, sid)
		}
	}
	delete(m.clientMeta, info.Client)
	delete(m.clientRetireOnZero, info.Client)
	m.liveMu.Unlock()

	for _, sid := range exitedSessionIDs {
		m.revokeHostServices(m.bgCtx, sid)
	}
	for _, ct := range affected {
		m.queueStartFailed(ct.sessionID, ct.turnID, "the agent process ended unexpectedly")
		m.finishTurnTransaction(m.bgCtx, ct.sessionID, ct.turnID, "failed", "other", "proxy process exited unexpectedly")
	}
}

func (m *Manager) streamFaultDone(sessionID string) <-chan struct{} {
	m.liveMu.RLock()
	defer m.liveMu.RUnlock()
	if ls := m.live[sessionID]; ls != nil {
		return ls.streamFaultDone
	}
	return nil
}

// Fence the exact generation before returning to the reader. Only the reader
// can resolve interrupt/close replies, so it must never wait for those RPCs.
func (m *Manager) handleSessionFault(fault proxy.SessionFault) {
	if fault.Client == nil || fault.SessionID == "" || fault.StreamID == "" {
		return
	}
	m.liveMu.Lock()
	defer m.liveMu.Unlock()
	ls := m.live[fault.SessionID]
	if m.closed || ls == nil || ls.client != fault.Client || ls.streamID != fault.StreamID || ls.streamFaultDone != nil {
		return
	}
	ls.streamFaultDone = make(chan struct{})
	turnID, lease := ls.activeTurnID, ls.hostLease
	m.bgWG.Go(func() {
		defer close(ls.streamFaultDone)
		if turnID != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_, _ = fault.Client.TurnInterrupt(ctx, proxy.TurnInterruptParams{
				SessionID: fault.SessionID, StreamID: fault.StreamID, TurnID: turnID,
			})
			cancel()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, _ = fault.Client.SessionClose(ctx, fault.SessionID, fault.StreamID)
		cancel()
		if lease != nil && lease.Revoke != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = lease.Revoke(ctx)
			cancel()
		}
		if turnID == "" {
			return
		}
		errMsg := "session protocol fault"
		if fault.Err != nil {
			errMsg = proxy.RedactDiagnosticText(fault.Err.Error())
		}
		m.queueStartFailed(fault.SessionID, turnID, errMsg)
		err := m.finishTurnTransaction(m.bgCtx, fault.SessionID, turnID, "failed", "other", errMsg)
		m.notifyStopWaiter(fault.SessionID, turnID, err)
	})
}

// ---- Sidechats (P0-05: private resume_ref_id, parent verification; P1-18: fail closed + public DTO) ----

func (m *Manager) validateParentForSidechatLocked(
	ctx context.Context,
	parentSessionID string,
	expectedAgentID string,
	expectedParentLS *liveSession,
	expectedClient *proxy.Client,
	expectedStreamID string,
	expectedAgentFP string,
	expectedAgentGen uint64,
) error {
	curParent, err := m.GetSession(ctx, parentSessionID)
	if err != nil {
		return fmt.Errorf("%w: parent session %q no longer available: %v", ErrConflict, parentSessionID, err)
	}
	if derefStrPtr(curParent.AgentID) != expectedAgentID {
		return fmt.Errorf("%w: parent session %q rebound concurrently (%q -> %q)", ErrConflict, parentSessionID, expectedAgentID, derefStrPtr(curParent.AgentID))
	}
	if expectedAgentID != "" {
		ag, agErr := m.db.Agents().Get(ctx, expectedAgentID)
		if agErr != nil {
			return fmt.Errorf("%w: parent agent %q unavailable during sidechat operation: %v", ErrConflict, expectedAgentID, agErr)
		}
		if !ag.Enabled {
			return fmt.Errorf("%w: parent agent %q disabled during sidechat operation", ErrConflict, expectedAgentID)
		}
		if expectedAgentFP != "" && agentBindingFingerprint(ag) != expectedAgentFP {
			return fmt.Errorf("%w: parent agent %q configuration changed during sidechat operation", ErrConflict, expectedAgentID)
		}
		if m.currentAgentGen(expectedAgentID) != expectedAgentGen {
			return fmt.Errorf("%w: parent agent %q generation changed during sidechat operation", ErrConflict, expectedAgentID)
		}
	}
	m.liveMu.RLock()
	curParentLS := m.live[parentSessionID]
	validLive := curParentLS != nil &&
		curParentLS == expectedParentLS &&
		curParentLS.client == expectedClient &&
		curParentLS.client != nil &&
		!curParentLS.client.IsClosed() &&
		curParentLS.streamID == expectedStreamID &&
		curParentLS.agentID == expectedAgentID
	m.liveMu.RUnlock()
	if !validLive {
		return fmt.Errorf("%w: parent session %q live handle detached or replaced during sidechat operation", ErrConflict, parentSessionID)
	}
	return nil
}

func (m *Manager) CreateSidechat(ctx context.Context, parentSessionID, sidechatID string) (SideChatPublicSnapshot, error) {
	if m.isSessionCreating(parentSessionID) {
		return SideChatPublicSnapshot{}, fmt.Errorf("%w: parent session %q creation is still in progress", ErrConflict, parentSessionID)
	}
	parentSess, err := m.GetSession(ctx, parentSessionID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}
	startParentAgentID := derefStrPtr(parentSess.AgentID)

	readParentLive := func() (*liveSession, *proxy.Client, string, string, string, string, string, string, string, uint64, bool) {
		m.liveMu.RLock()
		defer m.liveMu.RUnlock()
		ls := m.live[parentSessionID]
		if ls == nil {
			return nil, nil, "", "", "", "", "", "", "", 0, false
		}
		return ls, ls.client, ls.streamID, ls.supervisorKey, ls.agentID, ls.agentHome, ls.agentFingerprint, ls.executor, ls.workspacePath, ls.agentGen, ls.sessionScoped
	}

	ls, parentClient, parentStreamID, parentSupKey, parentAgentID, parentAgentHome, parentAgentFP, parentExecutor, parentWSPath, parentAgentGen, parentSessionScoped := readParentLive()
	if (ls == nil || parentClient == nil || parentClient.IsClosed() || parentStreamID == "") && m.proxySpawner != nil {
		if _, recErr := m.RecoverSession(ctx, parentSessionID); recErr == nil || errors.Is(recErr, ErrSessionBusy) {
			ls, parentClient, parentStreamID, parentSupKey, parentAgentID, parentAgentHome, parentAgentFP, parentExecutor, parentWSPath, parentAgentGen, parentSessionScoped = readParentLive()
		}
	}
	if ls == nil || parentClient == nil || parentClient.IsClosed() || parentStreamID == "" {
		return SideChatPublicSnapshot{}, ErrProxyNotReady
	}
	if parentAgentID != startParentAgentID {
		return SideChatPublicSnapshot{}, fmt.Errorf("%w: parent session live agent diverged from persisted agent", ErrConflict)
	}
	if !parentClient.HasCapability(proxy.CapSidechat) {
		return SideChatPublicSnapshot{}, fmt.Errorf("%w: %s", ErrCapabilityUnsupported, proxy.CapSidechat)
	}
	if startParentAgentID != "" {
		ag, agErr := m.db.Agents().Get(ctx, startParentAgentID)
		if agErr != nil {
			if errors.Is(agErr, storage.ErrNotFound) {
				return SideChatPublicSnapshot{}, fmt.Errorf("%w: parent agent %q not found", ErrNotFound, startParentAgentID)
			}
			return SideChatPublicSnapshot{}, agErr
		}
		if !ag.Enabled {
			return SideChatPublicSnapshot{}, fmt.Errorf("%w: parent agent %q is disabled", ErrInvalidArgument, ag.ID)
		}
	}

	if sidechatID == "" {
		sidechatID = uuid.NewString()
	}

	// P0-01: Unified atomic global ID reservation BEFORE provider SidechatCreate!
	releasePending, err := m.reserveGlobalID(ctx, sidechatID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}
	defer releasePending()

	res, err := parentClient.SidechatCreate(ctx, proxy.SidechatCreateParams{
		ParentSessionID: parentSessionID,
		ParentStreamID:  parentStreamID,
		SidechatID:      sidechatID,
	})
	if err != nil {
		releasePending()
		return SideChatPublicSnapshot{}, err
	}

	cleanupOrphanedChild := func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, _ = parentClient.SidechatClose(cleanCtx, proxy.SidechatCloseParams{
			SidechatID: sidechatID, StreamID: res.Sidechat.StreamID, ResumeRef: res.Sidechat.ResumeRef,
		})
		cancel()
	}

	// P1-12: Persist the PROVIDER-DERIVED anchor from res.Sidechat.Anchor (never synthesize from local DB!)
	// and allocate a durable monotonically increasing per-parent ordinal!
	anchor := SideChatAnchor{Type: "empty"}
	if res.Sidechat.Anchor != nil && res.Sidechat.Anchor.Type != "" {
		anchor = SideChatAnchor{
			Type:         res.Sidechat.Anchor.Type,
			TurnID:       res.Sidechat.Anchor.TurnID,
			SourceTurnID: res.Sidechat.Anchor.SourceTurnID,
		}
	}
	anchorJSON, _ := json.Marshal(anchor)

	// P1-02 (Round 8): Serialize SideChat commit & live publication with parent rebind and agent
	// mutations under strict lock order (lockSessionOp(parent) -> lockAgentOp(agent) -> writeMu -> liveMu)!
	// If parent rebound/closed/detached while SidechatCreate was in flight, abort & close child cleanly!
	unlockParent := m.lockSessionOp(parentSessionID)
	unlockAgent := m.lockAgentOp(startParentAgentID)
	if vErr := m.validateParentForSidechatLocked(ctx, parentSessionID, startParentAgentID, ls, parentClient, parentStreamID, parentAgentFP, parentAgentGen); vErr != nil {
		unlockAgent()
		unlockParent()
		releasePending()
		cleanupOrphanedChild()
		return SideChatPublicSnapshot{}, vErr
	}

	txErr := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var dbParentAgent sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT agent_id FROM sessions WHERE id = ?`, parentSessionID).Scan(&dbParentAgent); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("%w: parent session %q unavailable: %v", ErrConflict, parentSessionID, err)
		}
		if dbParentAgent.String != startParentAgentID {
			_ = tx.Rollback()
			return fmt.Errorf("%w: parent session %q rebound during sidechat creation", ErrConflict, parentSessionID)
		}
		var dup int
		if err := tx.QueryRowContext(ctx, `
			SELECT (SELECT COUNT(*) FROM sessions WHERE id = ?) + (SELECT COUNT(*) FROM sidechat_transients WHERE id = ?)
		`, sidechatID, sidechatID).Scan(&dup); err != nil {
			_ = tx.Rollback()
			return err
		}
		if dup > 0 {
			_ = tx.Rollback()
			return fmt.Errorf("%w: id %q collides with existing session or sidechat", ErrConflict, sidechatID)
		}
		var nextOrdinal int
		if err := tx.QueryRowContext(ctx, `
			SELECT COALESCE(MAX(ordinal), 0) + 1 FROM sidechat_anchors WHERE parent_session_id = ?
		`, parentSessionID).Scan(&nextOrdinal); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO sidechat_transients (id, parent_session_id, stream_id, resume_ref_id, state)
			VALUES (?, ?, ?, ?, ?)
		`, sidechatID, parentSessionID, res.Sidechat.StreamID, res.Sidechat.ResumeRef.ID, res.Sidechat.State); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO sidechat_anchors (sidechat_id, parent_session_id, ordinal, anchor_json)
			VALUES (?, ?, ?, ?)
		`, sidechatID, parentSessionID, nextOrdinal, string(anchorJSON)); err != nil {
			_ = tx.Rollback()
			return err
		}
		return tx.Commit()
	}()
	if txErr != nil {
		unlockAgent()
		unlockParent()
		releasePending()
		cleanupOrphanedChild()
		return SideChatPublicSnapshot{}, txErr
	}

	m.liveMu.Lock()
	delete(m.pendingIDs, sidechatID)
	if _, already := m.live[sidechatID]; already {
		m.liveMu.Unlock()
		unlockAgent()
		unlockParent()
		return SideChatPublicSnapshot{}, fmt.Errorf("%w: live routing collision for %q", ErrConflict, sidechatID)
	}
	m.live[sidechatID] = &liveSession{
		sidechatParent:   parentSessionID,
		client:           parentClient,
		supervisorKey:    parentSupKey,
		sessionScoped:    parentSessionScoped,
		agentID:          parentAgentID,
		agentHome:        parentAgentHome,
		agentGen:         parentAgentGen,
		agentFingerprint: parentAgentFP,
		executor:         parentExecutor,
		streamID:         res.Sidechat.StreamID,
		workspacePath:    parentWSPath,
		kindReg:          NewInteractionKindRegistry(),
	}
	m.liveMu.Unlock()
	unlockAgent()
	unlockParent()

	parentClient.ActivateStream(sidechatID, res.Sidechat.StreamID)
	rec, err := m.getSidechatInternal(ctx, sidechatID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}
	pub := rec.ToPublicSnapshot()
	m.emit("sidechat:created", parentSessionID, map[string]any{
		"type":     "sidechat:created",
		"sidechat": pub,
	})
	return pub, nil
}

func (m *Manager) ResumeSidechat(ctx context.Context, sidechatID, parentSessionID string) (SideChatPublicSnapshot, error) {
	unlock := m.lockSessionOp(sidechatID)
	defer unlock()
	if m.isSessionCreating(parentSessionID) {
		return SideChatPublicSnapshot{}, fmt.Errorf("%w: parent session %q creation is still in progress", ErrConflict, parentSessionID)
	}
	rec, err := m.getSidechatInternal(ctx, sidechatID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}
	// P0-05: Strictly verify persisted parent session ownership!
	if rec.ParentSessionID != parentSessionID {
		return SideChatPublicSnapshot{}, fmt.Errorf("%w: sidechat does not belong to parent session", ErrConflict)
	}
	// Opening another Web tab must not replace the current turn's stream.
	if m.hasActiveTurn(sidechatID) {
		return rec.ToPublicSnapshot(), nil
	}
	parentSess, err := m.GetSession(ctx, parentSessionID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}
	startParentAgentID := derefStrPtr(parentSess.AgentID)

	readParentLive := func() (*liveSession, *proxy.Client, string, string, string, string, string, string, string, uint64, bool) {
		m.liveMu.RLock()
		defer m.liveMu.RUnlock()
		ls := m.live[parentSessionID]
		if ls == nil {
			return nil, nil, "", "", "", "", "", "", "", 0, false
		}
		return ls, ls.client, ls.streamID, ls.supervisorKey, ls.agentID, ls.agentHome, ls.agentFingerprint, ls.executor, ls.workspacePath, ls.agentGen, ls.sessionScoped
	}

	ls, parentClient, parentStreamID, parentSupKey, parentAgentID, parentAgentHome, parentAgentFP, parentExecutor, parentWSPath, parentAgentGen, parentSessionScoped := readParentLive()
	if (ls == nil || parentClient == nil || parentClient.IsClosed() || parentStreamID == "") && m.proxySpawner != nil {
		if _, recErr := m.RecoverSession(ctx, parentSessionID); recErr == nil || errors.Is(recErr, ErrSessionBusy) {
			ls, parentClient, parentStreamID, parentSupKey, parentAgentID, parentAgentHome, parentAgentFP, parentExecutor, parentWSPath, parentAgentGen, parentSessionScoped = readParentLive()
		}
	}
	if ls == nil || parentClient == nil || parentClient.IsClosed() || parentStreamID == "" {
		return SideChatPublicSnapshot{}, ErrProxyNotReady
	}
	if parentAgentID != startParentAgentID {
		return SideChatPublicSnapshot{}, fmt.Errorf("%w: parent session live agent diverged from persisted agent", ErrConflict)
	}
	if !parentClient.HasCapability(proxy.CapSidechat) {
		return SideChatPublicSnapshot{}, fmt.Errorf("%w: %s", ErrCapabilityUnsupported, proxy.CapSidechat)
	}

	res, err := parentClient.SidechatResume(ctx, proxy.SidechatResumeParams{
		SidechatID:      sidechatID,
		ParentSessionID: parentSessionID,
		ResumeRef:       proxy.SidechatResumeRef{ID: rec.ResumeRefID},
	})
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}

	cleanupOrphanedResume := func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, _ = parentClient.SidechatClose(cleanCtx, proxy.SidechatCloseParams{
			SidechatID: sidechatID,
			StreamID:   res.Sidechat.StreamID,
			ResumeRef:  proxy.SidechatResumeRef{ID: rec.ResumeRefID},
		})
		cancel()
	}

	// P1-02 (Round 8): Serialize SideChat resume commit & live publication with parent rebind and agent mutations!
	unlockParent := m.lockSessionOp(parentSessionID)
	unlockAgent := m.lockAgentOp(startParentAgentID)
	m.liveMu.RLock()
	child := m.live[sidechatID]
	sameStream := child != nil && child.client == parentClient && child.streamID == res.Sidechat.StreamID
	faulted := sameStream && child.streamFaultDone != nil
	m.liveMu.RUnlock()
	if vErr := m.validateParentForSidechatLocked(ctx, parentSessionID, startParentAgentID, ls, parentClient, parentStreamID, parentAgentFP, parentAgentGen); vErr != nil {
		unlockAgent()
		unlockParent()
		if !sameStream {
			cleanupOrphanedResume()
		}
		return SideChatPublicSnapshot{}, vErr
	}
	if sameStream {
		// The existing route continued receiving events during the RPC.
		// Do not replace its active turn or overwrite newer state with the reply.
		unlockAgent()
		unlockParent()
		if faulted || !parentClient.StreamReady(sidechatID, res.Sidechat.StreamID) {
			return SideChatPublicSnapshot{}, ErrProxyNotReady
		}
		return m.resumedSidechatSnapshot(ctx, sidechatID, parentSessionID)
	}

	_, err = writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
		UPDATE sidechat_transients SET stream_id = ?, state = ?, updated_at = datetime('now') WHERE id = ?
	`, res.Sidechat.StreamID, res.Sidechat.State, sidechatID)
	if err != nil {
		unlockAgent()
		unlockParent()
		cleanupOrphanedResume()
		return SideChatPublicSnapshot{}, err
	}

	m.liveMu.Lock()
	m.live[sidechatID] = &liveSession{
		sidechatParent:   parentSessionID,
		client:           parentClient,
		supervisorKey:    parentSupKey,
		sessionScoped:    parentSessionScoped,
		agentID:          parentAgentID,
		agentHome:        parentAgentHome,
		agentGen:         parentAgentGen,
		agentFingerprint: parentAgentFP,
		executor:         parentExecutor,
		streamID:         res.Sidechat.StreamID,
		workspacePath:    parentWSPath,
		kindReg:          NewInteractionKindRegistry(),
	}
	m.liveMu.Unlock()
	unlockAgent()
	unlockParent()

	parentClient.ActivateStream(sidechatID, res.Sidechat.StreamID)
	return m.resumedSidechatSnapshot(ctx, sidechatID, parentSessionID)
}

func (m *Manager) resumedSidechatSnapshot(ctx context.Context, sidechatID, parentSessionID string) (SideChatPublicSnapshot, error) {
	updated, err := m.getSidechatInternal(ctx, sidechatID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}
	pub := updated.ToPublicSnapshot()
	m.emit("sidechat:updated", parentSessionID, map[string]any{
		"type":     "sidechat:updated",
		"sidechat": pub,
	})
	return pub, nil
}

func (m *Manager) CloseSidechat(ctx context.Context, sidechatID string) (string, bool, error) {
	unlock := m.lockSessionOp(sidechatID)
	defer unlock()
	rec, err := m.getSidechatInternal(ctx, sidechatID)
	if err != nil {
		return "", false, err
	}
	ls := m.getLiveSession(rec.ParentSessionID)
	if ls == nil || ls.client == nil || ls.client.IsClosed() {
		return "", false, ErrProxyNotReady
	}
	if !ls.client.HasCapability(proxy.CapSidechat) {
		return "", false, fmt.Errorf("%w: %s", ErrCapabilityUnsupported, proxy.CapSidechat)
	}
	streamID := ""
	if rec.StreamID != nil {
		streamID = *rec.StreamID
	}
	// P1-18: Propagate SidechatClose errors instead of swallowing them!
	res, err := ls.client.SidechatClose(ctx, proxy.SidechatCloseParams{
		SidechatID: sidechatID,
		StreamID:   streamID,
		ResumeRef:  proxy.SidechatResumeRef{ID: rec.ResumeRefID},
	})
	if err != nil {
		return "", false, err
	}
	_, err = writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
		UPDATE sidechat_transients SET state = 'closed', stream_id = NULL, updated_at = datetime('now') WHERE id = ?
	`, sidechatID)
	if err != nil {
		return "", false, err
	}
	m.notifyStopWaiter(sidechatID, "", ErrNotFound)
	m.takeLiveSession(sidechatID)
	m.emit("sidechat:closed", rec.ParentSessionID, map[string]any{
		"type":                  "sidechat:closed",
		"sidechat_id":           sidechatID,
		"parent_session_id":     rec.ParentSessionID,
		"provider_data_deleted": res.ProviderDataDeleted,
	})
	return rec.ParentSessionID, res.ProviderDataDeleted, nil
}

func (m *Manager) sendSidechatMessage(ctx context.Context, sc sidechatRecord, in SendMessageInput) (DeliveryReceipt, error) {
	// P1-12: Strictly reject sends on a closed or closing SideChat until explicitly resumed!
	if sc.State == "closed" || sc.State == "closing" {
		return DeliveryReceipt{}, fmt.Errorf("%w: sidechat %q is %s; resume before sending", ErrConflict, sc.ID, sc.State)
	}
	// P0-02 (Round 7): Always verify parent session ownership, current Agent binding, enabled state,
	// and HOME/config consistency BEFORE dispatching any SideChat turn/message!
	parentSess, err := m.GetSession(ctx, sc.ParentSessionID)
	if err != nil {
		return DeliveryReceipt{}, err
	}
	parentAgentID := ""
	var parentAg *storage.Agent
	if parentSess.AgentID != nil && *parentSess.AgentID != "" {
		parentAgentID = *parentSess.AgentID
		ag, agErr := m.db.Agents().Get(ctx, parentAgentID)
		if agErr != nil {
			if errors.Is(agErr, storage.ErrNotFound) {
				return DeliveryReceipt{}, fmt.Errorf("%w: parent agent %q not found", ErrProxyNotReady, parentAgentID)
			}
			return DeliveryReceipt{}, agErr
		}
		if !ag.Enabled {
			return DeliveryReceipt{}, fmt.Errorf("%w: parent agent %q is disabled", ErrInvalidArgument, ag.ID)
		}
		parentAg = &ag
	}

	items := in.Items
	if len(items) == 0 {
		items = []proxy.InputItem{{Type: "text", Text: in.Text}}
	}
	turnID := uuid.NewString()
	m.liveMu.Lock()
	ls := m.live[sc.ID]
	parentLS := m.live[sc.ParentSessionID]
	if ls == nil || ls.client == nil || ls.client.IsClosed() {
		if parentLS != nil && parentLS.client != nil && !parentLS.client.IsClosed() && sc.StreamID != nil && *sc.StreamID != "" {
			ls = &liveSession{
				sidechatParent:   sc.ParentSessionID,
				client:           parentLS.client,
				supervisorKey:    parentLS.supervisorKey,
				agentID:          parentLS.agentID,
				agentHome:        parentLS.agentHome,
				agentGen:         parentLS.agentGen,
				agentFingerprint: parentLS.agentFingerprint,
				executor:         parentLS.executor,
				streamID:         *sc.StreamID,
				workspacePath:    parentLS.workspacePath,
				kindReg:          NewInteractionKindRegistry(),
			}
			m.live[sc.ID] = ls
		}
	}
	if ls == nil || ls.client == nil || ls.client.IsClosed() || ls.streamID == "" {
		m.liveMu.Unlock()
		return DeliveryReceipt{}, ErrProxyNotReady
	}
	// P0-02 (Round 7): Reject if SideChat's live client diverged from parent session or parent Agent binding!
	if ls.agentID != parentAgentID || (parentLS != nil && parentLS.client != ls.client) {
		m.liveMu.Unlock()
		return DeliveryReceipt{}, fmt.Errorf("%w: sidechat agent binding diverged from parent session", ErrProxyNotReady)
	}
	if parentAg != nil {
		curFP := agentBindingFingerprint(*parentAg)
		if (parentAg.HomePath != "" && ls.agentHome != "" && ls.agentHome != parentAg.HomePath) ||
			(ls.agentFingerprint != "" && ls.agentFingerprint != curFP) ||
			ls.agentGen != m.agentGen[parentAg.ID] {
			m.liveMu.Unlock()
			return DeliveryReceipt{}, fmt.Errorf("%w: sidechat agent HOME or configuration is stale", ErrProxyNotReady)
		}
	}
	if ls.activeTurnID != "" {
		m.liveMu.Unlock()
		return DeliveryReceipt{}, ErrSessionBusy
	}
	ls.activeTurnID = turnID
	ls.activeTurnStarted = time.Now().UnixMilli()
	client := ls.client
	streamID := ls.streamID
	m.liveMu.Unlock()

	inputJSON, _ := json.Marshal(items)
	var ctxJSON, compJSON string
	if len(in.ContextItems) > 0 {
		b, _ := json.Marshal(in.ContextItems)
		ctxJSON = string(b)
	}
	if len(in.ComposerDocument) > 0 {
		b, _ := json.Marshal(in.ComposerDocument)
		compJSON = string(b)
	}
	releaseWrite := writeguard.Lock(&m.writeMu)
	defer releaseWrite()
	_, err = m.db.Writer().ExecContext(ctx, `
		INSERT INTO sidechat_user_inputs (sidechat_id, turn_id, input_json, context_items_json, composer_doc_json)
		VALUES (?, ?, ?, ?, ?)
	`, sc.ID, turnID, string(inputJSON), nullStr(ctxJSON), nullStr(compJSON))
	if err == nil {
		_, err = m.db.Writer().ExecContext(ctx, `
			UPDATE sidechat_transients SET state = 'running', updated_at = datetime('now') WHERE id = ?
		`, sc.ID)
	}
	releaseWrite()
	if err != nil {
		m.liveMu.Lock()
		if ls.activeTurnID == turnID {
			ls.activeTurnID = ""
		}
		m.liveMu.Unlock()
		return DeliveryReceipt{}, err
	}

	turnCfg := in.TurnConfig
	if turnCfg == nil {
		turnCfg = map[string]any{}
	}
	if _, err := client.TurnStart(ctx, proxy.TurnStartParams{
		SessionID: sc.ID,
		StreamID:  streamID,
		TurnID:    turnID,
		Input:     items,
		Config:    proxy.ConfigMap(turnCfg),
	}); err != nil {
		m.liveMu.Lock()
		if ls.activeTurnID == turnID {
			ls.activeTurnID = ""
		}
		m.liveMu.Unlock()
		_, _ = writeguard.Exec(context.WithoutCancel(ctx), &m.writeMu, m.db.Writer(), `
			UPDATE sidechat_transients SET state = 'error', updated_at = datetime('now') WHERE id = ?
		`, sc.ID)
		return DeliveryReceipt{}, err
	}

	if updated, err := m.getSidechatInternal(ctx, sc.ID); err == nil {
		m.emit("sidechat:updated", sc.ParentSessionID, map[string]any{
			"type":     "sidechat:updated",
			"sidechat": updated.ToPublicSnapshot(),
		})
	}
	return DeliveryReceipt{
		DeliveryID: uuid.NewString(),
		State:      "started",
		SessionID:  sc.ID,
		TurnID:     turnID,
	}, nil
}

func (m *Manager) handleSidechatNotification(ctx context.Context, sc sidechatRecord, ls *liveSession, n *proxy.Notification) {
	if sc.StreamID == nil || *sc.StreamID != ls.streamID || sc.State == "closed" || sc.State == "closing" {
		return
	}
	if d, ok := n.Data.(proxy.InteractionRequestedData); ok {
		m.liveMu.RLock()
		_, replay := ls.sidechatRequests[d.InteractionID]
		m.liveMu.RUnlock()
		if replay {
			return
		}
	}
	evType, callID, payload, traceOnly := ProjectProxyNotification(n, ls.kindReg)
	if traceOnly || evType == "" {
		return
	}
	nextState := ""
	switch n.Data.(type) {
	case proxy.TurnCompletedData:
		nextState = "idle"
	case proxy.TurnFailedData:
		nextState = "error"
	}
	if err := m.recordSidechatEvent(ctx, ls, sc.ID, n.TurnID, evType, callID, payload, nextState); err != nil {
		m.notifyStopWaiter(sc.ID, n.TurnID, err)
		return
	}
	switch d := n.Data.(type) {
	case proxy.InteractionRequestedData:
		m.registerSidechatRequest(sc, ls, n.TurnID, d, payload)
	case proxy.InteractionResolvedData:
		m.liveMu.Lock()
		// Retain a tombstone until turn end so replay cannot re-arm a decision.
		if _, ok := ls.sidechatRequests[d.InteractionID]; ok {
			ls.sidechatRequests[d.InteractionID] = Interaction{}
		}
		ls.kindReg.Delete(d.InteractionID)
		m.liveMu.Unlock()
	case proxy.TurnCompletedData, proxy.TurnFailedData:
		m.liveMu.Lock()
		if m.live[sc.ID] == ls && ls.activeTurnID == n.TurnID {
			ls.activeTurnID = ""
			ls.activeTurnStarted = 0
			for id := range ls.sidechatRequests {
				ls.kindReg.Delete(id)
			}
			ls.sidechatRequests = nil
		}
		m.liveMu.Unlock()
	}
	updated, err := m.getSidechatInternal(ctx, sc.ID)
	if err == nil {
		m.emit("sidechat:updated", sc.ParentSessionID, map[string]any{
			"type":     "sidechat:updated",
			"sidechat": updated.ToPublicSnapshot(),
		})
	}
	if nextState != "" {
		m.notifyStopWaiter(sc.ID, n.TurnID, err)
	}
}

func (m *Manager) hydrateSidechatDetails(ctx context.Context, sc *sidechatRecord) {
	var anchorJSON sql.NullString
	var ord int
	if m.db.Reader().QueryRowContext(ctx, `SELECT ordinal, anchor_json FROM sidechat_anchors WHERE sidechat_id = ?`, sc.ID).Scan(&ord, &anchorJSON) == nil {
		if ord > 0 {
			sc.Ordinal = ord
		}
		if anchorJSON.Valid {
			_ = json.Unmarshal([]byte(anchorJSON.String), &sc.Anchor)
		}
	}
	evRows, err := m.db.Reader().QueryContext(ctx, `
		SELECT id, turn_id, event_type, call_id, data_json, created_at
		FROM sidechat_events WHERE sidechat_id = ? ORDER BY id ASC
	`, sc.ID)
	if err == nil {
		var evs []any
		for evRows.Next() {
			var id int64
			var turnID, evType, callID, dataJSON, createdAt string
			if evRows.Scan(&id, &turnID, &evType, &callID, &dataJSON, &createdAt) == nil {
				var data map[string]any
				_ = json.Unmarshal([]byte(dataJSON), &data)
				evs = append(evs, map[string]any{
					"id":         id,
					"session_id": sc.ID,
					"turn_id":    turnID,
					"call_id":    callID,
					"ts":         parseSQLiteTimestampMs(createdAt),
					"type":       evType,
					"data":       data,
				})
			}
		}
		_ = evRows.Close()
		sc.Events = evs
	}
	inRows, err := m.db.Reader().QueryContext(ctx, `
		SELECT turn_id, input_json, context_items_json, composer_doc_json, created_at
		FROM sidechat_user_inputs WHERE sidechat_id = ? ORDER BY id ASC
	`, sc.ID)
	if err == nil {
		var inputs []SideChatUserInput
		for inRows.Next() {
			var turnID, inputJSON, createdAt string
			var ctxJSON, compJSON sql.NullString
			if inRows.Scan(&turnID, &inputJSON, &ctxJSON, &compJSON, &createdAt) == nil {
				var inp any
				_ = json.Unmarshal([]byte(inputJSON), &inp)
				item := SideChatUserInput{TurnID: turnID, Input: inp, CreatedAt: createdAt}
				if ctxJSON.Valid && ctxJSON.String != "" {
					_ = json.Unmarshal([]byte(ctxJSON.String), &item.ContextItems)
				}
				if compJSON.Valid && compJSON.String != "" {
					_ = json.Unmarshal([]byte(compJSON.String), &item.ComposerDocument)
				}
				inputs = append(inputs, item)
			}
		}
		_ = inRows.Close()
		sc.UserInputs = inputs
	}
}

func (m *Manager) getSidechatInternal(ctx context.Context, id string) (sidechatRecord, error) {
	var sc sidechatRecord
	var streamID, cfgJSON sql.NullString
	err := m.db.Reader().QueryRowContext(ctx, `
		SELECT id, parent_session_id, stream_id, resume_ref_id, state, turn_config_json, created_at, updated_at
		FROM sidechat_transients WHERE id = ?
	`, id).Scan(&sc.ID, &sc.ParentSessionID, &streamID, &sc.ResumeRefID, &sc.State, &cfgJSON, &sc.CreatedAt, &sc.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return sidechatRecord{}, ErrNotFound
	}
	if err != nil {
		return sidechatRecord{}, err
	}
	if streamID.Valid {
		v := streamID.String
		sc.StreamID = &v
	}
	if cfgJSON.Valid {
		_ = json.Unmarshal([]byte(cfgJSON.String), &sc.TurnConfig)
	}
	sc.Ordinal = 1
	m.hydrateSidechatDetails(ctx, &sc)
	return sc, nil
}

func (m *Manager) ListSidechats(ctx context.Context, parentSessionID string) ([]SideChatPublicSnapshot, error) {
	rows, err := m.db.Reader().QueryContext(ctx, `
		SELECT id, parent_session_id, stream_id, resume_ref_id, state, turn_config_json, created_at, updated_at
		FROM sidechat_transients WHERE parent_session_id = ? ORDER BY created_at ASC
	`, parentSessionID)
	if err != nil {
		return nil, err
	}
	var records []sidechatRecord
	ord := 0
	for rows.Next() {
		ord++
		var sc sidechatRecord
		var streamID, cfgJSON sql.NullString
		if err := rows.Scan(&sc.ID, &sc.ParentSessionID, &streamID, &sc.ResumeRefID, &sc.State, &cfgJSON, &sc.CreatedAt, &sc.UpdatedAt); err != nil {
			_ = rows.Close()
			return nil, err
		}
		sc.Ordinal = ord
		if streamID.Valid {
			v := streamID.String
			sc.StreamID = &v
		}
		if cfgJSON.Valid {
			_ = json.Unmarshal([]byte(cfgJSON.String), &sc.TurnConfig)
		}
		records = append(records, sc)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	out := make([]SideChatPublicSnapshot, 0, len(records))
	for i := range records {
		m.hydrateSidechatDetails(ctx, &records[i])
		out = append(out, records[i].ToPublicSnapshot())
	}
	return out, nil
}

func (m *Manager) SetSidechatTurnConfig(ctx context.Context, sidechatID, optionID string, value any) (SideChatPublicSnapshot, error) {
	rec, err := m.getSidechatInternal(ctx, sidechatID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}
	if rec.TurnConfig == nil {
		rec.TurnConfig = map[string]any{}
	}
	rec.TurnConfig[optionID] = value
	raw, _ := json.Marshal(rec.TurnConfig)
	_, err = writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
		UPDATE sidechat_transients SET turn_config_json = ?, updated_at = datetime('now') WHERE id = ?
	`, string(raw), sidechatID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}

	updated, err := m.getSidechatInternal(ctx, sidechatID)
	if err != nil {
		return SideChatPublicSnapshot{}, err
	}
	pub := updated.ToPublicSnapshot()
	m.emit("sidechat:updated", updated.ParentSessionID, map[string]any{
		"type":     "sidechat:updated",
		"sidechat": pub,
	})
	return pub, nil
}

// ---- Tasks CRUD (P1-22: @gian/shared isTask DTO + transactional updates) ----

func (m *Manager) CreateTask(ctx context.Context, name string, description *string) (TaskWire, error) {
	if strings.TrimSpace(name) == "" {
		return TaskWire{}, fmt.Errorf("%w: task name is required", ErrInvalidArgument)
	}
	id := uuid.NewString()
	_, err := writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
		INSERT INTO tasks (id, name, description, status) VALUES (?, ?, ?, 'open')
	`, id, name, nullStrPtr(description))
	if err != nil {
		return TaskWire{}, err
	}
	task, err := m.GetTask(ctx, id)
	if err != nil {
		return TaskWire{}, err
	}
	m.emit("task:created", "", map[string]any{"type": "task:created", "task": task})
	return task, nil
}

func (m *Manager) GetTask(ctx context.Context, id string) (TaskWire, error) {
	row := m.db.Reader().QueryRowContext(ctx, `
		SELECT id, name, description, status, pinned, pinned_at, sort_order, created_at, updated_at
		FROM tasks WHERE id = ?
	`, id)
	t, err := scanTaskWire(row)
	if errors.Is(err, sql.ErrNoRows) {
		return TaskWire{}, ErrNotFound
	}
	return t, err
}

func (m *Manager) ListTasks(ctx context.Context) ([]TaskWire, error) {
	rows, err := m.db.Reader().QueryContext(ctx, `
		SELECT id, name, description, status, pinned, pinned_at, sort_order, created_at, updated_at
		FROM tasks ORDER BY pinned DESC, sort_order ASC, created_at DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TaskWire{}
	for rows.Next() {
		t, err := scanTaskWire(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func scanTaskWire(r rowScanner) (TaskWire, error) {
	var t TaskWire
	var desc, pinnedAt sql.NullString
	var pinned, sortOrder int
	if err := r.Scan(&t.ID, &t.Name, &desc, &t.Status, &pinned, &pinnedAt, &sortOrder, &t.CreatedAt, &t.UpdatedAt); err != nil {
		return TaskWire{}, err
	}
	if desc.Valid {
		v := desc.String
		t.Description = &v
	}
	// P2-03: Preserve true persisted pinned_at timestamp instead of synthesizing from updated_at!
	if pinned != 0 && pinnedAt.Valid && pinnedAt.String != "" {
		v := pinnedAt.String
		t.PinnedAt = &v
	}
	so := sortOrder
	t.SortOrder = &so
	return t, nil
}

func (m *Manager) UpdateTask(ctx context.Context, id string, name *string, description **string, status *string, pinned *bool) (TaskWire, error) {
	if status != nil && *status != "open" && *status != "done" && *status != "archived" {
		return TaskWire{}, fmt.Errorf("%w: invalid task status %q", ErrInvalidArgument, *status)
	}
	var updated TaskWire
	err := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		tx, err := m.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		cur, err := scanTaskWire(tx.QueryRowContext(ctx, `
			SELECT id, name, description, status, pinned, pinned_at, sort_order, created_at, updated_at FROM tasks WHERE id = ?
		`, id))
		if errors.Is(err, sql.ErrNoRows) {
			_ = tx.Rollback()
			return ErrNotFound
		}
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if name != nil {
			if strings.TrimSpace(*name) == "" {
				_ = tx.Rollback()
				return fmt.Errorf("%w: task name cannot be empty", ErrInvalidArgument)
			}
			cur.Name = *name
		}
		if description != nil {
			cur.Description = *description
		}
		if status != nil {
			cur.Status = *status
		}
		pinInt := 0
		pinnedAtPtr := cur.PinnedAt
		if cur.PinnedAt != nil {
			pinInt = 1
		}
		if pinned != nil {
			if *pinned {
				pinInt = 1
				if pinnedAtPtr == nil {
					nowStr := time.Now().UTC().Format(time.RFC3339)
					pinnedAtPtr = &nowStr
				}
			} else {
				pinInt = 0
				pinnedAtPtr = nil
			}
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks SET name = ?, description = ?, status = ?, pinned = ?, pinned_at = ?, updated_at = datetime('now')
			WHERE id = ?
		`, cur.Name, nullStrPtr(cur.Description), cur.Status, pinInt, nullStrPtr(pinnedAtPtr), id); err != nil {
			_ = tx.Rollback()
			return err
		}
		updated, err = scanTaskWire(tx.QueryRowContext(ctx, `
			SELECT id, name, description, status, pinned, pinned_at, sort_order, created_at, updated_at FROM tasks WHERE id = ?
		`, id))
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		return tx.Commit()
	}()
	if err != nil {
		return TaskWire{}, err
	}
	m.emit("task:updated", "", map[string]any{"type": "task:updated", "task": updated})
	return updated, nil
}

func (m *Manager) ReorderTasks(ctx context.Context, ids []string) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	tx, err := m.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	for i, id := range ids {
		if _, err := tx.ExecContext(ctx, `UPDATE tasks SET sort_order = ?, updated_at = datetime('now') WHERE id = ?`, i, id); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

func (m *Manager) DeleteTask(ctx context.Context, id string) error {
	res, err := writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `DELETE FROM tasks WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	m.emit("task:deleted", "", map[string]any{"type": "task:deleted", "task_id": id})
	return nil
}

// ---- Menubar Helpers (P1-24: @gian/shared isMenubarPending / isMenubarSnapshot / isMenubarNavigation) ----

func menubarRevisionToken(sessionID string, revision int, reason string) string {
	return fmt.Sprintf("v1:%d:%s", revision, reason)
}

// interactionsShownToOwner lists the requests with an open inbox item.
func (m *Manager) interactionsShownToOwner(ctx context.Context) (map[string]bool, error) {
	rows, err := m.db.Reader().QueryContext(ctx, `
		SELECT substr(id, length('approval:') + 1) FROM inbox_items WHERE status = 'pending' AND id LIKE 'approval:%'
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	shown := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		shown[id] = true
	}
	return shown, rows.Err()
}

// PendingItems returns MenubarTodo items covering pending approvals/questions AND unread done/failed sessions (P1-24).
func (m *Manager) PendingItems(ctx context.Context, limit int) ([]MenubarTodo, int, error) {
	sessions, err := m.db.Sessions().List(ctx, storage.SessionArchiveActive)
	if err != nil {
		return nil, 0, err
	}
	pendingInters, err := m.ListInteractions(ctx, "", true)
	if err != nil {
		return nil, 0, err
	}
	interBySession := map[string]Interaction{}
	for _, inter := range pendingInters {
		if _, exists := interBySession[inter.SessionID]; !exists {
			interBySession[inter.SessionID] = inter
		}
	}

	shown, err := m.interactionsShownToOwner(ctx)
	if err != nil {
		return nil, 0, err
	}

	all := []MenubarTodo{}
	for _, s := range sessions {
		// A quiet session appears only for a pending request shown to the owner.
		if s.QuietForOwner && !shown[interBySession[s.ID].ID] {
			continue
		}
		var reason string
		if inter, hasInter := interBySession[s.ID]; hasInter {
			if inter.Category == "question" {
				reason = "reply"
			} else {
				reason = "approval"
			}
		} else if s.Status == "error" && s.Unread {
			reason = "failed"
		} else if s.Status == "done" && s.Unread {
			reason = "unread"
		} else {
			continue
		}

		title := s.ID
		if s.Name != nil && strings.TrimSpace(*s.Name) != "" {
			title = *s.Name
		}
		if len([]rune(title)) > 120 {
			title = string([]rune(title)[:120])
		}
		var pluginPtr *string
		if p := proxy.CanonicalProviderID(s.Executor); p != "" {
			pluginPtr = &p
		}
		all = append(all, MenubarTodo{
			SessionID: s.ID,
			Revision:  menubarRevisionToken(s.ID, s.Revision, reason),
			Title:     title,
			AgentID:   s.AgentID,
			PluginID:  pluginPtr,
			Reason:    reason,

			interactionID: interBySession[s.ID].ID,
		})
	}
	total := len(all)
	if limit > 0 && len(all) > limit {
		all = all[:limit]
	}
	return all, total, nil
}

// MenubarSnapshot builds the exact @gian/shared isMenubarSnapshot payload reading BOTH
// today and selectedRange inside ONE consistent SQLite read transaction (P1-19, P1-24).
func (m *Manager) MenubarSnapshot(ctx context.Context, mode, period string) (MenubarSnapshot, error) {
	now := time.Now()
	today, selected, err := m.usage.SummaryPair(ctx, mode, period, now)
	if err != nil {
		return MenubarSnapshot{}, err
	}
	return MenubarSnapshot{
		AsOf:          today.AsOf,
		Today:         today,
		SelectedRange: selected,
		Pending:       []MenubarTodo{}, // Legacy guard requires both empty pending fields.
	}, nil
}

// MenubarNavigate validates string revision, rejects non-pending sessions, and NEVER returns
// valid:true with a null or non-positive turn matching packages/host/src/web/routes/menubar.ts:45 (P1-19, P1-24).
func (m *Manager) MenubarNavigate(ctx context.Context, sessionID string, revision string) (map[string]any, error) {
	if sessionID == "" || revision == "" || len(revision) > 256 || strings.ContainsRune(revision, 0) {
		return nil, ErrInvalidArgument
	}
	pending, _, err := m.PendingItems(ctx, 0)
	if err != nil {
		return nil, err
	}
	var matched *MenubarTodo
	for i := range pending {
		if pending[i].SessionID == sessionID && pending[i].Revision == revision {
			matched = &pending[i]
			break
		}
	}
	if matched == nil {
		return map[string]any{"valid": false}, nil
	}

	var latestTurn sql.NullInt64
	_ = m.db.Reader().QueryRowContext(ctx, `SELECT MAX(turn_number) FROM turns WHERE session_id = ?`, sessionID).Scan(&latestTurn)
	if !latestTurn.Valid || latestTurn.Int64 < 1 {
		return map[string]any{"valid": false}, nil
	}
	var interactionID any
	if matched.interactionID != "" {
		interactionID = matched.interactionID
	}
	return map[string]any{
		"valid": true,
		"target": map[string]any{
			"type":           "session",
			"session_id":     sessionID,
			"turn":           int(latestTurn.Int64),
			"interaction_id": interactionID,
		},
	}, nil
}

// ---- Internal Helpers ----

func (m *Manager) getLiveSession(sessionID string) *liveSession {
	m.liveMu.RLock()
	defer m.liveMu.RUnlock()
	return m.live[sessionID]
}

func (m *Manager) takeLiveSession(sessionID string) *liveSession {
	m.liveMu.Lock()
	defer m.liveMu.Unlock()
	ls := m.live[sessionID]
	delete(m.live, sessionID)
	return ls
}

func (m *Manager) emitSessionUpdated(ctx context.Context, s storage.Session) {
	m.emit("session:updated", s.ID, map[string]any{
		"type":    "session:updated",
		"session": m.sessionToWire(ctx, s),
	})
}

func (m *Manager) emitQueueUpdated(sessionID string, rev int, queue []QueueEntry) {
	if queue == nil {
		queue = []QueueEntry{}
	}
	// P2-03: Serialize queue_revision as shared wire string!
	m.emit("queue:updated", sessionID, queueUpdated(sessionID, rev, queue))
}

func queueUpdated(sessionID string, rev int, queue []QueueEntry) map[string]any {
	return map[string]any{
		"type":           "queue:updated",
		"session_id":     sessionID,
		"queue_revision": strconv.Itoa(rev),
		"queue":          queue,
	}
}

func (m *Manager) emitEventRecord(rec EventRecord, provider string) {
	frame := map[string]any{
		"id":         rec.ID,
		"type":       "event",
		"session_id": rec.SessionID,
		"turn":       rec.TurnNumber,
		"call_id":    rec.CallID,
		"event":      rec.Type,
		"ts":         rec.Ts,
		"data":       rec.Data,
		"provider":   provider,
	}
	if rec.Display != nil {
		frame["display"] = rec.Display
	}
	m.emit("event", rec.SessionID, frame)
}

func mapStorageErr(err error) error {
	switch {
	case errors.Is(err, storage.ErrNotFound):
		return ErrNotFound
	case errors.Is(err, storage.ErrConflict):
		return ErrRevisionMismatch
	case errors.Is(err, storage.ErrInvalid):
		return ErrInvalidArgument
	default:
		return err
	}
}

func cloneStringMap(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// resolveSessionWorkspacePath resolves the working directory for a session when spawning or
// recovering a live proxy client. Workspace-backed sessions use their workspace path; workspace-less
// PA bot control sessions use <dataDir>/bots/<botId>/home (created if absent) so the bot agent
// runs inside its own home directory rather than "/".
func (m *Manager) resolveSessionWorkspacePath(ctx context.Context, sess storage.Session) string {
	if sess.WorkspaceID != nil && *sess.WorkspaceID != "" {
		if wsRow, err := m.db.Workspaces().Get(ctx, *sess.WorkspaceID); err == nil && wsRow.Path != "" {
			return wsRow.Path
		}
	}
	if m.dataDir != "" {
		botID := ""
		if sess.CreatedByActorID != nil && strings.HasPrefix(*sess.CreatedByActorID, "bot:") {
			botID = strings.TrimSpace(strings.TrimPrefix(*sess.CreatedByActorID, "bot:"))
		}
		if botID == "" && sess.ID != "" {
			_ = m.db.Reader().QueryRowContext(ctx,
				`SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL LIMIT 1`,
				sess.ID,
			).Scan(&botID)
		}
		if botID != "" && !strings.ContainsAny(botID, `/\`) && !strings.Contains(botID, "..") {
			botHome := filepath.Join(m.dataDir, "bots", botID, "home")
			if err := os.MkdirAll(botHome, 0o700); err == nil {
				return botHome
			}
		}
	}
	return "/"
}
