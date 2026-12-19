package im

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

const (
	defaultBodyCapBytes = 8 * 1024
	readBodyCapBytes    = 1024
	messageBodyCapBytes = 64 * 1024
	desktopTokenHeader  = "X-Gian-Desktop-Token"
	machineIDHeader     = "X-Gian-Machine-ID"
)

// HTTPOptions configures strict fail-closed loopback, origin, and M1 auth guards
// for /api/im/* routes (P1-13, P2-4, R2-01).
type HTTPOptions struct {
	// BindHost MUST be in the strict M0 loopback allowlist ("127.0.0.1", "localhost", "::1").
	// Any empty or non-loopback value fails closed with 403 IM_LOCAL_ONLY.
	BindHost string
	// ExpectedOrigin is a single allowed origin (e.g. "http://127.0.0.1:8990").
	// Merged with AllowedOrigins. If neither contains at least one valid loopback origin,
	// all requests fail closed with 403 IM_LOCAL_ONLY (P1-13).
	ExpectedOrigin string
	// AllowedOrigins lists exact permitted loopback origins (scheme + host[:port]).
	AllowedOrigins []string
	// DesktopToken enforces M1's X-Gian-Desktop-Token boundary when non-empty (R2-01).
	DesktopToken string
	// AuthRequired enforces M1's Web Auth (gian_session cookie or Authorization: Bearer)
	// via ValidateSessionToken before ANY /api/im/* route executes (R2-01).
	// When AuthRequired is true and ValidateSessionToken is nil, fails closed with 401.
	AuthRequired         bool
	ValidateSessionToken func(token string) (username string, ok bool)
}

type validatedGuardConfig struct {
	valid          bool
	allowedOrigins map[string]bool
	allowedHosts   map[string]bool
}

func buildGuardConfig(opts HTTPOptions) validatedGuardConfig {
	cfg := validatedGuardConfig{
		allowedOrigins: make(map[string]bool),
		allowedHosts:   make(map[string]bool),
	}
	if !isStrictLoopbackHost(opts.BindHost) {
		return cfg
	}
	rawOrigins := make([]string, 0, len(opts.AllowedOrigins)+1)
	if strings.TrimSpace(opts.ExpectedOrigin) != "" {
		rawOrigins = append(rawOrigins, opts.ExpectedOrigin)
	}
	rawOrigins = append(rawOrigins, opts.AllowedOrigins...)
	for _, raw := range rawOrigins {
		normOrigin, host, ok := parseAllowedLoopbackOrigin(raw)
		if !ok {
			// Invalid origin fails closed rather than silently weakening policy.
			return validatedGuardConfig{}
		}
		cfg.allowedOrigins[normOrigin] = true
		cfg.allowedHosts[host] = true
	}
	if len(cfg.allowedOrigins) == 0 {
		return validatedGuardConfig{}
	}
	cfg.valid = true
	return cfg
}

func parseAllowedLoopbackOrigin(raw string) (origin string, host string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", "", false
	}
	if u.Path != "" && u.Path != "/" {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if !isStrictLoopbackHost(u.Hostname()) {
		return "", "", false
	}
	h := strings.ToLower(u.Host)
	return scheme + "://" + h, h, true
}

// RegisterRoutes mounts all Unified Local + Company IM HTTP endpoints onto mux with
// fail-closed default loopback options (127.0.0.1 + http://127.0.0.1:8990).
// For custom/ephemeral ports, call RegisterRoutesWithOptions or WrapHandler.
//
// M1 & M3 Route Boundary Note (P2-5):
//   - Use WrapHandler(m1Server, opts) to cleanly compose in front of M1's real
//     httpapi.NewHandler(...) without ServeMux duplicate-route panics on GET /api/im/status,
//     while preserving M3's /api/im/{channelId}/translation/* routes untouched.
func (s *Service) RegisterRoutes(mux *http.ServeMux) {
	s.RegisterRoutesWithOptions(mux, HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
}

// Handler returns a standalone http.Handler serving all /api/im/* routes with strict guards.
func (s *Service) Handler(opts HTTPOptions) http.Handler {
	mux := http.NewServeMux()
	s.RegisterRoutesWithOptions(mux, opts)
	return mux
}

// WrapHandler composes the Unified IM HTTP router cleanly with an existing Host
// handler (such as M1's real *httpapi.Server + M3 translation routes) with ZERO ServeMux
// pattern collisions on GET /api/im/status (P2-5) while enforcing M1's exact Desktop
// and Web authentication boundary BEFORE any /api/im/* route executes (R2-01).
// Only IM-owned /api/im/* routes (explicitly excluding /api/im/{channelId}/translation/*)
// are dispatched to the IM mux; all other paths delegate verbatim to fallback.
func (s *Service) WrapHandler(fallback http.Handler, opts HTTPOptions) http.Handler {
	imMux := http.NewServeMux()
	s.RegisterRoutesWithOptions(imMux, opts)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isOwnedIMHTTPPath(r.URL.Path) {
			// R2-01: When wrapping an existing Host handler (e.g. M1 httpapi.Server),
			// run M1's exact Desktop/Web auth boundary via a side-effect-free probe on
			// GET /api/im/status BEFORE serving any /api/im/* route so unauthenticated
			// requests ALWAYS receive M1's exact 401/403 even if opts omitted auth fields.
			if fallback != nil {
				if rejected := checkFallbackAuthBoundary(fallback, w, r); rejected {
					return
				}
			}
			imMux.ServeHTTP(w, r)
			return
		}
		if fallback != nil {
			fallback.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	})
}

