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

func TestIMHomeAndFollowedThreadsFromSQLite(t *testing.T) {
	ctx := context.Background()
	h, db, _, rt := bootPhase2Runtime(t, false)
	call := func(method, path, body string) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Host = "127.0.0.1:48191"
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		var data map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &data); err != nil {
			t.Fatal(err)
		}
		return data
	}

	bot := pa.Bot{ID: "thread_bot", Name: "ThreadBot"}
	if _, err := db.Writer().ExecContext(ctx, "INSERT INTO pa_bots(id,name) VALUES(?,?)", bot.ID, bot.Name); err != nil {
		t.Fatal(err)
	}
	dm := call("POST", "/api/im/dm", `{"bot_id":"thread_bot"}`)
	dmID := dm["channelId"].(string)
	name := "release"
	channel, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: name, MemberIDs: []string{"bot_" + bot.ID}})
	if err != nil {
		t.Fatal(err)
	}
	owner := rt.IM.ActiveSelfMemberID()
	insert := func(id, conversationID, sender, body, createdAt string, rootID *string, mentions []string) {
		t.Helper()
		_, err := rt.IM.Store().InsertMessage(ctx, im.Message{ID: id, ClientMsgID: id, ConversationID: conversationID, SenderMemberID: sender, Body: body, CreatedAt: createdAt, RootID: rootID, Mentions: mentions})
		if err != nil {
			t.Fatal(err)
		}
	}
	dmRoot := "dm-root"
	insert(dmRoot, dmID, "bot_"+bot.ID, "DM investigation", "2026-01-01T00:00:00Z", nil, nil)
	insert("dm-owner-reply", dmID, owner, "I am checking", "2026-01-01T00:01:00Z", &dmRoot, nil)
	insert("dm-latest", dmID, "bot_"+bot.ID, "DM root cause found", "2026-01-01T00:04:00Z", &dmRoot, nil)
	channelRoot := "channel-root"
	insert(channelRoot, channel.ID, owner, "Release checklist", "2026-01-01T00:02:00Z", nil, nil)
	insert("channel-latest", channel.ID, "bot_"+bot.ID, "Channel checks passed", "2026-01-01T00:03:00Z", &channelRoot, nil)
	insert("ordinary-post", channel.ID, "bot_"+bot.ID, "No thread here", "2026-01-01T00:02:30Z", nil, nil)

	page := call("GET", "/api/pa/followed-threads", "")
	items := page["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("expected DM and channel threads, got %#v", items)
	}
	first := items[0].(map[string]any)
	second := items[1].(map[string]any)
	if first["channelId"] != dmID || first["channelKind"] != "dm" || second["channelId"] != channel.ID || second["channelKind"] != "group" {
		t.Fatalf("wrong thread scope/order: %#v", items)
	}
	root := first["root"].(map[string]any)
	summary := root["summary"].(map[string]any)
	latest := summary["latestReply"].(map[string]any)
	if root["text"] != "DM investigation" || summary["replyCount"] != float64(2) || latest["excerpt"] != "DM root cause found" {
		t.Fatalf("incomplete DM thread projection: %#v", first)
	}
	if latest["author"].(map[string]any)["name"] != "ThreadBot" || first["lastActivityAt"] != latest["at"] {
		t.Fatalf("wrong latest reply or ordering timestamp: %#v", first)
	}
	if first["lastActivityAt"].(float64) <= second["lastActivityAt"].(float64) {
		t.Fatalf("threads are not newest first: %#v", items)
	}

	paged := call("GET", "/api/pa/followed-threads?limit=1", "")
	if len(paged["items"].([]any)) != 1 || paged["nextCursor"] != "1" || paged["unreadThreadCount"] != float64(2) {
		t.Fatalf("bad first page: %#v", paged)
	}
	if len(call("GET", "/api/pa/followed-threads?limit=1&cursor=1", "")["items"].([]any)) != 1 {
		t.Fatal("second followed-threads page is empty")
	}

	insert("mention", channel.ID, "bot_"+bot.ID, "Owner please review", "2026-01-01T00:05:00Z", nil, []string{owner})
	home := call("GET", "/api/im/home", "")["items"].([]any)
	homeByMessage := map[string]map[string]any{}
	for _, raw := range home {
		item := raw.(map[string]any)
		message := item["message"].(map[string]any)
		homeByMessage[message["id"].(string)] = item
	}
	for _, id := range []string{"mention", "dm-latest", "channel-latest"} {
		if homeByMessage[id] == nil {
			t.Fatalf("Home is missing %s: %#v", id, home)
		}
	}
	if homeByMessage["mention"]["kind"] != "mention" || homeByMessage["dm-latest"]["kind"] != "thread_reply" {
		t.Fatalf("wrong Home kinds: %#v", home)
	}

	call("PUT", "/api/pa/followed-threads", `{"idempotency_key":"hide-channel","params":{"channelId":"`+channel.ID+`","epoch":"1","rootId":"channel-root","following":false}}`)
	remaining := call("GET", "/api/pa/followed-threads", "")["items"].([]any)
	for _, raw := range remaining {
		if raw.(map[string]any)["channelId"] == channel.ID && raw.(map[string]any)["root"].(map[string]any)["id"] == channelRoot {
			t.Fatalf("unfollowed channel thread returned: %#v", remaining)
		}
	}
}
