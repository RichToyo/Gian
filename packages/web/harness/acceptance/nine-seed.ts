/**
 * `&nine=in|out` (0.8.6): the nine official Agents, with a session of each of
 * the three newest. The records have the shape the Host gave with the real
 * connectors and a stand-in CLI. `in`: all are signed in; `out`: nobody is, to
 * the three newest, and they answer as the real CLIs do then
 * (fixtures/signed-out-answers.ts) until `window.nineSignsIn()`. In both an
 * Agent that reports no usage is "not checked", and a refresh of it answers
 * 501. Names, paths and models are made up.
 *
 * With `&first=failed` the session of Pi has had its first message, signed out,
 * and ZCode's has none yet. Signed out, one to that is refused, and so is a new
 * session with MiniMax Code.
 *
 * Log in for a chosen account starts; with `&login=older|refused|failed|broken|slow`
 * the Host is from before it, doesn't know the account, has no CLI, or takes
 * its time; with `broken` the connection is gone.
 */
import type { ConfigOption, OfficialQuotaAccount, Session, UserAgentStatus } from '@gian/shared';
import { REFUSED, SIGNED_OUT } from '../../test/fixtures/signed-out-answers.js';
import { sessionContractFixture } from '../../test/fixtures/ws-contract.js';
import { setUpLaunchSeed } from './launch-seed.js';

const HOME = '/Users/owner';
const MINIMAX = 'io.minimax.code';
const PI = 'works.earendil.pi';
const ZCODE = 'com.zhipu.zcode';
const NO_DEFAULTS = { model: '', thinking: '', mode: '', options: {} };

interface Kind { id: string; name: string; short: string | null; home: string; cli: string; tagline: string; quota: boolean }
const kind = (id: string, name: string, short: string | null, home: string, cli: string, tagline: string, quota: boolean): Kind => ({ id, name, short, home, cli, tagline, quota });
const KINDS: readonly Kind[] = [
  kind('io.gian.antigravity', 'Antigravity', 'antigravity', '.gemini', 'agy', 'Google Antigravity CLI integration', true),
  kind('claude', 'Claude Code', 'claude', '.claude', 'claude', 'Anthropic Claude Code CLI integration', true),
  kind('codex', 'Codex', 'codex', '.codex', 'codex', 'OpenAI Codex CLI integration', true),
  kind('ai.deepseek.harness', 'DeepSeek Harness', 'dsh', '.dsh', 'dsh', '', false),
  kind('grok', 'Grok Build', 'grok', '.grok', 'grok', '', true),
  kind('kimi', 'Kimi Code', 'kimi', '.kimi-code', 'kimi', '', true),
  kind(MINIMAX, 'MiniMax Code', null, '.minimax', 'mcode', '', false),
  kind(PI, 'Pi', 'pi', '.pi/agent', 'pi', '', false),
  kind(ZCODE, 'ZCode', 'zcode', '.zcode', 'zcode', '', false),
];

const agentOf = (one: Kind): UserAgentStatus => {
  const path = `${HOME}/.local/bin/${one.cli}`;
  return {
    id: `nine-${one.cli}`, name: one.name, pluginId: one.id, proxy: one.short, enabled: true, home: { kind: 'managed', path: `${HOME}/${one.home}` },
    runtime: { kind: 'managed' }, cliPath: path, defaults: NO_DEFAULTS, runningSessionCount: 0, proxyName: one.name, ready: true,
    cli: { state: 'ready', path, version: '1.0.0', source: 'path' },
    plugin: { state: 'ready', path: null, version: '0.8.2', source: 'github-release', defaults: NO_DEFAULTS },
    runtimeProfile: null, officialInstallUrl: 'https://example.invalid/agent',
  } as unknown as UserAgentStatus;
};

const select = (id: string, displayName: string, choices: Array<[string, string]>, defaultValue: string, extra: Partial<ConfigOption> = {}): ConfigOption => ({
  id, displayName, binding: 'turn', control: 'select', required: false, defaultValue, choices: choices.map(([value, name]) => ({ value, displayName: name })), ...extra,
} as ConfigOption);
const MODELS: Array<[string, string]> = [['sample-large', 'Sample Large'], ['sample-small', 'Sample Small']];
const LEVELS: Array<[string, string]> = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']];
const OPTIONS: Record<string, { configOptions: ConfigOption[]; specialCatalogs: Record<string, string> }> = {
  [ZCODE]: {
    configOptions: [
      select('provider', 'Provider', [['sample', 'Sample provider']], 'sample', { description: 'ZCode model provider for the next turn.' }),
      select('model', 'Model', MODELS, 'sample-large'),
      select('approval_mode', 'Approval mode', [['plan', 'Plan'], ['build', 'Build'], ['edit', 'Edit'], ['yolo', 'Yolo']], 'build'),
    ],
    specialCatalogs: { model: 'model', approvalMode: 'approval_mode' },
  },
  [MINIMAX]: {
    configOptions: [
      select('model', 'Model', MODELS, 'sample-large', { role: 'model' }),
      select('thinkingEffort', 'Thinking effort', LEVELS, 'medium', { role: 'effort' }),
      select('mode', 'Mode', [['default', 'Default'], ['plan', 'Plan']], 'default'),
      select('permissionMode', 'Permission mode', [['default', 'Default'], ['auto', 'Auto'], ['bypassPermissions', 'Bypass']], 'default', { role: 'approval_mode', modeKind: 'provider-native' }),
    ],
    specialCatalogs: { model: 'model', thinking: 'thinkingEffort', approvalMode: 'permissionMode' },
  },
  [PI]: {
    configOptions: [
      select('model', 'Model', [['sample/large', 'sample/large'], ['sample/small', 'sample/small']], 'sample/large'),
      select('thinking', 'Thinking', [['off', 'off'], ['low', 'low'], ['medium', 'medium'], ['high', 'high']], 'medium'),
    ],
    specialCatalogs: { model: 'model', thinking: 'thinking' },
  },
};

