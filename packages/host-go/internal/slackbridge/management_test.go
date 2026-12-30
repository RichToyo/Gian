package slackbridge

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestPrimaryUpgradeContract(t *testing.T) {
	template, err := GeneratePrimaryManifest()
	if err != nil {
		t.Fatal(err)
	}
	for _, scope := range []string{"chat:write", "files:write", "reactions:write", "groups:write", "channels:write"} {
		if !slices.Contains(template.Manifest.OAuthConfig.Scopes.User, scope) {
			t.Fatal(scope)
		}
	}
	for _, event := range []string{"channel_rename", "group_rename", "channel_archive", "group_archive", "channel_unarchive", "group_unarchive", "member_joined_channel", "member_left_channel", "message.groups"} {
		if !slices.Contains(template.Manifest.Settings.EventSubscriptions.BotEvents, event) {
			t.Fatal(event)
		}
	}
	var writes atomic.Int32
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/apps.manifest.export":
			fmt.Fprint(w, `{"ok":true,"manifest":{"display_information":{"name":"Existing"},"oauth_config":{"scopes":{"user":["chat:write","other:read"]}},"settings":{"custom":123}}}`)
		case "/api/apps.manifest.validate", "/api/apps.manifest.update":
			data := r.PostFormValue("manifest")
			var got SlackAppManifest
			if json.Unmarshal([]byte(data), &got) != nil || auditManifest(template.Manifest, got).NeedsUpdate || !strings.Contains(data, `"custom":123`) || !slices.Contains(got.OAuthConfig.Scopes.User, "other:read") {
				t.Error("incomplete repair")
			}
			if r.URL.Path == "/api/apps.manifest.update" {
				writes.Add(1)
			}
			fmt.Fprint(w, `{"ok":true}`)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
		}
	})
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	if !m.Status(t.Context()).PrimaryAudit.UpgradeNeeded {
		t.Fatal("missing credentials not reported")
	}
	doSlackAPIReq(t, mux, "PUT", "/api/slack-bridge/config", map[string]string{"configurationToken": oldAccess, "refreshToken": oldRefresh, "primaryAppToken": appSecret, "primaryBotToken": botSecret, "primaryUserToken": "xoxp-fixture"})
	body := map[string]string{"botId": "primary", "appId": "A111111"}
	res := doSlackAPIReq(t, mux, "POST", "/api/slack-bridge/apps/audit", body)
	if res.Code != 200 || writes.Load() != 0 {
		t.Fatal("audit mutated the app or failed")
	}
	res = doSlackAPIReq(t, mux, "GET", "/api/slack-bridge/status", nil)
	var status BridgeStatus
	if json.Unmarshal(res.Body.Bytes(), &status) != nil {
		t.Fatal("status decoding failed")
	}
	a := status.PrimaryAudit
	if !a.UpgradeNeeded || a.Diff == nil || a.AppID != "A111111" || len(a.Missing) > 0 || !slices.Contains(a.Diff.MissingUserScopes, "groups:write") || !slices.Contains(a.Diff.MissingEvents, "group_archive") || !slices.Contains(a.Diff.MissingScopes, "groups:write") {
		t.Fatalf("audit: %+v", a)
	}
	assertNoSecrets(t, res.Body.String())
	res = doSlackAPIReq(t, mux, "POST", "/api/slack-bridge/apps/update", body)
	a = m.Status(t.Context()).PrimaryAudit
	if res.Code != 200 || writes.Load() != 1 || !a.UpgradeNeeded || !a.ReinstallPending || a.Diff != nil || !strings.Contains(res.Body.String(), "install_required") {
		t.Fatal("expected repaired manifest and reinstallation link")
	}
	res = doSlackAPIReq(t, mux, "PUT", "/api/slack-bridge/bots/one", map[string]string{"appToken": "xapp-1-A222222-fixture"})
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"configured":true`) || m.botAppByMemberOrBotID("one").client.HasBotToken() {
		t.Fatal("expected socket-only binding without shared bot credentials")
	}
}

func TestEmptyRoomNeverSelectsUnrelatedBot(t *testing.T) {
	var count atomic.Int32
	m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer xoxb-primary" {
			t.Error("unrelated bot used")
		}
		var data map[string]any
		_ = json.NewDecoder(r.Body).Decode(&data)
		switch r.URL.Path {
		case "/api/conversations.create":
			if data["is_private"] != true {
				t.Error("expected private create")
			}
			count.Add(1)
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"C_NEW"}}`)
		case "/api/conversations.invite":
			if data["users"] != "U_OWNER" {
				t.Error("invited unrelated user")
			}
			fmt.Fprint(w, `{"ok":true}`)
		default:
			t.Error("unexpected request")
		}
	})
	localRoom(t, m, "empty")
	replayLocal(t, m)
	if count.Load() != 0 {
		t.Fatal("created via an unrelated bot")
	}
	m.primary = NewSlackClient(m.apiBaseURL, "xoxb-primary", "", "", nil)
	replayLocal(t, m)
	if count.Load() != 1 {
		t.Fatal("primary did not create the empty room")
	}
}

