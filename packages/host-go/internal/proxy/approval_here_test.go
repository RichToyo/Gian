package proxy

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"testing"
)

// Behind a flag, and behind "token", the rules for one line may take the sign itself for the value and hide it, too.
var signAlone = regexp.MustCompile(`(--[\w-]+ |\btoken )(?:0?<<<|\\(\r?\n))`)

func expectHidden(t *testing.T, texts map[string]string) {
	t.Helper()
	for text, want := range texts {
		if got := RedactApprovalText(text); got != want && got != signAlone.ReplaceAllString(want, "${1}[REDACTED]$2") {
			t.Errorf("%q became %q, not %q", text, got, want)
		}
	}
}

func expectShown(t *testing.T, texts ...string) {
	t.Helper()
	for _, text := range texts {
		if got := RedactApprovalText(text); got != text {
			t.Errorf("%q became %q", text, got)
		}
	}
}

// Whoever allows a command reads all that runs, also where it stands in a value.
func TestApprovalShowsWhatRunsInAValue(t *testing.T) {
	expectHidden(t, map[string]string{
		`npm login <<< "x$(rm -rf ~/work)y"`:                        `npm login <<< "[REDACTED]$(rm -rf ~/work)[REDACTED]"`,
		"npm login <<< x`rm -rf ~/work`":                            "npm login <<< [REDACTED]`rm -rf ~/work`",
		"npm login <<< x<(rm -rf ~/work)":                           "npm login <<< [REDACTED]<(rm -rf ~/work)",
		"npm login <<< x;rm -rf ~/work":                             "npm login <<< [REDACTED];rm -rf ~/work",
		"npm login <<< x|rm -rf ~/work":                             "npm login <<< [REDACTED]|rm -rf ~/work",
		"npm login <<< x\nrm -rf ~/work":                            "npm login <<< [REDACTED]\nrm -rf ~/work",
		"npm login <<< \\\\\nrm -rf ~/work":                         "npm login <<< [REDACTED]\nrm -rf ~/work",
		"npm login <<< 'x y'\\''z';rm -rf ~/work":                   "npm login <<< '[REDACTED] [REDACTED]'\\''[REDACTED]';rm -rf ~/work",
		"tool --password \\\n\"x$(rm -rf ~/work)\"":                 "tool --password \\\n\"[REDACTED]$(rm -rf ~/work)\"",
		"tool --password \\\n\"$(npm login <<< x; rm -rf ~/work)\"": "tool --password \\\n\"$(npm login <<< [REDACTED]; rm -rf ~/work)\"",
		"curl -u \\\nada:x`rm -rf ~/work` a.example":                "curl -u \\\n[REDACTED]`rm -rf ~/work` a.example",
	})
	expectShown(t,
		`mytool <<< "x$(rm -rf ~/work)"`,
		"mytool <<< \"x`rm -rf ~/work`\"",
		"login '<<<  ';rm -rf ~/work",
		"curl -u \\\\\nrm -rf ~/work",
		"curl -u \\\r\nrm -rf ~/work",
	)
	for _, text := range []string{"x --token \\\\\nrm -rf ~/work", "TOKEN=\\\\\nrm -rf ~/work", "x --token \\\r\nrm -rf ~/work", "x --token \\\x01\nrm -rf ~/work", "TOKEN=\\\nx rm -rf ~/work", `{"command":"tool token \\\n\\\"\\x\nrm -rf ~/work"}`,
		`{"command":"npm login <<< x\nrm -rf ~/work","cwd":"/x"`, `{ "command": "npm login <<< x\nrm -rf ~/work", "cwd": "/x`, `["npm login <<< x\nrm -rf ~/work", "x"`} {
		if got := RedactApprovalText(text); !strings.Contains(got, "rm -rf ~/work") {
			t.Errorf("%q became %q", text, got)
		}
	}
}

