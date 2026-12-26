package sqlite_test

import (
	"context"
	"errors"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// v0.8.5: a Slack theme is stored in both skin slots and survives a reload.
func TestSettingsSlackTheme(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)

	expect := func(step, light, dark string) {
		t.Helper()
		cfg, err := db.Settings().Load(ctx)
		if err != nil {
			t.Fatalf("%s: load: %v", step, err)
		}
		if cfg.SkinLight != light || cfg.SkinDark != dark {
			t.Fatalf("%s: light=%s dark=%s, want %s and %s", step, cfg.SkinLight, cfg.SkinDark, light, dark)
		}
		if cfg.Theme == "" || cfg.Accent == "" || cfg.SystemLightTheme == "" {
			t.Fatalf("%s: deprecated keys not derived: %+v", step, cfg)
		}
	}

	for _, id := range []string{"slack-aubergine", "slack-protanopia-and-deuteranopia", "slack-surprise-rose-10-lagoon-mojito-gray"} {
		patched, err := db.Settings().Patch(ctx, map[string]any{"skin_light": id, "skin_dark": id})
		if err != nil {
			t.Fatalf("patch %s: %v", id, err)
		}
		if patched.SkinLight != id || patched.SkinDark != id {
			t.Fatalf("patched light=%s dark=%s, want %s", patched.SkinLight, patched.SkinDark, id)
		}
		expect(id, id, id)
	}
	stored := "slack-surprise-rose-10-lagoon-mojito-gray"

	// Unknown ids are rejected and nothing is written.
	for _, patch := range []map[string]any{
		{"skin_light": "slack-unknown"},
		{"skin_dark": "slack-unknown"},
		{"skin_light": "slack-surprise-rose-20-lagoon-mojito-gray"},
		{"skin_light": "slack-aubergine", "skin_dark": "aubergine"},
	} {
		if _, err := db.Settings().Patch(ctx, patch); !errors.Is(err, storage.ErrInvalid) {
			t.Fatalf("patch %v: err=%v", patch, err)
		}
	}
	expect("after rejected patches", stored, stored)

	// Other appearance keys leave the theme alone. One theme covers both modes:
	// a skin for the mode that isn't on screen changes nothing.
	if _, err := db.Settings().Patch(ctx, map[string]any{"appearance_mode": "dark", "window_gradient": false}); err != nil {
		t.Fatalf("patch mode: %v", err)
	}
	expect("after a mode change", stored, stored)
	if _, err := db.Settings().Patch(ctx, map[string]any{"skin_light": "harbor"}); err != nil {
		t.Fatalf("patch harbor: %v", err)
	}
	expect("after a skin for the other mode", stored, stored)
	if _, err := db.Settings().Patch(ctx, map[string]any{"skin_dark": "tidewater"}); err != nil {
		t.Fatalf("patch tidewater: %v", err)
	}
	expect("after a skin for the mode on screen", "harbor", "tidewater")
}
