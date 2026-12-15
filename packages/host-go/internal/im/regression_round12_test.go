package im_test

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// R12-P1-1: Holding an exclusive flock on the ledger directory while SendMessage blocks in
// RecordStart and Close() completes (5ms deadline) MUST result in ZERO WakeBot calls and ZERO
// late WS frames after flock release, AND a canceled Unenroll blocked on flock MUST abort fast!
func TestR12_P1_1_ContendedFlockNeverRunsWakeBotAfterCloseAndUnenrollAbortsFast(t *testing.T) {
	ctx := context.Background()

	t.Run("local_send_blocked_on_flock_never_wakes_or_broadcasts_after_close", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r12-p11-send.db")
		ackDir := dbPath + ".im-wake-acks"
		if err := os.MkdirAll(ackDir, 0o700); err != nil {
			t.Fatalf("mkdir ackDir: %v", err)
		}

		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
		hub := &captureWSBroadcaster{}

		var wakes atomic.Int32
		driver := &r5CallbackWakeDriver{
			fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
				wakes.Add(1)
				p := im.PhaseWorking
				return im.BotWakeResult{Phase: &p}, nil
			},
		}
		svc, _ := im.NewService(ctx, im.ServiceOptions{
			Store:        store,
			WSHub:        hub,
			BotWake:      driver,
			CloseTimeout: 5 * time.Millisecond,
		})
		bot, _ := svc.RegisterLocalBot(ctx, "bot-r12-11", "botr1211", "Bot 12-11")
		ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r12-11", MemberIDs: []string{bot.ID}})

		// Hold exclusive OS flock on ackDir so RecordStartCtx blocks on contended flock!
		lockDir, err := os.Open(ackDir)
		if err != nil {
			t.Fatalf("open ackDir: %v", err)
		}
		if err := syscall.Flock(int(lockDir.Fd()), syscall.LOCK_EX); err != nil {
			_ = lockDir.Close()
			t.Fatalf("flock ackDir: %v", err)
		}
		unlocked := false
		unlockFlock := func() {
			if !unlocked {
				unlocked = true
				_ = syscall.Flock(int(lockDir.Fd()), syscall.LOCK_UN)
				_ = lockDir.Close()
			}
		}
		defer unlockFlock()

		sendDone := make(chan error, 1)
		go func() {
			_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
				Body: "@botr1211 flock test", ClientMsgID: "cmsg_r12_11", Mentions: []string{bot.ID},
			})
			sendDone <- serr
		}()

		// Give SendMessage time to commit message and block inside RecordStartCtx on flock.
		time.Sleep(40 * time.Millisecond)

		svc.Close()
		wsAfterClose := len(hub.snapshot())

		// Release flock; SendMessage must finish WITHOUT calling WakeBot or emitting late WS frames!
		unlockFlock()
		select {
		case <-sendDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("SendMessage did not exit after Close + flock release")
		}
		time.Sleep(50 * time.Millisecond)

		if wakes.Load() != 0 {
			t.Fatalf("R12-P1-1 VIOLATION: WakeBot invoked %d times AFTER Close()!", wakes.Load())
		}
		if gotWS := len(hub.snapshot()); gotWS != wsAfterClose {
			t.Fatalf("R12-P1-1 VIOLATION: emitted %d late WS frames AFTER Close()!", gotWS-wsAfterClose)
		}
	})

	t.Run("unenroll_blocked_on_flock_aborts_immediately_on_close", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r12-p11-unenroll.db")
		ackDir := dbPath + ".im-wake-acks"
		if err := os.MkdirAll(ackDir, 0o700); err != nil {
			t.Fatalf("mkdir ackDir: %v", err)
		}
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r12_11u", MemberID: "mem_r12_11u",
					Member: im.WireMember{ID: "mem_r12_11u", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_r12_11u", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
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
			CloseTimeout: 30 * time.Millisecond,
		})
		if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c12u", DeviceLabel: "Mac"}); err != nil {
			t.Fatalf("Enroll: %v", err)
		}

		// Hold exclusive OS flock on ackDir BEFORE Unenroll enters PurgeCompany!
		lockDir, _ := os.Open(ackDir)
		_ = syscall.Flock(int(lockDir.Fd()), syscall.LOCK_EX)
		defer func() {
			_ = syscall.Flock(int(lockDir.Fd()), syscall.LOCK_UN)
			_ = lockDir.Close()
		}()

		uErrCh := make(chan error, 1)
		go func() {
			_, uerr := svc.Unenroll(ctx, true)
			uErrCh <- uerr
		}()
		time.Sleep(40 * time.Millisecond)

		closeStart := time.Now()
		svc.Close()
		select {
		case uerr := <-uErrCh:
			elapsed := time.Since(closeStart)
			if elapsed > 120*time.Millisecond {
				t.Fatalf("R12-P1-1 VIOLATION: canceled Unenroll stayed blocked on flock for %v!", elapsed)
			}
			var he *im.HostError
			if !errors.As(uerr, &he) || he.Code != im.HostErrBusy {
				t.Fatalf("R12-P1-1 VIOLATION: expected 409 IM_BUSY, got %v", uerr)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatalf("R12-P1-1 VIOLATION: canceled Unenroll remained blocked indefinitely on flock!")
		}
	})
}

