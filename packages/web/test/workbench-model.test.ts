import { describe, expect, it } from 'vitest';
import {
  activateTab,
  closeAllTabs,
  closeTabs,
  cycleTab,
  deserializeWorkbench,
  findTab,
  focusPane,
  focusedPane,
  initialWorkbench,
  lastClosed,
  moveTab,
  moveTabToNewPane,
  openTab,
  otherPaneId,
  otherPaneSide,
  pruneTabs,
  reopenTab,
  replaceTabRef,
  serializeWorkbench,
  setSplit,
  splitTab,
  takeOut,
  tabKey,
  type TabRef,
  type WorkbenchState,
} from '../src/workbench/model.js';
import { sessionTabDot } from '../src/workbench/tab-status.js';

const chat = (sessionId: string): TabRef => ({ kind: 'chat', sessionId });
const channel = (channelId: string): TabRef => ({ kind: 'conversation', channelId });
const opened = (...tabs: string[]) => tabs.reduce((state, id) => openTab(state, chat(id)), initialWorkbench());

const closeTab = (state: WorkbenchState, id: string) => closeTabs(state, [id]);

function ids(state: WorkbenchState, pane = 0): string[] {
  return state.panes[pane]!.tabs.map(tab => tab.id);
}

describe('workbench model: everything has a tab of its own', () => {
  it('a click opens one, right after the tab in front, and takes none', () => {
    let state = initialWorkbench();
    const refs: TabRef[] = [chat('a'), channel('x'), { kind: 'bot', botId: 'b' }, { kind: 'im', view: 'later' }, { kind: 'file', workingTreeId: null, path: '/a.md' }, { kind: 'new-chat' }];
    for (const [index, ref] of refs.entries()) {
      state = openTab(state, ref);
      expect([ids(state), focusedPane(state).activeTabId]).toEqual([refs.slice(0, index + 1).map(tabKey), tabKey(ref)]);
    }
    state = openTab(activateTab(state, 'chat:a'), chat('b'));
    expect([ids(state).slice(0, 3), focusedPane(state).activeTabId]).toEqual([['chat:a', 'chat:b', 'conversation:x'], 'chat:b']);
  });

  it('there is no limit, and nothing closes by itself', () => {
    const many = Array.from({ length: 120 }, (_, index) => `s${index}`);
    let state = opened(...many);
    expect(ids(state)).toEqual(many.map(id => `chat:${id}`));
    // The one before is there to come back to for each of them.
    for (const id of [...many].reverse()) {
      expect(focusedPane(state).activeTabId).toBe(`chat:${id}`);
      state = closeTab(state, `chat:${id}`);
    }
  });

  it('brings what is open already to the front, in whichever pane, and never opens it twice', () => {
    const state = opened('a', 'b');
    for (const options of [{}, { background: true }]) {
      const again = openTab(state, chat('a'), options);
      expect([ids(again), focusedPane(again).activeTabId]).toEqual([['chat:a', 'chat:b'], 'chat:a']);
    }
    const two = focusPane(openTab(state, chat('w'), { target: 'other' }), 'pane-1');
    for (const options of [{}, { target: { paneId: 'pane-1' } }]) {
      const again = openTab(two, chat('w'), options);
      expect([ids(again, 0), ids(again, 1), again.focusedPaneId]).toEqual([['chat:a', 'chat:b'], ['chat:w'], 'pane-2']);
    }
    // Dropped somewhere, it goes there.
    expect(ids(openTab(two, chat('w'), { target: { paneId: 'pane-1' }, index: 1 }))).toEqual(['chat:a', 'chat:w', 'chat:b']);
  });

  it('behind the one in front, several wait in the order they were opened', () => {
    let state = activateTab(opened('a', 'z'), 'chat:a');
    state = openTab(state, chat('b'), { background: true });
    state = openTab(state, chat('c'), { background: true });
    expect([ids(state), focusedPane(state).activeTabId]).toEqual([['chat:a', 'chat:b', 'chat:c', 'chat:z'], 'chat:a']);
    // A click goes right after the tab in front, whatever waits there.
    expect(ids(openTab(state, chat('d')))).toEqual(['chat:a', 'chat:d', 'chat:b', 'chat:c', 'chat:z']);
    // Behind another tab it starts again, also when one of them was closed.
    expect(ids(openTab(activateTab(state, 'chat:b'), chat('e'), { background: true }))).toEqual(['chat:a', 'chat:b', 'chat:e', 'chat:c', 'chat:z']);
    expect(ids(openTab(closeTab(state, 'chat:c'), chat('e'), { background: true }))).toEqual(['chat:a', 'chat:e', 'chat:b', 'chat:z']);
    // A drop says where, and shows it.
    state = openTab(state, chat('d'), { target: { paneId: 'pane-1' }, index: 0 });
    expect([ids(state)[0], focusedPane(state).activeTabId]).toEqual(['chat:d', 'chat:d']);
  });

  it('shows a tab opened behind nothing', () => {
    expect(focusedPane(openTab(initialWorkbench(), chat('a'), { background: true })).activeTabId).toBe('chat:a');
  });

  it('remembers that the last tab was closed by hand, until something opens', () => {
    const one = openTab(initialWorkbench(), chat('a'));
    expect(closeTab(one, 'chat:a').emptied).toBe(true);
    expect(closeAllTabs(one, 'pane-1').emptied).toBe(true);
    expect(openTab(closeTab(one, 'chat:a'), chat('b')).emptied).toBeUndefined();
    // Deleted elsewhere: nobody closed it.
    expect(pruneTabs(one, () => false).emptied).toBeUndefined();
    // A start shows the last conversation again.
    expect(deserializeWorkbench(serializeWorkbench(closeTab(one, 'chat:a'))).emptied).toBeUndefined();
  });

  it('keys tabs by what they show', () => {
    expect(tabKey({ kind: 'panel', sessionId: 's', panel: { kind: 'summary' } })).toBe('panel:s:summary');
    expect(tabKey({ kind: 'panel', sessionId: 's', panel: { kind: 'plan', id: 'p1' } })).toBe('panel:s:plan:p1');
    expect(tabKey({ kind: 'new-chat' })).toBe('new-chat:');
    expect(tabKey({ kind: 'automations', scheduleId: 'x' })).toBe('automation:x');
    expect(tabKey({ kind: 'doc', docId: 'd1', path: '/a' })).toBe('doc:d1');
    expect(tabKey({ kind: 'im', view: 'later' })).toBe('im:later');
  });
});

