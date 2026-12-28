package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
)

func computerActor() desktop.ComputerActor {
	return desktop.ComputerActor{CallerID: "internal-session:settings-computer-use", SessionID: "settings-computer-use"}
}

func (r *m4m5Runtime) computerCall(ctx context.Context, method string) (map[string]any, error) {
	raw, err := r.Computer.Call(ctx, method, nil, computerActor())
	if err != nil {
		return nil, err
	}
	var live map[string]any
	err = json.Unmarshal(raw, &live)
	return live, err
}

func (r *m4m5Runtime) handleComputerUse(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if req.Method != http.MethodGet && req.Method != http.MethodHead {
		// Do not allow re-enabling or a new install between revocation and removal.
		r.computerMu.Lock()
		defer r.computerMu.Unlock()
	}
	enabled, err := mcp.ComputerUseEnabled(req.Context(), r.Dispatcher)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	method := "computer.status"
	switch req.Method {
	case http.MethodPost:
		method = "computer.install"
	case http.MethodDelete:
		// Do not interrupt an external driver or an installation in progress.
		state, err := r.computerCall(req.Context(), "computer.install.status")
		if err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		install, _ := state["install"].(map[string]any)
		if state["install_supported"] != true || state["managed_install"] != true ||
			(install["state"] != "installed" && install["state"] != "error") {
			http.Error(w, "No removable managed Cua Driver installation", http.StatusConflict)
			return
		}
		if err := mcp.SetComputerUseEnabled(req.Context(), r.Dispatcher, false); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		enabled = false
		method = "computer.uninstall"
	case http.MethodPut:
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&body); err != nil || body.Enabled == nil {
			http.Error(w, "enabled must be a boolean", http.StatusBadRequest)
			return
		}
		if *body.Enabled {
			if r.Computer == nil || !r.Computer.Available() {
				http.Error(w, "Desktop Computer Use broker is not available", http.StatusServiceUnavailable)
				return
			}
			if _, err := r.Computer.Call(req.Context(), "computer.configure", map[string]any{"enabled": true}, computerActor()); err != nil {
				http.Error(w, err.Error(), http.StatusServiceUnavailable)
				return
			}
		} else if r.Computer != nil && r.Computer.Available() {
			r.Dispatcher.StopComputerUse()
			_, _ = r.Computer.Call(req.Context(), "computer.configure", map[string]any{"enabled": false}, computerActor())
		}
		if err := mcp.SetComputerUseEnabled(req.Context(), r.Dispatcher, *body.Enabled); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		enabled = *body.Enabled
	}
	live, err := r.computerCall(req.Context(), method)
	if err != nil && method != "computer.status" {
		code := http.StatusServiceUnavailable
		var brokerErr *desktop.BrokerError
		if errors.As(err, &brokerErr) && brokerErr.StatusCode == http.StatusConflict {
			code = http.StatusConflict
		}
		http.Error(w, err.Error(), code)
		return
	}
	if live != nil {
		enabled = enabled && live["enabled"] == true && live["emergency_stopped"] == false
		if enabled {
			live["tools"] = r.Dispatcher.ComputerToolNames()
		}
	}
	install := live["install"]
	if install == nil {
		install = map[string]any{"state": "idle", "target_version": nil, "bytes_downloaded": 0,
			"total_bytes": 0, "progress_percent": 0, "error": nil}
	}
	response := map[string]any{
		"enabled":           enabled,
		"broker_available":  r.Computer.Available(),
		"status":            live,
		"install_supported": live["install_supported"] == true,
		"managed_install":   live["managed_install"] == true,
		"install":           install,
	}
	if err != nil && r.Computer.Available() {
		response["status_error"] = err.Error()
	}
	w.Header().Set("Content-Type", "application/json")
	if req.Method == http.MethodPost {
		w.WriteHeader(http.StatusAccepted)
	}
	_ = json.NewEncoder(w).Encode(response)
}
