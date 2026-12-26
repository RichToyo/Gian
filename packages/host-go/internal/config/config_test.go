package config

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestLoadFromEnvDefaultsAndOverrides(t *testing.T) {
	// Default DBPath uses gian-v2.db and PortFromEnv is false when unset.
	defCfg, err := LoadFromEnv(func(k string) (string, bool) {
		if k == EnvDataDir {
			return "/tmp/gian-data", true
		}
		return "", false
	})
	if err != nil {
		t.Fatalf("LoadFromEnv defaults: %v", err)
	}
	if defCfg.PortFromEnv || defCfg.HostFromEnv {
		t.Fatalf("expected PortFromEnv=false HostFromEnv=false by default")
	}
	if defCfg.DBPath() != "/tmp/gian-data/gian-v2.db" {
		t.Fatalf("expected isolated default gian-v2.db, got %q", defCfg.DBPath())
	}

	env := map[string]string{
		EnvHost:                    "127.0.0.1",
		EnvPort:                    "8991",
		EnvDataDir:                 "/tmp/gian-data",
		EnvDBPath:                  "/tmp/custom.db",
		EnvWebDist:                 "/tmp/web-dist",
		EnvDesktopToken:            "secret-desktop-token",
		EnvDesktopInstanceID:       "inst-1234",
		EnvReleaseVersion:          "0.8.0",
		EnvParentManaged:           "1",
		EnvHostDrainedMarker:       "/tmp/gian-data/run/host-1.drained",
		EnvManagedPlugins:          "1",
		EnvAuthRequired:            "true",
		EnvAuthUsername:            "owner",
		EnvAuthPassword:            "pw-secret",
		EnvAllowedOrigins:          "http://127.0.0.1:5192, http://localhost:5192",
		EnvDevRuntimeID:            "dev-rt-1",
		EnvDevWorktree:             "/tmp/wt",
		EnvDevProxyPackagesDir:     "/tmp/proxies",
		EnvDevRuntimeAssetsDir:     "/tmp/assets",
		EnvProvisionDevRuntimes:    "1",
		EnvDevRuntimeProvisionMode: "isolated",
		EnvGitHubBrokerSocket:      "/tmp/gh.sock",
		EnvRemoteBrokerSocket:      "/tmp/remote.sock",
		EnvBrowserBrokerSocket:     "/tmp/browser.sock",
	}
	cfg, err := LoadFromEnv(func(k string) (string, bool) {
		v, ok := env[k]
		return v, ok
	})
	if err != nil {
		t.Fatalf("LoadFromEnv failed: %v", err)
	}
	if !cfg.PortFromEnv || !cfg.HostFromEnv || cfg.Port != 8991 || cfg.DBPath() != "/tmp/custom.db" ||
		!cfg.ProvisionDevRuntimes || cfg.DevRuntimeProvisionMode != "isolated" ||
		cfg.DevProxyPackagesDir != "/tmp/proxies" || cfg.DevRuntimeAssetsDir != "/tmp/assets" ||
		cfg.AuthUsername != "owner" || cfg.AuthPassword != "pw-secret" || len(cfg.AllowedOrigins) != 2 {
		t.Fatalf("unexpected parsed config: %+v", cfg)
	}

	// Non-loopback bind without auth or desktop token MUST fail fast.
	badBind := Config{Host: "0.0.0.0", Port: 8990}
	if err := badBind.ValidateBindSecurity(); !errors.Is(err, ErrInsecureNonLoopbackBind) {
		t.Fatalf("expected ErrInsecureNonLoopbackBind, got %v", err)
	}
	// Non-loopback bind with AuthRequired=true is allowed.
	okBind := Config{Host: "0.0.0.0", Port: 8990, AuthRequired: true}
	if err := okBind.ValidateBindSecurity(); err != nil {
		t.Fatalf("expected authenticated non-loopback bind allowed, got %v", err)
	}
}

