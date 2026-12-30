package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest/requesttest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
	c "github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/gorilla/websocket"
)

func TestSlackChannelSocketToLocalIM(t *testing.T) {
	ctx := context.Background()
	wakes := make(chan string, 8)
	opts := imv2.Options{DataDir: t.TempDir(), StandaloneHostID: "fixture", WakeFunc: func(_ context.Context, r im.BotWakeRequest) (im.BotWakeResult, error) {
		wakes <- r.LocalBotID
		return im.BotWakeResult{}, nil
	}}
	if requesttest.On() {
		db := requesttest.Open(t, "ONE", "TWO")
		opts.WakeFunc, opts.Requests = requesttest.Agent(t, db, opts.WakeFunc), &imv2.RequestOptions{DB: db}
	}
	rt, err := imv2.NewRuntime(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	rt.Start(ctx)
	defer rt.Close(ctx)

	var joined atomic.Bool
	var remote atomic.Bool
	remote.Store(true)
	var rosters atomic.Int32
	var lists, history, posts atomic.Int32
	sockets := make(chan *websocket.Conn, 6)
	posted := make(chan string, 4)
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ws":
			ws, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				t.Error(err)
				return
			}
			defer ws.Close()
			sockets <- ws
			for {
				if _, _, err = ws.ReadMessage(); err != nil {
					return
				}
			}
		case "/apps.connections.open":
			fmt.Fprintf(w, `{"ok":true,"url":"ws://%s/ws"}`, r.Host)
		case "/auth.test":
			id := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer xoxb-")
			fmt.Fprintf(w, `{"ok":true,"user_id":"U_%s","bot_id":"B_%s"}`, id, id)
		case "/conversations.members":
			rosters.Add(1)
			if r.URL.Query().Get("cursor") == "" {
				fmt.Fprint(w, `{"ok":true,"members":["U_ONE","U_HUMAN","USLACKBOT"],"response_metadata":{"next_cursor":"next"}}`)
			} else if remote.Load() && r.URL.Query().Get("channel") == "G_PRIVATE" {
				// Both local bots are members for the dual mention. The next
				// complete roster drops TWO along with the remote bot.
				fmt.Fprint(w, `{"ok":true,"members":["U_TWO","U_REMOTE"]}`)
			} else if remote.Load() || r.URL.Query().Get("channel") == "C_SILENT" {
				fmt.Fprint(w, `{"ok":true,"members":["U_REMOTE"]}`)
			} else {
				fmt.Fprint(w, `{"ok":true,"members":[]}`)
			}
		case "/users.list":
			lists.Add(1)
			if r.URL.Query().Get("cursor") == "" {
				fmt.Fprint(w, `{"ok":true,"members":[{"id":"U_ONE","is_bot":true},{"id":"U_TWO","is_bot":true},{"id":"U_HUMAN","is_bot":false}],"response_metadata":{"next_cursor":"next"}}`)
				return
			}
			fmt.Fprint(w, `{"ok":true,"members":[{"id":"U_REMOTE","name":"mini","is_bot":true,"profile":{"bot_id":"B_REMOTE","display_name":"Remote Helper","image_72":"https://example.org/avatar"}}]}`)
		case "/users.conversations":
			silent := ""
			if r.Header.Get("Authorization") == "Bearer xoxb-ONE" {
				silent = `,{"id":"C_SILENT","name":"silent"}`
			}
			if r.URL.Query().Get("types") != "public_channel,private_channel" {
				t.Error("missing channel types")
			}
			if !joined.Load() {
				fmt.Fprintf(w, `{"ok":true,"channels":[{"id":"C_PUBLIC","name":"public"}%s]}`, silent)
				return
			}
			fmt.Fprintf(w, `{"ok":true,"channels":[{"id":"C_PUBLIC","name":"public"},{"id":"G_PRIVATE","name":"private","is_private":true}%s]}`, silent)
		case "/conversations.history":
			if r.URL.Query().Get("channel") == "C_SILENT" {
				fmt.Fprint(w, `{"ok":true,"messages":[]}`)
				return
			}
			history.Add(1)
			fmt.Fprint(w, `{"ok":true,"messages":[{"user":"U_REMOTE","ts":"100.002","text":"latest"},{"bot_id":"B_REMOTE","subtype":"bot_message","ts":"100.001","text":"first","reply_count":1}]}`)
		case "/conversations.replies":
			if r.URL.Query().Get("ts") != "100.001" {
				t.Error("wrong thread")
			}
			fmt.Fprint(w, `{"ok":true,"messages":[{"bot_id":"B_REMOTE","ts":"100.001","text":"first"},{"user":"U_REMOTE","ts":"100.003","thread_ts":"100.001","text":"reply"}]}`)
		case "/chat.postMessage":
			posts.Add(1)
			var body struct{ Text string }
			_ = json.NewDecoder(r.Body).Decode(&body)
			posted <- body.Text
			fmt.Fprint(w, `{"ok":true,"ts":"101.002"}`)
		default:
			fmt.Fprint(w, `{"ok":true}`)
		}
	}))
	defer server.Close()
	vault, err := im.NewAEADKeyVault(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	mgr, err := slackbridge.NewManager(slackbridge.ManagerOptions{DataDir: t.TempDir(), Host: &imv2SlackBridgeAdapter{rt: rt}, SlackAPIBaseURL: server.URL, KeyVault: vault})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close(ctx)
	rt.SetSlackSoloResolver(mgr.SoloTarget)
	for _, id := range []string{"ONE", "TWO"} {
		rt.RegisterLocalBot(imv2.LocalBot{ID: id, MemberID: "bot_" + id, Handle: id, DisplayName: "Helper " + id})
		bot, app, appID := "xoxb-"+id, "xapp-"+id, "A_"+id
		if _, _, err = mgr.UpsertBot(ctx, id, slackbridge.BotUpsertRequest{SlackAppID: &appID, BotToken: &bot, AppToken: &app, Verify: true}); err != nil {
			t.Fatal(err)
		}
	}
	enabled := true
	if _, err = mgr.UpdateConfig(ctx, slackbridge.ConfigUpdateRequest{Enabled: &enabled}); err != nil {
		t.Fatal(err)
	}
	mgr.Start(ctx)
	wait := func(check func() bool) {
		t.Helper()
		deadline := time.Now().Add(6 * time.Second)
		for !check() {
			if time.Now().After(deadline) {
				t.Fatalf("timeout: %+v", mgr.Status(ctx))
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	mapped := func(id, ts string) bool { _, ok, _ := mgr.Store().GetMessageBySlackTS(id, ts); return ok }
	wait(func() bool { return len(sockets) == 2 && mapped("C_PUBLIC", "100.003") })
	// The composer reads the PA directory. A silent remote bot cannot rely on
	// a history import or an incoming message to populate this directory.
	paBridge := rt.NewPABridge()
	var silentID string
	wait(func() bool {
		silentID, _, _ = mgr.Store().GianConvForSlack("C_SILENT")
		items, err := paBridge.ListDirectoryItems(ctx, 100)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range items {
			if item["channelId"] != silentID {
				continue
			}
			bots := 0
			found := false
			for _, member := range item["members"].([]map[string]any) {
				if member["kind"] == "bot" {
					bots++
				}
				if member["id"] == "slack_U_REMOTE" {
					placement, _ := member["remote"].(map[string]any)
					found = placement["environmentId"] == "slack" && member["name"] == "Remote Helper"
				}
			}
			return found && bots == 2
		}
		return false
	})
	mgr.HandleSlackEvent(ctx, slackbridge.SlackEvent{Type: "message", Channel: "C_SILENT", User: "U_HUMAN", Text: "hello", TS: "99.001"})
	if _, err := paBridge.PostMessage(ctx, silentID, pa.UnifiedIMPostRequest{ClientKey: "local", Text: "Hey @Remote Helper", MentionedBotIDs: []string{"slack_U_REMOTE"}}); err != nil {
		t.Fatal(err)
	}
	wait(func() bool { return len(posted) > 0 })
	if text := <-posted; text != "Hey <@U_REMOTE>" || posts.Load() != 1 || lists.Load() != 2 {
		t.Fatalf("post %q, posts %d, directory calls %d", text, posts.Load(), lists.Load())
	}
	select {
	case id := <-wakes:
		t.Fatalf("remote mention or unmentioned multi-bot message woke %s", id)
	case <-time.After(150 * time.Millisecond):
	}
	one, two := <-sockets, <-sockets
	emit := func(ws *websocket.Conn, event map[string]any) {
		t.Helper()
		if err := ws.WriteJSON(map[string]any{"type": "events_api", "envelope_id": "example", "payload": map[string]any{"event": event}}); err != nil {
			t.Fatal(err)
		}
	}
	joined.Store(true)
	emit(one, map[string]any{"type": "member_joined_channel", "user": "U_ONE", "channel": "G_PRIVATE"})
	wait(func() bool { return mapped("G_PRIVATE", "100.003") })
	cid, _, _ := mgr.Store().GianConvForSlack("G_PRIVATE")
	lc := rt.LocalClient()
	root, _, _ := mgr.Store().GetMessageBySlackTS("G_PRIVATE", "100.001")
	replies, err := lc.ListMessages(ctx, cid, root.GianMsgID)
	if err != nil || len(replies) != 2 || replies[1].RootID != root.GianMsgID || replies[1].Body != "reply" {
		t.Fatalf("thread: %+v %v", replies, err)
	}
	event := map[string]any{"type": "message", "subtype": "bot_message", "bot_id": "B_REMOTE", "channel": "G_PRIVATE", "text": "<@U_ONE> <@U_TWO>", "ts": "101.001"}
	emit(one, event)
	emit(two, event)
	wait(func() bool { return len(wakes) >= 2 })
	a, b := <-wakes, <-wakes
	if a == b {
		t.Fatal("each bot must wake once")
	}
	before := history.Load()
	if err = one.WriteJSON(map[string]string{"type": "disconnect"}); err != nil {
		t.Fatal(err)
	}
	wait(func() bool { return len(sockets) > 0 && history.Load() >= before+2 })
	main, err := lc.ListMessages(ctx, cid, "")
	if err != nil || len(main) != 3 || main[0].Body != "first" || main[1].Body != "latest" || main[2].Sender.ID != "slack_U_REMOTE" || main[2].Body != "@Helper ONE @Helper TWO" || len(wakes) != 0 {
		t.Fatalf("timeline: %+v %v", main, err)
	}
	if !main[0].CreatedAt.Equal(time.Unix(100, 1_000_000).UTC()) || !main[1].CreatedAt.Equal(time.Unix(100, 2_000_000).UTC()) {
		t.Fatalf("backfill created_at must preserve original Slack ts: main[0]=%s main[1]=%s", main[0].CreatedAt, main[1].CreatedAt)
	}
	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{BindHost: "127.0.0.1", ExpectedOrigin: "http://127.0.0.1:8990"})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "http://127.0.0.1:8990/api/im/conversations/"+silentID+"/members", nil))
	for _, want := range []string{"Remote Helper", "mini", "https://example.org/avatar"} {
		if !strings.Contains(rec.Body.String(), want) {
			t.Fatalf("member projection: %s", rec.Body.String())
		}
	}
	expectOne := func() {
		t.Helper()
		wait(func() bool { return len(wakes) > 0 })
		if id := <-wakes; id != "ONE" {
			t.Fatalf("wrong bot: %s", id)
		}
	}
	lastSync := mgr.Status(ctx).LastSyncAt
	remote.Store(false)
	mgr.HandleSlackEvent(ctx, slackbridge.SlackEvent{Type: "member_left_channel", Channel: "G_PRIVATE", User: "U_REMOTE"})
	wait(func() bool {
		members, err := lc.ListMembers(ctx, cid)
		for _, m := range members {
			if m.Actor.ID == "slack_U_REMOTE" || m.Actor.ID == "bot_TWO" {
				return false
			}
		}
		status := mgr.Status(ctx)
		return err == nil && !status.Syncing && status.LastSyncAt != lastSync
	})
	before = rosters.Load()
	human := slackbridge.SlackEvent{Type: "message", Channel: "G_PRIVATE", User: "U_HUMAN", Text: "hello", TS: "102.001"}
	mgr.HandleSlackEvent(ctx, human)
	expectOne()
	human.TS, human.Text, human.Type = "102.002", "<@U_ONE> hello", "app_mention"
	mgr.HandleSlackEvent(ctx, human)
	human.Type = "message"
	mgr.HandleSlackEvent(ctx, human)
	expectOne()
	if _, err = lc.SendMessage(ctx, c.SendMessageCmd{ClientMsgID: "desktop", Actor: rt.LocalOwner(), ConversationID: cid, Body: "hello"}); err != nil {
		t.Fatal(err)
	}
	expectOne()
	if rosters.Load() != before {
		t.Fatalf("unexpected member requests: %d", rosters.Load())
	}
	remote.Store(true)
	mgr.HandleSlackEvent(ctx, slackbridge.SlackEvent{Type: "member_joined_channel", Channel: human.Channel, User: "U_REMOTE"})
	human.TS, human.Text = "102.003", "hello"
	mgr.HandleSlackEvent(ctx, human)
	wait(func() bool { return rosters.Load() >= before+2 })
	select {
	case id := <-wakes:
		t.Fatalf("unexpected duplicate or multi-bot wake: %s", id)
	case <-time.After(150 * time.Millisecond):
	}
	remote.Store(false)
	mgr.HandleSlackEvent(ctx, slackbridge.SlackEvent{Type: "member_left_channel", Channel: human.Channel, User: "U_REMOTE"})
	human.TS = "102.004"
	mgr.HandleSlackEvent(ctx, human)
	expectOne()
	if err = mgr.DeleteChannelMapping(ctx, cid); err != nil {
		t.Fatal(err)
	}
	before = history.Load()
	emit(two, map[string]any{"type": "member_joined_channel", "user": "U_TWO", "channel": "G_PRIVATE"})
	wait(func() bool { return history.Load() > before })
	if _, ok, _ := mgr.Store().GianConvForSlack("G_PRIVATE"); ok {
		t.Fatal("manual pause ignored")
	}
}
