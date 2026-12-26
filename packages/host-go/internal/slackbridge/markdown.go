package slackbridge

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// maxSlackMarkdownBlockChars stays safely below Slack's 12,000-character limit per markdown block.
const maxSlackMarkdownBlockChars = 11500

// MarkdownBlock represents a Slack Block Kit markdown block.
type MarkdownBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// BuildSlackMarkdownBlocks converts standard GFM Markdown into one or more Slack Block Kit
// markdown blocks, normalizing Slack's parser quirks outside fenced code blocks and splitting
// along paragraph/line boundaries when content exceeds maxSlackMarkdownBlockChars while
// keeping fenced code blocks intact.
func BuildSlackMarkdownBlocks(md string) []MarkdownBlock {
	normalized := normalizeNewlines(md)
	if strings.TrimSpace(normalized) == "" {
		return nil
	}
	normalized = normalizeMarkdownForSlackBlocks(normalized)
	chunks := splitMarkdownChunks(normalized, maxSlackMarkdownBlockChars)
	if len(chunks) == 0 {
		return nil
	}
	blocks := make([]MarkdownBlock, 0, len(chunks))
	for _, ch := range chunks {
		if strings.TrimSpace(ch) == "" {
			continue
		}
		blocks = append(blocks, MarkdownBlock{
			Type: "markdown",
			Text: ch,
		})
	}
	if len(blocks) == 0 {
		return nil
	}
	return blocks
}

func normalizeNewlines(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return s
}

// normalizeMarkdownForSlackBlocks applies minimal, reversible normalizations outside fenced
// code blocks so Slack's Block Kit markdown block parser preserves ordered list numbering and
// bold emphasis around inline code, symbols, and CJK punctuation.
func normalizeMarkdownForSlackBlocks(s string) string {
	segs := parseFencedSegments(s)
	var out strings.Builder
	for i, seg := range segs {
		if i > 0 {
			out.WriteByte('\n')
		}
		if seg.isCode {
			out.WriteString(seg.text)
			continue
		}
		norm := normalizeSlackOrderedLists(seg.text)
		norm = normalizeSlackBoldFlanking(norm)
		out.WriteString(norm)
	}
	return out.String()
}

// normalizeSlackOrderedLists works around two Slack Block Kit markdown block parser quirks:
//  1. Blank lines between consecutive ordered list items cause Slack to split the rich_text_list
//     and drop the start offset, resetting numbering back to 1.
//  2. Nested indented sub-lists (e.g. "   - ...") between ordered items or standalone ordered
//     items starting at N > 1 also cause Slack to emit a new rich_text_list with offset=None.
//
// For flat ordered lists starting at 1, blank lines between items are collapsed into a tight list.
// When an ordered list starts at N > 1 or has nested sub-lists between top-level items, top-level
// markers are escaped ("N\\.") so every displayed number stays accurate and consistently aligned.
func normalizeSlackOrderedLists(s string) string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))

	for i := 0; i < len(lines); {
		indent, startNum, delim, rest, ok := parseTopOrderedItem(lines[i])
		if !ok {
			out = append(out, lines[i])
			i++
			continue
		}

		// Collect the entire ordered list run starting at i.
		type runEntry struct {
			lineIdx   int
			isTopItem bool
			isBlank   bool
			isNested  bool
			indent    string
			num       int
			delim     byte
			rest      string
		}
		entries := []runEntry{{
			lineIdx:   i,
			isTopItem: true,
			indent:    indent,
			num:       startNum,
			delim:     delim,
			rest:      rest,
		}}
		topItemCount := 1
		lastTopPos := 0

		j := i + 1
		for j < len(lines) {
			if strings.TrimSpace(lines[j]) == "" {
				// Look ahead past blank lines to see if the ordered list run continues.
				k := j
				for k < len(lines) && strings.TrimSpace(lines[k]) == "" {
					k++
				}
				if k < len(lines) {
					if _, _, _, _, nextTop := parseTopOrderedItem(lines[k]); nextTop || isIndentedListContinuation(lines[k]) {
						for b := j; b < k; b++ {
							entries = append(entries, runEntry{lineIdx: b, isBlank: true})
						}
						j = k
						continue
					}
				}
				break
			}
			if ind, num, d, r, nextTop := parseTopOrderedItem(lines[j]); nextTop {
				lastTopPos = len(entries)
				topItemCount++
				entries = append(entries, runEntry{
					lineIdx:   j,
					isTopItem: true,
					indent:    ind,
					num:       num,
					delim:     d,
					rest:      r,
				})
				j++
				continue
			}
			if isIndentedListContinuation(lines[j]) {
				entries = append(entries, runEntry{
					lineIdx:  j,
					isNested: isNestedListItem(lines[j]),
				})
				j++
				continue
			}
			break
		}

		// Check whether any nested sub-list interrupts top-level ordered items (so an item N > 1
		// follows a nested list, which resets Slack's rich_text_list offset to 1).
		hasNestedBetweenItems := false
		if topItemCount > 1 {
			for idx := 1; idx < lastTopPos; idx++ {
				if entries[idx].isNested {
					hasNestedBetweenItems = true
					break
				}
			}
		}

		escapeMarkers := startNum > 1 || hasNestedBetweenItems
		for _, e := range entries {
			if e.isBlank {
				// Collapse blank lines inside the ordered list run.
				continue
			}
			if e.isTopItem && escapeMarkers {
				out = append(out, fmt.Sprintf("%s%d\\%c%s", e.indent, e.num, e.delim, e.rest))
				continue
			}
			out = append(out, lines[e.lineIdx])
		}
		i = j
	}

	return strings.Join(out, "\n")
}

