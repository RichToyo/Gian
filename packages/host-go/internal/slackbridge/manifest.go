package slackbridge

import (
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// SlackAppManifest represents a Slack App Manifest JSON ready to paste into
// https://api.slack.com/apps ("Create New App" -> "From a manifest").
type SlackAppManifest struct {
	DisplayInformation ManifestDisplayInfo `json:"display_information"`
	Features           ManifestFeatures    `json:"features"`
	OAuthConfig        ManifestOAuthConfig `json:"oauth_config"`
	Settings           ManifestSettings    `json:"settings"`
}

type ManifestDisplayInfo struct {
	Name            string `json:"name"`
	Description     string `json:"description"`
	BackgroundColor string `json:"background_color"`
}

type ManifestFeatures struct {
	AppHome       ManifestAppHome       `json:"app_home"`
	AssistantView ManifestAssistantView `json:"assistant_view"`
	BotUser       ManifestBotUser       `json:"bot_user"`
}

type ManifestAppHome struct {
	HomeTabEnabled             bool `json:"home_tab_enabled"`
	MessagesTabEnabled         bool `json:"messages_tab_enabled"`
	MessagesTabReadOnlyEnabled bool `json:"messages_tab_read_only_enabled"`
}

type ManifestAssistantView struct {
	AssistantDescription string                   `json:"assistant_description"`
	SuggestedPrompts     []ManifestSuggestedEntry `json:"suggested_prompts"`
}

type ManifestSuggestedEntry struct {
	Title   string `json:"title"`
	Message string `json:"message"`
}

type ManifestBotUser struct {
	DisplayName  string `json:"display_name"`
	AlwaysOnline bool   `json:"always_online"`
}

type ManifestOAuthConfig struct {
	Scopes ManifestScopes `json:"scopes"`
}

type ManifestScopes struct {
	Bot  []string `json:"bot"`
	User []string `json:"user,omitempty"`
}

type ManifestSettings struct {
	EventSubscriptions   ManifestEventSubscriptions `json:"event_subscriptions"`
	Interactivity        ManifestInteractivity      `json:"interactivity"`
	OrgDeployEnabled     bool                       `json:"org_deploy_enabled"`
	SocketModeEnabled    bool                       `json:"socket_mode_enabled"`
	TokenRotationEnabled bool                       `json:"token_rotation_enabled"`
}

type ManifestEventSubscriptions struct {
	BotEvents []string `json:"bot_events"`
}

type ManifestInteractivity struct {
	IsEnabled bool `json:"is_enabled"`
}

// ManifestResponse is the JSON response for GET /api/slack-bridge/manifest/{botId}.
type ManifestResponse struct {
	BotID        string           `json:"botId"`
	BotName      string           `json:"botName"`
	BotHandle    string           `json:"botHandle"`
	Manifest     SlackAppManifest `json:"manifest"`
	ManifestJSON string           `json:"manifestJson"`
}

// GenerateBotManifest builds a ready-to-paste Slack App Manifest for a local Gian bot.
// It preserves the exact UTF-8 display name in display_information.name (clamped to
// Slack's 35-character limit) while deriving a clean ASCII bot_user.display_name handle
// so non-ASCII bot names never fail Slack manifest validation.
func GenerateBotManifest(bot LocalBotInfo) (ManifestResponse, error) {
	appDisplayName := sanitizeManifestAppName(bot.DisplayName, bot.Handle, bot.ID)
	asciiBotName := deriveSafeASCIIBotDisplayName(bot.DisplayName, bot.Handle, bot.ID)

	manifest := SlackAppManifest{
		DisplayInformation: ManifestDisplayInfo{
			Name:            appDisplayName,
			Description:     "Local Gian AI assistant bridged directly to Slack",
			BackgroundColor: "#1a1d21",
		},
		Features: ManifestFeatures{
			AppHome: ManifestAppHome{
				HomeTabEnabled:             false,
				MessagesTabEnabled:         true,
				MessagesTabReadOnlyEnabled: false,
			},
			AssistantView: ManifestAssistantView{
				AssistantDescription: "Personal AI assistant powered by local Gian Host",
				SuggestedPrompts: []ManifestSuggestedEntry{
					{
						Title:   "Quick status check",
						Message: "What are you currently working on?",
					},
				},
			},
			BotUser: ManifestBotUser{
				DisplayName:  asciiBotName,
				AlwaysOnline: true,
			},
		},
		OAuthConfig: ManifestOAuthConfig{
			Scopes: ManifestScopes{
				Bot: []string{
					"assistant:write",
					"channels:history",
					"channels:read",
					"chat:write",
					"chat:write.customize",
					"files:read",
					"files:write",
					"groups:history",
					"groups:read",
					"im:history",
					"im:read",
					"im:write",
					"reactions:read",
					"reactions:write",
					"users:read",
				},
			},
		},
		Settings: ManifestSettings{
			EventSubscriptions: ManifestEventSubscriptions{
				BotEvents: []string{
					"assistant_thread_context_changed",
					"assistant_thread_started",
					"message.channels",
					"message.groups",
					"message.im",
					"reaction_added",
					"reaction_removed",
				},
			},
			Interactivity: ManifestInteractivity{
				IsEnabled: false,
			},
			OrgDeployEnabled:     false,
			SocketModeEnabled:    true,
			TokenRotationEnabled: false,
		},
	}

	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return ManifestResponse{}, err
	}
	return ManifestResponse{
		BotID:        bot.ID,
		BotName:      appDisplayName,
		BotHandle:    asciiBotName,
		Manifest:     manifest,
		ManifestJSON: string(raw),
	}, nil
}

