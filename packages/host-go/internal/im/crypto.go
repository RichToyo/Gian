package im

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/testkeychain"
)

// Canonical Gian-IM v0.1 authentication and idempotency HTTP headers.
const (
	HeaderDeviceID           = "X-Gian-Device-Id"
	HeaderTimestamp          = "X-Gian-Timestamp"
	HeaderNonce              = "X-Gian-Nonce"
	HeaderSignature          = "X-Gian-Signature"
	HeaderIdempotencyKey     = "Idempotency-Key"
	HeaderIdempotentReplayed = "X-Idempotent-Replayed"
)

var (
	// ErrKeyNotFound indicates no enrolled Ed25519 identity keypair exists in the store.
	ErrKeyNotFound = errors.New("im: identity key not found")
	// ErrVaultUnavailable indicates the OS credential vault is unavailable (fail closed).
	ErrVaultUnavailable = errors.New("im: credential vault unavailable")
	// ErrUnsafeKeyPath indicates symlink traversal or unsafe ownership/permissions on a key path.
	ErrUnsafeKeyPath = errors.New("im: unsafe key storage path or permissions")
)

// BuildCanonicalString constructs the exact 6-line Ed25519 signing payload matching
// RichToyo/Gian-IM/server/internal/auth.BuildCanonicalString byte-for-byte.
func BuildCanonicalString(method, requestURI, timestamp, nonce, bodySHA256Hex string) string {
	return strings.Join([]string{
		SigningDomain,
		strings.ToUpper(method),
		requestURI,
		timestamp,
		nonce,
		bodySHA256Hex,
	}, "\n")
}

