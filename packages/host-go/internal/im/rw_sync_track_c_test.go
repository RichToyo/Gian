package im_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestTrackC1_DMMergeAndPurgeCompanyDataZeroLoss(t *testing.T) {
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_c1",
				MemberID: "mem_self_c1",
				Member:   im.WireMember{ID: "mem_self_c1", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "mem_bot_remote_c1", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "c1bot", DisplayName: "C1 Bot"},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			writeTestJSON(w, http.StatusOK, map[string]any{"status": "offboarded"})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/dm":
			now := im.NowTimestamp()
			writeTestJSON(w, http.StatusCreated, im.WireDMResponse{
				Conversation: im.WireConversation{
					ID:                "conv_remote_dm_c1",
					Kind:              im.ConversationKindDM,
					CreatedByMemberID: "mem_self_c1",
					MemberIDs:         []string{"mem_self_c1", "mem_bot_remote_c1"},
					CreatedAt:         now,
					UpdatedAt:         now,
				},
				Created: true,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			now := im.NowTimestamp()
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_self_c1", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner", CreatedAt: now},
					{ID: "mem_colleague_c1", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "bob", DisplayName: "Bob", CreatedAt: now},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			now := im.NowTimestamp()
			generalName := "general"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []map[string]any{
					{
						"conversation": im.WireConversation{
							ID:                "conv_remote_chan_c1",
							Kind:              im.ConversationKindChannel,
							Name:              &generalName,
							CreatedByMemberID: "mem_colleague_c1",
							MemberIDs:         []string{"mem_self_c1", "mem_colleague_c1"},
							CreatedAt:         now,
							UpdatedAt:         now,
						},
					},
					{
						"conversation": im.WireConversation{
							ID:                "conv_remote_peer_dm_c1",
							Kind:              im.ConversationKindDM,
							CreatedByMemberID: "mem_colleague_c1",
							MemberIDs:         []string{"mem_self_c1", "mem_colleague_c1"},
							CreatedAt:         now,
							UpdatedAt:         now,
						},
					},
				},
			})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{"events": []any{}, "has_more": false, "next_seq": 0, "latest_seq": 0})
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// 1. Create local bot and local DM BEFORE enroll.
	bot, err := svc.RegisterLocalBot(ctx, "c1-bot", "c1bot", "C1 Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	localDM, err := svc.OpenDM(ctx, bot.ID)
	if err != nil {
		t.Fatalf("OpenDM local: %v", err)
	}
	msg1, err := svc.SendMessage(ctx, localDM.ID, im.SendInput{Body: "local history one"})
	if err != nil {
		t.Fatalf("SendMessage 1: %v", err)
	}
	msg2, err := svc.SendMessage(ctx, localDM.ID, im.SendInput{Body: "local history two"})
	if err != nil {
		t.Fatalf("SendMessage 2: %v", err)
	}

	var preserve int
	if err := db.Reader().QueryRowContext(ctx, `SELECT preserve_on_unenroll FROM im_conversation_meta WHERE conversation_id = ?`, localDM.ID).Scan(&preserve); err != nil || preserve != 1 {
		t.Fatalf("expected preserve_on_unenroll=1 on local_only DM, got %d err=%v", preserve, err)
	}

	// 2. Enroll, pull remote channel + colleague DM, publish bot.
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if err := svc.PullRemoteState(ctx); err != nil {
		t.Fatalf("PullRemoteState: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"c1-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	// 3. Opt-in guard: OpenDM before EnableBotDMSync must return the same local_only DM without splitting or syncing.
	beforeSync, err := svc.OpenDM(ctx, bot.ID)
	if err != nil {
		t.Fatalf("OpenDM before sync: %v", err)
	}
	if beforeSync.ID != localDM.ID || beforeSync.SyncState != im.SyncStateLocalOnly {
		t.Fatalf("expected unchanged local_only DM %s, got id=%s sync=%s", localDM.ID, beforeSync.ID, beforeSync.SyncState)
	}

	// 4. Enable DM sync -> upgrades in place with preserve_on_unenroll=1.
	res, err := svc.EnableBotDMSync(ctx, "c1-bot", true)
	if err != nil {
		t.Fatalf("EnableBotDMSync: %v", err)
	}
	if !res.Enabled || res.ConversationID != localDM.ID || res.RemoteID != "conv_remote_dm_c1" {
		t.Fatalf("unexpected EnableBotDMSync result: %+v", res)
	}
	// Calling OpenDM again or upserting the remote DM must NOT split into two DMs.
	afterSync, err := svc.OpenDM(ctx, bot.ID)
	if err != nil {
		t.Fatalf("OpenDM after sync: %v", err)
	}
	if afterSync.ID != localDM.ID {
		t.Fatalf("DM split on OpenDM: want %s got %s", localDM.ID, afterSync.ID)
	}
	var botDMCount int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_conversations WHERE kind = 'dm' AND id <> 'conv_remote_peer_dm_c1'`).Scan(&botDMCount); err != nil || botDMCount != 1 {
		t.Fatalf("expected exactly 1 bot DM row, got %d err=%v", botDMCount, err)
	}
	scope, _, _ := store.GetEntityScope(ctx, "conversation", localDM.ID)
	if scope != im.ScopeCompany {
		t.Fatalf("expected scope=company after EnableBotDMSync, got %q", scope)
	}
	if mapped := store.ResolveRemoteID(ctx, "conversation", localDM.ID); mapped != "conv_remote_dm_c1" {
		t.Fatalf("expected im_id_map conversation -> conv_remote_dm_c1, got %q", mapped)
	}

	// Mark messages as synced with remote_ids to verify downgrade on unenroll.
	if _, err := db.Writer().ExecContext(ctx, `UPDATE im_messages SET remote_id = 'rm_' || id, sync_state = 'synced' WHERE conversation_id = ?`, localDM.ID); err != nil {
		t.Fatalf("mark synced: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('message', ?, ?), ('message', ?, ?)`,
		msg1.Message.ID, "rm_"+msg1.Message.ID, msg2.Message.ID, "rm_"+msg2.Message.ID); err != nil {
		t.Fatalf("insert msg id_map: %v", err)
	}

	// 5. Unenroll -> pure remote conversations deleted, preserved DM downgraded with ZERO data loss.
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("Unenroll: %v", err)
	}

	for _, deletedID := range []string{"conv_remote_chan_c1", "conv_remote_peer_dm_c1"} {
		if c, _ := store.GetConversation(ctx, deletedID); c != nil {
			t.Fatalf("expected remote conversation %s to be deleted on unenroll", deletedID)
		}
	}
	downgraded, err := store.GetConversation(ctx, localDM.ID)
	if err != nil || downgraded == nil {
		t.Fatalf("preserved DM lost after unenroll: err=%v", err)
	}
	if downgraded.RemoteID != "" || downgraded.SyncState != im.SyncStateLocalOnly {
		t.Fatalf("expected downgraded local_only DM with empty remote_id, got remote_id=%q sync=%s", downgraded.RemoteID, downgraded.SyncState)
	}
	if scope, _, _ := store.GetEntityScope(ctx, "conversation", localDM.ID); scope != im.ScopeLocal {
		t.Fatalf("expected downgraded scope=local, got %q", scope)
	}
	if downgraded.DMKey != im.CanonicalDMKey("mem_local_owner", bot.ID) {
		t.Fatalf("expected dm_key reverted to %q, got %q", im.CanonicalDMKey("mem_local_owner", bot.ID), downgraded.DMKey)
	}
	hasLocalOwner := false
	for _, mid := range downgraded.MemberIDs {
		if mid == "mem_self_c1" {
			t.Fatalf("company selfMemberID still in im_conversation_members after unenroll: %+v", downgraded.MemberIDs)
		}
		if mid == "mem_local_owner" {
			hasLocalOwner = true
		}
	}
	if !hasLocalOwner {
		t.Fatalf("mem_local_owner missing from im_conversation_members after unenroll: %+v", downgraded.MemberIDs)
	}
	var syncedMsgs int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_messages WHERE conversation_id = ? AND (remote_id IS NOT NULL OR sync_state <> 'local_only')`, localDM.ID).Scan(&syncedMsgs); err != nil || syncedMsgs != 0 {
		t.Fatalf("expected all preserved messages downgraded to local_only with NULL remote_id, found %d non-downgraded", syncedMsgs)
	}
	msgs, err := svc.ListMessages(ctx, localDM.ID, im.Page{Limit: 50})
	if err != nil || len(msgs.Messages) != 2 {
		t.Fatalf("expected both local DM messages preserved, got len=%d err=%v", len(msgs.Messages), err)
	}
	var idMapCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_id_map`).Scan(&idMapCount)
	if idMapCount != 0 {
		t.Fatalf("expected empty im_id_map after unenroll, got %d", idMapCount)
	}
	if enabled, _ := store.IsBotDMSyncEnabled(ctx, "c1-bot"); enabled {
		t.Fatalf("expected dm_sync_enabled reset to false after unenroll")
	}
}

