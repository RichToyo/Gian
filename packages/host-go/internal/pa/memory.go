package pa

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/maphash"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"unicode/utf8"
)

const (
	DefaultMemoryChars    = 2048       // Default max_chars for pa.memory.read
	MaxMemoryReadChars    = 8192       // Hard cap max_chars for pa.memory.read
	PAMemoryFileMaxBytes  = 512 * 1024 // 512 KiB max readable memory file (P2-4)
	PAMemoryWriteMaxBytes = 100 * 1024 // 100 KB max single memory file write (P2-4)
	PAMemoryMaxFiles      = 256        // Hard cap for directory walks
)

// ValidateBotID enforces canonical lowercase alphanumeric/dash/underscore bot IDs
// so case-insensitive filesystems (macOS APFS) can never collide two bot IDs onto
// the same memory directory (P0-2).
func ValidateBotID(id string) error {
	if !isCanonicalBotID(id) {
		return fmt.Errorf("%w: bot_id %q must be canonical lowercase [a-z0-9][a-z0-9._-]{0,127}", ErrInvalidArgument, id)
	}
	return nil
}

func isCanonicalBotID(id string) bool {
	if id == "" || len(id) > 128 || id == "." || id == ".." {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isLower := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		isPunct := c == '-' || c == '_' || c == '.'
		if i == 0 && !(isLower || isDigit) {
			return false
		}
		if !(isLower || isDigit || isPunct) {
			return false
		}
	}
	if strings.Contains(id, "..") {
		return false
	}
	return true
}

// BotMemoryDir returns the canonical jailed memory directory for a bot:
// <dataDir>/bots/<botID>/memory
func BotMemoryDir(dataDir, botID string) (string, error) {
	if err := ValidateBotID(botID); err != nil {
		return "", err
	}
	if strings.TrimSpace(dataDir) == "" {
		return "", fmt.Errorf("%w: dataDir is required", ErrInvalidArgument)
	}
	return filepath.Join(dataDir, "bots", botID, "memory"), nil
}

// openMemoryRoot opens a kernel-confined os.Root handle rooted at
// <dataDir>/bots/<botID>/memory, verifying every path component from dataDir
// downward is a real directory (never a symlink) using descriptor-relative
// OpenRoot/Lstat/Mkdir calls so ancestor replacement races cannot escape (P0-2).
func openMemoryRoot(dataDir, botID string, createDirs bool) (*os.Root, string, error) {
	if err := ValidateBotID(botID); err != nil {
		return nil, "", err
	}
	if strings.TrimSpace(dataDir) == "" {
		return nil, "", fmt.Errorf("%w: dataDir is required", ErrInvalidArgument)
	}
	if createDirs {
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			return nil, "", err
		}
	}
	cur, err := os.OpenRoot(dataDir)
	if err != nil {
		return nil, "", err
	}

	segments := []string{"bots", botID, "memory"}
	for _, seg := range segments {
		info, lErr := cur.Lstat(seg)
		if lErr != nil {
			if os.IsNotExist(lErr) && createDirs {
				if mErr := cur.Mkdir(seg, 0o700); mErr != nil && !os.IsExist(mErr) {
					_ = cur.Close()
					return nil, "", mErr
				}
				info, lErr = cur.Lstat(seg)
				if lErr != nil {
					_ = cur.Close()
					return nil, "", lErr
				}
			} else {
				_ = cur.Close()
				if os.IsNotExist(lErr) {
					return nil, "", fmt.Errorf("%w: memory directory not initialized", ErrNotFound)
				}
				return nil, "", lErr
			}
		}
		if info.Mode()&os.ModeSymlink != 0 {
			_ = cur.Close()
			return nil, "", fmt.Errorf("%w: symlink rejected in memory root path (%s)", ErrPathOutsideJail, seg)
		}
		if !info.IsDir() {
			_ = cur.Close()
			return nil, "", fmt.Errorf("%w: non-directory in memory root path (%s)", ErrPathOutsideJail, seg)
		}
		next, oErr := cur.OpenRoot(seg)
		_ = cur.Close()
		if oErr != nil {
			return nil, "", fmt.Errorf("%w: cannot confine directory %s: %v", ErrPathOutsideJail, seg, oErr)
		}
		cur = next
	}

	return cur, filepath.Join(dataDir, "bots", botID, "memory"), nil
}

