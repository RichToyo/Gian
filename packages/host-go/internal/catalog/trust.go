package catalog

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// Compile-time pinned official Catalog trust root per 02-proxy-mcp-im-contract.md Section 1.8.
const (
	OfficialSourceID          = "gian-official"
	OfficialCatalogRepository = "RichToyo/Gian-Proxies"
	OfficialKeyID             = "gian-official-catalog-2026-09"
	OfficialPublicKeyHex      = "8721796e6bdf8798804745396bd2181cd999f261d077f09a6fdaa180091344df"
	OfficialSignedAssetName   = "catalog-assets-v1.json"
	CatalogSignatureAssetName = "catalog-v1.sig"
	CatalogIndexAssetName     = "catalog-v1.json"
	SlimIndex                 = "catalog.json"
	SlimSignature             = "catalog.sig"

	MaxCatalogBundleBytes = 16 * 1024 * 1024 // 16 MiB
	MaxCatalogIndexBytes  = 1 * 1024 * 1024  // 1 MiB
	MaxCatalogDocBytes    = 256 * 1024       // 256 KiB
	MaxCatalogLogoBytes   = 512 * 1024       // 512 KiB
	MaxCatalogFiles       = 1024
	MaxCatalogPlugins     = 128
)

var (
	// AllowedArtifactRepositories is the compile-time allowlist for official proxy artifacts.
	AllowedArtifactRepositories = []string{
		"RichToyo/Gian-Proxies",
		"RichToyo/Gian",
		"RichLogic/Gian-Proxies",
		"RichLogic/Gian",
	}

	// ApprovedRedirectHosts is the compile-time allowlist for GitHub asset redirect hops.
	ApprovedRedirectHosts = []string{
		"github.com",
		"objects.githubusercontent.com",
		"release-assets.githubusercontent.com",
	}

	// ApprovedRuntimeURLPrefixes is the exact Section 1.8 runtime download prefix allowlist.
	ApprovedRuntimeURLPrefixes = []string{
		"https://downloads.claude.ai/claude-code-releases/",
		"https://github.com/openai/codex/releases/download/",
		"https://github.com/MoonshotAI/kimi-code/releases/download/",
		"https://github.com/MoonshotAI/kimi-cli/releases/download/",
		"https://github.com/RichToyo/Gian-Proxies/releases/download/",
		"https://github.com/RichToyo/Gian/releases/download/",
		"https://github.com/RichLogic/Gian-Proxies/releases/download/",
		"https://github.com/RichLogic/Gian/releases/download/",
		"https://x.ai/cli/",
	}

	catalogTagPattern = regexp.MustCompile(`^catalog-v1\.([1-9]\d*)\.0$`)
	sha256HexPattern  = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

var (
	ErrUnknownKeyID         = errors.New("catalog: unknown Ed25519 key id")
	ErrInvalidSignature     = errors.New("catalog: invalid Ed25519 signature")
	ErrSequenceRollback     = errors.New("catalog: sequence rollback rejected")
	ErrSequenceConflict     = errors.New("catalog: CATALOG_SEQUENCE_CONFLICT")
	ErrChecksumMismatch     = errors.New("catalog: SHA-256 checksum mismatch")
	ErrInvalidCatalogBundle = errors.New("catalog: invalid catalog bundle")
	ErrUntrustedURL         = errors.New("catalog: untrusted download url")
	ErrInvalidImageMagic    = errors.New("catalog: invalid image magic bytes")
	ErrRollbackUnavailable  = errors.New("catalog: no previous generation available for rollback")
	ErrUpstreamRateLimited  = errors.New("catalog: upstream GitHub rate limit exceeded")

	repoNamePattern        = regexp.MustCompile(`^[0-9A-Za-z_.-]+/[0-9A-Za-z_.-]+$`)
	releaseDownloadPattern = regexp.MustCompile(`^/([^/]+)/([^/]+)/releases/download/([^/]+)/(.+)$`)
)

type PlatformID string

const (
	PlatformDarwinArm64 PlatformID = "darwin-arm64"
	PlatformDarwinX64   PlatformID = "darwin-x64"
	PlatformLinuxX64    PlatformID = "linux-x64"
	PlatformLinuxArm64  PlatformID = "linux-arm64"
	PlatformWin32X64    PlatformID = "win32-x64"
)

type CatalogSignatureEnvelopeV1 struct {
	SchemaVersion int    `json:"schemaVersion"`
	Algorithm     string `json:"algorithm"`
	KeyID         string `json:"keyId"`
	SignedAsset   string `json:"signedAsset"`
	Signature     string `json:"signature"`
}

type CatalogAssetEntry struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type CatalogAssetManifestV1 struct {
	SchemaVersion int                 `json:"schemaVersion"`
	Files         []CatalogAssetEntry `json:"files"`
}

type DownloadAsset struct {
	URL        string `json:"url"`
	SHA256     string `json:"sha256"`
	Size       int64  `json:"size,omitempty"`
	Repository string `json:"repository,omitempty"`
	Tag        string `json:"tag,omitempty"`
	Asset      string `json:"asset,omitempty"`
	Format     string `json:"format,omitempty"` // "raw" | "tar.gz"
	EntryPath  string `json:"entryRelativePath,omitempty"`
}

// ManagedRuntimeCertificate matches packages/proxy-catalog-contract/src/schemas.ts (P1-06).
type ManagedRuntimeCertificate struct {
	ID     string `json:"id"`
	SHA256 string `json:"sha256"`
}

// ManagedRuntimeDistribution matches packages/proxy-catalog-contract/src/schemas.ts:136-153 (P1-06).
type ManagedRuntimeDistribution struct {
	Kind              string         `json:"kind"` // "native-binary" | "external-app"
	RuntimeID         string         `json:"runtimeId"`
	Version           string         `json:"version"`
	Asset             *DownloadAsset `json:"asset,omitempty"`
	Format            string         `json:"format,omitempty"`            // "raw" | "tar.gz"
	EntryRelativePath string         `json:"entryRelativePath,omitempty"` // native-binary only
	ArtifactSHA256    string         `json:"artifactSha256,omitempty"`    // external-app only
}

// RuntimeCompanion matches packages/proxy-catalog-contract/src/schemas.ts:162-165 (P1-06).
type RuntimeCompanion struct {
	ID           string                     `json:"id"`
	Distribution ManagedRuntimeDistribution `json:"distribution"`
}

// CertifiedRuntimeCombination matches packages/proxy-catalog-contract/src/schemas.ts:155-166 verbatim (P1-06).
type CertifiedRuntimeCombination struct {
	GenerationID string                      `json:"generationId"`
	Certificate  ManagedRuntimeCertificate   `json:"certificate"`
	Runtime      *ManagedRuntimeDistribution `json:"runtime"`
	Companions   []RuntimeCompanion          `json:"companions"`
}

// CatalogAssetRef matches compiled catalog documentation asset references (P1-06).
type CatalogAssetRef struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// CatalogImageRef matches compiled catalog branding image references (P1-06).
type CatalogImageRef struct {
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
	Size      int64  `json:"size"`
	MediaType string `json:"mediaType"`
}

type CompiledDocumentation struct {
	Overview        CatalogAssetRef `json:"overview"`
	Setup           CatalogAssetRef `json:"setup"`
	Usage           CatalogAssetRef `json:"usage"`
	Troubleshooting CatalogAssetRef `json:"troubleshooting"`
}

type CompiledBranding struct {
	Light CatalogImageRef `json:"light"`
	Dark  CatalogImageRef `json:"dark"`
}

type RuntimeRequirement struct {
	Kind             string   `json:"kind"` // "none" | "external"
	ID               string   `json:"id,omitempty"`
	DisplayName      string   `json:"displayName,omitempty"`
	VerifiedVersions []string `json:"verifiedVersions,omitempty"`
}

type CatalogChannelEntry struct {
	PluginVersion string                       `json:"pluginVersion"`
	ProtocolRange string                       `json:"protocolRange"`
	ProcessScope  string                       `json:"processScope"`
	Runtime       *RuntimeRequirement          `json:"runtime"`
	Manifest      *DownloadAsset               `json:"manifest,omitempty"`
	Artifacts     map[PlatformID]DownloadAsset `json:"artifacts"`
	Combination   *CertifiedRuntimeCombination `json:"combination,omitempty"`
}

// CompiledCatalogEntryV1 matches packages/proxy-catalog-contract/src/schemas.ts:285-327 (P1-06).
type CompiledCatalogEntryV1 struct {
	PluginID      string                 `json:"pluginId"`
	DisplayName   string                 `json:"displayName"`
	Tagline       string                 `json:"tagline,omitempty"`
	HomepageURL   string                 `json:"homepageUrl,omitempty"`
	Summary       string                 `json:"summary,omitempty"`
	FeaturedOrder int                    `json:"featuredOrder,omitempty"`
	Documentation *CompiledDocumentation `json:"documentation,omitempty"`
	Branding      *CompiledBranding      `json:"branding,omitempty"`
	Docs          map[string]string      `json:"docs,omitempty"`
	Logos         map[string]string      `json:"logos,omitempty"`
	Stable        CatalogChannelEntry    `json:"stable"`
}

type CatalogIndexV1 struct {
	SchemaVersion int                      `json:"schemaVersion"`
	SourceID      string                   `json:"sourceId"`
	Sequence      int                      `json:"sequence"`
	IssuedAt      string                   `json:"issuedAt"`
	Plugins       []CompiledCatalogEntryV1 `json:"plugins"`
}

func ParseCatalogTag(tag string) (int, error) {
	m := catalogTagPattern.FindStringSubmatch(tag)
	if len(m) != 2 {
		return 0, fmt.Errorf("%w: invalid catalog release tag %q", ErrInvalidCatalogBundle, tag)
	}
	seq, err := strconv.Atoi(m[1])
	if err != nil || seq < 1 {
		return 0, fmt.Errorf("%w: invalid catalog sequence in tag %q", ErrInvalidCatalogBundle, tag)
	}
	return seq, nil
}

// Verifier validates Ed25519 Catalog signatures, source identity, asset inventory, and sequence monotonicity.
type Verifier struct {
	keys             map[string]ed25519.PublicKey
	expectedSourceID string
}

type VerifierOption func(*Verifier)

func WithTrustedKeys(keys map[string]ed25519.PublicKey) VerifierOption {
	return func(v *Verifier) {
		v.keys = make(map[string]ed25519.PublicKey, len(keys))
		for k, pub := range keys {
			cp := make(ed25519.PublicKey, len(pub))
			copy(cp, pub)
			v.keys[k] = cp
		}
	}
}

func WithExpectedSourceID(sourceID string) VerifierOption {
	return func(v *Verifier) {
		v.expectedSourceID = sourceID
	}
}

func NewVerifier(opts ...VerifierOption) *Verifier {
	rawPub, err := hex.DecodeString(OfficialPublicKeyHex)
	if err != nil || len(rawPub) != ed25519.PublicKeySize {
		panic("catalog: invalid compile-time pinned Ed25519 public key")
	}
	v := &Verifier{
		keys: map[string]ed25519.PublicKey{
			OfficialKeyID: ed25519.PublicKey(rawPub),
		},
		expectedSourceID: OfficialSourceID,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(v)
		}
	}
	return v
}

