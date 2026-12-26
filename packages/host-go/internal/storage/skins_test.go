package storage

import "testing"

func TestSkinCatalogInvariants(t *testing.T) {
	skins := SkinCatalog()
	modes := map[string]int{}
	seen := map[string]bool{}
	for _, s := range skins {
		if seen[s.ID] {
			t.Fatalf("duplicate skin id %q", s.ID)
		}
		seen[s.ID] = true
		modes[s.Mode]++
		if IsValidLightSkinID(s.ID) != (s.Mode == "light") || IsValidDarkSkinID(s.ID) != (s.Mode == "dark") {
			t.Fatalf("skin %q misclassified", s.ID)
		}
		if _, removed := RemovedSkinMode(s.ID); removed {
			t.Fatalf("skin %q is in the catalog and removed", s.ID)
		}
		if s.Material != SkinMaterialTranslucent && s.Material != SkinMaterialOpaque {
			t.Fatalf("skin %q unexpected material %q", s.ID, s.Material)
		}
		wantVibrancy := "under-window"
		if s.Mode == "dark" {
			wantVibrancy = "sidebar"
		}
		if s.Vibrancy != wantVibrancy {
			t.Fatalf("skin %q vibrancy=%q want %q", s.ID, s.Vibrancy, wantVibrancy)
		}
		if tr := s.Translucency; !tr.Adjustable || tr.MinOpacity > tr.DefaultOpacity || tr.DefaultOpacity > tr.MaxOpacity || tr.Step != 0.05 {
			t.Fatalf("skin %q invalid translucency: %+v", s.ID, tr)
		}
		partner, ok := LookupSkin(s.Partner)
		if !ok || partner.Mode == s.Mode || partner.Partner != s.ID {
			t.Fatalf("skin %q partner %q (ok=%v, mode %q, partner %q)", s.ID, s.Partner, ok, partner.Mode, partner.Partner)
		}
	}
	if len(modes) != 2 || modes["light"] != 6 || modes["dark"] != 6 {
		t.Fatalf("expected 6 light and 6 dark skins, got %v", modes)
	}
}

func intPtr(v int) *int { return &v }

func TestMigrateLegacyAppearance_All256Combinations(t *testing.T) {
	themes := []string{"light", "warm", "dark", "system"}
	sysLights := []string{"light", "warm"}
	accents := []string{"rose", "ember", "citron", "moss", "teal", "azure", "ink", "plum"}
	opacities := []*int{intPtr(20), intPtr(60), intPtr(100), nil}

	count := 0
	for _, theme := range themes {
		for _, sysLight := range sysLights {
			for _, accent := range accents {
				for _, opacity := range opacities {
					count++
					mode, light, dark, sidebarTrans, frameOpacity := MigrateLegacyAppearance(theme, sysLight, accent, opacity)

					// Verify mode mapping (§6.1)
					wantMode := theme
					if theme == "warm" {
						wantMode = "light"
					}
					if mode != wantMode {
						t.Fatalf("(%s,%s,%s,%v): mode=%q want %q", theme, sysLight, accent, opacity, mode, wantMode)
					}

					// Verify light & dark skin validity
					if !IsValidLightSkinID(light) {
						t.Fatalf("(%s,%s,%s,%v): invalid light skin %q", theme, sysLight, accent, opacity, light)
					}
					if !IsValidDarkSkinID(dark) {
						t.Fatalf("(%s,%s,%s,%v): invalid dark skin %q", theme, sysLight, accent, opacity, dark)
					}

					// Verify translucency & opacity migration (§6.4)
					if opacity == nil {
						if sidebarTrans != nil || frameOpacity != nil {
							t.Fatalf("(%s,%s,%s,nil): expected both absent, got trans=%v opacity=%v", theme, sysLight, accent, sidebarTrans, frameOpacity)
						}
					} else if *opacity == 100 {
						if sidebarTrans == nil || *sidebarTrans != SidebarTranslucencyOff || frameOpacity != nil {
							t.Fatalf("(%s,%s,%s,100): expected trans=off & opacity=nil, got trans=%v opacity=%v", theme, sysLight, accent, sidebarTrans, frameOpacity)
						}
					} else {
						if sidebarTrans == nil || *sidebarTrans != SidebarTranslucencyOn || frameOpacity == nil || *frameOpacity != *opacity {
							t.Fatalf("(%s,%s,%s,%d): expected trans=on & opacity=%d, got trans=%v opacity=%v",
								theme, sysLight, accent, *opacity, *opacity, sidebarTrans, frameOpacity)
						}
					}

					// Verify base light rule & accent mapping (§6.2)
					effectiveBase := sysLight
					if theme == "light" || theme == "warm" {
						effectiveBase = theme
					}
					wantBase := "default-light"
					if effectiveBase == "light" {
						wantBase = "porcelain"
					}
					var wantLight, wantDark string
					switch accent {
					case "plum", "citron":
						wantLight, wantDark = wantBase, "default-dark"
					case "ember":
						wantLight, wantDark = "default-light", "default-dark"
					case "rose":
						wantLight, wantDark = wantBase, "mulberry"
					case "moss":
						wantLight, wantDark = "spruce", "fernlight"
					case "teal":
						wantLight, wantDark = "harbor", "tidewater"
					case "azure", "ink":
						wantLight, wantDark = "porcelain", "basalt"
					}
					if light != wantLight || dark != wantDark {
						t.Fatalf("(%s,%s,%s,%v): got (%q,%q), want (%q,%q)",
							theme, sysLight, accent, opacity, light, dark, wantLight, wantDark)
					}
				}
			}
		}
	}
	if count != 256 {
		t.Fatalf("expected 256 migration combinations, ran %d", count)
	}
}

