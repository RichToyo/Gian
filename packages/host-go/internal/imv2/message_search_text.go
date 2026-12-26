package imv2

import (
	"slices"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	messageSearchMaxQueryRunes = 256
	// Trigrams of a long query past this many add nothing: the text itself is
	// compared anyway.
	messageSearchMaxTrigrams = 32

	messageSnippetRunes = 240
	// How much text comes before the first highlighted word.
	messageSnippetLead = 40
	// Highlights looked at per word when a long message is cut.
	messageSnippetMaxMatches = 200
)

// MessageSearchRange marks [Start, End) of a snippet in UTF-16 code units, the
// same convention as the session search (packages/shared/src/search.ts).
type MessageSearchRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

// displaySearchText is a message on one line: runs of white space become one
// space; control characters and invisible direction marks are left out.
func displaySearchText(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	space := false
	for _, r := range s {
		if unicode.IsSpace(r) {
			space = b.Len() > 0
			continue
		}
		if unicode.IsControl(r) || invisibleSearchRune(r) {
			continue
		}
		if space {
			b.WriteByte(' ')
			space = false
		}
		b.WriteRune(r)
	}
	return b.String()
}

// invisibleSearchRune covers the zero-width space, the word joiner, the byte
// order mark and the bidirectional controls. The zero-width joiner stays: it
// holds emoji together.
func invisibleSearchRune(r rune) bool {
	return r == 0x200B || r == 0x2060 || r == 0xFEFF || r >= 0x202A && r <= 0x202E || r >= 0x2066 && r <= 0x2069
}

// foldSearchRune ignores case and the full-width forms of ASCII. It maps one
// rune to one rune, so an offset in folded text is one in the text itself.
func foldSearchRune(r rune) rune {
	if r >= 0xFF01 && r <= 0xFF5E {
		r -= 0xFEE0
	}
	if r < utf8.RuneSelf {
		if r >= 'A' && r <= 'Z' {
			r += 'a' - 'A'
		}
		return r
	}
	return unicode.ToLower(unicode.ToUpper(r))
}

func foldSearchText(s string) string { return strings.Map(foldSearchRune, s) }

// parseMessageSearchTerms splits a query into the folded texts a message must
// contain, all of them, in any order. Words between double quotes are one text
// (`"release notes"`). Nothing else has a meaning: every other character is
// looked for as it is.
func parseMessageSearchTerms(query string) []string {
	text := foldSearchText(displaySearchText(query))
	var terms []string
	add := func(term string) {
		if term = strings.TrimSpace(term); term != "" && !slices.Contains(terms, term) {
			terms = append(terms, term)
		}
	}
	for text != "" {
		if text[0] == '"' {
			// A closing quote ends a word; `5" screen` has none.
			if end := closingSearchQuote(text[1:]); end > 0 {
				add(text[1 : 1+end])
				text = strings.TrimLeft(text[2+end:], " ")
				continue
			}
		}
		word, rest, _ := strings.Cut(text, " ")
		add(word)
		text = strings.TrimLeft(rest, " ")
	}
	return terms
}

func closingSearchQuote(s string) int {
	for from := 0; ; {
		i := strings.IndexByte(s[from:], '"')
		if i < 0 {
			return -1
		}
		i += from
		if i+1 == len(s) || s[i+1] == ' ' {
			return i
		}
		from = i + 1
	}
}

// messageSearchMatch is the FTS5 expression for the terms: every trigram of
// every term, each one as a quoted string, so nothing a person types is read
// as FTS5 syntax. It is "" when no term has three characters.
func messageSearchMatchExpr(terms []string) string {
	var grams []string
	seen := make(map[string]bool)
	for _, term := range terms {
		runes := []rune(term)
		for i := 0; i+3 <= len(runes); i++ {
			gram := string(runes[i : i+3])
			if !seen[gram] {
				seen[gram] = true
				grams = append(grams, gram)
			}
		}
	}
	if len(grams) > messageSearchMaxTrigrams {
		some := make([]string, 0, messageSearchMaxTrigrams)
		for i := range messageSearchMaxTrigrams {
			some = append(some, grams[i*(len(grams)-1)/(messageSearchMaxTrigrams-1)])
		}
		grams = some
	}
	for i, gram := range grams {
		grams[i] = `"` + strings.ReplaceAll(gram, `"`, `""`) + `"`
	}
	return strings.Join(grams, " AND ")
}

