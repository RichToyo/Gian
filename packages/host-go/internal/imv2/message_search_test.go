package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/core"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
	"github.com/RichToyo/Gian-IM/pkg/store"
	v2sqlite "github.com/RichToyo/Gian-IM/pkg/store/sqlite"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// searchFixture is a Host with two bots. Its background loop is not started:
// a test indexes when it says so (index), to look at both sides of it.
type searchFixture struct {
	t   *testing.T
	ctx context.Context
	dir string
	rt  *Runtime
	mux *http.ServeMux
}

func newSearchFixture(t *testing.T, dir string) *searchFixture {
	t.Helper()
	ctx := context.Background()
	rt, err := NewRuntime(ctx, Options{DataDir: dir, LocalHostID: "search-host"})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	t.Cleanup(func() { _ = rt.Close(ctx) })
	for _, name := range []string{"Ada", "Bo"} {
		id := strings.ToLower(name)
		rt.RegisterLocalBot(LocalBot{ID: id, MemberID: "bot_" + id, Handle: id, DisplayName: name})
	}
	f := &searchFixture{t: t, ctx: ctx, dir: dir, rt: rt, mux: http.NewServeMux()}
	rt.RegisterRoutesWithOptions(f.mux, im.HTTPOptions{BindHost: "127.0.0.1", ExpectedOrigin: "http://127.0.0.1:8990"})
	return f
}

func (f *searchFixture) request(method, path string, body string) *httptest.ResponseRecorder {
	f.t.Helper()
	req := httptest.NewRequest(method, "http://127.0.0.1:8990"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	f.mux.ServeHTTP(rec, req)
	return rec
}

// index brings the index fully up to date.
func (f *searchFixture) index() {
	f.t.Helper()
	for {
		more, err := f.rt.messageSearch.step(f.ctx)
		if err != nil {
			f.t.Fatalf("index step: %v", err)
		}
		if !more {
			return
		}
	}
}

func (f *searchFixture) channel(name string, members ...string) string {
	f.t.Helper()
	conv, _, err := f.rt.CreateLocalChannel(f.ctx, name, "", members, true)
	if err != nil {
		f.t.Fatalf("CreateLocalChannel: %v", err)
	}
	return conv.ID
}

func (f *searchFixture) dm(bot string) string {
	f.t.Helper()
	conv, _, err := f.rt.OpenLocalDM(f.ctx, bot)
	if err != nil {
		f.t.Fatalf("OpenLocalDM: %v", err)
	}
	return conv.ID
}

func botActor(id string) contract.Actor {
	return contract.Actor{Kind: contract.Bot, ID: "bot_" + id, HostID: "search-host"}
}

// say sends as the owner (bot "") or as a bot, at a given time (zero: now).
func (f *searchFixture) say(conv, bot, root, body string, at time.Time) contract.Message {
	f.t.Helper()
	actor := f.rt.LocalOwner()
	if bot != "" {
		members, err := f.rt.LocalClient().ListMembers(f.ctx, conv)
		if err != nil {
			f.t.Fatalf("ListMembers: %v", err)
		}
		for _, m := range members {
			if m.Actor.ID == "bot_"+bot {
				actor = m.Actor
			}
		}
	}
	msg, err := f.rt.SendLocalMessageAt(f.ctx, contract.SendMessageCmd{
		ClientMsgID: uuid.NewString(), Actor: actor, ConversationID: conv, RootID: root, Body: body,
	}, at)
	if err != nil {
		f.t.Fatalf("send %q: %v", body, err)
	}
	return msg
}

func (f *searchFixture) search(params string) messageSearchResponse {
	f.t.Helper()
	rec := f.request("GET", "/api/im/search?"+params, "")
	if rec.Code != http.StatusOK {
		f.t.Fatalf("search %s: %d %s", params, rec.Code, rec.Body.String())
	}
	var out messageSearchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		f.t.Fatalf("decode search: %v", err)
	}
	return out
}

func searchFor(q string) string { return "limit=50&q=" + url.QueryEscape(q) }

func (f *searchFixture) snippets(q string) []string {
	f.t.Helper()
	out := []string{}
	for _, item := range f.search(searchFor(q)).Items {
		out = append(out, item.Snippet)
	}
	return out
}

func (f *searchFixture) want(q string, snippets ...string) {
	f.t.Helper()
	if got := f.snippets(q); !slices.Equal(got, snippets) {
		f.t.Fatalf("search %q = %q, want %q", q, got, snippets)
	}
}

// bothWays runs check before and after the last changes are indexed.
func (f *searchFixture) bothWays(check func()) {
	f.t.Helper()
	check()
	f.index()
	check()
}

