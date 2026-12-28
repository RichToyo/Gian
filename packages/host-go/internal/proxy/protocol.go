package proxy

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Protocol constants per 02-proxy-mcp-im-contract.md Section 1.1.
const (
	ProtocolName   = "gian.proxy"
	JSONRPCVersion = "2.0"

	MaxNDJSONLineBytes   = 16 * 1024 * 1024
	MaxDiffUTF8Bytes     = 8 * 1024 * 1024
	MaxActivityJSONBytes = 1 * 1024 * 1024
	MaxRequestJSONBytes  = 1 * 1024 * 1024
)

// KnownProtocolVersions lists supported protocol versions in host preference order.
var KnownProtocolVersions = []string{"2.3", "2.2", "2.1", "2.0"}

// ProcessScope defines whether a proxy process is shared across sessions or per-session.
type ProcessScope string

const (
	ProcessScopeShared  ProcessScope = "shared"
	ProcessScopeSession ProcessScope = "session"
)

// All 28 declared capability names per 02-proxy-mcp-im-contract.md Section 1.2.
const (
	CapInputLocalFile            = "input.localFile"
	CapInputLocalImage           = "input.localImage"
	CapInputSkill                = "input.skill"
	CapCatalogResolve            = "catalog.resolve"
	CapCatalogModeSemantics      = "catalog.modeSemantics"
	CapSessionRename             = "session.rename"
	CapSessionNativeList         = "session.native.list"
	CapSessionNativeDelete       = "session.native.delete"
	CapSessionReplay             = "session.replay"
	CapSessionCreateForkBoundary = "session.create.forkBoundaries"
	CapSessionCreateHostBinding  = "session.create.hostBindingProof"
	CapSessionFork               = "session.fork"
	CapSessionForkAtTurn         = "session.fork.atTurn"
	CapSidechat                  = "sidechat"
	CapTurnSteer                 = "turn.steer"
	CapInteraction               = "interaction"
	CapEventReasoning            = "event.reasoning"
	CapEventPlan                 = "event.plan"
	CapEventDiff                 = "event.diff"
	CapEventUsage                = "event.usage"
	CapEventStep                 = "event.step"
	CapEventRequest              = "event.request"
	CapIntegrationMCPStreamHTTP  = "integration.mcp.streamableHttp"
	CapRuntimeDiscover           = "runtime.discover"
	CapRuntimeProbe              = "runtime.probe"
	CapRuntimeInstallPlan        = "runtime.install.plan"
	CapCustomizationList         = "customization.list"
	CapAccountQuotaRead          = "account.quota.read"
)

// AllCapabilities is the exact closed set of 28 protocol capability names.
var AllCapabilities = []string{
	CapInputLocalFile,
	CapInputLocalImage,
	CapInputSkill,
	CapCatalogResolve,
	CapCatalogModeSemantics,
	CapSessionRename,
	CapSessionNativeList,
	CapSessionNativeDelete,
	CapSessionReplay,
	CapSessionCreateForkBoundary,
	CapSessionCreateHostBinding,
	CapSessionFork,
	CapSessionForkAtTurn,
	CapSidechat,
	CapTurnSteer,
	CapInteraction,
	CapEventReasoning,
	CapEventPlan,
	CapEventDiff,
	CapEventUsage,
	CapEventStep,
	CapEventRequest,
	CapIntegrationMCPStreamHTTP,
	CapRuntimeDiscover,
	CapRuntimeProbe,
	CapRuntimeInstallPlan,
	CapCustomizationList,
	CapAccountQuotaRead,
}

var knownCapabilitySet = func() map[string]bool {
	m := make(map[string]bool, len(AllCapabilities))
	for _, c := range AllCapabilities {
		m[c] = true
	}
	return m
}()

// ProtocolVersionAtLeast compares major.minor protocol versions (e.g. "2.3" >= "2.2").
func ProtocolVersionAtLeast(actual, minimum string) bool {
	aMaj, aMin, okA := parseProtoVer(actual)
	mMaj, mMin, okM := parseProtoVer(minimum)
	if !okA || !okM {
		return false
	}
	if aMaj != mMaj {
		return aMaj > mMaj
	}
	return aMin >= mMin
}

func parseProtoVer(v string) (int, int, bool) {
	parts := strings.Split(strings.TrimSpace(v), ".")
	if len(parts) != 2 {
		return 0, 0, false
	}
	maj, err1 := strconv.Atoi(parts[0])
	min, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || maj < 0 || min < 0 {
		return 0, 0, false
	}
	return maj, min, true
}

// ValidateCapabilities validates negotiated capability map values and dependencies.
func ValidateCapabilities(caps map[string]int) error {
	for name, version := range caps {
		if !knownCapabilitySet[name] {
			return fmt.Errorf("%w: unknown capability %q", ErrProtocolViolation, name)
		}
		if version < 1 {
			return fmt.Errorf("%w: capability %q must be >= 1, got %d", ErrProtocolViolation, name, version)
		}
	}
	if caps[CapSessionFork] > 0 && caps[CapSessionReplay] == 0 {
		return fmt.Errorf("%w: capability %s requires %s", ErrProtocolViolation, CapSessionFork, CapSessionReplay)
	}
	if caps[CapSessionForkAtTurn] > 0 && caps[CapSessionFork] == 0 {
		return fmt.Errorf("%w: capability %s requires %s", ErrProtocolViolation, CapSessionForkAtTurn, CapSessionFork)
	}
	return nil
}

// ValidateCapabilitiesForVersion checks version gating of capabilities (P1-02).
func ValidateCapabilitiesForVersion(version string, caps map[string]int) error {
	if err := ValidateCapabilities(caps); err != nil {
		return err
	}
	if !ProtocolVersionAtLeast(version, "2.2") {
		for _, c := range []string{CapRuntimeDiscover, CapRuntimeProbe, CapRuntimeInstallPlan} {
			if caps[c] > 0 {
				return fmt.Errorf("%w: capability %s requires protocol >= 2.2 (got %s)", ErrProtocolViolation, c, version)
			}
		}
	}
	if !ProtocolVersionAtLeast(version, "2.3") && caps[CapCustomizationList] > 0 {
		return fmt.Errorf("%w: capability %s requires protocol >= 2.3 (got %s)", ErrProtocolViolation, CapCustomizationList, version)
	}
	return nil
}

// Sidechat method guard sets per Section 1.2.
var sidechatAllowedMethods = map[string]bool{
	"turn.start":          true,
	"turn.interrupt":      true,
	"turn.steer":          true,
	"interaction.respond": true,
	"sidechat.create":     true,
	"sidechat.resume":     true,
	"sidechat.close":      true,
}

var sidechatRejectedMethods = map[string]bool{
	"session.get":     true,
	"session.rename":  true,
	"session.replay":  true,
	"session.close":   true,
	"catalog.resolve": true,
}

// IsSidechatMethodAllowed reports whether method may be invoked on a sidechat stream.
func IsSidechatMethodAllowed(method string) bool {
	if sidechatRejectedMethods[method] {
		return false
	}
	return sidechatAllowedMethods[method]
}

// Standard JSON-RPC 2.0 error codes per Section 1.5.
const (
	RPCParseError     = -32700
	RPCInvalidRequest = -32600
	RPCMethodNotFound = -32601
	RPCInvalidParams  = -32602
	RPCInternalError  = -32603
	RPCDomainError    = -32000
)

// DomainCode is the closed set of 24 canonical proxy domain error codes.
type DomainCode string

const (
	DomainNotInitialized            DomainCode = "NOT_INITIALIZED"
	DomainAlreadyInitialized        DomainCode = "ALREADY_INITIALIZED"
	DomainIncompatibleProtocol      DomainCode = "INCOMPATIBLE_PROTOCOL"
	DomainCapabilityNotSupported    DomainCode = "CAPABILITY_NOT_SUPPORTED"
	DomainSessionNotFound           DomainCode = "SESSION_NOT_FOUND"
	DomainSessionClosed             DomainCode = "SESSION_CLOSED"
	DomainSessionStale              DomainCode = "SESSION_STALE"
	DomainSessionError              DomainCode = "SESSION_ERROR"
	DomainSessionBusy               DomainCode = "SESSION_BUSY"
	DomainTurnNotFound              DomainCode = "TURN_NOT_FOUND"
	DomainInteractionNotFound       DomainCode = "INTERACTION_NOT_FOUND"
	DomainInteractionActionNotFound DomainCode = "INTERACTION_ACTION_NOT_FOUND"
	DomainConfigRequired            DomainCode = "CONFIG_REQUIRED"
	DomainConfigValueInvalid        DomainCode = "CONFIG_VALUE_INVALID"
	DomainConfigBindingInvalid      DomainCode = "CONFIG_BINDING_INVALID"
	DomainNativeSessionNotFound     DomainCode = "NATIVE_SESSION_NOT_FOUND"
	DomainSidechatUnavailable       DomainCode = "SIDECHAT_UNAVAILABLE"
	DomainForkBoundaryUnavailable   DomainCode = "FORK_BOUNDARY_UNAVAILABLE"
	DomainConflict                  DomainCode = "CONFLICT"
	DomainRuntimeUnavailable        DomainCode = "RUNTIME_UNAVAILABLE"
	DomainRuntimeAuthRequired       DomainCode = "RUNTIME_AUTH_REQUIRED"
	DomainRuntimeError              DomainCode = "RUNTIME_ERROR"
	DomainCancelled                 DomainCode = "CANCELLED"
	DomainInternal                  DomainCode = "INTERNAL"
)