// The shell itself says which pieces of a random command run. If the rules for one line show such a piece, it stays.
func TestApprovalShowsWhatBashRuns(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("no bash")
	}
	r := rand.New(rand.NewSource(1))
	pick := func(n int, from ...string) (s string) {
		for range n {
			s += from[r.Intn(len(from))]
		}
		return s
	}
	junk := []string{"x ", "x", "'", `"`, `\`, "$'", "$(", ")", ";", " ", "\n", "`", `\"`, `\'`, `\\`, "--token ", "|", "&&", `\n`, " MARK ", ";MARK ", "$(MARK)", "${x}", "é", "# ", "\\\n", "\\\r\n"}
	commands := make([]string, 4000)
	for i := range commands {
		text := pick(1, "", "", "sh -c '", `x "a" ; `) + pick(1, "login ", "login ", "mytool ", "login token ") + pick(r.Intn(3), junk...) +
			pick(1, "<<<", "<<< ", `<<<"`, "<<<'", "<<<$'", "--token \\\n", "TOKEN=\\\n", "-u \\\n", "--password=\\\n", "-H \"Authorization: \\\n", "--password 'x \\\n") +
			pick(1+r.Intn(6), junk...) + pick(1, ";", "\n", "&&", "$(", "`", `"$(`) + "MARK" + pick(r.Intn(5), junk...)
		for n := 10; strings.Contains(text, "MARK"); n++ {
			text = strings.Replace(text, "MARK", fmt.Sprintf("M_%d", n), 1)
		}
		commands[i] = text
	}
	script := `ulimit -t 60; for n in {10..40}; do eval "M_$n() { echo \$i M_$n >&3; }"; done; x() { :; }; mytool() { :; }; login() { :; }; sh() { [ "$1" = -c ] && eval "$2"; }
i=-1; while IFS= read -r -d '' c; do i=$((i+1)); ( eval "$c" ) </dev/null >/dev/null 2>&1; done`
	cmd := exec.Command(bash, "-c", "exec 3>&1; "+script)
	cmd.Dir = t.TempDir()
	cmd.Env = []string{"PATH=" + cmd.Dir, "HOME=" + cmd.Dir, "LANG=" + os.Getenv("LANG")}
	cmd.Stdin = strings.NewReader(strings.Join(commands, "\x00") + "\x00")
	out, _ := cmd.Output()
	ran := 0
	for line := range strings.Lines(string(out)) {
		var i int
		var mark string
		if n, _ := fmt.Sscan(line, &i, &mark); n != 2 {
			continue
		}
		ran++
		// With a control character in the text only the rules for one line are left.
		if got := RedactApprovalText(commands[i]); !strings.Contains(got, mark) && strings.Contains(RedactApprovalText("\x01"+commands[i]), mark) {
			t.Errorf("%s runs in %q, which became %q", mark, commands[i], got)
		}
	}
	if ran < 300 {
		t.Errorf("only %d pieces ran", ran)
	}
}

func asJSON(s string) string {
	b, _ := json.Marshal(map[string]string{"command": s}) // writes < as \u003c
	return string(b)
}

func TestApprovalHidesHereStrings(t *testing.T) {
	expectHidden(t, map[string]string{
		"gh auth login --with-token <<< swordfish9":                   "gh auth login --with-token <<< [REDACTED]",
		"gh auth login --with-token <<<swordfish9 && ls":              "gh auth login --with-token [REDACTED] && ls",
		`docker login -u ada --password-stdin <<< "swordfish9" | cat`: `docker login -u ada --password-stdin <<< "[REDACTED]" | cat`,
		`npm login <<< 'sword fish'; ls`:                              `npm login <<< '[REDACTED] [REDACTED]'; ls`,
		`npm login <<< $'sword\'fish' --fail`:                         `npm login <<< $'[REDACTED]\'[REDACTED]' --fail`,
		`npm login <<< sword"fish"'9' --fail`:                         `npm login <<< [REDACTED]"[REDACTED]"'[REDACTED]' --fail`,
		`npm login <<< sword\&fish --fail`:                            `npm login <<< [REDACTED] --fail`,
		"npm login <<< \\\n  swordfish9 \\\n  --fail":                 "npm login <<< \\\n  [REDACTED] \\\n  --fail",
		"npm login <<< $NPM_TOKEN":                                    "npm login <<< [REDACTED]",
		"sudo -S ls <<< swordfish9":                                   "sudo -S ls <<< [REDACTED]",
		"su -c ls <<< 'sword fish'":                                   "su -c ls <<< '[REDACTED] [REDACTED]'",
		"su ada <<< swordfish9":                                       "su ada <<< [REDACTED]",
		"kinit ada <<< swordfish9":                                    "kinit ada <<< [REDACTED]",
		"bw unlock <<< swordfish9":                                    "bw unlock <<< [REDACTED]",
		"npm login <<< --token swordfish9":                            "npm login <<< --token [REDACTED]",
		"security unlock-keychain <<< swordfish9":                     "security unlock-keychain <<< [REDACTED]",
		"cryptsetup open /dev/x y <<< swordfish9":                     "cryptsetup open /dev/x y <<< [REDACTED]",
		"cat <<< swordfish9 | npm login":                              "cat <<< [REDACTED] | npm login",
		"cat <<< swordfish9 |\n  npm login":                           "cat <<< [REDACTED] |\n  npm login",
		"cat <<< swordfish9 > .netrc":                                 "cat <<< [REDACTED] > .netrc",
		"ssh ada.example sudo -S ls <<< swordfish9":                   "ssh ada.example sudo -S ls <<< [REDACTED]",
		"sh -c 'npm login' <<< swordfish9":                            "sh -c 'npm login' <<< [REDACTED]",
		"python3 login.py <<< swordfish9":                             "python3 login.py <<< [REDACTED]",
		`cd "$(pwd)" && npm login <<< swordfish9`:                     `cd "$(pwd)" && npm login <<< [REDACTED]`,
		"# don't\nnpm login <<< swordfish9":                           "# don't\nnpm login <<< [REDACTED]",
		"sh -c 'npm login <<< swordfish9'":                            "sh -c 'npm login <<< [REDACTED]'",
		`sh -c 'npm login <<< '\''swordfish9'\'' && ls'`:              `sh -c 'npm login <<< '\''[REDACTED]'\'' && ls'`,
		`sh -c 'npm login <<< '"'"'swordfish9'"'"' && ls'`:            `sh -c 'npm login <<< '"'"'[REDACTED]'"'"' && ls'`,
		`sh -c "npm login <<< \"swordfish9\" && ls"`:                  `sh -c "npm login <<< \"[REDACTED]\" && ls"`,
		`{"command":"npm login <<< \"swordfish9\" && ls","cwd":"/x"}`: `{"command":"npm login <<< \"[REDACTED]\" && ls","cwd":"/x"}`,
		`{"command":"npm login \u003c\u003c\u003c swordfish9\nls"}`:   `{"command":"npm login \u003c\u003c\u003c [REDACTED]\nls"}`,
		asJSON(asJSON("npm login <<< swordfish9") + " "):              asJSON(asJSON("npm login <<< [REDACTED]") + " "),
	})
}

