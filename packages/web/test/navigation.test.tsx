// History, and Back / Forward over the app's own state (v0.8.4): the list on
// this device, the hook that records visits, what places are, and the popover.
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeymapCommand } from '@gian/shared';
import { __resetBotWorkersForTest, setBotWorker, botWorker } from '../src/botsv8/bot-worker.js';
import { HistoryMenu, type HistoryMenuProps } from '../src/components/shell/HistoryMenu.js';
import type { HostConversationsRuntime } from '../src/conversations/HostConversations.js';
import { readPane, writePane } from '../src/conversations/scope-memory.js';
import { useAppShortcuts } from '../src/controllers/use-app-shortcuts.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { NavLocation, NavPlace } from '../src/nav/nav-model.js';
import { describePlace, firstWords, locationOf, openLocation, openRecent, placeExists, placeGone, type PlaceActions, type PlaceFacts, type PlaceWords } from '../src/nav/places.js';
import { RECENT_KEY, RECENT_LIMIT, __resetRecentForTests, parseRecent, recentKey, recentTargets, touch, updateRecent, useRecent, type RecentPlace, type RecentTarget } from '../src/nav/recent-places.js';
import { useNavigation } from '../src/nav/use-navigation.js';
import { __resetPreviewForTests, openPreview, updatePreview } from '../src/panels8/preview-model.js';
import { EN } from '../src/i18n/en.js';
import type { PageRef, TabRef } from '../src/workbench/model.js';
import { initialScreens, openRef, pageOf, showView, tabOnScreen, type ViewId } from '../src/workbench/views.js';
import { chosenItem } from './ui.js';

const EMPTY: NavLocation = { place: { kind: 'empty', view: 'im' }, file: null };
const session = (id: string): NavLocation => ({ place: { kind: 'session', sessionId: id }, file: null });
const row = (target: RecentTarget, name = 'Name', at = 1, context = ''): RecentPlace => ({ target, name, context, at });
const place = (value: NavPlace): RecentTarget => ({ place: value });
const BUILD = place({ kind: 'conversation', channelId: 'build', rootId: null });
const THREAD = place({ kind: 'conversation', channelId: 'build', rootId: 'm1' });
const CART: RecentTarget = { file: { kind: 'file', workingTreeId: 'tree', path: 'src/cart.ts' } };

beforeEach(() => { localStorage.clear(); __resetRecentForTests(); __resetBotWorkersForTest(); __resetPreviewForTests(); });
afterEach(() => { vi.useRealTimers(); writePane('build', null); });