// AllDomainCodes lists all 24 closed canonical domain error codes.
var AllDomainCodes = []DomainCode{
	DomainNotInitialized,
	DomainAlreadyInitialized,
	DomainIncompatibleProtocol,
	DomainCapabilityNotSupported,
	DomainSessionNotFound,
	DomainSessionClosed,
	DomainSessionStale,
	DomainSessionError,
	DomainSessionBusy,
	DomainTurnNotFound,
	DomainInteractionNotFound,
	DomainInteractionActionNotFound,
	DomainConfigRequired,
	DomainConfigValueInvalid,
	DomainConfigBindingInvalid,
	DomainNativeSessionNotFound,
	DomainSidechatUnavailable,
	DomainForkBoundaryUnavailable,
	DomainConflict,
	DomainRuntimeUnavailable,
	DomainRuntimeAuthRequired,
	DomainRuntimeError,
	DomainCancelled,
	DomainInternal,
}

var knownDomainCodeSet = func() map[DomainCode]bool {
	m := make(map[DomainCode]bool, len(AllDomainCodes))
	for _, c := range AllDomainCodes {
		m[c] = true
	}
	return m
}()

// IsKnownDomainCode reports whether code is one of the 24 canonical domain error codes.
func IsKnownDomainCode(code DomainCode) bool {
	return knownDomainCodeSet[code]
}

// FaultClass categorizes proxy errors for fault isolation per Section 1.5.
type FaultClass string

const (
	FaultConnection FaultClass = "connection"
	FaultSession    FaultClass = "session"
	FaultRequest    FaultClass = "request"
)

var (
	// ErrProtocolViolation indicates invalid UTF-8, oversized NDJSON line, or schema violation.
	ErrProtocolViolation = errors.New("proxy: protocol violation")
	// ErrProcessExited indicates the proxy child process terminated before replying.
	ErrProcessExited = errors.New("proxy: process exited")
	// ErrNotInitialized indicates an RPC was attempted before initialize succeeded.
	ErrNotInitialized = errors.New("proxy: client not initialized")
	// ErrCapabilityNotSupported indicates the proxy did not advertise the required capability.
	ErrCapabilityNotSupported = errors.New("proxy: capability not supported")
	// ErrSidechatMethodRejected indicates a rejected RPC was called on a sidechat stream.
	ErrSidechatMethodRejected = errors.New("proxy: method not allowed on sidechat stream")
	// ErrPreDispatch indicates local validation or capability checks rejected an RPC before any bytes were sent (P1-05).
	ErrPreDispatch = errors.New("proxy: pre-dispatch validation failed")
)

const maxSafeInteger int64 = 9007199254740991

