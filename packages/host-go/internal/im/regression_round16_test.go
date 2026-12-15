package im_test

import (
	"bytes"
	"context"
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
)

// R16-P1-1: Persistent SQLite pre-dispatch read failure (e.g., GetMessage failing) MUST release
// the claim, break out of the current drain cycle immediately (not block SendMessage), and retry
// with bounded exponential backoff instead of hot-spinning 100+ times in 200ms!
func TestR16_P1_1_PersistentPreDispatchReadFaultBacksOffWithoutHotSpin(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p11.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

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

	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		BotWake:            driver,
		WakePersistTimeout: 50 * time.Millisecond,
		CloseTimeout:       200 * time.Millisecond,
	})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "bot-r16-11", "botr1611", "Bot 16-11")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-11", MemberIDs: []string{bot.ID}})

	// Count how many times im_wake_intents transitions to 'claimed' via a lightweight audit table!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TABLE test_claim_audit (id INTEGER PRIMARY KEY AUTOINCREMENT);
		CREATE TRIGGER audit_wake_claim AFTER UPDATE OF status ON im_wake_intents
		WHEN NEW.status = 'claimed'
		BEGIN
			INSERT INTO test_claim_audit(id) VALUES(NULL);
		END;
	`); err != nil {
		t.Fatalf("create audit trigger: %v", err)
	}

	// Inject persistent GetMessage read failure right after CommitMessageBatch by renaming
	// im_message_meta in the im:message hook (before drainWakeIntentsForBots runs!).
	var faultOnce sync.Once
	var armFault atomic.Bool
	hub := &hookWSBroadcaster{
		onEmit: func(event string) {
			if armFault.Load() && event == "im:message" {
				faultOnce.Do(func() {
					_, _ = db.Writer().ExecContext(context.Background(), `ALTER TABLE im_message_meta RENAME TO im_message_meta_bak`)
				})
			}
		},
	}
	svc2, _ := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		WSHub:              hub,
		BotWake:            driver,
		WakePersistTimeout: 50 * time.Millisecond,
		CloseTimeout:       200 * time.Millisecond,
	})
	defer svc2.Close()

	armFault.Store(true)
	sendStart := time.Now()
	if _, err := svc2.SendMessage(ctx, ch.ID, im.SendInput{
		Body: "@botr1611 persistent fault", ClientMsgID: "cmsg_r16_11", Mentions: []string{bot.ID},
	}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	sendElapsed := time.Since(sendStart)
	if sendElapsed > 150*time.Millisecond {
		t.Fatalf("R16-P1-1 VIOLATION: SendMessage blocked %v on persistent pre-dispatch read fault!", sendElapsed)
	}

	// Let persistent fault remain active for 200ms and verify bounded backoff (<= 6 claims, NOT 115-196!).
	time.Sleep(200 * time.Millisecond)
	var claimCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM test_claim_audit`).Scan(&claimCount)
	if claimCount > 8 {
		t.Fatalf("R16-P1-1 VIOLATION: hot-spin detected during 200ms persistent read fault (%d claims, want <= 8)!", claimCount)
	}
	if wakes.Load() != 0 {
		t.Fatalf("expected 0 wakes during persistent read fault, got %d", wakes.Load())
	}

	// Clear the persistent fault -> bounded backoff retry MUST recover and dispatch the wake ONCE!
	if _, err := db.Writer().ExecContext(ctx, `ALTER TABLE im_message_meta_bak RENAME TO im_message_meta`); err != nil {
		t.Fatalf("restore im_message_meta: %v", err)
	}
	select {
	case <-wakeDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("R16-P1-1 VIOLATION: wake did not recover after persistent read fault cleared")
	}
	if wakes.Load() != 1 {
		t.Fatalf("expected exactly 1 wake after recovery, got %d", wakes.Load())
	}
}

