package translate

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

const maxRequestBodyBytes = 512 * 1024

// RegisterRoutes mounts OpenAI key/model routes, Session translation routes, and
// explicit 0.7.9 IM translation routes (zero collision with Company IM /api/im/* routes).
func (s *Service) RegisterRoutes(mux *http.ServeMux) {
	// OpenAI credential & model catalog routes
	mux.HandleFunc("GET /api/translation/openai/models", s.handleListOpenAIModels)
	mux.HandleFunc("GET /api/translation/openai/key", s.handleGetOpenAIKey)
	mux.HandleFunc("PUT /api/translation/openai/key", s.handleSetOpenAIKey)

	// Session-scoped translation routes
	mux.HandleFunc("GET /api/sessions/{sessionId}/translation/state", s.handleGetState(ScopeSession, "sessionId"))
	mux.HandleFunc("PATCH /api/sessions/{sessionId}/translation/state", s.handlePatchState(ScopeSession, "sessionId"))
	mux.HandleFunc("POST /api/sessions/{sessionId}/translation/requests", s.handlePostRequest(ScopeSession, "sessionId"))
	mux.HandleFunc("DELETE /api/sessions/{sessionId}/translation/requests/{requestId}", s.handleDeleteRequest(ScopeSession, "sessionId"))

	// IM-scoped translation routes (explicit exact patterns; no wildcard /api/im/* middleware collision)
	mux.HandleFunc("GET /api/im/{channelId}/translation/state", s.handleGetState(ScopeIM, "channelId"))
	mux.HandleFunc("PATCH /api/im/{channelId}/translation/state", s.handlePatchState(ScopeIM, "channelId"))
	mux.HandleFunc("POST /api/im/{channelId}/translation/requests", s.handlePostRequest(ScopeIM, "channelId"))
	mux.HandleFunc("DELETE /api/im/{channelId}/translation/requests/{requestId}", s.handleDeleteRequest(ScopeIM, "channelId"))
}

func (s *Service) handleListOpenAIModels(w http.ResponseWriter, r *http.Request) {
	models, err := s.ListOpenAIModels(r.Context())
	if err != nil {
		writeTranslateErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

func (s *Service) handleGetOpenAIKey(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	configured, err := s.KeyConfigured(r.Context())
	if err != nil {
		writeTranslateErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"configured": configured})
}

// handleSetOpenAIKey strictly distinguishes absent "key" (400!) from explicit {"key": null} (clear) (P1-07).
func (s *Service) handleSetOpenAIKey(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	raw, ok := readRequestBody(w, r, "Invalid API key.")
	if !ok {
		return
	}
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid API key."})
		return
	}
	rawKey, present := rawMap["key"]
	if !present {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid API key."})
		return
	}
	trimmedRaw := strings.TrimSpace(string(rawKey))
	var keyPtr *string
	if trimmedRaw != "null" {
		var sVal string
		if err := json.Unmarshal(rawKey, &sVal); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid API key."})
			return
		}
		keyPtr = &sVal
	}
	configured, err := s.SetKey(r.Context(), keyPtr)
	if err != nil {
		writeTranslateErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"configured": configured})
}

func (s *Service) handleGetState(scopeKind, pathParam string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		state, err := s.GetState(r.Context(), scopeKind, r.PathValue(pathParam))
		if err != nil {
			writeTranslateErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, state)
	}
}

func (s *Service) handlePatchState(scopeKind, pathParam string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		raw, ok := readRequestBody(w, r, "enabled must be boolean")
		if !ok {
			return
		}
		if err := json.Unmarshal(raw, &body); err != nil || body.Enabled == nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "enabled must be boolean"})
			return
		}
		st, err := s.SetEnabled(r.Context(), scopeKind, r.PathValue(pathParam), *body.Enabled)
		if err != nil {
			writeTranslateErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"enabled":  st.Enabled,
			"revision": st.Revision,
		})
	}
}

func (s *Service) handlePostRequest(scopeKind, pathParam string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		rawBytes, ok := readRequestBody(w, r, "Invalid translation request")
		if !ok {
			return
		}
		var rawMap map[string]json.RawMessage
		if err := json.Unmarshal(rawBytes, &rawMap); err != nil || rawMap == nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid translation request"})
			return
		}
		var body struct {
			RequestID string `json:"requestId"`
			Text      string `json:"text"`
			Purpose   string `json:"purpose"`
			SourceID  string `json:"sourceId"`
		}
		if err := json.Unmarshal(rawBytes, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid translation request"})
			return
		}
		// R2-06: Strictly distinguish omitted "document" from explicit "document": null (400)!
		var docPtr *ComposerDocument
		if rawDoc, hasDoc := rawMap["document"]; hasDoc {
			if strings.TrimSpace(string(rawDoc)) == "null" {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid translation document"})
				return
			}
			var parsedDoc ComposerDocument
			if err := json.Unmarshal(rawDoc, &parsedDoc); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid translation document"})
				return
			}
			docPtr = &parsedDoc
		}
		rec, err := s.Translate(r.Context(), TranslateRequest{
			ScopeKind: scopeKind,
			ScopeID:   r.PathValue(pathParam),
			RequestID: body.RequestID,
			Text:      body.Text,
			Purpose:   body.Purpose,
			SourceID:  body.SourceID,
			Document:  docPtr,
		})
		if err != nil {
			writeTranslateErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, rec)
	}
}

func (s *Service) handleDeleteRequest(scopeKind, pathParam string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		scopeID := r.PathValue(pathParam)
		ok, err := s.HasScope(r.Context(), scopeKind, scopeID)
		if err != nil {
			writeTranslateErr(w, err)
			return
		}
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Scope not found."})
			return
		}
		if err := s.Cancel(r.Context(), scopeKind, scopeID, r.PathValue("requestId")); err != nil {
			writeTranslateErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}
}

// writeTranslateErr ONLY emits sanitized public error messages; raw upstream bodies/secrets are NEVER returned (P0-12).
func writeTranslateErr(w http.ResponseWriter, err error) {
	var se *SafeError
	if errors.As(err, &se) {
		writeJSON(w, se.Status, map[string]string{"error": se.Message})
		return
	}
	switch {
	case errors.Is(err, ErrInvalid):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": ErrInvalid.Error()})
	case errors.Is(err, ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": ErrNotFound.Error()})
	case errors.Is(err, ErrNotConfigured):
		writeJSON(w, http.StatusConflict, map[string]string{"error": ErrNotConfigured.Error()})
	case errors.Is(err, ErrKeyNotConfigured):
		writeJSON(w, http.StatusConflict, map[string]string{"error": ErrKeyNotConfigured.Error()})
	case errors.Is(err, ErrConfigChanged):
		writeJSON(w, http.StatusConflict, map[string]string{"error": ErrConfigChanged.Error()})
	case errors.Is(err, ErrKeyStoreUnavail):
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": ErrKeyStoreUnavail.Error()})
	case errors.Is(err, ErrProviderUnavail):
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": ErrProviderUnavail.Error()})
	case errors.Is(err, ErrQueueFull):
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": ErrQueueFull.Error()})
	case errors.Is(err, ErrRequestCanceled):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": ErrRequestCanceled.Error()})
	default:
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Translation failed."})
	}
}

func readRequestBody(w http.ResponseWriter, r *http.Request, invalid string) ([]byte, bool) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBodyBytes))
	if err == nil {
		return raw, true
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request body too large"})
	} else {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": invalid})
	}
	return nil, false
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
