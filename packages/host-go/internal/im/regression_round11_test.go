package im_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// TestR11_P1_1_SubprocessHelper is invoked by TestR11_P1_1_CrossProcessFlockPreventsOlderAttemptOverwritingNewerAttempt
// as an independent OS process to race attempt-1 and attempt-2 writes against the same ledger.
func TestR11_P1_1_SubprocessHelper(t *testing.T) {
	if os.Getenv("GIAN_R11_HELPER") != "1" {
		return
	}
	dbPath := os.Getenv("GIAN_R11_DB")
	intentID := os.Getenv("GIAN_R11_INTENT")
	attempt, err := strconv.Atoi(os.Getenv("GIAN_R11_ATTEMPT"))
	if err != nil || dbPath == "" || intentID == "" {
		t.Fatalf("invalid helper env")
	}
	lease := os.Getenv("GIAN_R11_LEASE")
	startUnixNano, _ := strconv.ParseInt(os.Getenv("GIAN_R11_BARRIER_NS"), 10, 64)

	ctx := context.Background()
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	// Spin briefly until the shared wall-clock barrier so both OS processes collide!
	for time.Now().UnixNano() < startUnixNano {
		time.Sleep(500 * time.Microsecond)
	}

	working := im.PhaseWorking
	ack := im.WakeDispatchAck{
		IntentID:       intentID,
		ConversationID: "conv_r11_xproc",
		MessageID:      "msg_r11_xproc",
		BotMemberID:    "bot_r11_xproc",
		Attempt:        attempt,
		LeaseOwner:     lease,
		Status:         "done",
		Dispatched:     true,
		DispatchedAt:   im.FormatTimestamp(time.Now().UTC()),
		Receipt:        im.Receipt{MessageID: "msg_r11_xproc", BotMemberID: "bot_r11_xproc", Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		StatusDetail:   fmt.Sprintf("from-attempt-%d", attempt),
		Meta:           im.ReceiptMeta{MessageID: "msg_r11_xproc", BotMemberID: "bot_r11_xproc"},
	}
	for i := 0; i < 40; i++ {
		if err := store.RecordWakeDispatchAck(ack); err != nil {
			t.Fatalf("RecordWakeDispatchAck attempt %d iter %d: %v", attempt, i, err)
		}
	}
}

// R11-P1-1: Independent OS processes concurrently recording attempt 1 and attempt 2 against
// the same ledger directory MUST serialize via OS flock so attempt 1 NEVER overwrites attempt 2!
func TestR11_P1_1_CrossProcessFlockPreventsOlderAttemptOverwritingNewerAttempt(t *testing.T) {
	ctx := context.Background()
	for trial := 0; trial < 6; trial++ {
		dbPath := filepath.Join(t.TempDir(), fmt.Sprintf("r11-p11-%d.db", trial))
		ackDir := dbPath + ".im-wake-acks"
		db := openTestSQLiteAtPath(t, dbPath)
		if _, err := im.NewStore(ctx, db.Writer(), db.Reader()); err != nil {
			_ = db.Close()
			t.Fatalf("init store: %v", err)
		}
		_ = db.Close()

		intentID := fmt.Sprintf("wake_xproc_%d", trial)
		barrier := time.Now().Add(120 * time.Millisecond).UnixNano()

		runProc := func(attempt int, lease string) *exec.Cmd {
			cmd := exec.Command(os.Args[0], "-test.run=^TestR11_P1_1_SubprocessHelper$")
			cmd.Env = append(os.Environ(),
				"GIAN_R11_HELPER=1",
				"GIAN_R11_DB="+dbPath,
				"GIAN_R11_INTENT="+intentID,
				fmt.Sprintf("GIAN_R11_ATTEMPT=%d", attempt),
				"GIAN_R11_LEASE="+lease,
				fmt.Sprintf("GIAN_R11_BARRIER_NS=%d", barrier),
			)
			return cmd
		}

		c1 := runProc(1, "proc_lease_1")
		c2 := runProc(2, "proc_lease_2")
		if err := c1.Start(); err != nil {
			t.Fatalf("start proc 1: %v", err)
		}
		if err := c2.Start(); err != nil {
			_ = c1.Process.Kill()
			t.Fatalf("start proc 2: %v", err)
		}
		err1 := c1.Wait()
		err2 := c2.Wait()
		if err1 != nil || err2 != nil {
			t.Fatalf("trial %d helper failed: err1=%v err2=%v", trial, err1, err2)
		}

		raw, err := os.ReadFile(filepath.Join(ackDir, intentID+".json"))
		if err != nil {
			t.Fatalf("trial %d read final ack: %v", trial, err)
		}
		var finalAck im.WakeDispatchAck
		if err := json.Unmarshal(raw, &finalAck); err != nil {
			t.Fatalf("trial %d unmarshal final ack: %v", trial, err)
		}
		if finalAck.Attempt != 2 || finalAck.LeaseOwner != "proc_lease_2" {
			t.Fatalf("R11-P1-1 VIOLATION (trial %d): older attempt 1 overwrote attempt 2 across processes: got attempt=%d lease=%q",
				trial, finalAck.Attempt, finalAck.LeaseOwner)
		}
	}
}

// R11-P1-2: RecordStart MUST fail closed with ErrWakeDispatchConflict on both conflicting
// same-attempt lease AND older attempt, and Service MUST NEVER call WakeBot when RecordStart
// discovers a newer/conflicting on-disk marker!
func TestR11_P1_2_ConflictingAndStaleDispatchStartMarkersFailClosedBeforeWakeBot(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r11-p12.db")
	ackDir := dbPath + ".im-wake-acks"
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()

	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	// 1. Existing attempt-2 marker MUST reject both conflicting lease (attempt 2) AND older attempt (1)!
	if err := store.RecordWakeDispatchStart("wake_r11_p12_direct", "", 2, "lease_owner_a"); err != nil {
		t.Fatalf("initial RecordStart: %v", err)
	}
	if err := store.RecordWakeDispatchStart("wake_r11_p12_direct", "", 2, "lease_owner_b"); !errors.Is(err, im.ErrWakeDispatchConflict) {
		t.Fatalf("R11-P1-2 VIOLATION: conflicting same-attempt lease allowed: err=%v", err)
	}
	if err := store.RecordWakeDispatchStart("wake_r11_p12_direct", "", 1, "lease_owner_c"); !errors.Is(err, im.ErrWakeDispatchConflict) {
		t.Fatalf("R11-P1-2 VIOLATION: older attempt-1 RecordStart returned err=%v (want ErrWakeDispatchConflict)", err)
	}
	rawMarker, err := os.ReadFile(filepath.Join(ackDir, "wake_r11_p12_direct.dispatching"))
	if err != nil || !strings.Contains(string(rawMarker), `"lease_owner":"lease_owner_a"`) {
		t.Fatalf("R11-P1-2 VIOLATION: existing attempt-2 marker was modified: %s err=%v", string(rawMarker), err)
	}

	// 2. Pending SQLite attempt-1 intent discovering a newer on-disk attempt-2 marker MUST NEVER reach WakeBot!
	var wakes atomic.Int32
	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			wakes.Add(1)
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p}, nil
		},
	}
	svcSetup, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	bot, _ := svcSetup.RegisterLocalBot(ctx, "bot-r11-p12", "botr11p12", "Bot P12")
	ch, _ := svcSetup.CreateChannel(ctx, im.CreateChannelInput{Name: "r11-p12", MemberIDs: []string{bot.ID}})
	batch, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r11_p12", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r11_p12", Body: "@botr11p12 stale", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	if err != nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed batch: %v", err)
	}
	intentID := batch.WakeIntents[0].ID
	svcSetup.Close()

	// Plant a newer attempt-2 .dispatching marker on disk while SQLite still has pending attempt 0->1.
	if err := store.RecordWakeDispatchStart(intentID, "", 2, "newer_lease"); err != nil {
		t.Fatalf("plant attempt-2 marker: %v", err)
	}

	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, BotWake: driver})
	svc.Start(ctx)
	time.Sleep(150 * time.Millisecond)
	svc.Close()

	if wakes.Load() != 0 {
		t.Fatalf("R11-P1-2 VIOLATION: older attempt-1 pending intent reached WakeBot (%d times) despite newer attempt-2 marker!", wakes.Load())
	}
	var st string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
	if st != "ambiguous" {
		t.Fatalf("R11-P1-2 VIOLATION: expected conflicting intent status='ambiguous', got %q", st)
	}
	rawAfter, err := os.ReadFile(filepath.Join(ackDir, intentID+".dispatching"))
	if err != nil || !strings.Contains(string(rawAfter), `"lease_owner":"newer_lease"`) {
		t.Fatalf("R11-P1-2 VIOLATION: newer attempt-2 marker lost or overwritten: %s err=%v", string(rawAfter), err)
	}
}

