import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import type {
  GianBrowserApi,
  GianBrowserState,
  GianBrowserTabSnapshot,
  GianBrowserTabsSnapshot,
} from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserPanel } from '../src/components/BrowserPanel.js';
import { Sheet, type BrowserTabOwners } from '../src/components/Sheet.js';
import type { SheetTab } from '../src/components/sheet-model.js';
import { observeBrowserOverlays } from '../src/controllers/browser-overlays.js';
import {
  copyBrowserPageScreenshot,
  copyBrowserPageUrl,
} from '../src/controllers/browser-quick-actions.js';
import { resetBrowserTabRegistryForTests } from '../src/controllers/browser-tab-registry.js';
import { LocaleProvider } from '../src/i18n/index.js';
import {
  browserMonogram,
  browserMonogramTint,
  describeBrowserAddress,
} from '../src/presentation/browser-address.js';
import { createOperationHarness } from './operation-test-utils.js';

const TAB_ID = 'tab-ux';
const pageState: GianBrowserState = {
  url: 'https://docs.example.test/guides/start?tab=web#install',
  title: 'Getting started',
  loading: false,
  canGoBack: true,
  canGoForward: false,
  canOpenExternal: true,
  inspecting: false,
  zoomFactor: 1,
};

let stateListener: ((tabId: string, state: GianBrowserState) => void) | null = null;
let tabsListener: ((snapshot: GianBrowserTabsSnapshot) => void) | null = null;
let tabCycleListener: ((tabId: string, direction: -1 | 1) => void) | null = null;
let browser: GianBrowserApi;
let clipboard: { writeText: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };

function snapshot(id: string, overrides: Partial<GianBrowserTabSnapshot> = {}, state: Partial<GianBrowserState> = {}): GianBrowserTabSnapshot {
  return {
    id,
    profileId: 'default',
    sourceSessionId: null,
    pageGeneration: 1,
    lifecycle: 'ready',
    requestedVisible: true,
    presented: true,
    control: 'idle',
    ...overrides,
    state: { ...pageState, ...state },
  };
}

function makeBrowser(initial: GianBrowserState, tabs: GianBrowserTabSnapshot[] = [snapshot(TAB_ID)]): GianBrowserApi {
  const resolved = (state: GianBrowserState) => vi.fn().mockResolvedValue(state);
  return {
    createTab: vi.fn().mockResolvedValue(null),
    listTabs: vi.fn().mockResolvedValue({ revision: 1, tabs }),
    configure: vi.fn().mockResolvedValue(true),
    getState: resolved(initial),
    navigate: vi.fn().mockImplementation(async (_tabId: string, url: string) => ({ ...initial, url })),
    openProject: resolved(initial),
    goBack: resolved(initial),
    goForward: resolved(initial),
    reload: resolved({ ...initial, loading: true }),
    recover: resolved({ ...initial, error: undefined }),
    stop: resolved({ ...initial, loading: false }),
    setLayout: vi.fn().mockImplementation(async (_tabId, bounds) => bounds),
    captureFrame: vi.fn().mockResolvedValue('data:image/png;base64,Zm9vZQ=='),
    capturePageSnapshot: vi.fn().mockResolvedValue(null),
    capturePageScreenshot: vi.fn().mockResolvedValue({ mimeType: 'image/png', base64: 'iVBORw0KGgo=', width: 2, height: 2 }),
    setBackground: vi.fn().mockResolvedValue(true),
    setZoom: vi.fn().mockImplementation(async (_tabId: string, factor: number) => ({ ...initial, zoomFactor: factor })),
    openExternal: vi.fn().mockResolvedValue(true),
    closeTab: vi.fn().mockResolvedValue(true),
    clearData: vi.fn().mockResolvedValue(true),
    setInspectMode: resolved(initial),
    findInPage: vi.fn(),
    stopFindInPage: vi.fn().mockResolvedValue(true),
    openDevTools: vi.fn().mockResolvedValue(true),
    listDownloads: vi.fn().mockResolvedValue({ revision: 0, downloads: [] }),
    cancelDownload: vi.fn().mockResolvedValue(true),
    revealDownload: vi.fn().mockResolvedValue(true),
    listPermissionRequests: vi.fn().mockResolvedValue({ revision: 0, requests: [] }),
    respondPermission: vi.fn().mockResolvedValue(true),
    listExtensions: vi.fn().mockResolvedValue({ revision: 0, extensions: [] }),
    installExtension: vi.fn().mockResolvedValue(null),
    setExtensionEnabled: vi.fn().mockResolvedValue(true),
    removeExtension: vi.fn().mockResolvedValue(true),
    subscribeTabs: vi.fn().mockImplementation(cb => { tabsListener = cb; return () => { tabsListener = null; }; }),
    subscribePresentationRequested: vi.fn(() => () => {}),
    subscribe: vi.fn().mockImplementation(cb => { stateListener = cb; return () => { stateListener = null; }; }),
    subscribeFind: vi.fn(() => () => {}),
    subscribeFindRequested: vi.fn(() => () => {}),
    subscribeAddressRequested: vi.fn(() => () => {}),
    subscribeTabCycleRequested: vi.fn().mockImplementation(cb => { tabCycleListener = cb; return () => { tabCycleListener = null; }; }),
    subscribeDownloads: vi.fn(() => () => {}),
    subscribePermissions: vi.fn(() => () => {}),
    subscribeExtensions: vi.fn(() => () => {}),
    subscribeElement: vi.fn(() => () => {}),
  };
}

