package config

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Canonical environment variable names from 01-ui-desktop-contract.md Section 4.3.
const (
	EnvDataDir                 = "GIAN_DATA_DIR"
	EnvDBPath                  = "GIAN_DB_PATH"
	EnvHost                    = "GIAN_HOST"
	EnvPort                    = "GIAN_PORT"
	EnvWebDist                 = "GIAN_WEB_DIST"
	EnvDSHBridgePackageDir     = "GIAN_DSH_BRIDGE_PACKAGE_DIR"
	EnvNodeBin                 = "GIAN_NODE_BIN"
	EnvDesktopToken            = "GIAN_DESKTOP_TOKEN"
	EnvDesktopInstanceID       = "GIAN_DESKTOP_INSTANCE_ID"
	EnvHostInstanceID          = "GIAN_HOST_INSTANCE_ID"
	EnvReleaseVersion          = "GIAN_RELEASE_VERSION"
	EnvReleaseRepository       = "GIAN_RELEASE_REPOSITORY"
	EnvParentManaged           = "GIAN_PARENT_MANAGED"
	EnvHostDrainedMarker       = "GIAN_HOST_DRAINED_MARKER"
	EnvManagedPlugins          = "GIAN_MANAGED_PLUGINS"
	EnvAuthRequired            = "GIAN_AUTH_REQUIRED"
	EnvAuthUsername            = "GIAN_AUTH_USERNAME"
	EnvAuthPassword            = "GIAN_AUTH_PASSWORD"
	EnvAllowedOrigins          = "GIAN_ALLOWED_ORIGINS"
	EnvHostBindingKey          = "GIAN_HOST_BINDING_KEY"
	EnvDevRuntimeID            = "GIAN_DEV_RUNTIME_ID"
	EnvDevWorktree             = "GIAN_DEV_WORKTREE"
	EnvBundledProxiesDir       = "GIAN_BUNDLED_PROXIES_DIR"
	EnvDevProxyPackagesDir     = "GIAN_DEV_PROXY_PACKAGES_DIR"
	EnvDevProxyEntries         = "GIAN_DEV_PROXY_ENTRIES"
	EnvDevRuntimeBins          = "GIAN_DEV_RUNTIME_BINS"
	EnvDevRuntimeAssetsDir     = "GIAN_DEV_RUNTIME_ASSETS_DIR"
	EnvProvisionDevRuntimes    = "GIAN_PROVISION_DEV_RUNTIMES"
	EnvDevRuntimeProvisionMode = "GIAN_DEV_RUNTIME_PROVISION_MODE"
	EnvGitHubBrokerSocket      = "GIAN_DESKTOP_GITHUB_BROKER_SOCKET"
	EnvRemoteBrokerSocket      = "GIAN_DESKTOP_REMOTE_BROKER_SOCKET"
	EnvBrowserBrokerSocket     = "GIAN_DESKTOP_BROWSER_BROKER_SOCKET"
	EnvComputerBrokerSocket    = "GIAN_DESKTOP_COMPUTER_BROKER_SOCKET"
	EnvMCPBrokerSocketAlias    = "GIAN_DESKTOP_MCP_BROKER_SOCKET"
	EnvIMWakeMaxLookback       = "GIAN_IM_WAKE_MAX_LOOKBACK"
	EnvIMV2Enabled             = "GIAN_IM_V2_ENABLED"
	EnvIMV2RemoteURL           = "GIAN_IM_V2_REMOTE_URL"
	EnvPARequestPath           = "GIAN_PA_REQUEST_PATH"
)

// ErrInsecureNonLoopbackBind is returned when a non-loopback bind host is
// configured without Web authentication or a Desktop token boundary.
var ErrInsecureNonLoopbackBind = errors.New("config: refusing to bind non-loopback host without GIAN_AUTH_REQUIRED=true or GIAN_DESKTOP_TOKEN")