describe('the list on this device', () => {
  it('holds each place once, newest first, at most forty, and only what a row needs', () => {
    let list = touch([], [row(BUILD, 'Build'), row(THREAD, 'Check the build'), row(BUILD, 'Build', 3)]);
    expect(list.map(item => recentKey(item.target))).toEqual(['conversation:build', 'conversation:build:m1']);
    expect(list[0]!.at).toBe(3);
    for (let i = 0; i < RECENT_LIMIT + 5; i++) list = touch(list, [row(place({ kind: 'session', sessionId: `s${i}` }), 'x'.repeat(200))]);
    expect(list).toHaveLength(RECENT_LIMIT);
    expect(list[0]!.name).toHaveLength(80);
    expect(Object.keys(list[0]!).sort()).toEqual(['at', 'context', 'name', 'target']);
  });

  it('keeps the name it had while the live one loads', () => {
    expect(touch([row(BUILD, 'Build', 1, 'Channel')], [row(BUILD, '', 2)])[0]).toMatchObject({ name: 'Build', context: 'Channel', at: 2 });
  });

  it('survives a restart; what storage holds beyond that is dropped', () => {
    updateRecent(() => [row(BUILD, 'Build'), row(CART, 'cart.ts')]);
    __resetRecentForTests({ keepStorage: true });
    const { result } = renderHook(() => useRecent());
    expect(result.current.map(item => item.name)).toEqual(['Build', 'cart.ts']);
    expect(parseRecent({ rows: [] })).toEqual([]);
    expect(parseRecent([null, 3, row(place({ kind: 'nowhere' } as never)), row(place({ kind: 'conversation', channelId: '' } as never)), row(place({ kind: 'page', ref: { kind: 'doc' } } as never)),
      { ...row(BUILD, 'Build'), at: 'yesterday' }, { ...row(THREAD, 'Kept'), text: 'more than a row needs' }])).toEqual([row(THREAD, 'Kept')]);
    localStorage.setItem(RECENT_KEY, '{broken');
    __resetRecentForTests({ keepStorage: true });
    expect(renderHook(() => useRecent()).result.current).toEqual([]);
  });

  it('a bot’s connector from before 0.8.4 opens in Connectors, once', () => {
    const was = (ref: object, name: string) => row(place({ kind: 'page', ref } as never), name);
    const binding = { connectorId: 'ada:b1', name: 'Builds' };
    expect(parseRecent([was({ kind: 'settings-connector', ...binding }, 'Builds'), was({ kind: 'connectors', ...binding }, 'Builds'), was({ kind: 'settings-connector' }, 'Broken')]))
      .toEqual([was({ kind: 'connectors', ...binding }, 'Builds')]);
  });

  it('leaves out what a restart does not bring back', () => {
    const at = (value: NavPlace, file: NavLocation['file'] = null) => recentTargets({ place: value, file }).map(recentKey);
    expect(at({ kind: 'page', ref: { kind: 'new-chat', key: 'k' } as never })).toEqual([]);
    expect(at({ kind: 'page', ref: { kind: 'doc', docId: 'd', name: 'Diff' } as never })).toEqual([]);
    expect(at({ kind: 'session', sessionId: 's' }, { kind: 'attachment', key: 'a', name: 'pic.png', url: 'x' })).toEqual(['session:s']);
    expect(at({ kind: 'session', sessionId: 's' }, { kind: 'file', workingTreeId: 't', path: 'a.ts' })).toEqual(['session:s', 'file:t:a.ts']);
  });
});

