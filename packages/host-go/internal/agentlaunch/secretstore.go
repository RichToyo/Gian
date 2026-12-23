package agentlaunch

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/testkeychain"
)

// SecretStore persists per-agent secret environment variable values outside SQLite.
type SecretStore interface {
	Backend() string
	Get(ctx context.Context, agentID, key string) (string, bool, error)
	GetAll(ctx context.Context, agentID string, keys []string) (map[string]string, error)
	Set(ctx context.Context, agentID, key, value string) error
	Delete(ctx context.Context, agentID, key string) error
	DeleteAll(ctx context.Context, agentID string, keys []string) error
}

// NewDefaultSecretStore returns a macOS Keychain-backed store on darwin when
// /usr/bin/security and a default keychain are accessible, falling back to an
// AES-256-GCM encrypted host file store under <dataDir>/secrets/ on non-macOS
// or headless environments.
func NewDefaultSecretStore(dataDir string) (SecretStore, error) {
	if runtime.GOOS == "darwin" {
		if ks := NewKeychainSecretStore(dataDir); ks.Available(context.Background()) {
			return ks, nil
		}
	}
	return NewEncryptedFileSecretStore(dataDir)
}

// ---- Encrypted File Secret Store (AES-256-GCM, 0600 key + atomic vault) ----

