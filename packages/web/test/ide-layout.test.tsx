import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asNewTab } from '../src/workbench/open-gesture.js';
import {
  IDE_LAYOUT_STORAGE_KEY,
  initialIdeLayout,
  parseIdeLayout,
  serializeIdeLayout,
  useIdeLayout,
} from '../src/workbench/use-ide-layout.js';
import { closeTabs, type TabRef } from '../src/workbench/model.js';
import { openRef, pageOf, workbenchOf } from '../src/workbench/views.js';

describe('opening something in the window', () => {
  beforeEach(() => localStorage.clear());
  const chat = (sessionId: string) => ({ kind: 'chat', sessionId }) as const;

  it('opens a tab for each, in front, or behind when the click asks for it', () => {
    const { result } = renderHook(() => useIdeLayout());
    const shown = () => workbenchOf(result.current.layout).panes.map(pane => pane.tabs.map(tab => tab.id));
    const front = () => workbenchOf(result.current.layout).panes[0]!.activeTabId;
    act(() => { result.current.open(chat('a')); result.current.open(chat('b')); });
    expect([shown(), front()]).toEqual([[['chat:a', 'chat:b']], 'chat:b']);
    act(() => asNewTab(() => result.current.open(chat('c'))));
    expect([shown(), front()]).toEqual([[['chat:a', 'chat:b', 'chat:c']], 'chat:b']);
    // Also where a plain click opens beside: what waits is a tab here.
    act(() => asNewTab(() => result.current.open(chat('d'), { target: 'other', relativeTo: 'pane-1' })));
    expect(shown()).toEqual([['chat:a', 'chat:b', 'chat:c', 'chat:d']]);
    act(() => result.current.open(chat('e'), { target: 'other', relativeTo: 'pane-1' }));
    expect(shown()).toEqual([['chat:a', 'chat:b', 'chat:c', 'chat:d'], ['chat:e']]);
  });

  it('opens a closed tab again, once, and only one that is still there', () => {
    const { result } = renderHook(() => useIdeLayout());
    const shown = () => workbenchOf(result.current.layout).panes[0]!.tabs.map(tab => tab.id);
    act(() => { for (const id of ['a', 'b', 'c']) result.current.open(chat(id)); });
    act(() => result.current.updateWorkbench(state => closeTabs(state, ['chat:a', 'chat:b'])));
    const there = (ref: TabRef) => ref.kind === 'chat' && ref.sessionId !== 'b';
    act(() => result.current.reopen(there));
    expect(shown()).toEqual(['chat:a', 'chat:c']);
    act(() => result.current.reopen(there));
    expect(shown()).toEqual(['chat:a', 'chat:c']);
  });
});

