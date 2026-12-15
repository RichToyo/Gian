package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// TestR6_01_OpenRejectsMemorySentinelsWithoutTouchingCwd reproduces Codex Round 6 R6-01:
// Open(Options{Path: ":memory:"}) and SQLite memory URIs MUST fail cleanly BEFORE
// filepath.Abs / os.MkdirAll and NEVER create a physical ":memory:" file in cwd.
func TestR6_01_OpenRejectsMemorySentinelsWithoutTouchingCwd(t *testing.T) {
	ctx := context.Background()
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmpCwd := t.TempDir()
	if err := os.Chdir(tmpCwd); err != nil {
		t.Fatalf("chdir temp cwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	sentinels := []string{
		":memory:",
		"  :memory:  ",
		":MEMORY:",
		"file::memory:",
		"file::memory:?cache=shared",
		"file:gian-mem?mode=memory&cache=shared",
	}
	for _, p := range sentinels {
		db, openErr := Open(ctx, Options{Path: p})
		if openErr == nil {
			_ = db.Close()
			t.Fatalf("R6-01 expected Open(%q) to fail, got nil error", p)
		}
	}

	entries, err := os.ReadDir(tmpCwd)
	if err != nil {
		t.Fatalf("readdir temp cwd: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("R6-01 Open(:memory:) MUST NOT create any file in cwd; found %v", names)
	}
}

// TestR7_02_OpenRejectsAllMemoryURIsAndBasenamesWithoutTouchingFilesystem reproduces Codex Round 7 R7-02:
// percent-encoded memory URIs, repeated/mixed-case mode parameters, relative/nested :memory:
// basenames, and symlinks pointing to :memory: MUST all be rejected with zero files or directories created!
func TestR7_02_OpenRejectsAllMemoryURIsAndBasenamesWithoutTouchingFilesystem(t *testing.T) {
	ctx := context.Background()
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmpCwd := t.TempDir()
	if err := os.Chdir(tmpCwd); err != nil {
		t.Fatalf("chdir temp cwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	matrix := []string{
		"file:%3Amemory%3A?cache=shared",
		"file:%3amemory%3a",
		"file:foo?mode=rw&mode=memory",
		"file:foo?mode=memory&mode=rw",
		"file:foo?MODE=memory",
		"file:foo?MoDe=MEMORY",
		"FILE:bar?mode=memory",
		"./:memory:",
		"sub/:memory:",
		":memory:",
		"  :MEMORY:  ",
	}
	for _, raw := range matrix {
		if !IsUnsupportedDatabasePath(raw) {
			t.Fatalf("R7-02 IsUnsupportedDatabasePath(%q) expected true, got false", raw)
		}
		db, openErr := Open(ctx, Options{Path: raw})
		if openErr == nil {
			_ = db.Close()
			t.Fatalf("R7-02 expected Open(%q) to fail, got nil error", raw)
		}
	}

	entries, err := os.ReadDir(tmpCwd)
	if err != nil {
		t.Fatalf("readdir temp cwd: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("R7-02 Open matrix MUST NOT create any files or directories in cwd; found %v", names)
	}

	// Symlink pointing to a :memory: target basename must also be rejected before any creation.
	symDir := t.TempDir()
	symPath := filepath.Join(symDir, "alias.db")
	if err := os.Symlink(filepath.Join(symDir, ":memory:"), symPath); err != nil {
		t.Fatalf("create symlink: %v", err)
	}
	if db, openErr := Open(ctx, Options{Path: symPath}); openErr == nil {
		_ = db.Close()
		t.Fatalf("R7-02 expected Open(symlink -> :memory:) to fail, got nil error")
	}
	if _, statErr := os.Stat(filepath.Join(symDir, ":memory:")); !os.IsNotExist(statErr) {
		t.Fatalf("R7-02 Open(symlink -> :memory:) must not create target file; stat=%v", statErr)
	}
}

// TestR8_01_OpenRejectsLeadingTrailingWhitespacePaths reproduces Codex Round 8 R8-01:
// sqlite.Open MUST reject paths with leading or trailing whitespace without creating any file.
func TestR8_01_OpenRejectsLeadingTrailingWhitespacePaths(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()

	for _, p := range []string{
		filepath.Join(tmpDir, "physical.db "),
		" " + filepath.Join(tmpDir, "physical.db"),
		filepath.Join(tmpDir, "physical.db\t"),
	} {
		db, err := Open(ctx, Options{Path: p})
		if err == nil {
			_ = db.Close()
			t.Fatalf("R8-01 expected Open(%q) to fail, got nil error", p)
		}
	}
	entries, err := os.ReadDir(tmpDir)
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("R8-01 Open with whitespace path must not create files; found %d entries", len(entries))
	}
}

// TestR8_02_NewFromHandlesRejectsMismatchedReaderWriterAndAttachedDB reproduces Codex Round 8 R8-02 & R8-03:
// NewFromHandles MUST reject mismatched reader/writer handles, distinct in-memory handles, and
// handles with unexpected attached databases.
func TestR8_02_NewFromHandlesRejectsMismatchedReaderWriterAndAttachedDB(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	pathA := filepath.Join(dir, "a.db")
	pathB := filepath.Join(dir, "b.db")

	rawA, err := sql.Open("sqlite3", pathA)
	if err != nil {
		t.Fatalf("open A: %v", err)
	}
	defer rawA.Close()
	rawA.SetMaxOpenConns(1)

	rawB, err := sql.Open("sqlite3", pathB)
	if err != nil {
		t.Fatalf("open B: %v", err)
	}
	defer rawB.Close()
	rawB.SetMaxOpenConns(1)

	// Mismatched physical writer (A) vs reader (B) MUST fail!
	if db, err := NewFromHandles(ctx, rawA, rawB, pathA); err == nil {
		_ = db.Close()
		t.Fatalf("R8-02 expected NewFromHandles(rawA, rawB) to fail")
	}

	// Distinct in-memory handles MUST fail!
	mem1, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatalf("open mem1: %v", err)
	}
	defer mem1.Close()
	mem2, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatalf("open mem2: %v", err)
	}
	defer mem2.Close()
	if db, err := NewFromHandles(ctx, mem1, mem2, ""); err == nil {
		_ = db.Close()
		t.Fatalf("R8-02 expected NewFromHandles(mem1, mem2) to fail")
	}

	// Attached aux database on writer MUST fail!
	if _, err := rawA.ExecContext(ctx, `ATTACH DATABASE ? AS aux`, pathB); err != nil {
		t.Fatalf("attach aux: %v", err)
	}
	if db, err := NewFromHandles(ctx, rawA, rawA, pathA); err == nil {
		_ = db.Close()
		t.Fatalf("R8-03 expected NewFromHandles with attached aux DB to fail")
	}
	if _, err := rawA.ExecContext(ctx, `DETACH DATABASE aux`); err != nil {
		t.Fatalf("detach aux: %v", err)
	}

	// Matching handles without extra attached databases MUST succeed!
	if _, err := NewFromHandles(ctx, rawA, rawA, pathA); err != nil {
		t.Fatalf("expected matching NewFromHandles(rawA, rawA) to succeed, got %v", err)
	}
}

// TestR8_04_RelativeFileURIsAndMalformedParentPercentEscapeRejected reproduces Codex Round 8 R8-04:
// relative file: spellings (./file::memory:, ./file:%3Amemory%3A?cache=shared) and malformed percent
// escapes in ancestor dirs (/tmp/bad%ZZ/%3Amemory%3A) MUST all fail closed with 0 files/dirs created!
func TestR8_04_RelativeFileURIsAndMalformedParentPercentEscapeRejected(t *testing.T) {
	ctx := context.Background()
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmpCwd := t.TempDir()
	if err := os.Chdir(tmpCwd); err != nil {
		t.Fatalf("chdir temp cwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	badCases := []string{
		"./file::memory:",
		"./file:%3Amemory%3A?cache=shared",
		"sub/./file::memory:",
		"bad%ZZ/%3Amemory%3A",
		"/tmp/bad%ZZ/%3Amemory%3A",
		"/tmp/bad%ZZ/:memory:",
		"/tmp/bad%ZZ/%3Amemory%3A?cache=shared",
		"/tmp/bad%ZZ/file:foo?MODE=memory",
	}
	for _, raw := range badCases {
		if !IsUnsupportedDatabasePath(raw) {
			t.Fatalf("R8-04 IsUnsupportedDatabasePath(%q) expected true, got false", raw)
		}
		if db, openErr := Open(ctx, Options{Path: raw}); openErr == nil {
			_ = db.Close()
			t.Fatalf("R8-04 expected Open(%q) to fail, got nil error", raw)
		}
	}

	entries, err := os.ReadDir(tmpCwd)
	if err != nil {
		t.Fatalf("readdir temp cwd: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("R8-04 rejected matrix MUST NOT create any files/dirs in cwd; found %v", names)
	}

	// Legitimate database inside a parent directory containing "%ZZ" MUST still be accepted.
	okDir := filepath.Join(t.TempDir(), "bad%ZZ")
	okPath := filepath.Join(okDir, "gian-v2.db")
	if IsUnsupportedDatabasePath(okPath) {
		t.Fatalf("R8-04 legitimate DB path %q must NOT be classified as unsupported", okPath)
	}
	db, err := Open(ctx, Options{Path: okPath})
	if err != nil {
		t.Fatalf("R8-04 legitimate DB path %q failed Open: %v", okPath, err)
	}
	_ = db.Close()
}

// TestR9_03_PoolValidationRejectsMultiConnInMemoryAndSecondConnAttach reproduces Codex Round 9 R9-03:
//  1. A multi-connection :memory: *sql.DB pool (MaxOpenConns != 1) MUST be rejected by NewFromHandles;
//  2. An ATTACH DATABASE on a second idle pooled connection MUST be caught and rejected!
func TestR9_03_PoolValidationRejectsMultiConnInMemoryAndSecondConnAttach(t *testing.T) {
	ctx := context.Background()

	// 1. Multi-connection private :memory: pool (default MaxOpenConns=0 and explicit MaxOpenConns=2) MUST fail!
	for _, maxConns := range []int{0, 2} {
		memPool, err := sql.Open("sqlite3", ":memory:")
		if err != nil {
			t.Fatalf("open mem pool: %v", err)
		}
		memPool.SetMaxOpenConns(maxConns)
		memPool.SetMaxIdleConns(2)
		if _, err := NewFromHandles(ctx, memPool, memPool, ""); err == nil {
			_ = memPool.Close()
			t.Fatalf("R9-03 expected NewFromHandles(:memory:, maxConns=%d) to fail", maxConns)
		}
		_ = memPool.Close()
	}

	// 2. ATTACH DATABASE on a second pooled connection MUST NOT escape NewFromHandles inspection!
	dir := t.TempDir()
	mainPath := filepath.Join(dir, "main.db")
	auxPath := filepath.Join(dir, "aux.db")

	pool, err := sql.Open("sqlite3", mainPath)
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	defer pool.Close()
	pool.SetMaxOpenConns(4)
	pool.SetMaxIdleConns(4)

	c1, err := pool.Conn(ctx)
	if err != nil {
		t.Fatalf("acquire c1: %v", err)
	}
	c2, err := pool.Conn(ctx)
	if err != nil {
		_ = c1.Close()
		t.Fatalf("acquire c2: %v", err)
	}
	if _, err := c2.ExecContext(ctx, `ATTACH DATABASE ? AS aux`, auxPath); err != nil {
		_ = c1.Close()
		_ = c2.Close()
		t.Fatalf("attach aux on c2: %v", err)
	}
	// Return both connections to the idle pool so c2 sits alongside clean c1!
	_ = c1.Close()
	_ = c2.Close()

	if _, err := NewFromHandles(ctx, pool, pool, mainPath); err == nil {
		t.Fatalf("R9-03 expected NewFromHandles to catch ATTACH DATABASE on second idle pooled conn!")
	}
}

// TestR9_04_EncodedSeparatorsRejectedWhileLegitimatePercentDirAccepted reproduces Codex Round 9 R9-04:
// encoded separators (%2F, %5C) and double-encoded memory/file URI spellings MUST be rejected
// without creating any files or directories, while bad%ZZ/gian-v2.db remains accepted!
func TestR9_04_EncodedSeparatorsRejectedWhileLegitimatePercentDirAccepted(t *testing.T) {
	ctx := context.Background()
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmpCwd := t.TempDir()
	if err := os.Chdir(tmpCwd); err != nil {
		t.Fatalf("chdir temp cwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	badCases := []string{
		"abc%2F%3Amemory%3A",
		"%2e%2ffile%3a%3amemory%3a?cache=shared",
		"%2Ffile%3Afoo?mode=memory",
		"abc%5C%3Amemory%3A",
		"abc%252F%253Amemory%253A",
		"%2e%5cfile%3a%3amemory%3a",
		"dir/foo?MODE=MEMORY",
	}
	for _, raw := range badCases {
		if !IsUnsupportedDatabasePath(raw) {
			t.Fatalf("R9-04 IsUnsupportedDatabasePath(%q) expected true, got false", raw)
		}
		if db, openErr := Open(ctx, Options{Path: raw}); openErr == nil {
			_ = db.Close()
			t.Fatalf("R9-04 expected Open(%q) to fail, got nil error", raw)
		}
	}

	entries, err := os.ReadDir(tmpCwd)
	if err != nil {
		t.Fatalf("readdir temp cwd: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("R9-04 rejected matrix MUST NOT create any files/dirs in cwd; found %v", names)
	}

	// Legitimate physical path "bad%ZZ/gian-v2.db" MUST still open cleanly.
	okPath := filepath.Join(t.TempDir(), "bad%ZZ", "gian-v2.db")
	if IsUnsupportedDatabasePath(okPath) {
		t.Fatalf("R9-04 legitimate path %q must NOT be rejected", okPath)
	}
	db, err := Open(ctx, Options{Path: okPath})
	if err != nil {
		t.Fatalf("R9-04 legitimate path %q failed Open: %v", okPath, err)
	}
	_ = db.Close()
}

// TestR10_01_CanonicalizePathFollowsPOSIXSymlinkDotDot reproduces Codex Round 10 R10-01:
// base/link -> base/real/child with "base/link/../gian-v2.db" MUST resolve via POSIX
// semantics to "<canon>/base/real/gian-v2.db" (NOT lexically collapsing to "base/gian-v2.db")!
func TestR10_01_CanonicalizePathFollowsPOSIXSymlinkDotDot(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	realChild := filepath.Join(base, "real", "child")
	if err := os.MkdirAll(realChild, 0o700); err != nil {
		t.Fatalf("mkdir real/child: %v", err)
	}
	linkPath := filepath.Join(base, "link")
	if err := os.Symlink(realChild, linkPath); err != nil {
		t.Fatalf("symlink link -> real/child: %v", err)
	}

	// Build raw string without filepath.Join so "link/.." is preserved verbatim!
	rawThroughLink := linkPath + string(filepath.Separator) + ".." + string(filepath.Separator) + "gian-v2.db"
	wantCanonReal, err := CanonicalizePath(filepath.Join(base, "real"))
	if err != nil {
		t.Fatalf("canonicalize real dir: %v", err)
	}
	wantDB := filepath.Join(wantCanonReal, "gian-v2.db")

	got, err := CanonicalizePath(rawThroughLink)
	if err != nil {
		t.Fatalf("CanonicalizePath(%q): %v", rawThroughLink, err)
	}
	if got != wantDB {
		t.Fatalf("R10-01 CanonicalizePath(%q) = %q, want %q", rawThroughLink, got, wantDB)
	}

	db, err := Open(ctx, Options{Path: rawThroughLink})
	if err != nil {
		t.Fatalf("R10-01 Open(%q) failed: %v", rawThroughLink, err)
	}
	_ = db.Close()

	if _, err := os.Stat(filepath.Join(base, "real", "gian-v2.db")); err != nil {
		t.Fatalf("R10-01 expected DB created at base/real/gian-v2.db: %v", err)
	}
	if _, err := os.Stat(filepath.Join(base, "gian-v2.db")); !os.IsNotExist(err) {
		t.Fatalf("R10-01 DB was wrongly created at lexically collapsed base/gian-v2.db!")
	}
}

// TestR10_02_ConcurrentNewFromHandlesNeverDeadlocks reproduces Codex Round 10 R10-02:
// concurrent NewFromHandles calls inspecting the same multi-connection pool MUST complete
// cleanly under -race without hold-and-wait deadlocking and without leaking pool lock entries!
func TestR10_02_ConcurrentNewFromHandlesNeverDeadlocks(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dir := t.TempDir()
	mainPath := filepath.Join(dir, "pool.db")
	pool, err := sql.Open("sqlite3", mainPath)
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	defer pool.Close()
	pool.SetMaxOpenConns(4)
	pool.SetMaxIdleConns(4)

	// Warm 4 idle connections in the pool to maximize simultaneous hold-and-wait pressure!
	warm := make([]*sql.Conn, 0, 4)
	for i := 0; i < 4; i++ {
		c, err := pool.Conn(ctx)
		if err != nil {
			t.Fatalf("warm conn[%d]: %v", i, err)
		}
		warm = append(warm, c)
	}
	for _, c := range warm {
		_ = c.Close()
	}

	const workers = 8
	const iters = 10
	errCh := make(chan error, workers*iters)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for i := 0; i < iters; i++ {
				if _, err := NewFromHandles(ctx, pool, pool, mainPath); err != nil {
					errCh <- err
					return
				}
			}
		}()
	}
	close(start)
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("R10-02 concurrent NewFromHandles failed/deadlocked: %v", err)
	}
	poolInspectLocksMu.Lock()
	leaked := len(poolInspectLocks)
	poolInspectLocksMu.Unlock()
	if leaked != 0 {
		t.Fatalf("R10-02 expected 0 leaked poolInspectLocks entries, got %d", leaked)
	}
}

// TestR11_01_CanonicalizePathRejectsNonDirTraversalAndTrailingSepOnFiles reproduces Codex Round 11 R11-01:
// traversing ".", "..", child segments, or trailing separators through a regular file (or symlink
// to a regular file) MUST fail with syscall.ENOTDIR instead of lexically collapsing to the parent!
func TestR11_01_CanonicalizePathRejectsNonDirTraversalAndTrailingSepOnFiles(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	regFile := filepath.Join(base, "foo")
	if err := os.WriteFile(regFile, []byte("not-a-dir"), 0o600); err != nil {
		t.Fatalf("write regular file: %v", err)
	}
	symToFile := filepath.Join(base, "link_to_foo")
	if err := os.Symlink(regFile, symToFile); err != nil {
		t.Fatalf("symlink to file: %v", err)
	}

	sep := string(filepath.Separator)
	badPaths := []string{
		regFile + sep + "..",
		regFile + sep + ".",
		regFile + sep + "child",
		regFile + sep,
		symToFile + sep + "..",
		symToFile + sep + ".",
		symToFile + sep,
		regFile + sep + ".." + sep + "gian-v2.db",
		symToFile + sep + ".." + sep + "gian-v2.db",
	}
	for _, p := range badPaths {
		got, err := CanonicalizePath(p)
		if !errors.Is(err, syscall.ENOTDIR) {
			t.Fatalf("R11-01 CanonicalizePath(%q) expected ENOTDIR, got path=%q err=%v", p, got, err)
		}
	}

	// Open MUST also reject non-directory traversal and trailing separator on a DB path with 0 files created.
	for _, p := range []string{
		regFile + sep + ".." + sep + "gian-v2.db",
		symToFile + sep + ".." + sep + "gian-v2.db",
		filepath.Join(base, "gian-v2.db") + sep,
	} {
		if db, err := Open(ctx, Options{Path: p}); err == nil {
			_ = db.Close()
			t.Fatalf("R11-01 expected Open(%q) to fail", p)
		}
	}
	if _, err := os.Stat(filepath.Join(base, "gian-v2.db")); !os.IsNotExist(err) {
		t.Fatalf("R11-01 Open with invalid non-dir/trailing-sep path created gian-v2.db!")
	}
}

// TestR11_05_WithPoolInspectLockNeverRunsCallbackOnPreCancelledCtx reproduces Codex Round 11 R11-05:
// invoking WithPoolInspectLock / WithPoolInspectLocks with an already-cancelled context MUST
// execute the callback 0/500 times and leave zero leaked lock/refcount entries.
func TestR11_05_WithPoolInspectLockNeverRunsCallbackOnPreCancelledCtx(t *testing.T) {
	dir := t.TempDir()
	poolA, err := sql.Open("sqlite3", filepath.Join(dir, "a.db"))
	if err != nil {
		t.Fatalf("open poolA: %v", err)
	}
	defer poolA.Close()
	poolB, err := sql.Open("sqlite3", filepath.Join(dir, "b.db"))
	if err != nil {
		t.Fatalf("open poolB: %v", err)
	}
	defer poolB.Close()

	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	const iters = 500
	ran := 0
	for i := 0; i < iters; i++ {
		err := WithPoolInspectLock(cancelledCtx, poolA, func() error {
			ran++
			return nil
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("R11-05 iter %d single lock expected context.Canceled, got %v", i, err)
		}
		err = WithPoolInspectLocks(cancelledCtx, []*sql.DB{poolA, poolB}, func() error {
			ran++
			return nil
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("R11-05 iter %d multi lock expected context.Canceled, got %v", i, err)
		}
	}
	if ran != 0 {
		t.Fatalf("R11-05 callback executed %d/%d times with pre-cancelled ctx (expected 0)!", ran, iters*2)
	}
	poolInspectLocksMu.Lock()
	leaked := len(poolInspectLocks)
	poolInspectLocksMu.Unlock()
	if leaked != 0 {
		t.Fatalf("R11-05 expected 0 leaked poolInspectLocks entries, got %d", leaked)
	}
}

// TestR12_02_CanonicalizeFilePathAndOpenRejectDirectoryOnlySymlinks reproduces Codex Round 12 R12-02:
// dangling symlinks whose targets have trailing separators (e.g. alias -> missing/, chained
// alias2 -> alias -> missing/, or intermediate trailing slash alias3 -> alias_noslash/ -> missing2)
// MUST be rejected by CanonicalizeFilePath and sqlite.Open without creating a regular file named "missing".
func TestR12_02_CanonicalizeFilePathAndOpenRejectDirectoryOnlySymlinks(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()

	existingDir := filepath.Join(base, "existing_dir")
	if err := os.MkdirAll(existingDir, 0o700); err != nil {
		t.Fatalf("mkdir existing_dir: %v", err)
	}

	aliasMissingSlash := filepath.Join(base, "alias")
	if err := os.Symlink("missing/", aliasMissingSlash); err != nil {
		t.Fatalf("symlink alias -> missing/: %v", err)
	}
	chainedAlias := filepath.Join(base, "alias2")
	if err := os.Symlink("alias", chainedAlias); err != nil {
		t.Fatalf("symlink alias2 -> alias: %v", err)
	}
	aliasNoSlash := filepath.Join(base, "alias_noslash")
	if err := os.Symlink("missing2", aliasNoSlash); err != nil {
		t.Fatalf("symlink alias_noslash -> missing2: %v", err)
	}
	aliasMidSlash := filepath.Join(base, "alias3")
	if err := os.Symlink("alias_noslash/", aliasMidSlash); err != nil {
		t.Fatalf("symlink alias3 -> alias_noslash/: %v", err)
	}
	aliasNestedSlash := filepath.Join(base, "alias_nested")
	if err := os.Symlink("missing_sub/deep/", aliasNestedSlash); err != nil {
		t.Fatalf("symlink alias_nested -> missing_sub/deep/: %v", err)
	}
	aliasExistingDir := filepath.Join(base, "alias_dir")
	if err := os.Symlink("existing_dir", aliasExistingDir); err != nil {
		t.Fatalf("symlink alias_dir -> existing_dir: %v", err)
	}

	rejectCases := []struct {
		name     string
		path     string
		wantErr  error
		checkNot string
	}{
		{name: "dangling_trailing_slash", path: aliasMissingSlash, wantErr: syscall.ENOTDIR, checkNot: filepath.Join(base, "missing")},
		{name: "chained_dangling_trailing_slash", path: chainedAlias, wantErr: syscall.ENOTDIR, checkNot: filepath.Join(base, "missing")},
		{name: "intermediate_trailing_slash_to_dangling", path: aliasMidSlash, wantErr: syscall.ENOTDIR, checkNot: filepath.Join(base, "missing2")},
		{name: "nested_dangling_trailing_slash", path: aliasNestedSlash, wantErr: syscall.ENOTDIR, checkNot: filepath.Join(base, "missing_sub")},
		{name: "symlink_to_existing_dir", path: aliasExistingDir, wantErr: syscall.EISDIR, checkNot: ""},
	}

	for _, tc := range rejectCases {
		got, err := CanonicalizeFilePath(tc.path)
		if !errors.Is(err, tc.wantErr) {
			t.Fatalf("R12-02 %s CanonicalizeFilePath(%q) expected %v, got path=%q err=%v", tc.name, tc.path, tc.wantErr, got, err)
		}
		db, openErr := Open(ctx, Options{Path: tc.path})
		if openErr == nil {
			_ = db.Close()
			t.Fatalf("R12-02 %s sqlite.Open(%q) unexpectedly succeeded!", tc.name, tc.path)
		}
		if !errors.Is(openErr, tc.wantErr) {
			t.Fatalf("R12-02 %s sqlite.Open(%q) expected %v, got %v", tc.name, tc.path, tc.wantErr, openErr)
		}
		if tc.checkNot != "" {
			if _, statErr := os.Lstat(tc.checkNot); !os.IsNotExist(statErr) {
				t.Fatalf("R12-02 %s unexpectedly created %q on disk!", tc.name, tc.checkNot)
			}
		}
	}

	// Directory canonicalization (e.g. GIAN_DATA_DIR=alias where alias -> missing/) still works!
	if canonDir, err := CanonicalizePath(aliasMissingSlash); err != nil || filepath.Base(canonDir) != "missing" {
		t.Fatalf("R12-02 CanonicalizePath(%q) should allow not-yet-created dir target, got path=%q err=%v", aliasMissingSlash, canonDir, err)
	}
}

// TestP1_1_OpenVerifiesExistingDBWithoutTempCopyAndRejectsLegacyByteImmutable verifies that:
//  1. Reopening an existing GHG2 database creates ZERO temporary DB copies in TMPDIR.
//  2. Legacy/foreign SQLite files (application_id != GHG2) are rejected immediately via
//     header inspection without opening SQLite, creating temp copies, or modifying bytes/mtime.
func TestP1_1_OpenVerifiesExistingDBWithoutTempCopyAndRejectsLegacyByteImmutable(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()

	// Create a genuine GHG2 database first.
	v2Path := filepath.Join(base, "gian-v2.db")
	db1, err := Open(ctx, Options{Path: v2Path})
	if err != nil {
		t.Fatalf("open initial v2 db: %v", err)
	}
	if err := db1.Settings().SetRaw(ctx, "p1_1_key", "p1_1_val"); err != nil {
		_ = db1.Close()
		t.Fatalf("write setting: %v", err)
	}
	if err := db1.Close(); err != nil {
		t.Fatalf("close initial v2 db: %v", err)
	}

	isSQLite, appID, err := InspectSQLiteHeader(v2Path)
	if err != nil || !isSQLite || appID != SchemaApplicationID {
		t.Fatalf("InspectSQLiteHeader(v2) = (%v, 0x%x, %v), want (true, 0x%x, nil)", isSQLite, appID, err, SchemaApplicationID)
	}

	// Point TMPDIR at a strictly monitored directory and reopen v2Path.
	probeTmp := filepath.Join(base, "isolated-tmp")
	if err := os.MkdirAll(probeTmp, 0o700); err != nil {
		t.Fatalf("mkdir isolated-tmp: %v", err)
	}
	t.Setenv("TMPDIR", probeTmp)

	db2, err := Open(ctx, Options{Path: v2Path})
	if err != nil {
		t.Fatalf("reopen v2 db: %v", err)
	}
	val, ok, err := db2.Settings().GetRaw(ctx, "p1_1_key")
	_ = db2.Close()
	if err != nil || !ok || val != "p1_1_val" {
		t.Fatalf("expected p1_1_key=p1_1_val after reopen, got ok=%v val=%q err=%v", ok, val, err)
	}
	entries, err := os.ReadDir(probeTmp)
	if err != nil {
		t.Fatalf("readdir isolated-tmp: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected 0 temp probe copies in TMPDIR, found %d entries", len(entries))
	}

	// Create a legacy 0.7.x SQLite database (application_id == 0) and verify rejection is
	// byte- and mtime-immutable with zero temp copies and zero sidecars.
	legacyPath := filepath.Join(base, "legacy.db")
	raw, err := sql.Open("sqlite3", legacyPath)
	if err != nil {
		t.Fatalf("create legacy db: %v", err)
	}
	if _, err := raw.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s1');`); err != nil {
		_ = raw.Close()
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = raw.Close()

	beforeBytes, err := os.ReadFile(legacyPath)
	if err != nil {
		t.Fatalf("read legacy bytes before: %v", err)
	}
	beforeInfo, err := os.Stat(legacyPath)
	if err != nil {
		t.Fatalf("stat legacy before: %v", err)
	}

	isSQLite, appID, err = InspectSQLiteHeader(legacyPath)
	if err != nil || !isSQLite || appID != 0 {
		t.Fatalf("InspectSQLiteHeader(legacy) = (%v, 0x%x, %v), want (true, 0x0, nil)", isSQLite, appID, err)
	}

	if _, err := Open(ctx, Options{Path: legacyPath}); !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase for legacy db, got %v", err)
	}

	afterBytes, err := os.ReadFile(legacyPath)
	if err != nil {
		t.Fatalf("read legacy bytes after: %v", err)
	}
	afterInfo, err := os.Stat(legacyPath)
	if err != nil {
		t.Fatalf("stat legacy after: %v", err)
	}
	if string(beforeBytes) != string(afterBytes) {
		t.Fatalf("legacy db bytes were mutated!")
	}
	if !beforeInfo.ModTime().Equal(afterInfo.ModTime()) {
		t.Fatalf("legacy db mtime changed: before=%v after=%v", beforeInfo.ModTime(), afterInfo.ModTime())
	}
	if _, err := os.Stat(legacyPath + "-wal"); !os.IsNotExist(err) {
		t.Fatalf("legacy db must not gain -wal sidecar")
	}
	if _, err := os.Stat(legacyPath + "-shm"); !os.IsNotExist(err) {
		t.Fatalf("legacy db must not gain -shm sidecar")
	}
	entries, err = os.ReadDir(probeTmp)
	if err != nil {
		t.Fatalf("readdir isolated-tmp after legacy reject: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected 0 temp probe copies after legacy reject, found %d entries", len(entries))
	}

	// Non-SQLite file must also report isSQLite=false and fail closed.
	nonSQLite := filepath.Join(base, "not-a-db.txt")
	if err := os.WriteFile(nonSQLite, []byte("hello world"), 0o600); err != nil {
		t.Fatalf("write non-sqlite file: %v", err)
	}
	isSQLite, _, err = InspectSQLiteHeader(nonSQLite)
	if err != nil || isSQLite {
		t.Fatalf("InspectSQLiteHeader(non-sqlite) = (%v, _, %v), want (false, _, nil)", isSQLite, err)
	}
	if _, err := Open(ctx, Options{Path: nonSQLite}); !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase for non-sqlite file, got %v", err)
	}
}

// TestP1_02_WALChecksumValidationAndNeverWritableBeforeOwnershipVerified verifies:
//  1. Corrupt/forged WAL frame checksums are rejected by InspectSQLiteHeader.
//  2. An existing DB with GHG2 application_id + -wal (absent -shm) that lacks host_schema_meta
//     fails closed with ErrLegacyOrUnknownDatabase WITHOUT creating -shm or mutating source bytes.
func TestP1_02_WALChecksumValidationAndNeverWritableBeforeOwnershipVerified(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()

	// Create a WAL DB with GHG2 application_id set ONLY in an uncheckpointed WAL,
	// but WITHOUT host_schema_meta!
	srcPath := filepath.Join(base, "src.db")
	raw, err := sql.Open("sqlite3", srcPath)
	if err != nil {
		t.Fatalf("open src: %v", err)
	}
	if _, err := raw.Exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA wal_autocheckpoint = 0;
		PRAGMA application_id = 1195919154;
		CREATE TABLE dummy (id TEXT PRIMARY KEY);
		INSERT INTO dummy VALUES ('x');
	`); err != nil {
		_ = raw.Close()
		t.Fatalf("seed wal src: %v", err)
	}
	mainBytes, err := os.ReadFile(srcPath)
	if err != nil {
		_ = raw.Close()
		t.Fatalf("read src main: %v", err)
	}
	walBytes, err := os.ReadFile(srcPath + "-wal")
	if err != nil || len(walBytes) < 32 {
		_ = raw.Close()
		t.Fatalf("read src wal: len=%d err=%v", len(walBytes), err)
	}
	_ = raw.Close()

	// Part 1: Valid WAL checksum chain sees GHG2, probes isolated snapshot, rejects missing
	// host_schema_meta WITHOUT creating -shm or modifying main/-wal in probeDir!
	probeDir := t.TempDir()
	unverifiedDB := filepath.Join(probeDir, "fake-ghg2.db")
	if err := os.WriteFile(unverifiedDB, mainBytes, 0o600); err != nil {
		t.Fatalf("write fake main: %v", err)
	}
	if err := os.WriteFile(unverifiedDB+"-wal", walBytes, 0o600); err != nil {
		t.Fatalf("write fake wal: %v", err)
	}
	isSQLite, appID, err := InspectSQLiteHeader(unverifiedDB)
	if err != nil || !isSQLite || appID != SchemaApplicationID {
		t.Fatalf("expected valid WAL checksum chain to report GHG2, got (%v, 0x%x, %v)", isSQLite, appID, err)
	}
	if _, err := Open(ctx, Options{Path: unverifiedDB}); !errors.Is(err, storage.ErrLegacyOrUnknownDatabase) {
		t.Fatalf("expected ErrLegacyOrUnknownDatabase for GHG2 without host_schema_meta, got %v", err)
	}
	if _, err := os.Stat(unverifiedDB + "-shm"); !os.IsNotExist(err) {
		t.Fatalf("P1-02 violation: -shm sidecar was created in source dir for unverified DB!")
	}
	gotMain, _ := os.ReadFile(unverifiedDB)
	gotWAL, _ := os.ReadFile(unverifiedDB + "-wal")
	if string(gotMain) != string(mainBytes) || string(gotWAL) != string(walBytes) {
		t.Fatalf("P1-02 violation: unverified DB or -wal bytes were mutated!")
	}

	// Part 2: Corrupt a byte inside the first WAL frame payload (containing page 1 with GHG2) ->
	// checksum chain MUST break and InspectSQLiteHeader must NOT trust the corrupted WAL frame!
	corruptWAL := append([]byte(nil), walBytes...)
	corruptWAL[32+24+100] ^= 0xFF
	corruptDir := t.TempDir()
	corruptDB := filepath.Join(corruptDir, "corrupt-wal.db")
	// Use a clean main DB with application_id=0 so only the corrupted WAL has GHG2.
	cleanMainPath := filepath.Join(corruptDir, "clean0.db")
	c0, err := sql.Open("sqlite3", cleanMainPath)
	if err != nil {
		t.Fatalf("create clean0: %v", err)
	}
	_, _ = c0.Exec(`CREATE TABLE t(x);`)
	_ = c0.Close()
	cleanMainBytes, _ := os.ReadFile(cleanMainPath)
	if err := os.WriteFile(corruptDB, cleanMainBytes, 0o600); err != nil {
		t.Fatalf("write corrupt main: %v", err)
	}
	if err := os.WriteFile(corruptDB+"-wal", corruptWAL, 0o600); err != nil {
		t.Fatalf("write corrupt wal: %v", err)
	}
	_, corruptAppID, err := InspectSQLiteHeader(corruptDB)
	if err != nil {
		t.Fatalf("InspectSQLiteHeader(corrupt): %v", err)
	}
	if corruptAppID == SchemaApplicationID {
		t.Fatalf("P1-02 violation: corrupted WAL frame checksum still trusted GHG2 appID!")
	}
}
