package im_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// TestR13FlockHelperProcess is a subprocess helper that holds an exclusive OS-level flock
// on GO_R13_FLOCK_DIR from a truly separate OS process until stdin closes (R13-P1-2, R13-P1-3).
func TestR13FlockHelperProcess(t *testing.T) {
	dir := os.Getenv("GO_R13_FLOCK_DIR")
	if dir == "" {
		return
	}
	f, err := os.Open(dir)
	if err != nil {
		os.Exit(2)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		_ = f.Close()
		os.Exit(3)
	}
	_, _ = os.Stdout.WriteString("LOCKED\n")
	_, _ = io.ReadAll(os.Stdin)
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	_ = f.Close()
	os.Exit(0)
}

func startCrossProcessFlock(t *testing.T, dir string) (release func()) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestR13FlockHelperProcess$")
	cmd.Env = append(os.Environ(), "GO_R13_FLOCK_DIR="+dir)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("stdin pipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start flock helper: %v", err)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "LOCKED" {
		_ = stdin.Close()
		_ = cmd.Wait()
		t.Fatalf("flock helper failed to lock %s: line=%q err=%v", dir, line, err)
	}
	var once sync.Once
	releaseFn := func() {
		once.Do(func() {
			_ = stdin.Close()
			_ = cmd.Wait()
		})
	}
	t.Cleanup(releaseFn)
	return releaseFn
}

