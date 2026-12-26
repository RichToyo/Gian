package im

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const (
	wsCloseAuthRevoked = 4001
	wsCloseProtocolErr = 4002
)

// WSClientCallbacks defines handlers invoked by the resilient /v1/ws client.
// Per PR #17 (P1-1), WS frames are treated STRICTLY as low-latency wake/invalidation
// hints driving ordered REST GET /v1/events catch-up, NEVER as authoritative commits.
type WSClientCallbacks struct {
	// GetLastSeq returns the last durably committed remote event seq from SQLite.
	GetLastSeq func(ctx context.Context) (uint64, error)
	// OnWakeHint is invoked whenever WS hello/replay.complete/event frames indicate
	// new server events may be available. It triggers serialized REST SyncEvents and
	// returns the durably committed seq after catch-up.
	OnWakeHint func(ctx context.Context, observedSeq uint64) (uint64, error)
	// OnStateChange notifies when the remote connection state transitions.
	OnStateChange func(state ConnectionState, err error)
	// OnAskEvent notifies when an ask.* WS event frame (such as ask.answered) arrives.
	OnAskEvent func(eventType string)
}

// WSClientOptions configures the resilient Gian-IM /v1/ws client.
type WSClientOptions struct {
	Client           *CompanyClient
	EnrollmentID     string
	Callbacks        WSClientCallbacks
	Dialer           *websocket.Dialer
	Logger           *slog.Logger
	BaseBackoff      time.Duration
	MaxBackoff       time.Duration
	PingInterval     time.Duration
	PongTimeout      time.Duration
	HandshakeTimeout time.Duration
	PollFallback     time.Duration
}

// WSClient maintains a resilient, Ed25519-authenticated /v1/ws hint connection to
// Gian-IM with exponential backoff + jitter, ping/pong liveness, periodic REST
// poll fallback, fatal auth termination, and leak-free context shutdown.
type WSClient struct {
	client           *CompanyClient
	enrollmentID     string
	cb               WSClientCallbacks
	dialer           *websocket.Dialer
	logger           *slog.Logger
	baseBackoff      time.Duration
	maxBackoff       time.Duration
	pingInterval     time.Duration
	pongTimeout      time.Duration
	handshakeTimeout time.Duration
	pollFallback     time.Duration

	mu       sync.Mutex
	running  bool
	cancel   context.CancelFunc
	done     chan struct{}
	state    ConnectionState
	lastSeq  atomic.Uint64
	activeCo *websocket.Conn
}

