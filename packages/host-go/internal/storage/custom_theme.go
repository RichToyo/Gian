package storage

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// v0.8.4 theme engine settings, stored next to the skin allowlist.
//
//   - custom_theme: the user's custom theme, exactly four "#RRGGBB" colours in
//     slot order (navigation, selection, presence, notifications) plus its own
//     window_gradient and darker_sidebar switches. The web derives every other
//     colour from these four.
//   - window_gradient: the app-wide window gradient switch for the built-in
//     skins (absent: each skin's default).
//   - skin_light / skin_dark may hold CustomSkinID while a custom theme is
//     stored.
const (
	CustomSkinID          = "custom"
	CustomThemeColorCount = 4
	// CustomThemeMaxEncodedBytes bounds the stored JSON (4 x "#RRGGBB" and two
	// booleans encode to about 110 bytes).
	CustomThemeMaxEncodedBytes = 256
)

// CustomTheme is the stored custom theme.
type CustomTheme struct {
	Colors         []string `json:"colors"`
	WindowGradient bool     `json:"window_gradient"`
	DarkerSidebar  bool     `json:"darker_sidebar"`
}

var customThemeColorRe = regexp.MustCompile(`^#[0-9A-Fa-f]{6}$`)

// ValidateCustomTheme checks a custom theme strictly: exactly four colours,
// each "#RRGGBB".
func ValidateCustomTheme(theme CustomTheme) error {
	if len(theme.Colors) != CustomThemeColorCount {
		return fmt.Errorf("custom_theme.colors must hold exactly %d colours", CustomThemeColorCount)
	}
	for i, color := range theme.Colors {
		if !customThemeColorRe.MatchString(color) {
			return fmt.Errorf("custom_theme.colors[%d] must be a #RRGGBB colour", i)
		}
	}
	return nil
}

// NormalizeCustomTheme returns a copy with upper-case colours.
func NormalizeCustomTheme(theme CustomTheme) CustomTheme {
	colors := make([]string, len(theme.Colors))
	for i, color := range theme.Colors {
		colors[i] = strings.ToUpper(color)
	}
	return CustomTheme{Colors: colors, WindowGradient: theme.WindowGradient, DarkerSidebar: theme.DarkerSidebar}
}

// EncodeCustomTheme validates, normalizes and encodes a custom theme for
// storage.
func EncodeCustomTheme(theme CustomTheme) (string, error) {
	if err := ValidateCustomTheme(theme); err != nil {
		return "", err
	}
	b, err := json.Marshal(NormalizeCustomTheme(theme))
	if err != nil {
		return "", err
	}
	if len(b) > CustomThemeMaxEncodedBytes {
		return "", fmt.Errorf("custom_theme is too large")
	}
	return string(b), nil
}

// DecodeCustomTheme reads a stored custom theme; a malformed or invalid row
// reads as no custom theme.
func DecodeCustomTheme(raw string) (*CustomTheme, bool) {
	if len(raw) > CustomThemeMaxEncodedBytes {
		return nil, false
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	var theme CustomTheme
	if err := dec.Decode(&theme); err != nil {
		return nil, false
	}
	if err := ValidateCustomTheme(theme); err != nil {
		return nil, false
	}
	normalized := NormalizeCustomTheme(theme)
	return &normalized, true
}

// IsValidLightSkinSetting reports whether id may be stored as skin_light:
// a curated light skin, or the custom theme when one is stored.
func IsValidLightSkinSetting(id string, hasCustomTheme bool) bool {
	return IsValidLightSkinID(id) || (hasCustomTheme && id == CustomSkinID)
}

// IsValidDarkSkinSetting reports whether id may be stored as skin_dark.
func IsValidDarkSkinSetting(id string, hasCustomTheme bool) bool {
	return IsValidDarkSkinID(id) || (hasCustomTheme && id == CustomSkinID)
}
