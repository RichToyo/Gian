package im_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// R9-P1-1: Queued RegisterLocalBot and local JoinChannel blocked behind SQLite's writer MUST
// abort cleanly with 409 IM_BUSY and commit ZERO SQLite rows when Close() runs before writer release.
func TestR9_P1_1_WriterBlockedRegisterLocalBotAndLocalJoinChannelFencedByClose(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r9-p11.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()

	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:        store,
		CloseTimeout: 150 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	// Seed a local channel WITHOUT the local owner so local JoinChannel would insert membership.
	nowStr := im.FormatTimestamp(time.Now().UTC())
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, kind, name, created_at, updated_at, sync_state)
		VALUES ('conv_r9_local', 'channel', 'r9-local', ?, ?, 'local_only')
	`, nowStr, nowStr); err != nil {
		t.Fatalf("seed channel: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_entity_scope (entity_kind, entity_id, scope, enrollment_id)
		VALUES ('conversation', 'conv_r9_local', 'local', '')
	`); err != nil {
		t.Fatalf("seed scope: %v", err)
	}

	// Hold SQLite's sole writer connection via an explicit IMMEDIATE transaction.
	writerConn, err := db.Writer().Conn(ctx)
	if err != nil {
		t.Fatalf("Writer.Conn: %v", err)
	}
	if _, err := writerConn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		_ = writerConn.Close()
		t.Fatalf("BEGIN IMMEDIATE: %v", err)
	}

	regDone := make(chan error, 1)
	go func() {
		_, rerr := svc.RegisterLocalBot(ctx, "bot-r9-blocked", "botr9blk", "Blocked Bot")
		regDone <- rerr
	}()

	joinDone := make(chan error, 1)
	go func() {
		_, jerr := svc.JoinChannel(ctx, "conv_r9_local")
		joinDone <- jerr
	}()

	// Give both goroutines time to pass entry checks and block waiting for SQLite's writer.
	time.Sleep(60 * time.Millisecond)

	// Complete Close() while SQLite's writer is still held.
	svc.Close()

	// Release SQLite's writer; both waiting mutations MUST hit closingWriteGuard inside withWriteTx!
	_, _ = writerConn.ExecContext(ctx, `ROLLBACK`)
	_ = writerConn.Close()

	for name, ch := range map[string]chan error{"RegisterLocalBot": regDone, "JoinChannel": joinDone} {
		select {
		case err := <-ch:
			var he *im.HostError
			if !errors.As(err, &he) || he.Code != im.HostErrBusy {
				t.Fatalf("R9-P1-1 VIOLATION: %s expected 409 IM_BUSY after Close, got err=%v", name, err)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("%s did not return after writer release", name)
		}
	}

	// Verify ZERO rows were committed for the blocked bot or local channel membership!
	var botMemberCount, botSyncCount, joinMemberCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_members WHERE id = 'bot_bot-r9-blocked'`).Scan(&botMemberCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_bot_sync WHERE local_bot_id = 'bot-r9-blocked'`).Scan(&botSyncCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_conversation_members WHERE conversation_id = 'conv_r9_local'`).Scan(&joinMemberCount)
	if botMemberCount != 0 || botSyncCount != 0 || joinMemberCount != 0 {
		t.Fatalf("R9-P1-1 VIOLATION: post-Close writes committed: botMembers=%d botSync=%d joinMembers=%d",
			botMemberCount, botSyncCount, joinMemberCount)
	}
}

// R9-P1-2: Blocking Enroll's HTTP response while Close() completes MUST return 409 IM_BUSY
// and persist ZERO credentials, ZERO enrolled account rows, and ZERO company members after release.
func TestR9_P1_2_BlockedEnrollHTTPResponseAbortsCleanlyWhenCloseRuns(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "r9-p12.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()

	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ks := im.NewMemoryKeyStore()

	enrollHit := make(chan struct{})
	releaseEnroll := make(chan struct{})
	var closeOnce sync.Once
	release := func() { closeOnce.Do(func() { close(releaseEnroll) }) }
	defer release()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/enroll" {
			close(enrollHit)
			// Intentionally ignore r.Context().Done() to simulate a server releasing a response
			// AFTER Close() has already timed out and returned!
			<-releaseEnroll
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r9_p12", MemberID: "mem_r9_p12",
				Member: im.WireMember{
					ID: "mem_r9_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive,
					Handle: "owner", DisplayName: "Owner",
				},
			})
			return
		}
		writeTestJSON(w, http.StatusOK, map[string]any{})
	}))
	defer srv.Close()

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:        store,
		KeyStore:     ks,
		CloseTimeout: 120 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	enrollDone := make(chan error, 1)
	go func() {
		_, eerr := svc.Enroll(ctx, im.EnrollInput{
			ServerURL:      srv.URL,
			EnrollmentCode: "code-r9-p12",
			DeviceLabel:    "MacBook",
		})
		enrollDone <- eerr
	}()

	select {
	case <-enrollHit:
	case <-time.After(3 * time.Second):
		t.Fatalf("Enroll HTTP request did not reach mock server")
	}

	// Complete Close() while Enroll HTTP response is blocked; must be bounded by CloseTimeout.
	closeStart := time.Now()
	svc.Close()
	if elapsed := time.Since(closeStart); elapsed > 600*time.Millisecond {
		t.Fatalf("Close() took too long (%v) waiting on blocked Enroll", elapsed)
	}

	// Even before releasing HTTP response, ZERO keypair or account may exist!
	if _, kerr := ks.Load(); kerr == nil {
		t.Fatalf("R9-P1-2 VIOLATION: keypair already persisted during blocked Enroll before Close!")
	}

	// Now release the blocked HTTP response; Enroll MUST fail with IM_BUSY and persist nothing.
	release()

	select {
	case err := <-enrollDone:
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrBusy {
			t.Fatalf("R9-P1-2 VIOLATION: expected 409 IM_BUSY from Enroll after Close, got err=%v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("Enroll did not return after HTTP release")
	}

	if _, kerr := ks.Load(); kerr == nil {
		t.Fatalf("R9-P1-2 VIOLATION: credentials persisted after Close!")
	}
	acc, err := store.GetAccount(ctx)
	if err != nil {
		t.Fatalf("GetAccount: %v", err)
	}
	if acc != nil && acc.State == im.AccountStateEnrolled {
		t.Fatalf("R9-P1-2 VIOLATION: enrolled account persisted after Close: %+v", acc)
	}
	var coMembers int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_entity_scope WHERE entity_kind = 'member' AND scope = 'company'`).Scan(&coMembers)
	if coMembers != 0 {
		t.Fatalf("R9-P1-2 VIOLATION: %d company members persisted after Close!", coMembers)
	}
}