type authProbeRecorder struct {
	header http.Header
	code   int
	body   bytes.Buffer
}

func (a *authProbeRecorder) Header() http.Header         { return a.header }
func (a *authProbeRecorder) WriteHeader(statusCode int)  { a.code = statusCode }
func (a *authProbeRecorder) Write(p []byte) (int, error) { return a.body.Write(p) }

func checkFallbackAuthBoundary(fallback http.Handler, w http.ResponseWriter, r *http.Request) bool {
	probeURL := *r.URL
	probeURL.Path = "/api/im/status"
	probeURL.RawPath = ""
	probeURL.RawQuery = ""
	probeReq := r.Clone(r.Context())
	probeReq.Method = http.MethodGet
	probeReq.URL = &probeURL
	probeReq.Body = http.NoBody
	probeReq.ContentLength = 0
	probeReq.RequestURI = "/api/im/status"

	rec := &authProbeRecorder{
		header: make(http.Header),
		code:   http.StatusOK,
	}
	fallback.ServeHTTP(rec, probeReq)
	if rec.code == http.StatusUnauthorized || rec.code == http.StatusForbidden {
		for k, vals := range rec.header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(rec.code)
		_, _ = w.Write(rec.body.Bytes())
		return true
	}
	return false
}

func constantTimeEqualStr(actual, expected string) bool {
	if len(actual) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) == 1
}

func extractSessionToken(r *http.Request) string {
	if c, err := r.Cookie("gian_session"); err == nil && c.Value != "" {
		return c.Value
	}
	if authHdr := r.Header.Get("Authorization"); strings.HasPrefix(authHdr, "Bearer ") {
		return strings.TrimPrefix(authHdr, "Bearer ")
	}
	return ""
}

// isOwnedIMHTTPPath returns true for /api/im/* paths owned by internal/im while
// explicitly excluding M3's /api/im/{channelId}/translation/* subtree (P2-5).
func isOwnedIMHTTPPath(p string) bool {
	if p == "/api/profile" {
		return true
	}
	if !strings.HasPrefix(p, "/api/im/") {
		return false
	}
	parts := strings.Split(strings.TrimPrefix(p, "/api/im/"), "/")
	if len(parts) >= 2 && parts[1] == "translation" {
		return false
	}
	return true
}

