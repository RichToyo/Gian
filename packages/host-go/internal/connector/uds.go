package connector

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const udsProbeTimeout = 500 * time.Millisecond

// UDSServer serves the gian-tool-v1.sock HTTP-over-Unix-Domain-Socket protocol
// documented in 02-proxy-mcp-im-contract.md Section 2.2.
type UDSServer struct {
	svc        *Service
	socketPath string
	server     *http.Server
	ln         net.Listener

	mu          sync.Mutex
	started     bool
	closed      bool
	ownedDev    uint64
	ownedIno    uint64
	hasIdentity bool
	rpcSem      chan struct{}
}

// NewUDSServer creates a UDS server bound to svc.SocketPath().
func NewUDSServer(svc *Service) (*UDSServer, error) {
	if svc == nil {
		return nil, fmt.Errorf("%w: connector service is required", ErrInvalidArgument)
	}
	return &UDSServer{
		svc:        svc,
		socketPath: svc.SocketPath(),
		rpcSem:     make(chan struct{}, MaxConcurrentRPC),
	}, nil
}

// SocketPath returns the path of the Unix domain socket.
func (u *UDSServer) SocketPath() string {
	return u.socketPath
}

// Start performs strict socket ownership hygiene (P1-7):
//   - Refuse symlink or non-socket file at socketPath
//   - Probe existing socket with raw Unix connect: ONLY unlink if confirmed stale
//     (ECONNREFUSED / ENOENT); NEVER replace a bound live listener even if it doesn't answer HTTP!
//   - Disable Go's automatic unlink-on-close (`SetUnlinkOnClose(false)`) so Close()
//     unlinks ONLY after verifying (dev, ino) still match the owned socket.
func (u *UDSServer) Start() error {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.started {
		return nil
	}

	parent := filepath.Dir(u.socketPath)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return fmt.Errorf("uds: create socket parent dir: %w", err)
	}
	_ = os.Chmod(parent, 0o700)

	if info, err := os.Lstat(u.socketPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: refusing symlink at %s", ErrSocketUnsafePath, u.socketPath)
		}
		if info.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("%w: refusing non-socket file at %s", ErrSocketUnsafePath, u.socketPath)
		}
		if !isConfirmedStaleUnixSocket(u.socketPath) {
			return fmt.Errorf("%w: %s", ErrSocketInUse, u.socketPath)
		}
		if err := os.Remove(u.socketPath); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("uds: remove stale socket: %w", err)
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("uds: stat socket path: %w", err)
	}

	ln, err := net.Listen("unix", u.socketPath)
	if err != nil {
		return fmt.Errorf("uds: listen %s: %w", u.socketPath, err)
	}
	// Prevent Go's UnixListener.Close() from blindly unlinking a replacement socket (P1-7).
	if uln, ok := ln.(*net.UnixListener); ok {
		uln.SetUnlinkOnClose(false)
	}
	if err := os.Chmod(u.socketPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(u.socketPath)
		return fmt.Errorf("uds: chmod 0600 %s: %w", u.socketPath, err)
	}

	if info, err := os.Lstat(u.socketPath); err == nil {
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			u.ownedDev = uint64(st.Dev)
			u.ownedIno = st.Ino
			u.hasIdentity = true
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ping", u.handlePing)
	mux.HandleFunc("GET /schema", u.handleSchema)
	mux.HandleFunc("POST /rpc", u.handleRPC)
	u.svc.RegisterIngressRoutes(mux)

	u.ln = ln
	u.server = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	u.started = true

	go func() {
		_ = u.server.Serve(ln)
	}()
	return nil
}

// Close gracefully shuts down the UDS HTTP server and unlinks the socket file
// ONLY if its (dev, ino) still matches the exact socket this instance created (P1-7).
func (u *UDSServer) Close(ctx context.Context) error {
	u.mu.Lock()
	if !u.started || u.closed {
		u.mu.Unlock()
		return nil
	}
	u.closed = true
	srv := u.server
	ownedDev := u.ownedDev
	ownedIno := u.ownedIno
	hasID := u.hasIdentity
	sockPath := u.socketPath
	u.mu.Unlock()

	var shutdownErr error
	if srv != nil {
		shutdownErr = srv.Shutdown(ctx)
	}

	if hasID {
		if info, err := os.Lstat(sockPath); err == nil {
			if st, ok := info.Sys().(*syscall.Stat_t); ok {
				if uint64(st.Dev) == ownedDev && st.Ino == ownedIno {
					_ = os.Remove(sockPath)
				}
			}
		}
	}
	return shutdownErr
}

// isConfirmedStaleUnixSocket returns true ONLY when connecting to sockPath fails
// with ECONNREFUSED or ENOENT, proving no live process is listening on it (P1-7).
func isConfirmedStaleUnixSocket(sockPath string) bool {
	conn, err := net.DialTimeout("unix", sockPath, udsProbeTimeout)
	if err == nil {
		// Connected to a live listener (even if silent/non-HTTP) -> NOT stale!
		_ = conn.Close()
		return false
	}
	return errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ENOENT)
}

