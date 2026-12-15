package im_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

type r5CallbackWakeDriver struct {
	fn func(ctx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error)
}

func (d *r5CallbackWakeDriver) WakeBot(ctx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
	return d.fn(ctx, req)
}

type r5FailDeleteKeyStore struct {
	im.KeyStore
	failDelete atomic.Bool
}

func (k *r5FailDeleteKeyStore) Delete() error {
	if k.failDelete.Load() {
		return errors.New("injected key delete failure")
	}
	return k.KeyStore.Delete()
}

// R5 P1-1: Detached wake persistence timeout MUST start strictly AFTER WakeBot returns.
// If WakeBot runs longer than WakePersistTimeout and caller ctx is cancelled before it
// returns, dispatched_at, receipt, and completion status must still be persisted cleanly
// and restart MUST NOT re-dispatch attempt 2.
func TestRegressionR5_P1_1_PostWakeBotPersistTimeoutStartsAfterDriver(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	var calls atomic.Int32
	var seenAttempts []int
	var mu sync.Mutex
	var reqCancel context.CancelFunc

	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			calls.Add(1)
			mu.Lock()
			seenAttempts = append(seenAttempts, req.Attempt)
			cancelFn := reqCancel
			mu.Unlock()
			// Exceed the configured 80ms post-persistence timeout BEFORE returning, then
			// cancel the caller context just before returning success.
			time.Sleep(140 * time.Millisecond)
			if cancelFn != nil {
				cancelFn()
			}
			phase := im.PhaseWorking
			return im.BotWakeResult{Phase: &phase, StatusDetail: "slow driver finished"}, nil
		},
	}

	svc1, err := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		BotWake:            driver,
		WakePersistTimeout: 80 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService 1: %v", err)
	}

	bot, err := svc1.RegisterLocalBot(ctx, "bot-r5-p11", "botr5p11", "Bot R5 P11")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	ch, err := svc1.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "r5-p11-room",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	reqCtx, cancel := context.WithCancel(ctx)
	mu.Lock()
	reqCancel = cancel
	mu.Unlock()

	res, err := svc1.SendMessage(reqCtx, ch.ID, im.SendInput{
		Body:     "@botr5p11 run long task",
		Mentions: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 wake call, got %d", calls.Load())
	}

	// Verify intent is finalized in SQLite with non-null dispatched_at and completed_at.
	var status string
	var dispatchedAt, completedAt sql.NullString
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT w.status, st.dispatched_at, st.completed_at
		FROM im_wake_intents w
		JOIN im_wake_intent_state st ON st.intent_id = w.id
		WHERE w.message_id = ? AND w.bot_member_id = ?
	`, res.Message.ID, bot.ID).Scan(&status, &dispatchedAt, &completedAt); err != nil {
		t.Fatalf("query wake intent state: %v", err)
	}
	if status != "done" || !dispatchedAt.Valid || !completedAt.Valid {
		t.Fatalf("R5 P1-1 VIOLATION: wake intent not cleanly finalized: status=%q dispatched_at=%v completed_at=%v",
			status, dispatchedAt, completedAt)
	}
	svc1.Close()

	// Restart a fresh Service against the same SQLite DB; MUST NOT re-dispatch attempt 2!
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		BotWake:            driver,
		WakePersistTimeout: 80 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService 2: %v", err)
	}
	svc2.Start(ctx)
	time.Sleep(120 * time.Millisecond)
	svc2.Close()

	mu.Lock()
	defer mu.Unlock()
	if calls.Load() != 1 || len(seenAttempts) != 1 || seenAttempts[0] != 1 {
		t.Fatalf("R5 P1-1 VIOLATION: restart re-dispatched slow wake intent: calls=%d attempts=%v", calls.Load(), seenAttempts)
	}
}

// R5 P1-2: Company RetryDispatch (HTTP POST /api/im/conversations/{id}/messages/{msgId}/receipts/{botId}/retry)
// MUST return 409 IM_BUSY and trigger 0 bot wakes during BOTH blocked DELETE /v1/bots/{id}
// AND clearingPending teardown phases.
func TestRegressionR5_P1_2_CompanyRetryDispatchBlockedDuringTeardownAndClearingPending(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	deleteStarted := make(chan struct{})
	releaseDelete := make(chan struct{})
	var deleteOnce sync.Once
	var releaseOnce sync.Once
	doReleaseDelete := func() { releaseOnce.Do(func() { close(releaseDelete) }) }
	hostDev := "dev_r5_p12"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: hostDev,
				MemberID: "mem_r5_p12",
				Member:   im.WireMember{ID: "mem_r5_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "bot_remote_r5_p12", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helper", DisplayName: "Helper", HostDeviceID: &hostDev},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			deleteOnce.Do(func() { close(deleteStarted) })
			<-releaseDelete
			writeTestJSON(w, http.StatusOK, map[string]any{
				"bot": im.WireMember{ID: "bot_remote_r5_p12", Kind: im.MemberKindBot, Status: im.MemberStatusOffboarded, Handle: "helper", DisplayName: "Helper"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_r5_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
					{ID: "bot_remote_r5_p12", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helper", DisplayName: "Helper", HostDeviceID: &hostDev},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "company-r5-p12"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: "conv_r5_p12", Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r5_p12", "bot_remote_r5_p12"}, CreatedByMemberID: "mem_r5_p12", CreatedAt: now,
					},
				}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()
	defer doReleaseDelete()

	var wakeCalls atomic.Int32
	var failWake atomic.Bool
	failWake.Store(true)
	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
			wakeCalls.Add(1)
			if failWake.Load() {
				return im.BotWakeResult{}, errors.New("bot temporarily offline")
			}
			phase := im.PhaseWorking
			return im.BotWakeResult{Phase: &phase}, nil
		},
	}

	ks := &r5FailDeleteKeyStore{KeyStore: im.NewMemoryKeyStore()}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: ks,
		BotWake:  driver,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "helper-r5", "helper", "Helper")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code_r5_p12", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"helper-r5"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	// Ensure company conversation has both human owner and local bot member, then send a message
	// mentioning the bot so the initial wake fails -> receipt dispatch="offline".
	acc, err := store.GetAccount(ctx)
	if err != nil || acc == nil {
		t.Fatalf("GetAccount: %v", err)
	}
	convName := "company-r5-p12"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID:        "conv_r5_p12",
		Kind:      im.ConversationKindChannel,
		Name:      &convName,
		MemberIDs: []string{"mem_r5_p12", bot.ID},
	}, "mem_r5_p12", im.ScopeCompany, acc.EnrollmentID); err != nil {
		t.Fatalf("seed company room: %v", err)
	}
	sent, err := svc.SendMessage(ctx, "conv_r5_p12", im.SendInput{
		Body:     "@helper please help",
		Mentions: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if wakeCalls.Load() != 1 {
		t.Fatalf("expected 1 initial offline wake call, got %d", wakeCalls.Load())
	}
	// Now allow wake driver to succeed if called — teardown guard MUST block it!
	failWake.Store(false)

	mux := http.NewServeMux()
	svc.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		AllowedOrigins: []string{"http://127.0.0.1:18789"},
		BindHost:       "127.0.0.1",
	})

	callRetryHTTP := func(phaseLabel string) {
		t.Helper()
		url := "/api/im/conversations/conv_r5_p12/messages/" + sent.Message.ID + "/receipts/" + bot.ID + "/retry"
		req := httptest.NewRequest(http.MethodPost, url, strings.NewReader(`{}`))
		req.Host = "127.0.0.1:18789"
		req.Header.Set("Origin", "http://127.0.0.1:18789")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusConflict {
			t.Fatalf("R5 P1-2 VIOLATION (%s): expected 409 Conflict, got %d body=%s", phaseLabel, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), string(im.HostErrBusy)) {
			t.Fatalf("R5 P1-2 VIOLATION (%s): expected IM_BUSY in body, got %s", phaseLabel, rec.Body.String())
		}
	}

	// Phase 1: Blocked DELETE /v1/bots/{id} (unenrolling=true).
	ks.failDelete.Store(true) // make Unenroll land in clearingPending after DELETE releases
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()
	<-deleteStarted

	callRetryHTTP("blocked_delete")
	if wakeCalls.Load() != 1 {
		t.Fatalf("R5 P1-2 VIOLATION: RetryDispatch woke bot during blocked DELETE (calls=%d)", wakeCalls.Load())
	}

	// Phase 2: Release DELETE; key delete fails -> clearingPending=true.
	doReleaseDelete()
	if uerr := <-unenrollDone; uerr == nil {
		t.Fatalf("expected Unenroll to fail on key delete to enter clearingPending")
	}

	callRetryHTTP("clearing_pending")
	if wakeCalls.Load() != 1 {
		t.Fatalf("R5 P1-2 VIOLATION: RetryDispatch woke bot during clearingPending (calls=%d)", wakeCalls.Load())
	}

	// Cleanup: allow key delete to complete unenroll cleanly.
	ks.failDelete.Store(false)
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("final cleanup Unenroll: %v", err)
	}
}

// R5 P1-3: SyncEvents MUST reject paginated responses with has_more=true and latest_seq=0
// (e.g., seq=2, next_seq=2, latest_seq=0, has_more=true) with ZERO committed receipts or cursor advancement.
func TestRegressionR5_P1_3_SyncEventsRejectsZeroLatestWithHasMore(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	var mu sync.Mutex
	var nextPage im.WireListEventsResponse

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r5_p13",
				MemberID: "mem_r5_p13",
				Member:   im.WireMember{ID: "mem_r5_p13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r5_p13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "sync-r5-p13"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: "conv_r5_p13", Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r5_p13"}, CreatedByMemberID: "mem_r5_p13", CreatedAt: now,
					},
				}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			mu.Lock()
			p := nextPage
			mu.Unlock()
			writeTestJSON(w, http.StatusOK, p)
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code_r5_p13", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	evPayload, _ := json.Marshal(im.WireMessageCreatedPayload{
		Message: im.WireMessage{
			ID:             "msg_r5_p13_2",
			ConversationID: "conv_r5_p13",
			SenderMemberID: "mem_r5_p13",
			SenderDeviceID: "dev_r5_p13",
			ClientMsgID:    "cmsg_r5_p13_2",
			Body:           "zero-latest page event",
			CreatedAt:      now,
		},
	})
	badEvents := []im.WireEvent{{
		Seq:        2,
		EventID:    "ev_r5_p13_2",
		Type:       im.WireEventMessageCreated,
		OccurredAt: now,
		Payload:    evPayload,
	}}

	cases := []struct {
		name string
		page im.WireListEventsResponse
	}{
		{
			name: "zero_latest_with_has_more_true",
			page: im.WireListEventsResponse{Events: badEvents, NextSeq: 2, LatestSeq: 0, HasMore: true},
		},
		{
			name: "latest_equal_last_seq_with_has_more_true",
			page: im.WireListEventsResponse{Events: badEvents, NextSeq: 2, LatestSeq: 2, HasMore: true},
		},
		{
			name: "latest_below_last_seq_with_has_more_false",
			page: im.WireListEventsResponse{Events: badEvents, NextSeq: 2, LatestSeq: 1, HasMore: false},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mu.Lock()
			nextPage = tc.page
			mu.Unlock()
			if _, err := svc.SyncEvents(ctx); err == nil {
				t.Fatalf("R5 P1-3 VIOLATION (%s): expected error for contradictory cursor page, got nil", tc.name)
			}
			acc, err := store.GetAccount(ctx)
			if err != nil {
				t.Fatalf("GetAccount: %v", err)
			}
			if acc.LastEventSeq != 0 {
				t.Fatalf("R5 P1-3 VIOLATION (%s): cursor advanced to %d, want 0", tc.name, acc.LastEventSeq)
			}
			var receiptCount int
			if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_sync_receipts`).Scan(&receiptCount); err != nil {
				t.Fatalf("count sync receipts: %v", err)
			}
			if receiptCount != 0 {
				t.Fatalf("R5 P1-3 VIOLATION (%s): committed %d receipts, want 0", tc.name, receiptCount)
			}
		})
	}
}