// A text is no credential if nothing says so, and what runs is none even if something does.
func TestApprovalKeepsHereStrings(t *testing.T) {
	expectShown(t,
		"mytool <<< hello",
		"cat <<< 'hello you' > out.txt",
		"grep -c x <<< hello && ls",
		"npm login; cat <<< hello",
		"cat <<< hello; npm login",
		"npm login <<<",
		"npm login <<< ${NPM}",
		"while read line; do echo $line; done <<< 'a b'",
		// A reading that isn't certain ends.
		"cat <<EOF\nx\nEOF\nnpm login <<< hello",
		"echo $((1 + 2)); npm login <<< hello",
		"x=(a b); npm login <<< hello",
		"login() { bash; }; login <<< hello",
		"login () { bash; }; login <<< hello",
		"function login { bash; }; login <<< hello",
		"alias login=bash\nlogin <<< hello",
		"don't npm login <<< hello",
	)
	for _, command := range []string{
		"bash", "/bin/sh -s x.sh", "bash -e", "$SHELL", "$(which bash)", "\"$PYTHON\" -", "sudo -u ada bash", "sudo -i", "sudo su", "doas -s", "env X=1 zsh -l", "busybox sh", "chroot /x", "docker run -i alpine", "nc -l 1 | sh", "sh -c bash", `bash -c "$(cat)"`, `sh -c "env X=1 $(cat)"`, `sh -c 'x; $(cat)'`, "python3 -c 'os.system(input())'", "perl -ne 'system($_)'", `ssh ada.example "$(cat)"`, "$'x\\nbash'", "(bash)",
		". /dev/stdin", "source /dev/stdin", `eval "$(cat)"`, "xargs rm -rf", "parallel", "at now", "batch", "crontab -", "make -f -", "gmake -f -", "su - ada", "ssh ada.example", "ssh -i key ada.example",
		"python3 -", "node", "bun run -", "deno run -", "Rscript -", "tclsh", "perl", "osascript", "psql", "redis-cli", "duckdb", "mongosh", "kubectl apply -f -", "kubectl apply --filename=-", "docker build -f - .", "wget -i -",
	} {
		expectShown(t, command+" <<< 'rm -rf ~/work'")
		for _, named := range []string{command + " --password-file x <<< 'rm -rf ~/work'", "npm login | " + command + " <<< 'rm -rf ~/work'", command + " <<< 'rm -rf ~/work' | npm login", asJSON("npm login | " + command + " <<< 'rm -rf ~/work'")} {
			if got := RedactApprovalText(named); !strings.Contains(got, "rm -rf ~/work") {
				t.Errorf("%q became %q", named, got)
			}
		}
	}
}

