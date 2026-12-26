package slackbridge

import (
	"strings"
	"testing"
)

func TestPlaceholderRestoreNestedAndAdjacent(t *testing.T) {
	const literal = "\x00SLKPH0\x00"
	ph := newPlaceholderStore(literal)
	code := ph.add("`run`")
	link := ph.add("[see " + code + "](https://example.org)")
	for range 8 {
		ph.add("unused")
	}
	ten := ph.add("end")
	invalid := ph.prefix + "00\x00" + ph.prefix + "-1\x00" + ph.prefix + "99\x00" + ph.prefix
	input := literal + link + code + ten + link + invalid
	want := literal + "[see `run`](https://example.org)`run`end[see `run`](https://example.org)" + invalid
	if got := ph.restore(input); got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestLargeMessageProtectedLinks(t *testing.T) {
	const md = "[see `run`](https://example.org)\n"
	const slack = "<https://example.org|see `run`>\n"
	if got := MarkdownToSlackMrkdwn(strings.Repeat(md, 128)); got != strings.Repeat(slack, 128) {
		t.Fatalf("unexpected mrkdwn: %.100q", got)
	}
	if got := SlackMrkdwnToMarkdown(strings.Repeat(slack, 128)); got != strings.Repeat(md, 128) {
		t.Fatalf("unexpected Markdown: %.100q", got)
	}
}
