package localfs

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	searchTimeout = 3 * time.Second
	maxSearchScan = 500_000
	maxDepth      = 64
	maxSkipped    = 256
)

type SearchOptions struct {
	Root           string
	Query          string
	Decomposed     string // the query in Unicode NFD, when that differs
	IncludeHidden  bool
	IncludeIgnored bool
	Limit          int
}

type Results struct {
	Matches      []Entry   `json:"matches"`
	Truncated    bool      `json:"truncated"`
	LimitHit     bool      `json:"limitHit"`
	Limits       []string  `json:"limits"`
	Skipped      []Skipped `json:"skipped"`
	SkippedCount int       `json:"skippedCount"`
	ScannedCount int       `json:"scannedCount"`
	ElapsedMs    int64     `json:"elapsedMs"`
}

type Skipped struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

func (r *Results) hit(limit string) {
	r.LimitHit, r.Truncated = true, true
	if !slices.Contains(r.Limits, limit) {
		r.Limits = append(r.Limits, limit)
	}
}

func ignored(name string) bool {
	switch strings.ToLower(name) {
	case ".git", "node_modules", ".next", "dist", "target", ".venv", "__pycache__", ".trash", "caches", ".cache":
		return true
	}
	return false
}

type dirID struct{ dev, ino uint64 }

func identity(info os.FileInfo) dirID {
	st := info.Sys().(*syscall.Stat_t)
	return dirID{uint64(st.Dev), uint64(st.Ino)}
}

type pendingDir struct {
	path  string
	id    dirID
	depth int
}

type walker struct {
	opts   SearchOptions
	match  matcher
	root   directory
	seen   map[dirID]bool
	queue  []pendingDir
	best   page
	result Results
	budget int
}

var errBudget = errors.New("search scan limit reached")

func Search(ctx context.Context, opts SearchOptions) (Results, error) {
	home, _ := os.UserHomeDir()
	return search(ctx, opts, maxSearchScan, home)
}

func search(ctx context.Context, opts SearchOptions, budget int, home string) (Results, error) {
	started := time.Now()
	if opts.Limit < 1 || opts.Limit > MaxLimit || strings.TrimSpace(opts.Query) == "" {
		return Results{}, ErrInvalid
	}
	for _, query := range []string{opts.Query, opts.Decomposed} {
		if len(query) > 1024 || !utf8.ValidString(query) || strings.ContainsRune(query, 0) {
			return Results{}, ErrInvalid
		}
	}
	ctx, cancel := context.WithTimeout(ctx, searchTimeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return Results{}, err
	}
	root, err := openDir(folderPath(opts.Root, home))
	if err != nil {
		return Results{}, err
	}
	defer root.Close()
	w := walker{opts: opts, root: newDirectory(root, home), budget: budget}
	return w.run(ctx, started)
}

func (w *walker) run(ctx context.Context, started time.Time) (Results, error) {
	w.seen = make(map[dirID]bool)
	w.match = newMatcher(w.opts.Query, w.opts.Decomposed)
	w.result = Results{Skipped: []Skipped{}, Limits: []string{}}
	err := w.walk(ctx)
	switch {
	case errors.Is(err, errBudget):
		w.result.hit("entries")
	case err != nil && !errors.Is(err, context.DeadlineExceeded):
		return Results{}, err
	}
	w.result.Matches = w.best.entries(ctx, w.root)
	for i := range w.result.Matches {
		w.result.Matches[i].Rank = w.best[i].rank
	}
	if ctx.Err() == context.Canceled {
		return Results{}, ctx.Err()
	}
	if errors.Is(err, context.DeadlineExceeded) || ctx.Err() == context.DeadlineExceeded {
		w.result.hit("time")
	}
	w.result.ElapsedMs = time.Since(started).Milliseconds()
	return w.result, nil
}

func (w *walker) skip(path, reason string) {
	w.result.SkippedCount++
	if len(w.result.Skipped) < maxSkipped || reason == "tcc" {
		w.result.Skipped = append(w.result.Skipped, Skipped{filepath.Join(w.root.Name(), path), reason})
	}
}

func (w *walker) skipError(path string, err error) {
	switch {
	case errors.Is(err, os.ErrPermission):
		w.skip(path, "permission_denied")
	case errors.Is(err, os.ErrNotExist):
		w.skip(path, "not_found")
	default:
		w.skip(path, "unreadable")
	}
}

func (w *walker) walk(ctx context.Context) error {
	// A FIFO of identities, not open descriptors. Finish every directory
	// at this depth before spending any budget on the next level.
	w.queue = []pendingDir{{path: "."}}
	for len(w.queue) != 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		if w.result.ScannedCount >= w.budget {
			return errBudget
		}
		next := w.queue[0]
		w.queue = w.queue[1:]
		if err := w.scanDir(ctx, next); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if next.depth == 0 || err == errBudget {
				return err
			}
			w.skipError(next.path, err)
		}
	}
	return nil
}

func (w *walker) scanDir(ctx context.Context, current pendingDir) error {
	here, err := w.root.OpenRoot(current.path)
	if err != nil {
		return err
	}
	defer here.Close()
	dir, err := here.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	info, err := dir.Stat()
	if err != nil {
		return err
	}
	id := identity(info)
	if current.depth > 0 && id != current.id {
		w.skip(current.path, "changed")
		return nil
	}
	if w.seen[id] {
		w.skip(current.path, "visited")
		return nil
	}
	w.seen[id] = true
	return scan(ctx, dir, func(name string) error {
		if w.result.ScannedCount >= w.budget {
			return errBudget
		}
		w.result.ScannedCount++
		if !utf8.ValidString(name) {
			return nil
		}
		path := filepath.Join(current.path, name)
		if w.root.protected(info, name) {
			w.skip(path, "tcc")
			return nil
		}
		meta, err := w.root.LstatIn(here, path)
		if err != nil {
			w.skipError(path, err)
			return nil
		}
		if meta.IsDir() && !w.opts.IncludeIgnored && ignored(name) {
			w.skip(path, "ignored")
			return nil
		}
		if !w.opts.IncludeHidden && strings.HasPrefix(name, ".") {
			if meta.IsDir() {
				w.skip(path, "hidden")
			}
			return nil
		}
		if rank := w.match.rank(path); rank != noMatch {
			if len(w.best) == w.opts.Limit {
				w.result.hit("results")
			}
			w.best.keep(candidate{rank, current.depth, strings.ToLower(path), path, meta}, w.opts.Limit)
		}
		// A package is one entry here as in a listing: what is inside belongs
		// to the app or document. Searching in one takes choosing it as root.
		if meta.IsDir() && kind(meta) != "package" {
			if current.depth >= maxDepth {
				w.result.hit("depth")
				w.skip(path, "depth")
			} else {
				w.queue = append(w.queue, pendingDir{path, identity(meta), current.depth + 1})
			}
		}
		return nil
	})
}
