package im_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// TestPillar1_OfflineChannelAndDMRestartReconnectIdempotentBackfill verifies:
//   - Offline creation & messaging for BOTH Channels AND DMs (including threads, offline pending edit,
//     reactions, and read receipts) while the cloud server is unavailable / disconnected.
//   - Durability across a genuine Host restart (Close -> reopen same SQLite file -> Start).
//   - Partial-failure isolation: transient 503 on one conversation NEVER blocks another healthy conversation.
//   - Duplicate-retry / lost-ACK protection: server receives the same client_msg_id twice and creates ZERO duplicates.
//   - Server-assigned IDs & seq numbers cleanly reconcile back into local SQLite preserving thread root links.
func TestPillar1_OfflineChannelAndDMRestartReconnectIdempotentBackfill(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-BACKFILL")

	// Wrap mockGianIMServer with a programmable transport proxy to simulate:
	//   1) complete outage while offline,
	//   2) partial transient 503 targeting ONLY channel creation while DM flushes cleanly,
	//   3) lost ACK after the cloud server already persisted the first message (forcing duplicate client_msg_id retry!).
	var (
		blockAll     atomic.Bool
		blockChan503 atomic.Bool
		dropOnceBody sync.Mutex
		droppedOnce  bool
	)
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if blockAll.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"SERVICE_UNAVAILABLE","message":"cloud offline"}}`))
			return
		}
		if blockChan503.Load() && r.Method == http.MethodPost && r.URL.Path == "/v1/conversations" {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"SERVICE_UNAVAILABLE","message":"transient channel 503"}}`))
			return
		}
		// Simulate lost HTTP ACK after server commits first POST /messages -> client must retry with same client_msg_id!
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages") {
			dropOnceBody.Lock()
			shouldDrop := !droppedOnce
			if shouldDrop {
				droppedOnce = true
			}
			dropOnceBody.Unlock()
			if shouldDrop {
				// Forward to real mock server so it actually persists the message, then return 503 to caller!
				rec := httptest.NewRecorder()
				srv.server.Config.Handler.ServeHTTP(rec, r)
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"SERVICE_UNAVAILABLE","message":"simulated lost ack after commit"}}`))
				return
			}
		}
		srv.server.Config.Handler.ServeHTTP(w, r)
	}))
	defer proxySrv.Close()

	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "pillar1.db")
	keyPath := filepath.Join(tmpDir, "device-key.sealed")
	masterKey := bytes.Repeat([]byte{0x42}, 32)
	vault, err := im.NewAEADKeyVault(masterKey)
	if err != nil {
		t.Fatalf("NewAEADKeyVault: %v", err)
	}

	db1 := openTestSQLiteAtPath(t, dbPath)
	store1, err := im.NewStore(ctx, db1.Writer(), db1.Reader())
	if err != nil {
		t.Fatalf("NewStore #1: %v", err)
	}
	svc1, err := im.NewService(ctx, im.ServiceOptions{
		Store: store1,
		KeyStore: im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
			Path:        keyPath,
			ProfileID:   "p1",
			Vault:       vault,
			TrustedRoot: tmpDir,
		}),
		ReceiptVault:    vault,
		OutboxBaseDelay: 15 * time.Millisecond,
		OutboxMaxDelay:  60 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService #1: %v", err)
	}

	if _, err := svc1.Enroll(ctx, im.EnrollInput{
		ServerURL:      proxySrv.URL,
		EnrollmentCode: "ENR-P1-BACKFILL",
		DeviceLabel:    "Mac-Offline",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if mode := svc1.SyncMode(ctx); mode != im.SyncModeCloudAuthoritative {
		t.Fatalf("expected cloud_authoritative when connected, got %s", mode)
	}

	// Go offline (disconnect + block cloud) and verify sync mode switches to offline_fallback!
	if _, err := svc1.Disconnect(ctx); err != nil {
		t.Fatalf("Disconnect: %v", err)
	}
	blockAll.Store(true)
	if mode := svc1.SyncMode(ctx); mode != im.SyncModeOfflineFallback {
		t.Fatalf("expected offline_fallback while disconnected, got %s", mode)
	}

	// 1. Offline Channel creation + root message + offline edit of pending message + thread reply + reaction.
	ch, err := svc1.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "offline-ops",
		MemberIDs: []string{"mem_teammate"},
	})
	if err != nil {
		t.Fatalf("offline CreateChannel: %v", err)
	}
	rootRes, err := svc1.SendMessage(ctx, ch.ID, im.SendInput{
		Body:        "draft root body",
		ClientMsgID: "cmsg_offline_root_1",
	})
	if err != nil {
		t.Fatalf("offline SendMessage root: %v", err)
	}
	if rootRes.Delivery != im.DeliveryPending {
		t.Fatalf("expected DeliveryPending offline, got %s", rootRes.Delivery)
	}
	// Offline edit of still-pending company message updates BOTH local SQLite and pending outbox payload!
	editedRoot, err := svc1.EditMessage(ctx, ch.ID, rootRes.Message.ID, "final edited offline root")
	if err != nil {
		t.Fatalf("offline EditMessage on pending_sync message failed: %v", err)
	}
	if editedRoot.Body != "final edited offline root" || editedRoot.EditedAt == nil {
		t.Fatalf("expected updated body & edited_at, got %+v", editedRoot)
	}
	rootID := rootRes.Message.ID
	replyRes, err := svc1.SendMessage(ctx, ch.ID, im.SendInput{
		Body:        "offline thread reply",
		RootID:      &rootID,
		ClientMsgID: "cmsg_offline_reply_1",
	})
	if err != nil {
		t.Fatalf("offline SendMessage reply: %v", err)
	}
	if _, err := svc1.ToggleReaction(ctx, ch.ID, rootRes.Message.ID, "thumbsup", true); err != nil {
		t.Fatalf("offline ToggleReaction: %v", err)
	}

	// 2. Offline DM creation + messages + read receipt with cloud teammate!
	dmConv, err := svc1.OpenDM(ctx, "mem_teammate")
	if err != nil {
		t.Fatalf("offline OpenDM: %v", err)
	}
	dmMsg1, err := svc1.SendMessage(ctx, dmConv.ID, im.SendInput{
		Body:        "offline dm message 1",
		ClientMsgID: "cmsg_offline_dm_1",
	})
	if err != nil {
		t.Fatalf("offline DM SendMessage 1: %v", err)
	}
	dmMsg2, err := svc1.SendMessage(ctx, dmConv.ID, im.SendInput{
		Body:        "offline dm message 2",
		ClientMsgID: "cmsg_offline_dm_2",
	})
	if err != nil {
		t.Fatalf("offline DM SendMessage 2: %v", err)
	}
	if _, err := svc1.MarkRead(ctx, dmConv.ID, dmMsg2.Message.ID); err != nil {
		t.Fatalf("offline DM MarkRead: %v", err)
	}

	// 3. Simulate Host restart while offline (Close service & DB, reopen fresh Service!).
	svc1.Close()
	_ = db1.Close()

	db2 := openTestSQLiteAtPath(t, dbPath)
	defer func() { _ = db2.Close() }()
	store2, err := im.NewStore(ctx, db2.Writer(), db2.Reader())
	if err != nil {
		t.Fatalf("NewStore #2: %v", err)
	}
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store: store2,
		KeyStore: im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
			Path:        keyPath,
			ProfileID:   "p1",
			Vault:       vault,
			TrustedRoot: tmpDir,
		}),
		ReceiptVault:    vault,
		OutboxBaseDelay: 15 * time.Millisecond,
		OutboxMaxDelay:  60 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService #2: %v", err)
	}
	defer svc2.Close()

	// Reconnect, but inject partial failure ONLY on channel creation (503) while DM is healthy!
	blockAll.Store(false)
	blockChan503.Store(true)
	if _, err := svc2.Reconnect(ctx); err != nil {
		t.Fatalf("Reconnect: %v", err)
	}

	// Flush #1: channel fails transiently (503), DM get_or_create_dm succeeds, DM msg1 hits simulated lost-ACK 503!
	res1, err1 := svc2.FlushOutbox(ctx)
	if err1 == nil {
		t.Fatalf("expected transient error on flush #1 (channel 503 + lost ack), got nil (res=%+v)", res1)
	}
	// Verify DM conversation STILL reconciled on flush #1 despite Channel failing 503 (zero cross-conversation blocking)!
	remoteDMID := store2.ResolveRemoteID(ctx, "conversation", dmConv.ID)
	if remoteDMID == "" || remoteDMID == dmConv.ID {
		t.Fatalf("partial failure on Channel blocked healthy DM conversation creation! remoteDMID=%q", remoteDMID)
	}
	// Flush #2 (still blocking Channel 503!): DM msg1 retries with SAME client_msg_id -> idempotent replay + DM msg2 + mark_read ALL succeed!
	res2, _ := svc2.FlushOutbox(ctx)
	if res2.Flushed < 3 {
		t.Fatalf("expected DM messages + mark_read to flush while Channel still blocked, got %+v", res2)
	}

	// Now heal Channel 503 -> Flush #3 drains offline Channel + edited root + thread reply!
	blockChan503.Store(false)
	res3, err3 := svc2.FlushOutbox(ctx)
	if err3 != nil || res3.Remaining != 0 || res3.Failed != 0 {
		t.Fatalf("final FlushOutbox failed: res=%+v err=%v", res3, err3)
	}

	// Pull cloud events so server_seq reconciles into local im_message_meta without creating duplicates!
	if _, err := svc2.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents after backfill: %v", err)
	}

	// Verify ZERO duplicate messages on the cloud server for BOTH Channel and DM!
	remoteChanID := store2.ResolveRemoteID(ctx, "conversation", ch.ID)
	if remoteChanID == "" || remoteChanID == ch.ID {
		t.Fatalf("expected channel remote ID mapping, got %q", remoteChanID)
	}

	srv.mu.Lock()
	cloudChanMsgs := append([]im.WireMessage(nil), srv.messages[remoteChanID]...)
	cloudDMMsgs := append([]im.WireMessage(nil), srv.messages[remoteDMID]...)
	srv.mu.Unlock()

	if len(cloudChanMsgs) != 2 {
		t.Fatalf("expected exactly 2 cloud channel messages (zero duplicates), got %d: %+v", len(cloudChanMsgs), cloudChanMsgs)
	}
	if cloudChanMsgs[0].Body != "final edited offline root" {
		t.Fatalf("expected edited offline body on cloud, got %q", cloudChanMsgs[0].Body)
	}
	if cloudChanMsgs[1].RootID == nil || *cloudChanMsgs[1].RootID != cloudChanMsgs[0].ID {
		t.Fatalf("expected cloud thread reply root_id=%q, got %v", cloudChanMsgs[0].ID, cloudChanMsgs[1].RootID)
	}
	if len(cloudDMMsgs) != 2 {
		t.Fatalf("expected exactly 2 cloud DM messages (zero duplicates after lost-ACK retry!), got %d: %+v", len(cloudDMMsgs), cloudDMMsgs)
	}
	if cloudDMMsgs[0].ClientMsgID != "cmsg_offline_dm_1" || cloudDMMsgs[1].ClientMsgID != "cmsg_offline_dm_2" {
		t.Fatalf("cloud DM messages out of causal order: %+v", cloudDMMsgs)
	}

	// Verify local SQLite preserved local thread root reference AND reconciled remote_id + server_seq!
	localThread, err := svc2.GetThread(ctx, ch.ID, rootRes.Message.ID, im.Page{Limit: 10})
	if err != nil || len(localThread.Messages) != 1 || localThread.Messages[0].ID != replyRes.Message.ID {
		t.Fatalf("local thread corrupted after reconciliation: err=%v thread=%+v", err, localThread)
	}
	reconciledRoot, _ := store2.GetMessage(ctx, rootRes.Message.ID)
	if reconciledRoot == nil || reconciledRoot.RemoteID != cloudChanMsgs[0].ID || reconciledRoot.ServerSeq == 0 || reconciledRoot.SyncState != im.SyncStateSynced {
		t.Fatalf("root message not cleanly reconciled: %+v", reconciledRoot)
	}
	reconciledDM1, _ := store2.GetMessage(ctx, dmMsg1.Message.ID)
	if reconciledDM1 == nil || reconciledDM1.RemoteID != cloudDMMsgs[0].ID || reconciledDM1.ServerSeq == 0 || reconciledDM1.SyncState != im.SyncStateSynced {
		t.Fatalf("DM message 1 not cleanly reconciled: %+v", reconciledDM1)
	}

	// Also verify BackfillConversationToCloud for pre-enrollment local Channel + messages!
	// Create a local-only channel before enrolling on a fresh instance, enroll, then backfill it.
	srv2 := newMockGianIMServer(t, "ENR-LOCAL-PROMOTE")
	dbLocal := openTestSQLite(t)
	storeLocal, _ := im.NewStore(ctx, dbLocal.Writer(), dbLocal.Reader())
	svcLocal, _ := im.NewService(ctx, im.ServiceOptions{Store: storeLocal, KeyStore: im.NewMemoryKeyStore()})
	defer svcLocal.Close()
	preCh, err := svcLocal.CreateChannel(ctx, im.CreateChannelInput{Name: "pre-enroll-room"})
	if err != nil {
		t.Fatalf("pre-enroll CreateChannel: %v", err)
	}
	preM1, err := svcLocal.SendMessage(ctx, preCh.ID, im.SendInput{Body: "offline pre-enroll 1", ClientMsgID: "cmsg_pre_1"})
	if err != nil {
		t.Fatalf("pre-enroll SendMessage 1: %v", err)
	}
	preRoot := preM1.Message.ID
	if _, err := svcLocal.SendMessage(ctx, preCh.ID, im.SendInput{Body: "offline pre-enroll reply", RootID: &preRoot, ClientMsgID: "cmsg_pre_2"}); err != nil {
		t.Fatalf("pre-enroll SendMessage 2: %v", err)
	}
	if _, err := svcLocal.Enroll(ctx, im.EnrollInput{ServerURL: srv2.server.URL, EnrollmentCode: "ENR-LOCAL-PROMOTE", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll local promote: %v", err)
	}
	if err := svcLocal.BackfillConversationToCloud(ctx, preCh.ID); err != nil {
		t.Fatalf("BackfillConversationToCloud: %v", err)
	}
	if res, err := svcLocal.FlushOutbox(ctx); err != nil || res.Remaining != 0 {
		t.Fatalf("FlushOutbox after BackfillConversationToCloud: res=%+v err=%v", res, err)
	}
	remPreID := storeLocal.ResolveRemoteID(ctx, "conversation", preCh.ID)
	srv2.mu.Lock()
	promotedMsgs := len(srv2.messages[remPreID])
	srv2.mu.Unlock()
	if promotedMsgs != 2 {
		t.Fatalf("expected 2 backfilled messages on cloud from pre-enroll room, got %d", promotedMsgs)
	}
}

// TestPillar1_CreateAndSearchAndJoinChannelsAndDMs verifies unified create-or-search-and-join
// for BOTH Channels AND DMs across Go Service and HTTP /api/im/* endpoints.
func TestPillar1_CreateAndSearchAndJoinChannelsAndDMs(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:          store,
		LocalMachineID: "mac-owner-1",
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Seed a local bot and a teammate + an unjoined local channel to search-and-join.
	bot, err := svc.RegisterLocalBot(ctx, "helper-bot", "helperbot", "Helper Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if err := store.UpsertMemberScoped(ctx, im.Member{
		ID:          "mem_bob",
		Locality:    "local",
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		Handle:      "bob",
		DisplayName: "Bob Builder",
		IsLocal:     false,
		SyncState:   im.SyncStateLocalOnly,
	}, im.ScopeLocal, ""); err != nil {
		t.Fatalf("seed bob: %v", err)
	}
	unjoinedName := "design-review"
	unjoinedTopic := "Architecture and UX"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID:        "conv_design_review",
		Kind:      im.ConversationKindChannel,
		Name:      &unjoinedName,
		Topic:     &unjoinedTopic,
		MemberIDs: []string{"mem_bob"},
	}, "mem_bob", im.ScopeLocal, ""); err != nil {
		t.Fatalf("seed unjoined channel: %v", err)
	}

	handler := svc.Handler(im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	doReq := func(method, path string, body any, hdrs map[string]string, wantStatus int) map[string]any {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, "http://127.0.0.1:8990"+path, &buf)
		req.Host = "127.0.0.1:8990"
		req.Header.Set("Origin", "http://127.0.0.1:8990")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range hdrs {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != wantStatus {
			t.Fatalf("%s %s: status=%d want=%d body=%s", method, path, rec.Code, wantStatus, rec.Body.String())
		}
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return out
	}

	// 1. Channel create + search + join!
	doReq(http.MethodPost, "/api/im/conversations", map[string]any{"name": "engineering"}, nil, http.StatusCreated)
	chSearch := doReq(http.MethodGet, "/api/im/channels/search?q=design", nil, nil, http.StatusOK)
	chs := chSearch["channels"].([]any)
	if len(chs) != 1 {
		t.Fatalf("expected 1 channel matching 'design', got %+v", chs)
	}
	firstCh := chs[0].(map[string]any)
	if firstCh["joined"].(bool) {
		t.Fatalf("expected design-review joined=false before join")
	}
	doReq(http.MethodPost, "/api/im/conversations/conv_design_review/join", map[string]any{}, nil, http.StatusOK)
	chSearchAfter := doReq(http.MethodGet, "/api/im/channels/search?q=design", nil, nil, http.StatusOK)
	if !chSearchAfter["channels"].([]any)[0].(map[string]any)["joined"].(bool) {
		t.Fatalf("expected design-review joined=true after join")
	}

	// 2. DM search + join-or-create by handle AND by conversation_id!
	dmSearch := doReq(http.MethodGet, "/api/im/dm/search?q=bob", nil, nil, http.StatusOK)
	dms := dmSearch["dms"].([]any)
	if len(dms) != 1 || dms[0].(map[string]any)["joined"].(bool) {
		t.Fatalf("expected 1 unjoined DM candidate for bob, got %+v", dms)
	}
	joinedDM := doReq(http.MethodPost, "/api/im/dm/join", map[string]any{"handle": "@bob"}, nil, http.StatusOK)
	dmConvObj := joinedDM["conversation"].(map[string]any)
	dmConvID := dmConvObj["id"].(string)
	if dmConvID == "" {
		t.Fatalf("expected non-empty DM conversation ID")
	}
	// Searching again reports joined=true with exact conversation_id, and re-joining by conversation_id is idempotent!
	dmSearchAfter := doReq(http.MethodGet, "/api/im/dm/search?q=bob", nil, nil, http.StatusOK)
	if !dmSearchAfter["dms"].([]any)[0].(map[string]any)["joined"].(bool) {
		t.Fatalf("expected bob DM joined=true after join")
	}
	rejoined := doReq(http.MethodPost, "/api/im/dm/join", map[string]any{"conversation_id": dmConvID}, nil, http.StatusOK)
	if rejoined["conversation"].(map[string]any)["id"].(string) != dmConvID {
		t.Fatalf("expected idempotent DM join by conversation_id")
	}

	// 3. Unified /api/im/conversations/search returns BOTH channels and DMs!
	unified := doReq(http.MethodGet, "/api/im/conversations/search?q=", nil, nil, http.StatusOK)
	if len(unified["channels"].([]any)) < 2 {
		t.Fatalf("expected >=2 channels in unified search, got %+v", unified["channels"])
	}
	if len(unified["dms"].([]any)) < 2 {
		t.Fatalf("expected >=2 DM targets (bob + helperbot) in unified search, got %+v", unified["dms"])
	}
	// Local machine can DM its own private local bot!
	botDM := doReq(http.MethodPost, "/api/im/dm/join", map[string]any{"member_id": bot.ID}, nil, http.StatusOK)
	if botDM["conversation"].(map[string]any)["kind"].(string) != "dm" {
		t.Fatalf("expected DM conversation with local bot, got %+v", botDM)
	}
}

// TestPillar2_PrivateBotDMMachineACLAndFullChannelVisibility verifies:
//   - Private Bot controls ONLY which machines/devices are allowed to DM that bot.
//   - Unauthorized remote machines are DENIED from discovering/searching or DMing the private bot,
//     AND remote DM messages from unauthorized devices do NOT wake the private bot.
//   - Authorized local machine AND allowlisted remote machine ARE allowed to DM the private bot.
//   - Once the private bot joins ANY Channel, it is NEVER hidden inside that channel:
//     channel member lists, mentions, directory queries, and channel metadata expose it to ALL members!
func TestPillar2_PrivateBotDMMachineACLAndFullChannelVisibility(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	wake := &stubBotWake{}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:          store,
		BotWake:        wake,
		LocalMachineID: "mac-local-home",
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	privBot, err := svc.RegisterLocalBot(ctx, "sec-bot", "secbot", "Secret Ops Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	// Configure explicit private DM policy allowing ONLY host machine ("mac-local-home") + "mac-trusted-peer".
	policy, err := svc.SetBotDMPolicy(ctx, privBot.ID, im.BotDMPolicy{
		Visibility:        im.BotDMVisibilityPrivate,
		AllowedMachineIDs: []string{"mac-trusted-peer"},
	})
	if err != nil {
		t.Fatalf("SetBotDMPolicy: %v", err)
	}
	if policy.Visibility != im.BotDMVisibilityPrivate || len(policy.AllowedMachineIDs) != 1 {
		t.Fatalf("unexpected saved policy: %+v", policy)
	}

	// 1. Unauthorized remote machine ("mac-untrusted") CANNOT search-and-join or DM the private bot!
	untrustedDMs, err := svc.SearchDMsForMachine(ctx, "secbot", "mac-untrusted")
	if err != nil {
		t.Fatalf("SearchDMsForMachine untrusted: %v", err)
	}
	if len(untrustedDMs) != 0 {
		t.Fatalf("Pillar 2 VIOLATION: unauthorized machine discovered private bot in DM search: %+v", untrustedDMs)
	}
	if _, err := svc.OpenDMForMachine(ctx, privBot.ID, "mac-untrusted"); err == nil {
		t.Fatalf("Pillar 2 VIOLATION: OpenDMForMachine allowed unauthorized machine to DM private bot")
	} else if he := im.MapServerErrorToHostError(err); he.Status != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden for unauthorized private bot DM, got %v", err)
	}
	if _, err := svc.JoinOrOpenDMForMachine(ctx, "@secbot", "mac-untrusted"); err == nil {
		t.Fatalf("Pillar 2 VIOLATION: JoinOrOpenDMForMachine allowed unauthorized machine to DM private bot")
	}

	// Also verify HTTP API rejects unauthorized X-Gian-Machine-ID with 403!
	handler := svc.Handler(im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990/api/im/dm", bytes.NewBufferString(`{"member_id":"`+privBot.ID+`"}`))
	req.Host = "127.0.0.1:8990"
	req.Header.Set("Origin", "http://127.0.0.1:8990")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Gian-Machine-ID", "mac-untrusted")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected HTTP 403 on unauthorized private bot DM, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Local machine AND allowlisted remote machine ("mac-trusted-peer") ARE allowed to discover & DM!
	for _, allowedMachine := range []string{"mac-local-home", "mac-trusted-peer"} {
		found, err := svc.SearchDMsForMachine(ctx, "secbot", allowedMachine)
		if err != nil || len(found) != 1 || found[0].Member.ID != privBot.ID {
			t.Fatalf("expected %s to discover private bot in DM search, got len=%d err=%v", allowedMachine, len(found), err)
		}
		if _, err := svc.OpenDMForMachine(ctx, privBot.ID, allowedMachine); err != nil {
			t.Fatalf("expected %s to open DM with private bot, got %v", allowedMachine, err)
		}
	}

	// Before joining any channel, private bot is NOT exposed to untrusted machine in global directory/mentions.
	beforeMem, _ := svc.ListMembersForMachine(ctx, "mac-untrusted")
	for _, m := range beforeMem.Members {
		if m.ID == privBot.ID {
			t.Fatalf("expected private bot hidden from untrusted machine before joining any channel")
		}
	}

	// 3. Joining ANY Channel makes the private bot unconditionally visible inside that channel!
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "team-general",
		MemberIDs: []string{privBot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel with private bot: %v", err)
	}
	details, err := svc.GetConversation(ctx, ch.ID)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}
	foundInDetails := false
	for _, m := range details.Members {
		if m.ID == privBot.ID {
			foundInDetails = true
		}
	}
	if !foundInDetails {
		t.Fatalf("Pillar 2 VIOLATION: joined private bot missing from GetConversation members: %+v", details.Members)
	}

	// ListChannelMembers exposes joined private bot.
	chMembers, err := svc.ListChannelMembers(ctx, ch.ID)
	if err != nil {
		t.Fatalf("ListChannelMembers: %v", err)
	}
	foundInChMembers := false
	for _, m := range chMembers {
		if m.ID == privBot.ID {
			foundInChMembers = true
		}
	}
	if !foundInChMembers {
		t.Fatalf("Pillar 2 VIOLATION: joined private bot missing from ListChannelMembers")
	}

	// Mentions inside channel expose joined private bot even to untrusted remote machine!
	mentions, err := svc.SearchMentionsForMachine(ctx, "sec", ch.ID, "mac-untrusted")
	if err != nil {
		t.Fatalf("SearchMentionsForMachine: %v", err)
	}
	foundMention := false
	for _, c := range mentions {
		if c.Member.ID == privBot.ID && c.ConversationMember {
			foundMention = true
		}
	}
	if !foundMention {
		t.Fatalf("Pillar 2 VIOLATION: joined private bot missing from channel mentions for untrusted machine: %+v", mentions)
	}

	// Directory query exposes joined private bot because it is now in a channel.
	afterMem, _ := svc.ListMembersForMachine(ctx, "mac-untrusted")
	foundDir := false
	for _, m := range afterMem.Members {
		if m.ID == privBot.ID {
			foundDir = true
		}
	}
	if !foundDir {
		t.Fatalf("Pillar 2 VIOLATION: private bot joined to channel missing from directory query")
	}

	// Even after joining a channel, DM from untrusted machine is STILL denied (DM ACL ONLY!).
	if _, err := svc.OpenDMForMachine(ctx, privBot.ID, "mac-untrusted"); err == nil {
		t.Fatalf("Pillar 2 VIOLATION: joining channel unexpectedly opened DM access to untrusted machine")
	}

	// 4. Remote DM message arriving via SyncEvents from an unauthorized device MUST NOT wake the
	//    private bot, whereas a remote DM from an allowlisted device ("mac-trusted-peer") wakes cleanly!
	srv := newMockGianIMServer(t, "ENR-P2-REM-DM")
	dbRem := openTestSQLite(t)
	storeRem, _ := im.NewStore(ctx, dbRem.Writer(), dbRem.Reader())
	wakeRem := &stubBotWake{}
	svcRem, _ := im.NewService(ctx, im.ServiceOptions{
		Store:          storeRem,
		KeyStore:       im.NewMemoryKeyStore(),
		BotWake:        wakeRem,
		LocalMachineID: "mac-local-home",
	})
	defer svcRem.Close()

	remBot, _ := svcRem.RegisterLocalBot(ctx, "priv-rem-bot", "privrembot", "Private Remote Bot")
	if _, err := svcRem.SetBotDMPolicy(ctx, remBot.ID, im.BotDMPolicy{
		Visibility:        im.BotDMVisibilityPrivate,
		AllowedMachineIDs: []string{"mac-trusted-peer"},
	}); err != nil {
		t.Fatalf("SetBotDMPolicy remote test: %v", err)
	}
	if _, err := svcRem.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P2-REM-DM",
		DeviceLabel:    "Mac-Local",
	}); err != nil {
		t.Fatalf("Enroll remote DM test: %v", err)
	}
	if _, err := svcRem.PublishBots(ctx, []string{"priv-rem-bot"}, true); err != nil {
		t.Fatalf("PublishBots remote DM test: %v", err)
	}
	remoteBotID := storeRem.ResolveRemoteID(ctx, "member", remBot.ID)
	// Seed a remote DM between mem_teammate and our hosted private bot on the mock cloud server.
	srv.mu.Lock()
	dmNow := im.NowTimestamp()
	remDMConv := im.WireConversation{
		ID:                "conv_dm_priv_bot_1",
		Kind:              im.ConversationKindDM,
		CreatedByMemberID: "mem_teammate",
		MemberIDs:         []string{"mem_teammate", remoteBotID},
		CreatedAt:         dmNow,
		UpdatedAt:         dmNow,
	}
	srv.convs[remDMConv.ID] = remDMConv
	srv.appendEventLocked(im.WireEventConversationCreated, im.WireConversationCreatedPayload{
		Conversation:  remDMConv,
		ActorMemberID: "mem_teammate",
	})
	srv.mu.Unlock()
	if _, err := svcRem.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents init DM: %v", err)
	}

	// Inject remote DM message from unauthorized device "mac-untrusted" -> MUST produce 0 wakes!
	srv.mu.Lock()
	now := im.NowTimestamp()
	unauthMsg := im.WireMessage{
		ID:             "msg_dm_unauth",
		ConversationID: remDMConv.ID,
		SenderMemberID: "mem_teammate",
		SenderDeviceID: "mac-untrusted",
		ClientMsgID:    "cmsg_dm_unauth",
		Body:           "unauthorized remote DM",
		CreatedAt:      now,
	}
	srv.messages[remDMConv.ID] = append(srv.messages[remDMConv.ID], unauthMsg)
	srv.appendEventLocked(im.WireEventMessageCreated, im.WireMessageCreatedPayload{Message: unauthMsg})
	srv.mu.Unlock()

	if _, err := svcRem.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents unauth DM: %v", err)
	}
	if wakeRem.count() != 0 {
		t.Fatalf("Pillar 2 VIOLATION: private bot woke on DM from unauthorized device (%d wakes)", wakeRem.count())
	}

	// Inject remote DM message from allowlisted device "mac-trusted-peer" -> MUST wake cleanly (1 wake)!
	srv.mu.Lock()
	authMsg := im.WireMessage{
		ID:             "msg_dm_auth",
		ConversationID: remDMConv.ID,
		SenderMemberID: "mem_teammate",
		SenderDeviceID: "mac-trusted-peer",
		ClientMsgID:    "cmsg_dm_auth",
		Body:           "authorized allowlisted DM",
		CreatedAt:      im.NowTimestamp(),
	}
	srv.messages[remDMConv.ID] = append(srv.messages[remDMConv.ID], authMsg)
	srv.appendEventLocked(im.WireEventMessageCreated, im.WireMessageCreatedPayload{Message: authMsg})
	srv.mu.Unlock()

	if _, err := svcRem.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents auth DM: %v", err)
	}
	if wakeRem.count() != 1 {
		t.Fatalf("expected private bot to wake once for allowlisted machine DM, got %d", wakeRem.count())
	}
}

func TestBusyOwnerCoalescesWithinThread(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatal(err)
	}
	wake := &stubBotWake{}
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore(), BotWake: wake,
		BusyWakeWindow: func(ctx context.Context, id string) time.Duration {
			if id != "busy-bot" || wake.count() != 1 {
				return 0
			}
			entered <- struct{}{}
			select {
			case <-ctx.Done():
				return 0
			case <-release:
				return time.Millisecond
			}
		}})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	bot, err := svc.RegisterLocalBot(ctx, "busy-bot", "busybot", "Busy Bot")
	if err != nil {
		t.Fatal(err)
	}
	dm, err := svc.OpenDM(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	first, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "start"})
	if err != nil || wake.count() != 1 {
		t.Fatal(err, wake.count())
	}
	send := func(body string, root *string) {
		if _, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: body, RootID: root, AsyncWakes: true}); err != nil {
			t.Fatal(err)
		}
	}
	send("one", &first.Message.ID)
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("no busy hook")
	}
	send("two", &first.Message.ID)
	send("separate", nil)
	close(release)
	for deadline := time.Now().Add(3 * time.Second); wake.count() < 3 && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	wake.mu.Lock()
	defer wake.mu.Unlock()
	if len(wake.calls) != 3 || wake.calls[1].CoalescedCount != 2 || wake.calls[2].Message.Body != "separate" || !strings.Contains(wake.calls[1].PromptEnvelope, `root_id="`+first.Message.ID+`"`) {
		t.Fatalf("unexpected wakes: %+v", wake.calls)
	}
}

// TestPillar3_ReconnectCoalescingImmutableTimestampsAndReadHistory verifies:
//   - 12 backlogged messages synced on reconnect produce EXACTLY 1 coalesced wake (NEVER 12 wakes!).
//   - Overflow backlog (25 messages with cap=10) still produces 1 wake with bounded latest 10 inline + truncated count.
//   - PromptEnvelope carries immutable minute-level absolute timestamps (both delivery time and each message send time),
//     NEVER uses relative timestamps ("minutes ago"), and explicitly references `im.messages.read`.
func TestPillar3_ReconnectCoalescingImmutableTimestampsAndReadHistory(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P3-COALESCE")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	loc := time.FixedZone("CST", 8*3600)
	// Channel joins at wall-clock time.Now(); simulate reconnect 25m later so all 12 post-join
	// backlog messages fall strictly AFTER join_time AND strictly WITHIN WakeMaxLookback (30m)!
	baseNow := time.Now().In(loc).Add(25 * time.Minute)
	var clockMu sync.Mutex
	curTime := baseNow
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}

	wake := &stubBotWake{}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        im.NewMemoryKeyStore(),
		BotWake:         wake,
		WakeMaxLookback: 30 * time.Minute,
		WakeCoalesceMax: 10,
		Clock:           nowFn,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "coalesce-bot", "cbot", "Coalesce Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P3-COALESCE",
		DeviceLabel:    "Mac-P3",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"coalesce-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	remoteBotID := store.ResolveRemoteID(ctx, "member", bot.ID)

	remoteConv, _, err := svc.Client().CreateChannel(ctx, im.WireCreateChannelRequest{
		Name:      "incident-warroom",
		MemberIDs: []string{"mem_teammate", remoteBotID},
	}, "p3-ch-1")
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("initial SyncEvents: %v", err)
	}

	// Simulate bot/host offline while 12 messages mentioning the bot accumulate on cloud within the 30m window!
	srv.mu.Lock()
	for i := 1; i <= 12; i++ {
		srv.nextID++
		ts := im.NewTimestamp(baseNow.Add(-time.Duration(13-i) * time.Minute))
		wm := im.WireMessage{
			ID:             fmt.Sprintf("msg_backlog_%02d", i),
			ConversationID: remoteConv.ID,
			SenderMemberID: "mem_teammate",
			SenderDeviceID: "dev_remote_1",
			ClientMsgID:    fmt.Sprintf("cmsg_backlog_%02d", i),
			Body:           fmt.Sprintf("@cbot backlog update #%02d", i),
			Mentions:       []string{remoteBotID},
			CreatedAt:      ts,
		}
		srv.messages[remoteConv.ID] = append(srv.messages[remoteConv.ID], wm)
		srv.nextSeq++
		raw, _ := json.Marshal(im.WireMessageCreatedPayload{Message: wm})
		srv.events = append(srv.events, im.WireEvent{
			Seq:        srv.nextSeq,
			EventID:    fmt.Sprintf("ev_backlog_%02d", i),
			Type:       im.WireEventMessageCreated,
			OccurredAt: ts,
			Payload:    raw,
		})
	}
	srv.mu.Unlock()

	// Reconnect catch-up via SyncEvents!
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents backlog: %v", err)
	}

	// MUST produce EXACTLY 1 coalesced wake (NEVER 12 wakes!).
	if got := wake.count(); got != 1 {
		t.Fatalf("Pillar 3 VIOLATION: 12 backlogged messages triggered %d wakes (want EXACTLY 1)!", got)
	}
	wake.mu.Lock()
	req := wake.calls[0]
	wake.mu.Unlock()

	if req.CoalescedCount != 12 {
		t.Fatalf("expected CoalescedCount=12, got %d", req.CoalescedCount)
	}
	if len(req.Messages) != 10 || req.TruncatedCount != 2 {
		t.Fatalf("expected bounded latest 10 messages inline with TruncatedCount=2, got len=%d trunc=%d", len(req.Messages), req.TruncatedCount)
	}
	// Verify PromptEnvelope carries immutable minute-level absolute timestamps (YYYY-MM-DD HH:MM ±HH:MM),
	// references im.messages.read, and contains ZERO relative timestamps!
	env := req.PromptEnvelope
	minuteTSRe := regexp.MustCompile(`\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}`)
	matches := minuteTSRe.FindAllString(env, -1)
	if len(matches) < 11 { // 1 delivery timestamp + 10 message timestamps
		t.Fatalf("expected >=11 immutable minute-level timestamps in envelope, got %d:\n%s", len(matches), env)
	}
	if strings.Contains(strings.ToLower(env), "ago") {
		t.Fatalf("Pillar 3 VIOLATION: envelope contains relative timestamp wording:\n%s", env)
	}
	if !strings.Contains(env, "im.messages.read") {
		t.Fatalf("Pillar 3 VIOLATION: envelope does not reference im.messages.read:\n%s", env)
	}
	if !strings.Contains(env, "backlog update #12") || !strings.Contains(env, "backlog update #03") {
		t.Fatalf("expected latest 10 messages (#03..#12) in envelope:\n%s", env)
	}
	// Verify earlier omitted messages (#01, #02) are still readable on demand via pa.channel.read helper!
	hist, err := svc.ReadChannelHistoryForBot(ctx, "coalesce-bot", remoteConv.ID, "", "", 50)
	if err != nil {
		t.Fatalf("ReadChannelHistoryForBot: %v", err)
	}
	if len(hist.Messages) != 12 {
		t.Fatalf("expected all 12 messages readable via pa.channel.read, got %d", len(hist.Messages))
	}
}

// TestPillar3_HardWakeCutoffAndJoinTimeWatermark verifies:
//   - Messages older than WakeMaxLookback (30m) NEVER auto-wake (both on ingest and on delayed reconnect),
//     advance the wake cursor past expired messages, and remain readable via pa.channel.read.
//   - Newly joined channel with 50 pre-existing historical messages produces 0 wakes!
//   - A fresh post-join message within WakeMaxLookback wakes cleanly (1 wake), while all 50
//     pre-existing historical messages remain queryable via pa.channel.read!
func TestPillar3_HardWakeCutoffAndJoinTimeWatermark(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P3-CUTOFF")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	var clockMu sync.Mutex
	curTime := time.Now().UTC().Truncate(time.Second)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}
	advanceClock := func(d time.Duration) {
		clockMu.Lock()
		curTime = curTime.Add(d)
		clockMu.Unlock()
	}

	wake := &stubBotWake{}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        im.NewMemoryKeyStore(),
		BotWake:         wake,
		WakeMaxLookback: 30 * time.Minute,
		Clock:           nowFn,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "wm-bot", "wmbot", "Watermark Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}

	// --- Part A: Join-Time Watermark (50 historical messages -> 0 wakes; fresh post-join -> 1 wake) ---
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "history-heavy-room"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	// Seed 50 pre-existing historical messages (all within the last 10 minutes!) BEFORE bot joins.
	for i := 1; i <= 50; i++ {
		if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     fmt.Sprintf("historical msg %02d mentioning @wmbot", i),
			Mentions: []string{bot.ID},
		}); err != nil {
			t.Fatalf("seed historical msg %d: %v", i, err)
		}
		advanceClock(2 * time.Second)
	}

	// Now add bot to the channel with 50 pre-existing messages!
	if _, err := svc.AddMembers(ctx, ch.ID, []string{bot.ID}); err != nil {
		t.Fatalf("AddMembers bot: %v", err)
	}
	wm, err := store.GetBotChannelWatermark(ctx, ch.ID, bot.ID)
	if err != nil || wm == nil || wm.HighWaterRowID == 0 {
		t.Fatalf("expected initialized join-time watermark with HighWaterRowID > 0, got wm=%+v err=%v", wm, err)
	}
	if got := wake.count(); got != 0 {
		t.Fatalf("Pillar 3 VIOLATION: joining channel with 50 historical messages triggered %d wakes (want 0)!", got)
	}

	// Fresh post-join message mentioning the bot within WakeMaxLookback -> MUST wake cleanly (1 wake)!
	advanceClock(1 * time.Second)
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
		Body:     "@wmbot fresh post-join question",
		Mentions: []string{bot.ID},
	}); err != nil {
		t.Fatalf("post-join SendMessage: %v", err)
	}
	if got := wake.count(); got != 1 {
		t.Fatalf("expected 1 wake for fresh post-join message, got %d", got)
	}

	// Historical messages remain 100% readable via pa.channel.read helper!
	hist, err := svc.ReadChannelHistoryForBot(ctx, "wm-bot", ch.ID, "", "", 100)
	if err != nil {
		t.Fatalf("ReadChannelHistoryForBot: %v", err)
	}
	if len(hist.Messages) != 51 {
		t.Fatalf("expected all 51 messages (50 historical + 1 post-join) readable via pa.channel.read, got %d", len(hist.Messages))
	}

	// --- Part B: Hard Wake Time-Window Cutoff (messages older than 30m NEVER wake) ---
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P3-CUTOFF",
		DeviceLabel:    "Mac-Cutoff",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"wm-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	remoteBotID := store.ResolveRemoteID(ctx, "member", bot.ID)
	remConv, _, err := svc.Client().CreateChannel(ctx, im.WireCreateChannelRequest{
		Name:      "cutoff-room",
		MemberIDs: []string{"mem_teammate", remoteBotID},
	}, "p3-cutoff-ch")
	if err != nil {
		t.Fatalf("CreateChannel remote: %v", err)
	}
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents init: %v", err)
	}

	// Advance clock by 2 hours, then inject 5 messages from 45m ago (older than 30m cutoff!).
	advanceClock(2 * time.Hour)
	srv.mu.Lock()
	for i := 1; i <= 5; i++ {
		srv.nextID++
		oldTS := im.NewTimestamp(nowFn().Add(-45 * time.Minute).Add(time.Duration(i) * time.Second))
		wmMsg := im.WireMessage{
			ID:             fmt.Sprintf("msg_expired_%02d", i),
			ConversationID: remConv.ID,
			SenderMemberID: "mem_teammate",
			SenderDeviceID: "dev_remote",
			ClientMsgID:    fmt.Sprintf("cmsg_expired_%02d", i),
			Body:           fmt.Sprintf("@wmbot stale 45m-old msg #%d", i),
			Mentions:       []string{remoteBotID},
			CreatedAt:      oldTS,
		}
		srv.messages[remConv.ID] = append(srv.messages[remConv.ID], wmMsg)
		srv.nextSeq++
		raw, _ := json.Marshal(im.WireMessageCreatedPayload{Message: wmMsg})
		srv.events = append(srv.events, im.WireEvent{
			Seq:        srv.nextSeq,
			EventID:    fmt.Sprintf("ev_expired_%02d", i),
			Type:       im.WireEventMessageCreated,
			OccurredAt: oldTS,
			Payload:    raw,
		})
	}
	srv.mu.Unlock()

	wakesBefore := wake.count()
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents expired: %v", err)
	}
	if got := wake.count(); got != wakesBefore {
		t.Fatalf("Pillar 3 VIOLATION: 45m-old messages (>30m cutoff) triggered %d wake(s)!", got-wakesBefore)
	}

	// Verify expired messages were stored & remain readable via pa.channel.read AND watermark cursor advanced!
	remHist, err := svc.ReadChannelHistoryForBot(ctx, "wm-bot", remConv.ID, "", "", 20)
	if err != nil {
		t.Fatalf("ReadChannelHistoryForBot expired room: %v", err)
	}
	if len(remHist.Messages) != 5 {
		t.Fatalf("expected all 5 expired messages queryable via pa.channel.read, got %d", len(remHist.Messages))
	}
	remWM, err := store.GetBotChannelWatermark(ctx, remConv.ID, bot.ID)
	if err != nil || remWM == nil || remWM.LastWakeSeq == 0 {
		t.Fatalf("expected watermark cursor to advance past expired messages, got %+v err=%v", remWM, err)
	}

	// Also verify queued pending wake intents that age past 30m before reconnect drain expire cleanly with 0 wakes!
	advanceClock(1 * time.Minute)
	batchRes, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID:             "msg_queued_then_expired",
			ConversationID: ch.ID,
			SenderMemberID: "mem_local_owner",
			ClientMsgID:    "cmsg_queued_then_expired",
			Body:           "@wmbot queued before long sleep",
			Mentions:       []string{bot.ID},
			CreatedAt:      im.FormatTimestamp(nowFn()),
			SyncState:      im.SyncStateLocalOnly,
		},
		IsHumanSender:    true,
		EvaluateBotWakes: true,
		WakeMaxLookback:  30 * time.Minute,
		WakeExpiresAt:    nowFn().Add(30 * time.Minute),
		Now:              nowFn(),
	})
	if err != nil || len(batchRes.WakeIntents) != 1 {
		t.Fatalf("CommitMessageBatch pending: intents=%d err=%v", len(batchRes.WakeIntents), err)
	}
	// Bot stays offline for 35 minutes -> claim MUST expire it with 0 wakes!
	advanceClock(35 * time.Minute)
	claimed, err := store.ClaimNextCoalescedWakeBatchFiltered(ctx, bot.ID, "lease_after_sleep", false, nowFn(), nowFn().Add(-30*time.Minute))
	if err != nil {
		t.Fatalf("ClaimNextCoalescedWakeBatchFiltered: %v", err)
	}
	if claimed != nil {
		t.Fatalf("Pillar 3 VIOLATION: expired pending intent was claimed after 35m sleep: %+v", claimed)
	}
	var st string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM im_wake_intents WHERE id = ?`, batchRes.WakeIntents[0].ID).Scan(&st)
	if st != "expired" {
		t.Fatalf("expected expired status after cutoff elapsed, got %q", st)
	}
}
