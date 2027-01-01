package mcp

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pamemory"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const maxBotAvatarBytes = 5 * 1024 * 1024

type SessionForkRequest struct {
	SessionID string
	Name      string
	TurnID    string
}

type SessionForkResult struct {
	Session storage.Session
	Origin  map[string]any
}

type SessionForkRuntime interface {
	ForkSession(ctx context.Context, req SessionForkRequest) (SessionForkResult, error)
}

func (d *Dispatcher) execPAExpansion(ctx context.Context, actor Actor, reqID, method string, params map[string]any, botID string, origin pa.TurnOrigin) (ToolResult, bool) {
	switch method {
	case "pa.bot.update":
		if actor.Role != RolePABot || !validPAScope(actor.SearchScope) || !validPAScope(origin.Scope) {
			return errResult(reqID, ErrCodePermissionDenied, "pa.bot.update requires a PA bot session with a valid dispatch scope"), true
		}
		targetID := strParam(params, "bot_id")
		if targetID == "" {
			targetID = botID
		}
		if targetID != botID {
			return errResult(reqID, ErrCodePermissionDenied, "PA bots can only update their own bot settings"), true
		}
		return d.updatePABot(ctx, reqID, targetID, params), true
	case "pa.bots.list":
		return d.listPABots(ctx, reqID), true
	case "pa.connectors.create":
		return d.createLifecycleConnector(ctx, reqID, botID, params), true
	case "pa.deadline":
		return d.createLifecycleDeadline(ctx, reqID, botID, params, origin), true
	case "pa.job.cancel":
		jobID := strParam(params, "job_id")
		var ownerID string
		err := d.db.Reader().QueryRowContext(ctx, `SELECT bot_id FROM pa_jobs WHERE id = ?`, jobID).Scan(&ownerID)
		if errors.Is(err, sql.ErrNoRows) {
			return errResult(reqID, ErrCodeNotFound, "job not found"), true
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error()), true
		}
		if ownerID != botID {
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot cancel another bot's job"), true
		}
		var job pa.Job
		var stopErrors []string
		if stale, _ := params["stale_only"].(bool); stale {
			job, stopErrors, err = d.pa.CancelStaleJob(ctx, jobID)
		} else {
			job, stopErrors, err = d.pa.CancelJob(ctx, jobID)
		}
		if err != nil {
			return mapPAError(reqID, err), true
		}
		return okResult(reqID, map[string]any{"job": job, "stop_errors": stopErrors}), true
	case "pa.memory.list":
		if !d.verifiedPABotTurn(ctx, actor, botID, origin) {
			return errResult(reqID, ErrCodePermissionDenied, "pa.memory.list requires a verified active PA bot turn"), true
		}
		entries, err := d.pa.ListBotMemory(ctx, botID)
		if err != nil {
			return mapPAError(reqID, err), true
		}
		return okResult(reqID, map[string]any{"files": entries}), true
	case "pa.memory.write":
		if !d.verifiedPABotTurn(ctx, actor, botID, origin) {
			return errResult(reqID, ErrCodePermissionDenied, "pa.memory.write requires a verified active PA bot turn"), true
		}
		mode := strParam(params, "mode")
		if mode == "" {
			mode = "overwrite"
		}
		written, err := d.pa.WriteBotMemoryMode(ctx, botID, strParam(params, "path"), strParam(params, "content"), mode)
		if err != nil {
			return mapPAError(reqID, err), true
		}
		return okResult(reqID, map[string]any{"path": written, "mode": mode}), true
	case "pa.memory.claims.record":
		if !d.verifiedPABotTurn(ctx, actor, botID, origin) {
			return errResult(reqID, ErrCodePermissionDenied, "pa.memory.claims.record requires a verified active PA bot turn"), true
		}
		return d.execMemoryClaimRecord(ctx, actor, reqID, botID, params), true
	case "pa.memory.claims.search":
		if !d.verifiedPABotTurn(ctx, actor, botID, origin) {
			return errResult(reqID, ErrCodePermissionDenied, "pa.memory.claims.search requires a verified active PA bot turn"), true
		}
		return d.execMemoryClaimSearch(ctx, reqID, botID, params), true
	case "pa.memory.claims.forget":
		if !d.verifiedPABotTurn(ctx, actor, botID, origin) {
			return errResult(reqID, ErrCodePermissionDenied, "pa.memory.claims.forget requires a verified active PA bot turn"), true
		}
		return d.execMemoryClaimForget(ctx, reqID, botID, params), true
	default:
		return ToolResult{}, false
	}
}

