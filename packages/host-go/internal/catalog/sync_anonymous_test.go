package catalog

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
)

func TestCatalogBrokerRecovery(t *testing.T) {
	if !errors.Is(classifyGitHubBrokerError(context.DeadlineExceeded), ErrNetworkUnavailable) {
		t.Fatal("broker deadlines should permit recovery")
	}
	for _, status := range []int{403, 429, 502, 504} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var attempts, direct atomic.Int32
			// Keep the socket below the macOS sockaddr_un path limit.
			dir, err := os.MkdirTemp("", "gh-")
			if err != nil {
				t.Fatal(err)
			}
			defer os.RemoveAll(dir)
			path := filepath.Join(dir, "gh.sock")
			listener, err := net.Listen("unix", path)
			if err != nil {
				t.Fatal(err)
			}
			broker := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempts.Add(1)
				w.WriteHeader(status)
			}))
			_ = broker.Listener.Close()
			broker.Listener = listener
			broker.Start()
			defer broker.Close()
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				direct.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			defer api.Close()
			m := NewManager(ManagerOptions{
				DataDir: t.TempDir(), GitHubBroker: desktop.NewGitHubBrokerClient(path),
				AllowAnonymousSync: true, AnonymousAPIBaseURL: api.URL, AnonymousDownloadBaseURL: api.URL,
			})
			_, err = m.SyncCatalog(context.Background())
			if status == 403 {
				if attempts.Load() != 1 || direct.Load() != 0 || !errors.Is(err, ErrUpstreamForbidden) || !strings.Contains(err.Error(), "403") {
					t.Fatalf("ordinary 403 must remain forbidden: %v", err)
				}
			} else if status == 429 {
				if attempts.Load() != 1 || direct.Load() != 0 || !errors.Is(err, ErrUpstreamRateLimited) {
					t.Fatalf("rate limit must stop sync: %v", err)
				}
			} else if attempts.Load() != 2 || direct.Load() != 1 || !errors.Is(err, ErrNetworkUnavailable) {
				t.Fatalf("expected one retry then direct recovery: %v", err)
			} else if !strings.Contains(m.LastSyncError().Message, fmt.Sprintf("status=%d", status)) || !strings.Contains(err.Error(), "503") {
				t.Fatalf("lost broker or anonymous failure: %v", err)
			}
		})
	}
}

