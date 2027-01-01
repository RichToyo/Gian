package proxy

import (
	"regexp"
	"strings"
)

// A command that waits for the owner's answer often holds ordinary language: "Refresh the token cache".
// These words follow "token", "basic" or "bearer" there, and only they stay readable. Any other word
// stays hidden, because a password can be made of small letters, too: "log in with token hunter".
// So never add a word that somebody could use as a password (admin, login, master, secret, test).
var ordinaryWords = func() map[string]bool {
	words := map[string]bool{}
	for _, word := range strings.Fields(`
		a about above after again alone already also always an and any are as at back be because been
		before being below between but by came can can't cannot could did didn't do does doesn't don't
		down during each either else even every first for from gets goes had has hasn't have here if in
		inside instead into is isn't it itself just keeps may might must near needs never no not now of
		off on once only onto or out outside over per rather should since so still than that the then
		there these they this those though through to too under unless until up upon via was wasn't we
		were when where whether which while who whose why will with within without won't would you

		accepted added allowed belongs carried changed changes checked checks comes consumed contains
		counted counting counts created cut dropped ends enters exceeded exchanged expired expires
		failed fails fetched found generated given held invalid issued leaked leaks limited looks lost
		made makes masked matches means missing moved passed passes read reads redacted refreshed
		rejected removed renewed renews replaced required requires reset resets resolves returns revoked
		rotated runs said saved says seen sent sets shown shows starts stays stored takes updated used
		uses valid verified verifies wins works writes written

		accounting approach arithmetic auth authentication authorization balance bar bearer behavior
		block blocks boundaries boundary breakdown broker bucket buckets budget budgets cache caches
		caching cap caps case cases ceiling class classes client code color colors column columns
		commands components concepts consumer consumers consumption context cost costs count counter
		counters coverage creation details discipline documentation efficiency endpoint endpoints
		entries entry errors estimate estimates estimation events example examples exchange exchanges
		exhaustion expiration expirations expiry fallback features field fields file files flow flows
		form format formats functionality functions generation getter handling header headers helper
		helpers heuristic idea implementation information instructions introspection issuer kind kinds
		latency layout leakage length level levels lifecycle lifetime lifetimes limit limiter limits
		links list lists logic maps measurement measurements meter meters metrics middleware name names
		numbers operations options output overhead overview page pair pairs parser parsing plan plans
		plugin policies policy prefix prefixes pressure price prices pricing principles provider
		providers proxy query question questions quota quotas range rate rates reference refresh
		relationship renewal request requests requirements resolution response responses revocation
		rotation rule rules savings scheme scope scopes semantics set settings setup sheet skeleton
		state statistics stats steps storage store stream streaming string strings structure stylesheet
		stylesheets suffix summary support syntax system table template templates tests throughput token
		tokenizer tokens tool tools total totals tracking truncation type types understanding usage use
		validation validity value values variables verification version window`) {
		words[word] = true
	}
	return words
}()

const approvalContext = 256 // bytes before a scheme that say where it stands

var (
	approvalWord = regexp.MustCompile(`^\(?([A-Za-z]+(?:['’][A-Za-z]{1,2})?)[.:!?)\]'*…\\` + "`" + `]*$`)
	// Behind "=", ":", a flag, or in a header or user argument stands a value, whatever it looks like.
	valuePlace  = regexp.MustCompile(`[:=]\s*["'\\` + "`" + `(]*$`)
	flagPlace   = regexp.MustCompile(`(?:^|[\s"'])-[\w-]*$`)
	headerPlace = regexp.MustCompile(`(?:^|\s)(?:-\w*[HuU]|--(?:proxy-)?(?:header|user))[\s=]*\\*(?:"[^"]*|'[^']*|[^\s"']*)$`)
	// Not a header's name, but the subject of a commit: "fix(web): token refresh".
	commitPlace = regexp.MustCompile(`(?i)(?:^|[\s"'])(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|tests?)(?:\([^()"']*\))?!?:\s*$`)
)

// redactApprovalSchemes hides what follows "bearer", "basic" and "token", except ordinary words, shell signs
// and plain paths (approval_signs.go).
func redactApprovalSchemes(s string) string {
	var out strings.Builder
	for pos := 0; ; {
		m := secretSchemePattern.FindStringSubmatchIndex(s[pos:])
		if m == nil {
			out.WriteString(s[pos:])
			return out.String()
		}
		start, name, end := pos+m[0], pos+m[3], pos+m[1]
		value := strings.TrimLeft(s[name:end], " \t\n\f\r")
		keep := readableAfterScheme(s[max(0, start-approvalContext):start], value)
		if keep == 0 {
			out.WriteString(s[pos:name] + " [REDACTED]")
			pos = end
			continue
		}
		// Go on with the word itself, it can announce a credential: "the bearer token abc".
		out.WriteString(s[pos : end-len(value)])
		pos = end - len(value)
		if keep < len(value) {
			out.WriteString(value[:keep] + "[REDACTED]")
			pos = end
		}
	}
}

func isOrdinaryWord(value string) bool {
	m := approvalWord.FindStringSubmatch(value)
	return m != nil && ordinaryWords[strings.ToLower(strings.ReplaceAll(m[1], "’", "'"))]
}
