package catalog

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

const (
	MaxRuntimeCandidates   = 32
	MaxRuntimeSetupActions = 16
	MaxQuotaWindows        = 64
	MaxQuotaBalances       = 16

	// Fingerprint budgets per Section 1.8 & P1-12.
	ExternalFingerprintMaxFiles   = 4096
	ExternalFingerprintMaxBytes   = 64 * 1024 * 1024
	ExternalFingerprintMaxEntries = 8192
	ExternalFingerprintMaxDepth   = 8

	ManagedFingerprintMaxFiles   = 65536
	ManagedFingerprintMaxBytes   = 768 * 1024 * 1024
	ManagedFingerprintMaxEntries = 100000
	ManagedFingerprintMaxDepth   = 64
)

type ArtifactFetcher func(ctx context.Context, rawURL string, maxBytes int64) ([]byte, error)

type PluginSelfTestGate func(ctx context.Context, entryPath string, manifest *ManifestV4) (negotiatedProtocol string, err error)
type PluginBootstrapGate func(ctx context.Context, entryPath string, pluginID string) (negotiatedProtocol string, err error)
type RuntimeInstallPlanGate func(ctx context.Context, pluginID string, params proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error)

type ManagerOptions struct {
	DataDir                  string
	Verifier                 *Verifier
	GitHubBroker             *desktop.GitHubBrokerClient
	Fetcher                  ArtifactFetcher
	HTTPClient               *http.Client
	AllowAnonymousSync       bool
	AnonymousAPIBaseURL      string
	AnonymousDownloadBaseURL string
	AnonymousHTTPClient      *http.Client
	SelfTestGate             PluginSelfTestGate
	BootstrapGate            PluginBootstrapGate
	InstallPlanGate          RuntimeInstallPlanGate
	BundledProxyEntries      map[string]string
}

type CatalogPointerState struct {
	SourceID  string `json:"sourceId"`
	Sequence  int    `json:"sequence"`
	ETag      string `json:"etag,omitempty"`
	UpdatedAt string `json:"updatedAt"`
}

type ManagedRuntimeInstallRequest struct {
	RuntimeID         string
	Version           string
	Platform          PlatformID
	ArtifactURL       string
	ArtifactSHA256    string
	Format            string // "tar.gz" | "raw"
	EntryRelativePath string
	GenerationID      string
	Certificate       *ManagedRuntimeCertificate
}

// Exact shared contract DTOs matching packages/shared/src/managed-runtime.ts:24-80 verbatim (P1-08).
type RuntimeGenerationProxyRef struct {
	PluginVersion  string `json:"pluginVersion"`
	ManifestSHA256 string `json:"manifestSha256"`
	ArtifactSHA256 string `json:"artifactSha256"`
	EntryPath      string `json:"entryPath"`
	ProcessScope   string `json:"processScope"`
	ProtocolRange  string `json:"protocolRange"`
}

type RuntimeGenerationRuntimeRef struct {
	RuntimeID      string `json:"runtimeId"`
	Version        string `json:"version"`
	ArtifactSHA256 string `json:"artifactSha256"`
	EntryPath      string `json:"entryPath"`
	Ownership      string `json:"ownership"` // "managed" | "external-app"
}

type RuntimeGenerationCompanionRef struct {
	ID             string `json:"id"`
	Version        string `json:"version"`
	ArtifactSHA256 string `json:"artifactSha256"`
	EntryPath      string `json:"entryPath"`
}

type RuntimeGenerationCertificateRef struct {
	ID     string `json:"id"`
	SHA256 string `json:"sha256"`
}

type ManagedRuntimeState struct {
	SchemaVersion     int                        `json:"schemaVersion"`
	GenerationID      string                     `json:"generationId,omitempty"`
	Certificate       *ManagedRuntimeCertificate `json:"certificate,omitempty"`
	RuntimeID         string                     `json:"runtimeId"`
	Version           string                     `json:"version"`
	Platform          PlatformID                 `json:"platform"`
	ArtifactSHA256    string                     `json:"artifactSha256"`
	Directory         string                     `json:"directory"`
	EntryRelativePath string                     `json:"entryRelativePath"`
	EntryPath         string                     `json:"entryPath"`
	Fingerprint       string                     `json:"fingerprint"`
	ActivatedAt       string                     `json:"activatedAt"`
}

// ManagedRuntimeGeneration matches packages/shared/src/managed-runtime.ts:55-67 verbatim (P1-08).
type ManagedRuntimeGeneration struct {
	SchemaVersion int                             `json:"schemaVersion"`
	GenerationID  string                          `json:"generationId"`
	PluginID      string                          `json:"pluginId"`
	Platform      PlatformID                      `json:"platform"`
	Proxy         RuntimeGenerationProxyRef       `json:"proxy"`
	Runtime       *RuntimeGenerationRuntimeRef    `json:"runtime"`
	Companions    []RuntimeGenerationCompanionRef `json:"companions"`
	Certificate   RuntimeGenerationCertificateRef `json:"certificate"`
	State         string                          `json:"state"` // "staged" | "active" | "retired" | "failed"
	InstalledAt   string                          `json:"installedAt"`
	ActivatedAt   *string                         `json:"activatedAt"`
}

// MarshalJSON guarantees companions always serializes as [] instead of null.
func (g ManagedRuntimeGeneration) MarshalJSON() ([]byte, error) {
	type alias ManagedRuntimeGeneration
	a := alias(g)
	if a.Companions == nil {
		a.Companions = []RuntimeGenerationCompanionRef{}
	}
	return json.Marshal(a)
}

// ManagedRuntimeStatus matches packages/shared/src/managed-runtime.ts:76-80 verbatim (P1-08).
type ManagedRuntimeStatus struct {
	PluginID string                     `json:"pluginId"`
	Active   *ManagedRuntimeGeneration  `json:"active"`
	Staged   []ManagedRuntimeGeneration `json:"staged"`
}

func (s ManagedRuntimeStatus) MarshalJSON() ([]byte, error) {
	type alias ManagedRuntimeStatus
	a := alias(s)
	if a.Staged == nil {
		a.Staged = []ManagedRuntimeGeneration{}
	}
	return json.Marshal(a)
}

// persistedRuntimeGeneration stores internal content-addressed verification metadata alongside
// the public ManagedRuntimeGeneration so ActiveRuntimeForPlugin can verify every component on disk
// independently without relying on mutable per-runtimeId active.json pointers (P1-07).
type persistedRuntimeGeneration struct {
	CatalogSequence int                            `json:"catalogSequence"`
	Generation      ManagedRuntimeGeneration       `json:"generation"`
	RuntimeState    *ManagedRuntimeState           `json:"runtimeState,omitempty"`
	CompanionsMap   map[string]ManagedRuntimeState `json:"companionsMap,omitempty"`
}

// PluginInstallState tracks the active & prior verified plugin generations on disk (P1-10).
type PluginInstallState struct {
	SchemaVersion int                `json:"schemaVersion"`
	PluginID      string             `json:"pluginId"`
	Version       string             `json:"version"`
	Platform      PlatformID         `json:"platform"`
	Directory     string             `json:"directory"`
	EntryPath     string             `json:"entryPath"`
	Receipt       InstallReceiptV1   `json:"receipt"`
	ActivatedAt   string             `json:"activatedAt"`
	RolledBack    bool               `json:"rolledBack,omitempty"`
	Previous      []PluginGeneration `json:"previous,omitempty"`
}

type PluginGeneration struct {
	Version     string           `json:"version"`
	Platform    PlatformID       `json:"platform"`
	Directory   string           `json:"directory"`
	EntryPath   string           `json:"entryPath"`
	Receipt     InstallReceiptV1 `json:"receipt"`
	ActivatedAt string           `json:"activatedAt"`
}

type ActivationJournal struct {
	RuntimeID      string               `json:"runtimeId"`
	Version        string               `json:"version"`
	ArtifactSHA256 string               `json:"artifactSha256"`
	TargetDir      string               `json:"targetDir"`
	StageDir       string               `json:"stageDir,omitempty"`
	Previous       *ManagedRuntimeState `json:"previous,omitempty"`
	Next           *ManagedRuntimeState `json:"next,omitempty"`
	StartedAt      string               `json:"startedAt"`
}

type catalogWatermarkState struct {
	SourceID  string `json:"sourceId"`
	Sequence  int    `json:"sequence"`
	UpdatedAt string `json:"updatedAt"`
}

// Manager coordinates Ed25519 Catalog verification, immutable generations, anti-rollback,
// GitHub Broker sync, content-addressed Managed Runtime & Plugin lifecycle, and Proxy runtime orchestration.
type Manager struct {
	dataDir                  string
	verifier                 *Verifier
	githubBroker             *desktop.GitHubBrokerClient
	fetcher                  ArtifactFetcher
	allowAnonymousSync       bool
	anonymousAPIBaseURL      string
	anonymousDownloadBaseURL string
	anonymousHTTPClient      *http.Client
	selfTestGate             PluginSelfTestGate
	bootstrapGate            PluginBootstrapGate
	installPlanGate          RuntimeInstallPlanGate
	bundledProxyEntries      map[string]string
	quotaIdentityNonce       string // stable per Host lifetime (P1-19)

	mu            sync.RWMutex
	installMu     sync.Mutex
	providerMu    sync.Mutex
	providerLocks map[string]*sync.Mutex
	verifiedTrees sync.Map
	current       *CatalogIndexV1
	etag          string
	lastSyncErr   *SyncError
}

func NewManager(opts ManagerOptions) *Manager {
	v := opts.Verifier
	if v == nil {
		v = NewVerifier()
	}
	fetcher := opts.Fetcher
	if fetcher == nil {
		fetcher = makeHardenedHTTPFetcher(opts.HTTPClient, true)
	}
	nonceBytes := make([]byte, 32)
	_, _ = rand.Read(nonceBytes)
	var bundled map[string]string
	if len(opts.BundledProxyEntries) > 0 {
		bundled = make(map[string]string, len(opts.BundledProxyEntries))
		for rawID, rawPath := range opts.BundledProxyEntries {
			canonID := proxy.CanonicalProviderID(rawID)
			trimmed := strings.TrimSpace(rawPath)
			if canonID != "" && trimmed != "" {
				bundled[canonID] = trimmed
			}
		}
	}
	m := &Manager{
		dataDir:                  opts.DataDir,
		verifier:                 v,
		githubBroker:             opts.GitHubBroker,
		fetcher:                  fetcher,
		allowAnonymousSync:       opts.AllowAnonymousSync,
		anonymousAPIBaseURL:      opts.AnonymousAPIBaseURL,
		anonymousDownloadBaseURL: opts.AnonymousDownloadBaseURL,
		anonymousHTTPClient:      opts.AnonymousHTTPClient,
		selfTestGate:             opts.SelfTestGate,
		bootstrapGate:            opts.BootstrapGate,
		installPlanGate:          opts.InstallPlanGate,
		bundledProxyEntries:      bundled,
		quotaIdentityNonce:       hex.EncodeToString(nonceBytes),
		providerLocks:            make(map[string]*sync.Mutex),
	}
	// P1-06: Wire real production self-test, bootstrap handshake, and install-plan gates by default!
	if m.selfTestGate == nil {
		m.selfTestGate = m.defaultProductionSelfTestGate
	}
	if m.bootstrapGate == nil {
		m.bootstrapGate = m.defaultProductionBootstrapGate
	}
	if m.installPlanGate == nil {
		m.installPlanGate = m.defaultProductionInstallPlanGate
	}
	if opts.DataDir != "" {
		_ = m.RecoverActivationJournals()
	}
	return m
}

func resolvePluginCommand(entryPath string) (string, []string, error) {
	ext := strings.ToLower(filepath.Ext(entryPath))
	if ext == ".js" || ext == ".mjs" || ext == ".cjs" {
		nodeBin := proxy.ResolveNodeBinary(os.Getenv)
		if nodeBin == "" {
			return "", nil, fmt.Errorf("catalog: node runtime not found for %q", entryPath)
		}
		return nodeBin, []string{entryPath}, nil
	}
	return entryPath, nil, nil
}