func (u *UDSServer) handlePing(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"protocol": "gian.tool",
		"version":  1,
	})
}

func (u *UDSServer) handleSchema(w http.ResponseWriter, r *http.Request) {
	u.svc.writeMu.Lock()
	h := u.svc.rpcHandler
	u.svc.writeMu.Unlock()

	if h != nil {
		writeJSON(w, http.StatusOK, h.Schema())
		return
	}
	writeJSON(w, http.StatusOK, SchemaDocument{
		Protocol:  "gian.tool",
		Version:   1,
		Methods:   []string{},
		Mutations: []string{},
		Errors:    []string{},
	})
}

func (u *UDSServer) handleRPC(w http.ResponseWriter, r *http.Request) {
	select {
	case u.rpcSem <- struct{}{}:
		defer func() { <-u.rpcSem }()
	default:
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":      "CONFLICT",
				"message":   "too many concurrent UDS RPC requests",
				"retryable": true,
			},
		})
		return
	}

	raw, err := io.ReadAll(io.LimitReader(r.Body, MaxRPCBodyBytes+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":      "INVALID_ARGUMENT",
				"message":   "failed to read RPC request body",
				"retryable": false,
			},
		})
		return
	}
	if len(raw) > MaxRPCBodyBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":      "INVALID_ARGUMENT",
				"message":   "RPC request body exceeds 1 MiB",
				"retryable": false,
			},
		})
		return
	}

	var req RPCRequest
	if err := json.Unmarshal(raw, &req); err != nil || strings.TrimSpace(req.Method) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":      "INVALID_ARGUMENT",
				"message":   "malformed RPC JSON payload",
				"retryable": false,
			},
		})
		return
	}

	u.svc.writeMu.Lock()
	h := u.svc.rpcHandler
	u.svc.writeMu.Unlock()

	if h == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":      "INTERNAL_ERROR",
				"message":   "RPC dispatcher not attached",
				"retryable": true,
			},
		})
		return
	}

	result, err := h.HandleRPC(r.Context(), req)
	if err != nil {
		if errors.Is(err, ErrWaitCapExceeded) {
			// Return HTTP 503 CONFLICT when concurrent wait cap (8) is exceeded (P1-5).
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{
				"ok":         false,
				"request_id": req.RequestID,
				"error": map[string]any{
					"code":      "CONFLICT",
					"message":   "too many concurrent session.wait calls",
					"retryable": true,
				},
			})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":      "INTERNAL_ERROR",
				"message":   err.Error(),
				"retryable": true,
			},
		})
		return
	}
	writeJSON(w, http.StatusOK, result)
}

// RegisterIngressRoutes mounts the out-of-band PA connector ingress endpoints on mux
// (used by both gian-tool-v1.sock UDS server and optional HTTP OutOfBandMux).
func (s *Service) RegisterIngressRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /integrations/pa/versions/{id}", s.handleGetVersion)
	mux.HandleFunc("POST /integrations/pa/events", s.handlePostEvents)
	mux.HandleFunc("POST /integrations/pa/ingress/{id}", s.handlePostEvents)
}

func (s *Service) handleGetVersion(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	version, err := s.ActiveCredentialVersion(r.Context(), r.PathValue("id"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(version))
}

func (s *Service) handlePostEvents(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	// Reject ANY presence of Origin or Sec-Fetch-Site header, even if empty (P1-19).
	if _, hasOrigin := r.Header["Origin"]; hasOrigin {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Local adapter required"})
		return
	}
	if _, hasSecFetch := r.Header["Sec-Fetch-Site"]; hasSecFetch {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Local adapter required"})
		return
	}

	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.EqualFold(mediaType, "application/json") {
		if binding, err := s.AuthenticateBearer(r.Context(), r.Header.Get("Authorization")); err == nil {
			s.noteRefusal(r.Context(), binding, "", "content_type")
		}
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "Expected JSON"})
		return
	}

	binding, err := s.AuthenticateBearer(r.Context(), r.Header.Get("Authorization"))
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid connector token"})
		return
	}

	if pathID := r.PathValue("id"); pathID != "" && pathID != binding.ID {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Connector token mismatch"})
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, MaxEventBodyBytes+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Failed to read body"})
		return
	}
	if len(rawBody) > MaxEventBodyBytes {
		s.noteRefusal(r.Context(), binding, "", "too_large")
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "Payload exceeds 16 KiB limit"})
		return
	}

	resp, err := s.IngestEvent(r.Context(), binding, rawBody)
	if err != nil {
		switch {
		case errors.Is(err, ErrUnauthorized):
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid connector token"})
		case errors.Is(err, ErrInvalidArgument):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		case errors.Is(err, ErrConflict):
			writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
		case errors.Is(err, ErrRateLimited):
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate_limit_exceeded"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		}
		return
	}
	if resp.Duplicate {
		writeJSON(w, http.StatusOK, resp)
		return
	}
	writeJSON(w, http.StatusAccepted, resp)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
