/**
 * 0.8 Automations (M6) and Connectors & MCP (M7) UI, lane 2 step 3: the
 * Settings overviews (mocks 5 and 6), the bot page tabs (mock 4
 * `--automations`, `--connectors`), C5 time zone, C6 Delete, the per-bot
 * MCP opt-out (P2, UI only) and the stubbed endpoints. Every request goes
 * to an in-test fetch router; nothing leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { Session } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';
import { mockFetch } from './setup.js';
import { createOperationHarness } from './operation-test-utils.js';
import { createFetchRouter, jsonResponse, makeRun, makeSchedule } from './schedule-fixtures.js';

vi.mock('../src/feedback.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/feedback.js')>()),
  confirm: vi.fn(async () => true),
  toast: vi.fn(() => 'toast'),
}));
const feedback = await import('../src/feedback.js');

const { ContextMenuProvider } = await import('../src/components/ContextMenu.js');
const { LocaleProvider } = await import('../src/i18n/index.js');
const { AutomationsSettingsPage, BotAutomationsTab } = await import('../src/automations8/AutomationsV8.js');
const { ConnectorsSettingsPage, BotConnectorsTab } = await import('../src/connectors8/ConnectorsV8.js');
const adapter = await import('../src/automations8/automations-adapter.js');
const connectors = await import('../src/connectors8/connectors-adapter.js');

function bot(id: string, name: string, sessionId: string): BotView {
  return {
    id, name, instructions: '', agentId: 'cc', modelId: null, effort: null, createdAt: 1, sessionId, workspaceId: null, taskId: null,
    conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0,
    activeWorkers: 0, openAsks: 0, openWorkItems: 0, color: 'green', icon: null,
  } as unknown as BotView;
}

function session(id: string, name: string): Session {
  return {
    id, name, executor: 'codex', proxy_plugin_id: null, status: 'idle', unread: 0, archived: 0, type: 'chat', workspace_id: 'w1',
    updated_at: '2026-12-12T10:00:00Z', created_at: '2026-12-12T09:00:00Z',
  } as unknown as Session;
}

const dev = bot('b-dev', 'Dev Bot', 's-dev');
const triage = bot('b-triage', 'Triage', 's-triage');
const BOTS = [dev, triage];
const SESSIONS = [session('s-cart', 'Refactor the cart store'), session('s-dev', 'Dev Bot')];

const BASE_SCHEDULES = [
  makeSchedule({ id: 'nightly', name: 'Nightly e2e', control_session_id: 's-dev', timezone: 'Europe/Lisbon', misfire_policy: 'run_once' }),
  makeSchedule({ id: 'bump', name: 'Weekly dependency bump', control_session_id: 's-cart', trigger: { kind: 'cron', expression: '0 9 * * 1' } }),
  makeSchedule({ id: 'sweep', name: 'Flaky test sweep', control_session_id: 's-cart', status: 'paused' }),
  makeSchedule({ id: 'digest', name: 'Morning triage digest', control_session_id: 's-triage' }),
  makeSchedule({ id: 'old', name: 'Old cleanup', control_session_id: 's-dev', status: 'archived', archived_at: '2026-12-01T00:00:00Z' }),
];
/** The fixture Host's schedules; the mock automations adapter creates into and deletes from it. */
let SCHEDULES = [...BASE_SCHEDULES];

function scheduleRoutes() {
  const registry: Array<Record<string, unknown>> = [];
  return createFetchRouter([
    { match: (url, method) => method === 'GET' && url === '/api/connectors', respond: () => jsonResponse({ connectors: registry }) },
    { match: (url, method) => method === 'POST' && url === '/api/connectors', respond: call => {
      const record = call.body as Record<string, unknown>;
      registry.push(record);
      return jsonResponse(record, 201);
    } },
    { match: (url, method) => method === 'PATCH' && /^\/api\/connectors\/[^/]+$/.test(url), respond: call => {
      const id = decodeURIComponent(call.url.slice('/api/connectors/'.length));
      const record = registry.find(entry => entry.id === id);
      if (!record) return jsonResponse({ error: 'not found' }, 404);
      Object.assign(record, call.body);
      return jsonResponse(record);
    } },
    { match: (url, method) => method === 'DELETE' && /^\/api\/connectors\/[^/]+$/.test(url), respond: call => {
      const id = decodeURIComponent(call.url.slice('/api/connectors/'.length));
      const index = registry.findIndex(entry => entry.id === id);
      if (index >= 0) registry.splice(index, 1);
      return jsonResponse({ ok: true });
    } },
    { match: (url, method) => method === 'GET' && url.startsWith('/api/schedules?'), respond: () => jsonResponse({ schedules: SCHEDULES, next_cursor: null }) },
    {
      match: (url, method) => method === 'GET' && /^\/api\/schedules\/[^/?]+\/runs/.test(url),
      respond: () => jsonResponse({ runs: [makeRun({ id: 'run-7', schedule_id: 'nightly', target_session_id: 's-dev', summary: '212 passed' })], next_cursor: null }),
    },
    {
      match: (url, method) => method === 'GET' && /^\/api\/schedules\/[^/?]+$/.test(url),
      respond: call => jsonResponse(SCHEDULES.find(entry => call.url.endsWith(`/${entry.id}`)) ?? SCHEDULES[0]),
    },
    { match: (url, method) => method === 'POST' && url.endsWith('/archive'), respond: () => jsonResponse({ ...SCHEDULES[3], status: 'archived' }) },
    { match: (url, method) => method === 'POST' && /\/connectors\/[^/]+\/revoke$/.test(url), respond: () => jsonResponse({ revoked: true }) },
    { match: url => /^\/api\/pa\/bots\/b-dev\/connectors/.test(url), respond: () => jsonResponse({ available: true, bindings: [
      { id: 'bind-1', name: 'Team chat bridge', wake: true, description: '@mentions in #eng-alerts', lastEventAt: Date.now() - 60_000 },
      { id: 'bind-2', name: 'CI webhooks', wake: true, description: 'Failed builds on main' },
    ] }) },
    { match: url => /^\/api\/pa\/bots\/b-triage\/connectors/.test(url), respond: () => jsonResponse({ available: true, bindings: [
      { id: 'bind-3', name: 'Team chat bridge', wake: false, description: 'All direct messages' },
    ] }) },
  ]);
}

