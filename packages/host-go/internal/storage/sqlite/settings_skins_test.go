package sqlite_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func openTestSkinDB(t *testing.T) *sqlite.DB {
	t.Helper()
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path:        filepath.Join(t.TempDir(), "gian-v2.db"),
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
		LogWriter:   &bytes.Buffer{},
	})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestSettingsSkinsPersistenceAndValidation(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)

	// 1. Fresh DB defaults: system mode, default-light, default-dark,
	// sidebar_translucency absent (nil), frame_opacity absent (nil, NOT auto-filled to 100).
	cfg, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("load defaults: %v", err)
	}
	if cfg.AppearanceMode != "system" || cfg.SkinLight != "default-light" || cfg.SkinDark != "default-dark" ||
		cfg.SidebarTranslucency != nil || cfg.FrameOpacity != nil {
		t.Fatalf("unexpected fresh defaults: %+v", cfg)
	}
	rawJSON, err := json.Marshal(cfg)
	if err != nil {
		t.Fatalf("marshal defaults: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(rawJSON, &decoded); err != nil {
		t.Fatalf("unmarshal defaults: %v", err)
	}
	if _, exists := decoded["sidebar_translucency"]; exists {
		t.Fatalf("expected sidebar_translucency omitted from JSON on fresh install")
	}
	if _, exists := decoded["frame_opacity"]; exists {
		t.Fatalf("expected frame_opacity omitted from JSON on fresh install")
	}

	// 2. Patch valid v0.8.2 skin settings + translucency + opacity.
	patched, err := db.Settings().Patch(ctx, map[string]any{
		"appearance_mode":      "light",
		"skin_light":           "harbor",
		"skin_dark":            "tidewater",
		"sidebar_translucency": "on",
		"frame_opacity":        55,
	})
	if err != nil {
		t.Fatalf("patch valid skins: %v", err)
	}
	if patched.AppearanceMode != "light" || patched.SkinLight != "harbor" || patched.SkinDark != "tidewater" ||
		patched.SidebarTranslucency == nil || *patched.SidebarTranslucency != "on" ||
		patched.FrameOpacity == nil || *patched.FrameOpacity != 55 {
		t.Fatalf("unexpected patched skins: %+v", patched)
	}
	if patched.Theme != "light" || patched.SystemLightTheme != "light" {
		t.Fatalf("unexpected derived legacy fields: theme=%s sysLight=%s", patched.Theme, patched.SystemLightTheme)
	}

	// 3. Switching to gradient skins NEVER overwrites or clears stored sidebar_translucency / frame_opacity.
	gradPatched, err := db.Settings().Patch(ctx, map[string]any{
		"skin_light": "opaline",
		"skin_dark":  "nocturne",
	})
	if err != nil {
		t.Fatalf("patch gradient skins: %v", err)
	}
	if gradPatched.SkinLight != "opaline" || gradPatched.SkinDark != "nocturne" {
		t.Fatalf("unexpected gradient skins: %+v", gradPatched)
	}
	if gradPatched.SidebarTranslucency == nil || *gradPatched.SidebarTranslucency != "on" ||
		gradPatched.FrameOpacity == nil || *gradPatched.FrameOpacity != 55 {
		t.Fatalf("gradient skin overwrote stored translucency/opacity: trans=%v opacity=%v",
			gradPatched.SidebarTranslucency, gradPatched.FrameOpacity)
	}

	// Switching back to a solid skin restores the untouched stored opacity.
	backToSolid, err := db.Settings().Patch(ctx, map[string]any{
		"skin_light": "default-light",
	})
	if err != nil {
		t.Fatalf("switch back to solid skin: %v", err)
	}
	if backToSolid.SidebarTranslucency == nil || *backToSolid.SidebarTranslucency != "on" ||
		backToSolid.FrameOpacity == nil || *backToSolid.FrameOpacity != 55 {
		t.Fatalf("expected stored translucency/opacity preserved, got trans=%v opacity=%v",
			backToSolid.SidebarTranslucency, backToSolid.FrameOpacity)
	}

	// 4. "Use skin default" clears both keys via null.
	cleared, err := db.Settings().Patch(ctx, map[string]any{
		"sidebar_translucency": nil,
		"frame_opacity":        nil,
	})
	if err != nil {
		t.Fatalf("clear translucency/opacity: %v", err)
	}
	if cleared.SidebarTranslucency != nil || cleared.FrameOpacity != nil {
		t.Fatalf("expected nil after clearing, got trans=%v opacity=%v", cleared.SidebarTranslucency, cleared.FrameOpacity)
	}

	// 5. All 20 gradient skins (8 from v0.8.2, 12 from v0.8.3) are accepted in their respective mode slots.
	for _, lightGrad := range []string{"opaline", "celadon", "marmalade", "kingfisher",
		"peony-mist", "apricot-glow", "meadow-sky", "almond-rose", "sky-blush", "lagoon-iris", "coral-silk"} {
		if _, err := db.Settings().Patch(ctx, map[string]any{"skin_light": lightGrad}); err != nil {
			t.Fatalf("expected light gradient skin %q accepted, got %v", lightGrad, err)
		}
	}
	for _, darkGrad := range []string{"nocturne", "abyssal", "cinder", "moonstone",
		"indigo-slate", "emerald-tide", "olive-grove", "amber-canopy", "chestnut-gold"} {
		if _, err := db.Settings().Patch(ctx, map[string]any{"skin_dark": darkGrad}); err != nil {
			t.Fatalf("expected dark gradient skin %q accepted, got %v", darkGrad, err)
		}
	}
	// The last v0.8.3 picks persist and load back unchanged.
	persisted, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("reload v0.8.3 gradient skins: %v", err)
	}
	if persisted.SkinLight != "coral-silk" || persisted.SkinDark != "chestnut-gold" {
		t.Fatalf("expected coral-silk / chestnut-gold after reload, got %q / %q", persisted.SkinLight, persisted.SkinDark)
	}

	// 6. Reject mode mismatches, unknown skin IDs, removed reduce_transparency, and invalid translucency/opacity.
	badPatches := []map[string]any{
		{"appearance_mode": "warm"},
		{"skin_light": "default-dark"}, // dark skin in light slot
		{"skin_light": "nocturne"},     // dark gradient skin in light slot
		{"skin_dark": "default-light"}, // light skin in dark slot
		{"skin_dark": "opaline"},       // light gradient skin in dark slot
		{"skin_light": "indigo-slate"}, // v0.8.3 dark gradient skin in light slot
		{"skin_dark": "sky-blush"},     // v0.8.3 light gradient skin in dark slot
		{"skin_light": "nonexistent"},
		{"skin_dark": "nonexistent"},
		{"sidebar_translucency": "yes"},
		{"sidebar_translucency": true},
		{"reduce_transparency": true},
		{"frame_opacity": 19},
		{"frame_opacity": 101},
		{"frame_opacity": "50"},
	}
	for _, bp := range badPatches {
		if _, err := db.Settings().Patch(ctx, bp); !errors.Is(err, storage.ErrInvalid) {
			t.Fatalf("expected ErrInvalid for patch %v, got %v", bp, err)
		}
	}

	// 7. Unknown skin id persisted by a future release falls back cleanly to default on Load.
	if err := db.Settings().SetRaw(ctx, "skin_light", "removed-future-skin"); err != nil {
		t.Fatalf("set raw future skin: %v", err)
	}
	reloaded, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("reload with unknown skin: %v", err)
	}
	if reloaded.SkinLight != "default-light" {
		t.Fatalf("expected fallback to default-light, got %q", reloaded.SkinLight)
	}
}

