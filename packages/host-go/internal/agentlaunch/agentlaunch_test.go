package agentlaunch

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestMemoryKeychainAcrossStores(t *testing.T) {
	if os.Getenv("GIAN_TEST_OS_KEYCHAIN") == "1" {
		t.Skip("memory backend only")
	}
	ctx := context.Background()
	dir := t.TempDir()
	first, second := NewKeychainSecretStore(dir), NewKeychainSecretStore(dir)
	for _, value := range []string{"first", "second with spaces"} {
		if err := first.Set(ctx, "agent", "key", value); err != nil {
			t.Fatal(err)
		}
		if got, ok, err := second.Get(ctx, "agent", "key"); err != nil || !ok || got != value {
			t.Fatal("missing updated value", err)
		}
	}
	if err := second.Delete(ctx, "agent", "key"); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := first.Get(ctx, "agent", "key"); err != nil || ok {
		t.Fatal("expected missing item", err)
	}
}

func TestParseArgsText(t *testing.T) {
	args, issue := ParseArgsText(`--append-system-prompt "Answer briefly." --max-turns 40 --config 'profile=work'`)
	if issue != nil {
		t.Fatalf("unexpected parse error: %+v", issue)
	}
	want := []string{"--append-system-prompt", "Answer briefly.", "--max-turns", "40", "--config", "profile=work"}
	if !slices.Equal(args, want) {
		t.Fatalf("parsed args=%v want=%v", args, want)
	}

	if _, issue := ParseArgsText(`--note "unfinished`); issue == nil || issue.Code != "UNCLOSED_QUOTE" {
		t.Fatalf("expected UNCLOSED_QUOTE, got %+v", issue)
	}
	if _, issue := ParseArgsText(`--note trailing\`); issue == nil || issue.Code != "INVALID_ESCAPE" {
		t.Fatalf("expected INVALID_ESCAPE, got %+v", issue)
	}
}

func TestValidateLaunchConfig_ClaudeAndCodex(t *testing.T) {
	// Valid Claude config
	res := ValidateLaunchConfig("claude",
		[]string{"--append-system-prompt", "Answer briefly.", "--max-turns", "40"},
		map[string]string{"LOG_LEVEL": "info"},
		[]string{"MY_API_TOKEN"},
	)
	if !res.Valid || len(res.Errors) != 0 {
		t.Fatalf("expected valid claude config, got %+v", res)
	}

	// Locked flags & locked env for Claude
	badClaude := ValidateLaunchConfig("claude",
		[]string{"--permission-mode", "auto", "-p", "--mcp-config=/tmp/x.json", "--max-turns"},
		map[string]string{"GIAN_HOST_BINDING_KEY": "abc", "CLAUDE_CONFIG_DIR": "/tmp/c", "1BAD": "x"},
		[]string{"DISABLE_AUTOUPDATER"},
	)
	if badClaude.Valid {
		t.Fatalf("expected invalid claude config")
	}
	codes := map[string]int{}
	for _, e := range badClaude.Errors {
		codes[e.Code]++
	}
	if codes["LOCKED_ARG"] < 3 {
		t.Fatalf("expected >=3 LOCKED_ARG errors, got %+v", badClaude.Errors)
	}
	if codes["MISSING_ARG_VALUE"] != 1 {
		t.Fatalf("expected MISSING_ARG_VALUE for trailing --max-turns, got %+v", badClaude.Errors)
	}
	if codes["LOCKED_ENV"] != 3 {
		t.Fatalf("expected 3 LOCKED_ENV errors, got %+v", badClaude.Errors)
	}
	if codes["INVALID_ENV_KEY"] != 1 {
		t.Fatalf("expected 1 INVALID_ENV_KEY error, got %+v", badClaude.Errors)
	}

	// Codex allows `--config profile=work` but rejects `--config check_for_update_on_startup=true`, `--json`, and unclosed inline quote
	okCodex := ValidateLaunchConfig("codex", []string{"--config", "profile=work", "--search"}, map[string]string{"RUST_LOG": "info"}, nil)
	if !okCodex.Valid {
		t.Fatalf("expected valid codex config, got %+v", okCodex)
	}
	badCodex := ValidateLaunchConfig("codex",
		[]string{"--json", "--config", "check_for_update_on_startup=true", `--note "unfinished`},
		map[string]string{"CODEX_HOME": "/tmp/codex"},
		nil,
	)
	if badCodex.Valid {
		t.Fatalf("expected invalid codex config")
	}
	codexCodes := map[string]int{}
	for _, e := range badCodex.Errors {
		codexCodes[e.Code]++
	}
	if codexCodes["LOCKED_ARG"] != 2 || codexCodes["UNCLOSED_QUOTE"] != 1 || codexCodes["LOCKED_ENV"] != 1 {
		t.Fatalf("unexpected codex errors: %+v", badCodex.Errors)
	}

	// Unknown flag produces warning, not hard error
	warnRes := ValidateLaunchConfig("claude", []string{"--brand-new-flag"}, nil, nil)
	if !warnRes.Valid || len(warnRes.Warnings) != 1 || warnRes.Warnings[0].Code != "UNKNOWN_FLAG" {
		t.Fatalf("expected valid with UNKNOWN_FLAG warning, got %+v", warnRes)
	}

	// Unsupported provider rejects custom args/env
	unsup := ValidateLaunchConfig("unknown-provider", []string{"--debug"}, nil, nil)
	if unsup.Valid || len(unsup.Errors) == 0 || unsup.Errors[0].Code != "UNSUPPORTED_PROVIDER" {
		t.Fatalf("expected UNSUPPORTED_PROVIDER, got %+v", unsup)
	}
}

