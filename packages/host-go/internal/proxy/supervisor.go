package proxy

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	defaultStderrRingBytes = 64 * 1024
	defaultShutdownGrace   = 2 * time.Second
	defaultTermGrace       = 2 * time.Second
	defaultKillGrace       = 2 * time.Second
	defaultWriteTimeout    = 5 * time.Second
	defaultHostName        = "gian-host"
	defaultHostVersion     = "0.8.5"
)

// StderrRingBuffer is a thread-safe bounded circular buffer for proxy stderr diagnostics.
type StderrRingBuffer struct {
	mu   sync.Mutex
	buf  []byte
	cap  int
	pos  int
	full bool
}

// NewStderrRingBuffer creates a ring buffer capped at capacity bytes.
func NewStderrRingBuffer(capacity int) *StderrRingBuffer {
	if capacity <= 0 {
		capacity = defaultStderrRingBytes
	}
	return &StderrRingBuffer{
		buf: make([]byte, capacity),
		cap: capacity,
	}
}

// Write appends p into the ring buffer, overwriting oldest bytes when full.
func (r *StderrRingBuffer) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := len(p)
	if n == 0 {
		return 0, nil
	}
	if n >= r.cap {
		copy(r.buf, p[n-r.cap:])
		r.pos = 0
		r.full = true
		return n, nil
	}
	first := min(n, r.cap-r.pos)
	copy(r.buf[r.pos:], p[:first])
	rem := n - first
	if rem > 0 {
		copy(r.buf[0:], p[first:])
	}
	r.pos = (r.pos + n) % r.cap
	if first < n || (r.pos == 0 && n > 0) {
		r.full = true
	}
	return n, nil
}

// String returns the chronological captured stderr contents (redacted for safe surfacing).
func (r *StderrRingBuffer) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var raw string
	if !r.full {
		raw = string(r.buf[:r.pos])
	} else {
		out := make([]byte, r.cap)
		n := copy(out, r.buf[r.pos:])
		copy(out[n:], r.buf[:r.pos])
		raw = string(out)
	}
	return RedactDiagnosticText(raw)
}

// NotificationHandler receives validated server->host notifications.
type NotificationHandler func(*Notification)

// SessionFault identifies a session-scoped protocol or notification fault together
// with the originating proxy client and stream generation so callers can verify
// ownership before mutating session state (P0-01).
type SessionFault struct {
	Client    *Client
	SessionID string
	StreamID  string
	Err       error
}

// SessionFaultHandler receives session-scoped protocol/notification faults without killing shared proxies (P0-01, P1-01).
type SessionFaultHandler func(fault SessionFault)

// ExitInfo describes how a proxy child process terminated.
type ExitInfo struct {
	Client     *Client
	PID        int
	ExitCode   int
	Err        error
	StderrTail string
	Unexpected bool
}

// ExitHandler is invoked when a proxy child process exits.
type ExitHandler func(ExitInfo)

// SpawnSpec configures spawning a Proxy v2.x subprocess.
type SpawnSpec struct {
	Command         string
	Args            []string
	WorkDir         string
	BaseEnv         []string // defaults to os.Environ()
	EnvOptions      ProxyEnvOptions
	HostName        string
	HostVersion     string
	Locale          string
	MaxLineBytes    int
	StderrRingBytes int
	ShutdownGrace   time.Duration
	TermGrace       time.Duration
	KillGrace       time.Duration
	WriteTimeout    time.Duration
	CallLimit       time.Duration // replaces the limit of every call; for tests
	OnNotification  NotificationHandler
	OnSessionFault  SessionFaultHandler
	// Hold new streams until their owner calls ActivateStream after live publication.
	DeferStreamNotifications bool
	OnExit                   ExitHandler
}

type pendingRPC struct {
	method     string
	turnStream string
	ch         chan rpcResponseResult
}

type rpcResponseResult struct {
	result      json.RawMessage
	err         error
	streamFault bool
}

type outboundWrite struct {
	data    []byte
	done    chan error
	mu      sync.Mutex
	expired bool
	started bool
}

type streamSeqState struct {
	sessionID     string
	opening       *streamBuffer
	lastSequence  int
	seenEventIDs  map[string]string // eventId -> canonical fingerprint for idempotent duplicate handling (P1-10)
	terminalTurns map[string]bool
}

var errCanonicalDuplicate = errors.New("proxy: canonical duplicate notification")

// Client supervises a single Proxy v2.x child process over NDJSON JSON-RPC 2.0.
type Client struct {
	spec           SpawnSpec
	cmd            *exec.Cmd
	pid            int
	pgid           int
	hostBindingKey string

	stdinFile  *os.File
	stdoutFile *os.File
	stderrFile *os.File
	stderrBuf  *StderrRingBuffer

	writeCh    chan *outboundWrite
	writeStop  chan struct{}
	writeOnce  sync.Once
	maxLineLen int

	reqSeq atomic.Uint64

	mu              sync.RWMutex
	initialized     bool
	initResult      InitializeResult
	pending         map[string]*pendingRPC
	expiredIDs      map[string]struct{} // timed-out/cancelled req IDs distinguished from unsolicited unknown IDs (P1-02)
	timedOutCreates map[string]string   // reqID -> sessionID for late session.create cleanup (P1-04, P1-05)
	streams         map[string]*streamSeqState
	opening         map[string]*streamBuffer // session ID, before the RPC returns a stream ID
	retired         map[string]struct{}      // stream IDs are never reusable on this connection
	closed          bool
	shuttingDown    bool
	exitErr         error
	exitCode        int

	escalationAttempted atomic.Bool
	leaderDone          chan struct{}
	waitDone            chan struct{}
	readDone            chan struct{}
	stderrDone          chan struct{}
}

// ProbeOutput runs a one-shot CommandContext probe, bounding the pipe drain
// even when the leader exits before its descendants.
func ProbeOutput(cmd *exec.Cmd) ([]byte, error) {
	configureProcessGroup(cmd)
	cmd.WaitDelay = 200 * time.Millisecond
	out, err := cmd.Output()
	// WaitDelay only closes inherited pipes. A nonzero exit also masks
	// ErrWaitDelay, so clean up the group on either kind of failure.
	if err != nil && cmd.ProcessState != nil && cmd.Cancel != nil {
		_ = cmd.Cancel()
	}
	return out, err
}

