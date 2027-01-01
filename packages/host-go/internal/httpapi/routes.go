package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/auth"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/search"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/systemproxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/translate"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/workspace"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// ServerDeps holds all explicit constructor-injected dependencies for the HTTP API server.
type ServerDeps struct {
	Config        config.Config
	Store         storage.Store
	Bus           *bus.Bus
	WSHub         *ws.Hub
	Auth          *auth.Manager
	ValidateToken SessionTokenValidator
	Logger        *slog.Logger
	// ExpectedOrigin overrides Config.DesktopOrigin() when binding ephemeral ports (e.g. port 0 in tests).
	ExpectedOrigin string
	// Optional out-of-band handlers mounted BEFORE Desktop/Web auth (exact /internal/mcp and /integrations/pa/*).
	OutOfBandMux *http.ServeMux
	// Optional session/agent/catalog/usage/menubar route registration hook (M2+).
	// When non-nil, replaces the baseline M1 placeholder GET /api/agents and GET /api/sessions handlers.
	RegisterSessionRoutes func(mux *http.ServeMux)
	// Optional Unified IM route registration hook (M5-A). When non-nil, replaces the baseline M1
	// placeholder GET /api/im/status handler while preserving /api/im/{channelId}/translation/*.
	RegisterIMRoutes func(mux *http.ServeMux)
	// Optional M4 route registration hook (PA, MCP /api/mcp/*, Connectors, Schedules).
	RegisterExtraRoutes func(mux *http.ServeMux)
	// Optional M3 service overrides and Desktop Remote Broker (auto-wired from Store when *sqlite.DB).
	RemoteBroker    *desktop.RemoteBrokerClient
	LocalTranslator translate.LocalAgentTranslator
	IMScopeChecker  func(ctx context.Context, scopeID string) bool
	Workspace       *workspace.Service
	Search          *search.Service
	Translate       *translate.Service
	// Optional capability advertisement for the embedded Local Slack Bridge (v0.8.2).
	SlackBridgeCapability *SlackBridgeCapability
	// Optional zero-secret system proxy status reader (defaults to systemproxy.CurrentStatus).
	ProxyStatus func(ctx context.Context) systemproxy.Status
}

// SlackBridgeCapability describes whether the embedded Local Slack Bridge is available on this host.
type SlackBridgeCapability struct {
	Available bool   `json:"available"`
	Reason    string `json:"reason,omitempty"`
}

// HostFeatures advertises optional host capabilities on /health and /api/capabilities.
type HostFeatures struct {
	PALifecycleV2     bool                  `json:"paLifecycleV2"`
	AgentSwitch       bool                  `json:"agentSwitch"`
	StdioMCPGateway   bool                  `json:"stdioMcpGateway"`
	AgentLaunch       bool                  `json:"agentLaunch"`
	ThemeSkins        bool                  `json:"themeSkins"`
	RoutingProfiles   bool                  `json:"routingProfiles"`
	MCPHTTPHeaders    bool                  `json:"mcpHttpHeaders"`
	SystemProxyStatus bool                  `json:"systemProxyStatus"`
	MemoryClaims      bool                  `json:"memoryClaims"`
	SlackBridge       bool                  `json:"slackBridge"`
	SlackBridgeStatus SlackBridgeCapability `json:"slackBridgeStatus"`
}

// CapabilitiesPayload is the response payload for GET /api/capabilities.
type CapabilitiesPayload struct {
	Version  string       `json:"version"`
	Features HostFeatures `json:"features"`
}

// HealthPayload matches packages/host/src/web/health.ts and extends it with optional host features.
type HealthPayload struct {
	OK           bool         `json:"ok"`
	Version      string       `json:"version"`
	InstanceID   string       `json:"instanceId,omitempty"`
	DevRuntimeID string       `json:"devRuntimeId,omitempty"`
	DevWorktree  string       `json:"devWorktree,omitempty"`
	Features     HostFeatures `json:"features"`
}

