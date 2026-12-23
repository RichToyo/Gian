package storage

import "math"

// Canonical appearance and theme skin defaults (v0.8.2 BE-3, Q22-Q25).
const (
	DefaultAppearanceMode = "system"
	DefaultLightSkin      = "default-light"
	DefaultDarkSkin       = "default-dark"

	SidebarTranslucencyOn  = "on"
	SidebarTranslucencyOff = "off"

	SkinKindSolid    = "solid"
	SkinKindGradient = "gradient"

	SkinMaterialTranslucent = "translucent"
	SkinMaterialOpaque      = "opaque"
	SkinMaterialGradient    = "gradient"

	FrameOpacityMin = 20
	FrameOpacityMax = 100

	// GradientTranslucencyReason matches the skin catalog (packages/web/src/styles/skins/skins.json) verbatim.
	GradientTranslucencyReason = "Gradient skins keep the sidebar opaque so the gradient looks the same on every wallpaper and text stays readable."
)

// SkinTranslucency holds per-skin translucency metadata copied verbatim from
// the skin catalog, packages/web/src/styles/skins/skins.json (the 0.8.2 design
// spec plus the 0.8.3 gradient skins, docs/releases/0.8.3/skins.md).
type SkinTranslucency struct {
	Adjustable     bool    `json:"adjustable"`
	Locked         bool    `json:"locked"`
	Default        bool    `json:"default"`
	DefaultOpacity float64 `json:"defaultOpacity,omitempty"`
	MinOpacity     float64 `json:"minOpacity,omitempty"`
	MaxOpacity     float64 `json:"maxOpacity,omitempty"`
	Step           float64 `json:"step,omitempty"`
	Reason         string  `json:"reason,omitempty"`
}

// SkinSpec holds the non-color catalog metadata for one curated theme skin,
// matching the skin catalog, packages/web/src/styles/skins/skins.json.
type SkinSpec struct {
	ID           string
	Name         string
	Mode         string // "light" or "dark"
	Kind         string // "solid" or "gradient"
	Material     string // "translucent", "opaque", or "gradient"
	Vibrancy     string // "under-window", "sidebar", or ""
	Translucency SkinTranslucency
	AccentHue    float64
	AccentChroma float64
	Partner      string
	Warm         bool
}

var gradientLockedTranslucency = SkinTranslucency{
	Adjustable: false,
	Locked:     true,
	Default:    false,
	Reason:     GradientTranslucencyReason,
}

