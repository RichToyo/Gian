package im_test

import (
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
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

type captureWSBroadcaster struct {
	mu   sync.Mutex
	msgs []ws.OutboundMessage
}

func (c *captureWSBroadcaster) Broadcast(msg ws.OutboundMessage) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.msgs = append(c.msgs, msg)
}

func (c *captureWSBroadcaster) snapshot() []ws.OutboundMessage {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]ws.OutboundMessage, len(c.msgs))
	copy(out, c.msgs)
	return out
}

func (c *captureWSBroadcaster) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.msgs = nil
}

// P0-1: Non-human / hidden bot-only room MUST return IM_NOT_FOUND on REST AND MUST NEVER
// broadcast its messages, conversations, read cursors, receipts, working-bar chips, or
// room-scoped events onto the human Desktop UI WSHub.
func TestRegressionR3_P0_1_HiddenNonHumanRoomNeverBroadcastsToWSHub(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	botOnlyConvID := "conv_bot_only_hidden"
	remoteBotID := "mem_bot_alpha_remote"
	otherBotID := "mem_bot_other_remote"
	secretBody := "TOP_SECRET_BOT_ONLY_PAYLOAD_DO_NOT_LEAK"

	convName := "bot-internal-ops"
	convCreatedPayload, _ := json.Marshal(im.WireConversationCreatedPayload{
		Conversation: im.WireConversation{
			ID:                botOnlyConvID,
			Kind:              im.ConversationKindChannel,
			Name:              &convName,
			MemberIDs:         []string{remoteBotID, otherBotID},
			CreatedByMemberID: otherBotID,
			CreatedAt:         now,
		},
		ActorMemberID: otherBotID,
	})
	msgCreatedPayload, _ := json.Marshal(im.WireMessageCreatedPayload{
		Message: im.WireMessage{
			ID:             "msg_hidden_1",
			ConversationID: botOnlyConvID,
			SenderMemberID: otherBotID,
			SenderDeviceID: "dev_other",
			ClientMsgID:    "cmsg_hidden_1",
			Body:           secretBody,
			Mentions:       []string{remoteBotID},
			CreatedAt:      now,
		},
	})
	readUpdatedPayload, _ := json.Marshal(im.WireReadUpdatedPayload{
		ReadCursor: im.WireReadCursor{
			ConversationID: botOnlyConvID,
			MemberID:       otherBotID,
			LastReadAt:     now,
			UpdatedAt:      now,
		},
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r3_p01",
				MemberID: "mem_human_r3_p01",
				Member:   im.WireMember{ID: "mem_human_r3_p01", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			hostDev := "dev_r3_p01"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{
					ID:           remoteBotID,
					Kind:         im.MemberKindBot,
					Status:       im.MemberStatusActive,
					Handle:       "botalpha",
					DisplayName:  "Bot Alpha",
					HostDeviceID: &hostDev,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			hostDev := "dev_r3_p01"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_human_r3_p01", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
					{ID: remoteBotID, Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "botalpha", DisplayName: "Bot Alpha", HostDeviceID: &hostDev},
					{ID: otherBotID, Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "otherbot", DisplayName: "Other Bot"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
				Events: []im.WireEvent{
					{Seq: 1, EventID: "ev_1", Type: im.WireEventConversationCreated, OccurredAt: now, Payload: convCreatedPayload},
					{Seq: 2, EventID: "ev_2", Type: im.WireEventMessageCreated, OccurredAt: now, Payload: msgCreatedPayload},
					{Seq: 3, EventID: "ev_3", Type: im.WireEventReadUpdated, OccurredAt: now, Payload: readUpdatedPayload},
				},
				NextSeq:   3,
				LatestSeq: 3,
				HasMore:   false,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	hub := &captureWSBroadcaster{}
	wake := &stubBotWake{phase: im.PhaseWorking}
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
		WSHub:    hub,
		BotWake:  wake,
	})
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	localBot, err := svc.RegisterLocalBot(ctx, "bot-alpha", "botalpha", "Bot Alpha")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"bot-alpha"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	// Clear setup broadcasts before ingesting hidden room events.
	hub.clear()

	if seq, err := svc.SyncEvents(ctx); err != nil || seq != 3 {
		t.Fatalf("SyncEvents: seq=%d err=%v", seq, err)
	}

	// Local bot IS a member of the hidden room, so BotWakeDriver MUST still wake.
	if wake.count() != 1 {
		t.Fatalf("expected local bot wake in bot-only room, got %d", wake.count())
	}

	// Internal bot reply into hidden room MUST also NEVER leak to WSHub!
	asBot := localBot.ID
	if _, err := svc.SendMessage(ctx, botOnlyConvID, im.SendInput{
		Body:    "BOT_INTERNAL_REPLY_SECRET",
		AsBotID: &asBot,
	}); err != nil {
		t.Fatalf("internal bot send into bot-only room: %v", err)
	}

	// 1. Assert ZERO WSHub broadcasts contain the hidden room ID or either secret payload!
	for _, frame := range hub.snapshot() {
		raw, _ := json.Marshal(frame)
		s := string(raw)
		if strings.Contains(s, botOnlyConvID) || strings.Contains(s, secretBody) || strings.Contains(s, "BOT_INTERNAL_REPLY_SECRET") {
			t.Fatalf("P0-1 VIOLATION: hidden non-human room leaked to WSHub: %s", s)
		}
	}

	// 2. Assert REST reads for hidden room ALL return IM_NOT_FOUND and WorkingBar excludes it.
	if _, err := svc.GetConversation(ctx, botOnlyConvID); err == nil {
		t.Fatalf("P0-1 VIOLATION: GetConversation succeeded on hidden room")
	} else {
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrNotFound {
			t.Fatalf("expected IM_NOT_FOUND, got %v", err)
		}
	}
	if _, err := svc.ListMessages(ctx, botOnlyConvID, im.Page{Limit: 50}); err == nil {
		t.Fatalf("P0-1 VIOLATION: ListMessages succeeded on hidden room")
	}
	if _, err := svc.ListWorkingBar(ctx, botOnlyConvID); err == nil {
		t.Fatalf("P0-1 VIOLATION: ListWorkingBar(hidden) succeeded")
	}
	wbAll, err := svc.ListWorkingBar(ctx, "")
	if err != nil {
		t.Fatalf("ListWorkingBar all: %v", err)
	}
	for _, item := range wbAll {
		if item.ConversationID == botOnlyConvID {
			t.Fatalf("P0-1 VIOLATION: hidden room leaked into global working bar: %+v", item)
		}
	}

	// 3. Contrast: a human-visible room DOES broadcast im:message cleanly to WSHub!
	hub.clear()
	visCh, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "visible-human-room"})
	if err != nil {
		t.Fatalf("CreateChannel visible: %v", err)
	}
	if _, err := svc.SendMessage(ctx, visCh.ID, im.SendInput{Body: "hello human visible"}); err != nil {
		t.Fatalf("SendMessage visible: %v", err)
	}
	sawVisibleMsg := false
	for _, frame := range hub.snapshot() {
		if frame.Type == "im:message" {
			raw, _ := json.Marshal(frame)
			if strings.Contains(string(raw), "hello human visible") {
				sawVisibleMsg = true
			}
		}
	}
	if !sawVisibleMsg {
		t.Fatalf("expected human-visible room message on WSHub")
	}
}

// P0-2: Authenticated human HTTP API MUST reject `as_bot_id` on all endpoints (400),
// create ZERO outbox rows, broadcast ZERO WS events, and refuse human HTTP sends into
// non-human/hidden rooms (404).
func TestRegressionR3_P0_2_HTTPRejectsAsBotIDAndBlocksHiddenRoomSend(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	hub := &captureWSBroadcaster{}
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
		WSHub:    hub,
	})
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "bot-worker", "botworker", "Bot Worker")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	humanRoom, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "human-room",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// Seed a bot-only room without the human owner.
	botOnlyName := "bot-only-room"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID:        "conv_bot_only_p02",
		Kind:      im.ConversationKindChannel,
		Name:      &botOnlyName,
		MemberIDs: []string{bot.ID},
	}, bot.ID, im.ScopeLocal, ""); err != nil {
		t.Fatalf("seed bot-only room: %v", err)
	}

	mux := http.NewServeMux()
	ts := httptest.NewUnstartedServer(mux)
	ts.Start()
	defer ts.Close()
	svc.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: ts.URL,
	})

	hub.clear()
	doPost := func(method, path, payload string) *http.Response {
		req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(payload))
		req.Header.Set("Origin", ts.URL)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return resp
	}

	// 1. Human HTTP POST message with as_bot_id on normal room -> 400!
	r1 := doPost(http.MethodPost, "/api/im/conversations/"+humanRoom.ID+"/messages",
		fmt.Sprintf(`{"body":"impersonate bot","as_bot_id":%q}`, bot.ID))
	r1.Body.Close()
	if r1.StatusCode != http.StatusBadRequest {
		t.Fatalf("P0-2 VIOLATION: HTTP send with as_bot_id on normal room returned %d want 400", r1.StatusCode)
	}

	// 2. Human HTTP POST message with as_bot_id on non-human room -> 400!
	r2 := doPost(http.MethodPost, "/api/im/conversations/conv_bot_only_p02/messages",
		fmt.Sprintf(`{"body":"impersonate into hidden","as_bot_id":%q}`, bot.ID))
	r2.Body.Close()
	if r2.StatusCode != http.StatusBadRequest {
		t.Fatalf("P0-2 VIOLATION: HTTP send with as_bot_id on hidden room returned %d want 400", r2.StatusCode)
	}

	// 3. Human HTTP POST create channel & PATCH update conversation with as_bot_id -> 400!
	r3 := doPost(http.MethodPost, "/api/im/conversations",
		fmt.Sprintf(`{"name":"spoof-ch","as_bot_id":%q}`, bot.ID))
	r3.Body.Close()
	if r3.StatusCode != http.StatusBadRequest {
		t.Fatalf("P0-2 VIOLATION: HTTP CreateChannel with as_bot_id returned %d want 400", r3.StatusCode)
	}
	r4 := doPost(http.MethodPatch, "/api/im/conversations/"+humanRoom.ID,
		fmt.Sprintf(`{"topic":"spoof","as_bot_id":%q}`, bot.ID))
	r4.Body.Close()
	if r4.StatusCode != http.StatusBadRequest {
		t.Fatalf("P0-2 VIOLATION: HTTP UpdateConversation with as_bot_id returned %d want 400", r4.StatusCode)
	}

	// 4. Human HTTP POST message WITHOUT as_bot_id into non-human room -> 404 IM_NOT_FOUND!
	r5 := doPost(http.MethodPost, "/api/im/conversations/conv_bot_only_p02/messages", `{"body":"human sneak in"}`)
	r5.Body.Close()
	if r5.StatusCode != http.StatusNotFound {
		t.Fatalf("P0-2 VIOLATION: HTTP human send into hidden room returned %d want 404", r5.StatusCode)
	}

	// Verify ZERO outbox rows, ZERO messages persisted, ZERO WS broadcasts emitted!
	outboxItems, _ := store.ListOutbox(ctx)
	if len(outboxItems) != 0 {
		t.Fatalf("P0-2 VIOLATION: rejected HTTP as_bot_id created %d outbox rows", len(outboxItems))
	}
	if msgs, _ := store.ListMessages(ctx, humanRoom.ID, "", im.Page{Limit: 50}); len(msgs.Messages) != 0 {
		t.Fatalf("P0-2 VIOLATION: rejected HTTP as_bot_id persisted messages in human room")
	}
	if msgs, _ := store.ListMessages(ctx, "conv_bot_only_p02", "", im.Page{Limit: 50}); len(msgs.Messages) != 0 {
		t.Fatalf("P0-2 VIOLATION: rejected HTTP as_bot_id persisted messages in hidden room")
	}
	if len(hub.snapshot()) != 0 {
		t.Fatalf("P0-2 VIOLATION: rejected HTTP requests emitted %d WS events", len(hub.snapshot()))
	}
}

