package slackbridge

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

func assertAppsModeManifestJSON(t *testing.T, rawJSON string) {
	t.Helper()
	var parsed map[string]any
	if err := json.Unmarshal([]byte(rawJSON), &parsed); err != nil {
		t.Fatalf("manifestJson invalid JSON: %v", err)
	}
	features, ok := parsed["features"].(map[string]any)
	if !ok {
		t.Fatalf("manifest missing features object: %s", rawJSON)
	}
	if _, hasAgentView := features["agent_view"]; hasAgentView {
		t.Fatalf("Apps mode manifest must omit features.agent_view: %s", rawJSON)
	}
	if _, hasAssistantView := features["assistant_view"]; hasAssistantView {
		t.Fatalf("Apps mode manifest must omit features.assistant_view: %s", rawJSON)
	}
	appHome, ok := features["app_home"].(map[string]any)
	if !ok {
		t.Fatalf("manifest missing features.app_home: %s", rawJSON)
	}
	if enabled, _ := appHome["messages_tab_enabled"].(bool); !enabled {
		t.Fatalf("expected messages_tab_enabled=true, got %+v", appHome)
	}
	if readOnly, _ := appHome["messages_tab_read_only_enabled"].(bool); readOnly {
		t.Fatalf("expected messages_tab_read_only_enabled=false, got %+v", appHome)
	}
	for _, forbidden := range []string{"agent_view", "assistant_view", "assistant_", "assistant:", "agent_session"} {
		if strings.Contains(rawJSON, forbidden) {
			t.Fatalf("Apps mode manifest must not contain %q: %s", forbidden, rawJSON)
		}
	}
}

func TestGenerateBotManifestASCIIAndNonASCII(t *testing.T) {
	// 1. Pure ASCII bot name stays clean in both display_information.name and bot_user.display_name.
	asciiResp, err := GenerateBotManifest(LocalBotInfo{
		ID:          "bot-ops-1",
		MemberID:    "bot_bot-ops-1",
		Handle:      "ops-helper",
		DisplayName: "Gian Ops Helper",
	})
	if err != nil {
		t.Fatalf("GenerateBotManifest ascii: %v", err)
	}
	if asciiResp.Manifest.DisplayInformation.Name != "Gian Ops Helper" {
		t.Fatalf("unexpected app name: %q", asciiResp.Manifest.DisplayInformation.Name)
	}
	if asciiResp.Manifest.Features.BotUser.DisplayName != "Gian Ops Helper" {
		t.Fatalf("unexpected bot_user display_name: %q", asciiResp.Manifest.Features.BotUser.DisplayName)
	}
	if !asciiResp.Manifest.Settings.SocketModeEnabled {
		t.Fatalf("expected socket_mode_enabled=true")
	}
	if !slices.Contains(asciiResp.Manifest.OAuthConfig.Scopes.Bot, "groups:write") {
		t.Fatal("missing private channel scope")
	}
	if !slices.Contains(asciiResp.Manifest.Settings.EventSubscriptions.BotEvents, "member_joined_channel") {
		t.Fatal("missing channel discovery")
	}
	if !slices.Contains(asciiResp.Manifest.Settings.EventSubscriptions.BotEvents, "message.im") {
		t.Fatalf("expected message.im event")
	}
	assertAppsModeManifestJSON(t, asciiResp.ManifestJSON)

	// Verify manifestJson parses cleanly into valid JSON matching the structured manifest.
	var parsed SlackAppManifest
	if err := json.Unmarshal([]byte(asciiResp.ManifestJSON), &parsed); err != nil {
		t.Fatalf("manifestJson invalid JSON: %v", err)
	}
	if parsed.DisplayInformation.Name != asciiResp.Manifest.DisplayInformation.Name {
		t.Fatalf("parsed manifest mismatch")
	}

	// 2. Non-ASCII Unicode letters (accented Latin, Greek, Cyrillic) are preserved in
	// display_information.name while generating a strictly ASCII bot_user.display_name.
	for _, tc := range []struct {
		name        string
		bot         LocalBotInfo
		wantAppName string
		wantBotName string
	}{
		{
			name: "accented-latin-with-handle",
			bot: LocalBotInfo{
				ID:          "bot-99ab",
				MemberID:    "bot_bot-99ab",
				Handle:      "smart-assistant",
				DisplayName: "Café & Résumé",
			},
			wantAppName: "Café and Résumé",
			wantBotName: "smart-assistant",
		},
		{
			name: "greek-no-handle",
			bot: LocalBotInfo{
				ID:          "id_42",
				DisplayName: "Άλφα Ομάδα",
				Handle:      "Άλφα",
			},
			wantAppName: "Άλφα Ομάδα",
			wantBotName: "gian-bot-id-42",
		},
		{
			name: "cyrillic-with-ascii-word",
			bot: LocalBotInfo{
				ID:          "id_77",
				DisplayName: "Альфа Ops",
			},
			wantAppName: "Альфа Ops",
			wantBotName: "Ops",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := GenerateBotManifest(tc.bot)
			if err != nil {
				t.Fatalf("GenerateBotManifest: %v", err)
			}
			if resp.Manifest.DisplayInformation.Name != tc.wantAppName {
				t.Fatalf("app name: got %q, want %q", resp.Manifest.DisplayInformation.Name, tc.wantAppName)
			}
			if resp.Manifest.Features.BotUser.DisplayName != tc.wantBotName {
				t.Fatalf("bot display_name: got %q, want %q", resp.Manifest.Features.BotUser.DisplayName, tc.wantBotName)
			}
			for _, r := range resp.Manifest.Features.BotUser.DisplayName {
				if r > 0x7F {
					t.Fatalf("bot_user.display_name must be pure ASCII, got %q", resp.Manifest.Features.BotUser.DisplayName)
				}
			}
			assertAppsModeManifestJSON(t, resp.ManifestJSON)
		})
	}
}

