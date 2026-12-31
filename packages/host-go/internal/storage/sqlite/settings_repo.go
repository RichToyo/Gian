package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type SettingsRepo struct {
	db *DB
}

var _ storage.SettingsRepo = (*SettingsRepo)(nil)

var (
	validThemes = map[string]bool{
		"light": true, "warm": true, "dark": true, "system": true,
	}
	validAccents = map[string]bool{
		"rose": true, "ember": true, "citron": true, "moss": true,
		"teal": true, "azure": true, "ink": true, "plum": true,
	}
	validSystemLightThemes = map[string]bool{
		"light": true, "warm": true,
	}
	validLinkTargets = map[string]bool{
		"system": true, "gian": true,
	}
	validDensities = map[string]bool{
		"compact": true, "cozy": true, "roomy": true,
	}
	validFontScales = map[string]bool{
		"sm": true, "md": true, "lg": true, "xl": true,
	}
	validChatFontFamilies = map[string]bool{
		"system": true, "macos": true, "manrope": true, "serif": true, "mono": true,
	}
	validTranslationLangs = map[string]bool{
		"en": true, "zh-CN": true, "zh-TW": true, "ja": true, "ko": true,
		"fr": true, "de": true, "es": true, "pt": true, "ru": true, "ar": true,
	}
	validOpenAppCategories = map[string]bool{
		"code": true, "web": true, "images": true, "pdf": true, "other": true,
	}
	validTerminalFonts = map[string]bool{
		"jetbrains-mono": true, "system-mono": true, "sf-mono": true, "menlo": true,
	}
	validTerminalCursors = map[string]bool{
		"block": true, "bar": true, "underline": true,
	}
	validTerminalStartDirs = map[string]bool{
		"context": true, "home": true,
	}
	validTerminalScrollbacks = map[int]bool{
		1000: true, 5000: true, 10000: true, 50000: true,
	}

	validShortcutActions = map[string]bool{
		"commandPalette":    true,
		"steerOrSendNow":    true,
		"createClaudeChild": true,
		"createCodexChild":  true,
		"markUnread":        true,
		"approveOnce":       true,
		"approveSession":    true,
		"decline":           true,
	}
	shortcutModifiers = map[string]bool{
		"mod": true, "shift": true, "alt": true,
	}
	shortcutKeyRe = regexp.MustCompile(`^[a-z0-9]{1,16}$`)

	validKeymapCommands = map[string]bool{
		"channel.create":        true,
		"app.quickSwitcher":     true,
		"app.settings":          true,
		"session.new":           true,
		"layout.toggleSidebar":  true,
		"layout.togglePanel2":   true,
		"layout.togglePanel3":   true,
		"tool.files":            true,
		"tool.diffs":            true,
		"tool.history":          true,
		"tool.sideChat":         true,
		"tool.browser":          true,
		"tool.terminal":         true,
		"session.sendOrSteer":   true,
		"session.previous":      true,
		"session.next":          true,
		"workbench.previousTab": true,
		"workbench.nextTab":     true,
		"workbench.closeTab":    true,
		"navigation.back":       true,
		"navigation.forward":    true,
		"session.rename":        true,
		"session.later":         true,
		"session.archive":       true,
	}
	keymapModifiers = map[string]bool{
		"mod": true, "cmd": true, "ctrl": true, "shift": true, "alt": true,
	}
	keymapNamedKeys = map[string]bool{
		"enter": true, "escape": true, "tab": true, "space": true, "backspace": true,
		"delete": true, "left": true, "right": true, "up": true, "down": true,
		"home": true, "end": true, "pageup": true, "pagedown": true,
	}
	keymapFKeyRe   = regexp.MustCompile(`^f(?:[1-9]|1[0-2])$`)
	keymapSingleRe = regexp.MustCompile("^[a-z0-9`\\[\\],.;=/\\-]$")
)

// EditableSettingsKeys whitelists all PATCH /api/settings keys (including v0.8.2 BE-3 skin keys).
// theme_shown is not stored: it settles two different themes (storage.ThemePatch.Shown).
var EditableSettingsKeys = map[string]bool{
	"translation":              true,
	"port":                     true,
	"appearance_mode":          true,
	"skin_light":               true,
	"skin_dark":                true,
	"sidebar_translucency":     true,
	"theme":                    true,
	"accent":                   true,
	"conversation_link_target": true,
	"system_light_theme":       true,
	"frame_opacity":            true,
	"custom_theme":             true,
	"window_gradient":          true,
	"rail_scrims":              true,
	"app_theme":                true,
	"saved_themes":             true,
	"theme_shown":              true,
	"theme_note":               true,
	"assistants_enabled":       true,
	"density":                  true,
	"font_scale_chrome":        true,
	"font_scale_chat":          true,
	"font_scale_code":          true,
	"chat_font_size":           true,
	"chat_font_family":         true,
	"shortcuts":                true,
	"keymap":                   true,
	"layout":                   true,
	"tools":                    true,
	"notifications":            true,
	"terminal":                 true,
	"locale":                   true,
	"external_editors":         true,
	"open_apps":                true,
}

func (r *SettingsRepo) GetRaw(ctx context.Context, key string) (string, bool, error) {
	var val string
	err := r.db.reader.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, key).Scan(&val)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return val, true, nil
}

