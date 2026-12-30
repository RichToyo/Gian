// v0.8.4 UI polish: the split view with a stand-in for the native Browser.
//
// In the desktop app the Browser page is a native view above the web page:
// nothing the page draws can cover it. A plain browser has no such view, so
// `&nativebrowser=1` plays the desktop bridge and draws an opaque box at the
// rectangle the panel asks for, above every page layer. The box follows
// `setLayout(tabId, bounds, visible)` and nothing else, so a layer that does
// not make the panel hide the native view is cut off here as in the app.
//
//   `&nativebrowser=1`   Panel 2 opens on the Browser (one tab)
//   `&rightw=<px>`       Panel 2's width (300 to 1200)
//   `&sidebarw=<px>`, `&sideclosed=1`   the sidebar's width; collapsed
//
// `window.__nativeBrowser` has the `setLayout` calls, the number of frames
// captured, and `screenshotError(code)`, which sends the error the composer's
// screenshot button gets from the desktop app.
//
// Also here, for the conversation head (#Build):
//   `&members=<n>`       a member count, you included
//   `&longtitle=1`       a long channel title
import type { GianBrowserApi, GianBrowserState, GianBrowserTabSnapshot, GianScreenshotApi } from '@gian/shared';

interface NativeCall { visible: boolean; x: number; y: number; width: number; height: number }
export interface NativeBrowserProbe {
  calls: NativeCall[];
  captures: number;
  screenshotError: (code: string) => void;
}

const TAB = 'b-docs';
const LONG_TITLE = 'Release coordination for the desktop, web and mobile apps';

/** The page the stand-in shows, and the frozen frame of it. */
function drawPage(width: number, height: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const draw = canvas.getContext('2d')!;
  draw.fillStyle = '#ffffff';
  draw.fillRect(0, 0, width, height);
  draw.fillStyle = '#dfe5ee';
  draw.fillRect(0, 0, width, 56);
  draw.fillStyle = '#1f2937';
  draw.font = '600 22px system-ui';
  draw.fillText('Example documentation', 28, 104);
  draw.fillStyle = '#6b7280';
  draw.font = '13px system-ui';
  draw.fillText('Stand-in for the native browser view (harness only)', 28, 130);
  draw.fillStyle = '#e8ecf2';
  for (let y = 160; y < height - 24; y += 26) draw.fillRect(28, y, Math.max(0, (width - 56) * (y % 78 === 4 ? 0.62 : 0.94)), 12);
  return canvas.toDataURL();
}

/** Installs the bridge and the stored layout. Returns whether it applied. */
export function setUpNativeBrowserSeed(params: URLSearchParams): boolean {
  if (params.get('nativebrowser') !== '1') return false;
  const view = document.createElement('div');
  view.id = 'native-browser-stand-in';
  view.style.cssText = 'position:fixed;z-index:2147483647;display:none;background-size:100% 100%;pointer-events:none';
  // Beside body, not in it: the page cannot see or style a native view.
  document.documentElement.append(view);

  const errorListeners = new Set<(code: never) => void>();
  const probe: NativeBrowserProbe = {
    calls: [], captures: 0,
    screenshotError: code => { for (const listener of errorListeners) listener(code as never); },
  };
  (window as unknown as { __nativeBrowser: NativeBrowserProbe }).__nativeBrowser = probe;

  const state: GianBrowserState = { url: 'https://docs.example.test/', title: 'Example documentation', loading: false, canGoBack: false, canGoForward: false,
    canOpenExternal: true, inspecting: false, zoomFactor: 1 };
  const snapshot = { id: TAB, profileId: 'default', sourceSessionId: null, pageGeneration: 1, lifecycle: 'ready', requestedVisible: true,
    presented: true, control: 'idle', state } as GianBrowserTabSnapshot;
  const page = () => Promise.resolve(state);
  const yes = async () => true;
  const none = async () => null;
  const off = () => () => {};
  const browser: GianBrowserApi = {
    createTab: none, listTabs: async () => ({ revision: 1, tabs: [snapshot] }), configure: yes,
    getState: page, navigate: page, openProject: page, goBack: page, goForward: page, reload: page, recover: page, stop: page,
    setLayout: async (_tabId, bounds, visible) => {
      probe.calls.push({ ...bounds, visible });
      Object.assign(view.style, { display: visible && bounds.width > 0 ? 'block' : 'none',
        left: `${bounds.x}px`, top: `${bounds.y}px`, width: `${bounds.width}px`, height: `${bounds.height}px` });
      if (visible && bounds.width > 0) view.style.backgroundImage = `url(${drawPage(bounds.width, bounds.height)})`;
      return bounds;
    },
    captureFrame: async () => {
      probe.captures += 1;
      const last = probe.calls[probe.calls.length - 1];
      return last ? drawPage(last.width, last.height) : null;
    },
    capturePageSnapshot: none, capturePageScreenshot: none, setBackground: yes, setZoom: page, openExternal: yes, closeTab: yes, clearData: yes,
    setInspectMode: page, findInPage: () => {}, stopFindInPage: yes, openDevTools: yes,
    listDownloads: async () => ({ revision: 0, downloads: [] }), cancelDownload: yes, revealDownload: yes,
    listPermissionRequests: async () => ({ revision: 0, requests: [] }), respondPermission: yes,
    listExtensions: async () => ({ revision: 0, extensions: [] }), installExtension: none, setExtensionEnabled: yes, removeExtension: yes,
    subscribeTabs: off, subscribePresentationRequested: off, subscribe: off, subscribeFind: off, subscribeFindRequested: off,
    subscribeAddressRequested: off, subscribeDownloads: off, subscribePermissions: off, subscribeExtensions: off, subscribeElement: off,
  };
  const screenshot = {
    setTarget: yes, start: async () => { probe.screenshotError('permission-denied'); return { ok: false, error: 'permission-denied' }; },
    getState: async () => ({ available: true, busy: false }), getPreferences: async () => ({}), setPreferences: async (value: unknown) => value,
    onCaptured: off, onError: (listener: (code: never) => void) => { errorListeners.add(listener); return () => { errorListeners.delete(listener); }; },
  } as unknown as GianScreenshotApi;
  const host = window as unknown as { gianDesktop?: object };
  host.gianDesktop = { ...host.gianDesktop, browser, screenshot };

  localStorage.setItem('gian.ide.layout.v1', JSON.stringify({
    sidebar: { width: Number(params.get('sidebarw') ?? 280), collapsed: params.get('sideclosed') === '1' },
    right: { view: 'browser', width: Number(params.get('rightw') ?? 560) },
  }));
  return true;
}

/** `&members=` and `&longtitle=1` on the channel list. */
export function headSeed(params: URLSearchParams, url: string, body: unknown): unknown {
  const count = Number(params.get('members') ?? 0);
  const long = params.get('longtitle') === '1';
  if (url !== '/api/pa/channels' || (!count && !long)) return body;
  const page = body as { items: Array<{ channelId: string; title: string; members: unknown[] }> };
  return { ...page, items: page.items.map(entry => (entry.channelId !== 'build' ? entry : {
    ...entry,
    title: long ? LONG_TITLE : entry.title,
    members: !count ? entry.members : count <= entry.members.length ? entry.members.slice(0, count)
      : [...entry.members, ...Array.from({ length: count - entry.members.length }, (_, i) => ({ kind: 'bot', id: `extra-${i + 1}`, name: `Helper ${i + 1}` }))],
  })) };
}
