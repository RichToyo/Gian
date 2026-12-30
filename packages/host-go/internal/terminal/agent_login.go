package terminal

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// Distinguish an omitted variant from null or duplicate values on both transports.
type loginVariant struct {
	value string
	set   bool
}

func (v *loginVariant) UnmarshalJSON(data []byte) error {
	if v.set || len(data) == 0 || data[0] != '"' {
		return errors.New("expected a single login variant string")
	}
	v.set = true
	return json.Unmarshal(data, &v.value)
}

// RegisterLoginRoute binds to the authenticated Host mux. The PTY uses the
// same term_id and WebSocket input, output and replay as term:spawn.
func (m *Manager) RegisterLoginRoute(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/agents/{id}/login-terminal", m.handleLogin)
}

func (m *Manager) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		TermID  string       `json:"term_id"`
		Cols    int          `json:"cols"`
		Rows    int          `json:"rows"`
		Variant loginVariant `json:"variant"`
	}
	w.Header().Set("Content-Type", "application/json")
	agentID := r.PathValue("id")
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	dec.DisallowUnknownFields()
	if r.URL.RawQuery != "" || proxy.ValidateAgentID(agentID) != nil ||
		dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF || strings.TrimSpace(req.TermID) == "" {
		writeLoginError(w, &ws.CommandError{Code: "TERMINAL_TARGET_INVALID", Message: "Expected a login terminal request without overrides."})
		return
	}
	cmd, err := m.resolveLoginCommand(r.Context(), agentID, req.Variant.value)
	if err != nil {
		writeLoginError(w, err)
		return
	}
	id := strings.TrimSpace(req.TermID)
	snap, err := m.spawn(SpawnOptions{TermID: id, Cols: req.Cols, Rows: req.Rows}, cmd)
	if err != nil {
		writeLoginError(w, err)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"term_id": id, "alive": snap.Alive})
}

func writeLoginError(w http.ResponseWriter, err error) {
	var ce *ws.CommandError
	status := http.StatusBadRequest
	if !errors.As(err, &ce) {
		status = http.StatusInternalServerError
		ce = &ws.CommandError{Code: "AGENT_LOGIN_FAILED", Message: "Could not start the login terminal."}
	} else {
		switch ce.Code {
		case "AGENT_NOT_FOUND":
			status = http.StatusNotFound
		case "AGENT_NOT_READY", "RUNTIME_NOT_INSTALLED", "AGENT_HOME_UNAVAILABLE":
			status = http.StatusConflict
		case "AGENT_LOGIN_UNAVAILABLE", "shutting_down":
			status = http.StatusServiceUnavailable
		}
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": ce.Code, "message": ce.Message})
}
