import { describe, expect, it } from 'vitest';
import {
  activateTab,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  cycleTab,
  deserializeWorkbench,
  findTab,
  focusedPane,
  initialWorkbench,
  moveTab,
  moveTabToNewPane,
  normalizeImUtilityTabs,
  openImUtility,
  openTab,
  otherPaneId,
  otherPaneSide,
  pinTab,
  pruneTabs,
  replaceTabRef,
  serializeWorkbench,
  setSplit,
  splitTab,
  tabKey,
  type TabRef,
  type WorkbenchState,
} from '../src/workbench/model.js';
import { sessionTabDot } from '../src/workbench/tab-status.js';

const chat = (sessionId: string): TabRef => ({ kind: 'chat', sessionId });

function ids(state: WorkbenchState, pane = 0): string[] {
  return state.panes[pane]!.tabs.map(tab => tab.id);
}

describe('workbench model: open, preview, pin', () => {
  it('opens a tab in the focused pane and focuses it', () => {
    const state = openTab(initialWorkbench(), chat('a'));
    expect(ids(state)).toEqual(['chat:a']);
    expect(state.panes[0]!.activeTabId).toBe('chat:a');
    expect(state.focusedPaneId).toBe('pane-1');
  });

  it('replaces the pane preview tab in place with the next preview', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'), { preview: true });
    state = openTab(state, { kind: 'settings' });
    state = activateTab(state, 'chat:b');
    state = openTab(state, chat('c'), { preview: true });
    expect(ids(state)).toEqual(['chat:a', 'chat:c', 'settings']);
    expect(state.panes[0]!.tabs[1]!.preview).toBe(true);
    expect(state.panes[0]!.activeTabId).toBe('chat:c');
  });

  it('inserts a new pinned tab after the active tab', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = activateTab(state, 'chat:a');
    state = openTab(state, chat('c'));
    expect(ids(state)).toEqual(['chat:a', 'chat:c', 'chat:b']);
  });

  it('activates an open tab instead of opening it twice, pinning on a non-preview open', () => {
    let state = openTab(initialWorkbench(), chat('a'), { preview: true });
    state = openTab(state, chat('b'));
    state = openTab(state, chat('a'), { preview: true });
    expect(ids(state)).toEqual(['chat:a', 'chat:b']);
    expect(state.panes[0]!.tabs[0]!.preview).toBe(true);
    state = openTab(state, chat('a'));
    expect(state.panes[0]!.tabs[0]!.preview).toBe(false);
  });

  it('pins a preview tab', () => {
    let state = openTab(initialWorkbench(), chat('a'), { preview: true });
    state = pinTab(state, 'chat:a');
    expect(state.panes[0]!.tabs[0]!.preview).toBe(false);
    // A pinned tab is not replaced by the next preview.
    state = openTab(state, chat('b'), { preview: true });
    expect(ids(state)).toEqual(['chat:a', 'chat:b']);
  });

  it('keys tabs by what they show', () => {
    expect(tabKey({ kind: 'panel', sessionId: 's', panel: { kind: 'summary' } })).toBe('panel:s:summary');
    expect(tabKey({ kind: 'panel', sessionId: 's', panel: { kind: 'plan', id: 'p1' } })).toBe('panel:s:plan:p1');
    expect(tabKey({ kind: 'new-chat' })).toBe('new-chat:');
    expect(tabKey({ kind: 'automations', scheduleId: 'x' })).toBe('automation:x');
    expect(tabKey({ kind: 'doc', docId: 'd1', path: '/a' })).toBe('doc:d1');
  });
});