// R11-P1-3: Both live and background finalizers MUST carry the exact recorded SHA-256 digest
// so replacing the ack with different content (even with identical attempt & lease!) is NEVER
// deleted, AND oversized (> 1 MiB) ack files MUST be rejected instead of silently truncated!
func TestR11_P1_3_LiveAndBackgroundDigestCleanupAndOversizedRejection(t *testing.T) {
	ctx := context.Background()

	for _, mode := range []string{"live", "background"} {
		t.Run(mode, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r11-p13-"+mode+".db")
			ackDir := dbPath + ".im-wake-acks"
			db := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db.Close() }()
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

			inWake := make(chan string, 1)
			releaseWake := make(chan struct{})
			var relOnce sync.Once
			release := func() { relOnce.Do(func() { close(releaseWake) }) }
			defer release()

			driver := &r5CallbackWakeDriver{
				fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
					inWake <- req.IntentID
					<-releaseWake
					p := im.PhaseWorking
					return im.BotWakeResult{Phase: &p, StatusDetail: "original-payload"}, nil
				},
			}
			svc, _ := im.NewService(ctx, im.ServiceOptions{
				Store:              store,
				BotWake:            driver,
				WakePersistTimeout: 70 * time.Millisecond,
				CloseTimeout:       1 * time.Second,
			})
			bot, _ := svc.RegisterLocalBot(ctx, "bot-r11-13", "botr1113", "Bot 13")
			ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r11-13", MemberIDs: []string{bot.ID}})

			sendDone := make(chan error, 1)
			go func() {
				_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
					Body: "@botr1113 digest", ClientMsgID: "cmsg_r11_13_" + mode, Mentions: []string{bot.ID},
				})
				sendDone <- serr
			}()

			var intentID string
			select {
			case intentID = <-inWake:
			case <-time.After(3 * time.Second):
				t.Fatalf("WakeBot did not start")
			}

			// Reserve SQLite writer BEFORE releasing WakeBot so RecordWakeDispatchAckWithDigest
			// writes the original ack on disk while FinalizeWakeIntentStrictDetailed blocks!
			wconn, _ := db.Writer().Conn(ctx)
			_, _ = wconn.ExecContext(ctx, `BEGIN IMMEDIATE`)
			release()

			ackPath := filepath.Join(ackDir, intentID+".json")
			deadline := time.Now().Add(2 * time.Second)
			var origRaw []byte
			for time.Now().Before(deadline) {
				if raw, rerr := os.ReadFile(ackPath); rerr == nil && len(raw) > 0 {
					origRaw = raw
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			if len(origRaw) == 0 {
				_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
				_ = wconn.Close()
				t.Fatalf("original ack file never appeared")
			}

			// Replace the ack file on disk with DIFFERENT StatusDetail but IDENTICAL attempt & lease!
			var replaced im.WakeDispatchAck
			if err := json.Unmarshal(origRaw, &replaced); err != nil {
				_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
				_ = wconn.Close()
				t.Fatalf("unmarshal orig: %v", err)
			}
			replaced.StatusDetail = "replacement-different-content"
			repRaw, _ := json.Marshal(replaced)
			if err := os.WriteFile(ackPath, repRaw, 0o600); err != nil {
				_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
				_ = wconn.Close()
				t.Fatalf("write replacement: %v", err)
			}

			if mode == "background" {
				// Hold writer past WakePersistTimeout so live finalize fails and background finalizer runs!
				time.Sleep(110 * time.Millisecond)
			}
			_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
			_ = wconn.Close()

			select {
			case serr := <-sendDone:
				if serr != nil {
					t.Fatalf("SendMessage: %v", serr)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("SendMessage did not finish")
			}
			svc.Close()

			// The replacement ack file MUST STILL EXIST because its SHA-256 digest differed!
			afterRaw, err := os.ReadFile(ackPath)
			if err != nil {
				t.Fatalf("R11-P1-3 VIOLATION (%s): finalizer deleted replacement ack with different content: %v", mode, err)
			}
			if !strings.Contains(string(afterRaw), "replacement-different-content") {
				t.Fatalf("R11-P1-3 VIOLATION (%s): replacement ack content altered: %s", mode, string(afterRaw))
			}
		})
	}

	// Oversized (> 1 MiB) ack file modified beyond 1 MiB MUST NOT match digest or silently truncate!
	t.Run("oversized_beyond_1mib_rejected", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r11-p13-big.db")
		ackDir := dbPath + ".im-wake-acks"
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
		svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
		bot, _ := svc.RegisterLocalBot(ctx, "bot-r11-big", "botr11big", "Bot Big")
		ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r11-big", MemberIDs: []string{bot.ID}})
		b, _ := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary: im.Message{
				ID: "msg_r11_big", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
				ClientMsgID: "cmsg_r11_big", Body: "@botr11big big", Mentions: []string{bot.ID},
				SyncState: im.SyncStateLocalOnly,
			},
			IsHumanSender: true, EvaluateBotWakes: true,
			WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
		})
		claim, _ := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_big", time.Now().UTC())
		if claim == nil || len(b.WakeIntents) != 1 {
			t.Fatalf("seed big claim failed")
		}
		svc.Close()

		if err := os.MkdirAll(ackDir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		working := im.PhaseWorking
		baseAck := im.WakeDispatchAck{
			IntentID: claim.ID, ConversationID: ch.ID, MessageID: "msg_r11_big", BotMemberID: bot.ID,
			Attempt: 1, LeaseOwner: "lease_big", Status: "done", Dispatched: true,
			DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
			Receipt:      im.Receipt{MessageID: "msg_r11_big", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
			Meta:         im.ReceiptMeta{MessageID: "msg_r11_big", BotMemberID: bot.ID},
		}
		raw, _ := json.Marshal(baseAck)
		// Pad past 1 MiB with trailing whitespace + byte beyond 1 MiB!
		padded := append(raw, []byte(strings.Repeat(" ", (1<<20)+64))...)
		if err := os.WriteFile(filepath.Join(ackDir, claim.ID+".json"), padded, 0o600); err != nil {
			t.Fatalf("write oversized ack: %v", err)
		}

		reconciled, err := store.ReconcileDurableWakeAcks(ctx)
		if err != nil {
			t.Fatalf("ReconcileDurableWakeAcks: %v", err)
		}
		if reconciled != 0 {
			t.Fatalf("R11-P1-3 VIOLATION: oversized (>1 MiB) ack was silently truncated and reconciled (%d)!", reconciled)
		}
		var st string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, claim.ID).Scan(&st)
		if st != "ambiguous" {
			t.Fatalf("R11-P1-3 VIOLATION: oversized ack expected status='ambiguous', got %q", st)
		}
	})
}

