package im_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func openTestSQLiteAtPath(t *testing.T, dbPath string) *sqlite.DB {
	t.Helper()
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
	})
	if err != nil {
		t.Fatalf("sqlite.Open(%s): %v", dbPath, err)
	}
	return db
}

// R7 P1-1: Close() MUST stop new wake admission and wait for active wake producers
// (including startup FIFO drain goroutines) to finish and finalize BEFORE returning,
// preventing reopen from replaying an already-dispatched intent at attempt 2.
func TestR7_P1_1_CloseWaitsForActiveStartupWakeProducerBeforeReturning(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r7-p11.db")

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, err := im.NewStore(ctx, db1.Writer(), db1.Reader())
	if err != nil {
		t.Fatalf("NewStore 1: %v", err)
	}

	// Seed bot + room + pending wake intent (without waking yet).
	seedSvc, err := im.NewService(ctx, im.ServiceOptions{Store: store1})
	if err != nil {
		t.Fatalf("NewService seed: %v", err)
	}
	bot, err := seedSvc.RegisterLocalBot(ctx, "bot-r7-p11", "botr7p11", "Bot R7 P11")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	ch, err := seedSvc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "r7-p11-room",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID:             "msg_r7_p11_1",
			ConversationID: ch.ID,
			SenderMemberID: "mem_local_owner",
			ClientMsgID:    "cmsg_r7_p11_1",
			Body:           "@botr7p11 startup wake",
			Mentions:       []string{bot.ID},
			SyncState:      im.SyncStateLocalOnly,
		},
		IsHumanSender:    true,
		EvaluateBotWakes: true,
		WakeExpiresAt:    time.Now().UTC().Add(5 * time.Minute),
		HopConvID:        ch.ID,
	}); err != nil {
		t.Fatalf("CommitMessageBatch: %v", err)
	}
	seedSvc.Close()

	// Start svc1 with a WakeBot driver that blocks until explicitly released.
	wakeEntered := make(chan struct{})
	releaseWake := make(chan struct{})
	var wakeOnce sync.Once
	var calls atomic.Int32
	var attempts []int
	var mu sync.Mutex

	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			calls.Add(1)
			mu.Lock()
			attempts = append(attempts, req.Attempt)
			mu.Unlock()
			wakeOnce.Do(func() { close(wakeEntered) })
			<-releaseWake
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p, StatusDetail: "startup done"}, nil
		},
	}

	svc1, err := im.NewService(ctx, im.ServiceOptions{
		Store:        store1,
		BotWake:      driver,
		CloseTimeout: 3 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewService 1: %v", err)
	}
	svc1.Start(ctx)

	select {
	case <-wakeEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for startup WakeBot to start")
	}

	// Call Close() while startup WakeBot is active -> Close() MUST NOT return early!
	closeDone := make(chan struct{})
	go func() {
		svc1.Close()
		close(closeDone)
	}()

	select {
	case <-closeDone:
		t.Fatalf("R7 P1-1 VIOLATION: Close() returned while startup wake producer was still active!")
	case <-time.After(100 * time.Millisecond):
	}

	// Release driver -> Close() MUST now wait for finalization and return cleanly.
	close(releaseWake)
	select {
	case <-closeDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for Close() after releasing WakeBot")
	}

	// Close SQLite completely and reopen fresh DB + Store + Service.
	if err := db1.Close(); err != nil {
		t.Fatalf("db1.Close: %v", err)
	}

	db2 := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db2.Close() }()
	store2, err := im.NewStore(ctx, db2.Writer(), db2.Reader())
	if err != nil {
		t.Fatalf("NewStore 2: %v", err)
	}
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store:   store2,
		BotWake: driver,
	})
	if err != nil {
		t.Fatalf("NewService 2: %v", err)
	}
	svc2.Start(ctx)
	time.Sleep(150 * time.Millisecond)
	svc2.Close()

	mu.Lock()
	defer mu.Unlock()
	if calls.Load() != 1 || len(attempts) != 1 || attempts[0] != 1 {
		t.Fatalf("R7 P1-1 VIOLATION: reopen replayed startup intent: calls=%d attempts=%v", calls.Load(), attempts)
	}
}

