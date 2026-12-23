package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/importer"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestP0_13_ImportLegacyEntrypointBehindV2OwnershipGuard(t *testing.T) {
	dataDir := t.TempDir()
	legacyDBPath := filepath.Join(dataDir, "gian.db")

	// Create a legacy 0.7.x gian.db in the same dataDir where gian-v2.db will live.
	ldb, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	if _, err := ldb.Exec(`
		CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL);
		INSERT INTO workspaces VALUES ('ws-cli', 'CLIRepo', '/tmp/cli-repo');
	`); err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = ldb.Close()

	shaBefore, err := importer.FileSHA256(legacyDBPath)
	if err != nil {
		t.Fatalf("hash before: %v", err)
	}

	cfg := config.Config{
		Host:    "127.0.0.1",
		Port:    8990,
		DataDir: dataDir,
	}
	var out bytes.Buffer
	if err := runImportLegacy(context.Background(), cfg, []string{"--legacy-db", legacyDBPath}, &out); err != nil {
		t.Fatalf("runImportLegacy failed: %v", err)
	}

	var rep importer.ImportReport
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatalf("decode import report: %v\nraw=%s", err, out.String())
	}
	if rep.Counts.Workspaces != 1 || !rep.DBImported || !rep.Reconciliation.Verified {
		t.Fatalf("unexpected import report: %+v", rep)
	}

	// Verify legacy DB remained strictly byte-for-byte untouched while gian-v2.db received the import!
	shaAfter, err := importer.FileSHA256(legacyDBPath)
	if err != nil || shaAfter != shaBefore {
		t.Fatalf("legacy DB modified! before=%s after=%s err=%v", shaBefore, shaAfter, err)
	}
	if cfg.DBPath() != filepath.Join(dataDir, "gian-v2.db") {
		t.Fatalf("expected gian-v2.db target ownership path, got %s", cfg.DBPath())
	}
}

