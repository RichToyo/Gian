package im

import (
	"context"
	"crypto/ed25519"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type capturedWSLog struct {
	level slog.Level
	msg   string
	attrs map[string]slog.Value
}

type wsLogCaptureHandler struct {
	mu      sync.Mutex
	records []capturedWSLog
	notify  chan capturedWSLog
}

func newWSLogCaptureHandler() *wsLogCaptureHandler {
	return &wsLogCaptureHandler{notify: make(chan capturedWSLog, 32)}
}

func (h *wsLogCaptureHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *wsLogCaptureHandler) Handle(_ context.Context, r slog.Record) error {
	entry := capturedWSLog{
		level: r.Level,
		msg:   r.Message,
		attrs: make(map[string]slog.Value, r.NumAttrs()),
	}
	r.Attrs(func(a slog.Attr) bool {
		entry.attrs[a.Key] = a.Value.Resolve()
		return true
	})
	h.mu.Lock()
	h.records = append(h.records, entry)
	h.mu.Unlock()
	select {
	case h.notify <- entry:
	default:
	}
	return nil
}

func (h *wsLogCaptureHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *wsLogCaptureHandler) WithGroup(string) slog.Handler      { return h }

func waitForReconnectLog(t *testing.T, ctx context.Context, h *wsLogCaptureHandler) capturedWSLog {
	t.Helper()
	for {
		select {
		case rec := <-h.notify:
			if rec.msg == "im ws disconnected, scheduling reconnect" {
				return rec
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for reconnect log: %v", ctx.Err())
		}
	}
}

func newTestWSCompanyClient(t *testing.T, baseURL string) *CompanyClient {
	t.Helper()
	cli, err := NewCompanyClient(CompanyClientOptions{BaseURL: baseURL})
	if err != nil {
		t.Fatalf("NewCompanyClient: %v", err)
	}
	_, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	cli.SetCredentials("dev_ws_test", "mem_ws_test", priv)
	return cli
}

func newPollTestClient(t *testing.T, drop <-chan struct{}, hint func(context.Context, uint64) (uint64, error)) *WSClient {
	t.Helper()
	upgrader := websocket.Upgrader{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.WriteJSON(WSReplayCompleteFrame{Type: "replay.complete", ThroughSeq: 1})
		select {
		case <-drop:
		case <-t.Context().Done():
		}
	}))
	t.Cleanup(srv.Close)
	return NewWSClient(WSClientOptions{
		Client:       newTestWSCompanyClient(t, srv.URL),
		PollFallback: time.Millisecond,
		Callbacks:    WSClientCallbacks{OnWakeHint: hint},
	})
}

func TestWSFallbackStopsOnTerminalError(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want ConnectionState
	}{
		{"revoked", &ServerError{Code: CodeAuthDeviceRevoked}, ConnAuthFailed},
		{"stale", ErrStaleEnrollment, ConnDisconnected},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repeated := make(chan struct{})
			var polls int
			w := newPollTestClient(t, nil, func(_ context.Context, seq uint64) (uint64, error) {
				if seq != 0 {
					return seq, nil
				}
				polls++
				if polls == 2 {
					close(repeated)
				}
				return 0, tc.err
			})
			w.Start(t.Context())
			defer w.Stop()
			select {
			case <-repeated:
				t.Fatal("polled again after terminal fallback error")
			case <-w.done:
				if w.State() != tc.want {
					t.Fatalf("state = %v, want %v", w.State(), tc.want)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("terminal fallback error did not stop the loop")
			}
		})
	}
}

