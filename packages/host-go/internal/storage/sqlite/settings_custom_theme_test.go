package sqlite_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func customThemePatch(colors ...any) map[string]any {
	return map[string]any{"colors": colors, "window_gradient": true, "darker_sidebar": false}
}

func TestSettingsCustomThemeAndWindowGradient(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)

	// Fresh install: neither key is sent.
	cfg, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.CustomTheme != nil || cfg.WindowGradient != nil {
		t.Fatalf("fresh install has theme engine keys: %+v %+v", cfg.CustomTheme, cfg.WindowGradient)
	}
	raw, _ := json.Marshal(cfg)
	if strings.Contains(string(raw), "custom_theme") || strings.Contains(string(raw), "window_gradient") {
		t.Fatalf("fresh install JSON carries theme engine keys: %s", raw)
	}

	// custom without a custom theme is rejected, and nothing is written.
	if _, err := db.Settings().Patch(ctx, map[string]any{"skin_light": "custom"}); !errors.Is(err, storage.ErrInvalid) {
		t.Fatalf("skin_light=custom without a theme: err=%v", err)
	}
	if _, err := db.Settings().Patch(ctx, map[string]any{"skin_dark": "custom"}); !errors.Is(err, storage.ErrInvalid) {
		t.Fatalf("skin_dark=custom without a theme: err=%v", err)
	}

	// The theme and the skin in one patch; colours stored upper case.
	patched, err := db.Settings().Patch(ctx, map[string]any{
		"custom_theme": customThemePatch("#262a6b", "#3D5AFE", "#455c00", "#E53935"),
		"skin_light":   "custom",
	})
	if err != nil {
		t.Fatalf("patch custom theme: %v", err)
	}
	if patched.SkinLight != "custom" || patched.SkinDark != "custom" || patched.CustomTheme == nil {
		t.Fatalf("unexpected config: light=%s dark=%s theme=%+v", patched.SkinLight, patched.SkinDark, patched.CustomTheme)
	}
	if got := strings.Join(patched.CustomTheme.Colors, ","); got != "#262A6B,#3D5AFE,#455C00,#E53935" {
		t.Fatalf("colours %s", got)
	}
	// Deprecated keys still derive (from the default light skin).
	if patched.Theme == "" || patched.Accent == "" {
		t.Fatalf("deprecated keys not derived: %+v", patched)
	}

	// Dark mode shows it too.
	patched, err = db.Settings().Patch(ctx, map[string]any{"skin_dark": "custom", "window_gradient": false})
	if err != nil {
		t.Fatalf("patch skin_dark custom: %v", err)
	}
	if patched.SkinDark != "custom" || patched.WindowGradient == nil || *patched.WindowGradient {
		t.Fatalf("unexpected: dark=%s wg=%v", patched.SkinDark, patched.WindowGradient)
	}

	// Reload from disk keeps everything.
	cfg, err = db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if cfg.SkinLight != "custom" || cfg.SkinDark != "custom" || cfg.CustomTheme == nil || !cfg.CustomTheme.WindowGradient ||
		cfg.WindowGradient == nil || *cfg.WindowGradient {
		t.Fatalf("reload lost settings: %+v", cfg)
	}
	raw, _ = json.Marshal(cfg)
	var wire map[string]any
	_ = json.Unmarshal(raw, &wire)
	theme, ok := wire["custom_theme"].(map[string]any)
	if !ok || len(theme["colors"].([]any)) != 4 || theme["window_gradient"] != true || theme["darker_sidebar"] != false || wire["window_gradient"] != false {
		t.Fatalf("wire shape: %s", raw)
	}

	// A curated skin can be picked back; the custom theme stays stored.
	patched, err = db.Settings().Patch(ctx, map[string]any{"skin_light": "harbor"})
	if err != nil || patched.SkinLight != "harbor" || patched.CustomTheme == nil {
		t.Fatalf("pick harbor: %v %+v", err, patched)
	}

	// null clears the window gradient (back to each skin's default).
	patched, err = db.Settings().Patch(ctx, map[string]any{"window_gradient": nil})
	if err != nil || patched.WindowGradient != nil {
		t.Fatalf("clear window_gradient: %v %+v", err, patched.WindowGradient)
	}

	// Removing the custom theme while it is in use goes to Default.
	if patched, err = db.Settings().Patch(ctx, map[string]any{"skin_dark": "custom"}); err != nil || patched.SkinLight != "custom" {
		t.Fatalf("pick custom again: %v %+v", err, patched)
	}
	patched, err = db.Settings().Patch(ctx, map[string]any{"custom_theme": nil})
	if err != nil {
		t.Fatalf("clear custom theme: %v", err)
	}
	if patched.CustomTheme != nil || patched.SkinDark != "default-dark" || patched.SkinLight != "default-light" {
		t.Fatalf("after clearing: theme=%+v light=%s dark=%s", patched.CustomTheme, patched.SkinLight, patched.SkinDark)
	}
	// And custom is rejected again.
	if _, err := db.Settings().Patch(ctx, map[string]any{"skin_light": "custom"}); !errors.Is(err, storage.ErrInvalid) {
		t.Fatalf("skin_light=custom after clearing: err=%v", err)
	}
}