describe('workbench model: the first start after the update', () => {
  const stored = (tabs: object[], active: string) => ({ v: 1, panes: [{ id: 'pane-1', tabs, active }], focused: 'pane-1', split: 0.5 });

  it('keeps every open tab, and a click opens one more', () => {
    const restored = deserializeWorkbench(stored([
      { ref: { kind: 'chat', sessionId: 'a' }, preview: false },
      { ref: { kind: 'bot', botId: 'b' }, preview: false },
      { ref: { kind: 'settings' }, preview: false },
    ], 'bot:b'));
    expect(ids(restored)).toEqual(['chat:a', 'bot:b']);
    expect(restored.panes[0]!.activeTabId).toBe('bot:b');
    expect(ids(openTab(restored, chat('c')))).toEqual(['chat:a', 'bot:b', 'chat:c']);
  });

  it('turns the one tab of Threads, Later and Drafts into the page it showed', () => {
    const shared = (view: string, active: string) => deserializeWorkbench(stored([{ ref: { kind: 'im', view }, preview: false }, { ref: { kind: 'chat', sessionId: 'a' } }], active));
    expect([ids(shared('later', 'im:utility')), shared('later', 'im:utility').panes[0]!.activeTabId]).toEqual([['im:later', 'chat:a'], 'im:later']);
    expect([ids(shared('home', 'im:home')), shared('home', 'im:home').panes[0]!.activeTabId]).toEqual([['im:threads', 'chat:a'], 'im:threads']);
    expect(ids(deserializeWorkbench(stored([{ ref: { kind: 'threads' } }, { ref: { kind: 'im', view: 'drafts' } }], 'threads')))).toEqual(['im:threads', 'im:drafts']);
  });

  it('stores what an older version reads, with every tab as one that no click takes there', () => {
    const state = openTab(openTab(initialWorkbench(), channel('x')), chat('a'));
    const record = JSON.parse(JSON.stringify(serializeWorkbench(state)));
    expect(record).toEqual({
      v: 1,
      panes: [{ id: 'pane-1', tabs: [{ ref: { kind: 'conversation', channelId: 'x' }, kept: true }, { ref: { kind: 'chat', sessionId: 'a' }, kept: true }], active: 'chat:a' }],
      focused: 'pane-1',
      split: 0.5,
    });
    // One with kept tabs and others opens as it was.
    delete record.panes[0].tabs[0].kept;
    const restored = deserializeWorkbench(record);
    expect(restored.panes[0]!.tabs).toEqual(state.panes[0]!.tabs);
    expect(serializeWorkbench(restored)).toEqual(serializeWorkbench(state));
  });
});

