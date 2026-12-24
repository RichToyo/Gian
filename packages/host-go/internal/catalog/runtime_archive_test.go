package catalog

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type devRuntimePin struct {
	PluginID, RuntimeID, Version, Format, EntryRelativePath string
	Asset                                                   struct {
		SHA256, URL string
		Size        int
	}
}

func devRuntimePins(t *testing.T) map[string]devRuntimePin {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "host", "src", "runtime", "dev-runtime-coordinates.json"))
	if err != nil {
		t.Fatal(err)
	}
	var coordinates []devRuntimePin
	if err := json.Unmarshal(data, &coordinates); err != nil {
		t.Fatal(err)
	}
	pins := map[string]devRuntimePin{}
	for _, c := range coordinates {
		pins[c.PluginID] = c
	}
	return pins
}

func TestRuntimeArchivePinsExcludeLegacyBytes(t *testing.T) {
	// The Host accepts safe PAX and GNU metadata, but new releases must ship repacked assets.
	const codexPAXMtimeSHA256 = "f5ddaf7d46079c0129c96a7f338aaa45720dc01ff0c27354c211e7beeecc9333"
	const kimiGNUTarSHA256 = "4dd93fc378c358e1f166b3b81e364999255fd48bb3ece71b584b81b06e562221"
	pins := devRuntimePins(t)
	for _, id := range []string{"codex", "kimi"} {
		pin := pins[id]
		prefix := "https://github.com/RichToyo/Gian-Proxies/releases/download/proxy-" + id + "-v" + BundledProxyVersions[id] + "/"
		if pin.Format != "tar.gz" || !strings.HasPrefix(pin.Asset.URL, prefix) ||
			!sha256HexPattern.MatchString(pin.Asset.SHA256) || pin.Asset.SHA256 == codexPAXMtimeSHA256 || pin.Asset.SHA256 == kimiGNUTarSHA256 {
			t.Fatalf("%s must use a repacked release asset", id)
		}
	}
}

// Point MANAGED_RUNTIME_CANDIDATES_DIR at build-managed-runtime-candidates.mjs output.
// Use real bytes with only the HTTP fetch replaced; never run a downloaded program here.
func TestManagedRuntimeCandidatesInstall(t *testing.T) {
	dir := os.Getenv("MANAGED_RUNTIME_CANDIDATES_DIR")
	if dir == "" {
		t.Skip("local Runtime artifacts not supplied")
	}
	data, err := os.ReadFile(filepath.Join(dir, "runtime-candidates.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Candidates []struct {
			Provider, Version, Format, EntryRelativePath string
			Asset                                        struct {
				Name, URL, SHA256 string
				Size              int
				Publish           bool
			}
			Entry struct{ SHA256 string }
		}
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatal(err)
	}
	pins := devRuntimePins(t)
	for _, c := range manifest.Candidates {
		id := c.Provider
		switch id {
		case "antigravity":
			id = "io.gian.antigravity"
		case "dsh":
			id = "ai.deepseek.harness"
		}
		pin, ok := pins[id]
		if !ok {
			t.Fatalf("unknown or duplicate provider %q", id)
		}
		delete(pins, id)
		t.Run(id, func(t *testing.T) {
			if c.Version != pin.Version || c.Format != pin.Format || c.EntryRelativePath != pin.EntryRelativePath ||
				!c.Asset.Publish || filepath.Base(c.Asset.Name) != c.Asset.Name || c.Asset.SHA256 != pin.Asset.SHA256 || c.Asset.Size != pin.Asset.Size {
				t.Fatal("candidate differs from Dev coordinate")
			}
			raw, err := os.ReadFile(filepath.Join(dir, c.Asset.Name))
			if err != nil || len(raw) != pin.Asset.Size || ComputeSHA256Hex(raw) != pin.Asset.SHA256 {
				t.Fatalf("asset integrity check failed: %v", err)
			}
			if c.Format == "tar.gz" {
				gz, err := gzip.NewReader(bytes.NewReader(raw))
				if err != nil {
					t.Fatal(err)
				}
				defer gz.Close()
				tr := tar.NewReader(gz)
				count := 0
				for {
					h, err := tr.Next()
					if err == io.EOF {
						break
					}
					if err != nil || h.Format != tar.FormatUSTAR || h.Typeflag != tar.TypeReg || len(h.PAXRecords) != 0 {
						t.Fatalf("expected a strict USTAR regular file, got %+v: %v", h, err)
					}
					count++
				}
				t.Logf("%d strict USTAR files", count)
			}
			// InstallManagedRuntime calls ExtractManagedRuntimeArchive for tar.gz and writes raw entries directly.
			m := NewManager(ManagerOptions{DataDir: t.TempDir(), Fetcher: func(context.Context, string, int64) ([]byte, error) {
				return raw, nil
			}})
			st, err := m.InstallManagedRuntime(t.Context(), ManagedRuntimeInstallRequest{
				RuntimeID: pin.RuntimeID, Version: pin.Version, Format: pin.Format, EntryRelativePath: pin.EntryRelativePath,
				ArtifactURL: c.Asset.URL, ArtifactSHA256: pin.Asset.SHA256,
			})
			if err != nil {
				t.Fatal(err)
			}
			entry, err := os.ReadFile(st.EntryPath)
			if err != nil || ComputeSHA256Hex(entry) != c.Entry.SHA256 {
				t.Fatalf("installed entry integrity check failed: %v", err)
			}
			t.Logf("installed %s %s %s", pin.Version, pin.Format, pin.Asset.SHA256)
		})
	}
	if len(pins) != 0 {
		t.Fatalf("missing candidates: %v", pins)
	}
}