const quotaOf = (one: Kind, now: number): OfficialQuotaAccount => ({
  source: 'cli', accountKey: `${one.id}:nine-${one.cli}`, agentIds: [`nine-${one.cli}`], pluginId: one.id, label: one.name,
  ...(one.quota
    ? { eligibility: 'eligible', status: 'ready', fetchedAt: now - 180_000, freshness: 'fresh', windows: [{ id: 'weekly', label: 'Weekly', usedRatio: 0.31, resetAt: now + 400_000_000, windowDurationMinutes: 10_080 }] }
    : { eligibility: 'unverified', status: 'unverified', fetchedAt: null, freshness: 'none', windows: [] }),
  error: null, balances: [],
} as unknown as OfficialQuotaAccount);
export const nineQuota = (now: number): OfficialQuotaAccount[] => KINDS.map(one => quotaOf(one, now));

const NOBODY = { [MINIMAX]: SIGNED_OUT.minimax, [PI]: SIGNED_OUT.pi, [ZCODE]: SIGNED_OUT.zcode };
/** What one says with nobody signed in to it; undefined where somebody is. */
let nobody: (pluginId: string) => (typeof NOBODY)[string] | undefined = () => undefined;

/** Sessions as the Host sends them: without the name of their Agent, and without a mode of Gian's. */
const nineSessions = (scene: string): Session[] => [
  [ZCODE, 'Tidy up the release script'], [MINIMAX, 'Explain the cart tests'], [PI, 'Rename the config loader'],
].map(([executor, name]) => sessionContractFixture({
  id: `nine-session-${KINDS.find(one => one.id === executor)!.cli}`, name, workspace_id: 'acme', executor, proxy_plugin_id: executor, agent_id: `nine-${KINDS.find(one => one.id === executor)!.cli}`,
  agent_name: null, model: null, approval_mode: null, thinking_effort: null, executor_config: { schemaVersion: 1, values: {} }, status: 'done', updated_at: '2026-12-08T09:50:00.000Z', turn_config_options: (scene === 'out' ? NOBODY[executor!]!.list : OPTIONS[executor!]!).configOptions,
} as Parameters<typeof sessionContractFixture>[0]));

