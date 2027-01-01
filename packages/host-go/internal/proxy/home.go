package proxy

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/systemproxy"
)

var (
	// ErrInvalidAgentID is returned when an agent ID fails validation.
	ErrInvalidAgentID = errors.New("proxy: invalid agent id")
	// ErrAgentHomeInUse is returned when two agents would overlap on the same canonical home directory.
	ErrAgentHomeInUse = errors.New("proxy: AGENT_HOME_IN_USE")
	// ErrInvalidAgentHome is returned when a home path violates containment or provider rules.
	ErrInvalidAgentHome = errors.New("proxy: invalid agent home")
)

var agentIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// ProviderSpec defines home directory, environment variables, and login CLI args
// per 02-proxy-mcp-im-contract.md Section 1.7 (agents/home.ts).
type ProviderSpec struct {
	PluginID           string
	LegacyExecutorID   string
	DefaultDotdir      string
	ManagedSubdir      string
	HomeEnvVar         string
	ConditionalHomeVar bool // claude sets CLAUDE_CONFIG_DIR iff home != ~/.claude
	SetHomeToParent    bool // zcode sets HOME=dirname(<home>)
	TerminalHomeEnvVar string
	AutoUpdateEnv      map[string]string
	LoginArgs          []string
}

var canonicalProviders = map[string]ProviderSpec{
	"works.earendil.pi": {
		PluginID:           "works.earendil.pi",
		DefaultDotdir:      ".pi/agent",
		HomeEnvVar:         "PI_CODING_AGENT_DIR",
		ConditionalHomeVar: true,
		TerminalHomeEnvVar: "PI_CODING_AGENT_DIR",
	},
	"claude": {
		PluginID:           "claude",
		LegacyExecutorID:   "claude",
		DefaultDotdir:      ".claude",
		HomeEnvVar:         "CLAUDE_CONFIG_DIR",
		ConditionalHomeVar: true,
		TerminalHomeEnvVar: "CLAUDE_CONFIG_DIR",
		AutoUpdateEnv: map[string]string{
			"DISABLE_AUTOUPDATER": "1",
			"DISABLE_UPDATES":     "1",
		},
		LoginArgs: []string{"auth", "login"},
	},
	"codex": {
		PluginID:           "codex",
		LegacyExecutorID:   "codex",
		DefaultDotdir:      ".codex",
		HomeEnvVar:         "CODEX_HOME",
		TerminalHomeEnvVar: "CODEX_HOME",
		LoginArgs:          []string{"login"},
	},
	"kimi": {
		PluginID:           "kimi",
		LegacyExecutorID:   "kimi",
		DefaultDotdir:      ".kimi-code",
		HomeEnvVar:         "KIMI_CODE_HOME",
		TerminalHomeEnvVar: "KIMI_CODE_HOME",
		AutoUpdateEnv: map[string]string{
			"KIMI_CODE_NO_AUTO_UPDATE": "1",
		},
		LoginArgs: []string{"login"},
	},
	"io.minimax.code": {
		PluginID:           "io.minimax.code",
		DefaultDotdir:      ".minimax",
		HomeEnvVar:         "MINIMAX_DATA_DIR",
		TerminalHomeEnvVar: "MINIMAX_DATA_DIR",
		LoginArgs:          []string{"login"},
	},
	"grok": {
		PluginID:           "grok",
		LegacyExecutorID:   "grok",
		DefaultDotdir:      ".grok",
		HomeEnvVar:         "GROK_HOME",
		TerminalHomeEnvVar: "GROK_HOME",
		AutoUpdateEnv: map[string]string{
			"GROK_DISABLE_AUTOUPDATER": "1",
		},
		LoginArgs: []string{"login"},
	},
	"ai.deepseek.harness": {
		PluginID:           "ai.deepseek.harness",
		LegacyExecutorID:   "dsh",
		DefaultDotdir:      ".dsh",
		HomeEnvVar:         "DSH_HOME",
		TerminalHomeEnvVar: "DSH_HOME",
		LoginArgs:          []string{"--profile", "web"},
	},
	"com.zhipu.zcode": {
		PluginID:         "com.zhipu.zcode",
		LegacyExecutorID: "zcode",
		DefaultDotdir:    ".zcode",
		ManagedSubdir:    ".zcode",
		SetHomeToParent:  true,
		LoginArgs:        []string{"login"},
	},
	"io.gian.antigravity": {
		PluginID:      "io.gian.antigravity",
		DefaultDotdir: ".gemini",
		LoginArgs:     []string{"acp", "--login"},
		AutoUpdateEnv: map[string]string{
			"AGY_CLI_DISABLE_AUTO_UPDATE": "true",
		},
	},
	"opencode": {
		PluginID:         "opencode",
		LegacyExecutorID: "opencode",
		DefaultDotdir:    ".opencode",
	},
}

