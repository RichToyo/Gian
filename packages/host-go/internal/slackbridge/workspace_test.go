package slackbridge

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestRosterInvalidatedDuringFetch(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		fmt.Fprint(w, `{"ok":true,"members":["U_ONE"]}`)
	}))
	defer server.Close()
	client := NewSlackClient(server.URL, "xoxb-test", "", "", server.Client())
	m := &Manager{}
	ctx := context.Background()
	done := make(chan map[string]bool, 1)
	go func() {
		users, _ := m.channelUsers(ctx, "C_TEST", client)
		done <- users
	}()
	<-started
	m.HandleSlackEvent(ctx, SlackEvent{Type: "member_joined_channel", Channel: "C_TEST", User: "U_TWO"})
	close(release)
	if users := <-done; users != nil || len(m.workspace.rosters) != 0 {
		t.Fatal("stale single-bot roster survived a concurrent join")
	}
}

func TestSlackAutomationsAreNotHuman(t *testing.T) {
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected Slack request") })
	for _, ev := range []SlackEvent{
		{User: "USLACKBOT"}, {User: "U_APP", AppID: "A_APP"},
		{User: "U_BOT", Subtype: "bot_message"}, {BotID: "B_BOT"},
	} {
		if m.sender(ev).Kind != c.Bot {
			t.Fatalf("automated sender treated as human: %+v", ev)
		}
	}
}

