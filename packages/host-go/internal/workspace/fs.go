package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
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
	"unicode/utf8"

	"github.com/google/uuid"
)

const (
	// DefaultTextReadMaxBytes is the 1 MiB guard for UTF-8 text file reads & writes.
	DefaultTextReadMaxBytes int64 = 1 * 1024 * 1024
	// RawPreviewMaxBytes is the 20 MiB guard matching packages/host/src/workspace/preview-headers.ts.
	RawPreviewMaxBytes int64 = 20 * 1024 * 1024
	// DefaultMaxFlatFiles bounds the flat file picker listing (matches working-trees.ts MAX=20000).
	DefaultMaxFlatFiles = 20000
	// DefaultMaxSearchMatches bounds workspace-wide text search hits.
	DefaultMaxSearchMatches = 200
)

// Exact CSP literals matching packages/host/src/workspace/preview-headers.ts:33-60.
const (
	HTMLPreviewCSP = "sandbox allow-scripts; " +
		"default-src 'none'; " +
		"img-src 'self' data: blob:; " +
		"style-src 'unsafe-inline'; " +
		"script-src 'unsafe-inline'; " +
		"font-src 'self' data:; " +
		"connect-src 'none'; " +
		"media-src 'self' data: blob:; " +
		"object-src 'none'; " +
		"frame-src 'none'; " +
		"child-src 'none'; " +
		"frame-ancestors 'none'; " +
		"base-uri 'none'; " +
		"form-action 'none'"

	SVGPreviewCSP = "sandbox; " +
		"default-src 'none'; " +
		"img-src 'self' data: blob:; " +
		"style-src 'unsafe-inline'; " +
		"script-src 'none'; " +
		"object-src 'none'; " +
		"frame-ancestors 'none'; " +
		"base-uri 'none'; " +
		"form-action 'none'"
)

var previewMIMEMap = map[string]string{
	"html": "text/html; charset=utf-8",
	"htm":  "text/html; charset=utf-8",
	"pdf":  "application/pdf",
	"png":  "image/png",
	"jpg":  "image/jpeg",
	"jpeg": "image/jpeg",
	"gif":  "image/gif",
	"webp": "image/webp",
	"svg":  "image/svg+xml",
	"txt":  "text/plain; charset=utf-8",
	"json": "application/json",
	"css":  "text/css; charset=utf-8",
	"js":   "application/javascript",
}

// TreeEntry represents one directory or file entry returned by tree listing.
type TreeEntry struct {
	Name string `json:"name"`
	Type string `json:"type"` // "dir" | "file"
	Path string `json:"path"`
}

// FileContent is returned by bounded UTF-8 file reads.
type FileContent struct {
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	SHA256  string `json:"sha256,omitempty"`
	MtimeMs int64  `json:"mtime_ms,omitempty"`
	Content string `json:"content"`
}

// RawFile holds raw bytes and hardened preview headers for /raw serving.
type RawFile struct {
	Path        string
	Size        int64
	ContentType string
	Headers     map[string]string
	Data        []byte
}

// FileWriteResult describes the outcome of an atomic workspace file write,
// matching packages/host/src/web/routes/working-trees.ts:843.
type FileWriteResult struct {
	OK      bool   `json:"ok"`
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	SHA256  string `json:"sha256"`
	MtimeMs int64  `json:"mtime_ms"`
}

// FileMeta describes stat and git status metadata for a file within a workspace.
type FileMeta struct {
	Path           string `json:"path"`
	Exists         bool   `json:"exists"`
	IsDir          bool   `json:"is_dir"`
	Size           int64  `json:"size"`
	MtimeMs        int64  `json:"mtime_ms"`
	IsBinary       bool   `json:"is_binary"`
	Uncommitted    bool   `json:"uncommitted"`
	EditCountToday int    `json:"edit_count_today"`
	GitStatus      string `json:"git_status,omitempty"`
}

// ClaudeMDInfo describes the state of CLAUDE.md in a workspace.
type ClaudeMDInfo struct {
	Exists  bool    `json:"exists"`
	Path    string  `json:"path"`
	Content string  `json:"content,omitempty"`
	Lines   int     `json:"lines"`
	Mtime   *string `json:"mtime"`
}

