package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func installSignedTestPlugin(
	t *testing.T,
	dataDir string,
	pub ed25519.PublicKey,
	priv ed25519.PrivateKey,
	seq int,
	pluginID string,
	version string,
	entryName string,
) *catalog.Manager {
	t.Helper()
	logoBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00}
	logoSHA := catalog.ComputeSHA256Hex(logoBytes)
	manifestBytes, _ := json.Marshal(map[string]any{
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
		_ = tw.WriteHeader(&tar.Header{Name: f.name, Mode: f.mode, Size: int64(len(f.body)), Typeflag: tar.TypeReg, Format: tar.FormatUSTAR})
		_, _ = tw.Write(f.body)
	}
	_ = tw.Close()
	_ = gzw.Close()
	tarBytes := buf.Bytes()

	plat := catalog.CurrentPlatform()
	dlURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v" + version + "/gian-proxy-codex-" + version + ".tar.gz"
	mfURL := dlURL + ".manifest.json"

	catMgr := catalog.NewManager(catalog.ManagerOptions{
		DataDir:  dataDir,
		Verifier: catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{catalog.OfficialKeyID: pub})),
		Fetcher: func(_ context.Context, _ string, _ int64) ([]byte, error) {
			return tarBytes, nil
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *catalog.ManifestV4) (string, error) { return "2.3", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.3", nil },
	})

	idxBytes, _ := json.Marshal(catalog.CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      catalog.OfficialSourceID,
		Sequence:      seq,
		IssuedAt:      "2026-12-16T08:00:00Z",
		Plugins: []catalog.CompiledCatalogEntryV1{{
			PluginID:    pluginID,
			DisplayName: "Codex",
			Stable: catalog.CatalogChannelEntry{
				PluginVersion: version,
				ProtocolRange: ">=2.2 <3.0",
				ProcessScope:  "shared",
				Runtime:       &catalog.RuntimeRequirement{Kind: "none"},
				Manifest:      &catalog.DownloadAsset{URL: mfURL, SHA256: catalog.ComputeSHA256Hex(manifestBytes), Size: int64(len(manifestBytes))},
				Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{
					plat: {URL: dlURL, SHA256: catalog.ComputeSHA256Hex(tarBytes)},
				},
			},
		}},
	})
	assetsBytes, _ := json.Marshal(catalog.CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files: []catalog.CatalogAssetEntry{{
			Path:   catalog.CatalogIndexAssetName,
			SHA256: catalog.ComputeSHA256Hex(idxBytes),
			Size:   int64(len(idxBytes)),
		}},
	})
	sigBytes, _ := json.Marshal(catalog.CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         catalog.OfficialKeyID,
		SignedAsset:   catalog.OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, assetsBytes)),
	})
	if _, err := catMgr.VerifyAndApplyCatalog(sigBytes, assetsBytes, map[string][]byte{
		catalog.CatalogIndexAssetName: idxBytes,
	}); err != nil {
		t.Fatalf("VerifyAndApplyCatalog: %v", err)
	}
	if _, err := catMgr.InstallPluginFromCatalog(context.Background(), pluginID, plat); err != nil {
		t.Fatalf("InstallPluginFromCatalog: %v", err)
	}
	return catMgr
}

func TestWireM2_StaleTSPluginCannotDowngradeBundledGoProxy(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen key: %v", err)
	}

	bundledBin := filepath.Join(t.TempDir(), "codex-proxy")
	if err := os.WriteFile(bundledBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write bundled bin: %v", err)
	}
	fakeNode := filepath.Join(t.TempDir(), "node")
	if err := os.WriteFile(fakeNode, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write fake node: %v", err)
	}

	cfg := config.Config{
		DataDir:        dataDir,
		NodeBin:        fakeNode,
		ReleaseVersion: "0.8.1",
		ManagedPlugins: true,
	}

	// 1. Stale 0.7 TS plugin (proxy.mjs @ 0.4.6) installed in ~/.gian/plugins/codex MUST NOT downgrade bundled Go binary (0.4.6)!
	catMgr := installSignedTestPlugin(t, dataDir, pub, priv, 1, "codex", "0.4.6", "proxy.mjs")
	spawner := makeProductionProxySpawnerWithLocal(cfg, db, catMgr, map[string]string{"codex": bundledBin}, nil, nil)
	spec, err := spawner(ctx, storage.Session{ID: "s1", Executor: "codex"}, t.TempDir())
	if err != nil {
		t.Fatalf("spawner with stale .mjs: %v", err)
	}
	if spec.Command != bundledBin || len(spec.Args) != 0 {
		t.Fatalf("expected bundled Go proxy %q to win over stale .mjs catalog plugin, got cmd=%q args=%v", bundledBin, spec.Command, spec.Args)
	}

	// 2. Newer native Go proxy binary (codex-proxy @ 0.4.7) installed via Catalog MUST override bundled Go binary (0.4.6)!
	catMgr = installSignedTestPlugin(t, dataDir, pub, priv, 2, "codex", "0.4.7", "codex-proxy")
	spawner = makeProductionProxySpawnerWithLocal(cfg, db, catMgr, map[string]string{"codex": bundledBin}, nil, nil)
	spec, err = spawner(ctx, storage.Session{ID: "s2", Executor: "codex"}, t.TempDir())
	if err != nil {
		t.Fatalf("spawner with newer Go catalog plugin: %v", err)
	}
	if spec.Command == bundledBin || !strings.HasSuffix(spec.Command, "codex-proxy") || !strings.Contains(spec.Command, filepath.Join("plugins", "codex", "0.4.7")) {
		t.Fatalf("expected newer catalog Go binary 0.4.7 to win over bundled 0.4.6, got cmd=%q args=%v", spec.Command, spec.Args)
	}
}
