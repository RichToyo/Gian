//go:build !darwin

package sqlite

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// RenameNoReplace publishes src to dst without overwriting an existing dst (P0-A).
// Never falls back to clobbering os.Rename.
func RenameNoReplace(src, dst string) error {
	if err := os.Link(src, dst); err != nil {
		return err
	}
	if err := os.Remove(src); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove promoted staging link %s: %w", src, err)
	}
	return FsyncDir(filepath.Dir(dst))
}

// FsyncDir flushes directory metadata after atomic rename or unlink recovery.
func FsyncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	syncErr := d.Sync()
	closeErr := d.Close()
	if syncErr != nil {
		return syncErr
	}
	return closeErr
}

// CloneOrCopyFile duplicates src to dst (which must not yet exist) with 0600 permissions.
func CloneOrCopyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return nil
}

// CheckAvailableDiskSpace is a no-op fallback on platforms without darwin statfs checks.
func CheckAvailableDiskSpace(dir string, neededBytes int64) error {
	return nil
}
