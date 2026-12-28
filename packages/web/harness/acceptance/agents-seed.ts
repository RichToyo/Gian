/**
 * `&agents=seed` (0.8.2 WS-0): fictional Agents for the harness, so the
 * Agents page, its detail panel, the Add dialog and the integration detail can
 * be shot without wrapping fetch from the outside. The data follows the
 * 0.8.2 Agents mockup (docs/releases/0.8.2/design/mockups/agents.html):
 * Claude Code on the managed runtime (ready), Codex (work) on a custom runtime
 * that is missing, and Antigravity on the user's own CLI, switched off.
 *
 * `&agents=seed` serves all three; `&agents=empty` serves none but still
 * answers the catalog, quota and Proxy routes (the empty state). The legacy
 * Agent customizations view (Connectors link) gets a small inventory.
 * Paths are fictional. Nothing here is read from a real machine.
 */
import type { OfficialQuotaSnapshot, ProxyCatalogItem, ProxyCatalogList, UserAgentStatus } from '@gian/shared';
import type { CustomizationInventoryResult, CustomizationItem, CustomizationKind } from '../../src/api.js';
import { everyReset } from './menubar-seed.js';

type AgentCli = UserAgentStatus['cli'];

const VERIFIED = ['2.1.40'];
const NO_DEFAULTS = { model: '', thinking: '', mode: '', options: {} };
const plugin: UserAgentStatus['plugin'] = {
  state: 'ready', path: '/Applications/Gian.app/Contents/Resources/proxies/proxy', version: '0.8.1', source: 'github-release', defaults: NO_DEFAULTS,
};
const cli = (state: AgentCli['state'], path: string | null, version: string | null, source: AgentCli['source'], issue?: AgentCli['readinessIssue']): AgentCli => ({
  state, path, version, source, verifiedVersions: VERIFIED, ...(issue ? { readinessIssue: issue, error: issue.message } : {}),
});

export const seededAgents = (): UserAgentStatus[] => [
  {
    id: 'ag-claude', name: 'Claude Code', pluginId: 'claude', proxy: 'claude', enabled: true,
    home: { kind: 'managed', path: '~/.gian/agents/claude/.claude' }, runtime: { kind: 'managed' }, cliPath: null,
    defaults: { model: 'opus', thinking: 'high', mode: 'default', options: {} }, proxyName: 'Claude Code', ready: true,
    cli: cli('ready', '~/.gian/runtimes/claude/2.1.40/claude', '2.1.40', 'managed'), plugin, runtimeProfile: null, officialInstallUrl: 'https://example.invalid/claude',
  },
  {
    id: 'ag-codex', name: 'Codex (work)', pluginId: 'codex', proxy: 'codex', enabled: true,
    home: { kind: 'custom', path: '~/work/.codex' }, runtime: { kind: 'custom', path: '/opt/tools/codex-wrapper.sh' }, cliPath: null,
    defaults: NO_DEFAULTS, proxyName: 'Codex', ready: false,
    cli: cli('missing', null, null, 'override', { code: 'RUNTIME_NOT_FOUND', message: 'The custom Runtime was not found at that path.', repairable: true }),
    plugin, runtimeProfile: null, officialInstallUrl: 'https://example.invalid/codex',
  },
  {
    id: 'ag-antigravity', name: 'Antigravity', pluginId: 'antigravity', proxy: 'antigravity', enabled: false, home: null, runtime: null, cliPath: null,
    defaults: NO_DEFAULTS, proxyName: 'Antigravity', ready: true,
    cli: cli('ready', '/usr/local/bin/agy', '1.4.0', 'path'), plugin, runtimeProfile: null, officialInstallUrl: 'https://example.invalid/antigravity',
  },
] as unknown as UserAgentStatus[];

// The slim signed catalog (0.8.3) ships no guide documents or logo assets.
const NO_DOCUMENTS = { overview: '', setup: '', usage: '', troubleshooting: '' };
const item = (pluginId: string, displayName: string, tagline: string, runtime: ProxyCatalogItem['runtime'], installed: boolean): ProxyCatalogItem => ({
  pluginId, displayName, tagline, logo: { light: '', dark: '' }, documentation: NO_DOCUMENTS,
  compatibility: { state: 'compatible', hostVersions: ['0.8.1'], protocolRange: '^1', reason: null },
  installation: {
    state: installed ? 'installed' : 'not_installed', installedVersion: installed ? '0.8.1' : null, latestVersion: '0.8.1', updateAvailable: false,
    source: 'gian-official', installedReleasedAt: installed ? '2026-12-07T00:00:00.000Z' : null, latestReleasedAt: '2026-12-07T00:00:00.000Z', latestRuntimeVersion: '2.1.40',
  },
  runtime, availableActions: installed ? ['create_agent'] : ['install_proxy'],
});

export const seededCatalog = (): ProxyCatalogList => ({
  source: { id: 'official', sequence: 42, state: 'ready', error: null },
  items: [
    item('claude', 'Claude Code', 'Anthropic’s coding agent', { state: 'ready', displayName: 'Claude Code', path: '~/.gian/runtimes/claude/2.1.40/claude', version: '2.1.40' }, true),
    item('codex', 'Codex', 'OpenAI’s coding agent', { state: 'setup_required', displayName: 'Codex', path: null, version: null }, true),
    item('antigravity', 'Antigravity', 'Google’s coding agent', { state: 'ready', displayName: 'Antigravity', path: '/usr/local/bin/agy', version: '1.4.0' }, true),
    item('kimi', 'Kimi Code', 'Moonshot’s coding agent', { state: 'not_required', displayName: null }, false),
  ],
});

