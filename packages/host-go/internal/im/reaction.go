package im

import (
	"strings"
	"unicode/utf8"

	"github.com/forPelevin/gomoji"
)

var reactionShortcodeToEmoji = map[string]string{
	"+1":                  "👍",
	"thumbsup":            "👍",
	"thumbs_up":           "👍",
	"-1":                  "👎",
	"thumbsdown":          "👎",
	"thumbs_down":         "👎",
	"white_check_mark":    "✅",
	"heavy_check_mark":    "✅",
	"x":                   "❌",
	"eyes":                "👀",
	"pray":                "🙏",
	"tada":                "🎉",
	"heart":               "❤️",
	"joy":                 "😂",
	"rocket":              "🚀",
	"double_vertical_bar": "⏸️",
	"repeat":              "🔁",
	"question":            "❓",
	"fire":                "🔥",
}

// ReactionInput accepts only exact legacy aliases or a single emoji.
// The permissive normalization used for reading bridge events is not a validator.
func ReactionInput(raw string) string {
	if len(raw) > 36 {
		return ""
	}
	code := raw
	if len(code) > 2 && strings.HasPrefix(code, ":") && strings.HasSuffix(code, ":") {
		code = code[1 : len(code)-1]
	}
	if alias, ok := reactionShortcodeToEmoji[strings.ToLower(code)]; ok {
		return alias
	}
	if ValidReactionEmoji(raw) {
		return raw
	}
	return ""
}

// ValidReactionEmoji requires an exact Unicode emoji sequence, not a substring
// match. A two-tone kiss sequence can take 35 bytes.
func ValidReactionEmoji(raw string) bool {
	if len(raw) == 0 || len(raw) > 36 || utf8.RuneCountInString(raw) > 16 {
		return false
	}
	info, err := gomoji.GetInfo(raw)
	return err == nil && info.Group != "Component"
}
