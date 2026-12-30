// IM, Bots and Files in the app, each with its own tabs (v0.8.4): the rail,
// jumps between them, the keys, and Settings beside Panel 2.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { getPreview } from '../src/panels8/preview-model.js';
import { frontTab, openTabs } from './front-tab.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';
import { bootApp, here, menuBar, rail, resetApp, searchRow, toastText, view, type User } from './window-app.js';

const boot = (ready?: string, browser?: object) => bootApp({ ...(ready ? { ready } : {}), ...(browser ? { desktop: { browser } } : {}) });

/** One tab in IM, two in Bots (alpha in front), one in Files; IM on screen. */
async function threeViews(user: User) {
  await user.click(screen.getByTestId('channel:build'));
  await user.click(await searchRow(user, 'Session beta'));
  await user.keyboard('{Meta>}');
  await user.click(await searchRow(user, 'Session alpha'));
  await user.keyboard('{/Meta}');
  await waitFor(() => expect(openTabs()).toEqual(['chat:beta', 'chat:alpha']));
  await user.click(screen.getByTestId('tab-chat:alpha'));
  await rail(user, 'files');
  await user.click(await screen.findByText('a.ts'));
  await waitFor(() => expect(here()).toEqual(['files', ['file:ws:ws-1:a.ts'], 'file:ws:ws-1:a.ts']));
  await rail(user, 'im');
}

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); });
afterEach(() => { resetApp(); clearScopeMemory(); __resetFeedback(); });

describe('the rail', () => {
  it('brings each view back with its own tabs, at once and as they were', async () => {
    const { user } = await boot();
    await threeViews(user);
    await user.type(await screen.findByRole('textbox', { name: /Message/ }), 'half a sentence');
    for (let round = 0; round < 2; round += 1) {
      await rail(user, 'bots');
      expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha'], 'chat:alpha']);
      await rail(user, 'files');
      expect(here()).toEqual(['files', ['file:ws:ws-1:a.ts'], 'file:ws:ws-1:a.ts']);
      await rail(user, 'im');
      expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']);
      expect(screen.getByTestId('post-question')).toHaveTextContent('Check the build');
      expect(screen.getByRole('textbox', { name: /Message/ })).toHaveTextContent('half a sentence');
    }
    // The sidebar has the list of the view.
    expect(screen.getByTestId('host-conversations-sidebar')).toBeVisible();
    await user.keyboard('{Meta>}{Alt>}2{/Alt}{/Meta}');
    expect([view(), !!screen.queryByTestId('bots8-sidebar'), !!screen.queryByTestId('host-conversations-sidebar')]).toEqual(['bots', true, false]);
  });

  it('in Files a click opens a tab for the file, and a double click no second one; Panel 2 stays closed', async () => {
    const { user } = await boot();
    await rail(user, 'files');
    const file = (name: string) => within(screen.getByTestId('ide-sidebar')).getByText(name);
    await user.click(await screen.findByText('a.ts'));
    await user.dblClick(file('b.ts'));
    await waitFor(() => expect(here()).toEqual(['files', ['file:ws:ws-1:a.ts', 'file:ws:ws-1:b.ts'], 'file:ws:ws-1:b.ts']));
    await user.click(file('a.ts'));
    await user.dblClick(file('c.ts'));
    await waitFor(() => expect(here()).toEqual(['files', ['file:ws:ws-1:a.ts', 'file:ws:ws-1:c.ts', 'file:ws:ws-1:b.ts'], 'file:ws:ws-1:c.ts']));
    expect(screen.getByTestId('right-panel')).not.toBeVisible();
  });
});

