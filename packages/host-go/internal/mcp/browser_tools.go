package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func (d *Dispatcher) execBrowser(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	if !d.browserUseEnabled(ctx) {
		return errResult(reqID, ErrCodeExecutorNotReady, "Browser Use is disabled")
	}
	if actor.Kind != ActorInternalSession || actor.SessionID == "" {
		return errResult(reqID, ErrCodePermissionDenied, "browser.* tools require an internal session caller")
	}
	if actor.Role == RolePABot {
		if actor.SearchScope != pa.SearchScopeDM && actor.SearchScope != pa.SearchScopeChannel {
			return errResult(reqID, ErrCodePermissionDenied, "browser.* tools are rejected for external_group channel turns")
		}
		var optOutsJSON string
		if err := d.db.Reader().QueryRowContext(ctx, `SELECT mcp_opt_outs_json FROM pa_bots WHERE id = ? AND session_id = ? AND deleted_at IS NULL`, actor.BotID, actor.SessionID).Scan(&optOutsJSON); err != nil {
			return errResult(reqID, ErrCodePermissionDenied, "browser.* bot permissions could not be verified")
		}
		var configured []string
		if err := json.Unmarshal([]byte(optOutsJSON), &configured); err != nil {
			return errResult(reqID, ErrCodePermissionDenied, "browser.* bot permissions could not be verified")
		}
		for _, id := range configured {
			if id == "browser-use" || id == "browser.*" || id == "browser" {
				return errResult(reqID, ErrCodePermissionDenied, "Browser Use is disabled for this bot")
			}
		}
		if d.pa != nil {
			origin, err := d.pa.ActiveTurnOriginChecked(ctx, actor.BotID)
			if err != nil || (origin.Scope != pa.SearchScopeDM && origin.Scope != pa.SearchScopeChannel) {
				return errResult(reqID, ErrCodePermissionDenied, "browser.* tools are rejected for external_group channel turns")
			}
		}
	}
	if d.browser == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "desktop browser broker is not available")
	}
	raw, err := d.browser.CallBrowser(ctx, method, params, "internal-session:"+actor.SessionID, actor.SessionID)
	if err != nil {
		if errors.Is(err, desktop.ErrBrokerUnavailable) {
			return errResult(reqID, ErrCodeExecutorNotReady, "desktop browser broker is not available")
		}
		var bErr *desktop.BrokerError
		if errors.As(err, &bErr) {
			return ToolResult{
				OK:        false,
				RequestID: reqID,
				Error: &ToolError{
					Code:      bErr.Code,
					Message:   bErr.Message,
					Retryable: bErr.Retryable,
					Details:   bErr.Details,
				},
			}
		}
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	if method == "browser.evaluate" && len(raw) > MaxBrowserEvalRespSize {
		return errResult(reqID, ErrCodeInvalidArgument, "browser.evaluate response exceeds 256 KiB")
	}
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return errResult(reqID, ErrCodeInternalError, "invalid browser broker JSON response")
	}
	return okResult(reqID, parsed)
}

func (d *Dispatcher) browserUseEnabled(ctx context.Context) bool {
	if d.db == nil {
		return true
	}
	value, ok, err := d.db.Settings().GetRaw(ctx, "browser_use_enabled")
	return err == nil && (!ok || value != "false")
}

func (d *Dispatcher) registerBrowserUseRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/browser-use/status", func(w http.ResponseWriter, r *http.Request) {
		enabled := d.browserUseEnabled(r.Context())
		response := map[string]any{
			"enabled": enabled,
			"driver":  "unavailable",
			"tools":   browserToolNames(),
		}
		if enabled && d.browser != nil {
			raw, err := d.browser.CallBrowser(r.Context(), "browser.tabs", map[string]any{}, "internal-session:settings-status", "settings-status")
			if err == nil {
				var status map[string]any
				if json.Unmarshal(raw, &status) == nil {
					response["driver"] = status["driver"]
					response["driver_note"] = status["driver_note"]
				}
			} else {
				response["driver_note"] = "Desktop Browser broker is unavailable"
			}
		}
		writeHTTPJSON(w, http.StatusOK, response)
	})
	mux.HandleFunc("PUT /api/browser-use/status", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Enabled *bool `json:"enabled"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&input); err != nil || input.Enabled == nil || d.db == nil {
			writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "enabled boolean is required"})
			return
		}
		value := "true"
		if !*input.Enabled {
			value = "false"
		}
		if err := d.db.Settings().SetRaw(r.Context(), "browser_use_enabled", value); err != nil {
			writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to save Browser Use setting"})
			return
		}
		writeHTTPJSON(w, http.StatusOK, map[string]any{"enabled": *input.Enabled, "driver": "unavailable", "tools": browserToolNames()})
	})
}

func browserToolNames() []string {
	var names []string
	for _, tool := range AllCanonicalTools() {
		if strings.HasPrefix(tool.Name, "browser.") {
			names = append(names, tool.Name)
		}
	}
	return names
}