// R2-01: Same-target refusal MUST happen BEFORE sqlite.Open AND sqlite.Open itself MUST NOT
// mutate a WAL-only legacy database (uncheckpointed -wal, absent -shm) even on --dry-run!
func TestR2_01_SameTargetAndWALOnlyLegacyDBNeverMutated(t *testing.T) {
	ctx := context.Background()

	// Build a WAL-only legacy DB whose schema lives ONLY inside -wal (empty main DB header/zero tables in main).
	buildDir := t.TempDir()
	buildDBPath := filepath.Join(buildDir, "build.db")
	db, err := sql.Open("sqlite3", buildDBPath)
	if err != nil {
		t.Fatalf("open build db: %v", err)
	}
	if _, err := db.Exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA wal_autocheckpoint = 0;
		CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL);
		INSERT INTO workspaces VALUES ('ws-wal', 'WALOnly', '/tmp/wal-only');
	`); err != nil {
		t.Fatalf("seed WAL-only db: %v", err)
	}

	dataDir := t.TempDir()
	targetDBPath := filepath.Join(dataDir, "gian-v2.db")
	copyRaw := func(src, dst string) {
		in, err := os.Open(src)
		if err != nil {
			t.Fatalf("open %s: %v", src, err)
		}
		defer in.Close()
		out, err := os.Create(dst)
		if err != nil {
			t.Fatalf("create %s: %v", dst, err)
		}
		if _, err := io.Copy(out, in); err != nil {
			t.Fatalf("copy %s: %v", src, err)
		}
		_ = out.Close()
	}
	copyRaw(buildDBPath, targetDBPath)
	copyRaw(buildDBPath+"-wal", targetDBPath+"-wal")
	_ = db.Close()

	// Confirm -wal is non-empty and -shm is absent.
	walInfo, err := os.Stat(targetDBPath + "-wal")
	if err != nil || walInfo.Size() == 0 {
		t.Fatalf("expected non-empty -wal, stat=%v err=%v", walInfo, err)
	}
	if _, err := os.Stat(targetDBPath + "-shm"); !os.IsNotExist(err) {
		t.Fatalf("expected absent -shm before test")
	}

	mainSHABefore, err := importer.FileSHA256(targetDBPath)
	if err != nil {
		t.Fatalf("hash main before: %v", err)
	}
	walSHABefore, err := importer.FileSHA256(targetDBPath + "-wal")
	if err != nil {
		t.Fatalf("hash wal before: %v", err)
	}

	assertUntouched := func(label string) {
		t.Helper()
		mainAfter, err := importer.FileSHA256(targetDBPath)
		if err != nil || mainAfter != mainSHABefore {
			t.Fatalf("%s mutated main DB! before=%s after=%s err=%v", label, mainSHABefore, mainAfter, err)
		}
		walAfter, err := importer.FileSHA256(targetDBPath + "-wal")
		if err != nil || walAfter != walSHABefore {
			t.Fatalf("%s mutated or deleted -wal! before=%s after=%s err=%v", label, walSHABefore, walAfter, err)
		}
		if _, err := os.Stat(targetDBPath + "-shm"); !os.IsNotExist(err) {
			t.Fatalf("%s created unexpected -shm sidecar!", label)
		}
	}

	cfg := config.Config{Host: "127.0.0.1", Port: 8990, DataDir: dataDir}

	// 1. CLI --dry-run --legacy-db <cfg.DBPath()> must refuse BEFORE touching DB or WAL!
	var out bytes.Buffer
	err = runImportLegacy(ctx, cfg, []string{"--dry-run", "--legacy-db", targetDBPath}, &out)
	if !errors.Is(err, importer.ErrInvalidOptions) {
		t.Fatalf("expected ErrInvalidOptions on --dry-run same-target, got %v", err)
	}
	assertUntouched("CLI --dry-run same-target")

	// 2. CLI non-dry-run --legacy-db <symlink-to-cfg.DBPath()> must refuse BEFORE touching DB or WAL!
	symlinkAlias := filepath.Join(t.TempDir(), "alias.db")
	if err := os.Symlink(targetDBPath, symlinkAlias); err != nil {
		t.Fatalf("symlink alias: %v", err)
	}
	err = runImportLegacy(ctx, cfg, []string{"--legacy-db", symlinkAlias}, &out)
	if !errors.Is(err, importer.ErrInvalidOptions) {
		t.Fatalf("expected ErrInvalidOptions on symlink same-target, got %v", err)
	}
	assertUntouched("CLI symlink same-target")

	// 3. Direct sqlite.Open against the WAL-only legacy DB must ALSO refuse without mutating DB/-wal or creating -shm!
	if _, err := sqlite.Open(ctx, sqlite.Options{Path: targetDBPath, LogWriter: io.Discard}); !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase from sqlite.Open on WAL-only legacy DB, got %v", err)
	}
	assertUntouched("sqlite.Open on WAL-only legacy DB")
}

// TestR3_01_SymlinkedLegacyDBWALAndSymlinkedWALOnlyTarget reproduces Codex Round 3 R2-01 probes:
// (a) symlinked --legacy-db pointing to a WAL-only legacy DB imports all committed WAL rows accurately
//
//	without creating -shm or mutating the real source DB/-wal;
//
// (b) symlinked gian-v2.db pointing to an unknown WAL-only DB refuses under both --dry-run and real
//
//	import while keeping the unknown DB main/-wal SHA-256 identical and -shm absent.
func TestR3_01_SymlinkedLegacyDBWALAndSymlinkedWALOnlyTarget(t *testing.T) {
	ctx := context.Background()

	// Helper to build a WAL-only SQLite DB (non-empty -wal, absent -shm) with one committed session.
	makeWALOnlyDB := func(dir, name, createSQL string) string {
		t.Helper()
		p := filepath.Join(dir, name)
		raw, err := sql.Open("sqlite3", p)
		if err != nil {
			t.Fatalf("open %s: %v", name, err)
		}
		if _, err := raw.Exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;`); err != nil {
			t.Fatalf("wal pragma: %v", err)
		}
		if _, err := raw.Exec(createSQL); err != nil {
			t.Fatalf("seed %s: %v", name, err)
		}
		// Copy main + -wal while open so -wal retains uncheckpointed committed frames, then close & replace!
		mainBytes, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read main: %v", err)
		}
		walBytes, err := os.ReadFile(p + "-wal")
		if err != nil || len(walBytes) == 0 {
			t.Fatalf("read wal: len=%d err=%v", len(walBytes), err)
		}
		_ = raw.Close()

		isolatedDir := t.TempDir()
		outPath := filepath.Join(isolatedDir, name)
		if err := os.WriteFile(outPath, mainBytes, 0o600); err != nil {
			t.Fatalf("write isolated main: %v", err)
		}
		if err := os.WriteFile(outPath+"-wal", walBytes, 0o600); err != nil {
			t.Fatalf("write isolated wal: %v", err)
		}
		return outPath
	}

	// Part A: Symlinked --legacy-db in a separate directory MUST see WAL-only committed session!
	realLegacyDB := makeWALOnlyDB(t.TempDir(), "gian.db", `
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT,
			created_at TEXT, updated_at TEXT
		);
		INSERT INTO sessions VALUES ('s-wal-link', NULL, 'claude', 'WAL Via Symlink', 'idle', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z');
	`)
	linkDir := t.TempDir()
	symlinkLegacyDB := filepath.Join(linkDir, "legacy-link.db")
	if err := os.Symlink(realLegacyDB, symlinkLegacyDB); err != nil {
		t.Fatalf("symlink legacy db: %v", err)
	}
	mainBeforeA, _ := importer.FileSHA256(realLegacyDB)
	walBeforeA, _ := importer.FileSHA256(realLegacyDB + "-wal")

	targetDataDirA := t.TempDir()
	cfgA := config.Config{Host: "127.0.0.1", Port: 8991, DataDir: targetDataDirA}
	var outA bytes.Buffer
	if err := runImportLegacy(ctx, cfgA, []string{"--retain-days=0", "--legacy-db", symlinkLegacyDB}, &outA); err != nil {
		t.Fatalf("import via symlinked legacy db failed: %v", err)
	}
	var repA importer.ImportReport
	if err := json.Unmarshal(outA.Bytes(), &repA); err != nil {
		t.Fatalf("decode report: %v (raw=%s)", err, outA.String())
	}
	if repA.Counts.Sessions != 1 || !repA.Reconciliation.Verified {
		t.Fatalf("expected 1 WAL session imported & Verified=true via symlink, got sessions=%d verified=%v", repA.Counts.Sessions, repA.Reconciliation.Verified)
	}
	mainAfterA, _ := importer.FileSHA256(realLegacyDB)
	walAfterA, _ := importer.FileSHA256(realLegacyDB + "-wal")
	if mainAfterA != mainBeforeA || walAfterA != walBeforeA {
		t.Fatalf("symlinked legacy import mutated real DB or WAL!")
	}
	if _, err := os.Stat(realLegacyDB + "-shm"); !os.IsNotExist(err) {
		t.Fatalf("symlinked legacy import created -shm in real source dir!")
	}
	if _, err := os.Stat(symlinkLegacyDB + "-shm"); !os.IsNotExist(err) {
		t.Fatalf("symlinked legacy import created -shm next to symlink!")
	}

	// Part B: Symlinked gian-v2.db pointing to an unknown WAL-only DB MUST refuse under BOTH --dry-run and real import
	// without mutating main DB/-wal or creating -shm!
	unknownWALDB := makeWALOnlyDB(t.TempDir(), "unknown.db", `
		CREATE TABLE unrelated_app_data (k TEXT PRIMARY KEY, v TEXT);
		INSERT INTO unrelated_app_data VALUES ('secret', 'do-not-touch');
	`)
	mainBeforeB, _ := importer.FileSHA256(unknownWALDB)
	walBeforeB, _ := importer.FileSHA256(unknownWALDB + "-wal")

	targetDataDirB := t.TempDir()
	if err := os.Symlink(unknownWALDB, filepath.Join(targetDataDirB, "gian-v2.db")); err != nil {
		t.Fatalf("symlink target gian-v2.db: %v", err)
	}
	cfgB := config.Config{Host: "127.0.0.1", Port: 8992, DataDir: targetDataDirB}

	assertUnknownUntouched := func(label string) {
		t.Helper()
		m, errM := importer.FileSHA256(unknownWALDB)
		w, errW := importer.FileSHA256(unknownWALDB + "-wal")
		if errM != nil || m != mainBeforeB {
			t.Fatalf("%s mutated unknown main DB! before=%s after=%s err=%v", label, mainBeforeB, m, errM)
		}
		if errW != nil || w != walBeforeB {
			t.Fatalf("%s mutated/deleted unknown -wal! before=%s after=%s err=%v", label, walBeforeB, w, errW)
		}
		if _, err := os.Stat(unknownWALDB + "-shm"); !os.IsNotExist(err) {
			t.Fatalf("%s created -shm next to unknown DB!", label)
		}
	}

	var outB bytes.Buffer
	errDry := runImportLegacy(ctx, cfgB, []string{"--dry-run", "--legacy-db", realLegacyDB}, &outB)
	if !errors.Is(errDry, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase for symlinked WAL-only target on --dry-run, got %v", errDry)
	}
	assertUnknownUntouched("--dry-run symlinked WAL-only target")

	errReal := runImportLegacy(ctx, cfgB, []string{"--legacy-db", realLegacyDB}, &outB)
	if !errors.Is(errReal, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase for symlinked WAL-only target on real import, got %v", errReal)
	}
	assertUnknownUntouched("real import symlinked WAL-only target")
}