var skinCatalogList = []SkinSpec{
	// 6 solid light skins
	{
		ID: "default-light", Name: "Default Light", Mode: "light",
		Kind: SkinKindSolid, Material: SkinMaterialTranslucent, Vibrancy: "under-window",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: true, DefaultOpacity: 0.62, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 38, AccentChroma: 0.15, Partner: "default-dark", Warm: true,
	},
	{
		ID: "porcelain", Name: "Porcelain", Mode: "light",
		Kind: SkinKindSolid, Material: SkinMaterialTranslucent, Vibrancy: "under-window",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: true, DefaultOpacity: 0.55, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 260, AccentChroma: 0.18, Partner: "basalt", Warm: false,
	},
	{
		ID: "wisteria", Name: "Wisteria", Mode: "light",
		Kind: SkinKindSolid, Material: SkinMaterialTranslucent, Vibrancy: "under-window",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: true, DefaultOpacity: 0.72, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 302, AccentChroma: 0.17, Partner: "lantern", Warm: false,
	},
	{
		ID: "harbor", Name: "Harbor", Mode: "light",
		Kind: SkinKindSolid, Material: SkinMaterialOpaque, Vibrancy: "under-window",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: false, DefaultOpacity: 0.85, MinOpacity: 0.8, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 232, AccentChroma: 0.13, Partner: "tidewater", Warm: false,
	},
	{
		ID: "spruce", Name: "Spruce", Mode: "light",
		Kind: SkinKindSolid, Material: SkinMaterialOpaque, Vibrancy: "under-window",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: false, DefaultOpacity: 0.85, MinOpacity: 0.8, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 165, AccentChroma: 0.105, Partner: "fernlight", Warm: true,
	},
	{
		ID: "terracotta", Name: "Terracotta", Mode: "light",
		Kind: SkinKindSolid, Material: SkinMaterialOpaque, Vibrancy: "under-window",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: false, DefaultOpacity: 0.9, MinOpacity: 0.9, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 195, AccentChroma: 0.09, Partner: "mulberry", Warm: true,
	},
	// 4 gradient light skins
	{
		ID: "opaline", Name: "Opaline", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 275, AccentChroma: 0.17, Partner: "moonstone", Warm: false,
	},
	{
		ID: "celadon", Name: "Celadon", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 172, AccentChroma: 0.1, Partner: "abyssal", Warm: false,
	},
	{
		ID: "marmalade", Name: "Marmalade", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 355, AccentChroma: 0.17, Partner: "cinder", Warm: true,
	},
	{
		ID: "kingfisher", Name: "Kingfisher", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 50, AccentChroma: 0.155, Partner: "nocturne", Warm: false,
	},
	// 6 solid dark skins
	{
		ID: "default-dark", Name: "Default Dark", Mode: "dark",
		Kind: SkinKindSolid, Material: SkinMaterialTranslucent, Vibrancy: "sidebar",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: true, DefaultOpacity: 0.55, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 45, AccentChroma: 0.14, Partner: "default-light", Warm: true,
	},
	{
		ID: "basalt", Name: "Basalt", Mode: "dark",
		Kind: SkinKindSolid, Material: SkinMaterialTranslucent, Vibrancy: "sidebar",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: true, DefaultOpacity: 0.5, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 245, AccentChroma: 0.12, Partner: "porcelain", Warm: false,
	},
	{
		ID: "lantern", Name: "Lantern", Mode: "dark",
		Kind: SkinKindSolid, Material: SkinMaterialTranslucent, Vibrancy: "sidebar",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: true, DefaultOpacity: 0.72, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 75, AccentChroma: 0.14, Partner: "wisteria", Warm: false,
	},
	{
		ID: "tidewater", Name: "Tidewater", Mode: "dark",
		Kind: SkinKindSolid, Material: SkinMaterialOpaque, Vibrancy: "sidebar",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: false, DefaultOpacity: 0.85, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 195, AccentChroma: 0.11, Partner: "harbor", Warm: false,
	},
	{
		ID: "fernlight", Name: "Fernlight", Mode: "dark",
		Kind: SkinKindSolid, Material: SkinMaterialOpaque, Vibrancy: "sidebar",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: false, DefaultOpacity: 0.85, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 145, AccentChroma: 0.15, Partner: "spruce", Warm: false,
	},
	{
		ID: "mulberry", Name: "Mulberry", Mode: "dark",
		Kind: SkinKindSolid, Material: SkinMaterialOpaque, Vibrancy: "sidebar",
		Translucency: SkinTranslucency{Adjustable: true, Locked: false, Default: false, DefaultOpacity: 0.85, MinOpacity: 0.4, MaxOpacity: 0.95, Step: 0.05},
		AccentHue: 8, AccentChroma: 0.12, Partner: "terracotta", Warm: true,
	},
	// 4 gradient dark skins
	{
		ID: "nocturne", Name: "Nocturne", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 315, AccentChroma: 0.12, Partner: "kingfisher", Warm: false,
	},
	{
		ID: "abyssal", Name: "Abyssal", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 178, AccentChroma: 0.12, Partner: "celadon", Warm: false,
	},
	{
		ID: "cinder", Name: "Cinder", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 85, AccentChroma: 0.13, Partner: "marmalade", Warm: true,
	},
	{
		ID: "moonstone", Name: "Moonstone", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 265, AccentChroma: 0.11, Partner: "opaline", Warm: false,
	},
	// 7 gradient light skins (v0.8.3)
	{
		ID: "peony-mist", Name: "Peony Mist", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 330, AccentChroma: 0.17, Partner: "indigo-slate", Warm: false,
	},
	{
		ID: "apricot-glow", Name: "Apricot Glow", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 55, AccentChroma: 0.12, Partner: "chestnut-gold", Warm: true,
	},
	{
		ID: "meadow-sky", Name: "Meadow Sky", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 268, AccentChroma: 0.16, Partner: "amber-canopy", Warm: false,
	},
	{
		ID: "almond-rose", Name: "Almond Rose", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 5, AccentChroma: 0.13, Partner: "olive-grove", Warm: true,
	},
	{
		ID: "sky-blush", Name: "Sky Blush", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 240, AccentChroma: 0.14, Partner: "indigo-slate", Warm: false,
	},
	{
		ID: "lagoon-iris", Name: "Lagoon Iris", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 305, AccentChroma: 0.16, Partner: "emerald-tide", Warm: false,
	},
	{
		ID: "coral-silk", Name: "Coral Silk", Mode: "light",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 200, AccentChroma: 0.1, Partner: "chestnut-gold", Warm: true,
	},
	// 5 gradient dark skins (v0.8.3)
	{
		ID: "indigo-slate", Name: "Indigo Slate", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 75, AccentChroma: 0.13, Partner: "sky-blush", Warm: false,
	},
	{
		ID: "emerald-tide", Name: "Emerald Tide", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 155, AccentChroma: 0.14, Partner: "lagoon-iris", Warm: false,
	},
	{
		ID: "olive-grove", Name: "Olive Grove", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 125, AccentChroma: 0.12, Partner: "almond-rose", Warm: true,
	},
	{
		ID: "amber-canopy", Name: "Amber Canopy", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 90, AccentChroma: 0.13, Partner: "meadow-sky", Warm: true,
	},
	{
		ID: "chestnut-gold", Name: "Chestnut Gold", Mode: "dark",
		Kind: SkinKindGradient, Material: SkinMaterialGradient, Vibrancy: "",
		Translucency: gradientLockedTranslucency,
		AccentHue: 55, AccentChroma: 0.12, Partner: "apricot-glow", Warm: true,
	},
}