// Bound lock storage independently of bot churn. Key on the bot, not a file
// name: different spellings can name the same file on case-insensitive disks.
var memoryLockSeed = maphash.MakeSeed()
var memoryLocks [64]memoryLock

type memoryLock struct {
	write       sync.Mutex
	journalSync sync.Mutex
}

func locksForBot(botID string) *memoryLock {
	return &memoryLocks[maphash.String(memoryLockSeed, botID)%uint64(len(memoryLocks))]
}

// EnsureMemoryDir creates the bot's memory directory tree safely via descriptor-rooted
// os.Root operations and seeds MEMORY.md if absent without following symlinks (P0-2).
func EnsureMemoryDir(dataDir, botID string) (string, error) {
	mu := &locksForBot(botID).write
	mu.Lock()
	defer mu.Unlock()

	memRoot, absDir, err := openMemoryRoot(dataDir, botID, true)
	if err != nil {
		return "", err
	}
	defer func() { _ = memRoot.Close() }()

	if err := ensureMemoryLayout(memRoot); err != nil {
		return "", err
	}
	return absDir, nil
}

func ensureMemoryLayout(memRoot *os.Root) error {
	for _, sub := range []string{"journal", "notes"} {
		info, lErr := memRoot.Lstat(sub)
		if lErr != nil {
			if os.IsNotExist(lErr) {
				if err := memRoot.Mkdir(sub, 0o700); err != nil && !os.IsExist(err) {
					return err
				}
				info, lErr = memRoot.Lstat(sub)
				if lErr != nil {
					return lErr
				}
			} else {
				return lErr
			}
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("%w: invalid memory subdirectory %q", ErrPathOutsideJail, sub)
		}
	}

	info, err := memRoot.Lstat("MEMORY.md")
	if os.IsNotExist(err) {
		err = publishMemoryFile(memRoot, "MEMORY.md", "# Memory\n\n", true)
		if !os.IsExist(err) {
			return err
		}
		info, err = memRoot.Lstat("MEMORY.md")
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%w: MEMORY.md must be a regular file", ErrPathOutsideJail)
	}
	return nil
}