// TestR4_01_HardLinkedDBAndWALRefused reproduces Codex Round 4 R2-01 probes:
// (a) hard-linked WAL-bearing source DB is refused (never silently importing 0 sessions);
// (b) hard-linked unknown WAL-only target DB is refused under --dry-run and real import
//
//	without modifying a single byte of the shared main DB or its -wal!
func TestR4_01_HardLinkedDBAndWALRefused(t *testing.T) {
	ctx := context.Background()

	makeWALOnlyDB := func(name, createSQL string) string {
		t.Helper()
		tmp := t.TempDir()
		p := filepath.Join(tmp, name)
		raw, err := sql.Open("sqlite3", p)
		if err != nil {
			t.Fatalf("open %s: %v", name, err)
		}
		if _, err := raw.Exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;`); err != nil {
			t.Fatalf("wal pragma: %v", err)
		}
		if _, err := raw.Exec(createSQL); err != nil {
			t.Fatalf("seed %s: %v", name, err)
		}
		mainBytes, _ := os.ReadFile(p)
		walBytes, _ := os.ReadFile(p + "-wal")
		_ = raw.Close()
		outDir := t.TempDir()
		outPath := filepath.Join(outDir, name)
		_ = os.WriteFile(outPath, mainBytes, 0o600)
		_ = os.WriteFile(outPath+"-wal", walBytes, 0o600)
		return outPath
	}

	// Part A: Hard-linked WAL-bearing source DB MUST be rejected (Nlink > 1)!
	realLegacyDB := makeWALOnlyDB("gian.db", `
		CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO sessions VALUES ('s-hl', NULL, 'claude', 'HardLinkSession', 'idle', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z');
	`)
	hlLegacyPath := filepath.Join(t.TempDir(), "hardlink-legacy.db")
	if err := os.Link(realLegacyDB, hlLegacyPath); err != nil {
		t.Fatalf("os.Link legacy db: %v", err)
	}
	cfgA := config.Config{Host: "127.0.0.1", Port: 8993, DataDir: t.TempDir()}
	var outA bytes.Buffer
	if err := runImportLegacy(ctx, cfgA, []string{"--legacy-db", hlLegacyPath}, &outA); !errors.Is(err, importer.ErrInvalidOptions) {
		t.Fatalf("R2-01 hard-linked legacy source expected ErrInvalidOptions, got %v (out=%s)", err, outA.String())
	}

	// Part B: Hard-linked unknown WAL-only target DB MUST be rejected on BOTH --dry-run and real import
	// with ZERO byte mutations to the shared main file or -wal!
	unknownWAL := makeWALOnlyDB("unknown.db", `
		CREATE TABLE external_data (id TEXT PRIMARY KEY, secret TEXT);
		INSERT INTO external_data VALUES ('1', 'must-not-change');
	`)
	mainBefore, _ := importer.FileSHA256(unknownWAL)
	walBefore, _ := importer.FileSHA256(unknownWAL + "-wal")

	targetDataDir := t.TempDir()
	hlTarget := filepath.Join(targetDataDir, "gian-v2.db")
	if err := os.Link(unknownWAL, hlTarget); err != nil {
		t.Fatalf("os.Link unknown target: %v", err)
	}

	// Build a clean (Nlink==1) legacy DB for the --legacy-db argument.
	cleanLegacy := filepath.Join(t.TempDir(), "clean-legacy.db")
	ldb, _ := sql.Open("sqlite3", cleanLegacy)
	_, _ = ldb.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);`)
	_ = ldb.Close()

	cfgB := config.Config{Host: "127.0.0.1", Port: 8994, DataDir: targetDataDir}
	var outB bytes.Buffer
	if err := runImportLegacy(ctx, cfgB, []string{"--dry-run", "--legacy-db", cleanLegacy}, &outB); !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("R2-01 hard-linked unknown WAL target --dry-run expected ErrLegacyOrUnknownDatabase, got %v", err)
	}
	if err := runImportLegacy(ctx, cfgB, []string{"--legacy-db", cleanLegacy}, &outB); !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("R2-01 hard-linked unknown WAL target real import expected ErrLegacyOrUnknownDatabase, got %v", err)
	}
	mainAfter, _ := importer.FileSHA256(unknownWAL)
	walAfter, _ := importer.FileSHA256(unknownWAL + "-wal")
	if mainAfter != mainBefore || walAfter != walBefore {
		t.Fatalf("R2-01 hard-linked unknown target was mutated! main %s->%s wal %s->%s", mainBefore, mainAfter, walBefore, walAfter)
	}
	if _, err := os.Stat(unknownWAL + "-shm"); !os.IsNotExist(err) {
		t.Fatalf("R2-01 hard-linked unknown target created -shm!")
	}
}

// TestR8_05_CLIDryRunInvalidLegacySentinelLeavesTargetDirEmpty reproduces Codex Round 8 R8-05 & R8-01:
// running CLI import-legacy with --dry-run and an invalid legacy sentinel or trailing-whitespace path
// MUST fail BEFORE sqlite.Open and leave an initially empty target directory completely empty (zero files).
func TestR8_05_CLIDryRunInvalidLegacySentinelLeavesTargetDirEmpty(t *testing.T) {
	ctx := context.Background()

	// Seed a real sibling "input.db" so we also prove --legacy-db "input.db " never opens it!
	legDir := t.TempDir()
	siblingDB := filepath.Join(legDir, "input.db")
	ldb, err := sql.Open("sqlite3", siblingDB)
	if err != nil {
		t.Fatalf("open sibling: %v", err)
	}
	if _, err := ldb.Exec(`CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT); INSERT INTO config VALUES ('k', 'v');`); err != nil {
		t.Fatalf("seed sibling: %v", err)
	}
	_ = ldb.Close()

	badInputs := []string{
		":memory:",
		"file::memory:",
		"./file:%3Amemory%3A?cache=shared",
		"/tmp/bad%ZZ/%3Amemory%3A",
		siblingDB + " ",
	}

	for _, bad := range badInputs {
		emptyTargetDir := t.TempDir()
		cfg := config.Config{Host: "127.0.0.1", Port: 8995, DataDir: emptyTargetDir}
		var out bytes.Buffer
		err := runImportLegacy(ctx, cfg, []string{"--dry-run", "--legacy-db", bad}, &out)
		if !errors.Is(err, importer.ErrInvalidOptions) {
			t.Fatalf("R8-05 --dry-run --legacy-db %q expected ErrInvalidOptions, got %v", bad, err)
		}
		entries, rErr := os.ReadDir(emptyTargetDir)
		if rErr != nil {
			t.Fatalf("readdir emptyTargetDir: %v", rErr)
		}
		if len(entries) != 0 {
			names := make([]string, 0, len(entries))
			for _, e := range entries {
				names = append(names, e.Name())
			}
			t.Fatalf("R8-05 --dry-run --legacy-db %q initialized target files in empty dir: %v", bad, names)
		}
	}
}

// TestR9_01_CLIRejectsWhitespaceDataDirAndDBPathEnvBeforeTouchingDB reproduces Codex Round 9 R9-01:
// invoking the built gian-host binary with GIAN_DATA_DIR or GIAN_DB_PATH containing trailing/leading
// whitespace MUST fail BEFORE config.LoadFromEnv trims it, and NEVER open or import a sibling directory!
func TestR9_01_CLIRejectsWhitespaceDataDirAndDBPathEnvBeforeTouchingDB(t *testing.T) {
	// Unit-level verification of loadConfigStrict for both env vars.
	for _, tc := range []struct {
		name string
		env  map[string]string
	}{
		{name: "data_dir_trailing_space", env: map[string]string{"GIAN_DATA_DIR": "/tmp/case "}},
		{name: "data_dir_leading_space", env: map[string]string{"GIAN_DATA_DIR": " /tmp/case"}},
		{name: "data_dir_whitespace_only", env: map[string]string{"GIAN_DATA_DIR": "   "}},
		{name: "db_path_trailing_space", env: map[string]string{"GIAN_DB_PATH": "/tmp/gian-v2.db "}},
		{name: "db_path_leading_space", env: map[string]string{"GIAN_DB_PATH": " /tmp/gian-v2.db"}},
	} {
		lookup := func(k string) (string, bool) {
			v, ok := tc.env[k]
			return v, ok
		}
		if _, err := loadConfigStrict(lookup); !errors.Is(err, importer.ErrInvalidOptions) {
			t.Fatalf("R9-01 %s expected ErrInvalidOptions from loadConfigStrict, got %v", tc.name, err)
		}
	}

	// End-to-end built binary probe matching Codex's exact sibling "case" vs "case " reproduction!
	binPath := filepath.Join(t.TempDir(), "gian-host")
	buildCmd := exec.Command("go", "build", "-tags", "sqlite_fts5,gian_test_keychain", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build gian-host binary: %v\n%s", err, string(out))
	}

	outer := t.TempDir()
	siblingDir := filepath.Join(outer, "case")
	spaceDir := filepath.Join(outer, "case ")
	if err := os.MkdirAll(siblingDir, 0o700); err != nil {
		t.Fatalf("mkdir siblingDir: %v", err)
	}
	if err := os.MkdirAll(spaceDir, 0o700); err != nil {
		t.Fatalf("mkdir spaceDir: %v", err)
	}

	// Seed sibling "case/gian.db" with a synthetic session; leave "case /gian.db" distinct.
	seedDB := func(p, sessID string) {
		db, err := sql.Open("sqlite3", p)
		if err != nil {
			t.Fatalf("open %s: %v", p, err)
		}
		_, err = db.Exec(`
			CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);
			INSERT INTO sessions VALUES (?, NULL, 'claude', ?, 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		`, sessID, sessID)
		if err != nil {
			t.Fatalf("seed %s: %v", p, err)
		}
		_ = db.Close()
	}
	seedDB(filepath.Join(siblingDir, "gian.db"), "sess-sibling-only")
	seedDB(filepath.Join(spaceDir, "gian.db"), "sess-space-only")

	// 1. GIAN_DATA_DIR=".../case " MUST fail (never importing ".../case/gian.db" or creating gian-v2.db!).
	for _, args := range [][]string{{"import-legacy", "--dry-run"}, {"import-legacy"}} {
		cmd := exec.Command(binPath, args...)
		cmd.Env = append(os.Environ(), "GIAN_DATA_DIR="+spaceDir)
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("R9-01 expected non-zero exit for GIAN_DATA_DIR=%q args=%v, got success:\n%s", spaceDir, args, string(out))
		}
		for _, checkDir := range []string{siblingDir, spaceDir} {
			if _, statErr := os.Stat(filepath.Join(checkDir, "gian-v2.db")); !os.IsNotExist(statErr) {
				t.Fatalf("R9-01 GIAN_DATA_DIR=%q created gian-v2.db in %q!", spaceDir, checkDir)
			}
		}
	}

	// 2. GIAN_DB_PATH=".../case/gian-v2.db " MUST also fail without creating gian-v2.db!
	cmd := exec.Command(binPath, "import-legacy", "--dry-run", "--legacy-db", filepath.Join(siblingDir, "gian.db"))
	cmd.Env = append(os.Environ(),
		"GIAN_DATA_DIR="+siblingDir,
		"GIAN_DB_PATH="+filepath.Join(siblingDir, "gian-v2.db")+" ",
	)
	if out, err := cmd.CombinedOutput(); err == nil {
		t.Fatalf("R9-01 expected non-zero exit for trailing-space GIAN_DB_PATH, got success:\n%s", string(out))
	}
	if _, statErr := os.Stat(filepath.Join(siblingDir, "gian-v2.db")); !os.IsNotExist(statErr) {
		t.Fatalf("R9-01 trailing-space GIAN_DB_PATH created gian-v2.db!")
	}
}

