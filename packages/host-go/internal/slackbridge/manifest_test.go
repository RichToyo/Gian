package slackbridge

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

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
	home := asciiResp.Manifest.Features.AppHome
	if !slices.Contains(asciiResp.Manifest.OAuthConfig.Scopes.Bot, "groups:write") {
		t.Fatal("missing private channel scope")
	}
	if !home.MessagesTabEnabled || home.MessagesTabReadOnlyEnabled || strings.Contains(asciiResp.ManifestJSON, "assistant_") || strings.Contains(asciiResp.ManifestJSON, "assistant:") {
		t.Fatal("expected traditional Messages mode")
	}
	if !slices.Contains(asciiResp.Manifest.Settings.EventSubscriptions.BotEvents, "member_joined_channel") {
		t.Fatal("missing channel discovery")
	}
	if !slices.Contains(asciiResp.Manifest.Settings.EventSubscriptions.BotEvents, "message.im") {
		t.Fatalf("expected message.im event")
	}

	// Verify manifestJson parses cleanly into valid JSON matching the structured manifest.
	var parsed SlackAppManifest
	if err := json.Unmarshal([]byte(asciiResp.ManifestJSON), &parsed); err != nil {
		t.Fatalf("manifestJson invalid JSON: %v", err)
	}
	if parsed.DisplayInformation.Name != asciiResp.Manifest.DisplayInformation.Name {
		t.Fatalf("parsed manifest mismatch")
	}

	// 2. Pure non-ASCII bot name (using Unicode escapes) preserves exact display_information.name
	// while generating a strictly ASCII bot_user.display_name handle!
	nonASCIIName := "\u2605\u2606\u2605"
	nonASCIIResp, err := GenerateBotManifest(LocalBotInfo{
		ID:          "bot-99ab",
		MemberID:    "bot_bot-99ab",
		Handle:      "smart-assistant",
		DisplayName: nonASCIIName,
	})
	if err != nil {
		t.Fatalf("GenerateBotManifest non-ascii: %v", err)
	}
	if nonASCIIResp.Manifest.DisplayInformation.Name != nonASCIIName {
		t.Fatalf("expected exact UTF-8 display_information.name %q, got %q", nonASCIIName, nonASCIIResp.Manifest.DisplayInformation.Name)
	}
	if nonASCIIResp.Manifest.Features.BotUser.DisplayName != "smart-assistant" {
		t.Fatalf("expected ASCII handle fallback 'smart-assistant', got %q", nonASCIIResp.Manifest.Features.BotUser.DisplayName)
	}
	for _, r := range nonASCIIResp.Manifest.Features.BotUser.DisplayName {
		if r > 0x7F {
			t.Fatalf("bot_user.display_name must be pure ASCII, got %q", nonASCIIResp.Manifest.Features.BotUser.DisplayName)
		}
	}

	// 3. Non-ASCII name + non-ASCII handle falls back cleanly to "gian-bot-<id>".
	fallbackResp, err := GenerateBotManifest(LocalBotInfo{
		ID:          "id_42",
		DisplayName: "\u2606\u2605",
		Handle:      "\u2606\u2605",
	})
	if err != nil {
		t.Fatalf("GenerateBotManifest fallback: %v", err)
	}
	if fallbackResp.Manifest.DisplayInformation.Name != "\u2606\u2605" {
		t.Fatalf("expected exact display name preserved, got %q", fallbackResp.Manifest.DisplayInformation.Name)
	}
	if fallbackResp.Manifest.Features.BotUser.DisplayName != "gian-bot-id-42" {
		t.Fatalf("expected fallback ASCII handle 'gian-bot-id-42', got %q", fallbackResp.Manifest.Features.BotUser.DisplayName)
	}
}
