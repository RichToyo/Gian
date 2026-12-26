package sqlite

import (
	"context"
	"path/filepath"
	"testing"
)

// Running it again is harmless, and it needs nothing from other new migrations: they may arrive
// earlier or later.
func TestMigration0011RunsAgain(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "gian-v2.db")
	applied := func(db *DB) (n int) {
		if err := db.Reader().QueryRow(`SELECT COUNT(*) FROM host_schema_migrations WHERE filename LIKE '0011%'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	db, err := Open(ctx, Options{Path: path})
	if err != nil {
		t.Fatal(err)
	}
	if applied(db) != 1 {
		t.Fatal("0011 did not run")
	}
	for _, stmt := range []string{
		`INSERT INTO workspaces (id, name, path) VALUES ('w', 'W', '/tmp/w')`,
		`INSERT INTO sessions (id, workspace_id, executor) VALUES ('s', 'w', 'codex')`,
		`INSERT INTO queue_entries (id, session_id, position, text) VALUES ('q', 's', 1, 'waiting')`,
		`INSERT INTO queue_entry_holds (queue_id, session_id, reason) VALUES ('q', 's', 'old')`,
		`DELETE FROM host_schema_migrations WHERE filename LIKE '0011%'`,
	} {
		if _, err := db.Writer().Exec(stmt); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
	_ = db.Close()
	if db, err = Open(ctx, Options{Path: path}); err != nil {
		t.Fatalf("running it again: %v", err)
	}
	defer db.Close()
	if applied(db) != 1 {
		t.Fatal("0011 was not recorded")
	}
	// An older version removes the message without knowing that it was set aside.
	if _, err := db.Writer().Exec(`DELETE FROM queue_entries WHERE id = 'q'`); err != nil {
		t.Fatal(err)
	}
	var holds int
	if err := db.Reader().QueryRow(`SELECT COUNT(*) FROM queue_entry_holds`).Scan(&holds); err != nil || holds != 0 {
		t.Fatalf("holds=%d err=%v", holds, err)
	}
}
