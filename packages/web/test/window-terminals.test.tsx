// The main window's page is there again (v0.8.8, question 169): it was loaded
// again, or the window was closed and opened. The desktop app has kept which
// terminals it had (packages/desktop, window-terminals.ts). A small window gets
// its own back in the same way.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GianTerminal } from '@gian/shared';
import { __resetFeedback } from '../src/feedback.js';
import { resetPage } from './gian-windows.js';
import { getMockWebSockets } from './setup.js';
import { bootApp, resetApp } from './window-app.js';

const shell = (id: string, more: Partial<GianTerminal> = {}): GianTerminal => ({ id, name: `shell ${id}`, session: 'alpha', drawing: { said: 7, sizes: [[90, 20, 0]] }, profile: { cwd: '/repo/shop' }, ...more });
const gian = await vi.hoisted(async () => {
  const drawing = { said: 7, sizes: [[90, 20, 0]] as [number, number, number][] }, profile = { cwd: '/repo/shop' };
  const kept = ['t2', 't1', 't3'].map(id => ({ id, name: `shell ${id}`, session: 'alpha', drawing, profile, ...(id === 't1' ? { front: true as const } : {}) }));
  return (await import('./gian-windows.js')).fakeWindows(false, 'main', false, { kept, held: true });
});
vi.mock('../src/components/Terminal.js', () => import('./fake-terminal.js'));

const strip = () => [...(screen.queryByTestId('sheet-strip-term')?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])].map(tab => `${tab.dataset.tabId}${tab.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
const shown = () => (screen.getByTestId('right-panel').hidden ? null : screen.getByTestId('right-panel').dataset.mode ?? null);
const said = () => getMockWebSockets().at(-1)!.parsedSent<{ type: string; term_id?: string }>().filter(({ type }) => type.startsWith('term:')).map(({ type, term_id }) => [type.slice(5), term_id]);
const keep = (view: string | null) => localStorage.setItem('gian.ide.layout.v1', JSON.stringify({ right: { view, width: 480 } }));
const settle = () => act(() => new Promise(resolve => { setTimeout(resolve, 20); }));
const boot = () => bootApp({ desktop: { windows: gian.api } });

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); gian.asked.length = 0; gian.reply = () => true; });
afterEach(async () => { resetApp(); __resetFeedback(); await resetPage(); });

// The page asks the desktop app once: this is the first test, and the only one that waits for the answer.
it('until its own terminals are back it starts none, says nothing of its tabs, and lets everybody wait', async () => {
  keep('terminal');
  await boot();
  await settle();
  expect([shown(), strip(), said(), gian.reported]).toEqual(['terminal', [], [], null]);
  // A small window closes just now, another one opens Terminal beside its session, and so does somebody here.
  const left = gian.ask('terminals', [shell('s1', { session: 'beta' })], false), fetched = gian.ask('giveTerminals', 'gamma', 'w2');
  const button = screen.getByTestId('topbar-mode-terminal');
  await act(async () => { fireEvent.click(button); });
  await act(async () => { fireEvent.click(button); });
  await settle();
  expect([strip(), said(), gian.asked]).toEqual([[], [], []]);
  await act(async () => { gian.answer(); });
  expect([await left, await fetched]).toEqual([true, true]);
  await waitFor(() => expect(strip()).toEqual(['t2', 't1*', 't3', 's1']));
  await waitFor(() => expect(said()).toEqual([['replay-request', 't2'], ['replay-request', 't1'], ['replay-request', 't3'], ['replay-request', 's1']]));
  await settle();
  expect([shown(), said().length]).toEqual(['terminal', 4]);
  expect(gian.terminals).toEqual([shell('t2'), shell('t1', { front: true }), shell('t3'), shell('s1', { session: 'beta' })]);
});

it('they are there with their names, their order and the one in front, and its panel stays shut if it was', async () => {
  keep(null);
  await boot();
  await waitFor(() => expect(strip()).toEqual(['t2', 't1*', 't3']));
  await settle();
  expect([shown(), [...document.querySelectorAll('[data-testid="sheet-strip-term"] .tt')].map(name => name.textContent)]).toEqual([null, ['shell t2', 'shell t1', 'shell t3']]);
  await act(async () => { fireEvent.click(screen.getByTestId('topbar-mode-terminal')); });
  expect([shown(), strip()]).toEqual(['terminal', ['t2', 't1*', 't3']]);
  expect(said().map(([type]) => type)).toEqual(['replay-request', 'replay-request', 'replay-request']);
  // What is in front, and the order, are told again when they change.
  await act(async () => { fireEvent.click(document.querySelector('[data-testid="sheet-strip-term"] [data-tab-id="t3"]')!); });
  await waitFor(() => expect(gian.terminals.map(({ id, front }) => `${id}${front ? '*' : ''}`)).toEqual(['t2', 't1', 't3*']));
});

it('how large they are drawn is told once it stands still: a page that crashes has no last word', async () => {
  keep(null);
  await boot();
  await waitFor(() => expect(gian.terminals).toHaveLength(3));
  await settle();
  const report = vi.spyOn(gian.api, 'report'), sizes = () => gian.terminals[0]!.drawing.sizes;
  const { makeWorkbenchWire } = await import('../src/components/terminal-wire.js');
  const wire = makeWorkbenchWire({ send: () => {} } as never, 't2');
  for (const cols of [91, 95, 100]) wire.sendResize(cols, 24);
  expect(sizes()).toEqual([[90, 20, 0]]);
  await waitFor(() => expect(sizes()).toEqual([[90, 20, 0], [100, 24, 7]]), { timeout: 2000 });
  expect(report).toHaveBeenCalledTimes(1);
});

it('another tool that was open stays so, and they are behind it', async () => {
  keep('preview');
  await boot();
  await waitFor(() => expect(strip()).toEqual(['t2', 't1*', 't3']));
  expect(shown()).toBe('preview');
});