function install(initial = pageState, tabs?: GianBrowserTabSnapshot[]): void {
  browser = makeBrowser(initial, tabs);
  window.gianDesktop = { browser };
}

class FakeClipboardItem {
  constructor(public readonly items: Record<string, Blob>) {}
}

beforeEach(() => {
  resetBrowserTabRegistryForTests();
  stateListener = null;
  tabsListener = null;
  tabCycleListener = null;
  clipboard = { writeText: vi.fn().mockResolvedValue(undefined), write: vi.fn().mockResolvedValue(undefined) };
  Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  install();
});

afterEach(() => {
  delete window.gianDesktop;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetBrowserTabRegistryForTests();
});

function renderPanel(sessionId: string | null = 'session-ux') {
  const harness = createOperationHarness();
  return render(
    <LocaleProvider locale="en">
      <BrowserPanel tabId={TAB_ID} visible contextTargetSessionId={sessionId} />
    </LocaleProvider>,
    { wrapper: harness.wrapper },
  );
}

async function address(): Promise<HTMLInputElement> {
  const input = await screen.findByLabelText('Browser address') as HTMLInputElement;
  await waitFor(() => expect(input.value).toBe(pageState.url));
  return input;
}

describe('address presentation helpers', () => {
  it('splits the host from the rest and labels the connection', () => {
    expect(describeBrowserAddress('https://docs.example.test/guides/start?tab=web#install')).toEqual({
      security: 'secure', prefix: '', host: 'docs.example.test', rest: '/guides/start?tab=web#install',
    });
    expect(describeBrowserAddress('https://example.test/')).toEqual({ security: 'secure', prefix: '', host: 'example.test', rest: '' });
    expect(describeBrowserAddress('http://legacy.example.test/status')).toMatchObject({ security: 'insecure', prefix: 'http://', host: 'legacy.example.test' });
    expect(describeBrowserAddress('gian-browser://site-1/dist/index.html')).toMatchObject({ security: 'local', host: 'dist/index.html' });
    expect(describeBrowserAddress('')).toMatchObject({ security: 'blank', host: '' });
    expect(describeBrowserAddress('about:blank')).toMatchObject({ security: 'blank' });
  });

  it('derives a stable one-letter monogram per site', () => {
    expect(browserMonogram('https://www.blog.example.test/a')).toBe('B');
    expect(browserMonogram('https://9lives.example.test/')).toBe('9');
    expect(browserMonogram('gian-browser://site-1/dist/index.html')).toBe('I');
    expect(browserMonogram('')).toBeNull();
    expect(browserMonogramTint('https://shop.example.test/a')).toBe(browserMonogramTint('https://www.shop.example.test/b'));
    expect(browserMonogramTint('https://shop.example.test/')).toBeGreaterThanOrEqual(0);
    expect(browserMonogramTint('https://shop.example.test/')).toBeLessThan(6);
  });
});