// BodySHA256Hex returns the 64-character lowercase hex SHA-256 digest of body,
// or EmptyBodySHA256 when body is empty.
func BodySHA256Hex(body []byte) string {
	if len(body) == 0 {
		return EmptyBodySHA256
	}
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// GenerateNonce creates a 16-byte cryptographically random URL-safe base64 nonce (22 ASCII chars).
func GenerateNonce() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("im: generate nonce: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// EncodePublicKey encodes a 32-byte Ed25519 public key as 43 unpadded base64url characters.
func EncodePublicKey(pub ed25519.PublicKey) string {
	return base64.RawURLEncoding.EncodeToString(pub)
}

// DecodePublicKey decodes a 43-char unpadded base64url Ed25519 public key.
func DecodePublicKey(encoded string) (ed25519.PublicKey, error) {
	return ValidatePublicKey(encoded)
}

// SignRequest populates the 4 X-Gian-* Ed25519 headers on req using a fresh nonce and timestamp.
func SignRequest(req *http.Request, deviceID string, priv ed25519.PrivateKey, body []byte, now time.Time) error {
	nonce, err := GenerateNonce()
	if err != nil {
		return err
	}
	ts := strconv.FormatInt(now.UTC().Unix(), 10)
	return SignRequestWithParams(req, deviceID, priv, body, ts, nonce)
}

// SignRequestWithParams signs req using explicit timestamp and nonce values, matching
// Gian-IM's SignRequestWithParams byte-for-byte.
func SignRequestWithParams(req *http.Request, deviceID string, priv ed25519.PrivateKey, body []byte, ts, nonce string) error {
	if req == nil || req.URL == nil {
		return errors.New("im: nil request or URL")
	}
	if strings.TrimSpace(deviceID) == "" {
		return errors.New("im: deviceID is required for signing")
	}
	if len(priv) != ed25519.PrivateKeySize {
		return errors.New("im: invalid ed25519 private key length")
	}
	canonical := BuildCanonicalString(req.Method, req.URL.RequestURI(), ts, nonce, BodySHA256Hex(body))
	sig := ed25519.Sign(priv, []byte(canonical))
	req.Header.Set(HeaderDeviceID, deviceID)
	req.Header.Set(HeaderTimestamp, ts)
	req.Header.Set(HeaderNonce, nonce)
	req.Header.Set(HeaderSignature, base64.RawURLEncoding.EncodeToString(sig))
	return nil
}

// VerifyRequestSignature verifies the 4 X-Gian-* headers against pubKey and raw body.
// It checks header presence, timestamp skew (<= 60s), nonce syntax, and Ed25519 signature.
func VerifyRequestSignature(r *http.Request, pubKey ed25519.PublicKey, body []byte, now time.Time) (deviceID string, nonce string, err error) {
	deviceID = strings.TrimSpace(r.Header.Get(HeaderDeviceID))
	tsStr := strings.TrimSpace(r.Header.Get(HeaderTimestamp))
	nonce = strings.TrimSpace(r.Header.Get(HeaderNonce))
	sigStr := strings.TrimSpace(r.Header.Get(HeaderSignature))

	if deviceID == "" || tsStr == "" || nonce == "" || sigStr == "" {
		return "", "", &ServerError{Status: http.StatusUnauthorized, Code: CodeAuthMissingHeaders, Message: "missing authentication headers"}
	}
	ts, parseErr := strconv.ParseInt(tsStr, 10, 64)
	if parseErr != nil {
		return "", "", &ServerError{Status: http.StatusUnauthorized, Code: CodeAuthInvalidTimestamp, Message: "invalid timestamp"}
	}
	if !ValidateNonce(nonce) {
		return "", "", &ServerError{Status: http.StatusUnauthorized, Code: CodeAuthInvalidSignature, Message: "invalid nonce"}
	}
	skew := now.UTC().Unix() - ts
	if skew < 0 {
		skew = -skew
	}
	if skew > TimestampSkewSeconds {
		return "", "", &ServerError{
			Status:  http.StatusUnauthorized,
			Code:    CodeAuthTimestampSkew,
			Message: "timestamp outside allowed skew window",
			Details: map[string]any{"skew_seconds": skew},
		}
	}
	if len(sigStr) != 86 {
		return "", "", &ServerError{Status: http.StatusUnauthorized, Code: CodeAuthInvalidSignature, Message: "invalid signature length"}
	}
	sigBytes, decErr := base64.RawURLEncoding.DecodeString(sigStr)
	if decErr != nil || len(sigBytes) != ed25519.SignatureSize {
		return "", "", &ServerError{Status: http.StatusUnauthorized, Code: CodeAuthInvalidSignature, Message: "invalid signature encoding"}
	}
	canonical := BuildCanonicalString(r.Method, r.URL.RequestURI(), tsStr, nonce, BodySHA256Hex(body))
	if !ed25519.Verify(pubKey, []byte(canonical), sigBytes) {
		return "", "", &ServerError{Status: http.StatusUnauthorized, Code: CodeAuthInvalidSignature, Message: "signature verification failed"}
	}
	return deviceID, nonce, nil
}

// IdentityKeyPair holds an Ed25519 device identity keypair.
// String, GoString, Format, LogValue, and MarshalJSON intentionally redact private key
// bytes so secret material can never leak via %v, %+v, %#v, slog, or JSON (P1-6).
type IdentityKeyPair struct {
	PublicKey  ed25519.PublicKey
	PrivateKey ed25519.PrivateKey
}

// GenerateIdentityKeyPair creates a fresh Ed25519 device keypair.
func GenerateIdentityKeyPair() (IdentityKeyPair, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return IdentityKeyPair{}, fmt.Errorf("im: generate ed25519 keypair: %w", err)
	}
	return IdentityKeyPair{PublicKey: pub, PrivateKey: priv}, nil
}

// PublicKeyBase64URL returns the 43-char unpadded base64url public key.
func (k IdentityKeyPair) PublicKeyBase64URL() string {
	if len(k.PublicKey) != ed25519.PublicKeySize {
		return ""
	}
	return EncodePublicKey(k.PublicKey)
}

func (k IdentityKeyPair) String() string {
	return fmt.Sprintf("IdentityKeyPair{public_key:%q, private_key:[REDACTED]}", k.PublicKeyBase64URL())
}

func (k IdentityKeyPair) GoString() string { return k.String() }

func (k IdentityKeyPair) Format(st fmt.State, verb rune) {
	if verb == 'q' {
		_, _ = fmt.Fprintf(st, "%q", k.String())
		return
	}
	_, _ = io.WriteString(st, k.String())
}

func (k IdentityKeyPair) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("public_key", k.PublicKeyBase64URL()),
		slog.String("private_key", "[REDACTED]"),
	)
}

func (k IdentityKeyPair) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		PublicKey string `json:"public_key"`
	}{
		PublicKey: k.PublicKeyBase64URL(),
	})
}

// --- Profile-Bound Vault Abstraction (P1-6, R2-10) ---

// KeyVault seals and opens sensitive key material bound to a specific profileID.
type KeyVault interface {
	Seal(profileID string, plaintext []byte) ([]byte, error)
	Open(profileID string, ciphertext []byte) ([]byte, error)
}

// AEADKeyVault implements KeyVault using AES-256-GCM with profileID bound as AAD.
type AEADKeyVault struct {
	key []byte // 32 bytes
}

