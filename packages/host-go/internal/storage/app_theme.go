package storage

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// One theme for light and dark (v0.8.4).
//
// app_theme is the truth. It holds
//
//	default, porcelain, wisteria, …  a plain theme: a pair of skins (PlainThemes)
//	slack-<id>                       a Slack theme
//	slack-surprise-…                 a Surprise me result that isn't saved
//	custom                           four colours that aren't saved (custom_theme)
//	saved-<id>                       one of saved_themes
//
// skin_light, skin_dark and, for a saved theme, custom_theme and rail_scrims
// are written from it, so older clients, an older Host and the menubar show
// the same. An older client or Host writes those rows only: when they no longer
// say what app_theme says, they win, and the theme is read from them.
const (
	AppThemeDefault  = "default"
	savedThemePrefix = "saved-"

	SavedThemeCustom = "custom" // value: a CustomTheme
	SavedThemeSlack  = "slack"  // value: a Slack Surprise me id

	SavedThemesMax    = 50
	SavedThemeNameMax = 60

	// AdoptedThemeID is the saved theme made of the one custom theme people had
	// before saved themes, under the name it had in Settings.
	AdoptedThemeID   = "custom"
	adoptedThemeName = "Custom theme"
)

// PlainTheme is two skins that make one theme.
type PlainTheme struct{ ID, Light, Dark string }

// PlainThemes is the one table that pairs the skins. packages/shared/src/skins.ts
// has the same one, and the tests compare both with the catalog's partners.
var PlainThemes = []PlainTheme{
	{AppThemeDefault, DefaultLightSkin, DefaultDarkSkin},
	{"porcelain", "porcelain", "basalt"},
	{"wisteria", "wisteria", "lantern"},
	{"harbor", "harbor", "tidewater"},
	{"spruce", "spruce", "fernlight"},
	{"terracotta", "terracotta", "mulberry"},
}

// removedSkins are the gradient skins that v0.8.4 took out, with their mode.
// They are still accepted, from a stored setting or an older client, and read
// as that mode's default skin.
var removedSkins = map[string]string{
	"opaline": "light", "celadon": "light", "marmalade": "light", "kingfisher": "light",
	"peony-mist": "light", "apricot-glow": "light", "meadow-sky": "light", "almond-rose": "light",
	"sky-blush": "light", "lagoon-iris": "light", "coral-silk": "light",
	"nocturne": "dark", "abyssal": "dark", "cinder": "dark", "moonstone": "dark",
	"indigo-slate": "dark", "emerald-tide": "dark", "olive-grove": "dark", "amber-canopy": "dark",
	"chestnut-gold": "dark",
}

// RemovedSkinMode is the mode a removed skin had.
func RemovedSkinMode(id string) (string, bool) {
	mode, ok := removedSkins[id]
	return mode, ok
}

// SavedTheme is one of the user's own themes.
type SavedTheme struct {
	ID   string
	Name string
	// Custom or Slack is the value, never both.
	Custom *CustomTheme
	Slack  string
	// RailScrims holds the scrims picked for it (rail_scrims.go).
	RailScrims RailScrimPick
	// CreatedAt orders the list, newest first (Unix milliseconds).
	CreatedAt int64
}

type savedThemeJSON struct {
	ID         string          `json:"id"`
	Name       string          `json:"name"`
	Kind       string          `json:"kind"`
	Value      json.RawMessage `json:"value"`
	RailScrims *RailScrimPick  `json:"rail_scrims,omitempty"`
	CreatedAt  int64           `json:"created_at"`
}

