package importer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestP0_2a_DropsProxyReplayAndSkipsTraceEvents(t *testing.T) {
	ctx := context.Background()
	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE sessions (id TEXT PRIMARY KEY, executor TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT, turn_number INTEGER, status TEXT, created_at TEXT);
		CREATE TABLE trace_events (
			session_id TEXT, event_id TEXT, turn_id TEXT, stream_id TEXT, method TEXT, sequence INTEGER, data TEXT, emitted_at TEXT
		);
		CREATE TABLE proxy_replay_streams (session_id TEXT, stream_id TEXT, replay_stream_id TEXT);
		CREATE TABLE proxy_replay_turns (session_id TEXT, turn_id TEXT, replay_turn_id TEXT);
		CREATE TABLE proxy_replay_events (session_id TEXT, seq INTEGER, payload TEXT);
		INSERT INTO sessions VALUES ('s1', 'claude', 'idle', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
		INSERT INTO turns VALUES ('t1', 's1', 1, 'completed', '2026-12-10T00:00:00Z');
		INSERT INTO trace_events VALUES ('s1', 'te-1', 't1', 'st-1', 'rpc.chunk', 1, '{"ok":true}', '2026-12-10T00:00:01Z');
		INSERT INTO trace_events VALUES ('s1', 'te-2', 't1', 'st-1', 'rpc.chunk', 2, '{"ok":true}', '2026-12-10T00:00:02Z');
		INSERT INTO proxy_replay_streams VALUES ('s1', 'st-1', 'rst-1');
		INSERT INTO proxy_replay_turns VALUES ('s1', 't1', 'rt-1');
		INSERT INTO proxy_replay_events VALUES ('s1', 1, '{"raw":1}');
	`)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	if !rep.Reconciliation.Verified {
		t.Fatalf("expected Verified=true, got %+v", rep)
	}
	if rep.Counts.TraceEvents != 0 || rep.Counts.ProxyReplayRecords != 0 {
		t.Fatalf("expected 0 trace_events and 0 proxy_replay records, got traces=%d replay=%d", rep.Counts.TraceEvents, rep.Counts.ProxyReplayRecords)
	}
	// P2-01: Pruned counters accurately report skipped trace_events and dropped proxy_replay rows.
	if rep.Pruned.TraceEventsSkipped != 2 || rep.Pruned.ProxyReplayDropped != 3 {
		t.Fatalf("P2-01: expected TraceEventsSkipped=2 ProxyReplayDropped=3, got %+v", rep.Pruned)
	}

	var traceCount int
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM trace_events`).Scan(&traceCount); err != nil || traceCount != 0 {
		t.Fatalf("expected trace_events table intact with 0 rows, got count=%d err=%v", traceCount, err)
	}
	var replayCfgCount int
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM config WHERE key LIKE 'import.legacy_meta.proxy_replay.%'`).Scan(&replayCfgCount); err != nil || replayCfgCount != 0 {
		t.Fatalf("expected 0 import.legacy_meta.proxy_replay.* rows in config, got count=%d err=%v", replayCfgCount, err)
	}
}

func TestP0_2b_RetainDaysWindowAndForeignKeyIntegrity(t *testing.T) {
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	oldISO := "2026-10-01T00:00:00Z"                            // 75 days old
	oldEpochMs := fixedNow.Add(-45 * 24 * time.Hour).UnixMilli() // 45 days old (epoch ms)
	recentISO := "2026-12-05T00:00:00Z"                         // 10 days old
	recentEpochMs := fixedNow.Add(-2 * 24 * time.Hour).UnixMilli()

	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, path TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE tasks (id TEXT PRIMARY KEY, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY, workspace_id TEXT, task_id TEXT, executor TEXT, name TEXT, status TEXT,
			pinned INTEGER DEFAULT 0, pinned_at TEXT, created_at ANY, updated_at ANY
		);
		CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT, turn_number INTEGER, status TEXT, created_at TEXT);
		CREATE TABLE events (id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, call_id TEXT, type TEXT, data TEXT, sequence INTEGER, created_at TEXT);
		CREATE TABLE event_artifacts (id TEXT PRIMARY KEY, mime_type TEXT, format TEXT, encoding TEXT, byte_length INTEGER, stored_size INTEGER, chunk_count INTEGER, created_at TEXT);
		CREATE TABLE event_artifact_chunks (artifact_id TEXT, chunk_index INTEGER, data BLOB);
		CREATE TABLE event_artifact_links (event_id TEXT, artifact_id TEXT, path TEXT);
		CREATE TABLE queue_entries (id TEXT PRIMARY KEY, session_id TEXT, position INTEGER, text TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE proxy_interactions (id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, category TEXT, status TEXT, created_at TEXT);
		CREATE TABLE schedules (id TEXT PRIMARY KEY, control_session_id TEXT, target_kind TEXT, target_id TEXT, name TEXT, prompt TEXT, trigger_json TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE schedule_runs (id TEXT PRIMARY KEY, schedule_id TEXT, status TEXT, scheduled_for TEXT, created_at TEXT);
		CREATE TABLE schedule_confirmations (id TEXT PRIMARY KEY, schedule_id TEXT, control_session_id TEXT, payload_json TEXT, status TEXT, expires_at TEXT, created_at TEXT);
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, session_id TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_dm_lifetimes (channel_id TEXT, bot_id TEXT, session_id TEXT, epoch TEXT);
		CREATE TABLE pa_channel_epochs (epoch TEXT PRIMARY KEY, bot_id TEXT, session_id TEXT);
		CREATE TABLE pa_jobs (id TEXT PRIMARY KEY, bot_id TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_assignments (id TEXT PRIMARY KEY, bot_id TEXT, job_id TEXT, session_id TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_asks (id TEXT PRIMARY KEY, bot_id TEXT, job_id TEXT, session_id TEXT, question TEXT, status TEXT, created_at TEXT);
		CREATE TABLE pa_events (id TEXT PRIMARY KEY, bot_id TEXT, job_id TEXT, kind TEXT, payload_json TEXT, created_at TEXT);
		CREATE TABLE translation_results (id TEXT PRIMARY KEY, session_id TEXT, cache_key TEXT, record_json TEXT, created_at TEXT);
		CREATE TABLE im_translation_results (id TEXT PRIMARY KEY, scope_id TEXT, cache_key TEXT, record_json TEXT, created_at TEXT);
		CREATE TABLE inbox_items (id TEXT PRIMARY KEY, source_kind TEXT, status TEXT, title TEXT, summary TEXT, target_json TEXT, created_at TEXT, updated_at TEXT);

		INSERT INTO workspaces VALUES ('ws-1', 'Main', '/tmp/main', ?, ?);
		INSERT INTO tasks VALUES ('task-1', 'T1', 'open', ?, ?);

		-- 11 sessions:
		--  s-recent-iso:      10d old (RETAIN)
		--  s-recent-ms:       2d old epoch ms (RETAIN)
		--  s-bot-old:         75d old, referenced by pa_bots.session_id (RETAIN)
		--  s-old-sched:       75d old, referenced by active schedule + pending confirmation + open ask (RETAIN per P0-02!)
		--  s-old-pinned:      75d old, user-pinned via pinned_at (RETAIN per P0-02!)
		--  s-old-dm:          75d old, referenced by pa_dm_lifetimes (RETAIN per P0-02!)
		--  s-old-epoch:       75d old, referenced by pa_channel_epochs (RETAIN per P0-02!)
		--  s-old-active-asgn: 75d old, referenced by running pa_assignments (RETAIN per P0-02!)
		--  s-old-inbox:       75d old, referenced by pending inbox_items.target_json (RETAIN per P0-02!)
		--  s-old-unpinned:    75d old regular session with no active refs (PRUNE!)
		--  s-old-ms:          45d old completed worker session via epoch ms (PRUNE!)
		INSERT INTO sessions VALUES ('s-recent-iso', 'ws-1', 'task-1', 'claude', 'Recent ISO', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-recent-ms', 'ws-1', NULL, 'codex', 'Recent MS', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-bot-old', NULL, NULL, 'claude', 'Bot Primary Old', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-old-sched', 'ws-1', NULL, 'claude', 'Old Schedule', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-old-pinned', 'ws-1', NULL, 'claude', 'Old Pinned', 'idle', 0, ?, ?, ?);
		INSERT INTO sessions VALUES ('s-old-dm', NULL, NULL, 'claude', 'Old DM', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-old-epoch', NULL, NULL, 'claude', 'Old Epoch', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-old-active-asgn', NULL, NULL, 'claude', 'Old Active Asgn', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-old-inbox', 'ws-1', NULL, 'claude', 'Old Inbox', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-old-unpinned', 'ws-1', 'task-1', 'claude', 'Old Unpinned', 'idle', 0, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-old-ms', NULL, NULL, 'claude', 'Old Worker MS', 'idle', 0, NULL, ?, ?);

		INSERT INTO turns VALUES ('t-rec', 's-recent-iso', 1, 'completed', ?);
		INSERT INTO turns VALUES ('t-bot', 's-bot-old', 1, 'completed', ?);
		INSERT INTO turns VALUES ('t-old', 's-old-unpinned', 1, 'completed', ?);

		INSERT INTO events VALUES ('e-rec', 's-recent-iso', 't-rec', '', 'message', '{"text":"keep"}', 1, ?);
		INSERT INTO events VALUES ('e-bot', 's-bot-old', 't-bot', '', 'message', '{"text":"bot-keep"}', 1, ?);
		INSERT INTO events VALUES ('e-old', 's-old-unpinned', 't-old', '', 'message', '{"text":"drop"}', 1, ?);

		INSERT INTO event_artifacts VALUES ('art-keep', 'text/plain', 'raw', 'utf-8', 4, 4, 1, ?);
		INSERT INTO event_artifacts VALUES ('art-drop', 'text/plain', 'raw', 'utf-8', 4, 4, 1, ?);
		INSERT INTO event_artifact_chunks VALUES ('art-keep', 0, X'6B656570');
		INSERT INTO event_artifact_chunks VALUES ('art-drop', 0, X'64726F70');
		INSERT INTO event_artifact_links VALUES ('e-rec', 'art-keep', 'out');
		INSERT INTO event_artifact_links VALUES ('e-old', 'art-drop', 'out');

		INSERT INTO queue_entries VALUES ('q-keep', 's-recent-iso', 1, 'hi', ?, ?);
		INSERT INTO queue_entries VALUES ('q-drop', 's-old-unpinned', 1, 'bye', ?, ?);

		INSERT INTO proxy_interactions VALUES ('pi-keep', 's-recent-iso', 't-rec', 'approval', 'resolved', ?);
		INSERT INTO proxy_interactions VALUES ('pi-drop', 's-old-unpinned', 't-old', 'approval', 'resolved', ?);

		INSERT INTO schedules VALUES ('sch-1', 's-old-sched', 'session', 's-old-sched', 'Nightly', 'run', '{}', 'active', ?, ?);
		INSERT INTO schedule_runs VALUES ('sr-1', 'sch-1', 'completed', ?, ?);
		INSERT INTO schedule_confirmations VALUES ('sc-1', 'sch-1', 's-old-sched', '{}', 'pending', ?, ?);

		INSERT INTO pa_bots VALUES ('bot-1', 'Helper', 's-bot-old', ?, ?);
		INSERT INTO pa_dm_lifetimes VALUES ('dm-ch-1', 'bot-1', 's-old-dm', 'ep-dm-1');
		INSERT INTO pa_channel_epochs VALUES ('ep-ch-1', 'bot-1', 's-old-epoch');
		INSERT INTO pa_jobs VALUES ('job-1', 'bot-1', 'Work', 'open', ?, ?);
		INSERT INTO pa_assignments VALUES ('asgn-keep', 'bot-1', 'job-1', 's-recent-ms', 'Recent worker', 'completed', ?, ?);
		INSERT INTO pa_assignments VALUES ('asgn-active-old', 'bot-1', 'job-1', 's-old-active-asgn', 'Active old worker', 'running', ?, ?);
		INSERT INTO pa_assignments VALUES ('asgn-drop', 'bot-1', 'job-1', 's-old-ms', 'Old completed worker', 'completed', ?, ?);
		INSERT INTO pa_asks VALUES ('ask-1', 'bot-1', 'job-1', 's-old-sched', 'Need approval?', 'pending', ?);
		INSERT INTO pa_events VALUES ('pe-1', 'bot-1', 'job-1', 'note', '{}', ?);

		INSERT INTO translation_results VALUES ('tr-keep', 's-recent-iso', 'ck1', '{"text":"hola","sourceText":"hi"}', ?);
		INSERT INTO translation_results VALUES ('tr-drop', 's-old-unpinned', 'ck2', '{"text":"adios","sourceText":"bye"}', ?);
		INSERT INTO im_translation_results VALUES ('tr-im', 'conv-1', 'ck3', '{"text":"bonjour","sourceText":"hello"}', ?);
		INSERT INTO inbox_items VALUES ('ib-1', 'session.question', 'pending', 'Notice', 'Details', '{"session_id":"s-old-inbox"}', ?, ?);
	`,
		oldISO, oldISO,
		oldISO, oldISO,
		recentISO, recentISO,
		recentEpochMs, recentEpochMs,
		oldISO, oldISO,
		oldISO, oldISO,
		oldISO, oldISO, oldISO,
		oldISO, oldISO,
		oldISO, oldISO,
		oldISO, oldISO,
		oldISO, oldISO,
		oldISO, oldISO,
		oldEpochMs, oldEpochMs,
		recentISO, oldISO, oldISO,
		recentISO, oldISO, oldISO,
		recentISO, oldISO,
		recentISO, recentISO, oldISO, oldISO,
		recentISO, oldISO,
		oldISO, oldISO, oldISO, oldISO, recentISO, oldISO,
		oldISO, oldISO, oldISO, oldISO, recentISO, recentISO, oldISO, oldISO, oldISO, oldISO, oldISO, oldISO,
		recentISO, oldISO, oldISO, oldISO, oldISO,
	)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	// 1. Import with RetainDays=30 using deterministic Now clock.
	target30 := t.TempDir()
	tdb30, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(target30, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target30: %v", err)
	}
	defer tdb30.Close()

	rep30, err := Import(ctx, tdb30, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: target30,
		RetainDays:    30,
		Now:           func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("Import(RetainDays=30) failed: %v", err)
	}
	if !rep30.Reconciliation.Verified || rep30.RetainDays != 30 || rep30.RetentionCutoff == "" {
		t.Fatalf("unexpected report: %+v", rep30)
	}
	// 9 retained (2 recent + 7 pinned/active dependency closure), 2 pruned (s-old-unpinned + s-old-ms).
	if rep30.Counts.Sessions != 9 || rep30.Pruned.Sessions != 2 {
		t.Fatalf("expected 9 retained / 2 pruned sessions, got counts=%+v pruned=%+v", rep30.Counts, rep30.Pruned)
	}
	if rep30.Counts.Turns != 2 || rep30.Pruned.Turns != 1 {
		t.Fatalf("expected 2 retained / 1 pruned turns, got counts=%+v pruned=%+v", rep30.Counts, rep30.Pruned)
	}
	if rep30.Counts.Events != 2 || rep30.Pruned.Events != 1 {
		t.Fatalf("expected 2 retained / 1 pruned events, got counts=%+v pruned=%+v", rep30.Counts, rep30.Pruned)
	}
	if rep30.Counts.EventArtifacts != 1 || rep30.Pruned.EventArtifacts != 1 ||
		rep30.Counts.EventArtifactChunks != 1 || rep30.Pruned.EventArtifactChunks != 1 ||
		rep30.Counts.EventArtifactLinks != 1 || rep30.Pruned.EventArtifactLinks != 1 {
		t.Fatalf("expected 1 retained / 1 pruned artifact+chunk+link, got counts=%+v pruned=%+v", rep30.Counts, rep30.Pruned)
	}
	if rep30.Counts.QueueEntries != 1 || rep30.Pruned.QueueEntries != 1 ||
		rep30.Counts.ProxyInteractions != 1 || rep30.Pruned.ProxyInteractions != 1 ||
		rep30.Counts.BotAssignments != 2 || rep30.Pruned.BotAssignments != 1 ||
		rep30.Counts.Translations != 2 || rep30.Pruned.Translations != 1 {
		t.Fatalf("unexpected child cascade counts=%+v pruned=%+v", rep30.Counts, rep30.Pruned)
	}
	// Verify 100% preservation of workspaces, tasks, schedules, runs, confirmations, bots, jobs, asks, events, inbox.
	if rep30.Counts.Workspaces != 1 || rep30.Counts.Tasks != 1 ||
		rep30.Counts.Schedules != 1 || rep30.Counts.ScheduleRuns != 1 || rep30.Counts.ScheduleConfirmations != 1 ||
		rep30.Counts.Bots != 1 || rep30.Counts.BotJobs != 1 || rep30.Counts.BotAsks != 1 || rep30.Counts.BotEvents != 1 ||
		rep30.Counts.InboxItems != 1 {
		t.Fatalf("non-session domain entities were not 100%% preserved: %+v", rep30.Counts)
	}

	// P0-02: Verify bot primary session AND active schedule / confirmation / ask / pinned / DM / epoch / active assignment / inbox sessions are ALL PRESERVED (never nulled or dangling)!
	for _, mustExist := range []string{"s-bot-old", "s-old-sched", "s-old-pinned", "s-old-dm", "s-old-epoch", "s-old-active-asgn", "s-old-inbox"} {
		var foundID string
		if err := tdb30.Reader().QueryRowContext(ctx, `SELECT id FROM sessions WHERE id = ?`, mustExist).Scan(&foundID); err != nil {
			t.Fatalf("P0-02: expected protected session %q to be preserved, got err=%v", mustExist, err)
		}
	}
	var botSess sql.NullString
	if err := tdb30.Reader().QueryRowContext(ctx, `SELECT session_id FROM pa_bots WHERE id = 'bot-1'`).Scan(&botSess); err != nil || !botSess.Valid || botSess.String != "s-bot-old" {
		t.Fatalf("expected pa_bots.session_id = 's-bot-old', got %+v err=%v", botSess, err)
	}
	var schCtrl sql.NullString
	if err := tdb30.Reader().QueryRowContext(ctx, `SELECT control_session_id FROM schedules WHERE id = 'sch-1'`).Scan(&schCtrl); err != nil || !schCtrl.Valid || schCtrl.String != "s-old-sched" {
		t.Fatalf("P0-02: expected active schedules.control_session_id preserved as 's-old-sched', got %+v err=%v", schCtrl, err)
	}

	// Explicit PRAGMA foreign_key_check must report 0 violations.
	fkRows, err := tdb30.Reader().QueryContext(ctx, `PRAGMA foreign_key_check;`)
	if err != nil {
		t.Fatalf("PRAGMA foreign_key_check: %v", err)
	}
	defer fkRows.Close()
	if fkRows.Next() {
		t.Fatalf("PRAGMA foreign_key_check reported unexpected violation")
	}

	// 2. Import with RetainDays=0 MUST import all 11 sessions with 0 pruned.
	targetAll := t.TempDir()
	tdbAll, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetAll, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open targetAll: %v", err)
	}
	defer tdbAll.Close()

	repAll, err := Import(ctx, tdbAll, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetAll,
		RetainDays:    0,
		Now:           func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("Import(RetainDays=0) failed: %v", err)
	}
	if repAll.Counts.Sessions != 11 || repAll.Pruned.Sessions != 0 {
		t.Fatalf("expected all 11 sessions imported when RetainDays=0, got counts=%+v pruned=%+v", repAll.Counts, repAll.Pruned)
	}
}

