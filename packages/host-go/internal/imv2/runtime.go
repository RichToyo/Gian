package imv2

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/core"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
	"github.com/RichToyo/Gian-IM/pkg/sdk/sqlitequeue"
	"github.com/RichToyo/Gian-IM/pkg/store"
	v2sqlite "github.com/RichToyo/Gian-IM/pkg/store/sqlite"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/lanes"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

const (
	// DefaultLocalOwnerID matches V1's default local human member ID.
	DefaultLocalOwnerID = "mem_local_owner"
	// DefaultLocalCompanyID is the company scope used in standalone local mode.
	DefaultLocalCompanyID = "local"
	// DefaultLocalHostID is used when neither enrollment DeviceID nor DataDir is available.
	DefaultLocalHostID = "local-host"

	maxWokenCacheEntries   = 4096
	minReconnectBackoff    = 250 * time.Millisecond
	maxReconnectBackoff    = 30 * time.Second
	minBotReconcileBackoff = 2 * time.Second
	maxBotReconcileBackoff = 5 * time.Minute
	remoteDirSyncInterval  = 30 * time.Second
	remoteDirMinRefreshGap = 2 * time.Second
	wakeAttachmentTimeout  = 30 * time.Second
)

// Mode distinguishes standalone local SQLite mode from enrolled remote mode.
type Mode string

const (
	ModeLocal  Mode = "local"
	ModeRemote Mode = "remote"
)

// LocalBot describes a PA bot hosted on this machine for placement tagging and wakes.
type LocalBot struct {
	ID          string
	MemberID    string
	Handle      string
	DisplayName string
	AvatarURL   string
}

// RemoteMemberInfo holds cached directory metadata fetched from V1 GET /v1/members.
type RemoteMemberInfo struct {
	ID           string
	Kind         im.MemberKind
	Status       im.MemberStatus
	Handle       string
	DisplayName  string
	AvatarURL    string
	HostDeviceID string
	HostLabel    string
	Metadata     json.RawMessage
}

// FailedMessage records a terminally failed offline queued message for UI projection.
type FailedMessage struct {
	Cmd   contract.SendMessageCmd
	Error string
	At    time.Time
}

// ReceiptEvent is published on the in-process event bus under topic "im:receipt"
// whenever a bot receipt phase transitions, allowing embedded bridges (such as the
// local Slack bridge) to drive live thinking/completion indicators without polling.
type ReceiptEvent struct {
	ConversationID string          `json:"conversation_id"`
	MessageID      string          `json:"message_id"`
	RootID         string          `json:"root_id,omitempty"`
	BotMemberID    string          `json:"bot_member_id"`
	LocalBotID     string          `json:"local_bot_id,omitempty"`
	Phase          im.ReceiptPhase `json:"phase"`
	StatusDetail   string          `json:"status_detail,omitempty"`
}

// WakeFunc matches im.BotWakeDriver.WakeBot so cmd/gian-host can inject
// imBotWakeAdapter directly without introducing an import cycle.
type WakeFunc func(ctx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error)

// Options configures an imv2.Runtime instance.
type Options struct {
	DataDir           string
	LocalHostID       string
	StandaloneHostID  string
	CompanyID         string
	OwnerMemberID     string
	RemoteURLOverride string
	QueuePath         string
	StatePath         string
	LocalDBPath       string
	V1DBPath          string
	Account           *im.AccountRecord
	IMStore           *im.Store
	PAEngine          *pa.Engine
	KeyStore          im.KeyStore
	// SignRequest optionally overrides device-key signing (used in tests).
	SignRequest    func(*http.Request, []byte) error
	HTTPClient     *http.Client
	WSHub          im.WSBroadcaster
	Bus            im.EventPublisher
	WakeFunc        WakeFunc
	// Wakes makes wake-ups survive a restart. Those older than WakeMaxAge at the start are missed.
	Wakes           *imwake.Store
	WakeMaxAge      time.Duration
	OnExplicitPost  func(botID, convID, rootID string)
	OnOwnerReaction func(ctx context.Context, messageID, emoji string, added bool)
	OnDelivered     func(contract.Message)
	OnFailed       func(contract.SendMessageCmd, *contract.Error)
	Logger         *slog.Logger
}

type runtimeSnapshot struct {
	mode          Mode
	companyID     string
	localHostID   string
	owner         contract.Actor
	serverURL     string
	deviceID      string
	deviceLabel   string
	handle        string
	displayName   string
	enrollmentID  string
	client        sdk.Client
	remote        *sdk.Remote
	historyEvents *sdk.Remote
	companyClient *im.CompanyClient
	state         *syncStateStore
	connState     im.ConnectionState
	authFailed    bool
	lastError     string
}

// Runtime manages the lifecycle of the Gian-IM V2 Go SDK client in either
// standalone local mode or enrolled remote mode, including background event
// synchronization, offline queue replay, WS broadcasting, and PA bot wakes.
type Runtime struct {
	channelInitMu    sync.RWMutex
	dataDir          string
	standaloneHostID string
	queuePath        string
	statePath        string
	localDBPath      string
	v1DBPath         string
	attachmentDir    string

	imStore        *im.Store
	keyStore       im.KeyStore
	paEngine       *pa.Engine
	httpClient     *http.Client
	signOverride   func(*http.Request, []byte) error
	wsHub          im.WSBroadcaster
	evBus          im.EventPublisher
	wakeFn         WakeFunc
	slackSolo      func(context.Context, contract.Message) (string, bool)
	onExplicitPost  func(botID, convID, rootID string)
	onOwnerReaction func(ctx context.Context, messageID, emoji string, added bool)
	onDelivered     func(contract.Message)
	onFailed       func(contract.SendMessageCmd, *contract.Error)
	logger         *slog.Logger

	revision    atomic.Uint64
	sf          singleflightGroup
	reconcileMu sync.Mutex

	reactionWrites sync.Map // (conversation, message, actor, emoji) -> completion channel
	draftLocks     [64]sync.Mutex

	mu sync.RWMutex
	mode                Mode
	companyID           string
	companyIDAuth       bool // true once companyID came from explicit option or GET /v1/me
	localHostID         string
	owner               contract.Actor
	serverURL           string
	deviceID            string
	deviceLabel         string
	handle              string
	displayName         string
	enrollmentID        string

	client          sdk.Client
	localClient     sdk.Client
	remote          *sdk.Remote
	historyEvents   *sdk.Remote
	companyClient   *im.CompanyClient
	localStore      *v2sqlite.Store
	localClockStore *clockedLocalStore
	// messageSearch is nil when the index could not be opened.
	messageSearch *messageSearchIndex
	// history is nil when the database can only be read through the SDK.
	history       *messageHistory
	localConvs      map[string]bool // presence means verified; false is a local store miss
	routeEpoch    uint64
	routePending  map[string]chan struct{}
	queue         *sqlitequeue.Queue
	state         *syncStateStore

	connState              im.ConnectionState
	authFailed             bool
	lastError              string
	reconcileFailCount     int
	reconcileNextAllowedAt time.Time
	held                   atomic.Bool
	localBots               map[string]LocalBot                // keyed by MemberID ("bot_<id>" or remote ID)
	botsByID                map[string]LocalBot                // keyed by PA bot ID ("<id>")
	deletedBotNames         map[string]string                  // localBotID -> last known display name ("" if unknown)
	slackMembers            map[string]RemoteMemberInfo
	slackBotAvatars         map[string]SlackBotAvatarState // localBotID -> Slack avatar sync provenance
	slackChannels           map[string]bool
	slackBackfillTSRepaired bool
	remoteMembers       map[string]RemoteMemberInfo        // keyed by MemberID
	lastRemoteSyncAt    time.Time
	lastRemoteAttemptAt time.Time
	lastRemoteFailed    bool
	lastHumanAttemptAt  time.Time
	lastHumanFailed     bool
	convListCache       []contract.Conversation
	convListValid       bool
	convListFetchedAt   time.Time
	convCache           map[string]contract.Conversation
	memberCache         map[string][]contract.Member
	memberFetchedAt     map[string]time.Time
	msgCache            map[string][]contract.Message
	msgFetchedAt        map[string]time.Time
	readCursorCache       map[string]contract.ReadCursor
	readCursorValid       map[string]bool
	threadReadCursorCache map[threadCursorKey]contract.ThreadReadCursor
	pendingMsgs         map[string]map[string]contract.Message // convID -> clientMsgID -> Message
	failedMsgs          map[string]map[string]FailedMessage    // convID -> clientMsgID -> FailedMessage
	receipts            map[string]map[string]im.Receipt       // convID -> msgID\x00botMemberID -> Receipt
	hostJoined          map[string]bool                        // per-host opt-in joined conversation IDs
	botDMVisibility     map[string]im.BotDMVisibility          // localBotID -> "private" | "public"
	homeDoneMem         map[string]bool
	profileMem          *im.OwnerProfile
	wokenKeys           map[string]struct{}
	wokenOrder          []string
	wakes               *lanes.Lanes // one lane per assistant
	filedWakes          sync.Map     // those in a lane, by message and assistant
	postingComposers    sync.Map     // (conversation, client message ID) -> local composer JSON during send
	wakeStore           *imwake.Store
	wakeMaxAge          time.Duration
	createdAt           time.Time
	afterSeq            int64

	started    bool
	closed     bool
	rootCtx    context.Context
	loopCancel context.CancelFunc
	loopWG     sync.WaitGroup
}

// NewRuntime initializes a V2 Runtime in standalone local mode. Any persisted
// Company IM enrollment is ignored without modifying disk or keychain state.
func NewRuntime(ctx context.Context, opts Options) (*Runtime, error) {
	if strings.TrimSpace(opts.DataDir) == "" && (opts.LocalDBPath == "" || opts.QueuePath == "" || opts.StatePath == "") {
		return nil, errors.New("imv2: DataDir is required")
	}
	if opts.DataDir != "" {
		if err := os.MkdirAll(opts.DataDir, 0o700); err != nil {
			return nil, fmt.Errorf("imv2: create data dir: %w", err)
		}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}

	standaloneHostID := strings.TrimSpace(opts.StandaloneHostID)
	if standaloneHostID == "" && strings.TrimSpace(opts.DataDir) != "" {
		standaloneHostID = im.DeriveDataDirProfileID(opts.DataDir)
	}
	if standaloneHostID == "" {
		standaloneHostID = DefaultLocalHostID
	}

	if opts.Account != nil && opts.Account.State == im.AccountStateEnrolled {
		logger.Info("ignoring retired Company IM enrollment; starting in local mode")
	}
	var deviceID, deviceLabel, ownerID, handle, displayName, enrollmentID string
	if strings.TrimSpace(opts.OwnerMemberID) != "" {
		ownerID = strings.TrimSpace(opts.OwnerMemberID)
	}
	if ownerID == "" {
		ownerID = DefaultLocalOwnerID
	}

	localHostID := strings.TrimSpace(opts.LocalHostID)
	if localHostID == "" {
		localHostID = standaloneHostID
	}

	companyID := DefaultLocalCompanyID
	companyIDAuth := false

	queuePath := opts.QueuePath
	if queuePath == "" && opts.DataDir != "" {
		queuePath = filepath.Join(opts.DataDir, "im-v2-queue.db")
	}
	statePath := opts.StatePath
	if statePath == "" && opts.DataDir != "" {
		statePath = filepath.Join(opts.DataDir, "im-v2-state.db")
	}
	localDBPath := opts.LocalDBPath
	if localDBPath == "" && opts.DataDir != "" {
		localDBPath = filepath.Join(opts.DataDir, "im-v2.db")
	}
	v1DBPath := strings.TrimSpace(opts.V1DBPath)
	if v1DBPath == "" && opts.DataDir != "" {
		v1DBPath = filepath.Join(opts.DataDir, "gian-v2.db")
	}
	attachmentDir := ""
	if opts.DataDir != "" {
		attachmentDir = filepath.Join(opts.DataDir, "im-v2-attachments")
	} else if localDBPath != "" {
		attachmentDir = filepath.Join(filepath.Dir(localDBPath), "im-v2-attachments")
	}

	rt := &Runtime{
		dataDir:          opts.DataDir,
		standaloneHostID: standaloneHostID,
		queuePath:        queuePath,
		statePath:        statePath,
		localDBPath:      localDBPath,
		v1DBPath:         v1DBPath,
		attachmentDir:    attachmentDir,
		imStore:          opts.IMStore,
		keyStore:         opts.KeyStore,
		paEngine:         opts.PAEngine,
		httpClient:       opts.HTTPClient,
		signOverride:     opts.SignRequest,
		wsHub:            opts.WSHub,
		evBus:            opts.Bus,
		wakeFn:           opts.WakeFunc,
		wakeStore:        opts.Wakes,
		wakeMaxAge:       opts.WakeMaxAge,
		createdAt:        time.Now(),
		onExplicitPost:   opts.OnExplicitPost,
		onOwnerReaction:  opts.OnOwnerReaction,
		onDelivered:      opts.OnDelivered,
		onFailed:         opts.OnFailed,
		logger:           logger,
		companyID:        companyID,
		companyIDAuth:    companyIDAuth,
		localHostID:      localHostID,
		owner:            contract.Actor{Kind: contract.Human, ID: ownerID, HostID: localHostID},
		deviceID:         deviceID,
		deviceLabel:      deviceLabel,
		handle:           handle,
		displayName:      displayName,
		enrollmentID:     enrollmentID,
		connState:             im.ConnDisconnected,
		localConvs:            make(map[string]bool),
		localBots:             make(map[string]LocalBot),
		botsByID:              make(map[string]LocalBot),
		deletedBotNames:       make(map[string]string),
		slackBotAvatars:       make(map[string]SlackBotAvatarState),
		remoteMembers:         make(map[string]RemoteMemberInfo),
		convCache:        make(map[string]contract.Conversation),
		memberCache:      make(map[string][]contract.Member),
		memberFetchedAt:  make(map[string]time.Time),
		msgCache:         make(map[string][]contract.Message),
		msgFetchedAt:     make(map[string]time.Time),
		readCursorCache:       make(map[string]contract.ReadCursor),
		readCursorValid:       make(map[string]bool),
		threadReadCursorCache: make(map[threadCursorKey]contract.ThreadReadCursor),
		pendingMsgs:      make(map[string]map[string]contract.Message),
		failedMsgs:       make(map[string]map[string]FailedMessage),
		receipts:         make(map[string]map[string]im.Receipt),
		hostJoined:       make(map[string]bool),
		botDMVisibility:  make(map[string]im.BotDMVisibility),
		homeDoneMem:      make(map[string]bool),
		wokenKeys:        make(map[string]struct{}),
		wakes:            lanes.New(),
	}

	if err := rt.initLocalLocked(ctx); err != nil {
		return nil, err
	}
	return rt, nil
}

func (r *Runtime) initRemoteLocked(
	ctx context.Context,
	remoteURL, deviceID, deviceLabel, ownerID, handle, displayName, companyID, enrollmentID, localHostID string,
	privKeyOverride []byte,
) error {
	normURL, err := im.ValidateServerURL(remoteURL)
	if err != nil {
		return fmt.Errorf("imv2: invalid remote URL: %w", err)
	}
	var priv []byte
	signFn := r.signOverride
	if signFn == nil {
		if len(privKeyOverride) > 0 {
			priv = append([]byte(nil), privKeyOverride...)
		} else {
			if deviceID == "" || r.keyStore == nil {
				return errors.New("imv2: remote URL configured without enrolled device credentials")
			}
			pair, err := r.keyStore.Load()
			if err != nil {
				return fmt.Errorf("imv2: load device signing key: %w", err)
			}
			priv = append([]byte(nil), pair.PrivateKey...)
		}
		dev := deviceID
		signFn = func(req *http.Request, body []byte) error {
			return im.SignRequest(req, dev, priv, body, time.Now().UTC())
		}
	}

	queue, err := sqlitequeue.Open(r.queuePath)
	if err != nil {
		return fmt.Errorf("imv2: open offline queue: %w", err)
	}
	st, err := openSyncStateStore(r.statePath)
	if err != nil {
		_ = queue.Close()
		return err
	}
	scope := normURL + "|" + companyID + "|" + deviceID
	if err := st.BindAccount(ctx, scope); err != nil {
		_ = st.Close()
		_ = queue.Close()
		return fmt.Errorf("imv2: bind sync state account: %w", err)
	}
	afterSeq, err := st.AfterSeq(ctx)
	if err != nil {
		_ = st.Close()
		_ = queue.Close()
		return fmt.Errorf("imv2: load after_seq: %w", err)
	}

	remoteHTTP := r.remoteHTTPClient()
	remoteClient, err := sdk.NewRemote(sdk.RemoteConfig{
		BaseURL:     normURL,
		SignRequest: signFn,
		HTTPClient:  remoteHTTP,
		Queue:       queue,
		LocalHostID: localHostID,
		OnPending: func(msg contract.Message) {
			r.handlePending(msg)
		},
		OnDelivered: func(msg contract.Message) {
			r.handleDelivered(msg)
		},
		OnFailed: func(cmd contract.SendMessageCmd, reason *contract.Error) {
			r.handleFailed(cmd, reason)
		},
	})
	if err != nil {
		_ = st.Close()
		_ = queue.Close()
		return fmt.Errorf("imv2: init remote sdk client: %w", err)
	}

	var cc *im.CompanyClient
	if c, cErr := im.NewCompanyClient(im.CompanyClientOptions{
		BaseURL:    normURL,
		HTTPClient: remoteHTTP,
	}); cErr == nil {
		if len(priv) > 0 && deviceID != "" && ownerID != "" {
			c.SetCredentialsForEnrollment(enrollmentID, deviceID, ownerID, priv)
		}
		cc = c
	}

	if r.localDBPath != "" {
		if err := r.openLocalStoreLocked(ctx); err != nil {
			_ = st.Close()
			_ = queue.Close()
			return err
		}
	}

	r.mode = ModeRemote
	r.serverURL = normURL
	r.deviceID = deviceID
	r.deviceLabel = deviceLabel
	r.handle = handle
	r.displayName = displayName
	r.companyID = companyID
	r.enrollmentID = enrollmentID
	r.localHostID = localHostID
	r.owner = contract.Actor{Kind: contract.Human, ID: ownerID, HostID: localHostID}
	r.remote = remoteClient
	// The SDK observes membership events during replay. Keep historical reads
	// separate so they cannot invalidate live offline-send permissions.
	r.historyEvents, _ = sdk.NewRemote(sdk.RemoteConfig{
		BaseURL: normURL, SignRequest: signFn, HTTPClient: remoteHTTP, LocalHostID: localHostID,
	})
	if r.localClient != nil {
		r.client = newSplitClient(r, r.localClient, remoteClient)
	} else {
		r.client = remoteClient
	}
	r.companyClient = cc
	r.queue = queue
	r.state = st
	r.afterSeq = afterSeq
	r.clearAuthAndBackoffLocked()
	r.held.Store(false)
	if joined, jErr := st.ListHostJoined(ctx); jErr == nil {
		r.hostJoined = joined
	} else {
		r.hostJoined = make(map[string]bool)
	}
	if cachedMembers, cErr := st.GetCachedRemoteMembers(ctx, scope); cErr == nil && len(cachedMembers) > 0 {
		for _, cm := range cachedMembers {
			if cm.ID != "" {
				r.remoteMembers[cm.ID] = cm
			}
		}
	}
	_, _ = r.repairLocalDMsLocked(ctx)
	_, _ = r.repairSlackBackfillTimestampsLocked(ctx)
	return nil
}