func TestMigrateLegacyAppearance_WorkedExamples(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	cases := []struct {
		name        string
		theme       string
		sysLight    string
		accent      string
		opacity     *int
		wantMode    string
		wantLight   string
		wantDark    string
		wantTrans   *string
		wantOpacity *int
	}{
		{"shipped default warm+plum+100", "warm", "warm", "plum", intPtr(100), "light", "default-light", "default-dark", strPtr("off"), nil},
		{"system+light+azure+100", "system", "light", "azure", intPtr(100), "system", "porcelain", "basalt", strPtr("off"), nil},
		{"dark+moss+100", "dark", "warm", "moss", intPtr(100), "dark", "spruce", "fernlight", strPtr("off"), nil},
		{"light+rose+100", "light", "warm", "rose", intPtr(100), "light", "porcelain", "mulberry", strPtr("off"), nil},
		{"system+warm+teal+glass20", "system", "warm", "teal", intPtr(20), "system", "harbor", "tidewater", strPtr("on"), intPtr(20)},
		{"absent opacity keeps both absent", "system", "warm", "ember", nil, "system", "default-light", "default-dark", nil, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mode, light, dark, trans, opacity := MigrateLegacyAppearance(tc.theme, tc.sysLight, tc.accent, tc.opacity)
			if mode != tc.wantMode || light != tc.wantLight || dark != tc.wantDark {
				t.Fatalf("got (%s, %s, %s), want (%s, %s, %s)",
					mode, light, dark, tc.wantMode, tc.wantLight, tc.wantDark)
			}
			if (trans == nil) != (tc.wantTrans == nil) || (trans != nil && *trans != *tc.wantTrans) {
				t.Fatalf("trans got %v want %v", trans, tc.wantTrans)
			}
			if (opacity == nil) != (tc.wantOpacity == nil) || (opacity != nil && *opacity != *tc.wantOpacity) {
				t.Fatalf("opacity got %v want %v", opacity, tc.wantOpacity)
			}
		})
	}
}

func TestDeriveDeprecatedAppearance(t *testing.T) {
	theme, accent, sysLight := DeriveDeprecatedAppearance("system", "default-light", "default-dark")
	if theme != "system" || accent != "ember" || sysLight != "warm" {
		t.Fatalf("unexpected system default derivation: %s %s %s", theme, accent, sysLight)
	}

	theme, _, sysLight = DeriveDeprecatedAppearance("light", "harbor", "tidewater")
	if theme != "light" || sysLight != "light" {
		t.Fatalf("unexpected harbor derivation: theme=%s sysLight=%s", theme, sysLight)
	}

	theme, _, sysLight = DeriveDeprecatedAppearance("light", "default-light", "default-dark")
	if theme != "warm" || sysLight != "warm" {
		t.Fatalf("unexpected default-light derivation: theme=%s sysLight=%s", theme, sysLight)
	}

	theme, accent, _ = DeriveDeprecatedAppearance("dark", "porcelain", "mulberry")
	if theme != "dark" || accent != "rose" {
		t.Fatalf("unexpected mulberry derivation: theme=%s accent=%s", theme, accent)
	}

	theme, accent, sysLight = DeriveDeprecatedAppearance("dark", "wisteria", "lantern")
	if theme != "dark" || sysLight != "light" || accent != "citron" {
		t.Fatalf("unexpected lantern derivation: theme=%s accent=%s sysLight=%s", theme, accent, sysLight)
	}
}
