package search

import (
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// Rank 10,000 matches with BM25 and render the first page at the API limit.
func BenchmarkSearchRankingAndSnippet_10kHits(b *testing.B) {
	ctx := b.Context()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(b.TempDir(), "search.db"), LogWriter: io.Discard})
	if err != nil {
		b.Fatal(err)
	}
	defer db.Close()
	svc := NewService(db)
	// Finish initial backfill before seeding, or the first search rebuilds the index.
	if _, err := svc.ReindexAll(ctx); err != nil {
		b.Fatal(err)
	}
	tx, err := db.Writer().BeginTx(ctx, nil)
	if err != nil {
		b.Fatal(err)
	}
	defer tx.Rollback()
	insert, err := tx.Prepare(`INSERT INTO search_documents
		(document_id, kind, title, body, normalized, text_revision, updated_at)
		VALUES (?, 'message', 'Build report', ?, ?, '1', '2026-01-01')`)
	if err != nil {
		b.Fatal(err)
	}
	defer insert.Close()
	for i := range 10000 {
		body := fmt.Sprintf("Build %d: ", i) + strings.Repeat("The runner completed its checks. ", i%9) + strings.Repeat("Deployment ready. ", 1+i%3)
		if _, err := insert.Exec(fmt.Sprintf("message:%d", i), body, normalizeText("Build report "+body)); err != nil {
			b.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	var hits int
	if err := db.Reader().QueryRowContext(ctx, "SELECT count(*) FROM search_fts WHERE search_fts MATCH 'deployment'").Scan(&hits); err != nil || hits != 10000 {
		b.Fatalf("expected 10000 indexed matches, got %d: %v", hits, err)
	}
	for b.Loop() {
		page, err := svc.Search(ctx, QueryInput{Query: "deployment", Limit: 50})
		if err != nil || page.Strategy != "trigram" || len(page.Results) != 50 || page.NextCursor == nil || len(page.Results[0].Ranges) == 0 {
			b.Fatalf("expected a ranked FTS5 page with highlights, got %d results via %q: %v", len(page.Results), page.Strategy, err)
		}
	}
}