func parseTopOrderedItem(line string) (indent string, num int, delim byte, rest string, ok bool) {
	spaces := 0
	for spaces < len(line) && line[spaces] == ' ' && spaces < 3 {
		spaces++
	}
	p := spaces
	digitStart := p
	for p < len(line) && line[p] >= '0' && line[p] <= '9' && p-digitStart < 9 {
		p++
	}
	if p == digitStart || p >= len(line) {
		return "", 0, 0, "", false
	}
	if line[p] != '.' && line[p] != ')' {
		return "", 0, 0, "", false
	}
	d := line[p]
	afterDelim := p + 1
	if afterDelim >= len(line) || (line[afterDelim] != ' ' && line[afterDelim] != '\t') {
		return "", 0, 0, "", false
	}
	n := 0
	for k := digitStart; k < p; k++ {
		n = n*10 + int(line[k]-'0')
	}
	return line[:spaces], n, d, line[afterDelim:], true
}

func isIndentedListContinuation(line string) bool {
	if strings.TrimSpace(line) == "" {
		return false
	}
	return strings.HasPrefix(line, "  ") || strings.HasPrefix(line, "\t")
}

func isNestedListItem(line string) bool {
	if !isIndentedListContinuation(line) {
		return false
	}
	trimmed := strings.TrimLeft(line, " \t")
	if len(trimmed) < 2 {
		return false
	}
	if (trimmed[0] == '-' || trimmed[0] == '*' || trimmed[0] == '+') && (trimmed[1] == ' ' || trimmed[1] == '\t') {
		return true
	}
	p := 0
	for p < len(trimmed) && trimmed[p] >= '0' && trimmed[p] <= '9' && p < 9 {
		p++
	}
	if p > 0 && p+1 < len(trimmed) && (trimmed[p] == '.' || trimmed[p] == ')') && (trimmed[p+1] == ' ' || trimmed[p+1] == '\t') {
		return true
	}
	return false
}

// normalizeSlackBoldFlanking fixes CommonMark/Slack flanking delimiter failures for **...**
// and ***...*** spans. Slack's Block Kit markdown parser only recognizes ASCII punctuation
// and whitespace for delimiter flanking, treating CJK characters and CJK punctuation as word
// characters. When a bold span begins or ends with punctuation/symbols (such as inline code
// backticks, currency signs, or quotes) directly adjacent to non-ASCII text or punctuation,
// inserting a single ASCII space outside the delimiter restores valid flanking.
func normalizeSlackBoldFlanking(s string) string {
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		if strings.Contains(line, "**") {
			lines[i] = normalizeSlackBoldFlankingLine(line)
		}
	}
	return strings.Join(lines, "\n")
}

