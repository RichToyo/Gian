package importer

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// legacyReader opens a legacy 0.7.x gian.db strictly read-only.
// When no non-empty -wal sidecar is present, SQLite opens the legacy file directly with
// mode=ro&immutable=1&_query_only=ON (zero /tmp copy, zero bytes written, zero sidecars created).
// When an uncheckpointed non-empty -wal is present, it falls back to a single-pass isolated
// 0700 temp copy so SQLite recovers WAL frames inside snapDir without writing a single byte
// to legacy gian.db, -wal, or -shm (P0-01, P0-2c).
type legacyReader struct {
	db           *sql.DB
	snapDir      string
	sourceDBPath string
	preDB        lightFileFingerprint
	preWAL       lightFileFingerprint
	tables       map[string]bool
	columns      map[string]map[string]bool
	report       *ImportReport
}

type fileFingerprint struct {
	exists bool
	size   int64
	sha256 string
}

// lightFileFingerprint captures O(1) metadata + head/tail header digest of a SQLite DB or WAL file
// without scanning gigabytes of disk data (P0-2c).
type lightFileFingerprint struct {
	exists  bool
	size    int64
	modNano int64
	digest  string
}

// CheckDistinctDatabasePaths verifies BEFORE opening SQLite that legacyPath and targetPath
// do not refer to the same file via canonical symlink-resolved paths or OS file identity (R2-01, R8-01).
// Exact path bytes are preserved (never stripped with TrimSpace) so filenames containing spaces match accurately.
func CheckDistinctDatabasePaths(legacyPath, targetPath string) error {
	if legacyPath == "" || targetPath == "" {
		return nil
	}
	canonA, err := sqlite.CanonicalizeFilePath(legacyPath)
	if err != nil {
		return fmt.Errorf("%w: resolve legacy path: %w", ErrInvalidOptions, err)
	}
	canonB, err := sqlite.CanonicalizeFilePath(targetPath)
	if err != nil {
		return fmt.Errorf("%w: resolve target path: %w", ErrInvalidOptions, err)
	}
	if canonA == canonB {
		return fmt.Errorf("%w: LegacyDBPath must not point to the active 0.8.0 target database", ErrInvalidOptions)
	}
	if infoA, errA := os.Stat(canonA); errA == nil {
		if infoB, errB := os.Stat(canonB); errB == nil && os.SameFile(infoA, infoB) {
			return fmt.Errorf("%w: LegacyDBPath must not point to the active 0.8.0 target database", ErrInvalidOptions)
		}
	}
	return nil
}

func canonicalDBPath(p string) (string, error) {
	return canonicalizeMaybeNonExistentPath(p)
}

func canonicalizeMaybeNonExistentPath(p string) (string, error) {
	// R10-01: Delegate directly to sqlite.CanonicalizePath so symlink/.. components are
	// always resolved faithfully by POSIX semantics BEFORE any lexical ".." collapsing!
	return sqlite.CanonicalizePath(p)
}

func fingerprintOptionalFile(path string) (fileFingerprint, error) {
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return fileFingerprint{exists: false}, nil
		}
		return fileFingerprint{}, err
	}
	if info.IsDir() {
		return fileFingerprint{}, fmt.Errorf("%w: %s is a directory", ErrInvalidOptions, path)
	}
	h, err := FileSHA256(path)
	if err != nil {
		return fileFingerprint{}, err
	}
	return fileFingerprint{exists: true, size: info.Size(), sha256: h}, nil
}

// fingerprintSQLiteFileLight computes an O(1) strictly read-only fingerprint of a SQLite
// database or WAL file from size, mtime, first 4 KiB (covering the 100-byte SQLite header
// with change_counter, page_count, schema_cookie, and application_id), and last 4 KiB tail.
// Never reads gigabytes of disk data or mutates file bytes/sidecars (P0-2c).
func fingerprintSQLiteFileLight(path string) (lightFileFingerprint, error) {
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return lightFileFingerprint{exists: false}, nil
		}
		return lightFileFingerprint{}, err
	}
	if !info.Mode().IsRegular() {
		return lightFileFingerprint{}, fmt.Errorf("%w: %s is not a regular file", ErrInvalidOptions, path)
	}
	f, err := os.Open(path)
	if err != nil {
		return lightFileFingerprint{}, err
	}
	defer f.Close()

	h := sha256.New()
	size := info.Size()
	modNano := info.ModTime().UTC().UnixNano()
	_, _ = fmt.Fprintf(h, "sz=%d:mt=%d\n", size, modNano)

	const sampleSize = 4096
	var headBuf [sampleSize]byte
	nHead, readErr := io.ReadFull(f, headBuf[:])
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return lightFileFingerprint{}, readErr
	}
	_, _ = h.Write(headBuf[:nHead])

	if size > sampleSize {
		var tailBuf [sampleSize]byte
		nTail, tailErr := f.ReadAt(tailBuf[:], size-sampleSize)
		if tailErr != nil && !errors.Is(tailErr, io.EOF) {
			return lightFileFingerprint{}, tailErr
		}
		_, _ = h.Write(tailBuf[:nTail])
	}

	return lightFileFingerprint{
		exists:  true,
		size:    size,
		modNano: modNano,
		digest:  hex.EncodeToString(h.Sum(nil)),
	}, nil
}