var (
	// P1-07 (Round 6): General sensitive-key redaction policy matching *_KEY, *_SECRET, *_TOKEN,
	// *_PASSWORD, *_PASSWD, *_CREDENTIAL, *_AUTH, AUTHORIZATION, APIKEY, PRIVATE_KEY, PASSPHRASE,
	// COOKIE, GIAN_* secrets, and camelCase equivalents (*Key, *Auth, etc.) uniformly across both
	// structured JSON/map payloads and textual/KV diagnostics.
	secretKeyNameCore         = `(?:gian_[a-z0-9_]*(?:key|token|secret|password|passwd|cookie|credential|auth)[a-z0-9_]*|[a-z0-9_]+[_-]keys?\b|[a-z0-9]+[_-]auth\b|[a-z0-9]+(?:api|secret|private|access|auth|session|signing|encryption|decryption|tenant|master|client|webhook|bearer|pass|oauth|ssh|hmac|jwt|kms|tls|ssl)keys?\b|apikey|passphrase|authorization|proxy[_-]?authorization|secret|password|passwd|token|cookie|credential)`
	secretCamelKeyNamePattern = regexp.MustCompile(`(?:[a-z0-9](?:Key|Keys|Secret|Token|Password|Passwd|Credential|Auth|Passphrase|Cookie)(?:[A-Z]|$))`)
	textualKVKeySepPattern    = regexp.MustCompile(`\b([A-Za-z][A-Za-z0-9_.-]{0,63})\s*([:=])\s*`)
	textualKVValPattern       = regexp.MustCompile(`^(?:"(?:[^"\\]|\\.)*"|'[^'\r\n]*'|[^\s,;\r\n}\]]+)`)
	genericJSONKVPattern      = regexp.MustCompile(`"([A-Za-z][A-Za-z0-9_.-]{1,63})"\s*:\s*("(?:[^"\\]|\\.)*"|"(?:[^"\\]|\\.)*$|[^\s,}\]]+)`)
	genericEscJSONKVPattern   = regexp.MustCompile(`\\+"([A-Za-z][A-Za-z0-9_.-]{1,63})\\+"\s*:\s*(\\+"(?:[^\\"\\]|\\.)*\\+"|\\+"(?:[^\\"\\]|\\.)*$|[^\s,}\\]\\]+)`)
	secretDigestSchemePattern = regexp.MustCompile(`(?i)\bdigest\s+(?:[a-z0-9_.-]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^\s,;]+)(?:\s*,\s*)?)+`)
	secretAuthHeaderPattern   = regexp.MustCompile(`(?i)\b(authorization|proxy-authorization)\s*[:=]\s*[^\r\n]+`)
	secretSchemePattern       = regexp.MustCompile(`(?i)\b(bearer|basic|token)(?:\s*[:=]\s*|\s+)[^\s,;\r\n"]+`)
	secretKeyPattern          = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{12,}|gian_mcp_v1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}|pa1_[A-Za-z0-9_-]{43}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b`)
	secretJSONPattern         = regexp.MustCompile(`(?i)"([^"]*` + secretKeyNameCore + `[^"]*)"\s*:\s*(?:"(?:[^"\\]|\\.)*"|"(?:[^"\\]|\\.)*$|[^\s,}\]]+)`)
	secretEscapedJSONPattern  = regexp.MustCompile(`(?i)\\+"([^\\"]*` + secretKeyNameCore + `[^\\"]*)\\+"\s*:\s*(?:\\+"(?:[^\\"\\]|\\.)*\\+"|\\+"(?:[^\\"\\]|\\.)*$|[^\s,}\\]\\]+)`)
	secretEnvAssignPattern    = regexp.MustCompile(`(?i)\b([A-Za-z0-9_-]*` + secretKeyNameCore + `[A-Za-z0-9_-]*)\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'[^'\r\n]*'|[^\s,;\r\n}]+)`)
	ansiControlPattern        = regexp.MustCompile(`\x1b\[[0-9;]*[A-Za-z]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`)
	secretKeyNamePattern      = regexp.MustCompile(`(?i)` + secretKeyNameCore)
)

// redactEmbeddedJSONFragments scans arbitrary log/diagnostic text for embedded JSON objects or
// arrays (even after plain-text log prefixes like "[proxy] err: {...}") and recursively redacts
// all secret keys and nested JSON strings (P1-07, P1-10).
func redactEmbeddedJSONFragments(s string, depth int, approval bool) (string, bool) {
	if depth >= 6 || (!strings.ContainsRune(s, '{') && !strings.ContainsRune(s, '[')) {
		return s, false
	}
	var out strings.Builder
	out.Grow(len(s))
	changed := false
	hadUnparseableJSON := false
	for i := 0; i < len(s); {
		ch := s[i]
		if ch == '{' || ch == '[' {
			dec := json.NewDecoder(strings.NewReader(s[i:]))
			var parsed any
			if err := dec.Decode(&parsed); err == nil {
				consumed := int(dec.InputOffset())
				if consumed > 0 && i+consumed <= len(s) {
					redacted := redactDiagnosticValueDepth(parsed, depth+1, approval)
					if approval && reflect.DeepEqual(parsed, redacted) {
						out.WriteString(s[i : i+consumed])
						i += consumed
						continue
					}
					if b, mErr := json.Marshal(redacted); mErr == nil {
						out.Write(b)
						i += consumed
						changed = true
						continue
					}
				}
			} else if ch == '{' && secretKeyNamePattern.MatchString(s[i:]) {
				hadUnparseableJSON = true
			}
		}
		out.WriteByte(ch)
		i++
	}
	if !changed {
		return s, hadUnparseableJSON
	}
	return out.String(), hadUnparseableJSON
}

func redactDiagnosticTextDepth(raw string, depth int) string {
	s := redactText(raw, depth, false)
	if len(s) > 1024 {
		return truncateUTF8Bytes(s, 1024) + "..."
	}
	return s
}

// A diagnostic can be abbreviated. A command awaiting permission cannot:
// a second command after the first kilobyte is just as important as the first.
func RedactApprovalText(raw string) string {
	return redactText(raw, 0, true)
}

var approvalHeader = regexp.MustCompile(`(?i)'((?:proxy-)?authorization)\s*:\s*[^'\r\n]*'|"((?:proxy-)?authorization)\s*:\s*(?:[^"\\\r\n]|\\.)*"`)
var approvalUserinfo = regexp.MustCompile(`(?i)(https?://)[^\s/@]+@`)
var approvalJWT = regexp.MustCompile(`\beyJ[\w-]+\.[\w-]+\.[\w-]+\b`)
var approvalFlag = regexp.MustCompile(`(?i)(--[\w-]*(?:token|secret|password|passwd|api[-_]?key|credential|cookie|auth)(?:\s+|=))(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;]+)`)
var approvalAssignment = regexp.MustCompile(`(?i)\b([\w-]*` + secretKeyNameCore + `[\w-]*=)(?:"(?:[^"\\]|\\.)*"|'[^']*')`)

func redactText(raw string, depth int, approval bool) string {
	s := ansiControlPattern.ReplaceAllString(raw, "")
	if approval {
		// A quoted header ends at the matching quote. Keep subsequent
		// arguments and shell operators visible, including on a single line.
		s = approvalHeader.ReplaceAllStringFunc(s, func(header string) string {
			return header[:strings.IndexByte(header, ':')] + " [REDACTED]" + header[len(header)-1:]
		})
		s = approvalUserinfo.ReplaceAllString(s, "${1}[REDACTED]@")
		s = approvalJWT.ReplaceAllString(s, "[REDACTED]")
		s = approvalFlag.ReplaceAllString(s, "${1}[REDACTED]")
		s = approvalAssignment.ReplaceAllString(s, "${1}[REDACTED]")
	}
	// P1-07 + P1-10: Recursively parse & redact BOTH whole-string JSON and log-prefixed embedded
	// JSON fragments (including nested JSON inside string fields).
	hadUnparseableJSON := false
	if depth < 6 {
		trimmed := strings.TrimSpace(s)
		if (strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}")) ||
			(strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]")) {
			var parsed any
			if json.Unmarshal([]byte(trimmed), &parsed) == nil {
				redacted := redactDiagnosticValueDepth(parsed, depth+1, approval)
				if b, err := json.Marshal(redacted); err == nil {
					if approval && reflect.DeepEqual(parsed, redacted) {
						return s
					}
					return string(b)
				}
			}
		}
		s, hadUnparseableJSON = redactEmbeddedJSONFragments(s, depth, approval)
	}
	s = secretJSONPattern.ReplaceAllString(s, `"$1":"[REDACTED]"`)
	s = genericJSONKVPattern.ReplaceAllStringFunc(s, func(match string) string {
		sub := genericJSONKVPattern.FindStringSubmatch(match)
		if len(sub) == 3 && isSensitiveDiagnosticKey(sub[1]) {
			return `"` + sub[1] + `":"[REDACTED]"`
		}
		return match
	})
	s = secretEscapedJSONPattern.ReplaceAllString(s, `\"$1\":\"[REDACTED]\"`)
	s = genericEscJSONKVPattern.ReplaceAllStringFunc(s, func(match string) string {
		sub := genericEscJSONKVPattern.FindStringSubmatch(match)
		if len(sub) == 3 && isSensitiveDiagnosticKey(sub[1]) {
			return `\"` + sub[1] + `\":\"[REDACTED]\"`
		}
		return match
	})
	s = secretDigestSchemePattern.ReplaceAllString(s, "Digest [REDACTED]")
	s = secretAuthHeaderPattern.ReplaceAllString(s, "$1: [REDACTED]")
	s = secretSchemePattern.ReplaceAllString(s, "$1 [REDACTED]")
	s = secretKeyPattern.ReplaceAllString(s, "[REDACTED]")
	s = secretEnvAssignPattern.ReplaceAllString(s, "$1=[REDACTED]")
	// P1-06 (Round 8) + P1-07 (Round 7): Scan textual KV pairs iteratively so a non-sensitive
	// diagnostic prefix (e.g. "prefix: apiKey=...", "stderr: tenantKey=...", "runner failed: clientSecret: ...")
	// NEVER consumes and skips over the sensitive key/value pair that follows it!
	s = redactTextualKVPairs(s)
	// Fail-safe: if an unparseable `{...` structured fragment contained sensitive keys and could
	// not be cleanly parsed as JSON, replace the unparseable structured suffix with a safe summary
	// so truncated/malformed JSON can never leak secret values.
	if hadUnparseableJSON {
		if idx := strings.IndexByte(s, '{'); idx >= 0 && secretKeyNamePattern.MatchString(s[idx:]) {
			prefix := strings.TrimSpace(s[:idx])
			if prefix != "" && !secretKeyNamePattern.MatchString(prefix) {
				s = prefix + " [REDACTED STRUCTURED DIAGNOSTIC]"
			} else {
				s = "[REDACTED STRUCTURED DIAGNOSTIC]"
			}
		}
	}
	return s
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 || s == "" {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// RedactDiagnosticText strips complete Authorization header values (including multi-parameter
// Digest auth), bearer/basic/token schemes, API keys, prefixed GIAN_* env secrets, nested JSON
// secret strings, credential-shaped assignments, and control sequences (P1-10, P1-13, P1-20).
func RedactDiagnosticText(raw string) string {
	return redactDiagnosticTextDepth(raw, 0)
}

func redactTextualKVPairs(s string) string {
	var out strings.Builder
	out.Grow(len(s))
	pos := 0
	for pos < len(s) {
		loc := textualKVKeySepPattern.FindStringSubmatchIndex(s[pos:])
		if loc == nil {
			out.WriteString(s[pos:])
			break
		}
		matchStart := pos + loc[0]
		matchEnd := pos + loc[1]
		key := s[pos+loc[2] : pos+loc[3]]
		sep := s[pos+loc[4] : pos+loc[5]]
		if isSensitiveDiagnosticKey(key) {
			if strings.HasPrefix(s[matchEnd:], "[REDACTED]") {
				out.WriteString(s[pos:matchEnd])
				pos = matchEnd
				continue
			}
			if valLoc := textualKVValPattern.FindStringIndex(s[matchEnd:]); valLoc != nil {
				out.WriteString(s[pos:matchStart])
				out.WriteString(key)
				out.WriteString(sep)
				out.WriteString("[REDACTED]")
				pos = matchEnd + valLoc[1]
				continue
			}
		}
		// Non-sensitive prefix/label (e.g. "stderr:", "runner failed:"): advance ONLY past key+sep
		// so subsequent tokens (like "apiKey=..." or "clientSecret: ...") are still inspected!
		out.WriteString(s[pos:matchEnd])
		pos = matchEnd
	}
	return out.String()
}

func isSensitiveDiagnosticKey(k string) bool {
	if secretKeyNamePattern.MatchString(k) {
		return true
	}
	return secretCamelKeyNamePattern.MatchString(k)
}

func redactDiagnosticValueDepth(v any, depth int, approval bool) any {
	switch tv := v.(type) {
	case string:
		if approval {
			return redactText(tv, depth, true)
		}
		return redactDiagnosticTextDepth(tv, depth)
	case map[string]any:
		out := make(map[string]any, len(tv))
		for k, val := range tv {
			if isSensitiveDiagnosticKey(k) {
				out[k] = "[REDACTED]"
				continue
			}
			out[k] = redactDiagnosticValueDepth(val, depth, approval)
		}
		return out
	case []any:
		out := make([]any, len(tv))
		for i, item := range tv {
			out[i] = redactDiagnosticValueDepth(item, depth, approval)
		}
		return out
	default:
		return v
	}
}

// RedactDiagnosticValue recursively redacts secret keys and string values (including nested JSON
// strings) in structured diagnostic/error payloads before emitting them over WS or logs (P1-10, P1-13).
func RedactDiagnosticValue(v any) any {
	return redactDiagnosticValueDepth(v, 0, false)
}

// RPCErrorData holds the structured data payload of a -32000 domain error.
type RPCErrorData struct {
	DomainCode DomainCode     `json:"domainCode,omitempty"`
	Retryable  bool           `json:"retryable,omitempty"`
	Details    map[string]any `json:"details,omitempty"`
}

// RPCError represents a JSON-RPC 2.0 error returned by a proxy.
type RPCError struct {
	Code    int           `json:"code"`
	Message string        `json:"message"`
	Data    *RPCErrorData `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	msg := RedactDiagnosticText(e.Message)
	if e.Data != nil && e.Data.DomainCode != "" {
		return fmt.Sprintf("proxy rpc error %d (%s): %s", e.Code, e.Data.DomainCode, msg)
	}
	return fmt.Sprintf("proxy rpc error %d: %s", e.Code, msg)
}

// Validate checks domain error structure per Section 1.5 (P1-01).
func (e *RPCError) Validate() error {
	if e == nil {
		return nil
	}
	if e.Code == RPCDomainError {
		if e.Data == nil || !IsKnownDomainCode(e.Data.DomainCode) {
			return fmt.Errorf("%w: -32000 error missing valid canonical domainCode", ErrProtocolViolation)
		}
	}
	return nil
}

// DomainCodeValue returns the domain code if this is a -32000 domain error.
func (e *RPCError) DomainCodeValue() DomainCode {
	if e == nil || e.Data == nil {
		return ""
	}
	return e.Data.DomainCode
}

// ClassifyFault classifies an error into connection, session, or request fault isolation.
func ClassifyFault(err error) FaultClass {
	if err == nil {
		return FaultRequest
	}
	if errors.Is(err, ErrProtocolViolation) || errors.Is(err, ErrProcessExited) {
		return FaultConnection
	}
	var rpcErr *RPCError
	if errors.As(err, &rpcErr) {
		switch rpcErr.DomainCodeValue() {
		case DomainNotInitialized, DomainAlreadyInitialized, DomainIncompatibleProtocol:
			return FaultConnection
		case DomainSessionClosed, DomainSessionStale, DomainSessionError, DomainRuntimeUnavailable, DomainRuntimeAuthRequired:
			return FaultSession
		default:
			if rpcErr.Code == RPCParseError || rpcErr.Code == RPCInvalidRequest {
				return FaultConnection
			}
			return FaultRequest
		}
	}
	return FaultRequest
}

// ExtensionEntry represents a plugin-scoped extension envelope entry.
type ExtensionEntry struct {
	SchemaVersion int             `json:"schemaVersion"`
	Payload       json.RawMessage `json:"payload"`
}

// Extensions maps pluginId -> ExtensionEntry.
type Extensions map[string]ExtensionEntry

var pluginIDPattern = regexp.MustCompile(`^(?:claude|codex|kimi|grok|[a-z0-9]+(?:[.-][a-z0-9]+)+)$`)

// ValidatePluginID checks whether id conforms to the Section 1.1 pluginId regex (<= 128 chars).
func ValidatePluginID(id string) bool {
	return len(id) > 0 && len(id) <= 128 && pluginIDPattern.MatchString(id)
}

// ValidateExtensions validates extension plugin IDs and positive schema versions.
func ValidateExtensions(ext Extensions) error {
	for pluginID, entry := range ext {
		if !ValidatePluginID(pluginID) {
			return fmt.Errorf("%w: invalid extension pluginId %q", ErrProtocolViolation, pluginID)
		}
		if entry.SchemaVersion < 1 {
			return fmt.Errorf("%w: extension %q schemaVersion must be >= 1", ErrProtocolViolation, pluginID)
		}
	}
	return nil
}

// CustomizationStableID computes the deterministic customization ID per Section 1.3.
func CustomizationStableID(provider, kind, scopeKey, canonicalSourceLocator, nativeIdentity string) string {
	joined := strings.Join([]string{provider, kind, scopeKey, canonicalSourceLocator, nativeIdentity}, "\x00")
	sum := sha256.Sum256([]byte(joined))
	return "ci1_" + hex.EncodeToString(sum[:])[:32]
}

// JSON-RPC 2.0 wire envelopes.
type rpcRequest struct {
	JSONRPC    string     `json:"jsonrpc"`
	ID         string     `json:"id"`
	Method     string     `json:"method"`
	Params     any        `json:"params"`
	Extensions Extensions `json:"extensions,omitempty"`
}

type rpcInboundEnvelope struct {
	JSONRPC    string          `json:"jsonrpc"`
	ID         json.RawMessage `json:"id,omitempty"`
	Method     string          `json:"method,omitempty"`
	Params     json.RawMessage `json:"params,omitempty"`
	Result     json.RawMessage `json:"result,omitempty"`
	Error      *RPCError       `json:"error,omitempty"`
	Extensions Extensions      `json:"extensions,omitempty"`
}

// ---- Core & Optional RPC Request/Response Types (25 Methods, P1-03 Aligned) ----

type ConfigMap map[string]any

type InitializeProtocolReq struct {
	Name     string   `json:"name"`
	Versions []string `json:"versions"`
}

type InitializeHostReq struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	Locale  string `json:"locale,omitempty"`
}

type InitializeParams struct {
	Protocol InitializeProtocolReq `json:"protocol"`
	Host     InitializeHostReq     `json:"host"`
}

type InitializeProtocolRes struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type InitializePluginRes struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Version string `json:"version"`
}

type InitializeProcessRes struct {
	Scope ProcessScope `json:"scope"`
}

type InitializeResult struct {
	Protocol     InitializeProtocolRes `json:"protocol"`
	Plugin       InitializePluginRes   `json:"plugin"`
	Process      InitializeProcessRes  `json:"process"`
	Capabilities map[string]int        `json:"capabilities"`
}

// ConfigCondition matches packages/proxy-protocol/src/schemas.ts conditionSchema (P1-03).
type ConfigCondition struct {
	OptionID string `json:"optionId"`
	OneOf    []any  `json:"oneOf"`
}

type InputDesc struct {
	Type        string            `json:"type"`
	EnabledWhen []ConfigCondition `json:"enabledWhen,omitempty"`
}

type ConfigChoice struct {
	Value       any    `json:"value"`
	DisplayName string `json:"displayName"`
	Description string `json:"description,omitempty"`
	Group       string `json:"group,omitempty"`
}

type ConfigOptionPresentation struct {
	Group       string `json:"group,omitempty"`
	Order       int    `json:"order,omitempty"`
	Placeholder string `json:"placeholder,omitempty"`
	Sensitive   bool   `json:"sensitive,omitempty"`
}

// ConfigOption matches packages/proxy-protocol/src/schemas.ts verbatim (P1-03: array conditions).
type ConfigOption struct {
	ID           string                    `json:"id"`
	DisplayName  string                    `json:"displayName"`
	Description  string                    `json:"description,omitempty"`
	Binding      string                    `json:"binding"` // "session" | "turn"
	Role         string                    `json:"role,omitempty"`
	ModeKind     string                    `json:"modeKind,omitempty"` // "gian-preset" | "provider-native"
	Control      string                    `json:"control"`            // "select" | "boolean" | "number" | "text"
	Required     bool                      `json:"required"`
	DefaultValue any                       `json:"defaultValue"`
	Choices      []ConfigChoice            `json:"choices,omitempty"`
	Constraints  map[string]any            `json:"constraints,omitempty"`
	VisibleWhen  []ConfigCondition         `json:"visibleWhen,omitempty"`
	EnabledWhen  []ConfigCondition         `json:"enabledWhen,omitempty"`
	Presentation *ConfigOptionPresentation `json:"presentation,omitempty"`
}

type SpecialCatalogs struct {
	Model        string `json:"model,omitempty"`
	Thinking     string `json:"thinking,omitempty"`
	Fast         string `json:"fast,omitempty"`
	ApprovalMode string `json:"approvalMode,omitempty"`
}

type CatalogActionDesc struct {
	ID        string `json:"id"`
	Supported bool   `json:"supported"`
	Reason    string `json:"reason,omitempty"`
}

type SlashArgHint struct {
	Kind        string   `json:"kind"` // free|model|path|agent|enum
	Values      []string `json:"values,omitempty"`
	Placeholder string   `json:"placeholder,omitempty"`
}

type SlashCommand struct {
	Name            string         `json:"name"`
	Description     string         `json:"description"`
	Source          string         `json:"source,omitempty"` // builtin|user|project
	ArgHints        []SlashArgHint `json:"argHints,omitempty"`
	Disabled        *bool          `json:"disabled,omitempty"`
	CustomizationID string         `json:"customizationId,omitempty"`
}

type CatalogResult struct {
	CatalogRevision string              `json:"catalogRevision"`
	Input           []InputDesc         `json:"input"`
	ConfigOptions   []ConfigOption      `json:"configOptions"`
	SpecialCatalogs *SpecialCatalogs    `json:"specialCatalogs,omitempty"`
	Actions         []CatalogActionDesc `json:"actions,omitempty"`
	SlashCommands   []SlashCommand      `json:"slashCommands"`
}

type CatalogResolveParams struct {
	CatalogRevision string    `json:"catalogRevision"`
	SessionID       string    `json:"sessionId,omitempty"`
	StreamID        string    `json:"streamId,omitempty"`
	SessionConfig   ConfigMap `json:"sessionConfig"`
	TurnConfig      ConfigMap `json:"turnConfig"`
}

type ResolvedDefaults struct {
	SessionConfig ConfigMap `json:"sessionConfig"`
	TurnConfig    ConfigMap `json:"turnConfig"`
}

type CatalogResolveResult struct {
	CatalogResult
	ResolvedDefaults ResolvedDefaults `json:"resolvedDefaults"`
}

type WorkspaceSpec struct {
	CWD   string   `json:"cwd"`
	Roots []string `json:"roots"`
}

type NativeSessionRef struct {
	ID               string `json:"id"`
	History          string `json:"history,omitempty"` // "none" | "replay"
	HostBindingProof string `json:"hostBindingProof,omitempty"`
}

type ForkBoundary struct {
	TurnID       string `json:"turnId"`
	SourceTurnID string `json:"sourceTurnId"`
}

type HostServiceTransport struct {
	Type    string            `json:"type"` // "stdio" | "streamable-http" | "sse"
	URL     string            `json:"url,omitempty"`
	Command string            `json:"command,omitempty"`
	Args    []string          `json:"args,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
}

type HostServiceDescriptor struct {
	ID        string               `json:"id"`       // "gian"
	Protocol  string               `json:"protocol"` // "mcp"
	Transport HostServiceTransport `json:"transport"`
}

type SessionCreateParams struct {
	SessionID      string                  `json:"sessionId"`
	Workspace      WorkspaceSpec           `json:"workspace"`
	NativeSession  *NativeSessionRef       `json:"nativeSession,omitempty"`
	ForkBoundaries []ForkBoundary          `json:"forkBoundaries,omitempty"`
	Config         ConfigMap               `json:"config"`
	HostServices   []HostServiceDescriptor `json:"hostServices,omitempty"`
}

type AvailableAction struct {
	Enabled bool   `json:"enabled"`
	Reason  string `json:"reason,omitempty"`
}

type WireSession struct {
	ID                 string                     `json:"id"`
	NativeSession      *NativeSessionRef          `json:"nativeSession,omitempty"`
	StreamID           string                     `json:"streamId"`
	State              string                     `json:"state"` // idle|running|waiting_interaction|stale|closed|error
	SessionConfig      ConfigMap                  `json:"sessionConfig"`
	LastError          *string                    `json:"lastError,omitempty"`
	AvailableActions   map[string]AvailableAction `json:"availableActions,omitempty"`
	TurnConfigOptions  []ConfigOption             `json:"turnConfigOptions,omitempty"`
	TurnConfigRevision string                     `json:"turnConfigRevision,omitempty"`
	CreatedAt          string                     `json:"createdAt"`
	UpdatedAt          string                     `json:"updatedAt"`
}

// Validate enforces WireSession invariants matching @gian/proxy-protocol sessionSchema (P1-02).
// Note: empty non-nil TurnConfigOptions (`[]`) paired with non-empty TurnConfigRevision is valid.
func (s WireSession) Validate() error {
	if s.ID == "" || s.StreamID == "" {
		return fmt.Errorf("%w: session missing id or streamId", ErrProtocolViolation)
	}
	switch s.State {
	case "idle", "running", "waiting_interaction", "stale", "closed", "error":
	default:
		return fmt.Errorf("%w: invalid session state %q", ErrProtocolViolation, s.State)
	}
	hasOpts := s.TurnConfigOptions != nil
	hasRev := s.TurnConfigRevision != ""
	if hasOpts != hasRev {
		return fmt.Errorf("%w: turnConfigOptions and turnConfigRevision must both be present or both omitted", ErrProtocolViolation)
	}
	return nil
}

type SessionResult struct {
	Session WireSession `json:"session"`
}

type SessionGetParams struct {
	SessionID string `json:"sessionId"`
}

type SessionCloseParams struct {
	SessionID string `json:"sessionId"`
	StreamID  string `json:"streamId"`
}

type SessionRenameParams struct {
	SessionID string `json:"sessionId"`
	StreamID  string `json:"streamId"`
	Name      string `json:"name"`
}

type SessionNativeListParams struct {
	CWD    string  `json:"cwd,omitempty"`
	Cursor *string `json:"cursor,omitempty"`
	Limit  int     `json:"limit,omitempty"`
}

type NativeSessionSummary struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName,omitempty"`
	CWD         string `json:"cwd,omitempty"`
	UpdatedAt   string `json:"updatedAt,omitempty"`
}

type SessionNativeListResult struct {
	Sessions   []NativeSessionSummary `json:"sessions"`
	NextCursor *string                `json:"nextCursor"`
}

type SessionNativeDeleteParams struct {
	NativeSessionID string `json:"nativeSessionId"`
}

type SessionReplayParams struct {
	SessionID string  `json:"sessionId"`
	StreamID  string  `json:"streamId"`
	Cursor    *string `json:"cursor"`
	Limit     int     `json:"limit"`
}

type ReplayEvent struct {
	Method         string          `json:"method"`
	EventID        string          `json:"eventId"`
	SessionID      string          `json:"sessionId"`
	ReplayStreamID string          `json:"replayStreamId"`
	Sequence       int             `json:"sequence"`
	SourceTurnID   string          `json:"sourceTurnId"`
	EmittedAt      string          `json:"emittedAt"`
	Data           json.RawMessage `json:"data"`
	Extensions     Extensions      `json:"extensions,omitempty"`
}

type SessionReplayResult struct {
	ReplayStreamID string        `json:"replayStreamId"`
	Events         []ReplayEvent `json:"events"`
	NextCursor     *string       `json:"nextCursor"`
}

type ForkAnchor struct {
	Type         string `json:"type"` // "head" | "turn"
	TurnID       string `json:"turnId,omitempty"`
	SourceTurnID string `json:"sourceTurnId,omitempty"`
}

type SessionForkParams struct {
	SourceSessionID string                  `json:"sourceSessionId"`
	SourceStreamID  string                  `json:"sourceStreamId"`
	SessionID       string                  `json:"sessionId"`
	Anchor          ForkAnchor              `json:"anchor"`
	HostServices    []HostServiceDescriptor `json:"hostServices,omitempty"`
}

type ForkOrigin struct {
	Kind         string `json:"kind"` // "fork"
	SessionID    string `json:"sessionId"`
	TurnID       string `json:"turnId,omitempty"`
	SourceTurnID string `json:"sourceTurnId,omitempty"`
}

type SessionForkResult struct {
	Session WireSession `json:"session"`
	Origin  ForkOrigin  `json:"origin"`
}

type SidechatResumeRef struct {
	ID string `json:"id"`
}

type SidechatCreateParams struct {
	ParentSessionID string `json:"parentSessionId"`
	ParentStreamID  string `json:"parentStreamId"`
	SidechatID      string `json:"sidechatId"`
}

type SidechatResumeParams struct {
	SidechatID      string            `json:"sidechatId"`
	ParentSessionID string            `json:"parentSessionId"`
	ResumeRef       SidechatResumeRef `json:"resumeRef"`
}

type SidechatCloseParams struct {
	SidechatID string            `json:"sidechatId"`
	StreamID   string            `json:"streamId,omitempty"`
	ResumeRef  SidechatResumeRef `json:"resumeRef"`
}

type SidechatAnchorWire struct {
	Type         string `json:"type"` // empty|turn|activeInput
	TurnID       string `json:"turnId,omitempty"`
	SourceTurnID string `json:"sourceTurnId,omitempty"`
}

type SidechatSnapshot struct {
	ID                 string              `json:"id"`
	ParentSessionID    string              `json:"parentSessionId"`
	StreamID           string              `json:"streamId"`
	ResumeRef          SidechatResumeRef   `json:"resumeRef"`
	State              string              `json:"state"`
	Anchor             *SidechatAnchorWire `json:"anchor,omitempty"`
	SessionConfig      ConfigMap           `json:"sessionConfig,omitempty"`
	TurnConfigOptions  []ConfigOption      `json:"turnConfigOptions,omitempty"`
	TurnConfigRevision string              `json:"turnConfigRevision,omitempty"`
	LastError          *string             `json:"lastError,omitempty"`
	CreatedAt          string              `json:"createdAt,omitempty"`
	UpdatedAt          string              `json:"updatedAt,omitempty"`
}

type SidechatResult struct {
	Sidechat SidechatSnapshot `json:"sidechat"`
}

type SidechatCloseResult struct {
	OK                  bool   `json:"ok"`
	SidechatID          string `json:"sidechatId"`
	ProviderDataDeleted bool   `json:"providerDataDeleted"`
}

// InputItem is the discriminated union for user turn input.
type InputItem struct {
	Type string `json:"type"` // "text" | "localFile" | "localImage" | "skill"
	Text string `json:"text,omitempty"`
	Path string `json:"path,omitempty"`
	Name string `json:"name,omitempty"`
	MIME string `json:"mime,omitempty"`
	Size int64  `json:"size,omitempty"`
}

type TurnStartParams struct {
	SessionID string      `json:"sessionId"`
	StreamID  string      `json:"streamId"`
	TurnID    string      `json:"turnId"`
	Input     []InputItem `json:"input"`
	Config    ConfigMap   `json:"config"`
}

type TurnInterruptParams struct {
	SessionID string `json:"sessionId"`
	StreamID  string `json:"streamId"`
	TurnID    string `json:"turnId"`
}

type TurnSteerParams struct {
	SessionID string      `json:"sessionId"`
	StreamID  string      `json:"streamId"`
	TurnID    string      `json:"turnId"`
	Input     []InputItem `json:"input"`
}

type TurnAcceptedResult struct {
	Accepted bool   `json:"accepted"`
	TurnID   string `json:"turnId"`
}

type InteractionRespondParams struct {
	SessionID     string         `json:"sessionId"`
	StreamID      string         `json:"streamId"`
	TurnID        string         `json:"turnId"`
	ResponseID    string         `json:"responseId"`
	InteractionID string         `json:"interactionId"`
	ActionID      string         `json:"actionId"`
	Values        map[string]any `json:"values"`
}

type InteractionRespondResult struct {
	Accepted      bool   `json:"accepted"`
	InteractionID string `json:"interactionId"`
	ResponseID    string `json:"responseId"`
}

type OKResult struct {
	OK bool `json:"ok"`
}

// Runtime control (v2.2+) RPC types.
type RuntimeCandidate struct {
	RuntimeID   string `json:"runtimeId"`
	DisplayName string `json:"displayName,omitempty"`
	Path        string `json:"path"`
	Version     string `json:"version,omitempty"`
	Source      string `json:"source,omitempty"`
}

type RuntimeSetupAction struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"` // e.g. "open_url" | "command"
	Label       string `json:"label"`
	URL         string `json:"url,omitempty"`
	Description string `json:"description,omitempty"`
}