func normalizeSlackBoldFlankingLine(line string) string {
	var out strings.Builder
	out.Grow(len(line) + 8)

	i := 0
	for i < len(line) {
		// Preserve backslash escapes verbatim.
		if line[i] == '\\' && i+1 < len(line) {
			out.WriteString(line[i : i+2])
			i += 2
			continue
		}
		// Preserve top-level inline code spans verbatim.
		if line[i] == '`' {
			end := scanInlineCodeSpanEnd(line, i)
			out.WriteString(line[i:end])
			i = end
			continue
		}
		if line[i] != '*' {
			out.WriteByte(line[i])
			i++
			continue
		}

		// Count consecutive '*'.
		starLen := 0
		for i+starLen < len(line) && line[i+starLen] == '*' {
			starLen++
		}
		if starLen != 2 && starLen != 3 {
			out.WriteString(line[i : i+starLen])
			i += starLen
			continue
		}

		delim := line[i : i+starLen]
		start := i + starLen
		if start >= len(line) {
			out.WriteString(delim)
			break
		}
		firstInner, _ := utf8.DecodeRuneInString(line[start:])
		if unicode.IsSpace(firstInner) {
			out.WriteString(delim)
			i = start
			continue
		}

		// Find matching closing delimiter of exact length starLen, skipping inline code spans.
		closeIdx := -1
		for pos := start; pos < len(line); {
			if line[pos] == '\\' && pos+1 < len(line) {
				pos += 2
				continue
			}
			if line[pos] == '`' {
				pos = scanInlineCodeSpanEnd(line, pos)
				continue
			}
			if line[pos] == '*' {
				runLen := 0
				for pos+runLen < len(line) && line[pos+runLen] == '*' {
					runLen++
				}
				if runLen == starLen && pos > start {
					prevRune, _ := utf8.DecodeLastRuneInString(line[:pos])
					if !unicode.IsSpace(prevRune) {
						closeIdx = pos
						break
					}
				}
				pos += runLen
				continue
			}
			pos++
		}

		if closeIdx < 0 {
			out.WriteString(delim)
			i = start
			continue
		}

		inner := line[start:closeIdx]
		afterClose := closeIdx + starLen
		lastInner, _ := utf8.DecodeLastRuneInString(inner)

		// Left-flanking guard: if inner starts with punctuation/symbol and the preceding
		// rune is neither whitespace nor ASCII punctuation, insert a space before opening delim.
		if isPunctOrSymbol(firstInner) && out.Len() > 0 {
			before, _ := utf8.DecodeLastRuneInString(out.String())
			if !unicode.IsSpace(before) && !isASCIIPunct(before) {
				out.WriteByte(' ')
			}
		}

		out.WriteString(delim)
		out.WriteString(inner)
		out.WriteString(delim)

		// Right-flanking guard: if inner ends with punctuation/symbol and the following
		// rune is neither whitespace nor ASCII punctuation, insert a space after closing delim.
		if isPunctOrSymbol(lastInner) && afterClose < len(line) {
			after, _ := utf8.DecodeRuneInString(line[afterClose:])
			if !unicode.IsSpace(after) && !isASCIIPunct(after) {
				out.WriteByte(' ')
			}
		}

		i = afterClose
	}

	return out.String()
}

// scanInlineCodeSpanEnd returns the byte index immediately after the inline code span
// starting at line[start] == '`'. If unclosed, it returns the end of the opening backtick run.
func scanInlineCodeSpanEnd(line string, start int) int {
	tickCount := 0
	for start+tickCount < len(line) && line[start+tickCount] == '`' {
		tickCount++
	}
	delim := line[start : start+tickCount]
	searchStart := start + tickCount
	for pos := searchStart; pos < len(line); {
		rel := strings.Index(line[pos:], delim)
		if rel < 0 {
			break
		}
		abs := pos + rel
		after := abs + tickCount
		if (abs == searchStart || line[abs-1] != '`') && (after == len(line) || line[after] != '`') {
			return after
		}
		pos = abs + 1
	}
	return searchStart
}

func isASCIIPunct(r rune) bool {
	return r < 0x80 && (unicode.IsPunct(r) || unicode.IsSymbol(r))
}

func isPunctOrSymbol(r rune) bool {
	return unicode.IsPunct(r) || unicode.IsSymbol(r)
}

type mdSegment struct {
	isCode     bool
	fenceChar  byte
	fenceLen   int
	fenceOpen  string
	fenceClose string
	text       string
}

