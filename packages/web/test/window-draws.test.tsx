// What a tab costs that opens or closes: the whole app is drawn for it, and not once more because the page hears of its own window (v0.8.8).
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { Profiler, createElement, type ComponentType } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openTabs } from './front-tab.js';
import { resetPage } from './gian-windows.js';
import { bootApp, resetApp, searchRow } from './window-app.js';

const gian = await vi.hoisted(async () => (await import('./gian-windows.js')).fakeWindows(false, 'main'));
const draws = vi.hoisted(() => ({ now: 0 }));
vi.mock('../src/App.js', async original => {
  const { App } = await original<{ App: ComponentType }>();
  return { App: () => createElement(Profiler, { id: 'app', onRender: () => { draws.now += 1; } }, createElement(App)) };
});

const main = (tabs: string[]) => ({ id: 'main', small: false, tabs });
const report = gian.api.report;
beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); });
afterEach(async () => { gian.api.report = report; resetApp(); await resetPage(); });
const settled = () => new Promise(resolve => { setTimeout(resolve, 250); });

/** Two sessions open, one closes. */
async function day(): Promise<number[]> {
  gian.now(main([]));
  const { user, unmount } = await bootApp({ desktop: { windows: gian.api } });
  const took: number[] = [];
  const step = async (act: () => Promise<unknown>, tabs: string[]) => {
    await settled();
    draws.now = 0;
    await act();
    await waitFor(() => expect(openTabs()).toEqual(tabs));
    await settled();
    took.push(draws.now);
  };
  const beta = await searchRow(user, 'Session beta');
  await step(async () => { fireEvent.click(beta); }, ['chat:beta']);
  const alpha = await searchRow(user, 'Session alpha');
  await step(async () => { fireEvent.click(alpha); }, ['chat:beta', 'chat:alpha']);
  await step(async () => { fireEvent.click(screen.getByTestId('tab-chat:alpha').querySelector('button')!); }, ['chat:beta']);
  unmount();
  return took;
}

it('the desktop app tells every window what the tabs are now, also this one: nothing is drawn for that', async () => {
  // As if nobody had told.
  const alone = await day();
  expect(alone.every(count => count > 0)).toBe(true);
  resetApp();
  const { resetMockWebSockets } = await import('./setup.js');
  resetMockWebSockets();
  localStorage.clear();
  localStorage.setItem('gian.gettingStarted.hidden', '1');
  const heard: string[][] = [];
  gian.api.report = tabs => { heard.push(tabs); void Promise.resolve().then(() => gian.now(main(tabs))); };
  expect(await day()).toEqual(alone);
  expect(heard.at(-1)).toEqual(['chat:beta']);
});