// NewAEADKeyVault constructs an AES-256-GCM KeyVault from a 32-byte master key.
func NewAEADKeyVault(masterKey []byte) (*AEADKeyVault, error) {
	if len(masterKey) != 32 {
		return nil, errors.New("im: master key must be exactly 32 bytes")
	}
	cp := append([]byte(nil), masterKey...)
	return &AEADKeyVault{key: cp}, nil
}

func (v *AEADKeyVault) String() string   { return "AEADKeyVault{[REDACTED]}" }
func (v *AEADKeyVault) GoString() string { return v.String() }
func (v *AEADKeyVault) Format(st fmt.State, _ rune) {
	_, _ = io.WriteString(st, v.String())
}

func (v *AEADKeyVault) Seal(profileID string, plaintext []byte) ([]byte, error) {
	if strings.TrimSpace(profileID) == "" {
		return nil, errors.New("im: profileID is required for vault sealing")
	}
	block, err := aes.NewCipher(v.key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	aad := []byte("gian-im-vault-v1:" + profileID)
	ct := gcm.Seal(nonce, nonce, plaintext, aad)
	return ct, nil
}

func (v *AEADKeyVault) Open(profileID string, ciphertext []byte) ([]byte, error) {
	if strings.TrimSpace(profileID) == "" {
		return nil, errors.New("im: profileID is required for vault opening")
	}
	block, err := aes.NewCipher(v.key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	ns := gcm.NonceSize()
	if len(ciphertext) < ns+gcm.Overhead() {
		return nil, errors.New("im: corrupt vault ciphertext")
	}
	aad := []byte("gian-im-vault-v1:" + profileID)
	plain, err := gcm.Open(nil, ciphertext[:ns], ciphertext[ns:], aad)
	if err != nil {
		return nil, fmt.Errorf("im: vault decrypt failed: %w", err)
	}
	return plain, nil
}

// KeychainCommandRunner abstracts macOS `/usr/bin/security` execution so unit tests
// can verify argv secret hygiene and non-44 fail-closed behavior without touching the real OS Keychain (R2-10).
type KeychainCommandRunner func(name string, args []string, stdin string) (stdout []byte, exitCode int, err error)

const macOSSecurityItemNotFoundExitCode = 44 // errSecItemNotFound

func defaultKeychainRunner(name string, args []string, stdin string) ([]byte, int, error) {
	if testkeychain.Enabled() {
		out, code, err := testkeychain.Run(args, stdin)
		return []byte(out), code, err
	}
	cmd := exec.Command(name, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	err := cmd.Run()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return outBuf.Bytes(), exitErr.ExitCode(), err
		}
		return outBuf.Bytes(), -1, err
	}
	return outBuf.Bytes(), 0, nil
}

// MacOSKeychainVault stores/loads a 32-byte profile-scoped master key in macOS Keychain
// and seals key seeds with AES-256-GCM bound to profileID.
//
// Security invariants (R2-10):
//   - NEVER passes secrets in command-line argv (pipes `add-generic-password` strictly via `security -i` stdin).
//   - NEVER passes `-U` overwrite flag on create and NEVER overwrites an existing key on transient/permission/unknown errors.
//   - Creates a new master key ONLY when lookup explicitly returns exit code 44 (errSecItemNotFound).
type MacOSKeychainVault struct {
	ServiceName string
	Runner      KeychainCommandRunner // Optional test override; defaults to /usr/bin/security.
	mu          sync.Mutex
	cached      map[string]*AEADKeyVault
}

// NewMacOSKeychainVault creates a hardened macOS Keychain-backed KeyVault.
func NewMacOSKeychainVault(serviceName string) *MacOSKeychainVault {
	if strings.TrimSpace(serviceName) == "" {
		serviceName = "io.gian.host.company-im"
	}
	return &MacOSKeychainVault{
		ServiceName: serviceName,
		cached:      make(map[string]*AEADKeyVault),
	}
}

func validateKeychainToken(label, val string) error {
	if strings.TrimSpace(val) == "" || len(val) > 128 {
		return fmt.Errorf("im: invalid keychain %s", label)
	}
	for _, r := range val {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' || r == ':') {
			return fmt.Errorf("im: unsafe character in keychain %s", label)
		}
	}
	return nil
}

