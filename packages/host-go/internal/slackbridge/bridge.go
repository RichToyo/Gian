package slackbridge

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// ValidationError marks caller input validation errors (mapped to HTTP 400).
type ValidationError struct {
	Message string
}

func (e *ValidationError) Error() string { return e.Message }

// NotFoundError marks missing resource errors (mapped to HTTP 404).
type NotFoundError struct {
	Message string
}

func (e *NotFoundError) Error() string { return e.Message }

// VerificationError marks failed live Slack verification on PUT /bots/{botId} (mapped to HTTP 422).
type VerificationError struct {
	Result BotTestResult
}

func (e *VerificationError) Error() string {
	return "slack credential verification failed"
}

// ManagerOptions configures an embedded local Slack Bridge Manager.
type ManagerOptions struct {
	DataDir         string
	StorePath       string // Optional override (e.g. ":memory:" for tests)
	Host            HostAdapter
	Secrets         *SecretStore            // Optional override (for tests)
	KeyVault        im.KeyVault             // Optional KeyVault override (for tests)
	SlackAPIBaseURL string                  // Optional override (for mock Slack API tests)
	HTTPClient      *http.Client            // Optional HTTP client override
	OnStatusChange  func(StatusChangeEvent)                                     // Optional live status event callback (bus/WS)
	OnOwnerReaction func(ctx context.Context, messageID, emoji string, added bool) // Optional owner reaction feedback callback
	Logger          *slog.Logger
}

type liveConnStatus struct {
	state       ConnectionState
	lastError   string
	errorCode   string
	connectedAt string
}

type botAppRuntime struct {
	cfg    BotAppConfig
	client *SlackClient

	mu          sync.Mutex
	status      liveConnStatus
	dmError     string
	dmErrorCode string
	cancel      context.CancelFunc
	done        chan struct{}
}

func (ba *botAppRuntime) config() BotAppConfig {
	ba.mu.Lock()
	defer ba.mu.Unlock()
	return ba.cfg
}

// Manager owns the embedded Local Gian Host Direct-to-Slack Bridge lifecycle,
// configuration, secret storage, per-bot Socket Mode runners, and bidirectional sync engine.
type Manager struct {
	host           HostAdapter
	store          *Store
	secrets        *SecretStore
	apiBaseURL     string
	httpClient     *http.Client
	onStatusChange  func(StatusChangeEvent)
	onOwnerReaction func(ctx context.Context, messageID, emoji string, added bool)
	logger          *slog.Logger

	mu               sync.RWMutex
	cfg              BridgeConfig
	tokens           TokenBundle
	primary          *SlackClient
	primaryBotUserID string
	primaryBotID     string
	primaryStatus    liveConnStatus
	profiles         profileQueue
	audit            PrimaryAudit
	warnings         []ManagementWarning
	primaryCancel    context.CancelFunc
	primaryDone      chan struct{}

	botAppsMu       sync.RWMutex
	botAppsByBotID  map[string]*botAppRuntime // keyed by local PA bot ID
	botAppsByGianID map[string]*botAppRuntime // keyed by "bot_<id>"
	botAppsByUserID map[string]*botAppRuntime // keyed by Slack bot user ID (U...)
	botAppsBySlkBot map[string]*botAppRuntime // keyed by Slack bot ID (B...)
	botAppsByDMChan map[string]*botAppRuntime // keyed by Slack native DM channel ID (D...)

	bindingMu   sync.Mutex
	chanLocksMu sync.Mutex
	chanLocks   map[string]*sync.Mutex

	invitedMu   sync.Mutex
	invitedBots map[string]bool

	slackDedupMu sync.Mutex
	slackDedup   map[string]time.Time

	thinkingMu      sync.Mutex
	thinkingActive  map[thinkingKey]*thinkingEntry
	latestOwnerMsgs map[ownerMsgScopeKey]ownerSlackMsg
	convMetaCache   map[string]convMetaCacheEntry
	thinkingTTL     time.Duration
	thinkingGen     uint64

	clock      deliveryClock
	outboundMu sync.Mutex
	outbound   *outboundRun // of the current or last run
	// undeliveredMu guards the record of messages that never reached Slack.
	undeliveredMu sync.Mutex

	writeMu     sync.Mutex
	syncCh      chan struct{}
	workspace   workspaceState
	lifecycleMu sync.Mutex
	rootCtx     context.Context
	runCancel   context.CancelFunc
	runWG       sync.WaitGroup
	running     bool
	closed      bool
}