func parseFencedSegments(s string) []mdSegment {
	lines := strings.Split(s, "\n")
	var segs []mdSegment
	var cur []string

	flushNormal := func() {
		if len(cur) == 0 {
			return
		}
		segs = append(segs, mdSegment{
			isCode: false,
			text:   strings.Join(cur, "\n"),
		})
		cur = nil
	}

	for i := 0; i < len(lines); i++ {
		if fChar, fLen, ok := parseFenceOpen(lines[i]); ok {
			flushNormal()
			openLine := lines[i]
			codeLines := []string{openLine}
			closed := false
			closeLine := strings.Repeat(string(fChar), fLen)
			for j := i + 1; j < len(lines); j++ {
				codeLines = append(codeLines, lines[j])
				if isFenceClose(lines[j], fChar, fLen) {
					closeLine = strings.TrimSpace(lines[j])
					i = j
					closed = true
					break
				}
			}
			if !closed {
				i = len(lines) - 1
			}
			segs = append(segs, mdSegment{
				isCode:     true,
				fenceChar:  fChar,
				fenceLen:   fLen,
				fenceOpen:  openLine,
				fenceClose: closeLine,
				text:       strings.Join(codeLines, "\n"),
			})
			continue
		}
		cur = append(cur, lines[i])
	}
	flushNormal()
	return segs
}

func parseFenceOpen(line string) (byte, int, bool) {
	spaces := 0
	for spaces < len(line) && line[spaces] == ' ' && spaces < 3 {
		spaces++
	}
	rest := line[spaces:]
	if len(rest) < 3 {
		return 0, 0, false
	}
	ch := rest[0]
	if ch != '`' && ch != '~' {
		return 0, 0, false
	}
	n := 0
	for n < len(rest) && rest[n] == ch {
		n++
	}
	if n < 3 {
		return 0, 0, false
	}
	if ch == '`' && strings.ContainsRune(rest[n:], '`') {
		return 0, 0, false
	}
	return ch, n, true
}

func isFenceClose(line string, fenceChar byte, minLen int) bool {
	spaces := 0
	for spaces < len(line) && line[spaces] == ' ' && spaces < 3 {
		spaces++
	}
	rest := line[spaces:]
	n := 0
	for n < len(rest) && rest[n] == fenceChar {
		n++
	}
	if n < minLen {
		return false
	}
	return strings.TrimSpace(rest[n:]) == ""
}

func splitMarkdownChunks(s string, maxChars int) []string {
	if len(s) <= maxChars {
		return []string{s}
	}

	segs := parseFencedSegments(s)
	var chunks []string
	var cur strings.Builder

	flush := func() {
		if cur.Len() == 0 {
			return
		}
		out := strings.Trim(cur.String(), "\n")
		if out != "" {
			chunks = append(chunks, out)
		}
		cur.Reset()
	}

	appendWithSep := func(piece, sep string) {
		if cur.Len() == 0 {
			cur.WriteString(piece)
			return
		}
		if cur.Len()+len(sep)+len(piece) <= maxChars {
			cur.WriteString(sep)
			cur.WriteString(piece)
			return
		}
		flush()
		cur.WriteString(piece)
	}

	for _, seg := range segs {
		if seg.isCode {
			if len(seg.text) <= maxChars {
				appendWithSep(seg.text, "\n")
				continue
			}
			flush()
			chunks = append(chunks, splitOversizedCodeBlock(seg, maxChars)...)
			continue
		}

		paragraphs := splitParagraphs(seg.text)
		for _, para := range paragraphs {
			if para == "" {
				continue
			}
			if len(para) <= maxChars {
				sep := "\n\n"
				if cur.Len() == 0 {
					sep = ""
				}
				appendWithSep(para, sep)
				continue
			}
			lines := strings.Split(para, "\n")
			for _, line := range lines {
				if len(line) <= maxChars {
					appendWithSep(line, "\n")
					continue
				}
				flush()
				chunks = append(chunks, splitLongLine(line, maxChars, false)...)
			}
		}
	}
	flush()
	return chunks
}

func splitParagraphs(s string) []string {
	lines := strings.Split(s, "\n")
	var paras []string
	var cur []string
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			if len(cur) > 0 {
				paras = append(paras, strings.Join(cur, "\n"))
				cur = nil
			}
			continue
		}
		cur = append(cur, line)
	}
	if len(cur) > 0 {
		paras = append(paras, strings.Join(cur, "\n"))
	}
	return paras
}

