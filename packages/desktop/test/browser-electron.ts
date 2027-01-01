/** Electron as the Browser's controller sees it, in this process: windows, the pages in them, and one session. */
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import type { BrowserWindow } from 'electron';
import type { GianBrowserBounds, GianBrowserDownloadsSnapshot, GianBrowserPermissionsSnapshot } from '@gian/shared';

/** Whatever it is asked for, it does nothing. */
const quiet = (own: object) => new Proxy(own, { get: (target, key) => (key in target ? Reflect.get(target, key) : () => undefined) });
const menus: unknown[] = [];
export const Menu = { buildFromTemplate: () => ({ popup: ({ window }: { window: unknown }) => { menus.push(window); } }) };
export const clipboard = {}, net = {}, protocol = {};
export const screen = { getDisplayMatching: ({ x }: { x: number }) => ({ scaleFactor: x < 3000 ? 2 : 1 }) };

type Ask = (contents: unknown, permission: string, answer: (granted: boolean) => void, details: object) => void;
let ask: Ask = () => {};
const browserSession = new EventEmitter();
export const session = {
  fromPartition: () => quiet(Object.assign(browserSession, {
    protocol: quiet({ isProtocolHandled: () => false }), webRequest: quiet({}), extensions: quiet({}),
    setPermissionRequestHandler: (handler: Ask | null) => { ask = handler ?? (() => {}); },
  })),
};

const views: WebContentsView[] = [];
export class WebContentsView {
  bounds: GianBrowserBounds | null = null;
  shown = false;
  zooms: number[] = [];
  asked: string[] = [];
  url = '';
  closed = false;
  webContents = quiet(Object.assign(new EventEmitter(), {
    getURL: () => this.url, getTitle: () => 'Example', isDestroyed: () => this.closed, isLoading: () => false,
    debugger: quiet(new EventEmitter()), navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    setZoomFactor: (factor: number) => { this.zooms.push(factor); },
    loadURL: async (url: string) => { this.asked.push(url); this.url = url; },
    close: () => { this.closed = true; },
  })) as unknown as Electron.WebContents;
  constructor() { views.push(this); }
  setBounds(bounds: GianBrowserBounds) { this.bounds = bounds; }
  setVisible(shown: boolean) { this.shown = shown; }
  setBackgroundColor() {}
}

/** A window of 1440 by 860 units, and the app in it at a zoom. As in Electron, a
 *  page that is added to it leaves the one it was in, and belongs to the last. */
const windows: TestWindow[] = [];
export class TestWindow extends EventEmitter {
  pages: WebContentsView[] = [];
  /** Those it was the last to have. */
  own = new Set<WebContentsView>();
  gone = false;
  shown = true;
  constructor(public zoom = 1, public x = 0) { super(); windows.push(this); }
  isDestroyed() { return this.gone; }
  isVisible() { return this.shown; }
  isMinimized() { return false; }
  getBounds() { return { x: this.x, y: 40, width: 1440, height: 860 }; }
  getContentBounds() { return this.getBounds(); }
  webContents = { getZoomFactor: () => this.zoom };
  contentView = {
    addChildView: (view: WebContentsView) => {
      for (const window of windows) { window.pages = window.pages.filter(page => page !== view); window.own.delete(view); }
      this.pages.push(view);
      this.own.add(view);
    },
    removeChildView: (view: WebContentsView) => { this.pages = this.pages.filter(page => page !== view); },
  };
  /** It closes: what is in it and nobody took out stays alive. */
  close() { this.gone = true; this.emit('closed'); }
}
export const asWindow = (window: TestWindow) => window as unknown as BrowserWindow;

/** The controller of src/, with this module for its Electron. */
export async function loadBrowserController() {
  const hooks = registerHooks({
    resolve: (specifier, context, next) => (specifier === 'electron' && context.parentURL?.endsWith('/browser-controller.ts')
      ? { url: import.meta.url, shortCircuit: true } : next(specifier, context)),
  });
  try {
    return (await import('../src/browser-controller.js')).BrowserController;
  } finally {
    hooks.deregister();
  }
}

/** A Browser in this window, or without any, and what it told. */
export function startBrowser(Controller: Awaited<ReturnType<typeof loadBrowserController>>, window: TestWindow | null) {
  views.length = 0;
  menus.length = 0;
  browserSession.removeAllListeners();
  const told = { questions: [] as GianBrowserPermissionsSnapshot['requests'], downloads: [] as GianBrowserDownloadsSnapshot['downloads'] };
  const nothing = () => {};
  const controller = new Controller({
    window: window && asWindow(window), hostUrl: 'http://127.0.0.1:1', desktopToken: null,
    stateStore: { load: () => ({ preferences: { home_page: '', restore_last_page: false }, permissions: [], tabs: [] }), save: nothing } as never,
    extensionStore: { load: () => ({ version: 1, extensions: [] }), save: nothing } as never,
    pickExtensionDirectory: async () => null, prepareDownload: nothing, revealPath: nothing, openExternalUrl: async () => {},
    onTabsChanged: nothing, onState: nothing, onFind: nothing, onFindRequested: nothing, onAddressRequested: nothing, onTabCycleRequested: nothing,
    onDownloadsChanged: ({ downloads }) => { told.downloads = downloads; }, onPermissionsChanged: ({ requests }) => { told.questions = requests; },
    onExtensionsChanged: nothing, onPresentationRequested: nothing, onElement: nothing,
  });
  return {
    controller, told, menus, views,
    /** A page asks for something. */
    ask: (contents: unknown, permission: string, answer: (granted: boolean) => void, details: object) => ask(contents, permission, answer, details),
  };
}