// R11-P1-4: A FIFO named unit.dispatching (with zero writers) MUST NOT block RecordStart,
// Record, DeleteStartMatching, or Inspect — all MUST return ErrUnsafeAckPath immediately!
func TestR11_P1_4_FIFOEntryNeverBlocksLedgerOperations(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r11-p14.db")
	ackDir := dbPath + ".im-wake-acks"
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := syscall.Mkfifo(filepath.Join(ackDir, "unit.dispatching"), 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}

	done := make(chan error, 1)
	go func() {
		done <- store.RecordWakeDispatchStart("unit", "", 1, "lease_fifo")
	}()

	select {
	case err := <-done:
		if !errors.Is(err, im.ErrUnsafeAckPath) {
			t.Fatalf("R11-P1-4 VIOLATION: RecordWakeDispatchStart on FIFO expected ErrUnsafeAckPath, got %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatalf("R11-P1-4 VIOLATION: RecordWakeDispatchStart blocked indefinitely on FIFO unit.dispatching!")
	}

	// Verify Inspect / ReconcileDurableWakeAcks also returns immediately with ErrUnsafeAckPath!
	recDone := make(chan error, 1)
	go func() {
		_, rerr := store.ReconcileDurableWakeAcks(ctx)
		recDone <- rerr
	}()
	select {
	case err := <-recDone:
		if !errors.Is(err, im.ErrUnsafeAckPath) {
			t.Fatalf("R11-P1-4 VIOLATION: ReconcileDurableWakeAcks on FIFO expected ErrUnsafeAckPath, got %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatalf("R11-P1-4 VIOLATION: ReconcileDurableWakeAcks blocked indefinitely on FIFO!")
	}
}

// R11-P1-5: All 3 duplicate top-level intent_id JSON variants (valid duplicate-key JSON,
// duplicate keys with field-type error, and truncated duplicate-key JSON) MUST protect ALL
// top-level intent_id values and NEVER allow attempt-2 replay of the original intent!
func TestR11_P1_5_DuplicateTopLevelIntentIDKeysNeverPermitReplay(t *testing.T) {
	variants := []struct {
		name  string
		build func(realID, decoyID, convID, msgID, botID string) []byte
	}{
		{
			name: "valid_duplicate_keys_real_first",
			build: func(realID, decoyID, convID, msgID, botID string) []byte {
				ts := im.FormatTimestamp(time.Now().UTC())
				return []byte(fmt.Sprintf(
					`{"intent_id":%q,"intent_id":%q,"conversation_id":%q,"message_id":%q,"bot_member_id":%q,"attempt":1,"lease_owner":"dead-lease","status":"done","dispatched":true,"dispatched_at":%q,"receipt":{"message_id":%q,"bot_member_id":%q},"meta":{"message_id":%q,"bot_member_id":%q}}`,
					realID, decoyID, convID, msgID, botID, ts, msgID, botID, msgID, botID,
				))
			},
		},
		{
			name: "duplicate_keys_with_field_type_error_real_second",
			build: func(realID, decoyID, convID, msgID, botID string) []byte {
				return []byte(fmt.Sprintf(
					`{"intent_id":%q,"attempt":"1","intent_id":%q,"conversation_id":%q,"message_id":%q,"bot_member_id":%q}`,
					decoyID, realID, convID, msgID, botID,
				))
			},
		},
		{
			name: "truncated_duplicate_keys_real_second",
			build: func(realID, decoyID, convID, msgID, botID string) []byte {
				return []byte(fmt.Sprintf(
					`{"intent_id":%q,"nested":{"intent_id":"wake_ignored"},"intent_id":%q,"attempt":`,
					decoyID, realID,
				))
			},
		},
	}

	for _, tc := range variants {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			dbPath := filepath.Join(t.TempDir(), "r11-p15-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"

			db1 := openTestSQLiteAtPath(t, dbPath)
			store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
			svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
			botA, _ := svc1.RegisterLocalBot(ctx, "bot-r11-15a", "botr1115a", "Bot A")
			botB, _ := svc1.RegisterLocalBot(ctx, "bot-r11-15b", "botr1115b", "Bot B")
			ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r11-15", MemberIDs: []string{botA.ID, botB.ID}})

			_, _ = store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r11_15_real", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r11_15_real", Body: "@botr1115a dup", Mentions: []string{botA.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
			})
			_, _ = store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r11_15_decoy", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r11_15_decoy", Body: "@botr1115b decoy", Mentions: []string{botB.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
			})
			cReal, _ := store1.ClaimNextWakeIntentForLease(ctx, botA.ID, "dead-lease", time.Now().UTC())
			cDecoy, _ := store1.ClaimNextWakeIntentForLease(ctx, botB.ID, "dead-lease", time.Now().UTC())
			if cReal == nil || cDecoy == nil {
				t.Fatalf("seed claims failed")
			}
			svc1.Close()
			_ = db1.Close()

			if err := os.MkdirAll(ackDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			raw := tc.build(cReal.ID, cDecoy.ID, ch.ID, "msg_r11_15_real", botA.ID)
			if err := os.WriteFile(filepath.Join(ackDir, "wrong_id.json"), raw, 0o600); err != nil {
				t.Fatalf("write wrong_id.json: %v", err)
			}

			var wakes atomic.Int32
			driver := &r5CallbackWakeDriver{
				fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
					wakes.Add(1)
					p := im.PhaseWorking
					return im.BotWakeResult{Phase: &p}, nil
				},
			}
			db2 := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db2.Close() }()
			store2, _ := im.NewStore(ctx, db2.Writer(), db2.Reader())
			svc2, _ := im.NewService(ctx, im.ServiceOptions{Store: store2, BotWake: driver})
			svc2.Start(ctx)
			time.Sleep(150 * time.Millisecond)
			svc2.Close()

			if wakes.Load() != 0 {
				t.Fatalf("R11-P1-5 VIOLATION (%s): duplicate-key ack replayed %d wakes!", tc.name, wakes.Load())
			}
			var stReal, stDecoy string
			_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, cReal.ID).Scan(&stReal)
			_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, cDecoy.ID).Scan(&stDecoy)
			if stReal != "ambiguous" || stDecoy != "ambiguous" {
				t.Fatalf("R11-P1-5 VIOLATION (%s): expected BOTH top-level intents ambiguous, got real=%q decoy=%q",
					tc.name, stReal, stDecoy)
			}
		})
	}
}

