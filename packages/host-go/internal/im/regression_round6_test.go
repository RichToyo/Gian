package im_test

import (
	"context"
	"database/sql"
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

// R6 P1-1: Already-admitted company mutations blocked waiting for SQLite's sole writer
// connection when Unenroll enters DELETE MUST re-validate the teardown fence inside
// Store.withWriteTx (and before WS broadcasts / bot dispatch), returning 409 IM_BUSY
// with 0 SQLite mutations, 0 WS frames, and 0 bot wakes — while local mutations remain unaffected.
func TestRegressionR6_P1_1_InFlightCompanyMutationsFencedAcrossWriterContention(t *testing.T) {
	ctx := context.Background()

	type mutCase struct {
		name string
		run  func(
			t *testing.T,
			svc *im.Service,
			convID, msgID, botID, homeID, laterID string,
		) error
		verifyUnchanged func(t *testing.T, reader *sql.DB, convID, msgID, botID, homeID, laterID string)
	}

	cases := []mutCase{
		{
			name: "RetryDispatch",
			run: func(_ *testing.T, svc *im.Service, convID, msgID, botID, _, _ string) error {
				_, err := svc.RetryDispatch(ctx, convID, msgID, botID)
				return err
			},
			verifyUnchanged: func(t *testing.T, reader *sql.DB, _, msgID, botID, _, _ string) {
				var status string
				if err := reader.QueryRowContext(ctx, `
					SELECT status FROM im_wake_intents WHERE message_id = ? AND bot_member_id = ?
				`, msgID, botID).Scan(&status); err != nil {
					t.Fatalf("query wake intent: %v", err)
				}
				if status != "failed" {
					t.Fatalf("R6 P1-1 VIOLATION (RetryDispatch): wake intent mutated to %q, want 'failed'", status)
				}
			},
		},
		{
			name: "UpdateReceipt",
			run: func(_ *testing.T, svc *im.Service, convID, msgID, botID, _, _ string) error {
				working := im.PhaseWorking
				_, err := svc.UpdateReceipt(ctx, convID, im.Receipt{
					MessageID:   msgID,
					BotMemberID: botID,
					Phase:       &working,
				}, "escaped teardown")
				return err
			},
			verifyUnchanged: func(t *testing.T, reader *sql.DB, _, msgID, botID, _, _ string) {
				var phase, dispatch sql.NullString
				if err := reader.QueryRowContext(ctx, `
					SELECT phase, dispatch FROM im_receipts WHERE message_id = ? AND bot_member_id = ?
				`, msgID, botID).Scan(&phase, &dispatch); err != nil {
					t.Fatalf("query receipt: %v", err)
				}
				if phase.Valid || dispatch.String != string(im.DispatchOffline) {
					t.Fatalf("R6 P1-1 VIOLATION (UpdateReceipt): receipt mutated to phase=%v dispatch=%v", phase, dispatch)
				}
			},
		},
		{
			name: "SaveDraft",
			run: func(_ *testing.T, svc *im.Service, convID, _, _, _, _ string) error {
				_, err := svc.SaveDraft(ctx, convID, nil, "draft that must abort")
				return err
			},
			verifyUnchanged: func(t *testing.T, reader *sql.DB, convID, _, _, _, _ string) {
				var cnt int
				if err := reader.QueryRowContext(ctx, `
					SELECT COUNT(1) FROM im_drafts WHERE conversation_id = ?
				`, convID).Scan(&cnt); err != nil {
					t.Fatalf("count drafts: %v", err)
				}
				if cnt != 0 {
					t.Fatalf("R6 P1-1 VIOLATION (SaveDraft): wrote %d company draft rows during teardown", cnt)
				}
			},
		},
		{
			name: "SetHomeDone",
			run: func(_ *testing.T, svc *im.Service, _, _, _, homeID, _ string) error {
				_, err := svc.SetHomeDone(ctx, homeID, true)
				return err
			},
			verifyUnchanged: func(t *testing.T, reader *sql.DB, _, _, _, homeID, _ string) {
				var cnt int
				if err := reader.QueryRowContext(ctx, `
					SELECT COUNT(1) FROM im_home_done WHERE item_id = ?
				`, homeID).Scan(&cnt); err != nil {
					t.Fatalf("count im_home_done: %v", err)
				}
				if cnt != 0 {
					t.Fatalf("R6 P1-1 VIOLATION (SetHomeDone): wrote %d im_home_done rows during teardown", cnt)
				}
			},
		},
		{
			name: "SetLaterDone",
			run: func(_ *testing.T, svc *im.Service, _, _, _, _, laterID string) error {
				_, err := svc.SetLaterDone(ctx, laterID, true)
				return err
			},
			verifyUnchanged: func(t *testing.T, reader *sql.DB, _, _, _, _, laterID string) {
				var done int
				if err := reader.QueryRowContext(ctx, `
					SELECT done FROM im_later_items WHERE id = ?
				`, laterID).Scan(&done); err != nil {
					t.Fatalf("query im_later_items: %v", err)
				}
				if done != 0 {
					t.Fatalf("R6 P1-1 VIOLATION (SetLaterDone): mutated done to %d during teardown", done)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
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
			hostDev := "dev_r6_p11"

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
					writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
						DeviceID: hostDev,
						MemberID: "mem_r6_p11",
						Member:   im.WireMember{ID: "mem_r6_p11", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
					})
				case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
					writeTestJSON(w, http.StatusCreated, map[string]any{
						"bot": im.WireMember{ID: "bot_remote_r6_p11", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helper11", DisplayName: "Helper 11", HostDeviceID: &hostDev},
					})
				case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
					deleteOnce.Do(func() { close(deleteEntered) })
					<-releaseDelete
					writeTestJSON(w, http.StatusOK, map[string]any{
						"bot": im.WireMember{ID: "bot_remote_r6_p11", Kind: im.MemberKindBot, Status: im.MemberStatusOffboarded, Handle: "helper11", DisplayName: "Helper 11"},
					})
				case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
					writeTestJSON(w, http.StatusOK, map[string]any{
						"members": []im.WireMember{
							{ID: "mem_r6_p11", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
							{ID: "bot_remote_r6_p11", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helper11", DisplayName: "Helper 11", HostDeviceID: &hostDev},
						},
					})
				case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
					name := "company-r6-p11"
					writeTestJSON(w, http.StatusOK, map[string]any{
						"conversations": []im.WireConversationSummary{{
							Conversation: im.WireConversation{
								ID: "conv_co_r6_p11", Kind: im.ConversationKindChannel, Name: &name,
								MemberIDs: []string{"mem_r6_p11", "bot_remote_r6_p11"}, CreatedByMemberID: "mem_r6_p11", CreatedAt: now,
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
						return im.BotWakeResult{}, errors.New("offline")
					}
					p := im.PhaseWorking
					return im.BotWakeResult{Phase: &p}, nil
				},
			}
			hub := &captureWSBroadcaster{}
			svc, err := im.NewService(ctx, im.ServiceOptions{
				Store:    store,
				KeyStore: im.NewMemoryKeyStore(),
				WSHub:    hub,
				BotWake:  driver,
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer svc.Close()

			// Create a local room before enrollment so we can also confirm local writes stay unaffected.
			localCh, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "local-r6-p11"})
			if err != nil {
				t.Fatalf("CreateChannel local: %v", err)
			}
			bot, err := svc.RegisterLocalBot(ctx, "helper-11", "helper11", "Helper 11")
			if err != nil {
				t.Fatalf("RegisterLocalBot: %v", err)
			}
			if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code_r6", DeviceLabel: "Mac"}); err != nil {
				t.Fatalf("Enroll: %v", err)
			}
			if _, err := svc.PublishBots(ctx, []string{"helper-11"}, true); err != nil {
				t.Fatalf("PublishBots: %v", err)
			}

			acc, err := store.GetAccount(ctx)
			if err != nil || acc == nil {
				t.Fatalf("GetAccount: %v", err)
			}
			convName := "company-r6-p11"
			if err := store.UpsertConversationScoped(ctx, im.Conversation{
				ID:        "conv_co_r6_p11",
				Kind:      im.ConversationKindChannel,
				Name:      &convName,
				MemberIDs: []string{"mem_r6_p11", bot.ID},
			}, "mem_r6_p11", im.ScopeCompany, acc.EnrollmentID); err != nil {
				t.Fatalf("UpsertConversationScoped: %v", err)
			}

			sent, err := svc.SendMessage(ctx, "conv_co_r6_p11", im.SendInput{
				Body:     "@helper11 initial offline wake",
				Mentions: []string{bot.ID},
			})
			if err != nil {
				t.Fatalf("SendMessage: %v", err)
			}
			if wakeCalls.Load() != 1 {
				t.Fatalf("expected 1 initial offline wake call, got %d", wakeCalls.Load())
			}
			failWake.Store(false)

			// Seed a Home mention message and Later item on the company room.
			homeMsg, err := store.InsertMessage(ctx, im.Message{
				ID:             "msg_home_r6_p11",
				RemoteID:       "msg_home_r6_p11",
				ConversationID: "conv_co_r6_p11",
				SenderMemberID: "bot_remote_r6_p11",
				ClientMsgID:    "cmsg_home_r6_p11",
				Body:           "@owner ping",
				Mentions:       []string{"mem_r6_p11"},
				CreatedAt:      im.FormatTimestamp(time.Now()),
			})
			if err != nil {
				t.Fatalf("InsertMessage homeMsg: %v", err)
			}
			if _, err := svc.SetLater(ctx, "conv_co_r6_p11", homeMsg.ID, true); err != nil {
				t.Fatalf("SetLater: %v", err)
			}
			homeID := "home-" + homeMsg.ID
			laterID := "later-" + homeMsg.ID

			hub.clear()

			// Step 1: Reserve SQLite's sole writer connection!
			writerHoldTx, err := db.Writer().BeginTx(ctx, nil)
			if err != nil {
				t.Fatalf("reserve SQLite writer: %v", err)
			}
			writerReleased := false
			releaseWriter := func() {
				if !writerReleased {
					writerReleased = true
					_ = writerHoldTx.Rollback()
				}
			}
			defer releaseWriter()

			// Step 2: Launch the company mutation; give it time to pass pre-check and block on SQLite writer.
			mutErrCh := make(chan error, 1)
			go func() {
				mutErrCh <- tc.run(t, svc, "conv_co_r6_p11", sent.Message.ID, bot.ID, homeID, laterID)
			}()
			select {
			case err := <-mutErrCh:
				t.Fatalf("expected mutation %s to block on SQLite writer, but returned early: %v", tc.name, err)
			case <-time.After(60 * time.Millisecond):
			}

			// Step 3: Start Unenroll and wait until mock server blocks inside DELETE /v1/bots/{id}.
			unenrollDone := make(chan error, 1)
			go func() {
				_, uerr := svc.Unenroll(ctx, true)
				unenrollDone <- uerr
			}()
			select {
			case <-deleteEntered:
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for Unenroll to enter DELETE /v1/bots (possible deadlock!)")
			}

			// Step 4: Release SQLite writer while DELETE remains blocked!
			releaseWriter()

			// The waiting company mutation MUST abort with 409 IM_BUSY!
			var mutErr error
			select {
			case mutErr = <-mutErrCh:
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for fenced mutation %s to return after writer release", tc.name)
			}
			var he *im.HostError
			if !errors.As(mutErr, &he) || he.Code != im.HostErrBusy || he.Status != http.StatusConflict {
				t.Fatalf("R6 P1-1 VIOLATION (%s): got err=%v, want 409 IM_BUSY", tc.name, mutErr)
			}

			// Verify 0 SQLite mutations, 0 WS frames, and 0 additional bot wakes!
			tc.verifyUnchanged(t, db.Reader(), "conv_co_r6_p11", sent.Message.ID, bot.ID, homeID, laterID)
			if frames := hub.snapshot(); len(frames) != 0 {
				t.Fatalf("R6 P1-1 VIOLATION (%s): emitted %d WS frames during teardown: %+v", tc.name, len(frames), frames)
			}
			if wakeCalls.Load() != 1 {
				t.Fatalf("R6 P1-1 VIOLATION (%s): executed bot wake during teardown (calls=%d)", tc.name, wakeCalls.Load())
			}

			// Local-only mutation MUST still succeed cleanly while company DELETE is blocked!
			if _, err := svc.SaveDraft(ctx, localCh.ID, nil, "local draft unaffected"); err != nil {
				t.Fatalf("expected local SaveDraft to succeed during company teardown: %v", err)
			}

			// Release DELETE and let Unenroll finish cleanly.
			doReleaseDelete()
			select {
			case uerr := <-unenrollDone:
				if uerr != nil {
					t.Fatalf("Unenroll: %v", uerr)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for Unenroll completion")
			}
		})
	}
}

// R6 P1-2: 180ms WakeBot + cancelled caller ctx + 100ms WakePersistTimeout + SQLite writer
// contention lasting beyond the 100ms budget MUST NOT abandon post-dispatch finalization:
// once contention clears (and flushed on Close()), dispatched_at, completed_at, status='done',
// and updated receipt are durably persisted and restart MUST NOT invoke attempt 2!
func TestRegressionR6_P1_2_PostDispatchWriterContentionExceedingTimeoutFinalizesCleanlyNoDuplicateOnRestart(t *testing.T) {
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
	contentionReleased := make(chan struct{})

	driver := &r5CallbackWakeDriver{
		fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			calls.Add(1)
			mu.Lock()
			seenAttempts = append(seenAttempts, req.Attempt)
			cancelFn := reqCancel
			mu.Unlock()

			// 180ms driver execution.
			time.Sleep(180 * time.Millisecond)

			// Reserve SQLite's sole writer connection for 220ms (> 100ms WakePersistTimeout!)
			// starting right before WakeBot returns, AND cancel caller ctx!
			holdTx, berr := db.Writer().BeginTx(context.Background(), nil)
			if berr != nil {
				return im.BotWakeResult{}, berr
			}
			go func() {
				time.Sleep(220 * time.Millisecond)
				_ = holdTx.Rollback()
				close(contentionReleased)
			}()

			if cancelFn != nil {
				cancelFn()
			}
			working := im.PhaseWorking
			return im.BotWakeResult{Phase: &working, StatusDetail: "finished under writer contention"}, nil
		},
	}

	svc1, err := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		BotWake:            driver,
		WakePersistTimeout: 100 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService 1: %v", err)
	}

	bot, err := svc1.RegisterLocalBot(ctx, "bot-r6-p12", "botr6p12", "Bot R6 P12")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	ch, err := svc1.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "r6-p12-room",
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
		Body:     "@botr6p12 handle contended persistence",
		Mentions: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 wake call, got %d", calls.Load())
	}

	// Wait for contention to release and close svc1 (which flushes pending post-dispatch finalizer).
	<-contentionReleased
	svc1.Close()

	// Verify durable finalization succeeded: status='done', non-null dispatched_at & completed_at,
	// AND receipt updated to PhaseWorking (not stuck at picked_up)!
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
		t.Fatalf("R6 P1-2 VIOLATION: post-dispatch finalization abandoned after timeout: status=%q dispatched_at=%v completed_at=%v",
			status, dispatchedAt, completedAt)
	}
	rcpt, err := store.GetReceipt(ctx, res.Message.ID, bot.ID)
	if err != nil || rcpt == nil || rcpt.Phase == nil || *rcpt.Phase != im.PhaseWorking {
		t.Fatalf("R6 P1-2 VIOLATION: receipt not durably updated to working: %+v err=%v", rcpt, err)
	}

	// Restart fresh Service against the SAME SQLite DB -> MUST NOT re-dispatch attempt 2!
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		BotWake:            driver,
		WakePersistTimeout: 100 * time.Millisecond,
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
		t.Fatalf("R6 P1-2 VIOLATION: restart duplicated wake at attempt 2: calls=%d attempts=%v", calls.Load(), seenAttempts)
	}
}

// R6 P2-1: Outer ReconcileConversationRemote update MUST NOT overwrite merged updated_at
// with an earlier host wall-clock timestamp when the newest top-level message is ahead (clock skew).
func TestRegressionR6_P2_1_ReconcilePreservesSkewedUpdatedAtAboveHostNow(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	owner := im.Member{ID: "mem_r6_p21", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner", IsLocal: true}
	seedR5Account(t, ctx, store, "enr_r6_p21", owner.ID)
	if err := store.UpsertMemberScoped(ctx, owner, im.ScopeCompany, "enr_r6_p21"); err != nil {
		t.Fatalf("UpsertMember: %v", err)
	}

	name := "skew-r6-p21"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_surv_p21", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID},
	}, owner.ID, im.ScopeCompany, "enr_r6_p21"); err != nil {
		t.Fatalf("seed survivor: %v", err)
	}
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_comp_p21", RemoteID: "conv_comp_p21", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID},
	}, owner.ID, im.ScopeCompany, "enr_r6_p21"); err != nil {
		t.Fatalf("seed competing: %v", err)
	}

	// Simulate +5s remote server clock skew ahead of local host wall clock.
	futureTopTime := im.FormatTimestamp(time.Now().UTC().Add(5 * time.Second))
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_skew_p21", RemoteID: "msg_skew_p21", ConversationID: "conv_comp_p21",
		SenderMemberID: owner.ID, ClientMsgID: "cmsg_skew_p21", Body: "skewed message", CreatedAt: futureTopTime,
	}); err != nil {
		t.Fatalf("InsertMessage: %v", err)
	}

	if err := store.ReconcileConversationRemote(ctx, "enr_r6_p21", "conv_surv_p21", "conv_comp_p21"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	var updatedAt string
	if err := db.Reader().QueryRowContext(ctx, `SELECT updated_at FROM im_conversations WHERE id = 'conv_surv_p21'`).Scan(&updatedAt); err != nil {
		t.Fatalf("query updated_at: %v", err)
	}
	if updatedAt < futureTopTime {
		t.Fatalf("R6 P2-1 VIOLATION: updated_at=%s regressed below skewed newest top-level message=%s", updatedAt, futureTopTime)
	}
}