func TestWSDisconnectCancelsInFlightPoll(t *testing.T) {
	drop := make(chan struct{})
	disconnect := sync.OnceFunc(func() { close(drop) })
	w := newPollTestClient(t, drop, func(ctx context.Context, seq uint64) (uint64, error) {
		if seq != 0 {
			return seq, nil
		}
		disconnect()
		<-ctx.Done()
		return 0, ctx.Err()
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	_, connected, err := w.runSingleSession(ctx)
	if !connected || err == nil || ctx.Err() != nil {
		t.Fatalf("disconnect should drain poll before parent timeout: connected=%v, err=%v, parent=%v", connected, err, ctx.Err())
	}
}

func TestWSFatalExitReleasesLoopContext(t *testing.T) {
	var loopCtx context.Context
	w := newPollTestClient(t, nil, func(context.Context, uint64) (uint64, error) {
		return 0, &ServerError{Code: CodeAuthDeviceRevoked}
	})
	w.cb.GetLastSeq = func(ctx context.Context) (uint64, error) {
		loopCtx = ctx
		return 0, nil
	}
	w.Start(t.Context())
	defer w.Stop()
	select {
	case <-w.done:
		if w.State() != ConnAuthFailed || loopCtx.Err() == nil {
			t.Fatalf("state=%v, loop context error=%v", w.State(), loopCtx.Err())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("fatal session did not exit")
	}
}

func TestWSClientBackoffDoesNotResetOnHelloUntilConnConnected(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	var connNum atomic.Int32
	connectedCh := make(chan struct{}, 1)
	dropConnectedConn := make(chan struct{})

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()

		n := connNum.Add(1)
		_ = conn.WriteJSON(map[string]any{"type": "hello", "heartbeat_interval_ms": 60000})
		_ = conn.WriteJSON(map[string]any{"type": "replay.complete", "through_seq": 1})

		if n == 4 {
			select {
			case <-dropConnectedConn:
				return
			case <-ctx.Done():
				return
			}
		}
		<-ctx.Done()
	}))
	defer srv.Close()

	logHandler := newWSLogCaptureHandler()
	var syncCalls atomic.Int32
	wsc := NewWSClient(WSClientOptions{
		Client:       newTestWSCompanyClient(t, srv.URL),
		Logger:       slog.New(logHandler),
		BaseBackoff:  20 * time.Millisecond,
		MaxBackoff:   200 * time.Millisecond,
		PollFallback: time.Hour,
		Callbacks: WSClientCallbacks{
			GetLastSeq: func(context.Context) (uint64, error) { return 0, nil },
			OnWakeHint: func(context.Context, uint64) (uint64, error) {
				if syncCalls.Add(1) <= 3 {
					return 0, errors.New("poison-pill sqlite constraint failed")
				}
				return 1, nil
			},
			OnStateChange: func(state ConnectionState, _ error) {
				if state == ConnConnected {
					select {
					case connectedCh <- struct{}{}:
					default:
					}
				}
			},
		},
	})
	wsc.Start(ctx)
	defer wsc.Stop()

	type expectedBound struct {
		attempt int64
		minD    time.Duration
		maxD    time.Duration
	}
	// With BaseBackoff=20ms and +/-25% jitter, consecutive bounds are strictly disjoint.
	for _, want := range []expectedBound{
		{attempt: 1, minD: 15 * time.Millisecond, maxD: 25 * time.Millisecond},
		{attempt: 2, minD: 30 * time.Millisecond, maxD: 50 * time.Millisecond},
		{attempt: 3, minD: 60 * time.Millisecond, maxD: 100 * time.Millisecond},
	} {
		rec := waitForReconnectLog(t, ctx, logHandler)
		if rec.level != slog.LevelWarn {
			t.Fatalf("attempt %d: expected WARN log level, got %s", want.attempt, rec.level)
		}
		if got := rec.attrs["had_connected"].Bool(); got {
			t.Fatalf("attempt %d: expected had_connected=false after failed replay, got true", want.attempt)
		}
		if got := rec.attrs["attempt"].Int64(); got != want.attempt {
			t.Fatalf("expected attempt=%d, got %d", want.attempt, got)
		}
		delay := rec.attrs["delay"].Duration()
		if delay < want.minD || delay > want.maxD {
			t.Fatalf("attempt %d: expected delay in [%v, %v], got %v", want.attempt, want.minD, want.maxD, delay)
		}
		if errStr := rec.attrs["error"].String(); !strings.Contains(errStr, "poison-pill sqlite constraint failed") {
			t.Fatalf("attempt %d: expected sync error in log, got %q", want.attempt, errStr)
		}
	}

	// 4th attempt succeeds replay.complete and reaches ConnConnected.
	select {
	case <-connectedCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for ConnConnected")
	}

	// Drop the healthy connection and verify backoff resets to attempt=1.
	close(dropConnectedConn)
	resetRec := waitForReconnectLog(t, ctx, logHandler)
	if resetRec.level != slog.LevelWarn {
		t.Fatalf("post-connected disconnect: expected WARN log level, got %s", resetRec.level)
	}
	if !resetRec.attrs["had_connected"].Bool() {
		t.Fatal("post-connected disconnect: expected had_connected=true")
	}
	if got := resetRec.attrs["attempt"].Int64(); got != 1 {
		t.Fatalf("post-connected disconnect: expected attempt reset to 1, got %d", got)
	}
	resetDelay := resetRec.attrs["delay"].Duration()
	if resetDelay < 15*time.Millisecond || resetDelay > 25*time.Millisecond {
		t.Fatalf("post-connected disconnect: expected delay reset to [15ms, 25ms], got %v", resetDelay)
	}
}

func TestWSClientBackoffDoesNotResetOnHelloOnlyDisconnect(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		_ = conn.WriteJSON(map[string]any{"type": "hello", "heartbeat_interval_ms": 60000})
		_ = conn.Close()
	}))
	defer srv.Close()

	var sawConnected atomic.Bool
	logHandler := newWSLogCaptureHandler()
	wsc := NewWSClient(WSClientOptions{
		Client:       newTestWSCompanyClient(t, srv.URL),
		Logger:       slog.New(logHandler),
		BaseBackoff:  15 * time.Millisecond,
		MaxBackoff:   120 * time.Millisecond,
		PollFallback: time.Hour,
		Callbacks: WSClientCallbacks{
			OnStateChange: func(state ConnectionState, _ error) {
				if state == ConnConnected {
					sawConnected.Store(true)
				}
			},
		},
	})
	wsc.Start(ctx)
	defer wsc.Stop()

	for _, wantAttempt := range []int64{1, 2} {
		rec := waitForReconnectLog(t, ctx, logHandler)
		if rec.level != slog.LevelWarn {
			t.Fatalf("attempt %d: expected WARN, got %s", wantAttempt, rec.level)
		}
		if rec.attrs["had_connected"].Bool() {
			t.Fatalf("attempt %d: expected had_connected=false when replay.complete never arrived", wantAttempt)
		}
		if got := rec.attrs["attempt"].Int64(); got != wantAttempt {
			t.Fatalf("expected attempt=%d, got %d", wantAttempt, got)
		}
	}
	if sawConnected.Load() {
		t.Fatal("expected ConnConnected not to be reached without replay.complete")
	}
}
