package slackbridge

import (
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

type unavailableVault struct{}

func (unavailableVault) Seal(string, []byte) ([]byte, error) { return nil, im.ErrVaultUnavailable }
func (unavailableVault) Open(string, []byte) ([]byte, error) { return nil, im.ErrVaultUnavailable }

func TestSecretStoreAEADAndHostFallbackZeroPlaintextOnDisk(t *testing.T) {
	// 1. Injected AEAD vault (simulates macOS Keychain vault).
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	vault, err := im.NewAEADKeyVault(key)
	if err != nil {
		t.Fatalf("NewAEADKeyVault: %v", err)
	}
	dir := t.TempDir()
	ss, err := NewSecretStore(SecretStoreOptions{
		DataDir:  dir,
		Keychain: vault,
	})
	if err != nil {
		t.Fatalf("NewSecretStore: %v", err)
	}
	secretBot := "xoxb-test-only-testSecretTokenABCD"
	secretApp := "xapp-1-A1111111111-222222222222-testAppSecretWXYZ"
	if err := ss.Save(TokenBundle{
		PrimaryBotToken: secretBot,
		Bots: map[string]BotTokens{
			"bot-1": {BotToken: secretBot, AppToken: secretApp},
		},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	// Verify sealed file is 0600 and contains ZERO plaintext tokens.
	sealedPath := filepath.Join(dir, "slack-bridge", "secrets.sealed")
	info, err := os.Stat(sealedPath)
	if err != nil {
		t.Fatalf("stat sealed file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected sealed file perm 0600, got %o", info.Mode().Perm())
	}
	rawDisk, err := os.ReadFile(sealedPath)
	if err != nil {
		t.Fatalf("read sealed file: %v", err)
	}
	if strings.Contains(string(rawDisk), "xoxb-") || strings.Contains(string(rawDisk), "xapp-") || strings.Contains(string(rawDisk), "testSecretTokenABCD") {
		t.Fatalf("plaintext token leaked to sealed file on disk!")
	}

	loaded, err := ss.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if loaded.PrimaryBotToken != secretBot || loaded.Bots["bot-1"].AppToken != secretApp {
		t.Fatalf("loaded bundle mismatch: %+v", loaded)
	}

	// No credential can downgrade to a host-file key, even after a configuration reset.
	fallbackDir := t.TempDir()
	fbStore, err := NewSecretStore(SecretStoreOptions{
		DataDir:  fallbackDir,
		Keychain: unavailableVault{},
	})
	if err != nil {
		t.Fatalf("NewSecretStore fallback: %v", err)
	}
	if err := fbStore.Save(TokenBundle{
		PrimaryUserToken: "xoxp-111-222-333-userSecret9999",
	}); !errors.Is(err, im.ErrVaultUnavailable) {
		t.Fatal("owner credentials require Keychain")
	}
	if err := fbStore.Save(TokenBundle{
		Bots: map[string]BotTokens{"bot-fb": {BotToken: secretBot, AppToken: secretApp}},
	}); !errors.Is(err, im.ErrVaultUnavailable) {
		t.Fatal("bot credentials require Keychain")
	}
	if err := fbStore.Save(TokenBundle{}); err != nil {
		t.Fatalf("fallback Save: %v", err)
	}
	if fbStore.Backend() != "host_file_aead" {
		t.Fatalf("expected backend host_file_aead, got %q", fbStore.Backend())
	}
	masterKeyPath := filepath.Join(fallbackDir, "slack-bridge", "master.key")
	mkInfo, err := os.Stat(masterKeyPath)
	if err != nil || mkInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 master.key, err=%v mode=%v", err, mkInfo)
	}
	fbDisk, _ := os.ReadFile(filepath.Join(fallbackDir, "slack-bridge", "secrets.sealed"))
	if strings.Contains(string(fbDisk), "xoxp-") || strings.Contains(string(fbDisk), "userSecret9999") {
		t.Fatalf("plaintext token leaked in host_file_aead fallback!")
	}
	fbLoaded, err := fbStore.Load()
	if err != nil {
		t.Fatalf("fallback Load: %v", err)
	}
	if len(fbLoaded.Bots) != 0 {
		t.Fatalf("fallback load mismatch")
	}
}

func TestRedactTokenAndSanitizeError(t *testing.T) {
	if got := RedactToken(""); got != "" {
		t.Fatalf("expected empty redaction, got %q", got)
	}
	if got := RedactToken("short"); got != "****" {
		t.Fatalf("expected **** for short token, got %q", got)
	}
	gotBot := RedactToken("xoxb-123456-7890-secretValue9876")
	if gotBot != "xoxb-...9876" || strings.Contains(gotBot, "secretValue") {
		t.Fatalf("unexpected bot redaction: %q", gotBot)
	}
	gotApp := RedactToken("xapp-1-A123-456-appSecret4321")
	if gotApp != "xapp-...4321" || strings.Contains(gotApp, "appSecret") {
		t.Fatalf("unexpected app redaction: %q", gotApp)
	}

	san := SanitizeError(errors.New("dial failed for xoxb-111-222-secret999 and xapp-1-2-3-app999 at wss://wss-primary.slack.com/link/?ticket=secret123"))
	if strings.Contains(san, "secret999") || strings.Contains(san, "app999") || strings.Contains(san, "ticket=secret123") {
		t.Fatalf("SanitizeError leaked sensitive data: %q", san)
	}
}