func (d *Dispatcher) memoryClaimsStore() *pamemory.Store {
	return pamemory.NewStore(d.db, pamemory.WithClock(d.clock), pamemory.WithLogger(d.logger), pamemory.WithBus(d.bus))
}

func (d *Dispatcher) execMemoryClaimRecord(ctx context.Context, actor Actor, reqID, botID string, params map[string]any) ToolResult {
	in := pamemory.RecordClaimInput{
		BotID:             botID,
		Subject:           strParam(params, "subject"),
		Scope:             strParam(params, "scope"),
		Kind:              pamemory.ClaimKind(strParam(params, "kind")),
		Content:           strParam(params, "content"),
		EffectiveAt:       strParam(params, "effective_at"),
		KnownAt:           strParam(params, "known_at"),
		SupersedesClaimID: strParam(params, "supersedes_claim_id"),
		SourceMsgID:       strParam(params, "source_msg_id"),
		SourceSessionID:   strParam(params, "source_session_id"),
		SourcePath:        strParam(params, "source_path"),
	}
	if in.SourceSessionID == "" && actor.SessionID != "" {
		in.SourceSessionID = actor.SessionID
	}
	if rawConf, ok := params["confidence"]; ok && rawConf != nil {
		switch v := rawConf.(type) {
		case float64:
			c := v
			in.Confidence = &c
		case int:
			c := float64(v)
			in.Confidence = &c
		case int64:
			c := float64(v)
			in.Confidence = &c
		default:
			return errResult(reqID, ErrCodeInvalidArgument, "confidence must be a number between 0 and 1")
		}
	}
	res, err := d.memoryClaimsStore().RecordClaim(ctx, in)
	if err != nil {
		return mapPAMemoryError(reqID, err)
	}
	return okResult(reqID, res)
}

func (d *Dispatcher) execMemoryClaimSearch(ctx context.Context, reqID, botID string, params map[string]any) ToolResult {
	includeHistory, _ := params["include_history"].(bool)
	res, err := d.memoryClaimsStore().SearchClaims(ctx, pamemory.SearchClaimsInput{
		BotID:          botID,
		Query:          strParam(params, "query"),
		Scope:          strParam(params, "scope"),
		Kind:           pamemory.ClaimKind(strParam(params, "kind")),
		Subject:        strParam(params, "subject"),
		Limit:          intParam(params, "limit", 0),
		IncludeHistory: includeHistory,
		Cursor:         strParam(params, "cursor"),
	})
	if err != nil {
		return mapPAMemoryError(reqID, err)
	}
	return okResult(reqID, res)
}

func (d *Dispatcher) execMemoryClaimForget(ctx context.Context, reqID, botID string, params map[string]any) ToolResult {
	res, err := d.memoryClaimsStore().ForgetClaimChain(ctx, pamemory.ForgetClaimInput{
		BotID:   botID,
		ClaimID: strParam(params, "claim_id"),
		Subject: strParam(params, "subject"),
		Scope:   strParam(params, "scope"),
	})
	if err != nil {
		return mapPAMemoryError(reqID, err)
	}
	return okResult(reqID, res)
}

func mapPAMemoryError(reqID string, err error) ToolResult {
	switch {
	case errors.Is(err, pamemory.ErrInvalidArgument):
		return errResult(reqID, ErrCodeInvalidArgument, err.Error())
	case errors.Is(err, pamemory.ErrNotFound):
		return errResult(reqID, ErrCodeNotFound, err.Error())
	case errors.Is(err, pamemory.ErrConflict):
		return errResult(reqID, ErrCodeConflict, err.Error())
	case errors.Is(err, pamemory.ErrPermissionDenied):
		return errResult(reqID, ErrCodePermissionDenied, err.Error())
	default:
		return errResult(reqID, ErrCodeInternalError, "memory claims operation failed")
	}
}

func validPAScope(scope pa.SearchScope) bool {
	return scope == pa.SearchScopeDM || scope == pa.SearchScopeChannel
}

