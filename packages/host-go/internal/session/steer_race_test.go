package session

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func waitForTurnReply(t *testing.T, evBus *bus.Bus, ch <-chan bus.Event, sessionID, wantText string) (turnNumber int) {
	t.Helper()
	sessCh, unsubSess := evBus.Subscribe("session:updated", 64)
	defer unsubSess()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	var matchedTurn int
	completed := false
	for !completed {
		select {
		case env, ok := <-ch:
			if !ok {
				t.Fatalf("event bus closed while waiting for %q on session %s", wantText, sessionID)
			}
			if env.SessionID != sessionID {
				continue
			}
			raw, err := json.Marshal(env.Payload)
			if err != nil {
				continue
			}
			var frame struct {
				Turn  int            `json:"turn"`
				Event string         `json:"event"`
				Data  map[string]any `json:"data"`
			}
			if err := json.Unmarshal(raw, &frame); err != nil {
				continue
			}
			if frame.Event == "message" {
				if text, _ := frame.Data["text"].(string); strings.Contains(text, wantText) {
					matchedTurn = frame.Turn
				}
			}
			if frame.Event == "state.turn-completed" && matchedTurn > 0 && frame.Turn == matchedTurn {
				completed = true
			}
		case <-timer.C:
			t.Fatalf("timed out waiting for completed turn with reply %q on session %s", wantText, sessionID)
		}
	}
	// Wait for finishTurnTransaction to commit and broadcast session:updated(status=done)
	// so post-commit assertions on tool_deliveries and queue state never race the commit.
	for {
		select {
		case env, ok := <-sessCh:
			if !ok {
				return matchedTurn
			}
			if env.SessionID != sessionID {
				continue
			}
			raw, err := json.Marshal(env.Payload)
			if err != nil {
				continue
			}
			var frame struct {
				Session struct {
					Status string `json:"status"`
				} `json:"session"`
			}
			if err := json.Unmarshal(raw, &frame); err != nil {
				continue
			}
			if frame.Session.Status == "done" {
				return matchedTurn
			}
		case <-timer.C:
			t.Fatalf("timed out waiting for session:updated(done) on session %s", sessionID)
		}
	}
}

