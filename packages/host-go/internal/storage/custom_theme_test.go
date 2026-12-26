package storage

import (
	"strings"
	"testing"
)

func TestValidateCustomTheme(t *testing.T) {
	valid := CustomTheme{Colors: []string{"#262A6B", "#3d5afe", "#455C00", "#E53935"}}
	if err := ValidateCustomTheme(valid); err != nil {
		t.Fatalf("valid theme rejected: %v", err)
	}
	bad := map[string][]string{
		"three colours":  {"#000000", "#111111", "#222222"},
		"five colours":   {"#000000", "#111111", "#222222", "#333333", "#444444"},
		"no colours":     nil,
		"short hex":      {"#000", "#111111", "#222222", "#333333"},
		"missing hash":   {"000000", "#111111", "#222222", "#333333"},
		"eight digits":   {"#00000000", "#111111", "#222222", "#333333"},
		"non hex digit":  {"#00000G", "#111111", "#222222", "#333333"},
		"named colour":   {"red", "#111111", "#222222", "#333333"},
		"padded":         {" #000000", "#111111", "#222222", "#333333"},
		"css function":   {"rgb(0,0,0)", "#111111", "#222222", "#333333"},
		"empty string":   {"", "#111111", "#222222", "#333333"},
		"trailing space": {"#000000 ", "#111111", "#222222", "#333333"},
	}
	for name, colors := range bad {
		if err := ValidateCustomTheme(CustomTheme{Colors: colors}); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}

func TestEncodeDecodeCustomTheme(t *testing.T) {
	encoded, err := EncodeCustomTheme(CustomTheme{Colors: []string{"#262a6b", "#3D5AFE", "#455c00", "#e53935"}, WindowGradient: true})
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if want := `{"colors":["#262A6B","#3D5AFE","#455C00","#E53935"],"window_gradient":true,"darker_sidebar":false}`; encoded != want {
		t.Fatalf("encoded %s, want %s", encoded, want)
	}
	if len(encoded) > CustomThemeMaxEncodedBytes {
		t.Fatalf("encoded size %d over bound", len(encoded))
	}
	theme, ok := DecodeCustomTheme(encoded)
	if !ok || theme.Colors[0] != "#262A6B" || !theme.WindowGradient || theme.DarkerSidebar {
		t.Fatalf("round trip: %+v ok=%v", theme, ok)
	}
	if _, err := EncodeCustomTheme(CustomTheme{Colors: []string{"#000000"}}); err == nil {
		t.Fatalf("encode accepted one colour")
	}
	for _, raw := range []string{
		``,
		`null`,
		`{"colors":["#000000","#111111","#222222"],"window_gradient":true,"darker_sidebar":false}`,
		`{"colors":["#000000","#111111","#222222","#333333"],"window_gradient":true,"darker_sidebar":false,"extra":1}`,
		`{"colors":["#000000","#111111","#222222","nope"],"window_gradient":true,"darker_sidebar":false}`,
		`{"colors":"#000000","window_gradient":true,"darker_sidebar":false}`,
		`{"colors":["#000000","#111111","#222222","#333333"],"window_gradient":"yes","darker_sidebar":false}`,
		`{"colors":["` + strings.Repeat("#000000\",\"", 60) + `#000000"],"window_gradient":true,"darker_sidebar":false}`,
	} {
		if theme, ok := DecodeCustomTheme(raw); ok {
			t.Errorf("decoded malformed row %q as %+v", raw, theme)
		}
	}
}

func TestCustomSkinSetting(t *testing.T) {
	if !IsValidLightSkinSetting("harbor", false) || !IsValidDarkSkinSetting("tidewater", false) {
		t.Fatalf("curated skins must stay valid")
	}
	if IsValidLightSkinSetting(CustomSkinID, false) || IsValidDarkSkinSetting(CustomSkinID, false) {
		t.Fatalf("custom without a stored custom theme must be rejected")
	}
	if !IsValidLightSkinSetting(CustomSkinID, true) || !IsValidDarkSkinSetting(CustomSkinID, true) {
		t.Fatalf("custom with a stored custom theme must be accepted in both modes")
	}
	if IsValidLightSkinSetting("tidewater", true) || IsValidDarkSkinSetting("harbor", true) {
		t.Fatalf("wrong-mode curated skins must stay rejected")
	}
	if IsValidSkinID(CustomSkinID) {
		t.Fatalf("custom must not join the curated catalog")
	}
}