func (m *Manager) defaultProductionSelfTestGate(ctx context.Context, entryPath string, manifest *ManifestV4) (string, error) {
	if manifest == nil {
		return "", ErrInvalidManifest
	}
	cmdBin, args, err := resolvePluginCommand(entryPath)
	if err != nil {
		return "", err
	}
	tctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	fullArgs := append(args, "--self-test")
	cmd := exec.CommandContext(tctx, cmdBin, fullArgs...)
	cmd.Env = proxy.BuildMinimalPluginEnv(os.Environ(), proxy.MinimalPluginEnvOptions{
		PluginID:         manifest.ID,
		ProtocolVersions: []string{"2.2", "2.3"},
	})
	out, err := proxy.ProbeOutput(cmd)
	if err != nil {
		return "", fmt.Errorf("catalog: plugin self-test failed: %w", err)
	}
	var res struct {
		SchemaVersion int    `json:"schemaVersion"`
		ID            string `json:"id"`
		PluginVersion string `json:"pluginVersion"`
		OK            bool   `json:"ok"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &res); err != nil {
		return "", fmt.Errorf("catalog: invalid self-test json: %w", err)
	}
	if !res.OK || res.SchemaVersion != manifest.SchemaVersion || res.ID != manifest.ID || res.PluginVersion != manifest.PluginVersion {
		return "", fmt.Errorf("%w: self-test output mismatch (schemaVersion=%d id=%q version=%q ok=%v)", ErrInvalidManifest, res.SchemaVersion, res.ID, res.PluginVersion, res.OK)
	}
	return "", nil
}

func (m *Manager) defaultProductionBootstrapGate(ctx context.Context, entryPath string, pluginID string) (string, error) {
	cmdBin, args, err := resolvePluginCommand(entryPath)
	if err != nil {
		return "", err
	}
	tmpDir, err := os.MkdirTemp("", "gian-bootstrap-*")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()
	client, err := RunBootstrapHandshake(ctx, cmdBin, args, pluginID, tmpDir)
	if err != nil {
		return "", err
	}
	defer func() { _ = client.Close(context.Background()) }()
	info, ok := client.ServerInfo()
	if !ok || info.Protocol.Name != "gian.proxy" || info.Protocol.Version == "" || info.Plugin.ID != pluginID {
		return "", fmt.Errorf("%w: bootstrap handshake identity or protocol version mismatch", proxy.ErrProtocolViolation)
	}
	return info.Protocol.Version, nil
}

func (m *Manager) resolveInstallPlanEntry(pluginID string) (string, error) {
	if !proxy.ValidatePluginID(pluginID) {
		return "", fmt.Errorf("catalog: active verified proxy plugin required for runtime.install.plan: %w", ErrInvalidManifest)
	}
	canonID := proxy.CanonicalProviderID(pluginID)
	bundledEntry := strings.TrimSpace(m.bundledProxyEntries[canonID])
	if bundledEntry != "" {
		if !filepath.IsAbs(bundledEntry) {
			bundledEntry = ""
		} else if info, statErr := os.Stat(bundledEntry); statErr != nil || !info.Mode().IsRegular() {
			bundledEntry = ""
		}
	}
	activePlugin, err := m.VerifyActivePlugin(pluginID)
	if err == nil && activePlugin != nil && strings.TrimSpace(activePlugin.EntryPath) != "" {
		if preferBundled, _ := ShouldPreferBundledProxy(activePlugin, bundledEntry, pluginID); preferBundled {
			return bundledEntry, nil
		}
		return activePlugin.EntryPath, nil
	}
	if (err == nil || errors.Is(err, os.ErrNotExist)) && bundledEntry != "" {
		if preferBundled, _ := ShouldPreferBundledProxy(nil, bundledEntry, pluginID); preferBundled {
			return bundledEntry, nil
		}
	}
	if err == nil {
		err = os.ErrNotExist
	}
	return "", fmt.Errorf("catalog: active verified proxy plugin required for runtime.install.plan: %w", err)
}

func (m *Manager) defaultProductionInstallPlanGate(ctx context.Context, pluginID string, params proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
	entryPath, err := m.resolveInstallPlanEntry(pluginID)
	if err != nil {
		return proxy.RuntimeInstallPlanResult{}, err
	}
	cmdBin, args, err := resolvePluginCommand(entryPath)
	if err != nil {
		return proxy.RuntimeInstallPlanResult{}, err
	}
	tmpDir, err := os.MkdirTemp("", "gian-plan-*")
	if err != nil {
		return proxy.RuntimeInstallPlanResult{}, err
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()
	client, err := RunBootstrapHandshake(ctx, cmdBin, args, pluginID, tmpDir)
	if err != nil {
		return proxy.RuntimeInstallPlanResult{}, err
	}
	defer func() { _ = client.Close(context.Background()) }()
	if !client.HasCapability(proxy.CapRuntimeInstallPlan) {
		return proxy.RuntimeInstallPlanResult{}, fmt.Errorf("%w: proxy does not advertise runtime.install.plan capability", proxy.ErrProtocolViolation)
	}
	return m.PlanRuntimeInstall(ctx, client, params)
}

// QuotaIdentityNonce returns the stable Host-lifetime identity nonce for account.quota.read (P1-19).
func (m *Manager) QuotaIdentityNonce() string {
	return m.quotaIdentityNonce
}

func (m *Manager) lockProvider(pluginID string) func() {
	m.providerMu.Lock()
	mu, ok := m.providerLocks[pluginID]
	if !ok {
		mu = &sync.Mutex{}
		m.providerLocks[pluginID] = mu
	}
	m.providerMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

// makeHardenedHTTPFetcher composes mandatory HTTPS & redirect allowlist validation EVEN when
// a custom HTTPClient is provided (P1-08).
func makeHardenedHTTPFetcher(base *http.Client, allowRuntimePrefixes bool) ArtifactFetcher {
	var client http.Client
	if base != nil {
		client = *base
	} else {
		client = http.Client{Timeout: 2 * time.Minute, Transport: catalogTransport}
	}
	origRedirect := client.CheckRedirect
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return fmt.Errorf("%w: too many redirects", ErrUntrustedURL)
		}
		if err := ValidateRedirectURL(req.URL.String(), allowRuntimePrefixes); err != nil {
			return err
		}
		if origRedirect != nil {
			return origRedirect(req, via)
		}
		return nil
	}

	return func(ctx context.Context, rawURL string, maxBytes int64) ([]byte, error) {
		if err := ValidateDownloadURL(rawURL, allowRuntimePrefixes); err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			return nil, err
		}
		resp, err := client.Do(req)
		if err != nil {
			if errors.Is(err, ErrUntrustedURL) {
				return nil, err
			}
			return nil, fmt.Errorf("%w: %v", ErrNetworkUnavailable, err)
		}
		defer resp.Body.Close()
		if err := githubResponseError(resp); err != nil {
			return nil, fmt.Errorf("download %s: %w", rawURL, err)
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
		if err != nil {
			return nil, fmt.Errorf("%w: read %s: %v", ErrNetworkUnavailable, rawURL, err)
		}
		if int64(len(raw)) > maxBytes {
			return nil, fmt.Errorf("%w: downloaded artifact exceeds %d bytes", ErrArchiveLimit, maxBytes)
		}
		return raw, nil
	}
}

func CurrentPlatform() PlatformID {
	switch runtime.GOOS {
	case "darwin":
		if runtime.GOARCH == "arm64" {
			return PlatformDarwinArm64
		}
		return PlatformDarwinX64
	case "linux":
		if runtime.GOARCH == "arm64" {
			return PlatformLinuxArm64
		}
		return PlatformLinuxX64
	case "windows":
		return PlatformWin32X64
	default:
		return PlatformID(runtime.GOOS + "-" + runtime.GOARCH)
	}
}

func ResolvePlatformArtifact(entry CompiledCatalogEntryV1, platform PlatformID) (DownloadAsset, error) {
	if platform == "" {
		platform = CurrentPlatform()
	}
	asset, ok := entry.Stable.Artifacts[platform]
	if !ok {
		return DownloadAsset{}, fmt.Errorf("catalog: plugin %q has no artifact for platform %q", entry.PluginID, platform)
	}
	return asset, nil
}

func (m *Manager) CurrentIndex() *CatalogIndexV1 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.current
}

// LoadWatermark validates pointer & durable watermark integrity and fails closed on
// malformed/corrupted pointer metadata so replacing current.json with `{}` can NEVER
// reset the anti-rollback watermark (P1-07).
func (m *Manager) LoadWatermark() (int, error) {
	if m.dataDir == "" {
		return 0, nil
	}
	expectedSource := m.verifier.expectedSourceID
	if expectedSource == "" {
		expectedSource = OfficialSourceID
	}

	watermark := 0
	// 1. Check durable monotonic watermark.json first.
	wmPath := filepath.Join(m.dataDir, "catalog", "watermark.json")
	if rawWM, err := os.ReadFile(wmPath); err == nil {
		var wm catalogWatermarkState
		dec := json.NewDecoder(bytes.NewReader(rawWM))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&wm); err != nil || !json.Valid(rawWM) || wm.SourceID != expectedSource || wm.Sequence < 1 || wm.UpdatedAt == "" {
			return 0, fmt.Errorf("%w: corrupted catalog watermark metadata", ErrInvalidCatalogBundle)
		}
		if wm.Sequence > watermark {
			watermark = wm.Sequence
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return 0, err
	}

	// 2. Scan verified generation directories as an additional monotonic floor.
	gensDir := filepath.Join(m.dataDir, "catalog", "generations")
	if entries, err := os.ReadDir(gensDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			if n, convErr := strconv.Atoi(e.Name()); convErr == nil && n > watermark {
				watermark = n
			}
		}
	}

	// 3. Validate current.json strictly if it exists (fail closed on `{}` or bad source/seq!).
	p := filepath.Join(m.dataDir, "catalog", "current.json")
	raw, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return watermark, nil
	}
	if err != nil {
		return 0, err
	}
	var st CatalogPointerState
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&st); err != nil {
		return 0, fmt.Errorf("%w: parse pointer: %v", ErrInvalidCatalogBundle, err)
	}
	if !json.Valid(raw) || st.SourceID != expectedSource || st.Sequence < 1 || strings.TrimSpace(st.UpdatedAt) == "" {
		return 0, fmt.Errorf("%w: invalid catalog pointer metadata (missing sourceId, positive sequence, or updatedAt)", ErrInvalidCatalogBundle)
	}
	if st.Sequence > watermark {
		watermark = st.Sequence
	}
	return watermark, nil
}

// VerifyAndApplyCatalog verifies an Ed25519-signed catalog bundle, rejects rollback AND
// same-sequence mutated content (CATALOG_SEQUENCE_CONFLICT), writes an immutable verified
// generation directory, and atomically updates current.json (P1-09).
func (m *Manager) VerifyAndApplyCatalog(sigBytes, assetsManifestBytes []byte, files map[string][]byte) (*CatalogIndexV1, error) {
	return m.VerifyAndApplyCatalogWithETag(sigBytes, assetsManifestBytes, files, "")
}

func (m *Manager) VerifyAndApplyCatalogWithETag(sigBytes, assetsManifestBytes []byte, files map[string][]byte, etag string) (*CatalogIndexV1, error) {
	bundle := make(map[string][]byte, len(files)+2)
	for k, b := range files {
		bundle[k] = b
	}
	bundle[CatalogSignatureAssetName] = sigBytes
	bundle[OfficialSignedAssetName] = assetsManifestBytes
	return m.commitGeneration(bundle, etag, 0, true)
}

func (m *Manager) applyGeneration(bundleMap map[string][]byte, etag string, releaseSeq int) (*CatalogIndexV1, error) {
	return m.commitGeneration(bundleMap, etag, releaseSeq, false)
}

func (m *Manager) commitGeneration(bundleMap map[string][]byte, etag string, releaseSeq int, complete bool) (*CatalogIndexV1, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	watermark, err := m.LoadWatermark()
	if err != nil {
		return nil, err
	}
	if m.current != nil {
		watermark = max(watermark, m.current.Sequence)
	}
	var index *CatalogIndexV1
	if complete {
		// Direct callers supply a complete legacy bundle, never an index-only download.
		index, err = m.verifier.VerifyBundle(bundleMap[CatalogSignatureAssetName], bundleMap[OfficialSignedAssetName], bundleMap, watermark)
	} else {
		index, err = m.verifier.verifyGeneration(bundleMap, watermark)
	}
	if err != nil {
		return nil, err
	}
	if releaseSeq != 0 && index.Sequence != releaseSeq {
		return nil, fmt.Errorf("%w: catalog sequence %d != release sequence %d", ErrInvalidCatalogBundle, index.Sequence, releaseSeq)
	}
	stripPresentation(index)
	if m.dataDir != "" {
		genDir := filepath.Join(m.dataDir, "catalog", "generations", strconv.Itoa(index.Sequence))
		if _, statErr := os.Stat(genDir); statErr == nil {
			// Generation already exists on disk: verify identical content or reject CATALOG_SEQUENCE_CONFLICT (P1-09).
			existingFiles, readErr := readContainedGenerationFiles(genDir)
			// A pre-upgrade v1 cache can also contain the full signed inventory.
			if readErr == nil && !complete && index.SchemaVersion == 1 && len(existingFiles) > 3 {
				if _, err := m.verifier.verifyGeneration(existingFiles, watermark); err != nil {
					return nil, err
				}
				for name := range existingFiles {
					if _, ok := bundleMap[name]; !ok {
						delete(existingFiles, name)
					}
				}
			}
			if readErr != nil || !sameByteMaps(existingFiles, bundleMap) {
				return nil, fmt.Errorf("%w: generation %d already exists with different content", ErrSequenceConflict, index.Sequence)
			}
		} else {
			gensParent := filepath.Dir(genDir)
			if err := os.MkdirAll(gensParent, 0o700); err != nil {
				return nil, err
			}
			stageDir, err := os.MkdirTemp(gensParent, ".stage-*")
			if err != nil {
				return nil, err
			}
			defer func() { _ = os.RemoveAll(stageDir) }()
			_ = os.Chmod(stageDir, 0o700)

			for relPath, data := range bundleMap {
				canon, err := ValidateCanonicalRelPath(relPath)
				if err != nil {
					return nil, err
				}
				dest := filepath.Join(stageDir, filepath.FromSlash(canon))
				if err := atomicWriteFile(dest, data, 0o600); err != nil {
					return nil, err
				}
			}
			if err := os.Rename(stageDir, genDir); err != nil {
				return nil, err
			}
			_ = syncDir(gensParent)
		}

		nowStr := time.Now().UTC().Format(time.RFC3339)
		ptrBytes, err := json.Marshal(CatalogPointerState{
			SourceID:  index.SourceID,
			Sequence:  index.Sequence,
			ETag:      etag,
			UpdatedAt: nowStr,
		})
		if err != nil {
			return nil, err
		}
		wmBytes, err := json.Marshal(catalogWatermarkState{
			SourceID:  index.SourceID,
			Sequence:  index.Sequence,
			UpdatedAt: nowStr,
		})
		if err != nil {
			return nil, err
		}
		// Persist durable monotonic watermark BEFORE advancing current.json (P1-07).
		if err := atomicWriteFile(filepath.Join(m.dataDir, "catalog", "watermark.json"), wmBytes, 0o600); err != nil {
			return nil, err
		}
		if err := atomicWriteFile(filepath.Join(m.dataDir, "catalog", "current.json"), ptrBytes, 0o600); err != nil {
			return nil, err
		}
	}

	m.current = index
	m.etag = etag
	m.lastSyncErr = nil
	return index, nil
}

// verifyCatalogGenerationDir cryptographically re-verifies an immutable signed catalog generation
// directory on disk using the manager's pinned Ed25519 verifier (P0-03, P1-06).
func (m *Manager) verifyCatalogGenerationDir(seq int, minWatermark int) (*CatalogIndexV1, error) {
	if seq < 1 {
		return nil, fmt.Errorf("%w: invalid catalog sequence %d", ErrInvalidCatalogBundle, seq)
	}
	expectedSource := m.verifier.expectedSourceID
	if expectedSource == "" {
		expectedSource = OfficialSourceID
	}
	genDir := filepath.Join(m.dataDir, "catalog", "generations", strconv.Itoa(seq))
	allFiles, err := readContainedGenerationFiles(genDir)
	if err != nil {
		return nil, fmt.Errorf("%w: read generation %d: %v", ErrInvalidCatalogBundle, seq, err)
	}
	idx, err := m.verifier.verifyGeneration(allFiles, minWatermark)
	if err != nil {
		return nil, err
	}
	if idx.Sequence != seq || idx.SourceID != expectedSource {
		return nil, fmt.Errorf("%w: generation identity mismatch (%s seq=%d != %s seq=%d)", ErrInvalidCatalogBundle, idx.SourceID, idx.Sequence, expectedSource, seq)
	}
	return idx, nil
}

// LoadVerifiedCatalog reloads and cryptographically re-verifies the persisted generation from disk,
// strictly enforcing the durable monotonic anti-rollback watermark and source identity (P1-05, P1-09).
func (m *Manager) LoadVerifiedCatalog() (*CatalogIndexV1, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.dataDir == "" {
		return m.current, nil
	}
	expectedSource := m.verifier.expectedSourceID
	if expectedSource == "" {
		expectedSource = OfficialSourceID
	}
	watermark, err := m.LoadWatermark()
	if err != nil {
		return nil, err
	}
	ptrPath := filepath.Join(m.dataDir, "catalog", "current.json")
	rawPtr, err := os.ReadFile(ptrPath)
	if err != nil {
		return nil, err
	}
	var ptr CatalogPointerState
	dec := json.NewDecoder(bytes.NewReader(rawPtr))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&ptr); err != nil {
		return nil, fmt.Errorf("%w: parse pointer: %v", ErrInvalidCatalogBundle, err)
	}
	if !json.Valid(rawPtr) || ptr.SourceID != expectedSource || ptr.Sequence < 1 || strings.TrimSpace(ptr.UpdatedAt) == "" {
		return nil, fmt.Errorf("%w: invalid catalog pointer metadata on reload", ErrInvalidCatalogBundle)
	}
	if ptr.Sequence < watermark {
		return nil, fmt.Errorf("%w: pointer sequence %d < durable watermark %d", ErrSequenceRollback, ptr.Sequence, watermark)
	}
	idx, err := m.verifyCatalogGenerationDir(ptr.Sequence, watermark)
	if err != nil {
		return nil, err
	}
	m.current = idx
	m.etag = ptr.ETag
	return idx, nil
}

// SyncFromGitHubBroker fetches the latest signed Catalog bundle over Electron Desktop's
// GitHub Release Metadata UDS broker matching packages/host/src/catalog/release-metadata.ts
// verbatim (`{tag, sequence, assets: [{name, size}], etag?}`) and binds release sequence (P1-06).
func (m *Manager) SyncFromGitHubBroker(ctx context.Context) (*CatalogIndexV1, error) {
	if m.githubBroker == nil || !m.githubBroker.Available() {
		return nil, desktop.ErrBrokerUnavailable
	}
	m.mu.RLock()
	curETag := m.etag
	m.mu.RUnlock()

	// Retry only the failed operation, not the entire signed bundle. One
	// retry per sync also bounds amplification on large catalogs.
	var retried atomic.Bool
	fetch := func(ctx context.Context, req desktop.GitHubReleaseRequest) (desktop.GitHubReleaseResponse, error) {
		res, err := m.githubBroker.Fetch(ctx, req)
		err = classifyGitHubBrokerError(err)
		if !errors.Is(err, ErrNetworkUnavailable) || ctx.Err() != nil || !retried.CompareAndSwap(false, true) {
			return res, err
		}
		select {
		case <-ctx.Done():
			return res, err
		case <-time.After(250 * time.Millisecond):
		}
		res, err = m.githubBroker.Fetch(ctx, req)
		return res, classifyGitHubBrokerError(err)
	}
	latest := func(ctx context.Context, name string, _ int64) ([]byte, error) {
		res, err := fetch(ctx, desktop.GitHubReleaseRequest{
			Operation: "catalog-asset", Repository: OfficialCatalogRepository, Tag: "latest", Asset: name,
		})
		var brokerErr *desktop.BrokerError
		if errors.As(err, &brokerErr) && brokerErr.StatusCode == http.StatusNotFound {
			return nil, errLatestMissing
		}
		return res.Body, err
	}
	if idx, err := m.syncLatest(ctx, latest); !errors.Is(err, errLatestMissing) {
		return idx, err
	}
	relResp, err := fetch(ctx, desktop.GitHubReleaseRequest{
		Operation:   "latest-catalog",
		Repository:  OfficialCatalogRepository,
		IfNoneMatch: curETag,
	})
	if err != nil {
		return nil, err
	}
	if relResp.NotModified {
		// Another refresh may have committed a newer generation during the fetch.
		if idx := m.CurrentIndex(); idx != nil {
			return idx, nil
		}
	}

	type brokerAsset struct {
		Name string `json:"name"`
		Size int64  `json:"size"`
	}
	var release struct {
		Tag      string        `json:"tag"`
		Sequence int           `json:"sequence"`
		Assets   []brokerAsset `json:"assets"`
		ETag     string        `json:"etag,omitempty"`
	}
	dec := json.NewDecoder(bytes.NewReader(relResp.Body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&release); err != nil || release.Tag == "" {
		return nil, fmt.Errorf("%w: invalid latest-catalog release metadata", ErrInvalidCatalogBundle)
	}
	tagSeq, err := ParseCatalogTag(release.Tag)
	if err != nil {
		return nil, err
	}
	if release.Sequence != tagSeq {
		return nil, fmt.Errorf("%w: release sequence %d does not match tag %q", ErrInvalidCatalogBundle, release.Sequence, release.Tag)
	}
	if len(release.Assets) == 0 || len(release.Assets) > MaxCatalogFiles {
		return nil, fmt.Errorf("%w: invalid release asset count %d", ErrInvalidCatalogBundle, len(release.Assets))
	}
	assetSizes := make(map[string]int64, len(release.Assets))
	for _, a := range release.Assets {
		canon, err := ValidateCanonicalRelPath(a.Name)
		if err != nil || a.Size < 1 || a.Size > MaxCatalogBundleBytes {
			return nil, fmt.Errorf("%w: invalid release asset %q", ErrInvalidCatalogBundle, a.Name)
		}
		if _, dup := assetSizes[canon]; dup {
			return nil, fmt.Errorf("%w: duplicate release asset %q", ErrInvalidCatalogBundle, canon)
		}
		assetSizes[canon] = a.Size
	}

	fetchAsset := func(ctx context.Context, assetName string, _ int64) ([]byte, error) {
		r, err := fetch(ctx, desktop.GitHubReleaseRequest{
			Operation:  "catalog-asset",
			Repository: OfficialCatalogRepository,
			Tag:        release.Tag,
			Asset:      assetName,
		})
		if err != nil {
			return nil, err
		}
		return r.Body, nil
	}

	etag := release.ETag
	if etag == "" {
		etag = relResp.ETag
	}
	return m.syncRelease(ctx, release.Sequence, etag, assetSizes, fetchAsset)
}

func classifyGitHubBrokerError(err error) error {
	if err == nil {
		return nil
	}
	var bErr *desktop.BrokerError
	if errors.As(err, &bErr) {
		if bErr.StatusCode == http.StatusTooManyRequests ||
			(bErr.StatusCode == http.StatusForbidden && bErr.Broker == "github" && bErr.Code == "github_rate_limited") {
			return fmt.Errorf("%w: %v", ErrUpstreamRateLimited, err)
		}
		switch bErr.StatusCode {
		case http.StatusForbidden:
			return fmt.Errorf("%w: %w", ErrUpstreamForbidden, err)
		case http.StatusRequestTimeout, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return fmt.Errorf("%w: %w", ErrNetworkUnavailable, err)
		}
	}
	var opErr *net.OpError
	if errors.Is(err, context.DeadlineExceeded) || errors.As(err, &opErr) ||
		errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return fmt.Errorf("%w: %w", ErrNetworkUnavailable, err)
	}
	return err
}

var zeroSHA256Hex = strings.Repeat("0", 64)

func verifyCombinationCertificate(comb *CertifiedRuntimeCombination, entry *CompiledCatalogEntryV1) error {
	if comb == nil || comb.Runtime == nil {
		return fmt.Errorf("%w: missing certified runtime combination", ErrInvalidCatalogBundle)
	}
	if strings.TrimSpace(comb.GenerationID) == "" {
		return fmt.Errorf("%w: combination missing generationId", ErrInvalidCatalogBundle)
	}
	if strings.TrimSpace(comb.Certificate.ID) == "" ||
		!sha256HexPattern.MatchString(comb.Certificate.SHA256) ||
		comb.Certificate.SHA256 == zeroSHA256Hex {
		return fmt.Errorf("%w: invalid or all-zero combination certificate id/sha256", ErrInvalidCatalogBundle)
	}
	if !runtimeIDPattern.MatchString(comb.Runtime.RuntimeID) || !semverPattern.MatchString(comb.Runtime.Version) {
		return fmt.Errorf("%w: invalid combination runtime id or version", ErrInvalidCatalogBundle)
	}
	if comb.Runtime.Kind == "native-binary" {
		if comb.Runtime.Asset == nil || !sha256HexPattern.MatchString(comb.Runtime.Asset.SHA256) || comb.Runtime.Asset.SHA256 == zeroSHA256Hex {
			return fmt.Errorf("%w: invalid primary runtime asset digest", ErrInvalidCatalogBundle)
		}
	}
	seenComp := map[string]bool{}
	for _, comp := range comb.Companions {
		if strings.TrimSpace(comp.ID) == "" || seenComp[comp.ID] {
			return fmt.Errorf("%w: invalid or duplicate companion id %q", ErrInvalidCatalogBundle, comp.ID)
		}
		seenComp[comp.ID] = true
		if comp.Distribution.Kind != "native-binary" ||
			!runtimeIDPattern.MatchString(comp.Distribution.RuntimeID) ||
			!semverPattern.MatchString(comp.Distribution.Version) ||
			comp.Distribution.Asset == nil ||
			!sha256HexPattern.MatchString(comp.Distribution.Asset.SHA256) ||
			comp.Distribution.Asset.SHA256 == zeroSHA256Hex {
			return fmt.Errorf("%w: invalid companion %q distribution metadata", ErrInvalidCatalogBundle, comp.ID)
		}
	}
	if entry != nil && entry.Stable.PluginVersion == "" {
		return fmt.Errorf("%w: catalog entry missing pluginVersion", ErrInvalidCatalogBundle)
	}
	return nil
}

type stagedRuntimeComponent struct {
	state      *ManagedRuntimeState
	stageDir   string
	versionDir string
	targetDir  string
}

// prepareStagedRuntimeComponent downloads, verifies SHA-256, extracts into an isolated .stage-*
// temp directory, and verifies entry/fingerprint WITHOUT touching targetDir or any active pointer!
// The caller MUST defer cleanup of stageDir and call commitStagedRuntimeComponent ONLY after ALL
// immutable-generation, companion, and catalog checks pass (P1-05 Round 8, P1-07).
func (m *Manager) prepareStagedRuntimeComponent(ctx context.Context, req ManagedRuntimeInstallRequest) (*stagedRuntimeComponent, error) {
	if m.dataDir == "" {
		return nil, fmt.Errorf("catalog: dataDir is required for managed runtime installation")
	}
	if !runtimeIDPattern.MatchString(req.RuntimeID) {
		return nil, fmt.Errorf("%w: invalid runtimeId %q", ErrInvalidManifest, req.RuntimeID)
	}
	if !semverPattern.MatchString(req.Version) {
		return nil, fmt.Errorf("%w: invalid runtime version %q", ErrInvalidManifest, req.Version)
	}
	if !sha256HexPattern.MatchString(req.ArtifactSHA256) || req.ArtifactSHA256 == zeroSHA256Hex {
		return nil, fmt.Errorf("%w: invalid artifactSha256", ErrChecksumMismatch)
	}
	if err := ValidateDownloadURL(req.ArtifactURL, true); err != nil {
		return nil, err
	}
	entryRel, err := ValidateCanonicalRelPath(req.EntryRelativePath)
	if err != nil {
		return nil, err
	}
	if req.Format == "" {
		req.Format = "tar.gz"
	}
	if req.Format != "tar.gz" && req.Format != "raw" {
		return nil, fmt.Errorf("catalog: unsupported managed runtime format %q", req.Format)
	}
	if req.Platform == "" {
		req.Platform = CurrentPlatform()
	}

	raw, err := m.fetcher(ctx, req.ArtifactURL, MaxRuntimeArchiveBytes)
	if err != nil {
		return nil, err
	}
	if err := VerifySHA256(raw, req.ArtifactSHA256); err != nil {
		return nil, err
	}

	runtimeRoot := filepath.Join(m.dataDir, "runtimes", req.RuntimeID)
	versionDir := filepath.Join(runtimeRoot, req.Version)
	targetDir := filepath.Join(versionDir, req.ArtifactSHA256)
	if err := os.MkdirAll(versionDir, 0o700); err != nil {
		return nil, fmt.Errorf("catalog: create runtime version dir: %w", err)
	}
	stageDir, err := os.MkdirTemp(versionDir, ".stage-*")
	if err != nil {
		return nil, fmt.Errorf("catalog: create staging dir: %w", err)
	}
	cleanupStage := true
	defer func() {
		if cleanupStage {
			_ = os.RemoveAll(stageDir)
		}
	}()
	if err := os.Chmod(stageDir, 0o700); err != nil {
		return nil, err
	}

	if req.Format == "tar.gz" {
		if _, err := ExtractManagedRuntimeArchive(raw, stageDir); err != nil {
			return nil, err
		}
	} else {
		entryDest := filepath.Join(stageDir, filepath.FromSlash(entryRel))
		if err := os.MkdirAll(filepath.Dir(entryDest), 0o700); err != nil {
			return nil, err
		}
		if err := atomicWriteFile(entryDest, raw, 0o700); err != nil {
			return nil, err
		}
	}

	stagedEntry := filepath.Join(stageDir, filepath.FromSlash(entryRel))
	if err := verifyNativeExecutableEntry(stagedEntry, entryRel); err != nil {
		return nil, err
	}
	stagedFingerprint, err := ComputeDirectoryFingerprint(stageDir, true)
	if err != nil {
		return nil, err
	}

	genID := req.GenerationID
	if genID == "" {
		genID = req.RuntimeID + "-" + req.Version + "-" + req.ArtifactSHA256[:12]
	}
	st := &ManagedRuntimeState{
		SchemaVersion:     1,
		GenerationID:      genID,
		Certificate:       req.Certificate,
		RuntimeID:         req.RuntimeID,
		Version:           req.Version,
		Platform:          req.Platform,
		ArtifactSHA256:    req.ArtifactSHA256,
		Directory:         filepath.ToSlash(filepath.Join(req.RuntimeID, req.Version, req.ArtifactSHA256)),
		EntryRelativePath: entryRel,
		EntryPath:         filepath.Join(targetDir, filepath.FromSlash(entryRel)),
		Fingerprint:       stagedFingerprint,
		ActivatedAt:       time.Now().UTC().Format(time.RFC3339),
	}
	cleanupStage = false
	return &stagedRuntimeComponent{
		state:      st,
		stageDir:   stageDir,
		versionDir: versionDir,
		targetDir:  targetDir,
	}, nil
}

// isTargetDirProtectedByActiveGeneration reports whether an existing content-addressed targetDir
// matches the recorded fingerprint of any active generation on disk. When true, targetDir is NOT
// corrupted and MUST NEVER be overwritten or quarantined by a conflicting layout (P1-05 Round 8).
func (m *Manager) isTargetDirProtectedByActiveGeneration(expectedDirRel, existingFP string) bool {
	if existingFP == "" || m.dataDir == "" {
		return false
	}
	byPluginDir := filepath.Join(m.dataDir, "runtimes", "by-plugin")
	entries, err := os.ReadDir(byPluginDir)
	if err != nil {
		return false
	}
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(ent.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(byPluginDir, ent.Name()))
		if err != nil {
			continue
		}
		var persisted persistedRuntimeGeneration
		if json.Unmarshal(raw, &persisted) != nil {
			continue
		}
		if rs := persisted.RuntimeState; rs != nil && rs.Directory == expectedDirRel && rs.Fingerprint == existingFP {
			return true
		}
		for _, comp := range persisted.CompanionsMap {
			if comp.Directory == expectedDirRel && comp.Fingerprint == existingFP {
				return true
			}
		}
	}
	return false
}

// commitStagedRuntimeComponent swaps a verified staged runtime directory into its content-addressed
// targetDir without ever destroying a valid active generation's runtime directory (P1-05 Round 8).
func (m *Manager) commitStagedRuntimeComponent(sc *stagedRuntimeComponent) error {
	if sc == nil || sc.state == nil {
		return fmt.Errorf("%w: nil staged runtime component", ErrInvalidManifest)
	}
	if _, statErr := os.Stat(sc.targetDir); statErr == nil {
		existingFP, fpErr := ComputeDirectoryFingerprint(sc.targetDir, true)
		if fpErr == nil && existingFP == sc.state.Fingerprint {
			_ = os.RemoveAll(sc.stageDir)
			return nil
		}
		if fpErr == nil && m.isTargetDirProtectedByActiveGeneration(sc.state.Directory, existingFP) {
			return fmt.Errorf("%w: runtime directory %q is protected by an active generation with different content layout", ErrChecksumMismatch, sc.state.Directory)
		}
		oldTmp := sc.targetDir + ".corrupt-" + strconv.FormatInt(time.Now().UnixNano(), 10)
		if err := os.Rename(sc.targetDir, oldTmp); err != nil {
			return fmt.Errorf("catalog: quarantine tampered runtime dir: %w", err)
		}
		if err := os.Rename(sc.stageDir, sc.targetDir); err != nil {
			_ = os.Rename(oldTmp, sc.targetDir)
			return fmt.Errorf("catalog: swap repaired runtime dir: %w", err)
		}
		_ = os.RemoveAll(oldTmp)
		_ = syncDir(sc.versionDir)
		return nil
	}
	if err := os.Rename(sc.stageDir, sc.targetDir); err != nil {
		return fmt.Errorf("catalog: atomic swap runtime dir: %w", err)
	}
	_ = syncDir(sc.versionDir)
	return nil
}

// verifyNativeExecutableEntry ensures a native runtime or companion entry exists as a regular
// non-symlink file AND has executable permission bits set on Unix (R10-P1-05).
func verifyNativeExecutableEntry(path, entryRel string) error {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("%w: runtime entry %q missing or invalid", ErrPathTraversal, entryRel)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
		return fmt.Errorf("%w: runtime entry %q is not executable (mode %04o)", ErrInvalidManifest, entryRel, info.Mode().Perm())
	}
	return nil
}

// verifyRuntimeComponentOnDisk validates a content-addressed runtime or companion component
// strictly from its own directory and fingerprint (independent of mutable per-runtimeId active.json, P1-07).
func (m *Manager) verifyRuntimeComponentOnDisk(st *ManagedRuntimeState) error {
	return m.checkRuntimeComponent(st, verificationScope{}, "")
}

func (m *Manager) checkRuntimeComponent(st *ManagedRuntimeState, scope verificationScope, component string) error {
	if st == nil {
		return fmt.Errorf("%w: missing runtime component state", ErrInvalidManifest)
	}
	if !runtimeIDPattern.MatchString(st.RuntimeID) ||
		!semverPattern.MatchString(st.Version) ||
		st.Platform == "" ||
		!sha256HexPattern.MatchString(st.ArtifactSHA256) ||
		!sha256HexPattern.MatchString(st.Fingerprint) {
		return fmt.Errorf("%w: component state missing required version, platform, sha256, or fingerprint", ErrInvalidManifest)
	}
	expectedDir := filepath.ToSlash(filepath.Join(st.RuntimeID, st.Version, st.ArtifactSHA256))
	if st.Directory != expectedDir {
		return fmt.Errorf("%w: component directory integrity violation", ErrInvalidManifest)
	}
	entryRel, err := ValidateCanonicalRelPath(st.EntryRelativePath)
	if err != nil {
		return err
	}
	targetDir := filepath.Join(m.dataDir, "runtimes", filepath.FromSlash(expectedDir))
	expectedEntry := filepath.Join(targetDir, filepath.FromSlash(entryRel))
	if st.EntryPath != expectedEntry {
		return fmt.Errorf("%w: component entryPath mismatch", ErrPathTraversal)
	}
	if err := verifyNativeExecutableEntry(expectedEntry, entryRel); err != nil {
		return err
	}
	if st.ActivatedAt != "" && !isValidRFC3339Timestamp(st.ActivatedAt) {
		return fmt.Errorf("%w: invalid component activatedAt timestamp %q", ErrInvalidManifest, st.ActivatedAt)
	}
	return scope.check(component, targetDir, st.ArtifactSHA256+":"+st.Fingerprint, func() error {
		actualFP, err := ComputeDirectoryFingerprint(targetDir, true)
		if err != nil || actualFP != st.Fingerprint {
			return fmt.Errorf("%w: component fingerprint mismatch", ErrChecksumMismatch)
		}
		return nil
	})
}

// ErrNoActiveRuntime is returned by ActiveRuntimeForPlugin ONLY when no managed runtime pointer
// exists for the plugin on disk (distinct from missing/corrupt catalog state or verification failures, P1-05).
var ErrNoActiveRuntime = errors.New("catalog: no managed runtime installed for plugin")

var strictRFC3339Pattern = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$`)

// isValidRFC3339Timestamp enforces strict fixed-width RFC3339 lexical format and valid field/offset
// bounds BEFORE calendar validation via time.Parse (P2-01 Round 7, P2-02 Round 8).
func isValidRFC3339Timestamp(s string) bool {
	if s == "" || strings.TrimSpace(s) != s {
		return false
	}
	m := strictRFC3339Pattern.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	month, _ := strconv.Atoi(m[2])
	day, _ := strconv.Atoi(m[3])
	hour, _ := strconv.Atoi(m[4])
	minute, _ := strconv.Atoi(m[5])
	second, _ := strconv.Atoi(m[6])
	if month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 {
		return false
	}
	if m[8] != "Z" {
		tzHour, _ := strconv.Atoi(m[10])
		tzMin, _ := strconv.Atoi(m[11])
		if tzHour > 23 || tzMin > 59 {
			return false
		}
	}
	_, err := time.Parse(time.RFC3339Nano, s)
	return err == nil
}

// verifyImmutableGenerationMatch hard-rejects reusing an existing generationId with a different
// certified tuple (proxy, certificate, primary runtime, companions, platform) (P1-06).
func verifyImmutableGenerationMatch(existing, candidate persistedRuntimeGeneration) error {
	eg, cg := existing.Generation, candidate.Generation
	if eg.GenerationID != cg.GenerationID || eg.PluginID != cg.PluginID || eg.Platform != cg.Platform {
		return fmt.Errorf("%w: immutable generation %q identity mismatch", ErrChecksumMismatch, cg.GenerationID)
	}
	if eg.Certificate != cg.Certificate {
		return fmt.Errorf("%w: immutable generation %q certificate conflict", ErrChecksumMismatch, cg.GenerationID)
	}
	if eg.Proxy.PluginVersion != cg.Proxy.PluginVersion ||
		eg.Proxy.ManifestSHA256 != cg.Proxy.ManifestSHA256 ||
		eg.Proxy.ArtifactSHA256 != cg.Proxy.ArtifactSHA256 ||
		eg.Proxy.ProcessScope != cg.Proxy.ProcessScope ||
		eg.Proxy.ProtocolRange != cg.Proxy.ProtocolRange {
		return fmt.Errorf("%w: immutable generation %q proxy tuple conflict", ErrChecksumMismatch, cg.GenerationID)
	}
	if (eg.Runtime == nil) != (cg.Runtime == nil) {
		return fmt.Errorf("%w: immutable generation %q runtime presence conflict", ErrChecksumMismatch, cg.GenerationID)
	}
	if eg.Runtime != nil {
		if eg.Runtime.RuntimeID != cg.Runtime.RuntimeID ||
			eg.Runtime.Version != cg.Runtime.Version ||
			eg.Runtime.ArtifactSHA256 != cg.Runtime.ArtifactSHA256 ||
			eg.Runtime.EntryPath != cg.Runtime.EntryPath ||
			eg.Runtime.Ownership != cg.Runtime.Ownership {
			return fmt.Errorf("%w: immutable generation %q runtime tuple conflict (existing=%s@%s, candidate=%s@%s)",
				ErrChecksumMismatch, cg.GenerationID, eg.Runtime.RuntimeID, eg.Runtime.Version, cg.Runtime.RuntimeID, cg.Runtime.Version)
		}
		if existing.RuntimeState != nil && candidate.RuntimeState != nil &&
			existing.RuntimeState.EntryRelativePath != candidate.RuntimeState.EntryRelativePath {
			return fmt.Errorf("%w: immutable generation %q runtime entryRelativePath conflict", ErrChecksumMismatch, cg.GenerationID)
		}
	}
	if len(eg.Companions) != len(cg.Companions) {
		return fmt.Errorf("%w: immutable generation %q companion count conflict", ErrChecksumMismatch, cg.GenerationID)
	}
	existComp := make(map[string]RuntimeGenerationCompanionRef, len(eg.Companions))
	for _, c := range eg.Companions {
		existComp[c.ID] = c
	}
	for _, cc := range cg.Companions {
		ec, ok := existComp[cc.ID]
		if !ok || ec.Version != cc.Version || ec.ArtifactSHA256 != cc.ArtifactSHA256 || ec.EntryPath != cc.EntryPath {
			return fmt.Errorf("%w: immutable generation %q companion %q tuple conflict", ErrChecksumMismatch, cg.GenerationID, cc.ID)
		}
		if ecs, okE := existing.CompanionsMap[cc.ID]; okE {
			if ccs, okC := candidate.CompanionsMap[cc.ID]; okC &&
				(ecs.RuntimeID != ccs.RuntimeID || ecs.EntryRelativePath != ccs.EntryRelativePath) {
				return fmt.Errorf("%w: immutable generation %q companion %q metadata conflict", ErrChecksumMismatch, cg.GenerationID, cc.ID)
			}
		}
	}
	return nil
}

// InstallManagedRuntimeFromCatalog requires an installed verified Proxy plugin (P1-08), verifies
// live on-disk signed Catalog state (P1-05), enforces immutable generation IDs (P1-06), verifies
// combination certificate, executes runtime.install.plan gate, stages the COMPLETE tuple before
// atomically switching ONE plugin-scoped activation pointer (P1-07), and returns ManagedRuntimeGeneration.
func (m *Manager) InstallManagedRuntimeFromCatalog(ctx context.Context, pluginID string, platform PlatformID) (*ManagedRuntimeGeneration, error) {
	if !proxy.ValidatePluginID(pluginID) {
		return nil, fmt.Errorf("%w: invalid pluginId %q", ErrInvalidManifest, pluginID)
	}
	if platform == "" {
		platform = CurrentPlatform()
	}
	unlock := m.lockProvider(pluginID)
	defer unlock()

	// P1-08: Require a valid verified installed Proxy plugin before activating any Managed Runtime!
	activeProxy, err := m.VerifyActivePlugin(pluginID)
	if err != nil || activeProxy == nil {
		return nil, fmt.Errorf("%w: verified installed proxy plugin required for %q before runtime install (%v)", ErrInvalidManifest, pluginID, err)
	}

	// P1-05 (Round 7): ALWAYS reverify live on-disk signed Catalog state (never trust a stale
	// in-memory cached index when current.json or generation bundles are missing/corrupted!).
	var idx *CatalogIndexV1
	if m.dataDir != "" {
		loaded, loadErr := m.LoadVerifiedCatalog()
		if loadErr != nil || loaded == nil {
			if loadErr == nil {
				loadErr = ErrInvalidCatalogBundle
			}
			return nil, fmt.Errorf("%w: verified signed catalog required before runtime install: %v", ErrInvalidCatalogBundle, loadErr)
		}
		idx = loaded
	} else {
		idx = m.CurrentIndex()
		if idx == nil {
			return nil, fmt.Errorf("%w: no verified signed catalog loaded", ErrInvalidCatalogBundle)
		}
	}

	var pluginEntry *CompiledCatalogEntryV1
	for i := range idx.Plugins {
		if idx.Plugins[i].PluginID == pluginID {
			pluginEntry = &idx.Plugins[i]
			break
		}
	}
	if pluginEntry == nil {
		return nil, fmt.Errorf("%w: plugin %q not found in signed catalog", ErrInvalidCatalogBundle, pluginID)
	}
	comb := pluginEntry.Stable.Combination
	if err := verifyCombinationCertificate(comb, pluginEntry); err != nil {
		return nil, fmt.Errorf("%w: plugin %q: %v", ErrInvalidCatalogBundle, pluginID, err)
	}
	// P1-06 (Round 5): Bind and verify the installed Proxy version and archive/manifest digests
	// strictly against the signed combination channel! Fail closed if the installed Proxy does not
	// match the certified tuple in the signed catalog.
	expectedProxyArtifact, ok := pluginEntry.Stable.Artifacts[platform]
	if !ok || !sha256HexPattern.MatchString(expectedProxyArtifact.SHA256) || expectedProxyArtifact.SHA256 == zeroSHA256Hex {
		return nil, fmt.Errorf("%w: signed catalog missing valid proxy artifact for %q on %q", ErrInvalidCatalogBundle, pluginID, platform)
	}
	if activeProxy.Version != pluginEntry.Stable.PluginVersion {
		return nil, fmt.Errorf("%w: installed proxy version %q does not match signed catalog combination version %q", ErrChecksumMismatch, activeProxy.Version, pluginEntry.Stable.PluginVersion)
	}
	if activeProxy.Receipt.ArchiveSHA256 != expectedProxyArtifact.SHA256 {
		return nil, fmt.Errorf("%w: installed proxy archive digest %q does not match signed catalog combination digest %q", ErrChecksumMismatch, activeProxy.Receipt.ArchiveSHA256, expectedProxyArtifact.SHA256)
	}
	if pluginEntry.Stable.Manifest != nil && activeProxy.Receipt.ManifestSHA256 != pluginEntry.Stable.Manifest.SHA256 {
		return nil, fmt.Errorf("%w: installed proxy manifest digest %q does not match signed catalog manifest digest %q", ErrChecksumMismatch, activeProxy.Receipt.ManifestSHA256, pluginEntry.Stable.Manifest.SHA256)
	}
	if pluginEntry.Stable.ProcessScope != "" && activeProxy.Receipt.ProcessScope != pluginEntry.Stable.ProcessScope {
		return nil, fmt.Errorf("%w: installed proxy process scope %q does not match signed catalog scope %q", ErrInvalidManifest, activeProxy.Receipt.ProcessScope, pluginEntry.Stable.ProcessScope)
	}
	if comb.Runtime.Kind != "native-binary" || comb.Runtime.Asset == nil {
		return nil, fmt.Errorf("%w: plugin %q runtime kind %q is not an installable native-binary", ErrInvalidCatalogBundle, pluginID, comb.Runtime.Kind)
	}

	// P1-05 + P1-06: Fail closed if installPlanGate is nil or returns mismatched plan/entryRelativePath/format/dir!
	if m.installPlanGate == nil {
		return nil, fmt.Errorf("%w: runtime.install.plan gate is not configured", proxy.ErrProtocolViolation)
	}
	planParams := proxy.RuntimeInstallPlanParams{
		InstallerVersion: 1,
		RuntimeID:        comb.Runtime.RuntimeID,
		Version:          comb.Runtime.Version,
		ArtifactSHA256:   comb.Runtime.Asset.SHA256,
		Platform:         string(platform),
		Distribution: proxy.RuntimeDistribution{
			Kind:              "managed",
			Format:            comb.Runtime.Format,
			EntryRelativePath: comb.Runtime.EntryRelativePath,
		},
	}
	planRes, err := m.installPlanGate(ctx, pluginID, planParams)
	if err != nil {
		return nil, fmt.Errorf("catalog: runtime.install.plan gate failed: %w", err)
	}
	if err := validateRuntimeInstallPlan(planParams, planRes); err != nil {
		return nil, err
	}

	// P1-04 (Round 9) + P1-05 (Round 8) + P1-06 (Round 7) + P1-07: Validate immutable generation
	// identity AND detect overlapping/conflicting target directories across primary + ALL companions
	// BEFORE touching, mutating, or staging ANY runtime directory on disk!
	primaryEntryRel, err := ValidateCanonicalRelPath(comb.Runtime.EntryRelativePath)
	if err != nil {
		return nil, err
	}
	primaryFormat := comb.Runtime.Format
	if primaryFormat == "" {
		primaryFormat = "tar.gz"
	}
	primaryTargetDir := filepath.Join(m.dataDir, "runtimes", comb.Runtime.RuntimeID, comb.Runtime.Version, comb.Runtime.Asset.SHA256)
	type plannedComponentLayout struct {
		label    string
		format   string
		entryRel string
	}
	plannedDirs := map[string]plannedComponentLayout{
		primaryTargetDir: {
			label:    "primary:" + comb.Runtime.RuntimeID,
			format:   primaryFormat,
			entryRel: primaryEntryRel,
		},
	}
	preCompRefs := make([]RuntimeGenerationCompanionRef, 0, len(comb.Companions))
	preCompMap := make(map[string]ManagedRuntimeState, len(comb.Companions))
	for _, comp := range comb.Companions {
		cRel, cErr := ValidateCanonicalRelPath(comp.Distribution.EntryRelativePath)
		if cErr != nil {
			return nil, fmt.Errorf("catalog: invalid companion %q entryRelativePath: %w", comp.ID, cErr)
		}
		cFmt := comp.Distribution.Format
		if cFmt == "" {
			cFmt = "tar.gz"
		}
		cTargetDir := filepath.Join(m.dataDir, "runtimes", comp.Distribution.RuntimeID, comp.Distribution.Version, comp.Distribution.Asset.SHA256)
		if prev, overlap := plannedDirs[cTargetDir]; overlap {
			// Two components targeting the same content-addressed directory with different formats or
			// distinct raw entry paths would overwrite each other's layout and destroy executables!
			if prev.format != cFmt || (cFmt == "raw" && prev.entryRel != cRel) {
				return nil, fmt.Errorf("%w: component %q target directory %q conflicts with %s layout (format=%s/%s entry=%q/%q)",
					ErrChecksumMismatch, comp.ID, cTargetDir, prev.label, prev.format, cFmt, prev.entryRel, cRel)
			}
		} else {
			plannedDirs[cTargetDir] = plannedComponentLayout{
				label:    "companion:" + comp.ID,
				format:   cFmt,
				entryRel: cRel,
			}
		}
		cEntryPath := filepath.Join(cTargetDir, filepath.FromSlash(cRel))
		preCompRefs = append(preCompRefs, RuntimeGenerationCompanionRef{
			ID:             comp.ID,
			Version:        comp.Distribution.Version,
			ArtifactSHA256: comp.Distribution.Asset.SHA256,
			EntryPath:      cEntryPath,
		})
		preCompMap[comp.ID] = ManagedRuntimeState{
			RuntimeID:         comp.Distribution.RuntimeID,
			Version:           comp.Distribution.Version,
			ArtifactSHA256:    comp.Distribution.Asset.SHA256,
			EntryRelativePath: cRel,
			EntryPath:         cEntryPath,
		}
	}

	m.installMu.Lock()
	defer m.installMu.Unlock()

	certCopy := comb.Certificate
	genFile := filepath.Join(m.dataDir, "runtimes", "generations", pluginID, comb.GenerationID+".json")
	byPluginPath := filepath.Join(m.dataDir, "runtimes", "by-plugin", pluginID+".json")
	checkExistingImmutable := func(path string, candidate persistedRuntimeGeneration) error {
		rawExist, readErr := os.ReadFile(path)
		if errors.Is(readErr, os.ErrNotExist) {
			return nil
		}
		if readErr != nil {
			return fmt.Errorf("%w: read existing generation %q: %v", ErrInvalidManifest, comb.GenerationID, readErr)
		}
		var existing persistedRuntimeGeneration
		if uErr := json.Unmarshal(rawExist, &existing); uErr != nil {
			return fmt.Errorf("%w: parse existing generation %q: %v", ErrInvalidManifest, comb.GenerationID, uErr)
		}
		if existing.Generation.GenerationID != comb.GenerationID {
			return nil
		}
		return verifyImmutableGenerationMatch(existing, candidate)
	}

	preCandidate := persistedRuntimeGeneration{
		CatalogSequence: idx.Sequence,
		Generation: ManagedRuntimeGeneration{
			SchemaVersion: 1,
			GenerationID:  comb.GenerationID,
			PluginID:      pluginID,
			Platform:      platform,
			Proxy: RuntimeGenerationProxyRef{
				PluginVersion:  activeProxy.Version,
				ManifestSHA256: activeProxy.Receipt.ManifestSHA256,
				ArtifactSHA256: activeProxy.Receipt.ArchiveSHA256,
				EntryPath:      activeProxy.EntryPath,
				ProcessScope:   activeProxy.Receipt.ProcessScope,
				ProtocolRange:  pluginEntry.Stable.ProtocolRange,
			},
			Runtime: &RuntimeGenerationRuntimeRef{
				RuntimeID:      comb.Runtime.RuntimeID,
				Version:        comb.Runtime.Version,
				ArtifactSHA256: comb.Runtime.Asset.SHA256,
				EntryPath:      filepath.Join(primaryTargetDir, filepath.FromSlash(primaryEntryRel)),
				Ownership:      "managed",
			},
			Companions: preCompRefs,
			Certificate: RuntimeGenerationCertificateRef{
				ID:     certCopy.ID,
				SHA256: certCopy.SHA256,
			},
		},
		RuntimeState: &ManagedRuntimeState{
			RuntimeID:         comb.Runtime.RuntimeID,
			Version:           comb.Runtime.Version,
			ArtifactSHA256:    comb.Runtime.Asset.SHA256,
			EntryRelativePath: primaryEntryRel,
			EntryPath:         filepath.Join(primaryTargetDir, filepath.FromSlash(primaryEntryRel)),
		},
		CompanionsMap: preCompMap,
	}
	if err := checkExistingImmutable(genFile, preCandidate); err != nil {
		return nil, err
	}
	if err := checkExistingImmutable(byPluginPath, preCandidate); err != nil {
		return nil, err
	}

	// Stage primary runtime AND ALL companions into isolated .stage-* dirs WITHOUT mutating targetDir!
	stagedPrimary, err := m.prepareStagedRuntimeComponent(ctx, ManagedRuntimeInstallRequest{
		RuntimeID:         comb.Runtime.RuntimeID,
		Version:           comb.Runtime.Version,
		Platform:          platform,
		ArtifactURL:       comb.Runtime.Asset.URL,
		ArtifactSHA256:    comb.Runtime.Asset.SHA256,
		Format:            comb.Runtime.Format,
		EntryRelativePath: primaryEntryRel,
		GenerationID:      comb.GenerationID,
		Certificate:       &certCopy,
	})
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(stagedPrimary.stageDir) }()
	primaryState := stagedPrimary.state

	stagedCompanions := make([]*stagedRuntimeComponent, 0, len(comb.Companions))
	defer func() {
		for _, sc := range stagedCompanions {
			if sc != nil {
				_ = os.RemoveAll(sc.stageDir)
			}
		}
	}()
	companionRefs := make([]RuntimeGenerationCompanionRef, 0, len(comb.Companions))
	companionsMap := make(map[string]ManagedRuntimeState, len(comb.Companions))
	for _, comp := range comb.Companions {
		stagedComp, err := m.prepareStagedRuntimeComponent(ctx, ManagedRuntimeInstallRequest{
			RuntimeID:         comp.Distribution.RuntimeID,
			Version:           comp.Distribution.Version,
			Platform:          platform,
			ArtifactURL:       comp.Distribution.Asset.URL,
			ArtifactSHA256:    comp.Distribution.Asset.SHA256,
			Format:            comp.Distribution.Format,
			EntryRelativePath: comp.Distribution.EntryRelativePath,
			GenerationID:      comb.GenerationID,
			Certificate:       &certCopy,
		})
		if err != nil {
			return nil, fmt.Errorf("catalog: stage companion %q: %w", comp.ID, err)
		}
		stagedCompanions = append(stagedCompanions, stagedComp)
		compState := stagedComp.state
		companionsMap[comp.ID] = *compState
		companionRefs = append(companionRefs, RuntimeGenerationCompanionRef{
			ID:             comp.ID,
			Version:        compState.Version,
			ArtifactSHA256: compState.ArtifactSHA256,
			EntryPath:      compState.EntryPath,
		})
	}

	nowStr := time.Now().UTC().Format(time.RFC3339)
	activatedAt := nowStr
	gen := ManagedRuntimeGeneration{
		SchemaVersion: 1,
		GenerationID:  comb.GenerationID,
		PluginID:      pluginID,
		Platform:      platform,
		Proxy: RuntimeGenerationProxyRef{
			PluginVersion:  activeProxy.Version,
			ManifestSHA256: activeProxy.Receipt.ManifestSHA256,
			ArtifactSHA256: activeProxy.Receipt.ArchiveSHA256,
			EntryPath:      activeProxy.EntryPath,
			ProcessScope:   activeProxy.Receipt.ProcessScope,
			ProtocolRange:  pluginEntry.Stable.ProtocolRange,
		},
		Runtime: &RuntimeGenerationRuntimeRef{
			RuntimeID:      primaryState.RuntimeID,
			Version:        primaryState.Version,
			ArtifactSHA256: primaryState.ArtifactSHA256,
			EntryPath:      primaryState.EntryPath,
			Ownership:      "managed",
		},
		Companions: companionRefs,
		Certificate: RuntimeGenerationCertificateRef{
			ID:     certCopy.ID,
			SHA256: certCopy.SHA256,
		},
		State:       "active",
		InstalledAt: nowStr,
		ActivatedAt: &activatedAt,
	}

	persisted := persistedRuntimeGeneration{
		CatalogSequence: idx.Sequence,
		Generation:      gen,
		RuntimeState:    primaryState,
		CompanionsMap:   companionsMap,
	}
	persistedBytes, err := json.MarshalIndent(persisted, "", "  ")
	if err != nil {
		return nil, err
	}

	// Re-verify immutable generation match AND live signed catalog BEFORE committing any targetDir!
	if err := checkExistingImmutable(genFile, persisted); err != nil {
		return nil, err
	}
	if err := checkExistingImmutable(byPluginPath, persisted); err != nil {
		return nil, err
	}
	if m.dataDir != "" {
		if latestIdx, loadErr := m.LoadVerifiedCatalog(); loadErr != nil || latestIdx == nil || latestIdx.Sequence != idx.Sequence {
			return nil, fmt.Errorf("%w: signed catalog state changed or corrupted before activation", ErrInvalidCatalogBundle)
		}
	}

	// P1-04 (Round 9): Verify staged target directory fingerprints are non-conflicting across primary
	// and ALL companions BEFORE committing/swapping ANY target directory on disk!
	stagedByTarget := map[string]*stagedRuntimeComponent{
		stagedPrimary.targetDir: stagedPrimary,
	}
	for _, sc := range stagedCompanions {
		if prev, overlap := stagedByTarget[sc.targetDir]; overlap {
			if prev.state.Fingerprint != sc.state.Fingerprint {
				return nil, fmt.Errorf("%w: staged target directory %q fingerprint conflict between %s and %s",
					ErrChecksumMismatch, sc.targetDir, prev.state.RuntimeID, sc.state.RuntimeID)
			}
			// Even for identical tar.gz archives sharing targetDir, confirm both entry paths exist and are executable in the staged tree.
			if err := verifyNativeExecutableEntry(filepath.Join(prev.stageDir, filepath.FromSlash(sc.state.EntryRelativePath)), sc.state.EntryRelativePath); err != nil {
				return nil, fmt.Errorf("catalog: overlapping target directory %q companion entry invalid: %w", sc.targetDir, err)
			}
		} else {
			stagedByTarget[sc.targetDir] = sc
		}
	}

	// Commit staged content-addressed directories ONLY AFTER ALL validations succeeded!
	if err := m.commitStagedRuntimeComponent(stagedPrimary); err != nil {
		return nil, err
	}
	for _, sc := range stagedCompanions {
		if err := m.commitStagedRuntimeComponent(sc); err != nil {
			return nil, err
		}
	}

	// P1-04 (Round 9): Verify the COMPLETE candidate (primary + ALL companions' on-disk executables,
	// entry paths, and directory fingerprints) BEFORE writing or flipping ANY generation/active pointer!
	if err := m.verifyRuntimeComponentOnDisk(primaryState); err != nil {
		return nil, fmt.Errorf("catalog: post-commit primary runtime verification failed: %w", err)
	}
	for compID, cs := range companionsMap {
		csCopy := cs
		if err := m.verifyRuntimeComponentOnDisk(&csCopy); err != nil {
			return nil, fmt.Errorf("catalog: post-commit companion %q verification failed: %w", compID, err)
		}
	}

	// Atomically persist immutable generation record, THEN atomically flip the single plugin pointer!
	if err := atomicWriteFile(genFile, persistedBytes, 0o600); err != nil {
		return nil, err
	}
	if err := atomicWriteFile(byPluginPath, persistedBytes, 0o600); err != nil {
		return nil, err
	}
	m.invalidateVerification(pluginID)
	// Update component active.json snapshots ONLY AFTER the entire tuple succeeded and activated!
	if primaryBytes, err := json.MarshalIndent(primaryState, "", "  "); err == nil {
		_ = atomicWriteFile(filepath.Join(m.dataDir, "runtimes", primaryState.RuntimeID, "active.json"), primaryBytes, 0o600)
	}
	for _, cs := range companionsMap {
		if cb, err := json.MarshalIndent(&cs, "", "  "); err == nil {
			_ = atomicWriteFile(filepath.Join(m.dataDir, "runtimes", cs.RuntimeID, "active.json"), cb, 0o600)
		}
	}
	return &gen, nil
}