// marked returns the highlighted parts of an item.
func marked(item MessageSearchItem) []string {
	units := utf16.Encode([]rune(item.Snippet))
	out := []string{}
	for _, r := range item.Ranges {
		out = append(out, string(utf16.Decode(units[r.Start:r.End])))
	}
	return out
}

func TestMessageSearchFindsChannelsDMsAndThreads(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	base := time.Date(2026, 5, 4, 9, 0, 0, 0, time.UTC)
	channel, dm := f.channel("Release", "bot_ada"), f.dm("bo")
	post := f.say(channel, "", "", "The Deploy plan for\n\nMonday", base)
	reply := f.say(channel, "ada", post.ID, "deploy is green", base.Add(time.Minute))
	direct := f.say(dm, "bo", "", "Can you check the deploy?", base.Add(2*time.Minute))
	f.say(dm, "", "", "nothing to see", base.Add(3*time.Minute))

	f.bothWays(func() {
		page := f.search(searchFor("deploy"))
		if len(page.Items) != 3 || page.NextCursor != nil {
			t.Fatalf("items = %+v", page.Items)
		}
		root := post.ID
		want := []MessageSearchItem{
			{ConversationID: dm, ConversationKind: "dm", ConversationTitle: "Bo", EntryID: direct.ID, SenderID: "bot_bo", Sender: "Bo",
				Timestamp: "2026-05-04T09:02:00.000Z", Snippet: "Can you check the deploy?", Ranges: []MessageSearchRange{{18, 24}}},
			{ConversationID: channel, ConversationKind: "channel", ConversationTitle: "Release", EntryID: reply.ID, RootID: &root, SenderID: "bot_ada", Sender: "Ada",
				Timestamp: "2026-05-04T09:01:00.000Z", Snippet: "deploy is green", Ranges: []MessageSearchRange{{0, 6}}},
			{ConversationID: channel, ConversationKind: "channel", ConversationTitle: "Release", EntryID: post.ID, SenderID: DefaultLocalOwnerID, Sender: "Owner",
				Timestamp: "2026-05-04T09:00:00.000Z", Snippet: "The Deploy plan for Monday", Ranges: []MessageSearchRange{{4, 10}}},
		}
		for i := range want {
			got, _ := json.Marshal(page.Items[i])
			exp, _ := json.Marshal(want[i])
			if string(got) != string(exp) {
				t.Fatalf("item %d\n got %s\nwant %s", i, got, exp)
			}
		}
		if *page.Total != (messageSearchTotal{Count: 3, Complete: true}) || !page.Coverage.Complete && page.Coverage.State == "ready" {
			t.Fatalf("total %+v coverage %+v", page.Total, page.Coverage)
		}
		if fmt.Sprint(page.Conversations) != fmt.Sprint([]messageSearchConversation{{channel, "channel", "Release", 2}, {dm, "dm", "Bo", 1}}) {
			t.Fatalf("conversations = %+v", page.Conversations)
		}
		if len(page.Senders) != 3 {
			t.Fatalf("senders = %+v", page.Senders)
		}

		for params, ids := range map[string][]string{
			"kind=channel":                          {reply.ID, post.ID},
			"kind=dm":                               {direct.ID},
			"kind=thread":                           {reply.ID},
			"conversation_id=" + channel:            {reply.ID, post.ID},
			"sender_id=bot_ada":                     {reply.ID},
			"sender_id=bot_ada&kind=dm":             {},
			"sender_id=nobody":                      {},
			"conversation_id=nowhere":               {},
			"kind=thread&conversation_id=" + dm:     {},
			"sender_id=" + DefaultLocalOwnerID:      {post.ID},
			"kind=thread&sender_id=bot_ada&limit=1": {reply.ID},
		} {
			found := f.search("q=deploy&" + params)
			got := []string{}
			for _, item := range found.Items {
				got = append(got, item.EntryID)
			}
			if !slices.Equal(got, ids) || found.Total.Count != len(ids) {
				t.Fatalf("%s: got %v total %d, want %v", params, got, found.Total.Count, ids)
			}
		}
		// Picking a sender does not take the other choices away.
		if picked := f.search("q=deploy&sender_id=bot_ada"); len(picked.Senders) != 3 || len(picked.Conversations) != 2 {
			t.Fatalf("choices with a filter: %+v %+v", picked.Senders, picked.Conversations)
		}
	})
}