// NewManager initializes the embedded Slack bridge manager, opening its dedicated SQLite
// mapping database and encrypted SecretStore without starting any network connections yet.
func NewManager(opts ManagerOptions) (*Manager, error) {
	if opts.Host == nil {
		return nil, errors.New("slackbridge: HostAdapter is required")
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	storePath := strings.TrimSpace(opts.StorePath)
	if storePath == "" {
		if strings.TrimSpace(opts.DataDir) == "" {
			return nil, errors.New("slackbridge: DataDir or StorePath is required")
		}
		storePath = filepath.Join(opts.DataDir, "slack-bridge.db")
	}
	st, err := OpenStore(storePath)
	if err != nil {
		return nil, err
	}

	secrets := opts.Secrets
	if secrets == nil {
		dataDir := strings.TrimSpace(opts.DataDir)
		if dataDir == "" {
			dataDir = filepath.Dir(storePath)
		}
		secrets, err = NewSecretStore(SecretStoreOptions{
			DataDir:  dataDir,
			Keychain: opts.KeyVault,
		})
		if err != nil {
			_ = st.Close()
			return nil, err
		}
	}

	apiBase := strings.TrimRight(strings.TrimSpace(opts.SlackAPIBaseURL), "/")
	if apiBase == "" {
		apiBase = DefaultSlackAPIBaseURL
	}
	httpClient := opts.HTTPClient
	if httpClient == nil {
		httpClient = newSlackHTTPClient()
	}

	cfg, err := st.LoadConfig()
	if err != nil {
		_ = st.Close()
		return nil, err
	}
	tokens, err := secrets.Load()
	if err != nil {
		logger.Warn("slackbridge: failed to load sealed tokens on startup; starting with empty token bundle", "error", SanitizeError(err))
		tokens = TokenBundle{Bots: make(map[string]BotTokens)}
	}
	bindings, err := st.ListBotBindings()
	if err != nil {
		_ = st.Close()
		return nil, err
	}

	m := &Manager{
		host:            opts.Host,
		clock:           systemClock{},
		syncCh:          make(chan struct{}, 1),
		store:           st,
		secrets:         secrets,
		apiBaseURL:      apiBase,
		httpClient:      httpClient,
		onStatusChange:  opts.OnStatusChange,
		onOwnerReaction: opts.OnOwnerReaction,
		logger:          logger,
		cfg:             cfg,
		tokens:          tokens,
		primary:         NewSlackClient(apiBase, tokens.PrimaryBotToken, tokens.PrimaryAppToken, tokens.PrimaryUserToken, httpClient),
		primaryStatus:   liveConnStatus{state: ConnStateUnconfigured},
		botAppsByBotID:  make(map[string]*botAppRuntime),
		botAppsByGianID: make(map[string]*botAppRuntime),
		botAppsByUserID: make(map[string]*botAppRuntime),
		botAppsBySlkBot: make(map[string]*botAppRuntime),
		botAppsByDMChan: make(map[string]*botAppRuntime),
		chanLocks:       make(map[string]*sync.Mutex),
		invitedBots:     make(map[string]bool),
		slackDedup:      make(map[string]time.Time),
		thinkingActive:  make(map[thinkingKey]*thinkingEntry),
		latestOwnerMsgs: make(map[ownerMsgScopeKey]ownerSlackMsg),
		convMetaCache:   make(map[string]convMetaCacheEntry),
		thinkingTTL:     DefaultThinkingTTL,
	}
	if m.primary.HasBotToken() && m.primary.HasAppToken() {
		m.primaryStatus.state = ConnStateStopped
	}

	seenApps := map[string]bool{}
	for _, b := range bindings {
		id := strings.ToUpper(b.SlackAppID)
		if id != "" && seenApps[id] {
			m.logger.Warn("duplicate Slack app binding; assign distinct apps to each bot", "bot_id", b.BotID)
		}
		seenApps[id] = true
		bt := tokens.Bots[b.BotID]
		appCfg := BotAppConfig{
			BotID:            b.BotID,
			GianMemberID:     b.GianMemberID,
			DisplayName:      b.DisplayName,
			SlackAppID:       b.SlackAppID,
			SlackBotUserID:   b.SlackBotUserID,
			SlackBotID:       b.SlackBotID,
			SlackDMChannelID: b.SlackDMChannelID,
			SlackBotToken:    bt.BotToken,
			SlackAppToken:    bt.AppToken,
		}
		state := ConnStateUnconfigured
		if appCfg.SlackAppToken != "" {
			state = ConnStateStopped
		}
		rt := &botAppRuntime{
			cfg:    appCfg,
			client: NewSlackClient(apiBase, appCfg.SlackBotToken, appCfg.SlackAppToken, "", httpClient),
			status: liveConnStatus{state: state},
		}
		m.botAppsByBotID[b.BotID] = rt
	}
	m.rebuildBotAppIndexesLocked()
	return m, nil
}

// Store returns the underlying SQLite mapping store (primarily for tests).
func (m *Manager) Store() *Store { return m.store }

// Start attaches rootCtx to the manager and starts background bridge loops if enabled.
// It returns immediately and never blocks gian-host startup.
func (m *Manager) Start(ctx context.Context) {
	m.lifecycleMu.Lock()
	if m.closed {
		m.lifecycleMu.Unlock()
		return
	}
	m.rootCtx = ctx
	m.mu.RLock()
	enabled := m.cfg.Enabled
	m.mu.RUnlock()
	if enabled && !m.running {
		m.startLocked()
	}
	m.lifecycleMu.Unlock()
}

// Close gracefully stops all Socket Mode streams, local event loops, thinking timers,
// and closes the SQLite mapping store.
func (m *Manager) Close(ctx context.Context) error {
	m.lifecycleMu.Lock()
	if m.closed {
		m.lifecycleMu.Unlock()
		return nil
	}
	m.closed = true
	m.stopLocked(ctx)
	m.lifecycleMu.Unlock()

	m.profiles.close()
	m.stopAllThinkingTimers()
	if m.store != nil {
		return m.store.Close()
	}
	return nil
}

func (m *Manager) startLocked() {
	if m.running || m.closed || m.rootCtx == nil {
		return
	}
	runCtx, cancel := context.WithCancel(m.rootCtx)
	// A persisted cursor can predate a disabled interval. Only provision
	// channels from the current run, even when catching up missed events.
	var startSeq int64
	if lc := m.host.LocalClient(); lc != nil {
		var err error
		startSeq, err = lc.LatestSeq(runCtx, m.host.LocalCompanyID())
		if err != nil {
			startSeq = -1
			m.logger.Warn("slackbridge local event boundary unavailable", "error", SanitizeError(err))
		}
	}
	m.runCancel = cancel
	m.running = true

	// 1. Bootstrap bot metadata & channel mappings asynchronously so host startup is never blocked.
	m.runWG.Add(1)
	go func() {
		defer m.runWG.Done()
		initCtx, initCancel := context.WithTimeout(runCtx, 20*time.Second)
		defer initCancel()
		m.initBotApps(initCtx)
		if err := m.EnsureChannels(initCtx); err != nil && runCtx.Err() == nil {
			m.logger.Warn("slackbridge initial channel ensure failed", "error", SanitizeError(err))
		}
		initCancel()
		m.runWorkspaceSync(runCtx)
	}()

	// 2. Local IM V2 event stream (strictly local SQLite plane).
	m.runWG.Add(1)
	go func() {
		defer m.runWG.Done()
		m.runLocalIMLoop(runCtx, startSeq)
	}()

	// 3. Local host bot receipt / working-status stream.
	m.runWG.Add(1)
	go func() {
		defer m.runWG.Done()
		m.runReceiptLoop(runCtx)
	}()

	// 4. Optional primary Socket Mode stream (only if primary bot+app tokens are configured).
	m.startPrimaryRunnerLocked(runCtx)

	// 5. Independent Socket Mode stream per configured local bot.
	m.botAppsMu.RLock()
	apps := make([]*botAppRuntime, 0, len(m.botAppsByBotID))
	for _, ba := range m.botAppsByBotID {
		apps = append(apps, ba)
	}
	m.botAppsMu.RUnlock()
	for _, ba := range apps {
		m.startBotRunner(runCtx, ba)
	}

	m.mu.RLock()
	enabled := m.cfg.Enabled
	m.mu.RUnlock()
	m.emitStatusChangeAsync("bridge", "", liveConnStatus{}, true, enabled)
}

func (m *Manager) stopLocked(waitCtx context.Context) {
	if !m.running {
		return
	}
	cancel := m.runCancel
	m.runCancel = nil
	m.running = false
	if cancel != nil {
		cancel()
	}

	m.stopPrimaryRunner()
	m.botAppsMu.RLock()
	apps := make([]*botAppRuntime, 0, len(m.botAppsByBotID))
	for _, ba := range m.botAppsByBotID {
		apps = append(apps, ba)
	}
	m.botAppsMu.RUnlock()
	for _, ba := range apps {
		m.stopBotRunner(ba)
	}

	done := make(chan struct{})
	go func() {
		m.runWG.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-waitCtx.Done():
	}

	m.mu.RLock()
	enabled := m.cfg.Enabled
	m.mu.RUnlock()
	m.emitStatusChangeAsync("bridge", "", liveConnStatus{}, false, enabled)
}

func (m *Manager) emitStatusChange(target, botID string, st liveConnStatus, running, enabled bool) {
	if m.onStatusChange == nil {
		return
	}
	m.onStatusChange(StatusChangeEvent{
		Type:            EventTopicStatus,
		Target:          target,
		BotID:           botID,
		ConnectionState: st.state,
		LastError:       st.lastError,
		ErrorCode:       st.errorCode,
		ConnectedAt:     st.connectedAt,
		Running:         running,
		Enabled:         enabled,
	})
}

func (m *Manager) emitStatusChangeAsync(target, botID string, st liveConnStatus, running, enabled bool) {
	if m.onStatusChange == nil {
		return
	}
	go m.emitStatusChange(target, botID, st, running, enabled)
}

func (m *Manager) startPrimaryRunnerLocked(parentCtx context.Context) {
	m.mu.Lock()
	primary := m.primary
	enabled := m.cfg.Enabled
	if !primary.HasBotToken() || !primary.HasAppToken() {
		changed := m.primaryStatus.state != ConnStateUnconfigured
		m.primaryStatus = liveConnStatus{state: ConnStateUnconfigured}
		m.mu.Unlock()
		if changed {
			m.emitStatusChangeAsync("primary", "", liveConnStatus{state: ConnStateUnconfigured}, true, enabled)
		}
		return
	}
	if m.primaryCancel != nil {
		m.primaryCancel()
	}
	pCtx, pCancel := context.WithCancel(parentCtx)
	pDone := make(chan struct{})
	m.primaryCancel = pCancel
	m.primaryDone = pDone
	m.primaryStatus = liveConnStatus{state: ConnStateConnecting}
	m.mu.Unlock()
	m.emitStatusChangeAsync("primary", "", liveConnStatus{state: ConnStateConnecting}, true, enabled)

	go func() {
		defer close(pDone)
		runner := NewSocketModeRunner("slack-primary", primary, m.logger, m.receiveInbound, func(st ConnectionState, lastErr string, errCode string) {
			m.mu.Lock()
			prev := m.primaryStatus
			m.primaryStatus.state = st
			m.primaryStatus.lastError = lastErr
			m.primaryStatus.errorCode = errCode
			if st == ConnStateConnected {
				m.primaryStatus.connectedAt = time.Now().UTC().Format(time.RFC3339)
			}
			next := m.primaryStatus
			enabledNow := m.cfg.Enabled
			m.mu.Unlock()
			if st == ConnStateConnected && prev.state != st {
				m.requestCatchUp()
				m.retryOffline()
			}
			if prev.state != next.state || prev.lastError != next.lastError || prev.errorCode != next.errorCode {
				runningNow := pCtx.Err() == nil
				m.emitStatusChange("primary", "", next, runningNow, enabledNow)
			}
		})
		runner.admit = m.store.admitInbound
		_ = runner.Run(pCtx)
	}()
}

func (m *Manager) stopPrimaryRunner() {
	m.mu.Lock()
	cancel := m.primaryCancel
	done := m.primaryDone
	m.primaryCancel = nil
	m.primaryDone = nil
	prev := m.primaryStatus
	if m.primary.HasBotToken() && m.primary.HasAppToken() {
		m.primaryStatus.state = ConnStateStopped
		m.primaryStatus.lastError = ""
		m.primaryStatus.errorCode = ""
	} else {
		m.primaryStatus = liveConnStatus{state: ConnStateUnconfigured}
	}
	next := m.primaryStatus
	enabledNow := m.cfg.Enabled
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
	if prev.state != next.state {
		m.emitStatusChangeAsync("primary", "", next, false, enabledNow)
	}
}

func (m *Manager) startBotRunner(parentCtx context.Context, ba *botAppRuntime) {
	m.mu.RLock()
	enabledNow := m.cfg.Enabled
	m.mu.RUnlock()
	if ba == nil || ba.client == nil || !ba.client.HasAppToken() {
		if ba != nil {
			ba.mu.Lock()
			prev := ba.status
			ba.status = liveConnStatus{state: ConnStateUnconfigured}
			botID := ba.cfg.BotID
			ba.mu.Unlock()
			if prev.state != ConnStateUnconfigured {
				m.emitStatusChangeAsync("bot", botID, liveConnStatus{state: ConnStateUnconfigured}, true, enabledNow)
			}
		}
		return
	}
	ba.mu.Lock()
	if ba.cancel != nil {
		ba.cancel()
	}
	bCtx, bCancel := context.WithCancel(parentCtx)
	bDone := make(chan struct{})
	ba.cancel = bCancel
	ba.done = bDone
	ba.status = liveConnStatus{state: ConnStateConnecting}
	botID := ba.cfg.BotID
	label := "slack-bot:" + botID
	client := ba.client
	ba.mu.Unlock()
	m.emitStatusChangeAsync("bot", botID, liveConnStatus{state: ConnStateConnecting}, true, enabledNow)

	go func() {
		defer close(bDone)
		runner := NewSocketModeRunner(label, client, m.logger, m.receiveInbound, func(st ConnectionState, lastErr string, errCode string) {
			ba.mu.Lock()
			prev := ba.status
			ba.status.state = st
			ba.status.lastError = lastErr
			ba.status.errorCode = errCode
			if st == ConnStateConnected {
				ba.status.connectedAt = time.Now().UTC().Format(time.RFC3339)
			}
			next := ba.status
			ba.mu.Unlock()
			if st == ConnStateConnected && prev.state != st {
				m.requestCatchUp()
				m.retryOffline()
			}
			if prev.state != next.state || prev.lastError != next.lastError || prev.errorCode != next.errorCode {
				m.mu.RLock()
				en := m.cfg.Enabled
				m.mu.RUnlock()
				rn := bCtx.Err() == nil
				m.emitStatusChange("bot", botID, next, rn, en)
			}
		})
		runner.admit = func(ctx context.Context, eventID string, ev SlackEvent) error {
			if ev.User == "" && (ev.Type == "channel_left" || ev.Type == "group_left") {
				ev.User = ba.config().SlackBotUserID
			}
			return m.store.admitInbound(ctx, eventID, ev)
		}
		_ = runner.Run(bCtx)
	}()
}

func (m *Manager) stopBotRunner(ba *botAppRuntime) {
	if ba == nil {
		return
	}
	ba.mu.Lock()
	cancel := ba.cancel
	done := ba.done
	ba.cancel = nil
	ba.done = nil
	prev := ba.status
	botID := ba.cfg.BotID
	if ba.client != nil && ba.client.HasAppToken() {
		ba.status.state = ConnStateStopped
		ba.status.lastError = ""
		ba.status.errorCode = ""
	} else {
		ba.status = liveConnStatus{state: ConnStateUnconfigured}
	}
	next := ba.status
	ba.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
	if prev.state != next.state {
		m.mu.RLock()
		en := m.cfg.Enabled
		m.mu.RUnlock()
		m.emitStatusChangeAsync("bot", botID, next, false, en)
	}
}

// --- Configuration, Bot Bindings, Verification & Status APIs ---

// Status returns a 100% redacted live snapshot for GET /api/slack-bridge/status.
func (m *Manager) Status(ctx context.Context) BridgeStatus {
	m.lifecycleMu.Lock()
	running := m.running
	m.lifecycleMu.Unlock()

	m.mu.RLock()
	cfg := m.cfg
	toks := cloneTokenBundle(m.tokens)
	pUserID := m.primaryBotUserID
	pBotID := m.primaryBotID
	pStatus := m.primaryStatus
	audit, warnings := m.audit, slices.Clone(m.warnings)
	var warning *ManagementWarning
	if len(warnings) != 0 {
		warning = &warnings[0]
	}
	m.mu.RUnlock()

	primaryConfigured := toks.PrimaryBotToken != "" && toks.PrimaryAppToken != ""
	pConnState := pStatus.state
	if !primaryConfigured {
		pConnState = ConnStateUnconfigured
	} else if !running && (pConnState == "" || pConnState == ConnStateConnecting || pConnState == ConnStateConnected) {
		pConnState = ConnStateStopped
	}

	// Build bot status list merging all local PA bots with any stored bindings.
	localBots := m.host.ListLocalBots()
	localByID := make(map[string]LocalBotInfo, len(localBots))
	for _, lb := range localBots {
		localByID[lb.ID] = lb
	}

	channelMaps, _ := m.store.ListChannelMaps()
	gianBySlack := make(map[string]string, len(channelMaps))
	for _, cm := range channelMaps {
		gianBySlack[cm.SlackChannelID] = cm.GianConvID
	}

	seenBots := make(map[string]struct{})
	botsOut := make([]BotStatus, 0, len(localBots))

	buildBotStatus := func(botID string, lb *LocalBotInfo, ba *botAppRuntime) BotStatus {
		memberID := "bot_" + botID
		displayName := botID
		handle := ""
		if lb != nil {
			if lb.MemberID != "" {
				memberID = lb.MemberID
			}
			if lb.DisplayName != "" {
				displayName = lb.DisplayName
			}
			handle = lb.Handle
		}
		bt := toks.Bots[botID]
		st := BotStatus{
			BotID:           botID,
			MemberID:        memberID,
			DisplayName:     displayName,
			Handle:          handle,
			BotTokenSet:     bt.BotToken != "",
			BotTokenMasked:  RedactToken(bt.BotToken),
			AppTokenSet:     bt.AppToken != "",
			AppTokenMasked:  RedactToken(bt.AppToken),
			ConnectionState: ConnStateUnconfigured,
		}
		if ba != nil {
			ba.mu.Lock()
			bCfg := ba.cfg
			bLive := ba.status
			dmErr := ba.dmError
			dmErrCode := ba.dmErrorCode
			ba.mu.Unlock()
			st.SlackAppID = bCfg.SlackAppID
			st.SlackBotUserID = bCfg.SlackBotUserID
			st.SlackBotID = bCfg.SlackBotID
			st.DMChannelID = bCfg.SlackDMChannelID
			if st.DMChannelID == "" {
				st.DMError = dmErr
				st.DMErrorCode = dmErrCode
			}
			if st.DMChannelID != "" {
				st.GianConvID = gianBySlack[st.DMChannelID]
			}
			if st.DisplayName == botID && bCfg.DisplayName != "" {
				st.DisplayName = bCfg.DisplayName
			}
			st.Configured = st.AppTokenSet && (st.BotTokenSet || toks.PrimaryBotToken != "")
			if st.Configured {
				if running {
					st.ConnectionState = bLive.state
				} else {
					st.ConnectionState = ConnStateStopped
				}
				st.LastError = bLive.lastError
				st.ErrorCode = bLive.errorCode
				st.ConnectedAt = bLive.connectedAt
			}
		}
		return st
	}

	m.botAppsMu.RLock()
	for _, lb := range localBots {
		seenBots[lb.ID] = struct{}{}
		lbCopy := lb
		botsOut = append(botsOut, buildBotStatus(lb.ID, &lbCopy, m.botAppsByBotID[lb.ID]))
	}
	for botID, ba := range m.botAppsByBotID {
		if _, ok := seenBots[botID]; ok {
			continue
		}
		seenBots[botID] = struct{}{}
		botsOut = append(botsOut, buildBotStatus(botID, nil, ba))
	}
	m.botAppsMu.RUnlock()

	sort.Slice(botsOut, func(i, j int) bool {
		return botsOut[i].BotID < botsOut[j].BotID
	})

	// Build local channel mapping list and unmapped local channel picker list.
	convMeta := make(map[string]c.Conversation)
	convsListed := false
	if lc := m.host.LocalClient(); lc != nil {
		if convs, err := lc.ListConversations(ctx, m.host.LocalCompanyID()); err == nil {
			convsListed = true
			for _, conv := range convs {
				convMeta[conv.ID] = conv
			}
		}
	}
	mappedGian := make(map[string]bool, len(channelMaps))
	localMaps := make([]LocalChannelMappingStatus, 0, len(channelMaps))
	for _, cm := range channelMaps {
		mappedGian[cm.GianConvID] = true
		item := LocalChannelMappingStatus{
			GianConvID:     cm.GianConvID,
			SlackChannelID: cm.SlackChannelID,
		}
		if conv, ok := convMeta[cm.GianConvID]; ok {
			item.Name = conv.Name
			item.Kind = string(conv.Kind)
		}
		localMaps = append(localMaps, item)
	}
	unmappedChannels := make([]LocalChannelInfo, 0)
	for _, conv := range convMeta {
		if conv.Archived || conv.Kind == c.DM || mappedGian[conv.ID] {
			continue
		}
		unmappedChannels = append(unmappedChannels, LocalChannelInfo{
			GianConvID: conv.ID,
			Name:       conv.Name,
			Kind:       string(conv.Kind),
		})
	}
	sort.Slice(unmappedChannels, func(i, j int) bool {
		if unmappedChannels[i].Name != unmappedChannels[j].Name {
			return unmappedChannels[i].Name < unmappedChannels[j].Name
		}
		return unmappedChannels[i].GianConvID < unmappedChannels[j].GianConvID
	})

	syncing, lastSync, code := m.syncStatus()
	replies, moreReplies, lostCode := m.undeliveredStatus(convMeta, convsListed, botsOut)
	if code == "" {
		code = lostCode
	}
	return BridgeStatus{
		Syncing: syncing, LastSyncAt: lastSync,
		PrimaryAudit:          audit.status(toks),
		ManagementWarning:     warning,
		ManagementWarnings:    warnings,
		HasUserToken:          toks.PrimaryUserToken != "",
		HasConfigurationToken: toks.ConfigurationToken != "",
		HasRefreshToken:       toks.RefreshToken != "",
		SyncErrorCode:         code,
		UndeliveredReplies:    replies,
		UndeliveredMore:       moreReplies,
		Enabled:               cfg.Enabled,
		Running:               running,
		OwnerSlackUserID:      cfg.OwnerSlackUserID,
		ThinkingEmoji:         NormalizeThinkingEmoji(cfg.ThinkingEmoji),
		DoneEmoji:             NormalizeDoneEmoji(cfg.DoneEmoji),
		AutoChannels:          cfg.AutoChannels,
		SecretBackend:         m.secrets.Backend(),
		PrimaryApp: PrimaryAppStatus{
			Configured:      primaryConfigured,
			BotTokenSet:     toks.PrimaryBotToken != "",
			BotTokenMasked:  RedactToken(toks.PrimaryBotToken),
			AppTokenSet:     toks.PrimaryAppToken != "",
			AppTokenMasked:  RedactToken(toks.PrimaryAppToken),
			SlackBotUserID:  pUserID,
			SlackBotID:      pBotID,
			ConnectionState: pConnState,
			LastError:       pStatus.lastError,
			ErrorCode:       pStatus.errorCode,
			ConnectedAt:     pStatus.connectedAt,
		},
		Bots:                  botsOut,
		LocalChannelMappings:  localMaps,
		UnmappedLocalChannels: unmappedChannels,
	}
}

// UpdateConfig validates, persists, and live-reloads global bridge configuration and optional primary tokens.
func (m *Manager) UpdateConfig(ctx context.Context, req ConfigUpdateRequest) (BridgeStatus, error) {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	return m.updateConfigLocked(ctx, req)
}

func (m *Manager) updateConfigLocked(ctx context.Context, req ConfigUpdateRequest) (BridgeStatus, error) {
	if req.UserToken != nil {
		if req.PrimaryUserToken != nil {
			return BridgeStatus{}, &ValidationError{Message: "send only userToken"}
		}
		req.PrimaryUserToken = req.UserToken
	}
	if req.OwnerSlackUserID != nil {
		if err := ValidateOwnerSlackUserID(*req.OwnerSlackUserID); err != nil {
			return BridgeStatus{}, err
		}
	}
	if req.PrimaryBotToken != nil {
		if err := validateOptionalTokenPrefix("primaryBotToken", *req.PrimaryBotToken, "xoxb-"); err != nil {
			return BridgeStatus{}, err
		}
	}
	if req.PrimaryAppToken != nil {
		if err := validateOptionalTokenPrefix("primaryAppToken", *req.PrimaryAppToken, "xapp-"); err != nil {
			return BridgeStatus{}, err
		}
	}
	if req.PrimaryUserToken != nil {
		if err := validateOptionalTokenPrefix("primaryUserToken", *req.PrimaryUserToken, "xoxp-"); err != nil {
			return BridgeStatus{}, err
		}
	}

	m.mu.RLock()
	prevOwnerID := m.cfg.OwnerSlackUserID
	nextCfg := m.cfg
	nextCfg.ChannelMap = copyStringMap(m.cfg.ChannelMap)
	m.mu.RUnlock()

	if req.Enabled != nil {
		nextCfg.Enabled = *req.Enabled
	}
	if req.OwnerSlackUserID != nil {
		nextCfg.OwnerSlackUserID = strings.TrimSpace(*req.OwnerSlackUserID)
	}
	ownerChanged := nextCfg.OwnerSlackUserID != prevOwnerID
	if req.ThinkingEmoji != nil {
		nextCfg.ThinkingEmoji = NormalizeThinkingEmoji(*req.ThinkingEmoji)
	}
	if req.DoneEmoji != nil {
		nextCfg.DoneEmoji = NormalizeDoneEmoji(*req.DoneEmoji)
	}
	if req.AutoChannels != nil {
		nextCfg.AutoChannels = *req.AutoChannels
	}
	if req.ChannelMap != nil {
		cleaned := make(map[string]string, len(req.ChannelMap))
		for k, v := range req.ChannelMap {
			gk := strings.TrimSpace(k)
			sv := strings.TrimSpace(v)
			if gk != "" && sv != "" {
				cleaned[gk] = sv
			}
		}
		nextCfg.ChannelMap = cleaned
	}

	var pair appTokens
	if req.ConfigurationToken != nil || req.RefreshToken != nil {
		if req.ConfigurationToken == nil || req.RefreshToken == nil {
			return BridgeStatus{}, &ValidationError{Message: "supply both configurationToken and refreshToken"}
		}
		pair = appTokens{Configuration: strings.TrimSpace(*req.ConfigurationToken), Refresh: strings.TrimSpace(*req.RefreshToken)}
		if !pair.valid() {
			return BridgeStatus{}, &ValidationError{Message: "invalid Slack configuration token pair"}
		}
	}
	tokensChanged := req.ConfigurationToken != nil || req.PrimaryBotToken != nil || req.PrimaryAppToken != nil || req.PrimaryUserToken != nil
	var nextTokens TokenBundle
	if tokensChanged {
		var err error
		nextTokens, err = m.secrets.Update(func(b *TokenBundle) error {
			if req.ConfigurationToken != nil {
				b.ConfigurationToken, b.RefreshToken = pair.Configuration, pair.Refresh
				b.ConfigExpiresAt, b.ConfigRotatedAt, b.ConfigTeamID = 0, 0, ""
			}
			oldBot, oldUser := b.PrimaryBotToken, b.PrimaryUserToken
			if req.PrimaryBotToken != nil {
				b.PrimaryBotToken = strings.TrimSpace(*req.PrimaryBotToken)
			}
			if req.PrimaryAppToken != nil {
				b.PrimaryAppToken = strings.TrimSpace(*req.PrimaryAppToken)
			}
			if req.PrimaryUserToken != nil {
				b.PrimaryUserToken = strings.TrimSpace(*req.PrimaryUserToken)
			}
			b.replaceGrants(oldBot, oldUser)
			return nil
		})
		if err != nil {
			return BridgeStatus{}, err
		}
	}

	m.bindingMu.Lock()
	err := func() error {
		defer m.bindingMu.Unlock()
		if err := m.store.SaveConfig(nextCfg); err != nil {
			return err
		}
		if req.ChannelMap != nil {
			// channelMap is the authoritative full map of non-DM local channel mappings:
			// delete any non-DM channel_map row that was omitted or set to "".
			protectedDMGian, protectedDMSlack := m.protectedDMMappings(ctx)
			existingMaps, err := m.store.ListChannelMaps()
			if err != nil {
				return err
			}
			for _, cm := range existingMaps {
				if protectedDMGian[cm.GianConvID] || protectedDMSlack[cm.SlackChannelID] {
					continue
				}
				if _, keep := nextCfg.ChannelMap[cm.GianConvID]; !keep {
					if err := m.store.DeleteChannelMapByGianConv(cm.GianConvID); err != nil {
						return err
					}
				}
			}
			for gianID, slackID := range nextCfg.ChannelMap {
				if err := m.store.SetChannelMap(gianID, slackID); err != nil {
					return err
				}
			}
		}

		m.mu.Lock()
		m.cfg = nextCfg
		if tokensChanged {
			m.tokens = nextTokens
			if req.ConfigurationToken != nil || req.PrimaryAppToken != nil {
				m.audit = PrimaryAudit{}
			}
			m.primary = NewSlackClient(m.apiBaseURL, nextTokens.PrimaryBotToken, nextTokens.PrimaryAppToken, nextTokens.PrimaryUserToken, m.httpClient)
			m.primaryBotUserID = ""
			m.primaryBotID = ""
		}
		m.mu.Unlock()

		return nil
	}()
	if err != nil {
		return BridgeStatus{}, err
	}
	// Apply live start / stop / primary reload / owner DM re-resolution.
	m.lifecycleMu.Lock()
	if !m.closed && m.rootCtx != nil {
		if nextCfg.Enabled && !m.running {
			m.startLocked()
		} else if !nextCfg.Enabled && m.running {
			stopCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			m.stopLocked(stopCtx)
			cancel()
		} else if nextCfg.Enabled && m.running {
			if tokensChanged {
				m.stopPrimaryRunner()
				m.startPrimaryRunnerLocked(m.rootCtx)
			}
			if ownerChanged && nextCfg.OwnerSlackUserID != "" {
				ownerID := nextCfg.OwnerSlackUserID
				runCtx := m.rootCtx
				m.runWG.Add(1)
				go func() {
					defer m.runWG.Done()
					resolveCtx, cancel := context.WithTimeout(runCtx, 20*time.Second)
					defer cancel()
					m.reResolveBotDMs(resolveCtx, ownerID)
				}()
			}
		}
	}
	m.lifecycleMu.Unlock()

	return m.Status(ctx), nil
}

// DeleteChannelMapping removes a single non-DM local channel mapping from SQLite and config.
func (m *Manager) DeleteChannelMapping(ctx context.Context, gianConvID string) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	m.bindingMu.Lock()
	defer m.bindingMu.Unlock()
	gianConvID = strings.TrimSpace(gianConvID)
	if gianConvID == "" {
		return &ValidationError{Message: "gianConvId is required"}
	}
	protectedDMGian, protectedDMSlack := m.protectedDMMappings(ctx)
	if protectedDMGian[gianConvID] {
		return &ValidationError{Message: "DM channel mappings are managed by bot bindings; unbind the bot to remove its DM mapping"}
	}
	if slackID, ok, err := m.store.SlackChannelForGian(gianConvID); err == nil && ok && protectedDMSlack[slackID] {
		return &ValidationError{Message: "DM channel mappings are managed by bot bindings; unbind the bot to remove its DM mapping"}
	}

	if err := m.store.DeleteChannelMapByGianConv(gianConvID); err != nil {
		return err
	}

	m.mu.Lock()
	nextCfg := m.cfg
	nextCfg.ChannelMap = copyStringMap(m.cfg.ChannelMap)
	delete(nextCfg.ChannelMap, gianConvID)
	m.cfg = nextCfg
	m.mu.Unlock()

	return m.store.SaveConfig(nextCfg)
}