func containsAllSearchTerms(folded string, terms []string) bool {
	for _, term := range terms {
		if !strings.Contains(folded, term) {
			return false
		}
	}
	return true
}

type runeSpan struct{ start, end, term int }

// messageSnippet cuts the part of a message that shows the most terms, as
// plain text, and says where the terms are in it.
func messageSnippet(body string, terms []string) (string, []MessageSearchRange) {
	text := []rune(displaySearchText(body))
	spans := searchTermSpans(foldSearchText(string(text)), terms)
	start, end := snippetWindow(text, spans)

	var out strings.Builder
	units := 0
	if start > 0 {
		out.WriteString("…")
		units++
	}
	offsets := make([]int, end-start+1)
	for i, r := range text[start:end] {
		offsets[i] = units
		out.WriteRune(r)
		units += max(1, utf16.RuneLen(r))
	}
	offsets[end-start] = units
	if end < len(text) {
		out.WriteString("…")
	}

	ranges := []MessageSearchRange{}
	last := -1 // end of the last range, in runes of the window
	for _, span := range spans {
		from, to := wholeCharacters(text, span.start, span.end)
		from, to = max(from, start)-start, min(to, end)-start
		if from >= to {
			continue
		}
		if len(ranges) > 0 && from <= last {
			if to > last {
				ranges[len(ranges)-1].End, last = offsets[to], to
			}
			continue
		}
		ranges = append(ranges, MessageSearchRange{Start: offsets[from], End: offsets[to]})
		last = to
	}
	return out.String(), ranges
}

// searchTermSpans finds the terms in folded text, in reading order.
func searchTermSpans(folded string, terms []string) []runeSpan {
	var spans []runeSpan
	for t, term := range terms {
		size := utf8.RuneCountInString(term)
		at, runes := 0, 0
		for range messageSnippetMaxMatches {
			i := strings.Index(folded[at:], term)
			if i < 0 {
				break
			}
			runes += utf8.RuneCountInString(folded[at : at+i])
			spans = append(spans, runeSpan{start: runes, end: runes + size, term: t})
			at += i + len(term)
			runes += size
		}
	}
	slices.SortFunc(spans, func(a, b runeSpan) int {
		if a.start != b.start {
			return a.start - b.start
		}
		return b.end - a.end
	})
	return spans
}

func snippetWindow(text []rune, spans []runeSpan) (start, end int) {
	if len(text) <= messageSnippetRunes || len(spans) == 0 {
		end = min(len(text), messageSnippetRunes)
		_, end = wholeCharacters(text, 0, end)
		return 0, end
	}
	best, most := 0, 0
	for i, first := range spans {
		seen := make(map[int]bool)
		for _, span := range spans[i:] {
			if span.end > first.start+messageSnippetRunes-messageSnippetLead {
				break
			}
			seen[span.term] = true
		}
		if len(seen) > most {
			best, most = i, len(seen)
		}
	}
	first := spans[best].start
	start = max(0, first-messageSnippetLead)
	end = min(len(text), start+messageSnippetRunes)
	start = max(0, end-messageSnippetRunes)
	// Begin and end between words where there are any.
	if start > 0 {
		for i := start; i < first; i++ {
			if text[i-1] == ' ' {
				start = i
				break
			}
		}
	}
	if end < len(text) {
		for i := end; i > end-messageSnippetLead && i > first; i-- {
			if text[i] == ' ' {
				end = i
				break
			}
		}
	}
	return wholeCharacters(text, start, end)
}

// wholeCharacters widens [start, end) so that it does not cut an accent, a
// skin tone or a joined emoji off its character.
func wholeCharacters(text []rune, start, end int) (int, int) {
	inside := func(i int) bool {
		return i > 0 && i < len(text) && (extendsCharacter(text[i]) || text[i-1] == zeroWidthJoiner)
	}
	for inside(start) {
		start--
	}
	for inside(end) {
		end++
	}
	return start, end
}

const zeroWidthJoiner = 0x200D

func extendsCharacter(r rune) bool {
	return r >= 0x300 && (r == zeroWidthJoiner || r >= 0x1F3FB && r <= 0x1F3FF || r >= 0xE0020 && r <= 0xE007F || unicode.In(r, unicode.Mn, unicode.Me, unicode.Mc))
}