func (r *Runtime) openLocalStoreLocked(ctx context.Context) error {
	r.resetRoutesLocked()
	if r.localStore != nil && r.localClient != nil {
		if lc, err := r.localClient.ListConversations(ctx, DefaultLocalCompanyID); err == nil {
			r.recordLocalConversationsLocked(lc)
		}
		return nil
	}
	localStore, err := v2sqlite.Open(r.localDBPath)
	if err != nil {
		return fmt.Errorf("imv2: open local store: %w", err)
	}
	if r.attachmentDir != "" {
		_ = os.MkdirAll(r.attachmentDir, 0o700)
	}
	clockStore := &clockedLocalStore{Store: localStore}
	coreSvc := core.New(clockStore, clockStore, nil)
	localClient := sdk.NewLocal(coreSvc, sdk.LocalOptions{
		CompanyID:     DefaultLocalCompanyID,
		LocalHostID:   r.standaloneHostID,
		AttachmentDir: r.attachmentDir,
	})
	r.localStore = localStore
	r.localClockStore = clockStore
	r.localClient = localClient
	if index, sErr := openMessageSearchIndex(ctx, r.localDBPath, clockStore, r.logger); sErr == nil {
		clockStore.wrote = index.noteWrite
		r.messageSearch = index
	} else if r.logger != nil {
		// IM works without it; only searching all conversations at once does not.
		r.logger.Warn("imv2 message search is unavailable", "error", sanitizeErr(sErr))
	}
	if history, hErr := openMessageHistory(r.localDBPath, clockStore, r.logger); hErr == nil {
		clockStore.history.Store(history)
		r.history = history
	} else if r.logger != nil {
		// IM works without it, by reading whole conversations.
		r.logger.Warn("imv2 reads whole conversations", "error", sanitizeErr(hErr))
	}
	if lc, lErr := localClient.ListConversations(ctx, DefaultLocalCompanyID); lErr == nil {
		r.recordLocalConversationsLocked(lc)
	}
	return nil
}

func (r *Runtime) recordLocalConversationsLocked(convs []contract.Conversation) {
	if r.localConvs == nil {
		r.localConvs = make(map[string]bool)
	}
	for _, c := range convs {
		if c.ID != "" {
			r.localConvs[c.ID] = true
		}
	}
}

func (r *Runtime) resetRoutesLocked() {
	r.routeEpoch++
	r.localConvs = make(map[string]bool)
	r.routePending = nil
}

func (r *Runtime) routeVersion() uint64 {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.routeEpoch
}

// Only a complete local catalog can prove that a remote ID is absent locally.
// Never publish a snapshot that raced a mutation or a profile switch.
func (r *Runtime) recordRoutes(epoch uint64, local, remote []contract.Conversation) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if epoch != r.routeEpoch {
		return
	}
	r.routeEpoch++
	if r.localConvs == nil {
		r.localConvs = make(map[string]bool)
	}
	for id, wasLocal := range r.localConvs {
		if wasLocal {
			delete(r.localConvs, id)
		}
	}
	for _, c := range remote {
		if c.ID != "" {
			r.localConvs[c.ID] = false
		}
	}
	r.recordLocalConversationsLocked(local)
}

func (r *Runtime) markLocalConversation(convID string) {
	cid := strings.TrimSpace(convID)
	if cid == "" {
		return
	}
	r.mu.Lock()
	if r.localConvs == nil {
		r.localConvs = make(map[string]bool)
	}
	r.routeEpoch++
	r.localConvs[cid] = true
	r.mu.Unlock()
}

func (r *Runtime) unmarkLocalConversation(convID string) {
	cid := strings.TrimSpace(convID)
	if cid == "" {
		return
	}
	r.mu.Lock()
	r.routeEpoch++
	delete(r.localConvs, cid)
	r.mu.Unlock()
}

func (r *Runtime) initLocalLocked(ctx context.Context) error {
	if err := r.openLocalStoreLocked(ctx); err != nil {
		return err
	}
	var st *syncStateStore
	if r.statePath != "" {
		if opened, sErr := openSyncStateStore(r.statePath); sErr == nil {
			st = opened
		}
	}
	r.mode = ModeLocal
	r.serverURL = ""
	r.deviceID = ""
	r.deviceLabel = ""
	r.enrollmentID = ""
	r.companyID = DefaultLocalCompanyID
	r.companyIDAuth = false
	r.localHostID = r.standaloneHostID
	if r.owner.ID == "" || r.mode == ModeLocal {
		ownerID := r.owner.ID
		if ownerID == "" || !strings.HasPrefix(ownerID, "mem_local_") {
			ownerID = DefaultLocalOwnerID
		}
		r.owner = contract.Actor{Kind: contract.Human, ID: ownerID, HostID: r.localHostID}
	}
	r.remote = nil
	r.historyEvents = nil
	r.companyClient = nil
	r.queue = nil
	r.state = st
	r.afterSeq = 0
	r.clearAuthAndBackoffLocked()
	r.connState = im.ConnDisconnected
	r.held.Store(false)
	if st != nil {
		if joined, jErr := st.ListHostJoined(ctx); jErr == nil {
			r.hostJoined = joined
		} else {
			r.hostJoined = make(map[string]bool)
		}
	} else {
		r.hostJoined = make(map[string]bool)
	}
	r.client = r.localClient
	r.maybeAutoImportFromV1Locked(ctx)
	_, _ = r.repairLocalDMsLocked(ctx)
	_, _ = r.repairSlackBackfillTimestampsLocked(ctx)
	return nil
}

// activeLocalBotIDsForV1 returns the active local PA bot IDs when PAEngine is
// available, or nil when PAEngine is absent or ListBots fails. Callers treat
// nil fail-closed: with no V1 pa_bots catalog either, RepairLocalDMs removes
// and archives nothing.
func (r *Runtime) activeLocalBotIDsForV1(ctx context.Context) map[string]bool {
	if r.paEngine == nil {
		return nil
	}
	bots, err := r.paEngine.ListBots(ctx)
	if err != nil {
		return nil
	}
	active := make(map[string]bool, len(bots))
	for _, b := range bots {
		if strings.TrimSpace(b.DeletedAt) == "" && strings.TrimSpace(b.ID) != "" {
			active[b.ID] = true
		}
	}
	return active
}

func (r *Runtime) maybeAutoImportFromV1Locked(ctx context.Context) {
	if r.client == nil || r.state == nil || strings.TrimSpace(r.v1DBPath) == "" {
		return
	}
	done, err := r.state.V1ImportDone(ctx)
	if err != nil || done {
		return
	}
	info, statErr := os.Stat(r.v1DBPath)
	if statErr != nil || info.IsDir() {
		return
	}
	rep, impErr := ImportFromV1(ctx, r.v1DBPath, r.client, ImportOptions{
		CompanyID:         r.companyID,
		OwnerMemberID:     r.owner.ID,
		LocalHostID:       r.localHostID,
		ActiveLocalBotIDs: r.activeLocalBotIDsForV1(ctx),
	})
	if impErr != nil {
		if r.logger != nil {
			r.logger.Warn("imv2 automatic V1 import failed", "v1_db", r.v1DBPath, "error", sanitizeErr(impErr))
		}
		return
	}
	for _, cid := range rep.ImportedConversationIDs {
		if strings.TrimSpace(cid) == "" {
			continue
		}
		if r.hostJoined == nil {
			r.hostJoined = make(map[string]bool)
		}
		r.hostJoined[cid] = true
		_ = r.state.MarkHostJoined(ctx, cid)
	}
	if err := r.state.MarkV1ImportDone(ctx); err != nil && r.logger != nil {
		r.logger.Warn("imv2 record V1 import marker failed", "error", sanitizeErr(err))
	}
	if r.logger != nil && (rep.Conversations > 0 || rep.Messages > 0) {
		r.logger.Info("imv2 imported local V1 history", "conversations", rep.Conversations, "messages", rep.Messages, "reactions", rep.Reactions, "read_cursors", rep.ReadCursors)
	}
}

// RepairLocalDMs runs the safe idempotent repair pass over the local SQLite IM
// store to backfill missing dm_key values, hide 0-message duplicate DMs, and
// hide deleted-bot DMs or ghost channel members without deleting messages.
func (r *Runtime) RepairLocalDMs(ctx context.Context) (RepairReport, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.repairLocalDMsLocked(ctx)
}

func (r *Runtime) repairLocalDMsLocked(ctx context.Context) (RepairReport, error) {
	var st store.Store
	if r.localClockStore != nil {
		st = r.localClockStore
	} else if r.localStore != nil {
		st = r.localStore
	}
	if st == nil {
		return RepairReport{}, nil
	}
	rep, err := RepairLocalDMs(ctx, st, RepairLocalDMsOptions{
		CompanyID:         DefaultLocalCompanyID,
		OwnerMemberID:     DefaultLocalOwnerID,
		V1DBPath:          r.v1DBPath,
		ActiveLocalBotIDs: r.activeLocalBotIDsForV1(ctx),
	})
	if err != nil {
		if r.logger != nil {
			r.logger.Warn("imv2 local DM repair failed", "error", sanitizeErr(err))
		}
		return rep, err
	}
	for _, cid := range rep.HiddenConvIDs {
		delete(r.hostJoined, cid)
		if r.state != nil {
			_ = r.state.UnmarkHostJoined(ctx, cid)
		}
	}
	if rep.DMKeysBackfilled > 0 || rep.DuplicatesHidden > 0 || rep.DeletedBotDMsHidden > 0 || rep.GhostMembersRemoved > 0 {
		r.convListValid = false
		r.convListCache = nil
		r.convCache = make(map[string]contract.Conversation)
		r.memberCache = make(map[string][]contract.Member)
		if r.logger != nil {
			r.logger.Info("imv2 repaired local DMs",
				"dm_keys_backfilled", rep.DMKeysBackfilled,
				"duplicates_hidden", rep.DuplicatesHidden,
				"deleted_bot_dms_hidden", rep.DeletedBotDMsHidden,
				"ghost_members_removed", rep.GhostMembersRemoved,
			)
		}
	}
	return rep, nil
}

// RepairSlackBackfillTimestamps runs the one-time idempotent repair that sets
// created_at to the original Slack ts on pre-#91 Slack-backfilled (slk-history-*)
// messages. Subsequent calls are a no-op once recorded in im-v2-state.db.
func (r *Runtime) RepairSlackBackfillTimestamps(ctx context.Context) (SlackTimestampRepairReport, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.repairSlackBackfillTimestampsLocked(ctx)
}

func (r *Runtime) repairSlackBackfillTimestampsLocked(ctx context.Context) (SlackTimestampRepairReport, error) {
	if r.slackBackfillTSRepaired {
		return SlackTimestampRepairReport{Skipped: true}, nil
	}
	if r.state != nil {
		done, err := r.state.SlackBackfillTimestampsRepaired(ctx)
		if err != nil {
			if r.logger != nil {
				r.logger.Warn("imv2 check slack backfill timestamp repair marker failed", "error", sanitizeErr(err))
			}
			return SlackTimestampRepairReport{}, err
		}
		if done {
			r.slackBackfillTSRepaired = true
			return SlackTimestampRepairReport{Skipped: true}, nil
		}
	}
	var st store.Store
	if r.localClockStore != nil {
		st = r.localClockStore
	} else if r.localStore != nil {
		st = r.localStore
	}
	if st == nil {
		return SlackTimestampRepairReport{}, nil
	}
	rep, err := RepairSlackBackfillTimestamps(ctx, st, DefaultLocalCompanyID)
	if err != nil {
		if r.logger != nil {
			r.logger.Warn("imv2 slack backfill timestamp repair failed", "error", sanitizeErr(err))
		}
		return rep, err
	}
	r.slackBackfillTSRepaired = true
	if r.state != nil {
		if mErr := r.state.MarkSlackBackfillTimestampsRepaired(ctx); mErr != nil && r.logger != nil {
			r.logger.Warn("imv2 record slack backfill timestamp repair marker failed", "error", sanitizeErr(mErr))
		}
	}
	if rep.MessagesUpdated > 0 {
		r.msgCache = make(map[string][]contract.Message)
		r.msgFetchedAt = make(map[string]time.Time)
		if r.history != nil {
			r.history.forgetOrder()
		}
		if r.logger != nil {
			r.logger.Info("imv2 repaired pre-#91 Slack backfill timestamps",
				"messages_scanned", rep.MessagesScanned,
				"messages_updated", rep.MessagesUpdated,
			)
		}
	}
	return rep, nil
}

func (r *Runtime) snapshot() runtimeSnapshot {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return runtimeSnapshot{
		mode:          r.mode,
		companyID:     r.companyID,
		localHostID:   r.localHostID,
		owner:         r.owner,
		serverURL:     r.serverURL,
		deviceID:      r.deviceID,
		deviceLabel:   r.deviceLabel,
		handle:        r.handle,
		displayName:   r.displayName,
		enrollmentID:  r.enrollmentID,
		client:        r.client,
		remote:        r.remote,
		historyEvents: r.historyEvents,
		companyClient: r.companyClient,
		state:         r.state,
		connState:     r.connState,
		authFailed:    r.authFailed,
		lastError:     r.lastError,
	}
}

// Mode reports whether the runtime is in standalone local or enrolled remote mode.
func (r *Runtime) Mode() Mode {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.mode
}

// CompanyID returns the active company/workspace scope.
func (r *Runtime) CompanyID() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.companyID
}

// LocalHostID returns the stable host placement ID used for local fallback eligibility and wake routing.
func (r *Runtime) LocalHostID() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.localHostID
}

// Owner returns the local human owner's actor identity.
func (r *Runtime) Owner() contract.Actor {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.owner
}

// Client returns the underlying Gian-IM V2 SDK client.
func (r *Runtime) Client() sdk.Client {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.client
}

// LocalClient returns the strictly local SQLite IM V2 SDK client (always available
// for local-only DMs and local channels, even when enrolled to a remote VPS).
func (r *Runtime) LocalClient() sdk.Client {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.localClient
}

type localMessageTimeCtxKey struct{}

func withLocalMessageTime(ctx context.Context, ts time.Time) context.Context {
	if ts.IsZero() {
		return ctx
	}
	return context.WithValue(ctx, localMessageTimeCtxKey{}, ts.UTC())
}

// clockedLocalStore wraps v2sqlite.Store as both store.Store and core.Clock so
// historical backfill writes preserve their original timestamps atomically
// inside core.Service's single-writer transaction without affecting concurrent
// live writes.
type clockedLocalStore struct {
	*v2sqlite.Store
	mu      sync.Mutex
	active  time.Time
	waiting atomic.Int32 // writes that wait for mu
	wrote   func()       // told after each committed transaction
	history atomic.Pointer[messageHistory]
}

// serialize runs fn between two write transactions of this store.
func (c *clockedLocalStore) serialize(fn func() error) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return fn()
}

// contended reports whether a message write waits for serialize to end.
func (c *clockedLocalStore) contended() bool { return c.waiting.Load() > 0 }

func (c *clockedLocalStore) Update(ctx context.Context, fn func(store.Tx) error) error {
	c.waiting.Add(1)
	c.mu.Lock()
	c.waiting.Add(-1)
	defer c.mu.Unlock()
	if ts, ok := ctx.Value(localMessageTimeCtxKey{}).(time.Time); ok && !ts.IsZero() {
		c.active = ts
	} else {
		c.active = time.Time{}
	}
	defer func() { c.active = time.Time{} }()
	err := c.Store.Update(ctx, fn)
	if err == nil && c.wrote != nil {
		c.wrote()
	}
	return err
}

func (c *clockedLocalStore) Now() time.Time {
	if !c.active.IsZero() {
		return c.active
	}
	return time.Now().UTC()
}

// SendLocalMessageAt sends a message into the strictly local SQLite IM plane
// using createdAt as the stored creation timestamp when non-zero.
func (r *Runtime) SendLocalMessageAt(ctx context.Context, cmd contract.SendMessageCmd, createdAt time.Time) (contract.Message, error) {
	lc := r.LocalClient()
	if lc == nil {
		return contract.Message{}, &contract.Error{Code: contract.Unavailable, Message: "local IM store unavailable"}
	}
	return lc.SendMessage(withLocalMessageTime(ctx, createdAt), cmd)
}

// LocalCompanyID returns the company scope used by the local SQLite plane.
func (r *Runtime) LocalCompanyID() string {
	return DefaultLocalCompanyID
}

// LocalOwner returns the stable local human owner actor for local-only conversations.
func (r *Runtime) LocalOwner() contract.Actor {
	r.mu.RLock()
	ownerID := r.owner.ID
	hostID := r.standaloneHostID
	r.mu.RUnlock()
	if !strings.HasPrefix(ownerID, "mem_local_") {
		ownerID = DefaultLocalOwnerID
	}
	return contract.Actor{Kind: contract.Human, ID: ownerID, HostID: hostID}
}

// IsLocalConversation reports whether convID lives strictly in the local SQLite store
// rather than on the remote VPS Gian-IM server.
func (r *Runtime) IsLocalConversation(convID string) bool {
	// Compatibility for callers without a request (the Slack event adapter).
	return r.isLocalConversation(context.Background(), convID)
}

func (r *Runtime) isLocalConversation(ctx context.Context, convID string) bool {
	local, _ := r.resolveRoute(ctx, convID)
	return local
}