func TestGenerateBotManifestSanitizesRejectedCharsAndFallbacks(t *testing.T) {
	tests := []struct {
		name        string
		bot         LocalBotInfo
		wantAppName string
		wantBotName string
	}{
		{
			name: "ampersand-becomes-and",
			bot: LocalBotInfo{
				ID:          "b1",
				DisplayName: "Research & Ops",
				Handle:      "research-ops",
			},
			wantAppName: "Research and Ops",
			wantBotName: "Research and Ops",
		},
		{
			name: "tight-ampersand-becomes-spaced-and",
			bot: LocalBotInfo{
				ID:          "b2",
				DisplayName: "R&D / QA & Release",
			},
			wantAppName: "R and D QA and Release",
			wantBotName: "R and D QA and Release",
		},
		{
			name: "rejected-punctuation-and-controls-and-whitespace",
			bot: LocalBotInfo{
				ID:          "b3",
				DisplayName: "  <Sales> \"Bot\" [EMEA] / (v2)! @#$%^*?~\t\n\x00  ",
			},
			wantAppName: "Sales Bot EMEA v2",
			wantBotName: "Sales Bot EMEA v2",
		},
		{
			name: "quotes-dropped-without-splitting",
			bot: LocalBotInfo{
				ID:          "b4",
				DisplayName: "Owner's Helper",
			},
			wantAppName: "Owners Helper",
			wantBotName: "Owners Helper",
		},
		{
			name: "emoji-and-symbols-stripped",
			bot: LocalBotInfo{
				ID:          "b5",
				DisplayName: "🚀 Launch & Release 🎉",
			},
			wantAppName: "Launch and Release",
			wantBotName: "Launch and Release",
		},
		{
			name: "empty-after-sanitize-uses-handle-fallback",
			bot: LocalBotInfo{
				ID:          "b6",
				DisplayName: "🚀 !!! <> ***",
				Handle:      "Ops & Help",
			},
			wantAppName: "Ops and Help",
			wantBotName: "Ops and Help",
		},
		{
			name: "empty-after-sanitize-uses-deterministic-id-fallback",
			bot: LocalBotInfo{
				ID:          "id_42",
				DisplayName: "!!! @@@ ### --- ...",
				Handle:      "***",
			},
			wantAppName: "Gian id-42",
			wantBotName: "gian-bot-id-42",
		},
		{
			name: "completely-empty-uses-static-fallback",
			bot: LocalBotInfo{
				ID:          "",
				DisplayName: "   <>  ",
				Handle:      "",
			},
			wantAppName: "Gian Bot",
			wantBotName: "gian-bot",
		},
		{
			name: "length-clamped-to-35-chars",
			bot: LocalBotInfo{
				ID:          "long-1",
				DisplayName: "Engineering & Infrastructure Operations Automation Bot Extra Long Name",
			},
			wantAppName: "Engineering and Infrastructure Oper",
			wantBotName: "Engineering and Infrastructure Oper",
		},
		{
			name: "long-non-ascii-clamped-by-runes",
			bot: LocalBotInfo{
				ID:          "long-2",
				Handle:      "alpha-ops",
				DisplayName: strings.Repeat("é", 40),
			},
			wantAppName: strings.Repeat("é", 35),
			wantBotName: "alpha-ops",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := GenerateBotManifest(tc.bot)
			if err != nil {
				t.Fatalf("GenerateBotManifest: %v", err)
			}
			if resp.Manifest.DisplayInformation.Name != tc.wantAppName {
				t.Fatalf("display_information.name: got %q, want %q", resp.Manifest.DisplayInformation.Name, tc.wantAppName)
			}
			if resp.Manifest.Features.BotUser.DisplayName != tc.wantBotName {
				t.Fatalf("bot_user.display_name: got %q, want %q", resp.Manifest.Features.BotUser.DisplayName, tc.wantBotName)
			}
			if resp.BotName != tc.wantAppName || resp.BotHandle != tc.wantBotName {
				t.Fatalf("response summary mismatch: BotName=%q BotHandle=%q", resp.BotName, resp.BotHandle)
			}
			if utf8.RuneCountInString(resp.Manifest.DisplayInformation.Name) > maxSlackManifestNameRunes {
				t.Fatalf("app name exceeds %d runes: %q", maxSlackManifestNameRunes, resp.Manifest.DisplayInformation.Name)
			}
			if utf8.RuneCountInString(resp.Manifest.Features.BotUser.DisplayName) > maxSlackManifestNameRunes {
				t.Fatalf("bot name exceeds %d runes: %q", maxSlackManifestNameRunes, resp.Manifest.Features.BotUser.DisplayName)
			}
			if strings.ContainsAny(resp.Manifest.DisplayInformation.Name, "&<>\"'/\\!?*@#") {
				t.Fatalf("app name retained rejected chars: %q", resp.Manifest.DisplayInformation.Name)
			}
			if strings.ContainsAny(resp.Manifest.Features.BotUser.DisplayName, "&<>\"'/\\!?*@#") {
				t.Fatalf("bot name retained rejected chars: %q", resp.Manifest.Features.BotUser.DisplayName)
			}
			assertAppsModeManifestJSON(t, resp.ManifestJSON)
		})
	}
}

func TestGeneratePrimaryManifestAppsModeDefault(t *testing.T) {
	resp, err := GeneratePrimaryManifest()
	if err != nil {
		t.Fatalf("GeneratePrimaryManifest: %v", err)
	}
	if resp.Manifest.DisplayInformation.Name != "Gian Bridge" {
		t.Fatalf("unexpected primary name: %q", resp.Manifest.DisplayInformation.Name)
	}
	if resp.Manifest.Features.BotUser.DisplayName != "gian-bridge" {
		t.Fatalf("unexpected primary bot handle: %q", resp.Manifest.Features.BotUser.DisplayName)
	}
	assertAppsModeManifestJSON(t, resp.ManifestJSON)
}