func (m *Manager) protectedDMMappings(ctx context.Context) (map[string]bool, map[string]bool) {
	dmGian := make(map[string]bool)
	dmSlack := make(map[string]bool)

	m.botAppsMu.RLock()
	for _, ba := range m.botAppsByBotID {
		ba.mu.Lock()
		if ba.cfg.SlackDMChannelID != "" {
			dmSlack[ba.cfg.SlackDMChannelID] = true
		}
		ba.mu.Unlock()
	}
	m.botAppsMu.RUnlock()

	if lc := m.host.LocalClient(); lc != nil {
		if convs, err := lc.ListConversations(ctx, m.host.LocalCompanyID()); err == nil {
			for _, conv := range convs {
				if conv.Kind == c.DM {
					dmGian[conv.ID] = true
				}
			}
		}
	}
	return dmGian, dmSlack
}

// UpsertBot binds or updates a local Gian bot to its dedicated native Slack App,
// optionally verifying live Slack API connectivity before persisting, and hot-reloads
// that bot's Socket Mode stream if the bridge is running.
func (m *Manager) UpsertBot(ctx context.Context, botID string, req BotUpsertRequest) (BotStatus, *BotTestResult, error) {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	return m.upsertBotLocked(ctx, botID, req, nil)
}

func (m *Manager) upsertBotLocked(ctx context.Context, botID string, req BotUpsertRequest, preflight func(BotTestResult) error) (BotStatus, *BotTestResult, error) {
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return BotStatus{}, nil, &ValidationError{Message: "botId is required"}
	}
	lb, exists := m.host.LookupLocalBot(botID)
	if !exists {
		return BotStatus{}, nil, &NotFoundError{Message: fmt.Sprintf("local bot %q not found", botID)}
	}
	botID = lb.ID

	if req.BotToken != nil {
		if err := validateOptionalTokenPrefix("botToken", *req.BotToken, "xoxb-"); err != nil {
			return BotStatus{}, nil, err
		}
	}
	if req.AppToken != nil {
		if err := validateOptionalTokenPrefix("appToken", *req.AppToken, "xapp-"); err != nil {
			return BotStatus{}, nil, err
		}
	}

	existingBinding, _, err := m.store.GetBotBinding(botID)
	if err != nil {
		return BotStatus{}, nil, err
	}
	m.mu.RLock()
	existingToks := m.tokens.Bots[botID]
	ownerSlackUserID := m.cfg.OwnerSlackUserID
	m.mu.RUnlock()

	botToken := existingToks.BotToken
	if req.BotToken != nil {
		botToken = strings.TrimSpace(*req.BotToken)
	}
	appToken := existingToks.AppToken
	if req.AppToken != nil {
		appToken = strings.TrimSpace(*req.AppToken)
	}
	if botToken == "" && !m.primaryClient().HasBotToken() {
		return BotStatus{}, nil, &ValidationError{Message: "botToken or a configured primary bot is required"}
	}
	if appToken == "" {
		return BotStatus{}, nil, &ValidationError{Message: "appToken is required"}
	}

	slackAppID := existingBinding.SlackAppID
	if req.SlackAppID != nil {
		slackAppID = strings.TrimSpace(*req.SlackAppID)
	}
	if id := appIDFromToken(appToken); id != "" && slackAppID == "" {
		slackAppID = id
	}
	if botToken == "" && (slackAppID == "" || slackAppID != appIDFromToken(appToken) || slackAppID == appIDFromToken(m.primaryClient().appToken)) {
		return BotStatus{}, nil, &ValidationError{Message: "a dedicated app token with a matching app ID is required"}
	}
	if slackAppID != "" && !appIDPattern.MatchString(slackAppID) {
		return BotStatus{}, nil, &ValidationError{Message: "invalid slackAppId"}
	}
	for _, other := range m.botAppConfigs() {
		if other.BotID != botID && ((slackAppID != "" && strings.EqualFold(other.SlackAppID, slackAppID)) || other.SlackAppToken == appToken) {
			return BotStatus{}, nil, &ValidationError{Message: "duplicate Slack app: each bot needs a distinct app and Socket Mode token"}
		}
	}
	dmChannelID := existingBinding.SlackDMChannelID
	if req.DMChannelID != nil {
		dmChannelID = strings.TrimSpace(*req.DMChannelID)
	}
	slackBotUserID := existingBinding.SlackBotUserID
	slackBotID := existingBinding.SlackBotID
	if (botToken != existingToks.BotToken && existingToks.BotToken != "") || (botToken == "" && slackAppID != existingBinding.SlackAppID) {
		slackBotUserID, slackBotID = "", ""
		if req.DMChannelID == nil {
			dmChannelID = ""
		}
	}

	var verifyRes *BotTestResult
	if req.Verify {
		res := m.verifyCredentials(ctx, botID, botToken, appToken, ownerSlackUserID)
		verifyRes = &res
		if !res.OK {
			return BotStatus{}, verifyRes, &VerificationError{Result: res}
		}
		if preflight != nil {
			if err := preflight(res); err != nil {
				return BotStatus{}, nil, err
			}
		}
		if res.SlackBotUserID != "" {
			slackBotUserID = res.SlackBotUserID
		}
		if res.SlackBotID != "" {
			slackBotID = res.SlackBotID
		}
		if req.DMChannelID == nil && res.DMChannelID != "" {
			dmChannelID = res.DMChannelID
		}
	}

	// Store tokens strictly in SecretStore (NEVER SQLite).
	nextTokens, err := m.secrets.Update(func(b *TokenBundle) error {
		b.Bots[botID] = BotTokens{
			BotToken: botToken,
			AppToken: appToken,
		}
		return nil
	})
	if err != nil {
		return BotStatus{}, verifyRes, err
	}

	binding := BotBinding{
		BotID:            botID,
		GianMemberID:     "bot_" + botID,
		DisplayName:      lb.DisplayName,
		SlackAppID:       slackAppID,
		SlackBotUserID:   slackBotUserID,
		SlackBotID:       slackBotID,
		SlackDMChannelID: dmChannelID,
	}
	if err := m.store.UpsertBotBinding(binding); err != nil {
		return BotStatus{}, verifyRes, err
	}

	// If DM channel changed (e.g., ownerSlackUserId changed and re-resolved), clear stale mapping.
	if existingBinding.SlackDMChannelID != "" && existingBinding.SlackDMChannelID != dmChannelID {
		_ = m.store.DeleteChannelMapBySlackChannel(existingBinding.SlackDMChannelID)
	}
	// Map local DM conversation to Slack native DM channel immediately if known.
	if dmChannelID != "" {
		if conv, dmErr := m.host.OpenLocalDM(ctx, botID); dmErr == nil && conv.ID != "" {
			_ = m.store.SetChannelMap(conv.ID, dmChannelID)
		}
	}

	// Stop previous runner for this bot, install updated runtime, and hot-reload if running.
	newRT := &botAppRuntime{
		cfg: BotAppConfig{
			BotID:            binding.BotID,
			GianMemberID:     binding.GianMemberID,
			DisplayName:      binding.DisplayName,
			SlackAppID:       binding.SlackAppID,
			SlackBotUserID:   binding.SlackBotUserID,
			SlackBotID:       binding.SlackBotID,
			SlackDMChannelID: binding.SlackDMChannelID,
			SlackBotToken:    botToken,
			SlackAppToken:    appToken,
		},
		client: NewSlackClient(m.apiBaseURL, botToken, appToken, "", m.httpClient),
		status: liveConnStatus{state: ConnStateStopped},
	}

	m.mu.Lock()
	m.tokens = nextTokens
	m.mu.Unlock()

	m.botAppsMu.Lock()
	oldRT := m.botAppsByBotID[botID]
	m.botAppsByBotID[botID] = newRT
	m.rebuildBotAppIndexesLocked()
	m.botAppsMu.Unlock()
	if botToken == "" {
		m.workspace.Lock()
		m.workspace.expires = time.Time{}
		m.workspace.Unlock()
	}

	if oldRT != nil {
		m.stopBotRunner(oldRT)
	}

	m.lifecycleMu.Lock()
	if m.running && !m.closed && m.rootCtx != nil {
		m.startBotRunner(m.rootCtx, newRT)
		m.requestSync()
	}
	m.lifecycleMu.Unlock()

	// Find updated redacted BotStatus.
	st := m.Status(ctx)
	for _, bs := range st.Bots {
		if bs.BotID == botID {
			return bs, verifyRes, nil
		}
	}
	return BotStatus{BotID: botID}, verifyRes, nil
}

// DeleteBot unbinds a local Gian bot from Slack, stops its Socket Mode stream,
// purges its tokens from SecretStore, and removes its binding from SQLite.
func (m *Manager) DeleteBot(ctx context.Context, botID string) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	return m.deleteBotLocked(ctx, botID)
}

func (m *Manager) deleteBotLocked(ctx context.Context, botID string) error {
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return &ValidationError{Message: "botId is required"}
	}
	if lb, ok := m.host.LookupLocalBot(botID); ok {
		botID = lb.ID
	}

	m.botAppsMu.Lock()
	oldRT := m.botAppsByBotID[botID]
	delete(m.botAppsByBotID, botID)
	m.rebuildBotAppIndexesLocked()
	m.botAppsMu.Unlock()

	if oldRT != nil {
		m.stopBotRunner(oldRT)
		oldRT.mu.Lock()
		dm := oldRT.cfg.SlackDMChannelID
		oldRT.mu.Unlock()
		if dm != "" {
			_ = m.store.DeleteChannelMapBySlackChannel(dm)
		}
	}

	nextTokens, err := m.secrets.Update(func(b *TokenBundle) error {
		delete(b.Bots, botID)
		return nil
	})
	if err != nil {
		return err
	}
	m.mu.Lock()
	m.tokens = nextTokens
	enabledNow := m.cfg.Enabled
	m.mu.Unlock()

	m.requestSync()
	if err := m.store.DeleteBotBinding(botID); err != nil {
		return err
	}
	// Direct retries from the Slack settings page also resolve bot deletion.
	m.managementResult("bot.delete", botID, nil)
	m.managementResult("bot.profile", botID, nil)
	m.managementResult("apps.manifest.update", botID, nil)
	m.lifecycleMu.Lock()
	runningNow := m.running
	m.lifecycleMu.Unlock()
	m.emitStatusChangeAsync("bot", botID, liveConnStatus{state: ConnStateUnconfigured}, runningNow, enabledNow)
	return nil
}

