/**
 * Launch routes for `&agents=seed` (0.8.2 WS-4c): the Agent launch editor's
 * BE-1 endpoints, answered the way the Gian Host builds them
 * (packages/host-go/internal/agentlaunch @ 45cd3f12), so the
 * harness can shoot the Launch tab states of the Agents mockup
 * (docs/releases/0.8.2/design/mockups/agents.html, V1–V15).
 *
 * - GET  /api/agents/{id}/launch           saved launch + catalog + runtimeInstalledAt
 * - GET  /api/proxies/{pluginId}/launch-catalog
 * - POST /api/agents/{id}/launch-preview   masked LaunchSpec
 * - POST /api/agents/{id}/probe            `--version` result
 * - PUT  /api/agents/{id}/launch           saves in memory, redacted; honors
 *                                          `restartSessions` (flat or `{ launch }`)
 *
 * WS-4c follow-up (Host 45cd3f12): a secret row may be `unset` ("Not set"):
 * it comes back with `hasValue: false`, stays out of `secretEnvKeys` and out
 * of the preview until a value is saved. HOME and PATH are locked for both
 * providers. A managed runtime reports when Gian installed it; a custom one
 * reports null. `notSet` seeds Claude Code's `MY_API_TOKEN` without a value.
 *
 * Seeded launches follow the mockup: Claude Code passes
 * `--append-system-prompt "Answer briefly." --max-turns 40` with a stored
 * secret `MY_API_TOKEN` and `LOG_LEVEL=info`; Codex (work) passes
 * `--config profile=work` with the same secret. Secrets never have a value
 * here: the Host keeps them in the Keychain and only reports `hasValue`.
 * Paths are fictional; nothing is read from a real machine.
 */
import type {
  AgentLaunchConfig,
  AgentLaunchEnvPreviewEntry,
  AgentLaunchManagedArgToken,
  AgentLaunchPreview,
  AgentLaunchValidationIssue,
  AgentProbeResult,
  ProviderLaunchCatalog,
  UserAgentStatus,
} from '@gian/shared';

const MASK = '••••';
const NEVER = new Promise<Response>(() => undefined);

type Lock = ProviderLaunchCatalog['lockedArgs'][number];
const lock = (flag: string, reason: string, extra: Partial<Lock> = {}): Lock => ({ flag, takesValue: false, reason, ...extra });
const valued = (flag: string, placeholder: string, reason: string, extra: Partial<Lock> = {}): Lock => ({ flag, takesValue: true, placeholder, reason, ...extra });
const DEFAULTS = 'Configured from Agent Defaults and per-session mode.';

