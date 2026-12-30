package slackbridge

import (
	"encoding/json"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxSlackManifestNameRunes = 35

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

// ManifestFeatures configures Slack App features.
// Newly generated manifests default to traditional Apps mode by omitting
// features.agent_view and features.assistant_view (as Slack requires for
// standard Apps mode) and enabling the Messages tab under app_home.
type ManifestFeatures struct {
	AppHome ManifestAppHome `json:"app_home"`
	BotUser ManifestBotUser `json:"bot_user"`
}

type ManifestAppHome struct {
	HomeTabEnabled             bool `json:"home_tab_enabled"`
	MessagesTabEnabled         bool `json:"messages_tab_enabled"`
	MessagesTabReadOnlyEnabled bool `json:"messages_tab_read_only_enabled"`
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
// Newly generated manifests default to Apps mode (features.agent_view and
// features.assistant_view omitted) and sanitize both display_information.name
// and features.bot_user.display_name to avoid Slack invalid_manifest rejections.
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
			BotUser: ManifestBotUser{
				DisplayName:  asciiBotName,
				AlwaysOnline: true,
			},
		},
		OAuthConfig: ManifestOAuthConfig{
			Scopes: ManifestScopes{
				Bot: []string{
					"app_mentions:read",
					"channels:history",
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
			},
		},
		Settings: ManifestSettings{
			EventSubscriptions: ManifestEventSubscriptions{
				BotEvents: []string{
					"app_mention",
					"channel_rename", "group_rename",
					"channel_archive", "group_archive",
					"channel_unarchive", "group_unarchive",
					"member_left_channel",
					"member_joined_channel",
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
			BotUser: ManifestBotUser{
				DisplayName:  "gian-bridge",
				AlwaysOnline: true,
			},
		},
		OAuthConfig: ManifestOAuthConfig{
			Scopes: ManifestScopes{
				Bot: []string{
					"app_mentions:read",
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
					"channels:write",
					"groups:write",
					"groups:read",
					"files:write",
					"chat:write",
					"reactions:write",
				},
			},
		},
		Settings: ManifestSettings{
			EventSubscriptions: ManifestEventSubscriptions{
				BotEvents: []string{
					"app_mention",
					"channel_rename", "group_rename",
					"channel_archive", "group_archive",
					"channel_unarchive", "group_unarchive",
					"member_left_channel",
					"member_joined_channel",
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

// sanitizeManifestAppName sanitizes display_information.name for Slack manifests:
// '&' becomes 'and', characters Slack rejects are removed or replaced with spaces,
// whitespace is collapsed, length is clamped to Slack's 35-character limit, and a
// deterministic fallback is used when the sanitized name is empty.
func sanitizeManifestAppName(displayName, handle, botID string) string {
	if name := sanitizeManifestDisplayName(displayName); name != "" {
		return name
	}
	if name := sanitizeManifestDisplayName(handle); name != "" {
		return name
	}
	if id := shortASCIIID(botID); id != "" {
		return clampRunes("Gian "+id, maxSlackManifestNameRunes)
	}
	return "Gian Bot"
}

// deriveSafeASCIIBotDisplayName generates a Slack-safe ASCII bot_user.display_name:
// '&' becomes 'and', rejected characters are removed/replaced, whitespace is collapsed,
// length is clamped to 35 characters, and non-ASCII or empty names fall back
// deterministically to the ASCII handle, whole ASCII words, or "gian-bot-<shortId>".
func deriveSafeASCIIBotDisplayName(displayName, handle, botID string) string {
	if !hasNonASCIILetter(displayName) {
		if name := sanitizeManifestASCIIName(displayName); name != "" {
			return name
		}
	}
	if !hasNonASCIILetter(handle) {
		if name := sanitizeManifestASCIIName(handle); name != "" {
			return name
		}
	}
	if slug := toASCIIHandle(replaceManifestAmpersand(handle)); slug != "" {
		return clampRunes(slug, maxSlackManifestNameRunes)
	}
	if words := extractWholeASCIIWords(displayName); words != "" {
		return words
	}
	if id := shortASCIIID(botID); id != "" {
		return clampRunes("gian-bot-"+id, maxSlackManifestNameRunes)
	}
	return "gian-bot"
}

func replaceManifestAmpersand(s string) string {
	if !strings.ContainsRune(s, '&') {
		return s
	}
	return strings.ReplaceAll(s, "&", " and ")
}

func sanitizeManifestDisplayName(raw string) string {
	raw = replaceManifestAmpersand(raw)
	var sb strings.Builder
	for _, r := range raw {
		switch {
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			sb.WriteRune(r)
		case r == '-' || r == '_' || r == '.':
			sb.WriteRune(r)
		case isDroppedManifestQuote(r):
			// Drop quotes without splitting words (e.g. "Owner's Bot" -> "Owners Bot").
		default:
			sb.WriteByte(' ')
		}
	}
	return finalizeManifestName(sb.String(), false)
}

func sanitizeManifestASCIIName(raw string) string {
	raw = replaceManifestAmpersand(raw)
	var sb strings.Builder
	for _, r := range raw {
		switch {
		case isASCIIAlphaNum(r) || r == '-' || r == '_' || r == '.':
			sb.WriteRune(r)
		case isDroppedManifestQuote(r):
			// Drop quotes without splitting words.
		default:
			sb.WriteByte(' ')
		}
	}
	return finalizeManifestName(sb.String(), true)
}

func extractWholeASCIIWords(raw string) string {
	raw = replaceManifestAmpersand(raw)
	tokens := strings.FieldsFunc(raw, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '-' && r != '_' && r != '.' && !isDroppedManifestQuote(r)
	})
	var kept []string
	for _, tok := range tokens {
		if hasNonASCIILetter(tok) {
			continue
		}
		if clean := sanitizeManifestASCIIName(tok); clean != "" {
			kept = append(kept, clean)
		}
	}
	if len(kept) == 0 {
		return ""
	}
	return finalizeManifestName(strings.Join(kept, " "), true)
}

func finalizeManifestName(s string, asciiOnly bool) string {
	s = strings.Join(strings.Fields(s), " ")
	s = strings.Trim(s, "-_. ")
	s = strings.Join(strings.Fields(s), " ")
	s = clampRunes(s, maxSlackManifestNameRunes)
	s = strings.TrimRight(s, "-_. ")
	if !hasManifestAlnum(s, asciiOnly) {
		return ""
	}
	return s
}

func isDroppedManifestQuote(r rune) bool {
	return r == '\'' || r == '"' || r == '`' || r == '\u2018' || r == '\u2019' || r == '\u201c' || r == '\u201d'
}

func isASCIIAlphaNum(r rune) bool {
	return (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
}

func hasNonASCIILetter(s string) bool {
	for _, r := range s {
		if r > 0x7F && unicode.IsLetter(r) {
			return true
		}
	}
	return false
}

func hasManifestAlnum(s string, asciiOnly bool) bool {
	for _, r := range s {
		if asciiOnly {
			if isASCIIAlphaNum(r) {
				return true
			}
		} else if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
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
		if sb.Len() >= maxSlackManifestNameRunes {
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
