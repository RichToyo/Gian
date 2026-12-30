// An agent works in the Browser (v0.8.6): which tabs those are, until when, who
// it is, and what the top bar and the tabs show of it. The messages were
// recorded from the desktop that sends them (fixtures/browser-agents.json: the
// moment each one came and what it said; addresses and ids are made up).
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import type { GianBrowserApi, GianBrowserTabSnapshot, GianBrowserTabsSnapshot } from '@gian/shared';
import { Profiler, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sheet } from '../src/components/Sheet.js';
import type { SheetTab } from '../src/components/sheet-model.js';
import { Topbar } from '../src/components/Topbar.js';
import { latestAgentTab, resetBrowserTabRegistryForTests, useAgentTabs } from '../src/controllers/browser-tab-registry.js';
import { LocaleProvider, type MessageKey } from '../src/i18n/index.js';
import { EN } from '../src/i18n/en.js';
import { browserWork } from '../src/presentation/browser-work.js';
import type { RightPanelView } from '../src/workbench/use-ide-layout.js';
import { tipOf } from './ui.js';

type Activity = { active: boolean; actorId: string; sessionId: string | null; lastAction: string; updatedAt: number; expiresAt: number };
type Tab = GianBrowserTabSnapshot & { agentActivity?: Activity | null };
type Message = [at: number, snapshot: { revision: number; tabs: Tab[] }];
const recorded = JSON.parse(readFileSync('test/fixtures/browser-agents.json', 'utf8')) as Record<'agents' | 'batch' | 'expiry', Message[]>;
const message = (part: keyof typeof recorded, revision: number) => recorded[part].find(([, snapshot]) => snapshot.revision === revision)!;

const NAMES: Record<string, string> = { 's-inbox': 'Inbox', 's-nightly': 'Nightly run', 's-review': 'Review' };
const nameOf = (id: string) => NAMES[id] ?? null;
const tabsOf = (snapshot: { tabs: Tab[] }): SheetTab[] => snapshot.tabs.map(tab => ({ id: tab.id, group: 'browser', name: tab.state.title || 'Browser', kind: 'browser', icoKind: 'browser', ico: '' }));

let say: ((snapshot: GianBrowserTabsSnapshot) => void) | null;
let draws: { bar: number; row: number; agents: number };
let revision: number;

function desktop(first: { revision: number; tabs: Tab[] }) {
  window.gianDesktop = { browser: {
    listTabs: vi.fn().mockResolvedValue(first),
    subscribeTabs: (listener: typeof say) => { say = listener; return () => { say = null; }; },
  } as unknown as GianBrowserApi };
  revision = first.revision;
}

/** The top bar, the Browser's tabs and somebody who only reads who works. */
function Page({ view: first, tabs, sessionId }: { view: RightPanelView | null; tabs: SheetTab[]; sessionId: string | null }) {
  const [view, setView] = useState(first);
  return (
    <LocaleProvider locale="en">
      <Profiler id="bar" onRender={() => { draws.bar += 1; }}>
        <Topbar onOpenSearch={vi.fn()} canGoBack={false} canGoForward={false} onBack={vi.fn()} onForward={vi.fn()} browserAvailable={!!window.gianDesktop?.browser}
                panel2View={view} onSelectPanel2={next => setView(now => (now === next ? null : next))} agentName={nameOf} />
      </Profiler>
      <Profiler id="agents" onRender={() => { draws.agents += 1; }}><Reader /></Profiler>
      {view === 'browser' && (
        <Profiler id="row" onRender={() => { draws.row += 1; }}>
          <Sheet tabs={tabs} activeByGroup={{ browser: tabs[0]!.id }} activeGroup="browser" hidden={false} onAddTab={vi.fn()} renderTab={() => <div />}
                 actions={{ activateTab: vi.fn(), closeTab: vi.fn(), pinTab: vi.fn(), setTabViewMode: vi.fn(), setTabName: vi.fn(), reorderTab: vi.fn() }}
                 browserOwners={{ activeSessionId: sessionId, label: nameOf }} />
        </Profiler>
      )}
    </LocaleProvider>
  );
}
function Reader() { useAgentTabs(); return null; }