// R11-P1-6: With 256 temporary ledger artifacts and a 5ms CloseTimeout, once Close() returns,
// ZERO additional ledger files may be unlinked afterward, Unenroll MUST return 409 IM_BUSY
// retaining the clearing marker, and next-start recovery MUST finish clearing all files to 0!
func TestR11_P1_6_LedgerPurgeStopsImmediatelyOnCloseWithZeroPostCloseDeletions(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r11-p16.db")
	ackDir := dbPath + ".im-wake-acks"
	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r11_p16", MemberID: "mem_r11_p16",
				Member: im.WireMember{ID: "mem_r11_p16", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r11_p16", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	baseKS := im.NewMemoryKeyStore()
	deleteFinished := make(chan struct{})
	var armDel atomic.Bool
	ks := &hookKeyStore{
		inner: baseKS,
		onDelete: func() error {
			if armDel.Load() {
				close(deleteFinished)
			}
			return nil
		},
	}

	svc1, _ := im.NewService(ctx, im.ServiceOptions{
		Store:        store1,
		KeyStore:     ks,
		CloseTimeout: 5 * time.Millisecond,
	})
	if _, err := svc1.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// Seed 256 temporary company artifacts in ackDir!
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir ackDir: %v", err)
	}
	for i := 0; i < 256; i++ {
		name := fmt.Sprintf("wake_co_%03d.deadbeef.tmp", i)
		if err := os.WriteFile(filepath.Join(ackDir, name), []byte(`{"enrollment_id":"enr_x"}`), 0o600); err != nil {
			t.Fatalf("write tmp %d: %v", i, err)
		}
	}

	armDel.Store(true)
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc1.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()

	select {
	case <-deleteFinished:
	case <-time.After(3 * time.Second):
		t.Fatalf("Unenroll did not reach keys.Delete")
	}

	// Trigger Close() right as PurgeCompany begins removing the 256 artifacts!
	time.Sleep(500 * time.Microsecond)
	svc1.Close()

	// Snapshot remaining file count IMMEDIATELY after Close() returns!
	entriesAtClose, err := os.ReadDir(ackDir)
	if err != nil {
		t.Fatalf("ReadDir at Close: %v", err)
	}
	countAtClose := len(entriesAtClose)

	// Wait for Unenroll goroutine to exit and settle, then verify ZERO additional files vanished!
	var uerr error
	select {
	case uerr = <-unenrollDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("Unenroll did not exit")
	}
	time.Sleep(100 * time.Millisecond)

	entriesLater, err := os.ReadDir(ackDir)
	if err != nil {
		t.Fatalf("ReadDir later: %v", err)
	}
	countLater := len(entriesLater)
	if countLater != countAtClose {
		t.Fatalf("R11-P1-6 VIOLATION: ledger purge kept deleting files AFTER Close() returned (%d -> %d)!",
			countAtClose, countLater)
	}

	if countAtClose > 0 {
		var he *im.HostError
		if !errors.As(uerr, &he) || he.Code != im.HostErrBusy {
			t.Fatalf("R11-P1-6 VIOLATION: interrupted Unenroll expected 409 IM_BUSY, got %v", uerr)
		}
		acc, _ := store1.GetAccount(ctx)
		if acc == nil || acc.ClearingMarker == "" {
			t.Fatalf("R11-P1-6 VIOLATION: clearing marker was not retained after interrupted purge")
		}
	}
	_ = db1.Close()

	// Next-start recovery MUST complete clearing all remaining artifacts to 0!
	db2 := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db2.Close() }()
	store2, _ := im.NewStore(ctx, db2.Writer(), db2.Reader())
	svc2, err := im.NewService(ctx, im.ServiceOptions{Store: store2, KeyStore: baseKS})
	if err != nil {
		t.Fatalf("next-start recovery NewService: %v", err)
	}
	defer svc2.Close()

	entriesRecovered, err := os.ReadDir(ackDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ReadDir recovered: %v", err)
	}
	if len(entriesRecovered) != 0 {
		t.Fatalf("R11-P1-6 VIOLATION: next-start recovery left %d artifacts in ackDir", len(entriesRecovered))
	}
}

