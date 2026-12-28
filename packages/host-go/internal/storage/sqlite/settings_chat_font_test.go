package sqlite_test

import (
	"context"
	"errors"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// v0.8.4: "system" is what an install has that never chose a chat font (Lato,
// the app's own). The font of macOS is a value of its own.
func TestSettingsChatFontFamily(t *testing.T) {
	ctx := context.Background()
	db := openTestSkinDB(t)
	expect := func(step, want string) {
		t.Helper()
		cfg, err := db.Settings().Load(ctx)
		if err != nil {
			t.Fatalf("%s: load: %v", step, err)
		}
		if cfg.ChatFontFamily != want {
			t.Fatalf("%s: got %q, want %q", step, cfg.ChatFontFamily, want)
		}
	}
	expect("nothing chosen", "system")
	for _, family := range []string{"macos", "manrope", "serif", "mono", "system", "macos"} {
		if _, err := db.Settings().Patch(ctx, map[string]any{"chat_font_family": family}); err != nil {
			t.Fatalf("patch %s: %v", family, err)
		}
		expect(family, family)
	}
	for _, family := range []any{"lato", "papyrus", "", 1} {
		if _, err := db.Settings().Patch(ctx, map[string]any{"chat_font_family": family}); !errors.Is(err, storage.ErrInvalid) {
			t.Fatalf("patch %v: err=%v", family, err)
		}
		expect("rejected", "macos")
	}
}

// v0.8.5: the default is 15; the 17.5 that older installs have written out
// moves there once, and never again.
func TestSettingsChatFontDefaultMovesOnce(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name, stored string
		first        float64
	}{
		{"nothing stored", "", 15},
		{"the old default", "17.5", 15},
		{"another size", "16", 16},
		{"a size of today", "15", 15},
		{"not a size", "huge", 15},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := openTestSkinDB(t)
			if tc.stored != "" {
				rows(t, db, map[string]string{"chat_font_size": tc.stored})
			}
			start := func(step string, want float64) {
				t.Helper()
				if err := sqlite.AdoptChatFontDefault(ctx, db); err != nil {
					t.Fatalf("%s: %v", step, err)
				}
				if got := load(t, db).ChatFontSize; got != want {
					t.Fatalf("%s: got %v, want %v", step, got, want)
				}
			}
			start("first start", tc.first)
			start("second start", tc.first)
			if _, err := db.Settings().Patch(ctx, map[string]any{"chat_font_size": 17.5}); err != nil {
				t.Fatal(err)
			}
			start("17.5 chosen after the move", 17.5)
		})
	}
}