// Config holds immutable runtime configuration loaded once at Host startup.
type Config struct {
	Host                    string
	HostFromEnv             bool
	Port                    int
	PortFromEnv             bool
	DataDir                 string
	DBPathOverride          string
	WebDist                 string
	DSHBridgePackageDir     string
	NodeBin                 string
	DesktopToken            string
	InstanceID              string
	ReleaseVersion          string
	ReleaseRepository       string
	ParentManaged           bool
	DrainedMarker           string
	ManagedPlugins          bool
	AuthRequired            bool
	AuthUsername            string
	AuthPassword            string
	AllowedOrigins          []string
	DevRuntimeID            string
	DevWorktree             string
	BundledProxiesDir       string
	DevProxyPackagesDir     string
	DevProxyEntries         string
	DevRuntimeBins          string
	DevRuntimeAssetsDir     string
	ProvisionDevRuntimes    bool
	DevRuntimeProvisionMode string
	GitHubBrokerSocket      string
	RemoteBrokerSocket      string
	BrowserBrokerSocket     string
	ComputerBrokerSocket    string
	IMWakeMaxLookback       time.Duration
	IMV2Enabled             bool
	IMV2RemoteURL           string
	PARequestPathDisabled   bool
}

// LoadFromEnv parses Config from the provided lookup function (typically os.LookupEnv).
func LoadFromEnv(lookup func(string) (string, bool)) (Config, error) {
	get := func(k string) (string, bool) {
		v, ok := lookup(k)
		if !ok {
			return "", false
		}
		trimmed := strings.TrimSpace(v)
		return trimmed, trimmed != ""
	}
	getVal := func(k string) string {
		v, _ := get(k)
		return v
	}

	host, hostFromEnv := get(EnvHost)
	if !hostFromEnv {
		host = "127.0.0.1"
	}

	port := 8990
	rawPort, portFromEnv := get(EnvPort)
	if portFromEnv {
		parsed, err := strconv.Atoi(rawPort)
		if err != nil || parsed < 1 || parsed > 65535 {
			return Config{}, fmt.Errorf("config: invalid %s=%q", EnvPort, rawPort)
		}
		port = parsed
	}

	dataDir := getVal(EnvDataDir)
	if dataDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return Config{}, fmt.Errorf("config: resolve home dir for default %s: %w", EnvDataDir, err)
		}
		dataDir = filepath.Join(home, ".gian")
	}

	instanceID := getVal(EnvDesktopInstanceID)
	if instanceID == "" {
		instanceID = getVal(EnvHostInstanceID)
	}

	releaseVersion := getVal(EnvReleaseVersion)
	if releaseVersion == "" {
		releaseVersion = "0.8.6"
	}

	releaseRepo := getVal(EnvReleaseRepository)
	if releaseRepo == "" {
		releaseRepo = "RichToyo/Gian"
	}

	var allowedOrigins []string
	if rawOrigins := getVal(EnvAllowedOrigins); rawOrigins != "" {
		for _, part := range strings.Split(rawOrigins, ",") {
			if o := strings.TrimSpace(part); o != "" {
				allowedOrigins = append(allowedOrigins, o)
			}
		}
	}

	// Preserve raw auth password without trimming accidental spaces if set.
	rawAuthPass, _ := lookup(EnvAuthPassword)

	imWakeMaxLookback := 30 * time.Minute
	if rawLookback := getVal(EnvIMWakeMaxLookback); rawLookback != "" {
		parsed, err := time.ParseDuration(rawLookback)
		if err != nil || parsed <= 0 {
			return Config{}, fmt.Errorf("config: invalid %s=%q", EnvIMWakeMaxLookback, rawLookback)
		}
		imWakeMaxLookback = parsed
	}
	imV2Enabled := true
	if rawIMV2 := getVal(EnvIMV2Enabled); rawIMV2 != "" {
		switch strings.ToLower(rawIMV2) {
		case "0", "false", "off", "no":
			imV2Enabled = false
		case "1", "true", "on", "yes":
			imV2Enabled = true
		}
	}

	var disableRequests bool
	switch strings.ToLower(getVal(EnvPARequestPath)) {
	case "0", "false", "off", "no":
		disableRequests = true
	case "", "1", "true", "on", "yes":
	default:
		return Config{}, fmt.Errorf("config: invalid %s, expected a boolean", EnvPARequestPath)
	}

	return Config{
		Host:                    host,
		HostFromEnv:             hostFromEnv,
		Port:                    port,
		PortFromEnv:             portFromEnv,
		DataDir:                 dataDir,
		DBPathOverride:          getVal(EnvDBPath),
		WebDist:                 getVal(EnvWebDist),
		DSHBridgePackageDir:     getVal(EnvDSHBridgePackageDir),
		NodeBin:                 getVal(EnvNodeBin),
		DesktopToken:            getVal(EnvDesktopToken),
		InstanceID:              instanceID,
		ReleaseVersion:          releaseVersion,
		ReleaseRepository:       releaseRepo,
		ParentManaged:           getVal(EnvParentManaged) == "1",
		DrainedMarker:           getVal(EnvHostDrainedMarker),
		ManagedPlugins:          getVal(EnvManagedPlugins) == "1",
		AuthRequired:            getVal(EnvAuthRequired) == "true",
		AuthUsername:            getVal(EnvAuthUsername),
		AuthPassword:            rawAuthPass,
		AllowedOrigins:          allowedOrigins,
		DevRuntimeID:            getVal(EnvDevRuntimeID),
		DevWorktree:             getVal(EnvDevWorktree),
		BundledProxiesDir:       getVal(EnvBundledProxiesDir),
		DevProxyPackagesDir:     getVal(EnvDevProxyPackagesDir),
		DevProxyEntries:         getVal(EnvDevProxyEntries),
		DevRuntimeBins:          getVal(EnvDevRuntimeBins),
		DevRuntimeAssetsDir:     getVal(EnvDevRuntimeAssetsDir),
		ProvisionDevRuntimes:    getVal(EnvProvisionDevRuntimes) == "1",
		DevRuntimeProvisionMode: getVal(EnvDevRuntimeProvisionMode),
		GitHubBrokerSocket:      getVal(EnvGitHubBrokerSocket),
		RemoteBrokerSocket:      getVal(EnvRemoteBrokerSocket),
		BrowserBrokerSocket:     getVal(EnvBrowserBrokerSocket),
		ComputerBrokerSocket:    getVal(EnvComputerBrokerSocket),
		IMWakeMaxLookback:       imWakeMaxLookback,
		IMV2Enabled:             imV2Enabled,
		IMV2RemoteURL:           getVal(EnvIMV2RemoteURL),
		PARequestPathDisabled:   disableRequests,
	}, nil
}