// P1-1: OpenDM MUST reject disabled/offboarded directory members/bots both for fresh DMs
// and when a cached DM row already exists, across both Service and HTTP layers.
func TestRegressionR3_P1_1_OpenDMRejectsDisabledAndOffboardedMembers(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	// Seed an offboarded human and a disabled local bot.
	if err := store.UpsertMemberScoped(ctx, im.Member{
		ID:          "mem_offboarded_1",
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusOffboarded,
		Handle:      "former",
		DisplayName: "Former Employee",
		IsLocal:     true,
	}, im.ScopeLocal, ""); err != nil {
		t.Fatalf("seed offboarded member: %v", err)
	}
	if err := store.UpsertMemberScoped(ctx, im.Member{
		ID:          "bot_disabled_1",
		Kind:        im.MemberKindBot,
		Status:      im.MemberStatus("disabled"),
		Handle:      "disabledbot",
		DisplayName: "Disabled Bot",
		IsLocal:     true,
	}, im.ScopeLocal, ""); err != nil {
		t.Fatalf("seed disabled bot: %v", err)
	}

	// 1. Fresh OpenDM against offboarded human -> rejected with 409 IM_BUSY.
	if _, err := svc.OpenDM(ctx, "mem_offboarded_1"); err == nil {
		t.Fatalf("P1-1 VIOLATION: OpenDM succeeded for offboarded member")
	} else {
		var he *im.HostError
		if !errors.As(err, &he) || he.Status != http.StatusConflict {
			t.Fatalf("expected 409 conflict on offboarded OpenDM, got %v", err)
		}
	}

	// 2. Fresh OpenDM against disabled bot -> rejected.
	if _, err := svc.OpenDM(ctx, "bot_disabled_1"); err == nil {
		t.Fatalf("P1-1 VIOLATION: OpenDM succeeded for disabled bot")
	}

	// 3. Existing DM with previously active member who is then offboarded -> OpenDM MUST reject!
	activeBot, err := svc.RegisterLocalBot(ctx, "temp-bot", "tempbot", "Temp Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.OpenDM(ctx, activeBot.ID); err != nil {
		t.Fatalf("OpenDM active bot: %v", err)
	}
	activeBot.Status = im.MemberStatusOffboarded
	if err := store.UpsertMemberScoped(ctx, activeBot, im.ScopeLocal, ""); err != nil {
		t.Fatalf("offboard temp bot: %v", err)
	}
	if _, err := svc.OpenDM(ctx, activeBot.ID); err == nil {
		t.Fatalf("P1-1 VIOLATION: OpenDM returned cached DM for now-offboarded bot")
	}

	// 4. HTTP POST /api/im/dm against offboarded member -> 409!
	mux := http.NewServeMux()
	ts := httptest.NewUnstartedServer(mux)
	ts.Start()
	defer ts.Close()
	svc.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: ts.URL,
	})
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/im/dm", strings.NewReader(`{"member_id":"mem_offboarded_1"}`))
	req.Header.Set("Origin", ts.URL)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/im/dm: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("P1-1 VIOLATION: HTTP OpenDM on offboarded member returned %d want 409", resp.StatusCode)
	}
}

