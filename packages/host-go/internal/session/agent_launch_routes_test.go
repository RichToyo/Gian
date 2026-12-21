package session

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestLaunchSystemEnvLocks(t *testing.T) {
	value := "override"
	for _, plugin := range []string{"claude", "codex"} {
		for _, key := range []string{"HOME", "PATH"} {
			for name, patch := range map[string]agentLaunchPatchRequest{
				"customEnv": {CustomEnv: map[string]*string{key: &value}},
				"secretEnv": {SecretEnv: map[string]*string{key: &value}},
				"plain":     {HasEnvField: true, Env: []agentLaunchEnvPatchEntry{{Key: key, Value: &value}}},
				"secret":    {HasEnvField: true, Env: []agentLaunchEnvPatchEntry{{Key: key, Secret: true, Value: &value}}},
				"unset":     {HasEnvField: true, Env: []agentLaunchEnvPatchEntry{{Key: key, Secret: true, Unset: true}}},
			} {
				v := prepareLaunchMutation(plugin, agentlaunch.PersistedLaunchConfig{}, &patch).validation
				if v.Valid || len(v.Errors) != 1 || v.Errors[0].Code != "LOCKED_ENV" || v.Errors[0].Key != key {
					t.Errorf("%s %s %s: %+v", plugin, name, key, v)
				}
			}
		}
	}
}

func TestRuntimeInstalledAt(t *testing.T) {
	const stamp = "2026-12-01T02:03:04Z"
	gen := &catalog.ManagedRuntimeGeneration{
		State: "active", InstalledAt: stamp,
		Runtime: &catalog.RuntimeGenerationRuntimeRef{EntryPath: filepath.Join(t.TempDir(), "cli")},
	}
	var verifyErr error
	active := func(plugin string) (*catalog.ManagedRuntimeGeneration, error) {
		if plugin != "codex" {
			t.Fatalf("unexpected plugin %q", plugin)
		}
		return gen, verifyErr
	}
	ag := storage.Agent{PluginID: "codex"}
	got := runtimeInstalledAt(ag, active)
	if got == nil || *got != stamp {
		t.Fatalf("missing managed generation time: %v", got)
	}
	if _, err := time.Parse(time.RFC3339, *got); err != nil {
		t.Fatal(err)
	}
	custom, err := json.Marshal(map[string]string{"kind": "custom", "path": filepath.Join(t.TempDir(), "custom")})
	if err != nil {
		t.Fatal(err)
	}
	ag.RuntimeJSON = string(custom)
	if runtimeInstalledAt(ag, active) != nil {
		t.Fatal("custom runtime inherited the managed timestamp")
	}
	ag.RuntimeJSON = ""
	verifyErr = errors.New("verification failed")
	if runtimeInstalledAt(ag, active) != nil {
		t.Fatal("unverified runtime supplied a timestamp")
	}
	verifyErr = nil
	gen.InstalledAt = ""
	if runtimeInstalledAt(ag, active) != nil {
		t.Fatal("missing install time must return null")
	}
	gen = nil
	if runtimeInstalledAt(ag, active) != nil {
		t.Fatal("missing generation must return null")
	}
}
