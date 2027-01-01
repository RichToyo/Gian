package session

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func buildSignedPluginTarGz(t *testing.T, pluginID, version, entryName string) ([]byte, []byte) {
	t.Helper()
	return buildSignedPluginWithRuntime(t, pluginID, version, entryName, catalog.RuntimeRequirement{Kind: "none"})
}

func buildSignedPluginWithRuntime(t *testing.T, pluginID, version, entryName string, runtime catalog.RuntimeRequirement) ([]byte, []byte) {
	t.Helper()
	logoBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00}
	logoSHA := catalog.ComputeSHA256Hex(logoBytes)
	manifestBytes, err := json.Marshal(map[string]any{
		"schemaVersion": 4,
		"id":            pluginID,
		"displayName":   "Codex",
		"pluginVersion": version,
		"entry":         entryName,
		"protocol":      map[string]any{"name": "gian.proxy", "range": ">=2.2 <3.0"},
		"process":       map[string]any{"scope": "shared"},
		"runtime":       runtime,
		"branding": map[string]any{
			"logo": map[string]any{
				"light": map[string]any{
					"path":      "assets/logo.png",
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
		{name: "assets/logo.png", body: logoBytes, mode: 0o644},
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

func applySignedCatalogIndex(t *testing.T, catMgr *catalog.Manager, priv ed25519.PrivateKey, idx catalog.CatalogIndexV1) {
	t.Helper()
	idxBytes, err := json.Marshal(idx)
	if err != nil {
		t.Fatalf("marshal catalog index: %v", err)
	}
	assetsBytes, err := json.Marshal(catalog.CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files: []catalog.CatalogAssetEntry{{
			Path:   catalog.CatalogIndexAssetName,
			SHA256: catalog.ComputeSHA256Hex(idxBytes),
			Size:   int64(len(idxBytes)),
		}},
	})
	if err != nil {
		t.Fatalf("marshal assets manifest: %v", err)
	}
	sigBytes, err := json.Marshal(catalog.CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         catalog.OfficialKeyID,
		SignedAsset:   catalog.OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, assetsBytes)),
	})
	if err != nil {
		t.Fatalf("marshal sig: %v", err)
	}
	if _, err := catMgr.VerifyAndApplyCatalog(sigBytes, assetsBytes, map[string][]byte{
		catalog.CatalogIndexAssetName: idxBytes,
	}); err != nil {
		t.Fatalf("VerifyAndApplyCatalog: %v", err)
	}
}

func TestProxyCatalogAPI_RealVersionsUpdateRollbackSyncAndLiveReload(t *testing.T) {
	t.Setenv("GIAN_RELEASE_VERSION", "0.8.3")

	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()
	evBus := bus.New()
	defer evBus.Close()

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey: %v", err)
	}

	tar047, mf047 := buildSignedPluginTarGz(t, "codex", "0.8.4", "codex-proxy")
	tar048, mf048 := buildSignedPluginTarGz(t, "codex", "0.8.5", "codex-proxy")
	url047 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.8.4/gian-proxy-codex-0.8.4-darwin-arm64.tar.gz"
	url048 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.8.5/gian-proxy-codex-0.8.5-darwin-arm64.tar.gz"
	mfURL047 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.8.4/gian-proxy-codex-0.8.4-darwin-arm64.tar.gz.manifest.json"
	mfURL048 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.8.5/gian-proxy-codex-0.8.5-darwin-arm64.tar.gz.manifest.json"
	plat := catalog.CurrentPlatform()

	catMgr := catalog.NewManager(catalog.ManagerOptions{
		DataDir:  dataDir,
		Verifier: catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{catalog.OfficialKeyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case url047:
				return tar047, nil
			case url048:
				return tar048, nil
			default:
				t.Fatalf("unexpected fetch URL: %s", rawURL)
				return nil, nil
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *catalog.ManifestV4) (string, error) { return "2.3", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.3", nil },
	})

	// Seed catalog sequence 1 with codex 0.8.4 (newer than bundled 0.8.3) + an extra non-bundled plugin.
	applySignedCatalogIndex(t, catMgr, priv, catalog.CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      catalog.OfficialSourceID,
		Sequence:      1,
		IssuedAt:      "2026-12-16T08:00:00Z",
		Plugins: []catalog.CompiledCatalogEntryV1{
			{
				PluginID:    "codex",
				DisplayName: "Codex",
				Tagline:     "OpenAI Codex CLI integration",
				Stable: catalog.CatalogChannelEntry{
					PluginVersion: "0.8.4",
					ProtocolRange: ">=2.2 <3.0",
					ProcessScope:  "shared",
					Runtime:       &catalog.RuntimeRequirement{Kind: "none"},
					Manifest:      &catalog.DownloadAsset{URL: mfURL047, SHA256: catalog.ComputeSHA256Hex(mf047), Size: int64(len(mf047))},
					Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{
						plat: {URL: url047, SHA256: catalog.ComputeSHA256Hex(tar047)},
					},
				},
			},
			{
				PluginID:    "io.example.extra",
				DisplayName: "Extra Proxy",
				Tagline:     "Additional catalog proxy",
				Stable: catalog.CatalogChannelEntry{
					PluginVersion: "1.2.3",
					ProtocolRange: ">=2.2 <3.0",
					ProcessScope:  "shared",
					Runtime:       &catalog.RuntimeRequirement{Kind: "none"},
					Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{
						plat: {URL: url047, SHA256: catalog.ComputeSHA256Hex(tar047)},
					},
				},
			},
		},
	})

	bundledDir := t.TempDir()
	bundledCodex := filepath.Join(bundledDir, "codex-proxy")
	bundledAgy := filepath.Join(bundledDir, "antigravity-proxy")
	for _, p := range []string{bundledCodex, bundledAgy} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatalf("write bundled proxy: %v", err)
		}
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:         db,
		Bus:        evBus,
		Supervisor: proxy.NewSupervisor(),
		Catalog:    catMgr,
		LocalProxies: map[string]string{
			"codex":               bundledCodex,
			"io.gian.antigravity": bundledAgy,
		},
		DataDir: dataDir,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close(ctx)

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	type catalogItemDTO struct {
		Documentation map[string]string `json:"documentation"`
		Logo          map[string]string `json:"logo"`
		PluginID      string            `json:"pluginId"`
		Compatibility struct {
			HostVersions []string `json:"hostVersions"`
		} `json:"compatibility"`
		Installation struct {
			State               string  `json:"state"`
			InstalledVersion    *string `json:"installedVersion"`
			LatestVersion       *string `json:"latestVersion"`
			UpdateAvailable     bool    `json:"updateAvailable"`
			InstalledReleasedAt *string `json:"installedReleasedAt"`
			LatestReleasedAt    *string `json:"latestReleasedAt"`
		} `json:"installation"`
		AvailableActions []string `json:"availableActions"`
	}

	// 1. GET /api/proxies returns real bundled versions, updateAvailable=true, update_proxy action, hostVersions=["0.8.3"], and extra catalog plugin.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/proxies", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/proxies status=%d body=%s", rec.Code, rec.Body.String())
	}
	var listResp struct {
		Catalog struct {
			Source map[string]any   `json:"source"`
			Items  []catalogItemDTO `json:"items"`
		} `json:"catalog"`
		Proxies []map[string]any `json:"proxies"`
		Plugins []map[string]any `json:"plugins"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode GET /api/proxies: %v", err)
	}

	for _, item := range listResp.Catalog.Items {
		if len(item.Documentation) > 0 || item.Logo != nil {
			t.Fatal("catalog must not advertise remote presentation assets")
		}
	}
	for _, p := range listResp.Proxies {
		if _, ok := p["logo"]; ok {
			t.Fatal("unexpected legacy logo link")
		}
	}
	doc := httptest.NewRecorder()
	mux.ServeHTTP(doc, httptest.NewRequest(http.MethodGet, "/api/proxies/codex/docs/overview", nil))
	if doc.Code != http.StatusNotFound || !json.Valid(doc.Body.Bytes()) {
		t.Fatalf("unexpected legacy docs response: %d %s", doc.Code, doc.Body.String())
	}

	findItem := func(items []catalogItemDTO, id string) *catalogItemDTO {
		for i := range items {
			if items[i].PluginID == id {
				return &items[i]
			}
		}
		return nil
	}

	codexItem := findItem(listResp.Catalog.Items, "codex")
	if codexItem == nil {
		t.Fatalf("expected codex in catalog.items, got %+v", listResp.Catalog.Items)
	}
	if !slices.Equal(codexItem.Compatibility.HostVersions, []string{"0.8.3"}) {
		t.Fatalf("expected hostVersions=[0.8.3], got %v", codexItem.Compatibility.HostVersions)
	}
	if codexItem.Installation.InstalledVersion == nil || *codexItem.Installation.InstalledVersion != "0.8.3" {
		t.Fatalf("expected bundled codex installedVersion=0.8.3, got %v", codexItem.Installation.InstalledVersion)
	}
	if codexItem.Installation.LatestVersion == nil || *codexItem.Installation.LatestVersion != "0.8.4" {
		t.Fatalf("expected codex latestVersion=0.8.4, got %v", codexItem.Installation.LatestVersion)
	}
	if !codexItem.Installation.UpdateAvailable {
		t.Fatal("expected codex updateAvailable=true when catalog 0.8.4 > bundled 0.8.3")
	}
	if codexItem.Installation.LatestReleasedAt == nil || *codexItem.Installation.LatestReleasedAt != "2026-12-16T08:00:00Z" {
		t.Fatalf("expected latestReleasedAt populated from catalog issuedAt, got %v", codexItem.Installation.LatestReleasedAt)
	}
	if !slices.Contains(codexItem.AvailableActions, "update_proxy") {
		t.Fatalf("expected update_proxy in availableActions, got %v", codexItem.AvailableActions)
	}

	agyItem := findItem(listResp.Catalog.Items, "io.gian.antigravity")
	if agyItem == nil || agyItem.Installation.InstalledVersion == nil || *agyItem.Installation.InstalledVersion != "0.8.5" {
		t.Fatalf("expected antigravity bundled version 0.8.5, got %+v", agyItem)
	}
	extraItem := findItem(listResp.Catalog.Items, "io.example.extra")
	if extraItem == nil || extraItem.Installation.State != "not_installed" || !slices.Contains(extraItem.AvailableActions, "install_proxy") {
		t.Fatalf("expected extra catalog plugin in catalog.items, got %+v", extraItem)
	}

	// 2. POST /api/proxies/sync (broker unconfigured in test) returns full ProxyCatalogList DTO (both top-level source/items AND catalog/proxies/plugins).
	syncRec := httptest.NewRecorder()
	mux.ServeHTTP(syncRec, httptest.NewRequest(http.MethodPost, "/api/proxies/sync", nil))
	if syncRec.Code != http.StatusOK {
		t.Fatalf("POST /api/proxies/sync status=%d body=%s", syncRec.Code, syncRec.Body.String())
	}
	var syncResp struct {
		Source  map[string]any   `json:"source"`
		Items   []catalogItemDTO `json:"items"`
		Proxies []map[string]any `json:"proxies"`
		Plugins []map[string]any `json:"plugins"`
		Catalog struct {
			Source map[string]any   `json:"source"`
			Items  []catalogItemDTO `json:"items"`
		} `json:"catalog"`
	}
	if err := json.Unmarshal(syncRec.Body.Bytes(), &syncResp); err != nil {
		t.Fatalf("decode POST /api/proxies/sync: %v", err)
	}
	if syncResp.Source["state"] != "ready" || len(syncResp.Items) < 3 {
		t.Fatalf("expected ProxyCatalogList top-level source+items, got source=%v len=%d", syncResp.Source, len(syncResp.Items))
	}
	if syncResp.Catalog.Source["state"] != "ready" || len(syncResp.Catalog.Items) != len(syncResp.Items) || len(syncResp.Proxies) != len(syncResp.Items) {
		t.Fatalf("expected full {catalog, proxies, plugins} in sync response, got %+v", syncResp)
	}

	// 3. POST /api/proxies/codex/install installs 0.8.4 AND calls StopPluginClients (bumping pluginGen["codex"]).
	genBeforeInstall := mgr.pluginGen["codex"]
	instRec := httptest.NewRecorder()
	mux.ServeHTTP(instRec, httptest.NewRequest(http.MethodPost, "/api/proxies/codex/install", nil))
	if instRec.Code != http.StatusOK {
		t.Fatalf("POST /api/proxies/codex/install status=%d body=%s", instRec.Code, instRec.Body.String())
	}
	if mgr.pluginGen["codex"] != genBeforeInstall+1 {
		t.Fatalf("expected StopPluginClients called on install (pluginGen %d -> %d)", genBeforeInstall, mgr.pluginGen["codex"])
	}
	var instBody map[string]any
	if err := json.Unmarshal(instRec.Body.Bytes(), &instBody); err != nil || instBody["receipt"] == nil {
		t.Fatalf("expected receipt in install response, got %s", instRec.Body.String())
	}

	// 4. Advance catalog to 0.8.5, run POST /api/proxies/codex/update, verify StopPluginClients AND rollback_proxy/uninstall_proxy actions!
	applySignedCatalogIndex(t, catMgr, priv, catalog.CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      catalog.OfficialSourceID,
		Sequence:      2,
		IssuedAt:      "2026-12-16T09:00:00Z",
		Plugins: []catalog.CompiledCatalogEntryV1{{
			PluginID:    "codex",
			DisplayName: "Codex",
			Tagline:     "OpenAI Codex CLI integration",
			Stable: catalog.CatalogChannelEntry{
				PluginVersion: "0.8.5",
				ProtocolRange: ">=2.2 <3.0",
				ProcessScope:  "shared",
				Runtime:       &catalog.RuntimeRequirement{Kind: "none"},
				Manifest:      &catalog.DownloadAsset{URL: mfURL048, SHA256: catalog.ComputeSHA256Hex(mf048), Size: int64(len(mf048))},
				Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{
					plat: {URL: url048, SHA256: catalog.ComputeSHA256Hex(tar048)},
				},
			},
		}},
	})
	genBeforeUpdate := mgr.pluginGen["codex"]
	updRec := httptest.NewRecorder()
	mux.ServeHTTP(updRec, httptest.NewRequest(http.MethodPost, "/api/proxies/codex/update", nil))
	if updRec.Code != http.StatusOK {
		t.Fatalf("POST /api/proxies/codex/update status=%d body=%s", updRec.Code, updRec.Body.String())
	}
	if mgr.pluginGen["codex"] != genBeforeUpdate+1 {
		t.Fatalf("expected StopPluginClients called on update (pluginGen %d -> %d)", genBeforeUpdate, mgr.pluginGen["codex"])
	}

	recAfterUpd := httptest.NewRecorder()
	mux.ServeHTTP(recAfterUpd, httptest.NewRequest(http.MethodGet, "/api/proxies", nil))
	var listAfterUpd struct {
		Catalog struct {
			Items []catalogItemDTO `json:"items"`
		} `json:"catalog"`
	}
	_ = json.Unmarshal(recAfterUpd.Body.Bytes(), &listAfterUpd)
	codexUpd := findItem(listAfterUpd.Catalog.Items, "codex")
	if codexUpd == nil || codexUpd.Installation.InstalledVersion == nil || *codexUpd.Installation.InstalledVersion != "0.8.5" {
		t.Fatalf("expected codex installedVersion=0.8.5, got %+v", codexUpd)
	}
	if codexUpd.Installation.UpdateAvailable {
		t.Fatal("expected updateAvailable=false after updating to latest 0.8.5")
	}
	if !slices.Contains(codexUpd.AvailableActions, "rollback_proxy") || !slices.Contains(codexUpd.AvailableActions, "uninstall_proxy") {
		t.Fatalf("expected rollback_proxy and uninstall_proxy in availableActions, got %v", codexUpd.AvailableActions)
	}

	// 5. POST /api/proxies/codex/rollback restores 0.8.4 AND calls StopPluginClients!
	genBeforeRollback := mgr.pluginGen["codex"]
	rbRec := httptest.NewRecorder()
	mux.ServeHTTP(rbRec, httptest.NewRequest(http.MethodPost, "/api/proxies/codex/rollback", nil))
	if rbRec.Code != http.StatusOK {
		t.Fatalf("POST /api/proxies/codex/rollback status=%d body=%s", rbRec.Code, rbRec.Body.String())
	}
	if mgr.pluginGen["codex"] != genBeforeRollback+1 {
		t.Fatalf("expected StopPluginClients called on rollback (pluginGen %d -> %d)", genBeforeRollback, mgr.pluginGen["codex"])
	}
	var rbBody map[string]any
	if err := json.Unmarshal(rbRec.Body.Bytes(), &rbBody); err != nil || rbBody["receipt"] == nil {
		t.Fatalf("expected receipt in rollback response, got %s", rbRec.Body.String())
	}
}

func TestProxyCatalogAPI_ManagedRuntimeUpdates(t *testing.T) {
	const baseURL = "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.8.0/"
	platform := catalog.CurrentPlatform()
	requirement := catalog.RuntimeRequirement{
		Kind: "external", ID: "codex", DisplayName: "Codex CLI",
		VerifiedVersions: []string{"2.1.346", "2.1.358", "0.3.0-rc.3", "0.3.0-rc.4"},
	}
	plugin, manifest := buildSignedPluginWithRuntime(t, "codex", "0.8.0", "codex-proxy", requirement)
	binary := []byte("#!/bin/sh\nexit 0\n")
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, active, latest string
		rebuild, want        bool
	}{
		{"newer", "2.1.346", "2.1.358", false, true},
		{"generation only", "2.1.346", "2.1.346", false, false},
		{"external", "", "2.1.358", false, false},
		{"prerelease", "0.3.0-rc.3", "0.3.0-rc.4", false, true},
		{"rebuild", "2.1.346", "2.1.346", true, true},
		{"downgrade", "2.1.358", "2.1.346", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			cm := catalog.NewManager(catalog.ManagerOptions{
				DataDir:  t.TempDir(),
				Verifier: catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{catalog.OfficialKeyID: pub})),
				Fetcher: func(_ context.Context, url string, _ int64) ([]byte, error) {
					if url == baseURL+"runtime" {
						return binary, nil
					}
					return plugin, nil
				},
				SelfTestGate:  func(context.Context, string, *catalog.ManifestV4) (string, error) { return "2.3", nil },
				BootstrapGate: func(context.Context, string, string) (string, error) { return "2.3", nil },
				InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
					return proxy.RuntimeInstallPlanResult{
						InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
						Operation: proxy.RuntimeInstallOperation{
							Kind: "managed", Format: "raw", EntryRelativePath: "codex",
							Directory: p.RuntimeID + "/" + p.Version + "/" + p.ArtifactSHA256,
						},
					}, nil
				},
			})
			entry := catalog.CompiledCatalogEntryV1{
				PluginID: "codex", DisplayName: "Codex",
				Stable: catalog.CatalogChannelEntry{
					PluginVersion: "0.8.0", ProtocolRange: ">=2.2 <3.0", ProcessScope: "shared",
					Runtime:  &requirement,
					Manifest: &catalog.DownloadAsset{URL: baseURL + "manifest.json", SHA256: catalog.ComputeSHA256Hex(manifest), Size: int64(len(manifest))},
					Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{
						platform: {URL: baseURL + "proxy.tar.gz", SHA256: catalog.ComputeSHA256Hex(plugin)},
					},
					Combination: &catalog.CertifiedRuntimeCombination{
						GenerationID: "original",
						Certificate:  catalog.ManagedRuntimeCertificate{ID: "cert", SHA256: catalog.ComputeSHA256Hex([]byte("cert"))},
						Runtime: &catalog.ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "codex", Version: tc.active, Format: "raw", EntryRelativePath: "codex",
							Asset: &catalog.DownloadAsset{URL: baseURL + "runtime", SHA256: catalog.ComputeSHA256Hex(binary), Size: int64(len(binary))},
						},
					},
				},
			}
			comb := entry.Stable.Combination
			if tc.active == "" {
				comb.Runtime.Version = tc.latest
			}
			idx := catalog.CatalogIndexV1{
				SchemaVersion: 1, SourceID: catalog.OfficialSourceID, Sequence: 1,
				IssuedAt: "2026-12-16T08:00:00Z", Plugins: []catalog.CompiledCatalogEntryV1{entry},
			}
			applySignedCatalogIndex(t, cm, priv, idx)
			proxyState, err := cm.InstallPluginFromCatalog(ctx, "codex", platform)
			if err != nil {
				t.Fatal(err)
			}
			m := &Manager{catalogMgr: cm}
			if tc.active != "" {
				if _, err := cm.InstallManagedRuntimeFromCatalog(ctx, "codex", platform); err != nil {
					t.Fatal(err)
				}
			} else {
				m.devRuntimeBins = map[string]string{"codex": proxyState.EntryPath}
			}
			idx.Sequence++
			comb.GenerationID = "next"
			comb.Runtime.Version = tc.latest
			if tc.rebuild {
				comb.Runtime.Asset.SHA256 = catalog.ComputeSHA256Hex([]byte("updated binary"))
			}
			applySignedCatalogIndex(t, cm, priv, idx)
			item := m.buildProxyCatalogItem(ctx, bundledProxyMetadata{PluginID: "codex"}, &entry, &idx)
			installation := item["installation"].(map[string]any)
			rt := item["runtime"].(map[string]any)
			if installation["installedVersion"] != "0.8.0" || rt["state"] != "ready" || (tc.active != "" && rt["version"] != tc.active) {
				t.Fatalf("unexpected installation: %v, runtime: %v", installation, rt)
			}
			if installation["updateAvailable"] != tc.want || (item["status"] == "update_available") != tc.want ||
				slices.Contains(item["availableActions"].([]string), "update_proxy") != tc.want {
				t.Fatalf("want updateAvailable=%t with matching status and action, got %v", tc.want, item)
			}
		})
	}
}

func TestProxyCatalogAPI_SortedAlphabeticallyByDisplayName(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()
	evBus := bus.New()
	defer evBus.Close()

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey: %v", err)
	}
	catMgr := catalog.NewManager(catalog.ManagerOptions{
		DataDir:  dataDir,
		Verifier: catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{catalog.OfficialKeyID: pub})),
	})

	// Seed a signed index with:
	// - an extra entry whose lowercase displayName sorts before Antigravity
	// - two entries with identical displayName (different casing) tie-broken by lowercase pluginId
	// - a displayName override for bundled grok
	applySignedCatalogIndex(t, catMgr, priv, catalog.CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      catalog.OfficialSourceID,
		Sequence:      1,
		IssuedAt:      "2026-12-18T10:00:00Z",
		Plugins: []catalog.CompiledCatalogEntryV1{
			{
				PluginID:    "io.acme.zeta",
				DisplayName: "Acme",
				Tagline:     "Second Acme proxy by pluginId",
				Stable: catalog.CatalogChannelEntry{
					PluginVersion: "1.0.0",
					ProtocolRange: ">=2.2 <3.0",
					ProcessScope:  "shared",
					Runtime:       &catalog.RuntimeRequirement{Kind: "none"},
				},
			},
			{
				PluginID:    "io.acme.alpha",
				DisplayName: "acme",
				Tagline:     "First Acme proxy by pluginId",
				Stable: catalog.CatalogChannelEntry{
					PluginVersion: "1.0.0",
					ProtocolRange: ">=2.2 <3.0",
					ProcessScope:  "shared",
					Runtime:       &catalog.RuntimeRequirement{Kind: "none"},
				},
			},
			{
				PluginID:    "grok",
				DisplayName: "Grok Build",
				Tagline:     "xAI Grok Build integration",
				Stable: catalog.CatalogChannelEntry{
					PluginVersion: "0.8.0",
					ProtocolRange: ">=2.2 <3.0",
					ProcessScope:  "shared",
					Runtime:       &catalog.RuntimeRequirement{Kind: "none"},
				},
			},
		},
	})

	bundledDir := t.TempDir()
	localProxies := map[string]string{}
	for _, id := range []string{"claude", "codex", "io.gian.antigravity", "kimi", "grok", "ai.deepseek.harness"} {
		binPath := filepath.Join(bundledDir, id+"-proxy")
		if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatalf("write bundled proxy %s: %v", id, err)
		}
		localProxies[id] = binPath
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:           db,
		Bus:          evBus,
		Supervisor:   proxy.NewSupervisor(),
		Catalog:      catMgr,
		LocalProxies: localProxies,
		DataDir:      dataDir,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close(ctx)

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	wantPluginIDs := []string{
		"io.acme.alpha",
		"io.acme.zeta",
		"io.gian.antigravity",
		"claude",
		"codex",
		"ai.deepseek.harness",
		"grok",
		"kimi",
	}
	wantProxyIDs := []string{
		"io.acme.alpha",
		"io.acme.zeta",
		"antigravity",
		"claude",
		"codex",
		"dsh",
		"grok",
		"kimi",
	}

	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/proxies"},
		{http.MethodPost, "/api/proxies/sync"},
	} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s status=%d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
		var resp struct {
			Catalog struct {
				Items []struct {
					PluginID    string `json:"pluginId"`
					DisplayName string `json:"displayName"`
				} `json:"items"`
			} `json:"catalog"`
			Items []struct {
				PluginID string `json:"pluginId"`
			} `json:"items"`
			Proxies []struct {
				ID string `json:"id"`
			} `json:"proxies"`
			Plugins []struct {
				PluginID string `json:"pluginId"`
			} `json:"plugins"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode %s %s: %v", tc.method, tc.path, err)
		}

		gotCatalogIDs := make([]string, 0, len(resp.Catalog.Items))
		for _, it := range resp.Catalog.Items {
			gotCatalogIDs = append(gotCatalogIDs, it.PluginID)
		}
		if !slices.Equal(gotCatalogIDs, wantPluginIDs) {
			t.Fatalf("%s %s catalog.items order = %v, want %v", tc.method, tc.path, gotCatalogIDs, wantPluginIDs)
		}
		if tc.method == http.MethodPost {
			gotTopItems := make([]string, 0, len(resp.Items))
			for _, it := range resp.Items {
				gotTopItems = append(gotTopItems, it.PluginID)
			}
			if !slices.Equal(gotTopItems, wantPluginIDs) {
				t.Fatalf("%s %s items order = %v, want %v", tc.method, tc.path, gotTopItems, wantPluginIDs)
			}
		}

		gotProxyIDs := make([]string, 0, len(resp.Proxies))
		for _, p := range resp.Proxies {
			gotProxyIDs = append(gotProxyIDs, p.ID)
		}
		if !slices.Equal(gotProxyIDs, wantProxyIDs) {
			t.Fatalf("%s %s proxies order = %v, want %v", tc.method, tc.path, gotProxyIDs, wantProxyIDs)
		}

		gotPluginIDs := make([]string, 0, len(resp.Plugins))
		for _, p := range resp.Plugins {
			gotPluginIDs = append(gotPluginIDs, p.PluginID)
		}
		if !slices.Equal(gotPluginIDs, wantPluginIDs) {
			t.Fatalf("%s %s plugins order = %v, want %v", tc.method, tc.path, gotPluginIDs, wantPluginIDs)
		}
	}
}