let harness: ReturnType<typeof createOperationHarness>;
function inApp(node: ReactNode) {
  const Wrapper = harness.wrapper;
  return <Wrapper><LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider></Wrapper>;
}

beforeEach(() => {
  SCHEDULES = [...BASE_SCHEDULES];
  vi.mocked(feedback.toast).mockClear();
  harness = createOperationHarness();
  adapter.__resetAutomationsAdapterForTests();
  connectors.__resetConnectorsAdapterForTests();
});
afterEach(() => {
  adapter.__resetAutomationsAdapterForTests();
  connectors.__resetConnectorsAdapterForTests();
});

describe('Settings › Automations (0.8 M6, mock 5)', () => {
  it('groups by status, filters by target type and shows When, Target, Prompt and Open run', async () => {
    const router = scheduleRoutes();
    mockFetch(router.handler);
    const openRun = vi.fn();
    const openTarget = vi.fn();
    const user = userEvent.setup();
    render(inApp(<AutomationsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openRun, openTarget }} />));
    await screen.findByTestId('auto8-row-nightly');
    expect(within(screen.getByTestId('auto8-group-active')).getAllByRole('button').map(node => node.textContent)).toEqual([
      expect.stringContaining('Active'),
      expect.stringContaining('Nightly e2e'),
      expect.stringContaining('Weekly dependency bump'),
      expect.stringContaining('Morning triage digest'),
    ]);
    expect(screen.getByTestId('auto8-group-paused')).toHaveTextContent('Flaky test sweep');
    // Archived is folded.
    expect(screen.getByTestId('auto8-group-archived')).not.toHaveTextContent('Old cleanup');

    await user.click(screen.getByTestId('auto8-filter-session'));
    expect(screen.queryByTestId('auto8-row-nightly')).toBeNull();
    expect(screen.getByTestId('auto8-row-bump')).toBeInTheDocument();
    await user.click(screen.getByTestId('auto8-filter-all'));

    await user.click(screen.getByTestId('auto8-row-nightly'));
    const detail = screen.getByTestId('auto8-detail');
    await waitFor(() => expect(within(detail).getByTestId('auto8-when')).toHaveTextContent('Time zone Europe/Lisbon'));
    expect(within(detail).getByTestId('auto8-target')).toHaveTextContent('Target · Bot');
    expect(within(detail).getByTestId('auto8-target')).toHaveTextContent('Dev Bot');
    await user.click(await within(detail).findByTestId('auto8-open-run-run-7'));
    expect(openRun).toHaveBeenCalledWith('s-dev', 'run-7');
    await user.click(within(detail).getByTestId('auto8-open-target'));
    expect(openTarget).toHaveBeenCalledWith(expect.objectContaining({ kind: 'bot', sessionId: 's-dev' }));
  });

  it('Delete (C6) is a distinct permanent delete: never Archive, and the row leaves only after the adapter confirms', async () => {
    const router = scheduleRoutes();
    mockFetch(router.handler);
    const store = { schedules: SCHEDULES };
    let release!: () => void;
    const mock = adapter.createMockAutomationsApi(store);
    adapter.configureAutomationsApi({
      ...mock,
      remove: (id, revision) => new Promise<void>((resolve, reject) => { release = () => { mock.remove(id, revision).then(resolve, reject); }; }),
    });
    const user = userEvent.setup();
    render(inApp(<AutomationsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openRun: vi.fn(), openTarget: vi.fn() }} />));
    await user.click(await screen.findByTestId('auto8-row-digest'));
    await waitFor(() => expect(screen.getByTestId('auto8-detail')).toHaveTextContent('Morning triage digest'));
    await user.click(screen.getByTestId('auto8-title-menu'));
    // Archive and Delete are two items.
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeInTheDocument();
    await user.click(await screen.findByRole('menuitem', { name: /Delete/ }));
    // Confirmed, but the adapter hasn't answered: still listed.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.getByTestId('auto8-row-digest')).toBeInTheDocument();
    release();
    await waitFor(() => expect(screen.queryByTestId('auto8-row-digest')).toBeNull());
    expect(SCHEDULES.some(entry => entry.id === 'digest')).toBe(false);
    expect(router.calls.some(call => call.url.endsWith('/archive'))).toBe(false);
    expect(feedback.toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success', message: 'Deleted “Morning triage digest”.' }));
    // Nothing is hidden locally any more.
    expect(localStorage.getItem('gian.v08.deletedAutomations')).toBeNull();
  });

  it('Delete keeps the automation and says why when the adapter refuses', async () => {
    mockFetch(scheduleRoutes().handler);
    adapter.configureAutomationsApi(adapter.createMockAutomationsApi({ schedules: SCHEDULES }, { fail: 'The Host is busy.' }));
    const user = userEvent.setup();
    render(inApp(<AutomationsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openRun: vi.fn(), openTarget: vi.fn() }} />));
    await user.click(await screen.findByTestId('auto8-row-digest'));
    await user.click(screen.getByTestId('auto8-title-menu'));
    await user.click(await screen.findByRole('menuitem', { name: /Delete/ }));
    await waitFor(() => expect(feedback.toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error', message: 'The Host is busy.' })));
    expect(screen.getByTestId('auto8-row-digest')).toBeInTheDocument();
  });

  it('when Create and Delete are gated: + New is disabled with the reason and Delete is greyed, no archive', async () => {
    const router = scheduleRoutes();
    mockFetch(router.handler);
    adapter.configureAutomationsApi(adapter.createMockAutomationsApi({ schedules: SCHEDULES }, { capabilities: { create: false, delete: false } }));
    const user = userEvent.setup();
    render(inApp(<AutomationsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openRun: vi.fn(), openTarget: vi.fn() }} />));
    const button = await screen.findByTestId('auto8-new-button');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-describedby', 'auto8-new-button-why');
    expect(screen.getByTestId('auto8-create-gated')).toHaveTextContent('needs a newer Gian Host');
    await user.click(await screen.findByTestId('auto8-row-digest'));
    await user.click(screen.getByTestId('auto8-title-menu'));
    const del = await screen.findByRole('menuitem', { name: /Delete/ });
    expect(del).toBeDisabled();
    await user.click(del);
    expect(router.calls.some(call => call.method === 'POST')).toBe(false);
    expect(screen.getByTestId('auto8-row-digest')).toBeInTheDocument();
  });

  it('+ New targets a Bot or a Session with a time zone (C5) and lands in the list', async () => {
    mockFetch(scheduleRoutes().handler);
    adapter.configureAutomationsApi(adapter.createMockAutomationsApi({ schedules: SCHEDULES }));
    const user = userEvent.setup();
    render(inApp(<AutomationsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openRun: vi.fn(), openTarget: vi.fn() }} />));
    expect(screen.queryByTestId('auto8-create-gated')).toBeNull();
    await user.click(await screen.findByTestId('auto8-new-button'));
    const sheet = screen.getByTestId('auto8-new');
    expect(within(sheet).getByTestId('auto8-timezone')).toHaveValue(adapter.systemTimeZone());
    await user.click(within(sheet).getByTestId('auto8-new-target-session'));
    expect(within(sheet).getByTestId('auto8-new-session')).toHaveTextContent('Refactor the cart store');
    // Bot sessions are not offered as Sessions.
    expect(within(sheet).getByTestId('auto8-new-session')).not.toHaveTextContent('Dev Bot');
    await user.type(within(sheet).getByTestId('auto8-new-name'), 'Weekly bump');
    await user.type(within(sheet).getByTestId('auto8-new-prompt'), 'Run pnpm audit.');
    await user.click(within(sheet).getByTestId('auto8-new-save'));
    await waitFor(() => expect(screen.queryByTestId('auto8-new')).toBeNull());
    const created = SCHEDULES.find(entry => entry.name === 'Weekly bump')!;
    expect(created).toMatchObject({ control_session_id: 's-cart', timezone: adapter.systemTimeZone(), prompt: 'Run pnpm audit.' });
    expect(await screen.findByTestId(`auto8-row-${created.id}`)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('auto8-detail')).toHaveTextContent('Weekly bump'));
  });

  it('the 0.8 Host adapter advertises create and delete capabilities', () => {
    const host = adapter.createHostAutomationsApi();
    expect(host.capabilities).toEqual({ create: true, delete: true });
  });

  it('labels time zones with their UTC offset', () => {
    expect(adapter.timeZoneLabel('UTC')).toBe('UTC (UTC+0)');
    expect(adapter.timeZones('Mars/Olympus')[0]).toBe('Mars/Olympus');
  });
});

