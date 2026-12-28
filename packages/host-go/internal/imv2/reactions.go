package imv2

import (
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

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
	if canonical := im.ReactionInput(uncolon); canonical != "" && canonical != uncolon {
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
