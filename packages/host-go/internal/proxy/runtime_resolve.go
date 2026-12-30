package proxy

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

const chatGPTCodexCLIPath = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"

// ResolveNodeBinary resolves a usable Node.js executable for JS/MJS/CJS proxies
// and Node-based runtimes (dsh, zcode), even under a minimal macOS GUI PATH.
// Precedence: GIAN_NODE_BIN -> bundled runtime/node -> PATH -> standard Homebrew/nvm/fnm/volta/system paths.
func ResolveNodeBinary(getenv func(string) string) string {
	if getenv == nil {
		getenv = os.Getenv
	}
	if explicit := strings.TrimSpace(getenv("GIAN_NODE_BIN")); explicit != "" && IsExecutableFile(explicit) {
		return explicit
	}
	// Check bundled runtime/node alongside the Host executable or bundled resources.
	if exe, err := os.Executable(); err == nil && exe != "" {
		if resolved, rErr := filepath.EvalSymlinks(exe); rErr == nil {
			exe = resolved
		}
		bundled := filepath.Join(filepath.Dir(exe), "node")
		if IsExecutableFile(bundled) {
			return bundled
		}
	}
	for _, baseEnv := range []string{"GIAN_BUNDLED_PROXIES_DIR", "GIAN_WEB_DIST"} {
		if dir := strings.TrimSpace(getenv(baseEnv)); dir != "" && filepath.IsAbs(dir) {
			bundled := filepath.Join(filepath.Dir(dir), "runtime", "node")
			if IsExecutableFile(bundled) {
				return bundled
			}
		}
	}
	if found, err := exec.LookPath("node"); err == nil && found != "" {
		if abs, aErr := filepath.Abs(found); aErr == nil && IsExecutableFile(abs) {
			return abs
		}
	}
	userHome := resolveUserHome(getenv)
	candidates := []string{}
	if userHome != "" {
		candidates = append(candidates,
			filepath.Join(userHome, ".volta", "bin", "node"),
			filepath.Join(userHome, ".asdf", "shims", "node"),
			filepath.Join(userHome, ".local", "share", "mise", "shims", "node"),
			filepath.Join(userHome, ".fnm", "current", "bin", "node"),
		)
		if matches, err := filepath.Glob(filepath.Join(userHome, ".nvm", "versions", "node", "*", "bin", "node")); err == nil && len(matches) > 0 {
			sort.Sort(sort.Reverse(sort.StringSlice(matches)))
			candidates = append(candidates, matches...)
		}
		if matches, err := filepath.Glob(filepath.Join(userHome, ".fnm", "node-versions", "*", "installation", "bin", "node")); err == nil && len(matches) > 0 {
			sort.Sort(sort.Reverse(sort.StringSlice(matches)))
			candidates = append(candidates, matches...)
		}
	}
	if runtime.GOOS == "darwin" {
		candidates = append(candidates,
			"/opt/homebrew/bin/node",
			"/usr/local/bin/node",
			"/opt/local/bin/node",
		)
	} else {
		candidates = append(candidates,
			"/usr/local/bin/node",
			"/usr/bin/node",
		)
	}
	for _, c := range candidates {
		if IsExecutableFile(c) {
			return c
		}
	}
	return ""
}

// IsExecutableFile reports whether path exists, resolves to a regular file, and
// has at least one executable permission bit set.
func IsExecutableFile(path string) bool {
	if strings.TrimSpace(path) == "" || !filepath.IsAbs(path) {
		return false
	}
	info, err := os.Stat(path)
	if err != nil || info.IsDir() || !info.Mode().IsRegular() {
		return false
	}
	return info.Mode().Perm()&0o111 != 0
}

const ZCodeCLIVersion = "0.18.4"

// IsLocalRuntimeEntry is for local overrides and discovery, not signed
// generations. Never run a PATH shim while listing agents: ZCode.app shims
// can remain executable even when their target has been uninstalled.
func IsLocalRuntimeEntry(pluginID, path string) bool {
	if CanonicalProviderID(pluginID) != "com.zhipu.zcode" {
		return IsExecutableFile(path)
	}
	if !filepath.IsAbs(path) || !strings.HasSuffix(filepath.ToSlash(path), "/zcode/agent/zcode.cjs") {
		return false
	}
	agent := filepath.Dir(path)
	root := filepath.Dir(agent)
	for _, file := range []string{path, filepath.Join(agent, "provider", "zcode-builtin.json"),
		filepath.Join(root, "gian-source.json"), filepath.Join(root, "gian-integration.json")} {
		if info, err := os.Stat(file); err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return false
		}
	}
	readMetadata := func(name string, result any) bool {
		f, err := os.Open(filepath.Join(root, name))
		if err != nil {
			return false
		}
		defer f.Close()
		data, err := io.ReadAll(io.LimitReader(f, 4097))
		return err == nil && len(data) <= 4096 && json.Unmarshal(data, result) == nil
	}
	var pin struct{ CLIVersion, Commit, ProtocolEntrypointSHA256 string }
	var integration struct {
		SchemaVersion                                                                 int
		UpstreamEntrypointSHA256, IntegratedEntrypointSHA256, CatalogProjectionSHA256 string
	}
	return readMetadata("gian-source.json", &pin) && readMetadata("gian-integration.json", &integration) &&
		pin.CLIVersion == ZCodeCLIVersion && pin.Commit == "82a618d43999f50b22115cfba5d602ec2c6b9e8b" &&
		integration.SchemaVersion == 1 && len(pin.ProtocolEntrypointSHA256) == 64 &&
		integration.UpstreamEntrypointSHA256 == pin.ProtocolEntrypointSHA256 &&
		len(integration.IntegratedEntrypointSHA256) == 64 && len(integration.CatalogProjectionSHA256) == 64 &&
		ResolveNodeBinary(os.Getenv) != ""
}