// R16-P1-2: When an early terminal CompleteWakeIntent("failed") (e.g., inactive bot) times out
// under SQLite writer contention, subsequent drains / backoff recovery MUST cleanly converge
// the intent to 'failed' rather than stranding it in 'claimed'!
func TestR16_P1_2_TimedOutEarlyFailedCompletionRecoversCleanly(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p12.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		WakePersistTimeout: 35 * time.Millisecond,
		CloseTimeout:       200 * time.Millisecond,
	})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "bot-r16-12", "botr1612", "Bot 16-12")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-12", MemberIDs: []string{bot.ID}})

	batch, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r16_12", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r16_12", Body: "@botr1612 inactive", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	if err != nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed: %v", err)
	}
	intentID := batch.WakeIntents[0].ID

	// Disable the bot so executeClaimedWakeIntent takes the early terminal "failed" path!
	if _, err := db.Writer().ExecContext(ctx, `UPDATE im_members SET status = 'disabled' WHERE id = ?`, bot.ID); err != nil {
		t.Fatalf("disable bot: %v", err)
	}

	// Inject a failure on UPDATE im_wake_intents SET status = 'failed' via SQLite trigger
	// to simulate early terminal completion failing/timing out under SQLite writer contention.
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_early_complete BEFORE UPDATE OF status ON im_wake_intents
		WHEN NEW.status = 'failed'
		BEGIN
			SELECT RAISE(ABORT, 'injected_complete_timeout');
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	svc.Start(ctx)
	// Wait for claim + failed early completion attempt to register deferred completion.
	time.Sleep(80 * time.Millisecond)

	var stDuring string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&stDuring)
	if stDuring != "claimed" {
		t.Fatalf("expected status='claimed' while completion trigger blocks, got %q", stDuring)
	}

	// Remove fault trigger -> deferred completion MUST converge intent from 'claimed' -> 'failed'!
	if _, err := db.Writer().ExecContext(ctx, `DROP TRIGGER fail_early_complete`); err != nil {
		t.Fatalf("drop trigger: %v", err)
	}

	var stAfter string
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&stAfter)
		if stAfter == "failed" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if stAfter != "failed" {
		t.Fatalf("R16-P1-2 VIOLATION: early terminal completion stayed stranded in %q (want 'failed')!", stAfter)
	}
}

// R16-P1-3: An unrelated unsafe symlink in ackDir during deferred-release recovery MUST fail
// closed (0 wakes) WITHOUT coercing the error to hasArtifact=true, err=nil or discarding the
// deferred-release entry; once the unrelated symlink is removed, recovery MUST dispatch ONCE!
func TestR16_P1_3_UnrelatedUnsafeSymlinkRetainsDeferredReleaseAndRecoversAfterRemoval(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "r16-p13.db")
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
				DeviceID: "dev_r16_13", MemberID: "mem_r16_13",
				Member: im.WireMember{ID: "mem_r16_13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r16_13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "mem_bot_r16_13", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "botr1613", DisplayName: "Bot 16-13"},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			delOnce.Do(func() { close(inDelete) })
			<-releaseDelete
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"503"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r16-13"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_r16_13_r", Kind: im.ConversationKindChannel, Name: &chName},
			})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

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

	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:              store,
		KeyStore:           im.NewMemoryKeyStore(),
		BotWake:            driver,
		WakePersistTimeout: 40 * time.Millisecond,
		CloseTimeout:       200 * time.Millisecond,
	})
	defer svc.Close()

	_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16-13", DeviceLabel: "Mac"})
	bot, _ := svc.RegisterLocalBot(ctx, "bot-r16-13", "botr1613", "Bot 16-13")
	_, _ = svc.PublishBots(ctx, []string{"bot-r16-13"}, true)
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-13", MemberIDs: []string{bot.ID}})

	releaseFlock := startCrossProcessFlock(t, ackDir)
	sendDone := make(chan struct{})
	go func() {
		_, _ = svc.SendMessage(ctx, ch.ID, im.SendInput{
			Body: "@botr1613 symlink recovery", ClientMsgID: "cmsg_r16_13", Mentions: []string{bot.ID},
		})
		close(sendDone)
	}()

	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		var c int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'claimed'`).Scan(&c)
		if c == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	releaseWriter := reserveSQLiteWriter(t, db.Writer())
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()
	<-inDelete
	<-sendDone

	// Plant an UNRELATED unsafe symlink in ackDir before aborted unenroll restores workers!
	outside := filepath.Join(tmp, "outside.json")
	_ = os.WriteFile(outside, []byte("{}"), 0o600)
	symlinkPath := filepath.Join(ackDir, "unrelated_link.json")
	if err := os.Symlink(outside, symlinkPath); err != nil {
		releaseWriter()
		releaseFlock()
		close(releaseDelete)
		t.Fatalf("symlink: %v", err)
	}

	releaseWriter()
	releaseFlock()
	close(releaseDelete)
	<-unenrollDone
	time.Sleep(120 * time.Millisecond)

	// While unsafe symlink is present, dispatch MUST be blocked fail-closed!
	if wakes.Load() != 0 {
		t.Fatalf("R16-P1-3 VIOLATION: dispatched %d wakes while unsafe symlink existed!", wakes.Load())
	}

	// Remove unrelated symlink and trigger drain -> deferred entry MUST still be retained and dispatch ONCE!
	if err := os.Remove(symlinkPath); err != nil {
		t.Fatalf("remove symlink: %v", err)
	}
	svc.Start(ctx)
	select {
	case <-wakeDone:
	case <-time.After(3 * time.Second):
		var st string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents LIMIT 1`).Scan(&st)
		t.Fatalf("R16-P1-3 VIOLATION: deferred release entry was discarded on unrelated symlink! status=%q wakes=%d", st, wakes.Load())
	}
	if wakes.Load() != 1 {
		t.Fatalf("expected 1 wake after symlink removal, got %d", wakes.Load())
	}
}