func TestP1_2_RelocatedBackupRebasesAbsoluteAttachmentPathSafely(t *testing.T) {
	ctx := context.Background()
	backupDir := t.TempDir()
	attDir := filepath.Join(backupDir, "attachments", "channels", "ch-1")
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatalf("mkdir attDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(attDir, "img.png"), []byte("png-payload"), 0o600); err != nil {
		t.Fatalf("write img.png: %v", err)
	}

	legDB := filepath.Join(backupDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	// Production-style absolute path from original machine/home directory.
	relocatedAbsPath := "/Users/someone-else/.gian/attachments/channels/ch-1/img.png"
	_, err = db.Exec(`
		CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT, creator_kind TEXT, creator_id TEXT, created_at INTEGER);
		CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, epoch TEXT, title TEXT);
		CREATE TABLE pa_group_messages (
			id TEXT PRIMARY KEY, seq INTEGER, channel_id TEXT, epoch TEXT, root_id TEXT,
			created_at INTEGER, author_kind TEXT, author_id TEXT, author_name TEXT, text TEXT,
			mentioned TEXT, attachments TEXT, also_send INTEGER
		);
		CREATE TABLE pa_group_attachments (
			id TEXT PRIMARY KEY, channel_id TEXT, epoch TEXT, message_id TEXT,
			storage_path TEXT, mime TEXT, size INTEGER, name TEXT, created_at INTEGER
		);
		INSERT INTO pa_conversations VALUES ('ch-1', 'group', 'owner', 'owner-local', 1730000000000);
		INSERT INTO pa_group_rooms VALUES ('ch-1', 'ep-1', 'Relocated Room');
		INSERT INTO pa_group_messages VALUES ('m-1', 1, 'ch-1', 'ep-1', NULL, 1730000001000, 'owner', 'owner-local', 'Owner', 'photo', '[]', '[]', 0);
		INSERT INTO pa_group_attachments VALUES ('att-1', 'ch-1', 'ep-1', 'm-1', ?, 'image/png', 11, 'img.png', 1730000001000);
	`, relocatedAbsPath)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: backupDir,
		TargetDataDir: targetDir,
	})
	if err != nil {
		t.Fatalf("relocated backup import failed: %v", err)
	}
	if !rep.Reconciliation.Verified || rep.Counts.IMAttachmentFiles != 1 {
		t.Fatalf("expected verified import with 1 attachment copied, got %+v", rep)
	}
	gotBytes, err := os.ReadFile(filepath.Join(targetDir, "attachments", "channels", "ch-1", "img.png"))
	if err != nil || string(gotBytes) != "png-payload" {
		t.Fatalf("copied attachment mismatch: bytes=%q err=%v", string(gotBytes), err)
	}

	// Security checks: traversal and non-attachments outside paths MUST still fail closed.
	for _, bad := range []string{
		"/Users/someone-else/.gian/../attachments/channels/ch-1/img.png",
		"/Users/someone-else/.gian/attachments/../secret.txt",
		"/etc/passwd",
	} {
		if _, err := resolveAttachmentRelativePath(backupDir, bad); !errors.Is(err, ErrSymlinkEscape) {
			t.Fatalf("resolveAttachmentRelativePath(%q) expected ErrSymlinkEscape, got %v", bad, err)
		}
	}
}

