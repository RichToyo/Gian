// 0.7.4 sidebar (SPEC §A, B2 "Busy semantics", amendment 4): Channels /
// Bots / Sessions, the Active / Unread / Needs you filters, Workers under
// their bot, Sessions without Workers, and the inert group slots. Owner
// feedback 2026-12-08: Later always offered, collapsible sections that stay
// collapsed, and the Threads entry at the top.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import type { Session } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationSidebar, type SidebarActions } from '../src/conversations/ConversationSidebar.js';
import { GroupSlotsContext, INERT_GROUP_SLOTS } from '../src/conversations/group-slots.js';
import { SIDEBAR_FILTERS, applySidebarFilter, botBusy, buildSidebar, type SidebarFilter } from '../src/conversations/sidebar-model.js';
import { SECTIONS_COLLAPSED_KEY } from '../src/conversations/section-collapse.js';
import { MESSAGES_FILTERS } from '../src/presentation/messages-inbox.js';
import { activeRows, filterRows, isBotBusy } from '../src/presentation/messages-inbox.js';

function bot(id: string, extra: Partial<BotView> = {}): BotView {
  return {
    id, name: id[0]!.toUpperCase() + id.slice(1), instructions: '', agentId: 'agent', modelId: null, effort: null, createdAt: 0,
    sessionId: `chat-${id}`, workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null,
    deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0, ...extra,
  };
}

function session(id: string, extra: Partial<Session> = {}): Session {
  return { id, name: id, status: 'idle', archived: 0, type: 'chat', unread: 0, workspace_id: null, task_id: null,
    updated_at: '2026-12-08T09:00:00.000Z', created_at: '2026-12-08T08:00:00.000Z', ...extra } as unknown as Session;
}

const scene = conversationScene();
const dm = conversationScene().dm;
const directory = [scene.directory.items[0]!, dm.directory.items[0]!];
const workers = scene.task.workers;
const bots = [bot('inbox'), bot('review', { activity: 'working' }), bot('idle-bot')];
const sessions = [
  ...bots.map(item => session(item.sessionId!)),
  session('worker', { status: 'pending', created_by_session_id: 'chat-inbox' }),
  session('spawned', { status: 'running', created_by_session_id: 'chat-idle-bot', workspace_id: 'acme' }),
  session('cart', { status: 'running', workspace_id: 'acme' }),
  session('notes', { status: 'done', unread: 1, workspace_id: 'acme' }),
  session('deploy', { status: 'pending', workspace_id: 'gian' }),
  session('quiet', { status: 'running', quiet_for_owner: true }),
];
const workspaces = [{ id: 'acme', name: 'acme-web' }, { id: 'gian', name: 'gian-app' }];
const model = () => buildSidebar({ directory, bots, sessions, workspaces, workers });

describe('sidebar model', () => {
  it('lists channels, one row per bot with its DM and Workers, and only the owner\'s own sessions by repo', () => {
    const m = model();
    expect(m.channels.map(row => row.entry.channelId)).toEqual(['build']);
    const inbox = m.bots.find(row => row.bot.id === 'inbox')!;
    expect(inbox.dm?.channelId).toBe('inbox-dm');
    expect(inbox.workers.map(worker => worker.sessionId)).toEqual(['worker']);
    // A bot without task projections still lists the sessions it started.
    expect(m.bots.find(row => row.bot.id === 'idle-bot')!.workers.map(worker => worker.sessionId)).toEqual(['spawned']);
    const listed = m.sessions.flatMap(group => group.sessions.map(row => row.session.id));
    expect(listed).toEqual(['cart', 'notes', 'deploy']);
    for (const id of ['worker', 'spawned', 'chat-inbox', 'quiet']) expect(listed).not.toContain(id);
    expect(m.sessions.map(group => group.repo?.name)).toEqual(['acme-web', 'gian-app']);
  });

  it('derives busy from an active turn or a working Worker only', () => {
    expect(botBusy(bot('a', { activity: 'working' }), 0)).toEqual({ busy: true, replying: true });
    expect(botBusy(bot('a', { activeWorkers: 1 }), 0)).toEqual({ busy: true, replying: false });
    expect(botBusy(bot('a'), 1).busy).toBe(true);
    // A waiting approval, queued work or a finished Worker alone is not busy.
    expect(botBusy(bot('a', { openAsks: 1, openWorkItems: 3, activity: 'needs_you' }), 0).busy).toBe(false);
    expect(botBusy(bot('a', { activity: 'working', pausedAt: 1 }), 1).busy).toBe(false);
    // The fixture's Worker is waiting on an approval: Inbox is not busy.
    expect(model().bots.find(row => row.bot.id === 'inbox')!.busy).toBe(false);
  });

  it('filters: Active hides channels; Unread and Needs you keep the matching conversations', () => {
    const m = model();
    const keys = (filter: SidebarFilter) => {
      const shown = applySidebarFilter(m, filter);
      return [...shown.channels.map(row => row.key), ...shown.bots.map(row => row.key),
        ...shown.sessions.flatMap(group => group.sessions.map(row => row.key))];
    };
    expect(keys('active')).toEqual(['bot:review', 'bot:idle-bot', 'session:cart']);
    expect(keys('unread')).toEqual(['channel:build', 'bot:inbox', 'session:notes']);
    // A waiting approval needs the owner even while nobody runs; Inbox's DM waits on nothing.
    expect(keys('needs')).toEqual(['channel:build', 'session:deploy']);
    expect(m.counts).toEqual({ active: 3, unread: 3, needs: 2, later: 0 });
    // Active keeps only working Workers under a busy bot.
    expect(applySidebarFilter(m, 'active').bots.find(row => row.bot.id === 'idle-bot')!.workers.map(w => w.sessionId)).toEqual(['spawned']);
  });

  it('does not count the conversation open now as unread', () => {
    const m = buildSidebar({ directory, bots, sessions, workspaces, workers, activeKey: 'channel:inbox-dm' });
    expect(m.bots.find(row => row.bot.id === 'inbox')!.unread).toBe(0);
    expect(m.channels[0]!.unread).toBe(2);
  });

  it('keeps the production Messages list on the same busy rule (Active filter)', () => {
    expect(isBotBusy(bot('a', { activity: 'working' }))).toBe(true);
    expect(isBotBusy(bot('a', { openAsks: 2, activity: 'needs_you' }))).toBe(false);
    const ids = activeRows(sessions, bots).map(row => row.id);
    expect(ids).toContain('chat-review');
    expect(ids).toContain('cart');
    // A busy Worker stays under its bot; quiet sessions are never listed.
    expect(ids).not.toContain('spawned');
    expect(ids).not.toContain('quiet');
    expect(filterRows('active', sessions, bots).map(row => row.id)).toEqual(ids);
  });
});