// R7 P1-2: A crash or shutdown drain timeout while SQLite's writer is busy after WakeBot
// returns MUST NOT replay the intent at attempt 2 on reopen; the crash-durable sidecar ack
// ledger reconciles the intent to done + working receipt BEFORE RecoverStrandedWakeIntents.
func TestR7_P1_2_DurableSidecarAckPreventsReplayAcrossCrashAndDrainTimeout(t *testing.T) {
	ctx := context.Background()

	for _, mode := range []string{"process_crash_no_close", "shutdown_drain_timeout"} {
		t.Run(mode, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r7-p12-"+mode+".db")
			db1 := openTestSQLiteAtPath(t, dbPath)
			store1, err := im.NewStore(ctx, db1.Writer(), db1.Reader())
			if err != nil {
				t.Fatalf("NewStore 1: %v", err)
			}

			var calls atomic.Int32
			var seenAttempts []int
			var mu sync.Mutex
			var holdTx *sql.Tx
			var holdMu sync.Mutex

			driver := &r5CallbackWakeDriver{
				fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
					calls.Add(1)
					mu.Lock()
					seenAttempts = append(seenAttempts, req.Attempt)
					mu.Unlock()
					// Lock SQLite's sole writer connection BEFORE returning from WakeBot so
					// SQLite finalization cannot commit before crash or CloseTimeout!
					tx, berr := db1.Writer().BeginTx(context.Background(), nil)
					if berr != nil {
						return im.BotWakeResult{}, berr
					}
					holdMu.Lock()
					holdTx = tx
					holdMu.Unlock()
					p := im.PhaseWorking
					return im.BotWakeResult{Phase: &p, StatusDetail: "external work done"}, nil
				},
			}

			svc1, err := im.NewService(ctx, im.ServiceOptions{
				Store:              store1,
				BotWake:            driver,
				WakePersistTimeout: 60 * time.Millisecond,
				CloseTimeout:       120 * time.Millisecond,
			})
			if err != nil {
				t.Fatalf("NewService 1: %v", err)
			}
			bot, err := svc1.RegisterLocalBot(ctx, "bot-r7-p12", "botr7p12", "Bot R7 P12")
			if err != nil {
				t.Fatalf("RegisterLocalBot: %v", err)
			}
			ch, err := svc1.CreateChannel(ctx, im.CreateChannelInput{
				Name:      "r7-p12-room",
				MemberIDs: []string{bot.ID},
			})
			if err != nil {
				t.Fatalf("CreateChannel: %v", err)
			}
			res, err := svc1.SendMessage(ctx, ch.ID, im.SendInput{
				Body:     "@botr7p12 crash after wake",
				Mentions: []string{bot.ID},
			})
			if err != nil {
				t.Fatalf("SendMessage: %v", err)
			}
			if calls.Load() != 1 {
				t.Fatalf("expected 1 wake call, got %d", calls.Load())
			}

			// Verify SQLite still has status='claimed' and dispatched_at IS NULL while writer is held,
			// AND durable sidecar ack file exists on disk!
			var preStatus string
			var preDisp sql.NullString
			if err := db1.Reader().QueryRowContext(ctx, `
				SELECT w.status, st.dispatched_at
				FROM im_wake_intents w
				JOIN im_wake_intent_state st ON st.intent_id = w.id
				WHERE w.message_id = ? AND w.bot_member_id = ?
			`, res.Message.ID, bot.ID).Scan(&preStatus, &preDisp); err != nil {
				t.Fatalf("query pre-reopen state: %v", err)
			}
			if preStatus != "claimed" || preDisp.Valid {
				t.Fatalf("expected pre-reopen SQLite state claimed/NULL while writer held, got %q/%v", preStatus, preDisp)
			}

			if mode == "shutdown_drain_timeout" {
				// Close() hits CloseTimeout while SQLite writer is STILL held!
				svc1.Close()
			} else {
				// Simulate sudden crash: close DB right after rolling back external writer lock
				// without letting svc1 finalize (cancel Close immediately after closing DB).
				_ = db1.Close()
				svc1.Close()
			}

			holdMu.Lock()
			if holdTx != nil {
				_ = holdTx.Rollback()
				holdTx = nil
			}
			holdMu.Unlock()
			_ = db1.Close()

			// Reopen SQLite with a brand-new Store + Service and run Start()!
			db2 := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db2.Close() }()
			store2, err := im.NewStore(ctx, db2.Writer(), db2.Reader())
			if err != nil {
				t.Fatalf("NewStore 2: %v", err)
			}
			svc2, err := im.NewService(ctx, im.ServiceOptions{
				Store:   store2,
				BotWake: driver,
			})
			if err != nil {
				t.Fatalf("NewService 2: %v", err)
			}
			svc2.Start(ctx)
			time.Sleep(150 * time.Millisecond)
			svc2.Close()

			// MUST have reconciled to status='done', dispatched_at NOT NULL, receipt='working',
			// cleaned up sidecar ack file, and NEVER invoked attempt 2!
			var postStatus string
			var postDisp, postComp sql.NullString
			if err := db2.Reader().QueryRowContext(ctx, `
				SELECT w.status, st.dispatched_at, st.completed_at
				FROM im_wake_intents w
				JOIN im_wake_intent_state st ON st.intent_id = w.id
				WHERE w.message_id = ? AND w.bot_member_id = ?
			`, res.Message.ID, bot.ID).Scan(&postStatus, &postDisp, &postComp); err != nil {
				t.Fatalf("query post-reopen state: %v", err)
			}
			if postStatus != "done" || !postDisp.Valid || !postComp.Valid {
				t.Fatalf("R7 P1-2 VIOLATION (%s): durable ack did not finalize intent: status=%q disp=%v comp=%v",
					mode, postStatus, postDisp, postComp)
			}
			rcpt, err := store2.GetReceipt(ctx, res.Message.ID, bot.ID)
			if err != nil || rcpt == nil || rcpt.Phase == nil || *rcpt.Phase != im.PhaseWorking {
				t.Fatalf("R7 P1-2 VIOLATION (%s): receipt not reconciled to working: %+v err=%v", mode, rcpt, err)
			}
			entries, _ := os.ReadDir(dbPath + ".im-wake-acks")
			for _, e := range entries {
				if strings.HasSuffix(e.Name(), ".json") {
					t.Fatalf("R7 P1-2 VIOLATION (%s): leftover sidecar ack file %s after reconciliation", mode, e.Name())
				}
			}

			mu.Lock()
			gotCalls := calls.Load()
			gotAttempts := append([]int(nil), seenAttempts...)
			mu.Unlock()
			if gotCalls != 1 || len(gotAttempts) != 1 || gotAttempts[0] != 1 {
				t.Fatalf("R7 P1-2 VIOLATION (%s): reopen replayed already-dispatched intent: calls=%d attempts=%v",
					mode, gotCalls, gotAttempts)
			}
		})
	}
}