describe('BrowserPanel address bar', () => {
  it('shows the host emphasized and the rest softened while resting, with a secure badge', async () => {
    renderPanel();
    await address();
    const display = await screen.findByTestId('browser-address-display');
    expect(display.querySelector('.browser-address-host')).toHaveTextContent('docs.example.test');
    expect(display.querySelector('.browser-address-soft')).toHaveTextContent('/guides/start?tab=web#install');
    expect(screen.getByRole('img', { name: 'Secure connection' })).toBeInTheDocument();
  });

  it('marks plain http as not secure', async () => {
    install({ ...pageState, url: 'http://legacy.example.test/status' });
    renderPanel();
    expect(await screen.findByRole('img', { name: 'Not secure' })).toBeInTheDocument();
    expect(screen.getByTestId('browser-address-display')).toHaveTextContent('http://legacy.example.test/status');
  });

  it('selects the whole URL on click, reverts with Esc, and leaves with a second Esc', async () => {
    renderPanel();
    const input = await address();
    fireEvent.pointerDown(input);
    fireEvent.focus(input);
    input.focus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(pageState.url.length);
    expect(screen.queryByTestId('browser-address-display')).toBeNull();
    // The mouseup of the focusing click must not collapse the selection.
    const mouseUp = new MouseEvent('mouseup', { bubbles: true, cancelable: true });
    input.dispatchEvent(mouseUp);
    expect(mouseUp.defaultPrevented).toBe(true);

    fireEvent.change(input, { target: { value: 'shop.example.test/orders' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe(pageState.url);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(document.activeElement).not.toBe(input);
    expect(browser.navigate).not.toHaveBeenCalled();
  });

  it('navigates on Enter through the existing normalization, and flags text it cannot use', async () => {
    renderPanel();
    const input = await address();
    input.focus();
    fireEvent.change(input, { target: { value: 'shop.example.test/orders' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(browser.navigate).toHaveBeenCalledWith(TAB_ID, 'https://shop.example.test/orders'));
    // Enter hands focus back to the page; the field rests on the new URL.
    expect(document.activeElement).not.toBe(input);
    await waitFor(() => expect(input.value).toBe('https://shop.example.test/orders'));

    input.focus();
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'not a url' } });
    fireEvent.submit(input.closest('form')!);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(browser.navigate).toHaveBeenCalledTimes(1);
  });

  it('keeps back and forward disabled from state', async () => {
    install({ ...pageState, canGoBack: false });
    renderPanel();
    await address();
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeEnabled();
  });
});

describe('BrowserPanel loading and error states', () => {
  it('shows the activity line and turns reload into stop while loading, without layout changes', async () => {
    renderPanel();
    await address();
    const progress = screen.getByTestId('browser-progress');
    expect(progress).not.toHaveClass('is-active');
    act(() => stateListener?.(TAB_ID, { ...pageState, loading: true }));
    expect(progress).toHaveClass('is-active');
    // Same element before and after: the line is always laid out.
    expect(screen.getByTestId('browser-progress')).toBe(progress);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(browser.stop).toHaveBeenCalledWith(TAB_ID));
    act(() => stateListener?.(TAB_ID, { ...pageState, loading: false }));
    expect(progress).not.toHaveClass('is-active');
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(browser.reload).toHaveBeenCalledWith(TAB_ID));
  });

  it('replaces a failed main-frame load with a quiet card and retries through recover', async () => {
    const failed = { ...pageState, error: 'ERR_NAME_NOT_RESOLVED', recoverable: true };
    install(failed, [snapshot(TAB_ID, { lifecycle: 'error' }, failed)]);
    renderPanel();
    const card = await screen.findByTestId('browser-failed');
    expect(card).toHaveAttribute('role', 'alert');
    expect(card).toHaveTextContent("This page didn't load");
    expect(card).toHaveTextContent('docs.example.test could not be reached');
    expect(card).toHaveTextContent('ERR_NAME_NOT_RESOLVED');
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(browser.recover).toHaveBeenCalledWith(TAB_ID));
    fireEvent.click(within(card).getByRole('button', { name: 'Edit address' }));
    expect(document.activeElement).toBe(screen.getByLabelText('Browser address'));
  });

  it('names a crashed page and keeps other engine messages in the status line', async () => {
    const crashed = { ...pageState, error: 'Browser renderer stopped: crashed', recoverable: true };
    install(crashed, [snapshot(TAB_ID, { lifecycle: 'crashed' }, crashed)]);
    renderPanel();
    expect(await screen.findByText('This page stopped working')).toBeInTheDocument();

    act(() => tabsListener?.({ revision: 5, tabs: [snapshot(TAB_ID, { lifecycle: 'ready' }, { error: 'Browser page is not responding' })] }));
    act(() => stateListener?.(TAB_ID, { ...pageState, error: 'Browser page is not responding' }));
    await waitFor(() => expect(screen.queryByTestId('browser-failed')).toBeNull());
    expect(screen.getByRole('status')).toHaveTextContent('Browser page is not responding');
  });

  it('hides the native view under the failed card (overlay registration)', async () => {
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('browser-viewport')) return new DOMRect(10, 20, 400, 300);
      return original.call(this);
    });
    renderPanel();
    await waitFor(() => expect(browser.setLayout).toHaveBeenLastCalledWith(TAB_ID, { x: 10, y: 20, width: 400, height: 300 }, true));
    act(() => tabsListener?.({ revision: 9, tabs: [snapshot(TAB_ID, { lifecycle: 'error' }, { error: 'ERR_CONNECTION_REFUSED' })] }));
    act(() => stateListener?.(TAB_ID, { ...pageState, error: 'ERR_CONNECTION_REFUSED', recoverable: true }));
    await screen.findByTestId('browser-failed');
    await waitFor(() => expect(browser.setLayout).toHaveBeenLastCalledWith(TAB_ID, expect.anything(), false));
    act(() => tabsListener?.({ revision: 10, tabs: [snapshot(TAB_ID, { lifecycle: 'ready' })] }));
    act(() => stateListener?.(TAB_ID, pageState));
    await waitFor(() => expect(browser.setLayout).toHaveBeenLastCalledWith(TAB_ID, expect.anything(), true));
  });
});