describe('workbench model: the other pane rule', () => {
  it('creates pane 2 on the right for something opened from the only pane', () => {
    let state = openTab(initialWorkbench(), chat('bot'));
    state = openTab(state, chat('worker'), { target: 'other', relativeTo: 'pane-1' });
    expect(state.panes).toHaveLength(2);
    expect(ids(state, 0)).toEqual(['chat:bot']);
    expect(ids(state, 1)).toEqual(['chat:worker']);
    expect(state.focusedPaneId).toBe(state.panes[1]!.id);
  });

  it('opens into the left pane when the conversation is in the right one', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('bot'), { target: 'other', relativeTo: 'pane-1' });
    const right = state.panes[1]!.id;
    state = openTab(state, { kind: 'panel', sessionId: 'bot', panel: { kind: 'summary' } }, { target: 'other', relativeTo: right });
    expect(ids(state, 0)).toEqual(['chat:a', 'panel:bot:summary']);
    expect(otherPaneSide(state, right)).toBe('left');
    expect(otherPaneSide(state, 'pane-1')).toBe('right');
  });

  it('moves an open tab across when it is asked for in the other pane', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = openTab(state, chat('b'), { target: 'other', relativeTo: 'pane-1' });
    expect(ids(state, 0)).toEqual(['chat:a']);
    expect(ids(state, 1)).toEqual(['chat:b']);
  });

  it('opens one more there', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('w'), { target: 'other', relativeTo: 'pane-1' });
    state = openTab(activateTab(state, 'chat:a'), chat('v'), { target: 'other', relativeTo: 'pane-1' });
    expect([ids(state, 0), ids(state, 1)]).toEqual([['chat:a'], ['chat:w', 'chat:v']]);
    expect(otherPaneId(state, 'pane-1')).toBe(state.panes[1]!.id);
  });
});

