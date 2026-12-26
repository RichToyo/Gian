package sqlite_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

var removedLight = []string{"opaline", "celadon", "marmalade", "kingfisher", "peony-mist", "apricot-glow", "meadow-sky",
	"almond-rose", "sky-blush", "lagoon-iris", "coral-silk"}
var removedDark = []string{"nocturne", "abyssal", "cinder", "moonstone", "indigo-slate", "emerald-tide", "olive-grove",
	"amber-canopy", "chestnut-gold"}

const (
	savedColors   = `{"colors":["#262A6B","#3D5AFE","#455C00","#E53935"],"window_gradient":true,"darker_sidebar":false}`
	otherSurprise = "slack-surprise-jade-60-rose-lagoon-tomato"
)

func rows(t *testing.T, db *sqlite.DB, rows map[string]string) {
	t.Helper()
	for key, value := range rows {
		if err := db.Settings().SetRaw(context.Background(), key, value); err != nil {
			t.Fatalf("set %s: %v", key, err)
		}
	}
}

func load(t *testing.T, db *sqlite.DB) storage.SystemConfig {
	t.Helper()
	cfg, err := db.Settings().Load(context.Background())
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	return cfg
}

func patch(t *testing.T, db *sqlite.DB, values map[string]any) storage.SystemConfig {
	t.Helper()
	cfg, err := db.Settings().Patch(context.Background(), values)
	if err != nil {
		t.Fatalf("patch %v: %v", values, err)
	}
	return cfg
}

func names(cfg storage.SystemConfig) string {
	var out []string
	for _, saved := range cfg.SavedThemes {
		out = append(out, saved.Name)
	}
	return strings.Join(out, ",")
}

// theme and skins in one line, for messages and comparisons.
func shown(cfg storage.SystemConfig) string {
	return fmt.Sprintf("%s (%s, %s)", cfg.AppTheme, cfg.SkinLight, cfg.SkinDark)
}

func TestAppThemeFreshInstall(t *testing.T) {
	cfg := load(t, openTestSkinDB(t))
	if shown(cfg) != "default (default-light, default-dark)" || cfg.ThemeNote != nil || cfg.SavedThemes == nil || len(cfg.SavedThemes) != 0 {
		t.Fatalf("fresh install: %s %+v %+v", shown(cfg), cfg.ThemeNote, cfg.SavedThemes)
	}
}