func (r *Runtime) resolveRoute(ctx context.Context, convID string) (bool, error) {
	cid := strings.TrimSpace(convID)
	if cid == "" {
		return false, nil
	}
	r.mu.RLock()
	local, cached := r.localConvs[cid]
	localOnly := r.mode == ModeLocal
	r.mu.RUnlock()
	if cached || localOnly {
		return localOnly || local, nil
	}
	for {
		r.mu.Lock()
		if r.mode == ModeLocal {
			r.mu.Unlock()
			return true, nil
		}
		if local, ok := r.localConvs[cid]; ok || r.localClient == nil {
			r.mu.Unlock()
			return local, nil
		}
		// Members and messages may arrive concurrently on a cold history read.
		if pending := r.routePending[cid]; pending != nil {
			r.mu.Unlock()
			select {
			case <-ctx.Done():
				return false, ctx.Err()
			case <-pending:
				continue
			}
		}
		if r.routePending == nil {
			r.routePending = make(map[string]chan struct{})
		}
		done := make(chan struct{})
		r.routePending[cid] = done
		lc, epoch := r.localClient, r.routeEpoch
		r.mu.Unlock()

		_, err := lc.GetConversation(ctx, cid)
		local := err == nil
		var ce *contract.Error
		if errors.As(err, &ce) && ce.Code == contract.NotFound {
			err = nil
		}

		r.mu.Lock()
		if r.routePending[cid] == done {
			delete(r.routePending, cid)
		}
		close(done)
		if err == nil && epoch != r.routeEpoch {
			r.mu.Unlock()
			continue
		}
		if err == nil {
			if r.localConvs == nil {
				r.localConvs = make(map[string]bool)
			}
			r.localConvs[cid] = local
		}
		r.mu.Unlock()
		return local, err
	}
}

func (r *Runtime) localActorFor(actor contract.Actor) contract.Actor {
	if actor.ID == "" {
		return actor
	}
	if r.isOwnerMemberID(actor.ID) {
		return r.LocalOwner()
	}
	if bot, ok := r.lookupLocalBot(actor.ID); ok {
		return contract.Actor{
			Kind:   contract.Bot,
			ID:     "bot_" + bot.ID,
			HostID: r.standaloneHostID,
		}
	}
	return actor
}

func (r *Runtime) localMemberIDFor(memberID string) string {
	id := strings.TrimSpace(memberID)
	if id == "" {
		return id
	}
	if r.isOwnerMemberID(id) {
		return r.LocalOwner().ID
	}
	if bot, ok := r.lookupLocalBot(id); ok {
		return "bot_" + bot.ID
	}
	return id
}

// ListLocalBots returns a snapshot of all local PA bots registered on this host.
func (r *Runtime) ListLocalBots() []LocalBot {
	return r.listLocalBots()
}

// ListLocalConversations returns all conversations persisted strictly in the local SQLite store.
func (r *Runtime) ListLocalConversations(ctx context.Context) ([]contract.Conversation, error) {
	r.mu.RLock()
	lc, epoch := r.localClient, r.routeEpoch
	r.mu.RUnlock()
	if lc == nil {
		return nil, nil
	}
	convs, err := lc.ListConversations(ctx, DefaultLocalCompanyID)
	if err != nil {
		return nil, err
	}
	r.recordRoutes(epoch, convs, nil)
	return convs, nil
}

// OpenLocalDM opens or creates a strictly local 1:1 DM between the host owner and
// a local PA bot in SQLite (never contacting VPS Gian-IM).
func (r *Runtime) OpenLocalDM(ctx context.Context, botIDOrMemberID string) (contract.Conversation, []contract.Member, error) {
	lc := r.LocalClient()
	if lc == nil {
		return contract.Conversation{}, nil, &contract.Error{Code: contract.Unavailable, Message: "local IM store unavailable"}
	}
	target := strings.TrimSpace(botIDOrMemberID)
	if target == "" {
		return contract.Conversation{}, nil, &contract.Error{Code: contract.Invalid, Message: "bot id required"}
	}
	var peerMemberID string
	if bot, ok := r.lookupLocalBot(target); ok {
		peerMemberID = "bot_" + bot.ID
	} else {
		// Also support resolving by local bot handle.
		lower := strings.ToLower(strings.TrimPrefix(target, "@"))
		for _, lb := range r.listLocalBots() {
			if strings.ToLower(lb.Handle) == lower {
				peerMemberID = "bot_" + lb.ID
				break
			}
		}
	}
	if peerMemberID == "" {
		if strings.HasPrefix(target, "bot_") {
			peerMemberID = target
		} else {
			peerMemberID = "bot_" + target
		}
	}
	owner := r.LocalOwner()
	conv, err := lc.GetOrCreateDM(ctx, contract.GetOrCreateDMCmd{
		OpID:         uuid.NewString(),
		Actor:        owner,
		CompanyID:    DefaultLocalCompanyID,
		PeerMemberID: peerMemberID,
		PeerKind:     contract.Bot,
		PeerHostID:   r.standaloneHostID,
	})
	if err != nil {
		return contract.Conversation{}, nil, err
	}
	r.markLocalConversation(conv.ID)
	r.markHostJoined(ctx, conv.ID)
	r.cacheConversation(conv)
	members, _ := lc.ListMembers(ctx, conv.ID)
	r.cacheMembers(conv.ID, members)
	r.emitChanged("conversations", conv.ID)
	return conv, members, nil
}

// CreateLocalChannel creates a strictly local-only channel in SQLite (never synced to VPS Gian-IM).
func (r *Runtime) CreateLocalChannel(ctx context.Context, name, topic string, memberIDs []string, discoverable bool) (contract.Conversation, []contract.Member, error) {
	lc := r.LocalClient()
	if lc == nil {
		return contract.Conversation{}, nil, &contract.Error{Code: contract.Unavailable, Message: "local IM store unavailable"}
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return contract.Conversation{}, nil, &contract.Error{Code: contract.Invalid, Message: "channel name required"}
	}
	owner := r.LocalOwner()
	r.channelInitMu.RLock()
	defer r.channelInitMu.RUnlock()
	conv, err := lc.CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:         uuid.NewString(),
		Actor:        owner,
		CompanyID:    DefaultLocalCompanyID,
		Kind:         contract.Channel,
		Name:         name,
		Topic:        topic,
		Discoverable: discoverable,
	})
	if err != nil {
		return contract.Conversation{}, nil, err
	}
	r.markLocalConversation(conv.ID)
	for _, mid := range memberIDs {
		mid = strings.TrimSpace(mid)
		if mid == "" || r.isOwnerMemberID(mid) {
			continue
		}
		member := r.memberForID(mid)
		member.Actor = r.localActorFor(member.Actor)
		member.HostID = member.Actor.HostID
		if err := lc.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          owner,
			ConversationID: conv.ID,
			Member:         member,
		}); err != nil {
			return contract.Conversation{}, nil, err
		}
	}
	r.markHostJoined(ctx, conv.ID)
	r.cacheConversation(conv)
	members, _ := lc.ListMembers(ctx, conv.ID)
	r.cacheMembers(conv.ID, members)
	r.emitChanged("conversations", conv.ID)
	return conv, members, nil
}

// LocalChannelMembers waits for initial member writes. The SDK publishes
// conversation.created before the caller can issue its first UpsertMember.
// Concurrent creators share the read lock; no Slack I/O holds either lock.
func (r *Runtime) LocalChannelMembers(ctx context.Context, id string) ([]contract.Member, error) {
	r.channelInitMu.Lock()
	r.channelInitMu.Unlock()
	return r.LocalClient().ListMembers(ctx, id)
}

// Remote returns the underlying *sdk.Remote client, or nil in local mode.
func (r *Runtime) Remote() *sdk.Remote {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.remote
}

// CompanyClient returns the V1 company REST client when enrolled, or nil.
func (r *Runtime) CompanyClient() *im.CompanyClient {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.companyClient
}

// Revision returns the monotonic change revision counter.
func (r *Runtime) Revision() uint64 {
	return r.revision.Load()
}

// IsHostJoined reports whether conversationID has been explicitly joined on this host.
func (r *Runtime) IsHostJoined(conversationID string) bool {
	return r.isHostJoined(conversationID)
}

func (r *Runtime) isHostJoined(conversationID string) bool {
	cid := strings.TrimSpace(conversationID)
	if cid == "" {
		return false
	}
	r.mu.RLock()
	ok := r.hostJoined[cid]
	r.mu.RUnlock()
	return ok
}

func (r *Runtime) hostJoinedSet() map[string]bool {
	r.mu.RLock()
	out := make(map[string]bool, len(r.hostJoined))
	for cid, ok := range r.hostJoined {
		if ok {
			out[cid] = true
		}
	}
	r.mu.RUnlock()
	return out
}

func (r *Runtime) markHostJoined(ctx context.Context, conversationID string) {
	cid := strings.TrimSpace(conversationID)
	if cid == "" {
		return
	}
	r.mu.Lock()
	if r.hostJoined == nil {
		r.hostJoined = make(map[string]bool)
	}
	r.hostJoined[cid] = true
	st := r.state
	r.mu.Unlock()
	if st != nil {
		_ = st.MarkHostJoined(ctx, cid)
	}
}

func (r *Runtime) unmarkHostJoined(ctx context.Context, conversationID string) {
	cid := strings.TrimSpace(conversationID)
	if cid == "" {
		return
	}
	r.mu.Lock()
	delete(r.hostJoined, cid)
	st := r.state
	r.mu.Unlock()
	if st != nil {
		_ = st.UnmarkHostJoined(ctx, cid)
	}
}

func (r *Runtime) filterHostJoined(convs []contract.Conversation) []contract.Conversation {
	joined := r.hostJoinedSet()
	if len(joined) == 0 || len(convs) == 0 {
		return []contract.Conversation{}
	}
	out := make([]contract.Conversation, 0, min(len(convs), len(joined)))
	for _, c := range convs {
		if joined[c.ID] {
			out = append(out, c)
		}
	}
	return out
}

func (r *Runtime) resolveLocalBotID(rawID string) (localBotID string, memberID string) {
	id := strings.TrimSpace(rawID)
	if id == "" {
		return "", ""
	}
	if lb, ok := r.lookupLocalBot(id); ok {
		return lb.ID, lb.MemberID
	}
	trimmed := strings.TrimPrefix(id, "bot_")
	return trimmed, "bot_" + trimmed
}

func (r *Runtime) getLocalBotDMVisibility(ctx context.Context, rawID string) im.BotDMVisibility {
	localID, memberID := r.resolveLocalBotID(rawID)
	if localID == "" {
		return im.BotDMVisibilityPrivate
	}
	r.mu.RLock()
	st := r.state
	memVis, hasMem := r.botDMVisibility[localID]
	r.mu.RUnlock()
	if hasMem && (memVis == im.BotDMVisibilityPublic || memVis == im.BotDMVisibilityPrivate) {
		return memVis
	}
	if st != nil {
		if raw, ok, err := st.GetBotDMVisibility(ctx, localID); err == nil && ok {
			vis := im.BotDMVisibility(raw)
			r.mu.Lock()
			if r.botDMVisibility == nil {
				r.botDMVisibility = make(map[string]im.BotDMVisibility)
			}
			r.botDMVisibility[localID] = vis
			r.mu.Unlock()
			return vis
		}
	}
	if r.imStore != nil {
		for _, candidate := range []string{"bot_" + localID, memberID, localID} {
			if candidate == "" {
				continue
			}
			if pol, err := r.imStore.GetBotDMPolicy(ctx, candidate); err == nil && pol.UpdatedAt != "" {
				if pol.Visibility == im.BotDMVisibilityPublic || pol.Visibility == im.BotDMVisibilityPrivate {
					return pol.Visibility
				}
			}
		}
	}
	return im.BotDMVisibilityPrivate
}

func (r *Runtime) setLocalBotDMVisibility(ctx context.Context, rawID string, vis im.BotDMVisibility, allowedMachines []string, hostMachineID string) error {
	if vis != im.BotDMVisibilityPrivate && vis != im.BotDMVisibilityPublic {
		return &contract.Error{Code: contract.Invalid, Message: "dm_visibility must be private or public"}
	}
	localID, memberID := r.resolveLocalBotID(rawID)
	if localID == "" {
		return &contract.Error{Code: contract.Invalid, Message: "bot id required"}
	}
	snap := r.snapshot()
	if strings.TrimSpace(hostMachineID) == "" {
		hostMachineID = snap.localHostID
	}
	r.mu.Lock()
	if r.botDMVisibility == nil {
		r.botDMVisibility = make(map[string]im.BotDMVisibility)
	}
	r.botDMVisibility[localID] = vis
	st := r.state
	r.mu.Unlock()

	if st != nil {
		if err := st.SetBotDMVisibility(ctx, localID, string(vis)); err != nil {
			return err
		}
	}
	if r.imStore != nil {
		targets := []string{"bot_" + localID}
		if memberID != "" && memberID != "bot_"+localID {
			targets = append(targets, memberID)
		}
		for _, target := range targets {
			_, _ = r.imStore.UpsertBotDMPolicy(ctx, im.BotDMPolicy{
				BotMemberID:       target,
				Visibility:        vis,
				AllowedMachineIDs: allowedMachines,
				HostMachineID:     hostMachineID,
			})
		}
	}
	return nil
}

// Start begins background event streaming (and remote catch-up + queue flush).
func (r *Runtime) Start(ctx context.Context) {
	r.mu.Lock()
	if r.started || r.closed {
		r.mu.Unlock()
		return
	}
	r.started = true
	r.rootCtx = ctx
	r.startLoopLocked()
	r.mu.Unlock()
}

func (r *Runtime) startLoopLocked() {
	if r.closed || r.rootCtx == nil {
		return
	}
	mode := r.mode
	startRemote := mode == ModeRemote && !r.held.Load()
	startLocal := r.localClient != nil
	if !startRemote && !startLocal {
		return
	}
	loopCtx, cancel := context.WithCancel(r.rootCtx)
	r.loopCancel = cancel
	if startLocal {
		r.loopWG.Add(1)
		reader := newLocalReader(loopCtx, r, r.localClient)
		go func() {
			defer r.loopWG.Done()
			reader.run(loopCtx)
		}()
	}
	if index := r.messageSearch; index != nil {
		r.loopWG.Add(1)
		go func() {
			defer r.loopWG.Done()
			index.run(loopCtx)
		}()
	}
	if history := r.history; history != nil {
		r.loopWG.Add(1)
		go func() {
			defer r.loopWG.Done()
			history.run(loopCtx)
		}()
	}
	if startRemote {
		r.loopWG.Add(1)
		go func() {
			defer r.loopWG.Done()
			r.runRemoteSync(loopCtx)
		}()
	}
}

func (r *Runtime) stopLoop() {
	r.mu.Lock()
	cancel := r.loopCancel
	r.loopCancel = nil
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	r.loopWG.Wait()
}

// Close cancels background loops and closes the local SQLite store, queue, and state DB.
func (r *Runtime) Close(ctx context.Context) error {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil
	}
	r.closed = true
	r.mu.Unlock()
	firstErr := r.StopEvents(ctx)

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.queue != nil {
		if err := r.queue.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
		r.queue = nil
	}
	if r.state != nil {
		if err := r.state.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
		r.state = nil
	}
	if r.messageSearch != nil {
		if err := r.messageSearch.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
		r.messageSearch = nil
	}
	if r.history != nil {
		if r.localClockStore != nil {
			r.localClockStore.history.Store(nil)
		}
		if err := r.history.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
		r.history = nil
	}
	if r.localStore != nil {
		if err := r.localStore.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
		r.localStore = nil
		r.localClient = nil
		r.resetRoutesLocked()
	}
	return firstErr
}

// FlushOfflineQueue triggers an immediate replay of queued offline sends in remote mode.
func (r *Runtime) FlushOfflineQueue(ctx context.Context) error {
	rem := r.Remote()
	if rem == nil {
		return nil
	}
	return rem.FlushOfflineQueue(ctx)
}

// isSyntheticLocalBotMemberID reports whether memberID is the local-only fallback
// ("bot_<localBotID>") rather than a server-assigned remote member ID.
func isSyntheticLocalBotMemberID(localBotID, memberID string) bool {
	mid := strings.TrimSpace(memberID)
	return mid == "" || mid == "bot_"+strings.TrimSpace(localBotID)
}

func extractLocalBotIDFromMetadata(meta json.RawMessage) string {
	if len(meta) == 0 {
		return ""
	}
	var obj map[string]any
	if json.Unmarshal(meta, &obj) != nil || obj == nil {
		return ""
	}
	id, _ := obj["local_bot_id"].(string)
	return strings.TrimSpace(id)
}

func extractDMVisibilityFromMetadata(meta json.RawMessage) string {
	if len(meta) == 0 {
		return ""
	}
	var obj map[string]any
	if json.Unmarshal(meta, &obj) != nil || obj == nil {
		return ""
	}
	vis, _ := obj["dm_visibility"].(string)
	return strings.ToLower(strings.TrimSpace(vis))
}

func (r *Runtime) registerLocalBotLocked(bot LocalBot) {
	if prev, ok := r.botsByID[bot.ID]; ok {
		if isSyntheticLocalBotMemberID(bot.ID, bot.MemberID) && !isSyntheticLocalBotMemberID(bot.ID, prev.MemberID) {
			bot.MemberID = prev.MemberID
			if bot.Handle == "" {
				bot.Handle = prev.Handle
			}
		}
		if prev.MemberID != "" && prev.MemberID != bot.MemberID && prev.MemberID != "bot_"+bot.ID {
			delete(r.localBots, prev.MemberID)
		}
	}
	r.localBots[bot.MemberID] = bot
	if alt := "bot_" + bot.ID; alt != bot.MemberID {
		r.localBots[alt] = bot
	}
	r.botsByID[bot.ID] = bot
}

// RegisterLocalBot records a PA bot hosted on this machine so member placement
// tagging and incoming-message wakes recognize it without touching gian-v2.db.
// If the bot already has a server-assigned remote MemberID, a subsequent call
// carrying only the synthetic "bot_<id>" fallback preserves that remote ID.
func (r *Runtime) RegisterLocalBot(bot LocalBot) {
	bot.ID = strings.TrimSpace(bot.ID)
	bot.MemberID = strings.TrimSpace(bot.MemberID)
	if bot.ID == "" && bot.MemberID == "" {
		return
	}
	if bot.ID == "" {
		bot.ID = strings.TrimPrefix(bot.MemberID, "bot_")
	}
	if bot.MemberID == "" {
		bot.MemberID = "bot_" + bot.ID
	}
	r.mu.Lock()
	r.registerLocalBotLocked(bot)
	r.mu.Unlock()
}

