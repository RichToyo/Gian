package ws

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// TokenValidator validates the token supplied in the first WS `auth` frame.
type TokenValidator func(token string, mode ClientMode) (username string, ok bool)

// StateSyncProvider builds the initial state_sync payload sent to full clients after auth_ok.
type StateSyncProvider func(ctx context.Context) (StateSyncMessage, error)

// BadgeProvider returns the current Dock badge count for attention clients.
type BadgeProvider func(ctx context.Context) int

// AttentionLookupProvider reconciles stored OS notification refs for attention clients.
type AttentionLookupProvider func(ctx context.Context, refs []AttentionInboxRef) []AttentionControlItem

// CommandHandler handles an authenticated full-mode client command.
// Returning a *CommandError surfaces its explicit safe Code/Message to the caller;
// any other error is logged internally and sanitized to "internal error".
type CommandHandler func(ctx context.Context, client *Client, raw json.RawMessage) (any, error)

// CommandError carries a domain error code and client-safe message for WS frames.
type CommandError struct {
	Status  int // Optional HTTP equivalent for operation:result.
	Code    string
	Message string
}

func (e *CommandError) Error() string { return e.Message }

// SubscribeHandler tells a full-mode client what it can't know about a session it starts to follow.
type SubscribeHandler func(ctx context.Context, client *Client, sessionID string)

type registeredCommand struct {
	control  bool
	dispatch bool
	mutating bool
	handler  CommandHandler
}

// HubOptions configures the WebSocket Hub with explicit dependency injection.
type HubOptions struct {
	ValidateToken          TokenValidator
	StateSync              StateSyncProvider
	BadgeCount             BadgeProvider
	AttentionLookup        AttentionLookupProvider
	AllowedOrigins         []string
	Logger                 *slog.Logger
	MaxBufferedBytes       int64
	MaxWholeBufferedBytes  int64
	MaxWholeBufferedFrames int
	WriteTimeout           time.Duration
	HandshakeTimeout       time.Duration
	PingInterval           time.Duration
	PongWait               time.Duration
	CheckOrigin            func(r *http.Request) bool
}

// Hub manages WebSocket connections in dual modes (`full` and `attention`),
// tracks ALL upgraded sockets (authenticated and unauthenticated) for clean shutdown,
// enforces trusted origins, absolute pre-auth deadlines, subscribe-and-buffer snapshot
// consistency, final attention delivery validation, logout token revocation, and
// separated initial-snapshot, bounded whole-frame, and 1 MiB incremental backpressure accounting.
type Hub struct {
	validateToken          TokenValidator
	stateSync              StateSyncProvider
	badgeCount             BadgeProvider
	attentionLookup        AttentionLookupProvider
	logger                 *slog.Logger
	maxBufferedBytes       int64
	maxWholeBufferedBytes  int64
	maxWholeBufferedFrames int
	writeTimeout           time.Duration
	handshakeTimeout       time.Duration
	pingInterval           time.Duration
	pongWait               time.Duration
	upgrader               websocket.Upgrader

	mu       sync.RWMutex
	allConns map[*Client]struct{} // ALL upgraded connections (including unauthenticated)
	clients  map[*Client]struct{} // Broadcast-eligible authenticated clients (including snapshot-buffering)
	commands map[string]registeredCommand
	followed SubscribeHandler
	closed   bool

	dispatchCtx      context.Context
	dispatchCancel   context.CancelFunc
	dispatchWG       sync.WaitGroup
	activeDispatches int
	activeControls   int
}

// NewHub constructs a clean WebSocket Hub with no global state.
func NewHub(opts HubOptions) *Hub {
	maxBuf := opts.MaxBufferedBytes
	if maxBuf <= 0 {
		maxBuf = MaxBufferedBytes
	}
	maxWholeBuf := opts.MaxWholeBufferedBytes
	if maxWholeBuf <= 0 {
		maxWholeBuf = MaxWholeBufferedBytes
		if maxBuf*8 > maxWholeBuf {
			maxWholeBuf = maxBuf * 8
		}
	}
	maxWholeFrames := opts.MaxWholeBufferedFrames
	if maxWholeFrames <= 0 {
		maxWholeFrames = MaxWholeBufferedFrames
	}
	writeTimeout := opts.WriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = 10 * time.Second
	}
	handshakeTimeout := opts.HandshakeTimeout
	if handshakeTimeout <= 0 {
		handshakeTimeout = 15 * time.Second
	}
	pongWait := opts.PongWait
	if pongWait <= 0 {
		pongWait = 60 * time.Second
	}
	pingInterval := opts.PingInterval
	if pingInterval <= 0 {
		pingInterval = (pongWait * 4) / 10
		if pingInterval <= 0 {
			pingInterval = 25 * time.Second
		}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	checkOrigin := opts.CheckOrigin
	if checkOrigin == nil {
		checkOrigin = MakeTrustedOriginChecker(opts.AllowedOrigins)
	}
	validateToken := opts.ValidateToken
	if validateToken == nil {
		validateToken = func(token string, _ ClientMode) (string, bool) {
			if token == "" {
				return "", false
			}
			return "dev", true
		}
	}
	badgeCount := opts.BadgeCount
	if badgeCount == nil {
		badgeCount = func(context.Context) int { return 0 }
	}
	attentionLookup := opts.AttentionLookup
	if attentionLookup == nil {
		attentionLookup = func(context.Context, []AttentionInboxRef) []AttentionControlItem {
			return []AttentionControlItem{}
		}
	}

	dispatchCtx, dispatchCancel := context.WithCancel(context.Background())
	return &Hub{
		dispatchCtx:            dispatchCtx,
		dispatchCancel:         dispatchCancel,
		validateToken:          validateToken,
		stateSync:              opts.StateSync,
		badgeCount:             badgeCount,
		attentionLookup:        attentionLookup,
		logger:                 logger,
		maxBufferedBytes:       maxBuf,
		maxWholeBufferedBytes:  maxWholeBuf,
		maxWholeBufferedFrames: maxWholeFrames,
		writeTimeout:           writeTimeout,
		handshakeTimeout:       handshakeTimeout,
		pingInterval:           pingInterval,
		pongWait:               pongWait,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  4096,
			WriteBufferSize: 4096,
			CheckOrigin:     checkOrigin,
		},
		allConns: make(map[*Client]struct{}),
		clients:  make(map[*Client]struct{}),
		commands: make(map[string]registeredCommand),
	}
}

