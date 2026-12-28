package sqlite_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func strPtr(s string) *string { return &s }

func expectedLogicalTables(t *testing.T) int {
	t.Helper()
	const count = 63 + 2 // Through 0011, plus pa_connector_recent and pa_connector_refusals.
	if _, err := os.Stat("migrations/0012_pa_requests.sql"); err == nil {
		return count + 2 // pa_requests and pa_front can arrive independently.
	} else if !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return count
}

func openTestDB(t *testing.T) (*sqlite.DB, *bytes.Buffer) {
	t.Helper()
	var logBuf bytes.Buffer
	dbPath := filepath.Join(t.TempDir(), "gian-v2.db")
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
		LogWriter:   &logBuf,
	})
	if err != nil {
		t.Fatalf("sqlite.Open failed: %v", err)
	}
	t.Cleanup(func() {
		_ = db.Close()
	})
	return db, &logBuf
}

func fileSHA256(t *testing.T, p string) string {
	t.Helper()
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read %s: %v", p, err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func explainPlan(t *testing.T, db *sql.DB, query string, args ...any) string {
	t.Helper()
	rows, err := db.Query("EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN failed for %q: %v", query, err)
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatalf("scan explain: %v", err)
		}
		lines = append(lines, detail)
	}
	return strings.Join(lines, "\n")
}

func TestLegacyDatabaseIsolationByteForByteImmutable(t *testing.T) {
	ctx := context.Background()
	legacyPath := filepath.Join(t.TempDir(), "gian.db")

	// Simulate an existing 0.7.x legacy database (with `migrations` & `sessions` tables, no v2 marker).
	rawDB, err := sql.Open("sqlite3", legacyPath)
	if err != nil {
		t.Fatalf("open legacy fixture: %v", err)
	}
	_, err = rawDB.Exec(`
		CREATE TABLE migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));
		INSERT INTO migrations (filename) VALUES ('001_initial.sql'), ('121_im_translation.sql');
		CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT);
		INSERT INTO sessions (id, name) VALUES ('legacy-s1', 'Keep Me Untouched');
	`)
	if err != nil {
		t.Fatalf("seed legacy fixture: %v", err)
	}
	if err := rawDB.Close(); err != nil {
		t.Fatalf("close legacy fixture: %v", err)
	}

	beforeHash := fileSHA256(t, legacyPath)

	// Attempt to open the legacy DB with Go Host v2 storage engine.
	_, err = sqlite.Open(ctx, sqlite.Options{Path: legacyPath})
	if !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase, got: %v", err)
	}

	// Verify zero WAL/SHM sidecars were created and file SHA-256 is byte-for-byte identical.
	if _, statErr := os.Stat(legacyPath + "-wal"); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("legacy DB must not have -wal sidecar created")
	}
	afterHash := fileSHA256(t, legacyPath)
	if beforeHash != afterHash {
		t.Fatalf("legacy database was mutated! before=%s after=%s", beforeHash, afterHash)
	}
}

func TestLegacyWALOnlyAndEmptyForeignDBFailClosedByteImmutable(t *testing.T) {
	ctx := context.Background()

	// 1. WAL-only legacy DB: committed table lives ONLY in -wal (uncheckpointed main file).
	walDir := t.TempDir()
	walDBPath := filepath.Join(walDir, "legacy-wal.db")
	rawDB, err := sql.Open("sqlite3", walDBPath)
	if err != nil {
		t.Fatalf("open wal fixture: %v", err)
	}
	if _, err := rawDB.Exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA wal_autocheckpoint = 0;
		CREATE TABLE legacy_only_in_wal (id TEXT PRIMARY KEY);
		INSERT INTO legacy_only_in_wal (id) VALUES ('row-1');
	`); err != nil {
		t.Fatalf("seed wal fixture: %v", err)
	}
	// Copy main + -wal while open (before Close auto-checkpoints) into a clean test dir
	// so main file is genuinely uncheckpointed and -shm does not exist in target dir!
	snapDir := t.TempDir()
	snapMain := filepath.Join(snapDir, "legacy-wal.db")
	snapWAL := snapMain + "-wal"
	mainBytes, err := os.ReadFile(walDBPath)
	if err != nil {
		t.Fatalf("read wal main: %v", err)
	}
	walBytes, err := os.ReadFile(walDBPath + "-wal")
	if err != nil || len(walBytes) == 0 {
		t.Fatalf("expected non-empty -wal file, len=%d err=%v", len(walBytes), err)
	}
	_ = rawDB.Close()

	if err := os.WriteFile(snapMain, mainBytes, 0o600); err != nil {
		t.Fatalf("write snap main: %v", err)
	}
	if err := os.WriteFile(snapWAL, walBytes, 0o600); err != nil {
		t.Fatalf("write snap wal: %v", err)
	}

	mainHashBefore := fileSHA256(t, snapMain)
	walHashBefore := fileSHA256(t, snapWAL)

	if _, err := sqlite.Open(ctx, sqlite.Options{Path: snapMain}); !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase for WAL-only legacy DB, got: %v", err)
	}
	if _, statErr := os.Stat(snapMain + "-shm"); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("WAL-only probe must NOT create -shm in source dir")
	}
	if fileSHA256(t, snapMain) != mainHashBefore || fileSHA256(t, snapWAL) != walHashBefore {
		t.Fatalf("WAL-only legacy DB or -wal was mutated!")
	}

	// 2. Existing empty foreign SQLite DB (application_id == 0, 0 tables) MUST fail closed.
	emptyForeignPath := filepath.Join(t.TempDir(), "foreign-empty.db")
	fDB, err := sql.Open("sqlite3", emptyForeignPath)
	if err != nil {
		t.Fatalf("open empty foreign db: %v", err)
	}
	if _, err := fDB.Exec(`PRAGMA user_version = 1;`); err != nil {
		t.Fatalf("init empty foreign db: %v", err)
	}
	_ = fDB.Close()
	emptyHashBefore := fileSHA256(t, emptyForeignPath)
	if _, err := sqlite.Open(ctx, sqlite.Options{Path: emptyForeignPath}); !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase for empty foreign DB, got: %v", err)
	}
	if fileSHA256(t, emptyForeignPath) != emptyHashBefore {
		t.Fatalf("empty foreign DB was mutated!")
	}

	// 3. Reopening a genuine gian-v2.db that has an active uncheckpointed -wal succeeds cleanly.
	v2Dir := t.TempDir()
	v2Path := filepath.Join(v2Dir, "gian-v2.db")
	d1, err := sqlite.Open(ctx, sqlite.Options{Path: v2Path, LogWriter: &bytes.Buffer{}})
	if err != nil {
		t.Fatalf("open v2 db: %v", err)
	}
	if _, err := d1.Writer().ExecContext(ctx, `PRAGMA wal_autocheckpoint = 0;`); err != nil {
		t.Fatalf("disable autocheckpoint: %v", err)
	}
	if err := d1.Settings().SetRaw(ctx, "wal_probe_key", "wal_probe_val"); err != nil {
		t.Fatalf("write row into wal: %v", err)
	}
	// Open a second handle while -wal is actively populated.
	d2, err := sqlite.Open(ctx, sqlite.Options{Path: v2Path, LogWriter: &bytes.Buffer{}})
	if err != nil {
		_ = d1.Close()
		t.Fatalf("reopen genuine gian-v2.db with active -wal failed: %v", err)
	}
	val, ok, err := d2.Settings().GetRaw(ctx, "wal_probe_key")
	_ = d2.Close()
	_ = d1.Close()
	if err != nil || !ok || val != "wal_probe_val" {
		t.Fatalf("expected reopened v2 db to read active WAL value, ok=%v val=%q err=%v", ok, val, err)
	}
}

func TestSearchWorkspaceClearCompositeFKAndGrokProxyNull(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()

	// Verify the exact inventory, excluding internal FTS5 shadow tables.
	var logicalTables int
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*) FROM sqlite_master
		WHERE type = 'table'
		  AND name NOT LIKE 'sqlite_%'
		  AND name NOT LIKE 'search_fts_%'
	`).Scan(&logicalTables); err != nil {
		t.Fatalf("count tables: %v", err)
	}
	if want := expectedLogicalTables(t); logicalTables != want {
		t.Fatalf("expected exactly %d logical tables, got %d", want, logicalTables)
	}

	// Grok resolves proxy: "grok", Codex resolves proxy: "codex".
	grokDTO := (storage.Agent{ID: "a-grok", Name: "Grok", PluginID: "grok", Executor: "grok", Enabled: true}).ToUserAgentStatus()
	if grokDTO.Proxy == nil || *grokDTO.Proxy != "grok" {
		t.Fatalf("expected grok proxy='grok', got %v", grokDTO.Proxy)
	}
	codexDTO := (storage.Agent{ID: "a-codex", Name: "Codex", PluginID: "codex", Executor: "codex", Enabled: true}).ToUserAgentStatus()
	if codexDTO.Proxy == nil || *codexDTO.Proxy != "codex" {
		t.Fatalf("expected codex proxy='codex', got %v", codexDTO.Proxy)
	}

	// P1-12: Composite FK (session_id, turn_id) + workspace_id cleared on workspace deletion.
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "Temp WS", Path: "/tmp/ws-search"})
	if err != nil {
		t.Fatalf("create ws: %v", err)
	}
	s1, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: &ws.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("create s1: %v", err)
	}
	s2, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: &ws.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("create s2: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number) VALUES ('turn-s1', ?, 1)`, s1.ID); err != nil {
		t.Fatalf("insert turn: %v", err)
	}

	// Cross-session turn_id MUST be rejected by composite FK!
	if err := db.Search().Upsert(ctx, storage.SearchDocument{
		DocumentID:  "bad-cross-turn",
		Kind:        "message",
		WorkspaceID: ws.ID,
		SessionID:   s2.ID,
		TurnID:      "turn-s1",
		Title:       "Bad",
		Body:        "cross session turn reference",
	}); !errors.Is(err, storage.ErrInvalid) {
		t.Fatalf("expected ErrInvalid on cross-session search_documents turn_id, got: %v", err)
	}

	// Valid document referencing ws + s1 + turn-s1 succeeds.
	if err := db.Search().Upsert(ctx, storage.SearchDocument{
		DocumentID:  "good-doc",
		Kind:        "message",
		WorkspaceID: ws.ID,
		SessionID:   s1.ID,
		TurnID:      "turn-s1",
		Title:       "Good",
		Body:        "workspace deletion synchronization token",
	}); err != nil {
		t.Fatalf("upsert valid search doc: %v", err)
	}

	// Deleting workspace MUST clear search_documents.workspace_id to NULL while keeping the doc searchable.
	if err := db.Workspaces().Delete(ctx, ws.ID); err != nil {
		t.Fatalf("delete ws: %v", err)
	}
	hits, _, err := db.Search().Query(ctx, storage.SearchQuery{Query: "synchronization"})
	if err != nil || len(hits) != 1 || hits[0].WorkspaceID != "" {
		t.Fatalf("expected surviving search doc with cleared workspace_id, got hits=%+v err=%v", hits, err)
	}
}