// registerRemoteLocalBot updates a local bot's remote MemberID only if the
// runtime is still enrolled in the same enrollment session. This prevents an
// in-flight remote sync or bot reconcile from repopulating stale mem_... IDs
// after Unenroll() has switched back to ModeLocal.
func (r *Runtime) registerRemoteLocalBot(enrollmentID string, bot LocalBot) bool {
	bot.ID = strings.TrimSpace(bot.ID)
	bot.MemberID = strings.TrimSpace(bot.MemberID)
	if bot.ID == "" && bot.MemberID == "" {
		return false
	}
	if bot.ID == "" {
		bot.ID = strings.TrimPrefix(bot.MemberID, "bot_")
	}
	if bot.MemberID == "" {
		bot.MemberID = "bot_" + bot.ID
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.mode != ModeRemote || (enrollmentID != "" && r.enrollmentID != enrollmentID) {
		return false
	}
	r.registerLocalBotLocked(bot)
	return true
}

// UnregisterLocalBot removes a deleted local PA bot from the runtime registry.
func (r *Runtime) UnregisterLocalBot(botID string) (LocalBot, bool) {
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return LocalBot{}, false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	prev, ok := r.botsByID[botID]
	if !ok {
		if alt, ok2 := r.localBots[botID]; ok2 {
			prev = alt
			ok = true
			botID = alt.ID
		} else if alt, ok2 := r.localBots["bot_"+botID]; ok2 {
			prev = alt
			ok = true
			botID = alt.ID
		}
	}
	if !ok {
		return LocalBot{}, false
	}
	delete(r.botsByID, botID)
	delete(r.localBots, "bot_"+botID)
	if prev.MemberID != "" {
		delete(r.localBots, prev.MemberID)
	}
	if name := strings.TrimSpace(prev.DisplayName); name != "" && !strings.HasPrefix(name, "bot_") {
		if r.deletedBotNames == nil {
			r.deletedBotNames = make(map[string]string)
		}
		r.deletedBotNames[botID] = name
	}
	return prev, true
}

// isDeletedLocalBotActor reports whether memberID/hostID refers to a deleted
// local PA bot ("bot_*" on this host, never "slack_*" or another remote host,
// and not currently registered as an active local bot or known remote member).
func (r *Runtime) isDeletedLocalBotActor(memberID, hostID string, snap runtimeSnapshot) bool {
	if !strings.HasPrefix(memberID, "bot_") {
		return false
	}
	host := strings.TrimSpace(hostID)
	if host != "" && host != snap.localHostID && host != r.standaloneHostID {
		return false
	}
	if _, ok := r.lookupLocalBot(memberID); ok {
		return false
	}
	if _, ok := r.lookupRemoteMember(memberID); ok {
		return false
	}
	return true
}

// deletedLocalBotLabel resolves a friendly display label ("<name> (deleted)"
// when the former bot name is known, otherwise "Deleted bot") for historical
// channel messages authored by a deleted local PA bot.
func (r *Runtime) deletedLocalBotLabel(memberID string) string {
	localBotID := strings.TrimPrefix(strings.TrimSpace(memberID), "bot_")
	if localBotID == "" {
		return "Deleted bot"
	}
	r.mu.RLock()
	cached, hasCached := r.deletedBotNames[localBotID]
	paEng := r.paEngine
	v1Path := strings.TrimSpace(r.v1DBPath)
	r.mu.RUnlock()
	if hasCached {
		if cached != "" {
			return cached + " (deleted)"
		}
		return "Deleted bot"
	}
	foundName := ""
	if paEng != nil {
		if name, ok := paEng.LookupDeletedBotName(context.Background(), localBotID); ok {
			if name != "" && name != memberID && !strings.HasPrefix(name, "bot_") {
				foundName = name
			}
		}
	}
	if foundName == "" && v1Path != "" {
		foundName = lookupV1DeletedBotName(context.Background(), v1Path, localBotID, memberID)
	}
	r.mu.Lock()
	if r.deletedBotNames == nil {
		r.deletedBotNames = make(map[string]string)
	}
	r.deletedBotNames[localBotID] = foundName
	r.mu.Unlock()
	if foundName != "" {
		return foundName + " (deleted)"
	}
	return "Deleted bot"
}

func lookupV1DeletedBotName(ctx context.Context, v1DBPath, localBotID, memberID string) string {
	info, err := os.Stat(v1DBPath)
	if err != nil || info.IsDir() {
		return ""
	}
	db, err := openV1ReadOnly(ctx, v1DBPath)
	if err != nil {
		return ""
	}
	defer func() { _ = db.Close() }()
	if hasTable(ctx, db, "pa_bots") && hasColumn(ctx, db, "pa_bots", "name") {
		var name string
		if err := db.QueryRowContext(ctx, `SELECT COALESCE(name, '') FROM pa_bots WHERE id = ?`, localBotID).Scan(&name); err == nil {
			name = strings.TrimSpace(name)
			if name != "" && name != memberID && !strings.HasPrefix(name, "bot_") {
				return name
			}
		}
	}
	if hasTable(ctx, db, "im_members") && hasColumn(ctx, db, "im_members", "display_name") {
		var name string
		if err := db.QueryRowContext(ctx, `SELECT COALESCE(display_name, '') FROM im_members WHERE id = ?`, memberID).Scan(&name); err == nil {
			name = strings.TrimSpace(name)
			if name != "" && name != memberID && !strings.HasPrefix(name, "bot_") {
				return name
			}
		}
	}
	return ""
}

// SyncLocalBot registers a local PA bot and, when enrolled in remote mode,
// immediately publishes or updates it on Gian-IM (Model A auto-publish).
func (r *Runtime) SyncLocalBot(ctx context.Context, bot LocalBot) {
	if r == nil {
		return
	}
	r.RegisterLocalBot(bot)
	if r.Mode() == ModeRemote && strings.TrimSpace(bot.ID) != "" {
		r.publishOrReconcileBots(ctx, []string{strings.TrimSpace(bot.ID)})
		return
	}
	r.emitChanged("bots", "")
}

// RemoveLocalBot unregisters a deleted PA bot and, when enrolled in remote mode,
// offboards its published remote bot member from Gian-IM.
func (r *Runtime) RemoveLocalBot(ctx context.Context, botID string) {
	if r == nil {
		return
	}
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return
	}
	prev, hadLocal := r.UnregisterLocalBot(botID)
	snap := r.snapshot()
	if snap.mode != ModeRemote || snap.companyClient == nil {
		return
	}
	if r.isAuthBlocked() || r.isHeld() {
		if snap.state != nil && snap.deviceID != "" {
			_ = snap.state.DeleteBotRemoteMapping(ctx, snap.deviceID, botID)
		}
		r.emitChanged("bots", "")
		return
	}
	remoteID := ""
	if hadLocal && !isSyntheticLocalBotMemberID(botID, prev.MemberID) {
		remoteID = prev.MemberID
	}
	if remoteID == "" && snap.state != nil && snap.deviceID != "" {
		if m, ok, err := snap.state.GetBotRemoteMapping(ctx, snap.deviceID, botID); err == nil && ok {
			remoteID = m.RemoteMemberID
		}
	}
	if remoteID == "" {
		for _, rm := range r.listRemoteMembersSnapshot() {
			if rm.Kind == im.MemberKindBot && rm.HostDeviceID == snap.deviceID && extractLocalBotIDFromMetadata(rm.Metadata) == botID {
				remoteID = rm.ID
				break
			}
		}
	}
	if remoteID != "" {
		if _, err := snap.companyClient.OffboardBot(ctx, remoteID); err != nil {
			if isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
			} else if r.logger != nil {
				r.logger.Warn("imv2 remote bot offboard failed", "bot_id", botID, "remote_member_id", remoteID, "error", sanitizeErr(err))
			}
		}
	}
	if snap.state != nil && snap.deviceID != "" {
		_ = snap.state.DeleteBotRemoteMapping(ctx, snap.deviceID, botID)
	}
	if !r.isAuthBlocked() {
		_, _ = r.SyncRemoteMembers(ctx)
	}
	r.emitChanged("bots", "")
}

// ReconcileBots publishes/updates all local PA bots (or the named subset) on
// Gian-IM and refreshes the cached remote directory.
func (r *Runtime) ReconcileBots(ctx context.Context, localBotIDs ...string) im.BotsResponse {
	return r.publishOrReconcileBots(ctx, localBotIDs)
}

// EnsureLocalBotPublished guarantees that a local PA bot has been onboarded to
// Gian-IM in remote mode and returns its authoritative member ID.
func (r *Runtime) EnsureLocalBotPublished(ctx context.Context, rawID string) string {
	rawID = strings.TrimSpace(rawID)
	if rawID == "" {
		return ""
	}
	lb, ok := r.lookupLocalBot(rawID)
	if !ok {
		return rawID
	}
	if r.Mode() != ModeRemote {
		return lb.MemberID
	}
	if !isSyntheticLocalBotMemberID(lb.ID, lb.MemberID) {
		return lb.MemberID
	}
	r.publishOrReconcileBots(ctx, []string{lb.ID})
	if updated, ok2 := r.lookupLocalBot(lb.ID); ok2 && updated.MemberID != "" {
		return updated.MemberID
	}
	return lb.MemberID
}

func (r *Runtime) listLocalBots() []LocalBot {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]LocalBot, 0, len(r.botsByID))
	for _, b := range r.botsByID {
		out = append(out, b)
	}
	return out
}

// LookupLocalBot resolves a registered local PA bot by member ID or PA bot ID.
func (r *Runtime) LookupLocalBot(id string) (LocalBot, bool) {
	return r.lookupLocalBot(id)
}

func (r *Runtime) lookupLocalBot(memberID string) (LocalBot, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if b, ok := r.localBots[memberID]; ok {
		return b, true
	}
	if b, ok := r.botsByID[memberID]; ok {
		return b, true
	}
	if trimmed, had := strings.CutPrefix(memberID, "bot_"); had {
		if b, ok := r.botsByID[trimmed]; ok {
			return b, true
		}
	}
	return LocalBot{}, false
}

// Slack peers only enrich the local plane. Never merge them into the
// enrolled company's directory or its persistent refresh snapshots.
// Existing entries are preserved and never deleted; already-known entries keep
// their non-avatar fields intact while refreshing AvatarURL.
func (r *Runtime) SetSlackDirectory(members map[string]RemoteMemberInfo) {
	r.mu.Lock()
	prev := make(map[string]RemoteMemberInfo, len(r.slackMembers))
	for id, m := range r.slackMembers {
		prev[id] = m
	}
	next := make(map[string]RemoteMemberInfo, max(len(r.slackMembers), len(members)))
	for id, existing := range r.slackMembers {
		next[id] = existing
	}
	for id, incoming := range members {
		if existing, exists := next[id]; exists {
			updated := existing
			if updated.DisplayName == "" && incoming.DisplayName != "" {
				updated.DisplayName = incoming.DisplayName
			}
			if updated.Handle == "" && incoming.Handle != "" {
				updated.Handle = incoming.Handle
			}
			if updated.Kind == "" && incoming.Kind != "" {
				updated.Kind = incoming.Kind
			}
			if updated.HostDeviceID == "" && incoming.HostDeviceID != "" {
				updated.HostDeviceID = incoming.HostDeviceID
			}
			if updated.HostLabel == "" && incoming.HostLabel != "" {
				updated.HostLabel = incoming.HostLabel
			}
			if incoming.AvatarURL != "" && isSafeRemoteAvatarURL(incoming.AvatarURL) {
				updated.AvatarURL = incoming.AvatarURL
				updated.Metadata = mergeAvatarMetadata(existing.Metadata, incoming.AvatarURL)
			}
			next[id] = updated
			continue
		}
		if incoming.AvatarURL != "" {
			if isSafeRemoteAvatarURL(incoming.AvatarURL) {
				incoming.Metadata = mergeAvatarMetadata(incoming.Metadata, incoming.AvatarURL)
			} else {
				incoming.AvatarURL = ""
			}
		}
		next[id] = incoming
	}
	changed := remoteMembersChanged(prev, next)
	r.slackMembers = next
	r.mu.Unlock()
	if changed {
		r.emitChanged("member", "")
	}
}

func isSafeRemoteAvatarURL(raw string) bool {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 2048 {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.Host == "" {
		return false
	}
	return !isStrictLoopbackHost(u.Hostname())
}

func mergeAvatarMetadata(existing json.RawMessage, avatarURL string) json.RawMessage {
	avatarURL = strings.TrimSpace(avatarURL)
	if avatarURL == "" {
		return existing
	}
	obj := make(map[string]any)
	if len(existing) > 0 {
		_ = json.Unmarshal(existing, &obj)
	}
	obj["avatar_url"] = avatarURL
	raw, err := json.Marshal(obj)
	if err != nil {
		return existing
	}
	return raw
}

var avatarPaletteColors = []string{"ember", "citron", "moss", "teal", "azure", "plum", "rose", "ink"}

var legacyAvatarColorMap = map[string]string{
	"ember":  "ember",
	"citron": "citron",
	"moss":   "moss",
	"teal":   "teal",
	"azure":  "azure",
	"plum":   "plum",
	"rose":   "rose",
	"ink":    "ink",
	"brick":  "ember",
	"amber":  "citron",
	"olive":  "moss",
	"green":  "moss",
	"blue":   "azure",
	"indigo": "ink",
	"slate":  "ink",
}

func defaultAvatarColor(seed string) string {
	h := fnv.New32a()
	_, _ = h.Write([]byte(seed))
	return avatarPaletteColors[int(h.Sum32())%len(avatarPaletteColors)]
}

func normalizeAvatarColor(rawColor, botID string) string {
	key := strings.ToLower(strings.TrimSpace(rawColor))
	if mapped, ok := legacyAvatarColorMap[key]; ok {
		return mapped
	}
	return defaultAvatarColor(botID)
}

func cloneBotLook(look *pa.BotLook) *pa.BotLook {
	if look == nil {
		return nil
	}
	copied := *look
	return &copied
}

func isSlackFilledBotLook(look *pa.BotLook, state SlackBotAvatarState) bool {
	if look == nil {
		return false
	}
	if look.IsSlackFilled() {
		return true
	}
	// Backwards compatibility with round-1 Slack-filled looks that predate source:"slack".
	return !state.SourceMarked &&
		!state.Overridden &&
		state.URL != "" &&
		strings.EqualFold(strings.TrimSpace(look.Kind), "image") &&
		strings.TrimSpace(look.DataURL) == state.URL
}

func (r *Runtime) loadSlackBotAvatarState(ctx context.Context, botID string) (SlackBotAvatarState, bool) {
	r.mu.RLock()
	cached, ok := r.slackBotAvatars[botID]
	st := r.state
	r.mu.RUnlock()
	if ok {
		return cached, true
	}
	if st != nil {
		if stored, found, err := st.GetSlackSyncedBotAvatarState(ctx, botID); err == nil && found {
			r.mu.Lock()
			if r.slackBotAvatars == nil {
				r.slackBotAvatars = make(map[string]SlackBotAvatarState)
			}
			r.slackBotAvatars[botID] = stored
			r.mu.Unlock()
			return stored, true
		}
	}
	return SlackBotAvatarState{}, false
}

func (r *Runtime) saveSlackBotAvatarState(ctx context.Context, botID string, state SlackBotAvatarState) {
	r.mu.Lock()
	if r.slackBotAvatars == nil {
		r.slackBotAvatars = make(map[string]SlackBotAvatarState)
	}
	r.slackBotAvatars[botID] = state
	st := r.state
	r.mu.Unlock()
	if st != nil {
		_ = st.SetSlackSyncedBotAvatarState(ctx, botID, state)
	}
}

// NoteLocalBotLook observes a local bot's current look after a PA update. If
// Slack previously filled this bot's avatar and the bot no longer holds a
// Slack-filled look, the owner explicitly changed the look in Gian (upload or
// monogram), so the active Slack marker is cleared and future Slack refreshes
// stop overwriting this bot.
func (r *Runtime) NoteLocalBotLook(ctx context.Context, botID string, look *pa.BotLook) {
	if r == nil {
		return
	}
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return
	}
	state, hasState := r.loadSlackBotAvatarState(ctx, botID)
	if !hasState || state.Overridden || state.URL == "" {
		return
	}
	if isSlackFilledBotLook(look, state) {
		return
	}
	state.URL = ""
	state.SourceMarked = false
	state.Overridden = true
	r.saveSlackBotAvatarState(ctx, botID, state)
}

// GetSlackSyncedBotPreviousLook returns the monogram look that was replaced when
// Slack first filled botID's avatar, if one existed.
func (r *Runtime) GetSlackSyncedBotPreviousLook(ctx context.Context, botID string) (*pa.BotLook, bool) {
	if r == nil {
		return nil, false
	}
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return nil, false
	}
	state, hasState := r.loadSlackBotAvatarState(ctx, botID)
	if !hasState || state.PreviousLook == nil {
		return nil, false
	}
	return cloneBotLook(state.PreviousLook), true
}

