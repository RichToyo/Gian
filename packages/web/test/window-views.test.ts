// Three views with their own tabs, and the pages over them (v0.8.4).
import { describe, expect, it } from 'vitest';
import { closeTabs, initialWorkbench, type PageRef, type TabRef } from '../src/workbench/model.js';
import {
  changeView,
  changeViews,
  initialScreens,
  isElsewhere,
  leavePage,
  openRef,
  pageOf,
  panesOnScreen,
  parseScreens,
  reopenIn,
  serializeScreens,
  showPage,
  showView,
  tabOnScreen,
  viewOf,
  workbenchOf,
  VIEWS,
  type Screens,
  type ViewId,
} from '../src/workbench/views.js';

const chat = (sessionId: string): TabRef => ({ kind: 'chat', sessionId });
const channel = (channelId: string): TabRef => ({ kind: 'conversation', channelId });
const file = (path: string): TabRef => ({ kind: 'file', workingTreeId: 'tree', path });
/** Everything that opens in the main pane, by where it does. */
const HOME: Record<ViewId, TabRef[]> = {
  im: [channel('build'), { kind: 'im', view: 'threads' }, { kind: 'im', view: 'later' }, { kind: 'im', view: 'drafts' }],
  bots: [chat('a'), { kind: 'new-chat' }, { kind: 'bot', botId: 'ada' }, { kind: 'memory', botId: 'ada', path: 'MEMORY.md' },
    { kind: 'sidechat', sideChatId: 'q', parentSessionId: 'a' }, { kind: 'panel', sessionId: 'a', panel: { kind: 'summary' } }],
  files: [file('a.ts'), { kind: 'doc', docId: 'd1', path: '/repo/a.md' }],
};
const PAGES: PageRef[] = [{ kind: 'settings' }, { kind: 'agents' }, { kind: 'automations' }, { kind: 'connectors' }];

/** What is on screen and what each view has: `im build [build, release]`. */
const row = (state: Screens, view: ViewId) => state.views[view].panes.map(pane => pane.tabs.map(tab => tab.id + (tab.id === pane.activeTabId ? '*' : ''))).flatMap((ids, index) => (index > 0 ? ['|', ...ids] : ids));
const rows = (state: Screens) => ({ im: row(state, 'im'), bots: row(state, 'bots'), files: row(state, 'files') });
const all = (...refs: Array<TabRef | PageRef>) => refs.reduce((state, ref) => openRef(state, ref), initialScreens());

describe('which view something belongs to', () => {
  it.each(VIEWS.flatMap(view => HOME[view].map(ref => [ref.kind, ref, view] as const)))('%s', (_kind, ref, view) => {
    expect(viewOf(ref)).toBe(view);
    // It opens there from everywhere, and nowhere else.
    for (const from of VIEWS) {
      const state = openRef(showView(initialScreens(), from), ref);
      expect(state.view).toBe(view);
      expect(VIEWS.filter(id => state.views[id].panes.some(pane => pane.tabs.length > 0))).toEqual([view]);
    }
  });
});

describe('the rail', () => {
  it('switches the main area, and each view has its own tabs and front one', () => {
    let state = all(channel('build'), channel('release'), chat('a'), chat('b'), file('a.ts'));
    expect(rows(state)).toEqual({ im: ['conversation:build', 'conversation:release*'], bots: ['chat:a', 'chat:b*'], files: ['file:tree:a.ts*'] });
    const before = state.views;
    for (const view of VIEWS) {
      state = showView(state, view);
      expect(workbenchOf(state)).toBe(before[view]);
    }
    expect(tabOnScreen(showView(state, 'im'))?.id).toBe('conversation:release');
    state = openRef(showView(state, 'bots'), chat('c'));
    expect(rows(state)).toEqual({ im: ['conversation:build', 'conversation:release*'], bots: ['chat:a', 'chat:b', 'chat:c*'], files: ['file:tree:a.ts*'] });
  });
});