// Spawn starts a proxy child process in its own process group (Setpgid: true)
// with sanitized environment variables (consolidated with M1 config.ProxyChildEnvironment)
// and explicit os.Pipe FDs so leader exit never deadlocks on inherited descendant pipes (P1-04).
func Spawn(ctx context.Context, spec SpawnSpec) (*Client, error) {
	if strings.TrimSpace(spec.Command) == "" {
		return nil, fmt.Errorf("proxy: command is required")
	}
	if spec.HostName == "" {
		spec.HostName = defaultHostName
	}
	if spec.HostVersion == "" {
		spec.HostVersion = defaultHostVersion
	}
	if spec.ShutdownGrace <= 0 {
		spec.ShutdownGrace = defaultShutdownGrace
	}
	if spec.TermGrace <= 0 {
		spec.TermGrace = defaultTermGrace
	}
	if spec.KillGrace <= 0 {
		spec.KillGrace = defaultKillGrace
	}
	if spec.WriteTimeout <= 0 {
		spec.WriteTimeout = defaultWriteTimeout
	}
	maxLine := spec.MaxLineBytes
	if maxLine <= 0 {
		maxLine = MaxNDJSONLineBytes
	}

	baseEnv := spec.BaseEnv
	if baseEnv == nil {
		baseEnv = os.Environ()
	}

	childEnv, bindingKey, err := BuildProxyChildEnv(baseEnv, spec.EnvOptions)
	if err != nil {
		return nil, err
	}
	// Startup follows the caller, but a shared child's lifetime does not.
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	// Explicit os.Pipe() decouples cmd.Wait() from pipe EOF when grandchildren inherit FDs (P1-04).
	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		return nil, fmt.Errorf("proxy: stdin pipe: %w", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		return nil, fmt.Errorf("proxy: stdout pipe: %w", err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return nil, fmt.Errorf("proxy: stderr pipe: %w", err)
	}

	cmd := exec.Command(spec.Command, spec.Args...)
	if spec.WorkDir != "" {
		cmd.Dir = spec.WorkDir
	}
	cmd.Env = childEnv
	cmd.Stdin = stdinR
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	configureProcessGroup(cmd)

	if err := cmd.Start(); err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		return nil, fmt.Errorf("proxy: start %s: %w", spec.Command, err)
	}

	// Close child-side ends in parent immediately so EOF reflects child/group closure only.
	_ = stdinR.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()

	pid := cmd.Process.Pid
	c := &Client{
		spec:            spec,
		cmd:             cmd,
		pid:             pid,
		pgid:            pid,
		hostBindingKey:  bindingKey,
		stdinFile:       stdinW,
		stdoutFile:      stdoutR,
		stderrFile:      stderrR,
		stderrBuf:       NewStderrRingBuffer(spec.StderrRingBytes),
		writeCh:         make(chan *outboundWrite, 64),
		writeStop:       make(chan struct{}),
		maxLineLen:      maxLine,
		pending:         make(map[string]*pendingRPC),
		expiredIDs:      make(map[string]struct{}),
		timedOutCreates: make(map[string]string),
		streams:         make(map[string]*streamSeqState),
		opening:         make(map[string]*streamBuffer),
		retired:         make(map[string]struct{}),
		leaderDone:      make(chan struct{}),
		waitDone:        make(chan struct{}),
		readDone:        make(chan struct{}),
		stderrDone:      make(chan struct{}),
	}

	go c.writeLoop()
	go c.stderrLoop(stderrR)
	go c.readLoop(stdoutR)
	go c.waitLoop()

	return c, nil
}

func (c *Client) PID() int               { return c.pid }
func (c *Client) PGID() int              { return c.pgid }
func (c *Client) HostBindingKey() string { return c.hostBindingKey }
func (c *Client) StderrTail() string     { return c.stderrBuf.String() }
func (c *Client) WaitDone() <-chan struct{} {
	return c.waitDone
}

// ServerInfo returns the negotiated InitializeResult once initialized.
func (c *Client) ServerInfo() (InitializeResult, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.initResult, c.initialized
}

// HasCapability reports whether the initialized proxy advertised capability name.
func (c *Client) HasCapability(name string) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if !c.initialized {
		return false
	}
	return c.initResult.Capabilities[name] >= 1
}

// IsClosed reports whether the proxy process has exited or been closed.
func (c *Client) IsClosed() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.closed
}

// writeLoop serializes NDJSON writes and skips expired queued requests so timed-out
// callers never execute late after a blocked pipe drains (P1-04).
func (c *Client) writeLoop() {
	for {
		select {
		case <-c.writeStop:
			return
		case msg := <-c.writeCh:
			msg.mu.Lock()
			if msg.expired {
				msg.mu.Unlock()
				continue
			}
			msg.started = true
			msg.mu.Unlock()

			if c.spec.WriteTimeout > 0 {
				_ = c.stdinFile.SetWriteDeadline(time.Now().Add(c.spec.WriteTimeout))
			}
			_, err := c.stdinFile.Write(msg.data)
			if c.spec.WriteTimeout > 0 {
				_ = c.stdinFile.SetWriteDeadline(time.Time{})
			}
			msg.done <- err
			if err != nil {
				// Partial/timed-out write leaves framing uncertain; abort transport cleanly.
				c.closeStdin()
				c.failAllPending(fmt.Errorf("%w: stdin write failed: %v", ErrProcessExited, err))
				go func() { _ = c.killProcessGroup() }()
				return
			}
		}
	}
}

func (c *Client) closeStdin() {
	c.writeOnce.Do(func() {
		close(c.writeStop)
		_ = c.stdinFile.Close()
	})
}

func (c *Client) writeFrameCtx(ctx context.Context, v any, cleanup bool) (bool, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return false, fmt.Errorf("%w: encode outbound NDJSON frame: %v", ErrPreDispatch, err)
	}
	raw := buf.Bytes()
	if len(raw) == 0 || raw[len(raw)-1] != '\n' {
		raw = append(raw, '\n')
	}
	if len(raw)-1 > c.maxLineLen {
		return false, fmt.Errorf("%w: %w: outbound NDJSON frame exceeds %d bytes", ErrPreDispatch, ErrProtocolViolation, c.maxLineLen)
	}

	writeCtx, cancel := context.WithTimeout(ctx, c.spec.WriteTimeout)
	defer cancel()

	msg := &outboundWrite{data: raw, done: make(chan error, 1)}
	select {
	case c.writeCh <- msg:
	case <-c.writeStop:
		return false, fmt.Errorf("%w: %w: stdin closed", ErrPreDispatch, ErrProcessExited)
	case <-writeCtx.Done():
		return false, fmt.Errorf("%w: %w", ErrPreDispatch, writeCtx.Err())
	}

	select {
	case err := <-msg.done:
		return true, err
	case <-c.writeStop:
		msg.mu.Lock()
		msg.expired = true
		started := msg.started
		msg.mu.Unlock()
		if !started {
			// P1-04 (Round 8): Closed before writeLoop began writing -> definitely unsent.
			return false, fmt.Errorf("%w: %w: stdin closed before write started", ErrPreDispatch, ErrProcessExited)
		}
		return true, fmt.Errorf("%w: stdin closed during write", ErrProcessExited)
	case <-writeCtx.Done():
		// Mark expired atomically; if writeLoop has not started writing, it will drop msg!
		msg.mu.Lock()
		msg.expired = true
		started := msg.started
		msg.mu.Unlock()
		if started {
			if cleanup {
				// The writer still owns this frame and its transport deadline.
				// A shorter cleanup budget must not kill a shared proxy.
				return true, writeCtx.Err()
			}
			// Bytes may have partially entered the pipe; abort wedged transport so framing stays safe.
			c.closeStdin()
			go func() { _ = c.killProcessGroup() }()
			return true, writeCtx.Err()
		}
		// P1-04 (Round 8): Context expired while queued before writeLoop started writing -> zero bytes sent!
		return false, fmt.Errorf("%w: %w", ErrPreDispatch, writeCtx.Err())
	}
}

func (c *Client) stderrLoop(r io.ReadCloser) {
	defer close(c.stderrDone)
	defer r.Close()
	_, _ = io.Copy(c.stderrBuf, r)
}

