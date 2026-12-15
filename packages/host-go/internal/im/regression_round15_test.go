package im_test

import (
	"bytes"
	"context"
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
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// R15-P1-1: A transient SQLite reader timeout during pre-driver wake lookups (after the intent
// has already been claimed) MUST release the undispatched claim via the guarded deferred-release
// path rather than stranding the intent permanently in 'claimed'!
func TestR15_P1_1_TransientPreDispatchReadErrorReleasesClaimAndNeverStrands(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p11.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	// Constrain reader pool to 1 connection so reserving it deterministically blocks pre-driver reads.
	db.Reader().SetMaxOpenConns(1)

	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	writerReserved := make(chan struct{})
	var releaseWriter func()
	var hookOnce sync.Once
	var armHook atomic.Bool
	hub := &hookWSBroadcaster{
		onEmit: func(event string) {
			if armHook.Load() && event == "im:message" {
				hookOnce.Do(func() {
					releaseWriter = reserveSQLiteWriter(t, db.Writer())
					close(writerReserved)
				})
			}
		},
	}

	var wakes atomic.Int32
	wakeDone := make(chan struct{}, 2)
	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			wakes.Add(1)
			select {
			case wakeDone <- struct{}{}:
			default:
			}
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p}, nil
		},
	}

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		WSHub:              hub,
		BotWake:            driver,
		WakePersistTimeout: 40 * time.Millisecond,
		CloseTimeout:       200 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "bot-r15-11", "botr1511", "Bot 15-11")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-11", MemberIDs: []string{bot.ID}})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	armHook.Store(true)
	sendDone := make(chan error, 1)
	go func() {
		_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
			Body:        "@botr1511 transient pre-read",
			ClientMsgID: "cmsg_r15_11",
			Mentions:    []string{bot.ID},
		})
		sendDone <- serr
	}()

	select {
	case <-writerReserved:
	case <-time.After(3 * time.Second):
		t.Fatalf("im:message hook did not fire")
	}
	// Wait for drainBotFIFO to finish HasPendingWakeIntent on reader and block on writer for Claim.
	time.Sleep(30 * time.Millisecond)

	// Reserve the sole reader connection, then release the writer so ClaimNextWakeIntentFiltered
	// commits status='claimed' and GetConversation(preCtx) blocks until WakePersistTimeout (40ms)!
	rConn, err := db.Reader().Conn(ctx)
	if err != nil {
		releaseWriter()
		t.Fatalf("acquire sole reader conn: %v", err)
	}
	releaseWriter()

	// Wait past WakePersistTimeout so pre-driver GetConversation times out transiently.
	time.Sleep(100 * time.Millisecond)
	_ = rConn.Close()

	select {
	case serr := <-sendDone:
		if serr != nil {
			t.Fatalf("SendMessage unexpected error: %v", serr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("SendMessage did not return")
	}

	// Trigger FIFO drain (or wait for auto-recovery drain) — intent MUST NOT be stranded in 'claimed'!
	svc.Start(ctx)
	select {
	case <-wakeDone:
	case <-time.After(3 * time.Second):
		var claimed, pending int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'claimed'`).Scan(&claimed)
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'pending'`).Scan(&pending)
		t.Fatalf("R15-P1-1 VIOLATION: wake stranded after transient pre-read error! wakes=%d claimed=%d pending=%d",
			wakes.Load(), claimed, pending)
	}
	time.Sleep(60 * time.Millisecond)

	if wakes.Load() != 1 {
		t.Fatalf("R15-P1-1 VIOLATION: expected exactly 1 wake, got %d", wakes.Load())
	}
	var claimed int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'claimed'`).Scan(&claimed)
	if claimed != 0 {
		t.Fatalf("R15-P1-1 VIOLATION: %d intents remained stranded in claimed", claimed)
	}
}

// R15-P1-2: Unique per-claim lease tokens and exclusive single-flight deferred-release ownership
// MUST prevent an older deferred release from ever undoing a newer claim or causing 'ambiguous'
// transitions across 24 concurrent aborted-unenroll stress trials!
func TestR15_P1_2_UniqueClaimLeaseAndConcurrentAbortedUnenrollStress(t *testing.T) {
	ctx := context.Background()

	t.Run("stale_lease_token_release_cannot_undo_newer_claim_with_same_attempt", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r15-p12-cas.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
		svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
		defer svc.Close()

		bot, _ := svc.RegisterLocalBot(ctx, "bot-r15-12c", "botr1512c", "Bot 15-12C")
		ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-12c", MemberIDs: []string{bot.ID}})
		batch, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary: im.Message{
				ID: "msg_r15_12c", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
				ClientMsgID: "cmsg_r15_12c", Body: "@botr1512c cas", Mentions: []string{bot.ID},
				SyncState: im.SyncStateLocalOnly,
			},
			IsHumanSender: true, EvaluateBotWakes: true,
			WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
		})
		if err != nil || len(batch.WakeIntents) != 1 {
			t.Fatalf("seed: %v", err)
		}
		intentID := batch.WakeIntents[0].ID

		// Claim 1 with unique lease token "svc_x:1" -> release back to pending (attempts 1->0).
		c1, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "svc_x:1", time.Now().UTC())
		if err != nil || c1 == nil || c1.Attempts != 1 {
			t.Fatalf("claim 1: %+v err=%v", c1, err)
		}
		if err := store.ReleaseClaimedWakeIntentToPending(ctx, intentID, 1, "svc_x:1"); err != nil {
			t.Fatalf("release 1: %v", err)
		}
		// Claim 2 with distinct unique lease token "svc_x:2" (attempts is again 1!).
		c2, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "svc_x:2", time.Now().UTC())
		if err != nil || c2 == nil || c2.Attempts != 1 {
			t.Fatalf("claim 2: %+v err=%v", c2, err)
		}

		// Late/overlapping release carrying Claim 1's stale lease token MUST NOT release Claim 2!
		if _, err := store.ReleaseClaimedWakeIntentIfNoArtifactCtx(ctx, intentID, 1, "svc_x:1"); err != nil {
			t.Fatalf("stale release err: %v", err)
		}
		var st, lease string
		_ = db.Reader().QueryRowContext(ctx, `
			SELECT w.status, st.lease_owner
			FROM im_wake_intents w JOIN im_wake_intent_state st ON st.intent_id = w.id
			WHERE w.id = ?
		`, intentID).Scan(&st, &lease)
		if st != "claimed" || lease != "svc_x:2" {
			t.Fatalf("R15-P1-2 VIOLATION: stale release undid newer claim! got status=%q lease=%q (want claimed, svc_x:2)", st, lease)
		}
	})

	t.Run("24_trials_overlapping_aborted_unenrolls_never_ambiguous", func(t *testing.T) {
		const trials = 24
		for trial := 0; trial < trials; trial++ {
			dbPath := filepath.Join(t.TempDir(), fmt.Sprintf("r15-p12-t%d.db", trial))
			ackDir := dbPath + ".im-wake-acks"
			db := openTestSQLiteAtPath(t, dbPath)
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
					writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
						DeviceID: "dev_r15_12", MemberID: "mem_r15_12",
						Member: im.WireMember{ID: "mem_r15_12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
					})
				case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
					writeTestJSON(w, http.StatusOK, map[string]any{
						"members": []im.WireMember{{ID: "mem_r15_12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
					})
				case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
					writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
				case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
					writeTestJSON(w, http.StatusCreated, map[string]any{
						"bot": im.WireMember{ID: "mem_bot_r15_12", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "botr1512", DisplayName: "Bot 15-12"},
					})
				case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"503"}}`))
				case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
					chName := "r15-12"
					writeTestJSON(w, http.StatusCreated, map[string]any{
						"conversation": im.WireConversation{ID: "conv_r15_12_remote", Kind: im.ConversationKindChannel, Name: &chName},
					})
				default:
					writeTestJSON(w, http.StatusOK, map[string]any{})
				}
			}))

			var wakes atomic.Int32
			wakeDone := make(chan struct{}, 2)
			driver := &r5CallbackWakeDriver{
				fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
					wakes.Add(1)
					time.Sleep(5 * time.Millisecond)
					select {
					case wakeDone <- struct{}{}:
					default:
					}
					p := im.PhaseWorking
					return im.BotWakeResult{Phase: &p}, nil
				},
			}
			svc, _ := im.NewService(ctx, im.ServiceOptions{
				Store:              store,
				KeyStore:           im.NewMemoryKeyStore(),
				BotWake:            driver,
				WakePersistTimeout: 25 * time.Millisecond,
				CloseTimeout:       200 * time.Millisecond,
			})
			_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c15-12", DeviceLabel: "Mac"})
			bot, _ := svc.RegisterLocalBot(ctx, "bot-r15-12", "botr1512", "Bot 15-12")
			_, _ = svc.PublishBots(ctx, []string{"bot-r15-12"}, true)
			ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-12", MemberIDs: []string{bot.ID}})

			releaseFlock := startCrossProcessFlock(t, ackDir)
			sendDone := make(chan struct{})
			go func() {
				_, _ = svc.SendMessage(ctx, ch.ID, im.SendInput{
					Body: "@botr1512 stress", ClientMsgID: fmt.Sprintf("cmsg_r15_12_%d", trial), Mentions: []string{bot.ID},
				})
				close(sendDone)
			}()

			// Wait for initial claim.
			for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
				var cnt int
				_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'claimed'`).Scan(&cnt)
				if cnt == 1 {
					break
				}
				time.Sleep(2 * time.Millisecond)
			}

			// Reserve writer briefly so release times out, then fire two overlapping aborted Unenrolls!
			relWriter := reserveSQLiteWriter(t, db.Writer())
			var uWG sync.WaitGroup
			uWG.Add(2)
			go func() {
				defer uWG.Done()
				_, _ = svc.Unenroll(ctx, true)
			}()
			time.Sleep(35 * time.Millisecond)
			relWriter()
			releaseFlock()
			go func() {
				defer uWG.Done()
				_, _ = svc.Unenroll(ctx, true)
			}()

			uWG.Wait()
			<-sendDone

			select {
			case <-wakeDone:
			case <-time.After(3 * time.Second):
				svc.Close()
				srv.Close()
				_ = db.Close()
				t.Fatalf("trial %d: wake never dispatched after aborted unenroll", trial)
			}
			// Wait for finalization to settle.
			var finalStatus string
			for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
				_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents LIMIT 1`).Scan(&finalStatus)
				if finalStatus == "done" || finalStatus == "ambiguous" {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}

			svc.Close()
			srv.Close()
			_ = db.Close()

			if finalStatus != "done" || wakes.Load() != 1 {
				t.Fatalf("R15-P1-2 VIOLATION (trial %d): expected status='done' and wakes=1, got status=%q wakes=%d",
					trial, finalStatus, wakes.Load())
			}
		}
	})
}

