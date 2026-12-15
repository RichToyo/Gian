package im_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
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
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

type hookWSBroadcaster struct {
	mu     sync.Mutex
	events []string
	onEmit func(event string)
}

func (h *hookWSBroadcaster) Broadcast(msg ws.OutboundMessage) {
	h.mu.Lock()
	h.events = append(h.events, msg.Type)
	fn := h.onEmit
	h.mu.Unlock()
	if fn != nil {
		fn(msg.Type)
	}
}

func reserveSQLiteWriter(t *testing.T, writer *sql.DB) (release func()) {
	t.Helper()
	ctx := context.Background()
	conn, err := writer.Conn(ctx)
	if err != nil {
		t.Fatalf("acquire writer conn: %v", err)
	}
	if _, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		_ = conn.Close()
		t.Fatalf("BEGIN IMMEDIATE: %v", err)
	}
	var once sync.Once
	rel := func() {
		once.Do(func() {
			_, _ = conn.ExecContext(context.Background(), `ROLLBACK`)
			_ = conn.Close()
		})
	}
	t.Cleanup(rel)
	return rel
}

// R14-P1-1: Reserving SQLite's sole writer immediately after message commit before FIFO claim,
// completing Service.Close() (12ms deadline), and then releasing SQLite's writer MUST yield
// ZERO post-Close SQLite mutations (im_wake_intent_state remains 0, intent remains pending,
// zero WakeBot invocations)!
func TestR14_P1_1_FIFOClaimAndEarlyWritesNeverMutateSQLiteAfterClose(t *testing.T) {
	ctx := context.Background()

	t.Run("fifo_claim_blocked_on_writer_zero_post_close_sqlite_changes", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r14-p11-claim.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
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
						// CommitMessageBatch just committed; SendMessage is about to call
						// drainWakeIntentsForBots -> ClaimNextWakeIntentFiltered!
						releaseWriter = reserveSQLiteWriter(t, db.Writer())
						close(writerReserved)
					})
				}
			},
		}

		var wakes atomic.Int32
		driver := &r5CallbackWakeDriver{
			fn: func(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
				wakes.Add(1)
				p := im.PhaseWorking
				return im.BotWakeResult{Phase: &p}, nil
			},
		}

		svc, err := im.NewService(ctx, im.ServiceOptions{
			Store:        store,
			WSHub:        hub,
			BotWake:      driver,
			CloseTimeout: 12 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		bot, err := svc.RegisterLocalBot(ctx, "bot-r14-11", "botr1411", "Bot 14-11")
		if err != nil {
			t.Fatalf("RegisterLocalBot: %v", err)
		}
		ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r14-11", MemberIDs: []string{bot.ID}})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}

		armHook.Store(true)
		sendDone := make(chan error, 1)
		go func() {
			_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
				Body:        "@botr1411 fifo close fence",
				ClientMsgID: "cmsg_r14_11",
				Mentions:    []string{bot.ID},
			})
			sendDone <- serr
		}()

		select {
		case <-writerReserved:
		case <-time.After(3 * time.Second):
			t.Fatalf("message commit broadcast hook did not fire")
		}
		// Give drainBotFIFO time to reach ClaimNextWakeIntentFiltered and block waiting for writer.
		time.Sleep(35 * time.Millisecond)

		closeStart := time.Now()
		svc.Close()
		if elapsed := time.Since(closeStart); elapsed > 120*time.Millisecond {
			releaseWriter()
			t.Fatalf("R14-P1-1 VIOLATION: Close() blocked %v (CloseTimeout=12ms)", elapsed)
		}

		var stateCountAtClose int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intent_state`).Scan(&stateCountAtClose)
		var statusAtClose string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents LIMIT 1`).Scan(&statusAtClose)

		// Release SQLite's writer AFTER Close() returned!
		releaseWriter()
		select {
		case <-sendDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("SendMessage did not finish after Close + writer release")
		}
		time.Sleep(60 * time.Millisecond)

		var stateCountAfter int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intent_state`).Scan(&stateCountAfter)
		var statusAfter string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents LIMIT 1`).Scan(&statusAfter)

		if stateCountAtClose != 0 || stateCountAfter != 0 {
			t.Fatalf("R14-P1-1 VIOLATION: im_wake_intent_state grew %d -> %d AFTER Close()!", stateCountAtClose, stateCountAfter)
		}
		if statusAtClose != "pending" || statusAfter != "pending" {
			t.Fatalf("R14-P1-1 VIOLATION: im_wake_intents transitioned %q -> %q AFTER Close()!", statusAtClose, statusAfter)
		}
		if wakes.Load() != 0 {
			t.Fatalf("R14-P1-1 VIOLATION: WakeBot invoked %d times AFTER Close()!", wakes.Load())
		}
	})

	t.Run("early_failure_completion_blocked_on_writer_zero_post_close_writes", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r14-p11-early.db")
		db := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = db.Close() }()
		store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
		svc, _ := im.NewService(ctx, im.ServiceOptions{
			Store:              store,
			CloseTimeout:       12 * time.Millisecond,
			WakePersistTimeout: 200 * time.Millisecond,
		})
		bot, _ := svc.RegisterLocalBot(ctx, "bot-r14-11e", "botr1411e", "Bot 14-11E")
		ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r14-11e", MemberIDs: []string{bot.ID}})
		batch, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary: im.Message{
				ID: "msg_r14_11e", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
				ClientMsgID: "cmsg_r14_11e", Body: "@botr1411e early", Mentions: []string{bot.ID},
				SyncState: im.SyncStateLocalOnly,
			},
			IsHumanSender: true, EvaluateBotWakes: true,
			WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
		})
		if err != nil || len(batch.WakeIntents) != 1 {
			t.Fatalf("seed: %v", err)
		}
		intentID := batch.WakeIntents[0].ID

		// Reserve SQLite writer BEFORE Start() runs RecoverStrandedWakeIntents + drainAllPendingWakeIntents.
		releaseWriter := reserveSQLiteWriter(t, db.Writer())
		startDone := make(chan struct{})
		go func() {
			svc.Start(ctx)
			close(startDone)
		}()
		time.Sleep(35 * time.Millisecond)

		svc.Close()
		var stAtClose string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&stAtClose)

		releaseWriter()
		select {
		case <-startDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("Start did not finish after Close")
		}
		time.Sleep(50 * time.Millisecond)

		var stAfter string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&stAfter)
		var stateCount int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intent_state`).Scan(&stateCount)
		if stAtClose != "pending" || stAfter != "pending" || stateCount != 0 {
			t.Fatalf("R14-P1-1 VIOLATION: post-Close SQLite mutation occurred: status %q->%q, stateCount=%d", stAtClose, stAfter, stateCount)
		}
	})
}

// R14-P1-2: When a company wake is claimed, blocks on ledger flock, gets canceled by Unenroll,
// and its ReleaseClaimedWakeIntentToPending times out under SQLite writer contention, a
// subsequent aborted Unenroll (HTTP 503 on DELETE /v1/bots) MUST recover the undispatched
// claimed intent back to pending (after verifying zero ledger artifacts) and dispatch it ONCE!
func TestR14_P1_2_FailedClaimReleaseRecoversCompanyWakeAfterAbortedUnenroll(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r14-p12.db")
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
				DeviceID: "dev_r14_12", MemberID: "mem_r14_12",
				Member: im.WireMember{ID: "mem_r14_12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r14_12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "mem_bot_r14_12", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "botr1412", DisplayName: "Bot 14-12"},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			delOnce.Do(func() { close(inDelete) })
			<-releaseDelete
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"temporary 503"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r14-12"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_r14_12_remote", Kind: im.ConversationKindChannel, Name: &chName},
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

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c14-12", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	bot, _ := svc.RegisterLocalBot(ctx, "bot-r14-12", "botr1412", "Bot 14-12")
	if _, err := svc.PublishBots(ctx, []string{"bot-r14-12"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r14-12", MemberIDs: []string{bot.ID}})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// 1. Hold cross-process flock on ackDir so company wake claims intent and blocks in RecordStartCtx.
	releaseFlock := startCrossProcessFlock(t, ackDir)
	sendDone := make(chan error, 1)
	go func() {
		_, serr := svc.SendMessage(ctx, ch.ID, im.SendInput{
			Body: "@botr1412 release-timeout test", ClientMsgID: "cmsg_r14_12", Mentions: []string{bot.ID},
		})
		sendDone <- serr
	}()

	// Wait until the company wake intent has been claimed in SQLite.
	deadlineClaim := time.Now().Add(3 * time.Second)
	var claimedCount int
	for time.Now().Before(deadlineClaim) {
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'claimed'`).Scan(&claimedCount)
		if claimedCount == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if claimedCount != 1 {
		releaseFlock()
		t.Fatalf("expected 1 claimed company wake intent before Unenroll, got %d", claimedCount)
	}

	// 2. Reserve SQLite writer BEFORE initiating Unenroll so ReleaseClaimedWakeIntentToPending times out!
	releaseWriter := reserveSQLiteWriter(t, db.Writer())

	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()

	// Wait until DELETE /v1/bots is reached and SendMessage's release tx has timed out (>40ms).
	select {
	case <-inDelete:
	case <-time.After(3 * time.Second):
		releaseWriter()
		releaseFlock()
		close(releaseDelete)
		t.Fatalf("Unenroll did not reach DELETE /v1/bots")
	}
	select {
	case <-sendDone:
	case <-time.After(3 * time.Second):
		releaseWriter()
		releaseFlock()
		close(releaseDelete)
		t.Fatalf("SendMessage did not exit after release timeout")
	}

	// Confirm zero wakes during active unenrollment AND intent is still 'claimed' because release timed out!
	if wakes.Load() != 0 {
		releaseWriter()
		releaseFlock()
		close(releaseDelete)
		t.Fatalf("R14-P1-2 VIOLATION: company wake dispatched %d times during active Unenroll!", wakes.Load())
	}

	// 3. Release SQLite writer & flock, then let DELETE /v1/bots return 503 so Unenroll aborts & restores workers!
	releaseWriter()
	releaseFlock()
	close(releaseDelete)

	if uerr := <-unenrollDone; uerr == nil {
		t.Fatalf("expected Unenroll to fail on 503 DELETE /v1/bots, got nil")
	}

	// Wait for the restored FIFO drain to recover the stranded claim and dispatch it ONCE!
	select {
	case <-wakeDone:
	case <-time.After(3 * time.Second):
		var stranded, pending int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'claimed'`).Scan(&stranded)
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'pending'`).Scan(&pending)
		t.Fatalf("R14-P1-2 VIOLATION: company wake stranded after aborted Unenroll! wakes=%d pending=%d stranded_claimed=%d",
			wakes.Load(), pending, stranded)
	}
	time.Sleep(100 * time.Millisecond)

	if wakes.Load() != 1 {
		t.Fatalf("R14-P1-2 VIOLATION: expected exactly 1 company wake after aborted Unenroll, got %d", wakes.Load())
	}
	var stranded, pending int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'claimed'`).Scan(&stranded)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM im_wake_intents WHERE status = 'pending'`).Scan(&pending)
	if stranded != 0 || pending != 0 {
		t.Fatalf("R14-P1-2 VIOLATION: expected 0 stranded/pending intents, got stranded=%d pending=%d", stranded, pending)
	}
}