describe('something of another view', () => {
  const from = () => all(chat('a'), chat('b'), channel('build'));

  it('is shown there in its own tab, and the view comes with it', () => {
    const state = openRef(from(), chat('c'));
    expect([state.view, rows(state)]).toEqual(['bots', { im: ['conversation:build*'], bots: ['chat:a', 'chat:b', 'chat:c*'], files: [] }]);
    // What is open there already just comes forward.
    expect(row(openRef(from(), chat('a')), 'bots')).toEqual(['chat:a*', 'chat:b']);
  });

  it('waits behind the one in front there when asked to, and nothing else moves', () => {
    const start = from();
    const state = openRef(start, chat('c'), { background: true });
    expect([state.view, rows(state)]).toEqual(['im', { im: ['conversation:build*'], bots: ['chat:a', 'chat:b*', 'chat:c'], files: [] }]);
    // An open one stays where it is, and the front tab there in front.
    expect(openRef(start, chat('a'), { background: true })).toBe(start);
    // The same from a page.
    const settings = showPage(showView(start, 'bots'), 'settings');
    const behind = openRef(settings, chat('c'), { background: true });
    expect([pageOf(behind)?.kind, row(behind, 'bots')]).toEqual(['settings', ['chat:a', 'chat:b*', 'chat:c']]);
    // In its own view it is the ordinary rule.
    expect(isElsewhere(showView(start, 'bots'), chat('c'))).toBe(false);
  });

  it('knows nothing of the panes of the view the click was in', () => {
    const start = openRef(from(), channel('release'), { target: 'other' });
    expect(start.views.im.panes).toHaveLength(2);
    const state = openRef(start, chat('c'), { target: 'other', relativeTo: 'pane-1' });
    expect(row(state, 'bots')).toEqual(['chat:a', 'chat:b', 'chat:c*']);
    expect(state.views.im.panes).toHaveLength(2);
  });
});

describe('Settings, Agents, Automations and Connectors', () => {
  it.each(PAGES.map(ref => [ref.kind, ref] as const))('%s is a page: no tab, one of it, over the view it was opened from', (kind, ref) => {
    const start = all(channel('build'), chat('a'));
    const state = openRef(openRef(start, ref, { target: 'other' }), ref);
    expect(state.views).toBe(start.views);
    expect(state.over).toEqual([kind]);
    // No tab is on screen, for the keys as for the eye.
    expect([tabOnScreen(state), panesOnScreen(state)]).toEqual([undefined, []]);
    expect(leavePage(state)).toEqual({ ...start, pages: { [kind]: ref } });
  });

  it('opens where it was left; another automation is the same page', () => {
    let state = showPage(initialScreens(), { kind: 'automations', scheduleId: 'daily' });
    state = showView(state, 'bots');
    expect(pageOf(state)).toBeNull();
    state = showPage(state, 'automations');
    expect(pageOf(state)).toEqual({ kind: 'automations', scheduleId: 'daily' });
    state = showPage(state, { kind: 'automations', scheduleId: 'weekly' });
    expect([state.over, pageOf(state)]).toEqual([['automations'], { kind: 'automations', scheduleId: 'weekly' }]);
    expect(showPage(state, 'automations')).toBe(state);
  });

  it('one over the other: Settings goes back to a page of the rail; those take each other’s place', () => {
    let state = showPage(showPage(all(chat('a')), 'agents'), { kind: 'automations', scheduleId: 'daily' });
    expect(state.over).toEqual(['automations']);
    state = showPage(state, 'settings');
    expect(state.over).toEqual(['automations', 'settings']);
    expect(pageOf(leavePage(state))).toEqual({ kind: 'automations', scheduleId: 'daily' });
    expect(tabOnScreen(leavePage(leavePage(state)))?.id).toBe('chat:a');
    // From Settings to a page of the rail: Settings isn't under it.
    expect(showPage(state, 'connectors').over).toEqual(['connectors']);
  });

  it('a session opened from one is shown in Bots', () => {
    const state = openRef(showPage(all(channel('build')), 'automations'), chat('run'));
    expect([state.view, state.over, tabOnScreen(state)?.id]).toEqual(['bots', [], 'chat:run']);
  });
});

it('a closed tab comes back in the view on screen, also from a page over it', () => {
  let state = all(channel('build'), channel('release'), chat('a'));
  state = changeViews(state, tabs => closeTabs(closeTabs(tabs, ['conversation:build']), ['chat:a']));
  state = showPage(showView(state, 'im'), 'settings');
  state = reopenIn(state, () => true);
  expect([state.view, state.over, rows(state)]).toEqual(['im', [], { im: ['conversation:build*', 'conversation:release'], bots: [], files: [] }]);
  // Nothing left to open: the page stays.
  const settings = showPage(state, 'settings');
  expect(reopenIn(settings, () => true)).toBe(settings);
});

