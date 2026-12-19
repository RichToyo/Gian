package im

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

const defaultLocalOwnerID = "mem_local_owner"

// ServiceOptions configures the unified Local + Company IM Service.
type ServiceOptions struct {
	Store              *Store
	KeyStore           KeyStore
	ReceiptVault       KeyVault // Optional vault for encrypting im_sync_receipts payloads
	HTTPClient         *http.Client
	WSHub              WSBroadcaster
	Bus                EventPublisher
	BotWake            BotWakeDriver
	Translator         TranslationDriver
	Logger             *slog.Logger
	CompanyDisabled    bool
	LocalOwner         *Identity
	BotHopCap          int
	WSBaseBackoff      time.Duration
	WSMaxBackoff       time.Duration
	WSPingInterval     time.Duration
	WSPollFallback     time.Duration
	OutboxBaseDelay    time.Duration
	OutboxMaxDelay     time.Duration
	WakePersistTimeout time.Duration
	CloseTimeout       time.Duration
	LocalMachineID     string
	WakeMaxLookback    time.Duration
	BusyWakeWindow     func(context.Context, string) time.Duration
	WakeCoalesceMax    int
	Clock              func() time.Time
}

// Service implements the unified Local IM + Company IM engine.
type Service struct {
	store              *Store
	keys               KeyStore
	receiptVault       KeyVault
	httpClient         *http.Client
	wsHub              WSBroadcaster
	bus                EventPublisher
	botWake            BotWakeDriver
	translator         TranslationDriver
	logger             *slog.Logger
	companyDisabled    bool
	localOwner         Identity
	botHopCap          int
	wsBaseBackoff      time.Duration
	wsMaxBackoff       time.Duration
	wsPingInterval     time.Duration
	wsPollFallback     time.Duration
	outboxBaseDelay    time.Duration
	outboxMaxDelay     time.Duration
	wakePersistTimeout time.Duration
	closeTimeout       time.Duration
	localMachineID     string
	wakeMaxLookback    time.Duration
	busyWakeWindow     func(context.Context, string) time.Duration
	wakeCoalesceMax    int
	clock              func() time.Time
	instanceID         string
	claimSeq           atomic.Uint64

	mu                     sync.RWMutex
	closing                bool
	enrolling              bool
	unenrolling            bool
	publishing             bool
	clearingPending        bool
	companyGen             uint64
	client                 *CompanyClient
	wsClient               *WSClient
	outbox                 *OutboxWorker
	baseCtx                context.Context
	baseCancel             context.CancelFunc
	closeCtx               context.Context
	closeCancel            context.CancelFunc
	remoteEpochCtx         context.Context
	remoteEpochCancel      context.CancelFunc
	companyWakeCtx         context.Context
	companyWakeCancel      context.CancelFunc
	remoteWG               sync.WaitGroup
	postTxWG               sync.WaitGroup
	wakeProdWG             sync.WaitGroup
	companyWakeWG          sync.WaitGroup
	wakePersistCtx         context.Context
	wakePersistCancel      context.CancelFunc
	wakePersistClosed      atomic.Bool
	wakePersistWG          sync.WaitGroup
	inflightFinalizers     map[string]int
	pendingWakeReleases    map[string]deferredWakeRelease
	pendingWakeCompletions map[string]deferredWakeCompletion
	wakeRetryScheduled     map[string]bool
	wakeRetryBackoff       map[string]time.Duration
	syncSem                chan struct{}
	recoveryErr            error
	syncCancel             context.CancelCauseFunc
	revision               atomic.Uint64
	started                bool
	selfMember             string
	selfDevice             string
	enrollmentID           string
	enrolled               bool
	held                   bool
	authBlocked            bool
	connState              ConnectionState

	botFIFOMu sync.Mutex
	botLocks  map[string]*sync.Mutex

	purgeMu     sync.Mutex
	purgeClosed atomic.Bool
	purgeActive sync.WaitGroup

	emitMu     sync.RWMutex
	emitClosed atomic.Bool
}

type deferredWakeRelease struct {
	intentID          string
	botMemberID       string
	enrollmentID      string
	attempt           int
	leaseOwner        string
	isCompany         bool
	companyGen        uint64
	inFlight          bool
	deleteStartMarker bool
}

type deferredWakeCompletion struct {
	intentID     string
	botMemberID  string
	enrollmentID string
	attempt      int
	leaseOwner   string
	status       string
	isCompany    bool
	companyGen   uint64
	inFlight     bool
}

func (s *Service) nextClaimLease() string {
	return fmt.Sprintf("%s:%d", s.instanceID, s.claimSeq.Add(1))
}

// NewService constructs a unified Local + Company IM service, ensures the local
// owner identity exists in SQLite, and finishes any interrupted unenroll recovery (P1-7).
func NewService(ctx context.Context, opts ServiceOptions) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("im: Store is required")
	}
	ks := opts.KeyStore
	if ks == nil {
		ks = NewMemoryKeyStore()
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	owner := Identity{
		ID:          defaultLocalOwnerID,
		Handle:      "owner",
		DisplayName: "Owner",
	}
	if opts.LocalOwner != nil {
		if opts.LocalOwner.ID != "" {
			owner.ID = opts.LocalOwner.ID
		}
		if opts.LocalOwner.Handle != "" {
			owner.Handle = opts.LocalOwner.Handle
		}
		if opts.LocalOwner.DisplayName != "" {
			owner.DisplayName = opts.LocalOwner.DisplayName
		}
	}
	hopCap := opts.BotHopCap
	if hopCap <= 0 {
		hopCap = DefaultBotHopCap
	}
	wakePersistTimeout := opts.WakePersistTimeout
	if wakePersistTimeout <= 0 {
		wakePersistTimeout = 5 * time.Second
	}
	closeTimeout := opts.CloseTimeout
	if closeTimeout <= 0 {
		closeTimeout = 5 * time.Second
	}
	localMachineID := strings.TrimSpace(opts.LocalMachineID)
	if localMachineID == "" {
		localMachineID = DefaultLocalMachineID
	}
	wakeMaxLookback := opts.WakeMaxLookback
	if wakeMaxLookback <= 0 {
		wakeMaxLookback = DefaultWakeMaxLookback
	}
	wakeCoalesceMax := opts.WakeCoalesceMax
	if wakeCoalesceMax <= 0 {
		wakeCoalesceMax = DefaultWakeCoalesceMax
	}
	clk := opts.Clock
	if clk == nil {
		clk = time.Now
	}

	client, err := NewCompanyClient(CompanyClientOptions{
		HTTPClient: opts.HTTPClient,
	})
	if err != nil {
		return nil, err
	}

	wakePersistCtx, wakePersistCancel := context.WithCancel(context.Background())
	closeCtx, closeCancel := context.WithCancel(context.Background())

	svc := &Service{
		store:                  opts.Store,
		keys:                   ks,
		receiptVault:           opts.ReceiptVault,
		httpClient:             opts.HTTPClient,
		wsHub:                  opts.WSHub,
		bus:                    opts.Bus,
		botWake:                opts.BotWake,
		translator:             opts.Translator,
		logger:                 logger,
		companyDisabled:        opts.CompanyDisabled,
		localOwner:             owner,
		botHopCap:              hopCap,
		wsBaseBackoff:          opts.WSBaseBackoff,
		wsMaxBackoff:           opts.WSMaxBackoff,
		wsPingInterval:         opts.WSPingInterval,
		wsPollFallback:         opts.WSPollFallback,
		outboxBaseDelay:        opts.OutboxBaseDelay,
		outboxMaxDelay:         opts.OutboxMaxDelay,
		wakePersistTimeout:     wakePersistTimeout,
		closeTimeout:           closeTimeout,
		localMachineID:         localMachineID,
		wakeMaxLookback:        wakeMaxLookback,
		busyWakeWindow:         opts.BusyWakeWindow,
		wakeCoalesceMax:        wakeCoalesceMax,
		clock:                  clk,
		instanceID:             newPrefixedID("svc"),
		client:                 client,
		closeCtx:               closeCtx,
		closeCancel:            closeCancel,
		wakePersistCtx:         wakePersistCtx,
		wakePersistCancel:      wakePersistCancel,
		inflightFinalizers:     make(map[string]int),
		pendingWakeReleases:    make(map[string]deferredWakeRelease),
		pendingWakeCompletions: make(map[string]deferredWakeCompletion),
		wakeRetryScheduled:     make(map[string]bool),
		wakeRetryBackoff:       make(map[string]time.Duration),
		syncSem:                make(chan struct{}, 1),
		selfMember:             owner.ID,
		connState:              ConnDisconnected,
		botLocks:               make(map[string]*sync.Mutex),
	}

	// Ensure local human owner member exists so Local IM works immediately offline.
	if err := svc.store.UpsertMemberScoped(ctx, Member{
		ID:          owner.ID,
		Locality:    "local",
		Kind:        MemberKindHuman,
		Status:      MemberStatusActive,
		Handle:      owner.Handle,
		DisplayName: owner.DisplayName,
		IsLocal:     true,
		SyncState:   SyncStateLocalOnly,
	}, ScopeLocal, ""); err != nil {
		return nil, fmt.Errorf("im: seed local owner: %w", err)
	}

	svc.outbox = NewOutboxWorker(OutboxWorkerOptions{
		Store:       svc.store,
		Client:      svc.client,
		Logger:      svc.logger,
		BaseBackoff: svc.outboxBaseDelay,
		MaxBackoff:  svc.outboxMaxDelay,
		closeCtx:    svc.closeCtx,
		writeGuard:  svc.outboxWriteGuard,
		onAuthFailed: func(ctx context.Context, err error) error {
			return svc.markAuthFailed(ctx, err)
		},
		Callbacks: OutboxCallbacks{
			OnMessageReconciled: func(msg Message) {
				if done, err := svc.tryEnterCloseGuardedPostTx(); err == nil {
					defer done()
					svc.broadcastMessage(msg, DeliverySent)
				}
			},
			OnMessageFailed: func(localMessageID string, err error) {
				if done, gerr := svc.tryEnterCloseGuardedPostTx(); gerr == nil {
					defer done()
					if msg, merr := svc.store.GetMessage(svc.closeCtx, localMessageID); merr == nil && msg != nil {
						svc.broadcastChanged("message", msg.ConversationID)
					}
				}
			},
			OnAuthFailed: func(err error) {
				if !svc.isClosing() {
					_ = svc.markAuthFailed(svc.closeCtx, err)
				}
			},
			OnChanged: func(scope, conversationID string) {
				if done, err := svc.tryEnterCloseGuardedPostTx(); err == nil {
					defer done()
					svc.broadcastChanged(scope, conversationID)
				}
			},
		},
	})

	// Restore persisted Company IM enrollment or complete interrupted unenroll recovery (P1-7, P1-9).
	if err := svc.restoreAccount(ctx); err != nil {
		return nil, err
	}

	return svc, nil
}

func (s *Service) restoreAccount(ctx context.Context) error {
	acc, err := s.store.GetAccount(ctx)
	if err != nil || acc == nil {
		return err
	}
	// P1-7: Complete any interrupted unenroll; propagate errors without discarding marker!
	if acc.ClearingMarker != "" {
		if err := s.keys.Delete(); err != nil {
			return fmt.Errorf("im recovery: delete key failed (marker retained): %w", err)
		}
		if err := s.store.PurgeCompanyData(ctx); err != nil {
			return fmt.Errorf("im recovery: purge company data failed (marker retained): %w", err)
		}
		return nil
	}
	// R2-11: If Company IM is disabled, never load credentials or arm outbox for restored accounts!
	if s.companyDisabled {
		s.outbox.SetActiveEnrollment("", true)
		return nil
	}
	if acc.State != AccountStateEnrolled || acc.ServerURL == "" || acc.DeviceID == "" {
		return nil
	}
	if err := s.client.SetBaseURL(acc.ServerURL); err != nil {
		return nil
	}
	enrID := acc.EnrollmentID
	if enrID == "" {
		enrID = "enr_" + acc.DeviceID
	}
	pair, kerr := s.keys.Load()
	if kerr != nil {
		s.mu.Lock()
		s.enrolled = true
		s.enrollmentID = enrID
		s.selfMember = acc.MemberID
		s.selfDevice = acc.DeviceID
		s.held = acc.Held
		s.connState = ConnAuthFailed
		s.mu.Unlock()
		s.outbox.SetActiveEnrollment(enrID, true)
		_ = s.store.UpdateConnectionState(ctx, ConnAuthFailed)
		return nil
	}

	s.client.SetCredentialsForEnrollment(enrID, acc.DeviceID, acc.MemberID, pair.PrivateKey)
	s.mu.Lock()
	s.enrolled = true
	s.companyGen++
	s.enrollmentID = enrID
	s.selfMember = acc.MemberID
	s.selfDevice = acc.DeviceID
	s.held = acc.Held
	// P1-9: Only stay disconnected on restart if user explicitly disconnected (held=true)
	// or access ended (auth_failed); transient process shutdown resumes cleanly!
	if acc.ConnectionState == ConnAuthFailed {
		s.connState = ConnAuthFailed
	} else if acc.Held {
		s.connState = ConnDisconnected
	} else {
		s.connState = ConnConnecting
		s.beginRemoteEpochLocked()
	}
	paused := acc.Held || s.connState == ConnAuthFailed
	s.mu.Unlock()

	s.outbox.SetActiveEnrollment(enrID, paused)
	return nil
}

// Start activates background Company IM WebSocket, Outbox, and durable per-bot FIFO
// wake intent draining. Respects persisted held (user disconnect) & auth_failed states (P1-9, R2-11).
func (s *Service) Start(parentCtx context.Context) {
	s.mu.Lock()
	if s.started || s.closing {
		s.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(parentCtx)
	s.baseCtx = ctx
	s.baseCancel = cancel
	s.started = true
	enrolled := s.enrolled
	held := s.held
	connState := s.connState
	enrID := s.enrollmentID
	canRunRemote := enrolled && !s.companyDisabled && !held && !s.unenrolling && !s.clearingPending && !s.authBlocked && connState != ConnAuthFailed
	if canRunRemote {
		s.beginRemoteEpochLocked()
	}
	s.outbox.SetActiveEnrollment(enrID, !canRunRemote)
	s.mu.Unlock()

	s.outbox.Start(ctx)
	if canRunRemote {
		s.startWSForEnrollment(enrID)
		s.outbox.Trigger()
	}

	// R7 P1-1, P1-2, P1-6 & R8 P1-3, P1-4 & R9-P1-6, P1-7 & R14-P1-1: Reconcile any durable
	// post-dispatch acks BEFORE recovering pre-dispatch stranded intents (excluding live claims
	// owned by s.instanceID), fenced against Close(), and track the startup wake producer in
	// wakeProdWG so Close() waits for active startup WakeBot calls & finalizer registrations!
	s.mu.RLock()
	startCloseCtx := s.closeCtx
	s.mu.RUnlock()
	recCtx, recCancel := context.WithCancelCause(ctx)
	var stopRecClose func() bool
	if startCloseCtx != nil {
		stopRecClose = context.AfterFunc(startCloseCtx, func() {
			recCancel(newClosingBusyError())
		})
	}
	_, rerr := s.store.RecoverStrandedWakeIntents(withCompanyWriteGuard(recCtx, s.closingWriteGuard()), s.instanceID, s.now())
	if stopRecClose != nil {
		stopRecClose()
	}
	recCancel(nil)
	s.mu.Lock()
	s.recoveryErr = rerr
	s.mu.Unlock()
	if rerr != nil {
		s.logger.Error("im startup: wake recovery failed closed", "error", rerr)
	}
	if s.tryBeginWakeProducer() {
		go func() {
			defer s.wakeProdWG.Done()
			s.drainAllPendingWakeIntents(ctx)
		}()
	}
}

// LastRecoveryError returns any startup wake-recovery failure observed during Start (R8 P1-4).
func (s *Service) LastRecoveryError() error {
	s.mu.RLock()
	err := s.recoveryErr
	s.mu.RUnlock()
	return err
}

func waitWGWithDeadline(wg *sync.WaitGroup, deadline time.Time) bool {
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	rem := time.Until(deadline)
	if rem <= 0 {
		select {
		case <-done:
			return true
		default:
			return false
		}
	}
	timer := time.NewTimer(rem)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func runWithDeadline(fn func(), deadline time.Time) bool {
	done := make(chan struct{})
	go func() {
		fn()
		close(done)
	}()
	rem := time.Until(deadline)
	if rem <= 0 {
		select {
		case <-done:
			return true
		default:
			return false
		}
	}
	timer := time.NewTimer(rem)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func waitWGWithContext(ctx context.Context, wg *sync.WaitGroup) error {
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	if ctx == nil {
		<-done
		return nil
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return checkWriteCancelCause(ctx, ctx.Err())
	}
}

func acquireSemWithDeadline(sem chan struct{}, deadline time.Time) bool {
	rem := time.Until(deadline)
	if rem <= 0 {
		select {
		case sem <- struct{}{}:
			return true
		default:
			return false
		}
	}
	timer := time.NewTimer(rem)
	defer timer.Stop()
	select {
	case sem <- struct{}{}:
		return true
	case <-timer.C:
		return false
	}
}

// Close gracefully stops background WS, outbox, active wake producers, and pending
// post-dispatch wake finalizers strictly within CloseTimeout (default 5s) WITHOUT marking
// the persisted account as user-disconnected (held) so restarts automatically reconnect
// (P1-9, R7 P1-1, R7 P1-6, R8 P1-1, R8 P1-2).
func (s *Service) Close() {
	closeTimeout := s.closeTimeout
	if closeTimeout <= 0 {
		closeTimeout = 5 * time.Second
	}
	deadline := time.Now().Add(closeTimeout)

	s.mu.Lock()
	s.closing = true
	s.emitClosed.Store(true)
	closeCancel := s.closeCancel
	s.closeCancel = nil
	wsCli := s.wsClient
	s.wsClient = nil
	cancel := s.baseCancel
	s.baseCancel = nil
	syncCancel := s.syncCancel
	s.syncCancel = nil
	epochCancel := s.remoteEpochCancel
	s.remoteEpochCancel = nil
	s.remoteEpochCtx = nil
	companyWakeCancel := s.companyWakeCancel
	s.companyWakeCancel = nil
	s.companyWakeCtx = nil
	s.started = false
	s.mu.Unlock()

	if closeCancel != nil {
		closeCancel()
	}
	// R11-P1-6 & R12-P1-6: Atomically latch purgeClosed under purgeMu (never held across I/O!)
	// so NO new purge unlinks can be admitted, and wait for any single in-flight filesystem op
	// STRICTLY bounded by CloseTimeout (deadline)!
	s.purgeMu.Lock()
	s.purgeClosed.Store(true)
	s.purgeMu.Unlock()
	_ = waitWGWithDeadline(&s.purgeActive, deadline)
	if epochCancel != nil {
		epochCancel()
	}
	if syncCancel != nil {
		syncCancel(newClosingBusyError())
	}
	if cancel != nil {
		cancel()
	}
	if wsCli != nil {
		_ = runWithDeadline(wsCli.Stop, deadline)
	}
	if s.outbox != nil {
		_ = runWithDeadline(s.outbox.Stop, deadline)
	}

	// R8 P1-2: Enforce shutdown deadline consistently across EVERY blocking stage — NEVER
	// perform an unconditional syncMu.Lock() or post-deadline wait!
	_ = waitWGWithDeadline(&s.remoteWG, deadline)
	if acquireSemWithDeadline(s.syncSem, deadline) {
		<-s.syncSem
	}

	// R7 P1-1: Wait for ALL active wake producers and company wakes within the remaining
	// shutdown budget BEFORE draining registered background finalizers.
	_ = waitWGWithDeadline(&s.wakeProdWG, deadline)
	_ = waitWGWithDeadline(&s.companyWakeWG, deadline)

	// R6 P1-2, R7 P1-6, R8 P1-2 & R13-P1-2: Drain registered background finalizers strictly
	// within the remaining shutdown budget; latch wakePersistClosed and cancel wakePersistCtx
	// (and companyWakeCancel) BEFORE Close() returns so any post-driver flock wait or SQLite
	// write aborts immediately with ZERO post-Close SQLite mutations!
	_ = waitWGWithDeadline(&s.wakePersistWG, deadline)
	s.wakePersistClosed.Store(true)
	if s.wakePersistCancel != nil {
		s.wakePersistCancel()
	}
	if companyWakeCancel != nil {
		companyWakeCancel()
	}

	_ = waitWGWithDeadline(&s.postTxWG, deadline)
	// R16-P2-4: Atomically drain any in-flight emit() call before Close() returns so ZERO
	// WS/bus frames can ever publish after Close() completes, even when a visibility read stalled!
	_ = runWithDeadline(func() {
		s.emitMu.Lock()
		s.emitClosed.Store(true)
		s.emitMu.Unlock()
	}, deadline)
}

func (s *Service) beginRemoteEpochLocked() {
	if s.remoteEpochCtx == nil {
		s.remoteEpochCtx, s.remoteEpochCancel = context.WithCancel(context.Background())
	}
	if s.companyWakeCtx == nil {
		s.companyWakeCtx, s.companyWakeCancel = context.WithCancel(context.Background())
	}
}

// trackRemoteOp enforces centralized Company IM remote admission gating (R2-11, R8 P1-1) and
// binds the operation to the active enrollment epoch + remoteWG so stopAndDrainRemoteWorkers
// cancels and drains EVERY remote snapshot/directory/publication call before switching accounts (R2-02).
func (s *Service) trackRemoteOp(parentCtx context.Context) (opCtx context.Context, enrID, selfMember, selfDevice string, done func(), err error) {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return nil, "", "", "", nil, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.companyDisabled {
		s.mu.Unlock()
		return nil, "", "", "", nil, NewHostError(HostErrDisabled, nil)
	}
	if !s.enrolled || s.enrollmentID == "" {
		s.mu.Unlock()
		return nil, "", "", "", nil, NewHostError(HostErrNotEnrolled, nil)
	}
	if s.unenrolling || s.clearingPending {
		s.mu.Unlock()
		return nil, "", "", "", nil, NewHostError(HostErrBusy, errors.New("unenroll in progress"))
	}
	if s.held || s.authBlocked || s.connState == ConnAuthFailed {
		s.mu.Unlock()
		return nil, "", "", "", nil, NewHostError(HostErrUnavailable, errors.New("company IM remote operations are paused"))
	}
	s.beginRemoteEpochLocked()
	epochCtx := s.remoteEpochCtx
	enrID = s.enrollmentID
	gen := s.companyGen
	selfMember = s.selfMember
	selfDevice = s.selfDevice
	s.remoteWG.Add(1)
	s.mu.Unlock()

	ctx, cancel := context.WithCancelCause(withCompanyWriteGuard(WithExpectedEnrollment(parentCtx, enrID), s.companyEnrollmentGenWriteGuard(enrID, gen)))
	stop := context.AfterFunc(epochCtx, func() {
		if s.isClosing() {
			cancel(newClosingBusyError())
			return
		}
		cancel(ErrStaleEnrollment)
	})
	done = func() {
		stop()
		cancel(nil)
		s.remoteWG.Done()
	}
	return ctx, enrID, selfMember, selfDevice, done, nil
}

// stopAndDrainRemoteWorkers stops WS, cancels/drains SyncEvents, cancels/drains all tracked
// remote snapshot/directory/publication ops (R2-02), and pauses/drains OutboxWorker so ZERO
// in-flight requests remain for the prior enrollment or connection (P0-1, P1-9, R2-02).
func (s *Service) stopAndDrainRemoteWorkers(resetEnrollment bool) {
	_ = s.stopAndDrainRemoteWorkersCtx(context.Background(), resetEnrollment)
}

func (s *Service) stopAndDrainRemoteWorkersCtx(ctx context.Context, resetEnrollment bool) error {
	s.mu.Lock()
	wsCli := s.wsClient
	s.wsClient = nil
	syncCancel := s.syncCancel
	s.syncCancel = nil
	epochCancel := s.remoteEpochCancel
	s.remoteEpochCancel = nil
	s.remoteEpochCtx = nil
	// Immediately pause/reset outbox while holding s.mu (strict lock order: s.mu -> outbox.mu)
	// so concurrent Reconnect/Trigger cannot interleave before ResetAndDrain/PauseAndDrain runs.
	if s.outbox != nil {
		if resetEnrollment {
			s.outbox.SetActiveEnrollment("", true)
		} else {
			s.outbox.SetActiveEnrollment(s.enrollmentID, true)
		}
	}
	s.mu.Unlock()

	if epochCancel != nil {
		epochCancel()
	}
	if syncCancel != nil {
		syncCancel(ErrStaleEnrollment)
	}
	if wsCli != nil {
		wsDone := make(chan struct{})
		go func() {
			wsCli.Stop()
			close(wsDone)
		}()
		if ctx == nil {
			<-wsDone
		} else {
			select {
			case <-wsDone:
			case <-ctx.Done():
				return checkWriteCancelCause(ctx, ctx.Err())
			}
		}
	}
	if s.outbox != nil {
		// R14-P1-3: Outbox drain MUST honor ctx cancellation promptly when flushSem is contended!
		var derr error
		if resetEnrollment {
			derr = s.outbox.ResetAndDrainCtx(ctx)
		} else {
			derr = s.outbox.PauseAndDrainCtx(ctx)
		}
		if derr != nil {
			return derr
		}
	}
	if err := waitWGWithContext(ctx, &s.remoteWG); err != nil {
		return err
	}
	if ctx == nil {
		s.syncSem <- struct{}{}
		<-s.syncSem
		return nil
	}
	select {
	case s.syncSem <- struct{}{}:
		<-s.syncSem
		return nil
	case <-ctx.Done():
		return checkWriteCancelCause(ctx, ctx.Err())
	}
}

// Store returns the underlying SQLite IM store.
func (s *Service) Store() *Store { return s.store }

// Client returns the underlying Gian-IM v0.1 HTTP wire client.
func (s *Service) Client() *CompanyClient { return s.client }

// Revision returns the monotonic IM state change revision.
func (s *Service) Revision() uint64 { return s.revision.Load() }

// WakeMaxLookback returns the configured hard lookback cutoff window for bot wakes.
func (s *Service) WakeMaxLookback() time.Duration { return s.wakeMaxLookback }

func (s *Service) now() time.Time {
	if s.clock != nil {
		return s.clock().UTC()
	}
	return time.Now().UTC()
}

// ActiveSelfMemberID returns the current human member ID (company member if enrolled, else local owner).
func (s *Service) ActiveSelfMemberID() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.selfMember != "" {
		return s.selfMember
	}
	return s.localOwner.ID
}

// ownerMemberIDs returns all member IDs belonging to the local owner (both company member
// and local_owner when enrolled) so pre-existing local rooms stay visible after enrollment (P1-10).
func (s *Service) ownerMemberIDs() []string {
	s.mu.RLock()
	self := s.selfMember
	local := s.localOwner.ID
	s.mu.RUnlock()
	return DedupStrings([]string{self, local})
}

func (s *Service) identitySnapshot() (enrolled bool, held bool, enrID string, selfMember string, selfDevice string, connState ConnectionState) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.enrolled && !s.companyDisabled, s.held, s.enrollmentID, s.selfMember, s.selfDevice, s.connState
}

// RegisterLocalBot registers a local PA bot in the unified IM directory and S5 bot sync table,
// preserving any previously published remote mapping and lifecycle state across re-registration (P1-11).
// An optional lookJSON JSON object may be supplied to persist metadata.look and sync profile changes
// (display_name or look) asynchronously to already-published bots.
func (s *Service) RegisterLocalBot(ctx context.Context, localBotID, handle, displayName string, lookJSON ...string) (Member, error) {
	if s.isClosing() {
		return Member{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if !ValidateLocalBotID(localBotID) {
		return Member{}, NewHostError(HostErrInvalidArgument, errors.New("invalid local_bot_id"))
	}
	if err := ValidateDisplayName(displayName); err != nil {
		return Member{}, err
	}
	if strings.TrimSpace(handle) == "" {
		handle = SanitizeBotHandle(displayName, localBotID)
	} else if err := ValidateHandle(handle); err != nil {
		return Member{}, err
	}

	existingSync, err := s.store.GetBotSync(ctx, localBotID)
	if err != nil {
		return Member{}, NewHostError(HostErrUnavailable, err)
	}

	hostLabel := "This Mac"
	memberID := "bot_" + localBotID
	existingMember, _ := s.store.GetMember(ctx, memberID)
	var prevMeta json.RawMessage
	if existingMember != nil {
		prevMeta = existingMember.Metadata
	}
	var nextLook json.RawMessage
	if len(lookJSON) > 0 {
		nextLook = parseLookObjectJSON(lookJSON[0])
	}
	mergedMeta := mergeLookIntoMetadata(prevMeta, nextLook)

	syncState := SyncStateLocalOnly
	remoteID := ""
	botSyncState := BotSyncUnpublished
	if existingSync != nil {
		botSyncState = existingSync.SyncState
		remoteID = existingSync.RemoteMemberID
		if botSyncState == BotSyncActive && remoteID != "" {
			syncState = SyncStateSynced
		}
	}
	if botSyncState == BotSyncActive && remoteID != "" && strings.TrimSpace(existingSync.Handle) != "" {
		handle = existingSync.Handle
	} else {
		taken := make(map[string]bool)
		if recs, lerr := s.store.ListBotSync(ctx); lerr == nil {
			for _, r := range recs {
				if r.LocalBotID != localBotID && r.Handle != "" {
					taken[strings.ToLower(strings.TrimSpace(r.Handle))] = true
				}
			}
		}
		handle = nextUniqueBotHandle(handle, localBotID, taken)
	}

	trimmedDisplay := strings.TrimSpace(displayName)
	prevDisplay := ""
	if existingMember != nil && existingMember.DisplayName != "" {
		prevDisplay = existingMember.DisplayName
	} else if existingSync != nil {
		prevDisplay = existingSync.DisplayName
	}
	displayChanged := existingSync != nil && prevDisplay != trimmedDisplay
	lookChanged := len(nextLook) > 0 && !bytes.Equal(extractLookFromMetadata(prevMeta), nextLook)

	m := Member{
		ID:          memberID,
		RemoteID:    remoteID,
		Locality:    "local",
		Kind:        MemberKindBot,
		Status:      MemberStatusActive,
		Handle:      handle,
		DisplayName: trimmedDisplay,
		HostLabel:   &hostLabel,
		IsLocal:     true,
		LocalBotID:  localBotID,
		SyncState:   syncState,
		Metadata:    mergedMeta,
	}
	// R9-P1-1: Enforce closingWriteGuard inside a single atomic SQLite write transaction so
	// a queued RegisterLocalBot blocked behind SQLite's writer NEVER commits after Close() begins!
	writeCtx := withCompanyWriteGuard(ctx, s.closingWriteGuard())
	if err := s.store.UpsertLocalBotWithSync(writeCtx, m, BotSyncRecord{
		LocalBotID:     localBotID,
		RemoteMemberID: remoteID,
		Handle:         handle,
		DisplayName:    trimmedDisplay,
		SyncState:      botSyncState,
	}); err != nil {
		return Member{}, preserveHostError(err, HostErrUnavailable)
	}
	_ = s.store.EnsureDefaultBotDMPolicy(writeCtx, m.ID, s.LocalMachineID())
	if !s.isClosing() {
		reason := "onboarded"
		if existingMember != nil && (displayChanged || lookChanged) {
			reason = "profile_updated"
		}
		s.broadcastMember(m, reason)
	}
	if botSyncState == BotSyncActive && remoteID != "" && (displayChanged || lookChanged) {
		s.syncPublishedBotProfileAsync(remoteID, localBotID, trimmedDisplay, displayChanged, nextLook, lookChanged)
	}
	return m, nil
}

func (s *Service) syncPublishedBotProfileAsync(remoteBotID, localBotID, displayName string, displayChanged bool, look json.RawMessage, lookChanged bool) {
	var req WireUpdateBotRequest
	if displayChanged {
		dn := displayName
		req.DisplayName = &dn
	}
	if lookChanged && len(look) > 0 {
		if raw, err := json.Marshal(map[string]json.RawMessage{"look": look}); err == nil {
			req.Metadata = json.RawMessage(raw)
		}
	}
	if req.DisplayName == nil && len(req.Metadata) == 0 {
		return
	}
	s.mu.RLock()
	parentCtx := s.baseCtx
	s.mu.RUnlock()
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	opCtx, _, _, _, done, err := s.trackRemoteOp(parentCtx)
	if err != nil {
		return
	}
	go func() {
		defer done()
		callCtx, cancel := context.WithTimeout(opCtx, 15*time.Second)
		defer cancel()
		if _, uerr := s.client.UpdateBot(callCtx, remoteBotID, req); uerr != nil && !isRemoteEndpointUnsupported(uerr) {
			if s.logger != nil {
				s.logger.Warn("im remote bot profile update failed", "local_bot_id", localBotID, "remote_bot_id", remoteBotID, "error", uerr)
			}
		}
	}()
}

// --- S3 / S5 Company IM Status, Enrollment & Bot Lifecycle ---

// Status returns the strict 3-arm status union accepted by PRs #18-#26 UI.
func (s *Service) Status(ctx context.Context) (Status, error) {
	if s.companyDisabled {
		return Status{State: AccountStateDisabled}, nil
	}
	acc, err := s.store.GetAccount(ctx)
	if err != nil {
		return Status{}, NewHostError(HostErrUnavailable, err)
	}
	if acc == nil || acc.State != AccountStateEnrolled {
		return Status{State: AccountStateUnenrolled}, nil
	}
	s.mu.RLock()
	connState := s.connState
	s.mu.RUnlock()
	if connState == "" {
		connState = acc.ConnectionState
	}
	if connState == "" {
		connState = ConnDisconnected
	}
	return Status{
		State:           AccountStateEnrolled,
		ServerURL:       acc.ServerURL,
		ConnectionState: connState,
		DeviceID:        acc.DeviceID,
		DeviceLabel:     acc.DeviceLabel,
		Member: &Identity{
			ID:          acc.MemberID,
			Handle:      acc.MemberHandle,
			DisplayName: acc.MemberDisplayName,
		},
	}, nil
}

// Enroll exchanges a one-time enrollment code + Ed25519 public key with the Company IM server,
// drains any prior workers, creates a fresh immutable enrollment generation ID (P0-1),
// saves credentials atomically, pulls initial state, and launches live sync.
func (s *Service) Enroll(ctx context.Context, input EnrollInput) (Status, error) {
	if s.isClosing() {
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.companyDisabled {
		return Status{}, NewHostError(HostErrDisabled, nil)
	}
	serverURL, err := ValidateServerURL(input.ServerURL)
	if err != nil {
		return Status{}, err
	}
	code := strings.TrimSpace(input.EnrollmentCode)
	if code == "" {
		return Status{}, NewHostError(HostErrInvalidArgument, errors.New("enrollment_code is required"))
	}
	if err := ValidateDeviceLabel(input.DeviceLabel); err != nil {
		return Status{}, err
	}
	label := strings.TrimSpace(input.DeviceLabel)

	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	// P2-1: Check active teardown BEFORE s.enrolled so Enroll during teardown returns 409 IM_BUSY!
	if s.unenrolling || s.clearingPending {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrBusy, errors.New("unenroll in progress"))
	}
	if s.enrolled {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrAlreadyEnrolled, nil)
	}
	if s.enrolling {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrEnrollmentInProgress, nil)
	}
	s.enrolling = true
	closeCtx := s.closeCtx
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		s.enrolling = false
		s.mu.Unlock()
	}()

	// P0-1 & P0-2 defense in depth: ensure zero prior workers or stale company rows exist.
	// Must run BEFORE adding this Enroll call to remoteWG so stopAndDrainRemoteWorkers never self-deadlocks.
	s.stopAndDrainRemoteWorkers(true)

	// R9-P1-2: Track Enroll in remoteWG and bind HTTP/DB operations to closeCtx + closingWriteGuard
	// so Close() cancels & drains Enroll boundedly and ZERO credentials/account rows persist after Close()!
	s.mu.Lock()
	if s.closing || closeCtx == nil {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	s.remoteWG.Add(1)
	s.mu.Unlock()
	defer s.remoteWG.Done()

	opCtx, opCancel := context.WithCancelCause(ctx)
	stopCloseLink := context.AfterFunc(closeCtx, func() {
		opCancel(newClosingBusyError())
	})
	defer func() {
		stopCloseLink()
		opCancel(nil)
	}()
	writeCtx := withWakePurgeGate(withCompanyWriteGuard(opCtx, s.closingWriteGuard()), s.wakePurgeGate())

	// Pre-flight check local KeyStore / Vault readiness BEFORE purging company state
	// or calling remote /v1/enroll so local vault unavailability fails fast (503
	// IM_UNAVAILABLE) with zero remote calls and never burns a one-time code.
	if s.keys == nil {
		return Status{}, NewHostError(HostErrUnavailable, ErrVaultUnavailable)
	}
	if checker, ok := s.keys.(KeyStoreReadinessChecker); ok {
		if err := checker.CheckReady(); err != nil {
			return Status{}, NewHostError(HostErrUnavailable, err)
		}
	}

	if err := s.store.PurgeCompanyData(writeCtx); err != nil {
		return Status{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}

	pair, err := GenerateIdentityKeyPair()
	if err != nil {
		return Status{}, NewHostError(HostErrUnavailable, err)
	}

	if err := s.client.SetBaseURL(serverURL); err != nil {
		return Status{}, err
	}

	enrollResp, err := s.client.Enroll(opCtx, WireEnrollRequest{
		EnrollmentCode: code,
		PublicKey:      pair.PublicKeyBase64URL(),
		DeviceLabel:    label,
		Platform:       currentPlatform(),
	})
	if err != nil {
		if nerr := s.normalizeClosingCancel(ctx, opCtx, err); nerr != err {
			return Status{}, nerr
		}
		return Status{}, MapServerErrorToHostError(err)
	}
	if s.isClosing() {
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if strings.TrimSpace(enrollResp.DeviceID) == "" || strings.TrimSpace(enrollResp.MemberID) == "" {
		return Status{}, NewHostError(HostErrUnavailable, errors.New("company server returned malformed enrollment response"))
	}

	// Save keypair ONLY after Enroll HTTP succeeds and closing is re-verified (R9-P1-2).
	if err := s.keys.Save(pair); err != nil {
		return Status{}, NewHostError(HostErrUnavailable, err)
	}
	if s.isClosing() {
		_ = s.keys.Delete()
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}

	enrID := newPrefixedID("enr")
	acc := AccountRecord{
		ID:                defaultAccountRowID,
		EnrollmentID:      enrID,
		CompanyID:         strings.TrimSpace(enrollResp.CompanyID),
		ServerURL:         serverURL,
		DeviceID:          enrollResp.DeviceID,
		DeviceLabel:       label,
		MemberID:          enrollResp.MemberID,
		MemberHandle:      enrollResp.Member.Handle,
		MemberDisplayName: enrollResp.Member.DisplayName,
		State:             AccountStateEnrolled,
		ConnectionState:   ConnConnecting,
		Held:              false,
		LastEventSeq:      0,
	}
	if err := s.store.SaveAccount(writeCtx, acc); err != nil {
		_ = s.keys.Delete()
		s.client.ClearCredentials()
		return Status{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}

	selfMember := wireMemberToDomain(enrollResp.Member, enrollResp.DeviceID, enrollResp.MemberID)
	if err := s.store.UpsertMemberScoped(writeCtx, selfMember, ScopeCompany, enrID); err != nil {
		_ = s.keys.Delete()
		s.client.ClearCredentials()
		_ = s.store.PurgeCompanyData(context.Background())
		return Status{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}

	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		_ = s.keys.Delete()
		s.client.ClearCredentials()
		_ = s.store.PurgeCompanyData(context.Background())
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	s.client.SetCredentialsForEnrollment(enrID, enrollResp.DeviceID, enrollResp.MemberID, pair.PrivateKey)
	s.enrolled = true
	s.held = false
	s.authBlocked = false
	s.unenrolling = false
	s.companyGen++
	s.enrollmentID = enrID
	s.selfMember = enrollResp.MemberID
	s.selfDevice = enrollResp.DeviceID
	s.connState = ConnConnecting
	s.beginRemoteEpochLocked()
	started := s.started
	s.mu.Unlock()

	s.outbox.SetActiveEnrollment(enrID, false)

	// Pull initial company directory & conversations best-effort.
	if !s.isClosing() {
		if pullErr := s.PullRemoteState(opCtx); pullErr == nil && !s.isClosing() {
			s.setConnectionState(opCtx, ConnConnected)
		}
		if started && !s.isClosing() {
			s.startWSForEnrollment(enrID)
			s.outbox.Trigger()
		}
	}

	st, err := s.Status(ctx)
	if err == nil {
		if donePostTx, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
			defer donePostTx()
			s.broadcastStatus(st)
		}
	}
	return st, err
}

// Disconnect stops live Company IM sync, pauses & drains the outbox, and persists
// held=true so ZERO remote transmissions occur until explicit Reconnect() (P1-9).
func (s *Service) Disconnect(ctx context.Context) (RemovalResponse, error) {
	if s.isClosing() {
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.companyDisabled {
		return RemovalResponse{}, NewHostError(HostErrDisabled, nil)
	}
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if !s.enrolled {
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrNotEnrolled, nil)
	}
	if s.unenrolling || s.clearingPending {
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("unenroll in progress"))
	}
	s.held = true
	s.connState = ConnDisconnected
	if s.outbox != nil {
		s.outbox.SetActiveEnrollment(s.enrollmentID, true)
	}
	s.mu.Unlock()

	// Persist held=true BEFORE draining so concurrent restarts honor disconnect.
	if err := s.store.SetAccountHeld(withCompanyWriteGuard(ctx, s.closingWriteGuard()), true, ConnDisconnected); err != nil {
		return RemovalResponse{}, preserveHostError(err, HostErrUnavailable)
	}
	s.stopAndDrainRemoteWorkers(false)

	if !s.isClosing() {
		if st, err := s.Status(ctx); err == nil {
			s.broadcastStatus(st)
		}
	}
	return RemovalResponse{State: "disconnected"}, nil
}

// Reconnect clears an explicit user Disconnect (held=false) and resumes live Company IM sync (P1-9).
// Strictly synchronized with Unenroll so a concurrent Reconnect while DELETE /bots or teardown
// is in flight ALWAYS fails closed with IM_BUSY and can NEVER revive outbox or WS transmission.
func (s *Service) Reconnect(ctx context.Context) (Status, error) {
	if s.isClosing() {
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.companyDisabled {
		return Status{}, NewHostError(HostErrDisabled, nil)
	}
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if !s.enrolled {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrNotEnrolled, nil)
	}
	if s.unenrolling || s.clearingPending {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrBusy, errors.New("unenroll in progress"))
	}
	if s.authBlocked || s.connState == ConnAuthFailed {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrUnavailable, errors.New("access ended"))
	}
	enrID := s.enrollmentID
	s.mu.Unlock()

	if err := s.store.SetAccountHeld(withCompanyWriteGuard(ctx, s.closingWriteGuard()), false, ConnConnecting); err != nil {
		return Status{}, preserveHostError(err, HostErrUnavailable)
	}

	// Re-verify enrollment, closing & unenroll fence under s.mu BEFORE arming outbox or WS so
	// an overlapping Close/Unenroll that began during SetAccountHeld is never bypassed.
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.unenrolling || s.clearingPending {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrBusy, errors.New("unenroll in progress"))
	}
	if !s.enrolled || s.enrollmentID != enrID || s.companyDisabled {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrNotEnrolled, nil)
	}
	if s.authBlocked || s.connState == ConnAuthFailed {
		s.mu.Unlock()
		return Status{}, NewHostError(HostErrUnavailable, errors.New("access ended"))
	}
	s.held = false
	s.connState = ConnConnecting
	s.beginRemoteEpochLocked()
	started := s.started
	if s.outbox != nil {
		s.outbox.SetActiveEnrollment(enrID, false)
	}
	s.mu.Unlock()

	if started {
		s.startWSForEnrollment(enrID)
		s.outbox.Trigger()
	}
	st, err := s.Status(ctx)
	if err == nil {
		s.broadcastStatus(st)
	}
	return st, err
}