// R16-P1-4: ResolveRemoteIDStrict MUST distinguish SQLite read errors from sql.ErrNoRows;
// on lookup failure, outbox MUST fail closed (0 HTTP requests sent, item remains pending,
// error returned from FlushOutbox)!
func TestR16_P1_4_ResolveRemoteIDDBErrorFailsClosedWithoutWrongRemotePOST(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p14.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	var msgPaths []string
	var pathsMu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r16_14", MemberID: "mem_r16_14",
				Member: im.WireMember{ID: "mem_r16_14", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r16_14", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r16-14"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "actual_remote_conv", Kind: im.ConversationKindChannel, Name: &chName},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			pathsMu.Lock()
			msgPaths = append(msgPaths, r.URL.Path)
			pathsMu.Unlock()
			if r.URL.Path != "/v1/conversations/actual_remote_conv/messages" {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":{"code":"CONVERSATION_NOT_FOUND","message":"404"}}`))
				return
			}
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"message": im.WireMessage{
					ID: "msg_r16_14_remote", ConversationID: "actual_remote_conv",
					SenderMemberID: "mem_r16_14", SenderDeviceID: "dev_r16_14",
					ClientMsgID: "cmsg_r16_14", Body: "hello", CreatedAt: im.NowTimestamp(),
				},
			})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	defer svc.Close()
	_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16-14", DeviceLabel: "Mac"})
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-14"})
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox channel: %v", err)
	}
	sent, _ := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "hello", ClientMsgID: "cmsg_r16_14"})

	// Inject SQLite read failure on im_id_map lookup!
	if _, err := db.Writer().ExecContext(ctx, `ALTER TABLE im_id_map RENAME TO im_id_map_bak`); err != nil {
		t.Fatalf("rename im_id_map: %v", err)
	}

	_, flushErr := svc.FlushOutbox(ctx)
	if flushErr == nil {
		t.Fatalf("R16-P1-4 VIOLATION: FlushOutbox succeeded despite im_id_map SQLite read error!")
	}
	pathsMu.Lock()
	gotPaths := append([]string(nil), msgPaths...)
	pathsMu.Unlock()
	if len(gotPaths) != 0 {
		t.Fatalf("R16-P1-4 VIOLATION: transmitted HTTP POST to %v despite ResolveRemoteID DB error!", gotPaths)
	}
	var obStatus, msgSync string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_outbox LIMIT 1`).Scan(&obStatus)
	_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state FROM im_messages WHERE id = ?`, sent.Message.ID).Scan(&msgSync)
	if obStatus != "pending" || msgSync != "pending_sync" {
		t.Fatalf("R16-P1-4 VIOLATION: expected pending/pending_sync, got outbox=%q msg=%q", obStatus, msgSync)
	}

	// Restore im_id_map and verify subsequent FlushOutbox transmits to actual_remote_conv cleanly!
	if _, err := db.Writer().ExecContext(ctx, `ALTER TABLE im_id_map_bak RENAME TO im_id_map`); err != nil {
		t.Fatalf("restore im_id_map: %v", err)
	}
	res, err := svc.FlushOutbox(ctx)
	if err != nil || res.Flushed != 1 || res.Remaining != 0 {
		t.Fatalf("FlushOutbox after restore failed: res=%+v err=%v", res, err)
	}
}