// R13-P1-1: RecordWithDigestCtx MUST run complete validateWakeDispatchAck validation on ANY
// existing ack file (rejecting incomplete acks, missing lease, filename/body intent_id mismatch,
// and receipt/meta identity mismatch with ErrWakeDispatchConflict and preserving existing bytes
// untouched), AND a valid ack renamed into another intent's ack path MUST NOT be overwritten
// or cause attempt-2 replay of the displaced intent on restart!
func TestR13_P1_1_RecordWithDigestRejectsSemanticallyInvalidAcksAndRenamedEvidence(t *testing.T) {
	ctx := context.Background()
	working := im.PhaseWorking
	nowTS := im.FormatTimestamp(time.Now().UTC())

	t.Run("rejects_four_semantically_invalid_existing_fixtures", func(t *testing.T) {
		fixtures := []struct {
			name string
			raw  []byte
		}{
			{
				name: "incomplete_ack",
				raw:  []byte(`{"intent_id":"wake_r13_inv","attempt":1,"lease_owner":"lease_old"}`),
			},
			{
				name: "missing_lease",
				raw:  []byte(`{"intent_id":"wake_r13_inv","conversation_id":"conv_1","message_id":"msg_1","bot_member_id":"bot_1","attempt":1,"status":"done","dispatched":true,"dispatched_at":"` + nowTS + `","receipt":{"message_id":"msg_1","bot_member_id":"bot_1"},"meta":{"message_id":"msg_1","bot_member_id":"bot_1"}}`),
			},
			{
				name: "filename_body_intent_mismatch",
				raw:  []byte(`{"intent_id":"wake_r13_other","conversation_id":"conv_1","message_id":"msg_1","bot_member_id":"bot_1","attempt":1,"lease_owner":"lease_old","status":"done","dispatched":true,"dispatched_at":"` + nowTS + `","receipt":{"message_id":"msg_1","bot_member_id":"bot_1"},"meta":{"message_id":"msg_1","bot_member_id":"bot_1"}}`),
			},
			{
				name: "receipt_meta_identity_mismatch",
				raw:  []byte(`{"intent_id":"wake_r13_inv","conversation_id":"conv_1","message_id":"msg_1","bot_member_id":"bot_1","attempt":1,"lease_owner":"lease_old","status":"done","dispatched":true,"dispatched_at":"` + nowTS + `","receipt":{"message_id":"msg_wrong","bot_member_id":"bot_1"},"meta":{"message_id":"msg_1","bot_member_id":"bot_wrong"}}`),
			},
		}

		for _, fx := range fixtures {
			t.Run(fx.name, func(t *testing.T) {
				dbPath := filepath.Join(t.TempDir(), "r13-p11-"+fx.name+".db")
				ackDir := dbPath + ".im-wake-acks"
				if err := os.MkdirAll(ackDir, 0o700); err != nil {
					t.Fatalf("mkdir: %v", err)
				}
				targetPath := filepath.Join(ackDir, "wake_r13_inv.json")
				if err := os.WriteFile(targetPath, fx.raw, 0o600); err != nil {
					t.Fatalf("write fixture: %v", err)
				}

				db := openTestSQLiteAtPath(t, dbPath)
				defer func() { _ = db.Close() }()
				store, err := im.NewStore(ctx, db.Writer(), db.Reader())
				if err != nil {
					t.Fatalf("NewStore: %v", err)
				}

				_, recorded, rerr := store.RecordWakeDispatchAckWithDigestCtx(ctx, im.WakeDispatchAck{
					IntentID:       "wake_r13_inv",
					ConversationID: "conv_1",
					MessageID:      "msg_1",
					BotMemberID:    "bot_1",
					Attempt:        2,
					LeaseOwner:     "lease_new",
					Status:         "done",
					Dispatched:     true,
					DispatchedAt:   nowTS,
					Receipt:        im.Receipt{MessageID: "msg_1", BotMemberID: "bot_1", Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
					Meta:           im.ReceiptMeta{MessageID: "msg_1", BotMemberID: "bot_1"},
				})
				if recorded || !errors.Is(rerr, im.ErrWakeDispatchConflict) {
					t.Fatalf("R13-P1-1 VIOLATION (%s): expected recorded=false + ErrWakeDispatchConflict, got recorded=%v err=%v",
						fx.name, recorded, rerr)
				}
				after, err := os.ReadFile(targetPath)
				if err != nil {
					t.Fatalf("read after: %v", err)
				}
				if !bytes.Equal(after, fx.raw) {
					t.Fatalf("R13-P1-1 VIOLATION (%s): invalid existing ack was overwritten!", fx.name)
				}
			})
		}
	})

	t.Run("renamed_valid_ack_preserved_and_displaced_intent_never_replayed", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r13-p11-renamed.db")
		ackDir := dbPath + ".im-wake-acks"
		if err := os.MkdirAll(ackDir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}

		db1 := openTestSQLiteAtPath(t, dbPath)
		store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
		svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
		bot, _ := svc1.RegisterLocalBot(ctx, "bot-r13-11", "botr1311", "Bot 13-11")
		ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r13-11", MemberIDs: []string{bot.ID}})

		// Seed two intents: intentA (claimed, dispatched previously) and intentB (pending).
		bA, err := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary: im.Message{
				ID: "msg_r13_a", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
				ClientMsgID: "cmsg_r13_a", Body: "@botr1311 A", Mentions: []string{bot.ID}, SyncState: im.SyncStateLocalOnly,
			},
			IsHumanSender: true, EvaluateBotWakes: true, WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
		})
		if err != nil || len(bA.WakeIntents) != 1 {
			t.Fatalf("seed A: %v", err)
		}
		intentA := bA.WakeIntents[0].ID
		claimedA, err := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_prev_a", time.Now().UTC())
		if err != nil || claimedA == nil || claimedA.ID != intentA {
			t.Fatalf("claim A: %+v err=%v", claimedA, err)
		}

		bB, err := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary: im.Message{
				ID: "msg_r13_b", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
				ClientMsgID: "cmsg_r13_b", Body: "@botr1311 B", Mentions: []string{bot.ID}, SyncState: im.SyncStateLocalOnly,
			},
			IsHumanSender: true, EvaluateBotWakes: true, WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
		})
		if err != nil || len(bB.WakeIntents) != 1 {
			t.Fatalf("seed B: %v", err)
		}
		intentB := bB.WakeIntents[0].ID

		// Write valid ack for intentA, then rename it into intentB.json!
		ackABytes, err := json.Marshal(im.WakeDispatchAck{
			IntentID: intentA, ConversationID: ch.ID, MessageID: "msg_r13_a", BotMemberID: bot.ID,
			Attempt: 1, LeaseOwner: "lease_prev_a", Status: "done", Dispatched: true, DispatchedAt: nowTS,
			Receipt: im.Receipt{MessageID: "msg_r13_a", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
			Meta:    im.ReceiptMeta{MessageID: "msg_r13_a", BotMemberID: bot.ID},
		})
		if err != nil {
			t.Fatalf("marshal ackA: %v", err)
		}
		renamedPath := filepath.Join(ackDir, intentB+".json")
		if err := os.WriteFile(renamedPath, ackABytes, 0o600); err != nil {
			t.Fatalf("write renamed ack: %v", err)
		}

		// Attempting to record intentB's ack into intentB.json MUST fail with ErrWakeDispatchConflict
		// and preserve intentA's displaced evidence untouched!
		_, recorded, rerr := store1.RecordWakeDispatchAckWithDigestCtx(ctx, im.WakeDispatchAck{
			IntentID: intentB, ConversationID: ch.ID, MessageID: "msg_r13_b", BotMemberID: bot.ID,
			Attempt: 1, LeaseOwner: "lease_b", Status: "done", Dispatched: true, DispatchedAt: nowTS,
			Receipt: im.Receipt{MessageID: "msg_r13_b", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
			Meta:    im.ReceiptMeta{MessageID: "msg_r13_b", BotMemberID: bot.ID},
		})
		if recorded || !errors.Is(rerr, im.ErrWakeDispatchConflict) {
			t.Fatalf("R13-P1-1 VIOLATION: expected conflict preserving renamed ack, got recorded=%v err=%v", recorded, rerr)
		}
		svc1.Close()
		_ = db1.Close()

		// Reopen: recovery MUST protect intentA (never replay intentA at attempt 2)!
		var wakesA atomic.Int32
		driver := &r5CallbackWakeDriver{
			fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
				if req.IntentID == intentA {
					wakesA.Add(1)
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

		if wakesA.Load() != 0 {
			t.Fatalf("R13-P1-1 VIOLATION: displaced intentA replayed %d times on restart!", wakesA.Load())
		}
		var stA string
		_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentA).Scan(&stA)
		if stA != "ambiguous" {
			t.Fatalf("R13-P1-1 VIOLATION: expected intentA status='ambiguous', got %q", stA)
		}
	})
}

