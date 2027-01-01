package agentlaunch

import (
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// EnvVarCustomArgs is the reserved Gian environment variable carrying JSON-encoded
// per-agent custom CLI arguments from Host to Proxy (never executed via a shell).
const EnvVarCustomArgs = "GIAN_AGENT_CUSTOM_ARGS"

// LockedArgSpec describes one CLI argument managed by Gian that user customArgs
// must not override.
type LockedArgSpec struct {
	Flag        string   `json:"flag"`
	Aliases     []string `json:"aliases,omitempty"`
	TakesValue  bool     `json:"takesValue"`
	ValueMatch  string   `json:"valueMatch,omitempty"` // optional prefix match on the flag's value (e.g. "check_for_update_on_startup=")
	Placeholder string   `json:"placeholder,omitempty"`
	Reason      string   `json:"reason"`
}

// SuggestedArgSpec describes one common safe user CLI argument shown in the catalog.
type SuggestedArgSpec struct {
	Flag        string   `json:"flag"`
	Aliases     []string `json:"aliases,omitempty"`
	TakesValue  bool     `json:"takesValue"`
	ValueHint   string   `json:"valueHint,omitempty"`
	Repeatable  bool     `json:"repeatable,omitempty"`
	Description string   `json:"description"`
}

// LockedEnvSpec describes an environment variable or prefix managed by Gian.
type LockedEnvSpec struct {
	Key    string `json:"key"`
	Prefix bool   `json:"prefix,omitempty"`
	Reason string `json:"reason"`
}

// SuggestedEnvSpec describes a common user environment variable for a provider.
type SuggestedEnvSpec struct {
	Key               string `json:"key"`
	SecretRecommended bool   `json:"secretRecommended"`
	Description       string `json:"description"`
}

// ProviderLaunchCatalog is the machine-readable flag and environment catalog for
// one provider plugin.
type ProviderLaunchCatalog struct {
	PluginID           string             `json:"pluginId"`
	DisplayName        string             `json:"displayName"`
	Supported          bool               `json:"supported"`
	VerifiedVersionMin string             `json:"verifiedVersionMin,omitempty"`
	VerifiedVersionMax string             `json:"verifiedVersionMax,omitempty"`
	LockedArgs         []LockedArgSpec    `json:"lockedArgs"`
	SuggestedArgs      []SuggestedArgSpec `json:"suggestedArgs"`
	LockedEnv          []LockedEnvSpec    `json:"lockedEnv"`
	SuggestedEnv       []SuggestedEnvSpec `json:"suggestedEnv"`
}

var claudeCatalog = ProviderLaunchCatalog{
	PluginID:           "claude",
	DisplayName:        "Claude Code",
	Supported:          true,
	VerifiedVersionMin: "2.0.0",
	VerifiedVersionMax: "2.99.99",
	LockedArgs: []LockedArgSpec{
		{Flag: "-p", Aliases: []string{"--print"}, TakesValue: false, Reason: "Gian runs Claude Code in streaming print mode."},
		{Flag: "--input-format", TakesValue: true, Placeholder: "stream-json", Reason: "Gian communicates over stream-json stdin."},
		{Flag: "--output-format", TakesValue: true, Placeholder: "stream-json", Reason: "Gian parses stream-json stdout events."},
		{Flag: "--verbose", TakesValue: false, Reason: "Required by Claude Code for stream-json output."},
		{Flag: "--include-partial-messages", TakesValue: false, Reason: "Required by Gian for live token streaming."},
		{Flag: "--replay-user-messages", TakesValue: false, Reason: "Required by Gian for turn synchronization."},
		{Flag: "--strict-mcp-config", TakesValue: false, Reason: "Gian isolates MCP servers per session."},
		{Flag: "--mcp-config", TakesValue: true, Placeholder: "<session file>", Reason: "Gian writes and injects the session MCP configuration."},
		{Flag: "--permission-mode", TakesValue: true, Placeholder: "<from Defaults>", Reason: "Configured from Agent Defaults and per-session mode."},
		{Flag: "--permission-prompt-tool", TakesValue: true, Placeholder: "stdio", Reason: "Gian handles interactive approvals over stdio."},
		{Flag: "--dangerously-skip-permissions", TakesValue: false, Reason: "Controlled by Gian session permission mode."},
		{Flag: "--effort", TakesValue: true, Placeholder: "<from Defaults>", Reason: "Configured from Agent Defaults and per-session effort."},
		{Flag: "--model", TakesValue: true, Placeholder: "<from Defaults>", Reason: "Configured from Agent Defaults and per-session model."},
		{Flag: "--session-id", TakesValue: true, Placeholder: "<per session>", Reason: "Assigned uniquely per Gian session."},
		{Flag: "--resume", Aliases: []string{"-r"}, TakesValue: true, Placeholder: "<per session>", Reason: "Managed by Gian when resuming a session."},
		{Flag: "--continue", Aliases: []string{"-c"}, TakesValue: false, Reason: "Conflicts with Gian session tracking."},
		{Flag: "--name", TakesValue: true, Placeholder: "<per session>", Reason: "Set from the Gian session title."},
		{Flag: "--add-dir", TakesValue: true, Placeholder: "<workspace roots>", Reason: "Managed by Gian workspace roots."},
	},
	SuggestedArgs: []SuggestedArgSpec{
		{Flag: "--append-system-prompt", TakesValue: true, ValueHint: "text", Description: "Append extra instructions to Claude's default system prompt."},
		{Flag: "--max-turns", TakesValue: true, ValueHint: "count", Description: "Limit the maximum number of agentic turns per invocation."},
		{Flag: "--max-budget-usd", TakesValue: true, ValueHint: "amount", Description: "Cap API spending per run in US dollars."},
		{Flag: "--fallback-model", TakesValue: true, ValueHint: "model", Description: "Fallback model used when the primary model is overloaded."},
		{Flag: "--debug", TakesValue: false, Description: "Enable verbose Claude CLI diagnostic logging."},
		{Flag: "--chrome", TakesValue: false, Description: "Enable Claude in Chrome."},
		{Flag: "--no-chrome", TakesValue: false, Description: "Disable Claude in Chrome."},
		{Flag: "--allowedTools", TakesValue: true, ValueHint: "tools", Repeatable: true, Description: "Allow specific tools without prompting."},
		{Flag: "--disallowedTools", TakesValue: true, ValueHint: "tools", Repeatable: true, Description: "Prevent specific tools from being used."},
		{Flag: "--betas", TakesValue: true, ValueHint: "beta", Repeatable: true, Description: "Enable beta API headers."},
	},
	LockedEnv: []LockedEnvSpec{
		{Key: "HOME", Reason: "Managed by Gian from the Agent Home and system environment."},
		{Key: "PATH", Reason: "Managed by Gian and the system environment."},
		{Key: "GIAN_", Prefix: true, Reason: "Managed by Gian."},
		{Key: "CLAUDE_CONFIG_DIR", Reason: "Managed by Gian from the Agent Home setting."},
		{Key: "DISABLE_AUTOUPDATER", Reason: "Managed by Gian to keep runtimes reproducible."},
		{Key: "DISABLE_UPDATES", Reason: "Managed by Gian to keep runtimes reproducible."},
	},
	SuggestedEnv: []SuggestedEnvSpec{
		{Key: "ANTHROPIC_API_KEY", SecretRecommended: true, Description: "Anthropic API key for direct API billing."},
		{Key: "ANTHROPIC_BASE_URL", SecretRecommended: false, Description: "Custom Anthropic-compatible API endpoint URL."},
		{Key: "ANTHROPIC_AUTH_TOKEN", SecretRecommended: true, Description: "Bearer authentication token for a custom gateway."},
		{Key: "LOG_LEVEL", SecretRecommended: false, Description: "Diagnostic log verbosity."},
		{Key: "HTTP_PROXY", SecretRecommended: false, Description: "Outbound HTTP proxy URL."},
		{Key: "HTTPS_PROXY", SecretRecommended: false, Description: "Outbound HTTPS proxy URL."},
	},
}

var codexCatalog = ProviderLaunchCatalog{
	PluginID:           "codex",
	DisplayName:        "Codex",
	Supported:          true,
	VerifiedVersionMin: "0.40.0",
	VerifiedVersionMax: "0.999.99",
	LockedArgs: []LockedArgSpec{
		{Flag: "app-server", TakesValue: false, Reason: "Gian connects to Codex through its app-server protocol."},
		{Flag: "exec", TakesValue: false, Reason: "Gian manages Codex subcommands directly."},
		{Flag: "--listen", TakesValue: true, Placeholder: "stdio://", Reason: "Gian communicates with Codex app-server over stdio."},
		{Flag: "--json", TakesValue: false, Reason: "Managed by Gian's Codex transport."},
		{Flag: "--sandbox", Aliases: []string{"-s"}, TakesValue: true, Placeholder: "<from Defaults>", Reason: "Configured from Agent Defaults and per-session mode."},
		{Flag: "--model", Aliases: []string{"-m"}, TakesValue: true, Placeholder: "<from Defaults>", Reason: "Configured from Agent Defaults and per-session model."},
		{Flag: "--cd", Aliases: []string{"-C"}, TakesValue: true, Placeholder: "<per session>", Reason: "Set from the active workspace or worktree."},
		{Flag: "--ask-for-approval", Aliases: []string{"-a"}, TakesValue: true, Placeholder: "<from Defaults>", Reason: "Configured from Gian approval mode."},
		{Flag: "--dangerously-bypass-approvals-and-sandbox", TakesValue: false, Reason: "Controlled by Gian full-access mode."},
		{Flag: "-c", Aliases: []string{"--config"}, TakesValue: true, ValueMatch: "check_for_update_on_startup=", Placeholder: "check_for_update_on_startup=false", Reason: "Gian disables startup self-updates for reproducible runs."},
	},
	SuggestedArgs: []SuggestedArgSpec{
		{Flag: "--config", Aliases: []string{"-c"}, TakesValue: true, ValueHint: "key=value", Repeatable: true, Description: "Override a Codex config.toml setting (e.g. profile=work)."},
		{Flag: "--profile", Aliases: []string{"-p"}, TakesValue: true, ValueHint: "name", Description: "Select a named configuration profile from config.toml."},
		{Flag: "--enable", TakesValue: true, ValueHint: "feature", Repeatable: true, Description: "Enable a Codex feature flag."},
		{Flag: "--disable", TakesValue: true, ValueHint: "feature", Repeatable: true, Description: "Disable a Codex feature flag."},
		{Flag: "--search", TakesValue: false, Description: "Enable live web search tool support."},
		{Flag: "--oss", TakesValue: false, Description: "Use a local open-source model provider."},
	},
	LockedEnv: []LockedEnvSpec{
		{Key: "HOME", Reason: "Managed by Gian from the Agent Home and system environment."},
		{Key: "PATH", Reason: "Managed by Gian and the system environment."},
		{Key: "GIAN_", Prefix: true, Reason: "Managed by Gian."},
		{Key: "CODEX_HOME", Reason: "Managed by Gian from the Agent Home setting."},
	},
	SuggestedEnv: []SuggestedEnvSpec{
		{Key: "OPENAI_API_KEY", SecretRecommended: true, Description: "OpenAI API key for direct API billing."},
		{Key: "OPENAI_BASE_URL", SecretRecommended: false, Description: "Custom OpenAI-compatible API endpoint URL."},
		{Key: "RUST_LOG", SecretRecommended: false, Description: "Codex CLI diagnostic log filter."},
		{Key: "HTTP_PROXY", SecretRecommended: false, Description: "Outbound HTTP proxy URL."},
		{Key: "HTTPS_PROXY", SecretRecommended: false, Description: "Outbound HTTPS proxy URL."},
	},
}

var antigravityCatalog = ProviderLaunchCatalog{
	PluginID:           "io.gian.antigravity",
	DisplayName:        "Antigravity",
	Supported:          true,
	VerifiedVersionMin: "1.5.20",
	VerifiedVersionMax: "1.99.99",
	LockedArgs: []LockedArgSpec{
		{Flag: "acp", TakesValue: false, Reason: "Gian connects to Antigravity through its ACP stdio subcommand."},
		{Flag: "--stdio", TakesValue: false, Reason: "Gian communicates with Antigravity ACP over stdio."},
		{Flag: "--worker", TakesValue: false, Reason: "Reserved for Antigravity ACP internal worker processes."},
		{Flag: "--login", TakesValue: false, Reason: "Conflicts with Gian ACP transport startup."},
		{Flag: "--help", Aliases: []string{"-h"}, TakesValue: false, Reason: "Conflicts with Gian ACP transport startup."},
		{Flag: "--dangerously-skip-permissions", TakesValue: false, Reason: "Controlled by Gian Antigravity permission options."},
		{Flag: "--cli_dir_name", Aliases: []string{"--cli-dir-name"}, TakesValue: true, Placeholder: "<per lane>", Reason: "Managed by Gian permission lanes for settings and logs."},
		{Flag: "--process-per-session", TakesValue: false, Reason: "Managed by Gian isolated worker launch."},
		{Flag: "--gemini-dir", Aliases: []string{"--gemini_dir"}, TakesValue: true, Placeholder: "<per worker>", Reason: "Managed by Gian isolated worker configuration."},
		{Flag: "--app-data-dir", Aliases: []string{"--app_data_dir"}, TakesValue: true, Placeholder: "<per worker>", Reason: "Managed by Gian isolated worker app data configuration."},
		{Flag: "--include-default-customizations", TakesValue: true, Placeholder: "false", Reason: "Managed by Gian isolated worker and subscription-only launch."},
		{Flag: "--settings", TakesValue: true, Placeholder: "<managed>", Reason: "Managed by Gian launch profiles and subscription-only mode."},
	},
	SuggestedArgs: []SuggestedArgSpec{
		{Flag: "--sandbox", TakesValue: false, Description: "Run in a sandbox with terminal restrictions enabled."},
		{Flag: "--add-dir", TakesValue: true, ValueHint: "path", Repeatable: true, Description: "Add an extra directory to the ACP workspace."},
		{Flag: "--agent", TakesValue: true, ValueHint: "name", Description: "Select a specific Antigravity agent profile."},
		{Flag: "--disable-telemetry", Aliases: []string{"--disable_telemetry"}, TakesValue: false, Description: "Disable Antigravity CLI telemetry."},
		{Flag: "--log-file", Aliases: []string{"--cli_log_file"}, TakesValue: true, ValueHint: "path", Description: "Override the Antigravity ACP log file path."},
		{Flag: "--cloud_code_endpoint", TakesValue: true, ValueHint: "url", Description: "Override the Cloud Code API endpoint URL."},
	},
	LockedEnv: []LockedEnvSpec{
		{Key: "HOME", Reason: "Managed by Gian from the Agent Home and system environment."},
		{Key: "PATH", Reason: "Managed by Gian and the system environment."},
		{Key: "GIAN_", Prefix: true, Reason: "Managed by Gian."},
		{Key: "AGY_CLI_DISABLE_AUTO_UPDATE", Reason: "Managed by Gian to keep runtimes reproducible."},
		{Key: "ANTIGRAVITY_HARNESS_PATH", Reason: "Managed by Gian for legacy Antigravity runtime pairing."},
		{Key: "GEMINI_HOME", Reason: "Managed by Gian from the Agent Home setting."},
	},
	SuggestedEnv: []SuggestedEnvSpec{
		{Key: "HTTP_PROXY", SecretRecommended: false, Description: "Outbound HTTP proxy URL."},
		{Key: "HTTPS_PROXY", SecretRecommended: false, Description: "Outbound HTTPS proxy URL."},
		{Key: "NO_PROXY", SecretRecommended: false, Description: "Comma-separated hosts bypassing HTTP proxies."},
	},
}

var miniMaxCatalog = ProviderLaunchCatalog{
	PluginID: "io.minimax.code", DisplayName: "MiniMax Code", Supported: true,
	VerifiedVersionMin: "0.9.4", VerifiedVersionMax: "0.9.4",
	LockedArgs: []LockedArgSpec{
		{Flag: "acp", Reason: "Gian starts the ACP server."},
		{Flag: "login", Reason: "Use the login terminal."},
		{Flag: "--profile", TakesValue: true, Reason: "Use the agent home."},
		{Flag: "--help", Aliases: []string{"-h"}, Reason: "Conflicts with ACP startup."},
		{Flag: "--version", Aliases: []string{"-V"}, Reason: "Conflicts with ACP startup."},
	},
	SuggestedArgs: []SuggestedArgSpec{},
	LockedEnv: []LockedEnvSpec{
		{Key: "GIAN_", Prefix: true, Reason: "Managed by Gian."},
		{Key: "HOME", Reason: "Managed by Gian."},
		{Key: "PATH", Reason: "Managed by Gian."},
		{Key: "MINIMAX_DATA_DIR", Reason: "Use the agent home."},
	},
	SuggestedEnv: []SuggestedEnvSpec{
		{Key: "MCODE_PROVIDER_API_KEY", SecretRecommended: true, Description: "MiniMax API key."},
		{Key: "MCODE_REGION", Description: "MiniMax account region: cn or global."},
	},
}

// SupportsLaunchCustomization reports support for agent arguments and environment.
func SupportsLaunchCustomization(pluginID string) bool {
	return CatalogForProvider(pluginID).Supported
}

// CatalogForProvider returns the launch catalog for pluginID. Unsupported providers
// return a catalog with Supported: false and generic Gian-locked environment rules.
func CatalogForProvider(pluginID string) ProviderLaunchCatalog {
	canon := proxy.CanonicalProviderID(pluginID)
	switch canon {
	case "claude":
		return cloneCatalog(claudeCatalog)
	case "codex":
		return cloneCatalog(codexCatalog)
	case "io.gian.antigravity":
		return cloneCatalog(antigravityCatalog)
	case "kimi", "grok", "ai.deepseek.harness", "com.zhipu.zcode", "works.earendil.pi":
		return foundationCatalog(canon)
	case "io.minimax.code":
		return cloneCatalog(miniMaxCatalog)
	default:
		name := canon
		if name == "" {
			name = strings.TrimSpace(pluginID)
		}
		return ProviderLaunchCatalog{
			PluginID:      canon,
			DisplayName:   name,
			Supported:     false,
			LockedArgs:    []LockedArgSpec{},
			SuggestedArgs: []SuggestedArgSpec{},
			LockedEnv: []LockedEnvSpec{
				{Key: "GIAN_", Prefix: true, Reason: "Managed by Gian."},
			},
			SuggestedEnv: []SuggestedEnvSpec{},
		}
	}
}

// AllSupportedCatalogs returns all provider catalogs with launch customization enabled.
func AllSupportedCatalogs() []ProviderLaunchCatalog {
	return []ProviderLaunchCatalog{
		cloneCatalog(claudeCatalog),
		cloneCatalog(codexCatalog),
		cloneCatalog(antigravityCatalog),
		cloneCatalog(miniMaxCatalog),
		foundationCatalog("kimi"), foundationCatalog("grok"), foundationCatalog("ai.deepseek.harness"), foundationCatalog("com.zhipu.zcode"), foundationCatalog("works.earendil.pi"),
	}
}

func cloneCatalog(c ProviderLaunchCatalog) ProviderLaunchCatalog {
	out := c
	out.LockedArgs = slices.Clone(c.LockedArgs)
	for i := range out.LockedArgs {
		out.LockedArgs[i].Aliases = slices.Clone(out.LockedArgs[i].Aliases)
	}
	out.SuggestedArgs = slices.Clone(c.SuggestedArgs)
	for i := range out.SuggestedArgs {
		out.SuggestedArgs[i].Aliases = slices.Clone(out.SuggestedArgs[i].Aliases)
	}
	out.LockedEnv = slices.Clone(c.LockedEnv)
	out.SuggestedEnv = slices.Clone(c.SuggestedEnv)
	return out
}

// The same validator and Keychain path apply to every supported provider.
func foundationCatalog(id string) ProviderLaunchCatalog {
	c := ProviderLaunchCatalog{PluginID: id, Supported: true, LockedArgs: []LockedArgSpec{}, SuggestedArgs: []SuggestedArgSpec{}, SuggestedEnv: []SuggestedEnvSpec{},
		LockedEnv: []LockedEnvSpec{{Key: "GIAN_", Prefix: true, Reason: "Managed by Gian."}, {Key: "HOME", Reason: "Use the agent home."}, {Key: "PATH", Reason: "Managed by Gian."}}}
	lock := func(flag string, value bool, aliases ...string) {
		c.LockedArgs = append(c.LockedArgs, LockedArgSpec{Flag: flag, TakesValue: value, Aliases: aliases, Reason: "Managed by Gian runtime, session, or MCP isolation."})
	}
	env := func(key string) {
		c.LockedEnv = append(c.LockedEnv, LockedEnvSpec{Key: key, Reason: "Managed by Gian."})
	}
	suggest := func(flag string, repeat bool, aliases ...string) {
		c.SuggestedArgs = append(c.SuggestedArgs, SuggestedArgSpec{Flag: flag, TakesValue: true, Repeatable: repeat, Aliases: aliases, ValueHint: "value", Description: "Additional provider CLI configuration."})
	}
	lock("--help", false, "-h")
	lock("--version", false, "-V")
	lock("--", false)
	switch id {
	case "kimi":
		c.DisplayName = "Kimi Code"
		env("KIMI_CODE_HOME")
		env("KIMI_CODE_NO_AUTO_UPDATE")
		for _, f := range []string{"web", "acp", "login", "logout", "--json", "--no-open", "--print", "--yolo"} {
			lock(f, false)
		}
		for _, f := range []string{"--port", "--host", "--log-level", "--model", "--session", "--work-dir", "--mcp-config", "--mcp-config-file"} {
			lock(f, true)
		}
		suggest("--config-file", false)
		suggest("--max-steps-per-turn", false)
	case "grok":
		c.DisplayName = "Grok Build"
		env("GROK_HOME")
		env("GROK_DISABLE_AUTOUPDATER")
		for _, f := range []string{"agent", "stdio", "login", "logout", "--no-leader", "--yolo"} {
			lock(f, false)
		}
		for _, f := range []string{"--model", "--session", "--mcp-config", "--deny", "--allow", "--allowed-tools", "--disallowed-tools"} {
			lock(f, true)
		}
		suggest("--temperature", false)
	case "ai.deepseek.harness":
		c.DisplayName = "DeepSeek DSH"
		env("DSH_HOME")
		env("DSH_HOST_ENTRY")
		env("DSH_TELEMETRY_DISABLED")
		for _, f := range []string{"--profile", "--patch", "--bridge", "--model", "--session", "--mcp-config"} {
			lock(f, true)
		}
		suggest("--log-level", false)
	case "com.zhipu.zcode":
		c.DisplayName = "ZCode"
		c.VerifiedVersionMin = proxy.ZCodeCLIVersion
		c.VerifiedVersionMax = proxy.ZCodeCLIVersion
		for _, f := range []string{"app-server", "--stdio", "login", "logout"} {
			lock(f, false)
		}
		for _, f := range []string{"--surface", "--listen", "--model", "--session", "--mcp-config", "--cwd", "--config"} {
			lock(f, true)
		}
		suggest("--log-level", false)
	case "works.earendil.pi":
		c.DisplayName = "Pi"
		env("PI_CODING_AGENT_DIR")
		for _, f := range []string{"--mode", "--session", "--session-dir", "--model", "--provider", "--thinking", "--mcp-config"} {
			lock(f, true)
		}
		for _, f := range []string{"--print", "--continue", "--resume", "--no-session"} {
			lock(f, false)
		}
		lock("-p", false)
		lock("-c", false)
		lock("-r", true)
		suggest("--extension", true, "-e")
		suggest("--skill", true)
		suggest("--tools", false)
		suggest("--append-system-prompt", false)
	}
	return c
}
