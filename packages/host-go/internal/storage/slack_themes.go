package storage

import "strings"

// v0.8.5 Slack themes. skin_light and skin_dark may also hold a Slack theme
// id: "slack-<theme>", or "slack-surprise-<navigation>-<step>-<accent>-
// <presence>-<badge>" for a Surprise me result. One Slack theme covers both
// modes, so the same ids are valid in both slots. The web owns the colours
// (packages/web/src/theme-engine/slack-themes.ts, whose tests check that the
// two lists agree); the Host only checks the id. They are not part of the
// skin catalog in skins.go.
const (
	slackThemePrefix    = "slack-"
	slackSurprisePrefix = "slack-surprise-"
)

var slackThemeIDs = stringSet(
	// Single color
	"aubergine", "clementine", "banana", "jade", "lagoon", "barbra", "gray", "mood-indigo",
	// Vision assistive
	"tritanopia", "protanopia-and-deuteranopia",
	// Fun and new
	"raspberry-beret", "big-business", "pog", "mint-chip", "pbj", "chill-vibes",
	"forest-floor", "slackr", "sea-glass", "lemon-lime", "falling-leaves", "sunrise",
	// Updated classics
	"choco-mint", "cmyk", "haberdashery", "hoth", "ochin", "sweet-treat",
)

var slackFamilies = stringSet(
	"gray", "tomato", "paprika", "tangerine", "campfire", "honeycomb", "sunflower",
	"grass", "cilantro", "mojito", "jade", "aquarium", "lagoon", "ocean",
	"indigo", "aubergine", "sangria", "flamingo", "rose", "horchata",
)

var slackNavigationSteps = stringSet("0", "5", "10", "60", "70", "80")

func stringSet(values ...string) map[string]bool {
	set := make(map[string]bool, len(values))
	for _, value := range values {
		set[value] = true
	}
	return set
}

// IsSlackThemeID reports whether id names a Slack theme or a Surprise me
// result.
func IsSlackThemeID(id string) bool {
	if rest, ok := strings.CutPrefix(id, slackSurprisePrefix); ok {
		parts := strings.Split(rest, "-")
		return len(parts) == 5 && slackFamilies[parts[0]] && slackNavigationSteps[parts[1]] &&
			slackFamilies[parts[2]] && slackFamilies[parts[3]] && slackFamilies[parts[4]]
	}
	name, ok := strings.CutPrefix(id, slackThemePrefix)
	return ok && slackThemeIDs[name]
}
