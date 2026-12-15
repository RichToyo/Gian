package connector

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

const maxMgmtBodyBytes = 1 << 20

// RegisterRoutes mounts Connector management HTTP routes for both inbound bot
// connectors (/api/pa/bots/{id}/connectors*) and PR #24 external connectors
// (/api/connectors/* backed by mcp_servers).
func (s *Service) RegisterRoutes(mux *http.ServeMux) {
	// Inbound PA Bot Connectors (both /api/pa/bots/* and /api/bots/* prefixes — P1-15)
	for _, prefix := range []string{"/api/pa/bots", "/api/bots"} {
		mux.HandleFunc("GET "+prefix+"/{id}/connectors", s.handleListBotConnectors)
		mux.HandleFunc("POST "+prefix+"/{id}/connectors", s.handleCreateBotConnector)
		mux.HandleFunc("POST "+prefix+"/{id}/connectors/{binding}/rotate", s.handleRotateBotConnector)
		mux.HandleFunc("POST "+prefix+"/{id}/connectors/{binding}/revoke", s.handleRevokeBotConnector)
	}

	// External Connector / MCP Server Registry (PR #24)
	mux.HandleFunc("GET /api/connectors", s.handleListExternalConnectors)
	mux.HandleFunc("POST /api/connectors", s.handleCreateExternalConnector)
	mux.HandleFunc("GET /api/connectors/{id}", s.handleGetExternalConnector)
	mux.HandleFunc("PATCH /api/connectors/{id}", s.handleUpdateExternalConnector)
	mux.HandleFunc("DELETE /api/connectors/{id}", s.handleDeleteExternalConnector)
	mux.HandleFunc("POST /api/connectors/{id}/health", s.handleExternalConnectorHealth)
	mux.HandleFunc("POST /api/connectors/{id}/test", s.handleExternalConnectorTest)
}

func (s *Service) handleListBotConnectors(w http.ResponseWriter, r *http.Request) {
	bindings, err := s.ListBindings(r.Context(), r.PathValue("id"))
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bindings": bindings})
}

func (s *Service) handleCreateBotConnector(w http.ResponseWriter, r *http.Request) {
	var req CreateBindingRequest
	if err := readMgmtJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	res, err := s.CreateBinding(r.Context(), r.PathValue("id"), req)
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Service) handleRotateBotConnector(w http.ResponseWriter, r *http.Request) {
	res, err := s.RotateBinding(r.Context(), r.PathValue("id"), r.PathValue("binding"))
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleRevokeBotConnector(w http.ResponseWriter, r *http.Request) {
	revoked, err := s.RevokeBindingByOwner(r.Context(), r.PathValue("id"), r.PathValue("binding"))
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"revoked": revoked})
}

func (s *Service) handleListExternalConnectors(w http.ResponseWriter, r *http.Request) {
	list, err := s.ListExternalConnectors(r.Context())
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	var builtinMethods []string
	s.writeMu.Lock()
	h := s.rpcHandler
	s.writeMu.Unlock()
	if h != nil {
		builtinMethods = h.Schema().Methods
	}
	if builtinMethods == nil {
		builtinMethods = []string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"connectors": list,
		"builtin": map[string]any{
			"id":        "gian",
			"name":      "Gian Built-in MCP",
			"transport": "streamable-http",
			"methods":   builtinMethods,
		},
	})
}

func (s *Service) handleCreateExternalConnector(w http.ResponseWriter, r *http.Request) {
	var req ExternalConnector
	req.Enabled = true
	if err := readMgmtJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	created, err := s.CreateExternalConnector(r.Context(), req)
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Service) handleGetExternalConnector(w http.ResponseWriter, r *http.Request) {
	c, err := s.GetExternalConnector(r.Context(), r.PathValue("id"))
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Service) handleUpdateExternalConnector(w http.ResponseWriter, r *http.Request) {
	var patch map[string]any
	if err := readMgmtJSON(r, &patch); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	updated, err := s.UpdateExternalConnector(r.Context(), r.PathValue("id"), patch)
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Service) handleDeleteExternalConnector(w http.ResponseWriter, r *http.Request) {
	if err := s.DeleteExternalConnector(r.Context(), r.PathValue("id")); err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleExternalConnectorHealth(w http.ResponseWriter, r *http.Request) {
	health, err := s.CheckExternalHealth(r.Context(), r.PathValue("id"))
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, health)
}

func (s *Service) handleExternalConnectorTest(w http.ResponseWriter, r *http.Request) {
	res, err := s.TestExternalConnector(r.Context(), r.PathValue("id"))
	if err != nil {
		writeConnectorErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func readMgmtJSON(r *http.Request, dst any) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxMgmtBodyBytes+1))
	if err != nil {
		return errors.New("failed to read body")
	}
	if len(raw) > maxMgmtBodyBytes {
		return errors.New("request body too large")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return errors.New("empty body")
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return errors.New("invalid JSON body")
	}
	return nil
}

func writeConnectorErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrInvalidArgument):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrUnauthorized):
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrForbidden):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrConflict):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrLimitExceeded), errors.Is(err, ErrRateLimited):
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
	}
}
