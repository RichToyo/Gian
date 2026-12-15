package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// TestHostP21_DSHBridgeNodeBinAndCJSForwarding verifies HOST-P2-1:
// wire_m2 forwards GIAN_DSH_BRIDGE_PACKAGE_DIR and GIAN_NODE_BIN in ExtraOverrides
// and spawns .cjs proxy entries with the resolved Node binary.
func TestHostP21_DSHBridgeNodeBinAndCJSForwarding(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	fakeNode := filepath.Join(dir, "fake-node")
	if err := os.WriteFile(fakeNode, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write fake node: %v", err)
	}
	fakeCJS := filepath.Join(dir, "dsh-proxy.cjs")
	if err := os.WriteFile(fakeCJS, []byte("console.log('ok');\n"), 0o644); err != nil {
		t.Fatalf("write fake cjs: %v", err)
	}
	dshBridgeDir := filepath.Join(dir, "dsh-bridge")

	cfg := config.Config{
		DataDir:             dir,
		DSHBridgePackageDir: dshBridgeDir,
		NodeBin:             fakeNode,
		ReleaseVersion:      "0.8.0",
	}
	catMgr := catalog.NewManager(catalog.ManagerOptions{DataDir: dir})
	spawner := makeProductionProxySpawnerWithLocal(cfg, db, catMgr, map[string]string{
		"ai.deepseek.harness": fakeCJS,
	}, nil, nil)

	spec, err := spawner(ctx, storage.Session{
		ID:       "sess-dsh-1",
		Executor: "ai.deepseek.harness",
	}, dir)
	if err != nil {
		t.Fatalf("spawner: %v", err)
	}
	if spec.Command != fakeNode {
		t.Fatalf("expected .cjs entry spawned with fakeNode %q, got %q", fakeNode, spec.Command)
	}
	if len(spec.Args) != 1 || spec.Args[0] != fakeCJS {
		t.Fatalf("expected args [%q], got %v", fakeCJS, spec.Args)
	}
	if spec.EnvOptions.ExtraOverrides[config.EnvDSHBridgePackageDir] != dshBridgeDir {
		t.Fatalf("expected ExtraOverrides[%s]=%q, got %q", config.EnvDSHBridgePackageDir, dshBridgeDir, spec.EnvOptions.ExtraOverrides[config.EnvDSHBridgePackageDir])
	}
	if spec.EnvOptions.ExtraOverrides[config.EnvNodeBin] != fakeNode {
		t.Fatalf("expected ExtraOverrides[%s]=%q, got %q", config.EnvNodeBin, fakeNode, spec.EnvOptions.ExtraOverrides[config.EnvNodeBin])
	}
}