describe('workbench model: shared IM utility tab', () => {
  it('switches one pinned tab between all utility views and keeps conversations to its right', () => {
    let state = normalizeImUtilityTabs(initialWorkbench(), true);
    expect(ids(state)).toEqual(['im:utility']);
    expect(state.panes[0]!.tabs[0]!.ref).toEqual({ kind: 'im', view: 'threads' });
    state = openImUtility(state, 'threads');
    state = openImUtility(state, 'later');
    state = openImUtility(state, 'drafts');
    expect(ids(state)).toEqual(['im:utility']);
    expect(state.panes[0]!.tabs[0]!.ref).toEqual({ kind: 'im', view: 'drafts' });
    state = openTab(state, { kind: 'conversation', channelId: 'build' });
    expect(ids(state)).toEqual(['im:utility', 'conversation:build']);
  });

  it('is closable, stays at index 0 while open, and re-inserts at index 0 without auto-opening', () => {
    let state = openImUtility(initialWorkbench(), 'threads');
    state = openTab(state, chat('a'));
    const utility = state.panes[0]!.tabs[0]!;
    expect(moveTab(state, utility.id, 'pane-1', 1)).toBe(state);
    // Closing the utility tab removes it and activates the remaining tab.
    state = closeTab(state, utility.id);
    expect(ids(state)).toEqual(['chat:a']);
    expect(state.panes[0]!.activeTabId).toBe('chat:a');
    // Opening regular tabs or normalizing without ensure does not auto-recreate it.
    state = openTab(state, { kind: 'conversation', channelId: 'build' });
    state = normalizeImUtilityTabs(state, false);
    expect(ids(state)).toEqual(['chat:a', 'conversation:build']);
    // Re-opening Threads/Later/Drafts inserts it back at index 0 and activates it.
    state = openImUtility(state, 'later');
    expect(ids(state)).toEqual(['im:utility', 'chat:a', 'conversation:build']);
    expect(state.panes[0]!.tabs[0]!.ref).toEqual({ kind: 'im', view: 'later' });
    expect(state.panes[0]!.activeTabId).toBe('im:utility');
    // Closing all tabs leaves the pane empty just like regular tabs.
    const empty = closeAllTabs(state, 'pane-1');
    expect(ids(empty)).toEqual([]);
    expect(empty.panes[0]!.activeTabId).toBeNull();
    // Restoring a persisted workbench without the utility tab keeps it closed.
    const restored = deserializeWorkbench({
      v: 1,
      panes: [{ id: 'pane-1', tabs: [{ ref: { kind: 'chat', sessionId: 'a' }, preview: false }], active: 'chat:a' }],
      focused: 'pane-1',
      split: 0.5,
    });
    expect(ids(restored)).toEqual(['chat:a']);
  });

  it('migrates a persisted Home view to Threads', () => {
    const restored = deserializeWorkbench({
      v: 1,
      panes: [{ id: 'pane-1', tabs: [{ ref: { kind: 'im', view: 'home' }, preview: false }], active: 'im:home' }],
      focused: 'pane-1',
      split: 0.5,
    });
    expect(ids(restored)).toEqual(['im:utility']);
    expect(restored.panes[0]!.tabs[0]!.ref).toEqual({ kind: 'im', view: 'threads' });
    expect(restored.panes[0]!.activeTabId).toBe('im:utility');
  });

  it('normalizes legacy utility tabs on restore and keeps the previously active view', () => {
    const restored = deserializeWorkbench({
      v: 1,
      panes: [{
        id: 'pane-1',
        tabs: [
          { ref: { kind: 'threads' }, preview: false },
          { ref: { kind: 'chat', sessionId: 'a' }, preview: false },
          { ref: { kind: 'im', view: 'later' }, preview: false },
          { ref: { kind: 'im', view: 'drafts' }, preview: false },
        ],
        active: 'im:later',
      }],
      focused: 'pane-1',
      split: 0.5,
    });
    expect(ids(restored)).toEqual(['im:utility', 'chat:a']);
    expect(restored.panes[0]!.tabs[0]!.ref).toEqual({ kind: 'im', view: 'later' });
    expect(restored.panes[0]!.activeTabId).toBe('im:utility');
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

  it('can open without taking focus', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('w'), { target: 'other', relativeTo: 'pane-1', focus: false });
    expect(state.focusedPaneId).toBe('pane-1');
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

  it('closes others, to the right and all', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = openTab(state, chat('c'));
    expect(ids(closeOtherTabs(state, 'chat:b'))).toEqual(['chat:b']);
    expect(ids(closeTabsToRight(state, 'chat:a'))).toEqual(['chat:a']);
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

describe('workbench model: reorder, move, split', () => {
  it('reorders within a pane and pins the dragged tab', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, chat('b'));
    state = openTab(state, chat('c'), { preview: true });
    state = moveTab(state, 'chat:c', 'pane-1', 0);
    expect(ids(state)).toEqual(['chat:c', 'chat:a', 'chat:b']);
    expect(state.panes[0]!.tabs[0]!.preview).toBe(false);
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
    expect(setSplit(state, 0.05).split).toBe(0.2);
    expect(setSplit(state, 0.95).split).toBe(0.8);
  });
});

describe('workbench model: persistence', () => {
  it('round-trips panes, tabs, focus and split', () => {
    let state = openTab(initialWorkbench(), chat('a'));
    state = openTab(state, { kind: 'settings' });
    state = openTab(state, { kind: 'panel', sessionId: 'a', panel: { kind: 'summary' } }, { target: 'other' });
    state = setSplit(state, 0.6);
    const restored = deserializeWorkbench(JSON.parse(JSON.stringify(serializeWorkbench(state))));
    expect(restored.panes.map(pane => pane.tabs.map(tab => tab.id))).toEqual([
      ['chat:a', 'settings'],
      ['panel:a:summary'],
    ]);
    expect(restored.focusedPaneId).toBe(state.focusedPaneId);
    expect(restored.split).toBe(0.6);
    expect(restored.panes[0]!.activeTabId).toBe('settings');
  });

  it('keeps files by path and drops what cannot come back', () => {
    let state = openTab(initialWorkbench(), { kind: 'doc', docId: 'd1', path: '/repo/a.ts', name: 'a.ts' });
    state = openTab(state, { kind: 'doc', docId: 'd2' });
    state = openTab(state, { kind: 'panel', sessionId: 's', panel: { kind: 'plan', id: 'p' } });
    const restored = deserializeWorkbench(serializeWorkbench(state));
    expect(restored.panes[0]!.tabs.map(tab => tab.ref)).toEqual([
      { kind: 'doc', docId: null, path: '/repo/a.ts', name: 'a.ts' },
    ]);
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
    expect(findTab(restored, 'chat:a')?.tab.preview).toBe(true);
  });

  it("drops a stored Task page and nothing else (owner 2026-12-07: no Tasks view)", () => {
    const restored = deserializeWorkbench({
      v: 1,
      panes: [
        {
          id: 'pane-1',
          tabs: [{ ref: { kind: 'chat', sessionId: 'a' } }, { ref: { kind: 'task', taskId: 't1' } }, { ref: { kind: 'settings' } }],
          active: 'task:t1',
        },
        { id: 'pane-2', tabs: [{ ref: { kind: 'chat', sessionId: 'b' } }], active: 'chat:b' },
      ],
      focused: 'pane-2',
      split: 0.4,
    });
    // The rest of the layout comes back as it was; the pane whose Task page
    // was active shows its first tab.
    expect(restored.panes.map(pane => pane.tabs.map(tab => tab.id))).toEqual([['chat:a', 'settings'], ['chat:b']]);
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
