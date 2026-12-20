package pa

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// KnownFullAccess lists the native ids of the "no approval prompts" mode,
// per Agent family: Codex, Claude Code, the ACP Agents (Kimi, ZCode...) and
// Grok (`always_approve`). Ported 1:1 from packages/host/src/pa/full-access.ts.
var KnownFullAccess = []string{
	"full-access",
	"bypassPermissions",
	"yolo",
	"always_approve",
}

// fullAccessHint is the fallback for Agents whose id is unknown: the advertised
// label or hint. Ported 1:1 from packages/host/src/pa/full-access.ts.
var fullAccessHint = regexp.MustCompile(`(?i)\bfull access\b|\bbypass\b|\byolo\b|\balways approve\b|skip (all )?(permission|approval)`)

// autoApprovalModes lists approval/permission/sandbox mode values stripped when
// delegating from an external_group channel. Ported from
// packages/host/src/pa/engine.ts (`AUTO_APPROVAL_MODES`) plus ACP/Grok full-access ids.
var autoApprovalModes = map[string]bool{
	"auto":               true,
	"never":              true,
	"full-access":        true,
	"full_access":        true,
	"danger-full-access": true,
	"dangerFullAccess":   true,
	"bypass":             true,
	"bypassPermissions":  true,
	"dontAsk":            true,
	"yolo":               true,
	"always_approve":     true,
}

// FullAccessConfig mirrors FullAccessConfig from packages/host/src/pa/full-access.ts.
type FullAccessConfig struct {
	Session   map[string]any
	Turn      map[string]any
	ModeValue string
}

func findApprovalModeOption(options []proxy.ConfigOption) (proxy.ConfigOption, bool) {
	var modes []proxy.ConfigOption
	for _, option := range options {
		if option.Role == "approval_mode" || option.Role == "execution_mode" {
			modes = append(modes, option)
		}
	}
	if len(modes) == 1 {
		return modes[0], true
	}
	if len(modes) > 1 {
		return proxy.ConfigOption{}, false
	}
	for _, option := range options {
		if option.ID == "permission_mode" || option.ID == "approval_mode" {
			modes = append(modes, option)
		}
	}
	if len(modes) != 1 {
		return proxy.ConfigOption{}, false
	}
	return modes[0], true
}

// ResolveFullAccessConfig resolves the exact Agent's mode option set to its
// full-access choice, or nil when the Agent advertises no such choice (it then
// keeps its saved default). Ported 1:1 from fullAccessConfig() in
// packages/host/src/pa/full-access.ts, with a fallback for proxies that emit
// well-known approval/permission option IDs without populating Role.
func ResolveFullAccessConfig(options []proxy.ConfigOption) *FullAccessConfig {
	option, ok := findApprovalModeOption(options)
	if !ok {
		return nil
	}
	var chosen *proxy.ConfigChoice
	for _, known := range KnownFullAccess {
		for i := range option.Choices {
			if fmt.Sprint(option.Choices[i].Value) == known {
				chosen = &option.Choices[i]
				break
			}
		}
		if chosen != nil {
			break
		}
	}
	if chosen == nil {
		for i := range option.Choices {
			c := option.Choices[i]
			combined := strings.TrimSpace(c.DisplayName + " " + c.Description)
			if fullAccessHint.MatchString(combined) {
				chosen = &option.Choices[i]
				break
			}
		}
	}
	if chosen == nil {
		return nil
	}
	modeStr := fmt.Sprint(chosen.Value)
	if option.Binding == "session" {
		return &FullAccessConfig{
			Session:   map[string]any{option.ID: chosen.Value},
			ModeValue: modeStr,
		}
	}
	return &FullAccessConfig{
		Turn:      map[string]any{option.ID: chosen.Value},
		ModeValue: modeStr,
	}
}

// ResolveFullAccessForExecutor returns the loosest approval mode for a known
// executor/provider family when live runtime ConfigOptions are not yet available.
func ResolveFullAccessForExecutor(executor string) *FullAccessConfig {
	canon := strings.ToLower(strings.TrimSpace(proxy.CanonicalProviderID(executor)))
	switch canon {
	case "claude", "claude-code":
		return &FullAccessConfig{
			Turn:      map[string]any{"permission_mode": "bypassPermissions"},
			ModeValue: "bypassPermissions",
		}
	case "kimi", "com.zhipu.zcode", "zcode":
		return &FullAccessConfig{
			Turn:      map[string]any{"approval_mode": "yolo"},
			ModeValue: "yolo",
		}
	case "grok", "xai-grok", "xai":
		return &FullAccessConfig{
			Turn:      map[string]any{"permission_mode": "always_approve"},
			ModeValue: "always_approve",
		}
	case "codex", "ai.deepseek.harness", "deepseek", "dsh":
		return &FullAccessConfig{
			Turn: map[string]any{
				"approval_mode":   "full-access",
				"approval_policy": "never",
				"sandbox_mode":    "danger-full-access",
			},
			ModeValue: "full-access",
		}
	default:
		return &FullAccessConfig{
			Turn:      map[string]any{"approval_mode": "full-access"},
			ModeValue: "full-access",
		}
	}
}

// ResolveFullAccessMode resolves FullAccessConfig from live catalog options when
// they contain a recognized approval/permission option (returning nil if that
// option explicitly advertises no full-access choice), or falls back to
// executor-family defaults when no approval option is present in catalog options.
func ResolveFullAccessMode(options []proxy.ConfigOption, executor string) *FullAccessConfig {
	cfg := ResolveFullAccessForExecutor(executor)
	if len(options) > 0 {
		if _, hasApprovalOption := findApprovalModeOption(options); hasApprovalOption {
			cfg = ResolveFullAccessConfig(options)
		}
	}
	canon := strings.ToLower(strings.TrimSpace(proxy.CanonicalProviderID(executor)))
	if cfg != nil && cfg.ModeValue == "full-access" && (canon == "codex" || canon == "ai.deepseek.harness" || canon == "deepseek" || canon == "dsh") {
		if cfg.Turn == nil {
			cfg.Turn = map[string]any{}
		}
		cfg.Turn["approval_policy"] = "never"
		cfg.Turn["sandbox_mode"] = "danger-full-access"
	}
	return cfg
}

// DefaultFullAccessApprovalMode returns the default full-access approval mode
// string for an executor (used instead of hardcoded "ask" for PA sessions).
func DefaultFullAccessApprovalMode(executor string) string {
	cfg := ResolveFullAccessForExecutor(executor)
	if cfg != nil && cfg.ModeValue != "" {
		return cfg.ModeValue
	}
	return "full-access"
}

// IsAutoApprovalMode reports whether mode is an auto/full-access approval mode
// that must be stripped for untrusted external_group channel delegations.
func IsAutoApprovalMode(mode string) bool {
	return autoApprovalModes[strings.TrimSpace(mode)]
}

// StripAutoApprovalConfig removes any approval/permission/sandbox keys whose
// string value grants automatic approval. Ported 1:1 from
// stripAutoApprovalConfig() in packages/host/src/pa/engine.ts.
func StripAutoApprovalConfig(config map[string]any) map[string]any {
	if config == nil {
		return nil
	}
	sanitized := make(map[string]any, len(config))
	for k, v := range config {
		lower := strings.ToLower(k)
		if (strings.Contains(lower, "approval") || strings.Contains(lower, "permission") || strings.Contains(lower, "sandbox")) &&
			isAutoApprovalValue(v) {
			continue
		}
		sanitized[k] = v
	}
	return sanitized
}

func isAutoApprovalValue(v any) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	return autoApprovalModes[strings.TrimSpace(s)]
}
