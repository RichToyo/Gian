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
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// R8 P1-1: Closing admission gates MUST reject BOTH local/company mutations (including
// local SendMessage waiting on SQLite writer when Close() begins) AND post-Close SyncEvents
// (0 signed HTTP requests, 0 cursor advancement, 0 persisted pending wakes).
func TestR8_P1_1_ClosingBlocksLocalSendsAndPostCloseSyncEvents(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	dbPath := filepath.Join(t.TempDir(), "r8-p11.db")
	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, err := im.NewStore(ctx, db1.Writer(), db1.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	var eventCalls atomic.Int32
	var allowEvent3 atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r8_p11", MemberID: "mem_r8_p11",
				Member: im.WireMember{ID: "mem_r8_p11", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r8_p11", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			if allowEvent3.Load() {
				eventCalls.Add(1)
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 3, LatestSeq: 3, HasMore: false})
				return
			}
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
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

	svc1, err := im.NewService(ctx, im.ServiceOptions{
		Store:        store1,
		KeyStore:     im.NewMemoryKeyStore(),
		BotWake:      driver,
		CloseTimeout: 300 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	bot, err := svc1.RegisterLocalBot(ctx, "bot-r8-p11", "botr8p11", "Bot R8 P11")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	localCh, err := svc1.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "local-r8-p11",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc1.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c11", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// Reserve SQLite writer so a local SendMessage blocks before CommitMessageBatch executes,
	// then call Close() concurrently and release writer!
	holdTx, err := db1.Writer().BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("reserve writer: %v", err)
	}
	sendErrCh := make(chan error, 1)
	go func() {
		_, serr := svc1.SendMessage(ctx, localCh.ID, im.SendInput{
			Body:     "@botr8p11 sent during close",
			Mentions: []string{bot.ID},
		})
		sendErrCh <- serr
	}()
	time.Sleep(50 * time.Millisecond)

	closeDone := make(chan struct{})
	go func() {
		svc1.Close()
		close(closeDone)
	}()
	time.Sleep(40 * time.Millisecond)
	_ = holdTx.Rollback()

	<-closeDone
	sendErr := <-sendErrCh
	var he *im.HostError
	if !errors.As(sendErr, &he) || he.Code != im.HostErrBusy {
		t.Fatalf("R8 P1-1 VIOLATION: local SendMessage during Close() returned %v, want 409 IM_BUSY", sendErr)
	}

	// Direct local SendMessage AFTER Close() MUST also fail with 409 IM_BUSY.
	if _, err := svc1.SendMessage(ctx, localCh.ID, im.SendInput{Body: "@botr8p11 after close", Mentions: []string{bot.ID}}); err == nil {
		t.Fatalf("R8 P1-1 VIOLATION: local SendMessage after Close() succeeded")
	}

	// SyncEvents AFTER Close() MUST fail with 409 IM_BUSY, issue 0 HTTP requests, and NOT advance cursor!
	allowEvent3.Store(true)
	if seq, err := svc1.SyncEvents(ctx); err == nil || seq != 0 {
		t.Fatalf("R8 P1-1 VIOLATION: SyncEvents after Close() returned seq=%d err=%v, want error", seq, err)
	}
	if eventCalls.Load() != 0 {
		t.Fatalf("R8 P1-1 VIOLATION: SyncEvents after Close() issued %d HTTP requests", eventCalls.Load())
	}
	acc, err := store1.GetAccount(ctx)
	if err != nil || acc == nil || acc.LastEventSeq != 0 {
		t.Fatalf("R8 P1-1 VIOLATION: cursor advanced after Close(): acc=%+v err=%v", acc, err)
	}

	// Reopen DB: ZERO pending wakes should have been persisted or dispatched!
	_ = db1.Close()
	db2 := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db2.Close() }()
	store2, err := im.NewStore(ctx, db2.Writer(), db2.Reader())
	if err != nil {
		t.Fatalf("NewStore 2: %v", err)
	}
	svc2, err := im.NewService(ctx, im.ServiceOptions{Store: store2, KeyStore: im.NewMemoryKeyStore(), BotWake: driver})
	if err != nil {
		t.Fatalf("NewService 2: %v", err)
	}
	svc2.Start(ctx)
	time.Sleep(120 * time.Millisecond)
	svc2.Close()
	if wakes.Load() != 0 {
		t.Fatalf("R8 P1-1 VIOLATION: reopening dispatched %d wakes from closing send (now=%v)", wakes.Load(), now)
	}
}

