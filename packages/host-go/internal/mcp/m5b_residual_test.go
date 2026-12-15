package mcp

import (
	"os"
	"path/filepath"
	"testing"
)

// TestM5B_M4_P0_3_RemoveSidecarNeverDeletesRegularFileOrSymlink verifies that
// removeSidecarExecProvenance validates sidecarDir via os.Lstat and never removes
// a pre-existing regular file, symlink, or unrelated empty directory at sidecarDir.
func TestM5B_M4_P0_3_RemoveSidecarNeverDeletesRegularFileOrSymlink(t *testing.T) {
	base := t.TempDir()

	// 1. Pre-existing regular file at sidecarDir MUST NOT be deleted.
	regPath := filepath.Join(base, "precious-file")
	if err := os.WriteFile(regPath, []byte("keep-me"), 0o600); err != nil {
		t.Fatalf("write regular file: %v", err)
	}
	removeSidecarExecProvenance(regPath, "db-key-1", "inter-1", 1)
	raw, err := os.ReadFile(regPath)
	if err != nil || string(raw) != "keep-me" {
		t.Fatalf("M4 P0-3: regular file at sidecarDir was damaged or deleted: err=%v data=%q", err, string(raw))
	}

	// 2. Pre-existing symlink at sidecarDir MUST NOT be deleted (nor its target).
	targetDir := filepath.Join(base, "real-target-dir")
	if err := os.MkdirAll(targetDir, 0o700); err != nil {
		t.Fatalf("mkdir targetDir: %v", err)
	}
	symPath := filepath.Join(base, "symlink-sidecar")
	if err := os.Symlink(targetDir, symPath); err != nil {
		t.Fatalf("create symlink: %v", err)
	}
	removeSidecarExecProvenance(symPath, "db-key-1", "inter-1", 1)
	if fi, err := os.Lstat(symPath); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("M4 P0-3: symlink at sidecarDir was removed or altered: err=%v fi=%v", err, fi)
	}
	if _, err := os.Stat(targetDir); err != nil {
		t.Fatalf("M4 P0-3: symlink target directory was removed: %v", err)
	}

	// 3. Unrelated empty directory without our sidecar file MUST NOT be deleted.
	unrelatedDir := filepath.Join(base, "unrelated-empty-dir")
	if err := os.MkdirAll(unrelatedDir, 0o700); err != nil {
		t.Fatalf("mkdir unrelatedDir: %v", err)
	}
	removeSidecarExecProvenance(unrelatedDir, "db-key-1", "inter-1", 1)
	if fi, err := os.Lstat(unrelatedDir); err != nil || !fi.IsDir() {
		t.Fatalf("M4 P0-3: unrelated empty directory was deleted: err=%v", err)
	}

	// 4. Genuine sidecar directory containing a written sidecar provenance file IS removed when emptied.
	ownedDir := filepath.Join(base, "owned-sidecar")
	if err := writeSidecarExecProvenance(ownedDir, "db-key-1", "inter-1", 1, `{"state":"executed"}`); err != nil {
		t.Fatalf("writeSidecarExecProvenance: %v", err)
	}
	removeSidecarExecProvenance(ownedDir, "db-key-1", "inter-1", 1)
	if _, err := os.Lstat(ownedDir); !os.IsNotExist(err) {
		t.Fatalf("M4 P0-3: expected owned empty sidecar dir to be cleaned up, got err=%v", err)
	}
}
