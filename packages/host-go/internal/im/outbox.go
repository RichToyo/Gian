package im

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"sync"
	"time"
)

// Outbox operation constants.
const (
	OutboxOpSendMessage    = "send_message"
	OutboxOpCreateChannel  = "create_channel"
	OutboxOpGetOrCreateDM  = "get_or_create_dm"
	OutboxOpUpdateConv     = "update_conversation"
	OutboxOpAddMembers     = "add_conversation_members"
	OutboxOpRemoveMember   = "remove_conversation_member"
	OutboxOpMarkRead       = "mark_read"
	OutboxOpToggleReaction = "toggle_reaction"
	OutboxOpOnboardBot     = "onboard_bot"
	OutboxOpOffboardBot    = "offboard_bot"
)

type outboxSendMessagePayload struct {
	LocalMessageID string   `json:"local_message_id"`
	ConversationID string   `json:"conversation_id"`
	ClientMsgID    string   `json:"client_msg_id"`
	Body           string   `json:"body"`
	RootID         *string  `json:"root_id,omitempty"`
	Mentions       []string `json:"mentions,omitempty"`
	AsBotID        *string  `json:"as_bot_id,omitempty"`
}

type outboxCreateChannelPayload struct {
	LocalConversationID string   `json:"local_conversation_id"`
	Name                string   `json:"name"`
	Topic               *string  `json:"topic,omitempty"`
	MemberIDs           []string `json:"member_ids"`
	AsBotID             *string  `json:"as_bot_id,omitempty"`
	Discoverable        bool     `json:"discoverable"`
}

type outboxGetOrCreateDMPayload struct {
	LocalConversationID string  `json:"local_conversation_id"`
	PeerMemberID        string  `json:"peer_member_id"`
	AsBotID             *string `json:"as_bot_id,omitempty"`
}

type outboxUpdateConvPayload struct {
	ConversationID string  `json:"conversation_id"`
	Name           *string `json:"name,omitempty"`
	Topic          *string `json:"topic,omitempty"`
	AsBotID        *string `json:"as_bot_id,omitempty"`
	Discoverable   *bool   `json:"discoverable,omitempty"`
}

type outboxAddMembersPayload struct {
	ConversationID string   `json:"conversation_id"`
	MemberIDs      []string `json:"member_ids"`
	AsBotID        *string  `json:"as_bot_id,omitempty"`
}

type outboxRemoveMemberPayload struct {
	ConversationID string  `json:"conversation_id"`
	MemberID       string  `json:"member_id"`
	AsBotID        *string `json:"as_bot_id,omitempty"`
}

type outboxMarkReadPayload struct {
	ConversationID    string  `json:"conversation_id"`
	LastReadMessageID string  `json:"last_read_message_id"`
	AsBotID           *string `json:"as_bot_id,omitempty"`
}

type outboxToggleReactionPayload struct {
	ConversationID string  `json:"conversation_id"`
	MessageID      string  `json:"message_id"`
	Emoji          string  `json:"emoji"`
	On             bool    `json:"on"`
	AsBotID        *string `json:"as_bot_id,omitempty"`
}

// OutboxFlushResult summarizes one FIFO outbox flush pass.
type OutboxFlushResult struct {
	Flushed   int
	Remaining int
	Failed    int
}

// OutboxCallbacks hooks outbox reconciliation into Service broadcasts and auth state.
type OutboxCallbacks struct {
	OnMessageReconciled func(msg Message)
	OnMessageFailed     func(localMessageID string, err error)
	OnAuthFailed        func(err error)
	OnChanged           func(scope, conversationID string)
}

// OutboxWorkerOptions configures the durable FIFO outbox flusher.
type OutboxWorkerOptions struct {
	Store       *Store
	Client      *CompanyClient
	Callbacks   OutboxCallbacks
	Logger      *slog.Logger
	BaseBackoff time.Duration
	MaxBackoff  time.Duration

	closeCtx     context.Context
	writeGuard   func(enrollmentID string) companyWriteGuard
	onAuthFailed func(ctx context.Context, err error) error
}

