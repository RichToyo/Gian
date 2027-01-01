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

func validActorRole(kind ActorKind, role ActorRole) bool {
	switch role {
	case RoleAdmin, RoleStandard:
		return kind == ActorInternalSession || kind == ActorExternalController
	case RolePABot, RolePAWorker:
		return kind == ActorInternalSession
	default:
		return false
	}
}

// IsAdminOnlyMethod reports whether method requires RoleAdmin (P2-1).
func IsAdminOnlyMethod(method string) bool {
	return adminOnlyMethods[method]
}

// InternalOnlyMethod reports whether method is forbidden to external_controller actors.
func InternalOnlyMethod(method string) bool {
	return strings.HasPrefix(method, "pa.") ||
		strings.HasPrefix(method, "slack.") ||
		strings.HasPrefix(method, "im.") ||
		strings.HasPrefix(method, "browser.") ||
		strings.HasPrefix(method, "cua_") ||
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
		if strings.HasPrefix(m, "slack.") {
			continue
		}
		if strings.HasPrefix(m, "pa.connectors.") || strings.HasPrefix(m, "pa.channel.") || strings.HasPrefix(m, "im.") || m == "pa.memory.read" || strings.HasPrefix(m, "pa.memory.claims.") {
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
		"pa.memory.claims.record",
		"pa.memory.claims.search",
		"pa.memory.claims.forget",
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
	}
	for _, tool := range AllCanonicalTools() {
		if strings.HasPrefix(tool.Name, "browser.") || strings.HasPrefix(tool.Name, "slack.") {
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

// PAWorkerToolGrants returns the canonical grant list for delegated PA Workers:
// pa.progress plus browser.* (cua_* and stdio_* are attached at
// credential resolution time). No other PA, session, interaction, IM, or
// schedule methods are ever granted to Workers.
func PAWorkerToolGrants() []string {
	grants := []string{"pa.progress"}
	for _, tool := range AllCanonicalTools() {
		if strings.HasPrefix(tool.Name, "browser.") {
			grants = append(grants, tool.Name)
		}
	}
	return grants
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
	if !validActorRole(actor.Kind, actor.Role) {
		return false
	}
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
			// PA bots may manage Worker sessions explicitly recorded in pa_assignments
			// for their own bot across both DM and channel turns, while cross-bot
			// isolation and fail-closed origin checks remain strictly enforced.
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

// CanUpdateSession authorizes session.update calls. In addition to normal
// session management authority, PA bots may update their own primary/bot
// sessions and Workers they delegated (model, effort, name, config), while
// another bot's sessions and unrelated owner sessions remain strictly denied.
func CanUpdateSession(ctx context.Context, actor Actor, target storage.Session, paEngine *pa.Engine) bool {
	if actor.Kind == ActorInternalSession && actor.Role == RolePABot {
		if paEngine == nil || actor.BotID == "" {
			return false
		}
		if actor.SearchScope != pa.SearchScopeDM && actor.SearchScope != pa.SearchScopeChannel {
			return false
		}
		isOwnBotSession := target.ID == actor.SessionID ||
			((target.SessionType == "manager" || target.SessionType == "pa_bot") &&
				derefStr(target.CreatedByActorID) == "bot:"+actor.BotID)
		if isOwnBotSession {
			_, err := paEngine.ActiveTurnOriginChecked(ctx, actor.BotID)
			return err == nil
		}
		return CanManageSession(ctx, actor, target, paEngine)
	}
	return CanManageSession(ctx, actor, target, paEngine)
}

// CanReadSession enforces bot-isolated read access for session.list/get/read/wait.
// PA bots in both DM and channel turns may read their own primary session (when a
// live turn is verified) and any Worker session they delegated, while another bot's
// sessions and unrelated owner sessions remain strictly denied.
func CanReadSession(ctx context.Context, actor Actor, target storage.Session, paEngine *pa.Engine) bool {
	if !validActorRole(actor.Kind, actor.Role) {
		return false
	}
	if actor.Kind == ActorInternalSession {
		switch actor.Role {
		case RolePAWorker:
			return false
		case RolePABot:
			if target.ID == actor.SessionID {
				// Require a valid PA scope and a positively verified LIVE running turn
				// (DM or channel) so idle/unverified/corrupt origins still fail closed.
				if (actor.SearchScope != pa.SearchScopeDM && actor.SearchScope != pa.SearchScopeChannel) || paEngine == nil || actor.BotID == "" {
					return false
				}
				orig, hasRunning, err := paEngine.ActiveRunningTurnOrigin(ctx, actor.BotID)
				return err == nil && hasRunning && (orig.Scope == pa.SearchScopeDM || orig.Scope == pa.SearchScopeChannel)
			}
			// Any other session (including PA workers) requires strict bot ownership.
			return CanManageSession(ctx, actor, target, paEngine)
		}
	}
	return true
}