// SyncLocalBotSlackAvatar performs one-way Slack -> Gian avatar fill for a local
// Gian bot bound to a Slack app.
//
// Fill rule:
//   - Fills when the bot's look is nil/empty OR a monogram (letter and/or color
//     only; no image, no dataUrl, kind not "image"), provided the owner has not
//     explicitly overridden a prior Slack fill.
//   - Refreshes when the bot's current look carries the Slack-filled marker
//     (source:"slack", or a round-1 legacy URL match) and the Slack avatar URL
//     changed.
//   - Never overwrites a look carrying an uploaded image (kind "image", dataUrl,
//     or image set) without the Slack marker, and never overwrites after the
//     owner later chooses a custom upload or monogram in Gian.
func (r *Runtime) SyncLocalBotSlackAvatar(ctx context.Context, botID, avatarURL string) bool {
	botID = strings.TrimSpace(botID)
	avatarURL = strings.TrimSpace(avatarURL)
	if botID == "" || !isSafeRemoteAvatarURL(avatarURL) {
		return false
	}

	state, _ := r.loadSlackBotAvatarState(ctx, botID)
	if state.Overridden {
		return false
	}

	r.mu.RLock()
	paEng := r.paEngine
	r.mu.RUnlock()

	if paEng != nil {
		bot, err := paEng.GetBot(ctx, botID)
		if err != nil {
			return false
		}
		if isSlackFilledBotLook(bot.Look, state) {
			if bot.Look.IsSlackFilled() && strings.TrimSpace(bot.Look.DataURL) == avatarURL {
				if state.URL != avatarURL || !state.SourceMarked {
					state.URL = avatarURL
					state.SourceMarked = true
					r.saveSlackBotAvatarState(ctx, botID, state)
				}
				return false
			}
			color := normalizeAvatarColor(bot.Look.Color, botID)
			if _, err := paEng.UpdateBot(ctx, botID, pa.UpdateBotRequest{
				Look: &pa.BotLook{
					Kind:    "image",
					Color:   color,
					DataURL: avatarURL,
					Source:  pa.BotLookSourceSlack,
				},
			}); err != nil {
				return false
			}
			state.URL = avatarURL
			state.SourceMarked = true
			state.Overridden = false
			r.updateLocalBotSlackAvatarCaches(ctx, botID, avatarURL, state)
			return true
		}

		// If Slack previously filled this bot but the look is no longer Slack-filled,
		// the owner explicitly uploaded an image or switched to a monogram in Gian.
		// Clear the Slack provenance marker so the owner's choice wins permanently.
		if state.URL != "" {
			state.URL = ""
			state.SourceMarked = false
			state.Overridden = true
			r.saveSlackBotAvatarState(ctx, botID, state)
			return false
		}

		// Never touch a look carrying an uploaded image or non-monogram kind.
		if !bot.Look.IsMonogramOrEmpty() {
			return false
		}

		var prevLook *pa.BotLook
		if bot.Look != nil && (*bot.Look != pa.BotLook{}) {
			prevLook = cloneBotLook(bot.Look)
		}
		rawColor := ""
		if bot.Look != nil {
			rawColor = bot.Look.Color
		}
		color := normalizeAvatarColor(rawColor, botID)
		if _, err := paEng.UpdateBot(ctx, botID, pa.UpdateBotRequest{
			Look: &pa.BotLook{
				Kind:    "image",
				Color:   color,
				DataURL: avatarURL,
				Source:  pa.BotLookSourceSlack,
			},
		}); err != nil {
			return false
		}
		nextState := SlackBotAvatarState{
			URL:          avatarURL,
			SourceMarked: true,
			Overridden:   false,
			PreviousLook: prevLook,
		}
		r.updateLocalBotSlackAvatarCaches(ctx, botID, avatarURL, nextState)
		return true
	}

	r.mu.Lock()
	lb, ok := r.botsByID[botID]
	if !ok {
		r.mu.Unlock()
		return false
	}
	if state.URL != "" && lb.AvatarURL != state.URL {
		nextState := SlackBotAvatarState{Overridden: true, PreviousLook: state.PreviousLook}
		if r.slackBotAvatars == nil {
			r.slackBotAvatars = make(map[string]SlackBotAvatarState)
		}
		r.slackBotAvatars[botID] = nextState
		st := r.state
		r.mu.Unlock()
		if st != nil {
			_ = st.SetSlackSyncedBotAvatarState(ctx, botID, nextState)
		}
		return false
	}
	if lb.AvatarURL != "" && lb.AvatarURL != state.URL {
		r.mu.Unlock()
		return false
	}
	if lb.AvatarURL == avatarURL {
		r.mu.Unlock()
		return false
	}
	lb.AvatarURL = avatarURL
	r.botsByID[botID] = lb
	if lb.MemberID != "" {
		r.localBots[lb.MemberID] = lb
	}
	r.localBots["bot_"+botID] = lb
	nextState := SlackBotAvatarState{URL: avatarURL}
	if r.slackBotAvatars == nil {
		r.slackBotAvatars = make(map[string]SlackBotAvatarState)
	}
	r.slackBotAvatars[botID] = nextState
	st := r.state
	r.mu.Unlock()
	if st != nil {
		_ = st.SetSlackSyncedBotAvatarState(ctx, botID, nextState)
	}
	r.emitChanged("member", "")
	return true
}

func (r *Runtime) updateLocalBotSlackAvatarCaches(ctx context.Context, botID, avatarURL string, state SlackBotAvatarState) {
	r.mu.Lock()
	if r.slackBotAvatars == nil {
		r.slackBotAvatars = make(map[string]SlackBotAvatarState)
	}
	r.slackBotAvatars[botID] = state
	if lb, ok := r.botsByID[botID]; ok {
		lb.AvatarURL = avatarURL
		r.botsByID[botID] = lb
		if lb.MemberID != "" {
			r.localBots[lb.MemberID] = lb
		}
		r.localBots["bot_"+botID] = lb
	}
	st := r.state
	r.mu.Unlock()
	if st != nil {
		_ = st.SetSlackSyncedBotAvatarState(ctx, botID, state)
	}
	r.emitChanged("member", "")
}

func (r *Runtime) SlackChannelReady(ctx context.Context, conv contract.Conversation) {
	r.markLocalConversation(conv.ID)
	r.mu.Lock()
	if r.slackChannels == nil {
		r.slackChannels = map[string]bool{}
	}
	r.slackChannels[conv.ID] = true
	r.mu.Unlock()
	if !r.isHostJoined(conv.ID) {
		r.markHostJoined(ctx, conv.ID)
	}
	r.cacheConversation(conv)
	if members, err := r.LocalClient().ListMembers(ctx, conv.ID); err == nil {
		r.cacheMembers(conv.ID, members)
	}
	r.emitChanged("member", conv.ID)
}

func (r *Runtime) lookupRemoteMember(memberID string) (RemoteMemberInfo, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	m, ok := r.remoteMembers[memberID]
	if !ok {
		m, ok = r.slackMembers[memberID]
	}
	return m, ok
}

func (r *Runtime) listRemoteMembersSnapshot() []RemoteMemberInfo {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]RemoteMemberInfo, 0, len(r.remoteMembers))
	for _, m := range r.remoteMembers {
		out = append(out, m)
	}
	return out
}

func remoteMemberEqual(a, b RemoteMemberInfo) bool {
	return a.ID == b.ID &&
		a.Kind == b.Kind &&
		a.Status == b.Status &&
		a.Handle == b.Handle &&
		a.DisplayName == b.DisplayName &&
		a.AvatarURL == b.AvatarURL &&
		a.HostDeviceID == b.HostDeviceID &&
		a.HostLabel == b.HostLabel &&
		string(a.Metadata) == string(b.Metadata)
}

func remoteMembersChanged(prev, next map[string]RemoteMemberInfo) bool {
	if len(prev) != len(next) {
		return true
	}
	for id, m := range next {
		old, ok := prev[id]
		if !ok || !remoteMemberEqual(old, m) {
			return true
		}
	}
	return false
}

type remoteSyncResult struct {
	members []RemoteMemberInfo
	changed bool
}

func wireMemberToRemoteInfo(wm im.WireMember) RemoteMemberInfo {
	info := RemoteMemberInfo{
		ID:          wm.ID,
		Kind:        wm.Kind,
		Status:      wm.Status,
		Handle:      wm.Handle,
		DisplayName: wm.DisplayName,
		Metadata:    stripOversizedMetadataBlobs(wm.Metadata),
	}
	if wm.AvatarURL != nil {
		info.AvatarURL = strings.TrimSpace(*wm.AvatarURL)
	}
	if wm.HostDeviceID != nil {
		info.HostDeviceID = strings.TrimSpace(*wm.HostDeviceID)
	}
	if wm.HostLabel != nil {
		info.HostLabel = strings.TrimSpace(*wm.HostLabel)
	}
	return info
}

func (r *Runtime) mergeRemoteMembersKind(ctx context.Context, snap runtimeSnapshot, replaceKind im.MemberKind, wireMembers []im.WireMember) ([]RemoteMemberInfo, bool) {
	var localMatches []LocalBot
	r.mu.Lock()
	if r.mode != ModeRemote || (snap.enrollmentID != "" && r.enrollmentID != snap.enrollmentID) {
		r.mu.Unlock()
		return nil, false
	}
	nextMembers := make(map[string]RemoteMemberInfo, len(r.remoteMembers)+len(wireMembers))
	for id, existing := range r.remoteMembers {
		if replaceKind != "" && existing.Kind == replaceKind {
			continue
		}
		nextMembers[id] = existing
	}
	for _, wm := range wireMembers {
		info := wireMemberToRemoteInfo(wm)
		nextMembers[wm.ID] = info
		if wm.Kind == im.MemberKindBot && wm.Status == im.MemberStatusActive && info.HostDeviceID == snap.deviceID && snap.deviceID != "" {
			if localID := extractLocalBotIDFromMetadata(wm.Metadata); localID != "" {
				if lb, exists := r.botsByID[localID]; exists {
					lb.MemberID = wm.ID
					if wm.Handle != "" {
						lb.Handle = wm.Handle
					}
					r.registerLocalBotLocked(lb)
					localMatches = append(localMatches, lb)
				}
			}
		}
	}
	changed := remoteMembersChanged(r.remoteMembers, nextMembers)
	r.remoteMembers = nextMembers
	r.lastRemoteSyncAt = time.Now()
	r.lastRemoteAttemptAt = r.lastRemoteSyncAt
	r.lastRemoteFailed = false
	out := make([]RemoteMemberInfo, 0, len(nextMembers))
	for _, m := range nextMembers {
		out = append(out, m)
	}
	r.mu.Unlock()

	for _, lb := range localMatches {
		if snap.state != nil && snap.deviceID != "" {
			_ = snap.state.SetBotRemoteMapping(ctx, snap.deviceID, botRemoteMapping{
				LocalBotID:     lb.ID,
				RemoteMemberID: lb.MemberID,
				Handle:         lb.Handle,
				DisplayName:    lb.DisplayName,
			})
		}
	}
	if snap.state != nil && snap.serverURL != "" && snap.deviceID != "" {
		scope := snap.serverURL + "|" + snap.companyID + "|" + snap.deviceID
		_ = snap.state.SaveCachedRemoteMembers(ctx, scope, out)
	}
	return out, changed
}

// SyncRemoteMembers fetches the company member directory from V1 GET /v1/members
// and updates the in-memory member cache. Concurrent callers coalesce via
// singleflight. Bot discovery uses the compact GET /v1/members?kind=bot query
// so multi-MB human profile avatars never block or time out bot discovery.
func (r *Runtime) SyncRemoteMembers(ctx context.Context) ([]RemoteMemberInfo, error) {
	members, _, err := r.syncRemoteMembersWithDiff(ctx)
	return members, err
}

func (r *Runtime) syncRemoteMembersWithDiff(ctx context.Context) ([]RemoteMemberInfo, bool, error) {
	snap := r.snapshot()
	if snap.mode != ModeRemote || snap.companyClient == nil {
		return r.listRemoteMembersSnapshot(), false, nil
	}
	if r.isAuthBlocked() {
		return r.listRemoteMembersSnapshot(), false, r.authBlockedError()
	}
	if r.isHeld() {
		return r.listRemoteMembersSnapshot(), false, errRemotePaused
	}

	val, err := r.sf.Do(ctx, "sync-remote-members", r.backgroundCtx(), func(bgCtx context.Context) (any, error) {
		curSnap := r.snapshot()
		if curSnap.mode != ModeRemote || curSnap.companyClient == nil {
			return remoteSyncResult{members: r.listRemoteMembersSnapshot()}, nil
		}
		if r.isAuthBlocked() {
			return remoteSyncResult{members: r.listRemoteMembersSnapshot()}, r.authBlockedError()
		}
		if r.isHeld() {
			return remoteSyncResult{members: r.listRemoteMembersSnapshot()}, errRemotePaused
		}

		// Launch compact bot-only query (?kind=bot) in parallel with human query (?kind=human).
		// Bot query never carries multi-MB human look_json avatars, so it completes in 1 WAN RTT.
		type listRes struct {
			members []im.WireMember
			err     error
		}
		botCh := make(chan listRes, 1)
		go func() {
			botCtx, cancel := r.withWANTimeout(bgCtx, remoteMembersBotTimeout)
			defer cancel()
			m, lErr := curSnap.companyClient.ListMembers(botCtx, im.ListMembersFilter{Kind: im.MemberKindBot})
			botCh <- listRes{members: m, err: lErr}
		}()

		r.mu.RLock()
		skipHumans := r.lastHumanFailed && !r.lastHumanAttemptAt.IsZero() && time.Since(r.lastHumanAttemptAt) < remoteHumansFailureBackoff
		r.mu.RUnlock()

		var humanCh chan listRes
		if !skipHumans {
			humanCh = make(chan listRes, 1)
			go func() {
				humanCtx, cancel := r.withWANTimeout(bgCtx, remoteMembersHumanTimeout)
				defer cancel()
				m, lErr := curSnap.companyClient.ListMembers(humanCtx, im.ListMembersFilter{Kind: im.MemberKindHuman})
				humanCh <- listRes{members: m, err: lErr}
			}()
		}

		botRes := <-botCh
		if botRes.err != nil {
			now := time.Now()
			r.mu.Lock()
			r.lastRemoteAttemptAt = now
			r.lastRemoteFailed = true
			r.mu.Unlock()
			if isRemoteAuthFailure(botRes.err) {
				r.tripAuthFailure(botRes.err)
			} else if r.logger != nil && bgCtx.Err() == nil {
				r.logger.Warn("imv2 remote members sync failed", "error", sanitizeErr(botRes.err))
			}
			return remoteSyncResult{members: r.listRemoteMembersSnapshot()}, botRes.err
		}

		out, changed := r.mergeRemoteMembersKind(bgCtx, curSnap, im.MemberKindBot, botRes.members)

		if humanCh != nil {
			timer := time.NewTimer(remoteMembersHumanGrace)
			select {
			case hRes := <-humanCh:
				timer.Stop()
				if hRes.err == nil {
					r.mu.Lock()
					r.lastHumanAttemptAt = time.Now()
					r.lastHumanFailed = false
					r.mu.Unlock()
					hOut, hChanged := r.mergeRemoteMembersKind(bgCtx, curSnap, im.MemberKindHuman, hRes.members)
					out = hOut
					changed = changed || hChanged
				} else {
					r.mu.Lock()
					r.lastHumanAttemptAt = time.Now()
					r.lastHumanFailed = true
					r.mu.Unlock()
					if isRemoteAuthFailure(hRes.err) {
						r.tripAuthFailure(hRes.err)
					}
				}
			case <-timer.C:
				// Humans query is still downloading (e.g. large avatar over WAN):
				// return bots immediately and finish merging humans asynchronously.
				go func() {
					hRes := <-humanCh
					now := time.Now()
					if hRes.err != nil {
						r.mu.Lock()
						r.lastHumanAttemptAt = now
						r.lastHumanFailed = true
						r.mu.Unlock()
						if isRemoteAuthFailure(hRes.err) {
							r.tripAuthFailure(hRes.err)
						} else if r.logger != nil && bgCtx.Err() == nil {
							r.logger.Debug("imv2 remote human members sync deferred", "error", sanitizeErr(hRes.err))
						}
						return
					}
					r.mu.Lock()
					r.lastHumanAttemptAt = now
					r.lastHumanFailed = false
					r.mu.Unlock()
					if _, hChanged := r.mergeRemoteMembersKind(bgCtx, curSnap, im.MemberKindHuman, hRes.members); hChanged {
						r.emitChanged("member", "")
					}
				}()
			case <-bgCtx.Done():
				timer.Stop()
			}
		}

		return remoteSyncResult{members: out, changed: changed}, nil
	})
	if err != nil {
		return r.listRemoteMembersSnapshot(), false, err
	}
	res, _ := val.(remoteSyncResult)
	return res.members, res.changed, nil
}

// ensureRemoteMembersForMembers triggers a non-blocking, rate-limited background
// SyncRemoteMembers when any non-owner, non-local member in members is missing
// from the local cache. It NEVER blocks the caller on WAN I/O.
func (r *Runtime) ensureRemoteMembersForMembers(_ context.Context, members []contract.Member) {
	if len(members) == 0 {
		return
	}
	snap := r.snapshot()
	if snap.mode != ModeRemote || snap.companyClient == nil {
		return
	}
	missing := false
	r.mu.RLock()
	for _, m := range members {
		id := strings.TrimSpace(m.Actor.ID)
		if id == "" || id == snap.owner.ID {
			continue
		}
		if _, isLocal := r.localBots[id]; isLocal {
			continue
		}
		if m.HostID == "slack" {
			continue
		}
		if _, known := r.remoteMembers[id]; !known {
			missing = true
			break
		}
	}
	r.mu.RUnlock()
	if !missing {
		return
	}
	r.triggerRemoteMembersRefreshAsync()
}

func (r *Runtime) hasUnpublishedLocalBots() bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, lb := range r.botsByID {
		if isSyntheticLocalBotMemberID(lb.ID, lb.MemberID) {
			return true
		}
	}
	return false
}

func (r *Runtime) memberForID(memberID string) contract.Member {
	snap := r.snapshot()
	if memberID == snap.owner.ID {
		return contract.Member{Actor: snap.owner, Role: contract.Owner, HostID: snap.localHostID}
	}
	if bot, ok := r.lookupLocalBot(memberID); ok {
		actor := contract.Actor{Kind: contract.Bot, ID: bot.MemberID, HostID: snap.localHostID}
		return contract.Member{Actor: actor, Role: contract.Participant, HostID: snap.localHostID}
	}
	if rm, ok := r.lookupRemoteMember(memberID); ok {
		kind := contract.Human
		if rm.Kind == im.MemberKindBot {
			kind = contract.Bot
		}
		return contract.Member{
			Actor:  contract.Actor{Kind: kind, ID: rm.ID, HostID: rm.HostDeviceID},
			Role:   contract.Participant,
			HostID: rm.HostDeviceID,
		}
	}
	kind := contract.Human
	if strings.HasPrefix(memberID, "bot_") {
		kind = contract.Bot
	}
	// Do NOT attach localHostID to unknown/remote members so IsLocalFallbackEligible fails closed.
	return contract.Member{
		Actor: contract.Actor{Kind: kind, ID: memberID},
		Role:  contract.Participant,
	}
}

func (r *Runtime) cacheConversation(conv contract.Conversation) {
	r.upsertConvCache(conv)
}

func (r *Runtime) cacheMembers(convID string, members []contract.Member) {
	r.mu.Lock()
	r.memberCache[convID] = slices.Clone(members)
	r.memberFetchedAt[convID] = time.Now()
	r.mu.Unlock()
}

func (r *Runtime) cacheMessages(convID string, msgs []contract.Message) {
	mainMsgs := make([]contract.Message, 0, len(msgs))
	for _, m := range msgs {
		if isMainTimelineMessage(m) {
			mainMsgs = append(mainMsgs, m)
		}
	}
	r.mu.Lock()
	r.msgCache[convID] = mainMsgs
	r.msgFetchedAt[convID] = time.Now()
	r.mu.Unlock()
}

func (r *Runtime) cachedMessages(convID string) []contract.Message {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return slices.Clone(r.msgCache[convID])
}

func (r *Runtime) cachedConvAndMembers(convID string) (contract.Conversation, []contract.Member, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	conv, okConv := r.convCache[convID]
	members, okMem := r.memberCache[convID]
	if !okConv || !okMem {
		return contract.Conversation{}, nil, false
	}
	return conv, slices.Clone(members), true
}

func (r *Runtime) cachedMembers(convID string) ([]contract.Member, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	members, ok := r.memberCache[convID]
	if !ok {
		return nil, false
	}
	return slices.Clone(members), true
}

// RefreshMembers fetches conversation members from the SDK (warming the remote
// offline-eligibility snapshot) and updates the local wake cache.
func (r *Runtime) RefreshMembers(ctx context.Context, convID string) ([]contract.Member, error) {
	client := r.Client()
	members, err := client.ListMembers(ctx, convID)
	if err != nil {
		return nil, err
	}
	r.cacheMembers(convID, members)
	if conv, cErr := client.GetConversation(ctx, convID); cErr == nil {
		r.cacheConversation(conv)
	}
	return members, nil
}

