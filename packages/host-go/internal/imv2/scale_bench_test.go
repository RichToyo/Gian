package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// Run with -tags sqlite_fts5,gian_test_keychain. No background indexer:
// each workload decides which indexes to finish before starting b.Loop.
func scaleChannels(b *testing.B, n int) (*Runtime, []string) {
	b.Helper()
	rt, err := NewRuntime(b.Context(), Options{DataDir: b.TempDir(), LocalHostID: "search-host"})
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() {
		if err := rt.Close(context.Background()); err != nil {
			b.Error(err)
		}
	})
	rt.RegisterLocalBot(LocalBot{ID: "ada", MemberID: "bot_ada", Handle: "ada", DisplayName: "Ada"})
	ids := make([]string, n)
	for i := range ids {
		conv, _, err := rt.CreateLocalChannel(b.Context(), fmt.Sprintf("build-%03d", i), "", []string{"bot_ada"}, true)
		if err != nil {
			b.Fatal(err)
		}
		ids[i] = conv.ID
	}
	return rt, ids
}

// Bulk-load the SDK wire format in one transaction. The single-channel
// fixture has 5,000 replies to the first post; the sidebar has 100 posts
// per channel. Both have 500 searchable deployment reports.
func seedScaleHistory(b *testing.B, rt *Runtime, ids []string) {
	b.Helper()
	if rt.history == nil {
		b.Fatal("missing local history")
	}
	db, err := sql.Open("sqlite3", rt.history.path)
	if err != nil {
		b.Fatal(err)
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		b.Fatal(err)
	}
	defer tx.Rollback()
	var seq int64
	if err := tx.QueryRow("SELECT seq FROM counter").Scan(&seq); err != nil {
		b.Fatal(err)
	}
	put, err := tx.Prepare(`INSERT INTO messages VALUES(?,?,?,?,?,NULLIF(?,''),0,?)`)
	if err != nil {
		b.Fatal(err)
	}
	defer put.Close()
	at := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := range 50000 {
		seq++
		m := contract.Message{
			ID: fmt.Sprintf("post-%05d", i), ClientMsgID: uuid.NewString(),
			ConversationID: ids[i%len(ids)], Seq: seq, Sender: botActor("ada"),
			CreatedAt: at.Add(time.Duration(i) * time.Minute),
			Body:      "The nightly checks passed on all runners.",
		}
		if len(ids) == 1 && i%10 == 5 {
			m.RootID = "post-00000"
		}
		if i%100 == 7 {
			m.Body = "The deployment report is ready for review."
		}
		raw, err := json.Marshal(m)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := put.Exec(m.ID, m.ConversationID, m.Sender.ID, m.ClientMsgID, seq, m.RootID, raw); err != nil {
			b.Fatal(err)
		}
	}
	if _, err := tx.Exec("UPDATE counter SET seq=?", seq); err != nil {
		b.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	if err := rt.history.buildIndex(b.Context()); err != nil {
		b.Fatal(err)
	}
}

func BenchmarkIMv2ListConversations_500Channels(b *testing.B) {
	rt, ids := scaleChannels(b, 500)
	client := rt.LocalClient()
	for b.Loop() {
		convs, err := client.ListConversations(b.Context(), DefaultLocalCompanyID)
		if err != nil || len(convs) != len(ids) {
			b.Fatalf("listed %d conversations: %v", len(convs), err)
		}
	}
}

func BenchmarkIMv2ReadThreadPagination_50kMessages(b *testing.B) {
	rt, ids := scaleChannels(b, 1)
	seedScaleHistory(b, rt, ids)
	bridge := rt.NewPABridge()
	read := func(cursor string) string {
		page, err := bridge.GetThread(b.Context(), ids[0], "post-00000", cursor, 50)
		items, _ := page["items"].([]map[string]any)
		next, _ := page["nextCursor"].(string)
		if err != nil || len(items) != 50 || next == "" || next == cursor {
			b.Fatalf("invalid thread page at %q: %v", cursor, err)
		}
		return next
	}
	cursor := read("")
	for b.Loop() {
		read(cursor)
	}
}

func BenchmarkIMv2UnreadCounts_500Channels_50kMessages(b *testing.B) {
	rt, ids := scaleChannels(b, 500)
	seedScaleHistory(b, rt, ids)
	owner := rt.LocalOwner().ID
	var after int64
	for b.Loop() {
		// Alternate between two cursor positions before the first post so
		// every iteration counts all messages instead of timing a cache hit.
		after = 1 - after
		total := 0
		for _, id := range ids {
			count, err := rt.history.unread(b.Context(), id, after, owner)
			if err != nil {
				b.Fatal(err)
			}
			total += count
		}
		if total != 50000 {
			b.Fatalf("got %d unread posts", total)
		}
	}
}

func BenchmarkIMv2FTS5Search_50kMessages(b *testing.B) {
	rt, ids := scaleChannels(b, 1)
	seedScaleHistory(b, rt, ids)
	index := rt.messageSearch
	if index == nil {
		b.Fatal("requires -tags sqlite_fts5")
	}
	for {
		more, err := index.step(b.Context())
		if err != nil {
			b.Fatal(err)
		}
		if !more {
			break
		}
	}
	owner := rt.LocalOwner().ID
	for b.Loop() {
		page, err := index.search(b.Context(), owner, rt.IsHostJoined, []string{"deployment"}, messageSearchFilter{}, nil, 50)
		if err != nil || !page.coverage.Complete || len(page.messages) != 50 || page.total != 500 {
			b.Fatalf("expected 500 indexed hits, got %d: %v", page.total, err)
		}
	}
}

func BenchmarkIMv2AppendMessageAndReadCursor(b *testing.B) {
	rt, ids := scaleChannels(b, 1)
	ctx, owner, client := b.Context(), rt.LocalOwner(), rt.LocalClient()
	for b.Loop() {
		msg, err := rt.SendLocalMessageAt(ctx, contract.SendMessageCmd{
			ClientMsgID: uuid.NewString(), Actor: owner, ConversationID: ids[0], Body: "The build passed.",
		}, time.Time{})
		if err != nil {
			b.Fatal(err)
		}
		if err := client.MarkRead(ctx, contract.MarkReadCmd{OpID: uuid.NewString(), Actor: owner, ConversationID: ids[0], Seq: msg.Seq}); err != nil {
			b.Fatal(err)
		}
		cur, err := client.GetReadCursor(ctx, ids[0], owner.ID)
		if err != nil || cur.Seq != msg.Seq {
			b.Fatalf("read cursor %d, want %d: %v", cur.Seq, msg.Seq, err)
		}
	}
}