func TestOpenSelfTestMigrationsCompositeFKAndArtifactOrphanGC(t *testing.T) {
	db, logBuf := openTestDB(t)
	ctx := context.Background()

	if !strings.Contains(logBuf.String(), "[gian] applied migration 0001_init.sql\n") {
		t.Fatalf("expected migration log marker, got: %q", logBuf.String())
	}

	// Verify reader pool enforces query_only=ON.
	if _, err := db.Reader().ExecContext(ctx, `INSERT INTO config (key, value) VALUES ('bad', '1')`); err == nil {
		t.Fatalf("expected reader pool to reject write under query_only=ON")
	}

	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "Main", Path: "/tmp/ws-main"})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	s1, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: &ws.ID, Executor: "codex", Name: strPtr("S1")})
	if err != nil {
		t.Fatalf("create s1: %v", err)
	}
	s2, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: &ws.ID, Executor: "codex", Name: strPtr("S2")})
	if err != nil {
		t.Fatalf("create s2: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number) VALUES ('t1', ?, 1)`, s1.ID); err != nil {
		t.Fatalf("insert turn: %v", err)
	}

	// P1-13: Cross-session event ownership MUST be rejected by composite FK (session_id, turn_id).
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO events (id, session_id, turn_id, call_id, type, data)
		VALUES ('e-cross', ?, 't1', 'c1', 'state.turn-started', '{}')
	`, s2.ID); err == nil {
		t.Fatalf("expected composite FK violation when inserting event for s2 referencing s1's turn t1")
	}

	// Valid events auto-assign monotonic per-session sequences.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO events (id, session_id, turn_id, call_id, type, data)
		VALUES ('e1', ?, 't1', 'c1', 'state.turn-started', '{}'),
		       ('e2', ?, 't1', 'c2', 'state.turn-completed', '{}')
	`, s1.ID, s1.ID); err != nil {
		t.Fatalf("insert events: %v", err)
	}
	var seq1, seq2 int
	_ = db.Reader().QueryRowContext(ctx, `SELECT sequence FROM events WHERE id = 'e1'`).Scan(&seq1)
	_ = db.Reader().QueryRowContext(ctx, `SELECT sequence FROM events WHERE id = 'e2'`).Scan(&seq2)
	if seq1 != 1 || seq2 != 2 {
		t.Fatalf("expected auto-assigned sequences 1 and 2, got %d and %d", seq1, seq2)
	}

	// P1-13: Artifact orphan GC on BOTH link reassignment (UPDATE) and deletion (DELETE).
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO event_artifacts (id, mime_type, format, encoding, byte_length, stored_size, chunk_count)
		VALUES ('sha256:old', 'text/plain', 'text', 'identity', 3, 3, 1),
		       ('sha256:new', 'text/plain', 'text', 'identity', 3, 3, 1)
	`); err != nil {
		t.Fatalf("insert artifacts: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO event_artifact_links (event_id, artifact_id, path) VALUES ('e1', 'sha256:old', '$payload')
	`); err != nil {
		t.Fatalf("insert link: %v", err)
	}
	// Reassign link to sha256:new -> sha256:old must be garbage-collected by UPDATE trigger.
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE event_artifact_links SET artifact_id = 'sha256:new' WHERE event_id = 'e1' AND path = '$payload'
	`); err != nil {
		t.Fatalf("reassign artifact link: %v", err)
	}
	var oldCount, newCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifacts WHERE id = 'sha256:old'`).Scan(&oldCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifacts WHERE id = 'sha256:new'`).Scan(&newCount)
	if oldCount != 0 || newCount != 1 {
		t.Fatalf("expected old artifact GC'd on UPDATE (old=%d, new=%d)", oldCount, newCount)
	}

	// P0-3: Deleting workspace MUST preserve sessions (as Unfiled, workspace_id=NULL), turns, events, and artifacts!
	if err := db.Workspaces().Delete(ctx, ws.ID); err != nil {
		t.Fatalf("delete workspace: %v", err)
	}
	survived, err := db.Sessions().Get(ctx, s1.ID)
	if err != nil {
		t.Fatalf("expected session to survive workspace deletion: %v", err)
	}
	if survived.WorkspaceID != nil {
		t.Fatalf("expected session workspace_id to become NULL (Unfiled), got %q", *survived.WorkspaceID)
	}
	var turnCount, eventCount, artCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE id = 't1'`).Scan(&turnCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM events WHERE session_id = ?`, s1.ID).Scan(&eventCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifacts WHERE id = 'sha256:new'`).Scan(&artCount)
	if turnCount != 1 || eventCount != 2 || artCount != 1 {
		t.Fatalf("workspace deletion lost data: turns=%d events=%d artifacts=%d", turnCount, eventCount, artCount)
	}

	// Deleting event e1 cleans up sha256:new via DELETE trigger.
	if _, err := db.Writer().ExecContext(ctx, `DELETE FROM events WHERE id = 'e1'`); err != nil {
		t.Fatalf("delete event: %v", err)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifacts WHERE id = 'sha256:new'`).Scan(&artCount)
	if artCount != 0 {
		t.Fatalf("expected sha256:new GC'd on event delete, got %d", artCount)
	}

	// P1-14: Checkpoint succeeds cleanly when idle.
	if err := db.Checkpoint(ctx); err != nil {
		t.Fatalf("checkpoint failed: %v", err)
	}

	// Reopen same database and confirm migration does not re-run.
	dbPath := filepath.Join(t.TempDir(), "reopen-v2.db")
	var buf1, buf2 bytes.Buffer
	d1, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath, LogWriter: &buf1})
	if err != nil {
		t.Fatalf("open 1: %v", err)
	}
	if err := d1.Checkpoint(ctx); err != nil {
		t.Fatalf("checkpoint 1: %v", err)
	}
	_ = d1.Close()

	d2, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath, LogWriter: &buf2})
	if err != nil {
		t.Fatalf("open 2: %v", err)
	}
	defer d2.Close()
	if buf2.Len() != 0 {
		t.Fatalf("expected zero migrations on reopen, got: %q", buf2.String())
	}
}

func TestSettingsRepoStrictValidationAndPersistedPort(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "settings-v2.db")
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
		PortFromEnv: false,
		LogWriter:   &bytes.Buffer{},
	})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	cfg, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("Load defaults: %v", err)
	}
	if cfg.AppearanceMode != "system" || cfg.SkinLight != "default-light" || cfg.SkinDark != "default-dark" ||
		cfg.SidebarTranslucency != nil || cfg.FrameOpacity != nil ||
		cfg.Theme != "system" || cfg.Accent != "ember" || cfg.SystemLightTheme != "warm" ||
		cfg.ChatFontSize != 15 || cfg.Port != 8990 {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}

	// Persisted port takes effect when PortFromEnv is false.
	patched, err := db.Settings().Patch(ctx, map[string]any{
		"port":  9123,
		"theme": "dark",
		"shortcuts": map[string]any{
			"commandPalette": "mod+shift+p",
		},
		"keymap": map[string]any{
			"preset":   "default",
			"bindings": map[string]any{"app.quickSwitcher": "mod+k", "session.later": nil, "channel.create": "mod+shift+c"},
		},
	})
	if err != nil {
		t.Fatalf("valid patch failed: %v", err)
	}
	if patched.Port != 9123 || patched.Theme != "dark" {
		t.Fatalf("expected persisted port=9123 theme=dark, got %+v", patched)
	}

	// Reopen with PortFromEnv=true -> env port overrides DB port.
	dbEnv, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 8999,
		PortFromEnv: true,
		LogWriter:   &bytes.Buffer{},
	})
	if err != nil {
		t.Fatalf("reopen with env port: %v", err)
	}
	defer dbEnv.Close()
	cfgEnv, _ := dbEnv.Settings().Load(ctx)
	if shortcut := cfgEnv.Keymap.Bindings["channel.create"]; shortcut == nil || *shortcut != "mod+shift+c" {
		t.Fatal("channel.create shortcut not persisted")
	}
	if cfgEnv.Port != 8999 {
		t.Fatalf("expected env port 8999 to win over persisted 9123, got %d", cfgEnv.Port)
	}

	// P1-9 strict nested PATCH rejections:
	invalidPatches := []struct {
		name  string
		patch map[string]any
	}{
		{"tools null", map[string]any{"tools": nil}},
		{"tools empty object", map[string]any{"tools": map[string]any{}}},
		{"tools unknown key", map[string]any{"tools": map[string]any{"extra": true}}},
		{"unknown shortcut action", map[string]any{"shortcuts": map[string]any{"fakeAction": "mod+k"}}},
		{"invalid shortcut combo", map[string]any{"shortcuts": map[string]any{"commandPalette": "mod+shift"}}},
		{"unknown keymap command", map[string]any{"keymap": map[string]any{"preset": "default", "bindings": map[string]any{"fake.cmd": "mod+k"}}}},
		{"unavailable terminal shell", map[string]any{"terminal": map[string]any{
			"font_family": "jetbrains-mono", "font_size": 13, "line_height": 1.2,
			"cursor_style": "block", "cursor_blink": true, "scrollback_lines": 5000,
			"shell": "/nonexistent/fake-shell", "start_directory": "context",
		}}},
	}
	for _, tc := range invalidPatches {
		if _, err := db.Settings().Patch(ctx, tc.patch); !errors.Is(err, storage.ErrInvalid) {
			t.Errorf("case %q: expected ErrInvalid, got %v", tc.name, err)
		}
	}
}

func TestWorkspaceSessionOptimisticRevisionArchiveFilterAndExplainPlan(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()

	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "Alpha", Path: "/repos/alpha"})
	if err != nil {
		t.Fatalf("create ws: %v", err)
	}

	// Optimistic revision mismatch on workspace Update -> ErrConflict.
	if _, err := db.Workspaces().Update(ctx, ws.ID, strPtr("Stale"), nil, 99); !errors.Is(err, storage.ErrConflict) {
		t.Fatalf("expected ErrConflict on stale workspace revision, got %v", err)
	}
	ws, err = db.Workspaces().Update(ctx, ws.ID, strPtr("Alpha v2"), nil, ws.Revision)
	if err != nil || ws.Revision != 2 {
		t.Fatalf("expected workspace rev 2, got %+v err=%v", ws, err)
	}

	// Unfiled session creation (WorkspaceID == nil) succeeds.
	unfiled, err := db.Sessions().Create(ctx, storage.Session{
		WorkspaceID: nil,
		Executor:    "claude",
		Name:        strPtr("Unfiled Chat"),
	})
	if err != nil || unfiled.WorkspaceID != nil {
		t.Fatalf("create unfiled session failed: %+v err=%v", unfiled, err)
	}

	activeSess, err := db.Sessions().Create(ctx, storage.Session{
		WorkspaceID: &ws.ID,
		Executor:    "codex",
		Name:        strPtr("Active Chat"),
	})
	if err != nil {
		t.Fatalf("create active session: %v", err)
	}

	// Archive unfiled session with revision check.
	if _, err := db.Sessions().SetArchived(ctx, unfiled.ID, true, 42); !errors.Is(err, storage.ErrConflict) {
		t.Fatalf("expected ErrConflict on stale SetArchived revision, got %v", err)
	}
	archivedSess, err := db.Sessions().SetArchived(ctx, unfiled.ID, true, unfiled.Revision)
	if err != nil || !archivedSess.Archived || archivedSess.Revision != 2 {
		t.Fatalf("SetArchived failed: %+v err=%v", archivedSess, err)
	}

	// P1-7: 3-state archive filter semantics.
	onlyActive, err := db.Sessions().List(ctx, storage.SessionArchiveActive)
	if err != nil || len(onlyActive) != 1 || onlyActive[0].ID != activeSess.ID {
		t.Fatalf("active filter mismatch: %+v err=%v", onlyActive, err)
	}
	onlyArchived, err := db.Sessions().List(ctx, storage.SessionArchiveArchivedOnly)
	if err != nil || len(onlyArchived) != 1 || onlyArchived[0].ID != archivedSess.ID {
		t.Fatalf("archived-only filter mismatch: %+v err=%v", onlyArchived, err)
	}
	allSessions, err := db.Sessions().List(ctx, storage.SessionArchiveAll)
	if err != nil || len(allSessions) != 2 {
		t.Fatalf("all filter mismatch: %+v err=%v", allSessions, err)
	}

	// P2-3: Active session ordering query uses idx_sessions_active_order without temp B-tree!
	plan := explainPlan(t, db.Reader(), `SELECT id FROM sessions WHERE archived = 0 ORDER BY pinned DESC, sort_order ASC, created_at DESC`)
	if strings.Contains(strings.ToUpper(plan), "USE TEMP B-TREE") {
		t.Fatalf("active session query unexpectedly used TEMP B-TREE:\n%s", plan)
	}
	if !strings.Contains(plan, "idx_sessions_active_order") {
		t.Fatalf("expected idx_sessions_active_order in query plan, got:\n%s", plan)
	}
}

func TestSearchRepoRowidFTS5ExplainPlanReplacementAndCascade(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()

	sess, err := db.Sessions().Create(ctx, storage.Session{Executor: "codex", Name: strPtr("Search Target")})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}

	if err := db.Search().Upsert(ctx, storage.SearchDocument{
		DocumentID: "doc-sess-1",
		Kind:       "message",
		SessionID:  sess.ID,
		Title:      "Architecture",
		Body:       "Original subsystem token alphaomega",
	}); err != nil {
		t.Fatalf("upsert doc: %v", err)
	}

	// Replacement updates search_fts without leaving stale trigram postings.
	if err := db.Search().Upsert(ctx, storage.SearchDocument{
		DocumentID: "doc-sess-1",
		Kind:       "message",
		SessionID:  sess.ID,
		Title:      "Architecture",
		Body:       "Updated subsystem token betagamma",
	}); err != nil {
		t.Fatalf("replace doc: %v", err)
	}
	staleHits, _, err := db.Search().Query(ctx, storage.SearchQuery{Query: "alphaomega"})
	if err != nil || len(staleHits) != 0 {
		t.Fatalf("expected 0 stale hits after replacement, got %+v err=%v", staleHits, err)
	}
	freshHits, strategy, err := db.Search().Query(ctx, storage.SearchQuery{Query: "betagamma"})
	if err != nil || strategy != "trigram" || len(freshHits) != 1 || freshHits[0].DocumentID != "doc-sess-1" {
		t.Fatalf("expected fresh trigram hit, hits=%+v strategy=%q err=%v", freshHits, strategy, err)
	}

	// P1-12: Assert EXPLAIN QUERY PLAN uses indexed integer rowid lookup and no full FTS scan.
	queryPlan := explainPlan(t, db.Reader(), `
		SELECT d.document_id FROM search_fts
		JOIN search_documents d ON d.id = search_fts.rowid
		WHERE search_fts MATCH ?
	`, `"betagamma"`)
	if !strings.Contains(queryPlan, "SCAN search_fts VIRTUAL TABLE INDEX") || !strings.Contains(queryPlan, "SEARCH d USING INTEGER PRIMARY KEY (rowid=?)") {
		t.Fatalf("unexpected FTS5 query plan:\n%s", queryPlan)
	}
	delPlan := explainPlan(t, db.Writer(), `DELETE FROM search_documents WHERE document_id = ?`, "doc-sess-1")
	if !strings.Contains(delPlan, "SEARCH search_documents USING INDEX sqlite_autoindex_search_documents") {
		t.Fatalf("expected indexed delete on search_documents, got:\n%s", delPlan)
	}

	// Rollback test: rolled-back insert leaves zero FTS residue.
	tx, err := db.Writer().BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO search_documents (document_id, kind, normalized) VALUES ('doc-rb', 'message', 'rollbackonlytoken')
	`); err != nil {
		t.Fatalf("insert in tx: %v", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatalf("rollback tx: %v", err)
	}
	rbHits, _, err := db.Search().Query(ctx, storage.SearchQuery{Query: "rollbackonlytoken"})
	if err != nil || len(rbHits) != 0 {
		t.Fatalf("expected 0 hits after rollback, got %+v err=%v", rbHits, err)
	}

	// Cascade delete: deleting session automatically cascades search_documents AND triggers search_fts rowid cleanup.
	if err := db.Sessions().Delete(ctx, sess.ID); err != nil {
		t.Fatalf("delete session: %v", err)
	}
	afterCascade, _, err := db.Search().Query(ctx, storage.SearchQuery{Query: "betagamma"})
	if err != nil || len(afterCascade) != 0 {
		t.Fatalf("expected 0 FTS hits after session cascade delete, got %+v err=%v", afterCascade, err)
	}
}