func resolveHostFeatures(deps ServerDeps) HostFeatures {
	sbCap := SlackBridgeCapability{
		Available: false,
		Reason:    "unsupported",
	}
	if deps.SlackBridgeCapability != nil {
		sbCap = *deps.SlackBridgeCapability
		if !sbCap.Available && sbCap.Reason == "" {
			sbCap.Reason = "unsupported"
		}
		if sbCap.Available {
			sbCap.Reason = ""
		}
	}
	return HostFeatures{
		PALifecycleV2:     true,
		AgentSwitch:       true,
		StdioMCPGateway:   deps.RegisterExtraRoutes != nil && config.IsLoopbackHost(deps.Config.Host),
		AgentLaunch:       true,
		ThemeSkins:        true,
		RoutingProfiles:   true,
		MCPHTTPHeaders:    true,
		SystemProxyStatus: true,
		MemoryClaims:      true,
		SlackBridge:       sbCap.Available,
		SlackBridgeStatus: sbCap,
	}
}

// Server wraps the HTTP handler and owns closable resources such as os.Root.
type Server struct {
	handler http.Handler
	closers []io.Closer
}

// ServeHTTP delegates to the assembled middleware pipeline.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

// Close releases file-descriptor resources held by middleware (e.g., os.Root).
func (s *Server) Close() error {
	var errs []error
	for _, c := range s.closers {
		if c != nil {
			if err := c.Close(); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// NewHandler wires the exact middleware chain and explicit route groups per
// 01-ui-desktop-contract.md Section 2.1.
func NewHandler(deps ServerDeps) *Server {
	if deps.Logger == nil {
		deps.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if deps.ValidateToken == nil && deps.Auth != nil {
		deps.ValidateToken = deps.Auth.ValidateToken
	}
	if deps.Auth != nil && deps.WSHub != nil {
		deps.Auth.SetSocketRevoker(deps.WSHub.RevokeToken)
	}
	expectedOrigin := deps.ExpectedOrigin
	if expectedOrigin == "" {
		expectedOrigin = deps.Config.DesktopOrigin()
	}

	// P0-13: Auto-wire M3 Workspace, FTS5 Search, and Translation services cleanly
	// behind M1's auth/Desktop middleware stack without route collisions.
	if deps.Workspace == nil && deps.Store != nil {
		deps.Workspace = workspace.NewService(workspace.ServiceDeps{
			Store: deps.Store,
			Bus:   deps.Bus,
			WSHub: deps.WSHub,
		})
	}
	if sqlDB, ok := deps.Store.(*sqlite.DB); ok && sqlDB != nil {
		if deps.Search == nil {
			deps.Search = search.NewService(sqlDB)
		}
		if deps.Translate == nil {
			var keys translate.KeyStore
			if deps.RemoteBroker != nil {
				keys = deps.RemoteBroker
			}
			deps.Translate = translate.NewService(translate.ServiceDeps{
				DB:             sqlDB,
				Keys:           keys,
				LocalAgent:     deps.LocalTranslator,
				IMScopeChecker: deps.IMScopeChecker,
				Bus:            deps.Bus,
				WSHub:          deps.WSHub,
			})
		}
	}

	apiMux := http.NewServeMux()
	registerCoreRoutes(apiMux, deps)
	registerRoutingProfileRoutes(apiMux, deps)
	registerLocalFSRoutes(apiMux, deps.Config, expectedOrigin)
	if deps.RegisterIMRoutes != nil {
		deps.RegisterIMRoutes(apiMux)
	} else {
		registerCompanyIMRoutes(apiMux, deps, expectedOrigin)
	}
	if deps.RegisterExtraRoutes != nil {
		deps.RegisterExtraRoutes(apiMux)
	}
	if deps.Workspace != nil {
		deps.Workspace.RegisterRoutes(apiMux)
	}
	if deps.Search != nil {
		deps.Search.RegisterRoutes(apiMux)
	}
	if deps.Translate != nil {
		deps.Translate.RegisterRoutes(apiMux)
	} else {
		registerIMTranslationRoutes(apiMux, deps)
	}

	var closers []io.Closer

	// Exact contract middleware order (§2.1):
	// 2. Desktop Boundary (requireDesktopClient)
	// 3. Static Web Asset Serving (staticFiles via os.OpenRoot) -- BEFORE requireAuth
	// 4. Web Auth (requireAuth)
	// 5. Explicit HTTP/WS routes
	var h http.Handler = apiMux
	h = requireAuth(deps.Config.AuthRequired, deps.ValidateToken, h)
	h = requireSendStatusAuth(deps.ValidateToken, deps.Config.DesktopToken, h)
	staticHandler, rootCloser := staticFilesMiddleware(deps.Config.WebDist, h)
	if rootCloser != nil {
		closers = append(closers, rootCloser)
	}
	h = staticHandler
	h = requireDesktopClient(deps.Config.DesktopToken, expectedOrigin, h)

	// 1. Out-of-band loopback routes mounted BEFORE Desktop/Web auth:
	// Exact /internal/mcp (P2-2) and /integrations/pa/*.
	if deps.OutOfBandMux != nil {
		inner := h
		h = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/internal/mcp" || strings.HasPrefix(r.URL.Path, "/integrations/pa/") {
				deps.OutOfBandMux.ServeHTTP(w, r)
				return
			}
			inner.ServeHTTP(w, r)
		})
	}
	return &Server{handler: h, closers: closers}
}

func writeInternalError(w http.ResponseWriter, logger *slog.Logger, op string, err error) {
	if logger != nil {
		logger.Error("http handler internal error", "op", op, "error", err)
	}
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
}

func readJSONBody(w http.ResponseWriter, r *http.Request, limit int64, dst any) bool {
	// Read through EOF so a valid prefix cannot hide trailing data or an oversized body.
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request body too large"})
		return false
	}
	if err != nil || json.Unmarshal(raw, dst) != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return false
	}
	return true
}