func TestChannelMentionsAndDuplicateApp(t *testing.T) {
	var partial atomic.Bool
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[{"name":"remote","real_name":"Fixture Bot","is_bot":true,"id":"U_REMOTE","profile":{"bot_id":"B_REMOTE"}},
				{"id":"U_LOCAL","is_bot":true},{"id":"U_OUTSIDE","is_bot":true},{"id":"U_DELETED","is_bot":true,"deleted":true}]}`)
		case "/api/auth.test":
			fmt.Fprint(w, `{"ok":true,"user_id":"U_LOCAL","bot_id":"B_LOCAL"}`)
		case "/api/apps.connections.open":
			fmt.Fprint(w, `{"ok":true,"url":"wss://example.invalid/ws"}`)
		case "/api/users.conversations":
			if r.URL.Query().Get("cursor") == "" {
				fmt.Fprint(w, `{"ok":true,"response_metadata":{"next_cursor":"more"}}`)
				return
			}
			fmt.Fprint(w, `{"ok":true,"channels":[{"id":"C_TEST","name":"test"},{"id":"D_SKIP"},{"id":"G_SKIP","is_mpim":true}]}`)
		case "/api/conversations.history":
			fmt.Fprint(w, `{"ok":true,"messages":[]}`)
		case "/api/conversations.members":
			if partial.Load() {
				if r.URL.Query().Get("cursor") == "" {
					fmt.Fprint(w, `{"ok":true,"members":["U_LOCAL"],"response_metadata":{"next_cursor":"more"}}`)
				} else {
					fmt.Fprint(w, `{"ok":false,"error":"ratelimited"}`)
				}
				return
			}
			fmt.Fprint(w, `{"ok":true,"members":["U_LOCAL","U_REMOTE","U_DELETED"]}`)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
		}
	})
	ctx := context.Background()
	bot, app, id := "xoxb-test", "xapp-test", "A_TEST"
	if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{SlackAppID: &id, BotToken: &bot, AppToken: &app, Verify: true}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.UpsertBot(ctx, "two", BotUpsertRequest{BotToken: &bot, AppToken: &app}); err == nil {
		t.Fatal("shared Socket Mode token accepted")
	}
	if err := m.reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	maps, err := m.store.ListChannelMaps()
	if err != nil || len(maps) != 1 || maps[0].SlackChannelID != "C_TEST" {
		t.Fatalf("discovery: %+v %v", maps, err)
	}
	assertRoster := func() {
		t.Helper()
		roster, err := m.host.LocalClient().ListMembers(ctx, maps[0].GianConvID)
		if err != nil || len(roster) != 3 {
			t.Fatalf("expected owner, local bot and active remote bot: %+v %v", roster, err)
		}
		for _, member := range roster {
			if member.Actor.ID == "slack_U_REMOTE" && member.Actor.Kind == c.Bot && member.HostID == "slack" {
				return
			}
		}
		t.Fatalf("remote bot missing or local: %+v", roster)
	}
	assertRoster()
	partial.Store(true)
	m.HandleSlackEvent(ctx, SlackEvent{Type: "member_left_channel", Channel: "C_TEST", User: "U_REMOTE"})
	if err := m.reconcile(ctx); err == nil {
		t.Fatal("failed second page accepted as a complete roster")
	}
	assertRoster()
	members, apps := m.mentionDirectory()
	_, actors := ResolveSlackMentions("<@U_REMOTE> `@Fixture Bot`", members, apps)
	if len(actors) != 1 || actors[0].ID != "slack_U_REMOTE" {
		t.Fatalf("native tag woke namesake: %+v", actors)
	}
	for _, body := range []string{"@Fixture Bot", "@remote", "no inline tag"} {
		text := m.prepareOutboundSlackText(c.Message{Body: body, Mentions: actors})
		if strings.Count(text, "<@U_REMOTE>") != 1 || strings.Contains(text, "<@U_LOCAL>") {
			t.Fatalf("wrong target: %s", text)
		}
	}
	ev := SlackEvent{Type: "message", Channel: "C_TEST", User: "U_REMOTE", Text: "<@U_LOCAL>", TS: "1.000", history: true}
	if err := m.handleSlackMessageCreated(ctx, ev); err != nil {
		t.Fatal(err)
	}
	m.releaseSlackEvent("msg:C_TEST:1.000")
	ev.history = false
	m.HandleSlackEvent(ctx, ev)
	msgs, err := m.host.LocalClient().ListMessages(ctx, maps[0].GianConvID, "")
	if err != nil || len(msgs) != 1 || !strings.HasPrefix(msgs[0].ClientMsgID, "slk-history-") || len(msgs[0].Mentions) != 1 || msgs[0].Mentions[0].ID != "bot_one" {
		t.Fatalf("replay: %+v %v", msgs, err)
	}
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	if rec := doSlackAPIReq(t, mux, "POST", "/api/slack-bridge/sync", nil); rec.Code != 409 {
		t.Fatal("sync while stopped")
	}
}

func TestOwnerXoxpSenderIdentityAndGenuineBots(t *testing.T) {
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth.test":
			fmt.Fprint(w, `{"ok":true,"user_id":"U_LOCAL_BOT","bot_id":"B_LOCAL_BOT"}`)
		case "/api/apps.connections.open":
			fmt.Fprint(w, `{"ok":true,"url":"wss://example.test/ws"}`)
		case "/api/conversations.open":
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"D_LOCAL_BOT"}}`)
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[
				{"id":"U_OWNER","name":"owner","real_name":"Workspace Owner","is_bot":false},
				{"id":"U_LOCAL_BOT","name":"helper","real_name":"Fixture Bot","is_bot":true,"profile":{"bot_id":"B_LOCAL_BOT"}},
				{"id":"U_REMOTE_BOT","name":"ci","real_name":"CI Bot","is_bot":true,"profile":{"bot_id":"B_REMOTE_BOT"}},
				{"id":"U_OTHER_HUMAN","name":"teammate","real_name":"Teammate","is_bot":false}
			]}`)
		case "/api/users.conversations":
			fmt.Fprint(w, `{"ok":true,"channels":[{"id":"C_IDENT","name":"identity-test"}]}`)
		case "/api/conversations.history":
			fmt.Fprint(w, `{"ok":true,"messages":[
				{"type":"message","ts":"1700000103.000000","user":"U_REMOTE_BOT","bot_id":"B_REMOTE_BOT","text":"remote bot ping"},
				{"type":"message","ts":"1700000102.000000","user":"U_LOCAL_BOT","bot_id":"B_LOCAL_BOT","app_id":"A_LOCAL","text":"local bot reply"},
				{"type":"message","ts":"1700000101.000000","user":"U_OWNER","app_id":"A_PRIMARY","bot_id":"B_PRIMARY","bot_profile":{"name":"Gian"},"text":"owner via xoxp"}
			]}`)
		case "/api/conversations.members":
			fmt.Fprint(w, `{"ok":true,"members":["U_OWNER","U_LOCAL_BOT","U_REMOTE_BOT"]}`)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
		}
	})
	ctx := context.Background()
	ownerSlackID := "U_OWNER"
	if _, err := m.UpdateConfig(ctx, ConfigUpdateRequest{OwnerSlackUserID: &ownerSlackID}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	botTok, appTok, appID := "xoxb-local", "xapp-local", "A_LOCAL"
	if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{
		SlackAppID: &appID,
		BotToken:   &botTok,
		AppToken:   &appTok,
		Verify:     true,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	// Unit assertions on sender() attribution.
	ownerActor := m.host.LocalOwner()
	for _, ev := range []SlackEvent{
		{User: "U_OWNER"},
		{User: "U_OWNER", AppID: "A_PRIMARY"},
		{User: "U_OWNER", AppID: "A_PRIMARY", BotID: "B_PRIMARY"},
		{User: "U_OWNER", AppID: "A_LOCAL", BotID: "B_LOCAL_BOT", BotProfile: struct {
			Name string `json:"name"`
		}{Name: "Gian"}},
		{User: "U_OWNER", Subtype: "file_share", AppID: "A_PRIMARY", BotID: "B_PRIMARY"},
		{User: "U_OWNER", Subtype: "thread_broadcast", AppID: "A_PRIMARY"},
	} {
		got := m.sender(ev)
		if got != ownerActor {
			t.Fatalf("expected owner xoxp event %+v to map to LocalOwner %+v, got %+v", ev, ownerActor, got)
		}
	}

	// Genuine bot messages must still attribute to their bots.
	for _, ev := range []SlackEvent{
		{User: "U_LOCAL_BOT", BotID: "B_LOCAL_BOT", AppID: "A_LOCAL"},
		{Subtype: "bot_message", BotID: "B_LOCAL_BOT"},
	} {
		got := m.sender(ev)
		if got.Kind != c.Bot || got.ID != "bot_one" {
			t.Fatalf("expected local bot event %+v to map to bot_one, got %+v", ev, got)
		}
	}
	for _, ev := range []SlackEvent{
		{User: "U_REMOTE_BOT", BotID: "B_REMOTE_BOT"},
		{Subtype: "bot_message", BotID: "B_WEBHOOK", BotProfile: struct {
			Name string `json:"name"`
		}{Name: "Deployer"}},
		{User: "USLACKBOT"},
		{User: "U_OTHER_HUMAN", AppID: "A_OTHER"},
	} {
		got := m.sender(ev)
		if got.Kind != c.Bot || got.ID == ownerActor.ID {
			t.Fatalf("expected automated/bot event %+v to map to non-owner bot, got %+v", ev, got)
		}
	}

	// End-to-end channel backfill: owner xoxp message must NOT create fake slack_U_OWNER member.
	if err := m.reconcile(ctx); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	convID, ok, err := m.store.GianConvForSlack("C_IDENT")
	if err != nil || !ok || convID == "" {
		t.Fatalf("expected mapped channel C_IDENT, got convID=%q ok=%v err=%v", convID, ok, err)
	}
	msgs, err := m.host.LocalClient().ListMessages(ctx, convID, "")
	if err != nil || len(msgs) != 3 {
		t.Fatalf("expected 3 backfilled messages, got %+v err=%v", msgs, err)
	}
	if msgs[0].Body != "owner via xoxp" || msgs[0].Sender != ownerActor {
		t.Fatalf("expected first message attributed to local owner %+v, got %+v", ownerActor, msgs[0])
	}
	if msgs[1].Body != "local bot reply" || msgs[1].Sender.Kind != c.Bot || msgs[1].Sender.ID != "bot_one" {
		t.Fatalf("expected second message attributed to local bot_one, got %+v", msgs[1])
	}
	if msgs[2].Body != "remote bot ping" || msgs[2].Sender.Kind != c.Bot || msgs[2].Sender.ID != "slack_U_REMOTE_BOT" {
		t.Fatalf("expected third message attributed to slack_U_REMOTE_BOT, got %+v", msgs[2])
	}
	members, err := m.host.LocalClient().ListMembers(ctx, convID)
	if err != nil {
		t.Fatalf("ListMembers: %v", err)
	}
	for _, member := range members {
		if member.Actor.ID == "slack_U_OWNER" {
			t.Fatalf("fake slack_U_OWNER member created for owner xoxp message: %+v", members)
		}
	}
}

func TestBackfillPreservesOriginalSlackTimestampsAndOrder(t *testing.T) {
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth.test":
			fmt.Fprint(w, `{"ok":true,"user_id":"U_LOCAL","bot_id":"B_LOCAL"}`)
		case "/api/apps.connections.open":
			fmt.Fprint(w, `{"ok":true,"url":"wss://example.test/ws"}`)
		case "/api/conversations.open":
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"D_LOCAL"}}`)
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[
				{"id":"U_OWNER","name":"owner","real_name":"Owner","is_bot":false},
				{"id":"U_LOCAL","name":"helper","real_name":"Fixture Bot","is_bot":true,"profile":{"bot_id":"B_LOCAL"}}
			]}`)
		case "/api/users.conversations":
			fmt.Fprint(w, `{"ok":true,"channels":[{"id":"C_HIST","name":"history"}]}`)
		case "/api/conversations.history":
			// Slack returns newest first.
			fmt.Fprint(w, `{"ok":true,"messages":[
				{"type":"message","ts":"1700000300.654321","user":"U_OWNER","text":"third root"},
				{"type":"message","ts":"1700000200.000500","user":"U_LOCAL","bot_id":"B_LOCAL","text":"second root"},
				{"type":"message","ts":"1700000100.123456","user":"U_OWNER","app_id":"A_USER","text":"first root","reply_count":2}
			]}`)
		case "/api/conversations.replies":
			// Slack returns replies oldest first, starting with the root message.
			fmt.Fprint(w, `{"ok":true,"messages":[
				{"type":"message","ts":"1700000100.123456","thread_ts":"1700000100.123456","user":"U_OWNER","app_id":"A_USER","text":"first root"},
				{"type":"message","ts":"1700000150.250000","thread_ts":"1700000100.123456","user":"U_LOCAL","bot_id":"B_LOCAL","text":"reply one"},
				{"type":"message","ts":"1700000250.750000","thread_ts":"1700000100.123456","user":"U_OWNER","text":"reply two"}
			]}`)
		case "/api/conversations.members":
			fmt.Fprint(w, `{"ok":true,"members":["U_OWNER","U_LOCAL"]}`)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
		}
	})
	ctx := context.Background()
	ownerSlackID := "U_OWNER"
	if _, err := m.UpdateConfig(ctx, ConfigUpdateRequest{OwnerSlackUserID: &ownerSlackID}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	botTok, appTok, appID := "xoxb-hist", "xapp-hist", "A_HIST"
	if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{
		SlackAppID: &appID,
		BotToken:   &botTok,
		AppToken:   &appTok,
		Verify:     true,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	importStarted := time.Now().UTC()
	if err := m.reconcile(ctx); err != nil {
		t.Fatalf("reconcile: %v", err)
	}

	convID, ok, err := m.store.GianConvForSlack("C_HIST")
	if err != nil || !ok || convID == "" {
		t.Fatalf("expected mapped channel C_HIST, got convID=%q ok=%v err=%v", convID, ok, err)
	}

	mainMsgs, err := m.host.LocalClient().ListMessages(ctx, convID, "")
	if err != nil || len(mainMsgs) != 3 {
		t.Fatalf("expected 3 main timeline messages, got %+v err=%v", mainMsgs, err)
	}
	wantMain := []struct {
		body string
		ts   time.Time
	}{
		{"first root", time.Unix(1700000100, 123456000).UTC()},
		{"second root", time.Unix(1700000200, 500000).UTC()},
		{"third root", time.Unix(1700000300, 654321000).UTC()},
	}
	for i, want := range wantMain {
		got := mainMsgs[i]
		if got.Body != want.body {
			t.Fatalf("main[%d]: got body %q, want %q", i, got.Body, want.body)
		}
		if !got.CreatedAt.Equal(want.ts) {
			t.Fatalf("main[%d] (%q): got CreatedAt=%s, want original Slack ts=%s (importStarted=%s)", i, got.Body, got.CreatedAt, want.ts, importStarted)
		}
		if i > 0 && (got.Seq <= mainMsgs[i-1].Seq || !got.CreatedAt.After(mainMsgs[i-1].CreatedAt)) {
			t.Fatalf("main timeline ordering broken between %d and %d: %+v vs %+v", i-1, i, mainMsgs[i-1], got)
		}
	}

	threadMsgs, err := m.host.LocalClient().ListMessages(ctx, convID, mainMsgs[0].ID)
	if err != nil || len(threadMsgs) != 3 {
		t.Fatalf("expected root + 2 replies in thread, got %+v err=%v", threadMsgs, err)
	}
	wantThread := []struct {
		body string
		ts   time.Time
	}{
		{"first root", time.Unix(1700000100, 123456000).UTC()},
		{"reply one", time.Unix(1700000150, 250000000).UTC()},
		{"reply two", time.Unix(1700000250, 750000000).UTC()},
	}
	for i, want := range wantThread {
		got := threadMsgs[i]
		if got.Body != want.body || !got.CreatedAt.Equal(want.ts) {
			t.Fatalf("thread[%d]: got body=%q CreatedAt=%s, want body=%q CreatedAt=%s", i, got.Body, got.CreatedAt, want.body, want.ts)
		}
		if i > 0 && (got.Seq <= threadMsgs[i-1].Seq || !got.CreatedAt.After(threadMsgs[i-1].CreatedAt)) {
			t.Fatalf("thread ordering broken between %d and %d: %+v vs %+v", i-1, i, threadMsgs[i-1], got)
		}
	}

	// Verify a subsequent live message uses current wall-clock time (override clock never leaks).
	liveTS := fmt.Sprintf("%d.000001", time.Now().Unix())
	if err := m.handleSlackMessageCreated(ctx, SlackEvent{
		Type:    "message",
		Channel: "C_HIST",
		User:    "U_OWNER",
		Text:    "live message",
		TS:      liveTS,
	}); err != nil {
		t.Fatalf("live message: %v", err)
	}
	afterLive, err := m.host.LocalClient().ListMessages(ctx, convID, "")
	if err != nil || len(afterLive) != 4 {
		t.Fatalf("expected 4 main messages after live event, got %+v err=%v", afterLive, err)
	}
	if afterLive[3].CreatedAt.Before(importStarted.Add(-time.Second)) {
		t.Fatalf("live message inherited stale backfill timestamp: %s (importStarted=%s)", afterLive[3].CreatedAt, importStarted)
	}
}

func TestOneWaySlackToGianAvatarSyncAndRefresh(t *testing.T) {
	var version atomic.Int32
	version.Store(1)
	var avatarWrites atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/users.setPhoto", "/api/users.profile.set":
			avatarWrites.Add(1)
			fmt.Fprint(w, `{"ok":false,"error":"forbidden"}`)
		case "/api/users.list":
			v := version.Load()
			fmt.Fprintf(w, `{"ok":true,"members":[
				{"id":"U_LOCAL_ONE","name":"one","is_bot":true,"profile":{"bot_id":"B_ONE","image_192":"https://avatars.example.test/local-one-v%d.png"}},
				{"id":"U_LOCAL_TWO","name":"two","is_bot":true,"profile":{"bot_id":"B_TWO","image_192":"https://avatars.example.test/local-two-v%d.png"}},
				{"id":"U_REMOTE_BOT","name":"remote-ci","real_name":"Remote CI","is_bot":true,"profile":{"bot_id":"B_REMOTE","display_name":"Remote CI","image_192":"https://avatars.example.test/remote-bot-v%d.png"}},
				{"id":"U_REMOTE_HUMAN","name":"alice","real_name":"Alice","is_bot":false,"profile":{"display_name":"Alice","image_72":"https://avatars.example.test/remote-human-v%d.png"}}
			]}`, v, v, v, v)
		case "/api/users.conversations":
			fmt.Fprint(w, `{"ok":true,"channels":[]}`)
		default:
			fmt.Fprint(w, `{"ok":true}`)
		}
	}))
	defer srv.Close()

	host := newTestHostAdapter(t,
		LocalBotInfo{ID: "one", DisplayName: "Bot One"},
		LocalBotInfo{ID: "two", DisplayName: "Bot Two", AvatarURL: "data:image/png;base64,user-custom"},
		LocalBotInfo{ID: "three", DisplayName: "Unlinked Bot"},
	)
	m := newTestManager(t, host, &mockSlackServer{srv: srv})
	ctx := context.Background()

	bot1, app1, id1 := "xoxb-one", "xapp-one", "A_ONE"
	if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{SlackAppID: &id1, BotToken: &bot1, AppToken: &app1}); err != nil {
		t.Fatalf("UpsertBot one: %v", err)
	}
	bot2, app2, id2 := "xoxb-two", "xapp-two", "A_TWO"
	if _, _, err := m.UpsertBot(ctx, "two", BotUpsertRequest{SlackAppID: &id2, BotToken: &bot2, AppToken: &app2}); err != nil {
		t.Fatalf("UpsertBot two: %v", err)
	}
	m.botAppsMu.Lock()
	m.botAppsByBotID["one"].cfg.SlackBotUserID = "U_LOCAL_ONE"
	m.botAppsByBotID["one"].cfg.SlackBotID = "B_ONE"
	m.botAppsByBotID["two"].cfg.SlackBotUserID = "U_LOCAL_TWO"
	m.botAppsByBotID["two"].cfg.SlackBotID = "B_TWO"
	m.rebuildBotAppIndexesLocked()
	m.botAppsMu.Unlock()

	// Verify outbound Slack posts never write Gian avatars to Slack.
	outReq := m.buildSlackPostRequest("C_TEST", "", false, c.Message{
		Sender: c.Actor{Kind: c.Bot, ID: "bot_two"},
		Body:   "hello",
	}, "hello")
	if outReq.IconURL != "" {
		t.Fatalf("outbound Slack post must never send Gian avatar as icon_url, got %q", outReq.IconURL)
	}

	// First directory sync (v1).
	if err := m.reconcile(ctx); err != nil {
		t.Fatalf("reconcile v1: %v", err)
	}

	assertDirAvatar := func(id, wantURL string) {
		t.Helper()
		host.mu.RLock()
		defer host.mu.RUnlock()
		for _, p := range host.directory {
			if p.ID == id {
				if p.AvatarURL != wantURL {
					t.Fatalf("directory %s avatar: got %q, want %q", id, p.AvatarURL, wantURL)
				}
				return
			}
		}
		t.Fatalf("directory missing %s: %+v", id, host.directory)
	}
	assertDirAvatar("slack_U_REMOTE_BOT", "https://avatars.example.test/remote-bot-v1.png")
	assertDirAvatar("slack_U_REMOTE_HUMAN", "https://avatars.example.test/remote-human-v1.png")

	if lb1, _ := host.LookupLocalBot("one"); lb1.AvatarURL != "https://avatars.example.test/local-one-v1.png" {
		t.Fatalf("local bot one without custom avatar should receive Slack avatar v1, got %q", lb1.AvatarURL)
	}
	if lb2, _ := host.LookupLocalBot("two"); lb2.AvatarURL != "data:image/png;base64,user-custom" {
		t.Fatalf("local bot two custom avatar must NEVER be overwritten, got %q", lb2.AvatarURL)
	}
	if lb3, _ := host.LookupLocalBot("three"); lb3.AvatarURL != "" {
		t.Fatalf("unlinked local bot three must stay untouched, got %q", lb3.AvatarURL)
	}

	// Refresh directory (v2): remote avatars and Slack-filled local bot refresh; custom avatar and unlinked bot stay untouched.
	version.Store(2)
	m.workspace.Lock()
	m.workspace.expires = time.Time{}
	m.workspace.Unlock()
	if err := m.reconcile(ctx); err != nil {
		t.Fatalf("reconcile v2: %v", err)
	}

	assertDirAvatar("slack_U_REMOTE_BOT", "https://avatars.example.test/remote-bot-v2.png")
	assertDirAvatar("slack_U_REMOTE_HUMAN", "https://avatars.example.test/remote-human-v2.png")
	if lb1, _ := host.LookupLocalBot("one"); lb1.AvatarURL != "https://avatars.example.test/local-one-v2.png" {
		t.Fatalf("local bot one Slack-filled avatar should refresh to v2, got %q", lb1.AvatarURL)
	}
	if lb2, _ := host.LookupLocalBot("two"); lb2.AvatarURL != "data:image/png;base64,user-custom" {
		t.Fatalf("local bot two custom avatar must stay untouched after refresh, got %q", lb2.AvatarURL)
	}
	if lb3, _ := host.LookupLocalBot("three"); lb3.AvatarURL != "" {
		t.Fatalf("unlinked local bot three must stay untouched after refresh, got %q", lb3.AvatarURL)
	}
	if avatarWrites.Load() != 0 {
		t.Fatalf("expected 0 outbound Slack avatar writes, got %d", avatarWrites.Load())
	}
}