describe('the views in the window', () => {
  beforeEach(() => localStorage.clear());
  const chat: TabRef = { kind: 'chat', sessionId: 'a' };
  const channel: TabRef = { kind: 'conversation', channelId: 'build' };

  it('says once that a click left something waiting in another view, and only then', () => {
    const waiting = vi.fn();
    const { result } = renderHook(() => useIdeLayout(waiting));
    act(() => result.current.open(channel));
    act(() => asNewTab(() => result.current.open({ kind: 'conversation', channelId: 'release' })));
    act(() => result.current.open(chat));
    expect(waiting).not.toHaveBeenCalled();
    act(() => result.current.showView('im'));
    act(() => asNewTab(() => result.current.open({ kind: 'chat', sessionId: 'b' })));
    expect([waiting.mock.calls, result.current.layout.view]).toEqual([[[{ kind: 'chat', sessionId: 'b' }]], 'im']);
    // A page has no tab to wait in: the click goes there.
    act(() => asNewTab(() => result.current.open({ kind: 'automations' })));
    expect([waiting.mock.calls.length, pageOf(result.current.layout)?.kind]).toEqual([1, 'automations']);
  });

  it('the rail opens a hidden sidebar', () => {
    const { result } = renderHook(() => useIdeLayout());
    act(() => result.current.setSidebarCollapsed(true));
    act(() => result.current.open(chat));
    expect(result.current.layout.sidebar.collapsed).toBe(true);
    act(() => result.current.showView('files'));
    expect([result.current.layout.view, result.current.layout.sidebar]).toEqual(['files', { collapsed: false, width: null }]);
  });

  it('a field of a page that saves when you leave it does so when a key leads away', () => {
    const field = document.body.appendChild(document.createElement('input'));
    const saved = vi.fn();
    field.addEventListener('blur', saved);
    const { result } = renderHook(() => useIdeLayout());
    const away = [() => result.current.showView('bots'), () => result.current.leavePage(), () => result.current.open(chat)];
    for (const [index, go] of away.entries()) {
      act(() => result.current.showPage('settings'));
      field.focus();
      act(go);
      expect(saved).toHaveBeenCalledTimes(index + 1);
    }
    // In a view nothing goes away: the composer keeps the focus.
    field.focus();
    act(() => result.current.showView('im'));
    expect([saved.mock.calls.length, document.activeElement]).toEqual([3, field]);
    field.remove();
  });

  it('Panel 2 is one for all of them: no view and no page changes it', () => {
    const { result } = renderHook(() => useIdeLayout());
    act(() => result.current.setRightView('terminal'));
    const { right } = result.current.layout;
    for (const go of [() => result.current.showView('bots'), () => result.current.showPage('settings'), () => result.current.showView('files'), () => result.current.leavePage()]) {
      act(go);
      expect(result.current.layout.right).toBe(right);
    }
    // And its buttons don't leave the page.
    act(() => result.current.showPage('settings'));
    act(() => result.current.setRightView('browser'));
    expect([pageOf(result.current.layout)?.kind, result.current.layout.right.view]).toEqual(['settings', 'browser']);
  });
});