// R15-P1-3: Artifact verification and SQLite claim release MUST be atomic — injecting a
// <intentID>.0123456789abcdef.tmp artifact while the release tx is blocked on SQLite's writer
// MUST prevent the release to 'pending' and yield ZERO wakes!
func TestR15_P1_3_AtomicArtifactGuardRejectsTmpInjectedWhileSQLiteBlocked(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p13.db")
	ackDir := dbPath + ".im-wake-acks"
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "bot-r15-13", "botr1513", "Bot 15-13")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-13", MemberIDs: []string{bot.ID}})
	batch, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r15_13", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r15_13", Body: "@botr1513 atomic tmp", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	if err != nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed: %v", err)
	}
	intentID := batch.WakeIntents[0].ID
	if _, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "svc_r15_13:1", time.Now().UTC()); err != nil {
		t.Fatalf("claim: %v", err)
	}

	// Reserve SQLite writer so ReleaseClaimedWakeIntentIfNoArtifactCtx passes the initial check,
	// holds flock, and blocks waiting on SQLite's writer!
	releaseWriter := reserveSQLiteWriter(t, db.Writer())

	type relRes struct {
		hasArt bool
		err    error
	}
	done := make(chan relRes, 1)
	go func() {
		h, rerr := store.ReleaseClaimedWakeIntentIfNoArtifactCtx(ctx, intentID, 1, "svc_r15_13:1")
		done <- relRes{hasArt: h, err: rerr}
	}()
	time.Sleep(40 * time.Millisecond)

	// Inject <intentID>.0123456789abcdef.tmp while SQLite is blocked, then release SQLite!
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		releaseWriter()
		t.Fatalf("mkdir ackDir: %v", err)
	}
	tmpPath := filepath.Join(ackDir, intentID+".0123456789abcdef.tmp")
	if err := os.WriteFile(tmpPath, []byte(`{"intent_id":"`+intentID+`","attempt":1}`), 0o600); err != nil {
		releaseWriter()
		t.Fatalf("write tmp: %v", err)
	}
	releaseWriter()

	res := <-done
	if res.err != nil {
		t.Fatalf("ReleaseClaimedWakeIntentIfNoArtifactCtx err: %v", res.err)
	}
	if !res.hasArt {
		t.Fatalf("R15-P1-3 VIOLATION: injected .tmp artifact during SQLite wait was missed (hasArt=false)!")
	}
	var st string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
	if st != "claimed" {
		t.Fatalf("R15-P1-3 VIOLATION: intent was released to %q despite newly present .tmp artifact!", st)
	}
}