func TestTrackC1_MigrationBackfillsExistingLocalOnlyDM(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	if _, err := im.NewStore(ctx, db.Writer(), db.Reader()); err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	now := im.FormatTimestamp(time.Now())
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, remote_id, kind, name, topic, dm_key, sync_state, created_at, updated_at)
		VALUES ('conv_legacy_dm', NULL, 'dm', '', '', 'bot_x:mem_local_owner', 'local_only', ?, ?)
	`, now, now); err != nil {
		t.Fatalf("insert legacy dm: %v", err)
	}
	if err := im.EnsureSchema(ctx, db.Writer()); err != nil {
		t.Fatalf("EnsureSchema: %v", err)
	}
	var preserve int
	if err := db.Reader().QueryRowContext(ctx, `SELECT preserve_on_unenroll FROM im_conversation_meta WHERE conversation_id = 'conv_legacy_dm'`).Scan(&preserve); err != nil || preserve != 1 {
		t.Fatalf("expected legacy local_only DM backfilled to preserve_on_unenroll=1, got %d err=%v", preserve, err)
	}
}

func TestTrackC2_PrivateBotACLAllowsOwnerRemoteWeb(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-C2")
	defer srv.server.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	wake := &stubBotWake{phase: im.PhaseWorking}
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
		BotWake:  wake,
	})
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "c2-priv", "c2priv", "C2 Private")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.SetBotDMPolicy(ctx, bot.ID, im.BotDMPolicy{Visibility: im.BotDMVisibilityPrivate}); err != nil {
		t.Fatalf("SetBotDMPolicy: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.server.URL, EnrollmentCode: "ENR-C2", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"c2-priv"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	remoteBotID := store.ResolveRemoteID(ctx, "member", bot.ID)

	srv.mu.Lock()
	selfMember := srv.memberID
	now := im.NowTimestamp()
	ownerDM := im.WireConversation{
		ID:                "conv_c2_owner_dm",
		Kind:              im.ConversationKindDM,
		CreatedByMemberID: selfMember,
		MemberIDs:         []string{selfMember, remoteBotID},
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	peerDM := im.WireConversation{
		ID:                "conv_c2_peer_dm",
		Kind:              im.ConversationKindDM,
		CreatedByMemberID: "mem_teammate",
		MemberIDs:         []string{"mem_teammate", remoteBotID},
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	srv.convs[ownerDM.ID] = ownerDM
	srv.convs[peerDM.ID] = peerDM
	srv.appendEventLocked(im.WireEventConversationCreated, im.WireConversationCreatedPayload{Conversation: ownerDM, ActorMemberID: selfMember})
	srv.appendEventLocked(im.WireEventConversationCreated, im.WireConversationCreatedPayload{Conversation: peerDM, ActorMemberID: "mem_teammate"})
	srv.mu.Unlock()
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents setup: %v", err)
	}

	sendRemote := func(id, convID, senderID, devID, body string) {
		srv.mu.Lock()
		msg := im.WireMessage{
			ID:             id,
			ConversationID: convID,
			SenderMemberID: senderID,
			SenderDeviceID: devID,
			ClientMsgID:    "c_" + id,
			Body:           body,
			CreatedAt:      im.NowTimestamp(),
		}
		srv.messages[convID] = append(srv.messages[convID], msg)
		srv.appendEventLocked(im.WireEventMessageCreated, im.WireMessageCreatedPayload{Message: msg})
		srv.mu.Unlock()
		if _, err := svc.SyncEvents(ctx); err != nil {
			t.Fatalf("SyncEvents %s: %v", id, err)
		}
	}

	// 1. Owner via Remote Web (webdev_*) -> MUST wake.
	sendRemote("msg_c2_web", ownerDM.ID, selfMember, "webdev_sess_123", "hello from remote web")
	if wake.count() != 1 {
		t.Fatalf("expected owner webdev_* to wake private bot once, got %d", wake.count())
	}

	// 2. Owner via another desktop device (dev_other) -> MUST NOT wake.
	sendRemote("msg_c2_dev_other", ownerDM.ID, selfMember, "dev_other_999", "hello from other desktop")
	if wake.count() != 1 {
		t.Fatalf("expected owner dev_other to be rejected by private bot, got %d wakes", wake.count())
	}

	// 3. Another human via webdev_* -> MUST NOT wake.
	sendRemote("msg_c2_other_human", peerDM.ID, "mem_teammate", "webdev_other_456", "hello from teammate web")
	if wake.count() != 1 {
		t.Fatalf("expected teammate webdev_* to be rejected by private bot, got %d wakes", wake.count())
	}
}

func TestTrackC3_OwnerDedupAliasAndSelfDeviceAntiLoop(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-C3")
	defer srv.server.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	wake := &stubBotWake{phase: im.PhaseWorking}
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
		BotWake:  wake,
	})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "c3-bot", "c3bot", "C3 Bot")
	localDM, err := svc.OpenDM(ctx, bot.ID)
	if err != nil {
		t.Fatalf("OpenDM: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.server.URL, EnrollmentCode: "ENR-C3", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"c3-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	syncRes, err := svc.EnableBotDMSync(ctx, "c3-bot", true)
	if err != nil {
		t.Fatalf("EnableBotDMSync: %v", err)
	}
	acc, err := store.GetAccount(ctx)
	if err != nil || acc == nil {
		t.Fatalf("GetAccount: %v", err)
	}

	// Insert a local message authored by mem_local_owner with remote_id = NULL.
	now := im.NowTimestamp()
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_messages (id, remote_id, conversation_id, sender_member_id, root_id, client_msg_id, body, mentions_json, reactions_json, sync_state, created_at)
		VALUES ('msg_local_alias', NULL, ?, 'mem_local_owner', NULL, 'cmsg_alias_1', 'hello', '[]', '[]', 'local_only', ?)
	`, localDM.ID, im.FormatTimestamp(now.Time)); err != nil {
		t.Fatalf("insert local alias msg: %v", err)
	}

	// 1. Remote echo arrives with selfMemberID and same client_msg_id -> deduplicated against mem_local_owner!
	evPayload1, _ := json.Marshal(im.WireMessageCreatedPayload{
		Message: im.WireMessage{
			ID:             "msg_remote_alias",
			ConversationID: syncRes.RemoteID,
			SenderMemberID: acc.MemberID,
			SenderDeviceID: "dev_other",
			ClientMsgID:    "cmsg_alias_1",
			Body:           "hello",
			CreatedAt:      now,
		},
	})
	out1, err := store.CommitRemoteEventTx(ctx, im.CommitRemoteEventParams{
		Event:            im.WireEvent{Seq: 10, EventID: "ev_c3_1", Type: im.WireEventMessageCreated, OccurredAt: now, Payload: evPayload1},
		EnrollmentID:     acc.EnrollmentID,
		SelfDeviceID:     acc.DeviceID,
		SelfMemberID:     acc.MemberID,
		EncryptedPayload: []byte("sealed"),
		Now:              now.Time,
	})
	if err != nil {
		t.Fatalf("CommitRemoteEventTx 1: %v", err)
	}
	if !out1.Deduplicated {
		t.Fatalf("expected deduplicated=true for mem_local_owner alias")
	}
	if len(out1.WakeIntents) != 0 {
		t.Fatalf("expected 0 wake intents on dedup, got %d", len(out1.WakeIntents))
	}
	var msgCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_messages WHERE conversation_id = ?`, localDM.ID).Scan(&msgCount)
	if msgCount != 1 {
		t.Fatalf("expected 1 message row (no duplicate), got %d", msgCount)
	}
	var syncState, remoteID string
	_ = db.Reader().QueryRowContext(ctx, `SELECT sync_state, remote_id FROM im_messages WHERE id = 'msg_local_alias'`).Scan(&syncState, &remoteID)
	if syncState != "synced" || remoteID != "msg_remote_alias" {
		t.Fatalf("expected reconciled synced/msg_remote_alias, got %q/%q", syncState, remoteID)
	}

	// 2. Remote event from SelfDeviceID with NO local row -> never wakes, sync_state='synced', no outbox.
	evPayload2, _ := json.Marshal(im.WireMessageCreatedPayload{
		Message: im.WireMessage{
			ID:             "msg_remote_selfdev",
			ConversationID: syncRes.RemoteID,
			SenderMemberID: acc.MemberID,
			SenderDeviceID: acc.DeviceID,
			ClientMsgID:    "cmsg_selfdev_1",
			Body:           "self echo",
			CreatedAt:      now,
		},
	})
	out2, err := store.CommitRemoteEventTx(ctx, im.CommitRemoteEventParams{
		Event:            im.WireEvent{Seq: 11, EventID: "ev_c3_2", Type: im.WireEventMessageCreated, OccurredAt: now, Payload: evPayload2},
		EnrollmentID:     acc.EnrollmentID,
		SelfDeviceID:     acc.DeviceID,
		SelfMemberID:     acc.MemberID,
		EncryptedPayload: []byte("sealed"),
		Now:              now.Time,
	})
	if err != nil {
		t.Fatalf("CommitRemoteEventTx 2: %v", err)
	}
	if out2.Deduplicated {
		t.Fatalf("expected deduplicated=false when no local row existed")
	}
	if len(out2.WakeIntents) != 0 {
		t.Fatalf("expected 0 wake intents when SenderDeviceID == SelfDeviceID, got %d", len(out2.WakeIntents))
	}
	var outboxCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_outbox`).Scan(&outboxCount)
	if outboxCount != 0 {
		t.Fatalf("expected 0 outbox rows from remote ingestion, got %d", outboxCount)
	}
}