func TestP0_1_InPlaceImportPreservesMemoryConnectorsAndAttachments(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()

	// Simulate real 0.7.9 ~/.gian layout where bots/ is 0755, memory/ has files,
	// active managed connector has 0600 credential + legacy send script, and group attachment exists.
	memDir := filepath.Join(dataDir, "bots", "bot-1", "memory")
	connDir := filepath.Join(dataDir, "bots", "bot-1", "connectors", "conn-1")
	attDir := filepath.Join(dataDir, "attachments", "channels", "ch-1")
	for _, d := range []string{memDir, connDir, attDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	if err := os.WriteFile(filepath.Join(memDir, "MEMORY.md"), []byte("# Bot Memory\n"), 0o644); err != nil {
		t.Fatalf("write MEMORY.md: %v", err)
	}
	credVersion := "11111111-2222-3333-4444-555555555555"
	if err := os.WriteFile(filepath.Join(connDir, credVersion), []byte("Authorization: Bearer secret\n"), 0o600); err != nil {
		t.Fatalf("write cred: %v", err)
	}
	legacySend := "#!/bin/sh\necho legacy-send\n"
	if err := os.WriteFile(filepath.Join(connDir, "send"), []byte(legacySend), 0o755); err != nil {
		t.Fatalf("write legacy send: %v", err)
	}
	attAbs := filepath.Join(attDir, "pic.png")
	if err := os.WriteFile(attAbs, []byte("in-place-pic"), 0o644); err != nil {
		t.Fatalf("write pic: %v", err)
	}

	legDB := filepath.Join(dataDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_connectors (
			id TEXT PRIMARY KEY, bot_id TEXT, name TEXT, description TEXT, wake INTEGER,
			token_hash TEXT, credential_version TEXT, revoked_at TEXT, created_at TEXT
		);
		CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT, creator_kind TEXT, creator_id TEXT, created_at INTEGER);
		CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, epoch TEXT, title TEXT);
		CREATE TABLE pa_group_messages (
			id TEXT PRIMARY KEY, seq INTEGER, channel_id TEXT, epoch TEXT, root_id TEXT,
			created_at INTEGER, author_kind TEXT, author_id TEXT, author_name TEXT, text TEXT,
			mentioned TEXT, attachments TEXT, also_send INTEGER
		);
		CREATE TABLE pa_group_attachments (
			id TEXT PRIMARY KEY, channel_id TEXT, epoch TEXT, message_id TEXT,
			storage_path TEXT, mime TEXT, size INTEGER, name TEXT, created_at INTEGER
		);
		INSERT INTO pa_bots VALUES ('bot-1', 'Ops', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
		INSERT INTO pa_connectors VALUES ('conn-1', 'bot-1', 'Webhook', '', 1, 'hash-1', ?, NULL, '2026-12-01T00:00:00Z');
		INSERT INTO pa_conversations VALUES ('ch-1', 'group', 'owner', 'owner-local', 1730000000000);
		INSERT INTO pa_group_rooms VALUES ('ch-1', 'ep-1', 'Room');
		INSERT INTO pa_group_messages VALUES ('m-1', 1, 'ch-1', 'ep-1', NULL, 1730000001000, 'owner', 'owner-local', 'Owner', 'hi', '[]', '[]', 0);
		INSERT INTO pa_group_attachments VALUES ('att-1', 'ch-1', 'ep-1', 'm-1', ?, 'image/png', 12, 'pic.png', 1730000001000);
	`, credVersion, attAbs)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open v2 db: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            dataDir,
		TargetDataDir:            dataDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
	})
	if err != nil {
		t.Fatalf("in-place Import failed: %v", err)
	}
	if !rep.Reconciliation.Verified || !rep.FilesCopied {
		t.Fatalf("expected Verified=true FilesCopied=true, got %+v", rep)
	}

	// Verify all in-place files remain intact and un-truncated.
	if b, err := os.ReadFile(filepath.Join(memDir, "MEMORY.md")); err != nil || string(b) != "# Bot Memory\n" {
		t.Fatalf("MEMORY.md altered: %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(connDir, credVersion)); err != nil || string(b) != "Authorization: Bearer secret\n" {
		t.Fatalf("connector cred altered: %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(connDir, "send")); err != nil || string(b) != legacySend {
		t.Fatalf("connector send altered: %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(attAbs); err != nil || string(b) != "in-place-pic" {
		t.Fatalf("attachment altered: %q err=%v", string(b), err)
	}
}

func TestP2_1_FastPathIdempotencyAndForceReverify(t *testing.T) {
	ctx := context.Background()
	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE sessions (id TEXT PRIMARY KEY, executor TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO sessions VALUES ('s1', 'claude', 'idle', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep1, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
	if err != nil || !rep1.Reconciliation.Verified {
		t.Fatalf("first import failed: rep=%+v err=%v", rep1, err)
	}

	// Second run MUST take fast-path and return AlreadyImported=true in < 1s.
	// P1-03: Pure cached marker hit reports CachedMarkerHit=true and DBVerified=false (not fresh DB verification).
	t0 := time.Now()
	rep2, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
	elapsed := time.Since(t0)
	if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.Verified || !rep2.Reconciliation.CachedMarkerHit || rep2.Reconciliation.DBVerified {
		t.Fatalf("fast-path idempotency failed: rep=%+v err=%v", rep2, err)
	}
	if elapsed >= time.Second {
		t.Fatalf("fast-path idempotency took %v (expected < 1s)", elapsed)
	}

	// P1-03: Insert an extra post-import row AND tamper with an imported row's content:
	// ForceReverify MUST still detect tampering even though actualCount > expectedCount!
	if _, err := tdb.Writer().ExecContext(ctx, `
		INSERT INTO main.sessions (id, executor, name, status, created_at, updated_at)
		VALUES ('s-post-import', 'claude', 'Post Import', 'idle', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z');
		UPDATE main.sessions SET status = 'corrupted' WHERE id = 's1';
	`); err != nil {
		t.Fatalf("insert extra + tamper: %v", err)
	}
	repTamper, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		ForceReverify: true,
	})
	if !errors.Is(err, ErrReconciliationFailed) {
		t.Fatalf("P1-03: ForceReverify expected ErrReconciliationFailed on tampered row with extra target rows, got err=%v rep=%+v", err, repTamper)
	}
	// Restore s1 (keeping s-post-import present) -> ForceReverify succeeds with DBVerified=true!
	if _, err := tdb.Writer().ExecContext(ctx, `UPDATE main.sessions SET status = 'idle' WHERE id = 's1'`); err != nil {
		t.Fatalf("restore s1: %v", err)
	}
	repOK, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		ForceReverify: true,
	})
	if err != nil || !repOK.AlreadyImported || !repOK.Reconciliation.DBVerified || repOK.Reconciliation.CachedMarkerHit {
		t.Fatalf("P1-03: ForceReverify with clean imported rows + extra post-import row failed: err=%v rep=%+v", err, repOK)
	}

	// ForceReverify MUST also catch deleted imported row even when extra post-import row exists.
	if _, err := tdb.Writer().ExecContext(ctx, `DELETE FROM main.sessions WHERE id = 's1'`); err != nil {
		t.Fatalf("delete session: %v", err)
	}
	rep3, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		ForceReverify: true,
	})
	if !errors.Is(err, ErrReconciliationFailed) {
		t.Fatalf("ForceReverify expected ErrReconciliationFailed after deletion, got err=%v rep=%+v", err, rep3)
	}
}

func TestP0_03_And_P1_01_WALModeMutationDetectionAndPreOpenFastPath(t *testing.T) {
	ctx := context.Background()
	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")

	// Build a WAL-mode legacy DB with uncheckpointed -wal frames (and no -shm).
	rawDB, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open wal legacy db: %v", err)
	}
	if _, err := rawDB.Exec(`
		PRAGMA journal_mode=WAL;
		PRAGMA wal_autocheckpoint=0;
		CREATE TABLE sessions (id TEXT PRIMARY KEY, executor TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO sessions VALUES ('s-wal-1', 'claude', 'idle', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
	`); err != nil {
		t.Fatalf("seed wal legacy db: %v", err)
	}
	mainBytes, _ := os.ReadFile(legDB)
	walBytes, _ := os.ReadFile(legDB + "-wal")
	_ = rawDB.Close()
	if len(walBytes) == 0 {
		t.Fatalf("expected non-empty -wal bytes")
	}
	// Replace with isolated main + -wal (no -shm).
	_ = os.Remove(legDB + "-shm")
	if err := os.WriteFile(legDB, mainBytes, 0o600); err != nil {
		t.Fatalf("rewrite main: %v", err)
	}
	if err := os.WriteFile(legDB+"-wal", walBytes, 0o600); err != nil {
		t.Fatalf("rewrite wal: %v", err)
	}

	// Part 1 (P0-03): Mutating legacy -wal mid-import MUST fail with ErrSourceMutated and NOT write completion marker!
	targetMut := t.TempDir()
	tdbMut, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetMut, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open targetMut: %v", err)
	}
	defer tdbMut.Close()

	_, mutErr := Import(ctx, tdbMut, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetMut,
		testAfterDBCommitHook: func() error {
			// Simulate concurrent 0.7.x writer appending to -wal before completion markers are written.
			f, err := os.OpenFile(legDB+"-wal", os.O_APPEND|os.O_WRONLY, 0o600)
			if err != nil {
				return err
			}
			_, _ = f.Write([]byte("extra-wal-mutation"))
			return f.Close()
		},
	})
	if !errors.Is(mutErr, ErrSourceMutated) {
		t.Fatalf("P0-03: expected ErrSourceMutated when WAL mutates mid-import, got %v", mutErr)
	}

	// Restore clean WAL for Part 2 (P1-01): Completed WAL-mode import hits pre-open fast-path in < 1s!
	if err := os.WriteFile(legDB+"-wal", walBytes, 0o600); err != nil {
		t.Fatalf("restore wal: %v", err)
	}
	targetFast := t.TempDir()
	tdbFast, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetFast, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open targetFast: %v", err)
	}
	defer tdbFast.Close()

	rep1, err := Import(ctx, tdbFast, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetFast})
	if err != nil || !rep1.Reconciliation.Verified || rep1.Counts.Sessions != 1 {
		t.Fatalf("WAL import failed: rep=%+v err=%v", rep1, err)
	}
	t0 := time.Now()
	rep2, err := Import(ctx, tdbFast, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetFast})
	if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.CachedMarkerHit || rep2.Reconciliation.DBVerified {
		t.Fatalf("P1-01: expected pre-open fast-path hit for WAL DB, got rep=%+v err=%v", rep2, err)
	}
	if time.Since(t0) >= time.Second {
		t.Fatalf("P1-01: WAL fast-path took %v (expected < 1s)", time.Since(t0))
	}

	// Part 3 (P1-01): Abandoned snapshot reclamation cleans up dead-PID temp snapshot dirs.
	fakeSnap, err := os.MkdirTemp("", "gian-import-snap-*")
	if err != nil {
		t.Fatalf("mkdir fakeSnap: %v", err)
	}
	// PID 99999999 does not exist -> must be reclaimed.
	if err := os.WriteFile(filepath.Join(fakeSnap, ".owner.pid"), []byte("99999999\n"), 0o600); err != nil {
		t.Fatalf("write dead pid: %v", err)
	}
	reclaimAbandonedImportSnapshots()
	if _, err := os.Stat(fakeSnap); !os.IsNotExist(err) {
		_ = os.RemoveAll(fakeSnap)
		t.Fatalf("P1-01: expected dead-PID abandoned snapshot %s to be reclaimed", fakeSnap)
	}
}

func TestP1_06_RetentionPolicyNullTimestampsOverflowAndCompatibility(t *testing.T) {
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE sessions (id TEXT PRIMARY KEY, executor TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO sessions VALUES ('s-null-ts', 'claude', 'idle', NULL, NULL);
		INSERT INTO sessions VALUES ('s-old', 'claude', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	// 1. RetainDays overflow (> MaxRetainDays) must fail closed with ErrInvalidOptions.
	if _, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		RetainDays:    MaxRetainDays + 1,
	}); !errors.Is(err, ErrInvalidOptions) {
		t.Fatalf("P1-06: expected ErrInvalidOptions for RetainDays > MaxRetainDays, got %v", err)
	}

	// 2. Session with BOTH created_at=NULL and updated_at=NULL MUST be retained under RetainDays=30!
	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		RetainDays:    30,
		Now:           func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("Import(RetainDays=30) failed: %v", err)
	}
	if rep.Counts.Sessions != 1 || rep.Pruned.Sessions != 1 {
		t.Fatalf("P1-06: expected s-null-ts retained and s-old pruned (1/1), got counts=%+v pruned=%+v", rep.Counts, rep.Pruned)
	}
	var keptID string
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT id FROM sessions`).Scan(&keptID); err != nil || keptID != "s-null-ts" {
		t.Fatalf("P1-06: expected s-null-ts in target sessions, got %q err=%v", keptID, err)
	}

	// 3. Incompatible retention policy change against already-populated target MUST fail closed!
	if _, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		RetainDays:    7,
		Now:           func() time.Time { return fixedNow },
	}); !errors.Is(err, ErrInvalidOptions) {
		t.Fatalf("P1-06: expected ErrInvalidOptions when changing RetainDays 30->7 on populated target, got %v", err)
	}
}

func TestP1_07_InPlaceConnectorPermissionsAndGeneratedSendFastPath(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	credVer := "11111111-2222-3333-4444-555555555555"
	connDir := filepath.Join(dataDir, "bots", "bot-1", "connectors", "conn-1")
	if err := os.MkdirAll(connDir, 0o700); err != nil {
		t.Fatalf("mkdir connDir: %v", err)
	}
	credPath := filepath.Join(connDir, credVer)
	if err := os.WriteFile(credPath, []byte("Bearer tok\n"), 0o644); err != nil {
		t.Fatalf("write loose cred: %v", err)
	}

	legDB := filepath.Join(dataDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_connectors (
			id TEXT PRIMARY KEY, bot_id TEXT, name TEXT, description TEXT, wake INTEGER,
			token_hash TEXT, credential_version TEXT, revoked_at TEXT, created_at TEXT
		);
		INSERT INTO pa_bots VALUES ('bot-1', 'Ops', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
		INSERT INTO pa_connectors VALUES ('conn-1', 'bot-1', 'Hook', '', 1, 'th-1', ?, NULL, '2026-12-01T00:00:00Z');
	`, credVer)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	// 1. Loose 0644 credential on in-place import MUST fail closed with ErrInvalidPermissions!
	if _, err := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            dataDir,
		TargetDataDir:            dataDir,
		CopyConnectorCredentials: true,
	}); !errors.Is(err, ErrInvalidPermissions) {
		t.Fatalf("P1-07: expected ErrInvalidPermissions on 0644 in-place credential, got %v", err)
	}

	// Fix credential mode to 0600, but plant a non-executable send helper (0644) -> must fail closed!
	if err := os.Chmod(credPath, 0o600); err != nil {
		t.Fatalf("chmod cred: %v", err)
	}
	sendPath := filepath.Join(connDir, "send")
	if err := os.WriteFile(sendPath, []byte("#!/bin/sh\necho hi\n"), 0o644); err != nil {
		t.Fatalf("write non-exec send: %v", err)
	}
	if _, err := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            dataDir,
		TargetDataDir:            dataDir,
		CopyConnectorCredentials: true,
	}); !errors.Is(err, ErrInvalidPermissions) {
		t.Fatalf("P1-07: expected ErrInvalidPermissions on non-executable in-place send, got %v", err)
	}

	// 2. Remove bad send helper -> in-place import generates send helper AND next call hits fast-path!
	_ = os.Remove(sendPath)
	rep1, err := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            dataDir,
		TargetDataDir:            dataDir,
		CopyConnectorCredentials: true,
	})
	if err != nil || !rep1.Reconciliation.Verified {
		t.Fatalf("P1-07: in-place import generating missing send failed: rep=%+v err=%v", rep1, err)
	}
	if _, err := os.Stat(sendPath); err != nil {
		t.Fatalf("P1-07: expected generated send helper at %s: %v", sendPath, err)
	}
	rep2, err := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            dataDir,
		TargetDataDir:            dataDir,
		CopyConnectorCredentials: true,
	})
	if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.CachedMarkerHit {
		t.Fatalf("P1-07: generated send helper must not invalidate fast-path marker on 2nd run, got rep=%+v err=%v", rep2, err)
	}
}

func TestP1_A_StageHeartbeatEmitsProgressDuringBlockingWork(t *testing.T) {
	var beats atomic.Int32
	hb := startStageHeartbeat(func(stage, detail string) {
		beats.Add(1)
	}, 15*time.Millisecond)
	hb.Emit("verifying", "running quick_check")
	time.Sleep(60 * time.Millisecond)
	hb.Stop()
	afterStop := beats.Load()
	if afterStop < 2 {
		t.Fatalf("P1-A: expected >= 2 progress emissions (initial + heartbeat), got %d", afterStop)
	}
	time.Sleep(30 * time.Millisecond)
	if beats.Load() != afterStop {
		t.Fatalf("P1-A: heartbeat continued emitting after Stop()")
	}
}

func TestP1_B_ForceReverifyReusesPersistedRetentionCutoffDaysLater(t *testing.T) {
	ctx := context.Background()
	t0 := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	// s-borderline is 25 days old at t0 (retained under RetainDays=30),
	// but 45 days old at t0+20d (would be pruned if cutoff were recomputed!).
	borderlineTS := t0.Add(-25 * 24 * time.Hour).Format(time.RFC3339)
	veryOldTS := t0.Add(-90 * 24 * time.Hour).Format(time.RFC3339)

	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE sessions (id TEXT PRIMARY KEY, executor TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO sessions VALUES ('s-borderline', 'claude', 'idle', ?, ?);
		INSERT INTO sessions VALUES ('s-very-old', 'claude', 'idle', ?, ?);
	`, borderlineTS, borderlineTS, veryOldTS, veryOldTS)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep1, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		RetainDays:    30,
		Now:           func() time.Time { return t0 },
	})
	if err != nil || !rep1.Reconciliation.Verified || rep1.Counts.Sessions != 1 || rep1.Pruned.Sessions != 1 {
		t.Fatalf("initial import failed: rep=%+v err=%v", rep1, err)
	}

	// Advance clock by 20 days: ForceReverify MUST reuse persisted cutoff from t0!
	tLater := t0.Add(20 * 24 * time.Hour)
	rep2, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		RetainDays:    30,
		Now:           func() time.Time { return tLater },
		ForceReverify: true,
	})
	if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.DBVerified || rep2.RetentionCutoff != rep1.RetentionCutoff {
		t.Fatalf("P1-B: ForceReverify days later failed or changed cutoff: rep1=%s rep2=%+v err=%v", rep1.RetentionCutoff, rep2, err)
	}

	// Delete originally imported s-borderline -> ForceReverify days later MUST detect missing row!
	if _, err := tdb.Writer().ExecContext(ctx, `DELETE FROM main.sessions WHERE id = 's-borderline'`); err != nil {
		t.Fatalf("delete s-borderline: %v", err)
	}
	if _, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		RetainDays:    30,
		Now:           func() time.Time { return tLater },
		ForceReverify: true,
	}); !errors.Is(err, ErrReconciliationFailed) {
		t.Fatalf("P1-B: expected ErrReconciliationFailed when originally-imported session deleted days later, got %v", err)
	}
}