func TestConcurrentReadsAndWrites(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := range 10 {
				key := "k-" + string(rune('a'+idx)) + "-" + string(rune('0'+j))
				if err := db.Settings().SetRaw(ctx, key, "val"); err != nil {
					t.Errorf("SetRaw failed: %v", err)
					return
				}
				if _, err := db.Settings().Load(ctx); err != nil {
					t.Errorf("Load failed: %v", err)
					return
				}
			}
		}(i)
	}
	wg.Wait()
}

// TestParentV2SchemaUpgradeMigration0002 simulates a database created at parent commit
// e3da3041 (only 0001_init.sql applied) and verifies that sqlite.Open cleanly applies
// 0002_inbox_and_search_upgrade.sql, migrating inbox_items, creating inbox_meta, and
// enforcing the upgraded search_documents constraints and workspace clear trigger (P1-2).
func TestParentV2SchemaUpgradeMigration0002(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "parent-v2.db")

	raw, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatalf("open raw parent db: %v", err)
	}
	initSQL, err := os.ReadFile("migrations/0001_init.sql")
	if err != nil {
		_ = raw.Close()
		t.Fatalf("read embedded 0001_init.sql: %v", err)
	}
	setupStmts := []string{
		`PRAGMA journal_mode = WAL;`,
		`PRAGMA foreign_keys = ON;`,
		`PRAGMA application_id = 1195919154;`,
		`CREATE TABLE host_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
		`INSERT INTO host_schema_meta (key, value) VALUES ('schema_family', 'gian-host-go-v2');`,
		`CREATE TABLE host_schema_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`,
		string(initSQL),
		`INSERT INTO host_schema_migrations (filename) VALUES ('0001_init.sql');`,
		`INSERT INTO workspaces (id, name, path) VALUES ('ws-parent', 'Parent WS', '/repos/parent');`,
		`INSERT INTO sessions (id, workspace_id, executor, name) VALUES ('sess-parent', 'ws-parent', 'codex', 'Parent Chat');`,
		`INSERT INTO inbox_items (id, generation, revision, kind, status, read, terminal, target_json, payload_json) VALUES (
			'inbox-parent-1', 2, 5, 'session.approval', 'pending', 0, 0,
			'{"type":"session","session_id":"sess-parent","turn":1,"interaction_id":"int-p1"}',
			'{"kind":"session.approval","interaction_id":"int-p1","category":"command"}'
		);`,
		// P1-2: Parent e3da3041 pairing row using original default payload_json='{}'.
		`INSERT INTO inbox_items (id, generation, revision, kind, status, read, terminal, target_json, payload_json) VALUES (
			'inbox-parent-pairing-empty', 1, 2, 'system.pairing', 'pending', 0, 0,
			'{"type":"pairing","request_id":"pair-req-7"}',
			'{}'
		);`,
		// P2-2: Parent e3da3041 row with terminal=1 and status='pending' MUST stay terminal (never reappear pending!).
		`INSERT INTO inbox_items (id, generation, revision, kind, status, read, terminal, target_json, payload_json) VALUES (
			'inbox-parent-term-pending', 1, 3, 'system.pairing', 'pending', 0, 1,
			'{"type":"pairing","request_id":"pair-req-closed"}',
			'{}'
		);`,
		`INSERT INTO search_documents (document_id, kind, workspace_id, session_id, title, body, normalized) VALUES (
			'doc-parent-1', 'message', 'ws-parent', 'sess-parent', 'Parent', 'legacy parent search token', 'parent legacy parent search token'
		);`,
	}
	for _, stmt := range setupStmts {
		if _, err := raw.ExecContext(ctx, stmt); err != nil {
			_ = raw.Close()
			t.Fatalf("seed parent e3da3041 db failed: %v", err)
		}
	}
	_ = raw.Close()

	var logBuf bytes.Buffer
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 3000,
		LogWriter:   &logBuf,
	})
	if err != nil {
		t.Fatalf("Open parent e3da3041 db failed: %v", err)
	}
	defer db.Close()

	if !strings.Contains(logBuf.String(), "[gian] applied migration 0002_inbox_and_search_upgrade.sql\n") {
		t.Fatalf("expected 0002 migration log marker, got: %q", logBuf.String())
	}

	// Upgraded inbox_items must project cleanly into a valid InboxSyncSnapshot!
	// Expect 2 pending items (inbox-parent-1 + inbox-parent-pairing-empty); terminal=1 row MUST NOT be pending (P2-2)!
	snap, err := db.Inbox().Snapshot(ctx, 50)
	if err != nil {
		t.Fatalf("Inbox().Snapshot after 0002 upgrade failed: %v", err)
	}
	if snap.InboxRevision != 5 || snap.PendingCount != 2 || len(snap.Items) != 2 {
		t.Fatalf("unexpected upgraded inbox snapshot: %+v", snap)
	}
	// Verify legacy default payload_json='{}' was synthesized into valid public display AND preserved separately (P1-2).
	var legacyPreserved sql.NullString
	if err := db.Reader().QueryRowContext(ctx, `SELECT legacy_payload_json FROM inbox_items WHERE id = 'inbox-parent-pairing-empty'`).Scan(&legacyPreserved); err != nil || !legacyPreserved.Valid || legacyPreserved.String != "{}" {
		t.Fatalf("expected raw legacy_payload_json='{}' preserved, got valid=%v val=%q err=%v", legacyPreserved.Valid, legacyPreserved.String, err)
	}
	// Verify terminal=1, status='pending' parent row stayed terminal (P2-2).
	ctrl, err := db.Inbox().LookupAttentionControl(ctx, []storage.AttentionLookupRef{{ID: "inbox-parent-term-pending", Generation: 1}})
	if err != nil || len(ctrl) != 1 || !ctrl[0].Terminal || ctrl[0].Read {
		t.Fatalf("expected migrated terminal=1/pending row to be terminal=true, read=false; got %+v err=%v", ctrl, err)
	}

	// Upgraded search_documents must clear workspace_id on workspace deletion AND stay searchable!
	if err := db.Workspaces().Delete(ctx, "ws-parent"); err != nil {
		t.Fatalf("delete upgraded workspace: %v", err)
	}
	hits, _, err := db.Search().Query(ctx, storage.SearchQuery{Query: "legacy"})
	if err != nil || len(hits) != 1 || hits[0].WorkspaceID != "" {
		t.Fatalf("expected upgraded search doc with cleared workspace_id, hits=%+v err=%v", hits, err)
	}
}

// TestParent9b493efaSchemaUpgradeMigration0002 verifies P1-1: upgrading a real database
// created at immediate parent commit 9b493efa (where inbox_items already has source_kind,
// unread, display_json, actions_json, and NO kind/payload_json/read_generation) succeeds cleanly!
func TestParent9b493efaSchemaUpgradeMigration0002(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "parent-9b493efa.db")

	raw, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatalf("open raw 9b493efa db: %v", err)
	}
	initSQL, err := os.ReadFile("migrations/0001_init.sql")
	if err != nil {
		_ = raw.Close()
		t.Fatalf("read 0001_init.sql: %v", err)
	}
	// Seed base 0001 tables, then swap inbox_items & search_documents to exact 9b493efa schema!
	setupStmts := []string{
		`PRAGMA journal_mode = WAL;`,
		`PRAGMA foreign_keys = ON;`,
		`PRAGMA application_id = 1195919154;`,
		`CREATE TABLE host_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
		`INSERT INTO host_schema_meta (key, value) VALUES ('schema_family', 'gian-host-go-v2');`,
		`CREATE TABLE host_schema_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`,
		string(initSQL),
		`DROP TABLE inbox_items;`,
		`CREATE TABLE inbox_items (
			id              TEXT PRIMARY KEY,
			source_kind     TEXT NOT NULL,
			status          TEXT NOT NULL DEFAULT 'pending',
			generation      INTEGER NOT NULL DEFAULT 1,
			revision        INTEGER NOT NULL DEFAULT 1,
			unread          INTEGER NOT NULL DEFAULT 1,
			read_at         TEXT,
			title           TEXT NOT NULL DEFAULT '',
			summary         TEXT NOT NULL DEFAULT '',
			target_json     TEXT NOT NULL,
			display_json    TEXT NOT NULL,
			actions_json    TEXT NOT NULL DEFAULT '[]',
			skipped_version TEXT,
			created_at      TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
			closed_at       TEXT
		);`,
		`CREATE INDEX idx_inbox_items_status ON inbox_items(status, unread, updated_at DESC);`,
		`INSERT INTO host_schema_migrations (filename) VALUES ('0001_init.sql');`,
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, read_at, title, summary, target_json, display_json, actions_json) VALUES (
			'inbox-9b-1', 'system.pairing', 'pending', 3, 7, 1, NULL, 'Pair Device', 'Confirm pairing',
			'{"type":"pairing","request_id":"req-9b"}',
			'{"kind":"system.pairing","request_id":"req-9b"}',
			'["approve","reject"]'
		);`,
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, read_at, title, summary, target_json, display_json, actions_json, closed_at) VALUES (
			'inbox-9b-read', 'system.pairing', 'resolved', 2, 4, 0, '2026-12-13T10:00:00Z', 'Paired', 'Done',
			'{"type":"pairing","request_id":"req-9b-done"}',
			'{"kind":"system.pairing","request_id":"req-9b-done"}',
			'["open"]', '2026-12-13T10:00:00Z'
		);`,
		// P2-2: Inconsistent 9b493efa row with unread=0 and read_at=NULL MUST normalize consistently!
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, read_at, title, summary, target_json, display_json, actions_json) VALUES (
			'inbox-9b-inconsistent', 'system.pairing', 'pending', 1, 2, 0, NULL, 'Inconsistent Read', 'No read_at',
			'{"type":"pairing","request_id":"req-9b-inc"}',
			'{"kind":"system.pairing","request_id":"req-9b-inc"}',
			'["open"]'
		);`,
	}
	for _, stmt := range setupStmts {
		if _, err := raw.ExecContext(ctx, stmt); err != nil {
			_ = raw.Close()
			t.Fatalf("seed 9b493efa db failed: %v", err)
		}
	}
	_ = raw.Close()

	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 3000,
		LogWriter:   &bytes.Buffer{},
	})
	if err != nil {
		t.Fatalf("Open 9b493efa parent db failed: %v", err)
	}
	defer db.Close()

	snap, err := db.Inbox().Snapshot(ctx, 50)
	if err != nil || snap.PendingCount != 2 || len(snap.Items) != 2 || snap.InboxRevision != 7 {
		t.Fatalf("unexpected 9b493efa upgraded snapshot: %+v err=%v", snap, err)
	}
	ctrl, err := db.Inbox().LookupAttentionControl(ctx, []storage.AttentionLookupRef{
		{ID: "inbox-9b-1", Generation: 3},
		{ID: "inbox-9b-read", Generation: 2},
		{ID: "inbox-9b-inconsistent", Generation: 1},
	})
	if err != nil || len(ctrl) != 3 || ctrl[0].Read || ctrl[0].Terminal || !ctrl[1].Read || !ctrl[1].Terminal || ctrl[2].Read || ctrl[2].Terminal {
		t.Fatalf("unexpected 9b493efa upgraded attention control: %+v err=%v", ctrl, err)
	}
	// P2-2: Every migrated row's Snapshot.Unread MUST agree with LookupAttentionControl.Read AND re-Upsert cleanly!
	for _, it := range snap.Items {
		if it.ID == "inbox-9b-inconsistent" && !it.Unread {
			t.Fatalf("expected migrated unread=0/read_at=NULL row to normalize to Unread=true, got %+v", it)
		}
		if err := db.Inbox().Upsert(ctx, it); err != nil {
			t.Fatalf("re-upserting migrated 9b493efa row %q failed: %v", it.ID, err)
		}
	}
}

// TestParent307867c1Migration0003RepairStrippingWhitespaceAndReadConsistency covers
// Round 5 P1-1, P1-2, P2-1, and P2-2 end-to-end on an actual 307867c1 schema where
// BOTH 0001_init.sql and 0002_inbox_and_search_upgrade.sql were already applied.
func TestParent307867c1Migration0003RepairStrippingWhitespaceAndReadConsistency(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "parent-307867c1.db")

	raw, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatalf("open raw 307867c1 db: %v", err)
	}
	initSQL, err := os.ReadFile("migrations/0001_init.sql")
	if err != nil {
		_ = raw.Close()
		t.Fatalf("read 0001_init.sql: %v", err)
	}
	// Exact 307867c1 schema: 0001 + 0002 already recorded, inbox_items has read_generation
	// but NO legacy_payload_json, and inbox_meta exists.
	setupStmts := []string{
		`PRAGMA journal_mode = WAL;`,
		`PRAGMA foreign_keys = ON;`,
		`PRAGMA application_id = 1195919154;`,
		`CREATE TABLE host_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
		`INSERT INTO host_schema_meta (key, value) VALUES ('schema_family', 'gian-host-go-v2');`,
		`CREATE TABLE host_schema_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`,
		string(initSQL),
		`DROP TABLE inbox_items;`,
		`CREATE TABLE inbox_items (
			id              TEXT PRIMARY KEY,
			source_kind     TEXT NOT NULL,
			status          TEXT NOT NULL DEFAULT 'pending',
			generation      INTEGER NOT NULL DEFAULT 1,
			revision        INTEGER NOT NULL DEFAULT 1,
			unread          INTEGER NOT NULL DEFAULT 1,
			read_at         TEXT,
			read_generation INTEGER,
			title           TEXT NOT NULL DEFAULT '',
			summary         TEXT NOT NULL DEFAULT '',
			target_json     TEXT NOT NULL,
			display_json    TEXT NOT NULL,
			actions_json    TEXT NOT NULL DEFAULT '[]',
			skipped_version TEXT,
			created_at      TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
			closed_at       TEXT
		);`,
		`CREATE TABLE inbox_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL DEFAULT 0);`,
		`INSERT INTO inbox_meta (singleton, revision) VALUES (1, 9);`,
		`INSERT INTO host_schema_migrations (filename) VALUES ('0001_init.sql');`,
		`INSERT INTO host_schema_migrations (filename) VALUES ('0002_inbox_and_search_upgrade.sql');`,
		// P1-1: Default '{}' pairing payload left behind by 307867c1's 0002.
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, read_at, read_generation, target_json, display_json) VALUES (
			'r5-empty-obj', 'system.pairing', 'pending', 1, 1, 1, NULL, NULL,
			'{"type":"pairing","request_id":"req-empty-obj"}', '{}'
		);`,
		// P1-2: Valid pairing display containing an extra private field MUST be stripped, preserving raw string.
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, read_at, read_generation, target_json, display_json) VALUES (
			'r5-private-leak', 'system.pairing', 'pending', 1, 2, 1, NULL, NULL,
			'{"type":"pairing","request_id":"req-priv"}',
			'{"kind":"system.pairing","request_id":"req-priv","payload":"private-marker"}'
		);`,
		// P2-1: Empty "" and whitespace-only "   \n\t" legacy payloads MUST preserve verbatim (non-NULL!).
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, read_at, read_generation, target_json, display_json) VALUES (
			'r5-empty-str', 'system.pairing', 'pending', 1, 3, 1, NULL, NULL,
			'{"type":"pairing","request_id":"req-empty-str"}', ''
		);`,
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, read_at, read_generation, target_json, display_json) VALUES (
			'r5-ws-str', 'system.pairing', 'pending', 1, 4, 1, NULL, NULL,
			'{"type":"pairing","request_id":"req-ws-str"}', '   ' || char(10) || char(9)
		);`,
		// P2-2: Inconsistent read_at set with read_generation=NULL -> MUST normalize consistently!
		`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, read_at, read_generation, target_json, display_json) VALUES (
			'r5-readat-no-gen', 'system.pairing', 'pending', 2, 5, 0, '2026-12-13T10:00:00Z', NULL,
			'{"type":"pairing","request_id":"req-read-nogen"}',
			'{"kind":"system.pairing","request_id":"req-read-nogen"}'
		);`,
	}
	for _, stmt := range setupStmts {
		if _, err := raw.ExecContext(ctx, stmt); err != nil {
			_ = raw.Close()
			t.Fatalf("seed 307867c1 db failed: %v", err)
		}
	}
	_ = raw.Close()

	var logBuf bytes.Buffer
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 3000,
		LogWriter:   &logBuf,
	})
	if err != nil {
		t.Fatalf("Open 307867c1 parent db failed: %v", err)
	}
	defer db.Close()

	if !strings.Contains(logBuf.String(), "[gian] applied migration 0003_inbox_repair.sql\n") {
		t.Fatalf("expected 0003 migration log marker, got: %q", logBuf.String())
	}

	snap, err := db.ReadSnapshot(ctx, 50)
	if err != nil {
		t.Fatalf("ReadSnapshot after 0003 repair failed: %v", err)
	}
	if snap.Inbox.PendingCount != 5 || len(snap.Inbox.Items) != 5 {
		t.Fatalf("expected 5 repaired pending items, got %+v", snap.Inbox)
	}
	byID := map[string]storage.InboxItemPublic{}
	for _, it := range snap.Inbox.Items {
		byID[it.ID] = it
		// P1-2: Public display MUST NEVER contain private-marker!
		if strings.Contains(string(it.Display), "private-marker") {
			t.Fatalf("private field leaked into public display for %q: %s", it.ID, string(it.Display))
		}
	}

	// Verify verbatim legacy_payload_json preservation across P1-1, P1-2, and P2-1!
	wantLegacy := map[string]string{
		"r5-empty-obj":    "{}",
		"r5-private-leak": `{"kind":"system.pairing","request_id":"req-priv","payload":"private-marker"}`,
		"r5-empty-str":    "",
		"r5-ws-str":       "   \n\t",
	}
	for id, want := range wantLegacy {
		var got sql.NullString
		if err := db.Reader().QueryRowContext(ctx, `SELECT legacy_payload_json FROM inbox_items WHERE id = ?`, id).Scan(&got); err != nil {
			t.Fatalf("query legacy_payload_json for %q: %v", id, err)
		}
		if !got.Valid || got.String != want {
			t.Fatalf("legacy_payload_json for %q: got valid=%v val=%q, want %q", id, got.Valid, got.String, want)
		}
	}

	// P2-2: Verify read_at set with read_generation=NULL normalized consistently across Snapshot, Lookup, and Upsert!
	itReadNoGen := byID["r5-readat-no-gen"]
	ctrl, err := db.Inbox().LookupAttentionControl(ctx, []storage.AttentionLookupRef{{ID: "r5-readat-no-gen", Generation: 2}})
	if err != nil || len(ctrl) != 1 {
		t.Fatalf("LookupAttentionControl failed: %+v err=%v", ctrl, err)
	}
	if itReadNoGen.Unread != !ctrl[0].Read || !itReadNoGen.Unread || itReadNoGen.ReadAt != nil {
		t.Fatalf("inconsistent read state: item=%+v ctrl=%+v", itReadNoGen, ctrl[0])
	}
	for _, it := range snap.Inbox.Items {
		if err := db.Inbox().Upsert(ctx, it); err != nil {
			t.Fatalf("re-upserting 0003-repaired item %q failed: %v", it.ID, err)
		}
	}
}

