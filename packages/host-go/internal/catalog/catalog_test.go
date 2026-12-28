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
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func buildSignedCatalogBundle(t *testing.T, priv ed25519.PrivateKey, keyID string, seq int, runtimeArchiveSHA string) (sigBytes, assetsBytes []byte, files map[string][]byte) {
	t.Helper()
	if runtimeArchiveSHA == "" {
		runtimeArchiveSHA = ComputeSHA256Hex([]byte("placeholder-runtime"))
	}
	idx := CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      OfficialSourceID,
		Sequence:      seq,
		IssuedAt:      "2026-12-13T08:00:00Z",
		Plugins: []CompiledCatalogEntryV1{
			{
				PluginID:    "codex",
				DisplayName: "Codex",
				Stable: CatalogChannelEntry{
					PluginVersion: "0.4.5",
					ProtocolRange: "^2.2 || ^2.3",
					ProcessScope:  "shared",
					Runtime: &RuntimeRequirement{
						Kind:             "external",
						ID:               "codex",
						DisplayName:      "Codex CLI",
						VerifiedVersions: []string{"0.1.0"},
					},
					Artifacts: map[PlatformID]DownloadAsset{
						PlatformDarwinArm64: {
							URL:    "https://github.com/RichToyo/Gian-Proxies/releases/download/codex-0.4.5/codex-darwin-arm64.tar.gz",
							SHA256: ComputeSHA256Hex([]byte("placeholder")),
							Size:   11,
						},
					},
					Combination: &CertifiedRuntimeCombination{
						GenerationID: "gen-codex-0.1.0",
						Certificate: ManagedRuntimeCertificate{
							ID:     "cert-codex-1",
							SHA256: ComputeSHA256Hex([]byte("cert")),
						},
						Runtime: &ManagedRuntimeDistribution{
							Kind:      "native-binary",
							RuntimeID: "codex",
							Version:   "0.1.0",
							Asset: &DownloadAsset{
								URL:    "https://github.com/openai/codex/releases/download/v0.1.0/codex-darwin-arm64.tar.gz",
								SHA256: runtimeArchiveSHA,
								Size:   1024,
							},
							Format:            "tar.gz",
							EntryRelativePath: "bin/codex",
						},
						Companions: []RuntimeCompanion{},
					},
				},
			},
		},
	}
	idxBytes, err := json.Marshal(idx)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	files = map[string][]byte{
		CatalogIndexAssetName: idxBytes,
	}
	manifest := CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files: []CatalogAssetEntry{
			{
				Path:   CatalogIndexAssetName,
				SHA256: ComputeSHA256Hex(idxBytes),
				Size:   int64(len(idxBytes)),
			},
		},
	}
	assetsBytes, err = json.Marshal(manifest)
	if err != nil {
		t.Fatalf("marshal assets: %v", err)
	}
	rawSig := ed25519.Sign(priv, assetsBytes)
	sigEnv := CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         keyID,
		SignedAsset:   OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(rawSig),
	}
	sigBytes, err = json.Marshal(sigEnv)
	if err != nil {
		t.Fatalf("marshal sig: %v", err)
	}
	return sigBytes, assetsBytes, files
}

type tarEntrySpec struct {
	Name       string
	Body       []byte
	Mode       int64
	Typeflag   byte
	Linkname   string
	PAXRecords map[string]string
}

func buildTarGz(t *testing.T, entries []tarEntrySpec) []byte {
	t.Helper()
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	for _, e := range entries {
		tf := e.Typeflag
		if tf == 0 {
			tf = tar.TypeReg
		}
		mode := e.Mode
		if mode == 0 {
			mode = 0o644
		}
		hdr := &tar.Header{
			Name:       e.Name,
			Mode:       mode,
			Size:       int64(len(e.Body)),
			Typeflag:   tf,
			Linkname:   e.Linkname,
			PAXRecords: e.PAXRecords,
		}
		if len(e.PAXRecords) > 0 {
			hdr.Format = tar.FormatPAX
		}
		if tf == tar.TypeDir || tf == tar.TypeSymlink {
			hdr.Size = 0
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("tar write header %s: %v", e.Name, err)
		}
		if len(e.Body) > 0 && (tf == tar.TypeReg || tf == tar.TypeRegA) {
			if _, err := tw.Write(e.Body); err != nil {
				t.Fatalf("tar write body %s: %v", e.Name, err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar close: %v", err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	return buf.Bytes()
}

func TestPinnedDefaultTrustRootAndStrictURLAllowlists(t *testing.T) {
	v := NewVerifier()
	pub, ok := v.keys[OfficialKeyID]
	if !ok || len(pub) != ed25519.PublicKeySize {
		t.Fatalf("expected pinned official key %s of length %d", OfficialKeyID, ed25519.PublicKeySize)
	}
	// Official repo allowed; arbitrary attacker GitHub repo REJECTED (P0-02, P1-08).
	if err := ValidateDownloadURL("https://github.com/RichToyo/Gian-Proxies/releases/download/v1/a.tar.gz", false); err != nil {
		t.Fatalf("expected allowlisted repo URL to pass: %v", err)
	}
	if err := ValidateDownloadURL("https://github.com/attacker/evil/releases/download/v1/a.tar.gz", false); !errors.Is(err, ErrUntrustedURL) {
		t.Fatalf("expected arbitrary github.com repo rejected, got %v", err)
	}
	if err := ValidateDownloadURL("https://github.com/attacker/evil/releases/download/v1/a.tar.gz", true); !errors.Is(err, ErrUntrustedURL) {
		t.Fatalf("expected arbitrary github.com runtime repo rejected, got %v", err)
	}
	if err := ValidateDownloadURL("https://downloads.claude.ai/claude-code-releases/2.0.0/bin", true); err != nil {
		t.Fatalf("expected approved runtime URL prefix to pass: %v", err)
	}
	// Custom HTTPClient still enforces redirect validation (P1-08).
	customClient := &http.Client{Timeout: time.Second}
	fetcher := makeHardenedHTTPFetcher(customClient, true)
	if _, err := fetcher(context.Background(), "https://github.com/attacker/evil/releases/download/v1/bin", 1024); !errors.Is(err, ErrUntrustedURL) {
		t.Fatalf("expected hardened custom HTTPClient to reject untrusted repo, got %v", err)
	}
}

func TestEd25519CatalogVerificationImmutableGenerationsAndConflict(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	const testKeyID = "test-catalog-key-1"

	verifier := NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{testKeyID: pub}))
	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{DataDir: dataDir, Verifier: verifier})

	// 1. Valid bundle seq 5 accepted.
	sig5, assets5, files5 := buildSignedCatalogBundle(t, priv, testKeyID, 5, "")
	idx, err := mgr.VerifyAndApplyCatalog(sig5, assets5, files5)
	if err != nil || idx.Sequence != 5 {
		t.Fatalf("expected valid catalog seq 5 accepted, got idx=%+v err=%v", idx, err)
	}

	// 2. P1-09: Same sequence 5 with DIFFERENT signed content MUST fail with CATALOG_SEQUENCE_CONFLICT!
	sig5Alt, assets5Alt, files5Alt := buildSignedCatalogBundle(t, priv, testKeyID, 5, ComputeSHA256Hex([]byte("mutated-same-seq")))
	if _, err := mgr.VerifyAndApplyCatalog(sig5Alt, assets5Alt, files5Alt); !errors.Is(err, ErrSequenceConflict) {
		t.Fatalf("expected ErrSequenceConflict on same-seq mutated content, got %v", err)
	}

	// 3. P1-09: Undeclared extra file in bundle MUST be rejected.
	sig6, assets6, files6 := buildSignedCatalogBundle(t, priv, testKeyID, 6, "")
	files6WithExtra := map[string][]byte{
		CatalogIndexAssetName: files6[CatalogIndexAssetName],
		"sneaky.txt":          []byte("undeclared"),
	}
	if _, err := mgr.VerifyAndApplyCatalog(sig6, assets6, files6WithExtra); !errors.Is(err, ErrInvalidCatalogBundle) {
		t.Fatalf("expected undeclared file rejected, got %v", err)
	}

	// 4. Rollback to seq 4 MUST be rejected.
	sig4, assets4, files4 := buildSignedCatalogBundle(t, priv, testKeyID, 4, "")
	if _, err := mgr.VerifyAndApplyCatalog(sig4, assets4, files4); !errors.Is(err, ErrSequenceRollback) {
		t.Fatalf("expected ErrSequenceRollback, got %v", err)
	}

	// 5. P1-09: Reload verifies on-disk signature and catches tampering!
	mgrReload := NewManager(ManagerOptions{DataDir: dataDir, Verifier: verifier})
	reloaded, err := mgrReload.LoadVerifiedCatalog()
	if err != nil || reloaded.Sequence != 5 {
		t.Fatalf("LoadVerifiedCatalog failed: %+v err=%v", reloaded, err)
	}
	// Tamper cached generation on disk -> LoadVerifiedCatalog MUST fail closed!
	genIdxPath := filepath.Join(dataDir, "catalog", "generations", "5", CatalogIndexAssetName)
	_ = os.WriteFile(genIdxPath, []byte(`{"tampered":true}`), 0o600)
	if _, err := mgrReload.LoadVerifiedCatalog(); err == nil {
		t.Fatal("expected tampered cached generation to fail LoadVerifiedCatalog")
	}
}

func TestManifestV4StrictAndReceiptVerification(t *testing.T) {
	logoSHA := ComputeSHA256Hex([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00})
	entry := &CompiledCatalogEntryV1{
		PluginID:    "codex",
		DisplayName: "Codex",
		Stable: CatalogChannelEntry{
			PluginVersion: "0.4.5",
			ProtocolRange: "^2.2 || ^2.3",
			ProcessScope:  "shared",
			Runtime: &RuntimeRequirement{
				Kind:             "external",
				ID:               "codex",
				DisplayName:      "Codex CLI",
				VerifiedVersions: []string{"0.1.0"},
			},
		},
	}

	// P1-10: Light logo required, dark logo optional.
	validJSON := []byte(`{
		"schemaVersion": 4,
		"id": "codex",
		"displayName": "Codex",
		"pluginVersion": "0.4.5",
		"entry": "index.mjs",
		"protocol": { "name": "gian.proxy", "range": "^2.2 || ^2.3" },
		"process": { "scope": "shared" },
		"runtime": { "kind": "external", "id": "codex", "displayName": "Codex CLI", "verifiedVersions": ["0.1.0"] },
		"branding": { "logo": { "light": { "path": "logo.png", "mediaType": "image/png", "sha256": "` + logoSHA + `" } } }
	}`)
	m, err := ParseAndValidateManifestV4(validJSON, entry)
	if err != nil {
		t.Fatalf("expected valid Manifest v4 with optional dark logo to pass, got %v", err)
	}

	// Missing branding MUST fail (P1-10).
	noBrand := []byte(`{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "0.4.5", "entry": "index.mjs",
		"protocol": { "name": "gian.proxy", "range": "^2.2" }, "process": { "scope": "shared" }, "runtime": { "kind": "none" }
	}`)
	if _, err := ParseAndValidateManifestV4(noBrand, nil); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("expected missing branding rejected, got %v", err)
	}

	// Patch-level protocol range exclusion (>=2.2.1 excludes 2.2.0!) MUST be rejected (P1-10).
	badPatchRange := bytes.Replace(validJSON, []byte("^2.2 || ^2.3"), []byte(">=2.2.1 <3.0.0"), 1)
	if _, err := ParseAndValidateManifestV4(badPatchRange, nil); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("expected >=2.2.1 range excluding 2.2.0 rejected, got %v", err)
	}

	// VerifyManifestAssetsOnDisk validates real PNG magic + SHA256.
	plugDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(plugDir, "logo.png"), []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00}, 0o600)
	if err := VerifyManifestAssetsOnDisk(plugDir, m); err != nil {
		t.Fatalf("VerifyManifestAssetsOnDisk failed: %v", err)
	}

	// P1-10: Empty files receipt MUST be rejected.
	if err := VerifyReceiptOnDisk(plugDir, InstallReceiptV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, CatalogSequence: 1, PluginID: "codex", PluginVersion: "0.4.5",
		Platform: PlatformDarwinArm64, ManifestSHA256: logoSHA, ArchiveSHA256: logoSHA,
		NegotiatedProtocol: "2.3", ProcessScope: "shared", InstalledAt: "2026-12-13T00:00:00Z", Files: []ReceiptFileEntry{},
	}); !errors.Is(err, ErrInvalidReceipt) {
		t.Fatalf("expected empty receipt inventory rejected, got %v", err)
	}
}