// Status returns the V1-compatible IM account status union.
func (r *Runtime) Status() im.Status {
	snap := r.snapshot()
	if snap.mode == ModeLocal {
		return im.Status{State: im.AccountStateUnenrolled}
	}
	return im.Status{
		State:           im.AccountStateEnrolled,
		ServerURL:       snap.serverURL,
		ConnectionState: snap.connState,
		DeviceID:        snap.deviceID,
		DeviceLabel:     snap.deviceLabel,
		Member: &im.Identity{
			ID:          snap.owner.ID,
			Handle:      snap.handle,
			DisplayName: snap.displayName,
		},
		LastError: snap.lastError,
	}
}

// isRemoteAuthFailure reports whether err represents a non-retryable remote
// device authentication rejection (HTTP 401, AUTH_INVALID_SIGNATURE,
// AUTH_DEVICE_REVOKED, AUTH_TOKEN_REVOKED, AUTH_MEMBER_OFFBOARDED, or SDK
// Unauthenticated). Retryable clock-skew / nonce-replay errors return false.
func isRemoteAuthFailure(err error) bool {
	if err == nil {
		return false
	}
	if se, ok := im.AsServerError(err); ok {
		if se.Code.IsAuthTerminal() || se.Code == im.CodeAuthInvalidSignature || strings.EqualFold(string(se.Code), "AUTH_TOKEN_REVOKED") {
			return true
		}
		if se.Status == http.StatusUnauthorized && !se.Code.IsRetryable() {
			return true
		}
	}
	var ce *contract.Error
	if errors.As(err, &ce) {
		if ce.Code == contract.Unauthenticated {
			return true
		}
		msg := ce.Message
		if ce.Code == contract.Invalid && strings.Contains(msg, "401") {
			return true
		}
		if strings.Contains(msg, "AUTH_INVALID_SIGNATURE") ||
			strings.Contains(msg, "AUTH_DEVICE_REVOKED") ||
			strings.Contains(msg, "AUTH_TOKEN_REVOKED") ||
			strings.Contains(msg, "AUTH_MEMBER_OFFBOARDED") {
			return true
		}
	}
	return false
}

func (r *Runtime) isAuthBlocked() bool {
	r.mu.RLock()
	blocked := r.authFailed
	r.mu.RUnlock()
	return blocked
}

func (r *Runtime) lastAuthError() string {
	r.mu.RLock()
	msg := r.lastError
	r.mu.RUnlock()
	if msg == "" {
		return "device credentials rejected or revoked by server"
	}
	return msg
}

func (r *Runtime) authBlockedError() error {
	return &contract.Error{
		Code:    contract.Unauthenticated,
		Message: r.lastAuthError(),
	}
}

func (r *Runtime) clearAuthAndBackoffLocked() {
	r.authFailed = false
	r.lastError = ""
	r.reconcileFailCount = 0
	r.reconcileNextAllowedAt = time.Time{}
	r.lastRemoteFailed = false
	r.lastHumanFailed = false
	r.lastRemoteAttemptAt = time.Time{}
	r.lastHumanAttemptAt = time.Time{}
}

func (r *Runtime) tripAuthFailure(err error) {
	detail := sanitizeErr(err)
	msg := "device credentials rejected or revoked"
	if detail != "" {
		msg = msg + ": " + detail
	}
	now := time.Now()
	r.mu.Lock()
	if r.mode != ModeRemote {
		r.mu.Unlock()
		return
	}
	wasFailed := r.authFailed
	prevConn := r.connState
	r.authFailed = true
	r.lastError = msg
	r.connState = im.ConnAuthFailed
	r.lastRemoteAttemptAt = now
	r.lastRemoteFailed = true
	r.lastHumanAttemptAt = now
	r.lastHumanFailed = true
	r.mu.Unlock()

	if !wasFailed && r.logger != nil {
		r.logger.Warn("imv2 remote device credentials rejected; pausing remote sync until reconnect or re-enroll", "error", detail)
	}
	if !wasFailed || prevConn != im.ConnAuthFailed {
		st := r.Status()
		r.broadcast("im:status", im.WSStatusEvent{Type: "im:status", Status: st})
		r.emitChanged("status", "")
	}
}

func (r *Runtime) canAttemptBotReconcile() bool {
	r.mu.RLock()
	allowed := !r.authFailed && !r.held.Load() && (r.reconcileNextAllowedAt.IsZero() || !time.Now().Before(r.reconcileNextAllowedAt))
	r.mu.RUnlock()
	return allowed
}

func (r *Runtime) recordBotReconcileSuccess() {
	r.mu.Lock()
	r.reconcileFailCount = 0
	r.reconcileNextAllowedAt = time.Time{}
	r.mu.Unlock()
}

func (r *Runtime) recordBotReconcileFailure(err error) {
	if isRemoteAuthFailure(err) {
		r.tripAuthFailure(err)
		return
	}
	r.mu.Lock()
	r.reconcileFailCount++
	shift := r.reconcileFailCount - 1
	if shift > 8 {
		shift = 8
	}
	delay := min(minBotReconcileBackoff<<shift, maxBotReconcileBackoff)
	r.reconcileNextAllowedAt = time.Now().Add(delay)
	r.mu.Unlock()
}

func (r *Runtime) setConnState(next im.ConnectionState) {
	r.mu.Lock()
	if r.authFailed && next != im.ConnAuthFailed && next != im.ConnDisconnected {
		r.mu.Unlock()
		return
	}
	prev := r.connState
	r.connState = next
	r.mu.Unlock()
	if prev == next {
		return
	}
	st := r.Status()
	r.broadcast("im:status", im.WSStatusEvent{Type: "im:status", Status: st})
}

// AfterSeq returns the latest processed event sequence number in remote mode.
func (r *Runtime) AfterSeq() int64 {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.afterSeq
}

var errRemotePaused = errors.New("im remote paused")

type pauseRoundTripper struct {
	rt   *Runtime
	base http.RoundTripper
}

func (p *pauseRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if p.rt.isHeld() {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: errRemotePaused}
	}
	base := p.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(req)
}

func (r *Runtime) isHeld() bool {
	return r.held.Load()
}

func (r *Runtime) remoteHTTPClient() *http.Client {
	if r.httpClient != nil {
		cp := *r.httpClient
		cp.Transport = &pauseRoundTripper{rt: r, base: r.httpClient.Transport}
		return &cp
	}
	return &http.Client{
		Transport: &pauseRoundTripper{rt: r, base: http.DefaultTransport},
	}
}

// --- Local Receipts & Working Bar ---

func receiptKey(msgID, botMemberID string) string {
	return msgID + "\x00" + botMemberID
}

// UpdateReceipt stores a bot receipt transition and broadcasts im:changed(scope="receipt").
func (r *Runtime) UpdateReceipt(convID string, rec im.Receipt, statusDetail string) im.Receipt {
	return r.updateReceipt(convID, rec, statusDetail, true)
}

// UpdateReceiptUnlessFinal is for news about a turn that may have ended by now: what comes late
// must not make a finished message look unfinished.
func (r *Runtime) UpdateReceiptUnlessFinal(convID string, rec im.Receipt, statusDetail string) im.Receipt {
	return r.updateReceipt(convID, rec, statusDetail, false)
}

func (r *Runtime) updateReceipt(convID string, rec im.Receipt, statusDetail string, final bool) im.Receipt {
	if strings.TrimSpace(convID) == "" || strings.TrimSpace(rec.MessageID) == "" || strings.TrimSpace(rec.BotMemberID) == "" {
		return rec
	}
	if statusDetail != "" && rec.StatusDetail == "" {
		rec.StatusDetail = statusDetail
	}
	rec.UpdatedAt = im.FormatTimestamp(time.Now())

	r.mu.Lock()
	byConv := r.receipts[convID]
	if byConv == nil {
		byConv = make(map[string]im.Receipt)
		r.receipts[convID] = byConv
	}
	key := receiptKey(rec.MessageID, rec.BotMemberID)
	if existing, ok := byConv[key]; ok {
		if !final && existing.Phase != nil && (*existing.Phase == im.PhaseDone || *existing.Phase == im.PhaseFailed) {
			r.mu.Unlock()
			return existing
		}
		if rec.Phase == nil {
			rec.Phase = existing.Phase
		}
		if rec.Dispatch == nil && rec.Phase != nil && (*rec.Phase == im.PhaseWorking || *rec.Phase == im.PhaseDone) {
			// Clear queued dispatch once bot starts working or finishes.
			rec.Dispatch = nil
		} else if rec.Dispatch == nil {
			rec.Dispatch = existing.Dispatch
		}
		if rec.QueuePosition == nil && rec.Dispatch != nil {
			rec.QueuePosition = existing.QueuePosition
		}
	}
	byConv[key] = rec
	rootID := ""
	history := r.history
	if !r.readsPartsLocked(convID) {
		history = nil
	}
	if msgs, ok := r.msgCache[convID]; ok && history == nil {
		for i := len(msgs) - 1; i >= 0; i-- {
			if msgs[i].ID == rec.MessageID {
				rootID = msgs[i].RootID
				break
			}
		}
	}
	r.mu.Unlock()
	if history != nil {
		rootID = history.broadcastRoot(context.Background(), convID, rec.MessageID)
	}

	if r.evBus != nil && rec.Phase != nil {
		localBotID := ""
		if lb, ok := r.lookupLocalBot(rec.BotMemberID); ok {
			localBotID = lb.ID
		}
		r.evBus.Publish(bus.Event{
			Topic: "im:receipt",
			Payload: ReceiptEvent{
				ConversationID: convID,
				MessageID:      rec.MessageID,
				RootID:         rootID,
				BotMemberID:    rec.BotMemberID,
				LocalBotID:     localBotID,
				Phase:          *rec.Phase,
				StatusDetail:   rec.StatusDetail,
			},
			Timestamp: time.Now().UTC(),
		})
	}

	r.emitChanged("receipt", convID)
	return rec
}

// ListReceipts returns all tracked bot receipts for convID.
func (r *Runtime) ListReceipts(convID string) []im.Receipt {
	r.mu.RLock()
	defer r.mu.RUnlock()
	byConv := r.receipts[convID]
	out := make([]im.Receipt, 0, len(byConv))
	for _, rec := range byConv {
		out = append(out, rec)
	}
	return out
}

// ListWorkingBar returns active non-terminal bot receipts (optionally filtered by convID).
func (r *Runtime) ListWorkingBar(convID string) []im.WorkingBarItem {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]im.WorkingBarItem, 0)
	for cid, byConv := range r.receipts {
		if convID != "" && cid != convID {
			continue
		}
		for _, rec := range byConv {
			if rec.Phase != nil && (*rec.Phase == im.PhaseDone || *rec.Phase == im.PhaseFailed) {
				continue
			}
			displayName := rec.BotMemberID
			isLocal := false
			if b, ok := r.localBots[rec.BotMemberID]; ok {
				if b.DisplayName != "" {
					displayName = b.DisplayName
				}
				isLocal = true
			} else if rm, ok := r.remoteMembers[rec.BotMemberID]; ok && rm.DisplayName != "" {
				displayName = rm.DisplayName
			}
			out = append(out, im.WorkingBarItem{
				ConversationID: cid,
				MessageID:      rec.MessageID,
				BotMemberID:    rec.BotMemberID,
				BotDisplayName: displayName,
				IsLocal:        isLocal,
				Phase:          rec.Phase,
				Dispatch:       rec.Dispatch,
				QueuePosition:  rec.QueuePosition,
				StatusDetail:   rec.StatusDetail,
				UpdatedAt:      rec.UpdatedAt,
			})
		}
	}
	return out
}

// RetryReceipt re-dispatches a wake for a specific message and local bot.
func (r *Runtime) RetryReceipt(ctx context.Context, convID, msgID, botMemberID string) ([]im.Receipt, error) {
	if r.wakeFn == nil {
		return r.ListReceipts(convID), nil
	}
	bot, ok := r.lookupLocalBot(botMemberID)
	if !ok {
		return nil, &contract.Error{Code: contract.NotFound, Message: "local bot not found"}
	}
	snap := r.snapshot()
	msg, err := snap.client.GetMessage(ctx, convID, msgID)
	if err != nil {
		return nil, err
	}
	conv, members, cached := r.cachedConvAndMembers(convID)
	if !cached {
		conv, err = snap.client.GetConversation(ctx, convID)
		if err != nil {
			return nil, err
		}
		members, _ = snap.client.ListMembers(ctx, convID)
		r.cacheConversation(conv)
		r.cacheMembers(convID, members)
	}
	imMsg := toIMMessage(msg)
	wakeItems, attNotes := r.materializeWakeAttachments(ctx, bot.MemberID, msg)
	imMsg = appendWakeAttachmentNotes(imMsg, attNotes)
	req := im.BotWakeRequest{
		SelfMemberID:   snap.owner.ID,
		DeliveryID:     uuid.NewString(),
		IntentID:       fmt.Sprintf("v2:retry:%s:%s:%s:%d", convID, msgID, bot.ID, time.Now().UnixNano()),
		Attempt:        2,
		DisplayText:    wakeDisplayText(msg, imMsg.Body),
		Conversation:   toIMConversation(conv, members),
		Message:        imMsg,
		Messages:       []im.Message{imMsg},
		Items:          wakeItems,
		CoalescedCount: 1,
		DeliveredAt:    time.Now().UTC(),
		BotMember: im.Member{
			ID:          bot.MemberID,
			Kind:        im.MemberKindBot,
			Status:      im.MemberStatusActive,
			Handle:      bot.Handle,
			DisplayName: bot.DisplayName,
			IsLocal:     true,
			LocalBotID:  bot.ID,
		},
		LocalBotID: bot.ID,
		IsRemote:   snap.mode == ModeRemote,
	}
	w := newWake(msg, bot, snap.mode == ModeRemote && !r.IsLocalConversation(convID))
	if r.wakeStore != nil {
		if err := r.wakeStore.Again(ctx, w); err != nil {
			return nil, err
		}
	}
	again := im.PhasePickedUp
	r.UpdateReceipt(convID, im.Receipt{MessageID: msgID, BotMemberID: bot.MemberID, Phase: &again}, "")
	res, _, wakeErr := r.callAssistant(context.WithoutCancel(ctx), w, req)
	if wakeErr != nil {
		failed := im.PhaseFailed
		r.UpdateReceipt(convID, im.Receipt{
			MessageID:    msgID,
			BotMemberID:  bot.MemberID,
			Phase:        &failed,
			StatusDetail: sanitizeErr(wakeErr),
		}, "")
		return nil, wakeErr
	}
	phase := res.Phase
	if phase == nil {
		p := im.PhasePickedUp
		phase = &p
	}
	r.UpdateReceiptUnlessFinal(convID, im.Receipt{
		MessageID:     msgID,
		BotMemberID:   bot.MemberID,
		Phase:         phase,
		Dispatch:      res.Dispatch,
		QueuePosition: res.QueuePosition,
		StatusDetail:  res.StatusDetail,
	}, "")
	return r.ListReceipts(convID), nil
}

// --- Background Sync Loops ---

func (r *Runtime) refreshCompanyIDFromMe(ctx context.Context) {
	r.mu.RLock()
	need := r.mode == ModeRemote && !r.companyIDAuth && !r.authFailed && !r.held.Load() && r.companyClient != nil
	cc := r.companyClient
	r.mu.RUnlock()
	if !need || cc == nil {
		return
	}
	me, err := cc.GetMe(ctx)
	if err != nil {
		if isRemoteAuthFailure(err) {
			r.tripAuthFailure(err)
		}
		return
	}
	cid := strings.TrimSpace(me.CompanyID)
	if cid == "" {
		return
	}
	r.mu.Lock()
	prev := r.companyID
	r.companyID = cid
	r.companyIDAuth = true
	if prev != cid {
		r.routeEpoch++
		for id, local := range r.localConvs {
			if !local {
				delete(r.localConvs, id)
			}
		}
		r.convListValid = false
		r.convListCache = nil
	}
	if me.Member.Handle != "" && r.handle == "" {
		r.handle = me.Member.Handle
	}
	if me.Member.DisplayName != "" && r.displayName == "" {
		r.displayName = me.Member.DisplayName
	}
	st := r.state
	scope := r.serverURL + "|" + cid + "|" + r.deviceID
	r.mu.Unlock()

	if prev != cid && st != nil {
		_ = st.BindAccount(ctx, scope)
		if after, aErr := st.AfterSeq(ctx); aErr == nil {
			r.mu.Lock()
			r.afterSeq = after
			r.mu.Unlock()
		}
	}
	if r.imStore != nil {
		if acc, aErr := r.imStore.GetAccount(ctx); aErr == nil && acc != nil && acc.CompanyID != cid {
			acc.CompanyID = cid
			_ = r.imStore.SaveAccount(ctx, *acc)
		}
	}
	if prev != cid {
		r.triggerDirectoryRefreshAsync(true)
		r.emitChanged("sync", "")
	}
}

func (r *Runtime) runStartupBotAndMemberSync(ctx context.Context) {
	backoffs := []time.Duration{0, 1 * time.Second, 3 * time.Second, 10 * time.Second}
	for attempt, wait := range backoffs {
		if wait > 0 && !sleepContext(ctx, wait) {
			return
		}
		if ctx.Err() != nil || r.isAuthBlocked() || r.isHeld() {
			return
		}
		meCtx, meCancel := r.withWANTimeout(ctx, 5*time.Second)
		r.refreshCompanyIDFromMe(meCtx)
		meCancel()
		if r.isAuthBlocked() || r.isHeld() {
			return
		}

		recCtx, recCancel := r.withWANTimeout(ctx, 10*time.Second)
		r.ReconcileBots(recCtx)
		recCancel()
		if r.isAuthBlocked() || r.isHeld() {
			return
		}

		_, changed, err := r.syncRemoteMembersWithDiff(ctx)
		if r.isAuthBlocked() || r.isHeld() {
			return
		}
		if err == nil {
			if changed {
				r.emitChanged("member", "")
			}
			// Pre-warm directory cache in background so sidebar renders instantly.
			r.triggerDirectoryRefreshAsync(true)
			if !r.hasUnpublishedLocalBots() {
				return
			}
		} else if attempt == len(backoffs)-1 {
			// Even if remote members sync failed, still pre-warm V2 conversations.
			r.triggerDirectoryRefreshAsync(true)
		}
	}
}