// MakeTrustedOriginChecker returns a strict WebSocket Origin validator:
//   - Absent Origin header is allowed (non-browser native/CLI clients).
//   - When Origin is present, it MUST match same-origin (Origin host == request Host)
//     OR an explicitly configured origin in allowedOrigins.
func MakeTrustedOriginChecker(allowedOrigins []string) func(r *http.Request) bool {
	allowed := make(map[string]bool, len(allowedOrigins))
	for _, raw := range allowedOrigins {
		if norm := normalizeOrigin(raw); norm != "" {
			allowed[norm] = true
		}
	}
	return func(r *http.Request) bool {
		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin == "" {
			return true
		}
		norm := normalizeOrigin(origin)
		if norm == "" {
			return false
		}
		if allowed[norm] {
			return true
		}
		u, err := url.Parse(norm)
		if err != nil {
			return false
		}
		return strings.EqualFold(u.Host, r.Host)
	}
}

func normalizeOrigin(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	if u.Path != "" && u.Path != "/" || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

// validateAttentionOutbound enforces strictly typed, validated payloads at the final
// attention delivery boundary so neither Broadcast nor Send can ever serialize an
// unvalidated or arbitrary payload onto an attention connection (P1-4).
func validateAttentionOutbound(msg OutboundMessage) error {
	switch msg.Type {
	case "auth_ok":
		p, ok := msg.Payload.(AuthOKMessage)
		if !ok || p.Type != "auth_ok" || p.User == "" {
			return fmt.Errorf("invalid auth_ok attention payload")
		}
		return nil
	case "attention:badge":
		p, ok := msg.Payload.(AttentionBadgeMessage)
		if !ok || p.Type != "attention:badge" || p.Count < 0 || p.Count > AttentionBadgeMax {
			return fmt.Errorf("invalid attention:badge payload")
		}
		return nil
	case "attention:control":
		p, ok := msg.Payload.(AttentionControlMessage)
		if !ok {
			return fmt.Errorf("invalid attention:control payload")
		}
		return p.Validate()
	case "attention":
		env, ok := msg.Payload.(AttentionEnvelope)
		if !ok || env == nil {
			return fmt.Errorf("attention frame must implement AttentionEnvelope")
		}
		return env.Validate()
	default:
		return fmt.Errorf("frame type %q forbidden on attention socket", msg.Type)
	}
}

// RegisterCommand registers a handler for a full-mode client->server command type.
func (h *Hub) RegisterCommand(cmdType string, mutating bool, handler CommandHandler) {
	h.mu.Lock()
	h.commands[cmdType] = registeredCommand{mutating: mutating, handler: handler}
	h.mu.Unlock()
}

// OnSubscribe registers what happens when a full-mode client starts to follow a session.
func (h *Hub) OnSubscribe(handler SubscribeHandler) {
	h.mu.Lock()
	h.followed = handler
	h.mu.Unlock()
}

func (h *Hub) clientFollows(ctx context.Context, c *Client, sessionIDs ...string) {
	h.mu.RLock()
	handler := h.followed
	h.mu.RUnlock()
	if handler == nil {
		return
	}
	for _, id := range sessionIDs {
		handler(ctx, c, id)
	}
}

// ClientCount returns the number of currently authenticated, broadcast-eligible clients.
func (h *Hub) ClientCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

// ConnectionCount returns the total number of live upgraded connections (including unauthenticated).
func (h *Hub) ConnectionCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.allConns)
}

// RevokeToken immediately disconnects all active WebSocket connections authenticated
// with token (e.g. upon POST /api/auth/logout), preventing post-logout broadcast leakage (P1-19).
func (h *Hub) RevokeToken(token string) {
	if token == "" {
		return
	}
	h.mu.RLock()
	targets := make([]*Client, 0)
	for c := range h.allConns {
		if c.matchesAuthToken(token) {
			targets = append(targets, c)
		}
	}
	h.mu.RUnlock()

	for _, c := range targets {
		c.revokeClose(CloseAuthRequired, "session_revoked")
	}
}

