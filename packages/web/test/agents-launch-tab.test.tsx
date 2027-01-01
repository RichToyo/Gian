import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLaunchConfig, AgentLaunchPreview, ProviderLaunchCatalog, UserAgentStatus } from '@gian/shared';
import { configureProxiesApi } from '../src/agents/proxy-adapter.js';
import { createFixtureProxiesApi } from '../harness/fixtures/proxy-fixtures.js';
import { invalidateAgentCache } from '../src/api.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { AgentsView } from '../src/views/AgentsView.js';
import { renderWithOperations } from './operation-test-utils.js';

vi.mock('../src/bots/bots-store.js', async () => {
  const actual = await vi.importActual<typeof import('../src/bots/bots-store.js')>('../src/bots/bots-store.js');
  return { ...actual, refreshBots: vi.fn(async () => undefined) };
});

// v0.8.2 WS-4c: the Launch tab's editor (agents-page.md §4–7) against a fake
// Host that answers the BE-1 routes. Every secret here is an obvious fake.

const SECRET = 'EXAMPLE-0000-SECRET-VALUE';
const LEAKED = 'EXAMPLE-0000';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const CATALOG: ProviderLaunchCatalog = {
  pluginId: 'claude',
  displayName: 'Claude Code',
  supported: true,
  lockedArgs: [
    { flag: '-p', aliases: ['--print'], takesValue: false, reason: 'Gian runs Claude Code in streaming print mode.' },
    { flag: '--output-format', takesValue: true, placeholder: 'stream-json', reason: 'Gian parses stream-json stdout events.' },
    { flag: '--permission-mode', takesValue: true, placeholder: '<from Defaults>', reason: 'Configured from Agent Defaults and per-session mode.' },
  ],
  suggestedArgs: [
    { flag: '--append-system-prompt', takesValue: true, description: 'Append instructions.' },
    { flag: '--max-turns', takesValue: true, description: 'Limit turns.' },
    { flag: '--debug', takesValue: false, description: 'Verbose logging.' },
  ],
  lockedEnv: [
    { key: 'GIAN_', prefix: true, reason: 'Managed by Gian.' },
    { key: 'CLAUDE_CONFIG_DIR', reason: 'Managed by Gian from the Agent Home setting.' },
  ],
  suggestedEnv: [],
};

const SAVED_LAUNCH: AgentLaunchConfig = {
  supported: true,
  customArgs: ['--append-system-prompt', 'Answer briefly.', '--max-turns', '40'],
  env: [{ key: 'LOG_LEVEL', value: 'info', secret: false }, { key: 'MY_API_TOKEN', secret: true, hasValue: true }],
  customEnv: { LOG_LEVEL: 'info' },
  secretEnvKeys: ['MY_API_TOKEN'],
};

function agent(overrides: Partial<UserAgentStatus> = {}): UserAgentStatus {
  return {
    id: 'ag-claude', name: 'Claude Code', pluginId: 'claude', proxy: 'claude', proxyName: 'Claude Code', ready: true, enabled: true, cliPath: null,
    home: { kind: 'managed', path: '/home/sample/.gian/homes/claude' }, runtime: { kind: 'managed' }, runningSessionCount: 1,
    defaults: { model: 'opus', thinking: 'high', mode: 'default', options: {} },
    cli: { state: 'ready', path: '/home/sample/.gian/runtimes/claude/2.1.40/claude', version: '2.1.40', verifiedVersions: ['2.1.40'], source: 'managed' },
    plugin: { state: 'ready', version: '0.8.0', path: null, source: 'github-release', defaults: { model: '', thinking: '', mode: '', options: {} } },
    runtimeProfile: null, officialInstallUrl: '', launch: SAVED_LAUNCH,
    ...overrides,
  } as UserAgentStatus;
}

type EnvWrite = { key: string; secret: boolean; value?: string; unset?: boolean };
interface Host {
  agents: UserAgentStatus[];
  agentLaunch: boolean;
  /** null plays a Host that reports no launch catalog (an older Host). */
  catalog: ProviderLaunchCatalog | null;
  impact: number;
  /** A 400 the next PUT answers with. */
  refuse?: { errors: unknown[] };
  /** The preview sends this value for a secret (a Host bug the UI must mask). */
  leakSecretInPreview?: boolean;
  puts: Array<{ id: string; body: { customArgs: string[]; env: EnvWrite[]; restartSessions?: boolean } }>;
  previews: string[];
  creates: unknown[];
  requests: string[];
  /** GET /launch's runtimeInstalledAt (Host 45cd3f12); null for a custom runtime. */
  installedAt?: string | null;
  /** A preview of these arguments answers after this. */
  previewing?: (args: string[]) => Promise<void> | undefined;
  /** A probe answers after this. */
  probing?: Promise<void>;
}

/**
 * The redacted launch the Host would return after a write (Host 45cd3f12):
 * an `unset` secret stays as a row with `hasValue: false` and is left out of
 * secretEnvKeys until a value is saved.
 */
