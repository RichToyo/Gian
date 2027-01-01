package pamemory

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// Forgetting erases the words for good: not only from the rows, but from the
// index, from freed pages and from the write-ahead log too.
func TestForgottenWordsLeaveTheDatabaseFiles(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "claims.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: path})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	store := NewStore(db)
	found := func() (n int) {
		for _, name := range []string{path, path + "-wal"} {
			raw, err := os.ReadFile(name)
			if err != nil && !os.IsNotExist(err) {
				t.Fatalf("read %s: %v", filepath.Base(name), err)
			}
			n += bytes.Count(bytes.ToLower(raw), []byte("zanzibar"))
		}
		return n
	}
	first, err := store.RecordClaim(ctx, RecordClaimInput{BotID: "bot_a", Subject: "Zanzibar", Kind: KindFact, Content: "The Zanzibar trip starts on Monday."})
	if err != nil {
		t.Fatalf("record: %v", err)
	}
	second, err := store.RecordClaim(ctx, RecordClaimInput{BotID: "bot_a", Subject: "Zanzibar", Kind: KindFact, Content: "The Zanzibar trip starts on Tuesday.", SupersedesClaimID: first.Claim.ID})
	if err != nil {
		t.Fatalf("correct: %v", err)
	}
	if found() == 0 {
		t.Fatal("the words were never written, so this test proves nothing")
	}
	if _, err := store.ForgetClaimChain(ctx, ForgetClaimInput{BotID: "bot_a", ClaimID: second.Claim.ID}); err != nil {
		t.Fatalf("forget: %v", err)
	}
	if n := found(); n != 0 {
		t.Fatalf("the forgotten words still stand %d times in the database files", n)
	}
}
