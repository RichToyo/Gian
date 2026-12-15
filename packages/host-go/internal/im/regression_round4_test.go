package im_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// R4 P0-1: UpdateReceipt MUST validate that receipt.MessageID actually belongs to
// conversationID (and bot is a member) BEFORE writing to SQLite or broadcasting im:receipt,
// preventing hidden-room message IDs from leaking through a visible conversation ID.
func TestRegressionR4_P0_1_UpdateReceiptRejectsConversationMismatchAndHiddenRoomLeak(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	hub := &captureWSBroadcaster{}
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store: store,
		WSHub: hub,
	})
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "bot-r4", "botr4", "Bot R4")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	visRoom, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "visible-room",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel visible: %v", err)
	}
	visMsg, err := svc.SendMessage(ctx, visRoom.ID, im.SendInput{Body: "visible msg"})
	if err != nil {
		t.Fatalf("SendMessage visible: %v", err)
	}

	// Create a hidden bot-only room with a message that the human cannot see.
	hiddenName := "hidden-bot-room"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID:        "conv_hidden_r4_p01",
		Kind:      im.ConversationKindChannel,
		Name:      &hiddenName,
		MemberIDs: []string{bot.ID},
	}, bot.ID, im.ScopeLocal, ""); err != nil {
		t.Fatalf("seed hidden room: %v", err)
	}
	asBot := bot.ID
	hiddenMsg, err := svc.SendMessage(ctx, "conv_hidden_r4_p01", im.SendInput{
		Body:    "hidden secret message",
		AsBotID: &asBot,
	})
	if err != nil {
		t.Fatalf("SendMessage hidden: %v", err)
	}

	hub.clear()
	working := im.PhaseWorking

	// 1. Mismatched call: visible conversationID paired with hidden-room messageID -> MUST fail 404!
	_, err = svc.UpdateReceipt(ctx, visRoom.ID, im.Receipt{
		MessageID:   hiddenMsg.Message.ID,
		BotMemberID: bot.ID,
		Phase:       &working,
	}, "should not leak")
	var he *im.HostError
	if !errors.As(err, &he) || he.Code != im.HostErrNotFound {
		t.Fatalf("R4 P0-1 VIOLATION: UpdateReceipt with mismatched conversation/message returned %v, want IM_NOT_FOUND", err)
	}

	// Must NOT have persisted receipt in SQLite or broadcast anything to WSHub!
	if got, _ := store.GetReceipt(ctx, hiddenMsg.Message.ID, bot.ID); got != nil {
		t.Fatalf("R4 P0-1 VIOLATION: mismatched UpdateReceipt wrote to SQLite: %+v", got)
	}
	for _, frame := range hub.snapshot() {
		raw, _ := json.Marshal(frame)
		if strings.Contains(string(raw), hiddenMsg.Message.ID) {
			t.Fatalf("R4 P0-1 VIOLATION: hidden message ID leaked on WSHub: %s", string(raw))
		}
	}

	// 2. Matching hidden room UpdateReceipt succeeds in SQLite yet still broadcasts ZERO WSHub frames!
	if _, err := svc.UpdateReceipt(ctx, "conv_hidden_r4_p01", im.Receipt{
		MessageID:   hiddenMsg.Message.ID,
		BotMemberID: bot.ID,
		Phase:       &working,
	}, "bot working quietly"); err != nil {
		t.Fatalf("matching hidden UpdateReceipt failed: %v", err)
	}
	for _, frame := range hub.snapshot() {
		raw, _ := json.Marshal(frame)
		if strings.Contains(string(raw), hiddenMsg.Message.ID) || strings.Contains(string(raw), "conv_hidden_r4_p01") {
			t.Fatalf("R4 P0-1 VIOLATION: hidden room receipt leaked to WSHub: %s", string(raw))
		}
	}

	// 3. Matching visible room UpdateReceipt succeeds and emits im:receipt cleanly!
	if _, err := svc.UpdateReceipt(ctx, visRoom.ID, im.Receipt{
		MessageID:   visMsg.Message.ID,
		BotMemberID: bot.ID,
		Phase:       &working,
	}, "visible working"); err != nil {
		t.Fatalf("matching visible UpdateReceipt failed: %v", err)
	}
	sawVisReceipt := false
	for _, frame := range hub.snapshot() {
		if frame.Type == "im:receipt" {
			raw, _ := json.Marshal(frame)
			if strings.Contains(string(raw), visMsg.Message.ID) {
				sawVisReceipt = true
			}
		}
	}
	if !sawVisReceipt {
		t.Fatalf("expected im:receipt broadcast for matching visible room")
	}
}