func TestSettingsLegacy081MigrationAndOldClientCompatibility(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)

	// Simulate an existing v0.8.1 database (only legacy theme/accent/frame_opacity=100 rows, no skin_light).
	for k, v := range map[string]string{
		"theme":              "warm",
		"accent":             "plum",
		"system_light_theme": "warm",
		"frame_opacity":      "100",
	} {
		if err := db.Settings().SetRaw(ctx, k, v); err != nil {
			t.Fatalf("seed legacy %s: %v", k, v)
		}
	}

	cfg, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("load migrated: %v", err)
	}
	// plum -> ember default-light + default-dark; warm -> mode=light;
	// legacy frame_opacity=100 -> sidebar_translucency="off" and frame_opacity removed (nil).
	if cfg.AppearanceMode != "light" || cfg.SkinLight != "default-light" || cfg.SkinDark != "default-dark" ||
		cfg.SidebarTranslucency == nil || *cfg.SidebarTranslucency != "off" || cfg.FrameOpacity != nil {
		t.Fatalf("unexpected migrated config: mode=%s light=%s dark=%s trans=%v opacity=%v",
			cfg.AppearanceMode, cfg.SkinLight, cfg.SkinDark, cfg.SidebarTranslucency, cfg.FrameOpacity)
	}
	if cfg.Accent != "ember" || cfg.Theme != "warm" {
		t.Fatalf("unexpected derived legacy values: theme=%s accent=%s", cfg.Theme, cfg.Accent)
	}

	// Idempotent across repeated Loads.
	cfg2, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("second load: %v", err)
	}
	if cfg2.AppearanceMode != cfg.AppearanceMode || cfg2.SkinLight != cfg.SkinLight || cfg2.SkinDark != cfg.SkinDark ||
		cfg2.SidebarTranslucency == nil || *cfg2.SidebarTranslucency != *cfg.SidebarTranslucency || cfg2.FrameOpacity != nil {
		t.Fatalf("migration not idempotent: %+v vs %+v", cfg, cfg2)
	}

	// Legacy client PATCH writing theme="system" + accent="moss" maps cleanly to Spruce + Fernlight,
	// preserves sidebar_translucency="off", and deletes the legacy frame_opacity="100" row from DB.
	updated, err := db.Settings().Patch(ctx, map[string]any{
		"theme":  "system",
		"accent": "moss",
	})
	if err != nil {
		t.Fatalf("legacy client patch: %v", err)
	}
	if updated.AppearanceMode != "system" || updated.SkinLight != "spruce" || updated.SkinDark != "fernlight" {
		t.Fatalf("unexpected legacy client patch result: mode=%s light=%s dark=%s",
			updated.AppearanceMode, updated.SkinLight, updated.SkinDark)
	}
	if updated.SidebarTranslucency == nil || *updated.SidebarTranslucency != "off" || updated.FrameOpacity != nil {
		t.Fatalf("expected trans=off and opacity=nil, got trans=%v opacity=%v", updated.SidebarTranslucency, updated.FrameOpacity)
	}
	if _, exists, _ := db.Settings().GetRaw(ctx, "frame_opacity"); exists {
		t.Fatalf("expected legacy frame_opacity=100 row removed from DB")
	}

	// Legacy client writing frame_opacity=20 turns translucency on and stores 20.
	glassOn, err := db.Settings().Patch(ctx, map[string]any{"frame_opacity": 20})
	if err != nil {
		t.Fatalf("legacy glass-on patch: %v", err)
	}
	if glassOn.SidebarTranslucency == nil || *glassOn.SidebarTranslucency != "on" ||
		glassOn.FrameOpacity == nil || *glassOn.FrameOpacity != 20 {
		t.Fatalf("expected trans=on and opacity=20, got trans=%v opacity=%v", glassOn.SidebarTranslucency, glassOn.FrameOpacity)
	}

	// Legacy client writing frame_opacity=100 turns translucency off and removes frame_opacity.
	glassOff, err := db.Settings().Patch(ctx, map[string]any{"frame_opacity": 100})
	if err != nil {
		t.Fatalf("legacy glass-off patch: %v", err)
	}
	if glassOff.SidebarTranslucency == nil || *glassOff.SidebarTranslucency != "off" || glassOff.FrameOpacity != nil {
		t.Fatalf("expected trans=off and opacity=nil, got trans=%v opacity=%v", glassOff.SidebarTranslucency, glassOff.FrameOpacity)
	}
}

func TestSettingsLegacy081MigrationGlassOnPreservesOpacity(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)

	for k, v := range map[string]string{
		"theme":              "system",
		"system_light_theme": "warm",
		"accent":             "teal",
		"frame_opacity":      "20",
	} {
		if err := db.Settings().SetRaw(ctx, k, v); err != nil {
			t.Fatalf("seed legacy %s: %v", k, v)
		}
	}

	cfg, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("load migrated glass-on: %v", err)
	}
	if cfg.AppearanceMode != "system" || cfg.SkinLight != "harbor" || cfg.SkinDark != "tidewater" ||
		cfg.SidebarTranslucency == nil || *cfg.SidebarTranslucency != "on" ||
		cfg.FrameOpacity == nil || *cfg.FrameOpacity != 20 {
		t.Fatalf("unexpected migrated glass-on config: %+v", cfg)
	}
}
