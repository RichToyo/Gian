package im_test

import (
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

// hookKeyStore wraps a KeyStore so tests can execute a deterministic hook during Delete()
// (used by TestR10_P1_2 to reserve SQLite's writer right after the clearing marker commits).
type hookKeyStore struct {
	inner    im.KeyStore
	onDelete func() error
}

func (h *hookKeyStore) Load() (im.IdentityKeyPair, error)  { return h.inner.Load() }
func (h *hookKeyStore) Save(pair im.IdentityKeyPair) error { return h.inner.Save(pair) }
func (h *hookKeyStore) Delete() error {
	if h.onDelete != nil {
		if err := h.onDelete(); err != nil {
			return err
		}
	}
	return h.inner.Delete()
}

// R10-P1-1 (Repro 1): Delivering a late attempt-1 ack when an attempt-2 .dispatching marker
// exists MUST NEVER delete the newer attempt-2 .dispatching marker; recovery MUST hold the
// intent as 'ambiguous' (NEVER requeued as 'pending') with 0 replays!
func TestR10_P1_1_LateAttempt1AckNeverDeletesAttempt2DispatchingMarker(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r10-p11-repro1.db")
	ackDir := dbPath + ".im-wake-acks"

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
	bot, _ := svc1.RegisterLocalBot(ctx, "bot-r10-1a", "botr101a", "Bot R10 1A")
	ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r10-1a", MemberIDs: []string{bot.ID}})

	batch, err := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r10_1a", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r10_1a", Body: "@botr101a test", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	if err != nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed batch: %v", err)
	}

	// Attempt 1 claimed and failed, attempt 2 requeued & claimed with attempt-2 .dispatching!
	c1, _ := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_att1", time.Now().UTC())
	off := im.DispatchOffline
	_, _, _, err = store1.FinalizeWakeIntentStrict(
		ctx, c1.ID, 1, "lease_att1", "", ch.ID, "failed", true, time.Now().UTC(),
		im.Receipt{MessageID: "msg_r10_1a", BotMemberID: bot.ID, Dispatch: &off},
		"att1 failed",
		im.ReceiptMeta{MessageID: "msg_r10_1a", BotMemberID: bot.ID},
	)
	if err != nil {
		t.Fatalf("finalize att1: %v", err)
	}
	if _, err := store1.RequeueWakeIntentForRetry(ctx, "msg_r10_1a", bot.ID, ch.ID, "bot-r10-1a", "", false, 0, time.Now().UTC()); err != nil {
		t.Fatalf("requeue: %v", err)
	}
	c2, err := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_att2", time.Now().UTC())
	if err != nil || c2 == nil || c2.Attempts != 2 {
		t.Fatalf("claim att2: %+v err=%v", c2, err)
	}
	if _, err := db1.Writer().ExecContext(ctx, `UPDATE im_wake_intent_state SET dispatched_at = NULL WHERE intent_id = ?`, c2.ID); err != nil {
		t.Fatalf("clear dispatched_at: %v", err)
	}
	if err := store1.RecordWakeDispatchStart(c2.ID, "", 2, "lease_att2"); err != nil {
		t.Fatalf("RecordWakeDispatchStart att2: %v", err)
	}

	// Now deliver a late attempt-1 acknowledgment! It MUST NOT remove attempt-2 .dispatching!
	if err := store1.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: c2.ID, ConversationID: ch.ID, MessageID: "msg_r10_1a", BotMemberID: bot.ID,
		Attempt: 1, LeaseOwner: "lease_att1", Status: "failed", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_r10_1a", BotMemberID: bot.ID, Dispatch: &off, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_r10_1a", BotMemberID: bot.ID},
	}); err != nil {
		t.Fatalf("late RecordWakeDispatchAck att1: %v", err)
	}

	if _, err := os.Stat(filepath.Join(ackDir, c2.ID+".dispatching")); err != nil {
		t.Fatalf("R10-P1-1 VIOLATION: late attempt-1 ack removed attempt-2 .dispatching marker: %v", err)
	}
	svc1.Close()
	_ = db1.Close()

	// Reopen DB: intent MUST become 'ambiguous', NEVER requeued to 'pending', 0 replays!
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
		t.Fatalf("R10-P1-1 VIOLATION: recovery replayed %d wakes after late attempt-1 ack!", wakes.Load())
	}
	var st string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, c2.ID).Scan(&st)
	if st != "ambiguous" {
		t.Fatalf("R10-P1-1 VIOLATION: expected status='ambiguous', got %q", st)
	}
}

