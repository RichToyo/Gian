package search

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"unicode"
	"unicode/utf16"
)

// TextRange represents inclusive start and exclusive end UTF-16 code unit offsets
// into the returned original text or snippet (never into case-folded text).
type TextRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

// foldedUnit maps one lowercased rune back to its original UTF-16 span in the source string.
type foldedUnit struct {
	r         rune
	origStart int // inclusive UTF-16 code unit offset in original text
	origEnd   int // exclusive UTF-16 code unit offset in original text
}

// foldWithUTF16Map lowers text rune-by-rune while preserving exact UTF-16 offsets
// into the original string, even across multi-unit UTF-16 surrogates (emojis) and
// Unicode case mappings whose byte or rune lengths differ (P1-03).
func foldWithUTF16Map(s string) []foldedUnit {
	units := make([]foldedUnit, 0, len(s))
	u16Pos := 0
	for _, origRune := range s {
		u16Len := utf16.RuneLen(origRune)
		if u16Len < 1 {
			u16Len = 1
		}
		origStart := u16Pos
		origEnd := u16Pos + u16Len
		u16Pos = origEnd

		lowered := strings.ToLower(string(origRune))
		for _, lr := range lowered {
			// Skip combining dot above produced by Turkish capital I-with-dot (U+0130 -> 'i' + U+0307)
			// if matching plain ASCII 'i', keeping offsets aligned to the original rune.
			if lr == '\u0307' && origRune == '\u0130' {
				continue
			}
			units = append(units, foldedUnit{
				r:         lr,
				origStart: origStart,
				origEnd:   origEnd,
			})
		}
	}
	return units
}

func foldQueryRunes(q string) []rune {
	var out []rune
	for _, r := range strings.TrimSpace(q) {
		for _, lr := range strings.ToLower(string(r)) {
			if lr == '\u0307' && r == '\u0130' {
				continue
			}
			out = append(out, lr)
		}
	}
	return out
}

// FindLiteralUTF16Ranges finds non-overlapping case-insensitive literal occurrences of query
// in original, returning exact UTF-16 code unit ranges into original (bounded by maxHits if > 0).
func FindLiteralUTF16Ranges(original, query string, maxHits int) []TextRange {
	needle := foldQueryRunes(query)
	if len(needle) == 0 || original == "" {
		return []TextRange{}
	}
	hay := foldWithUTF16Map(original)
	if len(hay) < len(needle) {
		return []TextRange{}
	}

	out := []TextRange{}
	for i := 0; i <= len(hay)-len(needle); {
		matched := true
		for j := 0; j < len(needle); j++ {
			if hay[i+j].r != needle[j] {
				matched = false
				break
			}
		}
		if matched {
			out = append(out, TextRange{
				Start: hay[i].origStart,
				End:   hay[i+len(needle)-1].origEnd,
			})
			if maxHits > 0 && len(out) >= maxHits {
				break
			}
			i += len(needle)
		} else {
			i++
		}
	}
	return out
}

// BuildPlainSnippet builds a plain-text display window (no raw HTML/<mark> tags!) around the
// first match and returns adjusted UTF-16 ranges indexing the returned snippet.
// Completely panic-safe even when len(query) > maxRunes (e.g., 162..256 code point queries, P1-03).
func BuildPlainSnippet(original, query string, maxRunes int) (string, []TextRange) {
	if maxRunes <= 0 {
		maxRunes = 160
	}
	if original == "" {
		return "", []TextRange{}
	}
	// Normalize line breaks to single spaces without collapsing single spaces so offsets stay crisp.
	clean := strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '\t' {
			return ' '
		}
		return r
	}, original)

	origRanges := FindLiteralUTF16Ranges(clean, query, 8)
	runes := []rune(clean)
	if len(runes) <= maxRunes {
		return clean, origRanges
	}

	// Determine rune window centered safely on the first match (or start if no match).
	winStart := 0
	if len(origRanges) > 0 {
		matchStartRune := utf16OffsetToRuneIndex(runes, origRanges[0].Start)
		matchEndRune := utf16OffsetToRuneIndex(runes, origRanges[0].End)
		matchLen := matchEndRune - matchStartRune
		if matchLen < 0 {
			matchLen = 0
		}
		if matchLen >= maxRunes {
			// Query is longer than snippet window: anchor at matchStartRune, never subtract negative padding!
			winStart = matchStartRune
		} else {
			pad := (maxRunes - matchLen) / 2
			winStart = matchStartRune - pad
			if winStart < 0 {
				winStart = 0
			}
		}
	}
	winEnd := winStart + maxRunes
	if winEnd > len(runes) {
		winEnd = len(runes)
		winStart = winEnd - maxRunes
		if winStart < 0 {
			winStart = 0
		}
	}

	prefix := ""
	if winStart > 0 {
		prefix = "..."
	}
	suffix := ""
	if winEnd < len(runes) {
		suffix = "..."
	}
	snippet := prefix + string(runes[winStart:winEnd]) + suffix

	winStartU16 := utf16LenRunes(runes[:winStart])
	winEndU16 := utf16LenRunes(runes[:winEnd])
	prefixU16 := len(prefix) // ASCII "..." is 3 UTF-16 code units

	adjusted := []TextRange{}
	for _, r := range origRanges {
		if r.End <= winStartU16 || r.Start >= winEndU16 {
			continue
		}
		s := max(r.Start, winStartU16) - winStartU16 + prefixU16
		e := min(r.End, winEndU16) - winStartU16 + prefixU16
		if e > s {
			adjusted = append(adjusted, TextRange{Start: s, End: e})
		}
	}
	return snippet, adjusted
}

func utf16OffsetToRuneIndex(runes []rune, u16Offset int) int {
	pos := 0
	for i, r := range runes {
		if pos >= u16Offset {
			return i
		}
		l := utf16.RuneLen(r)
		if l < 1 {
			l = 1
		}
		pos += l
	}
	return len(runes)
}

func utf16LenRunes(runes []rune) int {
	n := 0
	for _, r := range runes {
		l := utf16.RuneLen(r)
		if l < 1 {
			l = 1
		}
		n += l
	}
	return n
}

func normalizeText(s string) string {
	var b strings.Builder
	inSpace := true
	for _, r := range s {
		if unicode.IsSpace(r) {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		inSpace = false
		for _, lr := range strings.ToLower(string(r)) {
			if lr == '\u0307' && r == '\u0130' {
				continue
			}
			b.WriteRune(lr)
		}
	}
	return strings.TrimSpace(b.String())
}

func computeTextRevision(title, body string) string {
	sum := sha256.Sum256([]byte(title + "\x00" + body))
	return hex.EncodeToString(sum[:])
}

func escapeLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}