type encryptedVaultEnvelope struct {
	Version    int    `json:"version"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

// EncryptedFileSecretStore stores per-agent secrets in an AES-256-GCM encrypted
// file under <dataDir>/secrets/agent-env.enc using a 0600 random 32-byte key at
// <dataDir>/secrets/agent-env.key.
type EncryptedFileSecretStore struct {
	mu        sync.Mutex
	keyPath   string
	vaultPath string
}

// NewEncryptedFileSecretStore initializes an encrypted host-file secret store under dataDir.
func NewEncryptedFileSecretStore(dataDir string) (*EncryptedFileSecretStore, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, fmt.Errorf("agentlaunch: dataDir is required for encrypted secret store")
	}
	secDir := filepath.Join(dataDir, "secrets")
	return &EncryptedFileSecretStore{
		keyPath:   filepath.Join(secDir, "agent-env.key"),
		vaultPath: filepath.Join(secDir, "agent-env.enc"),
	}, nil
}

func (s *EncryptedFileSecretStore) Backend() string { return "encrypted-file" }

func (s *EncryptedFileSecretStore) Get(_ context.Context, agentID, key string) (string, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	vault, err := s.loadLocked()
	if err != nil {
		return "", false, err
	}
	agMap, ok := vault[agentID]
	if !ok {
		return "", false, nil
	}
	v, exists := agMap[key]
	return v, exists, nil
}

func (s *EncryptedFileSecretStore) GetAll(_ context.Context, agentID string, keys []string) (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]string, len(keys))
	if len(keys) == 0 {
		return out, nil
	}
	vault, err := s.loadLocked()
	if err != nil {
		return nil, err
	}
	agMap := vault[agentID]
	for _, k := range keys {
		if v, ok := agMap[k]; ok {
			out[k] = v
		}
	}
	return out, nil
}

func (s *EncryptedFileSecretStore) Set(_ context.Context, agentID, key, value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	vault, err := s.loadLocked()
	if err != nil {
		return err
	}
	if vault[agentID] == nil {
		vault[agentID] = map[string]string{}
	}
	vault[agentID][key] = value
	return s.saveLocked(vault)
}

func (s *EncryptedFileSecretStore) Delete(_ context.Context, agentID, key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	vault, err := s.loadLocked()
	if err != nil {
		return err
	}
	if agMap, ok := vault[agentID]; ok {
		delete(agMap, key)
		if len(agMap) == 0 {
			delete(vault, agentID)
		}
		return s.saveLocked(vault)
	}
	return nil
}

func (s *EncryptedFileSecretStore) DeleteAll(_ context.Context, agentID string, _ []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	vault, err := s.loadLocked()
	if err != nil {
		return err
	}
	if _, ok := vault[agentID]; ok {
		delete(vault, agentID)
		return s.saveLocked(vault)
	}
	return nil
}

func (s *EncryptedFileSecretStore) ensureKeyLocked(create bool) ([]byte, error) {
	raw, err := os.ReadFile(s.keyPath)
	if err == nil {
		decoded, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
		if decErr != nil || len(decoded) != 32 {
			return nil, fmt.Errorf("agentlaunch: corrupted secret store master key")
		}
		return decoded, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if !create {
		return nil, os.ErrNotExist
	}
	if err := os.MkdirAll(filepath.Dir(s.keyPath), 0o700); err != nil {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, err
	}
	encoded := base64.StdEncoding.EncodeToString(key) + "\n"
	if err := writeFileAtomic0600(s.keyPath, []byte(encoded)); err != nil {
		return nil, err
	}
	return key, nil
}

func (s *EncryptedFileSecretStore) loadLocked() (map[string]map[string]string, error) {
	raw, err := os.ReadFile(s.vaultPath)
	if errors.Is(err, os.ErrNotExist) {
		return map[string]map[string]string{}, nil
	}
	if err != nil {
		return nil, err
	}
	var env encryptedVaultEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, fmt.Errorf("agentlaunch: parse secret vault: %w", err)
	}
	key, err := s.ensureKeyLocked(false)
	if err != nil {
		return nil, fmt.Errorf("agentlaunch: load secret master key: %w", err)
	}
	nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
	if err != nil {
		return nil, fmt.Errorf("agentlaunch: decode vault nonce: %w", err)
	}
	ct, err := base64.StdEncoding.DecodeString(env.Ciphertext)
	if err != nil {
		return nil, fmt.Errorf("agentlaunch: decode vault ciphertext: %w", err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(nonce) != gcm.NonceSize() {
		return nil, fmt.Errorf("agentlaunch: invalid vault nonce size")
	}
	plain, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return nil, fmt.Errorf("agentlaunch: decrypt secret vault: %w", err)
	}
	var vault map[string]map[string]string
	if err := json.Unmarshal(plain, &vault); err != nil {
		return nil, fmt.Errorf("agentlaunch: decode secret vault payload: %w", err)
	}
	if vault == nil {
		vault = map[string]map[string]string{}
	}
	return vault, nil
}

func (s *EncryptedFileSecretStore) saveLocked(vault map[string]map[string]string) error {
	key, err := s.ensureKeyLocked(true)
	if err != nil {
		return err
	}
	plain, err := json.Marshal(vault)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return err
	}
	ct := gcm.Seal(nil, nonce, plain, nil)
	env := encryptedVaultEnvelope{
		Version:    1,
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(ct),
	}
	out, err := json.Marshal(env)
	if err != nil {
		return err
	}
	return writeFileAtomic0600(s.vaultPath, out)
}

func writeFileAtomic0600(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".gian-secret-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// ---- macOS Keychain Secret Store (via /usr/bin/security) ----

type securityCmdRunner func(ctx context.Context, stdin string, args ...string) (stdout string, stderr string, err error)

// KeychainSecretStore stores per-agent secret environment variables in the
// macOS login Keychain using /usr/bin/security. Secrets are written via
// `security -i` stdin so plaintext values never appear in process argv.
type KeychainSecretStore struct {
	service string
	run     securityCmdRunner
}

// NewKeychainSecretStore creates a Keychain store scoped to dataDir so distinct
// Gian data directories never collide.
func NewKeychainSecretStore(dataDir string) *KeychainSecretStore {
	service := "io.gian.agent-env"
	if trimmed := strings.TrimSpace(dataDir); trimmed != "" {
		sum := sha256.Sum256([]byte(filepath.Clean(trimmed)))
		service = "io.gian.agent-env." + hex.EncodeToString(sum[:8])
	}
	return &KeychainSecretStore{
		service: service,
		run:     defaultSecurityRunner,
	}
}

func defaultSecurityRunner(ctx context.Context, stdin string, args ...string) (string, string, error) {
	if testkeychain.Enabled() {
		out, _, err := testkeychain.Run(args, stdin)
		if err != nil {
			return "", err.Error(), err
		}
		return out, "", nil
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/security", args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return outBuf.String(), errBuf.String(), err
}

func (k *KeychainSecretStore) Backend() string { return "keychain" }

// Available checks whether /usr/bin/security is present and a default Keychain exists.
func (k *KeychainSecretStore) Available(ctx context.Context) bool {
	if _, err := os.Stat("/usr/bin/security"); err != nil {
		return false
	}
	_, _, err := k.run(ctx, "", "default-keychain")
	return err == nil
}

func keychainAccount(agentID, key string) string {
	return agentID + ":" + key
}

func (k *KeychainSecretStore) Get(ctx context.Context, agentID, key string) (string, bool, error) {
	stdout, stderr, err := k.run(ctx, "", "find-generic-password", "-s", k.service, "-a", keychainAccount(agentID, key), "-w")
	if err != nil {
		low := strings.ToLower(stderr)
		if strings.Contains(low, "could not be found") || strings.Contains(low, "item not found") || strings.Contains(low, "secitemnotfound") {
			return "", false, nil
		}
		return "", false, fmt.Errorf("agentlaunch: keychain get failed")
	}
	// Strip single trailing newline emitted by `security find-generic-password -w`.
	val := strings.TrimSuffix(stdout, "\n")
	// Stored as base64 with prefix to safely preserve arbitrary bytes/newlines.
	if strings.HasPrefix(val, "b64:") {
		decoded, decErr := base64.StdEncoding.DecodeString(strings.TrimPrefix(val, "b64:"))
		if decErr != nil {
			return "", false, fmt.Errorf("agentlaunch: keychain decode failed")
		}
		return string(decoded), true, nil
	}
	return val, true, nil
}

func (k *KeychainSecretStore) GetAll(ctx context.Context, agentID string, keys []string) (map[string]string, error) {
	out := make(map[string]string, len(keys))
	for _, key := range keys {
		val, ok, err := k.Get(ctx, agentID, key)
		if err != nil {
			return nil, err
		}
		if ok {
			out[key] = val
		}
	}
	return out, nil
}

func (k *KeychainSecretStore) Set(ctx context.Context, agentID, key, value string) error {
	// Base64-encode value so quotes, spaces, and newlines pass cleanly through `security -i` stdin.
	encoded := "b64:" + base64.StdEncoding.EncodeToString([]byte(value))
	acct := keychainAccount(agentID, key)
	// Use interactive mode `-i` over stdin so the secret never appears on command argv.
	line := fmt.Sprintf("add-generic-password -U -s %s -a %s -w %s\n", k.service, acct, encoded)
	_, _, err := k.run(ctx, line, "-i")
	if err != nil {
		return fmt.Errorf("agentlaunch: keychain set failed")
	}
	return nil
}

func (k *KeychainSecretStore) Delete(ctx context.Context, agentID, key string) error {
	_, stderr, err := k.run(ctx, "", "delete-generic-password", "-s", k.service, "-a", keychainAccount(agentID, key))
	if err != nil {
		low := strings.ToLower(stderr)
		if strings.Contains(low, "could not be found") || strings.Contains(low, "item not found") {
			return nil
		}
		return fmt.Errorf("agentlaunch: keychain delete failed")
	}
	return nil
}

func (k *KeychainSecretStore) DeleteAll(ctx context.Context, agentID string, keys []string) error {
	var firstErr error
	for _, key := range keys {
		if err := k.Delete(ctx, agentID, key); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
