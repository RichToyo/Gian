package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestIMChannelProjection(t *testing.T) {
	ctx := context.Background()
	h, db, _, rt := bootPhase2Runtime(t, false)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	call := func(method, path, body string) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Host = "127.0.0.1:48191"
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		var data map[string]any
		check(json.Unmarshal(w.Body.Bytes(), &data))
		return data
	}
	// Bypass PA lifecycle notifications to exercise discovery before IM registration.
	bot := pa.Bot{ID: "lazy_bot", Name: "TestBot"}
	_, err := db.Writer().ExecContext(ctx, "INSERT INTO pa_bots(id,name) VALUES(?,?)", bot.ID, bot.Name)
	check(err)
	directory := func() []any { return call("GET", "/api/pa/channels", "")["items"].([]any) }
	if rows := directory(); len(rows) != 0 {
		t.Fatal(rows)
	}
	mid := "bot_" + bot.ID
	candidate := func() map[string]any {
		data := call("GET", "/api/im/dm/search", "")
		for _, v := range data["items"].([]any) {
			m := v.(map[string]any)
			if m["memberId"] == mid && m["localBotId"] == bot.ID && m["isLocal"] == true {
				return m
			}
		}
		t.Fatal(data)
		return nil
	}
	candidate()
	cid := ""
	for _, key := range []string{"bot_id", "peer_member_id", "member_id"} {
		val := mid
		if key == "bot_id" {
			val = bot.ID
		}
		data := call("POST", "/api/im/dm", `{"`+key+`":"`+val+`"}`)
		if cid == "" {
			cid = data["channelId"].(string)
		}
		if cid == "" || cid != data["channelId"] || cid != data["id"] || cid != data["conversation"].(map[string]any)["id"] {
			t.Fatal(data)
		}
	}
	if m := candidate(); m["existingConversationId"] != cid {
		t.Fatal(m)
	}
	var linked string
	check(db.Reader().QueryRowContext(ctx, "SELECT im_member_id FROM pa_bots WHERE id=?", bot.ID).Scan(&linked))
	if linked != mid {
		t.Fatal(linked)
	}
	insert := func(id, sender string, root *string) {
		_, err := rt.IM.Store().InsertMessage(ctx, im.Message{ID: id, ClientMsgID: id, ConversationID: cid, Body: id, SenderMemberID: sender, RootID: root})
		check(err)
	}
	owner := rt.IM.ActiveSelfMemberID()
	insert("pa-entry:old", mid, nil)
	insert("second", mid, nil)
	root := "third"
	insert(root, owner, nil)
	insert("reply", mid, &root)
	b := rt.PA.UnifiedIMBridge()
	assertDir := func(unread float64, busy bool) {
		t.Helper()
		d := directory()[0].(map[string]any)
		if d["unread"] != unread || d["busy"] != busy {
			t.Fatal(d)
		}
	}
	assertDir(2, false)
	page, err := b.GetHistory(ctx, cid, "", 2)
	check(err)
	if page["readThrough"] != 0 || page["deliveredThrough"] != 3 {
		t.Fatal(page)
	}
	_, err = b.AckRead(ctx, cid, "1", nil, 1)
	check(err)
	assertDir(1, false)
	if _, err = b.AckRead(ctx, cid, "1", nil, 7); err == nil {
		t.Fatal("ack beyond page")
	}
	thread, err := b.GetThread(ctx, cid, root, "", 10)
	check(err)
	if thread["readThrough"] != 0 || thread["deliveredThrough"] != 2 || thread["root"].(map[string]any)["summary"].(map[string]any)["hasUnreadReplies"] != true {
		t.Fatal(thread)
	}
	_, err = b.AckRead(ctx, cid, "1", &root, 2)
	check(err)
	assertDir(1, false)
	thread, err = b.GetThread(ctx, cid, root, "", 10)
	check(err)
	if thread["readThrough"] != 2 {
		t.Fatal(thread)
	}
	_, err = b.AckRead(ctx, cid, "1", nil, 3)
	check(err)
	call("PUT", "/api/pa/channels/"+cid+"/reads", `{"epoch":"1","throughSeq":1}`)
	assertDir(0, false)
	for _, phase := range []im.ReceiptPhase{im.PhasePickedUp, im.PhaseThinking, im.PhaseWorking, im.PhaseDelegating, im.PhaseNeedsYou, im.PhaseWorking, im.PhaseDone, im.PhaseFailed} {
		_, err := rt.IM.UpdateReceipt(ctx, cid, im.Receipt{MessageID: root, BotMemberID: mid, Phase: &phase}, "")
		check(err)
		assertDir(0, phase != im.PhaseDone && phase != im.PhaseFailed && phase != im.PhaseNeedsYou)
		page, err = b.GetHistory(ctx, cid, "", 10)
		check(err)
		item := page["items"].([]map[string]any)[2]
		if page["readThrough"] != 3 || item["summary"].(map[string]any)["hasUnreadReplies"] != false {
			t.Fatal(page)
		}
		d := item["deliveries"].([]map[string]any)[0]
		state := string(phase)
		if phase == im.PhaseThinking || phase == im.PhaseDelegating || phase == im.PhaseNeedsYou {
			state = "working"
		}
		if phase == im.PhasePickedUp {
			state = "accepted"
		}
		thread, err = b.GetThread(ctx, cid, root, "", 10)
		check(err)
		if thread["root"].(map[string]any)["deliveries"].([]map[string]any)[0]["state"] != state {
			t.Fatal(thread)
		}
		if d["state"] != state || d["botId"] != bot.ID || d["phase"] != nil {
			t.Fatal(d)
		}
		p := call("GET", "/api/im/conversations/"+cid+"/receipts", "")["items"].([]any)[0].(map[string]any)
		if p["entryId"] != root || p["botId"] != bot.ID || p["phase"] != string(phase) {
			t.Fatal(p)
		}
	}
	ev, ok := mapIMChangedToChannelsChanged(im.WSChangedEvent{Scope: "receipt", ConversationID: cid})
	if !ok || ev["reason"] != "messages" || ev["channelId"] != cid {
		t.Fatal(ev)
	}
	_, err = db.Writer().ExecContext(ctx, "UPDATE pa_bots SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", bot.ID)
	check(err)
	if rows := directory(); len(rows) != 0 {
		t.Fatal(rows)
	}
}

