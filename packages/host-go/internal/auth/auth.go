package auth

import (
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const (
	passwordHashKey     = "auth_password_hash"
	authUsernameKey     = "auth_username"
	initialPasswordFile = "initial-password"
	pbkdf2Iterations    = 210_000
	pbkdf2KeyLen        = 32
	pbkdf2Prefix        = "pbkdf2-sha256"
	sessionTTL          = 24 * time.Hour
	maxSessions         = 16
)

var (
	ErrInvalidCredentials = errors.New("auth: invalid credentials")
	ErrAuthDisabled       = errors.New("auth: authentication is not enabled")
	ErrInvalidInput       = errors.New("auth: invalid input")
)

type sessionEntry struct {
	username   string
	generation uint64
	expiresAt  time.Time
	timer      *time.Timer
}

// Manager owns ephemeral in-memory session tokens and password verification
// shared cleanly across HTTP and WebSocket layers via explicit DI.
type Manager struct {
	required     bool
	store        storage.Store
	dataDir      string
	onRevoke     func(token string)
	mu           sync.RWMutex
	tokens       map[string]sessionEntry
	generation   uint64
	revokeSocket func(string)
}

// ManagerOptions configures Manager via explicit constructor DI.
type ManagerOptions struct {
	Required bool
	Store    storage.Store
	DataDir  string
	OnRevoke func(token string)
}

// NewManager constructs a Manager with zero global mutable state.
func NewManager(opts ManagerOptions) *Manager {
	return &Manager{
		required: opts.Required,
		store:    opts.Store,
		dataDir:  opts.DataDir,
		onRevoke: opts.OnRevoke,
		tokens:   make(map[string]sessionEntry),
	}
}

// Required reports whether GIAN_AUTH_REQUIRED is enabled.
func (m *Manager) Required() bool {
	return m != nil && m.required
}

// InitialPasswordPath returns the 0600 credential file path under DataDir when used.
func (m *Manager) InitialPasswordPath() string {
	if m == nil || m.dataDir == "" {
		return ""
	}
	return filepath.Join(m.dataDir, initialPasswordFile)
}

// EnsureConfigured configures initial auth credentials without ever printing
// plaintext secrets to stdout or log files (P1-21). When no password is provided
// via env and none is stored yet, a random one-time password is written strictly
// to <dataDir>/initial-password with mode 0600 and only a redacted path notice
// is logged.
func (m *Manager) EnsureConfigured(ctx context.Context, envUsername, envPassword string, logWriter io.Writer) error {
	if !m.required || m.store == nil {
		return nil
	}
	generation := m.passwordGeneration()
	if strings.TrimSpace(envUsername) != "" {
		if err := m.store.Settings().SetRaw(ctx, authUsernameKey, strings.TrimSpace(envUsername)); err != nil {
			return fmt.Errorf("auth: save username: %w", err)
		}
	}
	if envPassword != "" {
		hash, err := HashPassword(envPassword)
		if err != nil {
			return err
		}
		if err := m.replacePassword(ctx, generation, hash); err != nil {
			return err
		}
		if p := m.InitialPasswordPath(); p != "" {
			_ = os.Remove(p)
		}
		return nil
	}
	existing, ok, err := m.store.Settings().GetRaw(ctx, passwordHashKey)
	if err != nil {
		return fmt.Errorf("auth: read password hash: %w", err)
	}
	if ok && existing != "" {
		return nil
	}

	credPath := m.InitialPasswordPath()
	if credPath == "" {
		return fmt.Errorf("%w: GIAN_AUTH_PASSWORD or DataDir required to initialize auth credentials", ErrInvalidInput)
	}

	var raw [12]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Errorf("auth: generate initial password: %w", err)
	}
	plain := base64.RawURLEncoding.EncodeToString(raw[:])
	hash, err := HashPassword(plain)
	if err != nil {
		return err
	}

	if err := writeSecretFile0600(credPath, plain+"\n"); err != nil {
		return fmt.Errorf("auth: write initial password file: %w", err)
	}
	if err := m.replacePassword(ctx, generation, hash); err != nil {
		_ = os.Remove(credPath)
		return fmt.Errorf("auth: store initial password hash: %w", err)
	}
	if logWriter != nil {
		// Redacted notice ONLY — NEVER print the secret value to stdout/logs (P1-21).
		_, _ = fmt.Fprintf(logWriter, "[gian] initial password saved to %s (mode 0600)\n", credPath)
	}
	return nil
}

