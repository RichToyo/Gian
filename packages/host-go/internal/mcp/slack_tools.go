package mcp

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync/atomic"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
)

type slackBinding = atomic.Pointer[slackbridge.Manager]

// SetSlackBridge attaches the local bridge after IM startup.
func (d *Dispatcher) SetSlackBridge(manager *slackbridge.Manager) {
	d.slack.Store(manager)
}

// Run before schema validation and ledger lookup: a replay needs the same
// authority as the original invocation, even on a reused PA session.
func (d *Dispatcher) checkSlackAccess(ctx context.Context, a Actor, reqID, key string) *ToolResult {
	if slackbridge.SanitizeString(key) != key || slackbridge.SanitizeString(reqID) != reqID {
		result := errResult("", ErrCodeInvalidArgument, "non-secret request identifiers required")
		return &result
	}
	denied := errResult(reqID, ErrCodePermissionDenied, "Slack onboarding requires a live owner DM")
	if a.Kind != ActorInternalSession || a.Role != RolePABot || a.SearchScope != pa.SearchScopeDM || a.BotID == "" || d.pa == nil {
		return &denied
	}
	origin, live, err := d.pa.VerifiedActiveOrigin(ctx, a.BotID)
	if err != nil || !live || origin.Scope != pa.SearchScopeDM || origin.TurnID == "" {
		return &denied
	}
	var owner int
	err = d.db.Reader().QueryRowContext(ctx, `SELECT 1 FROM turns t JOIN pa_bots b ON b.session_id=t.session_id
 WHERE t.id=? AND t.session_id=? AND b.id=? AND b.deleted_at IS NULL AND t.status='running'
 AND t.trigger_kind='dm' AND json_extract(t.config_json,'$.owner_dm_turn_id')=t.id`, origin.TurnID, a.SessionID, a.BotID).Scan(&owner)
	if err != nil || owner != 1 {
		return &denied
	}
	return nil
}

func (d *Dispatcher) execSlack(ctx context.Context, a Actor, reqID, method string, p map[string]any) ToolResult {
	bridge := d.slack.Load()
	if bridge == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "local Slack Bridge unavailable")
	}
	botID, appID := strParam(p, "bot_id"), strParam(p, "app_id")
	if method != "slack.bot.configure" {
		report, err := bridge.OnboardApp(ctx, strings.TrimPrefix(method, "slack.app."), botID, appID)
		if err != nil {
			return slackFailure(reqID, err)
		}
		return okResult(reqID, report)
	}
	req := slackbridge.ConfigureRequest{BotID: botID, AppID: appID, EnableBridge: boolParam(p, "enable_bridge"), ChannelIDs: strSliceParam(p, "channel_ids")}
	general, oauth := strParam(p, "general_tab_id"), strParam(p, "oauth_tab_id")
	if general != "" || oauth != "" {
		if general == "" || oauth == "" || general == oauth || !slackAppID.MatchString(appID) {
			return errResult(reqID, ErrCodeInvalidArgument, "expected two distinct Slack tabs and a valid app ID")
		}
		if !a.HasGrant("browser.evaluate") {
			return errResult(reqID, ErrCodePermissionDenied, "Browser Use grant required")
		}
		req.AppToken = d.privateSlackHandoff(ctx, a, reqID, appID, general, "general", "xapp")
		req.BotToken = d.privateSlackHandoff(ctx, a, reqID, appID, oauth, "oauth", "xoxb")
		if req.AppToken == "" || req.BotToken == "" {
			return errResult(reqID, ErrCodeExecutorNotReady, "private Slack handoff unavailable; verify Browser Use and both app pages or use Slack Bridge settings")
		}
		if denied := d.checkSlackAccess(ctx, a, reqID, ""); denied != nil {
			return *denied
		}
	}
	report, err := bridge.ConfigureBot(ctx, req)
	if err != nil {
		return slackFailure(reqID, err)
	}
	return okResult(reqID, report)
}

var slackAppID = regexp.MustCompile(`^A[A-Z0-9_]{2,31}$`)

// Consume only a single visible value on the owner's exact app page. Check
// location inside the evaluation so navigation cannot race a URL precheck.
// Use the normal browser permissions but never forward its result or errors.
func (d *Dispatcher) privateSlackHandoff(ctx context.Context, a Actor, reqID, id, tab, page, kind string) string {
	expression := fmt.Sprintf(`(() => {
 if (location.href !== "https://api.slack.com/apps/%s/%s") return null;
 const values = new Set();
 for (const el of document.querySelectorAll('input, textarea, code, pre, [role="textbox"]')) {
   if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible' || el.type === 'password') continue;
   const value = (el.value || el.innerText || '').trim();
   if (/^%s-[A-Za-z0-9._-]+$/.test(value)) values.add(value);
 }
 return values.size === 1 ? [...values][0] : null;
})()`, id, page, kind)
	res := d.execBrowser(ctx, a, reqID, "browser.evaluate", map[string]any{"tab_id": tab, "expression": expression})
	if !res.OK {
		return ""
	}
	data, _ := res.Data.(map[string]any)
	if data["tab_id"] != tab {
		return ""
	}
	value, _ := data["value"].(string)
	return value
}

func slackFailure(reqID string, err error) ToolResult {
	var invalid *slackbridge.ValidationError
	if errors.As(err, &invalid) {
		return errResult(reqID, ErrCodeInvalidArgument, slackbridge.SanitizeError(err))
	}
	return errResult(reqID, ErrCodeInternalError, "Slack onboarding failed: "+slackbridge.ClassifyErrorCode(err))
}