func splitOversizedCodeBlock(seg mdSegment, maxChars int) []string {
	lines := strings.Split(seg.text, "\n")
	openFence := seg.fenceOpen
	closeFence := seg.fenceClose
	inner := lines[1:]
	if len(inner) > 0 && isFenceClose(inner[len(inner)-1], seg.fenceChar, seg.fenceLen) {
		inner = inner[:len(inner)-1]
	}

	overhead := len(openFence) + 1 + 1 + len(closeFence)
	bodyLimit := maxChars - overhead
	if bodyLimit < 64 {
		return splitLongLine(seg.text, maxChars, true)
	}

	var out []string
	var cur strings.Builder
	flushCode := func() {
		if cur.Len() == 0 {
			return
		}
		out = append(out, openFence+"\n"+cur.String()+"\n"+closeFence)
		cur.Reset()
	}

	for _, line := range inner {
		if len(line) > bodyLimit {
			flushCode()
			for _, part := range splitLongLine(line, bodyLimit, true) {
				out = append(out, openFence+"\n"+part+"\n"+closeFence)
			}
			continue
		}
		if cur.Len() == 0 {
			cur.WriteString(line)
			continue
		}
		if cur.Len()+1+len(line) <= bodyLimit {
			cur.WriteByte('\n')
			cur.WriteString(line)
			continue
		}
		flushCode()
		cur.WriteString(line)
	}
	flushCode()
	return out
}

func splitLongLine(line string, maxChars int, code bool) []string {
	if maxChars <= 0 || len(line) <= maxChars {
		return []string{line}
	}
	var parts []string
	for len(line) > maxChars {
		cut := maxChars
		for cut > 0 && !utf8.RuneStart(line[cut]) {
			cut--
		}
		if cut == 0 {
			_, size := utf8.DecodeRuneInString(line)
			cut = size
		}
		if sp := strings.LastIndexByte(line[:cut], ' '); !code && sp > cut/2 {
			parts = append(parts, line[:sp])
			line = strings.TrimLeft(line[sp+1:], " ")
			continue
		}
		parts = append(parts, line[:cut])
		line = line[cut:]
	}
	if line != "" {
		parts = append(parts, line)
	}
	return parts
}

// --- GFM Markdown -> Slack mrkdwn ---

var (
	reSlackSpecialToken = regexp.MustCompile(`<([@#!]?[A-Za-z0-9._:/?&=+%~-]+(?:\|[^>\n]*)?)>`)
	reMarkdownImage     = regexp.MustCompile(`!\[([^\]]*)\]\(([^)\s]+)\)`)
	reMarkdownLink      = regexp.MustCompile(`\[([^\]]+)\]\(([^)\s]+)\)`)
	reBareURL           = regexp.MustCompile(`https?://[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*`)
	reHeadingLine       = regexp.MustCompile(`^(\s{0,3})#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$`)
	reBlockquotePrefix  = regexp.MustCompile(`^(\s{0,3}(?:>[ \t]?)+)(.*)$`)
)

// MarkdownToSlackMrkdwn converts standard GFM Markdown into Slack mrkdwn suitable for
// notification previews, accessibility, and fallback when Block Kit markdown blocks are rejected.
func MarkdownToSlackMrkdwn(md string) string {
	if md == "" {
		return ""
	}
	normalized := normalizeNewlines(md)
	segs := parseFencedSegments(normalized)

	var out strings.Builder
	for i, seg := range segs {
		if i > 0 {
			out.WriteByte('\n')
		}
		if seg.isCode {
			out.WriteString(seg.text)
			continue
		}
		out.WriteString(convertNormalMarkdownToMrkdwn(seg.text))
	}
	return out.String()
}

type placeholderStore struct {
	prefix string
	items  []string
}

func newPlaceholderStore(input string) *placeholderStore {
	prefix := "\x00SLKPH"
	for strings.Contains(input, prefix) {
		prefix += "_"
	}
	return &placeholderStore{prefix: prefix}
}

func (p *placeholderStore) add(val string) string {
	idx := len(p.items)
	// A link label can already contain protected inline code. Resolve
	// earlier tokens here so the final pass never rescans inserted text.
	p.items = append(p.items, p.restore(val))
	return p.prefix + strconv.Itoa(idx) + "\x00"
}

func (p *placeholderStore) restore(s string) string {
	if len(p.items) == 0 || !strings.Contains(s, p.prefix) {
		return s
	}
	var out strings.Builder
	out.Grow(len(s))
	for {
		text, rest, found := strings.Cut(s, p.prefix)
		out.WriteString(text)
		if !found {
			return out.String()
		}
		digits, tail, closed := strings.Cut(rest, "\x00")
		i, err := strconv.Atoi(digits)
		if !closed || err != nil || i < 0 || i >= len(p.items) || digits != strconv.Itoa(i) {
			out.WriteString(p.prefix)
			s = rest
			continue
		}
		out.WriteString(p.items[i])
		s = tail
	}
}