func TestSettingsCustomThemeStrictValidation(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)
	cases := map[string]any{
		"not an object":        "#000000,#111111,#222222,#333333",
		"array":                []any{"#000000", "#111111", "#222222", "#333333"},
		"three colours":        customThemePatch("#000000", "#111111", "#222222"),
		"five colours":         customThemePatch("#000000", "#111111", "#222222", "#333333", "#444444"),
		"short hex":            customThemePatch("#000", "#111111", "#222222", "#333333"),
		"no hash":              customThemePatch("000000", "#111111", "#222222", "#333333"),
		"alpha hex":            customThemePatch("#00000000", "#111111", "#222222", "#333333"),
		"bad digit":            customThemePatch("#00000Z", "#111111", "#222222", "#333333"),
		"number colour":        customThemePatch(0, "#111111", "#222222", "#333333"),
		"huge colour":          customThemePatch(strings.Repeat("A", 4096), "#111111", "#222222", "#333333"),
		"missing darker":       map[string]any{"colors": []any{"#000000", "#111111", "#222222", "#333333"}, "window_gradient": true},
		"extra key":            map[string]any{"colors": []any{"#000000", "#111111", "#222222", "#333333"}, "window_gradient": true, "darker_sidebar": false, "name": "x"},
		"string boolean":       map[string]any{"colors": []any{"#000000", "#111111", "#222222", "#333333"}, "window_gradient": "true", "darker_sidebar": false},
		"colours not an array": map[string]any{"colors": "#000000", "window_gradient": true, "darker_sidebar": false},
	}
	for name, value := range cases {
		if _, err := db.Settings().Patch(ctx, map[string]any{"custom_theme": value}); !errors.Is(err, storage.ErrInvalid) {
			t.Errorf("%s: expected ErrInvalid, got %v", name, err)
		}
	}
	for name, value := range map[string]any{"string": "on", "number": 1} {
		if _, err := db.Settings().Patch(ctx, map[string]any{"window_gradient": value}); !errors.Is(err, storage.ErrInvalid) {
			t.Errorf("window_gradient %s: expected ErrInvalid, got %v", name, err)
		}
	}
	cfg, err := db.Settings().Load(ctx)
	if err != nil || cfg.CustomTheme != nil || cfg.WindowGradient != nil {
		t.Fatalf("rejected patches left state: %v %+v", err, cfg)
	}
}

func TestSettingsCustomThemeMalformedRowReadsAsNone(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)
	if err := db.Settings().SetRaw(ctx, "custom_theme", `{"colors":["#000000"],"window_gradient":true,"darker_sidebar":false}`); err != nil {
		t.Fatalf("set raw: %v", err)
	}
	if err := db.Settings().SetRaw(ctx, "skin_light", "custom"); err != nil {
		t.Fatalf("set raw: %v", err)
	}
	if err := db.Settings().SetRaw(ctx, "window_gradient", "maybe"); err != nil {
		t.Fatalf("set raw: %v", err)
	}
	cfg, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.CustomTheme != nil || cfg.SkinLight != "default-light" || cfg.WindowGradient != nil {
		t.Fatalf("malformed rows must read as defaults: theme=%+v light=%s wg=%v", cfg.CustomTheme, cfg.SkinLight, cfg.WindowGradient)
	}
}