func (r *SettingsRepo) SetRaw(ctx context.Context, key, value string) error {
	if strings.TrimSpace(key) == "" {
		return fmt.Errorf("%w: config key cannot be empty", storage.ErrInvalid)
	}
	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at)
			VALUES (?, ?, datetime('now'))
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
		`, key, value)
		return err
	})
}

func (r *SettingsRepo) Load(ctx context.Context) (storage.SystemConfig, error) {
	return r.loadFrom(ctx, r.db.reader)
}

func (r *SettingsRepo) loadFrom(ctx context.Context, q queryContext) (storage.SystemConfig, error) {
	rows, err := q.QueryContext(ctx, `SELECT key, value FROM config`)
	if err != nil {
		return storage.SystemConfig{}, err
	}
	defer rows.Close()

	kv := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return storage.SystemConfig{}, err
		}
		kv[k] = v
	}
	if err := rows.Err(); err != nil {
		return storage.SystemConfig{}, err
	}

	cfg := storage.DefaultSystemConfig(r.db.defaultHost, r.db.defaultPort)

	// Explicit env vars win; otherwise persisted DB host/port take precedence over defaults.
	if !r.db.hostFromEnv {
		if v, ok := kv["host"]; ok && strings.TrimSpace(v) != "" {
			cfg.Host = v
		}
	}
	if !r.db.portFromEnv {
		if v, ok := kv["port"]; ok {
			if p, err := strconv.Atoi(v); err == nil && p >= 1 && p <= 65535 {
				cfg.Port = p
			}
		}
	}

	if v, ok := kv["workspace_root"]; ok && strings.TrimSpace(v) != "" {
		cfg.WorkspaceRoot = v
	}

	// BE-3 (Q22-Q25): Resolve canonical v0.8.2 appearance settings (appearance_mode,
	// skin_light, skin_dark, optional sidebar_translucency, optional frame_opacity),
	// migrating legacy v0.8.1 theme/accent/frame_opacity rows idempotently whenever
	// skin_light is absent, and deriving read-only deprecated keys on read.
	_, hasSkinLight := kv["skin_light"]
	_, hasSkinDark := kv["skin_dark"]
	_, hasAppMode := kv["appearance_mode"]
	_, hasSidebarTrans := kv["sidebar_translucency"]
	_, hasLegacyTheme := kv["theme"]
	_, hasLegacyAccent := kv["accent"]
	_, hasLegacySysLight := kv["system_light_theme"]
	rawFrameOpacity, hasFrameOpacity := kv["frame_opacity"]

	hasAnyNewAppearance := hasSkinLight || hasSkinDark || hasAppMode || hasSidebarTrans
	hasAnyLegacyAppearance := hasLegacyTheme || hasLegacyAccent || hasLegacySysLight || hasFrameOpacity

	// v0.8.4: the theme (storage/app_theme.go), with the custom theme (a
	// malformed row reads as none), and the app-wide window gradient switch.
	theme := storage.ThemeState{Theme: kv["app_theme"], Note: storage.DecodeThemeNote(kv["theme_note"])}
	if custom, ok := storage.DecodeCustomTheme(kv["custom_theme"]); ok {
		theme.Custom = custom
	}
	if picks, ok := storage.DecodeRailScrims(kv["rail_scrims"]); ok {
		theme.RailScrims = picks
	}
	savedRow, hasSavedThemes := kv["saved_themes"]
	theme.Saved = storage.DecodeSavedThemes(savedRow)
	hasCustom := theme.Custom != nil
	legacySkins := false
	if v, ok := kv["window_gradient"]; ok {
		if b, err := strconv.ParseBool(v); err == nil {
			cfg.WindowGradient = &b
		}
	}

	if !hasSkinLight && hasAnyLegacyAppearance {
		oldTheme := "warm"
		if v, ok := kv["theme"]; ok && validThemes[v] {
			oldTheme = v
		}
		oldSysLight := "warm"
		if v, ok := kv["system_light_theme"]; ok && validSystemLightThemes[v] {
			oldSysLight = v
		}
		oldAccent := "plum"
		if v, ok := kv["accent"]; ok && validAccents[v] {
			oldAccent = v
		}
		var oldOpacityPtr *int
		if hasFrameOpacity {
			if n, err := strconv.Atoi(rawFrameOpacity); err == nil && n >= storage.FrameOpacityMin && n <= storage.FrameOpacityMax {
				oldOpacityPtr = &n
			}
		}
		cfg.AppearanceMode, cfg.SkinLight, cfg.SkinDark, cfg.SidebarTranslucency, cfg.FrameOpacity =
			storage.MigrateLegacyAppearance(oldTheme, oldSysLight, oldAccent, oldOpacityPtr)
		legacySkins = true
		// Preserve any explicitly stored v0.8.2 keys alongside partial legacy state.
		if v, ok := kv["appearance_mode"]; ok && storage.IsValidAppearanceMode(v) {
			cfg.AppearanceMode = v
		}
		if v, ok := kv["skin_dark"]; ok && validSkinRow(v, "dark", hasCustom) {
			cfg.SkinDark = v
		}
		if v, ok := kv["sidebar_translucency"]; ok && storage.IsValidSidebarTranslucency(v) {
			cp := v
			cfg.SidebarTranslucency = &cp
		}
	} else if hasAnyNewAppearance {
		if v, ok := kv["appearance_mode"]; ok && storage.IsValidAppearanceMode(v) {
			cfg.AppearanceMode = v
		}
		if v, ok := kv["skin_light"]; ok && validSkinRow(v, "light", hasCustom) {
			cfg.SkinLight = v
		}
		if v, ok := kv["skin_dark"]; ok && validSkinRow(v, "dark", hasCustom) {
			cfg.SkinDark = v
		}
		if v, ok := kv["sidebar_translucency"]; ok && storage.IsValidSidebarTranslucency(v) {
			cp := v
			cfg.SidebarTranslucency = &cp
		}
		if hasFrameOpacity {
			if n, err := strconv.Atoi(rawFrameOpacity); err == nil && n >= storage.FrameOpacityMin && n <= storage.FrameOpacityMax {
				cfg.FrameOpacity = &n
			}
		}
	}

	theme.SkinLight, theme.SkinDark = cfg.SkinLight, cfg.SkinDark
	setThemeConfig(&cfg, storage.ResolveTheme(theme, cfg.AppearanceMode, !hasSavedThemes, legacySkins))
	cfg.ThemeRev, _ = strconv.Atoi(kv["theme_rev"])

	cfg.Theme, cfg.Accent, cfg.SystemLightTheme =
		storage.DeriveDeprecatedAppearance(cfg.AppearanceMode, cfg.SkinLight, cfg.SkinDark)

	if v, ok := kv["conversation_link_target"]; ok && validLinkTargets[v] {
		cfg.ConversationLinkTarget = v
	}
	if v, ok := kv["assistants_enabled"]; ok {
		cfg.AssistantsEnabled = v != "false"
	}
	if v, ok := kv["chat_font_size"]; ok {
		if f, err := strconv.ParseFloat(v, 64); err == nil && isValidChatFontSize(f) {
			cfg.ChatFontSize = f
		}
	}
	if v, ok := kv["chat_font_family"]; ok && validChatFontFamilies[v] {
		cfg.ChatFontFamily = v
	}
	if v, ok := kv["default_claude_model"]; ok {
		cfg.DefaultClaudeModel = v
	}
	if v, ok := kv["default_claude_effort"]; ok {
		cfg.DefaultClaudeEffort = v
	}
	if v, ok := kv["default_codex_model"]; ok {
		cfg.DefaultCodexModel = v
	}
	if v, ok := kv["default_codex_effort"]; ok {
		cfg.DefaultCodexEffort = v
	}
	if v, ok := kv["auth_username"]; ok {
		cfg.AuthUsername = v
	}

	if v, ok := kv["translation"]; ok {
		var tr storage.TranslationPreferences
		if err := json.Unmarshal([]byte(v), &tr); err == nil && validTranslationLangs[tr.SendingLanguage] && validTranslationLangs[tr.ReadingLanguage] {
			cfg.Translation = tr
		}
	}
	if v, ok := kv["shortcuts"]; ok {
		var sc map[string]string
		if err := json.Unmarshal([]byte(v), &sc); err == nil && sc != nil {
			cfg.Shortcuts = sc
		}
	}
	if v, ok := kv["keymap"]; ok {
		var km storage.KeymapPreferences
		if err := json.Unmarshal([]byte(v), &km); err == nil && km.Preset == "default" {
			if km.Bindings == nil {
				km.Bindings = map[string]*string{}
			}
			cfg.Keymap = km
		}
	}
	if v, ok := kv["layout"]; ok {
		var lo storage.LayoutPreferences
		if err := json.Unmarshal([]byte(v), &lo); err == nil {
			cfg.Layout = lo
		}
	}
	if v, ok := kv["tools"]; ok {
		var tl storage.ToolPreferences
		if err := json.Unmarshal([]byte(v), &tl); err == nil {
			cfg.Tools = tl
		}
	}
	if v, ok := kv["notifications"]; ok {
		// What an older version stored lacks the choices for messages: those keep their defaults.
		np := storage.DefaultNotificationPreferences()
		if err := json.Unmarshal([]byte(v), &np); err == nil {
			cfg.Notifications = np
		}
	}
	if v, ok := kv["terminal"]; ok {
		// Even valid JSON (such as null) can invalidate the entire state_sync.
		var raw map[string]any
		if json.Unmarshal([]byte(v), &raw) == nil {
			if tp, err := parseTerminalPreferences(raw); err == nil {
				cfg.Terminal = tp
			}
		}
	}
	if v, ok := kv["external_editors"]; ok {
		var eds []storage.ExternalEditor
		if err := json.Unmarshal([]byte(v), &eds); err == nil && eds != nil {
			cfg.ExternalEditors = eds
		}
	}
	if v, ok := kv["open_apps"]; ok {
		var apps map[string]string
		if err := json.Unmarshal([]byte(v), &apps); err == nil && apps != nil {
			cfg.OpenApps = apps
		}
	}

	// Product UI locale always resolves to "en".
	cfg.Locale = "en"
	return cfg, nil
}

func (r *SettingsRepo) Patch(ctx context.Context, updates map[string]any) (storage.SystemConfig, error) {
	return r.PatchWithHook(ctx, updates, nil)
}

// PatchWithHook validates and persists settings updates together with an optional hook
// inside a SINGLE atomic SQLite write transaction so dependent state (such as translation
// config revision bumps) commits or rolls back atomically with the settings (R2-08).
func (r *SettingsRepo) PatchWithHook(ctx context.Context, updates map[string]any, hook func(tx *sql.Tx) error) (storage.SystemConfig, error) {
	if updates == nil {
		return storage.SystemConfig{}, fmt.Errorf("%w: settings patch must be an object", storage.ErrInvalid)
	}

	validated := make(map[string]string, len(updates))
	deleted := make(map[string]bool)
	var themePatch storage.ThemePatch
	appearanceTouched := false
	for key, raw := range updates {
		if !EditableSettingsKeys[key] {
			return storage.SystemConfig{}, fmt.Errorf("%w: setting %s is not editable", storage.ErrInvalid, key)
		}
		if isTheme, err := parseThemeSetting(&themePatch, key, raw); err != nil {
			return storage.SystemConfig{}, fmt.Errorf("%w: %s", storage.ErrInvalid, err.Error())
		} else if isTheme {
			appearanceTouched = true
			continue
		}
		if raw == nil && (key == "sidebar_translucency" || key == "frame_opacity" || key == "window_gradient") {
			deleted[key] = true
			appearanceTouched = true
			continue
		}
		encoded, persist, err := validateAndEncodeSetting(key, raw)
		if err != nil {
			return storage.SystemConfig{}, fmt.Errorf("%w: %s", storage.ErrInvalid, err.Error())
		}
		if persist {
			validated[key] = encoded
		}
		if IsAppearanceSettingKey(key) {
			appearanceTouched = true
		}
	}

	if len(validated) > 0 || len(deleted) > 0 || appearanceTouched || hook != nil {
		var updated storage.SystemConfig
		err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
			if appearanceTouched {
				cur, err := r.loadFrom(ctx, tx)
				if err != nil {
					return err
				}
				if err := applyAppearancePatchToValidated(cur, themePatch, validated, deleted); err != nil {
					return fmt.Errorf("%w: %s", storage.ErrInvalid, err.Error())
				}
			}
			if changes, ok := validated["notifications"]; ok {
				cur, err := r.loadFrom(ctx, tx)
				if err != nil {
					return err
				}
				if err := json.Unmarshal([]byte(changes), &cur.Notifications); err != nil {
					return err
				}
				merged, err := json.Marshal(cur.Notifications)
				if err != nil {
					return err
				}
				validated["notifications"] = string(merged)
			}
			if len(deleted) > 0 {
				delStmt, err := tx.PrepareContext(ctx, `DELETE FROM config WHERE key = ?`)
				if err != nil {
					return err
				}
				defer delStmt.Close()
				for k := range deleted {
					if _, err := delStmt.ExecContext(ctx, k); err != nil {
						return err
					}
				}
			}
			if len(validated) > 0 {
				stmt, err := tx.PrepareContext(ctx, `
					INSERT INTO config (key, value, updated_at)
					VALUES (?, ?, datetime('now'))
					ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
				`)
				if err != nil {
					return err
				}
				defer stmt.Close()
				for k, v := range validated {
					if _, err := stmt.ExecContext(ctx, k, v); err != nil {
						return err
					}
				}
			}
			if hook != nil {
				if err := hook(tx); err != nil {
					return err
				}
			}
			var err error
			updated, err = r.loadFrom(ctx, tx)
			return err
		})
		if err != nil {
			return storage.SystemConfig{}, err
		}
		return updated, nil
	}

	return r.Load(ctx)
}

func validateAndEncodeSetting(key string, raw any) (string, bool, error) {
	switch key {
	case "port":
		n, ok := asInt(raw)
		if !ok || n < 1 || n > 65535 {
			return "", false, fmt.Errorf("port must be an integer between 1 and 65535")
		}
		return strconv.Itoa(n), true, nil

	case "appearance_mode":
		s, ok := raw.(string)
		if !ok || !storage.IsValidAppearanceMode(s) {
			return "", false, fmt.Errorf("appearance_mode must be one of: light, dark, system")
		}
		return s, true, nil

	case "sidebar_translucency":
		s, ok := raw.(string)
		if !ok || !storage.IsValidSidebarTranslucency(s) {
			return "", false, fmt.Errorf("sidebar_translucency must be one of: on, off (or null to use skin default)")
		}
		return s, true, nil

	case "window_gradient":
		b, ok := raw.(bool)
		if !ok {
			return "", false, fmt.Errorf("window_gradient must be a boolean (or null to use each skin's default)")
		}
		return strconv.FormatBool(b), true, nil

	case "theme":
		s, ok := raw.(string)
		if !ok || !validThemes[s] {
			return "", false, fmt.Errorf("theme must be one of: light, warm, dark, system")
		}
		return s, true, nil

	case "accent":
		s, ok := raw.(string)
		if !ok || !validAccents[s] {
			return "", false, fmt.Errorf("accent must be a valid accent name")
		}
		return s, true, nil

	case "conversation_link_target":
		s, ok := raw.(string)
		if !ok || !validLinkTargets[s] {
			return "", false, fmt.Errorf("conversation_link_target must be one of: system, gian")
		}
		return s, true, nil

	case "system_light_theme":
		s, ok := raw.(string)
		if !ok || !validSystemLightThemes[s] {
			return "", false, fmt.Errorf("system_light_theme must be one of: light, warm")
		}
		return s, true, nil

	case "assistants_enabled":
		b, ok := raw.(bool)
		if !ok {
			return "", false, fmt.Errorf("assistants_enabled must be a boolean")
		}
		return strconv.FormatBool(b), true, nil

	case "frame_opacity":
		n, ok := asInt(raw)
		if !ok || n < storage.FrameOpacityMin || n > storage.FrameOpacityMax {
			return "", false, fmt.Errorf("frame_opacity must be an integer between 20 and 100 (or null to use skin default)")
		}
		return strconv.Itoa(n), true, nil

	case "density":
		s, ok := raw.(string)
		if !ok || !validDensities[s] {
			return "", false, fmt.Errorf("density must be one of: compact, cozy, roomy")
		}
		return "", false, nil

	case "font_scale_chrome", "font_scale_chat", "font_scale_code":
		s, ok := raw.(string)
		if !ok || !validFontScales[s] {
			return "", false, fmt.Errorf("%s must be one of: sm, md, lg, xl", key)
		}
		return "", false, nil

	case "chat_font_size":
		f, ok := asFloat(raw)
		if !ok || !isValidChatFontSize(f) {
			return "", false, fmt.Errorf("chat_font_size must be a whole or half pixel size between 12 and 20")
		}
		return strconv.FormatFloat(f, 'f', -1, 64), true, nil

	case "chat_font_family":
		s, ok := raw.(string)
		if !ok || !validChatFontFamilies[s] {
			return "", false, fmt.Errorf("chat_font_family must be one of: system, macos, manrope, serif, mono")
		}
		return s, true, nil

	case "locale":
		s, ok := raw.(string)
		if !ok || (s != "en" && s != "zh-CN") {
			return "", false, fmt.Errorf("locale must be one of: zh-CN, en")
		}
		return "en", true, nil

	case "translation":
		m, err := requireExactObject(raw, "translation", []string{"sending_language", "reading_language", "agent_id", "model"})
		if err != nil {
			return "", false, err
		}
		sendLang, ok1 := m["sending_language"].(string)
		readLang, ok2 := m["reading_language"].(string)
		agentID, ok3 := m["agent_id"].(string)
		model, ok4 := m["model"].(string)
		if !ok1 || !ok2 || !ok3 || !ok4 ||
			!validTranslationLangs[sendLang] || !validTranslationLangs[readLang] ||
			len(agentID) > 128 || strings.HasPrefix(agentID, "remote:") || len(model) > 256 {
			return "", false, fmt.Errorf("invalid translation preferences")
		}
		b, err := json.Marshal(storage.TranslationPreferences{
			SendingLanguage: sendLang,
			ReadingLanguage: readLang,
			AgentID:         agentID,
			Model:           model,
		})
		return string(b), true, err

	case "notifications":
		m, ok := raw.(map[string]any)
		if !ok {
			return "", false, fmt.Errorf("notifications must be an object")
		}
		for _, key := range []string{"enabled", "session_done", "approval_needed", "errors"} {
			if _, ok := m[key]; !ok {
				return "", false, fmt.Errorf("notifications.%s is required", key)
			}
		}
		// A page from before v0.8.7 doesn't know these; PatchWithHook keeps what is stored for them.
		known := []string{"enabled", "session_done", "approval_needed", "errors", "direct_messages", "mentions", "channel_messages", "slack_channels"}
		for key, value := range m {
			if !slices.Contains(known, key) {
				return "", false, fmt.Errorf("unknown notifications field: %s", key)
			}
			if _, ok := value.(bool); !ok {
				return "", false, fmt.Errorf("notifications fields must be booleans")
			}
		}
		b, err := json.Marshal(m)
		return string(b), true, err

	case "layout":
		m, err := requireExactObject(raw, "layout", []string{
			"sidebar_width", "sidebar_start_collapsed", "main_panel_ratio",
			"inspector_width", "inspector_auto_open", "remember_sizes",
		})
		if err != nil {
			return "", false, err
		}
		sw, ok1 := asFloat(m["sidebar_width"])
		sc, ok2 := m["sidebar_start_collapsed"].(bool)
		mpr, ok3 := asFloat(m["main_panel_ratio"])
		iw, ok4 := asFloat(m["inspector_width"])
		iao, ok5 := m["inspector_auto_open"].(bool)
		rs, ok6 := m["remember_sizes"].(bool)
		if !ok1 || sw < 200 || sw > 480 || !ok2 ||
			!ok3 || mpr < 0.25 || mpr > 0.75 ||
			!ok4 || iw < 220 || iw > 500 || !ok5 || !ok6 {
			return "", false, fmt.Errorf("layout fields out of bounds or invalid type")
		}
		b, err := json.Marshal(storage.LayoutPreferences{
			SidebarWidth:          sw,
			SidebarStartCollapsed: sc,
			MainPanelRatio:        mpr,
			InspectorWidth:        iw,
			InspectorAutoOpen:     iao,
			RememberSizes:         rs,
		})
		return string(b), true, err

	case "terminal":
		tp, err := parseTerminalPreferences(raw)
		if err != nil {
			return "", false, err
		}
		if tp.Shell != "" && !IsAvailableTerminalShell(tp.Shell) {
			return "", false, fmt.Errorf("terminal.shell must be an available login shell")
		}
		b, err := json.Marshal(tp)
		return string(b), true, err

	case "open_apps":
		m, ok := raw.(map[string]any)
		if !ok {
			return "", false, fmt.Errorf("open_apps must be an object")
		}
		clean := map[string]string{}
		for cat, val := range m {
			if !validOpenAppCategories[cat] {
				return "", false, fmt.Errorf("open_apps.%s is not allowed", cat)
			}
			s, ok := val.(string)
			if !ok || len(s) > 256 {
				return "", false, fmt.Errorf("open_apps.%s must be a string <= 256 chars", cat)
			}
			if s != "" {
				clean[cat] = s
			}
		}
		b, err := json.Marshal(clean)
		return string(b), true, err

	case "external_editors":
		arr, ok := raw.([]any)
		if !ok || len(arr) > 64 {
			return "", false, fmt.Errorf("external_editors must be an array of at most 64 entries")
		}
		editors := make([]storage.ExternalEditor, 0, len(arr))
		seen := map[string]bool{}
		for i, item := range arr {
			m, err := requireExactObject(item, fmt.Sprintf("external_editors[%d]", i), []string{"id", "name", "command", "args"})
			if err != nil {
				return "", false, err
			}
			id, ok1 := m["id"].(string)
			name, ok2 := m["name"].(string)
			cmd, ok3 := m["command"].(string)
			argsRaw, ok4 := m["args"].([]any)
			if !ok1 || strings.TrimSpace(id) == "" || len(id) > 128 || seen[id] ||
				!ok2 || strings.TrimSpace(name) == "" || len(name) > 64 ||
				!ok3 || strings.TrimSpace(cmd) == "" || len(cmd) > 4096 ||
				!ok4 || len(argsRaw) > 128 {
				return "", false, fmt.Errorf("external_editors[%d] invalid", i)
			}
			args := make([]string, len(argsRaw))
			for j, a := range argsRaw {
				as, ok := a.(string)
				if !ok || len(as) > 4096 {
					return "", false, fmt.Errorf("external_editors[%d].args[%d] invalid", i, j)
				}
				args[j] = as
			}
			seen[id] = true
			editors = append(editors, storage.ExternalEditor{ID: id, Name: name, Command: cmd, Args: args})
		}
		b, err := json.Marshal(editors)
		return string(b), true, err

	case "shortcuts":
		m, ok := raw.(map[string]any)
		if !ok {
			return "", false, fmt.Errorf("shortcuts must be an object")
		}
		clean := map[string]string{}
		for action, v := range m {
			if !validShortcutActions[action] {
				return "", false, fmt.Errorf("shortcuts.%s is not a remappable action", action)
			}
			s, ok := v.(string)
			if !ok || !isValidShortcutCombo(s) {
				return "", false, fmt.Errorf("shortcuts.%s is not a valid key combo", action)
			}
			clean[action] = s
		}
		b, err := json.Marshal(clean)
		return string(b), true, err

	case "keymap":
		m, err := requireExactObject(raw, "keymap", []string{"preset", "bindings"})
		if err != nil {
			return "", false, err
		}
		preset, ok := m["preset"].(string)
		if !ok || preset != "default" {
			return "", false, fmt.Errorf("keymap.preset must be default")
		}
		bindingsRaw, ok := m["bindings"].(map[string]any)
		if !ok {
			return "", false, fmt.Errorf("keymap.bindings must be an object")
		}
		bindings := map[string]*string{}
		for cmd, v := range bindingsRaw {
			if !validKeymapCommands[cmd] {
				return "", false, fmt.Errorf("keymap.bindings.%s is not a remappable command", cmd)
			}
			if v == nil {
				bindings[cmd] = nil
				continue
			}
			s, ok := v.(string)
			if !ok || !isValidKeymapBinding(s) {
				return "", false, fmt.Errorf("keymap.bindings.%s is not a valid key combo", cmd)
			}
			cp := s
			bindings[cmd] = &cp
		}
		b, err := json.Marshal(storage.KeymapPreferences{Preset: "default", Bindings: bindings})
		return string(b), true, err

	case "tools":
		parsed, err := parseToolPreferencesStrict(raw)
		if err != nil {
			return "", false, err
		}
		out, err := json.Marshal(parsed)
		return string(out), true, err
	}

	return "", false, fmt.Errorf("unsupported setting %s", key)
}

func parseTerminalPreferences(raw any) (storage.TerminalPreferences, error) {
	var tp storage.TerminalPreferences
	m, err := requireExactObject(raw, "terminal", []string{
		"font_family", "font_size", "line_height", "cursor_style",
		"cursor_blink", "scrollback_lines", "shell", "start_directory",
	})
	if err != nil {
		return tp, err
	}
	var fontOK, sizeOK, heightOK, cursorOK, blinkOK, scrollOK, shellOK, dirOK bool
	tp.FontFamily, fontOK = m["font_family"].(string)
	tp.FontSize, sizeOK = asInt(m["font_size"])
	tp.LineHeight, heightOK = asFloat(m["line_height"])
	tp.CursorStyle, cursorOK = m["cursor_style"].(string)
	tp.CursorBlink, blinkOK = m["cursor_blink"].(bool)
	tp.ScrollbackLines, scrollOK = asInt(m["scrollback_lines"])
	tp.Shell, shellOK = m["shell"].(string)
	tp.StartDirectory, dirOK = m["start_directory"].(string)
	if !fontOK || !validTerminalFonts[tp.FontFamily] ||
		!sizeOK || tp.FontSize < 10 || tp.FontSize > 22 ||
		!heightOK || tp.LineHeight < 1.0 || tp.LineHeight > 1.6 ||
		!cursorOK || !validTerminalCursors[tp.CursorStyle] ||
		!blinkOK || !scrollOK || !validTerminalScrollbacks[tp.ScrollbackLines] ||
		!shellOK || len(tp.Shell) > 4096 ||
		!dirOK || !validTerminalStartDirs[tp.StartDirectory] {
		return storage.TerminalPreferences{}, fmt.Errorf("terminal preferences invalid")
	}
	tp.Shell = strings.TrimSpace(tp.Shell)
	return tp, nil
}

func parseToolPreferencesStrict(raw any) (storage.ToolPreferences, error) {
	top, err := requireExactObject(raw, "tools", []string{"files", "diffs", "history", "side_chat", "browser", "terminal"})
	if err != nil {
		return storage.ToolPreferences{}, err
	}
	files, err := requireExactObject(top["files"], "tools.files", []string{
		"compact_folders", "show_hidden_files", "show_ignored_files",
		"reveal_active_file", "open_on", "word_wrap",
	})
	if err != nil {
		return storage.ToolPreferences{}, err
	}
	diffs, err := requireExactObject(top["diffs"], "tools.diffs", []string{"layout", "word_wrap", "default_scope"})
	if err != nil {
		return storage.ToolPreferences{}, err
	}
	history, err := requireExactObject(top["history"], "tools.history", []string{
		"show_graph", "default_ref", "date_format", "single_click_preview",
	})
	if err != nil {
		return storage.ToolPreferences{}, err
	}
	sideChat, err := requireExactObject(top["side_chat"], "tools.side_chat", []string{"open_after_create", "confirm_before_close"})
	if err != nil {
		return storage.ToolPreferences{}, err
	}
	browser, err := requireExactObject(top["browser"], "tools.browser", []string{"home_page", "restore_last_page", "external_links"})
	if err != nil {
		return storage.ToolPreferences{}, err
	}
	term, err := requireExactObject(top["terminal"], "tools.terminal", []string{
		"option_as_meta", "copy_on_selection", "bell", "shell_integration",
	})
	if err != nil {
		return storage.ToolPreferences{}, err
	}

	reqBool := func(m map[string]any, field, key string) (bool, error) {
		v, ok := m[key].(bool)
		if !ok {
			return false, fmt.Errorf("%s.%s must be a boolean", field, key)
		}
		return v, nil
	}
	reqEnum := func(m map[string]any, field, key string, allowed ...string) (string, error) {
		v, ok := m[key].(string)
		if !ok {
			return "", fmt.Errorf("%s.%s must be a string", field, key)
		}
		for _, a := range allowed {
			if v == a {
				return v, nil
			}
		}
		return "", fmt.Errorf("%s.%s must be one of: %s", field, key, strings.Join(allowed, ", "))
	}

	var out storage.ToolPreferences
	if out.Files.CompactFolders, err = reqBool(files, "tools.files", "compact_folders"); err != nil {
		return out, err
	}
	if out.Files.ShowHiddenFiles, err = reqBool(files, "tools.files", "show_hidden_files"); err != nil {
		return out, err
	}
	if out.Files.ShowIgnoredFiles, err = reqBool(files, "tools.files", "show_ignored_files"); err != nil {
		return out, err
	}
	if out.Files.RevealActiveFile, err = reqBool(files, "tools.files", "reveal_active_file"); err != nil {
		return out, err
	}
	if out.Files.OpenOn, err = reqEnum(files, "tools.files", "open_on", "single-click", "double-click"); err != nil {
		return out, err
	}
	if out.Files.WordWrap, err = reqBool(files, "tools.files", "word_wrap"); err != nil {
		return out, err
	}

	if out.Diffs.Layout, err = reqEnum(diffs, "tools.diffs", "layout", "split", "stacked"); err != nil {
		return out, err
	}
	if out.Diffs.WordWrap, err = reqBool(diffs, "tools.diffs", "word_wrap"); err != nil {
		return out, err
	}
	if out.Diffs.DefaultScope, err = reqEnum(diffs, "tools.diffs", "default_scope", "all", "last-turn"); err != nil {
		return out, err
	}

	if out.History.ShowGraph, err = reqBool(history, "tools.history", "show_graph"); err != nil {
		return out, err
	}
	if out.History.DefaultRef, err = reqEnum(history, "tools.history", "default_ref", "current", "all"); err != nil {
		return out, err
	}
	if out.History.DateFormat, err = reqEnum(history, "tools.history", "date_format", "relative", "absolute"); err != nil {
		return out, err
	}
	if out.History.SingleClickPreview, err = reqBool(history, "tools.history", "single_click_preview"); err != nil {
		return out, err
	}

	if out.SideChat.OpenAfterCreate, err = reqBool(sideChat, "tools.side_chat", "open_after_create"); err != nil {
		return out, err
	}
	if out.SideChat.ConfirmBeforeClose, err = reqBool(sideChat, "tools.side_chat", "confirm_before_close"); err != nil {
		return out, err
	}

	homePage, ok := browser["home_page"].(string)
	if !ok || len(homePage) > 4096 {
		return out, fmt.Errorf("tools.browser.home_page must be a string <= 4096 chars")
	}
	out.Browser.HomePage = homePage
	if out.Browser.RestoreLastPage, err = reqBool(browser, "tools.browser", "restore_last_page"); err != nil {
		return out, err
	}
	if out.Browser.ExternalLinks, err = reqEnum(browser, "tools.browser", "external_links", "gian", "system"); err != nil {
		return out, err
	}

	if out.Terminal.OptionAsMeta, err = reqBool(term, "tools.terminal", "option_as_meta"); err != nil {
		return out, err
	}
	if out.Terminal.CopyOnSelection, err = reqBool(term, "tools.terminal", "copy_on_selection"); err != nil {
		return out, err
	}
	if out.Terminal.Bell, err = reqBool(term, "tools.terminal", "bell"); err != nil {
		return out, err
	}
	if out.Terminal.ShellIntegration, err = reqBool(term, "tools.terminal", "shell_integration"); err != nil {
		return out, err
	}
	return out, nil
}

func requireExactObject(raw any, field string, required []string) (map[string]any, error) {
	m, ok := raw.(map[string]any)
	if !ok || m == nil {
		return nil, fmt.Errorf("%s must be an object", field)
	}
	allowed := make(map[string]bool, len(required))
	for _, k := range required {
		allowed[k] = true
	}
	for k := range m {
		if !allowed[k] {
			return nil, fmt.Errorf("%s.%s is not allowed", field, k)
		}
	}
	for _, k := range required {
		if _, exists := m[k]; !exists {
			return nil, fmt.Errorf("%s.%s is required", field, k)
		}
	}
	return m, nil
}

func isValidShortcutCombo(v string) bool {
	if v == "" || len(v) > 64 {
		return false
	}
	parts := strings.Split(v, "+")
	if len(parts) < 1 || len(parts) > 4 {
		return false
	}
	key := parts[len(parts)-1]
	if shortcutModifiers[key] || !shortcutKeyRe.MatchString(key) {
		return false
	}
	seen := map[string]bool{}
	for _, mod := range parts[:len(parts)-1] {
		if !shortcutModifiers[mod] || seen[mod] {
			return false
		}
		seen[mod] = true
	}
	return true
}

func isValidKeymapBinding(v string) bool {
	if v == "" || len(v) > 96 {
		return false
	}
	parts := strings.Split(strings.ToLower(v), "+")
	if len(parts) == 0 {
		return false
	}
	key := parts[len(parts)-1]
	if keymapModifiers[key] {
		return false
	}
	seen := map[string]bool{}
	for _, mod := range parts[:len(parts)-1] {
		if !keymapModifiers[mod] || seen[mod] {
			return false
		}
		seen[mod] = true
	}
	return keymapNamedKeys[key] || keymapFKeyRe.MatchString(key) || keymapSingleRe.MatchString(key)
}

// IsAvailableTerminalShell reports whether shellPath is an available login shell on this host.
func IsAvailableTerminalShell(shellPath string) bool {
	if shellPath == "" || !strings.HasPrefix(shellPath, "/") || strings.ContainsAny(shellPath, "\x00\r\n") {
		return false
	}
	candidates := AvailableTerminalShells()
	for _, c := range candidates {
		if c == shellPath {
			return true
		}
	}
	return false
}

// AvailableTerminalShells enumerates valid executable login shells on the host.
func AvailableTerminalShells() []string {
	seen := map[string]bool{}
	out := []string{}
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" || !strings.HasPrefix(p, "/") || seen[p] {
			return
		}
		info, err := os.Stat(p)
		if err != nil || info.IsDir() || info.Mode()&0o111 == 0 {
			return
		}
		seen[p] = true
		out = append(out, p)
	}

	if envShell := os.Getenv("SHELL"); envShell != "" {
		add(envShell)
	}
	if raw, err := os.ReadFile("/etc/shells"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			line = strings.TrimSpace(line)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			add(line)
		}
	}
	for _, fallback := range []string{"/bin/zsh", "/bin/bash", "/bin/sh", "/opt/homebrew/bin/fish", "/usr/local/bin/fish"} {
		add(fallback)
	}
	return out
}

// chatFontDefaultAdoptedKey marks that the change of the default was made
// (v0.8.5). The TypeScript Host uses the same key.
const chatFontDefaultAdoptedKey = "chat_font_default_15_adopted"

// AdoptChatFontDefault moves the chat text size that was the default up to
// 0.8.4 to today's, once. Installs have it written out, so it cannot be told
// apart from a choice; a size chosen afterwards is never touched again. The
// Host calls it at every start.
func AdoptChatFontDefault(ctx context.Context, db *DB) error {
	return db.withWriteTx(ctx, func(tx *sql.Tx) error {
		var done int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM config WHERE key = ?`, chatFontDefaultAdoptedKey).Scan(&done); err != nil || done > 0 {
			return err
		}
		var stored string
		err := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = 'chat_font_size'`).Scan(&stored)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if size, bad := strconv.ParseFloat(stored, 64); bad == nil && size == storage.PreviousDefaultChatFontSize {
			if _, err := tx.ExecContext(ctx, `UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = 'chat_font_size'`,
				strconv.Itoa(storage.DefaultChatFontSize)); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO config (key, value, updated_at) VALUES (?, '1', datetime('now'))`, chatFontDefaultAdoptedKey)
		return err
	})
}