// OutboxWorker durably flushes pending Company IM mutations in FIFO order with
// Idempotency-Key / client_msg_id deduplication, immutable enrollment generation
// binding (P0-1), disconnect/auth_failed gating (P1-9), exponential backoff + jitter
// on transient failures, and immediate terminal marking on permanent 4xx errors.
type OutboxWorker struct {
	store        *Store
	client       *CompanyClient
	cb           OutboxCallbacks
	logger       *slog.Logger
	baseBackoff  time.Duration
	maxBackoff   time.Duration
	closeCtx     context.Context
	writeGuard   func(enrollmentID string) companyWriteGuard
	onAuthFailed func(ctx context.Context, err error) error

	mu             sync.Mutex
	flushSem       chan struct{}
	running        bool
	stopped        bool
	paused         bool
	enrollmentID   string
	epochCancel    context.CancelCauseFunc
	cancel         context.CancelFunc
	done           chan struct{}
	wakeCh         chan struct{}
	convRetryAfter map[string]time.Time
	convAttempts   map[string]int
}

// NewOutboxWorker creates a new OutboxWorker.
func NewOutboxWorker(opts OutboxWorkerOptions) *OutboxWorker {
	base := opts.BaseBackoff
	if base <= 0 {
		base = 500 * time.Millisecond
	}
	maxB := opts.MaxBackoff
	if maxB <= 0 {
		maxB = 30 * time.Second
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &OutboxWorker{
		store:          opts.Store,
		client:         opts.Client,
		cb:             opts.Callbacks,
		logger:         logger,
		baseBackoff:    base,
		maxBackoff:     maxB,
		closeCtx:       opts.closeCtx,
		writeGuard:     opts.writeGuard,
		onAuthFailed:   opts.onAuthFailed,
		flushSem:       make(chan struct{}, 1),
		wakeCh:         make(chan struct{}, 1),
		convRetryAfter: make(map[string]time.Time),
		convAttempts:   make(map[string]int),
	}
}

func (w *OutboxWorker) acquireFlushSem(ctx context.Context) error {
	if ctx == nil {
		w.flushSem <- struct{}{}
		return nil
	}
	if err := ctx.Err(); err != nil {
		return checkWriteCancelCause(ctx, err)
	}
	select {
	case w.flushSem <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-w.flushSem
			return checkWriteCancelCause(ctx, err)
		}
		return nil
	case <-ctx.Done():
		return checkWriteCancelCause(ctx, ctx.Err())
	}
}

func (w *OutboxWorker) releaseFlushSem() {
	<-w.flushSem
}

// SetActiveEnrollment arms the outbox worker for a specific enrollment generation (P0-1).
func (w *OutboxWorker) SetActiveEnrollment(enrollmentID string, paused bool) {
	w.mu.Lock()
	w.enrollmentID = enrollmentID
	w.paused = paused
	w.mu.Unlock()
}

// PauseAndDrain cancels any in-flight HTTP outbox call, blocks until flushSem is released
// (proving ZERO in-flight requests remain for the prior enrollment/connection), and
// keeps the worker paused until SetActiveEnrollment(..., false) is called (P0-1, P1-9).
func (w *OutboxWorker) PauseAndDrain() {
	_ = w.PauseAndDrainCtx(context.Background())
}

// PauseAndDrainCtx is the cancellation-aware variant of PauseAndDrain so contended flushSem
// waits honor Unenroll/Close context cancellation promptly (R14-P1-3).
func (w *OutboxWorker) PauseAndDrainCtx(ctx context.Context) error {
	w.mu.Lock()
	w.paused = true
	if w.epochCancel != nil {
		w.epochCancel(ErrStaleEnrollment)
		w.epochCancel = nil
	}
	w.mu.Unlock()

	if err := w.acquireFlushSem(ctx); err != nil {
		return err
	}
	w.releaseFlushSem()
	return nil
}

// ResetAndDrain clears the active enrollment ID, cancels any in-flight flush, and
// blocks until all in-flight outbox dispatches have completely terminated (P0-1).
func (w *OutboxWorker) ResetAndDrain() {
	_ = w.ResetAndDrainCtx(context.Background())
}