// rejectHardLinkedSourceFile refuses multiply hard-linked (Nlink > 1) legacy DB or WAL/SHM
// files because a hard link outside the real DB directory hides committed WAL sidecars (R2-01).
func rejectHardLinkedSourceFile(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%w: %s is not a regular file", ErrInvalidOptions, path)
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Nlink > 1 {
		return fmt.Errorf("%w: %s has %d hard links (refusing multiply linked database/sidecar)", ErrInvalidOptions, path, st.Nlink)
	}
	return nil
}

// ComputeSourceSnapshotSHA256 fingerprints the COMPLETE legacy source state:
// lightweight DB + WAL header/stat fingerprint + settings.json + agents.json + bot memory/connector/attachment manifests (P0-02, P0-2c, R2-01, R2-05).
func ComputeSourceSnapshotSHA256(absLegacyDB, legacyDataDir string, includeMemory, includeConnectors bool) (string, error) {
	return computeCompleteSourceSnapshotSHA256(absLegacyDB, legacyDataDir, "", includeMemory, includeConnectors, 0, nil, nil, nil)
}

// computePreOpenFastMarkerKey computes the pre-open index key from O(1) DB/WAL fingerprints,
// options, and non-DB file manifests strictly BEFORE opening or staging any WAL snapshot (P1-01).
func computePreOpenFastMarkerKey(
	legacyDBPath, legacyDataDir, targetDataDir string,
	includeMemory, includeConnectors bool,
	retainDays int,
) (key string, preDB, preWAL lightFileFingerprint, err error) {
	canonDB, err := sqlite.CanonicalizeFilePath(legacyDBPath)
	if err != nil {
		return "", lightFileFingerprint{}, lightFileFingerprint{}, err
	}
	if err := CheckSourceHardLinks(canonDB); err != nil {
		return "", lightFileFingerprint{}, lightFileFingerprint{}, err
	}
	preDB, err = fingerprintSQLiteFileLight(canonDB)
	if err != nil {
		return "", lightFileFingerprint{}, lightFileFingerprint{}, err
	}
	if !preDB.exists {
		return "", lightFileFingerprint{}, lightFileFingerprint{}, fmt.Errorf("%w: %s", ErrSourceNotFound, canonDB)
	}
	preWAL, err = fingerprintSQLiteFileLight(canonDB + "-wal")
	if err != nil {
		return "", lightFileFingerprint{}, lightFileFingerprint{}, err
	}
	digest, err := computeCompleteSourceSnapshotSHA256(
		canonDB, legacyDataDir, targetDataDir,
		includeMemory, includeConnectors, retainDays,
		&preDB, &preWAL, nil,
	)
	if err != nil {
		return "", lightFileFingerprint{}, lightFileFingerprint{}, err
	}
	return digest, preDB, preWAL, nil
}