// R8 P1-2: Close() MUST remain strictly bounded by CloseTimeout even when SyncEvents holds
// its serialization lock across a blocked WakeBot invocation.
func TestR8_P1_2_CloseBoundedUnderBlockedSyncEventsWakeBot(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	var serveEvent atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r8_p12", MemberID: "mem_r8_p12",
				Member: im.WireMember{ID: "mem_r8_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_r8_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
					{ID: "mem_peer_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "peer", DisplayName: "Peer"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "sync-p12"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: "conv_r8_p12", Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r8_p12", "mem_peer_p12"}, CreatedByMemberID: "mem_r8_p12", CreatedAt: now,
					},
				}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			if !serveEvent.Load() {
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
				return
			}
			serveEvent.Store(false)
			// Timestamp the message after the bot joins. Slow setup can otherwise
			// put it outside the channel watermark's clock skew allowance.
			eventTime := im.NowTimestamp()
			evPayload, _ := json.Marshal(im.WireMessageCreatedPayload{
				Message: im.WireMessage{
					ID: "msg_sync_p12", ConversationID: "conv_r8_p12",
					SenderMemberID: "mem_peer_p12", SenderDeviceID: "dev_peer",
					ClientMsgID: "cmsg_sync_p12", Body: "@botr8p12 wake via sync",
					Mentions: []string{"bot_bot-r8-p12"}, CreatedAt: eventTime,
				},
			})
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
				Events:    []im.WireEvent{{Seq: 1, EventID: "ev_r8_p12_1", Type: im.WireEventMessageCreated, OccurredAt: eventTime, Payload: evPayload}},
				NextSeq:   1,
				LatestSeq: 1,
				HasMore:   false,
			})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	wakeEntered := make(chan struct{})
	releaseWake := make(chan struct{})
	var releaseOnce sync.Once
	doReleaseWake := func() { releaseOnce.Do(func() { close(releaseWake) }) }
	defer doReleaseWake()

	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			close(wakeEntered)
			<-releaseWake
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p}, nil
		},
	}

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:        store,
		KeyStore:     im.NewMemoryKeyStore(),
		BotWake:      driver,
		CloseTimeout: 180 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	bot, err := svc.RegisterLocalBot(ctx, "bot-r8-p12", "botr8p12", "Bot R8 P12")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c12", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	acc, err := store.GetAccount(ctx)
	if err != nil || acc == nil {
		t.Fatalf("GetAccount after enrollment: %v", err)
	}
	name := "sync-p12"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_r8_p12", Kind: im.ConversationKindChannel, Name: &name,
		MemberIDs: []string{"mem_r8_p12", "mem_peer_p12", bot.ID},
	}, "mem_r8_p12", im.ScopeCompany, acc.EnrollmentID); err != nil {
		t.Fatalf("seed conv with bot: %v", err)
	}

	serveEvent.Store(true)
	syncDone := make(chan error, 1)
	go func() {
		_, err := svc.SyncEvents(ctx)
		syncDone <- err
	}()

	select {
	case <-wakeEntered:
	case err := <-syncDone:
		t.Fatalf("SyncEvents returned before WakeBot: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for SyncEvents WakeBot")
	}

	// Close() with CloseTimeout=180ms MUST return strictly bounded (~180ms), NOT waiting 550ms+!
	start := time.Now()
	svc.Close()
	elapsed := time.Since(start)
	if elapsed > 360*time.Millisecond {
		t.Fatalf("R8 P1-2 VIOLATION: Close() with 180ms timeout blocked for %v while SyncEvents held sync lock", elapsed)
	}

	doReleaseWake()
	if err := <-syncDone; err != nil {
		t.Fatalf("SyncEvents: %v", err)
	}
}

