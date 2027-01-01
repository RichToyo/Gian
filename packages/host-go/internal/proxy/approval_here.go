package proxy

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode"
)

// A credential doesn't always stand right behind its name: a backslash at the end of a line puts it on the next one,
// and a here-string hands it over, "--with-token <<< x". The rules for one line see neither, so these values are
// hidden before those rules run.
//
// Whoever allows a command has to see all that runs. So the text is read as a shell reads it, and only a word that is
// no command can be hidden, without the $(...) in it. Where the reading isn't certain, it stops, and the rest stays.
func hideDistantValues(s string) string {
	hide := distantValues(s, 0)
	sort.SliceStable(hide, func(i, j int) bool { return hide[i].from < hide[j].from })
	var out strings.Builder
	pos := 0
	for _, h := range hide {
		if h.from >= pos {
			out.WriteString(s[pos:h.from] + "[REDACTED]")
			pos = h.to
		}
	}
	return out.String() + s[pos:]
}

type span struct{ from, to int }

// distantValues finds the values in a shell text, or in the strings of a JSON text.
func distantValues(s string, depth int) (hide []span) {
	if depth > 6 || !strings.Contains(s, "<<<") && !strings.Contains(s, `\`) {
		return nil
	}
	if at := jsonBegins.FindStringIndex(s); at != nil && json.Valid([]byte(s[at[1]-1:])) {
		for i := at[1]; i < len(s); i++ {
			if s[i] == '"' {
				w := jsonWord(s, i+1)
				hide = append(hide, w.within(depth)...)
				i = w.to
			}
		}
		return hide
	}
	r := shellReader{s: s, depth: depth}
	r.commands(0, 0)
	return r.hide
}

// A word as the shell or JSON understands it. Each byte of its text knows where it is written.
type word struct {
	from, to int
	text     []byte // a NUL stands for a piece that stays, like $(...)
	at       []span
	target   bool // of a redirection
	behind   bool // a backslash at the end of a line
	quoted   bool
	opaque   bool // holds escapes that aren't read
}

func (w *word) add(c byte, from, to int) {
	w.text = append(w.text, c)
	w.at = append(w.at, span{from, to})
}

// within finds the values in the text of a word, for instance in sh -c '...'.
func (w *word) within(depth int) (hide []span) {
	if !w.opaque {
		for _, h := range distantValues(string(w.text), depth+1) {
			hide = append(hide, w.cover(h.from, h.to)...)
		}
	}
	return hide
}

// cover hides the bytes from i to j of a word. What runs stays, and so does whatever ends a value for the rules for
// one line: without it they would take what follows for a part of the value.
func (w *word) cover(i, j int) (hide []span) {
	stays := func(k int) bool {
		return strings.IndexByte("\x00 \t\r\n\"';,}", w.text[k]) >= 0 || w.text[k] == '\\' && k+1 < j && w.text[k+1] == '\n'
	}
	for ; i < j; i++ {
		if stays(i) {
			continue
		}
		h := w.at[i]
		for i+1 < j && !stays(i+1) && w.at[i+1].from == h.to {
			i++
			h.to = w.at[i].to
		}
		hide = append(hide, h)
	}
	return hide
}

type shellReader struct {
	s       string
	depth   int
	nest    int // of ( and $(
	stopped bool
	hide    []span
}

// commands reads up to the end: 0 for all, or a closing parenthesis.
func (r *shellReader) commands(i int, end byte) int {
	r.nest++
	r.stopped = r.stopped || r.nest > 100
	var line pipeline
	behind := false
	for i < len(r.s) && !r.stopped {
		c, rest := r.s[i], r.s[i:]
		switch {
		case c == ' ' || c == '\t':
			i++
			continue
		case strings.HasPrefix(rest, "\\\n"):
			i, behind = i+2, true
			continue
		case c == '#':
			if n := strings.IndexByte(rest, '\n'); n >= 0 {
				i += n
			} else {
				i = len(r.s)
			}
			r.stopped = end != 0 // the shells don't agree
		case strings.HasPrefix(rest, "&>"), c == '\n' && line.goesOn():
			i++
		case c == '|' && !strings.HasPrefix(rest, "||"):
			line.words = append(line.words, word{text: []byte("|")})
			i += len(pipe.FindString(rest))
		case strings.IndexByte("\n;&|()", c) >= 0:
			r.finish(&line)
			r.stopped = function.MatchString(rest)
			if i++; c == ')' && end == c {
				r.nest--
				return i
			} else if c == '(' {
				i = r.commands(i, ')')
			}
			if c == '(' || c == ')' {
				line.words = append(line.words, word{text: []byte("}")})
			}
		case (c == '<' || c == '>') && !strings.HasPrefix(rest[1:], "("):
			sign := redirection.FindStringSubmatch(rest)
			w := r.word(i + len(sign[0]))
			w.target = true
			if i = w.to; sign[1] == "<<<" {
				line.texts = append(line.texts, w)
			} else {
				line.words = append(line.words, w)
			}
			r.stopped = r.stopped || sign[1] == "<<" // a here-document
		default:
			w := r.word(i)
			w.behind = behind
			line.words = append(line.words, w)
			i = w.to
			r.stopped = r.stopped || w.to == w.from || definition.Match(w.text) || end != 0 && string(w.text) == "case" // its patterns close parentheses
		}
		behind = false
	}
	if r.stopped = r.stopped || end != 0; !r.stopped {
		r.finish(&line)
	}
	return len(r.s)
}

func (r *shellReader) word(i int) word {
	s, w := r.s, word{from: i}
	for i < len(s) && !r.stopped {
		c, rest := s[i], s[i:]
		switch {
		case strings.HasPrefix(rest, "\\\n"):
			i += 2
		case c == '\\' && len(rest) > 1:
			w.add(rest[1], i, i+2)
			i, w.quoted = i+2, true
		case strings.HasPrefix(rest, `$"`):
			i++
		case c == '\'', c == '"', strings.HasPrefix(rest, "$'"):
			i = r.quote(i, &w)
		case runs.MatchString(rest):
			i = r.live(i, &w)
		case strings.IndexByte(" \t\n|&;<>()", c) >= 0:
			r.stopped = c == '(' && i > w.from // a list, a pattern, or a command in zsh
			w.to = i
			return w
		default:
			w.add(c, i, i+1)
			i++
		}
	}
	w.to = i
	return w
}