/** Everything as it is when `part`'s message `from` comes. */
async function begin(part: keyof typeof recorded, from: number, { view = null, tabs, sessionId = null, change = snapshot => snapshot }: {
  view?: RightPanelView | null; tabs?: SheetTab[]; sessionId?: string | null; change?: (snapshot: { revision: number; tabs: Tab[] }) => { revision: number; tabs: Tab[] };
} = {}) {
  const [at, snapshot] = message(part, from);
  vi.setSystemTime(at);
  desktop(change(structuredClone(snapshot)));
  const page = render(<Page view={view} tabs={tabs ?? tabsOf(snapshot)} sessionId={sessionId} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  return page;
}
/** The desktop's next message, at the moment it came. */
function next(part: keyof typeof recorded, to: number) {
  const [at, snapshot] = message(part, to);
  vi.setSystemTime(at);
  act(() => say!(structuredClone(snapshot)));
}
/** A message made here: the last recorded tabs, changed. */
function tell(tabs: Tab[]) { revision += 100; act(() => say!({ revision, tabs })); }
const works = (tab: Tab, sessionId: string | null, updatedAt: number, more: Partial<Activity> = {}): Tab =>
  ({ ...tab, agentActivity: { active: true, actorId: `internal-session:${sessionId}`, sessionId, lastAction: 'browser.click', updatedAt, expiresAt: updatedAt + 12_000, ...more } });

const button = () => screen.getByTestId('topbar-mode-browser');
const badge = () => button().querySelector<HTMLElement>('.ui-marked .ui-dot');
const words = () => tipOf(button()).split('  ')[0]!.split('\n')[1] ?? null;
const tab = (id: string) => screen.getByTestId('sheet-strip-browser').querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
const light = (id: string) => tab(id).querySelector('.ui-at-work');
const mark = (id: string) => within(tab(id)).queryByTestId('tab-agent-at-work')?.getAttribute('aria-label') ?? null;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  resetBrowserTabRegistryForTests();
  say = null;
  draws = { bar: 0, row: 0, agents: 0 };
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  vi.useRealTimers();
  delete window.gianDesktop;
  resetBrowserTabRegistryForTests();
});

describe('the badge on the Browser button', () => {
  it('comes with an agent’s first action and stays one badge through all that follow', async () => {
    await begin('agents', 1);
    expect([badge(), words()]).toEqual([null, null]);
    next('agents', 2);
    const dot = badge();
    expect(dot).toHaveAttribute('data-state', 'running');
    expect(words()).toBe('Inbox is working in 1 tab');
    expect(screen.getByTestId('topbar').querySelectorAll('.ui-marked')).toHaveLength(1);
    for (const revision of [10, 14, 18]) next('agents', revision);
    expect(badge()).toBe(dot);
    expect(words()).toBe('Inbox is working in 1 tab');
  });

  it('is there from the start when an agent already works', async () => {
    await begin('agents', 36);
    expect(words()).toBe('Inbox and Nightly run are working in 2 tabs');
  });

  it('goes at once with the session that ended, and with the tab that was closed', async () => {
    await begin('agents', 36);
    next('agents', 37);
    expect(words()).toBe('Nightly run is working in 1 tab');
    next('agents', 38);
    expect([badge(), words()]).toEqual([null, null]);
  });

  it('is one through the steps of a batch', async () => {
    await begin('batch', 9);
    expect(badge()).toBeNull();
    next('batch', 10);
    const dot = badge();
    expect(dot).not.toBeNull();
    for (const revision of [11, 12, 13, 14]) { next('batch', revision); expect(badge()).toBe(dot); }
    expect(words()).toBe('Inbox is working in 1 tab');
  });

  it('is only there while the Browser isn’t on screen: then its tabs say it', async () => {
    await begin('agents', 36);
    fireEvent.click(button());
    expect([badge(), words()]).toEqual([null, null]);
    expect(light('browser-1')).not.toBeNull();
    fireEvent.click(screen.getByTestId('topbar-mode-terminal'));
    expect(words()).toBe('Inbox and Nightly run are working in 2 tabs');
  });

  it('says it to somebody who can’t see it, after the name of the button', async () => {
    await begin('agents', 36);
    const name = button().getAttribute('aria-label')!;
    expect(name).not.toContain('working');
    expect(button()).toHaveAccessibleDescription(`${name}\nInbox and Nightly run are working in 2 tabs`);
    expect(badge()!.closest('[aria-hidden]')).not.toBeNull();
  });
});