// R12-P1-2: A 'pending' SQLite wake intent coexisting with a valid newer attempt-2 ack MUST
// be quarantined to 'ambiguous' with its acknowledgment preserved on disk (NEVER deleted as
// superseded and NEVER dispatched by startup FIFO)!
func TestR12_P1_2_RecoveryQuarantinesPendingIntentWithSupersedingAckNoReplay(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r12-p12.db")
	ackDir := dbPath + ".im-wake-acks"

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
	bot, _ := svc1.RegisterLocalBot(ctx, "bot-r12-12", "botr1212", "Bot 12-12")
	ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r12-12", MemberIDs: []string{bot.ID}})

	batch, err := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r12_12", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r12_12", Body: "@botr1212 pending+ack", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	if err != nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed batch: %v", err)
	}
	intentID := batch.WakeIntents[0].ID

	// SQLite row remains 'pending' while a valid newer attempt-2 ack exists on disk!
	working := im.PhaseWorking
	if err := store1.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: intentID, ConversationID: ch.ID, MessageID: "msg_r12_12", BotMemberID: bot.ID,
		Attempt: 2, LeaseOwner: "other_lease_2", Status: "done", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_r12_12", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_r12_12", BotMemberID: bot.ID},
	}); err != nil {
		t.Fatalf("RecordWakeDispatchAck: %v", err)
	}
	svc1.Close()
	_ = db1.Close()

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
		t.Fatalf("R12-P1-2 VIOLATION: pending intent with superseding ack dispatched %d times!", wakes.Load())
	}
	var st string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
	if st != "ambiguous" {
		t.Fatalf("R12-P1-2 VIOLATION: expected quarantined status='ambiguous', got %q", st)
	}
	if _, err := os.Stat(filepath.Join(ackDir, intentID+".json")); err != nil {
		t.Fatalf("R12-P1-2 VIOLATION: superseding acknowledgment was deleted: %v", err)
	}
}