// R10-P1-1 (Repro 2): Blocking reconciliation after Inspect() reads attempt-1 ack, replacing the
// file with attempt-2 ack, and releasing SQLite MUST NOT delete the attempt-2 replacement file;
// reopening DB MUST finalize attempt 2 cleanly with ZERO attempt-3 dispatches!
func TestR10_P1_1_ReconcileNeverDeletesNewerReplacementAckFile(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r10-p11-repro2.db")
	ackDir := dbPath + ".im-wake-acks"

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
	bot, _ := svc1.RegisterLocalBot(ctx, "bot-r10-1b", "botr101b", "Bot R10 1B")
	ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r10-1b", MemberIDs: []string{bot.ID}})

	batch, err := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID: "msg_r10_1b", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
			ClientMsgID: "cmsg_r10_1b", Body: "@botr101b replace race", Mentions: []string{bot.ID},
			SyncState: im.SyncStateLocalOnly,
		},
		IsHumanSender: true, EvaluateBotWakes: true,
		WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
	})
	if err != nil || len(batch.WakeIntents) != 1 {
		t.Fatalf("seed batch: %v", err)
	}

	// Attempt 1 failed, attempt 2 is now claimed (dispatched_at NULL).
	c1, _ := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_att1", time.Now().UTC())
	off := im.DispatchOffline
	_, _, _, _ = store1.FinalizeWakeIntentStrict(
		ctx, c1.ID, 1, "lease_att1", "", ch.ID, "failed", true, time.Now().UTC(),
		im.Receipt{MessageID: "msg_r10_1b", BotMemberID: bot.ID, Dispatch: &off},
		"att1 failed",
		im.ReceiptMeta{MessageID: "msg_r10_1b", BotMemberID: bot.ID},
	)
	_, _ = store1.RequeueWakeIntentForRetry(ctx, "msg_r10_1b", bot.ID, ch.ID, "bot-r10-1b", "", false, 0, time.Now().UTC())
	c2, err := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_att2", time.Now().UTC())
	if err != nil || c2 == nil || c2.Attempts != 2 {
		t.Fatalf("claim att2: %+v err=%v", c2, err)
	}
	if _, err := db1.Writer().ExecContext(ctx, `UPDATE im_wake_intent_state SET dispatched_at = NULL WHERE intent_id = ?`, c2.ID); err != nil {
		t.Fatalf("clear dispatched_at: %v", err)
	}

	// Place attempt-1 ack on disk first.
	if err := store1.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: c2.ID, ConversationID: ch.ID, MessageID: "msg_r10_1b", BotMemberID: bot.ID,
		Attempt: 1, LeaseOwner: "lease_att1", Status: "failed", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_r10_1b", BotMemberID: bot.ID, Dispatch: &off, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		Meta:         im.ReceiptMeta{MessageID: "msg_r10_1b", BotMemberID: bot.ID},
	}); err != nil {
		t.Fatalf("write att1 ack: %v", err)
	}

	// Reserve SQLite's writer so ReconcileDurableWakeAcks reads att1 via Inspect() and then blocks on SQLite!
	wconn, err := db1.Writer().Conn(ctx)
	if err != nil {
		t.Fatalf("Writer.Conn: %v", err)
	}
	if _, err := wconn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		_ = wconn.Close()
		t.Fatalf("BEGIN IMMEDIATE: %v", err)
	}

	recDone := make(chan error, 1)
	go func() {
		_, rerr := store1.ReconcileDurableWakeAcks(ctx)
		recDone <- rerr
	}()

	// Wait until Inspect() has read attempt-1 ack and reconciliation is waiting on SQLite writer.
	time.Sleep(60 * time.Millisecond)

	// Replace <id>.json on disk with the attempt-2 acknowledgment while attempt-1 reconciliation is blocked!
	working := im.PhaseWorking
	if err := store1.RecordWakeDispatchAck(im.WakeDispatchAck{
		IntentID: c2.ID, ConversationID: ch.ID, MessageID: "msg_r10_1b", BotMemberID: bot.ID,
		Attempt: 2, LeaseOwner: "lease_att2", Status: "done", Dispatched: true,
		DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
		Receipt:      im.Receipt{MessageID: "msg_r10_1b", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
		StatusDetail: "att2 succeeded",
		Meta:         im.ReceiptMeta{MessageID: "msg_r10_1b", BotMemberID: bot.ID},
	}); err != nil {
		_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
		_ = wconn.Close()
		t.Fatalf("write att2 ack: %v", err)
	}

	// Release SQLite writer so attempt-1 reconciliation finishes its Superseded branch.
	_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
	_ = wconn.Close()

	select {
	case rerr := <-recDone:
		if rerr != nil {
			t.Fatalf("ReconcileDurableWakeAcks: %v", rerr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("ReconcileDurableWakeAcks did not finish")
	}

	// Attempt-2 replacement ack MUST STILL EXIST on disk!
	rawAfter, err := os.ReadFile(filepath.Join(ackDir, c2.ID+".json"))
	if err != nil {
		t.Fatalf("R10-P1-1 VIOLATION: attempt-1 reconciliation deleted attempt-2 replacement ack: %v", err)
	}
	var persistedAck im.WakeDispatchAck
	if err := json.Unmarshal(rawAfter, &persistedAck); err != nil || persistedAck.Attempt != 2 {
		t.Fatalf("R10-P1-1 VIOLATION: expected attempt-2 ack intact, got %+v err=%v", persistedAck, err)
	}
	svc1.Close()
	_ = db1.Close()

	// Reopen DB: attempt-2 ack MUST finalize cleanly to 'done' with ZERO attempt-3 dispatches!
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
		t.Fatalf("R10-P1-1 VIOLATION: reopen dispatched attempt 3 (%d wakes)!", wakes.Load())
	}
	var st string
	_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, c2.ID).Scan(&st)
	if st != "done" {
		t.Fatalf("R10-P1-1 VIOLATION: expected attempt-2 ack to finalize to 'done', got %q", st)
	}
}

