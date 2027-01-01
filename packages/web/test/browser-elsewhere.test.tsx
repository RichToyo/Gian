// v0.8.8: the Browser is in one window at a time, the one that opened it last.
// Whatever opens it in another window brings it there; the window it left says
// where it is, and keeps the rest of its tools.
import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserHere } from '../src/browser-here.js';
import { askForElement, forgetElement } from '../src/controllers/browser-pick.js';
import { resetBrowserTabRegistryForTests } from '../src/controllers/browser-tab-registry.js';
import { useWorkbench } from '../src/controllers/use-workbench.js';
import { createBrowserUrlOpener } from '../src/links/open-url-in-browser.js';
import { bootApp, resetApp } from './window-app.js';

/** How long the note waits for a page that doesn't come: a third of it. */
const limit = vi.hoisted(() => ({ ms: 130 }));
vi.mock('../src/components/BrowserPanel.js', async original => ({ ...await original<object>(), get HANDOVER_LIMIT() { return limit.ms; } }));

const tab = (id: string, title: string) => ({ id, sourceSessionId: null, lifecycle: 'ready', control: 'free', state: { url: `https://example.com/${id}`, title, loading: false, canGoBack: false, canGoForward: false, canOpenExternal: true, inspecting: false, zoomFactor: 1 } });

let isHere: boolean, tabs: ReturnType<typeof tab>[], front: string | null, revision: number, brings: () => Promise<boolean>;
let find: Record<string, unknown>, places: () => Promise<unknown>;
const calls: string[] = [], opened: unknown[][] = [];
/** Whether the note was there each time the page said that it is. */
const left: boolean[] = [];
// One module, as in a page: it asks the desktop once and listens from then on.
let move = (_here: boolean) => {};
let element = (_tab: string, _capture: unknown) => {};
let tells = (_registry: unknown) => {};
const answers: Record<string, unknown> = {
  here: () => isHere,
  onHere: (listener: (here: boolean) => void) => { move = listener; return () => {}; },
  bring: () => brings(),
  left: () => { left.push(!!note()); },
  listTabs: async () => ({ revision, tabs, front }),
  createTab: async () => { const made = tab(`made-${tabs.length}`, ''); tabs = [...tabs, made]; revision += 1; return made; },
  navigate: async (...args: unknown[]) => { opened.push(args); return tab('', '').state; },
  setLayout: () => places(),
  getFind: async (id: string) => find[id] ?? null,
  subscribeTabs: (listener: typeof tells) => { tells = listener; return () => {}; },
  subscribeElement: (listener: typeof element) => { element = listener; return () => {}; },
  listDownloads: async () => ({ revision: 0, downloads: [] }),
  listPermissionRequests: async () => ({ revision: 0, requests: [] }),
  listExtensions: async () => ({ revision: 0, extensions: [] }),
  getState: async (id: string) => tabs.find(one => one.id === id)?.state ?? tab('', '').state,
};
const browser = new Proxy({}, { get: (_target, name: string) => (name === 'then' ? undefined : (...args: unknown[]) => {
  calls.push(name);
  const answer = answers[name] as ((...args: unknown[]) => unknown) | undefined;
  return answer ? answer(...args) : name.startsWith('subscribe') ? () => {} : Promise.resolve(null);
}) });
const boot = () => bootApp({ desktop: { browser } });
const comes = (here: boolean) => act(async () => { isHere = here; move(here); await new Promise(go => setTimeout(go, 0)); });