func findCatalogPluginEntry(idx *CatalogIndexV1, pluginID string) *CompiledCatalogEntryV1 {
	if idx == nil {
		return nil
	}
	for i := range idx.Plugins {
		if idx.Plugins[i].PluginID == pluginID {
			return &idx.Plugins[i]
		}
	}
	return nil
}

// verifyGenerationAgainstSignedEntry verifies EVERY signed field of a persisted generation against
// an Ed25519-verified CompiledCatalogEntryV1: protocolRange, processScope, proxy digests, certificate,
// primary runtime ownership/id/version/digest/entryRelativePath (forbidding omitRuntime), and exact
// companion cardinality/id/version/digest/entryRelativePath (forbidding omitCompanion) (P0-03, P1-06).
func (m *Manager) verifyGenerationAgainstSignedEntry(
	scope verificationScope,
	gen *ManagedRuntimeGeneration,
	persisted *persistedRuntimeGeneration,
	activeProxy *PluginInstallState,
	pe *CompiledCatalogEntryV1,
) ([]RuntimeGenerationCompanionRef, error) {
	if pe == nil || pe.Stable.Combination == nil {
		return nil, fmt.Errorf("%w: signed catalog missing certified combination for %q", ErrInvalidCatalogBundle, gen.PluginID)
	}
	comb := pe.Stable.Combination
	if err := verifyCombinationCertificate(comb, pe); err != nil {
		return nil, fmt.Errorf("%w: certified combination invalid: %v", ErrInvalidCatalogBundle, err)
	}
	if comb.GenerationID != gen.GenerationID {
		return nil, fmt.Errorf("%w: generationId %q does not match signed combination %q", ErrChecksumMismatch, gen.GenerationID, comb.GenerationID)
	}
	if gen.Certificate.ID != comb.Certificate.ID || gen.Certificate.SHA256 != comb.Certificate.SHA256 {
		return nil, fmt.Errorf("%w: generation certificate does not match signed catalog combination", ErrChecksumMismatch)
	}
	if pe.Stable.ProtocolRange == "" || gen.Proxy.ProtocolRange != pe.Stable.ProtocolRange {
		return nil, fmt.Errorf("%w: generation protocolRange %q does not match signed catalog %q", ErrInvalidManifest, gen.Proxy.ProtocolRange, pe.Stable.ProtocolRange)
	}
	if pe.Stable.PluginVersion != gen.Proxy.PluginVersion || activeProxy.Version != pe.Stable.PluginVersion {
		return nil, fmt.Errorf("%w: generation proxy version %q does not match signed catalog %q", ErrChecksumMismatch, gen.Proxy.PluginVersion, pe.Stable.PluginVersion)
	}
	expArt, ok := pe.Stable.Artifacts[gen.Platform]
	if !ok || expArt.SHA256 == "" || expArt.SHA256 == zeroSHA256Hex {
		return nil, fmt.Errorf("%w: signed catalog missing proxy artifact for platform %q", ErrInvalidCatalogBundle, gen.Platform)
	}
	if gen.Proxy.ArtifactSHA256 != expArt.SHA256 || activeProxy.Receipt.ArchiveSHA256 != expArt.SHA256 {
		return nil, fmt.Errorf("%w: generation proxy archive digest %q does not match signed catalog %q", ErrChecksumMismatch, gen.Proxy.ArtifactSHA256, expArt.SHA256)
	}
	if pe.Stable.Manifest != nil && (gen.Proxy.ManifestSHA256 != pe.Stable.Manifest.SHA256 || activeProxy.Receipt.ManifestSHA256 != pe.Stable.Manifest.SHA256) {
		return nil, fmt.Errorf("%w: generation proxy manifest digest does not match signed catalog", ErrChecksumMismatch)
	}
	if pe.Stable.ProcessScope != "" && (gen.Proxy.ProcessScope != pe.Stable.ProcessScope || activeProxy.Receipt.ProcessScope != pe.Stable.ProcessScope) {
		return nil, fmt.Errorf("%w: generation proxy processScope %q does not match signed catalog %q", ErrInvalidManifest, gen.Proxy.ProcessScope, pe.Stable.ProcessScope)
	}

	// Primary runtime verification: exact presence (no omitRuntime), ownership, version, digest, and on-disk fingerprint!
	if comb.Runtime != nil {
		if gen.Runtime == nil || persisted.RuntimeState == nil {
			return nil, fmt.Errorf("%w: required primary runtime missing from persisted generation", ErrInvalidManifest)
		}
		if err := m.checkRuntimeComponent(persisted.RuntimeState, scope, "runtime"); err != nil {
			return nil, fmt.Errorf("catalog: verify primary runtime: %w", err)
		}
		rs := persisted.RuntimeState
		expectedOwnership := "managed"
		if comb.Runtime.Kind == "external-app" {
			expectedOwnership = "external-app"
		}
		if gen.Runtime.Ownership != expectedOwnership {
			return nil, fmt.Errorf("%w: primary runtime ownership %q does not match signed kind %q (expected %q)", ErrInvalidManifest, gen.Runtime.Ownership, comb.Runtime.Kind, expectedOwnership)
		}
		if rs.Platform != gen.Platform || rs.GenerationID != gen.GenerationID ||
			rs.RuntimeID != comb.Runtime.RuntimeID ||
			rs.Version != comb.Runtime.Version ||
			rs.EntryRelativePath != comb.Runtime.EntryRelativePath {
			return nil, fmt.Errorf("%w: primary runtime metadata does not match signed catalog combination", ErrChecksumMismatch)
		}
		if comb.Runtime.Asset != nil && rs.ArtifactSHA256 != comb.Runtime.Asset.SHA256 {
			return nil, fmt.Errorf("%w: primary runtime digest %q does not match signed catalog %q", ErrChecksumMismatch, rs.ArtifactSHA256, comb.Runtime.Asset.SHA256)
		}
		if gen.Runtime.RuntimeID != rs.RuntimeID ||
			gen.Runtime.Version != rs.Version ||
			gen.Runtime.ArtifactSHA256 != rs.ArtifactSHA256 ||
			gen.Runtime.EntryPath != rs.EntryPath {
			return nil, fmt.Errorf("%w: persisted generation public runtime reference does not match verified runtime state", ErrChecksumMismatch)
		}
	} else if gen.Runtime != nil || persisted.RuntimeState != nil {
		return nil, fmt.Errorf("%w: unexpected primary runtime present for combination declaring no runtime", ErrInvalidManifest)
	}

	// Companion verification: exact cardinality (no omitCompanion), membership, version, digest, and on-disk fingerprint!
	if len(gen.Companions) != len(comb.Companions) || len(persisted.CompanionsMap) != len(comb.Companions) {
		return nil, fmt.Errorf("%w: persisted companions count (%d/%d) does not match signed catalog combination (%d)", ErrInvalidManifest, len(gen.Companions), len(persisted.CompanionsMap), len(comb.Companions))
	}
	pubByID := make(map[string]RuntimeGenerationCompanionRef, len(gen.Companions))
	for _, comp := range gen.Companions {
		if _, dup := pubByID[comp.ID]; dup {
			return nil, fmt.Errorf("%w: duplicate companion %q in persisted generation", ErrInvalidManifest, comp.ID)
		}
		pubByID[comp.ID] = comp
	}
	rebuiltComps := make([]RuntimeGenerationCompanionRef, 0, len(comb.Companions))
	for _, expComp := range comb.Companions {
		pubComp, okPub := pubByID[expComp.ID]
		cs, okMeta := persisted.CompanionsMap[expComp.ID]
		if !okPub || !okMeta {
			return nil, fmt.Errorf("%w: required signed companion %q missing from persisted generation", ErrInvalidManifest, expComp.ID)
		}
		if err := m.checkRuntimeComponent(&cs, scope, "companion:"+expComp.ID); err != nil {
			return nil, fmt.Errorf("catalog: verify companion %q: %w", expComp.ID, err)
		}
		if cs.Platform != gen.Platform || cs.GenerationID != gen.GenerationID ||
			cs.RuntimeID != expComp.Distribution.RuntimeID ||
			cs.Version != expComp.Distribution.Version ||
			cs.EntryRelativePath != expComp.Distribution.EntryRelativePath {
			return nil, fmt.Errorf("%w: companion %q metadata does not match signed catalog combination", ErrChecksumMismatch, expComp.ID)
		}
		if expComp.Distribution.Asset != nil && cs.ArtifactSHA256 != expComp.Distribution.Asset.SHA256 {
			return nil, fmt.Errorf("%w: companion %q digest %q does not match signed catalog %q", ErrChecksumMismatch, expComp.ID, cs.ArtifactSHA256, expComp.Distribution.Asset.SHA256)
		}
		if pubComp.Version != cs.Version || pubComp.ArtifactSHA256 != cs.ArtifactSHA256 || pubComp.EntryPath != cs.EntryPath {
			return nil, fmt.Errorf("%w: companion %q public reference does not match verified component state", ErrChecksumMismatch, expComp.ID)
		}
		rebuiltComps = append(rebuiltComps, RuntimeGenerationCompanionRef{
			ID:             expComp.ID,
			Version:        cs.Version,
			ArtifactSHA256: cs.ArtifactSHA256,
			EntryPath:      cs.EntryPath,
		})
	}
	return rebuiltComps, nil
}