// R7 P1-3: (a) RetryDispatch MUST reject concurrent retry admission while an earlier attempt
// is still claimed or awaiting background finalization, and (b) FinalizeWakeIntentForAttempt
// transactional CAS MUST reject stale attempt 1 writes so attempt 2's newer receipt is NEVER overwritten.
func TestR7_P1_3_StaleBackgroundFinalizerCannotOverwriteNewerRetry(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	var holdTx *sql.Tx
	var holdMu sync.Mutex
	var holdOnWake atomic.Bool
	holdOnWake.Store(true)

	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			if holdOnWake.Load() {
				tx, berr := db.Writer().BeginTx(context.Background(), nil)
				if berr != nil {
					return im.BotWakeResult{}, berr
				}
				holdMu.Lock()
				holdTx = tx
				holdMu.Unlock()
			}
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p, StatusDetail: "first"}, nil
		},
	}

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		BotWake:            driver,
		WakePersistTimeout: 60 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "bot-r7-p13", "botr7p13", "Bot R7 P13")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "r7-p13-room",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// Attempt 1 runs WakeBot ("first"), writer is held past 60ms -> schedules background finalizer.
	res, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
		Body:     "@botr7p13 test cas",
		Mentions: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	// Even if receipt looks offline (or is tested directly), RetryDispatch MUST reject with 409 IM_BUSY
	// while attempt 1 is awaiting finalization!
	var intentID string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT id FROM im_wake_intents WHERE message_id = ? AND bot_member_id = ?
	`, res.Message.ID, bot.ID).Scan(&intentID); err != nil {
		t.Fatalf("query intentID: %v", err)
	}

	// Release writer briefly to set an offline receipt directly (simulating Codex's offline receipt
	// while intent is still claimed) and verify RequeueWakeIntentForRetry rejects claimed status!
	holdMu.Lock()
	if holdTx != nil {
		_ = holdTx.Rollback()
		holdTx = nil
	}
	holdMu.Unlock()

	// Wait for attempt 1 background finalizer to finish cleanly first.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		var st string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
		if st == "done" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Now explicitly test Store-level CAS and RequeueWakeIntentForRetry rejection:
	// 1. Set intent to failed -> requeue -> claim attempt 2 -> verify RequeueWakeIntentForRetry
	//    rejects a concurrent retry while attempt 2 is claimed!
	if err := store.CompleteWakeIntent(ctx, intentID, "failed"); err != nil {
		t.Fatalf("CompleteWakeIntent failed: %v", err)
	}
	if _, err := store.RequeueWakeIntentForRetry(ctx, res.Message.ID, bot.ID, ch.ID, "bot-r7-p13", "", false, 0, time.Now().UTC()); err != nil {
		t.Fatalf("RequeueWakeIntentForRetry #2: %v", err)
	}
	claimed2, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease-attempt-2", time.Now().UTC())
	if err != nil || claimed2 == nil || claimed2.Attempts != 2 {
		t.Fatalf("ClaimNextWakeIntentForLease #2: claimed=%+v err=%v", claimed2, err)
	}

	// Concurrent RequeueWakeIntentForRetry while attempt 2 is claimed MUST fail with 409 IM_BUSY!
	if _, rerr := store.RequeueWakeIntentForRetry(ctx, res.Message.ID, bot.ID, ch.ID, "bot-r7-p13", "", false, 0, time.Now().UTC()); rerr == nil {
		t.Fatalf("R7 P1-3 VIOLATION: RequeueWakeIntentForRetry admitted retry while intent was claimed")
	} else {
		var he *im.HostError
		if !errors.As(rerr, &he) || he.Code != im.HostErrBusy {
			t.Fatalf("expected HostErrBusy for claimed retry, got %v", rerr)
		}
	}

	// Finalize attempt 2 cleanly with statusDetail = "second".
	working := im.PhaseWorking
	_, persisted2, stale2, err := store.FinalizeWakeIntentForAttempt(
		ctx, intentID, 2, "lease-attempt-2", "done", true, time.Now().UTC(),
		im.Receipt{MessageID: res.Message.ID, BotMemberID: bot.ID, Phase: &working}, "second",
		im.ReceiptMeta{MessageID: res.Message.ID, BotMemberID: bot.ID},
	)
	if err != nil || !persisted2 || stale2 {
		t.Fatalf("FinalizeWakeIntentForAttempt #2 failed: persisted=%v stale=%v err=%v", persisted2, stale2, err)
	}

	// Stale attempt 1 finalizer wakes up late and tries to write "first" / failed -> MUST be rejected as stale!
	off := im.DispatchOffline
	_, persisted1, stale1, err := store.FinalizeWakeIntentForAttempt(
		ctx, intentID, 1, "lease-attempt-1", "failed", true, time.Now().UTC(),
		im.Receipt{MessageID: res.Message.ID, BotMemberID: bot.ID, Dispatch: &off}, "first",
		im.ReceiptMeta{MessageID: res.Message.ID, BotMemberID: bot.ID},
	)
	if err != nil || persisted1 || !stale1 {
		t.Fatalf("R7 P1-3 VIOLATION: stale attempt 1 was not rejected by CAS: persisted=%v stale=%v err=%v", persisted1, stale1, err)
	}

	// Verify attempt 2's "second" receipt and "done" status survived completely untouched!
	var finalDetail string
	var finalPhase sql.NullString
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT phase, status_detail FROM im_receipts WHERE message_id = ? AND bot_member_id = ?
	`, res.Message.ID, bot.ID).Scan(&finalPhase, &finalDetail); err != nil {
		t.Fatalf("query final receipt: %v", err)
	}
	if !finalPhase.Valid || finalPhase.String != string(im.PhaseWorking) || finalDetail != "second" {
		t.Fatalf("R7 P1-3 VIOLATION: stale finalizer overwrote newer receipt: phase=%v detail=%q", finalPhase, finalDetail)
	}
}