// ResetAndDrainCtx is the cancellation-aware variant of ResetAndDrain so contended flushSem
// waits honor Unenroll/Close context cancellation promptly (R14-P1-3).
func (w *OutboxWorker) ResetAndDrainCtx(ctx context.Context) error {
	w.mu.Lock()
	w.paused = true
	w.enrollmentID = ""
	clear(w.convRetryAfter)
	clear(w.convAttempts)
	if w.epochCancel != nil {
		w.epochCancel(ErrStaleEnrollment)
		w.epochCancel = nil
	}
	w.mu.Unlock()

	if err := w.acquireFlushSem(ctx); err != nil {
		return err
	}
	w.releaseFlushSem()
	return nil
}

// Start runs the background retry/flush worker until Stop() or ctx cancellation.
func (w *OutboxWorker) Start(parentCtx context.Context) {
	w.mu.Lock()
	if w.running || w.stopped {
		w.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(parentCtx)
	done := make(chan struct{})
	w.running = true
	w.cancel = cancel
	w.done = done
	w.mu.Unlock()

	go w.loop(ctx, done)
}

// Stop stops the background outbox worker, cancels any in-flight dispatch, and waits for clean exit.
func (w *OutboxWorker) Stop() {
	w.mu.Lock()
	w.stopped = true
	if w.epochCancel != nil {
		w.epochCancel(newClosingBusyError())
		w.epochCancel = nil
	}
	if !w.running {
		w.mu.Unlock()
		return
	}
	cancel := w.cancel
	done := w.done
	w.mu.Unlock()

	cancel()
	<-done
}

// Trigger nudges the background worker to flush pending items promptly (no-op when paused).
func (w *OutboxWorker) Trigger() {
	w.mu.Lock()
	paused := w.paused
	w.mu.Unlock()
	if paused {
		return
	}
	select {
	case w.wakeCh <- struct{}{}:
	default:
	}
}

func (w *OutboxWorker) loop(ctx context.Context, done chan struct{}) {
	defer func() {
		w.mu.Lock()
		w.running = false
		w.cancel = nil
		w.mu.Unlock()
		close(done)
	}()

	attempt := 0
	var retryTimer *time.Timer
	var retryCh <-chan time.Time

	stopTimer := func() {
		if retryTimer != nil {
			retryTimer.Stop()
			retryTimer = nil
			retryCh = nil
		}
	}
	defer stopTimer()

	for {
		select {
		case <-ctx.Done():
			return
		case <-w.wakeCh:
			stopTimer()
			res, transientErr := w.flushInternal(ctx, true)
			if res.Remaining > 0 && !w.isPaused() {
				delay := w.nextRetryDelay(attempt, transientErr != nil)
				if transientErr != nil {
					attempt++
				}
				retryTimer = time.NewTimer(delay)
				retryCh = retryTimer.C
			} else if res.Remaining == 0 || w.isPaused() {
				attempt = 0
			}
		case <-retryCh:
			stopTimer()
			res, transientErr := w.flushInternal(ctx, true)
			if res.Remaining > 0 && !w.isPaused() {
				delay := w.nextRetryDelay(attempt, transientErr != nil)
				if transientErr != nil {
					attempt++
				}
				retryTimer = time.NewTimer(delay)
				retryCh = retryTimer.C
			} else if res.Remaining == 0 || w.isPaused() {
				attempt = 0
			}
		}
	}
}

func (w *OutboxWorker) isPaused() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.paused
}

func (w *OutboxWorker) isStopped() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.stopped
}

func (w *OutboxWorker) activeEnrollment() (enrollmentID string, paused bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.enrollmentID, w.paused
}

func (w *OutboxWorker) buildWriteGuard(enrID string) companyWriteGuard {
	var svcGuard companyWriteGuard
	if w.writeGuard != nil {
		svcGuard = w.writeGuard(enrID)
	}
	return func() error {
		w.mu.Lock()
		stopped := w.stopped
		curEnr := w.enrollmentID
		w.mu.Unlock()
		if stopped {
			return newClosingBusyError()
		}
		if curEnr != enrID {
			return ErrStaleEnrollment
		}
		if svcGuard != nil {
			return svcGuard()
		}
		return nil
	}
}

func (w *OutboxWorker) backoff(attempt int) time.Duration {
	d := w.baseBackoff
	for i := 0; i < attempt && d < w.maxBackoff; i++ {
		d *= 2
		if d > w.maxBackoff {
			d = w.maxBackoff
			break
		}
	}
	span := int64(d) / 2
	if span > 0 {
		d += time.Duration(rand.Int64N(span) - span/2)
	}
	if d < 10*time.Millisecond {
		d = 10 * time.Millisecond
	}
	return d
}