// R6 P2-2: Empty competing conversation carrying only timestamp-only last_message_at (no
// last_message_id and no message rows) MUST preserve last_message_at on the survivor.
func TestRegressionR6_P2_2_EmptyCompetingConversationTimestampOnlyLastMessageAtPreserved(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	owner := im.Member{ID: "mem_r6_p22", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner", IsLocal: true}
	seedR5Account(t, ctx, store, "enr_r6_p22", owner.ID)
	if err := store.UpsertMemberScoped(ctx, owner, im.ScopeCompany, "enr_r6_p22"); err != nil {
		t.Fatalf("UpsertMember: %v", err)
	}

	name := "empty-ts-p22"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_surv_p22", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID},
	}, owner.ID, im.ScopeCompany, "enr_r6_p22"); err != nil {
		t.Fatalf("seed survivor: %v", err)
	}
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_comp_p22", RemoteID: "conv_comp_p22", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID},
	}, owner.ID, im.ScopeCompany, "enr_r6_p22"); err != nil {
		t.Fatalf("seed competing: %v", err)
	}

	// Seed timestamp-only im_conversation_meta on competing row (NULL last_message_id, empty created_by, NULL archived_at).
	tsOnly := im.FormatTimestamp(time.Now().UTC().Add(4 * time.Second))
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversation_meta (conversation_id, created_by_member_id, last_message_id, last_message_at, archived_at)
		VALUES ('conv_comp_p22', '', NULL, ?, NULL)
		ON CONFLICT(conversation_id) DO UPDATE SET created_by_member_id = '', last_message_id = NULL, last_message_at = excluded.last_message_at, archived_at = NULL
	`, tsOnly); err != nil {
		t.Fatalf("seed timestamp-only meta: %v", err)
	}

	if err := store.ReconcileConversationRemote(ctx, "enr_r6_p22", "conv_surv_p22", "conv_comp_p22"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	conv, err := store.GetConversation(ctx, "conv_surv_p22")
	if err != nil || conv == nil {
		t.Fatalf("GetConversation: %v", err)
	}
	if conv.LastMessageAt == nil || *conv.LastMessageAt != tsOnly {
		t.Fatalf("R6 P2-2 VIOLATION: timestamp-only last_message_at lost: got %v, want %s", conv.LastMessageAt, tsOnly)
	}
}

// R6 P2-3: Duplicate roots with ZERO surviving reply rows MUST clear stale reply_count
// and last_reply_at instead of retaining stale metadata.
func TestRegressionR6_P2_3_DuplicateRootsZeroSurvivingRepliesClearsStaleReplyMeta(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	owner := im.Member{ID: "mem_r6_p23", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner", IsLocal: true}
	seedR5Account(t, ctx, store, "enr_r6_p23", owner.ID)
	if err := store.UpsertMemberScoped(ctx, owner, im.ScopeCompany, "enr_r6_p23"); err != nil {
		t.Fatalf("UpsertMember: %v", err)
	}

	name := "zero-replies-p23"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_surv_p23", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID},
	}, owner.ID, im.ScopeCompany, "enr_r6_p23"); err != nil {
		t.Fatalf("seed survivor: %v", err)
	}
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_comp_p23", RemoteID: "conv_comp_p23", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{owner.ID},
	}, owner.ID, im.ScopeCompany, "enr_r6_p23"); err != nil {
		t.Fatalf("seed competing: %v", err)
	}

	t1 := "2026-06-01T10:00:00.000Z"
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "root_surv_p23", ConversationID: "conv_surv_p23", SenderMemberID: owner.ID,
		ClientMsgID: "cmsg_root_p23", Body: "dup root", CreatedAt: t1,
	}); err != nil {
		t.Fatalf("insert root_surv: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "root_comp_p23", RemoteID: "root_comp_p23", ConversationID: "conv_comp_p23", SenderMemberID: owner.ID,
		ClientMsgID: "cmsg_root_p23", Body: "dup root", CreatedAt: t1,
	}); err != nil {
		t.Fatalf("insert root_comp: %v", err)
	}

	// Inject stale reply_count=3 and stale last_reply_at on both roots with 0 actual reply rows!
	for _, id := range []string{"root_surv_p23", "root_comp_p23"} {
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO im_message_meta (message_id, reply_count, last_reply_at)
			VALUES (?, 3, '2026-06-01T10:05:00.000Z')
			ON CONFLICT(message_id) DO UPDATE SET reply_count = 3, last_reply_at = '2026-06-01T10:05:00.000Z'
		`, id); err != nil {
			t.Fatalf("seed stale meta %s: %v", id, err)
		}
	}

	if err := store.ReconcileConversationRemote(ctx, "enr_r6_p23", "conv_surv_p23", "conv_comp_p23"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	var replyCount int
	var lastReplyAt sql.NullString
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT reply_count, last_reply_at FROM im_message_meta WHERE message_id = 'root_surv_p23'
	`).Scan(&replyCount, &lastReplyAt); err != nil {
		t.Fatalf("query im_message_meta: %v", err)
	}
	if replyCount != 0 || lastReplyAt.Valid {
		t.Fatalf("R6 P2-3 VIOLATION: stale reply metadata retained on 0-reply root: reply_count=%d last_reply_at=%v", replyCount, lastReplyAt)
	}
}

// R6 P2-4: After duplicate reconciliation, calling SetHomeDone("home-<remote_id>", true)
// (and SetLaterDone("later-<remote_id>", true)) MUST canonicalize to the surviving local ID,
// mark the canonical item done=true, write ZERO obsolete alias keys, and leave ZERO orphan
// markers in im_home_done / im_later_items after company unenroll (PurgeCompanyData).
func TestRegressionR6_P2_4_SetHomeDoneAndSetLaterDoneCanonicalizePostMergeRemoteAlias(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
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

	ownerID := svc.ActiveSelfMemberID()
	seedR5Account(t, ctx, store, "enr_r6_p24", ownerID)
	peer := im.Member{ID: "peer_r6_p24", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "peer24", DisplayName: "Peer 24"}
	if err := store.UpsertMemberScoped(ctx, peer, im.ScopeCompany, "enr_r6_p24"); err != nil {
		t.Fatalf("UpsertMember peer: %v", err)
	}

	name := "alias-r6-p24"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_local_p24", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{ownerID, peer.ID},
	}, ownerID, im.ScopeCompany, "enr_r6_p24"); err != nil {
		t.Fatalf("seed conv_local_p24: %v", err)
	}
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_remote_p24", RemoteID: "conv_remote_p24", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{ownerID, peer.ID},
	}, ownerID, im.ScopeCompany, "enr_r6_p24"); err != nil {
		t.Fatalf("seed conv_remote_p24: %v", err)
	}

	t1 := im.FormatTimestamp(time.Now())
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_local_p24", ConversationID: "conv_local_p24", SenderMemberID: peer.ID,
		ClientMsgID: "cmsg_p24", Body: "@owner check alias", Mentions: []string{ownerID}, CreatedAt: t1,
	}); err != nil {
		t.Fatalf("insert msg_local_p24: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_remote_p24", RemoteID: "msg_remote_p24", ConversationID: "conv_remote_p24", SenderMemberID: peer.ID,
		ClientMsgID: "cmsg_p24", Body: "@owner check alias", Mentions: []string{ownerID}, CreatedAt: t1,
	}); err != nil {
		t.Fatalf("insert msg_remote_p24: %v", err)
	}
	// Save Later on competing remote message before merge so merge canonicalizes it too!
	if err := store.SetLater(ctx, "conv_remote_p24", "msg_remote_p24", true); err != nil {
		t.Fatalf("SetLater competing: %v", err)
	}

	if err := store.ReconcileConversationRemote(ctx, "enr_r6_p24", "conv_local_p24", "conv_remote_p24"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	// Re-open Service with a valid device key so restoreAccount sees the active enrolled account.
	ks := im.NewMemoryKeyStore()
	kp, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	if err := ks.Save(kp); err != nil {
		t.Fatalf("ks.Save: %v", err)
	}
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: ks,
	})
	if err != nil {
		t.Fatalf("NewService 2: %v", err)
	}
	defer svc2.Close()

	// 1. SetHomeDone with post-merge stale remote alias "home-msg_remote_p24":
	homeItems, err := svc2.SetHomeDone(ctx, "home-msg_remote_p24", true)
	if err != nil {
		t.Fatalf("SetHomeDone alias: %v", err)
	}
	if len(homeItems) != 1 || homeItems[0].ID != "home-msg_local_p24" || !homeItems[0].Done {
		t.Fatalf("R6 P2-4 VIOLATION: canonical Home item not marked done=true: %+v", homeItems)
	}
	var obsoleteHomeCount int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_home_done WHERE item_id = 'home-msg_remote_p24'`).Scan(&obsoleteHomeCount); err != nil {
		t.Fatalf("query obsolete home key: %v", err)
	}
	if obsoleteHomeCount != 0 {
		t.Fatalf("R6 P2-4 VIOLATION: obsolete key 'home-msg_remote_p24' persisted in im_home_done")
	}

	// 2. SetLaterDone with post-merge stale remote alias "later-msg_remote_p24":
	laterItems, err := svc2.SetLaterDone(ctx, "later-msg_remote_p24", true)
	if err != nil {
		t.Fatalf("SetLaterDone alias: %v", err)
	}
	if len(laterItems) != 1 || laterItems[0].ID != "later-msg_local_p24" || !laterItems[0].Done {
		t.Fatalf("R6 P2-4 VIOLATION: canonical Later item not marked done=true: %+v", laterItems)
	}

	// 3. PurgeCompanyData (unenroll) MUST leave ZERO orphan rows in im_home_done or im_later_items!
	if err := store.PurgeCompanyData(ctx); err != nil {
		t.Fatalf("PurgeCompanyData: %v", err)
	}
	var remainHome, remainLater int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_home_done`).Scan(&remainHome)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_later_items`).Scan(&remainLater)
	if remainHome != 0 || remainLater != 0 {
		t.Fatalf("R6 P2-4 VIOLATION: orphan rows survived unenroll purge: im_home_done=%d im_later_items=%d", remainHome, remainLater)
	}
}
