package agentlaunch

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

const RuntimeLaunchMode = "--internal-agent-runtime"

type runtimeLaunch struct {
	PluginID string   `json:"pluginId"`
	Binary   string   `json:"binary"`
	Node     string   `json:"node,omitempty"`
	Args     []string `json:"args"`
}

func needsRuntimeLauncher(id string) bool {
	switch proxy.CanonicalProviderID(id) {
	case "kimi", "grok", "ai.deepseek.harness", "com.zhipu.zcode", "works.earendil.pi":
		return true
	}
	return false
}
func isRuntimeScript(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".js", ".mjs", ".cjs":
		return true
	}
	return false
}

// PrepareRuntimeLauncher bridges older proxy consumers without changing their
// managed flags or on-disk runtime layout. The shell stub contains only a Host
// path and base64 configuration; user arguments are decoded into argv by Go.
// Secret environment values are inherited at exec and never written here.
// ZCode keeps its original entry for layout verification and wraps Node instead.
func PrepareRuntimeLauncher(dataDir, agentID, pluginID, binary, node string, args []string) (runtimePath, nodePath string, err error) {
	if len(args) == 0 || !needsRuntimeLauncher(pluginID) {
		return binary, node, nil
	}
	fail := errors.New("agent runtime launcher unavailable")
	if proxy.ValidateAgentID(agentID) != nil || !filepath.IsAbs(dataDir) || !filepath.IsAbs(binary) || !ValidateLaunchConfig(pluginID, args, nil, nil).Valid {
		return "", "", fail
	}
	if (isRuntimeScript(binary) || proxy.CanonicalProviderID(pluginID) == "com.zhipu.zcode") && !filepath.IsAbs(node) {
		return "", "", fail
	}
	host, err := os.Executable()
	if err != nil {
		return "", "", fail
	}
	cfg := runtimeLaunch{PluginID: proxy.CanonicalProviderID(pluginID), Binary: binary, Node: node, Args: slices.Clone(args)}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return "", "", fail
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	// Root-confined traversal rejects symlinked launcher directories.
	root, err := os.OpenRoot(dataDir)
	if err != nil {
		return "", "", fail
	}
	defer root.Close()
	for _, dir := range []string{"agent-launchers", filepath.Join("agent-launchers", agentID)} {
		if err := root.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
			return "", "", fail
		}
		info, err := root.Lstat(dir)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", "", fail
		}
		if root.Chmod(dir, 0o700) != nil {
			return "", "", fail
		}
	}
	digest := sha256.Sum256(append([]byte(host+"\x00"), raw...))
	name := filepath.Join("agent-launchers", agentID, hex.EncodeToString(digest[:])+".launch")
	stub := "#!/bin/sh\nexec " + quoteLauncher(host) + " " + RuntimeLaunchMode + " " + encoded + " \"$@\"\n"
	file, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o700)
	if os.IsExist(err) {
		info, statErr := root.Lstat(name)
		if statErr != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o700 {
			return "", "", fail
		}
		saved, readErr := root.ReadFile(name)
		if readErr != nil || string(saved) != stub {
			return "", "", fail
		}
	} else if err != nil {
		return "", "", fail
	} else {
		_, writeErr := file.WriteString(stub)
		closeErr := file.Close()
		if writeErr != nil || closeErr != nil {
			root.Remove(name)
			return "", "", fail
		}
	}
	path := filepath.Join(dataDir, name)
	if cfg.PluginID == "com.zhipu.zcode" {
		return binary, path, nil
	}
	return path, node, nil
}
func quoteLauncher(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'" }

// RuntimeCommand preserves proxy-managed argv. Discovery and login invocations
// pass through; customization is added only to the actual agent runtime lane.
func RuntimeCommand(encoded string, managed []string) (string, []string, error) {
	fail := errors.New("invalid agent runtime launch")
	if len(encoded) > 4*1024*1024 {
		return "", nil, fail
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return "", nil, fail
	}
	var cfg runtimeLaunch
	if json.Unmarshal(raw, &cfg) != nil || !needsRuntimeLauncher(cfg.PluginID) || !filepath.IsAbs(cfg.Binary) || !ValidateLaunchConfig(cfg.PluginID, cfg.Args, nil, nil).Valid {
		return "", nil, fail
	}
	args := slices.Clone(managed)
	active := false
	switch cfg.PluginID {
	case "kimi":
		active = slices.Contains(args, "web") || slices.Contains(args, "acp")
	case "grok":
		active = slices.Contains(args, "agent") && slices.Contains(args, "stdio")
	case "ai.deepseek.harness":
		active = slices.Contains(args, "--profile")
	case "works.earendil.pi":
		active = slices.Contains(args, "rpc")
	case "com.zhipu.zcode":
		active = slices.Contains(args, "app-server") && slices.Contains(args, cfg.Binary)
	}
	if active {
		if cfg.PluginID == "grok" {
			args = append(slices.Clone(cfg.Args), args...)
		} else {
			args = append(args, cfg.Args...)
		}
	}
	if cfg.PluginID == "com.zhipu.zcode" {
		if !filepath.IsAbs(cfg.Node) {
			return "", nil, fail
		}
		return cfg.Node, args, nil
	}
	if isRuntimeScript(cfg.Binary) {
		if !filepath.IsAbs(cfg.Node) {
			return "", nil, fail
		}
		prefix := []string{cfg.Binary}
		if cfg.PluginID == "ai.deepseek.harness" {
			prefix = append([]string{"--expose-internals"}, prefix...)
		}
		return cfg.Node, append(prefix, args...), nil
	}
	return cfg.Binary, args, nil
}
