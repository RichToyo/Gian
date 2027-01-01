// Terminals that change their window (v0.8.8, controllers/use-terminals.ts). What
// is on the screen then is in small-window-tools.test.tsx.
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { SheetTab } from '../src/components/sheet-model.js';
import type { GianWs } from '../src/ws.js';

const gian = await vi.hoisted(async () => (await import('./gian-windows.js')).fakeWindows(true, 'w1'));
const { useTerminals } = await import('../src/controllers/use-terminals.js');
const { makeWorkbenchWire } = await import('../src/components/terminal-wire.js');
const { knowsWindows } = await import('../src/workbench/this-window.js');

const tab = (id: string, ofSession?: string) => ({ id, name: id, group: 'term', kind: 'term', icoKind: 'term', ico: '$', ...(ofSession ? { ofSession } : {}) }) as SheetTab;

it('while one is on its way this window’s answers nothing, and later only if it stayed', async () => {
  const forget = vi.fn(), sent: string[] = [];
  const { result: { current: moves } } = renderHook(() => useTerminals({ tabs: [tab('t1', 'alpha')], front: 't1', shown: true, add: () => {}, forget }));
  const wire = makeWorkbenchWire({ send: ({ type }: { type: string }) => { sent.push(type); } } as unknown as GianWs, 't1');
  const types = () => { sent.length = 0; wire.sendInput(new Uint8Array([65])); return sent.length; };
  for (const arrives of [false, true]) {
    let during = -1;
    await act(() => moves.hand(moves.along('alpha'), async () => { during = types(); return arrives; }));
    expect([during, types(), forget.mock.calls]).toEqual([0, 1, arrives ? [['t1']] : []]);
  }
});

it('as the window closes they are forgotten here, and answer nothing from that moment on', async () => {
  const forget = vi.fn(), sent: string[] = [];
  const { result: { current: moves } } = renderHook(() => useTerminals({ tabs: [tab('t1', 'alpha'), tab('t2')], front: 't1', shown: false, add: () => {}, forget }));
  const wires = ['t1', 't2'].map(id => makeWorkbenchWire({ send: ({ type }: { type: string }) => { sent.push(type); } } as unknown as GianWs, id));
  await act(async () => {
    const left = moves.leave();
    for (const wire of wires) wire.sendInput(new Uint8Array([65]));
    // The desktop app is told in the same moment which ones there are.
    expect([sent, forget.mock.calls, moves.all().map(({ id }) => id)]).toEqual([[], [], ['t1', 't2']]);
    await left;
  });
  expect(forget.mock.calls).toEqual([['t1'], ['t2']]);
});

it('none is fetched for a tab without a session, also when another window has one of no session', async () => {
  await knowsWindows;
  gian.now({ id: 'main', small: false, tabs: [], terminals: [{ id: 't1', name: 't1', session: null, drawing: { said: 0, sizes: [] } }] });
  const { result } = renderHook(() => useTerminals({ tabs: [], front: null, shown: false, add: () => {}, forget: () => {} }));
  await waitFor(() => expect(result.current.back).toBe(true));
  const open = vi.fn();
  expect([result.current.fetch(null, open), gian.asked]).toEqual([false, []]);
});
