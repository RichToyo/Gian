package sqlite

import (
	"bytes"
	"context"
	"database/sql"
	"embed"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

const (
	// SchemaApplicationID uniquely identifies gian-host-go-v2 SQLite files ("GHG2").
	SchemaApplicationID = 0x47484732
	// SchemaFamilyValue is stored in host_schema_meta(key='schema_family').
	SchemaFamilyValue = "gian-host-go-v2"
)

// Options configures the dual-connection SQLite storage engine.
type Options struct {
	Path        string
	DefaultHost string
	HostFromEnv bool
	DefaultPort int
	PortFromEnv bool
	LogWriter   io.Writer
}

// DB implements storage.Store using a serialized writer connection and a
// concurrent read-only pool in SQLite WAL mode.
type DB struct {
	path        string
	writer      *sql.DB
	reader      *sql.DB
	writeMu     sync.Mutex
	defaultHost string
	hostFromEnv bool
	defaultPort int
	portFromEnv bool
	logWriter   io.Writer

	conversations atomic.Pointer[func(context.Context) []storage.BadgeConversation]

	settings   *SettingsRepo
	workspaces *WorkspaceRepo
	agents     *AgentRepo
	sessions   *SessionRepo
	inbox      *InboxRepo
	search     *SearchRepo
}

var _ storage.Store = (*DB)(nil)

func hexNibble(b byte) (byte, bool) {
	switch {
	case b >= '0' && b <= '9':
		return b - '0', true
	case b >= 'a' && b <= 'f':
		return b - 'a' + 10, true
	case b >= 'A' && b <= 'F':
		return b - 'A' + 10, true
	default:
		return 0, false
	}
}

// decodePercentTolerant decodes valid %XX escape sequences without aborting when an
// unrelated segment contains a malformed percent escape such as "bad%ZZ" (R8-04, R9-04).
func decodePercentTolerant(s string) string {
	if !strings.ContainsRune(s, '%') {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) {
			hi, ok1 := hexNibble(s[i+1])
			lo, ok2 := hexNibble(s[i+2])
			if ok1 && ok2 {
				b.WriteByte((hi << 4) | lo)
				i += 2
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func stripQueryAndFragment(s string) string {
	if idx := strings.IndexAny(s, "?#"); idx >= 0 {
		return s[:idx]
	}
	return s
}

func hasMemoryQueryParam(s string) bool {
	qIdx := strings.IndexByte(s, '?')
	if qIdx < 0 {
		return false
	}
	query := s[qIdx+1:]
	if fIdx := strings.IndexByte(query, '#'); fIdx >= 0 {
		query = query[:fIdx]
	}
	for _, pair := range strings.Split(query, "&") {
		if pair == "" {
			continue
		}
		k, v, hasEq := strings.Cut(pair, "=")
		if !hasEq {
			continue
		}
		kd := strings.ToLower(strings.TrimSpace(decodePercentTolerant(k)))
		vd := strings.ToLower(strings.TrimSpace(decodePercentTolerant(v)))
		if kd == "mode" && vd == "memory" {
			return true
		}
	}
	return false
}

// IsUnsupportedDatabasePath reports whether raw is a SQLite URI (case-insensitive "file:"
// scheme, including relative/encoded spellings such as "./file::memory:",
// "%2e%2ffile%3a%3amemory%3a?cache=shared", or "%2Ffile%3Afoo?mode=memory"), an in-memory
// sentinel path (":memory:" in any case/whitespace or percent-encoded form including encoded
// separators like "abc%2F%3Amemory%3A"), or a path whose segment encodes ":memory:" (even
// when ancestor directories contain malformed percent escapes like "/tmp/bad%ZZ/%3Amemory%3A").
// Legitimate physical paths such as "bad%ZZ/gian-v2.db" remain accepted.
//
// Callers MUST run this classifier BEFORE filepath.Abs, os.MkdirAll, or sql.Open so zero
// files or directories are ever created for rejected inputs (R6-01, R7-02, R8-04, R9-04).
func IsUnsupportedDatabasePath(raw string) bool {
	if raw == "" || strings.TrimSpace(raw) == "" {
		return true
	}

	// Build raw + iteratively tolerant-decoded forms (catches encoded separators like %2F/%5C,
	// double-encoded sentinels, and malformed parent escapes like bad%ZZ without failing).
	forms := make([]string, 0, 8)
	addForm := func(s string) {
		if s == "" {
			return
		}
		for _, prev := range forms {
			if prev == s {
				return
			}
		}
		forms = append(forms, s)
	}
	addForm(raw)
	addForm(strings.TrimSpace(raw))
	cur := raw
	for round := 0; round < 4; round++ {
		next := decodePercentTolerant(cur)
		if next == cur {
			break
		}
		addForm(next)
		addForm(strings.TrimSpace(next))
		cur = next
	}

	checkCandidate := func(c string) bool {
		if hasMemoryQueryParam(c) {
			return true
		}
		for _, variant := range []string{c, stripQueryAndFragment(c)} {
			trimmed := strings.TrimSpace(variant)
			cleaned := filepath.Clean(trimmed)
			for _, form := range []string{variant, trimmed, cleaned, filepath.ToSlash(cleaned)} {
				s := form
				for {
					next := strings.TrimPrefix(s, "./")
					next = strings.TrimPrefix(next, `.\`)
					if next == s {
						break
					}
					s = next
				}
				lower := strings.ToLower(strings.TrimSpace(s))
				if strings.HasPrefix(lower, "file:") || lower == ":memory:" {
					return true
				}
			}
			// Split on BOTH '/' and '\' (and OS separator) so decoded separators (%2F, %5C)
			// always expose nested ":memory:" or "file:" segments!
			parts := strings.FieldsFunc(variant, func(r rune) bool {
				return r == '/' || r == '\\' || r == filepath.Separator
			})
			for _, seg := range parts {
				if hasMemoryQueryParam(seg) {
					return true
				}
				for _, sv := range []string{seg, stripQueryAndFragment(seg)} {
					sl := strings.ToLower(strings.TrimSpace(sv))
					if sl == ":memory:" || strings.HasPrefix(sl, "file:") {
						return true
					}
				}
			}
		}
		return false
	}

	for _, f := range forms {
		if checkCandidate(f) {
			return true
		}
	}
	return false
}

// Open strictly separates brand-new DB creation (O_CREATE|O_EXCL) from opening an
// existing DB, performing a WAL-aware read-only probe on an isolated temp copy so
// legacy/foreign databases (including WAL-only or empty application_id=0 files) are
// NEVER mutated and zero sidecars are ever created in the source directory (P0-7).
func Open(ctx context.Context, opts Options) (*DB, error) {
	if opts.Path == "" || strings.TrimSpace(opts.Path) == "" {
		return nil, fmt.Errorf("sqlite: database path is required")
	}
	// R8-01: Reject ambiguous leading/trailing whitespace instead of silently trimming it
	// or opening a physical filename with trailing whitespace that breaks identity matching.
	if opts.Path != strings.TrimSpace(opts.Path) {
		return nil, fmt.Errorf("sqlite: database path %q must not have leading or trailing whitespace", opts.Path)
	}
	// R11-01: A database file path cannot end with a directory separator.
	if strings.HasSuffix(opts.Path, "/") || strings.HasSuffix(opts.Path, string(filepath.Separator)) {
		return nil, fmt.Errorf("sqlite: database path %q must not end with a directory separator", opts.Path)
	}
	// R6-01 & R7-02 & R8-04: Reject SQLite in-memory sentinels and file: URIs BEFORE filepath.Abs /
	// os.MkdirAll / sql.Open so zero files or directories are ever created for rejected inputs.
	if IsUnsupportedDatabasePath(opts.Path) {
		return nil, fmt.Errorf("sqlite: unsupported database path %q; provide a plain file-backed WAL database path", opts.Path)
	}
	if opts.LogWriter == nil {
		opts.LogWriter = os.Stdout
	}

	canonPath, err := canonicalizeDBPath(opts.Path)
	if err != nil {
		return nil, fmt.Errorf("sqlite: canonicalize database path: %w", err)
	}
	// Also reject symlinks whose canonical target is a memory-sentinel basename or has
	// ambiguous leading/trailing whitespace (R7-02, R8-01).
	if IsUnsupportedDatabasePath(canonPath) {
		return nil, fmt.Errorf("sqlite: unsupported canonical database path %q; provide a plain file-backed WAL database path", canonPath)
	}
	opts.Path = canonPath

	// R2-01: Refuse hard-linked main DB or WAL/SHM sidecars BEFORE any inspection or writable open!
	for _, p := range []string{opts.Path, opts.Path + "-wal", opts.Path + "-shm"} {
		if err := rejectHardLinkedDBFile(p); err != nil {
			return nil, err
		}
	}

	isNew, err := prepareOrVerifyDatabaseOwnership(ctx, opts.Path)
	if err != nil {
		return nil, err
	}

	writerDSN := buildDSN(opts.Path, false)
	writer, err := sql.Open("sqlite3", writerDSN)
	if err != nil {
		if isNew {
			_ = os.Remove(opts.Path)
		}
		return nil, fmt.Errorf("sqlite: open writer: %w", err)
	}
	writer.SetMaxOpenConns(1)
	writer.SetMaxIdleConns(1)

	cleanupNew := func() {
		_ = writer.Close()
		if isNew {
			_ = os.Remove(opts.Path)
			_ = os.Remove(opts.Path + "-wal")
			_ = os.Remove(opts.Path + "-shm")
		}
	}

	if err := configureWriterPragmas(ctx, writer); err != nil {
		cleanupNew()
		return nil, err
	}

	if err := runSelfTest(ctx, writer); err != nil {
		cleanupNew()
		return nil, err
	}

	if err := ensureOwnershipMarker(ctx, writer); err != nil {
		cleanupNew()
		return nil, err
	}

	if err := runMigrations(ctx, writer, opts.LogWriter, migrationsFS); err != nil {
		cleanupNew()
		return nil, err
	}
	// Heal any legacy non-contract session_type values so every session conforms to
	// @gian/shared isSession() (['coding', 'subtask', 'manager']).
	_, _ = writer.ExecContext(ctx, `UPDATE sessions SET session_type = 'manager' WHERE session_type = 'pa_bot'`)
	_, _ = writer.ExecContext(ctx, `UPDATE sessions SET session_type = 'subtask' WHERE session_type = 'pa_worker'`)

	readerDSN := buildDSN(opts.Path, true)
	reader, err := sql.Open("sqlite3", readerDSN)
	if err != nil {
		cleanupNew()
		return nil, fmt.Errorf("sqlite: open reader pool: %w", err)
	}
	readConns := max(4, runtime.NumCPU())
	reader.SetMaxOpenConns(readConns)
	reader.SetMaxIdleConns(readConns)

	if err := verifyReaderPool(ctx, reader); err != nil {
		_ = reader.Close()
		cleanupNew()
		return nil, err
	}

	db := &DB{
		path:        opts.Path,
		writer:      writer,
		reader:      reader,
		defaultHost: opts.DefaultHost,
		hostFromEnv: opts.HostFromEnv,
		defaultPort: opts.DefaultPort,
		portFromEnv: opts.PortFromEnv,
		logWriter:   opts.LogWriter,
	}
	db.settings = &SettingsRepo{db: db}
	db.workspaces = &WorkspaceRepo{db: db}
	db.agents = &AgentRepo{db: db}
	db.sessions = &SessionRepo{db: db}
	db.inbox = &InboxRepo{db: db}
	db.search = &SearchRepo{db: db}
	return db, nil
}

// CanonicalizePath resolves path p according to strict POSIX kernel-equivalent semantics:
//   - Expands symlinks component-by-component left-to-right BEFORE any ".." traversal (R10-01);
//   - Requires EVERY existing nonterminal component (including immediately before "." or "..")
//     to be a directory, returning syscall.ENOTDIR for regular files or symlinks to non-directories (R11-01);
//   - Preserves trailing-separator directory requirements ("path/" must resolve to a directory, R11-01);
//   - Handles both existing paths and not-yet-created leaf/tail paths under existing symlinked
//     ancestor directories, preserves exact component bytes (R8-01), and detects symlink loops (ELOOP).
func CanonicalizePath(p string) (string, error) {
	canon, _, _, _, err := canonicalizePathDetailed(p)
	return canon, err
}

// CanonicalizeFilePath resolves path p according to strict POSIX kernel-equivalent semantics
// and additionally rejects directory-only targets — including trailing separators on the input
// or on any traversed terminal symlink target (even when the target does not yet exist, e.g.
// alias -> missing/ or chained alias2 -> alias -> missing/) as well as existing directories (R11-01, R12-02).
func CanonicalizeFilePath(p string) (string, error) {
	canon, dirOnly, exists, isDir, err := canonicalizePathDetailed(p)
	if err != nil {
		return "", err
	}
	if dirOnly {
		return "", fmt.Errorf("path %q resolves to directory-only target %q: %w", p, canon, syscall.ENOTDIR)
	}
	if exists && isDir {
		return "", fmt.Errorf("path %q resolves to existing directory %q: %w", p, canon, syscall.EISDIR)
	}
	return canon, nil
}

func canonicalizePathDetailed(p string) (canon string, dirOnly bool, exists bool, isDir bool, err error) {
	if p == "" {
		return "", false, false, false, fmt.Errorf("empty path")
	}

	trailingSep := strings.HasSuffix(p, "/") || strings.HasSuffix(p, string(filepath.Separator))

	var cur string
	var rest string
	if filepath.IsAbs(p) {
		vol := filepath.VolumeName(p)
		cur = vol + string(filepath.Separator)
		rest = p[len(vol):]
	} else {
		wd, wdErr := os.Getwd()
		if wdErr != nil {
			return "", false, false, false, wdErr
		}
		if resolvedWD, evalErr := filepath.EvalSymlinks(wd); evalErr == nil {
			cur = resolvedWD
		} else {
			cur = wd
		}
		rest = p
	}

	splitRawSegments := func(raw string) []string {
		return strings.FieldsFunc(raw, func(r rune) bool {
			return r == '/' || r == filepath.Separator
		})
	}

	queue := splitRawSegments(rest)
	missing := false
	curIsDir := true // root "/" and resolved cwd are directories
	symlinkDepth := 0
	const maxSymlinkDepth = 40

	for len(queue) > 0 {
		seg := queue[0]
		queue = queue[1:]
		if seg == "" {
			continue
		}
		if seg == "." {
			if missing {
				return "", false, false, false, fmt.Errorf("path %q traverses '.' through non-existent directory %q: %w", p, cur, os.ErrNotExist)
			}
			if !curIsDir {
				return "", false, false, false, fmt.Errorf("path %q traverses '.' through non-directory %q: %w", p, cur, syscall.ENOTDIR)
			}
			continue
		}
		if seg == ".." {
			if missing {
				return "", false, false, false, fmt.Errorf("path %q traverses '..' through non-existent directory %q: %w", p, cur, os.ErrNotExist)
			}
			if !curIsDir {
				return "", false, false, false, fmt.Errorf("path %q traverses '..' through non-directory %q: %w", p, cur, syscall.ENOTDIR)
			}
			// cur has already had every existing symlink expanded and is verified as a directory,
			// so moving up one level follows POSIX physical parent semantics faithfully!
			cur = filepath.Dir(cur)
			curIsDir = true
			continue
		}

		// R11-01: Stepping into a child component requires cur to be a directory when it exists!
		if !missing && !curIsDir {
			return "", false, false, false, fmt.Errorf("path %q traverses %q through non-directory %q: %w", p, seg, cur, syscall.ENOTDIR)
		}

		// Join cur and single segment without collapsing any future ".." components.
		var next string
		if strings.HasSuffix(cur, string(filepath.Separator)) {
			next = cur + seg
		} else {
			next = cur + string(filepath.Separator) + seg
		}

		if missing {
			cur = next
			continue
		}

		info, lerr := os.Lstat(next)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				cur = next
				missing = true
				curIsDir = false
				continue
			}
			return "", false, false, false, lerr
		}

		if info.Mode()&os.ModeSymlink != 0 {
			symlinkDepth++
			if symlinkDepth > maxSymlinkDepth {
				return "", false, false, false, fmt.Errorf("resolve symlink %q: %w", next, syscall.ELOOP)
			}
			target, rerr := os.Readlink(next)
			if rerr != nil {
				return "", false, false, false, rerr
			}
			// R12-02: Preserve directory intent from terminal symlink targets even when the target does not yet exist!
			if len(queue) == 0 && (strings.HasSuffix(target, "/") || strings.HasSuffix(target, string(filepath.Separator))) {
				trailingSep = true
			}
			targetSegs := splitRawSegments(target)
			if filepath.IsAbs(target) {
				vol := filepath.VolumeName(target)
				cur = vol + string(filepath.Separator)
				curIsDir = true
				targetSegs = splitRawSegments(target[len(vol):])
			}
			// Prepend symlink target segments before any remaining segments (including "."/"..").
			newQueue := make([]string, 0, len(targetSegs)+len(queue))
			newQueue = append(newQueue, targetSegs...)
			newQueue = append(newQueue, queue...)
			queue = newQueue
			continue
		}

		cur = next
		curIsDir = info.IsDir()
	}

	// R11-01: Trailing separator requires the resolved existing target to be a directory!
	if trailingSep && !missing && !curIsDir {
		return "", false, false, false, fmt.Errorf("path %q has trailing separator on non-directory %q: %w", p, cur, syscall.ENOTDIR)
	}

	return cur, trailingSep, !missing, curIsDir, nil
}

// canonicalizeDBPath delegates to CanonicalizeFilePath so SQLite open and WAL inspection
// enforce strict POSIX symlink/.. semantics and reject directory-only targets (R2-01, R10-01, R12-02).
func canonicalizeDBPath(p string) (string, error) {
	return CanonicalizeFilePath(p)
}

// rejectHardLinkedDBFile rejects multiply hard-linked (Nlink > 1) database or WAL/SHM sidecar files
// because path canonicalization cannot resolve hard-link sidecar ownership and mutating a hard-linked
// main file corrupts the shared inode silently (R2-01).
func rejectHardLinkedDBFile(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("sqlite: stat %s: %w", path, err)
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Nlink > 1 {
		return fmt.Errorf("%w: %s has %d hard links (refusing multiply linked database/sidecar)", storage.ErrLegacyOrUnknownDatabase, path, st.Nlink)
	}
	return nil
}

// sqliteHeaderMagic is the mandatory 16-byte header at offset 0 of every SQLite 3 database file.
var sqliteHeaderMagic = []byte("SQLite format 3\x00")

// InspectSQLiteHeader reads the first 100 bytes of dbPath strictly read-only (never opening
// SQLite or mutating any file/sidecar) and returns whether the file is a valid SQLite 3 database
// along with its effective big-endian uint32 application_id (accounting for committed page-1
// frames in an uncheckpointed -wal sidecar when present).
func InspectSQLiteHeader(dbPath string) (isSQLite bool, appID uint32, err error) {
	f, err := os.Open(dbPath)
	if err != nil {
		return false, 0, err
	}
	var hdr [100]byte
	_, readErr := io.ReadFull(f, hdr[:])
	_ = f.Close()
	if readErr != nil {
		if errors.Is(readErr, io.EOF) || errors.Is(readErr, io.ErrUnexpectedEOF) {
			return false, 0, nil
		}
		return false, 0, readErr
	}
	if !bytes.Equal(hdr[:16], sqliteHeaderMagic) {
		return false, 0, nil
	}

	appID = binary.BigEndian.Uint32(hdr[68:72])
	if walAppID, ok := readCommittedWALPage1AppID(dbPath + "-wal"); ok {
		appID = walAppID
	}
	return true, appID, nil
}

// walChecksumBytes implements SQLite's exact rolling WAL checksum algorithm (wal.c).
// bigEndian is true for WAL magic 0x377f0683 and false for little-endian magic 0x377f0682.
func walChecksumBytes(bigEndian bool, data []byte, s0, s1 uint32) (uint32, uint32) {
	for i := 0; i+8 <= len(data); i += 8 {
		var x0, x1 uint32
		if bigEndian {
			x0 = binary.BigEndian.Uint32(data[i : i+4])
			x1 = binary.BigEndian.Uint32(data[i+4 : i+8])
		} else {
			x0 = binary.LittleEndian.Uint32(data[i : i+4])
			x1 = binary.LittleEndian.Uint32(data[i+4 : i+8])
		}
		s0 += x0 + s1
		s1 += x1 + s0
	}
	return s0, s1
}

// readCommittedWALPage1AppID scans a SQLite -wal file strictly read-only, validating the WAL
// header magic/endianness/checksum, frame bounds, salt match, and rolling frame checksum chain
// per the SQLite WAL specification. Returns the application_id from the latest valid committed
// page-1 frame (if any). Stops immediately at the first invalid salt, truncated frame, or
// checksum mismatch.
func readCommittedWALPage1AppID(walPath string) (uint32, bool) {
	f, err := os.Open(walPath)
	if err != nil {
		return 0, false
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || info.IsDir() || info.Size() < 32 {
		return 0, false
	}
	walSize := info.Size()

	var walHdr [32]byte
	if _, err := io.ReadFull(f, walHdr[:]); err != nil {
		return 0, false
	}
	magic := binary.BigEndian.Uint32(walHdr[0:4])
	var bigEndian bool
	switch magic {
	case 0x377f0682:
		bigEndian = false
	case 0x377f0683:
		bigEndian = true
	default:
		return 0, false
	}
	pageSize := binary.BigEndian.Uint32(walHdr[8:12])
	if pageSize < 512 || pageSize > 65536 || (pageSize&(pageSize-1)) != 0 {
		return 0, false
	}
	hdrCksum0 := binary.BigEndian.Uint32(walHdr[24:28])
	hdrCksum1 := binary.BigEndian.Uint32(walHdr[28:32])
	s0, s1 := walChecksumBytes(bigEndian, walHdr[0:24], 0, 0)
	if s0 != hdrCksum0 || s1 != hdrCksum1 {
		return 0, false
	}

	salt1 := walHdr[16:20]
	salt2 := walHdr[20:24]

	frameSize := int64(24) + int64(pageSize)
	frameBuf := make([]byte, frameSize)
	var (
		hasPendingP1   bool
		pendingAppID   uint32
		hasCommittedP1 bool
		committedAppID uint32
		offset         int64 = 32
	)
	for offset+frameSize <= walSize {
		if _, err := io.ReadFull(io.NewSectionReader(f, offset, frameSize), frameBuf); err != nil {
			break
		}
		frameHdr := frameBuf[:24]
		pageData := frameBuf[24:]
		if !bytes.Equal(frameHdr[8:12], salt1) || !bytes.Equal(frameHdr[12:16], salt2) {
			break
		}
		// Validate rolling SQLite WAL checksum over frameHdr[0:8] + full pageData.
		s0, s1 = walChecksumBytes(bigEndian, frameHdr[0:8], s0, s1)
		s0, s1 = walChecksumBytes(bigEndian, pageData, s0, s1)
		want0 := binary.BigEndian.Uint32(frameHdr[16:20])
		want1 := binary.BigEndian.Uint32(frameHdr[20:24])
		if s0 != want0 || s1 != want1 {
			break
		}

		pgno := binary.BigEndian.Uint32(frameHdr[0:4])
		dbSizeAfterCommit := binary.BigEndian.Uint32(frameHdr[4:8])
		if pgno == 1 {
			if bytes.Equal(pageData[:16], sqliteHeaderMagic) {
				pendingAppID = binary.BigEndian.Uint32(pageData[68:72])
				hasPendingP1 = true
			}
		}
		if dbSizeAfterCommit > 0 && hasPendingP1 {
			committedAppID = pendingAppID
			hasCommittedP1 = true
			hasPendingP1 = false
		}
		offset += frameSize
	}
	return committedAppID, hasCommittedP1
}

// prepareOrVerifyDatabaseOwnership strictly separates new file creation from existing
// file verification:
//   - Non-existent main file: rejects orphaned -wal/-shm sidecars, then atomically
//     creates the new database file with O_CREATE|O_EXCL.
//   - Existing file (even 0 bytes or empty foreign DB): inspects the 100-byte SQLite header
//     (plus any committed page-1 WAL frame) directly read-only without copying the DB to /tmp.
//     Rejects non-GHG2 files immediately without opening SQLite or mutating any bytes/sidecars.
//     For verified GHG2 files, validates host_schema_meta and host_schema_migrations via a
//     lightweight read-only query.
func prepareOrVerifyDatabaseOwnership(ctx context.Context, dbPath string) (createdNew bool, err error) {
	walPath := dbPath + "-wal"
	shmPath := dbPath + "-shm"

	info, statErr := os.Lstat(dbPath)
	if errors.Is(statErr, os.ErrNotExist) {
		// Fail closed if orphaned WAL/SHM sidecars exist without a main DB file.
		if _, err := os.Lstat(walPath); err == nil {
			return false, fmt.Errorf("%w: orphaned -wal sidecar exists without main database file", storage.ErrLegacyOrUnknownDatabase)
		}
		if _, err := os.Lstat(shmPath); err == nil {
			return false, fmt.Errorf("%w: orphaned -shm sidecar exists without main database file", storage.ErrLegacyOrUnknownDatabase)
		}

		if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
			return false, fmt.Errorf("sqlite: create parent directory: %w", err)
		}
		f, err := os.OpenFile(dbPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				// Concurrent creation race: fall through to existing-file verification.
				return false, verifyExistingDatabaseOwnership(ctx, dbPath)
			}
			return false, fmt.Errorf("sqlite: create database file: %w", err)
		}
		if err := f.Close(); err != nil {
			_ = os.Remove(dbPath)
			return false, fmt.Errorf("sqlite: close newly created database file: %w", err)
		}
		return true, nil
	}
	if statErr != nil {
		return false, fmt.Errorf("sqlite: stat database: %w", statErr)
	}
	if info.IsDir() {
		return false, fmt.Errorf("%w: path is a directory", storage.ErrLegacyOrUnknownDatabase)
	}
	return false, verifyExistingDatabaseOwnership(ctx, dbPath)
}

func verifyExistingDatabaseOwnership(ctx context.Context, dbPath string) error {
	// Step 1: Fast 100-byte read-only header inspection (O(1), zero /tmp copy, zero SQLite open).
	// Rejects non-SQLite, empty, and legacy 0.7.x (application_id != GHG2) files immediately
	// without touching a single byte or creating -wal/-shm sidecars.
	isSQLite, hdrAppID, err := InspectSQLiteHeader(dbPath)
	if err != nil {
		return fmt.Errorf("%w: read database header: %v", storage.ErrLegacyOrUnknownDatabase, err)
	}
	if !isSQLite {
		return fmt.Errorf("%w: unreadable or non-sqlite file", storage.ErrLegacyOrUnknownDatabase)
	}
	if hdrAppID != SchemaApplicationID {
		return fmt.Errorf("%w: application_id=0x%x (expected 0x%x)", storage.ErrLegacyOrUnknownDatabase, hdrAppID, SchemaApplicationID)
	}

	// Step 2: Verified GHG2 header — check host_schema_meta and host_schema_migrations without
	// copying gigabytes to /tmp or mutating source sidecars:
	//  - If a non-empty -wal exists WITHOUT -shm, opening dbPath even with mode=ro causes SQLite
	//    to create -shm in the source directory. Probe an isolated CoW temp snapshot instead so
	//    source files and directories stay 100% untouched before ownership is proven (P1-02).
	//  - Otherwise (no -wal, or active -wal with existing -shm), open dbPath strictly read-only
	//    (with immutable=1 when -wal is absent/empty so SQLite never creates -shm).
	walInfo, walErr := os.Stat(dbPath + "-wal")
	hasWAL := walErr == nil && !walInfo.IsDir() && walInfo.Size() > 0
	if hasWAL {
		if _, shmErr := os.Stat(dbPath + "-shm"); errors.Is(shmErr, os.ErrNotExist) {
			return verifyGHG2InIsolatedTempSnapshot(ctx, dbPath)
		}
		return verifyGHG2SchemaMetadata(ctx, dbPath, "ro", false)
	}
	return verifyGHG2SchemaMetadata(ctx, dbPath, "ro", true)
}

func verifyGHG2InIsolatedTempSnapshot(ctx context.Context, dbPath string) error {
	tmpDir, err := os.MkdirTemp("", "gian-db-wal-probe-*")
	if err != nil {
		return fmt.Errorf("sqlite: create wal probe temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)
	if err := os.Chmod(tmpDir, 0o700); err != nil {
		return fmt.Errorf("sqlite: chmod wal probe temp dir: %w", err)
	}
	probeDB := filepath.Join(tmpDir, "probe.db")
	if err := CloneOrCopyFile(dbPath, probeDB); err != nil {
		return fmt.Errorf("%w: stage db for wal probe: %v", storage.ErrLegacyOrUnknownDatabase, err)
	}
	if _, err := os.Stat(dbPath + "-wal"); err == nil {
		if err := CloneOrCopyFile(dbPath+"-wal", probeDB+"-wal"); err != nil {
			return fmt.Errorf("%w: stage wal for wal probe: %v", storage.ErrLegacyOrUnknownDatabase, err)
		}
	}
	return verifyGHG2SchemaMetadata(ctx, probeDB, "rw", false)
}

func verifyGHG2SchemaMetadata(ctx context.Context, dbPath, mode string, immutable bool) error {
	params := url.Values{}
	params.Set("mode", mode)
	params.Set("_query_only", "ON")
	params.Set("_busy_timeout", "5000")
	if immutable {
		params.Set("immutable", "1")
	}
	roDSN := (&url.URL{Scheme: "file", Path: dbPath, RawQuery: params.Encode()}).String()

	ro, err := sql.Open("sqlite3", roDSN)
	if err != nil {
		return fmt.Errorf("%w: open read-only probe: %v", storage.ErrLegacyOrUnknownDatabase, err)
	}
	defer ro.Close()
	ro.SetMaxOpenConns(1)

	var appID int
	if err := ro.QueryRowContext(ctx, `PRAGMA application_id;`).Scan(&appID); err != nil {
		return fmt.Errorf("%w: unreadable or non-sqlite file: %v", storage.ErrLegacyOrUnknownDatabase, err)
	}
	if appID != SchemaApplicationID {
		return fmt.Errorf("%w: application_id=0x%x (expected 0x%x)", storage.ErrLegacyOrUnknownDatabase, appID, SchemaApplicationID)
	}

	var family string
	if err := ro.QueryRowContext(ctx, `SELECT value FROM host_schema_meta WHERE key = 'schema_family'`).Scan(&family); err != nil {
		return fmt.Errorf("%w: missing host_schema_meta schema_family", storage.ErrLegacyOrUnknownDatabase)
	}
	if family != SchemaFamilyValue {
		return fmt.Errorf("%w: schema_family=%q", storage.ErrLegacyOrUnknownDatabase, family)
	}

	var migCount int
	if err := ro.QueryRowContext(ctx, `SELECT COUNT(*) FROM host_schema_migrations`).Scan(&migCount); err != nil {
		return fmt.Errorf("%w: missing host_schema_migrations table", storage.ErrLegacyOrUnknownDatabase)
	}
	if migCount < 1 {
		return fmt.Errorf("%w: host_schema_migrations has no applied migrations", storage.ErrLegacyOrUnknownDatabase)
	}
	return nil
}

func ensureOwnershipMarker(ctx context.Context, writer *sql.DB) error {
	if _, err := writer.ExecContext(ctx, fmt.Sprintf("PRAGMA application_id = %d;", SchemaApplicationID)); err != nil {
		return fmt.Errorf("sqlite: set application_id: %w", err)
	}
	if _, err := writer.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS host_schema_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
	`); err != nil {
		return fmt.Errorf("sqlite: create host_schema_meta: %w", err)
	}
	if _, err := writer.ExecContext(ctx, `
		INSERT INTO host_schema_meta (key, value) VALUES ('schema_family', ?)
		ON CONFLICT(key) DO NOTHING
	`, SchemaFamilyValue); err != nil {
		return fmt.Errorf("sqlite: write schema_family marker: %w", err)
	}
	var family string
	if err := writer.QueryRowContext(ctx, `SELECT value FROM host_schema_meta WHERE key = 'schema_family'`).Scan(&family); err != nil {
		return fmt.Errorf("sqlite: verify schema_family marker: %w", err)
	}
	if family != SchemaFamilyValue {
		return fmt.Errorf("%w: unexpected schema_family=%q", storage.ErrLegacyOrUnknownDatabase, family)
	}
	return nil
}

func buildDSN(dbPath string, readOnly bool) string {
	params := url.Values{}
	params.Set("_busy_timeout", "5000")
	params.Set("_journal_mode", "WAL")
	params.Set("_foreign_keys", "ON")
	if readOnly {
		params.Set("_query_only", "ON")
	} else {
		params.Set("_txlock", "immediate")
		params.Set("_synchronous", "NORMAL")
	}
	u := url.URL{
		Scheme:   "file",
		Path:     dbPath,
		RawQuery: params.Encode(),
	}
	return u.String()
}

func configureWriterPragmas(ctx context.Context, writer *sql.DB) error {
	pragmas := []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA foreign_keys = ON;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA synchronous = NORMAL;",
		// What is erased (a forgotten memory claim) leaves the file too, not only the row.
		"PRAGMA secure_delete = ON;",
	}
	for _, stmt := range pragmas {
		if _, err := writer.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("sqlite: execute %q: %w", stmt, err)
		}
	}
	return nil
}

func runSelfTest(ctx context.Context, writer *sql.DB) error {
	var journalMode string
	if err := writer.QueryRowContext(ctx, "PRAGMA journal_mode;").Scan(&journalMode); err != nil {
		return fmt.Errorf("sqlite self-test: read journal_mode: %w", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		return fmt.Errorf("sqlite self-test: expected WAL journal_mode, got %q", journalMode)
	}

	var fk int
	if err := writer.QueryRowContext(ctx, "PRAGMA foreign_keys;").Scan(&fk); err != nil {
		return fmt.Errorf("sqlite self-test: read foreign_keys: %w", err)
	}
	if fk != 1 {
		return fmt.Errorf("sqlite self-test: expected foreign_keys=1, got %d", fk)
	}

	_, err := writer.ExecContext(ctx, `
		CREATE VIRTUAL TABLE temp._gian_fts5_selftest USING fts5(
			document_id UNINDEXED,
			normalized,
			tokenize = 'trigram'
		);
	`)
	if err != nil {
		return fmt.Errorf("sqlite self-test: FTS5 trigram tokenizer unavailable (rebuild with -tags sqlite_fts5): %w", err)
	}
	if _, err := writer.ExecContext(ctx, `DROP TABLE temp._gian_fts5_selftest;`); err != nil {
		return fmt.Errorf("sqlite self-test: cleanup temp fts5 table: %w", err)
	}
	return nil
}

func verifyReaderPool(ctx context.Context, reader *sql.DB) error {
	var queryOnly int
	if err := reader.QueryRowContext(ctx, "PRAGMA query_only;").Scan(&queryOnly); err != nil {
		return fmt.Errorf("sqlite reader pool: verify query_only: %w", err)
	}
	if queryOnly != 1 {
		return fmt.Errorf("sqlite reader pool: expected query_only=1, got %d", queryOnly)
	}
	return nil
}

func runMigrations(ctx context.Context, writer *sql.DB, logWriter io.Writer, source fs.FS) error {
	_, err := writer.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS host_schema_migrations (
			filename TEXT PRIMARY KEY,
			applied_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
	`)
	if err != nil {
		return fmt.Errorf("sqlite migrations: create table: %w", err)
	}

	applied := map[string]bool{}
	rows, err := writer.QueryContext(ctx, `SELECT filename FROM host_schema_migrations`)
	if err != nil {
		return fmt.Errorf("sqlite migrations: list applied: %w", err)
	}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			_ = rows.Close()
			return fmt.Errorf("sqlite migrations: scan filename: %w", err)
		}
		applied[name] = true
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return fmt.Errorf("sqlite migrations: iterate applied: %w", err)
	}
	if err := rows.Close(); err != nil {
		return fmt.Errorf("sqlite migrations: close applied rows: %w", err)
	}

	entries, err := fs.ReadDir(source, "migrations")
	if err != nil {
		return fmt.Errorf("sqlite migrations: read embedded dir: %w", err)
	}
	var files []string
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".sql") {
			files = append(files, entry.Name())
		}
	}
	sort.Strings(files)

	for _, name := range files {
		if applied[name] {
			continue
		}
		raw, err := fs.ReadFile(source, "migrations/"+name)
		if err != nil {
			return fmt.Errorf("sqlite migrations: read %s: %w", name, err)
		}
		tx, err := writer.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("sqlite migrations: begin %s: %w", name, err)
		}
		if name == "0002_inbox_and_search_upgrade.sql" ||
			name == "0003_inbox_repair.sql" ||
			name == "0004_inbox_closed_terminal_repair.sql" {
			if err := repairAndUpgradeInboxItems(ctx, tx); err != nil {
				_ = tx.Rollback()
				return fmt.Errorf("sqlite migrations: apply %s inbox upgrade: %w", name, err)
			}
		}
		if name == "0013_connector_status.sql" {
			// Keep the existing names and inbound descriptions in place.
			for _, col := range []struct{ table, name, definition string }{
				{"pa_connectors", "icon", "TEXT NOT NULL DEFAULT ''"},
				{"pa_connectors", "last_seen", "TEXT"},
				{"pa_connectors", "last_heartbeat_at", "TEXT"},
				{"mcp_servers", "description", "TEXT NOT NULL DEFAULT ''"},
				{"mcp_servers", "icon", "TEXT NOT NULL DEFAULT ''"},
			} {
				if err := ensureIdempotentColumn(ctx, tx, col.table, col.name, col.definition); err != nil {
					_ = tx.Rollback()
					return err
				}
			}
		}
		if name == "0014_connector_refusals.sql" {
			// Whether the bot was told about the event: 0 for one that is only listed.
			if err := ensureIdempotentColumn(ctx, tx, "pa_connector_recent", "told", "INTEGER"); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, string(raw)); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("sqlite migrations: apply %s: %w", name, err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO host_schema_migrations (filename) VALUES (?)`, name); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("sqlite migrations: record %s: %w", name, err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("sqlite migrations: commit %s: %w", name, err)
		}
		_, _ = fmt.Fprintf(logWriter, "[gian] applied migration %s\n", name)
	}
	// P2-01 + P2-02: Idempotent guarded column upgrades for both fresh and upgraded Round 3 DBs.
	for _, ext := range []struct {
		table   string
		column  string
		colType string
	}{
		{"tasks", "pinned_at", "TEXT"},
		{"sidechat_anchors", "parent_session_id", "TEXT NOT NULL DEFAULT ''"},
		{"sidechat_anchors", "ordinal", "INTEGER NOT NULL DEFAULT 1"},
		{"proxy_interaction_responses", "answers_json", "TEXT NOT NULL DEFAULT '{}'"},
		{"proxy_interaction_responses", "occurrence_key", "TEXT NOT NULL DEFAULT ''"},
		{"pa_bots", "workspace_id", "TEXT"},
		{"pa_bots", "home_workspace_id", "TEXT"},
		{"agents", "launch_json", "TEXT"},
		{"mcp_servers", "stdio_json", "TEXT NOT NULL DEFAULT '{}'"},
		{"trace_events", "bot_id", "TEXT"},
		{"trace_events", "param_keys", "TEXT"},
		{"trace_events", "ok", "INTEGER"},
		{"trace_events", "error_code", "TEXT"},
		{"trace_events", "latency_ms", "INTEGER"},
		{"turns", "trigger_kind", "TEXT"},
		{"turns", "trigger_msg_id", "TEXT"},
		{"turns", "first_reply_at", "TEXT"},
		{"turns", "router_lane", "TEXT"},
		{"turns", "context_tokens_in", "INTEGER NOT NULL DEFAULT 0"},
		{"turns", "output_tokens", "INTEGER NOT NULL DEFAULT 0"},
		{"turns", "compacted_before_turn", "INTEGER NOT NULL DEFAULT 0"},
		{"turns", "memory_injected_bytes", "INTEGER NOT NULL DEFAULT 0"},
		{"turns", "memory_reads", "INTEGER NOT NULL DEFAULT 0"},
		{"turns", "memory_search_hits", "INTEGER NOT NULL DEFAULT 0"},
	} {
		if err := ensureIdempotentColumn(ctx, writer, ext.table, ext.column, ext.colType); err != nil {
			return err
		}
	}
	// P2-01 (Round 5): Deterministically backfill legacy sidechat_anchors parent_session_id and distinct ordinals.
	if err := backfillLegacySidechatAnchors(ctx, writer); err != nil {
		return err
	}
	return nil
}

// backfillLegacySidechatAnchors repairs upgraded Round 3 databases where sidechat_anchors rows
// were backfilled with default parent_session_id=” and ordinal=1. It populates parent_session_id
// from sidechat_transients and assigns deterministic, non-colliding 1..N ordinals per parent.
// Idempotent across restarts: once all rows have valid parent_session_id and distinct ordinals >= 1,
// existing ordinals are preserved untouched.
func backfillLegacySidechatAnchors(ctx context.Context, writer *sql.DB) error {
	tx, err := writer.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("sqlite migrations: begin sidechat backfill: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 1. Backfill missing parent_session_id from sidechat_transients.
	if _, err := tx.ExecContext(ctx, `
		UPDATE sidechat_anchors
		SET parent_session_id = (
			SELECT st.parent_session_id
			FROM sidechat_transients st
			WHERE st.id = sidechat_anchors.sidechat_id
		)
		WHERE parent_session_id = ''
		  AND EXISTS (
			SELECT 1 FROM sidechat_transients st
			WHERE st.id = sidechat_anchors.sidechat_id
			  AND st.parent_session_id <> ''
		  )
	`); err != nil {
		return fmt.Errorf("sqlite migrations: backfill sidechat parent_session_id: %w", err)
	}

	// 2. Find any parent_session_id whose anchors have duplicate or non-positive ordinals.
	parentRows, err := tx.QueryContext(ctx, `
		SELECT parent_session_id
		FROM sidechat_anchors
		WHERE parent_session_id <> ''
		GROUP BY parent_session_id
		HAVING COUNT(*) <> COUNT(DISTINCT ordinal) OR MIN(ordinal) < 1
		ORDER BY parent_session_id ASC
	`)
	if err != nil {
		return fmt.Errorf("sqlite migrations: inspect sidechat ordinals: %w", err)
	}
	var parents []string
	for parentRows.Next() {
		var p string
		if err := parentRows.Scan(&p); err != nil {
			_ = parentRows.Close()
			return err
		}
		parents = append(parents, p)
	}
	if err := parentRows.Close(); err != nil {
		return err
	}

	// 3. Reassign deterministic sequential ordinals (1, 2, ...) ordered stably by created_at, sidechat_id.
	for _, parentID := range parents {
		scRows, err := tx.QueryContext(ctx, `
			SELECT sa.sidechat_id
			FROM sidechat_anchors sa
			LEFT JOIN sidechat_transients st ON st.id = sa.sidechat_id
			WHERE sa.parent_session_id = ?
			ORDER BY COALESCE(st.created_at, '') ASC, sa.sidechat_id ASC
		`, parentID)
		if err != nil {
			return fmt.Errorf("sqlite migrations: list sidechats for parent %s: %w", parentID, err)
		}
		var scIDs []string
		for scRows.Next() {
			var id string
			if err := scRows.Scan(&id); err != nil {
				_ = scRows.Close()
				return err
			}
			scIDs = append(scIDs, id)
		}
		if err := scRows.Close(); err != nil {
			return err
		}
		for idx, scID := range scIDs {
			if _, err := tx.ExecContext(ctx, `
				UPDATE sidechat_anchors SET ordinal = ? WHERE sidechat_id = ?
			`, idx+1, scID); err != nil {
				return fmt.Errorf("sqlite migrations: update sidechat ordinal for %s: %w", scID, err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("sqlite migrations: commit sidechat backfill: %w", err)
	}
	return nil
}

// ensureIdempotentColumn checks PRAGMA table_info before running ALTER TABLE ADD COLUMN
// so migrations remain safely re-applicable without duplicate-column failures (P2-01).
func ensureIdempotentColumn(ctx context.Context, writer interface {
	connQuerier
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, table, column, colType string) error {
	rows, err := writer.QueryContext(ctx, fmt.Sprintf(`PRAGMA table_info(%s)`, table))
	if err != nil {
		return fmt.Errorf("sqlite migrations: inspect %s columns: %w", table, err)
	}
	var exists bool
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt sql.NullString
		if scanErr := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); scanErr != nil {
			_ = rows.Close()
			return scanErr
		}
		if name == column {
			exists = true
		}
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if exists {
		return nil
	}
	if _, err := writer.ExecContext(ctx, fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s %s`, table, column, colType)); err != nil {
		return fmt.Errorf("sqlite migrations: add %s.%s: %w", table, column, err)
	}
	return nil
}

func (db *DB) withWriteTx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	db.writeMu.Lock()
	defer db.writeMu.Unlock()

	tx, err := db.writer.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// ReadSnapshot reads config, workspaces, active sessions, agent count, and pending
// inbox items inside a single consistent read-only transaction (P1-3, P1-20).
func (db *DB) ReadSnapshot(ctx context.Context, inboxLimit int) (storage.ConsistentSnapshot, error) {
	tx, err := db.reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return storage.ConsistentSnapshot{}, err
	}
	defer func() { _ = tx.Rollback() }()

	cfg, err := db.settings.loadFrom(ctx, tx)
	if err != nil {
		return storage.ConsistentSnapshot{}, err
	}
	workspaces, err := listWorkspacesFrom(ctx, tx)
	if err != nil {
		return storage.ConsistentSnapshot{}, err
	}
	sessions, err := listSessionsFrom(ctx, tx, storage.SessionArchiveActive)
	if err != nil {
		return storage.ConsistentSnapshot{}, err
	}
	var agentCount int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents`).Scan(&agentCount); err != nil {
		return storage.ConsistentSnapshot{}, err
	}
	inboxSnap, err := readInboxSnapshotFrom(ctx, tx, inboxLimit)
	if err != nil {
		return storage.ConsistentSnapshot{}, err
	}

	return storage.ConsistentSnapshot{
		Config:     cfg,
		Workspaces: workspaces,
		Sessions:   sessions,
		AgentCount: agentCount,
		Inbox:      inboxSnap,
	}, nil
}

// MessagesBadgeCount computes the exact shared Messages Dock badge count
// matching packages/shared/src/messages-badge.ts inside one consistent read tx (P2-4).
func (db *DB) MessagesBadgeCount(ctx context.Context) (int, error) {
	tx, err := db.reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return 0, fmt.Errorf("sqlite: begin badge read tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	sessRows, err := tx.QueryContext(ctx, `
		SELECT id, archived, session_type, status, unread, quiet_for_owner, created_by_actor_kind
		FROM sessions
	`)
	if err != nil {
		return 0, err
	}
	var sessions []storage.BadgeSession
	for sessRows.Next() {
		var (
			s       storage.BadgeSession
			quiet   sql.NullInt64
			creator sql.NullString
		)
		if err := sessRows.Scan(&s.ID, &s.Archived, &s.Type, &s.Status, &s.Unread, &quiet, &creator); err != nil {
			_ = sessRows.Close()
			return 0, err
		}
		// P2-4: Preserve explicit false (0) vs true (1) vs SQL NULL so explicit
		// quiet_for_owner=false never falls back to created_by_actor_kind.
		if quiet.Valid {
			q := quiet.Int64 != 0
			s.QuietForOwner = &q
		}
		if creator.Valid {
			v := creator.String
			s.CreatedByActorKind = &v
		}
		sessions = append(sessions, s)
	}
	if err := sessRows.Close(); err != nil {
		return 0, err
	}
	if err := sessRows.Err(); err != nil {
		return 0, err
	}

	botRows, err := tx.QueryContext(ctx, `
		SELECT b.session_id, b.paused,
			(SELECT COUNT(1) FROM pa_asks ak WHERE ak.bot_id = b.id AND `+storage.OpenAskSQL+`)
			+ (SELECT COUNT(1) FROM proxy_interactions i WHERE `+storage.OwnerApprovalSQL+`)
		FROM pa_bots b
		WHERE b.deleted_at IS NULL
	`)
	if err != nil {
		return 0, err
	}
	var bots []storage.BadgeBot
	for botRows.Next() {
		var (
			sessID   sql.NullString
			paused   int
			openAsks int
		)
		if err := botRows.Scan(&sessID, &paused, &openAsks); err != nil {
			_ = botRows.Close()
			return 0, err
		}
		if sessID.Valid && sessID.String != "" {
			bots = append(bots, storage.BadgeBot{
				SessionID: sessID.String,
				Paused:    paused != 0,
				OpenAsks:  openAsks,
			})
		}
	}
	if err := botRows.Close(); err != nil {
		return 0, err
	}
	if err := botRows.Err(); err != nil {
		return 0, err
	}

	var conversations []storage.BadgeConversation
	if count := db.conversations.Load(); count != nil {
		conversations = (*count)(ctx)
	}
	return storage.ComputeMessagesBadgeCount(sessions, bots, conversations...), nil
}

// CountConversations names what says which messages in the IM are unread, for MessagesBadgeCount.
func (db *DB) CountConversations(count func(context.Context) []storage.BadgeConversation) {
	db.conversations.Store(&count)
}

// UnreadSessions lists the sessions a notification can be about.
func (db *DB) UnreadSessions(ctx context.Context) (map[string]bool, error) {
	rows, err := db.reader.QueryContext(ctx, `SELECT id FROM sessions WHERE unread = 1 AND archived = 0`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	ids := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids[id] = true
	}
	return ids, rows.Err()
}

func (db *DB) Settings() storage.SettingsRepo    { return db.settings }
func (db *DB) Workspaces() storage.WorkspaceRepo { return db.workspaces }
func (db *DB) Agents() storage.AgentRepo         { return db.agents }
func (db *DB) Sessions() storage.SessionRepo     { return db.sessions }
func (db *DB) Inbox() storage.InboxRepo          { return db.inbox }
func (db *DB) Search() storage.SearchRepo        { return db.search }

type connQuerier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func inspectConnMainDB(ctx context.Context, q connQuerier, role string) (string, error) {
	rows, err := q.QueryContext(ctx, `PRAGMA database_list;`)
	if err != nil {
		return "", fmt.Errorf("sqlite: inspect %s database_list: %w", role, err)
	}
	defer rows.Close()

	mainCount := 0
	mainPath := ""
	for rows.Next() {
		var seq int
		var name, file string
		if err := rows.Scan(&seq, &name, &file); err != nil {
			return "", fmt.Errorf("sqlite: scan %s database_list: %w", role, err)
		}
		if name == "main" {
			mainCount++
			// Preserve exact filesystem path bytes (NEVER TrimSpace, R8-01).
			mainPath = file
			continue
		}
		if name == "temp" {
			continue
		}
		return "", fmt.Errorf("sqlite: %s handle has unexpected attached database %q", role, name)
	}
	if err := rows.Err(); err != nil {
		return "", fmt.Errorf("sqlite: iterate %s database_list: %w", role, err)
	}
	if mainCount != 1 {
		return "", fmt.Errorf("sqlite: %s database_list reported %d main entries (expected 1)", role, mainCount)
	}
	return mainPath, nil
}

type poolInspectLock struct {
	mu   chan struct{}
	refs int
}

var (
	poolInspectLocksMu sync.Mutex
	poolInspectLocks   = make(map[*sql.DB]*poolInspectLock)
)

// WithPoolInspectLocks acquires per-*sql.DB serialization locks for ALL non-nil pools in a
// single deterministic global order (deduplicated and sorted by pointer identity) so crossed
// wrappers like (writer=A, reader=B) and (writer=B, reader=A) NEVER AB-BA deadlock (R10-02, R11-03).
// Checks ctx.Err() both BEFORE entering select and IMMEDIATELY AFTER each lock acquisition so
// an already-cancelled context NEVER executes fn (R11-05), and cleans up entries at refcount 0.
func WithPoolInspectLocks(ctx context.Context, pools []*sql.DB, fn func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	unique := make([]*sql.DB, 0, len(pools))
	seen := make(map[*sql.DB]bool, len(pools))
	for _, p := range pools {
		if p != nil && !seen[p] {
			seen[p] = true
			unique = append(unique, p)
		}
	}
	if len(unique) == 0 {
		return fn()
	}
	sort.Slice(unique, func(i, j int) bool {
		return reflect.ValueOf(unique[i]).Pointer() < reflect.ValueOf(unique[j]).Pointer()
	})

	entries := make([]*poolInspectLock, len(unique))
	poolInspectLocksMu.Lock()
	for i, p := range unique {
		entry, ok := poolInspectLocks[p]
		if !ok {
			entry = &poolInspectLock{mu: make(chan struct{}, 1)}
			poolInspectLocks[p] = entry
		}
		entry.refs++
		entries[i] = entry
	}
	poolInspectLocksMu.Unlock()

	defer func() {
		poolInspectLocksMu.Lock()
		for i, p := range unique {
			entries[i].refs--
			if entries[i].refs == 0 {
				delete(poolInspectLocks, p)
			}
		}
		poolInspectLocksMu.Unlock()
	}()

	acquired := make([]chan struct{}, 0, len(entries))
	releaseAcquired := func() {
		for i := len(acquired) - 1; i >= 0; i-- {
			<-acquired[i]
		}
		acquired = acquired[:0]
	}
	defer releaseAcquired()

	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case entry.mu <- struct{}{}:
			acquired = append(acquired, entry.mu)
			if err := ctx.Err(); err != nil {
				return err
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return fn()
}

// WithPoolInspectLock serializes multi-connection pool inspection for a single *sql.DB instance
// (respecting ctx cancellation deterministically and cleaning up unused entries, R10-02, R11-05).
func WithPoolInspectLock(ctx context.Context, pool *sql.DB, fn func() error) error {
	return WithPoolInspectLocks(ctx, []*sql.DB{pool}, fn)
}

func inspectPoolMainDBUnlocked(ctx context.Context, handle *sql.DB, role string) (string, error) {
	stats := handle.Stats()
	count := stats.Idle
	if count < 1 {
		count = 1
	}
	if stats.MaxOpenConnections > 0 {
		avail := stats.MaxOpenConnections - stats.InUse
		if avail > 0 && count > avail {
			count = avail
		}
	}
	conns := make([]*sql.Conn, 0, count)
	defer func() {
		for _, c := range conns {
			_ = c.Close()
		}
	}()

	var firstPath string
	for i := 0; i < count; i++ {
		c, err := handle.Conn(ctx)
		if err != nil {
			return "", fmt.Errorf("sqlite: acquire %s conn[%d]: %w", role, i, err)
		}
		conns = append(conns, c)
		p, err := inspectConnMainDB(ctx, c, role)
		if err != nil {
			return "", err
		}
		if i == 0 {
			firstPath = p
		} else if p != firstPath {
			return "", fmt.Errorf("sqlite: %s pool connections disagree on main database (%q vs %q)", role, firstPath, p)
		}
	}
	// R9-03: A private SQLite in-memory database (file == "") MUST be restricted to
	// MaxOpenConns(1) so distinct connections in the pool cannot see separate empty DBs!
	postStats := handle.Stats()
	if firstPath == "" && (postStats.MaxOpenConnections != 1 || postStats.OpenConnections > 1) {
		return "", fmt.Errorf("sqlite: %s in-memory pool must enforce MaxOpenConns(1) (got max=%d open=%d)", role, postStats.MaxOpenConnections, postStats.OpenConnections)
	}
	return firstPath, nil
}

func sameMainDatabase(writer, reader *sql.DB, writerPath, readerPath string) (bool, error) {
	if writerPath == "" && readerPath == "" {
		// Distinct in-memory *sql.DB handles do not share the same database unless identical handle.
		return writer == reader, nil
	}
	if writerPath == "" || readerPath == "" {
		return false, nil
	}
	canonW, err := canonicalizeDBPath(writerPath)
	if err != nil {
		return false, fmt.Errorf("sqlite: canonicalize writer path: %w", err)
	}
	canonR, err := canonicalizeDBPath(readerPath)
	if err != nil {
		return false, fmt.Errorf("sqlite: canonicalize reader path: %w", err)
	}
	if canonW == canonR {
		return true, nil
	}
	if infoW, errW := os.Stat(canonW); errW == nil {
		if infoR, errR := os.Stat(canonR); errR == nil && os.SameFile(infoW, infoR) {
			return true, nil
		}
	}
	return false, nil
}

// NewFromHandles wraps already-opened writer and reader *sql.DB handles into a DB
// instance after strictly verifying that ALL pooled connections on BOTH handles have
// exactly one main database, zero unexpected attached databases, single-connection
// enforcement for in-memory handles, and exact writer==reader identity (R8-02, R8-03, R9-03).
func NewFromHandles(ctx context.Context, writer, reader *sql.DB, path string) (*DB, error) {
	if writer == nil {
		return nil, fmt.Errorf("sqlite: writer handle is required")
	}
	if reader == nil {
		reader = writer
	}
	var writerMain, readerMain string
	if err := WithPoolInspectLocks(ctx, []*sql.DB{writer, reader}, func() error {
		var err error
		writerMain, err = inspectPoolMainDBUnlocked(ctx, writer, "writer")
		if err != nil {
			return err
		}
		readerMain = writerMain
		if reader != writer {
			readerMain, err = inspectPoolMainDBUnlocked(ctx, reader, "reader")
			if err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	same, err := sameMainDatabase(writer, reader, writerMain, readerMain)
	if err != nil {
		return nil, err
	}
	if !same {
		return nil, fmt.Errorf("sqlite: reader and writer handles do not reference the same main database (%q vs %q)", writerMain, readerMain)
	}
	db := &DB{
		path:      path,
		writer:    writer,
		reader:    reader,
		logWriter: os.Stdout,
	}
	db.settings = &SettingsRepo{db: db}
	db.workspaces = &WorkspaceRepo{db: db}
	db.agents = &AgentRepo{db: db}
	db.sessions = &SessionRepo{db: db}
	db.search = &SearchRepo{db: db}
	return db, nil
}

// Writer returns the underlying serialized write pool for low-level diagnostics/tests.
func (db *DB) Writer() *sql.DB { return db.writer }

// Reader returns the underlying concurrent read pool for low-level diagnostics/tests.
func (db *DB) Reader() *sql.DB { return db.reader }

// Checkpoint flushes WAL frames back into the primary database file and inspects
// all three returned columns (busy, log, checkpointed). Non-zero busy or incomplete
// checkpointing returns an error so shutdown marks the drain partial.
func (db *DB) Checkpoint(ctx context.Context) error {
	db.writeMu.Lock()
	defer db.writeMu.Unlock()

	var busy, logFrames, checkpointed int
	if err := db.writer.QueryRowContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE);").Scan(&busy, &logFrames, &checkpointed); err != nil {
		return fmt.Errorf("sqlite checkpoint: %w", err)
	}
	if busy != 0 || (logFrames > 0 && checkpointed < logFrames) {
		return fmt.Errorf("sqlite checkpoint incomplete: busy=%d log=%d checkpointed=%d", busy, logFrames, checkpointed)
	}
	return nil
}

// Close closes the read pool and serialized writer connection.
func (db *DB) Close() error {
	var errs []error
	if db.reader != nil {
		if err := db.reader.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	if db.writer != nil {
		if err := db.writer.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