func (v *Verifier) VerifyAssetsSignature(sigBytes, assetsManifestBytes []byte) (*CatalogSignatureEnvelopeV1, error) {
	return v.verifySignature(sigBytes, assetsManifestBytes, OfficialSignedAssetName)
}

func (v *Verifier) verifySignature(sigBytes, assetsManifestBytes []byte, name string) (*CatalogSignatureEnvelopeV1, error) {
	var env CatalogSignatureEnvelopeV1
	dec := json.NewDecoder(bytes.NewReader(sigBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&env); err != nil || !json.Valid(sigBytes) {
		return nil, fmt.Errorf("%w: parse catalog signature: %v", ErrInvalidSignature, err)
	}
	if env.SchemaVersion != 1 || env.Algorithm != "Ed25519" || env.SignedAsset != name {
		return nil, fmt.Errorf("%w: invalid signature envelope metadata", ErrInvalidSignature)
	}
	pub, ok := v.keys[env.KeyID]
	if !ok || len(pub) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("%w: %q", ErrUnknownKeyID, env.KeyID)
	}
	if len(env.Signature) != 88 {
		return nil, fmt.Errorf("%w: signature must be 88-char base64, got %d", ErrInvalidSignature, len(env.Signature))
	}
	sigRaw, err := base64.StdEncoding.DecodeString(env.Signature)
	if err != nil || len(sigRaw) != ed25519.SignatureSize {
		return nil, fmt.Errorf("%w: decode base64 signature", ErrInvalidSignature)
	}
	if !ed25519.Verify(pub, assetsManifestBytes, sigRaw) {
		return nil, ErrInvalidSignature
	}
	return &env, nil
}