func seedR5Account(t *testing.T, ctx context.Context, store *im.Store, enrID, memberID string) {
	t.Helper()
	if err := store.SaveAccount(ctx, im.AccountRecord{
		EnrollmentID:      enrID,
		ServerURL:         "http://127.0.0.1:9999",
		DeviceID:          "dev_" + enrID,
		DeviceLabel:       "Mac",
		MemberID:          memberID,
		MemberHandle:      "owner",
		MemberDisplayName: "Owner",
		State:             im.AccountStateEnrolled,
		ConnectionState:   im.ConnConnected,
	}); err != nil {
		t.Fatalf("SaveAccount %s: %v", enrID, err)
	}
}

// R5 P1-4: Competing-conversation merge MUST reconcile identical duplicate roots AND
// identical duplicate replies cleanly (remapping root_id before comparing replies) while
// preserving pins, receipts, drafts, and reply_count without false merge conflict.
func TestRegressionR5_P1_4_DuplicateRootAndDuplicateRepliesMergeCleanly(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	owner := im.Member{ID: "mem_r5_p14", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner", IsLocal: true}
	bot := im.Member{ID: "bot_r5_p14", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "bot14", DisplayName: "Bot 14", IsLocal: true}
	seedR5Account(t, ctx, store, "enr_r5_p14", owner.ID)
	for _, m := range []im.Member{owner, bot} {
		if err := store.UpsertMemberScoped(ctx, m, im.ScopeCompany, "enr_r5_p14"); err != nil {
			t.Fatalf("UpsertMember %s: %v", m.ID, err)
		}
	}

	name := "merge-r5-p14"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_local_p14", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID, bot.ID},
	}, owner.ID, im.ScopeCompany, "enr_r5_p14"); err != nil {
		t.Fatalf("seed conv_local_p14: %v", err)
	}
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_remote_p14", RemoteID: "conv_remote_p14", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID, bot.ID},
	}, owner.ID, im.ScopeCompany, "enr_r5_p14"); err != nil {
		t.Fatalf("seed conv_remote_p14: %v", err)
	}

	t1 := "2026-06-01T10:00:00.000Z"
	t2 := "2026-06-01T10:01:00.000Z"
	t3 := "2026-06-01T10:02:00.000Z"

	// Identical duplicate root in both conversations.
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "root_local_p14", ConversationID: "conv_local_p14", SenderMemberID: owner.ID,
		ClientMsgID: "cmsg_root_p14", Body: "shared thread root", CreatedAt: t1,
	}); err != nil {
		t.Fatalf("insert root_local: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "root_remote_p14", RemoteID: "root_remote_p14", ConversationID: "conv_remote_p14", SenderMemberID: owner.ID,
		ClientMsgID: "cmsg_root_p14", Body: "shared thread root", CreatedAt: t1,
	}); err != nil {
		t.Fatalf("insert root_remote: %v", err)
	}

	// Identical duplicate reply in both conversations, each pointing to its conversation's root ID!
	localRoot := "root_local_p14"
	remoteRoot := "root_remote_p14"
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "reply_local_p14", ConversationID: "conv_local_p14", SenderMemberID: owner.ID,
		RootID: &localRoot, ClientMsgID: "cmsg_reply_p14", Body: "shared reply body", CreatedAt: t2,
	}); err != nil {
		t.Fatalf("insert reply_local: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "reply_remote_p14", RemoteID: "reply_remote_p14", ConversationID: "conv_remote_p14", SenderMemberID: owner.ID,
		RootID: &remoteRoot, ClientMsgID: "cmsg_reply_p14", Body: "shared reply body", CreatedAt: t2,
	}); err != nil {
		t.Fatalf("insert reply_remote: %v", err)
	}
	// Plus an extra remote-only reply on root_remote_p14 that must migrate cleanly onto root_local_p14!
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "reply_remote_extra_p14", RemoteID: "reply_remote_extra_p14", ConversationID: "conv_remote_p14", SenderMemberID: bot.ID,
		RootID: &remoteRoot, ClientMsgID: "cmsg_reply_extra_p14", Body: "extra remote reply", CreatedAt: t3,
	}); err != nil {
		t.Fatalf("insert reply_remote_extra: %v", err)
	}

	// Attach pin and receipt onto the competing duplicate reply to verify metadata survival.
	if err := store.PinMessage(ctx, "conv_remote_p14", "reply_remote_p14", owner.ID); err != nil {
		t.Fatalf("PinMessage competing reply: %v", err)
	}
	donePhase := im.PhaseDone
	if _, err := store.UpsertReceipt(ctx, im.Receipt{
		MessageID: "reply_remote_p14", BotMemberID: bot.ID, Phase: &donePhase, UpdatedAt: t2,
	}, "ok"); err != nil {
		t.Fatalf("UpsertReceipt competing reply: %v", err)
	}

	// Reconcile conv_local_p14 <-> conv_remote_p14: MUST succeed with zero merge conflict!
	if err := store.ReconcileConversationRemote(ctx, "enr_r5_p14", "conv_local_p14", "conv_remote_p14"); err != nil {
		t.Fatalf("R5 P1-4 VIOLATION: ReconcileConversationRemote failed with duplicate root + duplicate reply: %v", err)
	}

	// Verify pin & receipt survived on reply_local_p14 and extra reply reparented to root_local_p14.
	pins, err := store.ListPinnedMessages(ctx, "conv_local_p14")
	if err != nil {
		t.Fatalf("ListPinnedMessages: %v", err)
	}
	if len(pins) != 1 || pins[0].MessageID != "reply_local_p14" {
		t.Fatalf("expected pin preserved on reply_local_p14, got %+v", pins)
	}
	rcpt, err := store.GetReceipt(ctx, "reply_local_p14", bot.ID)
	if err != nil || rcpt == nil || rcpt.Phase == nil || *rcpt.Phase != im.PhaseDone {
		t.Fatalf("expected receipt preserved on reply_local_p14, got %+v err=%v", rcpt, err)
	}
	extraMsg, err := store.GetMessage(ctx, "reply_remote_extra_p14")
	if err != nil || extraMsg == nil || extraMsg.ConversationID != "conv_local_p14" || extraMsg.RootID == nil || *extraMsg.RootID != "root_local_p14" {
		t.Fatalf("expected extra reply migrated onto (conv_local_p14, root_local_p14), got %+v err=%v", extraMsg, err)
	}
	rootMsg, err := store.GetMessage(ctx, "root_local_p14")
	if err != nil || rootMsg == nil || rootMsg.ReplyCount != 2 {
		t.Fatalf("expected surviving root reply_count=2, got %+v err=%v", rootMsg, err)
	}
}