func (c *Client) readLoop(r io.ReadCloser) {
	defer close(c.readDone)
	defer r.Close()
	reader := NewNDJSONReader(r, c.maxLineLen)
	for {
		line, err := reader.ReadLine()
		if err != nil {
			if errors.Is(err, io.EOF) {
				// A live leader can close stdout without exiting. It can no
				// longer answer any RPC, so do not leave it available for reuse.
				c.mu.Lock()
				lost := !c.closed && !c.shuttingDown
				if lost {
					c.closed = true
				}
				c.mu.Unlock()
				if lost {
					c.failAllPending(fmt.Errorf("%w: stdout closed", ErrProcessExited))
					go func() { _ = c.killProcessGroup() }()
				}
				return
			}
			// Connection-fatal framing/UTF-8 violation.
			c.failAllPending(err)
			go func() { _ = c.killProcessGroup() }()
			return
		}
		if len(line) == 0 {
			continue
		}
		var env rpcInboundEnvelope
		if err := json.Unmarshal(line, &env); err != nil {
			protoErr := fmt.Errorf("%w: invalid json frame: %v", ErrProtocolViolation, err)
			c.failAllPending(protoErr)
			go func() { _ = c.killProcessGroup() }()
			return
		}
		if env.JSONRPC != JSONRPCVersion {
			protoErr := fmt.Errorf("%w: unexpected jsonrpc version %q", ErrProtocolViolation, env.JSONRPC)
			c.failAllPending(protoErr)
			go func() { _ = c.killProcessGroup() }()
			return
		}

		// Response frame (id field present in JSON).
		if len(env.ID) > 0 {
			var respID string
			if err := json.Unmarshal(env.ID, &respID); err != nil || respID == "" {
				protoErr := fmt.Errorf("%w: response id must be a non-empty string", ErrProtocolViolation)
				c.failAllPending(protoErr)
				go func() { _ = c.killProcessGroup() }()
				return
			}
			// P1-01: Must have XOR(result, error).
			hasResult := len(env.Result) > 0 && !bytes.Equal(bytes.TrimSpace(env.Result), []byte("null"))
			hasErr := env.Error != nil
			if hasResult == hasErr {
				c.resolvePending(respID, nil, nil, fmt.Errorf("%w: response must contain either non-null result or error", ErrProtocolViolation))
				continue
			}
			if hasErr {
				if valErr := env.Error.Validate(); valErr != nil {
					c.resolvePending(respID, nil, nil, valErr)
					continue
				}
			}
			if len(env.Extensions) > 0 {
				if extErr := ValidateExtensions(env.Extensions); extErr != nil {
					c.resolvePending(respID, nil, nil, extErr)
					continue
				}
			}
			c.resolvePending(respID, env.Result, env.Error, nil)
			continue
		}

		// Notification frame (no id, must have method).
		if env.Method == "" {
			protoErr := fmt.Errorf("%w: frame missing both id and method", ErrProtocolViolation)
			c.failAllPending(protoErr)
			go func() { _ = c.killProcessGroup() }()
			return
		}
		notif, parseErr := ParseNotificationWithMode(env.Method, env.Params, env.Extensions, true)
		if parseErr != nil {
			sessionID, streamID := extractSessionStreamHint(env.Params)
			notif = &Notification{SessionID: sessionID, StreamID: streamID}
		}
		notif.Client = c
		if c.bufferOpeningFrame(notif, parseErr, len(line)) {
			continue
		}
		if err := c.deliverNotification(notif, parseErr); err != nil {
			c.failAllPending(err)
			go func() { _ = c.killProcessGroup() }()
			return
		}
	}
}

// Only framing/process failures reach the connection-fatal path. Retire an
// exact owner before invoking any callbacks, never a spoofed sibling.
func (c *Client) deliverNotification(n *Notification, err error) error {
	if err == nil {
		err = c.validateNotificationCapability(n)
	}
	if err == nil {
		err = c.validateNotificationOrdering(n)
	}
	if errors.Is(err, errCanonicalDuplicate) {
		return nil
	}
	if err != nil {
		if n.SessionID == "" || n.StreamID == "" {
			return err
		}
		owned := c.retireStream(n.SessionID, n.StreamID)
		if !owned && !c.isSharedProcess() {
			return err
		}
		if c.spec.OnSessionFault != nil {
			c.spec.OnSessionFault(SessionFault{Client: c, SessionID: n.SessionID, StreamID: n.StreamID, Err: err})
		}
		if owned {
			// A fault may precede the turn acknowledgement. Do not let that
			// request time out as a silent process and retire idle siblings.
			c.mu.Lock()
			for id, p := range c.pending {
				if p.turnStream == n.StreamID {
					delete(c.pending, id)
					c.recordExpiredIDLocked(id, "")
					p.ch <- rpcResponseResult{err: err, streamFault: true}
				}
			}
			c.mu.Unlock()
		}
		return nil
	}
	if c.spec.OnNotification != nil {
		c.spec.OnNotification(n)
	}
	return nil
}

func (c *Client) isSharedProcess() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.initialized && c.initResult.Process.Scope == ProcessScopeShared
}

func extractSessionStreamHint(raw json.RawMessage) (string, string) {
	var hint struct {
		SessionID string `json:"sessionId"`
		StreamID  string `json:"streamId"`
	}
	if json.Unmarshal(raw, &hint) == nil {
		return hint.SessionID, hint.StreamID
	}
	return "", ""
}

func (c *Client) validateNotificationCapability(n *Notification) error {
	c.mu.RLock()
	init := c.initialized
	caps := c.initResult.Capabilities
	c.mu.RUnlock()
	if !init {
		return fmt.Errorf("%w: notification %s received before initialize completed", ErrProtocolViolation, n.Method)
	}
	var reqCap string
	switch n.FrameType {
	case FramePlanUpdated:
		reqCap = CapEventPlan
	case FrameDiffUpdated:
		reqCap = CapEventDiff
	case FrameStepUpdated:
		reqCap = CapEventStep
	case FrameRequestUpdated:
		reqCap = CapEventRequest
	case FrameUsageUpdated:
		reqCap = CapEventUsage
	case FrameInteractionRequested, FrameInteractionResolved:
		reqCap = CapInteraction
	}
	if reqCap != "" && caps[reqCap] < 1 {
		return fmt.Errorf("%w: notification %s requires unnegotiated capability %s", ErrProtocolViolation, n.Method, reqCap)
	}
	// P1-10: Enforce event-kind & optional field capabilities (reasoning, stepId).
	switch d := n.Data.(type) {
	case ContentDeltaData:
		if d.Kind == "reasoning" && caps[CapEventReasoning] < 1 {
			return fmt.Errorf("%w: reasoning content.delta requires unnegotiated capability %s", ErrProtocolViolation, CapEventReasoning)
		}
		if d.StepID != "" && caps[CapEventStep] < 1 {
			return fmt.Errorf("%w: content.delta stepId requires unnegotiated capability %s", ErrProtocolViolation, CapEventStep)
		}
	case ContentCompletedData:
		if d.Kind == "reasoning" && caps[CapEventReasoning] < 1 {
			return fmt.Errorf("%w: reasoning content.completed requires unnegotiated capability %s", ErrProtocolViolation, CapEventReasoning)
		}
		if d.StepID != "" && caps[CapEventStep] < 1 {
			return fmt.Errorf("%w: content.completed stepId requires unnegotiated capability %s", ErrProtocolViolation, CapEventStep)
		}
	case ActivityUpdatedData:
		if d.StepID != "" && caps[CapEventStep] < 1 {
			return fmt.Errorf("%w: activity.updated stepId requires unnegotiated capability %s", ErrProtocolViolation, CapEventStep)
		}
	case RequestUpdatedData:
		if d.StepID != "" && caps[CapEventStep] < 1 {
			return fmt.Errorf("%w: request.updated stepId requires unnegotiated capability %s", ErrProtocolViolation, CapEventStep)
		}
	case UsageUpdatedData:
		if d.StepID != "" && caps[CapEventStep] < 1 {
			return fmt.Errorf("%w: usage.updated stepId requires unnegotiated capability %s", ErrProtocolViolation, CapEventStep)
		}
	}
	return nil
}