func (m *MacOSKeychainVault) ensureProfileVault(profileID string, createIfMissing bool) (*AEADKeyVault, error) {
	if m.Runner == nil && runtime.GOOS != "darwin" {
		return nil, fmt.Errorf("%w: macOS Keychain unavailable on %s", ErrVaultUnavailable, runtime.GOOS)
	}
	if err := validateKeychainToken("service", m.ServiceName); err != nil {
		return nil, err
	}
	if err := validateKeychainToken("profileID", profileID); err != nil {
		return nil, err
	}
	runner := m.Runner
	if runner == nil {
		runner = defaultKeychainRunner
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if v, ok := m.cached[profileID]; ok {
		return v, nil
	}

	account := "profile:" + profileID
	out, exitCode, err := runner("/usr/bin/security", []string{
		"find-generic-password", "-s", m.ServiceName, "-a", account, "-w",
	}, "")
	if err == nil && exitCode == 0 {
		rawKey, decErr := base64.RawURLEncoding.DecodeString(strings.TrimSpace(string(out)))
		if decErr != nil || len(rawKey) != 32 {
			return nil, fmt.Errorf("%w: malformed keychain master key", ErrVaultUnavailable)
		}
		v, err := NewAEADKeyVault(rawKey)
		if err != nil {
			return nil, err
		}
		m.cached[profileID] = v
		return v, nil
	}

	// R2-10: NEVER overwrite or replace on transient, permission, locked-keychain, or unknown errors!
	// Only proceed to create on confirmed errSecItemNotFound (exit code 44).
	if exitCode != macOSSecurityItemNotFoundExitCode {
		return nil, fmt.Errorf("%w: keychain lookup failed (exit=%d)", ErrVaultUnavailable, exitCode)
	}
	if !createIfMissing {
		return nil, fmt.Errorf("%w: keychain entry not found", ErrVaultUnavailable)
	}

	newKey := make([]byte, 32)
	if _, rerr := rand.Read(newKey); rerr != nil {
		return nil, rerr
	}
	encoded := base64.RawURLEncoding.EncodeToString(newKey)

	// R2-10: Pipe command strictly via stdin (`security -i`) so the secret NEVER appears in process argv!
	// Deliberately omit `-U` so an existing item can never be clobbered even under race.
	stdinCmd := fmt.Sprintf("add-generic-password -s %s -a %s -w %s\n", m.ServiceName, account, encoded)
	_, addCode, addErr := runner("/usr/bin/security", []string{"-i"}, stdinCmd)
	if addErr != nil || addCode != 0 {
		return nil, fmt.Errorf("%w: keychain store failed (exit=%d)", ErrVaultUnavailable, addCode)
	}

	v, err := NewAEADKeyVault(newKey)
	if err != nil {
		return nil, err
	}
	m.cached[profileID] = v
	return v, nil
}

func (m *MacOSKeychainVault) Seal(profileID string, plaintext []byte) ([]byte, error) {
	v, err := m.ensureProfileVault(profileID, true)
	if err != nil {
		return nil, err
	}
	return v.Seal(profileID, plaintext)
}

func (m *MacOSKeychainVault) Open(profileID string, ciphertext []byte) ([]byte, error) {
	v, err := m.ensureProfileVault(profileID, false)
	if err != nil {
		return nil, err
	}
	return v.Open(profileID, ciphertext)
}

// KeyStore persists and loads the device's Ed25519 keypair.
type KeyStore interface {
	Load() (IdentityKeyPair, error)
	Save(pair IdentityKeyPair) error
	Delete() error
}

// KeyStoreReadinessChecker is optionally implemented by KeyStore backends to
// verify local vault and filesystem availability before burning a remote
// one-time enrollment code.
type KeyStoreReadinessChecker interface {
	CheckReady() error
}

// DeriveDataDirProfileID returns a deterministic, Keychain-safe profile ID
// scoped to the canonical data directory so concurrent instances on the same
// host never collide on a shared Keychain account.
func DeriveDataDirProfileID(dataDir string) string {
	clean := strings.TrimSpace(dataDir)
	if clean == "" {
		return "default"
	}
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		clean = resolved
	}
	clean = normalizeMacOSSystemPrefix(filepath.Clean(clean))
	sum := sha256.Sum256([]byte(clean))
	return "dir-" + hex.EncodeToString(sum[:8])
}

// storedSealedKeyFile is the vault-wrapped on-disk representation stored strictly with mode 0600.
// Plaintext private key seeds are NEVER written to disk (P1-6).
type storedSealedKeyFile struct {
	Version       int    `json:"version"`
	Algorithm     string `json:"algorithm"`
	ProfileID     string `json:"profile_id"`
	PublicKey     string `json:"public_key"`
	SealedSeedB64 string `json:"sealed_seed_b64url"`
}

