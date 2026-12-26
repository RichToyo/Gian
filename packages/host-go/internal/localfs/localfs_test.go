package localfs

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func fixture(t *testing.T, root string, files ...string) {
	t.Helper()
	for _, name := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("data"), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func checkNames(t *testing.T, entries []Entry, want ...string) {
	t.Helper()
	var names []string
	for _, e := range entries {
		if e.Name != filepath.Base(e.Path) || !filepath.IsAbs(e.Path) || e.ModTime.IsZero() {
			t.Fatalf("invalid metadata: %+v", e)
		}
		names = append(names, e.Name)
	}
	if !slices.Equal(names, want) {
		t.Fatalf("got names %v, want %v", names, want)
	}
}

func TestListOrderMetadataAndKeyset(t *testing.T) {
	root := t.TempDir()
	fixture(t, root, ".hidden", ".secret/in", "zoo/in", "Beta/in", "c", "Z", "a")
	first, err := List(t.Context(), root+"/./", false, 2, "")
	if err != nil || first.Path != root || !first.Truncated || first.NextCursor == "" {
		t.Fatalf("first page: %+v %v", first, err)
	}
	checkNames(t, first.Entries, "Beta", "zoo")
	if d := first.Entries[0]; !d.IsDir || d.IsRegular || d.HasChildren != nil {
		t.Fatalf("directory not lazy: %+v", d)
	}
	// Inserting before the cursor must not duplicate the previous last entry.
	fixture(t, root, "alpha/in")
	last, err := List(t.Context(), root, false, 3, first.NextCursor)
	if err != nil || last.Truncated || last.NextCursor != "" {
		t.Fatalf("last page: %+v %v", last, err)
	}
	checkNames(t, last.Entries, "a", "c", "Z")
	if f := last.Entries[0]; !f.IsRegular || f.IsDir || f.Size != 4 || f.HasChildren == nil || *f.HasChildren {
		t.Fatalf("wrong file metadata: %+v", f)
	}
	all, err := List(t.Context(), root, true, 10, "")
	if err != nil {
		t.Fatal(err)
	}
	checkNames(t, all.Entries, ".secret", "alpha", "Beta", "zoo", ".hidden", "a", "c", "Z")
	for _, bad := range []string{"bad!", first.NextCursor} {
		if _, err := List(t.Context(), root, true, 1, bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("bad or stale cursor: %v", err)
		}
	}
	if _, err := List(t.Context(), filepath.Join(root, "Beta"), false, 1, first.NextCursor); !errors.Is(err, ErrInvalid) {
		t.Fatalf("cross-directory cursor: %v", err)
	}
}

// Page by page the order is the one of a single page: folders, then files with
// packages among them, numbers by their value.
func TestListOrderAsInFinder(t *testing.T) {
	root := t.TempDir()
	fixture(t, root, "part 10/in", "Part 2/in", "app.app/in", "v1.10", "v1.9", "v1", "V1.9b", "007", "7", "8", "10", "z", "B")
	want := []string{"Part 2", "part 10", "007", "7", "8", "10", "app.app", "B", "v1", "v1.9", "V1.9b", "v1.10", "z"}
	for _, limit := range []int{1, 3, 100} {
		var all []Entry
		for cursor := ""; ; {
			page, err := List(t.Context(), root, false, limit, cursor)
			if err != nil {
				t.Fatal(err)
			}
			all = append(all, page.Entries...)
			if cursor = page.NextCursor; cursor == "" {
				break
			}
		}
		checkNames(t, all, want...)
	}
}

func TestListLargeDirectory(t *testing.T) {
	if testing.Short() {
		t.Skip("large fixture")
	}
	root := t.TempDir()
	for i := 49_999; i >= 0; i-- {
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("item-%05d", i)), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	cursor := ""
	for page := 0; page < 2; page++ {
		listing, err := List(t.Context(), root, false, 500, cursor)
		if err != nil || !listing.Truncated || listing.NextCursor == "" || len(listing.Entries) != 500 {
			t.Fatalf("page %d: %d entries, truncated=%t, err=%v", page, len(listing.Entries), listing.Truncated, err)
		}
		for i, e := range listing.Entries {
			if e.Name != fmt.Sprintf("item-%05d", page*500+i) {
				t.Fatalf("page %d item %d: %s", page, i, e.Name)
			}
		}
		cursor = listing.NextCursor
	}
	t.Logf("two pages from 50000 entries: %s", time.Since(start))
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
	defer cancel()
	start = time.Now()
	got, err := Search(ctx, SearchOptions{Root: root, Query: "item", Limit: 1})
	if err != nil || !got.Truncated || !got.LimitHit || !slices.Contains(got.Limits, "time") || got.ScannedCount >= 50_000 || time.Since(start) > time.Second {
		t.Fatalf("expected bounded partial search: %+v %v", got, err)
	}
}

func TestSymlinksAreLeaves(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	fixture(t, root, "folder/hit")
	fixture(t, other, "hit-outside")
	for name, target := range map[string]string{"folder/loop": root, "external": other, "broken": "missing"} {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	list, err := List(t.Context(), root, false, 10, "")
	if err != nil {
		t.Fatal(err)
	}
	checkNames(t, list.Entries, "folder", "broken", "external")
	for _, e := range list.Entries[1:] {
		if !e.IsSymlink || e.IsDir || e.IsRegular {
			t.Fatalf("followed symlink: %+v", e)
		}
		if _, err := List(t.Context(), e.Path, false, 1, ""); !errors.Is(err, ErrNotFolder) {
			t.Fatalf("accepted symlink root: %v", err)
		}
	}
	result, err := Search(t.Context(), SearchOptions{Root: root, Query: "hit", Limit: 10})
	if err != nil || result.Truncated || result.ScannedCount != 5 {
		t.Fatalf("search loop: %+v %v", result, err)
	}
	checkNames(t, result.Matches, "hit")
}

func TestPermissionDenied(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses filesystem permissions")
	}
	root := t.TempDir()
	fixture(t, root, "denied/hit-secret", "allowed/hit")
	denied := filepath.Join(root, "denied")
	if err := os.Chmod(denied, 0); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(denied, 0700)
	if _, err := List(t.Context(), denied, false, 5, ""); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("expected permission error, got %v", err)
	}
	list, err := List(t.Context(), root, false, 5, "")
	if err != nil {
		t.Fatal(err)
	}
	checkNames(t, list.Entries, "allowed", "denied")
	got, err := Search(t.Context(), SearchOptions{Root: root, Query: "hit", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	checkNames(t, got.Matches, "hit")
	if !slices.Contains(got.Skipped, Skipped{denied, "permission_denied"}) || got.LimitHit {
		t.Fatalf("missing denial: %+v", got)
	}
}

func TestRankingAndPathSegments(t *testing.T) {
	root := t.TempDir()
	fixture(t, root, "z/Hit", "a/HIT-list", "b/hits/note", "c/prehit", "d/withhit/tail")
	opts := SearchOptions{Root: root, Query: "hiT", Limit: 20}
	all, err := Search(t.Context(), opts)
	if err != nil || all.Truncated {
		t.Fatalf("complete search: %+v %v", all, err)
	}
	// Below a folder that matches, only what matches itself.
	checkNames(t, all.Matches, "Hit", "HIT-list", "hits", "prehit", "withhit")
	var ranks []int
	for _, e := range all.Matches {
		ranks = append(ranks, e.Rank)
	}
	if !slices.Equal(ranks, []int{rankExact, rankPrefix, rankPrefix, rankPart, rankPart}) {
		t.Fatalf("ranks: %v", ranks)
	}
	opts.Limit = 2
	top, err := Search(t.Context(), opts)
	if err != nil || !top.Truncated || !top.LimitHit || !slices.Equal(top.Limits, []string{"results"}) || top.ScannedCount != all.ScannedCount {
		t.Fatalf("top two: %+v %v", top, err)
	}
	checkNames(t, top.Matches, "Hit", "HIT-list")
	opts.Query = "hits/n"
	got, err := Search(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	checkNames(t, got.Matches, "note")
}

func TestSearchFiltersAndExplicitRoot(t *testing.T) {
	root := t.TempDir()
	fixture(t, root, "hit", ".hit", ".hidden/hit-2")
	dirs := []string{".git", "node_modules", ".next", "dist", "target", ".venv", "__pycache__", ".Trash", "Library/Caches", "Caches", ".cache"}
	for _, dir := range dirs {
		fixture(t, root, dir+"/hit-ignored")
	}
	opts := SearchOptions{Root: root, Query: "hit", Limit: 100}
	run := func() []Entry {
		got, err := Search(t.Context(), opts)
		if err != nil || got.Truncated {
			t.Fatalf("search: %+v %v", got, err)
		}
		return got.Matches
	}
	checkNames(t, run(), "hit")
	opts.IncludeHidden = true
	checkNames(t, run(), "hit", "hit-2", ".hit")
	opts.IncludeIgnored = true
	if n := len(run()); n != 3+len(dirs) {
		t.Fatalf("explicit ignored: %d", n)
	}
	opts = SearchOptions{Root: filepath.Join(root, ".git"), Query: "hit", Limit: 100}
	checkNames(t, run(), "hit-ignored")
	opts.Root = filepath.Join(root, "Library")
	checkNames(t, run())
}

func TestBudgetsCancellationAndValidation(t *testing.T) {
	root := t.TempDir()
	fixture(t, root, "a", "b", "c", strings.Repeat("d/", maxDepth+1)+"deep")
	opts := SearchOptions{Root: root, Query: "deep", Limit: 1}
	got, err := search(t.Context(), opts, 2, root)
	if err != nil || !got.Truncated || !got.LimitHit || !slices.Equal(got.Limits, []string{"entries"}) || got.ScannedCount != 2 || got.Matches == nil {
		t.Fatalf("scan cap: %+v %v", got, err)
	}
	got, err = Search(t.Context(), opts)
	if err != nil || !got.Truncated || !got.LimitHit || !slices.Contains(got.Limits, "depth") || len(got.Matches) > 0 {
		t.Fatalf("depth cap: %+v %v", got, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Search(ctx, opts); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled search: %v", err)
	}
	if _, err := List(ctx, root, false, 1, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled list: %v", err)
	}
	for _, path := range []string{"relative", root + "\x00"} {
		if _, err := List(t.Context(), path, false, 1, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("list path %q: %v", path, err)
		}
		opts.Root = path
		if _, err := Search(t.Context(), opts); !errors.Is(err, ErrInvalid) {
			t.Fatalf("search path %q: %v", path, err)
		}
	}
}
