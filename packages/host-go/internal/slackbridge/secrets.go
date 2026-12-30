package slackbridge

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// TokenBundle holds all Slack API tokens in memory only.
// It is NEVER persisted to SQLite, logged, or returned over HTTP APIs.
type TokenBundle struct {
	PrimaryReinstall   *primaryReinstall    `json:"primary_reinstall,omitempty"`
	ConfigurationToken string               `json:"configuration_token,omitempty"`
	RefreshToken       string               `json:"refresh_token,omitempty"`
	ConfigExpiresAt    int64                `json:"config_expires_at,omitempty"`
	ConfigRotatedAt    int64                `json:"config_rotated_at,omitempty"`
	ConfigTeamID       string               `json:"config_team_id,omitempty"`
	PrimaryBotToken    string               `json:"primary_bot_token,omitempty"`
	PrimaryAppToken    string               `json:"primary_app_token,omitempty"`
	PrimaryUserToken   string               `json:"primary_user_token,omitempty"`
	Bots               map[string]BotTokens `json:"bots,omitempty"`
}

// BotTokens holds a single local bot's Slack Bot + App tokens in memory only.
type BotTokens struct {
	BotToken string `json:"bot_token,omitempty"`
	AppToken string `json:"app_token,omitempty"`
}

type sealedSecretsFile struct {
	Version    int    `json:"version"`
	Backend    string `json:"backend"`
	ProfileID  string `json:"profile_id"`
	Ciphertext string `json:"ciphertext_b64url"`
}

// SecretStoreOptions configures the Slack token SecretStore.
type SecretStoreOptions struct {
	DataDir     string
	ProfileID   string
	Keychain    im.KeyVault // Optional explicit KeyVault (e.g. MacOSKeychainVault or test AEADKeyVault)
	ServiceName string      // Defaults to DefaultKeychainServiceName
}

// SecretStore stores Slack tokens encrypted at rest in a 0600 owner-only sealed file.
// Primary vault: macOS Keychain via im.MacOSKeychainVault.
// Legacy host-file bundles remain readable, but credentials require the vault on every write.
// Plaintext tokens are NEVER stored in SQLite or logs.
type SecretStore struct {
	mu            sync.Mutex
	sealedPath    string
	masterKeyPath string
	profileID     string
	keychain      im.KeyVault
	backend       string
}

// NewSecretStore creates a SecretStore rooted in opts.DataDir.
func NewSecretStore(opts SecretStoreOptions) (*SecretStore, error) {
	dataDir := strings.TrimSpace(opts.DataDir)
	if dataDir == "" {
		return nil, errors.New("slackbridge: secret store dataDir is required")
	}
	profileID := strings.TrimSpace(opts.ProfileID)
	if profileID == "" {
		profileID = im.DeriveDataDirProfileID(dataDir)
	}
	serviceName := strings.TrimSpace(opts.ServiceName)
	if serviceName == "" {
		serviceName = DefaultKeychainServiceName
	}
	kv := opts.Keychain
	backend := "keychain"
	if kv == nil {
		kv = im.NewMacOSKeychainVault(serviceName)
	} else {
		// Detect explicit injected AEAD vault (e.g. unit tests).
		if _, isKC := kv.(*im.MacOSKeychainVault); !isKC {
			backend = "vault"
		}
	}
	dir := filepath.Join(dataDir, "slack-bridge")
	return &SecretStore{
		sealedPath:    filepath.Join(dir, "secrets.sealed"),
		masterKeyPath: filepath.Join(dir, "master.key"),
		profileID:     profileID,
		keychain:      kv,
		backend:       backend,
	}, nil
}

// Backend reports the active encryption backend ("keychain", "vault", or "host_file_aead").
func (s *SecretStore) Backend() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.backend
}

// Load decrypts and returns the TokenBundle, or an empty bundle if no secrets have been saved yet.
func (s *SecretStore) Load() (TokenBundle, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

// Save encrypts and atomically writes the TokenBundle to the 0600 sealed file.
func (s *SecretStore) Save(bundle TokenBundle) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveLocked(bundle)
}

// Update atomically loads, mutates, and persists the TokenBundle.
func (s *SecretStore) Update(fn func(*TokenBundle) error) (TokenBundle, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	bundle, err := s.loadLocked()
	if err != nil {
		return TokenBundle{}, err
	}
	if bundle.Bots == nil {
		bundle.Bots = make(map[string]BotTokens)
	}
	if err := fn(&bundle); err != nil {
		return TokenBundle{}, err
	}
	if err := s.saveLocked(bundle); err != nil {
		return TokenBundle{}, err
	}
	return cloneTokenBundle(bundle), nil
}

func cloneTokenBundle(b TokenBundle) TokenBundle {
	out := b
	if b.PrimaryReinstall != nil {
		pending := *b.PrimaryReinstall
		out.PrimaryReinstall = &pending
	}
	out.Bots = make(map[string]BotTokens, len(b.Bots))
	for k, v := range b.Bots {
		out.Bots[k] = v
	}
	return out
}

