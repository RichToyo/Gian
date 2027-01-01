package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
)

const (
	maintenanceSessionKeyPrefix   = "pa.maintenance_session."
	memoryReviewIsolatedConfigKey = "pa.memory_review.isolated_session"
)

// MemoryReviewIsolatedDefault reports whether newly ensured nightly memory review
// schedules default to an isolated per-bot maintenance session. It defaults to
// true unless explicitly disabled via config key pa.memory_review.isolated_session.
func (e *Engine) MemoryReviewIsolatedDefault(ctx context.Context) bool {
	if e == nil || e.db == nil {
		return true
	}
	raw, ok, err := e.db.Settings().GetRaw(ctx, memoryReviewIsolatedConfigKey)
	if err != nil || !ok {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "false", "0", "off", "no":
		return false
	default:
		return true
	}
}

// GetMaintenanceSessionID returns the persisted dedicated maintenance session ID
// for botID if one exists and is still open and non-archived.
func (e *Engine) GetMaintenanceSessionID(ctx context.Context, botID string) (string, bool, error) {
	botID = strings.TrimSpace(botID)
	if botID == "" || e == nil || e.db == nil {
		return "", false, nil
	}
	raw, ok, err := e.db.Settings().GetRaw(ctx, maintenanceSessionKeyPrefix+botID)
	if err != nil {
		return "", false, err
	}
	sessID := strings.TrimSpace(raw)
	if !ok || sessID == "" {
		return "", false, nil
	}
	var status string
	var archived int
	err = e.db.Reader().QueryRowContext(ctx, `
		SELECT status, archived FROM sessions WHERE id = ?
	`, sessID).Scan(&status, &archived)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if archived != 0 || status == "closed" {
		return "", false, nil
	}
	return sessID, true, nil
}

// IsMaintenanceSession reports whether sessionID is the verified dedicated
// maintenance session currently bound to botID.
func (e *Engine) IsMaintenanceSession(ctx context.Context, botID, sessionID string) bool {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return false
	}
	storedID, ok, err := e.GetMaintenanceSessionID(ctx, botID)
	return err == nil && ok && storedID == sessionID
}

// EnsureMaintenanceSession lazily creates or reuses a dedicated hidden per-bot
// maintenance session so background memory review runs never enter or pollute
// the primary PA session context.
func (e *Engine) EnsureMaintenanceSession(ctx context.Context, botID string) (string, error) {
	botID = strings.TrimSpace(botID)
	if botID == "" {
		return "", fmt.Errorf("%w: bot_id is required", ErrInvalidArgument)
	}
	unlock := e.lockBot(botID)
	defer unlock()

	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return "", err
	}
	if existing, ok, err := e.GetMaintenanceSessionID(ctx, botID); err != nil {
		return "", err
	} else if ok {
		return existing, nil
	}

	var executor string
	if bot.AgentID != "" {
		if ag, aErr := e.botAgent(ctx, bot.AgentID); aErr == nil {
			executor = ag.Executor
		}
	}
	workspaceID := ""
	if bot.WorkspaceID != nil {
		workspaceID = strings.TrimSpace(*bot.WorkspaceID)
	}
	if workspaceID == "" && bot.HomeWorkspaceID != nil {
		workspaceID = strings.TrimSpace(*bot.HomeWorkspaceID)
	}
	fullAccessMode, sessCfg, turnCfg := e.resolveFullAccess(ctx, bot.AgentID, executor)
	sess, err := e.sessions.CreateSession(ctx, CreateSessionRequest{
		WorkspaceID:        workspaceID,
		AgentID:            bot.AgentID,
		Executor:           executor,
		Name:               bot.Name + " (Maintenance)",
		SessionType:        "manager",
		ApprovalMode:       fullAccessMode,
		SessionConfig:      sessCfg,
		TurnConfig:         turnCfg,
		Hidden:             true,
		QuietForOwner:      true,
		CreatedByActorKind: "internal_session",
		CreatedByActorID:   "bot:" + bot.ID,
	})
	if err != nil {
		return "", fmt.Errorf("create maintenance session for bot %q: %w", bot.ID, err)
	}
	// Defensive fallback in case a custom test SessionDriver did not persist Hidden
	// during creation; production drivers persist hidden=1 before session:created.
	if !sess.Hidden {
		if _, err := writeguard.Exec(ctx, &e.writeMu, e.db.Writer(), `
			UPDATE sessions SET hidden = 1 WHERE id = ?
		`, sess.ID); err != nil {
			return "", fmt.Errorf("hide maintenance session %q: %w", sess.ID, err)
		}
	}
	if err := e.db.Settings().SetRaw(ctx, maintenanceSessionKeyPrefix+bot.ID, sess.ID); err != nil {
		return "", fmt.Errorf("persist maintenance session for bot %q: %w", bot.ID, err)
	}
	return sess.ID, nil
}