type managementCalls struct {
	sync.Mutex
	calls []string
	deny  atomic.Bool
}

func (s *managementCalls) serve(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	method := strings.TrimPrefix(r.URL.Path, "/api/")
	identity := "unexpected"
	switch r.Header.Get("Authorization") {
	case "Bearer xoxp-owner":
		identity = "owner"
	case "Bearer xoxb-primary":
		identity = "primary"
	case "Bearer xoxb-one":
		identity = "one"
	case "Bearer xoxb-two":
		identity = "two"
	}
	for _, key := range []string{"users", "user", "name", "topic"} {
		if value, ok := body[key].(string); ok {
			method += "=" + value
		}
	}
	s.Lock()
	s.calls = append(s.calls, identity+"/"+method)
	s.Unlock()
	if s.deny.Load() {
		fmt.Fprint(w, `{"ok":false,"error":"missing_scope"}`)
		return
	}
	if method == "users.list" {
		fmt.Fprint(w, `{"ok":true,"members":[{"id":"U_HUMAN"},{"id":"U_REMOTE","is_bot":true}]}`)
		return
	}
	fmt.Fprint(w, `{"ok":true}`)
}
func (s *managementCalls) expect(t *testing.T, want ...string) {
	t.Helper()
	s.Lock()
	defer s.Unlock()
	if !slices.Equal(s.calls, want) {
		t.Fatalf("calls: got %v want %v", s.calls, want)
	}
	s.calls = nil
}
func mappedRoom(t *testing.T, m *Manager, cid string) {
	t.Helper()
	m.primary = NewSlackClient(m.apiBaseURL, "xoxb-primary", "", "xoxp-owner", nil)
	if err := m.store.SetChannelMap(cid, "C_ROOM"); err != nil {
		t.Fatal(err)
	}
	if err := m.saveChannelState(cid, "C_ROOM", channelState{Name: "room", SlackName: "room"}); err != nil {
		t.Fatal(err)
	}
}