// VerifyBundle executes the complete Section 1.8 & P1-09 verification chain:
// - Ed25519 signature check over catalog-assets-v1.json
// - Exact inventory parity (rejects undeclared files as well as missing/corrupted files)
// - Source ID verification against expectedSourceID
// - Complete plugin entry, artifact URL/SHA-256, doc/logo size & magic, and combination validation
// - Sequence monotonicity check against watermark.
func (v *Verifier) VerifyBundle(sigBytes, assetsManifestBytes []byte, files map[string][]byte, watermark int) (*CatalogIndexV1, error) {
	return v.verifyLegacy(sigBytes, assetsManifestBytes, files, watermark, false)
}

func (v *Verifier) verifyLegacy(sigBytes, assetsManifestBytes []byte, files map[string][]byte, watermark int, indexOnly bool) (*CatalogIndexV1, error) {
	if _, err := v.VerifyAssetsSignature(sigBytes, assetsManifestBytes); err != nil {
		return nil, err
	}

	var manifest CatalogAssetManifestV1
	dec := json.NewDecoder(bytes.NewReader(assetsManifestBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&manifest); err != nil || !json.Valid(assetsManifestBytes) {
		return nil, fmt.Errorf("%w: parse catalog-assets-v1.json: %v", ErrInvalidCatalogBundle, err)
	}
	if manifest.SchemaVersion != 1 || len(manifest.Files) < 1 || len(manifest.Files) > MaxCatalogFiles {
		return nil, fmt.Errorf("%w: invalid asset manifest file count %d", ErrInvalidCatalogBundle, len(manifest.Files))
	}

	seenPaths := make(map[string]bool, len(manifest.Files))
	var totalBytes int64
	var indexBytes []byte

	for _, entry := range manifest.Files {
		canonPath, err := ValidateCanonicalRelPath(entry.Path)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid asset path %q: %v", ErrInvalidCatalogBundle, entry.Path, err)
		}
		if canonPath == OfficialSignedAssetName || canonPath == CatalogSignatureAssetName {
			return nil, fmt.Errorf("%w: asset manifest must exclude %s", ErrInvalidCatalogBundle, canonPath)
		}
		if seenPaths[canonPath] {
			return nil, fmt.Errorf("%w: duplicate asset path %q", ErrInvalidCatalogBundle, canonPath)
		}
		seenPaths[canonPath] = true

		if entry.Size < 0 {
			return nil, fmt.Errorf("%w: negative file size for %q", ErrInvalidCatalogBundle, canonPath)
		}
		if entry.Size > MaxCatalogBundleBytes-totalBytes {
			return nil, fmt.Errorf("%w: catalog bundle exceeds %d bytes", ErrInvalidCatalogBundle, MaxCatalogBundleBytes)
		}

		totalBytes += entry.Size
		if indexOnly && canonPath != CatalogIndexAssetName {
			continue
		}
		raw, ok := files[canonPath]
		if !ok {
			return nil, fmt.Errorf("%w: missing asset file %q", ErrInvalidCatalogBundle, canonPath)
		}
		if int64(len(raw)) != entry.Size {
			return nil, fmt.Errorf("%w: asset %q size mismatch (expected %d, got %d)", ErrChecksumMismatch, canonPath, entry.Size, len(raw))
		}
		if err := VerifySHA256(raw, entry.SHA256); err != nil {
			return nil, fmt.Errorf("catalog asset %q: %w", canonPath, err)
		}

		if canonPath == CatalogIndexAssetName {
			if len(raw) > MaxCatalogIndexBytes {
				return nil, fmt.Errorf("%w: catalog-v1.json exceeds %d bytes", ErrInvalidCatalogBundle, MaxCatalogIndexBytes)
			}
			indexBytes = raw
		}
	}

	// P1-09: Reject any undeclared files in the bundle!
	for filePath := range files {
		if filePath == OfficialSignedAssetName || filePath == CatalogSignatureAssetName {
			continue
		}
		if !seenPaths[filePath] {
			return nil, fmt.Errorf("%w: undeclared file %q in catalog bundle", ErrInvalidCatalogBundle, filePath)
		}
	}

	if indexBytes == nil {
		return nil, fmt.Errorf("%w: bundle missing %s", ErrInvalidCatalogBundle, CatalogIndexAssetName)
	}

	var index CatalogIndexV1
	if err := json.Unmarshal(indexBytes, &index); err != nil {
		return nil, fmt.Errorf("%w: parse catalog-v1.json: %v", ErrInvalidCatalogBundle, err)
	}
	if index.SchemaVersion != 1 {
		return nil, ErrInvalidCatalogBundle
	}
	if indexOnly {
		stripPresentation(&index)
	}
	return v.validateIndex(index, files, watermark)
}

