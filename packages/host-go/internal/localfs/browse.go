// Package localfs provides read-only metadata for the desktop file browser.
package localfs

import (
	"cmp"
	"container/heap"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxLimit    = 500
	maxListScan = 250_000
)

var (
	ErrInvalid   = errors.New("localfs: invalid argument")
	ErrNotFolder = errors.New("localfs: not a folder")
	ErrTooLarge  = errors.New("localfs: directory exceeds scan limit")
)

type Root struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	ReadOnly bool   `json:"readOnly"`
}

func Roots() ([]Root, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	if !validPath(home) {
		return nil, ErrInvalid
	}
	home = filepath.Clean(home)
	roots := []Root{{Name: "Home", Path: home, ReadOnly: true}}
	for _, name := range []string{"Desktop", "Documents", "Downloads"} {
		path := filepath.Join(home, name)
		if info, err := os.Lstat(path); err == nil && info.IsDir() {
			roots = append(roots, Root{Name: name, Path: path, ReadOnly: true})
		}
	}
	return roots, nil
}

type Entry struct {
	Name        string    `json:"name"`
	Path        string    `json:"path"`
	Kind        string    `json:"kind"`
	Hidden      bool      `json:"hidden"`
	LinkTarget  *string   `json:"linkTarget"`
	LinkIsDir   *bool     `json:"linkIsDir"`
	IsDir       bool      `json:"isDir"`
	IsRegular   bool      `json:"isRegular"`
	IsSymlink   bool      `json:"isSymlink"`
	Size        int64     `json:"size"`
	ModTime     time.Time `json:"modTime"`
	HasChildren *bool     `json:"hasChildren"`
	Rank        int       `json:"rank,omitempty"` // of a search match, best is 0
}

func kind(info os.FileInfo) string {
	if info.Mode()&os.ModeSymlink != 0 {
		return "link"
	}
	if info.IsDir() {
		switch strings.ToLower(filepath.Ext(info.Name())) {
		case ".app", ".bundle", ".framework", ".pkg", ".xcodeproj", ".xcworkspace", ".rtfd",
			".pages", ".numbers", ".key", ".photoslibrary", ".playground", ".kext", ".prefpane":
			return "package"
		}
		return "folder"
	}
	return "file"
}

func (d directory) entry(ctx context.Context, relative string, info os.FileInfo) Entry {
	e := Entry{
		Name: info.Name(), Path: filepath.Join(d.Name(), relative), IsDir: info.IsDir(),
		Kind: kind(info), Hidden: strings.HasPrefix(info.Name(), "."),
		IsRegular: info.Mode().IsRegular(), IsSymlink: info.Mode()&os.ModeSymlink != 0,
		Size: info.Size(), ModTime: info.ModTime().UTC(),
	}
	// Directories are lazy. Never probe their contents to paint a row.
	if !e.IsDir {
		e.HasChildren = new(bool)
	}
	if e.IsSymlink && ctx.Err() == nil {
		if target, err := d.Readlink(relative); err == nil {
			e.LinkTarget = &target
			e.LinkIsDir = d.linkIsDir(ctx, relative, target)
		}
	}
	return e
}

func validPath(path string) bool {
	return filepath.IsAbs(path) && utf8.ValidString(path) && !strings.ContainsRune(path, 0)
}

func folderPath(path, home string) string {
	if !utf8.ValidString(path) || strings.ContainsRune(path, 0) {
		return ""
	}
	if path == "" || path == "~" {
		return filepath.Clean(home)
	}
	if suffix, ok := strings.CutPrefix(path, "~/"); ok && validPath(home) {
		return filepath.Join(home, suffix)
	}
	return filepath.Clean(path)
}

func openDir(path string) (*os.Root, error) {
	if !validPath(path) {
		return nil, ErrInvalid
	}
	path = filepath.Clean(path)
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, ErrNotFolder
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		root.Close()
		return nil, ErrInvalid
	}
	return root, nil
}