describe('workbench model: close', () => {
  it('returns to the most recently used tab', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = openTab(state, chat('c'));
    state = activateTab(state, 'chat:a');
    state = activateTab(state, 'chat:c');
    state = closeTab(state, 'chat:c');
    expect(state.panes[0]!.activeTabId).toBe('chat:a');
  });

  it('closes an emptied second pane and focuses the remaining one', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('w'), { target: 'other' });
    state = closeTab(state, 'chat:w');
    expect(state.panes).toHaveLength(1);
    expect(state.focusedPaneId).toBe('pane-1');
  });

  it('keeps the only pane even when it is empty', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = closeTab(state, 'chat:a');
    expect(state.panes).toHaveLength(1);
    expect(state.panes[0]!.activeTabId).toBeNull();
  });

  it('closes several at once, and all', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = openTab(state, chat('c'));
    expect(ids(closeTabs(state, ['chat:a', 'chat:c']))).toEqual(['chat:b']);
    expect(ids(closeAllTabs(state, 'pane-1'))).toEqual([]);
  });

  it('prunes tabs whose content is gone', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('gone'), { target: 'other' });
    state = pruneTabs(state, tab => tab.id !== 'chat:gone');
    expect(state.panes).toHaveLength(1);
    expect(ids(state)).toEqual(['chat:a']);
  });

  it('turns the new-chat page into its chat in place', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, { kind: 'new-chat' });
    state = openTab(state, chat('b'));
    state = replaceTabRef(state, 'new-chat:', chat('created'));
    expect(ids(state)).toEqual(['chat:a', 'chat:created', 'chat:b']);
  });
});

describe('workbench model: a closed tab comes back', () => {
  const there = () => true;
  const again = (state: WorkbenchState) => reopenTab(state, there);

  it('in front and where it stood, the last one first', () => {
    let state = opened('a', 'b', 'c', 'd');
    state = closeTab(closeTab(state, 'chat:b'), 'chat:d');
    expect(ids(state)).toEqual(['chat:a', 'chat:c']);
    state = again(state);
    expect([ids(state), focusedPane(state).activeTabId]).toEqual([['chat:a', 'chat:c', 'chat:d'], 'chat:d']);
    state = again(state);
    expect([ids(state), focusedPane(state).activeTabId]).toEqual([['chat:a', 'chat:b', 'chat:c', 'chat:d'], 'chat:b']);
    expect(again(state)).toBe(state);
  });

  it.each<[string, (state: WorkbenchState) => WorkbenchState]>([
    ['others', state => closeTabs(state, ['chat:a', 'chat:b', 'chat:d'])],
    ['to the right', state => closeTabs(state, ['chat:b', 'chat:c', 'chat:d'])],
    ['all', state => closeAllTabs(state, 'pane-1')],
  ])('after "Close %s" the row is as it was', (_name, close) => {
    const state = opened('a', 'b', 'c', 'd');
    let back = close(state);
    while (lastClosed(back, there)) back = again(back);
    expect(ids(back)).toEqual(ids(state));
  });

  it('the last ten of the view, and none twice', () => {
    const many = Array.from({ length: 14 }, (_, index) => `s${index}`);
    let state = many.reduce((now, id) => closeTab(now, `chat:${id}`), opened(...many));
    for (let i = 0; i < 3; i += 1) state = closeTab(openTab(state, chat('s13')), 'chat:s13');
    expect(state.closed!.map(({ ref }) => tabKey(ref))).toEqual(many.slice(4).map(id => `chat:${id}`));
  });

  it('skips what is open again, what is gone, and what was never closed by hand', () => {
    let state = closeAllTabs(opened('a', 'b', 'c'), 'pane-1');
    state = openTab(state, chat('a'));
    const exists = (ref: TabRef) => tabKey(ref) !== 'chat:b';
    expect(tabKey(lastClosed(state, exists)!.ref)).toBe('chat:c');
    expect(lastClosed(pruneTabs(opened('a', 'b'), tab => tab.id !== 'chat:b'), there)).toBeUndefined();
    // A document goes with its tab, its file does not; without one nothing is left.
    const doc = (path?: string): TabRef => ({ kind: 'doc', docId: 'd', path });
    expect(lastClosed(closeTab(openTab(state, doc('/a.md')), 'doc:d'), there)!.ref).toEqual({ kind: 'file', workingTreeId: null, path: '/a.md' });
    expect(tabKey(lastClosed(closeTab(openTab(state, doc()), 'doc:d'), exists)!.ref)).toBe('chat:c');
  });

  it('in its pane, or, without that, after the tab in front', () => {
    let state = openTab(openTab(opened('a', 'b'), chat('w'), { target: 'other' }), chat('x'));
    state = closeTab(state, 'chat:w');
    expect(ids(again(focusPane(state, 'pane-1')), 1)).toEqual(['chat:w', 'chat:x']);
    state = activateTab(closeTab(state, 'chat:x'), 'chat:a');
    expect([state.panes.length, ids(again(state))]).toEqual([1, ['chat:a', 'chat:x', 'chat:b']]);
  });
});