type RuntimeDiscoverResult struct {
	Candidates   []RuntimeCandidate   `json:"candidates"`
	SetupActions []RuntimeSetupAction `json:"setupActions"`
}

type RuntimeProbeParams struct {
	Path string `json:"path"`
}

type RuntimeContentRoot struct {
	Path string `json:"path"`
	Mode string `json:"mode"` // "file" | "directory"
}

type RuntimeReadinessIssue struct {
	Code       string `json:"code"`
	Message    string `json:"message"`
	Repairable bool   `json:"repairable"`
}

type RuntimeProbeResult struct {
	RuntimeID      string                 `json:"runtimeId"`
	DisplayName    string                 `json:"displayName"`
	Path           string                 `json:"path"`
	Version        string                 `json:"version"`
	ConfigHome     *string                `json:"configHome"`
	ContentRoots   []RuntimeContentRoot   `json:"contentRoots"`
	ReadinessIssue *RuntimeReadinessIssue `json:"readinessIssue,omitempty"`
}

type RuntimeDistribution struct {
	Kind              string `json:"kind"` // "managed" | "external-app"
	Format            string `json:"format,omitempty"`
	EntryRelativePath string `json:"entryRelativePath,omitempty"`
	EntryPath         string `json:"entryPath,omitempty"`
}

