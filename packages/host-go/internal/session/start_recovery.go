package session

import (
	"context"
	"errors"
	"fmt"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

var errStartRecovery = errors.New("session: could not resume rejected turn")

func staleStart(err error) bool {
	var rpc *proxy.RPCError
	if !errors.As(err, &rpc) {
		return false
	}
	switch rpc.DomainCodeValue() {
	case proxy.DomainSessionStale, proxy.DomainSessionClosed, proxy.DomainSessionNotFound:
		return true
	}
	return false
}

// Both attachment and operation locks are held. Retry the original RPC only,
// preserving the turn, delivery, PA origin, queue claim and history record.
func (m *Manager) retryRejectedStart(ctx context.Context, old *liveSession, params proxy.TurnStartParams) error {
	id := params.SessionID
	m.liveMu.Lock()
	if m.live[id] != old || old.activeTurnID != params.TurnID || old.finishingTurnID != "" || old.streamFaultDone != nil {
		m.liveMu.Unlock()
		return errStartRecovery
	}
	delete(m.live, id)
	m.liveMu.Unlock()
	m.closeDetachedSession(ctx, id, old)
	sess, err := m.GetSession(ctx, id)
	if err != nil {
		return fmt.Errorf("%w: %v", errStartRecovery, err)
	}
	cfg, boundaries := m.recoveryConfig(ctx, sess)
	if err := m.attachLiveProxySessionLocked(ctx, &sess, old.workspacePath, cfg, boundaries, false, old); err != nil {
		return fmt.Errorf("%w: %v", errStartRecovery, err)
	}
	m.activateLiveStream(id)
	ls := m.getLiveSession(id)
	if ls == nil || !m.isTurnStillActive(id, params.TurnID) {
		return errStartRecovery
	}
	params.StreamID = ls.streamID
	_, err = m.startTurn(ctx, ls.client, params)
	if err != nil {
		if staleStart(err) {
			m.liveMu.Lock()
			if m.live[id] == ls {
				delete(m.live, id)
			} else {
				ls = nil
			}
			m.liveMu.Unlock()
			if ls != nil {
				m.closeDetachedSession(ctx, id, ls)
			}
		}
		if isDefinitePreAckError(err) {
			return fmt.Errorf("%w: %v", errStartRecovery, err)
		}
	}
	return err
}
