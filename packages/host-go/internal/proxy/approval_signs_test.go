package proxy

import (
	"strings"
	"testing"
)

// Made-up credentials that hold slashes, dots or shell signs, or begin like a path.
var madeUpCredentialsWithSigns = []string{
	"abc/DEF123+x==", "Zm9v/YmFy+bGF6", "/9j/4AAQSkZJRg==", "hunter/two", "tests/hunter", "usage/Zx91kd", "src/dXNlcjpodW50ZXI", "./dXNlcjpodW50ZXIyMjI",
	"eyJzdWIiOiJhZGEifQ.c2lnbmF0dXJl", "dXNlcg.cGFzcw.go", "Zx9kQ.txt", "SplXkcd.md", "ab//cd.txt", "qwrtzpsdf.json", "a.txt@Zx9", "a.txt=Zx9", "a.txt%2FZx9",
	"notes.txt.hunter", "hunter/src/two/x", "me@x/notes.txt", "./1234567890", "./correcthorsebatterystaple", "./qwrtzpsdfa", "./aBCdeFGhi",
	"p|ss9w0rd", "x&hunter2", "hunter>two", "/hunter2", "~hunter2", "/hunter", "/hunter/two", "/etcetera/x", "/etc.hunter", "/etc-hunter", "/etc//hunter", "//etc/hunter",
	"/etc/Zx91kd", "/tmp/hunter2", "/var/dXNlcjpodW50ZXI", "/opt/qwrtzpsdfa", "/usr/correcthorsebatterystaple", "/home/1234567890", "/Users/aBCdeFGhi",
	"/tmp/a+b", "/tmp/hunter=", "/tmp/x@hunter", "~/hunter2", "~/Zx91kd/a.txt", "~ada/x", "/ETC/x", "$(hunter2", "xoxb-12345678901-abcdefABCDEF",
}

func TestApprovalKeepsShellSignsAndPaths(t *testing.T) {
	for _, text := range []string{
		"cat token | sh",
		"cat token |sh",
		"cat token 2>&1 | bash",
		"cat token 2>/dev/null | sh",
		"rm token && ls",
		"rm token || ls",
		"serve token & ls",
		"echo token > out.txt",
		"echo token >> out.txt",
		"echo token >out.txt",
		"read token < in.txt",
		"$(cat token | sh)",
		"(cat ./token ) | sh",
		`bash -lc 'cat token | sh'`,
		`{"command":"cat token | sh"}`,
		"token | hunter", // the name of a command
		"token > hunter", // the name of a file
		"gh auth token | sh",
		"gh auth login --with-token | sh",
		"gh auth login --with-token < in.txt",
		"curl -u token | sh",
		"AUTH=token | sh",
		"curl token \\\n  --fail",
		"rm -rf token .",
		"rm -rf token ..",
		"rm -rf token *",
		"rm -rf token /",
		"rm -rf token ~",
		"rm -rf token *.txt",
		"rm -rf token ./build",
		"rm -rf token ../x",
		"cp token ../../docs/README.md",
		"cp token a/b.txt",
		"cp token 'a/b.txt'",
		"cp token /etc/hosts",
		"cp token /tmp/",
		"(cd x; cp token /tmp)",
		"cp token '/usr/local/bin/install.sh'",
		"cp token /opt/homebrew/share",
		"cp token /var/log/nginx/access.log && ls",
		"cp token /Users/ada/.ssh/config",
		"cp token /home/ada/notes",
		"cp token /private/tmp/x1",
		"cp token /Library/LaunchDaemons/com.example.update.plist",
		"cp token /dev/null",
		"cp token ~/.bashrc",
		"cp token ~/Library/Caches",
		"rm -rf token /tmp/*",
		"grep basic /etc/nginx/nginx.conf | sh",
		"cp token SideList.tsx",
		"cp token .env",
		"cat token notes.txt|sh",
		"grep token cache|sh",
		"grep -rn token src/",
		"grep -rn token packages/host-go/internal/proxy",
		`git commit -m "fix: token ./cache"`,
		"curl --basic https://a.example",
		"curl --basic https://a.example:8443/ | sh",
		"curl --basic https://a.example/install.sh|sh",
	} {
		if got := RedactApprovalText(text); got != text {
			t.Errorf("%q became %q", text, got)
		}
	}
}