// TestR9_05_CLIInvalidSourceNeverInitializesTargetDB reproduces Codex Round 9 R9-05:
// missing source, directory source, symlink loop, and dangling symlink targeting :memory:
// MUST ALL fail BEFORE sqlite.Open on BOTH --dry-run and real import, leaving an empty target dir untouched!
func TestR9_05_CLIInvalidSourceNeverInitializesTargetDB(t *testing.T) {
	ctx := context.Background()
	srcDir := t.TempDir()

	// Create symlink loop (loopA -> loopB, loopB -> loopA) and dangling symlink -> :memory:.
	loopA := filepath.Join(srcDir, "loopA.db")
	loopB := filepath.Join(srcDir, "loopB.db")
	if err := os.Symlink(loopB, loopA); err != nil {
		t.Fatalf("symlink loopA: %v", err)
	}
	if err := os.Symlink(loopA, loopB); err != nil {
		t.Fatalf("symlink loopB: %v", err)
	}
	danglingMem := filepath.Join(srcDir, "dangling-mem.db")
	if err := os.Symlink(filepath.Join(srcDir, ":memory:"), danglingMem); err != nil {
		t.Fatalf("symlink danglingMem: %v", err)
	}

	cases := []struct {
		name string
		src  string
	}{
		{name: "missing_source", src: filepath.Join(srcDir, "does-not-exist.db")},
		{name: "directory_source", src: srcDir},
		{name: "symlink_loop", src: loopA},
		{name: "dangling_symlink_to_memory", src: danglingMem},
	}

	for _, tc := range cases {
		for _, dry := range []bool{true, false} {
			emptyTargetDir := t.TempDir()
			cfg := config.Config{Host: "127.0.0.1", Port: 8996, DataDir: emptyTargetDir}
			args := []string{"--legacy-db", tc.src}
			if dry {
				args = append([]string{"--dry-run"}, args...)
			}
			var out bytes.Buffer
			err := runImportLegacy(ctx, cfg, args, &out)
			if !errors.Is(err, importer.ErrInvalidOptions) {
				t.Fatalf("R9-05 %s dry=%v expected ErrInvalidOptions, got %v", tc.name, dry, err)
			}
			entries, rErr := os.ReadDir(emptyTargetDir)
			if rErr != nil {
				t.Fatalf("readdir emptyTargetDir: %v", rErr)
			}
			if len(entries) != 0 {
				names := make([]string, 0, len(entries))
				for _, e := range entries {
					names = append(names, e.Name())
				}
				t.Fatalf("R9-05 %s dry=%v initialized target DB in empty dir: %v", tc.name, dry, names)
			}
		}
	}
}

