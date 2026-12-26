/**
 * 0.8 Automations (M6): the Settings overview (mock 5), a bot's tab (mock 4
 * `--automations`), C5 time zone, C6 Delete. Every request goes to an in-test
 * fetch router; nothing leaves the process. Connectors are in
 * connectors-page.test.tsx, connectors-add.test.tsx and connectors8-host.test.tsx.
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
const adapter = await import('../src/automations8/automations-adapter.js');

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
  return createFetchRouter([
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
});
afterEach(() => {
  adapter.__resetAutomationsAdapterForTests();
});

describe('Settings › Automations (0.8 M6, mock 5)', () => {
  it('loads the rest of a long list and of the runs, and tries again after an error', async () => {
    const answers = [
      () => jsonResponse({ error: 'offline' }, 500),
      () => jsonResponse({ schedules: BASE_SCHEDULES.slice(0, 1), next_cursor: 'c1' }),
      () => jsonResponse({ schedules: BASE_SCHEDULES.slice(1, 2), next_cursor: null }),
    ];
    const asked: string[] = [];
    const rest = scheduleRoutes().handler;
    mockFetch(async (input, init) => {
      const url = String(input);
      if (!url.startsWith('/api/schedules?')) return rest(input, init);
      asked.push(url);
      return answers[Math.min(asked.length, answers.length) - 1]!();
    });
    const user = userEvent.setup();
    render(inApp(<AutomationsSettingsPage bots={BOTS} sessions={SESSIONS} links={{ openRun: vi.fn(), openTarget: vi.fn() }} />));
    await user.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' }));
    await screen.findByTestId(`auto8-row-${BASE_SCHEDULES[0]!.id}`);
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getByTestId('auto8-load-more'));
    await screen.findByTestId(`auto8-row-${BASE_SCHEDULES[1]!.id}`);
    expect(asked.at(-1)).toContain('cursor=c1');
    expect(screen.getByTestId(`auto8-row-${BASE_SCHEDULES[0]!.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId('auto8-load-more')).toBeNull();
  });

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

describe('Writing through the Host', () => {
  it('creates and deletes automations as registered UI operations', async () => {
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

    expect(requests.map(r => `${r.method} ${r.url}`)).toEqual([
      'POST /api/schedules',
      'DELETE /api/schedules/sched-created',
      'DELETE /api/schedules/sched-fail',
    ]);
    expect(requests[0].idempotencyKey).toBeTruthy();
    expect(requests[1].idempotencyKey).toBeTruthy();
  });
});