func waitForQueueEmpty(t *testing.T, ctx context.Context, mgr *Manager, evBus *bus.Bus, sessionID string) {
	t.Helper()
	qCh, unsub := evBus.Subscribe("queue:updated", 64)
	defer unsub()
	if rem, _, err := mgr.ListQueue(ctx, sessionID); err == nil && len(rem) == 0 {
		return
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for {
		select {
		case env, ok := <-qCh:
			if !ok {
				return
			}
			if env.SessionID != sessionID {
				continue
			}
			if rem, _, err := mgr.ListQueue(ctx, sessionID); err == nil && len(rem) == 0 {
				return
			}
		case <-timer.C:
			rem, _, err := mgr.ListQueue(ctx, sessionID)
			t.Fatalf("timed out waiting for empty queue on session %s (len=%d err=%v)", sessionID, len(rem), err)
		}
	}
}

func TestSteerEndOfTurnRaceProxyTurnNotFoundQueuesAndDrains(t *testing.T) {
	ctx := context.Background()
	mgr, db, evBus, _, _ := newTestSessionEnv(t, "")
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "steer-race-proxy", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &ws.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}

	evCh, unsub := evBus.Subscribe("event", 128)
	defer unsub()

	turn1, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: sess.ID,
		Text:      "hold:steer-misses-turn",
	})
	if err != nil {
		t.Fatalf("start turn1: %v", err)
	}

	receipt, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID:  sess.ID,
		Text:       "follow up after finish",
		Busy:       "steer",
		DeliveryID: "deliv-steer-race-proxy",
	})
	if err != nil {
		t.Fatalf("steer during end-of-turn race must queue instead of failing: %v", err)
	}
	if receipt.State != "queued" || receipt.QueueID == "" {
		t.Fatalf("expected queued receipt, got %+v", receipt)
	}
	if receipt.DeliveryID != "deliv-steer-race-proxy" {
		t.Fatalf("expected preserved delivery_id, got %q", receipt.DeliveryID)
	}

	turn2Num := waitForTurnReply(t, evBus, evCh, sess.ID, "Reply: follow up after finish")
	if turn2Num <= turn1.TurnNumber {
		t.Fatalf("missed steer must execute in a new turn, got turn1=%d turn2=%d", turn1.TurnNumber, turn2Num)
	}
	waitForQueueEmpty(t, ctx, mgr, evBus, sess.ID)

	// Ensure turn1 had no user.steer event and the queue drained cleanly.
	var steerEvents int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM events WHERE session_id=? AND turn_id=? AND type='user.steer'`, sess.ID, turn1.TurnID).Scan(&steerEvents); err != nil {
		t.Fatal(err)
	}
	if steerEvents != 0 {
		t.Fatalf("expected 0 user.steer events on finished turn1, got %d", steerEvents)
	}

	var turn2ID string
	if err := db.Reader().QueryRowContext(ctx, `SELECT id FROM turns WHERE session_id=? AND turn_number=?`, sess.ID, turn2Num).Scan(&turn2ID); err != nil {
		t.Fatal(err)
	}
	// Original delivery record should advance to completed/running on turn2 (not stuck on turn1 or pre_dispatch_failed).
	var delivState, delivTurnID string
	if err := db.Reader().QueryRowContext(ctx, `SELECT state, COALESCE(turn_id, '') FROM tool_deliveries WHERE id=?`, "deliv-steer-race-proxy").Scan(&delivState, &delivTurnID); err != nil {
		t.Fatal(err)
	}
	if delivState != "completed" && delivState != "running" && delivState != "started" {
		t.Fatalf("expected delivery linked to turn2 in active/completed state, got state=%q turn=%q", delivState, delivTurnID)
	}
	if delivTurnID != turn2ID {
		t.Fatalf("expected delivery turn_id=%q, got %q", turn2ID, delivTurnID)
	}
}

func TestSteerEndOfTurnRaceHostFinishingQueuesWithoutSteeringDeadTurn(t *testing.T) {
	ctx := context.Background()
	mgr, db, evBus, _, _ := newTestSessionEnv(t, "")
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "steer-race-host", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &ws.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}

	evCh, unsub := evBus.Subscribe("event", 128)
	defer unsub()

	turn1, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: sess.ID,
		Text:      "hold:open",
	})
	if err != nil {
		t.Fatalf("start turn1: %v", err)
	}

	// Deterministically place turn1 in the finishing window (before activeTurnID is cleared).
	mgr.liveMu.Lock()
	ls := mgr.live[sess.ID]
	if ls == nil || ls.activeTurnID != turn1.TurnID {
		mgr.liveMu.Unlock()
		t.Fatalf("expected active turn %q", turn1.TurnID)
	}
	ls.finishingTurnID = turn1.TurnID
	mgr.liveMu.Unlock()

	receipt, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID:  sess.ID,
		Text:       "arrived while turn finishing",
		Busy:       "steer",
		DeliveryID: "deliv-steer-race-host",
	})
	if err != nil {
		t.Fatalf("steer while turn finishing must queue, got err: %v", err)
	}
	if receipt.State != "queued" || receipt.QueueID == "" {
		t.Fatalf("expected queued receipt, got %+v", receipt)
	}

	// TurnSteer must NOT have been applied to turn1.
	var steerEvents int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM events WHERE session_id=? AND turn_id=? AND type='user.steer'`, sess.ID, turn1.TurnID).Scan(&steerEvents); err != nil {
		t.Fatal(err)
	}
	if steerEvents != 0 {
		t.Fatalf("expected 0 user.steer events on finishing turn1, got %d", steerEvents)
	}

	// Now complete turn1 and trigger drain (matching handleProxyNotification).
	if err := mgr.finishTurnTransaction(ctx, sess.ID, turn1.TurnID, "completed", "completed", ""); err != nil {
		t.Fatalf("finishTurnTransaction: %v", err)
	}
	mgr.drainNextQueuedTurn(sess.ID)

	turn2Num := waitForTurnReply(t, evBus, evCh, sess.ID, "Reply: arrived while turn finishing")
	if turn2Num <= turn1.TurnNumber {
		t.Fatalf("expected queued turn2 > turn1, got %d <= %d", turn2Num, turn1.TurnNumber)
	}
}