type RuntimeInstallPlanParams struct {
	InstallerVersion int                 `json:"installerVersion"`
	RuntimeID        string              `json:"runtimeId"`
	Version          string              `json:"version"`
	ArtifactSHA256   string              `json:"artifactSha256"`
	Platform         string              `json:"platform"`
	Distribution     RuntimeDistribution `json:"distribution"`
}

type RuntimeInstallOperation struct {
	Kind              string   `json:"kind"` // "managed" | "external-app"
	Directory         string   `json:"directory,omitempty"`
	Candidates        []string `json:"candidates,omitempty"`
	Format            string   `json:"format,omitempty"`
	EntryRelativePath string   `json:"entryRelativePath,omitempty"`
	EntryPath         string   `json:"entryPath,omitempty"`
}

type RuntimeInstallPlanResult struct {
	InstallerVersion int                     `json:"installerVersion"`
	RuntimeID        string                  `json:"runtimeId"`
	Version          string                  `json:"version"`
	ArtifactSHA256   string                  `json:"artifactSha256"`
	Operation        RuntimeInstallOperation `json:"operation"`
}

// Customization inventory (v2.3) RPC types matching packages/proxy-protocol/src/customization.ts (P1-03).
type CustomizationListParams struct {
	Kind string `json:"kind"` // "skill" | "mcp" | "hook" | "rule"
	CWD  string `json:"cwd,omitempty"`
}

type CustomizationDiagnostic struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type CustomizationScope struct {
	Level  string `json:"level"`
	Root   string `json:"root,omitempty"`
	Native string `json:"native,omitempty"`
}

