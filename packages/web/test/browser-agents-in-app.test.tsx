// The Browser button while an agent works in a Browser that isn't on screen, in
// the whole app (v0.8.6): the panel stays closed and nothing takes the focus
// until somebody clicks; the click leads to the tab an agent used last, and does
// what it always did when nobody works there any more. The messages are recorded
// ones (fixtures/browser-agents.json).
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import type { GianBrowserTabsSnapshot } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { resetBrowserTabRegistryForTests } from '../src/controllers/browser-tab-registry.js';
import { __resetFeedback } from '../src/feedback.js';
import { tipOf } from './ui.js';
import { bootApp, resetApp } from './window-app.js';

type Snapshot = { revision: number; tabs: Array<{ id: string; control: string; agentActivity?: { updatedAt: number; expiresAt: number; sessionId: string } | null } & Record<string, unknown>> };
const recorded = (JSON.parse(readFileSync('test/fixtures/browser-agents.json', 'utf8')) as { agents: [number, Snapshot][] }).agents;
/** A recorded message as if it came now. */
const now = (revision: number, change: (tab: Snapshot['tabs'][number]) => object = () => ({})): GianBrowserTabsSnapshot => {
  const [at, snapshot] = recorded.find(([, { revision: of }]) => of === revision)!;
  const later = Date.now() - at;
  return { revision, tabs: snapshot.tabs.map(tab => ({ ...tab, ...(tab.agentActivity && { agentActivity: { ...tab.agentActivity, updatedAt: tab.agentActivity.updatedAt + later, expiresAt: tab.agentActivity.expiresAt + later } }), ...change(tab) })) } as unknown as GianBrowserTabsSnapshot;
};

let tell: Set<(snapshot: GianBrowserTabsSnapshot) => void>;
/** The desktop's Browser: it has `latest`, and answers the rest with nothing. */
function browserOf(first: () => GianBrowserTabsSnapshot) {
  const own: Record<string, unknown> = {
    listTabs: () => Promise.resolve(first()),
    subscribeTabs: (listener: (snapshot: GianBrowserTabsSnapshot) => void) => { tell.add(listener); return () => { tell.delete(listener); }; },
    listDownloads: () => Promise.resolve({ revision: 0, downloads: [] }),
    listPermissionRequests: () => Promise.resolve({ revision: 0, requests: [] }),
    listExtensions: () => Promise.resolve({ revision: 0, extensions: [] }),
    getState: (id: string) => Promise.resolve((first().tabs.find(tab => tab.id === id) ?? first().tabs[0]!).state),
  };
  return new Proxy(own, { get: (target, name: string) => target[name] ?? (name === 'then' ? undefined : name.startsWith('subscribe') ? () => () => {} : () => Promise.resolve(null)) });
}
const come = (snapshot: GianBrowserTabsSnapshot) => act(async () => { for (const listener of [...tell]) listener(snapshot); });

const button = () => screen.getByTestId('topbar-mode-browser');
const badge = () => button().querySelector('.ui-marked .ui-dot');
/** The Browser's tabs while they are on screen: a closed panel keeps its pages. */
const panel = () => (button().getAttribute('aria-pressed') === 'true' && screen.getByTestId('right-panel').matches(':not([hidden], [hidden] *)') ? screen.queryByTestId('sheet-strip-browser') : null);
const front = () => panel()?.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab-id') ?? null;
const key = () => act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: '5', code: 'Digit5', metaKey: /mac/i.test(navigator.platform), ctrlKey: !/mac/i.test(navigator.platform), bubbles: true, cancelable: true })); });
const press = () => act(async () => { fireEvent.click(button()); });
const SESSIONS = [{ id: 'alpha' }, { id: 's-inbox', name: 'Inbox' }, { id: 's-nightly', name: 'Nightly run' }];
const boot = (first = () => now(1)) => bootApp({ sessions: SESSIONS, desktop: { browser: browserOf(first) } });

beforeEach(() => { resetBrowserTabRegistryForTests(); localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); tell = new Set(); });
afterEach(() => { vi.restoreAllMocks(); resetApp(); clearScopeMemory(); __resetFeedback(); resetBrowserTabRegistryForTests(); });