const CATALOGS: Record<string, ProviderLaunchCatalog> = {
  claude: {
    pluginId: 'claude', displayName: 'Claude Code', supported: true, verifiedVersionMin: '2.0.0', verifiedVersionMax: '2.99.99',
    lockedArgs: [
      lock('-p', 'Gian runs Claude Code in streaming print mode.', { aliases: ['--print'] }),
      valued('--input-format', 'stream-json', 'Gian communicates over stream-json stdin.'),
      valued('--output-format', 'stream-json', 'Gian parses stream-json stdout events.'),
      lock('--verbose', 'Required by Claude Code for stream-json output.'),
      lock('--include-partial-messages', 'Required by Gian for live token streaming.'),
      lock('--replay-user-messages', 'Required by Gian for turn synchronization.'),
      lock('--strict-mcp-config', 'Gian isolates MCP servers per session.'),
      valued('--mcp-config', '<session file>', 'Gian writes and injects the session MCP configuration.'),
      valued('--permission-mode', '<from Defaults>', DEFAULTS),
      valued('--permission-prompt-tool', 'stdio', 'Gian handles interactive approvals over stdio.'),
      lock('--dangerously-skip-permissions', 'Controlled by Gian session permission mode.'),
      valued('--effort', '<from Defaults>', 'Configured from Agent Defaults and per-session effort.'),
      valued('--model', '<from Defaults>', 'Configured from Agent Defaults and per-session model.'),
      valued('--session-id', '<per session>', 'Assigned uniquely per Gian session.'),
      valued('--resume', '<per session>', 'Managed by Gian when resuming a session.', { aliases: ['-r'] }),
      lock('--continue', 'Conflicts with Gian session tracking.', { aliases: ['-c'] }),
      valued('--name', '<per session>', 'Set from the Gian session title.'),
      valued('--add-dir', '<workspace roots>', 'Managed by Gian workspace roots.'),
    ],
    suggestedArgs: [
      { flag: '--append-system-prompt', takesValue: true, valueHint: 'text', description: 'Append extra instructions to Claude’s default system prompt.' },
      { flag: '--max-turns', takesValue: true, valueHint: 'count', description: 'Limit the maximum number of agentic turns per invocation.' },
      { flag: '--fallback-model', takesValue: true, valueHint: 'model', description: 'Fallback model used when the primary model is overloaded.' },
      { flag: '--debug', takesValue: false, description: 'Enable verbose Claude CLI diagnostic logging.' },
    ],
    lockedEnv: [
      { key: 'HOME', reason: 'Managed by Gian from the Agent Home and system environment.' },
      { key: 'PATH', reason: 'Managed by Gian and the system environment.' },
      { key: 'GIAN_', prefix: true, reason: 'Managed by Gian.' },
      { key: 'CLAUDE_CONFIG_DIR', reason: 'Managed by Gian from the Agent Home setting.' },
      { key: 'DISABLE_AUTOUPDATER', reason: 'Managed by Gian to keep runtimes reproducible.' },
      { key: 'DISABLE_UPDATES', reason: 'Managed by Gian to keep runtimes reproducible.' },
    ],
    suggestedEnv: [
      { key: 'ANTHROPIC_API_KEY', secretRecommended: true, description: 'API key for direct API billing.' },
      { key: 'LOG_LEVEL', secretRecommended: false, description: 'Diagnostic log verbosity.' },
    ],
  },
  'io.minimax.code': {
    pluginId: 'io.minimax.code', displayName: 'MiniMax Code', supported: true, verifiedVersionMin: '0.9.3', verifiedVersionMax: '0.9.3',
    lockedArgs: [
      lock('acp', 'Gian starts the ACP server.'), lock('login', 'Use the login terminal.'), lock('--profile', 'Use the agent home.', { takesValue: true }),
      lock('--help', 'Conflicts with ACP startup.', { aliases: ['-h'] }), lock('--version', 'Conflicts with ACP startup.', { aliases: ['-V'] }),
    ],
    suggestedArgs: [],
    lockedEnv: [
      { key: 'GIAN_', prefix: true, reason: 'Managed by Gian.' }, { key: 'HOME', reason: 'Managed by Gian.' },
      { key: 'PATH', reason: 'Managed by Gian.' }, { key: 'MINIMAX_DATA_DIR', reason: 'Use the agent home.' },
    ],
    suggestedEnv: [
      { key: 'MCODE_PROVIDER_API_KEY', secretRecommended: true, description: 'MiniMax API key.' },
      { key: 'MCODE_REGION', secretRecommended: false, description: 'MiniMax account region: cn or global.' },
    ],
  },
  codex: {
    pluginId: 'codex', displayName: 'Codex', supported: true, verifiedVersionMin: '0.40.0', verifiedVersionMax: '0.999.99',
    lockedArgs: [
      lock('app-server', 'Gian connects to Codex through its app-server protocol.'),
      lock('exec', 'Gian manages Codex subcommands directly.'),
      valued('--listen', 'stdio://', 'Gian communicates with Codex app-server over stdio.'),
      lock('--json', 'Managed by Gian’s Codex transport.'),
      valued('--sandbox', '<from Defaults>', DEFAULTS, { aliases: ['-s'] }),
      valued('--model', '<from Defaults>', 'Configured from Agent Defaults and per-session model.', { aliases: ['-m'] }),
      valued('--cd', '<per session>', 'Set from the active workspace or worktree.', { aliases: ['-C'] }),
      valued('--ask-for-approval', '<from Defaults>', 'Configured from Gian approval mode.', { aliases: ['-a'] }),
      lock('--dangerously-bypass-approvals-and-sandbox', 'Controlled by Gian full-access mode.'),
      valued('-c', 'check_for_update_on_startup=false', 'Gian disables startup self-updates for reproducible runs.', { aliases: ['--config'], valueMatch: 'check_for_update_on_startup=' }),
    ],
    suggestedArgs: [
      { flag: '--config', aliases: ['-c'], takesValue: true, valueHint: 'key=value', repeatable: true, description: 'Override a Codex config.toml setting (e.g. profile=work).' },
      { flag: '--profile', aliases: ['-p'], takesValue: true, valueHint: 'name', description: 'Select a named configuration profile from config.toml.' },
      { flag: '--search', takesValue: false, description: 'Enable live web search tool support.' },
    ],
    lockedEnv: [
      { key: 'HOME', reason: 'Managed by Gian from the Agent Home and system environment.' },
      { key: 'PATH', reason: 'Managed by Gian and the system environment.' },
      { key: 'GIAN_', prefix: true, reason: 'Managed by Gian.' },
      { key: 'CODEX_HOME', reason: 'Managed by Gian from the Agent Home setting.' },
    ],
    suggestedEnv: [
      { key: 'OPENAI_API_KEY', secretRecommended: true, description: 'API key for direct API billing.' },
      { key: 'RUST_LOG', secretRecommended: false, description: 'Codex CLI diagnostic log filter.' },
    ],
  },
};