func (r *Runtime) runRemoteSync(ctx context.Context) {
	// Run bot reconciliation + remote member sync + directory pre-warm asynchronously
	// with fast startup backoff (1s/3s/10s) so WS connection is never blocked by slow V1 calls.
	r.loopWG.Add(1)
	go func() {
		defer r.loopWG.Done()
		r.runStartupBotAndMemberSync(ctx)
	}()

	backoff := minReconnectBackoff
	for {
		if ctx.Err() != nil {
			r.setConnState(im.ConnDisconnected)
			return
		}
		if r.isAuthBlocked() {
			return
		}
		r.setConnState(im.ConnSyncing)
		r.refreshCompanyIDFromMe(ctx)
		if r.isAuthBlocked() {
			return
		}
		if err := r.catchUp(ctx); err != nil && ctx.Err() == nil {
			if isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
				return
			}
			r.logger.Debug("imv2 remote catch-up failed", "error", sanitizeErr(err))
		}
		rem := r.Remote()
		if rem == nil {
			r.setConnState(im.ConnDisconnected)
			return
		}
		if err := rem.FlushOfflineQueue(ctx); err != nil && ctx.Err() == nil {
			if isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
				return
			}
			r.logger.Debug("imv2 offline queue flush deferred", "error", sanitizeErr(err))
		}

		ch, err := rem.Subscribe(ctx)
		if err != nil {
			if ctx.Err() != nil {
				r.setConnState(im.ConnDisconnected)
				return
			}
			var ce *contract.Error
			if isRemoteAuthFailure(err) || (errors.As(err, &ce) && (ce.Code == contract.Unauthenticated || ce.Code == contract.Forbidden)) {
				r.tripAuthFailure(err)
				return
			}
			r.setConnState(im.ConnReconnecting)
			if !sleepContext(ctx, backoff) {
				return
			}
			backoff = min(backoff*2, maxReconnectBackoff)
			continue
		}

		backoff = minReconnectBackoff
		r.setConnState(im.ConnConnected)
		r.emitChanged("sync", "")
		r.wakeWaiting(ctx, true)
		// Close any race window between the initial catch-up and WS subscription.
		if err := r.catchUp(ctx); err != nil && ctx.Err() == nil && isRemoteAuthFailure(err) {
			r.tripAuthFailure(err)
			return
		}

		dirTicker := time.NewTicker(remoteDirSyncInterval)
		for {
			select {
			case <-ctx.Done():
				dirTicker.Stop()
				r.setConnState(im.ConnDisconnected)
				return
			case <-dirTicker.C:
				if r.isAuthBlocked() {
					dirTicker.Stop()
					return
				}
				// Run periodic directory sync asynchronously so WS events are never stalled.
				if r.hasUnpublishedLocalBots() && r.canAttemptBotReconcile() {
					r.triggerReconcileBotsAsync()
				}
				r.triggerRemoteMembersRefreshAsync()
			case ev, ok := <-ch:
				if !ok {
					dirTicker.Stop()
					goto reconnect
				}
				r.advanceAndHandle(ctx, ev)
			}
		}
	reconnect:
		if ctx.Err() != nil {
			r.setConnState(im.ConnDisconnected)
			return
		}
		if r.isAuthBlocked() {
			return
		}
		r.setConnState(im.ConnReconnecting)
		if !sleepContext(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, maxReconnectBackoff)
	}
}

func (r *Runtime) catchUp(ctx context.Context) error {
	const pageSize = 200
	for {
		snap := r.snapshot()
		after := r.AfterSeq()
		events, err := snap.client.ListEvents(ctx, snap.companyID, after, pageSize)
		if err != nil {
			return err
		}
		if len(events) == 0 {
			return nil
		}
		for _, ev := range events {
			r.advanceAndHandle(ctx, ev)
		}
		if len(events) < pageSize {
			return nil
		}
	}
}

func (r *Runtime) advanceAndHandle(ctx context.Context, ev contract.Event) {
	r.mu.Lock()
	if ev.Seq <= r.afterSeq {
		r.mu.Unlock()
		return
	}
	r.afterSeq = ev.Seq
	st := r.state
	r.mu.Unlock()

	r.handleEvent(ctx, ev, true)
	if st != nil && ctx.Err() == nil { // only now is it stored for its assistants
		_ = st.AdvanceAfterSeq(ctx, ev.Seq)
	}
}

func (r *Runtime) handleEvent(ctx context.Context, ev contract.Event, isRemote bool) error {
	switch ev.Type {
	case contract.MessageCreated:
		var msg contract.Message
		if json.Unmarshal(ev.Payload, &msg) == nil {
			r.clearPendingAndFailed(msg.ConversationID, msg.ClientMsgID)
			r.upsertCachedMessage(msg)
			r.broadcast("im:message", im.WSMessageEvent{
				Type:           "im:message",
				ConversationID: msg.ConversationID,
				Message:        toIMMessage(msg),
				Delivery:       im.DeliverySent,
			})
			r.emitChanged("message", msg.ConversationID)
			return r.offer(ctx, msg, isRemote, nil)
		}
	case contract.MessageUpdated, contract.MessageDeleted:
		var msg contract.Message
		if json.Unmarshal(ev.Payload, &msg) == nil {
			r.upsertCachedMessage(msg)
			r.broadcast("im:message_updated", im.WSMessageUpdatedEvent{
				Type:           "im:message_updated",
				ConversationID: msg.ConversationID,
				Message:        toIMMessage(msg),
			})
			r.emitChanged("message", msg.ConversationID)
		}
	case contract.ReactionUpdated:
		var msg contract.Message
		if json.Unmarshal(ev.Payload, &msg) == nil {
			r.upsertCachedMessage(msg)
			r.broadcast("im:reaction", im.WSReactionEvent{
				Type:           "im:reaction",
				ConversationID: msg.ConversationID,
				MessageID:      msg.ID,
				Reactions:      toIMReactions(msg.Reactions),
			})
			r.emitChanged("reaction", msg.ConversationID)
		}
	case contract.ConversationCreated, contract.ConversationUpdated:
		var conv contract.Conversation
		if json.Unmarshal(ev.Payload, &conv) == nil {
			if !isRemote {
				r.markLocalConversation(conv.ID)
			}
			r.cacheConversation(conv)
			r.broadcast("im:conversation", im.WSConversationEvent{
				Type:         "im:conversation",
				Conversation: toIMConversation(conv, nil),
			})
			r.emitChanged("conversation", conv.ID)
		}
	case contract.ConversationDeleted:
		if !isRemote {
			r.unmarkLocalConversation(ev.ConversationID)
		}
		r.unmarkHostJoined(ctx, ev.ConversationID)
		r.deleteConvCache(ev.ConversationID)
		r.emitChanged("conversations", ev.ConversationID)
	case contract.MemberUpdated, contract.MemberRemoved:
		// Mark cached membership stale rather than deleting it so concurrent
		// directory renders never flash empty member lists while refresh runs.
		r.mu.Lock()
		delete(r.memberFetchedAt, ev.ConversationID)
		r.mu.Unlock()
		if ev.ConversationID != "" {
			r.triggerMembersRefreshAsync(ev.ConversationID)
		}
		r.emitChanged("member", ev.ConversationID)
	case contract.ReadUpdated:
		var cur contract.ReadCursor
		if json.Unmarshal(ev.Payload, &cur) == nil {
			if r.isOwnerMemberID(cur.MemberID) {
				r.cacheReadCursor(cur.ConversationID, cur)
			}
			r.broadcast("im:read", im.WSReadEvent{
				Type: "im:read",
				ReadCursor: im.ReadCursor{
					ConversationID: cur.ConversationID,
					MemberID:       cur.MemberID,
					UpdatedAt:      im.FormatTimestamp(time.Now()),
				},
			})
			r.emitChanged("read", cur.ConversationID)
		}
	case contract.ThreadReadUpdated:
		var cur contract.ThreadReadCursor
		if json.Unmarshal(ev.Payload, &cur) == nil && r.isOwnerMemberID(cur.MemberID) {
			r.cacheThreadReadCursor(cur.ConversationID, cur.RootID, cur)
		}
		r.emitChanged("message", ev.ConversationID)
	case contract.PinUpdated:
		r.emitChanged("message", ev.ConversationID)
	case contract.AskUpdated:
		r.emitChanged("ask", ev.ConversationID)
	}
	return nil
}

func (r *Runtime) clearPendingAndFailed(convID, clientMsgID string) {
	if clientMsgID == "" {
		return
	}
	r.mu.Lock()
	if m := r.pendingMsgs[convID]; m != nil {
		delete(m, clientMsgID)
	}
	if f := r.failedMsgs[convID]; f != nil {
		delete(f, clientMsgID)
	}
	r.mu.Unlock()
}

func (r *Runtime) pendingAndFailedForConv(convID string) ([]contract.Message, []FailedMessage) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var pend []contract.Message
	for _, m := range r.pendingMsgs[convID] {
		pend = append(pend, m)
	}
	var fail []FailedMessage
	for _, f := range r.failedMsgs[convID] {
		fail = append(fail, f)
	}
	return pend, fail
}

func (r *Runtime) handlePending(msg contract.Message) {
	msg.Pending = true
	if msg.CreatedAt.IsZero() {
		msg.CreatedAt = time.Now().UTC()
	}
	if msg.ID == "" && msg.ClientMsgID != "" {
		msg.ID = "pending-" + msg.ClientMsgID
	}
	r.mu.Lock()
	if r.pendingMsgs[msg.ConversationID] == nil {
		r.pendingMsgs[msg.ConversationID] = make(map[string]contract.Message)
	}
	if msg.ClientMsgID != "" {
		r.pendingMsgs[msg.ConversationID][msg.ClientMsgID] = msg
	}
	r.mu.Unlock()

	r.broadcast("im:message", im.WSMessageEvent{
		Type:           "im:message",
		ConversationID: msg.ConversationID,
		Message:        toIMMessage(msg),
		Delivery:       im.DeliveryPending,
	})
	r.emitChanged("message", msg.ConversationID)
	r.offer(context.Background(), msg, false, nil)
}

func (r *Runtime) handleDelivered(msg contract.Message) {
	r.clearPendingAndFailed(msg.ConversationID, msg.ClientMsgID)
	r.upsertCachedMessage(msg)
	r.broadcast("im:message", im.WSMessageEvent{
		Type:           "im:message",
		ConversationID: msg.ConversationID,
		Message:        toIMMessage(msg),
		Delivery:       im.DeliverySent,
	})
	r.emitChanged("message", msg.ConversationID)
	if r.onDelivered != nil {
		r.onDelivered(msg)
	}
}

func (r *Runtime) handleFailed(cmd contract.SendMessageCmd, reason *contract.Error) {
	code := contract.Internal
	msg := "delivery failed"
	if reason != nil {
		code = reason.Code
		msg = sanitizeSingleLine(reason.Message, 160)
	}
	r.mu.Lock()
	if m := r.pendingMsgs[cmd.ConversationID]; m != nil && cmd.ClientMsgID != "" {
		delete(m, cmd.ClientMsgID)
	}
	if r.failedMsgs[cmd.ConversationID] == nil {
		r.failedMsgs[cmd.ConversationID] = make(map[string]FailedMessage)
	}
	if cmd.ClientMsgID != "" {
		r.failedMsgs[cmd.ConversationID][cmd.ClientMsgID] = FailedMessage{
			Cmd:   cmd,
			Error: msg,
			At:    time.Now().UTC(),
		}
	}
	r.mu.Unlock()

	r.broadcast("im:message_failed", map[string]any{
		"type":            "im:message_failed",
		"conversation_id": cmd.ConversationID,
		"client_msg_id":   cmd.ClientMsgID,
		"code":            string(code),
		"message":         msg,
	})
	r.emitChanged("message", cmd.ConversationID)
	if r.onFailed != nil {
		r.onFailed(cmd, &contract.Error{Code: code, Message: msg})
	}
}

func (r *Runtime) claimWakeKey(convID, clientMsgID, msgID string) bool {
	key := clientMsgID
	if key == "" {
		key = msgID
	}
	if key == "" {
		return true
	}
	full := convID + "\x00" + key
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, exists := r.wokenKeys[full]; exists {
		return false
	}
	if len(r.wokenOrder) >= maxWokenCacheEntries {
		oldest := r.wokenOrder[0]
		r.wokenOrder = r.wokenOrder[1:]
		delete(r.wokenKeys, oldest)
	}
	r.wokenKeys[full] = struct{}{}
	r.wokenOrder = append(r.wokenOrder, full)
	return true
}

// releaseWakeKey lets a message be offered again after a failed lookup.
func (r *Runtime) releaseWakeKey(convID, clientMsgID, msgID string) {
	r.mu.Lock()
	delete(r.wokenKeys, convID+"\x00"+cmp.Or(clientMsgID, msgID))
	r.mu.Unlock()
}

// SetSlackSoloResolver supplies authoritative membership for mirrored channels.
func (r *Runtime) SetSlackSoloResolver(resolve func(context.Context, contract.Message) (string, bool)) {
	r.mu.Lock()
	r.slackSolo = resolve
	r.mu.Unlock()
}

func (r *Runtime) soloTarget(ctx context.Context, msg contract.Message, members []contract.Member) string {
	r.mu.RLock()
	resolve := r.slackSolo
	r.mu.RUnlock()
	if resolve != nil {
		if id, mapped := resolve(ctx, msg); mapped {
			return id
		}
	}
	if strings.HasPrefix(msg.ClientMsgID, "slk-") || msg.Sender.HostID == "slack" {
		return ""
	}
	var sole string
	for _, member := range members {
		if member.Actor.Kind == contract.Bot {
			if sole != "" {
				return ""
			}
			sole = member.Actor.ID
		}
	}
	return sole
}

// wakeForMessage puts a message in the lanes of the assistants it is for. An error means that they
// couldn't be found out for now. handled, if given, tells which of them have the message already.
func (r *Runtime) wakeForMessage(ctx context.Context, msg contract.Message, isRemote bool, handled func(botID, messageID string) bool) (err error) {
	if r.wakeFn == nil || msg.DeletedAt != nil || strings.HasPrefix(msg.ClientMsgID, "slk-history-") {
		return nil
	}
	if !r.claimWakeKey(msg.ConversationID, msg.ClientMsgID, msg.ID) {
		return nil
	}
	defer func() {
		if err != nil {
			r.releaseWakeKey(msg.ConversationID, msg.ClientMsgID, msg.ID)
		}
	}()

	snap := r.snapshot()
	conv, members, ok := r.cachedConvAndMembers(msg.ConversationID)
	freshMembers := false
	if strings.HasPrefix(msg.ClientMsgID, "slk-") && !isRemote {
		ok = false
	}
	if !ok {
		if msg.Pending {
			return nil
		}
		conv, err = snap.client.GetConversation(ctx, msg.ConversationID)
		if err == nil {
			r.cacheConversation(conv)
			members, err = snap.client.ListMembers(ctx, msg.ConversationID)
		}
		var gone *contract.Error
		if errors.As(err, &gone) && gone.Code == contract.NotFound {
			return nil
		}
		if err != nil {
			return err
		}
		r.cacheMembers(msg.ConversationID, members)
		freshMembers = true
	}

	mentionSet := make(map[string]struct{}, len(msg.Mentions))
	explicit := false
	for _, a := range msg.Mentions {
		mentionSet[a.ID] = struct{}{}
		explicit = explicit || a.Kind != contract.Human
	}
	bodyLower := strings.ToLower(msg.Body)
	solo := ""
	if conv.Kind == contract.Channel && !conv.Archived && !explicit && msg.Sender.Kind == contract.Human && msg.Sender.ID != "" {
		// Membership events may lag the send, including optimistic pending sends.
		if !freshMembers {
			if current, err := snap.client.ListMembers(ctx, msg.ConversationID); err == nil {
				members, freshMembers = current, true
			} else if !isRemote && !msg.Pending {
				var gone *contract.Error
				if errors.As(err, &gone) && gone.Code == contract.NotFound {
					return nil
				}
				return err
			}
		}
		if freshMembers {
			solo = r.soloTarget(ctx, msg, members)
		}
	}

	var targets []LocalBot
	var implicit LocalBot
	for _, m := range members {
		if m.Actor.Kind != contract.Bot || m.Actor.ID == msg.Sender.ID {
			continue
		}
		// Require BOTH local bot registration AND matching HostID (or blank HostID in standalone local mode)
		// so Host A never wakes a bot hosted on Host B.
		memberHost := strings.TrimSpace(m.HostID)
		if memberHost == "" {
			memberHost = strings.TrimSpace(m.Actor.HostID)
		}
		if memberHost != "" && memberHost != snap.localHostID && memberHost != r.standaloneHostID {
			continue
		}
		bot, isLocal := r.lookupLocalBot(m.Actor.ID)
		if !isLocal {
			continue
		}
		if conv.Kind == contract.DM {
			targets = append(targets, bot)
			continue
		}
		_, mentioned := mentionSet[m.Actor.ID]
		if !mentioned && bot.ID != "" {
			_, mentioned = mentionSet[bot.ID]
		}
		if !explicit && !mentioned && !strings.HasPrefix(msg.ClientMsgID, "slk-") && bot.Handle != "" && strings.Contains(bodyLower, "@"+strings.ToLower(bot.Handle)) {
			mentioned = true
		}
		if mentioned {
			targets = append(targets, bot)
		} else if solo != "" && solo == m.Actor.ID {
			implicit = bot
		}
	}
	if len(targets) == 0 && implicit.ID != "" && (r.paEngine == nil || r.paEngine.CanAutoWake(ctx, implicit.ID)) {
		targets = append(targets, implicit)
	}
	if len(targets) == 0 {
		return nil
	}

	attachments := sync.OnceValues(func() ([]map[string]any, []string) {
		return r.materializeWakeAttachments(ctx, targets[0].MemberID, msg)
	})
	for _, bot := range targets {
		if handled != nil && handled(bot.ID, msg.ID) {
			continue
		}
		if err := r.fileWake(ctx, newWake(msg, bot, isRemote), msg, bot, func(ctx context.Context, w imwake.Wake) {
			items, notes := attachments()
			r.wakeBot(ctx, w, snap.owner.ID, bot, conv, members, msg, items, notes, isRemote)
		}); err != nil {
			return err
		}
	}
	return nil
}

