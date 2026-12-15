package antigravity

import (
	"os"
	"path/filepath"
	"testing"
)

func TestQAR1_Case3_AntigravityResolveBinaryMinimalPath(t *testing.T) {
	tmpHome := t.TempDir()
	localBinDir := filepath.Join(tmpHome, ".local", "bin")
	if err := os.MkdirAll(localBinDir, 0o755); err != nil {
		t.Fatalf("mkdir .local/bin: %v", err)
	}
	agyBin := filepath.Join(localBinDir, "agy")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\necho 1.5.30\n"), 0o755); err != nil {
		t.Fatalf("write fake agy: %v", err)
	}
	getenv := func(k string) string {
		switch k {
		case "HOME":
			return tmpHome
		case "PATH":
			return "/usr/bin:/bin"
		default:
			return ""
		}
	}
	got := ResolveBinary(map[string]string{}, getenv)
	if got != agyBin {
		t.Fatalf("expected auto-resolved %q under minimal PATH, got %q", agyBin, got)
	}
}
