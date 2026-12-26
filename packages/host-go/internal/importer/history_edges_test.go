package importer

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func historyFixture(t *testing.T, change string) (*sqlite.DB, Options) {
	t.Helper()
	dir, path := buildRichLegacy079Fixture(t)
	if change != "" {
		src, err := sql.Open("sqlite3", path)
		if err != nil {
			t.Fatal(err)
		}
		defer src.Close()
		if _, err := src.Exec(change); err != nil {
			t.Fatal(err)
		}
	}
	target := t.TempDir()
	db, err := sqlite.Open(context.Background(), sqlite.Options{Path: filepath.Join(target, "target.db")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db, Options{LegacyDBPath: path, LegacyDataDir: dir, TargetDataDir: target}
}

func verifyHistoryRetry(t *testing.T, db *sqlite.DB, opts Options) {
	t.Helper()
	opts.ForceReverify = true
	report, err := Import(context.Background(), db, opts)
	if err != nil || !report.AlreadyImported || !report.Reconciliation.DBVerified {
		t.Fatalf("reverify: report=%+v err=%v", report, err)
	}
	var sessions, messages, replies int
	err = db.Reader().QueryRow(`SELECT (SELECT count(*) FROM sessions), count(*),
		count(CASE WHEN root_id = 'gmsg-1' THEN 1 END) FROM im_messages`).Scan(&sessions, &messages, &replies)
	if err != nil || sessions != 2 || messages != 3 || replies != 1 {
		t.Fatalf("sessions=%d messages=%d replies=%d err=%v", sessions, messages, replies, err)
	}
}

func TestImportMissingCreatedAt(t *testing.T) {
	for _, tc := range []struct{ table, change, query string }{
		{"schedule_runs", "ALTER TABLE schedule_runs DROP COLUMN created_at",
			"SELECT created_at FROM schedule_runs WHERE id = 'srun-1'"},
		{"pa_events", "ALTER TABLE pa_events DROP COLUMN created_at",
			"SELECT created_at FROM pa_events WHERE id = 'pev-1'"},
		{"pa_group_attachments", `
			CREATE TABLE pa_group_attachments (id TEXT PRIMARY KEY, channel_id TEXT, epoch TEXT, message_id TEXT, storage_path TEXT);
			INSERT INTO pa_group_attachments VALUES ('att', 'room-eng', 'ep-1', 'gmsg-1', 'doc.txt')`,
			`SELECT json_extract(value, '$.created_at') FROM config WHERE key = '` + legacyMetaPrefix + `pa_group_attachment.att'`},
	} {
		t.Run(tc.table, func(t *testing.T) {
			db, opts := historyFixture(t, tc.change)
			if tc.table == "pa_group_attachments" {
				if err := os.WriteFile(filepath.Join(opts.LegacyDataDir, "doc.txt"), []byte("attachment"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := Import(context.Background(), db, opts); err != nil {
				t.Fatal(err)
			}
			var got string
			if err := db.Reader().QueryRow(tc.query).Scan(&got); err != nil || got != deterministicEpochFallback {
				t.Fatalf("created_at=%q err=%v", got, err)
			}
			verifyHistoryRetry(t, db, opts)
		})
	}
}

func TestImportMixedEventSequences(t *testing.T) {
	db, opts := historyFixture(t, `
		UPDATE events SET sequence = 0 WHERE id = 'ev-2';
		UPDATE events SET sequence = 8 WHERE id = 'ev-3';
		INSERT INTO events (id, session_id, turn_id, call_id, type, data)
		VALUES ('ev-4', 'sess-1', 'turn-2', 'call-2', 'assistant.message', '{}')`)
	if _, err := Import(context.Background(), db, opts); err != nil {
		t.Fatal(err)
	}
	verifyHistoryRetry(t, db, opts)
	for id, want := range map[string]int{"ev-1": 1, "ev-3": 8, "ev-2": 9, "ev-4": 10} {
		var got int
		if err := db.Reader().QueryRow("SELECT sequence FROM events WHERE id = ?", id).Scan(&got); err != nil || got != want {
			t.Fatalf("%s: sequence=%d want=%d err=%v", id, got, want, err)
		}
	}
}

func TestImportEventSequenceOverflow(t *testing.T) {
	db, opts := historyFixture(t, `
		UPDATE events SET sequence = 9223372036854775807 WHERE id = 'ev-2';
		UPDATE events SET sequence = NULL WHERE id = 'ev-3'`)
	if _, err := Import(context.Background(), db, opts); !errors.Is(err, ErrInvalidLegacyData) {
		t.Fatalf("expected sequence exhaustion to fail, got %v", err)
	}
	var n int
	if err := db.Reader().QueryRow("SELECT count(*) FROM sessions").Scan(&n); err != nil || n != 0 {
		t.Fatalf("expected rollback, sessions=%d err=%v", n, err)
	}
}

func TestImportCancelBeforeFileCopy(t *testing.T) {
	db, opts := historyFixture(t, "")
	opts.CopyBotMemory, opts.CopyConnectorCredentials = true, true
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	opts.Progress = func(stage, _ string) {
		if stage == "copying files" {
			cancel()
		}
	}
	report, err := Import(ctx, db, opts)
	if !errors.Is(err, context.Canceled) || report == nil || !report.DBImported || report.FilesCopied {
		t.Fatalf("expected cancellation after commit, report=%+v err=%v", report, err)
	}
	if _, err := os.Stat(filepath.Join(opts.TargetDataDir, "bots")); !os.IsNotExist(err) {
		t.Fatalf("file copy started after cancellation: stat err=%v", err)
	}
	opts.Progress = nil
	report, err = Import(context.Background(), db, opts)
	if err != nil || report.AlreadyImported || report.Counts.BotMemoryFiles != 2 || report.Counts.ConnectorCredentialFile != 2 {
		t.Fatalf("resume: report=%+v err=%v", report, err)
	}
	verifyHistoryRetry(t, db, opts)
}
