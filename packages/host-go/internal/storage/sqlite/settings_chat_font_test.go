package sqlite_test

import (
	"context"
	"errors"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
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