func runtimeTarGz(t *testing.T, format tar.Format, headers ...tar.Header) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, h := range headers {
		h.Format = format
		if format == tar.FormatPAX {
			h.ModTime = time.Unix(123456789, 987654321)
		}
		if err := tw.WriteHeader(&h); err != nil {
			t.Fatal(err)
		}
		if h.Typeflag == tar.TypeReg && h.Size > 0 {
			if _, err := tw.Write([]byte("data")); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestRuntimeArchiveFormats(t *testing.T) {
	for _, format := range []tar.Format{tar.FormatPAX, tar.FormatGNU} {
		t.Run(format.String(), func(t *testing.T) {
			name := "bin/" + strings.Repeat("tool", 30)
			file := tar.Header{Name: name, Typeflag: tar.TypeReg, Size: 4, Mode: 0o755}
			if format == tar.FormatPAX {
				file.AccessTime, file.ChangeTime = time.Unix(100, 1), time.Unix(101, 2)
				file.PAXRecords = map[string]string{"path": name, "size": "4"}
			}
			archive := runtimeTarGz(t, format, tar.Header{Name: "bin/", Typeflag: tar.TypeDir}, file)
			dest := t.TempDir()
			files, err := ExtractManagedRuntimeArchive(archive, dest)
			if err != nil {
				t.Fatal(err)
			}
			if len(files) != 1 || files[0].Path != name || files[0].Size != 4 || files[0].SHA256 != ComputeSHA256Hex([]byte("data")) {
				t.Fatalf("unexpected receipt: %+v", files)
			}
			if data, err := os.ReadFile(filepath.Join(dest, name)); err != nil || string(data) != "data" {
				t.Fatalf("unexpected extracted data %q: %v", data, err)
			}
			if _, err := ExtractPluginArchive(runtimeTarGz(t, format, file), t.TempDir()); !errors.Is(err, ErrPathTraversal) {
				t.Fatalf("expected plugin format rejection, got %v", err)
			}
		})
	}
}

func TestRuntimeArchiveRejectsUnsafeHeaders(t *testing.T) {
	for _, format := range []tar.Format{tar.FormatPAX, tar.FormatGNU} {
		t.Run(format.String(), func(t *testing.T) {
			// Force an extended name whose unsafe suffix is outside the base header.
			for _, h := range []tar.Header{
				{Name: strings.Repeat("a", 110) + "/../evil", Typeflag: tar.TypeReg},
				{Name: "/absolute", Typeflag: tar.TypeReg},
				{Name: "/", Typeflag: tar.TypeDir},
				{Name: "dir/", Typeflag: tar.TypeDir, Size: 4},
				{Name: "./.gian-runtime-artifact.json", Typeflag: tar.TypeReg},
				{Name: "bin/codex", Typeflag: tar.TypeSymlink, Linkname: "../evil"},
				{Name: "kimi", Typeflag: tar.TypeLink, Linkname: "target"},
				{Name: "kimi", Typeflag: tar.TypeReg, Linkname: "spoof"},
				{Name: "device", Typeflag: tar.TypeChar},
				{Name: "pipe", Typeflag: tar.TypeFifo},
			} {
				if _, err := ExtractManagedRuntimeArchive(runtimeTarGz(t, format, h), t.TempDir()); !errors.Is(err, ErrPathTraversal) {
					t.Errorf("expected rejection for %q (type %q), got %v", h.Name, h.Typeflag, err)
				}
			}
		})
	}
	for _, h := range []tar.Header{
		{Name: "../evil", Typeflag: tar.TypeReg, PAXRecords: map[string]string{"path": "../evil"}},
		{Name: "bin/codex", Typeflag: tar.TypeReg, PAXRecords: map[string]string{"SCHILY.xattr.user.flag": "override"}},
		{Name: "bin/codex", Typeflag: tar.TypeReg, PAXRecords: map[string]string{"vendor.unknown": "value"}},
	} {
		if _, err := ExtractManagedRuntimeArchive(runtimeTarGz(t, tar.FormatPAX, h), t.TempDir()); !errors.Is(err, ErrPathTraversal) {
			t.Errorf("expected rejection for PAX records %v, got %v", h.PAXRecords, err)
		}
	}
}

func TestRuntimeArchiveFormatLimits(t *testing.T) {
	for _, format := range []tar.Format{tar.FormatPAX, tar.FormatGNU} {
		first := tar.Header{Name: "one", Typeflag: tar.TypeReg, Size: 4}
		if format == tar.FormatPAX {
			first.PAXRecords = map[string]string{"size": "4"}
		}
		archive := runtimeTarGz(t, format, first, tar.Header{Name: "two", Typeflag: tar.TypeReg, Size: 4})
		for _, policy := range []extractPolicy{
			{runtimeArchive: true, maxSingleFile: 3, maxUnpackedBytes: 8, maxEntries: 2},
			{runtimeArchive: true, maxSingleFile: 4, maxUnpackedBytes: 7, maxEntries: 2},
			{runtimeArchive: true, maxSingleFile: 4, maxUnpackedBytes: 8, maxEntries: 1},
		} {
			if _, err := extractTarGz(archive, t.TempDir(), policy); !errors.Is(err, ErrArchiveLimit) {
				t.Errorf("expected %s limit rejection for %+v, got %v", format, policy, err)
			}
		}
	}
}
