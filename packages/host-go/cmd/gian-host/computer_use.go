package main

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
)

func computerActor() desktop.ComputerActor {
	return desktop.ComputerActor{CallerID: "internal-session:settings-computer-use", SessionID: "settings-computer-use"}
}

func (r *m4m5Runtime) computerUseResponse(enabled bool) map[string]any {
	response := map[string]any{
		"enabled":          enabled,
		"broker_available": r.Computer != nil && r.Computer.Available(),
		"status":           nil,
	}
	if r.Computer != nil && r.Computer.Available() {
		status, err := r.Computer.Call(context.Background(), "computer.status", map[string]any{}, computerActor())
		if err == nil {
			var live map[string]any
			if json.Unmarshal(status, &live) == nil && live != nil {
				active := enabled && live["enabled"] == true && live["emergency_stopped"] == false
				response["enabled"] = active
				if active {
					live["tools"] = r.Dispatcher.ComputerToolNames()
				}
				response["status"] = live
			}
		} else {
			response["status_error"] = err.Error()
		}
	}
	return response
}

func (r *m4m5Runtime) handleComputerUse(w http.ResponseWriter, req *http.Request) {
	enabled, err := mcp.ComputerUseEnabled(req.Context(), r.Dispatcher)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if req.Method == http.MethodPut {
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
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(r.computerUseResponse(enabled))
}
