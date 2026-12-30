// The 0.7.4 sidebar model (SPEC §A, B2 "Busy semantics", amendment 4) that
// Bots & Sessions still reads (filters, Workers under their bot, Sessions
// by repository), and the 0.8 local IM sidebar (PRD §4.2): Threads, Later,
// Drafts, Channels and one DMs section with presence, host badges, drafts and
// mentions; no filters, Workers or repositories; collapsible sections that
// stay collapsed; the inert group slots.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import type { Session } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationSidebar, type SidebarActions } from '../src/conversations/ConversationSidebar.js';
import { buildImSidebar, localPresence } from '../src/conversations/im-sidebar-model.js';
import { GroupSlotsContext, INERT_GROUP_SLOTS } from '../src/conversations/group-slots.js';
import { SIDEBAR_FILTERS, applySidebarFilter, botBusy, buildSidebar, loadSidebarFilter, saveSidebarFilter, type SidebarFilter } from '../src/conversations/sidebar-model.js';
import { SECTIONS_COLLAPSED_KEY } from '../src/conversations/section-collapse.js';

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

  it('keeps directory unread in IM and counts only owner session unread in Bots & Sessions', () => {
    const m = model();
    const keys = (filter: SidebarFilter) => {
      const shown = applySidebarFilter(m, filter);
      return [...shown.channels.map(row => row.key), ...shown.bots.map(row => row.key),
        ...shown.sessions.flatMap(group => group.sessions.map(row => row.key))];
    };
    expect(keys('running')).toEqual(['bot:review', 'bot:idle-bot', 'session:cart']);
    expect(keys('unread')).toEqual(['session:notes']);
    expect(keys('needs')).toEqual(['session:deploy']);
    expect(m.counts).toEqual({ running: 3, unread: 1, needs: 1 });
    const im = buildImSidebar({ directory, bots });
    expect(im.channels[0]!.unread).toBe(2);
    expect(im.dms.find(row => row.key === 'channel:inbox-dm')!.unread).toBeGreaterThan(0);
  });

  it('does not count what is on the screen as unread', () => {
    const owner = session('chat-inbox', { status: 'done', unread: 1 });
    const input = { directory, bots, sessions: [owner] };
    expect(buildSidebar(input).counts.unread).toBe(1);
    expect(buildSidebar({ ...input, shown: { sessions: new Set(['chat-inbox']), conversations: new Set<string>() } }).counts.unread).toBe(0);
  });

  it('lists sessions by repository, the newest first in each and the repositories by their newest; what has no repository comes last', () => {
    const at = (day: number, extra: Partial<Session> = {}) => ({ workspace_id: 'acme', updated_at: `2026-12-0${day}T08:00:00.000Z`, ...extra });
    const m = buildSidebar({
      workspaces: [...workspaces, { id: 'root', name: '__gian_root__' }],
      sessions: [
        session('old', at(1)), session('new', at(5)), session('gian', at(4, { workspace_id: 'gian' })),
        // A chat of a Task is an ordinary session of its repository.
        session('of-a-task', at(3, { type: 'subtask', task_id: 'task-1' })),
        session('loose', at(9, { workspace_id: null })), session('repo-gone', at(8, { workspace_id: 'gone' })), session('root', at(7, { workspace_id: 'root' })),
      ],
    });
    expect(m.sessions.map(group => [group.repo?.name ?? null, group.sessions.map(row => row.session.id)])).toEqual([
      ['acme-web', ['new', 'of-a-task', 'old']],
      ['gian-app', ['gian']],
      [null, ['loose', 'repo-gone', 'root']],
    ]);
  });

  it('counts a failed session neither as waiting nor as unread', () => {
    const m = buildSidebar({ sessions: [session('broken', { status: 'error', unread: 1 }), session('ask', { status: 'pending' })] });
    expect(m.counts).toEqual({ running: 0, unread: 0, needs: 1 });
    expect(applySidebarFilter(m, 'needs').sessions.flatMap(group => group.sessions.map(row => row.session.id))).toEqual(['ask']);
  });
});