// notificationCanonicalFingerprint computes an unambiguous canonical SHA-256 fingerprint over
// the complete validated notification (including SourceTurnID, StreamID, data, and extensions, P1-09).
func notificationCanonicalFingerprint(n *Notification) string {
	var dataCanonical any
	if len(n.RawData) > 0 {
		_ = json.Unmarshal(n.RawData, &dataCanonical)
	}
	var extCanonical map[string]any
	if len(n.Extensions) > 0 {
		extCanonical = make(map[string]any, len(n.Extensions))
		for k, v := range n.Extensions {
			var parsed any
			if json.Unmarshal(v.Payload, &parsed) == nil {
				extCanonical[k] = map[string]any{"schemaVersion": v.SchemaVersion, "payload": parsed}
			} else {
				extCanonical[k] = map[string]any{"schemaVersion": v.SchemaVersion, "payload": string(v.Payload)}
			}
		}
	}
	canonicalEnvelope := map[string]any{
		"method":       n.Method,
		"scope":        string(n.Scope),
		"eventId":      n.EventID,
		"sessionId":    n.SessionID,
		"streamId":     n.StreamID,
		"turnId":       n.TurnID,
		"sourceTurnId": n.SourceTurnID,
		"sequence":     n.Sequence,
		"emittedAt":    n.EmittedAt,
		"data":         dataCanonical,
		"extensions":   extCanonical,
	}
	b, _ := json.Marshal(canonicalEnvelope)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func (c *Client) validateNotificationOrdering(n *Notification) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.initialized {
		return fmt.Errorf("%w: notification %s received before initialize completed", ErrProtocolViolation, n.Method)
	}
	if n.Scope == ScopeProcess {
		return nil
	}

	// P1-10: Stream MUST be pre-registered by session.create / session.fork / sidechat.*;
	// never silently accept unknown streams or gaps!
	st := c.streams[n.StreamID]
	if st == nil {
		return fmt.Errorf("%w: notification %s for unknown unregistered stream %q (session %q)", ErrProtocolViolation, n.Method, n.StreamID, n.SessionID)
	}
	if st.sessionID != n.SessionID {
		return fmt.Errorf("%w: stream %q belongs to session %q, not %q", ErrProtocolViolation, n.StreamID, st.sessionID, n.SessionID)
	}

	fp := notificationCanonicalFingerprint(n)
	if prevFP, dup := st.seenEventIDs[n.EventID]; dup {
		if prevFP == fp {
			return errCanonicalDuplicate
		}
		return fmt.Errorf("%w: conflicting duplicate eventId %q on stream %q", ErrProtocolViolation, n.EventID, n.StreamID)
	}
	expectedSeq := st.lastSequence + 1
	if n.Sequence != expectedSeq {
		return fmt.Errorf("%w: unexpected sequence %d (expected %d) on stream %q", ErrProtocolViolation, n.Sequence, expectedSeq, n.StreamID)
	}
	if n.Scope == ScopeTurn && st.terminalTurns[n.TurnID] {
		return fmt.Errorf("%w: event %s received after terminal turn %q on stream %q", ErrProtocolViolation, n.Method, n.TurnID, n.StreamID)
	}

	st.lastSequence = n.Sequence
	st.seenEventIDs[n.EventID] = fp
	if n.FrameType == FrameTurnCompleted || n.FrameType == FrameTurnFailed {
		st.terminalTurns[n.TurnID] = true
	}
	return nil
}

// waitLoop reaps the leader immediately without blocking on inherited descendant pipes (P1-04).
func (c *Client) waitLoop() {
	waitErr := c.cmd.Wait()
	exitCode := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = -1
		}
	}

	c.mu.Lock()
	c.closed = true
	c.exitErr = waitErr
	c.exitCode = exitCode
	unexpected := !c.shuttingDown
	c.mu.Unlock()

	// Signal leader exit FIRST so killProcessGroup() can never deadlock waiting on us!
	close(c.leaderDone)
	c.closeStdin()

	failErr := fmt.Errorf("%w (pid=%d, exitCode=%d)", ErrProcessExited, c.pid, exitCode)
	c.failAllPending(failErr)

	// If the leader exited unexpectedly while descendants remain in -pgid (possibly holding stdout/stderr!),
	// kill the entire process group immediately so inherited pipes close and zero orphans survive (P1-04).
	if unexpected && processGroupAlive(c.pgid) {
		_ = c.killProcessGroup()
	}

	// P1-03: Shared deadline context ensures stdout timeout cannot leave stderr hanging forever.
	drainCtx, drainCancel := context.WithTimeout(context.Background(), c.spec.KillGrace)
	select {
	case <-c.readDone:
	case <-drainCtx.Done():
		_ = c.stdoutFile.Close()
	}
	select {
	case <-c.stderrDone:
	case <-drainCtx.Done():
		_ = c.stderrFile.Close()
	}
	drainCancel()

	stderrTail := c.stderrBuf.String()
	close(c.waitDone)

	if c.spec.OnExit != nil {
		c.spec.OnExit(ExitInfo{
			Client:     c,
			PID:        c.pid,
			ExitCode:   exitCode,
			Err:        waitErr,
			StderrTail: stderrTail,
			Unexpected: unexpected,
		})
	}
}

func (c *Client) resolvePending(id string, result json.RawMessage, rpcErr *RPCError, protoErr error) {
	c.mu.Lock()
	p, ok := c.pending[id]
	if ok {
		delete(c.pending, id)
	}
	_, wasExpired := c.expiredIDs[id]
	if wasExpired {
		delete(c.expiredIDs, id)
	}
	lateSessionID, wasTimedOutCreate := c.timedOutCreates[id]
	if wasTimedOutCreate {
		delete(c.timedOutCreates, id)
	}
	c.mu.Unlock()

	// P1-05: Clean up orphaned proxy session if a timed-out session.create succeeded late.
	if !ok && wasTimedOutCreate && rpcErr == nil && protoErr == nil && len(result) > 0 {
		var sr SessionResult
		if json.Unmarshal(result, &sr) == nil && sr.Session.StreamID != "" {
			sessID := sr.Session.ID
			if sessID == "" {
				sessID = lateSessionID
			}
			go func() {
				cleanCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				_, _ = c.SessionClose(cleanCtx, sessID, sr.Session.StreamID)
			}()
		}
		return
	}
	if !ok {
		if wasExpired || wasTimedOutCreate {
			return
		}
		// P1-02: Unsolicited/unknown response ID is a connection-fatal protocol violation.
		unkErr := fmt.Errorf("%w: unsolicited response for unknown request id %q", ErrProtocolViolation, id)
		c.failAllPending(unkErr)
		go func() { _ = c.killProcessGroup() }()
		return
	}
	if protoErr != nil {
		p.ch <- rpcResponseResult{err: protoErr}
		return
	}
	if rpcErr != nil {
		p.ch <- rpcResponseResult{err: rpcErr}
		return
	}
	p.ch <- rpcResponseResult{result: result}
}

func (c *Client) failAllPending(err error) {
	c.mu.Lock()
	pending := c.pending
	c.pending = make(map[string]*pendingRPC)
	c.mu.Unlock()
	for _, p := range pending {
		p.ch <- rpcResponseResult{err: err}
	}
}

// Call executes a raw JSON-RPC 2.0 request and unmarshals the result into out (if non-nil).
func (c *Client) Call(ctx context.Context, method string, params any, out any) error {
	return c.callInternal(ctx, method, params, out, "")
}

