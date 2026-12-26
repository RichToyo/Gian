//go:build unix

package catalog

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestSelfTestCannotSucceedPastDeadlineWithInheritedPipes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "plugin")
	// Valid reply, but the helper outlives the leader and keeps stdout open.
	script := `#!/bin/sh
sleep 3 &
echo '{"schemaVersion":4,"id":"test","pluginVersion":"1.0.0","ok":true}'
`
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	manifest := &ManifestV4{SchemaVersion: 4, ID: "test", PluginVersion: "1.0.0"}
	m := NewManager(ManagerOptions{DataDir: t.TempDir()})
	for _, mode := range []string{"production", "standalone"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			var err error
			if mode == "production" {
				_, err = m.defaultProductionSelfTestGate(ctx, path, manifest)
			} else {
				err = RunPluginSelfTest(ctx, "/bin/sh", path, manifest)
			}
			if !errors.Is(err, exec.ErrWaitDelay) || ctx.Err() != nil {
				t.Fatalf("expected bounded pipe failure, got %v (context: %v)", err, ctx.Err())
			}
		})
	}
}
