package sqlite

import (
	"fmt"
	"io"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// Cold Host connections and session objects, not a flushed OS page cache.
func BenchmarkSQLiteColdStartupHydration_500Sessions(b *testing.B) {
	ctx := b.Context()
	opts := Options{Path: filepath.Join(b.TempDir(), "host.db"), LogWriter: io.Discard}
	seed, err := Open(ctx, opts)
	if err != nil {
		b.Fatal(err)
	}
	for i := range 500 {
		name := fmt.Sprintf("Build session %03d", i)
		if _, err := seed.Sessions().Create(ctx, storage.Session{ID: fmt.Sprintf("session-%03d", i), Executor: "codex", Name: &name}); err != nil {
			seed.Close()
			b.Fatal(err)
		}
	}
	if err := seed.Close(); err != nil {
		b.Fatal(err)
	}
	for b.Loop() {
		db, err := Open(ctx, opts)
		if err != nil {
			b.Fatal(err)
		}
		sessions, err := db.Sessions().List(ctx, storage.SessionArchiveActive)
		closeErr := db.Close()
		if err != nil || closeErr != nil || len(sessions) != 500 {
			b.Fatalf("hydrated %d sessions: list=%v close=%v", len(sessions), err, closeErr)
		}
	}
}