func TestArchiveOSRootConfinementAndSignedCatalogRuntimeInstall(t *testing.T) {
	// 1. Pre-existing ancestor symlink inside destDir MUST be rejected by os.Root / pre-walk (P1-11).
	escapeTarget := t.TempDir()
	poisonDest := t.TempDir()
	_ = os.Symlink(escapeTarget, filepath.Join(poisonDest, "bin"))
	normalTar := buildTarGz(t, []tarEntrySpec{{Name: "bin/codex", Body: []byte("ok"), Mode: 0o755}})
	if _, err := ExtractManagedRuntimeArchive(normalTar, poisonDest); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected pre-existing ancestor symlink rejected, got %v", err)
	}

	// 2. Zip-slip & symlink tar entries rejected.
	zipSlipTar := buildTarGz(t, []tarEntrySpec{{Name: "../../etc/evil", Body: []byte("nope"), Mode: 0o644}})
	if _, err := ExtractManagedRuntimeArchive(zipSlipTar, t.TempDir()); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal on zip-slip, got %v", err)
	}
	symlinkTar := buildTarGz(t, []tarEntrySpec{{Name: "bin/link", Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd"}})
	if _, err := ExtractManagedRuntimeArchive(symlinkTar, t.TempDir()); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal on symlink, got %v", err)
	}

	// 3. P0-02 & P1-12: InstallManagedRuntimeFromCatalog uses ONLY Ed25519-signed catalog coordinates,
	//    verifies SHA-256, fingerprints, and detects tampering on ActiveRuntime()!
	mgr, state := installedRuntime(t)
	rtActive, err := mgr.ActiveRuntime("codex")
	if err != nil {
		t.Fatalf("ActiveRuntime failed on clean install: %v", err)
	}
	origFP := rtActive.Fingerprint

	// P1-12: Tamper installed file -> ActiveRuntime & ActiveRuntimeForPlugin MUST detect fingerprint mismatch!
	_ = os.WriteFile(state.EntryPath, []byte("#!/bin/sh\necho tampered\n"), 0o700)
	if _, err := mgr.ActiveRuntime("codex"); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("expected ActiveRuntime to catch tampered binary via fingerprint, got %v", err)
	}
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("expected ActiveRuntimeForPlugin to catch tampered binary via fingerprint, got %v", err)
	}
	// Re-installing over tampered content-addressed dir MUST detect & repair it!
	if _, err := mgr.InstallManagedRuntimeFromCatalog(context.Background(), "codex", PlatformDarwinArm64); err != nil {
		t.Fatalf("re-install over tampered dir failed: %v", err)
	}
	if repairedRT, err := mgr.ActiveRuntime("codex"); err != nil || repairedRT.Fingerprint != origFP {
		t.Fatalf("expected repaired active runtime valid, got err=%v", err)
	}
}

func installedRuntime(t *testing.T) (*Manager, *RuntimeGenerationRuntimeRef) {
	t.Helper()
	goodArchive := buildTarGz(t, []tarEntrySpec{
		{Name: "bin", Typeflag: tar.TypeDir, Mode: 0o755},
		{Name: "bin/codex", Body: []byte("#!/bin/sh\necho ok\n"), Mode: 0o755},
		{Name: "README.txt", Body: []byte("hello"), Mode: 0o644},
	})
	goodSHA := ComputeSHA256Hex(goodArchive)

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	const testKeyID = "test-key"
	dataDir := t.TempDir()
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	manifestObj := map[string]any{
		"schemaVersion": 4,
		"id":            "codex",
		"displayName":   "Codex",
		"pluginVersion": "1.0.0",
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
	manifestBytes, _ := json.Marshal(manifestObj)
	pluginArchive := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: manifestBytes, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: []byte("console.log('ok');\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/light.png", Body: pngBytes, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	pluginSHA := ComputeSHA256Hex(pluginArchive)
	pluginURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/codex-darwin-arm64.tar.gz"
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/codex-cli.tar.gz"
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{testKeyID: pub})),
		Fetcher: func(ctx context.Context, rawURL string, maxBytes int64) ([]byte, error) {
			if rawURL == pluginURL {
				return pluginArchive, nil
			}
			return goodArchive, nil
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})

	// Before catalog is verified, InstallManagedRuntimeFromCatalog MUST fail closed!
	if _, err := mgr.InstallManagedRuntimeFromCatalog(context.Background(), "codex", PlatformDarwinArm64); err == nil {
		t.Fatal("expected install without verified signed catalog to fail")
	}

	// Build & apply signed catalog with both plugin artifact & certified runtime combination.
	idx := CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T08:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "codex", DisplayName: "Codex CLI", VerifiedVersions: []string{"1.0.0"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(manifestBytes), Size: int64(len(manifestBytes))},
				Artifacts: map[PlatformID]DownloadAsset{PlatformDarwinArm64: {URL: pluginURL, SHA256: pluginSHA, Size: int64(len(pluginArchive))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "gen-codex-1",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-1", SHA256: ComputeSHA256Hex([]byte("cert-1"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "codex", Version: "1.0.0", Format: "tar.gz", EntryRelativePath: "bin/codex",
						Asset: &DownloadAsset{URL: rtURL, SHA256: goodSHA, Size: int64(len(goodArchive))},
					},
					Companions: []RuntimeCompanion{},
				},
			},
		}},
	}
	idxB, _ := json.Marshal(idx)
	manB, _ := json.Marshal(CatalogAssetManifestV1{SchemaVersion: 1, Files: []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxB), Size: int64(len(idxB))}}})
	sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{SchemaVersion: 1, Algorithm: "Ed25519", KeyID: testKeyID, SignedAsset: OfficialSignedAssetName, Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, manB))})
	if _, err := mgr.VerifyAndApplyCatalog(sigB, manB, map[string][]byte{CatalogIndexAssetName: idxB}); err != nil {
		t.Fatalf("VerifyAndApplyCatalog: %v", err)
	}
	if _, err := mgr.InstallPluginFromCatalog(context.Background(), "codex", PlatformDarwinArm64); err != nil {
		t.Fatalf("InstallPluginFromCatalog: %v", err)
	}

	gen, err := mgr.InstallManagedRuntimeFromCatalog(context.Background(), "codex", PlatformDarwinArm64)
	if err != nil {
		t.Fatalf("InstallManagedRuntimeFromCatalog failed: %v", err)
	}
	state := gen.Runtime
	if state == nil || state.ArtifactSHA256 != goodSHA || gen.State != "active" || gen.Platform != PlatformDarwinArm64 {
		t.Fatalf("unexpected runtime generation: %+v", gen)
	}
	return mgr, state
}