// Unenroll drains ALL workers (P0-1, R2-02), enforces S5 bot offboarding reconciliation, writes
// a durable clearing marker BEFORE deleting keys (P1-7), wipes keys & purges ALL company
// history/data (P0-2), and restores Local-only IM mode. If unenroll aborts BEFORE committing
// the clearing marker, prior remote worker state is cleanly restored (R2-11).
func (s *Service) Unenroll(ctx context.Context, confirmed bool) (RemovalResponse, error) {
	if s.isClosing() {
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.companyDisabled {
		return RemovalResponse{}, NewHostError(HostErrDisabled, nil)
	}
	if !confirmed {
		return RemovalResponse{}, NewHostError(HostErrInvalidArgument, errors.New("confirmed=true required"))
	}

	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if !s.enrolled {
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrNotEnrolled, nil)
	}
	if s.unenrolling {
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("unenroll already in progress"))
	}
	s.unenrolling = true
	enrID := s.enrollmentID
	closeCtx := s.closeCtx
	// Immediately disarm outbox under s.mu before releasing lock so concurrent Reconnect/FlushOutbox
	// can never dispatch a queued POST during unenroll teardown or blocked DELETE /bots.
	if s.outbox != nil {
		s.outbox.SetActiveEnrollment("", true)
	}
	s.mu.Unlock()

	restorePriorWorkers := func() {
		s.mu.Lock()
		s.unenrolling = false
		shouldResume := !s.closing && s.enrolled && !s.companyDisabled && !s.held && !s.clearingPending && s.connState != ConnAuthFailed && s.enrollmentID == enrID
		if shouldResume {
			s.beginRemoteEpochLocked()
		}
		if s.outbox != nil {
			s.outbox.SetActiveEnrollment(enrID, !shouldResume)
		}
		started := s.started
		drainCtx := s.baseCtx
		if drainCtx == nil {
			drainCtx = s.wakePersistCtx
		}
		s.mu.Unlock()

		if shouldResume && started {
			s.startWSForEnrollment(enrID)
			s.outbox.Trigger()
		}
		// R7 P1-5, R14-P1-2 & R16-P1-2: Flush any deferred pre-dispatch company wake releases
		// and early terminal completions BEFORE resuming FIFO draining!
		if shouldResume && drainCtx != nil {
			relTimeout := 100 * time.Millisecond
			if s.wakePersistTimeout > 0 && s.wakePersistTimeout < relTimeout {
				relTimeout = s.wakePersistTimeout
			}
			relCtx, relCancel := context.WithTimeout(drainCtx, relTimeout)
			s.flushDeferredWakeReleases(relCtx)
			s.flushDeferredWakeCompletions(relCtx)
			relCancel()
			if s.tryBeginWakeProducer() {
				go func() {
					defer s.wakeProdWG.Done()
					s.drainAllPendingWakeIntents(drainCtx)
				}()
			}
		}
	}

	// P0-1, R2-02 & R13-P1-2: Stop and drain WS, SyncEvents, remote ops, and OutboxWorker BEFORE
	// modifying state/credentials, honoring caller/close cancellation promptly!
	drainCtx, drainCancel := context.WithCancelCause(ctx)
	var stopDrainClose func() bool
	if closeCtx != nil {
		stopDrainClose = context.AfterFunc(closeCtx, func() {
			drainCancel(newClosingBusyError())
		})
	}
	drainErr := s.stopAndDrainRemoteWorkersCtx(drainCtx, true)
	if stopDrainClose != nil {
		stopDrainClose()
	}
	drainCancel(nil)
	if drainErr != nil {
		restorePriorWorkers()
		return RemovalResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, drainCtx, drainErr), HostErrUnavailable)
	}

	// R10-P1-2: Track Unenroll teardown in remoteWG linked to closeCtx + closingWriteGuard so
	// Close() drains or cancels it cleanly with ZERO post-close SQLite writes and ZERO WS frames
	// (retaining the durable clearing marker for next-start recovery if aborted post-marker).
	s.mu.Lock()
	if s.closing || closeCtx == nil {
		s.mu.Unlock()
		restorePriorWorkers()
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	s.remoteWG.Add(1)
	s.mu.Unlock()
	defer s.remoteWG.Done()

	opCtx, opCancel := context.WithCancelCause(ctx)
	stopCloseLink := context.AfterFunc(closeCtx, func() {
		opCancel(newClosingBusyError())
	})
	defer func() {
		stopCloseLink()
		opCancel(nil)
	}()
	writeCtx := withWakePurgeGate(withCompanyWriteGuard(opCtx, s.closingWriteGuard()), s.wakePurgeGate())

	// S5 invariant: refuse unenroll if hosted bots require offboarding reconciliation.
	bots, err := s.store.ListBotSync(opCtx)
	if err != nil {
		restorePriorWorkers()
		return RemovalResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}
	for _, b := range bots {
		if b.SyncState == BotSyncPendingOffboard || b.SyncState == BotSyncAmbiguous {
			restorePriorWorkers()
			return RemovalResponse{}, NewHostError(HostErrReconciliationRequired, errors.New("bots require reconciliation before unenroll"))
		}
	}

	enrCtx := WithExpectedEnrollment(opCtx, enrID)
	for _, b := range bots {
		if b.SyncState == BotSyncActive && b.RemoteMemberID != "" {
			if _, offErr := s.client.OffboardBot(enrCtx, b.RemoteMemberID); offErr != nil {
				if nerr := s.normalizeClosingCancel(ctx, opCtx, offErr); nerr != offErr {
					restorePriorWorkers()
					return RemovalResponse{}, nerr
				}
				if se, ok := AsServerError(offErr); !ok || (!se.Code.IsAuthTerminal() && se.Code != CodeBotNotFound && se.Code != CodeBotOffboarded) {
					_ = s.store.UpsertBotSync(writeCtx, BotSyncRecord{
						LocalBotID:     b.LocalBotID,
						RemoteMemberID: b.RemoteMemberID,
						Handle:         b.Handle,
						DisplayName:    b.DisplayName,
						SyncState:      BotSyncPendingOffboard,
					})
					restorePriorWorkers()
					if s.isClosing() {
						return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("service is closing"))
					}
					return RemovalResponse{}, NewHostError(HostErrReconciliationRequired, offErr)
				}
			}
			if err := s.store.UpsertBotSync(writeCtx, BotSyncRecord{
				LocalBotID:  b.LocalBotID,
				Handle:      b.Handle,
				DisplayName: b.DisplayName,
				SyncState:   BotSyncUnpublished,
			}); err != nil {
				restorePriorWorkers()
				return RemovalResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
			}
		}
	}

	// P1-7, R2-11 & R9-P1-1: Persist durable clearing marker FIRST; fail closed and restore workers if marker write fails or closing!
	if err := s.store.SetClearingMarker(writeCtx, newPrefixedID("clr")); err != nil {
		restorePriorWorkers()
		return RemovalResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}

	// Past point of no return: marker is durably persisted for crash recovery.
	// Latch clearingPending so Reconnect/FlushOutbox/Start can never revive a half-cleared enrollment,
	// and cancel companyWakeCtx so any post-driver company wake blocked on flock aborts cleanly (R13-P1-2).
	s.mu.Lock()
	s.clearingPending = true
	closingNow := s.closing
	cwCancel := s.companyWakeCancel
	s.companyWakeCancel = nil
	s.companyWakeCtx = nil
	for id, rel := range s.pendingWakeReleases {
		if rel.isCompany {
			delete(s.pendingWakeReleases, id)
		}
	}
	for id, comp := range s.pendingWakeCompletions {
		if comp.isCompany {
			delete(s.pendingWakeCompletions, id)
		}
	}
	s.mu.Unlock()
	if cwCancel != nil {
		cwCancel()
	}
	// Detach credentials so no future requests can be signed while wiping.
	s.client.ClearCredentials()

	if closingNow {
		s.mu.Lock()
		s.unenrolling = false
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}

	// P1-7: Delete device key; propagate error and RETAIN clearing marker if delete fails!
	if err := s.keys.Delete(); err != nil {
		s.mu.Lock()
		s.unenrolling = false
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrUnavailable, fmt.Errorf("delete device key: %w", err))
	}

	if s.isClosing() {
		s.mu.Lock()
		s.unenrolling = false
		s.mu.Unlock()
		return RemovalResponse{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}

	// R6 P1-1, R8 P1-8 & R13-P1-2: Drain ALL active company wake executions and post-tx company
	// broadcasts BEFORE purging company wake ack ledger & SQLite data, respecting opCtx cancellation
	// so a canceled Unenroll returns promptly even under contended flock (retaining clearing marker)!
	if err := waitWGWithContext(opCtx, &s.companyWakeWG); err != nil {
		s.mu.Lock()
		s.unenrolling = false
		s.mu.Unlock()
		return RemovalResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}
	if err := waitWGWithContext(opCtx, &s.postTxWG); err != nil {
		s.mu.Lock()
		s.unenrolling = false
		s.mu.Unlock()
		return RemovalResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}

	// P0-2, P1-7, R8 P1-7 & R10-P1-2: Purge company wake ack ledger artifacts FIRST and then
	// wipe ALL company history/data under closingWriteGuard(opCtx); if Close() fires while
	// blocked on SQLite's writer, abort with 409 IM_BUSY (0 post-close writes, 0 WS frames)
	// and RETAIN the durable clearing marker so next-start recovery finishes clearing!
	if err := s.store.PurgeCompanyData(writeCtx); err != nil {
		s.mu.Lock()
		s.unenrolling = false
		s.mu.Unlock()
		if nerr := s.normalizeClosingCancel(ctx, opCtx, err); nerr != err {
			return RemovalResponse{}, nerr
		}
		var he *HostError
		if errors.As(err, &he) {
			return RemovalResponse{}, he
		}
		return RemovalResponse{}, NewHostError(HostErrUnavailable, fmt.Errorf("purge company data: %w", err))
	}

	s.mu.Lock()
	s.unenrolling = false
	s.clearingPending = false
	s.enrolled = false
	s.held = false
	s.authBlocked = false
	s.companyGen++
	s.enrollmentID = ""
	s.selfDevice = ""
	s.selfMember = s.localOwner.ID
	s.connState = ConnDisconnected
	s.mu.Unlock()

	if donePostTx, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
		defer donePostTx()
		if st, err := s.Status(ctx); err == nil {
			s.broadcastStatus(st)
		}
	}
	return RemovalResponse{State: "unenrolled"}, nil
}

// resolveBotHandles returns deterministic, deduplicated handles for all local bots in recs
// (ordered by local_bot_id ASC) together with the full occupied handle set (lowercase).
func (s *Service) resolveBotHandles(ctx context.Context, recs []BotSyncRecord) (map[string]string, map[string]bool) {
	taken := make(map[string]bool, len(recs)*2)
	s.mu.RLock()
	enrolled := s.enrolled
	s.mu.RUnlock()
	if enrolled {
		if remoteTaken, err := s.store.ListTakenRemoteHandles(ctx); err == nil {
			for h := range remoteTaken {
				taken[h] = true
			}
		}
	}
	resolved := make(map[string]string, len(recs))
	for _, r := range recs {
		if r.SyncState == BotSyncActive && r.RemoteMemberID != "" && strings.TrimSpace(r.Handle) != "" {
			h := strings.ToLower(strings.TrimSpace(r.Handle))
			resolved[r.LocalBotID] = h
			taken[h] = true
		}
	}
	for _, r := range recs {
		if _, done := resolved[r.LocalBotID]; done {
			continue
		}
		base := strings.ToLower(strings.TrimSpace(r.Handle))
		if base == "" || ValidateHandle(base) != nil || base == "bot" {
			base = SanitizeBotHandle(r.DisplayName, r.LocalBotID)
		}
		h := nextUniqueBotHandle(base, r.LocalBotID, taken)
		resolved[r.LocalBotID] = h
		taken[h] = true
	}
	return resolved, taken
}

// ListBots returns S5 local bot publication states.
func (s *Service) ListBots(ctx context.Context) (BotsResponse, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return BotsResponse{}, err
	}
	recs, err := s.store.ListBotSync(ctx)
	if err != nil {
		return BotsResponse{}, NewHostError(HostErrUnavailable, err)
	}
	resolvedHandles, _ := s.resolveBotHandles(ctx, recs)
	_, _, _, selfMember, _, _ := s.identitySnapshot()
	out := make([]BotSync, 0, len(recs))
	for _, r := range recs {
		entry := BotSync{
			LocalBotID:    r.LocalBotID,
			SyncState:     r.SyncState,
			Handle:        resolvedHandles[r.LocalBotID],
			DisplayName:   r.DisplayName,
			DMSyncEnabled: r.DMSyncEnabled,
		}
		if r.DMSyncEnabled {
			entry.DMConversationID = s.store.FindBotDMConversationID(ctx, "bot_"+r.LocalBotID, selfMember)
		}
		out = append(out, entry)
	}
	return BotsResponse{Bots: out}, nil
}