describe('Bot page › Automations (0.8 M6, mock 4 --automations)', () => {
  it('lists only this bot\'s automations, with + New for the bot and a link to Settings', async () => {
    mockFetch(scheduleRoutes().handler);
    const onOpenSettings = vi.fn();
    const onOpenAutomation = vi.fn();
    const user = userEvent.setup();
    render(inApp(
      <BotAutomationsTab bot={dev} bots={BOTS} sessions={SESSIONS} links={{ openRun: vi.fn(), openTarget: vi.fn() }}
                         onOpenAutomation={onOpenAutomation} onOpenSettings={onOpenSettings} />,
    ));
    const row = await screen.findByTestId('auto8-bot-row-nightly');
    expect(row).toHaveTextContent('Europe/Lisbon');
    expect(screen.queryByTestId('auto8-bot-row-digest')).toBeNull();
    expect(screen.queryByTestId('auto8-bot-row-old')).toBeNull();
    await user.click(within(row).getByText('Nightly e2e'));
    expect(onOpenAutomation).toHaveBeenCalledWith(expect.objectContaining({ id: 'nightly' }));
    // 0.8 Host: + New is enabled.
    expect(screen.getByTestId('auto8-new-for-bot')).toBeEnabled();
    await user.click(screen.getByTestId('auto8-open-settings'));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it('+ New for the bot creates into the bot\'s own conversation (mock adapter)', async () => {
    mockFetch(scheduleRoutes().handler);
    adapter.configureAutomationsApi(adapter.createMockAutomationsApi({ schedules: SCHEDULES }));
    const user = userEvent.setup();
    render(inApp(
      <BotAutomationsTab bot={dev} bots={BOTS} sessions={SESSIONS} links={{ openRun: vi.fn(), openTarget: vi.fn() }}
                         onOpenAutomation={vi.fn()} onOpenSettings={vi.fn()} />,
    ));
    await screen.findByTestId('auto8-bot-row-nightly');
    await user.click(screen.getByTestId('auto8-new-for-bot'));
    expect(screen.getByTestId('auto8-new')).toHaveTextContent('New for Dev Bot');
    expect(screen.getByTestId('auto8-new-fixed')).toHaveTextContent('Dev Bot');
    await user.type(screen.getByTestId('auto8-new-name'), 'Standup');
    await user.type(screen.getByTestId('auto8-new-prompt'), 'Post the standup.');
    await user.click(screen.getByTestId('auto8-new-save'));
    const created = await waitFor(() => SCHEDULES.find(entry => entry.name === 'Standup')!);
    expect(created.control_session_id).toBe('s-dev');
    expect(await screen.findByTestId(`auto8-bot-row-${created.id}`)).toBeInTheDocument();
  });
});

function seedRegistry() {
  connectors.addMcpEntry({ name: 'Team chat bridge', icon: 'chat', mcp: { transport: 'stdio', command: 'team-chat-mcp --stdio', envKeys: ['CHAT_TOKEN'], tools: ['send_message'] },
    health: { state: 'alive', checkedAt: Date.now() - 60_000, latencyMs: 42 } });
  connectors.addMcpEntry({ name: 'Linear', icon: 'list', mcp: { transport: 'http', url: 'http://127.0.0.1:7801/mcp', envKeys: [], tools: [] },
    health: { state: 'unreachable', checkedAt: Date.now(), error: 'ECONNREFUSED 127.0.0.1:7801', failedChecks: 3 } });
}

describe('Settings › Connectors & MCP (0.8 M7, mock 6)', () => {
  it('lists built-ins and the registry, merges inbound bindings by name and counts per-bot opt-outs (P2)', async () => {
    mockFetch(scheduleRoutes().handler);
    seedRegistry();
    connectors.configureConnectorsApi(connectors.createMockConnectorsApi());
    const links = { openBinding: vi.fn(), newInbound: vi.fn() };
    const user = userEvent.setup();
    render(inApp(<ConnectorsSettingsPage bots={BOTS} sessions={SESSIONS} links={links} />));
    const builtin = screen.getByTestId('conn8-group-builtin');
    expect(builtin).toHaveTextContent('Gian Built-in MCP');
    expect(builtin).toHaveTextContent('Browser UseBuilt-inMCP');
    expect(builtin).not.toHaveTextContent('Browser UseBuilt-inReserved');
    const bridge = await screen.findByTestId('conn8-row-team-chat-bridge');
    await waitFor(() => expect(bridge).toHaveTextContent('InboundMCP· 2 bots'));
    expect(screen.getByTestId('conn8-row-linear')).toHaveTextContent('Unreachable');
    expect(screen.getByTestId('conn8-row-inbound:ci webhooks')).toHaveTextContent('Inbound· 1 bot');
    expect(screen.getByTestId('conn8-coverage')).toHaveTextContent('2 local bots · 1 coding sessions · 4 MCPs');

    // The first registered entry opens; its MCP coverage has a switch per bot.
    const detail = screen.getByTestId('conn8-detail');
    expect(detail).toHaveAttribute('data-entry', 'team-chat-bridge');
    expect(within(detail).getByTestId('conn8-inbound')).toHaveTextContent('Dev Bot@mentions in #eng-alertsWake the bot');
    expect(within(detail).getByTestId('conn8-inbound')).toHaveTextContent('TriageAll direct messagesRecord only');
    await user.click(within(detail).getByTestId('conn8-optout-b-triage'));
    expect(within(detail).getByTestId('conn8-optout-b-triage')).toHaveAttribute('aria-checked', 'false');
    expect(within(detail).getByTestId('conn8-p2-note')).toHaveTextContent('Triage turned Team chat bridge off');
    expect(screen.getByTestId('conn8-coverage')).toHaveTextContent('1 bot opted out of 1');
    // Opt-outs are not stored anywhere.
    expect(JSON.stringify({ ...localStorage })).not.toContain('b-triage');

    await user.click(within(detail).getByTestId('conn8-bound-bind-1'));
    expect(links.openBinding).toHaveBeenCalledWith('b-dev', 'bind-1', 'Team chat bridge');

    await user.click(screen.getByTestId('conn8-row-linear'));
    expect(screen.getByTestId('conn8-diagnostics')).toHaveTextContent('ECONNREFUSED 127.0.0.1:7801');
    await user.click(screen.getByTestId('conn8-test'));
    expect(await screen.findByTestId('conn8-note')).toHaveTextContent('ECONNREFUSED 127.0.0.1:7801');
    await user.click(screen.getByTestId('conn8-row-team-chat-bridge'));
    await user.click(screen.getByTestId('conn8-test'));
    await waitFor(() => expect(screen.getByTestId('conn8-note')).toHaveTextContent(/send_message answered in \d+ ms/));
  });

  it('I3 when mounting/health/test are gated: registered MCPs read Configured, not mounted; Check and Test disabled', async () => {
    mockFetch(scheduleRoutes().handler);
    seedRegistry();
    connectors.configureConnectorsApi(connectors.createMockConnectorsApi({
      capabilities: { mount: false, health: false, test: false, optOuts: false, permissions: false },
    }));
    const user = userEvent.setup();
    render(inApp(<ConnectorsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openBinding: vi.fn(), newInbound: vi.fn() }} />));
    const coverage = screen.getByTestId('conn8-coverage');
    expect(coverage).toHaveAttribute('data-mounts', 'none');
    expect(coverage).toHaveTextContent('Registered MCPs are configured, not mounted yet');
    expect(coverage).toHaveTextContent('2 configured here. Agents get Gian Built-in MCP only');
    expect(coverage).not.toHaveTextContent('Auto-mounted');
    // The recorded "Unreachable" is not shown as if it were live.
    expect(screen.getByTestId('conn8-row-linear')).toHaveTextContent('Configured');
    expect(screen.getByTestId('conn8-row-linear')).not.toHaveTextContent('Unreachable');
    await user.click(screen.getByTestId('conn8-row-linear'));
    const detail = screen.getByTestId('conn8-detail');
    expect(detail).toHaveTextContent('Configured · not mounted');
    expect(within(detail).getByTestId('conn8-mcp-coverage')).toHaveAttribute('data-mounted', 'no');
    expect(within(detail).getByTestId('conn8-mcp-coverage')).toHaveTextContent('MCP · configured, not mounted yet');
    expect(within(detail).getByTestId('conn8-check')).toBeDisabled();
    expect(within(detail).getByTestId('conn8-test')).toBeDisabled();
    expect(within(detail).getByTestId('conn8-health-gated')).toHaveTextContent('need a newer Gian Host');
    expect(within(detail).queryByTestId('conn8-diagnostics')).toBeNull();
    // The built-in is mounted and checks locally.
    await user.click(screen.getByTestId('conn8-row-gian-builtin'));
    expect(screen.getByTestId('conn8-check')).toBeEnabled();
    expect(screen.getByTestId('conn8-test')).toBeDisabled();
    await user.click(screen.getByTestId('conn8-title-menu'));
    expect(await screen.findByRole('menuitem', { name: /Test/ })).toBeDisabled();
  });

  it('+ Add registers an MCP (names of env keys only) or hands Inbound to the token flow', async () => {
    connectors.configureConnectorsApi(connectors.createMockConnectorsApi({
      capabilities: { mount: false, health: false, test: false, optOuts: false, permissions: false },
    }));
    const router = scheduleRoutes();
    mockFetch(router.handler);
    const links = { openBinding: vi.fn(), newInbound: vi.fn() };
    const user = userEvent.setup();
    render(inApp(<ConnectorsSettingsPage bots={BOTS} sessions={SESSIONS} links={links} />));
    await user.click(screen.getByTestId('conn8-add-button'));
    const dialog = screen.getByTestId('conn8-add');
    expect(dialog).toHaveTextContent('It is saved as configured.');
    await user.click(within(dialog).getByTestId('conn8-add-save'));
    expect(within(dialog).getByTestId('conn8-add-error')).toHaveTextContent('Give it a name.');
    await user.type(within(dialog).getByTestId('conn8-add-name'), 'Sentry');
    await user.type(within(dialog).getByTestId('conn8-add-target'), 'sentry-mcp --stdio');
    await user.type(within(dialog).getByPlaceholderText('LINEAR_API_KEY'), 'SENTRY_TOKEN=abc123');
    await user.click(within(dialog).getByTestId('conn8-add-save'));
    const row = await screen.findByTestId('conn8-row-sentry');
    // Today's Host: saved as configured, no health claimed.
    expect(row).toHaveTextContent('Configured');
    await waitFor(() => expect(router.calls.some(call => call.method === 'POST' && call.url === '/api/connectors')).toBe(true));
    const registration = router.calls.find(call => call.method === 'POST' && call.url === '/api/connectors')!.body as { env_keys: string[] };
    expect(registration.env_keys).toContain('SENTRY_TOKEN');
    expect(JSON.stringify(registration)).not.toContain('abc123');
    expect(localStorage.getItem('gian.v08.mcpRegistry')).toBeNull();

    await user.click(screen.getByTestId('conn8-add-button'));
    const second = screen.getByTestId('conn8-add');
    await user.click(within(second).getByTestId('conn8-add-kind-inbound'));
    await user.type(within(second).getByTestId('conn8-add-name'), 'CI webhooks');
    await user.selectOptions(within(second).getByTestId('conn8-add-bot-select'), 'b-triage');
    await user.click(within(second).getByTestId('conn8-add-save'));
    expect(links.newInbound).toHaveBeenCalledWith('b-triage', 'CI webhooks');
  });
});

