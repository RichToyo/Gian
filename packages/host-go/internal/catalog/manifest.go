package catalog

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

const (
	MaxManifestBytes = 64 * 1024
	MaxReceiptBytes  = 256 * 1024
	MaxSkillBytes    = 512 * 1024
)

var (
	ErrInvalidManifest = errors.New("catalog: invalid manifest v4")
	ErrInvalidReceipt  = errors.New("catalog: invalid install receipt")

	// Strict SemVer 2.0 regex rejecting leading zeros in numeric prerelease identifiers like 1.2.3-01 (P1-08).
	semverPattern        = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
	protocolRangePattern = regexp.MustCompile(`^[0-9.<>=|^~xX* ]+$`)
	runtimeIDPattern     = regexp.MustCompile(`^[a-z][a-z0-9-]{0,63}$`)
	dangerousPathPattern  = regexp.MustCompile(`(?i)(?:^|/)(?:\.git|node_modules)(?:/|$)|[.](?:node|dylib|so|dll|exe)$`)
	dangerousEntryPattern = regexp.MustCompile(`(?i)(?:^|/)(?:\.git|node_modules)(?:/|$)|[.](?:node|dylib|so|dll)$`)
)

type ManifestProtocol struct {
	Name  string `json:"name"`
	Range string `json:"range"`
}

type ManifestProcess struct {
	Scope string `json:"scope"`
}

type ManifestLogoVariant struct {
	Path      string `json:"path"`
	MediaType string `json:"mediaType"`
	SHA256    string `json:"sha256"`
}

// ManifestBrandingLogo requires light logo and allows optional dark logo (P1-10).
type ManifestBrandingLogo struct {
	Light ManifestLogoVariant  `json:"light"`
	Dark  *ManifestLogoVariant `json:"dark,omitempty"`
}

type ManifestBranding struct {
	Logo ManifestBrandingLogo `json:"logo"`
}

type ManifestSkill struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

// ManifestV4 is the exact strict Manifest v4 schema per Section 1.8 & P1-10.
type ManifestV4 struct {
	SchemaVersion int                `json:"schemaVersion"`
	ID            string             `json:"id"`
	DisplayName   string             `json:"displayName"`
	PluginVersion string             `json:"pluginVersion"`
	Entry         string             `json:"entry"`
	Protocol      ManifestProtocol   `json:"protocol"`
	Process       ManifestProcess    `json:"process"`
	Runtime       RuntimeRequirement `json:"runtime"`
	Branding      *ManifestBranding  `json:"branding"`
	Skills        []ManifestSkill    `json:"skills,omitempty"`
}