func stripPresentation(index *CatalogIndexV1) {
	for i := range index.Plugins {
		p := &index.Plugins[i]
		p.Docs, p.Logos, p.Documentation, p.Branding = nil, nil, nil, nil
		p.Summary = ""
	}
}

func (v *Verifier) validateIndex(index CatalogIndexV1, files map[string][]byte, watermark int) (*CatalogIndexV1, error) {
	if index.SourceID == "" || index.Sequence < 1 || index.IssuedAt == "" {
		return nil, fmt.Errorf("%w: invalid catalog index header", ErrInvalidCatalogBundle)
	}
	if v.expectedSourceID != "" && index.SourceID != v.expectedSourceID {
		return nil, fmt.Errorf("%w: unexpected sourceId %q (expected %q)", ErrInvalidCatalogBundle, index.SourceID, v.expectedSourceID)
	}
	if watermark > 0 && index.Sequence < watermark {
		return nil, fmt.Errorf("%w: got sequence %d < watermark %d", ErrSequenceRollback, index.Sequence, watermark)
	}
	if len(index.Plugins) < 1 || len(index.Plugins) > MaxCatalogPlugins {
		return nil, fmt.Errorf("%w: invalid plugin count %d", ErrInvalidCatalogBundle, len(index.Plugins))
	}

	seenPlugins := make(map[string]bool, len(index.Plugins))
	for _, p := range index.Plugins {
		if err := validateCatalogPluginEntry(p, files); err != nil {
			return nil, err
		}
		if seenPlugins[p.PluginID] {
			return nil, fmt.Errorf("%w: duplicate pluginId %q", ErrInvalidCatalogBundle, p.PluginID)
		}
		seenPlugins[p.PluginID] = true
	}

	return &index, nil
}

