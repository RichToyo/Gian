package imv2_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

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

func waitUntil(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestLocalModeCoreParityHTTPAndMCP(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	wsCap := &captureBroadcaster{}
	evBus := bus.New()

	var wakeMu sync.Mutex
	var wakes []im.BotWakeRequest

	rt, err := imv2.NewRuntime(ctx, imv2.EitherWay(t, imv2.Options{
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
	}, "helper"))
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

	// 12. Delete message (tombstone). The assistant has it by then: one that is deleted earlier may not
	// reach it any more.
	waitUntil(t, 2*time.Second, "the wake for the message that is deleted", func() bool {
		wakeMu.Lock()
		defer wakeMu.Unlock()
		return slices.ContainsFunc(wakes, func(w im.BotWakeRequest) bool { return w.Message.ID == r2Body.Message.ID })
	})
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
