//go:build !linux && !darwin

package catalog

import "os"

// File identity, mode, size and modification time are checked on all platforms.
func sameChangeTime(a, b os.FileInfo) bool { return true }