func computeCompleteSourceSnapshotSHA256(
	legacyDBPath, legacyDataDir, targetDataDir string,
	includeMemory, includeConnectors bool,
	retainDays int,
	pinnedDB, pinnedWAL *lightFileFingerprint,
	attachmentPaths []string,
) (string, error) {
	canonDB, err := sqlite.CanonicalizeFilePath(legacyDBPath)
	if err != nil {
		return "", err
	}
	// R2-01: Reject hard-linked DB/WAL/SHM before fingerprinting!
	for _, p := range []string{canonDB, canonDB + "-wal", canonDB + "-shm"} {
		if err := rejectHardLinkedSourceFile(p); err != nil {
			return "", err
		}
	}
	h := sha256.New()
	// R2-03 & P0-2b: Commit copy option flags, retention window, and target dir presence into
	// snapshot identity so changing --copy-connectors, --copy-memory, or --retain-days NEVER
	// falsely reuses an earlier completion marker!
	canonTarget := ""
	if strings.TrimSpace(targetDataDir) != "" {
		ct, cErr := canonicalDBPath(targetDataDir)
		if cErr != nil {
			return "", fmt.Errorf("resolve target data dir: %w", cErr)
		}
		canonTarget = ct
	}
	_, _ = fmt.Fprintf(h, "opts:copy_memory=%t:copy_connectors=%t:retain_days=%d:target_dir=%s\n", includeMemory, includeConnectors, retainDays, canonTarget)

	writeLightFP := func(label string, fp lightFileFingerprint) {
		if !fp.exists {
			_, _ = fmt.Fprintf(h, "%s:ABSENT\n", label)
			return
		}
		_, _ = fmt.Fprintf(h, "%s:%d:%d:%s\n", label, fp.size, fp.modNano, fp.digest)
	}

	// P0-03: When pinnedDB/pinnedWAL are provided from an opened legacyReader snapshot,
	// bind the snapshot fingerprint strictly to the exact staged snapshot state!
	if pinnedDB != nil {
		writeLightFP("db", *pinnedDB)
	} else {
		fp, err := fingerprintSQLiteFileLight(canonDB)
		if err != nil {
			return "", err
		}
		writeLightFP("db", fp)
	}
	if pinnedWAL != nil {
		writeLightFP("wal", *pinnedWAL)
	} else {
		fp, err := fingerprintSQLiteFileLight(canonDB + "-wal")
		if err != nil {
			return "", err
		}
		writeLightFP("wal", fp)
	}

	addFile := func(label, p string) error {
		fp, err := fingerprintOptionalFile(p)
		if err != nil {
			return err
		}
		if !fp.exists {
			_, _ = fmt.Fprintf(h, "%s:ABSENT\n", label)
			return nil
		}
		_, _ = fmt.Fprintf(h, "%s:%d:%s\n", label, fp.size, fp.sha256)
		return nil
	}
	if strings.TrimSpace(legacyDataDir) != "" {
		absDataDir, err := canonicalizeMaybeNonExistentPath(legacyDataDir)
		if err != nil {
			return "", err
		}
		if err := addFile("settings.json", filepath.Join(absDataDir, "settings.json")); err != nil {
			return "", err
		}
		if err := addFile("agents.json", filepath.Join(absDataDir, "agents.json")); err != nil {
			return "", err
		}
		if includeMemory {
			if err := hashSubtreeManifest(h, "memory", filepath.Join(absDataDir, "bots"), "memory", false); err != nil {
				return "", err
			}
		}
		if includeConnectors {
			// P1-07: In-place upgrades may generate a missing `send` helper inside legacyDataDir;
			// exclude generated `send` from the source manifest when legacyDataDir == targetDataDir
			// so the next fast-path lookup matches while verifyMigratedOutputsOnDisk still validates `send`.
			inPlaceSameDir := canonTarget != "" && isSameDataDir(absDataDir, canonTarget)
			if err := hashSubtreeManifest(h, "connectors", filepath.Join(absDataDir, "bots"), "connectors", inPlaceSameDir); err != nil {
				return "", err
			}
		}
		if err := hashDirectoryManifest(h, "pa-attachments", filepath.Join(absDataDir, "pa-attachments")); err != nil {
			return "", err
		}
		// R2-02 & R2-05: Hash every explicit pa_group_attachments file referenced in the DB,
		// validating EVERY ancestor directory component AND leaf file via os.Root.Lstat strictly
		// BEFORE completion lookup so descendant symlinked parent dirs fail closed!
		if len(attachmentPaths) > 0 {
			canonDataDir, cErr := canonicalDBPath(absDataDir)
			if cErr != nil {
				return "", fmt.Errorf("resolve legacy data dir for attachments: %w", cErr)
			}
			srcRoot, rErr := os.OpenRoot(canonDataDir)
			if rErr != nil {
				return "", fmt.Errorf("open legacy data dir root for attachments: %w", rErr)
			}
			defer srcRoot.Close()

			seen := map[string]bool{}
			var rels []string
			for _, raw := range attachmentPaths {
				rel, rErr := resolveAttachmentRelativePath(absDataDir, raw)
				if rErr != nil {
					return "", rErr
				}
				if !seen[rel] {
					seen[rel] = true
					rels = append(rels, rel)
				}
			}
			sort.Strings(rels)
			for _, rel := range rels {
				if parent := filepath.Dir(rel); parent != "." {
					if pErr := ensureNoSymlinkDirRoot(srcRoot, parent, false, 0, false); pErr != nil {
						if errors.Is(pErr, os.ErrNotExist) {
							_, _ = fmt.Fprintf(h, "attachment:%s:ABSENT\n", filepath.ToSlash(rel))
							continue
						}
						return "", fmt.Errorf("attachment %q ancestor: %w", rel, pErr)
					}
				}
				linfo, exactAtt, _, lerr := lookupExactDirEntryRoot(srcRoot, filepath.Dir(rel), filepath.Base(rel))
				if lerr != nil {
					return "", lerr
				}
				if !exactAtt {
					_, _ = fmt.Fprintf(h, "attachment:%s:ABSENT\n", filepath.ToSlash(rel))
					continue
				}
				if linfo.Mode()&os.ModeSymlink != 0 {
					return "", fmt.Errorf("%w: attachment %q is a symlink", ErrSymlinkEscape, rel)
				}
				if !linfo.Mode().IsRegular() {
					return "", fmt.Errorf("%w: attachment %q is not a regular file", ErrInvalidLegacyData, rel)
				}
				f, oErr := srcRoot.Open(rel)
				if oErr != nil {
					return "", oErr
				}
				fh := sha256.New()
				_, copyErr := io.Copy(fh, f)
				_ = f.Close()
				if copyErr != nil {
					return "", copyErr
				}
				_, _ = fmt.Fprintf(h, "attachment:%s:%d:%s\n", filepath.ToSlash(rel), linfo.Size(), hex.EncodeToString(fh.Sum(nil)))
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// hashDirectoryManifest hashes every file under rootDir and FAILS CLOSED on any symlink,
// non-regular non-directory entry, or directory walk error (R2-02).
func hashDirectoryManifest(h io.Writer, label, rootDir string) error {
	info, err := os.Lstat(rootDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: %s root %q is a symlink", ErrSymlinkEscape, label, rootDir)
	}
	if !info.IsDir() {
		return fmt.Errorf("%w: %s root %q is not a directory", ErrInvalidLegacyData, label, rootDir)
	}
	var paths []string
	walkErr := filepath.WalkDir(rootDir, func(p string, d fs.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		if d.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: %s entry %q is a symlink", ErrSymlinkEscape, label, p)
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("%w: %s entry %q is not a regular file", ErrInvalidLegacyData, label, p)
		}
		paths = append(paths, p)
		return nil
	})
	if walkErr != nil {
		return walkErr
	}
	sort.Strings(paths)
	for _, p := range paths {
		rel, _ := filepath.Rel(rootDir, p)
		sum, err := FileSHA256(p)
		if err != nil {
			return err
		}
		_, _ = fmt.Fprintf(h, "%s:%s:%s\n", label, filepath.ToSlash(rel), sum)
	}
	return nil
}

// hashSubtreeManifest hashes every file under <botsRoot>/<botId>/<subName> and FAILS CLOSED
// on any symlink, non-regular entry, or directory walk error strictly BEFORE completion lookup (R2-02).
func hashSubtreeManifest(h io.Writer, label, botsRoot, subName string, skipConnectorSend bool) error {
	rootInfo, err := os.Lstat(botsRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: bots root %q is a symlink", ErrSymlinkEscape, botsRoot)
	}
	if !rootInfo.IsDir() {
		return fmt.Errorf("%w: bots root %q is not a directory", ErrInvalidLegacyData, botsRoot)
	}
	entries, err := os.ReadDir(botsRoot)
	if err != nil {
		return err
	}
	var paths []string
	var dirs []string
	for _, botEntry := range entries {
		if botEntry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: bot directory %q is a symlink", ErrSymlinkEscape, botEntry.Name())
		}
		if !botEntry.IsDir() {
			continue
		}
		subDir := filepath.Join(botsRoot, botEntry.Name(), subName)
		info, err := os.Lstat(subDir)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: %s directory %q is a symlink", ErrSymlinkEscape, label, subDir)
		}
		if !info.IsDir() {
			return fmt.Errorf("%w: %s path %q is not a directory", ErrInvalidLegacyData, label, subDir)
		}
		walkErr := filepath.WalkDir(subDir, func(p string, d fs.DirEntry, wErr error) error {
			if wErr != nil {
				return wErr
			}
			if d.Type()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: %s entry %q is a symlink", ErrSymlinkEscape, label, p)
			}
			if d.IsDir() {
				if p != subDir {
					dirs = append(dirs, p)
				}
				return nil
			}
			if !d.Type().IsRegular() {
				return fmt.Errorf("%w: %s entry %q is not a regular file", ErrInvalidLegacyData, label, p)
			}
			if skipConnectorSend && subName == "connectors" && d.Name() == "send" {
				return nil
			}
			paths = append(paths, p)
			return nil
		})
		if walkErr != nil {
			return walkErr
		}
	}
	sort.Strings(dirs)
	for _, d := range dirs {
		rel, _ := filepath.Rel(botsRoot, d)
		_, _ = fmt.Fprintf(h, "%s-dir:%s\n", label, filepath.ToSlash(rel))
	}
	sort.Strings(paths)
	for _, p := range paths {
		rel, _ := filepath.Rel(botsRoot, p)
		sum, err := FileSHA256(p)
		if err != nil {
			return err
		}
		_, _ = fmt.Fprintf(h, "%s:%s:%s\n", label, filepath.ToSlash(rel), sum)
	}
	return nil
}