// WorkspaceSearchOptions controls workspace-bounded file search.
type WorkspaceSearchOptions struct {
	CaseSensitive bool
	MaxMatches    int
	MaxFileBytes  int64
	IncludeHidden bool
}

// WorkspaceSearchMatch represents one line match inside a workspace file.
type WorkspaceSearchMatch struct {
	Path   string `json:"path"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
	Text   string `json:"text"`
}

// BuildRawPreviewHeaders reproduces packages/host/src/workspace/preview-headers.ts:115-134 verbatim.
func BuildRawPreviewHeaders(rel string, size int64) (contentType string, headers map[string]string) {
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(rel)), ".")
	contentType = previewMIMEMap[ext]
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	base := filepath.Base(filepath.ToSlash(rel))
	if base == "" || base == "." || base == "/" {
		base = "file"
	}
	headers = map[string]string{
		"Content-Type":           contentType,
		"Content-Length":         strconv.FormatInt(size, 10),
		"Content-Disposition":    buildContentDisposition(base),
		"Cache-Control":          "private, max-age=60",
		"Referrer-Policy":        "no-referrer",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options":        "DENY",
	}
	if strings.Contains(contentType, "html") {
		headers["Content-Security-Policy"] = HTMLPreviewCSP
	} else if contentType == "image/svg+xml" {
		headers["Content-Security-Policy"] = SVGPreviewCSP
	}
	return contentType, headers
}

func buildContentDisposition(name string) string {
	var ascii strings.Builder
	nonASCII := false
	for i := 0; i < len(name); i++ {
		b := name[i]
		if b == '"' || b == '\\' {
			continue
		}
		if b > 0x7f {
			nonASCII = true
			ascii.WriteByte('_')
			continue
		}
		if b < 0x20 || b == 0x7f {
			ascii.WriteByte('_')
			continue
		}
		ascii.WriteByte(b)
	}
	val := fmt.Sprintf(`inline; filename="%s"`, ascii.String())
	if nonASCII {
		val += "; filename*=UTF-8''" + encodeRFC5987(name)
	}
	return val
}

func encodeRFC5987(s string) string {
	escaped := url.PathEscape(s)
	replacer := strings.NewReplacer(
		"'", "%27",
		"(", "%28",
		")", "%29",
		"*", "%2A",
		"!", "%21",
	)
	return replacer.Replace(escaped)
}

// cleanRelativePath validates a caller-supplied relative path without accessing the filesystem.
func cleanRelativePath(relPath string) (string, error) {
	if strings.ContainsRune(relPath, '\x00') {
		return "", fmt.Errorf("%w: null byte in path", ErrPathEscape)
	}
	trimmed := strings.TrimSpace(relPath)
	if trimmed == "" || trimmed == "." {
		return ".", nil
	}
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) {
		return "", fmt.Errorf("%w: absolute path %q is forbidden", ErrPathEscape, relPath)
	}
	// Reject Windows-style backslash traversal as well.
	slashed := strings.ReplaceAll(trimmed, `\`, "/")
	cleaned := filepath.Clean(filepath.FromSlash(slashed))
	if cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) || filepath.IsAbs(cleaned) {
		return "", fmt.Errorf("%w: %q escapes workspace", ErrPathEscape, relPath)
	}
	return cleaned, nil
}

func hasGitPathSegment(p string) bool {
	for _, part := range strings.FieldsFunc(p, func(r rune) bool { return r == '/' || r == '\\' }) {
		if part == ".git" {
			return true
		}
	}
	return false
}

// ResolveWithin resolves relPath strictly inside workspaceRoot, following symlinks
// on both the root and the target (or the nearest existing ancestor if the target
// does not yet exist) so that neither ".." segments nor symlinks can escape the root.
func ResolveWithin(workspaceRoot, relPath string) (string, error) {
	if strings.TrimSpace(workspaceRoot) == "" {
		return "", fmt.Errorf("%w: workspace root is empty", ErrInvalid)
	}
	canonicalRoot, err := filepath.EvalSymlinks(workspaceRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("%w: workspace root does not exist", ErrNotFound)
		}
		return "", fmt.Errorf("resolve workspace root: %w", err)
	}
	canonicalRoot = filepath.Clean(canonicalRoot)

	cleaned, err := cleanRelativePath(relPath)
	if err != nil {
		return "", err
	}
	if cleaned == "." {
		return canonicalRoot, nil
	}

	joined := filepath.Join(canonicalRoot, cleaned)
	if !isWithinRoot(canonicalRoot, joined) {
		return "", fmt.Errorf("%w: %q escapes %q", ErrPathEscape, relPath, canonicalRoot)
	}

	resolved, err := evalSymlinksWithMissingTail(joined)
	if err != nil {
		return "", fmt.Errorf("resolve target path: %w", err)
	}
	if !isWithinRoot(canonicalRoot, resolved) {
		return "", fmt.Errorf("%w: symlink target %q escapes workspace", ErrPathEscape, relPath)
	}
	return resolved, nil
}

// ResolveLeafWithin resolves the parent directory strictly within workspaceRoot WITHOUT
// dereferencing the leaf path itself (used by Discard / Lstat so symlinks are never dereferenced).
func ResolveLeafWithin(workspaceRoot, relPath string) (canonicalRoot string, leafPath string, cleanRel string, err error) {
	if strings.TrimSpace(workspaceRoot) == "" {
		return "", "", "", fmt.Errorf("%w: workspace root is empty", ErrInvalid)
	}
	canonicalRoot, err = filepath.EvalSymlinks(workspaceRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", "", fmt.Errorf("%w: workspace root does not exist", ErrNotFound)
		}
		return "", "", "", err
	}
	canonicalRoot = filepath.Clean(canonicalRoot)

	cleaned, err := cleanRelativePath(relPath)
	if err != nil {
		return "", "", "", err
	}
	if cleaned == "." {
		return "", "", "", fmt.Errorf("%w: leaf path required", ErrInvalid)
	}
	parentRel := filepath.Dir(cleaned)
	resolvedParent, err := ResolveWithin(canonicalRoot, parentRel)
	if err != nil {
		return "", "", "", err
	}
	leafPath = filepath.Join(resolvedParent, filepath.Base(cleaned))
	if !isWithinRoot(canonicalRoot, leafPath) {
		return "", "", "", ErrPathEscape
	}
	return canonicalRoot, leafPath, filepath.ToSlash(cleaned), nil
}

// evalSymlinksWithMissingTail resolves symlinks for existing paths, or resolves
// the deepest existing ancestor and re-appends missing path components.
func evalSymlinksWithMissingTail(target string) (string, error) {
	if resolved, err := filepath.EvalSymlinks(target); err == nil {
		return filepath.Clean(resolved), nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	var tail []string
	cur := filepath.Clean(target)
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", os.ErrNotExist
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, filepath.Clean(resolved))
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
}

func isWithinRoot(canonicalRoot, candidate string) bool {
	rel, err := filepath.Rel(canonicalRoot, candidate)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return !filepath.IsAbs(rel)
}

func openCanonicalRoot(workspaceRoot string) (*os.Root, string, error) {
	if strings.TrimSpace(workspaceRoot) == "" {
		return nil, "", fmt.Errorf("%w: workspace root is empty", ErrInvalid)
	}
	canonicalRoot, err := filepath.EvalSymlinks(workspaceRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", ErrNotFound
		}
		return nil, "", err
	}
	canonicalRoot = filepath.Clean(canonicalRoot)
	root, err := os.OpenRoot(canonicalRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", ErrNotFound
		}
		return nil, "", err
	}
	return root, canonicalRoot, nil
}

func mapRootErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	if errors.Is(err, os.ErrPermission) {
		return ErrPermission
	}
	// os.Root reports escapes as PathError with "path escapes from parent" / ENOTCAPABLE / ELOOP.
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "escapes from parent") || strings.Contains(msg, "too many levels of symbolic links") {
		return ErrPathEscape
	}
	return err
}

// Do not wait for a writer when the path (possibly a symlink) is a FIFO.
// Callers check the type on the opened descriptor before reading.
func openForInspection(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}

// ListTree lists immediate children of relPath inside workspaceRoot using os.Root descriptor containment.
func ListTree(workspaceRoot, relPath string, includeHidden bool) ([]TreeEntry, error) {
	root, canonicalRoot, err := openCanonicalRoot(workspaceRoot)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	cleaned, err := cleanRelativePath(relPath)
	if err != nil {
		return nil, err
	}
	f, err := openForInspection(root, cleaned)
	if err != nil {
		return nil, mapRootErr(err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, mapRootErr(err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%w: target is not a directory", ErrInvalid)
	}

	dirEntries, err := f.ReadDir(-1)
	if err != nil {
		return nil, err
	}

	cleanPrefix := strings.Trim(filepath.ToSlash(strings.TrimSpace(relPath)), "/")
	if cleanPrefix == "." {
		cleanPrefix = ""
	}

	out := make([]TreeEntry, 0, len(dirEntries))
	for _, entry := range dirEntries {
		name := entry.Name()
		if name == ".git" || name == "node_modules" {
			continue
		}
		if !includeHidden && strings.HasPrefix(name, ".") {
			continue
		}
		childRel := name
		if cleaned != "." {
			childRel = filepath.Join(cleaned, name)
		}
		// Stat via root enforces containment and skips broken/escaping symlinks.
		st, err := root.Stat(childRel)
		if err != nil {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if resolved, err := filepath.EvalSymlinks(filepath.Join(canonicalRoot, childRel)); err != nil || !isWithinRoot(canonicalRoot, resolved) {
				continue
			}
		}
		if !st.IsDir() && !st.Mode().IsRegular() {
			continue
		}
		entryType := "file"
		if st.IsDir() {
			entryType = "dir"
		}
		entrySlash := name
		if cleanPrefix != "" {
			entrySlash = cleanPrefix + "/" + name
		}
		out = append(out, TreeEntry{
			Name: name,
			Type: entryType,
			Path: entrySlash,
		})
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].Type != out[j].Type {
			return out[i].Type == "dir"
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// ListFiles returns a flat list of relative regular file paths inside workspaceRoot and whether truncated.
func ListFiles(ctx context.Context, workspaceRoot string, maxFiles int) ([]string, bool, error) {
	if maxFiles <= 0 {
		maxFiles = DefaultMaxFlatFiles
	}
	root, canonicalRoot, err := openCanonicalRoot(workspaceRoot)
	if err != nil {
		return nil, false, err
	}
	defer root.Close()

	files := []string{}
	truncated := false
	err = filepath.WalkDir(canonicalRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if path == canonicalRoot {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if name == ".git" || name == "node_modules" || strings.HasPrefix(name, ".") {
				return filepath.SkipDir
			}
			return nil
		}
		// Match TS working-trees.ts: skip symlinked entries and non-regular files.
		if !d.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(canonicalRoot, path)
		if err != nil {
			return nil
		}
		files = append(files, filepath.ToSlash(rel))
		if len(files) >= maxFiles {
			truncated = true
			return fs.SkipAll
		}
		return nil
	})
	if err != nil && !errors.Is(err, fs.SkipAll) {
		return nil, false, err
	}
	sort.Strings(files)
	return files, truncated, nil
}

// ReadFile reads a bounded UTF-8 regular file strictly inside workspaceRoot using os.Root.
func ReadFile(workspaceRoot, relPath string, maxBytes int64) (FileContent, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultTextReadMaxBytes
	}
	root, _, err := openCanonicalRoot(workspaceRoot)
	if err != nil {
		return FileContent{}, err
	}
	defer root.Close()

	cleaned, err := cleanRelativePath(relPath)
	if err != nil {
		return FileContent{}, err
	}
	if cleaned == "." {
		return FileContent{}, fmt.Errorf("%w: path is a directory", ErrInvalid)
	}
	f, err := openForInspection(root, cleaned)
	if err != nil {
		return FileContent{}, mapRootErr(err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return FileContent{}, mapRootErr(err)
	}
	if !info.Mode().IsRegular() {
		return FileContent{}, fmt.Errorf("%w: not a regular file", ErrInvalid)
	}
	if info.Size() > maxBytes {
		return FileContent{}, fmt.Errorf("%w: %d bytes exceeds limit %d", ErrFileTooLarge, info.Size(), maxBytes)
	}

	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return FileContent{}, err
	}
	if int64(len(data)) > maxBytes {
		return FileContent{}, fmt.Errorf("%w: exceeds limit %d", ErrFileTooLarge, maxBytes)
	}
	if IsLikelyBinary(data) {
		return FileContent{}, ErrBinaryFile
	}
	sum := sha256.Sum256(data)
	return FileContent{
		Path:    filepath.ToSlash(cleaned),
		Size:    int64(len(data)),
		SHA256:  hex.EncodeToString(sum[:]),
		MtimeMs: info.ModTime().UnixMilli(),
		Content: string(data),
	}, nil
}

// ReadRawFile reads a bounded raw binary regular file for preview streaming using os.Root
// and constructs the hardened preview-headers.ts security headers.
func ReadRawFile(workspaceRoot, relPath string, maxBytes int64) (RawFile, error) {
	if maxBytes <= 0 {
		maxBytes = RawPreviewMaxBytes
	}
	root, _, err := openCanonicalRoot(workspaceRoot)
	if err != nil {
		return RawFile{}, err
	}
	defer root.Close()

	cleaned, err := cleanRelativePath(relPath)
	if err != nil {
		return RawFile{}, err
	}
	if cleaned == "." {
		return RawFile{}, fmt.Errorf("%w: path is a directory", ErrInvalid)
	}
	f, err := openForInspection(root, cleaned)
	if err != nil {
		return RawFile{}, mapRootErr(err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return RawFile{}, mapRootErr(err)
	}
	if !info.Mode().IsRegular() {
		return RawFile{}, fmt.Errorf("%w: not a regular file", ErrInvalid)
	}
	if info.Size() > maxBytes {
		return RawFile{}, fmt.Errorf("%w: %d bytes exceeds limit %d", ErrFileTooLarge, info.Size(), maxBytes)
	}

	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return RawFile{}, err
	}
	if int64(len(data)) > maxBytes {
		return RawFile{}, fmt.Errorf("%w: exceeds limit %d", ErrFileTooLarge, maxBytes)
	}

	slashRel := filepath.ToSlash(cleaned)
	ct, headers := BuildRawPreviewHeaders(slashRel, int64(len(data)))
	return RawFile{
		Path:        slashRel,
		Size:        int64(len(data)),
		ContentType: ct,
		Headers:     headers,
		Data:        data,
	}, nil
}

// FileWriteOptions controls atomic file writing semantics matching packages/host/src/workspace/file-write.ts.
type FileWriteOptions struct {
	BaseSHA256      *string
	ExpectedMtimeMs *int64
	AllowCreate     bool // false for editor PUT /file (existing regular file only), true for CLAUDE.md
}

func statDevIno(info fs.FileInfo) (dev uint64, ino uint64, ok bool) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, 0, false
	}
	return uint64(st.Dev), uint64(st.Ino), true
}

// WriteFileAtomic implements exact TS file-write.ts semantics using os.Root descriptor-relative
// operations to prevent TOCTOU escapes:
//   - Refuses .git metadata paths (400)
//   - Enforces 1 MiB cap (413)
//   - Refuses symlinks and non-regular files (400)
//   - Requires existing file unless AllowCreate is true (404)
//   - Enforces base_sha256 and/or expected_mtime_ms optimistic concurrency (409)
//   - Writes sibling temp file with 0600/existing perms + O_EXCL + Sync(), re-verifies (dev, ino), atomic Rename
func WriteFileAtomic(workspaceRoot, relPath string, content []byte, opts FileWriteOptions) (FileWriteResult, error) {
	if strings.TrimSpace(relPath) == "" {
		return FileWriteResult{}, fmt.Errorf("%w: path required", ErrInvalid)
	}
	if int64(len(content)) > DefaultTextReadMaxBytes {
		return FileWriteResult{}, fmt.Errorf("%w: file too large", ErrFileTooLarge)
	}
	if hasGitPathSegment(relPath) {
		return FileWriteResult{}, ErrGitMetadataReadOnly
	}
	cleaned, err := cleanRelativePath(relPath)
	if err != nil {
		return FileWriteResult{}, err
	}
	if cleaned == "." {
		return FileWriteResult{}, fmt.Errorf("%w: cannot overwrite workspace root", ErrInvalid)
	}
	if hasGitPathSegment(cleaned) {
		return FileWriteResult{}, ErrGitMetadataReadOnly
	}

	root, canonicalRoot, err := openCanonicalRoot(workspaceRoot)
	if err != nil {
		return FileWriteResult{}, err
	}
	defer root.Close()

	// Verify parent resolves inside canonical root and has no .git segment after symlink resolution.
	resolvedTarget, err := ResolveWithin(canonicalRoot, cleaned)
	if err != nil {
		return FileWriteResult{}, err
	}
	relResolved, err := filepath.Rel(canonicalRoot, resolvedTarget)
	if err != nil || !isWithinRoot(canonicalRoot, resolvedTarget) {
		return FileWriteResult{}, ErrPathEscape
	}
	if hasGitPathSegment(relResolved) {
		return FileWriteResult{}, ErrGitMetadataReadOnly
	}

	// Refuse symlink or non-regular file at the exact target path via descriptor-relative Lstat.
	var fileMode os.FileMode = 0o600
	var beforeDev, beforeIno uint64
	var hasBeforeID bool
	beforeInfo, lstatErr := root.Lstat(cleaned)
	if lstatErr == nil {
		if beforeInfo.Mode()&os.ModeSymlink != 0 {
			return FileWriteResult{}, ErrSymlinkForbidden
		}
		if !beforeInfo.Mode().IsRegular() {
			return FileWriteResult{}, fmt.Errorf("%w: not a file", ErrInvalid)
		}
		beforeDev, beforeIno, hasBeforeID = statDevIno(beforeInfo)
		fileMode = beforeInfo.Mode().Perm()

		if opts.BaseSHA256 != nil && *opts.BaseSHA256 != "" {
			f, err := root.Open(cleaned)
			if err != nil {
				return FileWriteResult{}, mapRootErr(err)
			}
			curBytes, readErr := io.ReadAll(io.LimitReader(f, DefaultTextReadMaxBytes+1))
			_ = f.Close()
			if readErr != nil {
				return FileWriteResult{}, readErr
			}
			curSum := sha256.Sum256(curBytes)
			if hex.EncodeToString(curSum[:]) != *opts.BaseSHA256 {
				return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
			}
		}
		if opts.ExpectedMtimeMs != nil && beforeInfo.ModTime().UnixMilli() != *opts.ExpectedMtimeMs {
			return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
		}
	} else if errors.Is(lstatErr, os.ErrNotExist) {
		if !opts.AllowCreate {
			return FileWriteResult{}, fmt.Errorf("%w: file not found", ErrNotFound)
		}
		if opts.BaseSHA256 != nil && *opts.BaseSHA256 != "" {
			return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
		}
		if opts.ExpectedMtimeMs != nil && *opts.ExpectedMtimeMs != 0 {
			return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
		}
	} else {
		return FileWriteResult{}, mapRootErr(lstatErr)
	}

	parentRel := filepath.Dir(cleaned)
	if opts.AllowCreate && parentRel != "." {
		if err := root.MkdirAll(parentRel, 0o700); err != nil {
			return FileWriteResult{}, mapRootErr(err)
		}
	}

	tmpRel := fmt.Sprintf(".%s.gian-%s.tmp", filepath.Base(cleaned), uuid.NewString())
	if parentRel != "." {
		tmpRel = filepath.Join(parentRel, tmpRel)
	}

	// Open temp file strictly with 0600 initially via os.Root, then match existing mode if replacing.
	tmpFile, err := root.OpenFile(tmpRel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return FileWriteResult{}, mapRootErr(err)
	}
	published := false
	defer func() {
		if !published {
			_ = root.Remove(tmpRel)
		}
	}()

	if _, err := tmpFile.Write(content); err != nil {
		_ = tmpFile.Close()
		return FileWriteResult{}, mapRootErr(err)
	}
	if beforeInfo != nil && fileMode != 0o600 {
		_ = tmpFile.Chmod(fileMode)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return FileWriteResult{}, err
	}
	if err := tmpFile.Close(); err != nil {
		return FileWriteResult{}, err
	}

	// Re-verify target identity (non-symlink, same dev+ino) immediately before rename.
	afterCheck, checkErr := root.Lstat(cleaned)
	if beforeInfo != nil {
		if checkErr != nil {
			return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
		}
		if afterCheck.Mode()&os.ModeSymlink != 0 || !afterCheck.Mode().IsRegular() {
			return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
		}
		curDev, curIno, ok := statDevIno(afterCheck)
		if hasBeforeID && ok && (curDev != beforeDev || curIno != beforeIno) {
			return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
		}
		if opts.ExpectedMtimeMs != nil && afterCheck.ModTime().UnixMilli() != *opts.ExpectedMtimeMs {
			return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
		}
	} else if checkErr == nil {
		// File appeared concurrently while creating.
		return FileWriteResult{}, fmt.Errorf("%w: file changed on disk", ErrConflict)
	}

	if err := root.Rename(tmpRel, cleaned); err != nil {
		return FileWriteResult{}, mapRootErr(err)
	}
	published = true
	syncDirBestEffort(filepath.Join(canonicalRoot, parentRel))

	finalInfo, err := root.Lstat(cleaned)
	if err != nil {
		return FileWriteResult{}, mapRootErr(err)
	}
	sum := sha256.Sum256(content)
	return FileWriteResult{
		OK:      true,
		Path:    filepath.ToSlash(cleaned),
		Size:    int64(len(content)),
		SHA256:  hex.EncodeToString(sum[:]),
		MtimeMs: finalInfo.ModTime().UnixMilli(),
	}, nil
}

func syncDirBestEffort(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = d.Sync()
	_ = d.Close()
}

// SearchInWorkspace searches regular UTF-8 text files inside workspaceRoot for query.
func SearchInWorkspace(ctx context.Context, workspaceRoot, query string, opts WorkspaceSearchOptions) ([]WorkspaceSearchMatch, error) {
	if strings.TrimSpace(query) == "" {
		return nil, fmt.Errorf("%w: search query is required", ErrInvalid)
	}
	root, canonicalRoot, err := openCanonicalRoot(workspaceRoot)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	maxMatches := opts.MaxMatches
	if maxMatches <= 0 {
		maxMatches = DefaultMaxSearchMatches
	}
	maxFileBytes := opts.MaxFileBytes
	if maxFileBytes <= 0 {
		maxFileBytes = DefaultTextReadMaxBytes
	}

	needle := query
	if !opts.CaseSensitive {
		needle = strings.ToLower(query)
	}

	matches := []WorkspaceSearchMatch{}
	err = filepath.WalkDir(canonicalRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if path == canonicalRoot {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if name == ".git" || name == "node_modules" || (!opts.IncludeHidden && strings.HasPrefix(name, ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(canonicalRoot, path)
		if err != nil {
			return nil
		}
		f, err := root.Open(rel)
		if err != nil {
			return nil
		}
		st, err := f.Stat()
		if err != nil || !st.Mode().IsRegular() || st.Size() > maxFileBytes {
			_ = f.Close()
			return nil
		}
		data, err := io.ReadAll(io.LimitReader(f, maxFileBytes+1))
		_ = f.Close()
		if err != nil || int64(len(data)) > maxFileBytes || IsLikelyBinary(data) {
			return nil
		}

		relSlash := filepath.ToSlash(rel)
		lines := strings.Split(string(data), "\n")
		for idx, line := range lines {
			haystack := line
			if !opts.CaseSensitive {
				haystack = strings.ToLower(line)
			}
			col := strings.Index(haystack, needle)
			if col >= 0 {
				matches = append(matches, WorkspaceSearchMatch{
					Path:   relSlash,
					Line:   idx + 1,
					Column: col + 1,
					Text:   strings.TrimRight(line, "\r"),
				})
				if len(matches) >= maxMatches {
					return fs.SkipAll
				}
			}
		}
		return nil
	})
	if err != nil && !errors.Is(err, fs.SkipAll) {
		return nil, err
	}
	return matches, nil
}

// ReadClaudeMD reads CLAUDE.md inside workspaceRoot using os.Root, refusing symlinks.
func ReadClaudeMD(workspaceRoot string) (ClaudeMDInfo, error) {
	root, canonicalRoot, err := openCanonicalRoot(workspaceRoot)
	if err != nil {
		return ClaudeMDInfo{}, err
	}
	defer root.Close()

	target := filepath.Join(canonicalRoot, "CLAUDE.md")
	info, err := root.Lstat("CLAUDE.md")
	if errors.Is(err, os.ErrNotExist) {
		return ClaudeMDInfo{Exists: false, Path: target}, nil
	}
	if err != nil {
		return ClaudeMDInfo{}, mapRootErr(err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return ClaudeMDInfo{}, ErrSymlinkForbidden
	}
	if !info.Mode().IsRegular() {
		return ClaudeMDInfo{}, fmt.Errorf("%w: CLAUDE.md is not a regular file", ErrInvalid)
	}
	f, err := root.Open("CLAUDE.md")
	if err != nil {
		return ClaudeMDInfo{}, mapRootErr(err)
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(f, DefaultTextReadMaxBytes+1))
	if err != nil {
		return ClaudeMDInfo{}, err
	}
	if int64(len(data)) > DefaultTextReadMaxBytes {
		return ClaudeMDInfo{}, ErrFileTooLarge
	}
	mtime := info.ModTime().UTC().Format("2006-01-02T15:04:05.000Z")
	content := string(data)
	lines := 0
	if content != "" {
		lines = strings.Count(content, "\n") + 1
	}
	return ClaudeMDInfo{
		Exists:  true,
		Path:    target,
		Content: content,
		Lines:   lines,
		Mtime:   &mtime,
	}, nil
}

// WriteClaudeMD atomically writes CLAUDE.md inside workspaceRoot, refusing symlinks.
func WriteClaudeMD(workspaceRoot, content string) error {
	_, err := WriteFileAtomic(workspaceRoot, "CLAUDE.md", []byte(content), FileWriteOptions{AllowCreate: true})
	return err
}

// IsLikelyBinary detects binary content via NUL bytes, invalid UTF-8, or high control-byte density.
func IsLikelyBinary(data []byte) bool {
	if len(data) == 0 {
		return false
	}
	sample := data
	if len(sample) > 8192 {
		sample = sample[:8192]
	}
	if bytes.IndexByte(sample, 0) >= 0 {
		return true
	}
	if !utf8.Valid(sample) {
		trimmed := sample
		for i := 0; i < 3 && len(trimmed) > 0; i++ {
			trimmed = trimmed[:len(trimmed)-1]
			if utf8.Valid(trimmed) {
				sample = trimmed
				break
			}
		}
		if !utf8.Valid(sample) {
			return true
		}
	}
	suspicious := 0
	for _, b := range sample {
		if b < 0x09 || (b > 0x0d && b < 0x20) {
			suspicious++
		}
	}
	return len(sample) > 0 && float64(suspicious)/float64(len(sample)) > 0.30
}

// IsFilesystemRoot rejects POSIX root and Windows drive/UNC roots before workspace adoption.
func IsFilesystemRoot(candidate string) bool {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" {
		return true
	}
	cleaned := filepath.Clean(trimmed)
	if cleaned == "/" || cleaned == `\` {
		return true
	}
	if len(cleaned) == 2 && cleaned[1] == ':' {
		return true
	}
	if len(cleaned) == 3 && cleaned[1] == ':' && (cleaned[2] == '\\' || cleaned[2] == '/') {
		return true
	}
	return false
}
