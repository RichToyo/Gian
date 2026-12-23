package imv2_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/core"
	"github.com/RichToyo/Gian-IM/pkg/store/sqlite"
	"github.com/RichToyo/Gian-IM/pkg/transport/httpapi"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

type captureBroadcaster struct {
	mu   sync.Mutex
	msgs []ws.OutboundMessage
}

func (c *captureBroadcaster) Broadcast(msg ws.OutboundMessage) {
	c.mu.Lock()
	c.msgs = append(c.msgs, msg)
	c.mu.Unlock()
}

func doIMJSON(t *testing.T, handler http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, "http://127.0.0.1:8990"+path, reader)
	req.Host = "127.0.0.1:8990"
	req.Header.Set("Origin", "http://127.0.0.1:8990")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestLocalModeCoreParityHTTPAndMCP(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	wsCap := &captureBroadcaster{}
	evBus := bus.New()

	var wakeMu sync.Mutex
	var wakes []im.BotWakeRequest

	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:     dir,
		LocalHostID: "mac-local-1",
		WSHub:       wsCap,
		Bus:         evBus,
		WakeFunc: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			wakeMu.Lock()
			wakes = append(wakes, req)
			wakeMu.Unlock()
			return im.BotWakeResult{}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewRuntime local: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()
	rt.RegisterLocalBot(imv2.LocalBot{
		ID:          "helper",
		MemberID:    "bot_helper",
		Handle:      "helper",
		DisplayName: "Helper Bot",
	})
	rt.Start(ctx)

	if rt.Mode() != imv2.ModeLocal {
		t.Fatalf("expected ModeLocal, got %s", rt.Mode())
	}

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	// 1. Status (unenrolled in standalone local mode).
	stRec := doIMJSON(t, mux, "GET", "/api/im/status", nil)
	if stRec.Code != http.StatusOK {
		t.Fatalf("status: %d %s", stRec.Code, stRec.Body.String())
	}

	// 2. Create channel with local bot member.
	crRec := doIMJSON(t, mux, "POST", "/api/im/conversations", map[string]any{
		"name":       "engineering",
		"topic":      "v2 rollout",
		"member_ids": []string{"bot_helper"},
	})
	if crRec.Code != http.StatusCreated {
		t.Fatalf("create channel: %d %s", crRec.Code, crRec.Body.String())
	}
	var crBody struct {
		Conversation im.Conversation `json:"conversation"`
	}
	if err := json.Unmarshal(crRec.Body.Bytes(), &crBody); err != nil {
		t.Fatalf("decode create channel: %v", err)
	}
	convID := crBody.Conversation.ID

	// Update channel.
	updRec := doIMJSON(t, mux, "PATCH", "/api/im/conversations/"+convID, map[string]any{"topic": "updated topic"})
	if updRec.Code != http.StatusOK {
		t.Fatalf("update channel: %d %s", updRec.Code, updRec.Body.String())
	}

	// Verify members and local host tagging.
	memRec := doIMJSON(t, mux, "GET", "/api/im/conversations/"+convID+"/members", nil)
	if memRec.Code != http.StatusOK {
		t.Fatalf("list members: %d %s", memRec.Code, memRec.Body.String())
	}
	var memBody struct {
		Members []im.Member `json:"members"`
	}
	_ = json.Unmarshal(memRec.Body.Bytes(), &memBody)
	if len(memBody.Members) != 2 {
		t.Fatalf("expected 2 members, got %d", len(memBody.Members))
	}

	// 3. Send root message mentioning @helper.
	sendRec := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/messages", map[string]any{
		"body":     "Hello @helper, please check",
		"mentions": []string{"bot_helper"},
	})
	if sendRec.Code != http.StatusCreated {
		t.Fatalf("send root: %d %s", sendRec.Code, sendRec.Body.String())
	}
	var sendBody struct {
		Message  imv2.WireMessage  `json:"message"`
		Delivery im.DeliveryStatus `json:"delivery"`
	}
	_ = json.Unmarshal(sendRec.Body.Bytes(), &sendBody)
	if sendBody.Delivery != im.DeliverySent {
		t.Fatalf("expected delivery=sent, got %s", sendBody.Delivery)
	}
	rootID := sendBody.Message.ID

	// Wait briefly for local subscribe goroutine to dispatch wake.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		wakeMu.Lock()
		n := len(wakes)
		wakeMu.Unlock()
		if n >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	wakeMu.Lock()
	if len(wakes) != 1 || wakes[0].LocalBotID != "helper" {
		t.Fatalf("expected 1 wake for helper, got %+v", wakes)
	}
	wakeMu.Unlock()

	// 4. Send thread reply (normal) and thread reply (also_send=true).
	r1Rec := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/messages", map[string]any{
		"body":    "thread only reply",
		"root_id": rootID,
	})
	if r1Rec.Code != http.StatusCreated {
		t.Fatalf("send reply1: %d %s", r1Rec.Code, r1Rec.Body.String())
	}
	r2Rec := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/messages", map[string]any{
		"body":                 "also sent reply",
		"root_id":              rootID,
		"also_send_to_channel": true,
	})
	if r2Rec.Code != http.StatusCreated {
		t.Fatalf("send reply2: %d %s", r2Rec.Code, r2Rec.Body.String())
	}
	var r2Body struct {
		Message imv2.WireMessage `json:"message"`
	}
	_ = json.Unmarshal(r2Rec.Body.Bytes(), &r2Body)

	// Main timeline must have single-row projection: root + also_send reply (2 rows total, no duplicate!).
	listRec := doIMJSON(t, mux, "GET", "/api/im/conversations/"+convID+"/messages", nil)
	var listBody struct {
		Messages []imv2.WireMessage `json:"messages"`
	}
	_ = json.Unmarshal(listRec.Body.Bytes(), &listBody)
	if len(listBody.Messages) != 2 {
		t.Fatalf("expected 2 main timeline rows (root + also_send), got %d: %s", len(listBody.Messages), listRec.Body.String())
	}
	if listBody.Messages[1].ID != r2Body.Message.ID || !listBody.Messages[1].AlsoSend {
		t.Fatalf("expected single-row also_send projection with original reply ID %s, got %+v", r2Body.Message.ID, listBody.Messages[1])
	}

	// Thread view must have root + both replies (3 rows).
	thRec := doIMJSON(t, mux, "GET", "/api/im/conversations/"+convID+"/threads/"+rootID, nil)
	var thBody struct {
		Messages []imv2.WireMessage `json:"messages"`
	}
	_ = json.Unmarshal(thRec.Body.Bytes(), &thBody)
	if len(thBody.Messages) != 3 {
		t.Fatalf("expected 3 thread rows, got %d", len(thBody.Messages))
	}

	// 5. Real Edit (NO 501!).
	editRec := doIMJSON(t, mux, "PATCH", "/api/im/conversations/"+convID+"/messages/"+rootID, map[string]any{
		"body": "Hello @helper, edited!",
	})
	if editRec.Code != http.StatusOK {
		t.Fatalf("edit message: %d %s", editRec.Code, editRec.Body.String())
	}
	var editBody struct {
		Message imv2.WireMessage `json:"message"`
	}
	_ = json.Unmarshal(editRec.Body.Bytes(), &editBody)
	if editBody.Message.Body != "Hello @helper, edited!" || editBody.Message.EditedAt == nil {
		t.Fatalf("unexpected edited message: %+v", editBody.Message)
	}

	// 6. Reactions (HTTP owner + MCP bot ReactEntry envelope & actor ID!).
	rxOn := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/messages/"+rootID+"/reactions", map[string]any{
		"emoji": "👍",
		"on":    true,
	})
	if rxOn.Code != http.StatusOK {
		t.Fatalf("reaction on: %d %s", rxOn.Code, rxOn.Body.String())
	}
	// Idempotent second on=true should not remove it.
	rxOn2 := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/messages/"+rootID+"/reactions", map[string]any{
		"emoji": "👍",
		"on":    true,
	})
	var rxBody struct {
		Reactions []im.Reaction `json:"reactions"`
	}
	_ = json.Unmarshal(rxOn2.Body.Bytes(), &rxBody)
	if len(rxBody.Reactions) != 1 || len(rxBody.Reactions[0].MemberIDs) != 1 || rxBody.Reactions[0].MemberIDs[0] != imv2.DefaultLocalOwnerID {
		t.Fatalf("unexpected owner reactions: %+v", rxBody.Reactions)
	}

	// MCP/PA ChannelDriver ReactEntry must return {"reactions": [...]} with bot_helper actor.
	drv := rt.NewChannelDriver()
	reactRes, err := drv.ReactEntry(ctx, pa.ChannelReactRequest{
		BotID:   "helper",
		EntryID: rootID,
		Emoji:   "👍",
		Present: true,
	})
	if err != nil {
		t.Fatalf("ReactEntry: %v", err)
	}
	reactMap, ok := reactRes.(map[string]any)
	if !ok {
		t.Fatalf("expected map envelope from ReactEntry, got %T", reactRes)
	}
	botReactions, ok := reactMap["reactions"].([]im.Reaction)
	if !ok || len(botReactions) != 1 || len(botReactions[0].MemberIDs) != 2 {
		t.Fatalf("expected 2 reactors (owner + bot_helper), got %+v", reactMap)
	}

	// 7. Pin & Unpin.
	pinRec := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/messages/"+rootID+"/pin", map[string]any{})
	if pinRec.Code != http.StatusOK {
		t.Fatalf("pin: %d %s", pinRec.Code, pinRec.Body.String())
	}
	var pinBody struct {
		Pins []im.PinRecord `json:"pins"`
	}
	_ = json.Unmarshal(pinRec.Body.Bytes(), &pinBody)
	if len(pinBody.Pins) != 1 || pinBody.Pins[0].MessageID != rootID {
		t.Fatalf("unexpected pins: %+v", pinBody.Pins)
	}
	unpinRec := doIMJSON(t, mux, "DELETE", "/api/im/conversations/"+convID+"/messages/"+rootID+"/pin", nil)
	if unpinRec.Code != http.StatusOK {
		t.Fatalf("unpin: %d %s", unpinRec.Code, unpinRec.Body.String())
	}

	// 8. Read cursor, thread read cursor, mark all threads read.
	if rec := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/read", map[string]any{"last_read_message_id": r2Body.Message.ID}); rec.Code != http.StatusOK {
		t.Fatalf("mark read: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doIMJSON(t, mux, "GET", "/api/im/conversations/"+convID+"/read", nil); rec.Code != http.StatusOK {
		t.Fatalf("get read cursor: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/threads/"+rootID+"/read", map[string]any{"seq": r2Body.Message.Seq}); rec.Code != http.StatusOK {
		t.Fatalf("mark thread read: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/threads/read-all", map[string]any{}); rec.Code != http.StatusOK {
		t.Fatalf("mark all threads read: %d %s", rec.Code, rec.Body.String())
	}

	// 9. Thread follow.
	folRec := doIMJSON(t, mux, "POST", "/api/im/conversations/"+convID+"/threads/"+rootID+"/follow", map[string]any{"following": true})
	if folRec.Code != http.StatusOK {
		t.Fatalf("thread follow: %d %s", folRec.Code, folRec.Body.String())
	}
	var folBody struct {
		Follows []contract.ThreadFollow `json:"follows"`
	}
	_ = json.Unmarshal(folRec.Body.Bytes(), &folBody)
	if len(folBody.Follows) != 1 || !folBody.Follows[0].Following {
		t.Fatalf("unexpected follows: %+v", folBody.Follows)
	}

	// 10. Later (saved).
	latRec := doIMJSON(t, mux, "POST", "/api/im/later", map[string]any{
		"conversation_id": convID,
		"message_id":      rootID,
		"saved":           true,
	})
	if latRec.Code != http.StatusOK {
		t.Fatalf("set later: %d %s", latRec.Code, latRec.Body.String())
	}
	var latBody struct {
		Items []im.LaterItem `json:"items"`
	}
	_ = json.Unmarshal(latRec.Body.Bytes(), &latBody)
	if len(latBody.Items) != 1 || latBody.Items[0].Message.ID != rootID {
		t.Fatalf("unexpected later items: %+v", latBody.Items)
	}

	// 11. Drafts.
	drRec := doIMJSON(t, mux, "PUT", "/api/im/drafts", map[string]any{
		"conversation_id": convID,
		"body":            "work in progress",
	})
	if drRec.Code != http.StatusOK {
		t.Fatalf("save draft: %d %s", drRec.Code, drRec.Body.String())
	}
	var drBody struct {
		Drafts []im.Draft `json:"drafts"`
	}
	_ = json.Unmarshal(drRec.Body.Bytes(), &drBody)
	if len(drBody.Drafts) != 1 || drBody.Drafts[0].Body != "work in progress" {
		t.Fatalf("unexpected drafts: %+v", drBody.Drafts)
	}

	// 12. Delete message (tombstone).
	delRec := doIMJSON(t, mux, "DELETE", "/api/im/conversations/"+convID+"/messages/"+r2Body.Message.ID, nil)
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete message: %d %s", delRec.Code, delRec.Body.String())
	}
	var delBody struct {
		Deleted bool             `json:"deleted"`
		Message imv2.WireMessage `json:"message"`
	}
	_ = json.Unmarshal(delRec.Body.Bytes(), &delBody)
	if !delBody.Deleted || delBody.Message.DeletedAt == nil || delBody.Message.Body != "" {
		t.Fatalf("expected tombstone, got %+v", delBody)
	}

	// 13. Working bar endpoint returns 200 OK with items list (zero 501 routes).
	workRec := doIMJSON(t, mux, "GET", "/api/im/working?conversation_id="+convID, nil)
	if workRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /api/im/working, got %d %s", workRec.Code, workRec.Body.String())
	}
	var workBody struct {
		Items []im.WorkingBarItem `json:"items"`
	}
	if err := json.Unmarshal(workRec.Body.Bytes(), &workBody); err != nil {
		t.Fatalf("decode /api/im/working: %v", err)
	}

	waitUntil(t, 2*time.Second, "both unmentioned owner replies wake in thread scope", func() bool {
		wakeMu.Lock()
		defer wakeMu.Unlock()
		return len(wakes) >= 3
	})
	wakeMu.Lock()
	for _, wake := range wakes[1:] {
		if wake.Message.RootID == nil || *wake.Message.RootID != rootID || wake.LocalBotID != "helper" {
			wakeMu.Unlock()
			t.Fatalf("wrong solo thread wake: %+v", wake)
		}
	}
	wakeMu.Unlock()
	// 14. MCP CallIM send + read + edit.
	if _, err := drv.CallIM(ctx, "helper", "", "im.messages.send", map[string]any{
		"conversation_id": convID,
		"text":            "bot reply from mcp",
	}); err != nil {
		t.Fatalf("CallIM send: %v", err)
	}
	// Bot self-authored message must not wake itself.
	time.Sleep(50 * time.Millisecond)
	wakeMu.Lock()
	if len(wakes) != 3 {
		t.Fatalf("self-authored bot message triggered unexpected wake: %d", len(wakes))
	}
	wakeMu.Unlock()
}