// R16-P1-5: Malformed HTTP 201 conversation or DM responses ({}) MUST be rejected as protocol
// errors WITHOUT marking the conversation synced or deleting the outbox item!
func TestR16_P1_5_Malformed201ConversationAndDMResponsesRejected(t *testing.T) {
	ctx := context.Background()

	t.Run("channel_201_empty_json_rejected", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r16-p15-ch.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r16_15c", MemberID: "mem_r16_15c",
					Member: im.WireMember{ID: "mem_r16_15c", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{{ID: "mem_r16_15c", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
				writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte(`{}`))
			default:
				writeTestJSON(w, http.StatusOK, map[string]any{})
			}
		}))
		defer srv.Close()

		svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
		defer svc.Close()
		_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16-15c", DeviceLabel: "Mac"})
		ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-15c"})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}

		res, ferr := svc.FlushOutbox(ctx)
		if ferr == nil {
			t.Fatalf("R16-P1-5 VIOLATION: FlushOutbox accepted HTTP 201 {} for channel creation! res=%+v", res)
		}
		if res.Flushed != 0 || res.Remaining != 1 {
			t.Fatalf("R16-P1-5 VIOLATION: expected Flushed=0 Remaining=1, got %+v", res)
		}
		var syncState, remoteID string
		_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state, COALESCE(remote_id, '') FROM im_conversations WHERE id = ?`, ch.ID).Scan(&syncState, &remoteID)
		if syncState == "synced" || remoteID != "" {
			t.Fatalf("R16-P1-5 VIOLATION: channel marked sync_state=%q remote_id=%q on {} response!", syncState, remoteID)
		}
	})

	t.Run("dm_201_empty_json_rejected", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r16-p15-dm.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_r16_15d", MemberID: "mem_r16_15d",
					Member: im.WireMember{ID: "mem_r16_15d", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{
						{ID: "mem_r16_15d", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
						{ID: "mem_peer_15d", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "peer15d", DisplayName: "Peer"},
					},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
				writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/dms":
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte(`{}`))
			default:
				writeTestJSON(w, http.StatusOK, map[string]any{})
			}
		}))
		defer srv.Close()

		svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
		defer svc.Close()
		_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16-15d", DeviceLabel: "Mac"})
		dm, err := svc.OpenDM(ctx, "mem_peer_15d")
		if err != nil {
			t.Fatalf("OpenDM: %v", err)
		}

		res, ferr := svc.FlushOutbox(ctx)
		if ferr == nil {
			t.Fatalf("R16-P1-5 VIOLATION: FlushOutbox accepted HTTP 201 {} for DM creation! res=%+v", res)
		}
		if res.Flushed != 0 || res.Remaining != 1 {
			t.Fatalf("R16-P1-5 VIOLATION: expected Flushed=0 Remaining=1, got %+v", res)
		}
		var syncState, remoteID string
		_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state, COALESCE(remote_id, '') FROM im_conversations WHERE id = ?`, dm.ID).Scan(&syncState, &remoteID)
		if syncState == "synced" || remoteID != "" {
			t.Fatalf("R16-P1-5 VIOLATION: DM marked sync_state=%q remote_id=%q on {} response!", syncState, remoteID)
		}
	})
}