// R13-P1-2: Post-driver OS flock MUST be cancelable by both Service.Close() (yielding ZERO
// post-Close SQLite claimed->done transitions and preserving the .dispatching marker so restart
// does not replay attempt 2) AND by a canceled company Unenroll (returning promptly << 200ms)!
func TestR13_P1_2_PostDriverContendedFlockCancelsOnCloseAndCanceledUnenroll(t *testing.T) {
	ctx := context.Background()

	t.Run("cross_process_post_driver_flock_close_zero_post_close_sqlite_writes", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r13-p12-close.db")
		ackDir := dbPath + ".im-wake-acks"

		db := openTestSQLiteAtPath(t, dbPath)
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
		hub := &captureWSBroadcaster{}

		inWake := make(chan struct{})
		releaseWake := make(chan struct{})
		var intentID atomic.Value
		driver := &r5CallbackWakeDriver{
			fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
				intentID.Store(req.IntentID)
				close(inWake)
				<-releaseWake
				p := im.PhaseWorking
				return im.BotWakeResult{Phase: &p}, nil
			},
		}
		svc, _ := im.NewService(ctx, im.ServiceOptions{
			Store:              store,
			WSHub:              hub,
			BotWake:            driver,
			CloseTimeout:       40 * time.Millisecond,
			WakePersistTimeout: 2 * time.Second,
		})
		bot, _ := svc.RegisterLocalBot(ctx, "bot-r13-12", "botr1312", "Bot 13-12")
		ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r13-12", MemberIDs: []string{bot.ID}})

		sendDone := make(chan error, 1)
		go func() {
			_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
				Body: "@botr1312 post-driver flock", ClientMsgID: "cmsg_r13_12", Mentions: []string{bot.ID},
			})
			sendDone <- serr
		}()

		<-inWake
		// Acquire a TRUE cross-process exclusive OS flock on ackDir RIGHT BEFORE WakeBot returns!
		releaseFlock := startCrossProcessFlock(t, ackDir)
		close(releaseWake)
		// Give executeClaimedWakeIntent time to enter RecordWakeDispatchAckWithDigestCtx and block on flock.
		time.Sleep(30 * time.Millisecond)

		closeStart := time.Now()
		svc.Close()
		closeElapsed := time.Since(closeStart)
		if closeElapsed > 200*time.Millisecond {
			releaseFlock()
			t.Fatalf("R13-P1-2 VIOLATION: Close() blocked %v (CloseTimeout=40ms)!", closeElapsed)
		}

		id := intentID.Load().(string)
		var stAtClose string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, id).Scan(&stAtClose)
		if stAtClose != "claimed" {
			releaseFlock()
			t.Fatalf("expected status='claimed' right after Close(), got %q", stAtClose)
		}
		wsAtClose := len(hub.snapshot())

		// Release cross-process OS flock AFTER Close() returned!
		releaseFlock()
		select {
		case <-sendDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("SendMessage goroutine did not exit after Close()")
		}
		time.Sleep(80 * time.Millisecond)

		var stAfterRelease string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, id).Scan(&stAfterRelease)
		if stAfterRelease != "claimed" {
			t.Fatalf("R13-P1-2 VIOLATION: SQLite wake intent transitioned %q -> %q AFTER Close() returned!", stAtClose, stAfterRelease)
		}
		if gotWS := len(hub.snapshot()); gotWS != wsAtClose {
			t.Fatalf("R13-P1-2 VIOLATION: emitted %d WS frames AFTER Close() returned!", gotWS-wsAtClose)
		}
		if _, err := os.Stat(filepath.Join(ackDir, id+".dispatching")); err != nil {
			t.Fatalf("R13-P1-2 VIOLATION: pre-dispatch marker missing after interrupted Close(): %v", err)
		}
		_ = db.Close()

		// Reopen: pre-dispatch marker MUST hold intent ambiguous with ZERO attempt-2 replay!
		var replayWakes atomic.Int32
		driver2 := &r5CallbackWakeDriver{
			fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
				replayWakes.Add(1)
				p := im.PhaseWorking
				return im.BotWakeResult{Phase: &p}, nil
			},
		}
		db2 := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db2.Close() }()
		store2, _ := im.NewStore(ctx, db2.Writer(), db2.Reader())
		svc2, _ := im.NewService(ctx, im.ServiceOptions{Store: store2, BotWake: driver2})
		svc2.Start(ctx)
		time.Sleep(150 * time.Millisecond)
		svc2.Close()

		if replayWakes.Load() != 0 {
			t.Fatalf("R13-P1-2 VIOLATION: interrupted post-driver wake replayed %d times on restart!", replayWakes.Load())
		}
	})

	t.Run("canceled_company_unenroll_returns_promptly_under_post_driver_flock", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r13-p12-unenroll.db")
		ackDir := dbPath + ".im-wake-acks"

		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r13_12u", MemberID: "mem_r13_12u",
					Member: im.WireMember{ID: "mem_r13_12u", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_r13_12u", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
				writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
				writeTestJSON(w, http.StatusCreated, map[string]any{
					"bot": im.WireMember{ID: "mem_bot_r13_12u", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "botr1312u", DisplayName: "Bot 13-12U"},
				})
			case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
				writeTestJSON(w, http.StatusOK, map[string]any{"status": "offboarded"})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
				chName := "r13-12u"
				writeTestJSON(w, http.StatusCreated, map[string]any{
					"conversation": im.WireConversation{ID: "conv_r13_12u_remote", Kind: im.ConversationKindChannel, Name: &chName},
				})
			default:
				writeTestJSON(w, http.StatusOK, map[string]any{})
			}
		}))
		defer srv.Close()

		inWake := make(chan struct{})
		releaseWake := make(chan struct{})
		driver := &r5CallbackWakeDriver{
			fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
				close(inWake)
				<-releaseWake
				p := im.PhaseWorking
				return im.BotWakeResult{Phase: &p}, nil
			},
		}
		svc, _ := im.NewService(ctx, im.ServiceOptions{
			Store:              store,
			KeyStore:           im.NewMemoryKeyStore(),
			BotWake:            driver,
			WakePersistTimeout: 2 * time.Second,
			CloseTimeout:       100 * time.Millisecond,
		})
		defer svc.Close()

		if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c13-12u", DeviceLabel: "Mac"}); err != nil {
			t.Fatalf("Enroll: %v", err)
		}
		bot, _ := svc.RegisterLocalBot(ctx, "bot-r13-12u", "botr1312u", "Bot 13-12U")
		if _, err := svc.PublishBots(ctx, []string{"bot-r13-12u"}, true); err != nil {
			t.Fatalf("PublishBots: %v", err)
		}
		ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{
			Name: "r13-12u", MemberIDs: []string{bot.ID},
		})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}

		sendDone := make(chan error, 1)
		go func() {
			_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
				Body: "@botr1312u company post-driver flock", ClientMsgID: "cmsg_r13_12u", Mentions: []string{bot.ID},
			})
			sendDone <- serr
		}()

		<-inWake
		releaseFlock := startCrossProcessFlock(t, ackDir)
		close(releaseWake)
		time.Sleep(30 * time.Millisecond)

		// Cancel Unenroll after 30ms while cross-process flock is STILL held!
		uCtx, uCancel := context.WithTimeout(ctx, 30*time.Millisecond)
		uStart := time.Now()
		_, uErr := svc.Unenroll(uCtx, true)
		uElapsed := time.Since(uStart)
		uCancel()

		if uErr == nil {
			t.Fatalf("expected canceled Unenroll to fail while flock held, got nil")
		}
		if uElapsed > 150*time.Millisecond {
			releaseFlock()
			t.Fatalf("R13-P1-2 VIOLATION: canceled company Unenroll blocked %v under post-driver flock (want <150ms)!", uElapsed)
		}

		releaseFlock()
		<-sendDone
	})
}