// Every pair of skins that can be stored, in every mode: one theme comes out,
// by the rule, with one note when anything changed, and it stays.
func TestAppThemeFromTwoSkins(t *testing.T) {
	plain := map[string]string{"default-light": "default", "default-dark": "default",
		"porcelain": "porcelain", "basalt": "porcelain", "wisteria": "wisteria", "lantern": "wisteria", "harbor": "harbor", "tidewater": "harbor",
		"spruce": "spruce", "fernlight": "spruce", "terracotta": "terracotta", "mulberry": "terracotta"}
	both := []string{"custom", "slack-aubergine", surpriseTheme}
	lights := append([]string{"default-light", "porcelain", "harbor", "unknown"}, append(both, "opaline", "coral-silk")...)
	darks := append([]string{"default-dark", "basalt", "tidewater", "unknown"}, append(both, "nocturne", "chestnut-gold")...)
	themeOf := func(skin string) string {
		if theme, ok := plain[skin]; ok {
			return theme
		}
		if skin == "custom" {
			return "saved-custom"
		}
		if strings.HasPrefix(skin, "slack-") {
			return skin
		}
		return "default"
	}
	gone := func(skin string) bool { return themeOf(skin) == "default" && plain[skin] == "" && skin != "unknown" }

	for _, mode := range []string{"light", "dark", "system"} {
		for _, light := range lights {
			for _, dark := range darks {
				db := openTestSkinDB(t)
				rows(t, db, map[string]string{"appearance_mode": mode, "skin_light": light, "skin_dark": dark, "custom_theme": savedColors})
				a, b := themeOf(light), themeOf(dark)
				want := a
				switch {
				case a == b || b == "default":
				case a == "default" || mode == "dark":
					want = b
				case mode == "system":
					want = ""
				}
				name := mode + " " + light + " " + dark
				cfg := load(t, db)
				if cfg.AppTheme != want {
					t.Fatalf("%s: %q, want %q", name, cfg.AppTheme, want)
				}
				if wantNote := a != b || gone(light) || gone(dark); (cfg.ThemeNote != nil) != wantNote {
					t.Fatalf("%s: note %+v, want %v", name, cfg.ThemeNote, wantNote)
				}
				if names(cfg) != "Custom theme" {
					t.Fatalf("%s: saved %s", name, names(cfg))
				}
				if want != "" {
					// The mode may change later; the theme was decided by the one before.
					next := patch(t, db, map[string]any{"appearance_mode": map[string]string{"light": "dark", "dark": "light", "system": "dark"}[mode]})
					if next.AppTheme != want || !reflect.DeepEqual(next.ThemeNote, cfg.ThemeNote) {
						t.Fatalf("%s: after a mode change %q %+v", name, next.AppTheme, next.ThemeNote)
					}
					continue
				}
				// Both were picked and System is on: two windows, one light and one
				// dark, report what they show. The first one decides, once.
				if cfg.ThemeNote == nil || cfg.SkinLight == cfg.SkinDark {
					t.Fatalf("%s: undecided as %s %+v", name, shown(cfg), cfg.ThemeNote)
				}
				for _, first := range []string{"light", "dark"} {
					db := openTestSkinDB(t)
					rows(t, db, map[string]string{"appearance_mode": mode, "skin_light": light, "skin_dark": dark, "custom_theme": savedColors})
					second := map[string]string{"light": "dark", "dark": "light"}[first]
					want := map[string]string{"light": a, "dark": b}[first]
					if got := patch(t, db, map[string]any{"theme_shown": first}); got.AppTheme != want || got.ThemeNote == nil {
						t.Fatalf("%s: %s first gives %s", name, first, shown(got))
					}
					got := patch(t, db, map[string]any{"theme_shown": second})
					if got.AppTheme != want || got.ThemeNote == nil || got.ThemeNote.Light != light || got.ThemeNote.Dark != dark {
						t.Fatalf("%s: then %s gives %s %+v", name, second, shown(got), got.ThemeNote)
					}
				}
			}
		}
	}
}

// A client that doesn't report the mode can still settle it by choosing one.
func TestAppThemeUndecidedTakesTheNextMode(t *testing.T) {
	db := openTestSkinDB(t)
	rows(t, db, map[string]string{"appearance_mode": "system", "skin_light": "porcelain", "skin_dark": "mulberry"})
	if cfg := patch(t, db, map[string]any{"window_gradient": true}); cfg.AppTheme != "" || cfg.SkinLight != "porcelain" || cfg.SkinDark != "mulberry" {
		t.Fatalf("another setting: %s", shown(cfg))
	}
	if cfg := patch(t, db, map[string]any{"appearance_mode": "dark"}); cfg.AppTheme != "terracotta" {
		t.Fatalf("dark: %s", shown(cfg))
	}
}

func TestAppThemeNoteShowsUntilClosedOnce(t *testing.T) {
	db := openTestSkinDB(t)
	rows(t, db, map[string]string{"appearance_mode": "dark", "skin_light": "default-light", "skin_dark": "nocturne"})
	want := storage.ThemeNote{Light: "default-light", Dark: "nocturne"}
	for range 2 {
		if cfg := load(t, db); cfg.ThemeNote == nil || *cfg.ThemeNote != want || shown(cfg) != "default (default-light, default-dark)" {
			t.Fatalf("before closing: %s %+v", shown(cfg), cfg.ThemeNote)
		}
	}
	// Picking a theme leaves the note to be read; closing it is for good.
	if cfg := patch(t, db, map[string]any{"app_theme": "harbor"}); cfg.ThemeNote == nil || *cfg.ThemeNote != want {
		t.Fatalf("after a pick: %+v", cfg.ThemeNote)
	}
	// So does an older version that picks two others in the meantime.
	rows(t, db, map[string]string{"skin_light": "default-light", "skin_dark": "tidewater"})
	if cfg := load(t, db); cfg.ThemeNote == nil || *cfg.ThemeNote != want || cfg.AppTheme != "harbor" {
		t.Fatalf("after an older version: %s %+v", shown(cfg), cfg.ThemeNote)
	}
	if cfg := patch(t, db, map[string]any{"theme_note": nil}); cfg.ThemeNote != nil || cfg.AppTheme != "harbor" {
		t.Fatalf("after closing: %s %+v", shown(cfg), cfg.ThemeNote)
	}
	if cfg := load(t, db); cfg.ThemeNote != nil {
		t.Fatalf("it came back: %+v", cfg.ThemeNote)
	}
}

