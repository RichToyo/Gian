package session

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// startTurn hands a turn to the agent and lets go of an agent that doesn't answer.
func (m *Manager) startTurn(ctx context.Context, client *proxy.Client, params proxy.TurnStartParams) (proxy.TurnAcceptedResult, error) {
	res, err := client.TurnStart(ctx, params)
	if errors.Is(err, proxy.ErrNoAnswer) {
		m.queueStartFailed(params.SessionID, params.TurnID, err.Error())
		m.agentIsSilent(params.SessionID, client, m.supervisorKeyOf(params.SessionID, client))
	}
	return res, err
}

func (m *Manager) supervisorKeyOf(sessionID string, client *proxy.Client) string {
	m.liveMu.RLock()
	defer m.liveMu.RUnlock()
	if ls := m.live[sessionID]; ls != nil && ls.client == client {
		return ls.supervisorKey
	}
	return ""
}

// agentIsSilent handles an agent that didn't answer a call of one session in time. That session
// lets go of the process at once, so that its next message connects again. The process itself is
// stopped only if nobody else has work in it: some agents run every session in one process.
func (m *Manager) agentIsSilent(sessionID string, client *proxy.Client, supervisorKey string) {
	var streamID string
	m.liveMu.RLock()
	silent := m.live[sessionID]
	if silent != nil && silent.client == client {
		streamID = silent.streamID
	}
	m.liveMu.RUnlock()
	if streamID != "" {
		m.revokeHostServices(m.bgCtx, sessionID) // a turn that starts late can't act any more
		// Revocation can block while recovery publishes another stream, even
		// on the same shared client. Detach only the binding we observed.
		m.liveMu.Lock()
		if m.live[sessionID] == silent && silent.streamID == streamID {
			delete(m.live, sessionID)
		}
		m.liveMu.Unlock()
	}
	m.inBackground(func() {
		if supervisorKey != "" {
			defer m.supervisor.LockKey(supervisorKey)() // nobody joins the process meanwhile
		}
		idle, busy := m.releaseIdleSessions(client)
		slog.Warn("session: the agent didn't answer in time", "session_id", sessionID, "pid", client.PID(), "others_working", busy)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if busy {
			if streamID != "" {
				_, _ = client.SessionClose(ctx, sessionID, streamID)
			}
			return
		}
		for _, id := range idle {
			m.revokeHostServices(ctx, id)
		}
		_ = m.supervisor.StopClient(ctx, supervisorKey, client)
	})
}

// releaseIdleSessions detaches every session from a process, unless one of them has work in it.
func (m *Manager) releaseIdleSessions(client *proxy.Client) (idle []string, busy bool) {
	m.liveMu.Lock()
	defer m.liveMu.Unlock()
	busy = m.clientAttachRefs[client] > 0
	for id, ls := range m.live {
		if ls == nil || ls.client != client {
			continue
		}
		busy = busy || ls.activeTurnID != "" || m.hasRunningSidechat(id)
		idle = append(idle, id)
	}
	if busy {
		return nil, true
	}
	for _, id := range idle {
		delete(m.live, id)
	}
	delete(m.clientMeta, client)
	delete(m.clientRetireOnZero, client)
	return idle, false
}

func (m *Manager) hasRunningSidechat(parentID string) bool {
	var running bool
	_ = m.db.Reader().QueryRow(`SELECT EXISTS(SELECT 1 FROM sidechat_transients WHERE parent_session_id = ? AND state = 'running')`, parentID).Scan(&running)
	return running
}
