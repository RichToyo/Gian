/**
 * 0.8 Bots & Sessions (M5, mock 4): the sidebar (status labels, Workers,
 * repo folders, the "?" icon fix, the needs-you badge), the bot page tabs,
 * the `.botpane`, the Gear sheet and Workers in the main pane. The bots
 * store is mocked: nothing reaches the network.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { PaBotActivityView, Session } from '@gian/shared';
import type { BotDetail, BotView } from '../src/bots/bots-client.js';
import { ConnectorsHost, connectorsFetch } from './fixtures/connectors-host.js';
import { mockFetch } from './setup.js';

const activity: PaBotActivityView = {
  botId: 'b1',
  activity: 'working',
  counts: { working: 1, needsYou: 1, watching: 2 },
  needsYou: [{ kind: 'ask', id: 'ask1', title: 'Close #1190 as superseded?', detail: 'Asked in Thread · #release', options: ['Close #1190', 'Keep it open'], at: 1, taskId: null, sessionId: null, interactionId: null }],
  working: [{ id: 't1', botId: 'b1', title: 'Ship acme-web 0.8.0-beta', goal: '', state: 'working', startedAt: 1, updatedAt: 2, finishedAt: null, startedBy: 'owner', currentStep: { index: 6, total: 8, title: '5 of 8 checks done' }, workers: { active: 1, total: 2 } }],
  watching: [
    { kind: 'automation', id: 'a1', title: 'Nightly e2e', detail: 'Every day at 02:00', status: 'active', lastFiredAt: null, nextRunAt: null },
    { kind: 'connector', id: 'c1', title: 'CI webhooks', detail: 'Wakes the bot', status: 'active', lastFiredAt: null, nextRunAt: null },
  ],
  done: Array.from({ length: 6 }, (_, i) => ({
    id: String(i), title: 'Finished ' + i, finishedAt: 1000 + i, startedBy: 'owner', workers: { total: 0 },
  })),
  memoryUpdatedAt: null,
  context: null,
} as unknown as PaBotActivityView;

vi.mock('../src/operations/use-operations.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/operations/use-operations.js')>(),
  useOperationDispatch: () => vi.fn(),
}));
vi.mock('../src/bots/bots-store.js', () => ({
  useBotActivity: () => activity,
  useBotDetail: () => null,
  useBotAgentName: () => 'Claude Code',
  useBotAgents: () => [],
  useBotHistory: () => [],
  putBot: vi.fn(),
  invalidateBot: vi.fn(),
  refreshBot: vi.fn(async () => {}),
  refreshBots: vi.fn(async () => {}),
  refreshBotActivity: vi.fn(async () => {}),
}));

const { MenuProvider } = await import('../src/ui/index.js');
const { LocaleProvider } = await import('../src/i18n/index.js');
const { BotsSidebar, botStatus, botsNeedsYouCount, sessionLogo, ago } = await import('../src/botsv8/BotsSidebar.js');
const { BotPage } = await import('../src/botsv8/BotPage.js');
const { buildSidebar } = await import('../src/conversations/sidebar-model.js');
const { turnSource } = await import('../src/botsv8/bot-adapter.js');
const { setBotWorker, botWorker, __resetBotWorkersForTest } = await import('../src/botsv8/bot-worker.js');
const { openBotSettings, botSide, setBotSide, __resetBotSidesForTests } = await import('../src/botsv8/bot-side.js');

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider>;
}

const bot = {
  id: 'b1', name: 'Dev Bot', instructions: 'Ship carefully.', agentId: 'cc', modelId: null, effort: null, createdAt: 1,
  sessionId: 's-bot', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null,
  activity: 'working', unseenMessages: 0, activeWorkers: 1, openAsks: 1, openWorkItems: 1, allowExternalChannels: false,
} as unknown as BotView;

function session(id: string, extra: Partial<Session> = {}): Session {
  return {
    id, name: `Session ${id}`, executor: 'codex', status: 'idle', unread: 0, archived: 0, type: 'chat', workspace_id: 'w1', updated_at: '2026-12-12T10:00:00Z',
    created_at: '2026-12-12T09:00:00Z', ...extra,
  } as unknown as Session;
}

describe('Bots sidebar (0.8 M5)', () => {
  it('falls back to the executor for a session icon (the "?" fix)', () => {
    expect(sessionLogo({ proxy_plugin_id: null, executor: 'codex' } as never)).toBe('codex');
    expect(sessionLogo({ proxy_plugin_id: 'claude-code', executor: 'cc' } as never)).toBe('claude-code');
  });

  it('labels bots Running, Needs you or Paused, never Idle', () => {
    // v0.8.5: a paused bot's question first; the row "Needs you" leads to it.
    expect(botStatus({ paused: true, needsYou: 1, busy: true })).toBe('needs');
    expect(botStatus({ paused: true, needsYou: 0, busy: true })).toBe('paused');
    expect(botStatus({ paused: true, needsYou: 0, busy: true, chat: { status: 'error' } as Session })).toBe('failed');
    expect(botStatus({ paused: false, needsYou: 2, busy: true })).toBe('needs');
    expect(botStatus({ paused: false, needsYou: 0, busy: true })).toBe('running');
    expect(botStatus({ paused: false, needsYou: 0, busy: false })).toBeNull();
    expect(ago('2026-12-12T10:00:00Z', Date.parse('2026-12-12T10:02:00Z'))).toBe('2m');
    expect(ago('2026-12-11T10:00:00Z', Date.parse('2026-12-12T10:00:00Z'))).toBe('1d');
  });

  it('counts what needs you for the Bots badge', () => {
    expect(botsNeedsYouCount([bot], [])).toBe(1);
    expect(botsNeedsYouCount([{ ...bot, openAsks: 0 }], [])).toBe(0);
  });

  it('shows the filters, bot rows of one line, Workers, and collapsible Sessions group with repo folders', async () => {
    localStorage.clear();
    const user = userEvent.setup();
    const model = buildSidebar({
      bots: [bot],
      sessions: [session('s1'), session('s2', { proxy_plugin_id: 'claude-code' } as Partial<Session>), session('w9', { status: 'running' } as Partial<Session>)],
      workspaces: [{ id: 'w1', name: 'acme-web' }],
      workers: [{ botId: 'b1', sessionId: 'w9', title: 'Fix flaky checkout test', status: 'working' } as never],
    });
    const openBot = vi.fn();
    const openWorker = vi.fn();
    render(inApp(
      <BotsSidebar model={model} filter="all" onFilter={vi.fn()} activeKey={null} history={[]}
                   actions={{ openBot, openWorker, openSession: vi.fn() }} />,
    ));
    expect(within(screen.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent?.replace(/\d+$/, ''))).toEqual(['All', 'Running', 'Unread', 'Needs you']);
    const row = screen.getByTestId('bots8-bot:b1:open');
    expect(row).toHaveTextContent('Dev Bot');
    expect(row).toHaveAccessibleDescription('Running · Claude Code · 1 Worker');
    expect(row).toHaveAttribute('data-tip', 'Dev Bot\nRunning · Claude Code · 1 Worker');
    expect(within(row).getByTestId('row-sign')).toHaveAttribute('data-kind', 'needs');
    const fold = screen.getByTestId('bots8-bot:b1:fold');
    expect(fold.tagName).toBe('BUTTON');
    expect(fold).toHaveAttribute('type', 'button');
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    await user.click(fold);
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    expect(openBot).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('bots8-worker:w9'));
    expect(openWorker).toHaveBeenCalledWith('w9', 'b1');
    await user.click(within(row).getByText('Dev Bot'));
    expect(openBot).toHaveBeenCalledWith('b1');
    expect(screen.getByTestId('bots8-repo:w1').querySelector('[aria-description="Repo · 2 chats"]')).toBeInTheDocument();
    const sessionsToggle = screen.getByTestId('bots8-sessions-toggle');
    expect(sessionsToggle).toHaveTextContent('Sessions');
    expect(sessionsToggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(sessionsToggle);
    expect(sessionsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('bots8-repo:w1')).toBeNull();
    await user.click(sessionsToggle);
    expect(screen.getByTestId('bots8-repo:w1').querySelector('[aria-description="Repo · 2 chats"]')).toBeInTheDocument();
  });
});

describe('bot page (0.8 M5, mock 4)', () => {
  const detail = {
    bot, workItems: [], followups: [], asks: [], interactions: [], automations: [], history: [],
    events: [
      { id: 'e1', botId: 'b1', jobId: null, source: 'user', kind: 'message', key: 'k1', payload: {}, wake: true, state: 'done', error: null, createdAt: 1, seenAt: 1, delivery: 'seen' },
      { id: 'e2', botId: 'b1', jobId: null, source: 'user', kind: 'message', key: 'k2', payload: { channelName: 'release', threadRootId: 'r1' }, wake: true, state: 'done', error: null, createdAt: 2, seenAt: 2, delivery: 'seen' },
    ],
    workers: [{ id: 'wk1', jobId: 'j1', sessionId: 'w9', title: 'Fix flaky checkout test', agentId: null, modelId: null, effort: null, reason: 'Waiting for the iframe', status: 'active', createdAt: 1, updatedAt: 2 }],
  } as unknown as BotDetail;

  it.each([['now', 'task'], ['history', 'task'], ['upcoming', 'plugin']])('migrates %s and persists new selections', (old, tab) => {
    localStorage.setItem('gian.bot-side:legacy', old);
    expect(botSide('legacy')).toBe(tab);
    setBotSide('legacy', 'memory');
    __resetBotSidesForTests();
    expect(botSide('legacy')).toBe('memory');
  });

  it('has what its row in the sidebar no longer says: the Agent, and why it cannot talk', () => {
    const actions = { openDm: vi.fn(), openMemory: vi.fn(), openSession: vi.fn(), editInstructions: vi.fn(), pause: vi.fn(), delete: vi.fn() };
    const show = (over: Partial<typeof bot>) => inApp(<BotPage bot={{ ...bot, ...over }} detail={detail} workspaceName={null} activity={<p>its conversation</p>} renderWorker={() => null} actions={actions} />);
    const { rerender } = render(show({}));
    expect(screen.getByTestId('bot-kind')).toHaveTextContent('Local bot · Claude Code');
    expect(screen.queryByTestId('bot-reason')).toBeNull();
    rerender(show({ sessionId: null, conversationError: 'Choose a workspace first' }));
    expect(screen.getByTestId('bot-reason')).toHaveTextContent('Choose a workspace first');
    expect(screen.queryByText('its conversation')).toBeNull();
    rerender(show({ sessionId: null, conversationError: 'An old error', agentCanRunBots: 'no' }));
    expect(screen.getByTestId('bot-reason')).toHaveTextContent("Can't run bots: this Agent doesn't provide Gian tools.");
    // Neither: it is being set up.
    rerender(show({ sessionId: null, conversationError: null }));
    expect(screen.queryByTestId('bot-reason')).toBeNull();
    expect(screen.getByTestId('bot-activity-skeleton')).toBeInTheDocument();
  });

  function page(extra: Partial<Parameters<typeof BotPage>[0]['actions']> = {}) {
    localStorage.removeItem('gian.bot-side:b1');
    const actions = { openDm: vi.fn(), openMemory: vi.fn(), openSession: vi.fn(), editInstructions: vi.fn(), pause: vi.fn(), delete: vi.fn(), ...extra };
    render(inApp(
      <BotPage bot={bot} detail={detail} workspaceName="acme-web" activity={<div data-testid="stream">stream</div>}
               renderWorker={id => <div data-testid={`session-${id}`}>worker {id}</div>} actions={actions} />,
    ));
    return actions;
  }

  it('has its conversation, its tabs with Tasks open beside it, and its menu under the name', async () => {
    const user = userEvent.setup();
    const actions = page();
    expect(screen.getByTestId('stream')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-sources')).toBeNull();
    expect(screen.queryByTestId('bot-tab-activity-button')).toBeNull();
    expect(screen.queryByTestId('bot-tab-automations-button')).toBeNull();
    expect(screen.queryByTestId('bot-tab-connectors-button')).toBeNull();
    expect(screen.getByTestId('bot-side-tab-task')).toHaveAttribute('aria-pressed', 'true');
    // The needs-you count rides on the tab Tasks (G-05).
    expect(screen.getByTestId('bot-side-tab-task')).toHaveTextContent(/^Tasks1/);
    expect(within(screen.getByTestId('bot-side-tab-task')).getByTestId('bot-side-tab-task-needs')).toHaveTextContent('1');
    expect(within(screen.getByTestId('botpane')).queryByTestId('botpane-connectors')).toBeNull();
    await user.click(screen.getByTestId('bot-side-tab-plugin'));
    expect(within(screen.getByTestId('botpane')).getByTestId('botpane-connectors')).toHaveTextContent('CI webhooks');
    expect(within(screen.getByTestId('botpane')).getByTestId('botpane-automations')).toHaveTextContent('Nightly e2e');
    await user.click(screen.getByTestId('bot-title-menu'));
    const menu = screen.getByTestId('context-menu');
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(expect.arrayContaining([
      'Bot settings…', 'Open memory', 'Open DM in IM', 'Hide bot sidebar', 'Copy name', 'Pause bot', 'Delete bot…',
    ]));
    await user.click(within(menu).getByText('Open DM in IM'));
    expect(actions.openDm).toHaveBeenCalled();
  });

  it('shows its current work, what waits on you, and its Workers, which open beside its conversation', async () => {
    const user = userEvent.setup();
    page();
    const pane = screen.getByTestId('botpane');
    expect(within(pane).getByText('Finished 5')).toBeInTheDocument();
    expect(within(pane).queryByText('Finished 0')).toBeNull();
    await user.click(within(pane).getByRole('button', { name: 'Show all (6)' }));
    expect(within(pane).getByText('Finished 0')).toBeInTheDocument();
    expect(pane).toHaveTextContent(/Needs attention.*In progress.*Completed/);
    expect(within(pane).getByTestId('botpane-current')).toHaveTextContent('Ship acme-web 0.8.0-beta');
    expect(within(pane).getByTestId('botpane-ask-ask1')).toHaveTextContent('Close #1190 as superseded?');
    await user.click(within(within(pane).getByTestId('botpane-worker-w9')).getByRole('button', { name: /Fix flaky checkout test/ }));
    expect(screen.getByTestId('bot-worker')).toContainElement(screen.getByTestId('session-w9'));
    expect(screen.getByTestId('bot-worker-title')).toHaveTextContent('Fix flaky checkout test');
    expect(screen.getByTestId('stream')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to Tasks' }));
    expect(screen.getByTestId('botpane-current')).toBeInTheDocument();
    await user.click(screen.getByTestId('bot-side-tab-plugin'));
    expect(screen.getByTestId('botpane')).toHaveTextContent('Nightly e2e');
    expect(screen.getByTestId('botpane')).toHaveTextContent('CI webhooks');
  });

  it('shows the Worker a sidebar row opened through the bot, and ← Back clears it (M5.10)', async () => {
    const user = userEvent.setup();
    __resetBotWorkersForTest();
    setBotWorker('b1', 'w9');
    page();
    expect(screen.getByTestId('bot-worker')).toContainElement(screen.getByTestId('session-w9'));
    expect(screen.getByTestId('stream')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to Tasks' }));
    expect(botWorker('b1')).toBeNull();
    __resetBotWorkersForTest();
  });

  it('opens Bot settings in the right pane; their Connectors block is a read-only summary that links to Settings Connectors', async () => {
    const user = userEvent.setup();
    const openConnectorsSettings = vi.fn();
    mockFetch(connectorsFetch(new ConnectorsHost()));
    const actions = page({ openConnectorsSettings });
    await user.click(screen.getByTestId('bot-side-tab-settings'));
    const gear = screen.getByTestId('gear-sheet');
    // The same pane as the bot's other tabs, with its title and Close.
    const side = screen.getByTestId('bot-side');
    expect(side).toContainElement(gear);
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Settings');
    expect(screen.getByTestId('bot-side-tab-settings')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('gear-close')).toBeNull();
    expect(within(gear).getByTestId('gear-instructions')).toHaveTextContent('Ship carefully.');
    const connectors = within(gear).getByTestId('gear-connectors');
    await waitFor(() => expect(within(connectors).getByTestId('gear-mcp-summary')).toHaveTextContent('Gian Built-in MCPHealthyAlways on'));
    expect(connectors).toHaveTextContent('CI webhooks · Wakes the bot');
    expect(within(connectors).queryByRole('switch')).toBeNull();
    await user.click(within(gear).getByTestId('gear-delete'));
    expect(actions.delete).toHaveBeenCalled();
    await user.click(within(gear).getByTestId('gear-open-connectors'));
    expect(screen.queryByTestId('gear-sheet')).toBeNull();
    expect(screen.getByTestId('botpane')).toBeInTheDocument();
    expect(openConnectorsSettings).toHaveBeenCalledTimes(1);
  });

  it('routes every Bot settings entry point to the right pane and toggles it from the tabs', async () => {
    const user = userEvent.setup();
    page();
    // Title menu "Bot settings…" opens the Settings panel in the same pane.
    await user.click(screen.getByTestId('bot-title-menu'));
    await user.click(within(screen.getByTestId('context-menu')).getByText('Bot settings…'));
    expect(screen.getByTestId('bot-side')).toContainElement(screen.getByTestId('gear-sheet'));
    // Clicking the active Settings entry again closes the sidebar.
    await user.click(screen.getByTestId('bot-side-tab-settings'));
    expect(screen.queryByTestId('bot-side')).toBeNull();
    expect(screen.getByTestId('bot-side-tab-settings')).toHaveAttribute('aria-pressed', 'false');
    // An external entry point (openBotSettings) opens it too.
    act(() => openBotSettings('b1'));
    expect(screen.getByTestId('gear-sheet')).toBeInTheDocument();
    // "Show bot sidebar" from the title menu reopens the last bot view.
    await user.click(screen.getByTestId('bot-side-close'));
    await user.click(screen.getByTestId('bot-title-menu'));
    await user.click(within(screen.getByTestId('context-menu')).getByText('Show bot sidebar'));
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Tasks');
  });

  it('reads turn sources from bot events (stub until the Host sends them)', () => {
    expect(turnSource({ source: 'user', payload: {} })).toEqual({ kind: 'dm' });
    expect(turnSource({ source: 'user', payload: { channelName: 'release' } })).toEqual({ kind: 'channel', name: 'release' });
    expect(turnSource({ source: 'timer', payload: {} })).toEqual({ kind: 'automation', name: null });
    expect(turnSource({ source: 'bot', payload: {} })).toEqual({ kind: 'workbench' });
  });
});
