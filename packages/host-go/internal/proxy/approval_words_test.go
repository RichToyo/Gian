package proxy

import (
	"strings"
	"testing"
)

// Made-up values, some of small letters only, because a password can look like that.
var madeUpCredentials = []string{
	"hunter", "swordfish", "qwertzuiop", "correct-horse", "Zx9", "dXNlcjpodW50ZXIyMjI=", "ab12cd34ef56",
	"sk-private-value-1234567", "ghp_abcdefghijklmnopqrst0123456789", "cache9", "cache_x", "usage/x1",
}

func TestApprovalKeepsOrdinaryWords(t *testing.T) {
	for _, text := range []string{
		"Refresh the token cache",
		"basic auth check",
		"The bearer of news",
		"Use a basic template",
		"Answer a basic question.",
		"Report the token usage.",
		"Is the token expired?",
		"The token isn't valid, so the token doesn’t help",
		"Basic Auth and Token Usage",
		"Count tokens (see the token limit)",
		"The bearer token is missing",
		"- token rotation\n- basic setup",
		`git commit -m "Refresh the token cache" && git push`,
		`git commit -m "fix: token refresh" -m "Token counts were wrong."`,
		`git commit -m 'feat(web)!: basic layout'`,
		`grep -n "token count" notes.md`,
		`echo $(grep 'token count')`,
		"echo `grep 'token count'`",
		`sh -c "git commit -m \"Refresh the token cache\""`,
		`{"command":"echo the token cache","cwd":"/tmp"}`,
		`curl -H "Accept: text/plain" https://a.example && echo "token usage"`,
	} {
		if got := RedactApprovalText(text); got != text {
			t.Errorf("%q became %q", text, got)
		}
	}
}

func TestApprovalHidesWhatFollowsAScheme(t *testing.T) {
	for _, form := range []string{
		"log in with token @",
		"log in with the token @",
		"npm config set token @ && echo done",
		"tool login basic @",
		"Use the basic @",
		"Use a bearer @.",
		"Token @",
		"BEARER @",
		"token\n@",
		"token: @",
		"token = @",
		"token (@)",
		"the bearer token @",
		"Refresh the token cache with token @",
		"basic auth with basic @",
		"fix: token @",
		"-token @",
		"--token @",
		"--x-token=@",
		"curl -u token:@ https://a.example",
		"curl -u 'basic @' https://a.example",
		`curl -H "Authorization: Bearer @" https://a.example`,
		`curl -H 'Authorization: Basic @' https://a.example`,
		`curl -H "Authorization: @" https://a.example`,
		`curl -H 'Authorization: Digest username="ada", response="@"' https://a.example`,
		`curl -H "X-Auth: token @" https://a.example`,
		`curl --header="X-Auth: Bearer @" https://a.example`,
		`sh -c "curl -H \"X-Auth: token @\" https://a.example"`,
		`curl -H "X-Api-Key: @" https://a.example`,
		`curl -H 'PRIVATE-TOKEN: @' https://a.example`,
		"STRIPE_API_KEY=@ node x.js",
		`AUTH="Bearer @" tool`,
		`{"X-Auth":"token @"}`,
		`{"headers":{"Authorization":"Basic @"}}`,
	} {
		for _, credential := range madeUpCredentials {
			text := strings.ReplaceAll(form, "@", credential)
			if got := RedactApprovalText(text); strings.Contains(got, credential) || !strings.Contains(got, "[REDACTED]") {
				t.Errorf("%q became %q", text, got)
			}
		}
	}
}

// Where only a value can stand, an ordinary word is hidden like any other.
func TestApprovalHidesWordsInTheirPlace(t *testing.T) {
	for _, text := range []string{
		"Authorization: Basic cache",
		`curl -H "X-Auth: token cache" https://a.example`,
		`curl -H "X-Auth token cache" https://a.example`,
		`curl -sSH 'token cache' https://a.example`,
		`curl --header "Basic cache" https://a.example`,
		`curl --proxy-header='fix: token cache' https://a.example`,
		`sh -c "curl -H \"X-Auth token cache\" https://a.example"`,
		"curl -u 'token cache' https://a.example",
		"curl --user basic cache",
		"X-Auth: token cache",
		`AUTH="Bearer cache"`,
		"AUTH=token cache",
		`X-Auth = 'token cache'`,
		"tool -token cache",
		"token: cache",
		"basic=cache",
		"prefix: token cache", // ends like "fix:", but is no commit's subject
	} {
		if got := RedactApprovalText(text); strings.Contains(got, "cache") || !strings.Contains(got, "[REDACTED]") {
			t.Errorf("%q became %q", text, got)
		}
	}
}

func TestErrorsStayAsStrict(t *testing.T) {
	for text, want := range map[string]string{
		"Refresh the token cache": "Refresh the token [REDACTED]",
		"basic auth check":        "basic [REDACTED] check",
		"The bearer of news":      "The bearer [REDACTED] news",
	} {
		if got := RedactDiagnosticText(text); got != want {
			t.Errorf("%q became %q", text, got)
		}
		if got := RedactDiagnosticValue(map[string]any{"message": text}).(map[string]any)["message"]; got != want {
			t.Errorf("%q in an error's data became %q", text, got)
		}
	}
}

func TestNoPasswordIsAnOrdinaryWord(t *testing.T) {
	for _, word := range strings.Fields(`abc access admin changeme credential default demo dragon guest hello hunter
		key letmein login master monkey pass password private qwerty root secret shadow sunshine test user welcome`) {
		if ordinaryWords[word] {
			t.Errorf("%q can be a password", word)
		}
	}
	for word := range ordinaryWords {
		if word != strings.ToLower(word) || !approvalWord.MatchString(word) {
			t.Errorf("%q can never match", word)
		}
	}
}