func isValidChatFontSize(f float64) bool {
	if math.IsNaN(f) || math.IsInf(f, 0) || f < 12 || f > 20 {
		return false
	}
	doubled := f * 2
	return math.Abs(doubled-math.Round(doubled)) < 1e-9
}

func asFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return 0, false
		}
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}

func asInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || math.Trunc(n) != n {
			return 0, false
		}
		return int(n), true
	case json.Number:
		i, err := n.Int64()
		if err != nil {
			return 0, false
		}
		return int(i), true
	default:
		return 0, false
	}
}

// IsAppearanceSettingKey reports whether a PATCH key changes how the app looks.
func IsAppearanceSettingKey(key string) bool {
	switch key {
	case "appearance_mode", "sidebar_translucency", "frame_opacity", "window_gradient",
		"theme", "accent", "system_light_theme":
		return true
	}
	return isThemeSettingKey(key)
}

func isThemeSettingKey(key string) bool {
	switch key {
	case "app_theme", "saved_themes", "theme_shown", "theme_note", "skin_light", "skin_dark", "custom_theme", "rail_scrims":
		return true
	}
	return false
}

// validSkinRow reports whether skin_light or skin_dark may hold id. A skin that
// was removed counts, in its mode: it reads as Default.
func validSkinRow(id, mode string, hasCustom bool) bool {
	if removed, ok := storage.RemovedSkinMode(id); ok {
		return removed == mode
	}
	if mode == "light" {
		return storage.IsValidLightSkinSetting(id, hasCustom)
	}
	return storage.IsValidDarkSkinSetting(id, hasCustom)
}