// R12-P1-3: RecordStart MUST fail closed on (a) duplicate-key marker ("attempt":9,"attempt":1),
// (b) malformed ack with string "attempt":"1", and (c) already-acknowledged matching attempt/lease!
func TestR12_P1_3_RecordStartRefusesDamagedProvenanceAndAlreadyAcknowledgedAttempt(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r12-p13.db")
	ackDir := dbPath + ".im-wake-acks"
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	// (a) Duplicate attempt field (9 then 1) in .dispatching marker!
	dupMarker := `{"intent_id":"wake_r12_dup","attempt":9,"attempt":1,"lease_owner":"lease_dup"}`
	if err := os.WriteFile(filepath.Join(ackDir, "wake_r12_dup.dispatching"), []byte(dupMarker), 0o600); err != nil {
		t.Fatalf("write dup marker: %v", err)
	}
	if err := store.RecordWakeDispatchStart("wake_r12_dup", "", 1, "lease_dup"); !errors.Is(err, im.ErrWakeDispatchConflict) {
		t.Fatalf("R12-P1-3(a) VIOLATION: duplicate-attempt marker accepted by RecordStart: err=%v", err)
	}

	// (b) Malformed .json ack with string-valued attempt ("attempt":"1")!
	badAck := `{"intent_id":"wake_r12_badack","attempt":"1","lease_owner":"lease_x","status":"done","dispatched":true}`
	if err := os.WriteFile(filepath.Join(ackDir, "wake_r12_badack.json"), []byte(badAck), 0o600); err != nil {
		t.Fatalf("write bad ack: %v", err)
	}
	if err := store.RecordWakeDispatchStart("wake_r12_badack", "", 1, "lease_x"); !errors.Is(err, im.ErrWakeDispatchConflict) {
		t.Fatalf("R12-P1-3(b) VIOLATION: malformed string-attempt ack accepted by RecordStart: err=%v", err)
	}

	// (c) Already-acknowledged matching attempt & lease!
	working := im.PhaseWorking
	if err := store.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: "wake_r12_acked", ConversationID: "conv_1", MessageID: "msg_1", BotMemberID: "bot_1",
		Attempt: 1, LeaseOwner: "lease_same", Status: "done", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_1", BotMemberID: "bot_1", Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_1", BotMemberID: "bot_1"},
	}); err != nil {
		t.Fatalf("RecordWakeDispatchAck: %v", err)
	}
	if err := store.RecordWakeDispatchStart("wake_r12_acked", "", 1, "lease_same"); !errors.Is(err, im.ErrWakeDispatchConflict) {
		t.Fatalf("R12-P1-3(c) VIOLATION: already-acknowledged matching attempt/lease accepted by RecordStart: err=%v", err)
	}
}

// R12-P1-4: An existing oversized (> 1 MiB) acknowledgment MUST NOT be overwritten by an older
// attempt's RecordWithDigest — ErrOversizedAckFile MUST propagate and leave the file intact!
func TestR12_P1_4_OversizedExistingAckNeverOverwrittenByOlderAttempt(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r12-p14.db")
	ackDir := dbPath + ".im-wake-acks"
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	working := im.PhaseWorking
	att2 := im.WakeDispatchAck{
		IntentID: "wake_r12_big", ConversationID: "conv_1", MessageID: "msg_1", BotMemberID: "bot_1",
		Attempt: 2, LeaseOwner: "lease_2", Status: "done", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_1", BotMemberID: "bot_1", Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_1", BotMemberID: "bot_1"},
	}
	raw2, _ := json.Marshal(att2)
	// Pad to exact 1,048,577 bytes (1 MiB + 1 byte)!
	padLen := (1 << 20) + 1 - len(raw2)
	oversized := append(raw2, []byte(strings.Repeat(" ", padLen))...)
	ackPath := filepath.Join(ackDir, "wake_r12_big.json")
	if err := os.WriteFile(ackPath, oversized, 0o600); err != nil {
		t.Fatalf("write oversized: %v", err)
	}

	att1 := att2
	att1.Attempt = 1
	att1.LeaseOwner = "lease_1"
	_, recorded, err := store.RecordWakeDispatchAckWithDigest(att1)
	if !errors.Is(err, im.ErrOversizedAckFile) || recorded {
		t.Fatalf("R12-P1-4 VIOLATION: oversized existing ack was overwritten or accepted: recorded=%v err=%v", recorded, err)
	}
	after, rerr := os.ReadFile(ackPath)
	if rerr != nil || len(after) != (1<<20)+1 {
		t.Fatalf("R12-P1-4 VIOLATION: existing oversized file was altered: len=%d err=%v", len(after), rerr)
	}
}

