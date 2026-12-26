package session

import (
	"context"
	"testing"
)

type replacingIssuer struct {
	HostServiceIssuer
	replace func()
}

func (i replacingIssuer) RevokeSession(context.Context, string) error {
	i.replace()
	return nil
}

func TestSilentCleanupPreservesReplacementStream(t *testing.T) {
	e := newQueueEnv(t)
	id := e.sess.ID
	old := e.getLiveSession(id)
	replacement := &liveSession{client: old.client, streamID: "replacement", activeTurnID: "new-turn", supervisorKey: old.supervisorKey}

	// Model recovery publishing a new stream while revocation is in flight.
	e.SetHostServices(replacingIssuer{replace: func() {
		e.liveMu.Lock()
		defer e.liveMu.Unlock()
		e.live[id] = replacement
	}})
	e.agentIsSilent(id, old.client, old.supervisorKey)
	e.SetHostServices(nil)
	if e.getLiveSession(id) != replacement {
		t.Fatal("timeout cleanup detached the replacement turn")
	}
}
