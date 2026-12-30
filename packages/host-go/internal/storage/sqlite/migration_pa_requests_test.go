package sqlite

import (
	"context"
	"database/sql"
	"io"
	"path/filepath"
	"testing"
	"testing/fstest"
)

// The migration only adds. It finds the data of an older version as it left them, and it may run
// again on its own tables, which is what a new number would do.
func TestMigrationPARequestsOnlyAdds(t *testing.T) {
	const name = `filename = '0017_pa_requests.sql'`
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "gian-v2.db")
	var db *DB
	open := func() {
		t.Helper()
		if db != nil {
			_ = db.Close()
		}
		var err error
		if db, err = Open(ctx, Options{Path: path}); err != nil {
			t.Fatal(err)
		}
	}
	exec := func(stmts ...string) {
		t.Helper()
		for _, stmt := range stmts {
			if _, err := db.Writer().Exec(stmt); err != nil {
				t.Fatalf("%s: %v", stmt, err)
			}
		}
	}
	count := func(query string) (n int) {
		t.Helper()
		if err := db.Reader().QueryRow(query).Scan(&n); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
		return n
	}
	schema := `SELECT COUNT(*) FROM sqlite_master WHERE name NOT LIKE '%pa_requests%' AND name NOT LIKE '%pa_front%'`

	open()
	defer func() { _ = db.Close() }()
	if count(`SELECT COUNT(*) FROM host_schema_migrations WHERE `+name) != 1 {
		t.Fatal("it did not run")
	}
	others := count(schema)
	// The data of an older version.
	exec(`DROP TABLE pa_requests`, `DROP TABLE pa_front`, `DELETE FROM host_schema_migrations WHERE `+name,
		`INSERT INTO workspaces (id, name, path) VALUES ('w', 'W', '/tmp/w')`,
		`INSERT INTO sessions (id, workspace_id, executor) VALUES ('s', 'w', 'codex')`,
		`INSERT INTO pa_bots (id, name, session_id) VALUES ('b', 'Assistant', 's')`)
	for _, state := range []string{"open", "accepted", "done", "failed", "missed"} {
		exec(`INSERT INTO im_wakes (message_key, bot_id, message_id, conversation_id, state, sent_at, created_at, updated_at)
			VALUES ('` + state + `', 'b', '` + state + `', 'c', '` + state + `', 'x', 'x', 'x')`)
	}
	open()
	if count(`SELECT COUNT(*) FROM im_wakes WHERE state = message_key AND updated_at = 'x'`) != 5 {
		t.Fatal("it changed the rows of the older version")
	}
	if count(schema) != others || count(`SELECT COUNT(*) FROM pa_requests`)+count(`SELECT COUNT(*) FROM pa_front`) != 0 {
		t.Fatal("it changed something else")
	}
	exec(`INSERT INTO pa_requests (id, bot_id, conversation_id, message_id, message_key, sender, state, created_at, active_since, updated_at)
			VALUES ('r', 'b', 'c', 'm', 'm', 'owner', 'received', 'x', 'x', 'x')`,
		`INSERT INTO pa_front (bot_id, updated_at) VALUES ('b', 'x')`,
		`DELETE FROM host_schema_migrations WHERE `+name)
	open()
	if count(`SELECT COUNT(*) FROM pa_requests WHERE state = 'received' AND ack_state = 'skipped' AND answer_owner = 's2'`) != 1 ||
		count(`SELECT COUNT(*) FROM pa_front WHERE mode = 'off'`) != 1 {
		t.Fatal("running it again lost something")
	}
	if _, err := db.Writer().Exec(`INSERT INTO pa_requests (id, bot_id, conversation_id, message_id, message_key, sender, state, created_at, active_since, updated_at)
		VALUES ('r2', 'b', 'c', 'm', 'other', 'owner', 'received', 'x', 'x', 'x')`); err == nil {
		t.Fatal("two requests for one message and assistant")
	}
	exec(`DELETE FROM pa_bots WHERE id = 'b'`)
	if count(`SELECT COUNT(*) FROM pa_requests`)+count(`SELECT COUNT(*) FROM pa_front`) != 0 {
		t.Fatal("the rows of a removed assistant stay")
	}
}

func TestUpgrade0016To0017(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "gian-v2.db")
	// Build an actual pre-request database without ever installing 0017.
	source := fstest.MapFS{}
	entries, err := migrationsFS.ReadDir("migrations")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() > "0016_pa_tool_calls.sql" {
			continue
		}
		name := "migrations/" + entry.Name()
		data, err := migrationsFS.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		source[name] = &fstest.MapFile{Data: data}
	}
	old, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := ensureOwnershipMarker(ctx, old); err != nil {
		t.Fatal(err)
	}
	if err := runMigrations(ctx, old, io.Discard, source); err != nil {
		t.Fatal(err)
	}
	if _, err := old.Exec(`INSERT INTO pa_tool_calls(tool, method, turn_key, outcome, auto_idempotency, latency_ms, started_at_ns)
		VALUES ('im_read', 'im.read', 'existing', 'success', 0, 12, 100)`); err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		db, err := Open(ctx, Options{Path: path})
		if err != nil {
			t.Fatal(err)
		}
		var ok bool
		err = db.Reader().QueryRow(`SELECT
			(SELECT COUNT(*) FROM host_schema_migrations WHERE filename IN ('0016_pa_tool_calls.sql','0017_pa_requests.sql')) = 2
			AND EXISTS (SELECT 1 FROM pa_tool_calls WHERE turn_key='existing' AND latency_ms=12)
			AND (SELECT COUNT(*) FROM pa_requests) = 0
			AND (SELECT COUNT(*) FROM pa_front) = 0`).Scan(&ok)
		if closeErr := db.Close(); closeErr != nil {
			t.Fatal(closeErr)
		}
		if err != nil || !ok {
			t.Fatalf("open %d: failed request upgrade or lost telemetry: ok=%v err=%v", i+1, ok, err)
		}
	}
}