// FileKeyStoreOptions configures a hardened, vault-wrapped, deep-symlink-confined FileKeyStore.
type FileKeyStoreOptions struct {
	Path      string
	ProfileID string
	Vault     KeyVault
	// TrustedRoot optionally anchors descriptor-relative traversal (os.OpenRoot) to a
	// specific parent directory (e.g. GIAN_DATA_DIR). When omitted, traversal walks every
	// ancestor from "/" with zero symlink following (normalizing only macOS /var & /tmp).
	TrustedRoot string
}

// FileKeyStore stores the vault-sealed Ed25519 seed in a 0600 owner-only file using
// step-by-step descriptor-relative os.OpenRoot / O_NOFOLLOW traversal across EVERY
// ancestor directory, owner/mode checks, atomic rename inside the confined root, and
// descriptor-relative parent directory fsync (P1-6, R2-09).
type FileKeyStore struct {
	mu          sync.Mutex
	path        string
	profileID   string
	vault       KeyVault
	trustedRoot string
}

// NewFileKeyStore creates a hardened FileKeyStore using MacOSKeychainVault.
func NewFileKeyStore(path string) *FileKeyStore {
	return NewFileKeyStoreWithOptions(FileKeyStoreOptions{
		Path:      path,
		ProfileID: "default",
		Vault:     NewMacOSKeychainVault(""),
	})
}

// NewFileKeyStoreWithOptions creates a FileKeyStore with explicit profile binding, KeyVault, and TrustedRoot.
func NewFileKeyStoreWithOptions(opts FileKeyStoreOptions) *FileKeyStore {
	profile := strings.TrimSpace(opts.ProfileID)
	if profile == "" {
		profile = "default"
	}
	return &FileKeyStore{
		path:        opts.Path,
		profileID:   profile,
		vault:       opts.Vault,
		trustedRoot: strings.TrimSpace(opts.TrustedRoot),
	}
}

// Path returns the backing key file path.
func (s *FileKeyStore) Path() string { return s.path }

// ProfileID returns the bound KeyVault profile identifier.
func (s *FileKeyStore) ProfileID() string { return s.profileID }

// CheckReady verifies that the backing KeyVault is configured and able to seal
// material for this profile, and that the confined key directory is accessible
// and writable without symlink violations.
func (s *FileKeyStore) CheckReady() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.vault == nil {
		return ErrVaultUnavailable
	}
	if _, err := s.vault.Seal(s.profileID, []byte("gian-im-preflight")); err != nil {
		return fmt.Errorf("im: vault preflight failed: %w", err)
	}
	root, base, err := s.openConfinedLeafDir(true)
	if err != nil {
		return err
	}
	defer root.Close()

	if linfo, lerr := root.Lstat(base); lerr == nil && linfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: destination key file is a symlink", ErrUnsafeKeyPath)
	}
	nonce, err := GenerateNonce()
	if err != nil {
		return err
	}
	probeName := ".gian-im-preflight-" + nonce + ".tmp"
	f, err := root.OpenFile(probeName, os.O_CREATE|os.O_EXCL|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return fmt.Errorf("im: key directory not writable: %w", err)
	}
	_ = f.Close()
	_ = root.Remove(probeName)
	return nil
}

// hasParentTraversalSegment reports whether a raw (uncleaned) path contains any ".."
// segment, defeating ancestor traversal or symlink folding before filepath.Clean (P1-4).
func hasParentTraversalSegment(raw string) bool {
	if raw == "" {
		return false
	}
	for _, part := range strings.FieldsFunc(raw, func(r rune) bool {
		return r == '/' || r == '\\'
	}) {
		if part == ".." {
			return true
		}
	}
	return false
}