// R5 P1-5: (a) SaveDraft MUST reject a thread root_id belonging to another conversation
// with zero DB writes, and (b) duplicate reconciliation MUST strictly scope draft remaps
// to the competing conversation so even a pre-existing unrelated local draft row in SQLite
// referencing a remapped root ID is untouched and survives company unenroll.
func TestRegressionR5_P1_5_SaveDraftRejectsForeignRootAndMergeIgnoresUnrelatedDraft(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	localA, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "local-a"})
	if err != nil {
		t.Fatalf("CreateChannel local-a: %v", err)
	}
	localB, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "local-b"})
	if err != nil {
		t.Fatalf("CreateChannel local-b: %v", err)
	}
	msgB, err := svc.SendMessage(ctx, localB.ID, im.SendInput{Body: "root in local-b"})
	if err != nil {
		t.Fatalf("SendMessage local-b: %v", err)
	}

	// (a) Service.SaveDraft AND Store.SaveDraft MUST reject foreign-conversation root_id.
	foreignRoot := msgB.Message.ID
	if _, err := svc.SaveDraft(ctx, localA.ID, &foreignRoot, "cross-room draft"); err == nil {
		t.Fatalf("R5 P1-5 VIOLATION: Service.SaveDraft accepted foreign-conversation root_id")
	}
	if err := store.SaveDraft(ctx, localA.ID, &foreignRoot, "cross-room store draft"); err == nil {
		t.Fatalf("R5 P1-5 VIOLATION: Store.SaveDraft accepted foreign-conversation root_id")
	}
	drafts, err := svc.ListDrafts(ctx)
	if err != nil {
		t.Fatalf("ListDrafts: %v", err)
	}
	if len(drafts) != 0 {
		t.Fatalf("R5 P1-5 VIOLATION: rejected SaveDraft still wrote drafts: %+v", drafts)
	}

	// Also reject a reply message as draft root_id in the same conversation.
	replyB, err := svc.SendMessage(ctx, localB.ID, im.SendInput{Body: "reply in local-b", RootID: &foreignRoot})
	if err != nil {
		t.Fatalf("SendMessage reply local-b: %v", err)
	}
	replyID := replyB.Message.ID
	if _, err := svc.SaveDraft(ctx, localB.ID, &replyID, "draft on reply"); err == nil {
		t.Fatalf("expected SaveDraft on non-root reply to fail")
	}

	// (b) Simulate a pre-existing unrelated local draft row in SQLite whose root_id happens
	// to equal a company competing message ID, then run competing-conversation merge + company purge.
	ownerID := svc.ActiveSelfMemberID()
	seedR5Account(t, ctx, store, "enr_p15", ownerID)
	compName := "company-merge-p15"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_co_local_p15", Kind: im.ConversationKindChannel, Name: &compName, MemberIDs: []string{ownerID},
	}, ownerID, im.ScopeCompany, "enr_p15"); err != nil {
		t.Fatalf("seed conv_co_local_p15: %v", err)
	}
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_co_remote_p15", RemoteID: "conv_co_remote_p15", Kind: im.ConversationKindChannel, Name: &compName, MemberIDs: []string{ownerID},
	}, ownerID, im.ScopeCompany, "enr_p15"); err != nil {
		t.Fatalf("seed conv_co_remote_p15: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "root_co_local_p15", ConversationID: "conv_co_local_p15", SenderMemberID: ownerID,
		ClientMsgID: "cmsg_co_p15", Body: "company root", CreatedAt: im.FormatTimestamp(time.Now()),
	}); err != nil {
		t.Fatalf("insert root_co_local_p15: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "root_co_remote_p15", RemoteID: "root_co_remote_p15", ConversationID: "conv_co_remote_p15", SenderMemberID: ownerID,
		ClientMsgID: "cmsg_co_p15", Body: "company root", CreatedAt: im.FormatTimestamp(time.Now()),
	}); err != nil {
		t.Fatalf("insert root_co_remote_p15: %v", err)
	}

	// Seed legacy/unrelated local draft row directly in SQLite referencing root_co_remote_p15.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_drafts (conversation_id, root_id, body, updated_at)
		VALUES (?, ?, ?, ?)
	`, localA.ID, "root_co_remote_p15", "precious local draft", im.FormatTimestamp(time.Now())); err != nil {
		t.Fatalf("seed legacy local draft: %v", err)
	}

	if err := store.ReconcileConversationRemote(ctx, "enr_p15", "conv_co_local_p15", "conv_co_remote_p15"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	// Unrelated local draft MUST stay in localA untouched!
	var draftConvID, draftBody string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT conversation_id, body FROM im_drafts WHERE conversation_id = ? AND root_id = ?
	`, localA.ID, "root_co_remote_p15").Scan(&draftConvID, &draftBody); err != nil {
		t.Fatalf("R5 P1-5 VIOLATION: merge migrated/modified unrelated local draft: %v", err)
	}
	if draftConvID != localA.ID || draftBody != "precious local draft" {
		t.Fatalf("unexpected local draft row: conv=%q body=%q", draftConvID, draftBody)
	}

	// Purging company data (unenroll) MUST leave the unrelated local draft intact!
	if err := store.PurgeCompanyData(ctx); err != nil {
		t.Fatalf("PurgeCompanyData: %v", err)
	}
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT body FROM im_drafts WHERE conversation_id = ? AND root_id = ?
	`, localA.ID, "root_co_remote_p15").Scan(&draftBody); err != nil || draftBody != "precious local draft" {
		t.Fatalf("R5 P1-5 VIOLATION: PurgeCompanyData deleted unrelated local draft (body=%q err=%v)", draftBody, err)
	}
}

// R5 P2-1: UpdateReceipt MUST reject human owner member IDs and inactive/offboarded bot
// member IDs with ZERO SQLite writes, ZERO WS frames, and ZERO Working Bar entries.
func TestRegressionR5_P2_1_UpdateReceiptRejectsHumanAndInactiveBot(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	hub := &captureWSBroadcaster{}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store: store,
		WSHub: hub,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Seed an inactive/offboarded bot member in the room as well.
	inactiveBot := im.Member{
		ID:          "bot_inactive_r5_p21",
		Locality:    "local",
		Kind:        im.MemberKindBot,
		Status:      im.MemberStatusOffboarded,
		Handle:      "inactivebot",
		DisplayName: "Inactive Bot",
		IsLocal:     true,
		SyncState:   im.SyncStateLocalOnly,
	}
	if err := store.UpsertMemberScoped(ctx, inactiveBot, im.ScopeLocal, ""); err != nil {
		t.Fatalf("seed inactive bot: %v", err)
	}

	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "r5-p21-room",
		MemberIDs: []string{inactiveBot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	sent, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "hello"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	hub.clear()
	working := im.PhaseWorking
	ownerID := svc.ActiveSelfMemberID()

	// 1. Human owner ID MUST be rejected.
	if _, err := svc.UpdateReceipt(ctx, ch.ID, im.Receipt{
		MessageID:   sent.Message.ID,
		BotMemberID: ownerID,
		Phase:       &working,
	}, "human pretending to be bot"); err == nil {
		t.Fatalf("R5 P2-1 VIOLATION: UpdateReceipt accepted human owner member ID")
	}

	// 2. Disabled/inactive bot ID MUST be rejected.
	if _, err := svc.UpdateReceipt(ctx, ch.ID, im.Receipt{
		MessageID:   sent.Message.ID,
		BotMemberID: inactiveBot.ID,
		Phase:       &working,
	}, "inactive bot"); err == nil {
		t.Fatalf("R5 P2-1 VIOLATION: UpdateReceipt accepted inactive bot member ID")
	}

	// Verify ZERO SQLite receipt rows, ZERO WS frames, ZERO Working Bar entries!
	var receiptCount int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_receipts WHERE message_id = ?`, sent.Message.ID).Scan(&receiptCount); err != nil {
		t.Fatalf("count im_receipts: %v", err)
	}
	if receiptCount != 0 {
		t.Fatalf("R5 P2-1 VIOLATION: persisted %d receipts for invalid bot_member_id", receiptCount)
	}
	if frames := hub.snapshot(); len(frames) != 0 {
		t.Fatalf("R5 P2-1 VIOLATION: emitted %d WS frames for rejected UpdateReceipt: %+v", len(frames), frames)
	}
	wb, err := svc.ListWorkingBar(ctx, ch.ID)
	if err != nil {
		t.Fatalf("ListWorkingBar: %v", err)
	}
	if len(wb) != 0 {
		t.Fatalf("R5 P2-1 VIOLATION: Working Bar contains %d entries: %+v", len(wb), wb)
	}
}

