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
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestZCodeVersionDoesNotEnableMissingBundledFallback(t *testing.T) {
	for _, id := range []string{"zcode", "com.zhipu.zcode"} {
		if BundledProxyVersion(id) != "0.8.3" {
			t.Fatalf("unexpected version for %s", id)
		}
		active := &PluginInstallState{EntryPath: "legacy.mjs"}
		if prefer, _ := ShouldPreferBundledProxy(active, "", id); prefer {
			t.Fatalf("unexpected bundled fallback for %s", id)
		}
	}
}

func buildTestTarGz(t *testing.T, entries []struct {
	name string
	body []byte
	mode int64
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	for _, e := range entries {
		mode := e.mode
		if mode == 0 {
			mode = 0o644
		}
		if err := tw.WriteHeader(&tar.Header{
			Name:     e.name,
			Mode:     mode,
			Size:     int64(len(e.body)),
			Typeflag: tar.TypeReg,
			Format:   tar.FormatUSTAR,
		}); err != nil {
			t.Fatalf("write tar header %s: %v", e.name, err)
		}
		if _, err := tw.Write(e.body); err != nil {
			t.Fatalf("write tar body %s: %v", e.name, err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	return buf.Bytes()
}

func TestManifestV4_GoNativeBinaryEntriesAndWindowsExeGuard(t *testing.T) {
	logoBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00}
	logoSHA := ComputeSHA256Hex(logoBytes)

	makeManifest := func(entry string) []byte {
		raw, _ := json.Marshal(map[string]any{
			"schemaVersion": 4,
			"id":            "codex",
			"displayName":   "Codex",
			"pluginVersion": "0.4.7",
			"entry":         entry,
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
		return raw
	}

	// 1. Extensionless Go binary and Windows .exe binary entries MUST be accepted.
	for _, entry := range []string{"codex-proxy", "codex-proxy.exe", "proxy.mjs"} {
		m, err := ParseAndValidateManifestV4(makeManifest(entry), nil)
		if err != nil {
			t.Fatalf("expected entry %q to pass ParseAndValidateManifestV4, got %v", entry, err)
		}
		if m.Entry != entry {
			t.Fatalf("expected entry %q, got %q", entry, m.Entry)
		}
	}

	// 2. Traversal, subdirectory, and native library entries MUST still be rejected.
	for _, bad := range []string{"../codex-proxy", "bin/codex-proxy", "codex.dll", "codex.dylib", "codex.so", "codex.node", ".git", ""} {
		if _, err := ParseAndValidateManifestV4(makeManifest(bad), nil); !errors.Is(err, ErrInvalidManifest) {
			t.Fatalf("expected bad entry %q to fail with ErrInvalidManifest, got %v", bad, err)
		}
	}

	// 3. ExtractPluginArchive + VerifyPluginFilesAgainstManifest accepts macOS/Linux Go binary and preserves exec bit.
	unixManifestBytes := makeManifest("codex-proxy")
	unixTar := buildTestTarGz(t, []struct {
		name string
		body []byte
		mode int64
	}{
		{name: "codex-proxy", body: []byte("#!/bin/sh\necho ok\n"), mode: 0o755},
		{name: "assets/logo.png", body: logoBytes, mode: 0o644},
		{name: "manifest.json", body: unixManifestBytes, mode: 0o644},
	})
	unixDest := t.TempDir()
	unixFiles, err := ExtractPluginArchive(unixTar, unixDest)
	if err != nil {
		t.Fatalf("ExtractPluginArchive unix Go binary: %v", err)
	}
	unixManifest, err := ParseAndValidateManifestV4(unixManifestBytes, nil)
	if err != nil {
		t.Fatalf("ParseAndValidateManifestV4 unix: %v", err)
	}
	if err := VerifyPluginFilesAgainstManifest(unixFiles, unixManifest); err != nil {
		t.Fatalf("VerifyPluginFilesAgainstManifest unix: %v", err)
	}
	info, err := os.Stat(filepath.Join(unixDest, "codex-proxy"))
	if err != nil {
		t.Fatalf("stat extracted unix binary: %v", err)
	}
	if info.Mode().Perm()&0o111 == 0 {
		t.Fatalf("expected exec bit preserved on extracted Go binary, got mode %04o", info.Mode().Perm())
	}

	// 4. Windows .exe entrypoint is accepted when matching manifest.Entry, but stray .exe files are rejected!
	winManifestBytes := makeManifest("codex-proxy.exe")
	winTar := buildTestTarGz(t, []struct {
		name string
		body []byte
		mode int64
	}{
		{name: "codex-proxy.exe", body: []byte("MZfake-pe"), mode: 0o755},
		{name: "assets/logo.png", body: logoBytes, mode: 0o644},
		{name: "manifest.json", body: winManifestBytes, mode: 0o644},
	})
	winDest := t.TempDir()
	winFiles, err := ExtractPluginArchive(winTar, winDest)
	if err != nil {
		t.Fatalf("ExtractPluginArchive win32 Go binary: %v", err)
	}
	winManifest, err := ParseAndValidateManifestV4(winManifestBytes, nil)
	if err != nil {
		t.Fatalf("ParseAndValidateManifestV4 win32: %v", err)
	}
	if err := VerifyPluginFilesAgainstManifest(winFiles, winManifest); err != nil {
		t.Fatalf("VerifyPluginFilesAgainstManifest win32: %v", err)
	}

	// Stray top-level .exe alongside manifest.Entry MUST fail VerifyPluginFilesAgainstManifest.
	strayExeFiles := append([]ReceiptFileEntry{}, winFiles...)
	strayExeFiles = append(strayExeFiles, ReceiptFileEntry{Path: "stray.exe", SHA256: ComputeSHA256Hex([]byte("x")), Size: 1})
	if err := VerifyPluginFilesAgainstManifest(strayExeFiles, winManifest); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected stray top-level .exe rejected with ErrPathTraversal, got %v", err)
	}

	// Nested .exe inside a subdirectory MUST fail during ExtractPluginArchive immediately.
	nestedExeTar := buildTestTarGz(t, []struct {
		name string
		body []byte
		mode int64
	}{
		{name: "bin/evil.exe", body: []byte("MZ"), mode: 0o755},
		{name: "manifest.json", body: winManifestBytes, mode: 0o644},
	})
	if _, err := ExtractPluginArchive(nestedExeTar, t.TempDir()); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected nested .exe rejected during extraction, got %v", err)
	}
}

func TestCompareSemverAndShouldPreferBundledProxy(t *testing.T) {
	if c, ok := CompareSemver("0.4.7", "0.4.6"); !ok || c <= 0 {
		t.Fatalf("expected 0.4.7 > 0.4.6, got c=%d ok=%v", c, ok)
	}
	if c, ok := CompareSemver("0.4.6", "0.4.6"); !ok || c != 0 {
		t.Fatalf("expected 0.4.6 == 0.4.6, got c=%d ok=%v", c, ok)
	}
	if c, ok := CompareSemver("0.4.6-rc.1", "0.4.6"); !ok || c >= 0 {
		t.Fatalf("expected 0.4.6-rc.1 < 0.4.6, got c=%d ok=%v", c, ok)
	}
	if _, ok := CompareSemver("0.8.0-bundled", "0.4.6"); !ok {
		t.Fatalf("0.8.0-bundled is valid semver prerelease, expected ok=true")
	}

	bundledGo := "/Applications/Gian.app/Contents/Resources/proxies-bin/codex-proxy"

	// 1. Stale 0.7 TS .mjs catalog install of <= version MUST be superseded by bundled Go proxy.
	prefer, reason := ShouldPreferBundledProxy(&PluginInstallState{
		PluginID:  "codex",
		Version:   "0.8.3",
		EntryPath: "/Users/me/.gian/plugins/codex/0.8.3/abc/proxy.mjs",
	}, bundledGo, "codex")
	if !prefer || reason == "" {
		t.Fatalf("expected bundled Go proxy to supersede stale .mjs plugin, got prefer=%v reason=%q", prefer, reason)
	}

	// 2. Older native Go catalog install (without rollback) MUST be superseded by newer bundled Go proxy.
	prefer, _ = ShouldPreferBundledProxy(&PluginInstallState{
		PluginID:   "codex",
		Version:    "0.7.9",
		EntryPath:  "/Users/me/.gian/plugins/codex/0.7.9/abc/codex-proxy",
		RolledBack: false,
	}, bundledGo, "codex")
	if !prefer {
		t.Fatal("expected bundled Go proxy (0.8.3) to supersede older non-rolled-back catalog Go proxy (0.7.9)")
	}

	// 3. Explicit user rollback to older native Go proxy MUST be honored.
	prefer, _ = ShouldPreferBundledProxy(&PluginInstallState{
		PluginID:   "codex",
		Version:    "0.7.9",
		EntryPath:  "/Users/me/.gian/plugins/codex/0.7.9/abc/codex-proxy",
		RolledBack: true,
	}, bundledGo, "codex")
	if prefer {
		t.Fatal("expected explicit user rollback to older native Go proxy to be honored")
	}

	// 4. Newer native Go catalog install MUST take precedence over bundled Go proxy.
	prefer, _ = ShouldPreferBundledProxy(&PluginInstallState{
		PluginID:  "codex",
		Version:   "0.8.4",
		EntryPath: "/Users/me/.gian/plugins/codex/0.8.4/abc/codex-proxy",
	}, bundledGo, "codex")
	if prefer {
		t.Fatal("expected newer catalog Go proxy (0.8.4) to take precedence over bundled Go proxy (0.8.3)")
	}
}

// Helper sanity check for signed catalog generation in tests.
func TestSignedCatalogBundleHelperCompiles(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen key: %v", err)
	}
	v := NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{OfficialKeyID: pub}))
	idxBytes, _ := json.Marshal(CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      OfficialSourceID,
		Sequence:      1,
		IssuedAt:      "2026-12-16T00:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID:    "codex",
			DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "0.4.7",
				ProtocolRange: ">=2.2 <3.0",
				ProcessScope:  "shared",
				Runtime:       &RuntimeRequirement{Kind: "none"},
				Artifacts: map[PlatformID]DownloadAsset{
					PlatformDarwinArm64: {
						URL:    "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.4.7/gian-proxy-codex-0.4.7-darwin-arm64.tar.gz",
						SHA256: ComputeSHA256Hex([]byte("archive")),
					},
				},
			},
		}},
	})
	assetsBytes, _ := json.Marshal(CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files: []CatalogAssetEntry{{
			Path:   CatalogIndexAssetName,
			SHA256: ComputeSHA256Hex(idxBytes),
			Size:   int64(len(idxBytes)),
		}},
	})
	sigBytes, _ := json.Marshal(CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         OfficialKeyID,
		SignedAsset:   OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, assetsBytes)),
	})
	if _, err := v.VerifyBundle(sigBytes, assetsBytes, map[string][]byte{CatalogIndexAssetName: idxBytes}, 0); err != nil {
		t.Fatalf("VerifyBundle: %v", err)
	}
}