describe('ConversationSidebar', () => {
  beforeEach(() => { localStorage.clear(); });

  function renderSidebar(filter: SidebarFilter = 'all', actions: Partial<SidebarActions> = {},
    extra: Partial<Parameters<typeof ConversationSidebar>[0]> = {}) {
    const onFilter = vi.fn();
    const all: SidebarActions = {
      openChannel: vi.fn(), openBot: vi.fn(), openWorker: vi.fn(), openSession: vi.fn(),
      addBot: vi.fn(), removeBot: vi.fn(), openBotSettings: vi.fn(), ...actions,
    };
    const view = render(<LocaleProvider><ConversationSidebar model={model()} filter={filter} onFilter={onFilter} activeKey={null} actions={all} {...extra} /></LocaleProvider>);
    return { onFilter, actions: all, view };
  }

  it('shows the three groups and opens a channel, a bot DM, a Worker and a session', () => {
    const { actions } = renderSidebar();
    expect(screen.getByTestId('section-channels')).toHaveTextContent('Channels');
    expect(screen.getByTestId('section-bots')).toHaveTextContent('Bots');
    expect(screen.getByTestId('section-sessions')).toHaveTextContent('Sessions');
    fireEvent.click(screen.getByTestId('channel:build'));
    expect(actions.openChannel).toHaveBeenCalledWith('build');
    fireEvent.click(screen.getByTestId('bot:inbox:open'));
    expect(actions.openBot).toHaveBeenCalledWith('inbox');
    // Folded until opened, then the Worker row opens its read-only conversation.
    expect(screen.queryByTestId('worker:worker')).toBeNull();
    fireEvent.click(screen.getByTestId('bot:inbox:fold'));
    expect(screen.getByTestId('bot:inbox:fold')).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByTestId('worker:worker'));
    expect(actions.openWorker).toHaveBeenCalledWith('worker', 'inbox');
    fireEvent.click(screen.getByTestId('session:cart'));
    expect(actions.openSession).toHaveBeenCalledWith('cart');
    // Workers are never listed under Sessions.
    expect(within(screen.getByTestId('section-sessions')).queryByText('worker')).toBeNull();
  });

  it('adds and removes bots from the Bots group', () => {
    const { actions } = renderSidebar();
    fireEvent.click(screen.getByTestId('bot-add'));
    expect(actions.addBot).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('bot:review:menu'));
    fireEvent.click(screen.getByTestId('bot:review:remove'));
    expect(actions.removeBot).toHaveBeenCalledWith('review');
  });

  it('shows filter counts, always offers Later, and hides channels under Active', () => {
    const { onFilter } = renderSidebar('active');
    expect(screen.getByTestId('filter-unread')).toHaveTextContent('Unread3');
    expect(screen.getByTestId('filter-needs')).toHaveTextContent('Needs you2');
    // Later stays available even with nothing set aside (as in 0.7.3).
    expect(screen.getByTestId('filter-later')).toHaveTextContent(/^Later$/);
    expect(screen.getAllByRole('tab').map(tab => tab.textContent!.replace(/\d+$/, ''))).toEqual(['All', 'Unread', 'Later', 'Needs you', 'Active']);
    expect(screen.getByTestId('filter-active')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('section-channels')).toBeNull();
    expect(screen.getByTestId('bot:review')).toBeInTheDocument();
    expect(screen.queryByTestId('bot:inbox')).toBeNull();
    fireEvent.click(screen.getByTestId('filter-needs'));
    expect(onFilter).toHaveBeenCalledWith('needs');
    fireEvent.click(screen.getByTestId('filter-later'));
    expect(onFilter).toHaveBeenCalledWith('later');
  });

  it('keeps Later in its 0.7.3 place in both sidebars and lists set-aside sessions under it', () => {
    expect(SIDEBAR_FILTERS).toEqual(['all', 'unread', 'later', 'needs', 'active']);
    expect(MESSAGES_FILTERS).toEqual(SIDEBAR_FILTERS);
    const later = session('shipped', { status: 'done', later_at: '2026-12-08T10:00:00.000Z', workspace_id: 'acme' } as Partial<Session>);
    const m = buildSidebar({ directory, bots, sessions: [...sessions, later], workspaces, workers });
    expect(m.counts.later).toBe(1);
    const shown = applySidebarFilter(m, 'later');
    expect(shown.sessions.flatMap(group => group.sessions.map(row => row.key))).toEqual(['session:shipped']);
  });

  it('collapses Channels, Bots and Sessions independently and remembers each', () => {
    const { view } = renderSidebar();
    const toggle = (id: string) => screen.getByTestId(`section-${id}-toggle`);
    for (const id of ['channels', 'bots', 'sessions']) expect(toggle(id)).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle('channels'));
    expect(toggle('channels')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('channel:build')).toBeNull();
    // A folded section with unread rows keeps a dot on its header.
    expect(within(toggle('channels')).getByRole('img', { name: 'Has unread' })).toBeInTheDocument();
    expect(screen.getByTestId('bot:inbox')).toBeInTheDocument();
    fireEvent.click(toggle('sessions'));
    expect(screen.queryByTestId('session:cart')).toBeNull();
    expect(JSON.parse(localStorage.getItem(SECTIONS_COLLAPSED_KEY)!)).toEqual(['channels', 'repos']);

    // Remounted (reload): the same sections stay folded; Bots stays open.
    view.unmount();
    renderSidebar();
    expect(toggle('channels')).toHaveAttribute('aria-expanded', 'false');
    expect(toggle('sessions')).toHaveAttribute('aria-expanded', 'false');
    expect(toggle('bots')).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle('bots'));
    expect(screen.queryByTestId('bot:inbox')).toBeNull();
    fireEvent.click(toggle('channels'));
    expect(screen.getByTestId('channel:build')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(SECTIONS_COLLAPSED_KEY)!)).toEqual(['repos', 'bots']);
    // The section's own actions stay reachable while folded.
    expect(screen.getByTestId('bot-add')).toBeInTheDocument();
  });

  it('shares the stored fold with the 0.7.3 Messages list (bots, repos)', () => {
    localStorage.setItem(SECTIONS_COLLAPSED_KEY, JSON.stringify(['bots']));
    renderSidebar();
    expect(screen.getByTestId('section-bots-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('section-channels-toggle')).toHaveAttribute('aria-expanded', 'true');
  });

  it('heads the sidebar with Threads and its unread count, only when a source is wired', () => {
    const onOpen = vi.fn();
    const { view } = renderSidebar('all', {}, { threads: { unread: 2, active: false, onOpen } });
    const nav = screen.getByTestId('conversation-sidebar');
    const entry = screen.getByTestId('threads-entry');
    expect(nav.firstElementChild).toBe(entry);
    expect(entry).toHaveTextContent('Threads2');
    expect(within(entry).getByTestId('threads-entry-count')).toHaveAccessibleName('Unread threads: 2');
    fireEvent.click(entry);
    expect(onOpen).toHaveBeenCalled();
    view.unmount();
    renderSidebar('all', {}, { threads: { unread: 0, active: true, onOpen } });
    expect(screen.getByTestId('threads-entry')).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByTestId('threads-entry-count')).toBeNull();
  });

  it('has no Threads entry without a followed-threads source', () => {
    renderSidebar();
    expect(screen.queryByTestId('threads-entry')).toBeNull();
  });

  it('keeps group-only controls inert until the group track installs them', () => {
    renderSidebar();
    expect(within(screen.getByTestId('section-channels')).queryByRole('button', { name: 'New channel' })).toBeNull();
    render(
      <GroupSlotsContext.Provider value={{ ...INERT_GROUP_SLOTS, channelCreate: () => <button type="button">New channel</button> }}>
        <ConversationSidebar model={model()} filter="all" onFilter={() => undefined} activeKey={null}
                             actions={{ openChannel: vi.fn(), openBot: vi.fn(), openWorker: vi.fn(), openSession: vi.fn() }} />
      </GroupSlotsContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'New channel' })).toBeInTheDocument();
  });
});
