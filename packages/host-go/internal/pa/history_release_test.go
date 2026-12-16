package pa_test

import (
	"context"
	"encoding/json"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBotMessageWireAndSessionHistory(t *testing.T) {
	ctx := context.Background()
	e, db, _, _ := setupPATestEnv(t)
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "Release", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	e.RegisterRoutes(mux)
	request := func(method, path, body string, status int) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		var v map[string]any
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatalf("%s: %d %.300s", path, w.Code, w.Body.String())
		}
		return v
	}
	base := "/api/pa/bots/" + bot.ID
	dm := "/api/pa/channels/dm:" + bot.ID
	request("POST", base+"/messages", "{}", 400)
	r := request("POST", base+"/messages", `{"key":"local-1","contextItems":[{"type":"pastedText","text":"first paste"}],"composerDocument":{"version":1}}`, 201)
	ev := r["event"].(map[string]any)
	if ev["source"] != "user" || ev["kind"] != "message" || ev["key"] != "local-1" || ev["delivery"] != "seen" || ev["seenAt"] != ev["createdAt"] || ev["createdAt"].(float64) <= 0 || r["delivery_id"] == nil {
		t.Fatalf("wire: %v", r)
	}
	if ev["payload"].(map[string]any)["composer_document"] == nil {
		t.Fatal("lost composer document")
	}
	detail := request("GET", base, "", 200)
	found := false
	for _, v := range detail["events"].([]any) {
		event := v.(map[string]any)
		if event["key"] == nil || event["key"] == "" {
			t.Fatal("missing key")
		}
		if event["id"] == ev["id"] {
			found = true
		}
	}
	if !found {
		t.Fatal("POST event not found in detail")
	}
	request("POST", dm+"/messages", `{"context_items":[{"type":"pastedText","text":"second paste"}],"composer_document":{"version":2}}`, 200)
	store := session.NewEventStore(db, nil)
	tid := r["turn_id"].(string)
	reply := strings.Repeat("result ", 4000)
	for _, row := range []struct {
		kind string
		data map[string]any
	}{
		{"content.completed", map[string]any{"__gian_event": 2, "provider": "codex", "raw": map[string]any{"hidden": true}, "display": map[string]any{"type": "message", "data": map[string]any{"text": reply, "itemId": "one", "delta": false}}}},
		{"user.steer", map[string]any{"input": []any{map[string]any{"text": "steered"}}}},
		{"message", map[string]any{"text": "live", "itemId": "two"}},
	} {
		if _, err := store.AppendEvent(ctx, bot.SessionID, tid, tid, row.kind, row.data); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{base + "/channel", dm + "/history"} {
		items := request("GET", path, "", 200)["items"].([]any)
		want := []string{"first paste", "second paste", reply, "steered", "live"}
		if len(items) != len(want) {
			t.Fatalf("%s got %d items", path, len(items))
		}
		for i, v := range items {
			m := v.(map[string]any)
			if m["text"] != want[i] {
				t.Fatalf("%s item %d: %.50v", path, i, m["text"])
			}
			if path == base+"/channel" && (m["author"] == "bot") != (i == 2 || i == 4) {
				t.Fatalf("author %v", m["author"])
			}
		}
	}
	q := request("POST", base+"/messages", `{"busy":"queue","items":[{"type":"localFile","path":"test.txt"}]}`, 201)
	if q["state"] != "queued" || q["event"].(map[string]any)["seenAt"] != nil {
		t.Fatal(q)
	}
	d, err := e.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{ComposerDocument: map[string]any{"version": 1}})
	if err != nil || d.State != "steered" {
		t.Fatalf("default steer: %v %v", d, err)
	}
	d, err = e.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "foreign", TurnSource: "channel", ChannelID: "other", Epoch: "1"})
	if err != nil || d.State != "queued" {
		t.Fatalf("cross origin: %v %v", d, err)
	}
	if _, err := e.DrainBotQueue(ctx, bot.ID); err != nil {
		t.Fatal(err)
	}
	queuedID := q["event"].(map[string]any)["id"]
	for _, v := range request("GET", base, "", 200)["events"].([]any) {
		event := v.(map[string]any)
		if event["id"] == queuedID && event["delivery"] == "seen" {
			return
		}
	}
	t.Fatal("drained event still pending")
}

func TestGroupPasteAndNativeReply(t *testing.T) {
	ctx := context.Background()
	e, db, _, _ := setupPATestEnv(t)
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "Lead", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	e.RegisterRoutes(mux)
	send := func(method, path, body string) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, "/api/pa/channels"+path, strings.NewReader(body)))
		var result map[string]any
		if w.Code >= 300 || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatal(w.Code, w.Body.String())
		}
		return result
	}
	group := send("POST", "", `{"title":"Team","botIds":["`+bot.ID+`"]}`)
	path := "/" + group["channelId"].(string)
	send("POST", path+"/messages", `{"contextItems":[{"type":"pastedText","text":"request"}],"mentionedBotIds":["`+bot.ID+`"],"composerDocument":{"version":1}}`)
	var tid, cfg string
	if err := db.Reader().QueryRowContext(ctx, `SELECT id,config_json FROM turns WHERE session_id=?`, bot.SessionID).Scan(&tid, &cfg); err != nil || !strings.Contains(cfg, "request") || !strings.Contains(cfg, "composer_document") {
		t.Fatal(err, cfg)
	}
	store := session.NewEventStore(db, nil)
	reply := strings.Repeat("body", 5000)
	for _, msg := range []struct {
		text  string
		delta bool
	}{{"draft", true}, {reply, false}} {
		if _, err := store.AppendEvent(ctx, bot.SessionID, tid, "call", "claude.assistant", map[string]any{"__gian_event": 2, "display": map[string]any{"type": "message", "data": map[string]any{"text": msg.text, "delta": msg.delta}}}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.HandleBotTurnFinished(ctx, bot.ID, tid); err != nil {
		t.Fatal(err)
	}
	items := send("GET", path+"/history", "")["items"].([]any)
	if len(items) != 2 || items[0].(map[string]any)["text"] != "request" || items[1].(map[string]any)["text"] != reply {
		t.Fatalf("group projection mismatch (%d)", len(items))
	}
	dm := send("GET", "/dm:"+bot.ID+"/history", "")["items"].([]any)
	if len(dm) != 0 {
		t.Fatal("channel messages leaked into DM")
	}
}