// R12-P1-5: Streaming scanner MUST preserve ALL top-level intent identities even across
// (a) unrelated extreme numeric fields like 1e400, and (b) mixed-case keys like INTENT_ID!
func TestR12_P1_5_ScannerPreservesIdentitiesAcross1e400AndMixedCaseKeys(t *testing.T) {
	variants := []struct {
		name             string
		filename         string
		expectDecoyAmbig bool
		build            func(realID, decoyID, convID, msgID, botID string) []byte
	}{
		{
			name:             "duplicate_ids_separated_by_1e400",
			filename:         "wrong_id.json",
			expectDecoyAmbig: true,
			build: func(realID, decoyID, convID, msgID, botID string) []byte {
				return []byte(fmt.Sprintf(
					`{"intent_id":%q,"huge":1e400,"intent_id":%q,"conversation_id":%q,"message_id":%q,"bot_member_id":%q,"attempt":1,"lease_owner":"dead-lease"}`,
					decoyID, realID, convID, msgID, botID,
				))
			},
		},
		{
			name:             "mixed_case_INTENT_ID",
			filename:         "wrong_id.json",
			expectDecoyAmbig: false,
			build: func(realID, _ string, convID, msgID, botID string) []byte {
				ts := im.FormatTimestamp(time.Now().UTC())
				return []byte(fmt.Sprintf(
					`{"INTENT_ID":%q,"conversation_id":%q,"message_id":%q,"bot_member_id":%q,"attempt":1,"lease_owner":"dead-lease","status":"done","dispatched":true,"dispatched_at":%q,"receipt":{"message_id":%q,"bot_member_id":%q},"meta":{"message_id":%q,"bot_member_id":%q}}`,
					realID, convID, msgID, botID, ts, msgID, botID, msgID, botID,
				))
			},
		},
	}

	for _, tc := range variants {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			dbPath := filepath.Join(t.TempDir(), "r12-p15-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"

			db1 := openTestSQLiteAtPath(t, dbPath)
			store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
			svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
			botA, _ := svc1.RegisterLocalBot(ctx, "bot-r12-15a", "botr1215a", "Bot A")
			botB, _ := svc1.RegisterLocalBot(ctx, "bot-r12-15b", "botr1215b", "Bot B")
			ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r12-15", MemberIDs: []string{botA.ID, botB.ID}})

			_, _ = store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r12_15_real", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r12_15_real", Body: "@botr1215a scan", Mentions: []string{botA.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
			})
			_, _ = store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r12_15_decoy", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r12_15_decoy", Body: "@botr1215b decoy", Mentions: []string{botB.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
			})
			cReal, _ := store1.ClaimNextWakeIntentForLease(ctx, botA.ID, "dead-lease", time.Now().UTC())
			cDecoy, _ := store1.ClaimNextWakeIntentForLease(ctx, botB.ID, "dead-lease", time.Now().UTC())
			svc1.Close()
			_ = db1.Close()

			if err := os.MkdirAll(ackDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			raw := tc.build(cReal.ID, cDecoy.ID, ch.ID, "msg_r12_15_real", botA.ID)
			if err := os.WriteFile(filepath.Join(ackDir, tc.filename), raw, 0o600); err != nil {
				t.Fatalf("write ack: %v", err)
			}

			var realWakes, decoyWakes atomic.Int32
			driver := &r5CallbackWakeDriver{
				fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
					if req.IntentID == cReal.ID {
						realWakes.Add(1)
					} else if req.IntentID == cDecoy.ID {
						decoyWakes.Add(1)
					}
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

			if realWakes.Load() != 0 {
				t.Fatalf("R12-P1-5 VIOLATION (%s): replayed real intent %d times!", tc.name, realWakes.Load())
			}
			var stReal, stDecoy string
			_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, cReal.ID).Scan(&stReal)
			_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, cDecoy.ID).Scan(&stDecoy)
			if stReal != "ambiguous" {
				t.Fatalf("R12-P1-5 VIOLATION (%s): expected real intent status='ambiguous', got %q", tc.name, stReal)
			}
			if tc.expectDecoyAmbig && (decoyWakes.Load() != 0 || stDecoy != "ambiguous") {
				t.Fatalf("R12-P1-5 VIOLATION (%s): expected decoy intent also ambiguous/0 wakes, got st=%q wakes=%d",
					tc.name, stDecoy, decoyWakes.Load())
			}
		})
	}
}