// R9-P1-3: A valid attempt-1 .json ack coexisting with a newer attempt-2 .dispatching marker
// MUST NEVER overshadow or delete the attempt-2 .dispatching marker; restart MUST hold the
// intent as 'ambiguous' and MUST NOT replay attempt 3!
func TestR9_P1_3_OlderAttemptAckNeverMasksNewerAttemptDispatchingMarker(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r9-p13.db")
	ackDir := dbPath + ".im-wake-acks"

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
	bot, _ := svc1.RegisterLocalBot(ctx, "bot-r9-p13", "botr9p13", "Bot R9 P13")
	ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r9-p13", MemberIDs: []string{bot.ID}})

	batch, err := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r9_p13", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r9_p13", Body: "@botr9p13 test", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	if err != nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("CommitMessageBatch: %v", err)
	}

	// Attempt 1 claimed, failed, and left behind a valid attempt-1 .json ack file.
	c1, err := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "dead-lease-1", time.Now().UTC())
	if err != nil || c1 == nil || c1.Attempts != 1 {
		t.Fatalf("claim 1: %+v err=%v", c1, err)
	}
	off := im.DispatchOffline
	if _, _, _, err := store1.FinalizeWakeIntentStrict(
		ctx, c1.ID, 1, "dead-lease-1", "", ch.ID, "failed", true, time.Now().UTC(),
		im.Receipt{MessageID: "msg_r9_p13", BotMemberID: bot.ID, Dispatch: &off},
		"attempt 1 failed",
		im.ReceiptMeta{MessageID: "msg_r9_p13", BotMemberID: bot.ID},
	); err != nil {
		t.Fatalf("finalize 1: %v", err)
	}
	if err := store1.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: c1.ID, ConversationID: ch.ID, MessageID: "msg_r9_p13", BotMemberID: bot.ID,
		Attempt: 1, LeaseOwner: "dead-lease-1", Status: "failed", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_r9_p13", BotMemberID: bot.ID, Dispatch: &off, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_r9_p13", BotMemberID: bot.ID},
	}); err != nil {
		t.Fatalf("RecordWakeDispatchAck 1: %v", err)
	}

	// Attempt 2 requeued, claimed, wrote attempt-2 .dispatching, and simulated crash mid-dispatch!
	if _, err := store1.RequeueWakeIntentForRetry(ctx, "msg_r9_p13", bot.ID, ch.ID, "bot-r9-p13", "", false, 0, time.Now().UTC()); err != nil {
		t.Fatalf("Requeue: %v", err)
	}
	c2, err := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "dead-lease-2", time.Now().UTC())
	if err != nil || c2 == nil || c2.Attempts != 2 {
		t.Fatalf("claim 2: %+v err=%v", c2, err)
	}
	if err := store1.RecordWakeDispatchStart(c2.ID, "", 2, "dead-lease-2"); err != nil {
		t.Fatalf("RecordWakeDispatchStart 2: %v", err)
	}
	// Reset dispatched_at to NULL to simulate crash before SQLite finalization of attempt 2.
	if _, err := db1.Writer().ExecContext(ctx, `UPDATE im_wake_intent_state SET dispatched_at = NULL WHERE intent_id = ?`, c2.ID); err != nil {
		t.Fatalf("clear dispatched_at: %v", err)
	}

	svc1.Close()
	_ = db1.Close()

	// Reopen DB on fresh Service: attempt 3 MUST NEVER be dispatched!
	var wakes atomic.Int32
	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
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
		t.Fatalf("R9-P1-3 VIOLATION: older attempt-1 ack masked attempt-2 .dispatching and replayed %d times!", wakes.Load())
	}
	var st string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, c2.ID).Scan(&st)
	if st != "ambiguous" {
		t.Fatalf("R9-P1-3 VIOLATION: expected intent status='ambiguous', got %q", st)
	}
	// Verify attempt-2 .dispatching evidence file was NOT deleted!
	if _, err := os.Stat(filepath.Join(ackDir, c2.ID+".dispatching")); err != nil {
		t.Fatalf("R9-P1-3 VIOLATION: attempt-2 .dispatching marker was unexpectedly deleted: %v", err)
	}
}