func TestCatalogRuntimeHelperProcess(t *testing.T) {
	if os.Getenv("GIAN_TEST_CATALOG_PROXY") != "1" {
		return
	}
	r := proxy.NewNDJSONReader(os.Stdin, proxy.MaxNDJSONLineBytes)
	w := proxy.NewNDJSONWriter(os.Stdout, proxy.MaxNDJSONLineBytes)
	reply := func(id string, res any) {
		_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": id, "result": res})
	}
	for {
		line, err := r.ReadLine()
		if err != nil {
			os.Exit(0)
		}
		var req struct {
			ID     string          `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(line, &req); err != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			reply(req.ID, proxy.InitializeResult{
				Protocol: proxy.InitializeProtocolRes{Name: proxy.ProtocolName, Version: "2.2"},
				Plugin:   proxy.InitializePluginRes{ID: "codex", Name: "Codex", Version: "0.4.5"},
				Process:  proxy.InitializeProcessRes{Scope: proxy.ProcessScopeShared},
				Capabilities: map[string]int{
					proxy.CapRuntimeDiscover:    1,
					proxy.CapRuntimeProbe:       1,
					proxy.CapRuntimeInstallPlan: 1,
					proxy.CapAccountQuotaRead:   1,
				},
			})
		case "catalog.list":
			reply(req.ID, proxy.CatalogResult{
				CatalogRevision: "runtime-bootstrap",
				Input:           []proxy.InputDesc{},
				ConfigOptions:   []proxy.ConfigOption{},
				SlashCommands:   []proxy.SlashCommand{},
			})
		case "runtime.discover":
			reply(req.ID, proxy.RuntimeDiscoverResult{
				Candidates:   []proxy.RuntimeCandidate{{RuntimeID: "codex", DisplayName: "Codex CLI", Path: "/usr/local/bin/codex", Version: "0.1.0"}},
				SetupActions: []proxy.RuntimeSetupAction{{ID: "docs", Kind: "open_url", Label: "Docs", URL: "https://github.com/openai/codex"}},
			})
		case "runtime.probe":
			var p proxy.RuntimeProbeParams
			_ = json.Unmarshal(req.Params, &p)
			reply(req.ID, proxy.RuntimeProbeResult{
				RuntimeID: "codex", DisplayName: "Codex CLI", Path: p.Path, Version: "0.1.0",
				ContentRoots: []proxy.RuntimeContentRoot{{Path: p.Path, Mode: "file"}},
			})
		case "runtime.install.plan":
			var p proxy.RuntimeInstallPlanParams
			_ = json.Unmarshal(req.Params, &p)
			reply(req.ID, proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind: "managed", Directory: p.RuntimeID + "/" + p.Version + "/" + p.ArtifactSHA256,
					Candidates: []string{"bin/codex"}, Format: "tar.gz", EntryRelativePath: "bin/codex",
				},
			})
		case "account.quota.read":
			ratio := 0.25
			reset := int64(1700000000000)
			dur := int64(300)
			reply(req.ID, proxy.AccountQuotaReadResult{
				Source:   "cli",
				Status:   "ready",
				Windows:  []proxy.QuotaWindow{{ID: "5h", Label: "5h window", UsedRatio: &ratio, ResetAt: &reset, WindowDurationMinutes: &dur}},
				Balances: []proxy.QuotaBalance{},
			})
		case "shutdown":
			reply(req.ID, proxy.OKResult{OK: true})
			os.Exit(0)
		}
	}
}

func TestProxyRuntimeBootstrapDiscoverProbePlanAndQuota(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	client, err := proxy.Spawn(ctx, proxy.SpawnSpec{
		Command: os.Args[0],
		Args:    []string{"-test.run=TestCatalogRuntimeHelperProcess", "--"},
		EnvOptions: proxy.ProxyEnvOptions{
			PluginID:         "codex",
			PluginDataDir:    t.TempDir(),
			ProtocolVersions: []string{"2.2"},
			RuntimeBootstrap: true,
			ExtraOverrides:   map[string]string{"GIAN_TEST_CATALOG_PROXY": "1"},
		},
	})
	if err != nil {
		t.Fatalf("spawn runtime helper: %v", err)
	}
	defer func() { _ = client.Close(context.Background()) }()

	if _, err := client.Initialize(ctx); err != nil {
		t.Fatalf("initialize: %v", err)
	}

	mgr := NewManager(ManagerOptions{DataDir: t.TempDir()})
	if disc, err := mgr.DiscoverRuntime(ctx, client); err != nil || len(disc.Candidates) != 1 {
		t.Fatalf("DiscoverRuntime failed: %+v err=%v", disc, err)
	}
	if probed, err := mgr.ProbeRuntime(ctx, client, "/usr/local/bin/codex"); err != nil || probed.Version != "0.1.0" {
		t.Fatalf("ProbeRuntime failed: %+v err=%v", probed, err)
	}
	sha := ComputeSHA256Hex([]byte("artifact"))
	if plan, err := mgr.PlanRuntimeInstall(ctx, client, proxy.RuntimeInstallPlanParams{
		InstallerVersion: 1, RuntimeID: "codex", Version: "0.1.0", ArtifactSHA256: sha,
		Platform:     string(PlatformDarwinArm64),
		Distribution: proxy.RuntimeDistribution{Kind: "managed", Format: "tar.gz", EntryRelativePath: "bin/codex"},
	}); err != nil || plan.Operation.Directory != "codex/0.1.0/"+sha {
		t.Fatalf("PlanRuntimeInstall failed: %+v err=%v", plan, err)
	}
	if quota, err := mgr.ReadAccountQuota(ctx, client, nil, nil); err != nil || quota.Status != "ready" || len(quota.Windows) != 1 {
		t.Fatalf("ReadAccountQuota failed: %+v err=%v", quota, err)
	}
}

func TestRound2CatalogSecurityAntiRollbackBrokerReceiptAndURLPolicy(t *testing.T) {
	ctx := context.Background()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	const keyID = "r2-key"
	dataDir := t.TempDir()

	// P1-07: Apply seq 5, overwrite current.json with `{}`, then attempt rollback to seq 4 -> MUST FAIL CLOSED!
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
	})
	sig5, assets5, files5 := buildSignedCatalogBundle(t, priv, keyID, 5, "")
	if _, err := mgr.VerifyAndApplyCatalog(sig5, assets5, files5); err != nil {
		t.Fatalf("apply seq 5: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "catalog", "current.json"), []byte("{}"), 0o600); err != nil {
		t.Fatalf("corrupt pointer: %v", err)
	}
	sig4, assets4, files4 := buildSignedCatalogBundle(t, priv, keyID, 4, "")
	if _, err := mgr.VerifyAndApplyCatalog(sig4, assets4, files4); err == nil {
		t.Fatalf("P1-07: rollback to seq 4 MUST fail closed after current.json replaced with {}")
	}

	// P1-08: Reject invalid SemVer 1.2.3-01, reject runtime: none extra fields, strict 12-key receipt decoder with EOF check.
	if semverPattern.MatchString("1.2.3-01") {
		t.Fatalf("P1-08: semverPattern accepted leading-zero numeric prerelease 1.2.3-01")
	}
	if !semverPattern.MatchString("1.2.3-0.alpha.1+build.42") {
		t.Fatalf("P1-08: semverPattern rejected valid SemVer 2.0")
	}
	noneExtraManifest := []byte(`{"schemaVersion":4,"id":"codex","displayName":"Codex","pluginVersion":"1.0.0","entry":"index.js","protocol":{"name":"gian.proxy","range":"^2.2"},"process":{"scope":"shared"},"runtime":{"kind":"none","id":"extra"},"branding":{"logo":{"light":{"path":"logo.png","mediaType":"image/png","sha256":"` + ComputeSHA256Hex([]byte("x")) + `"}}}}`)
	if _, err := ParseAndValidateManifestV4(noneExtraManifest, nil); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("P1-08: expected ErrInvalidManifest for runtime kind=none with extra field, got %v", err)
	}
	validReceipt := InstallReceiptV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, CatalogSequence: 5,
		PluginID: "codex", PluginVersion: "1.0.0", Platform: PlatformDarwinArm64,
		ManifestSHA256: ComputeSHA256Hex([]byte("m")), ArchiveSHA256: ComputeSHA256Hex([]byte("a")),
		NegotiatedProtocol: "2.3", ProcessScope: "shared", InstalledAt: "2026-01-01T00:00:00Z",
		Files: []ReceiptFileEntry{{Path: "manifest.json", SHA256: ComputeSHA256Hex([]byte("m")), Size: 1}},
	}
	validReceiptBytes, _ := json.Marshal(validReceipt)
	if _, err := ParseInstallReceiptV1(validReceiptBytes); err != nil {
		t.Fatalf("P1-08: valid 12-key receipt rejected: %v", err)
	}
	if _, err := ParseInstallReceiptV1(append(append([]byte(nil), validReceiptBytes...), []byte(" {}")...)); !errors.Is(err, ErrInvalidReceipt) {
		t.Fatalf("P1-08: receipt with trailing JSON token MUST fail")
	}
	if _, err := ParseInstallReceiptV1([]byte(`{"schemaVersion":1}`)); !errors.Is(err, ErrInvalidReceipt) {
		t.Fatalf("P1-08: incomplete receipt (<12 keys) MUST fail")
	}

	// P1-09: ActiveRuntime MUST fail when fingerprint is missing or bytes are tampered!
	rtArchive := buildTarGz(t, []tarEntrySpec{{Name: "bin/codex", Body: []byte("#!/bin/sh\necho ok\n"), Mode: 0o755}})
	rtSHA := ComputeSHA256Hex(rtArchive)
	rtMgr := NewManager(ManagerOptions{
		DataDir: t.TempDir(),
		Fetcher: func(_ context.Context, _ string, _ int64) ([]byte, error) { return rtArchive, nil },
	})
	st, err := rtMgr.InstallManagedRuntime(ctx, ManagedRuntimeInstallRequest{
		RuntimeID:         "codex",
		Version:           "0.1.0",
		Platform:          PlatformDarwinArm64,
		ArtifactURL:       "https://github.com/openai/codex/releases/download/v0.1.0/codex-darwin-arm64.tar.gz",
		ArtifactSHA256:    rtSHA,
		Format:            "tar.gz",
		EntryRelativePath: "bin/codex",
	})
	if err != nil {
		t.Fatalf("install runtime: %v", err)
	}
	// Remove fingerprint from active.json and mutate bytes -> MUST FAIL!
	activePath := filepath.Join(rtMgr.dataDir, "runtimes", "codex", "active.json")
	stNoFP := *st
	stNoFP.Fingerprint = ""
	noFPBytes, _ := json.Marshal(stNoFP)
	_ = os.WriteFile(activePath, noFPBytes, 0o600)
	_ = os.WriteFile(st.EntryPath, []byte("TAMPERED"), 0o700)
	if _, err := rtMgr.ActiveRuntime("codex"); err == nil {
		t.Fatalf("P1-09: ActiveRuntime succeeded with missing fingerprint & tampered bytes!")
	}

	// P1-05: Symlinked parent directory rejected during extraction!
	outside := t.TempDir()
	parentRoot := t.TempDir()
	symParent := filepath.Join(parentRoot, "escape")
	if err := os.Symlink(outside, symParent); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := ExtractManagedRuntimeArchive(rtArchive, filepath.Join(symParent, "child")); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("P1-05: expected ErrPathTraversal extracting under symlink parent, got %v", err)
	}

	// P1-19: Stable Host-lifetime quota nonce on Manager!
	n1 := rtMgr.QuotaIdentityNonce()
	n2 := rtMgr.QuotaIdentityNonce()
	if len(n1) != 64 || n1 != n2 {
		t.Fatalf("P1-19: expected stable 64-hex host-lifetime nonce, got %q vs %q", n1, n2)
	}

	// P2-02: Incomplete release-download URL path without tag/asset MUST be rejected!
	if err := ValidateDownloadURL("https://github.com/RichToyo/Gian-Proxies/releases/download/", false); !errors.Is(err, ErrUntrustedURL) {
		t.Fatalf("P2-02: incomplete release-download path MUST be rejected, got %v", err)
	}
	if err := ValidateDownloadURL("https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/", false); !errors.Is(err, ErrUntrustedURL) {
		t.Fatalf("P2-02: release-download path missing asset MUST be rejected, got %v", err)
	}
	if err := ValidateDownloadURL("https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/pkg.tar.gz?x=1", false); !errors.Is(err, ErrUntrustedURL) {
		t.Fatalf("P2-02: release-download URL with query MUST be rejected, got %v", err)
	}
}

func TestP1_06_RealCatalogContractTSZodSchemaParity(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	repoRoot, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatalf("abs repoRoot: %v", err)
	}
	schemasPath := filepath.Join(repoRoot, "packages", "proxy-catalog-contract", "src", "schemas.ts")
	if _, err := os.Stat(schemasPath); err != nil {
		t.Skipf("proxy-catalog-contract schemas not found at %s", schemasPath)
	}
	var zodEntry string
	candidates := []string{
		filepath.Join(repoRoot, "packages", "proxy-catalog-contract", "node_modules", "zod", "index.js"),
		filepath.Join(repoRoot, "node_modules", "zod", "index.js"),
	}
	if out, err := exec.Command("git", "-C", repoRoot, "rev-parse", "--git-common-dir").Output(); err == nil {
		commonRoot := filepath.Dir(strings.TrimSpace(string(out)))
		candidates = append(candidates,
			filepath.Join(commonRoot, "packages", "proxy-catalog-contract", "node_modules", "zod", "index.js"),
			filepath.Join(commonRoot, "node_modules", "zod", "index.js"),
		)
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			zodEntry = c
			break
		}
	}
	if zodEntry == "" {
		t.Skip("zod module not available locally")
	}

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	docRef := CatalogAssetRef{
		Path:   "docs/codex/overview.md",
		SHA256: ComputeSHA256Hex([]byte("# Codex\n")),
		Size:   8,
	}
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	imgRef := CatalogImageRef{
		Path:      "branding/codex-light.png",
		SHA256:    ComputeSHA256Hex(pngBytes),
		Size:      int64(len(pngBytes)),
		MediaType: "image/png",
	}
	idx := CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      OfficialSourceID,
		Sequence:      7,
		IssuedAt:      "2026-12-13T08:00:00Z",
		Plugins: []CompiledCatalogEntryV1{
			{
				PluginID:      "codex",
				DisplayName:   "Codex",
				Tagline:       "OpenAI Codex CLI proxy",
				FeaturedOrder: 1,
				Documentation: &CompiledDocumentation{
					Overview:        docRef,
					Setup:           docRef,
					Usage:           docRef,
					Troubleshooting: docRef,
				},
				Branding: &CompiledBranding{
					Light: imgRef,
					Dark:  imgRef,
				},
				Stable: CatalogChannelEntry{
					PluginVersion: "1.2.3",
					ProtocolRange: ">=2.2.0 <3.0.0",
					ProcessScope:  "session",
					Runtime: &RuntimeRequirement{
						Kind:             "external",
						ID:               "codex",
						DisplayName:      "Codex CLI",
						VerifiedVersions: []string{"1.2.3"},
					},
					Manifest: &DownloadAsset{
						URL:    "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.2.3/manifest.json",
						SHA256: ComputeSHA256Hex([]byte(`{"schemaVersion":4}`)),
						Size:   19,
					},
					Artifacts: map[PlatformID]DownloadAsset{
						PlatformDarwinArm64: {
							URL:    "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.2.3/codex-darwin-arm64.tar.gz",
							SHA256: ComputeSHA256Hex([]byte("bin")),
							Size:   3,
						},
					},
				},
			},
		},
	}
	idxBytes, _ := json.Marshal(idx)
	manifest := CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files: []CatalogAssetEntry{
			{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxBytes), Size: int64(len(idxBytes))},
			{Path: docRef.Path, SHA256: docRef.SHA256, Size: docRef.Size},
			{Path: imgRef.Path, SHA256: imgRef.SHA256, Size: imgRef.Size},
		},
	}
	assetsBytes, _ := json.Marshal(manifest)
	sigEnv := CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         "gian-test-key",
		SignedAsset:   OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, assetsBytes)),
	}
	sigBytes, _ := json.Marshal(sigEnv)
	files := map[string][]byte{
		CatalogIndexAssetName: idxBytes,
		docRef.Path:           []byte("# Codex\n"),
		imgRef.Path:           pngBytes,
	}
	// Verify Go's own Ed25519 verifier also accepts this exact TS-Zod-valid bundle!
	v := NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{"gian-test-key": pub}), WithExpectedSourceID(OfficialSourceID))
	if _, err := v.VerifyBundle(sigBytes, assetsBytes, files, 0); err != nil {
		t.Fatalf("Go VerifyBundle rejected TS-Zod-valid bundle: %v", err)
	}
	var sigObj, assetsObj, idxObj any
	_ = json.Unmarshal(sigBytes, &sigObj)
	_ = json.Unmarshal(assetsBytes, &assetsObj)
	_ = json.Unmarshal(idxBytes, &idxObj)

	bundleBytes, _ := json.Marshal(map[string]any{
		"sig":    sigObj,
		"assets": assetsObj,
		"index":  idxObj,
	})
	payloadFile := filepath.Join(t.TempDir(), "catalog-payloads.json")
	if err := os.WriteFile(payloadFile, bundleBytes, 0o600); err != nil {
		t.Fatalf("write payloadFile: %v", err)
	}

	script := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const zodURL = pathToFileURL(%q).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'zod') {
      return { url: zodURL, shortCircuit: true };
    }
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try { return nextResolve(specifier.slice(0, -3) + '.ts', context); } catch {}
    }
    return nextResolve(specifier, context);
  },
});

const s = await import(pathToFileURL(%q).href);
const d = JSON.parse(readFileSync(%q, 'utf8'));
s.catalogSignatureEnvelopeV1Schema.parse(d.sig);
s.catalogAssetManifestV1Schema.parse(d.assets);
s.catalogIndexV1Schema.parse(d.index);
console.log('ALL 3 @gian/proxy-catalog-contract TS ZOD SCHEMAS PASSED');
`, zodEntry, schemasPath, payloadFile)

	out, runErr := exec.Command("node", "--input-type=module", "-e", script).CombinedOutput()
	if runErr != nil {
		t.Fatalf("@gian/proxy-catalog-contract TS Zod validator failed: %v\nOutput:\n%s", runErr, string(out))
	}
	t.Logf("TS Zod validator output: %s", strings.TrimSpace(string(out)))
}

func TestR3_P0_01_P1_05_P1_06_P1_07_P1_08_P1_09_CatalogProbes(t *testing.T) {
	ctx := context.Background()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	keyID := "gian-r3-key"

	// ---- P1-06: Symlinked grandparent archive escape MUST be rejected with zero files written outside root ----
	outsideDir := t.TempDir()
	escapeRoot := t.TempDir()
	gpSymlink := filepath.Join(escapeRoot, "gp")
	if err := os.Symlink(outsideDir, gpSymlink); err != nil {
		t.Fatalf("symlink grandparent: %v", err)
	}
	nestedDest := filepath.Join(gpSymlink, "parent", "dest")
	smallArchive := buildTarGz(t, []tarEntrySpec{{Name: "pwned.txt", Body: []byte("escape"), Mode: 0o644, Typeflag: tar.TypeReg}})
	if _, err := ExtractPluginArchive(smallArchive, nestedDest); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("P1-06: symlinked grandparent extraction MUST fail with ErrPathTraversal, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(outsideDir, "parent", "dest", "pwned.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("P1-06: file was written outside root via symlinked grandparent!")
	}

	// ---- P1-05: Rollback on reload rejected when watermark=2 and current.json restored to gen 1 ----
	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
	})
	sig1, assets1, files1 := buildSignedCatalogBundle(t, priv, keyID, 1, "")
	if _, err := mgr.VerifyAndApplyCatalog(sig1, assets1, files1); err != nil {
		t.Fatalf("apply seq 1: %v", err)
	}
	ptr1Bytes, err := os.ReadFile(filepath.Join(dataDir, "catalog", "current.json"))
	if err != nil {
		t.Fatalf("read ptr1: %v", err)
	}
	sig2, assets2, files2 := buildSignedCatalogBundle(t, priv, keyID, 2, "")
	if _, err := mgr.VerifyAndApplyCatalog(sig2, assets2, files2); err != nil {
		t.Fatalf("apply seq 2: %v", err)
	}
	// Attacker restores current.json back to signed generation 1 and restarts manager.
	if err := os.WriteFile(filepath.Join(dataDir, "catalog", "current.json"), ptr1Bytes, 0o600); err != nil {
		t.Fatalf("overwrite current.json: %v", err)
	}
	restarted := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
	})
	if _, err := restarted.LoadVerifiedCatalog(); !errors.Is(err, ErrSequenceRollback) {
		t.Fatalf("P1-05: reload rollback to seq 1 with watermark 2 MUST fail with ErrSequenceRollback, got %v", err)
	}
	wm, err := restarted.LoadWatermark()
	if err != nil || wm != 2 {
		t.Fatalf("P1-05: watermark must remain 2, got %d (err=%v)", wm, err)
	}

	// ---- P0-01 + P1-07 + P1-09: Full certified plugin + runtime + companion install, gates, negotiated protocol, tampered entryPath ----
	pluginDataDir := t.TempDir()
	pluginEntryBytes := []byte("#!/bin/sh\necho ok\n")
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	manifestObj := map[string]any{
		"schemaVersion": 4,
		"id":            "codex",
		"displayName":   "Codex",
		"pluginVersion": "1.2.3",
		"protocol":      map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":       map[string]any{"scope": "session"},
		"entry":         "proxy.mjs",
		"branding": map[string]any{
			"logo": map[string]any{
				"light": map[string]any{
					"path":      "assets/light.png",
					"mediaType": "image/png",
					"sha256":    ComputeSHA256Hex(pngBytes),
				},
			},
		},
		"runtime": map[string]any{"kind": "external", "id": "cli", "displayName": "Codex CLI", "verifiedVersions": []string{"2.0.0"}},
	}
	manifestBytes, _ := json.Marshal(manifestObj)
	pluginArchive := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: manifestBytes, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: pluginEntryBytes, Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/light.png", Body: pngBytes, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	pluginArchiveSHA := ComputeSHA256Hex(pluginArchive)
	rtArchive := buildTarGz(t, []tarEntrySpec{
		{Name: "bin/codex-cli", Body: []byte("#!/bin/sh\necho cli\n"), Mode: 0o755, Typeflag: tar.TypeReg},
	})
	rtArchiveSHA := ComputeSHA256Hex(rtArchive)
	compArchive := buildTarGz(t, []tarEntrySpec{
		{Name: "bin/helper", Body: []byte("#!/bin/sh\necho helper\n"), Mode: 0o755, Typeflag: tar.TypeReg},
	})
	compArchiveSHA := ComputeSHA256Hex(compArchive)

	pluginURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.2.3/codex.tar.gz"
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v2.0.0/cli.tar.gz"
	compURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v2.0.0/helper.tar.gz"

	certIdx := CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      OfficialSourceID,
		Sequence:      1,
		IssuedAt:      "2026-12-13T10:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID:    "codex",
			DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.2.3",
				ProtocolRange: ">=2.2.0 <3.0.0",
				ProcessScope:  "session",
				Runtime:       &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "Codex CLI", VerifiedVersions: []string{"2.0.0"}},
				Manifest:      &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.2.3/manifest.json", SHA256: ComputeSHA256Hex(manifestBytes), Size: int64(len(manifestBytes))},
				Artifacts: map[PlatformID]DownloadAsset{
					CurrentPlatform(): {URL: pluginURL, SHA256: pluginArchiveSHA, Size: int64(len(pluginArchive))},
				},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "gen-codex-cli-1",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-1", SHA256: ComputeSHA256Hex([]byte("cert-payload"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind:              "native-binary",
						RuntimeID:         "cli",
						Version:           "2.0.0",
						Format:            "tar.gz",
						EntryRelativePath: "bin/codex-cli",
						Asset:             &DownloadAsset{URL: rtURL, SHA256: rtArchiveSHA, Size: int64(len(rtArchive))},
					},
					Companions: []RuntimeCompanion{{
						ID: "helper-companion",
						Distribution: ManagedRuntimeDistribution{
							Kind:              "native-binary",
							RuntimeID:         "helper",
							Version:           "1.0.0",
							Format:            "tar.gz",
							EntryRelativePath: "bin/helper",
							Asset:             &DownloadAsset{URL: compURL, SHA256: compArchiveSHA, Size: int64(len(compArchive))},
						},
					}},
				},
			},
		}},
	}
	certIdxBytes, _ := json.Marshal(certIdx)
	certManifest := CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(certIdxBytes), Size: int64(len(certIdxBytes))}},
	}
	certAssetsBytes, _ := json.Marshal(certManifest)
	certSigEnv := CatalogSignatureEnvelopeV1{
		SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, certAssetsBytes)),
	}
	certSigBytes, _ := json.Marshal(certSigEnv)

	var selfTestRan, bootstrapRan, planRan bool
	certMgr := NewManager(ManagerOptions{
		DataDir:  pluginDataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case pluginURL:
				return pluginArchive, nil
			case rtURL:
				return rtArchive, nil
			case compURL:
				return compArchive, nil
			default:
				return nil, fmt.Errorf("unexpected fetch URL %q", rawURL)
			}
		},
		SelfTestGate: func(_ context.Context, _ string, _ *ManifestV4) (string, error) {
			selfTestRan = true
			return "2.2", nil
		},
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) {
			bootstrapRan = true
			return "2.2", nil
		},
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			planRan = true
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1,
				RuntimeID:        p.RuntimeID,
				Version:          p.Version,
				ArtifactSHA256:   p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            "tar.gz",
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})
	if _, err := certMgr.VerifyAndApplyCatalog(certSigBytes, certAssetsBytes, map[string][]byte{CatalogIndexAssetName: certIdxBytes}); err != nil {
		t.Fatalf("apply certified catalog: %v", err)
	}
	plState, err := certMgr.InstallPluginFromCatalog(ctx, "codex", CurrentPlatform())
	if err != nil {
		t.Fatalf("InstallPluginFromCatalog: %v", err)
	}
	if !selfTestRan || !bootstrapRan {
		t.Fatalf("P1-07: expected self-test & bootstrap gates to execute (selfTest=%v bootstrap=%v)", selfTestRan, bootstrapRan)
	}
	if plState.Receipt.NegotiatedProtocol != "2.2" {
		t.Fatalf("P1-07: expected real negotiated protocol 2.2 on receipt, got %q", plState.Receipt.NegotiatedProtocol)
	}

	gen, err := certMgr.InstallManagedRuntimeFromCatalog(ctx, "codex", CurrentPlatform())
	if err != nil {
		t.Fatalf("InstallManagedRuntimeFromCatalog: %v", err)
	}
	if !planRan || gen.Runtime == nil || gen.Runtime.RuntimeID != "cli" || len(gen.Companions) != 1 || gen.Companions[0].ID != "helper-companion" {
		t.Fatalf("P1-07/P1-09: expected plan gate + cli runtime + helper companion, got planRan=%v gen=%+v", planRan, gen)
	}
	// P1-09: ActiveRuntimeForPlugin("codex") MUST resolve runtimeId="cli" generation + proxy + companions!
	loadedGen, err := certMgr.ActiveRuntimeForPlugin("codex")
	if err != nil || loadedGen.GenerationID != "gen-codex-cli-1" || loadedGen.Runtime == nil || loadedGen.Runtime.RuntimeID != "cli" || len(loadedGen.Companions) != 1 || loadedGen.Proxy.PluginVersion != "1.2.3" {
		t.Fatalf("P1-09: ActiveRuntimeForPlugin(codex) mismatch: gen=%+v err=%v", loadedGen, err)
	}

	// P0-01: Tamper ONLY active.json.entryPath to a nonexistent non-receipted path -> ActivePlugin MUST fail closed!
	activePluginPath := filepath.Join(pluginDataDir, "plugins", "codex", "active.json")
	var tamperedPlugin PluginInstallState
	rawAct, _ := os.ReadFile(activePluginPath)
	_ = json.Unmarshal(rawAct, &tamperedPlugin)
	tamperedPlugin.EntryPath = filepath.Join(pluginDataDir, "plugins", "codex", "evil-nonexistent")
	tamperedBytes, _ := json.Marshal(tamperedPlugin)
	_ = os.WriteFile(activePluginPath, tamperedBytes, 0o600)
	if _, err := certMgr.ActivePlugin("codex"); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("P0-01: tampered active.json.entryPath MUST fail closed with ErrPathTraversal, got %v", err)
	}

	// ---- P1-08: Journal recovery MUST propagate pointer write error and preserve journal on disk ----
	jDir := t.TempDir()
	jMgr := NewManager(ManagerOptions{DataDir: jDir})
	rtRoot := filepath.Join(jDir, "runtimes", "cli")
	targetDir := filepath.Join(rtRoot, "2.0.0", rtArchiveSHA)
	if _, err := ExtractManagedRuntimeArchive(rtArchive, targetDir); err != nil {
		t.Fatalf("extract target: %v", err)
	}
	fp, err := ComputeDirectoryFingerprint(targetDir, true)
	if err != nil {
		t.Fatalf("fingerprint: %v", err)
	}
	nextSt := &ManagedRuntimeState{
		SchemaVersion: 1, RuntimeID: "cli", Version: "2.0.0", Platform: CurrentPlatform(),
		ArtifactSHA256: rtArchiveSHA, Directory: filepath.ToSlash(filepath.Join("cli", "2.0.0", rtArchiveSHA)),
		EntryRelativePath: "bin/codex-cli", EntryPath: filepath.Join(targetDir, "bin", "codex-cli"),
		Fingerprint: fp, ActivatedAt: time.Now().UTC().Format(time.RFC3339),
	}
	jPath := filepath.Join(rtRoot, "activation-journal.json")
	jBytes, _ := json.Marshal(ActivationJournal{
		RuntimeID: "cli", Version: "2.0.0", ArtifactSHA256: rtArchiveSHA,
		TargetDir: targetDir, Next: nextSt, StartedAt: time.Now().UTC().Format(time.RFC3339),
	})
	_ = os.WriteFile(jPath, jBytes, 0o600)
	// Force pointer write failure by creating active.json as a non-empty directory so os.Rename fails!
	activeCollision := filepath.Join(rtRoot, "active.json")
	_ = os.MkdirAll(filepath.Join(activeCollision, "blocker"), 0o700)
	if err := jMgr.RecoverActivationJournals(); err == nil {
		t.Fatal("P1-08: expected non-nil error when pointer write fails during journal recovery")
	}
	if _, err := os.Stat(jPath); err != nil {
		t.Fatalf("P1-08: activation journal MUST be retained on disk when pointer write fails, got stat err=%v", err)
	}
}