// TestR10_01_CLISymlinkDotDotForLegacyDBAndEnvTargetPaths reproduces Codex Round 10 R10-01:
// base/link -> base/real/child with distinct DBs at base/real/gian.db and base/gian.db:
//  1. CLI --legacy-db base/link/../gian.db (both --dry-run and real) imports base/real/gian.db
//     (NOT base/gian.db), keeping both source DB SHA-256 hashes unchanged;
//  2. GIAN_DB_PATH=base/link/../gian-v2.db and GIAN_DATA_DIR=base/link/.. resolve to base/real/...
//     (NOT base/...);
//  3. Same-file collision through symlink/.. is rejected cleanly.
func TestR10_01_CLISymlinkDotDotForLegacyDBAndEnvTargetPaths(t *testing.T) {
	ctx := context.Background()

	setupFixture := func(t *testing.T) (base, realDir, linkPath, realSource, siblingSource, realSHA, siblingSHA string) {
		t.Helper()
		base = t.TempDir()
		realDir = filepath.Join(base, "real")
		realChild := filepath.Join(realDir, "child")
		if err := os.MkdirAll(realChild, 0o700); err != nil {
			t.Fatalf("mkdir real/child: %v", err)
		}
		linkPath = filepath.Join(base, "link")
		if err := os.Symlink(realChild, linkPath); err != nil {
			t.Fatalf("symlink link -> real/child: %v", err)
		}
		seed := func(path, sessID string) string {
			db, err := sql.Open("sqlite3", path)
			if err != nil {
				t.Fatalf("open %s: %v", path, err)
			}
			_, err = db.Exec(`
				CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);
				INSERT INTO sessions VALUES (?, NULL, 'claude', ?, 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			`, sessID, sessID)
			if err != nil {
				t.Fatalf("seed %s: %v", path, err)
			}
			_ = db.Close()
			sha, err := importer.FileSHA256(path)
			if err != nil {
				t.Fatalf("sha %s: %v", path, err)
			}
			return sha
		}
		realSource = filepath.Join(realDir, "gian.db")
		siblingSource = filepath.Join(base, "gian.db")
		realSHA = seed(realSource, "sess-real-cli")
		siblingSHA = seed(siblingSource, "sess-sibling-cli")
		return
	}

	t.Run("cli_legacy_db_through_symlink_dotdot_selects_real_db", func(t *testing.T) {
		_, _, linkPath, realSource, siblingSource, realSHABefore, siblingSHABefore := setupFixture(t)
		rawThroughLink := linkPath + string(filepath.Separator) + ".." + string(filepath.Separator) + "gian.db"
		targetDir := t.TempDir()
		cfg := config.Config{Host: "127.0.0.1", Port: 8997, DataDir: targetDir}

		var dryOut bytes.Buffer
		if err := runImportLegacy(ctx, cfg, []string{"--dry-run", "--retain-days=0", "--legacy-db", rawThroughLink}, &dryOut); err != nil {
			t.Fatalf("R10-01 CLI --dry-run failed: %v", err)
		}
		var realOut bytes.Buffer
		if err := runImportLegacy(ctx, cfg, []string{"--retain-days=0", "--legacy-db", rawThroughLink}, &realOut); err != nil {
			t.Fatalf("R10-01 CLI real import failed: %v", err)
		}

		store, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db"), LogWriter: io.Discard})
		if err != nil {
			t.Fatalf("open imported target: %v", err)
		}
		defer store.Close()

		var realCount, siblingCount int
		_ = store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id = 'sess-real-cli'`).Scan(&realCount)
		_ = store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id = 'sess-sibling-cli'`).Scan(&siblingCount)
		if realCount != 1 || siblingCount != 0 {
			t.Fatalf("R10-01 CLI imported wrong DB! realCount=%d siblingCount=%d (want 1, 0)", realCount, siblingCount)
		}
		realSHAAfter, _ := importer.FileSHA256(realSource)
		siblingSHAAfter, _ := importer.FileSHA256(siblingSource)
		if realSHAAfter != realSHABefore || siblingSHAAfter != siblingSHABefore {
			t.Fatalf("R10-01 CLI mutated source DBs!")
		}
	})

	t.Run("gian_db_path_and_gian_data_dir_through_symlink_dotdot", func(t *testing.T) {
		base, realDir, linkPath, _, _, _, _ := setupFixture(t)
		rawDBOverride := linkPath + string(filepath.Separator) + ".." + string(filepath.Separator) + "gian-v2.db"
		rawDataDir := linkPath + string(filepath.Separator) + ".."

		// Verify loadConfigStrict resolves GIAN_DATA_DIR and GIAN_DB_PATH to base/real/...
		cfg1, err := loadConfigStrict(func(k string) (string, bool) {
			switch k {
			case "GIAN_DATA_DIR":
				return rawDataDir, true
			case "GIAN_DB_PATH":
				return rawDBOverride, true
			}
			return "", false
		})
		if err != nil {
			t.Fatalf("R10-01 loadConfigStrict failed: %v", err)
		}
		canonReal, _ := sqlite.CanonicalizePath(realDir)
		if cfg1.DataDir != canonReal || cfg1.DBPath() != filepath.Join(canonReal, "gian-v2.db") {
			t.Fatalf("R10-01 loadConfigStrict resolved wrong dirs: DataDir=%q DBPath=%q want base=%q", cfg1.DataDir, cfg1.DBPath(), canonReal)
		}

		// Run import with rawDataDir (using default legacy gian.db -> base/real/gian.db -> base/real/gian-v2.db)!
		rawCfg := config.Config{Host: "127.0.0.1", Port: 8997, DataDir: rawDataDir, DBPathOverride: rawDBOverride}
		var out bytes.Buffer
		if err := runImportLegacy(ctx, rawCfg, nil, &out); err != nil {
			t.Fatalf("R10-01 runImportLegacy via GIAN_DATA_DIR/GIAN_DB_PATH symlink/.. failed: %v", err)
		}
		if _, err := os.Stat(filepath.Join(realDir, "gian-v2.db")); err != nil {
			t.Fatalf("R10-01 expected gian-v2.db in base/real/: %v", err)
		}
		if _, err := os.Stat(filepath.Join(base, "gian-v2.db")); !os.IsNotExist(err) {
			t.Fatalf("R10-01 gian-v2.db was wrongly created in lexically collapsed base/!")
		}

		// Collision through symlink/.. MUST fail closed!
		var colOut bytes.Buffer
		if err := runImportLegacy(ctx, rawCfg, []string{"--dry-run", "--legacy-db", rawDBOverride}, &colOut); !errors.Is(err, importer.ErrInvalidOptions) {
			t.Fatalf("R10-01 collision through symlink/.. expected ErrInvalidOptions, got %v", err)
		}
	})
}