// PublishBots publishes the selected local bots onto the Company IM server via POST /v1/bots
// and persists the local->remote member mapping so AddMembers/SendMessage resolve cleanly (P1-11, R2-11).
func (s *Service) PublishBots(ctx context.Context, localBotIDs []string, confirmed bool) (BotsResponse, error) {
	if !confirmed || !ValidateBotSelection(localBotIDs) {
		return BotsResponse{}, NewHostError(HostErrInvalidArgument, errors.New("invalid publish bot selection"))
	}
	opCtx, enrID, _, _, done, err := s.trackRemoteOp(ctx)
	if err != nil {
		return BotsResponse{}, err
	}
	defer done()

	s.mu.Lock()
	if s.publishing {
		s.mu.Unlock()
		return BotsResponse{}, NewHostError(HostErrBusy, errors.New("bot publish already in progress"))
	}
	s.publishing = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.publishing = false
		s.mu.Unlock()
	}()

	allRecs, err := s.store.ListBotSync(opCtx)
	if err != nil {
		return BotsResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}
	resolvedHandles, takenHandles := s.resolveBotHandles(opCtx, allRecs)
	failures := make(map[string]*BotPublishFailure)
	const maxHandleAttempts = 6

	for _, id := range localBotIDs {
		rec, err := s.store.GetBotSync(opCtx, id)
		if err != nil || rec == nil {
			return BotsResponse{}, NewHostError(HostErrInvalidArgument, fmt.Errorf("unknown local bot %q", id))
		}
		if rec.SyncState == BotSyncActive && rec.RemoteMemberID != "" {
			continue
		}
		rec.SyncState = BotSyncPublishing
		_ = s.store.UpsertBotSync(opCtx, *rec)

		baseHandle := strings.ToLower(strings.TrimSpace(rec.Handle))
		if baseHandle == "" || ValidateHandle(baseHandle) != nil || baseHandle == "bot" {
			baseHandle = SanitizeBotHandle(rec.DisplayName, rec.LocalBotID)
		}
		chosenHandle := resolvedHandles[id]
		if chosenHandle == "" {
			chosenHandle = nextUniqueBotHandle(baseHandle, id, takenHandles)
		}
		display := rec.DisplayName
		if display == "" {
			display = rec.LocalBotID
		}
		localMemberID := "bot_" + id
		policy, _ := s.store.GetBotDMPolicy(opCtx, localMemberID)
		vis := policy.Visibility
		if vis == "" {
			vis = BotDMVisibilityPrivate
		}
		hostMachineID := strings.TrimSpace(policy.HostMachineID)
		if hostMachineID == "" {
			hostMachineID = s.LocalMachineID()
		}
		allowedMachines := policy.AllowedMachineIDs
		if allowedMachines == nil {
			allowedMachines = []string{}
		}
		metaMap := map[string]any{
			"dm_visibility":       string(vis),
			"allowed_machine_ids": allowedMachines,
			"host_machine_id":     hostMachineID,
		}
		if localMember, merr := s.store.GetMember(opCtx, localMemberID); merr == nil && localMember != nil {
			if look := extractLookFromMetadata(localMember.Metadata); len(look) > 0 {
				metaMap["look"] = look
			}
		}
		metaBytes, _ := json.Marshal(metaMap)

		var bot WireMember
		var onboardErr error
		for attempt := 0; attempt < maxHandleAttempts; attempt++ {
			if attempt > 0 {
				takenHandles[chosenHandle] = true
				chosenHandle = nextUniqueBotHandle(baseHandle, id, takenHandles)
			}
			idempKey := fmt.Sprintf("publish-bot-%s-%s", enrID, id)
			if attempt > 0 {
				idempKey = fmt.Sprintf("publish-bot-%s-%s-%d", enrID, id, attempt)
			}
			bot, _, onboardErr = s.client.OnboardBot(opCtx, WireOnboardBotRequest{
				Handle:      chosenHandle,
				DisplayName: display,
				Metadata:    json.RawMessage(metaBytes),
			}, idempKey)
			if onboardErr == nil {
				break
			}
			if nerr := s.normalizeClosingCancel(ctx, opCtx, onboardErr); nerr != onboardErr {
				return BotsResponse{}, nerr
			}
			if se, ok := AsServerError(onboardErr); ok && se.Code == CodeHandleAlreadyTaken {
				continue
			}
			break
		}
		if onboardErr != nil {
			if se, ok := AsServerError(onboardErr); ok && se.Code == CodeHandleAlreadyTaken {
				rec.SyncState = BotSyncUnpublished
				_ = s.store.UpsertBotSync(withCompanyWriteGuard(ctx, s.companyEnrollmentGenWriteGuard(enrID, 0)), *rec)
				failures[id] = &BotPublishFailure{
					Code:   string(CodeHandleAlreadyTaken),
					Handle: chosenHandle,
				}
				continue
			}
			rec.SyncState = BotSyncUnsynced
			_ = s.store.UpsertBotSync(withCompanyWriteGuard(ctx, s.companyEnrollmentGenWriteGuard(enrID, 0)), *rec)
			return BotsResponse{}, MapServerErrorToHostError(onboardErr)
		}

		finalHandle := chosenHandle
		if strings.TrimSpace(bot.Handle) != "" {
			finalHandle = strings.TrimSpace(bot.Handle)
		}
		takenHandles[strings.ToLower(finalHandle)] = true

		// P1-11 & R2-02: Reconcile local bot member ("bot_"+id) <-> canonical remote member ID with enrollment check!
		if err := s.store.ReconcileBotMemberRemoteWithHandle(opCtx, enrID, id, localMemberID, bot.ID, finalHandle); err != nil {
			return BotsResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
		}
	}
	if donePostTx, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
		defer donePostTx()
		s.broadcastChanged("bots", "")
	}
	res, err := s.ListBots(ctx)
	if err != nil {
		return BotsResponse{}, err
	}
	for i := range res.Bots {
		if f, ok := failures[res.Bots[i].LocalBotID]; ok {
			res.Bots[i].Failure = f
		}
	}
	return res, nil
}

// BotDMSyncResult describes the updated opt-in DM sync state for a local bot.
type BotDMSyncResult struct {
	LocalBotID     string `json:"local_bot_id"`
	Enabled        bool   `json:"enabled"`
	ConversationID string `json:"conversation_id,omitempty"`
	RemoteID       string `json:"remote_id,omitempty"`
}

// BackfillResult reports the outcome of a BackfillConversation run.
type BackfillResult struct {
	Imported    int  `json:"imported"`
	Existing    int  `json:"existing"`
	Skipped     int  `json:"skipped"`
	Unsupported bool `json:"unsupported"`
	Total       int  `json:"total"`
}

// EnableBotDMSync toggles opt-in DM sync for a local bot. When enabling, the bot
// must already be published with a remote_member_id; the local DM is bound/upgraded
// in place via POST /v1/conversations/dm with preserve_on_unenroll = 1.
func (s *Service) EnableBotDMSync(ctx context.Context, botID string, enabled bool) (BotDMSyncResult, error) {
	if s.isClosing() {
		return BotDMSyncResult{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	m, err := s.resolveBotMember(ctx, botID)
	if err != nil {
		return BotDMSyncResult{}, err
	}
	if !m.IsLocal {
		return BotDMSyncResult{}, NewHostError(HostErrInvalidArgument, errors.New("dm sync can only be configured for local bots"))
	}
	localBotID := m.LocalBotID
	if localBotID == "" && strings.HasPrefix(m.ID, "bot_") {
		localBotID = strings.TrimPrefix(m.ID, "bot_")
	}
	if localBotID == "" {
		return BotDMSyncResult{}, NewHostError(HostErrInvalidArgument, errors.New("invalid local bot id"))
	}
	if !enabled {
		if err := s.store.SetBotDMSyncEnabled(withCompanyWriteGuard(ctx, s.closingWriteGuard()), localBotID, false); err != nil {
			return BotDMSyncResult{}, preserveHostError(err, HostErrUnavailable)
		}
		if donePostTx, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
			s.broadcastChanged("bots", "")
			donePostTx()
		}
		return BotDMSyncResult{LocalBotID: localBotID, Enabled: false}, nil
	}

	opCtx, enrID, selfMember, _, done, err := s.trackRemoteOp(ctx)
	if err != nil {
		return BotDMSyncResult{}, err
	}
	defer done()

	rec, err := s.store.GetBotSync(opCtx, localBotID)
	if err != nil {
		return BotDMSyncResult{}, NewHostError(HostErrUnavailable, err)
	}
	remoteBotID := ""
	if rec != nil {
		remoteBotID = strings.TrimSpace(rec.RemoteMemberID)
	}
	if rec == nil || rec.SyncState != BotSyncActive || remoteBotID == "" {
		return BotDMSyncResult{}, NewHostError(HostErrInvalidArgument, errors.New("bot must be published before enabling DM sync"))
	}

	dmKey := CanonicalDMKey(selfMember, m.ID)
	dmRes, _, err := s.client.GetOrCreateDM(opCtx, WireGetOrCreateDMRequest{
		PeerMemberID: remoteBotID,
	}, fmt.Sprintf("dm:%s:%s", enrID, dmKey))
	if err != nil {
		if nerr := s.normalizeClosingCancel(ctx, opCtx, err); nerr != err {
			return BotDMSyncResult{}, nerr
		}
		return BotDMSyncResult{}, MapServerErrorToHostError(err)
	}
	if !ValidateEntityID(dmRes.Conversation.ID) {
		return BotDMSyncResult{}, NewHostError(HostErrUnavailable, errors.New("server returned invalid remote conversation id"))
	}

	if err := s.store.SetBotDMSyncEnabled(opCtx, localBotID, true); err != nil {
		return BotDMSyncResult{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}

	upgraded, err := s.store.UpgradeLocalDMForSync(opCtx, m.ID, selfMember, enrID, dmRes.Conversation.ID, nil)
	if err != nil {
		return BotDMSyncResult{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
	}
	var convID string
	if upgraded != nil {
		convID = upgraded.ID
	} else {
		conv := wireConvToDomain(dmRes.Conversation)
		if err := s.store.UpsertConversationScoped(opCtx, conv, dmRes.Conversation.CreatedByMemberID, ScopeCompany, enrID); err != nil {
			return BotDMSyncResult{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
		}
		localConv, gerr := s.store.GetConversation(opCtx, dmRes.Conversation.ID)
		if gerr != nil || localConv == nil {
			convID = dmRes.Conversation.ID
		} else {
			convID = localConv.ID
		}
		if err := s.store.SetConversationPreserveOnUnenroll(opCtx, convID, true); err != nil {
			return BotDMSyncResult{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
		}
	}

	if donePostTx, gerr := s.tryEnterCompanyPostTx(enrID, 0); gerr == nil {
		defer donePostTx()
		if stored, gerr := s.store.GetConversation(opCtx, convID); gerr == nil && stored != nil {
			s.broadcastConversation(*stored)
		}
		s.broadcastChanged("conversation", convID)
		s.broadcastChanged("bots", "")
	}
	return BotDMSyncResult{
		LocalBotID:     localBotID,
		Enabled:        true,
		ConversationID: convID,
		RemoteID:       dmRes.Conversation.ID,
	}, nil
}

func formatBackfillTimestamp(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("empty created_at")
	}
	if t, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		return t.UTC().Format(time.RFC3339Nano), nil
	}
	if t, err := time.Parse("2006-01-02 15:04:05", trimmed); err == nil {
		return t.UTC().Format(time.RFC3339Nano), nil
	}
	return "", fmt.Errorf("invalid created_at %q", raw)
}

// BackfillConversation idempotently uploads local unsynced im_messages for convID
// (roots strictly before replies, batches of <= 100) via POST /v1/conversations/{id}/messages/import.
// Only im_messages body, root_id, mentions, client_msg_id, sender role, and created_at are sent.
func (s *Service) BackfillConversation(ctx context.Context, convID string) (BackfillResult, error) {
	if !ValidateEntityID(convID) {
		return BackfillResult{}, NewHostError(HostErrInvalidArgument, errors.New("invalid conversation id"))
	}
	opCtx, enrID, selfMember, _, done, err := s.trackRemoteOp(ctx)
	if err != nil {
		return BackfillResult{}, err
	}
	defer done()

	conv, err := s.store.GetConversation(opCtx, convID)
	if err != nil {
		return BackfillResult{}, NewHostError(HostErrUnavailable, err)
	}
	if conv == nil {
		return BackfillResult{}, NewHostError(HostErrNotFound, errors.New("conversation not found"))
	}
	if err := s.checkConversationAccess(opCtx, conv.ID); err != nil {
		return BackfillResult{}, err
	}
	if strings.TrimSpace(conv.RemoteID) == "" {
		return BackfillResult{}, NewHostError(HostErrInvalidArgument, errors.New("conversation has no remote_id"))
	}

	botRemoteByMember := make(map[string]string)
	for _, mid := range conv.MemberIDs {
		mem, merr := s.store.GetMember(opCtx, mid)
		if merr != nil || mem == nil || mem.Kind != MemberKindBot || !mem.IsLocal {
			continue
		}
		lbid := mem.LocalBotID
		if lbid == "" && strings.HasPrefix(mem.ID, "bot_") {
			lbid = strings.TrimPrefix(mem.ID, "bot_")
		}
		remoteBotID := strings.TrimSpace(mem.RemoteID)
		if remoteBotID == "" && lbid != "" {
			if rec, rerr := s.store.GetBotSync(opCtx, lbid); rerr == nil && rec != nil {
				remoteBotID = strings.TrimSpace(rec.RemoteMemberID)
			}
		}
		if remoteBotID == "" {
			if conv.Kind == ConversationKindDM {
				return BackfillResult{}, NewHostError(HostErrInvalidArgument, errors.New("bot must be published before backfilling DM"))
			}
			continue
		}
		botRemoteByMember[mem.ID] = remoteBotID
	}

	rows, err := s.store.ListUnsyncedMessagesForBackfill(opCtx, conv.ID)
	if err != nil {
		return BackfillResult{}, NewHostError(HostErrUnavailable, err)
	}
	res := BackfillResult{Total: len(rows)}
	if len(rows) == 0 {
		return res, nil
	}

	remoteMsgIDByLocal := make(map[string]string)
	var batch []WireImportMessageItem
	pendingByClientID := make(map[string]string)

	flush := func() (bool, error) {
		if len(batch) == 0 {
			return false, nil
		}
		results, ierr := s.client.ImportMessages(opCtx, conv.RemoteID, batch)
		if ierr != nil {
			if errors.Is(ierr, ErrImportUnsupported) {
				res.Unsupported = true
				return true, nil
			}
			if nerr := s.normalizeClosingCancel(ctx, opCtx, ierr); nerr != ierr {
				return true, nerr
			}
			return true, MapServerErrorToHostError(ierr)
		}
		mappings := make([]ImportedMessageMapping, 0, len(results))
		for _, item := range results {
			localID, ok := pendingByClientID[item.ClientMsgID]
			if !ok || !ValidateEntityID(item.MessageID) {
				continue
			}
			mappings = append(mappings, ImportedMessageMapping{
				LocalID:  localID,
				RemoteID: item.MessageID,
			})
			switch item.Status {
			case "existing":
				res.Existing++
			default:
				res.Imported++
			}
		}
		if rerr := s.store.ReconcileImportedMessages(opCtx, enrID, mappings); rerr != nil {
			return true, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, rerr), HostErrUnavailable)
		}
		for _, mp := range mappings {
			remoteMsgIDByLocal[mp.LocalID] = mp.RemoteID
		}
		batch = batch[:0]
		clear(pendingByClientID)
		return false, nil
	}

	inReplies := false
	for _, row := range rows {
		isReply := row.RootID != ""
		if isReply && !inReplies {
			// Flush all root messages first so every parent has a reconciled remote_id.
			if stop, ferr := flush(); stop || ferr != nil {
				return res, ferr
			}
			inReplies = true
		}
		if strings.TrimSpace(row.Body) == "" || len(row.Body) > MaxMessageBodyBytes {
			res.Skipped++
			continue
		}
		createdAt, terr := formatBackfillTimestamp(row.CreatedAt)
		if terr != nil {
			res.Skipped++
			continue
		}
		var asBotID *string
		if row.SenderMemberID != defaultLocalOwnerID && row.SenderMemberID != selfMember {
			rbot, ok := botRemoteByMember[row.SenderMemberID]
			if !ok || rbot == "" {
				res.Skipped++
				continue
			}
			asBotID = &rbot
		}
		var rootPtr *string
		if isReply {
			remoteRoot := remoteMsgIDByLocal[row.RootID]
			if remoteRoot == "" {
				remoteRoot = s.store.ResolveMessageRemoteID(opCtx, row.RootID)
			}
			if remoteRoot == "" {
				res.Skipped++
				continue
			}
			remoteMsgIDByLocal[row.RootID] = remoteRoot
			rootPtr = &remoteRoot
		}
		var mentions []string
		if trimmed := strings.TrimSpace(row.MentionsJSON); trimmed != "" && trimmed != "[]" {
			var rawMentions []string
			if json.Unmarshal([]byte(trimmed), &rawMentions) == nil {
				for _, mid := range DedupStrings(rawMentions) {
					if mid == defaultLocalOwnerID {
						mentions = append(mentions, selfMember)
						continue
					}
					if rmid := s.store.ResolveRemoteID(opCtx, "member", mid); rmid != "" {
						mentions = append(mentions, rmid)
					}
				}
			}
		}
		clientMsgID := row.ClientMsgID
		if clientMsgID == "" {
			clientMsgID = row.ID
		}
		if _, dup := pendingByClientID[clientMsgID]; dup {
			if stop, ferr := flush(); stop || ferr != nil {
				return res, ferr
			}
		}
		batch = append(batch, WireImportMessageItem{
			ClientMsgID: clientMsgID,
			Body:        row.Body,
			RootID:      rootPtr,
			Mentions:    mentions,
			AsBotID:     asBotID,
			CreatedAt:   createdAt,
		})
		pendingByClientID[clientMsgID] = row.ID
		if len(batch) >= MaxImportMessagesBatch {
			if stop, ferr := flush(); stop || ferr != nil {
				return res, ferr
			}
		}
	}
	if stop, ferr := flush(); stop || ferr != nil {
		return res, ferr
	}

	if res.Imported > 0 || res.Existing > 0 {
		if latestRemoteID, lerr := s.store.LatestRemoteMessageID(opCtx, conv.ID); lerr == nil && latestRemoteID != "" {
			if _, merr := s.client.MarkRead(opCtx, conv.RemoteID, WireMarkReadRequest{
				LastReadMessageID: latestRemoteID,
			}); merr != nil && s.logger != nil {
				s.logger.Warn("im backfill advance read cursor failed", "conversation_id", conv.ID, "error", merr)
			}
		}
	}
	return res, nil
}

// ReconcileBots retries pending_offboard / unsynced / ambiguous bot states against the Company IM server (R2-11).
func (s *Service) ReconcileBots(ctx context.Context, localBotIDs []string) (BotsResponse, error) {
	if !ValidateBotSelection(localBotIDs) {
		return BotsResponse{}, NewHostError(HostErrInvalidArgument, errors.New("invalid reconcile bot selection"))
	}
	opCtx, enrID, _, selfDevice, done, err := s.trackRemoteOp(ctx)
	if err != nil {
		return BotsResponse{}, err
	}
	defer done()

	for _, id := range localBotIDs {
		rec, err := s.store.GetBotSync(opCtx, id)
		if err != nil || rec == nil {
			return BotsResponse{}, NewHostError(HostErrInvalidArgument, fmt.Errorf("unknown local bot %q", id))
		}
		switch rec.SyncState {
		case BotSyncPendingOffboard:
			if rec.RemoteMemberID != "" {
				if _, offErr := s.client.OffboardBot(opCtx, rec.RemoteMemberID); offErr != nil {
					if nerr := s.normalizeClosingCancel(ctx, opCtx, offErr); nerr != offErr {
						return BotsResponse{}, nerr
					}
					if se, ok := AsServerError(offErr); !ok || (se.Code != CodeBotNotFound && se.Code != CodeBotOffboarded) {
						return BotsResponse{}, MapServerErrorToHostError(offErr)
					}
				}
			}
			rec.RemoteMemberID = ""
			rec.SyncState = BotSyncUnpublished
			if uerr := s.store.UpsertBotSync(opCtx, *rec); uerr != nil {
				return BotsResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, uerr), HostErrUnavailable)
			}
		case BotSyncUnsynced, BotSyncAmbiguous:
			remoteMembers, err := s.client.ListMembers(opCtx, ListMembersFilter{
				Kind:         MemberKindBot,
				HostDeviceID: selfDevice,
			})
			if err != nil {
				if nerr := s.normalizeClosingCancel(ctx, opCtx, err); nerr != err {
					return BotsResponse{}, nerr
				}
				return BotsResponse{}, MapServerErrorToHostError(err)
			}
			matched := false
			for _, rm := range remoteMembers {
				if rm.Handle == rec.Handle && rm.Status == MemberStatusActive {
					if rerr := s.store.ReconcileBotMemberRemote(opCtx, enrID, id, "bot_"+id, rm.ID); rerr != nil {
						return BotsResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, rerr), HostErrUnavailable)
					}
					matched = true
					break
				}
			}
			if !matched {
				rec.RemoteMemberID = ""
				rec.SyncState = BotSyncUnpublished
				if uerr := s.store.UpsertBotSync(opCtx, *rec); uerr != nil {
					return BotsResponse{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, uerr), HostErrUnavailable)
				}
			}
		}
	}
	s.broadcastChanged("bots", "")
	return s.ListBots(ctx)
}

func (s *Service) requireEnrolledIfStrict(strict bool) error {
	if s.isClosing() {
		return NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.companyDisabled && strict {
		return NewHostError(HostErrDisabled, nil)
	}
	enrolled, _, _, _, _, connState := s.identitySnapshot()
	if strict && !enrolled {
		return NewHostError(HostErrNotEnrolled, nil)
	}
	if enrolled && connState == ConnAuthFailed {
		return NewHostError(HostErrUnavailable, errors.New("company im access ended"))
	}
	return nil
}

func preserveHostError(err error, fallback HostErrorCode) error {
	if err == nil {
		return nil
	}
	var he *HostError
	if errors.As(err, &he) {
		return he
	}
	return NewHostError(fallback, err)
}

// normalizeClosingCancel maps ONLY context.Canceled errors demonstrably caused by the
// service's own closing cause (errServiceClosing) to 409 IM_BUSY, NEVER rewriting genuine
// caller-first cancellation (plain or wrapped) or unrelated SQLite/network errors (R10-P2-1, R11-P2-2).
func (s *Service) normalizeClosingCancel(parentCtx, opCtx context.Context, err error) error {
	if err == nil {
		return nil
	}
	var he *HostError
	if errors.As(err, &he) {
		return he
	}
	if !errors.Is(err, context.Canceled) {
		return err
	}
	if opCtx != nil && errors.Is(context.Cause(opCtx), errServiceClosing) {
		return newClosingBusyError()
	}
	if parentCtx != nil && errors.Is(context.Cause(parentCtx), errServiceClosing) {
		return newClosingBusyError()
	}
	return err
}

// tryEnterCloseGuardedPostTx atomically checks !s.closing AND registers on s.postTxWG
// under s.mu so Close() drains any admitted broadcast before returning and rejects late
// broadcasts with 409 IM_BUSY (R10-P1-2).
func (s *Service) tryEnterCloseGuardedPostTx() (func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		return nil, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	s.postTxWG.Add(1)
	return s.postTxWG.Done, nil
}

func (s *Service) wakePurgeGate() wakePurgeGate {
	return func(fn func() error) error {
		s.purgeMu.Lock()
		if s.purgeClosed.Load() {
			s.purgeMu.Unlock()
			return newClosingBusyError()
		}
		s.purgeActive.Add(1)
		s.purgeMu.Unlock()
		defer s.purgeActive.Done()
		return fn()
	}
}

func (s *Service) isClosing() bool {
	s.mu.RLock()
	c := s.closing
	s.mu.RUnlock()
	return c
}

func (s *Service) isCompanyTeardownActive() bool {
	s.mu.RLock()
	td := s.unenrolling || s.clearingPending
	s.mu.RUnlock()
	return td
}

func (s *Service) tryBeginWakeProducer() bool {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return false
	}
	s.wakeProdWG.Add(1)
	s.mu.Unlock()
	return true
}

func wakeFinalizerKey(messageID, botMemberID string) string {
	return messageID + ":" + botMemberID
}

func (s *Service) addInflightFinalizer(messageID, botMemberID string) {
	key := wakeFinalizerKey(messageID, botMemberID)
	s.mu.Lock()
	s.inflightFinalizers[key]++
	s.mu.Unlock()
}

func (s *Service) removeInflightFinalizer(messageID, botMemberID string) {
	key := wakeFinalizerKey(messageID, botMemberID)
	s.mu.Lock()
	if n := s.inflightFinalizers[key]; n <= 1 {
		delete(s.inflightFinalizers, key)
	} else {
		s.inflightFinalizers[key] = n - 1
	}
	s.mu.Unlock()
}

func (s *Service) hasInflightFinalizer(messageID, botMemberID string) bool {
	key := wakeFinalizerKey(messageID, botMemberID)
	s.mu.RLock()
	n := s.inflightFinalizers[key]
	s.mu.RUnlock()
	return n > 0
}

func (s *Service) companyEnrollmentWriteGuard(expectedEnr string) companyWriteGuard {
	return s.companyEnrollmentGenWriteGuard(expectedEnr, 0)
}

func (s *Service) companyEnrollmentGenWriteGuard(expectedEnr string, expectedGen uint64) companyWriteGuard {
	return func() error {
		s.mu.RLock()
		closing := s.closing
		disabled := s.companyDisabled
		teardown := s.unenrolling || s.clearingPending
		enrolled := s.enrolled
		activeEnr := s.enrollmentID
		activeGen := s.companyGen
		connState := s.connState
		s.mu.RUnlock()
		if closing {
			return NewHostError(HostErrBusy, errors.New("service is closing"))
		}
		if teardown {
			return NewHostError(HostErrBusy, errors.New("company unenroll in progress"))
		}
		if disabled {
			return NewHostError(HostErrDisabled, nil)
		}
		if !enrolled || activeEnr == "" || (expectedEnr != "" && activeEnr != expectedEnr) {
			return NewHostError(HostErrNotFound, nil)
		}
		if expectedGen != 0 && activeGen != expectedGen {
			return NewHostError(HostErrNotFound, nil)
		}
		if connState == ConnAuthFailed {
			return NewHostError(HostErrUnavailable, errors.New("company im access ended"))
		}
		return nil
	}
}

// tryEnterCompanyPostTx atomically validates lifecycle/enrollment/generation AND calls
// s.postTxWG.Add(1) while holding s.mu so Unenroll can NEVER race between check and Add (R7 P1-4).
func (s *Service) tryEnterCompanyPostTx(expectedEnr string, expectedGen uint64) (func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		return nil, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.unenrolling || s.clearingPending {
		return nil, NewHostError(HostErrBusy, errors.New("company unenroll in progress"))
	}
	if s.companyDisabled {
		return nil, NewHostError(HostErrDisabled, nil)
	}
	if !s.enrolled || s.enrollmentID == "" || (expectedEnr != "" && s.enrollmentID != expectedEnr) {
		return nil, NewHostError(HostErrNotFound, nil)
	}
	if expectedGen != 0 && s.companyGen != expectedGen {
		return nil, NewHostError(HostErrNotFound, nil)
	}
	if s.connState == ConnAuthFailed {
		return nil, NewHostError(HostErrUnavailable, errors.New("company im access ended"))
	}
	s.postTxWG.Add(1)
	return s.postTxWG.Done, nil
}

func (s *Service) closingWriteGuard() companyWriteGuard {
	return func() error {
		if s.isClosing() {
			return NewHostError(HostErrBusy, errors.New("service is closing"))
		}
		return nil
	}
}

// tryBeginCompanyWake atomically validates lifecycle/enrollment/generation AND calls
// s.companyWakeWG.Add(1) under s.mu so Unenroll drains EVERY active company WakeBot
// execution before purging the sidecar ack ledger & SQLite (R8 P1-8, R13-P1-2, R13-P1-3).
func (s *Service) tryBeginCompanyWake(expectedEnr string, expectedGen uint64) (func(), context.Context, context.Context, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		return nil, nil, nil, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if s.unenrolling || s.clearingPending {
		return nil, nil, nil, NewHostError(HostErrBusy, errors.New("company unenroll in progress"))
	}
	if s.companyDisabled {
		return nil, nil, nil, NewHostError(HostErrDisabled, nil)
	}
	if !s.enrolled || s.enrollmentID == "" || (expectedEnr != "" && s.enrollmentID != expectedEnr) {
		return nil, nil, nil, NewHostError(HostErrNotFound, nil)
	}
	if expectedGen != 0 && s.companyGen != expectedGen {
		return nil, nil, nil, NewHostError(HostErrNotFound, nil)
	}
	if s.connState == ConnAuthFailed {
		return nil, nil, nil, NewHostError(HostErrUnavailable, errors.New("company im access ended"))
	}
	s.beginRemoteEpochLocked()
	epochCtx := s.remoteEpochCtx
	cwCtx := s.companyWakeCtx
	s.companyWakeWG.Add(1)
	return s.companyWakeWG.Done, epochCtx, cwCtx, nil
}

// canDispatchCompanyWake enforces strict pre-driver dispatch admission under s.mu,
// rejecting closing, unenrolling (including blocked DELETE /v1/bots), clearingPending,
// auth-failed, and generation/enrollment changes (R13-P1-3).
func (s *Service) canDispatchCompanyWake(expectedEnr string, expectedGen uint64) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closing || s.unenrolling || s.clearingPending || s.companyDisabled || !s.enrolled || s.enrollmentID == "" {
		return false
	}
	if s.connState == ConnAuthFailed {
		return false
	}
	if expectedEnr != "" && s.enrollmentID != expectedEnr {
		return false
	}
	if expectedGen != 0 && s.companyGen != expectedGen {
		return false
	}
	return true
}

// canWriteCompanyAck checks under s.mu whether an ALREADY-DISPATCHED company wake belonging
// to (expectedEnr, expectedGen) is still permitted to record a post-dispatch sidecar ack (R8 P1-8).
// Returns false once clearingPending is latched or the enrollment generation has moved on.
func (s *Service) canWriteCompanyAck(expectedEnr string, expectedGen uint64) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.clearingPending || s.companyDisabled || !s.enrolled || s.enrollmentID == "" {
		return false
	}
	if expectedEnr != "" && s.enrollmentID != expectedEnr {
		return false
	}
	if expectedGen != 0 && s.companyGen != expectedGen {
		return false
	}
	return true
}

// wakeFinalizeWriteGuard enforces inside Store.withWriteTx that ZERO SQLite wake finalizations
// can commit after Close() exhausts its drain window or after company clearing starts (R13-P1-2).
func (s *Service) wakeFinalizeWriteGuard(isCompany bool, expectedEnr string, expectedGen uint64) companyWriteGuard {
	return func() error {
		if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil {
			return newClosingBusyError()
		}
		if isCompany && !s.canWriteCompanyAck(expectedEnr, expectedGen) {
			return NewHostError(HostErrBusy, errors.New("company unenroll clearing active"))
		}
		return nil
	}
}

// outboxWriteGuard enforces inside Store.withWriteTx that ZERO outbox retry-state,
// reconciliation, or error persistence mutations can commit after Close(), during
// company teardown, or across enrollment switches (R14-P1-3).
func (s *Service) outboxWriteGuard(expectedEnr string) companyWriteGuard {
	return func() error {
		s.mu.RLock()
		closing := s.closing
		teardown := s.unenrolling || s.clearingPending
		disabled := s.companyDisabled
		enrolled := s.enrolled
		activeEnr := s.enrollmentID
		s.mu.RUnlock()
		if closing {
			return newClosingBusyError()
		}
		if teardown {
			return NewHostError(HostErrBusy, errors.New("company unenroll in progress"))
		}
		if disabled {
			return NewHostError(HostErrDisabled, nil)
		}
		if !enrolled || activeEnr == "" || (expectedEnr != "" && activeEnr != expectedEnr) {
			return ErrStaleEnrollment
		}
		return nil
	}
}