func TestClaudeChromeFlags(t *testing.T) {
	catalog := CatalogForProvider("claude")
	for _, flag := range []string{"--chrome", "--no-chrome"} {
		t.Run(flag, func(t *testing.T) {
			if !slices.ContainsFunc(catalog.SuggestedArgs, func(arg SuggestedArgSpec) bool {
				return arg.Flag == flag && !arg.TakesValue
			}) {
				t.Fatalf("missing boolean startup argument %s", flag)
			}
			result := ValidateLaunchConfig("claude", []string{flag}, nil, nil)
			if !result.Valid || len(result.Warnings) > 0 {
				t.Fatalf("unexpected validation result: %+v", result)
			}
		})
	}
}

func TestAntigravityLaunchCatalogAndValidation(t *testing.T) {
	for _, id := range []string{"io.gian.antigravity", "antigravity", "agy"} {
		if !SupportsLaunchCustomization(id) {
			t.Fatalf("expected SupportsLaunchCustomization(%q)=true", id)
		}
		cat := CatalogForProvider(id)
		if !cat.Supported || cat.PluginID != "io.gian.antigravity" {
			t.Fatalf("CatalogForProvider(%q) = %+v, want Supported=true PluginID=io.gian.antigravity", id, cat)
		}
	}

	foundInAll := false
	for _, c := range AllSupportedCatalogs() {
		if c.PluginID == "io.gian.antigravity" && c.Supported {
			foundInAll = true
			break
		}
	}
	if !foundInAll {
		t.Fatalf("expected io.gian.antigravity in AllSupportedCatalogs()")
	}

	// Valid Antigravity custom args & env
	okRes := ValidateLaunchConfig("io.gian.antigravity",
		[]string{"--sandbox", "--add-dir", "/tmp/extra workspace", "--disable-telemetry", "--agent", "worker-1"},
		map[string]string{"HTTP_PROXY": "http://proxy.example.test:8080"},
		[]string{"CUSTOM_TOKEN"},
	)
	if !okRes.Valid || len(okRes.Errors) != 0 {
		t.Fatalf("expected valid antigravity config, got %+v", okRes)
	}

	// Locked args, missing value, unsafe NUL/empty/unclosed quote, and locked env are rejected
	badRes := ValidateLaunchConfig("io.gian.antigravity",
		[]string{
			"acp",
			"--dangerously-skip-permissions",
			"--cli_dir_name", "lane-1",
			"--gemini-dir=/tmp/g",
			"--app-data-dir", "/tmp/a",
			"--process-per-session",
			"--include-default-customizations=true",
			"--settings", "{}",
			"--add-dir",
		},
		map[string]string{
			"HOME":                        "/tmp/h",
			"GIAN_HOST_BINDING_KEY":       "x",
			"AGY_CLI_DISABLE_AUTO_UPDATE": "false",
			"ANTIGRAVITY_HARNESS_PATH":    "/tmp/harness",
			"GEMINI_HOME":                 "/tmp/gem",
		},
		nil,
	)
	if badRes.Valid {
		t.Fatalf("expected invalid antigravity config")
	}
	codes := map[string]int{}
	for _, e := range badRes.Errors {
		codes[e.Code]++
	}
	if codes["LOCKED_ARG"] != 8 {
		t.Fatalf("expected 8 LOCKED_ARG errors, got %d (%+v)", codes["LOCKED_ARG"], badRes.Errors)
	}
	if codes["MISSING_ARG_VALUE"] != 1 {
		t.Fatalf("expected 1 MISSING_ARG_VALUE error, got %d (%+v)", codes["MISSING_ARG_VALUE"], badRes.Errors)
	}
	if codes["LOCKED_ENV"] != 5 {
		t.Fatalf("expected 5 LOCKED_ENV errors, got %d (%+v)", codes["LOCKED_ENV"], badRes.Errors)
	}

	unsafeRes := ValidateLaunchConfig("antigravity",
		[]string{"--flag\x00bad", "   ", `--note "unclosed`},
		nil,
		nil,
	)
	if unsafeRes.Valid || len(unsafeRes.Errors) != 3 {
		t.Fatalf("expected 3 errors for unsafe antigravity args, got %+v", unsafeRes)
	}

	// BuildLaunchSpec + BuildProxySpawnOverrides parity for antigravity
	launch := PersistedLaunchConfig{
		SchemaVersion: 1,
		CustomArgs:    []string{"--sandbox", "--add-dir", "/tmp/my repo; $(echo nope)"},
		CustomEnv:     map[string]string{"HTTP_PROXY": "http://proxy.example.test:8080"},
		SecretEnvKeys: []string{"CUSTOM_TOKEN"},
	}
	preview := BuildLaunchSpec(LaunchBuildInput{
		PluginID:      "antigravity",
		BinaryPath:    "/usr/local/bin/agy",
		Launch:        launch,
		RedactSecrets: true,
	})
	if !preview.Supported || !preview.Valid {
		t.Fatalf("expected supported+valid antigravity preview, got %+v", preview)
	}
	wantArgv := []string{"/usr/local/bin/agy", "acp", "--sandbox", "--add-dir", "/tmp/my repo; $(echo nope)"}
	if !slices.Equal(preview.Argv, wantArgv) {
		t.Fatalf("antigravity preview argv=%v want=%v", preview.Argv, wantArgv)
	}
	defaultBinPreview := BuildLaunchSpec(LaunchBuildInput{
		PluginID:      "io.gian.antigravity",
		Launch:        PersistedLaunchConfig{CustomArgs: []string{"--sandbox"}},
		RedactSecrets: true,
	})
	if defaultBinPreview.Command != "agy" || !slices.Equal(defaultBinPreview.Argv, []string{"agy", "acp", "--sandbox"}) {
		t.Fatalf("unexpected default binary preview: %+v", defaultBinPreview)
	}

	overrides, spawnSpec, err := BuildProxySpawnOverrides(LaunchBuildInput{
		PluginID:     "io.gian.antigravity",
		BinaryPath:   "/usr/local/bin/agy",
		Launch:       launch,
		SecretValues: map[string]string{"CUSTOM_TOKEN": "tok-secret-value"},
	})
	if err != nil {
		t.Fatalf("BuildProxySpawnOverrides(antigravity): %v", err)
	}
	if !slices.Equal(preview.Argv, spawnSpec.Argv) {
		t.Fatalf("preview argv %v != spawn argv %v", preview.Argv, spawnSpec.Argv)
	}
	var decoded []string
	if err := json.Unmarshal([]byte(overrides[EnvVarCustomArgs]), &decoded); err != nil {
		t.Fatalf("decode %s: %v", EnvVarCustomArgs, err)
	}
	if !slices.Equal(decoded, launch.CustomArgs) {
		t.Fatalf("spawn custom args=%v want=%v", decoded, launch.CustomArgs)
	}
	if overrides["CUSTOM_TOKEN"] != "tok-secret-value" {
		t.Fatalf("expected secret env resolved in overrides")
	}

	// Probe verified agy binary
	tmp := t.TempDir()
	fakeAgy := filepath.Join(tmp, "agy")
	_ = os.WriteFile(fakeAgy, []byte("#!/bin/sh\necho '1.6.1'\n"), 0o700)
	probe := ProbeAgentLaunch(context.Background(), ProbeInput{
		PluginID:    "io.gian.antigravity",
		RuntimeKind: "custom",
		BinaryPath:  fakeAgy,
		Launch:      PersistedLaunchConfig{CustomArgs: []string{"--sandbox"}},
	})
	if !probe.OK || probe.Binary.Code != "OK" || probe.Binary.Version != "1.6.1" || probe.Binary.Verification != "verified" {
		t.Fatalf("expected verified OK agy probe, got %+v", probe)
	}
}