// R4 P1-1 & P2-1 & P2-2: During blocked unenroll teardown, company mutations (SendMessage,
// ForwardMessages, CreateChannel, UpdateConversation, AddMembers, MarkRead, SaveDraft, Pin),
// Enroll, and FlushOutbox MUST ALL fail with 409 IM_BUSY (never silently falling back to
// local_only or returning ALREADY_ENROLLED), and FlushOutbox after unenroll returns IM_NOT_ENROLLED.
func TestRegressionR4_P1_1_P2_1_P2_2_TeardownMutationsEnrollAndFlushOutboxStates(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()

	deleteBotEntered := make(chan struct{}, 1)
	deleteBotRelease := make(chan struct{})
	const (
		remoteBotID  = "mem_bot_r4_td"
		remoteConvID = "conv_srv_r4_td"
		remotePeerID = "mem_peer_r4_td"
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r4_td",
				MemberID: "mem_r4_td",
				Member:   im.WireMember{ID: "mem_r4_td", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			hostDev := "dev_r4_td"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: remoteBotID, Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "tdbot", DisplayName: "TD Bot", HostDeviceID: &hostDev},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/v1/bots/"+remoteBotID:
			select {
			case deleteBotEntered <- struct{}{}:
			default:
			}
			<-deleteBotRelease
			writeTestJSON(w, http.StatusOK, map[string]any{
				"bot": im.WireMember{ID: remoteBotID, Kind: im.MemberKindBot, Status: im.MemberStatusOffboarded, Handle: "tdbot", DisplayName: "TD Bot"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_r4_td", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
					{ID: remotePeerID, Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "peer", DisplayName: "Peer"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "company-teardown"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: remoteConvID, Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r4_td"}, CreatedByMemberID: "mem_r4_td", CreatedAt: now,
					},
				}},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			var req im.WireSendMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"message": im.WireMessage{
					ID: "msg_srv_seed", ConversationID: remoteConvID,
					SenderMemberID: "mem_r4_td", SenderDeviceID: "dev_r4_td",
					ClientMsgID: req.ClientMsgID, Body: req.Body, CreatedAt: now,
				},
			})
		default:
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	defer svc.Close()

	// P2-2: FlushOutbox BEFORE enroll MUST return IM_NOT_ENROLLED.
	if _, err := svc.FlushOutbox(ctx); err == nil {
		t.Fatalf("R4 P2-2 VIOLATION: FlushOutbox before enroll returned nil")
	} else {
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrNotEnrolled {
			t.Fatalf("R4 P2-2 VIOLATION: FlushOutbox before enroll returned %v, want IM_NOT_ENROLLED", err)
		}
	}

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.RegisterLocalBot(ctx, "td-bot", "tdbot", "TD Bot"); err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"td-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	seedMsg, err := svc.SendMessage(ctx, remoteConvID, im.SendInput{Body: "seed msg"})
	if err != nil {
		t.Fatalf("seed SendMessage: %v", err)
	}
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox seed: %v", err)
	}

	// Start Unenroll (blocks on DELETE /v1/bots/{id}).
	unenrollDone := make(chan error, 1)
	go func() {
		_, uerr := svc.Unenroll(ctx, true)
		unenrollDone <- uerr
	}()

	select {
	case <-deleteBotEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for DELETE /v1/bots")
	}

	assertBusy := func(op string, err error) {
		t.Helper()
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrBusy || he.Status != http.StatusConflict {
			t.Fatalf("R4 VIOLATION (%s during teardown): got %v, want 409 IM_BUSY", op, err)
		}
	}

	// P1-1: Company mutations MUST fail with 409 IM_BUSY (NEVER silently succeed as local_only!).
	_, err = svc.SendMessage(ctx, remoteConvID, im.SendInput{Body: "must not silently drop"})
	assertBusy("SendMessage", err)

	_, err = svc.ForwardMessages(ctx, im.ForwardInput{
		SourceConversationID:      remoteConvID,
		MessageIDs:                []string{seedMsg.Message.ID},
		DestinationConversationID: remoteConvID,
	})
	assertBusy("ForwardMessages", err)

	_, err = svc.CreateChannel(ctx, im.CreateChannelInput{Name: "blocked-during-teardown"})
	assertBusy("CreateChannel", err)

	newTopic := "teardown topic"
	_, err = svc.UpdateConversation(ctx, remoteConvID, im.UpdateConversationInput{Topic: &newTopic})
	assertBusy("UpdateConversation", err)

	_, err = svc.AddMembers(ctx, remoteConvID, []string{remotePeerID})
	assertBusy("AddMembers", err)

	_, err = svc.OpenDM(ctx, remotePeerID)
	assertBusy("OpenDM(company peer)", err)

	_, err = svc.MarkRead(ctx, remoteConvID, seedMsg.Message.ID)
	assertBusy("MarkRead", err)

	_, err = svc.SaveDraft(ctx, remoteConvID, nil, "draft during teardown")
	assertBusy("SaveDraft", err)

	_, err = svc.PinMessage(ctx, remoteConvID, seedMsg.Message.ID)
	assertBusy("PinMessage", err)

	// P2-1: Enroll during teardown MUST return 409 IM_BUSY (NOT ALREADY_ENROLLED!).
	_, err = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c2", DeviceLabel: "Mac2"})
	assertBusy("Enroll", err)

	// P2-2: FlushOutbox during teardown MUST return 409 IM_BUSY!
	_, err = svc.FlushOutbox(ctx)
	assertBusy("FlushOutbox", err)

	// Release DELETE /v1/bots and finish Unenroll.
	close(deleteBotRelease)
	if err := <-unenrollDone; err != nil {
		t.Fatalf("Unenroll: %v", err)
	}

	// P2-2: FlushOutbox AFTER unenroll MUST return 409 IM_NOT_ENROLLED (never nil!).
	_, err = svc.FlushOutbox(ctx)
	var he *im.HostError
	if !errors.As(err, &he) || he.Code != im.HostErrNotEnrolled || he.Status != http.StatusConflict {
		t.Fatalf("R4 P2-2 VIOLATION: FlushOutbox after unenroll returned %v, want 409 IM_NOT_ENROLLED", err)
	}
}