// R9-P1-4: A structurally valid ack with a mismatched conversation_id for an active claimed
// intent MUST NOT be classified as stale/deleted and MUST NOT allow attempt-2 replay!
func TestR9_P1_4_MismatchedConversationAckPreservedAndMarkedAmbiguousNoReplay(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r9-p14.db")
	ackDir := dbPath + ".im-wake-acks"

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
	bot, _ := svc1.RegisterLocalBot(ctx, "bot-r9-p14", "botr9p14", "Bot R9 P14")
	chReal, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r9-p14-real", MemberIDs: []string{bot.ID}})
	chOther, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r9-p14-other", MemberIDs: []string{bot.ID}})

	batch, _ := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r9_p14", ConversationID: chReal.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r9_p14", Body: "@botr9p14 mismatch", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: chReal.ID,
	})
	claim, _ := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "dead-lease-p14", time.Now().UTC())
	if claim == nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed claim failed")
	}
	working := im.PhaseWorking
	if err := store1.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID:       claim.ID,
		ConversationID: chOther.ID, // MISMATCHED conversation_id!
		MessageID:      "msg_r9_p14",
		BotMemberID:    bot.ID,
		Attempt:        1,
		LeaseOwner:     "dead-lease-p14",
		Status:         "done",
		Dispatched:     true,
		DispatchedAt:   im.FormatTimestamp(time.Now().UTC()),
		Receipt:        im.Receipt{MessageID: "msg_r9_p14", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:           im.ReceiptMeta{MessageID: "msg_r9_p14", BotMemberID: bot.ID},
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
		t.Fatalf("R9-P1-4 VIOLATION: mismatched conversation_id ack allowed replay (%d wakes)!", wakes.Load())
	}
	var st string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, claim.ID).Scan(&st)
	if st != "ambiguous" {
		t.Fatalf("R9-P1-4 VIOLATION: expected status='ambiguous', got %q", st)
	}
	if _, err := os.Stat(filepath.Join(ackDir, claim.ID+".json")); err != nil {
		t.Fatalf("R9-P1-4 VIOLATION: mismatched ack file was deleted instead of preserved: %v", err)
	}
}