func registerCoreRoutes(mux *http.ServeMux, deps ServerDeps) {
	hostFeatures := resolveHostFeatures(deps)

	// A1. Health & Auth (matching packages/host/src/web/routes/auth.ts verbatim)
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, HealthPayload{
			OK:           true,
			Version:      deps.Config.ReleaseVersion,
			InstanceID:   deps.Config.InstanceID,
			DevRuntimeID: deps.Config.DevRuntimeID,
			DevWorktree:  deps.Config.DevWorktree,
			Features:     hostFeatures,
		})
	})

	mux.HandleFunc("GET /api/capabilities", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, CapabilitiesPayload{
			Version:  deps.Config.ReleaseVersion,
			Features: hostFeatures,
		})
	})

	mux.HandleFunc("POST /api/auth/login", func(w http.ResponseWriter, r *http.Request) {
		if deps.Auth == nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "auth unavailable"})
			return
		}
		var body struct {
			Username string `json:"username"`
			Password string `json:"password"`
		}
		if !readJSONBody(w, r, 16*1024, &body) {
			return
		}
		token, username, err := deps.Auth.Login(r.Context(), body.Username, body.Password)
		if err != nil {
			switch {
			case errors.Is(err, auth.ErrInvalidInput):
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "username and password required"})
			case errors.Is(err, auth.ErrInvalidCredentials):
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid credentials"})
			default:
				writeInternalError(w, deps.Logger, "auth.login", err)
			}
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name:     "gian_session",
			Value:    token,
			Path:     "/",
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
		})
		writeJSON(w, http.StatusOK, map[string]string{"user": username})
	})

	mux.HandleFunc("GET /api/auth/me", func(w http.ResponseWriter, r *http.Request) {
		if !deps.Config.AuthRequired {
			user := "dev"
			if deps.Store != nil {
				if cfg, err := deps.Store.Settings().Load(r.Context()); err == nil && cfg.AuthUsername != "" {
					user = cfg.AuthUsername
				}
			}
			writeJSON(w, http.StatusOK, map[string]string{"user": user})
			return
		}
		tok := extractSessionToken(r)
		if tok != "" && deps.ValidateToken != nil {
			if user, ok := deps.ValidateToken(tok); ok {
				writeJSON(w, http.StatusOK, map[string]string{"user": user})
				return
			}
		}
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
	})

	mux.HandleFunc("GET /api/auth/ws-token", func(w http.ResponseWriter, r *http.Request) {
		if !deps.Config.AuthRequired {
			writeJSON(w, http.StatusOK, map[string]string{"token": "dev-token"})
			return
		}
		tok := extractSessionToken(r)
		if tok == "" || deps.ValidateToken == nil {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		if _, ok := deps.ValidateToken(tok); !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"token": tok})
	})

	clearSessionCookie := func(w http.ResponseWriter) {
		http.SetCookie(w, &http.Cookie{
			Name:     "gian_session",
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
		})
	}
	mux.HandleFunc("POST /api/auth/logout", func(w http.ResponseWriter, r *http.Request) {
		if tok := extractSessionToken(r); tok != "" {
			if deps.Auth != nil {
				deps.Auth.Logout(tok)
			} else if deps.WSHub != nil {
				deps.WSHub.RevokeToken(tok)
			}
		}
		clearSessionCookie(w)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /api/auth/password", func(w http.ResponseWriter, r *http.Request) {
		if !deps.Config.AuthRequired || deps.Auth == nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "auth not enabled"})
			return
		}
		var body struct {
			CurrentPassword string `json:"current_password"`
			NewPassword     string `json:"new_password"`
		}
		if !readJSONBody(w, r, 16*1024, &body) {
			return
		}
		err := deps.Auth.ChangePassword(r.Context(), body.CurrentPassword, body.NewPassword)
		if err != nil {
			switch {
			case errors.Is(err, auth.ErrInvalidInput):
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "current_password and new_password required"})
			case errors.Is(err, auth.ErrInvalidCredentials):
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid current password"})
			case errors.Is(err, auth.ErrAuthDisabled):
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "auth not enabled"})
			default:
				writeInternalError(w, deps.Logger, "auth.password", err)
			}
			return
		}
		clearSessionCookie(w)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	// A6. Settings (backed by SQLite SettingsRepo)
	mux.HandleFunc("GET /api/settings", func(w http.ResponseWriter, r *http.Request) {
		if deps.Store == nil {
			writeJSON(w, http.StatusOK, storage.DefaultSystemConfig(deps.Config.Host, deps.Config.Port))
			return
		}
		cfg, err := deps.Store.Settings().Load(r.Context())
		if err != nil {
			writeInternalError(w, deps.Logger, "settings.load", err)
			return
		}
		writeJSON(w, http.StatusOK, cfg)
	})

	mux.HandleFunc("PATCH /api/settings", func(w http.ResponseWriter, r *http.Request) {
		if deps.Store == nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "storage unavailable"})
			return
		}
		var patch map[string]any
		if !readJSONBody(w, r, 256*1024, &patch) {
			return
		}
		if patch == nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
		_, translationChanged := patch["translation"]
		var updated storage.SystemConfig
		var err error
		if translationChanged && deps.Translate != nil {
			type settingsPatchWithHook interface {
				PatchWithHook(context.Context, map[string]any, func(*sql.Tx) error) (storage.SystemConfig, error)
			}
			if atomicSettings, ok := deps.Store.Settings().(settingsPatchWithHook); ok {
				// R2-08: Commit settings write AND translation config revision bump in ONE atomic transaction
				// BEFORE emitting any WS/Bus notifications!
				updated, err = atomicSettings.PatchWithHook(r.Context(), patch, func(tx *sql.Tx) error {
					_, bumpErr := deps.Translate.BumpConfigRevisionTx(r.Context(), tx)
					return bumpErr
				})
			} else {
				updated, err = deps.Store.Settings().Patch(r.Context(), patch)
				if err == nil {
					_, err = deps.Translate.BumpConfigRevision(r.Context())
				}
			}
		} else {
			updated, err = deps.Store.Settings().Patch(r.Context(), patch)
		}
		if err != nil {
			if errors.Is(err, storage.ErrInvalid) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": strings.TrimPrefix(err.Error(), storage.ErrInvalid.Error()+": ")})
				return
			}
			writeInternalError(w, deps.Logger, "settings.patch", err)
			return
		}

		// Every open window shows a new theme at once.
		if deps.WSHub != nil && slices.ContainsFunc(slices.Collect(maps.Keys(patch)), sqlite.IsAppearanceSettingKey) {
			deps.WSHub.Broadcast(ws.OutboundMessage{
				Type:    "settings:appearance",
				Payload: map[string]any{"type": "settings:appearance", "appearance": updated.AppearanceKeys()},
			})
		}
		if _, changed := patch["notifications"]; changed && deps.Bus != nil {
			deps.Bus.Publish(bus.Event{Topic: "settings:notifications", Payload: updated.Notifications})
		}
		if _, changed := patch["conversation_link_target"]; changed {
			if deps.WSHub != nil {
				deps.WSHub.Broadcast(ws.OutboundMessage{
					Type: "settings:conversation_link_target",
					Payload: map[string]any{
						"type":   "settings:conversation_link_target",
						"target": updated.ConversationLinkTarget,
					},
				})
			}
			if deps.Bus != nil {
				deps.Bus.Publish(bus.Event{
					Topic:   "settings:conversation_link_target",
					Payload: updated.ConversationLinkTarget,
				})
			}
		}
		if translationChanged {
			if deps.WSHub != nil {
				deps.WSHub.Broadcast(ws.OutboundMessage{
					Type: "translation:updated",
					Payload: map[string]any{
						"type":                "translation:updated",
						"session_id":          "",
						"preferences_changed": true,
					},
				})
			}
			if deps.Bus != nil {
				deps.Bus.Publish(bus.Event{
					Topic:   "translation:updated",
					Payload: updated.Translation,
				})
			}
		}
		writeJSON(w, http.StatusOK, updated)
	})

	mux.HandleFunc("GET /api/settings/terminal-options", func(w http.ResponseWriter, r *http.Request) {
		systemShell := os.Getenv("SHELL")
		if systemShell == "" {
			systemShell = "/bin/zsh"
		}
		type shellOption struct {
			Path  string `json:"path"`
			Label string `json:"label"`
		}
		paths := sqlite.AvailableTerminalShells()
		shells := make([]shellOption, 0, len(paths))
		for _, p := range paths {
			shells = append(shells, shellOption{Path: p, Label: filepath.Base(p)})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"system_shell": systemShell,
			"shells":       shells,
		})
	})

	proxyStatusReader := deps.ProxyStatus
	if proxyStatusReader == nil {
		proxyStatusReader = systemproxy.CurrentStatus
	}
	mux.HandleFunc("GET /api/settings/proxy-status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		status := sanitizeProxyStatus(proxyStatusReader(r.Context()))
		writeJSON(w, http.StatusOK, status)
	})

	// Clean disabled/not-enrolled responses matching @gian/shared RemoteSettingsSnapshot contract.
	mux.HandleFunc("GET /api/remote/environments", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, map[string]any{"environments": []any{}})
	})
	mux.HandleFunc("GET /api/remote/settings", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, map[string]any{
			"enrolled":                     false,
			"account":                      nil,
			"host_id":                      nil,
			"host_name":                    nil,
			"server_url":                   nil,
			"public_url":                   nil,
			"connection":                   "offline",
			"last_heartbeat_at":            nil,
			"server_identity_fingerprint":  nil,
			"pending_identity_fingerprint": nil,
			"identity_changed_at":          nil,
			"pairing":                      nil,
			"pending_pairings":             []any{},
			"devices":                      []any{},
		})
	})

	// Baseline M1 workspace read fallback when M3 Workspace service is not wired.
	if deps.Workspace == nil {
		mux.HandleFunc("GET /api/workspaces", func(w http.ResponseWriter, r *http.Request) {
			if deps.Store == nil {
				writeJSON(w, http.StatusOK, []storage.WorkspaceWire{})
				return
			}
			list, err := deps.Store.Workspaces().List(r.Context())
			if err != nil {
				writeInternalError(w, deps.Logger, "workspaces.list", err)
				return
			}
			out := make([]storage.WorkspaceWire, 0, len(list))
			for _, wsRec := range list {
				out = append(out, wsRec.ToWire())
			}
			writeJSON(w, http.StatusOK, out)
		})
	}

	if deps.RegisterSessionRoutes != nil {
		deps.RegisterSessionRoutes(mux)
	} else {
		// P1-8: Return UserAgentStatus DTO (stripping internal runtime_json / config_json).
		mux.HandleFunc("GET /api/agents", func(w http.ResponseWriter, r *http.Request) {
			if deps.Store == nil {
				writeJSON(w, http.StatusOK, map[string]any{"agents": []storage.UserAgentStatusWire{}})
				return
			}
			list, err := deps.Store.Agents().List(r.Context())
			if err != nil {
				writeInternalError(w, deps.Logger, "agents.list", err)
				return
			}
			out := make([]storage.UserAgentStatusWire, 0, len(list))
			for _, ag := range list {
				out = append(out, ag.ToUserAgentStatus())
			}
			writeJSON(w, http.StatusOK, map[string]any{"agents": out})
		})

		// P1-7: Exact 3-state archived query semantics matching packages/host/src/web/routes/sessions.ts.
		mux.HandleFunc("GET /api/sessions", func(w http.ResponseWriter, r *http.Request) {
			if deps.Store == nil {
				writeJSON(w, http.StatusOK, []storage.SessionWire{})
				return
			}
			filter := storage.SessionArchiveActive
			switch r.URL.Query().Get("archived") {
			case "true":
				filter = storage.SessionArchiveArchivedOnly
			case "all":
				filter = storage.SessionArchiveAll
			}
			list, err := deps.Store.Sessions().List(r.Context(), filter)
			if err != nil {
				writeInternalError(w, deps.Logger, "sessions.list", err)
				return
			}
			out := make([]storage.SessionWire, 0, len(list))
			for _, sess := range list {
				out = append(out, sess.ToWire())
			}
			writeJSON(w, http.StatusOK, out)
		})
	}

	// WebSocket upgrade endpoint
	if deps.WSHub != nil {
		mux.Handle("GET /ws", deps.WSHub)
	}

	// PA structured memory claims routes (v0.8.8)
	registerMemoryClaimRoutes(mux, deps)

	// Explicit JSON 404 for unmatched /internal/* paths (never SPA fallback; P1-1).
	mux.HandleFunc("/internal", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
	})
	mux.HandleFunc("/internal/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
	})
}