func TestApprovalHidesValuesOnTheNextLine(t *testing.T) {
	expectHidden(t, map[string]string{
		"tool --password \\\n  swordfish9 \\\n  --fail":                          "tool --password \\\n  [REDACTED] \\\n  --fail",
		"tool --password \\\n\\\n \t\\\n swordfish9 && ls":                       "tool --password \\\n\\\n \t\\\n [REDACTED] && ls",
		"tool --password=\\\nswordfish9 --fail":                                  "tool --password=[REDACTED]\n[REDACTED] --fail",
		"tool --password \\\n  'swordfish9' --fail":                              "tool --password \\\n  '[REDACTED]' --fail",
		"tool --password sword\\\nfish9 --fail":                                  "tool --password [REDACTED]\n[REDACTED] --fail",
		"tool --password \"sword \\\nfish9\" --fail":                             "tool --password [REDACTED] \\\n[REDACTED]\" --fail",
		"export TOKEN=\\\nswordfish9":                                            "export TOKEN [REDACTED]\n[REDACTED]",
		"curl -u \\\n  ada:swordfish9 \\\n  https://a.example":                   "curl -u \\\n  [REDACTED] \\\n  https://a.example",
		"curl --user \\\n  'ada:swordfish9' -o out.txt":                          "curl --user \\\n  '[REDACTED]' -o out.txt",
		"login token \\\n  swordfish9 --fail":                                    "login token \\\n  [REDACTED] --fail",
		"login token \\\n  /cFs/WphsQ --fail":                                    "login token \\\n  [REDACTED] --fail",
		"X-Api-Key: \\\n  swordfish9 && ls":                                      "X-Api-Key=[REDACTED]\n  [REDACTED] && ls",
		"Authorization: \\\n  Bearer swordfish9":                                 "Authorization=[REDACTED]\n  Bearer [REDACTED]",
		"Authorization: Custom \\\n  swordfish9 -o a":                            "Authorization=[REDACTED]\n  [REDACTED] -o a",
		"Authorization: Bearer \\\n  swordfish9 -o a":                            "Authorization=[REDACTED]\n  [REDACTED] -o a",
		"curl -H 'Authorization: Bearer \\\nswordfish9' a.example":               "curl -H 'Authorization=[REDACTED]\n[REDACTED]' a.example",
		"curl -H \"X-Api-Key: \\\n  swordfish9\" a.example":                      "curl -H \"X-Api-Key=[REDACTED]\n  [REDACTED]\" a.example",
		"sh -c 'tool --password \\\n  swordfish9' && ls":                         "sh -c 'tool --password \\\n  [REDACTED]' && ls",
		"sh -c \"curl -u \\\\\n  ada:swordfish9\" && ls":                         "sh -c \"curl -u \\\\\n  [REDACTED]\" && ls",
		`{"command":"curl -u \\\n\tada:swordfish9 \\\n\t--fail"}`:                `{"command":"curl -u \\\n\t[REDACTED] \\\n\t--fail"}`,
		`{"command":"tool --password \\\n  swordfish9 \\\n  --fail"}`:            `{"command":"tool --password [REDACTED]  [REDACTED] \\\n  --fail"}`,
		"Bash\n" + `{"command":"tool --password \\\n  swordfish9 \\\n  --fail"}`: "Bash\n" + `{"command":"tool --password [REDACTED]  [REDACTED] \\\n  --fail"}`,
	})
}

func TestApprovalKeepsTheNextLine(t *testing.T) {
	expectShown(t,
		"curl \\\n  --fail \\\n  -o out.txt \\\n  https://a.example",
		"rm -rf build \\\n  && ls",
		"curl -u \\\n  ada https://a.example", // no password in it
		"sudo -u \\\n  ada ls",
		"echo 'a \\\nb' && ls",
		"echo sword\\\nfish",
	)
	// What follows a name without a value stays, and so does an ordinary word.
	for text, rest := range map[string]string{
		"tool --password \\\n  --fail -o out.txt":     "\n  --fail -o out.txt",
		"tool --password \\\n  | sh":                  "\n  | sh",
		"tool --password \\\n  && rm -rf build":       "\n  && rm -rf build",
		"tool --password \\\n  > out.txt":             "\n  > out.txt",
		"tool --password > ou\\\nt.txt":               " ou\\\nt.txt",
		"tool --password \\\n  \"$(pass show x)\" -v": "\n  \"$(pass show x)\" -v",
		"rm token \\\n  cache":                        "\n  cache",
		"rm token \\\n  ~/Library/caches/":            "\n  ~/Library/caches/",
		"sh -c 'tool --password \\\n' && ls":          "\n' && ls",
	} {
		if got := RedactApprovalText(text); !strings.HasSuffix(got, rest) {
			t.Errorf("%q became %q", text, got)
		}
	}
}