func TestP1_C_RetentionClosureCoversScheduleRunTargetsAndTransitiveForkAncestry(t *testing.T) {
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	recentTS := fixedNow.Add(-5 * 24 * time.Hour).Format(time.RFC3339)
	old80TS := fixedNow.Add(-80 * 24 * time.Hour).Format(time.RFC3339)
	old120TS := fixedNow.Add(-120 * 24 * time.Hour).Format(time.RFC3339)

	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY, executor TEXT, name TEXT, status TEXT,
			origin_session_id TEXT, fork_origin_json TEXT, created_at TEXT, updated_at TEXT
		);
		CREATE TABLE schedules (
			id TEXT PRIMARY KEY, control_session_id TEXT, target_kind TEXT, target_id TEXT,
			name TEXT, prompt TEXT, trigger_json TEXT, status TEXT, created_at TEXT, updated_at TEXT
		);
		CREATE TABLE schedule_runs (
			id TEXT PRIMARY KEY, schedule_id TEXT, target_session_id TEXT, status TEXT, scheduled_for TEXT, created_at TEXT
		);

		-- Transitive fork chain: s-recent-fork (5d) -> s-old-parent (80d) -> s-old-grandparent (120d)
		INSERT INTO sessions VALUES ('s-old-grandparent', 'claude', 'Grandparent', 'idle', NULL, NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-old-parent', 'claude', 'Parent', 'idle', 's-old-grandparent', NULL, ?, ?);
		INSERT INTO sessions VALUES ('s-recent-fork', 'claude', 'Recent Fork', 'idle', NULL, '{"kind":"fork","session_id":"s-old-parent"}', ?, ?);
		-- Schedule run target session (80d old, archived schedule but retained run!)
		INSERT INTO sessions VALUES ('s-run-target', 'claude', 'Run Target', 'idle', NULL, NULL, ?, ?);
		-- Unreferenced old session -> must be pruned.
		INSERT INTO sessions VALUES ('s-old-drop', 'claude', 'Drop Me', 'idle', NULL, NULL, ?, ?);

		INSERT INTO schedules VALUES ('sch-archived', NULL, 'session', '', 'OldJob', 'run', '{}', 'archived', ?, ?);
		INSERT INTO schedule_runs VALUES ('sr-1', 'sch-archived', 's-run-target', 'completed', ?, ?);
	`,
		old120TS, old120TS,
		old80TS, old80TS,
		recentTS, recentTS,
		old80TS, old80TS,
		old80TS, old80TS,
		old80TS, old80TS,
		old80TS, old80TS,
	)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		RetainDays:    30,
		Now:           func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("P1-C: Import failed: %v", err)
	}
	if rep.Counts.Sessions != 4 || rep.Pruned.Sessions != 1 {
		t.Fatalf("P1-C: expected 4 retained / 1 pruned sessions, got counts=%+v pruned=%+v", rep.Counts, rep.Pruned)
	}
	for _, wantID := range []string{"s-recent-fork", "s-old-parent", "s-old-grandparent", "s-run-target"} {
		var got string
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT id FROM sessions WHERE id = ?`, wantID).Scan(&got); err != nil {
			t.Fatalf("P1-C: expected session %q to be preserved in closure, got err=%v", wantID, err)
		}
	}
}