describe('session filters (Bots & Sessions keeps them; IM has none)', () => {
  it('resolves bot-created sessions via created_by_actor_id, rolls up running status without double-counting, and hides internal sessions from Sessions', () => {
    const lead = bot('lead', { sessionId: 'lead-main', activity: 'idle', activeWorkers: 0 });
    const managerBot = bot('mgr', { sessionId: 'mgr-main', activity: 'idle', activeWorkers: 0 });
    const deleted = bot('old', { sessionId: 'old-main', deletedAt: 100 });
    const m = buildSidebar({
      bots: [lead, managerBot, deleted],
      workspaces: [{ id: 'acme', name: 'acme-web' }],
      sessions: [
        session('lead-main', { status: 'done', type: 'subtask' }),
        session('mgr-main', { status: 'done', type: 'manager', unread: 1 }),
        session('old-main', { status: 'done', type: 'subtask' }),
        // Bot-created via primary session actor id (quiet_for_owner=false, e.g. legacy migrated row)
        session('w-running', { status: 'running', type: 'subtask', workspace_id: 'acme', quiet_for_owner: false, created_by_actor_kind: 'internal_session', created_by_actor_id: 'lead-main', updated_at: '2026-12-08T10:00:00.000Z' }),
        // Bot-created via bot:<id> prefix
        session('w-done', { status: 'done', type: 'subtask', workspace_id: 'acme', quiet_for_owner: false, created_by_actor_kind: 'internal_session', created_by_actor_id: 'bot:lead', updated_at: '2026-12-08T09:00:00.000Z' }),
        // Archived running child must not roll up as running
        session('w-arch', { status: 'running', archived: 1, type: 'subtask', created_by_actor_kind: 'internal_session', created_by_actor_id: 'lead-main' }),
        // Deleted bot child and orphan internal_session must not leak into Sessions
        session('w-old', { status: 'done', type: 'subtask', workspace_id: 'acme', quiet_for_owner: false, created_by_actor_kind: 'internal_session', created_by_actor_id: 'old-main' }),
        session('w-orphan', { status: 'done', type: 'subtask', workspace_id: 'acme', quiet_for_owner: false, created_by_actor_kind: 'internal_session', created_by_actor_id: 'missing' }),
        // Second running worker to verify no double-count
        session('w-running-2', { status: 'running', type: 'subtask', created_by_actor_kind: 'internal_session', created_by_actor_id: 'lead-main', updated_at: '2026-12-08T11:00:00.000Z' }),
        // Only user-created session
        session('user-chat', { status: 'done', type: 'coding', workspace_id: 'acme' }),
      ],
    });
    const leadRow = m.bots.find(row => row.bot.id === 'lead')!;
    expect(leadRow.workers.map(w => w.sessionId)).toEqual(['w-running-2', 'w-running', 'w-done']);
    expect(leadRow.busy).toBe(true);
    expect(leadRow.workingWorkers).toBe(2);
    // Counted once despite 2 running workers.
    expect(m.counts.running).toBe(1);
    // Manager-typed bot primary session still participates in unread.
    const mgrRow = m.bots.find(row => row.bot.id === 'mgr')!;
    expect(mgrRow.unread).toBe(1);
    expect(m.counts.unread).toBe(1);
    // Top-level Sessions contains ONLY the user-created session.
    const topSessions = m.sessions.flatMap(g => g.sessions.map(s => s.session.id));
    expect(topSessions).toEqual(['user-chat']);
    // Running filter keeps only working workers nested under the bot.
    const running = applySidebarFilter(m, 'running');
    expect(running.bots.map(b => b.bot.id)).toEqual(['lead']);
    expect(running.bots[0]!.workers.map(w => w.sessionId)).toEqual(['w-running-2', 'w-running']);
  });

  it('falls back to All for a stored Later and remembers Running', () => {
    expect(SIDEBAR_FILTERS).toEqual(['all', 'running', 'unread', 'needs']);
    localStorage.setItem('gian.v08.botsFilter', 'later');
    expect(loadSidebarFilter()).toBe('all');
    saveSidebarFilter('running');
    expect(loadSidebarFilter()).toBe('running');
    localStorage.removeItem('gian.v08.botsFilter');
    expect(loadSidebarFilter()).toBe('all');
  });
});