function catalogFor(pluginId: string): ProviderLaunchCatalog {
  return CATALOGS[pluginId] ?? {
    pluginId, displayName: pluginId, supported: false, lockedArgs: [], suggestedArgs: [],
    lockedEnv: [{ key: 'GIAN_', prefix: true, reason: 'Managed by Gian.' }], suggestedEnv: [],
  };
}

interface EnvWrite { key: string; secret: boolean; value?: string; unset?: boolean }
interface LaunchWrite { customArgs?: string[]; env?: EnvWrite[] }

/** The saved launch as GET returns it. `stored`: secrets that keep a Keychain value. */
function config(customArgs: string[], env: EnvWrite[], supported = true): AgentLaunchConfig {
  const sorted = [...env].sort((a, b) => a.key.localeCompare(b.key));
  const stored = sorted.filter(entry => entry.secret && !entry.unset);
  return {
    supported,
    customArgs,
    env: sorted.map(entry => (entry.secret ? { key: entry.key, secret: true, hasValue: !entry.unset } : { key: entry.key, value: entry.value ?? '', secret: false })),
    customEnv: Object.fromEntries(sorted.filter(entry => !entry.secret).map(entry => [entry.key, entry.value ?? ''])),
    secretEnvKeys: stored.map(entry => entry.key),
    ...(stored.length > 0 ? { secretBackend: 'keychain' } : {}),
  };
}

function seededLaunch(agent: UserAgentStatus, notSet: boolean): AgentLaunchConfig {
  if (agent.pluginId === 'claude') {
    return config(['--append-system-prompt', 'Answer briefly.', '--max-turns', '40'], [{ key: 'MY_API_TOKEN', secret: true, unset: notSet }, { key: 'LOG_LEVEL', secret: false, value: 'info' }]);
  }
  if (agent.pluginId === 'codex') return config(['--config', 'profile=work'], [{ key: 'MY_API_TOKEN', secret: true }]);
  if (agent.pluginId === 'io.minimax.code') return config([], [{ key: 'MCODE_PROVIDER_API_KEY', secret: true }, { key: 'MCODE_REGION', secret: false, value: 'global' }]);
  return config([], [], false);
}

/**
 * The Host's own validation for the refusals the harness shows. `stored`:
 * the secret keys that already have a value (a secret row without a value
 * and without `unset` is refused, as prepareLaunchMutation does).
 */
function validate(pluginId: string, write: LaunchWrite, stored: string[] = []): AgentLaunchValidationIssue[] {
  const catalog = catalogFor(pluginId);
  const errors: AgentLaunchValidationIssue[] = [];
  (write.customArgs ?? []).forEach((token, index) => {
    const name = token.split('=')[0]!;
    const found = catalog.lockedArgs.find(spec => !spec.valueMatch && (spec.flag === name || spec.aliases?.includes(name)));
    if (found) errors.push({ code: 'LOCKED_ARG', severity: 'error', field: 'customArgs', index, token, message: `${name} is set by Gian. Remove it.` });
  });
  for (const entry of write.env ?? []) {
    const found = catalog.lockedEnv.find(spec => (spec.prefix ? entry.key.startsWith(spec.key) : entry.key === spec.key));
    if (found) errors.push({ code: 'LOCKED_ENV', severity: 'error', field: 'env', key: entry.key, message: `${entry.key} is managed by Gian. Pick another name.` });
    else if (entry.secret && !entry.unset && !entry.value && !stored.includes(entry.key)) {
      errors.push({ code: 'INVALID_ENV_VALUE', severity: 'error', field: 'env', key: entry.key, message: `${entry.key} requires a value.` });
    }
  }
  return errors;
}