// releaseUndispatchedWakeClaim atomically verifies zero ledger artifacts (including renamed
// body-matched acks and .tmp files) and returns a claimed pre-dispatch wake intent to 'pending'
// using its unique per-claim lease token under single-flight exclusive ownership. When
// allowImmediateDrain is false (e.g., transient SQLite read fault), callers schedule a bounded
// backoff retry instead of hot-spinning (R14-P1-1..P1-2, R15-P1-1..P1-4, R16-P1-1, R16-P1-3).
func (s *Service) releaseUndispatchedWakeClaim(ctx context.Context, wi WakeIntent, claimLease string, isCompany bool, intentEnr string, intentGen uint64, allowImmediateDrain bool) {
	if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil {
		return
	}
	if isCompany && !s.canWriteCompanyAck(intentEnr, intentGen) {
		return
	}
	rel := deferredWakeRelease{
		intentID:     wi.ID,
		botMemberID:  wi.BotMemberID,
		enrollmentID: intentEnr,
		attempt:      wi.Attempts,
		leaseOwner:   claimLease,
		isCompany:    isCompany,
		companyGen:   intentGen,
		inFlight:     true,
	}
	s.mu.Lock()
	if s.pendingWakeReleases == nil {
		s.pendingWakeReleases = make(map[string]deferredWakeRelease)
	}
	s.pendingWakeReleases[wi.ID] = rel
	s.mu.Unlock()

	guardCtx := withCompanyWriteGuard(ctx, s.wakeFinalizeWriteGuard(isCompany, intentEnr, intentGen))
	hasArtifact, err := s.store.ReleaseClaimedWakeIntentIfNoArtifactCtx(guardCtx, wi.ID, wi.Attempts, claimLease)
	if err == nil {
		s.mu.Lock()
		if cur, ok := s.pendingWakeReleases[wi.ID]; ok && cur.leaseOwner == claimLease {
			delete(s.pendingWakeReleases, wi.ID)
		}
		s.mu.Unlock()
		// Always schedule a single-flight lifecycle-bound retry when a no-artifact release
		// succeeds and dispatch remains eligible (preserving closing and enrollment fences),
		// so neither an already-canceled FIFO nor a caller cancellation right after release
		// can strand the newly pending wake undispatched.
		if !hasArtifact &&
			!s.isClosing() && !s.wakePersistClosed.Load() && s.wakePersistCtx.Err() == nil &&
			(!isCompany || s.canDispatchCompanyWake(intentEnr, intentGen)) {
			s.scheduleWakeRetry(wi.BotMemberID)
		}
		return
	}

	if s.isClosing() || s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil || (isCompany && !s.canWriteCompanyAck(intentEnr, intentGen)) {
		s.mu.Lock()
		if cur, ok := s.pendingWakeReleases[wi.ID]; ok && cur.leaseOwner == claimLease {
			delete(s.pendingWakeReleases, wi.ID)
		}
		s.mu.Unlock()
		return
	}
	s.mu.Lock()
	if cur, ok := s.pendingWakeReleases[wi.ID]; ok && cur.leaseOwner == claimLease {
		cur.inFlight = false
		s.pendingWakeReleases[wi.ID] = cur
	}
	s.mu.Unlock()

	s.logger.Warn("im wake: deferred pre-dispatch claim release failed, retaining for recovery",
		"intent_id", wi.ID, "attempt", wi.Attempts, "lease", claimLease, "error", err)

	// If teardown already aborted while this release was timing out, schedule a tracked
	// recovery pass (or bounded backoff if immediate drain is suppressed to prevent hot-spin).
	if !s.isClosing() && (!isCompany || s.canDispatchCompanyWake(intentEnr, intentGen)) {
		if !allowImmediateDrain {
			s.scheduleWakeRetry(wi.BotMemberID)
			return
		}
		s.mu.RLock()
		drainCtx := s.baseCtx
		if drainCtx == nil {
			drainCtx = s.wakePersistCtx
		}
		s.mu.RUnlock()
		if drainCtx != nil && s.tryBeginWakeProducer() {
			go func() {
				defer s.wakeProdWG.Done()
				s.drainAllPendingWakeIntents(drainCtx)
			}()
		}
	}
}

// deferUndispatchedStartMarkerRelease retains a company wake claim whose pre-driver start
// marker could not be deleted within WakePersistTimeout (e.g., transient flock/fsync timeout
// right as unenroll aborted pre-WakeBot). Recovery deletes ONLY the exact matching
// (intentID, attempt, leaseOwner) start marker before running the atomic no-artifact release.
func (s *Service) deferUndispatchedStartMarkerRelease(wi WakeIntent, claimLease string, isCompany bool, intentEnr string, intentGen uint64) {
	if s.isClosing() || s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil {
		return
	}
	if isCompany && !s.canWriteCompanyAck(intentEnr, intentGen) {
		return
	}
	s.mu.Lock()
	if s.pendingWakeReleases == nil {
		s.pendingWakeReleases = make(map[string]deferredWakeRelease)
	}
	s.pendingWakeReleases[wi.ID] = deferredWakeRelease{
		intentID:          wi.ID,
		botMemberID:       wi.BotMemberID,
		enrollmentID:      intentEnr,
		attempt:           wi.Attempts,
		leaseOwner:        claimLease,
		isCompany:         isCompany,
		companyGen:        intentGen,
		inFlight:          false,
		deleteStartMarker: true,
	}
	s.mu.Unlock()
	if !s.isClosing() && (!isCompany || s.canDispatchCompanyWake(intentEnr, intentGen)) {
		s.scheduleWakeRetry(wi.BotMemberID)
	}
}

// cleanupStartMarkerAndReleaseClaim deletes ONLY the exact matching pre-WakeBot start marker
// for (wi.ID, wi.Attempts, claimLease) and then runs the atomic no-artifact claim release,
// deferring bounded retry on transient cleanup errors while preserving unsafe/conflict errors
// fail-closed.
func (s *Service) cleanupStartMarkerAndReleaseClaim(
	persistTimeout time.Duration,
	makePostPersistCtx func(time.Duration) (context.Context, context.CancelFunc),
	wi WakeIntent,
	claimLease string,
	isCompany bool,
	intentEnr string,
	intentGen uint64,
) {
	cleanCtx, cleanCancel := makePostPersistCtx(persistTimeout)
	delErr := s.store.DeleteWakeDispatchStartMatchingCtx(cleanCtx, wi.ID, wi.Attempts, claimLease)
	cleanCancel()
	if delErr == nil {
		if !s.isClosing() && (!isCompany || s.canWriteCompanyAck(intentEnr, intentGen)) {
			relCtx, relCancel := makePostPersistCtx(persistTimeout)
			s.releaseUndispatchedWakeClaim(relCtx, wi, claimLease, isCompany, intentEnr, intentGen, true)
			relCancel()
		}
		return
	}
	if !s.isClosing() && (!isCompany || s.canWriteCompanyAck(intentEnr, intentGen)) &&
		!errors.Is(delErr, ErrUnsafeAckPath) && !errors.Is(delErr, ErrWakeDispatchConflict) {
		s.deferUndispatchedStartMarkerRelease(wi, claimLease, isCompany, intentEnr, intentGen)
	}
}

// scheduleWakeRetry schedules a single-flight bounded exponential backoff retry for botMemberID
// (40ms -> 80ms -> ... -> 1s) so persistent SQLite read or completion faults never hot-spin
// or starve callers, honoring Close() immediately (R16-P1-1, R16-P1-2).
func (s *Service) scheduleWakeRetry(botMemberID string) {
	if botMemberID == "" || s.isClosing() || s.wakePersistClosed.Load() {
		return
	}
	s.mu.Lock()
	if s.closing || s.wakeRetryScheduled[botMemberID] {
		s.mu.Unlock()
		return
	}
	delay := s.wakeRetryBackoff[botMemberID]
	if delay <= 0 {
		delay = 40 * time.Millisecond
	} else {
		delay *= 2
		if delay > time.Second {
			delay = time.Second
		}
	}
	s.wakeRetryBackoff[botMemberID] = delay
	s.wakeRetryScheduled[botMemberID] = true
	closeCtx := s.closeCtx
	drainCtx := s.baseCtx
	if drainCtx == nil {
		drainCtx = s.wakePersistCtx
	}
	s.wakeProdWG.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.wakeProdWG.Done()
		timer := time.NewTimer(delay)
		defer timer.Stop()
		var closeDone <-chan struct{}
		if closeCtx != nil {
			closeDone = closeCtx.Done()
		}
		select {
		case <-closeDone:
			s.mu.Lock()
			delete(s.wakeRetryScheduled, botMemberID)
			s.mu.Unlock()
			return
		case <-s.wakePersistCtx.Done():
			s.mu.Lock()
			delete(s.wakeRetryScheduled, botMemberID)
			s.mu.Unlock()
			return
		case <-timer.C:
		}
		s.mu.Lock()
		delete(s.wakeRetryScheduled, botMemberID)
		closing := s.closing
		s.mu.Unlock()
		if closing || drainCtx == nil {
			return
		}
		s.drainBotFIFO(drainCtx, botMemberID)
	}()
}

func (s *Service) resetWakeRetryBackoff(botMemberID string) {
	if botMemberID == "" {
		return
	}
	s.mu.Lock()
	delete(s.wakeRetryBackoff, botMemberID)
	s.mu.Unlock()
}

// completeUndispatchedWakeClaim durably transitions an undispatched claimed intent to a
// terminal status (e.g. "failed" for inactive bot / missing message / missing conv / non-member)
// using exact claim-lease CAS. If SQLite writer contention causes a timeout, the completion
// is retained in pendingWakeCompletions and retried on subsequent drains or backoff timer
// instead of stranding the intent in 'claimed' (R16-P1-2).
func (s *Service) completeUndispatchedWakeClaim(ctx context.Context, wi WakeIntent, claimLease, status string, isCompany bool, intentEnr string, intentGen uint64) {
	if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil {
		return
	}
	if isCompany && !s.canWriteCompanyAck(intentEnr, intentGen) {
		return
	}
	comp := deferredWakeCompletion{
		intentID:     wi.ID,
		botMemberID:  wi.BotMemberID,
		enrollmentID: intentEnr,
		attempt:      wi.Attempts,
		leaseOwner:   claimLease,
		status:       status,
		isCompany:    isCompany,
		companyGen:   intentGen,
		inFlight:     true,
	}
	s.mu.Lock()
	if s.pendingWakeCompletions == nil {
		s.pendingWakeCompletions = make(map[string]deferredWakeCompletion)
	}
	s.pendingWakeCompletions[wi.ID] = comp
	s.mu.Unlock()

	guardCtx := withCompanyWriteGuard(ctx, s.wakeFinalizeWriteGuard(isCompany, intentEnr, intentGen))
	err := s.store.CompleteClaimedWakeIntentForLease(guardCtx, wi.ID, wi.Attempts, claimLease, status)
	if err == nil {
		s.mu.Lock()
		if cur, ok := s.pendingWakeCompletions[wi.ID]; ok && cur.leaseOwner == claimLease {
			delete(s.pendingWakeCompletions, wi.ID)
		}
		s.mu.Unlock()
		return
	}

	if s.isClosing() || s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil || (isCompany && !s.canWriteCompanyAck(intentEnr, intentGen)) {
		s.mu.Lock()
		if cur, ok := s.pendingWakeCompletions[wi.ID]; ok && cur.leaseOwner == claimLease {
			delete(s.pendingWakeCompletions, wi.ID)
		}
		s.mu.Unlock()
		return
	}

	s.mu.Lock()
	if cur, ok := s.pendingWakeCompletions[wi.ID]; ok && cur.leaseOwner == claimLease {
		cur.inFlight = false
		s.pendingWakeCompletions[wi.ID] = cur
	}
	s.mu.Unlock()

	s.logger.Warn("im wake: early terminal completion failed, retaining for deferred retry",
		"intent_id", wi.ID, "status", status, "lease", claimLease, "error", err)
	s.scheduleWakeRetry(wi.BotMemberID)
}

func (s *Service) flushDeferredWakeCompletions(ctx context.Context) {
	if s.isClosing() || s.wakePersistClosed.Load() {
		return
	}
	s.mu.Lock()
	if len(s.pendingWakeCompletions) == 0 {
		s.mu.Unlock()
		return
	}
	candidates := make([]deferredWakeCompletion, 0, len(s.pendingWakeCompletions))
	var inFlightBots []string
	for id, comp := range s.pendingWakeCompletions {
		if comp.isCompany {
			if s.clearingPending || s.companyDisabled || !s.enrolled || s.enrollmentID != comp.enrollmentID || s.companyGen != comp.companyGen {
				delete(s.pendingWakeCompletions, id)
				continue
			}
			if s.unenrolling {
				continue
			}
		}
		if comp.inFlight {
			if comp.botMemberID != "" {
				inFlightBots = append(inFlightBots, comp.botMemberID)
			}
			continue
		}
		comp.inFlight = true
		s.pendingWakeCompletions[id] = comp
		candidates = append(candidates, comp)
	}
	closeCtx := s.closeCtx
	s.mu.Unlock()

	for _, bid := range inFlightBots {
		s.scheduleWakeRetry(bid)
	}

	if len(candidates) == 0 {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	opCtx, opCancel := context.WithCancelCause(ctx)
	var stopClose func() bool
	if closeCtx != nil {
		stopClose = context.AfterFunc(closeCtx, func() {
			opCancel(newClosingBusyError())
		})
	}
	defer func() {
		if stopClose != nil {
			stopClose()
		}
		opCancel(nil)
	}()

	clearInFlight := func(comp deferredWakeCompletion, remove bool) {
		s.mu.Lock()
		if cur, ok := s.pendingWakeCompletions[comp.intentID]; ok && cur.leaseOwner == comp.leaseOwner {
			if remove {
				delete(s.pendingWakeCompletions, comp.intentID)
			} else {
				cur.inFlight = false
				s.pendingWakeCompletions[comp.intentID] = cur
			}
		}
		s.mu.Unlock()
	}

	for i, comp := range candidates {
		if opCtx.Err() != nil || s.isClosing() {
			for _, rem := range candidates[i:] {
				clearInFlight(rem, false)
				if !s.isClosing() && !s.wakePersistClosed.Load() && s.wakePersistCtx.Err() == nil {
					s.scheduleWakeRetry(rem.botMemberID)
				}
			}
			return
		}
		var guard companyWriteGuard
		if comp.isCompany {
			guard = s.wakeFinalizeWriteGuard(true, comp.enrollmentID, comp.companyGen)
		} else {
			guard = s.closingWriteGuard()
		}
		if err := s.store.CompleteClaimedWakeIntentForLease(
			withCompanyWriteGuard(opCtx, guard), comp.intentID, comp.attempt, comp.leaseOwner, comp.status,
		); err == nil {
			clearInFlight(comp, true)
			s.resetWakeRetryBackoff(comp.botMemberID)
		} else {
			clearInFlight(comp, false)
			if !s.isClosing() && !s.wakePersistClosed.Load() && s.wakePersistCtx.Err() == nil {
				s.scheduleWakeRetry(comp.botMemberID)
			}
		}
	}
}

// flushDeferredWakeReleases recovers eligible undispatched claimed intents under exclusive
// single-flight ownership (inFlight=true per (intentID, leaseOwner)), atomically checking
// full unified ledger evidence (filename + body + .tmp + ambiguous) and executing the
// strict lease-token CAS release under flock (R14-P1-2, R15-P1-1..P1-4).
func (s *Service) flushDeferredWakeReleases(ctx context.Context) {
	if s.isClosing() || s.wakePersistClosed.Load() {
		return
	}
	s.mu.Lock()
	if len(s.pendingWakeReleases) == 0 {
		s.mu.Unlock()
		return
	}
	candidates := make([]deferredWakeRelease, 0, len(s.pendingWakeReleases))
	var inFlightBots []string
	for id, rel := range s.pendingWakeReleases {
		if rel.isCompany {
			if s.clearingPending || s.companyDisabled || !s.enrolled || s.enrollmentID != rel.enrollmentID || s.companyGen != rel.companyGen {
				delete(s.pendingWakeReleases, id)
				continue
			}
			// Never release/dispatch company wakes while unenrollment is still active!
			if s.unenrolling || s.connState == ConnAuthFailed {
				continue
			}
		}
		// R15-P1-2: Exclusive single-flight ownership prevents overlapping deferred releases!
		if rel.inFlight {
			if rel.botMemberID != "" {
				inFlightBots = append(inFlightBots, rel.botMemberID)
			}
			continue
		}
		rel.inFlight = true
		s.pendingWakeReleases[id] = rel
		candidates = append(candidates, rel)
	}
	closeCtx := s.closeCtx
	s.mu.Unlock()

	for _, bid := range inFlightBots {
		s.scheduleWakeRetry(bid)
	}

	if len(candidates) == 0 {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	opCtx, opCancel := context.WithCancelCause(ctx)
	var stopClose func() bool
	if closeCtx != nil {
		stopClose = context.AfterFunc(closeCtx, func() {
			opCancel(newClosingBusyError())
		})
	}
	defer func() {
		if stopClose != nil {
			stopClose()
		}
		opCancel(nil)
	}()

	clearInFlight := func(rel deferredWakeRelease, remove bool) {
		s.mu.Lock()
		if cur, ok := s.pendingWakeReleases[rel.intentID]; ok && cur.leaseOwner == rel.leaseOwner {
			if remove {
				delete(s.pendingWakeReleases, rel.intentID)
			} else {
				cur.inFlight = false
				s.pendingWakeReleases[rel.intentID] = cur
			}
		}
		s.mu.Unlock()
	}

	stepTimeout := s.wakePersistTimeout
	if stepTimeout <= 0 {
		stepTimeout = 5 * time.Second
	}

	for i, rel := range candidates {
		if opCtx.Err() != nil || s.isClosing() {
			for _, rem := range candidates[i:] {
				clearInFlight(rem, false)
				if !s.isClosing() && !s.wakePersistClosed.Load() && s.wakePersistCtx.Err() == nil && (!rem.isCompany || s.canDispatchCompanyWake(rem.enrollmentID, rem.companyGen)) {
					s.scheduleWakeRetry(rem.botMemberID)
				}
			}
			return
		}
		if rel.isCompany && !s.canDispatchCompanyWake(rel.enrollmentID, rel.companyGen) {
			clearInFlight(rel, false)
			if !s.isClosing() && !s.wakePersistClosed.Load() && s.wakePersistCtx.Err() == nil && s.canDispatchCompanyWake(rel.enrollmentID, rel.companyGen) {
				s.scheduleWakeRetry(rel.botMemberID)
			}
			continue
		}
		if rel.deleteStartMarker {
			delCtx, delCancel := context.WithTimeout(opCtx, stepTimeout)
			delErr := s.store.DeleteWakeDispatchStartMatchingCtx(delCtx, rel.intentID, rel.attempt, rel.leaseOwner)
			delCancel()
			if delErr != nil {
				if errors.Is(delErr, ErrUnsafeAckPath) || errors.Is(delErr, ErrWakeDispatchConflict) {
					clearInFlight(rel, true)
					continue
				}
				clearInFlight(rel, false)
				if !s.isClosing() && !s.wakePersistClosed.Load() && s.wakePersistCtx.Err() == nil && (!rel.isCompany || s.canDispatchCompanyWake(rel.enrollmentID, rel.companyGen)) {
					s.scheduleWakeRetry(rel.botMemberID)
				}
				continue
			}
			rel.deleteStartMarker = false
			s.mu.Lock()
			if cur, ok := s.pendingWakeReleases[rel.intentID]; ok && cur.leaseOwner == rel.leaseOwner {
				cur.deleteStartMarker = false
				s.pendingWakeReleases[rel.intentID] = cur
			}
			s.mu.Unlock()
		}
		var guard companyWriteGuard
		if rel.isCompany {
			guard = s.companyEnrollmentGenWriteGuard(rel.enrollmentID, rel.companyGen)
		} else {
			guard = s.closingWriteGuard()
		}
		// R15-P1-3 & R15-P1-4: Atomically serialize full ledger inspection (filename + body +
		// .tmp + ambiguous) with the strict lease-token SQLite release transaction under a
		// bounded child context so contended flock/SQLite never wedges the bot FIFO mutex.
		relCtx, relCancel := context.WithTimeout(opCtx, stepTimeout)
		hasArtifact, rerr := s.store.ReleaseClaimedWakeIntentIfNoArtifactCtx(
			withCompanyWriteGuard(relCtx, guard), rel.intentID, rel.attempt, rel.leaseOwner,
		)
		relCancel()
		if rerr == nil {
			// Either cleanly released (hasArtifact==false) OR definitively observed ledger
			// evidence and refused release fail-closed (hasArtifact==true): remove entry!
			clearInFlight(rel, true)
			s.resetWakeRetryBackoff(rel.botMemberID)
			if !hasArtifact && !s.isClosing() && !s.wakePersistClosed.Load() && s.wakePersistCtx.Err() == nil && (!rel.isCompany || s.canDispatchCompanyWake(rel.enrollmentID, rel.companyGen)) {
				s.scheduleWakeRetry(rel.botMemberID)
			}
			continue
		}
		// Contended flock/SQLite or transient/unsafe-entry error: retain entry and schedule
		// bounded backoff retry so recovery converges once the fault clears.
		clearInFlight(rel, false)
		if !s.isClosing() && !s.wakePersistClosed.Load() && s.wakePersistCtx.Err() == nil && (!rel.isCompany || s.canDispatchCompanyWake(rel.enrollmentID, rel.companyGen)) {
			s.scheduleWakeRetry(rel.botMemberID)
		}
	}
}

// guardCompanyMutation checks company scope and teardown/enrollment admission up front,
// attaches a write-boundary guard to guardCtx so Store.withWriteTx re-validates closing,
// teardown, and generation AFTER acquiring SQLite's sole writer connection (R6 P1-1, R8 P1-1),
// and returns an atomic enterPostTx gate binding post-tx broadcasts/drains to the exact
// enrollment generation (R7 P1-4). Local-only conversations still get a closingWriteGuard
// without any company teardown restriction!
func (s *Service) guardCompanyMutation(ctx context.Context, conversationID string) (canSync bool, enrollmentID string, guardCtx context.Context, enterPostTx func() (func(), error), err error) {
	if s.isClosing() {
		return false, "", ctx, nil, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	canSync, enrollmentID, err = s.conversationCanSyncRemote(ctx, conversationID)
	if err != nil {
		return false, "", ctx, nil, err
	}
	if !canSync {
		return false, "", withCompanyWriteGuard(ctx, s.closingWriteGuard()), nil, nil
	}
	s.mu.RLock()
	gen := s.companyGen
	s.mu.RUnlock()
	guardFn := s.companyEnrollmentGenWriteGuard(enrollmentID, gen)
	enterFn := func() (func(), error) {
		return s.tryEnterCompanyPostTx(enrollmentID, gen)
	}
	return true, enrollmentID, withCompanyWriteGuard(ctx, guardFn), enterFn, nil
}

// conversationCanSyncRemote reports whether a conversation belongs to the currently
// enrolled company scope and should enqueue Company IM outbox mutations (P0-2, P1-10).
// For company-scoped rooms, returns 409 IM_BUSY during teardown (unenrolling/clearingPending)
// instead of silently falling back to local_only (R4 P1-1).
func (s *Service) conversationCanSyncRemote(ctx context.Context, conversationID string) (ok bool, enrollmentID string, err error) {
	scope, convEnr, serr := s.store.GetConversationScope(ctx, conversationID)
	if serr != nil {
		return false, "", NewHostError(HostErrUnavailable, serr)
	}
	if scope != ScopeCompany {
		return false, "", nil
	}
	s.mu.RLock()
	disabled := s.companyDisabled
	teardown := s.unenrolling || s.clearingPending
	enrolled := s.enrolled
	activeEnr := s.enrollmentID
	connState := s.connState
	s.mu.RUnlock()
	if teardown {
		return false, "", NewHostError(HostErrBusy, errors.New("company unenroll in progress"))
	}
	if disabled {
		return false, "", NewHostError(HostErrDisabled, nil)
	}
	if !enrolled || activeEnr == "" || (convEnr != "" && convEnr != activeEnr) {
		return false, "", NewHostError(HostErrNotFound, nil)
	}
	if connState == ConnAuthFailed {
		return false, "", NewHostError(HostErrUnavailable, errors.New("company im access ended"))
	}
	return true, activeEnr, nil
}

// --- Unified Directory, Conversations, Messages & Threads (PRs #22/#23) ---

func (s *Service) activeEnrollmentForReads() string {
	enrolled, _, activeEnr, _, _, _ := s.identitySnapshot()
	if !enrolled {
		return ""
	}
	return activeEnr
}

func (s *Service) ListMembers(ctx context.Context) (MembersResponse, error) {
	return s.ListMembersForMachine(ctx, s.LocalMachineID())
}

func (s *Service) SearchMentions(ctx context.Context, query, conversationID string) ([]MentionCandidate, error) {
	return s.SearchMentionsForMachine(ctx, query, conversationID, s.LocalMachineID())
}

func (s *Service) ListConversations(ctx context.Context, page Page) (ConversationsResponse, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return ConversationsResponse{}, err
	}
	return s.store.ListConversationsForMembers(ctx, s.ownerMemberIDs(), s.ActiveSelfMemberID(), s.activeEnrollmentForReads(), page)
}

func (s *Service) GetConversation(ctx context.Context, conversationID string) (ConversationDetails, error) {
	if !ValidateEntityID(conversationID) {
		return ConversationDetails{}, NewHostError(HostErrInvalidArgument, errors.New("invalid conversation id"))
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return ConversationDetails{}, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil {
		return ConversationDetails{}, NewHostError(HostErrUnavailable, err)
	}
	if conv == nil {
		return ConversationDetails{}, NewHostError(HostErrNotFound, nil)
	}
	if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
		return ConversationDetails{}, err
	}
	members, err := s.store.ListConversationMembers(ctx, conv.ID)
	if err != nil {
		return ConversationDetails{}, NewHostError(HostErrUnavailable, err)
	}
	cursors, err := s.store.ListReadCursors(ctx, conv.ID)
	if err != nil {
		return ConversationDetails{}, NewHostError(HostErrUnavailable, err)
	}
	return ConversationDetails{
		Conversation: *conv,
		Members:      members,
		ReadCursors:  cursors,
		Capabilities: DefaultCapabilities(),
	}, nil
}

// checkConversationAccess enforces both scope isolation (no access to stale/unenrolled
// company rooms; P0-2) and membership visibility (including local owner visibility across
// enrollment; P1-10).
func (s *Service) checkConversationAccess(ctx context.Context, conversationID string) error {
	scope, convEnr, err := s.store.GetConversationScope(ctx, conversationID)
	if err != nil {
		return NewHostError(HostErrUnavailable, err)
	}
	enrolled, _, activeEnr, _, _, _ := s.identitySnapshot()
	if scope == ScopeCompany {
		if !enrolled || (convEnr != "" && convEnr != activeEnr) {
			return NewHostError(HostErrNotFound, nil)
		}
	}
	ok, err := s.store.IsAnyMemberInConversation(ctx, conversationID, s.ownerMemberIDs())
	if err != nil || !ok {
		return NewHostError(HostErrNotFound, nil)
	}
	return nil
}

func (s *Service) CreateChannel(ctx context.Context, input CreateChannelInput) (Conversation, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return Conversation{}, err
	}
	name, err := ValidateChannelName(input.Name)
	if err != nil {
		return Conversation{}, err
	}
	if err := ValidateTopic(input.Topic); err != nil {
		return Conversation{}, err
	}

	s.mu.RLock()
	teardown := s.unenrolling || s.clearingPending
	enrolled := s.enrolled && !s.companyDisabled
	enrID := s.enrollmentID
	enrGen := s.companyGen
	selfID := s.selfMember
	s.mu.RUnlock()
	if teardown {
		return Conversation{}, NewHostError(HostErrBusy, errors.New("company unenroll in progress"))
	}
	if selfID == "" {
		selfID = s.localOwner.ID
	}
	memberIDs := DedupStrings(append([]string{selfID}, input.MemberIDs...))
	if enrolled {
		for _, mid := range memberIDs {
			if mid == selfID {
				continue
			}
			m, merr := s.store.GetMember(ctx, mid)
			if merr != nil {
				return Conversation{}, NewHostError(HostErrUnavailable, merr)
			}
			if m != nil && m.Kind == MemberKindBot && m.IsLocal {
				ok, herr := s.HasCompanyMemberID(ctx, m.ID)
				if herr != nil {
					return Conversation{}, NewHostError(HostErrUnavailable, herr)
				}
				if !ok {
					return Conversation{}, NewHostError(HostErrBusy, fmt.Errorf("local bot %q must be published to Company IM before joining a company channel", m.DisplayName))
				}
			}
		}
	}
	now := FormatTimestamp(time.Now())
	convID := newPrefixedID("conv")

	scope := ScopeLocal
	syncState := SyncStateLocalOnly
	var outbox *OutboxItem
	if enrolled {
		scope = ScopeCompany
		syncState = SyncStatePendingSync
		payload, _ := json.Marshal(outboxCreateChannelPayload{
			LocalConversationID: convID,
			Name:                name,
			Topic:               input.Topic,
			MemberIDs:           memberIDs,
			AsBotID:             input.AsBotID,
			Discoverable:        input.Discoverable,
		})
		outbox = &OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrID,
			IdempotencyKey: fmt.Sprintf("create-chan:%s:%s", enrID, convID),
			Operation:      OutboxOpCreateChannel,
			ConversationID: convID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		}
	}
	conv := Conversation{
		ID:        convID,
		Kind:      ConversationKindChannel,
		Name:      &name,
		Topic:     input.Topic,
		MemberIDs: memberIDs,
		CreatedAt: now,
		SyncState: syncState,
	}

	// P1-2 & R6 P1-1 & R7 P1-4 & R8 P1-1: Commit conversation + outbox atomically in ONE transaction
	// with write-boundary guard (including closing guard for local channels) and atomic post-tx admission!
	writeCtx := withCompanyWriteGuard(ctx, s.closingWriteGuard())
	var enterPostTx func() (func(), error)
	if enrolled {
		writeCtx = withCompanyWriteGuard(ctx, s.companyEnrollmentGenWriteGuard(enrID, enrGen))
		enterPostTx = func() (func(), error) {
			return s.tryEnterCompanyPostTx(enrID, enrGen)
		}
	}
	stored, err := s.store.CreateChannelWithOutbox(writeCtx, conv, selfID, scope, enrID, outbox)
	if err != nil {
		return Conversation{}, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return Conversation{}, gerr
		}
		defer donePostTx()
	}
	if outbox != nil {
		s.outbox.Trigger()
	}
	s.broadcastConversation(stored)
	s.broadcastChanged("conversation", stored.ID)
	return stored, nil
}