func validateCatalogPluginEntry(p CompiledCatalogEntryV1, files map[string][]byte) error {
	if !proxy.ValidatePluginID(p.PluginID) || strings.TrimSpace(p.DisplayName) == "" {
		return fmt.Errorf("%w: invalid plugin entry identity %q", ErrInvalidCatalogBundle, p.PluginID)
	}
	if !semverPattern.MatchString(p.Stable.PluginVersion) {
		return fmt.Errorf("%w: invalid pluginVersion %q for %s", ErrInvalidCatalogBundle, p.Stable.PluginVersion, p.PluginID)
	}
	if err := validateProtocolRange(p.Stable.ProtocolRange); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidCatalogBundle, err)
	}
	if p.Stable.ProcessScope != string(proxy.ProcessScopeShared) && p.Stable.ProcessScope != string(proxy.ProcessScopeSession) {
		return fmt.Errorf("%w: invalid processScope %q", ErrInvalidCatalogBundle, p.Stable.ProcessScope)
	}
	if p.Stable.Runtime != nil {
		if err := validateRuntimeRequirement(*p.Stable.Runtime); err != nil {
			return fmt.Errorf("%w: %v", ErrInvalidCatalogBundle, err)
		}
	}
	if p.Stable.Manifest != nil {
		if !sha256HexPattern.MatchString(p.Stable.Manifest.SHA256) || p.Stable.Manifest.Size < 1 {
			return fmt.Errorf("%w: invalid manifest coordinate for %s", ErrInvalidCatalogBundle, p.PluginID)
		}
		if err := ValidateDownloadURL(p.Stable.Manifest.URL, false); err != nil {
			return fmt.Errorf("%w: manifest url for %s: %v", ErrInvalidCatalogBundle, p.PluginID, err)
		}
	}
	for plat, asset := range p.Stable.Artifacts {
		if !sha256HexPattern.MatchString(asset.SHA256) {
			return fmt.Errorf("%w: invalid artifact sha256 for %s/%s", ErrInvalidCatalogBundle, p.PluginID, plat)
		}
		if err := ValidateDownloadURL(asset.URL, false); err != nil {
			return fmt.Errorf("%w: artifact url for %s/%s: %v", ErrInvalidCatalogBundle, p.PluginID, plat, err)
		}
	}
	if p.Stable.Combination != nil {
		if err := validateCertifiedCombination(p.PluginID, p.Stable.Combination); err != nil {
			return err
		}
	}
	// Validate compiled TS documentation & branding asset refs (P1-06, P1-09).
	if p.Documentation != nil {
		docRefs := map[string]CatalogAssetRef{
			"overview":        p.Documentation.Overview,
			"setup":           p.Documentation.Setup,
			"usage":           p.Documentation.Usage,
			"troubleshooting": p.Documentation.Troubleshooting,
		}
		for key, ref := range docRefs {
			raw, ok := files[ref.Path]
			if !ok || len(raw) > MaxCatalogDocBytes || int64(len(raw)) != ref.Size {
				return fmt.Errorf("%w: invalid compiled doc %s (%q)", ErrInvalidCatalogBundle, key, ref.Path)
			}
			if err := VerifySHA256(raw, ref.SHA256); err != nil {
				return fmt.Errorf("%w: compiled doc %s checksum: %v", ErrInvalidCatalogBundle, key, err)
			}
		}
	}
	if p.Branding != nil {
		for variant, ref := range map[string]CatalogImageRef{"light": p.Branding.Light, "dark": p.Branding.Dark} {
			raw, ok := files[ref.Path]
			if !ok || len(raw) > MaxCatalogLogoBytes || int64(len(raw)) != ref.Size {
				return fmt.Errorf("%w: invalid compiled branding %s (%q)", ErrInvalidCatalogBundle, variant, ref.Path)
			}
			if err := VerifySHA256(raw, ref.SHA256); err != nil {
				return fmt.Errorf("%w: compiled branding %s checksum: %v", ErrInvalidCatalogBundle, variant, err)
			}
			if err := VerifyImageMagic(raw, ref.MediaType); err != nil {
				return fmt.Errorf("%w: compiled branding %s: %v", ErrInvalidCatalogBundle, variant, err)
			}
		}
	}
	// Validate optional docs & logos bounds/magic bytes (P1-09).
	for key, relPath := range p.Docs {
		switch key {
		case "overview", "setup", "usage", "troubleshooting":
		default:
			return fmt.Errorf("%w: unknown doc key %q", ErrInvalidCatalogBundle, key)
		}
		raw, ok := files[relPath]
		if !ok || len(raw) > MaxCatalogDocBytes {
			return fmt.Errorf("%w: missing or oversized doc %q", ErrInvalidCatalogBundle, relPath)
		}
	}
	for variant, relPath := range p.Logos {
		if variant != "light" && variant != "dark" {
			return fmt.Errorf("%w: unknown logo variant %q", ErrInvalidCatalogBundle, variant)
		}
		raw, ok := files[relPath]
		if !ok || len(raw) > MaxCatalogLogoBytes {
			return fmt.Errorf("%w: missing or oversized logo %q", ErrInvalidCatalogBundle, relPath)
		}
		mediaType := "image/png"
		if strings.HasSuffix(strings.ToLower(relPath), ".webp") {
			mediaType = "image/webp"
		}
		if err := VerifyImageMagic(raw, mediaType); err != nil {
			return fmt.Errorf("%w: logo %q: %v", ErrInvalidCatalogBundle, relPath, err)
		}
	}
	return nil
}