func buildTestGoProxyTarGz(t *testing.T, pluginID, version, entryName string) ([]byte, []byte) {
	t.Helper()
	logoBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00, 0x01}
	logoSHA := ComputeSHA256Hex(logoBytes)
	manifestBytes, err := json.Marshal(map[string]any{
		"schemaVersion": 4,
		"id":            pluginID,
		"displayName":   "Claude Code",
		"pluginVersion": version,
		"entry":         entryName,
		"protocol":      map[string]any{"name": "gian.proxy", "range": ">=2.2 <3.0"},
		"process":       map[string]any{"scope": "session"},
		"runtime":       map[string]any{"kind": "none"},
		"branding": map[string]any{
			"logo": map[string]any{
				"light": map[string]any{
					"path":      "assets/logo-light.png",
					"mediaType": "image/png",
					"sha256":    logoSHA,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	for _, f := range []struct {
		name string
		body []byte
		mode int64
	}{
		{name: entryName, body: []byte("#!/bin/sh\necho ok\n"), mode: 0o755},
		{name: "assets/logo-light.png", body: logoBytes, mode: 0o644},
		{name: "manifest.json", body: manifestBytes, mode: 0o644},
	} {
		if err := tw.WriteHeader(&tar.Header{
			Name:     f.name,
			Mode:     f.mode,
			Size:     int64(len(f.body)),
			Typeflag: tar.TypeReg,
			Format:   tar.FormatUSTAR,
		}); err != nil {
			t.Fatalf("write tar header: %v", err)
		}
		if _, err := tw.Write(f.body); err != nil {
			t.Fatalf("write tar body: %v", err)
		}
	}
	_ = tw.Close()
	_ = gzw.Close()
	return buf.Bytes(), manifestBytes
}

func TestAnonymousCatalogSync_VerifyETagOfflineAndAssetRead(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}

	plat := CurrentPlatform()
	tarBytes, mfBytes := buildTestGoProxyTarGz(t, "claude", "0.8.2", "cc-proxy")
	tarSHA := ComputeSHA256Hex(tarBytes)
	mfSHA := ComputeSHA256Hex(mfBytes)
	overviewMD := []byte("# Claude Code\n\nDownloadable Go proxy.\n")
	logoPNG := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x02}

	idxBytes, err := json.Marshal(CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      OfficialSourceID,
		Sequence:      95,
		IssuedAt:      "2026-12-21T00:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID:    "claude",
			DisplayName: "Claude Code",
			Tagline:     "Anthropic Claude Code sessions in Gian.",
			Docs:        map[string]string{"overview": "docs/claude/overview.md"},
			Logos:       map[string]string{"light": "assets/claude/logo-light.png"},
			Stable: CatalogChannelEntry{
				PluginVersion: "0.8.2",
				ProtocolRange: ">=2.2 <3.0",
				ProcessScope:  "session",
				Runtime:       &RuntimeRequirement{Kind: "none"},
				Manifest: &DownloadAsset{
					URL:    "https://github.com/RichToyo/Gian-Proxies/releases/download/proxy-claude-v0.8.2/gian-proxy-claude-0.8.2-darwin-arm64.tar.gz.manifest.json",
					SHA256: mfSHA,
					Size:   int64(len(mfBytes)),
				},
				Artifacts: map[PlatformID]DownloadAsset{
					plat: {
						URL:    "https://github.com/RichToyo/Gian-Proxies/releases/download/proxy-claude-v0.8.2/gian-proxy-claude-0.8.2-darwin-arm64.tar.gz",
						SHA256: tarSHA,
						Size:   int64(len(tarBytes)),
					},
				},
			},
		}},
	})
	if err != nil {
		t.Fatalf("marshal catalog index: %v", err)
	}

	files := map[string][]byte{
		CatalogIndexAssetName:          idxBytes,
		"docs/claude/overview.md":      overviewMD,
		"assets/claude/logo-light.png": logoPNG,
	}
	manifestFiles := []CatalogAssetEntry{
		{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxBytes), Size: int64(len(idxBytes))},
		{Path: "docs/claude/overview.md", SHA256: ComputeSHA256Hex(overviewMD), Size: int64(len(overviewMD))},
		{Path: "assets/claude/logo-light.png", SHA256: ComputeSHA256Hex(logoPNG), Size: int64(len(logoPNG))},
	}
	assetsBytes, err := json.Marshal(CatalogAssetManifestV1{SchemaVersion: 1, Files: manifestFiles})
	if err != nil {
		t.Fatalf("marshal assets manifest: %v", err)
	}
	sigBytes, err := json.Marshal(CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         OfficialKeyID,
		SignedAsset:   OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, assetsBytes)),
	})
	if err != nil {
		t.Fatalf("marshal signature: %v", err)
	}

	encodedAssets := map[string][]byte{
		CatalogSignatureAssetName:                                    sigBytes,
		OfficialSignedAssetName:                                      assetsBytes,
		EncodeGitHubCatalogAssetName(CatalogIndexAssetName):          idxBytes,
		EncodeGitHubCatalogAssetName("docs/claude/overview.md"):      overviewMD,
		EncodeGitHubCatalogAssetName("assets/claude/logo-light.png"): logoPNG,
	}

	var downloads atomic.Int32
	var apiCalls, probes atomic.Int32
	var mode atomic.Int32 // 0=ok, 1=rate-limit, 2=offline-503
	const testETag = `"catalog-95-etag"`

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode.Load() {
		case 1:
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"message":"rate limit"}`))
			return
		case 2:
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/"+OfficialCatalogRepository+"/releases/latest/download/") {
			probes.Add(1)
			if mode.Load() == 3 {
				if body, ok := encodedAssets[filepath.Base(r.URL.Path)]; ok {
					_, _ = w.Write(body)
					return
				}
			}
			http.NotFound(w, r)
			return
		}
		if r.URL.Path == "/repos/"+OfficialCatalogRepository+"/releases" {
			apiCalls.Add(1)
			if r.Header.Get("If-None-Match") == testETag {
				w.Header().Set("ETag", testETag)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", testETag)
			assetsList := make([]map[string]any, 0, len(encodedAssets))
			for name, body := range encodedAssets {
				assetsList = append(assetsList, map[string]any{"name": name, "size": len(body)})
			}
			_ = json.NewEncoder(w).Encode([]map[string]any{{
				"tag_name":   "catalog-v1.95.0",
				"draft":      false,
				"prerelease": false,
				"assets":     assetsList,
			}})
			return
		}
		prefix := "/" + OfficialCatalogRepository + "/releases/download/catalog-v1.95.0/"
		if len(r.URL.Path) > len(prefix) && r.URL.Path[:len(prefix)] == prefix {
			downloads.Add(1)
			assetName := r.URL.Path[len(prefix):]
			if body, ok := encodedAssets[assetName]; ok {
				w.Header().Set("Content-Type", "application/octet-stream")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(body)
				return
			}
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	mgr := NewManager(ManagerOptions{
		DataDir:                  dataDir,
		Verifier:                 NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{OfficialKeyID: pub})),
		AllowAnonymousSync:       true,
		AnonymousAPIBaseURL:      srv.URL,
		AnonymousDownloadBaseURL: srv.URL,
		AnonymousHTTPClient:      srv.Client(),
		Fetcher: func(_ context.Context, _ string, _ int64) ([]byte, error) {
			return tarBytes, nil
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.3", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.3", nil },
	})

	// 1. Sync catalog anonymously and verify Ed25519 + sequence + assets on disk.
	idx, err := mgr.SyncCatalog(ctx)
	if err != nil {
		t.Fatalf("SyncCatalog failed: %v", err)
	}
	if idx.Sequence != 95 || len(idx.Plugins) != 1 || idx.Plugins[0].PluginID != "claude" {
		t.Fatalf("unexpected synced catalog: %+v", idx)
	}
	if mgr.LastSyncError() != nil {
		t.Fatalf("expected nil LastSyncError after sync, got %+v", mgr.LastSyncError())
	}

	// Only the signed index, manifest and signature are fetched or persisted.
	if probes.Load() != 2 || apiCalls.Load() != 1 || downloads.Load() != 3 || idx.Plugins[0].Docs != nil || idx.Plugins[0].Logos != nil {
		t.Fatal("legacy presentation assets escaped the fast path")
	}
	for name := range files {
		if name == CatalogIndexAssetName {
			continue
		}
		if _, err := mgr.ReadCatalogAsset(name); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unexpected cached asset %q: %v", name, err)
		}
	}
	if _, err := mgr.VerifyAndApplyCatalog(sigBytes, assetsBytes, files); !errors.Is(err, ErrSequenceConflict) {
		t.Fatalf("replacing a reduced generation must fail: %v", err)
	}

	// A pre-upgrade full cache remains usable at the same signed sequence.
	old := NewManager(ManagerOptions{DataDir: t.TempDir(), Verifier: mgr.verifier})
	if _, err := old.VerifyAndApplyCatalog(sigBytes, assetsBytes, files); err != nil {
		t.Fatal(err)
	}
	reduced := map[string][]byte{CatalogSignatureAssetName: sigBytes, OfficialSignedAssetName: assetsBytes, CatalogIndexAssetName: idxBytes}
	if _, err := old.applyGeneration(reduced, "", 95); err != nil {
		t.Fatal(err)
	}
	reduced[CatalogIndexAssetName] = bytes.Repeat([]byte{'x'}, len(idxBytes))
	if _, err := old.applyGeneration(reduced, "", 95); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("legacy tamper: %v", err)
	}

	// 3. Second sync hits ETag 304 cleanly without re-downloading.
	idx304, err := mgr.SyncCatalog(ctx)
	if err != nil || idx304.Sequence != 95 {
		t.Fatalf("expected 304 Not Modified to preserve catalog seq 95, got idx=%+v err=%v", idx304, err)
	}

	mode.Store(3)
	before, hits := apiCalls.Load(), probes.Load()
	if idx, err := mgr.SyncCatalog(ctx); err != nil || idx.Sequence != 95 || apiCalls.Load() != before || probes.Load()-hits != 4 {
		t.Fatalf("direct legacy sync: %v", err)
	}
	mode.Store(0)

	// A disconnected broker recovers through the same verified direct path.
	mgr.githubBroker = desktop.NewGitHubBrokerClient(filepath.Join(dataDir, "missing.sock"))
	recovered, err := mgr.SyncCatalog(ctx)
	mgr.githubBroker = nil
	if err != nil || recovered.Sequence != 95 || mgr.LastSyncError() != nil {
		t.Fatalf("direct recovery failed: %v", err)
	}

	// 4. Rate-limit error records UPSTREAM_RATE_LIMITED while preserving last-known-good catalog.
	mode.Store(1)
	if _, err := mgr.SyncCatalog(ctx); !errors.Is(err, ErrUpstreamRateLimited) {
		t.Fatalf("expected ErrUpstreamRateLimited on HTTP 429, got %v", err)
	}
	if se := mgr.LastSyncError(); se == nil || se.Code != "UPSTREAM_RATE_LIMITED" {
		t.Fatalf("expected LastSyncError UPSTREAM_RATE_LIMITED, got %+v", se)
	}
	if mgr.CurrentIndex() == nil || mgr.CurrentIndex().Sequence != 95 {
		t.Fatal("last-known-good catalog must survive upstream sync failure")
	}

	// 5. Offline/503 error records NETWORK_UNAVAILABLE while preserving cached catalog.
	mode.Store(2)
	if _, err := mgr.SyncCatalog(ctx); !errors.Is(err, ErrNetworkUnavailable) {
		t.Fatalf("expected ErrNetworkUnavailable on HTTP 503, got %v", err)
	}
	if se := mgr.LastSyncError(); se == nil || se.Code != "NETWORK_UNAVAILABLE" {
		t.Fatalf("expected LastSyncError NETWORK_UNAVAILABLE, got %+v", se)
	}

	// 6. InstallPluginFromCatalogWithProgress verifies SHA-256, emits stages, and installs atomically.
	var stages []string
	st, err := mgr.InstallPluginFromCatalogWithProgress(ctx, "claude", plat, func(p InstallProgress) {
		stages = append(stages, p.Stage)
	})
	if err != nil {
		t.Fatalf("InstallPluginFromCatalogWithProgress: %v", err)
	}
	if st.Version != "0.8.2" || st.Receipt.ArchiveSHA256 != tarSHA {
		t.Fatalf("unexpected install state: %+v", st)
	}
	wantStages := []string{"downloading", "verifying", "extracting", "testing", "activating", "ready"}
	if !slices.Equal(stages, wantStages) {
		t.Fatalf("progress stages = %v, want %v", stages, wantStages)
	}
	if _, err := os.Stat(st.EntryPath); err != nil {
		t.Fatalf("installed entry binary missing: %v", err)
	}

	// 7. UninstallPluginWithRemoved removes files and reports removed=true, then idempotent false.
	removed, err := mgr.UninstallPluginWithRemoved(ctx, "claude")
	if err != nil || !removed {
		t.Fatalf("expected removed=true, got removed=%v err=%v", removed, err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "plugins", "claude")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected plugin directory removed, stat err=%v", err)
	}
	removedAgain, err := mgr.UninstallPluginWithRemoved(ctx, "claude")
	if err != nil || removedAgain {
		t.Fatalf("expected idempotent uninstall removed=false, got removed=%v err=%v", removedAgain, err)
	}
}

func TestInstallPluginFromCatalog_RejectsBadSHA256AndEmitsErrorStage(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	plat := CurrentPlatform()
	goodTar, mfBytes := buildTestGoProxyTarGz(t, "claude", "0.8.2", "cc-proxy")
	tamperedTar := append([]byte(nil), goodTar...)
	tamperedTar[len(tamperedTar)-1] ^= 0xff

	idxBytes, _ := json.Marshal(CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      OfficialSourceID,
		Sequence:      1,
		IssuedAt:      "2026-12-21T00:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID:    "claude",
			DisplayName: "Claude Code",
			Stable: CatalogChannelEntry{
				PluginVersion: "0.8.2",
				ProtocolRange: ">=2.2 <3.0",
				ProcessScope:  "session",
				Runtime:       &RuntimeRequirement{Kind: "none"},
				Manifest: &DownloadAsset{
					URL:    "https://github.com/RichToyo/Gian-Proxies/releases/download/proxy-claude-v0.8.2/gian-proxy-claude-0.8.2-darwin-arm64.tar.gz.manifest.json",
					SHA256: ComputeSHA256Hex(mfBytes),
					Size:   int64(len(mfBytes)),
				},
				Artifacts: map[PlatformID]DownloadAsset{
					plat: {
						URL:    "https://github.com/RichToyo/Gian-Proxies/releases/download/proxy-claude-v0.8.2/gian-proxy-claude-0.8.2-darwin-arm64.tar.gz",
						SHA256: ComputeSHA256Hex(goodTar),
						Size:   int64(len(goodTar)),
					},
				},
			},
		}},
	})
	assetsBytes, _ := json.Marshal(CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxBytes), Size: int64(len(idxBytes))}},
	})
	sigBytes, _ := json.Marshal(CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         OfficialKeyID,
		SignedAsset:   OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, assetsBytes)),
	})

	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{OfficialKeyID: pub})),
		Fetcher: func(_ context.Context, _ string, _ int64) ([]byte, error) {
			return tamperedTar, nil
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.3", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.3", nil },
	})
	if _, err := mgr.VerifyAndApplyCatalog(sigBytes, assetsBytes, map[string][]byte{CatalogIndexAssetName: idxBytes}); err != nil {
		t.Fatalf("VerifyAndApplyCatalog: %v", err)
	}

	var stages []string
	_, err = mgr.InstallPluginFromCatalogWithProgress(ctx, "claude", plat, func(p InstallProgress) {
		stages = append(stages, p.Stage)
	})
	if !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("expected ErrChecksumMismatch for tampered archive, got %v", err)
	}
	if !slices.Equal(stages, []string{"downloading", "verifying", "error"}) {
		t.Fatalf("expected [downloading verifying error], got %v", stages)
	}
	if _, activeErr := mgr.ActivePlugin("claude"); !errors.Is(activeErr, os.ErrNotExist) {
		t.Fatalf("tampered install must not activate plugin; ActivePlugin err=%v", activeErr)
	}
}

func TestCatalogFetchConcurrency(t *testing.T) {
	entries := make([]CatalogAssetEntry, 88)
	for i := range entries {
		entries[i] = CatalogAssetEntry{Path: fmt.Sprintf("asset-%02d", i), Size: 1}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var active, peak atomic.Int32
	full := make(chan struct{})
	var started atomic.Int32
	files, err := fetchCatalogFiles(ctx, entries, func(ctx context.Context, path string, limit int64) ([]byte, error) {
		n := active.Add(1)
		defer active.Add(-1)
		for old := peak.Load(); n > old && !peak.CompareAndSwap(old, n); old = peak.Load() {
		}
		if started.Add(1) == catalogWorkers {
			close(full)
		}
		select {
		case <-full:
			return []byte{path[len(path)-1]}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	if err != nil || len(files) != len(entries) || peak.Load() != catalogWorkers {
		t.Fatalf("files=%d peak=%d err=%v", len(files), peak.Load(), err)
	}
	for _, entry := range entries {
		if files[entry.Path][0] != entry.Path[len(entry.Path)-1] {
			t.Fatal("out-of-order results")
		}
	}
	started.Store(0)
	files, err = fetchCatalogFiles(ctx, entries, func(ctx context.Context, path string, limit int64) ([]byte, error) {
		if started.Add(1) == catalogWorkers {
			return nil, ErrChecksumMismatch
		}
		<-ctx.Done()
		return nil, ctx.Err()
	})
	if files != nil || !errors.Is(err, ErrChecksumMismatch) || started.Load() != catalogWorkers {
		t.Fatalf("expected cancellation without partial results: %v", err)
	}
}

func TestGitHubForbiddenEvidence(t *testing.T) {
	for _, tc := range []struct {
		remaining, message string
		limited            bool
	}{
		{"", "access denied", false},
		{"1", "Forbidden", false},
		{"0", "", true},
		{"", "API rate limit exceeded", true},
		{"", "You have exceeded a secondary rate limit", true},
	} {
		rec := httptest.NewRecorder()
		rec.Header().Set("X-RateLimit-Remaining", tc.remaining)
		rec.WriteHeader(403)
		rec.WriteString(tc.message)
		err := githubResponseError(rec.Result())
		if errors.Is(err, ErrUpstreamRateLimited) != tc.limited || errors.Is(err, ErrUpstreamForbidden) == tc.limited {
			t.Errorf("wrong classification: %+v", tc)
		}
	}
	err := classifyGitHubBrokerError(&desktop.BrokerError{Broker: "github", StatusCode: 403, Code: "github_rate_limited"})
	if !errors.Is(err, ErrUpstreamRateLimited) {
		t.Fatal(err)
	}
}

func TestSlimCatalogSync(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	archive, manifest := buildTestGoProxyTarGz(t, "claude", "0.8.2", "cc-proxy")
	asset := func(name string, raw []byte) DownloadAsset {
		return DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/test/" + name,
			Size: int64(len(raw)), SHA256: ComputeSHA256Hex(raw)}
	}
	mf := asset("manifest.json", manifest)
	proxy := asset("proxy.tar.gz", archive)
	proxy.Format, proxy.EntryPath = "tar.gz", "cc-proxy"
	doc := slimCatalog{SchemaVersion: 2, SourceID: OfficialSourceID, Sequence: 96, PublishedAt: "2026-12-22T00:00:00Z",
		Plugins: []slimPlugin{{ID: "claude", DisplayName: "Claude Code", ProxyVersion: "0.8.2", ProcessScope: "session",
			ProtocolRange: ">=2.2 <3.0", Manifest: &mf, Platforms: map[PlatformID]slimPlatform{CurrentPlatform(): {ProxyAsset: proxy}},
			RuntimeRequirement: &RuntimeRequirement{Kind: "none"}, GenerationID: "test", Certificate: ManagedRuntimeCertificate{ID: "test", SHA256: ComputeSHA256Hex(manifest)}}}}
	sign := func() map[string][]byte {
		raw, _ := json.Marshal(doc)
		sig, _ := json.Marshal(CatalogSignatureEnvelopeV1{SchemaVersion: 1, Algorithm: "Ed25519", KeyID: OfficialKeyID, SignedAsset: SlimIndex,
			Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, raw))})
		return map[string][]byte{SlimIndex: raw, SlimSignature: sig}
	}
	files := sign()
	var downloads atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/"+OfficialCatalogRepository+"/releases/latest/download/"+filepath.Base(r.URL.Path) {
			t.Errorf("unexpected discovery: %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		downloads.Add(1)
		_, _ = w.Write(files[filepath.Base(r.URL.Path)])
	}))
	defer srv.Close()
	opts := ManagerOptions{DataDir: t.TempDir(), Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{OfficialKeyID: pub})),
		AllowAnonymousSync: true, AnonymousAPIBaseURL: srv.URL, AnonymousDownloadBaseURL: srv.URL, AnonymousHTTPClient: srv.Client(),
		Fetcher:       func(context.Context, string, int64) ([]byte, error) { return archive, nil },
		SelfTestGate:  func(context.Context, string, *ManifestV4) (string, error) { return "2.3", nil },
		BootstrapGate: func(context.Context, string, string) (string, error) { return "2.3", nil }}
	m := NewManager(opts)
	start := time.Now()
	idx, err := m.SyncCatalog(context.Background())
	if err != nil || downloads.Load() != 2 || idx.Sequence != 96 || idx.SchemaVersion != 2 {
		t.Fatalf("sync: %+v %v", idx, err)
	}
	t.Logf("loopback sync: %d asset downloads in %s", downloads.Load(), time.Since(start))
	m = NewManager(opts)
	if _, err := m.LoadVerifiedCatalog(); err != nil {
		t.Fatal(err)
	}
	if _, err := m.InstallPluginFromCatalog(context.Background(), "claude", CurrentPlatform()); err != nil {
		t.Fatal(err)
	}
	reject := func(bundle map[string][]byte, seq int, want error) {
		t.Helper()
		if _, err := m.applyGeneration(bundle, "", seq); !errors.Is(err, want) || m.CurrentIndex().Sequence != 96 {
			t.Fatalf("expected %v, got %v", want, err)
		}
	}
	rejectLatest := func(bundle map[string][]byte, want error) {
		t.Helper()
		_, err := m.syncLatest(context.Background(), func(_ context.Context, name string, _ int64) ([]byte, error) {
			if data, ok := bundle[name]; ok {
				return data, nil
			}
			return nil, errLatestMissing
		})
		if !errors.Is(err, want) || m.CurrentIndex().Sequence != 96 {
			t.Fatalf("direct sync expected %v, got %v", want, err)
		}
	}
	rejectLatest(map[string][]byte{SlimIndex: files[SlimIndex]}, ErrInvalidCatalogBundle)
	forged := sign()
	_, attacker, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	forged[SlimSignature], _ = json.Marshal(CatalogSignatureEnvelopeV1{SchemaVersion: 1, Algorithm: "Ed25519", KeyID: OfficialKeyID, SignedAsset: SlimIndex,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(attacker, forged[SlimIndex]))})
	rejectLatest(forged, ErrInvalidSignature)
	bad := sign()
	bad[SlimIndex] = append(bad[SlimIndex], ' ')
	rejectLatest(bad, ErrInvalidSignature)
	reject(files, 97, ErrInvalidCatalogBundle)
	doc.Plugins[0].Tagline = "changed"
	reject(sign(), 96, ErrSequenceConflict)
	doc.Sequence = 95
	rejectLatest(sign(), ErrSequenceRollback)
	doc.Sequence = 97
	runtime := asset("runtime", []byte("runtime"))
	runtime.Format, runtime.EntryPath = "raw", "bin/runtime"
	doc.Plugins[0].RuntimeRequirement = &RuntimeRequirement{Kind: "external", ID: "claude", DisplayName: "Claude", VerifiedVersions: []string{"1.0.0"}}
	doc.Plugins[0].Runtime = &ManagedRuntimeDistribution{Kind: "native-binary", RuntimeID: "claude", Version: "1.0.0", Asset: &runtime}
	if idx, err := m.applyGeneration(sign(), "", 97); err != nil || idx.Plugins[0].Stable.Combination.Runtime.EntryRelativePath != "bin/runtime" {
		t.Fatalf("runtime: %v", err)
	}
	runtime.URL = "https://untrusted.invalid/runtime"
	if _, err := m.applyGeneration(sign(), "", 97); !errors.Is(err, ErrInvalidCatalogBundle) {
		t.Fatalf("unsafe runtime: %v", err)
	}
	path := filepath.Join(opts.DataDir, "catalog", "generations", "97", SlimIndex)
	if err := os.WriteFile(path, files[SlimIndex], 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.LoadVerifiedCatalog(); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("disk tamper: %v", err)
	}
}
