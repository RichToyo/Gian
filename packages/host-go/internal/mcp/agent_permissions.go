package mcp

import (
	"context"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// Resolve from the live session on every authorization. A bot's pending
// agent change and a delegating bot's identity must never select the policy.
func (d *Dispatcher) agentOptOuts(ctx context.Context, a Actor) (map[string]bool, string) {
	if a.Kind != ActorInternalSession || a.SessionID == "" {
		return nil, "non_internal_session"
	}
	if !validPAScope(a.SearchScope) && (a.SearchScope != "" || a.Role == RolePABot || a.Role == RolePAWorker) {
		return nil, "external_group_denied"
	}
	if a.Role == RolePAWorker {
		if external, err := pa.ExternalGroupWorker(ctx, d.db, a.SessionID); err != nil || external {
			return nil, "external_group_denied"
		}
	}
	if a.Role == RolePABot {
		var bound bool
		err := d.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_bots
            WHERE id=? AND session_id=? AND deleted_at IS NULL)`, a.BotID, a.SessionID).Scan(&bound)
		if err != nil || !bound {
			return nil, "bot_binding_unverified"
		}
	}
	excluded, err := d.db.SessionMCPOptOuts(ctx, a.SessionID)
	if err != nil {
		return nil, "agent_permissions_unavailable"
	}
	return excluded, ""
}

// Check stale PA calls before the dispatcher can reject a method as
// dedicated-only. That routing error would bypass the tool-access audit.
func (s *Server) deniedAgentCall(ctx context.Context, a Actor, reqID, name string, args map[string]any) *ToolResult {
	if a.Role == RolePABot && name == botCall {
		method, _ := args["method"].(string)
		switch {
		case isBrowserMethod(method):
			if _, ok := LookupTool(method); ok {
				return s.dispatcher.checkBrowserAccess(ctx, a, reqID, method)
			}
		case strings.HasPrefix(method, "cua_") && slices.Contains(cuaAllowed, strings.TrimPrefix(method, "cua_")):
			excluded, reason := s.dispatcher.agentOptOuts(ctx, a)
			if reason == "" && excluded[sqlite.MCPComputer] {
				s.dispatcher.logToolAccessAudit(ctx, a, method, "denied", "agent_cua_opt_out")
				denied := errResult(reqID, ErrCodePermissionDenied, errAgentCUAOptOut.Error())
				return &denied
			}
		}
	}
	return s.deniedStdioCall(ctx, a, reqID, name, args)
}

// Filter the grants before building both canonical tools and dispatcher
// signatures. Native CUA and stdio tools have their own discovery gates.
func (d *Dispatcher) visibleGrants(ctx context.Context, a Actor) []string {
	if !slices.ContainsFunc(a.Grants, isBrowserMethod) {
		return a.Grants
	}
	excluded, reason := d.agentOptOuts(ctx, a)
	if reason == "" && !excluded[sqlite.MCPBrowser] && d.browserUseEnabled(ctx) {
		return a.Grants
	}
	return slices.DeleteFunc(slices.Clone(a.Grants), isBrowserMethod)
}

func isBrowserMethod(method string) bool { return strings.HasPrefix(method, "browser.") }

// Clamp stored grants again on authentication, including credentials issued
// before a session became a Worker. Never add a capability to a narrow token.
func workerGrants(grants []string) []string {
	allowed := append(PAWorkerToolGrants(), cuaGrant, stdioGrant)
	return slices.DeleteFunc(allowed, func(g string) bool { return !slices.Contains(grants, g) })
}