func convertNormalMarkdownToMrkdwn(s string) string {
	ph := newPlaceholderStore(s)

	s = protectInlineCode(s, ph)

	s = reSlackSpecialToken.ReplaceAllStringFunc(s, func(match string) string {
		inner := match[1 : len(match)-1]
		if isSlackTokenInner(inner) {
			return ph.add(match)
		}
		return match
	})

	s = reMarkdownImage.ReplaceAllStringFunc(s, func(match string) string {
		sub := reMarkdownImage.FindStringSubmatch(match)
		if len(sub) != 3 {
			return match
		}
		alt := strings.TrimSpace(sub[1])
		href := sub[2]
		if alt == "" {
			return ph.add("<" + href + ">")
		}
		return ph.add("<" + href + "|" + escapeSlackMrkdwnText(alt) + ">")
	})

	s = reMarkdownLink.ReplaceAllStringFunc(s, func(match string) string {
		sub := reMarkdownLink.FindStringSubmatch(match)
		if len(sub) != 3 {
			return match
		}
		label := sub[1]
		href := sub[2]
		return ph.add("<" + href + "|" + escapeSlackMrkdwnText(label) + ">")
	})

	s = reBareURL.ReplaceAllStringFunc(s, func(match string) string {
		trimmed, suffix := trimURLTrailingPunct(match)
		if trimmed == "" {
			return match
		}
		return ph.add(trimmed) + suffix
	})

	lines := strings.Split(s, "\n")
	for i, line := range lines {
		lines[i] = convertLineToMrkdwn(line)
	}
	s = strings.Join(lines, "\n")

	return ph.restore(s)
}

func isSlackTokenInner(inner string) bool {
	if inner == "" {
		return false
	}
	if strings.HasPrefix(inner, "@") || strings.HasPrefix(inner, "#") || strings.HasPrefix(inner, "!") {
		return true
	}
	lower := strings.ToLower(inner)
	return strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") || strings.HasPrefix(lower, "mailto:")
}

func protectInlineCode(s string, ph *placeholderStore) string {
	var out strings.Builder
	i := 0
	for i < len(s) {
		if s[i] != '`' {
			out.WriteByte(s[i])
			i++
			continue
		}
		tickCount := 0
		for i+tickCount < len(s) && s[i+tickCount] == '`' {
			tickCount++
		}
		delim := s[i : i+tickCount]
		searchStart := i + tickCount
		closeRel := -1
		for pos := searchStart; pos < len(s); {
			idx := strings.Index(s[pos:], delim)
			if idx < 0 {
				break
			}
			abs := pos + idx
			after := abs + tickCount
			if (abs == searchStart || s[abs-1] != '`') && (after == len(s) || s[after] != '`') {
				closeRel = after
				break
			}
			pos = abs + 1
		}
		if closeRel < 0 {
			out.WriteString(delim)
			i += tickCount
			continue
		}
		span := s[i:closeRel]
		if strings.Contains(span, "\n\n") {
			out.WriteString(delim)
			i += tickCount
			continue
		}
		out.WriteString(ph.add(span))
		i = closeRel
	}
	return out.String()
}

func trimURLTrailingPunct(raw string) (string, string) {
	end := len(raw)
	for end > 0 {
		ch := raw[end-1]
		switch ch {
		case '.', ',', ';', ':', '!', '?':
			end--
		case ')':
			if strings.Count(raw[:end], "(") < strings.Count(raw[:end], ")") {
				end--
			} else {
				return raw[:end], raw[end:]
			}
		default:
			return raw[:end], raw[end:]
		}
	}
	return raw[:end], raw[end:]
}

func escapeSlackMrkdwnText(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	return s
}

func convertLineToMrkdwn(line string) string {
	if sub := reBlockquotePrefix.FindStringSubmatch(line); len(sub) == 3 {
		prefix := sub[1]
		rest := convertLineBodyToMrkdwn(sub[2])
		return prefix + rest
	}
	return convertLineBodyToMrkdwn(line)
}