func TestR4_P1_06_P1_07_P1_08_ProductionGatesAtomicTupleAndManagedRuntimeContract(t *testing.T) {
	ctx := context.Background()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	keyID := "gian-r4-key"
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}

	signIndex := func(idx CatalogIndexV1) ([]byte, []byte, map[string][]byte) {
		idxB, _ := json.Marshal(idx)
		manB, _ := json.Marshal(CatalogAssetManifestV1{
			SchemaVersion: 1,
			Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
		})
		sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{
			SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
			Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, manB)),
		})
		return sigB, manB, map[string][]byte{CatalogIndexAssetName: idxB}
	}

	// ---- P1-06: REAL default production catalog.Manager (ZERO mock gates!) MUST reject an inert JS plugin! ----
	inertManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/light.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(pngBytes)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1"}},
	})
	inertArchive := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: inertManifest, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: []byte("// inert plugin that prints nothing\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/light.png", Body: pngBytes, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	inertURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/inert.tar.gz"
	prodMgr := NewManager(ManagerOptions{
		DataDir:  t.TempDir(),
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			if rawURL == inertURL {
				return inertArchive, nil
			}
			return nil, fmt.Errorf("unexpected url %s", rawURL)
		},
	})
	sigInert, manInert, filesInert := signIndex(CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T10:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(inertManifest), Size: int64(len(inertManifest))},
				Artifacts: map[PlatformID]DownloadAsset{CurrentPlatform(): {URL: inertURL, SHA256: ComputeSHA256Hex(inertArchive), Size: int64(len(inertArchive))}},
			},
		}},
	})
	if _, err := prodMgr.VerifyAndApplyCatalog(sigInert, manInert, filesInert); err != nil {
		t.Fatalf("apply inert catalog: %v", err)
	}
	if _, err := prodMgr.InstallPluginFromCatalog(ctx, "codex", CurrentPlatform()); err == nil {
		t.Fatal("P1-06: default production catalog.Manager MUST reject an inert JS plugin via real self-test/bootstrap gates!")
	}
	// P1-08: Runtime install WITHOUT an installed Proxy plugin MUST fail closed!
	if _, err := prodMgr.InstallManagedRuntimeFromCatalog(ctx, "codex", CurrentPlatform()); err == nil {
		t.Fatal("P1-08: InstallManagedRuntimeFromCatalog MUST fail closed without an installed Proxy plugin!")
	}

	// ---- P1-06 (all-zero cert) + P1-07 (companion failure preserves gen 1 intact) + P1-08 (exact managed-runtime.ts DTO) ----
	rt1 := buildTarGz(t, []tarEntrySpec{{Name: "bin/cli", Body: []byte("#!/bin/sh\necho 1.0.1\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	rt2 := buildTarGz(t, []tarEntrySpec{{Name: "bin/cli", Body: []byte("#!/bin/sh\necho 1.0.2\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	comp1 := buildTarGz(t, []tarEntrySpec{{Name: "bin/helper", Body: []byte("#!/bin/sh\necho comp1\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	rt1URL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli.tar.gz"
	rt2URL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.2/cli.tar.gz"
	comp1URL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/helper.tar.gz"
	comp2BadURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.2/helper-broken.tar.gz"

	tupleMgr := NewManager(ManagerOptions{
		DataDir:  t.TempDir(),
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case inertURL:
				return inertArchive, nil
			case rt1URL:
				return rt1, nil
			case rt2URL:
				return rt2, nil
			case comp1URL:
				return comp1, nil
			case comp2BadURL:
				return nil, fmt.Errorf("simulated companion download failure")
			default:
				return nil, fmt.Errorf("unexpected url %s", rawURL)
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})

	// Seq 1: All-zero certificate digest MUST be rejected!
	sZero, mZero, fZero := signIndex(CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T10:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(inertManifest), Size: int64(len(inertManifest))},
				Artifacts: map[PlatformID]DownloadAsset{CurrentPlatform(): {URL: inertURL, SHA256: ComputeSHA256Hex(inertArchive), Size: int64(len(inertArchive))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "gen-zero",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-zero", SHA256: strings.Repeat("0", 64)},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/cli",
						Asset: &DownloadAsset{URL: rt1URL, SHA256: ComputeSHA256Hex(rt1), Size: int64(len(rt1))},
					},
					Companions: []RuntimeCompanion{},
				},
			},
		}},
	})
	if _, err := tupleMgr.VerifyAndApplyCatalog(sZero, mZero, fZero); err != nil {
		t.Fatalf("apply seq 1: %v", err)
	}
	if _, err := tupleMgr.InstallPluginFromCatalog(ctx, "codex", CurrentPlatform()); err != nil {
		t.Fatalf("install plugin: %v", err)
	}
	if _, err := tupleMgr.InstallManagedRuntimeFromCatalog(ctx, "codex", CurrentPlatform()); !errors.Is(err, ErrInvalidCatalogBundle) {
		t.Fatalf("P1-06: all-zero certificate digest MUST fail with ErrInvalidCatalogBundle, got %v", err)
	}

	// Seq 2: Valid gen-1 (1.0.1 + companion) installs and activates cleanly!
	s1, m1, f1 := signIndex(CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 2, IssuedAt: "2026-12-13T10:01:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(inertManifest), Size: int64(len(inertManifest))},
				Artifacts: map[PlatformID]DownloadAsset{CurrentPlatform(): {URL: inertURL, SHA256: ComputeSHA256Hex(inertArchive), Size: int64(len(inertArchive))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "gen-1",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-1", SHA256: ComputeSHA256Hex([]byte("real-cert-1"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/cli",
						Asset: &DownloadAsset{URL: rt1URL, SHA256: ComputeSHA256Hex(rt1), Size: int64(len(rt1))},
					},
					Companions: []RuntimeCompanion{{
						ID: "helper",
						Distribution: ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "helper", Version: "1.0.0", Format: "tar.gz", EntryRelativePath: "bin/helper",
							Asset: &DownloadAsset{URL: comp1URL, SHA256: ComputeSHA256Hex(comp1), Size: int64(len(comp1))},
						},
					}},
				},
			},
		}},
	})
	if _, err := tupleMgr.VerifyAndApplyCatalog(s1, m1, f1); err != nil {
		t.Fatalf("apply seq 2: %v", err)
	}
	gen1, err := tupleMgr.InstallManagedRuntimeFromCatalog(ctx, "codex", CurrentPlatform())
	if err != nil {
		t.Fatalf("install gen-1: %v", err)
	}
	// Verify exact packages/shared/src/managed-runtime.ts:55-80 fields!
	rawGen1, _ := json.Marshal(gen1)
	var gen1Map map[string]any
	_ = json.Unmarshal(rawGen1, &gen1Map)
	for _, reqField := range []string{"schemaVersion", "generationId", "pluginId", "platform", "proxy", "runtime", "companions", "certificate", "state", "installedAt", "activatedAt"} {
		if _, ok := gen1Map[reqField]; !ok {
			t.Fatalf("P1-08: ManagedRuntimeGeneration missing required field %q: %s", reqField, string(rawGen1))
		}
	}
	status1 := tupleMgr.ManagedRuntimeStatusForPlugin("codex")
	if status1.PluginID != "codex" || status1.Active == nil || status1.Active.GenerationID != "gen-1" || status1.Staged == nil {
		t.Fatalf("P1-08: ManagedRuntimeStatus mismatch: %+v", status1)
	}

	// Seq 3: Gen-2 (1.0.2) where companion FAILS -> MUST NOT advance active pointer and gen-1 MUST remain 100% intact & verified!
	s2, m2, f2 := signIndex(CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 3, IssuedAt: "2026-12-13T10:02:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.2"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(inertManifest), Size: int64(len(inertManifest))},
				Artifacts: map[PlatformID]DownloadAsset{CurrentPlatform(): {URL: inertURL, SHA256: ComputeSHA256Hex(inertArchive), Size: int64(len(inertArchive))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "gen-2",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-2", SHA256: ComputeSHA256Hex([]byte("real-cert-2"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.2", Format: "tar.gz", EntryRelativePath: "bin/cli",
						Asset: &DownloadAsset{URL: rt2URL, SHA256: ComputeSHA256Hex(rt2), Size: int64(len(rt2))},
					},
					Companions: []RuntimeCompanion{{
						ID: "helper",
						Distribution: ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "helper", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/helper",
							Asset: &DownloadAsset{URL: comp2BadURL, SHA256: ComputeSHA256Hex([]byte("missing")), Size: 7},
						},
					}},
				},
			},
		}},
	})
	if _, err := tupleMgr.VerifyAndApplyCatalog(s2, m2, f2); err != nil {
		t.Fatalf("apply seq 3: %v", err)
	}
	if _, err := tupleMgr.InstallManagedRuntimeFromCatalog(ctx, "codex", CurrentPlatform()); err == nil {
		t.Fatal("P1-07: expected companion failure to fail gen-2 installation")
	}
	stillActive, err := tupleMgr.ActiveRuntimeForPlugin("codex")
	if err != nil || stillActive.GenerationID != "gen-1" || stillActive.Runtime.Version != "1.0.1" {
		t.Fatalf("P1-07: companion failure broke previous active generation! got gen=%+v err=%v", stillActive, err)
	}
}