// Broadcast delivers msg to all eligible authenticated clients without blocking.
// Clients currently building their initial state_sync snapshot buffer matching
// broadcasts and flush them immediately after state_sync (P1-3).
// Attention clients enforce strict final delivery-boundary validation (P1-4).
func (h *Hub) Broadcast(msg OutboundMessage) {
	h.mu.RLock()
	var fullTargets []*Client
	var attnTargets []*Client
	for c := range h.clients {
		if !c.shouldReceive(msg) {
			continue
		}
		if c.Mode() == ModeAttention {
			attnTargets = append(attnTargets, c)
		} else {
			fullTargets = append(fullTargets, c)
		}
	}
	h.mu.RUnlock()

	if len(fullTargets) == 0 && len(attnTargets) == 0 {
		return
	}

	// Enforce final attention delivery boundary BEFORE marshaling to attention sockets (P1-4).
	if len(attnTargets) > 0 {
		if err := validateAttentionOutbound(msg); err != nil {
			h.logger.Warn("dropped invalid attention broadcast at delivery boundary", "type", msg.Type, "error", err)
			attnTargets = nil
		}
	}
	if len(fullTargets) == 0 && len(attnTargets) == 0 {
		return
	}

	raw, err := json.Marshal(msg.Payload)
	if err != nil {
		return
	}

	for _, c := range fullTargets {
		c.enqueue(raw, frameClassIncremental)
	}
	for _, c := range attnTargets {
		c.enqueue(raw, frameClassIncremental)
	}
}

// BroadcastBadge sends an exact-key attention:badge frame strictly to attention clients.
func (h *Hub) BroadcastBadge(count int) {
	if count < 0 {
		count = 0
	}
	if count > AttentionBadgeMax {
		count = AttentionBadgeMax
	}
	h.Broadcast(OutboundMessage{
		Type: "attention:badge",
		Payload: AttentionBadgeMessage{
			Type:  "attention:badge",
			Count: count,
		},
	})
}

// BroadcastAttention validates and sends a strictly typed AttentionEnvelope
// (SessionAttentionMessage, ScheduleConfirmationAttentionMessage or MessageAttentionMessage)
// to both full and attention clients. Returns an error without sending if validation fails.
func (h *Hub) BroadcastAttention(env AttentionEnvelope) error {
	if env == nil {
		return fmt.Errorf("ws: nil attention envelope")
	}
	if err := env.Validate(); err != nil {
		return fmt.Errorf("ws: invalid attention envelope: %w", err)
	}
	if m, ok := env.(MessageAttentionMessage); ok {
		h.Broadcast(OutboundMessage{Type: "attention", Payload: m, Only: ModeAttention})
		m.Type = "im:attention"
		h.Broadcast(OutboundMessage{Type: m.Type, Payload: m, Only: ModeFull})
		return nil
	}
	h.Broadcast(OutboundMessage{
		Type:    "attention",
		Payload: env,
	})
	return nil
}

// BroadcastAttentionControl sends an attention:control frame strictly to attention clients.
func (h *Hub) BroadcastAttentionControl(items []AttentionControlItem) {
	if items == nil {
		items = []AttentionControlItem{}
	}
	if len(items) > AttentionLookupMax {
		items = items[:AttentionLookupMax]
	}
	h.Broadcast(OutboundMessage{
		Type: "attention:control",
		Payload: AttentionControlMessage{
			Type:  "attention:control",
			Items: items,
		},
	})
}

// Close closes ALL upgraded connections (authenticated and unauthenticated), cancels
// active handlers, and waits for bounded termination up to ctx.Done().
func (h *Hub) Close(ctx context.Context) error {
	h.mu.Lock()
	h.closed = true
	h.dispatchCancel()
	conns := make([]*Client, 0, len(h.allConns))
	for c := range h.allConns {
		conns = append(conns, c)
	}
	h.mu.Unlock()

	for _, c := range conns {
		c.cancel()
		c.closeWith(websocket.CloseGoingAway, "server shutting down")
	}

	for _, c := range conns {
		select {
		case <-c.done:
		case <-ctx.Done():
			// A stalled write can outlive the shutdown budget. Closing the
			// transport interrupts both pumps without another protocol write.
			for _, pending := range conns {
				_ = pending.conn.Close()
			}
			return ctx.Err()
		}
	}
	return h.waitDispatches(ctx)
}

// ServeHTTP clears any HTTP server read/write deadlines before upgrading and runs
// the tracked WebSocket client loop.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	closed := h.closed
	h.mu.RUnlock()
	if closed {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":"server_shutting_down"}`))
		return
	}

	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Time{})
	_ = rc.SetWriteDeadline(time.Time{})

	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}

	connCtx, connCancel := context.WithCancel(r.Context())
	c := newClient(h, conn, connCancel)
	if !h.trackConn(c) {
		connCancel()
		_ = conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseGoingAway, "server shutting down"),
			time.Now().Add(time.Second),
		)
		_ = conn.Close()
		return
	}

	go c.writeLoop()
	c.readLoop(connCtx)
}

func (h *Hub) trackConn(c *Client) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	h.allConns[c] = struct{}{}
	return true
}

func (h *Hub) activateClient(c *Client) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	h.clients[c] = struct{}{}
	return true
}

func (h *Hub) removeClient(c *Client) {
	h.mu.Lock()
	delete(h.clients, c)
	h.mu.Unlock()
}

func (h *Hub) untrackConn(c *Client) {
	h.mu.Lock()
	delete(h.clients, c)
	delete(h.allConns, c)
	h.mu.Unlock()
}

type frameClass uint8

const (
	frameClassIncremental frameClass = iota
	frameClassInitial
	frameClassWhole
)

type queuedFrame struct {
	data  []byte
	class frameClass
}