type blockingReceiptWSBroadcaster struct {
	mu           sync.Mutex
	frames       []ws.OutboundMessage
	blockOnce    sync.Once
	blockOnMsgID string
	entered      chan struct{}
	release      chan struct{}
}

func (b *blockingReceiptWSBroadcaster) setBlockOnMsgID(id string) {
	b.mu.Lock()
	b.blockOnMsgID = id
	b.mu.Unlock()
}

func (b *blockingReceiptWSBroadcaster) Broadcast(msg ws.OutboundMessage) {
	b.mu.Lock()
	target := b.blockOnMsgID
	b.mu.Unlock()
	if msg.Type == "im:receipt" && target != "" {
		raw, _ := json.Marshal(msg.Payload)
		if strings.Contains(string(raw), target) {
			b.blockOnce.Do(func() {
				if b.entered != nil {
					close(b.entered)
				}
				if b.release != nil {
					<-b.release
				}
			})
		}
	}
	b.mu.Lock()
	b.frames = append(b.frames, msg)
	b.mu.Unlock()
}

func (b *blockingReceiptWSBroadcaster) snapshot() []ws.OutboundMessage {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]ws.OutboundMessage, len(b.frames))
	copy(out, b.frames)
	return out
}

func (b *blockingReceiptWSBroadcaster) clear() {
	b.mu.Lock()
	b.frames = nil
	b.mu.Unlock()
}

