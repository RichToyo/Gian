//go:build unix

package agentlaunch

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestProbeCleansUpInheritedPipes(t *testing.T) {
	for _, code := range []string{"0", "1"} {
		t.Run("exit"+code, func(t *testing.T) {
			checkProbeHelperExit(t, code)
		})
	}
}

func checkProbeHelperExit(t *testing.T, code string) {
	bin := filepath.Join(t.TempDir(), "version")
	// The leader exits before the probe timeout. The helper keeps both pipes open.
	script := "#!/bin/sh\nsleep 30 &\necho $! > \"$0.pid\"\necho 1.2.3\nexit " + code + "\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	result := ProbeAgentLaunch(t.Context(), ProbeInput{PluginID: "claude", BinaryPath: bin})
	raw, err := os.ReadFile(bin + ".pid")
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 1 {
		t.Fatalf("invalid helper pid %q", raw)
	}
	deadline := time.Now().Add(time.Second)
	for !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
		if time.Now().After(deadline) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
			t.Fatalf("version helper still alive after %s", result.Binary.Code)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