func convertLineBodyToMrkdwn(body string) string {
	if sub := reHeadingLine.FindStringSubmatch(body); len(sub) == 3 {
		indent := sub[1]
		content := escapeSlackMrkdwnText(sub[2])
		content = convertInlineFormatting(content)
		trimmed := strings.TrimSpace(content)
		if len(trimmed) >= 2 && strings.HasPrefix(trimmed, "*") && strings.HasSuffix(trimmed, "*") && !strings.Contains(trimmed[1:len(trimmed)-1], "*") {
			return indent + trimmed
		}
		return indent + "*" + trimmed + "*"
	}

	escaped := escapeSlackMrkdwnText(body)
	return convertInlineFormatting(escaped)
}

func convertInlineFormatting(s string) string {
	const (
		boldOpen  = "\x01BO\x01"
		boldClose = "\x01BC\x01"
	)

	s = replaceDelimited(s, "***", false, func(inner string) string {
		return boldOpen + "_" + inner + "_" + boldClose
	})

	s = replaceDelimited(s, "**", false, func(inner string) string {
		return boldOpen + inner + boldClose
	})

	s = replaceDelimited(s, "__", true, func(inner string) string {
		return boldOpen + inner + boldClose
	})

	s = replaceDelimited(s, "*", false, func(inner string) string {
		return "_" + inner + "_"
	})

	s = replaceDelimitedWithCJKSpacing(s, "~~", "~")
	s = applyMarkerWithCJKSpacing(s, boldOpen, boldClose, "*")
	return s
}

func replaceDelimited(s, delim string, requireWordBoundary bool, wrap func(inner string) string) string {
	dLen := len(delim)
	if len(s) < dLen*2+1 {
		return s
	}
	var out strings.Builder
	i := 0
	for i < len(s) {
		if !strings.HasPrefix(s[i:], delim) {
			out.WriteByte(s[i])
			i++
			continue
		}
		if i > 0 && s[i-1] == delim[0] {
			out.WriteByte(s[i])
			i++
			continue
		}
		if requireWordBoundary && i > 0 {
			prev, _ := utf8.DecodeLastRuneInString(s[:i])
			if isASCIIWordRune(prev) {
				out.WriteByte(s[i])
				i++
				continue
			}
		}
		start := i + dLen
		if start >= len(s) {
			out.WriteString(delim)
			break
		}
		firstRune, _ := utf8.DecodeRuneInString(s[start:])
		if unicode.IsSpace(firstRune) || s[start] == delim[0] {
			out.WriteString(delim)
			i = start
			continue
		}

		closeIdx := -1
		for pos := start; pos < len(s); {
			rel := strings.Index(s[pos:], delim)
			if rel < 0 {
				break
			}
			cand := pos + rel
			after := cand + dLen
			prevRune, _ := utf8.DecodeLastRuneInString(s[:cand])
			validClose := cand > start && !unicode.IsSpace(prevRune)
			if validClose && after < len(s) && s[after] == delim[0] {
				validClose = false
			}
			if validClose && requireWordBoundary && after < len(s) {
				nextRune, _ := utf8.DecodeRuneInString(s[after:])
				if isASCIIWordRune(nextRune) {
					validClose = false
				}
			}
			if validClose {
				closeIdx = cand
				break
			}
			pos = cand + 1
		}
		if closeIdx < 0 {
			out.WriteString(delim)
			i = start
			continue
		}
		inner := s[start:closeIdx]
		out.WriteString(wrap(inner))
		i = closeIdx + dLen
	}
	return out.String()
}

func replaceDelimitedWithCJKSpacing(s, delim, marker string) string {
	const (
		openTok  = "\x02SO\x02"
		closeTok = "\x02SC\x02"
	)
	s = replaceDelimited(s, delim, false, func(inner string) string {
		return openTok + inner + closeTok
	})
	return applyMarkerWithCJKSpacing(s, openTok, closeTok, marker)
}

func applyMarkerWithCJKSpacing(s, openTok, closeTok, marker string) string {
	if !strings.Contains(s, openTok) {
		return s
	}
	var out strings.Builder
	i := 0
	for i < len(s) {
		idx := strings.Index(s[i:], openTok)
		if idx < 0 {
			out.WriteString(s[i:])
			break
		}
		absOpen := i + idx
		out.WriteString(s[i:absOpen])
		contentStart := absOpen + len(openTok)
		closeRel := strings.Index(s[contentStart:], closeTok)
		if closeRel < 0 {
			out.WriteString(s[absOpen:])
			break
		}
		absClose := contentStart + closeRel
		inner := s[contentStart:absClose]
		afterClose := absClose + len(closeTok)

		if out.Len() > 0 {
			prev, _ := utf8.DecodeLastRuneInString(out.String())
			if isCJKOrFullwidth(prev) {
				out.WriteByte(' ')
			}
		}

		out.WriteString(marker)
		out.WriteString(inner)
		out.WriteString(marker)

		if afterClose < len(s) {
			next, _ := utf8.DecodeRuneInString(s[afterClose:])
			if isCJKOrFullwidth(next) {
				out.WriteByte(' ')
			}
		}

		i = afterClose
	}
	return out.String()
}