func TestSteerEndOfTurnRaceTerminalDBRowBeforeLiveClearQueuesAndDrains(t *testing.T) {
	ctx := context.Background()
	mgr, db, evBus, _, _ := newTestSessionEnv(t, "")
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "steer-race-db", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &ws.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}

	evCh, unsub := evBus.Subscribe("event", 128)
	defer unsub()

	turn1, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: sess.ID,
		Text:      "hold:open",
	})
	if err != nil {
		t.Fatalf("start turn1: %v", err)
	}

	// Simulate the DB commit finishing turn1 right before liveSession.activeTurnID is cleared.
	mgr.writeMu.Lock()
	_, err = db.Writer().ExecContext(ctx, `UPDATE turns SET status='completed' WHERE id=? AND session_id=?`, turn1.TurnID, sess.ID)
	mgr.writeMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}

	receipt, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: sess.ID,
		Text:      "arrived after db commit",
		Busy:      "steer",
	})
	if err != nil {
		t.Fatalf("steer after DB turn completion must queue, got err: %v", err)
	}
	if receipt.State != "queued" || receipt.QueueID == "" {
		t.Fatalf("expected queued receipt, got %+v", receipt)
	}

	// Clear live activeTurnID as finishTurnTransaction does right after DB commit, then drain.
	mgr.liveMu.Lock()
	if ls := mgr.live[sess.ID]; ls != nil && ls.activeTurnID == turn1.TurnID {
		ls.activeTurnID = ""
		ls.activeTurnNumber = 0
	}
	mgr.liveMu.Unlock()
	mgr.drainNextQueuedTurn(sess.ID)

	turn2Num := waitForTurnReply(t, evBus, evCh, sess.ID, "Reply: arrived after db commit")
	if turn2Num <= turn1.TurnNumber {
		t.Fatalf("expected new turn2 > turn1, got %d <= %d", turn2Num, turn1.TurnNumber)
	}
}

func TestSendQueueNowEndOfTurnRacePreservesSingleDelivery(t *testing.T) {
	ctx := context.Background()
	mgr, db, evBus, _, _ := newTestSessionEnv(t, "")
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "steer-race-qnow", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &ws.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}

	evCh, unsub := evBus.Subscribe("event", 128)
	defer unsub()

	turn1, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: sess.ID,
		Text:      "hold:steer-misses-turn",
	})
	if err != nil {
		t.Fatalf("start turn1: %v", err)
	}
	if _, _, _, err := mgr.AddQueue(ctx, sess.ID, "queued head item", nil, nil, nil, ""); err != nil {
		t.Fatalf("AddQueue: %v", err)
	}

	mode, _, _, err := mgr.SendQueueNow(ctx, sess.ID, nil)
	if err != nil {
		t.Fatalf("SendQueueNow during end-of-turn race must not error: %v", err)
	}
	if mode != "queued" {
		t.Fatalf("expected mode=queued when steer misses finishing turn, got %q", mode)
	}

	turn2Num := waitForTurnReply(t, evBus, evCh, sess.ID, "Reply: queued head item")
	if turn2Num <= turn1.TurnNumber {
		t.Fatalf("expected turn2 > turn1, got %d <= %d", turn2Num, turn1.TurnNumber)
	}
	waitForQueueEmpty(t, ctx, mgr, evBus, sess.ID)

	var turnCount int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id=?`, sess.ID).Scan(&turnCount); err != nil {
		t.Fatal(err)
	}
	if turnCount != 2 {
		t.Fatalf("expected exactly 2 turns (no duplicate delivery), got %d", turnCount)
	}
}