func resolveUserHome(getenv func(string) string) string {
	if getenv != nil {
		if h := strings.TrimSpace(getenv("HOME")); h != "" && filepath.IsAbs(h) {
			return h
		}
	}
	h, _ := os.UserHomeDir()
	return h
}

func parseCodexConfigCLIPath(codexHome, userHome string) string {
	if strings.TrimSpace(codexHome) == "" {
		return ""
	}
	f, err := os.Open(filepath.Join(codexHome, "config.toml"))
	if err != nil {
		return ""
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "[") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key := strings.TrimSpace(k)
		if key != "CODEX_CLI_PATH" && key != "codex_cli_path" && key != "cli_path" {
			continue
		}
		val := strings.TrimSpace(v)
		if len(val) >= 2 && (val[0] == '"' || val[0] == '\'') {
			q := val[0]
			if end := strings.IndexByte(val[1:], q); end >= 0 {
				val = val[1 : 1+end]
			}
		} else if idx := strings.IndexByte(val, '#'); idx >= 0 {
			val = strings.TrimSpace(val[:idx])
		}
		val = strings.TrimSpace(val)
		if val == "" {
			continue
		}
		if strings.HasPrefix(val, "~/") && userHome != "" {
			val = filepath.Join(userHome, val[2:])
		}
		if filepath.IsAbs(val) {
			return val
		}
	}
	return ""
}

var piVersion = regexp.MustCompile(`^(?:pi\s+)?v?([0-9]+)\.([0-9]+)\.[0-9]+$`)

