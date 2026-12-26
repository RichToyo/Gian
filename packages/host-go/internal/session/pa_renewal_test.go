package session

import "testing"

// A live reservation precedes the SQLite turn. The database alone can
// still look idle, and must not be consulted to override that reservation.
func TestNativeRenewalNeverDetachesReservedTurn(t *testing.T) {
	m, db, _, _, _ := newTestSessionEnv(t, "")
	if _, err := db.Writer().ExecContext(t.Context(), `
		INSERT INTO sessions(id,executor,status,native_session_id) VALUES('reserved','fake','done','old');
		INSERT INTO pa_bots(id,name,session_id) VALUES('bot','Archivist','reserved');
		INSERT INTO turns(id,session_id,turn_number,status) VALUES('last','reserved',1,'completed');
		CREATE TRIGGER reject_rotation BEFORE UPDATE OF native_session_id ON sessions
		BEGIN SELECT RAISE(ABORT,'unexpected rotation'); END;
 `); err != nil {
		t.Fatal(err)
	}
	c := PARenewal{SessionID: "reserved", NativeID: "old", BotID: "bot", TurnID: "last", Reason: "daily"}
	for _, ls := range []*liveSession{{activeTurnID: "new"}, {finishingTurnID: "last"}, {stopWaitTurnID: "last"}} {
		m.liveMu.Lock()
		m.live[c.SessionID] = ls
		m.liveMu.Unlock()
		if err := m.RenewIdleBotSession(t.Context(), c); err != nil {
			t.Fatal(err)
		}
		if m.getLiveSession(c.SessionID) != ls {
			t.Fatal("detached a reserved stream")
		}
	}
	m.takeLiveSession(c.SessionID)
	if err := m.RenewIdleBotSession(t.Context(), c); err == nil {
		t.Fatal("idle control did not reach rotation")
	}
}