const CLAUDE_MODELS = [
  { id: 'opus', model: 'opus', displayName: 'Opus', description: 'Most capable', hidden: false, isDefault: true, defaultEffort: 'high', supportedEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'sonnet', model: 'sonnet', displayName: 'Sonnet', description: 'Fast and capable', hidden: false, isDefault: false, defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'] },
];

const OBSERVED = '2026-12-14T09:00:00.000Z';
const base = (kind: CustomizationKind, id: string, name: string, description: string) => ({
  id, kind, name, description, activation: 'enabled' as const, scope: { level: 'user' as const }, origin: { kind: 'user_file' as const, label: 'User' },
  discovery: { method: 'filesystem_scan' as const },
});
const CUSTOMIZATION_ITEMS: Record<CustomizationKind, CustomizationItem[]> = {
  skill: [
    { ...base('skill', 'release-notes', 'release-notes', 'Drafts release notes from merged pull requests.'), kind: 'skill', skill: { format: 'agent-skill', invocation: '/release-notes', userInvocable: true, modelInvocable: true } },
    { ...base('skill', 'triage', 'triage', 'Sorts new issues by area and severity.'), kind: 'skill', skill: { format: 'agent-skill', invocation: '/triage', userInvocable: true, modelInvocable: false } },
  ],
  mcp: [
    { ...base('mcp', 'team-chat', 'team-chat', 'Team chat bridge'), kind: 'mcp', mcp: { transport: 'stdio', targetSummary: 'team-chat-mcp', toolCount: 6 } },
  ],
  hook: [
    { ...base('hook', 'format-on-save', 'format-on-save', 'Formats edited files.'), kind: 'hook', hook: { nativeEvent: 'PostToolUse', matcher: 'Edit', handler: { nativeType: 'command', targetSummary: 'pnpm format' }, timeoutMs: 30000 } },
  ],
  rule: [
    { ...base('rule', 'agents-md', 'AGENTS.md', 'Project rules'), kind: 'rule', scope: { level: 'workspace' }, rule: { appliesTo: 'acme-web', lineCount: 42, truncated: false, status: 'effective' } },
  ],
};
const customizations = (agentId: string): CustomizationInventoryResult => ({
  agentId, workspaceId: null, fetchedAt: OBSERVED,
  kinds: Object.fromEntries((Object.keys(CUSTOMIZATION_ITEMS) as CustomizationKind[]).map(kind => [kind, {
    kind, status: 'ok', completeness: 'configured', observedAt: OBSERVED, items: CUSTOMIZATION_ITEMS[kind], truncated: false, diagnostics: [],
  }])),
});

const QUOTA_AT = Date.parse('2026-12-20T09:00:00.000Z');
/** No account, or with `&quota=1` (0.8.5) one for Claude Code with limits of every kind. */
const quota = (): OfficialQuotaSnapshot => ({ asOf: QUOTA_AT, accounts: new URLSearchParams(location.search).get('quota') === '1' ? [everyReset(QUOTA_AT)] : [] });

/**
 * Answers the Agent and Proxy routes for `&agents=seed|empty`; returns
 * `undefined` for every other URL so the harness's own handler runs.
 */
export function agentsSeedResponse(scene: string, url: string, init?: RequestInit): { body: unknown; status?: number } | undefined {
  const method = init?.method ?? 'GET';
  const agents = scene === 'empty' ? [] : seededAgents();
  const path = url.split('?')[0]!;
  if (method === 'GET' && path === '/api/agents') return { body: { agents } };
  if (method === 'GET' && path === '/api/agents/official-quota') return { body: quota() };
  if (method === 'GET' && path === '/api/proxies') return { body: { proxies: [], catalog: seededCatalog() } };
  const inventory = /^\/api\/agents\/([^/]+)\/customizations$/.exec(path);
  if (method === 'GET' && inventory) return { body: customizations(decodeURIComponent(inventory[1]!)) };
  const detail = /^\/api\/agents\/[^/]+\/customizations\/([a-z]+)\/items\/([^/]+)$/.exec(path);
  if (method === 'GET' && detail) {
    return { body: { kind: detail[1], id: decodeURIComponent(detail[2]!), status: 'ok', observedAt: OBSERVED, truncated: false, text: '# Sample\n\nFictional customization text (harness).' } };
  }
  const one = /^\/api\/agents\/([^/]+)$/.exec(path);
  if (method === 'GET' && one) {
    const found = agents.find(agent => agent.id === decodeURIComponent(one[1]!));
    return found ? { body: found } : { body: { error: { code: 'NOT_FOUND', message: 'Agent not found' } }, status: 404 };
  }
  const runtime = /^\/api\/proxies\/([^/]+)\/runtime$/.exec(path);
  if (method === 'GET' && runtime) return { body: { pluginId: decodeURIComponent(runtime[1]!), candidates: [], selected: null } };
  if (method === 'GET' && /^\/api\/proxies\/[^/]+\/draft-defaults$/.test(path)) return { body: { defaults: NO_DEFAULTS, models: [], modes: [] } };
  const capabilities = /^\/api\/proxy\/([^/]+)\/capabilities$/.exec(path);
  if (method === 'GET' && capabilities) return { body: { models: capabilities[1] === 'claude' ? CLAUDE_MODELS : [], modes: [], slashCommands: [], capabilities: {} } };
  return undefined;
}
