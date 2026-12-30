package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func (d *Dispatcher) checkBrowserAccess(ctx context.Context, actor Actor, reqID, method string) *ToolResult {
	excluded, reason := d.agentOptOuts(ctx, actor)
	if reason == "" && excluded[sqlite.MCPBrowser] {
		reason = "agent_browser_opt_out"
	}
	if reason == "" && actor.Role == RolePABot && d.pa != nil {
		origin, err := d.pa.ActiveTurnOriginChecked(ctx, actor.BotID)
		if err != nil || !validPAScope(origin.Scope) {
			reason = "external_group_denied"
		}
	}
	if reason == "" {
		return nil
	}
	d.logToolAccessAudit(ctx, actor, method, "denied", reason)
	denied := errResult(reqID, ErrCodePermissionDenied, "Browser Use denied: "+reason)
	return &denied
}

func (d *Dispatcher) execBrowser(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	if denied := d.checkBrowserAccess(ctx, actor, reqID, method); denied != nil {
		return *denied
	}
	deny := func(code, msg, reason string) ToolResult {
		d.logToolAccessAudit(ctx, actor, method, "denied", reason)
		return errResult(reqID, code, msg)
	}
	if !d.browserUseEnabled(ctx) {
		return deny(ErrCodeExecutorNotReady, "Browser Use is disabled", "browser_use_disabled")
	}
	if d.browser == nil {
		return deny(ErrCodeExecutorNotReady, "desktop browser broker is not available", "browser_unavailable")
	}
	raw, err := d.browser.CallBrowser(ctx, method, params, "internal-session:"+actor.SessionID, actor.SessionID)
	if err != nil {
		if errors.Is(err, desktop.ErrBrokerUnavailable) {
			return deny(ErrCodeExecutorNotReady, "desktop browser broker is not available", "browser_unavailable")
		}
		var bErr *desktop.BrokerError
		if errors.As(err, &bErr) {
			outcome := "error"
			if bErr.Code == ErrCodePermissionDenied {
				outcome = "denied"
			}
			d.logToolAccessAudit(ctx, actor, method, outcome, "broker_"+strings.ToLower(strings.TrimSpace(bErr.Code)))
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
		d.logToolAccessAudit(ctx, actor, method, "error", "broker_call_failed")
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	if method == "browser.evaluate" && len(raw) > MaxBrowserEvalRespSize {
		d.logToolAccessAudit(ctx, actor, method, "denied", "eval_response_too_large")
		return errResult(reqID, ErrCodeInvalidArgument, "browser.evaluate response exceeds 256 KiB")
	}
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		d.logToolAccessAudit(ctx, actor, method, "error", "invalid_broker_response")
		return errResult(reqID, ErrCodeInternalError, "invalid browser broker JSON response")
	}
	d.logToolAccessAudit(ctx, actor, method, "allowed", "")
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