describe('until when', () => {
  it('ends at the moment the desktop named, also when no message comes', async () => {
    await begin('expiry', 13);
    const { updatedAt, expiresAt } = message('expiry', 13)[1].tabs[0]!.agentActivity!;
    expect(expiresAt - updatedAt).toBe(12_000);
    await pass(expiresAt - Date.now() - 1);
    expect(badge()).not.toBeNull();
    await pass(1);
    expect(badge()).toBeNull();
    // Nothing is left that would look again.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never shows work that is over when it comes', async () => {
    await begin('expiry', 13, { change: ({ revision, tabs }) => ({ revision, tabs: tabs.map(tab => works(tab, 's-inbox', Date.now() - 12_000)) }) });
    expect(badge()).toBeNull();
    expect(latestAgentTab()).toBeNull();
    const [old] = message('expiry', 13)[1].tabs;
    tell([works(old!, 's-inbox', Date.now(), { active: false })]);
    expect(badge()).toBeNull();
  });

  it('starts again with each action, for each tab on its own', async () => {
    await begin('agents', 36, { view: 'browser' });
    const [first, second] = message('agents', 36)[1].tabs;
    const start = Date.now();
    await pass(8000);
    tell([works(first!, 's-inbox', start), works(second!, 's-nightly', start + 8000)]);
    await pass(4000);
    expect([!!light('browser-1'), !!light('browser-2')]).toEqual([false, true]);
    await pass(7999);
    expect(light('browser-2')).not.toBeNull();
    await pass(1);
    expect(light('browser-2')).toBeNull();
  });

  it('is over within a second of waking up, although the timers stood still', async () => {
    await begin('expiry', 13);
    await pass(3000);
    vi.setSystemTime(Date.now() + 3_600_000);
    await pass(1000);
    expect(badge()).toBeNull();
  });

  it.each([['the window gets the keyboard', () => window.dispatchEvent(new Event('focus'))], ['the window can be seen again', () => document.dispatchEvent(new Event('visibilitychange'))]])('looks when %s', async (_name, happens) => {
    await begin('expiry', 13);
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(badge()).not.toBeNull();
    act(happens);
    expect(badge()).toBeNull();
  });

  it('takes no message that is older than the last one', async () => {
    await begin('agents', 36);
    next('agents', 38);
    const [, before] = message('agents', 36);
    act(() => { say!(structuredClone(before)); say!({ ...structuredClone(before), revision: 38 }); });
    expect(badge()).toBeNull();
  });
});

describe('what it costs', () => {
  it('has one timer for all tabs, and draws nothing while nothing changes', async () => {
    await begin('agents', 36, { view: 'browser' });
    expect(vi.getTimerCount()).toBe(1);
    const lights = [light('browser-1'), light('browser-2')];
    const before = { ...draws };
    await pass(9000);
    expect(draws).toEqual(before);
    expect(vi.getTimerCount()).toBe(1);
    expect([light('browser-1'), light('browser-2')]).toEqual(lights);
  });

  it('an agent’s next action draws neither the top bar nor its light again', async () => {
    await begin('agents', 14, { view: 'browser' });
    const shown = light('browser-1');
    const before = { ...draws };
    next('agents', 18);
    expect(draws.bar).toBe(before.bar);
    expect(draws.agents).toBe(before.agents);
    expect(light('browser-1')).toBe(shown);
  });

  it('nothing looks at the clock with nobody at work, and nobody looks once no one reads', async () => {
    const page = await begin('agents', 1);
    expect(vi.getTimerCount()).toBe(0);
    next('agents', 2);
    expect(vi.getTimerCount()).toBe(1);
    page.unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(say).toBeNull();
  });
});

describe('a tab an agent works in', () => {
  it('has a light behind its words and says who, also in its tooltip', async () => {
    await begin('agents', 36, { view: 'browser' });
    expect([mark('browser-1'), mark('browser-2')]).toEqual(['Inbox is working in this tab', 'Nightly run is working in this tab']);
    expect(tipOf(tab('browser-2')).split('\n')).toContain('Nightly run is working in this tab');
    expect(light('browser-1')).toHaveAttribute('aria-hidden');
    next('agents', 37);
    expect([light('browser-1'), mark('browser-1')]).toEqual([null, null]);
    expect(tipOf(tab('browser-1'))).not.toContain('working');
    expect(light('browser-2')).not.toBeNull();
  });

  it('keeps its other signs: a page that loads or failed, its count, its close button', async () => {
    const [first, second] = message('agents', 36)[1].tabs;
    await begin('agents', 36, { view: 'browser', change: ({ revision }) => ({ revision, tabs: [
      { ...first!, lifecycle: 'loading', state: { ...first!.state, loading: true } }, { ...second!, lifecycle: 'error', state: { ...second!.state, error: 'ERR_CONNECTION_REFUSED' } },
    ] as Tab[] }) });
    expect(light('browser-1')).not.toBeNull();
    expect(within(tab('browser-1')).queryByTestId('browser-tab-loading')).not.toBeNull();
    expect(light('browser-2')).not.toBeNull();
    expect(tab('browser-2').querySelector('.browser-tab-ico.is-failed')).not.toBeNull();
    expect(tipOf(tab('browser-2'))).toMatch(/^Open orders\nhttps:.*\n.*load.*\n(?:.*\n)?Nightly run is working in this tab$/);
    expect(within(tab('browser-2')).getByRole('button', { name: 'Close Open orders' })).toBeInTheDocument();
  });

  it('says it on the filter’s button while the filter hides the page', async () => {
    await begin('agents', 36, { view: 'browser', sessionId: 's-inbox' });
    const filter = screen.getByTestId('browser-tabs-filter');
    expect(filter.querySelector('.ui-marked')).toBeNull();
    fireEvent.click(filter);
    expect(tab('browser-2')).toBeNull();
    expect(filter.querySelector('.ui-marked .ui-dot')).toHaveAttribute('data-state', 'running');
    expect(tipOf(filter)).toBe('Show all Browser tabs\nNightly run is working in 1 tab');
    next('agents', 38);
    expect(filter.querySelector('.ui-marked')).toBeNull();
  });
});

