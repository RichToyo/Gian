package storage

import "testing"

func TestSkinCatalogInvariants(t *testing.T) {
	skins := SkinCatalog()
	if len(skins) != 20 {
		t.Fatalf("expected 20 curated skins, got %d", len(skins))
	}
	lightCount, darkCount := 0, 0
	solidLight, gradientLight := 0, 0
	solidDark, gradientDark := 0, 0
	seen := map[string]bool{}
	for _, s := range skins {
		if seen[s.ID] {
			t.Fatalf("duplicate skin id %q", s.ID)
		}
		seen[s.ID] = true
		if s.Mode == "light" {
			lightCount++
			if !IsValidLightSkinID(s.ID) || IsValidDarkSkinID(s.ID) {
				t.Fatalf("light skin %q misclassified", s.ID)
			}
			if s.Kind == SkinKindSolid {
				solidLight++
			} else if s.Kind == SkinKindGradient {
				gradientLight++
			}
		} else if s.Mode == "dark" {
			darkCount++
			if !IsValidDarkSkinID(s.ID) || IsValidLightSkinID(s.ID) {
				t.Fatalf("dark skin %q misclassified", s.ID)
			}
			if s.Kind == SkinKindSolid {
				solidDark++
			} else if s.Kind == SkinKindGradient {
				gradientDark++
			}
		} else {
			t.Fatalf("skin %q has invalid mode %q", s.ID, s.Mode)
		}

		switch s.Kind {
		case SkinKindSolid:
			if !IsSolidSkinID(s.ID) || IsGradientSkinID(s.ID) {
				t.Fatalf("solid skin %q kind helper mismatch", s.ID)
			}
			if s.Material != SkinMaterialTranslucent && s.Material != SkinMaterialOpaque {
				t.Fatalf("solid skin %q unexpected material %q", s.ID, s.Material)
			}
			wantVibrancy := "under-window"
			if s.Mode == "dark" {
				wantVibrancy = "sidebar"
			}
			if s.Vibrancy != wantVibrancy {
				t.Fatalf("solid skin %q vibrancy=%q want %q", s.ID, s.Vibrancy, wantVibrancy)
			}
			if !s.Translucency.Adjustable || s.Translucency.Locked {
				t.Fatalf("solid skin %q must be adjustable and unlocked: %+v", s.ID, s.Translucency)
			}
			if s.Translucency.MinOpacity > s.Translucency.DefaultOpacity || s.Translucency.DefaultOpacity > s.Translucency.MaxOpacity {
				t.Fatalf("solid skin %q invalid opacity bounds: %+v", s.ID, s.Translucency)
			}
			if s.Translucency.Step != 0.05 {
				t.Fatalf("solid skin %q step=%v want 0.05", s.ID, s.Translucency.Step)
			}
		case SkinKindGradient:
			if !IsGradientSkinID(s.ID) || IsSolidSkinID(s.ID) {
				t.Fatalf("gradient skin %q kind helper mismatch", s.ID)
			}
			if s.Material != SkinMaterialGradient || s.Vibrancy != "" {
				t.Fatalf("gradient skin %q must have material=gradient and empty vibrancy, got material=%q vibrancy=%q", s.ID, s.Material, s.Vibrancy)
			}
			if s.Translucency.Adjustable || !s.Translucency.Locked || s.Translucency.Default || s.Translucency.Reason == "" {
				t.Fatalf("gradient skin %q must have locked translucency with reason: %+v", s.ID, s.Translucency)
			}
		default:
			t.Fatalf("skin %q has invalid kind %q", s.ID, s.Kind)
		}

		partner, ok := LookupSkin(s.Partner)
		if !ok {
			t.Fatalf("skin %q partner %q not found", s.ID, s.Partner)
		}
		if partner.Mode == s.Mode {
			t.Fatalf("skin %q and partner %q share mode %q", s.ID, partner.ID, s.Mode)
		}
		if partner.Partner != s.ID {
			t.Fatalf("skin %q partner %q is not symmetric (points to %q)", s.ID, partner.ID, partner.Partner)
		}
	}
	if lightCount != 10 || darkCount != 10 {
		t.Fatalf("expected 10 light + 10 dark skins, got %d light + %d dark", lightCount, darkCount)
	}
	if solidLight != 6 || gradientLight != 4 || solidDark != 6 || gradientDark != 4 {
		t.Fatalf("expected 6+4 light and 6+4 dark skins, got %d+%d light and %d+%d dark",
			solidLight, gradientLight, solidDark, gradientDark)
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

					// Verify light & dark skin validity and that no migration result is a gradient skin
					if !IsValidLightSkinID(light) || IsGradientSkinID(light) {
						t.Fatalf("(%s,%s,%s,%v): invalid or gradient light skin %q", theme, sysLight, accent, opacity, light)
					}
					if !IsValidDarkSkinID(dark) || IsGradientSkinID(dark) {
						t.Fatalf("(%s,%s,%s,%v): invalid or gradient dark skin %q", theme, sysLight, accent, opacity, dark)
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

	// Gradient skins derive valid legacy theme/accent/system_light_theme
	theme, accent, sysLight = DeriveDeprecatedAppearance("light", "marmalade", "cinder")
	if theme != "warm" || sysLight != "warm" || accent != "rose" {
		t.Fatalf("unexpected marmalade derivation: theme=%s accent=%s sysLight=%s", theme, accent, sysLight)
	}
	theme, accent, sysLight = DeriveDeprecatedAppearance("dark", "opaline", "nocturne")
	if theme != "dark" || sysLight != "light" || accent != "plum" {
		t.Fatalf("unexpected nocturne derivation: theme=%s accent=%s sysLight=%s", theme, accent, sysLight)
	}
}