// R13-P1-3: A company wake admitted before Unenroll that blocks on OS directory flock while
// Unenroll enters blocked DELETE /v1/bots/{id} MUST NEVER invoke WakeBot when flock releases
// while DELETE is still blocked (zero WakeBot calls, matching start marker removed cleanly)!
func TestR13_P1_3_CompanyWakeBlockedOnFlockNeverCallsWakeBotDuringBlockedUnenroll(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r13-p13.db")
	ackDir := dbPath + ".im-wake-acks"

	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	inDelete := make(chan struct{})
	releaseDelete := make(chan struct{})
	var deleteOnce sync.Once

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r13_13", MemberID: "mem_r13_13",
				Member: im.WireMember{ID: "mem_r13_13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r13_13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "mem_bot_r13_13", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "botr1313", DisplayName: "Bot 13-13"},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			deleteOnce.Do(func() { close(inDelete) })
			<-releaseDelete
			writeTestJSON(w, http.StatusOK, map[string]any{"status": "offboarded"})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r13-13"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_r13_13_remote", Kind: im.ConversationKindChannel, Name: &chName},
			})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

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
		KeyStore:     im.NewMemoryKeyStore(),
		BotWake:      driver,
		CloseTimeout: 200 * time.Millisecond,
	})
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c13-13", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	bot, _ := svc.RegisterLocalBot(ctx, "bot-r13-13", "botr1313", "Bot 13-13")
	if _, err := svc.PublishBots(ctx, []string{"bot-r13-13"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name: "r13-13", MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// Hold cross-process flock on ackDir BEFORE SendMessage triggers company wake admission,
	// so the admitted company wake blocks inside RecordWakeDispatchStartCtx!
	releaseFlock := startCrossProcessFlock(t, ackDir)

	sendDone := make(chan error, 1)
	go func() {
		_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
			Body: "@botr1313 blocked-unenroll race", ClientMsgID: "cmsg_r13_13", Mentions: []string{bot.ID},
		})
		sendDone <- serr
	}()
	// Give SendMessage time to commit & admit company wake into RecordWakeDispatchStartCtx.
	time.Sleep(40 * time.Millisecond)

	// Start Unenroll and wait until DELETE /v1/bots/{id} is actively blocked!
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()

	select {
	case <-inDelete:
	case <-time.After(3 * time.Second):
		releaseFlock()
		close(releaseDelete)
		t.Fatalf("Unenroll never reached DELETE /v1/bots/{id}")
	}

	// Release flock while DELETE /v1/bots/{id} is STILL blocked!
	releaseFlock()
	select {
	case <-sendDone:
	case <-time.After(3 * time.Second):
		close(releaseDelete)
		t.Fatalf("SendMessage did not finish after flock release")
	}
	time.Sleep(50 * time.Millisecond)

	if wakes.Load() != 0 {
		close(releaseDelete)
		t.Fatalf("R13-P1-3 VIOLATION: company WakeBot executed %d times during blocked DELETE /v1/bots!", wakes.Load())
	}

	// Release DELETE /v1/bots and verify Unenroll completes cleanly!
	close(releaseDelete)
	if uerr := <-unenrollDone; uerr != nil {
		t.Fatalf("Unenroll failed: %v", uerr)
	}
	if wakes.Load() != 0 {
		t.Fatalf("R13-P1-3 VIOLATION: WakeBot invoked %d times after Unenroll!", wakes.Load())
	}
}

