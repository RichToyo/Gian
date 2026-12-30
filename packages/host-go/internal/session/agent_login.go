package session

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// Select complete argument lists from Host constants. A variant is a lookup
// key only. In particular, it never becomes an argument or a shell fragment.
func loginArguments(pluginID, variant string, defaults []string) ([]string, error) {
	switch {
	case variant == "":
		return defaults, nil
	case pluginID == "io.minimax.code" && variant == "global":
		return []string{"login", "--region", "global"}, nil
	case pluginID == "io.minimax.code" && variant == "cn":
		return []string{"login", "--region", "cn"}, nil
	case pluginID == "com.zhipu.zcode" && variant == "zai":
		return []string{"login", "zai"}, nil
	case pluginID == "com.zhipu.zcode" && variant == "bigmodel":
		return []string{"login", "bigmodel"}, nil
	default:
		return nil, &ws.CommandError{Status: http.StatusBadRequest, Code: "AGENT_LOGIN_VARIANT_INVALID", Message: "Unsupported login variant for this agent."}
	}
}

// ResolveAgentLogin uses only the saved runtime and provider login contract.
// Session launch arguments, secret overrides and proxy binaries are not CLI inputs.
func (m *Manager) ResolveAgentLogin(ctx context.Context, id, variant string) (*exec.Cmd, error) {
	ag, err := m.db.Agents().Get(ctx, id)
	if errors.Is(err, storage.ErrNotFound) {
		return nil, &ws.CommandError{Code: "AGENT_NOT_FOUND", Message: "Unknown agent."}
	}
	if err != nil {
		return nil, err
	}
	pluginID := proxy.CanonicalProviderID(ag.PluginID)
	spec, ok := proxy.LookupProviderSpec(pluginID)
	args, err := loginArguments(pluginID, variant, spec.LoginArgs)
	if err != nil {
		return nil, err
	}
	if _, err := validateAgentPluginExecutor(pluginID, ag.Executor); err != nil || !ok || len(spec.LoginArgs) == 0 {
		return nil, &ws.CommandError{Code: "AGENT_LOGIN_UNSUPPORTED", Message: "This agent has no supported login command."}
	}
	installed, entry, _, _ := m.resolvePluginInstallState(pluginID)
	if info, err := os.Stat(entry); !ag.Enabled || !installed || err != nil || !info.Mode().IsRegular() {
		return nil, &ws.CommandError{Code: "AGENT_NOT_READY", Message: "The agent is disabled or its proxy is not installed."}
	}
	bin, valid := agentRuntimeBinding(ag.RuntimeJSON)
	if !valid {
		return nil, &ws.CommandError{Code: "INVALID_RUNTIME", Message: "Invalid agent runtime binding."}
	}
	if bin == "" {
		bin, _ = m.pluginRuntimeBin(ctx, pluginID, true)
	}
	// A pinned ZCode CommonJS entry is read by Node and need not have an executable bit.
	if !proxy.IsExecutableFile(bin) && !(pluginID == "com.zhipu.zcode" && proxy.IsLocalRuntimeEntry(pluginID, bin)) {
		return nil, &ws.CommandError{Code: "RUNTIME_NOT_INSTALLED", Message: "The agent CLI is missing or could not be verified."}
	}
	if pluginID == "io.gian.antigravity" && filepath.Base(bin) == "agy_acp_server.par" {
		// The managed server already implements the agy acp subcommand.
		args = []string{"--login"}
	}
	switch strings.ToLower(filepath.Ext(bin)) {
	case ".js", ".mjs", ".cjs":
		args = append([]string{bin}, args...)
		bin = proxy.ResolveNodeBinary(os.Getenv)
		if bin == "" {
			return nil, &ws.CommandError{Code: "RUNTIME_NOT_INSTALLED", Message: "Node.js is required for this agent CLI."}
		}
	}
	userHome, _ := os.UserHomeDir()
	home := ag.HomePath
	if home == "" {
		home = proxy.DefaultProviderHomePath(pluginID, userHome)
	}
	cmd := exec.Command(bin, args...)
	cmd.Dir = home
	if info, err := os.Stat(home); !proxy.IsCanonicalAbsolutePath(home) || err != nil || !info.IsDir() {
		if ag.HomePath != "" || userHome == "" || !errors.Is(err, os.ErrNotExist) {
			return nil, &ws.CommandError{Code: "AGENT_HOME_UNAVAILABLE", Message: "Agent home is unavailable."}
		}
		// The CLI creates its default configuration directory on first login.
		cmd.Dir = userHome
	}
	env := proxy.ProviderRuntimeEnvironment(pluginID)
	maps.Copy(env, proxy.ProviderHomeEnvironment(pluginID, home, userHome))
	for k, v := range env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	return cmd, nil
}