// ParseAndValidateManifestV4 strictly parses Manifest v4 (rejecting unknown keys),
// requires branding.logo.light (dark optional), preserves full patch SemVer range matching,
// and validates exact Catalog projection parity including runtime.verifiedVersions (P1-10).
func ParseAndValidateManifestV4(raw []byte, catalogEntry *CompiledCatalogEntryV1) (*ManifestV4, error) {
	if len(raw) > MaxManifestBytes {
		return nil, fmt.Errorf("%w: exceeds %d bytes", ErrInvalidManifest, MaxManifestBytes)
	}
	var m ManifestV4
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return nil, fmt.Errorf("%w: parse json: %v", ErrInvalidManifest, err)
	}
	// Reject trailing tokens after top-level JSON object (P1-08).
	if err := ensureJSONEOF(dec); err != nil {
		return nil, fmt.Errorf("%w: trailing json content: %v", ErrInvalidManifest, err)
	}
	// Discriminator-specific strict check on runtime object when kind=="none" (P1-08).
	var rawTop map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawTop); err == nil {
		if rtRaw, ok := rawTop["runtime"]; ok {
			var rtMap map[string]json.RawMessage
			if err := json.Unmarshal(rtRaw, &rtMap); err != nil {
				return nil, fmt.Errorf("%w: runtime must be an object", ErrInvalidManifest)
			}
			if m.Runtime.Kind == "none" && len(rtMap) != 1 {
				return nil, fmt.Errorf("%w: runtime kind=none forbids additional fields", ErrInvalidManifest)
			}
		}
	}
	if m.SchemaVersion != 4 {
		return nil, fmt.Errorf("%w: expected schemaVersion 4, got %d", ErrInvalidManifest, m.SchemaVersion)
	}
	if !proxy.ValidatePluginID(m.ID) {
		return nil, fmt.Errorf("%w: invalid plugin id %q", ErrInvalidManifest, m.ID)
	}
	if strings.TrimSpace(m.DisplayName) == "" {
		return nil, fmt.Errorf("%w: displayName is required", ErrInvalidManifest)
	}
	if !semverPattern.MatchString(m.PluginVersion) {
		return nil, fmt.Errorf("%w: invalid SemVer pluginVersion %q", ErrInvalidManifest, m.PluginVersion)
	}
	if m.Entry == "" || m.Entry == "." || m.Entry == ".." || strings.ContainsAny(m.Entry, `/\`) || dangerousEntryPattern.MatchString(m.Entry) {
		return nil, fmt.Errorf("%w: invalid entry filename %q", ErrInvalidManifest, m.Entry)
	}
	if _, err := ValidateCanonicalRelPath(m.Entry); err != nil {
		return nil, fmt.Errorf("%w: invalid entry filename %q", ErrInvalidManifest, m.Entry)
	}
	if m.Protocol.Name != proxy.ProtocolName {
		return nil, fmt.Errorf("%w: protocol.name must be %q", ErrInvalidManifest, proxy.ProtocolName)
	}
	if err := validateProtocolRange(m.Protocol.Range); err != nil {
		return nil, err
	}
	if m.Process.Scope != string(proxy.ProcessScopeShared) && m.Process.Scope != string(proxy.ProcessScopeSession) {
		return nil, fmt.Errorf("%w: invalid process.scope %q", ErrInvalidManifest, m.Process.Scope)
	}
	if err := validateRuntimeRequirement(m.Runtime); err != nil {
		return nil, err
	}
	// P1-10: branding with light logo is required; dark logo is optional.
	if m.Branding == nil {
		return nil, fmt.Errorf("%w: branding is required", ErrInvalidManifest)
	}
	if err := validateLogoVariant(m.Branding.Logo.Light); err != nil {
		return nil, fmt.Errorf("%w: branding.logo.light: %v", ErrInvalidManifest, err)
	}
	if m.Branding.Logo.Dark != nil {
		if err := validateLogoVariant(*m.Branding.Logo.Dark); err != nil {
			return nil, fmt.Errorf("%w: branding.logo.dark: %v", ErrInvalidManifest, err)
		}
	}
	for _, sk := range m.Skills {
		if strings.TrimSpace(sk.Name) == "" {
			return nil, fmt.Errorf("%w: skill missing name", ErrInvalidManifest)
		}
		if _, err := ValidateCanonicalRelPath(sk.Path); err != nil || dangerousPathPattern.MatchString(sk.Path) {
			return nil, fmt.Errorf("%w: invalid skill path %q", ErrInvalidManifest, sk.Path)
		}
		if !sha256HexPattern.MatchString(sk.SHA256) {
			return nil, fmt.Errorf("%w: invalid skill sha256", ErrInvalidManifest)
		}
	}

	if catalogEntry != nil {
		if err := validateManifestAgainstCatalog(&m, catalogEntry); err != nil {
			return nil, err
		}
	}
	return &m, nil
}

func validateLogoVariant(v ManifestLogoVariant) error {
	if _, err := ValidateCanonicalRelPath(v.Path); err != nil || dangerousPathPattern.MatchString(v.Path) {
		return fmt.Errorf("invalid logo path %q", v.Path)
	}
	if v.MediaType != "image/png" && v.MediaType != "image/webp" {
		return fmt.Errorf("invalid logo mediaType %q", v.MediaType)
	}
	if !sha256HexPattern.MatchString(v.SHA256) {
		return fmt.Errorf("invalid logo sha256")
	}
	return nil
}

// VerifyManifestAssetsOnDisk verifies logo magic bytes + SHA-256 and skill bytes + SHA-256 (P1-10).
func VerifyManifestAssetsOnDisk(dir string, m *ManifestV4) error {
	if m == nil || m.Branding == nil {
		return fmt.Errorf("%w: manifest and branding required", ErrInvalidManifest)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return fmt.Errorf("catalog: open plugin root: %w", err)
	}
	defer root.Close()

	verifyLogo := func(v ManifestLogoVariant) error {
		data, err := root.ReadFile(v.Path)
		if err != nil {
			return fmt.Errorf("%w: missing logo %q: %v", ErrInvalidManifest, v.Path, err)
		}
		if len(data) > MaxCatalogLogoBytes {
			return fmt.Errorf("%w: logo %q exceeds %d bytes", ErrInvalidManifest, v.Path, MaxCatalogLogoBytes)
		}
		if err := VerifyImageMagic(data, v.MediaType); err != nil {
			return err
		}
		return VerifySHA256(data, v.SHA256)
	}

	if err := verifyLogo(m.Branding.Logo.Light); err != nil {
		return err
	}
	if m.Branding.Logo.Dark != nil {
		if err := verifyLogo(*m.Branding.Logo.Dark); err != nil {
			return err
		}
	}
	for _, sk := range m.Skills {
		data, err := root.ReadFile(sk.Path)
		if err != nil {
			return fmt.Errorf("%w: missing skill %q: %v", ErrInvalidManifest, sk.Path, err)
		}
		if len(data) > MaxSkillBytes {
			return fmt.Errorf("%w: skill %q exceeds %d bytes", ErrInvalidManifest, sk.Path, MaxSkillBytes)
		}
		if err := VerifySHA256(data, sk.SHA256); err != nil {
			return err
		}
	}
	return nil
}

// VerifyPluginFilesAgainstManifest verifies that manifest.Entry is present in the
// extracted/receipted file list and that no stray dangerous files (including any
// .exe other than a declared Windows Go binary manifest.Entry) exist.
func VerifyPluginFilesAgainstManifest(files []ReceiptFileEntry, m *ManifestV4) error {
	if m == nil {
		return fmt.Errorf("%w: manifest required", ErrInvalidManifest)
	}
	entryFound := false
	for _, f := range files {
		if f.Path == m.Entry {
			entryFound = true
			if dangerousEntryPattern.MatchString(f.Path) {
				return fmt.Errorf("%w: dangerous entry path %q rejected", ErrPathTraversal, f.Path)
			}
			continue
		}
		if dangerousPathPattern.MatchString(f.Path) {
			return fmt.Errorf("%w: dangerous plugin file %q rejected", ErrPathTraversal, f.Path)
		}
	}
	if !entryFound {
		return fmt.Errorf("%w: manifest entry %q missing from plugin files", ErrInvalidManifest, m.Entry)
	}
	return nil
}

func validateProtocolRange(rng string) error {
	if len(rng) == 0 || len(rng) > 64 || !protocolRangePattern.MatchString(rng) {
		return fmt.Errorf("%w: invalid protocol.range %q", ErrInvalidManifest, rng)
	}
	// Section 1.8 & P1-10: MUST include 2.2.0 and MUST exclude 2.1.0 and 2.0.0 (preserving patch).
	if !rangeIncludesSemver(rng, semverTuple{2, 2, 0}) ||
		rangeIncludesSemver(rng, semverTuple{2, 1, 0}) ||
		rangeIncludesSemver(rng, semverTuple{2, 0, 0}) {
		return fmt.Errorf("%w: protocol.range %q must include 2.2.0 and exclude 2.1.0/2.0.0", ErrInvalidManifest, rng)
	}
	return nil
}

type semverTuple struct {
	maj, min, pat int
}

func cmpSemver(a, b semverTuple) int {
	if a.maj != b.maj {
		if a.maj < b.maj {
			return -1
		}
		return 1
	}
	if a.min != b.min {
		if a.min < b.min {
			return -1
		}
		return 1
	}
	if a.pat != b.pat {
		if a.pat < b.pat {
			return -1
		}
		return 1
	}
	return 0
}

func rangeIncludesSemver(rng string, target semverTuple) bool {
	for _, clause := range strings.Split(rng, "||") {
		clause = strings.TrimSpace(clause)
		if clause == "" {
			continue
		}
		if clauseMatchesSemver(clause, target) {
			return true
		}
	}
	return false
}

func clauseMatchesSemver(clause string, target semverTuple) bool {
	tokens := strings.Fields(clause)
	if len(tokens) == 0 {
		return false
	}
	for _, tok := range tokens {
		if !comparatorMatchesSemver(tok, target) {
			return false
		}
	}
	return true
}

func comparatorMatchesSemver(tok string, target semverTuple) bool {
	if tok == "*" || tok == "x" || tok == "X" {
		return true
	}
	switch {
	case strings.HasPrefix(tok, ">="):
		v, _, ok := parseSemverPart(tok[2:])
		return ok && cmpSemver(target, v) >= 0
	case strings.HasPrefix(tok, "<="):
		v, _, ok := parseSemverPart(tok[2:])
		return ok && cmpSemver(target, v) <= 0
	case strings.HasPrefix(tok, ">"):
		v, _, ok := parseSemverPart(tok[1:])
		return ok && cmpSemver(target, v) > 0
	case strings.HasPrefix(tok, "<"):
		v, _, ok := parseSemverPart(tok[1:])
		return ok && cmpSemver(target, v) < 0
	case strings.HasPrefix(tok, "^"):
		v, _, ok := parseSemverPart(tok[1:])
		if !ok {
			return false
		}
		var upper semverTuple
		if v.maj > 0 {
			upper = semverTuple{v.maj + 1, 0, 0}
		} else if v.min > 0 {
			upper = semverTuple{0, v.min + 1, 0}
		} else {
			upper = semverTuple{0, 0, v.pat + 1}
		}
		return cmpSemver(target, v) >= 0 && cmpSemver(target, upper) < 0
	case strings.HasPrefix(tok, "~"):
		v, parts, ok := parseSemverPart(tok[1:])
		if !ok {
			return false
		}
		upper := semverTuple{v.maj, v.min + 1, 0}
		if parts == 1 {
			upper = semverTuple{v.maj + 1, 0, 0}
		}
		return cmpSemver(target, v) >= 0 && cmpSemver(target, upper) < 0
	case strings.HasPrefix(tok, "="):
		v, _, ok := parseSemverPart(tok[1:])
		return ok && cmpSemver(target, v) == 0
	default:
		v, parts, ok := parseSemverPart(tok)
		if !ok {
			return false
		}
		if parts == 1 {
			return target.maj == v.maj
		}
		if parts == 2 {
			return target.maj == v.maj && target.min == v.min
		}
		return cmpSemver(target, v) == 0
	}
}

func parseSemverPart(s string) (semverTuple, int, bool) {
	rawParts := strings.Split(strings.TrimSpace(s), ".")
	if len(rawParts) < 1 || len(rawParts) > 3 {
		return semverTuple{}, 0, false
	}
	var vals [3]int
	count := 0
	for i, rp := range rawParts {
		if rp == "x" || rp == "X" || rp == "*" {
			break
		}
		n, err := strconv.Atoi(rp)
		if err != nil || n < 0 {
			return semverTuple{}, 0, false
		}
		vals[i] = n
		count++
	}
	if count == 0 {
		return semverTuple{}, 0, false
	}
	return semverTuple{vals[0], vals[1], vals[2]}, count, true
}

func validateRuntimeRequirement(rt RuntimeRequirement) error {
	switch rt.Kind {
	case "none":
		if rt.ID != "" || rt.DisplayName != "" || len(rt.VerifiedVersions) > 0 {
			return fmt.Errorf("%w: runtime.kind=none forbids id, displayName, and verifiedVersions", ErrInvalidManifest)
		}
		return nil
	case "external":
		if !runtimeIDPattern.MatchString(rt.ID) {
			return fmt.Errorf("%w: invalid runtime.id %q", ErrInvalidManifest, rt.ID)
		}
		if len(rt.DisplayName) < 1 || len(rt.DisplayName) > 128 {
			return fmt.Errorf("%w: invalid runtime.displayName", ErrInvalidManifest)
		}
		if len(rt.VerifiedVersions) < 1 || len(rt.VerifiedVersions) > 32 {
			return fmt.Errorf("%w: runtime.verifiedVersions must have 1..32 entries", ErrInvalidManifest)
		}
		seen := map[string]bool{}
		for _, v := range rt.VerifiedVersions {
			if !semverPattern.MatchString(v) || seen[v] {
				return fmt.Errorf("%w: invalid or duplicate runtime version %q", ErrInvalidManifest, v)
			}
			seen[v] = true
		}
		return nil
	default:
		return fmt.Errorf("%w: invalid runtime.kind %q", ErrInvalidManifest, rt.Kind)
	}
}

func validateManifestAgainstCatalog(m *ManifestV4, entry *CompiledCatalogEntryV1) error {
	if m.ID != entry.PluginID {
		return fmt.Errorf("%w: manifest id %q != catalog pluginId %q", ErrInvalidManifest, m.ID, entry.PluginID)
	}
	if m.PluginVersion != entry.Stable.PluginVersion {
		return fmt.Errorf("%w: manifest version %q != catalog version %q", ErrInvalidManifest, m.PluginVersion, entry.Stable.PluginVersion)
	}
	if m.Protocol.Range != entry.Stable.ProtocolRange {
		return fmt.Errorf("%w: manifest protocol.range %q != catalog %q", ErrInvalidManifest, m.Protocol.Range, entry.Stable.ProtocolRange)
	}
	if m.Process.Scope != entry.Stable.ProcessScope {
		return fmt.Errorf("%w: manifest process.scope %q != catalog %q", ErrInvalidManifest, m.Process.Scope, entry.Stable.ProcessScope)
	}
	if entry.Stable.Runtime != nil {
		if m.Runtime.Kind != entry.Stable.Runtime.Kind ||
			m.Runtime.ID != entry.Stable.Runtime.ID ||
			m.Runtime.DisplayName != entry.Stable.Runtime.DisplayName ||
			!slices.Equal(m.Runtime.VerifiedVersions, entry.Stable.Runtime.VerifiedVersions) {
			return fmt.Errorf("%w: manifest runtime does not match catalog projection", ErrInvalidManifest)
		}
	}
	return nil
}

func ensureJSONEOF(dec *json.Decoder) error {
	var extra any
	err := dec.Decode(&extra)
	if errors.Is(err, io.EOF) {
		return nil
	}
	if err != nil {
		return err
	}
	return errors.New("unexpected trailing JSON token")
}

// ParseInstallReceiptV1 strictly decodes raw install-receipt.json bytes enforcing:
// bounded size (<= MaxReceiptBytes), exact 12 keys (no missing/unknown keys), and trailing EOF (P1-08).
func ParseInstallReceiptV1(raw []byte) (*InstallReceiptV1, error) {
	if len(raw) == 0 || len(raw) > MaxReceiptBytes {
		return nil, fmt.Errorf("%w: receipt size %d out of bounds (1..%d)", ErrInvalidReceipt, len(raw), MaxReceiptBytes)
	}
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil {
		return nil, fmt.Errorf("%w: parse receipt map: %v", ErrInvalidReceipt, err)
	}
	requiredKeys := []string{
		"schemaVersion", "sourceId", "catalogSequence", "pluginId",
		"pluginVersion", "platform", "manifestSha256", "archiveSha256",
		"negotiatedProtocol", "processScope", "installedAt", "files",
	}
	if len(rawMap) != len(requiredKeys) {
		return nil, fmt.Errorf("%w: receipt must contain exactly 12 keys, got %d", ErrInvalidReceipt, len(rawMap))
	}
	for _, k := range requiredKeys {
		if _, ok := rawMap[k]; !ok {
			return nil, fmt.Errorf("%w: receipt missing required key %q", ErrInvalidReceipt, k)
		}
	}
	var receipt InstallReceiptV1
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&receipt); err != nil {
		return nil, fmt.Errorf("%w: decode receipt: %v", ErrInvalidReceipt, err)
	}
	if err := ensureJSONEOF(dec); err != nil {
		return nil, fmt.Errorf("%w: trailing content after receipt: %v", ErrInvalidReceipt, err)
	}
	return &receipt, nil
}

// VerifyReceiptBytesOnDisk parses raw install-receipt.json bytes strictly and verifies all files on disk (P1-08).
func VerifyReceiptBytesOnDisk(dir string, raw []byte) (*InstallReceiptV1, error) {
	receipt, err := ParseInstallReceiptV1(raw)
	if err != nil {
		return nil, err
	}
	if err := VerifyReceiptOnDisk(dir, *receipt); err != nil {
		return nil, err
	}
	return receipt, nil
}

type ReceiptFileEntry struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// InstallReceiptV1 is the exact 12-key install-receipt.json format per Section 1.8 & P1-10.
type InstallReceiptV1 struct {
	SchemaVersion      int                `json:"schemaVersion"`
	SourceID           string             `json:"sourceId"`
	CatalogSequence    int                `json:"catalogSequence"`
	PluginID           string             `json:"pluginId"`
	PluginVersion      string             `json:"pluginVersion"`
	Platform           PlatformID         `json:"platform"`
	ManifestSHA256     string             `json:"manifestSha256"`
	ArchiveSHA256      string             `json:"archiveSha256"`
	NegotiatedProtocol string             `json:"negotiatedProtocol"`
	ProcessScope       string             `json:"processScope"`
	InstalledAt        string             `json:"installedAt"`
	Files              []ReceiptFileEntry `json:"files"`
}

// VerifyReceiptOnDisk validates all 12 receipt metadata fields, non-empty inventory,
// manifest.json binding to manifestSha256, and every file on disk (P1-10).
func VerifyReceiptOnDisk(dir string, receipt InstallReceiptV1) error {
	if receipt.SchemaVersion != 1 ||
		receipt.SourceID == "" ||
		receipt.CatalogSequence < 1 ||
		!proxy.ValidatePluginID(receipt.PluginID) ||
		!semverPattern.MatchString(receipt.PluginVersion) ||
		receipt.Platform == "" ||
		!sha256HexPattern.MatchString(receipt.ManifestSHA256) ||
		!sha256HexPattern.MatchString(receipt.ArchiveSHA256) ||
		receipt.NegotiatedProtocol == "" ||
		(receipt.ProcessScope != string(proxy.ProcessScopeShared) && receipt.ProcessScope != string(proxy.ProcessScopeSession)) ||
		receipt.InstalledAt == "" ||
		len(receipt.Files) == 0 {
		return fmt.Errorf("%w: incomplete receipt metadata or empty file inventory", ErrInvalidReceipt)
	}

	expected := make(map[string]ReceiptFileEntry, len(receipt.Files))
	prevPath := ""
	hasManifest := false
	for _, f := range receipt.Files {
		canon, err := ValidateCanonicalRelPath(f.Path)
		if err != nil || canon == "install-receipt.json" {
			return fmt.Errorf("%w: invalid receipt file path %q", ErrInvalidReceipt, f.Path)
		}
		if prevPath != "" && canon <= prevPath {
			return fmt.Errorf("%w: receipt files must be lexicographically sorted", ErrInvalidReceipt)
		}
		prevPath = canon
		if canon == "manifest.json" {
			hasManifest = true
			if f.SHA256 != receipt.ManifestSHA256 {
				return fmt.Errorf("%w: manifest.json sha256 does not match receipt.manifestSha256", ErrInvalidReceipt)
			}
		}
		expected[canon] = f
	}
	if !hasManifest {
		return fmt.Errorf("%w: receipt missing manifest.json entry", ErrInvalidReceipt)
	}

	found := map[string]bool{}
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == dir {
			return nil
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "install-receipt.json" {
			return nil
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: symlink %q forbidden in plugin directory", ErrInvalidReceipt, rel)
		}
		if d.IsDir() {
			return nil
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%w: non-regular file %q forbidden", ErrInvalidReceipt, rel)
		}
		entry, ok := expected[rel]
		if !ok {
			return fmt.Errorf("%w: unexpected file %q on disk", ErrInvalidReceipt, rel)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if int64(len(data)) != entry.Size {
			return fmt.Errorf("%w: size mismatch for %q", ErrChecksumMismatch, rel)
		}
		if err := VerifySHA256(data, entry.SHA256); err != nil {
			return fmt.Errorf("receipt file %q: %w", rel, err)
		}
		found[rel] = true
		return nil
	})
	if err != nil {
		return err
	}
	for rel := range expected {
		if !found[rel] {
			return fmt.Errorf("%w: missing file %q on disk", ErrInvalidReceipt, rel)
		}
	}
	return nil
}

func SortReceiptFiles(files []ReceiptFileEntry) {
	slices.SortFunc(files, func(a, b ReceiptFileEntry) int {
		return strings.Compare(a.Path, b.Path)
	})
}
