package imv2

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

func historyPath(id string) string {
	return "/api/im/conversations/" + id + "/search?"
}

func (f *searchFixture) tab(path string) historyPage {
	f.t.Helper()
	rec := f.request("GET", path, "")
	var page historyPage
	if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil || rec.Code != 200 || page.Items == nil || page.HasMore != (page.NextCursor != nil) {
		f.t.Fatalf("%s: %d %s (%v)", path, rec.Code, rec.Body.String(), err)
	}
	return page
}

func (f *searchFixture) share(conv, root, body string, at time.Time, refs ...contract.AttachmentRef) contract.Message {
	f.t.Helper()
	m, err := f.rt.SendLocalMessageAt(f.ctx, contract.SendMessageCmd{
		ClientMsgID: uuid.NewString(), Actor: f.rt.LocalOwner(), ConversationID: conv,
		RootID: root, Body: body, Attachments: refs,
	}, at)
	if err != nil {
		f.t.Fatal(err)
	}
	return m
}

func TestHistoryTabsIsolation(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	convs := []string{f.channel("A"), f.channel("B"), f.dm("ada")}
	at := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	var shared []contract.Message
	for i, id := range convs {
		root := f.say(id, "", "", "Root", at)
		file := contract.AttachmentRef{ID: "file" + id, Name: "Plan.pdf", ContentType: "application/pdf", Size: 81}
		image := contract.AttachmentRef{ID: "image" + id, Name: "Map.bin", ContentType: "IMAGE/png", Size: 55}
		shared = append(shared, f.share(id, root.ID, fmt.Sprintf("Caption https://example.org/%d.", i), at, file, image))
	}
	f.bothWays(func() {
		global := f.search("q=caption")
		if len(global.Items) != len(convs) || global.Total == nil || global.Total.Count != len(convs) || global.Scope != "" {
			t.Fatalf("global search: %+v", global)
		}
		for _, kind := range []string{"channel", "dm", "thread"} {
			page := f.search("q=caption&kind=" + kind)
			if len(page.Items) != map[string]int{"channel": 2, "dm": 1, "thread": 3}[kind] {
				t.Fatalf("global %s: %+v", kind, page)
			}
		}
		for i, id := range convs {
			for _, kind := range []string{"files", "links", "images"} {
				browse := f.tab("/api/im/search?kind=" + kind + "&conversation_id=" + id)
				if len(browse.Items) != 1 || browse.Items[0].ConversationID != id || browse.Counts[kind] != 1 {
					t.Fatalf("%s browse: %+v", kind, browse)
				}
			}
			for _, kind := range []string{"all", "messages", "files", "links", "images"} {
				for _, prefix := range []string{historyPath(id), "/api/im/search?conversation_id=" + id + "&"} {
					page := f.tab(prefix + "kind=" + kind + "&q=CAPTION")
					if len(page.Items) != 1 || page.HasMore || !maps.Equal(page.Counts, map[string]int{"all": 1, "messages": 1, "files": 1, "links": 1, "images": 1}) {
						t.Fatalf("%s %s: %+v", id, kind, page)
					}
					m, item := shared[i], page.Items[0]
					if item.ConversationID != id || item.MessageID != m.ID || item.SenderMemberID != m.Sender.ID ||
						item.RootID == nil || *item.RootID != m.RootID || !item.ThreadReply || item.CreatedAt != im.FormatTimestamp(at) ||
						!slices.Equal(item.Links, []string{fmt.Sprintf("https://example.org/%d", i)}) {
						t.Fatalf("%s %s: %+v", id, kind, item)
					}
					want := []string{"file" + id, "image" + id}
					switch kind {
					case "files":
						want = want[:1]
					case "images":
						want = want[1:]
					}
					var got []string
					for _, a := range item.Attachments {
						got = append(got, a.ID)
						if a.RawURL != "/api/pa/channels/"+id+"/attachments/"+a.ID || a.Name == "" || a.Size == 0 || a.Type == "" ||
							a.Sender.MemberID != m.Sender.ID || a.Sender.Name != item.Sender || a.Message.MessageID != m.ID ||
							a.Message.RootID == nil || *a.Message.RootID != m.RootID || a.Message.CreatedAt != item.CreatedAt || a.Message.Snippet != item.Snippet {
							t.Fatalf("attachment: %+v", a)
						}
					}
					if !slices.Equal(got, want) {
						t.Fatalf("%s: got %v, want %v", kind, got, want)
					}
				}
			}
		}
	})
}