// TestBot runs live Slack API connectivity verification (auth.test, apps.connections.open,
// and optional conversations.open) for a configured bot without leaking tokens or WSS URLs.
func (m *Manager) TestBot(ctx context.Context, botID string, req BotTestRequest) (BotTestResult, error) {
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return BotTestResult{}, &ValidationError{Message: "botId is required"}
	}
	if strings.TrimSpace(req.OwnerSlackUserID) != "" {
		if err := ValidateOwnerSlackUserID(req.OwnerSlackUserID); err != nil {
			return BotTestResult{}, err
		}
	}
	if lb, ok := m.host.LookupLocalBot(botID); ok {
		botID = lb.ID
	}

	m.mu.RLock()
	storedToks := m.tokens.Bots[botID]
	ownerID := m.cfg.OwnerSlackUserID
	m.mu.RUnlock()

	botToken := strings.TrimSpace(req.BotToken)
	if botToken == "" {
		botToken = storedToks.BotToken
	}
	appToken := strings.TrimSpace(req.AppToken)
	if appToken == "" {
		appToken = storedToks.AppToken
	}
	if strings.TrimSpace(req.OwnerSlackUserID) != "" {
		ownerID = strings.TrimSpace(req.OwnerSlackUserID)
	}
	if botToken == "" && appToken == "" {
		return BotTestResult{}, &NotFoundError{Message: fmt.Sprintf("slack credentials not configured for bot %q", botID)}
	}
	if botToken != "" {
		if err := validateOptionalTokenPrefix("botToken", botToken, "xoxb-"); err != nil {
			return BotTestResult{}, err
		}
	}
	if appToken != "" {
		if err := validateOptionalTokenPrefix("appToken", appToken, "xapp-"); err != nil {
			return BotTestResult{}, err
		}
	}
	return m.verifyCredentials(ctx, botID, botToken, appToken, ownerID), nil
}

// TestPrimary runs live Slack API connectivity verification (auth.test, apps.connections.open,
// and optional user-token auth.test) for the shared/primary Slack App without leaking secrets or WSS URLs.
func (m *Manager) TestPrimary(ctx context.Context, req PrimaryTestRequest) (PrimaryTestResult, error) {
	m.mu.RLock()
	storedBot := m.tokens.PrimaryBotToken
	storedApp := m.tokens.PrimaryAppToken
	storedUser := m.tokens.PrimaryUserToken
	pending := m.tokens.PrimaryReinstall
	m.mu.RUnlock()

	botToken := strings.TrimSpace(req.BotToken)
	if botToken == "" {
		botToken = storedBot
	}
	appToken := strings.TrimSpace(req.AppToken)
	if appToken == "" {
		appToken = storedApp
	}
	userToken := strings.TrimSpace(req.UserToken)
	if userToken == "" {
		userToken = storedUser
	}
	if botToken == "" && appToken == "" && userToken == "" {
		return PrimaryTestResult{}, &NotFoundError{Message: "primary slack app credentials not configured"}
	}
	if botToken != "" {
		if err := validateOptionalTokenPrefix("botToken", botToken, "xoxb-"); err != nil {
			return PrimaryTestResult{}, err
		}
	}
	if appToken != "" {
		if err := validateOptionalTokenPrefix("appToken", appToken, "xapp-"); err != nil {
			return PrimaryTestResult{}, err
		}
	}
	if userToken != "" {
		if err := validateOptionalTokenPrefix("userToken", userToken, "xoxp-"); err != nil {
			return PrimaryTestResult{}, err
		}
	}

	res := PrimaryTestResult{}
	client := NewSlackClient(m.apiBaseURL, botToken, appToken, userToken, m.httpClient)

	auth, authErr := client.AuthTest(ctx)
	if authErr != nil {
		res.AuthTest = VerificationStepResult{OK: false, Error: SanitizeError(authErr), ErrorCode: ClassifyErrorCode(authErr)}
	} else {
		res.AuthTest = VerificationStepResult{OK: true}
		res.Team = auth.Team
		res.TeamID = auth.TeamID
		res.BotUser = auth.User
		res.SlackBotUserID = strings.TrimSpace(auth.UserID)
		res.SlackBotID = strings.TrimSpace(auth.BotID)
	}

	if _, smErr := client.OpenSocketModeConnection(ctx); smErr != nil {
		res.SocketMode = VerificationStepResult{OK: false, Error: SanitizeError(smErr), ErrorCode: ClassifyErrorCode(smErr)}
	} else {
		res.SocketMode = VerificationStepResult{OK: true}
	}

	var userAuth SlackAuthTest
	if userToken == "" {
		res.UserAuth = VerificationStepResult{OK: true, Skipped: true}
	} else if uAuth, uErr := client.UserAuthTest(ctx); uErr != nil {
		res.UserAuth = VerificationStepResult{OK: false, Error: SanitizeError(uErr), ErrorCode: ClassifyErrorCode(uErr)}
	} else {
		res.UserAuth = VerificationStepResult{OK: true}
		userAuth = uAuth
		res.UserDisplay = uAuth.User
		res.UserID = strings.TrimSpace(uAuth.UserID)
	}

	res.OK = res.AuthTest.OK && res.SocketMode.OK && (res.UserAuth.OK || res.UserAuth.Skipped)
	if res.OK && pending.forApp(appIDFromToken(storedApp)) && botToken == storedBot && appToken == storedApp && userToken == storedUser {
		if err := m.confirmReinstall(pending, auth, userAuth, &res); err != nil {
			return PrimaryTestResult{}, err
		}
	}
	return res, nil
}

// GenerateManifest produces a ready-to-paste Slack App Manifest for a local Gian bot.
func (m *Manager) GenerateManifest(botID string) (ManifestResponse, error) {
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return ManifestResponse{}, &ValidationError{Message: "botId is required"}
	}
	lb, ok := m.host.LookupLocalBot(botID)
	if !ok {
		return ManifestResponse{}, &NotFoundError{Message: fmt.Sprintf("local bot %q not found", botID)}
	}
	return GenerateBotManifest(lb)
}

// GeneratePrimaryManifest produces a ready-to-paste Slack App Manifest for the shared/primary app.
func (m *Manager) GeneratePrimaryManifest() (ManifestResponse, error) {
	return GeneratePrimaryManifest()
}

func (m *Manager) verifyCredentials(ctx context.Context, botID, botToken, appToken, ownerSlackUserID string) BotTestResult {
	res := BotTestResult{BotID: botID}
	client := NewSlackClient(m.apiBaseURL, botToken, appToken, "", m.httpClient)

	auth, authErr := client.AuthTest(ctx)
	if authErr != nil {
		res.AuthTest = VerificationStepResult{OK: false, Error: SanitizeError(authErr), ErrorCode: ClassifyErrorCode(authErr)}
	} else {
		res.AuthTest = VerificationStepResult{OK: true}
		res.Team = auth.Team
		res.TeamID = auth.TeamID
		res.BotUser = auth.User
		res.SlackBotUserID = strings.TrimSpace(auth.UserID)
		res.SlackBotID = strings.TrimSpace(auth.BotID)
	}

	if _, smErr := client.OpenSocketModeConnection(ctx); smErr != nil {
		res.SocketMode = VerificationStepResult{OK: false, Error: SanitizeError(smErr), ErrorCode: ClassifyErrorCode(smErr)}
	} else {
		// Deliberately discard the WSS URL so it is never exposed in API responses or logs.
		res.SocketMode = VerificationStepResult{OK: true}
	}

	if botToken == "" && m.primaryClient().HasBotToken() {
		res.AuthTest = VerificationStepResult{OK: true, Skipped: true}
		ownerSlackUserID = ""
	}
	if strings.TrimSpace(ownerSlackUserID) == "" {
		res.DMOpen = VerificationStepResult{OK: true, Skipped: true}
	} else if !res.AuthTest.OK {
		res.DMOpen = VerificationStepResult{OK: false, Skipped: true, Error: "skipped because auth.test failed", ErrorCode: ErrCodeAuthFailed}
	} else {
		dmID, dmErr := client.OpenDMConversation(ctx, ownerSlackUserID)
		if dmErr != nil {
			res.DMOpen = VerificationStepResult{OK: false, Error: SanitizeError(dmErr), ErrorCode: ClassifyErrorCode(dmErr)}
		} else {
			res.DMOpen = VerificationStepResult{OK: true}
			res.DMChannelID = dmID
		}
	}

	res.OK = res.AuthTest.OK && res.SocketMode.OK && (res.DMOpen.OK || res.DMOpen.Skipped)
	return res
}

func validateOptionalTokenPrefix(field, val, prefix string) error {
	v := strings.TrimSpace(val)
	if v == "" {
		return nil
	}
	if !strings.HasPrefix(v, prefix) {
		return &ValidationError{Message: fmt.Sprintf("%s must start with %q", field, prefix)}
	}
	return nil
}

func copyStringMap(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// --- Internal Helpers & Bot Indexing ---

func (m *Manager) primaryClient() *SlackClient {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.primary
}

func (m *Manager) ownerSlackUserID() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.cfg.OwnerSlackUserID
}

func (m *Manager) channelLock(slackChannelID string) *sync.Mutex {
	m.chanLocksMu.Lock()
	defer m.chanLocksMu.Unlock()
	mu, ok := m.chanLocks[slackChannelID]
	if !ok {
		mu = &sync.Mutex{}
		m.chanLocks[slackChannelID] = mu
	}
	return mu
}

func (m *Manager) canonicalLocalBotMemberID(idOrMemberID string) string {
	if lb, ok := m.host.LookupLocalBot(idOrMemberID); ok {
		return "bot_" + lb.ID
	}
	return idOrMemberID
}

func (m *Manager) rebuildBotAppIndexesLocked() {
	m.botAppsByGianID = make(map[string]*botAppRuntime, len(m.botAppsByBotID))
	m.botAppsByUserID = make(map[string]*botAppRuntime, len(m.botAppsByBotID))
	m.botAppsBySlkBot = make(map[string]*botAppRuntime, len(m.botAppsByBotID))
	m.botAppsByDMChan = make(map[string]*botAppRuntime, len(m.botAppsByBotID))
	for _, ba := range m.botAppsByBotID {
		ba.mu.Lock()
		cfg := ba.cfg
		ba.mu.Unlock()
		if cfg.GianMemberID != "" {
			m.botAppsByGianID[cfg.GianMemberID] = ba
		}
		if cfg.SlackBotUserID != "" {
			m.botAppsByUserID[cfg.SlackBotUserID] = ba
		}
		if cfg.SlackBotID != "" {
			m.botAppsBySlkBot[cfg.SlackBotID] = ba
		}
		if cfg.SlackDMChannelID != "" {
			m.botAppsByDMChan[cfg.SlackDMChannelID] = ba
		}
	}
}

func (m *Manager) botAppByMemberOrBotID(id string) *botAppRuntime {
	if id == "" {
		return nil
	}
	m.botAppsMu.RLock()
	defer m.botAppsMu.RUnlock()
	if ba, ok := m.botAppsByGianID[id]; ok {
		return ba
	}
	if ba, ok := m.botAppsByBotID[id]; ok {
		return ba
	}
	if trimmed, had := strings.CutPrefix(id, "bot_"); had {
		if ba, ok := m.botAppsByBotID[trimmed]; ok {
			return ba
		}
	}
	return nil
}

func (m *Manager) botAppByDMChannel(slackChannelID string) *botAppRuntime {
	if slackChannelID == "" {
		return nil
	}
	m.botAppsMu.RLock()
	defer m.botAppsMu.RUnlock()
	return m.botAppsByDMChan[slackChannelID]
}

func (m *Manager) botAppConfigs() []BotAppConfig {
	m.botAppsMu.RLock()
	defer m.botAppsMu.RUnlock()
	out := make([]BotAppConfig, 0, len(m.botAppsByBotID))
	for _, ba := range m.botAppsByBotID {
		ba.mu.Lock()
		out = append(out, ba.cfg)
		ba.mu.Unlock()
	}
	return out
}

func (m *Manager) allMembers() []MemberProfile {
	bots := m.host.ListLocalBots()
	out := make([]MemberProfile, 0, len(bots)+1)
	owner := m.host.OwnerProfile()
	if owner.ID != "" {
		out = append(out, owner)
	}
	for _, lb := range bots {
		out = append(out, MemberProfile{
			ID:          "bot_" + lb.ID,
			Kind:        c.Bot,
			Handle:      lb.Handle,
			DisplayName: lb.DisplayName,
			AvatarURL:   lb.AvatarURL,
		})
	}
	return out
}

func (m *Manager) resolveMember(memberID string) (MemberProfile, bool) {
	owner := m.host.OwnerProfile()
	if memberID == owner.ID || memberID == m.host.LocalOwner().ID {
		return owner, true
	}
	if lb, ok := m.host.LookupLocalBot(memberID); ok {
		return MemberProfile{
			ID:          "bot_" + lb.ID,
			Kind:        c.Bot,
			Handle:      lb.Handle,
			DisplayName: lb.DisplayName,
			AvatarURL:   lb.AvatarURL,
		}, true
	}
	return MemberProfile{}, false
}

func (m *Manager) isOwnBotSender(userID, botID string) bool {
	if botID != "" {
		return true
	}
	if userID == "" {
		return false
	}
	m.mu.RLock()
	pUserID := m.primaryBotUserID
	m.mu.RUnlock()
	if pUserID != "" && userID == pUserID {
		return true
	}
	m.botAppsMu.RLock()
	defer m.botAppsMu.RUnlock()
	_, ok := m.botAppsByUserID[userID]
	return ok
}

func (m *Manager) clientAndUseUserForTokenKind(tokenKind string) (*SlackClient, bool) {
	primary := m.primaryClient()
	if tokenKind == TokenKindUser {
		return primary, true
	}
	if strings.HasPrefix(tokenKind, TokenKindBotAppPrefix) {
		memberID := strings.TrimPrefix(tokenKind, TokenKindBotAppPrefix)
		if ba := m.botAppByMemberOrBotID(memberID); ba != nil && ba.client != nil {
			return ba.client, false
		}
	}
	return primary, false
}

func (m *Manager) ensureBotInvited(ctx context.Context, slackChannelID, botUserID string) {
	// A receipt or delayed post must never undo a confirmed leave.
	if cid, ok, _ := m.store.GianConvForSlack(slackChannelID); ok {
		for _, app := range m.botAppConfigs() {
			if app.SlackBotUserID == botUserID {
				if v, _, _ := m.store.GetSyncState(membershipKey(cid, slackChannelID, app.GianMemberID)); v == "out" {
					return
				}
			}
		}
	}
	client, _ := m.channelClient(slackChannelID)
	m.inviteUser(ctx, client, slackChannelID, botUserID)
}

func (m *Manager) inviteUser(ctx context.Context, client *SlackClient, slackChannelID, botUserID string) bool {
	if slackChannelID == "" || botUserID == "" || !client.HasBotToken() {
		return false
	}
	key := slackChannelID + ":" + botUserID
	m.invitedMu.Lock()
	already := m.invitedBots[key]
	m.invitedMu.Unlock()
	if already {
		return true
	}
	err := client.InviteToConversation(ctx, slackChannelID, botUserID)
	if m.managementResult("conversations.invite", slackChannelID, err) != "" {
		return false
	}
	m.invitedMu.Lock()
	m.invitedBots[key] = true
	m.invitedMu.Unlock()
	return true
}

func (m *Manager) claimSlackEvent(key string) bool {
	if key == "" {
		return true
	}
	now := time.Now()
	const ttl = 10 * time.Minute
	m.slackDedupMu.Lock()
	defer m.slackDedupMu.Unlock()
	if len(m.slackDedup) > 4096 {
		for k, ts := range m.slackDedup {
			if now.Sub(ts) > ttl {
				delete(m.slackDedup, k)
			}
		}
	}
	if ts, ok := m.slackDedup[key]; ok && now.Sub(ts) < ttl {
		return false
	}
	m.slackDedup[key] = now
	return true
}

