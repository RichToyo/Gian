package mcp

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type agentPermission struct {
	SourceID string `json:"source_id"`
	AgentID  string `json:"agent_id"`
	Enabled  bool   `json:"enabled"`
}

func (s *Server) handleAgentPermissions(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	db := s.dispatcher.db
	agents, err := db.Agents().List(r.Context())
	if err != nil {
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to load agents"})
		return
	}
	sources, excluded, err := db.MCPPermissions(r.Context())
	if err != nil {
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to load MCP permissions"})
		return
	}
	type agentRow struct {
		ID   string `json:"agent_id"`
		Name string `json:"name"`
	}
	type sourceRow struct {
		ID      string          `json:"source_id"`
		Name    string          `json:"name"`
		Enabled map[string]bool `json:"enabled_by_agent"`
	}
	rows := make([]agentRow, 0, len(agents))
	for _, a := range agents {
		rows = append(rows, agentRow{a.ID, a.Name})
	}
	matrix := make([]sourceRow, 0, len(sources))
	for _, src := range sources {
		enabled := make(map[string]bool, len(agents))
		for _, a := range agents {
			enabled[a.ID] = !slices.Contains(excluded[src.ID], a.ID)
		}
		matrix = append(matrix, sourceRow{src.ID, src.Name, enabled})
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{"agents": rows, "sources": matrix})
}

// Read exactly three scalar fields. Struct decoding would accept duplicate
// keys, case variants and null booleans on a permission write.
func decodeAgentPermission(body io.Reader) (agentPermission, bool) {
	dec := json.NewDecoder(body)
	var p agentPermission
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return p, false
	}
	var enabled *bool
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return p, false
		}
		switch key {
		case "source_id":
			if p.SourceID != "" || dec.Decode(&p.SourceID) != nil || p.SourceID == "" {
				return p, false
			}
		case "agent_id":
			if p.AgentID != "" || dec.Decode(&p.AgentID) != nil || p.AgentID == "" {
				return p, false
			}
		case "enabled":
			if enabled != nil || dec.Decode(&enabled) != nil || enabled == nil {
				return p, false
			}
		default:
			return p, false
		}
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') || enabled == nil || p.SourceID == "" || p.AgentID == "" {
		return p, false
	}
	p.Enabled = *enabled
	_, err := dec.Token()
	return p, err == io.EOF
}

func (s *Server) handleSetAgentPermission(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	p, ok := decodeAgentPermission(http.MaxBytesReader(w, r.Body, MaxMCPRequestBytes))
	if !ok {
		writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "expected source_id, agent_id and boolean enabled"})
		return
	}
	err := s.dispatcher.db.SetMCPAgentEnabled(r.Context(), p.SourceID, p.AgentID, p.Enabled)
	if errors.Is(err, storage.ErrInvalid) {
		writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "unknown source_id or agent_id"})
		return
	}
	if err != nil {
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to save MCP permission"})
		return
	}
	writeHTTPJSON(w, http.StatusOK, p)
}