describe('Connectors with a mounting adapter (mock, M7.H1–2)', () => {
  it('+ Add checks health right away and counts the new MCP as mounted', async () => {
    connectors.configureConnectorsApi(connectors.createMockConnectorsApi());
    mockFetch(scheduleRoutes().handler);
    const user = userEvent.setup();
    render(inApp(<ConnectorsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openBinding: vi.fn(), newInbound: vi.fn() }} />));
    expect(screen.getByTestId('conn8-coverage')).toHaveAttribute('data-mounts', 'all');
    expect(screen.getByTestId('conn8-coverage')).toHaveTextContent('2 local bots · 1 coding sessions · 2 MCPs');
    await user.click(screen.getByTestId('conn8-add-button'));
    const dialog = screen.getByTestId('conn8-add');
    expect(dialog).toHaveTextContent('Health is checked right away.');
    await user.type(within(dialog).getByTestId('conn8-add-name'), 'Sentry');
    await user.type(within(dialog).getByTestId('conn8-add-target'), 'sentry-mcp --stdio');
    await user.click(within(dialog).getByTestId('conn8-add-save'));
    await waitFor(() => expect(screen.getByTestId('conn8-row-sentry')).toHaveTextContent('Alive'));
    expect(screen.getByTestId('conn8-coverage')).toHaveTextContent('3 MCPs');
    expect(screen.getByTestId('conn8-detail')).toHaveTextContent('Enabled');
  });
});

