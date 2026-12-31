// v0.8.7: what the page makes of the messages addressed to the owner. A row's
// number, a muted row, the choice per conversation in its menu, and that
// nothing is read in a window that isn't in front.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenReports } from '../src/controllers/screen-reports.js';
import { ConversationSidebar } from '../src/conversations/ConversationSidebar.js';
import type { HostConversationsRuntime } from '../src/conversations/HostConversations.js';
import { buildImSidebar, hasAttention, isUnreadRow, rowIndicator, sectionView } from '../src/conversations/im-sidebar-model.js';
import { setNotificationLevel } from '../src/conversations/notification-level.js';
import { conversationListed, createImReady } from '../src/conversations/notification-target.js';
import type { ConversationDirectoryEntry } from '../src/conversations/shared-types.js';
import { observeRead } from '../src/conversations/thread-reads.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { MenuProvider } from '../src/ui/index.js';
import { subscribeWindowInUse, windowInUse } from '../src/window-focus.js';
import { ShowsSession } from '../src/workbench/on-screen.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { mockFetch } from './setup.js';

const owner = { kind: 'owner' as const, id: 'owner', name: 'You' };
const entry = (channelId: string, extra: Partial<ConversationDirectoryEntry> = {}): ConversationDirectoryEntry => ({
  channelId, epoch: `${channelId}-epoch`, revision: 1, title: channelId, kind: 'group', members: [owner], busy: false, unread: 0, needsYou: 0, ...extra });
/** A row as a Host since v0.8.7 sends it. */
const told = (channelId: string, unread: number, badge: number, extra: Partial<ConversationDirectoryEntry> = {}) =>
  entry(channelId, { unread, badge, threadBadge: 0, notificationLevel: null, notificationDefault: 'mentions', ...extra });
const inFront = (yes: boolean) => act(() => { document.hasFocus = () => yes; window.dispatchEvent(new Event(yes ? 'focus' : 'blur')); });

const directory = [
  told('build', 4, 2), told('release', 5, 0), told('loud', 9, 0, { notificationLevel: 'none' }),
  told('threads', 0, 3, { threadBadge: 3 }), entry('older', { unread: 6 }),
  told('inbox', 1, 1, { kind: 'dm', notificationDefault: 'all', members: [owner, { kind: 'bot', id: 'inbox', name: 'Inbox' }] }),
];
const model = (shown: string[] = []) => buildImSidebar({ directory, bots: [], shown: new Set(shown), drafts: new Set(['release']), mentions: new Map([['build', 2], ['older', 1]]) });
const channel = (id: string, shown?: string[]) => model(shown).channels.find(row => row.key === `channel:${id}`)!;

describe('what a row says about its messages', () => {
  it('has the number of those for the owner; other news only makes it bold', () => {
    expect(rowIndicator(channel('build'))).toEqual({ kind: 'badge', n: 2 });
    expect(rowIndicator(channel('release'))).toEqual({ kind: 'draft' });
    expect([channel('build'), channel('release'), channel('threads')].map(isUnreadRow)).toEqual([true, true, true]);
  });

  it('is calm when it is muted, whatever comes', () => {
    const loud = channel('loud');
    expect([isUnreadRow(loud), hasAttention(loud), loud.unread, loud.badge]).toEqual([false, false, 0, 0]);
    expect(sectionView(model().channels, { collapsed: true, view: 'all' }).rows.map(row => row.key)).not.toContain('channel:loud');
  });

  it('on the screen its own messages are read, its threads aren\'t', () => {
    expect(rowIndicator(channel('build', ['build']))).toBeNull();
    expect(rowIndicator(channel('threads', ['threads']))).toEqual({ kind: 'badge', n: 3 });
  });

  it('of an older Host is as before: the mentions, then how many are unread', () => {
    expect(rowIndicator(channel('older'))).toEqual({ kind: 'mention', n: 1 });
    expect(rowIndicator({ ...channel('older'), mentions: 0 })).toEqual({ kind: 'unread', n: 6 });
  });
});