describe('while an agent works in a Browser that isn’t on screen', () => {
  it('the panel stays closed and the focus stays where it is; the button names the agents', async () => {
    const { user } = await boot();
    await user.click(screen.getByTestId('topbar-search'));
    const field = await waitFor(() => { const input = document.querySelector<HTMLInputElement>('.pal-input'); if (!input || document.activeElement !== input) throw new Error('not open yet'); return input; });
    for (const revision of [2, 10, 14, 18, 21, 36]) await come(now(revision));
    expect(panel()).toBeNull();
    expect(button()).toHaveAttribute('aria-pressed', 'false');
    expect(document.activeElement).toBe(field);
    expect(tipOf(button()).split('  ')[0]).toBe('Browser\nInbox and Nightly run are working in 2 tabs');
  });

  it('a click opens the Browser with the tab an agent used last, and the badge is gone', async () => {
    await boot();
    await come(now(32));
    await press();
    expect(front()).toBe('browser-1');
    expect(badge()).toBeNull();
    await press();
    expect(panel()).toBeNull();
    await come(now(36));
    await press();
    expect(front()).toBe('browser-2');
  });

  it('also from another mode of the panel, and with the key', async () => {
    await boot();
    await act(async () => { fireEvent.click(screen.getByTestId('topbar-mode-terminal')); });
    await come(now(36));
    expect(badge()).not.toBeNull();
    await press();
    expect(front()).toBe('browser-2');
    await press();
    await come(now(37, tab => (tab.id === 'browser-2' ? { agentActivity: null } : { agentActivity: { ...tab.agentActivity, active: true, actorId: 'internal-session:s-inbox', sessionId: 's-inbox', lastAction: 'browser.click', updatedAt: Date.now(), expiresAt: Date.now() + 12_000 } })));
    await key();
    expect(front()).toBe('browser-1');
  });

  it('with the Browser on screen the button closes it, whoever works', async () => {
    await boot();
    await press();
    await come(now(36));
    expect(badge()).toBeNull();
    await press();
    expect(panel()).toBeNull();
    expect(badge()).not.toBeNull();
  });

  it('a bot is named also when its session has no name', async () => {
    const bot = { id: 'inbox', name: 'Inbox', role: '', icon: 'inbox', color: 'rust', style: 'plain', taskId: 't-inbox', sessionId: 's-inbox', agentId: 'cc', approvalMode: 'ask', agentPlan: 'none', activity: 'idle', usage: { tokens: 0, costUsd: 0 } };
    await bootApp({
      sessions: [{ id: 'alpha' }, { id: 's-inbox', name: '' }], desktop: { browser: browserOf(() => now(1)) },
      answer: url => (url.split('?')[0] === '/api/pa/bots' ? { bots: [bot], agents: [{ id: 'cc', name: 'Claude Code' }], enabled: true } : undefined),
    });
    await come(now(18));
    await waitFor(() => expect(tipOf(button()).split('  ')[0]).toBe('Browser\nInbox is working in 1 tab'));
  });
});

describe('when nobody works any more', () => {
  it('between seeing the badge and the click: the Browser as it was, without an error', async () => {
    const errors = vi.spyOn(console, 'error');
    await boot();
    await come(now(36));
    await press();
    expect(front()).toBe('browser-2');
    await act(async () => { fireEvent.click(panel()!.querySelector('[data-tab-id="browser-1"]')!); });
    expect(front()).toBe('browser-1');
    await press();
    await come(now(37));
    expect(badge()).not.toBeNull();
    const real = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => real + 13_000);
    await press();
    expect(front()).toBe('browser-1');
    expect(errors).not.toHaveBeenCalled();
  });

  it('nor with the tab closed meanwhile', async () => {
    await boot();
    await come(now(36));
    await come(now(38));
    expect(badge()).toBeNull();
    await press();
    expect(front()).toBe('browser-1');
  });
});

describe('an older desktop', () => {
  it('has no badge, and the button does what it always did', async () => {
    const older = () => ({ control: 'controlled', agentActivity: undefined });
    await boot(() => now(1, older));
    await come(now(36, older));
    expect(badge()).toBeNull();
    await press();
    await waitFor(() => expect(panel()).not.toBeNull());
    expect(panel()!.querySelector('.ui-at-work')).toBeNull();
    await press();
    expect(panel()).toBeNull();
  });
});