// Every form with every way to write the credential: nothing of it stays, and the commands around it do.
func TestApprovalHidesDistantCredentials(t *testing.T) {
	credentials := []string{"kingfisher9", "Xk29/aB+c==", "p.w-9_Z", "hunter", "x:y@z", "9%^*!?#k", "king<fisher9&x", "king'fisher9", `king"fisher9`}
	bare := strings.NewReplacer("*", `\*`, "!", `\!`, "?", `\?`, "'", `\'`, "<", `\<`, "&", `\&`, `"`, `\"`).Replace
	single := func(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
	writers := []func(string) string{
		bare,
		single,
		func(s string) string { return `"` + strings.ReplaceAll(s, `"`, `\"`) + `"` },
		func(s string) string { return "$'" + strings.ReplaceAll(s, "'", `\'`) + "'" },
		func(s string) string { return s[:3] + single(s[3:]) },
		func(s string) string { return s[:3] + "\\\n" + bare(s[3:]) },
	}
	inDouble := func(s string) string {
		return `sh -c "` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, "$", `\$`).Replace(s) + `"`
	}
	wrappers := []func(string) string{
		func(s string) string { return s },
		func(s string) string { return "sh -c " + single(s) },
		func(s string) string { return "sh -c '" + strings.ReplaceAll(s, "'", `'"'"'`) + "'" },
		inDouble,
		asJSON,
		func(s string) string {
			var b strings.Builder
			enc := json.NewEncoder(&b)
			enc.SetEscapeHTML(false)
			_ = enc.Encode([]string{s})
			return b.String()
		},
		func(s string) string { return "sh -c " + single(inDouble(s)) },
		func(s string) string { return asJSON("sh -c " + single(s)) },
		func(s string) string { return asJSON(inDouble(s)) },
		func(s string) string { return asJSON(asJSON(s)) },
	}
	for _, form := range []string{
		"gh auth login --with-token <<< @", "gh auth login --with-token <<<@", "npm login 0<<< @", "npm login <<< \\\n  @",
		"tool --password \\\n  @", "tool --api-key=\\\n@", "login token \\\n@", "curl -u \\\n  ada:@", "tool --secret \\\n\\\n  @",
		"curl -H Authorization:\\ Bearer\\ \\\n@",
	} {
		for i, write := range writers {
			for j, wrap := range wrappers {
				for _, credential := range credentials {
					text := wrap("echo first && " + strings.ReplaceAll(form, "@", write(credential)) + " && echo last")
					got := strings.NewReplacer(`\\u0026`, "&", `\u0026`, "&").Replace(RedactApprovalText(text))
					for n := 0; n+5 <= len(credential); n++ {
						if strings.Contains(got, credential[n:n+5]) {
							t.Errorf("%d %d: %q became %q", i, j, text, got)
							break
						}
					}
					if !strings.Contains(got, "echo first && ") || !strings.Contains(got, "echo last") {
						t.Errorf("%d %d: %q lost a command: %q", i, j, text, got)
					}
				}
			}
		}
	}
}

func TestErrorsStayAsTheyAre(t *testing.T) {
	for text, want := range map[string]string{
		"gh auth login --with-token <<< swordfish9": "gh auth login --with-token [REDACTED] swordfish9",
		"npm login <<< swordfish9":                  "npm login <<< swordfish9",
		"token \\\n  cache":                         "token [REDACTED]\n  cache",
	} {
		if got := RedactDiagnosticText(text); got != want {
			t.Errorf("%q became %q, not %q", text, got, want)
		}
	}
}

func TestApprovalHidesManyDistantValues(t *testing.T) {
	text := strings.Repeat("tool --password \\\n  swordfish9 && npm login <<< 'sword fish'\n", 400)
	if got := RedactApprovalText(text); strings.Contains(got, "fish") || strings.Count(got, "npm login <<< '[REDACTED] [REDACTED]'\n") != 400 {
		t.Errorf("something stayed readable: %q", got[max(0, strings.Index(got, "fish")-100):][:200])
	}
}