type signedDeviceAuth struct {
	companyID string
	deviceID  string
	pubKey    ed25519.PublicKey
	actor     contract.Actor
}

func (a signedDeviceAuth) Authenticate(r *http.Request) (string, contract.Actor, error) {
	var body []byte
	if r.Body != nil {
		var err error
		body, err = io.ReadAll(r.Body)
		if err != nil {
			return "", contract.Actor{}, &contract.Error{Code: contract.Invalid, Message: "read body failed"}
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
	}
	devID, _, err := im.VerifyRequestSignature(r, a.pubKey, body, time.Now().UTC())
	if err != nil || devID != a.deviceID {
		return "", contract.Actor{}, &contract.Error{Code: contract.Unauthenticated, Message: "invalid signature"}
	}
	return a.companyID, a.actor, nil
}

func TestRemoteModeSignedAuthOfflineQueueAndFailClosed(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()

	// Real Gian-IM V2 backend (sqlite store + core service + httpapi handler).
	serverStore, err := sqlite.Open(filepath.Join(dir, "server.db"))
	if err != nil {
		t.Fatalf("open server sqlite: %v", err)
	}
	defer func() { _ = serverStore.Close() }()
	serverCore := core.New(serverStore, nil, nil)

	keyPair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("generate keypair: %v", err)
	}
	ownerActor := contract.Actor{Kind: contract.Human, ID: "mem_owner_1", HostID: "mac-1"}
	handler := httpapi.New(serverCore, signedDeviceAuth{
		companyID: "comp_1",
		deviceID:  "dev_1",
		pubKey:    keyPair.PublicKey,
		actor:     ownerActor,
	})

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	addr := ln.Addr().String()
	srv := &httptest.Server{Listener: ln, Config: &http.Server{Handler: handler}}
	srv.Start()
	defer func() {
		if srv != nil {
			srv.Close()
		}
	}()

	var wakeMu sync.Mutex
	var wakes []im.BotWakeRequest
	var deliveredMu sync.Mutex
	var delivered []contract.Message

	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:           filepath.Join(dir, "client"),
		LocalHostID:       "mac-1",
		CompanyID:         "comp_1",
		RemoteURLOverride: "http://" + addr,
		Account: &im.AccountRecord{
			State:        im.AccountStateEnrolled,
			ServerURL:    "http://" + addr,
			DeviceID:     "dev_1",
			MemberID:     ownerActor.ID,
			EnrollmentID: "comp_1",
		},
		SignRequest: func(req *http.Request, body []byte) error {
			return im.SignRequest(req, "dev_1", keyPair.PrivateKey, body, time.Now().UTC())
		},
		WakeFunc: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			wakeMu.Lock()
			wakes = append(wakes, req)
			wakeMu.Unlock()
			return im.BotWakeResult{}, nil
		},
		OnDelivered: func(msg contract.Message) {
			deliveredMu.Lock()
			delivered = append(delivered, msg)
			deliveredMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewRuntime remote: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()
	rt.RegisterLocalBot(imv2.LocalBot{ID: "localbot", MemberID: "bot_localbot", Handle: "localbot"})

	if rt.Mode() != imv2.ModeRemote {
		t.Fatalf("expected ModeRemote, got %s", rt.Mode())
	}

	// Create DM with local-only bot.
	dm, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "op-dm-1",
		Actor:     ownerActor,
		CompanyID: "comp_1",
		Kind:      contract.DM,
	})
	if err != nil {
		t.Fatalf("create remote dm: %v", err)
	}
	if err := rt.Client().UpsertMember(ctx, contract.UpsertMemberCmd{
		OpID:           "op-dm-mem-1",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		Member: contract.Member{
			Actor:  contract.Actor{Kind: contract.Bot, ID: "bot_localbot", HostID: "mac-1"},
			Role:   contract.Participant,
			HostID: "mac-1",
		},
	}); err != nil {
		t.Fatalf("add local bot to dm: %v", err)
	}
	// Warm member snapshot & wake cache.
	if _, err := rt.RefreshMembers(ctx, dm.ID); err != nil {
		t.Fatalf("RefreshMembers dm: %v", err)
	}

	// Create channel with a remote bot (different HostID).
	ch, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "op-ch-1",
		Actor:     ownerActor,
		CompanyID: "comp_1",
		Kind:      contract.Channel,
		Name:      "remote-team",
	})
	if err != nil {
		t.Fatalf("create remote ch: %v", err)
	}
	if err := rt.Client().UpsertMember(ctx, contract.UpsertMemberCmd{
		OpID:           "op-ch-mem-1",
		Actor:          ownerActor,
		ConversationID: ch.ID,
		Member: contract.Member{
			Actor:  contract.Actor{Kind: contract.Bot, ID: "bot_remote", HostID: "linux-other"},
			Role:   contract.Participant,
			HostID: "linux-other",
		},
	}); err != nil {
		t.Fatalf("add remote bot to ch: %v", err)
	}
	if _, err := rt.RefreshMembers(ctx, ch.ID); err != nil {
		t.Fatalf("RefreshMembers ch: %v", err)
	}

	// Online send / edit / reaction round-trip.
	onlineMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "c-online-1",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		Body:           "hello online",
	})
	if err != nil {
		t.Fatalf("online send: %v", err)
	}
	if err := rt.Client().EditMessage(ctx, contract.EditMessageCmd{
		OpID:           "op-edit-1",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		MessageID:      onlineMsg.ID,
		Body:           "hello online edited",
	}); err != nil {
		t.Fatalf("online edit: %v", err)
	}
	if err := rt.Client().ToggleReaction(ctx, contract.ToggleReactionCmd{
		OpID:           "op-rx-1",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		MessageID:      onlineMsg.ID,
		Emoji:          "🔥",
	}); err != nil {
		t.Fatalf("online reaction: %v", err)
	}

	// Verify delete works online too.
	tmpMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "c-online-del",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		Body:           "to be deleted",
	})
	if err != nil {
		t.Fatalf("online send tmp: %v", err)
	}
	if err := rt.Client().DeleteMessage(ctx, contract.DeleteMessageCmd{
		OpID:           "op-del-1",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		MessageID:      tmpMsg.ID,
	}); err != nil {
		t.Fatalf("online delete: %v", err)
	}

	// --- Simulate OFFLINE (shut down server) ---
	srv.Close()
	srv = nil

	// 1. Owner + local-only bot DM: SendMessage queues pending AND invokes WakeFunc immediately.
	p1, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "c-off-1",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		Body:           "offline first",
	})
	if err != nil || !p1.Pending {
		t.Fatalf("expected pending offline send 1, got msg=%+v err=%v", p1, err)
	}
	p2, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "c-off-2",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		Body:           "offline second",
	})
	if err != nil || !p2.Pending {
		t.Fatalf("expected pending offline send 2, got msg=%+v err=%v", p2, err)
	}
	// Duplicate ClientMsgID while pending returns pending without duplicate enqueue or duplicate wake.
	p1Dup, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "c-off-1",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		Body:           "offline first",
	})
	if err != nil || !p1Dup.Pending {
		t.Fatalf("expected idempotent pending send, got msg=%+v err=%v", p1Dup, err)
	}

	wakeMu.Lock()
	if len(wakes) != 2 || wakes[0].LocalBotID != "localbot" || wakes[1].LocalBotID != "localbot" {
		t.Fatalf("expected 2 immediate offline wakes for localbot, got %d: %+v", len(wakes), wakes)
	}
	wakeMu.Unlock()

	// 2. Channel with remote bot: offline SendMessage MUST fail closed.
	_, err = rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "c-off-remote",
		Actor:          ownerActor,
		ConversationID: ch.ID,
		Body:           "should fail closed",
	})
	var ce *contract.Error
	if !errors.As(err, &ce) || ce.Code != contract.OfflineUnsupported {
		t.Fatalf("expected OfflineUnsupported on remote-bot channel, got %v", err)
	}

	// 3. Offline edit & delete MUST fail closed.
	err = rt.Client().EditMessage(ctx, contract.EditMessageCmd{
		OpID:           "op-edit-off",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		MessageID:      onlineMsg.ID,
		Body:           "should fail",
	})
	if !errors.As(err, &ce) || ce.Code != contract.OfflineUnsupported {
		t.Fatalf("expected OfflineUnsupported on offline edit, got %v", err)
	}
	err = rt.Client().DeleteMessage(ctx, contract.DeleteMessageCmd{
		OpID:           "op-del-off",
		Actor:          ownerActor,
		ConversationID: dm.ID,
		MessageID:      onlineMsg.ID,
	})
	if !errors.As(err, &ce) || ce.Code != contract.OfflineUnsupported {
		t.Fatalf("expected OfflineUnsupported on offline delete, got %v", err)
	}

	// --- Restart server on same address ---
	ln2, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("re-listen %s: %v", addr, err)
	}
	srv = &httptest.Server{Listener: ln2, Config: &http.Server{Handler: handler}}
	srv.Start()

	if err := rt.FlushOfflineQueue(ctx); err != nil {
		t.Fatalf("FlushOfflineQueue: %v", err)
	}
	// Flushing again is a no-op.
	if err := rt.FlushOfflineQueue(ctx); err != nil {
		t.Fatalf("second FlushOfflineQueue: %v", err)
	}

	deliveredMu.Lock()
	if len(delivered) != 2 || delivered[0].ClientMsgID != "c-off-1" || delivered[1].ClientMsgID != "c-off-2" {
		t.Fatalf("expected FIFO delivery of c-off-1 then c-off-2, got %+v", delivered)
	}
	deliveredMu.Unlock()

	// Verify server has exact FIFO messages, zero duplicates.
	allMsgs, err := rt.Client().ListMessages(ctx, dm.ID, "")
	if err != nil {
		t.Fatalf("ListMessages after flush: %v", err)
	}
	if len(allMsgs) != 4 {
		t.Fatalf("expected 4 total messages (2 online + 2 flushed), got %d", len(allMsgs))
	}
	if allMsgs[2].ClientMsgID != "c-off-1" || allMsgs[3].ClientMsgID != "c-off-2" {
		t.Fatalf("unexpected FIFO order on server: %+v", allMsgs)
	}

	// Start remote sync loop: catch-up must advance after_seq and persist it,
	// and MUST NOT double-wake localbot for c-off-1/c-off-2 already woken on OnPending.
	rt.Start(ctx)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if rt.AfterSeq() > 0 && rt.Status().ConnectionState == im.ConnConnected {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if rt.AfterSeq() == 0 {
		t.Fatalf("expected after_seq to advance after remote catch-up")
	}
	if st := rt.Status(); st.ConnectionState != im.ConnConnected {
		t.Fatalf("expected connected state, got %s", st.ConnectionState)
	}
}
