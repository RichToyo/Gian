package session

import "testing"

// Manual changes cannot detach a live reservation before its turn reaches SQLite.
func TestManualRotationRespectsReservedTurn(t *testing.T) {
	m, _, _, _, _ := newTestSessionEnv(t, "")
	const id = "reserved"
	committed := false
	commit := func() error { committed = true; return nil }
	for _, ls := range []*liveSession{{activeTurnID: "new"}, {finishingTurnID: "last"}, {stopWaitTurnID: "last"}} {
		m.liveMu.Lock()
		m.live[id] = ls
		m.liveMu.Unlock()
		if err := m.RotateIdleBotSession(t.Context(), id, commit); err != ErrSessionBusy || committed || m.getLiveSession(id) != ls {
			t.Fatalf("reserved session changed: %v", err)
		}
	}
	m.takeLiveSession(id)
	if err := m.RotateIdleBotSession(t.Context(), id, commit); err != nil || !committed {
		t.Fatalf("idle rotation: %v", err)
	}
}