type CustomizationOrigin struct {
	Kind  string `json:"kind"`
	Path  string `json:"path,omitempty"`
	Label string `json:"label,omitempty"`
}

type CustomizationDiscovery struct {
	Method string `json:"method"`
}

type CustomizationItem struct {
	ID           string                    `json:"id"`
	Kind         string                    `json:"kind"`
	Name         string                    `json:"name"`
	Description  string                    `json:"description,omitempty"`
	NativeType   string                    `json:"nativeType,omitempty"`
	NativeStatus string                    `json:"nativeStatus,omitempty"`
	Activation   string                    `json:"activation"`
	Scope        CustomizationScope        `json:"scope"`
	Origin       CustomizationOrigin       `json:"origin"`
	Discovery    CustomizationDiscovery    `json:"discovery"`
	Warnings     []CustomizationDiagnostic `json:"warnings,omitempty"`
	Skill        map[string]any            `json:"skill,omitempty"`
	MCP          map[string]any            `json:"mcp,omitempty"`
	Hook         map[string]any            `json:"hook,omitempty"`
	Rule         map[string]any            `json:"rule,omitempty"`
}

type CustomizationListResult struct {
	Kind         string                    `json:"kind"`
	Status       string                    `json:"status"`
	Completeness string                    `json:"completeness"`
	ObservedAt   string                    `json:"observedAt"`
	Items        []CustomizationItem       `json:"items"`
	Truncated    bool                      `json:"truncated"`
	Diagnostics  []CustomizationDiagnostic `json:"diagnostics"`
}

// MarshalJSON guarantees required array fields (`items`, `diagnostics`) serialize as `[]`
// rather than `null` or being omitted, matching customizationListResultSchema verbatim (P2-01).
func (r CustomizationListResult) MarshalJSON() ([]byte, error) {
	type alias CustomizationListResult
	a := alias(r)
	if a.Items == nil {
		a.Items = []CustomizationItem{}
	}
	if a.Diagnostics == nil {
		a.Diagnostics = []CustomizationDiagnostic{}
	}
	return json.Marshal(a)
}

type CustomizationDetailParams struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
	CWD  string `json:"cwd,omitempty"`
}

type CustomizationDetailResult struct {
	Kind        string                    `json:"kind"`
	ID          string                    `json:"id"`
	Status      string                    `json:"status"` // "ok" | "unavailable"
	ObservedAt  string                    `json:"observedAt"`
	Text        string                    `json:"text"`
	Truncated   bool                      `json:"truncated"`
	Diagnostics []CustomizationDiagnostic `json:"diagnostics,omitempty"`
}

// Official Quota RPC types matching packages/proxy-protocol/src/official-quota.ts verbatim (P1-03).
type AccountQuotaReadParams struct {
	Model         *string `json:"model"`
	Provider      *string `json:"provider"`
	IdentityNonce string  `json:"identityNonce"`
}

type QuotaWindow struct {
	ID                    string   `json:"id"`
	Label                 string   `json:"label"`
	UsedRatio             *float64 `json:"usedRatio"`
	ResetAt               *int64   `json:"resetAt"`
	WindowDurationMinutes *int64   `json:"windowDurationMinutes"`
}

type QuotaBalance struct {
	Currency string  `json:"currency"`
	Total    string  `json:"total"`
	Granted  *string `json:"granted"`
	ToppedUp *string `json:"toppedUp"`
}

type AccountQuotaReadResult struct {
	Source       string         `json:"source,omitempty"`
	Status       string         `json:"status"` // ready|auth_required|unsupported|excluded|error
	AuthRevision *string        `json:"authRevision"`
	Error        *string        `json:"error"`
	Windows      []QuotaWindow  `json:"windows"`
	Balances     []QuotaBalance `json:"balances"`
}

// ---- Server -> Host Notifications (All 19 Types per Section 1.4) ----

type NotificationScope string

const (
	ScopeProcess NotificationScope = "process"
	ScopeSession NotificationScope = "session"
	ScopeTurn    NotificationScope = "turn"
)

const (
	NotifyTurnStarted          = "turn.started"
	NotifyInputRecorded        = "input.recorded"
	NotifyContentDelta         = "content.delta"
	NotifyContentCompleted     = "content.completed"
	NotifyTurnCompleted        = "turn.completed"
	NotifyTurnFailed           = "turn.failed"
	NotifyActivityUpdated      = "activity.updated"
	NotifyStepUpdated          = "step.updated"
	NotifyRequestUpdated       = "request.updated"
	NotifyInteractionRequested = "interaction.requested"
	NotifyInteractionResolved  = "interaction.resolved"
	NotifyPlanUpdated          = "plan.updated"
	NotifyDiffUpdated          = "diff.updated"
	NotifyUsageUpdated         = "usage.updated"
	NotifySessionUpdated       = "session.updated"
	NotifyHistoryChanged       = "history.changed"
	NotifyRuntimeError         = "runtime.error"
	NotifyCatalogChanged       = "catalog.changed"
)

type NotificationFrameType string

const (
	FrameTurnStarted          NotificationFrameType = "turn.started"
	FrameInputRecorded        NotificationFrameType = "input.recorded"
	FrameContentDelta         NotificationFrameType = "content.delta"
	FrameContentCompleted     NotificationFrameType = "content.completed"
	FrameTurnCompleted        NotificationFrameType = "turn.completed"
	FrameTurnFailed           NotificationFrameType = "turn.failed"
	FrameActivityUpdated      NotificationFrameType = "activity.updated"
	FrameStepUpdated          NotificationFrameType = "step.updated"
	FrameRequestUpdated       NotificationFrameType = "request.updated"
	FrameInteractionRequested NotificationFrameType = "interaction.requested"
	FrameInteractionResolved  NotificationFrameType = "interaction.resolved"
	FramePlanUpdated          NotificationFrameType = "plan.updated"
	FrameDiffUpdated          NotificationFrameType = "diff.updated"
	FrameUsageUpdated         NotificationFrameType = "usage.updated"
	FrameSessionUpdated       NotificationFrameType = "session.updated"
	FrameHistoryChanged       NotificationFrameType = "history.changed"
	FrameSessionRuntimeError  NotificationFrameType = "session.runtime.error"
	FrameProcessRuntimeError  NotificationFrameType = "process.runtime.error"
	FrameCatalogChanged       NotificationFrameType = "catalog.changed"
)

var AllNotificationFrameTypes = []NotificationFrameType{
	FrameTurnStarted,
	FrameInputRecorded,
	FrameContentDelta,
	FrameContentCompleted,
	FrameTurnCompleted,
	FrameTurnFailed,
	FrameActivityUpdated,
	FrameStepUpdated,
	FrameRequestUpdated,
	FrameInteractionRequested,
	FrameInteractionResolved,
	FramePlanUpdated,
	FrameDiffUpdated,
	FrameUsageUpdated,
	FrameSessionUpdated,
	FrameHistoryChanged,
	FrameSessionRuntimeError,
	FrameProcessRuntimeError,
	FrameCatalogChanged,
}

type RuntimeErrorData struct {
	DomainCode DomainCode     `json:"domainCode"`
	Message    string         `json:"message"`
	Retryable  bool           `json:"retryable"`
	Details    map[string]any `json:"details"`
}

type TurnStartedData struct{}

type InputRecordedData struct {
	Input []InputItem `json:"input"`
}

type ContentDeltaData struct {
	ContentID string `json:"contentId"`
	Kind      string `json:"kind"`             // "text" | "reasoning" | "status"
	Format    string `json:"format,omitempty"` // "plain" | "markdown" (text only)
	StepID    string `json:"stepId,omitempty"`
	Delta     string `json:"delta"`
}

type ContentCompletedData struct {
	ContentID string  `json:"contentId"`
	Kind      string  `json:"kind"`
	Format    string  `json:"format,omitempty"`
	StepID    string  `json:"stepId,omitempty"`
	Content   *string `json:"content,omitempty"`
}

type TurnCompletedData struct {
	StopReason string `json:"stopReason"` // completed|interrupted|cancelled|limit_reached|refused|other
}

type TurnFailedData struct {
	Error RuntimeErrorData `json:"error"`
}

type ActivityPresentation struct {
	Type string          `json:"type"`
	Tone string          `json:"tone,omitempty"`
	Data json.RawMessage `json:"data,omitempty"`
}

type ActivityUpdatedData struct {
	ActivityID   string               `json:"activityId"`
	Kind         string               `json:"kind"`
	Title        string               `json:"title"`
	Status       string               `json:"status"` // pending|running|succeeded|failed|cancelled
	StepID       string               `json:"stepId,omitempty"`
	Summary      string               `json:"summary,omitempty"`
	Presentation ActivityPresentation `json:"presentation"`
	Details      json.RawMessage      `json:"details,omitempty"`
}

type StepUpdatedData struct {
	StepID string `json:"stepId"`
	Index  int    `json:"index"`
	Status string `json:"status"` // running|completed|failed
}

type RequestSystemPrompt struct {
	Text      string `json:"text"`
	Truncated bool   `json:"truncated,omitempty"`
}

type RequestContextInfo struct {
	Window int `json:"window,omitempty"`
}

type RequestModelDescriptor struct {
	Provider    string `json:"provider,omitempty"`
	ID          string `json:"id"`
	DisplayName string `json:"displayName,omitempty"`
}

type RequestToolDescriptor struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

type RequestUpdatedData struct {
	RequestID    string                  `json:"requestId"`
	Reason       string                  `json:"reason"` // initial|resume|change
	StepID       string                  `json:"stepId,omitempty"`
	Model        *RequestModelDescriptor `json:"model,omitempty"`
	Parameters   map[string]any          `json:"parameters,omitempty"`
	SystemPrompt *RequestSystemPrompt    `json:"systemPrompt,omitempty"`
	Tools        []RequestToolDescriptor `json:"tools,omitempty"`
	Context      *RequestContextInfo     `json:"context,omitempty"`
	Truncated    bool                    `json:"truncated,omitempty"`
	Artifact     map[string]any          `json:"artifact,omitempty"`
}