// walkConfinedPath steps through each path component under startRoot using Lstat +
// os.OpenRoot, rejecting ANY symlink or parent traversal segment at every level.
func walkConfinedPath(startRoot *os.Root, relDir string, create bool) (*os.Root, error) {
	if relDir == "" || relDir == "." {
		return startRoot, nil
	}
	if relDir == ".." || strings.HasPrefix(relDir, ".."+string(filepath.Separator)) {
		_ = startRoot.Close()
		return nil, fmt.Errorf("%w: invalid relative directory", ErrUnsafeKeyPath)
	}
	curRoot := startRoot
	for _, comp := range strings.Split(relDir, string(filepath.Separator)) {
		if comp == "" || comp == "." {
			continue
		}
		if comp == ".." {
			_ = curRoot.Close()
			return nil, fmt.Errorf("%w: parent traversal segment forbidden", ErrUnsafeKeyPath)
		}
		info, lerr := curRoot.Lstat(comp)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				if !create {
					_ = curRoot.Close()
					return nil, ErrKeyNotFound
				}
				if mkErr := curRoot.Mkdir(comp, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
					_ = curRoot.Close()
					return nil, fmt.Errorf("im: mkdir %q: %w", comp, mkErr)
				}
				info, lerr = curRoot.Lstat(comp)
			}
			if lerr != nil {
				_ = curRoot.Close()
				return nil, fmt.Errorf("%w: lstat component %q: %v", ErrUnsafeKeyPath, comp, lerr)
			}
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			_ = curRoot.Close()
			return nil, fmt.Errorf("%w: symlink or non-directory at component %q", ErrUnsafeKeyPath, comp)
		}
		nextRoot, oerr := curRoot.OpenRoot(comp)
		_ = curRoot.Close()
		if oerr != nil {
			return nil, fmt.Errorf("%w: open confined subdir %q: %v", ErrUnsafeKeyPath, comp, oerr)
		}
		curRoot = nextRoot
	}
	return curRoot, nil
}

// openConfinedLeafDir walks EVERY ancestor directory component from "/" through TrustedRoot
// (if configured) and down to the leaf directory using os.OpenRoot step-by-step with zero
// symlink following and strict parent-traversal rejection (R2-09, P1-4).
func (s *FileKeyStore) openConfinedLeafDir(create bool) (*os.Root, string, error) {
	if strings.TrimSpace(s.path) == "" {
		return nil, "", fmt.Errorf("%w: empty path", ErrUnsafeKeyPath)
	}
	if hasParentTraversalSegment(s.path) {
		return nil, "", fmt.Errorf("%w: parent traversal segment forbidden in key path", ErrUnsafeKeyPath)
	}
	absPath, err := filepath.Abs(filepath.Clean(s.path))
	if err != nil {
		return nil, "", fmt.Errorf("%w: resolve path: %v", ErrUnsafeKeyPath, err)
	}
	base := filepath.Base(absPath)
	if base == "" || base == "." || base == ".." || strings.ContainsRune(base, filepath.Separator) {
		return nil, "", fmt.Errorf("%w: invalid key filename", ErrUnsafeKeyPath)
	}
	absPath = normalizeMacOSSystemPrefix(absPath)
	leafDir := filepath.Dir(absPath)

	slash := string(filepath.Separator)
	fsRoot, err := os.OpenRoot(slash)
	if err != nil {
		return nil, "", fmt.Errorf("im: open filesystem root: %w", err)
	}

	if s.trustedRoot != "" {
		if hasParentTraversalSegment(s.trustedRoot) {
			_ = fsRoot.Close()
			return nil, "", fmt.Errorf("%w: parent traversal segment forbidden in trusted root", ErrUnsafeKeyPath)
		}
		absRoot, err := filepath.Abs(filepath.Clean(s.trustedRoot))
		if err != nil {
			_ = fsRoot.Close()
			return nil, "", fmt.Errorf("%w: resolve trusted root: %v", ErrUnsafeKeyPath, err)
		}
		absRoot = normalizeMacOSSystemPrefix(absRoot)

		// Verify target file path is strictly inside TrustedRoot (defeats /root vs /root-evil and ancestor escape).
		relFile, err := filepath.Rel(absRoot, absPath)
		if err != nil || relFile == "." || relFile == ".." || strings.HasPrefix(relFile, ".."+slash) {
			_ = fsRoot.Close()
			return nil, "", fmt.Errorf("%w: key path escapes trusted root", ErrUnsafeKeyPath)
		}
		relDir, err := filepath.Rel(absRoot, leafDir)
		if err != nil || relDir == ".." || strings.HasPrefix(relDir, ".."+slash) {
			_ = fsRoot.Close()
			return nil, "", fmt.Errorf("%w: key directory escapes trusted root", ErrUnsafeKeyPath)
		}

		// Walk EVERY ancestor of TrustedRoot from "/" rejecting ANY symlink along TrustedRoot itself (P1-4).
		rootRelFromSlash, err := filepath.Rel(slash, absRoot)
		if err != nil {
			_ = fsRoot.Close()
			return nil, "", fmt.Errorf("%w: invalid trusted root: %v", ErrUnsafeKeyPath, err)
		}
		trustedHandle, err := walkConfinedPath(fsRoot, rootRelFromSlash, false)
		if err != nil {
			if errors.Is(err, ErrKeyNotFound) && create {
				return nil, "", fmt.Errorf("%w: trusted root does not exist", ErrUnsafeKeyPath)
			}
			return nil, "", err
		}

		// Now walk from the verified TrustedRoot handle down to leafDir.
		leafHandle, err := walkConfinedPath(trustedHandle, relDir, create)
		if err != nil {
			return nil, "", err
		}
		return leafHandle, base, nil
	}

	relFromSlash, err := filepath.Rel(slash, leafDir)
	if err != nil {
		_ = fsRoot.Close()
		return nil, "", fmt.Errorf("%w: invalid key directory: %v", ErrUnsafeKeyPath, err)
	}
	leafHandle, err := walkConfinedPath(fsRoot, relFromSlash, create)
	if err != nil {
		return nil, "", err
	}
	return leafHandle, base, nil
}