var providerAliases = map[string]string{
	"pi":               "works.earendil.pi",
	"dsh":              "ai.deepseek.harness",
	"deepseek-harness": "ai.deepseek.harness",
	"zcode":            "com.zhipu.zcode",
	"mcode":            "io.minimax.code",
	"minimax":          "io.minimax.code",
	"antigravity":      "io.gian.antigravity",
	"agy":              "io.gian.antigravity",
}

// CanonicalProviderID resolves legacy executor aliases to canonical plugin IDs.
func CanonicalProviderID(id string) string {
	trimmed := strings.TrimSpace(id)
	if mapped, ok := providerAliases[trimmed]; ok {
		return mapped
	}
	return trimmed
}

// LookupProviderSpec returns the ProviderSpec for pluginID (or alias).
func LookupProviderSpec(pluginID string) (ProviderSpec, bool) {
	canon := CanonicalProviderID(pluginID)
	spec, ok := canonicalProviders[canon]
	return spec, ok
}

// ValidateAgentID validates an agent ID against /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.
func ValidateAgentID(agentID string) error {
	if !agentIDPattern.MatchString(agentID) {
		return fmt.Errorf("%w: %q", ErrInvalidAgentID, agentID)
	}
	return nil
}

// DefaultProviderHomePath returns the default dotdir path under userHome, or "" if none (antigravity).
func DefaultProviderHomePath(pluginID, userHome string) string {
	spec, ok := LookupProviderSpec(pluginID)
	if !ok || spec.DefaultDotdir == "" || userHome == "" {
		return ""
	}
	return filepath.Join(userHome, spec.DefaultDotdir)
}

// ResolveManagedHome creates (0700) and verifies containment of every ancestor component
// (<dataDir> -> homes -> <pluginId> -> [<agentId>] -> target) via Go 1.26 descriptor-confined
// os.Root operations BEFORE creating or chmodding any child, rejecting symlinked enclosing roots
// (P1-05, P1-06).
func ResolveManagedHome(dataDir, pluginID, agentID string) (string, error) {
	if err := ValidateAgentID(agentID); err != nil {
		return "", err
	}
	canon := CanonicalProviderID(pluginID)
	if !ValidatePluginID(canon) && canon != "opencode" {
		return "", fmt.Errorf("%w: invalid plugin id %q", ErrInvalidAgentHome, pluginID)
	}
	spec, _ := LookupProviderSpec(canon)

	if strings.TrimSpace(dataDir) == "" || strings.ContainsRune(dataDir, 0) {
		return "", fmt.Errorf("%w: invalid data directory", ErrInvalidAgentHome)
	}
	if info, err := os.Lstat(dataDir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", fmt.Errorf("%w: dataDir %q must be a non-symlink directory", ErrInvalidAgentHome, dataDir)
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			return "", fmt.Errorf("proxy: create data dir: %w", err)
		}
	} else {
		return "", fmt.Errorf("proxy: stat data dir: %w", err)
	}
	realDataDir, err := filepath.EvalSymlinks(dataDir)
	if err != nil {
		return "", fmt.Errorf("proxy: resolve data dir: %w", err)
	}

	dataRoot, err := os.OpenRoot(realDataDir)
	if err != nil {
		return "", fmt.Errorf("proxy: open data root: %w", err)
	}
	defer dataRoot.Close()

	// P1-05: Verify `homes` via root-confined Lstat BEFORE creating or chmodding!
	homesRoot, err := ensureRootSubdir(dataRoot, "homes")
	if err != nil {
		return "", fmt.Errorf("%w: homes root unsafe: %v", ErrInvalidAgentHome, err)
	}
	defer homesRoot.Close()

	// Step 1: Validate plugin root under homesRoot via descriptor-confined ops.
	pluginRoot, err := ensureRootSubdir(homesRoot, canon)
	if err != nil {
		return "", fmt.Errorf("%w: plugin root unsafe: %v", ErrInvalidAgentHome, err)
	}
	defer pluginRoot.Close()

	// Step 2: Traverse agent directory (and ZCode .zcode subdir if required).
	agentRoot, err := ensureRootSubdir(pluginRoot, agentID)
	if err != nil {
		return "", fmt.Errorf("%w: managed home unsafe: %v", ErrInvalidAgentHome, err)
	}
	defer agentRoot.Close()

	finalPath := filepath.Join(realDataDir, "homes", canon, agentID)
	if spec.ManagedSubdir != "" {
		subRoot, err := ensureRootSubdir(agentRoot, spec.ManagedSubdir)
		if err != nil {
			return "", fmt.Errorf("%w: managed subdir unsafe: %v", ErrInvalidAgentHome, err)
		}
		_ = subRoot.Close()
		finalPath = filepath.Join(finalPath, spec.ManagedSubdir)
	}

	realTarget, err := filepath.EvalSymlinks(finalPath)
	if err != nil {
		return "", fmt.Errorf("proxy: resolve managed home: %w", err)
	}
	if !isStrictlyContained(filepath.Join(realDataDir, "homes"), realTarget) {
		return "", fmt.Errorf("%w: managed home escaped homes root", ErrInvalidAgentHome)
	}
	return realTarget, nil
}