func (s *Service) BrowseChannels(ctx context.Context) ([]Conversation, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if _, err := s.syncRemotePublicChannels(ctx, ""); err != nil && !isRemoteEndpointUnsupported(err) {
		s.logger.Debug("remote channel directory unavailable; using local cache", "error", err)
	}
	enrolled, _, enrID, _, _, _ := s.identitySnapshot()
	activeEnr := ""
	if enrolled {
		activeEnr = enrID
	}
	return s.store.ListBrowseableChannels(ctx, s.ownerMemberIDs(), activeEnr)
}

// JoinChannel enforces authoritative membership for company channels (requiring remote
// confirmation via POST /v1/conversations/{id}/members before granting access; P0-2)
// while allowing instant joins for strictly local channels.
func (s *Service) JoinChannel(ctx context.Context, conversationID string) (ConversationDetails, error) {
	if !ValidateEntityID(conversationID) {
		return ConversationDetails{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return ConversationDetails{}, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil {
		return ConversationDetails{}, NewHostError(HostErrUnavailable, err)
	}
	if conv == nil || conv.Kind != ConversationKindChannel {
		return ConversationDetails{}, NewHostError(HostErrNotFound, nil)
	}

	scope, convEnr, err := s.store.GetConversationScope(ctx, conv.ID)
	if err != nil {
		return ConversationDetails{}, NewHostError(HostErrUnavailable, err)
	}

	if scope == ScopeCompany {
		opCtx, activeEnr, remoteSelfID, _, done, err := s.trackRemoteOp(ctx)
		if err != nil {
			var he *HostError
			if errors.As(err, &he) && he.Code == HostErrNotEnrolled {
				return ConversationDetails{}, NewHostError(HostErrNotFound, nil)
			}
			return ConversationDetails{}, err
		}
		defer done()

		if convEnr != "" && convEnr != activeEnr {
			return ConversationDetails{}, NewHostError(HostErrNotFound, nil)
		}
		remoteConvID, err := s.store.ResolveRemoteIDStrict(opCtx, "conversation", conv.ID)
		if err != nil {
			return ConversationDetails{}, NewHostError(HostErrUnavailable, err)
		}
		addResp, _, err := s.client.AddConversationMembers(opCtx, remoteConvID, WireAddMembersRequest{
			MemberIDs: []string{remoteSelfID},
		}, fmt.Sprintf("join:%s:%s:%s", activeEnr, conv.ID, remoteSelfID))
		if err != nil {
			if nerr := s.normalizeClosingCancel(ctx, opCtx, err); nerr != err {
				return ConversationDetails{}, nerr
			}
			return ConversationDetails{}, MapServerErrorToHostError(err)
		}
		// R2-03: Require canonical conversation response AND confirmed server membership!
		if addResp.Conversation.ID == "" || addResp.Conversation.ID != remoteConvID {
			return ConversationDetails{}, NewHostError(HostErrUnavailable, errors.New("company server returned invalid join response"))
		}
		confirmedMember := false
		for _, mid := range addResp.Conversation.MemberIDs {
			if mid == remoteSelfID {
				confirmedMember = true
				break
			}
		}
		if !confirmedMember {
			for _, mid := range addResp.AddedMemberIDs {
				if mid == remoteSelfID {
					confirmedMember = true
					break
				}
			}
		}
		if !confirmedMember {
			return ConversationDetails{}, NewHostError(HostErrUnavailable, errors.New("company server did not confirm membership"))
		}
		if _, err := s.store.AddMembersWithOutbox(opCtx, conv.ID, []string{remoteSelfID}, ScopeCompany, activeEnr, nil); err != nil {
			return ConversationDetails{}, preserveHostError(s.normalizeClosingCancel(ctx, opCtx, err), HostErrUnavailable)
		}
		if donePostTx, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
			defer donePostTx()
			s.broadcastChanged("conversation", conv.ID)
		}
		return s.GetConversation(ctx, conv.ID)
	}

	// Strictly local channel join (R9-P1-1: enforce closingWriteGuard inside SQLite write boundary).
	localJoiner := s.localOwner.ID
	if _, err := s.store.AddMembersWithOutbox(withCompanyWriteGuard(ctx, s.closingWriteGuard()), conv.ID, []string{localJoiner}, ScopeLocal, "", nil); err != nil {
		return ConversationDetails{}, preserveHostError(err, HostErrUnavailable)
	}
	if !s.isClosing() {
		s.broadcastChanged("conversation", conv.ID)
	}
	return s.GetConversation(ctx, conv.ID)
}

func (s *Service) UpdateConversation(ctx context.Context, conversationID string, input UpdateConversationInput) (Conversation, error) {
	if !ValidateEntityID(conversationID) {
		return Conversation{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if input.Name == nil && input.Topic == nil && input.Discoverable == nil {
		return Conversation{}, NewHostError(HostErrInvalidArgument, errors.New("name, topic, or discoverable required"))
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return Conversation{}, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil {
		return Conversation{}, NewHostError(HostErrUnavailable, err)
	}
	if conv == nil {
		return Conversation{}, NewHostError(HostErrNotFound, nil)
	}
	if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
		return Conversation{}, err
	}
	if conv.Kind != ConversationKindChannel {
		return Conversation{}, NewHostError(HostErrBusy, errors.New("cannot mutate DM metadata"))
	}
	if input.Name != nil {
		validName, err := ValidateChannelName(*input.Name)
		if err != nil {
			return Conversation{}, err
		}
		conv.Name = &validName
	}
	if input.Topic != nil {
		if err := ValidateTopic(input.Topic); err != nil {
			return Conversation{}, err
		}
		conv.Topic = input.Topic
	}

	scope, convEnr, _ := s.store.GetConversationScope(ctx, conv.ID)
	var outbox *OutboxItem
	canSync, enrID, guardCtx, enterPostTx, syncErr := s.guardCompanyMutation(ctx, conv.ID)
	if syncErr != nil {
		return Conversation{}, syncErr
	}
	if canSync {
		payload, _ := json.Marshal(outboxUpdateConvPayload{
			ConversationID: conv.ID,
			Name:           input.Name,
			Topic:          input.Topic,
			AsBotID:        input.AsBotID,
			Discoverable:   input.Discoverable,
		})
		outbox = &OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrID,
			IdempotencyKey: fmt.Sprintf("update-conv:%s:%s", enrID, newPrefixedID("k")),
			Operation:      OutboxOpUpdateConv,
			ConversationID: conv.ID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		}
	}

	stored, err := s.store.UpdateConversationWithOutbox(guardCtx, *conv, s.ActiveSelfMemberID(), scope, convEnr, outbox)
	if err != nil {
		return Conversation{}, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return Conversation{}, gerr
		}
		defer donePostTx()
	}
	if outbox != nil {
		s.outbox.Trigger()
	}
	s.broadcastConversation(stored)
	s.broadcastChanged("conversation", stored.ID)
	return stored, nil
}

func (s *Service) AddMembers(ctx context.Context, conversationID string, memberIDs []string) (ConversationDetails, error) {
	if !ValidateEntityID(conversationID) || len(memberIDs) == 0 {
		return ConversationDetails{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return ConversationDetails{}, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil || conv == nil {
		return ConversationDetails{}, NewHostError(HostErrNotFound, err)
	}
	if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
		return ConversationDetails{}, err
	}
	if conv.Kind != ConversationKindChannel {
		return ConversationDetails{}, NewHostError(HostErrBusy, errors.New("cannot add members to DM"))
	}

	deduped := DedupStrings(memberIDs)
	scope, convEnr, _ := s.store.GetConversationScope(ctx, conv.ID)
	if scope != ScopeCompany {
		for _, mid := range deduped {
			if m, merr := s.store.GetMember(ctx, mid); merr == nil && m != nil && !m.IsLocal {
				return ConversationDetails{}, NewHostError(HostErrLocalOnly, errors.New("local-only channels cannot invite remote members"))
			}
		}
	}
	var outbox *OutboxItem
	canSync, enrID, guardCtx, enterPostTx, syncErr := s.guardCompanyMutation(ctx, conv.ID)
	if syncErr != nil {
		return ConversationDetails{}, syncErr
	}
	if scope == ScopeCompany {
		for _, mid := range deduped {
			m, merr := s.store.GetMember(ctx, mid)
			if merr != nil {
				return ConversationDetails{}, NewHostError(HostErrUnavailable, merr)
			}
			if m != nil && m.Kind == MemberKindBot && m.IsLocal {
				ok, herr := s.HasCompanyMemberID(ctx, m.ID)
				if herr != nil {
					return ConversationDetails{}, NewHostError(HostErrUnavailable, herr)
				}
				if !ok {
					return ConversationDetails{}, NewHostError(HostErrBusy, fmt.Errorf("local bot %q must be published to Company IM before joining a company channel", m.DisplayName))
				}
			}
		}
	}
	if canSync {
		payload, _ := json.Marshal(outboxAddMembersPayload{
			ConversationID: conv.ID,
			MemberIDs:      deduped,
		})
		outbox = &OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrID,
			IdempotencyKey: fmt.Sprintf("add-members:%s:%s", enrID, newPrefixedID("k")),
			Operation:      OutboxOpAddMembers,
			ConversationID: conv.ID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		}
	}
	if _, err := s.store.AddMembersWithOutbox(guardCtx, conv.ID, deduped, scope, convEnr, outbox); err != nil {
		return ConversationDetails{}, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return ConversationDetails{}, gerr
		}
		defer donePostTx()
	}
	if outbox != nil {
		s.outbox.Trigger()
	}
	s.broadcastChanged("conversation", conv.ID)
	return s.GetConversation(ctx, conv.ID)
}

func (s *Service) RemoveMember(ctx context.Context, conversationID, memberID string) (ConversationDetails, error) {
	if !ValidateEntityID(conversationID) || !ValidateEntityID(memberID) {
		return ConversationDetails{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return ConversationDetails{}, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil || conv == nil {
		return ConversationDetails{}, NewHostError(HostErrNotFound, err)
	}
	if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
		return ConversationDetails{}, err
	}
	if conv.Kind != ConversationKindChannel {
		return ConversationDetails{}, NewHostError(HostErrBusy, errors.New("cannot remove member from DM"))
	}

	var outbox *OutboxItem
	canSync, enrID, guardCtx, enterPostTx, syncErr := s.guardCompanyMutation(ctx, conv.ID)
	if syncErr != nil {
		return ConversationDetails{}, syncErr
	}
	if canSync {
		payload, _ := json.Marshal(outboxRemoveMemberPayload{
			ConversationID: conv.ID,
			MemberID:       memberID,
		})
		outbox = &OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrID,
			IdempotencyKey: fmt.Sprintf("rm-member:%s:%s", enrID, newPrefixedID("k")),
			Operation:      OutboxOpRemoveMember,
			ConversationID: conv.ID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		}
	}
	if err := s.store.RemoveMemberWithOutbox(guardCtx, conv.ID, memberID, outbox); err != nil {
		return ConversationDetails{}, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return ConversationDetails{}, gerr
		}
		defer donePostTx()
	}
	if outbox != nil {
		s.outbox.Trigger()
	}
	if memberID == s.ActiveSelfMemberID() || memberID == s.localOwner.ID {
		s.broadcastChanged("conversations", "")
		updated, _ := s.store.GetConversation(ctx, conv.ID)
		members, _ := s.store.ListConversationMembers(ctx, conv.ID)
		cursors, _ := s.store.ListReadCursors(ctx, conv.ID)
		if updated == nil {
			updated = conv
		}
		return ConversationDetails{
			Conversation: *updated,
			Members:      members,
			ReadCursors:  cursors,
			Capabilities: DefaultCapabilities(),
		}, nil
	}
	s.broadcastChanged("conversation", conv.ID)
	return s.GetConversation(ctx, conv.ID)
}

func (s *Service) OpenDM(ctx context.Context, peerMemberID string) (Conversation, error) {
	return s.OpenDMForMachine(ctx, peerMemberID, s.LocalMachineID())
}

// OpenDMForMachine opens or creates a DM with peerMemberID on behalf of requesterMachineID,
// enforcing Pillar 2 Private Bot DM machine/device access control.
func (s *Service) OpenDMForMachine(ctx context.Context, peerMemberID, requesterMachineID string) (Conversation, error) {
	if !ValidateEntityID(peerMemberID) {
		return Conversation{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return Conversation{}, err
	}
	enrolled, _, enrID, selfID, _, _ := s.identitySnapshot()
	if selfID == "" {
		selfID = s.localOwner.ID
	}
	if peerMemberID == selfID || peerMemberID == s.localOwner.ID {
		return Conversation{}, NewHostError(HostErrInvalidArgument, errors.New("cannot open DM with self"))
	}
	peer, err := s.store.GetMemberLite(ctx, peerMemberID)
	if err != nil {
		return Conversation{}, NewHostError(HostErrUnavailable, err)
	}
	if peer == nil {
		return Conversation{}, NewHostError(HostErrNotFound, errors.New("peer member not found"))
	}
	if peer.ID == selfID || peer.ID == s.localOwner.ID {
		return Conversation{}, NewHostError(HostErrInvalidArgument, errors.New("cannot open DM with self"))
	}
	// P1-1: Enforce active company/enrollment visibility and active member status BEFORE returning
	// any existing or new DM so disabled/offboarded/stale directory entries are always rejected.
	peerScope, peerEnr, err := s.store.GetEntityScope(ctx, "member", peer.ID)
	if err != nil {
		return Conversation{}, NewHostError(HostErrUnavailable, err)
	}
	if peerScope == ScopeCompany && (!enrolled || (peerEnr != "" && peerEnr != enrID)) {
		return Conversation{}, NewHostError(HostErrNotFound, errors.New("peer member not found"))
	}
	if peer.Status != MemberStatusActive {
		return Conversation{}, NewHostError(HostErrBusy, errors.New("cannot open DM with disabled or offboarded member"))
	}
	// Pillar 2: Private Bot = DM machine/device access control ONLY.
	if peer.Kind == MemberKindBot {
		canDM, dmErr := s.CanMachineDMBot(ctx, *peer, requesterMachineID)
		if dmErr != nil {
			return Conversation{}, NewHostError(HostErrUnavailable, dmErr)
		}
		if !canDM {
			return Conversation{}, NewHostError(HostErrLocalOnly, errors.New("private bot DM denied for unauthorized machine"))
		}
	}

	// R2-12 & R4 P1-1: Decide remote vs local scope BEFORE choosing owner ID!
	// Reject company DMs with 409 IM_BUSY during unenroll teardown; local unpublished-bot
	// DMs ALWAYS use localOwner.ID so they survive unenroll cleanly.
	s.mu.RLock()
	teardown := s.unenrolling || s.clearingPending
	enrGen := s.companyGen
	s.mu.RUnlock()
	syncRemote := enrolled && (!peer.IsLocal || peer.RemoteID != "")
	if (syncRemote || peerScope == ScopeCompany) && teardown {
		return Conversation{}, NewHostError(HostErrBusy, errors.New("company unenroll in progress"))
	}
	ownerID := s.localOwner.ID
	if syncRemote {
		ownerID = selfID
	}

	// R2-07: Canonical DM key is always built from canonical local member IDs.
	dmKey := CanonicalDMKey(ownerID, peer.ID)
	if existing, err := s.store.GetConversationByDMKey(ctx, dmKey); err == nil && existing != nil {
		return *existing, nil
	}
	// C1: If a local_only DM already exists for a published local bot, never split it
	// into two conversations. Upgrade in place only when DM sync is explicitly enabled;
	// otherwise return the existing local DM untouched (opt-in by default).
	if syncRemote && peer.IsLocal && peer.Kind == MemberKindBot && ownerID != s.localOwner.ID {
		localDMKey := CanonicalDMKey(s.localOwner.ID, peer.ID)
		if existingLocal, err := s.store.GetConversationByDMKey(ctx, localDMKey); err == nil && existingLocal != nil {
			localBotID := peer.LocalBotID
			if localBotID == "" && strings.HasPrefix(peer.ID, "bot_") {
				localBotID = strings.TrimPrefix(peer.ID, "bot_")
			}
			dmSyncEnabled := false
			if localBotID != "" {
				dmSyncEnabled, _ = s.store.IsBotDMSyncEnabled(ctx, localBotID)
			}
			if !dmSyncEnabled {
				return *existingLocal, nil
			}
			payload, _ := json.Marshal(outboxGetOrCreateDMPayload{
				LocalConversationID: existingLocal.ID,
				PeerMemberID:        peer.ID,
			})
			upgradeOutbox := &OutboxItem{
				ID:             newPrefixedID("obx"),
				EnrollmentID:   enrID,
				IdempotencyKey: fmt.Sprintf("dm:%s:%s", enrID, dmKey),
				Operation:      OutboxOpGetOrCreateDM,
				ConversationID: existingLocal.ID,
				PayloadJSON:    string(payload),
				Status:         "pending",
			}
			writeCtx := withCompanyWriteGuard(ctx, s.companyEnrollmentGenWriteGuard(enrID, enrGen))
			upgraded, uerr := s.store.UpgradeLocalDMForSync(writeCtx, peer.ID, ownerID, enrID, "", upgradeOutbox)
			if uerr != nil {
				return Conversation{}, preserveHostError(uerr, HostErrUnavailable)
			}
			if upgraded != nil {
				donePostTx, gerr := s.tryEnterCompanyPostTx(enrID, enrGen)
				if gerr != nil {
					return Conversation{}, gerr
				}
				defer donePostTx()
				s.outbox.Trigger()
				s.broadcastConversation(*upgraded)
				s.broadcastChanged("conversation", upgraded.ID)
				return *upgraded, nil
			}
		}
	}

	now := FormatTimestamp(time.Now())
	convID := newPrefixedID("conv")

	scope := ScopeLocal
	convEnrID := ""
	syncState := SyncStateLocalOnly
	var outbox *OutboxItem
	if syncRemote {
		scope = ScopeCompany
		convEnrID = enrID
		syncState = SyncStatePendingSync
		payload, _ := json.Marshal(outboxGetOrCreateDMPayload{
			LocalConversationID: convID,
			PeerMemberID:        peer.ID,
		})
		outbox = &OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrID,
			IdempotencyKey: fmt.Sprintf("dm:%s:%s", enrID, dmKey),
			Operation:      OutboxOpGetOrCreateDM,
			ConversationID: convID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		}
	}
	conv := Conversation{
		ID:        convID,
		Kind:      ConversationKindDM,
		MemberIDs: []string{ownerID, peer.ID},
		DMKey:     dmKey,
		CreatedAt: now,
		SyncState: syncState,
	}
	writeCtx := withCompanyWriteGuard(ctx, s.closingWriteGuard())
	var enterPostTx func() (func(), error)
	if syncRemote {
		writeCtx = withCompanyWriteGuard(ctx, s.companyEnrollmentGenWriteGuard(enrID, enrGen))
		enterPostTx = func() (func(), error) {
			return s.tryEnterCompanyPostTx(enrID, enrGen)
		}
	}
	stored, err := s.store.OpenDMWithOutbox(writeCtx, conv, ownerID, scope, convEnrID, outbox)
	if err != nil {
		return Conversation{}, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return Conversation{}, gerr
		}
		defer donePostTx()
	}
	if outbox != nil {
		s.outbox.Trigger()
	}
	s.broadcastConversation(stored)
	s.broadcastChanged("conversation", stored.ID)
	return stored, nil
}

func (s *Service) ListMessages(ctx context.Context, conversationID string, page Page) (MessagesResponse, error) {
	if !ValidateEntityID(conversationID) {
		return MessagesResponse{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return MessagesResponse{}, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil || conv == nil {
		return MessagesResponse{}, NewHostError(HostErrNotFound, err)
	}
	if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
		return MessagesResponse{}, err
	}
	return s.store.ListMessages(ctx, conv.ID, "", page)
}

func (s *Service) GetThread(ctx context.Context, conversationID, rootID string, page Page) (ThreadResponse, error) {
	if !ValidateEntityID(conversationID) || !validReadID(rootID) {
		return ThreadResponse{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return ThreadResponse{}, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil || conv == nil {
		return ThreadResponse{}, NewHostError(HostErrNotFound, err)
	}
	if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
		return ThreadResponse{}, err
	}
	rootMsg, err := s.store.GetMessage(ctx, rootID)
	if err != nil || rootMsg == nil || rootMsg.ConversationID != conv.ID {
		return ThreadResponse{}, NewHostError(HostErrNotFound, nil)
	}
	res, err := s.store.ListMessages(ctx, conv.ID, rootMsg.ID, page)
	if err != nil {
		return ThreadResponse{}, err
	}
	return ThreadResponse{
		RootID:   rootMsg.ID,
		Messages: res.Messages,
		HasMore:  res.HasMore,
	}, nil
}

// SendMessage atomically persists the message (+ optional also_send_to_channel mirror,
// draft clear, hop reset, durable wake intents, and Company IM outbox items) in ONE
// SQLite transaction (P1-2, P1-4, P1-10, P1-12).
func (s *Service) SendMessage(ctx context.Context, conversationID string, input SendInput) (SendResult, error) {
	if !ValidateEntityID(conversationID) {
		return SendResult{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := ValidateMessageBody(input.Body); err != nil {
		return SendResult{}, err
	}
	if len(input.Mentions) > MaxMentionsPerMsg {
		return SendResult{}, NewHostError(HostErrInvalidArgument, errors.New("too many mentions"))
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return SendResult{}, err
	}

	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil || conv == nil {
		return SendResult{}, NewHostError(HostErrNotFound, err)
	}

	scope, _, err := s.store.GetConversationScope(ctx, conv.ID)
	if err != nil {
		return SendResult{}, NewHostError(HostErrUnavailable, err)
	}

	senderID := s.ActiveSelfMemberID()
	if scope == ScopeLocal {
		// Preserve local_owner as sender on local rooms if local_owner is the member (P1-10).
		if ok, _ := s.store.IsConversationMember(ctx, conv.ID, s.localOwner.ID); ok {
			if okSelf, _ := s.store.IsConversationMember(ctx, conv.ID, senderID); !okSelf {
				senderID = s.localOwner.ID
			}
		}
	}
	isHumanSender := true
	if input.AsBotID != nil && strings.TrimSpace(*input.AsBotID) != "" {
		botMember, err := s.store.GetMemberLite(ctx, strings.TrimSpace(*input.AsBotID))
		if err != nil || botMember == nil || botMember.Kind != MemberKindBot || !botMember.IsLocal || botMember.Status != MemberStatusActive {
			return SendResult{}, NewHostError(HostErrInvalidArgument, errors.New("invalid local as_bot_id"))
		}
		senderID = botMember.ID
		isHumanSender = false
	}

	if isHumanSender {
		if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
			return SendResult{}, err
		}
	} else {
		if ok, _ := s.store.IsConversationMember(ctx, conv.ID, senderID); !ok {
			return SendResult{}, NewHostError(HostErrNotFound, errors.New("bot sender is not a conversation member"))
		}
	}

	var resolvedRoot *string
	if input.RootID != nil && strings.TrimSpace(*input.RootID) != "" {
		rootMsg, err := s.store.GetMessage(ctx, strings.TrimSpace(*input.RootID))
		if err != nil || rootMsg == nil || rootMsg.ConversationID != conv.ID {
			return SendResult{}, NewHostError(HostErrNotFound, errors.New("thread root not found"))
		}
		if rootMsg.RootID != nil && *rootMsg.RootID != "" {
			return SendResult{}, NewHostError(HostErrInvalidArgument, errors.New("nested threads are not allowed"))
		}
		rid := rootMsg.ID
		resolvedRoot = &rid
	}

	originalBody := input.Body
	body := originalBody
	if s.translator != nil && isHumanSender {
		if translated, changed, terr := s.translator.TranslateOutgoing(ctx, conv.ID, originalBody); terr == nil && changed && strings.TrimSpace(translated) != "" {
			if err := ValidateMessageBody(translated); err != nil {
				return SendResult{}, err
			}
			body = translated
		}
	}

	clientMsgID := strings.TrimSpace(input.ClientMsgID)
	if clientMsgID == "" {
		clientMsgID = newPrefixedID("cmsg")
	} else if err := ValidateClientMsgID(clientMsgID); err != nil {
		return SendResult{}, err
	}

	mentions := DedupStrings(input.Mentions)
	// P1-5: Hash the canonical caller input (originalBody, NOT post-translation body) so retries
	// with the same original message succeed idempotently despite translation drift while distinct
	// caller bodies that translate identically still fail with 409 IM_IDEMPOTENCY_CONFLICT.
	requestHash := computeSendRequestHash(originalBody, resolvedRoot, mentions, input.AlsoSendToChannel, nil)
	if len(input.LocalComposer) > 0 {
		sum := sha256.Sum256(append([]byte(requestHash), input.LocalComposer...))
		requestHash = fmt.Sprintf("%x", sum)
	}

	canSync, enrID, guardCtx, enterPostTx, syncErr := s.guardCompanyMutation(ctx, conv.ID)
	if syncErr != nil {
		return SendResult{}, syncErr
	}
	now := s.now()
	nowStr := FormatTimestamp(now)
	msgID := newPrefixedID("msg")
	syncState := SyncStateLocalOnly
	delivery := DeliverySent
	if canSync {
		syncState = SyncStatePendingSync
		delivery = DeliveryPending
	}

	primaryMsg := Message{
		ID:             msgID,
		ConversationID: conv.ID,
		SenderMemberID: senderID,
		RootID:         resolvedRoot,
		ClientMsgID:    clientMsgID,
		Body:           body,
		Mentions:       mentions,
		CreatedAt:      nowStr,
		SyncState:      syncState,
	}

	var outboxItems []OutboxItem
	if canSync {
		payload, _ := json.Marshal(outboxSendMessagePayload{
			LocalMessageID: primaryMsg.ID,
			ConversationID: conv.ID,
			ClientMsgID:    clientMsgID,
			Body:           body,
			RootID:         resolvedRoot,
			Mentions:       mentions,
			AsBotID:        input.AsBotID,
		})
		outboxItems = append(outboxItems, OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrID,
			IdempotencyKey: fmt.Sprintf("msg:%s:%s:%s:%s", enrID, conv.ID, senderID, clientMsgID),
			Operation:      OutboxOpSendMessage,
			ConversationID: conv.ID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		})
	}

	var mirrorMsg *Message
	if resolvedRoot != nil && input.AlsoSendToChannel {
		mirrorClientID := newPrefixedID("cmsg")
		m := Message{
			ID:               newPrefixedID("msg"),
			ConversationID:   conv.ID,
			SenderMemberID:   senderID,
			RootID:           nil,
			BroadcastRootID:  *resolvedRoot,
			BroadcastReplyID: primaryMsg.ID,
			ClientMsgID:      mirrorClientID,
			Body:             body,
			Mentions:         mentions,
			CreatedAt:        FormatTimestamp(now.Add(time.Millisecond)),
			SyncState:        syncState,
		}
		mirrorMsg = &m
		if canSync {
			mp, _ := json.Marshal(outboxSendMessagePayload{
				LocalMessageID: m.ID,
				ConversationID: conv.ID,
				ClientMsgID:    mirrorClientID,
				Body:           body,
				Mentions:       mentions,
				AsBotID:        input.AsBotID,
			})
			outboxItems = append(outboxItems, OutboxItem{
				ID:             newPrefixedID("obx"),
				EnrollmentID:   enrID,
				IdempotencyKey: fmt.Sprintf("msg:%s:%s:%s:%s", enrID, conv.ID, senderID, mirrorClientID),
				Operation:      OutboxOpSendMessage,
				ConversationID: conv.ID,
				PayloadJSON:    string(mp),
				Status:         "pending",
			})
		}
	}

	hopKey := ""
	if resolvedRoot != nil {
		hopKey = *resolvedRoot
	}

	// P1-2, R2-08, R2-13, P1-5, R6 P1-1: Atomically perform transactional idempotency check, message + mirror
	// insert, draft clear, hop-cap accounting, wake-intent creation, and outbox enqueue in ONE tx!
	batchRes, err := s.store.CommitMessageBatch(guardCtx, MessageBatchCommit{
		LocalComposer:    input.LocalComposer,
		Primary:          primaryMsg,
		Mirror:           mirrorMsg,
		OriginalBody:     originalBody,
		RequestHash:      requestHash,
		OutboxItems:      outboxItems,
		EnrollmentID:     enrID,
		IsHumanSender:    isHumanSender,
		BotHopCap:        s.botHopCap,
		EvaluateBotWakes: true,
		WakeExpiresAt:    now.Add(s.wakeMaxLookback),
		WakeMaxLookback:  s.wakeMaxLookback,
		Now:              now,
		SenderDeviceID:   s.LocalMachineID(),
		LocalMachines:    s.localMachineIDSet(),
		HopConvID:        conv.ID,
		HopRootID:        hopKey,
		ClearDraftConv:   conv.ID,
		ClearDraftRoot:   resolvedRoot,
	})
	if err != nil {
		return SendResult{}, preserveHostError(err, HostErrUnavailable)
	}
	if batchRes.IdempotentReplay {
		deliv := DeliverySent
		if batchRes.Primary.SyncState == SyncStatePendingSync {
			deliv = DeliveryPending
		}
		return SendResult{Message: batchRes.Primary, Delivery: deliv}, nil
	}

	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return SendResult{}, gerr
		}
		defer donePostTx()
	}

	if len(outboxItems) > 0 {
		s.outbox.Trigger()
	}

	s.broadcastMessage(batchRes.Primary, delivery)
	if batchRes.Mirror != nil {
		s.broadcastMessage(*batchRes.Mirror, delivery)
	}
	s.broadcastChanged("message", conv.ID)
	if len(batchRes.WakeIntents) > 0 {
		// The message transaction has already persisted picked_up.
		s.broadcastChanged("receipt", conv.ID)
	}

	// Drain durable FIFO per affected bot via atomic ClaimNextWakeIntent (R2-14).
	if input.AsyncWakes {
		s.drainWakeIntentsForBotsAsync(batchRes.WakeIntents)
	} else {
		s.drainWakeIntentsForBots(ctx, batchRes.WakeIntents)
	}

	return SendResult{Message: batchRes.Primary, Delivery: delivery}, nil
}

