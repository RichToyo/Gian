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
		"runtime":       map[string]any{"kind": "none"},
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
	t.Setenv("GIAN_RELEASE_VERSION", "0.8.1")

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

	tar047, mf047 := buildSignedPluginTarGz(t, "codex", "0.4.7", "codex-proxy")
	tar048, mf048 := buildSignedPluginTarGz(t, "codex", "0.4.8", "codex-proxy")
	url047 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.4.7/gian-proxy-codex-0.4.7-darwin-arm64.tar.gz"
	url048 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.4.8/gian-proxy-codex-0.4.8-darwin-arm64.tar.gz"
	mfURL047 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.4.7/gian-proxy-codex-0.4.7-darwin-arm64.tar.gz.manifest.json"
	mfURL048 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.4.8/gian-proxy-codex-0.4.8-darwin-arm64.tar.gz.manifest.json"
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

	// Seed catalog sequence 1 with codex 0.4.7 (newer than bundled 0.4.6) + an extra non-bundled plugin.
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
					PluginVersion: "0.4.7",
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
		PluginID      string `json:"pluginId"`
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

	// 1. GET /api/proxies returns real bundled versions, updateAvailable=true, update_proxy action, hostVersions=["0.8.1"], and extra catalog plugin.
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
	if !slices.Equal(codexItem.Compatibility.HostVersions, []string{"0.8.1"}) {
		t.Fatalf("expected hostVersions=[0.8.1], got %v", codexItem.Compatibility.HostVersions)
	}
	if codexItem.Installation.InstalledVersion == nil || *codexItem.Installation.InstalledVersion != "0.4.6" {
		t.Fatalf("expected bundled codex installedVersion=0.4.6, got %v", codexItem.Installation.InstalledVersion)
	}
	if codexItem.Installation.LatestVersion == nil || *codexItem.Installation.LatestVersion != "0.4.7" {
		t.Fatalf("expected codex latestVersion=0.4.7, got %v", codexItem.Installation.LatestVersion)
	}
	if !codexItem.Installation.UpdateAvailable {
		t.Fatal("expected codex updateAvailable=true when catalog 0.4.7 > bundled 0.4.6")
	}
	if codexItem.Installation.LatestReleasedAt == nil || *codexItem.Installation.LatestReleasedAt != "2026-12-16T08:00:00Z" {
		t.Fatalf("expected latestReleasedAt populated from catalog issuedAt, got %v", codexItem.Installation.LatestReleasedAt)
	}
	if !slices.Contains(codexItem.AvailableActions, "update_proxy") {
		t.Fatalf("expected update_proxy in availableActions, got %v", codexItem.AvailableActions)
	}

	agyItem := findItem(listResp.Catalog.Items, "io.gian.antigravity")
	if agyItem == nil || agyItem.Installation.InstalledVersion == nil || *agyItem.Installation.InstalledVersion != "0.1.11" {
		t.Fatalf("expected antigravity bundled version 0.1.11, got %+v", agyItem)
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

	// 3. POST /api/proxies/codex/install installs 0.4.7 AND calls StopPluginClients (bumping pluginGen["codex"]).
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

	// 4. Advance catalog to 0.4.8, run POST /api/proxies/codex/update, verify StopPluginClients AND rollback_proxy/uninstall_proxy actions!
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
				PluginVersion: "0.4.8",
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
	if codexUpd == nil || codexUpd.Installation.InstalledVersion == nil || *codexUpd.Installation.InstalledVersion != "0.4.8" {
		t.Fatalf("expected codex installedVersion=0.4.8, got %+v", codexUpd)
	}
	if codexUpd.Installation.UpdateAvailable {
		t.Fatal("expected updateAvailable=false after updating to latest 0.4.8")
	}
	if !slices.Contains(codexUpd.AvailableActions, "rollback_proxy") || !slices.Contains(codexUpd.AvailableActions, "uninstall_proxy") {
		t.Fatalf("expected rollback_proxy and uninstall_proxy in availableActions, got %v", codexUpd.AvailableActions)
	}

	// 5. POST /api/proxies/codex/rollback restores 0.4.7 AND calls StopPluginClients!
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