func (s *SecretStore) loadLocked() (TokenBundle, error) {
	raw, err := os.ReadFile(s.sealedPath)
	if errors.Is(err, os.ErrNotExist) {
		return TokenBundle{Bots: make(map[string]BotTokens)}, nil
	}
	if err != nil {
		return TokenBundle{}, fmt.Errorf("slackbridge: read sealed secrets: %w", err)
	}
	var sf sealedSecretsFile
	if err := json.Unmarshal(raw, &sf); err != nil {
		return TokenBundle{}, fmt.Errorf("slackbridge: parse sealed secrets envelope: %w", err)
	}
	if sf.Version != 1 || sf.Ciphertext == "" {
		return TokenBundle{}, errors.New("slackbridge: unsupported sealed secrets format")
	}
	ct, err := base64.RawURLEncoding.DecodeString(sf.Ciphertext)
	if err != nil {
		return TokenBundle{}, fmt.Errorf("slackbridge: decode sealed secrets ciphertext: %w", err)
	}

	var plain []byte
	switch sf.Backend {
	case "host_file_aead":
		v, vErr := s.openHostFileVault(false)
		if vErr != nil {
			return TokenBundle{}, vErr
		}
		plain, err = v.Open(s.profileID, ct)
		if err == nil {
			s.backend = "host_file_aead"
		}
	default:
		if s.keychain == nil {
			return TokenBundle{}, im.ErrVaultUnavailable
		}
		plain, err = s.keychain.Open(s.profileID, ct)
	}
	if err != nil {
		return TokenBundle{}, fmt.Errorf("slackbridge: unseal secrets: %w", err)
	}
	var bundle TokenBundle
	if err := json.Unmarshal(plain, &bundle); err != nil {
		return TokenBundle{}, fmt.Errorf("slackbridge: decode unsealed secrets: %w", err)
	}
	if bundle.Bots == nil {
		bundle.Bots = make(map[string]BotTokens)
	}
	return bundle, nil
}

func (s *SecretStore) saveLocked(bundle TokenBundle) error {
	if err := os.MkdirAll(filepath.Dir(s.sealedPath), 0o700); err != nil {
		return fmt.Errorf("slackbridge: create secrets dir: %w", err)
	}
	plain, err := json.Marshal(bundle)
	if err != nil {
		return fmt.Errorf("slackbridge: marshal secrets: %w", err)
	}

	var ct []byte
	usedBackend := s.backend
	if usedBackend == "host_file_aead" {
		usedBackend = "keychain"
	}
	requiresVault := bundle.ConfigurationToken != "" || bundle.RefreshToken != "" || bundle.PrimaryUserToken != "" ||
		bundle.PrimaryBotToken != "" || bundle.PrimaryAppToken != "" || len(bundle.Bots) != 0
	if s.keychain != nil {
		ct, err = s.keychain.Seal(s.profileID, plain)
		if err != nil && errors.Is(err, im.ErrVaultUnavailable) {
			if requiresVault {
				return im.ErrVaultUnavailable
			}
			// Clean fallback to 0600 host-local AEAD key when macOS Keychain is unavailable.
			v, vErr := s.openHostFileVault(true)
			if vErr != nil {
				return vErr
			}
			ct, err = v.Seal(s.profileID, plain)
			usedBackend = "host_file_aead"
		}
	} else {
		if requiresVault {
			return im.ErrVaultUnavailable
		}
		v, vErr := s.openHostFileVault(true)
		if vErr != nil {
			return vErr
		}
		ct, err = v.Seal(s.profileID, plain)
		usedBackend = "host_file_aead"
	}
	if err != nil {
		return fmt.Errorf("slackbridge: seal secrets: %w", err)
	}
	s.backend = usedBackend

	sf := sealedSecretsFile{
		Version:    1,
		Backend:    usedBackend,
		ProfileID:  s.profileID,
		Ciphertext: base64.RawURLEncoding.EncodeToString(ct),
	}
	encoded, err := json.Marshal(sf)
	if err != nil {
		return err
	}
	return atomicWriteFile0600(s.sealedPath, encoded)
}

func (s *SecretStore) openHostFileVault(createIfMissing bool) (*im.AEADKeyVault, error) {
	raw, err := os.ReadFile(s.masterKeyPath)
	if errors.Is(err, os.ErrNotExist) {
		if !createIfMissing {
			return nil, fmt.Errorf("%w: host master key not found", im.ErrVaultUnavailable)
		}
		if err := os.MkdirAll(filepath.Dir(s.masterKeyPath), 0o700); err != nil {
			return nil, err
		}
		key := make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			return nil, err
		}
		enc := []byte(base64.RawURLEncoding.EncodeToString(key))
		if err := atomicWriteFile0600(s.masterKeyPath, enc); err != nil {
			return nil, err
		}
		return im.NewAEADKeyVault(key)
	}
	if err != nil {
		return nil, err
	}
	key, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil || len(key) != 32 {
		return nil, fmt.Errorf("%w: malformed host master key", im.ErrVaultUnavailable)
	}
	return im.NewAEADKeyVault(key)
}

func atomicWriteFile0600(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	var rnd [8]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := fmt.Sprintf("%s.%x.tmp", path, rnd)
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Chmod(path, 0o600)
}
