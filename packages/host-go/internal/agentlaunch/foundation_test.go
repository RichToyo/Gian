package agentlaunch

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestAllNineLaunchCatalogs(t *testing.T) {
	if len(AllSupportedCatalogs()) != 9 {
		t.Fatal("expected nine providers")
	}
	for _, tc := range []struct {
		id            string
		args, managed []string
		binary        string
	}{
		{"kimi", []string{"--max-steps-per-turn", "12"}, []string{"web", "--json"}, "kimi"},
		{"grok", []string{"--temperature", "0.2"}, []string{"agent", "--no-leader", "stdio"}, "grok"},
		{"dsh", []string{"--log-level", "warn"}, []string{"--profile", "gian"}, "dsh"},
		{"zcode", []string{"--log-level", "warn"}, []string{"app-server", "--stdio", "--surface", "desktop"}, "zcode"},
		{"pi", []string{"-e", "/tmp/extension.js", "--skill", "/tmp/skill", "--tools", "read,bash"}, []string{"--mode", "rpc"}, "pi"},
	} {
		t.Run(tc.id, func(t *testing.T) {
			cat := CatalogForProvider(tc.id)
			if !cat.Supported {
				t.Fatal("provider still locked")
			}
			cfg := PersistedLaunchConfig{CustomArgs: tc.args, CustomEnv: map[string]string{"CUSTOM_COLOR": "blue"}, SecretEnvKeys: []string{"ACCESS_TOKEN"}}
			if res := cfg.Validate(tc.id); !res.Valid || len(res.Warnings) > 0 {
				t.Fatalf("unexpected validation: %+v", res)
			}
			preview := BuildLaunchSpec(LaunchBuildInput{PluginID: tc.id, Launch: cfg, RedactSecrets: true, SecretValues: map[string]string{"ACCESS_TOKEN": "fixture-private-value"}})
			raw, _ := json.Marshal(preview)
			if !preview.Supported || !preview.Valid || strings.Contains(string(raw), "fixture-private-value") || preview.Command != tc.binary {
				t.Fatal("invalid or unsafe preview")
			}
			env, _, err := BuildProxySpawnOverrides(LaunchBuildInput{PluginID: tc.id, Launch: cfg, SecretValues: map[string]string{"ACCESS_TOKEN": "fixture-private-value"}})
			if err != nil || env["ACCESS_TOKEN"] != "fixture-private-value" || env["CUSTOM_COLOR"] != "blue" {
				t.Fatal("spawn overrides lost")
			}
			persisted, _ := MarshalPersistedConfig(cfg)
			if strings.Contains(persisted, "fixture-private-value") {
				t.Fatal("persisted secret")
			}
			for _, lock := range cat.LockedArgs {
				flags := append([]string{lock.Flag}, lock.Aliases...)
				for _, flag := range flags {
					args := []string{flag}
					if lock.TakesValue {
						args = append(args, "override")
					}
					if ValidateLaunchConfig(tc.id, args, nil, nil).Valid {
						t.Fatalf("accepted locked flag %s", flag)
					}
					if lock.TakesValue && ValidateLaunchConfig(tc.id, []string{flag + "=override"}, nil, nil).Valid {
						t.Fatalf("accepted inline locked flag %s", flag)
					}
				}
			}
			for _, key := range []string{"HOME", "PATH", "GIAN_HOST_BINDING_KEY", "gian_override"} {
				if ValidateLaunchConfig(tc.id, nil, map[string]string{key: "override"}, nil).Valid || ValidateLaunchConfig(tc.id, nil, nil, []string{key}).Valid {
					t.Fatal("accepted reserved env")
				}
			}
			for _, args := range [][]string{{tc.args[0]}, {tc.args[0], "--help"}, {tc.args[0] + "="}, {"--note", "nul\x00value"}} {
				if ValidateLaunchConfig(tc.id, args, nil, nil).Valid {
					t.Fatalf("accepted invalid args %q", args)
				}
			}
			// Verify the runtime adapter preserves managed flags and argv literals.
			binary := filepath.Join(t.TempDir(), "cli")
			managed := slices.Clone(tc.managed)
			node := "/usr/bin/node"
			if tc.id == "zcode" {
				binary += ".cjs"
				managed = append([]string{binary}, managed...)
			}
			raw, _ = json.Marshal(runtimeLaunch{PluginID: cat.PluginID, Binary: binary, Node: node, Args: tc.args})
			encoded := base64.RawURLEncoding.EncodeToString(raw)
			gotBin, argv, err := RuntimeCommand(encoded, managed)
			if err != nil || gotBin == "" {
				t.Fatal("adapter failed")
			}
			for _, arg := range tc.args {
				if !slices.Contains(argv, arg) {
					t.Fatal("custom argument lost")
				}
			}
			for _, arg := range managed {
				if !slices.Contains(argv, arg) {
					t.Fatal("managed argument lost")
				}
			}
			_, versionArgs, err := RuntimeCommand(encoded, []string{"--version"})
			if err != nil || !slices.Equal(versionArgs, []string{"--version"}) {
				t.Fatal("probe was customized")
			}
		})
	}
}