// parseThemeSetting reads one key of a patch into patch; false when the key is
// not about the theme.
func parseThemeSetting(patch *storage.ThemePatch, key string, raw any) (bool, error) {
	text, isText := raw.(string)
	switch key {
	case "app_theme":
		if !isText || len(text) > 80 {
			return true, fmt.Errorf("app_theme must be a theme id")
		}
		patch.Theme = &text
	case "theme_shown":
		if text != "light" && text != "dark" {
			return true, fmt.Errorf("theme_shown must be one of: light, dark")
		}
		patch.Shown = text
	case "theme_note":
		if raw != nil {
			return true, fmt.Errorf("theme_note can only be closed (null)")
		}
		patch.CloseNote = true
	case "saved_themes":
		saved, err := storage.ParseSavedThemesPatch(raw)
		if err != nil {
			return true, err
		}
		patch.Saved = saved
	case "skin_light":
		if !isText || !validSkinRow(text, "light", true) {
			return true, fmt.Errorf("skin_light must be a valid light skin id")
		}
		patch.SkinLight = &text
	case "skin_dark":
		if !isText || !validSkinRow(text, "dark", true) {
			return true, fmt.Errorf("skin_dark must be a valid dark skin id")
		}
		patch.SkinDark = &text
	case "custom_theme":
		if raw == nil {
			patch.ClearCustom = true
			return true, nil
		}
		custom, err := storage.ParseCustomTheme(raw)
		if err != nil {
			return true, err
		}
		patch.Custom = &custom
	case "rail_scrims":
		patch.SetRailScrims = true
		if raw == nil {
			return true, nil
		}
		picks, err := storage.ParseRailScrims(raw)
		if err != nil {
			return true, err
		}
		patch.RailScrims = picks
	default:
		return false, nil
	}
	return true, nil
}

