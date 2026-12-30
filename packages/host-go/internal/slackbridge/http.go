package slackbridge

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const maxRequestBodyBytes = 64 * 1024

// RegisterRoutes mounts the Local Slack Bridge REST API under /api/slack-bridge/*.
// Outer Desktop/Web auth middleware is enforced by httpapi.NewHandler.
func (m *Manager) RegisterRoutes(mux *http.ServeMux) {
	if m == nil || mux == nil {
		return
	}
	mux.HandleFunc("POST /api/slack-bridge/sync", m.handleSync)
	mux.HandleFunc("PUT /api/slack-bridge/apps/tokens", m.handleAppTokens)
	m.registerOnboardingRoutes(mux)
	for _, action := range []string{"create", "update", "delete", "audit", "validate"} {
		mux.HandleFunc("POST /api/slack-bridge/apps/"+action, func(w http.ResponseWriter, r *http.Request) { m.handleManifestAction(w, r, action) })
	}
	mux.HandleFunc("GET /api/slack-bridge/status", m.handleGetStatus)
	mux.HandleFunc("PUT /api/slack-bridge/config", m.handlePutConfig)
	mux.HandleFunc("DELETE /api/slack-bridge/channels/{gianConvId}", m.handleDeleteChannel)
	mux.HandleFunc("PUT /api/slack-bridge/bots/{botId}", m.handlePutBot)
	mux.HandleFunc("DELETE /api/slack-bridge/bots/{botId}", m.handleDeleteBot)
	mux.HandleFunc("POST /api/slack-bridge/bots/{botId}/test", m.handleTestBot)
	mux.HandleFunc("POST /api/slack-bridge/primary/test", m.handleTestPrimary)
	mux.HandleFunc("GET /api/slack-bridge/manifest/primary", m.handleGetPrimaryManifest)
	mux.HandleFunc("GET /api/slack-bridge/manifest/{botId}", m.handleGetManifest)
}

func writeJSONResponse(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func decodeJSONBody(req *http.Request, allowEmpty bool, dst any) error {
	if req.Body == nil {
		if allowEmpty {
			return nil
		}
		return errors.New("request body is required")
	}
	raw, err := io.ReadAll(io.LimitReader(req.Body, maxRequestBodyBytes+1))
	if err != nil {
		return err
	}
	if len(raw) > maxRequestBodyBytes {
		return errors.New("request body exceeds maximum allowed size")
	}
	if strings.TrimSpace(string(raw)) == "" {
		if allowEmpty {
			return nil
		}
		return errors.New("request body is empty")
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("unexpected trailing JSON content")
	}
	return nil
}

func (m *Manager) writeAPIError(w http.ResponseWriter, err error) {
	var valErr *ValidationError
	if errors.As(err, &valErr) {
		writeJSONResponse(w, http.StatusBadRequest, map[string]any{
			"code":  "INVALID_ARGUMENT",
			"error": SanitizeString(valErr.Message),
		})
		return
	}
	var nfErr *NotFoundError
	if errors.As(err, &nfErr) {
		writeJSONResponse(w, http.StatusNotFound, map[string]any{
			"code":  "NOT_FOUND",
			"error": SanitizeString(nfErr.Message),
		})
		return
	}
	var verErr *VerificationError
	if errors.As(err, &verErr) {
		writeJSONResponse(w, http.StatusUnprocessableEntity, map[string]any{
			"code":         "VERIFICATION_FAILED",
			"error":        "Slack credential verification failed",
			"verification": verErr.Result,
		})
		return
	}
	m.logger.Error("slack-bridge API internal error", "error", SanitizeError(err))
	writeJSONResponse(w, http.StatusInternalServerError, map[string]any{
		"code":  "INTERNAL_ERROR",
		"error": "internal server error",
	})
}

func (m *Manager) handleSync(w http.ResponseWriter, req *http.Request) {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	if !m.running {
		writeJSONResponse(w, 409, map[string]string{"code": "BRIDGE_STOPPED", "error": "enable the Slack bridge first"})
		return
	}
	m.workspace.Lock()
	m.workspace.expires = time.Time{}
	m.workspace.Unlock()
	// The owner has seen the error, and asks for a fresh look.
	m.clearUndelivered()
	m.requestSync()
	writeJSONResponse(w, 202, map[string]bool{"queued": true})
}

func (m *Manager) handleGetStatus(w http.ResponseWriter, req *http.Request) {
	writeJSONResponse(w, http.StatusOK, m.Status(req.Context()))
}

func (m *Manager) handlePutConfig(w http.ResponseWriter, req *http.Request) {
	var body ConfigUpdateRequest
	if err := decodeJSONBody(req, false, &body); err != nil {
		writeJSONResponse(w, http.StatusBadRequest, map[string]any{
			"code":  "INVALID_ARGUMENT",
			"error": "invalid JSON body",
		})
		return
	}
	st, err := m.UpdateConfig(req.Context(), body)
	if err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, http.StatusOK, st)
}