func TestSanitizeAndProxyAndSelfTestChildEnvs(t *testing.T) {
	input := []string{
		"PATH=/usr/bin:/bin",
		"HOME=/Users/tester",
		"TMPDIR=/tmp",
		"LANG=en_US.UTF-8",
		"NO_PROXY=corp.internal",
		EnvGitHubBrokerSocket + "=/tmp/gh.sock",
		EnvRemoteBrokerSocket + "=/tmp/remote.sock",
		EnvBrowserBrokerSocket + "=/tmp/browser.sock",
		EnvMCPBrokerSocketAlias + "=/tmp/mcp.sock",
		EnvDesktopToken + "=top-secret",
		EnvHostDrainedMarker + "=/tmp/host.drained",
		EnvParentManaged + "=1",
		EnvAuthPassword + "=host-pass-secret",
		EnvHostBindingKey + "=stale-binding-key",
		"GIAN_TOOL_TOKEN=tok123",
		"CLAUDE_CONFIG_DIR=/Users/tester/.claude",
		"ANTHROPIC_API_KEY=sk-ant-secret",
	}

	sanitized := SanitizeChildEnv(input)
	joined := strings.Join(sanitized, "\n")
	for _, leaked := range []string{
		"gh.sock", "remote.sock", "browser.sock", "mcp.sock",
		"top-secret", "host.drained", "GIAN_PARENT_MANAGED",
		"host-pass-secret", "stale-binding-key",
		"GIAN_TOOL_", "CLAUDE_CONFIG_DIR", "ANTHROPIC_",
	} {
		if strings.Contains(joined, leaked) {
			t.Fatalf("SanitizeChildEnv leaked %q in %v", leaked, sanitized)
		}
	}

	// Normal proxy child env injects fresh 43-char binding key, loopback NO_PROXY, and strips secrets.
	proxyEnv, bindingKey, err := ProxyChildEnvironment(input, ProxyChildEnvOptions{
		PluginID:         "codex",
		PluginDataDir:    "/tmp/data/plugins/codex",
		ProtocolVersions: []string{"2.3", "2.2"},
		RuntimeBin:       "/usr/local/bin/codex",
		Overrides: map[string]string{
			"CODEX_HOME":     "/tmp/homes/codex/a1",
			"GIAN_TOOL_EVIL": "must-not-appear",
		},
	})
	if err != nil {
		t.Fatalf("ProxyChildEnvironment: %v", err)
	}
	if len(bindingKey) != 43 || bindingKey == "stale-binding-key" {
		t.Fatalf("expected fresh 43-char base64url binding key, got %q (len=%d)", bindingKey, len(bindingKey))
	}
	proxyJoined := strings.Join(proxyEnv, "\n")
	for _, mustHave := range []string{
		"GIAN_PLUGIN_ID=codex",
		"GIAN_HOST_BINDING_KEY=" + bindingKey,
		"GIAN_PROTOCOL_VERSIONS=2.3,2.2",
		"GIAN_RUNTIME_BIN=/usr/local/bin/codex",
		"CODEX_HOME=/tmp/homes/codex/a1",
		"NO_PROXY=corp.internal,127.0.0.1,localhost,::1",
		"no_proxy=127.0.0.1,localhost,::1",
	} {
		if !strings.Contains(proxyJoined, mustHave) {
			t.Fatalf("ProxyChildEnvironment missing %q in:\n%s", mustHave, proxyJoined)
		}
	}
	if strings.Contains(proxyJoined, "GIAN_TOOL_EVIL") || strings.Contains(proxyJoined, "host-pass-secret") {
		t.Fatalf("ProxyChildEnvironment leaked forbidden variable:\n%s", proxyJoined)
	}

	// Minimal self-test environment contains ONLY allowlisted keys.
	selfTestEnv := PluginSelfTestEnvironment(input, PluginSelfTestEnvOptions{
		PluginID:         "codex",
		ProtocolVersions: []string{"2.2"},
		PluginDataDir:    "/tmp/tmp-plugin-data",
	})
	wantSelfTest := []string{
		"PATH=/usr/bin:/bin",
		"GIAN_PLUGIN_ID=codex",
		"GIAN_PROTOCOL_VERSIONS=2.2",
		"TMPDIR=/tmp",
		"LANG=en_US.UTF-8",
		"GIAN_PLUGIN_DATA_DIR=/tmp/tmp-plugin-data",
		"GIAN_RUNTIME_BOOTSTRAP=1",
	}
	if !slices.Equal(selfTestEnv, wantSelfTest) {
		t.Fatalf("PluginSelfTestEnvironment mismatch:\n got: %v\nwant: %v", selfTestEnv, wantSelfTest)
	}
}