// R10-P1-2: Post-marker Unenroll blocked behind SQLite's writer during key deletion MUST abort
// cleanly with 409 IM_BUSY on Close(), producing ZERO post-close SQLite changes and ZERO
// post-close WS frames while retaining the clearing marker so next-start recovery finishes clearing!
func TestR10_P1_2_UnenrollPostMarkerBlockedOnWriterZeroWritesAndZeroWSFramesAfterClose(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r10-p12.db")
	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r10_p12", MemberID: "mem_r10_p12",
				Member: im.WireMember{ID: "mem_r10_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r10_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	hub := &captureWSBroadcaster{}
	baseKS := im.NewMemoryKeyStore()

	inDelete := make(chan struct{})
	releaseDelete := make(chan struct{})
	var delOnce sync.Once
	releaseDel := func() { delOnce.Do(func() { close(releaseDelete) }) }
	defer releaseDel()

	var armHook atomic.Bool
	ks := &hookKeyStore{
		inner: baseKS,
		onDelete: func() error {
			if armHook.Load() {
				close(inDelete)
				<-releaseDelete
			}
			return nil
		},
	}

	svc1, err := im.NewService(ctx, im.ServiceOptions{
		Store:        store1,
		KeyStore:     ks,
		WSHub:        hub,
		CloseTimeout: 150 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if _, err := svc1.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c12", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r10-co-chan"}); err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	armHook.Store(true)
	hub.clear()

	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc1.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()

	// Wait until clearing marker has committed and Unenroll is inside keys.Delete().
	select {
	case <-inDelete:
	case <-time.After(3 * time.Second):
		t.Fatalf("Unenroll did not reach keys.Delete()")
	}

	// Reserve SQLite's sole writer connection BEFORE releasing keys.Delete() so PurgeCompanyData blocks on SQLite!
	wconn, err := db1.Writer().Conn(ctx)
	if err != nil {
		t.Fatalf("Writer.Conn: %v", err)
	}
	if _, err := wconn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		_ = wconn.Close()
		t.Fatalf("BEGIN IMMEDIATE: %v", err)
	}
	releaseDel()
	time.Sleep(50 * time.Millisecond)

	// Run Close() while PurgeCompanyData is blocked waiting on SQLite's writer!
	svc1.Close()

	// Snapshot WS frame count and DB row counts right after Close() returns!
	wsAfterClose := len(hub.snapshot())
	var coConvBefore, accBefore int
	_ = db1.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_entity_scope WHERE scope = 'company'`).Scan(&coConvBefore)
	_ = db1.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_accounts`).Scan(&accBefore)

	// Release SQLite's writer; Unenroll MUST return 409 IM_BUSY with 0 SQLite changes and 0 WS frames!
	_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
	_ = wconn.Close()

	select {
	case uerr := <-unenrollDone:
		var he *im.HostError
		if !errors.As(uerr, &he) || he.Code != im.HostErrBusy {
			t.Fatalf("R10-P1-2 VIOLATION: expected 409 IM_BUSY from Unenroll after Close, got err=%v", uerr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("Unenroll did not return after writer release")
	}

	wsAfterRelease := len(hub.snapshot())
	if wsAfterRelease != wsAfterClose {
		t.Fatalf("R10-P1-2 VIOLATION: emitted %d WS frames AFTER Close() returned!", wsAfterRelease-wsAfterClose)
	}
	var coConvAfter, accAfter int
	_ = db1.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_entity_scope WHERE scope = 'company'`).Scan(&coConvAfter)
	_ = db1.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_accounts`).Scan(&accAfter)
	if coConvAfter != coConvBefore || accAfter != accBefore {
		t.Fatalf("R10-P1-2 VIOLATION: SQLite mutated AFTER Close() returned (companyScope %d->%d, accounts %d->%d)!",
			coConvBefore, coConvAfter, accBefore, accAfter)
	}

	// Verify durable clearing marker is still retained in SQLite!
	acc, err := store1.GetAccount(ctx)
	if err != nil || acc == nil || acc.ClearingMarker == "" {
		t.Fatalf("R10-P1-2 VIOLATION: expected retained clearing marker after Close abort, got acc=%+v err=%v", acc, err)
	}
	_ = db1.Close()

	// Next-start recovery MUST automatically complete clearing via the retained clearing marker!
	db2 := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db2.Close() }()
	store2, _ := im.NewStore(ctx, db2.Writer(), db2.Reader())
	svc2, err := im.NewService(ctx, im.ServiceOptions{Store: store2, KeyStore: baseKS})
	if err != nil {
		t.Fatalf("NewService recovery: %v", err)
	}
	defer svc2.Close()

	st, err := svc2.Status(ctx)
	if err != nil || st.State != im.AccountStateUnenrolled {
		t.Fatalf("R10-P1-2 VIOLATION: next-start recovery did not complete clearing: st=%+v err=%v", st, err)
	}
	var leftover int
	_ = db2.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_entity_scope WHERE scope = 'company'`).Scan(&leftover)
	if leftover != 0 {
		t.Fatalf("R10-P1-2 VIOLATION: %d company rows remained after next-start clearing recovery!", leftover)
	}
}

// R10-P1-3: A renamed acknowledgment (wrong_id.json) containing a field-type error (e.g.
// "attempt": "1", "dispatched": "true") or truncation MUST still extract and protect the
// original JSON body's intent_id so recovery NEVER replays the original intent at attempt 2!
func TestR10_P1_3_RenamedAckWithFieldTypeErrorProtectsOriginalBodyIntentID(t *testing.T) {
	cases := []struct {
		name      string
		transform func(raw []byte) []byte
	}{
		{
			name: "string_attempt_type_error",
			transform: func(raw []byte) []byte {
				return []byte(strings.Replace(string(raw), `"attempt":1`, `"attempt":"1"`, 1))
			},
		},
		{
			name: "string_dispatched_type_error",
			transform: func(raw []byte) []byte {
				return []byte(strings.Replace(string(raw), `"dispatched":true`, `"dispatched":"true"`, 1))
			},
		},
		{
			name: "truncated_after_intent_id",
			transform: func(raw []byte) []byte {
				s := string(raw)
				idx := strings.Index(s, `"attempt"`)
				if idx > 0 {
					return []byte(s[:idx] + `"attempt":"1"`) // truncated, missing closing brace
				}
				return raw
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			dbPath := filepath.Join(t.TempDir(), "r10-p13-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"

			db1 := openTestSQLiteAtPath(t, dbPath)
			store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
			svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
			bot, _ := svc1.RegisterLocalBot(ctx, "bot-r10-13", "botr1013", "Bot R10 13")
			ch, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r10-13", MemberIDs: []string{bot.ID}})

			batch, _ := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r10_13", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r10_13", Body: "@botr1013 typed err", Mentions: []string{bot.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
			})
			claim, _ := store1.ClaimNextWakeIntentForLease(ctx, bot.ID, "dead-lease-p13", time.Now().UTC())
			if claim == nil || len(batch.WakeIntents) != 1 {
				t.Fatalf("seed claim failed")
			}

			working := im.PhaseWorking
			genuineRaw, _ := json.Marshal(im.WakeDispatchAck{
				IntentID: claim.ID, ConversationID: ch.ID, MessageID: "msg_r10_13", BotMemberID: bot.ID,
				Attempt: 1, LeaseOwner: "dead-lease-p13", Status: "done", Dispatched: true,
				DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
				Receipt:      im.Receipt{MessageID: "msg_r10_13", BotMemberID: bot.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
				Meta:         im.ReceiptMeta{MessageID: "msg_r10_13", BotMemberID: bot.ID},
			})
			if err := os.MkdirAll(ackDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			// Rename to wrong_id.json with field-type error / truncation!
			if err := os.WriteFile(filepath.Join(ackDir, "wrong_id.json"), tc.transform(genuineRaw), 0o600); err != nil {
				t.Fatalf("write wrong_id.json: %v", err)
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
				t.Fatalf("R10-P1-3 VIOLATION (%s): renamed ack with type error replayed original intent %d times!", tc.name, wakes.Load())
			}
			var st string
			_ = db2.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, claim.ID).Scan(&st)
			if st != "ambiguous" {
				t.Fatalf("R10-P1-3 VIOLATION (%s): expected original intent status='ambiguous', got %q", tc.name, st)
			}
		})
	}
}

// R10-P1-4: Across ALL 5 mismatch types (conversation, message, enrollment, lease, bot),
// repeated recovery passes (3 consecutive passes/reopens) MUST keep state='ambiguous',
// requeued=0, and preserve the sidecar acknowledgment file on disk after EVERY pass!
func TestR10_P1_4_MultiPassRecoveryPreservesAmbiguousMismatchEvidence(t *testing.T) {
	mismatchKinds := []string{"conversation", "message", "enrollment", "lease", "bot"}

	for _, kind := range mismatchKinds {
		t.Run(kind, func(t *testing.T) {
			ctx := context.Background()
			dbPath := filepath.Join(t.TempDir(), "r10-p14-"+kind+".db")
			ackDir := dbPath + ".im-wake-acks"

			db1 := openTestSQLiteAtPath(t, dbPath)
			store1, _ := im.NewStore(ctx, db1.Writer(), db1.Reader())
			svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store1})
			botA, _ := svc1.RegisterLocalBot(ctx, "bot-r10-14a", "botr1014a", "Bot A")
			botB, _ := svc1.RegisterLocalBot(ctx, "bot-r10-14b", "botr1014b", "Bot B")
			chReal, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r10-14-real", MemberIDs: []string{botA.ID, botB.ID}})
			chOther, _ := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "r10-14-other", MemberIDs: []string{botA.ID, botB.ID}})

			batch, _ := store1.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_r10_14_real", ConversationID: chReal.ID, SenderMemberID: "mem_local_owner",
					ClientMsgID: "cmsg_r10_14_real", Body: "@botr1014a test", Mentions: []string{botA.ID},
					SyncState: im.SyncStateLocalOnly,
				},
				IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: chReal.ID,
			})
			claim, _ := store1.ClaimNextWakeIntentForLease(ctx, botA.ID, "dead-lease-real", time.Now().UTC())
			if claim == nil || len(batch.WakeIntents) != 1 {
				t.Fatalf("seed claim failed")
			}

			working := im.PhaseWorking
			ack := im.WakeDispatchAck{
				IntentID:       claim.ID,
				EnrollmentID:   "",
				ConversationID: chReal.ID,
				MessageID:      "msg_r10_14_real",
				BotMemberID:    botA.ID,
				Attempt:        1,
				LeaseOwner:     "dead-lease-real",
				Status:         "done",
				Dispatched:     true,
				DispatchedAt:   im.FormatTimestamp(time.Now().UTC()),
				Receipt:        im.Receipt{MessageID: "msg_r10_14_real", BotMemberID: botA.ID, Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
				Meta:           im.ReceiptMeta{MessageID: "msg_r10_14_real", BotMemberID: botA.ID},
			}
			switch kind {
			case "conversation":
				ack.ConversationID = chOther.ID
			case "message":
				ack.MessageID = "msg_r10_14_wrong"
				ack.Receipt.MessageID = "msg_r10_14_wrong"
				ack.Meta.MessageID = "msg_r10_14_wrong"
			case "enrollment":
				ack.EnrollmentID = "enr_wrong_scope"
			case "lease":
				ack.LeaseOwner = "dead-lease-wrong"
			case "bot":
				ack.BotMemberID = botB.ID
				ack.Receipt.BotMemberID = botB.ID
				ack.Meta.BotMemberID = botB.ID
			}
			if err := store1.RecordWakeDispatchAck(ack); err != nil {
				t.Fatalf("RecordWakeDispatchAck: %v", err)
			}
			svc1.Close()
			_ = db1.Close()

			// Run 3 consecutive recovery passes/reopens and verify evidence survives EVERY pass!
			for pass := 1; pass <= 3; pass++ {
				dbP := openTestSQLiteAtPath(t, dbPath)
				storeP, _ := im.NewStore(ctx, dbP.Writer(), dbP.Reader())
				requeued, err := storeP.RecoverStrandedWakeIntents(ctx, "fresh-lease", time.Now().UTC())
				if err != nil {
					_ = dbP.Close()
					t.Fatalf("pass=%d RecoverStrandedWakeIntents: %v", pass, err)
				}
				var st string
				_ = dbP.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, claim.ID).Scan(&st)
				_, statErr := os.Stat(filepath.Join(ackDir, claim.ID+".json"))
				_ = dbP.Close()

				if st != "ambiguous" || requeued != 0 || statErr != nil {
					t.Fatalf("R10-P1-4 VIOLATION (%s pass=%d): state=%q requeued=%d ackPresent=%v (want ambiguous, 0, true)",
						kind, pass, st, requeued, statErr == nil)
				}
			}
		})
	}
}

// R10-P1-5: Live, background retry, and sidecar recovery finalizers MUST all agree on
// unresolved conversation and message identity mismatches: ALL THREE MUST transition the
// claimed intent to 'ambiguous', retain the sidecar ack on disk, and write ZERO receipts!
func TestR10_P1_5_LiveBackgroundAndRecoveryFinalizersAgreeOnUnresolvedIdentityMismatch(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	paths := []string{"live_conv_mismatch", "background_conv_mismatch", "live_msg_mismatch", "recovery_conv_mismatch"}

	for _, mode := range paths {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			now := im.FormatTimestamp(time.Now().UTC())
			dbPath := filepath.Join(t.TempDir(), "r10-p15-"+mode+".db")
			ackDir := dbPath + ".im-wake-acks"
			db := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = db.Close() }()

			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
			enrID := "enr_r10_p15"
			if err := store.SaveAccount(ctx, im.AccountRecord{
				EnrollmentID: enrID, ServerURL: "https://im.example.test",
				DeviceID: "dev_p15", DeviceLabel: "Mac", MemberID: "mem_p15",
				MemberHandle: "owner", MemberDisplayName: "Owner",
				State: im.AccountStateEnrolled, ConnectionState: im.ConnConnected,
			}); err != nil {
				t.Fatalf("SaveAccount: %v", err)
			}
			_ = store.UpsertMemberScoped(ctx, im.Member{
				ID: "mem_p15", Kind: im.MemberKindHuman, Status: im.MemberStatusActive,
				Handle: "owner", DisplayName: "Owner", SyncState: im.SyncStateSynced,
			}, im.ScopeCompany, enrID)
			_ = store.UpsertMemberScoped(ctx, im.Member{
				ID: "bot_p15", Kind: im.MemberKindBot, Status: im.MemberStatusActive,
				Handle: "botp15", DisplayName: "Bot P15", IsLocal: true, LocalBotID: "p15", SyncState: im.SyncStateSynced,
			}, im.ScopeLocal, "")
			nameA := "chan-a"
			_ = store.UpsertConversationScoped(ctx, im.Conversation{
				ID: "conv_local_p15", Kind: im.ConversationKindChannel, Name: &nameA,
				MemberIDs: []string{"mem_p15", "bot_p15"}, CreatedAt: now, SyncState: im.SyncStatePendingSync,
			}, "mem_p15", im.ScopeCompany, enrID)
			_ = store.UpsertConversationScoped(ctx, im.Conversation{
				ID: "conv_remote_p15", Kind: im.ConversationKindChannel, Name: &nameA,
				MemberIDs: []string{"mem_p15", "bot_p15"}, CreatedAt: now, SyncState: im.SyncStateSynced,
			}, "mem_p15", im.ScopeCompany, enrID)

			// Seed matching duplicate message on conv_local_p15 if testing message merge mismatch.
			if mode == "live_msg_mismatch" {
				_, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
					Primary: im.Message{
						ID: "msg_local_p15", ConversationID: "conv_local_p15", SenderMemberID: "mem_p15",
						ClientMsgID: "cmsg_shared_p15", Body: "@botp15 dup", Mentions: []string{"bot_p15"},
						SyncState: im.SyncStatePendingSync,
					},
					EnrollmentID: enrID, IsHumanSender: true, EvaluateBotWakes: false,
				})
				if err != nil {
					t.Fatalf("seed local dup msg: %v", err)
				}
			}

			clientMsg := "cmsg_unique_p15"
			if mode == "live_msg_mismatch" {
				clientMsg = "cmsg_shared_p15"
			}
			b, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: im.Message{
					ID: "msg_remote_p15", ConversationID: "conv_remote_p15", SenderMemberID: "mem_p15",
					ClientMsgID: clientMsg, Body: "@botp15 dup", Mentions: []string{"bot_p15"},
					SyncState: im.SyncStateSynced,
				},
				EnrollmentID: enrID, IsHumanSender: true, EvaluateBotWakes: true,
				WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: "conv_remote_p15",
			})
			if err != nil || len(b.WakeIntents) != 1 {
				t.Fatalf("CommitMessageBatch: %v", err)
			}
			intentID := b.WakeIntents[0].ID

			breakMapping := func() {
				if err := store.ReconcileConversationRemote(ctx, enrID, "conv_local_p15", "conv_remote_p15"); err != nil {
					t.Fatalf("ReconcileConversationRemote: %v", err)
				}
				// Remove canonical conversation/message mapping so the original scope is now unresolvable!
				if mode == "live_msg_mismatch" {
					_, _ = db.Writer().ExecContext(ctx, `UPDATE im_messages SET remote_id = NULL WHERE id = 'msg_local_p15'`)
					_, _ = db.Writer().ExecContext(ctx, `DELETE FROM im_id_map WHERE entity_kind = 'message'`)
				} else {
					_, _ = db.Writer().ExecContext(ctx, `UPDATE im_conversations SET remote_id = NULL WHERE id = 'conv_local_p15'`)
					_, _ = db.Writer().ExecContext(ctx, `DELETE FROM im_id_map WHERE entity_kind = 'conversation'`)
				}
			}

			if mode == "recovery_conv_mismatch" {
				claim, err := store.ClaimNextWakeIntentForLease(ctx, "bot_p15", "dead-lease-p15", time.Now().UTC())
				if err != nil || claim == nil {
					t.Fatalf("claim: %v", err)
				}
				working := im.PhaseWorking
				if err := store.RecordWakeDispatchAck(im.WakeDispatchAck{
					IntentID: intentID, EnrollmentID: enrID, ConversationID: "conv_remote_p15",
					MessageID: "msg_remote_p15", BotMemberID: "bot_p15",
					Attempt: 1, LeaseOwner: "dead-lease-p15", Status: "done", Dispatched: true,
					DispatchedAt: im.FormatTimestamp(time.Now().UTC()),
					Receipt:      im.Receipt{MessageID: "msg_remote_p15", BotMemberID: "bot_p15", Phase: &working, UpdatedAt: im.FormatTimestamp(time.Now().UTC())},
					Meta:         im.ReceiptMeta{MessageID: "msg_remote_p15", BotMemberID: "bot_p15"},
				}); err != nil {
					t.Fatalf("RecordWakeDispatchAck: %v", err)
				}
				breakMapping()
				if _, err := store.ReconcileDurableWakeAcks(ctx); err != nil {
					t.Fatalf("ReconcileDurableWakeAcks: %v", err)
				}
			} else {
				inWake := make(chan struct{})
				releaseWake := make(chan struct{})
				var relOnce sync.Once
				release := func() { relOnce.Do(func() { close(releaseWake) }) }
				defer release()

				driver := &r5CallbackWakeDriver{
					fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
						close(inWake)
						<-releaseWake
						p := im.PhaseWorking
						return im.BotWakeResult{Phase: &p}, nil
					},
				}
				pair, _ := im.GenerateIdentityKeyPair()
				ks := im.NewMemoryKeyStore()
				_ = ks.Save(pair)
				svc, err := im.NewService(ctx, im.ServiceOptions{
					Store:              store,
					KeyStore:           ks,
					BotWake:            driver,
					WakePersistTimeout: 60 * time.Millisecond,
					CloseTimeout:       1 * time.Second,
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				svc.Start(ctx)

				select {
				case <-inWake:
				case <-time.After(3 * time.Second):
					t.Fatalf("WakeBot did not start")
				}
				breakMapping()

				if mode == "background_conv_mismatch" {
					// Hold SQLite writer past WakePersistTimeout so live finalize times out
					// and the background retry finalizer executes the mismatch check!
					wconn, err := db.Writer().Conn(ctx)
					if err != nil {
						t.Fatalf("Writer.Conn: %v", err)
					}
					if _, err := wconn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
						_ = wconn.Close()
						t.Fatalf("BEGIN IMMEDIATE: %v", err)
					}
					release()
					time.Sleep(110 * time.Millisecond)
					_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
					_ = wconn.Close()
				} else {
					release()
				}
				svc.Close()
			}

			var st string
			var workingReceiptCount int
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_receipts WHERE bot_member_id = 'bot_p15' AND phase = 'working'`).Scan(&workingReceiptCount)
			_, ackErr := os.Stat(filepath.Join(ackDir, intentID+".json"))

			if st != "ambiguous" {
				t.Fatalf("R10-P1-5 VIOLATION (%s): expected status='ambiguous', got %q", mode, st)
			}
			if workingReceiptCount != 0 {
				t.Fatalf("R10-P1-5 VIOLATION (%s): expected 0 mismatched 'working' receipts written, got %d", mode, workingReceiptCount)
			}
			if ackErr != nil {
				t.Fatalf("R10-P1-5 VIOLATION (%s): expected sidecar ack retained on mismatch: %v", mode, ackErr)
			}
		})
	}
}