func (r *shellReader) quote(i int, w *word) int {
	s, start := r.s, i
	escapes := s[i] == '$'
	if escapes {
		i++
	}
	quote := s[i]
	w.quoted = true
	for i++; i < len(s) && !r.stopped; {
		c, next := s[i], byte(0)
		if i+1 < len(s) {
			next = s[i+1]
		}
		switch {
		case c == quote:
			// JSON that isn't whole, or stands in a sentence, is no shell text.
			r.stopped = quote == '"' && (jsonGoesOn.MatchString(s[i+1:]) || start > w.from && strings.IndexByte("[{", s[start-1]) >= 0)
			return i + 1
		case escapes && c == '\\' && next != 0:
			w.opaque = w.opaque || next != '\'' && next != '\\'
			w.add(next, i, i+2)
			i += 2
		case quote == '"' && c == '\\' && next == '\n':
			// A shell within goes on here, too. Kept, so that it knows of the line.
			if (len(w.text)-len(bytes.TrimRight(w.text, `\`)))%2 == 0 {
				w.add(c, i, i+1)
				w.add(next, i+1, i+2)
			}
			i += 2
		case quote == '"' && c == '\\' && next != 0 && strings.IndexByte("$`\"\\", next) >= 0:
			w.add(next, i, i+2)
			i += 2
		case quote == '"' && (c == '$' || c == '`') && runs.MatchString(s[i:]):
			i = r.live(i, w)
		default:
			w.add(c, i, i+1)
			i++
		}
	}
	r.stopped = true // an open quote, or an apostrophe in a sentence
	return i
}

// live goes over a piece that runs, and finds the values in it.
func (r *shellReader) live(i int, w *word) int {
	from, rest := i, r.s[i:]
	if n := len(notReadWithin.FindString(rest)); n > 0 {
		i += n
	} else if r.stopped = !substitution.MatchString(rest); !r.stopped {
		i = r.commands(i+2, ')')
	}
	w.add(0, from, i)
	return i
}

var (
	pipe          = regexp.MustCompile(`^\|&?`)
	redirection   = regexp.MustCompile(`^(<<<|<<|<>|>>|[<>]&|>\||[<>])(?:[ \t]|\\\n)*`)
	function      = regexp.MustCompile(`^\([ \t]*\)`) // "login" could be anything from here on
	definition    = regexp.MustCompile(`^(?:function|alias)$`)
	runs          = regexp.MustCompile("^(?:\\$[({[]|`|[<>]\\()")
	substitution  = regexp.MustCompile(`^(?:\$\((?:[^(]|$)|[<>]\()`)
	notReadWithin = regexp.MustCompile("^(?:`(?s:[^`\\\\]|\\\\.)*`|\\$\\{[\\w!#@*][\\w \\t.:/@%+,=~?*#^-]*\\})") // `...` and ${x}

	jsonBegins = regexp.MustCompile(`^(?:[\w.:/ -]*\n)?\s*[\[{]`) // after the name of the tool
	jsonGoesOn = regexp.MustCompile(`^(?:\s*:|\s*,\s*"|\s*\]\s*$)`)
)

// jsonWord reads a string of valid JSON from behind its first quote.
func jsonWord(s string, i int) word {
	w := word{from: i}
	for s[i] != '"' {
		n, text := 1, s[i:i+1]
		if text == `\` {
			if n = 2; s[i+1] == 'u' {
				n = 6
			}
			if json.Unmarshal([]byte(`"`+s[i:i+n]+`"`), &text) != nil || text == "\x00" {
				text = "?"
			}
		}
		for k, from := 0, i; k < len(text); k, from = k+1, i+n { // the first byte stands for all
			w.add(text[k], from, i+n)
		}
		i += n
	}
	w.to = i
	return w
}

// A pipeline is where a name and a here-string belong together.
type pipeline struct {
	words []word // "|" between its commands, "}" for ( ... )
	texts []word // behind "<<<"
}

func (p *pipeline) goesOn() bool {
	return len(p.words) > 0 && string(p.words[len(p.words)-1].text) == "|"
}

const valueFlag = `--[\w-]*(?:token|secret|password|passwd|api[-_]?key|credential|cookie|auth)`

var (
	// What makes the next word a value, its own rest, or the header behind -H.
	valueName  = regexp.MustCompile(`(?i)^(?:` + valueFlag + `=?|[\w-]*` + secretKeyNameCore + `[\w-]*:|(?:.*[\s:])?(?:basic|bearer|digest|token))$`)
	schemeName = regexp.MustCompile(`(?i)(?:^|[\s:])(?:basic|bearer|digest|token)$`)
	userName   = regexp.MustCompile(`^(?:-[A-Za-z]*[uU]|--(?:proxy-)?user)=?$`)
	ownValue   = regexp.MustCompile(`(?i)^(?:` + valueFlag + `|[\w-]*` + secretKeyNameCore + `[\w-]*)=`)
	headerFlag = regexp.MustCompile(`^(?:-[A-Za-z]*H|--(?:proxy-)?header)$`)
	headerOwn  = regexp.MustCompile(`(?i)^(?:-H|--(?:proxy-)?header=)?[\w-]*` + secretKeyNameCore + `[\w-]*\s*:`)

	// No value: an option, a path behind "token", and a name that a rule for one line looks behind.
	isOption = regexp.MustCompile(`^(?:--[a-z][a-z0-9-]*(?:=|$)|-[A-Za-z]{0,5}$)`)
	isPath   = regexp.MustCompile(`^(?:\.{0,2}|~)/(?:[A-Z]?[a-z._-]*/)*[A-Z]?[a-z._-]*$|^[.~*]+$`)

	authorization = regexp.MustCompile(`(?i)authorization:$`)
	endsNamed     = regexp.MustCompile(`(?i)(?:` + valueFlag + `|\b(?:basic|bearer|digest|token)|` + secretKeyNameCore + `[\w-]*\s*[:=])$|authorization\s*[:=]`)
)

func (r *shellReader) finish(p *pipeline) {
	for i := range p.words {
		r.value(p, i)
	}
	hides := len(p.texts) > 0 && credentialNamed.MatchString(p.allWords()) && !p.runsText()
	for i := range p.texts {
		if w := &p.texts[i]; hides && !endsNamed.Match(w.text) {
			r.hide = append(r.hide, w.cover(0, len(w.text))...)
		} else {
			r.hide = append(r.hide, w.within(r.depth)...)
		}
	}
	*p = pipeline{}
}

// value hides the i-th word, or a part of it, if a name says that it is one and a line ends between the two.
func (r *shellReader) value(p *pipeline, i int) {
	w, before := &p.words[i], ""
	if i > 0 && !p.words[i-1].target {
		before = string(p.words[i-1].text)
	}
	from, text, broken := -1, string(w.text), strings.Contains(r.s[w.from:w.to], "\\\n")
	if m := ownValue.FindStringIndex(text); m != nil && strings.HasPrefix(r.s[w.from:], text[:m[1]]) {
		from = m[1]
	} else if m := headerOwn.FindStringIndex(text); m != nil && (headerFlag.MatchString(before) || text[0] == '-') {
		from = m[1]
	} else if w.target || !broken && !w.behind || isOption.MatchString(text) {
	} else if schemeName.MatchString(before) && (isPath.MatchString(text) || ordinaryWords[strings.ToLower(text)]) {
	} else if valueName.MatchString(before) || i > 1 && authorization.Match(p.words[i-2].text) || userName.MatchString(before) && strings.Contains(text, ":") {
		from = 0
	}
	if from >= 0 && from < len(text) && !endsNamed.MatchString(text[from:]) && (from == 0 || strings.Contains(r.s[w.at[from-1].to:w.to], "\\\n")) {
		r.hide = append(r.hide, w.cover(from, len(text))...)
	} else if w.quoted {
		r.hide = append(r.hide, w.within(r.depth)...)
	}
}

var (
	credentialNamed = regexp.MustCompile(`(?i)pass(?:w|phrase|code|[\s_-]|$)|secret|token|cred|auth(?:[^o]|$)|authorization|log-?in|sign-?in|unlock|cookie|bearer|basic|netrc|\.env\b` +
		`|(?:api|private|access|encryption|load|add)[-_]?key|key(?:ring|chain|[-_]?stdin|[-_]?f)|ssh-add|kinit|cryptsetup|luks|vault|\botp\b|\bsu |\bsudo (?:-\S+ )*-\w*S`)

	// These run the text, or what is in it, unless they have a program of their own.
	runner = regexp.MustCompile(`^(?:(?:ba|da|a|k|mk|z|c|tc|fi|rba|ya|xon|elvi|r|s)?sh|nu|chroot|nsenter|unshare|newgrp|script|telnet|(?:docker|podman|kubectl) run|pwsh|powershell|python[\d.]*|pypy[\d.]*|ipython|node(?:js)?|deno|bun|tsx|ts-node|perl|ruby|irb|php|lua(?:jit)?|tclsh|wish|expect|osascript|R|Rscript|julia|swift|groovy|jshell|ghci|iex|sbcl|guile|racket|octave|scala|elixir|erl|ocaml|clj|clojure|gnuplot` +
		`|\.|source|eval|exec|xargs|parallel|at|batch|crontab|just|ed|ex|vim?|dc|gdb|lldb|psql|mysql|mariadb|sqlite3|duckdb|mongo(?:sh)?|redis-cli|cqlsh|sqlplus|sqlcmd|clickhouse(?:-client|-local)?) `)
	ownProgram = regexp.MustCompile(`^(?:(?:ba|da|a|k|z)?sh (?:-[exuvl]+ )*(?:-[A-Za-z]*c |[^ -]\S*\.(?:ba|z)?sh )|(?:python[\d.]*|node|perl|ruby|php) (?:-u )?[^ -]\S*\.(?:py|[cm]?js|pl|rb|php) |ssh [^ -]\S* [^ $-])`)
	otherShell = regexp.MustCompile(`^(?:(?:sudo|doas) (?:-\S+ )*(?:-\w*[is]|--login|--shell|su)|(?:-\w*[fi]|--(?:input-)?file(?:name)?)[ =]?(?:-|stdin)) `)

	// $SHELL, $(which bash), or sh -c "$(cat)"
	atStart = regexp.MustCompile(`^(?:\||-[A-Za-z]*c)$`)
	unknown = regexp.MustCompile(`^(?:(?:sudo|doas|env|command|nohup|nice|time|if|while|then|do|else|!|-\S*|\w+=\S*) )*\$`)

	compound        = regexp.MustCompile(`^(?:\}|done|fi|esac)$`)
	betweenCommands = regexp.MustCompile(`[;&|\n(){}]+`)
)

func (p *pipeline) allWords() string {
	var all strings.Builder
	for _, w := range p.words {
		all.Write(w.text)
		all.WriteByte(' ')
	}
	return all.String()
}

// runsText says whether a command of the pipeline may run the here-string.
func (p *pipeline) runsText() bool {
	if slices.ContainsFunc(p.words, func(w word) bool { return w.opaque || compound.Match(w.text) }) {
		return true
	}
	words := strings.FieldsFunc(betweenCommands.ReplaceAllString(strings.ReplaceAll(p.allWords(), "\x00", "$"), " | "), notInWord)
	for i := range words {
		words[i] = words[i][strings.LastIndexByte(words[i], '/')+1:]
	}
	for i, name := range words {
		command, _, _ := strings.Cut(strings.Join(words[i:min(len(words), i+50)], " ")+" ", "| ")
		if runner.MatchString(command) && !ownProgram.MatchString(command) || otherShell.MatchString(command) || (i == 0 || atStart.MatchString(words[i-1])) && unknown.MatchString(command) {
			return true
		}
		// The password, or a password and commands.
		if name == "su" && !strings.Contains(command, " -c ") && slices.ContainsFunc(p.texts, func(w word) bool { return bytes.ContainsAny(w.text, " \t\n") }) {
			return true
		}
	}
	return false
}

func notInWord(c rune) bool {
	return !unicode.IsLetter(c) && !unicode.IsDigit(c) && !strings.ContainsRune("./:@%+~$=|_-", c)
}