// SendBotMaintenanceMessage dispatches a scheduled maintenance prompt into the
// bot's dedicated isolated maintenance session without injecting messages,
// turns, or queue entries into the bot's primary PA session.
func (e *Engine) SendBotMaintenanceMessage(ctx context.Context, botID string, req BotMessageRequest) (DeliveryResult, error) {
	text := strings.TrimSpace(req.Text)
	if text == "" {
		return DeliveryResult{}, fmt.Errorf("%w: message text is required", ErrInvalidArgument)
	}
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return DeliveryResult{}, err
	}
	if bot.Paused {
		return DeliveryResult{}, fmt.Errorf("%w: bot %q is paused", ErrConflict, bot.ID)
	}

	maintSessID, err := e.EnsureMaintenanceSession(ctx, bot.ID)
	if err != nil {
		return DeliveryResult{}, err
	}

	origin := TurnOrigin{Scope: SearchScopeDM}
	trigKind := normalizePATriggerKind(req.TriggerKind, "schedule")
	displayOrigin := map[string]any{
		"source":           "maintenance",
		"isolated_session": true,
		"session_id":       maintSessID,
	}
	if strings.TrimSpace(req.SourceLabel) != "" {
		displayOrigin["label"] = strings.TrimSpace(req.SourceLabel)
	}

	dispatch := session.PADispatch{
		SessionID:       maintSessID,
		QuietCompletion: true,
		Origin:          origin,
		DisplayOrigin:   displayOrigin,
		DisplayText:     wakeDisplay(ctx, bot.ID),
		TriggerKind:     trigKind,
		TriggerMsgID:    strings.TrimSpace(req.TriggerMsgID),
	}
	dispatchCtx := session.WithPADispatch(ctx, dispatch)
	deliv, err := e.sessions.SendMessage(dispatchCtx, SendMessageRequest{
		SessionID:     maintSessID,
		Text:          text,
		Busy:          "queue",
		Origin:        &origin,
		DeliveryID:    strings.TrimSpace(req.DeliveryID),
		DisplayOrigin: displayOrigin,
		TriggerKind:   trigKind,
		TriggerMsgID:  strings.TrimSpace(req.TriggerMsgID),
	})
	if err != nil {
		return DeliveryResult{}, err
	}

	payload := map[string]any{
		"text":                   text,
		"delivery_id":            deliv.DeliveryID,
		"state":                  deliv.State,
		"quiet_completion":       true,
		"isolated_session":       true,
		"maintenance_session_id": maintSessID,
	}
	if deliv.TurnID != "" {
		payload["turn_id"] = deliv.TurnID
	}
	if deliv.QueueID != "" {
		payload["queue_id"] = deliv.QueueID
	}
	now := e.nowISO()
	eventID, evErr := e.recordEventAt(ctx, bot.ID, "", "", "bot.maintenance_message", "maintenance", payload, origin, now)
	if evErr != nil {
		return deliv, &PostDeliveryError{Delivery: deliv, Err: fmt.Errorf("record bot.maintenance_message audit event: %w", evErr)}
	}
	raw, _ := json.Marshal(payload)
	deliv.Event = &PAEvent{
		ID:         eventID,
		BotID:      bot.ID,
		Kind:       "bot.maintenance_message",
		TurnSource: "maintenance",
		Payload:    raw,
		CreatedAt:  now,
	}
	return deliv, nil
}