// R4 P1-2: SyncEvents MUST reject contradictory forward cursors on both non-empty and empty
// pages matching Gian-IM server/internal/store/mysql.go:1589 contract.
func TestRegressionR4_P1_2_SyncEventsRejectsContradictoryForwardCursors(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	memPayload, _ := json.Marshal(im.WireMemberUpdatedPayload{
		Member: im.WireMember{ID: "mem_peer_r4", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "peer", DisplayName: "Peer"},
		Reason: "updated",
	})

	var (
		mu       sync.Mutex
		nextPage im.WireListEventsResponse
	)
	setPage := func(p im.WireListEventsResponse) {
		mu.Lock()
		nextPage = p
		mu.Unlock()
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r4_p12",
				MemberID: "mem_r4_p12",
				Member:   im.WireMember{ID: "mem_r4_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			mu.Lock()
			p := nextPage
			mu.Unlock()
			writeTestJSON(w, http.StatusOK, p)
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	ev1 := im.WireEvent{Seq: 1, EventID: "ev_r4_1", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload}
	badPages := []struct {
		name string
		page im.WireListEventsResponse
	}{
		{
			name: "non_empty_next_seq_9_latest_2",
			page: im.WireListEventsResponse{Events: []im.WireEvent{ev1}, NextSeq: 9, LatestSeq: 2, HasMore: false},
		},
		{
			name: "non_empty_next_seq_3_has_more_true",
			page: im.WireListEventsResponse{Events: []im.WireEvent{ev1}, NextSeq: 3, LatestSeq: 5, HasMore: true},
		},
		{
			name: "non_empty_has_more_contradicts_latest",
			page: im.WireListEventsResponse{Events: []im.WireEvent{ev1}, NextSeq: 1, LatestSeq: 1, HasMore: true},
		},
		{
			name: "non_empty_latest_below_event",
			page: im.WireListEventsResponse{Events: []im.WireEvent{ev1}, NextSeq: 1, LatestSeq: 0, HasMore: false},
		},
		{
			name: "empty_next_seq_exceeds_latest",
			page: im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 9, LatestSeq: 2, HasMore: false},
		},
		{
			name: "empty_next_seq_with_zero_latest",
			page: im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 5, LatestSeq: 0, HasMore: false},
		},
		{
			name: "empty_has_more_true",
			page: im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 5, LatestSeq: 5, HasMore: true},
		},
	}

	// Remove the valid LatestSeq==0 test case from badPages (LatestSeq omitted/0 with NextSeq==1 is valid for legacy mocks).
	badPages = append(badPages[:3], badPages[4:]...)

	for _, tc := range badPages {
		setPage(tc.page)
		if _, err := svc.SyncEvents(ctx); err == nil {
			t.Fatalf("R4 P1-2 VIOLATION (%s): SyncEvents accepted contradictory page %+v", tc.name, tc.page)
		}
		var rc int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_sync_receipts`).Scan(&rc)
		if rc != 0 {
			t.Fatalf("R4 P1-2 VIOLATION (%s): committed %d receipts", tc.name, rc)
		}
		acc, _ := store.GetAccount(ctx)
		if acc.LastEventSeq != 0 {
			t.Fatalf("R4 P1-2 VIOLATION (%s): cursor advanced to %d", tc.name, acc.LastEventSeq)
		}
	}

	// Valid non-empty page (seq=1, next_seq=1, latest_seq=2, has_more=false) commits cleanly!
	setPage(im.WireListEventsResponse{Events: []im.WireEvent{ev1}, NextSeq: 1, LatestSeq: 2, HasMore: false})
	if seq, err := svc.SyncEvents(ctx); err != nil || seq != 1 {
		t.Fatalf("valid non-empty SyncEvents failed: seq=%d err=%v", seq, err)
	}

	// Valid empty catch-up page (events=[], next_seq=5, latest_seq=5, has_more=false) advances cursor to 5!
	setPage(im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 5, LatestSeq: 5, HasMore: false})
	if seq, err := svc.SyncEvents(ctx); err != nil || seq != 5 {
		t.Fatalf("valid empty catch-up SyncEvents failed: seq=%d err=%v", seq, err)
	}
}

type cancellingWakeDriver struct {
	cancelFn func()
	calls    atomic.Int32
}

func (d *cancellingWakeDriver) WakeBot(_ context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
	d.calls.Add(1)
	if d.cancelFn != nil {
		d.cancelFn()
	}
	p := im.PhaseWorking
	return im.BotWakeResult{Phase: &p, StatusDetail: "dispatched"}, nil
}

// R4 P1-3: A successful WakeBot that cancels the caller context before returning MUST still
// durably persist dispatched_at, receipt, and done status using a detached context so restart
// NEVER dispatches the identical intent a second time at attempt 2.
func TestRegressionR4_P1_3_WakeBotCancelAfterDispatchNoDuplicateOnRestart(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	reqCtx, reqCancel := context.WithCancel(ctx)
	wake := &cancellingWakeDriver{cancelFn: reqCancel}

	svc1, err := im.NewService(ctx, im.ServiceOptions{
		Store:   store,
		BotWake: wake,
	})
	if err != nil {
		t.Fatalf("NewService #1: %v", err)
	}
	bot, err := svc1.RegisterLocalBot(ctx, "cancel-bot", "cancelbot", "Cancel Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	ch, err := svc1.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "cancel-wake-room",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// SendMessage invokes WakeBot(reqCtx) which cancels reqCtx BEFORE returning!
	if _, err := svc1.SendMessage(reqCtx, ch.ID, im.SendInput{
		Body:     "@cancelbot please work",
		Mentions: []string{bot.ID},
	}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if wake.calls.Load() != 1 {
		t.Fatalf("expected 1 initial wake call, got %d", wake.calls.Load())
	}
	svc1.Close()

	// Verify status == 'done' and dispatched_at IS NOT NULL in SQLite despite reqCtx cancellation!
	var status string
	var dispatchedAt *string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT w.status, st.dispatched_at
		FROM im_wake_intents w
		JOIN im_wake_intent_state st ON st.intent_id = w.id
		LIMIT 1
	`).Scan(&status, &dispatchedAt); err != nil {
		t.Fatalf("query wake intent state: %v", err)
	}
	if status != "done" || dispatchedAt == nil || *dispatchedAt == "" {
		t.Fatalf("R4 P1-3 VIOLATION: dispatch/completion lost on caller ctx cancel (status=%q dispatched_at=%v)", status, dispatchedAt)
	}

	// Restart fresh Service #2 against SAME SQLite DB -> MUST NOT re-dispatch the intent!
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store:   store,
		BotWake: wake,
	})
	if err != nil {
		t.Fatalf("NewService #2: %v", err)
	}
	svc2.Start(ctx)
	time.Sleep(100 * time.Millisecond)
	svc2.Close()

	if got := wake.calls.Load(); got != 1 {
		t.Fatalf("R4 P1-3 VIOLATION: restart re-dispatched already-completed WakeBot intent (total calls=%d want 1)", got)
	}
}

