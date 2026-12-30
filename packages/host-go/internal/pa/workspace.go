package pa

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
)

// workspaceMover is an optional extension on SessionDriver implemented by both
// sessionManagerPADriver and SQLiteSessionDriver to move a bot's primary session
// cleanly to a new workspace and reset its native session for the next turn.
type workspaceMover interface {
	MoveSessionWorkspace(ctx context.Context, sessionID, workspaceID string) (storage.Session, error)
}

// BotHomeDir returns the on-disk working directory for a bot that has no project
// workspace bound (`<dataDir>/bots/<botID>/home`), matching 0.7 bot-files.ts.
func BotHomeDir(dataDir, botID string) string {
	return filepath.Join(dataDir, "bots", botID, "home")
}

// ensureBotHomeWorkspace creates `<dataDir>/bots/<botID>/home` on disk and
// registers or reuses a hidden `workspaces` row for it (0.7 bot-conversation.ts parity).
func (e *Engine) ensureBotHomeWorkspace(ctx context.Context, botID, botName string) (storage.Workspace, error) {
	if err := ValidateBotID(botID); err != nil {
		return storage.Workspace{}, err
	}
	homePath := filepath.Clean(BotHomeDir(e.dataDir, botID))
	if err := os.MkdirAll(homePath, 0o755); err != nil {
		return storage.Workspace{}, fmt.Errorf("create bot home dir: %w", err)
	}
	wsName := strings.TrimSpace(botName)
	if wsName == "" {
		wsName = botID
	}
	wsName += " (bot home)"

	e.writeMu.Lock()
	defer e.writeMu.Unlock()

	var existingID string
	err := e.db.Reader().QueryRowContext(ctx, `SELECT id FROM workspaces WHERE path = ?`, homePath).Scan(&existingID)
	if err == nil && existingID != "" {
		ws, gErr := e.db.Workspaces().Get(ctx, existingID)
		if gErr == nil {
			_, _ = e.db.Writer().ExecContext(ctx,
				`UPDATE pa_bots SET home_workspace_id = ? WHERE id = ? AND COALESCE(home_workspace_id, '') <> ?`,
				ws.ID, botID, ws.ID,
			)
			return ws, nil
		}
	}

	wsID := uuid.NewString()
	_, err = e.db.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, name, path, sort_order, hidden, pinned, revision)
		VALUES (?, ?, ?, 0, 1, 0, 1)
		ON CONFLICT(path) DO NOTHING
	`, wsID, wsName, homePath)
	if err != nil {
		return storage.Workspace{}, fmt.Errorf("register bot home workspace: %w", err)
	}
	if err := e.db.Reader().QueryRowContext(ctx, `SELECT id FROM workspaces WHERE path = ?`, homePath).Scan(&wsID); err != nil {
		return storage.Workspace{}, fmt.Errorf("resolve bot home workspace: %w", err)
	}
	_, _ = e.db.Writer().ExecContext(ctx,
		`UPDATE pa_bots SET home_workspace_id = ? WHERE id = ? AND COALESCE(home_workspace_id, '') <> ?`,
		wsID, botID, wsID,
	)
	return e.db.Workspaces().Get(ctx, wsID)
}

// bindLegacyBotHomeWorkspace ensures an existing pre-0.8.1 unfiled bot (whose primary
// session has NULL/empty workspace_id) gets its own home workspace bound on disk and in SQLite.
func (e *Engine) bindLegacyBotHomeWorkspace(ctx context.Context, bot *Bot) {
	if bot == nil || bot.ID == "" || bot.SessionID == "" {
		return
	}
	if bot.WorkspaceID != nil && strings.TrimSpace(*bot.WorkspaceID) != "" {
		return
	}
	var curSessWS sql.NullString
	if err := e.db.Reader().QueryRowContext(ctx, `SELECT workspace_id FROM sessions WHERE id = ?`, bot.SessionID).Scan(&curSessWS); err != nil {
		return
	}
	if curSessWS.Valid && strings.TrimSpace(curSessWS.String) != "" {
		return
	}
	homeWS, err := e.ensureBotHomeWorkspace(ctx, bot.ID, bot.Name)
	if err != nil {
		return
	}
	res, updErr := writeguard.Exec(ctx, &e.writeMu, e.db.Writer(), `
		UPDATE sessions
		SET workspace_id = ?, revision = revision + 1, updated_at = datetime('now')
		WHERE id = ? AND (workspace_id IS NULL OR workspace_id = '')
	`, homeWS.ID, bot.SessionID)
	if updErr == nil {
		wsID := homeWS.ID
		bot.HomeWorkspaceID = &wsID
		if n, _ := res.RowsAffected(); n > 0 {
			e.emitSessionWorkspaceUpdated(ctx, bot.SessionID)
		}
	}
}

// ensureBotWorkspaceBound guarantees a bot's primary session has a non-empty workspace_id
// (preferring the bot's configured workspace_id, else its auto-created home workspace)
// without interrupting a live running turn (e.g. during pa.delegate).
func (e *Engine) ensureBotWorkspaceBound(ctx context.Context, bot *Bot, botSess storage.Session) (string, error) {
	if wsID := strings.TrimSpace(derefStr(botSess.WorkspaceID)); wsID != "" {
		return wsID, nil
	}
	targetWS := strings.TrimSpace(derefStr(bot.WorkspaceID))
	if targetWS != "" {
		if _, err := e.db.Workspaces().Get(ctx, targetWS); err != nil {
			targetWS = ""
		}
	}
	if targetWS == "" {
		homeWS, err := e.ensureBotHomeWorkspace(ctx, bot.ID, bot.Name)
		if err != nil {
			return "", err
		}
		targetWS = homeWS.ID
		wsID := homeWS.ID
		bot.HomeWorkspaceID = &wsID
	}
	if botSess.ID != "" {
		res, err := writeguard.Exec(ctx, &e.writeMu, e.db.Writer(), `
			UPDATE sessions
			SET workspace_id = ?, revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND (workspace_id IS NULL OR workspace_id = '')
		`, targetWS, botSess.ID)
		if err != nil {
			return "", err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			e.emitSessionWorkspaceUpdated(ctx, botSess.ID)
		}
	}
	return targetWS, nil
}

// resolveBotConversationWorkspace returns the workspace ID a bot's primary session
// should use: its chosen project workspace if valid, otherwise its ensured home workspace.
func (e *Engine) resolveBotConversationWorkspace(ctx context.Context, bot *Bot) (string, error) {
	if wsID := strings.TrimSpace(derefStr(bot.WorkspaceID)); wsID != "" {
		if _, err := e.db.Workspaces().Get(ctx, wsID); err == nil {
			return wsID, nil
		}
	}
	homeWS, err := e.ensureBotHomeWorkspace(ctx, bot.ID, bot.Name)
	if err != nil {
		return "", err
	}
	wsID := homeWS.ID
	bot.HomeWorkspaceID = &wsID
	return wsID, nil
}

func (e *Engine) moveBotSessionWorkspace(ctx context.Context, sessionID, workspaceID string) error {
	if strings.TrimSpace(sessionID) == "" || strings.TrimSpace(workspaceID) == "" {
		return nil
	}
	if mover, ok := e.sessions.(workspaceMover); ok {
		_, err := mover.MoveSessionWorkspace(ctx, sessionID, workspaceID)
		if err != nil {
			if errors.Is(err, session.ErrSessionBusy) {
				return fmt.Errorf("%w: %v", ErrConflict, err)
			}
			if errors.Is(err, session.ErrConflict) {
				return fmt.Errorf("%w: %v", ErrConflict, err)
			}
			if errors.Is(err, session.ErrNotFound) {
				return fmt.Errorf("%w: %v", ErrNotFound, err)
			}
			return err
		}
		return nil
	}
	_, err := writeguard.Exec(ctx, &e.writeMu, e.db.Writer(), `
		UPDATE sessions
		SET workspace_id = ?, native_session_id = NULL, revision = revision + 1, updated_at = datetime('now')
		WHERE id = ?
	`, workspaceID, sessionID)
	if err != nil {
		return err
	}
	e.emitSessionWorkspaceUpdated(ctx, sessionID)
	return nil
}

func (e *Engine) emitSessionWorkspaceUpdated(ctx context.Context, sessionID string) {
	if e.bus == nil || strings.TrimSpace(sessionID) == "" {
		return
	}
	sess, err := e.db.Sessions().Get(ctx, sessionID)
	if err != nil {
		return
	}
	e.bus.Publish(bus.Event{
		Topic:     "session:updated",
		SessionID: sess.ID,
		Payload: map[string]any{
			"type":    "session:updated",
			"session": sess.ToWire(),
		},
		Timestamp: e.clock().UTC(),
	})
}

// buildTurnDisplayOrigin builds web-compatible reserved origin metadata for a bot
// user_message event so the Bot Page transcript badges identify every turn accurately.
func (e *Engine) buildTurnDisplayOrigin(
	ctx context.Context,
	turnSource, channelID, channelName, rootID, sourceLabel, deliveryID string,
) (string, map[string]any) {
	ts := strings.ToLower(strings.TrimSpace(turnSource))
	chID := strings.TrimSpace(channelID)
	chName := strings.TrimSpace(channelName)
	rtID := strings.TrimSpace(rootID)
	label := strings.TrimSpace(sourceLabel)
	delivID := strings.TrimSpace(deliveryID)

	// Schedule dispatchers pass sched-deliv-<runID> as DeliveryID; canonicalize to schedule origin.
	if strings.HasPrefix(delivID, "sched-deliv-") && (ts == "" || ts == "dm") {
		ts = "schedule"
	}

	switch ts {
	case "schedule", "automation", "timer":
		runID := strings.TrimPrefix(delivID, "sched-deliv-")
		if label == "" && runID != "" && runID != delivID && e.db != nil {
			var schedName string
			if err := e.db.Reader().QueryRowContext(ctx, `
				SELECT s.name FROM schedule_runs r
				JOIN schedules s ON s.id = r.schedule_id
				WHERE r.id = ?
			`, runID).Scan(&schedName); err == nil {
				label = strings.TrimSpace(schedName)
			}
		}
		origin := map[string]any{"kind": "automation"}
		if label != "" {
			origin["name"] = label
		}
		if runID != "" && runID != delivID {
			origin["runId"] = runID
		}
		return "schedule", origin

	case "connector":
		origin := map[string]any{"kind": "connector"}
		if label != "" {
			origin["name"] = label
		}
		return "connector", origin

	case "workbench":
		return "workbench", map[string]any{"kind": "workbench"}

	case "thread", "channel":
		if chName == "" && chID != "" && e.db != nil {
			var dbName sql.NullString
			if err := e.db.Reader().QueryRowContext(ctx,
				`SELECT name FROM im_conversations WHERE id = ?`, chID,
			).Scan(&dbName); err == nil && dbName.Valid && strings.TrimSpace(dbName.String) != "" {
				chName = strings.TrimSpace(dbName.String)
			}
		}
		displayName := chName
		if displayName == "" {
			displayName = chID
		}
		kind := "channel"
		if ts == "thread" {
			kind = "thread"
		}
		origin := map[string]any{
			"kind": kind,
		}
		if chID != "" {
			origin["channelId"] = chID
		}
		if displayName != "" {
			origin["channelName"] = displayName
		}
		if kind == "thread" && rtID != "" {
			origin["rootId"] = rtID
		}
		return kind, origin

	default:
		origin := map[string]any{"kind": "dm"}
		if chID != "" {
			origin["channelId"] = chID
		}
		return "dm", origin
	}
}

// enrichEventPayloadOrigin writes consistent snake_case + camelCase provenance keys onto
// pa_events payloads so frontend turnOriginResolver joins reliably on deliveryId.
func enrichEventPayloadOrigin(payload map[string]any, deliveryID, turnSource string, displayOrigin map[string]any) {
	if payload == nil {
		return
	}
	if deliveryID != "" {
		payload["delivery_id"] = deliveryID
		payload["deliveryId"] = deliveryID
	}
	if len(displayOrigin) == 0 {
		return
	}
	kind, _ := displayOrigin["kind"].(string)
	switch kind {
	case "dm":
		payload["channel_kind"] = "dm"
		payload["channelKind"] = "dm"
	case "channel", "thread":
		payload["channel_kind"] = kind
		payload["channelKind"] = kind
		if id, ok := displayOrigin["channelId"].(string); ok && id != "" {
			payload["channel_id"] = id
			payload["channelId"] = id
		}
		if name, ok := displayOrigin["channelName"].(string); ok && name != "" {
			payload["channel_name"] = name
			payload["channelName"] = name
		}
		if rootID, ok := displayOrigin["rootId"].(string); ok && rootID != "" {
			payload["thread_root_id"] = rootID
			payload["threadRootId"] = rootID
		}
	case "automation":
		if name, ok := displayOrigin["name"].(string); ok && name != "" {
			payload["name"] = name
		}
		if runID, ok := displayOrigin["runId"].(string); ok && runID != "" {
			payload["run_id"] = runID
			payload["runId"] = runID
		}
	case "connector":
		if name, ok := displayOrigin["name"].(string); ok && name != "" {
			payload["connector"] = name
			payload["name"] = name
		}
	}
	_ = turnSource
}