// ValidateBindSecurity enforces that non-loopback network binding is refused
// unless either Web authentication (GIAN_AUTH_REQUIRED=true) or the Desktop
// boundary token (GIAN_DESKTOP_TOKEN) is active.
func (c Config) ValidateBindSecurity() error {
	if !IsLoopbackHost(c.Host) && !c.AuthRequired && c.DesktopToken == "" {
		return fmt.Errorf("%w: host=%q", ErrInsecureNonLoopbackBind, c.Host)
	}
	return nil
}

// ListenAddr returns host:port formatted for net.Listen.
func (c Config) ListenAddr() string {
	host := c.Host
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") && net.ParseIP(host[1:len(host)-1]) != nil {
		host = host[1 : len(host)-1]
	}
	return net.JoinHostPort(host, strconv.Itoa(c.Port))
}

// DesktopOrigin returns the canonical http://<host>:<port> origin checked on /ws and Company IM routes.
func (c Config) DesktopOrigin() string {
	return fmt.Sprintf("http://%s", c.ListenAddr())
}

// DBPath returns the clean 0.8 Go Host SQLite database path (<dataDir>/gian-v2.db by default,
// keeping legacy 0.7.x <dataDir>/gian.db completely untouched for read-only migration).
func (c Config) DBPath() string {
	if c.DBPathOverride != "" {
		return c.DBPathOverride
	}
	return filepath.Join(c.DataDir, "gian-v2.db")
}