func (m *Manager) handlePutBot(w http.ResponseWriter, req *http.Request) {
	botID := strings.TrimSpace(req.PathValue("botId"))
	var body BotUpsertRequest
	if err := decodeJSONBody(req, false, &body); err != nil {
		writeJSONResponse(w, http.StatusBadRequest, map[string]any{
			"code":  "INVALID_ARGUMENT",
			"error": "invalid JSON body",
		})
		return
	}
	botStatus, verifyRes, err := m.UpsertBot(req.Context(), botID, body)
	if err != nil {
		m.writeAPIError(w, err)
		return
	}
	resp := map[string]any{
		"bot": botStatus,
	}
	if verifyRes != nil {
		resp["verification"] = verifyRes
	}
	writeJSONResponse(w, http.StatusOK, resp)
}

func (m *Manager) handleDeleteBot(w http.ResponseWriter, req *http.Request) {
	botID := strings.TrimSpace(req.PathValue("botId"))
	q, err := url.ParseQuery(req.URL.RawQuery)
	opt := q["delete_slack_app"]
	if err != nil || len(opt) > 1 || (len(opt) == 1 && opt[0] != "true" && opt[0] != "false") {
		m.writeAPIError(w, &ValidationError{Message: "delete_slack_app must be true or false"})
		return
	}
	if q.Get("delete_slack_app") == "true" {
		if err := m.DeletePairedBot(req.Context(), botID, true); err != nil {
			m.onboardingError(w, err)
			return
		}
	} else if err := m.DeleteBot(req.Context(), botID); err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, http.StatusOK, map[string]any{
		"ok":    true,
		"botId": botID,
	})
}

func (m *Manager) handleTestBot(w http.ResponseWriter, req *http.Request) {
	botID := strings.TrimSpace(req.PathValue("botId"))
	var body BotTestRequest
	if err := decodeJSONBody(req, true, &body); err != nil {
		writeJSONResponse(w, http.StatusBadRequest, map[string]any{
			"code":  "INVALID_ARGUMENT",
			"error": "invalid JSON body",
		})
		return
	}
	res, err := m.TestBot(req.Context(), botID, body)
	if err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, http.StatusOK, res)
}

func (m *Manager) handleDeleteChannel(w http.ResponseWriter, req *http.Request) {
	gianConvID := strings.TrimSpace(req.PathValue("gianConvId"))
	if err := m.DeleteChannelMapping(req.Context(), gianConvID); err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, http.StatusOK, map[string]any{
		"ok":         true,
		"gianConvId": gianConvID,
	})
}

func (m *Manager) handleTestPrimary(w http.ResponseWriter, req *http.Request) {
	var body PrimaryTestRequest
	if err := decodeJSONBody(req, true, &body); err != nil {
		writeJSONResponse(w, http.StatusBadRequest, map[string]any{
			"code":  "INVALID_ARGUMENT",
			"error": "invalid JSON body",
		})
		return
	}
	res, err := m.TestPrimary(req.Context(), body)
	if err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, http.StatusOK, res)
}

func (m *Manager) handleGetPrimaryManifest(w http.ResponseWriter, req *http.Request) {
	res, err := m.GeneratePrimaryManifest()
	if err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, http.StatusOK, res)
}

func (m *Manager) handleGetManifest(w http.ResponseWriter, req *http.Request) {
	botID := strings.TrimSpace(req.PathValue("botId"))
	res, err := m.GenerateManifest(botID)
	if err != nil {
		m.writeAPIError(w, err)
		return
	}
	writeJSONResponse(w, http.StatusOK, res)
}
