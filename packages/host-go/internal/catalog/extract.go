package catalog

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const (
	MaxPluginArchiveBytes  = 64 * 1024 * 1024 // 64 MiB
	MaxPluginUnpackedBytes = 64 * 1024 * 1024 // 64 MiB
	MaxPluginSingleFile    = 48 * 1024 * 1024 // 48 MiB (accommodates native Go proxy binaries)
	MaxPluginEntries       = 256
	MaxRuntimeArchiveBytes = 512 * 1024 * 1024 // 512 MiB
	MaxRuntimeUnpacked     = 768 * 1024 * 1024 // 768 MiB
	MaxRuntimeEntries      = 100_000
)

var (
	ErrPathTraversal = errors.New("catalog: path traversal or unsafe archive entry rejected")
	ErrArchiveLimit  = errors.New("catalog: archive limit exceeded")
)

func ValidateCanonicalRelPath(raw string) (string, error) {
	if raw == "" || strings.ContainsRune(raw, 0) || strings.ContainsRune(raw, '\\') {
		return "", fmt.Errorf("%w: invalid path %q", ErrPathTraversal, raw)
	}
	if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") {
		return "", fmt.Errorf("%w: leading or trailing slash in %q", ErrPathTraversal, raw)
	}
	if len(raw) >= 2 && raw[1] == ':' {
		return "", fmt.Errorf("%w: drive prefix in %q", ErrPathTraversal, raw)
	}
	parts := strings.Split(raw, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: disallowed segment %q in %q", ErrPathTraversal, seg, raw)
		}
	}
	cleaned := path.Clean(raw)
	if cleaned != raw || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", fmt.Errorf("%w: non-canonical path %q", ErrPathTraversal, raw)
	}
	return cleaned, nil
}

func ExtractPluginArchive(archiveBytes []byte, destDir string) ([]ReceiptFileEntry, error) {
	if int64(len(archiveBytes)) > MaxPluginArchiveBytes {
		return nil, fmt.Errorf("%w: plugin archive exceeds %d bytes", ErrArchiveLimit, MaxPluginArchiveBytes)
	}
	return extractTarGz(archiveBytes, destDir, extractPolicy{
		maxUnpackedBytes: MaxPluginUnpackedBytes,
		maxSingleFile:    MaxPluginSingleFile,
		maxEntries:       MaxPluginEntries,
		runtimeArchive:   false,
		preserveExecBit:  true,
		forbidFiles:      map[string]bool{"install-receipt.json": true},
		rejectDangerous:  true,
	})
}

func ExtractManagedRuntimeArchive(archiveBytes []byte, destDir string) ([]ReceiptFileEntry, error) {
	if int64(len(archiveBytes)) > MaxRuntimeArchiveBytes {
		return nil, fmt.Errorf("%w: runtime archive exceeds %d bytes", ErrArchiveLimit, MaxRuntimeArchiveBytes)
	}
	return extractTarGz(archiveBytes, destDir, extractPolicy{
		maxUnpackedBytes: MaxRuntimeUnpacked,
		maxSingleFile:    MaxRuntimeArchiveBytes,
		maxEntries:       MaxRuntimeEntries,
		runtimeArchive:   true,
		preserveExecBit:  true,
		forbidFiles:      map[string]bool{".gian-runtime-artifact.json": true},
		rejectDangerous:  false,
	})
}

type extractPolicy struct {
	maxUnpackedBytes int64
	maxSingleFile    int64
	maxEntries       int
	runtimeArchive   bool
	preserveExecBit  bool
	forbidFiles      map[string]bool
	rejectDangerous  bool
}

// extractTarGz verifies that NO enclosing ancestor component (grandparent, parent, or destDir)
// is a symlink, creates missing subdirectories strictly via descriptor-confined os.Root operations,
// and extracts into a confined os.Root (P1-05, P1-06, P1-11).
func extractTarGz(archiveBytes []byte, destDir string, pol extractPolicy) ([]ReceiptFileEntry, error) {
	cleanDest := filepath.Clean(destDir)
	absDest, err := filepath.Abs(cleanDest)
	if err != nil {
		return nil, fmt.Errorf("%w: resolve destination path: %v", ErrPathTraversal, err)
	}
	root, err := openSafeConfinedDest(absDest)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if err := verifyContainmentWalk(absDest); err != nil {
		return nil, err
	}
	return extractTarGzIntoRoot(archiveBytes, root, pol)
}

