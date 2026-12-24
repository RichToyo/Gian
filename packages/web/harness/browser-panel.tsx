/**
 * Browser panel harness (0.8.4 WS-C): the real Sheet strip and BrowserPanel
 * on a seeded fake `window.gianDesktop.browser`, so no Host and no Electron.
 *
 *   ?scene=<seed>        idle | loading | error | crashed | many | owner |
 *                        insecure | local | status
 *                        (`editing` and `menu` are idle plus a shooter step)
 *   &theme=warm|dark     the mode; &skin=<id> picks a catalog skin of it
 *
 * The native page view does not exist in a browser, so the stage shows a
 * labelled placeholder where the page would paint. The chrome is real.
 */
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { GianIconProvider } from '@gian/chat-ui';
import {
  DEFAULT_DARK_SKIN,
  DEFAULT_LIGHT_SKIN,
  getSkinEntry,
  isSkinId,
  type GianBrowserApi,
  type GianBrowserLifecycle,
  type GianBrowserState,
  type GianBrowserTabSnapshot,
} from '@gian/shared';
import '../src/styles/index.css';
import { applyAppearance } from '../src/theme.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { BrowserPanel } from '../src/components/BrowserPanel.js';
import { Sheet } from '../src/components/Sheet.js';
import type { SheetTab } from '../src/components/sheet-model.js';
import { createOperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import { OperationDispatcherProvider, OperationStoreProvider } from '../src/operations/use-operations.js';
import '../src/operations/browser.js';

const params = new URLSearchParams(location.search);
const scene = params.get('scene') ?? 'idle';
const dark = params.get('theme') === 'dark';
const requestedSkin = params.get('skin');
const skinId = isSkinId(requestedSkin) && (getSkinEntry(requestedSkin).mode === 'dark') === dark
  ? requestedSkin
  : dark ? DEFAULT_DARK_SKIN : DEFAULT_LIGHT_SKIN;
applyAppearance(document.body, dark
  ? { appearance_mode: 'dark', skin_dark: skinId as never }
  : { appearance_mode: 'light', skin_light: skinId as never }, dark);

interface SeedTab {
  id: string;
  url: string;
  title: string;
  loading?: boolean;
  lifecycle?: GianBrowserLifecycle;
  error?: string;
  owner?: string | null;
  controlled?: boolean;
}

/** Plain inline page icons (original shapes), as a page would report them
 *  through page-favicon-updated. Tabs without one show the letter mark; the
 *  wiki icon points at an unreachable host to show the fallback. */
function svgIcon(body: string): string {
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body}</svg>`)}`;
}
const FAVICONS: Record<string, string> = {
  'b-docs': svgIcon('<rect width="16" height="16" rx="4" fill="#2f6fd6"/><path d="M4 4h5l3 3v5H4z" fill="#fff"/><path d="M9 4v3h3" fill="#bcd3f5"/>'),
  'b-shop': svgIcon('<circle cx="8" cy="8" r="8" fill="#e07a2e"/><path d="M4 6h8l-1 5H5z" fill="#fff"/>'),
  'b-issues': svgIcon('<rect width="16" height="16" rx="4" fill="#3a9b6f"/><circle cx="8" cy="8" r="3.2" fill="none" stroke="#fff" stroke-width="1.8"/>'),
  'b-api': svgIcon('<rect width="16" height="16" rx="4" fill="#1f2937"/><path d="M6 5 3.5 8 6 11M10 5l2.5 3-2.5 3" fill="none" stroke="#7dd3fc" stroke-width="1.6" stroke-linecap="round"/>'),
  'b-status': svgIcon('<circle cx="8" cy="8" r="8" fill="#16a34a"/><path d="m4.5 8.2 2.2 2.2 4.8-4.8" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>'),
  'b-design': svgIcon('<rect width="16" height="16" rx="4" fill="#fff"/><circle cx="6" cy="6" r="3" fill="#ef4444"/><circle cx="10" cy="6" r="3" fill="#3b82f6" opacity=".85"/><circle cx="8" cy="10" r="3" fill="#eab308" opacity=".85"/>'),
  'b-forum': svgIcon('<rect width="16" height="16" rx="4" fill="#7c3aed"/><path d="M4 5h8v5H8l-2.5 2V10H4z" fill="#fff"/>'),
  'b-wiki': 'https://wiki.example.test/favicon.ico',
};

const BASE: SeedTab[] = [
  { id: 'b-docs', url: 'https://docs.example.test/guides/getting-started?tab=web#install', title: 'Getting started · Example Docs' },
  { id: 'b-shop', url: 'https://shop.example.test/cart', title: 'Your cart' },
  { id: 'b-legacy', url: 'http://legacy.example.test/status', title: 'Legacy status page' },
];

