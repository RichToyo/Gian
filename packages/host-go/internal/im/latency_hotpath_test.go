package im_test

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestMemberHotPathOmitsLargeMetadata(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	evBus := bus.New()
	memberCh, unsub := evBus.Subscribe("im:member", 8)
	defer unsub()

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store: store,
		Bus:   evBus,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_bots (id, name) VALUES ('heavy-bot', 'Heavy Bot')`); err != nil {
		t.Fatalf("insert pa_bots: %v", err)
	}
	blob := strings.Repeat("A", 200*1024)
	lookJSON := `{"kind":"image","data":"` + blob + `"}`
	bot, err := svc.RegisterLocalBot(ctx, "heavy-bot", "heavybot", "Heavy Bot", lookJSON)
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}

	// WS/bus im:member broadcast must omit the large metadata blob.
	select {
	case ev := <-memberCh:
		frame, ok := ev.Payload.(im.WSMemberEvent)
		if !ok {
			t.Fatalf("unexpected im:member payload type %T", ev.Payload)
		}
		if len(frame.Member.Metadata) != 0 {
			t.Fatalf("expected im:member broadcast metadata omitted, got %d bytes", len(frame.Member.Metadata))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for im:member broadcast")
	}

	// Full GetMember keeps metadata for Track D publish/update flows.
	full, err := store.GetMember(ctx, bot.ID)
	if err != nil || full == nil || !bytes.Contains(full.Metadata, []byte(blob[:64])) {
		t.Fatalf("expected GetMember to preserve metadata, got len=%d err=%v", len(full.Metadata), err)
	}

	// Lite & list queries omit metadata completely.
	lite, err := store.GetMemberLite(ctx, bot.ID)
	if err != nil || lite == nil || len(lite.Metadata) != 0 {
		t.Fatalf("expected GetMemberLite metadata omitted, got %+v err=%v", lite, err)
	}
	byLocal, err := store.GetMemberByLocalBotID(ctx, "heavy-bot")
	if err != nil || byLocal == nil || len(byLocal.Metadata) != 0 {
		t.Fatalf("expected GetMemberByLocalBotID metadata omitted, got %+v err=%v", byLocal, err)
	}
	listed, err := store.ListMembersScoped(ctx, "")
	if err != nil {
		t.Fatalf("ListMembersScoped: %v", err)
	}
	for _, m := range listed {
		if len(m.Metadata) != 0 {
			t.Fatalf("expected ListMembersScoped metadata omitted for %s, got %d bytes", m.ID, len(m.Metadata))
		}
	}

	conv, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "hot-path",
		MemberIDs: []string{bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	convMembers, err := store.ListConversationMembers(ctx, conv.ID)
	if err != nil {
		t.Fatalf("ListConversationMembers: %v", err)
	}
	for _, m := range convMembers {
		if len(m.Metadata) != 0 {
			t.Fatalf("expected ListConversationMembers metadata omitted for %s, got %d bytes", m.ID, len(m.Metadata))
		}
	}

	handler := svc.Handler(im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	for _, path := range []string{
		"/api/im/members",
		"/api/im/conversations/" + conv.ID,
		"/api/im/conversations/" + conv.ID + "/members",
	} {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990"+path, nil)
		req.Host = "127.0.0.1:8990"
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: status=%d body=%s", path, rec.Code, rec.Body.String())
		}
		if rec.Body.Len() > 16*1024 || bytes.Contains(rec.Body.Bytes(), []byte(blob[:64])) {
			t.Fatalf("GET %s serialized large metadata blob: %d bytes", path, rec.Body.Len())
		}
	}
}

func TestSendMessageEnrolledDoesNotBlockOnRemoteHTTP(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-LOCAL-FIRST")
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
	svc.Start(ctx)
	defer svc.Close()

	st, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-LOCAL-FIRST", DeviceLabel: "Mac",
	})
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// Create a synced company conversation via the mock server.
	srv.mu.Lock()
	remoteConv := im.WireConversation{
		ID:                "conv_remote_lf",
		Kind:              im.ConversationKindChannel,
		CreatedByMemberID: st.Member.ID,
		MemberIDs:         []string{st.Member.ID},
		CreatedAt:         im.NowTimestamp(),
		UpdatedAt:         im.NowTimestamp(),
	}
	name := "local-first"
	remoteConv.Name = &name
	srv.convs[remoteConv.ID] = remoteConv
	ev := srv.appendEventLocked(im.WireEventConversationCreated, im.WireConversationCreatedPayload{
		Conversation:  remoteConv,
		ActorMemberID: st.Member.ID,
	})
	srv.mu.Unlock()
	srv.broadcastWS(ev)
	waitUntil(t, 3*time.Second, func() bool {
		c, _ := store.GetConversation(ctx, remoteConv.ID)
		return c != nil
	})

	// Hold the mock server mutex so any synchronous HTTP call to Gian-IM would deadlock.
	srv.mu.Lock()
	defer srv.mu.Unlock()

	done := make(chan im.SendResult, 1)
	errCh := make(chan error, 1)
	go func() {
		res, serr := svc.SendMessage(ctx, remoteConv.ID, im.SendInput{
			Body:       "local first message",
			AsyncWakes: true,
		})
		if serr != nil {
			errCh <- serr
			return
		}
		done <- res
	}()

	select {
	case err := <-errCh:
		t.Fatalf("SendMessage: %v", err)
	case res := <-done:
		if res.Delivery != im.DeliveryPending {
			t.Fatalf("expected DeliveryPending, got %s", res.Delivery)
		}
	case <-time.After(time.Second):
		t.Fatal("SendMessage blocked on remote Gian-IM server")
	}
}

func TestWireConversationPreservesSecurityDMKey(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-SEC-DM")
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
	svc.Start(ctx)
	defer svc.Close()

	st, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-SEC-DM", DeviceLabel: "Mac",
	})
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	dmKey := "security:" + st.Member.ID
	srv.mu.Lock()
	secConv := im.WireConversation{
		ID:                "conv_sec_wire_1",
		Kind:              im.ConversationKindDM,
		DMKey:             &dmKey,
		CreatedByMemberID: st.Member.ID,
		MemberIDs:         []string{st.Member.ID},
		CreatedAt:         im.NowTimestamp(),
		UpdatedAt:         im.NowTimestamp(),
	}
	srv.convs[secConv.ID] = secConv
	ev := srv.appendEventLocked(im.WireEventConversationCreated, im.WireConversationCreatedPayload{
		Conversation:  secConv,
		ActorMemberID: st.Member.ID,
	})
	srv.mu.Unlock()
	srv.broadcastWS(ev)

	waitUntil(t, 3*time.Second, func() bool {
		c, gerr := store.GetConversation(ctx, secConv.ID)
		return gerr == nil && c != nil && c.DMKey == dmKey
	})
}