func setThemeConfig(cfg *storage.SystemConfig, theme storage.ThemeState) {
	cfg.AppTheme, cfg.SkinLight, cfg.SkinDark = theme.Theme, theme.SkinLight, theme.SkinDark
	cfg.CustomTheme, cfg.RailScrims = theme.Custom, theme.RailScrims
	cfg.SavedThemes, cfg.ThemeNote = theme.Saved, theme.Note
}

func themeStateOf(cfg storage.SystemConfig) storage.ThemeState {
	return storage.ThemeState{
		Theme: cfg.AppTheme, SkinLight: cfg.SkinLight, SkinDark: cfg.SkinDark,
		Custom: cfg.CustomTheme, RailScrims: cfg.RailScrims, Saved: cfg.SavedThemes, Note: cfg.ThemeNote,
	}
}

// themeRows writes every row of the theme, so the next read finds what this
// one did, whatever was stored before.
func themeRows(theme storage.ThemeState, validated map[string]string, deleted map[string]bool) error {
	saved, err := storage.EncodeSavedThemes(theme.Saved)
	if err != nil {
		return err
	}
	rows := map[string]string{
		"app_theme": theme.Theme, "skin_light": theme.SkinLight, "skin_dark": theme.SkinDark,
		"saved_themes": saved, "custom_theme": "", "rail_scrims": "", "theme_note": "",
	}
	if theme.Custom != nil {
		if rows["custom_theme"], err = storage.EncodeCustomTheme(*theme.Custom); err != nil {
			return err
		}
	}
	for key, value := range map[string]any{"rail_scrims": theme.RailScrims, "theme_note": theme.Note} {
		raw, err := json.Marshal(value)
		if err != nil {
			return err
		}
		if string(raw) != "null" && string(raw) != "{}" {
			rows[key] = string(raw)
		}
	}
	for key, value := range rows {
		if value == "" {
			deleted[key] = true
		} else {
			validated[key] = value
		}
	}
	return nil
}