func TestR5_P0_03_P1_05_P1_06_VerifiedEntryCrossCheckRealNodeGatesAndCertifiedProxyDigest(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()
	pub, priv, _ := ed25519.GenerateKey(nil)
	const keyID = "test-r5-key"
	logoPNG := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("r", 32))
	plat := CurrentPlatform()

	makeNodeProxyTar := func(selfTestSchemaVer int, planEntryMode string) ([]byte, []byte) {
		manifestObj := map[string]any{
			"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
			"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
			"process":  map[string]any{"scope": "session"},
			"entry":    "proxy.mjs",
			"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/logo.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(logoPNG)}}},
			"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1"}},
		}
		mBytes, _ := json.Marshal(manifestObj)
		script := fmt.Sprintf(`
if (process.argv.includes('--self-test')) {
  process.stdout.write(JSON.stringify({ schemaVersion: %d, id: 'codex', pluginVersion: '1.0.0', ok: true }) + '\n');
  process.exit(0);
}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: {
        protocol: { name: 'gian.proxy', version: '2.2' },
        plugin: { id: 'codex', version: '1.0.0', displayName: 'Codex' },
        process: { scope: 'session' },
        capabilities: { 'runtime.discover': 1, 'runtime.probe': 1, 'runtime.install.plan': 1 },
        auth: { state: 'authenticated' }
      }
    }) + '\n');
  } else if (req.method === 'catalog.list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { catalogRevision: 'runtime-bootstrap', configOptions: [], slashCommands: [] }
    }) + '\n');
  } else if (req.method === 'runtime.install.plan') {
    const p = req.params;
    const dir = p.runtimeId + '/' + p.version + '/' + p.artifactSha256;
    let entryRel = p.distribution.entryRelativePath;
    if (%q === 'wrong') entryRel = 'bin/evil';
    if (%q === 'empty') entryRel = '';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: {
        installerVersion: 1, runtimeId: p.runtimeId, version: p.version, artifactSha256: p.artifactSha256,
        operation: { kind: 'managed', directory: dir, format: p.distribution.format, entryRelativePath: entryRel, candidates: [] }
      }
    }) + '\n');
  }
});
`, selfTestSchemaVer, planEntryMode, planEntryMode)
		tarBytes := buildTarGz(t, []tarEntrySpec{
			{Name: "manifest.json", Body: mBytes, Mode: 0o644, Typeflag: tar.TypeReg},
			{Name: "proxy.mjs", Body: []byte(script), Mode: 0o755, Typeflag: tar.TypeReg},
			{Name: "assets/logo.png", Body: logoPNG, Mode: 0o644, Typeflag: tar.TypeReg},
		})
		return mBytes, tarBytes
	}

	rtTar := buildTarGz(t, []tarEntrySpec{{Name: "bin/cli", Body: []byte("#!/bin/sh\necho ok\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	compTar := buildTarGz(t, []tarEntrySpec{{Name: "bin/helper", Body: []byte("#!/bin/sh\necho helper\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli.tar.gz"
	compURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/helper.tar.gz"

	signIdx := func(idx CatalogIndexV1) ([]byte, []byte, map[string][]byte) {
		idxBytes, _ := json.Marshal(idx)
		amBytes, _ := json.Marshal(CatalogAssetManifestV1{
			SchemaVersion: 1,
			Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxBytes), Size: int64(len(idxBytes))}},
		})
		sigBytes, _ := json.Marshal(CatalogSignatureEnvelopeV1{
			SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
			Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, amBytes)),
		})
		return sigBytes, amBytes, map[string][]byte{CatalogIndexAssetName: idxBytes}
	}

	// ---- P1-05 (a): Real Node --self-test returning wrong schemaVersion=1 (manifest is 4) MUST fail! ----
	badSTManifest, badSTTar := makeNodeProxyTar(1, "exact")
	badSTURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/bad-st.tar.gz"
	mgrBadST := NewManager(ManagerOptions{
		DataDir:  t.TempDir(),
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			if rawURL == badSTURL {
				return badSTTar, nil
			}
			return nil, fmt.Errorf("unexpected %s", rawURL)
		},
	})
	s0, m0, f0 := signIdx(CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T11:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(badSTManifest), Size: int64(len(badSTManifest))},
				Artifacts: map[PlatformID]DownloadAsset{plat: {URL: badSTURL, SHA256: ComputeSHA256Hex(badSTTar), Size: int64(len(badSTTar))}},
			},
		}},
	})
	if _, err := mgrBadST.VerifyAndApplyCatalog(s0, m0, f0); err != nil {
		t.Fatalf("apply bad-st catalog: %v", err)
	}
	if _, err := mgrBadST.InstallPluginFromCatalog(ctx, "codex", plat); err == nil {
		t.Fatal("P1-05: real Node --self-test with schemaVersion=1 (not 4) MUST fail closed!")
	}

	// ---- P1-05 (b): Real Node runtime.install.plan returning mismatched entryRelativePath MUST fail! ----
	wrongPlanManifest, wrongPlanTar := makeNodeProxyTar(4, "wrong")
	wrongPlanURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/wrong-plan.tar.gz"
	mgrWrongPlan := NewManager(ManagerOptions{
		DataDir:  t.TempDir(),
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case wrongPlanURL:
				return wrongPlanTar, nil
			case rtURL:
				return rtTar, nil
			default:
				return nil, fmt.Errorf("unexpected %s", rawURL)
			}
		},
	})
	sw, mw, fw := signIdx(CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T11:01:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(wrongPlanManifest), Size: int64(len(wrongPlanManifest))},
				Artifacts: map[PlatformID]DownloadAsset{plat: {URL: wrongPlanURL, SHA256: ComputeSHA256Hex(wrongPlanTar), Size: int64(len(wrongPlanTar))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "gen-wrong-plan",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-wp", SHA256: ComputeSHA256Hex([]byte("cert-wp"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/cli",
						Asset: &DownloadAsset{URL: rtURL, SHA256: ComputeSHA256Hex(rtTar), Size: int64(len(rtTar))},
					},
				},
			},
		}},
	})
	if _, err := mgrWrongPlan.VerifyAndApplyCatalog(sw, mw, fw); err != nil {
		t.Fatalf("apply wrong-plan catalog: %v", err)
	}
	if _, err := mgrWrongPlan.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install real Node plugin for wrong-plan test: %v", err)
	}
	if _, err := mgrWrongPlan.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); err == nil {
		t.Fatal("P1-05: real Node runtime.install.plan returning mismatched entryRelativePath MUST fail closed!")
	}

	// ---- P0-03 + P1-05 (c) + P1-06: Real Node valid plugin + runtime + companion, then tamper public entryPath & advance proxy digest ----
	goodManifest, goodTar := makeNodeProxyTar(4, "exact")
	goodURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/good-proxy.tar.gz"
	altManifest, altTar := makeNodeProxyTar(4, "exact")
	altTar = append(altTar, 0x00) // distinct archive digest with same pluginVersion="1.0.0"
	altURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/good-proxy-rebuilt.tar.gz"

	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case goodURL:
				return goodTar, nil
			case rtURL:
				return rtTar, nil
			case compURL:
				return compTar, nil
			default:
				return nil, fmt.Errorf("unexpected %s", rawURL)
			}
		},
	})
	sg, mg, fg := signIdx(CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T11:02:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(goodManifest), Size: int64(len(goodManifest))},
				Artifacts: map[PlatformID]DownloadAsset{plat: {URL: goodURL, SHA256: ComputeSHA256Hex(goodTar), Size: int64(len(goodTar))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "gen-real-1",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-real-1", SHA256: ComputeSHA256Hex([]byte("cert-real-1"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/cli",
						Asset: &DownloadAsset{URL: rtURL, SHA256: ComputeSHA256Hex(rtTar), Size: int64(len(rtTar))},
					},
					Companions: []RuntimeCompanion{{
						ID: "helper",
						Distribution: ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "helper", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/helper",
							Asset: &DownloadAsset{URL: compURL, SHA256: ComputeSHA256Hex(compTar), Size: int64(len(compTar))},
						},
					}},
				},
			},
		}},
	})
	if _, err := mgr.VerifyAndApplyCatalog(sg, mg, fg); err != nil {
		t.Fatalf("apply good catalog: %v", err)
	}
	if _, err := mgr.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("InstallPluginFromCatalog (real Node): %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("InstallManagedRuntimeFromCatalog (real Node): %v", err)
	}

	// P0-03: Modify ONLY persisted public generation.runtime.entryPath while leaving internal RuntimeState intact!
	byPluginPath := filepath.Join(dataDir, "runtimes", "by-plugin", "codex.json")
	origByPlugin, err := os.ReadFile(byPluginPath)
	if err != nil {
		t.Fatalf("read by-plugin: %v", err)
	}
	var doc map[string]any
	_ = json.Unmarshal(origByPlugin, &doc)
	doc["generation"].(map[string]any)["runtime"].(map[string]any)["entryPath"] = "/tmp/forged-evil-binary"
	tamperedBytes, _ := json.MarshalIndent(doc, "", "  ")
	_ = os.WriteFile(byPluginPath, tamperedBytes, 0o600)
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil {
		t.Fatal("P0-03: ActiveRuntimeForPlugin MUST fail closed when public generation.runtime.entryPath is forged!")
	}
	// Restore clean by-plugin file and verify healthy readback.
	_ = os.WriteFile(byPluginPath, origByPlugin, 0o600)
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); err != nil {
		t.Fatalf("expected healthy ActiveRuntimeForPlugin after restore, got %v", err)
	}

	// P1-06: Advance signed Catalog to seq 2 with SAME pluginVersion="1.0.0" but DIFFERENT proxy archive digest!
	// Keeping existing installed proxy MUST fail closed on BOTH InstallManagedRuntimeFromCatalog AND ActiveRuntimeForPlugin!
	sa, ma, fa := signIdx(CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 2, IssuedAt: "2026-12-13T11:03:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(altManifest), Size: int64(len(altManifest))},
				Artifacts: map[PlatformID]DownloadAsset{plat: {URL: altURL, SHA256: ComputeSHA256Hex(altTar), Size: int64(len(altTar))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "gen-real-2",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-real-2", SHA256: ComputeSHA256Hex([]byte("cert-real-2"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/cli",
						Asset: &DownloadAsset{URL: rtURL, SHA256: ComputeSHA256Hex(rtTar), Size: int64(len(rtTar))},
					},
				},
			},
		}},
	})
	if _, err := mgr.VerifyAndApplyCatalog(sa, ma, fa); err != nil {
		t.Fatalf("apply seq 2 catalog: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("P1-06: runtime install with mismatched installed proxy digest MUST fail with ErrChecksumMismatch, got %v", err)
	}
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("P1-06: ActiveRuntimeForPlugin with mismatched signed channel proxy digest MUST fail with ErrChecksumMismatch, got %v", err)
	}
}