func ensureRootSubdir(parent *os.Root, name string) (*os.Root, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) {
		return nil, fmt.Errorf("invalid directory segment %q", name)
	}
	if info, err := parent.Lstat(name); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return nil, fmt.Errorf("path %q must be a non-symlink directory", name)
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if err := parent.Mkdir(name, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
	} else {
		return nil, err
	}
	// Re-verify via Lstat and open confined os.Root descriptor.
	info, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, fmt.Errorf("path %q must be a non-symlink directory", name)
	}
	if err := parent.Chmod(name, 0o700); err != nil {
		return nil, err
	}
	return parent.OpenRoot(name)
}

// IsCanonicalAbsolutePath checks that p is an absolute, normalized path with no trailing slash (except "/"),
// no null bytes, and no "." or ".." segments (P1-06).
func IsCanonicalAbsolutePath(p string) bool {
	if p == "" || strings.ContainsRune(p, 0) || !filepath.IsAbs(p) {
		return false
	}
	return filepath.Clean(p) == p
}

// ValidateCustomHome verifies that customPath is a canonical absolute existing non-symlink directory
// with R_OK|W_OK|X_OK access, satisfies provider rules (ZCode basename == ".zcode"), and does not
// overlap any other agent home per packages/host/src/agents/home.ts:231-273 (P1-06).
func ValidateCustomHome(pluginID, customPath string, existingHomes []string) (string, error) {
	if !IsCanonicalAbsolutePath(customPath) {
		return "", fmt.Errorf("%w: custom home must be a canonical absolute path", ErrInvalidAgentHome)
	}
	canon := CanonicalProviderID(pluginID)
	if canon == "com.zhipu.zcode" && filepath.Base(customPath) != ".zcode" {
		return "", fmt.Errorf("%w: zcode home basename must be .zcode", ErrInvalidAgentHome)
	}
	info, err := os.Lstat(customPath)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidAgentHome, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", fmt.Errorf("%w: custom home must be a non-symlink directory", ErrInvalidAgentHome)
	}
	if err := checkDirRWX(customPath); err != nil {
		return "", fmt.Errorf("%w: custom home is not readable/writable/searchable: %v", ErrInvalidAgentHome, err)
	}
	realPath, err := filepath.EvalSymlinks(customPath)
	if err != nil {
		return "", fmt.Errorf("%w: resolve symlinks: %v", ErrInvalidAgentHome, err)
	}
	for _, other := range existingHomes {
		if other == "" {
			continue
		}
		realOther := other
		if resolved, err := filepath.EvalSymlinks(other); err == nil {
			realOther = resolved
		}
		if pathsOverlap(realPath, realOther) {
			return "", fmt.Errorf("%w: %s overlaps %s", ErrAgentHomeInUse, realPath, realOther)
		}
	}
	return realPath, nil
}