func (m *Manager) releaseSlackEvent(key string) {
	if key == "" {
		return
	}
	m.slackDedupMu.Lock()
	delete(m.slackDedup, key)
	m.slackDedupMu.Unlock()
}

// --- Bot Init & Channel Mapping ---

func (m *Manager) initBotApps(ctx context.Context) {
	if primary := m.primaryClient(); primary.HasBotToken() {
		if auth, err := primary.AuthTest(ctx); err == nil {
			m.mu.Lock()
			m.primaryBotUserID = strings.TrimSpace(auth.UserID)
			m.primaryBotID = strings.TrimSpace(auth.BotID)
			m.mu.Unlock()
		}
	}

	ownerSlackID := m.ownerSlackUserID()

	m.botAppsMu.RLock()
	apps := make([]*botAppRuntime, 0, len(m.botAppsByBotID))
	for _, ba := range m.botAppsByBotID {
		apps = append(apps, ba)
	}
	m.botAppsMu.RUnlock()

	for _, ba := range apps {
		ba.mu.Lock()
		cfg := ba.cfg
		client := ba.client
		ba.mu.Unlock()
		if !client.HasBotToken() {
			continue
		}

		changed := false
		if cfg.SlackBotUserID == "" || cfg.SlackBotID == "" {
			if auth, err := client.AuthTest(ctx); err == nil {
				if cfg.SlackBotUserID == "" && strings.TrimSpace(auth.UserID) != "" {
					cfg.SlackBotUserID = strings.TrimSpace(auth.UserID)
					changed = true
				}
				if cfg.SlackBotID == "" && strings.TrimSpace(auth.BotID) != "" {
					cfg.SlackBotID = strings.TrimSpace(auth.BotID)
					changed = true
				}
			} else {
				m.logger.Warn("slack auth.test failed for local bot", "bot_id", cfg.BotID, "error", SanitizeError(err))
			}
		}

		if cfg.SlackDMChannelID == "" && ownerSlackID != "" {
			if opened, err := client.OpenDMConversation(ctx, ownerSlackID); err == nil && opened != "" {
				cfg.SlackDMChannelID = opened
				changed = true
				ba.mu.Lock()
				ba.dmError = ""
				ba.dmErrorCode = ""
				ba.mu.Unlock()
			} else if err != nil {
				ba.mu.Lock()
				ba.dmError = SanitizeError(err)
				ba.dmErrorCode = ClassifyErrorCode(err)
				ba.mu.Unlock()
				m.logger.Warn("slack conversations.open failed for local bot", "bot_id", cfg.BotID, "error", SanitizeError(err))
			}
		}

		if changed {
			m.botAppsMu.Lock()
			if m.botAppsByBotID[cfg.BotID] != ba {
				m.botAppsMu.Unlock()
				continue
			}
			ba.mu.Lock()
			ba.cfg = cfg
			ba.mu.Unlock()
			m.rebuildBotAppIndexesLocked()
			m.botAppsMu.Unlock()
			_ = m.store.UpsertBotBinding(BotBinding{
				BotID:            cfg.BotID,
				GianMemberID:     cfg.GianMemberID,
				DisplayName:      cfg.DisplayName,
				SlackAppID:       cfg.SlackAppID,
				SlackBotUserID:   cfg.SlackBotUserID,
				SlackBotID:       cfg.SlackBotID,
				SlackDMChannelID: cfg.SlackDMChannelID,
			})
		}
	}
}

// reResolveBotDMs re-runs conversations.open for every configured bot when ownerSlackUserId changes.
func (m *Manager) reResolveBotDMs(ctx context.Context, ownerSlackID string) {
	ownerSlackID = strings.TrimSpace(ownerSlackID)
	if ownerSlackID == "" {
		return
	}
	m.botAppsMu.RLock()
	apps := make([]*botAppRuntime, 0, len(m.botAppsByBotID))
	for _, ba := range m.botAppsByBotID {
		apps = append(apps, ba)
	}
	m.botAppsMu.RUnlock()

	for _, ba := range apps {
		ba.mu.Lock()
		cfg := ba.cfg
		client := ba.client
		ba.mu.Unlock()
		if !client.HasBotToken() {
			continue
		}
		opened, err := client.OpenDMConversation(ctx, ownerSlackID)
		if err != nil {
			ba.mu.Lock()
			ba.dmError = SanitizeError(err)
			ba.dmErrorCode = ClassifyErrorCode(err)
			ba.mu.Unlock()
			m.logger.Warn("slack conversations.open failed while re-resolving owner DM", "bot_id", cfg.BotID, "error", SanitizeError(err))
			continue
		}
		if opened == "" {
			continue
		}
		oldDM := cfg.SlackDMChannelID
		cfg.SlackDMChannelID = opened
		ba.mu.Lock()
		ba.cfg = cfg
		ba.dmError = ""
		ba.dmErrorCode = ""
		ba.mu.Unlock()

		if oldDM != "" && oldDM != opened {
			_ = m.store.DeleteChannelMapBySlackChannel(oldDM)
		}
		m.botAppsMu.Lock()
		m.rebuildBotAppIndexesLocked()
		m.botAppsMu.Unlock()
		_ = m.store.UpsertBotBinding(BotBinding{
			BotID:            cfg.BotID,
			GianMemberID:     cfg.GianMemberID,
			DisplayName:      cfg.DisplayName,
			SlackAppID:       cfg.SlackAppID,
			SlackBotUserID:   cfg.SlackBotUserID,
			SlackBotID:       cfg.SlackBotID,
			SlackDMChannelID: cfg.SlackDMChannelID,
		})
		if conv, dmErr := m.host.OpenLocalDM(ctx, cfg.BotID); dmErr == nil && conv.ID != "" {
			_ = m.store.SetChannelMap(conv.ID, opened)
		}
	}
}

// EnsureChannels persists explicit local channel mappings, binds local bot DMs to their
// native Slack DM channels (D...), and optionally auto-creates private Slack channels for
// local-only Gian channels when autoChannels is enabled and a primary Slack bot token is set.
func (m *Manager) EnsureChannels(ctx context.Context) error {
	m.bindingMu.Lock()
	m.mu.RLock()
	cfg := m.cfg
	m.mu.RUnlock()

	for gianID, slackID := range cfg.ChannelMap {
		if err := m.store.SetChannelMap(gianID, slackID); err != nil {
			m.bindingMu.Unlock()
			return fmt.Errorf("persist channel map %s=%s: %w", gianID, slackID, err)
		}
	}
	m.bindingMu.Unlock()

	lc := m.host.LocalClient()
	if lc == nil {
		return nil
	}
	convs, err := lc.ListConversations(ctx, m.host.LocalCompanyID())
	if err != nil {
		return fmt.Errorf("list local gian conversations: %w", err)
	}

	primary := m.primaryClient()

	for _, conv := range convs {
		if conv.Archived {
			continue
		}
		if conv.Kind == c.DM {
			if err := m.bindLocalDM(ctx, conv.ID); err != nil {
				return err
			}
		} else if cfg.AutoChannels && primary.HasBotToken() && conv.Kind == c.Channel {
			m.createPrivateChannel(ctx, conv, primary)
		}
	}
	return nil
}

func (m *Manager) bindLocalDM(ctx context.Context, id string) error {
	if app := m.botAppByMemberOrBotID(m.dmPeerBotID(ctx, id)); app != nil {
		if dm := app.config().SlackDMChannelID; dm != "" {
			return m.store.SetChannelMap(id, dm)
		}
	}
	return nil
}

const maxSlackChannelNameRunes = 80

// sanitizeSlackChannelName produces a deterministic Slack-compatible channel name
// preserving lowercase Unicode letters (internationalized Slack channel names)
// alongside ASCII digits and underscores, converting spaces/punctuation/emojis to
// collapsed hyphens, and clamping safely by rune count to Slack's 80-character limit.
func sanitizeSlackChannelName(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	var sb strings.Builder
	runeCount := 0
	lastDash := false
	hasAlnum := false
	for _, r := range raw {
		switch {
		case unicode.IsLetter(r) || (r >= '0' && r <= '9'):
			sb.WriteRune(r)
			runeCount++
			lastDash = false
			hasAlnum = true
		case r == '_':
			sb.WriteRune(r)
			runeCount++
			lastDash = false
		default:
			if runeCount > 0 && !lastDash {
				sb.WriteByte('-')
				runeCount++
				lastDash = true
			}
		}
		if runeCount >= maxSlackChannelNameRunes {
			break
		}
	}
	if !hasAlnum {
		return ""
	}
	return strings.Trim(sb.String(), "-")
}

// sanitizeASCIISlackChannelName builds a strictly ASCII fallback slug for workspaces
// or names where Slack rejects a Unicode channel name with invalid_name*.
func sanitizeASCIISlackChannelName(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	var sb strings.Builder
	lastDash := false
	hasAlnum := false
	for _, r := range raw {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			sb.WriteRune(r)
			lastDash = false
			hasAlnum = true
		case r == '_':
			sb.WriteRune(r)
			lastDash = false
		default:
			if sb.Len() > 0 && !lastDash {
				sb.WriteByte('-')
				lastDash = true
			}
		}
		if sb.Len() >= maxSlackChannelNameRunes {
			break
		}
	}
	if !hasAlnum {
		return ""
	}
	return strings.Trim(sb.String(), "-")
}

// slackChannelNameWithSuffix appends a deterministic collision suffix while clamping
// the base cleanly by rune count (never slicing mid-UTF-8 rune).
func slackChannelNameWithSuffix(name, suffix string) string {
	maxBase := maxSlackChannelNameRunes - utf8.RuneCountInString(suffix)
	if maxBase < 1 {
		return clampRunes("gian"+suffix, maxSlackChannelNameRunes)
	}
	base := strings.TrimRight(clampRunes(name, maxBase), "-")
	if base == "" {
		base = "gian"
	}
	return base + suffix
}

// --- Background Loops: Local IM V2 + Host Receipts ---

func (m *Manager) runReceiptLoop(ctx context.Context) {
	ch, unsub := m.host.SubscribeReceipts(128)
	if unsub != nil {
		defer unsub()
	}
	if ch == nil {
		return
	}
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-ch:
			if !ok {
				return
			}
			m.HandleWorkingStatus(ctx, ev)
		}
	}
}

// --- Gian-IM (Local SQLite) -> Slack Mirroring ---

// HandleGianEvent processes a single Gian-IM V2 event (exported for direct unit testing).
// It enforces the local-only boundary: shared multi-host conversations are ignored.
func (m *Manager) HandleGianEvent(ctx context.Context, ev c.Event) error {
	m.lifecycleMu.Lock()
	running := m.running
	m.lifecycleMu.Unlock()
	return m.handleGianEvent(ctx, ev, running)
}

func (m *Manager) handleGianEvent(ctx context.Context, ev c.Event, currentRun bool) error {
	if ev.ConversationID != "" && !m.host.IsLocalConversation(ev.ConversationID) {
		return nil
	}
	switch ev.Type {
	case c.MessageCreated:
		var msg c.Message
		if err := json.Unmarshal(ev.Payload, &msg); err != nil {
			return err
		}
		return m.mirrorMessage(ctx, nil, msg, true)
	case c.MessageUpdated:
		var msg c.Message
		if err := json.Unmarshal(ev.Payload, &msg); err != nil {
			return err
		}
		return m.handleGianMessageUpdated(ctx, nil, msg)
	case c.MessageDeleted:
		var msg c.Message
		if err := json.Unmarshal(ev.Payload, &msg); err != nil {
			return err
		}
		return m.handleGianMessageDeleted(ctx, nil, msg)
	case c.ReactionUpdated:
		var msg c.Message
		if err := json.Unmarshal(ev.Payload, &msg); err != nil {
			return err
		}
		return m.handleGianReactionUpdated(ctx, nil, msg)
	case c.ConversationCreated, c.ConversationUpdated, c.MemberUpdated, c.MemberRemoved:
		if currentRun && ev.ConversationID != "" {
			m.syncLocalChannel(ctx, ev)
		}
		return nil
	default:
		return nil
	}
}

func (m *Manager) mirrorGianMessage(ctx context.Context, msg c.Message, live bool) error {
	return m.mirrorMessage(ctx, nil, msg, live)
}