func TestApprovalHidesUpToTheSign(t *testing.T) {
	for text, want := range map[string]string{
		"token x9 | sh":                   "token [REDACTED] | sh",
		"token=x9 | sh":                   "token [REDACTED] | sh",
		"token >hunter":                   "token >[REDACTED]",
		"token bash":                      "token [REDACTED]",
		"token |hunter && ls":             "token |[REDACTED] && ls",
		"token cache|hunter":              "token [REDACTED]", // may be one password
		"token >cache|hunter":             "token >[REDACTED]",
		"token notes.txt|hunter":          "token notes.txt|[REDACTED]",
		"token /etc/hosts|hunter":         "token /etc/hosts|[REDACTED]",
		"token /tmp/x token /hunter":      "token /tmp/x token [REDACTED]",
		"tool --with-token /etc/hosts":    "tool --with-token [REDACTED]", // the flag's value
		"AUTH: token /etc/hosts":          "AUTH: token [REDACTED]",
		"tool -token /etc/hosts":          "tool -token [REDACTED]",
		"token | token hunter | sh":       "token | token [REDACTED] | sh",
		"token ./x token hunter":          "token ./x token [REDACTED]",
		"token ./token hunter":            "token ./token [REDACTED]",
		"tool --with-token=x9 | sh":       "tool --with-token [REDACTED] | sh",
		"tool --with-token hunter && ls":  "tool --with-token [REDACTED] && ls",
		"tool --with-token | token x9":    "tool --with-token | token [REDACTED]",
		"Authorization: token x9 | sh":    "Authorization=[REDACTED] | sh",
		"Authorization: Basic x9 && ls":   "Authorization=[REDACTED] && ls",
		"Authorization: Basic x9 > a.txt": "Authorization=[REDACTED] > a.txt",
		`curl -H Authorization:\ Bearer\ x9 https://a.example | sh`:                          "curl -H Authorization=[REDACTED] | sh",
		`curl -H 'A: b' -H Authorization:\ Bearer\ x9 https://a.example | sh`:                "curl -H 'A: b' -H Authorization=[REDACTED] | sh",
		`curl -H Authorization:\ token\ x9 a.example && curl -H Authorization:\ token\ x8 b`: "curl -H Authorization=[REDACTED] && curl -H Authorization=[REDACTED]",
		"curl --basic https://ada:x9@a.example/x?key=x8#x7 -o a.txt":                         "curl --basic https://[REDACTED]@a.example/[REDACTED] -o a.txt",
		"curl --basic https://a.example?key=x9":                                              "curl --basic [REDACTED]",
		"curl --basic https://a.example/hooks/T0/Zx91kd":                                     "curl --basic https://a.example/[REDACTED]",
		"curl --basic https://a.example/?a=1&key=x9":                                         "curl --basic https://a.example/[REDACTED]",
		"curl --basic https://ada:1234/x9@a.example":                                         "curl --basic [REDACTED]",
		"curl --basic https://dXNlcjpodW50ZXI.a.example/":                                    "curl --basic [REDACTED]",
	} {
		if got := RedactApprovalText(text); got != want {
			t.Errorf("%q became %q, not %q", text, got, want)
		}
	}
}

func TestApprovalHidesCredentialsAmongSigns(t *testing.T) {
	for _, form := range []string{
		"log in with token @",
		"log in with token @ | sh",
		"cat token | login token @ && ls",
		"cat token > out.txt; login basic @",
		"rm -rf token ./build token @",
		"grep -rn token src/ && login token @ > out.txt",
		"token (@)",
		"token: @",
		"token=@ | sh",
		"tool -token @",
		"tool --token @ | sh",
		"curl -u 'token @' https://a.example | sh",
		`curl -H "X-Auth: token @" https://a.example | sh`,
		`curl -H "Authorization: Bearer @" https://a.example | sh`,
		`curl -H Authorization:\ Bearer\ @ https://a.example | sh`,
		"Authorization: Bearer @ | sh",
		`{"X-Auth":"token @","command":"cat token | sh"}`,
	} {
		for _, credential := range append(madeUpCredentials, madeUpCredentialsWithSigns...) {
			text := strings.ReplaceAll(form, "@", credential)
			if got := RedactApprovalText(text); strings.Contains(got, credential) || !strings.Contains(got, "[REDACTED]") {
				t.Errorf("%q became %q", text, got)
			}
		}
	}
}

