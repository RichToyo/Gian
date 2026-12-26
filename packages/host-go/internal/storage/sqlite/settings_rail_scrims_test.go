package sqlite_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const surpriseTheme = "slack-surprise-rose-10-jade-lagoon-tomato"

func TestSettingsRailScrims(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)

	// Fresh install: the key is not sent.
	cfg, err := db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if raw, _ := json.Marshal(cfg); cfg.RailScrims != nil || strings.Contains(string(raw), "rail_scrims") {
		t.Fatalf("fresh install carries rail_scrims: %s", raw)
	}

	// With the theme in one patch, and per mode.
	if _, err := db.Settings().Patch(ctx, map[string]any{
		"skin_light":  surpriseTheme,
		"skin_dark":   surpriseTheme,
		"rail_scrims": map[string]any{surpriseTheme: map[string]any{"light": "none"}},
	}); err != nil {
		t.Fatalf("patch: %v", err)
	}
	if _, err := db.Settings().Patch(ctx, map[string]any{"rail_scrims": map[string]any{
		surpriseTheme: map[string]any{"light": "none", "dark": "light"},
		"custom":      map[string]any{"dark": "dark"},
	}}); err != nil {
		t.Fatalf("patch both modes: %v", err)
	}

	// Reload from disk: the picks, the theme and the wire form.
	cfg, err = db.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if cfg.SkinLight != surpriseTheme || cfg.SkinDark != surpriseTheme ||
		cfg.RailScrims[surpriseTheme] != (storage.RailScrimPick{Light: "none", Dark: "light"}) ||
		cfg.RailScrims["custom"] != (storage.RailScrimPick{Dark: "dark"}) {
		t.Fatalf("reload lost the picks: %+v", cfg)
	}
	raw, _ := json.Marshal(cfg)
	if want := `"rail_scrims":{"custom":{"dark":"dark"},"` + surpriseTheme + `":{"light":"none","dark":"light"}}`; !strings.Contains(string(raw), want) {
		t.Fatalf("wire form %s, want %s", raw, want)
	}

	// Another skin keeps the picks; null clears them and leaves the skin.
	cfg, err = db.Settings().Patch(ctx, map[string]any{"skin_light": "harbor"})
	if err != nil || len(cfg.RailScrims) != 2 {
		t.Fatalf("switching the skin: %v %+v", err, cfg.RailScrims)
	}
	cfg, err = db.Settings().Patch(ctx, map[string]any{"rail_scrims": nil})
	if err != nil || cfg.RailScrims != nil || cfg.SkinLight != "harbor" || cfg.SkinDark != "tidewater" {
		t.Fatalf("clearing: %v %+v", err, cfg)
	}
}

func TestSettingsRailScrimsStrictValidation(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)
	pick := map[string]any{"light": "none"}
	for name, value := range map[string]any{
		"not an object":       "none",
		"empty":               map[string]any{},
		"a fixed theme":       map[string]any{"slack-aubergine": pick},
		"a catalog skin":      map[string]any{"harbor": pick},
		"a bad surprise id":   map[string]any{"slack-surprise-rose-15-jade-lagoon-tomato": pick},
		"entry not an object": map[string]any{"custom": "none"},
		"empty entry":         map[string]any{"custom": map[string]any{}},
		"unknown mode":        map[string]any{"custom": map[string]any{"system": "none"}},
		"unknown scrim":       map[string]any{"custom": map[string]any{"light": "medium"}},
		"number scrim":        map[string]any{"custom": map[string]any{"light": 1}},
		"too many": map[string]any{
			"custom": pick, surpriseTheme: pick,
			"slack-surprise-rose-10-jade-lagoon-rose": pick, "slack-surprise-rose-10-jade-lagoon-jade": pick,
		},
	} {
		// A rejected pick writes nothing, not even the skin next to it.
		if _, err := db.Settings().Patch(ctx, map[string]any{"rail_scrims": value, "skin_light": "harbor"}); !errors.Is(err, storage.ErrInvalid) {
			t.Errorf("%s: expected ErrInvalid, got %v", name, err)
		}
	}
	cfg, err := db.Settings().Load(ctx)
	if err != nil || cfg.RailScrims != nil || cfg.SkinLight != "default-light" {
		t.Fatalf("rejected patches left state: %v %+v", err, cfg)
	}
}

func TestSettingsRailScrimsMalformedRowReadsAsNone(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)
	if err := db.Settings().SetRaw(ctx, "skin_light", surpriseTheme); err != nil {
		t.Fatalf("set raw: %v", err)
	}
	for _, row := range []string{`{`, `{"custom":{"light":"medium"}}`, `[]`} {
		if err := db.Settings().SetRaw(ctx, "rail_scrims", row); err != nil {
			t.Fatalf("set raw: %v", err)
		}
		cfg, err := db.Settings().Load(ctx)
		if err != nil || cfg.RailScrims != nil || cfg.SkinLight != surpriseTheme {
			t.Fatalf("row %s: %v picks=%+v light=%s", row, err, cfg.RailScrims, cfg.SkinLight)
		}
	}
}
