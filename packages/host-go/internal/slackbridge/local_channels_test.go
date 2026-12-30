package slackbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func localBridge(t *testing.T, handler http.HandlerFunc) *Manager {
	t.Helper()
	m := fakeManager(t, handler)
	m.cfg.Enabled = true
	m.cfg.OwnerSlackUserID = "U_OWNER"
	m.running = true
	for _, id := range []string{"two", "one"} {
		m.botAppsByBotID[id] = &botAppRuntime{
			cfg:    BotAppConfig{BotID: id, GianMemberID: "bot_" + id, SlackBotUserID: "U_" + id},
			client: NewSlackClient(m.apiBaseURL, "xoxb-"+id, "", "", nil),
			status: liveConnStatus{state: ConnStateConnected},
		}
	}
	m.rebuildBotAppIndexesLocked()
	return m
}

func localRoom(t *testing.T, m *Manager, name string, bots ...string) c.Conversation {
	t.Helper()
	conv, err := m.host.LocalClient().CreateConversation(t.Context(), c.CreateConversationCmd{
		OpID: newOpID("create"), Actor: m.host.LocalOwner(), CompanyID: m.host.LocalCompanyID(), Kind: c.Channel, Name: name,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, bot := range bots {
		addLocalBot(t, m, conv.ID, bot)
	}
	return conv
}

func addLocalBot(t *testing.T, m *Manager, cid, bot string) {
	t.Helper()
	owner := m.host.LocalOwner()
	if err := m.host.LocalClient().UpsertMember(t.Context(), c.UpsertMemberCmd{
		OpID: newOpID("join"), ConversationID: cid, Actor: owner,
		Member: c.Member{Actor: c.Actor{Kind: c.Bot, ID: "bot_" + bot, HostID: owner.HostID}, HostID: owner.HostID, Role: c.Participant},
	}); err != nil {
		t.Fatal(err)
	}
}

func replayLocal(t *testing.T, m *Manager) {
	t.Helper()
	events, err := m.host.LocalClient().ListEvents(t.Context(), m.host.LocalCompanyID(), 0, 100)
	if err != nil || len(events) == 0 {
		t.Fatalf("local events: %v, %d", err, len(events))
	}
	for _, ev := range events {
		if err := m.HandleGianEvent(t.Context(), ev); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPrivateCreateRacesDiscoveryAndStop(t *testing.T) {
	ctx := t.Context()
	var m *Manager
	var cid string
	var creates atomic.Int32
	var mu sync.Mutex
	var invited []string
	listed := make(chan struct{}, 1)
	started := make(chan struct{})
	m = localBridge(t, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.Method == "POST" {
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
		}
		switch r.URL.Path {
		case "/api/conversations.create":
			if creates.Add(1) != 1 || body["name"] != "dev-ops_team" || body["is_private"] != true || r.Header.Get("Authorization") != "Bearer xoxb-one" {
				t.Errorf("unexpected create: %v", body)
			}
			close(started)
			select {
			case <-listed:
			case <-time.After(3 * time.Second):
				t.Error("sync did not race creation")
			}
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"C_NEW"}}`)
		case "/api/conversations.invite":
			got, ok, err := m.store.GianConvForSlack("C_NEW")
			if !ok || err != nil || got != cid || body["channel"] != "C_NEW" || r.Header.Get("Authorization") != "Bearer xoxb-one" {
				t.Errorf("invite before mapping: %s %v", got, err)
			}
			mu.Lock()
			invited = append(invited, fmt.Sprint(body["users"]))
			mu.Unlock()
			fmt.Fprint(w, `{"ok":false,"error":"already_in_channel"}`)
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[]}`)
		case "/api/users.conversations":
			select {
			case listed <- struct{}{}:
			default:
			}
			fmt.Fprint(w, `{"ok":true,"channels":[{"id":"C_NEW","name":"dev-ops_team"}]}`)
		case "/api/conversations.members":
			fmt.Fprint(w, `{"ok":true,"members":["U_one","U_two"]}`)
		case "/api/conversations.history":
			fmt.Fprint(w, `{"ok":true,"messages":[]}`)
		default:
			t.Errorf("unexpected API %s", r.URL.Path)
		}
	})
	conv := localRoom(t, m, " Dev... !Ops_Team ##", "two", "one")
	cid = conv.ID
	done := make(chan error, 1)
	go func() {
		done <- m.HandleGianEvent(ctx, c.Event{Type: c.ConversationCreated, ConversationID: cid})
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("missing create")
	}
	m.HandleSlackEvent(ctx, SlackEvent{Type: "member_joined_channel", Channel: "C_NEW", User: "U_one"})
	if err := m.reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	replayLocal(t, m)
	mu.Lock()
	gotInvites := slices.Clone(invited)
	mu.Unlock()
	if !slices.Equal(gotInvites, []string{"U_OWNER", "U_two"}) {
		t.Fatalf("invites: %v", gotInvites)
	}
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	if rec := doSlackAPIReq(t, mux, "DELETE", "/api/slack-bridge/channels/"+cid, nil); rec.Code != 200 {
		t.Fatal(rec.Body.String())
	}
	if err := m.reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	replayLocal(t, m)
	convs, err := m.host.LocalClient().ListConversations(ctx, m.host.LocalCompanyID())
	if err != nil || len(convs) != 1 || creates.Load() != 1 {
		t.Fatalf("duplicate: %v %v", convs, err)
	}
	if _, ok, err := m.store.SlackChannelForGian(cid); err != nil || ok {
		t.Fatal("stopped channel recreated")
	}
}