func TestBuildProxyArtifactsScript_PassesCatalogValidatorEndToEnd(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("go not installed")
	}
	repoRoot, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	scriptPath := filepath.Join(repoRoot, "scripts", "build-proxy-artifacts.mjs")
	if _, err := os.Stat(scriptPath); err != nil {
		t.Skipf("build-proxy-artifacts.mjs not found at %s", scriptPath)
	}

	outDir := t.TempDir()
	hostPlat := CurrentPlatform()
	platforms := string(hostPlat)
	if hostPlat != PlatformWin32X64 {
		platforms += ",win32-x64"
	}

	cmd := exec.Command("node", scriptPath, "--plugin", "codex", "--platform", platforms, "--output", outDir)
	cmd.Dir = repoRoot
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build-proxy-artifacts.mjs failed: %v\n%s", err, string(out))
	}

	// Validate every generated tarball (both host platform and win32-x64) with Go Host's catalog validator.
	for _, plat := range []PlatformID{hostPlat, PlatformWin32X64} {
		archivePath := filepath.Join(outDir, "gian-proxy-codex-0.8.3-"+string(plat)+".tar.gz")
		manifestPath := archivePath + ".manifest.json"
		archiveBytes, err := os.ReadFile(archivePath)
		if err != nil {
			t.Fatalf("read archive %s: %v", archivePath, err)
		}
		manifestBytes, err := os.ReadFile(manifestPath)
		if err != nil {
			t.Fatalf("read manifest %s: %v", manifestPath, err)
		}
		destDir := t.TempDir()
		files, err := ExtractPluginArchive(archiveBytes, destDir)
		if err != nil {
			t.Fatalf("ExtractPluginArchive(%s): %v", plat, err)
		}
		manifest, err := ParseAndValidateManifestV4(manifestBytes, nil)
		if err != nil {
			t.Fatalf("ParseAndValidateManifestV4(%s): %v", plat, err)
		}
		if err := VerifyPluginFilesAgainstManifest(files, manifest); err != nil {
			t.Fatalf("VerifyPluginFilesAgainstManifest(%s): %v", plat, err)
		}
		if err := VerifyManifestAssetsOnDisk(destDir, manifest); err != nil {
			t.Fatalf("VerifyManifestAssetsOnDisk(%s): %v", plat, err)
		}
		if plat == PlatformWin32X64 && manifest.Entry != "codex-proxy.exe" {
			t.Fatalf("expected win32-x64 entry codex-proxy.exe, got %q", manifest.Entry)
		}
		if plat != PlatformWin32X64 && manifest.Entry != "codex-proxy" {
			t.Fatalf("expected %s entry codex-proxy, got %q", plat, manifest.Entry)
		}
	}

	// End-to-end production InstallPluginFromCatalog (real SelfTestGate + real BootstrapGate!) on host platform tarball.
	archivePath := filepath.Join(outDir, "gian-proxy-codex-0.8.3-"+string(hostPlat)+".tar.gz")
	archiveBytes, _ := os.ReadFile(archivePath)
	manifestBytes, _ := os.ReadFile(archivePath + ".manifest.json")
	dlURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v0.8.3/gian-proxy-codex-0.8.3-" + string(hostPlat) + ".tar.gz"

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen key: %v", err)
	}
	catMgr := NewManager(ManagerOptions{
		DataDir:  t.TempDir(),
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{OfficialKeyID: pub})),
		Fetcher: func(_ context.Context, _ string, _ int64) ([]byte, error) {
			return archiveBytes, nil
		},
		// Intentionally nil SelfTestGate and BootstrapGate so real production gates execute the Go binary!
	})
	idxBytes, _ := json.Marshal(CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      OfficialSourceID,
		Sequence:      1,
		IssuedAt:      "2026-12-16T09:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID:    "codex",
			DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "0.8.3",
				ProtocolRange: ">=2.2 <3.0",
				ProcessScope:  "shared",
				Runtime: &RuntimeRequirement{
					Kind:             "external",
					ID:               "codex",
					DisplayName:      "Codex CLI",
					VerifiedVersions: []string{"0.180.0"},
				},
				Manifest: &DownloadAsset{URL: dlURL + ".manifest.json", SHA256: ComputeSHA256Hex(manifestBytes), Size: int64(len(manifestBytes))},
				Artifacts: map[PlatformID]DownloadAsset{
					hostPlat: {URL: dlURL, SHA256: ComputeSHA256Hex(archiveBytes), Size: int64(len(archiveBytes))},
				},
			},
		}},
	})
	assetsBytes, _ := json.Marshal(CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files: []CatalogAssetEntry{{
			Path:   CatalogIndexAssetName,
			SHA256: ComputeSHA256Hex(idxBytes),
			Size:   int64(len(idxBytes)),
		}},
	})
	sigBytes, _ := json.Marshal(CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         OfficialKeyID,
		SignedAsset:   OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, assetsBytes)),
	})
	if _, err := catMgr.VerifyAndApplyCatalog(sigBytes, assetsBytes, map[string][]byte{CatalogIndexAssetName: idxBytes}); err != nil {
		t.Fatalf("VerifyAndApplyCatalog: %v", err)
	}
	st, err := catMgr.InstallPluginFromCatalog(context.Background(), "codex", hostPlat)
	if err != nil {
		t.Fatalf("production InstallPluginFromCatalog on Go proxy tarball failed: %v", err)
	}
	if st.Version != "0.8.3" || filepath.Base(st.EntryPath) != "codex-proxy" {
		t.Fatalf("unexpected installed Go proxy state: %+v", st)
	}
	if _, err := catMgr.ActivePlugin("codex"); err != nil {
		t.Fatalf("ActivePlugin after Go proxy install failed: %v", err)
	}
}
