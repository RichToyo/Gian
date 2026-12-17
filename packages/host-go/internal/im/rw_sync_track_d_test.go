package im_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestTrackD1_BotLookPublishRenameAndMemberUpdated(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-TRACK-D1")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        im.NewMemoryKeyStore(),
		OutboxBaseDelay: 10 * time.Millisecond,
		OutboxMaxDelay:  40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.Start(ctx)
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-TRACK-D1", DeviceLabel: "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	initialLook := `{"kind":"letter","letter":"A","color":"ember"}`
	member, err := svc.RegisterLocalBot(ctx, "d1-bot", "d1bot", "Alpha Bot", initialLook)
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if len(member.Metadata) == 0 || !strings.Contains(string(member.Metadata), `"ember"`) {
		t.Fatalf("expected metadata.look on registered bot, got %s", string(member.Metadata))
	}

	// PublishBots must include metadata.look in POST /v1/bots.
	if _, err := svc.PublishBots(ctx, []string{"d1-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	rec, err := store.GetBotSync(ctx, "d1-bot")
	if err != nil || rec == nil || rec.RemoteMemberID == "" {
		t.Fatalf("GetBotSync after publish: %+v err=%v", rec, err)
	}
	srv.mu.Lock()
	remoteBot := srv.members[rec.RemoteMemberID]
	srv.mu.Unlock()
	if !strings.Contains(string(remoteBot.Metadata), `"ember"`) {
		t.Fatalf("expected remote bot metadata.look on publish, got %s", string(remoteBot.Metadata))
	}
	if !strings.Contains(string(remoteBot.Metadata), `"dm_visibility"`) {
		t.Fatalf("expected remote bot metadata.dm_visibility on publish, got %s", string(remoteBot.Metadata))
	}

	// Re-registering with unchanged display_name and empty look preserves metadata.look.
	unchanged, err := svc.RegisterLocalBot(ctx, "d1-bot", "d1bot", "Alpha Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot unchanged: %v", err)
	}
	if !strings.Contains(string(unchanged.Metadata), `"ember"`) {
		t.Fatalf("expected existing metadata.look preserved, got %s", string(unchanged.Metadata))
	}

	// Renaming and changing look triggers PATCH /v1/bots/{botId} asynchronously.
	updatedLook := `{"kind":"letter","letter":"B","color":"teal"}`
	if _, err := svc.RegisterLocalBot(ctx, "d1-bot", "d1bot", "Beta Bot", updatedLook); err != nil {
		t.Fatalf("RegisterLocalBot updated: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		b := srv.members[rec.RemoteMemberID]
		return b.DisplayName == "Beta Bot" &&
			strings.Contains(string(b.Metadata), `"teal"`) &&
			strings.Contains(string(b.Metadata), `"dm_visibility"`)
	})

	// Incoming member.updated preserves metadata.look into local im_members.
	remotePeerMeta := json.RawMessage(`{"look":{"kind":"letter","letter":"R","color":"plum"}}`)
	srv.mu.Lock()
	peer := im.WireMember{
		ID:          "mem_remote_peer_d1",
		Kind:        im.MemberKindBot,
		Handle:      "remotepeer",
		DisplayName: "Remote Peer",
		Status:      im.MemberStatusActive,
		Metadata:    remotePeerMeta,
		CreatedAt:   im.NowTimestamp(),
		UpdatedAt:   im.NowTimestamp(),
	}
	srv.members[peer.ID] = peer
	ev := srv.appendEventLocked(im.WireEventMemberUpdated, im.WireMemberUpdatedPayload{
		Member: peer,
		Reason: "profile_updated",
	})
	srv.mu.Unlock()
	srv.broadcastWS(ev)

	waitUntil(t, 3*time.Second, func() bool {
		m, gerr := store.GetMember(ctx, peer.ID)
		return gerr == nil && m != nil && strings.Contains(string(m.Metadata), `"plum"`)
	})
}

func TestTrackD2_ReactionPutStrictPayloadAndIngestion(t *testing.T) {
	// Verify CompanyClient.ToggleReaction sends PUT with strict B4 payload.
	var gotMethod string
	var gotPath string
	var gotBody map[string]any
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		var strict struct {
			Emoji   string  `json:"emoji"`
			On      bool    `json:"on"`
			AsBotID *string `json:"as_bot_id"`
		}
		if err := dec.Decode(&strict); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		gotBody = map[string]any{"emoji": strict.Emoji, "on": strict.On}
		if strict.AsBotID != nil {
			gotBody["as_bot_id"] = *strict.AsBotID
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"reactions":[{"emoji":"👍","count":1,"mine":true,"member_ids":["mem_bot_1"]}]}`))
	}))
	defer ts.Close()

	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	cli, err := im.NewCompanyClient(im.CompanyClientOptions{BaseURL: ts.URL})
	if err != nil {
		t.Fatalf("NewCompanyClient: %v", err)
	}
	cli.SetCredentials("dev_1", "mem_1", pair.PrivateKey)
	botID := "mem_bot_1"
	list, err := cli.ToggleReaction(context.Background(), "conv_1", "msg_1", im.WireToggleReactionRequest{
		Emoji:   "👍",
		On:      true,
		AsBotID: &botID,
	})
	if err != nil {
		t.Fatalf("ToggleReaction: %v", err)
	}
	if gotMethod != http.MethodPut {
		t.Fatalf("expected PUT, got %s", gotMethod)
	}
	if gotPath != "/v1/conversations/conv_1/messages/msg_1/reactions" {
		t.Fatalf("unexpected path %s", gotPath)
	}
	if gotBody["emoji"] != "👍" || gotBody["on"] != true || gotBody["as_bot_id"] != "mem_bot_1" {
		t.Fatalf("unexpected payload %+v", gotBody)
	}
	if len(list) != 1 || list[0].Emoji != "👍" {
		t.Fatalf("unexpected reactions %+v", list)
	}

	// Verify reaction.updated ingestion (both PascalCase MemberIDs and snake_case member_ids)
	// updates im_messages.reactions_json without writing to im_outbox and broadcasts im:changed.
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-TRACK-D2")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	evBus := bus.New()
	changedCh, unsub := evBus.Subscribe("im:changed", 64)
	defer unsub()

	var mu sync.Mutex
	var changedScopes []string
	go func() {
		for ev := range changedCh {
			if c, ok := ev.Payload.(im.WSChangedEvent); ok {
				mu.Lock()
				changedScopes = append(changedScopes, c.Scope)
				mu.Unlock()
			}
		}
	}()

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        im.NewMemoryKeyStore(),
		Bus:             evBus,
		OutboxBaseDelay: 10 * time.Millisecond,
		OutboxMaxDelay:  40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.Start(ctx)
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-TRACK-D2", DeviceLabel: "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	conv, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "d2-react"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	sent, err := svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "hello", ClientMsgID: "d2-msg-1"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	var remoteConvID, remoteMsgID string
	waitUntil(t, 3*time.Second, func() bool {
		c, _ := store.ResolveRemoteIDStrict(ctx, "conversation", conv.ID)
		m, _ := store.ResolveRemoteIDStrict(ctx, "message", sent.Message.ID)
		remoteConvID, remoteMsgID = c, m
		return c != "" && m != ""
	})

	// Emit reaction.updated using PascalCase MemberIDs (Track B reactions.Aggregate shape).
	pascalPayload := json.RawMessage(`{
		"type": "reaction.updated",
		"conversation_id": "` + remoteConvID + `",
		"message_id": "` + remoteMsgID + `",
		"member_id": "mem_colleague",
		"emoji": "🚀",
		"on": true,
		"reactions": [{"Emoji":"🚀","Count":1,"Mine":true,"MemberIDs":["mem_colleague"]}]
	}`)
	srv.mu.Lock()
	ev1 := srv.appendEventLocked(im.WireEventReactionUpdated, pascalPayload)
	srv.mu.Unlock()
	srv.broadcastWS(ev1)

	waitUntil(t, 3*time.Second, func() bool {
		got, gerr := svc.GetReactions(ctx, conv.ID, sent.Message.ID)
		return gerr == nil && len(got) == 1 && got[0].Emoji == "🚀" && len(got[0].MemberIDs) == 1 && got[0].MemberIDs[0] == "mem_colleague"
	})

	// Verify reaction.updated did NOT enqueue anything into im_outbox.
	var outboxCount int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_outbox`).Scan(&outboxCount); err != nil {
		t.Fatalf("query im_outbox: %v", err)
	}
	if outboxCount != 0 {
		t.Fatalf("expected 0 outbox rows after reaction.updated, got %d", outboxCount)
	}

	// Emit reaction.updated using snake_case member_ids removing the reaction.
	snakePayload := json.RawMessage(`{
		"type": "reaction.updated",
		"conversation_id": "` + remoteConvID + `",
		"message_id": "` + remoteMsgID + `",
		"member_id": "mem_colleague",
		"emoji": "🚀",
		"on": false,
		"reactions": []
	}`)
	srv.mu.Lock()
	ev2 := srv.appendEventLocked(im.WireEventReactionUpdated, snakePayload)
	srv.mu.Unlock()
	srv.broadcastWS(ev2)

	waitUntil(t, 3*time.Second, func() bool {
		got, gerr := svc.GetReactions(ctx, conv.ID, sent.Message.ID)
		return gerr == nil && len(got) == 0
	})

	// Verify reaction change scope was broadcast.
	waitUntil(t, 2*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		for _, s := range changedScopes {
			if s == "reaction" {
				return true
			}
		}
		return false
	})

	// Verify ask.updated triggers im:changed with scope "ask".
	srv.mu.Lock()
	evAsk := srv.appendEventLocked(im.WireEventAskUpdated, json.RawMessage(`{"ask_id":"ask_1","status":"answered"}`))
	srv.mu.Unlock()
	srv.broadcastWS(evAsk)

	waitUntil(t, 3*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		for _, s := range changedScopes {
			if s == "ask" {
				return true
			}
		}
		return false
	})
}