func TestNewPrivateChannelLiveRelayAndLaterMember(t *testing.T) {
	var posts atomic.Int32
	invites := make(chan string, 8)
	m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer xoxb-two" {
			t.Errorf("wrong app for %s", r.URL.Path)
		}
		switch r.URL.Path {
		case "/api/conversations.create":
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"G_ROOM"}}`)
		case "/api/conversations.invite":
			var body struct{ Users string }
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			invites <- body.Users
			fmt.Fprint(w, `{"ok":true}`)
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[{"id":"U_two","is_bot":true},{"id":"U_OWNER"}]}`)
		case "/api/conversations.members":
			fmt.Fprint(w, `{"ok":true,"members":["U_two","U_OWNER"]}`)
		case "/api/chat.postMessage":
			var body struct{ Channel, Text string }
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Channel != "G_ROOM" || !strings.Contains(body.Text, "outbound") {
				t.Errorf("post: %+v %v", body, err)
			}
			posts.Add(1)
			fmt.Fprint(w, `{"ok":true,"ts":"100.000"}`)
		default:
			t.Errorf("unexpected API %s", r.URL.Path)
		}
	})
	ctx := t.Context()
	lc := m.host.LocalClient()
	old := localRoom(t, m, "existing")
	if err := m.store.SetLastEventSeq(1); err != nil {
		t.Fatal(err)
	}
	floor, err := lc.LatestSeq(ctx, m.host.LocalCompanyID())
	if err != nil {
		t.Fatal(err)
	}
	conv := localRoom(t, m, "new", "two")
	run, cancel := context.WithCancel(ctx)
	m.runCancel = cancel
	m.runWG.Add(1)
	go func() { defer m.runWG.Done(); m.runLocalIMLoop(run, floor) }()
	expect := func(user string) {
		t.Helper()
		select {
		case got := <-invites:
			if got != user {
				t.Fatalf("invite %q, want %q", got, user)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("missing invite %s", user)
		}
	}
	expect("U_OWNER")
	if _, mapped, err := m.store.SlackChannelForGian(old.ID); err != nil || mapped {
		t.Fatal("replayed an existing room")
	}
	msg, err := lc.SendMessage(ctx, c.SendMessageCmd{ConversationID: conv.ID, ClientMsgID: "out", Actor: m.host.LocalOwner(), Body: "outbound"})
	if err != nil {
		t.Fatal(err)
	}
	if target, handled := m.SoloTarget(ctx, msg); !handled || target != "bot_two" {
		t.Fatalf("solo target: %q %v", target, handled)
	}
	m.HandleSlackEvent(ctx, SlackEvent{Type: "message", Channel: "G_ROOM", User: "U_OWNER", Text: "inbound", TS: "101.000"})
	msgs, err := lc.ListMessages(ctx, conv.ID, "")
	if err != nil || len(msgs) != 2 || !slices.ContainsFunc(msgs, func(msg c.Message) bool { return msg.Body == "inbound" }) {
		t.Fatalf("messages: %+v %v", msgs, err)
	}
	addLocalBot(t, m, conv.ID, "one")
	expect("U_one")
	if posts.Load() != 1 {
		t.Fatalf("outbound calls: %d", posts.Load())
	}
}