// GeneratePrimaryManifest builds a ready-to-paste Slack App Manifest for the optional
// shared/primary Slack App used to relay local-only channels and optionally post as the owner.
func GeneratePrimaryManifest() (ManifestResponse, error) {
	manifest := SlackAppManifest{
		DisplayInformation: ManifestDisplayInfo{
			Name:            "Gian Bridge",
			Description:     "Local Gian Host shared channel bridge for Slack",
			BackgroundColor: "#1a1d21",
		},
		Features: ManifestFeatures{
			AppHome: ManifestAppHome{
				HomeTabEnabled:             false,
				MessagesTabEnabled:         true,
				MessagesTabReadOnlyEnabled: false,
			},
			AssistantView: ManifestAssistantView{
				AssistantDescription: "Local Gian Host shared channel bridge",
				SuggestedPrompts: []ManifestSuggestedEntry{
					{
						Title:   "Bridge status",
						Message: "List active local channels bridged to Slack",
					},
				},
			},
			BotUser: ManifestBotUser{
				DisplayName:  "gian-bridge",
				AlwaysOnline: true,
			},
		},
		OAuthConfig: ManifestOAuthConfig{
			Scopes: ManifestScopes{
				Bot: []string{
					"channels:history",
					"channels:manage",
					"channels:read",
					"chat:write",
					"chat:write.customize",
					"files:read",
					"files:write",
					"groups:history",
					"groups:read",
					"groups:write",
					"im:history",
					"im:read",
					"im:write",
					"reactions:read",
					"reactions:write",
					"users:read",
				},
				User: []string{
					"chat:write",
					"reactions:write",
				},
			},
		},
		Settings: ManifestSettings{
			EventSubscriptions: ManifestEventSubscriptions{
				BotEvents: []string{
					"message.channels",
					"message.groups",
					"message.im",
					"reaction_added",
					"reaction_removed",
				},
			},
			Interactivity: ManifestInteractivity{
				IsEnabled: false,
			},
			OrgDeployEnabled:     false,
			SocketModeEnabled:    true,
			TokenRotationEnabled: false,
		},
	}

	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return ManifestResponse{}, err
	}
	return ManifestResponse{
		BotID:        "primary",
		BotName:      "Gian Bridge",
		BotHandle:    "gian-bridge",
		Manifest:     manifest,
		ManifestJSON: string(raw),
	}, nil
}

// sanitizeManifestAppName preserves exact UTF-8 display names while collapsing control
// whitespace and clamping to Slack's 35-character display_information.name limit.
func sanitizeManifestAppName(displayName, handle, botID string) string {
	name := strings.Join(strings.Fields(strings.TrimSpace(displayName)), " ")
	if name == "" {
		name = strings.TrimSpace(handle)
	}
	if name == "" {
		name = "Gian Bot"
		if id := shortASCIIID(botID); id != "" {
			name = "Gian " + id
		}
	}
	return clampRunes(name, 35)
}

// deriveSafeASCIIBotDisplayName generates a Slack-safe ASCII bot_user.display_name handle.
//   - If displayName is already clean printable ASCII with at least one letter/digit, keep it
//     (trimmed and clamped to 35 chars).
//   - Otherwise try handle if it yields a meaningful ASCII slug.
//   - Otherwise extract any ASCII alphanumeric tokens from displayName, or fall back to
//     "gian-bot-<shortId>" so pure non-ASCII names always produce a valid ASCII handle.
func deriveSafeASCIIBotDisplayName(displayName, handle, botID string) string {
	trimmedName := strings.Join(strings.Fields(strings.TrimSpace(displayName)), " ")
	if trimmedName != "" && isPureSafeASCIIName(trimmedName) {
		return clampRunes(trimmedName, 35)
	}
	if slug := toASCIIHandle(trimmedName); slug != "" {
		return clampRunes(slug, 35)
	}
	if slug := toASCIIHandle(handle); slug != "" {
		return clampRunes(slug, 35)
	}
	if id := shortASCIIID(botID); id != "" {
		return clampRunes("gian-bot-"+id, 35)
	}
	return "gian-bot"
}

func isPureSafeASCIIName(s string) bool {
	hasAlphaNum := false
	for _, r := range s {
		if r > 0x7F {
			return false
		}
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			hasAlphaNum = true
			continue
		}
		if r == ' ' || r == '-' || r == '_' || r == '.' {
			continue
		}
		return false
	}
	return hasAlphaNum
}

func toASCIIHandle(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	var sb strings.Builder
	lastDash := false
	for _, r := range raw {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			sb.WriteRune(r)
			lastDash = false
		case r == '-' || r == '_' || r == '.' || r == ' ' || r == '/':
			if sb.Len() > 0 && !lastDash {
				sb.WriteByte('-')
				lastDash = true
			}
		}
		if sb.Len() >= 35 {
			break
		}
	}
	return strings.Trim(sb.String(), "-")
}

func shortASCIIID(raw string) string {
	slug := toASCIIHandle(raw)
	if len(slug) > 12 {
		slug = strings.TrimRight(slug[:12], "-")
	}
	return slug
}

func clampRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	var sb strings.Builder
	count := 0
	for _, r := range s {
		if count >= maxRunes {
			break
		}
		sb.WriteRune(r)
		count++
	}
	return strings.TrimSpace(sb.String())
}
