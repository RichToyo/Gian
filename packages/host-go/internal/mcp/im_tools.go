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
	if actor.SearchScope != pa.SearchScopeDM && actor.SearchScope != pa.SearchScopeChannel {
		return errResult(reqID, ErrCodePermissionDenied, "caller credential has an invalid IM scope")
	}
	if liveOrigin.Scope != pa.SearchScopeDM && liveOrigin.Scope != pa.SearchScopeChannel {
		return errResult(reqID, ErrCodePermissionDenied, "active PA turn has an invalid IM scope")
	}
	// Channel turns share the same cross-channel and DM IM access as DM turns.
	// Only default omitted conversation_id on send/read to the triggering channel
	// for ergonomic replies while explicit conversation_id targets any conversation
	// the bot belongs to (including other channels and DMs).
	if liveOrigin.Scope == pa.SearchScopeChannel && liveOrigin.ChannelID != "" {
		conversationID := strings.TrimSpace(strParam(params, "conversation_id"))
		if (method == "im.messages.send" || method == "im.messages.read") && conversationID == "" {
			scoped := make(map[string]any, len(params)+1)
			for key, value := range params {
				scoped[key] = value
			}
			scoped["conversation_id"] = liveOrigin.ChannelID
			params = scoped
		}
	}
	if method == "im.messages.manage" && strings.TrimSpace(strParam(params, "action")) == "react" {
		if rawEmoji, ok := params["emoji"].(string); ok {
			normalized := normalizeReactionEmoji(rawEmoji)
			if normalized != rawEmoji {
				cloned := make(map[string]any, len(params))
				for key, value := range params {
					cloned[key] = value
				}
				cloned["emoji"] = normalized
				params = cloned
			}
		}
	}
	out, err := d.im.CallIM(ctx, botID, liveOrigin.TurnID, method, params)
	if err != nil {
		return mapPAError(reqID, err)
	}
	if method == "im.messages.send" {
		d.recordOutboundIMReply(ctx, liveOrigin.TurnID, actor.SessionID, botID, out)
	}
	return okResult(reqID, out)
}

var mcpReactionShortcodeToEmoji = map[string]string{
	"+1":                  "👍",
	"thumbsup":            "👍",
	"thumbs_up":           "👍",
	"-1":                  "👎",
	"thumbsdown":          "👎",
	"thumbs_down":         "👎",
	"white_check_mark":    "✅",
	"heavy_check_mark":    "✅",
	"x":                   "❌",
	"eyes":                "👀",
	"pray":                "🙏",
	"tada":                "🎉",
	"heart":               "❤️",
	"joy":                 "😂",
	"rocket":              "🚀",
	"double_vertical_bar": "⏸️",
	"repeat":              "🔁",
	"question":            "❓",
	"fire":                "🔥",
}

func normalizeReactionEmoji(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	uncolon := strings.Trim(trimmed, ":")
	if idx := strings.Index(uncolon, "::"); idx > 0 {
		uncolon = uncolon[:idx]
	}
	if canonical, ok := mcpReactionShortcodeToEmoji[strings.ToLower(uncolon)]; ok {
		return canonical
	}
	stripped := strings.ReplaceAll(trimmed, "\ufe0f", "")
	switch stripped {
	case "❤":
		return "❤️"
	case "⏸":
		return "⏸️"
	case "👍", "👎":
		return stripped
	}
	return trimmed
}

// ownerConversation is only for tools requiring owner authority. Keep the
// verified channel origin for reply routing, membership checks and auditing.
func (d *Dispatcher) ownerConversation(ctx context.Context, a Actor, origin pa.TurnOrigin) bool {
	var trigger string
	err := d.db.Reader().QueryRowContext(ctx, `
		SELECT COALESCE(t.trigger_msg_id, '') FROM turns t JOIN pa_bots b ON b.session_id = t.session_id
		WHERE t.id = ? AND t.session_id = ? AND b.id = ? AND b.deleted_at IS NULL AND t.status = 'running'
		AND ((? = 'dm' AND t.trigger_kind = 'dm' AND json_extract(t.config_json, '$.owner_dm_turn_id') = t.id)
		  OR (? = 'channel' AND t.trigger_kind = 'channel'))
	`, origin.TurnID, a.SessionID, a.BotID, origin.Scope, origin.Scope).Scan(&trigger)
	if err != nil {
		return false
	}
	if origin.Scope == pa.SearchScopeDM {
		return true
	}
	if trigger == "" || origin.ChannelID == "" {
		return false
	}
	verifier, ok := d.im.(interface {
		IsOwnerSoloChannel(context.Context, string, string, string) bool
	})
	return ok && verifier.IsOwnerSoloChannel(ctx, a.BotID, origin.ChannelID, trigger)
}