// isKnownOSSystemSymlink allows ONLY canonical macOS root firmlink/symlinks (/tmp, /var, /etc -> /private/...)
// while rejecting every user/test/attacker-controlled symlink at ANY ancestor depth (P1-06).
func isKnownOSSystemSymlink(path string) bool {
	if path != "/var" && path != "/tmp" && path != "/etc" {
		return false
	}
	target, err := os.Readlink(path)
	if err != nil {
		return false
	}
	return target == "private"+path || target == "/private"+path
}

// verifyNoSymlinkPrefix walks EVERY path component from filesystem root down to absDest,
// rejecting any symlink component (grandparent, great-grandparent, parent, or destDir)
// before creating any directories or files (P1-05, P1-06).
func verifyNoSymlinkPrefix(absDest string) (existingPrefix string, missingSegs []string, err error) {
	vol := filepath.VolumeName(absDest)
	rest := strings.TrimPrefix(absDest, vol)
	rest = strings.TrimPrefix(rest, string(filepath.Separator))
	prefix := vol + string(filepath.Separator)
	if rest == "" {
		return prefix, nil, nil
	}
	segs := strings.Split(rest, string(filepath.Separator))
	cur := prefix
	for i, seg := range segs {
		if seg == "" {
			continue
		}
		next := filepath.Join(cur, seg)
		info, lerr := os.Lstat(next)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				return cur, segs[i:], nil
			}
			return "", nil, fmt.Errorf("%w: lstat %q: %v", ErrPathTraversal, next, lerr)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			if isKnownOSSystemSymlink(next) {
				cur = next
				continue
			}
			return "", nil, fmt.Errorf("%w: ancestor component %q is a symlink", ErrPathTraversal, next)
		}
		if !info.IsDir() {
			return "", nil, fmt.Errorf("%w: ancestor component %q is not a directory", ErrPathTraversal, next)
		}
		cur = next
	}
	return cur, nil, nil
}

// openSafeConfinedDest validates all existing ancestor components against symlinks, then opens
// the deepest verified ancestor with os.OpenRoot and creates/traverses remaining segments via
// root-relative Mkdir + OpenRoot (P1-06).
func openSafeConfinedDest(absDest string) (*os.Root, error) {
	existingPrefix, missingSegs, err := verifyNoSymlinkPrefix(absDest)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(existingPrefix)
	if err != nil {
		return nil, fmt.Errorf("catalog: open verified root %q: %w", existingPrefix, err)
	}
	for _, seg := range missingSegs {
		if seg == "" {
			continue
		}
		if seg == "." || seg == ".." || strings.ContainsRune(seg, 0) {
			_ = root.Close()
			return nil, fmt.Errorf("%w: invalid path segment %q", ErrPathTraversal, seg)
		}
		if info, lerr := root.Lstat(seg); lerr == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				_ = root.Close()
				return nil, fmt.Errorf("%w: component %q is a symlink or non-directory", ErrPathTraversal, seg)
			}
		} else if errors.Is(lerr, os.ErrNotExist) {
			if mkErr := root.Mkdir(seg, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				_ = root.Close()
				return nil, fmt.Errorf("catalog: create dir %q: %w", seg, mkErr)
			}
		} else {
			_ = root.Close()
			return nil, lerr
		}
		nextRoot, openErr := root.OpenRoot(seg)
		_ = root.Close()
		if openErr != nil {
			return nil, fmt.Errorf("%w: open child root %q: %v", ErrPathTraversal, seg, openErr)
		}
		root = nextRoot
	}
	return root, nil
}

// ExtractTarGzInRoot creates relDest inside an already-trusted os.Root and extracts archiveBytes
// strictly through root-relative descriptor operations (P1-05).
func ExtractTarGzInRoot(baseRoot *os.Root, relDest string, archiveBytes []byte, runtime bool) ([]ReceiptFileEntry, error) {
	maxBytes := MaxPluginArchiveBytes
	if runtime {
		maxBytes = MaxRuntimeArchiveBytes
	}
	if len(archiveBytes) > maxBytes {
		return nil, fmt.Errorf("%w: archive exceeds %d bytes", ErrArchiveLimit, maxBytes)
	}
	canon, err := ValidateCanonicalRelPath(relDest)
	if err != nil {
		return nil, err
	}
	cur := baseRoot
	var opened []*os.Root
	defer func() {
		for i := len(opened) - 1; i >= 0; i-- {
			_ = opened[i].Close()
		}
	}()
	for _, seg := range strings.Split(canon, "/") {
		if info, err := cur.Lstat(seg); err == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				return nil, fmt.Errorf("%w: enclosing component %q is a symlink", ErrPathTraversal, seg)
			}
		} else if errors.Is(err, os.ErrNotExist) {
			if err := cur.Mkdir(seg, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
				return nil, err
			}
		} else {
			return nil, err
		}
		next, err := cur.OpenRoot(seg)
		if err != nil {
			return nil, err
		}
		opened = append(opened, next)
		cur = next
	}
	pol := extractPolicy{
		maxUnpackedBytes: MaxPluginUnpackedBytes,
		maxSingleFile:    MaxPluginSingleFile,
		maxEntries:       MaxPluginEntries,
		runtimeArchive:   false,
		preserveExecBit:  true,
		forbidFiles:      map[string]bool{"install-receipt.json": true},
		rejectDangerous:  true,
	}
	if runtime {
		pol = extractPolicy{
			maxUnpackedBytes: MaxRuntimeUnpacked,
			maxSingleFile:    MaxRuntimeArchiveBytes,
			maxEntries:       MaxRuntimeEntries,
			runtimeArchive:   true,
			preserveExecBit:  true,
			forbidFiles:      map[string]bool{".gian-runtime-artifact.json": true},
			rejectDangerous:  false,
		}
	}
	return extractTarGzIntoRoot(archiveBytes, cur, pol)
}

