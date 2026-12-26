package storage

import (
	"encoding/json"
	"fmt"
	"strings"
)

// rail_scrims (v0.8.4): the frosted overlay the user picked for the sidebar of
// a theme that Surprise me made, per mode:
//
//	{"custom": {"light": "dark"}, "slack-surprise-…": {"light": "none", "dark": "light"}}
//
// A theme or a mode that is missing follows the theme's own default. The key is
// apart from custom_theme and the skin ids, so their stored forms stay as they
// are. The web owns the look (packages/web/src/theme-engine/rail-scrim.ts).

// RailScrimMaxThemes bounds the map. The web keeps the themes the settings
// still name: the custom theme, the light skin and the dark skin.
const RailScrimMaxThemes = 3

var railScrimValues = stringSet("none", "light", "dark")

// RailScrimPick is the scrim picked for one theme; an empty mode has no pick.
type RailScrimPick struct {
	Light string `json:"light,omitempty"`
	Dark  string `json:"dark,omitempty"`
}

// RailScrims maps a theme (CustomSkinID or a Slack Surprise me id) to its picks.
type RailScrims map[string]RailScrimPick

// ParseRailScrims checks the map strictly.
func ParseRailScrims(raw any) (RailScrims, error) {
	themes, ok := raw.(map[string]any)
	if !ok || len(themes) == 0 || len(themes) > RailScrimMaxThemes {
		return nil, fmt.Errorf("rail_scrims must be an object with 1 to %d themes (or null to use each theme's default)", RailScrimMaxThemes)
	}
	picks := make(RailScrims, len(themes))
	for id, entry := range themes {
		if id != CustomSkinID && !(strings.HasPrefix(id, slackSurprisePrefix) && IsSlackThemeID(id)) {
			return nil, fmt.Errorf("rail_scrims keys must be %q or a Slack surprise theme id", CustomSkinID)
		}
		pick, err := parseRailScrimPick(entry)
		if err != nil {
			return nil, err
		}
		picks[id] = pick
	}
	return picks, nil
}

func parseRailScrimPick(entry any) (RailScrimPick, error) {
	var pick RailScrimPick
	modes, ok := entry.(map[string]any)
	if !ok || len(modes) == 0 {
		return pick, fmt.Errorf("rail_scrims entries must be objects with light, dark or both")
	}
	for mode, value := range modes {
		scrim, ok := value.(string)
		if !ok || !railScrimValues[scrim] {
			return pick, fmt.Errorf("rail_scrims values must be one of: none, light, dark")
		}
		switch mode {
		case "light":
			pick.Light = scrim
		case "dark":
			pick.Dark = scrim
		default:
			return pick, fmt.Errorf("rail_scrims entries must be objects with light, dark or both")
		}
	}
	return pick, nil
}

// DecodeRailScrims reads a stored row; a malformed one reads as no picks.
func DecodeRailScrims(raw string) (RailScrims, bool) {
	var value any
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		return nil, false
	}
	picks, err := ParseRailScrims(value)
	return picks, err == nil
}