describe('Bot page › Connectors (0.8 M7, mock 4 --connectors)', () => {
  it('shows mounted MCPs with the opt-out on by default, inbound that wakes the bot, and Connect…', async () => {
    mockFetch(scheduleRoutes().handler);
    seedRegistry();
    connectors.configureConnectorsApi(connectors.createMockConnectorsApi());
    connectors.setMcpEnabled('linear', false);
    const links = { openBinding: vi.fn(), newInbound: vi.fn() };
    const onOpenSettings = vi.fn();
    const user = userEvent.setup();
    render(inApp(<BotConnectorsTab bot={dev} bots={BOTS} links={links} onOpenSettings={onOpenSettings} />));
    const mounted = screen.getByTestId('conn8-bot-mcp');
    expect(within(mounted).getByTestId('conn8-mount-gian-builtin')).toHaveTextContent('Always on');
    const optOut = within(mounted).getByTestId('conn8-bot-optout-team-chat-bridge');
    expect(optOut).toHaveAttribute('aria-checked', 'true');
    await user.click(optOut);
    await waitFor(() => expect(optOut).toHaveAttribute('aria-checked', 'false'));
    expect(connectors.isMcpOn('team-chat-bridge', 'b-dev')).toBe(false);
    expect(connectors.isMcpOn('team-chat-bridge', 'b-triage')).toBe(true);
    expect(within(mounted).getByTestId('conn8-mount-linear')).toHaveTextContent('Disabled for all');

    const inbound = screen.getByTestId('conn8-bot-inbound');
    await waitFor(() => expect(inbound).toHaveTextContent('CI webhooksFailed builds on mainWake the bot'));
    await user.click(screen.getByTestId('conn8-connect'));
    await user.click(await screen.findByRole('menuitem', { name: 'Add connector or MCP…' }));
    expect(screen.getByTestId('conn8-add')).toBeInTheDocument();
    await user.click(screen.getByTestId('conn8-add-kind-inbound'));
    expect(screen.getByTestId('conn8-add')).toHaveTextContent('Dev Bot');
    await user.keyboard('{Escape}');
    await user.click(screen.getByTestId('conn8-open-settings'));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it('when opt-outs are gated the per-bot opt-out is read-only with the reason', async () => {
    mockFetch(scheduleRoutes().handler);
    seedRegistry();
    connectors.configureConnectorsApi(connectors.createMockConnectorsApi({
      capabilities: { mount: false, health: false, test: false, optOuts: false, permissions: false },
    }));
    render(inApp(<BotConnectorsTab bot={dev} bots={BOTS} links={{ openBinding: vi.fn(), newInbound: vi.fn() }} onOpenSettings={vi.fn()} />));
    const optOut = screen.getByTestId('conn8-bot-optout-team-chat-bridge');
    expect(optOut).toBeDisabled();
    expect(optOut).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('conn8-bot-optout-gated')).toHaveTextContent('needs a newer Gian Host');
  });

  it('Connect… › Attach carries the connector into the issue flow (C7)', async () => {
    mockFetch(scheduleRoutes().handler);
    seedRegistry();
    const links = { openBinding: vi.fn(), newInbound: vi.fn() };
    const user = userEvent.setup();
    render(inApp(<BotConnectorsTab bot={triage} bots={BOTS} links={links} onOpenSettings={vi.fn()} />));
    await waitFor(() => expect(screen.getByTestId('conn8-bot-inbound')).toHaveTextContent('Team chat bridge'));
    await user.click(screen.getByTestId('conn8-connect'));
    await user.click(await screen.findByRole('menuitem', { name: 'Attach CI webhooks' }));
    expect(links.newInbound).toHaveBeenCalledWith('b-triage', 'CI webhooks');
  });
});

describe('Connector detail: Edit, Unbind, tools and permissions (0.8 S16, M7.6–8)', () => {
  it('Edit… changes the configuration in place; a name with inbound bindings stays locked', async () => {
    mockFetch(scheduleRoutes().handler);
    seedRegistry();
    const user = userEvent.setup();
    render(inApp(<ConnectorsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openBinding: vi.fn(), newInbound: vi.fn() }} />));
    await user.click(screen.getByTestId('conn8-row-linear'));
    await user.click(screen.getByTestId('conn8-title-menu'));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit…' }));
    const dialog = screen.getByTestId('conn8-edit');
    expect(dialog).toHaveTextContent('Edit Linear');
    expect(within(dialog).queryByTestId('conn8-add-kind-mcp')).toBeNull();
    expect(within(dialog).getByTestId('conn8-add-target')).toHaveValue('http://127.0.0.1:7801/mcp');
    await user.clear(within(dialog).getByTestId('conn8-add-target'));
    await user.type(within(dialog).getByTestId('conn8-add-target'), 'http://127.0.0.1:7900/mcp');
    await user.type(within(dialog).getByTestId('conn8-edit-description'), 'Issues and cycles');
    await user.click(within(dialog).getByTestId('conn8-add-save'));
    expect(screen.queryByTestId('conn8-edit')).toBeNull();
    const detail = screen.getByTestId('conn8-detail');
    expect(detail).toHaveAttribute('data-entry', 'linear');
    expect(detail).toHaveTextContent('Issues and cycles');
    expect(within(detail).getByTestId('conn8-config')).toHaveTextContent('http://127.0.0.1:7900/mcp');

    await user.click(screen.getByTestId('conn8-row-team-chat-bridge'));
    await user.click(screen.getByTestId('conn8-title-menu'));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit…' }));
    const locked = screen.getByTestId('conn8-edit');
    expect(within(locked).getByTestId('conn8-add-name')).toHaveAttribute('readonly');
    expect(locked).toHaveTextContent('find this connector by its name');
  });

  it('Unbind revokes one bot\'s binding through the Host and leaves the others; Add bot carries the connector', async () => {
    seedRegistry();
    const router = scheduleRoutes();
    mockFetch(router.handler);
    const links = { openBinding: vi.fn(), newInbound: vi.fn() };
    const user = userEvent.setup();
    render(inApp(<ConnectorsSettingsPage bots={BOTS} sessions={SESSIONS} links={links} />));
    const inbound = await screen.findByTestId('conn8-inbound');
    await waitFor(() => expect(within(inbound).getByTestId('conn8-binding-bind-3')).toBeInTheDocument());
    await user.click(within(inbound).getByRole('button', { name: 'Unbind Triage' }));
    await waitFor(() => expect(router.calls.some(call => call.method === 'POST' && call.url === '/api/pa/bots/b-triage/connectors/bind-3/revoke')).toBe(true));
    expect(router.calls.some(call => call.url.includes('bind-1/revoke'))).toBe(false);
    await waitFor(() => expect(feedback.toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success', message: 'Unbound Triage from Team chat bridge.' })));
    // Opening a binding is the row itself.
    await user.click(within(inbound).getByTestId('conn8-bound-bind-1'));
    expect(links.openBinding).toHaveBeenCalledWith('b-dev', 'bind-1', 'Team chat bridge');
  });

  it('tools and permissions: configured names when gated, per-tool permissions when enabled', async () => {
    mockFetch(scheduleRoutes().handler);
    seedRegistry();
    connectors.configureConnectorsApi(connectors.createMockConnectorsApi({
      capabilities: { mount: false, health: false, test: false, optOuts: false, permissions: false },
    }));
    const { unmount } = render(inApp(<ConnectorsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openBinding: vi.fn(), newInbound: vi.fn() }} />));
    expect(screen.getByTestId('conn8-perm-summary')).toHaveTextContent('1 tool named in its configuration');
    expect(screen.getByTestId('conn8-perm-gated')).toHaveTextContent('Per-tool permissions need a newer Gian Host');
    unmount();

    connectors.configureConnectorsApi(connectors.createMockConnectorsApi());
    const user = userEvent.setup();
    render(inApp(<ConnectorsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openBinding: vi.fn(), newInbound: vi.fn() }} />));
    await waitFor(() => expect(screen.getByTestId('conn8-perm-summary')).toHaveTextContent('1 tool · 1 ask first'));
    expect(screen.getByTestId('conn8-permissions')).toHaveTextContent('send_messageAsks first');
    expect(screen.queryByTestId('conn8-perm-gated')).toBeNull();
    await user.click(screen.getByTestId('conn8-row-gian-builtin'));
    await waitFor(() => expect(screen.getByTestId('conn8-perm-summary')).toHaveTextContent('8 tools · 8 allowed'));
  });

  it('routes production host automation and connector writes through registered UI operations', async () => {
    const requests: Array<{ method: string; url: string; body: string | null; idempotencyKey: string | null }> = [];
    mockFetch(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      requests.push({
        method,
        url,
        body: typeof init?.body === 'string' ? init.body : null,
        idempotencyKey: headers.get('Idempotency-Key'),
      });
      if (method === 'POST' && url === '/api/schedules') {
        return jsonResponse(makeSchedule({ id: 'sched-created', name: 'Ops check', control_session_id: 's-dev' }));
      }
      if (method === 'DELETE' && url === '/api/schedules/sched-created') {
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE' && url === '/api/schedules/sched-fail') {
        return jsonResponse({ error: { message: 'Schedule locked' } }, 409);
      }
      if (method === 'POST' && url === '/api/connectors/linear/health') {
        return jsonResponse({ state: 'alive', latencyMs: 14, checkedAt: 12345 });
      }
      if (method === 'POST' && url === '/api/connectors/linear/test') {
        return jsonResponse({ ok: true, message: 'Linear OK' });
      }
      if (method === 'PUT' && url === '/api/pa/bots/b-dev/mcp-opt-outs') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    });

    const hostAutomations = adapter.createHostAutomationsApi();
    const created = await hostAutomations.create({
      name: 'Ops check',
      prompt: 'Check status',
      trigger: { kind: 'cron', expression: '0 9 * * *' },
      timezone: 'UTC',
      misfirePolicy: 'run_once',
      target: { kind: 'bot', botId: 'b-dev', sessionId: 's-dev' },
    });
    expect(created.id).toBe('sched-created');
    await hostAutomations.remove('sched-created', 1);
    await expect(hostAutomations.remove('sched-fail', 1)).rejects.toThrow('Schedule locked');

    const hostConnectors = connectors.createHostConnectorsApi();
    const health = await hostConnectors.checkHealth('linear');
    expect(health).toEqual({ state: 'alive', latencyMs: 14, checkedAt: 12345 });
    const testResult = await hostConnectors.test('linear');
    expect(testResult).toEqual({ ok: true, message: 'Linear OK' });
    await hostConnectors.setOptOut('linear', 'b-dev', false);

    expect(requests.map(r => `${r.method} ${r.url}`)).toEqual([
      'POST /api/schedules',
      'DELETE /api/schedules/sched-created',
      'DELETE /api/schedules/sched-fail',
      'POST /api/connectors/linear/health',
      'POST /api/connectors/linear/test',
      'PUT /api/pa/bots/b-dev/mcp-opt-outs',
    ]);
    expect(requests[0].idempotencyKey).toBeTruthy();
    expect(requests[1].idempotencyKey).toBeTruthy();
  });
});