describe('useNavigation', () => {
  /** An app that opens `slow` places only when `load` says so. */
  function useApp(slow: string[], gone: string[]) {
    const [location, setLocation] = useState<NavLocation>(EMPTY);
    const waiting = useRef<NavLocation | null>(null);
    const id = (value: NavLocation) => (value.place.kind === 'session' ? value.place.sessionId : 'empty');
    const nav = useNavigation({
      location,
      exists: value => id(value) !== 'empty' && !gone.includes(id(value)),
      open: value => { if (slow.includes(id(value))) waiting.current = value; else setLocation(value); },
      describe: target => ({ name: 'place' in target ? `Session ${(target.place as { sessionId: string }).sessionId}` : 'file', context: 'repo' }),
    });
    return { nav, here: id(location), show: (value: string) => setLocation(session(value)), load: () => setLocation(waiting.current!) };
  }
  const start = (slow: string[] = [], gone: string[] = []) => {
    const view = renderHook(() => useApp(slow, gone));
    const app = () => view.result.current;
    return { ...view, app, click: (value: string) => { fireEvent.pointerDown(document.body); act(() => app().show(value)); fireEvent.click(document.body); }, go: (delta: -1 | 1) => act(() => app().nav.go(delta)) };
  };
  const listed = () => (JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as RecentPlace[]).map(item => item.name.replace('Session ', ''));

  it('records what the owner opens, not what start-up brings back', () => {
    const { app, click, go } = start();
    act(() => app().show('restored'));
    act(() => app().show('restored-2'));
    expect([app().nav.canGoBack, app().nav.canGoForward, listed()]).toEqual([false, false, []]);
    click('a');
    click('b');
    expect(listed()).toEqual(['b', 'a', 'restored-2']);
    go(-1);
    go(-1);
    expect([app().here, app().nav.canGoBack, app().nav.canGoForward]).toEqual(['restored-2', false, true]);
    expect(listed()).toEqual(['b', 'a', 'restored-2']);
  });

  it('a slow target: the buttons already count from it, and nothing on the way is recorded', () => {
    const { app, click, go } = start(['b']);
    for (const id of ['a', 'b', 'c']) click(id);
    go(-1);
    expect([app().here, app().nav.canGoBack, app().nav.canGoForward]).toEqual(['c', true, true]);
    act(() => app().show('other')); // something else shows while it loads
    act(() => app().load());
    expect([app().here, app().nav.canGoBack, app().nav.canGoForward]).toEqual(['b', true, true]);
    go(1);
    expect([app().here, app().nav.canGoForward]).toEqual(['c', false]);
    go(-1);
    go(-1); // a second click before b is there
    expect([app().here, app().nav.canGoBack]).toEqual(['a', false]);
  });

  it('Forward right after a Back that still loads stays where it is', () => {
    const { app, click, go } = start(['a']);
    click('a');
    click('b');
    go(-1);
    go(1);
    expect([app().here, app().nav.canGoBack, app().nav.canGoForward]).toEqual(['b', true, false]);
    click('c');
    go(-1);
    expect(app().here).toBe('b');
  });

  it('a target deleted while it loads is not waited for', () => {
    const gone: string[] = [];
    const { app, click, go, rerender } = start(['a'], gone);
    click('a');
    click('b');
    go(-1);
    gone.push('a');
    rerender();
    expect([app().nav.canGoBack, app().nav.canGoForward]).toEqual([false, false]);
    click('c');
    go(-1);
    expect(app().here).toBe('b');
  });

  it('closing something is no visit, whatever shows then; the next click is one again', () => {
    const { app, click, go } = start();
    for (const id of ['a', 'b']) click(id);
    fireEvent.pointerDown(document.body);
    act(() => { app().nav.closed(); app().show('a'); });
    expect([app().nav.canGoBack, app().nav.canGoForward]).toEqual([false, true]);
    click('c');
    go(-1);
    expect([app().here, app().nav.canGoBack]).toEqual(['a', false]);
  });

  it('a notification clicked outside the window is a visit; Clear forgets all of them', () => {
    const { app, click } = start();
    click('a');
    act(() => { app().nav.intent(); app().show('from-notification'); });
    expect(app().nav.canGoBack).toBe(true);
    act(() => app().nav.clear());
    expect([app().nav.canGoBack, app().nav.canGoForward, localStorage.getItem(RECENT_KEY)]).toEqual([false, false, null]);
  });
});