describe('BrowserPanel quick actions', () => {
  async function openMenu() {
    await address();
    fireEvent.click(screen.getByRole('button', { name: 'More Browser actions' }));
    return screen.findByRole('menu', { name: 'More Browser actions' });
  }

  it('copies the page link', async () => {
    renderPanel();
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }));
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith(pageState.url));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens the page in the default browser through the existing operation', async () => {
    renderPanel();
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in default browser' }));
    await waitFor(() => expect(browser.openExternal).toHaveBeenCalledWith(TAB_ID));
  });

  // Below 340px the address takes this button's place.
  it('has in its menu what a narrow row of tools leaves out', async () => {
    const css = ['browser', 'documents'].map(name => readFileSync(`src/styles/${name}.css`, 'utf8')).join('\n');
    const hidden = [...css.matchAll(/@container tools \([^)]+\) \{([^{}]+)\{ display: none; \} \}/g)].map(([, selector]) => selector!.trim());
    expect(hidden).toEqual(['.browser-tools .browser-outside', '.tool-note', '.tool-label', '.tool-open .tool-sign', '.tool-open .app-icon', '.tool-count']);
    const { container } = renderPanel();
    const buttons = container.querySelectorAll('.browser-tools .browser-outside');
    expect([...buttons].map(button => button.getAttribute('aria-label'))).toEqual(['Open in system browser']);
    await openMenu();
    expect(screen.getByRole('menuitem', { name: 'Open in default browser' })).toBeEnabled();
  });

  it('opens find in page', async () => {
    renderPanel();
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Find in page' }));
    expect(screen.getByRole('textbox', { name: 'Find text' })).toBeVisible();
  });

  it('copies a screenshot from the engine capture after the native view returns', async () => {
    renderPanel();
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy screenshot' }));
    await waitFor(() => expect(browser.capturePageScreenshot).toHaveBeenCalledWith(TAB_ID));
    await waitFor(() => expect(clipboard.write).toHaveBeenCalledTimes(1));
    const [items] = clipboard.write.mock.calls[0]! as [FakeClipboardItem[]];
    expect(items[0]!.items['image/png']).toBeInstanceOf(Blob);
  });

  it('zooms through the engine zoom', async () => {
    renderPanel();
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /^Zoom in/ }));
    await waitFor(() => expect(browser.setZoom).toHaveBeenCalledWith(TAB_ID, 1.1));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Reset zoom/ }));
    await waitFor(() => expect(browser.setZoom).toHaveBeenLastCalledWith(TAB_ID, 1));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Zoom out/ }));
    await waitFor(() => expect(browser.setZoom).toHaveBeenLastCalledWith(TAB_ID, 0.9));
  });

  it('reports copy failures honestly', async () => {
    expect(await copyBrowserPageUrl('', { writeText: vi.fn(), writeImage: vi.fn() })).toBe('nothing');
    expect(await copyBrowserPageUrl('https://example.test/', null)).toBe('failed');
    expect(await copyBrowserPageUrl('https://example.test/', { writeText: vi.fn().mockRejectedValue(new Error('denied')), writeImage: vi.fn() })).toBe('failed');
    const none = { capturePageScreenshot: vi.fn().mockResolvedValue(null) };
    expect(await copyBrowserPageScreenshot(none, TAB_ID, { writeText: vi.fn(), writeImage: vi.fn() })).toBe('failed');
  });
});