describe('IM sidebar model (0.8 PRD §4.2)', () => {
  const remote = { environmentId: 'env-mini', environmentName: 'Mac mini', remoteBotId: 'r-1', connected: true };
  const remoteDm = { ...dm.directory.items[0]!, channelId: 'remote-dm', epoch: 'r-epoch', title: 'Review',
    members: [dm.directory.items[0]!.members[0]!, { kind: 'bot' as const, id: 'review-remote', name: 'Review', remote }], unread: 1, busy: true };
  const offlineDm = { ...remoteDm, channelId: 'ops-dm', title: 'Ops', unread: 0, busy: false,
    members: [remoteDm.members[0]!, { kind: 'bot' as const, id: 'ops', name: 'Ops', remote: { ...remote, environmentName: 'Studio', connected: false } }] };
  const imModel = (extra: Partial<Parameters<typeof buildImSidebar>[0]> = {}) =>
    buildImSidebar({ directory: [...directory, remoteDm, offlineDm], bots, ...extra });

  it('lists channels, then one DMs list: every DM (local and remote) and the local bots without one', () => {
    const m = imModel();
    expect(m.channels.map(row => row.key)).toEqual(['channel:build']);
    expect(m.dms.map(row => row.key)).toEqual(['channel:inbox-dm', 'channel:remote-dm', 'channel:ops-dm', 'bot:idle-bot', 'bot:review']);
    const local = m.dms[0]!;
    expect(local.bot?.id).toBe('inbox');
    expect(local.host).toBeNull();
    const far = m.dms[1]!;
    expect(far.bot).toBeNull();
    expect(far.host).toEqual({ name: 'Mac mini', connected: true });
    expect(far.presence).toBe('working');
    expect(m.dms[2]!.presence).toBe('offline');
  });

  it('derives presence from the local bot (paused wins, then waiting, then working)', () => {
    expect(localPresence(bot('a', { activity: 'working' }), null)).toBe('working');
    expect(localPresence(bot('a', { openAsks: 1, activity: 'working' }), null)).toBe('waiting');
    expect(localPresence(bot('a', { pausedAt: 1, openAsks: 1 }), null)).toBe('paused');
    expect(localPresence(bot('a'), null)).toBe('idle');
  });

  it('matches a bot_ member ID to its local bot and updates paused presence without a duplicate row', () => {
    const prefixed = { ...dm.directory.items[0]!, members: dm.directory.items[0]!.members.map(member =>
      member.kind === 'bot' ? { ...member, id: 'bot_inbox' } : member) };
    const active = buildImSidebar({ directory: [prefixed], bots: [bot('inbox')] });
    expect(active.dms).toHaveLength(1);
    expect(active.dms[0]!.bot?.id).toBe('inbox');
    expect(active.dms[0]!.presence).toBe('idle');
    const paused = buildImSidebar({ directory: [prefixed], bots: [bot('inbox', { pausedAt: 1, activity: 'paused' })] });
    expect(paused.dms).toHaveLength(1);
    expect(paused.dms[0]!.presence).toBe('paused');
  });

  it('marks drafts and mentions per channel and does not count the one on the screen as unread', () => {
    const m = imModel({ drafts: new Set(['inbox-dm']), mentions: new Map([['build', 2]]), shown: new Set(['inbox-dm']) });
    expect(m.channels[0]!.mentions).toBe(2);
    expect(m.dms[0]!.draft).toBe(true);
    expect(m.dms[0]!.unread).toBe(0);
    expect(m.channels[0]!.unread).toBe(2);
  });
});

