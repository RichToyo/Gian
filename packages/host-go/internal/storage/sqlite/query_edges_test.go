package sqlite_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestInboxSnapshotValidatesOnlyRequestedPage(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()
	for _, id := range []string{"a", "b"} {
		item := storage.InboxItemPublic{
			ID: id, SourceKind: "session.approval", Unread: true, Title: "Approval",
			UpdatedAt: "2026-10-01T00:00:00Z",
			Target:    json.RawMessage(`{"type":"session","session_id":"s1","turn":1,"interaction_id":"i1"}`),
			Display:   json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
			Actions:   []string{"approve", "reject"},
		}
		if err := db.Inbox().Upsert(ctx, item); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Writer().ExecContext(ctx, "UPDATE inbox_items SET target_json = '{}' WHERE id = 'b'"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Inbox().Snapshot(ctx, 2); !errors.Is(err, storage.ErrInvalid) {
		t.Fatalf("expected in-page corruption to fail, got %v", err)
	}
	page, err := db.Inbox().Snapshot(ctx, 1)
	if err != nil || !page.Truncated || page.PendingCount != 2 || len(page.Items) != 1 || page.Items[0].ID != "a" {
		t.Fatalf("valid first page blocked by off-page row: %+v err=%v", page, err)
	}
}

func TestSearchRejectsEmbeddedNUL(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()
	if err := db.Search().Upsert(ctx, storage.SearchDocument{DocumentID: "doc", Kind: "message", Body: "unrelated"}); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{"\x00", "abc\x00def"} {
		hits, _, err := db.Search().Query(ctx, storage.SearchQuery{Query: query, Kinds: []string{}})
		if !errors.Is(err, storage.ErrInvalid) || len(hits) != 0 {
			t.Errorf("query %q: expected invalid input, got hits=%v err=%v", query, hits, err)
		}
	}
}