func TestHistoryTabsBrowseAndSearch(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	id := f.channel("Assets", "ada")
	path := historyPath(id)
	at := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	share := func(label string, at time.Time) contract.Message {
		return f.share(id, "", label+" https://example.test/"+label+"-path", at,
			contract.AttachmentRef{ID: label + "-doc", Name: label + ".txt"},
			contract.AttachmentRef{ID: label + "-other", Name: "other.csv"},
			contract.AttachmentRef{ID: label + "-image", Name: label + ".png"})
	}
	first, second := share("first", at), share("second", at)
	old := share("import", at.Add(-time.Hour))
	gone := share("removed", at.Add(time.Hour))
	text := f.say(id, "ada", "", "second only", at.Add(2*time.Hour))
	f.index()
	if err := f.rt.LocalClient().DeleteMessage(f.ctx, contract.DeleteMessageCmd{
		OpID: uuid.NewString(), Actor: gone.Sender, ConversationID: id, MessageID: gone.ID,
	}); err != nil {
		t.Fatal(err)
	}
	f.bothWays(func() {
		for _, kind := range []string{"files", "images", "links", "all", "messages"} {
			params := "kind=" + kind + "&limit=1"
			want := []string{second.ID, first.ID, old.ID}
			if kind == "all" || kind == "messages" {
				if len(f.tab(path+"kind="+kind+"&q=+").Items) != 0 {
					t.Fatal("empty text query returned results")
				}
				params += "&q=example"
			}
			p := f.tab(path + params)
			for i, mid := range want {
				if len(p.Items) != 1 || p.Items[0].MessageID != mid || p.HasMore != (i+1 < len(want)) {
					t.Fatalf("%s page %d: %+v", kind, i, p)
				}
				if p.Counts[kind] != 3 {
					t.Fatalf("counts: %v", p.Counts)
				}
				if p.HasMore {
					p = f.tab(path + params + "&cursor=" + *p.NextCursor)
				}
			}
			if page := f.tab(path + "kind=" + kind + "&q=removed"); len(page.Items) != 0 || page.Counts[kind] != 0 {
				t.Fatalf("deleted message in %s: %+v", kind, page)
			}
		}
		for params, mid := range map[string]string{
			"q=first.txt": first.ID, "kind=all&q=import.png": old.ID,
			"kind=files&q=FIRST.TXT": first.ID, "kind=images&q=second.png": second.ID,
			"kind=links&q=second-path": second.ID, "kind=messages&q=only": text.ID,
			"kind=all&q=second&sender_id=bot_ada": text.ID,
		} {
			p := f.tab(path + params)
			if len(p.Items) != 1 || p.Items[0].MessageID != mid {
				t.Fatalf("%s: %+v", params, p)
			}
		}
		for _, params := range []string{"kind=files&q=first.png", "kind=images&q=first.txt", "kind=messages&q=first.txt", "kind=links&q=only"} {
			if p := f.tab(path + params); len(p.Items) != 0 {
				t.Fatalf("%s: %+v", params, p)
			}
		}
		if p := f.tab(path + "kind=files&q=first.txt"); len(p.Items[0].Attachments) != 1 || p.Counts["messages"] != 0 || p.Counts["all"] != 1 {
			t.Fatalf("filename matches: %+v", p)
		}
	})
}

func TestHistoryTabsEditsAndNewArrivals(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	id := f.channel("Changes")
	at := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	old := f.say(id, "", "", "https://old.example", at)
	newer := f.say(id, "", "", "https://newer.example", at)
	f.index()
	path := historyPath(id) + "kind=links&limit=1"
	p := f.tab(path)
	if !p.HasMore || len(p.Items) != 1 || p.Items[0].MessageID != newer.ID {
		t.Fatal(p)
	}
	f.say(id, "", "", "https://latest.example", at.Add(time.Hour))
	rec := f.request("PATCH", "/api/im/conversations/"+id+"/messages/"+old.ID, `{"body":"https://edited.example"}`)
	if rec.Code != 200 {
		t.Fatal(rec.Body.String())
	}
	f.bothWays(func() {
		next := f.tab(path + "&cursor=" + *p.NextCursor)
		if next.HasMore || next.Counts["links"] != 3 || len(next.Items) != 1 ||
			next.Items[0].MessageID != old.ID || !slices.Equal(next.Items[0].Links, []string{"https://edited.example"}) {
			t.Fatalf("moved page: %+v", next)
		}
		if p := f.tab(historyPath(id) + "kind=all&q=old"); len(p.Items) != 0 || p.Counts["messages"] != 0 {
			t.Fatalf("stale hit: %+v", p)
		}
	})
}