func (c *Client) callInternal(ctx context.Context, method string, params any, out any, cleanupSessionID string) error {
	if params == nil {
		params = map[string]any{}
	}
	ctx, cancel := c.withCallLimit(ctx, method)
	defer cancel()
	id := "req-" + strconv.FormatUint(c.reqSeq.Add(1), 10)
	p := &pendingRPC{method: method, ch: make(chan rpcResponseResult, 1)}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return fmt.Errorf("%w: %w: client closed", ErrPreDispatch, ErrProcessExited)
	}
	var cleanup bool
	switch v := params.(type) {
	case TurnStartParams:
		p.turnStream = v.StreamID
	case TurnSteerParams:
		p.turnStream = v.StreamID
	case TurnInterruptParams:
		_, cleanup = c.retired[v.StreamID]
	case SessionCloseParams:
		_, cleanup = c.retired[v.StreamID]
	}
	st := c.streams[p.turnStream]
	if _, retired := c.retired[p.turnStream]; retired || (st != nil && st.opening != nil) {
		c.mu.Unlock()
		return fmt.Errorf("%w: stream %q is not ready", ErrPreDispatch, p.turnStream)
	}
	c.pending[id] = p
	c.mu.Unlock()

	req := rpcRequest{
		JSONRPC: JSONRPCVersion,
		ID:      id,
		Method:  method,
		Params:  params,
	}
	started, err := c.writeFrameCtx(ctx, req, cleanup)
	if err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		// P1-04: Retain late-create & expired ID tracking if write may have started.
		if started {
			c.recordExpiredIDLocked(id, cleanupSessionID)
		}
		c.mu.Unlock()
		return fmt.Errorf("proxy: write %s: %w", method, err)
	}

	var res rpcResponseResult
	select {
	case res = <-p.ch:
	case <-ctx.Done():
		c.mu.Lock()
		if c.pending[id] == p {
			delete(c.pending, id)
			c.recordExpiredIDLocked(id, cleanupSessionID)
			c.mu.Unlock()
			return context.Cause(ctx)
		}
		c.mu.Unlock()
		// resolvePending or failAllPending already claimed this call and
		// will deliver exactly once. Discarding a create here loses its stream.
		res = <-p.ch
	}
	if res.err != nil {
		if !cleanup && !res.streamFault && ClassifyFault(res.err) == FaultConnection {
			go func() { _ = c.killProcessGroup() }()
		}
		return res.err
	}
	if out != nil {
		if len(res.result) == 0 {
			return fmt.Errorf("%w: empty result for %s", ErrProtocolViolation, method)
		}
		if err := json.Unmarshal(res.result, out); err != nil {
			return fmt.Errorf("%w: decode %s result: %v", ErrProtocolViolation, method, err)
		}
	}
	return nil
}

func (c *Client) recordExpiredIDLocked(id, cleanupSessionID string) {
	if len(c.expiredIDs) > 4096 {
		clear(c.expiredIDs)
	}
	c.expiredIDs[id] = struct{}{}
	if cleanupSessionID != "" {
		c.timedOutCreates[id] = cleanupSessionID
	}
}

// Initialize performs the gian.proxy/2.0-2.3 handshake, validates plugin identity,
// protocol version, and version-gated capabilities (P1-02, P2-01).
func (c *Client) Initialize(ctx context.Context) (InitializeResult, error) {
	offered := c.spec.EnvOptions.ProtocolVersions
	if len(offered) == 0 {
		offered = KnownProtocolVersions
	}
	params := InitializeParams{
		Protocol: InitializeProtocolReq{
			Name:     ProtocolName,
			Versions: offered,
		},
		Host: InitializeHostReq{
			Name:    c.spec.HostName,
			Version: c.spec.HostVersion,
			Locale:  c.spec.Locale,
		},
	}
	var res InitializeResult
	if err := c.Call(ctx, "initialize", params, &res); err != nil {
		return InitializeResult{}, err
	}
	if res.Protocol.Name != ProtocolName {
		return InitializeResult{}, fmt.Errorf("%w: unexpected protocol name %q", ErrProtocolViolation, res.Protocol.Name)
	}
	if !slices.Contains(offered, res.Protocol.Version) {
		return InitializeResult{}, fmt.Errorf("%w: negotiated version %q not in offered %v", ErrProtocolViolation, res.Protocol.Version, offered)
	}
	if expectedPlugin := c.spec.EnvOptions.PluginID; expectedPlugin != "" && expectedPlugin != "unknown" && res.Plugin.ID != expectedPlugin {
		return InitializeResult{}, fmt.Errorf("%w: handshake plugin.id %q != expected %q", ErrProtocolViolation, res.Plugin.ID, expectedPlugin)
	}
	if res.Process.Scope != ProcessScopeShared && res.Process.Scope != ProcessScopeSession {
		return InitializeResult{}, fmt.Errorf("%w: invalid process scope %q", ErrProtocolViolation, res.Process.Scope)
	}
	if res.Capabilities == nil {
		res.Capabilities = map[string]int{}
	}
	if err := ValidateCapabilitiesForVersion(res.Protocol.Version, res.Capabilities); err != nil {
		return InitializeResult{}, err
	}

	c.mu.Lock()
	c.initialized = true
	c.initResult = res
	c.mu.Unlock()
	return res, nil
}

func (c *Client) requireInitialized() error {
	c.mu.RLock()
	ok := c.initialized
	c.mu.RUnlock()
	if !ok {
		return fmt.Errorf("%w: %w", ErrPreDispatch, ErrNotInitialized)
	}
	return nil
}

func (c *Client) requireCapability(capName string) error {
	if err := c.requireInitialized(); err != nil {
		return err
	}
	if !c.HasCapability(capName) {
		return fmt.Errorf("%w: %w: %s", ErrPreDispatch, ErrCapabilityNotSupported, capName)
	}
	return nil
}

func (c *Client) requireProtocolAtLeast(minVer string) error {
	c.mu.RLock()
	ok := c.initialized
	ver := c.initResult.Protocol.Version
	c.mu.RUnlock()
	if !ok {
		return fmt.Errorf("%w: %w", ErrPreDispatch, ErrNotInitialized)
	}
	if !ProtocolVersionAtLeast(ver, minVer) {
		return fmt.Errorf("%w: %w: requires protocol >= %s (negotiated %s)", ErrPreDispatch, ErrCapabilityNotSupported, minVer, ver)
	}
	return nil
}

func (c *Client) validateInputCapabilities(items []InputItem) error {
	if len(items) == 0 {
		return fmt.Errorf("%w: %w: input must contain at least one item", ErrPreDispatch, ErrProtocolViolation)
	}
	for _, it := range items {
		switch it.Type {
		case "text":
		case "localFile":
			if !c.HasCapability(CapInputLocalFile) {
				return fmt.Errorf("%w: %w: %s", ErrPreDispatch, ErrCapabilityNotSupported, CapInputLocalFile)
			}
		case "localImage":
			if !c.HasCapability(CapInputLocalImage) {
				return fmt.Errorf("%w: %w: %s", ErrPreDispatch, ErrCapabilityNotSupported, CapInputLocalImage)
			}
		case "skill":
			if !c.HasCapability(CapInputSkill) {
				return fmt.Errorf("%w: %w: %s", ErrPreDispatch, ErrCapabilityNotSupported, CapInputSkill)
			}
		default:
			return fmt.Errorf("%w: %w: unknown input item type %q", ErrPreDispatch, ErrProtocolViolation, it.Type)
		}
	}
	return nil
}

// ---- Core RPC Methods ----

func (c *Client) CatalogList(ctx context.Context) (CatalogResult, error) {
	if err := c.requireInitialized(); err != nil {
		return CatalogResult{}, err
	}
	var res CatalogResult
	err := c.Call(ctx, "catalog.list", map[string]any{}, &res)
	return res, err
}