// Each removed skin, in each place that reads one.
func TestRemovedSkins(t *testing.T) {
	for i, id := range append(append([]string{}, removedLight...), removedDark...) {
		key, mode, other := "skin_light", "light", "skin_dark"
		if i >= len(removedLight) {
			key, mode, other = "skin_dark", "dark", "skin_light"
		}
		if got, ok := storage.RemovedSkinMode(id); !ok || got != mode {
			t.Fatalf("%s: mode %q", id, got)
		}
		if storage.IsValidSkinID(id) {
			t.Fatalf("%s is still in the catalog", id)
		}
		// Stored before the update.
		db := openTestSkinDB(t)
		rows(t, db, map[string]string{"appearance_mode": mode, key: id})
		if cfg := load(t, db); shown(cfg) != "default (default-light, default-dark)" || cfg.ThemeNote == nil || cfg.AppearanceMode != mode {
			t.Fatalf("%s stored: %s %+v", id, shown(cfg), cfg.ThemeNote)
		}
		// Next to another theme it counts as Default.
		db = openTestSkinDB(t)
		rows(t, db, map[string]string{"appearance_mode": mode, key: id, other: "slack-jade"})
		if cfg := load(t, db); cfg.AppTheme != "slack-jade" || cfg.ThemeNote == nil {
			t.Fatalf("%s next to a pick: %s", id, shown(cfg))
		}
		// Picked in an older client: accepted, answered with Default, no note.
		db = openTestSkinDB(t)
		patch(t, db, map[string]any{"app_theme": "harbor", "appearance_mode": mode})
		if cfg := patch(t, db, map[string]any{key: id}); shown(cfg) != "default (default-light, default-dark)" || cfg.ThemeNote != nil {
			t.Fatalf("%s from an older client: %s %+v", id, shown(cfg), cfg.ThemeNote)
		}
		if cfg := load(t, db); cfg.ThemeNote != nil {
			t.Fatalf("%s from an older client left a note", id)
		}
		// Never in the other mode's place.
		if _, err := db.Settings().Patch(context.Background(), map[string]any{other: id}); !errors.Is(err, storage.ErrInvalid) {
			t.Fatalf("%s as %s: %v", id, other, err)
		}
	}
	if len(removedLight) != 11 || len(removedDark) != 9 {
		t.Fatal("20 skins were removed")
	}
}

// skin_light or skin_dark alone, as the client before this one writes them.
func TestAppThemeFromAnOlderClient(t *testing.T) {
	for _, step := range []struct{ mode, before, key, skin, want string }{
		{"light", "default", "skin_light", "harbor", "harbor"},
		{"dark", "default", "skin_light", "harbor", "harbor"}, // the one that isn't Default
		{"light", "harbor", "skin_light", "porcelain", "porcelain"},
		{"dark", "harbor", "skin_light", "porcelain", "harbor"}, // the one on screen
		{"dark", "harbor", "skin_dark", "mulberry", "terracotta"},
		{"light", "harbor", "skin_dark", "mulberry", "harbor"},
		{"system", "harbor", "skin_dark", "mulberry", "terracotta"},
		{"system", "harbor", "skin_light", "porcelain", "porcelain"},
		{"light", "harbor", "skin_light", "default-light", "default"}, // Default can be picked, on screen
		{"light", "harbor", "skin_dark", "default-dark", "harbor"},
		{"light", "slack-jade", "skin_light", surpriseTheme, surpriseTheme},
	} {
		db := openTestSkinDB(t)
		patch(t, db, map[string]any{"appearance_mode": step.mode, "app_theme": step.before})
		cfg := patch(t, db, map[string]any{step.key: step.skin})
		again := load(t, db)
		if cfg.AppTheme != step.want || again.AppTheme != step.want || again.ThemeNote != nil {
			t.Errorf("%+v: got %s", step, shown(cfg))
		}
	}
	db := openTestSkinDB(t)
	if cfg := patch(t, db, map[string]any{"skin_light": "slack-jade", "skin_dark": "slack-jade"}); cfg.AppTheme != "slack-jade" {
		t.Fatalf("both: %s", shown(cfg))
	}
	// 0.8.1: an accent stood for a pair, and Rose for two different ones.
	if cfg := patch(t, db, map[string]any{"accent": "teal"}); cfg.AppTheme != "harbor" {
		t.Fatalf("teal: %s", shown(cfg))
	}
	if cfg := patch(t, db, map[string]any{"accent": "rose", "theme": "system"}); cfg.AppTheme != "terracotta" || cfg.ThemeNote != nil {
		t.Fatalf("rose: %s %+v", shown(cfg), cfg.ThemeNote)
	}
}

