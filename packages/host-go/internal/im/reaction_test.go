package im

import (
	"strings"
	"testing"
)

func TestReactionSequences(t *testing.T) {
	for _, s := range []string{"👍", "❤️", "🌎", "🧑🏽‍💻", "🫱🏽‍🫲🏿", "🇨🇦", "1️⃣", "👩🏿‍❤️‍💋‍👨🏼"} {
		if !ValidReactionEmoji(s) {
			t.Errorf("valid sequence rejected: %q", s)
		}
	}
	for _, s := range []string{"", " ", " 👍", "🌎\n", "🌎🌎", "hello", "<script>", "a🌎", "0", "\x00", "\xff", "\u200d", "👍\u200d", "🏽", strings.Repeat("🌎", 17)} {
		if ValidReactionEmoji(s) {
			t.Errorf("accepted invalid sequence: %q", s)
		}
	}
}