describe('the tab an agent used last', () => {
  it('is the newest action, not the last tab', async () => {
    await begin('agents', 32);
    expect(latestAgentTab()).toBe('browser-1');
    next('agents', 36);
    expect(latestAgentTab()).toBe('browser-2');
    next('agents', 37);
    expect(latestAgentTab()).toBe('browser-2');
    next('agents', 38);
    expect(latestAgentTab()).toBeNull();
  });

  it('is the first in the desktop’s order when two were used at the same moment', async () => {
    await begin('agents', 36, { change: ({ revision, tabs }) => ({ revision, tabs: tabs.map(tab => works(tab, 's-inbox', Date.now())) }) });
    expect(latestAgentTab()).toBe('browser-1');
  });

  it('is none the moment the work is over, before anything is drawn', async () => {
    await begin('expiry', 13);
    vi.setSystemTime(Date.now() + 12_000);
    expect(badge()).not.toBeNull();
    expect(latestAgentTab()).toBeNull();
  });
});

describe('an older desktop, or none', () => {
  const older = ({ revision, tabs }: { revision: number; tabs: Tab[] }) => ({ revision, tabs: tabs.map(({ agentActivity: _none, ...tab }, index) => ({ ...tab, control: index === 0 ? 'controlled' : 'idle' }) as Tab) });

  it('shows no badge and no light; the lock of one command keeps its mark', async () => {
    await begin('agents', 36, { view: 'browser', change: older });
    expect([light('browser-1'), mark('browser-1')]).toEqual([null, null]);
    expect(screen.getByTestId('browser-tab-controlled')).toHaveAccessibleName('An agent is using this tab');
    fireEvent.click(button());
    expect([badge(), words(), latestAgentTab(), vi.getTimerCount()]).toEqual([null, null, null, 0]);
  });

  it('a desktop that says who works needs no mark for a lock: a picture somebody takes locks a tab, too', async () => {
    await begin('expiry', 14, { view: 'browser', change: ({ revision, tabs }) => ({ revision, tabs: tabs.map(tab => ({ ...tab, control: 'controlled' as const })) }) });
    expect(screen.queryByTestId('browser-tab-controlled')).toBeNull();
    expect(light('browser-1')).toBeNull();
  });

  it('nothing at all without a desktop', () => {
    render(<Page view={null} tabs={[]} sessionId={null} />);
    expect([badge(), words(), latestAgentTab(), vi.getTimerCount()]).toEqual([null, null, null, 0]);
    expect(button()).toBeDisabled();
  });
});

describe('in words', () => {
  const t = (key: MessageKey) => EN[key];
  const said = (...rows: [tab: string, session: string | null][]) => browserWork(t, new Map(rows), nameOf);
  it.each([
    [[['a', 's-inbox']], 'Inbox is working in 1 tab'],
    [[['a', 's-inbox'], ['b', 's-inbox']], 'Inbox is working in 2 tabs'],
    [[['a', 's-inbox'], ['b', 's-nightly'], ['c', 's-inbox']], 'Inbox and Nightly run are working in 3 tabs'],
    [[['a', 's-inbox'], ['b', 's-nightly'], ['c', 's-review']], 'Inbox, Nightly run and another agent are working in 3 tabs'],
    [[['a', 's-inbox'], ['b', 's-nightly'], ['c', 's-review'], ['d', 'gone']], 'Inbox, Nightly run and 2 more are working in 4 tabs'],
    // No name here, or no session at all: never an id.
    [[['a', '07033e5f']], 'An agent is working in 1 tab'],
    [[['a', null]], 'An agent is working in 1 tab'],
    [[['a', 's-inbox'], ['b', '07033e5f']], 'Inbox and another agent are working in 2 tabs'],
    [[['a', '07033e5f'], ['b', '621ce4d0']], '2 agents are working in 2 tabs'],
  ] as [[string, string | null][], string][])('%j: %s', (rows, words) => expect(said(...rows)).toBe(words));
});
