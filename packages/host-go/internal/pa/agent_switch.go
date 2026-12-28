package pa

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type idleSessionRotator interface {
	RotateIdleBotSession(context.Context, string, func() error) error
}

// Only this conflict is a request to wait. Other admission errors must surface.
var errSwitchBusy = fmt.Errorf("%w: agent switch waiting for idle session", ErrConflict)

// BotForFinishedSession also recognizes an archived manager. The IM reply
// listener can observe a turn end after the outbox has rotated the binding.
// Never use historical ownership for dispatch or authorization.
func (e *Engine) BotForFinishedSession(ctx context.Context, sessionID string) (Bot, error) {
	bot, err := e.GetBotBySessionID(ctx, sessionID)
	if !errors.Is(err, ErrNotFound) || sessionID == "" {
		return bot, err
	}
	var botID string
	err = e.db.Reader().QueryRowContext(ctx, `
		SELECT p.bot_id FROM sessions s JOIN pa_events p ON p.bot_id=substr(s.created_by_actor_id,5)
		WHERE s.id=? AND s.archived=1 AND s.created_by_actor_kind='internal_session' AND s.created_by_actor_id GLOB 'bot:*'
		  AND p.kind='bot.agent_switched' AND json_extract(p.payload_json,'$.previousSessionId')=s.id
		LIMIT 1`, sessionID).Scan(&botID)
	if errors.Is(err, sql.ErrNoRows) {
		return Bot{}, ErrNotFound
	}
	if err != nil {
		return Bot{}, err
	}
	bot, err = e.GetBot(ctx, botID)
	bot.SessionID = sessionID
	return bot, err
}

// Called under the bot lock only at dispatch. A pending change never detaches
// a busy session or queues a new turn on the wrong agent.
func (e *Engine) rotateBotAgent(ctx context.Context, bot Bot, req CreateSessionRequest) (storage.Session, error) {
	var next storage.Session
	commit := func() error {
		tx, err := e.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		res, err := tx.ExecContext(ctx, `
			UPDATE sessions SET archived=1, revision=revision+1, updated_at=datetime('now')
			WHERE id=?1 AND status IN ('new','idle','done','error','stopped','failed','cancelled','interrupted')
			  AND NOT EXISTS (SELECT 1 FROM turns WHERE session_id=?1 AND status IN ('running','waiting_interaction'))
			  AND NOT EXISTS (SELECT 1 FROM queue_entries WHERE session_id=?1)
			  AND NOT EXISTS (SELECT 1 FROM proxy_interactions WHERE session_id=?1 AND status IN ('pending','resolving'))
			  AND NOT EXISTS (SELECT 1 FROM schedule_confirmations WHERE control_session_id=?1 AND status='pending')
		`, bot.SessionID)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return session.ErrSessionBusy
		}

		// Insert lazily like an offline manager. The production driver attaches
		// on first send, after the transaction has made the bot binding visible.
		next, err = NewSQLiteSessionDriver(e.db).CreateSessionTx(ctx, tx, req)
		if err != nil {
			return err
		}
		now := e.nowISO()
		res, err = tx.ExecContext(ctx, `
			UPDATE pa_bots SET session_id=?, updated_at=?
			WHERE id=? AND session_id=? AND agent_id=? AND paused=0 AND deleted_at IS NULL
		`, next.ID, now, bot.ID, bot.SessionID, bot.AgentID)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return fmt.Errorf("%w: bot changed during agent switch", ErrConflict)
		}
		// Keep bot-owned automations reachable by the new manager. Historical
		// schedule runs and confirmations stay with their original session.
		if _, err = tx.ExecContext(ctx, `
			UPDATE schedules SET control_session_id=CASE WHEN control_session_id=?1 THEN ?2 ELSE control_session_id END,
				target_id=CASE WHEN target_kind='session' AND target_id=?1 THEN ?2 ELSE target_id END,
				revision=revision+1, updated_at=?3
			WHERE status!='archived' AND (control_session_id=?1 OR (target_kind='session' AND target_id=?1))
		`, bot.SessionID, next.ID, now); err != nil {
			return err
		}
		_, err = e.recordEventWithOriginTx(ctx, tx, bot.ID, "", "", "bot.agent_switched", "dm",
			map[string]string{"previousSessionId": bot.SessionID, "sessionId": next.ID, "agentId": bot.AgentID}, TurnOrigin{Scope: SearchScopeDM}, now)
		if err != nil {
			return err
		}
		return tx.Commit()
	}
	driver := e.sessions
	if wrapped, ok := driver.(*renewingDriver); ok {
		driver = wrapped.liveDriver
	}
	var err error
	if live, ok := driver.(idleSessionRotator); ok {
		err = live.RotateIdleBotSession(ctx, bot.SessionID, commit)
	} else {
		err = commit()
	}
	if errors.Is(err, session.ErrSessionBusy) {
		return storage.Session{}, errSwitchBusy
	}
	if err != nil {
		return storage.Session{}, err
	}
	e.publishChanged(bot.ID)
	return next, nil
}