// R9-P1-5: Renaming a genuine ack to wrong_id.json MUST protect BOTH wrong_id AND the actual
// claimed intent referenced inside the JSON body so restart NEVER replays the real intent!
func TestR9_P1_5_RenamedAckWrongFilenameProtectsActualBodyIntentID(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r9-p15.db")
	ackDir := dbPath + ".im-wake-acks"

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
	bot, _ := svc1.RegisterLocalBot(ctx, "bot-r9-p15", "botr9p15", "Bot R9 P15")
	ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r9-p15", MemberIDs: []string{bot.ID}})

	batch, _ := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r9_p15", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r9_p15", Body: "@botr9p15 renamed", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	claim, _ := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "dead-lease-p15", time.Now().UTC())
	if claim == nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed claim failed")
	}
	working := im.PhaseWorking
	if err := store1.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: claim.ID, ConversationID: ch.ID, MessageID: "msg_r9_p15", BotMemberID: bot.ID,
		Attempt: 1, LeaseOwner: "dead-lease-p15", Status: "done", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_r9_p15", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_r9_p15", BotMemberID: bot.ID},
	}); err != nil {
		t.Fatalf("RecordWakeDispatchAck: %v", err)
	}
	// Rename <real_id>.json -> wrong_id.json!
	if err := os.Rename(filepath.Join(ackDir, claim.ID+".json"), filepath.Join(ackDir, "wrong_id.json")); err != nil {
		t.Fatalf("rename ack: %v", err)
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
		t.Fatalf("R9-P1-5 VIOLATION: renamed wrong_id.json allowed replay of real intent (%d wakes)!", wakes.Load())
	}
	var st string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, claim.ID).Scan(&st)
	if st != "ambiguous" {
		t.Fatalf("R9-P1-5 VIOLATION: real intent referenced in wrong_id.json expected 'ambiguous', got %q", st)
	}
}