// NewWSClient creates a new resilient /v1/ws wake-hint sync client.
func NewWSClient(opts WSClientOptions) *WSClient {
	baseBackoff := opts.BaseBackoff
	if baseBackoff <= 0 {
		baseBackoff = 500 * time.Millisecond
	}
	maxBackoff := opts.MaxBackoff
	if maxBackoff <= 0 {
		maxBackoff = 30 * time.Second
	}
	pingInterval := opts.PingInterval
	if pingInterval <= 0 {
		pingInterval = 25 * time.Second
	}
	pongTimeout := opts.PongTimeout
	if pongTimeout <= 0 {
		pongTimeout = 10 * time.Second
	}
	handshakeTimeout := opts.HandshakeTimeout
	if handshakeTimeout <= 0 {
		handshakeTimeout = 10 * time.Second
	}
	pollFallback := opts.PollFallback
	if pollFallback <= 0 {
		pollFallback = 15 * time.Second
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	dialer := opts.Dialer
	if dialer == nil {
		dialer = &websocket.Dialer{
			Proxy:            http.ProxyFromEnvironment,
			HandshakeTimeout: handshakeTimeout,
		}
	}
	return &WSClient{
		client:           opts.Client,
		enrollmentID:     opts.EnrollmentID,
		cb:               opts.Callbacks,
		dialer:           dialer,
		logger:           logger,
		baseBackoff:      baseBackoff,
		maxBackoff:       maxBackoff,
		pingInterval:     pingInterval,
		pongTimeout:      pongTimeout,
		handshakeTimeout: handshakeTimeout,
		pollFallback:     pollFallback,
		state:            ConnDisconnected,
	}
}

// State returns the current connection state.
func (w *WSClient) State() ConnectionState {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.state
}

// LastSeq returns the highest durably synced remote seq observed by this client.
func (w *WSClient) LastSeq() uint64 {
	return w.lastSeq.Load()
}

// Start launches the background /v1/ws connect/reconnect loop.
func (w *WSClient) Start(parentCtx context.Context) {
	w.mu.Lock()
	if w.running {
		w.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(parentCtx)
	if w.enrollmentID != "" {
		ctx = WithExpectedEnrollment(ctx, w.enrollmentID)
	}
	done := make(chan struct{})
	w.running = true
	w.cancel = cancel
	w.done = done
	w.mu.Unlock()

	go w.runLoop(ctx, done)
}

// Cancel signals the /v1/ws loop to terminate and closes any active socket without
// waiting for the loop goroutine to exit. Safe to call from inside WS callbacks
// (e.g., OnWakeHint or OnStateChange) without self-deadlocking; callers shutting down
// the service should still call Stop() to wait for goroutine exit.
func (w *WSClient) Cancel() {
	w.mu.Lock()
	if !w.running {
		w.mu.Unlock()
		return
	}
	cancel := w.cancel
	conn := w.activeCo
	w.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if conn != nil {
		_ = conn.Close()
	}
}

// Stop cancels the /v1/ws loop, closes any active socket, and waits until all
// goroutines have exited cleanly.
func (w *WSClient) Stop() {
	w.mu.Lock()
	if !w.running {
		w.mu.Unlock()
		return
	}
	cancel := w.cancel
	done := w.done
	conn := w.activeCo
	w.mu.Unlock()

	cancel()
	if conn != nil {
		_ = conn.Close()
	}
	<-done
}

func (w *WSClient) setState(next ConnectionState, err error) {
	w.mu.Lock()
	changed := w.state != next || err != nil
	w.state = next
	w.mu.Unlock()

	if changed && w.cb.OnStateChange != nil {
		w.cb.OnStateChange(next, err)
	}
}

func (w *WSClient) runLoop(ctx context.Context, done chan struct{}) {
	defer func() {
		w.mu.Lock()
		w.cancel()
		w.running = false
		w.cancel = nil
		w.activeCo = nil
		w.mu.Unlock()
		close(done)
	}()

	attempt := 0
	for {
		if ctx.Err() != nil {
			w.setState(ConnDisconnected, nil)
			return
		}

		if attempt == 0 {
			w.setState(ConnConnecting, nil)
		} else {
			w.setState(ConnReconnecting, nil)
		}

		fatalAuth, resetBackoff, err := w.runSingleSession(ctx)
		if ctx.Err() != nil || errors.Is(err, ErrStaleEnrollment) {
			w.setState(ConnDisconnected, nil)
			return
		}
		if fatalAuth {
			w.setState(ConnAuthFailed, err)
			return
		}

		if resetBackoff {
			attempt = 0
		}
		delay := w.backoffDelay(attempt)
		attempt++
		w.logger.Warn("im ws disconnected, scheduling reconnect",
			"attempt", attempt,
			"delay", delay,
			"had_connected", resetBackoff,
			"error", err,
		)

		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			w.setState(ConnDisconnected, nil)
			return
		case <-timer.C:
		}
	}
}

func (w *WSClient) backoffDelay(attempt int) time.Duration {
	delay := w.baseBackoff
	for i := 0; i < attempt && delay < w.maxBackoff; i++ {
		delay *= 2
		if delay > w.maxBackoff {
			delay = w.maxBackoff
			break
		}
	}
	jitterSpan := int64(delay) / 2
	if jitterSpan > 0 {
		offset := rand.Int64N(jitterSpan) - jitterSpan/2
		delay += time.Duration(offset)
	}
	if delay < 10*time.Millisecond {
		delay = 10 * time.Millisecond
	}
	return delay
}

func (w *WSClient) triggerSyncHint(ctx context.Context, observedSeq uint64) (bool, error) {
	if w.cb.OnWakeHint == nil {
		return false, nil
	}
	committed, err := w.cb.OnWakeHint(ctx, observedSeq)
	if err != nil {
		if se, ok := AsServerError(err); ok && se.Code.IsAuthTerminal() {
			return true, err
		}
		return false, err
	}
	if committed > w.lastSeq.Load() {
		w.lastSeq.Store(committed)
	}
	return false, nil
}

func (w *WSClient) runSingleSession(ctx context.Context) (fatalAuth bool, hadConnected bool, err error) {
	afterSeq := w.lastSeq.Load()
	if w.cb.GetLastSeq != nil {
		if stored, seqErr := w.cb.GetLastSeq(ctx); seqErr == nil {
			afterSeq = stored
			w.lastSeq.Store(stored)
		}
	}

	wsURL, headers, err := w.client.BuildWSRequestWithContext(ctx, afterSeq)
	if err != nil {
		return false, false, err
	}

	conn, resp, err := w.dialer.DialContext(ctx, wsURL, headers)
	if err != nil {
		if resp != nil {
			defer resp.Body.Close()
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
			se := decodeServerError(resp.StatusCode, raw)
			if se.Code.IsAuthTerminal() {
				return true, false, se
			}
			if se.Code == CodeAuthTimestampSkew {
				if dateHdr := resp.Header.Get("Date"); dateHdr != "" {
					if st, perr := http.ParseTime(dateHdr); perr == nil {
						w.client.AdjustClockOffset(st)
					}
				}
			}
			return false, false, se
		}
		return false, false, err
	}

	w.mu.Lock()
	w.activeCo = conn
	w.mu.Unlock()
	defer func() {
		w.mu.Lock()
		if w.activeCo == conn {
			w.activeCo = nil
		}
		w.mu.Unlock()
	}()

	ctx, endSession := context.WithCancelCause(ctx)
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		<-ctx.Done()
		_ = conn.Close()
	}()

	conn.SetReadLimit(MaxResponseBytes)
	w.setState(ConnSyncing, nil)

	var writeMu sync.Mutex
	pingStop := make(chan struct{})
	pingDone := make(chan struct{})
	pingPeriod := w.pingInterval
	pongWait := w.pongTimeout

	// Bounded periodic REST poll fallback for missed WS wake hints (PR #17).
	pollDone := make(chan struct{})
	go func() {
		defer close(pollDone)
		ticker := time.NewTicker(w.pollFallback)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if ctx.Err() == nil && w.State() == ConnConnected {
					if fatal, pollErr := w.triggerSyncHint(ctx, 0); pollErr != nil && ctx.Err() == nil {
						if fatal || errors.Is(pollErr, ErrStaleEnrollment) {
							endSession(pollErr)
							return
						}
						w.logger.Warn("im ws poll fallback sync failed", "error", pollErr)
					}
				}
			}
		}
	}()
	defer func() {
		endSession(nil)
		<-watchDone
		<-pollDone
		// Preserve the poll's terminal error over the resulting socket read error.
		cause := context.Cause(ctx)
		if se, ok := AsServerError(cause); ok && se.Code.IsAuthTerminal() {
			fatalAuth, err = true, cause
		} else if errors.Is(cause, ErrStaleEnrollment) {
			err = cause
		}
	}()

	var pingStarted bool
	startPinger := func(interval time.Duration) {
		if pingStarted {
			return
		}
		pingStarted = true
		if interval <= 0 {
			interval = pingPeriod
		}
		go func() {
			defer close(pingDone)
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-pingStop:
					return
				case <-ctx.Done():
					return
				case now := <-ticker.C:
					frame, _ := json.Marshal(WSPingPongFrame{
						Type: "ping",
						TS:   now.UTC().UnixMilli(),
					})
					writeMu.Lock()
					_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
					werr := conn.WriteMessage(websocket.TextMessage, frame)
					writeMu.Unlock()
					if werr != nil {
						_ = conn.Close()
						return
					}
				}
			}
		}()
	}
	defer func() {
		close(pingStop)
		if pingStarted {
			<-pingDone
		}
	}()

	idleTimeout := 3*pingPeriod + pongWait

	for {
		_ = conn.SetReadDeadline(time.Now().Add(idleTimeout))
		msgType, raw, readErr := conn.ReadMessage()
		if readErr != nil {
			var ce *websocket.CloseError
			if errors.As(readErr, &ce) && ce.Code == wsCloseAuthRevoked {
				return true, hadConnected, fmt.Errorf("im ws auth revoked: %w", readErr)
			}
			return false, hadConnected, readErr
		}
		if msgType != websocket.TextMessage {
			continue
		}

		var envelope struct {
			Type string `json:"type"`
			Seq  uint64 `json:"seq"`
		}
		if err := json.Unmarshal(raw, &envelope); err != nil {
			return false, hadConnected, fmt.Errorf("im ws malformed frame: %w", err)
		}

		switch envelope.Type {
		case "hello":
			var hello WSHelloFrame
			if err := json.Unmarshal(raw, &hello); err != nil {
				return false, hadConnected, fmt.Errorf("im ws decode hello: %w", err)
			}
			if !hello.ServerTime.IsZero() {
				w.client.AdjustClockOffset(hello.ServerTime.Time)
			}
			if hello.HeartbeatIntervalMs > 0 {
				hb := time.Duration(hello.HeartbeatIntervalMs) * time.Millisecond
				if w.pingInterval < hb {
					hb = w.pingInterval
				}
				pingPeriod = hb
				idleTimeout = 3*pingPeriod + pongWait
			}
			startPinger(pingPeriod)

		case "replay.complete":
			var rc WSReplayCompleteFrame
			if err := json.Unmarshal(raw, &rc); err != nil {
				return false, hadConnected, fmt.Errorf("im ws decode replay.complete: %w", err)
			}
			// Always perform ordered REST catch-up before declaring connected (P1-1 / PR #17).
			if authFatal, syncErr := w.triggerSyncHint(ctx, rc.ThroughSeq); syncErr != nil {
				return authFatal, hadConnected, fmt.Errorf("im ws replay REST catch-up failed: %w", syncErr)
			}
			hadConnected = true
			w.setState(ConnConnected, nil)

		case "pong":
			// Liveness deadline already refreshed on ReadMessage.

		case "ping":
			var ping WSPingPongFrame
			if json.Unmarshal(raw, &ping) == nil {
				pongBytes, _ := json.Marshal(WSPingPongFrame{Type: "pong", TS: ping.TS})
				writeMu.Lock()
				_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
				_ = conn.WriteMessage(websocket.TextMessage, pongBytes)
				writeMu.Unlock()
			}

		case "error":
			var ef WSErrorFrame
			if err := json.Unmarshal(raw, &ef); err == nil {
				se := &ServerError{Status: ef.Code.HTTPStatus(), Code: ef.Code, Message: ef.Message}
				if ef.Fatal && ef.Code.IsAuthTerminal() {
					return true, hadConnected, se
				}
				if ef.Fatal {
					return false, hadConnected, se
				}
			}

		case string(WireEventMessageCreated),
			string(WireEventConversationCreated),
			string(WireEventConversationUpdated),
			string(WireEventMemberUpdated),
			string(WireEventReadUpdated),
			string(WireEventReactionUpdated):
			// P1-1: Never commit WS event payloads directly! Treat strictly as a low-latency
			// wake hint triggering serialized REST GET /v1/events?after_seq=... catch-up.
			// Note: reaction.updated persistence is handled in Track D; we advance the cursor
			// without failing or dropping events.
			if envelope.Seq > w.lastSeq.Load() {
				if authFatal, syncErr := w.triggerSyncHint(ctx, envelope.Seq); syncErr != nil {
					return authFatal, hadConnected, fmt.Errorf("im ws hint REST sync failed: %w", syncErr)
				}
			}

		default:
			if strings.HasPrefix(envelope.Type, "ask.") {
				if (envelope.Type == string(WireEventAskAnswered) || envelope.Type == string(WireEventAskUpdated)) && w.cb.OnAskEvent != nil {
					w.cb.OnAskEvent(envelope.Type)
				}
				if envelope.Seq > w.lastSeq.Load() {
					if authFatal, syncErr := w.triggerSyncHint(ctx, envelope.Seq); syncErr != nil {
						return authFatal, hadConnected, fmt.Errorf("im ws hint REST sync failed: %w", syncErr)
					}
				}
			}
		}
	}
}