// R16-P1-6: SQLite failure persisting auth_failed after 401 AUTH_DEVICE_REVOKED MUST be
// propagated, MUST NOT flip in-memory status or emit im:status WS frame, and MUST keep
// remote transmission fail-closed!
func TestR16_P1_6_AuthFailedSQLiteFailureSuppressesWSStatusAndPropagatesError(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p16.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	var postCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r16_16", MemberID: "mem_r16_16",
				Member: im.WireMember{ID: "mem_r16_16", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r16_16", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r16-16"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_r16_16_r", Kind: im.ConversationKindChannel, Name: &chName},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			postCalls.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"AUTH_DEVICE_REVOKED","message":"device revoked"}}`))
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	hub := &captureWSBroadcaster{}
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore(), WSHub: hub})
	defer svc.Close()

	_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16-16", DeviceLabel: "Mac"})
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-16"})
	_, _ = svc.FlushOutbox(ctx)
	_, _ = svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "trigger 401", ClientMsgID: "cmsg_r16_16"})

	// Inject SQLite failure when persisting connection_state = 'auth_failed'!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_auth_state_persist BEFORE UPDATE OF connection_state ON im_accounts
		WHEN NEW.connection_state = 'auth_failed'
		BEGIN
			SELECT RAISE(ABORT, 'injected_auth_persist_fail');
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	wsBefore := len(hub.snapshot())
	_, flushErr := svc.FlushOutbox(ctx)
	if flushErr == nil || !strings.Contains(flushErr.Error(), "injected_auth_persist_fail") {
		t.Fatalf("R16-P1-6 VIOLATION: expected SQLite persistence error propagated, got %v", flushErr)
	}

	// Verify ZERO im:status WS frames were emitted!
	for _, ev := range hub.snapshot()[wsBefore:] {
		if ev.Type == "im:status" {
			t.Fatalf("R16-P1-6 VIOLATION: published im:status WS frame despite failed SQLite persistence!")
		}
	}

	// Verify SQLite and in-memory Status did NOT diverge into unpersisted auth_failed!
	var dbState string
	_ = db.Reader().QueryRowContext(ctx, `SELECT connection_state FROM im_accounts LIMIT 1`).Scan(&dbState)
	if dbState == string(im.ConnAuthFailed) {
		t.Fatalf("expected DB state unchanged, got %q", dbState)
	}
	st, err := svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.ConnectionState == im.ConnAuthFailed {
		t.Fatalf("R16-P1-6 VIOLATION: in-memory ConnectionState flipped to auth_failed while SQLite remained %q!", dbState)
	}

	// Verify remote transmission remains blocked fail-closed (second FlushOutbox issues 0 HTTP calls)!
	_, err2 := svc.FlushOutbox(ctx)
	if err2 == nil {
		t.Fatalf("R16-P1-6 VIOLATION: second FlushOutbox succeeded despite fail-closed auth block!")
	}
	if postCalls.Load() != 1 {
		t.Fatalf("R16-P1-6 VIOLATION: issued %d HTTP POSTs after 401 AUTH_DEVICE_REVOKED (want 1)!", postCalls.Load())
	}
}

// R16-P2-1: Empty expected lease owner MUST be rejected unconditionally by all lease-guarded
// CAS methods (ReleaseClaimedWakeIntentIfNoArtifactCtx, ReleaseClaimedWakeIntentToPending,
// CompleteClaimedWakeIntentForLease)!
func TestR16_P2_1_EmptyExpectedLeaseRejectedByReleaseCAS(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p21.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "bot-r16-21", "botr1621", "Bot 16-21")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-21", MemberIDs: []string{bot.ID}})
	batch, _ := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r16_21", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r16_21", Body: "@botr1621 lease", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	intentID := batch.WakeIntents[0].ID
	if _, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "svc_owner:1", time.Now().UTC()); err != nil {
		t.Fatalf("claim: %v", err)
	}

	if _, err := store.ReleaseClaimedWakeIntentIfNoArtifactCtx(ctx, intentID, 1, ""); err == nil {
		t.Fatalf("R16-P2-1 VIOLATION: ReleaseClaimedWakeIntentIfNoArtifactCtx accepted empty lease!")
	}
	if err := store.ReleaseClaimedWakeIntentToPending(ctx, intentID, 1, "   "); err == nil {
		t.Fatalf("R16-P2-1 VIOLATION: ReleaseClaimedWakeIntentToPending accepted blank lease!")
	}
	if err := store.CompleteClaimedWakeIntentForLease(ctx, intentID, 1, "", "failed"); err == nil {
		t.Fatalf("R16-P2-1 VIOLATION: CompleteClaimedWakeIntentForLease accepted empty lease!")
	}

	var st, lease string
	_ = db.Reader().QueryRowContext(ctx, `
		SELECT w.status, st.lease_owner
		FROM im_wake_intents w JOIN im_wake_intent_state st ON st.intent_id = w.id
		WHERE w.id = ?
	`, intentID).Scan(&st, &lease)
	if st != "claimed" || lease != "svc_owner:1" {
		t.Fatalf("R16-P2-1 VIOLATION: active claim modified by empty-lease call! status=%q lease=%q", st, lease)
	}
}

