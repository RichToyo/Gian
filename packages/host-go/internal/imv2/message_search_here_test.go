package imv2

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

func inside(conv, q string) string {
	return searchFor(q) + "&scope=conversation&conversation_id=" + url.QueryEscape(conv)
}

// here reads every page of a search in one conversation.
func (f *searchFixture) here(conv, q string) (ids []string) {
	f.t.Helper()
	params := inside(conv, q)
	for page := f.search(params); ; page = f.search(params + "&cursor=" + *page.NextCursor) {
		if page.Scope != "conversation" {
			f.t.Fatalf("scope %q", page.Scope)
		}
		for _, item := range page.Items {
			if item.ConversationID != conv {
				f.t.Fatalf("%q found a message of another conversation: %+v", q, item)
			}
			ids = append(ids, item.EntryID)
		}
		if page.NextCursor == nil {
			return ids
		}
	}
}

// before asks the search the panel used until now.
func (f *searchFixture) before(conv, q string) (ids []string) {
	f.t.Helper()
	rec := f.request("GET", "/api/im/conversations/"+conv+"/search?limit=100&q="+url.QueryEscape(q), "")
	var out struct{ Items []struct{ EntryID string } }
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || rec.Code != http.StatusOK {
		f.t.Fatalf("old search: %d %s (%v)", rec.Code, rec.Body.String(), err)
	}
	for _, item := range out.Items {
		ids = append(ids, item.EntryID)
	}
	return ids
}

// Whatever a person types or pastes, the index finds at least what reading
// every message found.
func TestConversationSearchFindsWhatReadingEveryMessageFound(t *testing.T) {
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if foldSearchRune(r) != foldSearchRune(unicode.ToLower(r)) {
			t.Fatalf("%U and its lower case are two different letters to the index", r)
		}
	}

	f := newSearchFixture(t, t.TempDir())
	rng := rand.New(rand.NewSource(11))
	conv, other := f.channel("Here", "ada", "bo"), f.channel("Elsewhere", "ada")
	// Words of several scripts, put together from code points.
	word := func(points ...rune) string { return string(points) }
	words := []string{
		"harbour", "Harbours", "HARBOUR-42", "a", "of", "it's", `"quoted words"`, `5"`, "100%", "sure_thing", `C:\temp\new`, "x*", "(or)", "--flag", "e.g.",
		"https://docs.example.test/a?b=c&d=%20#top", "```go\nfunc main() {}\n```", "<b>", "ab\u200bcd", "non\u00a0breaking", "tab\tbed", "line\nbreak", "two  spaces",
		word(0x90E8, 0x7F72, 0x8BA1, 0x5212), word(0x30EA, 0x30EA, 0x30FC, 0x30B9), word(0xBC30, 0xD3EC), word(0x0420, 0x0435, 0x043B, 0x0438, 0x0437),
		word(0x039F, 0x0394, 0x039F, 0x03A3), word(0x0646, 0x0634, 0x0631), word(0xFF27, 0xFF29, 0xFF21, 0xFF2E), word(0x0130, 0x0131, 0x017F, 0x212A, 0x00DF, 0x1E9E),
		word(0x1F468, 0x200D, 0x1F469, 0x200D, 0x1F467), word(0x1F680), word('e', 0x0301), word(0x00E9),
	}
	var bodies []string
	var root string
	for i := range 90 {
		var parts []string
		for range 1 + rng.Intn(9) {
			parts = append(parts, words[rng.Intn(len(words))])
		}
		body, in := strings.Join(parts, []string{" ", " ", "  ", "\n"}[rng.Intn(4)]), ""
		if i%3 == 2 {
			in = root
		}
		msg := f.say(conv, []string{"", "ada", "bo"}[i%3], in, body, time.Date(2026, 1, 1, 0, i, 0, 0, time.UTC))
		if in == "" {
			root = msg.ID
		}
		if i%11 == 10 {
			if err := f.rt.LocalClient().DeleteMessage(f.ctx, contract.DeleteMessageCmd{OpID: uuid.NewString(), Actor: msg.Sender, ConversationID: conv, MessageID: msg.ID}); err != nil {
				t.Fatal(err)
			}
		}
		f.say(other, "ada", "", body, time.Time{})
		bodies = append(bodies, body)
	}
	queries := slices.Clone(words)
	for range 600 {
		text := []rune(bodies[rng.Intn(len(bodies))])
		from := rng.Intn(len(text))
		q := string(text[from:min(len(text), from+1+rng.Intn(1+rng.Intn(60)))])
		queries = append(queries, []string{q, strings.ToUpper(q), strings.ToLower(q)}[rng.Intn(3)])
	}
	found := 0
	f.bothWays(func() {
		for _, q := range queries {
			if len(parseMessageSearchTerms(q)) == 0 {
				continue // nothing to see in it: blanks, or an invisible character
			}
			now := f.here(conv, q)
			for _, id := range f.before(conv, q) {
				if found++; !slices.Contains(now, id) {
					t.Fatalf("%q does not find %s any more", q, id)
				}
			}
		}
	})
	if found < 2000 {
		t.Fatalf("only %d results compared", found)
	}
}