var skinCatalogByID = func() map[string]SkinSpec {
	m := make(map[string]SkinSpec, len(skinCatalogList))
	for _, s := range skinCatalogList {
		m[s.ID] = s
	}
	return m
}()

var legacyAccentHues = []struct {
	name string
	hue  float64
}{
	{"rose", 5},
	{"ember", 35},
	{"citron", 95},
	{"moss", 150},
	{"teal", 195},
	{"azure", 230},
	{"ink", 270},
	{"plum", 320},
}

// SkinCatalog returns a copy of all curated skin definitions.
func SkinCatalog() []SkinSpec {
	out := make([]SkinSpec, len(skinCatalogList))
	copy(out, skinCatalogList)
	return out
}

// LookupSkin returns metadata for a curated skin ID.
func LookupSkin(id string) (SkinSpec, bool) {
	s, ok := skinCatalogByID[id]
	return s, ok
}

// IsValidAppearanceMode reports whether mode is one of light, dark, system.
func IsValidAppearanceMode(mode string) bool {
	return mode == "light" || mode == "dark" || mode == "system"
}

// IsValidSidebarTranslucency reports whether v is "on" or "off".
func IsValidSidebarTranslucency(v string) bool {
	return v == SidebarTranslucencyOn || v == SidebarTranslucencyOff
}

// IsValidSkinID reports whether id is a known curated skin ID.
func IsValidSkinID(id string) bool {
	_, ok := skinCatalogByID[id]
	return ok
}

// IsValidLightSkinID reports whether id is a curated light-mode skin ID.
func IsValidLightSkinID(id string) bool {
	s, ok := skinCatalogByID[id]
	return ok && s.Mode == "light"
}

// IsValidDarkSkinID reports whether id is a curated dark-mode skin ID.
func IsValidDarkSkinID(id string) bool {
	s, ok := skinCatalogByID[id]
	return ok && s.Mode == "dark"
}

// IsGradientSkinID reports whether id is a curated gradient skin ID.
func IsGradientSkinID(id string) bool {
	s, ok := skinCatalogByID[id]
	return ok && s.Kind == SkinKindGradient
}

// IsSolidSkinID reports whether id is a curated solid skin ID.
func IsSolidSkinID(id string) bool {
	s, ok := skinCatalogByID[id]
	return ok && s.Kind == SkinKindSolid
}