func sanitizeProxyStatus(in systemproxy.Status) systemproxy.Status {
	source := systemproxy.StatusSourceNone
	switch in.Source {
	case systemproxy.StatusSourceEnvironment, systemproxy.StatusSourceSystem:
		source = in.Source
	}
	kinds := systemproxy.StatusKinds{
		HTTP:  in.Kinds.HTTP,
		HTTPS: in.Kinds.HTTPS,
		SOCKS: in.Kinds.SOCKS,
		PAC:   in.Kinds.PAC,
	}
	enabled := in.Enabled && source != systemproxy.StatusSourceNone
	if !enabled {
		source = systemproxy.StatusSourceNone
		kinds = systemproxy.StatusKinds{}
	}
	return systemproxy.Status{
		Enabled: enabled,
		Source:  source,
		Kinds:   kinds,
	}
}

// registerCompanyIMRoutes registers explicit Company IM routes (zero blanket /api/im/*
// wildcard middleware!) and returns the 3-arm union accepted by PR #18-#23 UI.
func registerCompanyIMRoutes(mux *http.ServeMux, deps ServerDeps, expectedOrigin string) {
	mux.HandleFunc("GET /api/im/status", companyIMGuard(
		deps.Config.Host,
		expectedOrigin,
		false,
		func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, http.StatusOK, map[string]string{"state": "disabled"})
		},
	))
}

// registerIMTranslationRoutes registers 0.7.9 IM translation routes explicitly
// without inheriting Company IM's /api/im/* middleware.
func registerIMTranslationRoutes(mux *http.ServeMux, deps ServerDeps) {
	mux.HandleFunc("GET /api/im/{channelId}/translation/state", func(w http.ResponseWriter, r *http.Request) {
		prefs := storage.DefaultSystemConfig(deps.Config.Host, deps.Config.Port).Translation
		if deps.Store != nil {
			if cfg, err := deps.Store.Settings().Load(r.Context()); err == nil {
				prefs = cfg.Translation
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"enabled":        false,
			"revision":       0,
			"configRevision": 0,
			"results":        []any{},
			"preferences":    prefs,
			"automatic":      map[string]any{},
		})
	})
}