// R10-P2-1: Closing-triggered cancellation on writer-blocked company JoinChannel, tracked
// remote writes (PullRemoteState), and Enroll account persistence MUST return 409 IM_BUSY,
// while genuine caller cancellation and genuine DB errors when open keep their normal behavior!
func TestR10_P2_1_ClosingCancellationReturns409IMBusyWhilePreservingCallerCancelAndDBErrors(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()

	// Part 1: Writer-blocked Enroll account persistence cancelled by Close() -> 409 IM_BUSY + 0 leaks.
	t.Run("enroll_writer_blocked_close_returns_409_busy", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r10-p21-enroll.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
		ks := im.NewMemoryKeyStore()

		enrollReplied := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && r.URL.Path == "/v1/enroll" {
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_p21", MemberID: "mem_p21",
					Member: im.WireMember{ID: "mem_p21", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
				close(enrollReplied)
				return
			}
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}))
		defer srv.Close()

		svc, _ := im.NewService(ctx, im.ServiceOptions{
			Store:        store,
			KeyStore:     ks,
			CloseTimeout: 150 * time.Millisecond,
		})

		// Start Enroll; once HTTP returns, hold SQLite writer BEFORE SaveAccount commits?
		// Hold SQLite writer right after initial PurgeCompanyData by holding it BEFORE Enroll!
		// Even simpler: hold writer right after Enroll HTTP returns? No — holding writer BEFORE
		// Enroll blocks PurgeCompanyData(writeCtx) inside Enroll, which is ALSO a writer-blocked
		// Enroll SQLite write cancelled by Close()! Let's ALSO test SaveAccount specifically by
		// acquiring the writer inside a custom KeyStore.Save hook!
		saveEntered := make(chan struct{})
		releaseSave := make(chan struct{})
		var saveOnce sync.Once
		relSave := func() { saveOnce.Do(func() { close(releaseSave) }) }
		defer relSave()

		ks2 := &saveHookKeyStore{
			inner: ks,
			onSave: func() {
				close(saveEntered)
				<-releaseSave
			},
		}
		svc.Close()
		svc2, _ := im.NewService(ctx, im.ServiceOptions{
			Store:        store,
			KeyStore:     ks2,
			CloseTimeout: 150 * time.Millisecond,
		})

		errCh := make(chan error, 1)
		go func() {
			_, eerr := svc2.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c21", DeviceLabel: "Mac"})
			errCh <- eerr
		}()

		select {
		case <-saveEntered:
		case <-time.After(3 * time.Second):
			t.Fatalf("Enroll did not reach keys.Save")
		}
		// Reserve SQLite writer so SaveAccount(writeCtx) blocks on SQLite!
		wconn, _ := db.Writer().Conn(ctx)
		_, _ = wconn.ExecContext(ctx, `BEGIN IMMEDIATE`)
		relSave()
		time.Sleep(50 * time.Millisecond)

		svc2.Close()
		_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
		_ = wconn.Close()

		err := <-errCh
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrBusy {
			t.Fatalf("R10-P2-1 VIOLATION: Enroll account persistence cancelled by Close expected 409 IM_BUSY, got %v", err)
		}
		if _, kerr := ks.Load(); kerr == nil {
			t.Fatalf("R10-P2-1 VIOLATION: keypair leaked after Close-cancelled Enroll!")
		}
	})

	// Part 2: Writer-blocked company JoinChannel AND PullRemoteState cancelled by Close() -> 409 IM_BUSY.
	t.Run("company_join_and_pull_writer_blocked_close_returns_409_busy", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r10-p21-join.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

		joinHTTPDone := make(chan struct{}, 1)
		pullHTTPDone := make(chan struct{}, 1)
		coJoinName := "co-join"
		var enrolledOnce atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
				writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
					DeviceID: "dev_p21j", MemberID: "mem_p21j",
					Member: im.WireMember{ID: "mem_p21j", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"members": []im.WireMember{
						{ID: "mem_p21j", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
						{ID: "mem_p21_other", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "other", DisplayName: "Other"},
					},
				})
				if enrolledOnce.Load() {
					select {
					case pullHTTPDone <- struct{}{}:
					default:
					}
				}
			case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
				writeTestJSON(w, http.StatusOK, map[string]any{
					"conversations": []map[string]any{
						{
							"conversation": im.WireConversation{
								ID: "conv_p21_co", Kind: im.ConversationKindChannel, Name: &coJoinName,
								MemberIDs: []string{"mem_p21_other"}, CreatedByMemberID: "mem_p21_other", CreatedAt: now,
							},
						},
					},
				})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/conv_p21_co/members":
				writeTestJSON(w, http.StatusOK, im.WireAddMembersResponse{
					Conversation: im.WireConversation{
						ID: "conv_p21_co", Kind: im.ConversationKindChannel, Name: &coJoinName,
						MemberIDs: []string{"mem_p21_other", "mem_p21j"}, CreatedAt: now,
					},
					AddedMemberIDs: []string{"mem_p21j"},
				})
				select {
				case joinHTTPDone <- struct{}{}:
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
		if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c21j", DeviceLabel: "Mac"}); err != nil {
			t.Fatalf("Enroll: %v", err)
		}
		enrolledOnce.Store(true)

		// Hold SQLite writer so BOTH JoinChannel's AddMembersWithOutbox AND PullRemoteState's
		// UpsertMemberScoped block waiting on SQLite writer!
		wconn, _ := db.Writer().Conn(ctx)
		_, _ = wconn.ExecContext(ctx, `BEGIN IMMEDIATE`)

		joinErrCh := make(chan error, 1)
		go func() {
			_, jerr := svc.JoinChannel(ctx, "conv_p21_co")
			joinErrCh <- jerr
		}()
		pullErrCh := make(chan error, 1)
		go func() {
			pullErrCh <- svc.PullRemoteState(ctx)
		}()

		select {
		case <-joinHTTPDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("JoinChannel HTTP did not finish")
		}
		select {
		case <-pullHTTPDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("PullRemoteState HTTP did not finish")
		}
		time.Sleep(50 * time.Millisecond)

		svc.Close()
		_, _ = wconn.ExecContext(ctx, `ROLLBACK`)
		_ = wconn.Close()

		for name, ch := range map[string]chan error{"JoinChannel": joinErrCh, "PullRemoteState": pullErrCh} {
			err := <-ch
			var he *im.HostError
			if !errors.As(err, &he) || he.Code != im.HostErrBusy {
				t.Fatalf("R10-P2-1 VIOLATION: %s cancelled by Close expected 409 IM_BUSY, got %v", name, err)
			}
		}
	})

	// Part 3: Genuine caller cancellation & genuine DB errors while open MUST NOT become 409 IM_BUSY!
	t.Run("genuine_caller_cancel_and_db_error_preserved_while_open", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r10-p21-open.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
		svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
		defer svc.Close()

		// Genuine caller cancellation while service is open.
		callerCtx, cancelCaller := context.WithCancel(ctx)
		cancelCaller()
		_, err := svc.RegisterLocalBot(callerCtx, "bot-r10-cancel", "botr10can", "Bot Cancel")
		var he *im.HostError
		if errors.As(err, &he) && he.Code == im.HostErrBusy {
			t.Fatalf("R10-P2-1 VIOLATION: genuine caller cancellation while open was misclassified as 409 IM_BUSY: %v", err)
		}
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled for genuine caller cancellation, got %v", err)
		}

		// Genuine DB error while service is open.
		if _, err := db.Writer().ExecContext(ctx, `
			CREATE TRIGGER trg_r10_p21_db_err BEFORE INSERT ON im_bot_sync
			BEGIN SELECT RAISE(ABORT, 'simulated db constraint failure'); END;
		`); err != nil {
			t.Fatalf("create trigger: %v", err)
		}
		_, dbErr := svc.RegisterLocalBot(ctx, "bot-r10-dberr", "botr10db", "Bot DB Err")
		if !errors.As(dbErr, &he) || he.Code != im.HostErrUnavailable {
			t.Fatalf("R10-P2-1 VIOLATION: genuine DB error while open expected 503 IM_UNAVAILABLE, got %v", dbErr)
		}
	})
}

type saveHookKeyStore struct {
	inner  im.KeyStore
	onSave func()
}

func (s *saveHookKeyStore) Load() (im.IdentityKeyPair, error) { return s.inner.Load() }
func (s *saveHookKeyStore) Delete() error                     { return s.inner.Delete() }
func (s *saveHookKeyStore) Save(pair im.IdentityKeyPair) error {
	if err := s.inner.Save(pair); err != nil {
		return err
	}
	if s.onSave != nil {
		s.onSave()
	}
	return nil
}