func computeSendRequestHash(body string, rootID *string, mentions []string, alsoSendToChannel bool, forward *ForwardCard) string {
	type canonicalSendPayload struct {
		Body              string       `json:"body"`
		RootID            string       `json:"root_id"`
		Mentions          []string     `json:"mentions"`
		AlsoSendToChannel bool         `json:"also_send_to_channel"`
		Forward           *ForwardCard `json:"forward,omitempty"`
	}
	r := ""
	if rootID != nil {
		r = *rootID
	}
	if mentions == nil {
		mentions = []string{}
	}
	raw, _ := json.Marshal(canonicalSendPayload{
		Body:              body,
		RootID:            r,
		Mentions:          mentions,
		AlsoSendToChannel: alsoSendToChannel,
		Forward:           forward,
	})
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (s *Service) lockForBot(botMemberID string) *sync.Mutex {
	s.botFIFOMu.Lock()
	defer s.botFIFOMu.Unlock()
	mu, ok := s.botLocks[botMemberID]
	if !ok {
		mu = &sync.Mutex{}
		s.botLocks[botMemberID] = mu
	}
	return mu
}

func wakeBotMemberIDs(intents []WakeIntent) []string {
	seen := make(map[string]struct{}, len(intents))
	ids := make([]string, 0, len(intents))
	for _, wi := range intents {
		if wi.BotMemberID == "" {
			continue
		}
		if _, dup := seen[wi.BotMemberID]; dup {
			continue
		}
		seen[wi.BotMemberID] = struct{}{}
		ids = append(ids, wi.BotMemberID)
	}
	return ids
}

func (s *Service) drainWakeIntentsForBots(ctx context.Context, intents []WakeIntent) {
	for _, botMemberID := range wakeBotMemberIDs(intents) {
		s.drainBotFIFO(ctx, botMemberID)
	}
}

func (s *Service) drainWakeIntentsForBotsAsync(intents []WakeIntent) {
	for _, botMemberID := range wakeBotMemberIDs(intents) {
		if !s.tryBeginWakeProducer() {
			return
		}
		go func() {
			defer s.wakeProdWG.Done()
			s.drainBotFIFO(s.wakePersistCtx, botMemberID)
		}()
	}
}

// drainBotFIFO drains all durable pending wake intents for botMemberID strictly in FIFO order,
// atomically claiming each intent in SQLite BEFORE invoking BotWakeDriver so a failed
// post-dispatch status update or replay can NEVER double-wake a bot (R2-14).
// Tracked in wakeProdWG so Close() stops new admission and waits for active producers before
// draining background finalizers (R7 P1-1), and skips company intents during teardown (R7 P1-5).
func (s *Service) drainBotFIFO(ctx context.Context, botMemberID string) {
	if !s.tryBeginWakeProducer() {
		return
	}
	defer s.wakeProdWG.Done()

	mu := s.lockForBot(botMemberID)
	mu.Lock()
	defer mu.Unlock()

	s.mu.RLock()
	closeCtx := s.closeCtx
	s.mu.RUnlock()
	if closeCtx == nil || s.isClosing() {
		return
	}
	fifoCtx, fifoCancel := context.WithCancelCause(ctx)
	stopClose := context.AfterFunc(closeCtx, func() {
		fifoCancel(newClosingBusyError())
	})
	defer func() {
		stopClose()
		fifoCancel(nil)
	}()

	// R14-P1-1 & R14-P1-2: Fence FIFO claim at SQLite write boundary against Close()
	// AND flush any deferred undispatched claims before checking pending wakes!
	claimWriteCtx := withCompanyWriteGuard(fifoCtx, s.closingWriteGuard())

	for {
		if fifoCtx.Err() != nil || s.isClosing() {
			return
		}
		s.flushDeferredWakeReleases(fifoCtx)
		s.flushDeferredWakeCompletions(fifoCtx)
		if fifoCtx.Err() != nil || s.isClosing() {
			return
		}
		skipCompany := s.isCompanyTeardownActive()
		hasPending, herr := s.store.HasPendingWakeIntent(fifoCtx, botMemberID, skipCompany)
		if herr != nil {
			s.scheduleWakeRetry(botMemberID)
			return
		}
		if !hasPending {
			return
		}
		// Wait before claiming, so new arrivals join the same durable batch.
		if s.busyWakeWindow != nil {
			var localID, sender string
			err := s.store.reader.QueryRowContext(fifoCtx, `
				SELECT w.local_bot_id, m.sender_member_id FROM im_wake_intents w
				JOIN im_messages m ON m.id=w.message_id
				WHERE w.bot_member_id=? AND w.status='pending' AND (NOT ? OR w.enrollment_id='')
				ORDER BY w.created_at,w.rowid LIMIT 1`, botMemberID, skipCompany).Scan(&localID, &sender)
			if err == nil && (sender == s.ActiveSelfMemberID() || sender == "mem_local_owner" || sender == "local_owner") {
				if delay := s.busyWakeWindow(fifoCtx, localID); delay > 0 {
					select {
					case <-fifoCtx.Done():
						return
					case <-time.After(delay):
					}
					skipCompany = s.isCompanyTeardownActive()
				}
			}
		}
		claimLease := s.nextClaimLease()
		now := s.now()
		cutoff := now.Add(-s.wakeMaxLookback)
		batch, err := s.store.ClaimNextCoalescedWakeBatchFiltered(claimWriteCtx, botMemberID, claimLease, skipCompany, now, cutoff)
		if err != nil {
			if !s.isClosing() && fifoCtx.Err() == nil {
				s.scheduleWakeRetry(botMemberID)
			}
			return
		}
		if batch == nil {
			return
		}
		if !s.executeClaimedWakeBatch(fifoCtx, *batch, claimLease) {
			return
		}
	}
}

func (s *Service) executeClaimedWakeBatch(ctx context.Context, batch ClaimedWakeBatch, claimLease string) bool {
	wi := batch.Primary
	persistTimeout := s.wakePersistTimeout
	if persistTimeout <= 0 {
		persistTimeout = 5 * time.Second
	}

	// R5 P1-1, R14-P1-1, R15-P1-1, R16-P1-1 & R16-P1-2: Pre-driver lookup & early-failure/release
	// writes use a bounded lifecycle-bound context derived from s.wakePersistCtx with write-boundary
	// fencing. On transient SQLite read error, release the undispatched claim, schedule bounded
	// backoff retry, and return false to break the drain cycle immediately (preventing hot-spin)!
	if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil {
		return false
	}
	earlyScope := func() (bool, string, uint64) {
		isCo := wi.EnrollmentID != ""
		enr := wi.EnrollmentID
		var gen uint64
		if isCo {
			s.mu.RLock()
			gen = s.companyGen
			s.mu.RUnlock()
		}
		return isCo, enr, gen
	}
	handleTransientPreReadError := func(step string, rerr error) {
		if s.isClosing() || s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil {
			return
		}
		isCo, enr, gen := earlyScope()
		s.logger.Warn("im wake: transient pre-driver lookup error, releasing undispatched claim with backoff",
			"step", step, "intent_id", wi.ID, "lease", claimLease, "error", rerr)
		relCtx, relCancel := context.WithTimeout(s.wakePersistCtx, persistTimeout)
		s.releaseUndispatchedWakeClaim(relCtx, wi, claimLease, isCo, enr, gen, false)
		relCancel()
		s.scheduleWakeRetry(wi.BotMemberID)
	}
	handleEarlyTerminalFailure := func(preCtx context.Context, reason string) {
		if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil {
			return
		}
		isCo, enr, gen := earlyScope()
		s.completeUndispatchedWakeClaim(preCtx, wi, claimLease, "failed", isCo, enr, gen)
	}

	preCtx, preCancel := context.WithTimeout(s.wakePersistCtx, persistTimeout)
	conv, err := s.store.GetConversation(preCtx, wi.ConversationID)
	if err != nil {
		preCancel()
		handleTransientPreReadError("get_conversation", err)
		return false
	}
	if conv == nil {
		handleEarlyTerminalFailure(preCtx, "missing_conv")
		preCancel()
		return true
	}
	msg, err := s.store.GetMessage(preCtx, wi.MessageID)
	if err != nil {
		preCancel()
		handleTransientPreReadError("get_message", err)
		return false
	}
	if msg == nil {
		handleEarlyTerminalFailure(preCtx, "missing_msg")
		preCancel()
		return true
	}
	bot, err := s.store.GetMember(preCtx, wi.BotMemberID)
	if err != nil {
		preCancel()
		handleTransientPreReadError("get_member", err)
		return false
	}
	if bot == nil || bot.Kind != MemberKindBot || bot.Status != MemberStatusActive {
		handleEarlyTerminalFailure(preCtx, "inactive_bot")
		preCancel()
		return true
	}
	// Re-verify bot membership before invoking WakeBot (P1-12).
	okMember, merr := s.store.IsConversationMember(preCtx, conv.ID, bot.ID)
	if merr != nil {
		preCancel()
		handleTransientPreReadError("is_conversation_member", merr)
		return false
	}
	if !okMember {
		handleEarlyTerminalFailure(preCtx, "nonmember_bot")
		preCancel()
		return true
	}

	// R6 P1-1, R7 P1-4, R7 P1-5, R8 P1-8 & R14-P1-1/P1-2: Enforce company teardown/enrollment
	// fence BEFORE invoking WakeBot, capture exact (isCompany, intentEnr, intentGen), AND
	// atomically track active company wake execution in companyWakeWG so Unenroll drains it!
	isCompany := wi.EnrollmentID != ""
	intentEnr := wi.EnrollmentID
	var intentGen uint64
	if !isCompany {
		scope, convEnr, serr := s.store.GetConversationScope(preCtx, conv.ID)
		if serr != nil {
			preCancel()
			handleTransientPreReadError("get_conversation_scope", serr)
			return false
		}
		if scope == ScopeCompany {
			isCompany = true
			intentEnr = convEnr
		}
	}
	// All pre-driver lookups succeeded: reset per-bot retry backoff.
	s.resetWakeRetryBackoff(wi.BotMemberID)

	var doneCoWake func()
	var companyEpochCtx context.Context
	var companyWakeCtx context.Context
	if isCompany {
		s.mu.RLock()
		intentGen = s.companyGen
		s.mu.RUnlock()
		var gerr error
		doneCoWake, companyEpochCtx, companyWakeCtx, gerr = s.tryBeginCompanyWake(intentEnr, intentGen)
		if gerr != nil {
			var he *HostError
			if errors.As(gerr, &he) && he.Code == HostErrBusy {
				if !s.isClosing() && s.canWriteCompanyAck(intentEnr, intentGen) {
					s.releaseUndispatchedWakeClaim(preCtx, wi, claimLease, true, intentEnr, intentGen, true)
				}
			} else if !s.isClosing() {
				s.completeUndispatchedWakeClaim(preCtx, wi, claimLease, "failed", true, intentEnr, intentGen)
			}
			preCancel()
			return true
		}
		defer doneCoWake()
	} else if s.isClosing() {
		// R14-P1-1: Never perform an unguarded release write after Close() has begun;
		// RecoverStrandedWakeIntents on next start safely recovers pre-dispatch claims!
		preCancel()
		return false
	}
	preCancel()

	// makePostPersistCtx binds ALL post-driver ledger/SQLite operations to s.wakePersistCtx
	// (and companyWakeCtx for company wakes) — NEVER bare context.Background() (R13-P1-2).
	makePostPersistCtx := func(timeout time.Duration) (context.Context, context.CancelFunc) {
		pctx, pcancel := context.WithTimeout(s.wakePersistCtx, timeout)
		if isCompany && companyWakeCtx != nil {
			stopCW := context.AfterFunc(companyWakeCtx, pcancel)
			return pctx, func() {
				stopCW()
				pcancel()
			}
		}
		return pctx, pcancel
	}

	phase := PhasePickedUp
	receipt := Receipt{
		MessageID:   msg.ID,
		BotMemberID: bot.ID,
		Phase:       &phase,
		UpdatedAt:   FormatTimestamp(time.Now()),
	}
	detail := ""
	intentStatus := "done"
	dispatched := false
	var dispatchedAt time.Time

	if s.botWake != nil {
		// R12-P1-1 & R13-P1-3: Bind pre-dispatch flock/marker acquisition to s.closeCtx AND
		// companyEpochCtx so Close() or Unenroll unblocks contended flock immediately!
		s.mu.RLock()
		closeCtx := s.closeCtx
		closingNow := s.closing
		s.mu.RUnlock()
		if closingNow || closeCtx == nil {
			return false
		}
		if isCompany && !s.canDispatchCompanyWake(intentEnr, intentGen) {
			if s.canWriteCompanyAck(intentEnr, intentGen) {
				rctx, rcancel := makePostPersistCtx(persistTimeout)
				s.releaseUndispatchedWakeClaim(rctx, wi, claimLease, true, intentEnr, intentGen, true)
				rcancel()
			}
			return true
		}
		startCtx, startCancel := context.WithCancelCause(ctx)
		stopStartClose := context.AfterFunc(closeCtx, func() {
			startCancel(newClosingBusyError())
		})
		var stopStartEpoch func() bool
		if isCompany && companyEpochCtx != nil {
			stopStartEpoch = context.AfterFunc(companyEpochCtx, func() {
				startCancel(ErrStaleEnrollment)
			})
		}
		serr := s.store.RecordWakeDispatchStartCtx(startCtx, wi.ID, intentEnr, wi.Attempts, claimLease)
		startCause := context.Cause(startCtx)
		if stopStartEpoch != nil {
			stopStartEpoch()
		}
		stopStartClose()
		startCancel(nil)

		if serr != nil {
			if errors.Is(serr, errServiceClosing) || (errors.Is(serr, context.Canceled) && errors.Is(startCause, errServiceClosing)) || s.isClosing() {
				return false
			}
			isUnsafeOrConflict := errors.Is(serr, ErrUnsafeAckPath) || errors.Is(serr, ErrWakeDispatchConflict)
			isStaleCancelOnly := errors.Is(serr, ErrStaleEnrollment) || (errors.Is(serr, context.Canceled) && errors.Is(startCause, ErrStaleEnrollment))
			if isCompany && !isUnsafeOrConflict && (isStaleCancelOnly || errors.Is(startCause, ErrStaleEnrollment) || !s.canDispatchCompanyWake(intentEnr, intentGen)) {
				if s.canWriteCompanyAck(intentEnr, intentGen) {
					if isStaleCancelOnly {
						rctx, rcancel := makePostPersistCtx(persistTimeout)
						s.releaseUndispatchedWakeClaim(rctx, wi, claimLease, true, intentEnr, intentGen, true)
						rcancel()
					} else {
						// Non-cancellation marker-write error (e.g., dir sync failure after atomic
						// rename published our start marker) concurrent with stale-enrollment
						// teardown: recover only through exact marker matching + guarded release.
						s.cleanupStartMarkerAndReleaseClaim(persistTimeout, makePostPersistCtx, wi, claimLease, true, intentEnr, intentGen)
					}
				}
				return true
			}
			s.logger.Error("im wake: pre-dispatch marker refused before WakeBot, failing closed",
				"intent_id", wi.ID, "error", serr)
			off := DispatchOffline
			receipt.Phase = nil
			receipt.Dispatch = &off
			if errors.Is(serr, ErrWakeDispatchConflict) {
				detail = "conflicting or stale dispatch marker"
				intentStatus = "ambiguous"
			} else {
				detail = "wake ack ledger unavailable"
				intentStatus = "failed"
			}
		} else {
			// R12-P1-1, R13-P1-3, R14-P1-2 & R15-P1-2: Revalidate dispatch-specific admission
			// (including closing, unenrolling, clearingPending, and generation) immediately BEFORE
			// calling WakeBot! On denial, delete ONLY our exact start marker and release
			// undispatched company claims durably via unique claimLease.
			if s.isClosing() || (isCompany && !s.canDispatchCompanyWake(intentEnr, intentGen)) {
				if !s.isClosing() && isCompany && s.canWriteCompanyAck(intentEnr, intentGen) {
					s.cleanupStartMarkerAndReleaseClaim(persistTimeout, makePostPersistCtx, wi, claimLease, true, intentEnr, intentGen)
				} else {
					cleanCtx, cleanCancel := makePostPersistCtx(persistTimeout)
					_ = s.store.DeleteWakeDispatchStartMatchingCtx(cleanCtx, wi.ID, wi.Attempts, claimLease)
					cleanCancel()
				}
				return !s.isClosing()
			}
			// Build coalesced chronological message list bounded to s.wakeCoalesceMax latest messages
			// with immutable minute-level absolute timestamps and pa.channel.read guidance (Pillar 3).
			allMsgs := make([]Message, 0, len(batch.Coalesced))
			for _, ci := range batch.Coalesced {
				if ci.MessageID == msg.ID {
					allMsgs = append(allMsgs, *msg)
					continue
				}
				if cm, cmErr := s.store.GetMessage(ctx, ci.MessageID); cmErr == nil && cm != nil {
					allMsgs = append(allMsgs, *cm)
				}
			}
			if len(allMsgs) == 0 {
				allMsgs = []Message{*msg}
			}
			sort.SliceStable(allMsgs, func(i, j int) bool {
				return allMsgs[i].CreatedAt < allMsgs[j].CreatedAt
			})
			totalCount := len(allMsgs)
			truncatedCount := 0
			shownMsgs := allMsgs
			if s.wakeCoalesceMax > 0 && len(allMsgs) > s.wakeCoalesceMax {
				truncatedCount = len(allMsgs) - s.wakeCoalesceMax
				shownMsgs = allMsgs[truncatedCount:]
			}
			deliveredAt := s.now()
			latestMsg := shownMsgs[len(shownMsgs)-1]
			envelope := FormatWakeEnvelope(*conv, shownMsgs, totalCount, truncatedCount, deliveredAt)
			res, werr := s.botWake.WakeBot(ctx, BotWakeRequest{
				SelfMemberID:   s.ActiveSelfMemberID(),
				IntentID:       wi.ID,
				Attempt:        wi.Attempts,
				Conversation:   *conv,
				Message:        latestMsg,
				Messages:       shownMsgs,
				CoalescedCount: totalCount,
				TruncatedCount: truncatedCount,
				DeliveredAt:    deliveredAt,
				PromptEnvelope: envelope,
				BotMember:      *bot,
				LocalBotID:     wi.LocalBotID,
				IsRemote:       wi.IsRemote,
				HopCount:       wi.HopCount,
			})
			dispatched = true
			dispatchedAt = time.Now().UTC()
			if werr != nil {
				state, reason := wakeFailure(werr)
				receipt.Phase = nil
				receipt.Dispatch = &state
				detail = reason
				intentStatus = "failed"
			} else {
				if res.Phase != nil {
					receipt.Phase = res.Phase
				}
				receipt.Dispatch = res.Dispatch
				receipt.QueuePosition = res.QueuePosition
				detail = res.StatusDetail
			}
		}
	}

	meta := ReceiptMeta{
		MessageID:   msg.ID,
		BotMemberID: bot.ID,
		IsRemote:    wi.IsRemote,
		HopCount:    wi.HopCount,
	}
	convID := conv.ID

	// R8 P1-8 & R13-P1-2: Fence post-dispatch sidecar writes and finalization against shutdown,
	// company generation, and clearingPending so an old-generation company wake can NEVER write
	// a sidecar file after unenroll enters clearing/purge or block Close()/Unenroll!
	if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil {
		return false
	}
	if isCompany && !s.canWriteCompanyAck(intentEnr, intentGen) {
		cleanCtx, cleanCancel := makePostPersistCtx(persistTimeout)
		_ = s.store.DeleteWakeDispatchStartMatchingCtx(cleanCtx, wi.ID, wi.Attempts, claimLease)
		cleanCancel()
		return true
	}

	// R7 P1-2, R8 P1-3, R11-P1-3, R13-P1-2 & R15-P1-2: Persist a crash-durable fsynced sidecar
	// ack on disk IMMEDIATELY after WakeBot returns using a lifecycle-cancelable context and
	// this claim's unique claimLease!
	var ackDigest [32]byte
	var ackRecorded bool
	if dispatched {
		ackCtx, ackCancel := makePostPersistCtx(persistTimeout)
		var aerr error
		ackDigest, ackRecorded, aerr = s.store.RecordWakeDispatchAckWithDigestCtx(ackCtx, WakeDispatchAck{
			IntentID:       wi.ID,
			EnrollmentID:   intentEnr,
			ConversationID: convID,
			MessageID:      msg.ID,
			BotMemberID:    bot.ID,
			Attempt:        wi.Attempts,
			LeaseOwner:     claimLease,
			Status:         intentStatus,
			Dispatched:     true,
			DispatchedAt:   FormatTimestamp(dispatchedAt),
			Receipt:        receipt,
			StatusDetail:   detail,
			Meta:           meta,
		})
		ackCancel()
		if aerr != nil {
			s.logger.Error("im wake: failed to write durable sidecar ack (pre-dispatch marker retained)",
				"intent_id", wi.ID, "error", aerr)
		}
		// R13-P1-2: If Close() or company clearing canceled post-driver ack recording (e.g., while
		// blocked on cross-process OS flock), abort immediately with ZERO post-Close SQLite writes,
		// preserving the pre-dispatch marker on disk for safe restart recovery!
		if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil || (isCompany && !s.canWriteCompanyAck(intentEnr, intentGen)) {
			return false
		}
	}

	// R7 P1-4, R9-P1-8 & R12-P1-1: Atomically gate ALL post-finalize emissions (BOTH company
	// and local wakes, sync and async!) under postTxWG + closing guard so ZERO late WS frames
	// can ever emit after Service.Close() returns!
	emitPostFinalize := func(bctx context.Context, targetConvID string, saved Receipt) {
		if isCompany {
			donePostTx, gerr := s.tryEnterCompanyPostTx(intentEnr, intentGen)
			if gerr != nil {
				return
			}
			defer donePostTx()
		} else {
			donePostTx, gerr := s.tryEnterCloseGuardedPostTx()
			if gerr != nil {
				return
			}
			defer donePostTx()
		}
		if s.isHumanVisibleConversation(bctx, targetConvID) {
			s.broadcastReceipt(targetConvID, saved)
			if items, err := s.store.ListWorkingBar(bctx, s.ownerMemberIDs(), s.activeEnrollmentForReads(), ""); err == nil {
				s.broadcastWorkingBar(items)
			}
			s.broadcastChanged("receipt", targetConvID)
		}
	}

	cleanupAckAfterFinalize := func(cctx context.Context, fres WakeFinalizeResult) {
		if !dispatched {
			return
		}
		if fres.Persisted {
			if ackRecorded {
				_ = s.store.DeleteWakeDispatchAckWithDigestCtx(cctx, wi.ID, wi.Attempts, claimLease, ackDigest)
			} else {
				_ = s.store.DeleteWakeDispatchStartMatchingCtx(cctx, wi.ID, wi.Attempts, claimLease)
			}
		} else if fres.Superseded && ackRecorded {
			_ = s.store.DeleteWakeDispatchAckOnlyWithDigestCtx(cctx, wi.ID, wi.Attempts, claimLease, ackDigest)
		}
	}

	// Track in-flight finalization so concurrent RetryDispatch cannot race with attempt N (R7 P1-3).
	s.addInflightFinalizer(msg.ID, bot.ID)

	// R5 P1-1, R6 P1-2, R7 P1-3, R9-P1-8, R13-P1-2 & R15-P1-2: Start a fresh bounded
	// lifecycle-bound persistence context STRICTLY AFTER WakeBot returns (guarded inside
	// Store.withWriteTx and bound to exact unique claimLease).
	postCtx, postCancel := makePostPersistCtx(persistTimeout)
	postGuardCtx := withCompanyWriteGuard(postCtx, s.wakeFinalizeWriteGuard(isCompany, intentEnr, intentGen))
	fres, ferr := s.store.FinalizeWakeIntentStrictDetailed(
		postGuardCtx, wi.ID, wi.Attempts, claimLease, intentEnr, convID, intentStatus, dispatched, dispatchedAt, receipt, detail, meta,
	)
	if ferr == nil {
		s.removeInflightFinalizer(msg.ID, bot.ID)
		cleanupAckAfterFinalize(postCtx, fres)
		if fres.Persisted {
			targetConv := convID
			if fres.ResolvedConvID != "" {
				targetConv = fres.ResolvedConvID
			}
			emitPostFinalize(postCtx, targetConv, fres.Receipt)
		}
		postCancel()
		return true
	}
	postCancel()

	if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil || (isCompany && !s.canWriteCompanyAck(intentEnr, intentGen)) {
		s.removeInflightFinalizer(msg.ID, bot.ID)
		return false
	}

	s.logger.Warn("im wake: initial post-dispatch finalize failed, scheduling durable retry",
		"intent_id", wi.ID, "attempt", wi.Attempts, "status", intentStatus, "error", ferr)

	s.wakePersistWG.Add(1)
	go func() {
		defer s.wakePersistWG.Done()
		defer s.removeInflightFinalizer(msg.ID, bot.ID)
		backoff := 15 * time.Millisecond
		var cwDone <-chan struct{}
		if isCompany && companyWakeCtx != nil {
			cwDone = companyWakeCtx.Done()
		}
		for {
			if s.wakePersistClosed.Load() || s.wakePersistCtx.Err() != nil || (isCompany && !s.canWriteCompanyAck(intentEnr, intentGen)) {
				return
			}
			attemptTimeout := persistTimeout
			if attemptTimeout < 100*time.Millisecond {
				attemptTimeout = 100 * time.Millisecond
			}
			actx, acancel := makePostPersistCtx(attemptTimeout)
			aguardCtx := withCompanyWriteGuard(actx, s.wakeFinalizeWriteGuard(isCompany, intentEnr, intentGen))
			fresRetry, rerr := s.store.FinalizeWakeIntentStrictDetailed(
				aguardCtx, wi.ID, wi.Attempts, claimLease, intentEnr, convID, intentStatus, dispatched, dispatchedAt, receipt, detail, meta,
			)
			if rerr == nil {
				cleanupAckAfterFinalize(actx, fresRetry)
				if fresRetry.Persisted {
					targetConv := convID
					if fresRetry.ResolvedConvID != "" {
						targetConv = fresRetry.ResolvedConvID
					}
					emitPostFinalize(actx, targetConv, fresRetry.Receipt)
				}
				acancel()
				return
			}
			acancel()

			timer := time.NewTimer(backoff)
			select {
			case <-s.wakePersistCtx.Done():
				timer.Stop()
				return
			case <-cwDone:
				timer.Stop()
				return
			case <-timer.C:
			}
			if backoff < 50*time.Millisecond {
				backoff += time.Millisecond * 10
			}
		}
	}()
	return true
}

func (s *Service) drainAllPendingWakeIntents(ctx context.Context) {
	if s.isClosing() {
		return
	}
	s.flushDeferredWakeReleases(ctx)
	s.flushDeferredWakeCompletions(ctx)
	bots, err := s.store.ListPendingWakeBots(ctx)
	if err != nil {
		return
	}
	for _, botID := range bots {
		if ctx.Err() != nil || s.isClosing() {
			return
		}
		s.drainBotFIFO(ctx, botID)
	}
}

// EditMessage edits an owner's own message in a local conversation. For company-scoped
// conversations, Gian-IM v0.1 has no message edit endpoint, so EditMessage explicitly
// returns 501 UNSUPPORTED instead of silently modifying local SQLite only (P2-2).
func (s *Service) EditMessage(ctx context.Context, conversationID, messageID, body string) (Message, error) {
	if !ValidateEntityID(conversationID) || !ValidateEntityID(messageID) {
		return Message{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := ValidateMessageBody(body); err != nil {
		return Message{}, err
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return Message{}, err
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return Message{}, err
	}
	existing, err := s.store.GetMessage(ctx, messageID)
	if err != nil || existing == nil || existing.ConversationID != conversationID {
		return Message{}, NewHostError(HostErrNotFound, err)
	}
	owners := s.ownerMemberIDs()
	isMine := false
	for _, oid := range owners {
		if existing.SenderMemberID == oid {
			isMine = true
			break
		}
	}
	if !isMine {
		return Message{}, NewHostError(HostErrLocalOnly, errors.New("can only edit own messages"))
	}
	// P2-2 + Pillar 1: For company conversations, allow offline editing while the message is
	// still pending_sync in the local outbox (atomically updating both local message and pending
	// outbox payload), while explicitly returning 501 UNSUPPORTED once already synced to cloud!
	if scope, _, _ := s.store.GetConversationScope(ctx, conversationID); scope == ScopeCompany {
		_, _, guardCtx, enterPostTx, syncErr := s.guardCompanyMutation(ctx, conversationID)
		if syncErr != nil {
			return Message{}, syncErr
		}
		updated, editedPending, uerr := s.store.UpdatePendingMessageBodyAndOutbox(guardCtx, conversationID, existing.ID, body)
		if uerr != nil {
			return Message{}, preserveHostError(uerr, HostErrUnavailable)
		}
		if !editedPending {
			return Message{}, NewHostError(HostErrUnsupported, errors.New("company IM v0.1 does not support remote message editing"))
		}
		if enterPostTx != nil {
			donePostTx, gerr := enterPostTx()
			if gerr != nil {
				return Message{}, gerr
			}
			defer donePostTx()
		}
		s.broadcastMessageUpdated(updated)
		s.broadcastChanged("message", conversationID)
		return updated, nil
	}
	updated, err := s.store.UpdateMessageBody(withCompanyWriteGuard(ctx, s.closingWriteGuard()), conversationID, existing.ID, body)
	if err != nil {
		return Message{}, preserveHostError(err, HostErrUnavailable)
	}
	s.broadcastMessageUpdated(updated)
	s.broadcastChanged("message", conversationID)
	return updated, nil
}

func (s *Service) GetReactions(ctx context.Context, conversationID, messageID string) ([]Reaction, error) {
	if !ValidateEntityID(conversationID) || !ValidateEntityID(messageID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	return s.store.GetReactions(ctx, conversationID, messageID)
}

func (s *Service) ToggleReaction(ctx context.Context, conversationID, messageID, emoji string, on bool) ([]Reaction, error) {
	if !ValidateEntityID(conversationID) || !ValidateEntityID(messageID) || strings.TrimSpace(emoji) == "" || len(emoji) > 32 {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	canSync, enrollmentID, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	var outbox *OutboxItem
	if canSync {
		emoji = strings.TrimSpace(emoji)
		payload, _ := json.Marshal(outboxToggleReactionPayload{ConversationID: conversationID, MessageID: messageID, Emoji: emoji, On: on})
		outbox = &OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrollmentID,
			IdempotencyKey: fmt.Sprintf("reaction:%s:%s:%s:%s:%t", enrollmentID, conversationID, messageID, emoji, on),
			Operation:      OutboxOpToggleReaction,
			ConversationID: conversationID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		}
	}
	list, err := s.store.ToggleReactionWithOutbox(guardCtx, conversationID, messageID, s.ActiveSelfMemberID(), strings.TrimSpace(emoji), on, outbox)
	if err != nil {
		return nil, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return nil, gerr
		}
		defer donePostTx()
	}
	if outbox != nil {
		s.outbox.Trigger()
	}
	s.broadcastReaction(conversationID, messageID, list)
	s.broadcastChanged("reaction", conversationID)
	return list, nil
}

func (s *Service) PinMessage(ctx context.Context, conversationID, messageID string) ([]PinRecord, error) {
	if s.isClosing() {
		return nil, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if !ValidateEntityID(conversationID) || !ValidateEntityID(messageID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	_, _, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	if err := s.store.PinMessage(guardCtx, conversationID, messageID, s.ActiveSelfMemberID()); err != nil {
		return nil, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return nil, gerr
		}
		defer donePostTx()
	}
	s.broadcastChanged("pin", conversationID)
	return s.store.ListPinnedMessages(ctx, conversationID)
}

func (s *Service) UnpinMessage(ctx context.Context, conversationID, messageID string) ([]PinRecord, error) {
	if s.isClosing() {
		return nil, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if !ValidateEntityID(conversationID) || !ValidateEntityID(messageID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	_, _, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	if err := s.store.UnpinMessage(guardCtx, conversationID, messageID); err != nil {
		return nil, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return nil, gerr
		}
		defer donePostTx()
	}
	s.broadcastChanged("pin", conversationID)
	return s.store.ListPinnedMessages(ctx, conversationID)
}

func (s *Service) ListPinnedMessages(ctx context.Context, conversationID string) ([]PinRecord, error) {
	if !ValidateEntityID(conversationID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	return s.store.ListPinnedMessages(ctx, conversationID)
}

func (s *Service) MarkRead(ctx context.Context, conversationID, lastReadMessageID string) (ReadResponse, error) {
	if !ValidateEntityID(conversationID) || !validReadID(lastReadMessageID) {
		return ReadResponse{}, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return ReadResponse{}, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil || conv == nil {
		return ReadResponse{}, NewHostError(HostErrNotFound, err)
	}
	if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
		return ReadResponse{}, err
	}
	msg, err := s.store.GetMessage(ctx, lastReadMessageID)
	if err != nil || msg == nil || msg.ConversationID != conv.ID {
		return ReadResponse{}, NewHostError(HostErrNotFound, errors.New("last_read_message_id not in conversation"))
	}

	selfID := s.ActiveSelfMemberID()
	now := FormatTimestamp(time.Now())
	mid := msg.ID

	var outbox *OutboxItem
	canSync, enrID, guardCtx, enterPostTx, syncErr := s.guardCompanyMutation(ctx, conv.ID)
	if syncErr != nil {
		return ReadResponse{}, syncErr
	}
	if canSync {
		payload, _ := json.Marshal(outboxMarkReadPayload{
			ConversationID:    conv.ID,
			LastReadMessageID: msg.ID,
		})
		outbox = &OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrID,
			IdempotencyKey: fmt.Sprintf("read:%s:%s:%s:%s", enrID, conv.ID, selfID, msg.ID),
			Operation:      OutboxOpMarkRead,
			ConversationID: conv.ID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		}
	}

	var mirrorIDs []string
	if !canSync && s.localOwner.ID != "" && s.localOwner.ID != selfID {
		mirrorIDs = []string{s.localOwner.ID}
	}
	rc, err := s.store.markReadWithOutbox(guardCtx, ReadCursor{
		ConversationID:    conv.ID,
		MemberID:          selfID,
		LastReadMessageID: &mid,
		LastReadAt:        &now,
		UpdatedAt:         now,
	}, outbox, s.attentionOwnerIDs(), mirrorIDs)
	if err != nil {
		return ReadResponse{}, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return ReadResponse{}, gerr
		}
		defer donePostTx()
	}
	if outbox != nil {
		s.outbox.Trigger()
	}

	s.broadcastRead(rc)
	s.broadcastChanged("read", conv.ID)
	return ReadResponse{ReadCursor: rc}, nil
}

// --- PR #25 Receipts & Working Bar ---

func (s *Service) ListReceipts(ctx context.Context, conversationID string) ([]Receipt, error) {
	if !ValidateEntityID(conversationID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	return s.store.ListReceiptsForConversation(ctx, conversationID)
}

// UpdateReceipt validates that receipt.MessageID actually belongs to conversationID
// and that receipt.BotMemberID is an active bot member of conversationID
// (rejecting conversation mismatches, hidden-room leaks, non-bot/inactive members,
// and company teardown races BEFORE writing or broadcasting; R4 P0-1, R5 P2-1).
func (s *Service) UpdateReceipt(ctx context.Context, conversationID string, receipt Receipt, statusDetail string) (Receipt, error) {
	if s.isClosing() {
		return Receipt{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if !ValidateEntityID(conversationID) || !ValidateEntityID(receipt.MessageID) || !ValidateEntityID(receipt.BotMemberID) {
		return Receipt{}, NewHostError(HostErrInvalidArgument, errors.New("invalid conversation, message, or bot id"))
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil {
		return Receipt{}, NewHostError(HostErrUnavailable, err)
	}
	if conv == nil {
		return Receipt{}, NewHostError(HostErrNotFound, errors.New("conversation not found"))
	}
	_, _, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, conv.ID)
	if err != nil {
		return Receipt{}, err
	}
	msg, err := s.store.GetMessage(ctx, receipt.MessageID)
	if err != nil {
		return Receipt{}, NewHostError(HostErrUnavailable, err)
	}
	if msg == nil || msg.ConversationID != conv.ID {
		return Receipt{}, NewHostError(HostErrNotFound, errors.New("message does not belong to conversation"))
	}
	bot, err := s.store.GetMember(ctx, receipt.BotMemberID)
	if err != nil {
		return Receipt{}, NewHostError(HostErrUnavailable, err)
	}
	if bot == nil || bot.Kind != MemberKindBot || bot.Status != MemberStatusActive {
		return Receipt{}, NewHostError(HostErrInvalidArgument, errors.New("receipt bot_member_id must be an active bot member"))
	}
	if ok, _ := s.store.IsConversationMember(ctx, conv.ID, bot.ID); !ok {
		return Receipt{}, NewHostError(HostErrNotFound, errors.New("bot is not a conversation member"))
	}
	receipt.MessageID = msg.ID
	receipt.BotMemberID = bot.ID

	saved, err := s.store.UpsertReceipt(guardCtx, receipt, statusDetail)
	if err != nil {
		return Receipt{}, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return Receipt{}, gerr
		}
		defer donePostTx()
	}
	if s.isHumanVisibleConversation(ctx, conv.ID) {
		s.broadcastReceipt(conv.ID, saved)
		if items, err := s.store.ListWorkingBar(ctx, s.ownerMemberIDs(), s.activeEnrollmentForReads(), ""); err == nil {
			s.broadcastWorkingBar(items)
		}
		s.broadcastChanged("receipt", conv.ID)
	}
	return saved, nil
}

// RetryDispatch retries a failed or offline bot dispatch receipt through the per-bot FIFO,
// preserving exact IsRemote and HopCount provenance from im_receipt_meta (P1-12)
// and enforcing write-boundary + pre-dispatch company teardown fencing (R5 P1-2, R6 P1-1).
func (s *Service) RetryDispatch(ctx context.Context, conversationID, messageID, botMemberID string) ([]Receipt, error) {
	if !ValidateEntityID(conversationID) || !ValidateEntityID(messageID) || !ValidateEntityID(botMemberID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil || conv == nil {
		return nil, NewHostError(HostErrNotFound, err)
	}
	if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
		return nil, err
	}
	_, enrID, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, conv.ID)
	if err != nil {
		return nil, err
	}
	msg, err := s.store.GetMessage(ctx, messageID)
	if err != nil || msg == nil || msg.ConversationID != conv.ID {
		return nil, NewHostError(HostErrNotFound, nil)
	}
	bot, err := s.store.GetMember(ctx, botMemberID)
	if err != nil || bot == nil || bot.Kind != MemberKindBot || bot.Status != MemberStatusActive {
		return nil, NewHostError(HostErrNotFound, nil)
	}
	if ok, _ := s.store.IsConversationMember(ctx, conv.ID, bot.ID); !ok {
		return nil, NewHostError(HostErrNotFound, errors.New("bot is not a conversation member"))
	}
	existing, err := s.store.GetReceipt(ctx, msg.ID, bot.ID)
	if err != nil || existing == nil {
		return nil, NewHostError(HostErrNotFound, nil)
	}
	if existing.Dispatch == nil || (*existing.Dispatch != DispatchOffline && *existing.Dispatch != DispatchFailed) {
		return nil, NewHostError(HostErrInvalidArgument, errors.New("only failed or offline dispatch receipts can be retried"))
	}
	// R7 P1-3: Reject concurrent retry admission while an earlier attempt is still finalizing!
	if s.hasInflightFinalizer(msg.ID, bot.ID) {
		return nil, NewHostError(HostErrBusy, errors.New("wake intent is already awaiting finalization"))
	}

	// Preserve original IsRemote / HopCount provenance from im_receipt_meta (P1-12)!
	meta, err := s.store.GetReceiptMeta(ctx, msg.ID, bot.ID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	// If no explicit meta row existed, infer IsRemote from conversation scope.
	if !meta.IsRemote {
		if scope, _, _ := s.store.GetConversationScope(ctx, conv.ID); scope == ScopeCompany {
			meta.IsRemote = true
		}
	}

	if bot.IsLocal {
		lbid := bot.LocalBotID
		if lbid == "" && strings.HasPrefix(bot.ID, "bot_") {
			lbid = strings.TrimPrefix(bot.ID, "bot_")
		}
		// R2-14, R6 P1-1 & R7 P1-3: Persist retry state inside write-guarded tx & enforce
		// original expires_at TTL (rejecting if already claimed/pending)!
		if _, rerr := s.store.RequeueWakeIntentForRetry(guardCtx, msg.ID, bot.ID, conv.ID, lbid, enrID, meta.IsRemote, meta.HopCount, time.Now().UTC()); rerr != nil {
			return nil, preserveHostError(rerr, HostErrUnavailable)
		}
		if enterPostTx != nil {
			donePostTx, gerr := enterPostTx()
			if gerr != nil {
				return nil, gerr
			}
			defer donePostTx()
		}
		s.drainBotFIFO(guardCtx, bot.ID)
	} else {
		q := DispatchQueued
		pos := 1
		if _, err := s.UpdateReceipt(guardCtx, conv.ID, Receipt{
			MessageID:     msg.ID,
			BotMemberID:   bot.ID,
			Dispatch:      &q,
			QueuePosition: &pos,
			UpdatedAt:     FormatTimestamp(time.Now()),
		}, ""); err != nil {
			return nil, preserveHostError(err, HostErrUnavailable)
		}
	}
	return s.store.ListReceiptsForConversation(ctx, conv.ID)
}

func (s *Service) ListWorkingBar(ctx context.Context, conversationID string) ([]WorkingBarItem, error) {
	if conversationID != "" && !ValidateEntityID(conversationID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if conversationID != "" {
		if err := s.checkConversationAccess(ctx, conversationID); err != nil {
			return nil, err
		}
	}
	return s.store.ListWorkingBar(ctx, s.ownerMemberIDs(), s.activeEnrollmentForReads(), conversationID)
}

// --- PR #22/#23 Home ---

func (s *Service) ListHome(ctx context.Context) ([]HomeItem, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	return s.store.ListHomeItems(ctx, s.ownerMemberIDs())
}

func (s *Service) ListFollowedThreads(ctx context.Context) ([]FollowedThreadRecord, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	return s.store.listFollowedThreadRecords(ctx, s.ownerMemberIDs(), s.activeEnrollmentForReads())
}

func (s *Service) GetFollowedThread(ctx context.Context, rootID string) (*FollowedThreadRecord, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	return s.store.followedThreadRecord(ctx, rootID, s.ownerMemberIDs())
}

func (s *Service) SetHomeDone(ctx context.Context, itemID string, done bool) ([]HomeItem, error) {
	if !ValidateEntityID(itemID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	canonicalItemID, convID, err := s.store.ResolveHomeItem(ctx, itemID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	if convID == "" || canonicalItemID == "" {
		return nil, NewHostError(HostErrNotFound, errors.New("home item not found"))
	}
	if err := s.checkConversationAccess(ctx, convID); err != nil {
		return nil, err
	}
	_, _, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, convID)
	if err != nil {
		return nil, err
	}
	if err := s.store.SetHomeDone(guardCtx, canonicalItemID, done); err != nil {
		return nil, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return nil, gerr
		}
		defer donePostTx()
	}
	items, err := s.store.ListHomeItems(ctx, s.ownerMemberIDs())
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	s.broadcastHome(items)
	s.broadcastChanged("home", convID)
	return items, nil
}

// --- PR #26 Later, Drafts, Merged Forward ---

func (s *Service) ListLater(ctx context.Context) ([]LaterItem, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	return s.store.ListLaterItems(ctx, s.ownerMemberIDs())
}

func (s *Service) SetLater(ctx context.Context, conversationID, messageID string, saved bool) ([]LaterItem, error) {
	if !ValidateEntityID(conversationID) || !ValidateEntityID(messageID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	_, _, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	if err := s.store.SetLater(guardCtx, conversationID, messageID, saved); err != nil {
		return nil, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return nil, gerr
		}
		defer donePostTx()
	}
	items, err := s.store.ListLaterItems(ctx, s.ownerMemberIDs())
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	s.broadcastLater(items)
	s.broadcastChanged("later", conversationID)
	return items, nil
}

func (s *Service) SetLaterDone(ctx context.Context, itemID string, done bool) ([]LaterItem, error) {
	if !ValidateEntityID(itemID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	canonicalItemID, convID, err := s.store.ResolveLaterItem(ctx, itemID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	if convID == "" || canonicalItemID == "" {
		return nil, NewHostError(HostErrNotFound, errors.New("later item not found"))
	}
	if err := s.checkConversationAccess(ctx, convID); err != nil {
		return nil, err
	}
	_, _, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, convID)
	if err != nil {
		return nil, err
	}
	if err := s.store.SetLaterDone(guardCtx, canonicalItemID, done); err != nil {
		return nil, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return nil, gerr
		}
		defer donePostTx()
	}
	items, err := s.store.ListLaterItems(ctx, s.ownerMemberIDs())
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	s.broadcastLater(items)
	s.broadcastChanged("later", convID)
	return items, nil
}

func (s *Service) ListDrafts(ctx context.Context) ([]Draft, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	return s.store.ListDrafts(ctx, s.ownerMemberIDs())
}

func (s *Service) SaveDraft(ctx context.Context, conversationID string, rootID *string, body string) ([]Draft, error) {
	if !ValidateEntityID(conversationID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if rootID != nil && *rootID != "" && !ValidateEntityID(*rootID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	if len(body) > MaxMessageBodyBytes {
		return nil, NewHostError(HostErrInvalidArgument, errors.New("draft exceeds max message length"))
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	_, _, guardCtx, enterPostTx, err := s.guardCompanyMutation(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	var normalizedRoot *string
	if rootID != nil && strings.TrimSpace(*rootID) != "" {
		rootMsg, err := s.store.GetMessage(ctx, strings.TrimSpace(*rootID))
		if err != nil {
			return nil, NewHostError(HostErrUnavailable, err)
		}
		if rootMsg == nil || rootMsg.ConversationID != conversationID {
			return nil, NewHostError(HostErrNotFound, errors.New("thread root not found in conversation"))
		}
		if rootMsg.RootID != nil && *rootMsg.RootID != "" {
			return nil, NewHostError(HostErrInvalidArgument, errors.New("draft root_id must reference a top-level message"))
		}
		rid := rootMsg.ID
		normalizedRoot = &rid
	}
	if err := s.store.SaveDraft(guardCtx, conversationID, normalizedRoot, body); err != nil {
		return nil, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return nil, gerr
		}
		defer donePostTx()
	}
	drafts, err := s.store.ListDrafts(ctx, s.ownerMemberIDs())
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	s.broadcastDrafts(drafts)
	s.broadcastChanged("drafts", conversationID)
	return drafts, nil
}

// ForwardMessages creates a merged forward message carrying a ForwardCard (<=50 messages).
// When targeting a company-scoped room, the full merged transcript (note + all selected
// messages) is formatted into the wire body so ZERO selected messages are silently dropped
// over Gian-IM v0.1, while rejecting if the formatted payload exceeds MaxMessageBodyBytes (P2-2).
func (s *Service) ForwardMessages(ctx context.Context, input ForwardInput) (SendResult, error) {
	if !ValidateEntityID(input.SourceConversationID) || !ValidateEntityID(input.DestinationConversationID) {
		return SendResult{}, NewHostError(HostErrInvalidArgument, nil)
	}
	ids := DedupStrings(input.MessageIDs)
	if len(ids) == 0 || len(ids) > MaxForwardMessages {
		return SendResult{}, NewHostError(HostErrInvalidArgument, errors.New("message_ids must have 1..50 items"))
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return SendResult{}, err
	}

	src, err := s.store.GetConversation(ctx, input.SourceConversationID)
	if err != nil || src == nil {
		return SendResult{}, NewHostError(HostErrNotFound, nil)
	}
	dst, err := s.store.GetConversation(ctx, input.DestinationConversationID)
	if err != nil || dst == nil {
		return SendResult{}, NewHostError(HostErrNotFound, nil)
	}
	if err := s.checkConversationAccess(ctx, src.ID); err != nil {
		return SendResult{}, err
	}
	if err := s.checkConversationAccess(ctx, dst.ID); err != nil {
		return SendResult{}, err
	}

	// P0-2 / P1-10: Never leak private local messages into a company room silently if caller
	// is forwarding from a local room? Allowed explicitly by user action, and full text is included.
	picked := make([]ForwardCardMessage, 0, len(ids))
	for _, mid := range ids {
		m, err := s.store.GetMessage(ctx, mid)
		if err != nil || m == nil || m.ConversationID != src.ID {
			return SendResult{}, NewHostError(HostErrInvalidArgument, fmt.Errorf("source message %q not found", mid))
		}
		picked = append(picked, ForwardCardMessage{
			SenderMemberID: m.SenderMemberID,
			Body:           m.Body,
			CreatedAt:      m.CreatedAt,
		})
	}
	sort.SliceStable(picked, func(i, j int) bool {
		return picked[i].CreatedAt < picked[j].CreatedAt
	})

	selfID := s.ActiveSelfMemberID()
	sourceTitle := "a DM"
	if src.Kind == ConversationKindChannel && src.Name != nil && *src.Name != "" {
		sourceTitle = "#" + *src.Name
	} else {
		for _, mid := range src.MemberIDs {
			if mid != selfID && mid != s.localOwner.ID {
				if peer, err := s.store.GetMember(ctx, mid); err == nil && peer != nil {
					sourceTitle = peer.DisplayName
					break
				}
			}
		}
	}

	note := "Forwarded"
	if input.Note != nil && strings.TrimSpace(*input.Note) != "" {
		note = strings.TrimSpace(*input.Note)
	}
	if err := ValidateMessageBody(note); err != nil {
		return SendResult{}, err
	}

	canSync, enrID, guardCtx, enterPostTx, syncErr := s.guardCompanyMutation(ctx, dst.ID)
	if syncErr != nil {
		return SendResult{}, syncErr
	}
	wireBody := note
	if canSync {
		wireBody = formatCompanyForwardBody(note, sourceTitle, picked)
		if len(wireBody) > MaxMessageBodyBytes {
			return SendResult{}, NewHostError(HostErrInvalidArgument, errors.New("merged forward exceeds 32768 byte company message limit"))
		}
	}

	senderID := selfID
	isHumanSender := true
	if input.AsBotID != nil && strings.TrimSpace(*input.AsBotID) != "" {
		senderID = strings.TrimSpace(*input.AsBotID)
		isHumanSender = false
		if joined, memberErr := s.store.IsConversationMember(ctx, dst.ID, senderID); memberErr != nil || !joined {
			return SendResult{}, NewHostError(HostErrNotFound, errors.New("bot sender is not a destination conversation member"))
		}
	}
	if input.AsBotID == nil {
		if dstScope, _, _ := s.store.GetConversationScope(ctx, dst.ID); dstScope == ScopeLocal {
			if ok, _ := s.store.IsConversationMember(ctx, dst.ID, s.localOwner.ID); ok {
				if okSelf, _ := s.store.IsConversationMember(ctx, dst.ID, senderID); !okSelf {
					senderID = s.localOwner.ID
				}
			}
		}
	}

	members, err := s.ListChannelMembers(ctx, dst.ID)
	if err != nil {
		return SendResult{}, err
	}
	mentions := ResolveChannelMentions(note, nil, members)

	clientMsgID := newPrefixedID("cmsg")
	syncState := SyncStateLocalOnly
	delivery := DeliverySent
	var outboxItems []OutboxItem
	msgID := newPrefixedID("msg")
	if canSync {
		syncState = SyncStatePendingSync
		delivery = DeliveryPending
		payload, _ := json.Marshal(outboxSendMessagePayload{
			LocalMessageID: msgID,
			ConversationID: dst.ID,
			ClientMsgID:    clientMsgID,
			Body:           wireBody,
			Mentions:       mentions,
			AsBotID:        input.AsBotID,
		})
		outboxItems = append(outboxItems, OutboxItem{
			ID:             newPrefixedID("obx"),
			EnrollmentID:   enrID,
			IdempotencyKey: fmt.Sprintf("msg:%s:%s:%s:%s", enrID, dst.ID, senderID, clientMsgID),
			Operation:      OutboxOpSendMessage,
			ConversationID: dst.ID,
			PayloadJSON:    string(payload),
			Status:         "pending",
		})
	}

	fwdCard := &ForwardCard{
		SourceConversationID: src.ID,
		SourceTitle:          sourceTitle,
		Messages:             picked,
	}
	now := s.now()
	batchRes, err := s.store.CommitMessageBatch(guardCtx, MessageBatchCommit{
		Primary: Message{
			ID:             msgID,
			ConversationID: dst.ID,
			SenderMemberID: senderID,
			ClientMsgID:    clientMsgID,
			Body:           wireBody,
			Mentions:       mentions,
			CreatedAt:      FormatTimestamp(now),
			SyncState:      syncState,
			Forward:        fwdCard,
		},
		RequestHash:      computeSendRequestHash(wireBody, nil, mentions, false, fwdCard),
		EnrollmentID:     enrID,
		OutboxItems:      outboxItems,
		IsHumanSender:    isHumanSender,
		BotHopCap:        s.botHopCap,
		EvaluateBotWakes: true,
		WakeExpiresAt:    now.Add(s.wakeMaxLookback),
		WakeMaxLookback:  s.wakeMaxLookback,
		Now:              now,
		SenderDeviceID:   s.LocalMachineID(),
		LocalMachines:    s.localMachineIDSet(),
		HopConvID:        dst.ID,
	})
	if err != nil {
		return SendResult{}, preserveHostError(err, HostErrUnavailable)
	}
	if enterPostTx != nil {
		donePostTx, gerr := enterPostTx()
		if gerr != nil {
			return SendResult{}, gerr
		}
		defer donePostTx()
	}
	stored := batchRes.Primary
	if len(outboxItems) > 0 {
		s.outbox.Trigger()
	}

	s.broadcastMessage(stored, delivery)
	s.broadcastChanged("message", dst.ID)
	if len(batchRes.WakeIntents) > 0 {
		s.broadcastChanged("receipt", dst.ID)
		s.drainWakeIntentsForBots(ctx, batchRes.WakeIntents)
	}
	return SendResult{Message: stored, Delivery: delivery}, nil
}

func formatCompanyForwardBody(note, sourceTitle string, msgs []ForwardCardMessage) string {
	var b strings.Builder
	b.WriteString(note)
	b.WriteString("\n\n--- Forwarded from ")
	b.WriteString(sourceTitle)
	b.WriteString(" ---\n")
	for _, m := range msgs {
		b.WriteString("[")
		b.WriteString(m.CreatedAt)
		b.WriteString("] ")
		b.WriteString(m.SenderMemberID)
		b.WriteString(": ")
		b.WriteString(m.Body)
		b.WriteString("\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

// --- Remote Sync & Ordered REST Event Catch-Up (P1-1, P1-3, P1-12) ---

// PullRemoteState fetches remote members and conversations and merges them into local SQLite
// using local<->remote ID resolution (P1-3), tracked by remoteWG & transactional enrollment
// guards so suspended directory pulls can NEVER leak across enrollment switches (R2-02).
func (s *Service) PullRemoteState(ctx context.Context) error {
	opCtx, enrID, selfMember, selfDevice, done, err := s.trackRemoteOp(ctx)
	if err != nil {
		var he *HostError
		if errors.As(err, &he) && (he.Code == HostErrNotEnrolled || he.Code == HostErrDisabled || he.Code == HostErrUnavailable) {
			return nil
		}
		return err
	}
	defer done()

	members, err := s.client.ListMembers(opCtx, ListMembersFilter{})
	if err != nil {
		if nerr := s.normalizeClosingCancel(ctx, opCtx, err); nerr != err {
			return nerr
		}
		if se, ok := AsServerError(err); ok && se.Code.IsAuthTerminal() {
			_ = s.markAuthFailed(opCtx, err)
		}
		return err
	}
	for _, wm := range members {
		if wm.ID == selfMember && wm.Kind == MemberKindHuman {
			if profileErr := s.applyRemoteProfile(opCtx, wm); profileErr != nil && !isRemoteEndpointUnsupported(profileErr) {
				s.logger.Warn("im profile sync failed", "error", profileErr)
			}
		}
		if opCtx.Err() != nil {
			if nerr := s.normalizeClosingCancel(ctx, opCtx, opCtx.Err()); nerr != opCtx.Err() {
				return nerr
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return ErrStaleEnrollment
		}
		if s.currentEnrollmentID() != enrID {
			return ErrStaleEnrollment
		}
		m := wireMemberToDomain(wm, selfDevice, selfMember)
		scope := ScopeCompany
		if m.IsLocal && m.Kind == MemberKindBot {
			scope = ScopeLocal
		}
		if err := s.store.UpsertMemberScoped(opCtx, m, scope, enrID); err != nil {
			return s.normalizeClosingCancel(ctx, opCtx, err)
		}
		if policy := parseBotDMPolicyFromMetadata(wm, s.store.ResolveLocalID(opCtx, "member", wm.ID)); policy != nil && !m.IsLocal {
			_, _ = s.store.UpsertBotDMPolicy(opCtx, *policy)
		}
	}

	convs, err := s.client.ListConversations(opCtx)
	if err != nil {
		return s.normalizeClosingCancel(ctx, opCtx, err)
	}
	for _, summary := range convs {
		if opCtx.Err() != nil {
			if nerr := s.normalizeClosingCancel(ctx, opCtx, opCtx.Err()); nerr != opCtx.Err() {
				return nerr
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return ErrStaleEnrollment
		}
		if s.currentEnrollmentID() != enrID {
			return ErrStaleEnrollment
		}
		conv := wireConvToDomain(summary.Conversation)
		if err := s.store.UpsertConversationScoped(opCtx, conv, summary.Conversation.CreatedByMemberID, ScopeCompany, enrID); err != nil {
			return s.normalizeClosingCancel(ctx, opCtx, err)
		}
		if summary.ReadCursor != nil {
			rc := wireReadCursorToDomain(*summary.ReadCursor)
			rc.ConversationID = s.store.ResolveLocalID(opCtx, "conversation", rc.ConversationID)
			rc.MemberID = s.store.ResolveLocalID(opCtx, "member", rc.MemberID)
			_, _ = s.store.UpsertReadCursor(opCtx, rc)
		}
	}
	if donePostTx, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
		defer donePostTx()
		s.broadcastChanged("sync", "")
	}
	return nil
}

// SyncEvents performs serialized ordered REST GET /v1/events?after_seq=... catch-up pages,
// validating strict seq monotonicity and pagination progress (R2-04), fail-closed receipt
// encryption (R2-05), authoritative conversation metadata (R2-03), and committing each event
// atomically in ONE SQLite transaction BEFORE releasing bot wakes (P1-1 / PR #17).
func (s *Service) SyncEvents(parentCtx context.Context) (uint64, error) {
	if s.isClosing() {
		return 0, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	select {
	case s.syncSem <- struct{}{}:
		defer func() { <-s.syncSem }()
	case <-parentCtx.Done():
		return 0, parentCtx.Err()
	}

	opCtx, enrID, selfMember, selfDevice, done, err := s.trackRemoteOp(parentCtx)
	if err != nil {
		if s.isClosing() {
			return 0, err
		}
		return 0, nil
	}
	defer done()

	// R12-P2-2: Use WithCancelCause so Service.Close() propagates errServiceClosing through
	// syncCancel (returning 409 IM_BUSY while preserving caller-first cancellation)!
	ctx, cancel := context.WithCancelCause(opCtx)
	s.mu.Lock()
	s.syncCancel = cancel
	s.mu.Unlock()
	defer func() {
		cancel(nil)
		s.mu.Lock()
		s.syncCancel = nil
		s.mu.Unlock()
	}()

	acc, err := s.store.GetAccount(ctx)
	if err != nil || acc == nil {
		return 0, s.normalizeClosingCancel(parentCtx, ctx, err)
	}
	cursor := acc.LastEventSeq
	var pendingWakes []WakeIntent
	defer func() {
		if len(pendingWakes) > 0 && !s.isClosing() && s.currentEnrollmentID() == enrID {
			if donePostTx, gerr := s.tryEnterCompanyPostTx(enrID, 0); gerr == nil {
				defer donePostTx()
				s.drainWakeIntentsForBots(ctx, pendingWakes)
			}
		}
	}()

	for {
		curEnr := s.currentEnrollmentID()
		if ctx.Err() != nil {
			if nerr := s.normalizeClosingCancel(parentCtx, ctx, ctx.Err()); nerr != ctx.Err() {
				return cursor, nerr
			}
			if parentCtx.Err() != nil {
				return cursor, parentCtx.Err()
			}
			return cursor, ErrStaleEnrollment
		}
		if curEnr != enrID {
			return cursor, ErrStaleEnrollment
		}

		page, err := s.client.ListEvents(ctx, cursor, MaxEventsPageLimit)
		if err != nil {
			if nerr := s.normalizeClosingCancel(parentCtx, ctx, err); nerr != err {
				return cursor, nerr
			}
			if se, ok := AsServerError(err); ok && se.Code.IsAuthTerminal() {
				_ = s.markAuthFailed(ctx, err)
			}
			return cursor, err
		}
		prev := cursor

		// R2-04, R3 P1-2 & R4 P1-2: Strictly validate monotonic event sequences AND exact
		// Gian-IM server cursor contract (mysql.go:1589) BEFORE committing ANY receipt or cursor!
		lastSeq := cursor
		for _, ev := range page.Events {
			if ev.Seq == 0 || ev.Seq <= lastSeq {
				return cursor, fmt.Errorf("im sync: non-monotonic event seq %d after %d", ev.Seq, lastSeq)
			}
			lastSeq = ev.Seq
		}
		if len(page.Events) > 0 {
			// Per Gian-IM contract, non-empty pages MUST set next_seq == events[len-1].Seq.
			if page.NextSeq != lastSeq {
				return cursor, fmt.Errorf("im sync: contradictory next_seq %d for non-empty page ending at seq %d", page.NextSeq, lastSeq)
			}
			if page.LatestSeq != 0 && page.LatestSeq < lastSeq {
				return cursor, fmt.Errorf("im sync: contradictory latest_seq %d below last event seq %d", page.LatestSeq, lastSeq)
			}
			if page.HasMore && page.LatestSeq <= lastSeq {
				return cursor, fmt.Errorf("im sync: contradictory has_more=true with latest_seq %d <= last event seq %d", page.LatestSeq, lastSeq)
			}
		} else {
			// Empty page: has_more MUST be false, next_seq MUST NOT regress, and any forward jump
			// MUST match latest_seq (max(after_seq, latest_seq)) without exceeding latest_seq.
			if page.HasMore {
				return cursor, fmt.Errorf("im sync: contradictory has_more=true on empty event page at seq %d", cursor)
			}
			if page.NextSeq < cursor {
				return cursor, fmt.Errorf("im sync: regressive next_seq %d below cursor %d", page.NextSeq, cursor)
			}
			if page.NextSeq > cursor {
				if page.LatestSeq == 0 || page.NextSeq != page.LatestSeq {
					return cursor, fmt.Errorf("im sync: contradictory empty-page next_seq %d with latest_seq %d (cursor %d)", page.NextSeq, page.LatestSeq, cursor)
				}
			} else if page.LatestSeq > cursor && page.NextSeq != page.LatestSeq {
				return cursor, fmt.Errorf("im sync: contradictory empty-page next_seq %d below latest_seq %d", page.NextSeq, page.LatestSeq)
			}
		}

		for _, ev := range page.Events {
			if s.currentEnrollmentID() != enrID {
				return cursor, ErrStaleEnrollment
			}

			// Pre-fetch missing conversation metadata OUTSIDE the SQLite write transaction (R2-03).
			var fetchedConv *WireConversationDetailResponse
			var fetchedMembers []WireMember
			if ev.Type == WireEventMessageCreated {
				var p WireMessageCreatedPayload
				if json.Unmarshal(ev.Payload, &p) == nil && p.Message.ConversationID != "" {
					localConvID := s.store.ResolveLocalID(ctx, "conversation", p.Message.ConversationID)
					if existing, _ := s.store.GetConversation(ctx, localConvID); existing == nil {
						detail, ferr := s.client.GetConversation(ctx, p.Message.ConversationID)
						if ferr != nil {
							if nerr := s.normalizeClosingCancel(parentCtx, ctx, ferr); nerr != ferr {
								return cursor, nerr
							}
							return cursor, fmt.Errorf("im sync: fetch missing conversation %q: %w", p.Message.ConversationID, ferr)
						}
						if detail.Conversation.ID == "" || detail.Conversation.ID != p.Message.ConversationID {
							return cursor, fmt.Errorf("im sync: server returned mismatched conversation metadata for %q", p.Message.ConversationID)
						}
						fetchedConv = &detail
						// Hydrate member directory entries for any member_ids not yet cached locally.
						needed := map[string]bool{}
						for _, mid := range detail.Conversation.MemberIDs {
							if mid != "" {
								needed[mid] = true
							}
						}
						for _, cm := range detail.Members {
							if cm.MemberID != "" {
								needed[cm.MemberID] = true
							}
						}
						if p.Message.SenderMemberID != "" {
							needed[p.Message.SenderMemberID] = true
						}
						missingAny := false
						for remoteMID := range needed {
							localMID := s.store.ResolveLocalID(ctx, "member", remoteMID)
							if existingMem, _ := s.store.GetMemberLite(ctx, localMID); existingMem == nil {
								missingAny = true
								break
							}
						}
						if missingAny {
							if dir, lerr := s.client.ListMembers(ctx, ListMembersFilter{}); lerr == nil {
								for _, wm := range dir {
									if wm.ID != "" && needed[wm.ID] {
										fetchedMembers = append(fetchedMembers, wm)
									}
								}
							}
						}
					}
				}
			}

			// R2-05: Fail closed if sync receipt encryption fails — NEVER commit empty ciphertext!
			sealedPayload, serr := s.sealSyncPayload(enrID, ev.Payload)
			if serr != nil {
				if parentCtx.Err() == nil && !s.isClosing() && !errors.Is(serr, ErrStaleEnrollment) {
					s.logger.Warn("im sync: seal remote event payload failed",
						"seq", ev.Seq,
						"event_id", ev.EventID,
						"event_type", ev.Type,
						"error", serr,
					)
				}
				return cursor, serr
			}
			outcome, err := s.store.CommitRemoteEventTx(ctx, CommitRemoteEventParams{
				Event:            ev,
				EnrollmentID:     enrID,
				SelfDeviceID:     selfDevice,
				SelfMemberID:     selfMember,
				EncryptedPayload: sealedPayload,
				BotHopCap:        s.botHopCap,
				StaleTTL:         TriggerStaleTTL,
				WakeMaxLookback:  s.wakeMaxLookback,
				Now:              s.now(),
				LocalMachines:    s.localMachineIDSet(),
				FetchedConv:      fetchedConv,
				FetchedMembers:   fetchedMembers,
			})
			if err != nil {
				// P1-1 & R12-P2-2: Transaction rolled back; checkpoint did NOT advance!
				nerr := s.normalizeClosingCancel(parentCtx, ctx, err)
				if parentCtx.Err() == nil && !s.isClosing() && !errors.Is(nerr, ErrStaleEnrollment) {
					s.logger.Warn("im sync: commit remote event failed",
						"seq", ev.Seq,
						"event_id", ev.EventID,
						"event_type", ev.Type,
						"error", nerr,
					)
				}
				return cursor, nerr
			}
			cursor = ev.Seq

			// Broadcast UI frames strictly AFTER atomic SQLite commit, and collect wake intents
			// so multi-event reconnect catch-up coalesces into a single bounded bot wake (Pillar 3)!
			if outcome.Inserted {
				s.postCommitBroadcast(enrID, outcome)
				if ev.Type == WireEventAskAnswered || ev.Type == WireEventAskUpdated {
					if donePostTx, gerr := s.tryEnterCompanyPostTx(enrID, 0); gerr == nil {
						s.broadcastChanged("ask", "")
						donePostTx()
					}
				}
				if ev.Type == WireEventMemberUpdated {
					var memberPayload WireMemberUpdatedPayload
					if json.Unmarshal(ev.Payload, &memberPayload) == nil && memberPayload.Member.ID == selfMember {
						if profileErr := s.applyRemoteProfile(ctx, memberPayload.Member); profileErr != nil && !isRemoteEndpointUnsupported(profileErr) {
							s.logger.Warn("im profile event sync failed", "error", profileErr)
						}
					}
				}
				if len(outcome.WakeIntents) > 0 {
					pendingWakes = append(pendingWakes, outcome.WakeIntents...)
				}
			}
		}

		// Only advance cursor on validated empty-page catch-up (for non-empty pages cursor already
		// equals lastSeq == page.NextSeq committed atomically with the final event).
		if len(page.Events) == 0 && page.NextSeq > cursor {
			if err := s.store.UpdateLastEventSeq(ctx, enrID, page.NextSeq); err != nil {
				return cursor, s.normalizeClosingCancel(parentCtx, ctx, err)
			}
			cursor = page.NextSeq
		}
		if !page.HasMore || cursor == prev {
			break
		}
	}
	return cursor, nil
}

func (s *Service) postCommitBroadcast(enrID string, out CommitRemoteEventOutcome) {
	donePostTx, gerr := s.tryEnterCompanyPostTx(enrID, 0)
	if gerr != nil {
		return
	}
	defer donePostTx()

	if out.Member != nil {
		s.broadcastMember(*out.Member, out.MemberReason)
		s.broadcastChanged("member", "")
	}
	if out.Conversation != nil {
		s.broadcastConversation(*out.Conversation)
		s.broadcastChanged("conversation", out.Conversation.ID)
	}
	if out.ReadCursor != nil {
		s.broadcastRead(*out.ReadCursor)
		s.broadcastChanged("read", out.ReadCursor.ConversationID)
	}
	if out.Message != nil && !out.Deduplicated {
		s.broadcastMessage(*out.Message, DeliverySent)
		s.broadcastChanged("message", out.Message.ConversationID)
	}
	if out.ReactionUpdate != nil {
		s.broadcastReaction(out.ReactionUpdate.ConversationID, out.ReactionUpdate.MessageID, out.ReactionUpdate.Reactions)
		s.broadcastChanged("reaction", out.ReactionUpdate.ConversationID)
	}
}

// sealSyncPayload encrypts sync receipt payloads fail-closed (R2-05): if receiptVault is
// configured and fails (or if fallback device key loading/encryption fails), it returns
// ErrVaultUnavailable so SyncEvents aborts without storing empty ciphertext or advancing seq.
func (s *Service) sealSyncPayload(enrollmentID string, raw []byte) ([]byte, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	if s.receiptVault != nil {
		sealed, err := s.receiptVault.Seal("receipt:"+enrollmentID, raw)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrVaultUnavailable, err)
		}
		if len(sealed) == 0 {
			return nil, fmt.Errorf("%w: receipt vault returned empty ciphertext", ErrVaultUnavailable)
		}
		return sealed, nil
	}
	pair, err := s.keys.Load()
	if err != nil || len(pair.PrivateKey) != 64 {
		return nil, fmt.Errorf("%w: cannot load device key for receipt sealing", ErrVaultUnavailable)
	}
	sum := sha256.Sum256(append([]byte("gian-im-receipt-v1:"+enrollmentID), pair.PrivateKey.Seed()...))
	v, verr := NewAEADKeyVault(sum[:])
	if verr != nil {
		return nil, fmt.Errorf("%w: %v", ErrVaultUnavailable, verr)
	}
	sealed, serr := v.Seal("receipt:"+enrollmentID, raw)
	if serr != nil || len(sealed) == 0 {
		return nil, fmt.Errorf("%w: %v", ErrVaultUnavailable, serr)
	}
	return sealed, nil
}

// FlushOutbox runs one synchronous FIFO flush of the durable outbox.
// Enforces enrollment and teardown state under s.mu: returns IM_DISABLED if disabled,
// IM_BUSY during unenroll teardown, and IM_NOT_ENROLLED once unenrolled (R4 P2-2).
func (s *Service) FlushOutbox(ctx context.Context) (OutboxFlushResult, error) {
	s.mu.RLock()
	closing := s.closing
	disabled := s.companyDisabled
	unenrolling := s.unenrolling || s.clearingPending
	enrolled := s.enrolled
	authBlocked := s.authBlocked || s.connState == ConnAuthFailed
	s.mu.RUnlock()
	if closing {
		return OutboxFlushResult{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if disabled {
		return OutboxFlushResult{}, NewHostError(HostErrDisabled, nil)
	}
	if unenrolling {
		return OutboxFlushResult{}, NewHostError(HostErrBusy, errors.New("unenroll in progress"))
	}
	if !enrolled {
		return OutboxFlushResult{}, NewHostError(HostErrNotEnrolled, nil)
	}
	if authBlocked {
		return OutboxFlushResult{}, NewHostError(HostErrUnavailable, errors.New("company im access ended"))
	}
	res, err := s.outbox.FlushOnce(ctx)
	if err != nil {
		return res, checkWriteCancelCause(ctx, err)
	}
	return res, nil
}

func (s *Service) startWSForEnrollment(enrID string) {
	s.mu.Lock()
	if s.wsClient != nil || s.baseCtx == nil || s.companyDisabled || !s.enrolled || s.held || s.unenrolling || s.clearingPending || s.connState == ConnAuthFailed || s.enrollmentID != enrID {
		s.mu.Unlock()
		return
	}
	wsCli := NewWSClient(WSClientOptions{
		Client:       s.client,
		EnrollmentID: enrID,
		Logger:       s.logger,
		BaseBackoff:  s.wsBaseBackoff,
		MaxBackoff:   s.wsMaxBackoff,
		PingInterval: s.wsPingInterval,
		PollFallback: s.wsPollFallback,
		Callbacks: WSClientCallbacks{
			GetLastSeq: func(ctx context.Context) (uint64, error) {
				acc, err := s.store.GetAccount(ctx)
				if err != nil || acc == nil {
					return 0, err
				}
				return acc.LastEventSeq, nil
			},
			// P1-1: WS frames strictly drive serialized REST SyncEvents!
			OnWakeHint: func(ctx context.Context, _ uint64) (uint64, error) {
				return s.SyncEvents(ctx)
			},
			OnAskEvent: func(eventType string) {
				if (eventType == string(WireEventAskAnswered) || eventType == string(WireEventAskUpdated)) && s.currentEnrollmentID() == enrID {
					if donePostTx, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
						s.broadcastChanged("ask", "")
						donePostTx()
					}
				}
			},
			OnStateChange: func(state ConnectionState, err error) {
				if s.currentEnrollmentID() != enrID {
					return
				}
				bgCtx := context.Background()
				if state == ConnAuthFailed {
					_ = s.markAuthFailed(bgCtx, err)
					return
				}
				s.setConnectionState(bgCtx, state)
				if state == ConnConnected {
					// R2-02: Track background pull under remoteWG BEFORE spawning goroutine so
					// stopAndDrainRemoteWorkers always cancels and waits for it on unenroll!
					s.mu.Lock()
					bctx := s.baseCtx
					epochCtx := s.remoteEpochCtx
					canPull := bctx != nil && epochCtx != nil && s.enrolled && !s.held && !s.unenrolling && !s.companyDisabled && s.enrollmentID == enrID
					if canPull {
						s.remoteWG.Add(1)
					}
					s.mu.Unlock()
					if canPull {
						go func() {
							defer s.remoteWG.Done()
							if s.currentEnrollmentID() != enrID {
								return
							}
							_ = s.PullRemoteState(bctx)
							if s.currentEnrollmentID() == enrID {
								s.outbox.Trigger()
							}
						}()
					}
				}
			},
		},
	})
	s.wsClient = wsCli
	baseCtx := s.baseCtx
	s.mu.Unlock()

	wsCli.Start(baseCtx)
}

func (s *Service) currentEnrollmentID() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if !s.enrolled {
		return ""
	}
	return s.enrollmentID
}

func (s *Service) setConnectionState(ctx context.Context, next ConnectionState) {
	s.mu.RLock()
	if s.closing || !s.enrolled || s.unenrolling || s.clearingPending || (s.held && next != ConnDisconnected) || s.authBlocked || s.connState == next {
		s.mu.RUnlock()
		return
	}
	s.mu.RUnlock()

	if err := s.store.UpdateConnectionState(withCompanyWriteGuard(ctx, s.closingWriteGuard()), next); err != nil {
		s.logger.Warn("im: failed to persist connection state", "state", next, "error", err)
		return
	}
	s.mu.Lock()
	if s.closing || !s.enrolled || s.unenrolling || s.clearingPending || (s.held && next != ConnDisconnected) || s.authBlocked {
		s.mu.Unlock()
		return
	}
	s.connState = next
	s.mu.Unlock()

	if done, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
		defer done()
		if st, err := s.Status(ctx); err == nil {
			s.broadcastStatus(st)
		}
	}
}

// markAuthFailed pauses remote transmission immediately (fail-closed via authBlocked +
// outbox pause + non-blocking wsCli.Cancel so WS callbacks like OnWakeHint/SyncEvents
// never self-deadlock), persists ConnAuthFailed to SQLite FIRST, and ONLY updates in-memory
// connState & broadcasts im:status AFTER durable SQLite persistence succeeds (R16-P1-6).
func (s *Service) markAuthFailed(ctx context.Context, err error) error {
	s.logger.Warn("company im access ended", "error", err)
	s.mu.Lock()
	if s.closing || !s.enrolled {
		closing := s.closing
		s.mu.Unlock()
		if closing {
			return newClosingBusyError()
		}
		return nil
	}
	s.authBlocked = true
	enrID := s.enrollmentID
	wsCli := s.wsClient
	closeCtx := s.closeCtx
	s.mu.Unlock()

	// P1-9 & R16-P1-6: Immediately gate outbox and cancel WS fail-closed (keeping s.wsClient
	// attached so stopAndDrainRemoteWorkers/Close still waits for clean goroutine exit).
	if s.outbox != nil {
		s.outbox.SetActiveEnrollment(enrID, true)
	}
	if wsCli != nil {
		wsCli.Cancel()
	}

	// Derive the SQLite persistence context from service lifecycle closeCtx (NOT from the WS
	// loop context that wsCli.Cancel() just canceled!) while keeping closingWriteGuard active.
	basePersist := closeCtx
	if basePersist == nil {
		basePersist = ctx
	}
	if basePersist == nil {
		basePersist = context.Background()
	}
	persistCtx, persistCancel := context.WithTimeout(basePersist, 5*time.Second)
	defer persistCancel()
	if perr := s.store.UpdateConnectionState(withCompanyWriteGuard(persistCtx, s.closingWriteGuard()), ConnAuthFailed); perr != nil {
		s.logger.Error("im: failed to persist auth_failed state; suppressing status broadcast", "error", perr)
		return perr
	}

	s.mu.Lock()
	if s.closing || !s.enrolled || s.enrollmentID != enrID {
		s.mu.Unlock()
		return nil
	}
	s.connState = ConnAuthFailed
	s.mu.Unlock()

	if done, gerr := s.tryEnterCloseGuardedPostTx(); gerr == nil {
		defer done()
		if st, serr := s.Status(persistCtx); serr == nil {
			s.broadcastStatus(st)
		}
	}
	return nil
}

// --- Wire -> Domain Conversion Helpers ---

func wireMemberToDomain(wm WireMember, selfDeviceID, selfMemberID string) Member {
	isLocal := false
	locality := "remote"
	if wm.Kind == MemberKindHuman && wm.ID == selfMemberID {
		isLocal = true
		locality = "local"
	} else if wm.Kind == MemberKindBot && wm.HostDeviceID != nil && selfDeviceID != "" && *wm.HostDeviceID == selfDeviceID {
		isLocal = true
		locality = "local"
	}
	var access string
	if wm.Kind == MemberKindBot && len(wm.Metadata) > 0 {
		if pol := parseBotDMPolicyFromMetadata(wm, wm.ID); pol != nil {
			access = string(pol.Visibility)
		}
	}
	return Member{
		ID:          wm.ID,
		RemoteID:    wm.ID,
		Locality:    locality,
		Kind:        wm.Kind,
		Status:      wm.Status,
		Handle:      wm.Handle,
		DisplayName: wm.DisplayName,
		HostLabel:   wm.HostLabel,
		IsLocal:     isLocal,
		Access:      access,
		Metadata:    compactJSON(wm.Metadata),
		SyncState:   SyncStateSynced,
	}
}

func wireConvToDomain(wc WireConversation) Conversation {
	var lastAt, archAt *string
	if wc.LastMessageAt != nil {
		v := FormatTimestamp(wc.LastMessageAt.Time)
		lastAt = &v
	}
	if wc.ArchivedAt != nil {
		v := FormatTimestamp(wc.ArchivedAt.Time)
		archAt = &v
	}
	// R2-07: Do NOT precompute dmKey from raw remote IDs; upsertConversationTx computes
	// canonical dm_key strictly AFTER resolving remote member IDs to local canonical IDs.
	// Preserve an explicit server dm_key (e.g. "security:<member_id>") when provided.
	dmKey := ""
	if wc.DMKey != nil {
		dmKey = strings.TrimSpace(*wc.DMKey)
	}
	return Conversation{
		ID:            wc.ID,
		RemoteID:      wc.ID,
		Kind:          wc.Kind,
		Name:          wc.Name,
		Topic:         wc.Topic,
		DMKey:         dmKey,
		MemberIDs:     DedupStrings(wc.MemberIDs),
		CreatedAt:     FormatTimestamp(wc.CreatedAt.Time),
		LastMessageAt: lastAt,
		ArchivedAt:    archAt,
		SyncState:     SyncStateSynced,
	}
}

func wireReadCursorToDomain(wrc WireReadCursor) ReadCursor {
	readAt := FormatTimestamp(wrc.LastReadAt.Time)
	return ReadCursor{
		ConversationID:    wrc.ConversationID,
		MemberID:          wrc.MemberID,
		LastReadMessageID: wrc.LastReadMessageID,
		LastReadAt:        &readAt,
		UpdatedAt:         FormatTimestamp(wrc.UpdatedAt.Time),
	}
}

func currentPlatform() DevicePlatform {
	switch runtime.GOOS {
	case "darwin":
		return DevicePlatformMacOS
	case "linux":
		return DevicePlatformLinux
	case "windows":
		return DevicePlatformWindows
	default:
		return DevicePlatformUnknown
	}
}

func newPrefixedID(prefix string) string {
	buf := make([]byte, 8)
	_, _ = rand.Read(buf)
	return prefix + "_" + hex.EncodeToString(buf)
}

// --- Event Broadcast Helpers ---

// emit atomically revalidates shutdown/closed state right at WS/bus publication time under
// emitMu so ZERO late frames can ever be emitted once Close() initiates/returns, even when
// a post-commit visibility read stalled past CloseTimeout (R16-P2-4).
func (s *Service) emit(wsType string, payload any) {
	s.emitMu.RLock()
	defer s.emitMu.RUnlock()
	if s.emitClosed.Load() || s.isClosing() {
		return
	}
	if s.wsHub != nil {
		s.wsHub.Broadcast(ws.OutboundMessage{
			Type:    wsType,
			Payload: payload,
		})
	}
	if s.bus != nil {
		s.bus.Publish(bus.Event{
			Topic:   wsType,
			Payload: payload,
		})
	}
}

func (s *Service) broadcastReadCtx() context.Context {
	s.mu.RLock()
	cctx := s.closeCtx
	s.mu.RUnlock()
	if cctx != nil {
		return cctx
	}
	return context.Background()
}

// isHumanVisibleConversation enforces human Desktop UI visibility (matching Gian-IM
// human membership & active enrollment scope rules) BEFORE emitting any room event
// or message body onto WSHub (P0-1).
func (s *Service) isHumanVisibleConversation(ctx context.Context, conversationID string) bool {
	if strings.TrimSpace(conversationID) == "" || s.emitClosed.Load() || s.isClosing() {
		return false
	}
	return s.checkConversationAccess(ctx, conversationID) == nil
}

func (s *Service) broadcastChanged(scope, conversationID string) {
	if s.emitClosed.Load() || s.isClosing() {
		return
	}
	if conversationID != "" && !s.isHumanVisibleConversation(s.broadcastReadCtx(), conversationID) {
		return
	}
	rev := s.revision.Add(1)
	s.emit("im:changed", WSChangedEvent{
		Type:           "im:changed",
		Scope:          scope,
		ConversationID: conversationID,
		Revision:       rev,
	})
}

func (s *Service) broadcastStatus(status Status) {
	s.emit("im:status", WSStatusEvent{
		Type:   "im:status",
		Status: status,
	})
}

func (s *Service) broadcastMessage(msg Message, delivery DeliveryStatus) {
	if s.emitClosed.Load() || s.isClosing() {
		return
	}
	if !s.isHumanVisibleConversation(s.broadcastReadCtx(), msg.ConversationID) {
		return
	}
	s.emit("im:message", WSMessageEvent{
		Type:           "im:message",
		ConversationID: msg.ConversationID,
		Message:        msg,
		Delivery:       delivery,
	})
}

func (s *Service) broadcastMessageUpdated(msg Message) {
	if s.emitClosed.Load() || s.isClosing() {
		return
	}
	if !s.isHumanVisibleConversation(s.broadcastReadCtx(), msg.ConversationID) {
		return
	}
	s.emit("im:message_updated", WSMessageUpdatedEvent{
		Type:           "im:message_updated",
		ConversationID: msg.ConversationID,
		Message:        msg,
	})
}

func (s *Service) broadcastConversation(conv Conversation) {
	if s.emitClosed.Load() || s.isClosing() {
		return
	}
	if !s.isHumanVisibleConversation(s.broadcastReadCtx(), conv.ID) {
		return
	}
	s.emit("im:conversation", WSConversationEvent{
		Type:         "im:conversation",
		Conversation: conv,
	})
}

func (s *Service) broadcastMember(m Member, reason string) {
	// Omit large metadata blobs (e.g. base64 avatar PNGs) from WS broadcasts.
	m.Metadata = nil
	s.emit("im:member", WSMemberEvent{
		Type:   "im:member",
		Member: m,
		Reason: reason,
	})
}

func (s *Service) broadcastRead(rc ReadCursor) {
	if s.emitClosed.Load() || s.isClosing() {
		return
	}
	if !s.isHumanVisibleConversation(s.broadcastReadCtx(), rc.ConversationID) {
		return
	}
	s.emit("im:read", WSReadEvent{
		Type:       "im:read",
		ReadCursor: rc,
	})
}

func (s *Service) broadcastReaction(conversationID, messageID string, reactions []Reaction) {
	if s.emitClosed.Load() || s.isClosing() {
		return
	}
	if !s.isHumanVisibleConversation(s.broadcastReadCtx(), conversationID) {
		return
	}
	s.emit("im:reaction", WSReactionEvent{
		Type:           "im:reaction",
		ConversationID: conversationID,
		MessageID:      messageID,
		Reactions:      reactions,
	})
}

func (s *Service) broadcastReceipt(conversationID string, receipt Receipt) {
	if s.emitClosed.Load() || s.isClosing() {
		return
	}
	if !s.isHumanVisibleConversation(s.broadcastReadCtx(), conversationID) {
		return
	}
	s.emit("im:receipt", WSReceiptEvent{
		Type:           "im:receipt",
		ConversationID: conversationID,
		Receipt:        receipt,
	})
}

func (s *Service) broadcastWorkingBar(items []WorkingBarItem) {
	s.emit("im:working", WSWorkingBarEvent{
		Type:  "im:working",
		Items: items,
	})
}

func (s *Service) broadcastLater(items []LaterItem) {
	s.emit("im:later", WSLaterEvent{
		Type:  "im:later",
		Items: items,
	})
}

func (s *Service) broadcastDrafts(drafts []Draft) {
	s.emit("im:drafts", WSDraftsEvent{
		Type:   "im:drafts",
		Drafts: drafts,
	})
}

func (s *Service) broadcastHome(items []HomeItem) {
	s.emit("im:home", WSHomeEvent{
		Type:  "im:home",
		Items: items,
	})
}
