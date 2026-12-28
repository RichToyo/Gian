// A bot's Activity had a page of its own that could be pinned beside a
// conversation. It is gone (v0.8.5), and a window saved with it still opens.
import { waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { IDE_LAYOUT_STORAGE_KEY } from '../src/workbench/use-ide-layout.js';
import { bootApp, here, resetApp, toastText } from './window-app.js';

const chat = (sessionId: string) => ({ ref: { kind: 'chat', sessionId }, kept: true });
const pinned = (sessionId: string) => ({ ref: { kind: 'panel', sessionId, panel: { kind: 'activity' } }, kept: true });
const PAGE = 'panel:activity:beta:';
const pane = (id: string, active: string, tabs: unknown[]) => ({ id, active, tabs });
const none = { v: 1, panes: [pane('pane-1', '', [])], focused: 'pane-1', split: 0.5 };
/** As v0.8.4 stores a window: a set of tabs for each view, and all of them in one row for older versions. */
const saved = (panes: unknown[], focused: string) => {
  const bots = { v: 1, panes, focused, split: 0.5 };
  return { v: 2, scope: 'bots', view: 'bots', over: [], pages: {}, views: { im: none, bots, files: none }, workbench: bots };
};

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('gian.gettingStarted.hidden', '1');
  errors = vi.spyOn(console, 'error');
});
afterEach(() => { errors.mockRestore(); resetApp(); clearScopeMemory(); __resetFeedback(); });

const open = async (layout: unknown) => {
  localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
  await bootApp({ ready: 'bots8-sidebar' });
};
const quiet = () => {
  expect([toastText(), getSnapshot().toasts]).toEqual([null, []]);
  expect(document.querySelector('[data-testid^="panel-tab-"], [data-testid="error-boundary"]')).toBeNull();
  expect(errors.mock.calls.map(call => String(call[0])).filter(text => !/not wrapped in act/.test(text))).toEqual([]);
};

describe('a window saved with a pinned Activity page', () => {
  it('beside the conversation: that pane is gone, every other tab is there', async () => {
    await open(saved([pane('pane-1', 'chat:beta', [chat('alpha'), chat('beta')]), pane('pane-2', PAGE, [pinned('beta')])], 'pane-2'));
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:alpha', 'chat:beta'], 'chat:beta']));
    expect(document.querySelectorAll('.wtabs').length).toBeLessThanOrEqual(1);
    quiet();
  });

  it('in front of other tabs: one of them comes to the front', async () => {
    await open(saved([pane('pane-1', PAGE, [chat('alpha'), pinned('beta'), chat('beta')])], 'pane-1'));
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:alpha', 'chat:beta'], 'chat:alpha']));
    quiet();
  });

  it('as the only tab: the view opens empty', async () => {
    await open(saved([pane('pane-1', PAGE, [pinned('beta')])], 'pane-1'));
    await waitFor(() => expect(here()).toEqual(['bots', [], null]));
    quiet();
  });

  it('in the one row of versions before 0.8.4', async () => {
    const { views: _views, view: _view, over: _over, pages: _pages, ...old } = saved([pane('pane-1', 'chat:alpha', [chat('alpha')]), pane('pane-2', PAGE, [pinned('beta'), chat('beta')])], 'pane-1');
    await open(old);
    await waitFor(() => expect(here()[0]).toBe('bots'));
    expect([...document.querySelectorAll('[data-testid^="tab-"]')].map(tab => tab.getAttribute('data-testid')).filter(id => /^tab-(chat|panel):/.test(id!))).toEqual(['tab-chat:alpha', 'tab-chat:beta']);
    quiet();
  });
});