function redact(write: { customArgs: string[]; env: EnvWrite[] }): AgentLaunchConfig {
  const env = [...write.env].sort((a, b) => a.key.localeCompare(b.key));
  return {
    supported: true,
    customArgs: write.customArgs,
    env: env.map(entry => (entry.secret ? { key: entry.key, secret: true, hasValue: !entry.unset } : { key: entry.key, value: entry.value ?? '', secret: false })),
    customEnv: Object.fromEntries(env.filter(entry => !entry.secret).map(entry => [entry.key, entry.value ?? ''])),
    secretEnvKeys: env.filter(entry => entry.secret && !entry.unset).map(entry => entry.key),
  };
}

function preview(host: Host, body: { launch?: { customArgs: string[]; env: EnvWrite[] } }): AgentLaunchPreview {
  const launch = body.launch ?? { customArgs: [], env: [] };
  const managed = ['-p', '--output-format', 'stream-json', '--permission-mode', 'default', '--session-id', '<session-id>'];
  return {
    supported: true, valid: true,
    command: '/home/sample/.gian/runtimes/claude/2.1.40/claude',
    managedArgs: managed.map(token => ({ token, ...(token.startsWith('<') ? { placeholder: true } : {}) })),
    customArgs: launch.customArgs,
    argv: ['/home/sample/.gian/runtimes/claude/2.1.40/claude', ...managed, ...launch.customArgs],
    displayCommand: '',
    managedEnv: [
      { key: 'CLAUDE_CONFIG_DIR', value: '/home/sample/.gian/agents/claude', secret: false, source: 'gian' },
      { key: 'GIAN_HOST_BINDING_KEY', value: '••••', secret: true, source: 'gian' },
    ],
    // Unset secrets are left out of the preview, as from the spawn env.
    userEnv: launch.env.filter(entry => !entry.unset).map(entry => ({ key: entry.key, value: entry.secret ? (host.leakSecretInPreview ? LEAKED : '••••') : entry.value ?? '', secret: entry.secret, source: 'user' as const })),
    validation: { valid: true, errors: [], warnings: [] },
    runningSessionCount: host.impact, runningSessionIds: [],
  };
}

function stubHost(host: Host) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    host.requests.push(`${method} ${url}`);
    if (url.startsWith('/api/capabilities')) return json({ version: '0.8.2', features: { agentLaunch: host.agentLaunch, themeSkins: true } });
    if (url.startsWith('/api/agents/official-quota')) return json({ asOf: 0, accounts: [] });
    const one = url.match(/^\/api\/agents\/([^/?]+)\/([a-z-]+)$/);
    if (one) {
      const [, id, route] = one;
      const current = host.agents.find(candidate => candidate.id === id);
      if (route === 'impact') return json({ agentId: id, runningSessionCount: host.impact, runningSessionIds: [] });
      if (route === 'launch' && method === 'GET') return json({ agentId: id, pluginId: current?.pluginId, launch: current?.launch, catalog: host.catalog, runningSessionCount: host.impact, runtimeInstalledAt: host.installedAt ?? null });
      if (route === 'launch' && method === 'PUT') {
        host.puts.push({ id: id!, body });
        if (host.refuse) {
          const errors = host.refuse.errors;
          host.refuse = undefined;
          return json({ error: 'invalid launch configuration', validation: { valid: false, errors, warnings: [] } }, 400);
        }
        const next = { ...current!, launch: redact(body) };
        host.agents = host.agents.map(candidate => (candidate.id === id ? next : candidate));
        // The Host honors restartSessions: false (flat or { launch } payload).
        const stopped = body.restartSessions === false ? 0 : host.impact;
        return json({ ...next, agent: next, stoppedSessions: stopped, stoppedSessionIds: [] });
      }
      if (route === 'launch-preview') {
        host.previews.push(String(init?.body ?? ''));
        await host.previewing?.(body.launch.customArgs);
        return json(preview(host, body));
      }
      if (route === 'check-runtime') return json({ agent: current });
      if (route === 'probe') {
        await host.probing;
        return json({ ok: true, pluginId: 'claude', runtimeKind: 'custom', binary: { ok: true, code: 'OK', path: body.runtime?.path, version: '2.2.0', verification: 'unverified', message: '' }, validation: { valid: true, errors: [], warnings: [] }, runningSessionCount: 0, runningSessionIds: [] });
      }
    }
    if (url.match(/^\/api\/proxies\/[^/]+\/launch-catalog$/)) return json(host.catalog);
    if (url === '/api/agents' && method === 'POST') {
      host.creates.push(body);
      const created = agent({ id: 'ag-copy', name: body.name, launch: undefined, runningSessionCount: 0 });
      host.agents = [...host.agents, created];
      return json({ agent: created });
    }
    if (url.startsWith('/api/agents')) return json({ agents: host.agents });
    return json({});
  }));
}

let host: Host;
const toasts = () => getSnapshot().toasts.map(entry => entry.message);

function render(overrides: Partial<Host> = {}) {
  host = { agents: [agent()], agentLaunch: true, catalog: CATALOG, impact: 1, puts: [], previews: [], creates: [], requests: [], ...overrides };
  configureProxiesApi(createFixtureProxiesApi({ scenario: 'installed' }));
  stubHost(host);
  return renderWithOperations(<AgentsView />);
}

async function openEditor() {
  const tab = await screen.findByTestId('agent-launch-tab');
  await waitFor(() => expect(within(tab).getAllByTestId('agent-arg-locked').length).toBeGreaterThan(0));
  await waitFor(() => expect(screen.getByTestId('agent-preview-card').getAttribute('data-state')).toBe('ready'));
  return tab;
}