// R11-P2-2: Caller-first cancellation (plain OR wrapped context.Canceled) issued BEFORE Close()
// MUST preserve context.Canceled (NEVER 409 IM_BUSY), AND unrelated SQLite errors while a
// closing cause exists MUST NOT be misclassified as 409 IM_BUSY!
func TestR11_P2_2_CallerFirstCancellationAndSQLiteErrorsNotMisclassifiedAs409Busy(t *testing.T) {
	ctx := context.Background()

	// 1. Plain & wrapped caller-first cancellation issued BEFORE Close() MUST preserve context.Canceled!
	for _, wrapped := range []bool{false, true} {
		name := "plain_caller_first_cancel"
		if wrapped {
			name = "wrapped_caller_first_cancel"
		}
		t.Run(name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r11-p22-"+name+".db")
			db := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db.Close() }()
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
					writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
						DeviceID: "dev_p22", MemberID: "mem_p22",
						Member: im.WireMember{ID: "mem_p22", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
					})
				case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
					writeTestJSON(w, http.StatusOK, map[string]any{
						"members": []im.WireMember{{ID: "mem_p22", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
					})
				case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
					writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
				default:
					writeTestJSON(w, http.StatusOK, map[string]any{})
				}
			}))
			defer srv.Close()

			svc, _ := im.NewService(ctx, im.ServiceOptions{
				Store:        store,
				KeyStore:     im.NewMemoryKeyStore(),
				CloseTimeout: 150 * time.Millisecond,
			})
			if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c22", DeviceLabel: "Mac"}); err != nil {
				t.Fatalf("Enroll: %v", err)
			}

			// Reserve SQLite writer so RegisterLocalBot blocks on SQLite!
			wconn, _ := db.Writer().Conn(ctx)
			_, _ = wconn.ExecContext(ctx, `BEGIN IMMEDIATE`)

			callerCtx, cancelCaller := context.WithCancelCause(ctx)
			errCh := make(chan error, 1)
			go func() {
				_, rerr := svc.RegisterLocalBot(callerCtx, "bot-p22-cfirst", "botp22cf", "Bot CF")
				errCh <- rerr
			}()
			time.Sleep(50 * time.Millisecond)

			// Cancel caller FIRST (before Close!), then run Close()!
			if wrapped {
				cancelCaller(fmt.Errorf("caller explicitly aborted: %w", context.Canceled))
			} else {
				cancelCaller(context.Canceled)
			}
			time.Sleep(30 * time.Millisecond)
			svc.Close()

			_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
			_ = wconn.Close()

			err := <-errCh
			var he *im.HostError
			if errors.As(err, &he) && he.Code == im.HostErrBusy {
				t.Fatalf("R11-P2-2 VIOLATION (%s): caller-first cancellation was rewritten to 409 IM_BUSY: %v", name, err)
			}
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("R11-P2-2 VIOLATION (%s): expected context.Canceled preserved, got %v", name, err)
			}
		})
	}

	// 2. Unrelated SQLite error during PullRemoteState/Enroll MUST NOT be normalized to 409 IM_BUSY
	// even if Close() runs concurrently and attaches a closing cause to opCtx!
	t.Run("sqlite_error_not_swallowed_by_closing_cause", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r11-p22-sqlerr.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		// Inject a SQLite trigger that raises a genuine DB error on im_accounts insert.
		if _, err := db.Writer().ExecContext(ctx, `
			CREATE TRIGGER trg_r11_p22_abort BEFORE INSERT ON im_accounts
			BEGIN SELECT RAISE(ABORT, 'simulated sqlite storage fault'); END;
		`); err != nil {
			t.Fatalf("create trigger: %v", err)
		}

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && r.URL.Path == "/v1/enroll" {
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_p22_db", MemberID: "mem_p22_db",
					Member: im.WireMember{ID: "mem_p22_db", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
				return
			}
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}))
		defer srv.Close()

		svc, _ := im.NewService(ctx, im.ServiceOptions{
			Store:    store,
			KeyStore: im.NewMemoryKeyStore(),
		})
		defer svc.Close()

		_, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c22db", DeviceLabel: "Mac"})
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrUnavailable || !strings.Contains(err.Error(), "simulated sqlite storage fault") {
			t.Fatalf("R11-P2-2 VIOLATION: genuine SQLite error was misclassified: got %v", err)
		}
	})
}