// Client represents a single WebSocket connection managed by Hub.
type Client struct {
	dispatching    bool // command lifecycle fields are protected by hub.mu
	controlRunning bool
	commands       []queuedCommand
	commandBytes   int

	hub    *Hub
	conn   *websocket.Conn
	cancel context.CancelFunc

	modeMu          sync.RWMutex
	authed          bool
	mode            ClientMode
	user            string
	authToken       string
	hasSubscription bool
	primarySub      *string
	subOrder        []string
	subSet          map[string]struct{}

	sendMu                   sync.Mutex
	buffering                bool // true while building initial state_sync snapshot (P1-3)
	pendingBroadcasts        []queuedFrame
	queue                    []queuedFrame
	initialBufferedBytes     int64 // separate accounting for initial snapshot (P1-6)
	incrementalBufferedBytes int64 // strictly capped at hub.maxBufferedBytes (1 MiB)
	wholeBufferedBytes       int64 // strictly capped at hub.maxWholeBufferedBytes (8 MiB)
	wholeBufferedFrames      int   // strictly capped at hub.maxWholeBufferedFrames (32)
	closed                   bool
	closeCode                int
	closeReason              string
	notifyCh                 chan struct{}
	writeDone                chan struct{}
	done                     chan struct{}
}

func newClient(hub *Hub, conn *websocket.Conn, cancel context.CancelFunc) *Client {
	return &Client{
		hub:       hub,
		conn:      conn,
		cancel:    cancel,
		mode:      ModeFull,
		subOrder:  []string{},
		subSet:    make(map[string]struct{}),
		notifyCh:  make(chan struct{}, 1),
		writeDone: make(chan struct{}),
		done:      make(chan struct{}),
	}
}

func (c *Client) isAuthed() bool {
	c.modeMu.RLock()
	defer c.modeMu.RUnlock()
	return c.authed
}

func (c *Client) matchesAuthToken(token string) bool {
	c.modeMu.RLock()
	stored := c.authToken
	authed := c.authed
	c.modeMu.RUnlock()
	if !authed || stored == "" || len(stored) != len(token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(stored), []byte(token)) == 1
}

// Mode returns the authenticated client mode.
func (c *Client) Mode() ClientMode {
	c.modeMu.RLock()
	defer c.modeMu.RUnlock()
	return c.mode
}

// Send delivers a unicast outbound message to this client under the 1 MiB
// incremental backlog cap, strictly enforcing final attention delivery validation
// when mode == ModeAttention (P1-4).
func (c *Client) Send(msg OutboundMessage) {
	c.sendInternal(msg, frameClassIncremental)
}

// SendWhole delivers an explicitly requested unicast outbound message (such as a
// full term:replay snapshot) that may legitimately exceed the 1 MiB incremental
// backlog cap without evicting a healthy client.
//
// Bounded-memory invariant:
//   - Whole frames are accounted separately from incrementalBufferedBytes so a
//     single >1 MiB replay neither triggers 1 MiB incremental eviction nor starves
//     concurrent normal traffic while draining.
//   - Queued whole frames (including any frame currently in flight inside writeLoop)
//     are still strictly bounded by both hub.maxWholeBufferedBytes (default 8 MiB)
//     and hub.maxWholeBufferedFrames (default 32). Exceeding either limit evicts
//     the slow or abusive client with 1013 (CloseTryAgainLater) and releases its
//     queue immediately, keeping post-handshake memory per client <= 9 MiB.
//   - Normal Send and Broadcast traffic keeps the strict 1 MiB incremental cap.
//   - Final attention delivery validation (P1-4) still applies when mode == ModeAttention.
func (c *Client) SendWhole(msg OutboundMessage) {
	c.sendInternal(msg, frameClassWhole)
}

func (c *Client) sendInternal(msg OutboundMessage, class frameClass) {
	if c == nil {
		return
	}
	c.modeMu.RLock()
	mode := c.mode
	c.modeMu.RUnlock()

	if mode == ModeAttention {
		if err := validateAttentionOutbound(msg); err != nil {
			c.hub.logger.Warn("dropped invalid attention unicast frame at delivery boundary", "type", msg.Type, "error", err)
			return
		}
	}
	raw, err := json.Marshal(msg.Payload)
	if err != nil {
		return
	}
	c.enqueue(raw, class)
}

func (c *Client) shouldReceive(msg OutboundMessage) bool {
	c.modeMu.RLock()
	defer c.modeMu.RUnlock()

	if !c.authed || msg.Only != "" && msg.Only != c.mode {
		return false
	}
	if c.mode == ModeAttention {
		return msg.Type == "attention" || msg.Type == "attention:control" || msg.Type == "attention:badge"
	}
	if msg.Type == "attention:badge" {
		return false
	}
	if msg.Type == "event" {
		if !c.hasSubscription {
			return true
		}
		if c.primarySub != nil && *c.primarySub == msg.SessionID {
			return true
		}
		_, inSet := c.subSet[msg.SessionID]
		return inSet
	}
	return true
}

func (c *Client) enqueue(data []byte, class frameClass) {
	c.sendMu.Lock()
	if c.closed {
		c.sendMu.Unlock()
		return
	}

	size := int64(len(data))
	switch class {
	case frameClassIncremental:
		if c.incrementalBufferedBytes+size > c.hub.maxBufferedBytes {
			c.evictLocked()
			return
		}
	case frameClassWhole:
		if c.wholeBufferedFrames >= c.hub.maxWholeBufferedFrames || c.wholeBufferedBytes+size > c.hub.maxWholeBufferedBytes {
			c.evictLocked()
			return
		}
	}

	frame := queuedFrame{data: data, class: class}
	// While initial snapshot is being assembled, buffer concurrent incremental
	// and whole frames so they flush right after state_sync with zero loss (P1-3).
	if class != frameClassInitial && c.buffering {
		c.pendingBroadcasts = append(c.pendingBroadcasts, frame)
		c.addBufferedLocked(class, size)
		c.sendMu.Unlock()
		return
	}

	c.queue = append(c.queue, frame)
	c.addBufferedLocked(class, size)
	c.sendMu.Unlock()
	c.signalWriter()
}