describe('browser overlay detector', () => {
  it('treats a registered stage overlay as covering only its own panel', async () => {
    const stage = document.createElement('div');
    const viewport = document.createElement('div');
    stage.append(viewport);
    const otherStage = document.createElement('div');
    document.body.append(stage, otherStage);
    const sync = vi.fn();
    const overlays = observeBrowserOverlays(viewport, sync);
    const rect = new DOMRect(0, 0, 100, 100);
    try {
      const foreign = document.createElement('div');
      foreign.setAttribute('data-browser-overlay', 'menu');
      otherStage.append(foreign);
      await waitFor(() => expect(sync).toHaveBeenCalled());
      expect(overlays.intersects(rect)).toBe(false);
      const own = document.createElement('div');
      own.setAttribute('data-browser-overlay', 'menu');
      stage.append(own);
      await waitFor(() => expect(overlays.intersects(rect)).toBe(true));
      own.remove();
      await waitFor(() => expect(overlays.intersects(rect)).toBe(false));
    } finally {
      overlays.disconnect();
      stage.remove();
      otherStage.remove();
    }
  });

  // v0.8.4: every kind of layer that is drawn above the panes and may reach
  // over the page. A layer missing here is cut off by the native view.
  const layer = (markup: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = markup;
    return holder.firstElementChild as HTMLElement;
  };
  it.each([
    ['menu', '<div role="menu"></div>'],
    ['listbox', '<div role="listbox"></div>'],
    ['dialog', '<div role="dialog"></div>'],
    ['alert dialog', '<div role="alertdialog"></div>'],
    ['command palette', '<div class="pal-overlay"></div>'],
    ['dialog scrim', '<div class="ui-scrim"></div>'],
    ['toast', '<div class="ui-toast ui-toast-error" role="status"></div>'],
    ['tooltip', '<div class="ui-tip" role="tooltip"></div>'],
    ['editor hover', '<div class="monaco-hover" role="tooltip"></div>'],
    ['editor suggestions', '<div class="editor-widget suggest-widget"></div>'],
    ['editor parameter hints', '<div class="editor-widget parameter-hints-widget"></div>'],
    ['format toolbar', '<div class="composer-format is-float is-above" role="toolbar"></div>'],
    ['menu while typing', '<div class="ui-menu suggest"></div>'],
    ['drop target of a composer', '<div class="composer-drop" aria-hidden="true"></div>'],
    ['transcript selection toolbar', '<div class="transcript-selection-actions" role="toolbar"></div>'],
    ['dragged tab', '<div class="tab-ghost" aria-hidden="true"></div>'],
  ])('freezes the page while a %s reaches over it, and only then', async (_name, markup) => {
    const viewport = document.createElement('div');
    const element = layer(markup);
    document.body.append(viewport);
    const overlays = observeBrowserOverlays(viewport, vi.fn());
    const page = new DOMRect(600, 100, 400, 500);
    try {
      element.getBoundingClientRect = () => new DOMRect(500, 200, 200, 80);
      document.body.append(element);
      await waitFor(() => expect(overlays.intersects(page)).toBe(true));
      // Beside the page, as a toast inside its own pane is: the page stays live.
      element.getBoundingClientRect = () => new DOMRect(380, 200, 200, 80);
      expect(overlays.intersects(page)).toBe(false);
    } finally {
      overlays.disconnect();
      element.remove();
      viewport.remove();
    }
  });

  it('ignores a hidden layer', async () => {
    const viewport = document.createElement('div');
    const parent = document.createElement('div');
    parent.setAttribute('aria-hidden', 'true');
    parent.append(layer('<div class="tab-ghost"></div>'), layer('<div class="ui-toast"></div>'));
    for (const child of parent.children) child.getBoundingClientRect = () => new DOMRect(0, 0, 50, 50);
    document.body.append(viewport, parent);
    const overlays = observeBrowserOverlays(viewport, vi.fn());
    expect(overlays.intersects(new DOMRect(0, 0, 100, 100))).toBe(false);
    overlays.disconnect();
    parent.remove();
    viewport.remove();
  });
});