describe('which messages of a conversation notify, in its row', () => {
  function sidebar(withLevels = true) {
    const setLevel = vi.fn();
    render(<LocaleProvider><MenuProvider>
      <ConversationSidebar model={model()} activeKey={null} actions={{ openChannel: vi.fn(), openBot: vi.fn() }} rowActions={withLevels ? { setLevel } : { markRead: vi.fn() }} />
    </MenuProvider></LocaleProvider>);
    return setLevel;
  }
  async function choices(id: string) {
    const user = userEvent.setup();
    await user.pointer({ keys: '[MouseRight]', target: screen.getByTestId(`channel:${id}`) });
    const item = screen.queryByTestId('notify-level');
    if (!item) return null;
    await user.click(item);
    await screen.findByTestId('notify-settings');
    return screen.getAllByRole('menuitemradio').map(radio => `${radio.textContent}${radio.getAttribute('aria-checked') === 'true' ? ' *' : ''}`);
  }

  it('a channel: as in Settings and what that is, all, mentions and replies, nothing', async () => {
    const setLevel = sidebar();
    expect(await choices('build')).toEqual(['As in SettingsMentions and replies *', 'All messages', 'Mentions and replies', 'Nothing (mute)']);
    await userEvent.click(screen.getByTestId('notify-none'));
    expect(setLevel).toHaveBeenCalledWith('build', 'none');
  });

  it('a direct message has no "mentions": everything in it is to the owner', async () => {
    sidebar();
    expect(await choices('inbox')).toEqual(['As in SettingsAll messages *', 'All messages', 'Nothing (mute)']);
  });

  it('a muted one has the bell crossed out in place of a number, and says its choice', async () => {
    sidebar();
    expect(within(screen.getByTestId('channel:loud')).getByRole('img', { name: 'Muted' })).toBeInTheDocument();
    expect(within(screen.getByTestId('channel:build')).queryByRole('img', { name: 'Muted' })).toBeNull();
    expect(await choices('loud')).toEqual(['As in SettingsMentions and replies', 'All messages', 'Mentions and replies', 'Nothing (mute) *']);
  });

  it('an older Host has no such choice, so there is no such item', async () => {
    sidebar();
    expect(await choices('older')).toBeNull();
  });

  it('is kept by the Host, and the list is read again', async () => {
    const asked: unknown[] = [];
    mockFetch(async (input, init) => { asked.push([String(input), init?.method, init?.body]); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); });
    const loadDirectory = vi.fn(async () => null);
    await setNotificationLevel({ loadDirectory } as never, 'team/1', null);
    expect(asked).toEqual([['/api/im/conversations/team%2F1/notifications', 'PUT', '{"level":null}']]);
    expect(loadDirectory).toHaveBeenCalledTimes(1);
  });
});

describe('nothing is read in a window that isn\'t in front', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); delete window.gianDesktop; });

  it('an unread session on the screen is read when the window comes to the front', () => {
    document.hasFocus = () => false;
    const dispatch = vi.fn(() => ({ id: 'run-1' }));
    const ops = { dispatch, store: { getRun: () => undefined } } as unknown as OperationDispatcher;
    const sessions = new Map<string, Session>([['chat-1', sessionContractFixture({ id: 'chat-1', unread: 1 })]]);
    render(<><ShowsSession sessionId="chat-1" /><ScreenReports sessions={sessions} ops={ops} ready locale="en" /></>);
    expect(dispatch).not.toHaveBeenCalled();
    inFront(true);
    expect(dispatch).toHaveBeenCalledWith('session.setUnread', { sessionId: 'chat-1', unread: false });
  });

  it('a thread that shows is read after a moment in front, and not when the window goes away before', () => {
    vi.useFakeTimers();
    let say!: IntersectionObserverCallback;
    vi.stubGlobal('IntersectionObserver', class { constructor(callback: IntersectionObserverCallback) { say = callback; } observe() {} disconnect() {} });
    const card = document.body.appendChild(document.createElement('div'));
    const read = vi.fn();
    document.hasFocus = () => false;
    const stop = observeRead(card, read)!;
    say([{ target: card, isIntersecting: true, intersectionRatio: 1 } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    vi.advanceTimersByTime(5_000);
    inFront(true);
    vi.advanceTimersByTime(600);
    inFront(false);
    vi.advanceTimersByTime(5_000);
    expect(read).not.toHaveBeenCalled();
    inFront(true);
    vi.advanceTimersByTime(700);
    expect(read).toHaveBeenCalledTimes(1);
    stop();
    card.remove();
  });

  it('believes the desktop app: a page in the Browser takes the focus from this document, not from the window', () => {
    let tell!: (focused: boolean) => void;
    window.gianDesktop = { onWindowFocus: (listener: (focused: boolean) => void) => { tell = listener; return () => undefined; } } as never;
    const heard = vi.fn();
    const stop = subscribeWindowInUse(heard);
    document.hasFocus = () => false;
    tell(true);
    window.dispatchEvent(new Event('blur'));
    expect([windowInUse(), heard.mock.calls.length]).toEqual([true, 0]);
    tell(false);
    expect([windowInUse(), heard.mock.calls.length]).toEqual([false, 1]);
    stop();
    // Nobody listens any more: the document's own word again.
    document.hasFocus = () => true;
    expect(windowInUse()).toBe(true);
  });
});

describe('where a click on a message\'s notification goes', () => {
  beforeEach(() => vi.useRealTimers());

  it('waits for the conversations of an app that was just started, and knows when there are none', async () => {
    const ready = createImReady();
    const answers: unknown[] = [];
    void ready.wait().then(value => answers.push(value));
    await Promise.resolve();
    expect(answers).toEqual([]);
    const runtime = {} as HostConversationsRuntime;
    ready.tell(runtime);
    await waitFor(() => expect(answers).toEqual([runtime]));
    expect(await ready.wait()).toBe(runtime);
    ready.tell(null);
    expect(await ready.wait()).toBeNull();
  });

  it('asks again for a conversation that is newer than the list, and once only for one that is gone', async () => {
    const has = new Set(['old']);
    const store = { getSnapshot: () => ({ directoryLoaded: true }), subscribe: () => () => undefined, entry: (id: string) => (has.has(id) ? entry(id) : null),
      loadDirectory: vi.fn(async () => { has.add('new'); return null; }) };
    expect(await conversationListed(store as never, 'old')).toBe(true);
    expect(store.loadDirectory).not.toHaveBeenCalled();
    expect(await conversationListed(store as never, 'new')).toBe(true);
    expect(await conversationListed(store as never, 'gone')).toBe(false);
    expect(store.loadDirectory).toHaveBeenCalledTimes(2);
  });
});
