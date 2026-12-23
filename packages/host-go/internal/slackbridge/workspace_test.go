package slackbridge

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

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