describe('places in the app', () => {
  const runtime = (over: { loaded?: boolean; channels?: string[]; root?: string | null } = {}) => {
    const channels = over.channels ?? ['build', 'dm-ada'];
    const directory = channels.map(id => ({ channelId: id, kind: id.startsWith('dm') ? 'dm' : 'group', title: id }));
    return {
      store: { getSnapshot: () => ({ directoryLoaded: over.loaded ?? true, directory, channels: new Map([['build', { threads: new Map([['m1', { root: { text: over.root ?? '**Check** the build\nmore' } }]]) }]]) }), entry: (id: string) => directory.find(item => item.channelId === id) ?? null, subscribe: () => () => undefined },
      requestPane: (id: string, pane: never) => writePane(id, pane),
    } as unknown as HostConversationsRuntime;
  };
  const facts = (over: Partial<PlaceFacts> = {}): PlaceFacts => ({
    conversations: runtime(), conversationsUnavailable: false, bots: [{ id: 'ada', name: 'Ada' }] as never, trees: [{ id: 'tree', path: '/repo/shop' }] as never,
    sideChats: [{ id: 'side' }] as never, hasDocument: id => id === 'open', isDeleted: id => id === 'deleted', hasTab: () => true, ...over,
  });

  it('is the page or the tab in front, what is open in it and the file beside it', () => {
    const at = (shown: TabRef | PageRef | null, rightView: string | null = null) => locationOf({ shown, view: 'im', section: 'appearance', rightView });
    expect(at(null)).toEqual(EMPTY);
    writePane('build', { kind: 'thread', rootId: 'm1' });
    setBotWorker('ada', 'w1');
    updatePreview(state => openPreview(state, { kind: 'file', workingTreeId: 'tree', path: 'a.ts' }));
    expect(at({ kind: 'conversation', channelId: 'build' })).toEqual({ place: { kind: 'conversation', channelId: 'build', rootId: 'm1' }, file: null });
    expect(at({ kind: 'bot', botId: 'ada' }, 'preview')).toMatchObject({ place: { kind: 'bot', botId: 'ada', workerId: 'w1' }, file: { kind: 'file', path: 'a.ts' } });
    expect(at({ kind: 'chat', sessionId: 's' }, 'browser')).toMatchObject({ place: { kind: 'session', sessionId: 's' }, file: null });
    // Preview stays beside Settings too.
    expect(at({ kind: 'settings' }, 'preview')).toMatchObject({ place: { kind: 'settings', section: 'appearance' }, file: { path: 'a.ts' } });
    expect(at({ kind: 'automations' })).toMatchObject({ place: { kind: 'page', ref: { kind: 'automations' } } });
    writePane('build', { kind: 'tasks' });
    expect(at({ kind: 'conversation', channelId: 'build' })).toMatchObject({ place: { rootId: null } });
  });

  it.each<[string, { place?: NavPlace; file?: NavLocation['file'] }, Partial<PlaceFacts>, boolean, boolean]>([
    ['a channel', { place: { kind: 'conversation', channelId: 'build', rootId: null } }, {}, true, false],
    ['a channel left', { place: { kind: 'conversation', channelId: 'old', rootId: null } }, {}, false, true],
    ['a channel while the directory loads', { place: { kind: 'conversation', channelId: 'old', rootId: null } }, { conversations: runtime({ loaded: false }) }, true, false],
    ['a channel with no conversations on this Host', { place: { kind: 'conversation', channelId: 'build', rootId: null } }, { conversations: null, conversationsUnavailable: true }, false, false],
    ['a bot', { place: { kind: 'bot', botId: 'ada', workerId: null } }, {}, true, false],
    ['a deleted bot', { place: { kind: 'bot', botId: 'gone', workerId: null } }, {}, false, true],
    ['a bot while bots load', { place: { kind: 'bot', botId: 'gone', workerId: null } }, { bots: null }, true, false],
    ['a deleted Worker', { place: { kind: 'bot', botId: 'ada', workerId: 'deleted' } }, {}, false, true],
    ['a session', { place: { kind: 'session', sessionId: 's' } }, {}, true, false],
    ['a deleted session', { place: { kind: 'session', sessionId: 'deleted' } }, {}, false, true],
    ['a view with no tab open, whatever another one has', { place: { kind: 'empty', view: 'im' } }, { hasTab: view => view !== 'im' }, true, false],
    ['a view that was empty and has a tab now', { place: { kind: 'empty', view: 'im' } }, { hasTab: view => view === 'im' }, false, false],
    ['a new session nobody has started', { place: { kind: 'page', ref: { kind: 'new-chat' } } }, { hasTab: (view, id) => view === 'bots' && id === 'new-chat:' }, true, false],
    ['one that became its session', { place: { kind: 'page', ref: { kind: 'new-chat' } } }, { hasTab: (_view, id) => id !== 'new-chat:' }, false, false],
    ['Settings', { place: { kind: 'settings', section: 'general' } }, {}, true, false],
    ['a file', { file: { kind: 'file', workingTreeId: 'tree', path: 'a.ts' } }, {}, true, false],
    ['a file in a worktree that is gone', { file: { kind: 'file', workingTreeId: 'old', path: 'a.ts' } }, {}, false, false],
    ['a closed side chat', { file: { kind: 'sidechat', sideChatId: 'closed', parentSessionId: 's' } }, {}, false, false],
    ['a document that is still open', { file: { kind: 'doc', docId: 'open', name: 'Diff' } }, {}, true, false],
    ['a closed document', { file: { kind: 'doc', docId: 'closed', name: 'Diff' } }, {}, false, false],
    ['the memory of a deleted bot', { place: { kind: 'page', ref: { kind: 'memory', botId: 'gone', path: 'MEMORY.md' } } }, {}, false, true],
  ])('%s: can it open, is it gone for good', (_name, target, over, exists, gone) => {
    expect([placeExists(facts(over), target), placeGone(facts(over), target)]).toEqual([exists, gone]);
  });

  function lend(...start: Array<TabRef | PageRef>) {
    let state = start.reduce((shown, ref) => openRef(shown, ref), initialScreens());
    const calls: string[] = [];
    const app: PlaceActions = {
      conversations: runtime(), rightView: null, showView: view => { state = showView(state, view); }, open: ref => { state = openRef(state, ref); }, isArchived: id => id === 'archived',
      openSession: id => calls.push(`session ${id}`), openSettings: section => calls.push(`settings ${section}`), openFile: file => calls.push(`file ${(file as { path: string }).path}`),
      closeFile: () => calls.push('close file'),
    };
    return { app, calls, shown: () => pageOf(state) ?? tabOnScreen(state)?.ref ?? state.view, tabs: (view: ViewId) => state.views[view].panes.flatMap(pane => pane.tabs.map(item => item.ref.kind)) };
  }

  it('opens a place in its view, with its thread or Worker and its file', () => {
    const { app, calls, shown } = lend({ kind: 'chat', sessionId: 's' });
    openLocation(app, { place: { kind: 'conversation', channelId: 'build', rootId: 'm1' }, file: { kind: 'file', workingTreeId: 'tree', path: 'a.ts' } });
    expect([shown(), readPane('build'), calls]).toEqual([{ kind: 'conversation', channelId: 'build' }, { kind: 'thread', rootId: 'm1' }, ['file a.ts']]);
    openLocation(app, { place: { kind: 'conversation', channelId: 'build', rootId: null }, file: null });
    expect(readPane('build')).toBeNull();
    openLocation(app, { place: { kind: 'bot', botId: 'ada', workerId: 'w1' }, file: null });
    expect([shown(), botWorker('ada')]).toEqual([{ kind: 'bot', botId: 'ada' }, 'w1']);
    openLocation(app, { place: { kind: 'im', view: 'later' }, file: null });
    expect(shown()).toEqual({ kind: 'im', view: 'later' });
  });

  it('Back out of Settings leaves an empty view empty', () => {
    const { app, shown } = lend({ kind: 'settings' });
    openLocation(app, EMPTY);
    expect(shown()).toBe('im');
  });

  it('keeps another pane open in the channel (Tasks), closes the file, and leaves Settings in one step', () => {
    writePane('build', { kind: 'tasks' });
    updatePreview(state => openPreview(state, { kind: 'file', workingTreeId: 'tree', path: 'a.ts' }));
    const { app, calls, shown } = lend({ kind: 'chat', sessionId: 's' }, { kind: 'settings' });
    openLocation({ ...app, rightView: 'preview' }, { place: { kind: 'conversation', channelId: 'build', rootId: null }, file: null });
    expect([readPane('build'), calls, shown()]).toEqual([{ kind: 'tasks' }, ['close file'], { kind: 'conversation', channelId: 'build' }]);
  });

  it('an archived session opens through the app, read-only; Settings through its page', () => {
    const { app, calls, shown } = lend({ kind: 'chat', sessionId: 's' });
    openLocation(app, { place: { kind: 'session', sessionId: 'archived' }, file: null });
    openLocation(app, { place: { kind: 'settings', section: 'chat' }, file: null });
    expect([shown(), calls]).toEqual([{ kind: 'chat', sessionId: 's' }, ['session archived', 'settings chat']]);
  });

  it('a History row opens in its own view, a file beside what is there', () => {
    const { app, calls, shown, tabs } = lend({ kind: 'chat', sessionId: 's' });
    openRecent(app, THREAD);
    openRecent(app, CART);
    openRecent(app, place({ kind: 'page', ref: { kind: 'automations' } }));
    expect([shown(), tabs('im'), tabs('bots'), calls]).toEqual([{ kind: 'automations' }, ['conversation'], ['chat'], ['file src/cart.ts']]);
    // Like Back and Forward, in a tab of its own.
    openLocation(app, { place: { kind: 'bot', botId: 'ada', workerId: null }, file: undefined });
    expect([shown(), tabs('bots')]).toEqual([{ kind: 'bot', botId: 'ada' }, ['chat', 'bot']]);
  });

  it('says what each place is and where it belongs', () => {
    const words: PlaceWords = {
      conversations: runtime(), bots: [{ id: 'ada', name: 'Ada' }] as never, trees: [{ id: 'tree', path: '/repo/shop' }] as never,
      session: id => (id === 'unknown' ? undefined : { id, name: id === 'w1' ? 'Fix the cart' : 'Refactor' } as never), repoName: () => 'shop',
      describe: ref => ({ title: 'channelId' in ref ? ref.channelId : 'path' in ref ? String(ref.path).split('/').at(-1)! : 'botId' in ref ? 'Ada' : ref.kind === 'chat' ? 'Refactor' : ref.kind, icon: null }) as never,
      t: key => EN[key] ?? key,
    };
    const say = (target: RecentTarget) => { const found = describePlace(words, target); return found && [found.name, found.context]; };
    expect(say(BUILD)).toEqual(['build', 'Channel']);
    expect(say(THREAD)).toEqual(['Check the build', 'Thread in #build']);
    expect(say(place({ kind: 'conversation', channelId: 'dm-ada', rootId: null }))).toEqual(['dm-ada', 'Direct message']);
    expect(say(place({ kind: 'conversation', channelId: 'left', rootId: null }))).toBeNull();
    expect(say(place({ kind: 'bot', botId: 'ada', workerId: 'w1' }))).toEqual(['Fix the cart', 'Worker of Ada']);
    expect(say(place({ kind: 'session', sessionId: 's' }))).toEqual(['Refactor', 'shop']);
    expect(say(place({ kind: 'session', sessionId: 'unknown' }))).toBeNull();
    expect(say(place({ kind: 'settings', section: 'appearance' }))).toEqual(['Appearance', 'Settings']);
    expect(say(CART)).toEqual(['cart.ts', 'shop/src']);
    expect(say(place({ kind: 'page', ref: { kind: 'memory', botId: 'ada', path: 'MEMORY.md' } }))).toEqual(['MEMORY.md', 'Ada']);
  });

  it.each([['**Bold** and `code`', 'Bold and code'], ['\n\n> quoted\nmore', 'quoted'], ['## Title', 'Title'], ['```ts\nconst a = 1;', 'const a = 1;'], ['[the run](https://example.test) failed', 'the run failed'], ['snake_case stays', 'snake_case stays'], [null, '']])('firstWords(%j)', (text, expected) => {
    expect(firstWords(text)).toBe(expected);
  });
});