func TestConversationSearchIsAboutThatConversation(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	conv, other, dm := f.channel("Here", "ada", "bo"), f.channel("Elsewhere", "ada", "bo"), f.dm("ada")
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	root := f.say(conv, "", "", "harbour plan", at)
	reply := f.say(conv, "ada", root.ID, "the harbour is open", at.Add(time.Minute))
	for i := range 3 {
		f.say(other, "bo", "", "harbour elsewhere", at.Add(time.Duration(i)*time.Hour))
	}
	f.say(dm, "ada", "", "harbour in private", at.Add(time.Hour))

	f.bothWays(func() {
		page := f.search(inside(conv, "harbour"))
		ids := []string{page.Items[0].EntryID, page.Items[1].EntryID}
		if !slices.Equal(ids, []string{reply.ID, root.ID}) || *page.Items[0].RootID != root.ID || *page.Total != (messageSearchTotal{2, true}) {
			t.Fatalf("%+v %+v", page.Items, page.Total)
		}
		// Bo writes elsewhere only, and is no choice here; a choice stays while
		// one is picked.
		for _, pick := range []string{"", "&sender_id=bot_ada", "&sender_id=bot_bo"} {
			page := f.search(inside(conv, "harbour") + pick)
			var names []string
			for _, sender := range page.Senders {
				names = append(names, fmt.Sprintf("%s %d", sender.ID, sender.Count))
			}
			if want := []string{"bot_ada 1", f.rt.LocalOwner().ID + " 1"}; !slices.Equal(names, want) || len(page.Conversations) != 1 {
				t.Fatalf("%s: senders %q, conversations %+v", pick, names, page.Conversations)
			}
			if want := map[string]int{"": 2, "&sender_id=bot_ada": 1, "&sender_id=bot_bo": 0}[pick]; page.Total.Count != want {
				t.Fatalf("%s: %d results, want %d", pick, page.Total.Count, want)
			}
		}
		if page := f.search(inside(conv, "harbour") + "&kind=thread"); page.Total.Count != 1 || page.Items[0].EntryID != reply.ID {
			t.Fatalf("threads: %+v", page.Items)
		}
		if got := f.here(dm, "harbour"); len(got) != 1 {
			t.Fatalf("in the DM: %v", got)
		}
	})
	if page := f.search(searchFor("harbour")); page.Scope != "" || page.Total.Count != 6 {
		t.Fatalf("everywhere: %q %+v", page.Scope, page.Total)
	}

	// Pages follow each other without a gap, and a cursor is good for the
	// search it came from only.
	for i := range 120 {
		f.say(conv, "ada", "", fmt.Sprintf("harbour log %d", i), at.Add(time.Duration(i)*time.Hour))
	}
	if got := f.here(conv, "harbour"); len(got) != 122 || len(slices.Compact(slices.Sorted(slices.Values(got)))) != 122 {
		t.Fatalf("%d results over all pages", len(got))
	}
	next := *f.search(inside(conv, "harbour")).NextCursor
	for _, params := range []string{
		searchFor("harbour") + "&conversation_id=" + conv + "&cursor=" + next, inside(other, "harbour") + "&cursor=" + next,
		searchFor("harbour") + "&scope=conversation", searchFor("harbour") + "&scope=x&conversation_id=" + conv,
	} {
		if rec := f.request("GET", "/api/im/search?"+params, ""); rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: %d %s", params, rec.Code, rec.Body.String())
		}
	}
}