// UnsetDesktopBrokerEnv removes all Desktop-only UDS broker socket variables and
// host-internal secrets from the current process environment right after startup parsing.
func UnsetDesktopBrokerEnv() {
	for _, key := range []string{
		EnvGitHubBrokerSocket,
		EnvRemoteBrokerSocket,
		EnvBrowserBrokerSocket,
		EnvComputerBrokerSocket,
		EnvMCPBrokerSocketAlias,
		EnvAuthPassword,
		EnvHostBindingKey,
	} {
		_ = os.Unsetenv(key)
	}
}

var strippedChildEnvExact = map[string]bool{
	EnvGitHubBrokerSocket:   true,
	EnvRemoteBrokerSocket:   true,
	EnvBrowserBrokerSocket:  true,
	EnvComputerBrokerSocket: true,
	EnvMCPBrokerSocketAlias: true,
	EnvDesktopToken:         true,
	EnvHostDrainedMarker:    true,
	EnvParentManaged:        true,
	EnvAuthPassword:         true,
	EnvHostBindingKey:       true,
	EnvDevProxyEntries:      true,
	EnvDevRuntimeBins:       true,
	"GIAN_AGENT_CUSTOM_ARGS": true,
	"CLAUDE_CONFIG_DIR":     true,
}

var strippedChildEnvPrefixes = []string{
	"GIAN_TOOL_",
	"ANTHROPIC_",
}

// SanitizeChildEnv returns a copy of env with Desktop broker socket paths,
// Desktop boundary tokens, host-internal lifecycle/auth secrets, and forbidden
// provider env vars stripped so they can never leak into child processes.
func SanitizeChildEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		key, _, hasEq := strings.Cut(entry, "=")
		if !hasEq {
			continue
		}
		if shouldStripChildEnvKey(key) {
			continue
		}
		out = append(out, entry)
	}
	return out
}