func extractTarGzIntoRoot(archiveBytes []byte, root *os.Root, pol extractPolicy) ([]ReceiptFileEntry, error) {

	gzr, err := gzip.NewReader(bytes.NewReader(archiveBytes))
	if err != nil {
		return nil, fmt.Errorf("catalog: open gzip stream: %w", err)
	}
	defer gzr.Close()

	limitedStream := &io.LimitedReader{R: gzr, N: pol.maxUnpackedBytes + 1024*1024 + 1}
	tr := tar.NewReader(limitedStream)

	seenPaths := map[string]bool{}
	var totalUnpacked int64
	var entryCount int
	var files []ReceiptFileEntry

	mkdirAllRoot := func(relDir string) error {
		if relDir == "" || relDir == "." {
			return nil
		}
		parts := strings.Split(relDir, "/")
		cur := ""
		for _, part := range parts {
			if cur == "" {
				cur = part
			} else {
				cur = cur + "/" + part
			}
			if err := root.Mkdir(cur, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
				return err
			}
			st, err := root.Lstat(cur)
			if err != nil || st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
				return fmt.Errorf("%w: ancestor %q is not a regular directory", ErrPathTraversal, cur)
			}
		}
		return nil
	}

	for {
		hdr, err := tr.Next()
		// Exhausting the stream budget between entries is not a clean tar EOF.
		if limitedStream.N == 0 {
			return nil, fmt.Errorf("%w: unpacked tar stream exceeds limit", ErrArchiveLimit)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("catalog: read tar header: %w", err)
		}

		entryCount++
		if entryCount > pol.maxEntries {
			return nil, fmt.Errorf("%w: entry count exceeds %d", ErrArchiveLimit, pol.maxEntries)
		}

		// Go can report bsdtar headers as FormatUnknown, even for USTAR.
		// Check PAX records independently of that best-effort format guess.
		if !pol.runtimeArchive && (hdr.Format == tar.FormatGNU || hdr.Format == tar.FormatPAX || len(hdr.PAXRecords) != 0) {
			return nil, fmt.Errorf("%w: GNU and PAX extensions forbidden in plugin archives", ErrPathTraversal)
		}
		if hdr.Linkname != "" {
			return nil, fmt.Errorf("%w: non-empty linkname %q is forbidden", ErrPathTraversal, hdr.Linkname)
		}
		// archive/tar has applied path and size overrides and GNU long names.
		// Validate the effective fields below; timestamps are never restored.
		for k, v := range hdr.PAXRecords {
			switch k {
			case "path":
				if v != hdr.Name {
					return nil, fmt.Errorf("%w: conflicting archive paths", ErrPathTraversal)
				}
			case "size", "mtime", "atime", "ctime":
			default:
				return nil, fmt.Errorf("%w: PAX header key %q is forbidden", ErrPathTraversal, k)
			}
		}

		switch hdr.Typeflag {
		case tar.TypeReg, tar.TypeRegA, tar.TypeDir:
		default:
			return nil, fmt.Errorf("%w: forbidden tar typeflag %q for %q", ErrPathTraversal, hdr.Typeflag, hdr.Name)
		}

		rawName := hdr.Name
		if hdr.Typeflag == tar.TypeDir {
			if hdr.Size != 0 {
				return nil, fmt.Errorf("%w: nonzero directory size for %q", ErrPathTraversal, rawName)
			}
			if rawName == "." || rawName == "./" {
				continue
			}
			rawName = strings.TrimSuffix(rawName, "/")
		}
		if strings.HasPrefix(rawName, "./") {
			rawName = strings.TrimPrefix(rawName, "./")
		}
		canonPath, err := ValidateCanonicalRelPath(rawName)
		if err != nil {
			return nil, err
		}
		if pol.forbidFiles[canonPath] {
			return nil, fmt.Errorf("%w: forbidden file %q", ErrPathTraversal, canonPath)
		}
		if pol.rejectDangerous && isDangerousPluginArchivePath(canonPath) {
			return nil, fmt.Errorf("%w: dangerous path %q rejected", ErrPathTraversal, canonPath)
		}
		if seenPaths[canonPath] {
			return nil, fmt.Errorf("%w: duplicate archive entry %q", ErrPathTraversal, canonPath)
		}
		seenPaths[canonPath] = true

		if hdr.Typeflag == tar.TypeDir {
			if err := mkdirAllRoot(canonPath); err != nil {
				return nil, fmt.Errorf("catalog: mkdir %s: %w", canonPath, err)
			}
			continue
		}

		if hdr.Size < 0 || hdr.Size > pol.maxSingleFile {
			return nil, fmt.Errorf("%w: file %q size %d exceeds cap", ErrArchiveLimit, canonPath, hdr.Size)
		}
		if totalUnpacked+hdr.Size > pol.maxUnpackedBytes {
			return nil, fmt.Errorf("%w: total unpacked size exceeds %d bytes", ErrArchiveLimit, pol.maxUnpackedBytes)
		}

		parentRel := path.Dir(canonPath)
		if parentRel != "." {
			if err := mkdirAllRoot(parentRel); err != nil {
				return nil, fmt.Errorf("catalog: mkdir parent for %s: %w", canonPath, err)
			}
		}

		fileMode := os.FileMode(0o600)
		if pol.preserveExecBit && (hdr.Mode&0o111) != 0 {
			fileMode = 0o755
		}

		f, err := root.OpenFile(canonPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, fileMode)
		if err != nil {
			return nil, fmt.Errorf("catalog: create %s: %w", canonPath, err)
		}

		hasher := sha256.New()
		written, copyErr := io.Copy(io.MultiWriter(f, hasher), io.LimitReader(tr, pol.maxSingleFile+1))
		closeErr := f.Close()
		if copyErr != nil || closeErr != nil || written != hdr.Size {
			// O_EXCL above guarantees we created this entry.
			_ = root.Remove(canonPath)
		}
		if copyErr != nil {
			return nil, fmt.Errorf("catalog: write %s: %w", canonPath, copyErr)
		}
		if closeErr != nil {
			return nil, fmt.Errorf("catalog: close %s: %w", canonPath, closeErr)
		}
		if written != hdr.Size || written > pol.maxSingleFile {
			return nil, fmt.Errorf("%w: file %q size mismatch", ErrArchiveLimit, canonPath)
		}
		totalUnpacked += written
		if totalUnpacked > pol.maxUnpackedBytes {
			return nil, fmt.Errorf("%w: unpacked total exceeded %d bytes", ErrArchiveLimit, pol.maxUnpackedBytes)
		}

		files = append(files, ReceiptFileEntry{
			Path:   canonPath,
			SHA256: hex.EncodeToString(hasher.Sum(nil)),
			Size:   written,
		})
	}

	// Tar end markers can precede the gzip trailer. Close alone does not
	// validate the checksum; consume the rest within the same stream budget.
	if _, err := io.Copy(io.Discard, limitedStream); err != nil {
		return nil, fmt.Errorf("catalog: finish gzip stream: %w", err)
	}
	if limitedStream.N == 0 {
		return nil, fmt.Errorf("%w: unpacked tar stream exceeds limit", ErrArchiveLimit)
	}
	SortReceiptFiles(files)
	return files, nil
}

func isDangerousPluginArchivePath(canonPath string) bool {
	if dangerousEntryPattern.MatchString(canonPath) {
		return true
	}
	// Only a top-level .exe file (matched strictly against manifest.Entry after extraction)
	// is allowed for Windows Go proxy packages; nested .exe files are always rejected.
	if strings.HasSuffix(strings.ToLower(canonPath), ".exe") && strings.Contains(canonPath, "/") {
		return true
	}
	return false
}

func isPathInside(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func verifyContainmentWalk(root string) error {
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return err
	}
	return filepath.WalkDir(realRoot, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: symlink found in archive dir: %s", ErrPathTraversal, p)
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			return fmt.Errorf("%w: special file found in archive dir: %s", ErrPathTraversal, p)
		}
		if !isPathInside(realRoot, p) && p != realRoot {
			return fmt.Errorf("%w: path escaped root: %s", ErrPathTraversal, p)
		}
		return nil
	})
}