func (c *Client) addBufferedLocked(class frameClass, size int64) {
	switch class {
	case frameClassInitial:
		c.initialBufferedBytes += size
	case frameClassWhole:
		c.wholeBufferedBytes += size
		c.wholeBufferedFrames++
	default:
		c.incrementalBufferedBytes += size
	}
}

func (c *Client) subBufferedLocked(class frameClass, size int64) {
	switch class {
	case frameClassInitial:
		c.initialBufferedBytes -= size
		if c.initialBufferedBytes < 0 {
			c.initialBufferedBytes = 0
		}
	case frameClassWhole:
		c.wholeBufferedBytes -= size
		if c.wholeBufferedBytes < 0 {
			c.wholeBufferedBytes = 0
		}
		c.wholeBufferedFrames--
		if c.wholeBufferedFrames < 0 {
			c.wholeBufferedFrames = 0
		}
	default:
		c.incrementalBufferedBytes -= size
		if c.incrementalBufferedBytes < 0 {
			c.incrementalBufferedBytes = 0
		}
	}
}

// evictLocked marks the slow client evicted with 1013 and releases c.sendMu.
func (c *Client) evictLocked() {
	c.closed = true
	c.closeCode = CloseTryAgainLater
	c.closeReason = "client is not keeping up"
	c.queue = nil
	c.pendingBroadcasts = nil
	c.initialBufferedBytes = 0
	c.incrementalBufferedBytes = 0
	c.wholeBufferedBytes = 0
	c.wholeBufferedFrames = 0
	c.buffering = false
	c.sendMu.Unlock()

	c.hub.removeClient(c)
	c.cancel()
	c.signalWriter()
}

// commitInitialHandshake atomically enqueues initial frames (auth_ok + state_sync/badge)
// followed by any broadcasts buffered during snapshot assembly, then disables buffering (P1-3).
func (c *Client) commitInitialHandshake(initialFrames [][]byte) {
	c.sendMu.Lock()
	if c.closed {
		c.sendMu.Unlock()
		return
	}
	for _, frame := range initialFrames {
		c.queue = append(c.queue, queuedFrame{data: frame, class: frameClassInitial})
		c.initialBufferedBytes += int64(len(frame))
	}
	// Buffered frames are already accounted in incrementalBufferedBytes / wholeBufferedBytes.
	c.queue = append(c.queue, c.pendingBroadcasts...)
	c.pendingBroadcasts = nil
	c.buffering = false
	c.sendMu.Unlock()
	c.signalWriter()
}

// revokeClose immediately discards any queued application frames and pending
// broadcasts, resets buffer accounting, cancels the client context, and triggers
// immediate close frame delivery without draining stale frames (P2-1).
func (c *Client) revokeClose(code int, reason string) {
	c.sendMu.Lock()
	if !c.closed {
		c.closed = true
		c.closeCode = code
		c.closeReason = reason
	}
	c.queue = nil
	c.pendingBroadcasts = nil
	c.initialBufferedBytes = 0
	c.incrementalBufferedBytes = 0
	c.wholeBufferedBytes = 0
	c.wholeBufferedFrames = 0
	c.buffering = false
	c.sendMu.Unlock()

	c.hub.removeClient(c)
	c.cancel()
	_ = c.conn.SetReadDeadline(time.Now())
	c.signalWriter()
}

func (c *Client) isClosed() bool {
	c.sendMu.Lock()
	closed := c.closed
	c.sendMu.Unlock()
	return closed
}

func (c *Client) closeWith(code int, reason string) {
	c.sendMu.Lock()
	if !c.closed {
		c.closed = true
		c.closeCode = code
		c.closeReason = reason
		c.pendingBroadcasts = nil
		c.buffering = false
	}
	c.sendMu.Unlock()
	c.hub.removeClient(c)
	c.signalWriter()
}

func (c *Client) signalWriter() {
	select {
	case c.notifyCh <- struct{}{}:
	default:
	}
}

