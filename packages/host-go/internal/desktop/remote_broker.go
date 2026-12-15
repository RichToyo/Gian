package desktop

import (
	"context"
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

const (
	RemoteBrokerPath            = "/v1/remote-identity"
	remoteBrokerMaxRequestBytes = 8 * 1024
	// Exact 16 KiB response cap matching packages/host/src/remote/identity-broker.ts.
	remoteBrokerMaxRespBytes = 16 * 1024
	remoteBrokerTimeout      = 5 * time.Second
)

// ECDSAPublicKeyJWK represents the P-256 public key returned by ensure / controller.ensure.
type ECDSAPublicKeyJWK struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

// IdentityResult is returned by ensure and controller.ensure.
type IdentityResult struct {
	PublicKey   ECDSAPublicKeyJWK `json:"public_key"`
	Fingerprint string            `json:"fingerprint"`
}

// RemoteAccountCredential matches packages/shared/src/remote-account.ts verbatim.
type RemoteAccountCredential struct {
	Role              string `json:"role"`
	ServerOrigin      string `json:"serverOrigin"`
	ServerFingerprint string `json:"serverFingerprint"`
	InstallationID    string `json:"installationId"`
	AccountID         string `json:"accountId"`
	AccountLogin      string `json:"accountLogin"`
	Token             string `json:"token"`
	ExpiresAt         int64  `json:"expiresAt"`
}

// RemoteBrokerClient calls Electron's Remote Identity & Translation Key UDS broker
// (GIAN_DESKTOP_REMOTE_BROKER_SOCKET -> POST /v1/remote-identity).
type RemoteBrokerClient struct {
	socketPath string
	client     *http.Client
}

// NewRemoteBrokerClient creates a client for the Remote Identity & Translation Key Broker.
// When socketPath is empty, all calls fail cleanly with ErrBrokerUnavailable.
func NewRemoteBrokerClient(socketPath string) *RemoteBrokerClient {
	trimmed := strings.TrimSpace(socketPath)
	var client *http.Client
	if trimmed != "" {
		client = newUnixHTTPClient(trimmed, remoteBrokerTimeout)
	}
	return &RemoteBrokerClient{
		socketPath: trimmed,
		client:     client,
	}
}

// Available reports whether the broker socket path is configured.
func (c *RemoteBrokerClient) Available() bool {
	return c != nil && c.socketPath != ""
}

func (c *RemoteBrokerClient) callRaw(ctx context.Context, payload map[string]any) (map[string]json.RawMessage, error) {
	if c == nil {
		return nil, ErrBrokerUnavailable
	}
	if err := validateNonEmptySocket(c.socketPath); err != nil {
		return nil, err
	}
	res, err := postUnixJSON(ctx, c.client, "remote", RemoteBrokerPath, payload, remoteBrokerMaxRequestBytes, remoteBrokerMaxRespBytes)
	if err != nil {
		return nil, err
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, parseSimpleBrokerError("remote", res.StatusCode, res.Body)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(res.Body, &fields); err != nil || fields == nil {
		return nil, fmt.Errorf("desktop remote broker: invalid JSON response")
	}
	return fields, nil
}

func expectOKTrue(fields map[string]json.RawMessage, op string) error {
	raw, ok := fields["ok"]
	if !ok {
		return fmt.Errorf("desktop remote broker %s: missing ok field", op)
	}
	var flag bool
	if err := json.Unmarshal(raw, &flag); err != nil || !flag {
		return fmt.Errorf("desktop remote broker %s: expected ok=true", op)
	}
	return nil
}

// validateP256JWK strictly validates ECDSA P-256 JWK fields (kty=="EC", crv=="P-256",
// exact 32-byte base64url X and Y coordinates lying on the NIST P-256 curve).
func validateP256JWK(jwk ECDSAPublicKeyJWK) error {
	if jwk.Kty != "EC" || jwk.Crv != "P-256" {
		return fmt.Errorf("unsupported JWK kty=%q crv=%q (expected EC/P-256)", jwk.Kty, jwk.Crv)
	}
	xBytes, err := base64.RawURLEncoding.DecodeString(jwk.X)
	if err != nil || len(xBytes) != 32 {
		return fmt.Errorf("invalid P-256 JWK x coordinate")
	}
	yBytes, err := base64.RawURLEncoding.DecodeString(jwk.Y)
	if err != nil || len(yBytes) != 32 {
		return fmt.Errorf("invalid P-256 JWK y coordinate")
	}
	uncompressed := make([]byte, 65)
	uncompressed[0] = 0x04
	copy(uncompressed[1:33], xBytes)
	copy(uncompressed[33:65], yBytes)
	if _, err := ecdh.P256().NewPublicKey(uncompressed); err != nil {
		return fmt.Errorf("P-256 JWK point is not on curve: %w", err)
	}
	return nil
}

// canonicalP256Fingerprint matches packages/desktop/src/remote-identity-broker.ts:138,216-222:
// SHA-256 hex digest of {"crv":...,"kty":...,"x":...,"y":...} in exact key order.
func canonicalP256Fingerprint(jwk ECDSAPublicKeyJWK) (string, error) {
	type canonicalJWK struct {
		Crv string `json:"crv"`
		Kty string `json:"kty"`
		X   string `json:"x"`
		Y   string `json:"y"`
	}
	raw, err := json.Marshal(canonicalJWK{
		Crv: jwk.Crv,
		Kty: jwk.Kty,
		X:   jwk.X,
		Y:   jwk.Y,
	})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

func decodeIdentityResult(fields map[string]json.RawMessage, op string) (IdentityResult, error) {
	pkRaw, hasPK := fields["public_key"]
	fpRaw, hasFP := fields["fingerprint"]
	if !hasPK || !hasFP {
		return IdentityResult{}, fmt.Errorf("desktop remote broker %s: missing public_key or fingerprint", op)
	}
	var res IdentityResult
	if err := json.Unmarshal(pkRaw, &res.PublicKey); err != nil {
		return IdentityResult{}, fmt.Errorf("desktop remote broker %s: invalid public_key: %w", op, err)
	}
	if err := validateP256JWK(res.PublicKey); err != nil {
		return IdentityResult{}, fmt.Errorf("desktop remote broker %s: %w", op, err)
	}
	if err := json.Unmarshal(fpRaw, &res.Fingerprint); err != nil {
		return IdentityResult{}, fmt.Errorf("desktop remote broker %s: invalid fingerprint: %w", op, err)
	}
	if !isLowerHex64(res.Fingerprint) {
		return IdentityResult{}, fmt.Errorf("desktop remote broker %s: fingerprint must be 64-char lowercase hex", op)
	}
	expectedFP, err := canonicalP256Fingerprint(res.PublicKey)
	if err != nil || res.Fingerprint != expectedFP {
		return IdentityResult{}, fmt.Errorf("desktop remote broker %s: fingerprint does not match canonical P-256 JWK", op)
	}
	return res, nil
}

func decodeSignature(fields map[string]json.RawMessage, op string) (string, error) {
	sigRaw, ok := fields["signature"]
	if !ok {
		return "", fmt.Errorf("desktop remote broker %s: missing signature", op)
	}
	var sig string
	if err := json.Unmarshal(sigRaw, &sig); err != nil || strings.TrimSpace(sig) == "" {
		return "", fmt.Errorf("desktop remote broker %s: empty or invalid signature", op)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil || len(decoded) != 64 {
		return "", fmt.Errorf("desktop remote broker %s: signature must be 64-byte base64url P-256 signature", op)
	}
	return sig, nil
}

func decodeNullableStringField(fields map[string]json.RawMessage, key, op string) (*string, error) {
	raw, ok := fields[key]
	if !ok {
		return nil, fmt.Errorf("desktop remote broker %s: missing %s field", op, key)
	}
	if strings.TrimSpace(string(raw)) == "null" {
		return nil, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil, fmt.Errorf("desktop remote broker %s: invalid %s field: %w", op, key, err)
	}
	if s == "" {
		return nil, nil
	}
	return &s, nil
}

func validateRemoteAccount(raw json.RawMessage, expectedOrigin, expectedRole string) (*RemoteAccountCredential, error) {
	if strings.TrimSpace(string(raw)) == "null" {
		return nil, nil
	}
	var acc RemoteAccountCredential
	if err := json.Unmarshal(raw, &acc); err != nil {
		return nil, fmt.Errorf("invalid account object: %w", err)
	}
	if (acc.Role != "host" && acc.Role != "controller") ||
		strings.TrimSpace(acc.ServerOrigin) == "" ||
		strings.TrimSpace(acc.InstallationID) == "" ||
		strings.TrimSpace(acc.AccountID) == "" ||
		strings.TrimSpace(acc.AccountLogin) == "" ||
		strings.TrimSpace(acc.Token) == "" ||
		acc.ExpiresAt <= 0 {
		return nil, fmt.Errorf("incomplete account credential fields")
	}
	if acc.ServerOrigin != expectedOrigin || acc.Role != expectedRole {
		return nil, fmt.Errorf("account credential origin/role mismatch (got %q/%q, want %q/%q)", acc.ServerOrigin, acc.Role, expectedOrigin, expectedRole)
	}
	if !isLowerHex64(acc.ServerFingerprint) {
		return nil, fmt.Errorf("account serverFingerprint must be 64-char lowercase hex")
	}
	return &acc, nil
}

func isLowerHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := range len(s) {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// Ensure ensures the Host's ECDSA P-256 identity key exists and returns its public JWK and fingerprint.
func (c *RemoteBrokerClient) Ensure(ctx context.Context) (IdentityResult, error) {
	fields, err := c.callRaw(ctx, map[string]any{"op": "ensure"})
	if err != nil {
		return IdentityResult{}, err
	}
	return decodeIdentityResult(fields, "ensure")
}

// Sign signs base64url-encoded bytes using the Host's ECDSA P-256 key.
func (c *RemoteBrokerClient) Sign(ctx context.Context, bytesB64 string) (string, error) {
	fields, err := c.callRaw(ctx, map[string]any{"op": "sign", "bytes_b64": bytesB64})
	if err != nil {
		return "", err
	}
	return decodeSignature(fields, "sign")
}

// SecretGet retrieves the safeStorage-wrapped refresh secret (nil if unset).
func (c *RemoteBrokerClient) SecretGet(ctx context.Context) (*string, error) {
	fields, err := c.callRaw(ctx, map[string]any{"op": "secret.get"})
	if err != nil {
		return nil, err
	}
	return decodeNullableStringField(fields, "refresh_secret", "secret.get")
}

// SecretSet stores the safeStorage-wrapped refresh secret.
func (c *RemoteBrokerClient) SecretSet(ctx context.Context, refreshSecret string) error {
	fields, err := c.callRaw(ctx, map[string]any{"op": "secret.set", "refresh_secret": refreshSecret})
	if err != nil {
		return err
	}
	return expectOKTrue(fields, "secret.set")
}

// ControllerEnsure ensures a scoped controller ECDSA P-256 identity exists.
func (c *RemoteBrokerClient) ControllerEnsure(ctx context.Context, scope string) (IdentityResult, error) {
	fields, err := c.callRaw(ctx, map[string]any{"op": "controller.ensure", "scope": scope})
	if err != nil {
		return IdentityResult{}, err
	}
	return decodeIdentityResult(fields, "controller.ensure")
}

// ControllerSign signs base64url bytes under the scoped controller identity.
func (c *RemoteBrokerClient) ControllerSign(ctx context.Context, scope, bytesB64 string) (string, error) {
	fields, err := c.callRaw(ctx, map[string]any{"op": "controller.sign", "scope": scope, "bytes_b64": bytesB64})
	if err != nil {
		return "", err
	}
	return decodeSignature(fields, "controller.sign")
}

// AccountGet retrieves and validates a stored remote account credential (nil if unset).
func (c *RemoteBrokerClient) AccountGet(ctx context.Context, origin, role string) (*RemoteAccountCredential, error) {
	fields, err := c.callRaw(ctx, map[string]any{"op": "account.get", "origin": origin, "role": role})
	if err != nil {
		return nil, err
	}
	raw, ok := fields["account"]
	if !ok {
		return nil, fmt.Errorf("desktop remote broker account.get: missing account field")
	}
	acc, err := validateRemoteAccount(raw, origin, role)
	if err != nil {
		return nil, fmt.Errorf("desktop remote broker account.get: %w", err)
	}
	return acc, nil
}

// AccountSet persists or clears a stored remote account credential.
func (c *RemoteBrokerClient) AccountSet(ctx context.Context, origin, role string, account *RemoteAccountCredential) error {
	fields, err := c.callRaw(ctx, map[string]any{"op": "account.set", "origin": origin, "role": role, "account": account})
	if err != nil {
		return err
	}
	return expectOKTrue(fields, "account.set")
}

// TranslationKeyGet retrieves the macOS safeStorage-encrypted OpenAI translation key (nil if unset).
func (c *RemoteBrokerClient) TranslationKeyGet(ctx context.Context) (*string, error) {
	fields, err := c.callRaw(ctx, map[string]any{"op": "translation-key.get"})
	if err != nil {
		return nil, err
	}
	return decodeNullableStringField(fields, "key", "translation-key.get")
}

// TranslationKeySet stores or clears (nil) the OpenAI translation key.
// Enforces 1..4096 chars with no CR/LF before dispatching over the socket.
func (c *RemoteBrokerClient) TranslationKeySet(ctx context.Context, key *string) error {
	if key != nil {
		if len(*key) < 1 || len(*key) > 4096 || strings.ContainsAny(*key, "\r\n") {
			return fmt.Errorf("%w: invalid translation key", errInvalidArgument)
		}
	}
	fields, err := c.callRaw(ctx, map[string]any{"op": "translation-key.set", "key": key})
	if err != nil {
		return err
	}
	return expectOKTrue(fields, "translation-key.set")
}