func TestLegacyAccentGivesOneThemeWithoutANote(t *testing.T) {
	for accent, want := range map[string]string{"plum": "porcelain", "ember": "default", "rose": "terracotta", "citron": "porcelain",
		"moss": "spruce", "teal": "harbor", "azure": "porcelain", "ink": "porcelain"} {
		db := openTestSkinDB(t)
		rows(t, db, map[string]string{"theme": "system", "accent": accent, "system_light_theme": "light"})
		if cfg := load(t, db); cfg.AppTheme != want || cfg.ThemeNote != nil {
			t.Errorf("%s: %s %+v, want %s", accent, shown(cfg), cfg.ThemeNote, want)
		}
	}
}

// The custom theme from before moves over once: it is there without anybody
// doing anything, it is the theme in use if it was, and it never comes twice.
func TestCustomThemeBecomesTheFirstSavedThemeOnce(t *testing.T) {
	db := openTestSkinDB(t)
	rows(t, db, map[string]string{"appearance_mode": "dark", "skin_light": "custom", "skin_dark": "custom", "custom_theme": savedColors,
		"rail_scrims": `{"custom":{"dark":"light"}}`})
	check := func(step string, cfg storage.SystemConfig) {
		t.Helper()
		if len(cfg.SavedThemes) != 1 {
			t.Fatalf("%s: saved %s", step, names(cfg))
		}
		saved := cfg.SavedThemes[0]
		if saved.ID != "custom" || saved.Name != "Custom theme" || saved.Custom == nil || saved.Custom.Colors[0] != "#262A6B" ||
			saved.RailScrims != (storage.RailScrimPick{Dark: "light"}) {
			t.Fatalf("%s: %+v", step, saved)
		}
	}
	cfg := load(t, db)
	check("on the first read", cfg)
	if cfg.AppTheme != "saved-custom" || cfg.ThemeNote != nil || cfg.SkinDark != "custom" || cfg.RailScrims["custom"].Dark != "light" {
		t.Fatalf("first read: %s %+v", shown(cfg), cfg)
	}
	check("after another setting", patch(t, db, map[string]any{"density": "compact"}))
	check("after a pick", patch(t, db, map[string]any{"app_theme": "slack-jade"}))
	check("on the next read", load(t, db))
	if cfg := patch(t, db, map[string]any{"saved_themes": map[string]any{"custom": nil}}); len(cfg.SavedThemes) != 0 {
		t.Fatalf("deleted: %s", names(cfg))
	}
	if cfg := load(t, db); len(cfg.SavedThemes) != 0 {
		t.Fatalf("a deleted theme came back: %s", names(cfg))
	}
	// A try-out is never saved by itself, not even after an older version ran.
	if cfg := patch(t, db, map[string]any{"custom_theme": customThemePatch("#111111", "#222222", "#333333", "#444444"), "app_theme": "custom"}); cfg.AppTheme != "custom" || len(cfg.SavedThemes) != 0 {
		t.Fatalf("a try-out: %s %s", shown(cfg), names(cfg))
	}
}