func TestHistoryTabsLinks(t *testing.T) {
	for _, tc := range []struct {
		body string
		want []string
	}{
		{"See https://one.test, HTTP://two.test/a?x=1&b=2#here! https://one.test.", []string{"https://one.test", "http://two.test/a?x=1&b=2#here"}},
		{"[Manual](https://docs.test/wiki/Entry_(thing)). <http://test:8080/a>.", []string{"https://docs.test/wiki/Entry_(thing)", "http://test:8080/a"}},
		{"<https://example.test/help|Help>", []string{"https://example.test/help"}},
		{"mailto:abc@example.org ftp://example.org ssh://example.org xhttp://bad.test https:///missing https://%xx", nil},
		{"[local](http://[::1]:8080/a) https://example.org/caf\u00e9\u3002", []string{"http://[::1]:8080/a", "https://example.org/caf%C3%A9"}},
	} {
		if got := historyLinks(tc.body); !slices.Equal(got, tc.want) {
			t.Errorf("%q: got %q, want %q", tc.body, got, tc.want)
		}
	}
}

func TestHistoryTabsGuardsAndCursors(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	id, other := f.channel("A"), f.dm("bo")
	for range 2 {
		f.say(id, "", "", "https://example.test", time.Time{})
	}
	path := historyPath(id)
	if rec := f.request("GET", historyPath("missing")+"q=example", ""); rec.Code != 404 {
		t.Fatalf("unknown conversation: %d", rec.Code)
	}
	if p := f.tab(path); len(p.Items) != 0 || p.Counts["links"] != 2 || p.Counts["all"] != 0 {
		t.Fatalf("empty default search: %+v", p)
	}
	cursor := *f.tab(path + "kind=links&limit=1").NextCursor
	for _, target := range []string{
		path + "kind=video", path + "kind=files&kind=links", path + "limit=201", path + "limit=0", path + "limit=no", path + "kind=all&q=" + strings.Repeat("x", 257),
		path + "kind=links&cursor=bad", path + "kind=images&cursor=" + cursor, path + "kind=links&q=x&cursor=" + cursor,
		historyPath(other) + "kind=links&cursor=" + cursor, path + "conversation_id=" + other,
		"/api/im/search?kind=links", "/api/im/search?kind=files&scope=elsewhere&conversation_id=" + id,
		"/api/im/conversations/" + id + "/search?kind=thread",
	} {
		if rec := f.request("GET", target, ""); rec.Code != 400 {
			t.Errorf("%s: %d %s", target, rec.Code, rec.Body.String())
		}
	}
	hidden, err := f.rt.LocalClient().CreateConversation(f.ctx, contract.CreateConversationCmd{
		OpID: uuid.NewString(), Actor: botActor("ada"), CompanyID: DefaultLocalCompanyID, Kind: contract.Channel, Name: "Private",
	})
	if err != nil {
		t.Fatal(err)
	}
	f.rt.markHostJoined(f.ctx, hidden.ID)
	f.rt.unmarkHostJoined(f.ctx, other)
	if rec := f.request("POST", "/api/im/conversations/"+id+"/archive", "{}"); rec.Code/100 != 2 {
		t.Fatal(rec.Body.String())
	}
	for _, conv := range []string{"unknown", hidden.ID, other, id} {
		for _, query := range []string{"kind=all", "kind=files", "kind=all&q=example"} {
			if rec := f.request("GET", historyPath(conv)+query, ""); rec.Code != 404 {
				t.Fatalf("conversation %s: %d %s", conv, rec.Code, rec.Body.String())
			}
		}
	}
	mux := http.NewServeMux()
	web := http.NewServeMux()
	f.rt.RegisterRoutesWithOptions(web, im.HTTPOptions{BindHost: "127.0.0.1", ExpectedOrigin: "http://127.0.0.1:8990", AuthRequired: true})
	unauth := httptest.NewRecorder()
	web.ServeHTTP(unauth, httptest.NewRequest("GET", "http://127.0.0.1:8990"+path+"kind=all", nil))
	if unauth.Code != 401 {
		t.Fatalf("missing session: %d", unauth.Code)
	}
	f.rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{BindHost: "127.0.0.1", ExpectedOrigin: "http://127.0.0.1:8990", DesktopToken: "required"})
	for _, target := range []string{path + "kind=links", "/api/im/search?kind=files&conversation_id=" + id} {
		for _, tc := range []struct {
			host, origin, token string
			code                int
		}{
			{"127.0.0.1:8990", "", "", 401},
			{"other.test", "", "required", 403},
			{"127.0.0.1:8990", "http://other.test", "required", 403},
		} {
			req := httptest.NewRequest("GET", "http://"+tc.host+target, nil)
			req.Header.Set("Origin", tc.origin)
			req.Header.Set(desktopTokenHeader, tc.token)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != tc.code || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("%+v: %d %s", tc, rec.Code, rec.Body.String())
			}
		}
	}
}