describe('Browser tab strip', () => {
  const names = ['Docs', 'Cart', 'Status', 'Orders', 'Issues', 'Wiki'];
  const urls = [
    'https://docs.example.test/', 'https://shop.example.test/cart', 'http://legacy.example.test/',
    'https://api.example.test/orders', 'https://tracker.example.test/4182', 'https://wiki.example.test/',
  ];
  const sheetTabs: SheetTab[] = names.map((name, index) => ({
    id: `b-${index}`, group: 'browser', name, kind: 'browser', icoKind: 'browser', ico: '',
  }));

  function renderStrip({
    active = 'b-1', tabs = sheetTabs, owners, hidden = false,
    snapshots = tabs.map((tab, index) => snapshot(tab.id, {}, { url: urls[index]!, title: tab.name })),
  }: { active?: string; tabs?: SheetTab[]; owners?: BrowserTabOwners; hidden?: boolean; snapshots?: GianBrowserTabSnapshot[] } = {}) {
    install(pageState, snapshots);
    const actions = {
      activateTab: vi.fn(), closeTab: vi.fn(), pinTab: vi.fn(), setTabViewMode: vi.fn(), setTabName: vi.fn(), reorderTab: vi.fn(),
    };
    const result = render(
      <LocaleProvider locale="en">
        <Sheet
          tabs={tabs}
          activeByGroup={{ browser: active }}
          activeGroup="browser"
          hidden={hidden}
          actions={actions}
          onAddTab={vi.fn()}
          {...(owners ? { browserOwners: owners } : {})}
          renderTab={() => <div>page</div>}
        />
      </LocaleProvider>,
    );
    return { ...result, actions };
  }

  it('renders every tab in one scrolling strip with a monogram and a closable active tab', async () => {
    const { actions } = renderStrip();
    const strip = screen.getByTestId('sheet-strip-browser');
    expect(strip).toHaveClass('wtabs');
    await waitFor(() => expect(strip.querySelectorAll('.browser-tab-ico')).toHaveLength(6));
    expect(within(strip).getAllByRole('tab')).toHaveLength(6);
    expect(strip.querySelector('[data-tab-id="b-0"] .browser-tab-ico')).toHaveTextContent('D');
    const active = strip.querySelector('[data-tab-id="b-1"]')!;
    expect(active).toHaveAttribute('aria-selected', 'true');
    expect(active.getAttribute('data-tip')).toContain('https://shop.example.test/cart');
    fireEvent.click(within(active as HTMLElement).getByRole('button', { name: 'Close Cart' }));
    expect(actions.closeTab).toHaveBeenCalledWith('b-1');
  });

  it('keeps the active tab scrolled into view when the strip overflows', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('wtabs-list') ? 900 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('wtabs-list') ? 300 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      const index = Number((this.dataset.tabId ?? 'b-0').slice(2));
      return index * 150;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(150);
    renderStrip({ active: 'b-5' });
    const tabs = screen.getByTestId('sheet-strip-browser').querySelector('.wtabs-list') as HTMLElement;
    await waitFor(() => expect(tabs.scrollLeft).toBe(5 * 150 + 150 - 300));
  });

  it('shows loading and failed marks on tab faces', async () => {
    renderStrip({
      snapshots: sheetTabs.map((tab, index) => snapshot(tab.id,
        index === 2 ? { lifecycle: 'error' } : {},
        { url: urls[index]!, loading: index === 3 })),
    });
    await screen.findByTestId('browser-tab-loading');
    const strip = screen.getByTestId('sheet-strip-browser');
    expect(strip.querySelector('[data-tab-id="b-3"] .is-loading')).not.toBeNull();
    expect(strip.querySelector('[data-tab-id="b-2"] .is-failed')).not.toBeNull();
    expect(strip.querySelector('[data-tab-id="b-2"]')!.getAttribute('data-tip')).toContain('Failed to load');
  });

  it('moves between Browser tabs with Cmd+Option+Left/Right, wrapping, only while shown', async () => {
    const { actions, unmount } = renderStrip({ active: 'b-0' });
    fireEvent.keyDown(document, { key: 'ArrowRight', metaKey: true, altKey: true });
    expect(actions.activateTab).toHaveBeenLastCalledWith('b-1');
    fireEvent.keyDown(document, { key: 'ArrowLeft', metaKey: true, altKey: true });
    expect(actions.activateTab).toHaveBeenLastCalledWith('b-5');
    // Plain Cmd+Left/Right (text editing) and Ctrl+Tab (session.next) are not taken.
    fireEvent.keyDown(document, { key: 'ArrowRight', metaKey: true });
    fireEvent.keyDown(document, { key: 'Tab', ctrlKey: true });
    expect(actions.activateTab).toHaveBeenCalledTimes(2);
    unmount();

    const hidden = renderStrip({ active: 'b-0', hidden: true });
    fireEvent.keyDown(document, { key: 'ArrowRight', metaKey: true, altKey: true });
    expect(hidden.actions.activateTab).not.toHaveBeenCalled();
  });

  it('moves between Browser tabs when the focused page forwards the same keys', async () => {
    const { actions, unmount } = renderStrip({ active: 'b-0' });
    await waitFor(() => expect(tabCycleListener).not.toBeNull());
    act(() => tabCycleListener!('b-0', 1));
    expect(actions.activateTab).toHaveBeenLastCalledWith('b-1');
    act(() => tabCycleListener!('b-0', -1));
    expect(actions.activateTab).toHaveBeenLastCalledWith('b-5');
    // A tab this strip does not show is ignored.
    act(() => tabCycleListener!('elsewhere', 1));
    expect(actions.activateTab).toHaveBeenCalledTimes(2);
    unmount();
    expect(tabCycleListener).toBeNull();

    renderStrip({ active: 'b-0', hidden: true });
    expect(tabCycleListener).toBeNull();
  });

  it('shows the page icon from the engine and falls back to the letter when it fails', async () => {
    renderStrip({
      snapshots: sheetTabs.map((tab, index) => snapshot(tab.id, {}, {
        url: urls[index]!,
        ...(index === 0 ? { faviconUrl: 'https://docs.example.test/favicon.ico' } : {}),
      })),
    });
    const icon = await screen.findByTestId('browser-tab-favicon');
    expect(icon.tagName).toBe('IMG');
    expect(icon).toHaveAttribute('src', 'https://docs.example.test/favicon.ico');
    expect(icon).toHaveAttribute('alt', '');
    expect(icon).toHaveAttribute('referrerpolicy', 'no-referrer');
    const strip = screen.getByTestId('sheet-strip-browser');
    expect(strip.querySelector('[data-tab-id="b-1"] .browser-tab-ico')).toHaveTextContent('S');
    fireEvent.error(icon);
    expect(screen.queryByTestId('browser-tab-favicon')).toBeNull();
    expect(strip.querySelector('[data-tab-id="b-0"] .browser-tab-ico')).toHaveTextContent('D');
  });

  it('badges tabs from other Sessions and agent-driven tabs, and filters to this Session', async () => {
    const owners: BrowserTabOwners = {
      activeSessionId: 's-a',
      label: id => ({ 's-a': 'Checkout QA', 's-b': 'Docs refresh' } as Record<string, string>)[id] ?? null,
    };
    const tabs = sheetTabs.slice(0, 4);
    const { actions } = renderStrip({
      active: 'b-1',
      tabs,
      owners,
      snapshots: [
        snapshot('b-0', { sourceSessionId: 's-b' }, { url: urls[0]! }),
        snapshot('b-1', { sourceSessionId: 's-a' }, { url: urls[1]! }),
        snapshot('b-2', { sourceSessionId: 's-a', control: 'controlled' }, { url: urls[2]! }),
        snapshot('b-3', { sourceSessionId: null }, { url: urls[3]! }),
      ],
    });
    const owner = await screen.findByTestId('browser-tab-owner');
    expect(owner).toHaveAccessibleName('Opened from Docs refresh');
    expect(screen.getAllByTestId('browser-tab-owner')).toHaveLength(1);
    expect(screen.getByTestId('browser-tab-controlled')).toHaveAccessibleName('An agent is using this tab');
    const strip = screen.getByTestId('sheet-strip-browser');
    expect(strip.querySelector('[data-tab-id="b-1"]')!.getAttribute('data-tip')).toContain('Opened from Checkout QA');

    fireEvent.click(screen.getByTestId('browser-tabs-filter'));
    expect(screen.getByTestId('browser-tabs-filter')).toHaveAttribute('aria-pressed', 'true');
    expect(within(strip).getAllByRole('tab').map(tab => tab.getAttribute('data-tab-id'))).toEqual(['b-1', 'b-2']);
    expect(screen.getByTestId('browser-tabs-filter')).toHaveTextContent('2 hidden');
    fireEvent.click(screen.getByTestId('browser-tabs-filter'));
    expect(within(strip).getAllByRole('tab')).toHaveLength(4);
    expect(actions.activateTab).not.toHaveBeenCalled();
  });

  it('shows no owner chrome when every tab shares one owner', async () => {
    renderStrip({
      owners: { activeSessionId: 's-a', label: () => 'Checkout QA' },
      snapshots: sheetTabs.map((tab, index) => snapshot(tab.id, { sourceSessionId: 's-a' }, { url: urls[index]! })),
    });
    await waitFor(() => expect(screen.getByTestId('sheet-strip-browser').querySelectorAll('.browser-tab-ico')).toHaveLength(6));
    expect(screen.queryByTestId('browser-tab-owner')).toBeNull();
    expect(screen.queryByTestId('browser-tabs-filter')).toBeNull();
  });
});