async function saveAndConfirm() {
  fireEvent.click(screen.getByTestId('agent-launch-save'));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByTestId('agents-confirm-ok'));
}

beforeEach(() => {
  __resetFeedback();
  invalidateAgentCache();
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Agent launch editor (v0.8.2 WS-4c)', () => {
  it('shows Gian’s locked arguments with their reason, the user’s chips, masked secrets and the preview', async () => {
    render();
    const tab = await openEditor();
    const locked = within(tab).getAllByTestId('agent-arg-locked').map(chip => chip.textContent);
    expect(locked).toEqual(['-p', '--output-format stream-json', '--permission-mode ‹from Defaults›', '--session-id ‹session-id›']);
    fireEvent.click(within(tab).getAllByTestId('agent-arg-locked')[2]!);
    expect(within(tab).getByTestId('agent-arg-locked-reason').textContent).toContain('Configured from Agent Defaults and per-session mode.');
    expect(within(tab).getAllByTestId('agent-arg-user').map(chip => chip.textContent)).toEqual(['--append-system-prompt "Answer briefly."', '--max-turns 40']);
    const token = within(tab).getAllByTestId('agent-env-row').find(row => row.getAttribute('data-key') === 'MY_API_TOKEN')!;
    expect(within(token).getByTestId('agent-env-masked')).toBeTruthy();
    expect(within(token).queryByRole('textbox')).not.toBeNull(); // the key, read-only
    expect(within(tab).getByTestId('agent-env-gian').textContent).toContain('CLAUDE_CONFIG_DIR=~/.gian/agents/claude');
    expect(within(tab).getByTestId('agent-preview-command').textContent).toContain('LOG_LEVEL=info MY_API_TOKEN=•••• /home/sample');
    expect(screen.queryByTestId('agent-launch-dirty')).toBeNull();
  });

  it('a Host that is slow with a preview: one question at a time, and an answer about older arguments never counts for the new ones', async () => {
    const release: Record<string, () => void> = {};
    let running = 0, most = 0;
    render({ previewing: args => {
      if (args.includes('Answer briefly.')) return undefined;
      most = Math.max(most, running += 1);
      return new Promise(done => { release[args.join(' ')] = () => { running -= 1; done(); }; });
    } });
    const tab = await openEditor();
    const add = (text: string) => {
      if (!within(tab).queryByTestId('agent-arg-input')) fireEvent.click(within(tab).getByTestId('agent-arg-add'));
      fireEvent.change(within(tab).getByTestId('agent-arg-input'), { target: { value: text } });
      fireEvent.keyDown(within(tab).getByTestId('agent-arg-input'), { key: 'Enter' });
    };
    const shown = () => within(tab).getByTestId('agent-preview-command').textContent;
    fireEvent.click(within(tab).getByTestId('agent-args-reset'));
    add('--max-turns 1');
    await waitFor(() => expect(Object.keys(release)).toEqual(['--max-turns 1']));
    add('--debug');
    await act(async () => { await new Promise(done => setTimeout(done, 400)); });
    add('--note one');
    await act(async () => { await new Promise(done => setTimeout(done, 400)); });
    expect(Object.keys(release)).toEqual(['--max-turns 1']);
    // What was typed in between is never asked.
    await act(async () => { release['--max-turns 1']!(); });
    await waitFor(() => expect(Object.keys(release)).toEqual(['--max-turns 1', '--max-turns 1 --debug --note one']));
    expect(shown()).not.toContain('--max-turns 1');
    await act(async () => { release['--max-turns 1 --debug --note one']!(); });
    await waitFor(() => expect(shown()).toMatch(/--max-turns 1 --debug --note one$/));
    expect(most).toBe(1);
  });

  it('another agent doesn’t wait for the preview of the one before', async () => {
    const other = agent({ id: 'agent-other', name: 'Other', launch: { ...SAVED_LAUNCH, customArgs: ['--debug'] } });
    render({ agents: [agent(), other], previewing: args => (args.includes('--debug') ? undefined : new Promise(() => {})) });
    await screen.findByTestId('agent-launch-tab');
    await waitFor(() => expect(host.previews).toHaveLength(1));
    fireEvent.click(screen.getByTestId('agent-row-agent-other'));
    await waitFor(() => expect(host.previews).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('agent-preview-card').getAttribute('data-state')).toBe('ready'));
    expect(screen.getByTestId('agent-preview-command').textContent).toMatch(/--debug/);
  });

  it('never lets a saved secret reach the DOM, storage, the console or operation history', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level => vi.spyOn(console, level));
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const view = render();
    const startRun = vi.spyOn(view.store, 'startRun');
    const tab = await openEditor();

    fireEvent.click(within(tab).getByTestId('agent-env-add'));
    const rows = within(tab).getAllByTestId('agent-env-row');
    const row = rows[rows.length - 1]!;
    fireEvent.change(within(row).getByTestId('agent-env-key'), { target: { value: 'NEW_API_TOKEN' } });
    // Secret starts on for a credential-looking key; the field is write-only.
    expect(within(row).getByRole('checkbox', { name: /Secret/ })).toBeChecked();
    const field = within(row).getByTestId('agent-env-secret-input') as HTMLInputElement;
    expect(field.type).toBe('password');
    fireEvent.change(field, { target: { value: SECRET } });
    // Even while typing, the value is not in the markup (no value attribute).
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(screen.getByTestId('agent-launch-dirty-summary').textContent).toBe('1 variable');

    await saveAndConfirm();
    await waitFor(() => expect(host.puts).toHaveLength(1));
    expect(host.puts[0]!.body.env).toContainEqual({ key: 'NEW_API_TOKEN', secret: true, value: SECRET });
    expect(host.puts[0]!.body.env).toContainEqual({ key: 'MY_API_TOKEN', secret: true });
    await waitFor(() => expect(screen.queryByTestId('agent-launch-dirty')).toBeNull());

    const saved = within(tab).getAllByTestId('agent-env-row').find(candidate => candidate.getAttribute('data-key') === 'NEW_API_TOKEN')!;
    expect(within(saved).getByTestId('agent-env-masked')).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect([...document.querySelectorAll('input, textarea')].some(node => (node as HTMLInputElement).value.includes(SECRET))).toBe(false);
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(SECRET);
    expect(setItem.mock.calls.some(call => call.join(' ').includes(SECRET))).toBe(false);
    for (const spy of logs) expect(spy.mock.calls.some(call => JSON.stringify(call).includes(SECRET))).toBe(false);
    const runs = startRun.mock.results.map(result => view.store.getRun((result.value as { id: string }).id));
    expect(runs.some(entry => entry?.name === 'agent.saveLaunch')).toBe(true);
    expect(JSON.stringify(runs)).not.toContain(SECRET);
    expect(JSON.stringify(startRun.mock.calls)).not.toContain(SECRET);
    // No preview request ever carried it.
    expect(host.previews.some(body => body.includes(SECRET))).toBe(false);
  });

  it('asks before stopping running sessions (V13) and saves nothing on Cancel', async () => {
    render({ impact: 2 });
    const tab = await openEditor();
    fireEvent.click(within(tab).getAllByTestId('agent-arg-remove')[1]!);
    expect(screen.getByTestId('agent-launch-dirty-summary').textContent).toBe('1 argument');
    fireEvent.click(screen.getByTestId('agent-launch-save'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Save and restart 2 sessions?');
    expect(dialog.textContent).toContain('Saving stops 2 running sessions of Claude Code.');
    fireEvent.click(within(dialog).getByTestId('agents-confirm-cancel'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(host.puts).toHaveLength(0);
    await saveAndConfirm();
    await waitFor(() => expect(host.puts).toHaveLength(1));
    expect(host.puts[0]!.body).toMatchObject({ customArgs: ['--append-system-prompt', 'Answer briefly.'], restartSessions: true });
    await waitFor(() => expect(toasts()).toContain('Launch settings saved. 2 sessions restart on their next message.'));
  });

  it('refuses Gian’s own flags and keys before saving (V9, V11, Q12)', async () => {
    render();
    const tab = await openEditor();
    fireEvent.click(within(tab).getByTestId('agent-arg-add'));
    const field = within(tab).getByTestId('agent-arg-input');
    fireEvent.change(field, { target: { value: '--output-format json' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    const chip = within(tab).getAllByTestId('agent-arg-user').find(candidate => candidate.textContent?.startsWith('--output-format'))!;
    expect(chip.getAttribute('data-state')).toBe('error');
    expect(within(tab).getByTestId('agent-args-errors').textContent).toContain('--output-format is set by Gian. Remove it.');
    fireEvent.click(within(tab).getByTestId('agent-env-add'));
    const rows = within(tab).getAllByTestId('agent-env-row');
    fireEvent.change(within(rows[rows.length - 1]!).getByTestId('agent-env-key'), { target: { value: 'GIAN_HOST_BINDING_KEY' } });
    expect(within(rows[rows.length - 1]!).getByTestId('agent-env-error').textContent).toBe('Managed by Gian. Pick another name.');
    expect((screen.getByTestId('agent-launch-save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('agent-launch-save-error').textContent).toBe('Fix the marked fields to save.');
    expect(host.puts).toHaveLength(0);
  });

  it('maps the Host’s LOCKED_ARG and LOCKED_ENV onto the chip and the row', async () => {
    // A Host whose catalog the client does not have yet: only the Host refuses.
    render({ catalog: { ...CATALOG, lockedArgs: [], lockedEnv: [] } });
    const tab = await openEditor();
    fireEvent.click(within(tab).getByTestId('agent-arg-add'));
    const field = within(tab).getByTestId('agent-arg-input');
    fireEvent.change(field, { target: { value: '--json' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.click(within(tab).getByTestId('agent-env-add'));
    const rows = within(tab).getAllByTestId('agent-env-row');
    fireEvent.change(within(rows[rows.length - 1]!).getByTestId('agent-env-key'), { target: { value: 'CODEX_HOME' } });
    fireEvent.change(within(rows[rows.length - 1]!).getByTestId('agent-env-value'), { target: { value: '/tmp/x' } });
    host.refuse = {
      errors: [
        { code: 'LOCKED_ARG', severity: 'error', field: 'customArgs', index: 4, token: '--json', message: '--json is set by Gian. Remove it.' },
        { code: 'LOCKED_ENV', severity: 'error', field: 'env', key: 'CODEX_HOME', message: 'CODEX_HOME is managed by Gian. Pick another name. (Managed by Gian from the Agent Home setting.)' },
      ],
    };
    await saveAndConfirm();
    await waitFor(() => expect(screen.getByTestId('agent-launch-save-error').textContent).toBe('Gian Host refused these settings. Fix the marked fields.'));
    const chip = within(tab).getAllByTestId('agent-arg-user').find(candidate => candidate.textContent?.startsWith('--json'))!;
    expect(chip.getAttribute('data-state')).toBe('error');
    expect(within(tab).getByTestId('agent-args-errors').textContent).toContain('--json is set by Gian. Remove it.');
    const row = within(tab).getAllByTestId('agent-env-row').find(candidate => candidate.getAttribute('data-key') === 'CODEX_HOME')!;
    expect(row.getAttribute('data-state')).toBe('error');
    expect(within(row).getByTestId('agent-env-error').textContent).toContain('Pick another name.');
    // The draft stays for fixing; an edit clears the Host's verdict.
    fireEvent.click(within(chip).getByTestId('agent-arg-remove'));
    await waitFor(() => expect(screen.queryByTestId('agent-launch-save-error')).toBeNull());
  });

  it('masks secrets in the preview even if the Host sent a value, and copies the masked text', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    render({ leakSecretInPreview: true });
    const tab = await openEditor();
    const command = within(tab).getByTestId('agent-preview-command');
    expect(command.textContent).toContain('MY_API_TOKEN=••••');
    expect(document.body.innerHTML).not.toContain(LEAKED);
    fireEvent.click(within(tab).getByTestId('agent-preview-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = (writeText.mock.calls[0] as unknown[])[0] as string;
    expect(copied).toContain('MY_API_TOKEN=••••');
    expect(copied).not.toContain(LEAKED);
  });

  it('keeps text mode open on a parse error (V8), then applies a valid line', async () => {
    render();
    const tab = await openEditor();
    fireEvent.click(within(tab).getByTestId('agent-args-text-toggle'));
    const text = within(tab).getByTestId('agent-args-text') as HTMLTextAreaElement;
    expect(text.value).toBe('--append-system-prompt "Answer briefly." --max-turns 40');
    fireEvent.change(text, { target: { value: '--max-turns 60 --note "unfinished' } });
    fireEvent.click(within(tab).getByTestId('agent-args-text-toggle'));
    expect(within(tab).getByTestId('agent-args-text-error').textContent).toBe('Unclosed quote in argument 4.');
    fireEvent.change(text, { target: { value: '--max-turns 60 --debug' } });
    fireEvent.click(within(tab).getByTestId('agent-args-text-toggle'));
    expect(within(tab).getAllByTestId('agent-arg-user').map(chip => chip.textContent)).toEqual(['--max-turns 60', '--debug']);
    fireEvent.click(screen.getByTestId('agent-launch-discard'));
    expect(within(tab).getAllByTestId('agent-arg-user').map(chip => chip.textContent)).toEqual(['--append-system-prompt "Answer briefly."', '--max-turns 40']);
  });

  it('resets to the provider default after showing what goes (V14)', async () => {
    render({ impact: 0 });
    const tab = await openEditor();
    fireEvent.click(within(tab).getByTestId('agent-launch-reset'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('--max-turns 40');
    expect(dialog.textContent).toContain('LOG_LEVEL · MY_API_TOKEN');
    fireEvent.click(within(dialog).getByTestId('agent-launch-reset-ok'));
    // No session runs, so nothing is restarted (Host 45cd3f12 honors the flag).
    await waitFor(() => expect(host.puts).toEqual([{ id: 'ag-claude', body: { customArgs: [], env: [], restartSessions: false } }]));
    await waitFor(() => expect(toasts()).toContain('Launch settings reset.'));
    expect(within(tab).queryAllByTestId('agent-arg-user')).toHaveLength(0);
  });

  it('duplicates with arguments and plain variables, secret keys as Not set, then opens the copy', async () => {
    render();
    const tab = await openEditor();
    fireEvent.click(within(tab).getByTestId('agent-launch-duplicate'));
    await waitFor(() => expect(host.puts).toHaveLength(1));
    expect(host.creates).toEqual([expect.objectContaining({ name: 'Claude Code copy', pluginId: 'claude', runtime: { kind: 'managed' } })]);
    expect(host.puts[0]).toEqual({
      id: 'ag-copy',
      body: {
        customArgs: ['--append-system-prompt', 'Answer briefly.', '--max-turns', '40'],
        env: [{ key: 'LOG_LEVEL', secret: false, value: 'info' }, { key: 'MY_API_TOKEN', secret: true, unset: true }],
        restartSessions: false,
      },
    });
    expect(JSON.stringify(host.puts[0])).not.toContain('"value":""');
    await waitFor(() => expect(toasts()).toContain('Created Claude Code copy. MY_API_TOKEN came over as Not set: add its value there.'));
    // The list refreshes with the copy, which is selected on its Launch tab.
    expect(await screen.findByTestId('agent-row-ag-copy')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('agent-row-ag-copy').getAttribute('aria-current')).toBe('page'));
    await waitFor(() => expect(host.requests).toContain('GET /api/agents/ag-copy/launch'));
    await waitFor(() => {
      const token = screen.getAllByTestId('agent-env-row').find(row => row.getAttribute('data-key') === 'MY_API_TOKEN')!;
      expect(within(token).getByTestId('agent-env-not-set').textContent).toBe('Not set');
    });
  });

  it('shows the arguments and environment read-only without Host launch support (V15)', async () => {
    render({ agentLaunch: false });
    const card = await screen.findByTestId('agent-launch-v15');
    expect(card.getAttribute('aria-readonly')).toBe('true');
    expect(card.textContent).toContain('This Gian Host can’t apply extra arguments or environment variables yet.');
    expect(screen.queryByTestId('agent-args-card')).toBeNull();
    expect(host.requests.some(request => request.includes('/launch'))).toBe(false);
  });

  it('keeps the read-only summary when the Host’s catalog says supported: false, even for a fallback provider (Q11)', async () => {
    render({
      agents: [agent({ id: 'ag-agy', name: 'Antigravity', pluginId: 'antigravity', proxy: 'antigravity', proxyName: 'Antigravity', launch: undefined })],
      catalog: { ...CATALOG, pluginId: 'antigravity', displayName: 'antigravity', supported: false, lockedArgs: [], suggestedArgs: [] },
    });
    expect(await screen.findByTestId('agent-launch-summary')).toBeTruthy();
    expect(screen.queryByTestId('agent-launch-tab')).toBeNull();
  });

  // v0.8.4: Antigravity joined the fallback list (Host #94). The list only
  // speaks when the Host reports nothing; an explicit supported: false wins.
  it('opens the editor for Antigravity when the Host reports no launch support at all (v0.8.4 fallback)', async () => {
    render({
      agents: [agent({ id: 'ag-agy', name: 'Antigravity', pluginId: 'io.gian.antigravity', proxy: null, proxyName: 'Antigravity', launch: undefined })],
      catalog: null,
    });
    await waitFor(() => expect(host.requests).toContain('GET /api/agents/ag-agy/launch'));
    expect(await screen.findByTestId('agent-launch-tab')).toBeTruthy();
    expect(screen.queryByTestId('agent-launch-summary')).toBeNull();
  });

  it('keeps the summary for Antigravity when the Agent’s own launch says supported: false and no catalog came (v0.8.4)', async () => {
    render({
      agents: [agent({ id: 'ag-agy', name: 'Antigravity', pluginId: 'io.gian.antigravity', proxy: null, proxyName: 'Antigravity', launch: { ...SAVED_LAUNCH, supported: false } })],
      catalog: null,
    });
    await waitFor(() => expect(host.requests).toContain('GET /api/agents/ag-agy/launch'));
    expect(await screen.findByTestId('agent-launch-summary')).toBeTruthy();
    expect(screen.queryByTestId('agent-launch-tab')).toBeNull();
  });

  it('keeps the summary for a provider outside the fallback list when the Host reports nothing', async () => {
    render({
      agents: [agent({ id: 'ag-kimi', name: 'Kimi', pluginId: 'kimi', proxy: 'kimi', proxyName: 'Kimi', launch: undefined })],
      catalog: null,
    });
    await waitFor(() => expect(host.requests).toContain('GET /api/agents/ag-kimi/launch'));
    expect(await screen.findByTestId('agent-launch-summary')).toBeTruthy();
    expect(screen.queryByTestId('agent-launch-tab')).toBeNull();
  });

  it('opens the program chooser with one press from a path that was just typed, though leaving the field checks it', async () => {
    const pickProgram = vi.fn().mockResolvedValue('/opt/tools/claude-next');
    vi.stubGlobal('gianDesktop', { files: { pickProgram } });
    render();
    const tab = await openEditor();
    const card = within(tab).getByTestId('agent-runtime-card'), user = userEvent.setup();
    await user.click(within(card).getByTestId('agent-runtime-kind-custom'));
    const field = within(card).getByTestId<HTMLInputElement>('agent-runtime-input');
    await user.type(field, '/opt/tools/typed');
    let checked!: () => void;
    host.probing = new Promise(resolve => { checked = resolve; });
    await user.click(within(card).getByTestId('agent-runtime-choose'));
    expect(host.requests).toContain('POST /api/agents/ag-claude/probe');
    await waitFor(() => expect(field.value).toBe('/opt/tools/claude-next'));
    expect(pickProgram.mock.calls).toEqual([[{ defaultPath: '/opt/tools/typed' }]]);
    checked();
    await waitFor(() => expect(field.readOnly).toBe(false));
  });

  it('checks an unsaved custom path with the agent probe and offers Use anyway for an unverified version (V2)', async () => {
    render();
    const tab = await openEditor();
    const card = within(tab).getByTestId('agent-runtime-card');
    fireEvent.click(within(card).getByTestId('agent-runtime-kind-custom'));
    fireEvent.change(within(card).getByTestId('agent-runtime-input'), { target: { value: '/opt/tools/claude-wrapper.sh' } });
    fireEvent.click(within(card).getByTestId('agent-recheck-runtime'));
    expect((await within(card).findByTestId('agent-runtime-v2')).textContent).toContain('Found · 2.2.0 · not yet verified by Gian');
    expect(host.requests).toContain('POST /api/agents/ag-claude/probe');
    fireEvent.click(within(card).getByTestId('agent-runtime-use-anyway'));
    expect(within(card).queryByTestId('agent-runtime-use-anyway')).toBeNull();
    expect(screen.getByTestId('agent-launch-dirty-summary').textContent).toBe('Runtime');
  });
});

// v0.8.2 WS-4c follow-up: the Host side shipped at 45cd3f12 (row-level unset
// secrets, runtimeInstalledAt, restartSessions honored, HOME/PATH locked).
describe('Agent launch editor follow-ups (v0.8.2 WS-4c, Host 45cd3f12)', () => {
  const NOT_SET_LAUNCH: AgentLaunchConfig = {
    ...SAVED_LAUNCH,
    env: [{ key: 'LOG_LEVEL', value: 'info', secret: false }, { key: 'MY_API_TOKEN', secret: true, hasValue: false }],
    secretEnvKeys: [],
  };
  const tokenRow = (tab: HTMLElement) => within(tab).getAllByTestId('agent-env-row').find(row => row.getAttribute('data-key') === 'MY_API_TOKEN')!;

  it('shows a saved secret without a value as Not set, keeps it on save and leaves it out of the preview', async () => {
    render({ agents: [agent({ launch: NOT_SET_LAUNCH })], impact: 0 });
    const tab = await openEditor();
    const row = tokenRow(tab);
    expect(within(row).getByTestId('agent-env-not-set').textContent).toBe('Not set');
    expect(within(row).getByTestId('agent-env-add-value')).toBeTruthy();
    expect(within(row).queryByTestId('agent-env-error')).toBeNull();
    expect(screen.queryByTestId('agent-launch-dirty')).toBeNull();
    expect(screen.queryByTestId('agent-launch-save-error')).toBeNull();
    // The preview leaves it out and says so; the request carries no value.
    expect(within(tab).getByTestId('agent-preview-command').textContent).not.toContain('MY_API_TOKEN');
    expect(within(tab).getByTestId('agent-preview-not-set').textContent).toBe('MY_API_TOKEN is not set, so it’s left out until a value is saved.');
    expect(host.previews.at(-1)).toContain('{"key":"MY_API_TOKEN","secret":true,"unset":true}');
    expect(host.previews.some(body => body.includes('"value":""'))).toBe(false);

    // Another edit saves the row as unset again, never with an empty value.
    fireEvent.click(within(tab).getAllByTestId('agent-arg-remove')[1]!);
    fireEvent.click(screen.getByTestId('agent-launch-save'));
    await waitFor(() => expect(host.puts).toHaveLength(1));
    expect(host.puts[0]!.body.env).toEqual([{ key: 'LOG_LEVEL', secret: false, value: 'info' }, { key: 'MY_API_TOKEN', secret: true, unset: true }]);
    expect(JSON.stringify(host.puts[0])).not.toContain('"value":""');
    await waitFor(() => expect(screen.queryByTestId('agent-launch-dirty')).toBeNull());
    expect(within(tokenRow(tab)).getByTestId('agent-env-not-set')).toBeTruthy();
  });

  it('adds a value to a Not set secret, write-only, and saves it', async () => {
    render({ agents: [agent({ launch: NOT_SET_LAUNCH })], impact: 0 });
    const tab = await openEditor();
    fireEvent.click(within(tokenRow(tab)).getByTestId('agent-env-add-value'));
    const field = within(tokenRow(tab)).getByTestId('agent-env-secret-input') as HTMLInputElement;
    expect(field.type).toBe('password');
    // Leaving it empty is no change; Leave not set backs out.
    expect(screen.queryByTestId('agent-launch-dirty')).toBeNull();
    fireEvent.click(within(tokenRow(tab)).getByTestId('agent-env-leave-unset'));
    expect(within(tokenRow(tab)).getByTestId('agent-env-not-set')).toBeTruthy();
    fireEvent.click(within(tokenRow(tab)).getByTestId('agent-env-add-value'));
    fireEvent.change(within(tokenRow(tab)).getByTestId('agent-env-secret-input'), { target: { value: SECRET } });
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(screen.getByTestId('agent-launch-dirty-summary').textContent).toBe('1 variable');
    fireEvent.click(screen.getByTestId('agent-launch-save'));
    await waitFor(() => expect(host.puts).toHaveLength(1));
    expect(host.puts[0]!.body.env).toContainEqual({ key: 'MY_API_TOKEN', secret: true, value: SECRET });
    await waitFor(() => expect(within(tokenRow(tab)).getByTestId('agent-env-masked')).toBeTruthy());
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(host.previews.some(body => body.includes(SECRET))).toBe(false);
  });

  it('saves a new secret row left empty as Not set (unset), not as an error', async () => {
    render({ impact: 0 });
    const tab = await openEditor();
    fireEvent.click(within(tab).getByTestId('agent-env-add'));
    const rows = within(tab).getAllByTestId('agent-env-row');
    fireEvent.change(within(rows[rows.length - 1]!).getByTestId('agent-env-key'), { target: { value: 'NEW_API_TOKEN' } });
    expect((within(rows[rows.length - 1]!).getByTestId('agent-env-secret-input') as HTMLInputElement).placeholder).toBe('Not set');
    expect(within(rows[rows.length - 1]!).queryByTestId('agent-env-error')).toBeNull();
    await waitFor(() => expect(within(tab).getByTestId('agent-preview-not-set').textContent).toBe('NEW_API_TOKEN is not set, so it’s left out until a value is saved.'));
    expect((screen.getByTestId('agent-launch-save') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('agent-launch-save'));
    await waitFor(() => expect(host.puts).toHaveLength(1));
    expect(host.puts[0]!.body.env).toContainEqual({ key: 'NEW_API_TOKEN', secret: true, unset: true });
    expect(JSON.stringify(host.puts[0])).not.toContain('"value":""');
    await waitFor(() => {
      const saved = within(tab).getAllByTestId('agent-env-row').find(row => row.getAttribute('data-key') === 'NEW_API_TOKEN')!;
      expect(within(saved).getByTestId('agent-env-not-set')).toBeTruthy();
    });
  });

  it('shows when Gian installed a managed runtime, and keeps the old copy without a date', async () => {
    render({ installedAt: '2025-03-04T10:00:00Z' });
    await openEditor();
    await waitFor(() => expect(screen.getByTestId('agent-runtime-installed').textContent).toBe('Installed Mar 4, 2025'));
    expect(host.requests).toContain('GET /api/agents/ag-claude/launch');
  });

  it('keeps “Installed by Gian” when the Host has no install date', async () => {
    render({ installedAt: null });
    await openEditor();
    expect(screen.getByTestId('agent-runtime-installed').textContent).toBe('Installed by Gian');
  });

  it('sends restartSessions: true only after sessions were confirmed, false when none run', async () => {
    render({ impact: 0 });
    const tab = await openEditor();
    fireEvent.click(within(tab).getAllByTestId('agent-arg-remove')[1]!);
    fireEvent.click(screen.getByTestId('agent-launch-save'));
    await waitFor(() => expect(host.puts).toHaveLength(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(host.puts[0]!.body.restartSessions).toBe(false);
    await waitFor(() => expect(toasts()).toContain('Launch settings saved.'));
    // Sessions start: the next save asks, then restarts them.
    host.impact = 2;
    fireEvent.click(within(tab).getAllByTestId('agent-arg-remove')[0]!);
    await saveAndConfirm();
    await waitFor(() => expect(host.puts).toHaveLength(2));
    expect(host.puts[1]!.body.restartSessions).toBe(true);
  });

  it('uses the Host’s HOME and PATH locks for the same row message', async () => {
    render({
      catalog: {
        ...CATALOG,
        lockedEnv: [
          ...CATALOG.lockedEnv,
          { key: 'HOME', reason: 'Managed by Gian from the Agent Home and system environment.' },
          { key: 'PATH', reason: 'Managed by Gian and the system environment.' },
        ],
      },
    });
    const tab = await openEditor();
    for (const [key, message] of [
      ['HOME', 'Managed by Gian from the Agent Home and system environment. Pick another name.'],
      ['PATH', 'Managed by Gian and the system environment. Pick another name.'],
    ] as const) {
      fireEvent.click(within(tab).getByTestId('agent-env-add'));
      const rows = within(tab).getAllByTestId('agent-env-row');
      fireEvent.change(within(rows[rows.length - 1]!).getByTestId('agent-env-key'), { target: { value: key } });
      const row = within(tab).getAllByTestId('agent-env-row').find(candidate => candidate.getAttribute('data-key') === key)!;
      expect(within(row).getByTestId('agent-env-error').textContent).toBe(message);
    }
    expect((screen.getByTestId('agent-launch-save') as HTMLButtonElement).disabled).toBe(true);
    expect(host.puts).toHaveLength(0);
  });

  it('asks Discard or Keep editing before switching tab or Agent with unsaved launch changes', async () => {
    render({ agents: [agent(), agent({ id: 'ag-review', name: 'Claude Review', runningSessionCount: 0 })] });
    await openEditor();
    // Clean: switching tabs never asks.
    fireEvent.click(screen.getByTestId('agent-tab-usage'));
    expect(screen.queryByTestId('agent-launch-unsaved')).toBeNull();
    fireEvent.click(screen.getByTestId('agent-tab-launch'));
    const editor = await openEditor();
    fireEvent.click(within(editor).getAllByTestId('agent-arg-remove')[1]!);
    expect(screen.getByTestId('agent-launch-dirty-summary').textContent).toBe('1 argument');

    fireEvent.click(screen.getByTestId('agent-tab-usage'));
    const dialog = await screen.findByTestId('agent-launch-unsaved');
    expect(dialog.textContent).toContain('Discard unsaved launch changes?');
    // Enter throws nothing away.
    expect(within(dialog).getByTestId('agent-launch-unsaved-keep')).toHaveFocus();
    expect(dialog.textContent).toContain('Claude Code has launch changes that aren’t saved.');
    fireEvent.click(within(dialog).getByTestId('agent-launch-unsaved-keep'));
    await waitFor(() => expect(screen.queryByTestId('agent-launch-unsaved')).toBeNull());
    expect(screen.getByTestId('agent-launch-dirty-summary').textContent).toBe('1 argument');
    expect(screen.getByTestId('agent-tab-launch').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByTestId('agent-row-ag-review'));
    fireEvent.click(within(await screen.findByTestId('agent-launch-unsaved')).getByTestId('agent-launch-unsaved-discard'));
    await waitFor(() => expect(screen.getByTestId('agent-row-ag-review').getAttribute('aria-current')).toBe('page'));
    await waitFor(() => expect(host.requests).toContain('GET /api/agents/ag-review/launch'));
    expect(host.puts).toHaveLength(0);
  });
});