func (c *Client) SessionCreate(ctx context.Context, params SessionCreateParams) (SessionResult, error) {
	if err := c.requireInitialized(); err != nil {
		return SessionResult{}, err
	}
	if params.NativeSession != nil && params.NativeSession.ID != "" &&
		params.NativeSession.HostBindingProof == "" &&
		c.HasCapability(CapSessionCreateHostBinding) {
		info, _ := c.ServerInfo()
		pluginID := info.Plugin.ID
		if pluginID == "" {
			pluginID = c.spec.EnvOptions.PluginID
		}
		proof, err := ComputeHostBindingProof(
			c.hostBindingKey,
			pluginID,
			params.SessionID,
			params.NativeSession.ID,
			params.Workspace.CWD,
		)
		if err != nil {
			return SessionResult{}, err
		}
		ns := *params.NativeSession
		ns.HostBindingProof = proof
		params.NativeSession = &ns
	}
	if params.Config == nil {
		params.Config = ConfigMap{}
	}
	discard, err := c.beginStream(params.SessionID)
	if err != nil {
		return SessionResult{}, err
	}
	defer discard()
	var res SessionResult
	if err := c.callInternal(ctx, "session.create", params, &res, params.SessionID); err != nil {
		return SessionResult{}, err
	}
	if err := res.Session.Validate(); err != nil {
		return SessionResult{}, err
	}
	if res.Session.ID != params.SessionID {
		return SessionResult{}, fmt.Errorf("%w: session.create returned sessionId %q, expected %q", ErrProtocolViolation, res.Session.ID, params.SessionID)
	}
	if err := c.registerStreamOwner(res.Session.StreamID, res.Session.ID); err != nil {
		return SessionResult{}, err
	}
	return res, nil
}

func (c *Client) SessionGet(ctx context.Context, sessionID string) (SessionResult, error) {
	if err := c.requireInitialized(); err != nil {
		return SessionResult{}, err
	}
	var res SessionResult
	if err := c.Call(ctx, "session.get", SessionGetParams{SessionID: sessionID}, &res); err != nil {
		return SessionResult{}, err
	}
	if err := res.Session.Validate(); err != nil {
		return SessionResult{}, err
	}
	if res.Session.ID != sessionID {
		return SessionResult{}, fmt.Errorf("%w: session.get returned sessionId %q, expected %q", ErrProtocolViolation, res.Session.ID, sessionID)
	}
	return res, nil
}

func (c *Client) TurnStart(ctx context.Context, params TurnStartParams) (TurnAcceptedResult, error) {
	if err := c.requireInitialized(); err != nil {
		return TurnAcceptedResult{}, err
	}
	if err := c.validateInputCapabilities(params.Input); err != nil {
		return TurnAcceptedResult{}, err
	}
	if params.Config == nil {
		params.Config = ConfigMap{}
	}
	var res TurnAcceptedResult
	if err := c.Call(ctx, "turn.start", params, &res); err != nil {
		return TurnAcceptedResult{}, err
	}
	if !res.Accepted || res.TurnID != params.TurnID {
		return TurnAcceptedResult{}, fmt.Errorf("%w: turn.start invalid ack accepted=%v turnId=%q", ErrProtocolViolation, res.Accepted, res.TurnID)
	}
	return res, nil
}

func (c *Client) TurnInterrupt(ctx context.Context, params TurnInterruptParams) (TurnAcceptedResult, error) {
	if err := c.requireInitialized(); err != nil {
		return TurnAcceptedResult{}, err
	}
	var res TurnAcceptedResult
	if err := c.Call(ctx, "turn.interrupt", params, &res); err != nil {
		return TurnAcceptedResult{}, err
	}
	if !res.Accepted || res.TurnID != params.TurnID {
		return TurnAcceptedResult{}, fmt.Errorf("%w: turn.interrupt invalid ack accepted=%v turnId=%q", ErrProtocolViolation, res.Accepted, res.TurnID)
	}
	return res, nil
}

func (c *Client) SessionClose(ctx context.Context, sessionID, streamID string) (OKResult, error) {
	c.retireStream(sessionID, streamID)
	if err := c.requireInitialized(); err != nil {
		return OKResult{}, err
	}
	var res OKResult
	if err := c.Call(ctx, "session.close", SessionCloseParams{SessionID: sessionID, StreamID: streamID}, &res); err != nil {
		return OKResult{}, err
	}
	if !res.OK {
		return OKResult{}, fmt.Errorf("%w: session.close returned ok=false", ErrProtocolViolation)
	}
	return res, nil
}

// ---- Optional Capability-Gated RPC Methods ----

func (c *Client) CatalogResolve(ctx context.Context, params CatalogResolveParams) (CatalogResolveResult, error) {
	if err := c.requireCapability(CapCatalogResolve); err != nil {
		return CatalogResolveResult{}, err
	}
	if (params.SessionID == "") != (params.StreamID == "") {
		return CatalogResolveResult{}, fmt.Errorf("%w: catalog.resolve requires sessionId and streamId together", ErrProtocolViolation)
	}
	var res CatalogResolveResult
	err := c.Call(ctx, "catalog.resolve", params, &res)
	return res, err
}

func (c *Client) SessionRename(ctx context.Context, params SessionRenameParams) (OKResult, error) {
	if err := c.requireCapability(CapSessionRename); err != nil {
		return OKResult{}, err
	}
	var res OKResult
	if err := c.Call(ctx, "session.rename", params, &res); err != nil {
		return OKResult{}, err
	}
	if !res.OK {
		return OKResult{}, fmt.Errorf("%w: session.rename returned ok=false", ErrProtocolViolation)
	}
	return res, nil
}

func (c *Client) SessionNativeList(ctx context.Context, params SessionNativeListParams) (SessionNativeListResult, error) {
	if err := c.requireCapability(CapSessionNativeList); err != nil {
		return SessionNativeListResult{}, err
	}
	var res SessionNativeListResult
	err := c.Call(ctx, "session.native.list", params, &res)
	return res, err
}

func (c *Client) SessionNativeDelete(ctx context.Context, nativeSessionID string) (OKResult, error) {
	if err := c.requireCapability(CapSessionNativeDelete); err != nil {
		return OKResult{}, err
	}
	var res OKResult
	if err := c.Call(ctx, "session.native.delete", SessionNativeDeleteParams{NativeSessionID: nativeSessionID}, &res); err != nil {
		return OKResult{}, err
	}
	if !res.OK {
		return OKResult{}, fmt.Errorf("%w: session.native.delete returned ok=false", ErrProtocolViolation)
	}
	return res, nil
}

func (c *Client) SessionReplay(ctx context.Context, params SessionReplayParams) (SessionReplayResult, error) {
	if err := c.requireCapability(CapSessionReplay); err != nil {
		return SessionReplayResult{}, err
	}
	var res SessionReplayResult
	err := c.Call(ctx, "session.replay", params, &res)
	return res, err
}

func (c *Client) SessionFork(ctx context.Context, params SessionForkParams) (SessionForkResult, error) {
	if params.Anchor.Type == "turn" {
		if err := c.requireCapability(CapSessionForkAtTurn); err != nil {
			return SessionForkResult{}, err
		}
	} else {
		if err := c.requireCapability(CapSessionFork); err != nil {
			return SessionForkResult{}, err
		}
	}
	discard, err := c.beginStream(params.SessionID)
	if err != nil {
		return SessionForkResult{}, err
	}
	defer discard()
	var res SessionForkResult
	if err := c.Call(ctx, "session.fork", params, &res); err != nil {
		return SessionForkResult{}, err
	}
	if err := res.Session.Validate(); err != nil {
		return SessionForkResult{}, err
	}
	if res.Session.ID != params.SessionID {
		return SessionForkResult{}, fmt.Errorf("%w: session.fork returned sessionId %q, expected %q", ErrProtocolViolation, res.Session.ID, params.SessionID)
	}
	if res.Session.NativeSession == nil || res.Session.NativeSession.ID == "" {
		return SessionForkResult{}, fmt.Errorf("%w: session.fork result missing nativeSession.id", ErrProtocolViolation)
	}
	if err := c.registerStreamOwner(res.Session.StreamID, res.Session.ID); err != nil {
		return SessionForkResult{}, err
	}
	return res, nil
}