func (c *Client) writeLoop() {
	defer close(c.writeDone)
	// A handler may be waiting for cancellation rather than reading the
	// socket, so closing the transport alone cannot release readLoop.
	defer c.cancel()
	pingTicker := time.NewTicker(c.hub.pingInterval)
	defer pingTicker.Stop()

	for {
		c.sendMu.Lock()
		if len(c.queue) == 0 && c.closed {
			code := c.closeCode
			reason := c.closeReason
			c.sendMu.Unlock()
			c.writeCloseAndShutdown(code, reason)
			return
		}
		if len(c.queue) > 0 {
			frame := c.queue[0]
			c.queue[0] = queuedFrame{}
			c.queue = c.queue[1:]
			if len(c.queue) == 0 {
				if cap(c.queue) > 64 {
					c.queue = nil
				} else {
					c.queue = c.queue[:0]
				}
			}
			c.sendMu.Unlock()

			_ = c.conn.SetWriteDeadline(time.Now().Add(c.hub.writeTimeout))
			err := c.conn.WriteMessage(websocket.TextMessage, frame.data)

			c.sendMu.Lock()
			c.subBufferedLocked(frame.class, int64(len(frame.data)))
			if err != nil {
				c.closed = true
				c.closeCode = CloseInternalError
				c.closeReason = "send failed"
				c.queue = nil
				c.pendingBroadcasts = nil
				c.initialBufferedBytes = 0
				c.incrementalBufferedBytes = 0
				c.wholeBufferedBytes = 0
				c.wholeBufferedFrames = 0
				c.sendMu.Unlock()
				c.hub.removeClient(c)
				_ = c.conn.Close()
				return
			}
			c.sendMu.Unlock()
			continue
		}
		c.sendMu.Unlock()

		select {
		case <-c.notifyCh:
		case <-pingTicker.C:
			if !c.isAuthed() {
				continue
			}
			_ = c.conn.SetWriteDeadline(time.Now().Add(c.hub.writeTimeout))
			if err := c.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(c.hub.writeTimeout)); err != nil {
				c.closeWith(CloseInternalError, "ping failed")
				_ = c.conn.Close()
				return
			}
		}
	}
}

func (c *Client) writeCloseAndShutdown(code int, reason string) {
	if code != 0 {
		_ = c.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(code, reason),
			time.Now().Add(time.Second),
		)
	}
	_ = c.conn.Close()
}

func (c *Client) readLoop(ctx context.Context) {
	defer func() {
		c.cancel()
		c.closeWith(websocket.CloseNormalClosure, "")
		<-c.writeDone
		c.hub.untrackConn(c)
		close(c.done)
	}()

	c.conn.SetReadLimit(2 * 1024 * 1024)

	// P1-5: Ping/Pong handlers MUST NOT extend the strict pre-authentication handshake deadline!
	c.conn.SetPingHandler(func(appData string) error {
		if c.isAuthed() {
			_ = c.conn.SetReadDeadline(time.Now().Add(c.hub.pongWait))
		}
		return c.conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(time.Second))
	})
	c.conn.SetPongHandler(func(string) error {
		if c.isAuthed() {
			return c.conn.SetReadDeadline(time.Now().Add(c.hub.pongWait))
		}
		return nil
	})

	// Strict absolute pre-auth deadline.
	_ = c.conn.SetReadDeadline(time.Now().Add(c.hub.handshakeTimeout))
	for {
		msgType, raw, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		if msgType != websocket.TextMessage {
			c.closeWith(CloseProtocolError, "expected_text_frame")
			return
		}

		c.modeMu.RLock()
		authed := c.authed
		mode := c.mode
		c.modeMu.RUnlock()

		if !authed {
			if !c.handleAuth(ctx, raw) {
				return
			}
			_ = c.conn.SetReadDeadline(time.Now().Add(c.hub.pongWait))
			continue
		}

		_ = c.conn.SetReadDeadline(time.Now().Add(c.hub.pongWait))

		// P2-1: Stop inbound command dispatch once revoked or cancelled.
		if ctx.Err() != nil || c.isClosed() {
			return
		}

		if mode == ModeAttention {
			if !c.handleAttentionInbound(ctx, raw) {
				return
			}
			continue
		}

		if !c.handleFullInbound(ctx, raw) {
			return
		}
	}
}

func (c *Client) handleAuth(ctx context.Context, raw []byte) bool {
	var frame struct {
		Type   string `json:"type"`
		Token  string `json:"token"`
		Client string `json:"client"`
	}
	if err := json.Unmarshal(raw, &frame); err != nil {
		c.closeWith(CloseProtocolError, "invalid_json")
		return false
	}
	if frame.Type != "auth" {
		c.closeWith(CloseAuthRequired, "auth_required")
		return false
	}
	if frame.Token == "" {
		c.closeWith(CloseAuthRequired, "auth_failed")
		return false
	}
	mode := ModeFull
	switch frame.Client {
	case "":
		mode = ModeFull
	case "attention":
		mode = ModeAttention
	default:
		c.closeWith(CloseProtocolError, "invalid_client_mode")
		return false
	}

	user, ok := c.hub.validateToken(frame.Token, mode)
	if !ok {
		c.closeWith(CloseAuthRequired, "auth_failed")
		return false
	}

	// P1-3: Subscribe-and-buffer BEFORE building the consistent snapshot so zero
	// broadcasts emitted during snapshot construction can be lost, while guaranteeing
	// strict wire order: auth_ok -> state_sync -> buffered broadcasts -> live stream!
	c.modeMu.Lock()
	c.authed = true
	c.mode = mode
	c.user = user
	c.authToken = frame.Token
	c.modeMu.Unlock()

	c.sendMu.Lock()
	c.buffering = true
	c.sendMu.Unlock()

	if !c.hub.activateClient(c) {
		c.closeWith(websocket.CloseGoingAway, "server shutting down")
		return false
	}

	// P1-1: Revalidate token AFTER registering in hub.clients/allConns so a concurrent
	// logout that finished scanning connections prior to registration cannot leave a
	// revoked socket alive.
	if _, stillValid := c.hub.validateToken(frame.Token, mode); !stillValid {
		c.revokeClose(CloseAuthRequired, "session_revoked")
		return false
	}

	authBytes, err := json.Marshal(AuthOKMessage{Type: "auth_ok", User: user})
	if err != nil {
		c.closeWith(CloseInternalError, "auth_encode_failed")
		return false
	}
	initialFrames := [][]byte{authBytes}

	if mode == ModeFull {
		if c.hub.stateSync != nil {
			snap, err := c.hub.stateSync(ctx)
			if err != nil {
				c.hub.logger.Error("ws state_sync snapshot failed", "error", err)
				c.closeWith(CloseInternalError, "state_sync_failed")
				return false
			}
			snap.Type = "state_sync"
			if snap.Sessions == nil {
				snap.Sessions = []storage.SessionWire{}
			}
			if snap.Sidechats == nil {
				snap.Sidechats = []any{}
			}
			if snap.Workspaces == nil {
				snap.Workspaces = []storage.WorkspaceWire{}
			}
			if snap.Tasks == nil {
				snap.Tasks = []any{}
			}
			if snap.Approvals == nil {
				snap.Approvals = []any{}
			}
			if snap.Inbox != nil && snap.Inbox.Items == nil {
				snap.Inbox.Items = []storage.InboxItemPublic{}
			}
			snapBytes, err := json.Marshal(snap)
			if err != nil {
				c.hub.logger.Error("ws state_sync marshal failed", "error", err)
				c.closeWith(CloseInternalError, "state_sync_failed")
				return false
			}
			initialFrames = append(initialFrames, snapBytes)
		}
	} else {
		count := c.hub.badgeCount(ctx)
		if count < 0 {
			count = 0
		}
		if count > AttentionBadgeMax {
			count = AttentionBadgeMax
		}
		badgeBytes, err := json.Marshal(AttentionBadgeMessage{Type: "attention:badge", Count: count})
		if err != nil {
			c.closeWith(CloseInternalError, "badge_encode_failed")
			return false
		}
		initialFrames = append(initialFrames, badgeBytes)
	}

	// P1-1: Final revalidation right before committing initial handshake so any logout
	// that raced with snapshot construction closes the socket cleanly with 4001.
	if _, stillValid := c.hub.validateToken(frame.Token, mode); !stillValid {
		c.revokeClose(CloseAuthRequired, "session_revoked")
		return false
	}

	c.commitInitialHandshake(initialFrames)
	return true
}