// A configured executable may be a fork with a different name, version
// scheme or no version command. Probe only RPC, outside any user project.
func HealthyPiBinary(path string, getenv func(string) string) bool {
	if !IsExecutableFile(path) {
		return false
	}
	dir, err := os.MkdirTemp("", "gian-pi-probe-*")
	if err != nil {
		return false
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--mode", "rpc")
	cmd.Dir = dir
	cmd.Env = []string{"PATH=" + getenv("PATH"), "HOME=" + dir, "PI_CODING_AGENT_DIR=" + filepath.Join(dir, "agent")}
	configureProcessGroup(cmd)
	in, err := cmd.StdinPipe()
	if err != nil {
		return false
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return false
	}
	defer out.Close()
	if err := cmd.Start(); err != nil {
		return false
	}
	// Keep stdin open until the response: EOF initiates Pi shutdown.
	stop := context.AfterFunc(ctx, func() { _ = out.Close() })
	defer stop()
	ok := false
	if _, err := in.Write([]byte("{\"type\":\"get_state\",\"id\":\"gian-pi-probe\"}\n")); err == nil {
		lines := bufio.NewScanner(out)
		lines.Buffer(nil, 1<<20)
		for lines.Scan() {
			var reply struct {
				Type, ID, Command string
				Success           bool
				Data              map[string]json.RawMessage
			}
			if json.Unmarshal(lines.Bytes(), &reply) != nil || reply.Type != "response" || reply.ID != "gian-pi-probe" {
				continue
			}
			ok = reply.Command == "get_state" && reply.Success && reply.Data != nil
			break
		}
	}
	_ = in.Close()
	_ = out.Close()
	if !ok {
		cancel()
	}
	_ = cmd.Wait()
	return ok
}

// Keep the fast version floor for ordinary auto-discovered Pi installs.
// A branded or missing banner instead needs the same handshake as a custom path.
func healthySystemPi(path string, getenv func(string) string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--version")
	cmd.Dir = filepath.Dir(path)
	cmd.Env = []string{"HOME=" + getenv("HOME"), "PATH=" + getenv("PATH")}
	out, err := ProbeOutput(cmd)
	m := piVersion.FindStringSubmatch(strings.TrimSpace(string(out)))
	if err != nil || m == nil {
		return HealthyPiBinary(path, getenv)
	}
	major, a := strconv.Atoi(m[1])
	minor, b := strconv.Atoi(m[2])
	return a == nil && b == nil && (major > 1 || major == 1 && minor >= 10)
}

// ResolveLocalRuntimeBinary discovers an installed executable CLI binary on the
// local machine for pluginID, even under minimal macOS GUI PATH (/usr/bin:/bin).
// Returns "" if no executable binary is found.
func ResolveLocalRuntimeBinary(pluginID string, getenv func(string) string) string {
	if getenv == nil {
		getenv = os.Getenv
	}
	canon := CanonicalProviderID(pluginID)
	home := resolveUserHome(getenv)

	var candidates []string
	var configuredPi string
	addPath := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		if strings.HasPrefix(p, "~/") && home != "" {
			p = filepath.Join(home, p[2:])
		}
		if filepath.IsAbs(p) {
			candidates = append(candidates, p)
		}
	}
	addBinOnPath := func(binName string) {
		pathEnv := getenv("PATH")
		for _, dir := range filepath.SplitList(pathEnv) {
			dir = strings.TrimSpace(dir)
			if dir == "" {
				continue
			}
			if abs, err := filepath.Abs(filepath.Join(dir, binName)); err == nil {
				candidates = append(candidates, abs)
			}
		}
		if pathEnv == os.Getenv("PATH") {
			if p, err := exec.LookPath(binName); err == nil && filepath.IsAbs(p) {
				candidates = append(candidates, p)
			}
		}
	}
	addStandardDirs := func(binName string) {
		if home != "" {
			addPath(filepath.Join(home, ".local", "bin", binName))
		}
		addPath(filepath.Join("/opt/homebrew/bin", binName))
		addPath(filepath.Join("/usr/local/bin", binName))
		if home != "" {
			addPath(filepath.Join(home, ".npm-global", "bin", binName))
			addPath(filepath.Join(home, ".volta", "bin", binName))
		}
	}

	switch canon {
	case "works.earendil.pi":
		addPath(getenv("PI_BIN"))
		if len(candidates) > 0 {
			configuredPi = filepath.Clean(candidates[0])
		}
		if home != "" {
			addPath(filepath.Join(home, ".local", "bin", "pi"))
		}
		for _, dir := range filepath.SplitList(getenv("PATH")) {
			if filepath.IsAbs(dir) {
				addPath(filepath.Join(dir, "pi"))
			}
		}
		addStandardDirs("pi")
	case "claude":
		addPath(getenv("CLAUDE_BIN"))
		addBinOnPath("claude")
		if home != "" {
			addPath(filepath.Join(home, ".local", "bin", "claude"))
			addPath(filepath.Join(home, ".claude", "local", "claude"))
		}
		addStandardDirs("claude")
	case "codex":
		addPath(getenv("CODEX_CLI_PATH"))
		addPath(getenv("CODEX_BIN"))
		codexHome := strings.TrimSpace(getenv("CODEX_HOME"))
		if codexHome == "" && home != "" {
			codexHome = filepath.Join(home, ".codex")
		}
		if cfgPath := parseCodexConfigCLIPath(codexHome, home); cfgPath != "" {
			addPath(cfgPath)
		}
		addBinOnPath("codex")
		if runtime.GOOS == "darwin" {
			addPath(chatGPTCodexCLIPath)
		}
		addStandardDirs("codex")
	case "io.gian.antigravity":
		addPath(getenv("ANTIGRAVITY_BIN"))
		if home != "" {
			addPath(filepath.Join(home, ".local", "bin", "agy"))
		}
		addBinOnPath("agy")
		addStandardDirs("agy")
	case "kimi":
		addPath(getenv("KIMI_BIN"))
		addBinOnPath("kimi")
		if home != "" {
			addPath(filepath.Join(home, ".kimi-code", "bin", "kimi"))
		}
		addStandardDirs("kimi")
	case "io.minimax.code":
		addPath(getenv("MCODE_BIN"))
		addBinOnPath("mcode")
		addStandardDirs("mcode")
	case "grok":
		addPath(getenv("GROK_BIN"))
		addBinOnPath("grok")
		if home != "" {
			addPath(filepath.Join(home, ".grok", "bin", "grok"))
		}
		addStandardDirs("grok")
	case "ai.deepseek.harness":
		addPath(getenv("DSH_BIN"))
		addBinOnPath("dsh")
		addStandardDirs("dsh")
	case "com.zhipu.zcode":
		addPath(getenv("ZCODE_BIN"))
		addPath(getenv("ZCODE_CJS"))
		// Like the Proxy's runtime.discover, never substitute a floating
		// desktop launcher for the managed Node entry.
	default:
		return ""
	}

	seen := make(map[string]struct{}, len(candidates))
	for _, c := range candidates {
		clean := filepath.Clean(c)
		if _, dup := seen[clean]; dup {
			continue
		}
		seen[clean] = struct{}{}
		if !IsLocalRuntimeEntry(canon, clean) {
			continue
		}
		if canon != "works.earendil.pi" {
			return clean
		}
		if clean == configuredPi {
			if HealthyPiBinary(clean, getenv) {
				return clean
			}
		} else if healthySystemPi(clean, getenv) {
			return clean
		}
	}
	return ""
}
