package search

import (
	"context"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestFindPartialPageReleasesOnlyReader(t *testing.T) {
	db := openSearchTestDB(t)
	db.Reader().SetMaxOpenConns(1)
	ctx := t.Context()
	sess, err := db.Sessions().Create(ctx, storage.Session{ID: "budget", Executor: "claude", Name: strPtr("Budget")})
	if err != nil {
		t.Fatal(err)
	}
	svc := NewService(db)
	svc.SetScanBudget(1)
	if _, err := svc.ReindexAll(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.UpsertDocument(ctx, storage.SearchDocument{
		DocumentID: "msg:budget", SessionID: sess.ID, Kind: "message", Body: "needle needle",
	}); err != nil {
		t.Fatal(err)
	}

	// Truncation breaks out of the row loop without exhausting the cursor.
	limited, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	page, err := svc.FindInSession(limited, sess.ID, "needle", 1, "")
	if err != nil {
		t.Fatalf("partial page with one reader: %v", err)
	}
	if page.Coverage.State != "partial" || page.NextCursor == nil || len(page.Matches) != 1 {
		t.Fatalf("expected a partial page with a continuation: %+v", page)
	}
}