// CheckSourceHardLinks rejects special files and multiply linked source database files
// and their -wal / -shm sidecars before snapshotting or target DB initialization (R2-01, R10-03).
func CheckSourceHardLinks(canonicalLegacyDBPath string) error {
	for _, p := range []string{canonicalLegacyDBPath, canonicalLegacyDBPath + "-wal", canonicalLegacyDBPath + "-shm"} {
		if err := rejectHardLinkedSourceFile(p); err != nil {
			return err
		}
	}
	return nil
}

// reclaimAbandonedImportSnapshots removes stale gian-import-snap-* directories in os.TempDir()
// whose recorded .owner.pid no longer belongs to a live process (P1-01).
func reclaimAbandonedImportSnapshots() {
	tmpRoot := os.TempDir()
	entries, err := os.ReadDir(tmpRoot)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), "gian-import-snap-") {
			continue
		}
		dirPath := filepath.Join(tmpRoot, entry.Name())
		pidRaw, err := os.ReadFile(filepath.Join(dirPath, ".owner.pid"))
		if err != nil {
			continue
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(pidRaw)))
		if err != nil || pid <= 0 || pid == os.Getpid() {
			continue
		}
		// Only reclaim when the kernel confirms no process with this PID exists (ESRCH).
		if killErr := syscall.Kill(pid, 0); errors.Is(killErr, syscall.ESRCH) {
			_ = os.RemoveAll(dirPath)
		}
	}
}