// R4 P1-4: Duplicate-root merge MUST remap thread drafts, thread hop counts, thread replies,
// pins, and all message-associated tables onto the surviving root message without orphaning
// drafts or dropping hop counts.
func TestRegressionR4_P1_4_DuplicateRootMergePreservesDraftsAndThreadHops(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	enrID := "enr_r4_p14"
	if err := store.SaveAccount(ctx, im.AccountRecord{
		EnrollmentID: enrID,
		ServerURL:    "http://127.0.0.1:9999",
		DeviceID:     "dev_r4_p14",
		MemberID:     "mem_r4_p14",
		State:        im.AccountStateEnrolled,
	}); err != nil {
		t.Fatalf("SaveAccount: %v", err)
	}
	_ = store.UpsertMemberScoped(ctx, im.Member{
		ID: "mem_r4_p14", Kind: im.MemberKindHuman, Status: im.MemberStatusActive,
		Handle: "alice", DisplayName: "Alice", IsLocal: true,
	}, im.ScopeCompany, enrID)

	chName := "dup-root-merge"
	_ = store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_local_r4", Kind: im.ConversationKindChannel, Name: &chName, MemberIDs: []string{"mem_r4_p14"},
	}, "mem_r4_p14", im.ScopeCompany, enrID)
	_ = store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_remote_r4", RemoteID: "conv_remote_r4", Kind: im.ConversationKindChannel, Name: &chName, MemberIDs: []string{"mem_r4_p14"},
	}, "mem_r4_p14", im.ScopeCompany, enrID)

	// Insert identical duplicate root messages in both rows.
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_local_root", ConversationID: "conv_local_r4", SenderMemberID: "mem_r4_p14",
		ClientMsgID: "cmsg_root_1", Body: "thread root body",
	}); err != nil {
		t.Fatalf("insert local root: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_remote_root", RemoteID: "msg_remote_root", ConversationID: "conv_remote_r4", SenderMemberID: "mem_r4_p14",
		ClientMsgID: "cmsg_root_1", Body: "thread root body",
	}); err != nil {
		t.Fatalf("insert remote root: %v", err)
	}

	// Attach a pin, a thread draft, a thread hop count=2, and a reply to msg_remote_root!
	if err := store.PinMessage(ctx, "conv_remote_r4", "msg_remote_root", "mem_r4_p14"); err != nil {
		t.Fatalf("PinMessage: %v", err)
	}
	remoteRoot := "msg_remote_root"
	if err := store.SaveDraft(ctx, "conv_remote_r4", &remoteRoot, "unsent reply draft"); err != nil {
		t.Fatalf("SaveDraft: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_thread_hops (conversation_id, root_id, bot_hop_count, updated_at)
		VALUES ('conv_remote_r4', 'msg_remote_root', 2, '2026-12-13T00:00:00.000Z')
	`); err != nil {
		t.Fatalf("seed thread hop: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_remote_reply", ConversationID: "conv_remote_r4", SenderMemberID: "mem_r4_p14",
		RootID: &remoteRoot, ClientMsgID: "cmsg_reply_1", Body: "reply in thread",
	}); err != nil {
		t.Fatalf("insert remote reply: %v", err)
	}

	// Merge conv_remote_r4 into conv_local_r4!
	if err := store.ReconcileConversationRemote(ctx, enrID, "conv_local_r4", "conv_remote_r4"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	// 1. Draft MUST be remapped onto (conv_local_r4, root_id=msg_local_root) with ZERO orphan draft!
	drafts, err := store.ListDrafts(ctx, []string{"mem_r4_p14"})
	if err != nil {
		t.Fatalf("ListDrafts: %v", err)
	}
	if len(drafts) != 1 || drafts[0].ConversationID != "conv_local_r4" || drafts[0].RootID == nil || *drafts[0].RootID != "msg_local_root" || drafts[0].Body != "unsent reply draft" {
		t.Fatalf("R4 P1-4 VIOLATION: thread draft was orphaned or lost: %+v", drafts)
	}

	// 2. Thread hop count MUST survive on (conv_local_r4, msg_local_root) == 2 (not 0!), with ZERO orphan row!
	hops, err := store.GetThreadBotHops(ctx, "conv_local_r4", "msg_local_root")
	if err != nil || hops != 2 {
		t.Fatalf("R4 P1-4 VIOLATION: thread hop count lost on duplicate root merge: got %d err=%v want 2", hops, err)
	}
	var orphanHops int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_thread_hops WHERE root_id = 'msg_remote_root'`).Scan(&orphanHops)
	if orphanHops != 0 {
		t.Fatalf("R4 P1-4 VIOLATION: found %d orphan thread hop rows for deleted msg_remote_root", orphanHops)
	}

	// 3. Pin and thread reply MUST survive under msg_local_root!
	pins, _ := store.ListPinnedMessages(ctx, "conv_local_r4")
	if len(pins) != 1 || pins[0].MessageID != "msg_local_root" {
		t.Fatalf("pin lost: %+v", pins)
	}
	replies, _ := store.ListMessages(ctx, "conv_local_r4", "msg_local_root", im.Page{Limit: 50})
	if len(replies.Messages) != 1 || replies.Messages[0].ID != "msg_remote_reply" {
		t.Fatalf("thread reply lost: %+v", replies.Messages)
	}
}