// ActiveRuntimeForPlugin resolves status, reusing byte checks only for unchanged trees.
func (m *Manager) ActiveRuntimeForPlugin(pluginID string) (*ManagedRuntimeGeneration, error) {
	return m.activeRuntimeForPlugin(pluginID, &m.verifiedTrees)
}

// VerifyActiveRuntimeForPlugin always rehashes the proxy, primary runtime and companions.
func (m *Manager) VerifyActiveRuntimeForPlugin(pluginID string) (*ManagedRuntimeGeneration, error) {
	return m.activeRuntimeForPlugin(pluginID, nil)
}

func (m *Manager) activeRuntimeForPlugin(pluginID string, cache *sync.Map) (*ManagedRuntimeGeneration, error) {
	if !proxy.ValidatePluginID(pluginID) {
		return nil, fmt.Errorf("%w: invalid pluginId", ErrInvalidManifest)
	}
	byPluginPath := filepath.Join(m.dataDir, "runtimes", "by-plugin", pluginID+".json")
	raw, err := os.ReadFile(byPluginPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// P1-05 (Round 7): Even when no plugin runtime pointer exists yet, if catalog state on disk
			// has been initialized (watermark.json or generations/ exists) but current.json is missing or
			// corrupted, fail closed rather than silently pretending the catalog is uninitialized!
			if m.dataDir != "" {
				wmPath := filepath.Join(m.dataDir, "catalog", "watermark.json")
				gensDir := filepath.Join(m.dataDir, "catalog", "generations")
				_, wmErr := os.Stat(wmPath)
				genEntries, _ := os.ReadDir(gensDir)
				if wmErr == nil || len(genEntries) > 0 {
					if _, loadErr := m.LoadVerifiedCatalog(); loadErr != nil {
						return nil, fmt.Errorf("%w: catalog state corrupted or pointer missing: %v", ErrInvalidCatalogBundle, loadErr)
					}
				}
			}
			return nil, fmt.Errorf("%w: %s", ErrNoActiveRuntime, pluginID)
		}
		return nil, err
	}
	var persisted persistedRuntimeGeneration
	if err := json.Unmarshal(raw, &persisted); err != nil {
		return nil, fmt.Errorf("%w: parse plugin runtime generation: %v", ErrInvalidManifest, err)
	}
	gen := persisted.Generation
	// P0-03 (Round 6) + P2-01 (Round 7): Active pointer MUST have state=="active", canonical RFC3339
	// installedAt & activatedAt timestamps, and valid certificate/sequence!
	if gen.SchemaVersion != 1 || gen.PluginID != pluginID || gen.GenerationID == "" || gen.Platform == "" ||
		gen.State != "active" || !isValidRFC3339Timestamp(gen.InstalledAt) || gen.ActivatedAt == nil || !isValidRFC3339Timestamp(*gen.ActivatedAt) ||
		gen.Certificate.ID == "" || !sha256HexPattern.MatchString(gen.Certificate.SHA256) || gen.Certificate.SHA256 == zeroSHA256Hex ||
		persisted.CatalogSequence < 1 {
		return nil, fmt.Errorf("%w: invalid or non-active plugin runtime generation metadata (state=%q installedAt=%q seq=%d)", ErrInvalidManifest, gen.State, gen.InstalledAt, persisted.CatalogSequence)
	}

	// P1-05 + P1-06 (Round 6 & Round 7): ALWAYS reload & cryptographically verify the signed Catalog
	// pointer on disk; wrap as ErrInvalidCatalogBundle (NEVER raw os.ErrNotExist or ErrNoActiveRuntime!)
	// so callers fail closed whenever current.json or catalog files are deleted or corrupted!
	currentIdx, loadErr := m.LoadVerifiedCatalog()
	if loadErr != nil || currentIdx == nil {
		return nil, fmt.Errorf("%w: verified signed catalog required for active runtime %q: %v", ErrInvalidCatalogBundle, pluginID, loadErr)
	}

	activeProxy, err := m.activePlugin(pluginID, cache)
	if err != nil || activeProxy == nil {
		return nil, fmt.Errorf("catalog: active plugin verification failed for %q: %w", pluginID, err)
	}
	// Cross-verify EVERY field of gen.Proxy against the verified activeProxy!
	if gen.Proxy.PluginVersion != activeProxy.Version ||
		gen.Proxy.ManifestSHA256 != activeProxy.Receipt.ManifestSHA256 ||
		gen.Proxy.ArtifactSHA256 != activeProxy.Receipt.ArchiveSHA256 ||
		gen.Proxy.EntryPath != activeProxy.EntryPath ||
		gen.Proxy.ProcessScope != activeProxy.Receipt.ProcessScope {
		return nil, fmt.Errorf("%w: persisted generation proxy metadata does not match verified active plugin", ErrChecksumMismatch)
	}

	curPE := findCatalogPluginEntry(currentIdx, pluginID)
	if curPE == nil || curPE.Stable.Combination == nil {
		return nil, fmt.Errorf("%w: signed catalog missing certified plugin entry %q", ErrInvalidCatalogBundle, pluginID)
	}

	// Re-verify the originating Ed25519-signed catalog generation bundle from immutable disk storage.
	var origIdx *CatalogIndexV1
	if persisted.CatalogSequence == currentIdx.Sequence {
		origIdx = currentIdx
	} else {
		origIdx, err = m.verifyCatalogGenerationDir(persisted.CatalogSequence, 1)
		if err != nil {
			return nil, fmt.Errorf("catalog: originating signed catalog seq=%d verification failed: %w", persisted.CatalogSequence, err)
		}
	}
	origPE := findCatalogPluginEntry(origIdx, pluginID)
	receiptBytes, err := json.Marshal(activeProxy.Receipt)
	if err != nil {
		return nil, err
	}
	scope := verificationScope{cache, pluginID, sha256.Sum256(append(raw, receiptBytes...))}
	rebuiltComps, err := m.verifyGenerationAgainstSignedEntry(scope, &gen, &persisted, activeProxy, origPE)
	if err != nil {
		return nil, err
	}

	// P1-06 (Round 6): Also verify against the CURRENT signed catalog channel!
	// - If current catalog has the SAME generationId, verify the ENTIRE tuple against curPE (catching signed Runtime version/digest/companion drift!).
	// - If current catalog has the SAME pluginVersion under a newer generationId, verify proxy archive & manifest digests match!
	if curPE != origPE && curPE.Stable.Combination.GenerationID == gen.GenerationID {
		if _, err := m.verifyGenerationAgainstSignedEntry(scope, &gen, &persisted, activeProxy, curPE); err != nil {
			return nil, err
		}
	} else if curPE.Stable.PluginVersion == gen.Proxy.PluginVersion {
		if expArt, ok := curPE.Stable.Artifacts[gen.Platform]; ok && gen.Proxy.ArtifactSHA256 != expArt.SHA256 {
			return nil, fmt.Errorf("%w: active generation proxy digest %q does not match current signed catalog channel digest %q", ErrChecksumMismatch, gen.Proxy.ArtifactSHA256, expArt.SHA256)
		}
		if curPE.Stable.Manifest != nil && gen.Proxy.ManifestSHA256 != curPE.Stable.Manifest.SHA256 {
			return nil, fmt.Errorf("%w: active generation proxy manifest digest does not match current signed catalog", ErrChecksumMismatch)
		}
	}

	// Rebuild public Proxy, Runtime, and Companions strictly from verified signed + on-disk state!
	gen.Proxy = RuntimeGenerationProxyRef{
		PluginVersion:  activeProxy.Version,
		ManifestSHA256: activeProxy.Receipt.ManifestSHA256,
		ArtifactSHA256: activeProxy.Receipt.ArchiveSHA256,
		EntryPath:      activeProxy.EntryPath,
		ProcessScope:   activeProxy.Receipt.ProcessScope,
		ProtocolRange:  origPE.Stable.ProtocolRange,
	}
	if gen.Runtime != nil {
		rs := persisted.RuntimeState
		expectedOwnership := "managed"
		if origPE.Stable.Combination.Runtime != nil && origPE.Stable.Combination.Runtime.Kind == "external-app" {
			expectedOwnership = "external-app"
		}
		gen.Runtime = &RuntimeGenerationRuntimeRef{
			RuntimeID:      rs.RuntimeID,
			Version:        rs.Version,
			ArtifactSHA256: rs.ArtifactSHA256,
			EntryPath:      rs.EntryPath,
			Ownership:      expectedOwnership,
		}
	}
	gen.Companions = rebuiltComps
	return &gen, nil
}