// TestHistoricalTerminalPendingUpgradeSequencesAndTwoOpenIdempotency verifies Round 6 P2-1:
// direct e3da3041 -> HEAD, historical e3da3041 -> 307867c1 -> HEAD (0002 recorded), AND
// historical e3da3041 -> 307867c1 -> cb5b794e -> HEAD (0003 recorded) all converge to
// identical status='resolved', terminal=true, pending_count=0, table inventory,
// and clean two-open idempotency.
func TestHistoricalTerminalPendingUpgradeSequencesAndTwoOpenIdempotency(t *testing.T) {
	ctx := context.Background()
	initSQL, err := os.ReadFile("migrations/0001_init.sql")
	if err != nil {
		t.Fatalf("read 0001_init.sql: %v", err)
	}

	type lineageCase struct {
		name      string
		extraSQL  []string
		wantLog04 bool
	}
	cases := []lineageCase{
		{
			name: "direct e3da3041 -> HEAD",
			extraSQL: []string{
				`INSERT INTO host_schema_migrations (filename) VALUES ('0001_init.sql');`,
				`INSERT INTO inbox_items (id, generation, revision, kind, status, read, terminal, target_json, payload_json, updated_at) VALUES (
					'hist-term-1', 1, 3, 'system.pairing', 'pending', 0, 1,
					'{"type":"pairing","request_id":"req-hist"}', '{}', '2026-12-13T09:00:00Z'
				);`,
			},
			wantLog04: true,
		},
		{
			name: "e3da3041 -> 307867c1 -> HEAD (0002 recorded)",
			extraSQL: []string{
				`DROP TABLE inbox_items;`,
				`CREATE TABLE inbox_items (
					id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
					generation INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
					unread INTEGER NOT NULL DEFAULT 1, read_at TEXT, read_generation INTEGER,
					title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
					target_json TEXT NOT NULL, display_json TEXT NOT NULL, actions_json TEXT NOT NULL DEFAULT '[]',
					skipped_version TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
					updated_at TEXT NOT NULL DEFAULT (datetime('now')), closed_at TEXT
				);`,
				`CREATE TABLE inbox_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL DEFAULT 0);`,
				`INSERT INTO inbox_meta (singleton, revision) VALUES (1, 3);`,
				`INSERT INTO host_schema_migrations (filename) VALUES ('0001_init.sql');`,
				`INSERT INTO host_schema_migrations (filename) VALUES ('0002_inbox_and_search_upgrade.sql');`,
				`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, target_json, display_json, updated_at, closed_at) VALUES (
					'hist-term-1', 'system.pairing', 'pending', 1, 3, 1,
					'{"type":"pairing","request_id":"req-hist"}', '{}', '2026-12-13T09:00:00Z', '2026-12-13T09:00:00Z'
				);`,
			},
			wantLog04: true,
		},
		{
			name: "e3da3041 -> 307867c1 -> cb5b794e -> HEAD (0003 recorded)",
			extraSQL: []string{
				`DROP TABLE inbox_items;`,
				`CREATE TABLE inbox_items (
					id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
					generation INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
					unread INTEGER NOT NULL DEFAULT 1, read_at TEXT, read_generation INTEGER,
					title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
					target_json TEXT NOT NULL, display_json TEXT NOT NULL, actions_json TEXT NOT NULL DEFAULT '[]',
					skipped_version TEXT, legacy_payload_json TEXT,
					created_at TEXT NOT NULL DEFAULT (datetime('now')),
					updated_at TEXT NOT NULL DEFAULT (datetime('now')), closed_at TEXT
				);`,
				`CREATE TABLE inbox_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL DEFAULT 0);`,
				`INSERT INTO inbox_meta (singleton, revision) VALUES (1, 3);`,
				`INSERT INTO host_schema_migrations (filename) VALUES ('0001_init.sql');`,
				`INSERT INTO host_schema_migrations (filename) VALUES ('0002_inbox_and_search_upgrade.sql');`,
				`INSERT INTO host_schema_migrations (filename) VALUES ('0003_inbox_repair.sql');`,
				`INSERT INTO inbox_items (id, source_kind, status, generation, revision, unread, target_json, display_json, legacy_payload_json, updated_at, closed_at) VALUES (
					'hist-term-1', 'system.pairing', 'pending', 1, 3, 1,
					'{"type":"pairing","request_id":"req-hist"}', '{"kind":"system.pairing","request_id":"req-hist"}',
					'{}', '2026-12-13T09:00:00Z', '2026-12-13T09:00:00Z'
				);`,
			},
			wantLog04: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "lineage.db")
			raw, err := sql.Open("sqlite3", dbPath)
			if err != nil {
				t.Fatalf("open raw db: %v", err)
			}
			baseStmts := []string{
				`PRAGMA journal_mode = WAL;`,
				`PRAGMA foreign_keys = ON;`,
				`PRAGMA application_id = 1195919154;`,
				`CREATE TABLE host_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
				`INSERT INTO host_schema_meta (key, value) VALUES ('schema_family', 'gian-host-go-v2');`,
				`CREATE TABLE host_schema_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`,
				string(initSQL),
			}
			for _, stmt := range append(baseStmts, tc.extraSQL...) {
				if _, err := raw.ExecContext(ctx, stmt); err != nil {
					_ = raw.Close()
					t.Fatalf("seed lineage db failed: %v", err)
				}
			}
			_ = raw.Close()

			var logBuf bytes.Buffer
			db, err := sqlite.Open(ctx, sqlite.Options{
				Path:        dbPath,
				DefaultHost: "127.0.0.1",
				DefaultPort: 3000,
				LogWriter:   &logBuf,
			})
			if err != nil {
				t.Fatalf("first Open failed: %v", err)
			}
			if tc.wantLog04 && !strings.Contains(logBuf.String(), "[gian] applied migration 0004_inbox_closed_terminal_repair.sql\n") {
				_ = db.Close()
				t.Fatalf("expected 0004 migration log marker, got: %q", logBuf.String())
			}

			verifyConverged := func(stage string, store *sqlite.DB) {
				var logicalTables int
				want := expectedLogicalTables(t)
				if err := store.Reader().QueryRowContext(ctx, `
					SELECT COUNT(*) FROM sqlite_master
					WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_fts_%'
				`).Scan(&logicalTables); err != nil || logicalTables != want {
					t.Fatalf("%s: expected %d logical tables, got %d err=%v", stage, want, logicalTables, err)
				}
				snap, err := store.ReadSnapshot(ctx, 50)
				if err != nil {
					t.Fatalf("%s: ReadSnapshot failed: %v", stage, err)
				}
				if snap.Inbox.PendingCount != 0 || len(snap.Inbox.Items) != 0 {
					t.Fatalf("%s: expected 0 pending items, got %+v", stage, snap.Inbox)
				}
				var status string
				var closedAt sql.NullString
				if err := store.Reader().QueryRowContext(ctx, `SELECT status, closed_at FROM inbox_items WHERE id = 'hist-term-1'`).Scan(&status, &closedAt); err != nil {
					t.Fatalf("%s: query status failed: %v", stage, err)
				}
				if status != "resolved" || !closedAt.Valid || closedAt.String == "" {
					t.Fatalf("%s: expected status='resolved' and non-empty closed_at, got status=%q closed_at=%+v", stage, status, closedAt)
				}
				ctrl, err := store.Inbox().LookupAttentionControl(ctx, []storage.AttentionLookupRef{{ID: "hist-term-1", Generation: 1}})
				if err != nil || len(ctrl) != 1 || !ctrl[0].Terminal || ctrl[0].Read || ctrl[0].Revision != 3 {
					t.Fatalf("%s: unexpected LookupAttentionControl: %+v err=%v", stage, ctrl, err)
				}
			}

			verifyConverged("first-open", db)
			_ = db.Close()

			// Two-open idempotency check: second Open applies zero migrations and stays identical.
			var logBuf2 bytes.Buffer
			db2, err := sqlite.Open(ctx, sqlite.Options{
				Path:        dbPath,
				DefaultHost: "127.0.0.1",
				DefaultPort: 3000,
				LogWriter:   &logBuf2,
			})
			if err != nil {
				t.Fatalf("second Open failed: %v", err)
			}
			defer db2.Close()
			if logBuf2.Len() != 0 {
				t.Fatalf("expected zero migrations on second Open, got logs: %q", logBuf2.String())
			}
			verifyConverged("second-open", db2)
		})
	}
}

// TestInboxValidationMonotonicRevisionAttentionLookupAndMessagesBadge covers P1-3, P2-4, P2-5, P2-7.
func TestInboxValidationMonotonicRevisionAttentionLookupAndMessagesBadge(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()

	// P1-3: Reject malformed targets, displays, enums, and actions BEFORE persistence.
	invalidItems := []struct {
		name string
		item storage.InboxItemPublic
	}{
		{
			name: "null target",
			item: storage.InboxItemPublic{
				ID: "bad-1", SourceKind: "session.approval", Status: "pending", Generation: 1, Revision: 1,
				Target:  json.RawMessage(`null`),
				Display: json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
				Actions: []string{"approve"},
			},
		},
		{
			name: "empty object target",
			item: storage.InboxItemPublic{
				ID: "bad-2", SourceKind: "session.approval", Status: "pending", Generation: 1, Revision: 1,
				Target:  json.RawMessage(`{}`),
				Display: json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
				Actions: []string{"approve"},
			},
		},
		{
			name: "bad source_kind",
			item: storage.InboxItemPublic{
				ID: "bad-3", SourceKind: "evil.kind", Status: "pending", Generation: 1, Revision: 1,
				Target:  json.RawMessage(`{"type":"session","session_id":"s1","turn":1,"interaction_id":"i1"}`),
				Display: json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
				Actions: []string{"approve"},
			},
		},
		{
			name: "bad status",
			item: storage.InboxItemPublic{
				ID: "bad-4", SourceKind: "session.approval", Status: "bogus", Generation: 1, Revision: 1,
				Target:  json.RawMessage(`{"type":"session","session_id":"s1","turn":1,"interaction_id":"i1"}`),
				Display: json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
				Actions: []string{"approve"},
			},
		},
		{
			name: "bad action",
			item: storage.InboxItemPublic{
				ID: "bad-5", SourceKind: "session.approval", Status: "pending", Generation: 1, Revision: 1,
				Target:  json.RawMessage(`{"type":"session","session_id":"s1","turn":1,"interaction_id":"i1"}`),
				Display: json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
				Actions: []string{"nuke"},
			},
		},
		{
			name: "unread=false without read_at (P2-5)",
			item: storage.InboxItemPublic{
				ID: "bad-read-at", SourceKind: "session.approval", Status: "pending", Generation: 1, Revision: 1, Unread: false, ReadAt: nil,
				Target:  json.RawMessage(`{"type":"session","session_id":"s1","turn":1,"interaction_id":"i1"}`),
				Display: json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
				Actions: []string{"approve"},
			},
		},
		{
			name: "non-account repair with entry",
			item: storage.InboxItemPublic{
				ID: "bad-7", SourceKind: "system.repair", Status: "pending", Generation: 1, Revision: 1,
				Target:  json.RawMessage(`{"type":"system_repair","repair":"runtime","subject_id":"codex"}`),
				Display: json.RawMessage(`{"kind":"system.repair","scope":"runtime","subject_id":"codex","entry":{"kind":"agent_login","agent_id":"codex"}}`),
				Actions: []string{"retry"},
			},
		},
	}
	for _, tc := range invalidItems {
		if err := db.Inbox().Upsert(ctx, tc.item); !errors.Is(err, storage.ErrInvalid) {
			t.Errorf("case %q: expected ErrInvalid, got %v", tc.name, err)
		}
	}

	// P2-3: Independently valid source_kind and display.kind MUST be accepted matching TS isInboxItemPublic!
	mismatchedValid := storage.InboxItemPublic{
		ID: "valid-indep-discriminants", SourceKind: "session.question", Status: "resolved", Generation: 1, Revision: 1, Unread: true,
		Target:  json.RawMessage(`{"type":"session","session_id":"s1","turn":1,"interaction_id":"i1"}`),
		Display: json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
		Actions: []string{"answer"},
	}
	if err := storage.ValidateInboxItemPublic(mismatchedValid); err != nil {
		t.Fatalf("expected independently valid source_kind/display.kind to be accepted (P2-3), got: %v", err)
	}

	// P2-7: Monotonic inbox_revision advances even when updating a lower-revision item!
	itemHigh := storage.InboxItemPublic{
		ID: "inbox-high", SourceKind: "session.approval", Status: "pending", Generation: 2, Revision: 10, Unread: true,
		Title: "High Rev", Summary: "High rev item",
		Target:  json.RawMessage(`{"type":"session","session_id":"s1","turn":1,"interaction_id":"i1"}`),
		Display: json.RawMessage(`{"kind":"session.approval","interaction_id":"i1","category":"command"}`),
		Actions: []string{"approve", "reject"},
	}
	if err := db.Inbox().Upsert(ctx, itemHigh); err != nil {
		t.Fatalf("upsert itemHigh: %v", err)
	}
	snap1, err := db.Inbox().Snapshot(ctx, 50)
	if err != nil || snap1.InboxRevision != 1 {
		t.Fatalf("expected inbox_revision=1 after first write, got %+v err=%v", snap1, err)
	}

	readAt := "2026-12-13T10:00:00Z"
	itemLow := storage.InboxItemPublic{
		ID: "inbox-low", SourceKind: "schedule.confirmation", Status: "resolved", Generation: 1, Revision: 2, Unread: false, ReadAt: &readAt,
		Title: "Low Rev", Summary: "Resolved item",
		Target:  json.RawMessage(`{"type":"schedule_confirmation","confirmation_id":"conf-1"}`),
		Display: json.RawMessage(`{"kind":"schedule.confirmation","confirmation_id":"conf-1","control_session_id":"s1"}`),
		Actions: []string{"open"},
	}
	if err := db.Inbox().Upsert(ctx, itemLow); err != nil {
		t.Fatalf("upsert itemLow: %v", err)
	}
	snap2, err := db.Inbox().Snapshot(ctx, 50)
	if err != nil || snap2.InboxRevision <= snap1.InboxRevision {
		t.Fatalf("expected monotonic inbox_revision advance (> %d), got %+v err=%v", snap1.InboxRevision, snap2, err)
	}

	// P2-5: LookupAttentionControl returns exact read/terminal state and terminal rev=0 for missing/superseded!
	controls, err := db.Inbox().LookupAttentionControl(ctx, []storage.AttentionLookupRef{
		{ID: "inbox-high", Generation: 2}, // live pending unread
		{ID: "inbox-low", Generation: 1},  // resolved + read
		{ID: "inbox-high", Generation: 1}, // superseded generation -> terminal, unread, rev=0
		{ID: "inbox-missing", Generation: 1},
	})
	if err != nil || len(controls) != 4 {
		t.Fatalf("LookupAttentionControl failed: %+v err=%v", controls, err)
	}
	if controls[0] != (storage.AttentionControlItem{ID: "inbox-high", Generation: 2, Revision: 10, Read: false, Terminal: false}) {
		t.Fatalf("unexpected control[0]: %+v", controls[0])
	}
	if controls[1] != (storage.AttentionControlItem{ID: "inbox-low", Generation: 1, Revision: 2, Read: true, Terminal: true}) {
		t.Fatalf("unexpected control[1]: %+v", controls[1])
	}
	if controls[2] != (storage.AttentionControlItem{ID: "inbox-high", Generation: 1, Revision: 0, Read: false, Terminal: true}) {
		t.Fatalf("unexpected superseded control[2]: %+v", controls[2])
	}
	if controls[3] != (storage.AttentionControlItem{ID: "inbox-missing", Generation: 1, Revision: 0, Read: false, Terminal: true}) {
		t.Fatalf("unexpected missing control[3]: %+v", controls[3])
	}

	// P2-5: unread=0 without valid read_at + matching read_generation MUST NOT be treated as read!
	if _, err := db.Writer().ExecContext(ctx, `UPDATE inbox_items SET unread = 0, read_at = NULL, read_generation = NULL WHERE id = 'inbox-high'`); err != nil {
		t.Fatalf("set unread=0 without read_at: %v", err)
	}
	ctrlUnreadZero, err := db.Inbox().LookupAttentionControl(ctx, []storage.AttentionLookupRef{{ID: "inbox-high", Generation: 2}})
	if err != nil || len(ctrlUnreadZero) != 1 || ctrlUnreadZero[0].Read {
		t.Fatalf("expected unread=0 without read_at/read_generation to return Read=false (P2-5), got %+v err=%v", ctrlUnreadZero, err)
	}

	// P1-3 read-side defense: a directly corrupted DB row MUST fail Snapshot rather than emitting invalid wire JSON!
	if _, err := db.Writer().ExecContext(ctx, `UPDATE inbox_items SET target_json = '{}' WHERE id = 'inbox-high'`); err != nil {
		t.Fatalf("corrupt row: %v", err)
	}
	if _, err := db.Inbox().Snapshot(ctx, 50); !errors.Is(err, storage.ErrInvalid) {
		t.Fatalf("expected ErrInvalid when reading corrupted inbox_items row, got %v", err)
	}

	// P2-4: MessagesBadgeCount mirrors packages/shared/src/messages-badge.ts verbatim!
	badgeSeeds := []string{
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner) VALUES ('b-pending', 'codex', 'pending', 'coding', 0, 0, 0);`,
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner) VALUES ('b-unread-done', 'codex', 'done', 'coding', 0, 1, 0);`,
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner) VALUES ('b-read-done', 'codex', 'done', 'coding', 0, 0, 0);`,
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner) VALUES ('b-archived', 'codex', 'done', 'coding', 1, 1, 0);`,
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner) VALUES ('b-manager', 'codex', 'pending', 'manager', 0, 1, 0);`,
		// Explicit quiet_for_owner=1 MUST be excluded from badge.
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner, created_by_actor_kind) VALUES ('b-quiet', 'codex', 'done', 'coding', 0, 1, 1, 'internal_session');`,
		// P2-4: Explicit quiet_for_owner=0 on internal_session MUST NOT fall back to creator provenance (counts as unread Done!).
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner, created_by_actor_kind) VALUES ('b-internal-explicit-false', 'codex', 'done', 'coding', 0, 1, 0, 'internal_session');`,
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner) VALUES ('b-bot-active', 'codex', 'idle', 'coding', 0, 0, 0);`,
		`INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner) VALUES ('b-bot-paused', 'codex', 'idle', 'coding', 0, 0, 0);`,
		`INSERT INTO pa_bots (id, name, session_id, paused) VALUES ('bot-1', 'Active Bot', 'b-bot-active', 0);`,
		`INSERT INTO pa_asks (id, bot_id, session_id, question, status) VALUES ('ask-1', 'bot-1', 'b-bot-active', 'Proceed?', 'pending');`,
		`INSERT INTO pa_bots (id, name, session_id, paused) VALUES ('bot-2', 'Paused Bot', 'b-bot-paused', 1);`,
		`INSERT INTO pa_asks (id, bot_id, session_id, question, status) VALUES ('ask-2', 'bot-2', 'b-bot-paused', 'Ignored?', 'pending');`,
		// Bot attached to already-pending session must NOT double count!
		`INSERT INTO pa_bots (id, name, session_id, paused) VALUES ('bot-3', 'Dup Bot', 'b-pending', 0);`,
		`INSERT INTO pa_asks (id, bot_id, session_id, question, status) VALUES ('ask-3', 'bot-3', 'b-pending', 'Dup?', 'pending');`,
	}
	for _, stmt := range badgeSeeds {
		if _, err := db.Writer().ExecContext(ctx, stmt); err != nil {
			t.Fatalf("seed badge stmt failed: %v", err)
		}
	}
	badgeCount, err := db.MessagesBadgeCount(ctx)
	if err != nil {
		t.Fatalf("MessagesBadgeCount failed: %v", err)
	}
	// Expected: needsYou = {b-pending, b-bot-active} (2) + unread = {b-unread-done, b-internal-explicit-false} (2) => 4!
	if badgeCount != 4 {
		t.Fatalf("expected MessagesBadgeCount=4 (2 needsYou + 2 unread including explicit quiet_for_owner=0 internal_session), got %d", badgeCount)
	}
	// Also verify SQL NULL / omitted quiet_for_owner still falls back to created_by_actor_kind == 'internal_session'.
	internalKind := "internal_session"
	if got := storage.ComputeMessagesBadgeCount([]storage.BadgeSession{{
		ID: "s-nil-quiet", Archived: 0, Type: "coding", Status: "done", Unread: 1,
		QuietForOwner: nil, CreatedByActorKind: &internalKind,
	}}, nil); got != 0 {
		t.Fatalf("expected omitted QuietForOwner on internal_session to fall back to quiet (0), got %d", got)
	}
}

func TestR3_P2_01_Migration0002IdempotentReapplication(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "reopen.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	raw, err := os.ReadFile(filepath.Join("migrations", "0005_usage_and_queue.sql"))
	if err != nil {
		t.Fatalf("read 0005_usage_and_queue.sql: %v", err)
	}
	// Direct second execution of 0005_usage_and_queue.sql MUST succeed cleanly (no duplicate column failure)!
	if _, err := db.Writer().ExecContext(ctx, string(raw)); err != nil {
		t.Fatalf("P2-01: direct re-application of 0005_usage_and_queue.sql failed: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO tasks (id, name, pinned_at) VALUES ('t-pin', 'Pin', '2026-12-13T10:00:00Z')`); err != nil {
		t.Fatalf("P2-01: tasks.pinned_at column unusable: %v", err)
	}
	// Re-opening the DB must also run migrations + idempotent column check cleanly!
	db2, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("P2-01: reopen sqlite failed: %v", err)
	}
	_ = db2.Close()
}