describe('the History popover', () => {
  const NOW = new Date('2026-12-24T12:00:00Z').getTime();
  const NAMES: Record<string, [string, string]> = { 'conversation:build': ['Build', 'Channel'], 'conversation:build:m1': ['Check the build', 'Thread in #Build'], 'file:tree:src/cart.ts': ['cart.ts', 'shop/src'] };
  const menu = (props: Partial<HistoryMenuProps> = {}) => {
    const onOpen = vi.fn();
    const onClear = vi.fn(() => updateRecent(() => []));
    render(<LocaleProvider locale="en"><HistoryMenu here={[]} exists={() => true} gone={() => false} onOpen={onOpen} onClear={onClear}
      describe={target => { const [name, context] = NAMES[recentKey(target)] ?? []; return name ? { name, context: context!, icon: <svg /> } : null; }} {...props} /></LocaleProvider>);
    return { onOpen, onClear, button: screen.getByRole('button', { name: 'History' }) };
  };
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    updateRecent(() => [row(THREAD, 'Old name', NOW - 5_000), row(CART, 'cart.ts', NOW - 5 * 60_000), row(BUILD, 'Build', NOW - 3 * 3_600_000)]);
  });
  afterEach(() => vi.restoreAllMocks());

  it('lists places newest first with name, context and time, by their names now', async () => {
    const { button } = menu();
    expect([button.getAttribute('aria-expanded'), button.getAttribute('aria-haspopup')]).toEqual(['false', 'menu']);
    await userEvent.click(button);
    const list = screen.getByRole('menu', { name: 'History' });
    expect(within(list).getAllByTestId('history-row').map(item => item.textContent)).toEqual(['Check the buildThread in #Buildnow', 'cart.tsshop/src5m', 'BuildChannel3h']);
  });

  it('is all keyboard: opens on the last place, moves, wraps, opens it, closes back to the button', async () => {
    const user = userEvent.setup();
    const { button, onOpen } = menu();
    button.focus();
    await user.keyboard('{Enter}');
    const focus = () => chosenItem()?.dataset.entry ?? document.activeElement;
    expect(focus()).toBe('conversation:build:m1');
    await user.keyboard('{ArrowDown}');
    expect(focus()).toBe('file:tree:src/cart.ts');
    await user.keyboard('{End}{ArrowDown}');
    expect(focus()).toBe('conversation:build:m1');
    await user.keyboard('{ArrowUp}');
    expect(focus()).toBe('clear');
    await user.keyboard('{ArrowUp}');
    expect(focus()).toBe('conversation:build');
    await user.keyboard('{Home}{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(focus()).toBe(button);
    await user.keyboard('{Enter}{ArrowDown}{Enter}');
    expect(onOpen.mock.calls).toEqual([[CART]]);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('leaves out where you are and what cannot open; what is gone for good leaves the device too', async () => {
    const { button } = menu({ here: [THREAD], exists: target => target !== CART, gone: target => recentKey(target) === 'conversation:build' });
    await userEvent.click(button);
    expect(screen.queryAllByTestId('history-row')).toHaveLength(0);
    expect((JSON.parse(localStorage.getItem(RECENT_KEY)!) as RecentPlace[]).map(item => recentKey(item.target))).toEqual(['conversation:build:m1', 'file:tree:src/cart.ts']);
  });

  it('Clear empties it and says so; the focus stays in the menu', async () => {
    const { button, onClear } = menu();
    await userEvent.click(button);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Clear' }));
    expect(onClear).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent('Places you visit show up here.');
    expect(screen.queryByRole('menuitem')).toBeNull();
    expect(screen.getByRole('menu')).toHaveFocus();
  });

  it('closes on a click elsewhere', async () => {
    const { button } = menu();
    await userEvent.click(button);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('the keys', () => {
  function Keys({ onCommand, taken = false }: { onCommand: (command: KeymapCommand) => void; taken?: boolean }) {
    useAppShortcuts({ authenticated: true, activeSessionId: null, sessionsRef: useRef([]), ops: { dispatch: vi.fn() } as never, paletteOpen: false, setPaletteOpen: vi.fn(), onCommand });
    return <textarea aria-label="Message" onKeyDown={event => { if (taken) event.preventDefault(); }} />;
  }
  it('⌘[ and ⌘] work while typing, except where a field means something else by them', () => {
    const onCommand = vi.fn();
    const { rerender } = render(<Keys onCommand={onCommand} />);
    const field = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(field, { key: '[', metaKey: true });
    fireEvent.keyDown(field, { key: ']', metaKey: true });
    fireEvent.keyDown(field, { key: '[' });
    expect(onCommand.mock.calls).toEqual([['navigation.back'], ['navigation.forward']]);
    rerender(<Keys onCommand={onCommand} taken />);
    fireEvent.keyDown(field, { key: '[', metaKey: true });
    expect(onCommand).toHaveBeenCalledTimes(2);
  });
});