// TestR10_03_CLIHardLinkedSourceDBOrSidecarsNeverInitializesTarget reproduces Codex Round 10 R10-03:
// CLI --dry-run and real import against a hard-linked source DB, hard-linked -wal, or hard-linked -shm
// MUST fail BEFORE sqlite.Open, leaving an initially empty target directory completely empty (0 files)!
func TestR10_03_CLIHardLinkedSourceDBOrSidecarsNeverInitializesTarget(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name      string
		linkWhich string // "db", "wal", "shm"
	}{
		{name: "hard_linked_main_db", linkWhich: "db"},
		{name: "hard_linked_wal", linkWhich: "wal"},
		{name: "hard_linked_shm", linkWhich: "shm"},
	}

	for _, tc := range cases {
		for _, dry := range []bool{true, false} {
			srcDir := t.TempDir()
			srcDB := filepath.Join(srcDir, "gian.db")
			ldb, err := sql.Open("sqlite3", srcDB)
			if err != nil {
				t.Fatalf("open srcDB: %v", err)
			}
			_, err = ldb.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);`)
			if err != nil {
				t.Fatalf("seed srcDB: %v", err)
			}
			_ = ldb.Close()

			// Create dummy -wal and -shm files so we can hard-link the chosen one.
			if tc.linkWhich == "wal" {
				if err := os.WriteFile(srcDB+"-wal", []byte("wal-bytes"), 0o600); err != nil {
					t.Fatalf("write wal: %v", err)
				}
				if err := os.Link(srcDB+"-wal", filepath.Join(srcDir, "extra-wal-link")); err != nil {
					t.Fatalf("link wal: %v", err)
				}
			} else if tc.linkWhich == "shm" {
				if err := os.WriteFile(srcDB+"-shm", []byte("shm-bytes"), 0o600); err != nil {
					t.Fatalf("write shm: %v", err)
				}
				if err := os.Link(srcDB+"-shm", filepath.Join(srcDir, "extra-shm-link")); err != nil {
					t.Fatalf("link shm: %v", err)
				}
			} else {
				if err := os.Link(srcDB, filepath.Join(srcDir, "extra-db-link")); err != nil {
					t.Fatalf("link db: %v", err)
				}
			}

			emptyTargetDir := t.TempDir()
			cfg := config.Config{Host: "127.0.0.1", Port: 8998, DataDir: emptyTargetDir}
			args := []string{"--legacy-db", srcDB}
			if dry {
				args = append([]string{"--dry-run"}, args...)
			}
			var out bytes.Buffer
			err = runImportLegacy(ctx, cfg, args, &out)
			if err == nil {
				t.Fatalf("R10-03 %s dry=%v expected hard-link rejection error, got nil", tc.name, dry)
			}
			entries, rErr := os.ReadDir(emptyTargetDir)
			if rErr != nil {
				t.Fatalf("readdir emptyTargetDir: %v", rErr)
			}
			if len(entries) != 0 {
				names := make([]string, 0, len(entries))
				for _, e := range entries {
					names = append(names, e.Name())
				}
				t.Fatalf("R10-03 %s dry=%v initialized target DB in empty dir: %v", tc.name, dry, names)
			}
		}
	}
}

// TestR11_01_CLIRejectsNonDirTraversalInDataDirDBPathAndLegacyDir reproduces Codex Round 11 R11-01:
// base/foo/.. (where base/foo is a regular file or symlink-to-file) in GIAN_DATA_DIR, GIAN_DB_PATH,
// --legacy-dir, or --legacy-db (plus trailing separator on DB paths) MUST fail BEFORE creating gian-v2.db!
func TestR11_01_CLIRejectsNonDirTraversalInDataDirDBPathAndLegacyDir(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	regFile := filepath.Join(base, "foo")
	if err := os.WriteFile(regFile, []byte("regular-file"), 0o600); err != nil {
		t.Fatalf("write foo: %v", err)
	}
	symToFile := filepath.Join(base, "link_to_foo")
	if err := os.Symlink(regFile, symToFile); err != nil {
		t.Fatalf("symlink link_to_foo: %v", err)
	}

	sep := string(filepath.Separator)

	// 1. loadConfigStrict MUST reject GIAN_DATA_DIR and GIAN_DB_PATH traversing a regular file or symlink-to-file.
	for _, tc := range []struct {
		name string
		env  map[string]string
	}{
		{name: "data_dir_file_dotdot", env: map[string]string{"GIAN_DATA_DIR": regFile + sep + ".."}},
		{name: "data_dir_symfile_dotdot", env: map[string]string{"GIAN_DATA_DIR": symToFile + sep + ".."}},
		{name: "data_dir_file_trailing_sep", env: map[string]string{"GIAN_DATA_DIR": regFile + sep}},
		{name: "db_path_file_dotdot", env: map[string]string{"GIAN_DATA_DIR": base, "GIAN_DB_PATH": regFile + sep + ".." + sep + "gian-v2.db"}},
		{name: "db_path_symfile_dotdot", env: map[string]string{"GIAN_DATA_DIR": base, "GIAN_DB_PATH": symToFile + sep + ".." + sep + "gian-v2.db"}},
		{name: "db_path_trailing_sep", env: map[string]string{"GIAN_DATA_DIR": base, "GIAN_DB_PATH": filepath.Join(base, "gian-v2.db") + sep}},
	} {
		if _, err := loadConfigStrict(func(k string) (string, bool) {
			v, ok := tc.env[k]
			return v, ok
		}); !errors.Is(err, importer.ErrInvalidOptions) {
			t.Fatalf("R11-01 loadConfigStrict(%s) expected ErrInvalidOptions, got %v", tc.name, err)
		}
	}

	// 2. runImportLegacy MUST reject non-dir traversal in DataDir, DBPathOverride, --legacy-dir, and --legacy-db
	//    on BOTH --dry-run and real import WITHOUT creating gian-v2.db!
	cliCases := []struct {
		name string
		cfg  config.Config
		args []string
	}{
		{name: "cfg_datadir_file_dotdot", cfg: config.Config{Host: "127.0.0.1", Port: 8999, DataDir: regFile + sep + ".."}, args: nil},
		{name: "cfg_datadir_symfile_dotdot", cfg: config.Config{Host: "127.0.0.1", Port: 8999, DataDir: symToFile + sep + ".."}, args: nil},
		{name: "cfg_dbpath_file_dotdot", cfg: config.Config{Host: "127.0.0.1", Port: 8999, DataDir: base, DBPathOverride: regFile + sep + ".." + sep + "gian-v2.db"}, args: []string{"--legacy-db", legDB}},
		{name: "flag_legacydir_file_dotdot", cfg: config.Config{Host: "127.0.0.1", Port: 8999, DataDir: base}, args: []string{"--legacy-db", legDB, "--legacy-dir", regFile + sep + ".."}},
		{name: "flag_legacydb_file_dotdot", cfg: config.Config{Host: "127.0.0.1", Port: 8999, DataDir: base}, args: []string{"--legacy-db", regFile + sep + ".." + sep + "gian.db"}},
		{name: "flag_legacydb_trailing_sep", cfg: config.Config{Host: "127.0.0.1", Port: 8999, DataDir: base}, args: []string{"--legacy-db", legDB + sep}},
	}
	for _, tc := range cliCases {
		for _, dry := range []bool{true, false} {
			args := append([]string(nil), tc.args...)
			if dry {
				args = append([]string{"--dry-run"}, args...)
			}
			var out bytes.Buffer
			if err := runImportLegacy(ctx, tc.cfg, args, &out); !errors.Is(err, importer.ErrInvalidOptions) {
				t.Fatalf("R11-01 CLI %s dry=%v expected ErrInvalidOptions, got %v", tc.name, dry, err)
			}
			if _, statErr := os.Stat(filepath.Join(base, "gian-v2.db")); !os.IsNotExist(statErr) {
				t.Fatalf("R11-01 CLI %s dry=%v created base/gian-v2.db!", tc.name, dry)
			}
		}
	}
}

// TestR11_04_CLIExplicitInvalidLegacyDirFailsBeforeTargetDBCreation reproduces Codex Round 11 R11-04:
// explicitly passing a missing, dangling-symlink, or regular-file --legacy-dir MUST fail identically
// in BOTH --dry-run and real import BEFORE sqlite.Open, leaving an empty target directory with 0 files!
func TestR11_04_CLIExplicitInvalidLegacyDirFailsBeforeTargetDBCreation(t *testing.T) {
	ctx := context.Background()
	srcDir := t.TempDir()
	legDB := filepath.Join(srcDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()
	if err := os.WriteFile(filepath.Join(srcDir, "settings.json"), []byte(`{"theme":"amber"}`), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}

	danglingDir := filepath.Join(srcDir, "dangling-dir")
	if err := os.Symlink(filepath.Join(srcDir, "nonexistent-target"), danglingDir); err != nil {
		t.Fatalf("symlink danglingDir: %v", err)
	}
	regFile := filepath.Join(srcDir, "regular-file")
	if err := os.WriteFile(regFile, []byte("file"), 0o600); err != nil {
		t.Fatalf("write regularFile: %v", err)
	}

	badLegacyDirs := []struct {
		name string
		dir  string
	}{
		{name: "missing_legacy_dir", dir: filepath.Join(srcDir, "does-not-exist")},
		{name: "dangling_symlink_legacy_dir", dir: danglingDir},
		{name: "regular_file_legacy_dir", dir: regFile},
	}

	for _, tc := range badLegacyDirs {
		for _, dry := range []bool{true, false} {
			emptyTargetDir := t.TempDir()
			cfg := config.Config{Host: "127.0.0.1", Port: 8999, DataDir: emptyTargetDir}
			args := []string{"--legacy-db", legDB, "--legacy-dir", tc.dir}
			if dry {
				args = append([]string{"--dry-run"}, args...)
			}
			var out bytes.Buffer
			if err := runImportLegacy(ctx, cfg, args, &out); !errors.Is(err, importer.ErrInvalidOptions) {
				t.Fatalf("R11-04 CLI %s dry=%v expected ErrInvalidOptions, got %v", tc.name, dry, err)
			}
			entries, rErr := os.ReadDir(emptyTargetDir)
			if rErr != nil {
				t.Fatalf("readdir emptyTargetDir: %v", rErr)
			}
			if len(entries) != 0 {
				names := make([]string, 0, len(entries))
				for _, e := range entries {
					names = append(names, e.Name())
				}
				t.Fatalf("R11-04 CLI %s dry=%v initialized target DB in empty dir: %v", tc.name, dry, names)
			}
		}
	}
}

// TestR12_02_CLIGianDBPathDirectoryOnlySymlinkRejectedNoFileCreated reproduces Codex Round 12 R12-02:
// setting GIAN_DB_PATH=alias (where alias -> missing/) or chained alias2 -> alias -> missing/ MUST
// fail in both --dry-run and real import without creating a regular file named "missing".
func TestR12_02_CLIGianDBPathDirectoryOnlySymlinkRejectedNoFileCreated(t *testing.T) {
	ctx := context.Background()
	srcDir := t.TempDir()
	legDB := filepath.Join(srcDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	if _, err := ldb.Exec(`CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);`); err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	base := t.TempDir()
	alias := filepath.Join(base, "alias")
	if err := os.Symlink("missing/", alias); err != nil {
		t.Fatalf("symlink alias -> missing/: %v", err)
	}
	alias2 := filepath.Join(base, "alias2")
	if err := os.Symlink("alias", alias2); err != nil {
		t.Fatalf("symlink alias2 -> alias: %v", err)
	}

	for _, tc := range []struct {
		name string
		path string
	}{
		{name: "direct_dangling_slash", path: alias},
		{name: "chained_dangling_slash", path: alias2},
	} {
		// 1. loadConfigStrict rejects GIAN_DB_PATH immediately with ErrInvalidOptions + ENOTDIR
		_, cfgErr := loadConfigStrict(func(k string) (string, bool) {
			switch k {
			case "GIAN_DATA_DIR":
				return base, true
			case "GIAN_DB_PATH":
				return tc.path, true
			default:
				return "", false
			}
		})
		if !errors.Is(cfgErr, importer.ErrInvalidOptions) || !errors.Is(cfgErr, syscall.ENOTDIR) {
			t.Fatalf("R12-02 %s loadConfigStrict expected ErrInvalidOptions+ENOTDIR, got %v", tc.name, cfgErr)
		}

		// 2. Direct runImportLegacy with cfg.DBPathOverride also rejects in both dry-run and real import
		for _, dry := range []bool{true, false} {
			cfg := config.Config{Host: "127.0.0.1", Port: 8999, DataDir: base, DBPathOverride: tc.path}
			args := []string{"--legacy-db", legDB}
			if dry {
				args = append([]string{"--dry-run"}, args...)
			}
			var out bytes.Buffer
			err := runImportLegacy(ctx, cfg, args, &out)
			if !errors.Is(err, importer.ErrInvalidOptions) || !errors.Is(err, syscall.ENOTDIR) {
				t.Fatalf("R12-02 %s runImportLegacy dry=%v expected ErrInvalidOptions+ENOTDIR, got %v", tc.name, dry, err)
			}
			if _, stErr := os.Lstat(filepath.Join(base, "missing")); !os.IsNotExist(stErr) {
				t.Fatalf("R12-02 %s dry=%v unexpectedly created %q!", tc.name, dry, filepath.Join(base, "missing"))
			}
		}
	}

	// 3. Default gian-v2.db inside GIAN_DATA_DIR being a symlink -> missing/ is also rejected!
	dirWithDanglingDefault := t.TempDir()
	if err := os.Symlink("missing/", filepath.Join(dirWithDanglingDefault, "gian-v2.db")); err != nil {
		t.Fatalf("symlink default gian-v2.db -> missing/: %v", err)
	}
	for _, dry := range []bool{true, false} {
		cfg := config.Config{Host: "127.0.0.1", Port: 8999, DataDir: dirWithDanglingDefault}
		args := []string{"--legacy-db", legDB}
		if dry {
			args = append([]string{"--dry-run"}, args...)
		}
		var out bytes.Buffer
		err := runImportLegacy(ctx, cfg, args, &out)
		if !errors.Is(err, importer.ErrInvalidOptions) || !errors.Is(err, syscall.ENOTDIR) {
			t.Fatalf("R12-02 default gian-v2.db -> missing/ dry=%v expected ErrInvalidOptions+ENOTDIR, got %v", dry, err)
		}
		if _, stErr := os.Lstat(filepath.Join(dirWithDanglingDefault, "missing")); !os.IsNotExist(stErr) {
			t.Fatalf("R12-02 default gian-v2.db -> missing/ dry=%v unexpectedly created missing!", dry)
		}
	}
}

// TestR12_03_CLIExplicitEmptyLegacyDirRejectedBeforeTargetDBCreation reproduces Codex Round 12 R12-03:
// explicitly passing --legacy-dir "" or --legacy-dir="" MUST fail BEFORE target DB initialization
// in both --dry-run and real import, while omitting --legacy-dir continues to infer the default dir.
func TestR12_03_CLIExplicitEmptyLegacyDirRejectedBeforeTargetDBCreation(t *testing.T) {
	ctx := context.Background()
	srcDir := t.TempDir()
	legDB := filepath.Join(srcDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	if _, err := ldb.Exec(`CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);`); err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()
	if err := os.WriteFile(filepath.Join(srcDir, "settings.json"), []byte(`{"theme":"solarized"}`), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}

	explicitEmptyArgs := []struct {
		name string
		args []string
	}{
		{name: "separate_empty", args: []string{"--legacy-db", legDB, "--legacy-dir", ""}},
		{name: "equals_empty", args: []string{"--legacy-db", legDB, "--legacy-dir="}},
		{name: "single_dash_empty", args: []string{"--legacy-db", legDB, "-legacy-dir", ""}},
		{name: "whitespace_only", args: []string{"--legacy-db", legDB, "--legacy-dir", "   "}},
	}

	for _, tc := range explicitEmptyArgs {
		for _, dry := range []bool{true, false} {
			emptyTargetDir := t.TempDir()
			cfg := config.Config{Host: "127.0.0.1", Port: 8999, DataDir: emptyTargetDir}
			args := append([]string(nil), tc.args...)
			if dry {
				args = append([]string{"--dry-run"}, args...)
			}
			var out bytes.Buffer
			if err := runImportLegacy(ctx, cfg, args, &out); !errors.Is(err, importer.ErrInvalidOptions) {
				t.Fatalf("R12-03 %s dry=%v expected ErrInvalidOptions, got %v", tc.name, dry, err)
			}
			entries, rErr := os.ReadDir(emptyTargetDir)
			if rErr != nil {
				t.Fatalf("readdir emptyTargetDir: %v", rErr)
			}
			if len(entries) != 0 {
				t.Fatalf("R12-03 %s dry=%v initialized target DB in empty dir: %d entries", tc.name, dry, len(entries))
			}
		}
	}

	// Omitting --legacy-dir continues to infer filepath.Dir(legacyDB) and imports settings.json cleanly!
	targetDir := t.TempDir()
	cfg := config.Config{Host: "127.0.0.1", Port: 8999, DataDir: targetDir}
	var out bytes.Buffer
	if err := runImportLegacy(ctx, cfg, []string{"--legacy-db", legDB}, &out); err != nil {
		t.Fatalf("R12-03 omitted --legacy-dir should succeed, got %v", err)
	}
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open imported target db: %v", err)
	}
	defer tdb.Close()
	var theme string
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'theme'`).Scan(&theme); err != nil {
		t.Fatalf("R12-03 omitted --legacy-dir did not import settings.json theme: %v", err)
	}
	if theme != `"solarized"` && theme != "solarized" {
		t.Fatalf("R12-03 unexpected imported theme %q", theme)
	}
}