// openLegacySnapshot opens canonical dbPath strictly read-only without ever writing a single
// byte to legacy gian.db, -wal, or -shm:
//   - Fast path (no non-empty -wal): opens dbPath directly via SQLite mode=ro&immutable=1&_query_only=ON
//     with ZERO /tmp copy and O(1) pre/post lightweight fingerprinting (P0-2c).
//   - WAL fallback (non-empty -wal present): reclaims dead-PID snapshots, preflights disk space,
//     stages a single-pass copy (APFS CoW clonefile on macOS, streaming fallback elsewhere) into an
//     isolated 0700 temp directory, verifies O(1) pre/post source stability, and recovers WAL
//     strictly inside snapDir before locking PRAGMA query_only = ON (P0-01, P0-03, P1-01).
func openLegacySnapshot(ctx context.Context, dbPath string) (*legacyReader, error) {
	absPath, err := sqlite.CanonicalizeFilePath(dbPath)
	if err != nil {
		return nil, fmt.Errorf("importer: resolve legacy db path: %w", err)
	}
	// R2-01 & R10-03: Refuse hard-linked source DB or WAL/SHM sidecars before opening!
	if err := CheckSourceHardLinks(absPath); err != nil {
		return nil, err
	}
	preDB, err := fingerprintSQLiteFileLight(absPath)
	if err != nil {
		return nil, err
	}
	if !preDB.exists {
		return nil, fmt.Errorf("%w: %s", ErrSourceNotFound, absPath)
	}
	preWAL, err := fingerprintSQLiteFileLight(absPath + "-wal")
	if err != nil {
		return nil, err
	}

	hasWAL := preWAL.exists && preWAL.size > 0
	var (
		snapDir  string
		openPath = absPath
		cleanup  = true
	)
	if hasWAL {
		reclaimAbandonedImportSnapshots()
		snapDir, err = os.MkdirTemp("", "gian-import-snap-*")
		if err != nil {
			return nil, fmt.Errorf("importer: create snapshot dir: %w", err)
		}
		if err := os.Chmod(snapDir, 0o700); err != nil {
			_ = os.RemoveAll(snapDir)
			return nil, err
		}
		defer func() {
			if cleanup && snapDir != "" {
				_ = os.RemoveAll(snapDir)
			}
		}()
		_ = os.WriteFile(filepath.Join(snapDir, ".owner.pid"), []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600)

		if err := sqlite.CheckAvailableDiskSpace(snapDir, preDB.size+preWAL.size); err != nil {
			return nil, fmt.Errorf("importer: preflight snapshot disk space: %w", err)
		}

		snapDB := filepath.Join(snapDir, "legacy.db")
		if err := sqlite.CloneOrCopyFile(absPath, snapDB); err != nil {
			return nil, fmt.Errorf("importer: stage legacy db copy: %w", err)
		}
		if err := sqlite.CloneOrCopyFile(absPath+"-wal", snapDB+"-wal"); err != nil {
			return nil, fmt.Errorf("importer: stage legacy wal copy: %w", err)
		}
		if shmInfo, err := os.Stat(absPath + "-shm"); err == nil && !shmInfo.IsDir() {
			_ = sqlite.CloneOrCopyFile(absPath+"-shm", snapDB+"-shm")
		}

		// Verify source stability after single-pass copy so we never import a torn mid-write snapshot (P0-01).
		postDB, err := fingerprintSQLiteFileLight(absPath)
		if err != nil {
			return nil, err
		}
		postWAL, err := fingerprintSQLiteFileLight(absPath + "-wal")
		if err != nil {
			return nil, err
		}
		if postDB != preDB || postWAL != preWAL {
			return nil, ErrSourceMutated
		}
		openPath = snapDB
	}

	dsn := buildSnapshotDSN(openPath, hasWAL)
	rawDB, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, fmt.Errorf("importer: open snapshot db: %w", err)
	}
	rawDB.SetMaxOpenConns(1)
	rawDB.SetMaxIdleConns(1)

	if err := rawDB.PingContext(ctx); err != nil {
		_ = rawDB.Close()
		return nil, fmt.Errorf("importer: ping snapshot db: %w", err)
	}
	if hasWAL {
		// Force a read to initialize WAL index inside snapDir, then lock connection query_only.
		var cnt int
		if err := rawDB.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master`).Scan(&cnt); err != nil {
			_ = rawDB.Close()
			return nil, fmt.Errorf("importer: recover snapshot wal: %w", err)
		}
		if _, err := rawDB.ExecContext(ctx, `PRAGMA query_only = ON;`); err != nil {
			_ = rawDB.Close()
			return nil, fmt.Errorf("importer: enable query_only on snapshot: %w", err)
		}
	}

	var qo int
	if err := rawDB.QueryRowContext(ctx, "PRAGMA query_only;").Scan(&qo); err != nil {
		_ = rawDB.Close()
		return nil, fmt.Errorf("importer: verify query_only on snapshot: %w", err)
	}
	if qo != 1 {
		_ = rawDB.Close()
		return nil, fmt.Errorf("importer: snapshot refused query_only protection (got %d)", qo)
	}

	lr := &legacyReader{
		db:           rawDB,
		snapDir:      snapDir,
		sourceDBPath: absPath,
		preDB:        preDB,
		preWAL:       preWAL,
		tables:       make(map[string]bool),
		columns:      make(map[string]map[string]bool),
	}
	if err := lr.introspect(ctx); err != nil {
		_ = rawDB.Close()
		return nil, err
	}
	if err := lr.checkSourceUnchanged(); err != nil {
		_ = rawDB.Close()
		return nil, err
	}
	cleanup = false
	return lr, nil
}

// checkSourceUnchanged verifies in O(1) time that BOTH the live legacy DB and its -wal sidecar
// have remained quiescent since snapshot staging — enforced on BOTH direct and WAL-mode imports (P0-03).
func (l *legacyReader) checkSourceUnchanged() error {
	if l == nil || l.sourceDBPath == "" {
		return nil
	}
	postDB, err := fingerprintSQLiteFileLight(l.sourceDBPath)
	if err != nil {
		return err
	}
	postWAL, err := fingerprintSQLiteFileLight(l.sourceDBPath + "-wal")
	if err != nil {
		return err
	}
	if postDB != l.preDB || postWAL != l.preWAL {
		return ErrSourceMutated
	}
	return nil
}

func copyFileReadOnly(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func buildSnapshotDSN(snapPath string, hasWAL bool) string {
	params := url.Values{}
	params.Set("_busy_timeout", "5000")
	if !hasWAL {
		params.Set("mode", "ro")
		params.Set("_query_only", "ON")
		params.Set("immutable", "1")
	}
	u := url.URL{
		Scheme:   "file",
		Path:     snapPath,
		RawQuery: params.Encode(),
	}
	return u.String()
}

func (l *legacyReader) Close() error {
	if l == nil {
		return nil
	}
	var err error
	if l.db != nil {
		err = l.db.Close()
	}
	if l.snapDir != "" {
		_ = os.RemoveAll(l.snapDir)
	}
	return err
}

func (l *legacyReader) introspect(ctx context.Context) error {
	rows, err := l.db.QueryContext(ctx, `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
	if err != nil {
		return fmt.Errorf("importer: inspect sqlite_master: %w", err)
	}
	defer rows.Close()

	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return err
		}
		l.tables[name] = true
		names = append(names, name)
	}
	if err := rows.Err(); err != nil {
		return err
	}

	for _, table := range names {
		if strings.HasPrefix(table, "sqlite_") {
			continue
		}
		colRows, err := l.db.QueryContext(ctx, fmt.Sprintf(`PRAGMA table_info("%s")`, strings.ReplaceAll(table, `"`, `""`)))
		if err != nil {
			continue
		}
		cols := map[string]bool{}
		for colRows.Next() {
			var cid int
			var colName, colType string
			var notNull int
			var dflt sql.NullString
			var pk int
			if err := colRows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err == nil {
				cols[colName] = true
			}
		}
		_ = colRows.Close()
		l.columns[table] = cols
	}
	return nil
}

