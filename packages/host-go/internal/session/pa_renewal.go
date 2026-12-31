package session

import (
	"context"
	"time"
)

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