func validateCertifiedCombination(pluginID string, comb *CertifiedRuntimeCombination) error {
	if strings.TrimSpace(comb.GenerationID) == "" || len(comb.GenerationID) > 128 {
		return fmt.Errorf("%w: invalid combination.generationId for %s", ErrInvalidCatalogBundle, pluginID)
	}
	if strings.TrimSpace(comb.Certificate.ID) == "" || !sha256HexPattern.MatchString(comb.Certificate.SHA256) {
		return fmt.Errorf("%w: invalid combination.certificate for %s", ErrInvalidCatalogBundle, pluginID)
	}
	if comb.Runtime != nil {
		if err := validateRuntimeDistribution(pluginID, *comb.Runtime, true); err != nil {
			return err
		}
	}
	if len(comb.Companions) > 16 {
		return fmt.Errorf("%w: combination.companions exceeds 16 for %s", ErrInvalidCatalogBundle, pluginID)
	}
	for _, comp := range comb.Companions {
		if strings.TrimSpace(comp.ID) == "" || len(comp.ID) > 128 {
			return fmt.Errorf("%w: invalid companion id for %s", ErrInvalidCatalogBundle, pluginID)
		}
		if comp.Distribution.Kind != "native-binary" {
			return fmt.Errorf("%w: companion %q distribution must be native-binary", ErrInvalidCatalogBundle, comp.ID)
		}
		if err := validateRuntimeDistribution(pluginID, comp.Distribution, false); err != nil {
			return err
		}
	}
	return nil
}