// MigrateLegacyAppearance maps v0.8.1 theme/system_light_theme/accent/frame_opacity
// values to v0.8.2 appearance_mode, skin_light, skin_dark, optional sidebar_translucency,
// and optional frame_opacity per skins/settings-ux.md Section 6.
//
// Frame glass & opacity rules (Section 6.4):
//   - oldFrameOpacity == nil (absent): sidebarTranslucency = nil, frameOpacity = nil
//   - *oldFrameOpacity == 100 (legacy glass off): sidebarTranslucency = "off", frameOpacity = nil (removed)
//   - *oldFrameOpacity in 20..99 (legacy glass on): sidebarTranslucency = "on", frameOpacity = kept value
//
// Migration never produces a gradient skin.
func MigrateLegacyAppearance(oldTheme, oldSystemLight, oldAccent string, oldFrameOpacity *int) (appearanceMode, skinLight, skinDark string, sidebarTranslucency *string, frameOpacity *int) {
	switch oldTheme {
	case "light", "warm":
		appearanceMode = "light"
	case "dark":
		appearanceMode = "dark"
	case "system":
		appearanceMode = "system"
	default:
		appearanceMode = "light"
		oldTheme = "warm"
	}

	lightBase := oldSystemLight
	if oldTheme == "light" || oldTheme == "warm" {
		lightBase = oldTheme
	}
	baseLightSkin := DefaultLightSkin
	if lightBase == "light" {
		baseLightSkin = "porcelain"
	}

	skinLight, skinDark = MapLegacyAccentToSkins(oldAccent, baseLightSkin)

	if oldFrameOpacity != nil {
		v := *oldFrameOpacity
		if v >= FrameOpacityMax {
			off := SidebarTranslucencyOff
			sidebarTranslucency = &off
			frameOpacity = nil
		} else if v >= FrameOpacityMin {
			on := SidebarTranslucencyOn
			sidebarTranslucency = &on
			kept := v
			frameOpacity = &kept
		}
	}
	return appearanceMode, skinLight, skinDark, sidebarTranslucency, frameOpacity
}

// MapLegacyAccentToSkins implements the accent-to-skin mapping table from
// skins/settings-ux.md Section 6.2.
func MapLegacyAccentToSkins(accent, baseLightSkin string) (skinLight, skinDark string) {
	if !IsValidLightSkinID(baseLightSkin) {
		baseLightSkin = DefaultLightSkin
	}
	switch accent {
	case "ember":
		return DefaultLightSkin, DefaultDarkSkin
	case "rose":
		return baseLightSkin, "mulberry"
	case "citron":
		return baseLightSkin, DefaultDarkSkin
	case "moss":
		return "spruce", "fernlight"
	case "teal":
		return "harbor", "tidewater"
	case "azure", "ink":
		return "porcelain", "basalt"
	case "plum":
		return baseLightSkin, DefaultDarkSkin
	default:
		return baseLightSkin, DefaultDarkSkin
	}
}

// DeriveDeprecatedAppearance computes backward-compatible v0.8.1 read-only fields
// (theme, accent, system_light_theme) from canonical v0.8.2 appearance settings
// per skins/settings-ux.md Section 6.6.
// frame_opacity is a live optional setting in v0.8.2 (absent = skin default) and
// is intentionally not auto-filled here.
func DeriveDeprecatedAppearance(appearanceMode, skinLight, skinDark string) (theme, accent, systemLightTheme string) {
	if !IsValidAppearanceMode(appearanceMode) {
		appearanceMode = DefaultAppearanceMode
	}
	lightSpec, ok := LookupSkin(skinLight)
	if !ok || lightSpec.Mode != "light" {
		lightSpec = skinCatalogByID[DefaultLightSkin]
	}
	darkSpec, ok := LookupSkin(skinDark)
	if !ok || darkSpec.Mode != "dark" {
		darkSpec = skinCatalogByID[DefaultDarkSkin]
	}

	if lightSpec.Warm {
		systemLightTheme = "warm"
	} else {
		systemLightTheme = "light"
	}

	activeSpec := lightSpec
	switch appearanceMode {
	case "system":
		theme = "system"
		activeSpec = lightSpec
	case "dark":
		theme = "dark"
		activeSpec = darkSpec
	default:
		if lightSpec.Warm {
			theme = "warm"
		} else {
			theme = "light"
		}
		activeSpec = lightSpec
	}

	accent = nearestLegacyAccent(activeSpec.AccentHue)
	return theme, accent, systemLightTheme
}

func nearestLegacyAccent(hue float64) string {
	bestName := "ember"
	bestDist := 360.0
	for _, preset := range legacyAccentHues {
		d := math.Abs(hue - preset.hue)
		if d > 180 {
			d = 360 - d
		}
		if d < bestDist {
			bestDist = d
			bestName = preset.name
		}
	}
	return bestName
}
