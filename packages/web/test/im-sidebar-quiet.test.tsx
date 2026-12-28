// v0.8.2 WS-5a: the quiet IM sidebar (im.md §4, changes #6, #9's Unreads view
// and #10). The model: one trailing indicator by priority, unread and
// attention, what a collapsed section and the Unreads view keep, the stored
// view. The component: one indicator per row, the Unreads view (⌘⇧A; no
// toggle row since WS-7), collapsed headers with "N more", the host suffix
// and the row ⋯ menu.
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotView } from '../src/bots/bots-client.js';
import { MenuProvider } from '../src/ui/index.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { openHow } from '../src/workbench/open-gesture.js';
import { ConversationSidebar, type SidebarRowActions } from '../src/conversations/ConversationSidebar.js';
import {
  buildImSidebar, hasAttention, isActiveRow, isUnreadRow, rowIndicator, sectionView,
  type ImChannelRow, type ImSidebarRow,
} from '../src/conversations/im-sidebar-model.js';
import { IM_SIDEBAR_VIEW_KEY, SECTIONS_COLLAPSED_KEY, loadImSidebarView, saveImSidebarView } from '../src/conversations/section-collapse.js';
import type { ConversationDirectoryEntry } from '../src/conversations/shared-types.js';

const owner = { kind: 'owner' as const, id: 'owner', name: 'You' };

function entry(channelId: string, kind: 'dm' | 'group', extra: Partial<ConversationDirectoryEntry> = {}): ConversationDirectoryEntry {
  return { channelId, epoch: `${channelId}-epoch`, revision: 1, title: channelId, kind, members: [owner], busy: false, unread: 0, needsYou: 0, ...extra };
}

function bot(id: string, extra: Partial<BotView> = {}): BotView {
  return {
    id, name: id[0]!.toUpperCase() + id.slice(1), instructions: '', agentId: 'agent', modelId: null, effort: null, createdAt: 0,
    sessionId: `chat-${id}`, workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null,
    deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0, ...extra,
  };
}

const remote = (name: string, connected: boolean) => ({ environmentId: `env-${name}`, environmentName: name, remoteBotId: `r-${name}`, connected });

// Channels: build (mention + needs you + unread + draft), release (unread),
// design (read, draft), ops-alerts (needs you), quiet (read).
// DMs: Inbox (unread + draft), Review @ Mac mini (read), Ops @ Studio (offline),
// and the local bot Scribe without a DM.
const directory: ConversationDirectoryEntry[] = [
  entry('build', 'group', { title: 'build', unread: 2, needsYou: 1 }),
  entry('release', 'group', { title: 'release', unread: 3 }),
  entry('design', 'group', { title: 'design' }),
  entry('ops-alerts', 'group', { title: 'ops-alerts', needsYou: 1 }),
  entry('quiet', 'group', { title: 'quiet' }),
  entry('inbox-dm', 'dm', { title: 'Inbox', unread: 2, members: [owner, { kind: 'bot', id: 'inbox', name: 'Inbox' }] }),
  entry('review-dm', 'dm', { title: 'Review', members: [owner, { kind: 'bot', id: 'review-r', name: 'Review', remote: remote('Mac mini', true) }] }),
  entry('ops-dm', 'dm', { title: 'Ops', members: [owner, { kind: 'bot', id: 'ops-r', name: 'Ops', remote: remote('Studio', false) }] }),
];
const bots = [bot('inbox'), bot('scribe')];
const model = (activeKey: string | null = null) => buildImSidebar({
  directory, bots, shown: new Set(activeKey ? [activeKey.replace('channel:', '')] : []),
  drafts: new Set(['build', 'design', 'inbox-dm']),
  mentions: new Map([['build', 2]]),
});
const row = (rows: readonly ImSidebarRow[], key: string) => rows.find(item => item.key === key)!;