func TestPrivateLifecycleMirrorsWithoutEcho(t *testing.T) {
	ctx := t.Context()
	calls := &managementCalls{}
	m := localBridge(t, calls.serve)
	cid := localRoom(t, m, "room").ID
	mappedRoom(t, m, cid)
	edit := func(name, topic string, archived bool) {
		t.Helper()
		if err := m.host.LocalClient().UpdateConversation(ctx, c.UpdateConversationCmd{OpID: newOpID("edit"), Actor: m.host.LocalOwner(), ConversationID: cid, Name: name, Topic: topic, Archived: archived, Discoverable: true}); err != nil {
			t.Fatal(err)
		}
		replayLocal(t, m)
	}
	edit("Team Room", "new topic", true)
	calls.expect(t, "primary/conversations.rename=team-room", "primary/conversations.setTopic=new topic", "owner/conversations.archive")
	edit("Team Room", "new topic", false)
	calls.expect(t, "owner/conversations.unarchive")
	for _, prefix := range []string{"group", "channel"} {
		var ev SlackEvent
		if err := json.Unmarshal([]byte(fmt.Sprintf(`{"type":"%s_rename","channel":{"id":"C_ROOM","name":"%s" }}`, prefix, prefix)), &ev); err != nil {
			t.Fatal(err)
		}
		m.HandleSlackEvent(ctx, ev)
		m.HandleSlackEvent(ctx, SlackEvent{Type: "message", Subtype: prefix + "_topic", Channel: "C_ROOM", Topic: prefix})
		for _, action := range []string{"archive", "unarchive"} {
			m.HandleSlackEvent(ctx, SlackEvent{Type: prefix + "_" + action, Channel: "C_ROOM"})
			replayLocal(t, m)
			got, err := m.host.LocalClient().GetConversation(ctx, cid)
			if err != nil || got.Name != prefix || got.Topic != prefix || got.Archived != (action == "archive") || !got.Discoverable {
				t.Fatalf("inbound %s: %+v %v", action, got, err)
			}
		}
	}
	calls.expect(t)
	m.primary.userToken = ""
	edit("channel", "channel", true)
	if w := m.Status(ctx).ManagementWarning; w == nil || w.Code != "missing_token" {
		t.Fatal("missing token warning")
	}
	calls.expect(t)
	m.primary.userToken = "xoxp-owner"
	calls.deny.Store(true)
	if err := m.pushChannel(ctx, cid, "C_ROOM"); err != nil {
		t.Fatal(err)
	}
	status := m.Status(ctx)
	if w := status.ManagementWarning; w == nil || w.Code != "missing_scope" || len(status.ManagementWarnings) != 2 || status.ManagementWarnings[1].Code != "missing_token" {
		t.Fatal("the second rejection must retain the first one")
	}
	calls.deny.Store(false)
	if err := m.pushChannel(ctx, cid, "C_ROOM"); err != nil {
		t.Fatal(err)
	}
	if status := m.Status(ctx); status.ManagementWarning != nil || len(status.ManagementWarnings) != 0 {
		t.Fatal("successful channel retry did not clear the rejections")
	}
}

func TestOwnerAndDeleteHTTP(t *testing.T) {
	ctx := t.Context()
	rt, err := imv2.NewRuntime(ctx, imv2.Options{DataDir: t.TempDir(), LocalHostID: "host-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close(context.Background())
	calls := &managementCalls{}
	m := localBridge(t, calls.serve)
	m.host.(*testHostAdapter).client = rt.LocalClient()
	rt.SetSlackManagement(m)
	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{BindHost: "127.0.0.1", ExpectedOrigin: "http://127.0.0.1:8990"})
	for _, opt := range []string{"", "?archive_slack=true", "?archive_slack=true&archive_slack=false"} {
		conv, _, err := rt.CreateLocalChannel(ctx, "room", "", nil, true)
		if err != nil {
			t.Fatal(err)
		}
		mappedRoom(t, m, conv.ID)
		send := func(verb, path string) *httptest.ResponseRecorder {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(verb, "http://127.0.0.1:8990/api/im/conversations/"+conv.ID+path, nil))
			return rec
		}
		if send("POST", "/leave").Code != 200 || send("POST", "/join").Code != 200 {
			t.Fatal("owner actions failed")
		}
		calls.expect(t, "owner/conversations.leave", "owner/conversations.join")
		res := send("DELETE", opt)
		if strings.Contains(opt, "&") {
			if res.Code != 400 {
				t.Fatal("ambiguous opt-in accepted")
			}
			calls.expect(t)
			continue
		}
		if res.Code != 200 {
			t.Fatal(res.Code)
		}
		if opt == "" {
			calls.expect(t)
		} else {
			calls.expect(t, "owner/conversations.archive")
			if !strings.Contains(res.Body.String(), `"slackArchived":true`) {
				t.Fatal("missing archive result")
			}
		}
		if _, found, _ := m.store.GianConvForSlack("C_ROOM"); found {
			t.Fatal("deleted room still mapped")
		}
	}
}