// An older version runs on the same database and comes back.
func TestAppThemeAfterAnOlderVersion(t *testing.T) {
	db := openTestSkinDB(t)
	saved := patch(t, db, map[string]any{
		"saved_themes": map[string]any{"a1": map[string]any{"name": "Night", "kind": "custom", "value": customThemePatch("#262A6B", "#3D5AFE", "#455C00", "#E53935")}},
		"app_theme":    "saved-a1",
	})
	if saved.AppTheme != "saved-a1" || saved.SkinLight != "custom" || saved.CustomTheme == nil {
		t.Fatalf("saved: %s", shown(saved))
	}
	// It only started: nothing changes.
	if cfg := load(t, db); cfg.AppTheme != "saved-a1" || cfg.ThemeNote != nil || names(cfg) != "Night" {
		t.Fatalf("untouched: %s %s", shown(cfg), names(cfg))
	}
	// Its custom theme got another colour there: that is a try-out now, and the
	// saved theme is as it was.
	rows(t, db, map[string]string{"custom_theme": strings.Replace(savedColors, "#262A6B", "#000000", 1)})
	cfg := load(t, db)
	if cfg.AppTheme != "custom" || cfg.CustomTheme.Colors[0] != "#000000" || cfg.SavedThemes[0].Custom.Colors[0] != "#262A6B" || cfg.ThemeNote != nil {
		t.Fatalf("changed there: %s %+v", shown(cfg), cfg.SavedThemes)
	}
	// And back to the saved colours: the saved theme again.
	rows(t, db, map[string]string{"custom_theme": savedColors})
	if cfg := load(t, db); cfg.AppTheme != "saved-a1" {
		t.Fatalf("the same colours: %s", shown(cfg))
	}
	// A pick there wins over what was in use here.
	rows(t, db, map[string]string{"skin_light": "slack-jade", "skin_dark": "slack-jade"})
	if cfg := load(t, db); cfg.AppTheme != "slack-jade" || cfg.ThemeNote != nil || names(cfg) != "Night" {
		t.Fatalf("picked there: %s %s", shown(cfg), names(cfg))
	}
}

