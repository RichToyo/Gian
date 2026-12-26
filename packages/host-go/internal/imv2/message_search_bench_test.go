package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

// The figures for a long history: GIAN_SEARCH_BENCH=100000 go test -tags
// sqlite_fts5 -run MessageSearchAtScale -v ./internal/imv2/
func TestMessageSearchAtScale(t *testing.T) {
	var messages int
	if _, err := fmt.Sscan(os.Getenv("GIAN_SEARCH_BENCH"), &messages); err != nil || messages < 1000 {
		t.Skip("set GIAN_SEARCH_BENCH to a number of messages")
	}
	const channels, senders = 60, 12
	rng := rand.New(rand.NewSource(7))
	ctx := context.Background()

	// Made-up words, a few of them very common, and one message in eight in a
	// script without spaces.
	syllables := strings.Fields("ba con de er fi ga hu in jo ka lu men no or pre qua ri sta tion un ver wil xe yo zen th sh")
	vocabulary := []string{"the", "and", "for"}
	for len(vocabulary) < 12000 {
		word := ""
		for range 2 + rng.Intn(3) {
			word += syllables[rng.Intn(len(syllables))]
		}
		vocabulary = append(vocabulary, word)
	}
	pick := rand.NewZipf(rng, 1.15, 5, uint64(len(vocabulary)-1))
	han := func(n int) string {
		out := make([]rune, n)
		for i := range out {
			out[i] = rune(0x4E00 + int(rng.ExpFloat64()*350)%3000)
		}
		return string(out)
	}
	text := func(i int) string {
		if i%8 == 0 {
			return han(6 + rng.Intn(60))
		}
		words := make([]string, 3+rng.Intn(38))
		for w := range words {
			words[w] = vocabulary[pick.Uint64()]
		}
		if i%20000 == 11 {
			words[1] = "zephyrquartz"
		}
		return strings.Join(words, " ")
	}

	seed := t.TempDir()
	convs := make([]string, channels)
	seedOlderHost(t, seed, func(ctx context.Context, client sdk.Client, owner contract.Actor) {
		for i := range convs {
			conv, err := client.CreateConversation(ctx, contract.CreateConversationCmd{OpID: uuid.NewString(), Actor: owner, CompanyID: DefaultLocalCompanyID, Kind: contract.Channel, Name: fmt.Sprintf("channel-%d", i)})
			if err != nil {
				t.Fatal(err)
			}
			convs[i] = conv.ID
		}
	})
	// Written straight into the table, in the SDK's own format, to save time.
	db, err := sql.Open("sqlite3", filepath.Join(seed, "im-v2.db"))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	var first int64
	if err := tx.QueryRow(`SELECT seq + 1 FROM counter`).Scan(&first); err != nil {
		t.Fatal(err)
	}
	at := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	textBytes := 0
	var han2, han3 string
	for i := range messages {
		at = at.Add(time.Duration(rng.Intn(600)) * time.Second)
		msg := contract.Message{ID: uuid.NewString(), ClientMsgID: uuid.NewString(), ConversationID: convs[rng.Intn(channels)],
			Sender: contract.Actor{Kind: contract.Bot, ID: fmt.Sprintf("bot_%d", rng.Intn(senders))}, Body: text(i), Seq: first + int64(i), CreatedAt: at}
		textBytes += len(msg.Body)
		if i%8 == 0 && i > messages/2 && han2 == "" {
			han2, han3 = string([]rune(msg.Body)[1:3]), string([]rune(msg.Body)[2:5])
		}
		raw, _ := json.Marshal(msg)
		if _, err := tx.Exec(`INSERT INTO messages VALUES(?,?,?,?,?,NULL,0,?)`, msg.ID, msg.ConversationID, msg.Sender.ID, msg.ClientMsgID, msg.Seq, raw); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := tx.Exec(`UPDATE counter SET seq = ?`, first+int64(messages)); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	copyOf := func() string {
		dir := t.TempDir()
		in, err := os.Open(filepath.Join(seed, "im-v2.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = in.Close() }()
		out, err := os.Create(filepath.Join(dir, "im-v2.db"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.Copy(out, in); err != nil {
			t.Fatal(err)
		}
		if err := out.Close(); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	size := func(dir string) int64 {
		info, err := os.Stat(filepath.Join(dir, "im-v2.db"))
		if err != nil {
			t.Fatal(err)
		}
		return info.Size()
	}
	spread := func(times []time.Duration) string {
		slices.Sort(times)
		return fmt.Sprintf("p50 %7.2f ms   p95 %7.2f ms   max %7.2f ms", ms(times[len(times)/2]), ms(times[len(times)*95/100]), ms(times[len(times)-1]))
	}
	sends := func(f *searchFixture) string {
		times := make([]time.Duration, 0, 600)
		for i := range 600 {
			body := text(i)
			started := time.Now()
			f.say(convs[i%channels], "", "", body, time.Time{})
			times = append(times, time.Since(started))
			time.Sleep(time.Millisecond)
		}
		return spread(times)
	}

	alone := copyOf()
	started := time.Now()
	index, err := openMessageSearchIndex(ctx, filepath.Join(alone, "im-v2.db"), &clockedLocalStore{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%d messages, %.1f MB of text, database %.1f MB; added to start-up: %.1f ms", messages, mb(int64(textBytes)), mb(size(alone)), ms(time.Since(started)))
	_ = index.Close()

	base := copyOf()
	before := size(base)
	f := newSearchFixture(t, base)

	without := newSearchFixture(t, copyOf())
	for _, name := range []string{"host_search_insert", "host_search_update", "host_search_delete"} {
		if _, err := without.rt.messageSearch.write.Exec("DROP TRIGGER " + name); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("send, without the index:         %s", sends(without))

	loop, stop := context.WithCancel(ctx)
	ended := make(chan struct{})
	started = time.Now()
	go func() { f.rt.messageSearch.run(loop); close(ended) }()
	defer func() { stop(); <-ended }()
	t.Logf("send, while history is indexed:  %s", sends(f))
	if c := f.search("").Coverage; c.Complete {
		t.Log("(the history was indexed before the sends ended)")
	}
	for !f.search("").Coverage.Complete {
		if time.Since(started) > 5*time.Minute {
			t.Fatal("the history is not indexed")
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Logf("history indexed in the background in %.1f s", time.Since(started).Seconds())
	t.Logf("send, with the finished index:   %s", sends(f))
	t.Logf("index size: %.1f MB (database %.1f MB)", mb(size(base)-before), mb(size(base)))

	for _, id := range convs {
		f.rt.markHostJoined(ctx, id)
	}
	word := vocabulary[900]
	deep := f.search("limit=50&q=" + vocabulary[40])
	for range 15 {
		if deep.NextCursor != nil {
			deep = f.search("limit=50&q=" + vocabulary[40] + "&cursor=" + *deep.NextCursor)
		}
	}
	cursor := ""
	if deep.NextCursor != nil {
		cursor = *deep.NextCursor
	}
	var all []time.Duration
	for _, q := range []struct{ name, params string }{
		{"very common word", "q=the"},
		{"common word", "q=" + vocabulary[40]},
		{"ordinary word", "q=" + word},
		{"rare word", "q=zephyrquartz"},
		{"no match", "q=nothinglikethis"},
		{"typing a word", "q=" + word[:3]},
		{"three words", "q=" + url.QueryEscape("the "+vocabulary[12]+" "+vocabulary[60])},
		{"phrase", "q=" + url.QueryEscape(`"the `+vocabulary[4]+`"`)},
		{"one channel", "q=the&conversation_id=" + convs[3]},
		{"one sender", "q=" + vocabulary[40] + "&sender_id=bot_3"},
		{"threads only, none", "q=the&kind=thread"},
		{"page 17", "limit=50&q=" + vocabulary[40] + "&cursor=" + cursor},
		{"1 character", "q=q"},
		{"2 characters", "q=th"},
		{"2 characters, no match", "q=0z"},
		{"2 characters, no spaces", "q=" + url.QueryEscape(han2)},
		{"3 characters, no spaces", "q=" + url.QueryEscape(han3)},
		{"256 characters", "q=" + url.QueryEscape(strings.Repeat("the and for ", 21))},
	} {
		times := make([]time.Duration, 0, 60)
		var page messageSearchResponse
		for range 60 {
			started := time.Now()
			page = f.search(q.params)
			times = append(times, time.Since(started))
		}
		all = append(all, times...)
		total := "-"
		if page.Total != nil {
			total = fmt.Sprint(page.Total.Count)
			if !page.Total.Complete {
				total += "+"
			}
		}
		t.Logf("%-26s %6s found   %s", q.name, total, spread(times))
	}
	t.Logf("%-26s %6s         %s", "all searches", "", spread(all))
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }
func mb(n int64) float64         { return float64(n) / (1 << 20) }