const MANY: SeedTab[] = [
  ...BASE,
  { id: 'b-preview', url: 'gian-browser://site-4f2a/dist/index.html', title: 'acme-web preview' },
  { id: 'b-issues', url: 'https://tracker.example.test/issues/4182', title: 'Checkout button misaligned on narrow screens' },
  { id: 'b-api', url: 'https://api.example.test/reference/orders', title: 'Orders API reference' },
  { id: 'b-status', url: 'https://status.example.test/', title: 'System status' },
  { id: 'b-blog', url: 'https://www.blog.example.test/2026/release-notes', title: 'Release notes for December' },
  { id: 'b-design', url: 'https://design.example.test/tokens/colour', title: 'Colour tokens' },
  { id: 'b-search', url: 'https://search.example.test/?q=oklch+contrast', title: 'oklch contrast - Search' },
  { id: 'b-forum', url: 'https://forum.example.test/t/tab-overflow/91', title: 'Tab overflow patterns' },
  { id: 'b-maps', url: 'https://maps.example.test/place/harbor', title: 'Harbor office' },
  { id: 'b-video', url: 'https://video.example.test/watch/intro', title: 'Intro walkthrough' },
  { id: 'b-wiki', url: 'https://wiki.example.test/Browser', title: 'Browser - Wiki' },
];

function seed(): { tabs: SeedTab[]; active: string; owners?: { active: string; names: Record<string, string> } } {
  switch (scene) {
    case 'loading':
      return { tabs: BASE.map(tab => tab.id === 'b-shop' ? { ...tab, loading: true, lifecycle: 'loading', title: tab.title } : tab), active: 'b-shop' };
    case 'error':
      return {
        tabs: [...BASE, { id: 'b-down', url: 'https://status.example.test/incidents', title: 'status.example.test', lifecycle: 'error', error: 'ERR_NAME_NOT_RESOLVED' }],
        active: 'b-down',
      };
    case 'crashed':
      return {
        tabs: [...BASE, { id: 'b-down', url: 'https://maps.example.test/place/harbor', title: 'Harbor office', lifecycle: 'crashed', error: 'Browser renderer stopped: crashed' }],
        active: 'b-down',
      };
    case 'insecure':
      return { tabs: BASE, active: 'b-legacy' };
    case 'local':
      return { tabs: [...BASE, MANY[3]!], active: 'b-preview' };
    case 'status':
      return { tabs: BASE.map(tab => tab.id === 'b-shop' ? { ...tab, error: 'Browser page is not responding' } : tab), active: 'b-shop' };
    case 'many':
      return { tabs: MANY.map(tab => tab.id === 'b-api' ? { ...tab, loading: true } : tab), active: 'b-blog' };
    case 'owner':
      return {
        tabs: [
          { ...BASE[0]!, owner: 's-docs' },
          { ...BASE[1]!, owner: 's-checkout', controlled: true },
          { id: 'b-issues', url: 'https://tracker.example.test/issues/4182', title: 'Checkout button misaligned', owner: 's-checkout' },
          { id: 'b-api', url: 'https://api.example.test/reference/orders', title: 'Orders API reference', owner: 's-checkout' },
          { ...BASE[2]!, owner: null },
        ],
        active: 'b-issues',
        owners: { active: 's-checkout', names: { 's-docs': 'Docs refresh', 's-checkout': 'Checkout QA' } },
      };
    default:
      return { tabs: BASE, active: 'b-docs' };
  }
}

const seeded = seed();

function stateOf(tab: SeedTab): GianBrowserState {
  return {
    url: tab.url,
    title: tab.title,
    loading: !!tab.loading,
    canGoBack: tab.id !== 'b-legacy',
    canGoForward: false,
    canOpenExternal: true,
    inspecting: false,
    zoomFactor: 1,
    ...(tab.error ? { error: tab.error, recoverable: true } : {}),
    ...(FAVICONS[tab.id] ? { faviconUrl: FAVICONS[tab.id] } : {}),
  };
}

function snapshotOf(tab: SeedTab): GianBrowserTabSnapshot {
  return {
    id: tab.id,
    profileId: 'default',
    sourceSessionId: tab.owner ?? null,
    pageGeneration: 1,
    lifecycle: tab.lifecycle ?? (tab.loading ? 'loading' : 'ready'),
    requestedVisible: tab.id === seeded.active,
    presented: tab.id === seeded.active,
    control: tab.controlled ? 'controlled' : 'idle',
    state: stateOf(tab),
  };
}