func (c *Client) handleAttentionInbound(ctx context.Context, raw []byte) bool {
	var envelope struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		c.closeWith(CloseProtocolError, "invalid_json")
		return false
	}
	if envelope.Type == "attention:lookup" {
		refs, err := validateAttentionLookup(raw)
		if err != nil {
			c.closeWith(CloseProtocolError, "invalid_attention_lookup")
			return false
		}
		items := c.hub.attentionLookup(ctx, refs)
		if items == nil {
			items = []AttentionControlItem{}
		}
		if len(items) > AttentionLookupMax {
			items = items[:AttentionLookupMax]
		}
		c.Send(OutboundMessage{
			Type: "attention:control",
			Payload: AttentionControlMessage{
				Type:  "attention:control",
				Items: items,
			},
		})
		return true
	}
	c.closeWith(CloseAttentionReadOnly, "attention_read_only")
	return false
}

type commandEnvelope struct {
	Type      string `json:"type"`
	RequestID string `json:"request_id"`
	SessionID string `json:"session_id"`
}

func (c *Client) handleFullInbound(ctx context.Context, raw []byte) bool {
	var envelope commandEnvelope
	if err := json.Unmarshal(raw, &envelope); err != nil {
		c.closeWith(CloseProtocolError, "invalid_json")
		return false
	}

	switch envelope.Type {
	case "ping":
		c.Send(OutboundMessage{Type: "pong", Payload: PongMessage{Type: "pong"}})
		return true

	case "events:subscribe":
		var sub struct {
			SessionID *string `json:"session_id"`
		}
		if err := json.Unmarshal(raw, &sub); err != nil {
			c.sendError("invalid_subscribe", "invalid subscribe payload", "", envelope.Type, envelope.RequestID)
			return true
		}
		if sub.SessionID != nil && !isValidSubscriptionSessionID(*sub.SessionID) {
			c.sendError("invalid_subscribe", "session_id must be 1..200 chars", "", envelope.Type, envelope.RequestID)
			return true
		}
		c.modeMu.Lock()
		c.hasSubscription = true
		c.primarySub = sub.SessionID
		c.modeMu.Unlock()
		if sub.SessionID != nil {
			c.hub.clientFollows(ctx, c, *sub.SessionID)
		}
		return true

	case "events:subscribe_set":
		var sub struct {
			Op         string   `json:"op"`
			SessionIDs []string `json:"session_ids"`
		}
		if err := json.Unmarshal(raw, &sub); err != nil {
			c.sendError("invalid_subscribe_set", "invalid subscribe_set payload", "", envelope.Type, envelope.RequestID)
			return true
		}
		if sub.Op != "replace" && sub.Op != "add" && sub.Op != "remove" {
			c.sendError("invalid_subscribe_set", "unsupported op", "", envelope.Type, envelope.RequestID)
			return true
		}
		if sub.SessionIDs == nil {
			c.sendError("invalid_subscribe_set", "session_ids must be an array", "", envelope.Type, envelope.RequestID)
			return true
		}
		for _, id := range sub.SessionIDs {
			if !isValidSubscriptionSessionID(id) {
				c.sendError("invalid_subscribe_set", "each session_id must be 1..200 chars", "", envelope.Type, envelope.RequestID)
				return true
			}
		}
		ack := c.applySubscribeSet(sub.Op, sub.SessionIDs)
		c.Send(OutboundMessage{Type: "events:subscribed", Payload: ack})
		c.hub.clientFollows(ctx, c, ack.Added...)
		return true
	}

	c.hub.mu.RLock()
	cmd, ok := c.hub.commands[envelope.Type]
	c.hub.mu.RUnlock()
	if !ok {
		msg := "unsupported command"
		c.sendError("unknown_command", msg, envelope.SessionID, envelope.Type, envelope.RequestID)
		if envelope.RequestID != "" {
			c.Send(OutboundMessage{
				Type: "operation:result",
				Payload: OperationResultMessage{
					Type:        "operation:result",
					RequestID:   envelope.RequestID,
					RequestType: envelope.Type,
					OK:          false,
					Error:       &OperationError{Code: "unknown_command", Message: msg},
				},
			})
		}
		return true
	}

	var admitted bool
	if cmd.control {
		admitted = c.tryControl(ctx, func(runCtx context.Context) { c.runCommand(runCtx, raw, envelope, cmd) })
	} else {
		admitted = c.enqueueCommand(ctx, raw, envelope, cmd)
	}
	if admitted {
		return true
	}
	cmd.handler = func(context.Context, *Client, json.RawMessage) (any, error) {
		return nil, &CommandError{Code: "SESSION_BUSY", Message: "The command queue is full. Try again after the pending operation finishes."}
	}
	return c.runCommand(ctx, raw, envelope, cmd)
}