// R8 P1-3: Corrupted, truncated, unreadable, temp-only acknowledgments, as well as failed
// ledger creation, MUST ALL fail closed and NEVER replay an already-dispatched intent at attempt 2.
func TestR8_P1_3_DamagedOrUnavailableSidecarLedgerFailsClosedNoReplay(t *testing.T) {
	ctx := context.Background()

	damageCases := []struct {
		name    string
		corrupt func(t *testing.T, ackDir, intentID string)
	}{
		{
			name: "corrupted_json",
			corrupt: func(t *testing.T, ackDir, intentID string) {
				if err := os.MkdirAll(ackDir, 0o700); err != nil {
					t.Fatalf("mkdir: %v", err)
				}
				if err := os.WriteFile(filepath.Join(ackDir, intentID+".json"), []byte("{not valid json!!!"), 0o600); err != nil {
					t.Fatalf("write corrupt: %v", err)
				}
			},
		},
		{
			name: "truncated_json",
			corrupt: func(t *testing.T, ackDir, intentID string) {
				if err := os.MkdirAll(ackDir, 0o700); err != nil {
					t.Fatalf("mkdir: %v", err)
				}
				if err := os.WriteFile(filepath.Join(ackDir, intentID+".json"), []byte(`{"intent_id":"`+intentID+`","attempt":1`), 0o600); err != nil {
					t.Fatalf("write truncated: %v", err)
				}
			},
		},
		{
			name: "unreadable_ack",
			corrupt: func(t *testing.T, ackDir, intentID string) {
				if err := os.MkdirAll(ackDir, 0o700); err != nil {
					t.Fatalf("mkdir: %v", err)
				}
				p := filepath.Join(ackDir, intentID+".json")
				if err := os.WriteFile(p, []byte(`{"intent_id":"`+intentID+`"}`), 0o000); err != nil {
					t.Fatalf("write unreadable: %v", err)
				}
				t.Cleanup(func() { _ = os.Chmod(p, 0o600) })
			},
		},
		{
			name: "temp_only_ack",
			corrupt: func(t *testing.T, ackDir, intentID string) {
				if err := os.MkdirAll(ackDir, 0o700); err != nil {
					t.Fatalf("mkdir: %v", err)
				}
				if err := os.WriteFile(filepath.Join(ackDir, intentID+".deadbeef01234567.tmp"), []byte(`{"intent_id":"`+intentID+`"}`), 0o600); err != nil {
					t.Fatalf("write tmp: %v", err)
				}
			},
		},
	}

	for _, tc := range damageCases {
		t.Run(tc.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r8-p13-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"

			db1 := openTestSQLiteAtPath(t, dbPath)
			store1, err := im.NewStore(ctx, db1.Writer(), db1.Reader())
			if err != nil {
				t.Fatalf("NewStore 1: %v", err)
			}
			svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
			bot, _ := svc1.RegisterLocalBot(ctx, "bot-r8-p13", "botr8p13", "Bot R8 P13")
			ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r8-p13", MemberIDs: []string{bot.ID}})

			batch, err := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r8_p13_" + tc.name, ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r8_p13_" + tc.name, Body: "@botr8p13 work", Mentions: []string{bot.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
			})
			if err != nil || len(batch.WakeIntents) != 1 {
				t.Fatalf("CommitMessageBatch: %v", err)
			}
			claimed, err := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "dead-proc-1", time.Now().UTC())
			if err != nil || claimed == nil {
				t.Fatalf("ClaimNextWakeIntentForLease: %v", err)
			}
			svc1.Close()
			_ = db1.Close()

			// Inject damaged sidecar artifact simulating post-dispatch ack damage before reopen!
			tc.corrupt(t, ackDir, claimed.ID)

			var replays atomic.Int32
			driver := &r5CallbackWakeDriver{
				fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
					replays.Add(1)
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

			if replays.Load() != 0 {
				t.Fatalf("R8 P1-3 VIOLATION (%s): damaged ack caused %d attempt-2 replays!", tc.name, replays.Load())
			}
			var st string
			if err := db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, claimed.ID).Scan(&st); err != nil {
				t.Fatalf("query status: %v", err)
			}
			if st != "ambiguous" {
				t.Fatalf("R8 P1-3 VIOLATION (%s): expected intent status 'ambiguous', got %q", tc.name, st)
			}
		})
	}

	t.Run("failed_ledger_creation_fails_closed_before_wake", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r8-p13-nolegder.db")
		ackDir := dbPath + ".im-wake-acks"
		// Block ledger directory creation by placing a regular file at ackDir!
		if err := os.WriteFile(ackDir, []byte("blocker"), 0o600); err != nil {
			t.Fatalf("write blocker file: %v", err)
		}

		db1 := openTestSQLiteAtPath(t, dbPath)
		store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
		var calls atomic.Int32
		driver := &r5CallbackWakeDriver{
			fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
				calls.Add(1)
				p := im.PhaseWorking
				return im.BotWakeResult{Phase: &p}, nil
			},
		}
		svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1, BotWake: driver})
		bot, _ := svc1.RegisterLocalBot(ctx, "bot-r8-noleg", "botr8noleg", "Bot NoLedger")
		ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r8-noleg", MemberIDs: []string{bot.ID}})

		if _, err := svc1.SendMessage(ctx, ch.ID, im.SendInput{Body: "@botr8noleg hello", Mentions: []string{bot.ID}}); err != nil {
			t.Fatalf("SendMessage: %v", err)
		}
		if calls.Load() != 0 {
			t.Fatalf("R8 P1-3 VIOLATION: WakeBot was invoked %d times despite unavailable ack ledger!", calls.Load())
		}
		svc1.Close()
		_ = db1.Close()

		// Reopen with blocker still present: recovery fails closed and NEVER replays!
		db2 := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db2.Close() }()
		store2, _ := im.NewStore(ctx, db2.Writer(), db2.Reader())
		svc2, _ := im.NewService(ctx, im.ServiceOptions{Store: store2, BotWake: driver})
		svc2.Start(ctx)
		time.Sleep(120 * time.Millisecond)
		if svc2.LastRecoveryError() == nil {
			t.Fatalf("R8 P1-4 VIOLATION: startup recovery silently discarded unavailable ledger error")
		}
		svc2.Close()
		if calls.Load() != 0 {
			t.Fatalf("R8 P1-3 VIOLATION: reopen invoked WakeBot %d times under failed ledger", calls.Load())
		}
	})
}

