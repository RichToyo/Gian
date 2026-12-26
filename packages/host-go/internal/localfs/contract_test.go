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

func TestListHomeAndPackages(t *testing.T) {
	home := t.TempDir()
	fixture(t, home, ".hidden", "folder/item", "note")
	suffixes := []string{"app", "bundle", "framework", "pkg", "xcodeproj", "xcworkspace", "rtfd",
		"pages", "numbers", "key", "photoslibrary", "playground", "kext", "prefPane", "APP"}
	for i, suffix := range suffixes {
		fixture(t, home, fmt.Sprintf("package%d.%s/item", i, suffix))
	}
	got, err := list(t.Context(), home, "", true, 100, "")
	if err != nil || got.Path != home || len(got.Entries) != len(suffixes)+3 {
		t.Fatalf("default home: %+v, %v", got, err)
	}
	for _, e := range got.Entries {
		want := "package"
		switch e.Name {
		case "folder":
			want = "folder"
		case "note", ".hidden":
			want = "file"
		}
		if e.Kind != want || e.Hidden != (e.Name == ".hidden") {
			t.Fatalf("entry: %+v", e)
		}
	}
}

func TestLinkHintsAndConfinement(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	fixture(t, root, "folder/note")
	fixture(t, outside, "escaped")
	links := map[string]struct {
		target string
		dir    *bool
	}{
		"dir.app":  {"folder", new(true)},
		"file":     {filepath.Join(root, "folder", "note"), new(false)},
		"chain":    {"dir.app/note", new(false)},
		"broken":   {"missing", nil},
		"cycle":    {"cycle", nil},
		"external": {outside, nil},
		"indirect": {"external/escaped", nil},
		"parent":   {"..", nil},
	}
	for name, link := range links {
		if err := os.Symlink(link.target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	got, err := List(t.Context(), root, false, 100, "")
	if err != nil || len(got.Entries) != len(links)+1 {
		t.Fatalf("links: %+v, %v", got, err)
	}
	for _, e := range got.Entries {
		if e.Name == "folder" {
			continue
		}
		want := links[e.Name]
		if e.Kind != "link" || e.LinkTarget == nil || *e.LinkTarget != want.target ||
			(e.LinkIsDir == nil) != (want.dir == nil) || want.dir != nil && *e.LinkIsDir != *want.dir {
			t.Fatalf("link: %+v, want %+v", e, want)
		}
	}
	result, err := Search(t.Context(), SearchOptions{Root: root, Query: "escaped", Limit: 10})
	if err != nil || len(result.Matches) != 0 || result.ScannedCount != len(links)+2 {
		t.Fatalf("escaped root: %+v, %v", result, err)
	}
}

// Observe actual root operations, not just the matches left after filtering.
type observedRoot struct {
	pinned
	check func(string)
}

func (r observedRoot) Lstat(name string) (os.FileInfo, error) {
	r.check(name)
	return r.Root.Lstat(name)
}

func (r observedRoot) OpenRoot(name string) (*os.Root, error) {
	r.check(name)
	return r.pinned.OpenRoot(name)
}

func (r observedRoot) LstatIn(here *os.Root, path string) (os.FileInfo, error) {
	r.check(path)
	return r.pinned.LstatIn(here, path)
}

func (r observedRoot) Readlink(name string) (string, error) {
	r.check(name)
	return r.Root.Readlink(name)
}

func TestSearchHomePrivacyBeforeLookup(t *testing.T) {
	home := t.TempDir()
	protected := []string{"Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Library"}
	for _, name := range protected {
		fixture(t, home, name+"/sub/hit-private")
	}
	fixture(t, home, "safe/hit-public")
	for link, target := range map[string]string{
		"hit-direct": "Documents/sub", "hit-absolute": filepath.Join(home, "Library"),
		"hit-chain": "hit-direct/hit-private", "safe/hit-parent": "../DESKTOP",
	} {
		if err := os.Symlink(target, filepath.Join(home, link)); err != nil {
			t.Fatal(err)
		}
	}
	root, err := openDir(home)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	d := newDirectory(root, home)
	d.rootFS = observedRoot{pinned{root}, func(path string) {
		first, _, _ := strings.Cut(path, "/")
		for _, name := range protected {
			if strings.EqualFold(first, name) {
				t.Fatalf("probed protected path %q", path)
			}
		}
	}}
	opts := SearchOptions{Query: "hit", Limit: 100, IncludeHidden: true, IncludeIgnored: true}
	w := walker{opts: opts, root: d, budget: maxSearchScan}
	got, err := w.run(t.Context(), time.Now())
	if err != nil || got.Truncated || got.LimitHit || got.SkippedCount != len(protected) || len(got.Matches) != 5 {
		t.Fatalf("home: %+v, %v", got, err)
	}
	for _, e := range got.Matches {
		if e.IsSymlink && (e.LinkTarget == nil || e.LinkIsDir != nil) {
			t.Fatalf("unsafe link hint: %+v", e)
		}
	}
	for _, name := range protected {
		if !slices.Contains(got.Skipped, Skipped{filepath.Join(home, name), "tcc"}) {
			t.Fatalf("missing %s: %+v", name, got.Skipped)
		}
	}
	for _, path := range []string{"", "~", home, home + "/."} {
		opts.Root = path
		got, err := search(t.Context(), opts, maxSearchScan, home)
		if err != nil || got.SkippedCount != len(protected) || len(got.Matches) != 5 {
			t.Fatalf("root %q: %+v, %v", path, got, err)
		}
	}
	for _, path := range append(protected, "Documents/sub") {
		opts.Root = "~/" + path
		got, err := search(t.Context(), opts, maxSearchScan, home)
		if err != nil || got.SkippedCount != 0 {
			t.Fatalf("explicit root %q: %+v, %v", path, got, err)
		}
		checkNames(t, got.Matches, "hit-private")
	}
}

func TestSearchDoesNotEnterPackages(t *testing.T) {
	root := t.TempDir()
	fixture(t, root, "Hit.app/Contents/hit-inside", "hit.photoslibrary/originals/hit-inside", "folder/hit-outside")
	opts := SearchOptions{Query: "hit", Limit: 10, Root: root}
	got, err := Search(t.Context(), opts)
	if err != nil || got.Truncated || got.ScannedCount != 4 {
		t.Fatalf("packages: %+v %v", got, err)
	}
	checkNames(t, got.Matches, "Hit.app", "hit.photoslibrary", "hit-outside")
	opts.Root = filepath.Join(root, "Hit.app")
	if got, err = Search(t.Context(), opts); err != nil {
		t.Fatal(err)
	}
	checkNames(t, got.Matches, "hit-inside")
}

func TestSearchBreadthFirstWithinBudget(t *testing.T) {
	root := t.TempDir()
	// Whichever subtree the filesystem returns first, DFS would miss a sibling.
	fixture(t, root, "hit-root", "a/hit-a", "b/hit-b", "a/deep/hit-deeper", "b/deep/hit-deeper")
	opts := SearchOptions{Query: "hit", Limit: 10, Root: root}
	got, err := search(t.Context(), opts, 7, root)
	if err != nil || got.ScannedCount != 7 || !slices.Equal(got.Limits, []string{"entries"}) {
		t.Fatalf("budget: %+v %v", got, err)
	}
	checkNames(t, got.Matches, "hit-root", "hit-a", "hit-b")
}

func TestSearchCancellationDuringWalk(t *testing.T) {
	path := t.TempDir()
	fixture(t, path, "a", "b", "c")
	root, err := openDir(path)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	d := newDirectory(root, path)
	d.rootFS = observedRoot{pinned{root}, func(name string) {
		if ctx.Err() != nil {
			t.Fatalf("filesystem access after cancellation: %q", name)
		}
		if name != "." {
			cancel()
		}
	}}
	w := walker{opts: SearchOptions{Query: "a", Limit: 1}, root: d, budget: maxSearchScan}
	if _, err := w.run(ctx, time.Now()); !errors.Is(err, context.Canceled) || w.result.ScannedCount != 1 {
		t.Fatalf("cancellation: %+v %v", w.result, err)
	}
}