func validateRuntimeDistribution(pluginID string, dist ManagedRuntimeDistribution, allowExternalApp bool) error {
	if !runtimeIDPattern.MatchString(dist.RuntimeID) || !semverPattern.MatchString(dist.Version) {
		return fmt.Errorf("%w: invalid runtime distribution identity for %s", ErrInvalidCatalogBundle, pluginID)
	}
	switch dist.Kind {
	case "native-binary":
		if dist.Asset == nil || !sha256HexPattern.MatchString(dist.Asset.SHA256) || dist.Asset.Size < 1 {
			return fmt.Errorf("%w: invalid native-binary asset for %s", ErrInvalidCatalogBundle, pluginID)
		}
		if err := ValidateDownloadURL(dist.Asset.URL, true); err != nil {
			return fmt.Errorf("%w: runtime asset url for %s: %v", ErrInvalidCatalogBundle, pluginID, err)
		}
		if dist.Format != "raw" && dist.Format != "tar.gz" {
			return fmt.Errorf("%w: invalid native-binary format %q for %s", ErrInvalidCatalogBundle, dist.Format, pluginID)
		}
		if _, err := ValidateCanonicalRelPath(dist.EntryRelativePath); err != nil {
			return fmt.Errorf("%w: invalid native-binary entryRelativePath: %v", ErrInvalidCatalogBundle, err)
		}
		if dist.ArtifactSHA256 != "" {
			return fmt.Errorf("%w: native-binary forbids artifactSha256", ErrInvalidCatalogBundle)
		}
		return nil
	case "external-app":
		if !allowExternalApp {
			return fmt.Errorf("%w: external-app not allowed here", ErrInvalidCatalogBundle)
		}
		if !sha256HexPattern.MatchString(dist.ArtifactSHA256) {
			return fmt.Errorf("%w: external-app requires valid artifactSha256 for %s", ErrInvalidCatalogBundle, pluginID)
		}
		if dist.Asset != nil || dist.Format != "" || dist.EntryRelativePath != "" {
			return fmt.Errorf("%w: external-app forbids native-binary fields", ErrInvalidCatalogBundle)
		}
		return nil
	default:
		return fmt.Errorf("%w: invalid runtime distribution kind %q", ErrInvalidCatalogBundle, dist.Kind)
	}
}

func VerifySHA256(data []byte, expectedHex string) error {
	if !sha256HexPattern.MatchString(expectedHex) {
		return fmt.Errorf("%w: invalid expected sha256 %q", ErrChecksumMismatch, expectedHex)
	}
	sum := sha256.Sum256(data)
	actualHex := hex.EncodeToString(sum[:])
	if subtle.ConstantTimeCompare([]byte(actualHex), []byte(expectedHex)) != 1 {
		return fmt.Errorf("%w: expected %s, got %s", ErrChecksumMismatch, expectedHex, actualHex)
	}
	return nil
}

func ComputeSHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func VerifyImageMagic(data []byte, mediaType string) error {
	switch mediaType {
	case "image/png":
		pngSig := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
		if len(data) < len(pngSig) || !bytes.Equal(data[:len(pngSig)], pngSig) {
			return fmt.Errorf("%w: expected PNG signature", ErrInvalidImageMagic)
		}
		return nil
	case "image/webp":
		if len(data) < 12 || !bytes.Equal(data[:4], []byte("RIFF")) || !bytes.Equal(data[8:12], []byte("WEBP")) {
			return fmt.Errorf("%w: expected WebP RIFF/WEBP signature", ErrInvalidImageMagic)
		}
		return nil
	default:
		return fmt.Errorf("%w: unsupported image mediaType %q", ErrInvalidImageMagic, mediaType)
	}
}

