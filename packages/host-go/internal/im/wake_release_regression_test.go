package im

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type whiteboxWakeDriver struct {
	fn func(ctx context.Context, req BotWakeRequest) (BotWakeResult, error)
}

func (d *whiteboxWakeDriver) WakeBot(ctx context.Context, req BotWakeRequest) (BotWakeResult, error) {
	return d.fn(ctx, req)
}

func openWhiteboxIMEnv(t *testing.T, persistTimeout time.Duration, driver BotWakeDriver) (*sqlite.DB, *Store, *Service, *httptest.Server, string, Member, Conversation) {
	t.Helper()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "wb-im.db")
	ackDir := dbPath + ".im-wake-acks"
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
	})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	store, err := NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		_ = db.Close()
		t.Fatalf("NewStore: %v", err)
	}

	writeJSON := func(w http.ResponseWriter, status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeJSON(w, http.StatusCreated, WireEnrollResponse{
				DeviceID: "dev_wb", MemberID: "mem_wb_owner",
				Member: WireMember{ID: "mem_wb_owner", Kind: MemberKindHuman, Status: MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeJSON(w, http.StatusOK, map[string]any{
				"members": []WireMember{{ID: "mem_wb_owner", Kind: MemberKindHuman, Status: MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeJSON(w, http.StatusCreated, map[string]any{
				"bot": WireMember{ID: "mem_wb_bot", Kind: MemberKindBot, Status: MemberStatusActive, Handle: "wbbot", DisplayName: "WB Bot"},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"503"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "wb-room"
			writeJSON(w, http.StatusCreated, map[string]any{
				"conversation": WireConversation{ID: "conv_wb_remote", Kind: ConversationKindChannel, Name: &chName},
			})
		default:
			writeJSON(w, http.StatusOK, map[string]any{})
		}
	}))

	svc, err := NewService(ctx, ServiceOptions{
		Store:              store,
		KeyStore:           NewMemoryKeyStore(),
		BotWake:            driver,
		WakePersistTimeout: persistTimeout,
		CloseTimeout:       300 * time.Millisecond,
	})
	if err != nil {
		srv.Close()
		_ = db.Close()
		t.Fatalf("NewService: %v", err)
	}
	if _, err := svc.Enroll(ctx, EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c-wb", DeviceLabel: "Mac"}); err != nil {
		svc.Close()
		srv.Close()
		_ = db.Close()
		t.Fatalf("Enroll: %v", err)
	}
	bot, err := svc.RegisterLocalBot(ctx, "bot-wb", "wbbot", "WB Bot")
	if err != nil {
		svc.Close()
		srv.Close()
		_ = db.Close()
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"bot-wb"}, true); err != nil {
		svc.Close()
		srv.Close()
		_ = db.Close()
		t.Fatalf("PublishBots: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, CreateChannelInput{Name: "wb-room", MemberIDs: []string{bot.ID}})
	if err != nil {
		svc.Close()
		srv.Close()
		_ = db.Close()
		t.Fatalf("CreateChannel: %v", err)
	}

	t.Cleanup(func() {
		svc.Close()
		srv.Close()
		_ = db.Close()
	})
	return db, store, svc, srv, ackDir, bot, ch
}

func holdDirFlock(t *testing.T, dir string) func() {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	f, err := os.Open(dir)
	if err != nil {
		t.Fatalf("open %s: %v", dir, err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		_ = f.Close()
		t.Fatalf("flock %s: %v", dir, err)
	}
	released := false
	return func() {
		if released {
			return
		}
		released = true
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}
}

func seedCompanyWakeIntent(t *testing.T, store *Store, svc *Service, ch Conversation, bot Member, msgID string) WakeIntent {
	t.Helper()
	ctx := context.Background()
	enrID := svc.currentEnrollmentID()
	now := time.Now().UTC()
	res, err := store.CommitMessageBatch(ctx, MessageBatchCommit{
		Primary: Message{
			ID:             msgID,
			ConversationID: ch.ID,
			SenderMemberID: "mem_wb_owner",
			ClientMsgID:    "c_" + msgID,
			Body:           "@wbbot ping",
			Mentions:       []string{bot.ID},
			SyncState:      SyncStatePendingSync,
			CreatedAt:      FormatTimestamp(now),
		},
		EnrollmentID:     enrID,
		IsHumanSender:    true,
		EvaluateBotWakes: true,
		WakeExpiresAt:    now.Add(5 * time.Minute),
		WakeMaxLookback:  5 * time.Minute,
		Now:              now,
		HopConvID:        ch.ID,
	})
	if err != nil || len(res.WakeIntents) != 1 {
		t.Fatalf("seed company wake intent: res=%+v err=%v", res, err)
	}
	return res.WakeIntents[0]
}

// P1-1: After an aborted unenroll restores workers and completes its async pending scan
// BEFORE release registration, a subsequent successful no-artifact release must schedule a
// single-flight lifecycle-bound retry regardless of whether the original FIFO context was
// already canceled (SyncEvents) or canceled immediately after release (SendMessage caller).
func TestR15_P1_2_SuccessfulReleaseWithCanceledFIFOSchedulesLifecycleRetry(t *testing.T) {
	for _, tc := range []struct {
		name               string
		cancelBeforeCommit bool
	}{
		{name: "already_canceled_fifo", cancelBeforeCommit: true},
		{name: "caller_cancels_after_successful_release", cancelBeforeCommit: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			var wakes atomic.Int32
			wakeDone := make(chan struct{}, 2)
			driver := &whiteboxWakeDriver{
				fn: func(_ context.Context, _ BotWakeRequest) (BotWakeResult, error) {
					wakes.Add(1)
					select {
					case wakeDone <- struct{}{}:
					default:
					}
					p := PhaseWorking
					return BotWakeResult{Phase: &p}, nil
				},
			}

			db, store, svc, _, _, bot, ch := openWhiteboxIMEnv(t, 100*time.Millisecond, driver)
			_ = seedCompanyWakeIntent(t, store, svc, ch, bot, "msg_p11_"+tc.name)

			now := time.Now().UTC()
			claimLease := svc.nextClaimLease()
			batch, err := store.ClaimNextCoalescedWakeBatchFiltered(ctx, bot.ID, claimLease, false, now, now.Add(-5*time.Minute))
			if err != nil || batch == nil {
				t.Fatalf("claim wake: batch=%+v err=%v", batch, err)
			}

			// Simulate an aborted Unenroll completing restorePriorWorkers() AND explicitly wait
			// for its async drainAllPendingWakeIntents scan to finish while the wake is still
			// 'claimed' (before release registration).
			if _, uerr := svc.Unenroll(ctx, true); uerr == nil {
				t.Fatal("expected Unenroll to abort on 503 DELETE /v1/bots")
			}
			svc.wakeProdWG.Wait()

			svc.mu.RLock()
			enrID := svc.enrollmentID
			gen := svc.companyGen
			svc.mu.RUnlock()

			fifoCtx, fifoCancel := context.WithCancelCause(ctx)
			defer fifoCancel(nil)
			if tc.cancelBeforeCommit {
				fifoCancel(ErrStaleEnrollment)
			}

			rctx, rcancel := context.WithTimeout(svc.wakePersistCtx, 500*time.Millisecond)
			svc.releaseUndispatchedWakeClaim(rctx, batch.Primary, claimLease, true, enrID, gen, true)
			rcancel()

			if !tc.cancelBeforeCommit {
				// Caller cancels immediately after the release returns to 'pending', before the
				// original FIFO can claim again.
				fifoCancel(context.Canceled)
				svc.drainBotFIFO(fifoCtx, bot.ID)
			}

			select {
			case <-wakeDone:
			case <-time.After(2 * time.Second):
				t.Fatalf("P1-1 VIOLATION (%s): wake was stranded pending after successful release", tc.name)
			}

			var status string
			for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
				_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, batch.Primary.ID).Scan(&status)
				if status == "done" {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			if status != "done" || wakes.Load() != 1 {
				t.Fatalf("P1-1 VIOLATION (%s): expected status=done and wakes=1, got status=%q wakes=%d", tc.name, status, wakes.Load())
			}
		})
	}
}

// P1-2: Deferred start-marker deletion and release inside flushDeferredWakeReleases must use
// bounded child contexts so persistent flock contention never blocks drainBotFIFO (and its
// per-bot FIFO mutex) indefinitely; once contention clears, bounded retry completes recovery.
func TestR15_P1_2_DeferredMarkerDeletionBoundedUnderFlockContention(t *testing.T) {
	ctx := context.Background()
	var wakes atomic.Int32
	wakeDone := make(chan struct{}, 2)
	driver := &whiteboxWakeDriver{
		fn: func(_ context.Context, _ BotWakeRequest) (BotWakeResult, error) {
			wakes.Add(1)
			select {
			case wakeDone <- struct{}{}:
			default:
			}
			p := PhaseWorking
			return BotWakeResult{Phase: &p}, nil
		},
	}

	db, store, svc, _, ackDir, bot, ch := openWhiteboxIMEnv(t, 35*time.Millisecond, driver)
	_ = seedCompanyWakeIntent(t, store, svc, ch, bot, "msg_p12_1")

	now := time.Now().UTC()
	claimLease := svc.nextClaimLease()
	batch, err := store.ClaimNextCoalescedWakeBatchFiltered(ctx, bot.ID, claimLease, false, now, now.Add(-5*time.Minute))
	if err != nil || batch == nil {
		t.Fatalf("claim wake: batch=%+v err=%v", batch, err)
	}
	svc.mu.RLock()
	enrID := svc.enrollmentID
	gen := svc.companyGen
	svc.mu.RUnlock()

	if err := store.RecordWakeDispatchStartCtx(ctx, batch.Primary.ID, enrID, batch.Primary.Attempts, claimLease); err != nil {
		t.Fatalf("RecordWakeDispatchStartCtx: %v", err)
	}

	// Hold ledger flock before registering deferred marker deletion and invoking drainBotFIFO
	// with a deadline-free context.
	releaseFlock := holdDirFlock(t, ackDir)
	defer releaseFlock()

	svc.deferUndispatchedStartMarkerRelease(batch.Primary, claimLease, true, enrID, gen)

	fifoDone := make(chan struct{})
	go func() {
		svc.drainBotFIFO(context.Background(), bot.ID)
		close(fifoDone)
	}()

	select {
	case <-fifoDone:
	case <-time.After(600 * time.Millisecond):
		releaseFlock()
		t.Fatal("P1-2 VIOLATION: drainBotFIFO blocked indefinitely in deferred marker deletion under flock contention")
	}

	// Verify entry is retained with inFlight=false and deleteStartMarker=true while flock is held.
	svc.mu.RLock()
	rel, exists := svc.pendingWakeReleases[batch.Primary.ID]
	svc.mu.RUnlock()
	if !exists || !rel.deleteStartMarker {
		t.Fatalf("P1-2 VIOLATION: expected deferred marker-delete entry retained, exists=%v rel=%+v", exists, rel)
	}

	// Release flock: scheduled backoff retry must delete the matching marker, release the claim,
	// and dispatch WakeBot exactly once.
	releaseFlock()
	select {
	case <-wakeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("P1-2 VIOLATION: wake did not recover after flock contention cleared")
	}

	var status string
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, batch.Primary.ID).Scan(&status)
		if status == "done" {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if status != "done" || wakes.Load() != 1 {
		t.Fatalf("P1-2 VIOLATION: expected status=done and wakes=1, got status=%q wakes=%d", status, wakes.Load())
	}
}

// P1-3: Distinguish cancellation-only failures from marker-write errors and preserve
// unsafe/conflict errors as terminal fail-closed outcomes even when epoch cancellation occurs.
func TestR15_P1_2_StartMarkerWriteErrorVsCancelAndConflictFailClosed(t *testing.T) {
	t.Run("post_rename_dirsync_error_with_stale_cancel_recovers_via_matching_delete", func(t *testing.T) {
		ctx := context.Background()
		var wakes atomic.Int32
		wakeDone := make(chan struct{}, 2)
		driver := &whiteboxWakeDriver{
			fn: func(_ context.Context, _ BotWakeRequest) (BotWakeResult, error) {
				wakes.Add(1)
				select {
				case wakeDone <- struct{}{}:
				default:
				}
				p := PhaseWorking
				return BotWakeResult{Phase: &p}, nil
			},
		}

		db, store, svc, _, _, bot, ch := openWhiteboxIMEnv(t, 100*time.Millisecond, driver)
		_ = seedCompanyWakeIntent(t, store, svc, ch, bot, "msg_p13_sync")

		// Inject a one-shot dir-sync failure AFTER root.Rename has already published
		// <intentID>.dispatching, while concurrently firing an aborted Unenroll that cancels
		// companyEpochCtx (setting startCause = ErrStaleEnrollment).
		var syncCalls atomic.Int32
		unenrollDone := make(chan struct{})
		store.wakeAcks.mu.Lock()
		store.wakeAcks.syncDirFn = func(root *os.Root) error {
			if syncCalls.Add(1) == 1 {
				go func() {
					_, _ = svc.Unenroll(ctx, true)
					close(unenrollDone)
				}()
				// Wait briefly until Unenroll cancels remoteEpochCtx so startCause becomes ErrStaleEnrollment.
				for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); {
					svc.mu.RLock()
					unenrolling := svc.unenrolling
					svc.mu.RUnlock()
					if unenrolling {
						break
					}
					time.Sleep(1 * time.Millisecond)
				}
				return errors.New("simulated post-rename dir sync EIO")
			}
			return syncConfinedRootDir(root)
		}
		store.wakeAcks.mu.Unlock()

		svc.drainBotFIFO(ctx, bot.ID)
		<-unenrollDone

		select {
		case <-wakeDone:
		case <-time.After(2 * time.Second):
			t.Fatal("P1-3 VIOLATION: partially persisted start marker was not cleaned up and wake never dispatched")
		}

		var status string
		for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents LIMIT 1`).Scan(&status)
			if status == "done" {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if status != "done" || wakes.Load() != 1 {
			t.Fatalf("P1-3 VIOLATION: expected status=done and wakes=1, got status=%q wakes=%d", status, wakes.Load())
		}
	})

	t.Run("conflict_and_unsafe_marker_errors_stay_terminal_fail_closed_under_stale_cancel", func(t *testing.T) {
		for _, tc := range []struct {
			name       string
			setup      func(t *testing.T, ackDir, intentID string)
			wantStatus string
		}{
			{
				name: "conflicting_dispatch_marker",
				setup: func(t *testing.T, ackDir, intentID string) {
					if err := os.MkdirAll(ackDir, 0o700); err != nil {
						t.Fatalf("mkdir: %v", err)
					}
					raw, _ := json.Marshal(wakeDispatchStartMarker{
						IntentID:   intentID,
						Attempt:    1,
						LeaseOwner: "other_host:99",
					})
					if err := os.WriteFile(filepath.Join(ackDir, intentID+".dispatching"), raw, 0o600); err != nil {
						t.Fatalf("write conflicting marker: %v", err)
					}
				},
				wantStatus: "ambiguous",
			},
			{
				name: "unsafe_symlink_marker",
				setup: func(t *testing.T, ackDir, intentID string) {
					if err := os.MkdirAll(ackDir, 0o700); err != nil {
						t.Fatalf("mkdir: %v", err)
					}
					outside := filepath.Join(filepath.Dir(ackDir), "outside.txt")
					_ = os.WriteFile(outside, []byte("{}"), 0o600)
					if err := os.Symlink(outside, filepath.Join(ackDir, intentID+".dispatching")); err != nil {
						t.Fatalf("symlink: %v", err)
					}
				},
				wantStatus: "failed",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				ctx := context.Background()
				var wakes atomic.Int32
				driver := &whiteboxWakeDriver{
					fn: func(_ context.Context, _ BotWakeRequest) (BotWakeResult, error) {
						wakes.Add(1)
						p := PhaseWorking
						return BotWakeResult{Phase: &p}, nil
					},
				}

				db, store, svc, _, ackDir, bot, ch := openWhiteboxIMEnv(t, 100*time.Millisecond, driver)
				wi := seedCompanyWakeIntent(t, store, svc, ch, bot, "msg_p13_"+tc.name)
				tc.setup(t, ackDir, wi.ID)

				now := time.Now().UTC()
				claimLease := svc.nextClaimLease()
				batch, err := store.ClaimNextCoalescedWakeBatchFiltered(ctx, bot.ID, claimLease, false, now, now.Add(-5*time.Minute))
				if err != nil || batch == nil {
					t.Fatalf("claim: batch=%+v err=%v", batch, err)
				}

				// Trigger an aborted Unenroll right after RecordStartCtx acquires the ledger flock
				// so companyEpochCtx cancels (setting startCause = ErrStaleEnrollment and
				// s.unenrolling = true) BEFORE RecordStartCtx reads the conflicting/unsafe marker.
				var hookOnce atomic.Int32
				unenrollDone := make(chan struct{})
				store.wakeAcks.mu.Lock()
				store.wakeAcks.afterStartFlockFn = func() {
					if hookOnce.Add(1) != 1 {
						return
					}
					go func() {
						_, _ = svc.Unenroll(ctx, true)
						close(unenrollDone)
					}()
					for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); {
						svc.mu.RLock()
						unenrolling := svc.unenrolling
						svc.mu.RUnlock()
						if unenrolling {
							break
						}
						time.Sleep(1 * time.Millisecond)
					}
				}
				store.wakeAcks.mu.Unlock()

				_ = svc.executeClaimedWakeBatch(ctx, *batch, claimLease)
				<-unenrollDone

				var status string
				_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, wi.ID).Scan(&status)
				if status != tc.wantStatus {
					t.Fatalf("P1-3 VIOLATION (%s): expected terminal status=%q, got %q", tc.name, tc.wantStatus, status)
				}
				if wakes.Load() != 0 {
					t.Fatalf("P1-3 VIOLATION (%s): expected 0 wakes, got %d", tc.name, wakes.Load())
				}
				svc.mu.RLock()
				_, deferred := svc.pendingWakeReleases[wi.ID]
				svc.mu.RUnlock()
				if deferred {
					t.Fatalf("P1-3 VIOLATION (%s): terminal unsafe/conflict error must not enqueue deferred release", tc.name)
				}
			})
		}
	})
}