func TestTrackD3_ListBotsIncludesDMSyncFields(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-TRACK-D3")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        im.NewMemoryKeyStore(),
		OutboxBaseDelay: 10 * time.Millisecond,
		OutboxMaxDelay:  40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.Start(ctx)
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-TRACK-D3", DeviceLabel: "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.RegisterLocalBot(ctx, "d3-bot", "d3bot", "D3 Bot"); err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"d3-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	before, err := svc.ListBots(ctx)
	if err != nil || len(before.Bots) != 1 {
		t.Fatalf("ListBots before: %+v err=%v", before, err)
	}
	if before.Bots[0].DMSyncEnabled || before.Bots[0].DMConversationID != "" {
		t.Fatalf("expected DM sync opt-in disabled by default, got %+v", before.Bots[0])
	}

	res, err := svc.EnableBotDMSync(ctx, "d3-bot", true)
	if err != nil || !res.Enabled || res.ConversationID == "" {
		t.Fatalf("EnableBotDMSync: %+v err=%v", res, err)
	}

	after, err := svc.ListBots(ctx)
	if err != nil || len(after.Bots) != 1 {
		t.Fatalf("ListBots after: %+v err=%v", after, err)
	}
	if !after.Bots[0].DMSyncEnabled || after.Bots[0].DMConversationID != res.ConversationID {
		t.Fatalf("expected dm_sync_enabled=true and dm_conversation_id=%s, got %+v", res.ConversationID, after.Bots[0])
	}
}