func TestSavedThemes(t *testing.T) {
	db := openTestSkinDB(t)
	cfg := patch(t, db, map[string]any{"app_theme": surpriseTheme, "rail_scrims": map[string]any{surpriseTheme: map[string]any{"light": "none"}}})
	if cfg.AppTheme != surpriseTheme || len(cfg.SavedThemes) != 0 {
		t.Fatalf("a try-out: %s %s", shown(cfg), names(cfg))
	}
	cfg = patch(t, db, map[string]any{
		"app_theme": "saved-s1",
		"saved_themes": map[string]any{"s1": map[string]any{"name": "  Rose and Jade ", "kind": "slack", "value": surpriseTheme,
			"rail_scrims": map[string]any{"light": "none"}, "created_at": float64(10)}},
	})
	if shown(cfg) != "saved-s1 ("+surpriseTheme+", "+surpriseTheme+")" || cfg.SavedThemes[0].Name != "Rose and Jade" || cfg.RailScrims[surpriseTheme].Light != "none" {
		t.Fatalf("saved: %s %+v", shown(cfg), cfg)
	}
	raw, _ := json.Marshal(cfg)
	if want := `"saved_themes":[{"id":"s1","name":"Rose and Jade","kind":"slack","value":"` + surpriseTheme + `","rail_scrims":{"light":"none"},"created_at":10}]`; !strings.Contains(string(raw), want) {
		t.Fatalf("wire form %s, want %s", raw, want)
	}

	// Another Surprise me leaves it alone, and its scrim stays with it.
	cfg = patch(t, db, map[string]any{"app_theme": otherSurprise})
	if cfg.AppTheme != otherSurprise || cfg.RailScrims != nil || cfg.SavedThemes[0].Slack != surpriseTheme || cfg.SavedThemes[0].RailScrims.Light != "none" {
		t.Fatalf("another result: %s %+v", shown(cfg), cfg.SavedThemes)
	}
	// Newest first; the scrim, the colours and the name of the one in use show at once.
	cfg = patch(t, db, map[string]any{"app_theme": "saved-c1", "saved_themes": map[string]any{
		"c1": map[string]any{"name": "Night", "kind": "custom", "value": customThemePatch("#262A6B", "#3D5AFE", "#455C00", "#E53935"), "created_at": float64(20)}}})
	if names(cfg) != "Night,Rose and Jade" || cfg.CustomTheme.Colors[0] != "#262A6B" {
		t.Fatalf("order: %s", names(cfg))
	}
	cfg = patch(t, db, map[string]any{"saved_themes": map[string]any{"c1": map[string]any{"rail_scrims": map[string]any{"dark": "dark"}}}})
	if cfg.RailScrims["custom"].Dark != "dark" || cfg.SavedThemes[0].Name != "Night" {
		t.Fatalf("scrim: %+v", cfg)
	}
	cfg = patch(t, db, map[string]any{"saved_themes": map[string]any{"c1": map[string]any{"value": customThemePatch("#000000", "#3D5AFE", "#455C00", "#E53935"), "name": "Midnight"}}})
	if cfg.CustomTheme.Colors[0] != "#000000" || cfg.AppTheme != "saved-c1" || names(cfg) != "Midnight,Rose and Jade" || cfg.RailScrims["custom"].Dark != "dark" {
		t.Fatalf("edited: %s %+v", shown(cfg), cfg)
	}
	// Deleting one that isn't in use changes nothing else; the one in use goes to Default.
	cfg = patch(t, db, map[string]any{"saved_themes": map[string]any{"s1": nil}})
	if cfg.AppTheme != "saved-c1" || names(cfg) != "Midnight" {
		t.Fatalf("deleted another: %s %s", shown(cfg), names(cfg))
	}
	was := cfg.SavedThemes[0]
	cfg = patch(t, db, map[string]any{"saved_themes": map[string]any{"c1": nil}})
	if shown(cfg) != "default (default-light, default-dark)" || len(cfg.SavedThemes) != 0 || cfg.RailScrims != nil {
		t.Fatalf("deleted the one in use: %s %+v", shown(cfg), cfg)
	}
	if row, _, _ := db.Settings().GetRaw(context.Background(), "app_theme"); row != "default" {
		t.Fatalf("the row still names the deleted theme: %q", row)
	}
	// Undo puts it back as it was, in its place.
	entry := map[string]any{}
	raw, _ = json.Marshal(was)
	_ = json.Unmarshal(raw, &entry)
	delete(entry, "id")
	cfg = patch(t, db, map[string]any{"saved_themes": map[string]any{"c1": entry}, "app_theme": "saved-c1"})
	if !reflect.DeepEqual(cfg.SavedThemes, []storage.SavedTheme{was}) || cfg.AppTheme != "saved-c1" || cfg.CustomTheme.Colors[0] != "#000000" {
		t.Fatalf("undo: %s %+v, want %+v", shown(cfg), cfg.SavedThemes, was)
	}
}

