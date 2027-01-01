package proxy

import (
	"regexp"
	"strings"
)

// Somebody who allows a command has to see "| sh" and "> out.txt". Behind "token", "basic" or "bearer" a
// piece of nothing but shell signs is never a credential, and a plain relative path isn't one either.
// A path needs a mark (./, ../, a known ending, "src/" or "src/a/b") and only parts that read like words,
// because base64 has slashes, too. In doubt it stays hidden: "tests/hunter". An absolute path, or one from the
// home folder, has to begin with a known place: "/etc/hosts", and not "/hunter".
const (
	spoken    = `[b-df-hj-np-tv-xz]{0,3}(?:[aeiouy]{1,4}[b-df-hj-np-tv-xz]{0,4})+` // no long run of consonants
	pathParts = `((?:\*?\.?\w+(?:[.-]\w+)*/)*(?:\*?\.?\w+(?:[.-]\w+)*)?)`
	pathTail  = "[.:!?)\\]'`*…\\\\]*$"
)

var (
	approvalSigns = regexp.MustCompile(`^(?:(?:[012]?(?:>>?|<)|&>>?)(?:&[012])?|\|[|&]?|&&?|[()]|\.\.?/?|~?/|~|\*|\\){1,3}$`)
	// A sign without a blank: "2>/dev/null", "a.txt|sh".
	gluedSign     = regexp.MustCompile(`^[012]?[<>]+&?|[|&<>]+`)
	approvalShell = regexp.MustCompile("^(?:ba|da|k|z)?sh[)'`]*$")

	approvalAddress = regexp.MustCompile("(?i)^['(]?https?://(?:\\[REDACTED\\]@)?([a-z0-9.-]+)(?::[0-9]{1,5})?(?:/|[)'`]*$)")
	approvalPath    = regexp.MustCompile(`^['(]?((?:\.\.?/)*)` + pathParts + pathTail)
	knownPath       = regexp.MustCompile(`^['(]?(?:~|/(?:Applications|Library|System|Users|Volumes|bin|dev|etc|home|lib|mnt|opt|private|proc|root|run|sbin|srv|tmp|usr|var))(?:/` + pathParts + `)?` + pathTail)
	pathFolder      = regexp.MustCompile(`^(?:app|apps|assets|bin|build|cmd|config|dist|docs|examples|internal|lib|node_modules|packages|pkg|public|scripts|src|test|tests|tools)/(?:.*/|$)`)
	pathEnding      = regexp.MustCompile(`\.(?:bash|bak|cfg|conf|cpp|css|csv|db|diff|env|gif|go|gz|html|ini|jpe?g|js|json|jsx|key|lock|log|md|mjs|mod|patch|pdf|pem|plist|png|py|rb|rs|sh|sql|sqlite|sum|svg|swift|tar|tgz|tmpl?|toml|ts|tsx|txt|xml|ya?ml|zip|zsh)$`)

	pathSplit = regexp.MustCompile(`[*./_-]+`)
	pathShort = regexp.MustCompile(`^(?:[A-Za-z][a-z]{0,3}|[a-z]{1,3}[0-9]{1,2}|[0-9]{1,4})$`)
	pathWord  = regexp.MustCompile(`^[A-Z]?` + spoken + `(?:[A-Z]` + spoken + `)*$`)

	// The first shell sign that stands alone behind a header without quotes.
	headerEnd = regexp.MustCompile("^([^\"'`\r\n]*?[^\\s\"'`|&;<>])[ \t]+(?:\\|[|&]?|&&?|;|[012]?>>?(?:&[012])?)(?:[ \t]|$)")
	oneWord   = regexp.MustCompile(`^[\s\\:=]*[A-Za-z-]*[\s\\]*$`) // may be the scheme alone: "Bearer | x"
)

// readableAfterScheme says how many bytes of the value behind "token", "basic" or "bearer" stay readable.
func readableAfterScheme(before, value string) int {
	if approvalSigns.MatchString(value) {
		return len(value)
	}
	if headerPlace.MatchString(before) || valuePlace.MatchString(before) && !commitPlace.MatchString(before) {
		return 0
	}
	flag, n, word := flagPlace.MatchString(before), 0, -1
	for {
		piece, sign := value[n:], gluedSign.FindStringIndex(value[n:])
		if sign != nil {
			piece = piece[:sign[0]]
		}
		if first := n == 0; !(flag && first) && isOrdinaryWord(piece) {
			if word < 0 {
				word = n
			}
		} else if piece != "" && (first || !approvalShell.MatchString(piece)) {
			if keep := readablePiece(piece, flag && first); keep < len(piece) {
				if word >= 0 {
					return word // with something hidden behind it, the word may be a part of it
				}
				return n + keep
			}
		}
		if sign == nil {
			return len(value)
		}
		n += sign[1]
	}
}

func readablePiece(piece string, flag bool) int {
	if m := approvalAddress.FindStringSubmatchIndex(piece); m != nil && !strings.Contains(piece[m[1]:], "@") && soundsLikeWords(piece[m[2]:m[3]]) {
		if isPlainPath(piece[m[1]:]) {
			return len(piece)
		}
		return m[1]
	}
	if !flag && (isPlainPath(piece) || isKnownPath(piece)) {
		return len(piece)
	}
	return 0
}

func isPlainPath(s string) bool {
	m := approvalPath.FindStringSubmatch(s)
	return m != nil && (m[1] != "" || pathFolder.MatchString(m[2]) || pathEnding.MatchString(m[2])) && soundsLikeWords(m[2])
}

func isKnownPath(s string) bool {
	m := knownPath.FindStringSubmatch(s)
	return m != nil && soundsLikeWords(m[1])
}

func soundsLikeWords(name string) bool {
	for _, part := range pathSplit.Split(name, -1) {
		if part == strings.ToUpper(part) {
			part = strings.ToLower(part) // README
		}
		if part != "" && !pathShort.MatchString(part) && (len(part) > 16 || !pathWord.MatchString(part)) {
			return false
		}
	}
	return true
}

const maxCutHeaders = 8 // each one reads the rest of the text again

// redactApprovalAuthLines hides an Authorization header without quotes up to the end of its line, or up to
// the shell sign that ends it. Within quotes a sign ends nothing, and an earlier rule may have taken the
// opening quote away. So a sign only counts when all quotes before it are closed and none follows.
func redactApprovalAuthLines(s string) string {
	var out strings.Builder
	for pos, headers := 0, 0; ; headers++ {
		m := secretAuthHeaderPattern.FindStringSubmatchIndex(s[pos:])
		if m == nil {
			out.WriteString(s[pos:])
			return out.String()
		}
		start, name, end := pos+m[0], pos+m[3], pos+m[1]
		if headers < maxCutHeaders {
			e := headerEnd.FindStringSubmatchIndex(s[name:end])
			if e != nil && !oneWord.MatchString(s[name:name+e[3]]) && !strings.ContainsAny(s[name+e[3]:], "\"'`") &&
				strings.Count(s[:start], `"`)%2 == 0 && strings.Count(s[:start], "'")%2 == 0 {
				end = name + e[3]
			}
		}
		out.WriteString(s[pos:name] + ": [REDACTED]")
		pos = end
	}
}
