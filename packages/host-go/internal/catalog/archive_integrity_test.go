package catalog

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestArchiveChecksGzipTrailer(t *testing.T) {
	archive := buildTarGz(t, []tarEntrySpec{{Name: "entry", Body: []byte("payload")}})
	archive[len(archive)-8] ^= 1 // Corrupt only the gzip CRC, after tar EOF.
	if _, err := ExtractPluginArchive(archive, t.TempDir()); !errors.Is(err, gzip.ErrChecksum) {
		t.Fatalf("bad gzip checksum: %v", err)
	}
}

func TestArchiveStreamLimitIncludesTail(t *testing.T) {
	archive := buildTarGz(t, []tarEntrySpec{{Name: "entry", Body: []byte("data")}})
	var tail bytes.Buffer
	gz := gzip.NewWriter(&tail)
	if _, err := gz.Write(make([]byte, 1<<20)); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	policy := extractPolicy{maxSingleFile: 4, maxUnpackedBytes: 4, maxEntries: 1}
	if _, err := extractTarGz(append(archive, tail.Bytes()...), t.TempDir(), policy); !errors.Is(err, ErrArchiveLimit) {
		t.Fatalf("gzip tail exceeded the unpacked stream budget: %v", err)
	}
}

func TestTruncatedEntryLeavesNoPartialFile(t *testing.T) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: "entry", Mode: 0o755, Size: 10}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write([]byte("short")); err != nil {
		t.Fatal(err)
	}
	// End the gzip stream halfway through the declared file.
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if _, err := ExtractPluginArchive(buf.Bytes(), dir); err == nil {
		t.Fatal("accepted truncated entry")
	}
	if _, err := os.Stat(filepath.Join(dir, "entry")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("partial executable still present: stat error = %v", err)
	}
}