function runtimeBin(agent: UserAgentStatus, draft?: { kind?: string; path?: string }): string {
  if (draft?.kind === 'custom' && draft.path) return draft.path;
  if (agent.runtime?.kind === 'custom' && agent.runtime.path) return agent.runtime.path;
  return agent.cli.path ?? `~/.gian/runtimes/${agent.pluginId}/current/${agent.pluginId}`;
}

function managedArgs(agent: UserAgentStatus): AgentLaunchManagedArgToken[] {
  const tokens = (...list: string[]) => list.map(token => ({ token, ...(token.startsWith('<') ? { placeholder: true } : {}) }));
  if (agent.pluginId === 'claude') {
    return tokens(
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages',
      '--strict-mcp-config', '--mcp-config', '<session file>', '--permission-mode', agent.defaults.mode || 'default', '--permission-prompt-tool', 'stdio',
      '--effort', agent.defaults.thinking || 'high', '--session-id', '<session-id>', '--model', agent.defaults.model || 'opus',
    );
  }
  if (agent.pluginId === 'codex') return tokens('app-server', '--listen', 'stdio://');
  if (agent.pluginId === 'io.minimax.code') return tokens('acp');
  return [];
}

function managedEnv(agent: UserAgentStatus, bin: string): AgentLaunchEnvPreviewEntry[] {
  const env: Record<string, string> = agent.pluginId === 'claude'
    ? { CLAUDE_CONFIG_DIR: '~/.gian/agents/claude', DISABLE_AUTOUPDATER: '1', GIAN_RUNTIME_BIN: bin }
    : agent.pluginId === 'codex' ? { CODEX_HOME: agent.home?.path ?? '~/.gian/agents/codex', GIAN_RUNTIME_BIN: bin }
      : agent.pluginId === 'io.minimax.code' ? { MINIMAX_DATA_DIR: agent.home?.path ?? '', GIAN_RUNTIME_BIN: bin } : {};
  return [
    ...Object.keys(env).sort().map(key => ({ key, value: env[key]!, secret: false, source: 'gian' as const })),
    { key: 'GIAN_HOST_BINDING_KEY', value: MASK, secret: true, source: 'gian' as const },
  ];
}

export interface LaunchSeed {
  respond(url: string, init?: RequestInit): Promise<Response> | undefined;
}

/**
 * `agents()` is the Proxies seed's current list (running counts, `&agentstate`).
 * `&agentstate=v6` holds the probe open (Checking…).
 */