func (c *Client) SidechatCreate(ctx context.Context, params SidechatCreateParams) (SidechatResult, error) {
	if err := c.requireCapability(CapSidechat); err != nil {
		return SidechatResult{}, err
	}
	discard, err := c.beginStream(params.SidechatID)
	if err != nil {
		return SidechatResult{}, err
	}
	defer discard()
	var res SidechatResult
	if err := c.Call(ctx, "sidechat.create", params, &res); err != nil {
		return SidechatResult{}, err
	}
	if res.Sidechat.ID != params.SidechatID || res.Sidechat.ParentSessionID != params.ParentSessionID {
		return SidechatResult{}, fmt.Errorf("%w: sidechat.create mismatched identity", ErrProtocolViolation)
	}
	if err := c.registerStreamOwner(res.Sidechat.StreamID, res.Sidechat.ID); err != nil {
		return SidechatResult{}, err
	}
	return res, nil
}

func (c *Client) SidechatResume(ctx context.Context, params SidechatResumeParams) (SidechatResult, error) {
	if err := c.requireCapability(CapSidechat); err != nil {
		return SidechatResult{}, err
	}
	discard, err := c.beginStream(params.SidechatID)
	if err != nil {
		return SidechatResult{}, err
	}
	defer discard()
	var res SidechatResult
	if err := c.Call(ctx, "sidechat.resume", params, &res); err != nil {
		return SidechatResult{}, err
	}
	// Older proxies may omit the private resume reference in the reply.
	// Keep using the persisted reference, but reject a conflicting echo.
	if res.Sidechat.ID != params.SidechatID || res.Sidechat.ParentSessionID != params.ParentSessionID ||
		(res.Sidechat.ResumeRef.ID != "" && res.Sidechat.ResumeRef.ID != params.ResumeRef.ID) {
		return SidechatResult{}, fmt.Errorf("%w: sidechat.resume mismatched identity", ErrProtocolViolation)
	}
	if err := c.registerStreamOwner(res.Sidechat.StreamID, res.Sidechat.ID); err != nil {
		return SidechatResult{}, err
	}
	return res, nil
}

func (c *Client) SidechatClose(ctx context.Context, params SidechatCloseParams) (SidechatCloseResult, error) {
	c.retireStream(params.SidechatID, params.StreamID)
	if err := c.requireCapability(CapSidechat); err != nil {
		return SidechatCloseResult{}, err
	}
	var res SidechatCloseResult
	if err := c.Call(ctx, "sidechat.close", params, &res); err != nil {
		return SidechatCloseResult{}, err
	}
	if !res.OK || res.SidechatID != params.SidechatID {
		return SidechatCloseResult{}, fmt.Errorf("%w: sidechat.close invalid ack", ErrProtocolViolation)
	}
	return res, nil
}

func (c *Client) TurnSteer(ctx context.Context, params TurnSteerParams) (TurnAcceptedResult, error) {
	if err := c.requireCapability(CapTurnSteer); err != nil {
		return TurnAcceptedResult{}, err
	}
	if err := c.validateInputCapabilities(params.Input); err != nil {
		return TurnAcceptedResult{}, err
	}
	var res TurnAcceptedResult
	if err := c.Call(ctx, "turn.steer", params, &res); err != nil {
		return TurnAcceptedResult{}, err
	}
	if !res.Accepted || res.TurnID != params.TurnID {
		return TurnAcceptedResult{}, fmt.Errorf("%w: turn.steer invalid ack", ErrProtocolViolation)
	}
	return res, nil
}

func (c *Client) InteractionRespond(ctx context.Context, params InteractionRespondParams) (InteractionRespondResult, error) {
	if err := c.requireCapability(CapInteraction); err != nil {
		return InteractionRespondResult{}, err
	}
	if params.Values == nil {
		params.Values = map[string]any{}
	}
	var res InteractionRespondResult
	if err := c.Call(ctx, "interaction.respond", params, &res); err != nil {
		return InteractionRespondResult{}, err
	}
	if !res.Accepted || res.InteractionID != params.InteractionID || res.ResponseID != params.ResponseID {
		return InteractionRespondResult{}, fmt.Errorf("%w: interaction.respond invalid ack", ErrProtocolViolation)
	}
	return res, nil
}

func (c *Client) RuntimeDiscover(ctx context.Context) (RuntimeDiscoverResult, error) {
	if err := c.requireProtocolAtLeast("2.2"); err != nil {
		return RuntimeDiscoverResult{}, err
	}
	if err := c.requireCapability(CapRuntimeDiscover); err != nil {
		return RuntimeDiscoverResult{}, err
	}
	var res RuntimeDiscoverResult
	err := c.Call(ctx, "runtime.discover", map[string]any{}, &res)
	return res, err
}

func (c *Client) RuntimeProbe(ctx context.Context, path string) (RuntimeProbeResult, error) {
	if err := c.requireProtocolAtLeast("2.2"); err != nil {
		return RuntimeProbeResult{}, err
	}
	if err := c.requireCapability(CapRuntimeProbe); err != nil {
		return RuntimeProbeResult{}, err
	}
	var res RuntimeProbeResult
	if err := c.Call(ctx, "runtime.probe", RuntimeProbeParams{Path: path}, &res); err != nil {
		return RuntimeProbeResult{}, err
	}
	if res.Path != path {
		return RuntimeProbeResult{}, fmt.Errorf("%w: runtime.probe returned path %q, expected %q", ErrProtocolViolation, res.Path, path)
	}
	return res, nil
}

func (c *Client) RuntimeInstallPlan(ctx context.Context, params RuntimeInstallPlanParams) (RuntimeInstallPlanResult, error) {
	if err := c.requireProtocolAtLeast("2.2"); err != nil {
		return RuntimeInstallPlanResult{}, err
	}
	if err := c.requireCapability(CapRuntimeInstallPlan); err != nil {
		return RuntimeInstallPlanResult{}, err
	}
	var res RuntimeInstallPlanResult
	err := c.Call(ctx, "runtime.install.plan", params, &res)
	return res, err
}

func (c *Client) CustomizationList(ctx context.Context, params CustomizationListParams) (CustomizationListResult, error) {
	if err := c.requireProtocolAtLeast("2.3"); err != nil {
		return CustomizationListResult{}, err
	}
	if err := c.requireCapability(CapCustomizationList); err != nil {
		return CustomizationListResult{}, err
	}
	var res CustomizationListResult
	err := c.Call(ctx, "customization.list", params, &res)
	return res, err
}

func (c *Client) CustomizationDetail(ctx context.Context, params CustomizationDetailParams) (CustomizationDetailResult, error) {
	if err := c.requireProtocolAtLeast("2.3"); err != nil {
		return CustomizationDetailResult{}, err
	}
	if err := c.requireCapability(CapCustomizationList); err != nil {
		return CustomizationDetailResult{}, err
	}
	var res CustomizationDetailResult
	err := c.Call(ctx, "customization.detail", params, &res)
	return res, err
}

func (c *Client) AccountQuotaRead(ctx context.Context, params AccountQuotaReadParams) (AccountQuotaReadResult, error) {
	if err := c.requireCapability(CapAccountQuotaRead); err != nil {
		return AccountQuotaReadResult{}, err
	}
	var res AccountQuotaReadResult
	err := c.Call(ctx, "account.quota.read", params, &res)
	return res, err
}

// Close gracefully shuts down the proxy process and guarantees full process-group
// teardown (-pgid SIGTERM -> bounded grace -> SIGKILL) so zero orphans survive.
func (c *Client) Close(ctx context.Context) error {
	c.mu.Lock()
	alreadyClosed := c.closed
	c.shuttingDown = true
	c.mu.Unlock()

	if !alreadyClosed {
		shutCtx, cancel := context.WithTimeout(ctx, c.spec.ShutdownGrace)
		var okRes OKResult
		_ = c.Call(shutCtx, "shutdown", map[string]any{}, &okRes)
		cancel()

		c.closeStdin()

		if c.waitForProcessGroupExit(c.spec.ShutdownGrace) {
			c.waitClosedBounded(ctx)
			return nil
		}
	}

	err := c.killProcessGroup()
	c.waitClosedBounded(ctx)
	return err
}