func TestSavedThemesStrictValidation(t *testing.T) {
	db := openTestSkinDB(t)
	custom := customThemePatch("#000000", "#111111", "#222222", "#333333")
	good := func(changes map[string]any) map[string]any {
		entry := map[string]any{"name": "A", "kind": "custom", "value": custom}
		for key, value := range changes {
			if value == "-" {
				delete(entry, key)
			} else {
				entry[key] = value
			}
		}
		return map[string]any{"a": entry}
	}
	patch(t, db, map[string]any{"saved_themes": map[string]any{"s": map[string]any{"name": "S", "kind": "slack", "value": surpriseTheme}}})
	for name, value := range map[string]any{
		"not an object": []any{}, "null": nil, "empty": map[string]any{}, "bad id": map[string]any{"A-1": good(nil)["a"]},
		"long id": map[string]any{strings.Repeat("a", 33): good(nil)["a"]}, "entry a string": map[string]any{"a": "x"}, "entry empty": map[string]any{"a": map[string]any{}},
		"no name": good(map[string]any{"name": "-"}), "blank name": good(map[string]any{"name": "  "}), "long name": good(map[string]any{"name": strings.Repeat("é", 61)}),
		"control character": good(map[string]any{"name": "a\nb"}), "name a number": good(map[string]any{"name": 1.0}),
		"unknown kind": good(map[string]any{"kind": "skin"}), "kind and value differ": good(map[string]any{"kind": "slack"}), "no value": good(map[string]any{"value": "-"}),
		"a fixed Slack theme": good(map[string]any{"kind": "slack", "value": "slack-jade"}), "a bad colour": good(map[string]any{"value": customThemePatch("#000", "#111111", "#222222", "#333333")}),
		"unknown field": good(map[string]any{"color": "red"}), "bad scrim": good(map[string]any{"rail_scrims": map[string]any{"light": "grey"}}),
		"bad time": good(map[string]any{"created_at": 1.5}), "a time before 1970": good(map[string]any{"created_at": -1.0}),
		"another kind": map[string]any{"s": map[string]any{"value": custom}},
	} {
		if _, err := db.Settings().Patch(context.Background(), map[string]any{"saved_themes": value, "appearance_mode": "dark"}); !errors.Is(err, storage.ErrInvalid) {
			t.Errorf("%s: expected ErrInvalid, got %v", name, err)
		}
	}
	for name, values := range map[string]map[string]any{
		"a dark skin that is gone, for light mode": {"skin_light": "nocturne"}, "a light one for dark mode": {"skin_dark": "opaline"},
		"unknown theme": {"app_theme": "opaline"}, "theme a number": {"app_theme": 1.0}, "theme null": {"app_theme": nil}, "a saved theme that isn't there": {"app_theme": "saved-x"},
		"custom without colours": {"app_theme": "custom"}, "a dark skin's id": {"app_theme": "basalt"}, "shown": {"theme_shown": "system"}, "note": {"theme_note": map[string]any{}},
		"deleted and used": {"app_theme": "saved-s", "saved_themes": map[string]any{"s": nil}},
	} {
		if _, err := db.Settings().Patch(context.Background(), values); !errors.Is(err, storage.ErrInvalid) {
			t.Errorf("%s: expected ErrInvalid, got %v", name, err)
		}
	}
	if cfg := load(t, db); cfg.AppearanceMode != "system" || names(cfg) != "S" || cfg.AppTheme != "default" {
		t.Fatalf("rejected patches left state: %+v", cfg)
	}
	patch(t, db, map[string]any{"saved_themes": good(map[string]any{"name": strings.Repeat("é", 60)})})
}

// A damaged entry is left out; the others stay.
func TestSavedThemesDamagedRow(t *testing.T) {
	db := openTestSkinDB(t)
	good := `{"id":"a","name":"A","kind":"custom","value":` + savedColors + `,"created_at":1}`
	for row, want := range map[string]string{
		`{`: "", `{}`: "", `[]`: "", `[` + good + `]`: "A", `[{"id":"b","name":"B"},` + good + `,` + good + `]`: "A",
		`[` + good + `,{"id":"b","name":"","kind":"slack","value":"slack-jade"}]`: "A",
	} {
		rows(t, db, map[string]string{"saved_themes": row})
		if cfg := load(t, db); names(cfg) != want {
			t.Errorf("%s: %q, want %q", row, names(cfg), want)
		}
	}
	rows(t, db, map[string]string{"app_theme": "saved-gone", "theme_note": "{", "theme_rev": "x"})
	if cfg := load(t, db); cfg.AppTheme != "default" || cfg.ThemeNote != nil {
		t.Fatalf("a theme that is gone: %s %+v", shown(cfg), cfg.ThemeNote)
	}
}