func TestR6_P0_03_P1_06_CertifiedGenerationTamperCorruptedCatalogAndRuntimeVersionDrift(t *testing.T) {
	ctx := context.Background()
	pub, priv, _ := ed25519.GenerateKey(nil)
	const keyID = "test-r6-key"
	logoPNG := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("q", 32))
	plat := CurrentPlatform()

	plManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/logo.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(logoPNG)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1"}},
	})
	plTar := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: plManifest, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: []byte("console.log('ok');\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/logo.png", Body: logoPNG, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	rtTar := buildTarGz(t, []tarEntrySpec{{Name: "bin/cli", Body: []byte("#!/bin/sh\necho ok\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	compTar := buildTarGz(t, []tarEntrySpec{{Name: "bin/helper", Body: []byte("#!/bin/sh\necho helper\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	plURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/proxy.tar.gz"
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli.tar.gz"
	compURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/helper.tar.gz"

	signIdx := func(idx CatalogIndexV1) ([]byte, []byte, map[string][]byte) {
		idxB, _ := json.Marshal(idx)
		amB, _ := json.Marshal(CatalogAssetManifestV1{
			SchemaVersion: 1,
			Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
		})
		sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{
			SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
			Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, amB)),
		})
		return sigB, amB, map[string][]byte{CatalogIndexAssetName: idxB}
	}

	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case plURL:
				return plTar, nil
			case rtURL:
				return rtTar, nil
			case compURL:
				return compTar, nil
			default:
				return nil, fmt.Errorf("unexpected %s", rawURL)
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})

	baseIndex := func(seq int, rtVer string) CatalogIndexV1 {
		return CatalogIndexV1{
			SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: seq, IssuedAt: "2026-12-13T12:00:00Z",
			Plugins: []CompiledCatalogEntryV1{{
				PluginID: "codex", DisplayName: "Codex",
				Stable: CatalogChannelEntry{
					PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
					Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{rtVer}},
					Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(plManifest), Size: int64(len(plManifest))},
					Artifacts: map[PlatformID]DownloadAsset{plat: {URL: plURL, SHA256: ComputeSHA256Hex(plTar), Size: int64(len(plTar))}},
					Combination: &CertifiedRuntimeCombination{
						GenerationID: "gen-r6-1",
						Certificate:  ManagedRuntimeCertificate{ID: "cert-r6-1", SHA256: ComputeSHA256Hex([]byte("cert-r6-1"))},
						Runtime: &ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "cli", Version: rtVer, Format: "tar.gz", EntryRelativePath: "bin/cli",
							Asset: &DownloadAsset{URL: rtURL, SHA256: ComputeSHA256Hex(rtTar), Size: int64(len(rtTar))},
						},
						Companions: []RuntimeCompanion{{
							ID: "helper",
							Distribution: ManagedRuntimeDistribution{
								Kind: "native-binary", RuntimeID: "helper", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/helper",
								Asset: &DownloadAsset{URL: compURL, SHA256: ComputeSHA256Hex(compTar), Size: int64(len(compTar))},
							},
						}},
					},
				},
			}},
		}
	}

	s1, m1, f1 := signIdx(baseIndex(1, "1.0.1"))
	if _, err := mgr.VerifyAndApplyCatalog(s1, m1, f1); err != nil {
		t.Fatalf("apply seq 1: %v", err)
	}
	if _, err := mgr.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install plugin: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install runtime: %v", err)
	}

	byPluginPath := filepath.Join(dataDir, "runtimes", "by-plugin", "codex.json")
	origBytes, err := os.ReadFile(byPluginPath)
	if err != nil {
		t.Fatalf("read by-plugin: %v", err)
	}

	// ---- P0-03: Every Codex Round 6 generation tamper counterexample MUST be rejected! ----
	mutators := []struct {
		name string
		fn   func(doc map[string]any)
	}{
		{
			name: "tampered_protocolRange",
			fn: func(doc map[string]any) {
				doc["generation"].(map[string]any)["proxy"].(map[string]any)["protocolRange"] = ">=1.0.0 <2.0.0"
			},
		},
		{
			name: "tampered_ownership_managed_to_external",
			fn: func(doc map[string]any) {
				doc["generation"].(map[string]any)["runtime"].(map[string]any)["ownership"] = "external-app"
			},
		},
		{
			name: "tampered_state_failed",
			fn: func(doc map[string]any) {
				doc["generation"].(map[string]any)["state"] = "failed"
			},
		},
		{
			name: "omitRuntime_public_and_internal",
			fn: func(doc map[string]any) {
				doc["generation"].(map[string]any)["runtime"] = nil
				delete(doc, "runtimeState")
			},
		},
		{
			name: "omitCompanion_public_and_internal",
			fn: func(doc map[string]any) {
				doc["generation"].(map[string]any)["companions"] = []any{}
				doc["companionsMap"] = map[string]any{}
			},
		},
	}
	for _, tc := range mutators {
		var doc map[string]any
		_ = json.Unmarshal(origBytes, &doc)
		tc.fn(doc)
		b, _ := json.MarshalIndent(doc, "", "  ")
		_ = os.WriteFile(byPluginPath, b, 0o600)
		if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil {
			t.Fatalf("P0-03 (R6): ActiveRuntimeForPlugin MUST reject %s!", tc.name)
		}
	}
	_ = os.WriteFile(byPluginPath, origBytes, 0o600)
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); err != nil {
		t.Fatalf("expected clean ActiveRuntimeForPlugin after restore, got %v", err)
	}

	// ---- P1-06 (a): Corrupting Catalog current.json pointer MUST fail closed on ActiveRuntimeForPlugin! ----
	ptrPath := filepath.Join(dataDir, "catalog", "current.json")
	origPtr, err := os.ReadFile(ptrPath)
	if err != nil {
		t.Fatalf("read current.json: %v", err)
	}
	_ = os.WriteFile(ptrPath, []byte(`{}`), 0o600)
	if _, err := mgr.LoadVerifiedCatalog(); err == nil {
		t.Fatal("P1-06 (R6): expected LoadVerifiedCatalog to reject corrupted current.json")
	}
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil {
		t.Fatal("P1-06 (R6): ActiveRuntimeForPlugin MUST fail closed when Catalog pointer is corrupted (no silent unsigned fallback)!")
	}
	_ = os.WriteFile(ptrPath, origPtr, 0o600)

	// ---- P1-06 (b): Advancing signed Catalog with SAME generationId but changed signed Runtime version MUST fail closed! ----
	s2, m2, f2 := signIdx(baseIndex(2, "1.0.9"))
	if _, err := mgr.VerifyAndApplyCatalog(s2, m2, f2); err != nil {
		t.Fatalf("apply seq 2: %v", err)
	}
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil {
		t.Fatal("P1-06 (R6): ActiveRuntimeForPlugin MUST fail closed when same-generation signed Runtime version drifted (1.0.1 vs 1.0.9)!")
	}
}