// normalizeMacOSSystemPrefix resolves ONLY macOS's standard root symlinks
// (/var -> /private/var and /tmp -> /private/tmp) so t.TempDir() works cleanly
// while rejecting every user-created symlink anywhere below!
func normalizeMacOSSystemPrefix(p string) string {
	if runtime.GOOS != "darwin" {
		return p
	}
	if p == "/var" || strings.HasPrefix(p, "/var/") {
		return "/private" + p
	}
	if p == "/tmp" || strings.HasPrefix(p, "/tmp/") {
		return "/private" + p
	}
	return p
}

func verifyOwnedFile0600(info os.FileInfo) error {
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%w: key file is not a regular file", ErrUnsafeKeyPath)
	}
	if info.Mode().Perm() != 0o600 {
		return fmt.Errorf("%w: expected 0600 permissions, got %04o", ErrUnsafeKeyPath, info.Mode().Perm())
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		if int(st.Uid) != os.Getuid() {
			return fmt.Errorf("%w: key file owner uid %d does not match process uid %d", ErrUnsafeKeyPath, st.Uid, os.Getuid())
		}
	}
	return nil
}

func fsyncRootDir(root *os.Root) error {
	df, err := root.Open(".")
	if err != nil {
		return err
	}
	syncErr := df.Sync()
	closeErr := df.Close()
	if syncErr != nil {
		return syncErr
	}
	return closeErr
}

func (s *FileKeyStore) Load() (IdentityKeyPair, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.vault == nil {
		return IdentityKeyPair{}, ErrVaultUnavailable
	}
	root, base, err := s.openConfinedLeafDir(false)
	if err != nil {
		return IdentityKeyPair{}, err
	}
	defer root.Close()

	linfo, err := root.Lstat(base)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return IdentityKeyPair{}, ErrKeyNotFound
		}
		return IdentityKeyPair{}, fmt.Errorf("im: lstat key file: %w", err)
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return IdentityKeyPair{}, fmt.Errorf("%w: key file is a symlink", ErrUnsafeKeyPath)
	}
	if err := verifyOwnedFile0600(linfo); err != nil {
		return IdentityKeyPair{}, err
	}

	f, err := root.OpenFile(base, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return IdentityKeyPair{}, ErrKeyNotFound
		}
		return IdentityKeyPair{}, fmt.Errorf("im: open key file: %w", err)
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return IdentityKeyPair{}, fmt.Errorf("im: stat open key file: %w", err)
	}
	if err := verifyOwnedFile0600(finfo); err != nil {
		return IdentityKeyPair{}, err
	}

	raw, err := io.ReadAll(io.LimitReader(f, 64*1024))
	if err != nil {
		return IdentityKeyPair{}, fmt.Errorf("im: read key file: %w", err)
	}
	var doc storedSealedKeyFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		return IdentityKeyPair{}, fmt.Errorf("im: decode key file: %w", err)
	}
	if doc.Version != 2 || doc.Algorithm != "ed25519-sealed" || doc.SealedSeedB64 == "" {
		return IdentityKeyPair{}, errors.New("im: unsupported or unsealed key file format")
	}
	if doc.ProfileID != s.profileID {
		return IdentityKeyPair{}, errors.New("im: key file profile_id mismatch")
	}
	sealed, err := base64.RawURLEncoding.DecodeString(doc.SealedSeedB64)
	if err != nil {
		return IdentityKeyPair{}, errors.New("im: corrupt sealed seed encoding")
	}
	seed, err := s.vault.Open(s.profileID, sealed)
	if err != nil {
		return IdentityKeyPair{}, err
	}
	defer func() {
		for i := range seed {
			seed[i] = 0
		}
	}()
	if len(seed) != ed25519.SeedSize {
		return IdentityKeyPair{}, errors.New("im: corrupt ed25519 seed size")
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	if doc.PublicKey != "" && doc.PublicKey != EncodePublicKey(pub) {
		return IdentityKeyPair{}, errors.New("im: key file public key mismatch")
	}
	return IdentityKeyPair{PublicKey: pub, PrivateKey: priv}, nil
}