// TestR13_02_CLIRejectsUnexpectedPositionalArgsBeforeStorageOpen reproduces Codex Round 13 R13-02:
// invocations like `import-legacy --legacy-db <fixture> --copy-memory false --dry-run` stop Go flag
// parsing at the positional token "false" and previously silently ignored --dry-run and ran a real
// import. Must reject fs.NArg() != 0 strictly BEFORE sqlite.Open with zero writes to target dir!
func TestR13_02_CLIRejectsUnexpectedPositionalArgsBeforeStorageOpen(t *testing.T) {
	ctx := context.Background()
	srcDir := t.TempDir()
	legDB := filepath.Join(srcDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`
		CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
		INSERT INTO config (key, value) VALUES ('theme', '"dark"');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	badInvocations := []struct {
		name string
		args []string
	}{
		{name: "bool_space_false_before_dry_run", args: []string{"--legacy-db", legDB, "--copy-memory", "false", "--dry-run"}},
		{name: "extra_positional_before_dry_run", args: []string{"extra", "--legacy-db", legDB, "--dry-run"}},
		{name: "trailing_positional_after_flags", args: []string{"--legacy-db", legDB, "--dry-run", "stray"}},
		{name: "double_dash_before_dry_run", args: []string{"--legacy-db", legDB, "--", "--dry-run"}},
	}

	for _, tc := range badInvocations {
		emptyTargetDir := t.TempDir()
		cfg := config.Config{Host: "127.0.0.1", Port: 8999, DataDir: emptyTargetDir}
		var out bytes.Buffer
		err := runImportLegacy(ctx, cfg, tc.args, &out)
		if !errors.Is(err, importer.ErrInvalidOptions) {
			t.Fatalf("R13-02 %s expected ErrInvalidOptions, got %v", tc.name, err)
		}
		entries, rErr := os.ReadDir(emptyTargetDir)
		if rErr != nil {
			t.Fatalf("readdir emptyTargetDir: %v", rErr)
		}
		if len(entries) != 0 {
			t.Fatalf("R13-02 %s unexpectedly wrote %d entries into empty target dir!", tc.name, len(entries))
		}
	}

	// Properly formatted boolean flag (--copy-memory=false --dry-run) still succeeds as a true dry-run!
	dryTargetDir := t.TempDir()
	cfg := config.Config{Host: "127.0.0.1", Port: 8999, DataDir: dryTargetDir}
	var out bytes.Buffer
	if err := runImportLegacy(ctx, cfg, []string{"--legacy-db", legDB, "--copy-memory=false", "--dry-run"}, &out); err != nil {
		t.Fatalf("R13-02 valid --copy-memory=false --dry-run failed: %v", err)
	}
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dryTargetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open dry target db: %v", err)
	}
	defer tdb.Close()
	var theme string
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'theme'`).Scan(&theme); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("R13-02 valid dry-run should NOT persist theme config, got theme=%q err=%v", theme, err)
	}
}