const button = () => screen.getByTestId('topbar-mode-browser');
const press = () => act(async () => { fireEvent.click(button()); });
const note = () => screen.queryByTestId('panel2-browser-elsewhere');
const strip = () => [...(screen.queryByTestId('sheet-strip-browser')?.querySelectorAll('[role="tab"]') ?? [])].map(one => `${one.getAttribute('data-tab-id')}${one.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
const times = (name: string) => calls.filter(call => call === name).length;

beforeEach(() => {
  resetBrowserTabRegistryForTests();
  localStorage.clear();
  localStorage.setItem('gian.gettingStarted.hidden', '1');
  isHere = false; tabs = []; front = null; revision = 1; find = {}; calls.length = 0; opened.length = 0; left.length = 0; limit.ms = 130;
  brings = () => { void comes(true); return Promise.resolve(true); };
  places = () => Promise.resolve(null);
});
afterEach(async () => {
  await comes(false);
  // What it says two frames later is this test's, not the next one's.
  await new Promise(drawn => { requestAnimationFrame(() => requestAnimationFrame(drawn)); });
  resetApp(); forgetElement(); resetBrowserTabRegistryForTests(); vi.restoreAllMocks();
});

describe('a window without the Browser', () => {
  it('brings it when somebody opens it there, with its tabs and the one in front', async () => {
    tabs = [tab('one', 'One'), tab('two', 'Two')];
    front = 'two';
    await boot();
    expect(calls.filter(name => !['here', 'onHere', 'configure'].includes(name))).toEqual([]);
    await press();
    await waitFor(() => expect(strip()).toEqual(['one', 'two*']));
    expect([button().getAttribute('aria-pressed'), note(), times('bring'), times('createTab')]).toEqual(['true', null, 1, 0]);
    // The button goes on as with one window.
    await press();
    expect([button().getAttribute('aria-pressed'), times('bring')]).toEqual(['false', 1]);
  });

  it('brings it without any tab: there is a new one', async () => {
    await boot();
    await press();
    await waitFor(() => expect(strip()).toEqual(['made-0*']));
    expect(times('createTab')).toBe(1);
  });

  it('says where it is when another window took it at the same moment', async () => {
    tabs = [tab('one', 'One')];
    brings = () => Promise.resolve(false);
    await boot();
    await press();
    expect(note()).toHaveTextContent('The Browser is open in another window');
    expect([button().getAttribute('aria-pressed'), strip()]).toEqual(['true', []]);
    await press();
    expect([note(), button().getAttribute('aria-pressed')]).toEqual([null, 'false']);
  });

  it('and when it went on before its tabs were known here', async () => {
    tabs = [tab('one', 'One')];
    brings = () => { isHere = true; move(true); isHere = false; move(false); return Promise.resolve(true); };
    await boot();
    await press();
    await waitFor(() => expect(note()).toBeInTheDocument());
    expect(strip()).toEqual([]);
  });

  /** The window's tools alone, as a link, a file or a command of Gian reaches them. */
  const workbench = (shows = vi.fn()) => {
    (window as { gianDesktop?: unknown }).gianDesktop = { browser };
    return { shows, ...renderHook(() => useWorkbench({
      authStatus: 'authenticated', dispatch: vi.fn(), sessions: [], activeSessionId: null, activeSession: null, activeWorkspace: null,
      workspaces: [], workingTrees: [], mode: 'sessions', activeSubtaskId: null, onShowBrowserPanel: shows, t: key => key,
    })) };
  };

  it('brings it for a link, which opens there once', async () => {
    tabs = [tab('one', 'One')];
    const { result, shows } = workbench();
    let took: boolean | undefined;
    await act(async () => { took = result.current.openUrlInBrowser('https://example.com/garden'); });
    await waitFor(() => expect(opened).toEqual([['made-1', 'https://example.com/garden']]));
    expect([took, times('bring'), times('createTab'), shows.mock.calls.length]).toEqual([true, 1, 1, 1]);
  });

  it('shows the tab that has the page of that link already', async () => {
    tabs = [tab('one', 'One'), tab('two', 'Two')];
    front = 'one';
    const { result, shows } = workbench();
    await act(async () => { result.current.openUrlInBrowser('https://example.com/two'); });
    await waitFor(() => expect(shows).toHaveBeenCalled());
    expect([opened, times('createTab')]).toEqual([[], 0]);
  });

  it('brings it for a page of a project, too', async () => {
    const { result } = workbench();
    await act(async () => { result.current.openProjectInBrowser('ws:garden', 'index.html'); });
    await waitFor(() => expect(times('openProject')).toBe(1));
    expect([times('bring'), times('createTab')]).toEqual([1, 1]);
  });

  it('forgets a link when the Browser left before its tabs were known', async () => {
    const asked = answers.listTabs;
    answers.listTabs = () => new Promise(() => {});
    const { result, shows } = workbench();
    await act(async () => { result.current.openUrlInBrowser('https://example.com/garden'); });
    await comes(true);
    expect(shows).not.toHaveBeenCalled();
    await comes(false);
    expect(shows).toHaveBeenCalledTimes(1);
    answers.listTabs = asked;
    await comes(true);
    expect([times('createTab'), opened]).toEqual([0, []]);
  });

  it('shows where the Browser is when it didn’t come for a link', async () => {
    brings = () => Promise.resolve(false);
    const { result, shows } = workbench();
    await act(async () => { result.current.openUrlInBrowser('https://example.com/garden'); });
    expect([shows.mock.calls.length, opened]).toEqual([1, []]);
    // It comes later, by somebody's own click: the old link doesn't open then.
    await comes(true);
    expect([times('createTab'), opened]).toEqual([0, []]);
  });

  it('without a workbench has no Browser for a link', () => {
    const open = vi.fn();
    const opener = createBrowserUrlOpener({ tabs: [], urls: new Map(), claimTab: open, revealBrowserTab: open, createBrowserTab: open });
    expect(opener('https://example.com/')).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('the Browser goes to another window', () => {
  const inFront = async () => {
    tabs = [tab('one', 'One')];
    isHere = true;
    await boot();
    await press();
    await waitFor(() => expect(strip()).toEqual(['one*']));
  };

  it('and the note is there first, with one button that brings it back', async () => {
    await inFront();
    calls.length = 0;
    left.length = 0;
    await comes(false);
    expect(note()).toHaveTextContent('The Browser is open in another window');
    expect([...note()!.querySelectorAll('button')].map(one => one.textContent)).toEqual(['Bring Browser here']);
    expect([button().getAttribute('aria-pressed'), strip()]).toEqual(['true', []]);
    // It says so once that is drawn: until then the page lies over it.
    await waitFor(() => expect(left).toEqual([true]));
    await act(async () => { fireEvent.click(note()!.querySelector('button')!); });
    await waitFor(() => expect(strip()).toEqual(['one*']));
    expect([times('bring'), times('createTab')]).toEqual([1, 0]);
  });

  it('and comes back without any tab: there is a new one', async () => {
    await inFront();
    await comes(false);
    tabs = [];
    await comes(true);
    await waitFor(() => expect(strip()).toEqual(['made-0*']));
    expect(times('createTab')).toBe(1);
  });

  it('and only then its tab in front is the one here: later it is what somebody picks', async () => {
    tabs = [tab('one', 'One'), tab('two', 'Two')];
    front = 'one';
    await boot();
    await press();
    await waitFor(() => expect(strip()).toEqual(['one*', 'two']));
    await act(async () => { fireEvent.click(screen.getByTestId('sheet-strip-browser').querySelector('[data-tab-id="two"]')!); });
    // Said before the desktop has heard of the click.
    await act(async () => { tells({ revision: revision += 1, tabs, front: 'one' }); });
    expect(strip()).toEqual(['one', 'two*']);
  });

  it('and the note stays until the page is in its place again', async () => {
    limit.ms = 60_000;
    await inFront();
    await comes(false);
    const placed = Promise.withResolvers<unknown>();
    places = () => placed.promise;
    await comes(true);
    await waitFor(() => expect(strip()).toEqual(['one*']));
    expect(note()).toHaveClass('is-over');
    await act(async () => { placed.resolve(null); await placed.promise; });
    await waitFor(() => expect(note()).toBeNull());
  });

  it('but never for long: a page that is stuck has its place', async () => {
    await inFront();
    await comes(false);
    places = () => new Promise(() => {});
    await comes(true);
    await waitFor(() => expect(note()).toBeNull());
  });

  it('and touches none of its tabs any more, and closes none', async () => {
    await inFront();
    await comes(false);
    calls.length = 0;
    await act(async () => { fireEvent.click(screen.getByTestId('topbar-mode-terminal')); });
    expect(note()).toBeNull();
    expect(calls.filter(name => name !== 'left')).toEqual([]);
  });

  it('and its button says no more that an agent works there', async () => {
    const now = Date.now(), marked = () => button().querySelector('.ui-marked') !== null;
    tabs = [{ ...tab('one', 'One'), agentActivity: { active: true, sessionId: 'alpha', updatedAt: now, expiresAt: now + 60_000 } } as ReturnType<typeof tab>];
    await boot();
    await comes(true);
    await waitFor(() => expect(marked()).toBe(true));
    await comes(false);
    expect(marked()).toBe(false);
  });

  it('and a tab that was just being made here goes with it', async () => {
    await inFront();
    const made = Promise.withResolvers<unknown>(), asked = answers.createTab;
    answers.createTab = () => made.promise;
    await act(async () => { fireEvent.click(screen.getByTestId('sheet-add-browser')); });
    await comes(false);
    await act(async () => { made.resolve(tab('late', 'Late')); await made.promise; });
    answers.createTab = asked;
    expect([strip(), !!note()]).toEqual([[], true]);
  });

  it('with the row for the search, which is open where it comes', async () => {
    find = { one: { text: 'seed', result: { requestId: 1, activeMatchOrdinal: 2, matches: 5, finalUpdate: true } } };
    await inFront();
    expect(await screen.findByDisplayValue('seed')).toBeInTheDocument();
    expect(screen.getByTestId('browser-panel')).toHaveTextContent(/2 *(?:\/|of) *5/);
    expect(times('findInPage')).toBe(0);
  });
});

describe('an element that somebody picks', () => {
  const capture = { pageUrl: 'https://example.com/one', pageTitle: 'One', tagName: 'button', selector: '#save', role: 'button', name: 'Save', attributes: {}, contentOmitted: false, snippet: '<button>Save</button>' };
  const inDraft = (session: string) => (JSON.parse(localStorage.getItem(`gian.composer.draft.v4.${session}`) ?? '{}') as { contextItems?: Array<{ selector: string }> }).contextItems?.map(item => item.selector);

  it('goes to the session of the window that asked, wherever the Browser is by then', () => {
    const full = vi.fn();
    askForElement(browser as never, 'one', 'garden', full);
    element('two', capture);
    expect(inDraft('garden')).toBeUndefined();
    element('one', capture);
    expect(inDraft('garden')).toEqual(['#save']);
    element('one', capture);
    expect([inDraft('garden'), full.mock.calls.length]).toEqual([['#save'], 0]);
  });

  it('goes nowhere once nobody waits for one', () => {
    askForElement(browser as never, 'one', 'garden', vi.fn());
    forgetElement();
    element('one', capture);
    expect(inDraft('garden')).toBeUndefined();
  });
});

describe('an older desktop app', () => {
  it('has one window, and the Browser in it', async () => {
    vi.resetModules();
    const { browserHere: here } = await import('../src/browser-here.js');
    window.gianDesktop = { browser: { listTabs: async () => ({ revision: 0, tabs: [] }) } } as never;
    expect(here()).toBe(window.gianDesktop!.browser);
    delete window.gianDesktop;
    expect(here()).toBeUndefined();
  });
});

describe('the Browser comes to a window where nobody asked for it', () => {
  it('and nothing opens: the button does, as ever', async () => {
    await boot();
    await comes(true);
    expect(browserHere()).toBeDefined();
    expect([button().getAttribute('aria-pressed'), times('createTab')]).toEqual(['false', 0]);
    await press();
    await waitFor(() => expect(strip()).toEqual(['made-0*']));
    expect(times('bring')).toBe(0);
  });
});