// RegisterRoutesWithOptions mounts all /api/im/* routes with fail-closed loopback/origin guards.
func (s *Service) RegisterRoutesWithOptions(mux *http.ServeMux, opts HTTPOptions) {
	cfg := buildGuardConfig(opts)

	guard := func(queryMode queryValidationMode, next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			// R2-01: Enforce M1 Desktop Token and Web Auth boundary BEFORE any IM route executes.
			if opts.DesktopToken != "" {
				if !constantTimeEqualStr(r.Header.Get(desktopTokenHeader), opts.DesktopToken) {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "desktop_client_required"})
					return
				}
			}
			if opts.AuthRequired {
				tok := extractSessionToken(r)
				if tok == "" || opts.ValidateSessionToken == nil {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
					return
				}
				if _, ok := opts.ValidateSessionToken(tok); !ok {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
					return
				}
			}
			// P1-13: Fail closed whenever guard configuration is invalid/empty, Host mismatches,
			// Origin mismatches, or forwarding proxy headers are ignored (never trusted).
			if !cfg.valid {
				writeHostError(w, NewHostError(HostErrLocalOnly, nil))
				return
			}
			reqHost := strings.ToLower(strings.TrimSpace(r.Host))
			if !cfg.allowedHosts[reqHost] {
				writeHostError(w, NewHostError(HostErrLocalOnly, nil))
				return
			}
			if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
				normOrigin, _, ok := parseAllowedLoopbackOrigin(origin)
				if !ok || !cfg.allowedOrigins[normOrigin] {
					writeHostError(w, NewHostError(HostErrLocalOnly, nil))
					return
				}
			}

			switch queryMode {
			case queryDisallowAll:
				if r.URL.RawQuery != "" || strings.Contains(r.RequestURI, "?") {
					writeHostError(w, NewHostError(HostErrInvalidArgument, nil))
					return
				}
			case queryPagedOnly:
				if _, err := parseStrictPageQuery(r); err != nil {
					writeHostError(w, err)
					return
				}
			case queryListConv:
				if err := validateAllowedQueryKeys(r, false, "before_id", "after_id", "limit", "kind"); err != nil {
					writeHostError(w, err)
					return
				}
				if kind := strings.TrimSpace(r.URL.Query().Get("kind")); kind != "" && kind != string(ConversationKindDM) && kind != string(ConversationKindChannel) {
					writeHostError(w, NewHostError(HostErrInvalidArgument, errors.New("invalid kind query parameter")))
					return
				}
			case queryMentions:
				if err := validateAllowedQueryKeys(r, false, "q", "conversation_id"); err != nil {
					writeHostError(w, err)
					return
				}
			case queryWorkingBar:
				if err := validateAllowedQueryKeys(r, true, "conversation_id"); err != nil {
					writeHostError(w, err)
					return
				}
			case querySearchQ:
				if err := validateAllowedQueryKeys(r, false, "q"); err != nil {
					writeHostError(w, err)
					return
				}
			case querySearchConv:
				if err := validateAllowedQueryKeys(r, false, "q", "kind"); err != nil {
					writeHostError(w, err)
					return
				}
			}
			next(w, r)
		}
	}

	// --- Owner profile ---
	mux.HandleFunc("GET /api/profile", guard(queryDisallowAll, s.handleGetProfile))
	mux.HandleFunc("PUT /api/profile", guard(queryDisallowAll, s.handlePutProfile))

	// --- S3 / S5 Company IM Status, Enrollment & Bot Lifecycle (PRs #18, #20) ---
	mux.HandleFunc("GET /api/im/status", guard(queryDisallowAll, s.handleStatus))
	mux.HandleFunc("POST /api/im/enroll", guard(queryDisallowAll, s.handleEnroll))
	mux.HandleFunc("GET /api/im/bots", guard(queryDisallowAll, s.handleListBots))
	mux.HandleFunc("POST /api/im/bots/publish", guard(queryDisallowAll, s.handlePublishBots))
	mux.HandleFunc("POST /api/im/bots/reconcile", guard(queryDisallowAll, s.handleReconcileBots))
	mux.HandleFunc("GET /api/im/bots/{id}/dm-policy", guard(queryDisallowAll, s.handleGetBotDMPolicy))
	mux.HandleFunc("PUT /api/im/bots/{id}/dm-policy", guard(queryDisallowAll, s.handlePutBotDMPolicy))
	mux.HandleFunc("POST /api/im/bots/{id}/dm-sync", guard(queryDisallowAll, s.handleSetBotDMSync))
	mux.HandleFunc("POST /api/im/disconnect", guard(queryDisallowAll, s.handleDisconnect))
	mux.HandleFunc("POST /api/im/reconnect", guard(queryDisallowAll, s.handleReconnect))
	mux.HandleFunc("POST /api/im/unenroll", guard(queryDisallowAll, s.handleUnenroll))

	// --- S6 Directory & Room Reads (PRs #22, #23) ---
	mux.HandleFunc("GET /api/im/members", guard(queryDisallowAll, s.handleListMembers))
	mux.HandleFunc("GET /api/im/conversations", guard(queryListConv, s.handleListConversations))
	mux.HandleFunc("GET /api/im/conversations/search", guard(querySearchConv, s.handleSearchConversations))
	mux.HandleFunc("GET /api/im/conversations/{id}", guard(queryDisallowAll, s.handleGetConversation))
	mux.HandleFunc("GET /api/im/conversations/{id}/members", guard(queryDisallowAll, s.handleListConversationMembers))
	mux.HandleFunc("GET /api/im/conversations/{id}/messages", guard(queryPagedOnly, s.handleListMessages))
	mux.HandleFunc("GET /api/im/conversations/{id}/search", guard(querySearchQ, s.handleSearchMessages))
	mux.HandleFunc("GET /api/im/conversations/{id}/threads/{rootId}", guard(queryPagedOnly, s.handleGetThread))
	mux.HandleFunc("POST /api/im/conversations/{id}/read", guard(queryDisallowAll, s.handleMarkRead))
	mux.HandleFunc("POST /api/im/conversations/{id}/backfill", guard(queryDisallowAll, s.handleBackfillConversation))

	// --- PR #22 / #23 Channels, DMs, Messages, Edits, Reactions, Pins, Mentions, Home ---
	mux.HandleFunc("POST /api/im/conversations", guard(queryDisallowAll, s.handleCreateChannel))
	mux.HandleFunc("GET /api/im/channels/browse", guard(queryDisallowAll, s.handleBrowseChannels))
	mux.HandleFunc("GET /api/im/channels/search", guard(querySearchQ, s.handleSearchChannels))
	mux.HandleFunc("POST /api/im/conversations/{id}/join", guard(queryDisallowAll, s.handleJoinChannel))
	mux.HandleFunc("POST /api/im/conversations/{id}/archive", guard(queryDisallowAll, s.handleArchiveConversation))
	mux.HandleFunc("PATCH /api/im/conversations/{id}", guard(queryDisallowAll, s.handleUpdateConversation))
	mux.HandleFunc("POST /api/im/conversations/{id}/members", guard(queryDisallowAll, s.handleAddMembers))
	mux.HandleFunc("DELETE /api/im/conversations/{id}/members/{memberId}", guard(queryDisallowAll, s.handleRemoveMember))
	mux.HandleFunc("POST /api/im/dm", guard(queryDisallowAll, s.handleOpenDM))
	mux.HandleFunc("GET /api/im/dm/search", guard(querySearchQ, s.handleSearchDMs))
	mux.HandleFunc("POST /api/im/dm/join", guard(queryDisallowAll, s.handleJoinDM))
	mux.HandleFunc("POST /api/im/conversations/{id}/messages", guard(queryDisallowAll, s.handleSendMessage))
	mux.HandleFunc("PATCH /api/im/conversations/{id}/messages/{messageId}", guard(queryDisallowAll, s.handleEditMessage))
	mux.HandleFunc("GET /api/im/conversations/{id}/messages/{messageId}/reactions", guard(queryDisallowAll, s.handleGetReactions))
	mux.HandleFunc("POST /api/im/conversations/{id}/messages/{messageId}/reactions", guard(queryDisallowAll, s.handleToggleReaction))
	mux.HandleFunc("GET /api/im/conversations/{id}/pins", guard(queryDisallowAll, s.handleListPins))
	mux.HandleFunc("POST /api/im/conversations/{id}/messages/{messageId}/pin", guard(queryDisallowAll, s.handlePinMessage))
	mux.HandleFunc("DELETE /api/im/conversations/{id}/messages/{messageId}/pin", guard(queryDisallowAll, s.handleUnpinMessage))
	mux.HandleFunc("GET /api/im/mentions", guard(queryMentions, s.handleSearchMentions))
	mux.HandleFunc("GET /api/im/home", guard(queryDisallowAll, s.handleListHome))
	mux.HandleFunc("POST /api/im/home/{itemId}/done", guard(queryDisallowAll, s.handleSetHomeDone))

	// --- PR #25 Receipts & Working Bar ---
	mux.HandleFunc("GET /api/im/conversations/{id}/receipts", guard(queryDisallowAll, s.handleListReceipts))
	mux.HandleFunc("POST /api/im/conversations/{id}/messages/{messageId}/receipts/{botMemberId}/retry", guard(queryDisallowAll, s.handleRetryDispatch))
	mux.HandleFunc("GET /api/im/working", guard(queryWorkingBar, s.handleWorkingBar))

	// --- PR #26 Later, Drafts, Merged Forward ---
	mux.HandleFunc("GET /api/im/later", guard(queryDisallowAll, s.handleListLater))
	mux.HandleFunc("POST /api/im/later", guard(queryDisallowAll, s.handleSetLater))
	mux.HandleFunc("POST /api/im/later/{itemId}/done", guard(queryDisallowAll, s.handleSetLaterDone))
	mux.HandleFunc("GET /api/im/drafts", guard(queryDisallowAll, s.handleListDrafts))
	mux.HandleFunc("PUT /api/im/drafts", guard(queryDisallowAll, s.handleSaveDraft))
	mux.HandleFunc("POST /api/im/forward", guard(queryDisallowAll, s.handleForward))
}