// R15-P1-4: Deferred aborted-unenroll recovery MUST inspect acknowledgment bodies (not just
// filenames) so a valid acknowledgment renamed to other.json blocks release and prevents replay!
func TestR15_P1_4_DeferredRecoveryProtectsRenamedOtherJSONAck(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p14.db")
	ackDir := dbPath + ".im-wake-acks"
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	inDelete := make(chan struct{})
	releaseDelete := make(chan struct{})
	var delOnce sync.Once

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r15_14", MemberID: "mem_r15_14",
				Member: im.WireMember{ID: "mem_r15_14", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r15_14", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "mem_bot_r15_14", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "botr1514", DisplayName: "Bot 15-14"},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			delOnce.Do(func() { close(inDelete) })
			<-releaseDelete
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"503"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r15-14"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_r15_14_remote", Kind: im.ConversationKindChannel, Name: &chName},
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
		Store:              store,
		KeyStore:           im.NewMemoryKeyStore(),
		BotWake:            driver,
		WakePersistTimeout: 40 * time.Millisecond,
		CloseTimeout:       200 * time.Millisecond,
	})
	defer svc.Close()

	_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c15-14", DeviceLabel: "Mac"})
	bot, _ := svc.RegisterLocalBot(ctx, "bot-r15-14", "botr1514", "Bot 15-14")
	_, _ = svc.PublishBots(ctx, []string{"bot-r15-14"}, true)
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-14", MemberIDs: []string{bot.ID}})

	releaseFlock := startCrossProcessFlock(t, ackDir)
	sendDone := make(chan struct{})
	go func() {
		_, _ = svc.SendMessage(ctx, ch.ID, im.SendInput{
			Body: "@botr1514 renamed ack", ClientMsgID: "cmsg_r15_14", Mentions: []string{bot.ID},
		})
		close(sendDone)
	}()

	var intentID, msgID, leaseOwner string
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		if err := db.Reader().QueryRowContext(ctx, `
			SELECT w.id, w.message_id, st.lease_owner
			FROM im_wake_intents w JOIN im_wake_intent_state st ON st.intent_id = w.id
			WHERE w.status = 'claimed' LIMIT 1
		`).Scan(&intentID, &msgID, &leaseOwner); err == nil && intentID != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if intentID == "" {
		releaseFlock()
		t.Fatalf("did not observe claimed intent")
	}

	// Reserve writer so initial release times out and registers deferred release.
	releaseWriter := reserveSQLiteWriter(t, db.Writer())
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()
	<-inDelete
	<-sendDone

	// Place a valid acknowledgment referencing intentID under renamed filename "other.json"!
	working := im.PhaseWorking
	nowTS := im.FormatTimestamp(time.Now().UTC())
	rawAck, err := json.Marshal(im.WakeDispatchAck{
		IntentID: intentID, ConversationID: ch.ID, MessageID: msgID, BotMemberID: bot.ID,
		Attempt: 1, LeaseOwner: leaseOwner, Status: "done", Dispatched: true, DispatchedAt: nowTS,
		Receipt: im.Receipt{MessageID: msgID, BotMemberID: bot.ID, Phase: &working, UpdatedAt: nowTS},
		Meta:    im.ReceiptMeta{MessageID: msgID, BotMemberID: bot.ID},
	})
	if err != nil {
		releaseWriter()
		releaseFlock()
		close(releaseDelete)
		t.Fatalf("marshal ack: %v", err)
	}
	otherPath := filepath.Join(ackDir, "other.json")
	if err := os.WriteFile(otherPath, rawAck, 0o600); err != nil {
		releaseWriter()
		releaseFlock()
		close(releaseDelete)
		t.Fatalf("write other.json: %v", err)
	}

	releaseWriter()
	releaseFlock()
	close(releaseDelete)
	<-unenrollDone
	time.Sleep(150 * time.Millisecond)

	if wakes.Load() != 0 {
		t.Fatalf("R15-P1-4 VIOLATION: deferred recovery ignored renamed other.json and dispatched %d wakes!", wakes.Load())
	}
	var st string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
	if st == "done" || st == "pending" {
		t.Fatalf("R15-P1-4 VIOLATION: intent transitioned to %q despite renamed other.json evidence!", st)
	}
	if _, err := os.Stat(otherPath); err != nil {
		t.Fatalf("R15-P1-4 VIOLATION: other.json evidence missing: %v", err)
	}
}

