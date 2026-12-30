import {
  loadProxyItem,
  loadProxyList,
  parseProxyStatusEvent,
  rollbackCatalogProxy,
  runProxyInstall,
  syncProxyCatalog,
  uninstallIntegration,
  type IntegrationUninstallReceipt,
  type ProxyInstallResult,
  type ProxyItem,
  type ProxyListResponse,
  type ProxyProgressFrame,
  type ProxyStatusEvent,
} from '../api.js';
import type { GianWs, WsState } from '../ws.js';

/**
 * Proxies on demand (v0.8.2 WS-4a): the one seam between the Agents page and
 * the download-mode Proxy routes (`/api/proxies*`, NDJSON install and update
 * progress, the `proxy:status` socket event).
 *
 * The Host adapter calls api.ts. Until `feat/0.8.2-proxy-download-mode` is on
 * the base, the harness and the tests swap in the fixture adapter
 * (`harness/fixtures/proxy-fixtures.ts`) with `configureProxiesApi`. Reads go through the page;
 * every mutation goes through the `proxy.*` operations
 * (operations/agents.ts), which call this adapter.
 */
export interface ProxiesApi {
  /** `GET /api/proxies`. */
  list(): Promise<ProxyListResponse>;
  /** `GET /api/proxies/{id}`; null when the Host does not know it. */
  item(pluginId: string): Promise<ProxyItem | null>;
  /** `POST /api/proxies/sync`. */
  sync(): Promise<void>;
  /** `POST /api/proxies/{id}/install|update` with NDJSON progress. */
  install(pluginId: string, mode: 'install' | 'update', onProgress?: (frame: ProxyProgressFrame) => void): Promise<ProxyInstallResult>;
  /** `POST /api/proxies/{id}/rollback`; rejects with code ROLLBACK_UNAVAILABLE (409). */
  rollback(pluginId: string): Promise<{ version: string | null }>;
  /** `DELETE /api/proxies/{id}` (or its `POST …/uninstall` alias). */
  uninstall(pluginId: string): Promise<IntegrationUninstallReceipt>;
  /** `proxy:status` events; returns the unsubscribe. */
  subscribe(listener: (event: ProxyStatusEvent) => void): () => void;
  /** Whether events can arrive now (the socket is open). */
  live(): boolean;
}

export function createHostProxiesApi(ws?: GianWs | null): ProxiesApi {
  let socketState: WsState = 'closed';
  ws?.onState(state => { socketState = state; });
  return {
    list: () => loadProxyList(),
    item: pluginId => loadProxyItem(pluginId),
    sync: async () => { await syncProxyCatalog(); },
    install: (pluginId, mode, onProgress) => runProxyInstall(pluginId, mode, onProgress),
    rollback: async pluginId => {
      const receipt = await rollbackCatalogProxy(pluginId);
      return { version: typeof receipt?.pluginVersion === 'string' ? receipt.pluginVersion : null };
    },
    uninstall: pluginId => uninstallIntegration(pluginId),
    subscribe: listener => {
      if (!ws) return () => undefined;
      return ws.onMessage(message => {
        const event = parseProxyStatusEvent(message);
        if (event) listener(event);
      });
    },
    live: () => socketState === 'open',
  };
}

let configured: ProxiesApi | null = null;
let hostApi: { ws: GianWs | null; api: ProxiesApi } | null = null;

/** Harness and tests: use this adapter instead of the Host (null resets, also
 *  what was read from the Host before). */
export function configureProxiesApi(api: ProxiesApi | null): void {
  configured = api;
  if (!api) hostApi = null;
}

/** The adapter in use: the configured fixture, else the Host one for `ws`. */
export function proxiesApi(ws?: GianWs | null): ProxiesApi {
  if (configured) return configured;
  const socket = ws ?? hostApi?.ws ?? null;
  if (!hostApi || hostApi.ws !== socket) hostApi = { ws: socket, api: createHostProxiesApi(socket) };
  return hostApi.api;
}
