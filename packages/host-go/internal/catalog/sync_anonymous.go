package catalog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

const (
	defaultGitHubAPIBaseURL      = "https://api.github.com"
	defaultGitHubDownloadBaseURL = "https://github.com"
	anonymousCatalogPageSize     = 5
	anonymousCatalogMaxPages     = 10
	anonymousCatalogMaxMetaBytes = 512 * 1024
	anonymousCatalogAPIVersion   = "2022-11-28"
	anonymousCatalogUserAgent    = "Gian"
)

// ErrNetworkUnavailable indicates an upstream network, DNS, timeout, or gateway failure
// while synchronizing the proxy catalog or downloading an artifact.
var ErrNetworkUnavailable = errors.New("catalog: upstream network unavailable")

// SyncError captures the most recent catalog synchronization failure while preserving
// any last-known-good verified catalog cache on disk.
type SyncError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	At      string `json:"at"`
}

// InstallProgress reports stage-level progress during proxy plugin download and install.
type InstallProgress struct {
	PluginID        string `json:"pluginId"`
	Version         string `json:"version,omitempty"`
	Stage           string `json:"stage"` // "downloading" | "verifying" | "extracting" | "testing" | "activating" | "ready" | "error"
	BytesDownloaded int64  `json:"bytesDownloaded,omitempty"`
	TotalBytes      int64  `json:"totalBytes,omitempty"`
	Message         string `json:"message,omitempty"`
	Error           string `json:"error,omitempty"`
}

// InstallProgressCallback receives lifecycle stage transitions during plugin installation.
type InstallProgressCallback func(InstallProgress)

// LastSyncError returns a copy of the most recent catalog sync error, or nil if the
// last sync succeeded (or no sync has failed).
func (m *Manager) LastSyncError() *SyncError {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.lastSyncErr == nil {
		return nil
	}
	cp := *m.lastSyncErr
	return &cp
}

func (m *Manager) setLastSyncError(err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err == nil {
		m.lastSyncErr = nil
		return
	}
	m.lastSyncErr = &SyncError{
		Code:    classifySyncErrorCode(err),
		Message: err.Error(),
		At:      time.Now().UTC().Format(time.RFC3339),
	}
}

func classifySyncErrorCode(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrUpstreamRateLimited):
		return "UPSTREAM_RATE_LIMITED"
	case errors.Is(err, ErrInvalidSignature), errors.Is(err, ErrUnknownKeyID),
		errors.Is(err, ErrSequenceRollback), errors.Is(err, ErrSequenceConflict),
		errors.Is(err, ErrChecksumMismatch), errors.Is(err, ErrInvalidCatalogBundle):
		return "CATALOG_VERIFICATION_FAILED"
	case errors.Is(err, ErrNetworkUnavailable), errors.Is(err, context.DeadlineExceeded):
		return "NETWORK_UNAVAILABLE"
	default:
		return "CATALOG_SYNC_FAILED"
	}
}

// EncodeGitHubCatalogAssetName mirrors packages/host/src/catalog/anonymous-client.ts
// by encoding nested relative catalog paths using "__" for GitHub Release asset names.
func EncodeGitHubCatalogAssetName(relPath string) string {
	return strings.ReplaceAll(relPath, "/", "__")
}

// DecodeGitHubCatalogAssetName reverses EncodeGitHubCatalogAssetName.
func DecodeGitHubCatalogAssetName(assetName string) string {
	return strings.ReplaceAll(assetName, "__", "/")
}