// mirrorMessage sends a message to Slack. With a stored event behind it, it
// continues where an earlier attempt stopped, and returns an error whenever
// another attempt is worthwhile.
func (m *Manager) mirrorMessage(ctx context.Context, d *delivery, msg c.Message, live bool) error {
	if msg.ID == "" || msg.DeletedAt != nil || strings.HasPrefix(msg.ClientMsgID, "slk-") {
		return nil
	}
	if !m.host.IsLocalConversation(msg.ConversationID) {
		return nil
	}

	slackChannelID, mapped, err := m.store.SlackChannelForGian(msg.ConversationID)
	if err != nil {
		return err
	}
	if !mapped {
		// Lazily bind local DM if the peer bot has a configured native Slack DM channel.
		conv, err := m.host.LocalClient().GetConversation(ctx, msg.ConversationID)
		if err != nil || conv.Kind != c.DM {
			return err
		}
		if err := m.bindLocalDM(ctx, conv.ID); err != nil {
			return err
		}
		slackChannelID, mapped, err = m.store.SlackChannelForGian(conv.ID)
		if err != nil {
			return err
		}
	}
	if !mapped {
		return nil
	}

	lc := m.host.LocalClient()
	// Lazily mirror missing thread root message first.
	if msg.RootID != "" {
		if _, rootMapped, err := m.store.GetMessageByGianIDInChannel(msg.RootID, slackChannelID); err != nil {
			return err
		} else if (!rootMapped || d.workingOn(msg.RootID)) && lc != nil {
			if rootMsg, err := lc.GetMessage(ctx, msg.ConversationID, msg.RootID); err == nil && rootMsg.DeletedAt == nil {
				if err := m.mirrorMessage(ctx, d, rootMsg, false); err != nil {
					if ctx.Err() != nil || d.again(err) {
						return err
					}
					m.logger.Warn("failed to lazily mirror root message", "root_id", msg.RootID, "error", SanitizeError(err))
				}
			}
		}
	}

	mu := m.channelLock(slackChannelID)
	mu.Lock()
	defer mu.Unlock()

	// 100% loop prevention: skip if already mapped in the current Slack channel.
	sent, exists, err := m.store.GetMessageByGianIDInChannel(msg.ID, slackChannelID)
	if err != nil || (exists && !d.workingOn(msg.ID)) {
		return err
	}

	// Resolve Slack thread_ts for Gian thread replies.
	// Assistant app thread fix: prefer rootMap.SlackThreadTS if non-empty so replies
	// inside an unmapped Slack assistant_app_thread always target the real Slack thread root
	// instead of a child reply TS!
	threadTS := ""
	replyBroadcast := false
	if msg.RootID != "" {
		if rootMap, ok, err := m.store.GetMessageByGianIDInChannel(msg.RootID, slackChannelID); err == nil && ok {
			if err := m.resolveShare(ctx, d, &rootMap); err != nil {
				return err
			}
			threadTS = rootMap.SlackTS
			if rootMap.SlackThreadTS != "" {
				threadTS = rootMap.SlackThreadTS
			}
			replyBroadcast = msg.AlsoSend
		}
	}
	d.begin(msg.ID, slackChannelID, threadTS)
	if d != nil && d.event.State.Unclear {
		finished, err := m.confirmPart(ctx, d, msg, exists)
		if err != nil || finished {
			return err
		}
		if sent, exists, err = m.store.GetMessageByGianIDInChannel(msg.ID, slackChannelID); err != nil {
			return err
		}
	}

	hasText := strings.TrimSpace(msg.Body) != ""
	hasAttachments := len(msg.Attachments) > 0
	fileOnly := !hasText && hasAttachments

	// When a message carries both text and attachments (and does not need
	// reply_broadcast, which files.completeUploadExternal does not support),
	// bundle them into one Slack message via initial_comment so remote bots
	// receive the files alongside the text instead of waking prematurely.
	if hasText && hasAttachments && !replyBroadcast && !exists {
		if fileIDs, shareTS, usedKind, bundleErr := m.mirrorBundledAttachments(ctx, d, slackChannelID, threadTS, msg); bundleErr == nil && len(fileIDs) > 0 {
			for _, fileID := range fileIDs {
				if err := m.store.recordUpload(slackChannelID, fileID); err != nil {
					return err
				}
			}
			storedTS := shareTS
			if storedTS == "" {
				// Slack supplies the final file_share ts asynchronously; record pendingFilePrefix
				// so resolveFileShare maps it and suppresses any inbound echo.
				storedTS = pendingFilePrefix + fileIDs[0]
			}
			mapping := MessageMapping{
				GianMsgID:      msg.ID,
				GianConvID:     msg.ConversationID,
				GianRootID:     msg.RootID,
				SlackChannelID: slackChannelID,
				SlackTS:        storedTS,
				SlackThreadTS:  threadTS,
				Origin:         OriginGian,
				SlackTokenKind: usedKind,
				LastBody:       msg.Body,
			}
			if err := m.store.PutMessageMap(mapping); err != nil {
				return fmt.Errorf("persist bundled message_map for %s: %w", msg.ID, err)
			}
			if err := d.landed(bundlePart); err != nil {
				return err
			}
			var reactErr error
			if shareTS != "" && len(msg.Reactions) > 0 {
				reactErr = m.syncInitialReactions(ctx, d, mapping, msg.Reactions)
			}
			if live {
				ownerID := m.host.LocalOwner().ID
				isOwner := msg.Sender.Kind == c.Human && ownerID != "" && msg.Sender.ID == ownerID
				if isOwner && shareTS != "" {
					m.onOwnerMessageMirrored(ctx, msg.ConversationID, msg.ID, msg.RootID, slackChannelID, shareTS, threadTS, msg.Mentions)
				} else if msg.Sender.Kind == c.Bot || (msg.Sender.ID != "" && msg.Sender.ID != ownerID) {
					m.stopThinking(ctx, msg.ConversationID, msg.RootID, msg.Sender.ID, true)
				}
			}
			return reactErr
		} else if bundleErr != nil {
			// Only a refused bundle is worth trying in parts. After an unclear
			// result, the parts could repeat what Slack already shows.
			if ctx.Err() != nil || d.again(bundleErr) || (d != nil && m.judge(bundleErr).kind == verdictUnclear) {
				return fmt.Errorf("slack bundled upload for %s: %w", msg.ID, bundleErr)
			}
			m.logger.Warn("bundled attachment upload failed; falling back to separate messages", "msg_id", msg.ID, "error", SanitizeError(bundleErr))
		}
	}

	slackTS, tokenKind, uploadClient, err := m.postGianMessageToSlack(ctx, d, slackChannelID, threadTS, replyBroadcast, msg, fileOnly || exists)
	if err != nil {
		return fmt.Errorf("slack chat.postMessage for %s: %w", msg.ID, err)
	}

	mapping := MessageMapping{
		GianMsgID:      msg.ID,
		GianConvID:     msg.ConversationID,
		GianRootID:     msg.RootID,
		SlackChannelID: slackChannelID,
		SlackTS:        slackTS,
		SlackThreadTS:  threadTS,
		Origin:         OriginGian,
		SlackTokenKind: tokenKind,
		LastBody:       msg.Body,
	}
	if exists {
		mapping, slackTS = sent, sent.SlackTS
	} else if !fileOnly {
		// Keep text sends durable before the separate file transfers.
		if err := m.store.PutMessageMap(mapping); err != nil {
			return fmt.Errorf("persist message_map for %s: %w", msg.ID, err)
		}
		if err := d.landed(""); err != nil {
			return err
		}
	}

	var failed []c.AttachmentRef
	var failure error
	for _, att := range msg.Attachments {
		if d.done(bundlePart) || d.done(att.ID) {
			continue
		}
		fileID, kind, err := m.mirrorAttachment(ctx, d, uploadClient, tokenKind, msg, slackChannelID, threadTS, att)
		if err != nil {
			if ctx.Err() != nil || d.again(err) {
				return fmt.Errorf("slack file for %s: %w", msg.ID, err)
			}
			m.logger.Warn("mirror attachment failed", "att_id", att.ID, "error", SanitizeError(err))
			failed, failure = append(failed, att), err
			continue
		}
		if err := m.store.recordUpload(slackChannelID, fileID); err != nil {
			return err
		}
		if fileOnly && !exists {
			// Slack supplies the actual timestamp asynchronously via file_share.
			mapping.SlackTS = pendingFilePrefix + fileID
			mapping.SlackTokenKind = kind
			if err := m.store.PutMessageMap(mapping); err != nil {
				return err
			}
			exists = true
		}
		if err := d.landed(att.ID); err != nil {
			return err
		}
	}
	if fileOnly && len(failed) > 0 && !d.done(failedFilesPart) {
		if d != nil {
			d.part = failedFilesPart
		}
		note := msg
		note.Attachments = failed
		slackTS, tokenKind, _, err = m.postGianMessageToSlack(ctx, d, slackChannelID, threadTS, replyBroadcast, note, false)
		if err != nil {
			return fmt.Errorf("post attachment fallback for %s: %w", msg.ID, err)
		}
		if !exists {
			mapping.SlackTS, mapping.SlackTokenKind = slackTS, tokenKind
			if err := m.store.PutMessageMap(mapping); err != nil {
				return err
			}
		}
		if err := d.landed(failedFilesPart); err != nil {
			return err
		}
	} else if len(failed) > 0 && d != nil {
		// The text arrived without these files, and no note says so.
		m.noteUndelivered(msg.ConversationID, reasonFiles, ClassifyErrorCode(failure))
	}

	var reactErr error
	if slackTS != "" && len(msg.Reactions) > 0 {
		reactErr = m.syncInitialReactions(ctx, d, mapping, msg.Reactions)
	}

	if live {
		ownerID := m.host.LocalOwner().ID
		isOwner := msg.Sender.Kind == c.Human && ownerID != "" && msg.Sender.ID == ownerID
		if isOwner && slackTS != "" {
			m.onOwnerMessageMirrored(ctx, msg.ConversationID, msg.ID, msg.RootID, slackChannelID, slackTS, threadTS, msg.Mentions)
		} else if msg.Sender.Kind == c.Bot || (msg.Sender.ID != "" && msg.Sender.ID != ownerID) {
			m.stopThinking(ctx, msg.ConversationID, msg.RootID, msg.Sender.ID, true)
		}
	}
	return reactErr
}

// Parts of a message besides its attachments' IDs, see sendState.
const (
	bundlePart      = "text and files"
	failedFilesPart = "note about failed files"
)

// confirmPart settles the unclear request of an earlier attempt. It reports
// true if nothing is left to do for this message.
func (m *Manager) confirmPart(ctx context.Context, d *delivery, msg c.Message, exists bool) (bool, error) {
	s := &d.event.State
	if exists && s.Part == "" {
		// Slack's own event for the message got here first.
		return false, m.settleFirst(d)
	}
	if exists {
		for _, file := range s.Files {
			if own, err := m.store.uploaded(s.Channel, file); err != nil {
				return false, err
			} else if own {
				return false, d.landed(s.Part)
			}
		}
	}
	found, ok, err := m.confirm(ctx, d, msg)
	if err != nil || !ok {
		return false, err
	}
	for _, file := range s.Files {
		if err := m.store.recordUpload(s.Channel, file); err != nil {
			return false, err
		}
	}
	if !exists {
		if copied, err := m.mapOutbound(*s, msg, found.TS); err != nil || copied {
			return copied, err
		}
	}
	if s.Part == "" {
		return false, m.settleFirst(d)
	}
	return false, d.landed(s.Part)
}

// settleFirst notes the first post of a message as delivered. With files, it
// was the bundle of text and files.
func (m *Manager) settleFirst(d *delivery) error {
	if len(d.event.State.Files) > 0 {
		return d.landed(bundlePart)
	}
	return d.landed("")
}

// syncInitialReactions sends the reactions a message already has. If Slack
// can't take them now, the event continues as a reaction event.
func (m *Manager) syncInitialReactions(ctx context.Context, d *delivery, mapping MessageMapping, reactions []c.Reaction) error {
	err := m.syncGianReactionsLocked(ctx, mapping, reactions)
	if err == nil {
		return nil
	}
	if d != nil && d.event.MessageID == mapping.GianMsgID && d.again(err) {
		d.event.Type = c.ReactionUpdated
		return err
	}
	m.logger.Warn("sync initial reactions failed", "msg_id", mapping.GianMsgID, "error", SanitizeError(err))
	return nil
}

// post sends one chat message. Its result is stored if it stays unknown.
func (m *Manager) post(ctx context.Context, d *delivery, client *SlackClient, kind string, req PostMessageRequest) (string, string, error) {
	if err := d.sending(kind, MarkdownToSlackMrkdwn(req.Text), nil); err != nil {
		return "", kind, err
	}
	ts, tokenKind, err := client.PostMessage(ctx, req)
	d.answered(err)
	return ts, tokenKind, err
}

func (m *Manager) mirrorBundledAttachments(ctx context.Context, d *delivery, slackChannelID, threadTS string, msg c.Message) ([]string, string, string, error) {
	lc := m.host.LocalClient()
	if lc == nil {
		return nil, "", "", errors.New("attachment transport unavailable")
	}
	files := make([]ExternalUploadFile, 0, len(msg.Attachments))
	for _, att := range msg.Attachments {
		ref, rc, err := lc.DownloadAttachment(ctx, msg.ConversationID, att.ID)
		if err != nil {
			return nil, "", "", &attachmentError{err}
		}
		data, err := io.ReadAll(io.LimitReader(rc, maxAttachmentDownloadBytes+1))
		_ = rc.Close()
		if err != nil {
			return nil, "", "", &attachmentError{err}
		}
		if len(data) > maxAttachmentDownloadBytes {
			return nil, "", "", &attachmentError{errors.New("attachment too large")}
		}
		files = append(files, ExternalUploadFile{
			Filename: firstText(att.Name, ref.Name, att.ID),
			Data:     data,
		})
	}

	_, kind, uploadClient, err := m.postGianMessageToSlack(ctx, d, slackChannelID, threadTS, false, msg, true)
	if err != nil {
		return nil, "", "", err
	}
	share := func(client *SlackClient, token, usedKind, comment string) ([]string, string, error) {
		ids, ts, err := client.uploadFiles(ctx, token, slackChannelID, threadTS, comment, files,
			func(ids []string) error { return d.sending(usedKind, "", ids) })
		d.answered(err)
		return ids, ts, err
	}

	outText := m.prepareOutboundSlackText(msg)
	comment := MarkdownToSlackMrkdwn(outText)
	ownerID := m.host.LocalOwner().ID
	isOwner := msg.Sender.Kind == c.Human && ownerID != "" && msg.Sender.ID == ownerID
	primary := m.primaryClient()

	if isOwner && primary.HasUserToken() {
		ids, ts, uErr := share(primary, primary.userToken, TokenKindUser, comment)
		if uErr == nil {
			return ids, ts, TokenKindUser, nil
		}
		if !isSlackUserTokenFallbackError(uErr) {
			return nil, "", "", uErr
		}
	}

	if !uploadClient.HasBotToken() {
		return nil, "", "", errNoSlackApp
	}
	botComment := comment
	if isOwner && m.botAppByDMChannel(slackChannelID) != nil {
		botComment = formatOwnerDMFallbackText(comment)
	}
	ids, ts, uErr := share(uploadClient, uploadClient.botToken, kind, botComment)
	if uErr != nil {
		return nil, "", "", uErr
	}
	return ids, ts, kind, nil
}

func (m *Manager) mirrorAttachment(ctx context.Context, d *delivery, bot *SlackClient, kind string, msg c.Message, channel, thread string, att c.AttachmentRef) (string, string, error) {
	lc := m.host.LocalClient()
	if lc == nil || bot == nil {
		return "", "", errors.New("attachment transport unavailable")
	}
	ref, rc, err := lc.DownloadAttachment(ctx, msg.ConversationID, att.ID)
	if err != nil {
		return "", "", &attachmentError{err}
	}
	data, err := io.ReadAll(io.LimitReader(rc, maxAttachmentDownloadBytes+1))
	_ = rc.Close()
	if err != nil {
		return "", "", &attachmentError{err}
	}
	if len(data) > maxAttachmentDownloadBytes {
		return "", "", &attachmentError{errors.New("attachment too large")}
	}
	name := firstText(att.Name, ref.Name, att.ID)
	if d != nil {
		d.part = att.ID
	}
	share := func(client *SlackClient, token, usedKind string) (string, error) {
		id, err := client.uploadFile(ctx, token, channel, thread, name, data,
			func(ids []string) error { return d.sending(usedKind, "", ids) })
		d.answered(err)
		return id, err
	}
	owner := m.primaryClient()
	if msg.Sender.Kind == c.Human && msg.Sender.ID == m.host.LocalOwner().ID && owner.HasUserToken() {
		id, err := share(owner, owner.userToken, TokenKindUser)
		if !isSlackUserTokenFallbackError(err) {
			return id, TokenKindUser, err
		}
	}
	if !bot.HasBotToken() {
		return "", kind, errors.New("slack bot token is required for file upload")
	}
	id, err := share(bot, bot.botToken, kind)
	return id, kind, err
}

func (m *Manager) prepareOutboundSlackText(msg c.Message) string {
	text := msg.Body
	if strings.TrimSpace(text) == "" && len(msg.Attachments) > 0 {
		names := make([]string, 0, len(msg.Attachments))
		for _, a := range msg.Attachments {
			if strings.TrimSpace(a.Name) != "" {
				names = append(names, a.Name)
			} else {
				names = append(names, a.ID)
			}
		}
		text = "Shared attachment: " + strings.Join(names, ", ")
	}
	members, apps := m.mentionDirectory()
	var selected []BotAppConfig
	for _, actor := range msg.Mentions {
		for _, app := range apps {
			if app.SlackBotUserID != "" && (actor.ID == app.GianMemberID || (app.BotID != "" && actor.ID == app.BotID)) {
				selected = append(selected, app)
				break
			}
		}
	}
	text = RewriteGianMentionsForSlack(text, members, append(selected, apps...))
	for _, app := range selected {
		tag := "<@" + app.SlackBotUserID + ">"
		if !strings.Contains(text, tag) {
			text = tag + " " + text
		}
	}
	return text
}

func formatOwnerDMFallbackText(text string) string {
	if strings.Contains(text, "\n") {
		return "> *You (via Gian Desktop):*\n" + text
	}
	return "> *You (via Gian Desktop):* " + text
}

func isSlackUserTokenFallbackError(err error) bool {
	var apiErr *SlackAPIError
	if !errors.As(err, &apiErr) {
		return false
	}
	switch apiErr.Code {
	case "missing_scope", "channel_not_found", "not_in_channel", "not_allowed_token_type", "account_inactive", "invalid_auth", "token_expired", "token_revoked":
		return true
	}
	return false
}