describe('from one view into another', () => {
  it('a plain click goes there, in its own tab; Back returns to where it was, and Forward goes there again', async () => {
    const { user } = await boot();
    await threeViews(user);
    await user.click(await searchRow(user, 'Session beta'));
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha'], 'chat:beta']));
    await user.keyboard('{Meta>}[BracketLeft]{/Meta}');
    await waitFor(() => expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']));
    await user.keyboard('{Meta>}[BracketRight]{/Meta}');
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha'], 'chat:beta']));
    // The other way round: a channel from Bots.
    await user.click(await searchRow(user, 'Session alpha'));
    await user.click(screen.getByTestId('topbar-search'));
    await user.type(await screen.findByPlaceholderText(/^Search sessions/), 'inbox');
    await user.click(await within(document.querySelector<HTMLElement>('.pal-list')!).findByRole('option', { name: 'Inbox' }));
    await waitFor(() => expect(here()).toEqual(['im', ['conversation:build', 'conversation:inbox-dm'], 'conversation:inbox-dm']));
    await user.keyboard('{Meta>}[BracketLeft]{/Meta}');
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha'], 'chat:alpha']));
  });

  it('⌘-click leaves it waiting there and says so; Show goes there', async () => {
    const { user } = await boot();
    await user.click(screen.getByTestId('channel:build'));
    const row = await searchRow(user, 'Session alpha');
    await user.keyboard('{Meta>}');
    await user.click(row);
    await user.keyboard('{/Meta}');
    expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']);
    expect(toastText()).toContain('Opened in Bots');
    await user.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:alpha'], 'chat:alpha']));
    expect(toastText()).toBeNull();
    await user.keyboard('{Meta>}[BracketLeft]{/Meta}');
    await waitFor(() => expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']));
  });

  it('in the view on screen, ⌘-click opens behind without a word', async () => {
    const { user } = await boot();
    await user.click(screen.getByTestId('channel:build'));
    await user.keyboard('{Meta>}');
    await user.click(screen.getByTestId('threads-entry'));
    await user.keyboard('{/Meta}');
    expect([here(), toastText()]).toEqual([['im', ['conversation:build', 'im:threads'], 'conversation:build'], null]);
  });
});

describe('the keys and the menu bar', () => {
  it('next, previous, close and "Close others" work in the view on screen only', async () => {
    const { user } = await boot();
    await threeViews(user);
    menuBar('next');
    expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']);
    await rail(user, 'bots');
    menuBar('next');
    expect(frontTab()).toBe('chat:beta');
    menuBar('previous');
    expect(frontTab()).toBe('chat:alpha');
    // "Keep Tab Open" of an older desktop app does nothing, and says nothing.
    menuBar('keep' as never);
    expect([here(), toastText()]).toEqual([['bots', ['chat:beta', 'chat:alpha'], 'chat:alpha'], null]);
    fireEvent.contextMenu(screen.getByTestId('tab-chat:alpha'));
    await user.click(await screen.findByRole('menuitem', { name: 'Close others' }));
    expect(openTabs()).toEqual(['chat:alpha']);
    await user.keyboard('{Meta>}w{/Meta}');
    expect(here()).toEqual(['bots', [], null]);
    await rail(user, 'files');
    expect(openTabs()).toEqual(['file:ws:ws-1:a.ts']);
    await user.keyboard('{Meta>}w{/Meta}');
    expect(here()).toEqual(['files', [], null]);
    await rail(user, 'im');
    expect(openTabs()).toEqual(['conversation:build']);
  });

  it('"Close to the right", "Close others" and "Close all" close those tabs and no other', async () => {
    const { user } = await boot();
    await rail(user, 'files');
    await screen.findByText('a.ts');
    const openThree = async () => {
      for (const name of ['a.ts', 'b.ts', 'c.ts']) await user.dblClick(within(screen.getByTestId('ide-sidebar')).getByText(name));
      await waitFor(() => expect(openTabs()).toHaveLength(3));
      return openTabs() as [string, string, string];
    };
    const pick = async (id: string, name: string) => {
      fireEvent.contextMenu(screen.getByTestId(`tab-${id}`));
      await user.click(await screen.findByRole('menuitem', { name }));
    };
    let [first, second] = await openThree();
    await pick(second, 'Close to the right');
    expect(openTabs()).toEqual([first, second]);
    [, second] = await openThree();
    await pick(second, 'Close others');
    expect(openTabs()).toEqual([second]);
    [first] = await openThree();
    await pick(first, 'Close all');
    expect(openTabs()).toEqual([]);
  });

  it('⌘T: a session in Bots, the search in Files; what is picked opens like any click', async () => {
    const { user } = await boot();
    await threeViews(user);
    await rail(user, 'bots');
    await user.keyboard('{Meta>}t{/Meta}');
    expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha', 'new-chat:'], 'new-chat:']);
    await rail(user, 'files');
    await user.keyboard('{Meta>}t{/Meta}');
    const field = screen.getByTestId('files-search');
    await waitFor(() => expect(field).toHaveFocus());
    await user.click(within(screen.getByTestId('files-view')).getByText('b.ts'));
    await waitFor(() => expect(here()).toEqual(['files', ['file:ws:ws-1:a.ts', 'file:ws:ws-1:b.ts'], 'file:ws:ws-1:b.ts']));
    await user.keyboard('{Meta>}t{/Meta}');
    await waitFor(() => expect(screen.getByTestId('files-search')).toHaveFocus());
    await user.click(screen.getByTestId('tab-file:ws:ws-1:a.ts'));
    await user.click(within(screen.getByTestId('ide-sidebar')).getByText('c.ts'));
    await waitFor(() => expect(openTabs()).toEqual(['file:ws:ws-1:a.ts', 'file:ws:ws-1:c.ts', 'file:ws:ws-1:b.ts']));
  });

  it('a new session is one tab, and what was typed there is still there after a click on something else', async () => {
    const { user } = await boot();
    await threeViews(user);
    await rail(user, 'bots');
    await user.keyboard('{Meta>}t{/Meta}');
    typeInlineComposer(await screen.findByTestId('ns-message-input'), 'Fix the login');
    await user.click(await searchRow(user, 'Session beta'));
    await waitFor(() => expect([frontTab(), screen.queryByTestId('new-chat-tab')]).toEqual(['chat:beta', null]));
    await user.keyboard('{Meta>}t{/Meta}');
    expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha', 'new-chat:'], 'new-chat:']);
    expect(await screen.findByTestId('ns-message-input')).toHaveTextContent('Fix the login');
  });

  it('⌘⇧T opens the last closed tab of the view where it was, and the menus offer it while there is one', async () => {
    const { user } = await boot();
    await threeViews(user);
    await rail(user, 'bots');
    const reopen = () => screen.findByRole('menuitem', { name: /^Reopen closed tab/ });
    fireEvent.contextMenu(screen.getByTestId('window-tabs'));
    expect(await reopen()).toBeDisabled();
    await user.keyboard('{Escape}');
    fireEvent.contextMenu(screen.getByTestId('tab-chat:beta'));
    await user.click(await screen.findByRole('menuitem', { name: /^Close all/ }));
    expect(here()).toEqual(['bots', [], null]);
    await user.keyboard('{Meta>}{Shift>}t{/Shift}{/Meta}');
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta'], 'chat:beta']));
    fireEvent.contextMenu(screen.getByTestId('tab-chat:beta'));
    await user.click(await reopen());
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha'], 'chat:alpha']));
    // None left: nothing happens. What another view closed is no matter here.
    await user.keyboard('{Meta>}{Shift>}t{/Shift}{/Meta}');
    expect(openTabs()).toHaveLength(2);
    await rail(user, 'im');
    await user.keyboard('{Meta>}w{/Meta}');
    // From a page it goes back to the view under it.
    await rail(user, 'settings');
    await user.keyboard('{Meta>}{Shift>}t{/Shift}{/Meta}');
    await waitFor(() => expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']));
  });

  it('Back goes through what the window showed: tabs, views and pages, one by one', async () => {
    const { user } = await boot();
    const back = () => user.keyboard('{Meta>}[BracketLeft]{/Meta}');
    const forward = () => user.keyboard('{Meta>}[BracketRight]{/Meta}');
    await threeViews(user);
    await user.click(screen.getByTestId('threads-entry'));
    await rail(user, 'bots');
    // From the channel to Bots: Back is the channel, Forward the session.
    await back();
    await waitFor(() => expect(here()).toEqual(['im', ['conversation:build', 'im:threads'], 'im:threads']));
    await forward();
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha'], 'chat:alpha']));
    // The rail to a page is one as well; Settings and its next place are two.
    await rail(user, 'settings');
    await user.click(await screen.findByTestId('settings8-nav-appearance'));
    await rail(user, 'files');
    await back();
    await waitFor(() => expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'appearance'));
    // Its ← leads to what is under it, out of both, and is no visit: Back goes on before them.
    await user.click(screen.getByTestId('settings-back'));
    expect(here()).toEqual(['files', ['file:ws:ws-1:a.ts'], 'file:ws:ws-1:a.ts']);
    await back();
    await waitFor(() => expect(frontTab()).toBe('chat:alpha'));
    await back();
    await waitFor(() => expect(frontTab()).toBe('im:threads'));
  });

  it('closing a tab is no visit, Back opens one that was closed, and an empty view is a place', async () => {
    const { user } = await boot();
    const back = () => user.keyboard('{Meta>}[BracketLeft]{/Meta}');
    await user.click(screen.getByTestId('channel:build'));
    await user.click(screen.getByTestId('im-later-entry'));
    await user.click(screen.getByTestId('threads-entry'));
    await user.click(screen.getByTestId('tab-conversation:build'));
    await user.click(screen.getByRole('button', { name: 'Close Threads' }));
    expect(here()).toEqual(['im', ['conversation:build', 'im:later'], 'conversation:build']);
    await back();
    await waitFor(() => expect([frontTab(), openTabs().length]).toEqual(['im:threads', 3]));
    // Closed in front, what shows then takes its place: Back goes on to Later.
    await user.keyboard('{Meta>}w{/Meta}');
    expect(frontTab()).toBe('conversation:build');
    await back();
    await waitFor(() => expect(frontTab()).toBe('im:later'));
    await back();
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
    expect(screen.getByTestId('topbar-back')).toBeDisabled();
    await rail(user, 'files');
    await rail(user, 'bots');
    await back();
    await waitFor(() => expect(here()).toEqual(['files', [], null]));
    await back();
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
  });

  it('nothing goes on behind a dialog', async () => {
    const { user } = await boot();
    await threeViews(user);
    await rail(user, 'bots');
    const was = here();
    await user.click(screen.getByTestId('topbar-search'));
    const field = await screen.findByPlaceholderText(/^Search sessions/);
    for (const keys of ['{Meta>}{Alt>}1{/Alt}{/Meta}', '{Meta>}t{/Meta}', '{Meta>}[BracketLeft]{/Meta}']) {
      await user.type(field, keys);
      expect([here(), field.isConnected]).toEqual([was, true]);
    }
    // Without it, each of them goes somewhere.
    await user.keyboard('{Escape}{Meta>}t{/Meta}');
    expect(frontTab()).toBe('new-chat:');
    await user.keyboard('{Meta>}[BracketLeft]{/Meta}');
    await waitFor(() => expect(frontTab()).toBe('chat:alpha'));
  });
});

describe('Settings', () => {
  const panel = () => screen.getByTestId('right-panel');

  it('opens in the main pane beside an open Panel 2, whose buttons go on working', async () => {
    const { user } = await boot();
    await user.click(screen.getByTestId('channel:build'));
    await user.click(screen.getByTestId('topbar-mode-preview'));
    expect(panel()).toBeVisible();
    await rail(user, 'settings');
    expect(await screen.findByTestId('page-settings')).toBeVisible();
    expect([panel().hidden, panel().dataset.mode]).toEqual([false, 'preview']);
    await user.click(screen.getByTestId('topbar-mode-preview'));
    expect([panel().hidden, screen.getByTestId('page-settings').hidden]).toEqual([true, false]);
    await user.click(screen.getByTestId('topbar-mode-preview'));
    await user.click(screen.getByTestId('settings-back'));
    expect([view(), panel().hidden, frontTab()]).toEqual(['im', false, 'conversation:build']);
  });

  it('never goes to Panel 2: ⌘\\ does nothing there, and no menu offers it', async () => {
    const { user } = await boot();
    await user.click(screen.getByTestId('channel:build'));
    await rail(user, 'settings');
    const page = await screen.findByTestId('page-settings');
    await user.keyboard('{Meta>}\\{/Meta}');
    expect([panel().hidden, getPreview().tabs]).toEqual([true, []]);
    fireEvent.contextMenu(page);
    fireEvent.contextMenu(screen.getByTestId('topbar-scope-settings'));
    expect(screen.queryByRole('menuitem', { name: /split|panel|preview|new tab/i })).toBeNull();
  });

  it('is no tab: no row, the tab keys leave the tabs behind it alone, and ⌘W goes back to them', async () => {
    const { user } = await boot();
    await threeViews(user);
    await rail(user, 'bots');
    await rail(user, 'settings');
    expect([screen.queryByTestId('window-tabs'), frontTab()]).toEqual([null, null]);
    menuBar('next');
    await user.keyboard('{Meta>}w{/Meta}');
    expect(here()).toEqual(['bots', ['chat:beta', 'chat:alpha'], 'chat:alpha']);
    // And it is where it was left.
    await rail(user, 'settings');
    await user.click(await screen.findByTestId('settings8-nav-appearance'));
    await rail(user, 'im');
    await rail(user, 'settings');
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'appearance');
  });
});

describe('⌘W closes one thing, in the part that has the focus', () => {
  const state = (id: string) => ({ url: `https://example.com/${id}`, title: id, loading: false, canGoBack: false, canGoForward: false, zoomFactor: 1 });
  /** The desktop's browser with these tabs; what it closes, it stops listing. */
  function desktopBrowser(ids: string[]) {
    let tabs = ids.map((id, index) => ({ id, createdBy: 'user', sourceSessionId: null, title: id, state: state(id), active: index === 0 }));
    let revision = 1;
    let listener: ((next: unknown) => void) | null = null;
    const closeTab = vi.fn(async (id: string) => {
      tabs = tabs.filter(tab => tab.id !== id);
      listener?.({ revision: (revision += 1), tabs });
      return true;
    });
    const own: Record<string, unknown> = {
      closeTab,
      listTabs: async () => ({ revision, tabs }),
      subscribeTabs: (next: typeof listener) => { listener = next; return () => { listener = null; }; },
      listDownloads: async () => ({ revision: 0, downloads: [] }),
      listPermissionRequests: async () => ({ revision: 0, requests: [] }),
      listExtensions: async () => ({ revision: 0, extensions: [] }),
      getState: async (id: string) => state(id),
    };
    return { closeTab, api: new Proxy(own, { get: (target, name: string) => target[name] ?? (name.startsWith('subscribe') ? () => () => undefined : async () => null) }) };
  }

  it('with the Browser open: its tab from the panel, the window’s tab from anywhere else, never both', async () => {
    const browser = desktopBrowser(['b-1', 'b-2']);
    const { user } = await boot('channel:build', browser.api);
    await user.click(screen.getByTestId('channel:build'));
    await user.click(screen.getByTestId('topbar-mode-browser'));
    const address = await screen.findByDisplayValue('https://example.com/b-1');
    // From the conversation.
    screen.getByTestId('head-title-menu').focus();
    await user.keyboard('{Meta>}w{/Meta}');
    expect(frontTab()).toBeNull();
    expect(browser.closeTab).not.toHaveBeenCalled();
    // From the panel: what is behind stays.
    await user.click(screen.getByTestId('channel:build'));
    await user.click(address);
    await user.keyboard('{Meta>}w{/Meta}');
    expect(browser.closeTab.mock.calls).toEqual([['b-1']]);
    // The focus went with that tab: the next press is still for the panel.
    expect(document.body).toHaveFocus();
    await user.keyboard('{Meta>}w{/Meta}');
    expect(browser.closeTab.mock.calls).toEqual([['b-1'], ['b-2']]);
    expect(frontTab()).toBe('conversation:build');
  });

  it('⌘⇧T in the Browser panel is a key of the panel: no tab of the window comes back', async () => {
    const { user } = await boot('channel:build', desktopBrowser(['b-1']).api);
    await user.click(screen.getByTestId('channel:build'));
    await user.keyboard('{Meta>}w{/Meta}');
    await user.click(screen.getByTestId('topbar-mode-browser'));
    await user.click(await screen.findByDisplayValue('https://example.com/b-1'));
    await user.keyboard('{Meta>}{Shift>}t{/Shift}{/Meta}');
    expect(frontTab()).toBeNull();
    screen.getByTestId('topbar-search').focus();
    await user.keyboard('{Meta>}{Shift>}t{/Shift}{/Meta}');
    expect(frontTab()).toBe('conversation:build');
  });
});

it('a restart opens the view that was open, with its tabs', async () => {
  localStorage.setItem('gian.ide.layout.v1', JSON.stringify({
    sidebar: { view: 'messages', scope: 'im' }, right: { view: null, width: 410 },
    workbench: { v: 1, focused: 'pane-2', split: 0.5, panes: [
      { id: 'pane-1', active: 'conversation:build', tabs: [{ ref: { kind: 'conversation', channelId: 'build' } }, { ref: { kind: 'chat', sessionId: 'alpha' }, kept: true }] },
      { id: 'pane-2', active: 'chat:beta', tabs: [{ ref: { kind: 'chat', sessionId: 'beta' } }] },
    ] },
  }));
  const { user } = await boot('bots8-sidebar');
  await waitFor(() => expect(view()).toBe('bots'));
  expect([...document.querySelectorAll('.pane')]).toHaveLength(2);
  await rail(user, 'im');
  expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']);
});
