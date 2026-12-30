package agentlaunch

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestMiniMaxLaunch(t *testing.T) {
	const id = "io.minimax.code"
	const key = "MCODE_PROVIDER_API_KEY"
	for _, env := range []map[string]string{{key: "plain"}, {"MCODE_REGION": "other"}, {"MINIMAX_DATA_DIR": "/other"}} {
		if ValidateLaunchConfig(id, nil, env, nil).Valid {
			t.Fatal("accepted invalid environment")
		}
	}
	in := LaunchBuildInput{PluginID: id, AgentHome: t.TempDir(), RedactSecrets: true,
		Launch:       PersistedLaunchConfig{CustomEnv: map[string]string{"MCODE_REGION": "global"}, SecretEnvKeys: []string{key}},
		SecretValues: map[string]string{key: "test-only-fixture"}}
	spec := BuildLaunchSpec(in)
	b, err := json.Marshal(spec)
	if err != nil || !spec.Validation.Valid || !slices.Equal(spec.Argv, []string{"mcode", "acp"}) || strings.Contains(string(b), "test-only-fixture") {
		t.Fatal("invalid or unredacted preview")
	}
	env, _, err := BuildProxySpawnOverrides(in)
	if err != nil || env[key] != "test-only-fixture" || env["MCODE_REGION"] != "global" {
		t.Fatal("missing MiniMax launch override")
	}
}