func TestBracketedLoopbackListenAddress(t *testing.T) {
	c := Config{Host: "[::1]", Port: 8990}
	if err := c.ValidateBindSecurity(); err != nil {
		t.Fatal(err)
	}
	if got := c.ListenAddr(); got != "[::1]:8990" {
		t.Fatalf("invalid IPv6 listen address: %s", got)
	}
	if got := c.DesktopOrigin(); got != "http://[::1]:8990" {
		t.Fatalf("invalid desktop origin: %s", got)
	}
}

func TestIsLoopbackHost(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "127.0.0.2", "localhost", "::1", "[::1]"} {
		if !IsLoopbackHost(host) {
			t.Errorf("expected %q to be loopback", host)
		}
	}
	for _, host := range []string{"0.0.0.0", "192.168.1.5", "example.com", ""} {
		if IsLoopbackHost(host) {
			t.Errorf("expected %q NOT to be loopback", host)
		}
	}
}

func TestLoadFromEnvIMWakeMaxLookback(t *testing.T) {
	cfg, err := LoadFromEnv(func(string) (string, bool) { return "", false })
	if err != nil {
		t.Fatalf("default LoadFromEnv: %v", err)
	}
	if cfg.IMWakeMaxLookback != 30*time.Minute {
		t.Fatalf("expected default IMWakeMaxLookback=30m, got %v", cfg.IMWakeMaxLookback)
	}

	cfg2, err := LoadFromEnv(func(k string) (string, bool) {
		if k == EnvIMWakeMaxLookback {
			return "45m", true
		}
		return "", false
	})
	if err != nil || cfg2.IMWakeMaxLookback != 45*time.Minute {
		t.Fatalf("expected 45m, got %v err=%v", cfg2.IMWakeMaxLookback, err)
	}

	if _, err := LoadFromEnv(func(k string) (string, bool) {
		if k == EnvIMWakeMaxLookback {
			return "-5m", true
		}
		return "", false
	}); err == nil {
		t.Fatalf("expected error on non-positive %s", EnvIMWakeMaxLookback)
	}
}

func TestLoadFromEnvIMV2DefaultAndEscapeHatch(t *testing.T) {
	// Default ON when GIAN_IM_V2_ENABLED is unset or empty.
	for _, raw := range []string{"", "   "} {
		cfg, err := LoadFromEnv(func(k string) (string, bool) {
			if k == EnvIMV2Enabled && raw != "" {
				return raw, true
			}
			return "", false
		})
		if err != nil {
			t.Fatalf("LoadFromEnv(raw=%q): %v", raw, err)
		}
		if !cfg.IMV2Enabled {
			t.Fatalf("expected IMV2Enabled=true by default for raw=%q", raw)
		}
		if cfg.ReleaseVersion != "0.8.4" {
			t.Fatalf("expected default ReleaseVersion=0.8.4, got %q", cfg.ReleaseVersion)
		}
	}

	// Explicit opt-out values disable IM V2.
	for _, raw := range []string{"0", "false", "FALSE", "off", "Off", "no", " NO "} {
		cfg, err := LoadFromEnv(func(k string) (string, bool) {
			if k == EnvIMV2Enabled {
				return raw, true
			}
			return "", false
		})
		if err != nil {
			t.Fatalf("LoadFromEnv(raw=%q): %v", raw, err)
		}
		if cfg.IMV2Enabled {
			t.Fatalf("expected IMV2Enabled=false for %s=%q", EnvIMV2Enabled, raw)
		}
	}

	// Explicit opt-in values keep IM V2 enabled.
	for _, raw := range []string{"1", "true", "TRUE", "on", "yes"} {
		cfg, err := LoadFromEnv(func(k string) (string, bool) {
			if k == EnvIMV2Enabled {
				return raw, true
			}
			return "", false
		})
		if err != nil {
			t.Fatalf("LoadFromEnv(raw=%q): %v", raw, err)
		}
		if !cfg.IMV2Enabled {
			t.Fatalf("expected IMV2Enabled=true for %s=%q", EnvIMV2Enabled, raw)
		}
	}
}