func TestHistoryTabsAttachmentDownload(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	id := f.channel("Files")
	ref, err := f.rt.Client().UploadAttachment(f.ctx, id, "budget.txt", strings.NewReader("forecast"))
	if err != nil {
		t.Fatal(err)
	}
	f.share(id, "", "Budget", time.Time{}, ref)
	page := f.tab(historyPath(id) + "kind=files")
	if len(page.Items) != 1 || len(page.Items[0].Attachments) != 1 {
		t.Fatal(page)
	}
	bridge := f.rt.NewPABridge()
	f.mux.HandleFunc("GET /api/pa/channels/{channelId}/attachments/{ref}", func(w http.ResponseWriter, r *http.Request) {
		bridge.HandleDownloadAttachment(w, r, nil)
	})
	file := page.Items[0].Attachments[0]
	if rec := f.request("GET", file.RawURL, ""); rec.Code != 200 || rec.Body.String() != "forecast" || file.Size != 8 || file.Type != ref.ContentType {
		t.Fatalf("%+v: %d %s", file, rec.Code, rec.Body.String())
	}
}

// The index of the messages with an attachment or a link changes no answer,
// whatever the text index has and whatever changed since.
func TestHistoryTabsShareIndex(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	id, other := f.channel("Here", "bot_ada"), f.channel("There", "bot_ada")
	rng := rand.New(rand.NewSource(7))
	words := []string{"report", "harbour", "plan", "https://example.org/report", "https://example.org/plan?a=1", "Guide.pdf"}
	names := []string{"report.pdf", "Harbour plan.png", "notes.md", "photo.JPG"}
	at := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	var sent []contract.Message
	for i := range 160 {
		at = at.Add(time.Minute)
		conv, root := id, ""
		if i%9 == 8 {
			conv = other
		} else if len(sent) > 0 && rng.Intn(4) == 0 {
			root = sent[0].ID
		}
		body := words[rng.Intn(len(words))] + " " + words[rng.Intn(len(words))]
		var refs []contract.AttachmentRef
		for n := range rng.Intn(3) {
			refs = append(refs, contract.AttachmentRef{ID: fmt.Sprintf("a%d-%d", i, n), Name: names[rng.Intn(len(names))]})
		}
		if len(refs) > 0 && rng.Intn(3) == 0 {
			body = ""
		}
		var m contract.Message
		if len(refs) == 0 && rng.Intn(2) == 0 {
			m = f.say(conv, "ada", root, body, at)
		} else {
			m = f.share(conv, root, body, at, refs...)
		}
		if conv == id && root == "" {
			sent = append(sent, m)
		}
	}
	// Every page of every tab, with and without words and a sender.
	answers := func() []string {
		var out []string
		for _, kind := range []string{"all", "messages", "files", "links", "images"} {
			for _, q := range []string{"", "report", "harbour plan", "guide", "example.org/plan", "absent"} {
				for _, sender := range []string{"", "bot_ada", f.rt.LocalOwner().ID} {
					path := historyPath(id) + "limit=7&kind=" + kind + "&q=" + url.QueryEscape(q) + "&sender_id=" + sender
					for page := f.tab(path); ; page = f.tab(path + "&cursor=" + url.QueryEscape(*page.NextCursor)) {
						raw, _ := json.Marshal([]any{page.Items, page.Counts})
						out = append(out, path+" "+string(raw))
						if !page.HasMore {
							break
						}
					}
				}
			}
		}
		return out
	}
	same := func(state string, want []string) {
		t.Helper()
		for _, there := range []bool{false, true} {
			f.rt.history.shares.Store(there)
			got := answers()
			for i := range want {
				if i >= len(got) || got[i] != want[i] {
					t.Fatalf("%s, index %v:\n%s\nwant:\n%s", state, there, strings.Join(got[min(i, len(got)):min(i+1, len(got))], ""), want[i])
				}
			}
			if len(got) != len(want) {
				t.Fatalf("%s, index %v: %d answers, want %d", state, there, len(got), len(want))
			}
		}
	}
	if err := f.rt.history.buildIndex(f.ctx); err != nil || !f.rt.history.shares.Load() {
		t.Fatalf("the index was not added: %v", err)
	}
	f.rt.history.shares.Store(false)
	want := answers()
	if len(want) < 200 {
		t.Fatalf("only %d answers", len(want))
	}
	same("nothing indexed", want)
	f.index()
	same("all indexed", want)
	if _, err := f.rt.messageSearch.write.Exec(`UPDATE host_search_state SET value = ? WHERE key = 'backfill_before'`, strconv.FormatInt(sent[len(sent)/2].Seq, 10)); err != nil {
		t.Fatal(err)
	}
	same("half indexed", want)
	f.index()
	// Changed since: a link and words appear, a link goes, a message goes.
	for i, body := range []string{"report https://example.org/new", "harbour without a link", "plan"} {
		if err := f.rt.Client().EditMessage(f.ctx, contract.EditMessageCmd{OpID: uuid.NewString(), Actor: sent[i*3].Sender, ConversationID: id, MessageID: sent[i*3].ID, Body: body}); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.rt.Client().DeleteMessage(f.ctx, contract.DeleteMessageCmd{OpID: uuid.NewString(), Actor: sent[10].Sender, ConversationID: id, MessageID: sent[10].ID}); err != nil {
		t.Fatal(err)
	}
	f.rt.history.shares.Store(false)
	want = answers()
	same("changed since", want)
	f.index()
	same("indexed again", want)
}

// Browsing a tab reads the messages with an attachment or a link, not the others.
func TestHistoryTabsReadOnlyShares(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	if err := f.rt.history.buildIndex(f.ctx); err != nil {
		t.Fatal(err)
	}
	h := historyHits{shares: f.rt.history.shares.Load()}
	var id, parent, unused int
	var detail string
	if err := f.rt.history.read.QueryRow(`EXPLAIN QUERY PLAN SELECT m.data FROM `+h.sharesFrom()+` WHERE m.conv=? AND (`+historyShares+`)`, "c").Scan(&id, &parent, &unused, &detail); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(detail, "SEARCH m USING INDEX host_shares (conv=?)") {
		t.Fatalf("plan: %s", detail)
	}
}

func TestHistoryTabsScale(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	id := f.channel("Scale")
	db, err := sql.Open("sqlite3", f.rt.localDBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	put, err := tx.Prepare(`INSERT INTO messages VALUES(?,?,?,?,?,NULL,0,?)`)
	if err != nil {
		t.Fatal(err)
	}
	defer put.Close()
	owner := f.rt.LocalOwner()
	for i := 1; i <= 10000; i++ {
		m := contract.Message{ID: fmt.Sprintf("m%d", i), ClientMsgID: uuid.NewString(), ConversationID: id, Sender: owner, Seq: int64(i), CreatedAt: time.Unix(int64(i), 0).UTC(), Body: "Team status report for the weekly build."}
		if i%50 == 0 {
			m.Body += " https://build.test/log"
			m.Attachments = []contract.AttachmentRef{{ID: "file", Name: "build.log"}, {ID: "image", Name: "summary.png"}}
		}
		raw, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := put.Exec(m.ID, id, owner.ID, m.ClientMsgID, m.Seq, raw); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	f.index()
	for _, q := range []string{"kind=files", "kind=images", "kind=links", "kind=all&q=" + url.QueryEscape("report"), "kind=messages&q=absent", "kind=files&q=build.log"} {
		path := historyPath(id) + q
		var times []time.Duration
		for range 5 {
			start := time.Now()
			rec := f.request("GET", path, "")
			times = append(times, time.Since(start))
			var p historyPage
			if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil || rec.Code != 200 {
				t.Fatalf("%s: %d %s", path, rec.Code, rec.Body.String())
			}
			if strings.Contains(q, "absent") {
				if len(p.Items) != 0 || p.Counts["messages"] != 0 {
					t.Fatal(p.Counts)
				}
				continue
			}
			if len(p.Items) != 50 || !p.HasMore || p.Counts["files"] != 200 || p.Items[0].MessageID != "m10000" {
				t.Fatalf("%s: %d items, counts %v", q, len(p.Items), p.Counts)
			}
		}
		slices.Sort(times)
		t.Logf("10k %s median HTTP time: %v", q, times[2])
	}
}
