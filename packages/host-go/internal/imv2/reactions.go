package imv2

import "strings"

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

var reactionVariationStrippedToCanonical = map[string]string{
	"❤": "❤️",
	"⏸": "⏸️",
}

// NormalizeReactionEmoji converts a reaction emoji or shortcode alias
// (e.g. "-1", "thumbsdown", ":-1::skin-tone-2:") into its canonical Unicode emoji.
func NormalizeReactionEmoji(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	uncolon := strings.Trim(trimmed, ":")
	if idx := strings.Index(uncolon, "::"); idx > 0 {
		uncolon = uncolon[:idx]
	}
	if canonical, ok := reactionShortcodeToEmoji[strings.ToLower(uncolon)]; ok {
		return canonical
	}
	stripped := strings.ReplaceAll(trimmed, "\ufe0f", "")
	if canonical, ok := reactionVariationStrippedToCanonical[stripped]; ok {
		return canonical
	}
	if stripped == "👍" || stripped == "👎" {
		return stripped
	}
	return trimmed
}