describe('workbench model: a tab goes into another window (v0.8.8)', () => {
  it('is gone, its neighbour is in front, and it doesn\'t come back with Reopen', () => {
    const state = closeTab(opened('a', 'b', 'c'), 'chat:a');
    const left = takeOut(state, 'chat:c');
    expect([ids(left), focusedPane(left).activeTabId]).toEqual([['chat:b'], 'chat:b']);
    expect(ids(reopenTab(left, () => true))).toEqual(['chat:a', 'chat:b']);
    expect(takeOut(left, 'chat:never')).toBe(left);
  });

  it('the last one leaves what closing it leaves', () => {
    const { closed: _closed, ...after } = closeTab(opened('a'), 'chat:a');
    expect(takeOut(opened('a'), 'chat:a')).toEqual(after);
  });
});

describe('workbench model: reorder, move, split', () => {
  it('reorders within a pane', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = openTab(state, chat('c'));
    state = moveTab(state, 'chat:c', 'pane-1', 0);
    expect(ids(state)).toEqual(['chat:c', 'chat:a', 'chat:b']);
  });

  it('moves a tab to the other pane at an index', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = openTab(state, chat('x'), { target: 'other' });
    state = openTab(state, chat('y'), { target: { paneId: state.panes[1]!.id } });
    state = moveTab(state, 'chat:a', state.panes[1]!.id, 1);
    expect(ids(state, 0)).toEqual(['chat:b']);
    expect(ids(state, 1)).toEqual(['chat:x', 'chat:a', 'chat:y']);
    expect(focusedPane(state).activeTabId).toBe('chat:a');
  });

  it('closes the source pane when its last tab moves away', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'), { target: 'other' });
    state = moveTab(state, 'chat:b', 'pane-1');
    expect(state.panes).toHaveLength(1);
    expect(ids(state)).toEqual(['chat:a', 'chat:b']);
  });

  it('splits a tab into a new right pane and back', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = splitTab(state, 'chat:b');
    expect(ids(state, 0)).toEqual(['chat:a']);
    expect(ids(state, 1)).toEqual(['chat:b']);
    state = splitTab(state, 'chat:b');
    expect(state.panes).toHaveLength(1);
    expect(ids(state)).toEqual(['chat:a', 'chat:b']);
  });

  it('does not split the only tab of the only pane', () => {
    const state = openTab(initialWorkbench(), chat('a'));
    expect(splitTab(state, 'chat:a')).toBe(state);
  });

  it('drops a tab on the edge of a single pane into a new pane on that side', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    const left = moveTabToNewPane(state, 'chat:b', 'left');
    expect(ids(left, 0)).toEqual(['chat:b']);
    expect(ids(left, 1)).toEqual(['chat:a']);
  });

  it('cycles tabs in the focused pane', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = cycleTab(state, 1);
    expect(focusedPane(state).activeTabId).toBe('chat:a');
    state = cycleTab(state, -1);
    expect(focusedPane(state).activeTabId).toBe('chat:b');
  });

  it('clamps the split', () => {
    const state = initialWorkbench();
    expect(setSplit(state, 0.01).split).toBe(0.05);
    expect(setSplit(state, 0.99).split).toBe(0.95);
    expect(setSplit(state, 0.13).split).toBe(0.13); // 300 of a wide window
  });
});