func TestP1_D_SupersetForceReverifyAllowsSettingsJSONOverriddenConfigKeys(t *testing.T) {
	ctx := context.Background()
	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
		INSERT INTO config VALUES ('theme', 'light');
		INSERT INTO config VALUES ('sql_only_key', 'from_sql');
	`)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()
	// settings.json overrides SQL config key 'theme' from 'light' -> 'dark'.
	if err := os.WriteFile(filepath.Join(legDir, "settings.json"), []byte(`{"theme":"dark"}`), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep1, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
	if err != nil || !rep1.Reconciliation.Verified {
		t.Fatalf("initial import failed: rep=%+v err=%v", rep1, err)
	}

	// Add an extra post-import config row so ForceReverify enters superset key-set verification!
	if _, err := tdb.Writer().ExecContext(ctx, `INSERT INTO main.config (key, value, updated_at) VALUES ('post_import_extra', 'yes', datetime('now'))`); err != nil {
		t.Fatalf("insert extra config: %v", err)
	}

	rep2, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		ForceReverify: true,
	})
	if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.DBVerified {
		t.Fatalf("P1-D: superset ForceReverify must succeed for settings.json-overridden config keys, got rep=%+v err=%v", rep2, err)
	}

	// Tampering with the overridden key MUST still fail ForceReverify!
	if _, err := tdb.Writer().ExecContext(ctx, `UPDATE main.config SET value = 'tampered' WHERE key = 'theme'`); err != nil {
		t.Fatalf("tamper theme: %v", err)
	}
	if _, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		ForceReverify: true,
	}); !errors.Is(err, ErrReconciliationFailed) {
		t.Fatalf("P1-D: expected ErrReconciliationFailed after tampering overridden config key, got %v", err)
	}
}

func TestP1_E_FastPathRejectsTamperedCopyPlanDigest(t *testing.T) {
	ctx := context.Background()
	legDir := t.TempDir()
	memDir := filepath.Join(legDir, "bots", "bot-1", "memory")
	if err := os.MkdirAll(memDir, 0o755); err != nil {
		t.Fatalf("mkdir memory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(memDir, "MEMORY.md"), []byte("# Important\n"), 0o644); err != nil {
		t.Fatalf("write MEMORY.md: %v", err)
	}
	legDB := filepath.Join(legDir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO pa_bots VALUES ('bot-1', 'Alpha', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep1, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		CopyBotMemory: true,
	})
	if err != nil || !rep1.Reconciliation.Verified {
		t.Fatalf("initial import failed: rep=%+v err=%v", rep1, err)
	}

	// Clean cached fast-path succeeds.
	rep2, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		CopyBotMemory: true,
	})
	if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.CachedMarkerHit {
		t.Fatalf("expected fast-path hit before tampering, got rep=%+v err=%v", rep2, err)
	}

	// Tamper with persisted pending copy plan by emptying bot_ids (and removing migrated file).
	emptyPlan, _ := json.Marshal(pendingCopyPlan{
		Version:           1,
		SnapshotSHA256:    rep1.SourceSHA256,
		BotIDs:            []string{},
		ManagedConnectors: []managedConnectorRef{},
		GroupAttachments:  []pendingAttachmentRef{},
	})
	if _, err := tdb.Writer().ExecContext(ctx, `UPDATE main.config SET value = ? WHERE key = ?`, string(emptyPlan), pendingMarkerPrefix+rep1.SourceSHA256); err != nil {
		t.Fatalf("tamper pending plan: %v", err)
	}
	_ = os.RemoveAll(filepath.Join(targetDir, "bots", "bot-1", "memory"))

	// Cached fast-path MUST reject tampered copy plan via bound PlanSHA256 digest!
	if _, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: legDir,
		TargetDataDir: targetDir,
		CopyBotMemory: true,
	}); !errors.Is(err, ErrReconciliationFailed) {
		t.Fatalf("P1-E: expected ErrReconciliationFailed when persisted copy plan is tampered, got %v", err)
	}
}