// R13-P1-4: Conditional marker & ack deleters (DeleteWakeDispatchStartMatchingCtx,
// DeleteWakeDispatchAckWithDigestCtx, DeleteWakeDispatchAckOnlyWithDigestCtx) MUST run
// the shared strict single-pass scanner + canonical-key + semantic validation, preserving
// damaged provenance untouched and returning ErrWakeDispatchConflict!
func TestR13_P1_4_ConditionalDeletersPreserveDamagedProvenance(t *testing.T) {
	ctx := context.Background()

	damagedMarkers := []struct {
		name string
		raw  []byte
	}{
		{
			name: "duplicate_attempt_9_then_1",
			raw:  []byte(`{"intent_id":"wake_r13_m","attempt":9,"attempt":1,"lease_owner":"lease_1"}`),
		},
		{
			name: "duplicate_conflicting_lease_owner",
			raw:  []byte(`{"intent_id":"wake_r13_m","attempt":1,"lease_owner":"lease_other","lease_owner":"lease_1"}`),
		},
		{
			name: "noncanonical_uppercase_ATTEMPT",
			raw:  []byte(`{"intent_id":"wake_r13_m","ATTEMPT":1,"lease_owner":"lease_1"}`),
		},
		{
			name: "mismatched_body_intent_id",
			raw:  []byte(`{"intent_id":"wake_r13_other","attempt":1,"lease_owner":"lease_1"}`),
		},
	}

	for _, tc := range damagedMarkers {
		t.Run("start_marker_"+tc.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r13-p14-m-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"
			if err := os.MkdirAll(ackDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			markerPath := filepath.Join(ackDir, "wake_r13_m.dispatching")
			if err := os.WriteFile(markerPath, tc.raw, 0o600); err != nil {
				t.Fatalf("write marker: %v", err)
			}

			db := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db.Close() }()
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

			err := store.DeleteWakeDispatchStartMatchingCtx(ctx, "wake_r13_m", 1, "lease_1")
			if !errors.Is(err, im.ErrWakeDispatchConflict) {
				t.Fatalf("R13-P1-4 VIOLATION (%s): DeleteWakeDispatchStartMatchingCtx returned %v, want ErrWakeDispatchConflict", tc.name, err)
			}
			after, rerr := os.ReadFile(markerPath)
			if rerr != nil {
				t.Fatalf("R13-P1-4 VIOLATION (%s): damaged start marker was deleted! err=%v", tc.name, rerr)
			}
			if !bytes.Equal(after, tc.raw) {
				t.Fatalf("R13-P1-4 VIOLATION (%s): damaged start marker bytes changed!", tc.name)
			}
		})
	}

	nowTS := im.FormatTimestamp(time.Now().UTC())
	damagedAcks := []struct {
		name string
		raw  []byte
	}{
		{
			name: "duplicate_attempt_ack",
			raw:  []byte(`{"intent_id":"wake_r13_a","conversation_id":"conv_1","message_id":"msg_1","bot_member_id":"bot_1","attempt":9,"attempt":1,"lease_owner":"lease_1","status":"done","dispatched":true,"dispatched_at":"` + nowTS + `","receipt":{"message_id":"msg_1","bot_member_id":"bot_1"},"meta":{"message_id":"msg_1","bot_member_id":"bot_1"}}`),
		},
		{
			name: "uppercase_ATTEMPT_ack",
			raw:  []byte(`{"intent_id":"wake_r13_a","conversation_id":"conv_1","message_id":"msg_1","bot_member_id":"bot_1","ATTEMPT":1,"lease_owner":"lease_1","status":"done","dispatched":true,"dispatched_at":"` + nowTS + `","receipt":{"message_id":"msg_1","bot_member_id":"bot_1"},"meta":{"message_id":"msg_1","bot_member_id":"bot_1"}}`),
		},
		{
			name: "semantically_invalid_receipt_mismatch_ack",
			raw:  []byte(`{"intent_id":"wake_r13_a","conversation_id":"conv_1","message_id":"msg_1","bot_member_id":"bot_1","attempt":1,"lease_owner":"lease_1","status":"done","dispatched":true,"dispatched_at":"` + nowTS + `","receipt":{"message_id":"msg_bad","bot_member_id":"bot_1"},"meta":{"message_id":"msg_1","bot_member_id":"bot_1"}}`),
		},
	}

	for _, tc := range damagedAcks {
		t.Run("ack_"+tc.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r13-p14-a-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"
			if err := os.MkdirAll(ackDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			ackPath := filepath.Join(ackDir, "wake_r13_a.json")
			if err := os.WriteFile(ackPath, tc.raw, 0o600); err != nil {
				t.Fatalf("write ack: %v", err)
			}

			db := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db.Close() }()
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
			digest := sha256.Sum256(tc.raw)

			if err := store.DeleteWakeDispatchAckWithDigestCtx(ctx, "wake_r13_a", 1, "lease_1", digest); !errors.Is(err, im.ErrWakeDispatchConflict) {
				t.Fatalf("R13-P1-4 VIOLATION (%s): DeleteWakeDispatchAckWithDigestCtx returned %v, want ErrWakeDispatchConflict", tc.name, err)
			}
			if err := store.DeleteWakeDispatchAckOnlyWithDigestCtx(ctx, "wake_r13_a", 1, "lease_1", digest); !errors.Is(err, im.ErrWakeDispatchConflict) {
				t.Fatalf("R13-P1-4 VIOLATION (%s): DeleteWakeDispatchAckOnlyWithDigestCtx returned %v, want ErrWakeDispatchConflict", tc.name, err)
			}
			after, rerr := os.ReadFile(ackPath)
			if rerr != nil {
				t.Fatalf("R13-P1-4 VIOLATION (%s): damaged ack was deleted! err=%v", tc.name, rerr)
			}
			if !bytes.Equal(after, tc.raw) {
				t.Fatalf("R13-P1-4 VIOLATION (%s): damaged ack bytes changed!", tc.name)
			}
		})
	}
}