func TestProxyDownloadMode_StatusSHA256CapabilitiesNDJSONErrorAndDelete(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()
	evBus := bus.New()
	defer evBus.Close()

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey: %v", err)
	}

	tar081, mf081 := buildSignedPluginTarGz(t, "codex", "0.8.1", "codex-proxy")
	tar082, mf082 := buildSignedPluginTarGz(t, "codex", "0.8.2", "codex-proxy")
	sha081 := catalog.ComputeSHA256Hex(tar081)
	sha082 := catalog.ComputeSHA256Hex(tar082)
	url081 := "https://github.com/RichToyo/Gian-Proxies/releases/download/proxy-codex-v0.8.1/gian-proxy-codex-0.8.1-darwin-arm64.tar.gz"
	url082 := "https://github.com/RichToyo/Gian-Proxies/releases/download/proxy-codex-v0.8.2/gian-proxy-codex-0.8.2-darwin-arm64.tar.gz"
	mfURL081 := url081 + ".manifest.json"
	mfURL082 := url082 + ".manifest.json"
	plat := catalog.CurrentPlatform()

	// Serve the two signed release assets instead of seeding the Host cache.
	index, err := json.Marshal(map[string]any{
		"schemaVersion": 2, "sourceId": catalog.OfficialSourceID, "sequence": 1,
		"publishedAt": "2026-12-21T00:00:00Z",
		"plugins": []map[string]any{{
			"id": "codex", "displayName": "Codex", "proxyVersion": "0.8.1",
			"protocolRange": ">=2.2 <3.0", "processScope": "shared",
			"generationId":       "test-codex-1",
			"certificate":        catalog.ManagedRuntimeCertificate{ID: "test", SHA256: sha081},
			"runtimeRequirement": catalog.RuntimeRequirement{Kind: "none"},
			"manifest":           catalog.DownloadAsset{URL: mfURL081, SHA256: catalog.ComputeSHA256Hex(mf081), Size: int64(len(mf081))},
			"platforms": map[catalog.PlatformID]any{
				plat: map[string]any{"proxyAsset": catalog.DownloadAsset{
					URL: url081, SHA256: sha081, Size: int64(len(tar081)), Format: "tar.gz", EntryPath: "codex-proxy",
				}},
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	signature, err := json.Marshal(catalog.CatalogSignatureEnvelopeV1{
		SchemaVersion: 1, Algorithm: "Ed25519", KeyID: catalog.OfficialKeyID,
		SignedAsset: catalog.SlimIndex, Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, index)),
	})
	if err != nil {
		t.Fatal(err)
	}
	release := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		const prefix = "/" + catalog.OfficialCatalogRepository + "/releases/latest/download/"
		switch r.URL.Path {
		case prefix + catalog.SlimIndex:
			_, _ = w.Write(index)
		case prefix + catalog.SlimSignature:
			_, _ = w.Write(signature)
		default:
			http.NotFound(w, r)
		}
	}))
	defer release.Close()

	failDownload := false
	catMgr := catalog.NewManager(catalog.ManagerOptions{
		AllowAnonymousSync:       true,
		AnonymousAPIBaseURL:      release.URL,
		AnonymousDownloadBaseURL: release.URL,
		AnonymousHTTPClient:      release.Client(),
		DataDir:                  dataDir,
		Verifier:                 catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{catalog.OfficialKeyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			if failDownload {
				return nil, catalog.ErrNetworkUnavailable
			}
			switch rawURL {
			case url081:
				return tar081, nil
			case url082:
				return tar082, nil
			default:
				return nil, catalog.ErrNetworkUnavailable
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *catalog.ManifestV4) (string, error) { return "2.3", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.3", nil },
	})

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:         db,
		Bus:        evBus,
		Supervisor: proxy.NewSupervisor(),
		Catalog:    catMgr,
		DataDir:    dataDir,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close(ctx)

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	type itemDTO struct {
		AvailableActions []string       `json:"availableActions"`
		PluginID         string         `json:"pluginId"`
		Status           string         `json:"status"`
		Version          *string        `json:"version"`
		SHA256           *string        `json:"sha256"`
		Error            map[string]any `json:"error"`
		Capabilities     struct {
			LaunchArgs bool `json:"launchArgs"`
		} `json:"capabilities"`
		Installation struct {
			State           string         `json:"state"`
			PreviousVersion *string        `json:"previousVersion"`
			SHA256          *string        `json:"sha256"`
			LatestSHA256    *string        `json:"latestSha256"`
			Operation       map[string]any `json:"operation"`
		} `json:"installation"`
	}
	fetchItem := func() itemDTO {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/proxies", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/proxies status=%d body=%s", rec.Code, rec.Body.String())
		}
		var resp struct {
			Catalog struct {
				Items []itemDTO `json:"items"`
			} `json:"catalog"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode GET /api/proxies: %v", err)
		}
		if len(resp.Catalog.Items) != 1 {
			t.Fatalf("expected 1 catalog item, got %d", len(resp.Catalog.Items))
		}
		return resp.Catalog.Items[0]
	}

	if catMgr.CurrentIndex() != nil {
		t.Fatal("expected a fresh profile")
	}
	syncRec := httptest.NewRecorder()
	mux.ServeHTTP(syncRec, httptest.NewRequest(http.MethodPost, "/api/proxies/sync", nil))
	if syncRec.Code != http.StatusOK {
		t.Fatalf("initial catalog sync: %d %s", syncRec.Code, syncRec.Body)
	}

	// 1. Before install: status=available, sha256=remote sha, launchArgs=true.
	it := fetchItem()
	if it.Installation.State != "not_installed" || !slices.Contains(it.AvailableActions, "install_proxy") {
		t.Fatalf("expected an on-demand install: %+v", it)
	}
	if it.Status != "available" || it.Version == nil || *it.Version != "0.8.1" {
		t.Fatalf("expected status=available version=0.8.1, got %+v", it)
	}
	if it.SHA256 == nil || *it.SHA256 != sha081 || !it.Capabilities.LaunchArgs {
		t.Fatalf("expected sha256=%s launchArgs=true, got %+v", sha081, it)
	}

	// 2. Network error during install sets status=error with structured error code.
	failDownload = true
	errRec := httptest.NewRecorder()
	mux.ServeHTTP(errRec, httptest.NewRequest(http.MethodPost, "/api/proxies/codex/install", nil))
	if errRec.Code != http.StatusBadGateway {
		t.Fatalf("expected HTTP 502 on offline install failure, got %d body=%s", errRec.Code, errRec.Body.String())
	}
	itErr := fetchItem()
	if itErr.Status != "error" || itErr.Error == nil || itErr.Error["code"] != "NETWORK_UNAVAILABLE" {
		t.Fatalf("expected status=error NETWORK_UNAVAILABLE, got %+v", itErr)
	}
	if itErr.Installation.Operation == nil || itErr.Installation.Operation["kind"] != "install" || itErr.Installation.Operation["startedAt"] == "" {
		t.Fatalf("expected operation.kind=install and non-empty startedAt, got %+v", itErr.Installation.Operation)
	}

	// 3. Install with NDJSON progress streaming succeeds and clears error state.
	failDownload = false
	subCh, unsub := evBus.Subscribe("proxy:status", 32)
	defer unsub()

	ndReq := httptest.NewRequest(http.MethodPost, "/api/proxies/codex/install", nil)
	ndReq.Header.Set("Accept", "application/x-ndjson")
	ndRec := httptest.NewRecorder()
	mux.ServeHTTP(ndRec, ndReq)
	if ndRec.Code != http.StatusOK {
		t.Fatalf("NDJSON install status=%d body=%s", ndRec.Code, ndRec.Body.String())
	}
	lines := bytes.Split(bytes.TrimSpace(ndRec.Body.Bytes()), []byte("\n"))
	if len(lines) < 3 {
		t.Fatalf("expected multiple NDJSON progress+result frames, got %d: %s", len(lines), ndRec.Body.String())
	}
	var lastFrame map[string]any
	if err := json.Unmarshal(lines[len(lines)-1], &lastFrame); err != nil || lastFrame["type"] != "result" || lastFrame["status"] != "installed" {
		t.Fatalf("expected final NDJSON result frame, got %s", string(lines[len(lines)-1]))
	}
	// Verify at least one proxy:status bus event was emitted.
	gotStatusEvent := false
	for len(subCh) > 0 {
		ev := <-subCh
		if ev.Topic == "proxy:status" {
			gotStatusEvent = true
		}
	}
	if !gotStatusEvent {
		t.Fatal("expected proxy:status event emitted on event bus during install")
	}

	itInstalled := fetchItem()
	if itInstalled.Status != "installed" || itInstalled.Version == nil || *itInstalled.Version != "0.8.1" {
		t.Fatalf("expected status=installed 0.8.1, got %+v", itInstalled)
	}
	if itInstalled.Installation.SHA256 == nil || *itInstalled.Installation.SHA256 != sha081 {
		t.Fatalf("expected installation.sha256=%s, got %+v", sha081, itInstalled.Installation)
	}

	// 4. Advance catalog to 0.8.2 -> status becomes update_available with new latestSha256.
	applySignedCatalogIndex(t, catMgr, priv, catalog.CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      catalog.OfficialSourceID,
		Sequence:      2,
		IssuedAt:      "2026-12-21T01:00:00Z",
		Plugins: []catalog.CompiledCatalogEntryV1{{
			PluginID:    "codex",
			DisplayName: "Codex",
			Tagline:     "OpenAI Codex sessions in Gian.",
			Stable: catalog.CatalogChannelEntry{
				PluginVersion: "0.8.2",
				ProtocolRange: ">=2.2 <3.0",
				ProcessScope:  "shared",
				Runtime:       &catalog.RuntimeRequirement{Kind: "none"},
				Manifest:      &catalog.DownloadAsset{URL: mfURL082, SHA256: catalog.ComputeSHA256Hex(mf082), Size: int64(len(mf082))},
				Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{
					plat: {URL: url082, SHA256: sha082, Size: int64(len(tar082))},
				},
			},
		}},
	})
	itUpdAvail := fetchItem()
	if !slices.Contains(itUpdAvail.AvailableActions, "update_proxy") {
		t.Fatalf("missing update action: %+v", itUpdAvail)
	}
	if itUpdAvail.Status != "update_available" || itUpdAvail.Installation.LatestSHA256 == nil || *itUpdAvail.Installation.LatestSHA256 != sha082 {
		t.Fatalf("expected status=update_available latestSha256=%s, got %+v", sha082, itUpdAvail)
	}

	// 5. Update to 0.8.2 via POST /api/proxies/codex/update.
	updRec := httptest.NewRecorder()
	mux.ServeHTTP(updRec, httptest.NewRequest(http.MethodPost, "/api/proxies/codex/update", nil))
	if updRec.Code != http.StatusOK {
		t.Fatalf("POST /api/proxies/codex/update status=%d body=%s", updRec.Code, updRec.Body.String())
	}
	itUpd := fetchItem()
	if itUpd.Status != "installed" || itUpd.Version == nil || *itUpd.Version != "0.8.2" || itUpd.SHA256 == nil || *itUpd.SHA256 != sha082 {
		t.Fatalf("expected installed 0.8.2 with sha256=%s, got %+v", sha082, itUpd)
	}
	if itUpd.Installation.PreviousVersion == nil || *itUpd.Installation.PreviousVersion != "0.8.1" {
		t.Fatalf("expected previousVersion=0.8.1 after update, got %+v", itUpd.Installation.PreviousVersion)
	}

	// 6. DELETE /api/proxies/codex cleanly uninstalls and returns structured receipt.
	delRec := httptest.NewRecorder()
	mux.ServeHTTP(delRec, httptest.NewRequest(http.MethodDelete, "/api/proxies/codex", nil))
	if delRec.Code != http.StatusOK {
		t.Fatalf("DELETE /api/proxies/codex status=%d body=%s", delRec.Code, delRec.Body.String())
	}
	var delResp struct {
		OK          bool `json:"ok"`
		Uninstalled bool `json:"uninstalled"`
		Receipt     struct {
			RemovedProxy bool `json:"removedProxy"`
		} `json:"receipt"`
	}
	if err := json.Unmarshal(delRec.Body.Bytes(), &delResp); err != nil || !delResp.OK || !delResp.Uninstalled || !delResp.Receipt.RemovedProxy {
		t.Fatalf("unexpected DELETE /api/proxies/codex body: %s", delRec.Body.String())
	}
	itAfterDel := fetchItem()
	if itAfterDel.Status != "available" || itAfterDel.Installation.State != "not_installed" {
		t.Fatalf("expected status=available after DELETE, got %+v", itAfterDel)
	}
}

func TestNewAgentTaglinesLeaveTheVendorBylineToTheClient(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	cat := catalog.NewManager(catalog.ManagerOptions{
		DataDir:  dir,
		Verifier: catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{catalog.OfficialKeyID: pub})),
	})
	idx := catalog.CatalogIndexV1{SchemaVersion: 1, SourceID: catalog.OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-18T10:00:00Z"}
	for _, id := range []string{"com.zhipu.zcode", "io.minimax.code", "works.earendil.pi"} {
		idx.Plugins = append(idx.Plugins, catalog.CompiledCatalogEntryV1{
			PluginID: id, DisplayName: id, Tagline: "Old description",
			Stable: catalog.CatalogChannelEntry{PluginVersion: "1.0.0", ProtocolRange: ">=2.2 <3.0", ProcessScope: "session", Runtime: &catalog.RuntimeRequirement{Kind: "none"}},
		})
	}
	applySignedCatalogIndex(t, cat, priv, idx)
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(dir, "test.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	mgr, err := NewManager(t.Context(), ManagerOptions{DB: db, Catalog: cat, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close(context.Background())
	_, items, proxies, plugins := mgr.buildProxyCatalogResponse(t.Context())
	if len(items) != 3 || len(proxies) != 3 || len(plugins) != 3 {
		t.Fatal("missing catalog entry")
	}
	for i, p := range plugins {
		if items[i]["tagline"] != "" || proxies[i]["tagline"] != "" || p.Tagline != "" {
			t.Errorf("list returned a tagline for %s", p.PluginID)
		}
		r := httptest.NewRequest(http.MethodGet, "/api/proxies/"+p.PluginID, nil)
		r.SetPathValue("pluginId", p.PluginID)
		rec := httptest.NewRecorder()
		mgr.handleGetProxy(rec, r)
		if rec.Code != 200 || bytes.Contains(rec.Body.Bytes(), []byte("Old description")) {
			t.Errorf("unexpected detail for %s: %s", p.PluginID, rec.Body.String())
		}
	}
	for _, p := range cat.CurrentIndex().Plugins {
		if p.Tagline != "Old description" {
			t.Fatal("signed catalog was modified")
		}
	}
}