func TestR7_P1_05_P1_06_P2_01_CatalogFailClosedImmutableGenAndTimestampSyntax(t *testing.T) {
	ctx := context.Background()
	pub, priv, _ := ed25519.GenerateKey(nil)
	const keyID = "test-r7-key"
	logoPNG := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("r", 32))
	plat := CurrentPlatform()

	// Fresh uninitialized dataDir returns ErrNoActiveRuntime cleanly.
	freshMgr := NewManager(ManagerOptions{DataDir: t.TempDir()})
	if _, err := freshMgr.ActiveRuntimeForPlugin("codex"); !errors.Is(err, ErrNoActiveRuntime) {
		t.Fatalf("P1-05 (R7): expected ErrNoActiveRuntime on clean empty dataDir, got %v", err)
	}

	plManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/logo.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(logoPNG)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1", "1.0.2"}},
	})
	plTar := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: plManifest, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: []byte("console.log('ok');\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/logo.png", Body: logoPNG, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	rt1Tar := buildTarGz(t, []tarEntrySpec{{Name: "bin/cli", Body: []byte("#!/bin/sh\necho 1.0.1\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	rt2Tar := buildTarGz(t, []tarEntrySpec{{Name: "bin/cli", Body: []byte("#!/bin/sh\necho 1.0.2\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	plURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/proxy.tar.gz"
	rt1URL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli.tar.gz"
	rt2URL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.2/cli.tar.gz"

	signIdx := func(idx CatalogIndexV1) ([]byte, []byte, map[string][]byte) {
		idxB, _ := json.Marshal(idx)
		amB, _ := json.Marshal(CatalogAssetManifestV1{
			SchemaVersion: 1,
			Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
		})
		sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{
			SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
			Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, amB)),
		})
		return sigB, amB, map[string][]byte{CatalogIndexAssetName: idxB}
	}

	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case plURL:
				return plTar, nil
			case rt1URL:
				return rt1Tar, nil
			case rt2URL:
				return rt2Tar, nil
			default:
				return nil, fmt.Errorf("unexpected %s", rawURL)
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})

	makeIdx := func(seq int, rtVer, rtURL string, rtBytes []byte) CatalogIndexV1 {
		return CatalogIndexV1{
			SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: seq, IssuedAt: "2026-12-13T12:00:00Z",
			Plugins: []CompiledCatalogEntryV1{{
				PluginID: "codex", DisplayName: "Codex",
				Stable: CatalogChannelEntry{
					PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
					Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1", "1.0.2"}},
					Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(plManifest), Size: int64(len(plManifest))},
					Artifacts: map[PlatformID]DownloadAsset{plat: {URL: plURL, SHA256: ComputeSHA256Hex(plTar), Size: int64(len(plTar))}},
					Combination: &CertifiedRuntimeCombination{
						GenerationID: "g1",
						Certificate:  ManagedRuntimeCertificate{ID: "cert-g1", SHA256: ComputeSHA256Hex([]byte("cert-g1"))},
						Runtime: &ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "cli", Version: rtVer, Format: "tar.gz", EntryRelativePath: "bin/cli",
							Asset: &DownloadAsset{URL: rtURL, SHA256: ComputeSHA256Hex(rtBytes), Size: int64(len(rtBytes))},
						},
					},
				},
			}},
		}
	}

	s1, m1, f1 := signIdx(makeIdx(1, "1.0.1", rt1URL, rt1Tar))
	if _, err := mgr.VerifyAndApplyCatalog(s1, m1, f1); err != nil {
		t.Fatalf("apply seq 1: %v", err)
	}
	if _, err := mgr.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install plugin: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install runtime g1@1.0.1: %v", err)
	}

	// ---- P1-05: Deleting or corrupting catalog/current.json MUST reject cached-index installs AND fail closed on ActiveRuntimeForPlugin (NOT ErrNoActiveRuntime!) ----
	ptrPath := filepath.Join(dataDir, "catalog", "current.json")
	origPtr, _ := os.ReadFile(ptrPath)
	_ = os.Remove(ptrPath)
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); err == nil {
		t.Fatal("P1-05 (R7): InstallManagedRuntimeFromCatalog MUST NOT succeed via cached index when current.json is deleted!")
	}
	if _, err := mgr.InstallPluginFromCatalog(ctx, "codex", plat); err == nil {
		t.Fatal("P1-05 (R7): InstallPluginFromCatalog MUST NOT succeed via cached index when current.json is deleted!")
	}
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil || errors.Is(err, ErrNoActiveRuntime) {
		t.Fatalf("P1-05 (R7): ActiveRuntimeForPlugin with deleted current.json MUST fail closed (NOT ErrNoActiveRuntime), got %v", err)
	}
	_ = os.WriteFile(ptrPath, origPtr, 0o600)

	// ---- P2-01: Invalid RFC3339 syntax in activatedAt / installedAt MUST fail closed! ----
	byPluginPath := filepath.Join(dataDir, "runtimes", "by-plugin", "codex.json")
	origByPlugin, _ := os.ReadFile(byPluginPath)
	for _, field := range []string{"activatedAt", "installedAt"} {
		var doc map[string]any
		_ = json.Unmarshal(origByPlugin, &doc)
		doc["generation"].(map[string]any)[field] = "not-a-date"
		badBytes, _ := json.MarshalIndent(doc, "", "  ")
		_ = os.WriteFile(byPluginPath, badBytes, 0o600)
		if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil {
			t.Fatalf("P2-01 (R7): ActiveRuntimeForPlugin MUST reject invalid %s=\"not-a-date\"!", field)
		}
	}
	_ = os.WriteFile(byPluginPath, origByPlugin, 0o600)

	// ---- P1-06: Advancing signed Catalog reusing generationId="g1" with changed runtime 1.0.2 MUST hard-reject reinstall! ----
	s2, m2, f2 := signIdx(makeIdx(2, "1.0.2", rt2URL, rt2Tar))
	if _, err := mgr.VerifyAndApplyCatalog(s2, m2, f2); err != nil {
		t.Fatalf("apply seq 2: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("P1-06 (R7): reusing immutable generationId g1 with changed runtime 1.0.2 MUST fail with ErrChecksumMismatch, got %v", err)
	}
	// Verify on-disk immutable record for g1 still records 1.0.1 (was NOT overwritten)!
	genRaw, _ := os.ReadFile(filepath.Join(dataDir, "runtimes", "generations", "codex", "g1.json"))
	if !strings.Contains(string(genRaw), `"version": "1.0.1"`) {
		t.Fatalf("P1-06 (R7): immutable generation record g1 was overwritten: %s", string(genRaw))
	}
}

func TestR8_P1_05_RejectedImmutableGenUpdatePreservesActiveRuntime(t *testing.T) {
	ctx := context.Background()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519: %v", err)
	}
	const keyID = "r8-p105-key"
	plat := CurrentPlatform()
	logoPNG := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02}
	plManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/logo.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(logoPNG)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1"}},
	})
	plTar := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: plManifest, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: []byte("console.log('ok');\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/logo.png", Body: logoPNG, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	rawBin := []byte("#!/bin/sh\necho raw-runtime-ok\n")
	rawSHA := ComputeSHA256Hex(rawBin)

	plURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/codex.tar.gz"
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli-raw"

	signIdx := func(idx CatalogIndexV1) ([]byte, []byte, map[string][]byte) {
		idxB, _ := json.Marshal(idx)
		amB, _ := json.Marshal(CatalogAssetManifestV1{
			SchemaVersion: 1,
			Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
		})
		sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{
			SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
			Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, amB)),
		})
		return sigB, amB, map[string][]byte{CatalogIndexAssetName: idxB}
	}

	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case plURL:
				return plTar, nil
			case rtURL:
				return rawBin, nil
			default:
				return nil, fmt.Errorf("unexpected url %s", rawURL)
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})

	makeIdx := func(seq int, genID, entryRel string) CatalogIndexV1 {
		return CatalogIndexV1{
			SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: seq, IssuedAt: "2026-12-13T12:00:00Z",
			Plugins: []CompiledCatalogEntryV1{{
				PluginID: "codex", DisplayName: "Codex",
				Stable: CatalogChannelEntry{
					PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
					Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
					Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(plManifest), Size: int64(len(plManifest))},
					Artifacts: map[PlatformID]DownloadAsset{plat: {URL: plURL, SHA256: ComputeSHA256Hex(plTar), Size: int64(len(plTar))}},
					Combination: &CertifiedRuntimeCombination{
						GenerationID: genID,
						Certificate:  ManagedRuntimeCertificate{ID: "cert-" + genID, SHA256: ComputeSHA256Hex([]byte("cert-" + genID))},
						Runtime: &ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "raw", EntryRelativePath: entryRel,
							Asset: &DownloadAsset{URL: rtURL, SHA256: rawSHA, Size: int64(len(rawBin))},
						},
					},
				},
			}},
		}
	}

	// 1. Install signed g1 with raw entryRelativePath="bin/cli-a".
	s1, m1, f1 := signIdx(makeIdx(1, "g1", "bin/cli-a"))
	if _, err := mgr.VerifyAndApplyCatalog(s1, m1, f1); err != nil {
		t.Fatalf("apply seq 1: %v", err)
	}
	if _, err := mgr.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install plugin: %v", err)
	}
	installedG1, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat)
	if err != nil {
		t.Fatalf("install g1: %v", err)
	}
	origExecPath := installedG1.Runtime.EntryPath
	if _, err := os.Stat(origExecPath); err != nil {
		t.Fatalf("expected original raw executable %q to exist: %v", origExecPath, err)
	}

	// 2. Apply seq 2 reusing generationId="g1" with identical runtimeId/version/sha256 but changed entryRelativePath="bin/cli-b".
	s2, m2, f2 := signIdx(makeIdx(2, "g1", "bin/cli-b"))
	if _, err := mgr.VerifyAndApplyCatalog(s2, m2, f2); err != nil {
		t.Fatalf("apply seq 2: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("P1-05 (R8): reusing g1 with changed raw entryRelativePath MUST fail with ErrChecksumMismatch, got %v", err)
	}

	// 3. Original executable MUST remain 100% intact on disk and NOT be destroyed!
	origBytes, err := os.ReadFile(origExecPath)
	if err != nil || string(origBytes) != string(rawBin) {
		t.Fatalf("P1-05 (R8): rejected immutable-gen update destroyed original executable %q (err=%v)", origExecPath, err)
	}
	altPath := filepath.Join(filepath.Dir(origExecPath), "cli-b")
	if _, err := os.Stat(altPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("P1-05 (R8): rejected entryRelativePath %q leaked into active targetDir!", altPath)
	}

	// 4. Even a NEW generation g2 targeting the same (runtimeId, version, raw sha256) with a conflicting
	// raw entryRelativePath MUST NOT destroy g1's protected active targetDir!
	s3, m3, f3 := signIdx(makeIdx(3, "g2", "bin/cli-b"))
	if _, err := mgr.VerifyAndApplyCatalog(s3, m3, f3); err != nil {
		t.Fatalf("apply seq 3: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("P1-05 (R8): conflicting layout on protected active targetDir MUST fail with ErrChecksumMismatch, got %v", err)
	}
	if _, err := os.Stat(origExecPath); err != nil {
		t.Fatalf("P1-05 (R8): protected active executable %q was destroyed: %v", origExecPath, err)
	}
	// Active readback for g1 MUST still succeed under seq 3 (g1's proxy matches and runtime is intact)!
	active, err := mgr.ActiveRuntimeForPlugin("codex")
	if err != nil || active == nil || active.GenerationID != "g1" || active.Runtime.EntryPath != origExecPath {
		t.Fatalf("P1-05 (R8): previous active runtime g1 readback failed after rejected updates: active=%+v err=%v", active, err)
	}
}

func TestR8_P2_02_StrictRFC3339TimestampValidation(t *testing.T) {
	validCases := []string{
		"2026-12-13T10:30:00Z",
		"2026-12-13T10:30:00.123456789Z",
		"2026-12-13T10:30:00+08:00",
		"2026-12-13T23:59:59-23:59",
		"2024-02-29T00:00:00Z", // leap year
	}
	for _, ts := range validCases {
		if !isValidRFC3339Timestamp(ts) {
			t.Fatalf("P2-02 (R8): valid RFC3339 timestamp %q was rejected", ts)
		}
	}

	invalidCases := []string{
		"",
		"not-a-date",
		"2026-12-13T10:30:00+24:00",
		"2026-12-13T10:30:00-24:00",
		"2026-12-13T10:30:00+08:60",
		"2026-12-13T1:30:00Z",
		"2026-12-13T10:3:00Z",
		"2026-12-13T10:30:5Z",
		"2026-1-13T10:30:00Z",
		"2026-12-3T10:30:00Z",
		"2026-02-30T10:30:00Z",
		"2025-02-29T10:30:00Z",
		"2026-12-13t10:30:00z",
		"2026-12-13 10:30:00Z",
		"2026-12-13T24:00:00Z",
		" 2026-12-13T10:30:00Z",
	}
	for _, ts := range invalidCases {
		if isValidRFC3339Timestamp(ts) {
			t.Fatalf("P2-02 (R8): permissive RFC3339 validator accepted invalid timestamp %q", ts)
		}
	}

	// End-to-end ActiveRuntimeForPlugin check with the exact Codex counterexamples!
	ctx := context.Background()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	const keyID = "r8-p202-key"
	plat := CurrentPlatform()
	logoPNG := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02}
	plManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/logo.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(logoPNG)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1"}},
	})
	plTar := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: plManifest, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: []byte("console.log('ok');\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/logo.png", Body: logoPNG, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	rtTar := buildTarGz(t, []tarEntrySpec{{Name: "bin/cli", Body: []byte("#!/bin/sh\necho ok\n"), Mode: 0o755, Typeflag: tar.TypeReg}})
	plURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/codex.tar.gz"
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli.tar.gz"
	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			if rawURL == plURL {
				return plTar, nil
			}
			return rtTar, nil
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})
	idx := CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T12:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(plManifest), Size: int64(len(plManifest))},
				Artifacts: map[PlatformID]DownloadAsset{plat: {URL: plURL, SHA256: ComputeSHA256Hex(plTar), Size: int64(len(plTar))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "g-ts",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-ts", SHA256: ComputeSHA256Hex([]byte("cert-ts"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/cli",
						Asset: &DownloadAsset{URL: rtURL, SHA256: ComputeSHA256Hex(rtTar), Size: int64(len(rtTar))},
					},
				},
			},
		}},
	}
	idxB, _ := json.Marshal(idx)
	amB, _ := json.Marshal(CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
	})
	sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{
		SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, amB)),
	})
	if _, err := mgr.VerifyAndApplyCatalog(sigB, amB, map[string][]byte{CatalogIndexAssetName: idxB}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if _, err := mgr.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install plugin: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install runtime: %v", err)
	}

	byPluginPath := filepath.Join(dataDir, "runtimes", "by-plugin", "codex.json")
	origByPlugin, _ := os.ReadFile(byPluginPath)
	for _, badTS := range []string{"2026-12-13T10:30:00+24:00", "2026-12-13T1:30:00Z"} {
		for _, field := range []string{"activatedAt", "installedAt"} {
			var doc map[string]any
			_ = json.Unmarshal(origByPlugin, &doc)
			doc["generation"].(map[string]any)[field] = badTS
			badBytes, _ := json.MarshalIndent(doc, "", "  ")
			_ = os.WriteFile(byPluginPath, badBytes, 0o600)
			if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil {
				t.Fatalf("P2-02 (R8): ActiveRuntimeForPlugin MUST reject %s=%q!", field, badTS)
			}
		}
	}
}