func (c *Client) runCommand(ctx context.Context, raw []byte, envelope commandEnvelope, cmd registeredCommand) bool {
	result, err := cmd.handler(ctx, c, json.RawMessage(raw))
	if err != nil {
		code := "internal_error"
		msg := "internal error"
		var status int
		var cmdErr *CommandError
		if errors.As(err, &cmdErr) && cmdErr.Code != "" {
			status = cmdErr.Status
			code = cmdErr.Code
			msg = cmdErr.Message
		} else {
			c.hub.logger.Error("ws command failed", "type", envelope.Type, "error", err)
		}
		c.sendError(code, msg, envelope.SessionID, envelope.Type, envelope.RequestID)
		if envelope.RequestID != "" {
			c.Send(OutboundMessage{
				Type: "operation:result",
				Payload: OperationResultMessage{
					Type:        "operation:result",
					RequestID:   envelope.RequestID,
					RequestType: envelope.Type,
					OK:          false,
					Error:       &OperationError{Status: status, Code: code, Message: msg},
				},
			})
		}
		return true
	}

	if envelope.RequestID != "" && cmd.mutating {
		c.Send(OutboundMessage{
			Type: "operation:result",
			Payload: OperationResultMessage{
				Type:        "operation:result",
				RequestID:   envelope.RequestID,
				RequestType: envelope.Type,
				OK:          true,
				Result:      result,
			},
		})
	}
	return true
}

func (c *Client) sendError(code, message, sessionID, reqType, reqID string) {
	c.Send(OutboundMessage{
		Type: "error",
		Payload: ErrorMessage{
			Type:        "error",
			Code:        code,
			Message:     message,
			SessionID:   sessionID,
			RequestType: reqType,
			RequestID:   reqID,
		},
	})
}

// applySubscribeSet preserves exact insertion order and ALWAYS returns non-nil slices
// so empty JSON arrays serialize as [] rather than null (P2-1).
func (c *Client) applySubscribeSet(op string, sessionIDs []string) EventsSubscribedMessage {
	c.modeMu.Lock()
	defer c.modeMu.Unlock()

	c.hasSubscription = true
	beforeOrder := append([]string(nil), c.subOrder...)
	beforeSet := make(map[string]struct{}, len(c.subSet))
	for id := range c.subSet {
		beforeSet[id] = struct{}{}
	}

	seen := make(map[string]struct{}, len(sessionIDs))
	unique := make([]string, 0, len(sessionIDs))
	for _, id := range sessionIDs {
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}

	nextOrder := []string{}
	nextSet := make(map[string]struct{}, len(beforeSet))
	if op != "replace" {
		nextOrder = append(nextOrder, beforeOrder...)
		for id := range beforeSet {
			nextSet[id] = struct{}{}
		}
	}

	dropped := []string{}
	if op == "remove" {
		removeSet := seen
		filtered := make([]string, 0, len(nextOrder))
		for _, id := range nextOrder {
			if _, rm := removeSet[id]; rm {
				delete(nextSet, id)
			} else {
				filtered = append(filtered, id)
			}
		}
		nextOrder = filtered
	} else {
		for _, id := range unique {
			if _, exists := nextSet[id]; exists {
				continue
			}
			if len(nextSet) >= EventSubscriptionSetMax {
				dropped = append(dropped, id)
			} else {
				nextSet[id] = struct{}{}
				nextOrder = append(nextOrder, id)
			}
		}
	}

	c.subSet = nextSet
	c.subOrder = nextOrder

	added := []string{}
	for _, id := range nextOrder {
		if _, existed := beforeSet[id]; !existed {
			added = append(added, id)
		}
	}
	removed := []string{}
	for _, id := range beforeOrder {
		if _, still := nextSet[id]; !still {
			removed = append(removed, id)
		}
	}
	outIDs := make([]string, len(nextOrder))
	copy(outIDs, nextOrder)

	return EventsSubscribedMessage{
		Type:       "events:subscribed",
		SessionIDs: outIDs,
		Primary:    c.primarySub,
		Added:      added,
		Removed:    removed,
		Dropped:    dropped,
	}
}