it('changing nothing gives the same state, so nothing renders for it', () => {
  const state = all(channel('build'), chat('a'));
  expect(changeViews(state, tabs => tabs)).toBe(state);
  expect(changeView(state, 'im', tabs => tabs)).toBe(state);
  expect(showView(state, state.view)).toBe(state);
  expect(leavePage(state)).toBe(state);
});

describe('stored', () => {
  const again = (state: Screens, listed: ViewId = 'im') => parseScreens(JSON.parse(JSON.stringify(serializeScreens(state))) as Record<string, unknown>, listed);
  const old = (tabs: object[], active: string | null, more: object = {}) => ({ workbench: { v: 1, panes: [{ id: 'pane-1', tabs: tabs.map(ref => ({ ref })), active }], focused: 'pane-1', split: 0.5, ...more } });

  it('comes back as it was: views, tabs, panes and pages', () => {
    let state = all(channel('build'), channel('release'), chat('a'), file('a.ts'));
    state = openRef(showView(state, 'bots'), chat('b'), { target: 'other' });
    state = showPage(state, { kind: 'connectors', connectorId: 'ada:mail', name: 'Mail' });
    const back = again(state);
    expect(rows(back)).toEqual({ im: ['conversation:build', 'conversation:release*'], bots: ['chat:a*', '|', 'chat:b*'], files: ['file:tree:a.ts*'] });
    expect([back.view, back.over, back.pages]).toEqual(['bots', ['connectors'], { connectors: { kind: 'connectors', connectorId: 'ada:mail', name: 'Mail' } }]);
  });

  it('a bot’s connector had a page of its own until 0.8.4: it comes back in Connectors', () => {
    const binding = { connectorId: 'ada:b1', name: 'Builds' };
    const stored = (over: string[], pages: object) => {
      const state = parseScreens({ views: {}, view: 'bots', over, pages }, 'bots');
      return [state.over, state.pages];
    };
    const there = { connectors: { kind: 'connectors', ...binding } };
    // Opened from the rail, and in Settings.
    expect(stored(['connectors'], { connectors: { kind: 'connectors', ...binding } })).toEqual([['connectors'], there]);
    expect(stored(['settings', 'settings-connector'], { 'settings-connector': { kind: 'settings-connector', ...binding } })).toEqual([['connectors'], there]);
    // One that wasn't on screen doesn't take the place of what Connectors shows.
    const other = { kind: 'connectors', entryId: 'notes' };
    expect(stored(['settings'], { connectors: other, 'settings-connector': { kind: 'settings-connector', ...binding } })).toEqual([['settings'], { connectors: other }]);
    // The form for a new one had only the bot: the page opens, with nothing picked.
    for (const form of [{ connectorId: 'ada', name: 'New connector' }, { connectorId: 'ada', name: 'Builds', attach: 'Builds' }]) {
      expect(stored(['connectors'], { connectors: { kind: 'connectors', ...form } })).toEqual([['connectors'], { connectors: { kind: 'connectors' } }]);
    }
    expect(stored(['settings', 'settings-connector'], { 'settings-connector': { kind: 'settings-connector', connectorId: 7 } })).toEqual([['settings'], {}]);
    // As a tab, from before there were views.
    const tab = parseScreens(old([{ kind: 'connectors', ...binding }], 'connector:ada:b1'), 'bots');
    expect([tab.over, tab.pages]).toEqual([['connectors'], there]);
  });

  it('a damaged part is left out: a tab in the wrong view, an unknown view or page', () => {
    const stored = JSON.parse(JSON.stringify(serializeScreens(all(channel('build'), chat('a'))))) as Record<string, Record<string, unknown>>;
    stored.views!.files = stored.views!.im;
    const back = parseScreens({ ...stored, view: 'nope', over: ['settings', 'nope', 'settings', 7], pages: { automations: { kind: 'automations', scheduleId: 3 }, x: null } }, 'bots');
    expect(rows(back)).toEqual({ im: ['conversation:build*'], bots: ['chat:a*'], files: [] });
    expect([back.view, back.over, pageOf(back)]).toEqual(['bots', ['settings'], { kind: 'settings' }]);
    expect(parseScreens({ views: 'x', workbench: 7 }, 'im')).toEqual(initialScreens());
  });

  it('one row from before: every tab in its view, in its order, and the one in front stays there', () => {
    const tabs = [chat('a'), channel('build'), file('a.ts'), chat('b'), channel('release')];
    const state = parseScreens(old(tabs, 'chat:a'), 'im');
    expect([state.view, rows(state)]).toEqual(['bots', { im: ['conversation:build', 'conversation:release*'], bots: ['chat:a*', 'chat:b'], files: ['file:tree:a.ts*'] }]);
  });

  it('two panes stay in the view of the focused one; the other’s tabs go to theirs, its front one in front', () => {
    const pane = (id: string, refs: TabRef[], active: string) => ({ id, tabs: refs.map(ref => ({ ref })), active });
    const stored = (focused: string) => ({ workbench: { v: 1, focused, split: 0.4, panes: [
      pane('pane-1', [channel('build'), channel('release'), chat('a')], 'conversation:build'),
      pane('pane-2', [chat('b'), chat('c'), channel('design')], 'chat:b'),
    ] } });
    const right = parseScreens(stored('pane-2'), 'im');
    expect([right.view, rows(right)]).toEqual(['bots', { im: ['conversation:build*', 'conversation:release', 'conversation:design'], bots: ['chat:a*', '|', 'chat:b*', 'chat:c'], files: [] }]);
    expect([right.views.bots.focusedPaneId, right.views.bots.split]).toEqual(['pane-2', 0.4]);
    const left = parseScreens(stored('pane-1'), 'im');
    expect([left.view, rows(left)]).toEqual(['im', { im: ['conversation:build*', 'conversation:release', '|', 'conversation:design*'], bots: ['chat:a', 'chat:b*', 'chat:c'], files: [] }]);
  });

  it('Settings in front stays in front, over the view whose list was there', () => {
    const state = parseScreens(old([channel('build'), chat('a'), { kind: 'settings' }], 'settings'), 'bots');
    expect([state.view, pageOf(state), rows(state)]).toEqual(['bots', { kind: 'settings' }, { im: ['conversation:build*'], bots: ['chat:a*'], files: [] }]);
    // The list there had nothing open: the view that has something.
    expect(parseScreens(old([chat('a'), { kind: 'settings' }], 'settings'), 'im').view).toBe('bots');
  });

  it('only an automation, two of them, or nothing', () => {
    const one = parseScreens(old([{ kind: 'automations', scheduleId: 'daily', name: 'Daily' }], 'automation:daily'), 'bots');
    expect([one.view, pageOf(one), one.views.bots]).toEqual(['bots', { kind: 'automations', scheduleId: 'daily', name: 'Daily' }, initialWorkbench()]);
    const two = parseScreens(old([{ kind: 'automations', scheduleId: 'daily' }, { kind: 'automations', scheduleId: 'weekly' }, chat('a')], 'automation:daily'), 'im');
    expect([two.over, two.pages.automations]).toEqual([['automations'], { kind: 'automations', scheduleId: 'daily' }]);
    expect(leavePage(two).view).toBe('bots');
    expect(parseScreens({}, 'files')).toEqual({ ...initialScreens(), view: 'files' });
  });

  it('an older version finds every tab in its one row, and what it stores is sorted again', () => {
    const state = showView(all(channel('build'), chat('a'), file('a.ts'), { kind: 'settings' }), 'bots');
    const { workbench } = serializeScreens(state);
    expect(workbench.panes).toHaveLength(1);
    expect([workbench.v, workbench.panes[0]!.active, workbench.panes[0]!.tabs.map(tab => tab.ref)]).toEqual([1, 'chat:a', [chat('a'), channel('build'), file('a.ts')]]);
    expect(rows(parseScreens({ workbench }, 'im'))).toEqual(rows(state));
  });

  it('a view emptied by hand stays empty', () => {
    const state = changeView(all(channel('build'), chat('a')), 'bots', tabs => closeTabs(tabs, ['chat:a']));
    expect([row(again(state), 'bots'), again(state).view]).toEqual([[], 'bots']);
  });
});