func isASCIIWordRune(r rune) bool {
	return (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_'
}

func isCJKOrFullwidth(r rune) bool {
	if unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r) {
		return true
	}
	if (r >= 0x3000 && r <= 0x303F) || (r >= 0xFF00 && r <= 0xFFEF) {
		return true
	}
	return false
}

// --- Slack mrkdwn -> Gian-IM Markdown (Reverse Formatting) ---

var (
	reSlackLink      = regexp.MustCompile(`<((?:https?://|mailto:)[^>|\n]+)(?:\|([^>\n]*))?>`)
	reSlackShortcode = regexp.MustCompile(`:[A-Za-z0-9_+-]+:`)
	reSlackBullet    = regexp.MustCompile(`^([ \t]*)•[ \t]+`)
)

// SlackMrkdwnToMarkdown restores links, emphasis and emoji for Gian-IM while
// preserving fenced code blocks, inline code, line breaks and @mentions.
func SlackMrkdwnToMarkdown(text string) string {
	if text == "" {
		return ""
	}
	normalized := normalizeNewlines(text)
	segs := parseFencedSegments(normalized)

	var out strings.Builder
	for i, seg := range segs {
		if i > 0 {
			out.WriteByte('\n')
		}
		if seg.isCode {
			out.WriteString(seg.text)
			continue
		}
		out.WriteString(convertSlackNormalToMarkdown(seg.text))
	}
	return out.String()
}

func convertSlackNormalToMarkdown(s string) string {
	ph := newPlaceholderStore(s)

	s = protectInlineCode(s, ph)

	s = reSlackLink.ReplaceAllStringFunc(s, func(match string) string {
		sub := reSlackLink.FindStringSubmatch(match)
		if len(sub) != 3 {
			return match
		}
		rawURL := unescapeSlackEntities(sub[1])
		label := unescapeSlackEntities(sub[2])
		if label == "" || label == rawURL {
			if strings.HasPrefix(strings.ToLower(rawURL), "mailto:") && label == "" {
				return ph.add(strings.TrimPrefix(rawURL, "mailto:"))
			}
			return ph.add(rawURL)
		}
		return ph.add("[" + label + "](" + rawURL + ")")
	})

	s = unescapeSlackEntities(s)
	s = protectSlackURLs(s, ph)
	s = reSlackShortcode.ReplaceAllStringFunc(s, func(match string) string {
		if emoji, ok := shortcodeToUnicode[strings.ToLower(match[1:len(match)-1])]; ok {
			return emoji
		}
		return ph.add(match)
	})

	// Gian renders soft breaks. Never pair delimiters across lines or list items.
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		line = reSlackBullet.ReplaceAllString(line, "$1- ")
		line = replaceDelimited(line, "*", true, func(inner string) string { return "**" + inner + "**" })
		line = replaceDelimited(line, "_", true, func(inner string) string { return "*" + inner + "*" })
		line = replaceDelimited(line, "~", true, func(inner string) string { return "~~" + inner + "~~" })
		lines[i] = line
	}
	return ph.restore(strings.Join(lines, "\n"))
}

func protectSlackURLs(s string, ph *placeholderStore) string {
	var out strings.Builder
	last := 0
	for _, span := range reBareURL.FindAllStringIndex(s, -1) {
		start, end := span[0], span[1]
		// Keep a matching outer marker visible without interpreting URL paths.
		if start > 0 && s[start-1] == s[end-1] && strings.IndexByte("*_~", s[start-1]) >= 0 {
			end--
		}
		out.WriteString(s[last:start])
		out.WriteString(ph.add(s[start:end]))
		last = end
	}
	out.WriteString(s[last:])
	return out.String()
}

func unescapeSlackEntities(s string) string {
	s = strings.ReplaceAll(s, "&lt;", "<")
	s = strings.ReplaceAll(s, "&gt;", ">")
	s = strings.ReplaceAll(s, "&amp;", "&")
	return s
}