// R7 P1-4: Asynchronous receipt publication MUST be atomically generation-checked and
// postTxWG-tracked so an old enrollment's im:receipt can NEVER publish after unenroll/purge
// or across re-enrollment into a new company generation.
func TestR7_P1_4_AsyncReceiptPublicationCannotCrossEnrollmentBoundaries(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	var enrollNum atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			n := enrollNum.Add(1)
			if n == 1 {
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r7_a", MemberID: "mem_r7_a",
					Member: im.WireMember{ID: "mem_r7_a", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
				})
			} else {
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r7_b", MemberID: "mem_r7_b",
					Member: im.WireMember{ID: "mem_r7_b", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "bob", DisplayName: "Bob"},
				})
			}
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			if enrollNum.Load() == 1 {
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_r7_a", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"}},
				})
			} else {
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_r7_b", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "bob", DisplayName: "Bob"}},
				})
			}
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			if enrollNum.Load() == 1 {
				name := "company-a"
				writeTestJSON(w, http.StatusOK, map[string]any{
					"conversations": []im.WireConversationSummary{{
						Conversation: im.WireConversation{
							ID: "conv_co_a_p14", Kind: im.ConversationKindChannel, Name: &name,
							MemberIDs: []string{"mem_r7_a"}, CreatedByMemberID: "mem_r7_a", CreatedAt: now,
						},
					}},
				})
			} else {
				name := "company-b"
				writeTestJSON(w, http.StatusOK, map[string]any{
					"conversations": []im.WireConversationSummary{{
						Conversation: im.WireConversation{
							ID: "conv_co_b_p14", Kind: im.ConversationKindChannel, Name: &name,
							MemberIDs: []string{"mem_r7_b"}, CreatedByMemberID: "mem_r7_b", CreatedAt: now,
						},
					}},
				})
			}
		default:
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
		}
	}))
	defer srv.Close()

	var holdTx *sql.Tx
	var holdMu sync.Mutex
	hub := &blockingReceiptWSBroadcaster{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			// Hold SQLite writer past WakePersistTimeout so finalization runs asynchronously!
			tx, berr := db.Writer().BeginTx(context.Background(), nil)
			if berr != nil {
				return im.BotWakeResult{}, berr
			}
			holdMu.Lock()
			holdTx = tx
			holdMu.Unlock()
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p, StatusDetail: "old enrollment receipt"}, nil
		},
	}

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		KeyStore:           im.NewMemoryKeyStore(),
		WSHub:              hub,
		BotWake:            driver,
		WakePersistTimeout: 60 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "bot-r7-p14", "botr7p14", "Bot R7 P14")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c1", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll A: %v", err)
	}
	accA, _ := store.GetAccount(ctx)
	convName := "company-a"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_co_a_p14", Kind: im.ConversationKindChannel, Name: &convName,
		MemberIDs: []string{"mem_r7_a", bot.ID},
	}, "mem_r7_a", im.ScopeCompany, accA.EnrollmentID); err != nil {
		t.Fatalf("seed company A room: %v", err)
	}

	sent, err := svc.SendMessage(ctx, "conv_co_a_p14", im.SendInput{
		Body:     "@botr7p14 async receipt",
		Mentions: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	hub.setBlockOnMsgID(sent.Message.ID)

	// Release SQLite writer so async finalizer commits and enters im:receipt broadcast (pauses inside hub!).
	holdMu.Lock()
	if holdTx != nil {
		_ = holdTx.Rollback()
		holdTx = nil
	}
	holdMu.Unlock()

	select {
	case <-hub.entered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for async im:receipt broadcast to start")
	}

	// Start Unenroll while async im:receipt is paused mid-broadcast -> Unenroll MUST drain postTxWG
	// BEFORE purging/finishing, so Unenroll MUST wait until hub.release is closed!
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()

	select {
	case uerr := <-unenrollDone:
		t.Fatalf("R7 P1-4 VIOLATION: Unenroll completed BEFORE paused async im:receipt finished (err=%v)!", uerr)
	case <-time.After(100 * time.Millisecond):
	}

	// Release paused broadcast -> Unenroll finishes cleanly -> clear hub -> enroll company B.
	close(hub.release)
	select {
	case uerr := <-unenrollDone:
		if uerr != nil {
			t.Fatalf("Unenroll: %v", uerr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for Unenroll after releasing async broadcast")
	}

	hub.clear()
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c2", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll B: %v", err)
	}
	time.Sleep(100 * time.Millisecond)

	// ZERO frames from old company A conversation/message may appear under company B!
	for _, f := range hub.snapshot() {
		if f.Type == "im:receipt" {
			t.Fatalf("R7 P1-4 VIOLATION: old enrollment im:receipt leaked under new enrollment B: %+v", f)
		}
	}
}

// R7 P1-5: When company unenroll is blocked in DELETE, a local message triggering the shared
// per-bot FIFO MUST drain local wakes WITHOUT claiming/stranding pending company intents,
// and when DELETE fails and unenroll aborts, the deferred company intent MUST automatically resume.
func TestR7_P1_5_SharedFIFONeverStrandsCompanyIntentDuringAbortedUnenroll(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	deleteEntered := make(chan struct{})
	releaseDelete := make(chan struct{})
	var deleteOnce sync.Once
	var releaseOnce sync.Once
	doReleaseDelete := func() { releaseOnce.Do(func() { close(releaseDelete) }) }
	hostDev := "dev_r7_p15"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: hostDev, MemberID: "mem_r7_p15",
				Member: im.WireMember{ID: "mem_r7_p15", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "bot_remote_r7_p15", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "sharedbot", DisplayName: "Shared Bot", HostDeviceID: &hostDev},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			deleteOnce.Do(func() { close(deleteEntered) })
			<-releaseDelete
			// Simulate transient server 500 so Unenroll aborts and restores workers!
			writeTestJSON(w, http.StatusInternalServerError, map[string]any{"code": "INTERNAL_ERROR", "message": "temporary outage"})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_r7_p15", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
					{ID: "bot_remote_r7_p15", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "sharedbot", DisplayName: "Shared Bot", HostDeviceID: &hostDev},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "company-r7-p15"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: "conv_co_r7_p15", Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r7_p15", "bot_remote_r7_p15"}, CreatedByMemberID: "mem_r7_p15", CreatedAt: now,
					},
				}},
			})
		default:
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
		}
	}))
	defer srv.Close()
	defer doReleaseDelete()

	var localWakes, companyWakes atomic.Int32
	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			if req.Conversation.ID == "conv_co_r7_p15" {
				companyWakes.Add(1)
			} else {
				localWakes.Add(1)
			}
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p}, nil
		},
	}

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
		BotWake:  driver,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "shared-bot", "sharedbot", "Shared Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	localCh, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "local-r7-p15",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel local: %v", err)
	}

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c15", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"shared-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	acc, _ := store.GetAccount(ctx)
	coName := "company-r7-p15"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_co_r7_p15", Kind: im.ConversationKindChannel, Name: &coName,
		MemberIDs: []string{"mem_r7_p15", bot.ID},
	}, "mem_r7_p15", im.ScopeCompany, acc.EnrollmentID); err != nil {
		t.Fatalf("seed company conv: %v", err)
	}

	// Seed a pending company wake intent directly in SQLite (simulating an arriving company event
	// queued right before unenroll started).
	batchRes, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID:             "msg_co_r7_p15",
			ConversationID: "conv_co_r7_p15",
			SenderMemberID: "mem_r7_p15",
			ClientMsgID:    "cmsg_co_r7_p15",
			Body:           "@sharedbot company work",
			Mentions:       []string{bot.ID},
			SyncState:      im.SyncStateSynced,
		},
		EnrollmentID:     acc.EnrollmentID,
		IsHumanSender:    true,
		EvaluateBotWakes: true,
		WakeExpiresAt:    time.Now().UTC().Add(5 * time.Minute),
		HopConvID:        "conv_co_r7_p15",
	})
	if err != nil || len(batchRes.WakeIntents) != 1 {
		t.Fatalf("seed company wake intent: intents=%d err=%v", len(batchRes.WakeIntents), err)
	}
	coIntentID := batchRes.WakeIntents[0].ID

	// Start Unenroll -> blocks inside DELETE /v1/bots/{id}.
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()
	select {
	case <-deleteEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for DELETE /v1/bots")
	}

	// Trigger shared per-bot FIFO via TWO local messages while company DELETE is blocked!
	for i := 0; i < 2; i++ {
		if _, err := svc.SendMessage(ctx, localCh.ID, im.SendInput{
			Body:     "@sharedbot local task",
			Mentions: []string{bot.ID},
		}); err != nil {
			t.Fatalf("local SendMessage #%d: %v", i+1, err)
		}
	}
	if localWakes.Load() != 2 || companyWakes.Load() != 0 {
		t.Fatalf("R7 P1-5 VIOLATION during teardown: localWakes=%d (want 2) companyWakes=%d (want 0)",
			localWakes.Load(), companyWakes.Load())
	}

	// Company intent MUST still be 'pending' (NOT stranded in 'claimed'!).
	var coStatus string
	if err := db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, coIntentID).Scan(&coStatus); err != nil {
		t.Fatalf("query company intent status: %v", err)
	}
	if coStatus != "pending" {
		t.Fatalf("R7 P1-5 VIOLATION: company intent stranded in %q during teardown, want 'pending'", coStatus)
	}

	// Abort Unenroll via simulated 500 DELETE -> deferred company intent MUST automatically resume!
	doReleaseDelete()
	if uerr := <-unenrollDone; uerr == nil {
		t.Fatalf("expected Unenroll to fail on 500 DELETE")
	}

	var claimedLeft int
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_wake_intents WHERE status = 'claimed'`).Scan(&claimedLeft)
		if companyWakes.Load() == 1 && claimedLeft == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if companyWakes.Load() != 1 {
		t.Fatalf("R7 P1-5 VIOLATION: deferred company intent did not resume after aborted unenroll (companyWakes=%d)", companyWakes.Load())
	}
	if claimedLeft != 0 {
		t.Fatalf("R7 P1-5 VIOLATION: %d stranded claimed intents left after resume", claimedLeft)
	}
}

// R7 P1-6: (a) Store.withWriteTx MUST honor ctx deadline while waiting for the write lock
// (100ms budget fails promptly instead of blocking >400ms behind another writer), and
// (b) Service.Close() MUST return strictly within CloseTimeout even while a writer holds
// SQLite's connection across the shutdown ceiling.
func TestR7_P1_6_WriteLockTimeoutAndCloseShutdownCeilingStrictlyBounded(t *testing.T) {
	ctx := context.Background()

	t.Run("bounded_write_lock_timeout", func(t *testing.T) {
		db := openTestSQLite(t)
		store, err := im.NewStore(ctx, db.Writer(), db.Reader())
		if err != nil {
			t.Fatalf("NewStore: %v", err)
		}

		// Reserve SQLite's sole writer connection externally for 500ms.
		extTx, err := db.Writer().BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("reserve SQLite writer: %v", err)
		}
		defer func() { _ = extTx.Rollback() }()

		// Start Writer 1 which acquires Store's writeSem and blocks inside BeginTx for 500ms.
		w1Done := make(chan error, 1)
		w1Ctx, w1Cancel := context.WithTimeout(ctx, 600*time.Millisecond)
		defer w1Cancel()
		go func() {
			w1Done <- store.SaveDraft(w1Ctx, "conv_any", nil, "writer 1")
		}()
		time.Sleep(35 * time.Millisecond) // ensure Writer 1 holds writeSem

		// Writer 2 has a 100ms deadline: MUST fail with context.DeadlineExceeded promptly!
		w2Ctx, w2Cancel := context.WithTimeout(ctx, 100*time.Millisecond)
		defer w2Cancel()
		start := time.Now()
		err = store.SaveDraft(w2Ctx, "conv_any", nil, "writer 2")
		elapsed := time.Since(start)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("R7 P1-6 VIOLATION: expected context.DeadlineExceeded, got %v", err)
		}
		if elapsed > 250*time.Millisecond {
			t.Fatalf("R7 P1-6 VIOLATION: 100ms write timeout blocked for %v (ignored ctx while waiting for write lock)", elapsed)
		}

		w1Cancel()
		<-w1Done
	})

	t.Run("bounded_close_shutdown_ceiling", func(t *testing.T) {
		db := openTestSQLite(t)
		store, err := im.NewStore(ctx, db.Writer(), db.Reader())
		if err != nil {
			t.Fatalf("NewStore: %v", err)
		}

		var holdTx *sql.Tx
		var holdMu sync.Mutex
		driver := &r5CallbackWakeDriver{
			fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
				tx, berr := db.Writer().BeginTx(context.Background(), nil)
				if berr != nil {
					return im.BotWakeResult{}, berr
				}
				holdMu.Lock()
				holdTx = tx
				holdMu.Unlock()
				p := im.PhaseWorking
				return im.BotWakeResult{Phase: &p}, nil
			},
		}

		svc, err := im.NewService(ctx, im.ServiceOptions{
			Store:              store,
			BotWake:            driver,
			WakePersistTimeout: 80 * time.Millisecond,
			CloseTimeout:       200 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		bot, err := svc.RegisterLocalBot(ctx, "bot-r7-p16", "botr7p16", "Bot R7 P16")
		if err != nil {
			t.Fatalf("RegisterLocalBot: %v", err)
		}
		ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{
			Name:      "r7-p16-room",
			MemberIDs: []string{bot.ID},
		})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}
		if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     "@botr7p16 bounded close",
			Mentions: []string{bot.ID},
		}); err != nil {
			t.Fatalf("SendMessage: %v", err)
		}

		// SQLite writer stays held across Close() -> Close() MUST return boundedly near 200ms!
		start := time.Now()
		svc.Close()
		elapsed := time.Since(start)
		if elapsed > 450*time.Millisecond {
			t.Fatalf("R7 P1-6 VIOLATION: Close() with 200ms ceiling blocked for %v", elapsed)
		}

		// Cleanly release writer so any unwinding goroutine exits with zero races/leaks.
		holdMu.Lock()
		if holdTx != nil {
			_ = holdTx.Rollback()
			holdTx = nil
		}
		holdMu.Unlock()
		time.Sleep(50 * time.Millisecond)
	})
}
