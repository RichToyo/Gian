package session

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// Side chats have no sessions, turns, proxy_interactions or inbox rows.
// Their response authority lives only on the stream that received the request.
func (m *Manager) registerSidechatRequest(sc sidechatRecord, ls *liveSession, turnID string, d proxy.InteractionRequestedData, data map[string]any) {
	opts, _ := interactionOptions(d)
	category, _ := data["category"].(string)
	title, _ := data["title"].(string)
	command, _ := data["subject"].(string)
	m.liveMu.Lock()
	defer m.liveMu.Unlock()
	if m.live[sc.ID] != ls || turnID == "" || ls.activeTurnID != turnID {
		return
	}
	if ls.sidechatRequests == nil {
		ls.sidechatRequests = make(map[string]Interaction)
	}
	if _, exists := ls.sidechatRequests[d.InteractionID]; !exists {
		ls.sidechatRequests[d.InteractionID] = Interaction{
			ID: d.InteractionID, SessionID: sc.ID, TurnID: &turnID, NativeOptions: opts,
			Status: "pending", Revision: 1, CreatedAt: time.Now().UTC().Format(time.RFC3339),
			Category: category, Description: title, Subject: map[string]any{"title": title, "command": command, "interactionKind": data["interactionKind"]},
		}
	}
}

// Serialize against send, close, resume, parent rebind and agent replacement.
// Never recover or borrow a parent client to answer an old prompt.
func (m *Manager) withSidechat(ctx context.Context, id string, ls *liveSession, dispatch func() error) error {
	unlock := m.lockSessionOp(id)
	defer unlock()
	unlockParent := m.lockSessionOp(ls.sidechatParent)
	defer unlockParent()
	unlockAgent := m.lockAgentOp(ls.agentID)
	defer unlockAgent()

	parent := m.getLiveSession(ls.sidechatParent)
	if parent == nil || ls.streamID == "" || m.getLiveSession(id) != ls {
		return ErrNotFound
	}
	if err := m.validateParentForSidechatLocked(ctx, ls.sidechatParent, ls.agentID, parent, ls.client, parent.streamID, ls.agentFingerprint, ls.agentGen); err != nil {
		return err
	}
	var open bool
	if err := m.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sidechat_transients
		WHERE id=? AND parent_session_id=? AND stream_id=? AND state NOT IN ('closing','closed'))`, id, ls.sidechatParent, ls.streamID).Scan(&open); err != nil {
		return err
	}
	if !open {
		return ErrNotFound
	}
	return dispatch()
}

func (m *Manager) respondSidechat(ctx context.Context, in RespondInteractionInput, ls *liveSession) (Interaction, error) {
	var resolved Interaction
	err := m.withSidechat(ctx, in.SessionID, ls, func() error {
		m.liveMu.RLock()
		cur, ok := ls.sidechatRequests[in.InteractionID]
		active := ls.activeTurnID
		m.liveMu.RUnlock()
		if !ok || active == "" || derefStrPtr(cur.TurnID) != active {
			return ErrNotFound
		}
		if cur.Status != "pending" {
			return ErrAlreadyResolved
		}
		if in.ExpectedInbox != nil {
			return ErrConflict
		}
		if in.ExpectedInteractionRevision != nil && *in.ExpectedInteractionRevision != cur.Revision {
			return ErrRevisionMismatch
		}
		action, decision, err := validateApprovalChoice(in, cur)
		if err != nil {
			return err
		}
		if action == "" || len(cur.NativeOptions) == 0 {
			return fmt.Errorf("%w: no advertised action", ErrInvalidArgument)
		}
		if _, err := ls.client.InteractionRespond(ctx, proxy.InteractionRespondParams{
			SessionID: in.SessionID, StreamID: ls.streamID, TurnID: active,
			InteractionID: cur.ID, ResponseID: uuid.NewString(), ActionID: action, Values: in.Answers,
		}); err != nil {
			return err
		}
		now, by := time.Now().UTC().Format(time.RFC3339), "web"
		cur.Status, cur.Decision, cur.ResolvedAt, cur.ResolvedBy = "resolved", &decision, &now, &by
		m.liveMu.Lock()
		if ls.sidechatRequests[cur.ID].Status == "pending" && ls.activeTurnID == active {
			ls.sidechatRequests[cur.ID] = cur
		}
		m.liveMu.Unlock()
		resolved = cur
		return nil
	})
	return resolved, err
}

// Never leave live Allow buttons in a terminal snapshot. Commit outstanding
// resolutions, the terminal event and the state transition together.
func (m *Manager) recordSidechatEvent(ctx context.Context, ls *liveSession, id, turn, kind, call string, data map[string]any, nextState string) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	tx, err := m.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	insert := func(kind, call string, data map[string]any) error {
		raw, err := json.Marshal(data)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO sidechat_events (sidechat_id, turn_id, event_type, call_id, data_json)
			VALUES (?, ?, ?, ?, ?)`, id, turn, kind, call, string(raw))
		return err
	}
	if nextState != "" {
		res, err := tx.ExecContext(ctx, `UPDATE sidechat_transients SET state = ?, updated_at = datetime('now')
			WHERE id = ? AND stream_id = ? AND state NOT IN ('closed','closing')`, nextState, id, ls.streamID)
		if err != nil {
			return err
		}
		if count, err := res.RowsAffected(); err != nil || count != 1 {
			return ErrConflict
		}
		m.liveMu.RLock()
		reqs := maps.Clone(ls.sidechatRequests)
		m.liveMu.RUnlock()
		for key, req := range reqs {
			if derefStrPtr(req.TurnID) != turn {
				continue
			}
			decision := "decline"
			if req.Decision != nil {
				decision = *req.Decision
			}
			if err := insert("interaction.resolved", key, map[string]any{
				"approvalId": key, "decision": decision, "auto": req.Decision == nil,
			}); err != nil {
				return err
			}
		}
	}
	if err := insert(kind, call, data); err != nil {
		return err
	}
	return tx.Commit()
}

func (m *Manager) stopSidechat(ctx context.Context, id string, ls *liveSession) (bool, error) {
	var wait chan error
	defer func() {
		m.liveMu.Lock()
		if ls.stopWaitCh == wait {
			ls.stopWaitTurnID, ls.stopWaitCh = "", nil
		}
		m.liveMu.Unlock()
	}()
	err := m.withSidechat(ctx, id, ls, func() error {
		m.liveMu.Lock()
		active := ls.activeTurnID
		if active == "" {
			m.liveMu.Unlock()
			return nil
		}
		if ls.stopWaitCh != nil {
			m.liveMu.Unlock()
			return ErrSessionBusy
		}
		wait = make(chan error, 1)
		ls.stopWaitTurnID, ls.stopWaitCh = active, wait
		m.liveMu.Unlock()
		_, err := ls.client.TurnInterrupt(ctx, proxy.TurnInterruptParams{
			SessionID: id, StreamID: ls.streamID, TurnID: active,
		})
		return err
	})
	if err != nil || wait == nil {
		return err == nil, err
	}
	// The interrupt acknowledgement is not a terminal notification.
	select {
	case err := <-wait:
		return false, err
	case <-ctx.Done():
		return false, ctx.Err()
	case <-time.After(10 * time.Second):
		return false, context.DeadlineExceeded
	}
}
