package proxy

import (
	"os"
	"path/filepath"
	"testing"
)

// TestStage2B_ResolveNodeBinary verifies GIAN_NODE_BIN and bundled runtime/node resolution.
func TestStage2B_ResolveNodeBinary(t *testing.T) {
	dir := t.TempDir()
	explicitNode := filepath.Join(dir, "custom-node")
	if err := os.WriteFile(explicitNode, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write custom-node: %v", err)
	}
	got := ResolveNodeBinary(func(k string) string {
		if k == "GIAN_NODE_BIN" {
			return explicitNode
		}
		return ""
	})
	if got != explicitNode {
		t.Fatalf("expected GIAN_NODE_BIN=%q, got %q", explicitNode, got)
	}

	// Verify bundled runtime/node discovery relative to GIAN_BUNDLED_PROXIES_DIR.
	resDir := t.TempDir()
	bundledProxies := filepath.Join(resDir, "proxies")
	bundledRuntime := filepath.Join(resDir, "runtime")
	_ = os.MkdirAll(bundledProxies, 0o755)
	_ = os.MkdirAll(bundledRuntime, 0o755)
	bundledNode := filepath.Join(bundledRuntime, "node")
	if err := os.WriteFile(bundledNode, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write bundled node: %v", err)
	}
	gotBundled := ResolveNodeBinary(func(k string) string {
		if k == "GIAN_BUNDLED_PROXIES_DIR" {
			return bundledProxies
		}
		return ""
	})
	if gotBundled != bundledNode {
		t.Fatalf("expected bundled node %q, got %q", bundledNode, gotBundled)
	}
}