// R9-P1-6: Starting recovery while a live local WakeBot holds its .dispatching marker MUST NOT
// downgrade the current service's own live claim to 'ambiguous'; once WakeBot returns, the
// intent MUST finalize cleanly to 'done'!
func TestR9_P1_6_LiveWakeBotClaimNotDowngradedByConcurrentStartRecovery(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r9-p16.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()

	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	inDriver := make(chan struct{})
	releaseDriver := make(chan struct{})
	var relOnce sync.Once
	release := func() { relOnce.Do(func() { close(releaseDriver) }) }
	defer release()

	var wakeCalls atomic.Int32
	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			if wakeCalls.Add(1) == 1 {
				close(inDriver)
				<-releaseDriver
			}
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p}, nil
		},
	}
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, BotWake: driver})
	bot, _ := svc.RegisterLocalBot(ctx, "bot-r9-p16", "botr9p16", "Bot R9 P16")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r9-p16", MemberIDs: []string{bot.ID}})

	// Send a local message before Start() so WakeBot is live and holds its own .dispatching marker.
	sendDone := make(chan error, 1)
	go func() {
		_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
			Body:        "@botr9p16 live wake",
			ClientMsgID: "cmsg_r9_p16",
			Mentions:    []string{bot.ID},
		})
		sendDone <- serr
	}()

	select {
	case <-inDriver:
	case <-time.After(3 * time.Second):
		t.Fatalf("WakeBot did not enter driver")
	}

	// Now call Start() while the live WakeBot holds its .dispatching marker!
	svc.Start(ctx)
	if rerr := svc.LastRecoveryError(); rerr != nil {
		t.Fatalf("Start recovery returned unexpected error: %v", rerr)
	}

	// Release the live WakeBot and verify it finalizes cleanly to 'done' (NOT 'ambiguous'!).
	release()
	select {
	case serr := <-sendDone:
		if serr != nil {
			t.Fatalf("SendMessage: %v", serr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("SendMessage did not finish after releasing WakeBot")
	}
	svc.Close()

	var st string
	if err := db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE bot_member_id = ?`, bot.ID).Scan(&st); err != nil {
		t.Fatalf("query status: %v", err)
	}
	if st != "done" {
		t.Fatalf("R9-P1-6 VIOLATION: live WakeBot claim was downgraded to %q instead of finalizing to 'done'!", st)
	}
	if wakeCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 WakeBot call, got %d", wakeCalls.Load())
	}
}

// R9-P1-7: A transient SQLite finalization error during reconciliation MUST NOT mutate a valid
// acknowledged intent to 'ambiguous' and MUST NOT delete the valid ack file; LastRecoveryError()
// MUST surface the error, and retrying reconciliation after SQLite recovers MUST finalize to 'done'!
func TestR9_P1_7_TransientSQLiteErrorPreservesValidAckAndRecoversOnRetry(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r9-p17.db")
	ackDir := dbPath + ".im-wake-acks"

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
	bot, _ := svc1.RegisterLocalBot(ctx, "bot-r9-p17", "botr9p17", "Bot R9 P17")
	ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r9-p17", MemberIDs: []string{bot.ID}})

	batch, _ := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r9_p17", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r9_p17", Body: "@botr9p17 transient", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	claim, _ := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "dead-lease-p17", time.Now().UTC())
	if claim == nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed claim failed")
	}
	working := im.PhaseWorking
	if err := store1.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: claim.ID, ConversationID: ch.ID, MessageID: "msg_r9_p17", BotMemberID: bot.ID,
		Attempt: 1, LeaseOwner: "dead-lease-p17", Status: "done", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_r9_p17", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_r9_p17", BotMemberID: bot.ID},
	}); err != nil {
		t.Fatalf("RecordWakeDispatchAck: %v", err)
	}

	// Inject a transient SQLite trigger failure on im_receipts insert.
	if _, err := db1.Writer().ExecContext(ctx, `
		CREATE TRIGGER trg_r9_p17_fail_receipt BEFORE INSERT ON im_receipts
		BEGIN SELECT RAISE(ABORT, 'simulated transient sqlite write failure'); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	svc1.Close()
	_ = db1.Close()

	// Attempt 1 startup while transient SQLite failure is active.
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
	if svc2.LastRecoveryError() == nil {
		t.Fatalf("R9-P1-7 VIOLATION: LastRecoveryError() was nil despite injected SQLite failure!")
	}
	svc2.Close()

	if wakes.Load() != 0 {
		t.Fatalf("R9-P1-7 VIOLATION: transient DB failure caused replay (%d wakes)!", wakes.Load())
	}
	var st string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, claim.ID).Scan(&st)
	if st != "claimed" {
		t.Fatalf("R9-P1-7 VIOLATION: transient DB failure mutated valid claimed intent to %q (expected 'claimed')!", st)
	}
	if _, err := os.Stat(filepath.Join(ackDir, claim.ID+".json")); err != nil {
		t.Fatalf("R9-P1-7 VIOLATION: valid ack file was deleted on transient DB failure: %v", err)
	}

	// Remove transient failure and retry reconciliation — valid ack MUST now finalize cleanly to 'done'!
	if _, err := db2.Writer().ExecContext(ctx, `DROP TRIGGER trg_r9_p17_fail_receipt`); err != nil {
		t.Fatalf("drop trigger: %v", err)
	}
	svc3, _ := im.NewService(ctx, im.ServiceOptions{Store: store2, BotWake: driver})
	svc3.Start(ctx)
	if err := svc3.LastRecoveryError(); err != nil {
		t.Fatalf("R9-P1-7 VIOLATION: retry recovery failed after clearing transient error: %v", err)
	}
	svc3.Close()

	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, claim.ID).Scan(&st)
	if st != "done" {
		t.Fatalf("R9-P1-7 VIOLATION: valid ack did not recover to 'done' on retry; got %q", st)
	}
	if wakes.Load() != 0 {
		t.Fatalf("R9-P1-7 VIOLATION: valid ack replayed WakeBot (%d wakes) on retry!", wakes.Load())
	}
}