// SyncCatalog synchronizes the official Ed25519-signed proxy catalog from RichToyo/Gian-Proxies.
// When the Desktop GitHub Release Metadata UDS broker is available, it uses the broker;
// otherwise, when AllowAnonymousSync is enabled, it falls back to direct bounded HTTPS fetches
// against GitHub Releases while preserving the exact same Ed25519 + SHA-256 verification chain.
func (m *Manager) SyncCatalog(ctx context.Context) (*CatalogIndexV1, error) {
	// Share one budget across startup and manual sync, below the HTTP
	// server's 90s write deadline. Reserve time for direct HTTPS recovery.
	ctx, cancel := context.WithTimeout(ctx, 80*time.Second)
	defer cancel()
	if m.githubBroker != nil && m.githubBroker.Available() {
		brokerCtx, stop := context.WithTimeout(ctx, 55*time.Second)
		idx, err := m.SyncFromGitHubBroker(brokerCtx)
		stop()
		if !m.allowAnonymousSync || ctx.Err() != nil || !errors.Is(err, ErrNetworkUnavailable) {
			m.setLastSyncError(err)
			return idx, err
		}
	}
	if !m.allowAnonymousSync {
		return nil, desktop.ErrBrokerUnavailable
	}
	idx, err := m.SyncFromAnonymousGitHub(ctx)
	m.setLastSyncError(err)
	return idx, err
}