func (c *Client) waitClosedBounded(ctx context.Context) {
	grace := c.spec.KillGrace * 2
	if grace < 2*time.Second {
		grace = 2 * time.Second
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-c.waitDone:
	case <-timer.C:
		_ = c.stdoutFile.Close()
		_ = c.stderrFile.Close()
	case <-ctx.Done():
		_ = c.stdoutFile.Close()
		_ = c.stderrFile.Close()
	}
}

func (c *Client) killProcessGroup() error {
	if !c.escalationAttempted.CompareAndSwap(false, true) {
		grace := c.spec.TermGrace + c.spec.KillGrace
		if grace < 2*time.Second {
			grace = 2 * time.Second
		}
		timer := time.NewTimer(grace)
		defer timer.Stop()
		select {
		case <-c.leaderDone:
			return nil
		case <-timer.C:
			return fmt.Errorf("proxy: timed out waiting on existing escalation for pgid %d", c.pgid)
		}
	}

	c.closeStdin()

	_ = signalProcessGroup(c.pgid, syscall.SIGTERM)
	if c.waitForProcessGroupExit(c.spec.TermGrace) {
		return nil
	}

	_ = signalProcessGroup(c.pgid, syscall.SIGKILL)
	if c.waitForProcessGroupExit(c.spec.KillGrace) {
		return nil
	}
	return fmt.Errorf("proxy: process group %d did not exit cleanly within grace period", c.pgid)
}

func (c *Client) waitForProcessGroupExit(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()

	for {
		leaderExited := false
		select {
		case <-c.leaderDone:
			leaderExited = true
		default:
		}
		if leaderExited && !processGroupAlive(c.pgid) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		<-ticker.C
	}
}

type keyLock struct {
	sync.Mutex
	refs int // Holder and waiters, protected by Supervisor.mu.
}

// Supervisor manages shared and per-session proxy clients keyed by logical ownership key.
type Supervisor struct {
	mu       sync.Mutex
	clients  map[string]*Client
	keyLocks map[string]*keyLock
}

// NewSupervisor creates a new proxy process supervisor.
func NewSupervisor() *Supervisor {
	return &Supervisor{
		clients:  make(map[string]*Client),
		keyLocks: make(map[string]*keyLock),
	}
}

// LockKey serializes concurrent creation/lifecycle operations for the same logical key (P1-03).
func (s *Supervisor) LockKey(key string) func() {
	s.mu.Lock()
	km := s.keyLocks[key]
	if km == nil {
		km = &keyLock{}
		s.keyLocks[key] = km
	}
	km.refs++
	s.mu.Unlock()
	km.Lock()
	return func() {
		km.Unlock()
		s.mu.Lock()
		km.refs--
		if km.refs == 0 {
			delete(s.keyLocks, key)
		}
		s.mu.Unlock()
	}
}

// Get returns an active proxy client by key if present and not closed.
func (s *Supervisor) Get(key string) (*Client, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.clients[key]
	if !ok {
		return nil, false
	}
	if c.IsClosed() {
		delete(s.clients, key)
		return nil, false
	}
	return c, true
}

// RegisterOrAdopt atomically elects a single live client under key and deterministically closes
// any losing duplicate client so concurrent shared-session creation never leaks an orphan process.
// It returns (winner, registeredNew) where registeredNew is true ONLY when client was newly stored
// under key and false when an existing live client was adopted (P1-03, P2-01).
func (s *Supervisor) RegisterOrAdopt(key string, client *Client) (winner *Client, registeredNew bool) {
	s.mu.Lock()
	if existing, ok := s.clients[key]; ok && existing != client && !existing.IsClosed() {
		s.mu.Unlock()
		if client != nil {
			_ = client.Close(context.Background())
		}
		return existing, false
	}
	s.clients[key] = client
	s.mu.Unlock()
	return client, true
}

// Register stores an already spawned/initialized client under key, closing any replaced live client (P1-03).
func (s *Supervisor) Register(key string, client *Client) {
	s.mu.Lock()
	prev := s.clients[key]
	s.clients[key] = client
	s.mu.Unlock()
	if prev != nil && prev != client && !prev.IsClosed() {
		_ = prev.Close(context.Background())
	}
}

// Ensure spawns and initializes a proxy client under key if not already running (serialized per key, P1-03).
func (s *Supervisor) Ensure(ctx context.Context, key string, spec SpawnSpec) (*Client, error) {
	if existing, ok := s.Get(key); ok {
		return existing, nil
	}
	unlock := s.LockKey(key)
	defer unlock()
	if existing, ok := s.Get(key); ok {
		return existing, nil
	}

	userOnExit := spec.OnExit
	spec.OnExit = func(info ExitInfo) {
		s.mu.Lock()
		if cur, ok := s.clients[key]; ok && cur.PID() == info.PID {
			delete(s.clients, key)
		}
		s.mu.Unlock()
		if userOnExit != nil {
			userOnExit(info)
		}
	}

	client, err := Spawn(ctx, spec)
	if err != nil {
		return nil, err
	}
	if _, err := client.Initialize(ctx); err != nil {
		_ = client.Close(context.Background())
		return nil, err
	}

	winner, _ := s.RegisterOrAdopt(key, client)
	return winner, nil
}

// Stop terminates and removes a specific proxy client by key.
func (s *Supervisor) Stop(ctx context.Context, key string) error {
	s.mu.Lock()
	c, ok := s.clients[key]
	if ok {
		delete(s.clients, key)
	}
	s.mu.Unlock()
	if !ok {
		return nil
	}
	return c.Close(ctx)
}

// StopClient performs identity-checked teardown: it removes key from the supervisor map ONLY if
// s.clients[key] == target (so a losing attach can NEVER kill a newer replacement client by key!),
// and closes target itself if not already closed (P1-01, P2-01).
func (s *Supervisor) StopClient(ctx context.Context, key string, target *Client) error {
	if target == nil {
		return nil
	}
	s.mu.Lock()
	if cur, ok := s.clients[key]; ok && cur == target {
		delete(s.clients, key)
	}
	s.mu.Unlock()
	if target.IsClosed() {
		return nil
	}
	return target.Close(ctx)
}

// StopMatching terminates and removes every supervised client satisfying pred, returning the
// closed clients so callers can also tear down idle cached clients independent of live sessions (P1-02).
func (s *Supervisor) StopMatching(ctx context.Context, pred func(key string, c *Client) bool) ([]*Client, error) {
	s.mu.Lock()
	var matched []*Client
	for k, c := range s.clients {
		if pred(k, c) {
			matched = append(matched, c)
			delete(s.clients, k)
		}
	}
	s.mu.Unlock()

	var errs []error
	for _, c := range matched {
		if err := c.Close(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	return matched, errors.Join(errs...)
}

// ShutdownAll gracefully stops every supervised proxy process and reaps all process groups.
func (s *Supervisor) ShutdownAll(ctx context.Context) error {
	s.mu.Lock()
	clients := make([]*Client, 0, len(s.clients))
	for k, c := range s.clients {
		clients = append(clients, c)
		delete(s.clients, k)
	}
	s.mu.Unlock()

	var errs []error
	var wg sync.WaitGroup
	var errMu sync.Mutex
	for _, c := range clients {
		wg.Add(1)
		go func(cl *Client) {
			defer wg.Done()
			if err := cl.Close(ctx); err != nil {
				errMu.Lock()
				errs = append(errs, err)
				errMu.Unlock()
			}
		}(c)
	}
	wg.Wait()
	return errors.Join(errs...)
}