// applyAppearancePatchToValidated translates legacy appearance writes (theme,
// accent, system_light_theme, frame_opacity) into the canonical v0.8.2 keys per
// skins/settings-ux.md Section 6.6 while letting explicit new keys take precedence.
// Gradient skins never overwrite or clear stored sidebar_translucency / frame_opacity.
// v0.8.4: the theme itself is storage.ThemeState.Apply; skins that follow from a
// legacy key go there as what an older client wrote.
func applyAppearancePatchToValidated(cur storage.SystemConfig, themePatch storage.ThemePatch, validated map[string]string, deleted map[string]bool) error {
	mode := cur.AppearanceMode
	if !storage.IsValidAppearanceMode(mode) {
		mode = storage.DefaultAppearanceMode
	}
	skinLight, skinDark := cur.SkinLight, cur.SkinDark
	var sidebarTrans *string
	if cur.SidebarTranslucency != nil && storage.IsValidSidebarTranslucency(*cur.SidebarTranslucency) {
		cp := *cur.SidebarTranslucency
		sidebarTrans = &cp
	}
	var frameOpacity *int
	if cur.FrameOpacity != nil && *cur.FrameOpacity >= storage.FrameOpacityMin && *cur.FrameOpacity <= storage.FrameOpacityMax {
		cp := *cur.FrameOpacity
		frameOpacity = &cp
	}

	_, hasNewMode := validated["appearance_mode"]
	hasNewLight, hasNewDark := themePatch.SkinLight != nil, themePatch.SkinDark != nil
	newSidebarTrans, hasNewSidebarTrans := validated["sidebar_translucency"]
	delSidebarTrans := deleted["sidebar_translucency"]
	oldTheme, hasOldTheme := validated["theme"]
	oldAccent, hasOldAccent := validated["accent"]
	oldSysLight, hasOldSysLight := validated["system_light_theme"]
	opacityStr, hasOpacity := validated["frame_opacity"]
	delOpacity := deleted["frame_opacity"]

	// Determine effective light base when legacy keys are written.
	lightBase := cur.SystemLightTheme
	if hasOldSysLight {
		lightBase = oldSysLight
	}
	if hasOldTheme && (oldTheme == "light" || oldTheme == "warm") {
		lightBase = oldTheme
	}
	baseLightSkin := storage.DefaultLightSkin
	if lightBase == "light" {
		baseLightSkin = "porcelain"
	}

	if hasOldTheme && !hasNewMode {
		switch oldTheme {
		case "light", "warm":
			mode = "light"
		case "dark":
			mode = "dark"
		case "system":
			mode = "system"
		}
		if !hasNewLight && !hasOldAccent {
			if oldTheme == "light" {
				if spec, ok := storage.LookupSkin(skinLight); ok && spec.Warm {
					skinLight = "porcelain"
				}
			} else if oldTheme == "warm" {
				if spec, ok := storage.LookupSkin(skinLight); ok && !spec.Warm {
					skinLight = storage.DefaultLightSkin
				}
			}
		}
	}

	if hasOldSysLight && !hasNewLight && !hasOldAccent {
		if oldSysLight == "light" {
			if spec, ok := storage.LookupSkin(skinLight); ok && spec.Warm {
				skinLight = "porcelain"
			}
		} else if oldSysLight == "warm" {
			if spec, ok := storage.LookupSkin(skinLight); ok && !spec.Warm {
				skinLight = storage.DefaultLightSkin
			}
		}
	}

	if hasOldAccent {
		mappedLight, mappedDark := storage.MapLegacyAccentToSkins(oldAccent, baseLightSkin)
		if !hasNewLight {
			skinLight = mappedLight
		}
		if !hasNewDark {
			skinDark = mappedDark
		}
	}

	// Explicit v0.8.2 mode and skin keys always take precedence.
	if hasNewMode {
		mode = validated["appearance_mode"]
	}
	if !hasNewLight && !hasNewDark && (skinLight != cur.SkinLight || skinDark != cur.SkinDark || hasOldAccent) {
		themePatch.Legacy = true
		if skinLight != cur.SkinLight || hasOldAccent {
			themePatch.SkinLight = &skinLight
		}
		if skinDark != cur.SkinDark || hasOldAccent {
			themePatch.SkinDark = &skinDark
		}
	}
	theme, err := themeStateOf(cur).Apply(themePatch, mode, time.Now().UnixMilli())
	if err != nil {
		return err
	}
	if err := themeRows(theme, validated, deleted); err != nil {
		return err
	}
	validated["theme_rev"] = strconv.Itoa(cur.ThemeRev + 1)

	// Apply translucency and opacity updates (Q22-Q25 / settings-ux.md §4.2, §6.4, §6.6).
	if delSidebarTrans {
		sidebarTrans = nil
	} else if hasNewSidebarTrans {
		cp := newSidebarTrans
		sidebarTrans = &cp
	}

	if delOpacity {
		frameOpacity = nil
	} else if hasOpacity {
		if n, err := strconv.Atoi(opacityStr); err == nil {
			if !hasNewSidebarTrans && !delSidebarTrans {
				if n >= storage.FrameOpacityMax {
					off := storage.SidebarTranslucencyOff
					sidebarTrans = &off
					frameOpacity = nil
				} else {
					on := storage.SidebarTranslucencyOn
					sidebarTrans = &on
					cp := n
					frameOpacity = &cp
				}
			} else {
				cp := n
				frameOpacity = &cp
			}
		}
	}

	// Persist canonical v0.8.2 keys; omit/delete optional translucency/opacity keys when absent.
	validated["appearance_mode"] = mode

	if sidebarTrans != nil {
		validated["sidebar_translucency"] = *sidebarTrans
		delete(deleted, "sidebar_translucency")
	} else {
		delete(validated, "sidebar_translucency")
		deleted["sidebar_translucency"] = true
	}

	if frameOpacity != nil {
		validated["frame_opacity"] = strconv.Itoa(*frameOpacity)
		delete(deleted, "frame_opacity")
	} else {
		delete(validated, "frame_opacity")
		deleted["frame_opacity"] = true
	}

	derivedTheme, derivedAccent, derivedSysLight :=
		storage.DeriveDeprecatedAppearance(mode, theme.SkinLight, theme.SkinDark)
	validated["theme"] = derivedTheme
	validated["accent"] = derivedAccent
	validated["system_light_theme"] = derivedSysLight
	return nil
}