func (d *Dispatcher) verifiedPABotTurn(ctx context.Context, actor Actor, botID string, origin pa.TurnOrigin) bool {
	if actor.Role != RolePABot || !validPAScope(actor.SearchScope) || !validPAScope(origin.Scope) {
		return false
	}
	verifiedOrigin, verified, err := d.pa.VerifiedSessionTurnOrigin(ctx, botID, actor.SessionID)
	return err == nil && verified && validPAScope(verifiedOrigin.Scope)
}

func (d *Dispatcher) updatePABot(ctx context.Context, reqID, botID string, params map[string]any) ToolResult {
	req := pa.UpdateBotRequest{}
	if value, ok := params["name"]; ok {
		v := value.(string)
		req.Name = &v
	}
	if value, ok := params["instructions"]; ok {
		v := value.(string)
		req.Instructions = &v
	}
	if value, ok := params["workspace_id"]; ok {
		v := value.(string)
		req.WorkspaceID = &v
	}
	if value, ok := params["allow_external_channels"]; ok {
		v := value.(bool)
		req.AllowExternalChannels = &v
	}
	if value, ok := params["paused"]; ok {
		v := value.(bool)
		req.Paused = &v
	}

	avatarPath := strParam(params, "avatar_path")
	lookValue, hasLook := params["look"]
	if avatarPath != "" && hasLook {
		return errResult(reqID, ErrCodeInvalidArgument, "look and avatar_path are mutually exclusive")
	}
	if hasLook {
		lookMap, ok := lookValue.(map[string]any)
		if !ok {
			return errResult(reqID, ErrCodeInvalidArgument, "look must be an object")
		}
		look := &pa.BotLook{
			Kind:   stringMapValue(lookMap, "kind"),
			Letter: stringMapValue(lookMap, "letter"),
			Color:  stringMapValue(lookMap, "color"),
		}
		look.DataURL = stringMapValue(lookMap, "dataUrl")
		if look.DataURL == "" {
			look.DataURL = stringMapValue(lookMap, "image")
		}
		req.Look = look
	}
	if avatarPath != "" {
		look, err := lookFromAvatarFile(avatarPath)
		if err != nil {
			return errResult(reqID, ErrCodeInvalidArgument, err.Error())
		}
		req.Look = look
	}

	updated, err := d.pa.UpdateBot(ctx, botID, req)
	if err != nil {
		return mapPAError(reqID, err)
	}
	if visibility, ok := params["dm_visibility"]; ok {
		if err := d.updateBotDMVisibility(ctx, updated, visibility.(string)); err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
	}
	return okResult(reqID, map[string]any{"bot": updated})
}

func stringMapValue(values map[string]any, key string) string {
	value, _ := values[key].(string)
	return value
}

func lookFromAvatarFile(filePath string) (*pa.BotLook, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, fmt.Errorf("open avatar: %w", err)
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat avatar: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("avatar must be a regular file")
	}
	if info.Size() > maxBotAvatarBytes {
		return nil, fmt.Errorf("avatar exceeds %d bytes", maxBotAvatarBytes)
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBotAvatarBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read avatar: %w", err)
	}
	if len(raw) > maxBotAvatarBytes {
		return nil, fmt.Errorf("avatar exceeds %d bytes", maxBotAvatarBytes)
	}
	mime := imageMIME(raw)
	if mime == "" {
		return nil, fmt.Errorf("avatar must be a PNG, JPEG, WebP, or GIF image")
	}
	return &pa.BotLook{
		Kind:    "image",
		DataURL: "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw),
	}, nil
}

func imageMIME(raw []byte) string {
	switch {
	case len(raw) >= 8 && string(raw[:8]) == "\x89PNG\r\n\x1a\n":
		return "image/png"
	case len(raw) >= 3 && raw[0] == 0xff && raw[1] == 0xd8 && raw[2] == 0xff:
		return "image/jpeg"
	case len(raw) >= 12 && string(raw[:4]) == "RIFF" && string(raw[8:12]) == "WEBP":
		return "image/webp"
	case len(raw) >= 6 && (string(raw[:6]) == "GIF87a" || string(raw[:6]) == "GIF89a"):
		return "image/gif"
	default:
		return ""
	}
}