// P1-2: Zero next_seq with returned events (or regressive zero next_seq when cursor > 0)
// MUST be rejected BEFORE committing ANY sync receipts or advancing last_event_seq.
func TestRegressionR3_P1_2_RejectZeroAndContradictoryNextSeq(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	memPayload, _ := json.Marshal(im.WireMemberUpdatedPayload{
		Member: im.WireMember{ID: "mem_peer_r3", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "peer", DisplayName: "Peer"},
		Reason: "updated",
	})

	var mode atomic.Int32 // 1=2 events with next_seq=0, 2=valid 1 event next_seq=1, 3=empty page next_seq=0 when cursor=1

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r3_p12",
				MemberID: "mem_r3_p12",
				Member:   im.WireMember{ID: "mem_r3_p12", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			switch mode.Load() {
			case 1:
				// Exact Codex P1-2 repro: 2 events with next_seq == 0!
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
					Events: []im.WireEvent{
						{Seq: 1, EventID: "ev_zero_1", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
						{Seq: 2, EventID: "ev_zero_2", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
					},
					NextSeq: 0,
					HasMore: false,
				})
			case 2:
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
					Events: []im.WireEvent{
						{Seq: 1, EventID: "ev_ok_1", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
					},
					NextSeq: 1,
					HasMore: false,
				})
			case 3:
				// Regressive next_seq == 0 after cursor == 1.
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
					Events:  []im.WireEvent{},
					NextSeq: 0,
					HasMore: false,
				})
			}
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

	// 1. 2 events with next_seq == 0 -> MUST fail, 0 receipts committed, checkpoint == 0!
	mode.Store(1)
	if _, err := svc.SyncEvents(ctx); err == nil {
		t.Fatalf("P1-2 VIOLATION: SyncEvents accepted next_seq=0 with 2 events")
	}
	var receiptCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_sync_receipts`).Scan(&receiptCount)
	if receiptCount != 0 {
		t.Fatalf("P1-2 VIOLATION: committed %d receipts despite next_seq=0", receiptCount)
	}
	acc, _ := store.GetAccount(ctx)
	if acc.LastEventSeq != 0 {
		t.Fatalf("P1-2 VIOLATION: checkpoint advanced to %d despite next_seq=0", acc.LastEventSeq)
	}

	// 2. Valid page seq=1, next_seq=1 advances checkpoint to 1.
	mode.Store(2)
	if seq, err := svc.SyncEvents(ctx); err != nil || seq != 1 {
		t.Fatalf("valid SyncEvents failed: seq=%d err=%v", seq, err)
	}

	// 3. Subsequent page with next_seq=0 when cursor=1 -> MUST fail and keep checkpoint == 1!
	mode.Store(3)
	if _, err := svc.SyncEvents(ctx); err == nil {
		t.Fatalf("P1-2 VIOLATION: SyncEvents accepted regressive next_seq=0 when cursor=1")
	}
	acc, _ = store.GetAccount(ctx)
	if acc.LastEventSeq != 1 {
		t.Fatalf("P1-2 VIOLATION: checkpoint altered to %d", acc.LastEventSeq)
	}
}

// P1-3: Merging a competing conversation with an identical duplicate message MUST preserve
// any pin attached to the duplicate message (never losing it to ON DELETE CASCADE).
func TestRegressionR3_P1_3_DuplicateMergePreservesPin(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	enrID := "enr_r3_p13"
	if err := store.SaveAccount(ctx, im.AccountRecord{
		EnrollmentID: enrID,
		ServerURL:    "http://127.0.0.1:9999",
		DeviceID:     "dev_r3_p13",
		MemberID:     "mem_r3_p13",
		State:        im.AccountStateEnrolled,
	}); err != nil {
		t.Fatalf("SaveAccount: %v", err)
	}
	_ = store.UpsertMemberScoped(ctx, im.Member{
		ID: "mem_r3_p13", Kind: im.MemberKindHuman, Status: im.MemberStatusActive,
		Handle: "alice", DisplayName: "Alice", IsLocal: true,
	}, im.ScopeCompany, enrID)

	chName := "pinned-merge"
	_ = store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_local_pin", Kind: im.ConversationKindChannel, Name: &chName, MemberIDs: []string{"mem_r3_p13"},
	}, "mem_r3_p13", im.ScopeCompany, enrID)
	_ = store.UpsertConversationScoped(ctx, im.Conversation{
		ID: "conv_remote_pin", RemoteID: "conv_remote_pin", Kind: im.ConversationKindChannel, Name: &chName, MemberIDs: []string{"mem_r3_p13"},
	}, "mem_r3_p13", im.ScopeCompany, enrID)

	// Insert identical duplicate messages in both rows (same sender, client_msg_id, body).
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_local_keep", ConversationID: "conv_local_pin", SenderMemberID: "mem_r3_p13",
		ClientMsgID: "cmsg_dup_pin", Body: "important announcement",
	}); err != nil {
		t.Fatalf("insert local msg: %v", err)
	}
	if _, err := store.InsertMessage(ctx, im.Message{
		ID: "msg_remote_dup", RemoteID: "msg_remote_dup", ConversationID: "conv_remote_pin", SenderMemberID: "mem_r3_p13",
		ClientMsgID: "cmsg_dup_pin", Body: "important announcement",
	}); err != nil {
		t.Fatalf("insert remote dup msg: %v", err)
	}

	// Pin the duplicate row on conv_remote_pin BEFORE merge!
	if err := store.PinMessage(ctx, "conv_remote_pin", "msg_remote_dup", "mem_r3_p13"); err != nil {
		t.Fatalf("PinMessage on duplicate: %v", err)
	}

	// Merge conv_remote_pin into conv_local_pin -> deletes msg_remote_dup, MUST preserve pin on msg_local_keep!
	if err := store.ReconcileConversationRemote(ctx, enrID, "conv_local_pin", "conv_remote_pin"); err != nil {
		t.Fatalf("ReconcileConversationRemote: %v", err)
	}

	pins, err := store.ListPinnedMessages(ctx, "conv_local_pin")
	if err != nil {
		t.Fatalf("ListPinnedMessages: %v", err)
	}
	if len(pins) != 1 || pins[0].MessageID != "msg_local_keep" || pins[0].Message.Body != "important announcement" {
		t.Fatalf("P1-3 VIOLATION: pin was lost during duplicate message merge: %+v", pins)
	}
}

// P1-4: TrustedRoot confinement MUST reject `..` ancestor traversal, sibling prefix traps
// (`/root` vs `/root-evil`), symlinked ancestors of TrustedRoot itself, and symlinks inside
// TrustedRoot pointing to ancestors.
func TestRegressionR3_P1_4_TrustedRootAncestorTraversalRejected(t *testing.T) {
	base := t.TempDir()
	trustedRoot := filepath.Join(base, "root")
	siblingEvil := filepath.Join(base, "root-evil")
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(trustedRoot, "sub"), 0o700); err != nil {
		t.Fatalf("mkdir trustedRoot: %v", err)
	}
	if err := os.MkdirAll(siblingEvil, 0o700); err != nil {
		t.Fatalf("mkdir siblingEvil: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(outside, "sub"), 0o700); err != nil {
		t.Fatalf("mkdir outside/sub: %v", err)
	}
	// Symlinked ancestor of a fake TrustedRoot: base/linked -> outside.
	linkedAncestor := filepath.Join(base, "linked")
	if err := os.Symlink(outside, linkedAncestor); err != nil {
		t.Fatalf("symlink linkedAncestor: %v", err)
	}
	// Symlink inside TrustedRoot pointing to ancestor base: trustedRoot/up -> base.
	symlinkToAncestor := filepath.Join(trustedRoot, "up")
	if err := os.Symlink(base, symlinkToAncestor); err != nil {
		t.Fatalf("symlink up: %v", err)
	}

	master := make([]byte, 32)
	for i := range master {
		master[i] = byte(0x33 + i)
	}
	vault, _ := im.NewAEADKeyVault(master)
	pair, _ := im.GenerateIdentityKeyPair()

	cases := []struct {
		name        string
		trustedRoot string
		targetPath  string
	}{
		{"dotdot_escape", trustedRoot, filepath.Join(trustedRoot, "sub", "..", "..", "root-evil", "key.json")},
		{"dotdot_inside_raw", trustedRoot, trustedRoot + "/sub/../key.json"},
		{"sibling_prefix_trap", trustedRoot, filepath.Join(siblingEvil, "key.json")},
		{"symlink_ancestor_of_trusted_root", filepath.Join(linkedAncestor, "sub"), filepath.Join(linkedAncestor, "sub", "key.json")},
		{"symlink_inside_root_to_ancestor", trustedRoot, filepath.Join(symlinkToAncestor, "root-evil", "key.json")},
		{"target_equals_trusted_root", trustedRoot, trustedRoot},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ks := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
				Path:        tc.targetPath,
				TrustedRoot: tc.trustedRoot,
				Vault:       vault,
			})
			if err := ks.Save(pair); !errors.Is(err, im.ErrUnsafeKeyPath) {
				t.Fatalf("P1-4 VIOLATION (%s): expected ErrUnsafeKeyPath, got %v", tc.name, err)
			}
		})
	}

	// Legitimate confined path inside TrustedRoot MUST succeed!
	goodPath := filepath.Join(trustedRoot, "sub", "device-key.json")
	goodKS := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:        goodPath,
		TrustedRoot: trustedRoot,
		Vault:       vault,
	})
	if err := goodKS.Save(pair); err != nil {
		t.Fatalf("valid confined key save failed: %v", err)
	}
	if _, err := goodKS.Load(); err != nil {
		t.Fatalf("valid confined key load failed: %v", err)
	}
}

type mutableTranslator struct {
	mu      sync.Mutex
	enabled bool
	fn      func(body string) string
}

func (m *mutableTranslator) TranslateOutgoing(_ context.Context, _, body string) (string, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.enabled || m.fn == nil {
		return body, false, nil
	}
	out := m.fn(body)
	return out, out != body, nil
}

// P1-5: Canonical idempotency fingerprint MUST hash the caller's original request body so:
//   - Retrying the exact same original body succeeds idempotently even if translation drifts or turns off;
//   - Reusing the same client_msg_id with a different original body (even if it translates identically
//     or equals the prior translated wire text) fails with 409 IM_IDEMPOTENCY_CONFLICT.
func TestRegressionR3_P1_5_TranslatedBodyIdempotencyConflictAndRetry(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	tr := &mutableTranslator{
		enabled: true,
		fn: func(body string) string {
			if body == "good morning" || body == "hello there" {
				return "bonjour"
			}
			return body
		},
	}
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:      store,
		Translator: tr,
	})
	defer svc.Close()

	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "translated-idemp"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// 1. Initial send: original "good morning" -> translated wire body "bonjour".
	res1, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
		ClientMsgID: "cmsg-trans-1",
		Body:        "good morning",
	})
	if err != nil {
		t.Fatalf("initial translated send: %v", err)
	}
	if res1.Message.Body != "bonjour" {
		t.Fatalf("expected translated body 'bonjour', got %q", res1.Message.Body)
	}

	// 2. Exact retry with SAME original body while translator drifts ("salut") -> MUST replay cleanly!
	tr.mu.Lock()
	tr.fn = func(string) string { return "salut" }
	tr.mu.Unlock()
	res2, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
		ClientMsgID: "cmsg-trans-1",
		Body:        "good morning",
	})
	if err != nil {
		t.Fatalf("P1-5 VIOLATION: exact retry failed after translation drift: %v", err)
	}
	if res2.Message.ID != res1.Message.ID || res2.Message.Body != "bonjour" {
		t.Fatalf("P1-5 VIOLATION: retry returned different message %+v vs %+v", res2.Message, res1.Message)
	}

	// 3. Exact retry with translator disabled -> MUST replay cleanly!
	tr.mu.Lock()
	tr.enabled = false
	tr.mu.Unlock()
	res3, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
		ClientMsgID: "cmsg-trans-1",
		Body:        "good morning",
	})
	if err != nil || res3.Message.ID != res1.Message.ID {
		t.Fatalf("P1-5 VIOLATION: exact retry failed with translator disabled: res=%+v err=%v", res3, err)
	}

	// 4. Different original body "hello there" that ALSO translates to "bonjour" -> MUST fail 409!
	tr.mu.Lock()
	tr.enabled = true
	tr.fn = func(body string) string {
		if body == "good morning" || body == "hello there" {
			return "bonjour"
		}
		return body
	}
	tr.mu.Unlock()
	_, err = svc.SendMessage(ctx, ch.ID, im.SendInput{
		ClientMsgID: "cmsg-trans-1",
		Body:        "hello there",
	})
	var he *im.HostError
	if !errors.As(err, &he) || he.Code != im.HostErrIdempotencyConflict || he.Status != http.StatusConflict {
		t.Fatalf("P1-5 VIOLATION: distinct body translating to same wire text did not return 409 conflict, got %v", err)
	}

	// 5. Reusing client_msg_id with the prior translated body "bonjour" itself -> MUST fail 409!
	_, err = svc.SendMessage(ctx, ch.ID, im.SendInput{
		ClientMsgID: "cmsg-trans-1",
		Body:        "bonjour",
	})
	if !errors.As(err, &he) || he.Code != im.HostErrIdempotencyConflict || he.Status != http.StatusConflict {
		t.Fatalf("P1-5 VIOLATION: translated body reused under original key did not return 409 conflict, got %v", err)
	}
}

// P1-6: Pre-dispatch crash immediately after claiming a wake intent (or marking an outbox
// item in_flight) MUST NOT strand the intent; a fresh Service starting against the same
// SQLite DB MUST recover and deliver it cleanly with idempotency preserved.
func TestRegressionR3_P1_6_PreDispatchCrashRecoversClaimedIntent(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	// Part A: Pre-dispatch crash on a claimed local BotWake intent.
	// Create Service #1 without Start() and without BotWake so we can simulate claiming before crash.
	svc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	bot, err := svc1.RegisterLocalBot(ctx, "crash-bot", "crashbot", "Crash Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	ch, err := svc1.CreateChannel(ctx, im.CreateChannelInput{Name: "crash-recovery", MemberIDs: []string{bot.ID}})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	// Commit a message with durable wake intent directly via CommitMessageBatch (no dispatch yet).
	batchRes, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID:             "msg_crash_wake_1",
			ConversationID: ch.ID,
			SenderMemberID: "mem_local_owner",
			ClientMsgID:    "cmsg_crash_wake_1",
			Body:           "@crashbot recover me after crash",
			Mentions:       []string{bot.ID},
			SyncState:      im.SyncStateLocalOnly,
		},
		IsHumanSender:    true,
		EvaluateBotWakes: true,
		WakeExpiresAt:    time.Now().UTC().Add(5 * time.Minute),
		HopConvID:        ch.ID,
	})
	if err != nil || len(batchRes.WakeIntents) != 1 {
		t.Fatalf("CommitMessageBatch: intents=%d err=%v", len(batchRes.WakeIntents), err)
	}
	// Simulate crash IMMEDIATELY after ClaimNextWakeIntentForLease (before WakeBot executes; dispatched_at IS NULL).
	claimed, err := store.ClaimNextWakeIntentForLease(ctx, bot.ID, "dead-process-lease-1", time.Now().UTC())
	if err != nil || claimed == nil || claimed.Status != "claimed" {
		t.Fatalf("ClaimNextWakeIntentForLease: claimed=%+v err=%v", claimed, err)
	}
	svc1.Close()

	// Start fresh Service #2 against the SAME SQLite DB -> MUST recover and wake the bot!
	wokeCh := make(chan im.BotWakeRequest, 2)
	wake2 := &chanWakeDriver{ch: wokeCh}
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store:   store,
		BotWake: wake2,
	})
	if err != nil {
		t.Fatalf("NewService #2: %v", err)
	}
	defer svc2.Close()
	svc2.Start(ctx)

	select {
	case req := <-wokeCh:
		if req.IntentID != claimed.ID || req.Message.ID != "msg_crash_wake_1" {
			t.Fatalf("recovered wrong intent: %+v", req)
		}
		if req.Attempt < 2 {
			t.Fatalf("expected persisted attempt >= 2 after crash recovery, got %d", req.Attempt)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("P1-6 VIOLATION: pre-dispatch claimed wake intent remained stranded after restart")
	}

	// Part B: Pre-dispatch crash on an in_flight Company IM outbox item.
	var (
		receivedKeys []string
		srvMu        sync.Mutex
	)
	now := im.NowTimestamp()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r3_p16",
				MemberID: "mem_r3_p16",
				Member:   im.WireMember{ID: "mem_r3_p16", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "ops"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: "conv_srv_p16", Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r3_p16"}, CreatedByMemberID: "mem_r3_p16", CreatedAt: now,
					},
				}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/conv_srv_p16/messages":
			var req im.WireSendMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			srvMu.Lock()
			receivedKeys = append(receivedKeys, req.ClientMsgID)
			srvMu.Unlock()
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"message": im.WireMessage{
					ID: "msg_srv_p16_1", ConversationID: "conv_srv_p16",
					SenderMemberID: "mem_r3_p16", SenderDeviceID: "dev_r3_p16",
					ClientMsgID: req.ClientMsgID, Body: req.Body, CreatedAt: now,
				},
			})
		default:
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: []im.WireEvent{}, NextSeq: 0, HasMore: false})
		}
	}))
	defer srv.Close()

	db2 := openTestSQLite(t)
	store2, _ := im.NewStore(ctx, db2.Writer(), db2.Reader())
	ks := im.NewMemoryKeyStore()
	cSvc1, _ := im.NewService(ctx, im.ServiceOptions{Store: store2, KeyStore: ks})
	if _, err := cSvc1.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := cSvc1.SendMessage(ctx, "conv_srv_p16", im.SendInput{
		ClientMsgID: "cmsg_inflight_crash_1",
		Body:        "stranded in_flight outbox message",
	}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	items, _ := store2.ListOutbox(ctx, "pending")
	if len(items) != 1 {
		t.Fatalf("expected 1 pending outbox item, got %d", len(items))
	}
	// Mark in_flight to simulate crash after claim and before HTTP delivery.
	if err := store2.UpdateOutboxItem(ctx, items[0].ID, "in_flight", 1, ""); err != nil {
		t.Fatalf("UpdateOutboxItem in_flight: %v", err)
	}
	cSvc1.Close()

	// Fresh Service instance recovers and delivers the in_flight outbox item!
	cSvc2, err := im.NewService(ctx, im.ServiceOptions{Store: store2, KeyStore: ks})
	if err != nil {
		t.Fatalf("NewService #2 company: %v", err)
	}
	defer cSvc2.Close()
	cSvc2.Start(ctx)
	res, err := cSvc2.FlushOutbox(ctx)
	if err != nil || res.Remaining != 0 {
		t.Fatalf("P1-6 VIOLATION: stranded in_flight outbox item failed recovery: res=%+v err=%v", res, err)
	}
	srvMu.Lock()
	gotKeys := append([]string(nil), receivedKeys...)
	srvMu.Unlock()
	if len(gotKeys) != 1 || gotKeys[0] != "cmsg_inflight_crash_1" {
		t.Fatalf("P1-6 VIOLATION: expected exact single idempotent delivery of cmsg_inflight_crash_1, got %v", gotKeys)
	}
}

type chanWakeDriver struct {
	ch chan im.BotWakeRequest
}

func (d *chanWakeDriver) WakeBot(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
	p := im.PhaseWorking
	d.ch <- req
	return im.BotWakeResult{Phase: &p}, nil
}

// Unenroll vs Reconnect Outbox Race: A concurrent Reconnect (or FlushOutbox) invoked while
// Unenroll is blocked inside DELETE /v1/bots/{id} MUST fail closed with IM_BUSY and NEVER
// restart remote sync or flush any queued outbox POST during or after unenrollment.
func TestRegressionR3_UnenrollBlocksConcurrentReconnectOutboxFlush(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()

	var (
		deleteBotEntered = make(chan struct{}, 1)
		deleteBotRelease = make(chan struct{})
		postMsgHits      atomic.Int32
	)
	const (
		remoteBotID  = "mem_bot_offboard_race"
		remoteConvID = "conv_srv_unenroll_race"
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r3_race",
				MemberID: "mem_r3_race",
				Member:   im.WireMember{ID: "mem_r3_race", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			hostDev := "dev_r3_race"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{
					ID:           remoteBotID,
					Kind:         im.MemberKindBot,
					Status:       im.MemberStatusActive,
					Handle:       "offboardbot",
					DisplayName:  "Offboard Bot",
					HostDeviceID: &hostDev,
				},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/v1/bots/"+remoteBotID:
			select {
			case deleteBotEntered <- struct{}{}:
			default:
			}
			<-deleteBotRelease
			writeTestJSON(w, http.StatusOK, map[string]any{
				"bot": im.WireMember{
					ID:          remoteBotID,
					Kind:        im.MemberKindBot,
					Status:      im.MemberStatusOffboarded,
					Handle:      "offboardbot",
					DisplayName: "Offboard Bot",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			name := "race-room"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{{
					Conversation: im.WireConversation{
						ID: remoteConvID, Kind: im.ConversationKindChannel, Name: &name,
						MemberIDs: []string{"mem_r3_race"}, CreatedByMemberID: "mem_r3_race", CreatedAt: now,
					},
				}},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			postMsgHits.Add(1)
			var req im.WireSendMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"message": im.WireMessage{
					ID: "msg_leaked", ConversationID: remoteConvID,
					SenderMemberID: "mem_r3_race", SenderDeviceID: "dev_r3_race",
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
	svc.Start(ctx)

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.RegisterLocalBot(ctx, "offboard-bot", "offboardbot", "Offboard Bot"); err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"offboard-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	// Disconnect and enqueue a pending company outbox POST.
	if _, err := svc.Disconnect(ctx); err != nil {
		t.Fatalf("Disconnect: %v", err)
	}
	if _, err := svc.SendMessage(ctx, remoteConvID, im.SendInput{
		ClientMsgID: "cmsg_must_not_send_during_unenroll",
		Body:        "queued message that must never flush during unenroll",
	}); err != nil {
		t.Fatalf("SendMessage while disconnected: %v", err)
	}
	if pending, _ := store.ListOutbox(ctx, "pending"); len(pending) != 1 {
		t.Fatalf("expected 1 queued outbox item before Unenroll, got %d", len(pending))
	}

	// Start Unenroll (will block on DELETE /v1/bots/{id}).
	unenrollErrCh := make(chan error, 1)
	go func() {
		_, err := svc.Unenroll(ctx, true)
		unenrollErrCh <- err
	}()

	select {
	case <-deleteBotEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for DELETE /v1/bots during Unenroll")
	}

	// Concurrently invoke Reconnect and FlushOutbox while DELETE /v1/bots is blocked!
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := svc.Reconnect(ctx)
			var he *im.HostError
			if !errors.As(err, &he) || he.Code != im.HostErrBusy {
				t.Errorf("RACE VIOLATION: concurrent Reconnect during Unenroll returned %v, want IM_BUSY", err)
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, err := svc.FlushOutbox(ctx)
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrBusy {
			t.Errorf("RACE VIOLATION: concurrent FlushOutbox during Unenroll returned %v, want IM_BUSY", err)
		}
	}()
	wg.Wait()

	// Brief settle window to ensure no background outbox/WS loop flushes while blocked.
	time.Sleep(50 * time.Millisecond)

	// Release DELETE /v1/bots and wait for Unenroll completion.
	close(deleteBotRelease)
	if err := <-unenrollErrCh; err != nil {
		t.Fatalf("Unenroll failed: %v", err)
	}

	// Reconnect AFTER completed unenroll MUST fail with IM_NOT_ENROLLED (cannot revive).
	if _, err := svc.Reconnect(ctx); err == nil {
		t.Fatalf("RACE VIOLATION: Reconnect revived completed Unenroll")
	} else {
		var he *im.HostError
		if !errors.As(err, &he) || he.Code != im.HostErrNotEnrolled {
			t.Fatalf("expected IM_NOT_ENROLLED after completed Unenroll, got %v", err)
		}
	}

	if hits := postMsgHits.Load(); hits != 0 {
		t.Fatalf("RACE VIOLATION: %d queued POST /messages sent during or after Unenroll!", hits)
	}
}

// Self-audit: ServerError.Error() MUST sanitize CR/LF/control characters and cap length.
func TestRegressionR3_Audit_ServerErrorSanitization(t *testing.T) {
	se := &im.ServerError{
		Status:  500,
		Code:    im.CodeInternalError,
		Message: "bad\r\nFAKE_LOG_LINE: injected\x00" + strings.Repeat("x", 400),
	}
	out := se.Error()
	if strings.ContainsAny(out, "\r\n\x00") {
		t.Fatalf("ServerError.Error leaked control characters: %q", out)
	}
	if len(out) > 320 {
		t.Fatalf("ServerError.Error was not length-bounded: len=%d", len(out))
	}
}