func writeSecretFile0600(path, content string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".initial-password-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		cleanup()
		return err
	}
	return nil
}

// Login validates credentials against SQLite config and returns a fresh ephemeral session token.
func (m *Manager) Login(ctx context.Context, username, password string) (string, string, error) {
	if strings.TrimSpace(username) == "" || password == "" {
		return "", "", fmt.Errorf("%w: username and password required", ErrInvalidInput)
	}
	if m.store == nil {
		return "", "", ErrInvalidCredentials
	}
	expectedUser := "admin"
	storedUser, ok, err := m.store.Settings().GetRaw(ctx, authUsernameKey)
	if err != nil {
		return "", "", ErrInvalidCredentials
	}
	if ok && storedUser != "" {
		expectedUser = storedUser
	}
	if subtle.ConstantTimeCompare([]byte(username), []byte(expectedUser)) != 1 {
		return "", "", ErrInvalidCredentials
	}
	generation := m.passwordGeneration()
	storedHash, ok, err := m.store.Settings().GetRaw(ctx, passwordHashKey)
	if err != nil || !ok || storedHash == "" {
		return "", "", ErrInvalidCredentials
	}
	if !VerifyPassword(password, storedHash) {
		return "", "", ErrInvalidCredentials
	}

	token, err := m.issueToken(expectedUser, generation)
	if err != nil {
		return "", "", err
	}
	return token, expectedUser, nil
}

// ChangePassword validates currentPassword and replaces the stored password hash.
func (m *Manager) ChangePassword(ctx context.Context, currentPassword, newPassword string) error {
	if !m.required {
		return ErrAuthDisabled
	}
	if currentPassword == "" || newPassword == "" {
		return fmt.Errorf("%w: current_password and new_password required", ErrInvalidInput)
	}
	if m.store == nil {
		return ErrInvalidCredentials
	}
	generation := m.passwordGeneration()
	storedHash, ok, err := m.store.Settings().GetRaw(ctx, passwordHashKey)
	if err != nil || !ok || storedHash == "" {
		return ErrInvalidCredentials
	}
	if !VerifyPassword(currentPassword, storedHash) {
		return ErrInvalidCredentials
	}
	newHash, err := HashPassword(newPassword)
	if err != nil {
		return err
	}
	if err := m.replacePassword(ctx, generation, newHash); err != nil {
		return err
	}
	if p := m.InitialPasswordPath(); p != "" {
		_ = os.Remove(p)
	}
	return nil
}

func (m *Manager) passwordGeneration() uint64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.generation
}

// Verification can run outside the lock. Only a login or rotation that read
// the current generation may publish its result.
func (m *Manager) replacePassword(ctx context.Context, generation uint64, hash string) error {
	m.mu.Lock()
	if generation != m.generation {
		m.mu.Unlock()
		return ErrInvalidCredentials
	}
	if err := m.store.Settings().SetRaw(ctx, passwordHashKey, hash); err != nil {
		m.mu.Unlock()
		return err
	}
	m.generation++
	retired := m.tokens
	m.tokens = make(map[string]sessionEntry)
	m.mu.Unlock()

	for token, entry := range retired {
		entry.timer.Stop()
		m.revoked(token)
	}
	return nil
}

