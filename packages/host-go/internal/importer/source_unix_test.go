//go:build unix

package importer

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestSnapshotRejectsNonRegularSources(t *testing.T) {
	db := filepath.Join(t.TempDir(), "legacy.db")
	if err := os.WriteFile(db, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// SHM is not fingerprinted, but staging it as a file can block on open.
	if err := syscall.Mkfifo(db+"-shm", 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ComputeSourceSnapshotSHA256(db, "", false, false); !errors.Is(err, ErrInvalidOptions) {
		t.Errorf("snapshot accepted a FIFO sidecar: %v", err)
	}
	// The post-copy stability check fingerprints paths independently of preflight.
	if _, err := fingerprintSQLiteFileLight(os.DevNull); !errors.Is(err, ErrInvalidOptions) {
		t.Errorf("fingerprint accepted a device: %v", err)
	}
}