func TestNonASCIIChannelNameSanitization(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want string
	}{
		{name: "accented-latin", raw: "Café & Équipe!", want: "café-équipe"},
		{name: "greek", raw: "Άλφα Ομάδα", want: "άλφα-ομάδα"},
		{name: "cyrillic", raw: "Альфа Проект", want: "альфа-проект"},
		{name: "emoji-with-text", raw: "🚀 Launch Team 🎉", want: "launch-team"},
		{name: "emoji-only-requires-fallback", raw: "🚀🎉🔥", want: ""},
		{name: "punctuation-only-requires-fallback", raw: "!!! --- ...", want: ""},
		{name: "long-unicode-clamped-by-runes", raw: strings.Repeat("é", 90), want: strings.Repeat("é", 80)},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := sanitizeSlackChannelName(tc.raw)
			if got != tc.want {
				t.Fatalf("sanitizeSlackChannelName(%q) = %q, want %q", tc.raw, got, tc.want)
			}
			if !utf8.ValidString(got) || utf8.RuneCountInString(got) > maxSlackChannelNameRunes {
				t.Fatalf("invalid UTF-8 or overlong slug: %q", got)
			}
			for _, r := range got {
				if unicode.IsUpper(r) {
					t.Fatalf("channel slug must be lowercase: %q", got)
				}
			}
		})
	}
}