// ManagedRuntimeStatusForPlugin returns the exact packages/shared/src/managed-runtime.ts
// ManagedRuntimeStatus shape (`{pluginId, active, staged}`, P1-08).
func (m *Manager) ManagedRuntimeStatusForPlugin(pluginID string) ManagedRuntimeStatus {
	st := ManagedRuntimeStatus{
		PluginID: pluginID,
		Active:   nil,
		Staged:   []ManagedRuntimeGeneration{},
	}
	if active, err := m.ActiveRuntimeForPlugin(pluginID); err == nil && active != nil {
		st.Active = active
	}
	return st
}

// InstallPluginFromCatalog downloads, verifies, extracts, generates a strict 12-key receipt,
// records rollback history, and activates a signed plugin from the verified Catalog (P1-10).
func (m *Manager) InstallPluginFromCatalog(ctx context.Context, pluginID string, platform PlatformID) (*PluginInstallState, error) {
	return m.InstallPluginFromCatalogWithProgress(ctx, pluginID, platform, nil)
}

// InstallPluginFromCatalogWithProgress runs the full signed plugin install/update pipeline
// while invoking onProgress at each stage transition.
func (m *Manager) InstallPluginFromCatalogWithProgress(
	ctx context.Context,
	pluginID string,
	platform PlatformID,
	onProgress InstallProgressCallback,
) (*PluginInstallState, error) {
	emit := func(p InstallProgress) {
		if onProgress != nil {
			onProgress(p)
		}
	}
	if !proxy.ValidatePluginID(pluginID) {
		return nil, fmt.Errorf("%w: invalid pluginId %q", ErrInvalidManifest, pluginID)
	}
	if platform == "" {
		platform = CurrentPlatform()
	}
	unlock := m.lockProvider(pluginID)
	defer unlock()

	// P1-05 (Round 7): ALWAYS reverify live on-disk signed Catalog state before plugin installation!
	var idx *CatalogIndexV1
	if m.dataDir != "" {
		loaded, loadErr := m.LoadVerifiedCatalog()
		if loadErr != nil || loaded == nil {
			return nil, fmt.Errorf("%w: verified signed catalog required before plugin install: %v", ErrInvalidCatalogBundle, loadErr)
		}
		idx = loaded
	} else {
		idx = m.CurrentIndex()
		if idx == nil {
			return nil, fmt.Errorf("%w: no verified signed catalog loaded", ErrInvalidCatalogBundle)
		}
	}
	var entry *CompiledCatalogEntryV1
	for i := range idx.Plugins {
		if idx.Plugins[i].PluginID == pluginID {
			entry = &idx.Plugins[i]
			break
		}
	}
	if entry == nil {
		return nil, fmt.Errorf("%w: plugin %q not found in signed catalog", ErrInvalidCatalogBundle, pluginID)
	}
	asset, ok := entry.Stable.Artifacts[platform]
	if !ok {
		return nil, fmt.Errorf("%w: plugin %q has no artifact for platform %q", ErrInvalidCatalogBundle, pluginID, platform)
	}
	if err := ValidateDownloadURL(asset.URL, false); err != nil {
		return nil, err
	}
	emit(InstallProgress{
		PluginID:   pluginID,
		Version:    entry.Stable.PluginVersion,
		Stage:      "downloading",
		TotalBytes: asset.Size,
		Message:    fmt.Sprintf("Downloading %s %s", pluginID, entry.Stable.PluginVersion),
	})
	archiveBytes, err := m.fetcher(ctx, asset.URL, MaxPluginArchiveBytes)
	if err != nil {
		emit(InstallProgress{PluginID: pluginID, Version: entry.Stable.PluginVersion, Stage: "error", Error: err.Error()})
		return nil, fmt.Errorf("catalog: fetch plugin archive: %w", err)
	}
	emit(InstallProgress{
		PluginID:        pluginID,
		Version:         entry.Stable.PluginVersion,
		Stage:           "verifying",
		BytesDownloaded: int64(len(archiveBytes)),
		TotalBytes:      int64(len(archiveBytes)),
		Message:         "Verifying archive SHA-256 checksum",
	})
	if err := VerifySHA256(archiveBytes, asset.SHA256); err != nil {
		emit(InstallProgress{PluginID: pluginID, Version: entry.Stable.PluginVersion, Stage: "error", Error: err.Error()})
		return nil, err
	}

	pluginRoot := filepath.Join(m.dataDir, "plugins", pluginID)
	if err := os.MkdirAll(pluginRoot, 0o700); err != nil {
		return nil, err
	}
	targetRel := filepath.ToSlash(filepath.Join(entry.Stable.PluginVersion, asset.SHA256))
	targetDir := filepath.Join(pluginRoot, filepath.FromSlash(targetRel))
	stageDir, err := os.MkdirTemp(pluginRoot, ".stage-*")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(stageDir) }()
	_ = os.Chmod(stageDir, 0o700)

	emit(InstallProgress{
		PluginID:        pluginID,
		Version:         entry.Stable.PluginVersion,
		Stage:           "extracting",
		BytesDownloaded: int64(len(archiveBytes)),
		TotalBytes:      int64(len(archiveBytes)),
		Message:         "Extracting plugin archive",
	})
	files, err := ExtractPluginArchive(archiveBytes, stageDir)
	if err != nil {
		emit(InstallProgress{PluginID: pluginID, Version: entry.Stable.PluginVersion, Stage: "error", Error: err.Error()})
		return nil, err
	}
	manifestBytes, err := os.ReadFile(filepath.Join(stageDir, "manifest.json"))
	if err != nil {
		return nil, fmt.Errorf("%w: plugin archive missing manifest.json", ErrInvalidManifest)
	}
	if entry.Stable.Manifest != nil {
		if err := VerifySHA256(manifestBytes, entry.Stable.Manifest.SHA256); err != nil {
			return nil, err
		}
	}
	manifest, err := ParseAndValidateManifestV4(manifestBytes, entry)
	if err != nil {
		return nil, err
	}
	if idx.SchemaVersion == 2 && manifest.Entry != asset.EntryPath {
		return nil, fmt.Errorf("%w: catalog entry path differs from manifest", ErrInvalidManifest)
	}
	if err := VerifyPluginFilesAgainstManifest(files, manifest); err != nil {
		return nil, err
	}
	if err := VerifyManifestAssetsOnDisk(stageDir, manifest); err != nil {
		return nil, err
	}

	// P1-06 + P1-07: Fail closed if self-test or bootstrap gates are nil or fail; record ACTUAL negotiated protocol!
	if m.selfTestGate == nil || m.bootstrapGate == nil {
		return nil, fmt.Errorf("%w: plugin activation gates are not configured", ErrInvalidManifest)
	}
	emit(InstallProgress{
		PluginID: pluginID,
		Version:  manifest.PluginVersion,
		Stage:    "testing",
		Message:  "Running plugin self-test and bootstrap handshake",
	})
	stagedEntry := filepath.Join(stageDir, filepath.FromSlash(manifest.Entry))
	negotiatedProtocol, err := m.selfTestGate(ctx, stagedEntry, manifest)
	if err != nil {
		emit(InstallProgress{PluginID: pluginID, Version: manifest.PluginVersion, Stage: "error", Error: err.Error()})
		return nil, fmt.Errorf("catalog: plugin self-test gate failed: %w", err)
	}
	bootProto, err := m.bootstrapGate(ctx, stagedEntry, pluginID)
	if err != nil {
		emit(InstallProgress{PluginID: pluginID, Version: manifest.PluginVersion, Stage: "error", Error: err.Error()})
		return nil, fmt.Errorf("catalog: plugin bootstrap gate failed: %w", err)
	}
	if bootProto != "" {
		negotiatedProtocol = bootProto
	}
	if negotiatedProtocol == "" {
		return nil, fmt.Errorf("%w: bootstrap handshake did not return a negotiated protocol version", proxy.ErrProtocolViolation)
	}

	emit(InstallProgress{
		PluginID: pluginID,
		Version:  manifest.PluginVersion,
		Stage:    "activating",
		Message:  "Activating verified plugin generation",
	})
	slices.SortFunc(files, func(a, b ReceiptFileEntry) int { return strings.Compare(a.Path, b.Path) })
	nowStr := time.Now().UTC().Format(time.RFC3339)
	receipt := InstallReceiptV1{
		SchemaVersion:      1,
		SourceID:           idx.SourceID,
		CatalogSequence:    idx.Sequence,
		PluginID:           pluginID,
		PluginVersion:      manifest.PluginVersion,
		Platform:           platform,
		ManifestSHA256:     ComputeSHA256Hex(manifestBytes),
		ArchiveSHA256:      asset.SHA256,
		NegotiatedProtocol: negotiatedProtocol,
		ProcessScope:       manifest.Process.Scope,
		InstalledAt:        nowStr,
		Files:              files,
	}
	receiptBytes, err := json.MarshalIndent(receipt, "", "  ")
	if err != nil {
		return nil, err
	}
	if _, err := VerifyReceiptBytesOnDisk(stageDir, receiptBytes); err != nil {
		return nil, err
	}
	if err := atomicWriteFile(filepath.Join(stageDir, "install-receipt.json"), receiptBytes, 0o600); err != nil {
		return nil, err
	}

	if err := os.MkdirAll(filepath.Dir(targetDir), 0o700); err != nil {
		return nil, err
	}
	if _, statErr := os.Stat(targetDir); statErr == nil {
		_ = os.RemoveAll(targetDir)
	}
	if err := os.Rename(stageDir, targetDir); err != nil {
		return nil, err
	}

	var prevList []PluginGeneration
	if existing, err := m.VerifyActivePlugin(pluginID); err == nil && existing != nil {
		if existing.Directory != targetRel {
			prevList = append([]PluginGeneration{{
				Version:     existing.Version,
				Platform:    existing.Platform,
				Directory:   existing.Directory,
				EntryPath:   existing.EntryPath,
				Receipt:     existing.Receipt,
				ActivatedAt: existing.ActivatedAt,
			}}, existing.Previous...)
			if len(prevList) > 5 {
				prevList = prevList[:5]
			}
		} else {
			prevList = existing.Previous
		}
	}

	state := &PluginInstallState{
		SchemaVersion: 1,
		PluginID:      pluginID,
		Version:       manifest.PluginVersion,
		Platform:      platform,
		Directory:     targetRel,
		EntryPath:     filepath.Join(targetDir, manifest.Entry),
		Receipt:       receipt,
		ActivatedAt:   nowStr,
		Previous:      prevList,
	}
	stateBytes, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := atomicWriteFile(filepath.Join(pluginRoot, "active.json"), stateBytes, 0o600); err != nil {
		return nil, err
	}
	m.invalidateVerification(pluginID)
	emit(InstallProgress{
		PluginID:        pluginID,
		Version:         manifest.PluginVersion,
		Stage:           "ready",
		BytesDownloaded: int64(len(archiveBytes)),
		TotalBytes:      int64(len(archiveBytes)),
		Message:         fmt.Sprintf("Installed %s %s", pluginID, manifest.PluginVersion),
	})
	return state, nil
}