export function setUpLaunchSeed(agents: () => UserAgentStatus[], options: { holdProbe?: boolean; notSet?: boolean } = {}): LaunchSeed {
  const saved = new Map<string, AgentLaunchConfig>();
  // An Agent created in the harness (Duplicate) starts without a launch.
  const launchOf = (agent: UserAgentStatus) => saved.get(agent.id) ?? (agent.id.endsWith('-copy') ? config([], []) : seededLaunch(agent, options.notSet === true));
  const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  function preview(agent: UserAgentStatus, body: { launch?: LaunchWrite; runtime?: { kind?: string; path?: string } }): AgentLaunchPreview {
    const current = launchOf(agent);
    const customArgs = body.launch?.customArgs ?? current.customArgs;
    const env: EnvWrite[] = body.launch?.env ?? current.env.map(entry => ({ key: entry.key, secret: entry.secret, value: entry.value, unset: entry.secret && entry.hasValue === false }));
    const bin = runtimeBin(agent, body.runtime);
    const managed = managedArgs(agent);
    const managedTokens = managed.map(entry => entry.token);
    // Claude Code: Gian's flags first. Codex: the user's `-c` overrides go before `app-server`.
    const effective = agent.pluginId === 'codex' ? [...customArgs, ...managedTokens] : [...managedTokens, ...customArgs];
    // A Not set secret is left out, as from the spawn env.
    const userEnv = env.filter(entry => !entry.unset).sort((a, b) => a.key.localeCompare(b.key))
      .map(entry => ({ key: entry.key, value: entry.secret ? MASK : entry.value ?? '', secret: entry.secret, source: 'user' as const }));
    const errors = validate(agent.pluginId, { customArgs, env }, current.secretEnvKeys);
    return {
      supported: catalogFor(agent.pluginId).supported, valid: errors.length === 0, command: bin, managedArgs: managed, customArgs,
      argv: [bin, ...effective],
      displayCommand: [...userEnv.map(entry => `${entry.key}=${entry.secret ? MASK : entry.value}`), bin, ...effective].join(' '),
      managedEnv: managedEnv(agent, bin), userEnv,
      validation: { valid: errors.length === 0, errors, warnings: [] },
      runningSessionCount: agent.runningSessionCount ?? 0, runningSessionIds: [],
    };
  }

  function probe(agent: UserAgentStatus, body: { runtime?: { kind?: string; path?: string } }): AgentProbeResult {
    const path = runtimeBin(agent, body.runtime);
    const base = { pluginId: agent.pluginId, runtimeKind: body.runtime?.kind ?? agent.runtime?.kind ?? 'managed', validation: { valid: true, errors: [], warnings: [] }, runningSessionCount: agent.runningSessionCount ?? 0, runningSessionIds: [] };
    if (/missing|wraper/.test(path)) {
      return { ...base, ok: false, binary: { ok: false, code: 'NOT_FOUND', path, verification: 'unknown', message: 'Nothing at this path.' } };
    }
    // A Codex wrapper and a newer Claude Code report a version Gian hasn't verified (V2).
    const version = agent.pluginId === 'codex' ? '0.53.0' : body.runtime?.kind === 'custom' ? '2.2.0' : agent.cli.version ?? '2.1.40';
    const verification = agent.cli.verifiedVersions?.includes(version) ? 'verified' : 'unverified';
    return { ...base, ok: true, binary: { ok: true, code: 'OK', path, version, verification, message: '' } };
  }

  return {
    respond(url, init) {
      const method = init?.method ?? 'GET';
      const path = url.split('?')[0]!;
      const catalog = /^\/api\/proxies\/([^/]+)\/launch-catalog$/.exec(path);
      if (method === 'GET' && catalog) return json(catalogFor(decodeURIComponent(catalog[1]!)));
      const route = /^\/api\/agents\/([^/]+)\/(launch|launch-preview|probe)$/.exec(path);
      if (!route) return undefined;
      const agent = agents().find(candidate => candidate.id === decodeURIComponent(route[1]!));
      if (!agent) return json({ error: 'agent not found' }, 404);
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (route[2] === 'launch' && method === 'GET') {
        const custom = agent.runtime?.kind === 'custom';
        return json({
          agentId: agent.id, pluginId: agent.pluginId, launch: launchOf(agent), catalog: catalogFor(agent.pluginId),
          runningSessionCount: agent.runningSessionCount ?? 0,
          runtimeInstalledAt: custom ? null : '2026-12-12T09:30:00Z',
        });
      }
      if (route[2] === 'launch' && method === 'PUT') {
        // The patch is `launch` or the flat body; restartSessions is read on its own.
        const write = (body.launch ?? body) as LaunchWrite;
        const restart = body.restartSessions !== false;
        const current = launchOf(agent);
        const errors = validate(agent.pluginId, write, current.secretEnvKeys);
        if (errors.length > 0) return json({ error: errors[0]!.message, validation: { valid: false, errors, warnings: [] } }, 400);
        const next = config(write.customArgs ?? current.customArgs, write.env ?? current.env.map(entry => ({ key: entry.key, secret: entry.secret, value: entry.value, unset: entry.secret && entry.hasValue === false })));
        saved.set(agent.id, next);
        const updated = { ...agent, launch: next };
        return json({ ...updated, agent: updated, stoppedSessions: restart ? agent.runningSessionCount ?? 0 : 0, stoppedSessionIds: [] });
      }
      if (route[2] === 'launch-preview' && method === 'POST') return json(preview(agent, body as never));
      if (route[2] === 'probe' && method === 'POST') return options.holdProbe ? NEVER : json(probe(agent, body as never));
      return undefined;
    },
  };
}