func TestPrivateChannelNamesAndFailures(t *testing.T) {
	for _, tc := range []struct {
		label      string
		name       string
		wantFirst  string
		wantPrefix string
	}{
		{label: "emoji-only", name: "🚀🎉🔥", wantPrefix: "gian-"},
		{label: "accented-latin", name: "Café Équipe", wantFirst: "café-équipe"},
		{label: "greek", name: "Άλφα Ομάδα", wantFirst: "άλφα-ομάδα"},
		{label: "cyrillic", name: "Альфа Чат", wantFirst: "альфа-чат"},
		{label: "long-unicode", name: strings.Repeat("é", 90), wantFirst: strings.Repeat("é", 80)},
		{label: "long-ascii", name: strings.Repeat("a", 90), wantFirst: strings.Repeat("a", 80)},
	} {
		t.Run(tc.label, func(t *testing.T) {
			names := make(chan string, 3)
			m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/api/conversations.create" || r.Header.Get("Authorization") != "Bearer xoxb-two" {
					t.Errorf("unexpected call %s", r.URL.Path)
				}
				var body struct{ Name string }
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				names <- body.Name
				if len(names) == 1 {
					fmt.Fprint(w, `{"ok":false,"error":"name_taken"}`)
					return
				}
				fmt.Fprint(w, `{"ok":true,"channel":{"id":"C_SUFFIX"}}`)
			})
			m.cfg.OwnerSlackUserID = ""
			m.botAppsByBotID["one"].status.state = ConnStateStopped
			conv := localRoom(t, m, tc.name, "two")
			replayLocal(t, m)
			if len(names) != 2 {
				t.Fatalf("create attempts %d", len(names))
			}
			first, second := <-names, <-names
			if !utf8.ValidString(first) || !utf8.ValidString(second) {
				t.Fatalf("invalid utf-8 slugs %q %q", first, second)
			}
			if utf8.RuneCountInString(first) == 0 || utf8.RuneCountInString(first) > maxSlackChannelNameRunes ||
				utf8.RuneCountInString(second) == 0 || utf8.RuneCountInString(second) > maxSlackChannelNameRunes {
				t.Fatalf("slug length out of bounds: %q (%d) %q (%d)", first, utf8.RuneCountInString(first), second, utf8.RuneCountInString(second))
			}
			if first == second || !regexp.MustCompile("-[a-f0-9]{8}$").MatchString(second) {
				t.Fatalf("collision retry did not produce deterministic distinct suffix: %q %q", first, second)
			}
			if tc.wantFirst != "" && first != tc.wantFirst {
				t.Fatalf("first attempt %q, want %q", first, tc.wantFirst)
			}
			if tc.wantPrefix != "" && !strings.HasPrefix(first, tc.wantPrefix) {
				t.Fatalf("first attempt %q, want prefix %q", first, tc.wantPrefix)
			}
			if id, ok, err := m.store.SlackChannelForGian(conv.ID); err != nil || !ok || id != "C_SUFFIX" {
				t.Fatal("retry not mapped")
			}
		})
	}

	// Verify deterministic fallback when Slack rejects a Unicode name with invalid_name_specials.
	t.Run("invalid-name-fallback", func(t *testing.T) {
		var tried []string
		m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
			var body struct{ Name string }
			_ = json.NewDecoder(r.Body).Decode(&body)
			tried = append(tried, body.Name)
			if len(tried) == 1 {
				fmt.Fprint(w, `{"ok":false,"error":"invalid_name_specials"}`)
				return
			}
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"C_FALLBACK"}}`)
		})
		m.cfg.OwnerSlackUserID = ""
		m.botAppsByBotID["one"].status.state = ConnStateStopped
		m.primary = m.botAppsByBotID["two"].client
		conv := localRoom(t, m, "Άλφα Ομάδα")
		replayLocal(t, m)
		if len(tried) != 2 || tried[0] != "άλφα-ομάδα" || !regexp.MustCompile(`^gian-[a-f0-9]{8}$`).MatchString(tried[1]) {
			t.Fatalf("unexpected fallback attempts: %v", tried)
		}
		if id, ok, err := m.store.SlackChannelForGian(conv.ID); err != nil || !ok || id != "C_FALLBACK" {
			t.Fatalf("fallback channel not mapped: %q %v %v", id, ok, err)
		}
	})
	var log bytes.Buffer
	var calls atomic.Int32
	m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		fmt.Fprint(w, `{"ok":false,"error":"missing_scope"}`)
	})
	m.logger = slog.New(slog.NewJSONHandler(&log, nil))
	conv := localRoom(t, m, "failed", "one")
	replayLocal(t, m)
	if _, err := m.host.LocalClient().GetConversation(t.Context(), conv.ID); err != nil || !strings.Contains(log.String(), ErrCodeMissingScope) {
		t.Fatalf("local creation or diagnostic missing: %v %s", err, log.String())
	}
	if _, ok, err := m.store.SlackChannelForGian(conv.ID); err != nil || ok {
		t.Fatal("mapped failed create")
	}
	m.botAppsByBotID["one"].status.state = ConnStateStopped
	m.botAppsByBotID["two"].status.state = ConnStateStopped
	m.botAppsByBotID["one"].cfg.SlackDMChannelID = "D_ONE"
	if _, err := m.host.LocalClient().SendMessage(t.Context(), c.SendMessageCmd{
		ConversationID: conv.ID, Actor: m.host.LocalOwner(), ClientMsgID: "local-only", Body: "stay local",
	}); err != nil {
		t.Fatal(err)
	}
	replayLocal(t, m)
	if _, mapped, err := m.store.SlackChannelForGian(conv.ID); err != nil || mapped {
		t.Fatal("unmapped channel fell back to a bot DM")
	}
	if calls.Load() != 1 {
		t.Fatal("created without connected bot")
	}
}

func TestDiscoveredChannelDoesNotCreateInReverse(t *testing.T) {
	m := localBridge(t, func(w http.ResponseWriter, r *http.Request) { t.Errorf("unexpected Slack request: %s", r.URL.Path) })
	m.workspace.channels = map[string][]string{"C_IMPORT": {"bot_one"}}
	if _, err := m.bindChannel(t.Context(), "C_IMPORT", "import", []string{"bot_one"}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.host.OpenLocalDM(t.Context(), "two"); err != nil {
		t.Fatal(err)
	}
	replayLocal(t, m)
	m.running = false
	localRoom(t, m, "stopped")
	replayLocal(t, m)
}