// R15-P1-5: Outbox reconciliation/failure and outbox row updates MUST commit atomically in ONE
// SQLite transaction and NEVER swallow SQLite persistence errors (or increment Flushed on failure)!
func TestR15_P1_5_OutboxAtomicPersistencePropagatesErrors(t *testing.T) {
	ctx := context.Background()

	t.Run("permanent_400_failed_message_update_rolls_back_atomically", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r15-p15-400.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r15_15a", MemberID: "mem_r15_15a",
					Member: im.WireMember{ID: "mem_r15_15a", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_r15_15a", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
				writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
				chName := "r15-15a"
				writeTestJSON(w, http.StatusCreated, map[string]any{
					"conversation": im.WireConversation{ID: "conv_r15_15a_r", Kind: im.ConversationKindChannel, Name: &chName},
				})
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"code":"INVALID_ARGUMENT","message":"perm 400"}}`))
			default:
				writeTestJSON(w, http.StatusOK, map[string]any{})
			}
		}))
		defer srv.Close()

		hub := &captureWSBroadcaster{}
		svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore(), WSHub: hub})
		defer svc.Close()
		_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c15-15a", DeviceLabel: "Mac"})
		ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-15a"})
		_, _ = svc.FlushOutbox(ctx)
		sent, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "bad 400", ClientMsgID: "cmsg_r15_15a"})
		if err != nil {
			t.Fatalf("SendMessage: %v", err)
		}

		// Inject SQLite failure when updating im_messages.sync_state = 'failed'!
		if _, err := db.Writer().ExecContext(ctx, `
			CREATE TRIGGER fail_msg_sync_update BEFORE UPDATE OF sync_state ON im_messages
			WHEN NEW.sync_state = 'failed'
			BEGIN
				SELECT RAISE(ABORT, 'injected_msg_fail');
			END;
		`); err != nil {
			t.Fatalf("create trigger: %v", err)
		}
		wsBefore := len(hub.snapshot())

		_, flushErr := svc.FlushOutbox(ctx)
		if flushErr == nil {
			t.Fatalf("R15-P1-5 VIOLATION: FlushOutbox swallowed SQLite failure during permanent 400 persistence!")
		}

		// Atomic rollback: outbox MUST NOT be 'failed' while message stays 'pending_sync', and 0 WS frames emitted!
		var obStatus, msgSync string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_outbox LIMIT 1`).Scan(&obStatus)
		_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state FROM im_messages WHERE id = ?`, sent.Message.ID).Scan(&msgSync)
		if obStatus == "failed" && msgSync != "failed" {
			t.Fatalf("R15-P1-5 VIOLATION: outbox=%q diverged from message sync_state=%q!", obStatus, msgSync)
		}
		if gotWS := len(hub.snapshot()); gotWS != wsBefore {
			t.Fatalf("R15-P2-1 VIOLATION: emitted %d WS frames despite failed persistence!", gotWS-wsBefore)
		}
	})

	t.Run("http_2xx_failed_outbox_delete_rolls_back_atomically_and_returns_error", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r15-p15-2xx.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		var postCount atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r15_15b", MemberID: "mem_r15_15b",
					Member: im.WireMember{ID: "mem_r15_15b", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_r15_15b", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
				writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
				chName := "r15-15b"
				writeTestJSON(w, http.StatusCreated, map[string]any{
					"conversation": im.WireConversation{ID: "conv_r15_15b_r", Kind: im.ConversationKindChannel, Name: &chName},
				})
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
				postCount.Add(1)
				writeTestJSON(w, http.StatusCreated, map[string]any{
					"message": im.WireMessage{
						ID: "msg_remote_15b", ConversationID: "conv_r15_15b_r",
						SenderMemberID: "mem_r15_15b", SenderDeviceID: "dev_r15_15b",
						ClientMsgID: "cmsg_r15_15b", Body: "ok 201", CreatedAt: im.NowTimestamp(),
					},
				})
			default:
				writeTestJSON(w, http.StatusOK, map[string]any{})
			}
		}))
		defer srv.Close()

		hub := &captureWSBroadcaster{}
		svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore(), WSHub: hub})
		defer svc.Close()
		_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c15-15b", DeviceLabel: "Mac"})
		ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-15b"})
		_, _ = svc.FlushOutbox(ctx)
		sent, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "ok 201", ClientMsgID: "cmsg_r15_15b"})
		if err != nil {
			t.Fatalf("SendMessage: %v", err)
		}

		// Inject SQLite failure when deleting the outbox row after HTTP 201!
		if _, err := db.Writer().ExecContext(ctx, `
			CREATE TRIGGER fail_outbox_delete BEFORE DELETE ON im_outbox
			BEGIN
				SELECT RAISE(ABORT, 'injected_outbox_del_fail');
			END;
		`); err != nil {
			t.Fatalf("create trigger: %v", err)
		}
		wsBefore := len(hub.snapshot())

		res, flushErr := svc.FlushOutbox(ctx)
		if flushErr == nil {
			t.Fatalf("R15-P1-5 VIOLATION: FlushOutbox swallowed outbox deletion failure after HTTP 201!")
		}
		if res.Flushed != 0 || res.Remaining != 1 {
			t.Fatalf("R15-P1-5 VIOLATION: expected Flushed=0 Remaining=1 on delete failure, got %+v", res)
		}
		var msgSync string
		_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state FROM im_messages WHERE id = ?`, sent.Message.ID).Scan(&msgSync)
		if msgSync == "synced" {
			t.Fatalf("R15-P1-5 VIOLATION: message became 'synced' despite outbox delete rollback!")
		}
		if gotWS := len(hub.snapshot()); gotWS != wsBefore {
			t.Fatalf("R15-P2-1 VIOLATION: emitted %d WS frames despite failed atomic commit!", gotWS-wsBefore)
		}
		if postCount.Load() != 1 {
			t.Fatalf("expected 1 POST, got %d", postCount.Load())
		}
	})
}