// R9-P1-8: After a legitimate competing-conversation merge remaps a claimed intent, BOTH
// live/background finalizers and FinalizeWakeIntentStrict MUST accept the canonical remap,
// AND BOTH MUST reject an unremapped conversation/enrollment mismatch identically!
func TestR9_P1_8_LiveBackgroundAndStrictFinalizersAgreeOnMergedAndMismatchedConversation(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	ctx := context.Background()
	now := im.FormatTimestamp(time.Now().UTC())
	dbPath := filepath.Join(t.TempDir(), "r9-p18.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()

	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	// Seed active company enrollment for ReconcileConversationRemote.
	enrID := "enr_r9_p18"
	if err := store.SaveAccount(ctx, im.AccountRecord{
		EnrollmentID: enrID, ServerURL: "https://im.example.test",
		DeviceID: "dev_p18", DeviceLabel: "Mac", MemberID: "mem_p18",
		MemberHandle: "owner", MemberDisplayName: "Owner",
		State: im.AccountStateEnrolled, ConnectionState: im.ConnConnected,
	}); err != nil {
		t.Fatalf("SaveAccount: %v", err)
	}
	if err := store.UpsertMemberScoped(ctx, im.Member{
		ID: "mem_p18", Kind: im.MemberKindHuman, Status: im.MemberStatusActive,
		Handle: "owner", DisplayName: "Owner", SyncState: im.SyncStateSynced,
	}, im.ScopeCompany, enrID); err != nil {
		t.Fatalf("UpsertMemberScoped mem_p18: %v", err)
	}
	if err := store.UpsertMemberScoped(ctx, im.Member{
		ID: "bot_p18", Kind: im.MemberKindBot, Status: im.MemberStatusActive,
		Handle: "botp18", DisplayName: "Bot P18", IsLocal: true, LocalBotID: "p18", SyncState: im.SyncStateSynced,
	}, im.ScopeLocal, ""); err != nil {
		t.Fatalf("UpsertMemberScoped bot_p18: %v", err)
	}

	nameTarget := "merged-chan"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_local_p18", Kind: im.ConversationKindChannel, Name: &nameTarget,
		MemberIDs: []string{"mem_p18", "bot_p18"}, CreatedAt: now, SyncState: im.SyncStatePendingSync,
	}, "mem_p18", im.ScopeCompany, enrID); err != nil {
		t.Fatalf("UpsertConversationScoped conv_local_p18: %v", err)
	}
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_remote_p18", Kind: im.ConversationKindChannel, Name: &nameTarget,
		MemberIDs: []string{"mem_p18", "bot_p18"}, CreatedAt: now, SyncState: im.SyncStateSynced,
	}, "mem_p18", im.ScopeCompany, enrID); err != nil {
		t.Fatalf("UpsertConversationScoped conv_remote_p18: %v", err)
	}
	nameUnrelated := "unrelated-chan"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_unrelated_p18", Kind: im.ConversationKindChannel, Name: &nameUnrelated,
		MemberIDs: []string{"mem_p18", "bot_p18"}, CreatedAt: now, SyncState: im.SyncStateSynced,
	}, "mem_p18", im.ScopeCompany, enrID); err != nil {
		t.Fatalf("UpsertConversationScoped conv_unrelated_p18: %v", err)
	}

	// Part A: Claim an intent on conv_remote_p18, then legitimately merge conv_remote_p18 -> conv_local_p18!
	b1, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_p18_merged", ConversationID: "conv_remote_p18", SenderMemberID: "mem_p18",
			ClientMsgID: "cmsg_p18_merged", Body: "@botp18 merged", Mentions: []string{"bot_p18"},
			SyncState: im.SyncStateSynced,
		},
		EnrollmentID: enrID, IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: "conv_remote_p18",
	})
	if err != nil || len(b1.WakeIntents) != 1 {
		t.Fatalf("CommitMessageBatch 1: %v", err)
	}
	cMerged, err := store.ClaimNextWakeIntentForLease(ctx, "bot_p18", "lease_p18", time.Now().UTC())
	if err != nil || cMerged == nil {
		t.Fatalf("claim merged: %v", err)
	}

	// Also seed a second intent on conv_remote_p18 to verify unremapped mismatch transitions it to 'ambiguous'.
	bMis, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_p18_mismatch", ConversationID: "conv_remote_p18", SenderMemberID: "mem_p18",
			ClientMsgID: "cmsg_p18_mismatch", Body: "@botp18 mismatch", Mentions: []string{"bot_p18"},
			SyncState: im.SyncStateSynced,
		},
		EnrollmentID: enrID, IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: "conv_remote_p18",
	})
	if err != nil || len(bMis.WakeIntents) != 1 {
		t.Fatalf("CommitMessageBatch mismatch: %v", err)
	}
	cMismatch, err := store.ClaimNextWakeIntentForLease(ctx, "bot_p18", "lease_p18_mis", time.Now().UTC())
	if err != nil || cMismatch == nil {
		t.Fatalf("claim mismatch: %v", err)
	}

	if err := store.ReconcileConversationRemote(ctx, enrID, "conv_local_p18", "conv_remote_p18"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	working := im.PhaseWorking
	// Unremapped unrelated conversation MUST be rejected by FinalizeWakeIntentStrictDetailed
	// and atomically transitioned to 'ambiguous' (R10-P1-5)!
	fresBad, err := store.FinalizeWakeIntentStrictDetailed(
		ctx, cMismatch.ID, cMismatch.Attempts, "lease_p18_mis", enrID, "conv_unrelated_p18",
		"done", true, time.Now().UTC(),
		im.Receipt{MessageID: "msg_p18_mismatch", BotMemberID: "bot_p18", Phase: &working},
		"",
		im.ReceiptMeta{MessageID: "msg_p18_mismatch", BotMemberID: "bot_p18"},
	)
	if err != nil || fresBad.Persisted || !fresBad.Mismatch {
		t.Fatalf("R9-P1-8 VIOLATION: expected Mismatch=true for unremapped conv_unrelated_p18, got %+v err=%v", fresBad, err)
	}
	var misStatus string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, cMismatch.ID).Scan(&misStatus)
	if misStatus != "ambiguous" {
		t.Fatalf("R10-P1-5 VIOLATION: unremapped mismatch expected status='ambiguous', got %q", misStatus)
	}

	// Legitimately merged original conversation conv_remote_p18 MUST be accepted by FinalizeWakeIntentStrict!
	_, persisted, stale, err := store.FinalizeWakeIntentStrict(
		ctx, cMerged.ID, cMerged.Attempts, "lease_p18", enrID, "conv_remote_p18",
		"done", true, time.Now().UTC(),
		im.Receipt{MessageID: "msg_p18_merged", BotMemberID: "bot_p18", Phase: &working},
		"merged ok",
		im.ReceiptMeta{MessageID: "msg_p18_merged", BotMemberID: "bot_p18"},
	)
	if err != nil || !persisted || stale {
		t.Fatalf("R9-P1-8 VIOLATION: FinalizeWakeIntentStrict rejected legitimately merged conversation remap: persisted=%v stale=%v err=%v",
			persisted, stale, err)
	}

	// Part B: Verify live executeClaimedWakeIntent ALSO succeeds when merge occurs DURING WakeBot execution!
	inWake := make(chan struct{})
	releaseWake := make(chan struct{})
	var relOnce sync.Once
	release := func() { relOnce.Do(func() { close(releaseWake) }) }
	defer release()

	nameLive := "live-merge-chan"
	_ = store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_live_local", Kind: im.ConversationKindChannel, Name: &nameLive,
		MemberIDs: []string{"mem_p18", "bot_p18"}, CreatedAt: now, SyncState: im.SyncStatePendingSync,
	}, "mem_p18", im.ScopeCompany, enrID)
	_ = store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_live_remote", Kind: im.ConversationKindChannel, Name: &nameLive,
		MemberIDs: []string{"mem_p18", "bot_p18"}, CreatedAt: now, SyncState: im.SyncStateSynced,
	}, "mem_p18", im.ScopeCompany, enrID)

	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			close(inWake)
			<-releaseWake
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p, StatusDetail: "live merged ok"}, nil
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
	// Seed a pending wake on conv_live_remote and start svc so live WakeBot claims it.
	b2, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_p18_live", ConversationID: "conv_live_remote", SenderMemberID: "mem_p18",
			ClientMsgID: "cmsg_p18_live", Body: "@botp18 live merge", Mentions: []string{"bot_p18"},
			SyncState: im.SyncStateSynced,
		},
		EnrollmentID: enrID, IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: "conv_live_remote",
	})
	if err != nil || len(b2.WakeIntents) != 1 {
		t.Fatalf("CommitMessageBatch 2: %v", err)
	}
	// Clear connState auth_failed (NewMemoryKeyStore has no key so restoreAccount marked ConnAuthFailed;
	// enroll a fresh keypair so company wake admission is open!).
	pair, _ := im.GenerateIdentityKeyPair()
	ks := im.NewMemoryKeyStore()
	_ = ks.Save(pair)
	svc.Close()
	svc2, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks, BotWake: driver})
	if err != nil {
		t.Fatalf("NewService 2: %v", err)
	}
	_ = store.UpdateConnectionState(ctx, im.ConnConnected)
	svc2.Close()
	svc3, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks, BotWake: driver})
	if err != nil {
		t.Fatalf("NewService 3: %v", err)
	}
	svc3.Start(ctx)

	select {
	case <-inWake:
	case <-time.After(3 * time.Second):
		t.Fatalf("live WakeBot did not start")
	}
	// Merge conv_live_remote -> conv_live_local WHILE live WakeBot is executing!
	if err := store.ReconcileConversationRemote(ctx, enrID, "conv_live_local", "conv_live_remote"); err != nil {
		t.Fatalf("ReconcileConversationRemote live: %v", err)
	}
	release()
	svc3.Close()

	var liveStatus string
	if err := db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, b2.WakeIntents[0].ID).Scan(&liveStatus); err != nil {
		t.Fatalf("query live status: %v", err)
	}
	if liveStatus != "done" {
		t.Fatalf("R9-P1-8 VIOLATION: live finalizer failed to finalize remapped merged conversation: status=%q", liveStatus)
	}
}