func TestMessageSearchShowsOnlyWhatTheOwnerCanRead(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	open := f.channel("Open", "bot_ada")
	f.say(open, "", "", "secret in open", time.Time{})

	// A channel two bots made: the owner is no member.
	lc := f.rt.LocalClient()
	private, err := lc.CreateConversation(f.ctx, contract.CreateConversationCmd{
		OpID: uuid.NewString(), Actor: botActor("ada"), CompanyID: DefaultLocalCompanyID, Kind: contract.Channel, Name: "Bots only", Discoverable: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lc.SendMessage(f.ctx, contract.SendMessageCmd{ClientMsgID: uuid.NewString(), Actor: botActor("ada"), ConversationID: private.ID, Body: "secret between bots"}); err != nil {
		t.Fatal(err)
	}
	f.bothWays(func() { f.want("secret", "secret in open") })
	// Not even once this Host lists it, and not when it is asked for by ID.
	f.rt.markHostJoined(f.ctx, private.ID)
	f.want("secret", "secret in open")
	page := f.search("q=secret&conversation_id=" + private.ID)
	if len(page.Items) != 0 || page.Total.Count != 0 || strings.Contains(fmt.Sprint(page.Conversations, page.Senders), "bot") {
		t.Fatalf("a private conversation answered: %+v", page)
	}

	left := f.channel("Left", "bot_ada")
	f.say(left, "", "", "secret in left", time.Time{})
	archived := f.channel("Archived")
	f.say(archived, "", "", "secret in archived", time.Time{})
	removed := f.channel("Removed")
	f.say(removed, "", "", "secret in removed", time.Time{})
	f.bothWays(func() {
		f.want("secret", "secret in removed", "secret in archived", "secret in left", "secret in open")
	})
	for _, call := range [][2]string{
		{"POST", "/api/im/conversations/" + left + "/leave"},
		{"POST", "/api/im/conversations/" + archived + "/archive"},
		{"DELETE", "/api/im/conversations/" + removed},
	} {
		if rec := f.request(call[0], call[1], "{}"); rec.Code/100 != 2 {
			t.Fatalf("%s %s: %d %s", call[0], call[1], rec.Code, rec.Body.String())
		}
	}
	f.bothWays(func() { f.want("secret", "secret in open") })
	var docs int
	if err := f.rt.messageSearch.read.QueryRow(`SELECT COUNT(*) FROM host_search_docs WHERE body = 'secret in removed'`).Scan(&docs); err != nil || docs != 0 {
		t.Fatalf("a deleted conversation left %d messages in the index (%v)", docs, err)
	}

	// A bot's own search keeps its scope: conversations the bot is in.
	raw, err := f.rt.NewChannelDriver().CallIM(f.ctx, "bo", "", "im.messages.search", map[string]any{"query": "secret"})
	if err != nil {
		t.Fatal(err)
	}
	if found := raw.(map[string]any)["items"].([]map[string]any); len(found) != 0 {
		t.Fatalf("a bot found messages outside its conversations: %+v", found)
	}
}

func TestMessageSearchFollowsEditsAndDeletes(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	channel := f.channel("Edits", "bot_ada")
	kept := f.say(channel, "", "", "keep the lighthouse", time.Time{})
	edited := f.say(channel, "", "", "draft lighthouse words", time.Time{})
	deleted := f.say(channel, "", "", "delete the lighthouse", time.Time{})
	f.index()

	path := "/api/im/conversations/" + channel + "/messages/"
	if rec := f.request("PATCH", path+edited.ID, `{"body":"final harbour words"}`); rec.Code != http.StatusOK {
		t.Fatalf("edit: %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.request("DELETE", path+deleted.ID, ""); rec.Code/100 != 2 {
		t.Fatalf("delete: %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.request("POST", path+kept.ID+"/reactions", `{"emoji":"+1","on":true}`); rec.Code/100 != 2 {
		t.Fatalf("react: %d %s", rec.Code, rec.Body.String())
	}
	f.bothWays(func() {
		f.want("lighthouse", "keep the lighthouse")
		f.want("draft")
		f.want("harbour", "final harbour words")
	})
	// A deleted message that still carries its text (as an import may store it) is gone too.
	if _, err := f.rt.messageSearch.write.Exec(`UPDATE messages SET data = json_set(data, '$.deleted_at', '2026-01-02T03:04:05Z') WHERE id = ?`, kept.ID); err != nil {
		t.Fatal(err)
	}
	f.bothWays(func() { f.want("lighthouse") })
	// Nothing of the old text stays behind in the index itself.
	var stale int
	if err := f.rt.messageSearch.read.QueryRow(`SELECT COUNT(*) FROM host_search_fts WHERE host_search_fts MATCH '"dra" OR "ete"'`).Scan(&stale); err != nil || stale != 0 {
		t.Fatalf("%d messages are still indexed under removed text (%v)", stale, err)
	}
	if _, err := f.rt.messageSearch.write.Exec(`INSERT INTO host_search_fts(host_search_fts, rank) VALUES('integrity-check', 1)`); err != nil {
		t.Fatalf("index and messages disagree: %v", err)
	}
}

// Even an index that was never told about a change shows no removed text.
func TestMessageSearchNeverShowsTextFromTheIndex(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	channel := f.channel("Stale")
	msg := f.say(channel, "", "", "old wording", time.Time{})
	f.index()
	if err := f.rt.LocalClient().EditMessage(f.ctx, contract.EditMessageCmd{OpID: uuid.NewString(), Actor: f.rt.LocalOwner(), ConversationID: channel, MessageID: msg.ID, Body: "new text"}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.rt.messageSearch.write.Exec(`DELETE FROM host_search_pending`); err != nil {
		t.Fatal(err)
	}
	f.want("wording")
}

func TestMessageSearchOrdersByTimeAcrossBackfillAndRepair(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	channel := f.channel("Bridge")
	base := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	f.say(channel, "", "", "note three", base.Add(3*time.Hour))
	f.index()
	// A bridge brings in older messages after newer ones.
	f.say(channel, "", "", "note one", base.Add(time.Hour))
	moved := f.say(channel, "", "", "note two", base.Add(5*time.Hour))
	f.bothWays(func() { f.want("note", "note two", "note three", "note one") })
	// The timestamp repair rewrites created_at in place.
	moved.CreatedAt = base.Add(2 * time.Hour)
	if err := f.rt.localClockStore.Update(f.ctx, func(tx store.Tx) error { return tx.UpdateMessage(moved) }); err != nil {
		t.Fatal(err)
	}
	f.bothWays(func() { f.want("note", "note three", "note two", "note one") })
}

// seedOlderHost writes n messages the way a Host without the index does: with
// the SDK alone. It returns the conversation.
func seedOlderHost(t *testing.T, dir string, write func(ctx context.Context, client sdk.Client, owner contract.Actor)) {
	t.Helper()
	st, err := v2sqlite.Open(filepath.Join(dir, "im-v2.db"))
	if err != nil {
		t.Fatalf("an older Host cannot open the database: %v", err)
	}
	defer func() { _ = st.Close() }()
	client := sdk.NewLocal(core.New(st, nil, nil), sdk.LocalOptions{CompanyID: DefaultLocalCompanyID, LocalHostID: "search-host", AttachmentDir: filepath.Join(dir, "attachments")})
	write(context.Background(), client, contract.Actor{Kind: contract.Human, ID: DefaultLocalOwnerID, HostID: "search-host"})
}

func olderHostSend(t *testing.T, ctx context.Context, client sdk.Client, owner contract.Actor, conv, body string) contract.Message {
	t.Helper()
	msg, err := client.SendMessage(ctx, contract.SendMessageCmd{ClientMsgID: uuid.NewString(), Actor: owner, ConversationID: conv, Body: body})
	if err != nil {
		t.Fatalf("an older Host cannot write: %v", err)
	}
	return msg
}

func TestMessageSearchBackfillsOldHistoryAndResumes(t *testing.T) {
	dir := t.TempDir()
	const history = 3*messageSearchBatchRows + 20
	var channel string
	seedOlderHost(t, dir, func(ctx context.Context, client sdk.Client, owner contract.Actor) {
		conv, err := client.CreateConversation(ctx, contract.CreateConversationCmd{OpID: uuid.NewString(), Actor: owner, CompanyID: DefaultLocalCompanyID, Kind: contract.Channel, Name: "History"})
		if err != nil {
			t.Fatal(err)
		}
		channel = conv.ID
		for i := range history {
			olderHostSend(t, ctx, client, owner, channel, fmt.Sprintf("archive entry %04d", i))
		}
	})

	f := newSearchFixture(t, dir)
	f.rt.markHostJoined(f.ctx, channel)
	cover := f.search("").Coverage
	if cover != (messageSearchCoverage{State: "building", Pending: history}) {
		t.Fatalf("coverage before the first batch: %+v", cover)
	}
	// Messages are written while the history is being read.
	f.say(channel, "", "", "archive entry live", time.Time{})
	more, err := f.rt.messageSearch.step(f.ctx)
	if err != nil || !more {
		t.Fatalf("first batch: more=%v err=%v", more, err)
	}
	partial := f.search(searchFor("archive"))
	if c := partial.Coverage; c.State != "building" || c.Complete || c.Indexed <= 1 || c.Pending == 0 || c.Indexed+c.Pending != history+1 {
		t.Fatalf("coverage after one batch: %+v", c)
	}
	// The newest messages come first.
	if partial.Items[0].Snippet != "archive entry live" || partial.Items[1].Snippet != fmt.Sprintf("archive entry %04d", history-1) {
		t.Fatalf("newest first: %q %q", partial.Items[0].Snippet, partial.Items[1].Snippet)
	}
	done := partial.Coverage.Indexed
	if err := f.rt.Close(f.ctx); err != nil {
		t.Fatal(err)
	}

	// After a restart it carries on where it was.
	f = newSearchFixture(t, dir)
	if c := f.search("").Coverage; c.State != "building" || c.Indexed != done {
		t.Fatalf("after a restart: %+v, want %d indexed", c, done)
	}
	f.index()
	page := f.search(searchFor("archive"))
	if page.Coverage != (messageSearchCoverage{State: "ready", Complete: true, Indexed: history + 1}) || page.Total.Count != history+1 {
		t.Fatalf("finished: %+v total %+v", page.Coverage, page.Total)
	}
	f.want("entry 0000", "archive entry 0000")
	if err := f.rt.Close(f.ctx); err != nil {
		t.Fatal(err)
	}

	// Opening it again changes nothing.
	f = newSearchFixture(t, dir)
	if c := f.search("").Coverage; c.State != "ready" || c.Indexed != history+1 {
		t.Fatalf("opened again: %+v", c)
	}
	if more, err := f.rt.messageSearch.step(f.ctx); more || err != nil {
		t.Fatalf("an up-to-date index has work: %v %v", more, err)
	}
}

func TestMessageSearchSurvivesAnOlderHost(t *testing.T) {
	dir := t.TempDir()
	f := newSearchFixture(t, dir)
	channel := f.channel("Shared")
	first := f.say(channel, "", "", "compass one", time.Time{})
	second := f.say(channel, "", "", "compass two", time.Time{})
	f.index()
	if err := f.rt.Close(f.ctx); err != nil {
		t.Fatal(err)
	}
	seedOlderHost(t, dir, func(ctx context.Context, client sdk.Client, owner contract.Actor) {
		olderHostSend(t, ctx, client, owner, channel, "compass three")
		if err := client.EditMessage(ctx, contract.EditMessageCmd{OpID: uuid.NewString(), Actor: owner, ConversationID: channel, MessageID: first.ID, Body: "sextant"}); err != nil {
			t.Fatal(err)
		}
		if err := client.DeleteMessage(ctx, contract.DeleteMessageCmd{OpID: uuid.NewString(), Actor: owner, ConversationID: channel, MessageID: second.ID}); err != nil {
			t.Fatal(err)
		}
	})
	f = newSearchFixture(t, dir)
	f.bothWays(func() {
		f.want("compass", "compass three")
		f.want("sextant", "sextant")
	})
	if err := f.rt.Close(f.ctx); err != nil {
		t.Fatal(err)
	}

	// Someone removed a trigger: messages may have gone unnoted, so the index
	// is built again.
	db, err := sql.Open("sqlite3", filepath.Join(dir, "im-v2.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DROP TRIGGER host_search_insert`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()
	seedOlderHost(t, dir, func(ctx context.Context, client sdk.Client, owner contract.Actor) {
		olderHostSend(t, ctx, client, owner, channel, "compass four")
	})
	f = newSearchFixture(t, dir)
	if c := f.search("").Coverage; c.State != "building" {
		t.Fatalf("a missing trigger went unnoticed: %+v", c)
	}
	f.index()
	f.want("compass", "compass four", "compass three")
}

func TestMessageSearchReportsALongQueueAsBuilding(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	channel := f.channel("Queue")
	for i := range messageSearchMaxPending + 5 {
		f.say(channel, "", "", fmt.Sprintf("queued %d", i), time.Time{})
	}
	page := f.search(searchFor("queued"))
	if page.Coverage != (messageSearchCoverage{State: "building", Indexed: messageSearchMaxPending, Pending: 5}) || page.Total.Count != messageSearchMaxPending {
		t.Fatalf("coverage %+v total %+v", page.Coverage, page.Total)
	}
	f.index()
	if page := f.search(searchFor("queued")); !page.Coverage.Complete || page.Total.Count != messageSearchMaxPending+5 {
		t.Fatalf("coverage %+v total %+v", page.Coverage, page.Total)
	}
}

// A damaged index costs no message, and is built again.
func TestMessageSearchFaultNeverFailsAWrite(t *testing.T) {
	const wiped, damaged = `UPDATE host_search_fts_data SET block = X'00'`, `UPDATE host_search_fts_data SET block = X'00' WHERE id > 10`
	for _, tc := range []struct {
		name, fault, message string
		restart              bool
	}{
		{name: "noticed by the indexer", fault: wiped, message: "after the fault"},
		{name: "noticed by a search", fault: damaged},
		{name: "noticed at the next start", fault: wiped, restart: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			f := newSearchFixture(t, dir)
			channel := f.channel("Faults")
			f.say(channel, "", "", "before the fault", time.Time{})
			f.index()
			if _, err := f.rt.messageSearch.write.Exec(tc.fault); err != nil {
				t.Fatal(err)
			}
			want := []string{"before the fault"}
			if tc.message != "" {
				f.say(channel, "", "", tc.message, time.Time{})
				want = []string{tc.message, "before the fault"}
			}
			if tc.restart {
				if err := f.rt.Close(f.ctx); err != nil {
					t.Fatal(err)
				}
				f = newSearchFixture(t, dir)
			}
			loop, stop := context.WithCancel(f.ctx)
			ended := make(chan struct{})
			go func() { f.rt.messageSearch.run(loop); close(ended) }()
			defer func() { stop(); <-ended }()
			deadline := time.Now().Add(10 * time.Second)
			for !slices.Equal(f.snippetsOrNone("fault"), want) {
				if time.Now().After(deadline) {
					t.Fatalf("the index was not built again: %q", f.snippetsOrNone("fault"))
				}
				time.Sleep(20 * time.Millisecond)
			}
		})
	}
}

func (f *searchFixture) snippetsOrNone(q string) []string {
	rec := f.request("GET", "/api/im/search?"+searchFor(q), "")
	var page messageSearchResponse
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil {
		return nil
	}
	out := []string{}
	for _, item := range page.Items {
		out = append(out, item.Snippet)
	}
	return out
}

func TestMessageSearchTakesEveryQueryLiterally(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	channel := f.channel("Literal")
	// Non-Latin text is put together from code points.
	han := string([]rune{0x90E8, 0x7F72, 0x8BA1, 0x5212})
	kana := string([]rune{0x30EA, 0x30EA, 0x30FC, 0x30B9})
	hangul := string([]rune{0xBC30, 0xD3EC})
	cyrillic := string([]rune{0x0420, 0x0435, 0x043B, 0x0438, 0x0437})
	greek := string([]rune{0x039F, 0x0394, 0x039F, 0x03A3})
	arabic := string([]rune{0x0646, 0x0634, 0x0631})
	wide := string([]rune{0xFF27, 0xFF29, 0xFF21, 0xFF2E})
	rocket := string(rune(0x1F680))
	family := string([]rune{0x1F468, 0x200D, 0x1F469, 0x200D, 0x1F467})
	bodies := []string{
		`say "hello world" twice`,
		`hello wide world`,
		`body:value AND (x OR y) NOT z* ^caret -minus NEAR(a b, 2)`,
		`100% sure_thing C:\temp\new ; DROP TABLE messages`,
		`<b>bold</b> <script>alert(1)</script>`,
		`ab`,
		"note " + han + " end",
		kana, hangul, cyrillic, greek, arabic, wide,
		"ship it " + rocket + " now",
		family + " at home",
		`a 5" screen`,
	}
	for i, body := range bodies {
		f.say(channel, "", "", body, time.Date(2026, 1, 1, 0, i, 0, 0, time.UTC))
	}
	at := func(n ...int) []string {
		out := []string{}
		for _, i := range n {
			out = append(out, bodies[i])
		}
		return out
	}
	f.bothWays(func() {
		f.want("hello world", at(1, 0)...) // both words, any order
		f.want("world hello", at(1, 0)...)
		f.want(`"hello world"`, at(0)...) // together
		f.want(`"hello`, at(0)...)        // a lone quote is a quote
		f.want(`5"`, at(15)...)
		f.want(`""`)
		f.want(`"`, at(15, 0)...)
		f.want("AND", at(2)...)
		f.want("x OR y", at(2)...)
		f.want("z*", at(2)...)
		f.want("^caret", at(2)...)
		f.want("-minus", at(2)...)
		f.want("NEAR(a b, 2)", at(2)...)
		f.want("body:value", at(2)...)
		f.want("body : value", at(2)...)
		f.want("(x", at(2)...)
		f.want("100%", at(3)...)
		f.want("sure_thing", at(3)...)
		f.want("sureXthing")
		f.want(`c:\temp`, at(3)...)
		f.want("'; DROP TABLE")
		f.want("; DROP TABLE", at(3)...)
		f.want("<b>bold", at(4)...)
		// One and two characters have no trigram; the answer is the same as
		// reading every message.
		runes := func(s string, from, to int) string { return string([]rune(s)[from:to]) }
		for _, q := range []string{"a", "b", "ab", "o w", "%", "_", "\\", "*", "<", "'", "0", "zz", "a b twice",
			runes(han, 0, 1), runes(han, 1, 3), runes(kana, 2, 3), runes(hangul, 0, 2), rocket, runes(family, 0, 1), runes(arabic, 1, 2)} {
			want := []string{}
			for i := len(bodies) - 1; i >= 0; i-- {
				if containsAllSearchTerms(foldSearchText(bodies[i]), strings.Fields(q)) {
					want = append(want, bodies[i])
				}
			}
			f.want(q, want...)
		}
		f.want(runes(han, 0, 3), at(6)...)
		f.want(han, at(6)...)
		f.want(kana, at(7)...)
		f.want(hangul, at(8)...)
		f.want(strings.ToLower(cyrillic), at(9)...)
		f.want(string([]rune{0x03BF, 0x03B4, 0x03BF, 0x03C2}), at(10)...) // a final sigma
		f.want(arabic, at(11)...)
		f.want("gian", at(12)...)
		f.want(string([]rune{0xFF33, 0xFF48, 0xFF49, 0xFF50}), at(13)...) // full-width "Ship"
		f.want(family, at(14)...)
		f.want("control\x00\x07 chars")
		f.want("ship\x00\u200b it", at(13)...)
	})

	// Ranges count UTF-16 units, and a highlight never splits an emoji.
	item := f.search(searchFor("now")).Items[0]
	if got := marked(item); !slices.Equal(got, []string{"now"}) || item.Ranges[0].Start != 11 {
		t.Fatalf("after an emoji: %q %+v", got, item.Ranges)
	}
	if got := marked(f.search(searchFor(string(rune(0x1F469)))).Items[0]); !slices.Equal(got, []string{family}) {
		t.Fatalf("part of an emoji: %q", got)
	}
	if got := marked(f.search(searchFor("hello wor")).Items[0]); !slices.Equal(got, []string{"hello", "wor"}) {
		t.Fatalf("two words: %q", got)
	}

	long := strings.Repeat("long words ", 23) // 253 characters
	f.say(channel, "", "", "x "+long+"y", time.Time{})
	if got := f.search(searchFor(`"` + strings.TrimSpace(long) + `"`)); len(got.Items) != 1 {
		t.Fatalf("a long query found %d", len(got.Items))
	}
	if got := f.search(searchFor(strings.Repeat("q", messageSearchMaxQueryRunes))); len(got.Items) != 0 {
		t.Fatalf("a long word found %d", len(got.Items))
	}
	for name, params := range map[string]string{
		"too long":       searchFor(strings.Repeat("q", messageSearchMaxQueryRunes+1)),
		"limit 0":        "q=a&limit=0",
		"limit 51":       "q=a&limit=51",
		"limit x":        "q=a&limit=x",
		"kind":           "q=a&kind=worker",
		"cursor":         "q=a&cursor=nonsense",
		"foreign cursor": "q=a&cursor=" + encodeMessageSearchCursor(messageSearchPos{1, 1}, []string{"b"}, messageSearchFilter{}),
	} {
		if rec := f.request("GET", "/api/im/search?"+params, ""); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "INVALID_ARGUMENT") {
			t.Fatalf("%s: %d %s", name, rec.Code, rec.Body.String())
		}
	}
	for _, q := range []string{"", "   ", "\x00", `" "`} {
		if page := f.search(searchFor(q)); len(page.Items) != 0 || page.Total != nil && page.Total.Count != 0 {
			t.Fatalf("%q found %+v", q, page.Items)
		}
	}
}

func TestMessageSearchPagesWithoutGapsWhileMessagesArrive(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	channels := []string{f.channel("One"), f.channel("Two"), f.channel("Three")}
	base := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	var want []string
	for i := range 95 {
		// Several messages share each millisecond.
		msg := f.say(channels[i%3], "", "", fmt.Sprintf("page item %d", i), base.Add(time.Duration(i/4)*time.Millisecond))
		want = append(want, msg.ID)
		if i == 60 {
			f.index() // the rest is found before it is indexed
		}
	}
	slices.Reverse(want)

	var got []string
	cursor := ""
	for range 20 {
		page := f.search("limit=10&q=page+item&cursor=" + url.QueryEscape(cursor))
		if (page.Total != nil) != (cursor == "") || page.Total != nil && page.Total.Count != 95 {
			t.Fatalf("total %+v at cursor %q", page.Total, cursor)
		}
		for _, item := range page.Items {
			got = append(got, item.EntryID)
		}
		// New messages, and an indexing pass in the middle.
		f.say(channels[0], "", "", "page item new", time.Time{})
		if len(got) == 30 {
			f.index()
		}
		if page.NextCursor == nil {
			break
		}
		cursor = *page.NextCursor
	}
	if !slices.Equal(got, want) {
		t.Fatalf("walked %d messages, want %d in order", len(got), len(want))
	}
}

// Common words are answered by walking the messages, rare ones by the
// trigram index. Both must say the same as reading everything.
func TestMessageSearchPlansAgree(t *testing.T) {
	dir := t.TempDir()
	const messages = messageSearchCommon + 400
	var channel string
	var bodies []string
	seedOlderHost(t, dir, func(ctx context.Context, client sdk.Client, owner contract.Actor) {
		conv, err := client.CreateConversation(ctx, contract.CreateConversationCmd{OpID: uuid.NewString(), Actor: owner, CompanyID: DefaultLocalCompanyID, Kind: contract.Channel, Name: "Plans"})
		if err != nil {
			t.Fatal(err)
		}
		channel = conv.ID
		for i := range messages {
			body := fmt.Sprintf("common word %d", i)
			if i%500 == 0 {
				body += " seldom"
			}
			bodies = append(bodies, body)
			olderHostSend(t, ctx, client, owner, channel, body)
		}
	})
	f := newSearchFixture(t, dir)
	f.rt.markHostJoined(f.ctx, channel)
	f.index()
	for _, q := range []string{"common", "seldom", "common seldom", "om", "common 17", "word 4399"} {
		want := []string{}
		for i := len(bodies) - 1; i >= 0; i-- {
			if containsAllSearchTerms(bodies[i], strings.Fields(q)) {
				want = append(want, bodies[i])
			}
		}
		page := f.search(searchFor(q))
		got := []string{}
		for _, item := range page.Items {
			got = append(got, item.Snippet)
		}
		if total := page.Total; total.Count != min(len(want), messageSearchCountCap) || total.Complete != (len(want) <= messageSearchCountCap) {
			t.Fatalf("%q: total %+v, want %d", q, total, len(want))
		}
		if !slices.Equal(got, want[:min(50, len(want))]) {
			t.Fatalf("%q: %d results differ from reading everything", q, len(got))
		}
	}
}

func TestMessageSnippetShowsTheWordsOfALongMessage(t *testing.T) {
	filler := strings.Repeat("filler text ", 60)
	snippet, ranges := messageSnippet(filler+"alpha here. "+filler+"alpha next to beta. "+filler, []string{"alpha", "beta"})
	if got := marked(MessageSearchItem{Snippet: snippet, Ranges: ranges}); !slices.Equal(got, []string{"alpha", "beta"}) {
		t.Fatalf("marked %q in %q", got, snippet)
	}
	if n := len([]rune(snippet)); n > messageSnippetRunes+2 || !strings.HasPrefix(snippet, "…") || !strings.HasSuffix(snippet, "…") {
		t.Fatalf("snippet of %d characters: %q", n, snippet)
	}
	if before, _, _ := strings.Cut(snippet, "alpha"); len([]rune(before)) > messageSnippetLead+1 {
		t.Fatalf("the first word comes late: %q", snippet)
	}
	// No spaces to cut at, and the cut falls into joined emoji.
	family := string([]rune{0x1F468, 0x200D, 0x1F469, 0x200D, 0x1F467})
	snippet, _ = messageSnippet(strings.Repeat(family, 100)+"needle"+strings.Repeat(family, 100), []string{"needle"})
	whole := strings.Trim(snippet, "…")
	if rest := strings.ReplaceAll(whole, family, ""); rest != "needle" {
		t.Fatalf("an emoji was cut: %q", rest)
	}
	snippet, ranges = messageSnippet("aaaa", []string{"aa", "a"})
	if snippet != "aaaa" || len(ranges) != 1 || ranges[0] != (MessageSearchRange{0, 4}) {
		t.Fatalf("overlapping words: %q %+v", snippet, ranges)
	}
}

func TestMessageSearchUnavailableIsSaidSo(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	f.rt.mu.Lock()
	index := f.rt.messageSearch
	f.rt.messageSearch = nil
	f.rt.mu.Unlock()
	defer func() { _ = index.Close() }()
	if rec := f.request("GET", "/api/im/search?q=a", ""); rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "UNSUPPORTED") {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
}

func TestMessageSearchKeepsUpInTheBackground(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	channel := f.channel("Live")
	f.rt.Start(f.ctx)
	for i := range 40 {
		f.say(channel, "", "", fmt.Sprintf("live message %d", i), time.Time{})
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		var docs, noted int
		if err := f.rt.messageSearch.read.QueryRow(`SELECT (SELECT COUNT(*) FROM host_search_docs), (SELECT COUNT(*) FROM host_search_pending)`).Scan(&docs, &noted); err != nil {
			t.Fatal(err)
		}
		if docs == 40 && noted == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d indexed, %d waiting", docs, noted)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if page := f.search(searchFor("live message")); page.Total.Count != 40 {
		t.Fatalf("total %+v", page.Total)
	}
}