describe('quiet IM sidebar model (im.md §4, change #6)', () => {
  it('picks one trailing indicator: needs you > mention > unread count > draft', () => {
    const m = model();
    const build = row(m.channels, 'channel:build');
    expect(rowIndicator(build)).toEqual({ kind: 'needs', n: 1 });
    expect(rowIndicator({ ...build, needsYou: 0 })).toEqual({ kind: 'mention', n: 2 });
    expect(rowIndicator(row(m.channels, 'channel:ops-alerts'))).toEqual({ kind: 'needs', n: 1 });
    expect(rowIndicator(row(m.channels, 'channel:release'))).toEqual({ kind: 'unread', n: 3 });
    expect(rowIndicator(row(m.dms, 'channel:inbox-dm'))).toEqual({ kind: 'unread', n: 2 });
    expect(rowIndicator(row(m.channels, 'channel:design'))).toEqual({ kind: 'draft' });
    expect(rowIndicator(row(m.channels, 'channel:quiet'))).toBeNull();
  });

  it.each([
    // [unread, mentions, needsYou] → [unread (semibold), attention]
    [0, 0, 0, false, false],
    [3, 0, 0, true, true],
    [0, 1, 0, true, true],
    [0, 0, 1, false, true],
  ])('unread %i, mentions %i, needs you %i: unread %s, attention %s', (unread, mentions, needsYou, bold, attention) => {
    const base = row(model().channels, 'channel:quiet') as ImChannelRow;
    const item = { ...base, unread, mentions, needsYou };
    expect(isUnreadRow(item)).toBe(bold);
    expect(hasAttention(item)).toBe(attention);
  });

  it('does not count the open conversation as unread, but keeps what waits and its mention', () => {
    const build = row(model('channel:build').channels, 'channel:build');
    expect(build.unread).toBe(0);
    expect(rowIndicator(build)).toEqual({ kind: 'needs', n: 1 });
    expect(build.mentions).toBe(2);
  });

  it('matches the open row by key, and a bot without a DM by bot:<id>', () => {
    const m = model();
    expect(isActiveRow(row(m.channels, 'channel:build'), 'channel:build')).toBe(true);
    expect(isActiveRow(row(m.dms, 'bot:scribe'), 'bot:scribe')).toBe(true);
    expect(isActiveRow(row(m.dms, 'bot:scribe'), null)).toBe(false);
  });

  it('expanded in the All view: every row, nothing hidden; the header still knows its attention count', () => {
    const view = sectionView(model().channels, { collapsed: false, view: 'all' });
    expect(view.rows.map(item => item.key)).toEqual(['channel:build', 'channel:release', 'channel:design', 'channel:ops-alerts', 'channel:quiet']);
    expect(view).toMatchObject({ hidden: 0, attention: 3 });
  });

  it('collapsed: only rows with attention and the open row, plus how many it left out', () => {
    const view = sectionView(model('channel:design').channels, { collapsed: true, view: 'all', activeKey: 'channel:design' });
    expect(view.rows.map(item => item.key)).toEqual(['channel:build', 'channel:release', 'channel:design', 'channel:ops-alerts']);
    expect(view).toMatchObject({ hidden: 1, attention: 3 });
    const dms = sectionView(model().dms, { collapsed: true, view: 'all' });
    expect(dms.rows.map(item => item.key)).toEqual(['channel:inbox-dm']);
    expect(dms).toMatchObject({ hidden: 3, attention: 1 });
  });

  it('the Unreads view keeps rows with attention and the open row, in directory order, without a "more" count', () => {
    const view = sectionView(model().channels, { collapsed: false, view: 'unreads', activeKey: 'channel:quiet' });
    expect(view.rows.map(item => item.key)).toEqual(['channel:build', 'channel:release', 'channel:ops-alerts', 'channel:quiet']);
    expect(view.hidden).toBe(0);
    // Collapsed inside the Unreads view: the folded section reports its rest.
    expect(sectionView(model().dms, { collapsed: true, view: 'unreads' })).toMatchObject({ hidden: 3, attention: 1 });
  });

  it('stores the view; anything else reads as All', () => {
    localStorage.clear();
    expect(loadImSidebarView()).toBe('all');
    saveImSidebarView('unreads');
    expect(localStorage.getItem(IM_SIDEBAR_VIEW_KEY)).toBe('unreads');
    expect(loadImSidebarView()).toBe('unreads');
    localStorage.setItem(IM_SIDEBAR_VIEW_KEY, 'mentions');
    expect(loadImSidebarView()).toBe('all');
  });
});