// R9-P2-1: Leaf symlinks and non-regular files (FIFO) inside the ack ledger directory MUST
// surface ErrUnsafeAckPath while still isolating affected intents and reconciling unrelated valid acks!
func TestR9_P2_1_LeafSymlinkAndFIFOExposeErrUnsafeAckPathWhileReconcilingValidAcks(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "r9-p21.db")
	ackDir := dbPath + ".im-wake-acks"

	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	botA, _ := svc.RegisterLocalBot(ctx, "bot-r9-p21a", "botr9p21a", "Bot A")
	botB, _ := svc.RegisterLocalBot(ctx, "bot-r9-p21b", "botr9p21b", "Bot B")
	botC, _ := svc.RegisterLocalBot(ctx, "bot-r9-p21c", "botr9p21c", "Bot C")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r9-p21", MemberIDs: []string{botA.ID, botB.ID, botC.ID}})

	// Seed 3 claimed intents: A gets leaf symlink, B gets FIFO, C gets valid ack!
	seed := func(msgID, botID string) string {
		b, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary: im.Message{
				ID: msgID, ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
				ClientMsgID: "c_" + msgID, Body: "test " + msgID, Mentions: []string{botID},
				SyncState: im.SyncStateLocalOnly,
			},
			IsHumanSender: true, EvaluateBotWakes: true,
			WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
		})
		if err != nil || len(b.WakeIntents) != 1 {
			t.Fatalf("seed %s: %v", msgID, err)
		}
		c, err := store.ClaimNextWakeIntentForLease(ctx, botID, "dead-lease-p21", time.Now().UTC())
		if err != nil || c == nil {
			t.Fatalf("claim %s: %v", msgID, err)
		}
		return c.ID
	}
	idSym := seed("msg_p21_sym", botA.ID)
	idFIFO := seed("msg_p21_fifo", botB.ID)
	idValid := seed("msg_p21_valid", botC.ID)

	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir ackDir: %v", err)
	}
	// Valid ack for C.
	working := im.PhaseWorking
	validRaw, _ := json.Marshal(im.WakeDispatchAck{
		IntentID: idValid, ConversationID: ch.ID, MessageID: "msg_p21_valid", BotMemberID: botC.ID,
		Attempt: 1, LeaseOwner: "dead-lease-p21", Status: "done", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_p21_valid", BotMemberID: botC.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_p21_valid", BotMemberID: botC.ID},
	})
	if err := os.WriteFile(filepath.Join(ackDir, idValid+".json"), validRaw, 0o600); err != nil {
		t.Fatalf("write valid ack: %v", err)
	}
	// Leaf symlink for A.
	outsideTarget := filepath.Join(tmp, "outside.json")
	_ = os.WriteFile(outsideTarget, validRaw, 0o600)
	if err := os.Symlink(outsideTarget, filepath.Join(ackDir, idSym+".json")); err != nil {
		t.Fatalf("symlink leaf: %v", err)
	}
	// Leaf FIFO (non-regular file) for B.
	if err := syscall.Mkfifo(filepath.Join(ackDir, idFIFO+".json"), 0o600); err != nil {
		t.Fatalf("mkfifo leaf: %v", err)
	}

	reconciled, err := store.ReconcileDurableWakeAcks(ctx)
	if !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R9-P2-1 VIOLATION: expected ErrUnsafeAckPath on leaf symlink/FIFO, got err=%v", err)
	}
	if reconciled != 1 {
		t.Fatalf("R9-P2-1 VIOLATION: unrelated valid ack should still reconcile (got reconciled=%d)", reconciled)
	}

	var stSym, stFIFO, stValid string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, idSym).Scan(&stSym)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, idFIFO).Scan(&stFIFO)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, idValid).Scan(&stValid)
	if stSym != "ambiguous" || stFIFO != "ambiguous" || stValid != "done" {
		t.Fatalf("R9-P2-1 VIOLATION: unexpected statuses: sym=%q fifo=%q valid=%q (want ambiguous/ambiguous/done)",
			stSym, stFIFO, stValid)
	}
}
