package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/importer"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func seedAutoUpgradeLegacyDir(t *testing.T, dir string, withBadTimestamp bool) (string, string) {
	t.Helper()
	legDB := filepath.Join(dir, "gian.db")
	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	recentTS := time.Now().UTC().Add(-2 * time.Hour).Format(time.RFC3339)
	oldTS := time.Now().UTC().Add(-90 * 24 * time.Hour).Format(time.RFC3339)
	if withBadTimestamp {
		recentTS = "not-a-timestamp"
	}
	_, err = db.Exec(`
		CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, path TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, session_id TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO workspaces VALUES ('ws-auto', 'AutoWS', '/tmp/auto-ws', ?, ?);
		INSERT INTO sessions VALUES ('sess-recent', 'ws-auto', 'claude', 'Recent', 'idle', ?, ?);
		INSERT INTO sessions VALUES ('sess-old', 'ws-auto', 'claude', 'Old', 'idle', ?, ?);
		INSERT INTO sessions VALUES ('sess-bot-old', NULL, 'claude', 'BotPrimary', 'idle', ?, ?);
		INSERT INTO pa_bots VALUES ('bot-auto', 'AutoBot', 'sess-bot-old', ?, ?);
	`, recentTS, recentTS, recentTS, recentTS, oldTS, oldTS, oldTS, oldTS, oldTS, oldTS)
	if err != nil {
		_ = db.Close()
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	memDir := filepath.Join(dir, "bots", "bot-auto", "memory")
	if err := os.MkdirAll(memDir, 0o755); err != nil {
		t.Fatalf("mkdir memory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(memDir, "MEMORY.md"), []byte("# Auto Memory\n"), 0o644); err != nil {
		t.Fatalf("write MEMORY.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"theme":"dark"}`), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}
	sha, err := importer.FileSHA256(legDB)
	if err != nil {
		t.Fatalf("hash legacy db: %v", err)
	}
	return legDB, sha
}

func TestP0_1_AutoLegacyImportOnFirstLaunchAtomicAndInPlaceSafe(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	legDB, beforeSHA := seedAutoUpgradeLegacyDir(t, dataDir, false)

	cfg := config.Config{
		DataDir: dataDir,
		Host:    "127.0.0.1",
		Port:    0,
	}

	var stdout bytes.Buffer
	if err := maybeAutoImportLegacy(ctx, cfg, &stdout, nil); err != nil {
		t.Fatalf("maybeAutoImportLegacy failed: %v", err)
	}

	outStr := stdout.String()
	for _, want := range []string{"[gian] legacy-import: starting", "[gian] legacy-import: importing sessions", "[gian] legacy-import: verifying", "[gian] legacy-import: complete"} {
		if !strings.Contains(outStr, want) {
			t.Fatalf("expected progress line %q in stdout:\n%s", want, outStr)
		}
	}

	// Verify legacy DB SHA-256 is untouched and no .importing staging files remain.
	afterSHA, err := importer.FileSHA256(legDB)
	if err != nil || afterSHA != beforeSHA {
		t.Fatalf("legacy gian.db mutated: before=%s after=%s err=%v", beforeSHA, afterSHA, err)
	}
	for _, leftover := range []string{"gian-v2.db.importing", "gian-v2.db.importing-wal", "gian-v2.db.importing-shm"} {
		if _, err := os.Stat(filepath.Join(dataDir, leftover)); !os.IsNotExist(err) {
			t.Fatalf("unexpected leftover staging file %s", leftover)
		}
	}

	// Open promoted gian-v2.db and verify retained vs pruned sessions (default RetainDays=30).
	store, err := sqlite.Open(ctx, sqlite.Options{Path: cfg.DBPath()})
	if err != nil {
		t.Fatalf("open promoted gian-v2.db: %v", err)
	}
	defer store.Close()

	var sessCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions`).Scan(&sessCount); err != nil {
		t.Fatalf("count sessions: %v", err)
	}
	// sess-recent + sess-bot-old retained; sess-old (90d) pruned!
	if sessCount != 2 {
		t.Fatalf("expected 2 retained sessions (recent + bot primary), got %d", sessCount)
	}
	theme, ok, err := store.Settings().GetRaw(ctx, "theme")
	if err != nil || !ok || theme != "dark" {
		t.Fatalf("expected theme=dark imported, got ok=%v val=%q err=%v", ok, theme, err)
	}
}

func TestP0_1_AutoLegacyImportFailureCleansStagingAndLeavesNoV2DB(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	_, _ = seedAutoUpgradeLegacyDir(t, dataDir, true)

	cfg := config.Config{
		DataDir: dataDir,
		Host:    "127.0.0.1",
		Port:    0,
	}

	var stdout bytes.Buffer
	err := maybeAutoImportLegacy(ctx, cfg, &stdout, nil)
	if err == nil {
		t.Fatalf("expected error for malformed legacy timestamp")
	}

	// Neither gian-v2.db nor gian-v2.db.importing* may exist after a failed migration!
	for _, name := range []string{"gian-v2.db", "gian-v2.db-wal", "gian-v2.db-shm", "gian-v2.db.importing", "gian-v2.db.importing-wal", "gian-v2.db.importing-shm"} {
		if _, statErr := os.Stat(filepath.Join(dataDir, name)); !os.IsNotExist(statErr) {
			t.Fatalf("failed auto-import left behind %s", name)
		}
	}
}

func TestP0_1_AutoLegacyImportRespectsDisableAndRetainDaysEnv(t *testing.T) {
	ctx := context.Background()

	// 1. GIAN_DISABLE_AUTO_LEGACY_IMPORT=1 skips auto-import completely.
	dirDisabled := t.TempDir()
	_, _ = seedAutoUpgradeLegacyDir(t, dirDisabled, false)
	t.Setenv("GIAN_DISABLE_AUTO_LEGACY_IMPORT", "1")
	cfgDis := config.Config{DataDir: dirDisabled, Host: "127.0.0.1", Port: 0}
	var out bytes.Buffer
	if err := maybeAutoImportLegacy(ctx, cfgDis, &out, nil); err != nil {
		t.Fatalf("disabled auto-import failed: %v", err)
	}
	if _, err := os.Stat(cfgDis.DBPath()); !os.IsNotExist(err) {
		t.Fatalf("disabled auto-import must not create gian-v2.db")
	}

	// 2. GIAN_LEGACY_IMPORT_RETAIN_DAYS=0 imports all sessions including 90d old ones.
	dirAll := t.TempDir()
	_, _ = seedAutoUpgradeLegacyDir(t, dirAll, false)
	t.Setenv("GIAN_DISABLE_AUTO_LEGACY_IMPORT", "0")
	t.Setenv("GIAN_LEGACY_IMPORT_RETAIN_DAYS", "0")
	cfgAll := config.Config{DataDir: dirAll, Host: "127.0.0.1", Port: 0}
	if err := maybeAutoImportLegacy(ctx, cfgAll, &out, nil); err != nil {
		t.Fatalf("retain-days=0 auto-import failed: %v", err)
	}
	store, err := sqlite.Open(ctx, sqlite.Options{Path: cfgAll.DBPath()})
	if err != nil {
		t.Fatalf("open gian-v2.db: %v", err)
	}
	defer store.Close()
	var sessCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions`).Scan(&sessCount); err != nil || sessCount != 3 {
		t.Fatalf("expected all 3 sessions when GIAN_LEGACY_IMPORT_RETAIN_DAYS=0, got %d err=%v", sessCount, err)
	}
}

func TestP1_4_And_P2_2_CLICopyConnectorsDefaultTrueAndDryRunLeavesNoTargetDB(t *testing.T) {
	ctx := context.Background()
	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	credVer := "11111111-2222-3333-4444-555555555555"
	connDir := filepath.Join(legDir, "bots", "bot-c", "connectors", "conn-c")
	if err := os.MkdirAll(connDir, 0o700); err != nil {
		t.Fatalf("mkdir connDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(connDir, credVer), []byte("Bearer tok\n"), 0o600); err != nil {
		t.Fatalf("write cred: %v", err)
	}

	db, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	nowTS := time.Now().UTC().Format(time.RFC3339)
	_, err = db.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_connectors (
			id TEXT PRIMARY KEY, bot_id TEXT, name TEXT, description TEXT, wake INTEGER,
			token_hash TEXT, credential_version TEXT, revoked_at TEXT, created_at TEXT
		);
		INSERT INTO pa_bots VALUES ('bot-c', 'ConnBot', ?, ?);
		INSERT INTO pa_connectors VALUES ('conn-c', 'bot-c', 'Hook', '', 1, 'th-1', ?, NULL, ?);
	`, nowTS, nowTS, credVer, nowTS)
	if err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = db.Close()

	// 1. P2-2: --dry-run into an empty target dir MUST exit 0 and NOT create gian-v2.db!
	targetDir := t.TempDir()
	cfg := config.Config{DataDir: targetDir, Host: "127.0.0.1", Port: 0}
	var dryOut bytes.Buffer
	if err := runImportLegacy(ctx, cfg, []string{"--dry-run", "--legacy-db", legDB, "--legacy-dir", legDir}, &dryOut); err != nil {
		t.Fatalf("dry-run failed: %v", err)
	}
	entries, err := os.ReadDir(targetDir)
	if err != nil {
		t.Fatalf("readdir targetDir: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("P2-2: --dry-run left behind %d files in empty target dir!", len(entries))
	}

	// 2. P1-4: real run without --copy-connectors MUST default to copying connector credentials + send!
	var realOut bytes.Buffer
	if err := runImportLegacy(ctx, cfg, []string{"--legacy-db", legDB, "--legacy-dir", legDir}, &realOut); err != nil {
		t.Fatalf("real import failed: %v", err)
	}
	var rep importer.ImportReport
	if err := json.Unmarshal(realOut.Bytes(), &rep); err != nil {
		t.Fatalf("unmarshal report: %v", err)
	}
	if !rep.Reconciliation.Verified || rep.Counts.ConnectorCredentialFile != 2 {
		t.Fatalf("P1-4: expected default --copy-connectors=true to copy cred+send (2 files), got %+v", rep)
	}
	if _, err := os.Stat(filepath.Join(targetDir, "bots", "bot-c", "connectors", "conn-c", credVer)); err != nil {
		t.Fatalf("expected copied connector credential file: %v", err)
	}
	if _, err := os.Stat(filepath.Join(targetDir, "bots", "bot-c", "connectors", "conn-c", "send")); err != nil {
		t.Fatalf("expected generated connector send script: %v", err)
	}
}

func TestP0_04_AutoImportExclusiveLockStagingSafetyAndNoReplacePromotion(t *testing.T) {
	ctx := context.Background()

	// 1. Two concurrent first-launch Hosts serialize cleanly under exclusive flock.
	dataDir := t.TempDir()
	_, _ = seedAutoUpgradeLegacyDir(t, dataDir, false)
	cfg := config.Config{DataDir: dataDir, Host: "127.0.0.1", Port: 0}

	var wg sync.WaitGroup
	errs := make([]error, 2)
	outs := make([]bytes.Buffer, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			errs[idx] = maybeAutoImportLegacy(ctx, cfg, &outs[idx], nil)
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("concurrent maybeAutoImportLegacy[%d] failed: %v", i, err)
		}
	}
	// Exactly one process performed the migration; the other saw promoted gian-v2.db under lock.
	startedCount := 0
	for i := range outs {
		if strings.Contains(outs[i].String(), "[gian] legacy-import: starting") {
			startedCount++
		}
	}
	if startedCount != 1 {
		t.Fatalf("expected exactly 1 process to run migration under flock, got %d", startedCount)
	}

	// 2. Symlink planted at staging path must fail closed and NOT be unlinked.
	symDir := t.TempDir()
	_, _ = seedAutoUpgradeLegacyDir(t, symDir, false)
	victim := filepath.Join(t.TempDir(), "victim.txt")
	if err := os.WriteFile(victim, []byte("keep"), 0o600); err != nil {
		t.Fatalf("write victim: %v", err)
	}
	cfgSym := config.Config{DataDir: symDir, Host: "127.0.0.1", Port: 0}
	if err := os.Symlink(victim, cfgSym.DBPath()+".importing"); err != nil {
		t.Fatalf("symlink staging: %v", err)
	}
	var symOut bytes.Buffer
	if err := maybeAutoImportLegacy(ctx, cfgSym, &symOut, nil); err == nil {
		t.Fatalf("P0-04: expected error when staging path is a symlink")
	}
	if _, err := os.Stat(victim); err != nil {
		t.Fatalf("P0-04: symlink victim must not be removed: %v", err)
	}

	// 3. promoteStagingNoReplace refuses to overwrite an existing target DB.
	promDir := t.TempDir()
	existingTarget := filepath.Join(promDir, "gian-v2.db")
	stagingFile := filepath.Join(promDir, "gian-v2.db.importing")
	if err := os.WriteFile(existingTarget, []byte("original-v2"), 0o600); err != nil {
		t.Fatalf("write target: %v", err)
	}
	if err := os.WriteFile(stagingFile, []byte("new-staging"), 0o600); err != nil {
		t.Fatalf("write staging: %v", err)
	}
	if err := promoteStagingNoReplace(stagingFile, existingTarget, promDir); err == nil {
		t.Fatalf("P0-04: promoteStagingNoReplace must fail when target already exists")
	}
	got, _ := os.ReadFile(existingTarget)
	if string(got) != "original-v2" {
		t.Fatalf("P0-04: target DB was clobbered! got=%q", string(got))
	}
}

func TestP0_05_LegacyInspectionErrorsFailClosedWithoutCreatingV2DB(t *testing.T) {
	ctx := context.Background()

	// 1. Corrupt / non-SQLite gian.db fails closed.
	dirCorrupt := t.TempDir()
	if err := os.WriteFile(filepath.Join(dirCorrupt, "gian.db"), []byte("not-a-sqlite-file"), 0o600); err != nil {
		t.Fatalf("write corrupt gian.db: %v", err)
	}
	cfgCorrupt := config.Config{DataDir: dirCorrupt, Host: "127.0.0.1", Port: 0}
	var out bytes.Buffer
	if err := maybeAutoImportLegacy(ctx, cfgCorrupt, &out, nil); err == nil {
		t.Fatalf("P0-05: corrupt gian.db must fail closed instead of silently skipping")
	}
	if _, err := os.Stat(cfgCorrupt.DBPath()); !os.IsNotExist(err) {
		t.Fatalf("P0-05: gian-v2.db must remain absent after corrupt legacy failure")
	}

	// 2. Directory at gian.db fails closed.
	dirIsDir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dirIsDir, "gian.db"), 0o700); err != nil {
		t.Fatalf("mkdir gian.db: %v", err)
	}
	cfgIsDir := config.Config{DataDir: dirIsDir, Host: "127.0.0.1", Port: 0}
	if err := maybeAutoImportLegacy(ctx, cfgIsDir, &out, nil); err == nil {
		t.Fatalf("P0-05: directory at gian.db must fail closed")
	}

	// 3. Unreadable gian.db (chmod 0000) fails closed (skip if running as root).
	if os.Geteuid() != 0 {
		dirUnreadable := t.TempDir()
		unreadableDB := filepath.Join(dirUnreadable, "gian.db")
		if err := os.WriteFile(unreadableDB, []byte("SQLite format 3\x00"), 0o000); err != nil {
			t.Fatalf("write unreadable gian.db: %v", err)
		}
		defer os.Chmod(unreadableDB, 0o600)
		cfgUnreadable := config.Config{DataDir: dirUnreadable, Host: "127.0.0.1", Port: 0}
		if err := maybeAutoImportLegacy(ctx, cfgUnreadable, &out, nil); err == nil {
			t.Fatalf("P0-05: unreadable gian.db must fail closed")
		}
	}
}

func TestP1_05_And_P1_06_DryRunNeverOpensExistingTargetWritableAndBoundsRetainDays(t *testing.T) {
	ctx := context.Background()
	legDir := t.TempDir()
	legDB, _ := seedAutoUpgradeLegacyDir(t, legDir, false)

	// Create an existing V2 target DB, checkpoint it, close it, and make it read-only (0444).
	targetDir := t.TempDir()
	targetDBPath := filepath.Join(targetDir, "gian-v2.db")
	store, err := sqlite.Open(ctx, sqlite.Options{Path: targetDBPath})
	if err != nil {
		t.Fatalf("open initial v2 db: %v", err)
	}
	if err := store.Checkpoint(ctx); err != nil {
		t.Fatalf("checkpoint v2 db: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close v2 db: %v", err)
	}
	_ = os.Remove(targetDBPath + "-wal")
	_ = os.Remove(targetDBPath + "-shm")
	if err := os.Chmod(targetDBPath, 0o444); err != nil {
		t.Fatalf("chmod target 0444: %v", err)
	}
	defer os.Chmod(targetDBPath, 0o600)

	shaBefore, err := importer.FileSHA256(targetDBPath)
	if err != nil {
		t.Fatalf("hash target before: %v", err)
	}
	statBefore, err := os.Stat(targetDBPath)
	if err != nil {
		t.Fatalf("stat target before: %v", err)
	}

	cfg := config.Config{DataDir: targetDir, Host: "127.0.0.1", Port: 0}
	var dryOut bytes.Buffer
	if err := runImportLegacy(ctx, cfg, []string{"--dry-run", "--legacy-db", legDB, "--legacy-dir", legDir}, &dryOut); err != nil {
		t.Fatalf("P1-05: --dry-run on existing read-only V2 DB failed: %v", err)
	}
	shaAfter, err := importer.FileSHA256(targetDBPath)
	if err != nil || shaAfter != shaBefore {
		t.Fatalf("P1-05: --dry-run modified existing target V2 DB! before=%s after=%s err=%v", shaBefore, shaAfter, err)
	}
	statAfter, _ := os.Stat(targetDBPath)
	if !statAfter.ModTime().Equal(statBefore.ModTime()) {
		t.Fatalf("P1-05: --dry-run modified target V2 DB mtime! before=%v after=%v", statBefore.ModTime(), statAfter.ModTime())
	}
	for _, sidecar := range []string{targetDBPath + "-wal", targetDBPath + "-shm"} {
		if _, err := os.Stat(sidecar); !os.IsNotExist(err) {
			t.Fatalf("P1-05: --dry-run created sidecar %s on real target!", sidecar)
		}
	}

	// P1-06: CLI --retain-days and env GIAN_LEGACY_IMPORT_RETAIN_DAYS reject overflow > MaxRetainDays.
	over := strconv.Itoa(importer.MaxRetainDays + 1)
	if err := runImportLegacy(ctx, cfg, []string{"--dry-run", "--retain-days", over, "--legacy-db", legDB, "--legacy-dir", legDir}, &dryOut); !errors.Is(err, importer.ErrInvalidOptions) {
		t.Fatalf("P1-06: expected ErrInvalidOptions for --retain-days=%s, got %v", over, err)
	}
	envDir := t.TempDir()
	_, _ = seedAutoUpgradeLegacyDir(t, envDir, false)
	t.Setenv("GIAN_LEGACY_IMPORT_RETAIN_DAYS", over)
	if err := maybeAutoImportLegacy(ctx, config.Config{DataDir: envDir, Host: "127.0.0.1", Port: 0}, &dryOut, nil); !errors.Is(err, importer.ErrInvalidOptions) {
		t.Fatalf("P1-06: expected ErrInvalidOptions for GIAN_LEGACY_IMPORT_RETAIN_DAYS=%s, got %v", over, err)
	}
}

func TestP0_A_RecoverCrashedPromotionHardLinkNlink2AndOpenCleanly(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	cfg := config.Config{DataDir: dataDir, Host: "127.0.0.1", Port: 0}
	targetDB := cfg.DBPath()
	stagingDB := targetDB + ".importing"

	// Create a valid V2 DB, checkpoint & close it, then simulate a crash between link() and unlink()
	// by hard-linking gian-v2.db.importing to gian-v2.db (Nlink == 2).
	s, err := sqlite.Open(ctx, sqlite.Options{Path: targetDB})
	if err != nil {
		t.Fatalf("open initial v2 db: %v", err)
	}
	if err := s.Checkpoint(ctx); err != nil {
		t.Fatalf("checkpoint v2 db: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("close v2 db: %v", err)
	}
	_ = os.Remove(targetDB + "-wal")
	_ = os.Remove(targetDB + "-shm")
	if err := os.Link(targetDB, stagingDB); err != nil {
		t.Fatalf("simulate crashed promotion link: %v", err)
	}

	// Confirm Nlink == 2 and sqlite.Open rejects it before recovery.
	infoBefore, err := os.Lstat(targetDB)
	if err != nil {
		t.Fatalf("lstat target: %v", err)
	}
	if st, ok := infoBefore.Sys().(*syscall.Stat_t); !ok || st.Nlink != 2 {
		t.Fatalf("expected Nlink==2 before recovery, got %+v", infoBefore.Sys())
	}
	if _, err := sqlite.Open(ctx, sqlite.Options{Path: targetDB}); err == nil {
		t.Fatalf("expected sqlite.Open to reject Nlink==2 database before recovery")
	}

	// maybeAutoImportLegacy MUST recover cleanly: unlink .importing, leave Nlink==1, and sqlite.Open succeeds!
	var out bytes.Buffer
	if err := maybeAutoImportLegacy(ctx, cfg, &out, nil); err != nil {
		t.Fatalf("P0-A: maybeAutoImportLegacy recovery failed: %v", err)
	}
	if _, err := os.Lstat(stagingDB); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("P0-A: expected %s to be unlinked after recovery, err=%v", stagingDB, err)
	}
	infoAfter, err := os.Lstat(targetDB)
	if err != nil {
		t.Fatalf("lstat target after recovery: %v", err)
	}
	if st, ok := infoAfter.Sys().(*syscall.Stat_t); !ok || st.Nlink != 1 {
		t.Fatalf("P0-A: expected Nlink==1 after recovery, got %+v", infoAfter.Sys())
	}
	reopened, err := sqlite.Open(ctx, sqlite.Options{Path: targetDB})
	if err != nil {
		t.Fatalf("P0-A: sqlite.Open after recovery failed: %v", err)
	}
	_ = reopened.Close()
}

func TestP0_B_SourceMutationBeforePromotionAbortsWithoutPublishingV2DB(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	legDB, _ := seedAutoUpgradeLegacyDir(t, dataDir, false)
	cfg := config.Config{DataDir: dataDir, Host: "127.0.0.1", Port: 0}

	prevHook := autoImportBeforePromoteHook
	autoImportBeforePromoteHook = func() error {
		// Simulate a concurrent 0.7.x write modifying legacy gian.db-wal right before promotion.
		return os.WriteFile(legDB+"-wal", []byte("concurrent-wal-write-before-promote"), 0o600)
	}
	defer func() { autoImportBeforePromoteHook = prevHook }()

	var out bytes.Buffer
	err := maybeAutoImportLegacy(ctx, cfg, &out, nil)
	if !errors.Is(err, importer.ErrSourceMutated) {
		t.Fatalf("P0-B: expected ErrSourceMutated when legacy DB mutates before promotion, got %v", err)
	}
	for _, name := range []string{"gian-v2.db", "gian-v2.db.importing", "gian-v2.db.importing-wal", "gian-v2.db.importing-shm"} {
		if _, statErr := os.Lstat(filepath.Join(dataDir, name)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("P0-B: aborted promotion must not leave %s behind (err=%v)", name, statErr)
		}
	}
}
