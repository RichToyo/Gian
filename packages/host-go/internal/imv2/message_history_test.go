package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// historyFixture reads the same conversations twice: whole, as the SDK lists
// them, and in parts.
type historyFixture struct {
	*searchFixture
	bridge *PABridge
	driver *ChannelDriver
	parts  *messageHistory
}

func newHistoryFixture(t *testing.T) *historyFixture {
	f := newSearchFixture(t, t.TempDir())
	if f.rt.history == nil {
		t.Fatal("no part reads on a new Host")
	}
	f.rt.mu.Lock()
	f.rt.handle = "pat"
	f.rt.mu.Unlock()
	return &historyFixture{searchFixture: f, bridge: f.rt.NewPABridge(), driver: f.rt.NewChannelDriver(), parts: f.rt.history}
}

func (f *historyFixture) usePartReads(on bool) {
	parts := f.parts
	if !on {
		parts = nil
	}
	f.rt.mu.Lock()
	f.rt.history = parts
	f.rt.msgCache = make(map[string][]contract.Message)
	f.rt.mu.Unlock()
	f.rt.localClockStore.history.Store(parts)
}

func (f *historyFixture) exec(query string, args ...any) {
	f.t.Helper()
	db, err := sql.Open("sqlite3", filepath.Join(f.dir, "im-v2.db")+"?_busy_timeout=5000")
	if err != nil {
		f.t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec(query, args...); err != nil {
		f.t.Fatalf("%s: %v", query, err)
	}
}

func (f *historyFixture) index() {
	f.t.Helper()
	if err := f.parts.buildIndex(f.ctx); err != nil {
		f.t.Fatal(err)
	}
}

func answer(v any, err error) string {
	raw, _ := json.Marshal(v)
	return fmt.Sprintf("%s\nerror: %v", raw, err)
}

// answers makes every kind of read, for these limits and every position there is.
func (f *historyFixture) answers(limits []int, convs ...string) map[string]string {
	f.t.Helper()
	out := make(map[string]string)
	out["directory"] = answer(f.bridge.ListDirectoryItems(f.ctx, 100))
	home := f.request(http.MethodGet, "/api/im/home", "").Body.Bytes()
	out["home"] = sortedHome(f.t, home)
	out["followed threads"] = answer(f.bridge.ListFollowedThreads(f.ctx))
	var everywhere []string
	for _, conv := range convs {
		ids, roots := f.idsOf(conv)
		everywhere = append(everywhere, ids[:min(1, len(ids))]...)
		positions := append([]string{"", "no-such-message"}, ids...)
		positions = append(positions, everywhere[0]) // of another conversation
		for _, limit := range limits {
			for _, at := range positions {
				name := func(kind string) string { return fmt.Sprintf("%s of %s, limit %d, at %q", kind, conv, limit, at) }
				out[name("history")] = answer(f.bridge.GetHistory(f.ctx, conv, at, limit))
				out[name("read")] = answer(f.driver.ReadChannel(f.ctx, pa.ChannelReadRequest{BotID: "ada", ChannelID: conv, Cursor: at, Limit: limit}))
				if at != "" {
					out[name("history around")] = answer(f.bridge.GetHistoryAround(f.ctx, conv, at, limit))
					out[name("read around")] = answer(f.driver.ReadChannel(f.ctx, pa.ChannelReadRequest{BotID: "ada", ChannelID: conv, Around: at, Limit: limit}))
				}
			}
			out[fmt.Sprintf("list of %s, limit %d", conv, limit)] = f.request(http.MethodGet, fmt.Sprintf("/api/im/conversations/%s/messages?limit=%d", conv, limit), "").Body.String()
			for _, root := range append(roots, "no-such-message") {
				replies := append([]string{"", "no-such-message", root}, ids[:min(3, len(ids))]...)
				for id, of := range f.repliesOf(conv) {
					if of == root {
						replies = append(replies, id)
					}
				}
				for _, at := range replies {
					name := func(kind string) string {
						return fmt.Sprintf("%s %s of %s, limit %d, at %q", kind, root, conv, limit, at)
					}
					out[name("thread")] = answer(f.bridge.GetThread(f.ctx, conv, root, at, limit))
					out[name("read thread")] = answer(f.driver.ReadChannel(f.ctx, pa.ChannelReadRequest{BotID: "ada", ChannelID: conv, RootID: root, Cursor: at, Limit: limit}))
					if at != "" {
						out[name("thread around")] = answer(f.bridge.GetThreadAround(f.ctx, conv, root, at, limit))
						out[name("read thread around")] = answer(f.driver.ReadChannel(f.ctx, pa.ChannelReadRequest{BotID: "ada", ChannelID: conv, RootID: root, Around: at, Limit: limit}))
					}
				}
				out[fmt.Sprintf("thread list %s of %s, limit %d", root, conv, limit)] = f.request(http.MethodGet, fmt.Sprintf("/api/im/conversations/%s/threads/%s?limit=%d", conv, root, limit), "").Body.String()
				out[fmt.Sprintf("followed thread %s", root)] = answer(f.bridge.GetFollowedThread(f.ctx, root))
			}
		}
	}
	return out
}

// sortedHome puts Home in one order: conversations are looked at side by side.
func sortedHome(t *testing.T, raw []byte) string {
	t.Helper()
	var home struct {
		Items []json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal(raw, &home); err != nil {
		t.Fatalf("%s: %v", raw, err)
	}
	slices.SortFunc(home.Items, func(a, b json.RawMessage) int { return strings.Compare(string(a), string(b)) })
	return answer(home.Items, nil)
}

func (f *historyFixture) idsOf(conv string) (all, roots []string) {
	f.t.Helper()
	msgs, err := f.rt.localStore.ListMessages(f.ctx, conv, "")
	if err != nil {
		f.t.Fatal(err)
	}
	for _, m := range msgs {
		all = append(all, m.ID)
	}
	for _, root := range f.repliesOf(conv) {
		if !slices.Contains(roots, root) {
			roots = append(roots, root)
		}
	}
	if len(all) > 0 {
		roots = append(roots, all[len(all)-1]) // most likely a thread without replies, or a reply
	}
	slices.Sort(roots)
	return all, slices.Compact(roots)
}

func (f *historyFixture) repliesOf(conv string) map[string]string {
	f.t.Helper()
	db, err := sql.Open("sqlite3", filepath.Join(f.dir, "im-v2.db")+"?_busy_timeout=5000")
	if err != nil {
		f.t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	rows, err := db.Query(`SELECT id, root_id FROM messages WHERE conv = ? AND root_id IS NOT NULL`, conv)
	if err != nil {
		f.t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	out := make(map[string]string)
	for rows.Next() {
		var id, root string
		if err := rows.Scan(&id, &root); err != nil {
			f.t.Fatal(err)
		}
		out[id] = root
	}
	return out
}

func (f *historyFixture) same(label string, limits []int, convs ...string) int {
	f.t.Helper()
	f.usePartReads(false)
	whole := f.answers(limits, convs...)
	f.usePartReads(true)
	parts := f.answers(limits, convs...)
	for name, want := range whole {
		if got := parts[name]; got != want {
			f.t.Fatalf("%s: %s\n in parts: %s\n as a whole: %s", label, name, got, want)
		}
	}
	return len(whole)
}

// grow adds messages of every kind to a conversation.
func (f *historyFixture) grow(conv string, rng *rand.Rand, n int, who ...string) {
	f.t.Helper()
	owner, client := f.rt.LocalOwner(), f.rt.LocalClient()
	mustDo := func(err error) {
		f.t.Helper()
		if err != nil {
			f.t.Fatal(err)
		}
	}
	live, roots := []contract.Message{}, []contract.Message{}
	now := time.Date(2026, 5, 1, 9, 0, 0, 0, time.UTC)
	for i := range n {
		now = now.Add(time.Duration(rng.Intn(3)) * time.Second) // often the same time twice
		at := now
		if rng.Intn(9) == 0 { // imported late
			at = now.Add(-time.Duration(rng.Intn(3000)) * time.Second)
		}
		cmd := contract.SendMessageCmd{ClientMsgID: uuid.NewString(), Actor: owner, ConversationID: conv, Body: fmt.Sprintf(`message %d with "deleted_at": and "created_at":"2001-01-01T00:00:00Z"`, i)}
		if from := append(who, "")[rng.Intn(len(who)+1)]; from != "" {
			cmd.Actor = botActor(from)
		}
		if rng.Intn(8) == 0 {
			cmd.Mentions = []contract.Actor{owner}
		} else if rng.Intn(8) == 0 {
			cmd.Body += []string{" @Pat, please", " and `@pat` in code", " mail@pat.example.test"}[rng.Intn(3)]
		}
		if len(roots) > 0 && rng.Intn(5) < 2 {
			cmd.RootID = roots[max(0, len(roots)-1-rng.Intn(4))].ID
			cmd.AlsoSend = rng.Intn(4) == 0
		}
		msg, err := f.rt.SendLocalMessageAt(f.ctx, cmd, at)
		mustDo(err)
		if msg.RootID == "" && rng.Intn(3) == 0 {
			roots = append(roots, msg)
		}
		live = append(live, msg)
		switch old := live[rng.Intn(len(live))]; rng.Intn(9) {
		case 0:
			mustDo(client.EditMessage(f.ctx, contract.EditMessageCmd{OpID: uuid.NewString(), Actor: old.Sender, ConversationID: conv, MessageID: old.ID, Body: "@pat, edited"}))
			f.parts.forget(conv) // as the event does
		case 1:
			mustDo(client.DeleteMessage(f.ctx, contract.DeleteMessageCmd{OpID: uuid.NewString(), Actor: old.Sender, ConversationID: conv, MessageID: old.ID}))
			live = slices.DeleteFunc(live, func(m contract.Message) bool { return m.ID == old.ID })
			roots = slices.DeleteFunc(roots, func(m contract.Message) bool { return m.ID == old.ID && rng.Intn(2) == 0 })
			f.parts.forget(conv) // as the event does
		case 2:
			mustDo(client.ToggleReaction(f.ctx, contract.ToggleReactionCmd{OpID: uuid.NewString(), Actor: owner, ConversationID: conv, MessageID: old.ID, Emoji: "\U0001F44D"}))
		case 3:
			if rng.Intn(3) == 0 {
				mustDo(client.MarkRead(f.ctx, contract.MarkReadCmd{OpID: uuid.NewString(), Actor: owner, ConversationID: conv, Seq: old.Seq}))
				f.rt.cacheReadCursor(conv, contract.ReadCursor{ConversationID: conv, MemberID: owner.ID, Seq: old.Seq})
			}
		case 4:
			if len(roots) > 0 {
				root := roots[rng.Intn(len(roots))]
				mustDo(client.MarkThreadRead(f.ctx, contract.MarkThreadReadCmd{OpID: uuid.NewString(), Actor: owner, ConversationID: conv, RootID: root.ID, Seq: old.Seq}))
			}
		case 5:
			if len(roots) > 0 {
				root := roots[rng.Intn(len(roots))]
				mustDo(f.rt.localClient.SetThreadFollow(f.ctx, contract.SetThreadFollowCmd{OpID: uuid.NewString(), Actor: owner, ConversationID: conv, RootID: root.ID, Following: rng.Intn(3) > 0}))
			}
		}
	}
}

// The answers are the same bytes as those cut out of the whole conversation, in
// many shapes of conversation, at every position, before and after the index is
// there, and also for messages that arrive between two reads.
func TestPartReadsAnswerLikeWholeReads(t *testing.T) {
	for seed := range int64(4) {
		t.Run(fmt.Sprintf("seed=%d", seed), func(t *testing.T) {
			t.Parallel()
			f := newHistoryFixture(t)
			f.parts.chunk = 7
			rng := rand.New(rand.NewSource(seed))
			mixed, dm := f.channel("mixed", "ada", "bo"), f.dm("ada")
			empty, single := f.channel("empty", "ada"), f.channel("single", "ada")
			f.say(single, "", "", "alone", time.Time{})
			compared := 0
			for round, n := range []int{45, 25} {
				f.grow(mixed, rng, n, "ada", "bo")
				f.grow(dm, rng, n/3, "ada")
				compared += f.same(fmt.Sprintf("round %d", round), []int{1, 2, 5, 0}, mixed, dm, empty, single)
				if round == 0 {
					f.index()
					compared += f.same("with the index", []int{3, 100}, mixed, dm, empty, single)
				}
			}
			if compared < 4000 {
				t.Fatalf("only %d answers were compared", compared)
			}
		})
	}
}

// Shapes in which skipping and counting could go wrong.
func TestPartReadsOfUnusualConversations(t *testing.T) {
	f := newHistoryFixture(t)
	at := time.Date(2026, 5, 1, 9, 0, 0, 0, time.UTC)
	remove := func(m contract.Message) {
		if err := f.rt.LocalClient().DeleteMessage(f.ctx, contract.DeleteMessageCmd{OpID: uuid.NewString(), Actor: m.Sender, ConversationID: m.ConversationID, MessageID: m.ID}); err != nil {
			t.Fatal(err)
		}
	}
	// One long thread at the end of the timeline, its last replies deleted.
	busy := f.channel("busy", "ada", "bo")
	f.say(busy, "", "", "before", at)
	root := f.say(busy, "", "", "the root", at)
	var last []contract.Message
	for i := range 130 {
		last = append(last, f.say(busy, []string{"", "ada", "bo"}[i%3], root.ID, fmt.Sprintf("reply %d", i), at.Add(time.Duration(i)*time.Second)))
	}
	remove(last[129])
	remove(last[128])
	// More posts than are looked at for threads to follow; the older ones were
	// answered, once in the timeline too.
	posts := f.channel("posts", "ada", "bo")
	for i := range 75 {
		post := f.say(posts, []string{"", "ada"}[i%2], "", fmt.Sprintf("post %d", i), at)
		if i%4 == 0 {
			if _, err := f.rt.LocalClient().SendMessage(f.ctx, contract.SendMessageCmd{ClientMsgID: uuid.NewString(), Actor: botActor("bo"), ConversationID: posts, RootID: post.ID, AlsoSend: i%8 == 0, Body: "answer"}); err != nil {
				t.Fatal(err)
			}
		}
		if i%7 == 0 {
			remove(post)
		}
	}
	// A thread only the owner writes in, and one where everything is deleted.
	quiet := f.channel("quiet", "ada")
	mine := f.say(quiet, "", "", "a note", at)
	gone := f.say(quiet, "ada", "", "a draft", at)
	for i := range 5 {
		f.say(quiet, "", mine.ID, fmt.Sprintf("more %d", i), at)
		remove(f.say(quiet, "ada", gone.ID, fmt.Sprintf("draft %d", i), at))
	}
	for _, label := range []string{"without the index", "with the index"} {
		f.same(label, []int{1, 4, 50}, busy, posts, quiet)
		f.index()
	}
}

// What is remembered between two reads follows edits and deletes.
func TestUnreadAndHomeFollowEditsAndDeletes(t *testing.T) {
	f := newHistoryFixture(t)
	conv := f.channel("build", "ada")
	f.rt.cacheReadCursor(conv, contract.ReadCursor{ConversationID: conv, MemberID: f.rt.LocalOwner().ID})
	f.rt.Start(f.ctx)
	want := func(unread, mentions int) {
		t.Helper()
		var gotUnread, gotMentions int
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
			items, err := f.bridge.ListDirectoryItems(f.ctx, 100)
			if err != nil {
				t.Fatal(err)
			}
			home, err := f.rt.buildHomeItems(f.ctx)
			if err != nil {
				t.Fatal(err)
			}
			gotUnread, gotMentions = findDirItem(t, items, conv)["unread"].(int), len(home)
			if gotUnread == unread && gotMentions == mentions {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("unread %d, mentions %d; want %d and %d", gotUnread, gotMentions, unread, mentions)
			}
		}
	}
	first := f.say(conv, "ada", "", "good morning @pat", time.Time{})
	second := f.say(conv, "ada", "", "nothing for anybody", time.Time{})
	f.say(conv, "", "", "a message of my own to @pat", time.Time{})
	want(2, 1)
	if err := f.rt.LocalClient().EditMessage(f.ctx, contract.EditMessageCmd{OpID: uuid.NewString(), Actor: second.Sender, ConversationID: conv, MessageID: second.ID, Body: "for @pat after all"}); err != nil {
		t.Fatal(err)
	}
	want(2, 2)
	if err := f.rt.LocalClient().DeleteMessage(f.ctx, contract.DeleteMessageCmd{OpID: uuid.NewString(), Actor: first.Sender, ConversationID: conv, MessageID: first.ID}); err != nil {
		t.Fatal(err)
	}
	want(1, 1)
	f.say(conv, "ada", "", "one more for @pat", time.Time{})
	want(2, 2)
}

// A page reads its own messages only: all others could not even be decoded.
func TestAPageReadsNoOtherMessage(t *testing.T) {
	f := newHistoryFixture(t)
	f.index()
	conv := f.channel("build", "ada")
	base := time.Date(2026, 5, 1, 9, 0, 0, 0, time.UTC)
	var posts []contract.Message
	for i := range 60 {
		posts = append(posts, f.say(conv, "ada", "", fmt.Sprintf("post %d", i), base.Add(time.Duration(i)*time.Minute)))
		for r := range 3 {
			f.say(conv, "ada", posts[i].ID, fmt.Sprintf("reply %d.%d", i, r), base.Add(time.Duration(i)*time.Minute))
		}
	}
	read := func(params pa.ChannelReadRequest) (any, error) {
		params.BotID, params.ChannelID = "ada", conv
		return f.driver.ReadChannel(f.ctx, params)
	}
	if _, err := read(pa.ChannelReadRequest{Limit: 1}); err != nil { // knows the order from here on
		t.Fatal(err)
	}
	want := func() []string {
		return []string{
			answer(f.bridge.GetHistory(f.ctx, conv, "", 10)),
			answer(f.bridge.GetHistory(f.ctx, conv, posts[50].ID, 5)),
			answer(f.bridge.GetHistoryAround(f.ctx, conv, posts[52].ID, 5)),
			answer(f.bridge.GetThread(f.ctx, conv, posts[55].ID, "", 10)),
			answer(read(pa.ChannelReadRequest{Limit: 10})),
			answer(read(pa.ChannelReadRequest{RootID: posts[55].ID})),
			answer(f.bridge.ListDirectoryItems(f.ctx, 100)),
		}
	}
	before := want()
	f.exec(`UPDATE messages SET data = CAST('unreadable' AS BLOB) WHERE conv = ? AND seq < ?`, conv, posts[44].Seq)
	if _, err := f.rt.localStore.ListMessages(f.ctx, conv, ""); err == nil {
		t.Fatal("the whole conversation can still be read, so this proves nothing")
	}
	f.rt.mu.Lock()
	clear(f.rt.msgCache) // what a failed read would be answered from
	f.rt.mu.Unlock()
	if after := want(); !slices.Equal(after, before) {
		t.Fatalf("a page depends on messages outside of it:\n%s\nwas:\n%s", strings.Join(after, "\n"), strings.Join(before, "\n"))
	}
}

func TestHomeMentionSearchMatchesSDK(t *testing.T) {
	f := newHistoryFixture(t)
	a, b := f.channel("build", "ada"), f.channel("review", "bo")
	root := f.say(a, "ada", "", "hello @PAT", time.Time{})
	f.say(a, "ada", root.ID, "thread @pat", time.Time{})
	f.say(b, "bo", "", "other channel @Pat", time.Time{})
	f.say(a, "ada", "", "unrelated @bo", time.Time{})
	deleted := f.say(a, "ada", "", "deleted @pat", time.Time{})
	if err := f.rt.LocalClient().DeleteMessage(f.ctx, contract.DeleteMessageCmd{
		OpID: uuid.NewString(), Actor: deleted.Sender, ConversationID: a, MessageID: deleted.ID,
	}); err != nil {
		t.Fatal(err)
	}
	for _, indexed := range []bool{false, true} {
		if indexed {
			f.index()
		}
		for _, who := range []string{f.rt.LocalOwner().ID, "bot_ada", "bot_bo", "absent"} {
			for _, limit := range []int{1, 2, 100} {
				want := answer(f.rt.localStore.SearchMessages(f.ctx, DefaultLocalCompanyID, "", []string{who}, "@pat", limit))
				got := answer(f.rt.LocalClient().SearchMessages(f.ctx, DefaultLocalCompanyID, "", []string{who}, "@pat", limit))
				if got != want {
					t.Fatalf("indexed %t, actor %s, limit %d: got %s, want %s", indexed, who, limit, got, want)
				}
			}
		}
	}
}

// No read may walk a conversation, or sort one.
func TestPartReadsUseAnIndex(t *testing.T) {
	f := newHistoryFixture(t)
	f.index()
	scope := historyScope{conv: "c"}
	rows := f.parts.rows(scope)
	timeline, _ := scope.where()
	thread, _ := historyScope{conv: "c", root: "r"}.where()
	for query, index := range map[string]string{
		f.parts.mentionSearchSQL(): "host_mention_candidates",
		`SELECT seq, data FROM ` + rows + ` WHERE ` + timeline + ` AND seq <= ? ORDER BY seq DESC LIMIT ?`: "host_timeline (conv=? AND seq<?)",
		`SELECT seq, data FROM ` + rows + ` WHERE ` + timeline + ` AND seq >= ? ORDER BY seq LIMIT ?`:      "host_timeline (conv=? AND seq>?)",
		`SELECT seq, data FROM messages WHERE ` + thread + ` AND seq <= ? ORDER BY seq DESC LIMIT ?`:       "replies (conv=? AND root_id=? AND seq<?)",
		`SELECT seq FROM messages WHERE id = ? AND ` + timeline:                                            "sqlite_autoindex_messages_1 (id=?)",
		`SELECT seq, data FROM messages WHERE conv = ? AND root_id IS NULL ORDER BY seq DESC`:              "replies (conv=? AND root_id=?)",
		`SELECT seq, data FROM messages WHERE seq IN (SELECT value FROM json_each(?))`:                     "(seq=?)",
	} {
		rows, err := f.parts.read.Query(`EXPLAIN QUERY PLAN `+query, slices.Repeat([]any{"1"}, strings.Count(query, "?"))...)
		if err != nil {
			t.Fatalf("%s: %v", query, err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		_ = rows.Close()
		all := strings.Join(plan, "; ")
		t.Logf("%s: %s", index, all)
		if !strings.Contains(all, index) || strings.Contains(all, "TEMP B-TREE") || (strings.Contains(all, "SCAN messages") && index != "host_mention_candidates") {
			t.Errorf("%s\n plan: %s\n want: %s", query, all, index)
		}
	}
}

// The index is added once, by itself after the start, and an older Host works
// on the database with it: what it writes is read, and its answers stay right.
func TestTimelineIndexAndAnOlderHost(t *testing.T) {
	f := newHistoryFixture(t)
	conv := f.channel("build", "ada", "bo")
	f.grow(conv, rand.New(rand.NewSource(9)), 30, "ada", "bo")
	indexes := func() (n int) {
		if err := f.parts.read.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name IN ('host_timeline', 'host_shares')`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if indexes() != 0 {
		t.Fatal("the start itself added the indexes")
	}
	f.rt.Start(f.ctx)
	for deadline := time.Now().Add(10 * time.Second); indexes() < 2; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the indexes were not added")
		}
	}
	if err := f.rt.Close(f.ctx); err != nil {
		t.Fatal(err)
	}

	seedOlderHost(t, f.dir, func(ctx context.Context, client sdk.Client, owner contract.Actor) {
		root := olderHostSend(t, ctx, client, owner, conv, "from the older version")
		for i := range 3 {
			if _, err := client.SendMessage(ctx, contract.SendMessageCmd{ClientMsgID: uuid.NewString(), Actor: botActor("bo"), ConversationID: conv, RootID: root.ID, AlsoSend: i == 1, Body: fmt.Sprintf("reply %d", i)}); err != nil {
				t.Fatal(err)
			}
		}
		if err := client.DeleteMessage(ctx, contract.DeleteMessageCmd{OpID: uuid.NewString(), Actor: owner, ConversationID: conv, MessageID: root.ID}); err != nil {
			t.Fatal(err)
		}
	})

	again := newSearchFixture(t, f.dir)
	g := &historyFixture{searchFixture: again, bridge: again.rt.NewPABridge(), driver: again.rt.NewChannelDriver(), parts: again.rt.history}
	g.same("after the older version", []int{1, 5, 100}, conv)
	page, err := g.bridge.GetHistory(g.ctx, conv, "", 2)
	if err != nil {
		t.Fatal(err)
	}
	if items := page["items"].([]map[string]any); items[1]["text"] != "reply 1" || items[0]["summary"].(map[string]any)["replyCount"] != 3 {
		t.Fatalf("the older version's messages are missing: %v", items)
	}
	var check string
	if err := g.parts.read.QueryRow(`PRAGMA integrity_check`).Scan(&check); err != nil || check != "ok" {
		t.Fatalf("integrity check: %s %v", check, err)
	}
}

// A reader that cannot answer hands over to the SDK's.
func TestPartReadsFallBackToWholeReads(t *testing.T) {
	f := newHistoryFixture(t)
	conv := f.channel("build", "ada", "bo")
	f.grow(conv, rand.New(rand.NewSource(3)), 30, "ada", "bo")
	f.same("at first", []int{4}, conv) // the order is known from here on

	ids, _ := f.idsOf(conv)
	newest := ids[len(ids)-1]
	f.exec(`UPDATE messages SET data = CAST(json_set(CAST(data AS TEXT), '$.created_at', '2020-01-01T00:00:00Z') AS BLOB) WHERE id = ?`, newest)
	if page := answer(f.driver.ReadChannel(f.ctx, pa.ChannelReadRequest{BotID: "ada", ChannelID: conv, Limit: 4})); strings.Contains(page, newest) {
		t.Fatalf("a message that got another time is still where it was: %s", page)
	}
	f.same("after a message got another time", []int{4}, conv)

	if err := f.parts.read.Close(); err != nil {
		t.Fatal(err)
	}
	f.same("without a connection", []int{4}, conv)
}

// Conversations on a server are read as before: there is nothing here to read a
// part of.
func TestServerConversationsAreReadWhole(t *testing.T) {
	f := newHistoryFixture(t)
	here := f.channel("here", "ada")
	f.say(here, "", "", "stored on this Host", time.Time{})
	remote := &wholeReadsOnly{Client: f.rt.localClient}
	f.rt.mu.Lock()
	f.rt.mode, f.rt.client = ModeRemote, newSplitClient(f.rt, f.rt.localClient, remote)
	f.rt.mu.Unlock()
	client := f.rt.Client()
	if f.rt.historyOf(f.ctx, client, here) == nil {
		t.Fatal("a conversation of this Host is not read in parts next to a server")
	}
	if f.rt.historyOf(f.ctx, client, "conversation-on-a-server") != nil || f.rt.historyOf(f.ctx, remote, here) != nil {
		t.Fatal("a conversation on a server is looked for in the local database")
	}
	page, err := f.bridge.GetHistory(f.ctx, "conversation-on-a-server", "", 1)
	if err != nil {
		t.Fatal(err)
	}
	if items := page["items"].([]map[string]any); len(items) != 1 || items[0]["text"] != "second" || page["nextCursor"] != "m2" {
		t.Fatalf("page = %v", page)
	}
	if remote.lists == 0 {
		t.Fatal("the server was not asked")
	}
}

type wholeReadsOnly struct {
	sdk.Client
	lists int
}

func (w *wholeReadsOnly) ListMessages(_ context.Context, id, root string) ([]contract.Message, error) {
	w.lists++
	if root != "" {
		return nil, errors.New("no thread here")
	}
	return []contract.Message{{ID: "m1", ConversationID: id, Seq: 1, Body: "first"}, {ID: "m2", ConversationID: id, Seq: 2, Body: "second"}}, nil
}

type busProbe struct{ roots []string }

func (b *busProbe) Publish(e bus.Event) {
	if receipt, ok := e.Payload.(ReceiptEvent); ok {
		b.roots = append(b.roots, receipt.RootID)
	}
}

// A receipt names the thread of a reply that was also sent to the timeline.
func TestReceiptKnowsTheThreadWithoutAllMessages(t *testing.T) {
	f := newHistoryFixture(t)
	conv := f.channel("build", "ada")
	root := f.say(conv, "", "", "the root", time.Time{})
	inside := f.say(conv, "", root.ID, "only in the thread", time.Time{})
	both, err := f.rt.LocalClient().SendMessage(f.ctx, contract.SendMessageCmd{ClientMsgID: uuid.NewString(), Actor: f.rt.LocalOwner(), ConversationID: conv, RootID: root.ID, AlsoSend: true, Body: "both"})
	if err != nil {
		t.Fatal(err)
	}
	phase := im.PhaseWorking
	for _, parts := range []bool{false, true} {
		f.usePartReads(parts)
		if !parts {
			if _, err := f.bridge.GetHistory(f.ctx, conv, "", 1); err != nil { // keeps all messages in memory
				t.Fatal(err)
			}
		}
		probe := &busProbe{}
		f.rt.evBus = probe
		for _, id := range []string{root.ID, inside.ID, both.ID, "no-such-message"} {
			f.rt.updateReceipt(conv, im.Receipt{MessageID: id, BotMemberID: "bot_ada", Phase: &phase}, "", false)
		}
		if want := []string{"", "", root.ID, ""}; !slices.Equal(probe.roots, want) {
			t.Errorf("part reads %v: roots = %q, want %q", parts, probe.roots, want)
		}
	}
}
