package localfs

import (
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

// How well a name fits, best first. The web merges the results of several
// roots by these numbers.
const (
	rankExact    = iota // the whole name, with or without its extension
	rankPrefix          // its beginning
	rankWord            // the beginning of a word in it
	rankInitials        // the first letters of its words
	rankPart            // any other part
	noMatch      = -1
)

// A matcher finds names. A query with a slash also says in which folder; one
// of several words needs all of them. Forms holds the same query as it may be
// spelled on disk: Unicode has two ways to write a letter with an accent.
type matcher struct{ forms []string }

func newMatcher(forms ...string) matcher {
	var m matcher
	for _, form := range forms {
		if form = lower(strings.TrimSpace(form)); form != "" {
			m.forms = append(m.forms, form)
		}
	}
	return m
}

func lower(s string) string { return strings.Map(unicode.ToLower, s) }

func (m matcher) rank(path string) int {
	best := noMatch
	for _, form := range m.forms {
		rank := noMatch
		if strings.Contains(form, "/") {
			rank = rankPath(lower(path), form)
		} else {
			rank = rankName(filepath.Base(path), form)
		}
		if rank != noMatch && (best == noMatch || rank < best) {
			best = rank
		}
	}
	return best
}

func rankName(name, query string) int {
	folded := lower(name)
	if rank := rankText(name, folded, query); rank != noMatch {
		return rank
	}
	words := strings.Fields(query)
	if len(words) < 2 {
		return noMatch
	}
	worst := rankPrefix
	for _, word := range words {
		rank := rankText(name, folded, word)
		if rank == noMatch {
			return noMatch
		}
		worst = max(worst, rank)
	}
	return worst
}

func rankText(name, folded, query string) int {
	switch {
	case folded == query || strings.TrimSuffix(folded, filepath.Ext(folded)) == query:
		return rankExact
	case strings.HasPrefix(folded, query):
		return rankPrefix
	}
	// A few letters change their length in lower case. Capitals then don't
	// tell where a word begins, the rest still does.
	if len(folded) != len(name) {
		name = folded
	}
	rank := noMatch
	for at := 0; at < len(folded); at++ {
		found := strings.Index(folded[at:], query)
		if found < 0 {
			break
		}
		at += found
		if wordStart(name, at) {
			return rankWord
		}
		rank = rankPart
	}
	// One letter would find nearly everything.
	if utf8.RuneCountInString(query) > 1 && strings.Contains(initials(name), query) {
		return rankInitials
	}
	return rank
}

// The path below the root has to end in what follows the last slash: "docs/n"
// finds notes in docs, not everything somewhere below them.
func rankPath(folded, query string) int {
	at := strings.LastIndex(folded, query)
	switch {
	case folded == query:
		return rankExact
	case at < 0 || strings.Contains(folded[at+len(query):], "/"):
		return noMatch
	case at == 0 || folded[at-1] == '/':
		return rankWord
	}
	return rankPart
}

func wordStart(name string, at int) bool {
	if at == 0 {
		return true
	}
	before, _ := utf8.DecodeLastRuneInString(name[:at])
	first, size := utf8.DecodeRuneInString(name[at:])
	if !letterOrDigit(first) {
		return false
	}
	next, _ := utf8.DecodeRuneInString(name[at+size:])
	return !letterOrDigit(before) || unicode.IsDigit(before) != unicode.IsDigit(first) ||
		unicode.IsUpper(first) && (!unicode.IsUpper(before) || unicode.IsLower(next))
}

func letterOrDigit(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || unicode.IsMark(r)
}

func initials(name string) string {
	var out strings.Builder
	for at, r := range name {
		if letterOrDigit(r) && wordStart(name, at) {
			out.WriteRune(unicode.ToLower(r))
		}
	}
	return out.String()
}