func highestMatchingProtocolVersion(rangeExpr string) string {
	for i := len(proxy.KnownProtocolVersions) - 1; i >= 0; i-- {
		v := proxy.KnownProtocolVersions[i]
		if v == "2.3" && strings.Contains(rangeExpr, "<2.3") {
			continue
		}
		if v == "2.2" || v == "2.3" {
			return v
		}
	}
	return "2.2"
}

// verifyPluginGenerationOnDisk derives the executable entry path strictly from the verified
// manifest.json + install-receipt.json inventory on disk, validates canonical directory identity,
// and rejects tampered/non-receipted/nonexistent entryPath values (P0-01).
func verifyPluginGenerationOnDisk(scope verificationScope, pluginRoot, pluginID, version string, platform PlatformID, directory, declaredEntryPath string) (string, *InstallReceiptV1, error) {
	if !semverPattern.MatchString(version) {
		return "", nil, fmt.Errorf("%w: invalid plugin version %q", ErrInvalidManifest, version)
	}
	canonDir, err := ValidateCanonicalRelPath(directory)
	if err != nil {
		return "", nil, fmt.Errorf("%w: unsafe plugin directory %q: %v", ErrPathTraversal, directory, err)
	}
	targetDir := filepath.Join(pluginRoot, filepath.FromSlash(canonDir))
	if !isPathInside(pluginRoot, targetDir) {
		return "", nil, fmt.Errorf("%w: plugin directory escapes plugin root", ErrPathTraversal)
	}
	receiptBytes, err := os.ReadFile(filepath.Join(targetDir, "install-receipt.json"))
	if err != nil {
		return "", nil, fmt.Errorf("%w: missing install-receipt.json", ErrInvalidReceipt)
	}
	receipt, err := ParseInstallReceiptV1(receiptBytes)
	if err != nil {
		return "", nil, err
	}
	if err := scope.check("proxy", targetDir, fmt.Sprintf("%x", sha256.Sum256(receiptBytes)), func() error {
		return VerifyReceiptOnDisk(targetDir, *receipt)
	}); err != nil {
		return "", nil, err
	}
	if receipt.PluginID != pluginID || receipt.PluginVersion != version || receipt.Platform != platform {
		return "", nil, fmt.Errorf("%w: receipt identity mismatch", ErrInvalidReceipt)
	}
	expectedDir := filepath.ToSlash(filepath.Join(receipt.PluginVersion, receipt.ArchiveSHA256))
	if canonDir != expectedDir {
		return "", nil, fmt.Errorf("%w: plugin generation directory %q != canonical %q", ErrInvalidReceipt, canonDir, expectedDir)
	}
	manifestBytes, err := os.ReadFile(filepath.Join(targetDir, "manifest.json"))
	if err != nil {
		return "", nil, fmt.Errorf("%w: missing manifest.json", ErrInvalidManifest)
	}
	if err := VerifySHA256(manifestBytes, receipt.ManifestSHA256); err != nil {
		return "", nil, fmt.Errorf("%w: manifest.json sha256 mismatch against receipt", ErrChecksumMismatch)
	}
	manifest, err := ParseAndValidateManifestV4(manifestBytes, nil)
	if err != nil {
		return "", nil, err
	}
	if err := VerifyPluginFilesAgainstManifest(receipt.Files, manifest); err != nil {
		return "", nil, err
	}
	entryRel, err := ValidateCanonicalRelPath(manifest.Entry)
	if err != nil {
		return "", nil, fmt.Errorf("%w: invalid manifest entry %q", ErrPathTraversal, manifest.Entry)
	}
	inReceipt := false
	for _, f := range receipt.Files {
		if f.Path == entryRel {
			inReceipt = true
			break
		}
	}
	if !inReceipt {
		return "", nil, fmt.Errorf("%w: manifest entry %q is not in verified receipt inventory", ErrInvalidReceipt, entryRel)
	}
	derivedEntry := filepath.Join(targetDir, filepath.FromSlash(entryRel))
	if !isPathInside(targetDir, derivedEntry) {
		return "", nil, fmt.Errorf("%w: derived plugin entry escapes generation dir", ErrPathTraversal)
	}
	if declaredEntryPath != "" && filepath.Clean(declaredEntryPath) != filepath.Clean(derivedEntry) {
		return "", nil, fmt.Errorf("%w: active.json entryPath %q does not match verified receipt entry %q", ErrPathTraversal, declaredEntryPath, derivedEntry)
	}
	info, err := os.Lstat(derivedEntry)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "", nil, fmt.Errorf("%w: verified plugin entry %q missing or unsafe", ErrPathTraversal, derivedEntry)
	}
	return derivedEntry, receipt, nil
}

