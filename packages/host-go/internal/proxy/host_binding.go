package proxy

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"regexp"
	"unicode/utf16"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
)

const (
	// HostBindingDomain is the versioned domain prefix in the canonical 5-element JSON array.
	HostBindingDomain = "gian.proxy/2.1/session.create/host-binding/v1"
	// EnvHostBindingKey is the child env var carrying the per-proxy-process HMAC key.
	EnvHostBindingKey = config.EnvHostBindingKey
)

var hostBindingProofPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// GenerateHostBindingKey delegates to M1's config.GenerateHostBindingKey (32 random bytes -> 43-char base64url).
func GenerateHostBindingKey() (string, error) {
	return config.GenerateHostBindingKey()
}

// ValidateHostBindingKey verifies key is an exact 43-char unpadded base64url 32-byte key (P2-01).
func ValidateHostBindingKey(key string) error {
	if !hostBindingProofPattern.MatchString(key) {
		return fmt.Errorf("proxy: invalid host binding key length or alphabet")
	}
	raw, err := base64.RawURLEncoding.DecodeString(key)
	if err != nil || len(raw) != 32 {
		return fmt.Errorf("proxy: host binding key must decode to 32 bytes")
	}
	return nil
}

// CanonicalHostBindingPayload returns the exact compact 5-element JSON array bytes
// matching ECMA-262 JSON.stringify([domain, pluginId, sessionId, nativeSessionId, cwd])
// byte-for-byte, including raw UTF-8 U+2028/U+2029 (which Go encoding/json otherwise escapes) (P2-01).
func CanonicalHostBindingPayload(pluginID, sessionID, nativeSessionID, cwd string) ([]byte, error) {
	tuple := [5]string{
		HostBindingDomain,
		pluginID,
		sessionID,
		nativeSessionID,
		cwd,
	}
	var buf bytes.Buffer
	buf.WriteByte('[')
	for i, s := range tuple {
		if i > 0 {
			buf.WriteByte(',')
		}
		writeJSJSONString(&buf, s)
	}
	buf.WriteByte(']')
	return buf.Bytes(), nil
}

// writeJSJSONString encodes s identically to JavaScript's JSON.stringify(s):
// only '"', '\\', and control chars < 0x20 are escaped; U+2028/U+2029 and HTML chars
// '<', '>', '&' are emitted verbatim as UTF-8.
func writeJSJSONString(buf *bytes.Buffer, s string) {
	const hexDigits = "0123456789abcdef"
	buf.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			if r < 0x20 {
				buf.WriteString(`\u00`)
				buf.WriteByte(hexDigits[r>>4])
				buf.WriteByte(hexDigits[r&0x0f])
			} else if r >= 0xd800 && r <= 0xdfff {
				// Lone surrogate encoded as \uXXXX matching ECMA-262 well-formed JSON.stringify.
				buf.WriteString(`\u`)
				buf.WriteByte(hexDigits[(r>>12)&0x0f])
				buf.WriteByte(hexDigits[(r>>8)&0x0f])
				buf.WriteByte(hexDigits[(r>>4)&0x0f])
				buf.WriteByte(hexDigits[r&0x0f])
			} else {
				_ = utf16.IsSurrogate(r)
				buf.WriteRune(r)
			}
		}
	}
	buf.WriteByte('"')
}

// ComputeHostBindingProof calculates base64url(HMAC-SHA256(key=UTF8(hostBindingKey), message=UTF8(canonicalPayload))).
func ComputeHostBindingProof(hostBindingKey, pluginID, sessionID, nativeSessionID, cwd string) (string, error) {
	if err := ValidateHostBindingKey(hostBindingKey); err != nil {
		return "", err
	}
	if pluginID == "" || sessionID == "" || nativeSessionID == "" || cwd == "" {
		return "", fmt.Errorf("proxy: pluginID, sessionID, nativeSessionID, and cwd are required")
	}
	payload, err := CanonicalHostBindingPayload(pluginID, sessionID, nativeSessionID, cwd)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, []byte(hostBindingKey))
	_, _ = mac.Write(payload)
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

// VerifyHostBindingProof verifies proof against the expected HMAC in constant time.
func VerifyHostBindingProof(hostBindingKey, pluginID, sessionID, nativeSessionID, cwd, proof string) bool {
	if !hostBindingProofPattern.MatchString(proof) {
		return false
	}
	expected, err := ComputeHostBindingProof(hostBindingKey, pluginID, sessionID, nativeSessionID, cwd)
	if err != nil {
		return false
	}
	return hmac.Equal([]byte(expected), []byte(proof))
}