// R14-P1-3: Synchronous company FlushOutbox receiving HTTP 503 while SQLite's writer is reserved
// MUST (a) NOT block a canceled Unenroll past its context deadline (<< 250ms), and (b) produce
// ZERO post-Close SQLite mutations when SQLite's writer is released after Service.Close()!
func TestR14_P1_3_OutboxDrainIsCancelableAndRetryPersistNeverWritesAfterClose(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r14-p13.db")
	db := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db.Close() }()
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	var releaseWriter func()
	writerReserved := make(chan struct{})
	var reserveOnce sync.Once
	var return503 atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r14_13", MemberID: "mem_r14_13",
				Member: im.WireMember{ID: "mem_r14_13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{{ID: "mem_r14_13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			chName := "r14-13"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_r14_13_remote", Kind: im.ConversationKindChannel, Name: &chName},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			if return503.Load() {
				reserveOnce.Do(func() {
					// Reserve SQLite's writer right before returning 503 so OutboxWorker's
					// UpdateOutboxItem("pending", ..., err) blocks on writer while holding flushSem!
					releaseWriter = reserveSQLiteWriter(t, db.Writer())
					close(writerReserved)
				})
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"server 503"}}`))
				return
			}
			writeTestJSON(w, http.StatusCreated, map[string]any{})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{})
		}
	}))
	defer srv.Close()

	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:        store,
		KeyStore:     im.NewMemoryKeyStore(),
		CloseTimeout: 20 * time.Millisecond,
	})
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c14-13", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r14-13"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	// Flush channel creation first so only SendMessage is pending in outbox.
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox channel: %v", err)
	}
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "outbox 503 test", ClientMsgID: "cmsg_r14_13"}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	return503.Store(true)
	flushDone := make(chan error, 1)
	go func() {
		_, ferr := svc.FlushOutbox(ctx)
		flushDone <- ferr
	}()

	select {
	case <-writerReserved:
	case <-time.After(3 * time.Second):
		t.Fatalf("mock server did not reserve writer on 503")
	}
	// Give FlushOutbox time to receive 503 and block in UpdateOutboxItem while holding flushSem.
	time.Sleep(35 * time.Millisecond)

	// (a) Canceled Unenroll waiting on contended flushSem MUST return promptly (<< 250ms)!
	uCtx, uCancel := context.WithTimeout(ctx, 30*time.Millisecond)
	uStart := time.Now()
	_, uErr := svc.Unenroll(uCtx, true)
	uElapsed := time.Since(uStart)
	uCancel()
	if uErr == nil {
		releaseWriter()
		t.Fatalf("expected canceled Unenroll to fail, got nil")
	}
	if uElapsed > 150*time.Millisecond {
		releaseWriter()
		t.Fatalf("R14-P1-3 VIOLATION: canceled Unenroll blocked %v on contended outbox flushSem!", uElapsed)
	}

	// (b) Complete Close(), snapshot outbox row, release SQLite writer -> ZERO post-Close mutations!
	svc.Close()

	var statusAtClose, errAtClose string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(last_error, '') FROM im_outbox LIMIT 1`).Scan(&statusAtClose, &errAtClose)

	releaseWriter()
	select {
	case <-flushDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("FlushOutbox did not exit after Close + writer release")
	}
	time.Sleep(60 * time.Millisecond)

	var statusAfter, errAfter string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(last_error, '') FROM im_outbox LIMIT 1`).Scan(&statusAfter, &errAfter)
	if statusAfter != statusAtClose || errAfter != errAtClose {
		t.Fatalf("R14-P1-3 VIOLATION: outbox mutated AFTER Close(): status %q->%q last_error %q->%q",
			statusAtClose, statusAfter, errAtClose, errAfter)
	}
}

// R14-P2-1: Malformed nested ReceiptMeta (snake_case keys, null fields, missing fields, unknown
// extra fields, wrong types) AND canonical ReceiptMeta whose (IsRemote, HopCount) disagrees with
// the persisted wake intent MUST fail closed (intent -> 'ambiguous', zero im_receipt_meta written,
// ack preserved untouched on disk), while a strictly canonical matching ack reconciles cleanly!
func TestR14_P2_1_NestedReceiptMetaStrictValidationAndProvenanceMatching(t *testing.T) {
	ctx := context.Background()
	nowTS := im.FormatTimestamp(time.Now().UTC())
	working := im.PhaseWorking

	seedClaimedRemoteIntent := func(t *testing.T, dbPath string, isRemote bool, hopCount int) (*im.Store, func(), string, string, string, string) {
		t.Helper()
		db := openTestSQLiteAtPath(t, dbPath)
		store, err := im.NewStore(ctx, db.Writer(), db.Reader())
		if err != nil {
			_ = db.Close()
			t.Fatalf("NewStore: %v", err)
		}
		svc, err := im.NewService(ctx, im.ServiceOptions{Store: store})
		if err != nil {
			_ = db.Close()
			t.Fatalf("NewService: %v", err)
		}
		bot, err := svc.RegisterLocalBot(ctx, "bot-r14-21", "botr1421", "Bot 14-21")
		if err != nil {
			svc.Close()
			_ = db.Close()
			t.Fatalf("RegisterLocalBot: %v", err)
		}
		ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "r14-21", MemberIDs: []string{bot.ID}})
		if err != nil {
			svc.Close()
			_ = db.Close()
			t.Fatalf("CreateChannel: %v", err)
		}
		batch, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary: im.Message{
				ID: "msg_r14_21", ConversationID: ch.ID, SenderMemberID: "mem_local_owner",
				ClientMsgID: "cmsg_r14_21", Body: "@botr1421 meta check", Mentions: []string{bot.ID},
				SyncState: im.SyncStateLocalOnly,
			},
			IsHumanSender: true, EvaluateBotWakes: true,
			WakeExpiresAt: time.Now().UTC().Add(5 * time.Minute), HopConvID: ch.ID,
		})
		if err != nil || len(batch.WakeIntents) != 1 {
			svc.Close()
			_ = db.Close()
			t.Fatalf("seed batch: %v", err)
		}
		intentID := batch.WakeIntents[0].ID
		// Set exact persisted (is_remote, hop_count) provenance on the wake intent.
		isRemInt := 0
		if isRemote {
			isRemInt = 1
		}
		if _, err := db.Writer().ExecContext(ctx, `UPDATE im_wake_intents SET is_remote = ?, hop_count = ? WHERE id = ?`, isRemInt, hopCount, intentID); err != nil {
			svc.Close()
			_ = db.Close()
			t.Fatalf("set intent provenance: %v", err)
		}
		if _, err := db.Writer().ExecContext(ctx, `UPDATE im_receipt_meta SET is_remote = ?, hop_count = ? WHERE message_id = ? AND bot_member_id = ?`, isRemInt, hopCount, "msg_r14_21", bot.ID); err != nil {
			svc.Close()
			_ = db.Close()
			t.Fatalf("set receipt_meta provenance: %v", err)
		}
		claimed, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "lease_r14_21", time.Now().UTC())
		if err != nil || claimed == nil || claimed.ID != intentID {
			svc.Close()
			_ = db.Close()
			t.Fatalf("claim: %+v err=%v", claimed, err)
		}
		svc.Close()
		cleanup := func() { _ = db.Close() }
		return store, cleanup, intentID, ch.ID, "msg_r14_21", bot.ID
	}

	malformedMetaCases := []struct {
		name     string
		metaJSON string
	}{
		{
			name:     "snake_case_keys",
			metaJSON: `{"MessageID":"msg_r14_21","BotMemberID":"BOTID","is_remote":true,"hop_count":7}`,
		},
		{
			name:     "null_provenance_values",
			metaJSON: `{"MessageID":"msg_r14_21","BotMemberID":"BOTID","IsRemote":null,"HopCount":null}`,
		},
		{
			name:     "missing_provenance_fields",
			metaJSON: `{"MessageID":"msg_r14_21","BotMemberID":"BOTID"}`,
		},
		{
			name:     "unknown_extra_field",
			metaJSON: `{"MessageID":"msg_r14_21","BotMemberID":"BOTID","IsRemote":true,"HopCount":7,"Extra":1}`,
		},
		{
			name:     "string_typed_hop_count",
			metaJSON: `{"MessageID":"msg_r14_21","BotMemberID":"BOTID","IsRemote":true,"HopCount":"7"}`,
		},
	}

	for _, tc := range malformedMetaCases {
		t.Run("rejects_malformed_meta_"+tc.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "r14-p21-"+tc.name+".db")
			ackDir := dbPath + ".im-wake-acks"
			store, cleanup, intentID, convID, msgID, botID := seedClaimedRemoteIntent(t, dbPath, true, 7)
			defer cleanup()

			if err := os.MkdirAll(ackDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			metaRaw := strings.ReplaceAll(tc.metaJSON, "BOTID", botID)
			raw := []byte(`{"intent_id":"` + intentID + `","conversation_id":"` + convID + `","message_id":"` + msgID + `","bot_member_id":"` + botID + `","attempt":1,"lease_owner":"lease_r14_21","status":"done","dispatched":true,"dispatched_at":"` + nowTS + `","receipt":{"message_id":"` + msgID + `","bot_member_id":"` + botID + `","phase":"working","updated_at":"` + nowTS + `"},"meta":` + metaRaw + `}`)
			ackPath := filepath.Join(ackDir, intentID+".json")
			if err := os.WriteFile(ackPath, raw, 0o600); err != nil {
				t.Fatalf("write ack: %v", err)
			}

			reconciled, _ := store.ReconcileDurableWakeAcksForLease(ctx, "new_lease")
			if reconciled != 0 {
				t.Fatalf("R14-P2-1 VIOLATION (%s): malformed nested meta reconciled=%d (want 0)", tc.name, reconciled)
			}
			dbCheck := openTestSQLiteAtPath(t, dbPath)
			defer func() { _ = dbCheck.Close() }()
			var st string
			_ = dbCheck.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
			if st != "ambiguous" {
				t.Fatalf("R14-P2-1 VIOLATION (%s): expected status='ambiguous', got %q", tc.name, st)
			}
			var isRem, hops int
			if err := dbCheck.Reader().QueryRowContext(ctx, `SELECT is_remote, hop_count FROM im_receipt_meta WHERE message_id = ? AND bot_member_id = ?`, msgID, botID).Scan(&isRem, &hops); err != nil {
				t.Fatalf("read im_receipt_meta: %v", err)
			}
			if isRem != 1 || hops != 7 {
				t.Fatalf("R14-P2-1 VIOLATION (%s): im_receipt_meta overwritten to is_remote=%d hop_count=%d (want unchanged 1, 7)!", tc.name, isRem, hops)
			}
			after, rerr := os.ReadFile(ackPath)
			if rerr != nil || !bytes.Equal(after, raw) {
				t.Fatalf("R14-P2-1 VIOLATION (%s): malformed ack was deleted or altered! err=%v", tc.name, rerr)
			}
		})
	}

	t.Run("rejects_canonical_meta_provenance_mismatch_against_persisted_intent", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r14-p21-mismatch.db")
		ackDir := dbPath + ".im-wake-acks"
		store, cleanup, intentID, convID, msgID, botID := seedClaimedRemoteIntent(t, dbPath, true, 7)
		defer cleanup()

		if err := os.MkdirAll(ackDir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		// Strictly canonical JSON, but IsRemote=false, HopCount=0 contradicts persisted IsRemote=true, HopCount=7!
		raw, err := json.Marshal(im.WakeDispatchAck{
			IntentID: intentID, ConversationID: convID, MessageID: msgID, BotMemberID: botID,
			Attempt: 1, LeaseOwner: "lease_r14_21", Status: "done", Dispatched: true, DispatchedAt: nowTS,
			Receipt: im.Receipt{MessageID: msgID, BotMemberID: botID, Phase: &working, UpdatedAt: nowTS},
			Meta:    im.ReceiptMeta{MessageID: msgID, BotMemberID: botID, IsRemote: false, HopCount: 0},
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		ackPath := filepath.Join(ackDir, intentID+".json")
		if err := os.WriteFile(ackPath, raw, 0o600); err != nil {
			t.Fatalf("write ack: %v", err)
		}

		reconciled, rerr := store.ReconcileDurableWakeAcksForLease(ctx, "new_lease")
		if rerr != nil || reconciled != 0 {
			t.Fatalf("R14-P2-1 VIOLATION: mismatched provenance reconciled=%d err=%v (want 0, nil)", reconciled, rerr)
		}
		dbCheck := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = dbCheck.Close() }()
		var st string
		_ = dbCheck.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
		if st != "ambiguous" {
			t.Fatalf("R14-P2-1 VIOLATION: expected status='ambiguous' on provenance mismatch, got %q", st)
		}
		var isRem, hops int
		if err := dbCheck.Reader().QueryRowContext(ctx, `SELECT is_remote, hop_count FROM im_receipt_meta WHERE message_id = ? AND bot_member_id = ?`, msgID, botID).Scan(&isRem, &hops); err != nil {
			t.Fatalf("read im_receipt_meta: %v", err)
		}
		if isRem != 1 || hops != 7 {
			t.Fatalf("R14-P2-1 VIOLATION: im_receipt_meta overwritten to is_remote=%d hop_count=%d despite provenance mismatch (want unchanged 1, 7)!", isRem, hops)
		}
		if _, statErr := os.Stat(ackPath); statErr != nil {
			t.Fatalf("R14-P2-1 VIOLATION: mismatched ack evidence was deleted: %v", statErr)
		}
	})

	t.Run("canonical_control_with_matching_provenance_reconciles_cleanly", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "r14-p21-control.db")
		ackDir := dbPath + ".im-wake-acks"
		store, cleanup, intentID, convID, msgID, botID := seedClaimedRemoteIntent(t, dbPath, true, 7)
		defer cleanup()

		if err := os.MkdirAll(ackDir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		raw, err := json.Marshal(im.WakeDispatchAck{
			IntentID: intentID, ConversationID: convID, MessageID: msgID, BotMemberID: botID,
			Attempt: 1, LeaseOwner: "lease_r14_21", Status: "done", Dispatched: true, DispatchedAt: nowTS,
			Receipt: im.Receipt{MessageID: msgID, BotMemberID: botID, Phase: &working, UpdatedAt: nowTS},
			Meta:    im.ReceiptMeta{MessageID: msgID, BotMemberID: botID, IsRemote: true, HopCount: 7},
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		ackPath := filepath.Join(ackDir, intentID+".json")
		if err := os.WriteFile(ackPath, raw, 0o600); err != nil {
			t.Fatalf("write ack: %v", err)
		}

		reconciled, rerr := store.ReconcileDurableWakeAcksForLease(ctx, "new_lease")
		if rerr != nil || reconciled != 1 {
			t.Fatalf("canonical control failed: reconciled=%d err=%v (want 1, nil)", reconciled, rerr)
		}
		dbCheck := openTestSQLiteAtPath(t, dbPath)
		defer func() { _ = dbCheck.Close() }()
		var st string
		_ = dbCheck.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, intentID).Scan(&st)
		if st != "done" {
			t.Fatalf("canonical control expected status='done', got %q", st)
		}
		var isRem, hops int
		if err := dbCheck.Reader().QueryRowContext(ctx, `SELECT is_remote, hop_count FROM im_receipt_meta WHERE message_id = ? AND bot_member_id = ?`, msgID, botID).Scan(&isRem, &hops); err != nil {
			t.Fatalf("read im_receipt_meta: %v", err)
		}
		if isRem != 1 || hops != 7 {
			t.Fatalf("canonical control provenance mismatch: got is_remote=%d hop_count=%d (want 1, 7)", isRem, hops)
		}
		if _, statErr := os.Stat(ackPath); !os.IsNotExist(statErr) {
			t.Fatalf("canonical control expected ack cleanup, statErr=%v", statErr)
		}
	})
}