describe('IDE layout persistence', () => {
  beforeEach(() => localStorage.clear());

  it('round-trips the panes, the sidebar and the right panel', () => {
    const layout = initialIdeLayout();
    layout.sidebar = { collapsed: true, width: 300 };
    layout.right = { view: 'terminal', width: 420 };
    const chats = openRef(openRef(layout, { kind: 'chat', sessionId: 'a' }), { kind: 'chat', sessionId: 'b' }, { target: 'other' });
    const restored = parseIdeLayout(JSON.parse(JSON.stringify(serializeIdeLayout(chats))));
    expect(restored.sidebar).toEqual(layout.sidebar);
    expect(restored.right).toEqual({ view: 'terminal', width: 420 });
    expect([restored.view, workbenchOf(restored).panes.map(pane => pane.tabs.map(tab => tab.id))]).toEqual(['bots', [['chat:a'], ['chat:b']]]);
  });

  it('from an older version: the list its sidebar showed is the view it opens, when nothing says more', () => {
    const opens = (sidebar: Record<string, unknown>) => parseIdeLayout({ sidebar }).view;
    // Changes and History were pages of Files; they are beside a session now.
    expect([opens({ view: 'changes' }), opens({ view: 'history' }), opens({ view: 'files' })]).toEqual(['files', 'files', 'files']);
    expect([opens({ view: 'messages', scope: 'bots' }), opens({ view: 'messages', scope: 'im' }), opens({ scope: 'nope' })]).toEqual(['bots', 'im', 'im']);
    // And the other way round.
    const list = (view: 'im' | 'bots' | 'files') => (serializeIdeLayout({ ...initialIdeLayout(), view }) as { sidebar: object }).sidebar;
    expect([list('im'), list('bots'), list('files')]).toMatchObject([{ view: 'messages', scope: 'im' }, { view: 'messages', scope: 'bots' }, { view: 'files' }]);
  });

  it('a layout stored while Files showed Changes or History starts with Files, and forgets the page', () => {
    for (const filesPage of ['changes', 'history']) {
      const restored = parseIdeLayout({ sidebar: { view: filesPage, filesPage, collapsed: false, width: 300 } });
      expect([restored.view, restored.sidebar]).toEqual(['files', { collapsed: false, width: 300 }]);
      expect(JSON.stringify(serializeIdeLayout(restored))).not.toContain(filesPage);
    }
  });

  it('keeps a width the owner chose, also one from before the stops', () => {
    expect([380, 612, 1200].map(width => parseIdeLayout({ right: { view: 'preview', width } }).right.width)).toEqual([380, 612, 1200]);
  });

  it('keeps the default widths and starts on IM', () => {
    expect(initialIdeLayout()).toMatchObject({ view: 'im', over: [], sidebar: { collapsed: false, width: null } });
    expect(initialIdeLayout().right).toEqual({ view: null, width: 410 });
  });

  it('a sidebar nobody dragged has no width of its own; the old default of 280 counts as that', () => {
    const width = (sidebar: object) => parseIdeLayout({ sidebar }).sidebar.width;
    // From a version with a fixed default: 280 was nobody's choice, anything else was.
    expect([width({ width: 280 }), width({ width: 281 }), width({ width: 220 }), width({ width: 560 })]).toEqual([null, 281, 220, 560]);
    expect([width({}), width({ width: null }), width({ width: 'wide' }), width({ width: Number.NaN })]).toEqual([null, null, null, null]);
    // Dragged to 280 since then, it stays 280.
    const stored = (px: number | null) => JSON.parse(JSON.stringify(serializeIdeLayout({ ...initialIdeLayout(), sidebar: { ...initialIdeLayout().sidebar, width: px } }))) as { sidebar: { width: number | null } };
    for (const px of [null, 280, 281, 180]) expect(parseIdeLayout(stored(px)).sidebar.width, String(px)).toBe(px);
    // What an older version finds: a number it knows, or none, which is its own default.
    expect([stored(300).sidebar.width, stored(null).sidebar.width]).toEqual([300, null]);
  });

  it('stores Preview as a third Panel 2 mode and drops unknown modes', () => {
    expect(parseIdeLayout({ right: { view: 'preview', width: 400 } }).right).toEqual({ view: 'preview', width: 400 });
    expect(parseIdeLayout(serializeIdeLayout({ ...initialIdeLayout(), right: { view: 'preview', width: 400 } })).right.view).toBe('preview');
    expect(parseIdeLayout({ right: { view: 'files' } }).right.view).toBeNull();
  });

  it('keeps the valid parts of a damaged record and clamps sizes', () => {
    const restored = parseIdeLayout({ sidebar: { view: 'nope', width: 9999 }, right: { view: 'browser', width: 10 }, workbench: 7 });
    expect(restored.sidebar).toEqual({ collapsed: false, width: 560 });
    expect(restored.right).toEqual({ view: 'browser', width: 300 });
    expect(parseIdeLayout({ right: { width: 9999 } }).right.width).toBe(4000);
    expect(restored.views).toEqual(initialIdeLayout().views);
    expect(parseIdeLayout('garbage')).toEqual(initialIdeLayout());
  });

  it('saves changes and restores them on the next start', () => {
    vi.useFakeTimers();
    try {
      const first = renderHook(() => useIdeLayout());
      act(() => {
        first.result.current.open({ kind: 'chat', sessionId: 'x' });
        first.result.current.showPage('automations');
        first.result.current.setRightView('browser');
      });
      act(() => { vi.advanceTimersByTime(200); });
      expect(localStorage.getItem(IDE_LAYOUT_STORAGE_KEY)).toContain('chat');
      first.unmount();
      const second = renderHook(() => useIdeLayout());
      const { layout } = second.result.current;
      expect([layout.view, workbenchOf(layout).panes[0]!.tabs.map(tab => tab.id), pageOf(layout)]).toEqual(['bots', ['chat:x'], { kind: 'automations' }]);
      expect(second.result.current.layout.right.view).toBe('browser');
    } finally {
      vi.useRealTimers();
    }
  });
});