// R8 P1-4: A syntactically valid but incomplete ack MUST be isolated to its own intent
// (marked 'ambiguous', zero FK errors) without aborting reconciliation or stranding an
// unrelated valid pre-dispatch claimed intent!
func TestR8_P1_4_IncompleteAckIsolatedSoUnrelatedValidPreDispatchClaimRecovers(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r8-p14.db")
	ackDir := dbPath + ".im-wake-acks"

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
	botA, _ := svc1.RegisterLocalBot(ctx, "bot-r8-a", "botr8a", "Bot A")
	botB, _ := svc1.RegisterLocalBot(ctx, "bot-r8-b", "botr8b", "Bot B")
	ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r8-p14", MemberIDs: []string{botA.ID, botB.ID}})

	// Seed two pre-dispatch claimed intents from a dead process.
	b1, _ := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r8_p14_bad", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r8_p14_bad", Body: "@botr8a bad ack", Mentions: []string{botA.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	b2, _ := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r8_p14_good", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r8_p14_good", Body: "@botr8b valid pre-dispatch", Mentions: []string{botB.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	badClaim, _ := store1.ClaimNextWakeIntentForLease(ctx, botA.ID, "dead-lease-1", time.Now().UTC())
	goodClaim, _ := store1.ClaimNextWakeIntentForLease(ctx, botB.ID, "dead-lease-1", time.Now().UTC())
	if badClaim == nil || goodClaim == nil || len(b1.WakeIntents) != 1 || len(b2.WakeIntents) != 1 {
		t.Fatalf("failed to seed claims")
	}
	svc1.Close()
	_ = db1.Close()

	// Write a syntactically valid JSON ack missing required fields (previously caused FK failure!).
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	incomplete := `{"intent_id":"` + badClaim.ID + `","status":"done","dispatched":true}`
	if err := os.WriteFile(filepath.Join(ackDir, badClaim.ID+".json"), []byte(incomplete), 0o600); err != nil {
		t.Fatalf("write incomplete ack: %v", err)
	}

	wokeGood := make(chan im.BotWakeRequest, 2)
	var wokeBad atomic.Int32
	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			if req.IntentID == badClaim.ID {
				wokeBad.Add(1)
			} else if req.IntentID == goodClaim.ID {
				wokeGood <- req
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
	defer svc2.Close()

	select {
	case req := <-wokeGood:
		if req.IntentID != goodClaim.ID || req.Message.ID != "msg_r8_p14_good" {
			t.Fatalf("unexpected recovered intent: %+v", req)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("R8 P1-4 VIOLATION: incomplete ack on %s stranded unrelated valid pre-dispatch claim %s!", badClaim.ID, goodClaim.ID)
	}
	if wokeBad.Load() != 0 {
		t.Fatalf("R8 P1-4 VIOLATION: bad intent was replayed %d times", wokeBad.Load())
	}
	var badStatus string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, badClaim.ID).Scan(&badStatus)
	if badStatus != "ambiguous" {
		t.Fatalf("expected isolated bad intent status='ambiguous', got %q", badStatus)
	}
}

// R8 P1-5: Sidecar reconciliation and FinalizeWakeIntentForAttempt MUST reject zero attempt
// (attempt=0) and empty lease_owner ("") instead of wildcarding CAS and finalizing attempt 2.
func TestR8_P1_5_StrictCASRejectsZeroAttemptAndEmptyLease(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r8-p15.db")
	ackDir := dbPath + ".im-wake-acks"

	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "bot-r8-p15", "botr8p15", "Bot R8 P15")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r8-p15", MemberIDs: []string{bot.ID}})

	batch, _ := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r8_p15", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r8_p15", Body: "@botr8p15 cas", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	intentID := batch.WakeIntents[0].ID

	// Advance intent to attempt 2 with lease "lease-attempt-2".
	if _, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease-attempt-1", time.Now().UTC()); err != nil {
		t.Fatalf("claim 1: %v", err)
	}
	if err := store.CompleteWakeIntent(ctx, intentID, "failed"); err != nil {
		t.Fatalf("fail 1: %v", err)
	}
	if _, err := store.RequeueWakeIntentForRetry(ctx, "msg_r8_p15", bot.ID, ch.ID, "bot-r8-p15", "", false, 0, time.Now().UTC()); err != nil {
		t.Fatalf("requeue: %v", err)
	}
	c2, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease-attempt-2", time.Now().UTC())
	if err != nil || c2 == nil || c2.Attempts != 2 {
		t.Fatalf("claim 2: c2=%+v err=%v", c2, err)
	}

	// 1. Direct FinalizeWakeIntentForAttempt with attempt=0 or lease="" MUST fail (never wildcard!).
	working := im.PhaseWorking
	if _, persisted, _, ferr := store.FinalizeWakeIntentForAttempt(
		ctx, intentID, 0, "", "done", true, time.Now().UTC(),
		im.Receipt{MessageID: "msg_r8_p15", BotMemberID: bot.ID, Phase: &working}, "wildcard",
		im.ReceiptMeta{MessageID: "msg_r8_p15", BotMemberID: bot.ID},
	); ferr == nil || persisted {
		t.Fatalf("R8 P1-5 VIOLATION: FinalizeWakeIntentForAttempt accepted attempt=0, lease='': persisted=%v err=%v", persisted, ferr)
	}

	// 2. Sidecar JSON file with attempt=0 and empty lease_owner MUST NOT finalize attempt 2 as done!
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	zeroAck := im.WakeDispatchAck{
		IntentID:       intentID,
		ConversationID: ch.ID,
		MessageID:      "msg_r8_p15",
		BotMemberID:    bot.ID,
		Attempt:        0,
		LeaseOwner:     "",
		Status:         "done",
		Dispatched:     true,
		DispatchedAt:   im.FormatTimestamp(time.Now()),
		Receipt:        im.Receipt{MessageID: "msg_r8_p15", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:           im.ReceiptMeta{MessageID: "msg_r8_p15", BotMemberID: bot.ID},
	}
	raw, _ := json.Marshal(zeroAck)
	if err := os.WriteFile(filepath.Join(ackDir, intentID+".json"), raw, 0o600); err != nil {
		t.Fatalf("write zero ack: %v", err)
	}

	reconciled, err := store.ReconcileDurableWakeAcks(ctx)
	if err != nil {
		t.Fatalf("ReconcileDurableWakeAcks: %v", err)
	}
	if reconciled != 0 {
		t.Fatalf("R8 P1-5 VIOLATION: zero-attempt/empty-lease ack reconciled %d intents!", reconciled)
	}
	var st string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
	if st == "done" {
		t.Fatalf("R8 P1-5 VIOLATION: zero-attempt/empty-lease ack finalized attempt 2 as 'done'!")
	}
}

// R8 P1-6: A symlinked ledger directory MUST be rejected fail-closed on record, reconcile,
// and company purge, NEVER writing to or deleting files from the symlink target directory!
func TestR8_P1_6_SymlinkedAckLedgerDirectoryRejectedConfined(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "r8-p16.db")
	ackDir := dbPath + ".im-wake-acks"
	outsideDir := filepath.Join(tmp, "unrelated-outside")
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	sentinel := filepath.Join(outsideDir, "wake_sentinel.json")
	if err := os.WriteFile(sentinel, []byte(`{"intent_id":"wake_sentinel","enrollment_id":"enr_x"}`), 0o600); err != nil {
		t.Fatalf("write sentinel: %v", err)
	}
	if err := os.Symlink(outsideDir, ackDir); err != nil {
		t.Fatalf("symlink ackDir -> outsideDir: %v", err)
	}

	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	working := im.PhaseWorking
	if err := store.RecordWakeDispatchStart("wake_escape_1", "enr_1", 1, "lease_1"); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R8 P1-6 VIOLATION: RecordWakeDispatchStart allowed symlinked ledger dir: err=%v", err)
	}
	if err := store.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: "wake_escape_1", EnrollmentID: "enr_1", ConversationID: "conv_1",
		MessageID: "msg_1", BotMemberID: "bot_1", Attempt: 1, LeaseOwner: "lease_1",
		Status: "done", Dispatched: true, DispatchedAt: im.FormatTimestamp(time.Now()),
		Receipt: im.Receipt{MessageID: "msg_1", BotMemberID: "bot_1", Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:    im.ReceiptMeta{MessageID: "msg_1", BotMemberID: "bot_1"},
	}); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R8 P1-6 VIOLATION: RecordWakeDispatchAck allowed symlinked ledger dir: err=%v", err)
	}
	if _, err := store.ReconcileDurableWakeAcks(ctx); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R8 P1-6 VIOLATION: ReconcileDurableWakeAcks allowed symlinked ledger dir: err=%v", err)
	}
	if err := store.PurgeCompanyWakeAcks(ctx); !errors.Is(err, im.ErrUnsafeAckPath) {
		t.Fatalf("R8 P1-6 VIOLATION: PurgeCompanyWakeAcks allowed symlinked ledger dir: err=%v", err)
	}

	// Verify outsideDir has ONLY the original sentinel and ZERO created or deleted files!
	entries, err := os.ReadDir(outsideDir)
	if err != nil {
		t.Fatalf("readdir outsideDir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "wake_sentinel.json" {
		t.Fatalf("R8 P1-6 VIOLATION: outsideDir was modified through symlink: %+v", entries)
	}
}