type queryValidationMode int

const (
	queryDisallowAll queryValidationMode = iota
	queryPagedOnly
	queryListConv
	queryMentions
	queryWorkingBar
	querySearchQ
	querySearchConv
)

func (s *Service) requesterMachineFromHeader(r *http.Request) string {
	if mid := strings.TrimSpace(r.Header.Get(machineIDHeader)); mid != "" {
		return mid
	}
	return s.LocalMachineID()
}

func (s *Service) handleStatus(w http.ResponseWriter, r *http.Request) {
	st, err := s.Status(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Service) handleEnroll(w http.ResponseWriter, r *http.Request) {
	var body EnrollInput
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	st, err := s.Enroll(r.Context(), body)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, st)
}

func (s *Service) handleListBots(w http.ResponseWriter, r *http.Request) {
	res, err := s.ListBots(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handlePublishBots(w http.ResponseWriter, r *http.Request) {
	var body struct {
		LocalBotIDs []string `json:"local_bot_ids"`
		Confirmed   bool     `json:"confirmed"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.PublishBots(r.Context(), body.LocalBotIDs, body.Confirmed)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleReconcileBots(w http.ResponseWriter, r *http.Request) {
	var body struct {
		LocalBotIDs []string `json:"local_bot_ids"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.ReconcileBots(r.Context(), body.LocalBotIDs)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleDisconnect(w http.ResponseWriter, r *http.Request) {
	var body struct{}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.Disconnect(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleReconnect(w http.ResponseWriter, r *http.Request) {
	var body struct{}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	st, err := s.Reconnect(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Service) handleUnenroll(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Confirmed bool `json:"confirmed"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.Unenroll(r.Context(), body.Confirmed)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleListMembers(w http.ResponseWriter, r *http.Request) {
	res, err := s.ListMembersForMachine(r.Context(), s.requesterMachineFromHeader(r))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleGetBotDMPolicy(w http.ResponseWriter, r *http.Request) {
	policy, err := s.GetBotDMPolicy(r.Context(), r.PathValue("id"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"policy": policy})
}

func (s *Service) handlePutBotDMPolicy(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Visibility        BotDMVisibility `json:"dm_visibility"`
		AllowedMachineIDs []string        `json:"allowed_machine_ids"`
		HostMachineID     string          `json:"host_machine_id,omitempty"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	saved, err := s.SetBotDMPolicy(r.Context(), r.PathValue("id"), BotDMPolicy{
		Visibility:        body.Visibility,
		AllowedMachineIDs: body.AllowedMachineIDs,
		HostMachineID:     body.HostMachineID,
	})
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"policy": saved})
}

func (s *Service) handleSetBotDMSync(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled bool `json:"enabled"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.EnableBotDMSync(r.Context(), r.PathValue("id"), body.Enabled)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleBackfillConversation(w http.ResponseWriter, r *http.Request) {
	res, err := s.BackfillConversation(r.Context(), r.PathValue("id"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleListConversationMembers(w http.ResponseWriter, r *http.Request) {
	members, err := s.ListChannelMembers(r.Context(), r.PathValue("id"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": members})
}

func (s *Service) handleSearchChannels(w http.ResponseWriter, r *http.Request) {
	list, err := s.SearchChannels(r.Context(), r.URL.Query().Get("q"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"channels": list})
}

func (s *Service) handleSearchDMs(w http.ResponseWriter, r *http.Request) {
	list, err := s.SearchDMsForMachine(r.Context(), r.URL.Query().Get("q"), s.requesterMachineFromHeader(r))
	if err != nil {
		writeHostError(w, err)
		return
	}
	items := make([]map[string]any, 0, len(list))
	_, connected := s.IsCompanyConnected()
	for _, d := range list {
		m := d.Member
		items = append(items, map[string]any{"memberId": m.ID, "localBotId": m.LocalBotID, "displayName": m.DisplayName, "handle": m.Handle, "kind": m.Kind, "isLocal": m.IsLocal, "hostLabel": m.HostLabel, "connected": m.IsLocal || connected, "existingConversationId": d.ConversationID})
	}
	writeJSON(w, http.StatusOK, map[string]any{"dms": list, "items": items})
}

func (s *Service) handleSearchConversations(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	res, err := s.SearchConversationsForMachine(r.Context(), q.Get("q"), ConversationKind(strings.TrimSpace(q.Get("kind"))), s.requesterMachineFromHeader(r))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleJoinDM(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConversationID string `json:"conversation_id,omitempty"`
		MemberID       string `json:"member_id,omitempty"`
		Handle         string `json:"handle,omitempty"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	target := strings.TrimSpace(body.ConversationID)
	if target == "" {
		target = strings.TrimSpace(body.MemberID)
	}
	if target == "" {
		target = strings.TrimSpace(body.Handle)
	}
	conv, err := s.JoinOrOpenDMForMachine(r.Context(), target, s.requesterMachineFromHeader(r))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": conv})
}

func (s *Service) handleListConversations(w http.ResponseWriter, r *http.Request) {
	qCopy := r.URL.Query()
	kindFilter := ConversationKind(strings.TrimSpace(qCopy.Get("kind")))
	if kindFilter != "" && kindFilter != ConversationKindDM && kindFilter != ConversationKindChannel {
		writeHostError(w, NewHostError(HostErrInvalidArgument, errors.New("invalid kind query parameter")))
		return
	}
	reqCopy := r.Clone(r.Context())
	qCopy.Del("kind")
	u := *r.URL
	u.RawQuery = qCopy.Encode()
	reqCopy.URL = &u
	reqCopy.RequestURI = u.RequestURI()
	p, err := parseStrictPageQuery(reqCopy)
	if err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.ListConversations(r.Context(), p)
	if err != nil {
		writeHostError(w, err)
		return
	}
	if kindFilter != "" {
		filtered := make([]ConversationSummary, 0, len(res.Conversations))
		for _, cs := range res.Conversations {
			if cs.Conversation.Kind == kindFilter {
				filtered = append(filtered, cs)
			}
		}
		res.Conversations = filtered
		res.Total = len(filtered)
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleGetConversation(w http.ResponseWriter, r *http.Request) {
	res, err := s.GetConversation(r.Context(), r.PathValue("id"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleListMessages(w http.ResponseWriter, r *http.Request) {
	p, err := parseStrictPageQuery(r)
	if err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.ListMessages(r.Context(), r.PathValue("id"), p)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleGetThread(w http.ResponseWriter, r *http.Request) {
	p, err := parseStrictPageQuery(r)
	if err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.GetThread(r.Context(), r.PathValue("id"), r.PathValue("rootId"), p)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleSearchMessages(w http.ResponseWriter, r *http.Request) {
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	if query == "" {
		writeJSON(w, http.StatusOK, map[string]any{"items": []MessageSearchResult{}})
		return
	}
	conversationID := r.PathValue("id")
	if _, err := s.GetConversation(r.Context(), conversationID); err != nil {
		writeHostError(w, err)
		return
	}
	items, err := s.store.SearchMessages(r.Context(), conversationID, query)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Service) handleMarkRead(w http.ResponseWriter, r *http.Request) {
	var body struct {
		LastReadMessageID string `json:"last_read_message_id"`
	}
	if err := decodeStrictBody(r, readBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.MarkRead(r.Context(), r.PathValue("id"), body.LastReadMessageID)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleCreateChannel(w http.ResponseWriter, r *http.Request) {
	// P0-2: Human HTTP API MUST NOT accept as_bot_id (strict unknown-field rejection).
	var body struct {
		Kind      string   `json:"kind,omitempty"`
		Name      string   `json:"name"`
		Topic     *string  `json:"topic,omitempty"`
		MemberIDs []string `json:"member_ids"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	if k := strings.TrimSpace(body.Kind); k != "" && k != string(ConversationKindChannel) {
		writeHostError(w, NewHostError(HostErrInvalidArgument, errors.New("unsupported conversation kind; expected channel")))
		return
	}
	conv, err := s.CreateChannel(r.Context(), CreateChannelInput{
		Name:      body.Name,
		Topic:     body.Topic,
		MemberIDs: body.MemberIDs,
	})
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"conversation": conv})
}

func (s *Service) handleBrowseChannels(w http.ResponseWriter, r *http.Request) {
	list, err := s.BrowseChannels(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"channels": list})
}

func (s *Service) handleJoinChannel(w http.ResponseWriter, r *http.Request) {
	var body struct{}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.JoinChannel(r.Context(), r.PathValue("id"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleArchiveConversation(w http.ResponseWriter, r *http.Request) {
	conversationID := r.PathValue("id")
	if _, err := s.GetConversation(r.Context(), conversationID); err != nil {
		writeHostError(w, err)
		return
	}
	if err := s.store.ArchiveConversation(r.Context(), conversationID); err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Service) handleUpdateConversation(w http.ResponseWriter, r *http.Request) {
	// P0-2: Human HTTP API MUST NOT accept as_bot_id.
	var body struct {
		Name  *string `json:"name,omitempty"`
		Topic *string `json:"topic,omitempty"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	conv, err := s.UpdateConversation(r.Context(), r.PathValue("id"), UpdateConversationInput{
		Name:  body.Name,
		Topic: body.Topic,
	})
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": conv})
}

func (s *Service) handleAddMembers(w http.ResponseWriter, r *http.Request) {
	var body struct {
		MemberIDs []string `json:"member_ids"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.AddMembers(r.Context(), r.PathValue("id"), body.MemberIDs)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleRemoveMember(w http.ResponseWriter, r *http.Request) {
	res, err := s.RemoveMember(r.Context(), r.PathValue("id"), r.PathValue("memberId"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleOpenDM(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Peer     string `json:"peer_member_id"`
		Bot      string `json:"bot_id"`
		MemberID string `json:"member_id"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	if body.Peer != "" && body.MemberID != "" || body.Bot != "" && (body.Peer != "" || body.MemberID != "") {
		writeHostError(w, NewHostError(HostErrInvalidArgument, nil))
		return
	}
	if body.Peer != "" {
		body.MemberID = body.Peer
	}
	conv, err := s.openDMTarget(r.Context(), body.MemberID, body.Bot, s.requesterMachineFromHeader(r))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": conv, "id": conv.ID, "channelId": conv.ID})
}

func (s *Service) handleSendMessage(w http.ResponseWriter, r *http.Request) {
	// P0-2: Human HTTP API MUST NOT accept as_bot_id (strictly separated from internal Go bot sends).
	var body struct {
		Body              string   `json:"body"`
		RootID            *string  `json:"root_id,omitempty"`
		Mentions          []string `json:"mentions,omitempty"`
		AlsoSendToChannel bool     `json:"also_send_to_channel,omitempty"`
		ClientMsgID       string   `json:"client_msg_id,omitempty"`
	}
	if err := decodeStrictBody(r, messageBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.SendMessage(r.Context(), r.PathValue("id"), SendInput{
		Body:              body.Body,
		RootID:            body.RootID,
		Mentions:          body.Mentions,
		AlsoSendToChannel: body.AlsoSendToChannel,
		ClientMsgID:       body.ClientMsgID,
	})
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Service) handleEditMessage(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Body string `json:"body"`
	}
	if err := decodeStrictBody(r, messageBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	msg, err := s.EditMessage(r.Context(), r.PathValue("id"), r.PathValue("messageId"), body.Body)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Service) handleGetReactions(w http.ResponseWriter, r *http.Request) {
	list, err := s.GetReactions(r.Context(), r.PathValue("id"), r.PathValue("messageId"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reactions": list})
}

func (s *Service) handleToggleReaction(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Emoji string `json:"emoji"`
		On    *bool  `json:"on"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	if body.On == nil {
		writeHostError(w, NewHostError(HostErrInvalidArgument, errors.New("on field is required")))
		return
	}
	list, err := s.ToggleReaction(r.Context(), r.PathValue("id"), r.PathValue("messageId"), body.Emoji, *body.On)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reactions": list})
}

func (s *Service) handleListPins(w http.ResponseWriter, r *http.Request) {
	pins, err := s.ListPinnedMessages(r.Context(), r.PathValue("id"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pins": pins})
}

// handlePinMessage enforces strict `{}` empty-object JSON body and application/json
// content type (rejects whitespace, empty body, JSON null, and unknown fields; R2-16).
func (s *Service) handlePinMessage(w http.ResponseWriter, r *http.Request) {
	var body struct{}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	pins, err := s.PinMessage(r.Context(), r.PathValue("id"), r.PathValue("messageId"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pins": pins})
}

func (s *Service) handleUnpinMessage(w http.ResponseWriter, r *http.Request) {
	pins, err := s.UnpinMessage(r.Context(), r.PathValue("id"), r.PathValue("messageId"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pins": pins})
}

func (s *Service) handleSearchMentions(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	list, err := s.SearchMentionsForMachine(r.Context(), q.Get("q"), q.Get("conversation_id"), s.requesterMachineFromHeader(r))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"candidates": list})
}

func (s *Service) handleListHome(w http.ResponseWriter, r *http.Request) {
	items, err := s.ListHome(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Service) handleSetHomeDone(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Done *bool `json:"done"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	if body.Done == nil {
		writeHostError(w, NewHostError(HostErrInvalidArgument, errors.New("done field is required")))
		return
	}
	items, err := s.SetHomeDone(r.Context(), r.PathValue("itemId"), *body.Done)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Service) handleListReceipts(w http.ResponseWriter, r *http.Request) {
	list, err := s.ListReceipts(r.Context(), r.PathValue("id"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	items := make([]LocalPhase, 0, len(list))
	bots := map[string]string{}
	for _, rec := range list {
		if rec.Phase == nil || rec.Dispatch != nil {
			continue
		}
		if bots[rec.BotMemberID] == "" {
			bots[rec.BotMemberID] = s.ReceiptBotID(r.Context(), rec.BotMemberID)
		}
		items = append(items, LocalPhase{rec.MessageID, bots[rec.BotMemberID], *rec.Phase})
	}
	writeJSON(w, http.StatusOK, map[string]any{"receipts": list, "items": items})
}

func (s *Service) handleRetryDispatch(w http.ResponseWriter, r *http.Request) {
	var body struct{}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	list, err := s.RetryDispatch(r.Context(), r.PathValue("id"), r.PathValue("messageId"), r.PathValue("botMemberId"))
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"receipts": list})
}

func (s *Service) handleWorkingBar(w http.ResponseWriter, r *http.Request) {
	convID := r.URL.Query().Get("conversation_id")
	items, err := s.ListWorkingBar(r.Context(), convID)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Service) handleListLater(w http.ResponseWriter, r *http.Request) {
	items, err := s.ListLater(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Service) handleSetLater(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConversationID string `json:"conversation_id"`
		MessageID      string `json:"message_id"`
		Saved          *bool  `json:"saved"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	if body.Saved == nil {
		writeHostError(w, NewHostError(HostErrInvalidArgument, errors.New("saved field is required")))
		return
	}
	items, err := s.SetLater(r.Context(), body.ConversationID, body.MessageID, *body.Saved)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Service) handleSetLaterDone(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Done *bool `json:"done"`
	}
	if err := decodeStrictBody(r, defaultBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	if body.Done == nil {
		writeHostError(w, NewHostError(HostErrInvalidArgument, errors.New("done field is required")))
		return
	}
	items, err := s.SetLaterDone(r.Context(), r.PathValue("itemId"), *body.Done)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Service) handleListDrafts(w http.ResponseWriter, r *http.Request) {
	drafts, err := s.ListDrafts(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"drafts": drafts})
}

func (s *Service) handleSaveDraft(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConversationID string  `json:"conversation_id"`
		RootID         *string `json:"root_id"`
		Body           *string `json:"body"`
	}
	if err := decodeStrictBody(r, messageBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	if body.Body == nil {
		writeHostError(w, NewHostError(HostErrInvalidArgument, errors.New("body field is required")))
		return
	}
	drafts, err := s.SaveDraft(r.Context(), body.ConversationID, body.RootID, *body.Body)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"drafts": drafts})
}

func (s *Service) handleForward(w http.ResponseWriter, r *http.Request) {
	var body ForwardInput
	if err := decodeStrictBody(r, messageBodyCapBytes, &body); err != nil {
		writeHostError(w, err)
		return
	}
	res, err := s.ForwardMessages(r.Context(), body)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

// --- Strict Request Parsing & Safe Error Writing (P2-4) ---

func decodeStrictBody(r *http.Request, maxBytes int64, dst any) error {
	ct := r.Header.Get("Content-Type")
	mediaType := strings.TrimSpace(strings.Split(ct, ";")[0])
	if !strings.EqualFold(mediaType, "application/json") {
		return NewHostError(HostErrInvalidArgument, errors.New("Content-Type must be application/json"))
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return NewHostError(HostErrInvalidArgument, err)
	}
	if int64(len(raw)) > maxBytes {
		return &HostError{
			Code:   HostErrInvalidArgument,
			Status: http.StatusRequestEntityTooLarge,
			Cause:  errors.New("request body exceeds limit"),
		}
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return NewHostError(HostErrInvalidArgument, errors.New("JSON object body required"))
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return NewHostError(HostErrInvalidArgument, err)
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return NewHostError(HostErrInvalidArgument, errors.New("unexpected trailing JSON"))
	}
	return nil
}

// parseStrictRawQuery parses RawQuery strictly, rejecting invalid percent-encoding,
// semicolon separators, missing "=" pairs, duplicate keys, and empty values when disallowed (P2-4).
func parseStrictRawQuery(rawQuery string) (map[string]string, error) {
	if rawQuery == "" {
		return map[string]string{}, nil
	}
	if strings.Contains(rawQuery, ";") {
		return nil, NewHostError(HostErrInvalidArgument, errors.New("semicolon query separator forbidden"))
	}
	out := make(map[string]string)
	for _, part := range strings.Split(rawQuery, "&") {
		if part == "" {
			return nil, NewHostError(HostErrInvalidArgument, errors.New("empty query segment"))
		}
		kRaw, vRaw, hasEq := strings.Cut(part, "=")
		if !hasEq {
			return nil, NewHostError(HostErrInvalidArgument, errors.New("malformed query parameter"))
		}
		k, err := url.QueryUnescape(kRaw)
		if err != nil || k == "" {
			return nil, NewHostError(HostErrInvalidArgument, errors.New("invalid query key"))
		}
		v, err := url.QueryUnescape(vRaw)
		if err != nil {
			return nil, NewHostError(HostErrInvalidArgument, errors.New("invalid query value"))
		}
		if _, dup := out[k]; dup {
			return nil, NewHostError(HostErrInvalidArgument, errors.New("duplicate query parameter"))
		}
		out[k] = v
	}
	return out, nil
}

func parseStrictPageQuery(r *http.Request) (Page, error) {
	if r.URL.RawQuery == "" && strings.Contains(r.RequestURI, "?") {
		return Page{}, NewHostError(HostErrInvalidArgument, errors.New("empty query string"))
	}
	params, err := parseStrictRawQuery(r.URL.RawQuery)
	if err != nil {
		return Page{}, err
	}
	var p Page
	for k, v := range params {
		if v == "" {
			return Page{}, NewHostError(HostErrInvalidArgument, errors.New("empty query parameter value"))
		}
		switch k {
		case "before_id":
			p.BeforeID = v
		case "after_id":
			p.AfterID = v
		case "limit":
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 || n > MaxPageLimit {
				return Page{}, NewHostError(HostErrInvalidArgument, errors.New("invalid limit"))
			}
			p.Limit = n
		default:
			return Page{}, NewHostError(HostErrInvalidArgument, errors.New("unknown query parameter"))
		}
	}
	return NormalizePage(p)
}

func validateAllowedQueryKeys(r *http.Request, disallowEmpty bool, allowed ...string) error {
	if r.URL.RawQuery == "" && strings.Contains(r.RequestURI, "?") {
		return NewHostError(HostErrInvalidArgument, errors.New("empty query string"))
	}
	params, err := parseStrictRawQuery(r.URL.RawQuery)
	if err != nil {
		return err
	}
	allowSet := make(map[string]bool, len(allowed))
	for _, k := range allowed {
		allowSet[k] = true
	}
	for k, v := range params {
		if !allowSet[k] {
			return NewHostError(HostErrInvalidArgument, errors.New("unsupported query parameter"))
		}
		if disallowEmpty && strings.TrimSpace(v) == "" {
			return NewHostError(HostErrInvalidArgument, errors.New("empty query parameter value"))
		}
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeHostError(w http.ResponseWriter, err error) {
	he := MapServerErrorToHostError(err)
	if he == nil {
		he = NewHostError(HostErrUnavailable, nil)
	}
	status := he.Status
	if status == 0 {
		status = HostErrorHTTPStatus(he.Code)
	}
	writeJSON(w, status, map[string]HostErrorCode{"code": he.Code})
}