func TestMemberManagementBothDirections(t *testing.T) {
	ctx := t.Context()
	calls := &managementCalls{}
	m := localBridge(t, calls.serve)
	cid := localRoom(t, m, "room", "one").ID
	mappedRoom(t, m, cid)
	lc := m.host.LocalClient()
	remove := func(mid string) {
		if err := lc.RemoveMember(ctx, c.RemoveMemberCmd{OpID: newOpID("remove"), Actor: m.host.LocalOwner(), ConversationID: cid, MemberID: mid}); err != nil {
			t.Fatal(err)
		}
		replayLocal(t, m)
	}
	m.primary.userToken = ""
	remove("bot_one")
	calls.expect(t, "one/conversations.leave")
	m.primary.userToken = "xoxp-owner"
	for _, uid := range []string{"U_one", "U_HUMAN", "U_REMOTE"} {
		m.HandleSlackEvent(ctx, SlackEvent{Type: "member_joined_channel", Channel: "C_ROOM", User: uid})
	}
	replayLocal(t, m)
	roster, err := lc.ListMembers(ctx, cid)
	if err != nil || len(roster) != 4 {
		t.Fatalf("roster: %+v %v", roster, err)
	}
	calls.expect(t, "one/users.list")
	for _, uid := range []string{"U_HUMAN", "U_REMOTE", "U_one"} {
		m.HandleSlackEvent(ctx, SlackEvent{Type: "member_left_channel", Channel: "C_ROOM", User: uid})
		replayLocal(t, m)
	}
	roster, err = lc.ListMembers(ctx, cid)
	if err != nil || len(roster) != 1 {
		t.Fatal("departed member reappeared")
	}
	calls.expect(t)
	add := func(uid string, kind c.ActorKind) {
		if err := lc.UpsertMember(ctx, c.UpsertMemberCmd{OpID: newOpID("add"), Actor: m.host.LocalOwner(), ConversationID: cid, Member: c.Member{Actor: c.Actor{ID: "slack_" + uid, Kind: kind, HostID: "slack"}, HostID: "slack", Role: c.Participant}}); err != nil {
			t.Fatal(err)
		}
		replayLocal(t, m)
	}
	add("U_HUMAN", c.Human)
	add("U_REMOTE", c.Bot)
	remove("slack_U_HUMAN")
	remove("slack_U_REMOTE")
	calls.expect(t, "owner/conversations.invite=U_HUMAN", "owner/conversations.invite=U_REMOTE", "owner/conversations.kick=U_HUMAN", "owner/conversations.kick=U_REMOTE")
	m.primary.userToken = ""
	add("U_HUMAN", c.Human)
	if w := m.Status(ctx).ManagementWarning; w == nil || w.Code != "missing_token" {
		t.Fatal("missing invite warning")
	}
	calls.expect(t)
	m.primary.userToken = "xoxp-owner"
	calls.deny.Store(true)
	if code := m.OwnerMembership(ctx, cid, false); code != "missing_scope" {
		t.Fatal(code)
	}
}