func TestRuntimeLauncherWritesOnlyEncodedArgv(t *testing.T) {
	dir := t.TempDir()
	literal := "$(touch /tmp/should-never-exist);'\"$HOME"
	path, _, err := PrepareRuntimeLauncher(dir, "agent", "pi", "/usr/bin/true", "", []string{"-e", literal})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), literal) {
		t.Fatal("user argument written as shell code")
	}
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0o700 {
		t.Fatal("launcher is not private")
	}
	same, _, err := PrepareRuntimeLauncher(dir, "agent", "pi", "/usr/bin/true", "", []string{"-e", literal})
	if err != nil || same != path {
		t.Fatal("launcher not reusable")
	}
	for _, component := range []string{"agent-launchers", filepath.Join("agent-launchers", "agent")} {
		other := t.TempDir()
		target := t.TempDir()
		parent := filepath.Dir(filepath.Join(other, component))
		os.MkdirAll(parent, 0o700)
		if err := os.Symlink(target, filepath.Join(other, component)); err != nil {
			t.Fatal(err)
		}
		if _, _, err := PrepareRuntimeLauncher(other, "agent", "pi", "/usr/bin/true", "", []string{"-e", literal}); err == nil {
			t.Fatal("followed symlink")
		}
	}
}

// Re-exec a test helper through the exact adapter exec boundary. The shell stub
// only dispatches Host mode; custom values reach this child as unchanged argv.
func TestRuntimeExecLiteralArguments(t *testing.T) {
	if os.Getenv("GIAN_RUNTIME_EXEC_FIXTURE") == "child" {
		want := os.Getenv("GIAN_RUNTIME_EXPECTED")
		if os.Args[len(os.Args)-1] != want || os.Getenv(EnvVarCustomArgs) != "" {
			os.Exit(2)
		}
		os.Exit(0)
	}
	literal := "literal $HOME; `uname` 'quoted'"
	raw, _ := json.Marshal(runtimeLaunch{PluginID: "works.earendil.pi", Binary: os.Args[0], Args: []string{"--extension", literal}})
	cmd := exec.Command(os.Args[0], "-test.run=^TestRuntimeExecLiteralArguments$")
	cmd.Env = append(os.Environ(), "GIAN_RUNTIME_EXEC_FIXTURE=child", "GIAN_RUNTIME_ENCODED="+base64.RawURLEncoding.EncodeToString(raw), "GIAN_RUNTIME_EXPECTED="+literal, EnvVarCustomArgs+"=must-not-leak")
	cmd.Args = []string{os.Args[0], "-test.run=^TestRuntimeExecAdapter$"}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("argv exec failed: %v %s", err, out)
	}
}
func TestRuntimeExecAdapter(t *testing.T) {
	if os.Getenv("GIAN_RUNTIME_EXEC_FIXTURE") != "child" {
		return
	}
	if err := ExecRuntime(os.Getenv("GIAN_RUNTIME_ENCODED"), []string{"-test.run=^TestRuntimeExecLiteralArguments$", "--", "--mode", "rpc"}); err != nil {
		os.Exit(3)
	}
}