func (m *Manager) postGianMessageToSlack(ctx context.Context, d *delivery, slackChannelID, threadTS string, replyBroadcast bool, msg c.Message, uploadOnly bool) (string, string, *SlackClient, error) {
	var outText string
	if !uploadOnly {
		outText = m.prepareOutboundSlackText(msg)
	}
	ownerID := m.host.LocalOwner().ID
	isOwner := msg.Sender.Kind == c.Human && ownerID != "" && msg.Sender.ID == ownerID
	primary := m.primaryClient()

	// Case 1: Native per-bot Slack DM (D...).
	if dmBotApp := m.botAppByDMChannel(slackChannelID); dmBotApp != nil {
		dmBotApp.mu.Lock()
		botMemberID := dmBotApp.cfg.GianMemberID
		botClient := dmBotApp.client
		dmBotApp.mu.Unlock()
		botTokenKind := TokenKindBotAppPrefix + botMemberID
		if uploadOnly {
			return "", botTokenKind, botClient, nil
		}

		if m.canonicalLocalBotMemberID(msg.Sender.ID) == botMemberID {
			ts, _, err := m.post(ctx, d, botClient, botTokenKind, PostMessageRequest{
				Channel:        slackChannelID,
				Text:           outText,
				ThreadTS:       threadTS,
				ReplyBroadcast: replyBroadcast,
				Key:            outboundKey(msg.ID),
			})
			return ts, botTokenKind, botClient, err
		}
		if isOwner {
			if primary.HasUserToken() {
				ts, tokKind, err := m.post(ctx, d, primary, TokenKindUser, PostMessageRequest{
					Channel:        slackChannelID,
					Text:           outText,
					ThreadTS:       threadTS,
					ReplyBroadcast: replyBroadcast,
					UseUserToken:   true,
				})
				if err == nil {
					return ts, tokKind, botClient, nil
				}
				if !isSlackUserTokenFallbackError(err) {
					return "", tokKind, botClient, err
				}
			}
			ts, _, err := m.post(ctx, d, botClient, botTokenKind, PostMessageRequest{
				Channel:        slackChannelID,
				Text:           formatOwnerDMFallbackText(outText),
				ThreadTS:       threadTS,
				ReplyBroadcast: replyBroadcast,
				Key:            outboundKey(msg.ID),
			})
			return ts, botTokenKind, botClient, err
		}
		req := m.buildSlackPostRequest(slackChannelID, threadTS, replyBroadcast, msg, outText)
		req.UseUserToken = false
		ts, _, err := m.post(ctx, d, botClient, botTokenKind, req)
		return ts, botTokenKind, botClient, err
	}

	// Case 2: Local channel with a configured per-bot native Slack App sender.
	if senderBotApp := m.botAppByMemberOrBotID(msg.Sender.ID); senderBotApp != nil && senderBotApp.client.HasBotToken() {
		cfg := senderBotApp.config()
		botMemberID := cfg.GianMemberID

		botClient := senderBotApp.client
		botTokenKind := TokenKindBotAppPrefix + botMemberID

		if uploadOnly {
			return "", botTokenKind, botClient, nil
		}
		postReq := PostMessageRequest{
			Channel:        slackChannelID,
			Text:           outText,
			ThreadTS:       threadTS,
			ReplyBroadcast: replyBroadcast,
			Key:            outboundKey(msg.ID),
		}
		ts, _, err := m.post(ctx, d, botClient, botTokenKind, postReq)
		return ts, botTokenKind, botClient, err
	}

	// The first invited local app is the owner fallback and file transport.
	bot, kind := m.channelClient(slackChannelID)
	if uploadOnly {
		return "", kind, bot, nil
	}
	postReq := m.buildSlackPostRequest(slackChannelID, threadTS, replyBroadcast, msg, outText)
	if postReq.UseUserToken {
		ts, _, err := m.post(ctx, d, primary, TokenKindUser, postReq)
		if !isSlackUserTokenFallbackError(err) {
			return ts, TokenKindUser, bot, err
		}
		postReq.UseUserToken = false
		postReq.Username = m.host.OwnerProfile().DisplayName
	}
	if !bot.HasBotToken() {
		return "", kind, bot, errNoSlackApp
	}
	ts, _, err := m.post(ctx, d, bot, kind, postReq)
	return ts, kind, bot, err
}

func (m *Manager) buildSlackPostRequest(slackChannelID, threadTS string, replyBroadcast bool, msg c.Message, text string) PostMessageRequest {
	req := PostMessageRequest{
		Channel:        slackChannelID,
		Text:           text,
		ThreadTS:       threadTS,
		ReplyBroadcast: replyBroadcast,
		Key:            outboundKey(msg.ID),
	}

	prof, _ := m.resolveMember(msg.Sender.ID)
	displayName := strings.TrimSpace(prof.DisplayName)
	if displayName == "" {
		displayName = strings.TrimSpace(prof.Handle)
	}
	if displayName == "" {
		displayName = msg.Sender.ID
	}

	ownerID := m.host.LocalOwner().ID
	isOwner := msg.Sender.Kind == c.Human && ownerID != "" && msg.Sender.ID == ownerID
	if isOwner && m.primaryClient().HasUserToken() {
		req.UseUserToken = true
		return req
	}

	req.Username = displayName
	// One-way avatar sync: never write or send Gian avatars to Slack.
	if msg.Sender.Kind == c.Human {
		req.IconEmoji = ":bust_in_silhouette:"
	} else {
		req.IconEmoji = DeterministicBotEmoji(msg.Sender.ID)
	}
	return req
}

func isPublicHTTPSURL(raw string) bool {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.Host == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return false
	}
	return true
}

func (m *Manager) handleGianMessageUpdated(ctx context.Context, d *delivery, msg c.Message) error {
	if !m.host.IsLocalConversation(msg.ConversationID) {
		return nil
	}
	slackChannelID, mapped, err := m.store.SlackChannelForGian(msg.ConversationID)
	if err != nil || !mapped {
		return err
	}
	mu := m.channelLock(slackChannelID)
	mu.Lock()
	defer mu.Unlock()

	mapping, ok, err := m.store.GetMessageByGianIDInChannel(msg.ID, slackChannelID)
	if err != nil || !ok || mapping.Deleted {
		return err
	}
	if err := m.resolveShare(ctx, d, &mapping); err != nil {
		if d.again(err) {
			return err
		}
		return nil
	}
	if mapping.LastBody == msg.Body {
		return nil
	}
	outText := m.prepareOutboundSlackText(msg)
	ownerID := m.host.LocalOwner().ID
	isOwner := msg.Sender.Kind == c.Human && ownerID != "" && msg.Sender.ID == ownerID
	if m.botAppByDMChannel(mapping.SlackChannelID) != nil && isOwner && mapping.SlackTokenKind != TokenKindUser {
		outText = formatOwnerDMFallbackText(outText)
	}
	client, useUser := m.clientAndUseUserForTokenKind(mapping.SlackTokenKind)
	if err := client.UpdateMessage(ctx, UpdateMessageRequest{
		Channel:      mapping.SlackChannelID,
		TS:           mapping.SlackTS,
		Text:         outText,
		UseUserToken: useUser,
	}); err != nil {
		return err
	}
	return m.store.UpdateMessageBody(msg.ID, msg.Body)
}

func (m *Manager) handleGianMessageDeleted(ctx context.Context, d *delivery, msg c.Message) error {
	if !m.host.IsLocalConversation(msg.ConversationID) {
		return nil
	}
	slackChannelID, mapped, err := m.store.SlackChannelForGian(msg.ConversationID)
	if err != nil || !mapped {
		return err
	}
	mu := m.channelLock(slackChannelID)
	mu.Lock()
	defer mu.Unlock()

	mapping, ok, err := m.store.GetMessageByGianIDInChannel(msg.ID, slackChannelID)
	if err != nil || !ok || mapping.Deleted {
		return err
	}
	if err := m.resolveShare(ctx, d, &mapping); err != nil {
		if d.again(err) {
			return err
		}
		return nil
	}
	client, useUser := m.clientAndUseUserForTokenKind(mapping.SlackTokenKind)
	if err := client.DeleteMessage(ctx, DeleteMessageRequest{
		Channel:      mapping.SlackChannelID,
		TS:           mapping.SlackTS,
		UseUserToken: useUser,
	}); err != nil {
		return err
	}
	return m.store.MarkMessageDeleted(msg.ID)
}

func (m *Manager) handleGianReactionUpdated(ctx context.Context, d *delivery, msg c.Message) error {
	if !m.host.IsLocalConversation(msg.ConversationID) {
		return nil
	}
	slackChannelID, mapped, err := m.store.SlackChannelForGian(msg.ConversationID)
	if err != nil || !mapped {
		return err
	}
	mu := m.channelLock(slackChannelID)
	mu.Lock()
	defer mu.Unlock()

	mapping, ok, err := m.store.GetMessageByGianIDInChannel(msg.ID, slackChannelID)
	if err != nil || !ok || mapping.Deleted {
		return err
	}
	if err := m.resolveShare(ctx, d, &mapping); err != nil {
		if d.again(err) {
			return err
		}
		return nil
	}
	return m.syncGianReactionsLocked(ctx, mapping, msg.Reactions)
}

func (m *Manager) syncGianReactionsLocked(ctx context.Context, mapping MessageMapping, reactions []c.Reaction) error {
	ownerID := m.host.LocalOwner().ID
	desired := make(map[string]bool, len(reactions))
	for _, r := range reactions {
		canonical := SlackShortcodeToUnicode(r.Emoji)
		if r.Count <= 0 || canonical == "" {
			continue
		}
		ownerReacted := ownerID != "" && slices.Contains(r.MemberIDs, ownerID)
		desired[canonical] = desired[canonical] || ownerReacted
	}
	syncedRaw, err := m.store.GetSyncedReactions(mapping.GianMsgID)
	if err != nil {
		return err
	}
	syncedCanonical := make(map[string]string, len(syncedRaw))
	for rawEmoji, tokenKind := range syncedRaw {
		canonical := SlackShortcodeToUnicode(rawEmoji)
		if canonical == "" {
			continue
		}
		syncedCanonical[canonical] = tokenKind
	}

	dmBotApp := m.botAppByDMChannel(mapping.SlackChannelID)
	primary := m.primaryClient()

	for emoji, ownerReacted := range desired {
		if _, already := syncedCanonical[emoji]; already {
			continue
		}
		sc := UnicodeToSlackShortcode(emoji)
		if sc == "" {
			continue
		}
		useUser := ownerReacted && primary.HasUserToken()
		bot, tokenKind := m.channelClient(mapping.SlackChannelID)
		if dmBotApp != nil {
			bot = dmBotApp.client
			tokenKind = TokenKindBotAppPrefix + dmBotApp.config().GianMemberID
		}
		if useUser {
			err := primary.AddReaction(ctx, mapping.SlackChannelID, mapping.SlackTS, sc, true)
			if err == nil {
				tokenKind = TokenKindUser
			} else if !isSlackUserTokenFallbackError(err) {
				return err
			}
		}
		if tokenKind != TokenKindUser {
			if err := bot.AddReaction(ctx, mapping.SlackChannelID, mapping.SlackTS, sc, false); err != nil {
				return err
			}
		}
		if err := m.store.SetSyncedReaction(mapping.GianMsgID, emoji, tokenKind); err != nil {
			return err
		}
	}

	removedCanonical := make(map[string]bool)
	for rawEmoji, tokenKind := range syncedRaw {
		canonical := SlackShortcodeToUnicode(rawEmoji)
		if _, stillPresent := desired[canonical]; stillPresent {
			continue
		}
		sc := UnicodeToSlackShortcode(canonical)
		if sc != "" && !removedCanonical[canonical] {
			client, useUser := m.clientAndUseUserForTokenKind(tokenKind)
			if err := client.RemoveReaction(ctx, mapping.SlackChannelID, mapping.SlackTS, sc, useUser); err != nil {
				return err
			}
			removedCanonical[canonical] = true
		}
		if err := m.store.DeleteSyncedReaction(mapping.GianMsgID, rawEmoji); err != nil {
			return err
		}
	}
	return nil
}

// --- Slack -> Local Gian-IM Mirroring ---

// HandleSlackEvent processes a single Slack Events API event (exported for direct unit testing).
func (m *Manager) HandleSlackEvent(ctx context.Context, ev SlackEvent) {
	if err := m.handleSlackEvent(ctx, ev); err != nil {
		m.logger.Warn("handle slack event", "channel", ev.lane(), "error", SanitizeError(err))
	}
}

func (m *Manager) handleSlackEvent(ctx context.Context, ev SlackEvent) error {
	switch ev.Type {
	case "channel_rename", "group_rename":
		return m.channelEvent(ctx, ev, channelChange{name: ev.Name})
	case "channel_archive", "group_archive", "channel_unarchive", "group_unarchive":
		archived := ev.Type == "channel_archive" || ev.Type == "group_archive"
		return m.channelEvent(ctx, ev, channelChange{archived: &archived})
	case "channel_topic", "group_topic":
		return m.channelEvent(ctx, ev, channelChange{topic: &ev.Topic})
	case "member_joined_channel", "member_left_channel", "channel_left", "group_left":
		if ev.Type != "member_joined_channel" {
			m.invitedMu.Lock()
			delete(m.invitedBots, ev.Channel+":"+ev.User)
			m.invitedMu.Unlock()
		}
		m.workspace.Lock()
		m.workspace.invalidateRoster(ev.Channel)
		if ev.Type == "member_joined_channel" && !m.workspace.directory[ev.User].verified {
			m.workspace.expires = time.Time{}
		}
		m.workspace.Unlock()
		m.requestSync()
		return m.pullMember(ctx, ev)
	case "message", "app_mention":
		switch ev.Subtype {
		case "channel_topic", "group_topic":
			return m.channelEvent(ctx, ev, channelChange{topic: &ev.Topic})
		case "", "file_share", "thread_broadcast", "bot_message":
			return m.handleSlackMessageCreated(ctx, ev)
		case "message_changed":
			return m.handleSlackMessageChanged(ctx, ev)
		case "message_deleted":
			return m.handleSlackMessageDeleted(ctx, ev)
		}
	case "reaction_added", "reaction_removed":
		return m.handleSlackReaction(ctx, ev, ev.Type == "reaction_added")
	}
	return nil
}

