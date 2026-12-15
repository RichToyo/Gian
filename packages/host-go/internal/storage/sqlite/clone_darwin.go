//go:build darwin

package sqlite

/*
#include <stdio.h>
#include <stdlib.h>
#include <sys/clonefile.h>
*/
import "C"

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

// CloneOrCopyFile duplicates src to dst (which must not yet exist) with 0600 permissions.
// On macOS APFS volumes, it first attempts an O(1) copy-on-write clonefile(2) syscall and
// falls back to a standard read-only streaming copy when cross-volume or unsupported.
func CloneOrCopyFile(src, dst string) error {
	cSrc := C.CString(src)
	defer C.free(unsafe.Pointer(cSrc))
	cDst := C.CString(dst)
	defer C.free(unsafe.Pointer(cDst))

	if rc, err := C.clonefile(cSrc, cDst, 0); rc == 0 {
		if chErr := os.Chmod(dst, 0o600); chErr != nil {
			_ = os.Remove(dst)
			return chErr
		}
		return nil
	} else if err != nil {
		// Fall back to regular streaming copy on cross-device / unsupported filesystem.
		_ = os.Remove(dst)
	}
	return copyFileStreaming0600(src, dst)
}

// RenameNoReplace atomically renames src to dst on macOS using renamex_np(RENAME_EXCL)
// so an existing dst is NEVER overwritten and no intermediate hard-link (Nlink=2) window exists (P0-A).
func RenameNoReplace(src, dst string) error {
	cSrc := C.CString(src)
	defer C.free(unsafe.Pointer(cSrc))
	cDst := C.CString(dst)
	defer C.free(unsafe.Pointer(cDst))

	if rc, err := C.renamex_np(cSrc, cDst, C.RENAME_EXCL); rc != 0 {
		if err == syscall.EEXIST {
			return fmt.Errorf("%w: %s", os.ErrExist, dst)
		}
		if err != nil {
			return fmt.Errorf("renamex_np(%s, %s): %w", src, dst, err)
		}
		return fmt.Errorf("renamex_np(%s, %s) failed with code %d", src, dst, int(rc))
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

// CheckAvailableDiskSpace verifies that the filesystem hosting dir has at least neededBytes
// available to unprivileged callers before staging a multi-gigabyte copy.
func CheckAvailableDiskSpace(dir string, neededBytes int64) error {
	if neededBytes <= 0 {
		return nil
	}
	target := dir
	for {
		var st syscall.Statfs_t
		if err := syscall.Statfs(target, &st); err == nil {
			avail := uint64(st.Bavail) * uint64(st.Bsize)
			if avail < uint64(neededBytes) {
				return fmt.Errorf("insufficient disk space in %s: need %d bytes, available %d bytes", target, neededBytes, avail)
			}
			return nil
		}
		parent := filepath.Dir(target)
		if parent == target {
			return nil
		}
		target = parent
	}
}

func copyFileStreaming0600(src, dst string) error {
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
