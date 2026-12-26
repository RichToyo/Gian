package slackbridge

import (
	"hash/fnv"
	"strings"
)

type emojiPair struct {
	unicode   string
	shortcode string
}

var canonicalEmojiPairs = []emojiPair{
	{"👍", "+1"},
	{"👎", "-1"},
	{"❤️", "heart"},
	{"🎉", "tada"},
	{"🔥", "fire"},
	{"👀", "eyes"},
	{"✅", "white_check_mark"},
	{"😂", "joy"},
	{"🚀", "rocket"},
	{"🙏", "pray"},
	{"👏", "clap"},
	{"💯", "100"},
	{"🤔", "thinking_face"},
	{"😍", "heart_eyes"},
	{"😢", "cry"},
	{"😮", "open_mouth"},
	{"😎", "sunglasses"},
	{"✨", "sparkles"},
	{"💡", "bulb"},
	{"❌", "x"},
	{"⚠️", "warning"},
	{"❓", "question"},
	{"❗", "exclamation"},
	{"👉", "point_right"},
	{"👈", "point_left"},
	{"👆", "point_up_2"},
	{"👇", "point_down"},
	{"👋", "wave"},
	{"😄", "smile"},
	{"🙂", "slightly_smiling_face"},
	{"😊", "blush"},
	{"🙌", "raised_hands"},
	{"👌", "ok_hand"},
	{"💪", "muscle"},
	{"🤯", "exploding_head"},
	{"🥳", "partying_face"},
	{"🫡", "saluting_face"},
	{"😅", "sweat_smile"},
	{"😭", "sob"},
}

var (
	unicodeToShortcode map[string]string
	shortcodeToUnicode map[string]string
)

func init() {
	unicodeToShortcode = make(map[string]string, len(canonicalEmojiPairs)+4)
	shortcodeToUnicode = make(map[string]string, len(canonicalEmojiPairs)+4)
	for _, p := range canonicalEmojiPairs {
		unicodeToShortcode[p.unicode] = p.shortcode
		shortcodeToUnicode[p.shortcode] = p.unicode
		stripped := strings.ReplaceAll(p.unicode, "\ufe0f", "")
		if stripped != p.unicode {
			unicodeToShortcode[stripped] = p.shortcode
		}
	}
	shortcodeToUnicode["thumbsup"] = "👍"
	shortcodeToUnicode["thumbs_up"] = "👍"
	shortcodeToUnicode["thumbsdown"] = "👎"
	shortcodeToUnicode["thumbs_down"] = "👎"
	shortcodeToUnicode["heavy_check_mark"] = "✅"
}

// UnicodeToSlackShortcode converts a Unicode emoji (or :shortcode: / alias) to a canonical Slack
// reaction name without surrounding colons.
func UnicodeToSlackShortcode(emoji string) string {
	e := strings.TrimSpace(emoji)
	if e == "" {
		return ""
	}
	if sc, ok := unicodeToShortcode[e]; ok {
		return sc
	}
	stripped := strings.ReplaceAll(e, "\ufe0f", "")
	if sc, ok := unicodeToShortcode[stripped]; ok {
		return sc
	}
	if canonical := SlackShortcodeToUnicode(e); canonical != "" {
		if sc, ok := unicodeToShortcode[canonical]; ok {
			return sc
		}
	}
	n := strings.Trim(e, ":")
	if idx := strings.Index(n, "::"); idx > 0 {
		n = n[:idx]
	}
	return n
}

// SlackShortcodeToUnicode converts a Slack reaction shortcode (e.g. "+1", "-1", "thumbsdown", or
// "+1::skin-tone-2") into its canonical Unicode emoji. Unknown shortcodes are returned as-is.
func SlackShortcodeToUnicode(name string) string {
	n := strings.Trim(strings.TrimSpace(name), ":")
	if n == "" {
		return ""
	}
	if idx := strings.Index(n, "::"); idx > 0 {
		n = n[:idx]
	}
	if u, ok := shortcodeToUnicode[strings.ToLower(n)]; ok {
		return u
	}
	stripped := strings.ReplaceAll(n, "\ufe0f", "")
	if sc, ok := unicodeToShortcode[stripped]; ok {
		if u, ok := shortcodeToUnicode[sc]; ok {
			return u
		}
	}
	return n
}

var fallbackBotEmojis = []string{
	":robot_face:",
	":zap:",
	":sparkles:",
	":gear:",
	":rocket:",
	":compass:",
	":bulb:",
	":satellite:",
	":crystal_ball:",
	":wrench:",
}

// DeterministicBotEmoji returns a stable Slack icon_emoji fallback for a bot member ID.
func DeterministicBotEmoji(memberID string) string {
	h := fnv.New32a()
	_, _ = h.Write([]byte(memberID))
	idx := int(h.Sum32()) % len(fallbackBotEmojis)
	return fallbackBotEmojis[idx]
}