describe('ConversationSidebar (local IM)', () => {
  beforeEach(() => { localStorage.clear(); });
  const remote = { environmentId: 'env-mini', environmentName: 'Mac mini', remoteBotId: 'r-1', connected: false };
  const remoteDm = { ...dm.directory.items[0]!, channelId: 'remote-dm', epoch: 'r-epoch', title: 'Review',
    members: [dm.directory.items[0]!.members[0]!, { kind: 'bot' as const, id: 'review-remote', name: 'Review', remote }] };

  function renderSidebar(actions: Partial<SidebarActions> = {}, extra: Partial<Parameters<typeof ConversationSidebar>[0]> = {}) {
    const all: SidebarActions = { openChannel: vi.fn(), openBot: vi.fn(), startDm: vi.fn(), ...actions };
    const model = buildImSidebar({ directory: [...directory, remoteDm], bots, drafts: new Set(['build']), mentions: new Map([['build', 1]]) });
    const view = render(<LocaleProvider><ConversationSidebar model={model} activeKey={null} actions={all} {...extra} /></LocaleProvider>);
    return { actions: all, view };
  }

  it('shows Threads, Later, Drafts, Channels and DMs without Home, filters, Bots, Workers or Sessions', () => {
    renderSidebar({}, {
      threads: { unread: 2, active: false, onOpen: vi.fn() },
      later: { count: 3, active: false, onOpen: vi.fn() },
      drafts: { count: 1, active: false, onOpen: vi.fn() },
    });
    const utilities = screen.getByTestId('im-utilities');
    expect([...utilities.children].map(item => item.getAttribute('data-testid'))).toEqual(['threads-entry', 'im-later-entry', 'im-drafts-entry']);
    expect(screen.queryByTestId('im-home-entry')).toBeNull();
    expect(screen.getByTestId('section-channels')).toHaveTextContent('Channels');
    // v0.8.2 im.md §4: sentence-case section labels ("Direct messages", not "DMs").
    expect(screen.getByTestId('section-dms')).toHaveTextContent('Direct messages');
    for (const gone of ['sidebar-filters', 'section-bots', 'section-sessions', 'worker:worker', 'session:cart']) expect(screen.queryByTestId(gone)).toBeNull();
  });

  it('opens a channel and a DM; a bot without a DM opens its DM through the bot', () => {
    const { actions } = renderSidebar();
    fireEvent.click(screen.getByTestId('channel:build'));
    expect(actions.openChannel).toHaveBeenCalledWith('build');
    fireEvent.click(screen.getByTestId('channel:inbox-dm'));
    expect(actions.openChannel).toHaveBeenCalledWith('inbox-dm');
    fireEvent.click(screen.getByTestId('bot:review'));
    expect(actions.openBot).toHaveBeenCalledWith('review');
    fireEvent.click(screen.getByRole('button', { name: 'Start DM' }));
    expect(actions.startDm).toHaveBeenCalled();
  });

  it('marks drafts, mentions, unread and presence; a remote bot carries its host badge', () => {
    renderSidebar();
    const build = screen.getByTestId('channel:build');
    // v0.8.2 im.md change #6: one trailing indicator; what waits outranks the
    // mention (v0.8.5) and the draft, which stays on the row as data-draft.
    expect(within(build).queryByRole('img', { name: 'Unsent draft' })).toBeNull();
    expect(build).toHaveAttribute('data-draft', 'true');
    expect(within(build).getByTestId('channel:build:needs')).toHaveTextContent('1');
    expect(build).toHaveAccessibleDescription('1 mention of you');
    expect(build).toHaveAttribute('data-unread', 'true');
    expect(screen.getByTestId('channel:inbox-dm:presence')).toHaveAccessibleName('Idle');
    expect(screen.getByTestId('bot:review:presence')).toHaveAccessibleName('Running');
    const far = screen.getByTestId('channel:remote-dm');
    expect(within(far).getByTestId('host-badge')).toHaveTextContent('@ Mac mini');
    expect(within(far).getByTestId('host-badge')).toHaveAttribute('data-off', 'true');
    expect(within(far).getByRole('img', { name: 'Offline' })).toBeInTheDocument();
  });

  it('collapses Channels and DMs independently and remembers each', () => {
    const { view } = renderSidebar();
    const toggle = (id: string) => screen.getByTestId(`section-${id}-toggle`);
    fireEvent.click(toggle('channels'));
    // v0.8.2 im.md §4: a collapsed section keeps its unread rows and counts
    // them in the header (was: hide every row, a dot on the header).
    expect(screen.getByTestId('channel:build')).toBeInTheDocument();
    expect(within(toggle('channels')).getByRole('img', { name: '1 unread conversation' })).toBeInTheDocument();
    fireEvent.click(toggle('dms'));
    expect(screen.queryByTestId('bot:review')).toBeNull();
    expect(JSON.parse(localStorage.getItem(SECTIONS_COLLAPSED_KEY)!)).toEqual(['channels', 'dms']);
    view.unmount();
    renderSidebar();
    expect(toggle('channels')).toHaveAttribute('aria-expanded', 'false');
    expect(toggle('dms')).toHaveAttribute('aria-expanded', 'false');
    // The section's own actions stay reachable while folded.
    expect(screen.getByTestId('bot-add')).toBeInTheDocument();
  });

  it('has no utility entries until their sources are wired', () => {
    renderSidebar();
    expect(screen.queryByTestId('im-home-entry')).toBeNull();
    expect(screen.queryByTestId('threads-entry')).toBeNull();
    expect(screen.queryByTestId('im-later-entry')).toBeNull();
    expect(screen.queryByTestId('im-drafts-entry')).toBeNull();
  });

  it('keeps group-only controls inert until the group track installs them', () => {
    renderSidebar();
    expect(within(screen.getByTestId('section-channels')).queryByRole('button', { name: 'New channel' })).toBeNull();
    render(
      <GroupSlotsContext.Provider value={{ ...INERT_GROUP_SLOTS, channelCreate: ({ asRow }: { asRow?: boolean }) => <button type="button">{asRow ? 'Add channels' : 'New channel'}</button> }}>
        <LocaleProvider>
          <ConversationSidebar model={buildImSidebar({ directory, bots })} activeKey={null} actions={{ openChannel: vi.fn(), openBot: vi.fn() }} />
        </LocaleProvider>
      </GroupSlotsContext.Provider>,
    );
    const section = screen.getAllByTestId('section-channels').at(-1)!;
    expect(within(section.querySelector('header')!).getByRole('button', { name: 'New channel' })).toBeInTheDocument();
    // The same as the section's last row, while it is open.
    expect(section.lastElementChild).toHaveTextContent('Add channels');
    fireEvent.click(within(section).getByTestId('section-channels-toggle'));
    expect(within(section).queryByRole('button', { name: 'Add channels' })).toBeNull();
  });
});