func isStrictlyContained(parent, child string) bool {
	rel, err := filepath.Rel(parent, child)
	if err != nil || rel == "." || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func pathsOverlap(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if ca == cb {
		return true
	}
	return isStrictlyContained(ca, cb) || isStrictlyContained(cb, ca)
}

// ProviderHomeEnvironment computes the proxy spawn home env overrides per Section 1.7.
func ProviderHomeEnvironment(pluginID, homePath, userHome string) map[string]string {
	out := map[string]string{}
	if homePath == "" {
		return out
	}
	out["GIAN_AGENT_HOME"] = homePath

	spec, ok := LookupProviderSpec(pluginID)
	if !ok {
		return out
	}
	if spec.SetHomeToParent {
		out["HOME"] = filepath.Dir(filepath.Clean(homePath))
		return out
	}
	if spec.HomeEnvVar != "" {
		if spec.ConditionalHomeVar {
			defaultPath := DefaultProviderHomePath(spec.PluginID, userHome)
			if !sameCanonicalPath(homePath, defaultPath) {
				out[spec.HomeEnvVar] = homePath
			}
		} else {
			out[spec.HomeEnvVar] = homePath
		}
	}
	return out
}

// ProviderRuntimeEnvironment returns the auto-update disabling env vars for pluginID.
func ProviderRuntimeEnvironment(pluginID string) map[string]string {
	out := map[string]string{}
	spec, ok := LookupProviderSpec(pluginID)
	if !ok {
		return out
	}
	for k, v := range spec.AutoUpdateEnv {
		out[k] = v
	}
	return out
}

func sameCanonicalPath(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	ra, errA := filepath.EvalSymlinks(a)
	if errA != nil {
		ra = filepath.Clean(a)
	}
	rb, errB := filepath.EvalSymlinks(b)
	if errB != nil {
		rb = filepath.Clean(b)
	}
	return ra == rb
}

// ProxyEnvOptions configures child environment construction for a proxy subprocess.
type ProxyEnvOptions struct {
	PluginID         string
	PluginDataDir    string
	HostBindingKey   string
	ProtocolVersions []string
	RuntimeBootstrap bool
	RuntimeBin       string
	AgentHome        string
	UserHome         string
	ExtraOverrides   map[string]string
}

// BuildProxyChildEnv delegates directly to M1's canonical config.ProxyChildEnvironment
// (P1-07: zero duplicated diverging sanitizer; merges NO_PROXY & no_proxy cleanly;
// returns the exact injected hostBindingKey alongside the sanitized env).
func BuildProxyChildEnv(baseEnv []string, opts ProxyEnvOptions) ([]string, string, error) {
	pluginID := opts.PluginID
	if pluginID == "" {
		pluginID = "unknown"
	}
	if opts.HostBindingKey != "" {
		if err := ValidateHostBindingKey(opts.HostBindingKey); err != nil {
			return nil, "", err
		}
	}

	userHome := opts.UserHome
	if userHome == "" {
		userHome, _ = os.UserHomeDir()
	}

	proxyBase := append([]string{}, baseEnv...)
	for k, v := range opts.ExtraOverrides {
		proxyBase = append(proxyBase, k+"="+v)
	}
	overrides := systemproxy.Environment(proxyBase)
	if overrides == nil {
		overrides = make(map[string]string)
	}
	for k, v := range ProviderRuntimeEnvironment(pluginID) {
		overrides[k] = v
	}
	for k, v := range ProviderHomeEnvironment(pluginID, opts.AgentHome, userHome) {
		overrides[k] = v
	}
	// Merge NO_PROXY and no_proxy from baseEnv so entries from either case are preserved together (P1-07).
	var upperNP, lowerNP string
	for _, entry := range baseEnv {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if k == "NO_PROXY" {
			upperNP = v
		} else if k == "no_proxy" {
			lowerNP = v
		}
	}
	if upperNP != "" || lowerNP != "" {
		merged := mergeTwoNoProxy(overrides["NO_PROXY"], mergeTwoNoProxy(upperNP, lowerNP))
		overrides["NO_PROXY"] = merged
		overrides["no_proxy"] = merged
	}
	for k, v := range opts.ExtraOverrides {
		if k == "NO_PROXY" || k == "no_proxy" {
			merged := mergeTwoNoProxy(overrides["NO_PROXY"], v)
			overrides["NO_PROXY"] = merged
			overrides["no_proxy"] = merged
			continue
		}
		overrides[k] = v
	}

	versions := opts.ProtocolVersions
	if len(versions) == 0 {
		versions = KnownProtocolVersions
	}

	return config.ProxyChildEnvironment(baseEnv, config.ProxyChildEnvOptions{
		PluginID:         pluginID,
		PluginDataDir:    opts.PluginDataDir,
		ProtocolVersions: versions,
		HostBindingKey:   opts.HostBindingKey,
		RuntimeBootstrap: opts.RuntimeBootstrap,
		RuntimeBin:       opts.RuntimeBin,
		Overrides:        overrides,
	})
}

func mergeTwoNoProxy(a, b string) string {
	combined := a
	if b != "" {
		if combined != "" {
			combined += "," + b
		} else {
			combined = b
		}
	}
	parts := []string{}
	seen := map[string]bool{}
	for _, raw := range strings.Split(combined, ",") {
		p := strings.TrimSpace(raw)
		if p == "" {
			continue
		}
		if p == "*" {
			return "*"
		}
		low := strings.ToLower(p)
		if !seen[low] {
			seen[low] = true
			parts = append(parts, p)
		}
	}
	return strings.Join(parts, ",")
}

// MinimalPluginEnvOptions configures the minimal self-test / activation child environment.
type MinimalPluginEnvOptions struct {
	PluginID         string
	PluginDataDir    string
	ProtocolVersions []string
}

// BuildMinimalPluginEnv delegates directly to M1's canonical config.PluginSelfTestEnvironment (P1-07).
func BuildMinimalPluginEnv(baseEnv []string, opts MinimalPluginEnvOptions) []string {
	versions := opts.ProtocolVersions
	if len(versions) == 0 {
		versions = []string{"2.2"}
	}
	return config.PluginSelfTestEnvironment(baseEnv, config.PluginSelfTestEnvOptions{
		PluginID:         opts.PluginID,
		ProtocolVersions: versions,
		PluginDataDir:    opts.PluginDataDir,
	})
}