func TestR4_P2_02_ExistingRound3DBUpgradeAndDoubleOpenIdempotency(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "r3-legacy.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("open initial db: %v", err)
	}
	// Simulate an existing Round 3 DB that had already recorded 0005_usage_and_queue.sql
	// BEFORE proxy_interaction_responses and sidechat_anchors.(parent_session_id, ordinal) existed!
	_, err = db.Writer().ExecContext(ctx, `
		DELETE FROM host_schema_migrations WHERE filename = '0006_r4_schema_upgrades.sql';
		DROP TABLE IF EXISTS proxy_interaction_responses;
		DROP TABLE IF EXISTS sidechat_anchors;
		CREATE TABLE sidechat_anchors (
			sidechat_id TEXT PRIMARY KEY REFERENCES sidechat_transients(id) ON DELETE CASCADE,
			anchor_json TEXT NOT NULL
		);
	`)
	if err != nil {
		t.Fatalf("simulate earlier R3 schema: %v", err)
	}
	_ = db.Close()

	// Opening upgraded DB MUST apply 0006 + guarded column extensions cleanly!
	upgraded, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("P2-02: upgrade open failed: %v", err)
	}
	if _, err := upgraded.Reader().QueryContext(ctx, `SELECT parent_session_id, ordinal, anchor_json FROM sidechat_anchors LIMIT 1`); err != nil {
		t.Fatalf("P2-02: sidechat_anchors upgraded columns missing: %v", err)
	}
	if _, err := upgraded.Reader().QueryContext(ctx, `SELECT interaction_id, response_id, action_id, decision, answers_json, occurrence_key FROM proxy_interaction_responses LIMIT 1`); err != nil {
		t.Fatalf("P2-02: proxy_interaction_responses table/columns missing: %v", err)
	}
	_ = upgraded.Close()

	// Double-open MUST be 100% idempotent!
	reopened, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("P2-02: double-open idempotency failed: %v", err)
	}
	_ = reopened.Close()
}