const byId = new Map(seeded.tabs.map(tab => [tab.id, tab]));
const noop = () => () => {};
const state = (tabId: string) => Promise.resolve(stateOf(byId.get(tabId) ?? seeded.tabs[0]!));
const browser: GianBrowserApi = {
  createTab: async () => null,
  listTabs: async () => ({ revision: 1, tabs: seeded.tabs.map(snapshotOf) }),
  configure: async () => true,
  getState: state,
  navigate: state,
  openProject: state,
  goBack: state,
  goForward: state,
  reload: state,
  recover: state,
  stop: state,
  setLayout: async () => true,
  captureFrame: async () => null,
  capturePageSnapshot: async () => null,
  capturePageScreenshot: async () => null,
  setBackground: async () => true,
  setZoom: state,
  openExternal: async () => true,
  closeTab: async () => true,
  clearData: async () => true,
  setInspectMode: state,
  findInPage: () => {},
  stopFindInPage: async () => true,
  openDevTools: async () => true,
  listDownloads: async () => ({ revision: 0, downloads: [] }),
  cancelDownload: async () => true,
  revealDownload: async () => true,
  listPermissionRequests: async () => ({ revision: 0, requests: [] }),
  respondPermission: async () => true,
  listExtensions: async () => ({ revision: 0, extensions: [] }),
  installExtension: async () => null,
  setExtensionEnabled: async () => true,
  removeExtension: async () => true,
  subscribeTabs: noop,
  subscribePresentationRequested: noop,
  subscribe: noop,
  subscribeFind: noop,
  subscribeFindRequested: noop,
  subscribeAddressRequested: noop,
  subscribeDownloads: noop,
  subscribePermissions: noop,
  subscribeExtensions: noop,
  subscribeElement: noop,
};
(window as unknown as { gianDesktop: { browser: GianBrowserApi } }).gianDesktop = { browser };

// Stand-in for the native page view (harness only).
const style = document.createElement('style');
style.textContent = `
  html, body, #root { height: 100%; margin: 0; }
  #root { display: flex; background: var(--bg-frame, var(--bg)); }
  .harness-panel { flex: 1; display: flex; flex-direction: column; min-width: 0; margin: 8px; border-radius: 12px; overflow: hidden; background: var(--surface); box-shadow: 0 0 0 1px var(--hairline); }
  .harness-panel .sheet { flex: 1; width: auto; margin: 0; display: flex; flex-direction: column; min-height: 0; }
  .harness-panel .sheet-group, .harness-panel .sheet-content, .harness-panel .sheet-tab-slot { flex: 1; display: flex; flex-direction: column; min-height: 0; }
  .browser-viewport { position: relative; background:
      linear-gradient(var(--surface-2), var(--surface-2)) 32px 36px / 44% 18px no-repeat,
      linear-gradient(var(--surface-2), var(--surface-2)) 32px 72px / 70% 10px no-repeat,
      linear-gradient(var(--surface-2), var(--surface-2)) 32px 92px / 64% 10px no-repeat,
      linear-gradient(var(--surface-2), var(--surface-2)) 32px 112px / 58% 10px no-repeat,
      linear-gradient(var(--surface-2), var(--surface-2)) 32px 150px / calc(100% - 64px) 140px no-repeat,
      var(--surface); }
  .browser-viewport::after { content: 'Web page (native view, not drawn in the harness)'; position: absolute; left: 32px; bottom: 20px;
      color: var(--text-3); font: 500 11px/1 var(--font-sans); }
`;
document.head.append(style);

const sheetTabs: SheetTab[] = seeded.tabs.map(tab => ({
  id: tab.id, group: 'browser', name: tab.title, kind: 'browser', icoKind: 'browser', ico: '',
}));

function HarnessApp() {
  const [active, setActive] = useState(seeded.active);
  const [store] = useState(() => createOperationStore());
  const [dispatcher] = useState(() => createOperationDispatcher({ store }));
  useEffect(() => { document.body.dataset.harnessReady = '1'; }, []);
  const owners = seeded.owners;
  return (
    <LocaleProvider locale="en">
      <OperationStoreProvider store={store}>
        <OperationDispatcherProvider dispatcher={dispatcher}>
          <ContextMenuProvider>
            <div className="harness-panel" data-testid="harness-panel">
              <Sheet
                tabs={sheetTabs}
                activeByGroup={{ browser: active }}
                activeGroup="browser"
                actions={{
                  activateTab: setActive,
                  closeTab: () => {},
                  pinTab: () => {},
                  setTabViewMode: () => {},
                  setTabName: () => {},
                  reorderTab: () => {},
                }}
                onAddTab={() => {}}
                {...(owners ? {
                  browserOwners: { activeSessionId: owners.active, label: (id: string) => owners.names[id] ?? null },
                } : {})}
                renderTab={tab => (
                  <BrowserPanel tabId={tab.id} visible={tab.id === active} contextTargetSessionId="s-checkout" />
                )}
              />
            </div>
          </ContextMenuProvider>
        </OperationDispatcherProvider>
      </OperationStoreProvider>
    </LocaleProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <GianIconProvider>
      <HarnessApp />
    </GianIconProvider>
  </StrictMode>,
);
