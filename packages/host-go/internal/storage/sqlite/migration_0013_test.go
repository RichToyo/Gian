package sqlite

import (
	"context"
	"database/sql"
	"io"
	"io/fs"
	"path/filepath"
	"testing"
	"testing/fstest"
)

// 0012 is shipped by an independent part: a database can get it before, between
// or after the two connector migrations, which are applied by name.
func TestConnectorMigrationOrder(t *testing.T) {
	const (
		requests = "migrations/0012_pa_requests.sql"
		status   = "migrations/0013_connector_status.sql"
		refusals = "migrations/0014_connector_refusals.sql"
	)
	files := fstest.MapFS{}
	entries, err := fs.ReadDir(migrationsFS, "migrations")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		path := "migrations/" + entry.Name()
		if path >= "migrations/0012" && path != requests && path != status && path != refusals {
			continue
		}
		data, err := migrationsFS.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		files[path] = &fstest.MapFile{Data: data}
	}
	if files[requests] == nil {
		// Exercise the filename gap until the independent migration is shipped.
		files[requests] = &fstest.MapFile{Data: []byte("CREATE TABLE pa_requests (id TEXT PRIMARY KEY)")}
	}
	for name, order := range map[string][]string{
		"0012 first":      {requests, status, refusals},
		"0012 in between": {status, requests, refusals},
		"0012 last":       {status, refusals, requests},
	} {
		t.Run(name, func(t *testing.T) {
			db, err := sql.Open("sqlite3", filepath.Join(t.TempDir(), "upgrade.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			source := fstest.MapFS{}
			for path, file := range files {
				if path < "migrations/0012" {
					source[path] = file
				}
			}
			apply := func() {
				t.Helper()
				if err := runMigrations(context.Background(), db, io.Discard, source); err != nil {
					t.Fatal(err)
				}
			}
			exec := func(stmt string) {
				t.Helper()
				if _, err := db.Exec(stmt); err != nil {
					t.Fatalf("%s: %v", stmt, err)
				}
			}
			apply()
			exec(`INSERT INTO pa_bots(id, name) VALUES ('b','Bot');
				INSERT INTO pa_connectors(id, bot_id, name, description, token_hash, credential_version)
				VALUES ('c','b','Monitor','Existing','hash','v1');
				INSERT INTO mcp_servers(id, name, transport) VALUES ('m','Server','stdio');`)
			// Each with a start of the Host of its own, and rows from in between.
			for _, path := range order {
				source[path] = files[path]
				apply()
				switch path {
				case status:
					exec(`UPDATE pa_connectors SET icon = 'clock', last_seen = 'now';
						UPDATE mcp_servers SET description = 'Local', icon = 'terminal';
						INSERT INTO pa_connector_recent(connector_id,audit_id,time,kind,result)
						VALUES ('c','a','now','heartbeat','ok');`)
				case refusals:
					exec(`INSERT INTO pa_connector_refusals(connector_id,time,kind,reason) VALUES ('c','now','build','rate_limited')`)
				}
			}
			// Applied twice, they change nothing.
			exec("DELETE FROM host_schema_migrations WHERE filename IN ('0013_connector_status.sql','0014_connector_refusals.sql')")
			apply()
			apply()
			var ok bool
			err = db.QueryRow(`SELECT
				(SELECT count(*) FROM host_schema_migrations WHERE substr(filename,1,4) IN ('0011','0012','0013','0014')) = 4
				AND EXISTS (SELECT 1 FROM pa_connectors WHERE name='Monitor' AND description='Existing' AND icon='clock' AND last_seen='now')
				AND EXISTS (SELECT 1 FROM mcp_servers WHERE name='Server' AND description='Local' AND icon='terminal')
				AND EXISTS (SELECT 1 FROM pa_connector_recent WHERE kind='heartbeat')
				AND EXISTS (SELECT 1 FROM pa_connector_refusals WHERE kind='build' AND count=1)
				AND (SELECT count(*) FROM pa_requests) = 0`).Scan(&ok)
			if err != nil || !ok {
				t.Fatalf("migration order or data preservation: ok=%v err=%v", ok, err)
			}
		})
	}
}
