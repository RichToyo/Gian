package catalog

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRuntimeArchiveExceptionsMatchDevPins(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "host", "src", "runtime", "dev-runtime-coordinates.json"))
	if err != nil {
		t.Fatal(err)
	}
	var coordinates []struct {
		PluginID string
		Asset    struct{ SHA256 string }
	}
	if err := json.Unmarshal(data, &coordinates); err != nil {
		t.Fatal(err)
	}
	pins := map[string]string{}
	for _, c := range coordinates {
		pins[c.PluginID] = c.Asset.SHA256
	}
	if pins["codex"] != codexPAXMtimeSHA256 || pins["kimi"] != kimiGNUTarSHA256 {
		t.Fatal("check the new upstream tar headers with ExtractManagedRuntimeArchive before updating format exceptions")
	}
}

func TestRuntimeArchiveExceptionsRejectUnpinnedBytes(t *testing.T) {
	for _, header := range []tar.Header{
		{Name: "kimi", Format: tar.FormatGNU, Typeflag: tar.TypeReg},
		{Name: "bin/codex", Format: tar.FormatPAX, Typeflag: tar.TypeReg, ModTime: time.Unix(1, 123)},
	} {
		t.Run(header.Name, func(t *testing.T) {
			var buf bytes.Buffer
			gz := gzip.NewWriter(&buf)
			tw := tar.NewWriter(gz)
			if err := tw.WriteHeader(&header); err != nil {
				t.Fatal(err)
			}
			if err := tw.Close(); err != nil {
				t.Fatal(err)
			}
			if err := gz.Close(); err != nil {
				t.Fatal(err)
			}
			for _, extract := range []func([]byte, string) ([]ReceiptFileEntry, error){ExtractManagedRuntimeArchive, ExtractPluginArchive} {
				dest, err := filepath.EvalSymlinks(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				if _, err := extract(buf.Bytes(), dest); !errors.Is(err, ErrPathTraversal) {
					t.Fatalf("expected archive policy rejection, got %v", err)
				}
			}
		})
	}
}
