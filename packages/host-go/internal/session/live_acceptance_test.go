package session

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func liveFixture(t *testing.T, env map[string]string) streamFixture {
	f := newStreamFixture(t, "")
	spawn := f.proxySpawner
	f.proxySpawner = func(ctx context.Context, s storage.Session, cwd string) (proxy.SpawnSpec, error) {
		spec, err := spawn(ctx, s, cwd)
		for k, v := range env {
			spec.EnvOptions.ExtraOverrides[k] = v
		}
		return spec, err
	}
	return f
}

func TestDelayedNativeSessionRestart(t *testing.T) {
	f := liveFixture(t, map[string]string{"GIAN_TEST_LAZY_NATIVE": "1"})
	ls := f.create("pi")
	if ls.nativeSessionID != "" {
		t.Fatal("unexpected initial ID")
	}
	turn := f.send("pi", "first")
	f.terminal("pi", turn, "completed")
	f.handleProxyNotification(&proxy.Notification{Client: ls.client, StreamID: ls.streamID, SessionID: "pi", Scope: proxy.ScopeSession, Method: proxy.NotifySessionUpdated, Data: proxy.SessionUpdatedData{NativeSession: &proxy.NativeSessionRef{ID: "pi-native"}}})
	if ls.nativeSessionID != "pi-native" {
		t.Fatal("missing live native ID")
	}
	if err := f.Close(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.Manager = restartTestManager(t, f.Manager)
	recovered, err := f.RecoverSession(t.Context(), "pi")
	if err != nil || derefStrPtr(recovered.NativeSessionID) != "pi-native" {
		t.Fatalf("resume: %+v %v", recovered, err)
	}
	log, err := os.ReadFile(f.log)
	if err != nil || !strings.Contains(string(log), "create pi stream-pi pi-native\n") {
		t.Fatalf("missing resume RPC: %s %v", log, err)
	}
}

func TestKilledCLIDirectSend(t *testing.T) {
	for _, code := range []string{"SESSION_STALE", "SESSION_CLOSED", "SESSION_NOT_FOUND"} {
		t.Run(code, func(t *testing.T) {
			f := liveFixture(t, map[string]string{"GIAN_TEST_STALE_START": code})
			f.create("direct")
			id := f.send("direct", "hello")
			f.terminal("direct", id, "completed")
			f.expectTrace(fmt.Sprintf("create direct stream-direct -\nstart direct stream-direct %s\nclose direct stream-direct -\ncreate direct stream-direct-2 native-direct\nstart direct stream-direct-2 %s\n", id, id))
		})
	}
}

func TestKilledCLIBeforeFirstNativePrompt(t *testing.T) {
	f := liveFixture(t, map[string]string{
		"GIAN_TEST_STALE_START":           "SESSION_STALE",
		"GIAN_TEST_REJECT_NATIVE_SESSION": "native-first",
	})
	f.create("first")
	f.terminal("first", f.send("first", "hello"), "completed")
}

func TestKilledCLIQueuedSend(t *testing.T) {
	for _, always := range []string{"0", "1"} {
		t.Run("always-stale-"+always, func(t *testing.T) {
			f := liveFixture(t, map[string]string{"GIAN_TEST_STALE_START": "SESSION_STALE", "GIAN_TEST_ALWAYS_STALE": always})
			f.create("queue")
			if _, _, _, err := f.AddQueue(t.Context(), "queue", "hello", nil, nil, nil, ""); err != nil {
				t.Fatal(err)
			}
			f.startQueue("queue", 0)
			waitUntil(t, 10*time.Second, func() bool {
				q, _, err := f.ListQueue(t.Context(), "queue")
				return err == nil && !f.hasActiveTurn("queue") && ((always == "1" && len(q) == 1 && q[0].HoldReason != "") || (always == "0" && len(q) == 0))
			}, "queue settlement")
			var messages, turns int
			if err := f.db.Reader().QueryRow("SELECT COUNT(*),(SELECT COUNT(*) FROM turns WHERE session_id='queue') FROM events WHERE session_id='queue' AND type='user_message'").Scan(&messages, &turns); err != nil || messages != 1 || turns != 1 {
				t.Fatalf("turns %d messages %d: %v", turns, messages, err)
			}
			log, err := os.ReadFile(f.log)
			if err != nil || strings.Count(string(log), "start queue ") != 2 {
				t.Fatalf("wrong retry count: %s %v", log, err)
			}
		})
	}
}

func TestForceRecoverHealthyConnector(t *testing.T) {
	f := liveFixture(t, nil)
	old := f.create("force")
	if _, err := f.recoverSession(t.Context(), "force", true); err != nil {
		t.Fatal(err)
	}
	fresh := f.getLiveSession("force")
	if fresh == nil || fresh == old || fresh.streamID == old.streamID || old.client.StreamReady("force", old.streamID) {
		t.Fatal("did not replace the healthy stream")
	}
	f.terminal("force", f.send("force", "hello"), "completed")
}

func TestForkFromBubbleNativeTurn(t *testing.T) {
	f := liveFixture(t, map[string]string{"GIAN_TEST_PROXY_DISABLE_CAPS": ""})
	ls := f.create("parent")
	id := f.send("parent", "hold:fork")
	f.handleProxyNotification(&proxy.Notification{Client: ls.client, Scope: proxy.ScopeTurn, Method: proxy.NotifyTurnCompleted, SessionID: "parent", StreamID: ls.streamID, TurnID: id, SourceTurnID: "native-turn", EventID: "end", Data: proxy.TurnCompletedData{StopReason: "completed"}})
	f.terminal("parent", id, "completed")
	input := ForkSessionInput{SourceSessionID: "parent", Name: "Branch", Anchor: ForkAnchorInput{Type: "turn", TurnID: id, SourceTurnID: "wrong"}}
	if _, _, err := f.ForkSession(t.Context(), input); err == nil {
		t.Fatal("accepted a mismatched anchor")
	}
	input.Anchor.SourceTurnID = "native-turn"
	if _, _, err := f.ForkSession(t.Context(), input); err != nil {
		t.Fatal(err)
	}
}

func TestQueuedSendDuringZCodeExit(t *testing.T) {
	f := liveFixture(t, map[string]string{"GIAN_TEST_STALE_START": "SESSION_STALE"})
	ls := f.create("exiting")
	first := f.send("exiting", "hold:before-crash")
	if _, _, _, err := f.AddQueue(t.Context(), "exiting", "queued once", nil, nil, nil, ""); err != nil {
		t.Fatal(err)
	}
	f.handleProxyNotification(&proxy.Notification{Client: ls.client, Scope: proxy.ScopeTurn, Method: proxy.NotifyTurnFailed, SessionID: "exiting", StreamID: ls.streamID, TurnID: first, SourceTurnID: "turn_first", EventID: "crash", Data: proxy.TurnFailedData{Error: proxy.RuntimeErrorData{Message: "CLI exited"}}})
	waitUntil(t, 10*time.Second, func() bool {
		q, _, err := f.ListQueue(t.Context(), "exiting")
		return err == nil && len(q) == 0 && !f.hasActiveTurn("exiting")
	}, "queued turn after CLI exit")
	var turns, messages, completed int
	if err := f.db.Reader().QueryRow("SELECT COUNT(*),SUM(status='completed'),(SELECT COUNT(*) FROM events WHERE session_id='exiting' AND type='user_message') FROM turns WHERE session_id='exiting'").Scan(&turns, &completed, &messages); err != nil || turns != 2 || completed != 1 || messages != 2 {
		t.Fatalf("turns=%d completed=%d messages=%d err=%v", turns, completed, messages, err)
	}
}

func TestZCodeLegacyForkUsesStoredAssistant(t *testing.T) {
	f := liveFixture(t, map[string]string{"GIAN_TEST_PROXY_DISABLE_CAPS": "", "GIAN_TEST_PROXY_PLUGIN_ID": "zcode"})
	if _, err := f.CreateSession(t.Context(), CreateSessionInput{ID: "legacy", Executor: "zcode"}); err != nil {
		t.Fatal(err)
	}
	ls := f.getLiveSession("legacy")
	id := f.send("legacy", "hold:fork")
	text := "answer"
	for _, n := range []*proxy.Notification{
		{Method: proxy.NotifyContentCompleted, EventID: "text", Data: proxy.ContentCompletedData{Kind: "text", ContentID: "msg_answer", Content: &text}},
		{Method: proxy.NotifyTurnCompleted, EventID: "done", Data: proxy.TurnCompletedData{StopReason: "completed"}},
	} {
		n.Client, n.Scope, n.SessionID, n.StreamID, n.TurnID, n.SourceTurnID = ls.client, proxy.ScopeTurn, "legacy", ls.streamID, id, "turn_old"
		f.handleProxyNotification(n)
	}
	f.terminal("legacy", id, "completed")
	for _, src := range []string{"msg_other", "turn_old", id, "msg_answer"} {
		_, origin, err := f.ForkSession(t.Context(), ForkSessionInput{SourceSessionID: "legacy", Anchor: ForkAnchorInput{Type: "turn", TurnID: id, SourceTurnID: src}})
		if src == "msg_other" {
			if err == nil {
				t.Fatal("accepted unrelated assistant")
			}
			continue
		}
		if err != nil || origin["source_turn_id"] != "msg_answer" {
			t.Fatalf("source=%s origin=%+v err=%v", src, origin, err)
		}
	}
}

func TestNestedForkAtGrandparentMessageRemapsTurnIDs(t *testing.T) {
	ctx := t.Context()
	f := liveFixture(t, map[string]string{"GIAN_TEST_PROXY_DISABLE_CAPS": ""})

	// 1. Session A: two completed turns via the real proxy subprocess.
	f.create("sess-a")
	turnA1 := f.send("sess-a", "grandparent-1")
	f.terminal("sess-a", turnA1, "completed")
	turnA2 := f.send("sess-a", "grandparent-2")
	f.terminal("sess-a", turnA2, "completed")

	// Give Turn 1 a distinct provider source_turn_id to verify provider lineage preservation
	// alongside Turn 2 whose source_turn_id equals turnA2.
	if _, err := f.db.Writer().ExecContext(ctx, `UPDATE turns SET source_turn_id = 'native-a1' WHERE session_id = 'sess-a' AND id = ?`, turnA1); err != nil {
		t.Fatalf("update turnA1 source_turn_id: %v", err)
	}
	if _, err := f.db.Writer().ExecContext(ctx, `
		UPDATE events SET data = ? WHERE session_id = 'sess-a' AND turn_id = ? AND type = 'state.turn-completed'
	`, `{"turnId":"`+turnA1+`","sourceTurnId":"native-a1","status":"completed"}`, turnA1); err != nil {
		t.Fatalf("update turnA1 state.turn-completed: %v", err)
	}

	// 2. Fork Session A -> Session B at head (copies Turn 1 and Turn 2).
	sessB, _, err := f.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: "sess-a",
		NewSessionID:    "sess-b",
		Name:            "Session B",
		Anchor:          ForkAnchorInput{Type: "head"},
	})
	if err != nil {
		t.Fatalf("fork A->B: %v", err)
	}

	findTurnCompleted := func(sessionID string, turnNumber int) EventRecord {
		t.Helper()
		evs, _, err := f.events.ListEvents(ctx, sessionID, ListEventsOptions{Limit: 200})
		if err != nil {
			t.Fatalf("ListEvents(%s): %v", sessionID, err)
		}
		for _, ev := range evs {
			if ev.Type == "state.turn-completed" && ev.TurnNumber == turnNumber {
				return ev
			}
		}
		t.Fatalf("session %s missing state.turn-completed for turn %d", sessionID, turnNumber)
		return EventRecord{}
	}

	var turnB1, srcB1, turnB2, srcB2 string
	if err := f.db.Reader().QueryRowContext(ctx, `SELECT id, source_turn_id FROM turns WHERE session_id = ? AND turn_number = 1`, sessB.ID).Scan(&turnB1, &srcB1); err != nil {
		t.Fatalf("query sess-b turn 1: %v", err)
	}
	if err := f.db.Reader().QueryRowContext(ctx, `SELECT id, source_turn_id FROM turns WHERE session_id = ? AND turn_number = 2`, sessB.ID).Scan(&turnB2, &srcB2); err != nil {
		t.Fatalf("query sess-b turn 2: %v", err)
	}
	if turnB1 == turnA1 || turnB2 == turnA2 {
		t.Fatalf("expected forked turns to allocate distinct turn IDs: B1=%s A1=%s B2=%s A2=%s", turnB1, turnA1, turnB2, turnA2)
	}
	if srcB1 != "native-a1" || srcB2 != turnA2 {
		t.Fatalf("sess-b source_turn_id lineage mismatch: srcB1=%q (want native-a1), srcB2=%q (want %q)", srcB1, srcB2, turnA2)
	}

	// Verify raw persisted data (preserveEnvelope: true) already has remapped turnId/call_id in SQLite
	// while preserving sourceTurnId verbatim (including when sourceTurnId == turnA2!).
	rawEvsB, _, err := f.events.ListEvents(ctx, sessB.ID, ListEventsOptions{preserveEnvelope: true, Limit: 200})
	if err != nil {
		t.Fatalf("ListEvents(raw sess-b): %v", err)
	}
	checkedStarted1, checkedCompleted1, checkedCompleted2 := false, false, false
	for _, ev := range rawEvsB {
		switch {
		case ev.TurnNumber == 1 && ev.Type == "state.turn-started":
			checkedStarted1 = true
			if got, _ := ev.Data["turnId"].(string); got != turnB1 {
				t.Fatalf("persisted state.turn-started data.turnId = %q, want %q (stale parent=%q)", got, turnB1, turnA1)
			}
			if ev.CallID != turnB1 {
				t.Fatalf("persisted state.turn-started call_id = %q, want %q", ev.CallID, turnB1)
			}
		case ev.TurnNumber == 1 && ev.Type == "state.turn-completed":
			checkedCompleted1 = true
			if got, _ := ev.Data["turnId"].(string); got != turnB1 {
				t.Fatalf("persisted state.turn-completed data.turnId = %q, want %q (stale parent=%q)", got, turnB1, turnA1)
			}
			if gotSrc, _ := ev.Data["sourceTurnId"].(string); gotSrc != "native-a1" {
				t.Fatalf("persisted state.turn-completed data.sourceTurnId = %q, want native-a1", gotSrc)
			}
			if ev.CallID != turnB1 {
				t.Fatalf("persisted state.turn-completed call_id = %q, want %q", ev.CallID, turnB1)
			}
		case ev.TurnNumber == 2 && ev.Type == "state.turn-completed":
			checkedCompleted2 = true
			if got, _ := ev.Data["turnId"].(string); got != turnB2 {
				t.Fatalf("persisted turn 2 state.turn-completed data.turnId = %q, want %q", got, turnB2)
			}
			if gotSrc, _ := ev.Data["sourceTurnId"].(string); gotSrc != turnA2 {
				t.Fatalf("persisted turn 2 state.turn-completed data.sourceTurnId = %q, want %q", gotSrc, turnA2)
			}
		}
	}
	if !checkedStarted1 || !checkedCompleted1 || !checkedCompleted2 {
		t.Fatalf("missing turn lifecycle events on sess-b: started1=%v completed1=%v completed2=%v", checkedStarted1, checkedCompleted1, checkedCompleted2)
	}

	// Verify Session A's original state.turn-completed was NOT mutated.
	evA1 := findTurnCompleted("sess-a", 1)
	if got, _ := evA1.Data["turnId"].(string); got != turnA1 {
		t.Fatalf("sess-a turn 1 data.turnId mutated to %q, want %q", got, turnA1)
	}
	evA2 := findTurnCompleted("sess-a", 2)
	if got, _ := evA2.Data["turnId"].(string); got != turnA2 {
		t.Fatalf("sess-a turn 2 data.turnId = %q, want %q", got, turnA2)
	}

	// Add a new turn (Turn 3) inside Session B before nested-forking at grandparent Turn 1.
	turnB3 := f.send(sessB.ID, "parent-3")
	f.terminal(sessB.ID, turnB3, "completed")

	// 3. Nested fork: Session B -> Session C anchored at grandparent Session A's Turn 1
	//    using the exact turnId & sourceTurnId advertised by Session B's state.turn-completed event.
	evB1 := findTurnCompleted(sessB.ID, 1)
	anchorTurnID, _ := evB1.Data["turnId"].(string)
	anchorSourceTurnID, _ := evB1.Data["sourceTurnId"].(string)
	if anchorTurnID != turnB1 || anchorSourceTurnID != "native-a1" {
		t.Fatalf("sess-b turn 1 anchor = (%q, %q), want (%q, %q)", anchorTurnID, anchorSourceTurnID, turnB1, "native-a1")
	}

	sessC, originC, err := f.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: sessB.ID,
		NewSessionID:    "sess-c",
		Name:            "Session C",
		Anchor: ForkAnchorInput{
			Type:         "turn",
			TurnID:       anchorTurnID,
			SourceTurnID: anchorSourceTurnID,
		},
	})
	if err != nil {
		t.Fatalf("nested fork B->C at grandparent turn failed: %v", err)
	}
	if originC["session_id"] != sessB.ID || originC["source_turn_id"] != "native-a1" {
		t.Fatalf("unexpected sess-c fork origin: %+v", originC)
	}

	var turnCountC int
	if err := f.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ?`, sessC.ID).Scan(&turnCountC); err != nil || turnCountC != 1 {
		t.Fatalf("sess-c expected exactly 1 turn (Turn 1 only), got count=%d err=%v", turnCountC, err)
	}
	var turnC1, srcC1 string
	if err := f.db.Reader().QueryRowContext(ctx, `SELECT id, source_turn_id FROM turns WHERE session_id = ? AND turn_number = 1`, sessC.ID).Scan(&turnC1, &srcC1); err != nil {
		t.Fatalf("query sess-c turn 1: %v", err)
	}
	if turnC1 == turnB1 || turnC1 == turnA1 || srcC1 != "native-a1" {
		t.Fatalf("sess-c turn 1 = (id=%q, src=%q), want distinct id and src=native-a1", turnC1, srcC1)
	}
	evC1 := findTurnCompleted(sessC.ID, 1)
	if got, _ := evC1.Data["turnId"].(string); got != turnC1 {
		t.Fatalf("sess-c turn 1 data.turnId = %q, want %q", got, turnC1)
	}
	if gotSrc, _ := evC1.Data["sourceTurnId"].(string); gotSrc != "native-a1" {
		t.Fatalf("sess-c turn 1 data.sourceTurnId = %q, want native-a1", gotSrc)
	}

	// 4. Backward compatibility: simulate a pre-fix forked session with stale ancestor data.turnId
	//    in SQLite, verify wire hydration heals data.turnId AND a subsequent fork heals persisted data.
	if _, err := f.db.Writer().ExecContext(ctx, `
		UPDATE events SET data = ? WHERE session_id = ? AND turn_id = ? AND type = 'state.turn-completed'
	`, `{"turnId":"`+turnA1+`","sourceTurnId":"native-a1","status":"completed"}`, sessC.ID, turnC1); err != nil {
		t.Fatalf("inject legacy stale turnId: %v", err)
	}
	healedWire := findTurnCompleted(sessC.ID, 1)
	if got, _ := healedWire.Data["turnId"].(string); got != turnC1 {
		t.Fatalf("wire hydration did not heal legacy stale turnId: got %q, want %q", got, turnC1)
	}
	sessD, _, err := f.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: sessC.ID,
		NewSessionID:    "sess-d",
		Name:            "Session D",
		Anchor: ForkAnchorInput{
			Type:         "turn",
			TurnID:       healedWire.Data["turnId"].(string),
			SourceTurnID: healedWire.Data["sourceTurnId"].(string),
		},
	})
	if err != nil {
		t.Fatalf("nested fork C->D from healed legacy anchor failed: %v", err)
	}
	var turnD1 string
	if err := f.db.Reader().QueryRowContext(ctx, `SELECT id FROM turns WHERE session_id = ? AND turn_number = 1`, sessD.ID).Scan(&turnD1); err != nil {
		t.Fatalf("query sess-d turn 1: %v", err)
	}
	rawEvsD, _, err := f.events.ListEvents(ctx, sessD.ID, ListEventsOptions{preserveEnvelope: true, Limit: 200})
	if err != nil {
		t.Fatalf("ListEvents(raw sess-d): %v", err)
	}
	healedPersisted := false
	for _, ev := range rawEvsD {
		if ev.Type == "state.turn-completed" && ev.TurnNumber == 1 {
			healedPersisted = true
			if got, _ := ev.Data["turnId"].(string); got != turnD1 {
				t.Fatalf("sess-d persisted data.turnId = %q, want %q", got, turnD1)
			}
			if gotSrc, _ := ev.Data["sourceTurnId"].(string); gotSrc != "native-a1" {
				t.Fatalf("sess-d persisted data.sourceTurnId = %q, want native-a1", gotSrc)
			}
		}
	}
	if !healedPersisted {
		t.Fatal("sess-d missing state.turn-completed event")
	}
}