func TestEncryptedFileSecretStore_RoundTripAndNoPlaintextOnDisk(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	store, err := NewEncryptedFileSecretStore(dir)
	if err != nil {
		t.Fatalf("new store: %v", err)
	}
	if store.Backend() != "encrypted-file" {
		t.Fatalf("unexpected backend %q", store.Backend())
	}

	secretVal := "super-secret-token-value-987654321"
	if err := store.Set(ctx, "agent-1", "MY_API_TOKEN", secretVal); err != nil {
		t.Fatalf("set secret: %v", err)
	}

	// Verify file permissions are 0600 and plaintext NEVER appears on disk.
	vaultBytes, err := os.ReadFile(filepath.Join(dir, "secrets", "agent-env.enc"))
	if err != nil {
		t.Fatalf("read vault: %v", err)
	}
	if strings.Contains(string(vaultBytes), secretVal) {
		t.Fatalf("secret plaintext leaked into encrypted vault file!")
	}
	for _, name := range []string{"agent-env.key", "agent-env.enc"} {
		info, err := os.Stat(filepath.Join(dir, "secrets", name))
		if err != nil {
			t.Fatalf("stat %s: %v", name, err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 perms on %s, got %o", name, info.Mode().Perm())
		}
	}

	got, ok, err := store.Get(ctx, "agent-1", "MY_API_TOKEN")
	if err != nil || !ok || got != secretVal {
		t.Fatalf("get secret: ok=%v val=%q err=%v", ok, got, err)
	}

	all, err := store.GetAll(ctx, "agent-1", []string{"MY_API_TOKEN", "MISSING"})
	if err != nil || all["MY_API_TOKEN"] != secretVal || len(all) != 1 {
		t.Fatalf("get all: %+v err=%v", all, err)
	}

	if err := store.Delete(ctx, "agent-1", "MY_API_TOKEN"); err != nil {
		t.Fatalf("delete secret: %v", err)
	}
	if _, ok, err := store.Get(ctx, "agent-1", "MY_API_TOKEN"); err != nil || ok {
		t.Fatalf("expected deleted secret, ok=%v err=%v", ok, err)
	}

	// DeleteAll clears all keys for an agent.
	_ = store.Set(ctx, "agent-2", "K1", "V1")
	_ = store.Set(ctx, "agent-2", "K2", "V2")
	if err := store.DeleteAll(ctx, "agent-2", []string{"K1", "K2"}); err != nil {
		t.Fatalf("delete all: %v", err)
	}
	if m, _ := store.GetAll(ctx, "agent-2", []string{"K1", "K2"}); len(m) != 0 {
		t.Fatalf("expected empty after DeleteAll, got %+v", m)
	}
}

func TestKeychainSecretStore_UsesStdinNeverArgv(t *testing.T) {
	ctx := context.Background()
	ks := NewKeychainSecretStore("/tmp/gian-test-dir")
	stored := map[string]string{}
	ks.run = func(_ context.Context, stdin string, args ...string) (string, string, error) {
		// Ensure plaintext secret never appears in argv!
		for _, a := range args {
			if strings.Contains(a, "top-secret-key") {
				t.Fatalf("secret value leaked into /usr/bin/security argv: %v", args)
			}
		}
		if len(args) == 1 && args[0] == "-i" {
			// Parse `add-generic-password -U -s <svc> -a <acct> -w <val>`
			fields := strings.Fields(strings.TrimSpace(stdin))
			var acct, val string
			for i := 0; i < len(fields)-1; i++ {
				if fields[i] == "-a" {
					acct = fields[i+1]
				}
				if fields[i] == "-w" {
					val = fields[i+1]
				}
			}
			stored[acct] = val
			return "", "", nil
		}
		if len(args) > 0 && args[0] == "find-generic-password" {
			var acct string
			for i := 0; i < len(args)-1; i++ {
				if args[i] == "-a" {
					acct = args[i+1]
				}
			}
			if v, ok := stored[acct]; ok {
				return v + "\n", "", nil
			}
			return "", "The specified item could not be found in the keychain.", errors.New("not found")
		}
		if len(args) > 0 && args[0] == "delete-generic-password" {
			var acct string
			for i := 0; i < len(args)-1; i++ {
				if args[i] == "-a" {
					acct = args[i+1]
				}
			}
			delete(stored, acct)
			return "", "", nil
		}
		return "", "", nil
	}

	secret := "top-secret-key\nwith spaces and \"quotes\""
	if err := ks.Set(ctx, "ag-1", "API_KEY", secret); err != nil {
		t.Fatalf("keychain set: %v", err)
	}
	got, ok, err := ks.Get(ctx, "ag-1", "API_KEY")
	if err != nil || !ok || got != secret {
		t.Fatalf("keychain get: ok=%v got=%q err=%v", ok, got, err)
	}
	if err := ks.Delete(ctx, "ag-1", "API_KEY"); err != nil {
		t.Fatalf("keychain delete: %v", err)
	}
	if _, ok, err := ks.Get(ctx, "ag-1", "API_KEY"); err != nil || ok {
		t.Fatalf("expected missing after delete, ok=%v err=%v", ok, err)
	}
}

func TestBuildLaunchSpec_PreviewAndSpawnParityAndRedaction(t *testing.T) {
	launch := PersistedLaunchConfig{
		SchemaVersion: 1,
		CustomArgs:    []string{"--append-system-prompt", "Answer briefly.", "--max-turns", "40"},
		CustomEnv:     map[string]string{"LOG_LEVEL": "info"},
		SecretEnvKeys: []string{"MY_API_TOKEN"},
	}
	secretVal := "sk-live-never-reveal-this"

	preview := BuildLaunchSpec(LaunchBuildInput{
		PluginID:      "claude",
		BinaryPath:    "/usr/local/bin/claude",
		AgentHome:     "/tmp/gian-home/claude",
		UserHome:      "/tmp/user-home",
		Defaults:      storage.AgentProxyDefaultsWire{Model: "opus", Thinking: "high", Mode: "default"},
		Launch:        launch,
		RedactSecrets: true,
	})
	if !preview.Valid || !preview.Supported {
		t.Fatalf("expected valid claude preview, got %+v", preview)
	}
	// Secret must be masked in preview userEnv and displayCommand
	previewJSON, _ := json.Marshal(preview)
	if strings.Contains(string(previewJSON), secretVal) {
		t.Fatalf("secret value leaked into preview!")
	}
	if !strings.Contains(preview.DisplayCommand, "MY_API_TOKEN="+RedactedMask) {
		t.Fatalf("expected masked secret in displayCommand, got %q", preview.DisplayCommand)
	}
	if !strings.Contains(preview.DisplayCommand, `--append-system-prompt "Answer briefly." --max-turns 40`) {
		t.Fatalf("expected custom args in displayCommand, got %q", preview.DisplayCommand)
	}

	// Real spawn overrides built from the EXACT SAME BuildLaunchSpec builder
	overrides, spawnSpec, err := BuildProxySpawnOverrides(LaunchBuildInput{
		PluginID:     "claude",
		BinaryPath:   "/usr/local/bin/claude",
		AgentHome:    "/tmp/gian-home/claude",
		UserHome:     "/tmp/user-home",
		Defaults:     storage.AgentProxyDefaultsWire{Model: "opus", Thinking: "high", Mode: "default"},
		Launch:       launch,
		SecretValues: map[string]string{"MY_API_TOKEN": secretVal},
	})
	if err != nil {
		t.Fatalf("BuildProxySpawnOverrides: %v", err)
	}
	if !slices.Equal(preview.Argv, spawnSpec.Argv) {
		t.Fatalf("preview argv %v != spawn argv %v", preview.Argv, spawnSpec.Argv)
	}
	if overrides["MY_API_TOKEN"] != secretVal || overrides["LOG_LEVEL"] != "info" {
		t.Fatalf("unexpected spawn env overrides: %+v", overrides)
	}
	var decodedArgs []string
	if err := json.Unmarshal([]byte(overrides[EnvVarCustomArgs]), &decodedArgs); err != nil {
		t.Fatalf("decode %s: %v", EnvVarCustomArgs, err)
	}
	if !slices.Equal(decodedArgs, launch.CustomArgs) {
		t.Fatalf("spawn custom args %v != preview custom args %v", decodedArgs, launch.CustomArgs)
	}

	// Codex places custom args BEFORE `app-server`
	codexSpec := BuildLaunchSpec(LaunchBuildInput{
		PluginID:   "codex",
		BinaryPath: "/usr/local/bin/codex",
		Launch: PersistedLaunchConfig{
			CustomArgs: []string{"--config", "profile=work"},
		},
		RedactSecrets: true,
	})
	wantCodexArgv := []string{"/usr/local/bin/codex", "--config", "profile=work", "-c", "check_for_update_on_startup=false", "app-server", "--listen", "stdio://"}
	if !slices.Equal(codexSpec.Argv, wantCodexArgv) {
		t.Fatalf("codex argv=%v want=%v", codexSpec.Argv, wantCodexArgv)
	}
}

func TestZCodeNodeLaunchAndProbe(t *testing.T) {
	dir := t.TempDir()
	node, entry := filepath.Join(dir, "node"), filepath.Join(dir, "zcode.cjs")
	t.Setenv("GIAN_NODE_BIN", node)
	if err := os.WriteFile(node, []byte("#!/bin/sh\n[ \"$1\" = \""+entry+"\" ] && [ \"$2\" = --version ] || exit 1\necho 'zcode 0.18.4'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entry, []byte("// test entry"), 0o644); err != nil {
		t.Fatal(err)
	}
	in := LaunchBuildInput{PluginID: "zcode", BinaryPath: entry, AgentHome: filepath.Join(dir, ".zcode")}
	spec := BuildLaunchSpec(in)
	if !spec.Valid || !slices.Equal(spec.Argv, []string{node, entry, "app-server", "--stdio", "--surface", "desktop"}) {
		t.Fatalf("unexpected launch: %+v", spec)
	}
	if !slices.Contains(spec.ManagedEnv, EnvPreviewEntry{Key: "HOME", Value: dir, Source: "gian"}) {
		t.Fatal("expected parent of .zcode as HOME")
	}
	probe := ProbeAgentLaunch(t.Context(), ProbeInput{PluginID: in.PluginID, BinaryPath: entry})
	if !probe.OK || probe.Binary.Verification != "verified" || probe.Binary.Version != "0.18.4" {
		t.Fatalf("bad probe: %+v", probe)
	}
	in.Launch.CustomArgs = []string{"--surface", "other"}
	if _, _, err := BuildProxySpawnOverrides(in); err == nil {
		t.Fatal("app-server arguments must remain Proxy-owned")
	}
}

func TestProbeAgentLaunch_StructuredCodes(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()

	// 1. Not absolute
	r := ProbeAgentLaunch(ctx, ProbeInput{PluginID: "claude", BinaryPath: "relative/claude"})
	if r.OK || r.Binary.Code != "PATH_NOT_ABSOLUTE" {
		t.Fatalf("expected PATH_NOT_ABSOLUTE, got %+v", r.Binary)
	}

	// 2. Not found
	r = ProbeAgentLaunch(ctx, ProbeInput{PluginID: "claude", BinaryPath: filepath.Join(tmp, "missing")})
	if r.OK || r.Binary.Code != "NOT_FOUND" {
		t.Fatalf("expected NOT_FOUND, got %+v", r.Binary)
	}

	// 3. Directory
	r = ProbeAgentLaunch(ctx, ProbeInput{PluginID: "claude", BinaryPath: tmp})
	if r.OK || r.Binary.Code != "IS_DIRECTORY" {
		t.Fatalf("expected IS_DIRECTORY, got %+v", r.Binary)
	}

	// 4. Not executable
	nonExec := filepath.Join(tmp, "plain.txt")
	_ = os.WriteFile(nonExec, []byte("hi"), 0o600)
	r = ProbeAgentLaunch(ctx, ProbeInput{PluginID: "claude", BinaryPath: nonExec})
	if r.OK || r.Binary.Code != "NOT_EXECUTABLE" {
		t.Fatalf("expected NOT_EXECUTABLE, got %+v", r.Binary)
	}

	// 5. Verified executable returning semver
	goodBin := filepath.Join(tmp, "claude-ok")
	_ = os.WriteFile(goodBin, []byte("#!/bin/sh\necho '2.1.40 (Claude Code)'\n"), 0o700)
	r = ProbeAgentLaunch(ctx, ProbeInput{
		PluginID:    "claude",
		RuntimeKind: "custom",
		BinaryPath:  goodBin,
		Launch:      PersistedLaunchConfig{CustomArgs: []string{"--max-turns", "20"}},
	})
	if !r.OK || r.Binary.Code != "OK" || r.Binary.Version != "2.1.40" || r.Binary.Verification != "verified" {
		t.Fatalf("expected verified OK probe, got %+v", r)
	}

	// 6. Executable with invalid custom args -> binary OK but overall probe OK=false
	r = ProbeAgentLaunch(ctx, ProbeInput{
		PluginID:   "claude",
		BinaryPath: goodBin,
		Launch:     PersistedLaunchConfig{CustomArgs: []string{"--permission-mode", "auto"}},
	})
	if r.OK || !r.Binary.OK || r.Validation.Valid {
		t.Fatalf("expected binary OK + validation failure, got %+v", r)
	}

	// 7. Timeout
	slowBin := filepath.Join(tmp, "claude-slow")
	_ = os.WriteFile(slowBin, []byte("#!/bin/sh\nsleep 5\n"), 0o700)
	r = ProbeAgentLaunch(ctx, ProbeInput{
		PluginID:   "claude",
		BinaryPath: slowBin,
		Timeout:    150 * time.Millisecond,
	})
	if r.OK || r.Binary.Code != "VERSION_TIMEOUT" {
		t.Fatalf("expected VERSION_TIMEOUT, got %+v", r.Binary)
	}
}