// wakeBot hands one message to one assistant. It may wait for the agent.
func (r *Runtime) wakeBot(ctx context.Context, w imwake.Wake, ownerID string, bot LocalBot, conv contract.Conversation, members []contract.Member, msg contract.Message, items []map[string]any, notes []string, isRemote bool) {
	imMsg := appendWakeAttachmentNotes(r.localWakeMessage(ctx, msg), notes)
	intentID := msg.ClientMsgID
	if intentID == "" {
		intentID = msg.ID
	}
	res, called, err := r.callAssistant(ctx, w, im.BotWakeRequest{
		SelfMemberID:   ownerID,
		DeliveryID:     uuid.NewString(),
		IntentID:       fmt.Sprintf("v2:%s:%s:%s", msg.ConversationID, intentID, bot.ID),
		Attempt:        1,
		DisplayText:    wakeDisplayText(msg, imMsg.Body),
		Conversation:   toIMConversation(conv, members),
		Message:        imMsg,
		Messages:       []im.Message{imMsg},
		Items:          items,
		CoalescedCount: 1,
		DeliveredAt:    time.Now().UTC(),
		BotMember: im.Member{
			ID:          bot.MemberID,
			Kind:        im.MemberKindBot,
			Status:      im.MemberStatusActive,
			Handle:      bot.Handle,
			DisplayName: bot.DisplayName,
			IsLocal:     true,
			LocalBotID:  bot.ID,
		},
		LocalBotID: bot.ID,
		IsRemote:   isRemote,
	})
	if err != nil {
		r.wakeFailed(msg, bot, err)
		return
	}
	if !called {
		return
	}
	phase := res.Phase
	if phase == nil {
		p := im.PhasePickedUp
		phase = &p
	}
	r.UpdateReceiptUnlessFinal(msg.ConversationID, im.Receipt{
		MessageID:     msg.ID,
		BotMemberID:   bot.MemberID,
		Phase:         phase,
		Dispatch:      res.Dispatch,
		QueuePosition: res.QueuePosition,
		StatusDetail:  res.StatusDetail,
	}, "")
}

func (r *Runtime) wakeFailed(msg contract.Message, bot LocalBot, err error) {
	r.logger.Warn("imv2 bot wake failed", "bot_id", bot.ID, "conversation_id", msg.ConversationID, "error", sanitizeErr(err))
	failed := im.PhaseFailed
	r.UpdateReceipt(msg.ConversationID, im.Receipt{
		MessageID:    msg.ID,
		BotMemberID:  bot.MemberID,
		Phase:        &failed,
		StatusDetail: sanitizeErr(err),
	}, "")
}

func safeWakePathPart(raw string) string {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return "item"
	}
	var b strings.Builder
	b.Grow(len(cleaned))
	for _, r := range cleaned {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), ".")
	if out == "" {
		return "item"
	}
	if len(out) > 96 {
		out = out[len(out)-96:]
	}
	return out
}

func appendWakeAttachmentNotes(msg im.Message, notes []string) im.Message {
	if len(notes) == 0 {
		return msg
	}
	joined := strings.Join(notes, "\n")
	if strings.TrimSpace(msg.Body) == "" {
		msg.Body = joined
	} else {
		msg.Body = msg.Body + "\n" + joined
	}
	return msg
}

// downloadWakeAttachmentBytes downloads and fully reads a V2 attachment body
// under a detached bounded timeout context so neither premature cancel() nor a
// finished HTTP request context can abort streaming resp.Body mid-read.
func (r *Runtime) downloadWakeAttachmentBytes(
	ctx context.Context,
	client sdk.Client,
	botMemberID string,
	convID string,
	attID string,
) (contract.AttachmentRef, []byte, error, error) {
	baseCtx := r.backgroundCtx()
	if baseCtx == context.Background() && ctx != nil {
		baseCtx = context.WithoutCancel(ctx)
	}
	dlCtx, cancel := context.WithTimeout(baseCtx, wakeAttachmentTimeout)
	defer cancel()

	var ref contract.AttachmentRef
	var rc io.ReadCloser
	var err error
	if strings.TrimSpace(botMemberID) != "" {
		ref, rc, err = client.DownloadAttachment(sdk.WithAsBot(dlCtx, botMemberID), convID, attID)
		if err != nil && rc != nil {
			_ = rc.Close()
			rc = nil
		}
	}
	if rc == nil || err != nil {
		ref, rc, err = client.DownloadAttachment(dlCtx, convID, attID)
	}
	if err != nil || rc == nil {
		if rc != nil {
			_ = rc.Close()
		}
		if err == nil {
			err = errors.New("empty attachment stream")
		}
		return contract.AttachmentRef{}, nil, err, nil
	}
	defer func() { _ = rc.Close() }()

	data, readErr := io.ReadAll(io.LimitReader(rc, maxV2AttachmentBytes+1))
	return ref, data, nil, readErr
}

// materializeWakeAttachments downloads V2 message attachments into
// <dataDir>/im-v2-attachments/wake-cache/ and returns both structured
// TurnInput Items (localImage / localFile) and prompt attachment annotations.
func (r *Runtime) materializeWakeAttachments(ctx context.Context, botMemberID string, msg contract.Message) ([]map[string]any, []string) {
	if len(msg.Attachments) == 0 {
		return nil, nil
	}
	snap := r.snapshot()
	if snap.client == nil {
		return nil, nil
	}
	cacheRoot := strings.TrimSpace(r.attachmentDir)
	if cacheRoot == "" {
		cacheRoot = filepath.Join(os.TempDir(), "gian-im-v2-attachments")
	}
	cacheDir := filepath.Join(cacheRoot, "wake-cache", safeWakePathPart(msg.ConversationID))
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		if r.logger != nil {
			r.logger.Warn("imv2 wake attachment cache dir failed", "conversation_id", msg.ConversationID, "error", sanitizeErr(err))
		}
		return nil, nil
	}

	items := make([]map[string]any, 0, len(msg.Attachments))
	notes := make([]string, 0, len(msg.Attachments))
	pasteInlineBudget := maxWakeInlinePasteBytes
	for _, att := range msg.Attachments {
		attID := strings.TrimSpace(att.ID)
		if attID == "" {
			continue
		}
		displayName := filepath.Base(strings.ReplaceAll(strings.TrimSpace(att.Name), "\\", "/"))
		if displayName == "" || displayName == "." || displayName == ".." {
			displayName = attID
		}
		fileName := safeWakePathPart(attID) + "-" + safeWakePathPart(displayName)
		localPath := filepath.Join(cacheDir, fileName)

		mimeType := strings.TrimSpace(att.ContentType)
		size := att.Size
		var head []byte
		var downloadedData []byte

		fi, statErr := os.Stat(localPath)
		if statErr == nil && fi.Mode().IsRegular() && fi.Size() > 0 && fi.Size() <= maxV2AttachmentBytes &&
			(att.Size <= 0 || fi.Size() == att.Size) {
			size = fi.Size()
			if mimeType == "" || strings.EqualFold(mimeType, "application/octet-stream") {
				if f, openErr := os.Open(localPath); openErr == nil {
					buf := make([]byte, 512)
					if n, _ := f.Read(buf); n > 0 {
						head = buf[:n]
					}
					_ = f.Close()
				}
			}
		} else {
			ref, data, dlErr, readErr := r.downloadWakeAttachmentBytes(ctx, snap.client, botMemberID, msg.ConversationID, attID)
			if dlErr != nil {
				if r.logger != nil {
					r.logger.Warn("imv2 wake attachment download failed", "conversation_id", msg.ConversationID, "attachment_id", attID, "error", sanitizeErr(dlErr))
				}
				continue
			}
			if readErr == nil && ((ref.Size > 0 && int64(len(data)) != ref.Size) || (att.Size > 0 && int64(len(data)) != att.Size)) {
				readErr = errors.New("attachment size mismatch")
			}
			if readErr != nil || len(data) == 0 || len(data) > maxV2AttachmentBytes {
				if r.logger != nil {
					r.logger.Warn("imv2 wake attachment read failed", "conversation_id", msg.ConversationID, "attachment_id", attID, "size", len(data), "error", sanitizeErr(readErr))
				}
				continue
			}
			if ref.Name != "" && displayName == attID {
				cand := filepath.Base(strings.ReplaceAll(strings.TrimSpace(ref.Name), "\\", "/"))
				if cand != "" && cand != "." && cand != ".." {
					displayName = cand
					fileName = safeWakePathPart(attID) + "-" + safeWakePathPart(displayName)
					localPath = filepath.Join(cacheDir, fileName)
				}
			}
			tmpFile, tmpErr := os.CreateTemp(cacheDir, ".wake-*")
			if tmpErr != nil {
				continue
			}
			tmpPath := tmpFile.Name()
			_, wErr := tmpFile.Write(data)
			cErr := tmpFile.Close()
			if wErr != nil || cErr != nil {
				_ = os.Remove(tmpPath)
				continue
			}
			_ = os.Chmod(tmpPath, 0o600)
			if rErr := os.Rename(tmpPath, localPath); rErr != nil {
				_ = os.Remove(tmpPath)
				continue
			}
			downloadedData = data
			size = int64(len(data))
			if len(data) > 512 {
				head = data[:512]
			} else {
				head = data
			}
			if mimeType == "" || strings.EqualFold(mimeType, "application/octet-stream") {
				mimeType = strings.TrimSpace(ref.ContentType)
			}
		}

		if mimeType == "" || strings.EqualFold(mimeType, "application/octet-stream") {
			mimeType = detectAttachmentMIME(displayName, head)
		}
		itemType := "localFile"
		if strings.HasPrefix(strings.ToLower(mimeType), "image/") || attachmentKindFromRef(contract.AttachmentRef{Name: displayName, ContentType: mimeType}) == "image" {
			itemType = "localImage"
		}
		items = append(items, map[string]any{
			"type": itemType,
			"path": localPath,
			"ref":  attID,
			"name": displayName,
			"mime": mimeType,
			"size": size,
		})
		attRef := contract.AttachmentRef{ID: attID, Name: displayName, ContentType: mimeType, Size: size}
		if isPastedTextAttachment(attRef) && pasteInlineBudget > 0 {
			pasteData := downloadedData
			if pasteData == nil {
				if f, openErr := os.Open(localPath); openErr == nil {
					pasteData, _ = io.ReadAll(io.LimitReader(f, int64(pasteInlineBudget)+1))
					_ = f.Close()
				}
			}
			if len(pasteData) > 0 {
				truncated := len(pasteData) > pasteInlineBudget || size > int64(pasteInlineBudget)
				text := truncateUTF8Bytes(pasteData, pasteInlineBudget)
				if isValidPastedTextPayload(text) {
					total := size
					if int64(len(pasteData)) > total {
						total = int64(len(pasteData))
					}
					notes = append(notes, formatPastedTextNote(displayName, text, localPath, truncated, total))
					if truncated {
						pasteInlineBudget = 0
					} else {
						pasteInlineBudget -= len(text)
					}
					continue
				}
			}
		}
		notes = append(notes, fmt.Sprintf("[Attachment: %s (%s)]", mimeType, localPath))
	}
	return items, notes
}

func (r *Runtime) isOwnerMemberID(memberID string) bool {
	if memberID == "" {
		return false
	}
	ownerID := r.Owner().ID
	return memberID == ownerID || memberID == DefaultLocalOwnerID || memberID == "local_owner"
}

func (r *Runtime) emitChanged(scope, convID string) {
	rev := r.revision.Add(1)
	ev := im.WSChangedEvent{
		Type:           "im:changed",
		Scope:          scope,
		ConversationID: convID,
		Revision:       rev,
	}
	if r.evBus != nil {
		r.evBus.Publish(bus.Event{Topic: "im:changed", Payload: ev, Timestamp: time.Now().UTC()})
	}
	r.broadcast("im:changed", ev)
}

func (r *Runtime) broadcast(typ string, payload any) {
	if r.wsHub == nil {
		return
	}
	r.wsHub.Broadcast(ws.OutboundMessage{Type: typ, Payload: payload})
}

func sleepContext(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func sanitizeSingleLine(s string, maxLen int) string {
	cleaned := strings.Join(strings.Fields(s), " ")
	if maxLen > 0 && len(cleaned) > maxLen {
		return cleaned[:maxLen]
	}
	return cleaned
}

func sanitizeErr(err error) string {
	if err == nil {
		return ""
	}
	var ce *contract.Error
	if errors.As(err, &ce) {
		return string(ce.Code) + ": " + sanitizeSingleLine(ce.Message, 160)
	}
	return sanitizeSingleLine(err.Error(), 160)
}

func toIMConversation(conv contract.Conversation, members []contract.Member) im.Conversation {
	var namePtr, topicPtr *string
	if conv.Name != "" {
		n := conv.Name
		namePtr = &n
	}
	if conv.Topic != "" {
		t := conv.Topic
		topicPtr = &t
	}
	ids := make([]string, 0, len(members))
	for _, m := range members {
		ids = append(ids, m.Actor.ID)
	}
	var archivedAt *string
	if conv.Archived {
		ts := im.FormatTimestamp(conv.UpdatedAt)
		archivedAt = &ts
	}
	syncState := im.SyncStateSynced
	if conv.CompanyID == DefaultLocalCompanyID {
		syncState = im.SyncStateLocalOnly
	}
	return im.Conversation{
		ID:         conv.ID,
		Kind:       im.ConversationKind(conv.Kind),
		Name:       namePtr,
		Topic:      topicPtr,
		DMKey:      conv.DMKey,
		SyncState:  syncState,
		MemberIDs:  ids,
		CreatedAt:  im.FormatTimestamp(conv.CreatedAt),
		ArchivedAt: archivedAt,
	}
}

func (r *Runtime) toIMMemberRich(m contract.Member, localHostID string) im.Member {
	memberHost := strings.TrimSpace(m.HostID)
	if memberHost == "" {
		memberHost = strings.TrimSpace(m.Actor.HostID)
	}
	isLocal := memberHost != "" && memberHost == localHostID
	handle := m.Actor.ID
	displayName := m.Actor.ID
	var hostLabel *string
	var metadata json.RawMessage
	var localBotID string

	if m.Actor.Kind == contract.Bot {
		if b, ok := r.lookupLocalBot(m.Actor.ID); ok && (memberHost == "" || memberHost == localHostID) {
			isLocal = true
			localBotID = b.ID
			if b.Handle != "" {
				handle = b.Handle
			}
			if b.DisplayName != "" {
				displayName = b.DisplayName
			}
		}
	}
	if rm, ok := r.lookupRemoteMember(m.Actor.ID); ok {
		if rm.Handle != "" {
			handle = rm.Handle
		}
		if rm.DisplayName != "" {
			displayName = rm.DisplayName
		}
		if rm.HostLabel != "" {
			hl := rm.HostLabel
			hostLabel = &hl
		}
		metadata = rm.Metadata
	}
	if m.Actor.ID == r.Owner().ID {
		isLocal = true
		snap := r.snapshot()
		if snap.handle != "" {
			handle = snap.handle
		}
		if snap.displayName != "" {
			displayName = snap.displayName
		}
	}
	if m.Actor.Kind == contract.Bot && isLocal && localBotID == "" {
		localBotID = strings.TrimPrefix(m.Actor.ID, "bot_")
	}
	if displayName == m.Actor.ID && r.isDeletedLocalBotActor(m.Actor.ID, memberHost, r.snapshot()) {
		displayName = r.deletedLocalBotLabel(m.Actor.ID)
	}
	return im.Member{
		ID:          m.Actor.ID,
		Kind:        im.MemberKind(m.Actor.Kind),
		Status:      im.MemberStatusActive,
		Handle:      handle,
		DisplayName: displayName,
		HostLabel:   hostLabel,
		IsLocal:     isLocal,
		Metadata:    metadata,
		LocalBotID:  localBotID,
	}
}

func toIMMember(m contract.Member, localHostID string) im.Member {
	memberHost := strings.TrimSpace(m.HostID)
	if memberHost == "" {
		memberHost = strings.TrimSpace(m.Actor.HostID)
	}
	isLocal := memberHost != "" && memberHost == localHostID
	var localBotID string
	if m.Actor.Kind == contract.Bot && isLocal {
		localBotID = strings.TrimPrefix(m.Actor.ID, "bot_")
	}
	return im.Member{
		ID:          m.Actor.ID,
		Kind:        im.MemberKind(m.Actor.Kind),
		Status:      im.MemberStatusActive,
		Handle:      m.Actor.ID,
		DisplayName: m.Actor.ID,
		IsLocal:     isLocal,
		LocalBotID:  localBotID,
	}
}

func toIMMessage(m contract.Message) im.Message {
	var rootID *string
	if m.RootID != "" {
		r := m.RootID
		rootID = &r
	}
	mentions := make([]string, 0, len(m.Mentions))
	for _, a := range m.Mentions {
		mentions = append(mentions, a.ID)
	}
	var editedAt *string
	if m.EditedAt != nil {
		ts := im.FormatTimestamp(*m.EditedAt)
		editedAt = &ts
	}
	var broadcastRoot string
	if m.AlsoSend && m.RootID != "" {
		broadcastRoot = m.RootID
	}
	return im.Message{
		BroadcastRootID: broadcastRoot,
		ID:              m.ID,
		ConversationID:  m.ConversationID,
		SenderMemberID:  m.Sender.ID,
		RootID:          rootID,
		Body:            m.Body,
		Mentions:        mentions,
		CreatedAt:       im.FormatTimestamp(m.CreatedAt),
		EditedAt:        editedAt,
		ClientMsgID:     m.ClientMsgID,
		ServerSeq:       uint64(max(m.Seq, 0)),
	}
}

func toIMReactions(list []contract.Reaction) []im.Reaction {
	out := make([]im.Reaction, 0, len(list))
	byEmoji := make(map[string]int, len(list))
	for _, r := range list {
		emoji := NormalizeReactionEmoji(r.Emoji)
		if emoji == "" {
			continue
		}
		idx, exists := byEmoji[emoji]
		if !exists {
			byEmoji[emoji] = len(out)
			out = append(out, im.Reaction{
				Emoji:     emoji,
				MemberIDs: slices.Clone(r.MemberIDs),
			})
			continue
		}
		for _, mid := range r.MemberIDs {
			if !slices.Contains(out[idx].MemberIDs, mid) {
				out[idx].MemberIDs = append(out[idx].MemberIDs, mid)
			}
		}
	}
	return out
}

// WireMessage extends im.Message with V2-native fields while preserving full
// JSON compatibility with V1 clients.
type WireMessage struct {
	im.Message
	Seq         int64                    `json:"seq,omitempty"`
	AlsoSend    bool                     `json:"also_send,omitempty"`
	DeletedAt   *string                  `json:"deleted_at,omitempty"`
	Pending     bool                     `json:"pending,omitempty"`
	Reactions   []im.Reaction            `json:"reactions,omitempty"`
	Attachments []contract.AttachmentRef `json:"attachments,omitempty"`
}

func toWireMessage(m contract.Message) WireMessage {
	wm := WireMessage{
		Message:     toIMMessage(m),
		Seq:         m.Seq,
		AlsoSend:    m.AlsoSend,
		Pending:     m.Pending,
		Reactions:   toIMReactions(m.Reactions),
		Attachments: slices.Clone(m.Attachments),
	}
	if m.DeletedAt != nil {
		ts := im.FormatTimestamp(*m.DeletedAt)
		wm.DeletedAt = &ts
	}
	return wm
}
