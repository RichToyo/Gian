// v0.8.6: agents at work in the Browser, on top of `&nativebrowser=1`
// (native-browser-seed.ts), whose bridge gets more tabs and a registry that
// speaks up as the desktop's does: at each action, and when the 12 s are over.
//
//   `&browseragents=one`    Inbox works in one tab
//   `&browseragents=two`    Inbox in two tabs, its Worker "Fix flaky checkout test" in one
//   `&browseragents=idle`   the same tabs, nobody at work
//   `&browseragents=old`    the same from a desktop before v0.8.6: locked for one
//                           command, without `agentActivity`
//   `&right=none|terminal|preview`   what Panel 2 shows instead of the Browser
//   `&loading=<tab id>`, `&failed=<tab id>`   that page loads, or didn't load
//
// `window.__browserAgents.stop()` lets the agents rest: 12 s later nobody works.
// Use it with `&bots6=full`, where both sessions are running.
import type { GianBrowserApi, GianBrowserTabSnapshot, GianBrowserTabsSnapshot } from '@gian/shared';

const TTL = 12_000;
const INBOX = 'inbox-session';
const CHECKOUT = 'w-checkout';

const icon = (body: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body}</svg>`)}`;
interface Page { id: string; url: string; title: string; opened: string | null; favicon?: string; lifecycle?: 'loading' | 'error' }
const PAGES: Page[] = [
  { id: 'b-docs', url: 'https://docs.example.test/guides/getting-started', title: 'Getting started', opened: null,
    favicon: icon('<rect width="16" height="16" rx="4" fill="#2f6fd6"/><path d="M4 4h5l3 3v5H4z" fill="#fff"/><path d="M9 4v3h3" fill="#bcd3f5"/>') },
  { id: 'b-issues', url: 'https://tracker.example.test/issues', title: 'Open issues', opened: INBOX,
    favicon: icon('<rect width="16" height="16" rx="4" fill="#3a9b6f"/><circle cx="8" cy="8" r="3.2" fill="none" stroke="#fff" stroke-width="1.8"/>') },
  { id: 'b-shop', url: 'https://shop.example.test/cart', title: 'Your cart', opened: CHECKOUT },
  { id: 'b-status', url: 'https://status.example.test/', title: 'System status', opened: INBOX },
];

export function setUpBrowserAgentsSeed(params: URLSearchParams): void {
  const scene = params.get('browseragents');
  const host = window as unknown as { gianDesktop?: { browser?: GianBrowserApi } };
  if (!scene || !host.gianDesktop?.browser) return;
  const works = new Map<string, string>(scene === 'one' ? [['b-issues', INBOX]] : scene === 'two' ? [['b-issues', INBOX], ['b-shop', CHECKOUT], ['b-status', INBOX]] : []);
  const at = new Map<string, number>();
  const pages = PAGES.map(page => ({ ...page, ...(params.get('loading') === page.id ? { lifecycle: 'loading' as const } : params.get('failed') === page.id ? { lifecycle: 'error' as const } : {}) }));
  const listeners = new Set<(snapshot: GianBrowserTabsSnapshot) => void>();
  let revision = 1;
  const registry = (): GianBrowserTabsSnapshot => ({
    revision,
    tabs: pages.map(page => {
      const updatedAt = at.get(page.id);
      const session = works.get(page.id);
      return {
        id: page.id, profileId: 'default', sourceSessionId: page.opened, pageGeneration: 1, lifecycle: page.lifecycle ?? 'ready', requestedVisible: false, presented: false,
        control: scene === 'old' && page.id === 'b-issues' ? 'controlled' : 'idle',
        ...(scene !== 'old' && { agentActivity: updatedAt === undefined || !session ? null
          : { active: true, actorId: `internal-session:${session}`, sessionId: session, lastAction: 'browser.click', updatedAt, expiresAt: updatedAt + TTL } }),
        state: { url: page.url, title: page.title, loading: page.lifecycle === 'loading', canGoBack: false, canGoForward: false, canOpenExternal: true, inspecting: false, zoomFactor: 1,
          ...(page.favicon && { faviconUrl: page.favicon }), ...(page.lifecycle === 'error' && { error: 'ERR_CONNECTION_REFUSED', recoverable: true }) },
      } as GianBrowserTabSnapshot;
    }),
  });
  const tell = () => { revision += 1; for (const listener of listeners) listener(registry()); };
  const act = (id: string) => { at.set(id, Date.now()); tell(); };
  // One after the other, as agents do: the tab used last is the last one.
  [...works.keys()].forEach(act);
  const working = setInterval(() => { for (const id of works.keys()) act(id); }, 3000);
  const stateOf = async (id: string) => registry().tabs.find(tab => tab.id === id)?.state ?? registry().tabs[0]!.state;
  Object.assign(host.gianDesktop.browser, {
    listTabs: async () => registry(),
    subscribeTabs: (listener: (snapshot: GianBrowserTabsSnapshot) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getState: stateOf, recover: stateOf, reload: stateOf,
    closeTab: async (id: string) => { pages.splice(pages.findIndex(page => page.id === id), 1); works.delete(id); tell(); return true; },
  });
  (window as unknown as { __browserAgents: unknown }).__browserAgents = {
    stop: () => { clearInterval(working); setTimeout(() => { at.clear(); tell(); }, TTL); },
  };
  const right = params.get('right');
  if (!right) return;
  const layout = JSON.parse(localStorage.getItem('gian.ide.layout.v1') ?? '{}') as { right?: object };
  localStorage.setItem('gian.ide.layout.v1', JSON.stringify({ ...layout, right: { ...layout.right, view: right === 'none' ? null : right } }));
}