func TestIMChannelProjectionHydratesBotAttachmentContextIDs(t *testing.T) {
	ctx := context.Background()
	h, db, _, rt := bootPhase2Runtime(t, false)
	bot := pa.Bot{ID: "attachment_bot", Name: "AttachmentBot"}
	if _, err := db.Writer().ExecContext(ctx, "INSERT INTO pa_bots(id,name) VALUES(?,?)", bot.ID, bot.Name); err != nil {
		t.Fatal(err)
	}
	opened := httptest.NewRecorder()
	openRequest := httptest.NewRequest("POST", "/api/im/dm", strings.NewReader(`{"bot_id":"attachment_bot"}`))
	openRequest.Host = "127.0.0.1:48191"
	openRequest.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(opened, openRequest)
	if opened.Code != 200 {
		t.Fatalf("open DM: %d %s", opened.Code, opened.Body.String())
	}
	var dm struct {
		ChannelID string `json:"channelId"`
	}
	if err := json.Unmarshal(opened.Body.Bytes(), &dm); err != nil {
		t.Fatal(err)
	}
	root, err := rt.IM.SendMessage(ctx, dm.ChannelID, im.SendInput{Body: "synthetic root"})
	if err != nil {
		t.Fatal(err)
	}
	asBot := "bot_" + bot.ID
	legacyComposer := []byte(`{"context_items":[{"type":"file","name":"notes.md","path":"/tmp/notes.md"}]}`)
	if _, err := rt.IM.SendMessage(ctx, dm.ChannelID, im.SendInput{
		Body: "synthetic reply", RootID: &root.Message.ID, AlsoSendToChannel: true,
		LocalComposer: legacyComposer, AsBotID: &asBot,
	}); err != nil {
		t.Fatal(err)
	}

	assertContextIDs := func(item map[string]any) {
		t.Helper()
		items, ok := item["context_items"].([]map[string]any)
		if !ok || len(items) != 1 {
			t.Fatalf("missing projected context items: %#v", item["context_items"])
		}
		if id, ok := items[0]["id"].(string); !ok || id == "" {
			t.Fatalf("context item has no contract-required ID: %#v", items[0])
		}
	}
	bridge := rt.PA.UnifiedIMBridge()
	history, err := bridge.GetHistory(ctx, dm.ChannelID, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	var mirrored bool
	for _, item := range history["items"].([]map[string]any) {
		if item["text"] == "synthetic reply" {
			mirrored = true
			assertContextIDs(item)
		}
	}
	if !mirrored {
		t.Fatal("also-sent bot reply missing from history")
	}
	thread, err := bridge.GetThread(ctx, dm.ChannelID, root.Message.ID, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	replies := thread["items"].([]map[string]any)
	if len(replies) != 1 {
		t.Fatalf("got %d thread replies, want 1", len(replies))
	}
	assertContextIDs(replies[0])

	driver := &imPAChannelDriver{imSvc: rt.IM}
	if _, err := driver.sendIM(ctx, bot.ID, "", map[string]any{
		"conversation_id": dm.ChannelID, "text": "synthetic attachment",
		"attachment_paths": []any{"/tmp/new-notes.md"},
	}); err != nil {
		t.Fatal(err)
	}
	history, err = bridge.GetHistory(ctx, dm.ChannelID, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range history["items"].([]map[string]any) {
		if item["text"] == "synthetic attachment" {
			assertContextIDs(item)
			return
		}
	}
	t.Fatal("new bot attachment message missing from history")
}

func TestIMChannelProjectionBroadcastMirror(t *testing.T) {
	ctx := context.Background()
	_, _, _, rt := bootPhase2Runtime(t, false)
	channel, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "broadcast-projection"})
	if err != nil {
		t.Fatal(err)
	}
	rootBody := "  Parent root\nwith details  " + strings.Repeat("x", 140)
	root, err := rt.IM.SendMessage(ctx, channel.ID, im.SendInput{Body: rootBody})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = rt.IM.SendMessage(ctx, channel.ID, im.SendInput{Body: "Thread only", RootID: &root.Message.ID}); err != nil {
		t.Fatal(err)
	}
	shared, err := rt.IM.SendMessage(ctx, channel.ID, im.SendInput{Body: "Shared reply", RootID: &root.Message.ID, AlsoSendToChannel: true})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	if _, err = rt.IM.SendMessage(ctx, channel.ID, im.SendInput{Body: "Later", RootID: &root.Message.ID}); err != nil {
		t.Fatal(err)
	}

	history, err := rt.PA.UnifiedIMBridge().GetHistory(ctx, channel.ID, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	items := history["items"].([]map[string]any)
	if len(items) != 2 {
		t.Fatalf("main history contains %d items, want root and broadcast only: %#v", len(items), items)
	}
	if items[0]["kind"] != "post" || items[0]["id"] != root.Message.ID {
		t.Fatalf("unexpected root projection: %#v", items[0])
	}
	if _, ok := items[0]["rootReplyCount"]; ok {
		t.Fatalf("unexpected rootReplyCount on root post: %#v", items[0]["rootReplyCount"])
	}
	broadcast := items[1]
	if broadcast["id"] == shared.Message.ID || broadcast["kind"] != "reply" || broadcast["rootId"] != root.Message.ID || broadcast["alsoSend"] != true {
		t.Fatalf("unexpected broadcast projection: %#v", broadcast)
	}
	expectedExcerpt := strings.Join(strings.Fields(rootBody), " ")[:120]
	if broadcast["rootExcerpt"] != expectedExcerpt || len(broadcast["rootExcerpt"].(string)) != 120 {
		t.Fatalf("unexpected root excerpt: %#v", broadcast["rootExcerpt"])
	}
	if broadcast["rootReplyCount"] != 3 {
		t.Fatalf("unexpected rootReplyCount: %#v", broadcast["rootReplyCount"])
	}
	for i := 0; i < 101; i++ {
		if _, err := rt.IM.SendMessage(ctx, channel.ID, im.SendInput{Body: "Intervening post"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := rt.IM.SendMessage(ctx, channel.ID, im.SendInput{Body: "Distant broadcast", RootID: &root.Message.ID, AlsoSendToChannel: true}); err != nil {
		t.Fatal(err)
	}
	latestOnly, err := rt.PA.UnifiedIMBridge().GetHistory(ctx, channel.ID, "", 1)
	if err != nil {
		t.Fatal(err)
	}
	latestItems := latestOnly["items"].([]map[string]any)
	if len(latestItems) != 1 || latestItems[0]["kind"] != "reply" || latestItems[0]["rootId"] != root.Message.ID {
		t.Fatalf("broadcast lost its root at a page boundary: %#v", latestItems)
	}
	if latestItems[0]["rootReplyCount"] != 4 || latestItems[0]["rootExcerpt"] != expectedExcerpt {
		t.Fatalf("broadcast lost rootReplyCount at a page boundary: %#v", latestItems[0]["rootReplyCount"])
	}

	thread, err := rt.PA.UnifiedIMBridge().GetThread(ctx, channel.ID, root.Message.ID, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if replies := thread["items"].([]map[string]any); len(replies) != 4 {
		t.Fatalf("thread contains %d replies, want 4", len(replies))
	}
}