type InteractionPresentation struct {
	Kind string `json:"kind"`
	Tone string `json:"tone,omitempty"`
}

// InteractionChoice matches packages/proxy-protocol/src/schemas.ts interactionChoiceSchema (P1-03).
type InteractionChoice struct {
	Value       string `json:"value"`
	DisplayName string `json:"displayName"`
}

// InteractionInput preserves choices and validation metadata per schemas.ts (P1-03).
type InteractionInput struct {
	ID            string              `json:"id"`
	Label         string              `json:"label,omitempty"`
	Type          string              `json:"type"` // text|single_select|multi_select|boolean
	Required      bool                `json:"required,omitempty"`
	Description   string              `json:"description,omitempty"`
	Choices       []InteractionChoice `json:"choices,omitempty"`
	Sensitive     bool                `json:"sensitive,omitempty"`
	MinimumLength *int                `json:"minimumLength,omitempty"`
	MaximumLength *int                `json:"maximumLength,omitempty"`
	Multiline     bool                `json:"multiline,omitempty"`
	Placeholder   string              `json:"placeholder,omitempty"`
}

type InteractionAction struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Style string `json:"style,omitempty"`
}

type InteractionRequestedData struct {
	InteractionID string                  `json:"interactionId"`
	Title         string                  `json:"title,omitempty"`
	Description   string                  `json:"description,omitempty"`
	Presentation  InteractionPresentation `json:"presentation"`
	Inputs        []InteractionInput      `json:"inputs"`
	Actions       []InteractionAction     `json:"actions"`
	Context       map[string]any          `json:"context,omitempty"`
}

type InteractionResolvedData struct {
	InteractionID  string `json:"interactionId"`
	Outcome        string `json:"outcome"` // submitted|cancelled|expired|turn_ended|runtime_ended
	ActionID       string `json:"actionId,omitempty"`
	DisplaySummary string `json:"displaySummary,omitempty"`
}

type PlanStep struct {
	ID     string `json:"id"`
	Text   string `json:"text"`
	Status string `json:"status"` // pending|in_progress|completed|failed
}

type PlanUpdatedData struct {
	PlanID string     `json:"planId"`
	Title  string     `json:"title"`
	Steps  []PlanStep `json:"steps"`
}

type DiffFile struct {
	Path   string `json:"path"`
	Status string `json:"status"` // added|modified|deleted|renamed
}

type DiffUpdatedData struct {
	DiffID    string         `json:"diffId"`
	Diff      string         `json:"diff"`
	Truncated bool           `json:"truncated"`
	Files     []DiffFile     `json:"files,omitempty"`
	Artifact  map[string]any `json:"artifact,omitempty"`
}

type UsageContextInfo struct {
	Used   int64  `json:"used"`
	Window *int64 `json:"window,omitempty"`
}

type UsageConversationInfo struct {
	Mode              string `json:"mode"` // absolute|delta|reset
	InputTokens       *int64 `json:"inputTokens,omitempty"`
	OutputTokens      *int64 `json:"outputTokens,omitempty"`
	CachedInputTokens *int64 `json:"cachedInputTokens,omitempty"`
	CacheWriteTokens  *int64 `json:"-"`
	ReasoningTokens   *int64 `json:"-"`
	TotalTokens       *int64 `json:"totalTokens,omitempty"`
}

type UsageUpdatedData struct {
	StepID         string                 `json:"stepId,omitempty"`
	ContextPresent bool                   `json:"-"` // true even when {"context": null} (P1-02)
	Context        *UsageContextInfo      `json:"context,omitempty"`
	Conversation   *UsageConversationInfo `json:"conversation,omitempty"`
}

type SessionUpdatedData struct {
	NativeSession      *NativeSessionRef          `json:"nativeSession,omitempty"`
	State              string                     `json:"state,omitempty"`
	LastError          *string                    `json:"lastError,omitempty"`
	AvailableActions   map[string]AvailableAction `json:"availableActions,omitempty"`
	TurnConfigOptions  []ConfigOption             `json:"turnConfigOptions,omitempty"`
	TurnConfigRevision string                     `json:"turnConfigRevision,omitempty"`
	UpdatedAt          string                     `json:"updatedAt,omitempty"`
}

type HistoryChangedData struct {
	Reason   string `json:"reason"`
	Revision string `json:"revision,omitempty"`
}

type CatalogChangedData struct {
	Reason   string `json:"reason"`
	Revision string `json:"revision,omitempty"`
}

// Notification is a parsed and validated server->host notification frame.
type Notification struct {
	Client       *Client // originating proxy client for ownership verification (P0-03)
	Method       string
	FrameType    NotificationFrameType
	Scope        NotificationScope
	EventID      string
	StreamID     string
	Sequence     int
	SessionID    string
	TurnID       string
	SourceTurnID string
	EmittedAt    string
	RawData      json.RawMessage
	Data         any
	Extensions   Extensions
}

type notificationEnvelope struct {
	EventID      string          `json:"eventId"`
	StreamID     string          `json:"streamId,omitempty"`
	Sequence     int             `json:"sequence,omitempty"`
	SessionID    string          `json:"sessionId,omitempty"`
	TurnID       string          `json:"turnId,omitempty"`
	SourceTurnID string          `json:"sourceTurnId,omitempty"`
	EmittedAt    string          `json:"emittedAt"`
	Data         json.RawMessage `json:"data"`
}

// ParseNotification parses and validates any of the 19 typed proxy notifications.
// When isLive is true, input.recorded is rejected (it is replay-only per P1-02).
func ParseNotification(method string, rawParams json.RawMessage, ext Extensions) (*Notification, error) {
	return ParseNotificationWithMode(method, rawParams, ext, false)
}