func (s SavedTheme) MarshalJSON() ([]byte, error) {
	out := savedThemeJSON{ID: s.ID, Name: s.Name, Kind: s.kind(), CreatedAt: s.CreatedAt}
	var value any = s.Slack
	if s.Custom != nil {
		value = s.Custom
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	out.Value = raw
	if s.RailScrims != (RailScrimPick{}) {
		out.RailScrims = &s.RailScrims
	}
	return json.Marshal(out)
}

func (s SavedTheme) kind() string {
	if s.Custom != nil {
		return SavedThemeCustom
	}
	return SavedThemeSlack
}

// skin is what skin_light and skin_dark hold for it, and its key in rail_scrims.
func (s SavedTheme) skin() string {
	if s.Custom != nil {
		return CustomSkinID
	}
	return s.Slack
}

// ThemeNote says that the theme changed by itself, because its skin was removed
// or because there were two: the skins somebody had. It stays until it is closed.
type ThemeNote struct {
	Light string `json:"light"`
	Dark  string `json:"dark"`
}

// ThemeState is all that is stored about the theme.
type ThemeState struct {
	// Theme is app_theme; empty while only the mode on screen can decide
	// between two themes, which a client reports (ThemePatch.Shown).
	Theme      string
	SkinLight  string
	SkinDark   string
	Custom     *CustomTheme
	RailScrims RailScrims
	Saved      []SavedTheme
	Note       *ThemeNote
}

func plainThemeOf(id string) (PlainTheme, bool) {
	for _, theme := range PlainThemes {
		if theme.ID == id {
			return theme, true
		}
	}
	return PlainTheme{}, false
}

func isSurpriseID(id string) bool {
	return strings.HasPrefix(id, slackSurprisePrefix) && IsSlackThemeID(id)
}

func (s ThemeState) saved(theme string) (SavedTheme, bool) {
	id, ok := strings.CutPrefix(theme, savedThemePrefix)
	if !ok {
		return SavedTheme{}, false
	}
	for _, saved := range s.Saved {
		if saved.ID == id {
			return saved, true
		}
	}
	return SavedTheme{}, false
}

// skins are the two skins of a theme; false when there is no such theme.
func (s ThemeState) skins(theme string) (light, dark string, ok bool) {
	if plain, ok := plainThemeOf(theme); ok {
		return plain.Light, plain.Dark, true
	}
	if IsSlackThemeID(theme) || (theme == CustomSkinID && s.Custom != nil) {
		return theme, theme, true
	}
	if saved, ok := s.saved(theme); ok {
		return saved.skin(), saved.skin(), true
	}
	return "", "", false
}

func sameCustomTheme(a, b *CustomTheme) bool {
	if a == nil || b == nil {
		return a == b
	}
	return slices.Equal(a.Colors, b.Colors) && a.WindowGradient == b.WindowGradient && a.DarkerSidebar == b.DarkerSidebar
}

// says reports whether the older rows say what theme says.
func (s ThemeState) says(theme string) bool {
	light, dark, ok := s.skins(theme)
	if !ok || light != s.SkinLight || dark != s.SkinDark {
		return false
	}
	saved, ok := s.saved(theme)
	return !ok || ((saved.Custom == nil || sameCustomTheme(saved.Custom, s.Custom)) && saved.RailScrims == s.RailScrims[saved.skin()])
}

// themeOf is the theme of a skin that the older rows name; a saved theme when
// the rows are exactly that.
func (s ThemeState) themeOf(skin string) string {
	for _, saved := range s.Saved {
		if saved.skin() == skin && (saved.Custom == nil || sameCustomTheme(saved.Custom, s.Custom)) &&
			saved.RailScrims == s.RailScrims[skin] {
			return savedThemePrefix + saved.ID
		}
	}
	if skin == CustomSkinID || IsSlackThemeID(skin) {
		return skin
	}
	for _, plain := range PlainThemes {
		if skin == plain.Light || skin == plain.Dark {
			return plain.ID
		}
	}
	return AppThemeDefault
}

// oneOf is the rule for two different themes: the one that isn't Default, or
// the one of the mode on screen. Empty when mode is System: only a client knows
// what that shows.
func oneOf(light, dark, mode string) string {
	switch {
	case light == dark, dark == AppThemeDefault:
		return light
	case light == AppThemeDefault:
		return dark
	case mode == "light":
		return light
	case mode == "dark":
		return dark
	}
	return ""
}

// use makes theme the theme in use and writes the older rows from it.
func (s *ThemeState) use(theme string) {
	light, dark, ok := s.skins(theme)
	if !ok {
		theme, light, dark = AppThemeDefault, DefaultLightSkin, DefaultDarkSkin
	}
	s.Theme, s.SkinLight, s.SkinDark = theme, light, dark
	if saved, ok := s.saved(theme); ok {
		if saved.Custom != nil {
			custom := *saved.Custom
			s.Custom = &custom
		}
		s.RailScrims = nil
		if saved.RailScrims != (RailScrimPick{}) {
			s.RailScrims = RailScrims{saved.skin(): saved.RailScrims}
		}
	}
}

// ResolveTheme reads the stored rows. s.Theme is the app_theme row, or empty.
// firstTime: there is no saved_themes row yet, so the one custom theme becomes
// the first saved one. legacy: the skins come from the 0.8.1 theme and accent,
// so nobody picked them and there is nothing to say about them.
func ResolveTheme(s ThemeState, mode string, firstTime, legacy bool) ThemeState {
	if firstTime && s.Custom != nil {
		s.Saved = []SavedTheme{{ID: AdoptedThemeID, Name: adoptedThemeName, Custom: s.Custom, RailScrims: s.RailScrims[CustomSkinID]}}
	}
	if s.Theme != "" && s.says(s.Theme) {
		return s
	}
	was := ThemeNote{Light: s.SkinLight, Dark: s.SkinDark}
	s.SkinLight, s.SkinDark = currentSkin(was.Light), currentSkin(was.Dark)
	light, dark := s.themeOf(s.SkinLight), s.themeOf(s.SkinDark)
	if s.Note == nil && ((light != dark && !legacy) || s.SkinLight != was.Light || s.SkinDark != was.Dark) {
		s.Note = &was
	}
	if legacy {
		mode = "dark" // The accent led the dark skin; the light one may be the neutral base.
	}
	s.Theme = oneOf(light, dark, mode)
	if s.Theme != "" {
		s.use(s.Theme)
	}
	return s
}

func currentSkin(id string) string {
	switch removedSkins[id] {
	case "light":
		return DefaultLightSkin
	case "dark":
		return DefaultDarkSkin
	}
	return id
}

// ThemePatch is what one settings patch says about the theme.
type ThemePatch struct {
	// Theme is app_theme.
	Theme *string
	// Shown settles two different themes: the mode a window shows.
	Shown string
	// Saved changes saved_themes entry by entry, so two windows that save at
	// the same time lose nothing.
	Saved map[string]SavedThemePatch
	// CloseNote closes the note.
	CloseNote bool

	// The older rows. Legacy marks skins that come from a 0.8.1 theme or accent.
	SkinLight, SkinDark *string
	Legacy              bool
	Custom              *CustomTheme
	ClearCustom         bool
	RailScrims          RailScrims
	SetRailScrims       bool
}

// SavedThemePatch changes one saved theme; absent fields stay.
type SavedThemePatch struct {
	Delete        bool
	Name          *string
	Custom        *CustomTheme
	Slack         string
	RailScrims    RailScrimPick
	SetRailScrims bool
	CreatedAt     *int64
}

// Apply changes the state. mode is the mode after the patch; now is the time in
// Unix milliseconds.
func (s ThemeState) Apply(patch ThemePatch, mode string, now int64) (ThemeState, error) {
	if s.Theme == "" {
		shown := mode
		if patch.Shown != "" {
			shown = patch.Shown
		}
		if theme := oneOf(s.themeOf(s.SkinLight), s.themeOf(s.SkinDark), shown); theme != "" {
			s.use(theme)
		}
	}
	if patch.CloseNote {
		s.Note = nil
	}
	theme := s.Theme

	// The older rows, as an older client writes them.
	_, wasSaved := s.saved(theme)
	if patch.Custom != nil {
		s.Custom = patch.Custom
	}
	if patch.SetRailScrims {
		s.RailScrims = patch.RailScrims
	}
	if patch.ClearCustom {
		s.Custom = nil
		if s.SkinLight == CustomSkinID {
			theme, s.SkinLight = AppThemeDefault, DefaultLightSkin
		}
		if s.SkinDark == CustomSkinID {
			theme, s.SkinDark = AppThemeDefault, DefaultDarkSkin
		}
	}
	if !patch.ClearCustom && (patch.Custom != nil || patch.SetRailScrims) && theme != "" && !s.says(theme) {
		// The colours or the scrim of a saved theme, changed by somebody who
		// doesn't know saved themes: a try-out, and the saved one stays.
		theme = s.themeOf(s.SkinLight)
	}
	if patch.SkinLight != nil || patch.SkinDark != nil {
		var err error
		if theme, err = s.fromSkins(patch, theme, mode); err != nil {
			return s, err
		}
	}

	if err := s.changeSaved(patch.Saved, now); err != nil {
		return s, err
	}
	if patch.Theme != nil {
		theme = *patch.Theme
		if _, _, ok := s.skins(theme); !ok {
			return s, fmt.Errorf("app_theme must name a theme, a saved theme, or custom while custom_theme is set")
		}
	}
	if theme == "" {
		s.Theme = ""
		return s, nil
	}
	if _, saved := s.saved(theme); wasSaved && !saved && !patch.SetRailScrims {
		s.RailScrims = nil // They were the saved theme's.
	}
	s.use(theme)
	return s, nil
}

// fromSkins reads skin_light and skin_dark from an older client. A skin for one
// mode is a theme for both when that mode is on screen (or may be: System), so
// that Default can be picked too; for the other mode the rule decides.
func (s *ThemeState) fromSkins(patch ThemePatch, theme, mode string) (string, error) {
	pick := func(skin *string, valid func(string, bool) bool, key string) (string, error) {
		if !valid(currentSkin(*skin), s.Custom != nil) {
			return "", fmt.Errorf("%s can be custom only while a custom theme is stored", key)
		}
		return s.themeOf(currentSkin(*skin)), nil
	}
	var light, dark string
	var err error
	if patch.SkinLight != nil {
		if light, err = pick(patch.SkinLight, IsValidLightSkinSetting, "skin_light"); err != nil {
			return "", err
		}
	}
	if patch.SkinDark != nil {
		if dark, err = pick(patch.SkinDark, IsValidDarkSkinSetting, "skin_dark"); err != nil {
			return "", err
		}
	}
	switch {
	case light != "" && dark != "":
		if patch.Legacy {
			mode = "dark"
		}
		theme = oneOf(light, dark, mode)
		s.SkinLight, s.SkinDark = currentSkin(*patch.SkinLight), currentSkin(*patch.SkinDark)
	case light != "" && (mode != "dark" || theme == AppThemeDefault):
		theme = light
	case dark != "" && (mode != "light" || theme == AppThemeDefault):
		theme = dark
	}
	return theme, nil
}

func (s *ThemeState) changeSaved(changes map[string]SavedThemePatch, now int64) error {
	if len(changes) == 0 {
		return nil
	}
	list := slices.Clone(s.Saved)
	for id, change := range changes {
		at := slices.IndexFunc(list, func(saved SavedTheme) bool { return saved.ID == id })
		if change.Delete {
			if at >= 0 {
				list = slices.Delete(list, at, at+1)
			}
			continue
		}
		saved := SavedTheme{ID: id, CreatedAt: now}
		if at >= 0 {
			saved = list[at]
			if (change.Custom != nil && saved.Custom == nil) || (change.Slack != "" && saved.Slack == "") {
				return fmt.Errorf("saved_themes: a theme can't change its kind")
			}
		} else if change.Name == nil || (change.Custom == nil && change.Slack == "") {
			return fmt.Errorf("That theme isn't there any more. It was deleted in another window.")
		}
		if change.Name != nil {
			saved.Name = *change.Name
		}
		if change.Custom != nil {
			saved.Custom = change.Custom
		}
		if change.Slack != "" {
			saved.Slack = change.Slack
		}
		if change.SetRailScrims {
			saved.RailScrims = change.RailScrims
		}
		if change.CreatedAt != nil {
			saved.CreatedAt = *change.CreatedAt
		}
		if at >= 0 {
			list[at] = saved
		} else {
			list = append(list, saved)
		}
	}
	if len(list) > SavedThemesMax && len(list) > len(s.Saved) {
		return fmt.Errorf("You can keep up to %d saved themes. Delete one to save another.", SavedThemesMax)
	}
	sortSavedThemes(list)
	s.Saved = list
	return nil
}

func sortSavedThemes(list []SavedTheme) {
	slices.SortFunc(list, func(a, b SavedTheme) int {
		if a.CreatedAt != b.CreatedAt {
			if a.CreatedAt > b.CreatedAt {
				return -1
			}
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
}

var savedThemeIDRe = regexp.MustCompile(`^[a-z0-9]{1,32}$`)

// ParseSavedThemesPatch reads {"<id>": {name, kind, value, rail_scrims, created_at} | null}.
func ParseSavedThemesPatch(raw any) (map[string]SavedThemePatch, error) {
	entries, ok := raw.(map[string]any)
	if !ok || len(entries) == 0 || len(entries) > SavedThemesMax {
		return nil, fmt.Errorf("saved_themes must be an object with 1 to %d themes by id (null deletes one)", SavedThemesMax)
	}
	out := make(map[string]SavedThemePatch, len(entries))
	for id, entry := range entries {
		if !savedThemeIDRe.MatchString(id) {
			return nil, fmt.Errorf("saved_themes ids must be 1 to 32 letters a-z and digits")
		}
		if entry == nil {
			out[id] = SavedThemePatch{Delete: true}
			continue
		}
		patch, err := parseSavedTheme(entry)
		if err != nil {
			return nil, err
		}
		out[id] = patch
	}
	return out, nil
}

func parseSavedTheme(raw any) (SavedThemePatch, error) {
	var patch SavedThemePatch
	fields, ok := raw.(map[string]any)
	if !ok || len(fields) == 0 {
		return patch, fmt.Errorf("saved_themes entries must be objects")
	}
	for field, value := range fields {
		switch field {
		case "name":
			name, ok := value.(string)
			name = strings.TrimSpace(name)
			if !ok || name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > SavedThemeNameMax ||
				strings.ContainsFunc(name, unicode.IsControl) {
				return patch, fmt.Errorf("A theme's name must have 1 to %d letters.", SavedThemeNameMax)
			}
			patch.Name = &name
		case "kind":
			if value != SavedThemeCustom && value != SavedThemeSlack {
				return patch, fmt.Errorf("saved_themes kind must be one of: custom, slack")
			}
		case "value":
			if id, ok := value.(string); ok {
				if !isSurpriseID(id) {
					return patch, fmt.Errorf("saved_themes value must be a Slack surprise theme id")
				}
				patch.Slack = id
				continue
			}
			custom, err := ParseCustomTheme(value)
			if err != nil {
				return patch, err
			}
			patch.Custom = &custom
		case "rail_scrims":
			patch.SetRailScrims = true
			if value == nil {
				continue
			}
			pick, err := parseRailScrimPick(value)
			if err != nil {
				return patch, err
			}
			patch.RailScrims = pick
		case "created_at":
			at, ok := value.(float64)
			if !ok || at < 0 || at > 1<<53 || at != float64(int64(at)) {
				return patch, fmt.Errorf("saved_themes created_at must be a time in milliseconds")
			}
			ms := int64(at)
			patch.CreatedAt = &ms
		default:
			return patch, fmt.Errorf("saved_themes.%s is not allowed", field)
		}
	}
	if kind, ok := fields["kind"]; ok && (patch.Custom != nil || patch.Slack != "") &&
		(kind == SavedThemeCustom) != (patch.Custom != nil) {
		return patch, fmt.Errorf("saved_themes value doesn't fit its kind")
	}
	return patch, nil
}

// EncodeSavedThemes is the stored row.
func EncodeSavedThemes(list []SavedTheme) (string, error) {
	if list == nil {
		list = []SavedTheme{}
	}
	raw, err := json.Marshal(list)
	return string(raw), err
}

// DecodeSavedThemes reads the row; an entry that isn't one is left out.
func DecodeSavedThemes(raw string) []SavedTheme {
	list := []SavedTheme{}
	var entries []map[string]any
	if err := json.Unmarshal([]byte(raw), &entries); err != nil {
		return list
	}
	seen := map[string]bool{}
	for _, entry := range entries {
		id, _ := entry["id"].(string)
		delete(entry, "id")
		patch, err := parseSavedTheme(entry)
		if err != nil || !savedThemeIDRe.MatchString(id) || seen[id] || patch.Name == nil || (patch.Custom == nil && patch.Slack == "") {
			continue
		}
		seen[id] = true
		saved := SavedTheme{ID: id, Name: *patch.Name, Custom: patch.Custom, Slack: patch.Slack, RailScrims: patch.RailScrims}
		if patch.CreatedAt != nil {
			saved.CreatedAt = *patch.CreatedAt
		}
		list = append(list, saved)
	}
	sortSavedThemes(list)
	return list
}

// DecodeThemeNote reads the stored note; a malformed one reads as none.
func DecodeThemeNote(raw string) *ThemeNote {
	var note ThemeNote
	if err := json.Unmarshal([]byte(raw), &note); err != nil || note.Light == "" || note.Dark == "" {
		return nil
	}
	return &note
}

// AppearanceKeys is the part of the config a settings:appearance event carries,
// with null for what isn't set, so that a window can put it over what it has.
func (c SystemConfig) AppearanceKeys() map[string]any {
	keys := map[string]any{
		"appearance_mode": c.AppearanceMode, "app_theme": nil, "skin_light": c.SkinLight, "skin_dark": c.SkinDark,
		"custom_theme": c.CustomTheme, "rail_scrims": nil, "saved_themes": c.SavedThemes, "theme_note": c.ThemeNote,
		"window_gradient": c.WindowGradient, "sidebar_translucency": c.SidebarTranslucency, "frame_opacity": c.FrameOpacity,
		"theme": c.Theme, "accent": c.Accent, "system_light_theme": c.SystemLightTheme, "theme_rev": c.ThemeRev,
	}
	if c.AppTheme != "" {
		keys["app_theme"] = c.AppTheme
	}
	if len(c.RailScrims) > 0 {
		keys["rail_scrims"] = c.RailScrims
	}
	return keys
}