// normalizeMemoryRelPath validates and canonicalizes a relative memory file path.
func normalizeMemoryRelPath(relPath string) (string, error) {
	rel := strings.TrimSpace(relPath)
	if rel == "" || len(rel) > 1024 {
		return "", fmt.Errorf("%w: invalid memory path", ErrInvalidArgument)
	}
	if strings.ContainsRune(rel, '\x00') {
		return "", fmt.Errorf("%w: null byte in memory path", ErrPathOutsideJail)
	}
	if strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, `\`) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("%w: absolute paths are forbidden", ErrPathOutsideJail)
	}
	slash := strings.ReplaceAll(rel, `\`, "/")
	cleanRel := path.Clean(slash)
	if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, "../") || strings.HasPrefix(cleanRel, "/") {
		return "", fmt.Errorf("%w: path traversal rejected", ErrPathOutsideJail)
	}
	if !strings.HasSuffix(strings.ToLower(cleanRel), ".md") {
		return "", fmt.Errorf("%w: only Markdown (.md) files are allowed in bot memory", ErrInvalidArgument)
	}
	for _, seg := range strings.Split(cleanRel, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: invalid path segment %q", ErrPathOutsideJail, seg)
		}
	}
	return cleanRel, nil
}

// openParentRoot walks directory segments strictly inside memRoot via OpenRoot/Lstat,
// rejecting any symlink component and returning a confined *os.Root for the file's
// parent directory plus the validated base filename (P0-2).
func openParentRoot(memRoot *os.Root, cleanRel string, createDirs bool) (*os.Root, string, error) {
	parts := strings.Split(cleanRel, "/")
	baseName := parts[len(parts)-1]
	dirParts := parts[:len(parts)-1]

	cur, err := memRoot.OpenRoot(".")
	if err != nil {
		return nil, "", err
	}
	for _, seg := range dirParts {
		info, lErr := cur.Lstat(seg)
		if lErr != nil {
			if os.IsNotExist(lErr) && createDirs {
				if mErr := cur.Mkdir(seg, 0o700); mErr != nil && !os.IsExist(mErr) {
					_ = cur.Close()
					return nil, "", mErr
				}
				info, lErr = cur.Lstat(seg)
				if lErr != nil {
					_ = cur.Close()
					return nil, "", lErr
				}
			} else {
				_ = cur.Close()
				if os.IsNotExist(lErr) {
					return nil, "", ErrNotFound
				}
				return nil, "", lErr
			}
		}
		if info.Mode()&os.ModeSymlink != 0 {
			_ = cur.Close()
			return nil, "", fmt.Errorf("%w: symlink rejected in path (%s)", ErrPathOutsideJail, seg)
		}
		if !info.IsDir() {
			_ = cur.Close()
			return nil, "", fmt.Errorf("%w: non-directory in path (%s)", ErrPathOutsideJail, seg)
		}
		next, oErr := cur.OpenRoot(seg)
		_ = cur.Close()
		if oErr != nil {
			return nil, "", fmt.Errorf("%w: cannot open subdirectory %s: %v", ErrPathOutsideJail, seg, oErr)
		}
		cur = next
	}
	return cur, baseName, nil
}

// readRootRegularFileBounded opens a regular file strictly inside parentRoot
// rejecting non-regular files (including FIFOs and symlinks) BEFORE open via Lstat,
// opening with O_NOFOLLOW|O_NONBLOCK so a TOCTOU swap to a FIFO never blocks, and
// re-verifying Fstat regular file & size bounds on the opened descriptor (P0-2, Add-P1-1, P2-4).
func readRootRegularFileBounded(parentRoot *os.Root, baseName string, maxBytes int64) ([]byte, error) {
	return readRootRegularFile(parentRoot, baseName, maxBytes, false)
}

func readRootRegularFile(parentRoot *os.Root, baseName string, maxBytes int64, allowTail bool) ([]byte, error) {
	info, err := parentRoot.Lstat(baseName)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: symlinks are forbidden in memory", ErrPathOutsideJail)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: memory target must be a regular file", ErrPathOutsideJail)
	}

	f, err := parentRoot.OpenFile(baseName, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrNotFound
		}
		if errors.Is(err, syscall.ELOOP) {
			return nil, fmt.Errorf("%w: symlink rejected", ErrPathOutsideJail)
		}
		return nil, err
	}
	defer func() { _ = f.Close() }()

	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: memory target must be a regular file", ErrPathOutsideJail)
	}
	if fi.Size() > maxBytes {
		if !allowTail {
			return nil, fmt.Errorf("%w: memory file exceeds %d bytes limit", ErrInvalidArgument, maxBytes)
		}
		// A journal can grow beyond the whole-file read limit. Read only
		// the suffix at the observed size, dropping a partial leading rune.
		raw := make([]byte, maxBytes)
		if _, err := f.ReadAt(raw, fi.Size()-maxBytes); err != nil {
			return nil, err
		}
		for i := 0; i < utf8.UTFMax-1 && len(raw) > 0 && !utf8.RuneStart(raw[0]); i++ {
			raw = raw[1:]
		}
		return raw, nil
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, fmt.Errorf("%w: memory file exceeds %d bytes limit", ErrInvalidArgument, maxBytes)
	}
	return raw, nil
}

// ListMemoryTree walks the bot's jailed memory directory strictly through os.Root
// descriptors, returning sorted relative Markdown paths while rejecting symlinks (P0-2).
func ListMemoryTree(dataDir, botID string) ([]MemoryTreeEntry, error) {
	memRoot, _, err := openMemoryRoot(dataDir, botID, false)
	if err != nil {
		if errors.Is(err, ErrNotFound) || os.IsNotExist(err) {
			return []MemoryTreeEntry{}, nil
		}
		return nil, err
	}
	defer func() { _ = memRoot.Close() }()

	entries := []MemoryTreeEntry{}
	var walk func(dirRoot *os.Root, relPrefix string) error
	walk = func(dirRoot *os.Root, relPrefix string) error {
		d, err := dirRoot.Open(".")
		if err != nil {
			return err
		}
		dirEntries, readErr := d.ReadDir(-1)
		_ = d.Close()
		if readErr != nil {
			return readErr
		}
		sort.Slice(dirEntries, func(i, j int) bool { return dirEntries[i].Name() < dirEntries[j].Name() })
		for _, de := range dirEntries {
			name := de.Name()
			if strings.HasPrefix(name, ".") {
				continue
			}
			info, lErr := dirRoot.Lstat(name)
			if lErr != nil {
				continue
			}
			if info.Mode()&os.ModeSymlink != 0 {
				continue
			}
			rel := name
			if relPrefix != "" {
				rel = relPrefix + "/" + name
			}
			if info.IsDir() {
				subRoot, oErr := dirRoot.OpenRoot(name)
				if oErr != nil {
					continue
				}
				wErr := walk(subRoot, rel)
				_ = subRoot.Close()
				if wErr != nil {
					return wErr
				}
				if len(entries) >= PAMemoryMaxFiles {
					return nil
				}
				continue
			}
			if !info.Mode().IsRegular() {
				continue
			}
			if !strings.HasSuffix(strings.ToLower(name), ".md") {
				continue
			}
			entries = append(entries, MemoryTreeEntry{
				Path:       rel,
				Name:       name,
				IsDir:      false,
				Size:       info.Size(),
				ModifiedAt: info.ModTime().UTC().UnixMilli(),
			})
			if len(entries) >= PAMemoryMaxFiles {
				return nil
			}
		}
		return nil
	}
	if err := walk(memRoot, ""); err != nil {
		return nil, err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	return entries, nil
}

// ReadMemory implements pa.memory.read with descriptor-rooted confinement (P0-2),
// regular-file bounded reads, newline-preserving pagination (P2-4), and strict
// out-of-range line/column cursor rejection (P2-2).
func ReadMemory(dataDir, botID, relPath string, line, column, maxChars int) (MemoryReadResult, error) {
	if line < 1 {
		return MemoryReadResult{}, fmt.Errorf("%w: line must be >= 1", ErrInvalidArgument)
	}
	if column < 0 {
		return MemoryReadResult{}, fmt.Errorf("%w: column must be >= 0", ErrInvalidArgument)
	}
	if maxChars <= 0 {
		maxChars = DefaultMemoryChars
	}
	if maxChars > MaxMemoryReadChars {
		return MemoryReadResult{}, fmt.Errorf("%w: max_chars must be 1..%d", ErrInvalidArgument, MaxMemoryReadChars)
	}

	cleanRel, err := normalizeMemoryRelPath(relPath)
	if err != nil {
		return MemoryReadResult{}, err
	}
	memRoot, _, err := openMemoryRoot(dataDir, botID, false)
	if err != nil {
		return MemoryReadResult{}, err
	}
	defer func() { _ = memRoot.Close() }()

	parentRoot, baseName, err := openParentRoot(memRoot, cleanRel, false)
	if err != nil {
		return MemoryReadResult{}, err
	}
	defer func() { _ = parentRoot.Close() }()

	raw, err := readRootRegularFileBounded(parentRoot, baseName, PAMemoryFileMaxBytes)
	if err != nil {
		return MemoryReadResult{}, err
	}
	if !utf8.Valid(raw) {
		return MemoryReadResult{}, fmt.Errorf("%w: memory file is not valid UTF-8", ErrInvalidArgument)
	}

	content := string(raw)
	segments := splitLinesPreserveNewline(content)
	// P2-2: Strictly reject out-of-range line numbers instead of returning empty success.
	if line > len(segments) {
		return MemoryReadResult{}, fmt.Errorf("%w: line %d is out of range (file has %d lines)", ErrInvalidArgument, line, len(segments))
	}

	firstLineRunes := []rune(segments[line-1])
	// P2-2: Strictly reject oversized column instead of silently clamping.
	if len(firstLineRunes) == 0 {
		if column > 0 {
			return MemoryReadResult{}, fmt.Errorf("%w: column %d is out of range for empty line %d", ErrInvalidArgument, column, line)
		}
	} else if column >= len(firstLineRunes) {
		return MemoryReadResult{}, fmt.Errorf("%w: column %d is out of range for line %d (length %d)", ErrInvalidArgument, column, line, len(firstLineRunes))
	}

	var b strings.Builder
	charsWritten := 0
	endLine := line

	for idx := line - 1; idx < len(segments); idx++ {
		segRunes := []rune(segments[idx])
		startCol := 0
		if idx == line-1 {
			startCol = column
		}
		currLine := idx + 1
		endLine = currLine

		for c := startCol; c < len(segRunes); c++ {
			if charsWritten >= maxChars {
				return MemoryReadResult{
					Path:      cleanRel,
					StartLine: line,
					EndLine:   endLine,
					Text:      b.String(),
					Next:      &MemoryCursor{Line: currLine, Column: c},
				}, nil
			}
			b.WriteRune(segRunes[c])
			charsWritten++
		}

		// If we filled maxChars right at the end of this line (including its '\n')
		// and another line follows, advance Next to the start of the next line.
		if charsWritten >= maxChars && idx < len(segments)-1 {
			return MemoryReadResult{
				Path:      cleanRel,
				StartLine: line,
				EndLine:   endLine,
				Text:      b.String(),
				Next:      &MemoryCursor{Line: currLine + 1, Column: 0},
			}, nil
		}
	}

	return MemoryReadResult{
		Path:      cleanRel,
		StartLine: line,
		EndLine:   endLine,
		Text:      b.String(),
		Next:      nil,
	}, nil
}

func splitLinesPreserveNewline(s string) []string {
	if s == "" {
		return []string{""}
	}
	var out []string
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			out = append(out, s[start:i+1])
			start = i + 1
		}
	}
	if start < len(s) {
		out = append(out, s[start:])
	}
	return out
}

// WriteMemory overwrites a jailed bot memory file.
func WriteMemory(dataDir, botID, relPath, content string) (string, error) {
	return WriteMemoryMode(dataDir, botID, relPath, content, "overwrite")
}

// WriteMemoryMode writes UTF-8 content strictly through descriptor-rooted os.Root
// operations, using an exclusive no-follow temporary file and root-relative rename.
func WriteMemoryMode(dataDir, botID, relPath, content, mode string) (string, error) {
	if mode != "overwrite" && mode != "append" {
		return "", fmt.Errorf("%w: memory write mode must be overwrite or append", ErrInvalidArgument)
	}
	if len(content) > PAMemoryWriteMaxBytes {
		return "", fmt.Errorf("%w: content exceeds %d bytes", ErrInvalidArgument, PAMemoryWriteMaxBytes)
	}
	if !utf8.ValidString(content) {
		return "", fmt.Errorf("%w: content must be valid UTF-8", ErrInvalidArgument)
	}
	cleanRel, err := normalizeMemoryRelPath(relPath)
	if err != nil {
		return "", err
	}

	// Rename alone cannot serialize the read-modify-write of an append.
	mu := &locksForBot(botID).write
	mu.Lock()
	defer mu.Unlock()
	memRoot, _, err := openMemoryRoot(dataDir, botID, true)
	if err != nil {
		return "", err
	}
	defer func() { _ = memRoot.Close() }()

	parentRoot, baseName, err := openParentRoot(memRoot, cleanRel, true)
	if err != nil {
		return "", err
	}
	defer func() { _ = parentRoot.Close() }()

	if info, lErr := parentRoot.Lstat(baseName); lErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return "", fmt.Errorf("%w: destination cannot be a symlink or non-regular file", ErrPathOutsideJail)
		}
		if mode == "append" {
			existing, rErr := readRootRegularFileBounded(parentRoot, baseName, PAMemoryWriteMaxBytes)
			if rErr != nil {
				return "", rErr
			}
			if len(existing)+len(content) > PAMemoryWriteMaxBytes {
				return "", fmt.Errorf("%w: resulting content exceeds %d bytes", ErrInvalidArgument, PAMemoryWriteMaxBytes)
			}
			content = string(existing) + content
		}
	} else if !os.IsNotExist(lErr) {
		return "", lErr
	}

	if err := publishMemoryFile(parentRoot, baseName, content, false); err != nil {
		return "", err
	}
	return cleanRel, nil
}

func publishMemoryFile(parentRoot *os.Root, baseName, content string, createOnly bool) error {
	var randBuf [12]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		return err
	}
	tmpName := ".gian-mem-" + hex.EncodeToString(randBuf[:]) + ".tmp"
	f, err := parentRoot.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return fmt.Errorf("pa memory: create exclusive temp file: %w", err)
	}
	defer func() {
		if tmpName != "" {
			_ = parentRoot.Remove(tmpName)
		}
	}()
	if _, err := f.WriteString(content); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if createOnly {
		// Publish a complete seed without replacing a concurrently created file.
		return parentRoot.Link(tmpName, baseName)
	}
	if err := parentRoot.Rename(tmpName, baseName); err != nil {
		return err
	}
	tmpName = ""
	return nil
}

// SearchMemory performs case-insensitive substring search across the bot's jailed
// memory files strictly through descriptor-rooted os.Root handles (P0-2).
func SearchMemory(dataDir, botID, query string, limit int) ([]SearchHit, bool, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return []SearchHit{}, true, nil
	}

	memRoot, _, err := openMemoryRoot(dataDir, botID, false)
	if err != nil {
		if errors.Is(err, ErrNotFound) || os.IsNotExist(err) {
			return []SearchHit{}, true, nil
		}
		return nil, false, err
	}
	defer func() { _ = memRoot.Close() }()

	files, err := ListMemoryTree(dataDir, botID)
	if err != nil {
		return nil, false, err
	}

	hits := []SearchHit{}
	complete := true
	for _, entry := range files {
		parentRoot, baseName, pErr := openParentRoot(memRoot, entry.Path, false)
		if pErr != nil {
			continue
		}
		raw, rErr := readRootRegularFileBounded(parentRoot, baseName, PAMemoryFileMaxBytes)
		_ = parentRoot.Close()
		if rErr != nil {
			continue
		}
		lines := strings.Split(string(raw), "\n")
		for idx, ln := range lines {
			if strings.Contains(strings.ToLower(ln), q) {
				if len(hits) >= limit {
					complete = false
					return hits, complete, nil
				}
				snippet := utf8Prefix(strings.TrimSpace(ln), 200)
				hits = append(hits, SearchHit{
					Source:  "memory",
					Path:    entry.Path,
					Line:    idx + 1,
					Snippet: snippet,
				})
			}
		}
	}
	return hits, complete, nil
}
