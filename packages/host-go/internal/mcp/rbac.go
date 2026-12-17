package mcp

import (
	"context"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

var (
	adminOnlyMethods = map[string]bool{
		"task.create": true,
		"task.update": true,
	}

	userTaskMethods = map[string]bool{
		"task.list":                 true,
		"task.get":                  true,
		"task.create":               true,
		"task.update":               true,
		"session.assign_task":       true,
		"session.set_subtask_state": true,
	}
)

// IsAdminOnlyMethod reports whether method requires RoleAdmin (P2-1).
func IsAdminOnlyMethod(method string) bool {
	return adminOnlyMethods[method]
}

// InternalOnlyMethod reports whether method is forbidden to external_controller actors.
func InternalOnlyMethod(method string) bool {
	return strings.HasPrefix(method, "pa.") ||
		strings.HasPrefix(method, "im.") ||
		strings.HasPrefix(method, "browser.") ||
		strings.HasPrefix(method, "computer.") ||
		strings.HasPrefix(method, "schedule.")
}

// DefaultExternalAdminGrants returns all non-internal canonical methods (23 methods).
func DefaultExternalAdminGrants() []string {
	var out []string
	for _, t := range AllCanonicalTools() {
		if !InternalOnlyMethod(t.Name) {
			out = append(out, t.Name)
		}
	}
	return out
}

// DefaultExternalStandardGrants returns ExternalAdmin grants minus task.create/task.update (21 methods).
func DefaultExternalStandardGrants() []string {
	var out []string
	for _, m := range DefaultExternalAdminGrants() {
		if adminOnlyMethods[m] {
			continue
		}
		out = append(out, m)
	}
	return out
}

// DefaultInternalSessionGrants returns the default grants for ordinary internal
// sessions. PA connectors/channel methods, IM, private memory, and user-task methods are excluded.
func DefaultInternalSessionGrants() []string {
	var out []string
	for _, t := range AllCanonicalTools() {
		m := t.Name
		if strings.HasPrefix(m, "pa.connectors.") || strings.HasPrefix(m, "pa.channel.") || strings.HasPrefix(m, "im.") || m == "pa.memory.read" {
			continue
		}
		if userTaskMethods[m] {
			continue
		}
		out = append(out, m)
	}
	return out
}

// PABotToolGrants returns PA orchestration, IM, scoped session, workspace,
// bot coordination, job cancellation, and private memory grants, plus legacy
// channel methods when channelEpochReady is true.
func PABotToolGrants(channelEpochReady bool) []string {
	grants := []string{
		"pa.routes",
		"pa.progress",
		"pa.memory.read",
		"pa.memory.list",
		"pa.memory.write",
		"pa.bot.update",
		"pa.bots.list",
		"pa.job.cancel",
		"pa.delegate",
		"pa.status",
		"pa.connectors.list",
		"pa.connectors.create",
		"pa.connectors.rotate",
		"pa.connectors.revoke",
		"pa.deadline",
		"pa.finish",
		"pa.work",
		"pa.ask",
		"pa.search",
		"session.list",
		"session.get",
		"session.read",
		"session.update",
		"session.archive",
		"session.fork",
		"session.send",
		"session.stop",
		"queue.remove",
		"queue.clear",
		"queue.send_now",
		"workspace.list",
		"interaction.list",
		"interaction.respond",
		"schedule.preview",
		"schedule.create",
		"schedule.list",
		"schedule.get",
		"schedule.update",
		"schedule.pause",
		"schedule.resume",
		"schedule.run_now",
		"schedule.archive",
		"im.messages.send",
		"im.messages.read",
		"im.messages.search",
		"im.messages.manage",
		"im.conversations.list",
		"im.conversations.manage",
		"computer.status",
		"computer.screenshot",
		"computer.mouse",
		"computer.keyboard",
		"computer.windows",
		"computer.wait",
	}
	for _, tool := range AllCanonicalTools() {
		if strings.HasPrefix(tool.Name, "browser.") {
			grants = append(grants, tool.Name)
		}
	}
	if channelEpochReady {
		grants = append(grants,
			"pa.channel.read",
			"pa.channel.react",
			"pa.channel.reply",
			"pa.channel.post",
		)
	}
	return grants
}

// PAWorkerToolGrants returns the strictly narrowed 1-method PA Worker grant list.
func PAWorkerToolGrants() []string {
	return []string{"pa.progress"}
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// CanManageSession enforces the exact authority & isolation matrix from
// 02-proxy-mcp-im-contract.md Section 2.3 and prevents creator-kind collisions (P0-3, P1-2).
func CanManageSession(ctx context.Context, actor Actor, target storage.Session, paEngine *pa.Engine) bool {
	targetCreatorKind := derefStr(target.CreatedByActorKind)
	targetCreatorID := derefStr(target.CreatedByActorID)

	switch actor.Kind {
	case ActorExternalController:
		if actor.Role == RoleAdmin {
			return true
		}
		return targetCreatorKind == string(ActorExternalController) &&
			targetCreatorID == actor.ActorID && actor.ActorID != ""

	case ActorInternalSession:
		// Self-target invariant: an internal session can NEVER manage itself.
		if target.ID == actor.SessionID {
			return false
		}
		switch actor.Role {
		case RolePAWorker:
			return false
		case RolePABot:
			// PA bots may ONLY manage Worker sessions explicitly recorded in pa_assignments
			// AND visible from the caller's active conversation/credential origin so channel/thread
			// callers can NEVER inspect, stop, message, or answer interactions for DM workers (P0-3, P0-6).
			if paEngine == nil || actor.BotID == "" {
				return false
			}
			var callerOrigin *pa.TurnOrigin
			if actor.SearchScope == pa.SearchScopeChannel {
				callerOrigin = &pa.TurnOrigin{Scope: pa.SearchScopeChannel}
			} else if actor.SearchScope == pa.SearchScopeDM {
				callerOrigin = &pa.TurnOrigin{Scope: pa.SearchScopeDM}
			} else {
				return false
			}
			owns, err := paEngine.OwnsWorkerSessionForOrigin(ctx, actor.BotID, target.ID, callerOrigin)
			return err == nil && owns
		default:
			// Ordinary internal sessions MUST match BOTH kind=="internal_session" AND id==actor.SessionID,
			// preventing external_controller creator-id collisions (P0-3).
			return targetCreatorKind == string(ActorInternalSession) &&
				targetCreatorID == actor.SessionID && actor.SessionID != ""
		}
	default:
		return false
	}
}

// CanReadSession enforces origin-aware read isolation for session.list/get/read/wait so
// channel-scoped PA bot credentials (even if explicitly granted session.read) can NEVER
// disclose private primary-session DM history, queued DM text, or DM worker transcripts (P0-2 R6, P0-5 R5).
func CanReadSession(ctx context.Context, actor Actor, target storage.Session, paEngine *pa.Engine) bool {
	if actor.Kind == ActorInternalSession {
		switch actor.Role {
		case RolePAWorker:
			return false
		case RolePABot:
			if target.ID == actor.SessionID {
				// P0-2 (R6) & R7-P1-1: Channel-scoped credentials, active channel turns, AND idle bots
				// (zero running turns / unverified origin) MUST NEVER read private primary-session DM
				// history or queued DM messages! Require a positively verified LIVE running DM turn!
				if actor.SearchScope != pa.SearchScopeDM || paEngine == nil || actor.BotID == "" {
					return false
				}
				orig, hasRunning, err := paEngine.ActiveRunningTurnOrigin(ctx, actor.BotID)
				return err == nil && hasRunning && orig.Scope == pa.SearchScopeDM
			}
			// Any other session (including PA workers) requires strict origin-aware ownership!
			return CanManageSession(ctx, actor, target, paEngine)
		}
	}
	return true
}