// SyncFromAnonymousGitHub fetches the latest Ed25519-signed catalog-v1 release directly
// over HTTPS without requiring Desktop's GitHub broker or a GitHub OAuth sign-in.
func (m *Manager) SyncFromAnonymousGitHub(ctx context.Context) (*CatalogIndexV1, error) {
	apiBase := strings.TrimRight(m.anonymousAPIBaseURL, "/")
	if apiBase == "" {
		apiBase = defaultGitHubAPIBaseURL
	}
	dlBase := strings.TrimRight(m.anonymousDownloadBaseURL, "/")
	if dlBase == "" {
		dlBase = defaultGitHubDownloadBaseURL
	}
	customTestEndpoints := apiBase != defaultGitHubAPIBaseURL || dlBase != defaultGitHubDownloadBaseURL

	httpClient := m.anonymousHTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 20 * time.Second}
	}
	metaClient := *httpClient
	metaClient.CheckRedirect = func(*http.Request, []*http.Request) error {
		return fmt.Errorf("%w: redirects forbidden on catalog metadata API", ErrUntrustedURL)
	}
	dlClient := *httpClient
	dlClient.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return fmt.Errorf("%w: too many redirects", ErrUntrustedURL)
		}
		if !customTestEndpoints {
			if err := ValidateRedirectURL(req.URL.String(), false); err != nil {
				return err
			}
		}
		return nil
	}

	m.mu.RLock()
	curETag := m.etag
	curIdx := m.current
	m.mu.RUnlock()

	type ghReleaseAsset struct {
		Name string `json:"name"`
		Size int64  `json:"size"`
	}
	type ghRelease struct {
		TagName    string           `json:"tag_name"`
		Draft      bool             `json:"draft"`
		Prerelease bool             `json:"prerelease"`
		Assets     []ghReleaseAsset `json:"assets"`
	}

	var (
		selectedTag    string
		selectedSeq    int
		selectedAssets []ghReleaseAsset
		firstPageETag  string
	)

	for page := 1; page <= anonymousCatalogMaxPages; page++ {
		relURL := fmt.Sprintf("%s/repos/%s/releases?per_page=%d&page=%d",
			apiBase, OfficialCatalogRepository, anonymousCatalogPageSize, page)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, relURL, nil)
		if err != nil {
			return nil, fmt.Errorf("%w: build catalog release request: %v", ErrNetworkUnavailable, err)
		}
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("User-Agent", anonymousCatalogUserAgent)
		req.Header.Set("X-GitHub-Api-Version", anonymousCatalogAPIVersion)
		if page == 1 && curETag != "" {
			req.Header.Set("If-None-Match", curETag)
		}

		resp, err := metaClient.Do(req)
		if err != nil {
			return nil, fmt.Errorf("%w: fetch catalog releases: %v", ErrNetworkUnavailable, err)
		}
		etag := strings.TrimSpace(resp.Header.Get("ETag"))
		if page == 1 {
			firstPageETag = etag
		}
		if resp.StatusCode == http.StatusNotModified && page == 1 {
			_ = resp.Body.Close()
			if curIdx != nil {
				return curIdx, nil
			}
			// ETag matched without an in-memory index; retry without ETag.
			curETag = ""
			page = 0
			continue
		}
		rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, anonymousCatalogMaxMetaBytes+1))
		_ = resp.Body.Close()
		if readErr != nil {
			return nil, fmt.Errorf("%w: read catalog release list: %v", ErrNetworkUnavailable, readErr)
		}
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusForbidden {
			return nil, fmt.Errorf("%w: GitHub API returned HTTP %d", ErrUpstreamRateLimited, resp.StatusCode)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, fmt.Errorf("%w: GitHub catalog lookup returned HTTP %d", ErrNetworkUnavailable, resp.StatusCode)
		}
		if int64(len(rawBody)) > anonymousCatalogMaxMetaBytes {
			return nil, fmt.Errorf("%w: catalog release metadata exceeded %d bytes", ErrInvalidCatalogBundle, anonymousCatalogMaxMetaBytes)
		}

		var releases []ghRelease
		if err := json.Unmarshal(rawBody, &releases); err != nil {
			return nil, fmt.Errorf("%w: decode catalog release list: %v", ErrInvalidCatalogBundle, err)
		}
		if len(releases) > anonymousCatalogPageSize {
			return nil, fmt.Errorf("%w: catalog release page exceeded bound", ErrInvalidCatalogBundle)
		}

		type taggedRelease struct {
			rel ghRelease
			seq int
		}
		var tagged []taggedRelease
		for _, r := range releases {
			if r.Draft || r.Prerelease || len(r.TagName) > 64 {
				continue
			}
			seq, err := ParseCatalogTag(r.TagName)
			if err != nil {
				continue
			}
			tagged = append(tagged, taggedRelease{rel: r, seq: seq})
		}
		if len(tagged) > 0 {
			sort.Slice(tagged, func(i, j int) bool { return tagged[i].seq > tagged[j].seq })
			best := tagged[0]
			selectedTag = best.rel.TagName
			selectedSeq = best.seq
			selectedAssets = best.rel.Assets
			break
		}
		if len(releases) < anonymousCatalogPageSize {
			break
		}
	}

	if selectedTag == "" {
		return nil, fmt.Errorf("%w: no signed catalog-v1 release found in %s", ErrInvalidCatalogBundle, OfficialCatalogRepository)
	}
	if len(selectedAssets) == 0 || len(selectedAssets) > MaxCatalogFiles {
		return nil, fmt.Errorf("%w: invalid catalog release asset count %d", ErrInvalidCatalogBundle, len(selectedAssets))
	}

	downloadAsset := func(relPath string, maxBytes int64) ([]byte, error) {
		canon, err := ValidateCanonicalRelPath(relPath)
		if err != nil {
			return nil, err
		}
		encodedName := url.PathEscape(EncodeGitHubCatalogAssetName(canon))
		assetURL := fmt.Sprintf("%s/%s/releases/download/%s/%s",
			dlBase, OfficialCatalogRepository, url.PathEscape(selectedTag), encodedName)
		if !customTestEndpoints {
			if err := ValidateDownloadURL(assetURL, false); err != nil {
				return nil, err
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, assetURL, nil)
		if err != nil {
			return nil, fmt.Errorf("%w: build catalog asset request: %v", ErrNetworkUnavailable, err)
		}
		req.Header.Set("Accept", "application/octet-stream")
		req.Header.Set("User-Agent", anonymousCatalogUserAgent)

		resp, err := dlClient.Do(req)
		if err != nil {
			return nil, fmt.Errorf("%w: download catalog asset %q: %v", ErrNetworkUnavailable, canon, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusForbidden {
			return nil, fmt.Errorf("%w: catalog asset %q returned HTTP %d", ErrUpstreamRateLimited, canon, resp.StatusCode)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, fmt.Errorf("%w: catalog asset %q returned HTTP %d", ErrNetworkUnavailable, canon, resp.StatusCode)
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
		if err != nil {
			return nil, fmt.Errorf("%w: read catalog asset %q: %v", ErrNetworkUnavailable, canon, err)
		}
		if len(raw) == 0 || int64(len(raw)) > maxBytes {
			return nil, fmt.Errorf("%w: catalog asset %q size out of bounds", ErrArchiveLimit, canon)
		}
		return raw, nil
	}

	sigBytes, err := downloadAsset(CatalogSignatureAssetName, MaxCatalogBundleBytes)
	if err != nil {
		return nil, err
	}
	assetsBytes, err := downloadAsset(OfficialSignedAssetName, MaxCatalogBundleBytes)
	if err != nil {
		return nil, err
	}
	if _, err := m.verifier.VerifyAssetsSignature(sigBytes, assetsBytes); err != nil {
		return nil, err
	}
	var manifest CatalogAssetManifestV1
	if err := json.Unmarshal(assetsBytes, &manifest); err != nil {
		return nil, fmt.Errorf("%w: parse catalog assets manifest: %v", ErrInvalidCatalogBundle, err)
	}
	files := make(map[string][]byte, len(manifest.Files))
	for _, f := range manifest.Files {
		limit := f.Size
		if limit < 1 || limit > MaxCatalogBundleBytes {
			limit = MaxCatalogBundleBytes
		}
		raw, err := downloadAsset(f.Path, limit)
		if err != nil {
			return nil, err
		}
		files[f.Path] = raw
	}
	if rawIdx, ok := files[CatalogIndexAssetName]; ok {
		var seqPeek struct {
			Sequence int `json:"sequence"`
		}
		if json.Unmarshal(rawIdx, &seqPeek) != nil || seqPeek.Sequence != selectedSeq {
			return nil, fmt.Errorf("%w: catalog-v1.json sequence %d != release sequence %d", ErrInvalidCatalogBundle, seqPeek.Sequence, selectedSeq)
		}
	}
	return m.VerifyAndApplyCatalogWithETag(sigBytes, assetsBytes, files, firstPageETag)
}

// ReadCatalogAsset reads a verified asset (e.g. documentation Markdown or logo PNG/WebP)
// from the currently active verified catalog generation on disk.
func (m *Manager) ReadCatalogAsset(relPath string) ([]byte, error) {
	if m.dataDir == "" {
		return nil, os.ErrNotExist
	}
	canon, err := ValidateCanonicalRelPath(relPath)
	if err != nil {
		return nil, err
	}
	idx := m.CurrentIndex()
	if idx == nil || idx.Sequence < 1 {
		return nil, os.ErrNotExist
	}
	genDir := filepath.Join(m.dataDir, "catalog", "generations", strconv.Itoa(idx.Sequence))
	root, err := os.OpenRoot(genDir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return root.ReadFile(canon)
}

// UninstallPluginWithRemoved removes the active plugin pointer and installed plugin files
// under <dataDir>/plugins/<pluginId>, reporting whether anything was removed.
func (m *Manager) UninstallPluginWithRemoved(ctx context.Context, pluginID string) (bool, error) {
	if !proxy.ValidatePluginID(pluginID) {
		return false, fmt.Errorf("%w: invalid pluginId", ErrInvalidManifest)
	}
	unlock := m.lockProvider(pluginID)
	defer unlock()

	pluginRoot := filepath.Join(m.dataDir, "plugins", pluginID)
	_, statErr := os.Stat(pluginRoot)
	existed := statErr == nil
	if err := os.RemoveAll(pluginRoot); err != nil {
		return false, err
	}
	return existed, nil
}

// UninstallManagedRuntime removes the active managed runtime pointer and generation records
// bound to pluginID, reporting whether any runtime generation was removed.
func (m *Manager) UninstallManagedRuntime(ctx context.Context, pluginID string) (bool, error) {
	if !proxy.ValidatePluginID(pluginID) {
		return false, fmt.Errorf("%w: invalid pluginId", ErrInvalidManifest)
	}
	unlock := m.lockProvider(pluginID)
	defer unlock()

	if m.dataDir == "" {
		return false, nil
	}
	byPluginPath := filepath.Join(m.dataDir, "runtimes", "by-plugin", pluginID+".json")
	genDir := filepath.Join(m.dataDir, "runtimes", "generations", pluginID)

	removed := false
	if _, err := os.Stat(byPluginPath); err == nil {
		removed = true
	}
	if _, err := os.Stat(genDir); err == nil {
		removed = true
	}
	if err := os.Remove(byPluginPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	if err := os.RemoveAll(genDir); err != nil {
		return false, err
	}
	return removed, nil
}
