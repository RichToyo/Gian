package sqlite_test

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestEnsureMemoryClaimsSchemaIdempotent(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path: filepath.Join(t.TempDir(), "claims-schema.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer func() { _ = db.Close() }()

	for i := 0; i < 2; i++ {
		if err := db.EnsureMemoryClaimsSchema(ctx); err != nil {
			t.Fatalf("EnsureMemoryClaimsSchema call %d failed: %v", i+1, err)
		}
	}

	for _, table := range []string{"pa_memory_claims", "pa_memory_claims_fts"} {
		var name string
		if err := db.Reader().QueryRowContext(ctx, `
			SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?
		`, table).Scan(&name); err != nil || name != table {
			t.Fatalf("expected table %q after EnsureMemoryClaimsSchema, got name=%q err=%v", table, name, err)
		}
	}
}