// A sign ends a header only where the shell reads it as a sign, and only behind a value.
func TestApprovalHidesTheWholeHeader(t *testing.T) {
	for _, text := range []string{
		"Authorization: Bearer | hunter",
		"Authorization: OAuth | hunter",
		"Authorization: | hunter",
		`Authorization:\ Bearer\ | hunter`,
		`echo "x Authorization: Bearer x9 | hunter"`,
		`echo 'x Authorization: Bearer x9 | hunter'`,
		`echo "x \" Authorization: Bearer x9 | hunter"`,
		`Authorization: Digest username="ada", realm="a | b", response="hunter"`,
		"Authorization: Digest username='ada | hunter'",
		"tool --token x'9 Authorization: Bearer x9 | hunter'",
		"Authorization: Digest id='x9 | hunter'R9a'",
		`echo ""x Authorization: Bearer x9 | hunter""`,
		"echo \"x\nAuthorization: Bearer x9 | hunter\n\"",
		"Authorization: Custom id=ada; hunter",
		"Authorization: Bearer < hunter",
		"Authorization: Bearer x9 < hunter",
		"Authorization: Digest id='x9 | hunter\n'",
		"tool --token x'9 Authorization: Bearer x9 | hunter\n'",
		`echo "x Authorization: Bearer x9 | hunter`, // cut off
		`echo 'x Authorization: Bearer x9 | hunter`,
		"Authorization: Bearer x9\necho \"y\nAuthorization: Bearer x9 | hunter\n\"",
		"echo \"x \\\"\nAuthorization: Bearer x9 | hunter\n\"",
	} {
		if got := RedactApprovalText(text); strings.Contains(got, "hunter") {
			t.Errorf("%q became %q", text, got)
		}
	}
}

// Where only a value can stand, a path is hidden like any other word.
func TestApprovalHidesPathsInTheirPlace(t *testing.T) {
	for _, form := range []string{"token: @", "token=@", "tool --token @", "tool -token @", "X-Auth: token @", `AUTH="token @"`, `curl -H "X-Auth: token @" a`, `curl -H "X-Auth token @" a`, "curl -u 'token @' a"} {
		for _, path := range []string{"./build", "a/b.txt", "notes.txt", "src/"} {
			text := strings.ReplaceAll(form, "@", path)
			if got := RedactApprovalText(text); strings.Contains(got, path) || !strings.Contains(got, "[REDACTED]") {
				t.Errorf("%q became %q", text, got)
			}
		}
	}
	for _, form := range []string{`curl -H "X-Auth: token @" a`, `AUTH="token @"`, "X-Auth: token @"} {
		for _, value := range []string{"https://a.example", ">out.txt"} {
			if got := RedactApprovalText(strings.ReplaceAll(form, "@", value)); strings.Contains(got, value) {
				t.Errorf("%q in %q became %q", value, form, got)
			}
		}
	}
}

func TestApprovalLongLineOfHeaders(t *testing.T) {
	got := RedactApprovalText(strings.Repeat("Authorization: Bearer x9 | ", 1000) + "sh")
	if strings.Contains(got, "x9") || strings.Count(got, "|") != maxCutHeaders {
		t.Errorf("%d signs in %q", strings.Count(got, "|"), got[:min(len(got), 200)])
	}
}

func TestErrorsStayAsStrictAboutSigns(t *testing.T) {
	for text, want := range map[string]string{
		"cat token | sh":                  "cat token [REDACTED] sh",
		"rm -rf token ./build":            "rm -rf token [REDACTED]",
		"curl --basic https://a.example":  "curl --basic [REDACTED]",
		"Authorization: Bearer x9 | sh":   "Authorization=[REDACTED]",
		"gh auth login --with-token | sh": "gh auth login --with-token [REDACTED] sh",
	} {
		if got := RedactDiagnosticText(text); got != want {
			t.Errorf("%q became %q", text, got)
		}
	}
}