// R16-P2-2: Outbox count-query errors MUST propagate instead of returning {Remaining:0}, nil!
func TestR16_P2_2_OutboxCountQueryFailurePropagated(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p22.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r16_22", MemberID: "mem_r16_22",
				Member: im.WireMember{ID: "mem_r16_22", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r16_22", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	defer svc.Close()
	_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16-22", DeviceLabel: "Mac"})
	_, _ = svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-22"})
	// Disconnect pauses the outbox so FlushOutbox hits w.counts(runCtx, 0) directly!
	_, _ = svc.Disconnect(ctx)

	// Deny outbox count reads by renaming im_outbox!
	if _, err := db.Writer().ExecContext(ctx, `ALTER TABLE im_outbox RENAME TO im_outbox_bak`); err != nil {
		t.Fatalf("rename im_outbox: %v", err)
	}
	defer func() {
		_, _ = db.Writer().ExecContext(context.Background(), `ALTER TABLE im_outbox_bak RENAME TO im_outbox`)
	}()

	res, err := svc.FlushOutbox(ctx)
	if err == nil {
		t.Fatalf("R16-P2-2 VIOLATION: FlushOutbox masked count-query failure as %+v, nil!", res)
	}
}

// R16-P2-3: A RAISE(IGNORE) trigger blocking outbox DELETE MUST cause RowsAffected()==1 check
// to fail with ErrOutboxIntegrity, roll back message reconciliation, and return Flushed=0!
func TestR16_P2_3_RaiseIgnoreBlockingOutboxDeleteFailsAndRollsBack(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r16-p23.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r16_23", MemberID: "mem_r16_23",
				Member: im.WireMember{ID: "mem_r16_23", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r16_23", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r16-23"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_r16_23_r", Kind: im.ConversationKindChannel, Name: &chName},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"message": im.WireMessage{
					ID: "msg_r16_23_r", ConversationID: "conv_r16_23_r",
					SenderMemberID: "mem_r16_23", SenderDeviceID: "dev_r16_23",
					ClientMsgID: "cmsg_r16_23", Body: "raise ignore", CreatedAt: im.NowTimestamp(),
				},
			})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	defer svc.Close()
	_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16-23", DeviceLabel: "Mac"})
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-23"})
	_, _ = svc.FlushOutbox(ctx)
	sent, _ := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "raise ignore", ClientMsgID: "cmsg_r16_23"})

	// Block outbox DELETE silently via RAISE(IGNORE)!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_outbox_delete BEFORE DELETE ON im_outbox
		BEGIN
			SELECT RAISE(IGNORE);
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	res, err := svc.FlushOutbox(ctx)
	if !errors.Is(err, im.ErrOutboxIntegrity) {
		t.Fatalf("R16-P2-3 VIOLATION: RAISE(IGNORE) on outbox DELETE returned err=%v (want ErrOutboxIntegrity), res=%+v", err, res)
	}
	if res.Flushed != 0 || res.Remaining != 1 {
		t.Fatalf("R16-P2-3 VIOLATION: expected Flushed=0 Remaining=1, got %+v", res)
	}
	var msgSync string
	_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state FROM im_messages WHERE id = ?`, sent.Message.ID).Scan(&msgSync)
	if msgSync == "synced" {
		t.Fatalf("R16-P2-3 VIOLATION: message became 'synced' despite outbox DELETE RAISE(IGNORE) rollback!")
	}
}

// R16-P2-4: Stalling post-commit visibility reads past CloseTimeout and releasing them after
// Service.Close() returns MUST emit ZERO late im:message or im:changed WS frames!
func TestR16_P2_4_StalledPostCommitVisibilityReadEmitsZeroWSFramesAfterClose(t *testing.T) {
	ctx := context.Background()

	for _, statusCode := range []int{http.StatusCreated, http.StatusBadRequest} {
		name := "http_201"
		if statusCode == http.StatusBadRequest {
			name = "http_400"
		}
		t.Run(name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r16-p24-"+name+".db")
			db := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db.Close() }()
			db.Reader().SetMaxOpenConns(1)
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

			readerReserved := make(chan struct{})
			var releaseReader func()
			var rOnce sync.Once

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
					writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
						DeviceID: "dev_r16_24", MemberID: "mem_r16_24",
						Member: im.WireMember{ID: "mem_r16_24", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
					})
				case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
					writeTestJSON(w, http.StatusOK, map[string]any{
						"members": []im.WireMember{{ID: "mem_r16_24", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
					})
				case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
					writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
				case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
					chName := "r16-24"
					writeTestJSON(w, http.StatusCreated, map[string]any{
						"conversation": im.WireConversation{ID: "conv_r16_24_r", Kind: im.ConversationKindChannel, Name: &chName},
					})
				case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
					// Reserve the sole reader connection AFTER ResolveRemoteIDStrict already ran
					// and BEFORE the post-commit visibility read runs!
					rOnce.Do(func() {
						rConn, err := db.Reader().Conn(context.Background())
						if err == nil {
							var uOnce sync.Once
							releaseReader = func() { uOnce.Do(func() { _ = rConn.Close() }) }
							t.Cleanup(releaseReader)
						}
						close(readerReserved)
					})
					if statusCode == http.StatusBadRequest {
						w.WriteHeader(http.StatusBadRequest)
						_, _ = w.Write([]byte(`{"error":{"code":"INVALID_ARGUMENT","message":"400"}}`))
						return
					}
					writeTestJSON(w, http.StatusCreated, map[string]any{
						"message": im.WireMessage{
							ID: "msg_r16_24_r", ConversationID: "conv_r16_24_r",
							SenderMemberID: "mem_r16_24", SenderDeviceID: "dev_r16_24",
							ClientMsgID: "cmsg_r16_24", Body: "stalled vis", CreatedAt: im.NowTimestamp(),
						},
					})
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
			_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c16-24", DeviceLabel: "Mac"})
			ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-24"})
			_, _ = svc.FlushOutbox(ctx)
			_, _ = svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "stalled vis", ClientMsgID: "cmsg_r16_24"})

			flushDone := make(chan struct{})
			go func() {
				_, _ = svc.FlushOutbox(ctx)
				close(flushDone)
			}()

			<-readerReserved
			// Give outbox time to commit SQLite tx and enter post-commit visibility read on blocked reader.
			time.Sleep(35 * time.Millisecond)

			svc.Close()
			wsAtClose := len(hub.snapshot())

			// Release stalled reader AFTER Close() returned -> ZERO late WS frames may be emitted!
			if releaseReader != nil {
				releaseReader()
			}
			select {
			case <-flushDone:
			case <-time.After(3 * time.Second):
				t.Fatalf("FlushOutbox did not exit")
			}
			time.Sleep(50 * time.Millisecond)

			if gotWS := len(hub.snapshot()); gotWS != wsAtClose {
				t.Fatalf("R16-P2-4 VIOLATION (%s): emitted %d late WS frames AFTER Close()!", name, gotWS-wsAtClose)
			}
		})
	}
}

// R16-P2-5: Non-canonical RFC3339 timestamps (single-digit hour, comma fractional separator,
// +24:00, +00:60, lowercase t/z, trailing dot) MUST be rejected during wake-ack recovery
// without marking the intent 'done' or deleting its ack!
func TestR16_P2_5_NonCanonicalTimestampsRejectedInWakeAckRecovery(t *testing.T) {
	ctx := context.Background()
	validTS := "2026-01-01T10:00:00.123Z"

	badTimestamps := []struct {
		name string
		ts   string
	}{
		{"single_digit_hour", "2026-01-01T9:00:00Z"},
		{"comma_fraction", "2026-01-01T10:00:00,123Z"},
		{"offset_plus_24_00", "2026-01-01T10:00:00+24:00"},
		{"offset_plus_00_60", "2026-01-01T10:00:00+00:60"},
		{"offset_minus_24_00", "2026-01-01T10:00:00-24:00"},
		{"lowercase_t_z", "2026-01-01t10:00:00z"},
		{"trailing_dot", "2026-01-01T10:00:00.Z"},
	}

	for _, tc := range badTimestamps {
		t.Run("bad_receipt_ts_"+tc.name, func(t *testing.T) {
			if _, err := im.ParseTimestamp(tc.ts); err == nil {
				t.Fatalf("R16-P2-5 VIOLATION: ParseTimestamp(%q) succeeded!", tc.ts)
			}

			dbPath := filepath.Join(t.TempDir(), "r16-p25-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"
			db := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db.Close() }()
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
			svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
			bot, _ := svc.RegisterLocalBot(ctx, "bot-r16-25", "botr1625", "Bot 16-25")
			ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-25", MemberIDs: []string{bot.ID}})
			batch, _ := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r16_25", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r16_25", Body: "@botr1625 ts", Mentions: []string{bot.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
			})
			intentID := batch.WakeIntents[0].ID
			_, _ = store.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_r16_25", time.Now().UTC())
			svc.Close()

			_ = os.MkdirAll(ackDir, 0o700)
			raw := []byte(`{"intent_id":"` + intentID + `","conversation_id":"` + ch.ID + `","message_id":"msg_r16_25","bot_member_id":"` + bot.ID + `","attempt":1,"lease_owner":"lease_r16_25","status":"done","dispatched":true,"dispatched_at":"` + validTS + `","receipt":{"message_id":"msg_r16_25","bot_member_id":"` + bot.ID + `","phase":"working","dispatch":null,"queue_position":null,"updated_at":"` + tc.ts + `"},"meta":{"MessageID":"msg_r16_25","BotMemberID":"` + bot.ID + `","IsRemote":false,"HopCount":0}}`)
			ackPath := filepath.Join(ackDir, intentID+".json")
			_ = os.WriteFile(ackPath, raw, 0o600)

			reconciled, _ := store.ReconcileDurableWakeAcksForLease(ctx, "new_lease")
			if reconciled != 0 {
				t.Fatalf("R16-P2-5 VIOLATION (%s): non-canonical timestamp reconciled=%d (want 0)", tc.name, reconciled)
			}
			var st string
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
			if st != "ambiguous" {
				t.Fatalf("R16-P2-5 VIOLATION (%s): expected status='ambiguous', got %q", tc.name, st)
			}
			after, rerr := os.ReadFile(ackPath)
			if rerr != nil || !bytes.Equal(after, raw) {
				t.Fatalf("R16-P2-5 VIOLATION (%s): ack was deleted or modified! err=%v", tc.name, rerr)
			}
		})
	}

	// Control: valid canonical UTC and non-zero offset timestamps MUST still parse and reconcile cleanly!
	for _, goodTS := range []string{"2026-01-01T10:00:00.123Z", "2026-01-01T10:00:00+08:00"} {
		if _, err := im.ParseTimestamp(goodTS); err != nil {
			t.Fatalf("canonical timestamp %q rejected unexpectedly: %v", goodTS, err)
		}
	}
	// Verify JSON roundtrip of valid WakeDispatchAck reconciles cleanly.
	dbPath := filepath.Join(t.TempDir(), "r16-p25-good.db")
	ackDir := dbPath + ".im-wake-acks"
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	bot, _ := svc.RegisterLocalBot(ctx, "bot-r16-25g", "botr1625g", "Bot 16-25G")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r16-25g", MemberIDs: []string{bot.ID}})
	batch, _ := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r16_25g", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r16_25g", Body: "@botr1625g good", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	intentID := batch.WakeIntents[0].ID
	_, _ = store.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_r16_25g", time.Now().UTC())
	svc.Close()
	_ = os.MkdirAll(ackDir, 0o700)
	working := im.PhaseWorking
	rawGood, _ := json.Marshal(im.WakeDispatchAck{
		IntentID: intentID, ConversationID: ch.ID, MessageID: "msg_r16_25g", BotMemberID: bot.ID,
		Attempt: 1, LeaseOwner: "lease_r16_25g", Status: "done", Dispatched: true, DispatchedAt: validTS,
		Receipt: im.Receipt{MessageID: "msg_r16_25g", BotMemberID: bot.ID, Phase: &working, UpdatedAt: "2026-01-01T10:00:00+08:00"},
		Meta:    im.ReceiptMeta{MessageID: "msg_r16_25g", BotMemberID: bot.ID},
	})
	_ = os.WriteFile(filepath.Join(ackDir, intentID+".json"), rawGood, 0o600)
	reconciled, err := store.ReconcileDurableWakeAcksForLease(ctx, "new_lease")
	if err != nil || reconciled != 1 {
		t.Fatalf("canonical control expected reconciled=1 nil, got reconciled=%d err=%v", reconciled, err)
	}
}