// validateMigrationState fails closed if event_storage_meta is empty or records an
// incomplete/failed v3 migration (P1-11, R2-13).
func (l *legacyReader) validateMigrationState(ctx context.Context) error {
	if !l.hasTable("event_storage_meta") {
		return nil
	}
	var count int
	if err := l.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM event_storage_meta`).Scan(&count); err != nil {
		return fmt.Errorf("importer: count event_storage_meta: %w", err)
	}
	if count == 0 {
		return fmt.Errorf("%w: event_storage_meta is empty", ErrIncompleteLegacyMigration)
	}
	var state sql.NullString
	err := l.db.QueryRowContext(ctx, `SELECT state FROM event_storage_meta WHERE singleton = 1`).Scan(&state)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("%w: missing singleton=1 row in event_storage_meta", ErrIncompleteLegacyMigration)
	}
	if err != nil {
		return fmt.Errorf("importer: read event_storage_meta: %w", err)
	}
	if !state.Valid || strings.TrimSpace(state.String) != "active" {
		return fmt.Errorf("%w: state=%q", ErrIncompleteLegacyMigration, state.String)
	}
	return nil
}

func (l *legacyReader) hasTable(name string) bool {
	return l.tables[name]
}

func (l *legacyReader) hasColumn(table, col string) bool {
	cols, ok := l.columns[table]
	return ok && cols[col]
}

func (l *legacyReader) tableList() []string {
	out := make([]string, 0, len(l.tables))
	for k := range l.tables {
		if !strings.HasPrefix(k, "sqlite_") {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

// streamRows executes a read-only SELECT and invokes fn for each row one-at-a-time without
// buffering the entire table (or large artifact BLOBs) in memory (P1-11).
func (l *legacyReader) streamRows(ctx context.Context, query string, fn func(row map[string]any) error, args ...any) error {
	rows, err := l.db.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		return err
	}
	vals := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return err
		}
		row := make(map[string]any, len(cols))
		for i, col := range cols {
			if b, ok := vals[i].([]byte); ok {
				cp := make([]byte, len(b))
				copy(cp, b)
				isArtifactChunkBlob := col == "data" && strings.Contains(query, "event_artifact_chunks")
				if !isArtifactChunkBlob && !utf8.Valid(cp) {
					return fmt.Errorf("%w: invalid UTF-8 bytes in %s column %q", ErrInvalidLegacyData, query, col)
				}
				row[col] = cp
			} else if s, ok := vals[i].(string); ok {
				// R15-09: Reject malformed UTF-8 TEXT values strictly at the source boundary so
				// Go encoding/json NEVER silently coerces distinct invalid bytes (e.g. 0xFF vs 0xFE)
				// into colliding U+FFFD replacement characters!
				if !utf8.ValidString(s) {
					return fmt.Errorf("%w: invalid UTF-8 text in %s column %q", ErrInvalidLegacyData, query, col)
				}
				row[col] = s
			} else {
				row[col] = vals[i]
			}
		}
		if l.report != nil {
			validateAllRowTimestamps(row, l.report, query)
		}
		if err := fn(row); err != nil {
			return err
		}
	}
	return rows.Err()
}

// validateAllRowTimestamps audits EVERY present non-NULL timestamp column (*_at, at,
// scheduled_for, missed_from, missed_until) on every streamed legacy row so no table or
// column (e.g. pa_bots.native_started_at, schedule_confirmations.updated_at) can bypass
// strict validation before commit (R2-13).
func validateAllRowTimestamps(row map[string]any, report *ImportReport, contextLabel string) {
	for col, v := range row {
		if v == nil {
			continue
		}
		if col == "at" || strings.HasSuffix(col, "_at") || col == "scheduled_for" || col == "missed_from" || col == "missed_until" {
			if _, valid := parseTimestampValue(v); !valid {
				report.recordFatalDataErr(fmt.Errorf("%w: invalid timestamp in %s.%s (%v)", ErrInvalidLegacyData, contextLabel, col, v))
			}
		}
	}
}

// FileSHA256 computes the SHA-256 hex digest of a file strictly via read-only streaming.
func FileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func rowString(row map[string]any, keys ...string) string {
	for _, k := range keys {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		switch x := v.(type) {
		case string:
			return x
		case []byte:
			return string(x)
		case int64:
			return strconv.FormatInt(x, 10)
		case float64:
			return strconv.FormatFloat(x, 'f', -1, 64)
		case bool:
			if x {
				return "1"
			}
			return "0"
		}
	}
	return ""
}

func rowNullString(row map[string]any, keys ...string) sql.NullString {
	for _, k := range keys {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		s := rowString(map[string]any{k: v}, k)
		if s != "" {
			return sql.NullString{String: s, Valid: true}
		}
	}
	return sql.NullString{}
}

func rowBytes(row map[string]any, key string) []byte {
	v, ok := row[key]
	if !ok || v == nil {
		return nil
	}
	switch x := v.(type) {
	case []byte:
		return x
	case string:
		return []byte(x)
	default:
		return nil
	}
}

func rowInt(row map[string]any, def int, keys ...string) int {
	for _, k := range keys {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		switch x := v.(type) {
		case int64:
			return int(x)
		case int:
			return x
		case float64:
			return int(x)
		case string:
			if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
				return n
			}
		case []byte:
			if n, err := strconv.Atoi(strings.TrimSpace(string(x))); err == nil {
				return n
			}
		}
	}
	return def
}

func rowNullInt(row map[string]any, keys ...string) sql.NullInt64 {
	for _, k := range keys {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		switch x := v.(type) {
		case int64:
			return sql.NullInt64{Int64: x, Valid: true}
		case int:
			return sql.NullInt64{Int64: int64(x), Valid: true}
		case float64:
			return sql.NullInt64{Int64: int64(x), Valid: true}
		case string:
			if n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64); err == nil {
				return sql.NullInt64{Int64: n, Valid: true}
			}
		}
	}
	return sql.NullInt64{}
}

func rowBoolInt(row map[string]any, keys ...string) int {
	for _, k := range keys {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		switch x := v.(type) {
		case int64:
			if x != 0 {
				return 1
			}
			return 0
		case float64:
			if x != 0 {
				return 1
			}
			return 0
		case bool:
			if x {
				return 1
			}
			return 0
		case string:
			t := strings.TrimSpace(strings.ToLower(x))
			if t != "" && t != "0" && t != "false" {
				return 1
			}
			return 0
		case []byte:
			t := strings.TrimSpace(strings.ToLower(string(x)))
			if t != "" && t != "0" && t != "false" {
				return 1
			}
			return 0
		}
	}
	return 0
}

// deterministicEpochFallback is used ONLY when an older 0.7.x schema lacks a timestamp
// column altogether (never fabricating wall-clock time.Now(), P1-11).
const deterministicEpochFallback = "1970-01-01T00:00:00Z"

// rowTimestampStrict normalizes valid ISO-8601/SQLite datetime strings or Unix epoch numbers.
// If a timestamp column is present and non-NULL with an invalid/empty value, it records a
// fatal ErrInvalidLegacyData error so the import fails closed instead of silently falling back
// to epoch (R2-13). deterministicEpochFallback is used ONLY when an older 0.7.x schema lacks
// the column or holds NULL.
func rowTimestampStrict(row map[string]any, fallback string, report *ImportReport, contextLabel string, keys ...string) string {
	for _, k := range keys {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		ts, valid := parseTimestampValue(v)
		if valid {
			return ts
		}
		if report != nil {
			report.recordFatalDataErr(fmt.Errorf("%w: invalid timestamp in %s.%s (%v)", ErrInvalidLegacyData, contextLabel, k, v))
		}
		return ""
	}
	if fallback != "" {
		return fallback
	}
	return deterministicEpochFallback
}

func rowNullTimestampStrict(row map[string]any, report *ImportReport, contextLabel string, keys ...string) sql.NullString {
	for _, k := range keys {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		// R2-13: Only SQL NULL or absent columns may be empty; non-NULL empty strings
		// (e.g. "") or unparseable strings MUST fail closed before commit!
		ts, valid := parseTimestampValue(v)
		if valid {
			return sql.NullString{String: ts, Valid: true}
		}
		if report != nil {
			report.recordFatalDataErr(fmt.Errorf("%w: invalid nullable timestamp in %s.%s (%v)", ErrInvalidLegacyData, contextLabel, k, v))
		}
		return sql.NullString{}
	}
	return sql.NullString{}
}

func parseTimestampValue(v any) (string, bool) {
	switch x := v.(type) {
	case string:
		return parseTimestampString(x)
	case []byte:
		return parseTimestampString(string(x))
	case int64:
		if x > 0 {
			return epochToISO(x), true
		}
		return "", false
	case float64:
		if x > 0 {
			return epochToISO(int64(x)), true
		}
		return "", false
	default:
		return "", false
	}
}

func parseTimestampString(raw string) (string, bool) {
	t := strings.TrimSpace(raw)
	if t == "" {
		return "", false
	}
	if n, err := strconv.ParseInt(t, 10, 64); err == nil && n > 1_000_000_000 {
		return epochToISO(n), true
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05.999999999",
		"2006-01-02 15:04:05",
		"2006-01-02T15:04:05",
	} {
		if _, err := time.Parse(layout, t); err == nil {
			return t, true
		}
	}
	return "", false
}

func epochToISO(n int64) string {
	if n > 1_000_000_000_000 {
		return time.UnixMilli(n).UTC().Format(time.RFC3339Nano)
	}
	return time.Unix(n, 0).UTC().Format(time.RFC3339)
}
