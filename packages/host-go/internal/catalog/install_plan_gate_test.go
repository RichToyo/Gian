package catalog

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func TestResolveInstallPlanEntry_BundledFallbackAndPrecedence(t *testing.T) {
	bundledDir := t.TempDir()
	bundledGo := filepath.Join(bundledDir, "codex-proxy")
	if err := os.WriteFile(bundledGo, []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatalf("write bundled Go proxy: %v", err)
	}
	bundledLegacy := filepath.Join(bundledDir, "proxy.mjs")
	if err := os.WriteFile(bundledLegacy, []byte("process.exit(1);\n"), 0o755); err != nil {
		t.Fatalf("write legacy bundled proxy: %v", err)
	}

	t.Run("falls back to bundled Go proxy when active catalog plugin is absent", func(t *testing.T) {
		mgr := NewManager(ManagerOptions{
			DataDir:             t.TempDir(),
			BundledProxyEntries: map[string]string{"codex": bundledGo},
		})
		entry, err := mgr.resolveInstallPlanEntry("codex")
		if err != nil {
			t.Fatalf("resolveInstallPlanEntry: %v", err)
		}
		if entry != bundledGo {
			t.Fatalf("expected bundled entry %q, got %q", bundledGo, entry)
		}

		// Verify defaultProductionInstallPlanGate proceeds past the missing-plugin check
		// and attempts the bootstrap handshake against the bundled binary.
		_, gateErr := mgr.defaultProductionInstallPlanGate(context.Background(), "codex", proxy.RuntimeInstallPlanParams{})
		if gateErr == nil {
			t.Fatal("expected fake bundled binary bootstrap handshake to fail")
		}
		if strings.Contains(gateErr.Error(), "active verified proxy plugin required") {
			t.Fatalf("expected gate to use bundled proxy fallback, got %v", gateErr)
		}
	})

	t.Run("rejects when neither active catalog plugin nor bundled Go proxy is present", func(t *testing.T) {
		mgr := NewManager(ManagerOptions{DataDir: t.TempDir()})
		if _, err := mgr.resolveInstallPlanEntry("codex"); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected os.ErrNotExist, got %v", err)
		}
	})

	t.Run("ignores legacy JS and missing bundled entries on fallback", func(t *testing.T) {
		mgr := NewManager(ManagerOptions{
			DataDir: t.TempDir(),
			BundledProxyEntries: map[string]string{
				"codex":  bundledLegacy,
				"claude": filepath.Join(bundledDir, "missing-cc-proxy"),
				"grok":   "relative/grok-proxy",
			},
		})
		for _, id := range []string{"codex", "claude", "grok"} {
			if _, err := mgr.resolveInstallPlanEntry(id); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("%s: expected os.ErrNotExist, got %v", id, err)
			}
		}
	})

	t.Run("fails closed when active.json is corrupted even if bundled proxy exists", func(t *testing.T) {
		dataDir := t.TempDir()
		pluginDir := filepath.Join(dataDir, "plugins", "codex")
		if err := os.MkdirAll(pluginDir, 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(pluginDir, "active.json"), []byte("{not-json"), 0o644); err != nil {
			t.Fatalf("write corrupt active.json: %v", err)
		}
		mgr := NewManager(ManagerOptions{
			DataDir:             dataDir,
			BundledProxyEntries: map[string]string{"codex": bundledGo},
		})
		_, err := mgr.resolveInstallPlanEntry("codex")
		if err == nil || errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected fail-closed corruption error, got %v", err)
		}
	})

	t.Run("honors ShouldPreferBundledProxy against active catalog installs", func(t *testing.T) {
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("keygen: %v", err)
		}
		installVersion := func(t *testing.T, version, entryName string) (*Manager, string) {
			t.Helper()
			plat := CurrentPlatform()
			logoBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00}
			mfBytes, err := json.Marshal(map[string]any{
				"schemaVersion": 4,
				"id":            "codex",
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
							"sha256":    ComputeSHA256Hex(logoBytes),
						},
					},
				},
			})
			if err != nil {
				t.Fatalf("marshal manifest: %v", err)
			}
			tarBytes := buildTestTarGz(t, []struct {
				name string
				body []byte
				mode int64
			}{
				{name: "manifest.json", body: mfBytes, mode: 0o644},
				{name: entryName, body: []byte("#!/bin/sh\nexit 0\n"), mode: 0o755},
				{name: "assets/logo.png", body: logoBytes, mode: 0o644},
			})
			dlURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v" + version + "/codex.tar.gz"
			mgr := NewManager(ManagerOptions{
				DataDir:             t.TempDir(),
				Verifier:            NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{OfficialKeyID: pub})),
				Fetcher:             func(_ context.Context, _ string, _ int64) ([]byte, error) { return tarBytes, nil },
				SelfTestGate:        func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.3", nil },
				BootstrapGate:       func(_ context.Context, _ string, _ string) (string, error) { return "2.3", nil },
				BundledProxyEntries: map[string]string{"codex": bundledGo},
			})
			idxBytes, _ := json.Marshal(CatalogIndexV1{
				SchemaVersion: 1,
				SourceID:      OfficialSourceID,
				Sequence:      1,
				IssuedAt:      "2026-12-18T00:00:00Z",
				Plugins: []CompiledCatalogEntryV1{{
					PluginID:    "codex",
					DisplayName: "Codex",
					Stable: CatalogChannelEntry{
						PluginVersion: version,
						ProtocolRange: ">=2.2 <3.0",
						ProcessScope:  "shared",
						Runtime:       &RuntimeRequirement{Kind: "none"},
						Manifest:      &DownloadAsset{URL: dlURL + ".manifest.json", SHA256: ComputeSHA256Hex(mfBytes), Size: int64(len(mfBytes))},
						Artifacts:     map[PlatformID]DownloadAsset{plat: {URL: dlURL, SHA256: ComputeSHA256Hex(tarBytes), Size: int64(len(tarBytes))}},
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
			if _, err := mgr.VerifyAndApplyCatalog(sigBytes, assetsBytes, map[string][]byte{CatalogIndexAssetName: idxBytes}); err != nil {
				t.Fatalf("VerifyAndApplyCatalog: %v", err)
			}
			st, err := mgr.InstallPluginFromCatalog(context.Background(), "codex", plat)
			if err != nil {
				t.Fatalf("InstallPluginFromCatalog: %v", err)
			}
			return mgr, st.EntryPath
		}

		// Stale legacy JS catalog install -> bundled Go wins.
		staleMgr, _ := installVersion(t, "0.4.6", "proxy.mjs")
		entry, err := staleMgr.resolveInstallPlanEntry("codex")
		if err != nil || entry != bundledGo {
			t.Fatalf("expected bundled Go proxy %q over stale .mjs, got %q (err=%v)", bundledGo, entry, err)
		}

		// Newer Go catalog install -> active catalog Go wins.
		newerMgr, catalogEntry := installVersion(t, "0.8.1", "codex-proxy")
		entry, err = newerMgr.resolveInstallPlanEntry("codex")
		if err != nil || entry != catalogEntry {
			t.Fatalf("expected newer catalog Go proxy %q, got %q (err=%v)", catalogEntry, entry, err)
		}
	})
}