// Read batches rather than collecting and sorting the entire directory.
func scan(ctx context.Context, dir *os.File, visit func(string) error) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		// ReadDir may stat a child to fill in an unknown type. Read names
		// only so the home privacy filter runs before any child lookup.
		batch, err := dir.Readdirnames(128)
		for _, child := range batch {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := visit(child); err != nil {
				return err
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// Keep only the best page, with the worst retained candidate at the heap root.
// The original spelling breaks case-fold ties for stable keyset pagination.
type candidate struct {
	rank, depth      int
	folded, relative string
	info             os.FileInfo
}

func compare(a, b candidate) int {
	return cmp.Or(cmp.Compare(a.rank, b.rank), cmp.Compare(a.depth, b.depth), strings.Compare(a.folded, b.folded), strings.Compare(a.relative, b.relative))
}

type page []candidate

func (p page) Len() int           { return len(p) }
func (p page) Less(i, j int) bool { return compare(p[i], p[j]) > 0 }
func (p page) Swap(i, j int)      { p[i], p[j] = p[j], p[i] }
func (p *page) Push(v any)        { *p = append(*p, v.(candidate)) }
func (p *page) Pop() any {
	last := len(*p) - 1
	v := (*p)[last]
	*p = (*p)[:last]
	return v
}

func (p *page) keep(c candidate, limit int) {
	if len(*p) < limit {
		heap.Push(p, c)
	} else if compare(c, (*p)[0]) < 0 {
		(*p)[0] = c
		heap.Fix(p, 0)
	}
}

func (p page) entries(ctx context.Context, root directory) []Entry {
	slices.SortFunc(p, compare)
	out := make([]Entry, 0, len(p))
	for _, c := range p {
		if ctx.Err() == context.Canceled {
			break
		}
		out = append(out, root.entry(ctx, c.relative, c.info))
	}
	return out
}

type Listing struct {
	Path       string  `json:"path"`
	Entries    []Entry `json:"entries"`
	Truncated  bool    `json:"truncated"`
	NextCursor string  `json:"nextCursor"`
}

type cursor struct {
	Path   string
	Hidden bool
	Name   string
	Folder bool
}

// Folders first. A package looks like a file and stands with the files.
func listKey(name string, folder bool) candidate {
	rank := 1
	if folder {
		rank = 0
	}
	return candidate{rank: rank, folded: natural(strings.ToLower(name)), relative: name}
}

// Numbers count as numbers, as in Finder: "item 2" comes before "item 10".
// Each one is written with its length in front, so that plain comparison of
// the keys does it.
func natural(folded string) string {
	const digits = "0123456789"
	if !strings.ContainsAny(folded, digits) {
		return folded
	}
	var key strings.Builder
	for folded != "" {
		start := strings.IndexAny(folded, digits)
		if start < 0 {
			start = len(folded)
		}
		key.WriteString(folded[:start])
		rest := strings.TrimLeft(folded[start:], digits)
		if number := folded[start : len(folded)-len(rest)]; number != "" {
			number = strings.TrimLeft(number, "0")
			key.WriteByte('0')
			key.WriteByte(byte(min(len(number), 255)))
			key.WriteString(number)
		}
		folded = rest
	}
	return key.String()
}

func List(ctx context.Context, path string, hidden bool, limit int, after string) (Listing, error) {
	home, _ := os.UserHomeDir()
	return list(ctx, home, path, hidden, limit, after)
}

func list(ctx context.Context, home, path string, hidden bool, limit int, after string) (Listing, error) {
	path = folderPath(path, home)
	if limit < 1 || limit > MaxLimit || !validPath(path) {
		return Listing{}, ErrInvalid
	}
	var start candidate
	if after != "" {
		var c cursor
		raw, err := base64.RawURLEncoding.DecodeString(after)
		if err != nil || json.Unmarshal(raw, &c) != nil || c.Path != path || c.Hidden != hidden ||
			c.Name == "" || c.Name == "." || c.Name == ".." || filepath.Base(c.Name) != c.Name || strings.ContainsRune(c.Name, 0) {
			return Listing{}, ErrInvalid
		}
		start = listKey(c.Name, c.Folder)
	}
	if err := ctx.Err(); err != nil {
		return Listing{}, err
	}
	root, err := openDir(path)
	if err != nil {
		return Listing{}, err
	}
	defer root.Close()
	dir, err := root.Open(".")
	if err != nil {
		return Listing{}, err
	}
	defer dir.Close()
	var best page
	scanned := 0
	err = scan(ctx, dir, func(name string) error {
		scanned++
		if scanned > maxListScan {
			return ErrTooLarge
		}
		if !utf8.ValidString(name) || (!hidden && strings.HasPrefix(name, ".")) {
			return nil
		}
		info, err := root.Lstat(name)
		if err != nil {
			return nil
		}
		c := listKey(name, kind(info) == "folder")
		if after != "" && compare(c, start) <= 0 {
			return nil
		}
		c.info = info
		best.keep(c, limit+1)
		return nil
	})
	if err != nil {
		return Listing{}, err
	}
	out := Listing{Path: path, Entries: best.entries(ctx, newDirectory(root, home))}
	if err := ctx.Err(); err != nil {
		return Listing{}, err
	}
	if len(out.Entries) > limit {
		out.Truncated = true
		out.Entries = out.Entries[:limit]
		last := out.Entries[limit-1]
		data, err := json.Marshal(cursor{path, hidden, last.Name, last.Kind == "folder"})
		if err != nil {
			return Listing{}, err
		}
		out.NextCursor = base64.RawURLEncoding.EncodeToString(data)
	}
	return out, nil
}