// Many windows save at the same time: every theme is there, up to the limit.
func TestSavedThemesFromManyWindows(t *testing.T) {
	db := openTestSkinDB(t)
	entry := func(name string) map[string]any {
		return map[string]any{"name": name, "kind": "custom", "value": customThemePatch("#262A6B", "#3D5AFE", "#455C00", "#E53935")}
	}
	var wait sync.WaitGroup
	for i := range 40 {
		wait.Add(1)
		go func() {
			defer wait.Done()
			id := fmt.Sprintf("w%d", i)
			if _, err := db.Settings().Patch(context.Background(), map[string]any{"saved_themes": map[string]any{id: entry(id)}, "app_theme": "saved-" + id}); err != nil {
				t.Errorf("window %d: %v", i, err)
			}
		}()
	}
	wait.Wait()
	cfg := load(t, db)
	if len(cfg.SavedThemes) != 40 || cfg.ThemeRev != 40 {
		t.Fatalf("%d of 40 themes, revision %d", len(cfg.SavedThemes), cfg.ThemeRev)
	}
	// One window renames while another deletes a different one.
	wait.Add(2)
	go func() {
		defer wait.Done()
		patch(t, db, map[string]any{"saved_themes": map[string]any{"w1": map[string]any{"name": "Renamed"}}})
	}()
	go func() { defer wait.Done(); patch(t, db, map[string]any{"saved_themes": map[string]any{"w2": nil}}) }()
	wait.Wait()
	if got := names(load(t, db)); !strings.Contains(got, "Renamed") || strings.Contains(got+",", "w2,") {
		t.Fatalf("rename and delete: %s", got)
	}
	// Renaming one that was deleted meanwhile doesn't bring half of it back.
	if _, err := db.Settings().Patch(context.Background(), map[string]any{"saved_themes": map[string]any{"w2": map[string]any{"name": "x"}}}); !errors.Is(err, storage.ErrInvalid) {
		t.Fatalf("rename a deleted one: %v", err)
	}
	full := map[string]any{}
	for i := range 11 {
		full[fmt.Sprintf("x%d", i)] = entry("x")
	}
	if cfg := patch(t, db, map[string]any{"saved_themes": full}); len(cfg.SavedThemes) != storage.SavedThemesMax {
		t.Fatalf("%d themes", len(cfg.SavedThemes))
	}
	if _, err := db.Settings().Patch(context.Background(), map[string]any{"saved_themes": map[string]any{"more": entry("x")}}); !errors.Is(err, storage.ErrInvalid) || !strings.Contains(err.Error(), "50") {
		t.Fatalf("one too many: %v", err)
	}
	patch(t, db, map[string]any{"saved_themes": map[string]any{"more": entry("x"), "x1": nil}})
	patch(t, db, map[string]any{"saved_themes": map[string]any{"more": map[string]any{"name": "still editable"}}})
}

// An older client edits the custom theme while a saved one is in use.
func TestOlderClientNeverChangesASavedTheme(t *testing.T) {
	db := openTestSkinDB(t)
	patch(t, db, map[string]any{"app_theme": "saved-a", "saved_themes": map[string]any{
		"a": map[string]any{"name": "Night", "kind": "custom", "value": customThemePatch("#262A6B", "#3D5AFE", "#455C00", "#E53935")}}})
	for name, values := range map[string]map[string]any{
		"colours": {"custom_theme": customThemePatch("#000000", "#3D5AFE", "#455C00", "#E53935"), "skin_light": "custom"},
		"scrim":   {"rail_scrims": map[string]any{"custom": map[string]any{"light": "dark"}}},
	} {
		patch(t, db, map[string]any{"app_theme": "saved-a"})
		cfg := patch(t, db, values)
		if cfg.AppTheme != "custom" || cfg.SkinLight != "custom" || cfg.SkinDark != "custom" || cfg.SavedThemes[0].Custom.Colors[0] != "#262A6B" ||
			cfg.SavedThemes[0].RailScrims != (storage.RailScrimPick{}) {
			t.Fatalf("%s: %s %+v", name, shown(cfg), cfg.SavedThemes)
		}
	}
	patch(t, db, map[string]any{"app_theme": "saved-a"})
	if cfg := patch(t, db, map[string]any{"custom_theme": nil}); cfg.AppTheme != "default" || names(cfg) != "Night" {
		t.Fatalf("cleared: %s %s", shown(cfg), names(cfg))
	}
}

func TestPlainThemesAreTheCatalogsPairs(t *testing.T) {
	seen := map[string]bool{}
	for _, theme := range storage.PlainThemes {
		light, ok1 := storage.LookupSkin(theme.Light)
		dark, ok2 := storage.LookupSkin(theme.Dark)
		if !ok1 || !ok2 || light.Mode != "light" || dark.Mode != "dark" || light.Partner != dark.ID || dark.Partner != light.ID {
			t.Errorf("%+v is not a pair", theme)
		}
		seen[theme.Light], seen[theme.Dark] = true, true
	}
	if len(seen) != len(storage.SkinCatalog()) {
		t.Fatalf("%d of %d skins are in a theme", len(seen), len(storage.SkinCatalog()))
	}
}