// R8 P1-7: Unenroll MUST purge malformed, unreadable, and partial/temp company ack artifacts
// (preserving valid local acks), AND when ledger cleanup fails, Unenroll MUST fail closed
// and RETAIN the clearing marker in SQLite until cleanup succeeds!
func TestR8_P1_7_UnenrollCleansMalformedUnreadableTempCompanyAcksAndRetainsClearingMarkerOnFailure(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	dbPath := filepath.Join(t.TempDir(), "r8-p17.db")
	ackDir := dbPath + ".im-wake-acks"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r8_p17", MemberID: "mem_r8_p17",
				Member: im.WireMember{ID: "mem_r8_p17", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r8_p17", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "co-p17"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: "conv_co_p17", Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r8_p17"}, CreatedByMemberID: "mem_r8_p17", CreatedAt: now,
					},
				}},
			})
		default:
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
		}
	}))
	defer srv.Close()

	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "bot-r8-p17", "botr8p17", "Bot R8 P17")
	localCh, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "local-p17", MemberIDs: []string{bot.ID}})
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c17", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	acc, _ := store.GetAccount(ctx)
	coName := "co-p17"
	_ = store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_co_p17", Kind: im.ConversationKindChannel, Name: &coName, MemberIDs: []string{"mem_r8_p17", bot.ID},
	}, "mem_r8_p17", im.ScopeCompany, acc.EnrollmentID)

	// Seed a valid local intent + ack (MUST survive unenroll!) and company intents with
	// malformed, unreadable, and temp-only ack files (MUST ALL be cleaned up!).
	localBatch, _ := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_loc_p17", ConversationID: localCh.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_loc_p17", Body: "@botr8p17 local", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: localCh.ID,
	})
	localIntentID := localBatch.WakeIntents[0].ID

	coBatch, _ := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_co_p17", ConversationID: "conv_co_p17", SenderMemberID: "mem_r8_p17",
			ClientMsgID: "cmsg_co_p17", Body: "@botr8p17 co", Mentions: []string{bot.ID},
			SyncState: im.SyncStateSynced,
		},
		EnrollmentID: acc.EnrollmentID, IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: "conv_co_p17",
	})
	coIntentID := coBatch.WakeIntents[0].ID

	working := im.PhaseWorking
	if err := store.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: localIntentID, ConversationID: localCh.ID, MessageID: "msg_loc_p17",
		BotMemberID: bot.ID, Attempt: 1, LeaseOwner: "lease_loc", Status: "done", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now()),
		Receipt:      im.Receipt{MessageID: "msg_loc_p17", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_loc_p17", BotMemberID: bot.ID},
	}); err != nil {
		t.Fatalf("record local ack: %v", err)
	}
	// Plant malformed, unreadable, and partial temp company artifacts.
	malformedPath := filepath.Join(ackDir, coIntentID+".json")
	unreadablePath := filepath.Join(ackDir, "wake_co_unreadable.json")
	tempPath := filepath.Join(ackDir, coIntentID+".abcd1234.tmp")
	_ = os.WriteFile(malformedPath, []byte("{malformed"), 0o600)
	_ = os.WriteFile(unreadablePath, []byte(`{"intent_id":"wake_co_unreadable","enrollment_id":"enr"}`), 0o000)
	_ = os.WriteFile(tempPath, []byte("partial"), 0o600)
	t.Cleanup(func() {
		_ = os.Chmod(ackDir, 0o700)
		_ = os.Chmod(unreadablePath, 0o600)
	})

	// Part 1: Make ackDir read-only (0500) so unlinking fails -> Unenroll MUST fail AND retain clearing marker!
	if err := os.Chmod(ackDir, 0o500); err != nil {
		t.Fatalf("chmod 0500 ackDir: %v", err)
	}
	if _, err := svc.Unenroll(ctx, true); err == nil {
		t.Fatalf("R8 P1-7 VIOLATION: Unenroll masked ledger cleanup failure and returned success!")
	}
	accAfterFail, err := store.GetAccount(ctx)
	if err != nil || accAfterFail == nil || accAfterFail.ClearingMarker == "" {
		t.Fatalf("R8 P1-7 VIOLATION: clearing marker was not retained after ledger cleanup failure: acc=%+v err=%v", accAfterFail, err)
	}

	// Part 2: Restore ackDir writable (0700) -> retry Unenroll -> MUST clean ALL 3 company artifacts & keep local ack!
	if err := os.Chmod(ackDir, 0o700); err != nil {
		t.Fatalf("chmod 0700 ackDir: %v", err)
	}
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("retry Unenroll after restoring ackDir: %v", err)
	}

	entries, err := os.ReadDir(ackDir)
	if err != nil {
		t.Fatalf("readdir ackDir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != localIntentID+".json" {
		t.Fatalf("R8 P1-7 VIOLATION: expected only local ack %s.json remaining, got %+v", localIntentID, entries)
	}
}