/** What the Host answers to a login for a chosen account. */
function startLogin(init: RequestInit | undefined): Response | Promise<Response> {
  const how = new URLSearchParams(window.location.search).get('login');
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (how === 'older') return new Response('404 page not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (how === 'refused') return json(400, { error: 'AGENT_LOGIN_VARIANT_INVALID', message: 'Unsupported login variant for this agent.' });
  if (how === 'failed') return json(409, { error: 'RUNTIME_NOT_INSTALLED', message: 'No CLI is installed for this agent.' });
  if (how === 'broken') return Promise.reject(new TypeError('Failed to fetch'));
  if (how === 'slow') return new Promise(() => {});
  return json(200, { term_id: (JSON.parse(String(init?.body)) as { term_id: string }).term_id, alive: true });
}

/** What the login has written into its terminal so far. */
export function nineTerminal(frame: { type?: string; term_id?: string }): unknown {
  if (frame.type !== 'term:replay-request') return null;
  // Strict mode mounts the terminal twice here and asks twice: the clear screen in front keeps the text once.
  const text = '\x1bcOpen this address to sign in:\r\n\r\n  https://example.invalid/device\r\n\r\nCode: SAMPLE-1234\r\n\r\nWaiting for the browser…';
  return { type: 'term:replay', term_id: frame.term_id, chunks: [btoa(String.fromCharCode(...new TextEncoder().encode(text)))], alive: true, code: null, signal: null };
}

/** What the Host answers to a frame of the app: the two refusals of `&nine=out`. */
export function nineRefusal(frame: { type?: string; request_id?: string; session_id?: string; executor?: string }): unknown[] {
  const refusal = frame.type === 'session:create' && frame.executor === MINIMAX && nobody(MINIMAX) ? REFUSED.minimax
    : frame.type === 'message:send' && frame.session_id === 'nine-session-zcode' && nobody(ZCODE) ? REFUSED.zcode : null;
  if (!refusal) return [];
  const of = { request_type: frame.type, request_id: frame.request_id, ...(frame.session_id && { session_id: frame.session_id }) };
  return [{ type: 'error', ...refusal, ...of }, { type: 'operation:result', ...of, ok: false, error: refusal }];
}
const firstFailed = () => [
  { session_id: 'nine-session-pi', turn: 1, call_id: 'u1', event: 'user_message', ts: Date.parse('2026-12-08T09:49:00.000Z'), data: { text: 'Rename the config loader, please.' } },
  { session_id: 'nine-session-pi', turn: 1, call_id: 'e1', event: 'session_error', ts: Date.parse('2026-12-08T09:49:02.000Z'), data: { message: REFUSED.pi } },
];

export function setUpNineSeed(scene: string | null, sessions: Session[]): { respond(url: string, init: RequestInit | undefined, bots: unknown[]): Response | Promise<Response> | undefined } | null {
  if (!scene) return null;
  sessions.unshift(...nineSessions(scene));
  if (scene === 'out') nobody = pluginId => NOBODY[pluginId];
  (window as unknown as { nineSignsIn?: () => void }).nineSignsIn = () => { nobody = () => undefined; };
  const agents = KINDS.map(agentOf);
  const launch = setUpLaunchSeed(() => agents, { holdProbe: false, notSet: false });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  return {
    respond(url, init, bots) {
      const method = init?.method ?? 'GET';
      const path = url.split('?')[0]!;
      const get = (pattern: RegExp) => (method === 'GET' ? pattern.exec(path)?.[1] : undefined);
      if (method === 'POST' && /^\/api\/agents\/[^/]+\/login-terminal$/.test(path)) return startLogin(init);
      const plugin = KINDS.find(one => one.id === decodeURIComponent(/^\/api\/prox(?:ies|y)\/([^/]+)\//.exec(path)?.[1] ?? ''));
      if (path === '/api/capabilities') return json({ version: '0.8.5', features: { agentLaunch: true, themeSkins: true, agentSwitch: true } });
      if (method === 'GET' && path === '/api/agents') return json({ agents });
      if (method === 'GET' && path === '/api/agents/official-quota') return json({ asOf: Date.now(), accounts: nineQuota(Date.now()) });
      if (/^\/api\/agents\/[^/]+\/official-quota\/refresh$/.test(path)) return json({ code: 'CAPABILITY_NOT_SUPPORTED', error: 'capability not supported: account.quota.read' }, 501);
      if (method === 'GET' && path === '/api/pa/bots') return json({ bots, agents, enabled: true });
      if (method === 'GET' && path === '/api/proxies') {
        const source = { id: 'gian-official', sequence: null, state: 'ready', error: null };
        return json({ proxies: [], plugins: [], source, catalog: { source, items: KINDS.map(one => ({
          pluginId: one.id, displayName: one.name, tagline: one.tagline, documentation: {}, capabilities: { launchArgs: true }, error: null, availableActions: ['select_runtime', 'create_agent'],
          compatibility: { state: 'compatible', hostVersions: ['0.8.5'], protocolRange: '>=2.2 <3.0', reason: null },
          installation: { state: 'installed', bundled: true, installedVersion: '0.8.2', latestVersion: '0.8.2', updateAvailable: false, source: 'gian-official', installedReleasedAt: null, latestReleasedAt: null, latestRuntimeVersion: null, operation: null, previousVersion: null },
          runtime: { state: 'ready', displayName: one.name, path: `${HOME}/.local/bin/${one.cli}`, version: null },
        })) } });
      }
      if (plugin && path.endsWith('/draft-defaults')) return json({ name: `${plugin.name} 2`, suggestedName: `${plugin.name} 2`, pluginId: plugin.id, home: { kind: 'default', path: `${HOME}/${plugin.home}` }, cliPath: `${HOME}/.local/bin/${plugin.cli}`, availableModels: [], defaultParameters: {} });
      if (plugin && path.endsWith('/runtime/probe')) return json({ displayName: plugin.name, path: `${HOME}/.local/bin/${plugin.cli}`, version: '1.0.0', ...nobody(plugin.id)?.check });
      if (plugin && method === 'GET' && path.endsWith('/runtime')) return json({ pluginId: plugin.id, candidates: [], selected: null });
      if (plugin && method === 'GET' && path.endsWith('/capabilities')) {
        const base = { actions: [], capabilities: {}, input: [{ type: 'text' }], slashCommands: [], protocolVersion: '2.3', specialCatalogs: {} };
        return json({ ...base, ...(nobody(plugin.id)?.list ?? { catalogRevision: `nine-${plugin.cli}`, ...(OPTIONS[plugin.id] ?? { configOptions: [] }) }) });
      }
      const begun = new URLSearchParams(window.location.search).get('first') === 'failed' && get(/^\/api\/sessions\/nine-session-(pi|zcode)\/events$/);
      if (begun) return json(begun === 'pi' ? firstFailed() : []);
      const impact = get(/^\/api\/agents\/([^/]+)\/impact$/);
      if (impact) return json({ agentId: impact, runningSessionCount: 0, runningSessionIds: [] });
      const one = agents.find(agent => agent.id === get(/^\/api\/agents\/([^/]+)$/));
      return one ? json(one) : launch.respond(url, init);
    },
  };
}