// ActivePlugin resolves status using a fresh manifest and receipt and a stat-checked inventory.
func (m *Manager) ActivePlugin(pluginID string) (*PluginInstallState, error) {
	return m.activePlugin(pluginID, &m.verifiedTrees)
}

// VerifyActivePlugin bypasses status caching before using an executable.
func (m *Manager) VerifyActivePlugin(pluginID string) (*PluginInstallState, error) {
	return m.activePlugin(pluginID, nil)
}

func (m *Manager) activePlugin(pluginID string, cache *sync.Map) (*PluginInstallState, error) {
	if !proxy.ValidatePluginID(pluginID) {
		return nil, fmt.Errorf("%w: invalid pluginId", ErrInvalidManifest)
	}
	pluginRoot := filepath.Join(m.dataDir, "plugins", pluginID)
	raw, err := os.ReadFile(filepath.Join(pluginRoot, "active.json"))
	if err != nil {
		return nil, err
	}
	var st PluginInstallState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, err
	}
	if st.SchemaVersion != 1 || st.PluginID != pluginID {
		return nil, ErrInvalidManifest
	}
	scope := verificationScope{cache, pluginID, sha256.Sum256(raw)}
	derivedEntry, receipt, err := verifyPluginGenerationOnDisk(scope, pluginRoot, pluginID, st.Version, st.Platform, st.Directory, st.EntryPath)
	if err != nil {
		return nil, err
	}
	st.EntryPath = derivedEntry
	st.Receipt = *receipt
	return &st, nil
}

// RollbackPlugin restores the most recent previous verified plugin generation (P0-01, P1-10).
func (m *Manager) RollbackPlugin(ctx context.Context, pluginID string) (*PluginInstallState, error) {
	if !proxy.ValidatePluginID(pluginID) {
		return nil, fmt.Errorf("%w: invalid pluginId", ErrInvalidManifest)
	}
	unlock := m.lockProvider(pluginID)
	defer unlock()

	cur, err := m.VerifyActivePlugin(pluginID)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrRollbackUnavailable
		}
		return nil, err
	}
	if len(cur.Previous) == 0 {
		return nil, ErrRollbackUnavailable
	}
	prev := cur.Previous[0]
	pluginRoot := filepath.Join(m.dataDir, "plugins", pluginID)
	derivedEntry, receipt, err := verifyPluginGenerationOnDisk(verificationScope{}, pluginRoot, pluginID, prev.Version, prev.Platform, prev.Directory, prev.EntryPath)
	if err != nil {
		return nil, err
	}
	restored := &PluginInstallState{
		SchemaVersion: 1,
		PluginID:      pluginID,
		Version:       prev.Version,
		Platform:      prev.Platform,
		Directory:     prev.Directory,
		EntryPath:     derivedEntry,
		Receipt:       *receipt,
		ActivatedAt:   time.Now().UTC().Format(time.RFC3339),
		RolledBack:    true,
		Previous:      cur.Previous[1:],
	}
	stateBytes, err := json.MarshalIndent(restored, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := atomicWriteFile(filepath.Join(pluginRoot, "active.json"), stateBytes, 0o600); err != nil {
		return nil, err
	}
	m.invalidateVerification(pluginID)
	return restored, nil
}

// UninstallPlugin removes the active plugin pointer and installed plugin files cleanly (P1-10).
func (m *Manager) UninstallPlugin(ctx context.Context, pluginID string) error {
	if !proxy.ValidatePluginID(pluginID) {
		return fmt.Errorf("%w: invalid pluginId", ErrInvalidManifest)
	}
	unlock := m.lockProvider(pluginID)
	defer unlock()

	pluginRoot := filepath.Join(m.dataDir, "plugins", pluginID)
	if err := os.RemoveAll(pluginRoot); err != nil {
		return err
	}
	m.invalidateVerification(pluginID)
	return nil
}