// R15-P2-1: A writer-blocked HTTP 400 failure followed by Service.Close() MUST return 409 IM_BUSY,
// perform ZERO SQLite mutations, and emit ZERO late im:changed WS frames!
func TestR15_P2_1_WriterBlockedHTTP400AndCloseEmitsZeroLateWSFrames(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p21.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	var releaseWriter func()
	writerReserved := make(chan struct{})
	var resOnce sync.Once

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r15_21", MemberID: "mem_r15_21",
				Member: im.WireMember{ID: "mem_r15_21", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r15_21", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r15-21"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_r15_21_r", Kind: im.ConversationKindChannel, Name: &chName},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			resOnce.Do(func() {
				releaseWriter = reserveSQLiteWriter(t, db.Writer())
				close(writerReserved)
			})
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"INVALID_ARGUMENT","message":"perm 400"}}`))
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	hub := &captureWSBroadcaster{}
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:        store,
		KeyStore:     im.NewMemoryKeyStore(),
		WSHub:        hub,
		CloseTimeout: 20 * time.Millisecond,
	})
	_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c15-21", DeviceLabel: "Mac"})
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-21"})
	_, _ = svc.FlushOutbox(ctx)
	sent, _ := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "bad 400 close", ClientMsgID: "cmsg_r15_21"})

	flushErrCh := make(chan error, 1)
	go func() {
		_, ferr := svc.FlushOutbox(ctx)
		flushErrCh <- ferr
	}()

	<-writerReserved
	time.Sleep(30 * time.Millisecond)

	svc.Close()
	wsAtClose := len(hub.snapshot())
	var obAtClose, msgAtClose string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_outbox LIMIT 1`).Scan(&obAtClose)
	_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state FROM im_messages WHERE id = ?`, sent.Message.ID).Scan(&msgAtClose)

	releaseWriter()
	ferr := <-flushErrCh
	time.Sleep(60 * time.Millisecond)

	var he *im.HostError
	if !errors.As(ferr, &he) || he.Code != im.HostErrBusy {
		t.Fatalf("R15-P2-1 VIOLATION: expected 409 IM_BUSY, got %v", ferr)
	}
	var obAfter, msgAfter string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_outbox LIMIT 1`).Scan(&obAfter)
	_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state FROM im_messages WHERE id = ?`, sent.Message.ID).Scan(&msgAfter)
	if obAfter != obAtClose || msgAfter != msgAtClose {
		t.Fatalf("R15-P2-1 VIOLATION: post-Close SQLite mutation! outbox %q->%q msg %q->%q", obAtClose, obAfter, msgAtClose, msgAfter)
	}
	if gotWS := len(hub.snapshot()); gotWS != wsAtClose {
		t.Fatalf("R15-P2-1 VIOLATION: emitted %d late WS frames AFTER Close()!", gotWS-wsAtClose)
	}
}

// R15-P2-2: Wake-ack recovery MUST strictly validate the full canonical Receipt schema (rejecting
// missing state fields, missing updated_at, both phase+dispatch null, unknown phase/dispatch enums,
// negative or non-integral queue_position, and malformed timestamps) failing closed without
// marking the intent 'done' or deleting its acknowledgment!
func TestR15_P2_2_ReceiptValidationRejectsAllMalformedVariants(t *testing.T) {
	ctx := context.Background()
	nowTS := im.FormatTimestamp(time.Now().UTC())

	variants := []struct {
		name        string
		receiptJSON string
	}{
		{
			name:        "missing_state_fields",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","updated_at":"` + nowTS + `"}`,
		},
		{
			name:        "missing_updated_at",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","phase":"working","dispatch":null,"queue_position":null}`,
		},
		{
			name:        "both_state_fields_null",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","phase":null,"dispatch":null,"queue_position":null,"updated_at":"` + nowTS + `"}`,
		},
		{
			name:        "unknown_phase_enum",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","phase":"hallucinating","dispatch":null,"queue_position":null,"updated_at":"` + nowTS + `"}`,
		},
		{
			name:        "unknown_dispatch_enum",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","phase":null,"dispatch":"teleported","queue_position":null,"updated_at":"` + nowTS + `"}`,
		},
		{
			name:        "negative_queue_position",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","phase":null,"dispatch":"queued","queue_position":-1,"updated_at":"` + nowTS + `"}`,
		},
		{
			name:        "float_queue_position",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","phase":null,"dispatch":"queued","queue_position":1.5,"updated_at":"` + nowTS + `"}`,
		},
		{
			name:        "malformed_updated_at_timestamp",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","phase":"working","dispatch":null,"queue_position":null,"updated_at":"not-a-timestamp"}`,
		},
		{
			name:        "empty_updated_at_timestamp",
			receiptJSON: `{"message_id":"msg_r15_22","bot_member_id":"BOTID","phase":"working","dispatch":null,"queue_position":null,"updated_at":""}`,
		},
	}

	for _, tc := range variants {
		t.Run(tc.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r15-p22-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"
			db := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db.Close() }()
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
			svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
			bot, _ := svc.RegisterLocalBot(ctx, "bot-r15-22", "botr1522", "Bot 15-22")
			ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r15-22", MemberIDs: []string{bot.ID}})
			batch, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r15_22", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r15_22", Body: "@botr1522 receipt check", Mentions: []string{bot.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
			})
			if err != nil || len(batch.WakeIntents) != 1 {
				t.Fatalf("seed: %v", err)
			}
			intentID := batch.WakeIntents[0].ID
			if _, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_r15_22", time.Now().UTC()); err != nil {
				t.Fatalf("claim: %v", err)
			}
			svc.Close()

			if err := os.MkdirAll(ackDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			recRaw := strings.ReplaceAll(tc.receiptJSON, "BOTID", bot.ID)
			raw := []byte(`{"intent_id":"` + intentID + `","conversation_id":"` + ch.ID + `","message_id":"msg_r15_22","bot_member_id":"` + bot.ID + `","attempt":1,"lease_owner":"lease_r15_22","status":"done","dispatched":true,"dispatched_at":"` + nowTS + `","receipt":` + recRaw + `,"meta":{"MessageID":"msg_r15_22","BotMemberID":"` + bot.ID + `","IsRemote":false,"HopCount":0}}`)
			ackPath := filepath.Join(ackDir, intentID+".json")
			if err := os.WriteFile(ackPath, raw, 0o600); err != nil {
				t.Fatalf("write ack: %v", err)
			}

			reconciled, _ := store.ReconcileDurableWakeAcksForLease(ctx, "new_lease")
			if reconciled != 0 {
				t.Fatalf("R15-P2-2 VIOLATION (%s): malformed receipt reconciled=%d (want 0)", tc.name, reconciled)
			}
			var st string
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
			if st != "ambiguous" {
				t.Fatalf("R15-P2-2 VIOLATION (%s): expected status='ambiguous', got %q", tc.name, st)
			}
			after, rerr := os.ReadFile(ackPath)
			if rerr != nil || !bytes.Equal(after, raw) {
				t.Fatalf("R15-P2-2 VIOLATION (%s): malformed ack was deleted or altered! err=%v", tc.name, rerr)
			}
		})
	}
}

