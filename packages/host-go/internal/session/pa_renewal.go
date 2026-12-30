package session

import (
	"context"
	"database/sql"
	"time"
)

// PARenewal identifies the exact native session and completed turn on
// which PA based its decision. A stale decision is always a no-op.
type PARenewal struct {
	SessionID, NativeID, BotID, TurnID, DeliveryID, Reason string
}

// RenewIdleBotSession leaves the Gian conversation intact. The PA driver
// will lazily attach a fresh proxy on its normal ErrProxyNotReady path.
func (m *Manager) RenewIdleBotSession(ctx context.Context, c PARenewal) error {
	if c.NativeID == "" || (c.Reason != "daily" && c.Reason != "context") {
		return nil
	}
	var marker EventRecord
	err := m.RotateIdleBotSession(ctx, c.SessionID, func() error {
		var err error
		marker, err = m.commitRenewal(ctx, c)
		if err == nil && marker.ID == "" {
			return ErrSessionBusy
		}
		return err
	})
	if err == ErrSessionBusy {
		return nil
	}
	if err != nil {
		return err
	}
	if updated, err := m.GetSession(ctx, c.SessionID); err == nil {
		m.emitEventRecord(marker, updated.Executor)
		m.emitSessionUpdated(ctx, updated)
	}
	return nil
}

// RotateIdleBotSession holds both attachment and turn admission until the
// durable handoff succeeds and the previous proxy has been detached.
func (m *Manager) RotateIdleBotSession(ctx context.Context, id string, commit func() error) error {
	unlockAttach := m.lockSessionAttach(id)
	defer unlockAttach()
	unlock := m.lockSessionOp(id)
	defer unlock()
	m.liveMu.RLock()
	ls := m.live[id]
	busy := m.closed || (ls != nil && (ls.activeTurnID != "" || ls.finishingTurnID != "" || ls.stopWaitTurnID != ""))
	m.liveMu.RUnlock()
	if busy || m.isSessionCreating(id) {
		return ErrSessionBusy
	}
	err := func() error {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		return commit()
	}()
	if err != nil {
		return err
	}
	m.bumpSessionIncarnation(id)
	if old := m.takeLiveSession(id); old != nil {
		if old.client != nil && !old.client.IsClosed() {
			closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			_, _ = old.client.SessionClose(closeCtx, id, old.streamID)
			cancel()
		}
		if old.hostLease != nil && old.hostLease.Revoke != nil {
			revokeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			_ = old.hostLease.Revoke(revokeCtx)
			cancel()
		}
		m.releaseLiveSessionClient(ctx, old)
	}
	return nil
}

// Check durable state and commit the marker in the same transaction. Even
// claimed and set-aside entries count as waiting here.
func (m *Manager) commitRenewal(ctx context.Context, c PARenewal) (EventRecord, error) {
	tx, err := m.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return EventRecord{}, err
	}
	defer tx.Rollback()
	var id string
	err = tx.QueryRowContext(ctx, `
		UPDATE sessions SET native_session_id=NULL,revision=revision+1,updated_at=datetime('now')
		WHERE id=?1 AND native_session_id=?2 AND status IN ('done','idle') AND archived=0
		  AND EXISTS (SELECT 1 FROM pa_bots WHERE id=?3 AND session_id=?1 AND paused=0 AND deleted_at IS NULL)
		  AND ?4=(SELECT id FROM turns WHERE session_id=?1 ORDER BY turn_number DESC LIMIT 1)
		  AND EXISTS (SELECT 1 FROM turns WHERE id=?4 AND status='completed')
		  AND NOT EXISTS (SELECT 1 FROM turns WHERE session_id=?1 AND status IN ('running','waiting_interaction'))
		  AND NOT EXISTS (SELECT 1 FROM queue_entries WHERE session_id=?1)
		  AND NOT EXISTS (SELECT 1 FROM tool_deliveries WHERE id=?5 AND state<>'pre_dispatch_failed')
		  AND NOT EXISTS (SELECT 1 FROM proxy_interactions WHERE session_id=?1 AND status IN ('pending','resolving'))
		  AND NOT EXISTS (SELECT 1 FROM pa_asks WHERE bot_id=?3 AND status='pending')
		  AND NOT EXISTS (SELECT 1 FROM schedule_confirmations WHERE control_session_id=?1 AND status='pending')
		  AND NOT EXISTS (SELECT 1 FROM pa_assignments a JOIN proxy_interactions i ON i.session_id=a.session_id
		                  WHERE a.bot_id=?3 AND i.status IN ('pending','resolving'))
		  AND NOT EXISTS (SELECT 1 FROM pa_events WHERE bot_id=?3 AND json_valid(payload_json)
		                  AND json_extract(payload_json,'$.delivery_state') IN ('held_retry','held_paused'))
		RETURNING id`, c.SessionID, c.NativeID, c.BotID, c.TurnID, c.DeliveryID).Scan(&id)
	if err == sql.ErrNoRows {
		return EventRecord{}, nil
	}
	if err != nil {
		return EventRecord{}, err
	}
	if _, err = tx.ExecContext(ctx, "DELETE FROM proxy_replay_streams WHERE session_id=?", id); err != nil {
		return EventRecord{}, err
	}
	if _, err = tx.ExecContext(ctx, "DELETE FROM pa_native_seed_receipts WHERE session_id=? AND native_id=?", id, c.NativeID); err != nil {
		return EventRecord{}, err
	}
	marker, err := m.events.AppendEventTx(ctx, tx, "", id, c.TurnID, "session_renewed", "activity.notice", map[string]any{
		"severity": "info", "code": "session_renewed", "reason": c.Reason,
		"title": "Continued in a fresh Agent session", "message": "Continued in a fresh Agent session",
	}, "")
	if err != nil {
		return EventRecord{}, err
	}
	return marker, tx.Commit()
}