func TestTrackC4_BackfillOrderingBatchingIdempotencyAnd404(t *testing.T) {
	ctx := context.Background()

	var mu sync.Mutex
	var batches [][]im.WireImportMessageItem
	var markReadMsgID string
	var return404 atomic.Bool
	importedByKey := make(map[string]string)
	nextRemoteSeq := 0
	var sawSigned bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_c4",
				MemberID: "mem_self_c4",
				Member:   im.WireMember{ID: "mem_self_c4", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "mem_bot_remote_c4", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "c4bot", DisplayName: "C4 Bot"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/dm":
			now := im.NowTimestamp()
			writeTestJSON(w, http.StatusCreated, im.WireDMResponse{
				Conversation: im.WireConversation{
					ID:                "conv_remote_c4",
					Kind:              im.ConversationKindDM,
					CreatedByMemberID: "mem_self_c4",
					MemberIDs:         []string{"mem_self_c4", "mem_bot_remote_c4"},
					CreatedAt:         now,
					UpdatedAt:         now,
				},
				Created: true,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/conv_remote_c4/messages/import":
			if return404.Load() {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"not found"}}`))
				return
			}
			if r.Header.Get(im.HeaderDeviceID) == "dev_c4" && r.Header.Get(im.HeaderSignature) != "" {
				mu.Lock()
				sawSigned = true
				mu.Unlock()
			}
			var req im.WireImportMessagesRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Errorf("decode import: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			batches = append(batches, append([]im.WireImportMessageItem(nil), req.Items...))
			results := make([]im.WireImportMessageResult, 0, len(req.Items))
			for _, it := range req.Items {
				if existingID, ok := importedByKey[it.ClientMsgID]; ok {
					results = append(results, im.WireImportMessageResult{
						ClientMsgID: it.ClientMsgID,
						MessageID:   existingID,
						Status:      "existing",
					})
					continue
				}
				nextRemoteSeq++
				rid := fmt.Sprintf("rm_%04d", nextRemoteSeq)
				importedByKey[it.ClientMsgID] = rid
				results = append(results, im.WireImportMessageResult{
					ClientMsgID: it.ClientMsgID,
					MessageID:   rid,
					Status:      "created",
				})
			}
			mu.Unlock()
			writeTestJSON(w, http.StatusOK, im.WireImportMessagesResponse{Results: results})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/conv_remote_c4/read":
			var req im.WireMarkReadRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			markReadMsgID = req.LastReadMessageID
			mu.Unlock()
			writeTestJSON(w, http.StatusOK, im.WireMarkReadResponse{})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}, "conversations": []any{}, "events": []any{}, "has_more": false, "next_seq": 0, "latest_seq": 0})
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "c4-bot", "c4bot", "C4 Bot")
	dm, _ := svc.OpenDM(ctx, bot.ID)

	baseTime := time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)
	insertMsg := func(id, sender string, rootID any, cmsg, body string, offsetSec int) {
		ts := baseTime.Add(time.Duration(offsetSec) * time.Second).Format("2006-01-02T15:04:05.000Z")
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO im_messages (id, remote_id, conversation_id, sender_member_id, root_id, client_msg_id, body, mentions_json, reactions_json, sync_state, created_at)
			VALUES (?, NULL, ?, ?, ?, ?, ?, '[]', '[]', 'local_only', ?)
		`, id, dm.ID, sender, rootID, cmsg, body, ts); err != nil {
			t.Fatalf("insertMsg %s: %v", id, err)
		}
	}

	// 105 valid roots (104 owner + 1 bot), 1 empty root, 1 oversize root, 2 valid replies, 1 orphan reply.
	for i := 0; i < 104; i++ {
		insertMsg(fmt.Sprintf("root_%03d", i), "mem_local_owner", nil, fmt.Sprintf("c_root_%03d", i), fmt.Sprintf("root body %d", i), i)
	}
	insertMsg("root_bot", bot.ID, nil, "c_root_bot", "bot reply root", 104)
	insertMsg("root_empty", "mem_local_owner", nil, "c_empty", "   \n\t ", 105)
	insertMsg("root_big", "mem_local_owner", nil, "c_big", strings.Repeat("x", im.MaxMessageBodyBytes+1), 106)
	insertMsg("reply_1", "mem_local_owner", "root_000", "c_reply_1", "reply to first root", 107)
	insertMsg("reply_2", bot.ID, "root_103", "c_reply_2", "bot reply to last root", 108)
	insertMsg("reply_orphan", "mem_local_owner", "root_empty", "c_reply_orphan", "orphan reply", 109)

	origCreatedAt := ""
	_ = db.Reader().QueryRowContext(ctx, `SELECT created_at FROM im_messages WHERE id = 'root_000'`).Scan(&origCreatedAt)

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"c4-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	// Exercise HTTP endpoints.
	handler := svc.Handler(im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	reqSync := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990/api/im/bots/c4-bot/dm-sync", bytes.NewBufferString(`{"enabled":true}`))
	reqSync.Header.Set("Content-Type", "application/json")
	reqSync.Header.Set("Origin", "http://127.0.0.1:8990")
	recSync := httptest.NewRecorder()
	handler.ServeHTTP(recSync, reqSync)
	if recSync.Code != http.StatusOK {
		t.Fatalf("POST dm-sync status=%d body=%s", recSync.Code, recSync.Body.String())
	}

	reqBF := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990/api/im/conversations/"+dm.ID+"/backfill", nil)
	reqBF.Header.Set("Origin", "http://127.0.0.1:8990")
	recBF := httptest.NewRecorder()
	handler.ServeHTTP(recBF, reqBF)
	if recBF.Code != http.StatusOK {
		t.Fatalf("POST backfill status=%d body=%s", recBF.Code, recBF.Body.String())
	}
	var bfRes im.BackfillResult
	if err := json.NewDecoder(recBF.Body).Decode(&bfRes); err != nil {
		t.Fatalf("decode backfill result: %v", err)
	}
	if bfRes.Total != 110 || bfRes.Imported != 107 || bfRes.Existing != 0 || bfRes.Skipped != 3 || bfRes.Unsupported {
		t.Fatalf("unexpected backfill counts: %+v", bfRes)
	}

	mu.Lock()
	defer mu.Unlock()
	if !sawSigned {
		t.Fatalf("expected Ed25519-signed ImportMessages requests")
	}
	// Expect 3 batches: 100 roots, 5 roots, 2 replies.
	if len(batches) != 3 || len(batches[0]) != 100 || len(batches[1]) != 5 || len(batches[2]) != 2 {
		t.Fatalf("expected batch sizes [100, 5, 2], got %d batches", len(batches))
	}
	for _, it := range batches[0] {
		if it.RootID != nil {
			t.Fatalf("reply appeared in root batch 0: %+v", it)
		}
	}
	for _, it := range batches[1] {
		if it.RootID != nil {
			t.Fatalf("reply appeared in root batch 1: %+v", it)
		}
		if it.ClientMsgID == "c_root_bot" {
			if it.AsBotID == nil || *it.AsBotID != "mem_bot_remote_c4" {
				t.Fatalf("expected as_bot_id=mem_bot_remote_c4 for bot message, got %v", it.AsBotID)
			}
		} else if it.AsBotID != nil {
			t.Fatalf("expected nil as_bot_id for owner message, got %v", *it.AsBotID)
		}
	}
	if batches[2][0].RootID == nil || *batches[2][0].RootID != "rm_0001" {
		t.Fatalf("expected reply_1 root_id=rm_0001, got %v", batches[2][0].RootID)
	}
	if batches[2][1].RootID == nil || *batches[2][1].RootID != "rm_0104" {
		t.Fatalf("expected reply_2 root_id=rm_0104, got %v", batches[2][1].RootID)
	}
	if markReadMsgID != "rm_0107" {
		t.Fatalf("expected MarkRead advanced to rm_0107, got %q", markReadMsgID)
	}
	var afterCreatedAt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT created_at FROM im_messages WHERE id = 'root_000'`).Scan(&afterCreatedAt)
	if afterCreatedAt != origCreatedAt {
		t.Fatalf("local created_at mutated: want %q got %q", origCreatedAt, afterCreatedAt)
	}

	// Idempotent re-run: clear remote_id on 2 messages and re-backfill -> Existing == 2.
	mu.Unlock()
	if _, err := db.Writer().ExecContext(ctx, `UPDATE im_messages SET remote_id = NULL, sync_state = 'local_only' WHERE id IN ('root_000', 'root_bot')`); err != nil {
		t.Fatalf("clear remote_id: %v", err)
	}
	bf2, err := svc.BackfillConversation(ctx, dm.ID)
	if err != nil {
		t.Fatalf("BackfillConversation re-run: %v", err)
	}
	if bf2.Existing != 2 || bf2.Imported != 0 {
		t.Fatalf("expected 2 existing on re-run, got %+v", bf2)
	}

	// 404 graceful degrade.
	return404.Store(true)
	if _, err := db.Writer().ExecContext(ctx, `UPDATE im_messages SET remote_id = NULL, sync_state = 'local_only' WHERE id = 'root_001'`); err != nil {
		t.Fatalf("clear remote_id for 404: %v", err)
	}
	bf404, err := svc.BackfillConversation(ctx, dm.ID)
	if err != nil {
		t.Fatalf("expected nil error on 404 degrade, got %v", err)
	}
	if !bf404.Unsupported {
		t.Fatalf("expected Unsupported=true on 404, got %+v", bf404)
	}
	if _, err := svc.Client().ImportMessages(ctx, "conv_remote_c4", []im.WireImportMessageItem{{ClientMsgID: "x", Body: "y", CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)}}); !errors.Is(err, im.ErrImportUnsupported) {
		t.Fatalf("expected ErrImportUnsupported from ImportMessages, got %v", err)
	}
	mu.Lock()
}

func TestTrackC5_WSClientRecognizesAskAndReactionUpdated(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	wsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/ws" {
			http.NotFound(w, r)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.WriteJSON(map[string]any{"type": "hello", "heartbeat_interval_ms": 60000})
		_ = conn.WriteJSON(map[string]any{"type": "replay.complete", "through_seq": 0})
		_ = conn.WriteJSON(map[string]any{"type": "reaction.updated", "seq": 1})
		_ = conn.WriteJSON(map[string]any{"type": "ask.created", "seq": 2})
		_ = conn.WriteJSON(map[string]any{"type": "ask.answered", "seq": 3})
		<-ctx.Done()
	}))
	defer wsSrv.Close()

	cli, err := im.NewCompanyClient(im.CompanyClientOptions{BaseURL: wsSrv.URL})
	if err != nil {
		t.Fatalf("NewCompanyClient: %v", err)
	}
	_, priv, _ := ed25519.GenerateKey(nil)
	cli.SetCredentials("dev_ws", "mem_ws", priv)

	var maxSeq atomic.Uint64
	var askAnsweredCh = make(chan struct{}, 1)
	doneSeqCh := make(chan struct{}, 1)

	wsc := im.NewWSClient(im.WSClientOptions{
		Client:       cli,
		PollFallback: time.Hour,
		Callbacks: im.WSClientCallbacks{
			GetLastSeq: func(context.Context) (uint64, error) { return maxSeq.Load(), nil },
			OnWakeHint: func(_ context.Context, observed uint64) (uint64, error) {
				if observed > maxSeq.Load() {
					maxSeq.Store(observed)
				}
				if observed >= 3 {
					select {
					case doneSeqCh <- struct{}{}:
					default:
					}
				}
				return maxSeq.Load(), nil
			},
			OnAskEvent: func(eventType string) {
				if eventType == "ask.answered" {
					select {
					case askAnsweredCh <- struct{}{}:
					default:
					}
				}
			},
		},
	})
	wsc.Start(ctx)
	defer wsc.Stop()

	select {
	case <-askAnsweredCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for OnAskEvent(ask.answered)")
	}
	select {
	case <-doneSeqCh:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for OnWakeHint seq=3, got %d", maxSeq.Load())
	}
}