// VerifiedSessionTurnOrigin verifies a live running turn for either the bot's
// primary session or its verified dedicated maintenance session. Idle or
// non-owned sessions always fail closed.
func (e *Engine) VerifiedSessionTurnOrigin(ctx context.Context, botID, sessionID string) (TurnOrigin, bool, error) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID != "" && e.IsMaintenanceSession(ctx, botID, sessionID) {
		return e.verifiedMaintenanceTurnOrigin(ctx, sessionID)
	}
	return e.VerifiedActiveOrigin(ctx, botID)
}

func (e *Engine) verifiedMaintenanceTurnOrigin(ctx context.Context, sessionID string) (TurnOrigin, bool, error) {
	tx, err := e.db.Reader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return TurnOrigin{}, false, fmt.Errorf("%w: failed to begin maintenance origin snapshot: %v", ErrPermissionDenied, err)
	}
	defer func() { _ = tx.Rollback() }()

	var sessionStatus string
	var archived int
	if err := tx.QueryRowContext(ctx, `
		SELECT COALESCE(status, ''), archived FROM sessions WHERE id = ?
	`, sessionID).Scan(&sessionStatus, &archived); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TurnOrigin{}, false, ErrNotFound
		}
		return TurnOrigin{}, false, err
	}
	if archived != 0 || sessionStatus == "closed" {
		return TurnOrigin{}, false, nil
	}

	tRows, tErr := tx.QueryContext(ctx, `
		SELECT id, COALESCE(config_json, '')
		FROM turns
		WHERE session_id = ? AND status = 'running'
		ORDER BY turn_number DESC LIMIT 2
	`, sessionID)
	if tErr != nil {
		return TurnOrigin{}, false, fmt.Errorf("%w: failed to inspect maintenance running turns: %v", ErrPermissionDenied, tErr)
	}
	type liveTurnRow struct{ id, cfg string }
	var running []liveTurnRow
	for tRows.Next() {
		var rt liveTurnRow
		if sErr := tRows.Scan(&rt.id, &rt.cfg); sErr != nil {
			_ = tRows.Close()
			return TurnOrigin{}, false, fmt.Errorf("%w: failed to scan maintenance turn: %v", ErrPermissionDenied, sErr)
		}
		running = append(running, rt)
	}
	if rErr := tRows.Err(); rErr != nil {
		_ = tRows.Close()
		return TurnOrigin{}, false, fmt.Errorf("%w: maintenance turn cursor error: %v", ErrPermissionDenied, rErr)
	}
	_ = tRows.Close()
	if len(running) == 0 {
		return TurnOrigin{}, false, nil
	}
	if len(running) > 1 {
		return TurnOrigin{}, false, fmt.Errorf("%w: maintenance session %q has %d simultaneously running turns", ErrPermissionDenied, sessionID, len(running))
	}
	if sessionStatus != "running" {
		return TurnOrigin{}, false, fmt.Errorf("%w: maintenance session %q status %q disagrees with running turn", ErrPermissionDenied, sessionID, sessionStatus)
	}
	cfgOrigin, hasCfgOrigin, cErr := ExtractTurnOriginFromConfigStrict(running[0].cfg)
	if cErr != nil {
		return TurnOrigin{}, false, cErr
	}
	if !hasCfgOrigin || cfgOrigin == nil || cfgOrigin.Scope != SearchScopeDM {
		return TurnOrigin{}, false, fmt.Errorf("%w: maintenance turn %q lacks trusted DM origin provenance", ErrPermissionDenied, running[0].id)
	}
	if cfgOrigin.ChannelID != "" || cfgOrigin.Epoch != "" || cfgOrigin.RootID != "" || cfgOrigin.MembershipGeneration != 0 {
		return TurnOrigin{}, false, fmt.Errorf("%w: maintenance turn %q carries disallowed channel metadata", ErrPermissionDenied, running[0].id)
	}
	if cfgOrigin.TurnID == "" {
		cfgOrigin.TurnID = running[0].id
	}
	return *cfgOrigin, true, nil
}
