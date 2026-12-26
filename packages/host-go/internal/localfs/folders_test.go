package localfs

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Names as people have them. Each one is listed, found and opened as it is.
func TestUnusualNames(t *testing.T) {
	root := t.TempDir()
	names := []string{"two  words", " starts with a space", "line\nbreak", "tab\there", "party \U0001F389\U0001F469\u200D\U0001F4BB", "caf\u00e9", "#50% off?&x=1", `quote"back\slash`, "-rf", "..almost"}
	for _, name := range names {
		fixture(t, root, name+"/note "+name)
	}
	list, err := List(t.Context(), root, true, 100, "")
	if err != nil || len(list.Entries) != len(names) {
		t.Fatalf("%d entries, %v", len(list.Entries), err)
	}
	for _, e := range list.Entries {
		if !slices.Contains(names, e.Name) || e.Kind != "folder" {
			t.Fatalf("entry %+v", e)
		}
		inside, err := List(t.Context(), e.Path, true, 100, "")
		if err != nil {
			t.Fatal(err)
		}
		checkNames(t, inside.Entries, "note "+e.Name)
		found, err := Search(t.Context(), SearchOptions{Root: root, Query: e.Name, IncludeHidden: true, Limit: 10})
		if err != nil || len(found.Matches) == 0 || found.Matches[0].Path != e.Path {
			t.Fatalf("search %q: %+v, %v", e.Name, found.Matches, err)
		}
	}
}

// Folders can be nested deeper than a path may be long. The search goes there
// and comes back; nothing it meets on the way ends it.
func TestVeryLongPaths(t *testing.T) {
	path := t.TempDir()
	root, err := os.OpenRoot(path)
	if err != nil {
		t.Fatal(err)
	}
	long := strings.Repeat("n", 255)
	at := root
	for range 8 {
		if err := at.Mkdir(long, 0700); err != nil {
			t.Fatal(err)
		}
		next, err := at.OpenRoot(long)
		at.Close()
		if err != nil {
			t.Fatal(err)
		}
		at = next
	}
	if err := at.WriteFile("deep hit", nil, 0600); err != nil {
		t.Fatal(err)
	}
	at.Close()
	fixture(t, path, "hit")
	got, err := Search(t.Context(), SearchOptions{Root: path, Query: "hit", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if got.Matches[0].Path != filepath.Join(path, "hit") || got.ScannedCount < 3 {
		t.Fatalf("%+v", got)
	}
	// Such a path can't be opened by its name, and says so instead of failing in another way.
	tooLong := filepath.Join(path, strings.Repeat(long+"/", 8))
	if _, err := List(t.Context(), tooLong, false, 10, ""); err == nil || errors.Is(err, ErrInvalid) {
		t.Fatalf("too long a path: %v", err)
	}
}

// A folder that goes away while a search is in it takes nothing else with it.
func TestFolderVanishes(t *testing.T) {
	path := t.TempDir()
	fixture(t, path, "a/hit", "b/hit", "c/hit")
	root, err := openDir(path)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	d := newDirectory(root, path)
	d.rootFS = observedRoot{pinned{root}, func(name string) {
		if name == "a" || name == "b" {
			os.RemoveAll(filepath.Join(path, "c"))
		}
	}}
	w := walker{opts: SearchOptions{Query: "hit", Limit: 10}, root: d, budget: maxSearchScan}
	got, err := w.run(t.Context(), time.Now())
	if err != nil || len(got.Matches) != 2 || got.LimitHit {
		t.Fatalf("%+v, %v", got, err)
	}
	if _, err := List(t.Context(), filepath.Join(path, "c"), false, 10, ""); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a folder that is gone: %v", err)
	}
}

// Between finding a folder and opening it, a link to another one takes its place.
func TestFolderExchanged(t *testing.T) {
	path := t.TempDir()
	fixture(t, path, "a/hit-a", "b/hit-b")
	root, err := openDir(path)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	d, looks := newDirectory(root, path), 0
	d.rootFS = observedRoot{pinned{root}, func(name string) {
		if name != "a" {
			return
		}
		if looks++; looks == 2 {
			if err := errors.Join(os.RemoveAll(filepath.Join(path, "a")), os.Symlink("b", filepath.Join(path, "a"))); err != nil {
				t.Fatal(err)
			}
		}
	}}
	w := walker{opts: SearchOptions{Query: "hit", Limit: 10}, root: d, budget: maxSearchScan}
	got, err := w.run(t.Context(), time.Now())
	if err != nil || !slices.Equal(got.Skipped, []Skipped{{filepath.Join(path, "a"), "changed"}}) {
		t.Fatalf("%+v, %v", got, err)
	}
	checkNames(t, got.Matches, "hit-b")
	if got.Matches[0].Path != filepath.Join(path, "b/hit-b") {
		t.Fatalf("found through the link: %s", got.Matches[0].Path)
	}
}

// A name is found however its accents are written on disk.
func TestSearchBothSpellings(t *testing.T) {
	root := t.TempDir()
	fixture(t, root, "r\u00e9sum\u00e9.txt", "re\u0301sume\u0301 old.txt")
	got, err := Search(t.Context(), SearchOptions{Root: root, Query: "r\u00e9sum\u00e9", Decomposed: "re\u0301sume\u0301", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	checkNames(t, got.Matches, "r\u00e9sum\u00e9.txt", "re\u0301sume\u0301 old.txt")
}

// 100,000 files in 1,110 folders: all of them are looked at, the last one is found.
func TestSearchHundredThousandFiles(t *testing.T) {
	if testing.Short() {
		t.Skip("large fixture")
	}
	root := t.TempDir()
	for folder := range 1000 {
		dir := filepath.Join(root, fmt.Sprintf("year %d/month %d/day %d", folder%10, folder%100, folder))
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		for file := range 100 {
			if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("report %d-%d.txt", folder, file)), nil, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	for query, want := range map[string]int{"report 999-99": 1, "report": 200, "invoice": 0} {
		got, err := Search(t.Context(), SearchOptions{Root: root, Query: query, Limit: 200})
		if err != nil || len(got.Matches) != want || got.ScannedCount != 101_110 || slices.Contains(got.Limits, "entries") || slices.Contains(got.Limits, "time") {
			t.Fatalf("%q: %d matches of %d, limits %v, %v", query, len(got.Matches), got.ScannedCount, got.Limits, err)
		}
		t.Logf("%q: %d ms", query, got.ElapsedMs)
	}
}