// R8 P1-8: An active company wake claimed through the shared FIFO MUST be drained before
// Unenroll purges company data AND fenced against writing an old-generation sidecar ack
// after clearing/purge or across re-enrollment.
func TestR8_P1_8_CompanyWakeDrainedAndGenerationFencedBeforePurge(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r8-p18.db")
	ackDir := dbPath + ".im-wake-acks"

	var enrollSeq atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			n := enrollSeq.Add(1)
			if n == 1 {
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r8_p18_a", MemberID: "mem_r8_p18_a",
					Member: im.WireMember{ID: "mem_r8_p18_a", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
				})
			} else {
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r8_p18_b", MemberID: "mem_r8_p18_b",
					Member: im.WireMember{ID: "mem_r8_p18_b", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "bob", DisplayName: "Bob"},
				})
			}
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		default:
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
		}
	}))
	defer srv.Close()

	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	wakeEntered := make(chan struct{})
	releaseWake := make(chan struct{})
	var releaseOnce sync.Once
	doReleaseWake := func() { releaseOnce.Do(func() { close(releaseWake) }) }
	defer doReleaseWake()

	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			close(wakeEntered)
			<-releaseWake
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p, StatusDetail: "old enrollment wake"}, nil
		},
	}

	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
		BotWake:  driver,
	})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "bot-r8-p18", "botr8p18", "Bot R8 P18")
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c18a", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll A: %v", err)
	}
	accA, _ := store.GetAccount(ctx)
	coName := "co-p18"
	_ = store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_co_p18", Kind: im.ConversationKindChannel, Name: &coName, MemberIDs: []string{"mem_r8_p18_a", bot.ID},
	}, "mem_r8_p18_a", im.ScopeCompany, accA.EnrollmentID)

	// Start a company wake through SendMessage (shared FIFO) and pause inside WakeBot.
	sendDone := make(chan error, 1)
	go func() {
		_, serr := svc.SendMessage(ctx, "conv_co_p18", im.SendInput{
			Body:     "@botr8p18 active during unenroll",
			Mentions: []string{bot.ID},
		})
		sendDone <- serr
	}()
	select {
	case <-wakeEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for company WakeBot")
	}

	// Start Unenroll while company WakeBot is active -> Unenroll MUST wait for companyWakeWG
	// BEFORE completing purge!
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()
	select {
	case uerr := <-unenrollDone:
		t.Fatalf("R8 P1-8 VIOLATION: Unenroll purged BEFORE active company WakeBot drained (err=%v)!", uerr)
	case <-time.After(120 * time.Millisecond):
	}

	// Release old company WakeBot -> fenced against writing old sidecar ack -> Unenroll completes!
	doReleaseWake()
	<-sendDone
	select {
	case uerr := <-unenrollDone:
		if uerr != nil {
			t.Fatalf("Unenroll: %v", uerr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for Unenroll completion")
	}

	// Re-enroll into company B and verify ZERO old-enrollment sidecar files exist on disk!
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c18b", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll B: %v", err)
	}
	svc.Close()

	entries, err := os.ReadDir(ackDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("readdir ackDir: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("R8 P1-8 VIOLATION: old-generation company wake left %d sidecar files after purge/re-enroll: %+v", len(entries), entries)
	}
}
