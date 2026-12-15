package catalog

import (
	"archive/tar"
	"os"
	"path/filepath"
	"testing"
)

// TestHostP11_ExtractPluginArchivePreservesExecBit verifies HOST-P1-1:
// native Go proxy binaries extracted from plugin archives keep executable mode 0o755
// while non-executable files remain 0o600.
func TestHostP11_ExtractPluginArchivePreservesExecBit(t *testing.T) {
	archive := buildTarGz(t, []tarEntrySpec{
		{Name: "codex-proxy", Body: []byte("#!/bin/sh\necho ok\n"), Mode: 0o755, Typeflag: tar.TypeReg},
		{Name: "manifest.json", Body: []byte(`{"id":"codex"}`), Mode: 0o644, Typeflag: tar.TypeReg},
	})
	dest := t.TempDir()
	entries, err := ExtractPluginArchive(archive, dest)
	if err != nil {
		t.Fatalf("ExtractPluginArchive: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(entries))
	}
	binInfo, err := os.Stat(filepath.Join(dest, "codex-proxy"))
	if err != nil {
		t.Fatalf("stat codex-proxy: %v", err)
	}
	if binInfo.Mode().Perm()&0o111 == 0 {
		t.Fatalf("expected executable bit preserved on native proxy binary, got mode %o", binInfo.Mode().Perm())
	}
	if binInfo.Mode().Perm() != 0o755 {
		t.Fatalf("expected 0755 on native proxy binary, got %o", binInfo.Mode().Perm())
	}
	mfInfo, err := os.Stat(filepath.Join(dest, "manifest.json"))
	if err != nil {
		t.Fatalf("stat manifest.json: %v", err)
	}
	if mfInfo.Mode().Perm()&0o111 != 0 {
		t.Fatalf("expected non-executable manifest.json, got mode %o", mfInfo.Mode().Perm())
	}
}
