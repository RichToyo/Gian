// "Open in new window" in the main window (v0.8.8): a tab moves in one piece, or stays.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { frontTab, openTabs } from './front-tab.js';
import { resetPage } from './gian-windows.js';
import { bootApp, here, menuBar, rail, resetApp, searchRow, toastText, type AppOptions, type User } from './window-app.js';

const gian = await vi.hoisted(async () => (await import('./gian-windows.js')).fakeWindows(false, 'main'));

const chat = (sessionId: string) => ({ kind: 'chat', sessionId });
const small = (...tabs: string[]) => ({ id: 'w2', small: true, tabs });
const main = { id: 'main', small: false, tabs: [] };
const boot = (more: AppOptions = {}) => bootApp({ desktop: { windows: gian.api }, ...more });
async function twoSessions(more?: AppOptions) {
  const app = await boot(more);
  await app.user.click(await searchRow(app.user, 'Session beta'));
  await app.user.click(await searchRow(app.user, 'Session alpha'));
  await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha'], 'chat:alpha']));
  return app;
}
const move = async (user: User, id: string) => {
  fireEvent.contextMenu(screen.getByTestId(`tab-${id}`));
  await user.click(await screen.findByRole('menuitem', { name: 'Open in new window' }));
};

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); gian.asked.length = 0; gian.reply = () => true; gian.now(main); });
afterEach(async () => { resetApp(); clearScopeMemory(); __resetFeedback(); await resetPage(); });

describe('a tab goes into a window of its own', () => {
  it('stays, not to be typed into, until the new window has drawn it; then it is gone here', async () => {
    let drawn!: (there: boolean) => void;
    gian.reply = () => new Promise(resolve => { drawn = resolve; });
    const { user } = await twoSessions();
    await move(user, 'chat:alpha');
    const page = () => document.querySelector<HTMLElement>('[data-tab-page="chat:alpha"]');
    await waitFor(() => expect(gian.asked).toHaveLength(1));
    expect([openTabs(), page()?.inert]).toEqual([['chat:beta', 'chat:alpha'], true]);
    const { to, what, args, size } = gian.asked[0]!;
    expect([to, what, args[0], size]).toMatchObject(['new', 'take', { ref: chat('alpha'), archived: false, visits: { entries: [{ place: { kind: 'session', sessionId: 'alpha' } }] } }, { width: 0, height: 0 }]);
    // Once more on the menu: not a second window.
    await move(user, 'chat:alpha');
    await act(async () => { drawn(true); await Promise.resolve(); });
    await waitFor(() => expect([openTabs(), frontTab()]).toEqual([['chat:beta'], 'chat:beta']));
    expect(gian.asked).toHaveLength(1);
    // It wasn't closed: it doesn't open again here.
    menuBar('reopen');
    expect(openTabs()).toEqual(['chat:beta']);
  });

  it('is where it was when no window came', async () => {
    gian.reply = () => null;
    const { user } = await twoSessions();
    await move(user, 'chat:alpha');
    await waitFor(() => expect(toastText()).toMatch(/other window/));
    expect([openTabs(), frontTab(), document.querySelector<HTMLElement>('[data-tab-page="chat:alpha"]')?.inert]).toEqual([['chat:beta', 'chat:alpha'], 'chat:alpha', false]);
  });

  it('can be typed into again when the desktop app fails', async () => {
    gian.reply = () => { throw new Error('gone'); };
    const { user } = await twoSessions();
    await move(user, 'chat:alpha');
    await waitFor(() => expect(toastText()).toMatch(/other window/));
    expect(document.querySelector<HTMLElement>('[data-tab-page="chat:alpha"]')?.inert).toBe(false);
  });

  it('one that was archived before this window opened goes to be read there, too', async () => {
    const old = sessionContractFixture({ id: 'old', name: 'Session old', workspace_id: 'ws-1', executor: 'claude', archived: 1 });
    const { user } = await boot({ answer: url => (/^\/api\/sessions\?archived/.test(url) ? [old] : undefined) });
    await gian.ask('take', { ref: chat('old'), archived: true, kept: {}, visits: { entries: [], index: 0 } });
    await waitFor(() => expect(openTabs()).toEqual(['chat:old']));
    await move(user, 'chat:old');
    await waitFor(() => expect(gian.asked[0]).toMatchObject({ to: 'new', what: 'take', args: [{ ref: chat('old'), archived: true }, undefined] }));
  });

  it('the view is empty after its last one', async () => {
    const { user } = await boot();
    await user.click(await searchRow(user, 'Session beta'));
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta'], 'chat:beta']));
    await move(user, 'chat:beta');
    await waitFor(() => expect(here()).toEqual(['bots', [], null]));
  });
});

describe('a tab that another window has', () => {
  it('is shown there, from the sidebar and from the search', async () => {
    const { user } = await boot();
    gian.now(main, small('chat:alpha'));
    await user.click(await searchRow(user, 'Session alpha'));
    await waitFor(() => expect(gian.asked.map(({ to, what, args }) => [to, what, args[0]])).toMatchObject([['w2', 'session', { sessionId: 'alpha' }]]));
    expect(openTabs()).toEqual([]);
    gian.now(main, small('conversation:build'));
    await user.click(screen.getByTestId('channel:build'));
    await waitFor(() => expect(gian.asked.at(-1)).toMatchObject({ to: 'w2', what: 'open', args: [{ kind: 'conversation', channelId: 'build' }, {}] }));
    expect(openTabs()).toEqual([]);
  });

  it('opens here after all when that window was closed just then', async () => {
    const { user } = await boot();
    gian.now(main, small('chat:alpha'));
    gian.reply = () => { gian.now(main); return null; };
    await user.click(await searchRow(user, 'Session alpha'));
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:alpha'], 'chat:alpha']));
    gian.now(main, small('conversation:build'));
    await rail(user, 'im');
    await user.click(await screen.findByTestId('channel:build'));
    await waitFor(() => expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']));
  });

  it('a stored layout doesn\'t bring it a second time', async () => {
    localStorage.setItem('gian.ide.layout.v1', JSON.stringify({ view: 'bots', views: { bots: { v: 1, focused: 'p1', split: 0.5, panes: [{ id: 'p1', active: 'chat:alpha', tabs: [{ ref: chat('beta') }, { ref: chat('alpha') }] }] } } }));
    gian.now(main, small('chat:alpha'));
    await boot({ ready: 'app-shell' });
    await waitFor(() => expect(openTabs()).toEqual(['chat:beta']));
  });
});

it('what a small window asks for: Settings, and a session of its search', async () => {
  await boot();
  expect(await gian.ask('settings', null)).toBe(true);
  expect(await screen.findByTestId('settings-back')).toBeVisible();
  expect(await gian.ask('session', { sessionId: 'beta' }, null)).toBe(true);
  await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta'], 'chat:beta']));
  expect(await gian.ask('command', 'tab.reopen')).toBe(true);
  expect(await gian.ask('view', 'im')).toBe(true);
  await waitFor(() => expect(here()[0]).toBe('im'));
});