// R12-P2-1: Conditional cleanup (DeleteWakeDispatchAckWithDigest, DeleteWakeDispatchAckOnlyWithDigest,
// DeleteWakeDispatchStartMatching) MUST return ErrUnsafeAckPath on FIFO and symlink entries while
// still returning nil on benign provenance mismatch!
func TestR12_P2_1_ConditionalCleanupReturnsErrUnsafeAckPathOnFIFOAndSymlink(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "r12-p21.db")
	ackDir := dbPath + ".im-wake-acks"
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	dummyDigest := sha256.Sum256([]byte("dummy"))

	// 1. FIFO at .json and .dispatching -> MUST return ErrUnsafeAckPath!
	if err := syscall.Mkfifo(filepath.Join(ackDir, "wake_fifo.json"), 0o600); err != nil {
		t.Fatalf("mkfifo json: %v", err)
	}
	if err := syscall.Mkfifo(filepath.Join(ackDir, "wake_fifo.dispatching"), 0o600); err != nil {
		t.Fatalf("mkfifo dispatching: %v", err)
	}
	if err := store.DeleteWakeDispatchAckWithDigest("wake_fifo", 1, "lease_1", dummyDigest); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R12-P2-1 VIOLATION: DeleteWakeDispatchAckWithDigest on FIFO got %v (want ErrUnsafeAckPath)", err)
	}
	if err := store.DeleteWakeDispatchAckOnlyWithDigest("wake_fifo", 1, "lease_1", dummyDigest); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R12-P2-1 VIOLATION: DeleteWakeDispatchAckOnlyWithDigest on FIFO got %v (want ErrUnsafeAckPath)", err)
	}
	if err := store.DeleteWakeDispatchStartMatching("wake_fifo", 1, "lease_1"); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R12-P2-1 VIOLATION: DeleteWakeDispatchStartMatching on FIFO got %v (want ErrUnsafeAckPath)", err)
	}

	// 2. Symlink at .json and .dispatching -> MUST return ErrUnsafeAckPath!
	outside := filepath.Join(tmp, "outside.txt")
	_ = os.WriteFile(outside, []byte("x"), 0o600)
	_ = os.Symlink(outside, filepath.Join(ackDir, "wake_sym.json"))
	_ = os.Symlink(outside, filepath.Join(ackDir, "wake_sym.dispatching"))
	if err := store.DeleteWakeDispatchAckWithDigest("wake_sym", 1, "lease_1", dummyDigest); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R12-P2-1 VIOLATION: DeleteWakeDispatchAckWithDigest on symlink got %v (want ErrUnsafeAckPath)", err)
	}
	if err := store.DeleteWakeDispatchAckOnlyWithDigest("wake_sym", 1, "lease_1", dummyDigest); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R12-P2-1 VIOLATION: DeleteWakeDispatchAckOnlyWithDigest on symlink got %v (want ErrUnsafeAckPath)", err)
	}
	if err := store.DeleteWakeDispatchStartMatching("wake_sym", 1, "lease_1"); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R12-P2-1 VIOLATION: DeleteWakeDispatchStartMatching on symlink got %v (want ErrUnsafeAckPath)", err)
	}

	// 3. Benign provenance mismatch on a valid regular ack file -> MUST remain a nil no-op!
	otherPhase := im.PhaseWorking
	otherRaw, err := json.Marshal(im.WakeDispatchAck{
		IntentID:       "wake_other",
		ConversationID: "conv_other",
		MessageID:      "msg_other",
		BotMemberID:    "bot_other",
		Attempt:        2,
		LeaseOwner:     "other",
		Status:         "done",
		Dispatched:     true,
		DispatchedAt:   im.FormatTimestamp(time.Now().UTC()),
		Receipt:        im.Receipt{MessageID: "msg_other", BotMemberID: "bot_other", Phase: &otherPhase, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:           im.ReceiptMeta{MessageID: "msg_other", BotMemberID: "bot_other"},
	})
	if err != nil {
		t.Fatalf("marshal other: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ackDir, "wake_other.json"), otherRaw, 0o600); err != nil {
		t.Fatalf("write other: %v", err)
	}
	if err := store.DeleteWakeDispatchAckOnlyWithDigest("wake_other", 1, "lease_1", dummyDigest); err != nil {
		t.Fatalf("R12-P2-1 VIOLATION: benign mismatch expected nil, got %v", err)
	}
}

// R12-P2-2: Writer-blocked SyncEvents canceled by Close() MUST return 409 IM_BUSY (both on
// empty-page UpdateLastEventSeq and event CommitRemoteEventTx), while caller-first cancellation
// preserves context.Canceled!
func TestR12_P2_2_WriterBlockedSyncEventsCanceledByCloseReturns409IMBusy(t *testing.T) {
	ctx := context.Background()

	t.Run("close_cancels_writer_blocked_sync_checkpoint_returns_409_busy", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r12-p22-close.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		eventsFetched := make(chan struct{}, 1)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_p22s", MemberID: "mem_p22s",
					Member: im.WireMember{ID: "mem_p22s", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_p22s", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
				writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
					Events: []im.WireEvent{}, NextSeq: 5, LatestSeq: 5, HasMore: false,
				})
				select {
				case eventsFetched <- struct{}{}:
				default:
				}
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
		if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c22s", DeviceLabel: "Mac"}); err != nil {
			t.Fatalf("Enroll: %v", err)
		}

		// Hold SQLite writer so SyncEvents's UpdateLastEventSeq blocks waiting on writer!
		wconn, _ := db.Writer().Conn(ctx)
		_, _ = wconn.ExecContext(ctx, `BEGIN IMMEDIATE`)

		syncErrCh := make(chan error, 1)
		go func() {
			_, serr := svc.SyncEvents(ctx)
			syncErrCh <- serr
		}()

		select {
		case <-eventsFetched:
		case <-time.After(3 * time.Second):
			t.Fatalf("SyncEvents did not fetch events page")
		}
		time.Sleep(40 * time.Millisecond)

		svc.Close()
		_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
		_ = wconn.Close()

		err := <-syncErrCh
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrBusy {
			t.Fatalf("R12-P2-2 VIOLATION: writer-blocked SyncEvents canceled by Close expected 409 IM_BUSY, got %v", err)
		}
	})

	t.Run("caller_first_cancel_during_sync_preserves_context_canceled", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r12-p22-caller.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		eventsFetched := make(chan struct{}, 1)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_p22c", MemberID: "mem_p22c",
					Member: im.WireMember{ID: "mem_p22c", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_p22c", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
				writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
					Events: []im.WireEvent{}, NextSeq: 5, LatestSeq: 5, HasMore: false,
				})
				select {
				case eventsFetched <- struct{}{}:
				default:
				}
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
		if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c22c", DeviceLabel: "Mac"}); err != nil {
			t.Fatalf("Enroll: %v", err)
		}

		wconn, _ := db.Writer().Conn(ctx)
		_, _ = wconn.ExecContext(ctx, `BEGIN IMMEDIATE`)

		callerCtx, cancelCaller := context.WithCancel(ctx)
		var wg sync.WaitGroup
		wg.Add(1)
		var syncErr error
		go func() {
			defer wg.Done()
			_, syncErr = svc.SyncEvents(callerCtx)
		}()

		select {
		case <-eventsFetched:
		case <-time.After(3 * time.Second):
			t.Fatalf("SyncEvents did not fetch events page")
		}
		time.Sleep(40 * time.Millisecond)

		// Cancel caller FIRST while service is still open!
		cancelCaller()
		wg.Wait()
		_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
		_ = wconn.Close()
		svc.Close()

		var he *im.HostError
		if errors.As(syncErr, &he) && he.Code == im.HostErrBusy {
			t.Fatalf("R12-P2-2 VIOLATION: caller-first cancel during SyncEvents rewritten to 409 IM_BUSY: %v", syncErr)
		}
		if !errors.Is(syncErr, context.Canceled) {
			t.Fatalf("R12-P2-2 VIOLATION: caller-first cancel expected context.Canceled, got %v", syncErr)
		}
	})
}
