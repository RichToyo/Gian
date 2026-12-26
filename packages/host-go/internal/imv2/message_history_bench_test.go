package imv2

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func seedHistory(t *testing.T, messages int, mentions bool) (*historyFixture, string, []string) {
	f := newHistoryFixture(t)
	conv := f.channel("build", "ada", "bo")
	start := f.say(conv, "", "", "the first message", time.Date(2025, 1, 1, 9, 0, 0, 0, time.UTC))

	// Written straight into the table, in the SDK's own format, to save time:
	// one message in ten is a reply in one of the last threads.
	db, err := sql.Open("sqlite3", filepath.Join(f.dir, "im-v2.db"))
	if err != nil {
		t.Fatal(err)
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	put, err := tx.Prepare(`INSERT INTO messages VALUES(?,?,?,?,?,NULLIF(?,''),?,?)`)
	if err != nil {
		t.Fatal(err)
	}
	roots := []string{start.ID}
	senders := []contract.Actor{f.rt.LocalOwner(), botActor("ada"), botActor("bo")}
	for i := 1; i < messages; i++ {
		m := contract.Message{ID: fmt.Sprintf("m-%08d", i), ClientMsgID: uuid.NewString(), ConversationID: conv, Sender: senders[i%3], Seq: start.Seq + int64(i),
			Body: "The nightly run passed on all three runners, and the numbers are in the shared folder now.", CreatedAt: start.CreatedAt.Add(time.Duration(i) * time.Minute)}
		if i%10 == 7 {
			m.RootID, m.AlsoSend = roots[max(0, len(roots)-1-i%3)], i%200 == 197
		} else if i%40 == 0 {
			roots = append(roots, m.ID)
		}
		if mentions && (i%2000 == 1 || i%2000 == 7) {
			m.Body = "@Pat " + m.Body
			m.Sender = senders[1]
		}
		raw, _ := json.Marshal(m)
		if _, err := put.Exec(m.ID, conv, m.Sender.ID, m.ClientMsgID, m.Seq, m.RootID, m.AlsoSend, raw); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := tx.Exec(`UPDATE counter SET seq = seq + ?`, messages); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()
	return f, conv, roots
}

// GIAN_HISTORY_BENCH=84000 go test -tags sqlite_fts5 -run HomeAtScale -v ./internal/imv2
func TestHomeAtScale(t *testing.T) {
	if os.Getenv("GIAN_HISTORY_BENCH") != "84000" {
		t.Skip("set GIAN_HISTORY_BENCH=84000")
	}
	f, conv, _ := seedHistory(t, 84000, true)
	started := time.Now()
	f.index()
	t.Logf("index build %.2f ms", ms(time.Since(started)))
	// Keep the same directory and timeline reader. Change only the global
	// search used to include thread replies, on exactly the same data.
	for _, indexed := range []bool{false, true} {
		f.rt.localClockStore.history.Store(nil)
		if indexed {
			f.rt.localClockStore.history.Store(f.parts)
		}
		f.parts.forget(conv)
		times := make([]time.Duration, 11)
		for i := range times {
			started := time.Now()
			items, err := f.rt.buildHomeItems(f.ctx)
			times[i] = time.Since(started)
			replies := 0
			for _, item := range items {
				if item.Message.RootID != nil {
					replies++
				}
			}
			if err != nil || len(items) != 84 || replies != 42 {
				t.Fatalf("Home returned %d items including %d replies, want 84 and 42: %v", len(items), replies, err)
			}
		}
		first := times[0]
		slices.Sort(times)
		t.Logf("84000 messages, 84 mentions, indexed search=%t: first %.2f ms, median %.2f ms", indexed, ms(first), ms(times[len(times)/2]))
	}
}

// The figures for a long conversation: GIAN_HISTORY_BENCH=84000 go test -tags
// sqlite_fts5 -run HistoryAtScale -v ./internal/imv2/
func TestHistoryAtScale(t *testing.T) {
	var messages int
	if _, err := fmt.Sscan(os.Getenv("GIAN_HISTORY_BENCH"), &messages); err != nil || messages < 500 {
		t.Skip("set GIAN_HISTORY_BENCH to a number of messages")
	}
	f, conv, roots := seedHistory(t, messages, false)
	size := func() int64 {
		info, err := os.Stat(filepath.Join(f.dir, "im-v2.db"))
		if err != nil {
			t.Fatal(err)
		}
		return info.Size()
	}
	before, started := size(), time.Now()
	f.index()
	t.Logf("%d messages, database %.1f MB; the index took %.1f ms once and %.1f MB", messages, mb(before), ms(time.Since(started)), mb(size()-before))

	middle, root := fmt.Sprintf("m-%08d", messages/2/10*10), roots[len(roots)-2]
	reads := []struct {
		name string
		run  func() error
	}{
		{"newest page", func() error { _, err := f.bridge.GetHistory(f.ctx, conv, "", 50); return err }},
		{"older page", func() error { _, err := f.bridge.GetHistory(f.ctx, conv, middle, 50); return err }},
		{"around a message", func() error { _, err := f.bridge.GetHistoryAround(f.ctx, conv, middle, 50); return err }},
		{"thread", func() error { _, err := f.bridge.GetThread(f.ctx, conv, root, "", 50); return err }},
		{"followed threads", func() error { _, err := f.bridge.ListFollowedThreads(f.ctx); return err }},
		{"sidebar", func() error { _, err := f.bridge.ListDirectoryItems(f.ctx, 100); return err }},
		{"home", func() error { _, err := f.rt.buildHomeItems(f.ctx); return err }},
		{"assistant, newest", func() error {
			_, err := f.driver.ReadChannel(f.ctx, pa.ChannelReadRequest{BotID: "ada", ChannelID: conv, Limit: 50})
			return err
		}},
		{"assistant, thread", func() error {
			_, err := f.driver.ReadChannel(f.ctx, pa.ChannelReadRequest{BotID: "ada", ChannelID: conv, RootID: root})
			return err
		}},
		{"search route here", func() error {
			f.request(http.MethodGet, "/api/im/conversations/"+conv+"/search?q=nowhere", "")
			return nil
		}},
	}
	for _, whole := range []bool{true, false} {
		f.usePartReads(!whole)
		for _, read := range reads {
			times := make([]time.Duration, 5)
			for i := range times {
				started := time.Now()
				if err := read.run(); err != nil {
					t.Fatal(err)
				}
				times[i] = time.Since(started)
			}
			first := times[0]
			slices.Sort(times)
			t.Logf("whole=%-5v %-18s first %8.2f ms   median %8.2f ms", whole, read.name, ms(first), ms(times[2]))
		}
		// Sends while somebody opens the conversation again and again.
		var stop atomic.Bool
		done := make(chan struct{})
		go func() {
			defer close(done)
			for !stop.Load() {
				_ = reads[0].run()
				time.Sleep(20 * time.Millisecond)
			}
		}()
		var sends []time.Duration
		for i := range 25 {
			started := time.Now()
			f.say(conv, "ada", "", fmt.Sprintf("sent %d", i), time.Time{})
			sends = append(sends, time.Since(started))
			time.Sleep(7 * time.Millisecond)
		}
		stop.Store(true)
		<-done
		slices.Sort(sends)
		t.Logf("whole=%-5v a send while it is opened: median %.1f ms, longest %.1f ms", whole, ms(sends[len(sends)/2]), ms(sends[len(sends)-1]))
	}
}
