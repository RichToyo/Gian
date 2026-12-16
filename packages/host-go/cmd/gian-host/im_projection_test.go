package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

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