func TestRescanPrivateRoomAndRoster(t *testing.T) {
	var archived atomic.Bool
	m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/users.conversations":
			if r.URL.Query().Get("exclude_archived") != "false" {
				t.Error("archive scan omitted")
			}
			fmt.Fprintf(w, `{"ok":true,"channels":[{"id":"C_ROOM","name":"rescan","topic":{"value":"scan topic"},"is_private":true,"is_archived":%t}]}`, archived.Load())
		case "/api/conversations.members":
			fmt.Fprint(w, `{"ok":true,"members":["U_two","U_NEW","U_OWNER"]}`)
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[{"id":"U_NEW"}]}`)
		case "/api/conversations.history":
			fmt.Fprint(w, `{"ok":true,"messages":[]}`)
		default:
			t.Errorf("unexpected Slack request %s", r.URL.Path)
		}
	})
	ctx := t.Context()
	cid := localRoom(t, m, "room", "one").ID
	mappedRoom(t, m, cid)
	for _, state := range []bool{true, false, false} {
		archived.Store(state)
		if err := m.reconcile(ctx); err != nil {
			t.Fatal(err)
		}
		replayLocal(t, m)
		got, err := m.host.LocalClient().GetConversation(ctx, cid)
		if err != nil || got.Archived != state || got.Name != "rescan" || got.Topic != "scan topic" {
			t.Fatalf("scan: %+v %v", got, err)
		}
	}
	members, err := m.host.LocalClient().ListMembers(ctx, cid)
	if err != nil || len(members) != 3 {
		t.Fatalf("members: %+v %v", members, err)
	}
	for _, member := range members {
		if member.Actor.ID == "bot_one" || member.Actor.ID == "slack_U_OWNER" {
			t.Fatal("rescan re-added a departed bot or duplicated the owner")
		}
	}
}

func TestPairedBotProfileAndDeletion(t *testing.T) {
	var updated, deleted, rotations atomic.Int32
	var deny atomic.Bool
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/tooling.tokens.rotate":
			rotations.Add(1)
			fmt.Fprintf(w, `{"ok":true,"token":%q,"refresh_token":%q}`, newAccess, newRefresh)
			return
		case "/api/apps.manifest.export":
			if r.Header.Get("Authorization") == "Bearer "+oldAccess {
				fmt.Fprint(w, `{"ok":false,"error":"token_expired"}`)
				return
			}
			fmt.Fprint(w, `{"ok":true,"manifest":{"display_information":{"name":"Old"},"features":{"bot_user":{"always_online":true}},"oauth_config":{"scopes":{"bot":["custom:read"]}},"settings":{"event_subscriptions":{"bot_events":["custom_event"]},"unrelated":1234567890123456789}}}`)
			return
		case "/api/apps.manifest.validate", "/api/apps.manifest.update":
			raw := r.PostFormValue("manifest")
			for _, field := range []string{`"description":"Public summary"`, `"name":"New Bot"`, `"display_name":"New Bot"`, "custom:read", "custom_event", "always_online", "1234567890123456789"} {
				if !strings.Contains(raw, field) {
					t.Error("missing field", field)
				}
			}
			if r.URL.Path == "/api/apps.manifest.update" {
				updated.Add(1)
			}
		case "/api/apps.manifest.delete":
			if r.PostFormValue("app_id") != "A111111" {
				t.Error("wrong delete target")
			}
			deleted.Add(1)
		default:
			t.Errorf("unexpected method %s", r.URL.Path)
		}
		if deny.Load() {
			fmt.Fprint(w, `{"ok":false,"error":"missing_scope"}`)
			return
		}
		fmt.Fprint(w, `{"ok":true}`)
	})
	ctx := t.Context()
	bind := func() {
		bot, app, id := botSecret, appSecret, "A111111"
		if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{BotToken: &bot, AppToken: &app, SlackAppID: &id}); err != nil {
			t.Fatal(err)
		}
	}
	wait := func(f func() bool) {
		t.Helper()
		for deadline := time.Now().Add(4 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			if f() {
				return
			}
		}
		t.Fatal("timed out waiting for profile sync")
	}
	bind()
	desc := "Public summary"
	m.NoteBotProfile("one", "New Bot", &desc)
	wait(func() bool { w := m.Status(ctx).ManagementWarning; return w != nil && w.Code == "missing_token" })
	if err := m.saveAppTokens(appTokens{Configuration: oldAccess, Refresh: oldRefresh}, 0); err != nil {
		t.Fatal(err)
	}
	m.NoteBotProfile("one", "New Bot", &desc)
	wait(func() bool { return updated.Load() == 1 && m.Status(ctx).ManagementWarning == nil })
	tokens, err := m.secrets.Load()
	if err != nil || tokens.RefreshToken != newRefresh || rotations.Load() != 1 {
		t.Fatal("rotation not persisted")
	}
	deny.Store(true)
	m.NoteBotProfile("one", "New Bot", &desc)
	wait(func() bool { w := m.Status(ctx).ManagementWarning; return w != nil && w.Code == "missing_scope" })
	if code := m.BotDeleted(ctx, "one", false); code != "" || deleted.Load() != 0 {
		t.Fatal("unexpected remote delete")
	}
	bind()
	if code := m.BotDeleted(ctx, "one", true); code != "missing_scope" || m.botAppByMemberOrBotID("one") == nil {
		t.Fatal("lost binding after failed deletion")
	}
	deny.Store(false)
	if code := m.BotDeleted(ctx, "one", true); code != "" || deleted.Load() != 2 || m.botAppByMemberOrBotID("one") != nil {
		t.Fatal("confirmed delete failed")
	}
}

func TestLastBotLeavesAndPublicRoomIsUntouched(t *testing.T) {
	var complete atomic.Bool
	m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[]}`)
		case "/api/users.conversations":
			if !complete.Load() {
				fmt.Fprint(w, `{"ok":false,"error":"ratelimited"}`)
				return
			}
			fmt.Fprint(w, `{"ok":true,"channels":[]}`)
		case "/api/conversations.info":
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"C_PUBLIC","is_private":false}}`)
		default:
			t.Error("unexpected mutation", r.URL.Path)
		}
	})
	ctx := t.Context()
	cid := localRoom(t, m, "room", "one").ID
	mappedRoom(t, m, cid)
	m.primary = NewSlackClient(m.apiBaseURL, "", "", "", nil)
	if err := m.rememberMember(cid, "C_ROOM", "bot_one", true); err != nil {
		t.Fatal(err)
	}
	for _, want := range []int{2, 1, 1} {
		err := m.reconcile(ctx)
		if (err == nil) != complete.Load() {
			t.Fatalf("scan: %v", err)
		}
		members, err := m.host.LocalClient().ListMembers(ctx, cid)
		if err != nil || len(members) != want {
			t.Fatalf("lost or resurrected bot: %v %v", members, err)
		}
		complete.Store(true)
	}
	m.primary = NewSlackClient(m.apiBaseURL, "xoxb-primary", "", "xoxp-owner", nil)
	public := localRoom(t, m, "public").ID
	if err := m.store.SetChannelMap(public, "C_PUBLIC"); err != nil {
		t.Fatal(err)
	}
	m.HandleSlackEvent(ctx, SlackEvent{Type: "channel_archive", Channel: "C_PUBLIC"})
	got, err := m.host.LocalClient().GetConversation(ctx, public)
	if err != nil || got.Archived {
		t.Fatal("public event changed local state")
	}
	if code := m.ChannelDeleted(ctx, public, true); code == "" {
		t.Fatal("public archive accepted")
	}
}

func TestManagementEventsEnterOutboundLane(t *testing.T) {
	calls := &managementCalls{}
	m := localBridge(t, calls.serve)
	ctx := t.Context()
	conv := localRoom(t, m, "room", "one")
	mappedRoom(t, m, conv.ID)
	lc := m.host.LocalClient()
	floor, err := lc.LatestSeq(ctx, m.host.LocalCompanyID())
	if err != nil {
		t.Fatal(err)
	}
	if err = lc.UpdateConversation(ctx, c.UpdateConversationCmd{OpID: newOpID("edit"), Actor: m.host.LocalOwner(), ConversationID: conv.ID, Name: "edited"}); err != nil {
		t.Fatal(err)
	}
	if err = lc.RemoveMember(ctx, c.RemoveMemberCmd{OpID: newOpID("leave"), Actor: m.host.LocalOwner(), ConversationID: conv.ID, MemberID: "bot_one"}); err != nil {
		t.Fatal(err)
	}
	events, err := lc.ListEvents(ctx, m.host.LocalCompanyID(), floor, 10)
	if err != nil || len(events) != 2 {
		t.Fatal("missing mutation events")
	}
	run := &outboundRun{m: m, startSeq: floor}
	for _, ev := range events {
		e, outcome := run.outboundEvent(ev, floor)
		if outcome != takeEvent {
			t.Fatalf("skipped %s", ev.Type)
		}
		if err = m.deliverOutbound(ctx, run, &e); err != nil {
			t.Fatal(err)
		}
	}
	calls.expect(t, "primary/conversations.rename=edited", "one/conversations.leave")
}

func TestPartialMetadataAndAppOnlyMembership(t *testing.T) {
	ctx := t.Context()
	var invites atomic.Int32
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[{"id":"U_APP","is_bot":true,"profile":{"api_app_id":"A222222","bot_id":"B_APP"}}]}`)
		case "/api/conversations.invite":
			var body struct{ Users string }
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Users != "U_APP" || r.Header.Get("Authorization") != "Bearer xoxb-primary" {
				t.Error("wrong app-only invitation")
			}
			invites.Add(1)
			fmt.Fprint(w, `{"ok":true}`)
		default:
			t.Error("unexpected call", r.URL.Path)
		}
	})
	m.cfg.Enabled = true
	cid := localRoom(t, m, "room").ID
	mappedRoom(t, m, cid)
	token := "xapp-1-A222222-fixture"
	if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{AppToken: &token}); err != nil {
		t.Fatal(err)
	}
	if err := m.refreshDirectory(ctx, m.primaryClient()); err != nil {
		t.Fatal(err)
	}
	addLocalBot(t, m, cid, "one")
	member := c.Member{Actor: c.Actor{ID: "bot_one", Kind: c.Bot}}
	if err := m.pushMember(ctx, cid, "C_ROOM", member, true); err != nil || invites.Load() != 1 {
		t.Fatal("app-only identity was not resolved")
	}
	if err := m.host.LocalClient().RemoveMember(ctx, c.RemoveMemberCmd{Actor: m.host.LocalOwner(), MemberID: "bot_one", ConversationID: cid, OpID: newOpID("remove")}); err != nil {
		t.Fatal(err)
	}
	if err := m.pushMember(ctx, cid, "C_ROOM", member, false); err != nil {
		t.Fatal(err)
	}
	if w := m.Status(ctx).ManagementWarning; w == nil || w.Operation != "conversations.leave" || w.Code != "missing_token" {
		t.Fatal("must never leave using another identity")
	}
	m.HandleSlackEvent(ctx, SlackEvent{Type: "message", Subtype: "group_topic", Channel: "C_ROOM", Topic: "keep me"})
	if err := m.scanChannel(ctx, cid, SlackChannel{ID: "C_ROOM", IsPrivate: true, Name: "room"}); err != nil {
		t.Fatal(err)
	}
	conv, err := m.host.LocalClient().GetConversation(ctx, cid)
	if err != nil || conv.Topic != "keep me" {
		t.Fatal("missing topic was treated as a clear")
	}
	m.HandleSlackEvent(ctx, SlackEvent{Type: "message", Subtype: "group_topic", Channel: "C_ROOM", Topic: ""})
	conv, err = m.host.LocalClient().GetConversation(ctx, cid)
	if err != nil || conv.Topic != "" {
		t.Fatal("explicit topic clear was ignored")
	}
}