// A conversation the index does not answer for is never "nothing found": the
// answer is 404, the same for every reason, and the panel asks the other route.
func TestConversationSearchSaysWhatItDoesNotCover(t *testing.T) {
	f := newSearchFixture(t, t.TempDir())
	private, err := f.rt.LocalClient().CreateConversation(f.ctx, contract.CreateConversationCmd{
		OpID: uuid.NewString(), Actor: botActor("ada"), CompanyID: DefaultLocalCompanyID, Kind: contract.Channel, Name: "Bots only",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.rt.LocalClient().SendMessage(f.ctx, contract.SendMessageCmd{ClientMsgID: uuid.NewString(), Actor: botActor("ada"), ConversationID: private.ID, Body: "secret between bots"}); err != nil {
		t.Fatal(err)
	}
	f.rt.markHostJoined(f.ctx, private.ID)
	archived, left := f.channel("Archived"), f.channel("Left", "ada")
	f.say(archived, "", "", "secret in archived", time.Time{})
	f.say(left, "", "", "secret in left", time.Time{})
	for conv, call := range map[string]string{archived: "archive", left: "leave"} {
		if rec := f.request("POST", "/api/im/conversations/"+conv+"/"+call, "{}"); rec.Code/100 != 2 {
			t.Fatalf("%s: %d %s", call, rec.Code, rec.Body.String())
		}
	}
	f.bothWays(func() {
		answers := map[string]bool{}
		for _, conv := range []string{private.ID, archived, left, "no-such-conversation"} {
			for _, q := range []string{"secret", ""} {
				rec := f.request("GET", "/api/im/search?"+inside(conv, q), "")
				if rec.Code != http.StatusNotFound || strings.Contains(rec.Body.String(), "secret") {
					t.Fatalf("%q in %s: %d %s", q, conv, rec.Code, rec.Body.String())
				}
				answers[rec.Body.String()] = true
			}
		}
		if len(answers) != 1 {
			t.Fatalf("the answers tell the conversations apart: %v", answers)
		}
	})
	// The other route finds what the owner wrote in an archived channel, and
	// nothing where they are no member.
	if got := f.before(archived, "secret"); len(got) != 1 {
		t.Fatalf("archived: %v", got)
	}
	if got := f.before(private.ID, "secret"); len(got) != 0 {
		t.Fatalf("between bots: %v", got)
	}
}

// While old history is being indexed, a conversation says "incomplete" only
// for as long as messages of its own are missing.
func TestConversationSearchCoverageIsItsOwn(t *testing.T) {
	dir := t.TempDir()
	var old, late string
	seedOlderHost(t, dir, func(ctx context.Context, client sdk.Client, owner contract.Actor) {
		channel := func(name string, n int) string {
			conv, err := client.CreateConversation(ctx, contract.CreateConversationCmd{OpID: uuid.NewString(), Actor: owner, CompanyID: DefaultLocalCompanyID, Kind: contract.Channel, Name: name})
			if err != nil {
				t.Fatal(err)
			}
			for i := range n {
				olderHostSend(t, ctx, client, owner, conv.ID, fmt.Sprintf("log entry %04d", i))
			}
			return conv.ID
		}
		old, late = channel("Old", 2*messageSearchBatchRows), channel("Late", 20)
	})
	f := newSearchFixture(t, dir)
	f.rt.markHostJoined(f.ctx, old)
	f.rt.markHostJoined(f.ctx, late)
	want := func(conv string, c messageSearchCoverage) {
		t.Helper()
		if got := f.search(inside(conv, "")).Coverage; got != c {
			t.Fatalf("coverage %+v, want %+v", got, c)
		}
	}
	want(late, messageSearchCoverage{State: "building", Pending: 20})
	// A time-limited batch can be as short as one row. Require newest-first
	// progress on every step, so even under load this takes at most 20 steps.
	for indexed := 0; indexed < 20; {
		if _, err := f.rt.messageSearch.step(f.ctx); err != nil {
			t.Fatal(err)
		}
		got := f.search(inside(late, "")).Coverage
		if got.Indexed <= indexed || got.Indexed > 20 {
			t.Fatalf("late channel after %d indexed: %+v", indexed, got)
		}
		indexed = got.Indexed
		if indexed < 20 {
			want(late, messageSearchCoverage{State: "building", Indexed: indexed, Pending: 20 - indexed})
			want(old, messageSearchCoverage{State: "building", Pending: 2 * messageSearchBatchRows})
		}
	}
	want(late, messageSearchCoverage{State: "ready", Complete: true, Indexed: 20})
	if got := f.here(late, "log entry"); len(got) != 20 {
		t.Fatalf("%d of 20 found", len(got))
	}
	c := f.search(inside(old, "")).Coverage
	if c.State != "building" || c.Complete || c.Pending == 0 || c.Indexed+c.Pending != 2*messageSearchBatchRows {
		t.Fatalf("coverage of the old channel: %+v", c)
	}
	f.index()
	want(old, messageSearchCoverage{State: "ready", Complete: true, Indexed: 2 * messageSearchBatchRows})
}