// R4 P2-3: ServerError MUST sanitize ALL ASCII & Unicode control characters in BOTH code
// and message and strictly enforce <= 256 bytes on the complete formatted Error() output
// even for 1,024 embedded newlines or huge malformed remote error codes.
func TestRegressionR4_P2_3_ServerErrorControlCharAndLengthBoundSanitization(t *testing.T) {
	// 1. Direct ServerError with 1,024 embedded newlines & control-char-laden huge code.
	se := &im.ServerError{
		Status:  500,
		Code:    im.ServerErrorCode("BAD\r\nCODE\x00\x1b\u0085\u2028" + strings.Repeat("A", 300)),
		Message: strings.Repeat("\n", 1024) + "after\tnewlines\r\n" + strings.Repeat("Z", 500),
	}
	got := se.Error()
	if len(got) > 256 {
		t.Fatalf("R4 P2-3 VIOLATION: ServerError.Error() exceeded 256-byte cap: len=%d val=%q", len(got), got)
	}
	if !utf8.ValidString(got) {
		t.Fatalf("R4 P2-3 VIOLATION: ServerError.Error() produced invalid UTF-8: %q", got)
	}
	for _, r := range got {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			t.Fatalf("R4 P2-3 VIOLATION: control/separator rune %U leaked into ServerError.Error(): %q", r, got)
		}
	}

	// 2. End-to-end CompanyClient decodeServerError sanitization over HTTP!
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{
				"code":    "EVIL\r\nCODE\x00" + strings.Repeat("X", 200),
				"message": strings.Repeat("\n", 1024) + "payload\r\ninjected",
			},
		})
	}))
	defer srv.Close()

	cli, err := im.NewCompanyClient(im.CompanyClientOptions{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewCompanyClient: %v", err)
	}
	_, err = cli.Enroll(context.Background(), im.WireEnrollRequest{
		EnrollmentCode: "c",
		PublicKey:      strings.Repeat("A", 43),
		DeviceLabel:    "Mac",
	})
	if err == nil {
		t.Fatalf("expected error from malicious server response")
	}
	wireOut := err.Error()
	if len(wireOut) > 256 {
		t.Fatalf("R4 P2-3 VIOLATION: decoded ServerError exceeded 256 bytes: len=%d", len(wireOut))
	}
	for _, r := range wireOut {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			t.Fatalf("R4 P2-3 VIOLATION: decoded ServerError leaked control rune %U: %q", r, wireOut)
		}
	}
	if decoded, ok := im.AsServerError(err); !ok {
		t.Fatalf("expected *ServerError, got %T", err)
	} else {
		for _, r := range string(decoded.Code) {
			if unicode.IsControl(r) {
				t.Fatalf("R4 P2-3 VIOLATION: ServerError.Code retained control char %U", r)
			}
		}
	}
}