// SetSocketRevoker connects the Host hub after both it and the manager exist.
func (m *Manager) SetSocketRevoker(revoke func(string)) {
	m.mu.Lock()
	m.revokeSocket = revoke
	m.mu.Unlock()
}

func (m *Manager) revoked(token string) {
	m.mu.RLock()
	revoke := m.revokeSocket
	m.mu.RUnlock()
	if revoke != nil {
		revoke(token)
	}
	if m.onRevoke != nil {
		m.onRevoke(token)
	}
}

// ValidateToken resolves an active session token to its authenticated username.
func (m *Manager) ValidateToken(token string) (string, bool) {
	if m == nil || token == "" {
		return "", false
	}
	m.mu.RLock()
	entry, ok := m.tokens[token]
	valid := ok && entry.generation == m.generation && time.Now().Before(entry.expiresAt)
	m.mu.RUnlock()
	if !valid {
		if ok {
			m.Logout(token)
		}
		return "", false
	}
	return entry.username, true
}

// Logout revokes token across HTTP and invokes any registered revoke hook (e.g. WS revocation).
func (m *Manager) Logout(token string) {
	if m == nil || token == "" {
		return
	}
	m.mu.Lock()
	entry, ok := m.tokens[token]
	delete(m.tokens, token)
	m.mu.Unlock()
	if ok {
		entry.timer.Stop()
		m.revoked(token)
	}
}

func (m *Manager) issueToken(username string, generation uint64) (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("auth: generate session token: %w", err)
	}
	token := hex.EncodeToString(raw[:])
	m.mu.Lock()
	if generation != m.generation {
		m.mu.Unlock()
		return "", ErrInvalidCredentials
	}
	var oldest string
	if len(m.tokens) >= maxSessions {
		for key, entry := range m.tokens {
			if oldest == "" || entry.expiresAt.Before(m.tokens[oldest].expiresAt) {
				oldest = key
			}
		}
		m.tokens[oldest].timer.Stop()
		delete(m.tokens, oldest)
	}
	// The timer also retires idle sockets that never make another HTTP request.
	m.tokens[token] = sessionEntry{
		username: username, generation: generation, expiresAt: time.Now().Add(sessionTTL),
		timer: time.AfterFunc(sessionTTL, func() { m.Logout(token) }),
	}
	m.mu.Unlock()
	if oldest != "" {
		m.revoked(oldest)
	}
	return token, nil
}

// HashPassword derives a salted PBKDF2-SHA256 hash using stdlib crypto/pbkdf2.
func HashPassword(plain string) (string, error) {
	var salt [16]byte
	if _, err := rand.Read(salt[:]); err != nil {
		return "", fmt.Errorf("auth: generate salt: %w", err)
	}
	dk, err := pbkdf2.Key(sha256.New, plain, salt[:], pbkdf2Iterations, pbkdf2KeyLen)
	if err != nil {
		return "", fmt.Errorf("auth: derive key: %w", err)
	}
	return fmt.Sprintf("%s$%d$%s$%s",
		pbkdf2Prefix,
		pbkdf2Iterations,
		hex.EncodeToString(salt[:]),
		hex.EncodeToString(dk),
	), nil
}

// VerifyPassword performs constant-time verification against a HashPassword string.
func VerifyPassword(plain, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 4 || parts[0] != pbkdf2Prefix {
		return false
	}
	iters, err := strconv.Atoi(parts[1])
	if err != nil || iters < 10_000 || iters > 2_000_000 {
		return false
	}
	salt, err := hex.DecodeString(parts[2])
	if err != nil || len(salt) == 0 {
		return false
	}
	if len(parts[3]) != hex.EncodedLen(pbkdf2KeyLen) {
		return false
	}
	expected, err := hex.DecodeString(parts[3])
	if err != nil {
		return false
	}
	actual, err := pbkdf2.Key(sha256.New, plain, salt, iters, pbkdf2KeyLen)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(actual, expected) == 1
}