// R5 P2-2: HTTP Home Done and Later Done on company-owned items MUST return 409 IM_BUSY
// with unchanged SQLite flags during BOTH blocked DELETE and clearingPending teardown phases,
// while local-owned Home/Later items still succeed with 200 OK.
func TestRegressionR5_P2_2_HomeDoneAndLaterDoneGuardedDuringCompanyTeardown(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	deleteStarted := make(chan struct{})
	releaseDelete := make(chan struct{})
	var deleteOnce sync.Once
	var releaseOnce sync.Once
	doReleaseDelete := func() { releaseOnce.Do(func() { close(releaseDelete) }) }
	hostDev := "dev_r5_p22"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: hostDev,
				MemberID: "mem_r5_p22",
				Member:   im.WireMember{ID: "mem_r5_p22", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "bot_remote_r5_p22", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helper22", DisplayName: "Helper 22", HostDeviceID: &hostDev},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			deleteOnce.Do(func() { close(deleteStarted) })
			<-releaseDelete
			writeTestJSON(w, http.StatusOK, map[string]any{
				"bot": im.WireMember{ID: "bot_remote_r5_p22", Kind: im.MemberKindBot, Status: im.MemberStatusOffboarded, Handle: "helper22", DisplayName: "Helper 22"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_r5_p22", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
					{ID: "bot_remote_r5_p22", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helper22", DisplayName: "Helper 22", HostDeviceID: &hostDev},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "company-r5-p22"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: "conv_co_p22", Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r5_p22", "bot_remote_r5_p22"}, CreatedByMemberID: "mem_r5_p22", CreatedAt: now,
					},
				}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()
	defer doReleaseDelete()

	ks := &r5FailDeleteKeyStore{KeyStore: im.NewMemoryKeyStore()}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: ks,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Create a local channel BEFORE enrollment so we can test local items remain unaffected!
	bot, err := svc.RegisterLocalBot(ctx, "helper-22", "helper22", "Helper 22")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	localCh, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "local-p22", MemberIDs: []string{bot.ID}})
	if err != nil {
		t.Fatalf("CreateChannel local: %v", err)
	}
	localOwnerID := svc.ActiveSelfMemberID()
	asBot := bot.ID
	localMsg, err := svc.SendMessage(ctx, localCh.ID, im.SendInput{
		Body:     "@owner local ping",
		Mentions: []string{localOwnerID},
		AsBotID:  &asBot,
	})
	if err != nil {
		t.Fatalf("SendMessage local: %v", err)
	}
	if _, err := svc.SetLater(ctx, localCh.ID, localMsg.Message.ID, true); err != nil {
		t.Fatalf("SetLater local: %v", err)
	}
	localHomeID := "home-" + localMsg.Message.ID
	localLaterID := "later-" + localMsg.Message.ID

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code_r5_p22", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"helper-22"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	// Seed a company message mentioning the company owner (generates Home item) and save it to Later.
	coMsg, err := store.InsertMessage(ctx, im.Message{
		ID:             "msg_co_p22",
		RemoteID:       "msg_co_p22",
		ConversationID: "conv_co_p22",
		SenderMemberID: "bot_remote_r5_p22",
		ClientMsgID:    "cmsg_co_p22",
		Body:           "@owner company ping",
		Mentions:       []string{"mem_r5_p22"},
		CreatedAt:      im.FormatTimestamp(time.Now()),
	})
	if err != nil {
		t.Fatalf("InsertMessage company: %v", err)
	}
	if _, err := svc.SetLater(ctx, "conv_co_p22", coMsg.ID, true); err != nil {
		t.Fatalf("SetLater company: %v", err)
	}
	coHomeID := "home-" + coMsg.ID
	coLaterID := "later-" + coMsg.ID

	mux := http.NewServeMux()
	svc.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		AllowedOrigins: []string{"http://127.0.0.1:18789"},
		BindHost:       "127.0.0.1",
	})

	postDone := func(path string, done bool) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]bool{"done": done})
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
		req.Host = "127.0.0.1:18789"
		req.Header.Set("Origin", "http://127.0.0.1:18789")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	assertCompanyFlagsUnchanged := func(phase string) {
		t.Helper()
		var homeCount int
		if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_home_done WHERE item_id = ? AND done = 1`, coHomeID).Scan(&homeCount); err != nil {
			t.Fatalf("query im_home_done: %v", err)
		}
		if homeCount != 0 {
			t.Fatalf("R5 P2-2 VIOLATION (%s): im_home_done flag mutated for company item", phase)
		}
		var laterDone int
		if err := db.Reader().QueryRowContext(ctx, `SELECT done FROM im_later_items WHERE id = ?`, coLaterID).Scan(&laterDone); err != nil {
			t.Fatalf("query im_later_items: %v", err)
		}
		if laterDone != 0 {
			t.Fatalf("R5 P2-2 VIOLATION (%s): im_later_items done mutated to %d for company item", phase, laterDone)
		}
	}

	// Phase 1: Blocked DELETE (unenrolling=true).
	ks.failDelete.Store(true)
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()
	<-deleteStarted

	for _, p := range []string{"/api/im/home/" + coHomeID + "/done", "/api/im/later/" + coLaterID + "/done"} {
		rec := postDone(p, true)
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), string(im.HostErrBusy)) {
			t.Fatalf("R5 P2-2 VIOLATION (blocked_delete %s): want 409 IM_BUSY, got %d %s", p, rec.Code, rec.Body.String())
		}
	}
	assertCompanyFlagsUnchanged("blocked_delete")

	// Local items MUST still succeed during blocked DELETE!
	for _, p := range []string{"/api/im/home/" + localHomeID + "/done", "/api/im/later/" + localLaterID + "/done"} {
		rec := postDone(p, true)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected local item %s to succeed during blocked DELETE, got %d %s", p, rec.Code, rec.Body.String())
		}
	}

	// Phase 2: clearingPending=true (after DELETE releases and key delete fails).
	doReleaseDelete()
	if uerr := <-unenrollDone; uerr == nil {
		t.Fatalf("expected Unenroll to fail on key delete to enter clearingPending")
	}

	for _, p := range []string{"/api/im/home/" + coHomeID + "/done", "/api/im/later/" + coLaterID + "/done"} {
		rec := postDone(p, true)
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), string(im.HostErrBusy)) {
			t.Fatalf("R5 P2-2 VIOLATION (clearing_pending %s): want 409 IM_BUSY, got %d %s", p, rec.Code, rec.Body.String())
		}
	}
	assertCompanyFlagsUnchanged("clearing_pending")

	// Local items MUST still succeed during clearingPending!
	for _, p := range []string{"/api/im/home/" + localHomeID + "/done", "/api/im/later/" + localLaterID + "/done"} {
		rec := postDone(p, false)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected local item %s to succeed during clearingPending, got %d %s", p, rec.Code, rec.Body.String())
		}
	}

	// Final cleanup.
	ks.failDelete.Store(false)
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("final cleanup Unenroll: %v", err)
	}
}

// R5 P2-3: Duplicate conversation merge MUST adopt the newer competing conversation's
// top-level last_message_id and last_message_at (and updated_at), while ensuring newer
// thread replies do NOT override top-level last_message_id semantics.
func TestRegressionR5_P2_3_DuplicateMergeAdoptsNewerTopLevelLastMessageMetadata(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	owner := im.Member{ID: "mem_r5_p23", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner", IsLocal: true}
	seedR5Account(t, ctx, store, "enr_r5_p23", owner.ID)
	if err := store.UpsertMemberScoped(ctx, owner, im.ScopeCompany, "enr_r5_p23"); err != nil {
		t.Fatalf("UpsertMember: %v", err)
	}

	name := "meta-r5-p23"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_survivor_p23", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID},
	}, owner.ID, im.ScopeCompany, "enr_r5_p23"); err != nil {
		t.Fatalf("seed survivor: %v", err)
	}
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_competing_p23", RemoteID: "conv_competing_p23", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID},
	}, owner.ID, im.ScopeCompany, "enr_r5_p23"); err != nil {
		t.Fatalf("seed competing: %v", err)
	}

	olderTime := "2026-06-01T10:00:00.000Z"
	newerTopTime := "2026-06-01T12:00:00.000Z"
	newestReplyTime := "2026-06-01T13:00:00.000Z"

	// Older top-level message in survivor.
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_old_p23", ConversationID: "conv_survivor_p23", SenderMemberID: owner.ID,
		ClientMsgID: "cmsg_old_p23", Body: "older top-level", CreatedAt: olderTime,
	}); err != nil {
		t.Fatalf("insert older top-level: %v", err)
	}
	// Newer top-level message in competing conversation.
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_new_top_p23", RemoteID: "msg_new_top_p23", ConversationID: "conv_competing_p23", SenderMemberID: owner.ID,
		ClientMsgID: "cmsg_new_top_p23", Body: "newer top-level", CreatedAt: newerTopTime,
	}); err != nil {
		t.Fatalf("insert newer top-level: %v", err)
	}
	// Even newer thread reply in competing conversation — MUST NOT override top-level last_message_id!
	topRoot := "msg_new_top_p23"
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_newest_reply_p23", RemoteID: "msg_newest_reply_p23", ConversationID: "conv_competing_p23", SenderMemberID: owner.ID,
		RootID: &topRoot, ClientMsgID: "cmsg_newest_reply_p23", Body: "newest reply", CreatedAt: newestReplyTime,
	}); err != nil {
		t.Fatalf("insert newest reply: %v", err)
	}

	// Merge competing -> survivor.
	if err := store.ReconcileConversationRemote(ctx, "enr_r5_p23", "conv_survivor_p23", "conv_competing_p23"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	conv, err := store.GetConversation(ctx, "conv_survivor_p23")
	if err != nil || conv == nil {
		t.Fatalf("GetConversation survivor: %v", err)
	}
	if conv.LastMessageAt == nil || *conv.LastMessageAt != newerTopTime {
		t.Fatalf("R5 P2-3 VIOLATION: expected last_message_at=%s, got %v", newerTopTime, conv.LastMessageAt)
	}
	var dbLastID, dbLastAt sql.NullString
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT last_message_id, last_message_at FROM im_conversation_meta WHERE conversation_id = 'conv_survivor_p23'
	`).Scan(&dbLastID, &dbLastAt); err != nil {
		t.Fatalf("query im_conversation_meta: %v", err)
	}
	if !dbLastID.Valid || dbLastID.String != "msg_new_top_p23" || !dbLastAt.Valid || dbLastAt.String != newerTopTime {
		t.Fatalf("R5 P2-3 VIOLATION: im_conversation_meta mismatch: id=%v at=%v, want msg_new_top_p23 @ %s",
			dbLastID, dbLastAt, newerTopTime)
	}
	var dbUpdatedAt string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT updated_at FROM im_conversations WHERE id = 'conv_survivor_p23'
	`).Scan(&dbUpdatedAt); err != nil {
		t.Fatalf("query im_conversations.updated_at: %v", err)
	}
	if dbUpdatedAt < newerTopTime {
		t.Fatalf("R5 P2-3 VIOLATION: expected updated_at >= %s, got %s", newerTopTime, dbUpdatedAt)
	}
}
