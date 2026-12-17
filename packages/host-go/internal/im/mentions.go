package im

import (
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

func isMentionPrefixDisallowed(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '.' || r == '-' || r == '+' || r == '%'
}

func isMentionTrailingBoundary(rest string, matchLen int) bool {
	if matchLen >= len(rest) {
		return true
	}
	after, size := utf8.DecodeRuneInString(rest[matchLen:])
	if unicode.IsLetter(after) || unicode.IsDigit(after) || after == '_' || after == '-' {
		return false
	}
	if after == '.' && matchLen+size < len(rest) {
		next, _ := utf8.DecodeRuneInString(rest[matchLen+size:])
		if unicode.IsLetter(next) || unicode.IsDigit(next) {
			return false
		}
	}
	return true
}

type mentionPatternGroup struct {
	pattern   string
	memberIDs []string
}

// ResolveChannelMentions resolves explicit and textual bot mentions among channel members.
func ResolveChannelMentions(text string, explicitResolvedIDs []string, channelMembers []Member) []string {
	eligible := make(map[string]Member, len(channelMembers))
	for _, m := range channelMembers {
		if m.Kind == MemberKindBot && m.Status == MemberStatusActive {
			eligible[m.ID] = m
		}
	}

	mentionSet := make(map[string]bool, len(explicitResolvedIDs))
	mentions := make([]string, 0, len(explicitResolvedIDs))
	for _, mid := range explicitResolvedIDs {
		if mid == "" || mentionSet[mid] {
			continue
		}
		if _, ok := eligible[mid]; !ok {
			continue
		}
		mentionSet[mid] = true
		mentions = append(mentions, mid)
	}

	if !strings.Contains(text, "@") || len(eligible) == 0 {
		return mentions
	}

	// Build separate normalized @handle and @DisplayName candidate tables, each sorted
	// longest-first so prefix collisions (scout vs scout_b, Scout vs Scout B) resolve to
	// the longest exact boundary match, handle matches take precedence over same-length
	// display names, and ambiguous display names are skipped unless explicitly picked.
	handleMap := make(map[string][]string, len(eligible))
	displayMap := make(map[string][]string, len(eligible))
	addPattern := func(dst map[string][]string, pat, memberID string) {
		pat = strings.ToLower(strings.TrimSpace(pat))
		if pat == "" {
			return
		}
		for _, existing := range dst[pat] {
			if existing == memberID {
				return
			}
		}
		dst[pat] = append(dst[pat], memberID)
	}
	for _, m := range channelMembers {
		if _, ok := eligible[m.ID]; !ok {
			continue
		}
		if h := strings.TrimPrefix(strings.TrimSpace(m.Handle), "@"); h != "" {
			addPattern(handleMap, h, m.ID)
		}
		if dn := strings.TrimSpace(m.DisplayName); dn != "" {
			addPattern(displayMap, dn, m.ID)
		}
	}
	buildSortedGroups := func(src map[string][]string) []mentionPatternGroup {
		out := make([]mentionPatternGroup, 0, len(src))
		for pat, ids := range src {
			out = append(out, mentionPatternGroup{pattern: pat, memberIDs: ids})
		}
		sort.Slice(out, func(i, j int) bool {
			if len(out[i].pattern) != len(out[j].pattern) {
				return len(out[i].pattern) > len(out[j].pattern)
			}
			return out[i].pattern < out[j].pattern
		})
		return out
	}
	handleGroups := buildSortedGroups(handleMap)
	displayGroups := buildSortedGroups(displayMap)

	findLongestMatch := func(rest string, groups []mentionPatternGroup) (mentionPatternGroup, bool) {
		for _, g := range groups {
			if len(rest) < len(g.pattern) || !strings.HasPrefix(rest, g.pattern) {
				continue
			}
			if !isMentionTrailingBoundary(rest, len(g.pattern)) {
				continue
			}
			return g, true
		}
		return mentionPatternGroup{}, false
	}

	lower := strings.ToLower(text)
	for i := 0; i < len(lower); {
		if lower[i] != '@' {
			_, size := utf8.DecodeRuneInString(lower[i:])
			i += size
			continue
		}
		if i > 0 {
			prev, _ := utf8.DecodeLastRuneInString(lower[:i])
			if isMentionPrefixDisallowed(prev) {
				i++
				continue
			}
		}
		rest := lower[i+1:]
		hMatch, hasH := findLongestMatch(rest, handleGroups)
		dMatch, hasD := findLongestMatch(rest, displayGroups)

		var chosen mentionPatternGroup
		matched := false
		if hasH && (!hasD || len(hMatch.pattern) >= len(dMatch.pattern)) {
			chosen = hMatch
			matched = true
		} else if hasD {
			chosen = dMatch
			matched = true
		}

		if !matched {
			i++
			continue
		}

		// If an explicit mention already selected a member for this token, consume
		// without waking any other member. Otherwise only wake unambiguous single-owner
		// matches; skip ambiguous collisions (e.g. two bots sharing a display name).
		alreadyCovered := false
		for _, id := range chosen.memberIDs {
			if mentionSet[id] {
				alreadyCovered = true
				break
			}
		}
		if !alreadyCovered && len(chosen.memberIDs) == 1 {
			id := chosen.memberIDs[0]
			mentionSet[id] = true
			mentions = append(mentions, id)
		}
		i += 1 + len(chosen.pattern)
	}
	return mentions
}