// TestR13_03_CLICanonicalWhitespaceSymlinksRejectedBeforeTargetDBInit reproduces Codex Round 13 R13-03:
// valid --legacy-db symlinks resolving to "gian.db " / " gian.db" and valid --legacy-dir symlinks
// resolving to "data " / " data" MUST be rejected in CLI preflight BEFORE sqlite.Open in both
// --dry-run and real import modes, leaving an initially empty target directory completely empty!
func TestR13_03_CLICanonicalWhitespaceSymlinksRejectedBeforeTargetDBInit(t *testing.T) {
	ctx := context.Background()
	srcRoot := t.TempDir()

	// Create valid legacy DBs with trailing/leading space basenames + symlinks pointing to them.
	trailingDB := filepath.Join(srcRoot, "gian.db ")
	leadingDB := filepath.Join(srcRoot, " gian.db")
	normalDB := filepath.Join(srcRoot, "gian.db")
	for _, p := range []string{trailingDB, leadingDB, normalDB} {
		ldb, err := sql.Open("sqlite3", p)
		if err != nil {
			t.Fatalf("open %q: %v", p, err)
		}
		if _, err := ldb.Exec(`CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);`); err != nil {
			t.Fatalf("seed %q: %v", p, err)
		}
		_ = ldb.Close()
	}
	linkTrailingDB := filepath.Join(srcRoot, "link-trailing-db")
	if err := os.Symlink(trailingDB, linkTrailingDB); err != nil {
		t.Fatalf("symlink link-trailing-db: %v", err)
	}
	linkLeadingDB := filepath.Join(srcRoot, "link-leading-db")
	if err := os.Symlink(leadingDB, linkLeadingDB); err != nil {
		t.Fatalf("symlink link-leading-db: %v", err)
	}

	// Create valid legacy dirs with trailing/leading space basenames + symlinks pointing to them.
	trailingDir := filepath.Join(srcRoot, "data ")
	leadingDir := filepath.Join(srcRoot, " data")
	for _, d := range []string{trailingDir, leadingDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %q: %v", d, err)
		}
	}
	linkTrailingDir := filepath.Join(srcRoot, "link-trailing-dir")
	if err := os.Symlink(trailingDir, linkTrailingDir); err != nil {
		t.Fatalf("symlink link-trailing-dir: %v", err)
	}
	linkLeadingDir := filepath.Join(srcRoot, "link-leading-dir")
	if err := os.Symlink(leadingDir, linkLeadingDir); err != nil {
		t.Fatalf("symlink link-leading-dir: %v", err)
	}

	cases := []struct {
		name string
		args []string
	}{
		{name: "symlink_to_trailing_space_legacy_db", args: []string{"--legacy-db", linkTrailingDB}},
		{name: "symlink_to_leading_space_legacy_db", args: []string{"--legacy-db", linkLeadingDB}},
		{name: "symlink_to_trailing_space_legacy_dir", args: []string{"--legacy-db", normalDB, "--legacy-dir", linkTrailingDir}},
		{name: "symlink_to_leading_space_legacy_dir", args: []string{"--legacy-db", normalDB, "--legacy-dir", linkLeadingDir}},
	}

	for _, tc := range cases {
		for _, dry := range []bool{true, false} {
			emptyTargetDir := t.TempDir()
			cfg := config.Config{Host: "127.0.0.1", Port: 8999, DataDir: emptyTargetDir}
			args := append([]string(nil), tc.args...)
			if dry {
				args = append([]string{"--dry-run"}, args...)
			}
			var out bytes.Buffer
			err := runImportLegacy(ctx, cfg, args, &out)
			if !errors.Is(err, importer.ErrInvalidOptions) {
				t.Fatalf("R13-03 %s dry=%v expected ErrInvalidOptions, got %v", tc.name, dry, err)
			}
			entries, rErr := os.ReadDir(emptyTargetDir)
			if rErr != nil {
				t.Fatalf("readdir emptyTargetDir: %v", rErr)
			}
			if len(entries) != 0 {
				names := make([]string, 0, len(entries))
				for _, e := range entries {
					names = append(names, e.Name())
				}
				t.Fatalf("R13-03 %s dry=%v initialized target DB in empty dir: %v", tc.name, dry, names)
			}
		}
	}

	// Also verify GIAN_DATA_DIR and GIAN_DB_PATH symlinks targeting trailing/leading space paths fail in loadConfigStrict!
	targetTrailing := filepath.Join(srcRoot, "target ")
	if err := os.MkdirAll(targetTrailing, 0o700); err != nil {
		t.Fatalf("mkdir targetTrailing: %v", err)
	}
	linkTargetDir := filepath.Join(srcRoot, "link-target-dir")
	if err := os.Symlink(targetTrailing, linkTargetDir); err != nil {
		t.Fatalf("symlink linkTargetDir: %v", err)
	}
	if _, err := loadConfigStrict(func(k string) (string, bool) {
		if k == "GIAN_DATA_DIR" {
			return linkTargetDir, true
		}
		return "", false
	}); !errors.Is(err, importer.ErrInvalidOptions) {
		t.Fatalf("R13-03 GIAN_DATA_DIR symlink -> trailing space expected ErrInvalidOptions, got %v", err)
	}
	linkTargetDB := filepath.Join(srcRoot, "link-target-db")
	if err := os.Symlink(filepath.Join(srcRoot, "gian-v2.db "), linkTargetDB); err != nil {
		t.Fatalf("symlink linkTargetDB: %v", err)
	}
	if _, err := loadConfigStrict(func(k string) (string, bool) {
		switch k {
		case "GIAN_DATA_DIR":
			return srcRoot, true
		case "GIAN_DB_PATH":
			return linkTargetDB, true
		default:
			return "", false
		}
	}); !errors.Is(err, importer.ErrInvalidOptions) {
		t.Fatalf("R13-03 GIAN_DB_PATH symlink -> trailing space expected ErrInvalidOptions, got %v", err)
	}
}
