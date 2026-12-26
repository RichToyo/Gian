package slackbridge

import (
	"strings"
	"testing"
)

func BenchmarkMrkdwnToMarkdown_LargeMessage(b *testing.B) {
	msg := strings.Repeat("*Build report* <https://ci.example.org/run/42|details> for `host-go` on https://ci.example.org/main :white_check_mark:\n", 128)
	b.SetBytes(int64(len(msg)))
	for b.Loop() {
		if len(SlackMrkdwnToMarkdown(msg)) == 0 {
			b.Fatal("empty Markdown")
		}
	}
}

func BenchmarkMarkdownToMrkdwn_LargeMessage(b *testing.B) {
	msg := strings.Repeat("**Build report** [details](https://ci.example.org/run/42) for `host-go` on https://ci.example.org/main\n", 128)
	b.SetBytes(int64(len(msg)))
	for b.Loop() {
		if len(MarkdownToSlackMrkdwn(msg)) == 0 {
			b.Fatal("empty mrkdwn")
		}
	}
}