// ValidateDownloadURL strictly validates initial artifact URLs matching
// packages/proxy-catalog-contract/src/url-policy.ts (P0-02, P1-08, P2-02):
//   - HTTPS only, default port (no explicit port), no userinfo, no query/fragment, no traversal.
//   - For plugin artifacts (allowRuntimePrefixes=false): exact decoded GitHub release coordinates
//     `/<owner>/<repo>/releases/download/<tag>/<canonical-asset>` in AllowedArtifactRepositories!
//   - For managed runtime artifacts (allowRuntimePrefixes=true): exact approved prefix match with
//     no decoded traversal or control chars.
func ValidateDownloadURL(rawURL string, allowRuntimePrefixes bool) error {
	u, err := parseStrictHTTPS(rawURL)
	if err != nil {
		return err
	}
	if u.RawQuery != "" || u.Fragment != "" || u.Port() != "" {
		return fmt.Errorf("%w: query, fragment, and explicit port are forbidden", ErrUntrustedURL)
	}
	// Reject any decoded '.', '..', or control characters in path segments (P2-02).
	for _, seg := range strings.Split(u.EscapedPath(), "/") {
		dec, derr := url.PathUnescape(seg)
		if derr != nil || dec == "." || dec == ".." || hasControlChar(dec) {
			return fmt.Errorf("%w: unsafe path segment %q", ErrUntrustedURL, seg)
		}
	}
	if allowRuntimePrefixes {
		for _, prefix := range ApprovedRuntimeURLPrefixes {
			if strings.HasPrefix(rawURL, prefix) {
				// If it is a GitHub release URL, ALSO enforce exact release-download coordinates!
				if strings.EqualFold(u.Hostname(), "github.com") {
					if err := validateGitHubReleasePath(u.EscapedPath(), nil); err != nil {
						return err
					}
				}
				return nil
			}
		}
		return fmt.Errorf("%w: runtime URL does not match any approved prefix", ErrUntrustedURL)
	}
	// Official plugin artifact: must be canonical https://github.com/<allowedRepo>/releases/download/<tag>/<asset>.
	if !strings.EqualFold(u.Hostname(), "github.com") {
		return fmt.Errorf("%w: plugin artifact host %q not allowed", ErrUntrustedURL, u.Hostname())
	}
	return validateGitHubReleasePath(u.EscapedPath(), AllowedArtifactRepositories)
}

func validateGitHubReleasePath(escapedPath string, allowedRepos []string) error {
	m := releaseDownloadPattern.FindStringSubmatch(escapedPath)
	if len(m) != 5 {
		return fmt.Errorf("%w: incomplete or invalid GitHub release-download path %q", ErrUntrustedURL, escapedPath)
	}
	owner, err1 := url.PathUnescape(m[1])
	repo, err2 := url.PathUnescape(m[2])
	tag, err3 := url.PathUnescape(m[3])
	asset, err4 := url.PathUnescape(m[4])
	if err1 != nil || err2 != nil || err3 != nil || err4 != nil {
		return fmt.Errorf("%w: invalid percent encoding in release path", ErrUntrustedURL)
	}
	fullRepo := owner + "/" + repo
	if !repoNamePattern.MatchString(fullRepo) {
		return fmt.Errorf("%w: invalid repository name %q", ErrUntrustedURL, fullRepo)
	}
	if len(allowedRepos) > 0 && !slices.Contains(allowedRepos, fullRepo) {
		return fmt.Errorf("%w: repository %q is not in AllowedArtifactRepositories", ErrUntrustedURL, fullRepo)
	}
	if len(tag) == 0 || len(tag) > 255 || tag == "." || tag == ".." || hasControlChar(tag) || strings.Contains(tag, "/") {
		return fmt.Errorf("%w: invalid release tag %q", ErrUntrustedURL, tag)
	}
	if _, err := ValidateCanonicalRelPath(asset); err != nil {
		return fmt.Errorf("%w: invalid release asset %q: %v", ErrUntrustedURL, asset, err)
	}
	return nil
}

func hasControlChar(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

// ValidateRedirectURL validates redirect target hops during artifact download (P1-08).
func ValidateRedirectURL(rawURL string, allowRuntimePrefixes bool) error {
	u, err := parseStrictHTTPS(rawURL)
	if err != nil {
		return err
	}
	host := strings.ToLower(u.Hostname())
	if host == "objects.githubusercontent.com" || host == "release-assets.githubusercontent.com" {
		return nil
	}
	return ValidateDownloadURL(rawURL, allowRuntimePrefixes)
}

func parseStrictHTTPS(rawURL string) (*url.URL, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUntrustedURL, err)
	}
	if u.Scheme != "https" {
		return nil, fmt.Errorf("%w: scheme must be https", ErrUntrustedURL)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: credentials in URL are forbidden", ErrUntrustedURL)
	}
	if u.Port() != "" && u.Port() != "443" {
		return nil, fmt.Errorf("%w: non-default port %q forbidden", ErrUntrustedURL, u.Port())
	}
	if u.Hostname() == "" {
		return nil, fmt.Errorf("%w: missing hostname", ErrUntrustedURL)
	}
	return u, nil
}