func TestR9_P1_04_OverlappingPrimaryAndCompanionTargetDirRejectedWithoutActivating(t *testing.T) {
	ctx := context.Background()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519: %v", err)
	}
	const keyID = "r9-p104-key"
	plat := CurrentPlatform()
	logoPNG := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02}
	plManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/logo.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(logoPNG)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1"}},
	})
	plTar := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: plManifest, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: []byte("console.log('ok');\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/logo.png", Body: logoPNG, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	rawBin := []byte("#!/bin/sh\necho shared-raw-bin\n")
	rawSHA := ComputeSHA256Hex(rawBin)
	plURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/codex.tar.gz"
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli-raw"

	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			if rawURL == plURL {
				return plTar, nil
			}
			return rawBin, nil
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})

	// Signed combination where primary runtime AND companion map to the EXACT same content-addressed
	// targetDir (cli/1.0.1/<rawSHA>) with distinct raw entryRelativePaths ("bin/primary" vs "bin/companion")!
	idx := CatalogIndexV1{
		SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: 1, IssuedAt: "2026-12-13T12:00:00Z",
		Plugins: []CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
				Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(plManifest), Size: int64(len(plManifest))},
				Artifacts: map[PlatformID]DownloadAsset{plat: {URL: plURL, SHA256: ComputeSHA256Hex(plTar), Size: int64(len(plTar))}},
				Combination: &CertifiedRuntimeCombination{
					GenerationID: "g-overlap",
					Certificate:  ManagedRuntimeCertificate{ID: "cert-overlap", SHA256: ComputeSHA256Hex([]byte("cert-overlap"))},
					Runtime: &ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "raw", EntryRelativePath: "bin/primary",
						Asset: &DownloadAsset{URL: rtURL, SHA256: rawSHA, Size: int64(len(rawBin))},
					},
					Companions: []RuntimeCompanion{{
						ID: "helper",
						Distribution: ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "raw", EntryRelativePath: "bin/companion",
							Asset: &DownloadAsset{URL: rtURL, SHA256: rawSHA, Size: int64(len(rawBin))},
						},
					}},
				},
			},
		}},
	}
	idxB, _ := json.Marshal(idx)
	amB, _ := json.Marshal(CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
	})
	sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{
		SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, amB)),
	})
	if _, err := mgr.VerifyAndApplyCatalog(sigB, amB, map[string][]byte{CatalogIndexAssetName: idxB}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if _, err := mgr.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install plugin: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("P1-04 (R9): overlapping primary/companion raw targetDir MUST fail with ErrChecksumMismatch, got %v", err)
	}
	// Pointer MUST NOT have been activated!
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); !errors.Is(err, ErrNoActiveRuntime) {
		t.Fatalf("P1-04 (R9): rejected overlapping install MUST NOT activate pointer, got err=%v", err)
	}
}

func TestR10_P1_05_NonExecutableNativeCompanionInSignedTarRejected(t *testing.T) {
	ctx := context.Background()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519: %v", err)
	}
	const keyID = "r10-p105-key"
	plat := CurrentPlatform()
	logoPNG := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02}
	plManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/logo.png", "mediaType": "image/png", "sha256": ComputeSHA256Hex(logoPNG)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"1.0.1"}},
	})
	plTar := buildTarGz(t, []tarEntrySpec{
		{Name: "manifest.json", Body: plManifest, Mode: 0o644, Typeflag: tar.TypeReg},
		{Name: "proxy.mjs", Body: []byte("console.log('ok');\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "assets/logo.png", Body: logoPNG, Mode: 0o644, Typeflag: tar.TypeReg},
	})
	// Signed shared tar archive with executable primary (0755) and NON-executable native companion (0600)!
	badSharedTar := buildTarGz(t, []tarEntrySpec{
		{Name: "bin/cli", Body: []byte("#!/bin/sh\necho primary\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "bin/helper", Body: []byte("#!/bin/sh\necho helper\n"), Mode: 0o600, Typeflag: tar.TypeReg},
	})
	goodSharedTar := buildTarGz(t, []tarEntrySpec{
		{Name: "bin/cli", Body: []byte("#!/bin/sh\necho primary\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "bin/helper", Body: []byte("#!/bin/sh\necho helper\n"), Mode: 0o755, Typeflag: tar.TypeReg},
	})

	plURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/codex.tar.gz"
	badRtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli-bad.tar.gz"
	goodRtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.1/cli-good.tar.gz"

	dataDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		DataDir:  dataDir,
		Verifier: NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case plURL:
				return plTar, nil
			case badRtURL:
				return badSharedTar, nil
			case goodRtURL:
				return goodSharedTar, nil
			default:
				return nil, fmt.Errorf("unexpected url %s", rawURL)
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})

	signAndApply := func(seq int, genID, rtURL string, tarBytes []byte) {
		tarSHA := ComputeSHA256Hex(tarBytes)
		idx := CatalogIndexV1{
			SchemaVersion: 1, SourceID: OfficialSourceID, Sequence: seq, IssuedAt: "2026-12-13T12:00:00Z",
			Plugins: []CompiledCatalogEntryV1{{
				PluginID: "codex", DisplayName: "Codex",
				Stable: CatalogChannelEntry{
					PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
					Runtime:   &RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"1.0.1"}},
					Manifest:  &DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: ComputeSHA256Hex(plManifest), Size: int64(len(plManifest))},
					Artifacts: map[PlatformID]DownloadAsset{plat: {URL: plURL, SHA256: ComputeSHA256Hex(plTar), Size: int64(len(plTar))}},
					Combination: &CertifiedRuntimeCombination{
						GenerationID: genID,
						Certificate:  ManagedRuntimeCertificate{ID: "cert-" + genID, SHA256: ComputeSHA256Hex([]byte("cert-" + genID))},
						Runtime: &ManagedRuntimeDistribution{
							Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/cli",
							Asset: &DownloadAsset{URL: rtURL, SHA256: tarSHA, Size: int64(len(tarBytes))},
						},
						Companions: []RuntimeCompanion{{
							ID: "helper",
							Distribution: ManagedRuntimeDistribution{
								Kind: "native-binary", RuntimeID: "cli", Version: "1.0.1", Format: "tar.gz", EntryRelativePath: "bin/helper",
								Asset: &DownloadAsset{URL: rtURL, SHA256: tarSHA, Size: int64(len(tarBytes))},
							},
						}},
					},
				},
			}},
		}
		idxB, _ := json.Marshal(idx)
		amB, _ := json.Marshal(CatalogAssetManifestV1{
			SchemaVersion: 1,
			Files:         []CatalogAssetEntry{{Path: CatalogIndexAssetName, SHA256: ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
		})
		sigB, _ := json.Marshal(CatalogSignatureEnvelopeV1{
			SchemaVersion: 1, Algorithm: "Ed25519", KeyID: keyID, SignedAsset: OfficialSignedAssetName,
			Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, amB)),
		})
		if _, err := mgr.VerifyAndApplyCatalog(sigB, amB, map[string][]byte{CatalogIndexAssetName: idxB}); err != nil {
			t.Fatalf("apply seq %d: %v", seq, err)
		}
	}

	// 1. Non-executable (0600) native companion MUST be rejected at staging/install!
	signAndApply(1, "g-nonexec", badRtURL, badSharedTar)
	if _, err := mgr.InstallPluginFromCatalog(ctx, "codex", plat); err != nil {
		t.Fatalf("install plugin: %v", err)
	}
	if _, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("R10-P1-05: non-executable native companion (0600) MUST fail with ErrInvalidManifest, got %v", err)
	}
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); !errors.Is(err, ErrNoActiveRuntime) {
		t.Fatalf("R10-P1-05: non-executable companion install must not activate pointer, got err=%v", err)
	}

	// 2. Valid executable (0755) primary + companion activates cleanly; stripping exec bit on disk afterward
	// MUST cause ActiveRuntimeForPlugin to fail closed!
	signAndApply(2, "g-exec-ok", goodRtURL, goodSharedTar)
	gen, err := mgr.InstallManagedRuntimeFromCatalog(ctx, "codex", plat)
	if err != nil {
		t.Fatalf("install valid executable shared tar: %v", err)
	}
	if len(gen.Companions) != 1 {
		t.Fatalf("expected 1 companion, got %d", len(gen.Companions))
	}
	if err := os.Chmod(gen.Companions[0].EntryPath, 0o600); err != nil {
		t.Fatalf("chmod 0600 companion: %v", err)
	}
	if _, err := mgr.ActiveRuntimeForPlugin("codex"); err == nil {
		t.Fatal("R10-P1-05: ActiveRuntimeForPlugin MUST fail closed when native companion loses executable bit!")
	}
}
