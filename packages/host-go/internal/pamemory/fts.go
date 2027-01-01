package pamemory

import (
	"strings"
	"unicode"
)

// isCJKRune reports whether r belongs to Han, Hiragana, Katakana, or Hangul
// scripts where contiguous characters lack whitespace boundaries.
func isCJKRune(r rune) bool {
	switch {
	case r >= 0x3400 && r <= 0x4DBF:
		return true // CJK Unified Ideographs Extension A
	case r >= 0x4E00 && r <= 0x9FFF:
		return true // CJK Unified Ideographs
	case r >= 0xF900 && r <= 0xFAFF:
		return true // CJK Compatibility Ideographs
	case r >= 0x20000 && r <= 0x2CEAF:
		return true // CJK Unified Ideographs Extensions B-F
	case r >= 0x3040 && r <= 0x309F:
		return true // Hiragana
	case r >= 0x30A0 && r <= 0x30FF:
		return true // Katakana
	case r >= 0xAC00 && r <= 0xD7AF:
		return true // Hangul Syllables
	default:
		return false
	}
}

func isWordRune(r rune) bool {
	return (unicode.IsLetter(r) && !isCJKRune(r)) || unicode.IsDigit(r)
}

// SegmentTextForFTS produces deterministic, whitespace-separated tokens for
// SQLite FTS5 indexing across both English/Latin words and CJK scripts.
// Contiguous CJK runs emit unigrams and adjacent bigrams so single-character,
// two-character, and multi-character CJK queries all match with order precision.
func SegmentTextForFTS(raw string) string {
	var tokens []string
	var latinBuf strings.Builder
	var cjkBuf []rune

	flushLatin := func() {
		if latinBuf.Len() == 0 {
			return
		}
		tokens = append(tokens, latinBuf.String())
		latinBuf.Reset()
	}
	flushCJK := func() {
		if len(cjkBuf) == 0 {
			return
		}
		for _, r := range cjkBuf {
			tokens = append(tokens, string(r))
		}
		for i := 0; i+1 < len(cjkBuf); i++ {
			tokens = append(tokens, string([]rune{cjkBuf[i], cjkBuf[i+1]}))
		}
		cjkBuf = cjkBuf[:0]
	}

	for _, r := range raw {
		switch {
		case isCJKRune(r):
			flushLatin()
			cjkBuf = append(cjkBuf, r)
		case isWordRune(r):
			flushCJK()
			latinBuf.WriteRune(unicode.ToLower(r))
		default:
			flushLatin()
			flushCJK()
		}
	}
	flushLatin()
	flushCJK()
	return strings.Join(tokens, " ")
}

// BuildFTSMatchQuery parses an arbitrary user query into an injection-safe FTS5
// MATCH expression plus the underlying normalized query tokens. All FTS5 syntax
// characters and boolean operators (AND, OR, NOT, NEAR, quotes, wildcards,
// column prefixes, parentheses, minus) are safely neutralized by tokenization
// and double-quote escaping.
func BuildFTSMatchQuery(raw string) (string, []string) {
	var tokens []string
	var latinBuf strings.Builder
	var cjkBuf []rune

	flushLatin := func() {
		if latinBuf.Len() == 0 {
			return
		}
		tokens = append(tokens, latinBuf.String())
		latinBuf.Reset()
	}
	flushCJK := func() {
		if len(cjkBuf) == 0 {
			return
		}
		if len(cjkBuf) == 1 {
			tokens = append(tokens, string(cjkBuf[0]))
		} else {
			for i := 0; i+1 < len(cjkBuf); i++ {
				tokens = append(tokens, string([]rune{cjkBuf[i], cjkBuf[i+1]}))
			}
		}
		cjkBuf = cjkBuf[:0]
	}

	for _, r := range raw {
		switch {
		case isCJKRune(r):
			flushLatin()
			cjkBuf = append(cjkBuf, r)
		case isWordRune(r):
			flushCJK()
			latinBuf.WriteRune(unicode.ToLower(r))
		default:
			flushLatin()
			flushCJK()
		}
	}
	flushLatin()
	flushCJK()

	if len(tokens) == 0 {
		return "", nil
	}

	deduped := make([]string, 0, len(tokens))
	seen := make(map[string]struct{}, len(tokens))
	quoted := make([]string, 0, len(tokens))
	for _, tok := range tokens {
		if _, dup := seen[tok]; dup {
			continue
		}
		seen[tok] = struct{}{}
		deduped = append(deduped, tok)
		quoted = append(quoted, `"`+strings.ReplaceAll(tok, `"`, `""`)+`"`)
	}
	return strings.Join(quoted, " "), deduped
}

// matchesSegmentedTokens reports whether all query tokens appear in the
// segmented token stream of a claim (used for historical non-FTS inspection).
func matchesSegmentedTokens(c Claim, queryTokens []string) bool {
	if len(queryTokens) == 0 {
		return true
	}
	combined := SegmentTextForFTS(strings.Join([]string{c.Subject, c.Scope, string(c.Kind), c.Content}, " "))
	tokenSet := make(map[string]struct{})
	for _, tok := range strings.Fields(combined) {
		tokenSet[tok] = struct{}{}
	}
	for _, qt := range queryTokens {
		if _, ok := tokenSet[qt]; !ok {
			return false
		}
	}
	return true
}