// TestR15_P1_2_RecordWakeDispatchStartPreservesStaleEnrollmentCause verifies that when a
// contended pre-dispatch flock wait is cancelled with ErrStaleEnrollment (e.g. an aborted
// Unenroll tearing down the remote epoch), RecordWakeDispatchStartCtx preserves
// ErrStaleEnrollment instead of downgrading it to plain context.Canceled. Without this,
// executeClaimedWakeBatch misclassifies the aborted-unenroll cancel as a terminal ledger
// failure whenever Unenroll restores s.unenrolling=false before line 3747 executes.
func TestR15_P1_2_RecordWakeDispatchStartPreservesStaleEnrollmentCause(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r15-p12-cause.db")
	ackDir := dbPath + ".im-wake-acks"
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	releaseFlock := startCrossProcessFlock(t, ackDir)
	defer releaseFlock()

	startCtx, startCancel := context.WithCancelCause(ctx)
	go func() {
		time.Sleep(15 * time.Millisecond)
		startCancel(im.ErrStaleEnrollment)
	}()

	err = store.RecordWakeDispatchStartCtx(startCtx, "wake_r15_cause", "enr_r15", 1, "svc_r15:1")
	if !errors.Is(err, im.ErrStaleEnrollment) {
		t.Fatalf("expected ErrStaleEnrollment on epoch-cancelled flock wait, got %v", err)
	}
}