func (w *OutboxWorker) nextRetryDelay(globalAttempt int, hadError bool) time.Duration {
	now := time.Now()
	w.mu.Lock()
	var earliest time.Time
	for _, t := range w.convRetryAfter {
		if t.After(now) && (earliest.IsZero() || t.Before(earliest)) {
			earliest = t
		}
	}
	w.mu.Unlock()
	if !earliest.IsZero() {
		d := time.Until(earliest)
		if d < 10*time.Millisecond {
			d = 10 * time.Millisecond
		}
		return d
	}
	if hadError {
		return w.backoff(globalAttempt)
	}
	return w.baseBackoff
}

// FlushOnce executes a single serialized FIFO flush pass over all pending outbox items.
// Per-conversation causal order is strictly preserved while transient failures on one
// conversation never block healthy conversations from flushing.
func (w *OutboxWorker) FlushOnce(ctx context.Context) (OutboxFlushResult, error) {
	return w.flushInternal(ctx, false)
}

func (w *OutboxWorker) flushInternal(parentCtx context.Context, respectConvBackoff bool) (OutboxFlushResult, error) {
	runCtx, runCancel := context.WithCancelCause(parentCtx)
	var stopCloseLink func() bool
	if w.closeCtx != nil {
		stopCloseLink = context.AfterFunc(w.closeCtx, func() {
			runCancel(newClosingBusyError())
		})
	}
	defer func() {
		if stopCloseLink != nil {
			stopCloseLink()
		}
		runCancel(nil)
	}()

	if err := w.acquireFlushSem(runCtx); err != nil {
		return OutboxFlushResult{}, err
	}
	defer w.releaseFlushSem()

	if w.client == nil {
		return w.counts(runCtx, 0)
	}

	w.mu.Lock()
	if w.stopped || w.paused || w.enrollmentID == "" {
		stopped := w.stopped
		w.mu.Unlock()
		if stopped {
			return OutboxFlushResult{}, newClosingBusyError()
		}
		return w.counts(runCtx, 0)
	}
	enrID := w.enrollmentID
	epochCtx, epochCancel := context.WithCancelCause(WithExpectedEnrollment(runCtx, enrID))
	w.epochCancel = epochCancel
	w.mu.Unlock()

	defer func() {
		epochCancel(nil)
		w.mu.Lock()
		w.epochCancel = nil
		w.mu.Unlock()
	}()

	if _, _, ready := w.client.Credentials(); !ready || w.client.EnrollmentID() != enrID {
		return w.counts(runCtx, 0)
	}

	guard := w.buildWriteGuard(enrID)
	writeCtx := withCompanyWriteGuard(epochCtx, guard)
	pauseWriteCtx := withCompanyWriteGuard(runCtx, guard)

	items, err := w.store.ListOutbox(epochCtx, "pending", "in_flight")
	if err != nil {
		return OutboxFlushResult{}, checkWriteCancelCause(epochCtx, err)
	}

	flushed := 0
	var transientErr error
	blockedConvs := make(map[string]bool)
	now := time.Now()
	for _, item := range items {
		curEnr, curPaused := w.activeEnrollment()
		if epochCtx.Err() != nil || curPaused || curEnr != enrID || w.isStopped() {
			break
		}
		// P0-1, R14-P1-3 & R15-P1-5: Drop any stale-generation outbox item under lifecycle/enrollment write guard!
		if item.EnrollmentID != enrID {
			if derr := w.store.DeleteOutboxItem(writeCtx, item.ID); derr != nil {
				transientErr = checkWriteCancelCause(writeCtx, derr)
				break
			}
			continue
		}

		convKey := item.ConversationID
		if convKey == "" {
			convKey = item.ID
		}
		// Preserve strict causal/chronological ordering within a conversation while allowing
		// other healthy conversations to continue flushing without head-of-line blocking!
		if blockedConvs[convKey] {
			continue
		}
		if respectConvBackoff {
			w.mu.Lock()
			retryAt := w.convRetryAfter[convKey]
			w.mu.Unlock()
			if retryAt.After(now) {
				blockedConvs[convKey] = true
				continue
			}
		}

		attempts := item.Attempts + 1
		if err := w.store.UpdateOutboxItem(writeCtx, item.ID, "in_flight", attempts, item.LastError); err != nil {
			transientErr = checkWriteCancelCause(writeCtx, err)
			break
		}

		outboxDeleted, postCommit, execErr := w.executeItem(writeCtx, enrID, item)

		// Verify enrollment generation did NOT switch and worker is not closing (P0-1, R14-P1-3)!
		afterEnr, afterPaused := w.activeEnrollment()
		if afterEnr != enrID || w.isStopped() || runCtx.Err() != nil || errors.Is(execErr, ErrStaleEnrollment) {
			if execErr == nil && outboxDeleted {
				flushed++
			}
			break
		}

		if execErr == nil {
			if !outboxDeleted {
				// R15-P1-5: Propagate outbox deletion errors and increment flushed ONLY after durable commit!
				if derr := w.store.DeleteOutboxItem(writeCtx, item.ID); derr != nil {
					transientErr = checkWriteCancelCause(writeCtx, derr)
					break
				}
			}
			w.mu.Lock()
			delete(w.convRetryAfter, convKey)
			delete(w.convAttempts, convKey)
			w.mu.Unlock()
			flushed++
			// R15-P2-1: Emit post-commit callbacks ONLY after durable commit and while not stopped/closing!
			if postCommit != nil && !w.isStopped() && runCtx.Err() == nil {
				postCommit()
			}
			continue
		}
		if afterPaused || epochCtx.Err() != nil {
			// R14-P1-3 & R15-P1-5: Only write pending retry state when NOT closing/unenrolling, propagating errors.
			if !w.isStopped() && runCtx.Err() == nil {
				if uerr := w.store.UpdateOutboxItem(pauseWriteCtx, item.ID, "pending", attempts, execErr.Error()); uerr != nil {
					transientErr = checkWriteCancelCause(pauseWriteCtx, uerr)
				}
			}
			break
		}

		if se, ok := AsServerError(execErr); ok && se.Code.IsAuthTerminal() {
			w.mu.Lock()
			w.paused = true
			w.mu.Unlock()
			uerr := w.store.UpdateOutboxItem(pauseWriteCtx, item.ID, "pending", attempts, execErr.Error())
			var authPersistErr error
			if !w.isStopped() && runCtx.Err() == nil {
				if w.onAuthFailed != nil {
					// R16-P1-6: Persist auth_failed BEFORE broadcasting WS status and propagate
					// any SQLite persistence failure instead of swallowing it!
					authPersistErr = w.onAuthFailed(pauseWriteCtx, execErr)
				} else if uerr == nil && w.cb.OnAuthFailed != nil {
					w.cb.OnAuthFailed(execErr)
				}
			}
			if uerr != nil {
				transientErr = checkWriteCancelCause(pauseWriteCtx, uerr)
			} else if authPersistErr != nil {
				transientErr = checkWriteCancelCause(pauseWriteCtx, authPersistErr)
			} else {
				transientErr = execErr
			}
			break
		}

		if isOutboxRetryable(execErr) {
			if uerr := w.store.UpdateOutboxItem(writeCtx, item.ID, "pending", attempts, execErr.Error()); uerr != nil {
				transientErr = checkWriteCancelCause(writeCtx, uerr)
				break
			}
			// Isolate retryable failure strictly to convKey with bounded per-conversation backoff
			// so healthy conversations continue syncing without being blocked!
			blockedConvs[convKey] = true
			w.mu.Lock()
			cAtt := w.convAttempts[convKey]
			w.convAttempts[convKey] = cAtt + 1
			w.convRetryAfter[convKey] = time.Now().Add(w.backoff(cAtt))
			w.mu.Unlock()
			if transientErr == nil {
				transientErr = execErr
			}
			continue
		}

		// R15-P1-5 & R15-P2-1: Atomically mark BOTH outbox item and local message as permanently
		// failed in ONE SQLite tx; propagate persistence errors and NEVER emit WS callbacks if
		// persistence failed or shutdown began!
		localMsgID := extractOutboxLocalMessageID(item)
		if ferr := w.store.FailOutboxItemAndMessage(writeCtx, item.ID, attempts, execErr.Error(), localMsgID); ferr != nil {
			transientErr = checkWriteCancelCause(writeCtx, ferr)
			break
		}
		if item.Operation == OutboxOpCreateChannel || item.Operation == OutboxOpGetOrCreateDM {
			blockedConvs[convKey] = true
		}
		if localMsgID != "" && !w.isStopped() && runCtx.Err() == nil && w.cb.OnMessageFailed != nil {
			w.cb.OnMessageFailed(localMsgID, execErr)
		}
	}

	if transientErr == nil && runCtx.Err() != nil {
		transientErr = checkWriteCancelCause(runCtx, runCtx.Err())
	}
	res, countErr := w.counts(runCtx, flushed)
	if transientErr != nil {
		return res, transientErr
	}
	if countErr != nil {
		return res, checkWriteCancelCause(runCtx, countErr)
	}
	return res, nil
}