func (m *Manager) handleSlackMessageCreated(ctx context.Context, ev SlackEvent) error {
	if ev.ChannelType != "" && ev.ChannelType != "channel" && ev.ChannelType != "group" && ev.ChannelType != "im" {
		return nil
	}
	channel := isChannel(ev.Channel) && ev.ChannelType != "im"
	if own, err := m.adoptOutbound(ctx, ev); err != nil || own {
		return err
	}
	if ev.Channel != "" && ev.TS != "" && len(ev.Files) > 0 {
		mu := m.channelLock(ev.Channel)
		mu.Lock()
		resolved, err := m.store.resolveFileShare(ev)
		mu.Unlock()
		if resolved {
			if conversationID, _, err := m.store.GianConvForSlack(ev.Channel); err == nil {
				m.retryConversation(conversationID)
			}
		}
		if resolved || err != nil {
			return err
		}
	}
	if !channel && (ev.User == "" || ev.User != m.ownerSlackUserID() || m.isOwnBotSender(ev.User, ev.BotID)) {
		return nil
	}
	if ev.Channel == "" || ev.TS == "" || (ev.User == "" && ev.BotID == "") {
		return nil
	}

	gianConvID, mapped, err := m.store.GianConvForSlack(ev.Channel)
	if err != nil {
		return err
	}
	if !mapped {
		// Lazily open a strictly local DM if this Slack channel is a bound per-bot native DM (D...).
		if dmBotApp := m.botAppByDMChannel(ev.Channel); dmBotApp != nil {
			dmBotApp.mu.Lock()
			botID := dmBotApp.cfg.BotID
			dmBotApp.mu.Unlock()
			conv, dmErr := m.host.OpenLocalDM(ctx, botID)
			if dmErr != nil {
				return dmErr
			}
			if err := m.store.SetChannelMap(conv.ID, ev.Channel); err != nil {
				return err
			}
			gianConvID = conv.ID
			mapped = true
		}
	}
	if !mapped || !m.host.IsLocalConversation(gianConvID) {
		if channel && !ev.history && !mapped {
			if paused, err := m.store.paused(ev.Channel); err == nil && !paused {
				m.requestSync()
			}
		}
		return nil
	}

	if channel && !ev.history && ev.ThreadTS != "" && ev.ThreadTS != ev.TS {
		if _, found, err := m.store.GetMessageBySlackTS(ev.Channel, ev.ThreadTS); err != nil {
			return err
		} else if !found {
			// A reply can arrive before discovery finishes or target an older root.
			client, _ := m.channelClient(ev.Channel)
			replies, err := m.readTimeline(ctx, client, ev.Channel, ev.ThreadTS, "")
			if err != nil {
				return err
			}
			for _, parent := range replies {
				if parent.TS == ev.ThreadTS {
					parent.Channel = ev.Channel
					parent.history = true
					if err := m.handleSlackMessageCreated(ctx, parent); err != nil {
						return err
					}
					break
				}
			}
		}
	}
	mu := m.channelLock(ev.Channel)
	mu.Lock()
	defer mu.Unlock()

	dedupKey := "msg:" + ev.Channel + ":" + ev.TS
	if !m.claimSlackEvent(dedupKey) {
		return nil
	}
	succeeded := false
	defer func() {
		if !succeeded {
			m.releaseSlackEvent(dedupKey)
		}
	}()

	if _, exists, err := m.store.GetMessageBySlackTS(ev.Channel, ev.TS); err != nil || exists {
		succeeded = err == nil
		return err
	}

	gianRootID := ""
	if ev.ThreadTS != "" && ev.ThreadTS != ev.TS {
		if parent, ok, err := m.store.GetMessageBySlackTS(ev.Channel, ev.ThreadTS); err == nil && ok {
			gianRootID = parent.GianMsgID
			if parent.GianRootID != "" {
				gianRootID = parent.GianRootID
			}
		}
	}
	alsoSend := ev.Subtype == "thread_broadcast" && gianRootID != ""

	dlClient, _ := m.channelClient(ev.Channel)
	if dmBotApp := m.botAppByDMChannel(ev.Channel); dmBotApp != nil && dmBotApp.client != nil {
		dlClient = dmBotApp.client
	}

	lc := m.host.LocalClient()
	if lc == nil {
		return errors.New("local IM client unavailable")
	}

	allOwnUploads := len(ev.Files) > 0
	var attachments []c.AttachmentRef
	for _, f := range ev.Files {
		// Slack emits a separate file_share message after external completion.
		if own, err := m.store.uploaded(ev.Channel, f.ID); err != nil {
			return err
		} else if own {
			continue
		}
		allOwnUploads = false
		dlURL := strings.TrimSpace(f.URLPrivateDownload)
		if dlURL == "" {
			dlURL = strings.TrimSpace(f.URLPrivate)
		}
		if dlURL == "" || !dlClient.HasBotToken() {
			continue
		}
		data, err := dlClient.DownloadFile(ctx, dlURL)
		if err == nil && f.Size > 0 && int64(len(data)) != f.Size {
			err = errors.New("Slack file size mismatch")
		}
		if err != nil {
			m.logger.Warn("download slack file failed", "name", f.Name, "error", SanitizeError(err))
			continue
		}
		name := strings.TrimSpace(f.Name)
		if name == "" {
			name = f.ID
		}
		ref, err := lc.UploadAttachment(ctx, gianConvID, name, bytes.NewReader(data))
		if err != nil {
			m.logger.Warn("upload slack attachment to local gian-im failed", "name", name, "error", SanitizeError(err))
			continue
		}
		attachments = append(attachments, ref)
	}

	if allOwnUploads {
		succeeded = true
		return nil
	}

	if strings.TrimSpace(ev.Text) == "" && len(attachments) == 0 {
		succeeded = true
		return nil
	}

	members, apps := m.mentionDirectory()
	body, mentions := ResolveSlackMentions(ev.Text, members, apps)
	sender := m.host.LocalOwner()
	if channel {
		conv, err := lc.GetConversation(ctx, gianConvID)
		if err != nil || conv.Kind != c.Channel {
			return err
		}
		sender = m.sender(ev)
		if sender.ID != m.host.LocalOwner().ID {
			if err := m.ensureMembers(ctx, gianConvID, []c.Actor{sender}); err != nil {
				return err
			}
			if !ev.history && sender.Kind == c.Bot && sender.HostID == "slack" {
				uid := strings.TrimPrefix(sender.ID, "slack_")
				m.workspace.Lock()
				if !m.workspace.directory[uid].verified {
					m.workspace.expires = time.Time{}
					m.requestSync()
				}
				if !m.workspace.rosters[ev.Channel].users[uid] {
					m.workspace.invalidateRoster(ev.Channel)
				}
				m.workspace.Unlock()
				m.host.SlackChannelReady(ctx, conv)
			}
		}
	}
	clientMsgID := buildSlackClientMsgID(ev.Channel, ev.TS)
	if ev.history && staleHistory(ev.TS) {
		clientMsgID = "slk-history-" + strings.TrimPrefix(clientMsgID, "slk-")
	}
	clientMsgID, err = m.store.pinInboundID(ctx, ev.Channel, ev.TS, clientMsgID)
	if err != nil {
		return err
	}

	sendCmd := c.SendMessageCmd{
		ClientMsgID:    clientMsgID,
		Actor:          sender,
		ConversationID: gianConvID,
		Body:           body,
		RootID:         gianRootID,
		AlsoSend:       alsoSend,
		Mentions:       mentions,
		Attachments:    attachments,
	}
	var sent c.Message
	if ev.history {
		if origTS, ok := parseSlackTS(ev.TS); ok {
			sent, err = m.host.SendLocalMessageAt(ctx, sendCmd, origTS)
		} else {
			sent, err = lc.SendMessage(ctx, sendCmd)
		}
	} else {
		sent, err = lc.SendMessage(ctx, sendCmd)
	}
	if err != nil {
		return fmt.Errorf("local gian SendMessage: %w", err)
	}

	if err := m.store.PutMessageMap(MessageMapping{
		GianMsgID:      sent.ID,
		GianConvID:     gianConvID,
		GianRootID:     gianRootID,
		SlackChannelID: ev.Channel,
		SlackTS:        ev.TS,
		SlackThreadTS:  ev.ThreadTS,
		Origin:         OriginSlack,
		SlackTokenKind: TokenKindUser,
		LastBody:       body,
	}); err != nil {
		return err
	}
	if !ev.history && sender.ID == m.host.LocalOwner().ID {
		m.onOwnerMessageMirrored(ctx, gianConvID, sent.ID, gianRootID, ev.Channel, ev.TS, ev.ThreadTS, mentions)
	}
	succeeded = true
	return nil
}

func (m *Manager) handleSlackMessageChanged(ctx context.Context, ev SlackEvent) error {
	if ev.Message == nil {
		return nil
	}
	if prev := ev.PreviousMessage; prev != nil {
		// A preview refresh can carry the last edit's timestamp even though
		// Slack has only regenerated the fallback text.
		edit := ev.Message.Edited
		if prev.Text == ev.Message.Text || (edit != nil && edit.TS != "" && prev.Edited != nil && prev.Edited.TS == edit.TS) {
			return nil
		}
	}
	if !isChannel(ev.Channel) && (m.isOwnBotSender(ev.Message.User, ev.Message.BotID) || ev.Message.User != m.ownerSlackUserID()) {
		return nil
	}
	if gianConvID, mapped, err := m.store.GianConvForSlack(ev.Channel); err != nil || !mapped || !m.host.IsLocalConversation(gianConvID) {
		return err
	}

	mu := m.channelLock(ev.Channel)
	mu.Lock()
	defer mu.Unlock()

	mapping, ok, err := m.store.GetMessageBySlackTS(ev.Channel, ev.Message.TS)
	if err != nil || !ok || mapping.Deleted {
		return err
	}
	// Slack also emits message_changed when it adds a link preview. Only
	// an explicit edit may replace the original Gian Markdown.
	if mapping.Origin == OriginGian && ev.Message.Edited == nil {
		return nil
	}
	editTS := ev.EventTS
	if ev.Message.Edited != nil && ev.Message.Edited.TS != "" {
		editTS = ev.Message.Edited.TS
	}
	dedupKey := "edit:" + ev.Channel + ":" + ev.Message.TS + ":" + editTS + ":" + ev.Message.Text
	if !m.claimSlackEvent(dedupKey) {
		return nil
	}
	succeeded := false
	defer func() {
		if !succeeded {
			m.releaseSlackEvent(dedupKey)
		}
	}()

	members, apps := m.mentionDirectory()
	body, _ := ResolveSlackMentions(ev.Message.Text, members, apps)
	// The outbound fallback loses structure such as headings. Compare both
	// sides in the same format, including Slack's automatic links and emoji.
	if mapping.LastBody == body || (mapping.Origin == OriginGian &&
		SlackMrkdwnToMarkdown(MarkdownToSlackMrkdwn(mapping.LastBody)) == body) {
		succeeded = true
		return nil
	}

	lc := m.host.LocalClient()
	if lc == nil {
		return errors.New("local IM client unavailable")
	}
	if err := lc.EditMessage(ctx, c.EditMessageCmd{
		OpID:           newOpID("slk-edit"),
		Actor:          m.host.LocalOwner(),
		ConversationID: mapping.GianConvID,
		MessageID:      mapping.GianMsgID,
		Body:           body,
	}); err != nil {
		return err
	}
	if err := m.store.UpdateMessageBody(mapping.GianMsgID, body); err != nil {
		return err
	}
	succeeded = true
	return nil
}

func (m *Manager) handleSlackMessageDeleted(ctx context.Context, ev SlackEvent) error {
	deletedTS := ev.DeletedTS
	if deletedTS == "" && ev.PreviousMessage != nil {
		deletedTS = ev.PreviousMessage.TS
	}
	if deletedTS == "" {
		return nil
	}
	if ev.PreviousMessage != nil && !isChannel(ev.Channel) {
		if m.isOwnBotSender(ev.PreviousMessage.User, ev.PreviousMessage.BotID) {
			return nil
		}
		if ev.PreviousMessage.User != "" && ev.PreviousMessage.User != m.ownerSlackUserID() {
			return nil
		}
	}
	if gianConvID, mapped, err := m.store.GianConvForSlack(ev.Channel); err != nil || !mapped || !m.host.IsLocalConversation(gianConvID) {
		return err
	}

	dedupKey := "del:" + ev.Channel + ":" + deletedTS
	if !m.claimSlackEvent(dedupKey) {
		return nil
	}
	succeeded := false
	defer func() {
		if !succeeded {
			m.releaseSlackEvent(dedupKey)
		}
	}()

	mu := m.channelLock(ev.Channel)
	mu.Lock()
	defer mu.Unlock()

	mapping, ok, err := m.store.GetMessageBySlackTS(ev.Channel, deletedTS)
	if err != nil || !ok || mapping.Deleted {
		// A replay can find a mapping that did not exist on the first delivery.
		succeeded = err == nil && ok && mapping.Deleted
		return err
	}

	lc := m.host.LocalClient()
	if lc == nil {
		return errors.New("local IM client unavailable")
	}
	if err := lc.DeleteMessage(ctx, c.DeleteMessageCmd{
		OpID:           newOpID("slk-del"),
		Actor:          m.host.LocalOwner(),
		ConversationID: mapping.GianConvID,
		MessageID:      mapping.GianMsgID,
	}); err != nil {
		return err
	}
	if err := m.store.MarkMessageDeleted(mapping.GianMsgID); err != nil {
		return err
	}
	succeeded = true
	return nil
}

func (m *Manager) handleSlackReaction(ctx context.Context, ev SlackEvent, added bool) error {
	if m.isOwnBotSender(ev.User, ev.BotID) {
		return nil
	}
	if ev.User == "" || ev.User != m.ownerSlackUserID() {
		return nil
	}
	if ev.Item == nil || ev.Item.Type != "message" || ev.Item.Channel == "" || ev.Item.TS == "" {
		return nil
	}
	if m.isManagedThinkingReaction(ev.Item.Channel, ev.Item.TS, ev.Reaction) {
		return nil
	}
	if gianConvID, mapped, err := m.store.GianConvForSlack(ev.Item.Channel); err != nil || !mapped || !m.host.IsLocalConversation(gianConvID) {
		return err
	}
	emoji := SlackShortcodeToUnicode(ev.Reaction)
	if emoji == "" {
		return nil
	}

	dedupKey := ""
	if ev.EventTS != "" {
		dedupKey = "react:" + ev.Type + ":" + ev.Item.Channel + ":" + ev.Item.TS + ":" + ev.User + ":" + ev.Reaction + ":" + ev.EventTS
		if !m.claimSlackEvent(dedupKey) {
			return nil
		}
	}
	succeeded := false
	defer func() {
		if dedupKey != "" && !succeeded {
			m.releaseSlackEvent(dedupKey)
		}
	}()

	mu := m.channelLock(ev.Item.Channel)
	mu.Lock()
	defer mu.Unlock()

	mapping, ok, err := m.store.GetMessageBySlackTS(ev.Item.Channel, ev.Item.TS)
	if err != nil || !ok || mapping.Deleted {
		succeeded = err == nil
		return err
	}

	lc := m.host.LocalClient()
	if lc == nil {
		return errors.New("local IM client unavailable")
	}
	gianMsg, err := lc.GetMessage(ctx, mapping.GianConvID, mapping.GianMsgID)
	if err != nil {
		return err
	}
	ownerID := m.host.LocalOwner().ID
	ownerHas := false
	othersHave := false
	var ownerRawEmojis []string
	for _, r := range gianMsg.Reactions {
		if SlackShortcodeToUnicode(r.Emoji) != emoji {
			continue
		}
		for _, mid := range r.MemberIDs {
			if mid == ownerID {
				ownerHas = true
				if !slices.Contains(ownerRawEmojis, r.Emoji) {
					ownerRawEmojis = append(ownerRawEmojis, r.Emoji)
				}
			} else {
				othersHave = true
			}
		}
	}

	if added && ownerHas {
		succeeded = true
		return nil
	}
	if !added && !ownerHas {
		succeeded = true
		return nil
	}

	if added {
		if err := m.store.SetSyncedReaction(mapping.GianMsgID, emoji, TokenKindUser); err != nil {
			return err
		}
		if err := lc.ToggleReaction(ctx, c.ToggleReactionCmd{
			OpID:           newOpID("slk-react"),
			Actor:          m.host.LocalOwner(),
			ConversationID: mapping.GianConvID,
			MessageID:      mapping.GianMsgID,
			Emoji:          emoji,
		}); err != nil {
			return err
		}
	} else {
		if !othersHave {
			if err := m.store.DeleteSyncedReaction(mapping.GianMsgID, emoji); err != nil {
				return err
			}
			for _, rawEmoji := range ownerRawEmojis {
				if rawEmoji != emoji {
					if err := m.store.DeleteSyncedReaction(mapping.GianMsgID, rawEmoji); err != nil {
						return err
					}
				}
			}
		}
		for _, rawEmoji := range ownerRawEmojis {
			if err := lc.ToggleReaction(ctx, c.ToggleReactionCmd{
				OpID:           newOpID("slk-react"),
				Actor:          m.host.LocalOwner(),
				ConversationID: mapping.GianConvID,
				MessageID:      mapping.GianMsgID,
				Emoji:          rawEmoji,
			}); err != nil {
				return err
			}
		}
	}
	if m.onOwnerReaction != nil {
		m.onOwnerReaction(ctx, mapping.GianMsgID, emoji, added)
	}
	succeeded = true
	return nil
}

func buildSlackClientMsgID(channelID, slackTS string) string {
	raw := "slk-" + channelID + "-" + slackTS
	var sb strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '~' || r == '-' {
			sb.WriteRune(r)
		} else {
			sb.WriteByte('_')
		}
	}
	out := sb.String()
	if len(out) > 64 {
		out = out[:64]
	}
	return out
}

func newOpID(prefix string) string {
	var raw [8]byte
	_, _ = rand.Read(raw[:])
	return prefix + "-" + hex.EncodeToString(raw[:])
}
