import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IDE_LAYOUT_STORAGE_KEY,
  initialIdeLayout,
  parseIdeLayout,
  serializeIdeLayout,
  useIdeLayout,
} from '../src/workbench/use-ide-layout.js';
import { openTab, setSplit } from '../src/workbench/model.js';

describe('IDE layout persistence', () => {
  beforeEach(() => localStorage.clear());

  it('round-trips the panes, the sidebar and the right panel', () => {
    const layout = initialIdeLayout();
    layout.workbench = setSplit(openTab(openTab(layout.workbench, { kind: 'settings' }), { kind: 'chat', sessionId: 'a' }, { target: 'other' }), 0.4);
    layout.sidebar = { view: 'files', scope: 'bots', collapsed: true, width: 300 };
    layout.right = { view: 'terminal', width: 420 };
    const restored = parseIdeLayout(JSON.parse(JSON.stringify(serializeIdeLayout(layout))));
    expect(restored.sidebar).toEqual({ view: 'files', scope: 'bots', collapsed: true, width: 300 });
    expect(restored.right).toEqual({ view: 'terminal', width: 420 });
    expect(restored.workbench.panes.map(pane => pane.tabs.map(tab => tab.id))).toEqual([['settings'], ['chat:a']]);
    expect(restored.workbench.split).toBe(0.4);
  });

  it('restores the Changes and History views; a layout saved on Files (any page) still opens Files', () => {
    for (const view of ['changes', 'history'] as const) {
      expect(parseIdeLayout({ sidebar: { view, collapsed: false, width: 276 } }).sidebar.view).toBe(view);
    }
    // Before Changes and History had their own icons they were pages of the
    // Files view, and the page itself was never stored.
    expect(parseIdeLayout({ sidebar: { view: 'files', collapsed: false, width: 276 } }).sidebar.view).toBe('files');
  });

  it('keeps the default widths and starts on IM; the IM | Bots scope persists and falls back to IM', () => {
    expect(initialIdeLayout().sidebar).toEqual({ view: 'messages', scope: 'im', collapsed: false, width: 280 });
    expect(initialIdeLayout().right).toEqual({ view: null, width: 380 });
    expect(parseIdeLayout({ sidebar: { scope: 'bots' } }).sidebar.scope).toBe('bots');
    expect(parseIdeLayout({ sidebar: { scope: 'nope' } }).sidebar.scope).toBe('im');
  });

  it('stores Preview as a third Panel 2 mode and drops unknown modes', () => {
    expect(parseIdeLayout({ right: { view: 'preview', width: 400 } }).right).toEqual({ view: 'preview', width: 400 });
    expect(parseIdeLayout(serializeIdeLayout({ ...initialIdeLayout(), right: { view: 'preview', width: 400 } })).right.view).toBe('preview');
    expect(parseIdeLayout({ right: { view: 'files' } }).right.view).toBeNull();
  });

  it('keeps the valid parts of a damaged record and clamps sizes', () => {
    const restored = parseIdeLayout({ sidebar: { view: 'nope', width: 9999 }, right: { view: 'browser', width: 10 }, workbench: 7 });
    expect(restored.sidebar).toEqual({ view: 'messages', scope: 'im', collapsed: false, width: 560 });
    expect(restored.right).toEqual({ view: 'browser', width: 300 });
    expect(parseIdeLayout({ right: { width: 9999 } }).right.width).toBe(1200);
    expect(restored.workbench).toEqual(initialIdeLayout().workbench);
    expect(parseIdeLayout('garbage')).toEqual(initialIdeLayout());
  });

  it('saves changes and restores them on the next start', () => {
    vi.useFakeTimers();
    try {
      const first = renderHook(() => useIdeLayout());
      act(() => {
        first.result.current.updateWorkbench(state => openTab(state, { kind: 'chat', sessionId: 'x' }));
        first.result.current.setSidebarView('automations');
        first.result.current.setRightView('browser');
      });
      act(() => { vi.advanceTimersByTime(200); });
      expect(localStorage.getItem(IDE_LAYOUT_STORAGE_KEY)).toContain('chat');
      first.unmount();
      const second = renderHook(() => useIdeLayout());
      expect(second.result.current.layout.workbench.panes[0]!.tabs.map(tab => tab.id)).toEqual(['chat:x']);
      expect(second.result.current.layout.sidebar.view).toBe('automations');
      expect(second.result.current.layout.right.view).toBe('browser');
    } finally {
      vi.useRealTimers();
    }
  });
});