// counts queries pending/in_flight and failed outbox counts, propagating any SQLite
// query error instead of falsely reporting Remaining=0, nil (R16-P2-2).
func (w *OutboxWorker) counts(ctx context.Context, flushed int) (OutboxFlushResult, error) {
	pending, err := w.store.ListOutbox(ctx, "pending", "in_flight")
	if err != nil {
		return OutboxFlushResult{Flushed: flushed}, fmt.Errorf("im outbox: count pending: %w", err)
	}
	failed, err := w.store.ListOutbox(ctx, "failed")
	if err != nil {
		return OutboxFlushResult{Flushed: flushed, Remaining: len(pending)}, fmt.Errorf("im outbox: count failed: %w", err)
	}
	return OutboxFlushResult{
		Flushed:   flushed,
		Remaining: len(pending),
		Failed:    len(failed),
	}, nil
}

func (w *OutboxWorker) executeItem(ctx context.Context, enrID string, item OutboxItem) (bool, func(), error) {
	stillActive := func() bool {
		cur, _ := w.activeEnrollment()
		return cur == enrID && ctx.Err() == nil
	}

	switch item.Operation {
	case OutboxOpSendMessage:
		var p outboxSendMessagePayload
		if err := json.Unmarshal([]byte(item.PayloadJSON), &p); err != nil {
			return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: err.Error()}
		}
		convID, err := w.store.ResolveRemoteIDStrict(ctx, "conversation", p.ConversationID)
		if err != nil {
			return false, nil, err
		}
		var rootID *string
		if p.RootID != nil && *p.RootID != "" {
			resolved, err := w.store.ResolveRemoteIDStrict(ctx, "message", *p.RootID)
			if err != nil {
				return false, nil, err
			}
			rootID = &resolved
		}
		var asBot *string
		if p.AsBotID != nil && *p.AsBotID != "" {
			resolved, err := w.store.ResolveRemoteIDStrict(ctx, "member", *p.AsBotID)
			if err != nil {
				return false, nil, err
			}
			asBot = &resolved
		}
		mentions := make([]string, 0, len(p.Mentions))
		for _, m := range p.Mentions {
			resolved, err := w.store.ResolveRemoteIDStrict(ctx, "member", m)
			if err != nil {
				return false, nil, err
			}
			mentions = append(mentions, resolved)
		}
		wireMsg, _, err := w.client.SendMessage(ctx, convID, WireSendMessageRequest{
			ClientMsgID: p.ClientMsgID,
			Body:        p.Body,
			RootID:      rootID,
			Mentions:    mentions,
			AsBotID:     asBot,
		})
		if err != nil {
			return false, nil, err
		}
		if !stillActive() {
			return false, nil, ErrStaleEnrollment
		}
		// R16-P1-5: Reject malformed/empty remote message ID before reconciling or deleting outbox!
		if !ValidateEntityID(wireMsg.ID) {
			return false, nil, fmt.Errorf("im outbox: malformed send_message response: missing canonical remote message id")
		}
		// R15-P1-5: Atomically reconcile message AND delete outbox row in ONE SQLite tx!
		reconciled, err := w.store.ReconcileMessageRemoteAndDeleteOutbox(ctx, enrID, p.LocalMessageID, wireMsg, wireMsg.Seq, item.ID)
		if err != nil {
			return false, nil, err
		}
		return true, func() {
			if reconciled.ID != "" && w.cb.OnMessageReconciled != nil {
				w.cb.OnMessageReconciled(reconciled)
			}
			if reconciled.ConversationID != "" && w.cb.OnChanged != nil {
				w.cb.OnChanged("message", reconciled.ConversationID)
			}
		}, nil

	case OutboxOpCreateChannel:
		var p outboxCreateChannelPayload
		if err := json.Unmarshal([]byte(item.PayloadJSON), &p); err != nil {
			return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: err.Error()}
		}
		mids := make([]string, 0, len(p.MemberIDs))
		for _, m := range p.MemberIDs {
			resolved, err := w.store.ResolveRemoteIDStrict(ctx, "member", m)
			if err != nil {
				return false, nil, err
			}
			mids = append(mids, resolved)
		}
		var asBot *string
		if p.AsBotID != nil && *p.AsBotID != "" {
			r, err := w.store.ResolveRemoteIDStrict(ctx, "member", *p.AsBotID)
			if err != nil {
				return false, nil, err
			}
			asBot = &r
		}
		conv, _, err := w.client.CreateChannel(ctx, WireCreateChannelRequest{
			Name:         p.Name,
			Topic:        p.Topic,
			MemberIDs:    mids,
			AsBotID:      asBot,
			Discoverable: true,
		}, item.IdempotencyKey)
		if err != nil {
			return false, nil, err
		}
		if !stillActive() {
			return false, nil, ErrStaleEnrollment
		}
		// R16-P1-5: Reject malformed/empty 201 conversation response ({}) before reconciling!
		if !ValidateEntityID(conv.ID) {
			return false, nil, fmt.Errorf("im outbox: malformed create_channel response: missing canonical remote conversation id")
		}
		if err := w.store.ReconcileConversationRemoteAndDeleteOutbox(ctx, enrID, p.LocalConversationID, conv.ID, item.ID); err != nil {
			return false, nil, err
		}
		return true, func() {
			if w.cb.OnChanged != nil {
				w.cb.OnChanged("conversation", p.LocalConversationID)
			}
		}, nil

	case OutboxOpGetOrCreateDM:
		var p outboxGetOrCreateDMPayload
		if err := json.Unmarshal([]byte(item.PayloadJSON), &p); err != nil {
			return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: err.Error()}
		}
		peerID, err := w.store.ResolveRemoteIDStrict(ctx, "member", p.PeerMemberID)
		if err != nil {
			return false, nil, err
		}
		var asBot *string
		if p.AsBotID != nil && *p.AsBotID != "" {
			r, err := w.store.ResolveRemoteIDStrict(ctx, "member", *p.AsBotID)
			if err != nil {
				return false, nil, err
			}
			asBot = &r
		}
		res, _, err := w.client.GetOrCreateDM(ctx, WireGetOrCreateDMRequest{
			PeerMemberID: peerID,
			AsBotID:      asBot,
		}, item.IdempotencyKey)
		if err != nil {
			return false, nil, err
		}
		if !stillActive() {
			return false, nil, ErrStaleEnrollment
		}
		// R16-P1-5: Reject malformed/empty 201 DM response ({}) before reconciling!
		if !ValidateEntityID(res.Conversation.ID) {
			return false, nil, fmt.Errorf("im outbox: malformed get_or_create_dm response: missing canonical remote conversation id")
		}
		if err := w.store.ReconcileConversationRemoteAndDeleteOutbox(ctx, enrID, p.LocalConversationID, res.Conversation.ID, item.ID); err != nil {
			return false, nil, err
		}
		return true, func() {
			if w.cb.OnChanged != nil {
				w.cb.OnChanged("conversation", p.LocalConversationID)
			}
		}, nil

	case OutboxOpUpdateConv:
		var p outboxUpdateConvPayload
		if err := json.Unmarshal([]byte(item.PayloadJSON), &p); err != nil {
			return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: err.Error()}
		}
		convID, err := w.store.ResolveRemoteIDStrict(ctx, "conversation", p.ConversationID)
		if err != nil {
			return false, nil, err
		}
		var asBot *string
		if p.AsBotID != nil && *p.AsBotID != "" {
			r, err := w.store.ResolveRemoteIDStrict(ctx, "member", *p.AsBotID)
			if err != nil {
				return false, nil, err
			}
			asBot = &r
		}
		_, err = w.client.UpdateConversation(ctx, convID, WireUpdateConversationRequest{
			Name:         p.Name,
			Topic:        p.Topic,
			AsBotID:      asBot,
			Discoverable: p.Discoverable,
		})
		return false, nil, err

	case OutboxOpAddMembers:
		var p outboxAddMembersPayload
		if err := json.Unmarshal([]byte(item.PayloadJSON), &p); err != nil {
			return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: err.Error()}
		}
		convID, err := w.store.ResolveRemoteIDStrict(ctx, "conversation", p.ConversationID)
		if err != nil {
			return false, nil, err
		}
		mids := make([]string, 0, len(p.MemberIDs))
		for _, m := range p.MemberIDs {
			resolved, err := w.store.ResolveRemoteIDStrict(ctx, "member", m)
			if err != nil {
				return false, nil, err
			}
			mids = append(mids, resolved)
		}
		var asBot *string
		if p.AsBotID != nil && *p.AsBotID != "" {
			r, err := w.store.ResolveRemoteIDStrict(ctx, "member", *p.AsBotID)
			if err != nil {
				return false, nil, err
			}
			asBot = &r
		}
		_, _, err = w.client.AddConversationMembers(ctx, convID, WireAddMembersRequest{
			MemberIDs: mids,
			AsBotID:   asBot,
		}, item.IdempotencyKey)
		return false, nil, err

	case OutboxOpRemoveMember:
		var p outboxRemoveMemberPayload
		if err := json.Unmarshal([]byte(item.PayloadJSON), &p); err != nil {
			return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: err.Error()}
		}
		convID, err := w.store.ResolveRemoteIDStrict(ctx, "conversation", p.ConversationID)
		if err != nil {
			return false, nil, err
		}
		mid, err := w.store.ResolveRemoteIDStrict(ctx, "member", p.MemberID)
		if err != nil {
			return false, nil, err
		}
		var asBot *string
		if p.AsBotID != nil && *p.AsBotID != "" {
			r, err := w.store.ResolveRemoteIDStrict(ctx, "member", *p.AsBotID)
			if err != nil {
				return false, nil, err
			}
			asBot = &r
		}
		_, err = w.client.RemoveConversationMember(ctx, convID, mid, asBot)
		return false, nil, err

	case OutboxOpMarkRead:
		var p outboxMarkReadPayload
		if err := json.Unmarshal([]byte(item.PayloadJSON), &p); err != nil {
			return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: err.Error()}
		}
		convID, err := w.store.ResolveRemoteIDStrict(ctx, "conversation", p.ConversationID)
		if err != nil {
			return false, nil, err
		}
		msgID, err := w.store.ResolveRemoteIDStrict(ctx, "message", p.LastReadMessageID)
		if err != nil {
			return false, nil, err
		}
		_, err = w.client.MarkRead(ctx, convID, WireMarkReadRequest{
			LastReadMessageID: msgID,
		})
		return false, nil, err

	case OutboxOpToggleReaction:
		var p outboxToggleReactionPayload
		if err := json.Unmarshal([]byte(item.PayloadJSON), &p); err != nil {
			return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: err.Error()}
		}
		convID, err := w.store.ResolveRemoteIDStrict(ctx, "conversation", p.ConversationID)
		if err != nil {
			return false, nil, err
		}
		msgID, err := w.store.ResolveRemoteIDStrict(ctx, "message", p.MessageID)
		if err != nil {
			return false, nil, err
		}
		_, err = w.client.ToggleReaction(ctx, convID, msgID, WireToggleReactionRequest{Emoji: p.Emoji, On: p.On, AsBotID: p.AsBotID})
		return false, nil, err

	default:
		return false, nil, &ServerError{Status: 400, Code: CodeInvalidArgument, Message: fmt.Sprintf("unknown outbox op %q", item.Operation)}
	}
}

func extractOutboxLocalMessageID(item OutboxItem) string {
	if item.Operation != OutboxOpSendMessage {
		return ""
	}
	var p outboxSendMessagePayload
	if json.Unmarshal([]byte(item.PayloadJSON), &p) == nil {
		return p.LocalMessageID
	}
	return ""
}

func isOutboxRetryable(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrStaleEnrollment) {
		return false
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	if se, ok := AsServerError(err); ok {
		return se.Retryable()
	}
	return true
}