describe('workbench model: persistence', () => {
  it('round-trips panes, tabs, focus and split', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, { kind: 'bot', botId: 'b' });
    state = openTab(state, { kind: 'panel', sessionId: 'a', panel: { kind: 'summary' } }, { target: 'other' });
    state = setSplit(state, 0.6);
    const restored = deserializeWorkbench(JSON.parse(JSON.stringify(serializeWorkbench(state))));
    expect(restored.panes.map(pane => pane.tabs.map(tab => tab.id))).toEqual([
      ['chat:a', 'bot:b'],
      ['panel:a:summary'],
    ]);
    expect(restored.focusedPaneId).toBe(state.focusedPaneId);
    expect(restored.split).toBe(0.6);
    expect(restored.panes[0]!.activeTabId).toBe('bot:b');
  });

  it('a sent file comes back; one that was only picked, and the line a file opened at, do not', () => {
    let state = openTab(initialWorkbench(), { kind: 'attachment', key: 'k1', name: 'notes.md', url: '/api/notes.md', size: 4 });
    state = openTab(state, { kind: 'attachment', key: 'k2', name: 'new.png', url: 'blob:x' });
    state = openTab(state, { kind: 'file', workingTreeId: 't', path: 'a.ts', line: 12 });
    const stored = JSON.parse(JSON.stringify(serializeWorkbench(state))) as { panes: Array<{ tabs: unknown[] }> };
    expect(deserializeWorkbench(stored).panes[0]!.tabs.map(tab => tab.ref)).toEqual([
      { kind: 'attachment', key: 'k1', name: 'notes.md', url: '/api/notes.md', size: 4 }, { kind: 'file', workingTreeId: 't', path: 'a.ts' },
    ]);
    stored.panes[0]!.tabs.unshift({ ref: { kind: 'attachment', key: 'k3', name: 'x', url: 'https://example.test/x' } });
    expect(deserializeWorkbench(stored).panes[0]!.tabs).toHaveLength(2);
  });

  it('keeps files by path and drops what cannot come back', () => {
    let state = openTab(initialWorkbench(), { kind: 'doc', docId: 'd1', path: '/repo/a.ts', name: 'a.ts' });
    state = openTab(state, { kind: 'doc', docId: 'd2' });
    state = openTab(state, { kind: 'panel', sessionId: 's', panel: { kind: 'plan', id: 'p' } });
    const restored = deserializeWorkbench(serializeWorkbench(state));
    expect(restored.panes[0]!.tabs.map(tab => tab.ref)).toEqual([
      { kind: 'file', workingTreeId: null, path: '/repo/a.ts' },
    ]);
  });

  it('a file that no working tree has keeps its whole path, and comes back in front', () => {
    const ref: TabRef = { kind: 'file', workingTreeId: null, path: '/notes/plan.md' };
    expect(tabKey(ref)).toBe('file::/notes/plan.md');
    const restored = deserializeWorkbench(serializeWorkbench(openTab(openTab(initialWorkbench(), chat('a')), ref)));
    expect([restored.panes[0]!.tabs[1]!.ref, restored.panes[0]!.activeTabId]).toEqual([ref, 'file::/notes/plan.md']);
  });

  it('falls back to one empty pane on malformed data', () => {
    expect(deserializeWorkbench(null)).toEqual(initialWorkbench());
    expect(deserializeWorkbench({ v: 2 })).toEqual(initialWorkbench());
    const restored = deserializeWorkbench({
      v: 1,
      panes: [
        { id: 'pane-1', tabs: [{ ref: { kind: 'chat' } }, { ref: { kind: 'chat', sessionId: 'a' }, preview: true }], active: 'nope' },
        { id: 'pane-2', tabs: [{ ref: { kind: 'chat', sessionId: 'a' } }], active: null },
      ],
      focused: 'pane-9',
      split: 'x',
    });
    // The duplicate in pane 2 is dropped, which empties and closes that pane.
    expect(restored.panes).toHaveLength(1);
    expect(restored.panes[0]!.activeTabId).toBe('chat:a');
    expect(restored.focusedPaneId).toBe('pane-1');
    expect(restored.split).toBe(0.5);
  });

  it("drops a stored Task page and nothing else (owner 2026-12-07: no Tasks view)", () => {
    const restored = deserializeWorkbench({
      v: 1,
      panes: [
        {
          id: 'pane-1',
          tabs: [{ ref: { kind: 'chat', sessionId: 'a' } }, { ref: { kind: 'task', taskId: 't1' } }, { ref: { kind: 'bot', botId: 'b' } }],
          active: 'task:t1',
        },
        { id: 'pane-2', tabs: [{ ref: { kind: 'chat', sessionId: 'b' } }], active: 'chat:b' },
      ],
      focused: 'pane-2',
      split: 0.4,
    });
    // The rest of the layout comes back as it was; the pane whose Task page
    // was active shows its first tab.
    expect(restored.panes.map(pane => pane.tabs.map(tab => tab.id))).toEqual([['chat:a', 'bot:b'], ['chat:b']]);
    expect(restored.panes[0]!.activeTabId).toBe('chat:a');
    expect(restored.panes[1]!.activeTabId).toBe('chat:b');
    expect(restored.focusedPaneId).toBe('pane-2');
    expect(restored.split).toBe(0.4);
  });

  it("closes a pane that held only a Task page", () => {
    const restored = deserializeWorkbench({
      v: 1,
      panes: [
        { id: 'pane-1', tabs: [{ ref: { kind: 'chat', sessionId: 'a' } }], active: 'chat:a' },
        { id: 'pane-2', tabs: [{ ref: { kind: 'task', taskId: 't1' } }], active: 'task:t1' },
      ],
      focused: 'pane-2',
      split: 0.5,
    });
    expect(restored.panes.map(pane => pane.tabs.map(tab => tab.id))).toEqual([['chat:a']]);
    expect(restored.focusedPaneId).toBe('pane-1');
  });

  it("brings a Task's new-chat page back as a plain new chat, keeping it active", () => {
    const restored = deserializeWorkbench({
      v: 1,
      panes: [{
        id: 'pane-1',
        tabs: [{ ref: { kind: 'chat', sessionId: 'a' } }, { ref: { kind: 'new-chat', taskId: 't1' }, preview: false }],
        active: 'new-chat:t1',
      }],
      focused: 'pane-1',
      split: 0.5,
    });
    expect(restored.panes[0]!.tabs.map(tab => tab.ref)).toEqual([{ kind: 'chat', sessionId: 'a' }, { kind: 'new-chat' }]);
    expect(restored.panes[0]!.activeTabId).toBe('new-chat:');
    // Two of them (a Task's and a plain one) come back as one.
    const twice = deserializeWorkbench({
      v: 1,
      panes: [{ id: 'pane-1', tabs: [{ ref: { kind: 'new-chat' } }, { ref: { kind: 'new-chat', taskId: 't1' } }], active: 'new-chat:' }],
      focused: 'pane-1',
      split: 0.5,
    });
    expect(twice.panes[0]!.tabs.map(tab => tab.id)).toEqual(['new-chat:']);
    // Saved again, it carries no Task.
    expect(JSON.stringify(serializeWorkbench(restored))).not.toContain('taskId');
  });
});

describe('tab status dots', () => {
  it('maps conversation state to a dot', () => {
    expect(sessionTabDot({ status: 'running', unread: 0 }, true)).toBe('running');
    expect(sessionTabDot({ status: 'pending', unread: 0 }, false)).toBe('pending');
    expect(sessionTabDot({ status: 'error', unread: 0 }, false)).toBe('failed');
    expect(sessionTabDot({ status: 'done', unread: 1 }, false)).toBe('done');
    expect(sessionTabDot({ status: 'done', unread: 1 }, true)).toBeNull();
    expect(sessionTabDot({ status: 'done', unread: 0 }, false)).toBeNull();
    expect(sessionTabDot({ status: 'new', unread: 0 }, false)).toBeNull();
    expect(sessionTabDot(undefined, false)).toBeNull();
  });
});