func TestR5_P2_01_LegacySidechatUpgradeBackfillParentAndDistinctOrdinals(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-r3-sidechat.db")

	// Bootstrap a Round 3 DB where sidechat_anchors lacked parent_session_id & ordinal.
	db0, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("initial open: %v", err)
	}
	ws1, err := db0.Workspaces().Create(ctx, storage.Workspace{Name: "w1", Path: t.TempDir()})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	p1, err := db0.Sessions().Create(ctx, storage.Session{ID: "parent-1", WorkspaceID: &ws1.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("create parent-1: %v", err)
	}
	p2, err := db0.Sessions().Create(ctx, storage.Session{ID: "parent-2", WorkspaceID: &ws1.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("create parent-2: %v", err)
	}
	// Simulate Round 3 schema: drop 0006 migration record and recreate legacy 2-column sidechat_anchors.
	for _, stmt := range []string{
		`DELETE FROM host_schema_migrations WHERE filename = '0006_r4_schema_upgrades.sql'`,
		`DROP TABLE IF EXISTS sidechat_anchors`,
		`CREATE TABLE sidechat_anchors (sidechat_id TEXT PRIMARY KEY REFERENCES sidechat_transients(id) ON DELETE CASCADE, anchor_json TEXT NOT NULL)`,
		`INSERT INTO sidechat_transients (id, parent_session_id, stream_id, resume_ref_id, state, created_at) VALUES ('sc-leg-1', '` + p1.ID + `', 'st-1', 'ref-1', 'idle', '2026-12-01T00:00:01Z')`,
		`INSERT INTO sidechat_transients (id, parent_session_id, stream_id, resume_ref_id, state, created_at) VALUES ('sc-leg-2', '` + p1.ID + `', 'st-2', 'ref-2', 'idle', '2026-12-01T00:00:02Z')`,
		`INSERT INTO sidechat_transients (id, parent_session_id, stream_id, resume_ref_id, state, created_at) VALUES ('sc-leg-3', '` + p2.ID + `', 'st-3', 'ref-3', 'idle', '2026-12-01T00:00:03Z')`,
		`INSERT INTO sidechat_anchors (sidechat_id, anchor_json) VALUES ('sc-leg-1', '{"kind":"head"}')`,
		`INSERT INTO sidechat_anchors (sidechat_id, anchor_json) VALUES ('sc-leg-2', '{"kind":"head"}')`,
		`INSERT INTO sidechat_anchors (sidechat_id, anchor_json) VALUES ('sc-leg-3', '{"kind":"head"}')`,
	} {
		if _, err := db0.Writer().ExecContext(ctx, stmt); err != nil {
			t.Fatalf("seed legacy state %q: %v", stmt, err)
		}
	}
	_ = db0.Close()

	// Upgrade + double restart MUST backfill parent_session_id and assign distinct ordinals (1, 2 for parent-1; 1 for parent-2)!
	for pass := 1; pass <= 3; pass++ {
		db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
		if err != nil {
			t.Fatalf("pass %d: Open failed: %v", pass, err)
		}
		type anchorRow struct {
			parent  string
			ordinal int
		}
		got := map[string]anchorRow{}
		rows, err := db.Reader().QueryContext(ctx, `SELECT sidechat_id, parent_session_id, ordinal FROM sidechat_anchors`)
		if err != nil {
			t.Fatalf("pass %d: query sidechat_anchors: %v", pass, err)
		}
		for rows.Next() {
			var id, parent string
			var ord int
			if err := rows.Scan(&id, &parent, &ord); err != nil {
				t.Fatalf("scan: %v", err)
			}
			got[id] = anchorRow{parent: parent, ordinal: ord}
		}
		_ = rows.Close()
		_ = db.Close()

		if got["sc-leg-1"] != (anchorRow{parent: "parent-1", ordinal: 1}) ||
			got["sc-leg-2"] != (anchorRow{parent: "parent-1", ordinal: 2}) ||
			got["sc-leg-3"] != (anchorRow{parent: "parent-2", ordinal: 1}) {
			t.Fatalf("P2-01 pass %d: unexpected backfilled anchors: %+v", pass, got)
		}
	}
}
