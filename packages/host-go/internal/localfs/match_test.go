package localfs

import (
	"testing"
)

func TestRankNames(t *testing.T) {
	for _, c := range []struct {
		query, path string
		want        int
	}{
		{"notes.md", "a/Notes.md", rankExact},
		{"notes", "a/Notes.md", rankExact},
		{" Notes ", "a/notes", rankExact},
		{"not", "a/Notes.md", rankPrefix},
		{"view", "a/FilesView.tsx", rankWord},
		{"view", "a/files-view.tsx", rankWord},
		{"view", "a/files_view 2", rankWord},
		{"tsx", "a/FilesView.tsx", rankWord},
		{"server", "a/HTTPServer", rankWord},
		{"2026", "a/report2026", rankWord},
		{"fv", "a/FilesView.tsx", rankInitials},
		{"fvt", "a/files-view.tsx", rankInitials},
		{"hs", "a/HTTPServer", rankInitials},
		{"iew", "a/FilesView.tsx", rankPart},
		{"f", "a/leaf", rankPart},
		{"view files", "a/FilesView.tsx", rankWord},
		{"files iew", "a/FilesView.tsx", rankPart},
		{"files other", "a/FilesView.tsx", noMatch},
		// Only the name counts, not the folder it is in.
		{"docs", "docs/readme", noMatch},
		{"docs", "docs", rankExact},
		{"docs/r", "docs/readme", rankWord},
		{"ocs/r", "docs/readme", rankPart},
		{"docs/r", "docs/deep/readme", noMatch},
		{"docs/readme", "docs/readme", rankExact},
		{"docs/", "a/docs/readme", rankWord},
		// Letters whose lower case has another length, emoji, line breaks.
		{"i", "\u0130stanbul", rankPrefix},
		{"plan", "\u0130 plan", rankWord},
		{"plan", "\U0001F4C4 plan\nold.txt", rankWord},
		{"old", "\U0001F4C4 plan\nold.txt", rankWord},
		{"xx", "a/FilesView.tsx", noMatch},
	} {
		if got := newMatcher(c.query).rank(c.path); got != c.want {
			t.Errorf("%q in %q: rank %d, want %d", c.query, c.path, got, c.want)
		}
	}
	// The same accent, composed in the query and decomposed on disk.
	composed, decomposed := "\u00fcber", "u\u0308ber"
	if got := newMatcher(composed).rank("U\u0308ber.txt"); got != noMatch {
		t.Fatalf("one form: %d", got)
	}
	for _, name := range []string{"U\u0308ber.txt", "\u00dcber.txt"} {
		if got := newMatcher(composed, decomposed).rank(name); got != rankExact {
			t.Fatalf("two forms, %q: %d", name, got)
		}
	}
}