func shouldStripChildEnvKey(key string) bool {
	if strippedChildEnvExact[key] {
		return true
	}
	for _, prefix := range strippedChildEnvPrefixes {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

// GenerateHostBindingKey produces a fresh 32-byte cryptographically random
// unpadded base64url key (43 ASCII characters) per 02-proxy-mcp-im-contract.md §1.6.
func GenerateHostBindingKey() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("config: generate host binding key: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw[:]), nil
}

// ProxyChildEnvOptions configures a normal Proxy child process environment.
type ProxyChildEnvOptions struct {
	PluginID         string
	PluginDataDir    string
	ProtocolVersions []string
	HostBindingKey   string // generated fresh if empty
	RuntimeBootstrap bool
	RuntimeBin       string
	Overrides        map[string]string
}

// ProxyChildEnvironment builds the sanitized child environment for spawning a Proxy
// process per 02-proxy-mcp-im-contract.md §1.7: strips host secrets, applies safe
// overrides, enforces loopback NO_PROXY/no_proxy, and injects fresh GIAN_HOST_BINDING_KEY.
func ProxyChildEnvironment(baseEnv []string, opts ProxyChildEnvOptions) ([]string, string, error) {
	if strings.TrimSpace(opts.PluginID) == "" {
		return nil, "", fmt.Errorf("config: plugin ID is required")
	}
	bindingKey := opts.HostBindingKey
	if bindingKey == "" {
		var err error
		bindingKey, err = GenerateHostBindingKey()
		if err != nil {
			return nil, "", err
		}
	}

	sanitized := SanitizeChildEnv(baseEnv)
	envMap := make(map[string]string, len(sanitized)+8)
	order := make([]string, 0, len(sanitized)+8)
	set := func(k, v string) {
		if _, exists := envMap[k]; !exists {
			order = append(order, k)
		}
		envMap[k] = v
	}
	del := func(k string) {
		delete(envMap, k)
	}

	for _, entry := range sanitized {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			set(k, v)
		}
	}

	for k, v := range opts.Overrides {
		if strings.HasPrefix(k, "GIAN_TOOL_") || (strippedChildEnvExact[k] && k != "CLAUDE_CONFIG_DIR" && k != "GIAN_AGENT_CUSTOM_ARGS") {
			continue
		}
		set(k, v)
	}

	set("NO_PROXY", mergeLoopbackNoProxy(envMap["NO_PROXY"]))
	set("no_proxy", mergeLoopbackNoProxy(envMap["no_proxy"]))
	set("GIAN_PLUGIN_ID", opts.PluginID)
	set("GIAN_PLUGIN_DATA_DIR", opts.PluginDataDir)
	set(EnvHostBindingKey, bindingKey)
	if len(opts.ProtocolVersions) > 0 {
		set("GIAN_PROTOCOL_VERSIONS", strings.Join(opts.ProtocolVersions, ","))
	}

	if opts.RuntimeBootstrap {
		set("GIAN_RUNTIME_BOOTSTRAP", "1")
		del("GIAN_RUNTIME_BIN")
	} else {
		del("GIAN_RUNTIME_BOOTSTRAP")
		if opts.RuntimeBin != "" {
			set("GIAN_RUNTIME_BIN", opts.RuntimeBin)
		} else {
			del("GIAN_RUNTIME_BIN")
		}
	}

	out := make([]string, 0, len(envMap))
	for _, k := range order {
		if v, exists := envMap[k]; exists {
			out = append(out, k+"="+v)
		}
	}
	return out, bindingKey, nil
}

// PluginSelfTestEnvOptions configures the minimal self-test / bootstrap child environment.
type PluginSelfTestEnvOptions struct {
	PluginID         string
	ProtocolVersions []string
	PluginDataDir    string
}

// PluginSelfTestEnvironment constructs the minimal plugin self-test environment
// per 02-proxy-mcp-im-contract.md §1.7: ONLY PATH, GIAN_PLUGIN_ID, GIAN_PROTOCOL_VERSIONS,
// optional TMPDIR, LANG, GIAN_PLUGIN_DATA_DIR, and GIAN_RUNTIME_BOOTSTRAP=1.
func PluginSelfTestEnvironment(baseEnv []string, opts PluginSelfTestEnvOptions) []string {
	lookup := make(map[string]string, len(baseEnv))
	for _, entry := range baseEnv {
		if k, v, ok := strings.Cut(entry, "="); ok {
			lookup[k] = v
		}
	}

	out := []string{}
	if pathVal, ok := lookup["PATH"]; ok && pathVal != "" {
		out = append(out, "PATH="+pathVal)
	}
	out = append(out, "GIAN_PLUGIN_ID="+opts.PluginID)
	out = append(out, "GIAN_PROTOCOL_VERSIONS="+strings.Join(opts.ProtocolVersions, ","))
	if tmpVal, ok := lookup["TMPDIR"]; ok && tmpVal != "" {
		out = append(out, "TMPDIR="+tmpVal)
	}
	if langVal, ok := lookup["LANG"]; ok && langVal != "" {
		out = append(out, "LANG="+langVal)
	}
	if opts.PluginDataDir != "" {
		out = append(out, "GIAN_PLUGIN_DATA_DIR="+opts.PluginDataDir)
	}
	out = append(out, "GIAN_RUNTIME_BOOTSTRAP=1")
	return out
}

func mergeLoopbackNoProxy(existing string) string {
	entries := []string{}
	seen := map[string]bool{}
	for _, raw := range strings.Split(existing, ",") {
		part := strings.TrimSpace(raw)
		if part == "" {
			continue
		}
		if part == "*" {
			return existing
		}
		lower := strings.ToLower(part)
		if !seen[lower] {
			seen[lower] = true
			entries = append(entries, part)
		}
	}
	for _, required := range []string{"127.0.0.1", "localhost", "::1"} {
		if !seen[required] {
			seen[required] = true
			entries = append(entries, required)
		}
	}
	return strings.Join(entries, ",")
}

// IsLoopbackHost reports whether host is a local loopback address (localhost, 127.0.0.0/8, ::1).
func IsLoopbackHost(host string) bool {
	h := strings.TrimSpace(strings.Trim(host, "[]"))
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}