// ParseNotificationWithMode parses a notification with explicit live vs replay validation.
func ParseNotificationWithMode(method string, rawParams json.RawMessage, ext Extensions, isLive bool) (*Notification, error) {
	if len(ext) > 0 {
		if err := ValidateExtensions(ext); err != nil {
			return nil, err
		}
	}
	var env notificationEnvelope
	if err := json.Unmarshal(rawParams, &env); err != nil {
		return nil, fmt.Errorf("%w: invalid notification params for %s: %v", ErrProtocolViolation, method, err)
	}
	if env.EventID == "" || env.EmittedAt == "" || len(env.Data) == 0 {
		return nil, fmt.Errorf("%w: notification %s missing eventId, emittedAt, or data", ErrProtocolViolation, method)
	}

	n := &Notification{
		Method:       method,
		EventID:      env.EventID,
		StreamID:     env.StreamID,
		Sequence:     env.Sequence,
		SessionID:    env.SessionID,
		TurnID:       env.TurnID,
		SourceTurnID: env.SourceTurnID,
		EmittedAt:    env.EmittedAt,
		RawData:      env.Data,
		Extensions:   ext,
	}

	requireTurnScope := func() error {
		if env.StreamID == "" || env.Sequence < 1 || env.SessionID == "" || env.TurnID == "" || env.SourceTurnID == "" {
			return fmt.Errorf("%w: turn notification %s requires streamId, sequence>=1, sessionId, turnId, sourceTurnId", ErrProtocolViolation, method)
		}
		n.Scope = ScopeTurn
		return nil
	}
	requireSessionScope := func() error {
		if env.StreamID == "" || env.Sequence < 1 || env.SessionID == "" {
			return fmt.Errorf("%w: session notification %s requires streamId, sequence>=1, sessionId", ErrProtocolViolation, method)
		}
		n.Scope = ScopeSession
		return nil
	}

	switch method {
	case NotifyTurnStarted:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d TurnStartedData
		if err := json.Unmarshal(env.Data, &d); err != nil {
			return nil, fmt.Errorf("%w: %s data: %v", ErrProtocolViolation, method, err)
		}
		n.FrameType = FrameTurnStarted
		n.Data = d

	case NotifyInputRecorded:
		if isLive {
			return nil, fmt.Errorf("%w: %s is only valid in session.replay, not live stream", ErrProtocolViolation, method)
		}
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d InputRecordedData
		if err := json.Unmarshal(env.Data, &d); err != nil || len(d.Input) == 0 {
			return nil, fmt.Errorf("%w: %s requires non-empty input", ErrProtocolViolation, method)
		}
		n.FrameType = FrameInputRecorded
		n.Data = d

	case NotifyContentDelta:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var rawMap map[string]json.RawMessage
		if err := json.Unmarshal(env.Data, &rawMap); err != nil {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		if _, hasDelta := rawMap["delta"]; !hasDelta {
			return nil, fmt.Errorf("%w: %s requires delta field", ErrProtocolViolation, method)
		}
		var d ContentDeltaData
		dec := json.NewDecoder(bytes.NewReader(env.Data))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&d); err != nil || d.ContentID == "" {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		if d.Kind != "text" && d.Kind != "reasoning" && d.Kind != "status" {
			return nil, fmt.Errorf("%w: %s invalid kind %q", ErrProtocolViolation, method, d.Kind)
		}
		if d.Format != "" {
			if d.Kind != "text" || (d.Format != "plain" && d.Format != "markdown") {
				return nil, fmt.Errorf("%w: %s invalid format %q for kind %q", ErrProtocolViolation, method, d.Format, d.Kind)
			}
		}
		n.FrameType = FrameContentDelta
		n.Data = d

	case NotifyContentCompleted:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d ContentCompletedData
		dec := json.NewDecoder(bytes.NewReader(env.Data))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&d); err != nil || d.ContentID == "" {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		if d.Kind != "text" && d.Kind != "reasoning" && d.Kind != "status" {
			return nil, fmt.Errorf("%w: %s invalid kind %q", ErrProtocolViolation, method, d.Kind)
		}
		if d.Format != "" {
			if d.Kind != "text" || (d.Format != "plain" && d.Format != "markdown") {
				return nil, fmt.Errorf("%w: %s invalid format %q for kind %q", ErrProtocolViolation, method, d.Format, d.Kind)
			}
		}
		n.FrameType = FrameContentCompleted
		n.Data = d

	case NotifyTurnCompleted:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d TurnCompletedData
		if err := json.Unmarshal(env.Data, &d); err != nil {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		switch d.StopReason {
		case "completed", "interrupted", "cancelled", "limit_reached", "refused", "other":
		default:
			return nil, fmt.Errorf("%w: %s invalid stopReason %q", ErrProtocolViolation, method, d.StopReason)
		}
		n.FrameType = FrameTurnCompleted
		n.Data = d

	case NotifyTurnFailed:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d TurnFailedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.Error.Message == "" || !IsKnownDomainCode(d.Error.DomainCode) {
			return nil, fmt.Errorf("%w: %s requires valid error.domainCode and error.message", ErrProtocolViolation, method)
		}
		n.FrameType = FrameTurnFailed
		n.Data = d

	case NotifyActivityUpdated:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d ActivityUpdatedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.ActivityID == "" {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		if len(d.Details) > MaxActivityJSONBytes || len(d.Presentation.Data) > MaxActivityJSONBytes {
			return nil, fmt.Errorf("%w: %s exceeds %d byte cap", ErrProtocolViolation, method, MaxActivityJSONBytes)
		}
		n.FrameType = FrameActivityUpdated
		n.Data = d

	case NotifyStepUpdated:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d StepUpdatedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.StepID == "" || d.Index < 0 {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		n.FrameType = FrameStepUpdated
		n.Data = d

	case NotifyRequestUpdated:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		if len(env.Data) > MaxRequestJSONBytes {
			return nil, fmt.Errorf("%w: %s exceeds %d byte cap", ErrProtocolViolation, method, MaxRequestJSONBytes)
		}
		var d RequestUpdatedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.RequestID == "" {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		n.FrameType = FrameRequestUpdated
		n.Data = d

	case NotifyInteractionRequested:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d InteractionRequestedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.InteractionID == "" || len(d.Actions) == 0 {
			return nil, fmt.Errorf("%w: %s requires interactionId and at least 1 action", ErrProtocolViolation, method)
		}
		n.FrameType = FrameInteractionRequested
		n.Data = d

	case NotifyInteractionResolved:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d InteractionResolvedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.InteractionID == "" {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		if d.Outcome == "submitted" && d.ActionID == "" {
			return nil, fmt.Errorf("%w: %s outcome=submitted requires actionId", ErrProtocolViolation, method)
		}
		if d.Outcome != "submitted" && d.ActionID != "" {
			return nil, fmt.Errorf("%w: %s only outcome=submitted may include actionId", ErrProtocolViolation, method)
		}
		n.FrameType = FrameInteractionResolved
		n.Data = d

	case NotifyPlanUpdated:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d PlanUpdatedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.PlanID == "" {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		n.FrameType = FramePlanUpdated
		n.Data = d

	case NotifyDiffUpdated:
		if err := requireTurnScope(); err != nil {
			return nil, err
		}
		var d DiffUpdatedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.DiffID == "" {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		if len(d.Diff) > MaxDiffUTF8Bytes {
			return nil, fmt.Errorf("%w: %s diff exceeds %d byte cap", ErrProtocolViolation, method, MaxDiffUTF8Bytes)
		}
		n.FrameType = FrameDiffUpdated
		n.Data = d

	case NotifyUsageUpdated:
		var rawMap map[string]json.RawMessage
		if err := json.Unmarshal(env.Data, &rawMap); err != nil {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		var d UsageUpdatedData
		dec := json.NewDecoder(bytes.NewReader(env.Data))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&d); err != nil {
			return nil, fmt.Errorf("%w: %s invalid data: %v", ErrProtocolViolation, method, err)
		}
		_, d.ContextPresent = rawMap["context"]
		if env.TurnID != "" {
			if err := requireTurnScope(); err != nil {
				return nil, err
			}
		} else {
			if err := requireSessionScope(); err != nil {
				return nil, err
			}
			if d.StepID != "" {
				return nil, fmt.Errorf("%w: %s stepId is turn-only", ErrProtocolViolation, method)
			}
			if d.Conversation != nil && d.Conversation.Mode == "delta" {
				return nil, fmt.Errorf("%w: %s conversation mode=delta requires turn scope", ErrProtocolViolation, method)
			}
		}
		// P1-02: accept valid usage.updated with {"context": null} (ContextPresent == true).
		if !d.ContextPresent && d.Conversation == nil {
			return nil, fmt.Errorf("%w: %s requires context or conversation", ErrProtocolViolation, method)
		}
		if d.Context != nil {
			var ctxRaw map[string]json.RawMessage
			if err := json.Unmarshal(rawMap["context"], &ctxRaw); err != nil {
				return nil, fmt.Errorf("%w: %s invalid context", ErrProtocolViolation, method)
			}
			if _, hasUsed := ctxRaw["used"]; !hasUsed {
				return nil, fmt.Errorf("%w: %s context.used is required", ErrProtocolViolation, method)
			}
			if d.Context.Used < 0 || d.Context.Used > maxSafeInteger {
				return nil, fmt.Errorf("%w: %s context.used out of safe range", ErrProtocolViolation, method)
			}
			if d.Context.Window != nil && (*d.Context.Window < 1 || *d.Context.Window > maxSafeInteger) {
				return nil, fmt.Errorf("%w: %s context.window must be positive safe integer", ErrProtocolViolation, method)
			}
		}
		if d.Conversation != nil {
			if extra, ok := ext["io.gian.usage"]; ok && extra.SchemaVersion == 1 {
				var counters struct {
					Write     *int64 `json:"cacheWriteTokens"`
					Reasoning *int64 `json:"reasoningTokens"`
				}
				if json.Unmarshal(extra.Payload, &counters) != nil {
					return nil, fmt.Errorf("%w: invalid usage extension", ErrProtocolViolation)
				}
				d.Conversation.CacheWriteTokens = counters.Write
				d.Conversation.ReasoningTokens = counters.Reasoning
			}
			switch d.Conversation.Mode {
			case "absolute", "delta":
				for _, tok := range []*int64{
					d.Conversation.InputTokens,
					d.Conversation.OutputTokens,
					d.Conversation.CachedInputTokens,
					d.Conversation.CacheWriteTokens,
					d.Conversation.ReasoningTokens,
					d.Conversation.TotalTokens,
				} {
					if tok != nil && (*tok < 0 || *tok > maxSafeInteger) {
						return nil, fmt.Errorf("%w: %s token count must be non-negative safe integer", ErrProtocolViolation, method)
					}
				}
			case "reset":
				if d.Conversation.InputTokens != nil || d.Conversation.OutputTokens != nil ||
					d.Conversation.CachedInputTokens != nil || d.Conversation.CacheWriteTokens != nil ||
					d.Conversation.ReasoningTokens != nil || d.Conversation.TotalTokens != nil {
					return nil, fmt.Errorf("%w: %s mode=reset forbids token fields", ErrProtocolViolation, method)
				}
			default:
				return nil, fmt.Errorf("%w: %s unknown conversation mode %q", ErrProtocolViolation, method, d.Conversation.Mode)
			}
		}
		n.FrameType = FrameUsageUpdated
		n.Data = d

	case NotifySessionUpdated:
		if err := requireSessionScope(); err != nil {
			return nil, err
		}
		var d SessionUpdatedData
		dec := json.NewDecoder(bytes.NewReader(env.Data))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&d); err != nil {
			return nil, fmt.Errorf("%w: %s invalid data", ErrProtocolViolation, method)
		}
		if d.State != "" {
			switch d.State {
			case "idle", "running", "waiting_interaction", "stale", "closed", "error":
			default:
				return nil, fmt.Errorf("%w: %s invalid state %q", ErrProtocolViolation, method, d.State)
			}
		}
		hasOpts := d.TurnConfigOptions != nil
		hasRev := d.TurnConfigRevision != ""
		if hasOpts != hasRev {
			return nil, fmt.Errorf("%w: %s turnConfigOptions and turnConfigRevision must be sent together", ErrProtocolViolation, method)
		}
		n.FrameType = FrameSessionUpdated
		n.Data = d

	case NotifyHistoryChanged:
		if err := requireSessionScope(); err != nil {
			return nil, err
		}
		var d HistoryChangedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.Reason == "" {
			return nil, fmt.Errorf("%w: %s requires reason", ErrProtocolViolation, method)
		}
		n.FrameType = FrameHistoryChanged
		n.Data = d

	case NotifyRuntimeError:
		var d RuntimeErrorData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.Message == "" || !IsKnownDomainCode(d.DomainCode) {
			return nil, fmt.Errorf("%w: %s requires valid domainCode and message", ErrProtocolViolation, method)
		}
		if env.SessionID != "" {
			if err := requireSessionScope(); err != nil {
				return nil, err
			}
			n.FrameType = FrameSessionRuntimeError
		} else {
			n.Scope = ScopeProcess
			n.FrameType = FrameProcessRuntimeError
		}
		n.Data = d

	case NotifyCatalogChanged:
		n.Scope = ScopeProcess
		var d CatalogChangedData
		if err := json.Unmarshal(env.Data, &d); err != nil || d.Reason == "" {
			return nil, fmt.Errorf("%w: %s requires reason", ErrProtocolViolation, method)
		}
		n.FrameType = FrameCatalogChanged
		n.Data = d

	default:
		return nil, fmt.Errorf("%w: unknown notification method %q", ErrProtocolViolation, method)
	}

	return n, nil
}