// InstallManagedRuntime performs serialized, content-addressed download -> SHA-256 verify ->
// confined os.Root extraction -> atomic swap + activation journal + active.json (P1-11, P1-12).
func (m *Manager) InstallManagedRuntime(ctx context.Context, req ManagedRuntimeInstallRequest) (*ManagedRuntimeState, error) {
	if m.dataDir == "" {
		return nil, fmt.Errorf("catalog: dataDir is required for managed runtime installation")
	}
	if !runtimeIDPattern.MatchString(req.RuntimeID) {
		return nil, fmt.Errorf("%w: invalid runtimeId %q", ErrInvalidManifest, req.RuntimeID)
	}
	if !semverPattern.MatchString(req.Version) {
		return nil, fmt.Errorf("%w: invalid runtime version %q", ErrInvalidManifest, req.Version)
	}
	if !sha256HexPattern.MatchString(req.ArtifactSHA256) {
		return nil, fmt.Errorf("%w: invalid artifactSha256", ErrChecksumMismatch)
	}
	if err := ValidateDownloadURL(req.ArtifactURL, true); err != nil {
		return nil, err
	}
	entryRel, err := ValidateCanonicalRelPath(req.EntryRelativePath)
	if err != nil {
		return nil, err
	}
	if req.Format == "" {
		req.Format = "tar.gz"
	}
	if req.Format != "tar.gz" && req.Format != "raw" {
		return nil, fmt.Errorf("catalog: unsupported managed runtime format %q", req.Format)
	}
	if req.Platform == "" {
		req.Platform = CurrentPlatform()
	}

	m.installMu.Lock()
	defer m.installMu.Unlock()

	raw, err := m.fetcher(ctx, req.ArtifactURL, MaxRuntimeArchiveBytes)
	if err != nil {
		return nil, err
	}
	if err := VerifySHA256(raw, req.ArtifactSHA256); err != nil {
		return nil, err
	}

	runtimeRoot := filepath.Join(m.dataDir, "runtimes", req.RuntimeID)
	versionDir := filepath.Join(runtimeRoot, req.Version)
	targetDir := filepath.Join(versionDir, req.ArtifactSHA256)

	if err := os.MkdirAll(versionDir, 0o700); err != nil {
		return nil, fmt.Errorf("catalog: create runtime version dir: %w", err)
	}

	// Stage extraction into a fresh temp directory inside versionDir.
	stageDir, err := os.MkdirTemp(versionDir, ".stage-*")
	if err != nil {
		return nil, fmt.Errorf("catalog: create staging dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(stageDir) }()
	if err := os.Chmod(stageDir, 0o700); err != nil {
		return nil, err
	}

	if req.Format == "tar.gz" {
		if _, err := ExtractManagedRuntimeArchive(raw, stageDir); err != nil {
			return nil, err
		}
	} else {
		entryDest := filepath.Join(stageDir, filepath.FromSlash(entryRel))
		if err := os.MkdirAll(filepath.Dir(entryDest), 0o700); err != nil {
			return nil, err
		}
		if err := atomicWriteFile(entryDest, raw, 0o700); err != nil {
			return nil, err
		}
	}

	stagedEntry := filepath.Join(stageDir, filepath.FromSlash(entryRel))
	if err := verifyNativeExecutableEntry(stagedEntry, entryRel); err != nil {
		return nil, err
	}

	stagedFingerprint, err := ComputeDirectoryFingerprint(stageDir, true)
	if err != nil {
		return nil, err
	}

	// Write transactional activation journal (capturing previous & next states) before atomic swap (P1-09).
	prevActive, _ := m.ActiveRuntime(req.RuntimeID)
	genID := req.GenerationID
	if genID == "" {
		genID = req.RuntimeID + "-" + req.Version + "-" + req.ArtifactSHA256[:12]
	}
	nextState := &ManagedRuntimeState{
		SchemaVersion:     1,
		GenerationID:      genID,
		Certificate:       req.Certificate,
		RuntimeID:         req.RuntimeID,
		Version:           req.Version,
		Platform:          req.Platform,
		ArtifactSHA256:    req.ArtifactSHA256,
		Directory:         filepath.ToSlash(filepath.Join(req.RuntimeID, req.Version, req.ArtifactSHA256)),
		EntryRelativePath: entryRel,
		EntryPath:         filepath.Join(targetDir, filepath.FromSlash(entryRel)),
		Fingerprint:       stagedFingerprint,
		ActivatedAt:       time.Now().UTC().Format(time.RFC3339),
	}

	journalPath := filepath.Join(runtimeRoot, "activation-journal.json")
	journalBytes, _ := json.Marshal(ActivationJournal{
		RuntimeID:      req.RuntimeID,
		Version:        req.Version,
		ArtifactSHA256: req.ArtifactSHA256,
		TargetDir:      targetDir,
		StageDir:       stageDir,
		Previous:       prevActive,
		Next:           nextState,
		StartedAt:      time.Now().UTC().Format(time.RFC3339),
	})
	if err := atomicWriteFile(journalPath, journalBytes, 0o600); err != nil {
		return nil, err
	}

	// P1-12: If content-addressed targetDir already exists, revalidate its containment & fingerprint!
	if _, statErr := os.Stat(targetDir); statErr == nil {
		existingFP, fpErr := ComputeDirectoryFingerprint(targetDir, true)
		if fpErr != nil || existingFP != stagedFingerprint {
			// Existing target was tampered or incomplete: replace atomically via backup swap.
			oldTmp := targetDir + ".corrupt-" + strconv.FormatInt(time.Now().UnixNano(), 10)
			if err := os.Rename(targetDir, oldTmp); err != nil {
				return nil, fmt.Errorf("catalog: quarantine tampered runtime dir: %w", err)
			}
			if err := os.Rename(stageDir, targetDir); err != nil {
				_ = os.Rename(oldTmp, targetDir)
				return nil, fmt.Errorf("catalog: swap repaired runtime dir: %w", err)
			}
			_ = os.RemoveAll(oldTmp)
		}
	} else {
		if err := os.Rename(stageDir, targetDir); err != nil {
			return nil, fmt.Errorf("catalog: atomic swap runtime dir: %w", err)
		}
		_ = syncDir(versionDir)
	}

	state := nextState
	stateBytes, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := atomicWriteFile(filepath.Join(runtimeRoot, "active.json"), stateBytes, 0o600); err != nil {
		return nil, err
	}
	_ = os.Remove(journalPath)
	_ = syncDir(runtimeRoot)

	return state, nil
}

// ActiveRuntime loads and verifies integrity of <dataDir>/runtimes/<runtimeId>/active.json,
// enforcing validated SemVer/platform and MANDATORY directory fingerprint verification (P1-09, P1-12).
func (m *Manager) ActiveRuntime(runtimeID string) (*ManagedRuntimeState, error) {
	if !runtimeIDPattern.MatchString(runtimeID) {
		return nil, fmt.Errorf("%w: invalid runtimeId", ErrInvalidManifest)
	}
	runtimeRoot := filepath.Join(m.dataDir, "runtimes", runtimeID)
	p := filepath.Join(runtimeRoot, "active.json")
	raw, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	var st ManagedRuntimeState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, err
	}
	if st.SchemaVersion != 1 || st.RuntimeID != runtimeID ||
		!semverPattern.MatchString(st.Version) ||
		st.Platform == "" ||
		!sha256HexPattern.MatchString(st.ArtifactSHA256) ||
		!sha256HexPattern.MatchString(st.Fingerprint) {
		return nil, fmt.Errorf("%w: active.json missing required version, platform, sha256, or fingerprint", ErrInvalidManifest)
	}
	expectedDir := filepath.ToSlash(filepath.Join(runtimeID, st.Version, st.ArtifactSHA256))
	if st.Directory != expectedDir {
		return nil, fmt.Errorf("%w: active.json directory integrity violation", ErrInvalidManifest)
	}
	entryRel, err := ValidateCanonicalRelPath(st.EntryRelativePath)
	if err != nil {
		return nil, err
	}
	targetDir := filepath.Join(m.dataDir, "runtimes", filepath.FromSlash(expectedDir))
	expectedEntry := filepath.Join(targetDir, filepath.FromSlash(entryRel))
	if st.EntryPath != expectedEntry {
		return nil, fmt.Errorf("%w: active.json entryPath mismatch", ErrPathTraversal)
	}
	if err := verifyNativeExecutableEntry(expectedEntry, entryRel); err != nil {
		return nil, err
	}
	if st.ActivatedAt != "" && !isValidRFC3339Timestamp(st.ActivatedAt) {
		return nil, fmt.Errorf("%w: active.json invalid activatedAt timestamp %q", ErrInvalidManifest, st.ActivatedAt)
	}
	actualFP, err := ComputeDirectoryFingerprint(targetDir, true)
	if err != nil || actualFP != st.Fingerprint {
		return nil, fmt.Errorf("%w: active runtime fingerprint mismatch", ErrChecksumMismatch)
	}
	return &st, nil
}

func validateJournalGenerationState(runtimeID string, st *ManagedRuntimeState) error {
	if st == nil {
		return nil
	}
	if st.SchemaVersion != 1 || st.RuntimeID != runtimeID ||
		!semverPattern.MatchString(st.Version) ||
		st.Platform == "" ||
		!sha256HexPattern.MatchString(st.ArtifactSHA256) ||
		!sha256HexPattern.MatchString(st.Fingerprint) {
		return fmt.Errorf("%w: journal generation state failed identity validation", ErrInvalidManifest)
	}
	expectedDir := filepath.ToSlash(filepath.Join(runtimeID, st.Version, st.ArtifactSHA256))
	if st.Directory != expectedDir {
		return fmt.Errorf("%w: journal generation directory %q != %q", ErrInvalidManifest, st.Directory, expectedDir)
	}
	return nil
}

// RecoverActivationJournals transactionally reconciles interrupted activations at startup:
// validates previous/next generation identities, propagates pointer write errors, and retains
// the journal file on disk until durable completion succeeds (P1-08, P1-09, P1-12).
func (m *Manager) RecoverActivationJournals() error {
	runtimesDir := filepath.Join(m.dataDir, "runtimes")
	entries, err := os.ReadDir(runtimesDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var errs []error
	for _, e := range entries {
		if !e.IsDir() || e.Name() == "by-plugin" || e.Name() == "generations" {
			continue
		}
		runtimeID := e.Name()
		rtRoot := filepath.Join(runtimesDir, runtimeID)
		jPath := filepath.Join(rtRoot, "activation-journal.json")
		raw, err := os.ReadFile(jPath)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			errs = append(errs, err)
			continue
		}
		var j ActivationJournal
		if err := json.Unmarshal(raw, &j); err != nil {
			errs = append(errs, fmt.Errorf("%w: parse activation journal for %q: %v", ErrInvalidManifest, runtimeID, err))
			continue
		}
		if j.RuntimeID != runtimeID {
			errs = append(errs, fmt.Errorf("%w: activation journal runtimeId %q != dir %q", ErrInvalidManifest, j.RuntimeID, runtimeID))
			continue
		}
		if err := validateJournalGenerationState(runtimeID, j.Next); err != nil {
			errs = append(errs, err)
			continue
		}
		if err := validateJournalGenerationState(runtimeID, j.Previous); err != nil {
			errs = append(errs, err)
			continue
		}

		if j.StageDir != "" && isPathInside(rtRoot, j.StageDir) {
			_ = os.RemoveAll(j.StageDir)
		}
		activePath := filepath.Join(rtRoot, "active.json")
		var targetState *ManagedRuntimeState
		if j.Next != nil && j.TargetDir != "" && isPathInside(rtRoot, j.TargetDir) {
			if fp, fpErr := ComputeDirectoryFingerprint(j.TargetDir, true); fpErr == nil && fp == j.Next.Fingerprint {
				targetState = j.Next
			} else if j.Previous != nil {
				targetState = j.Previous
			}
		} else if j.Previous != nil {
			if _, statErr := os.Stat(activePath); errors.Is(statErr, os.ErrNotExist) {
				targetState = j.Previous
			}
		}

		if targetState != nil {
			b, mErr := json.MarshalIndent(targetState, "", "  ")
			if mErr != nil {
				errs = append(errs, mErr)
				continue // retain journal on disk!
			}
			if wErr := atomicWriteFile(activePath, b, 0o600); wErr != nil {
				errs = append(errs, fmt.Errorf("catalog: journal recovery pointer write for %q failed: %w", runtimeID, wErr))
				continue // P1-08: NEVER remove journal when pointer write fails!
			}
		}
		if rmErr := os.Remove(jPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			errs = append(errs, rmErr)
		}
	}
	return errors.Join(errs...)
}

// ComputeDirectoryFingerprint computes a deterministic SHA-256 fingerprint of a runtime directory
// enforcing Section 1.8 external vs managed file/byte/entry/depth budgets (P1-12).
func ComputeDirectoryFingerprint(dir string, managed bool) (string, error) {
	maxFiles := ExternalFingerprintMaxFiles
	maxBytes := int64(ExternalFingerprintMaxBytes)
	maxEntries := ExternalFingerprintMaxEntries
	maxDepth := ExternalFingerprintMaxDepth
	if managed {
		maxFiles = ManagedFingerprintMaxFiles
		maxBytes = int64(ManagedFingerprintMaxBytes)
		maxEntries = ManagedFingerprintMaxEntries
		maxDepth = ManagedFingerprintMaxDepth
	}

	realRoot, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	var fileCount, entryCount int
	var totalBytes int64
	type item struct {
		rel  string
		sha  string
		size int64
		mode uint32
	}
	var items []item

	err = filepath.WalkDir(realRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if p == realRoot {
			return nil
		}
		entryCount++
		if entryCount > maxEntries {
			return fmt.Errorf("%w: fingerprint entries exceeded %d", ErrArchiveLimit, maxEntries)
		}
		rel, err := filepath.Rel(realRoot, p)
		if err != nil {
			return err
		}
		slashRel := filepath.ToSlash(rel)
		if depth := strings.Count(slashRel, "/") + 1; depth > maxDepth {
			return fmt.Errorf("%w: fingerprint depth exceeded %d", ErrArchiveLimit, maxDepth)
		}
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: symlink forbidden in runtime fingerprint", ErrPathTraversal)
		}
		if d.IsDir() {
			return nil
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%w: non-regular file forbidden in runtime fingerprint", ErrPathTraversal)
		}
		fileCount++
		if fileCount > maxFiles {
			return fmt.Errorf("%w: fingerprint files exceeded %d", ErrArchiveLimit, maxFiles)
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		totalBytes += int64(len(data))
		if totalBytes > maxBytes {
			return fmt.Errorf("%w: fingerprint bytes exceeded %d", ErrArchiveLimit, maxBytes)
		}
		items = append(items, item{
			rel:  slashRel,
			sha:  ComputeSHA256Hex(data),
			size: int64(len(data)),
			mode: uint32(info.Mode().Perm()),
		})
		return nil
	})
	if err != nil {
		return "", err
	}

	slices.SortFunc(items, func(a, b item) int { return strings.Compare(a.rel, b.rel) })
	h := sha256.New()
	for _, it := range items {
		_, _ = fmt.Fprintf(h, "%s\x00%s\x00%d\x00%o\n", it.rel, it.sha, it.size, it.mode)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// RunPluginSelfTest executes `<nodeBin> <entryPath> --self-test` with minimal pluginChildEnvironment
// and 5s timeout per Section 1.8 & P1-12.
func RunPluginSelfTest(ctx context.Context, nodeBin, entryPath string, manifest *ManifestV4) error {
	if manifest == nil {
		return ErrInvalidManifest
	}
	tctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	cmd := exec.CommandContext(tctx, nodeBin, entryPath, "--self-test")
	cmd.Env = proxy.BuildMinimalPluginEnv(os.Environ(), proxy.MinimalPluginEnvOptions{
		PluginID:         manifest.ID,
		ProtocolVersions: []string{"2.2"},
	})
	out, err := proxy.ProbeOutput(cmd)
	if err != nil {
		return fmt.Errorf("catalog: plugin self-test failed: %w", err)
	}
	var res struct {
		SchemaVersion int    `json:"schemaVersion"`
		ID            string `json:"id"`
		PluginVersion string `json:"pluginVersion"`
		OK            bool   `json:"ok"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &res); err != nil {
		return fmt.Errorf("catalog: invalid self-test json: %w", err)
	}
	if !res.OK || res.SchemaVersion != manifest.SchemaVersion || res.ID != manifest.ID || res.PluginVersion != manifest.PluginVersion {
		return fmt.Errorf("%w: self-test output mismatch (schemaVersion=%d id=%q version=%q ok=%v)", ErrInvalidManifest, res.SchemaVersion, res.ID, res.PluginVersion, res.OK)
	}
	return nil
}

// RunBootstrapHandshake spawns a plugin in GIAN_RUNTIME_BOOTSTRAP=1 mode and verifies
// protocol 2.2/2.3, plugin identity, runtime.discover + runtime.probe capabilities, and catalogRevision=="runtime-bootstrap" (P1-05, P1-12).
func RunBootstrapHandshake(ctx context.Context, command string, args []string, pluginID, tempDataDir string) (*proxy.Client, error) {
	client, err := proxy.Spawn(ctx, proxy.SpawnSpec{
		Command: command,
		Args:    args,
		EnvOptions: proxy.ProxyEnvOptions{
			PluginID:         pluginID,
			PluginDataDir:    tempDataDir,
			ProtocolVersions: []string{"2.2", "2.3"},
			RuntimeBootstrap: true,
		},
	})
	if err != nil {
		return nil, err
	}
	initRes, err := client.Initialize(ctx)
	if err != nil {
		_ = client.Close(context.Background())
		return nil, err
	}
	if initRes.Protocol.Name != "gian.proxy" ||
		(initRes.Protocol.Version != "2.2" && initRes.Protocol.Version != "2.3") ||
		initRes.Plugin.ID != pluginID ||
		!client.HasCapability(proxy.CapRuntimeDiscover) || !client.HasCapability(proxy.CapRuntimeProbe) {
		_ = client.Close(context.Background())
		return nil, fmt.Errorf("%w: bootstrap handshake missing valid identity, protocol 2.2/2.3, or runtime.discover/probe", proxy.ErrProtocolViolation)
	}
	cat, err := client.CatalogList(ctx)
	if err != nil || cat.CatalogRevision != "runtime-bootstrap" {
		_ = client.Close(context.Background())
		return nil, fmt.Errorf("%w: bootstrap catalogRevision must be 'runtime-bootstrap'", proxy.ErrProtocolViolation)
	}
	return client, nil
}

// ---- Proxy Runtime & Quota Orchestration ----

func (m *Manager) DiscoverRuntime(ctx context.Context, client *proxy.Client) (proxy.RuntimeDiscoverResult, error) {
	res, err := client.RuntimeDiscover(ctx)
	if err != nil {
		return proxy.RuntimeDiscoverResult{}, err
	}
	if len(res.Candidates) > MaxRuntimeCandidates {
		return proxy.RuntimeDiscoverResult{}, fmt.Errorf("%w: runtime.discover exceeded %d candidates", proxy.ErrProtocolViolation, MaxRuntimeCandidates)
	}
	seenPaths := map[string]bool{}
	for _, c := range res.Candidates {
		if !filepath.IsAbs(c.Path) || seenPaths[c.Path] {
			return proxy.RuntimeDiscoverResult{}, fmt.Errorf("%w: invalid or duplicate candidate path %q", proxy.ErrProtocolViolation, c.Path)
		}
		seenPaths[c.Path] = true
	}
	if len(res.SetupActions) > MaxRuntimeSetupActions {
		return proxy.RuntimeDiscoverResult{}, fmt.Errorf("%w: runtime.discover exceeded %d setupActions", proxy.ErrProtocolViolation, MaxRuntimeSetupActions)
	}
	seenActions := map[string]bool{}
	for _, a := range res.SetupActions {
		if a.ID == "" || seenActions[a.ID] {
			return proxy.RuntimeDiscoverResult{}, fmt.Errorf("%w: invalid or duplicate setupAction %q", proxy.ErrProtocolViolation, a.ID)
		}
		seenActions[a.ID] = true
		if a.Kind == "open_url" {
			u, err := url.Parse(a.URL)
			if err != nil || u.Scheme != "https" || u.Host == "" {
				return proxy.RuntimeDiscoverResult{}, fmt.Errorf("%w: setupAction open_url must be public HTTPS", proxy.ErrProtocolViolation)
			}
		}
	}
	return res, nil
}

func (m *Manager) ProbeRuntime(ctx context.Context, client *proxy.Client, targetPath string) (proxy.RuntimeProbeResult, error) {
	if !proxy.IsCanonicalAbsolutePath(targetPath) {
		return proxy.RuntimeProbeResult{}, fmt.Errorf("%w: runtime.probe path must be canonical absolute", proxy.ErrProtocolViolation)
	}
	res, err := client.RuntimeProbe(ctx, targetPath)
	if err != nil {
		return proxy.RuntimeProbeResult{}, err
	}
	if len(res.ContentRoots) < 1 || len(res.ContentRoots) > 32 {
		return proxy.RuntimeProbeResult{}, fmt.Errorf("%w: runtime.probe contentRoots must have 1..32 entries", proxy.ErrProtocolViolation)
	}
	return res, nil
}

// validateRuntimeInstallPlan strictly validates all echoed runtime.install.plan fields against the
// certified distribution parameters matching packages/host/src/runtime/installer.ts:272-330 (P1-05).
func validateRuntimeInstallPlan(params proxy.RuntimeInstallPlanParams, res proxy.RuntimeInstallPlanResult) error {
	if res.InstallerVersion != 1 || res.InstallerVersion != params.InstallerVersion ||
		res.RuntimeID != params.RuntimeID ||
		res.Version != params.Version ||
		res.ArtifactSHA256 != params.ArtifactSHA256 {
		return fmt.Errorf("%w: runtime.install.plan echoed mismatched identity or installerVersion", proxy.ErrProtocolViolation)
	}
	if res.Operation.Kind != params.Distribution.Kind {
		return fmt.Errorf("%w: runtime.install.plan operation kind mismatch", proxy.ErrProtocolViolation)
	}
	if res.Operation.Kind == "managed" {
		expectedDir := fmt.Sprintf("%s/%s/%s", params.RuntimeID, params.Version, params.ArtifactSHA256)
		if _, err := ValidateCanonicalRelPath(res.Operation.Directory); err != nil || res.Operation.Directory != expectedDir {
			return fmt.Errorf("%w: unexpected managed directory %q", proxy.ErrProtocolViolation, res.Operation.Directory)
		}
		// P1-05 (Round 5): Require exact non-empty format AND entryRelativePath echoes!
		if params.Distribution.Format == "" || res.Operation.Format != params.Distribution.Format {
			return fmt.Errorf("%w: runtime.install.plan format mismatch (want %q, got %q)", proxy.ErrProtocolViolation, params.Distribution.Format, res.Operation.Format)
		}
		if params.Distribution.EntryRelativePath == "" || res.Operation.EntryRelativePath != params.Distribution.EntryRelativePath {
			return fmt.Errorf("%w: runtime.install.plan entryRelativePath mismatch (want %q, got %q)", proxy.ErrProtocolViolation, params.Distribution.EntryRelativePath, res.Operation.EntryRelativePath)
		}
		if _, err := ValidateCanonicalRelPath(res.Operation.EntryRelativePath); err != nil {
			return fmt.Errorf("%w: invalid entryRelativePath %q: %v", proxy.ErrProtocolViolation, res.Operation.EntryRelativePath, err)
		}
		if res.Operation.EntryPath != "" {
			expectedJoined := filepath.ToSlash(filepath.Join(expectedDir, res.Operation.EntryRelativePath))
			if res.Operation.EntryPath != res.Operation.EntryRelativePath && res.Operation.EntryPath != expectedJoined {
				return fmt.Errorf("%w: runtime.install.plan entryPath mismatch (%q)", proxy.ErrProtocolViolation, res.Operation.EntryPath)
			}
		}
		if len(res.Operation.Candidates) > 8 {
			return fmt.Errorf("%w: too many install plan candidates", proxy.ErrProtocolViolation)
		}
		for _, cand := range res.Operation.Candidates {
			if _, err := ValidateCanonicalRelPath(cand); err != nil {
				return err
			}
		}
	} else if res.Operation.Kind == "external-app" {
		if !proxy.IsCanonicalAbsolutePath(res.Operation.EntryPath) || res.Operation.EntryPath != params.Distribution.EntryPath {
			return fmt.Errorf("%w: external-app entryPath must be canonical absolute and match certified entryPath", proxy.ErrProtocolViolation)
		}
	} else {
		return fmt.Errorf("%w: unsupported runtime.install.plan operation kind %q", proxy.ErrProtocolViolation, res.Operation.Kind)
	}
	return nil
}

func (m *Manager) PlanRuntimeInstall(ctx context.Context, client *proxy.Client, params proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
	if params.InstallerVersion == 0 {
		params.InstallerVersion = 1
	}
	res, err := client.RuntimeInstallPlan(ctx, params)
	if err != nil {
		return proxy.RuntimeInstallPlanResult{}, err
	}
	if err := validateRuntimeInstallPlan(params, res); err != nil {
		return proxy.RuntimeInstallPlanResult{}, err
	}
	return res, nil
}

// ReadAccountQuota sends the stable Host-lifetime identityNonce per P1-19.
func (m *Manager) ReadAccountQuota(ctx context.Context, client *proxy.Client, model, provider *string) (proxy.AccountQuotaReadResult, error) {
	res, err := client.AccountQuotaRead(ctx, proxy.AccountQuotaReadParams{
		Model:         model,
		Provider:      provider,
		IdentityNonce: m.quotaIdentityNonce,
	})
	if err != nil {
		return proxy.AccountQuotaReadResult{}, err
	}
	if len(res.Windows) > MaxQuotaWindows || len(res.Balances) > MaxQuotaBalances {
		return proxy.AccountQuotaReadResult{}, fmt.Errorf("%w: quota windows/balances exceeded cap", proxy.ErrProtocolViolation)
	}
	return res, nil
}

func readContainedGenerationFiles(genDir string) (map[string][]byte, error) {
	if err := verifyContainmentWalk(genDir); err != nil {
		return nil, err
	}
	out := map[string][]byte{}
	err := filepath.WalkDir(genDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		rel, err := filepath.Rel(genDir, p)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		out[filepath.ToSlash(rel)] = data
		return nil
	})
	return out, err
}

func sameByteMaps(a, b map[string][]byte) bool {
	if len(a) != len(b) {
		return false
	}
	for k, va := range a {
		vb, ok := b[k]
		if !ok || !bytes.Equal(va, vb) {
			return false
		}
	}
	return true
}

func atomicWriteFile(dest string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(dest)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if err := tmp.Chmod(perm); err != nil {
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
	if err := os.Rename(tmpName, dest); err != nil {
		return err
	}
	cleanup = false
	_ = syncDir(dir)
	return nil
}

func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