func (d *Dispatcher) updateBotDMVisibility(ctx context.Context, bot pa.Bot, visibility string) error {
	memberID := bot.IMMemberID
	if memberID == "" {
		memberID = "bot_" + bot.ID
	}
	d.writeMu.Lock()
	defer d.writeMu.Unlock()
	tx, err := d.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO im_members (id, kind, handle, display_name, is_local, local_bot_id)
		VALUES (?, 'bot', ?, ?, 1, ?)
	`, memberID, bot.ID, bot.Name, bot.ID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO im_bot_dm_policy (bot_member_id, dm_visibility, updated_at)
		VALUES (?, ?, datetime('now'))
		ON CONFLICT(bot_member_id) DO UPDATE SET dm_visibility = excluded.dm_visibility, updated_at = excluded.updated_at
	`, memberID, visibility); err != nil {
		return err
	}
	return tx.Commit()
}

func (d *Dispatcher) listPABots(ctx context.Context, reqID string) ToolResult {
	bots, err := d.pa.ListBots(ctx)
	if err != nil {
		return mapPAError(reqID, err)
	}
	out := make([]map[string]any, 0, len(bots))
	for _, bot := range bots {
		handle := bot.ID
		visibility := "private"
		memberID := bot.IMMemberID
		if memberID == "" {
			memberID = "bot_" + bot.ID
		}
		_ = d.db.Reader().QueryRowContext(ctx, `SELECT handle FROM im_members WHERE id = ?`, memberID).Scan(&handle)
		_ = d.db.Reader().QueryRowContext(ctx, `SELECT dm_visibility FROM im_bot_dm_policy WHERE bot_member_id = ?`, memberID).Scan(&visibility)
		activity := "idle"
		online := false
		if bot.Paused {
			activity = "paused"
		}
		if bot.SessionID != "" {
			var status string
			if err := d.db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, bot.SessionID).Scan(&status); err == nil {
				online = status != "closed"
				if !bot.Paused && status == "running" {
					activity = "working"
				}
			}
		}
		out = append(out, map[string]any{
			"id": bot.ID, "name": bot.Name, "handle": handle, "online": online,
			"activity": activity, "agent_id": bot.AgentID, "workspace_id": bot.WorkspaceID,
			"dm_visibility": visibility, "remote": false,
		})
	}

	rows, err := d.db.Reader().QueryContext(ctx, `
		SELECT m.id, m.display_name, m.handle, m.status
		FROM im_members m
		WHERE m.kind = 'bot' AND COALESCE(m.local_bot_id, '') = ''
		AND EXISTS (SELECT 1 FROM im_accounts a WHERE a.state = 'enrolled')
		ORDER BY m.display_name, m.id
	`)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var id, name, handle, status string
			if rows.Scan(&id, &name, &handle, &status) == nil {
				out = append(out, map[string]any{
					"id": id, "name": name, "handle": handle, "online": status == "active",
					"activity": "idle", "agent_id": "", "workspace_id": nil,
					"dm_visibility": "public", "remote": true,
				})
			}
		}
	}
	return okResult(reqID, map[string]any{"bots": out})
}

func (d *Dispatcher) execWorkspaceList(ctx context.Context, reqID string) ToolResult {
	workspaces, err := d.db.Workspaces().List(ctx)
	if err != nil {
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	out := make([]map[string]any, 0, len(workspaces))
	for _, ws := range workspaces {
		var homeCount int
		if err := d.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_bots WHERE home_workspace_id = ? AND deleted_at IS NULL`, ws.ID).Scan(&homeCount); err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		out = append(out, map[string]any{"id": ws.ID, "name": ws.Name, "path": ws.Path, "is_bot_home": homeCount > 0})
	}
	return okResult(reqID, map[string]any{"workspaces": out})
}

func (d *Dispatcher) execSessionFork(ctx context.Context, actor Actor, reqID string, params map[string]any) ToolResult {
	sess, err := d.db.Sessions().Get(ctx, strParam(params, "session_id"))
	if errors.Is(err, storage.ErrNotFound) {
		return errResult(reqID, ErrCodeNotFound, "session not found")
	}
	if err != nil {
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	if !CanManageSession(ctx, actor, sess, d.pa) {
		return errResult(reqID, ErrCodePermissionDenied, "caller cannot fork target session")
	}
	if d.sessionFork == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "session fork runtime is not configured")
	}
	result, err := d.sessionFork.ForkSession(ctx, SessionForkRequest{
		SessionID: sess.ID,
		Name:      strParam(params, "name"),
		TurnID:    strParam(params, "turn_id"),
	})
	if err != nil {
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	return okResult(reqID, map[string]any{"session": result.Session.ToWire(), "origin": result.Origin})
}
