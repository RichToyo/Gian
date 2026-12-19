package mcp

import (
	"context"
	"fmt"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func (d *Dispatcher) verifyBotMessageMembership(ctx context.Context, botID, messageID string) error {
	if verifier, ok := d.im.(IMVerifier); ok && verifier != nil {
		return verifier.VerifyBotMessageMembership(ctx, botID, messageID)
	}
	var conversationID string
	if err := d.db.Reader().QueryRowContext(ctx, `SELECT conversation_id FROM im_messages WHERE id = ?`, messageID).Scan(&conversationID); err != nil {
		return fmt.Errorf("message %q not found", messageID)
	}
	return d.verifyBotChannelMembership(ctx, botID, conversationID)
}

// SetIMRuntime attaches the unified IM runtime after the IM service is initialized.
func (d *Dispatcher) SetIMRuntime(runtime IMRuntime) {
	d.im = runtime
}

func (d *Dispatcher) execIM(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	if d.pa == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "PA engine is not configured")
	}
	if d.im == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "IM runtime is not configured")
	}
	if actor.Kind != ActorInternalSession || actor.Role != RolePABot {
		return errResult(reqID, ErrCodePermissionDenied, "im.* methods require a PA bot session")
	}
	botID := actor.BotID
	if botID == "" && actor.SessionID != "" {
		if bot, err := d.pa.GetBotBySessionID(ctx, actor.SessionID); err == nil {
			botID = bot.ID
		}
	}
	if botID == "" {
		return errResult(reqID, ErrCodePermissionDenied, "caller session is not bound to an active PA bot")
	}
	liveOrigin, running, err := d.pa.ActiveRunningTurnOrigin(ctx, botID)
	if err != nil || !running {
		return errResult(reqID, ErrCodePermissionDenied, fmt.Sprintf("%s requires a live running PA turn", method))
	}
	if actor.SearchScope != liveOrigin.Scope {
		return errResult(reqID, ErrCodePermissionDenied, "credential scope does not match the active PA turn")
	}
	if liveOrigin.Scope != pa.SearchScopeDM && liveOrigin.Scope != pa.SearchScopeChannel {
		return errResult(reqID, ErrCodePermissionDenied, "active PA turn has an invalid IM scope")
	}
	if liveOrigin.Scope == pa.SearchScopeChannel {
		if !d.pa.IsChannelEpochReady(ctx, botID) || liveOrigin.ChannelID == "" || liveOrigin.Epoch == "" {
			return errResult(reqID, ErrCodePermissionDenied, "active channel turn is not ready for IM access")
		}
		if err := d.verifyBotChannelMembership(ctx, botID, liveOrigin.ChannelID); err != nil {
			return errResult(reqID, ErrCodePermissionDenied, err.Error())
		}
		conversationID := strings.TrimSpace(strParam(params, "conversation_id"))
		if conversationID != "" && conversationID != liveOrigin.ChannelID {
			return errResult(reqID, ErrCodePermissionDenied, "channel turns cannot access a different conversation")
		}
		scoped := make(map[string]any, len(params)+1)
		for key, value := range params {
			scoped[key] = value
		}
		params = scoped
		if strings.HasPrefix(method, "im.messages.") && conversationID == "" {
			params["conversation_id"] = liveOrigin.ChannelID
		}
		if method == "im.conversations.list" {
			if strParam(params, "kind") == "dm" {
				return errResult(reqID, ErrCodePermissionDenied, "channel turns cannot list DMs")
			}
			params["conversation_id"] = liveOrigin.ChannelID
		}
		if method == "im.conversations.manage" && strParam(params, "action") == "open_dm" {
			return errResult(reqID, ErrCodePermissionDenied, "channel turns cannot open or access DMs")
		}
	}
	out, err := d.im.CallIM(ctx, botID, liveOrigin.TurnID, method, params)
	if err != nil {
		return mapPAError(reqID, err)
	}
	return okResult(reqID, out)
}