func (s *FileKeyStore) Save(pair IdentityKeyPair) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.vault == nil {
		return ErrVaultUnavailable
	}
	if len(pair.PrivateKey) != ed25519.PrivateKeySize {
		return errors.New("im: invalid private key size")
	}
	pub := pair.PrivateKey.Public().(ed25519.PublicKey)
	sealed, err := s.vault.Seal(s.profileID, pair.PrivateKey.Seed())
	if err != nil {
		return fmt.Errorf("im: seal key seed: %w", err)
	}

	root, base, err := s.openConfinedLeafDir(true)
	if err != nil {
		return err
	}
	defer root.Close()

	if linfo, lerr := root.Lstat(base); lerr == nil && linfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: destination key file is a symlink", ErrUnsafeKeyPath)
	}

	doc := storedSealedKeyFile{
		Version:       2,
		Algorithm:     "ed25519-sealed",
		ProfileID:     s.profileID,
		PublicKey:     EncodePublicKey(pub),
		SealedSeedB64: base64.RawURLEncoding.EncodeToString(sealed),
	}
	payload, err := json.Marshal(doc)
	if err != nil {
		return fmt.Errorf("im: marshal key file: %w", err)
	}

	nonce, err := GenerateNonce()
	if err != nil {
		return err
	}
	tmpName := ".gian-im-key-" + nonce + ".tmp"
	tmpFile, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return fmt.Errorf("im: create confined temp key file: %w", err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpName)
		}
	}()

	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("im: chmod temp key file: %w", err)
	}
	if _, err := tmpFile.Write(payload); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("im: write temp key file: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("im: sync temp key file: %w", err)
	}
	if finfo, ferr := tmpFile.Stat(); ferr != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("im: stat temp key file: %w", ferr)
	} else if err := verifyOwnedFile0600(finfo); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("im: close temp key file: %w", err)
	}

	// R2-09: Descriptor-relative atomic rename + parent directory fsync inside os.Root!
	if err := root.Rename(tmpName, base); err != nil {
		return fmt.Errorf("im: confined rename key file: %w", err)
	}
	cleanup = false
	if err := fsyncRootDir(root); err != nil {
		return fmt.Errorf("im: fsync confined key dir: %w", err)
	}
	return nil
}

func (s *FileKeyStore) Delete() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	root, base, err := s.openConfinedLeafDir(false)
	if err != nil {
		if errors.Is(err, ErrKeyNotFound) {
			return nil
		}
		return err
	}
	defer root.Close()
	if err := root.Remove(base); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("im: remove key file: %w", err)
	}
	_ = fsyncRootDir(root)
	return nil
}

// MemoryKeyStore is an in-memory KeyStore suitable for tests and ephemeral instances.
type MemoryKeyStore struct {
	mu        sync.RWMutex
	has       bool
	pair      IdentityKeyPair
	deleteErr error
}

func NewMemoryKeyStore() *MemoryKeyStore {
	return &MemoryKeyStore{}
}

// SetDeleteErrorForTest injects a failure on Delete() for crash-recovery testing (P1-7).
func (m *MemoryKeyStore) SetDeleteErrorForTest(err error) {
	m.mu.Lock()
	m.deleteErr = err
	m.mu.Unlock()
}

func (m *MemoryKeyStore) Load() (IdentityKeyPair, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if !m.has {
		return IdentityKeyPair{}, ErrKeyNotFound
	}
	pub := append(ed25519.PublicKey(nil), m.pair.PublicKey...)
	priv := append(ed25519.PrivateKey(nil), m.pair.PrivateKey...)
	return IdentityKeyPair{PublicKey: pub, PrivateKey: priv}, nil
}

func (m *MemoryKeyStore) Save(pair IdentityKeyPair) error {
	if len(pair.PrivateKey) != ed25519.PrivateKeySize {
		return errors.New("im: invalid private key size")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	pub := pair.PrivateKey.Public().(ed25519.PublicKey)
	m.pair = IdentityKeyPair{
		PublicKey:  append(ed25519.PublicKey(nil), pub...),
		PrivateKey: append(ed25519.PrivateKey(nil), pair.PrivateKey...),
	}
	m.has = true
	return nil
}

func (m *MemoryKeyStore) Delete() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.deleteErr != nil {
		return m.deleteErr
	}
	m.pair = IdentityKeyPair{}
	m.has = false
	return nil
}
