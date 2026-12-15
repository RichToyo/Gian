package catalog

import (
	"archive/tar"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestHostE2E03_ExtractLeadingDotSlashAndSecurityInvariants(t *testing.T) {
	t.Run("accepts standard tar dot-slash packed archive and preserves exec bit", func(t *testing.T) {
		archive := buildTarGz(t, []tarEntrySpec{
			{Name: "./", Mode: 0o700, Typeflag: tar.TypeDir},
			{Name: "./proxy.mjs", Body: []byte("#!/usr/bin/env node\nconsole.log('ok')\n"), Mode: 0o755, Typeflag: tar.TypeReg},
			{Name: "./manifest.json", Body: []byte(`{"id":"codex","version":"0.4.5"}`), Mode: 0o644, Typeflag: tar.TypeReg},
			{Name: "./nested/", Mode: 0o755, Typeflag: tar.TypeDir},
			{Name: "./nested/file.js", Body: []byte("export const v = 1;\n"), Mode: 0o644, Typeflag: tar.TypeReg},
		})
		dest := t.TempDir()
		if err := os.Chmod(dest, 0o755); err != nil {
			t.Fatalf("chmod dest: %v", err)
		}
		entries, err := ExtractPluginArchive(archive, dest)
		if err != nil {
			t.Fatalf("ExtractPluginArchive with ./ entries failed: %v", err)
		}
		if len(entries) != 3 {
			t.Fatalf("expected 3 file entries, got %d (%+v)", len(entries), entries)
		}
		// Root dir permissions must not be clobbered by the ./ tar entry.
		destInfo, err := os.Stat(dest)
		if err != nil {
			t.Fatalf("stat dest: %v", err)
		}
		if destInfo.Mode().Perm() != 0o755 {
			t.Fatalf("dest dir mode was clobbered: got %o want 0755", destInfo.Mode().Perm())
		}
		proxyInfo, err := os.Stat(filepath.Join(dest, "proxy.mjs"))
		if err != nil {
			t.Fatalf("stat proxy.mjs: %v", err)
		}
		if proxyInfo.Mode().Perm() != 0o755 {
			t.Fatalf("expected 0755 on ./proxy.mjs, got %o", proxyInfo.Mode().Perm())
		}
		nestedBytes, err := os.ReadFile(filepath.Join(dest, "nested", "file.js"))
		if err != nil {
			t.Fatalf("read nested/file.js: %v", err)
		}
		if string(nestedBytes) != "export const v = 1;\n" {
			t.Fatalf("unexpected nested/file.js content: %q", string(nestedBytes))
		}
	})

	t.Run("accepts bare dot root dir entry", func(t *testing.T) {
		archive := buildTarGz(t, []tarEntrySpec{
			{Name: ".", Mode: 0o755, Typeflag: tar.TypeDir},
			{Name: "./proxy.mjs", Body: []byte("ok"), Mode: 0o644, Typeflag: tar.TypeReg},
		})
		entries, err := ExtractPluginArchive(archive, t.TempDir())
		if err != nil {
			t.Fatalf("ExtractPluginArchive failed: %v", err)
		}
		if len(entries) != 1 || entries[0].Path != "proxy.mjs" {
			t.Fatalf("unexpected extracted entries: %+v", entries)
		}
	})

	t.Run("strictly rejects traversal, absolute, embedded dot, duplicate, symlink, hardlink, and fifo", func(t *testing.T) {
		badCases := []struct {
			name    string
			entries []tarEntrySpec
		}{
			{
				name:    "parent traversal",
				entries: []tarEntrySpec{{Name: "../escape", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "dot-slash parent traversal",
				entries: []tarEntrySpec{{Name: "./../escape", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "absolute path",
				entries: []tarEntrySpec{{Name: "/etc/passwd", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "dot-slash double slash absolute",
				entries: []tarEntrySpec{{Name: ".//etc/passwd", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "nested parent traversal",
				entries: []tarEntrySpec{{Name: "sub/../../escape", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "dot-slash nested parent traversal",
				entries: []tarEntrySpec{{Name: "./sub/../../escape", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "embedded dot segment",
				entries: []tarEntrySpec{{Name: "sub/./file.js", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "double leading dot-slash",
				entries: []tarEntrySpec{{Name: "././proxy.mjs", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "regular file named dot",
				entries: []tarEntrySpec{{Name: ".", Body: []byte("x"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name:    "forbidden install-receipt with dot-slash",
				entries: []tarEntrySpec{{Name: "./install-receipt.json", Body: []byte("{}"), Mode: 0o644, Typeflag: tar.TypeReg}},
			},
			{
				name: "duplicate path across bare and dot-slash",
				entries: []tarEntrySpec{
					{Name: "proxy.mjs", Body: []byte("a"), Mode: 0o644, Typeflag: tar.TypeReg},
					{Name: "./proxy.mjs", Body: []byte("b"), Mode: 0o644, Typeflag: tar.TypeReg},
				},
			},
			{
				name:    "symlink",
				entries: []tarEntrySpec{{Name: "./link", Mode: 0o777, Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd"}},
			},
			{
				name: "hardlink",
				entries: []tarEntrySpec{
					{Name: "./proxy.mjs", Body: []byte("a"), Mode: 0o644, Typeflag: tar.TypeReg},
					{Name: "./hard", Mode: 0o644, Typeflag: tar.TypeLink, Linkname: "proxy.mjs"},
				},
			},
			{
				name:    "fifo device",
				entries: []tarEntrySpec{{Name: "./pipe", Mode: 0o644, Typeflag: tar.TypeFifo}},
			},
		}

		for _, tc := range badCases {
			t.Run(tc.name, func(t *testing.T) {
				archive := buildTarGz(t, tc.entries)
				if _, err := ExtractPluginArchive(archive, t.TempDir()); !errors.Is(err, ErrPathTraversal) {
					t.Fatalf("%s: expected ErrPathTraversal, got %v", tc.name, err)
				}
			})
		}
	})
}

func TestHostE2E03_InstallAndUpgradeDotSlashPluginEndToEnd(t *testing.T) {
	ctx := context.Background()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	const testKeyID = "test-key-e2e03"
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}

	makePluginArchive := func(version string) (archiveBytes, manifestBytes []byte) {
		manifestObj := map[string]any{
			"schemaVersion": 4,
			"id":            "codex",
			"displayName":   "Codex",
			"pluginVersion": version,
			"protocol":      map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
			"process":       map[string]any{"scope": "session"},
			"entry":         "proxy.mjs",
			"branding": map[string]any{
				"logo": map[string]any{
					"light": map[string]any{"path": "assets/light.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(pngBytes)},
				},
			},
			"runtime": map[string]any{"kind": "external", "id": "codex", "displayName": "Codex CLI", "verifiedVersions": []string{"1.0.0"}},
		}
		manifestBytes, _ = json.Marshal(manifestObj)
		archiveBytes = buildTarGz(t, []tarEntrySpec{
			{Name: "./", Mode: 0o755, Typeflag: tar.TypeDir},
			{Name: "./manifest.json", Body: manifestBytes, Mode: 0o644, Typeflag: tar.TypeReg},
			{Name: "./proxy.mjs", Body: []byte("#!/usr/bin/env node\nconsole.log('" + version + "')\n"), Mode: 0o755, Typeflag: tar.TypeReg},
			{Name: "./assets/", Mode: 0o755, Typeflag: tar.TypeDir},
			{Name: "./assets/light.png", Body: pngBytes, Mode: 0o644, Typeflag: tar.TypeReg},
		})
		return archiveBytes, manifestBytes
	}

	arcV1, mfV1 := makePluginArchive("0.4.4")
	arcV2, mfV2 := makePluginArchive("0.4.5")
	urlV1 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-0.4.4/codex.tar.gz"
	urlV2 := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-0.4.5/codex.tar.gz"

	mgr := NewManager(ManagerOptions{
		DataDir:  t.TempDir(),
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{testKeyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case urlV1:
				return arcV1, nil
			case urlV2:
				return arcV2, nil
			default:
				return nil, errors.New("unexpected fetch url: " + rawURL)
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
	})

	applyCatalog := func(seq int, version, dlURL string, arc, mf []byte) {
		t.Helper()
		idx := CatalogIndexV1{
			SchemaVersion: 1,
			SourceID:      OfficialSourceID,
			Sequence:      seq,
			IssuedAt:      "2026-12-14T00:00:00Z",
			Plugins: []CompiledCatalogEntryV1{{
				PluginID:    "codex",
				DisplayName: "Codex",
				Stable: CatalogChannelEntry{
					PluginVersion: version,
					ProtocolRange: ">=2.2.0 <3.0.0",
					ProcessScope:  "session",
					Runtime:       &RuntimeRequirement{Kind: "external", ID: "codex", DisplayName: "Codex CLI", VerifiedVersions: []string{"1.0.0"}},
					Manifest:      &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v" + version + "/manifest.json", SHA256: ComputeSHA256Hex(mf), Size: int64(len(mf))},
					Artifacts: map[PlatformID]DownloadAsset{
						CurrentPlatform(): {URL: dlURL, SHA256: ComputeSHA256Hex(arc), Size: int64(len(arc))},
					},
				},
			}},
		}
		idxB, _ := json.Marshal(idx)
		manB, _ := json.Marshal(CatalogAssetManifestV1{
			SchemaVersion: 1,
			Files: []CatalogAssetEntry{{
				Path:   CatalogIndexAssetName,
				SHA256: ComputeSHA256Hex(idxB),
				Size:   int64(len(idxB)),
			}},
		})
		sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{
			SchemaVersion: 1,
			Algorithm:     "Ed25519",
			KeyID:         testKeyID,
			SignedAsset:   OfficialSignedAssetName,
			Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, manB)),
		})
		if _, err := mgr.VerifyAndApplyCatalog(sigB, manB, map[string][]byte{CatalogIndexAssetName: idxB}); err != nil {
			t.Fatalf("VerifyAndApplyCatalog(seq=%d): %v", seq, err)
		}
	}

	applyCatalog(90, "0.4.4", urlV1, arcV1, mfV1)
	st1, err := mgr.InstallPluginFromCatalog(ctx, "codex", CurrentPlatform())
	if err != nil {
		t.Fatalf("install codex@0.4.4 from ./ tarball: %v", err)
	}
	if st1.Version != "0.4.4" {
		t.Fatalf("expected active version 0.4.4, got %+v", st1)
	}

	applyCatalog(91, "0.4.5", urlV2, arcV2, mfV2)
	st2, err := mgr.InstallPluginFromCatalog(ctx, "codex", CurrentPlatform())
	if err != nil {
		t.Fatalf("upgrade codex@0.4.5 from ./ tarball: %v", err)
	}
	if st2.Version != "0.4.5" {
		t.Fatalf("expected active version 0.4.5 after upgrade, got %+v", st2)
	}
	if len(st2.Previous) == 0 || st2.Previous[0].Version != "0.4.4" {
		t.Fatalf("expected previous version 0.4.4 after upgrade, got %+v", st2.Previous)
	}

	// Verify rollback from 0.4.5 back to 0.4.4 succeeds cleanly too.
	st3, err := mgr.RollbackPlugin(ctx, "codex")
	if err != nil {
		t.Fatalf("rollback codex from 0.4.5 to 0.4.4: %v", err)
	}
	if st3.Version != "0.4.4" {
		t.Fatalf("expected active version 0.4.4 after rollback, got %+v", st3)
	}
}