describe('quiet IM sidebar (component)', () => {
  beforeEach(() => { localStorage.clear(); });

  function renderSidebar({ activeKey = null, rowActions }: { activeKey?: string | null; rowActions?: SidebarRowActions } = {}) {
    const actions = { openChannel: vi.fn(), openBot: vi.fn(), startDm: vi.fn() };
    const view = render(
      <LocaleProvider>
        <MenuProvider>
          <ConversationSidebar model={model(activeKey)} activeKey={activeKey} actions={actions} {...(rowActions ? { rowActions } : {})} />
        </MenuProvider>
      </LocaleProvider>,
    );
    return { actions, view };
  }

  it('draws one trailing indicator per row and marks unread rows', () => {
    renderSidebar();
    const build = screen.getByTestId('channel:build');
    // What waits first, for "Needs you" leads here; the mentions are in the tooltip and keep the name bold.
    expect(within(build).getByTestId('channel:build:needs')).toHaveAccessibleName('1 waiting for you');
    expect(build).toHaveAttribute('data-tip', 'build\n2 mentions of you');
    expect(within(build).queryByTestId('channel:build:mentions')).toBeNull();
    expect(within(build).queryByTestId('channel:build:count')).toBeNull();
    expect(within(build).queryByTestId('channel:build:draft')).toBeNull();
    expect(build).toHaveAttribute('data-unread', 'true');
    // How many wait, once: no dot or word next to the number.
    expect(screen.getByTestId('channel:ops-alerts:needs')).toHaveAccessibleName('1 waiting for you');
    expect(within(screen.getByTestId('channel:ops-alerts')).getAllByRole('img')).toHaveLength(1);
    expect(screen.getByTestId('channel:ops-alerts')).not.toHaveAttribute('data-unread');
    expect(screen.getByTestId('channel:release:count')).toHaveAccessibleName('3 unread');
    expect(screen.getByTestId('channel:inbox-dm:count')).toHaveTextContent('2');
    expect(screen.queryByTestId('channel:inbox-dm:draft')).toBeNull();
    expect(screen.getByTestId('channel:inbox-dm')).toHaveAttribute('data-draft', 'true');
    expect(within(screen.getByTestId('channel:design')).getByRole('img', { name: 'Unsent draft' })).toBeInTheDocument();
    expect(screen.getByTestId('channel:quiet').querySelector('.side-end')).toBeNull();
  });

  it('shows a remote bot’s host as a quiet suffix; offline dims the row', () => {
    renderSidebar();
    const review = screen.getByTestId('channel:review-dm');
    expect(within(review).getByTestId('host-badge')).toHaveTextContent('@ Mac mini');
    expect(review).toHaveAttribute('data-tip-cut', 'Review @ Mac mini');
    expect(review).not.toHaveAttribute('data-offline');
    const ops = screen.getByTestId('channel:ops-dm');
    expect(within(ops).getByTestId('host-badge')).toHaveAttribute('data-off', 'true');
    expect(within(ops).getByTestId('host-badge')).toHaveAttribute('data-tip', 'Studio is offline');
    expect(ops).toHaveAttribute('data-offline', 'true');
    expect(within(ops).getByRole('img', { name: 'Offline' })).toBeInTheDocument();
  });

  it('follows the stored Unreads view and back', () => {
    renderSidebar({ activeKey: 'channel:quiet' });
    act(() => saveImSidebarView('unreads'));
    expect(screen.getByTestId('conversation-sidebar')).toHaveAttribute('data-view', 'unreads');
    expect(screen.queryByTestId('channel:design')).toBeNull();
    expect(screen.queryByTestId('channel:review-dm')).toBeNull();
    expect(screen.getByTestId('channel:build')).toBeInTheDocument();
    expect(screen.getByTestId('channel:quiet')).toBeInTheDocument();
    expect(screen.getByTestId('channel:inbox-dm')).toBeInTheDocument();
    act(() => saveImSidebarView('all'));
    expect(screen.getByTestId('conversation-sidebar')).toHaveAttribute('data-view', 'all');
    expect(screen.getByTestId('channel:design')).toBeInTheDocument();
  });

  it('says so when the Unreads view has nothing left', () => {
    saveImSidebarView('unreads');
    render(
      <LocaleProvider>
        <ConversationSidebar model={buildImSidebar({ directory: [entry('quiet', 'group')], bots: [] })} activeKey={null}
                             actions={{ openChannel: vi.fn(), openBot: vi.fn() }} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId('im-sidebar-caught-up')).toHaveTextContent('No unread conversations');
  });

  // WS-7 (owner, 2026-12-21): no All / Unreads + New message row anywhere;
  // a new DM starts from the Direct messages "+".
  it('draws no toggle row; the Direct messages "+" starts a DM', () => {
    const { actions } = renderSidebar();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByRole('button', { name: 'New message' })).toBeNull();
    expect(screen.getByTestId('im-utilities')).toBe(screen.getByTestId('conversation-sidebar').firstElementChild);
    fireEvent.click(screen.getByTestId('bot-add'));
    expect(actions.startDm).toHaveBeenCalledTimes(1);
    // So does the last row of the section, while it is open.
    expect(screen.getByTestId('section-dms').lastElementChild).toBe(screen.getByTestId('bot-add-row'));
    fireEvent.click(screen.getByTestId('bot-add-row'));
    expect(actions.startDm).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId('section-dms-toggle'));
    expect(screen.queryByTestId('bot-add-row')).toBeNull();
  });

  it('a collapsed section counts its unread conversations, keeps them listed and ends with "N more"', () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId('section-dms-toggle'));
    expect(screen.getByTestId('section-dms-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('section-dms-count')).toHaveAccessibleName('1 unread conversation');
    expect(screen.getByTestId('channel:inbox-dm')).toBeInTheDocument();
    expect(screen.queryByTestId('channel:review-dm')).toBeNull();
    expect(JSON.parse(localStorage.getItem(SECTIONS_COLLAPSED_KEY)!)).toEqual(['dms']);
    fireEvent.click(screen.getByTestId('section-dms-more'));
    expect(screen.getByTestId('section-dms-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('channel:review-dm')).toBeInTheDocument();
    expect(screen.queryByTestId('section-dms-count')).toBeNull();
    expect(screen.queryByTestId('section-dms-more')).toBeNull();
    fireEvent.click(screen.getByTestId('section-channels-toggle'));
    expect(screen.getByTestId('section-channels-count')).toHaveAccessibleName('3 unread conversations');
    expect(screen.getByTestId('section-channels-more')).toHaveTextContent('2 more');
  });

  it('draws only the two rows again when another conversation opens, and does what the actions of now say', () => {
    const drawn: string[] = [];
    const many = Array.from({ length: 40 }, (_, n) => Object.defineProperty(entry(`c${n}`, 'group'), 'title', { get: () => { drawn.push(`c${n}`); return `c${n}`; } }));
    const at = (activeKey: string, openChannel = vi.fn()) => (
      <ConversationSidebar model={buildImSidebar({ directory: many, bots, shown: new Set([activeKey.replace('channel:', '')]) })} activeKey={activeKey} actions={{ openChannel, openBot: vi.fn() }} />
    );
    let show!: (list: ReactNode) => void;
    function App() {
      const [list, setList] = useState<ReactNode>(() => at('channel:c3'));
      show = setList;
      return <>{list}</>;
    }
    render(<LocaleProvider><MenuProvider><App /></MenuProvider></LocaleProvider>);
    expect(new Set(drawn).size).toBe(40);
    drawn.length = 0;
    const openNow = vi.fn();
    act(() => show(at('channel:c8', openNow)));
    expect([...new Set(drawn)].sort()).toEqual(['c3', 'c8']);
    expect(screen.getByTestId('channel:c8')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('channel:c3')).not.toHaveAttribute('aria-current');
    fireEvent.click(screen.getByTestId('channel:c20'));
    expect(openNow).toHaveBeenCalledWith('c20');
  });

  it('names one mention in the singular', () => {
    render(
      <LocaleProvider>
        <ConversationSidebar model={buildImSidebar({ directory, bots, mentions: new Map([['release', 1]]) })} activeKey={null}
                             actions={{ openChannel: vi.fn(), openBot: vi.fn() }} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId('channel:release:mentions')).toHaveAccessibleName('1 mention of you');
    expect(screen.getByTestId('channel:release:mentions')).toHaveTextContent('@1');
  });

  it('a row is one button, without a ⋯; its menu offers a new tab and only the wired actions', async () => {
    const markRead = vi.fn();
    const leave = vi.fn();
    renderSidebar({ rowActions: { markRead, leave } });
    const row = (key: string) => screen.getByTestId(`channel:${key}`);
    expect(row('release').tagName).toBe('BUTTON');
    expect(row('release').querySelector('button, [role="button"]')).toBeNull();
    fireEvent.contextMenu(row('release'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Mark as read' }));
    expect(markRead).toHaveBeenCalledWith(expect.objectContaining({ key: 'channel:release' }));
    fireEvent.contextMenu(row('design'));
    expect(screen.queryByRole('menuitem', { name: 'Mark as read' })).toBeNull();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Leave channel' }));
    expect(leave).toHaveBeenCalledWith(expect.objectContaining({ key: 'channel:design' }));
    // A read DM has none of them.
    fireEvent.contextMenu(row('review-dm'));
    expect((await screen.findAllByRole('menuitem')).map(item => item.textContent)).toEqual(['Open in new tab']);
  });

  it.each([['⇧F10', '{Shift>}{F10}{/Shift}'], ['the menu key', '{ContextMenu}']])('%s on a row opens its menu, by name and with the first entry chosen; Esc goes back to the row', async (_name, keys) => {
    const user = userEvent.setup();
    const leave = vi.fn();
    renderSidebar({ rowActions: { leave } });
    const row = screen.getByTestId('channel:release');
    expect(row).toHaveAttribute('aria-keyshortcuts', 'Shift+F10');
    row.focus();
    await user.keyboard(keys);
    const menu = screen.getByRole('menu', { name: 'More actions for release' });
    expect(menu).toHaveFocus();
    const chosen = () => document.getElementById(menu.getAttribute('aria-activedescendant')!);
    expect(chosen()).toBe(screen.getByRole('menuitem', { name: 'Open in new tab' }));
    await user.keyboard('{ArrowDown}');
    expect(chosen()).toBe(screen.getByRole('menuitem', { name: 'Leave channel' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(row).toHaveFocus();
    await user.keyboard(`${keys}{ArrowDown}{Enter}`);
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it('offers just the new tab until row actions are wired; it opens the row as a ⌘-click does', async () => {
    const { actions } = renderSidebar();
    act(() => { fireEvent.contextMenu(screen.getByTestId('channel:release')); });
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    actions.openChannel.mockImplementationOnce(() => { expect(openHow()).toEqual({ background: true }); });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open in new tab' }));
    expect(actions.openChannel).toHaveBeenCalledTimes(1);
    expect(openHow()).toEqual({});
  });
});
