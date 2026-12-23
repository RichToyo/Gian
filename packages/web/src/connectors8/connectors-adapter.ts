import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Session } from '@gian/shared';
import { hostFetch } from '../api.js';
import { loadBotConnectors, type BotConnector, type BotView } from '../bots/bots-client.js';
import { useConnectorsRevision } from '../bots/connector-tokens.js';
import {
  runCheckConnectorHealth,
  runSetConnectorOptOut,
  runTestConnector,
} from '../operations/connectors.js';

/**
 * Connectors & MCP for the 0.8 UI (M7): one registry that serves many bots
 * (Q10). Inbound bindings are real (`GET /api/pa/bots/:id/connectors`). The
 * The Gian-level MCP registry and per-bot opt-outs are persisted by the Go Host;
 * mounts, health and Test go through `ConnectorsApi` and are gated on its
 * capabilities. See README.md.
 */

export type HealthState = 'alive' | 'unreachable' | 'checking' | 'disabled' | 'unchecked' | 'reserved';

export interface ConnectorHealth {
  state: HealthState;
  checkedAt: number | null;
  latencyMs?: number;
  /** Unreachable: the error, last alive and failed checks (diagnostics card). */
  error?: string;
  lastAliveAt?: number | null;
  failedChecks?: number;
}

export interface McpConfig {
  transport: 'stdio' | 'http';
  command?: string;
  url?: string;
  /** Env variable names only. Values are never stored by the UI. */
  envKeys: string[];
  tools: string[];
}

export type ConnectorIcon = 'builtin' | 'browser' | 'computer' | 'chat' | 'list' | 'pulse' | 'db' | 'webhook' | 'plug';

export interface InboundLink {
  botId: string;
  botName: string;
  bindingId: string;
  wake: boolean;
  description?: string;
  lastEventAt?: number | null;
}

export interface ConnectorEntry {
  id: string;
  name: string;
  description: string;
  group: 'builtin' | 'registered';
  caps: { inbound: boolean; mcp: boolean };
  icon: ConnectorIcon;
  /** Gian Built-in MCP: on for every agent, no opt-out. */
  emergencyStopped?: boolean;
  notInstalled?: boolean;
  alwaysOn?: boolean;
  /** Reserved built-in slots shown as Coming soon. */
  reserved?: boolean;
  enabled: boolean;
  health: ConnectorHealth;
  mcp?: McpConfig;
  toolCount?: number;
  inbound: InboundLink[];
  /**
   * Whether agents really get this MCP. Gian Built-in MCP is always mounted;
   * enabled registered MCPs are additive Host services on new proxy sessions.
   */
  mounted: boolean;
}

export const BUILTIN_ID = 'gian-builtin';
export const BROWSER_USE_ID = 'browser-use';

export interface BrowserUseStatus {
  enabled: boolean;
  driver: 'agent-browser' | 'legacy-cdp' | 'unavailable';
  driver_note?: string;
  tools: string[];
}

let browserUseStatus: BrowserUseStatus | null = null;
const browserUseListeners = new Set<() => void>();

function writeBrowserUseStatus(status: BrowserUseStatus): void {
  browserUseStatus = status;
  for (const listener of browserUseListeners) listener();
}

export function useBrowserUseStatus(): BrowserUseStatus | null {
  useEffect(() => {
    void hostRequest<BrowserUseStatus>('/api/browser-use/status').then(writeBrowserUseStatus).catch(() => {});
  }, []);
  return useSyncExternalStore(
    listener => { browserUseListeners.add(listener); return () => browserUseListeners.delete(listener); },
    () => browserUseStatus,
    () => browserUseStatus,
  );
}

export async function setBrowserUseEnabled(enabled: boolean): Promise<void> {
  await hostRequest('/api/browser-use/status', 'PUT', { enabled });
  const status = await hostRequest<BrowserUseStatus>('/api/browser-use/status');
  writeBrowserUseStatus(status);
}

const BROWSER_USE_TOOLS = [
  'browser.tabs', 'browser.open', 'browser.snapshot', 'browser.scroll', 'browser.batch', 'browser.diagnostics',
  'browser.click', 'browser.fill', 'browser.press', 'browser.wait', 'browser.evaluate', 'browser.screenshot',
  'browser.go_back', 'browser.reload', 'browser.close',
];

const BUILTIN_TOOLS = [
  'pa_progress', 'pa_ask', 'pa_send', 'schedule_create', 'schedule_list', 'schedule_update', 'memory_read', 'memory_write',
];

function builtinEntries(computer?: import('./computer-use-api.js').ComputerUseConnector | null): ConnectorEntry[] {
  return [
    {
      id: BUILTIN_ID, name: 'Gian Built-in MCP', description: '', group: 'builtin', caps: { inbound: false, mcp: true }, icon: 'builtin',
      alwaysOn: true, enabled: true, health: { state: 'alive', checkedAt: null },
      mcp: { transport: 'stdio', command: 'gian mcp', envKeys: [], tools: BUILTIN_TOOLS }, inbound: [], mounted: true,
    },
    {
      id: BROWSER_USE_ID, name: 'Browser Use',
      description: browserUseStatus?.driver_note ?? 'Built-in browser automation using agent-browser with a legacy CDP fallback.',
      group: 'builtin', caps: { inbound: false, mcp: true }, icon: 'browser',
      enabled: browserUseStatus?.enabled ?? true,
      health: browserUseStatus
        ? { state: !browserUseStatus.enabled ? 'disabled' : browserUseStatus.driver === 'unavailable' ? 'unreachable' : 'alive', checkedAt: Date.now() }
        : { state: 'unchecked', checkedAt: null },
      mcp: { transport: 'stdio', command: 'gian mcp', envKeys: [], tools: browserUseStatus?.tools ?? BROWSER_USE_TOOLS },
      inbound: [], mounted: browserUseStatus?.enabled ?? true,
    },
    {
      id: 'computer-use', name: 'Computer Use', description: 'Use Cua Driver to control desktop apps in private bot conversations.', group: 'builtin', caps: { inbound: false, mcp: true }, icon: 'computer',
      notInstalled: computer?.status?.installed === false,
      enabled: computer?.enabled ?? false, emergencyStopped: computer?.status?.emergency_stopped ?? false,
      health: { state: !computer ? 'unchecked' : computer.status?.emergency_stopped || !computer.enabled ? 'disabled' : 'alive', checkedAt: null },
      mcp: { transport: 'stdio', command: 'cua-driver mcp', envKeys: [], tools: computer?.status?.tools ?? [] },
      inbound: [], mounted: true,
    },
  ];
}

// ── Host-backed Gian-level MCP registry ──

export interface RegistryRecord {
  id: string;
  name: string;
  description?: string;
  icon?: ConnectorIcon;
  enabled: boolean;
  mcp: McpConfig;
  /** Last known health. The stub keeps whatever was recorded. */
  health?: ConnectorHealth;
}

const registryListeners = new Set<() => void>();
let registryCache: RegistryRecord[] = [];

interface HostConnector {
  id: string; name: string; description?: string; transport: 'stdio' | 'streamable-http' | 'sse';
  command?: string; args?: string[]; url?: string; env_keys?: string[]; enabled: boolean;
}

function fromHostConnector(record: HostConnector): RegistryRecord {
  return {
    id: record.id, name: record.name, description: record.description, enabled: record.enabled,
    mcp: {
      transport: record.transport === 'stdio' ? 'stdio' : 'http', command: record.command, url: record.url,
      envKeys: record.env_keys ?? [], tools: [],
    },
  };
}

function toHostConnector(record: RegistryRecord): Record<string, unknown> {
  return {
    id: record.id, name: record.name, description: record.description, enabled: record.enabled,
    transport: record.mcp.transport === 'stdio' ? 'stdio' : 'streamable-http',
    command: record.mcp.command ?? '', args: [], url: record.mcp.url ?? '', env_keys: record.mcp.envKeys.filter(Boolean),
  };
}

async function hostRequest<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await hostFetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(detail?.error ?? `${method} ${path} failed (HTTP ${response.status})`);
  }
  return await response.json() as T;
}

function writeRegistry(next: RegistryRecord[]): void {
  registryCache = next;
  for (const listener of registryListeners) listener();
}

async function refreshRegistry(): Promise<RegistryRecord[]> {
  const body = await hostRequest<{ connectors: HostConnector[] }>('/api/connectors');
  const previous = new Map(registryCache.map(record => [record.id, record]));
  const records = body.connectors.map(record => {
    const next = fromHostConnector(record);
    const current = previous.get(next.id);
    if (current) {
      next.icon = current.icon;
      next.health = current.health;
      next.mcp.tools = current.mcp.tools;
    }
    return next;
  });
  writeRegistry(records);
  return records;
}

function mutateRegistry(request: () => Promise<unknown>): void {
  void request().then(refreshRegistry).catch(() => refreshRegistry().catch(() => {}));
}

export function useMcpRegistry(): RegistryRecord[] {
  useEffect(() => { if (configured === null) void refreshRegistry().catch(() => {}); }, []);
  return useSyncExternalStore(
    listener => { registryListeners.add(listener); return () => registryListeners.delete(listener); },
    () => registryCache,
    () => registryCache,
  );
}

export function addMcpEntry(input: Omit<RegistryRecord, 'id' | 'enabled'>): RegistryRecord {
  const base = input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'mcp';
  const taken = new Set(registryCache.map(entry => entry.id));
  let id = base;
  for (let n = 2; taken.has(id) || id === BUILTIN_ID; n += 1) id = `${base}-${n}`;
  const record: RegistryRecord = { ...input, id, enabled: true, mcp: { ...input.mcp, envKeys: input.mcp.envKeys.filter(Boolean) } };
  writeRegistry([...registryCache, record]);
  mutateRegistry(() => hostRequest('/api/connectors', 'POST', toHostConnector(record)));
  return record;
}

export function updateMcpEntry(id: string, patch: Partial<Pick<RegistryRecord, 'name' | 'description' | 'mcp'>>): void {
  const current = registryCache.find(entry => entry.id === id);
  if (!current) return;
  const record = { ...current, ...patch, mcp: patch.mcp ?? current.mcp };
  writeRegistry(registryCache.map(entry => entry.id === id ? record : entry));
  mutateRegistry(() => hostRequest(`/api/connectors/${encodeURIComponent(id)}`, 'PATCH', toHostConnector(record)));
}

export function setMcpEnabled(id: string, enabled: boolean): void {
  const current = registryCache.find(entry => entry.id === id);
  if (!current) return;
  const record = { ...current, enabled };
  writeRegistry(registryCache.map(entry => entry.id === id ? record : entry));
  mutateRegistry(() => hostRequest(`/api/connectors/${encodeURIComponent(id)}`, 'PATCH', { enabled }));
}

export function removeMcpEntry(id: string): void {
  writeRegistry(registryCache.filter(entry => entry.id !== id));
  mutateRegistry(() => hostRequest(`/api/connectors/${encodeURIComponent(id)}`, 'DELETE'));
}

export class ConnectorEndpointMissingError extends Error {
  constructor(endpoint: string) {
    super(`Not available yet: the Host has no ${endpoint}.`);
    this.name = 'ConnectorEndpointMissingError';
  }
}

/** What the adapter can really do for registered MCPs. The UI gates on it. */
export interface ConnectorCapabilities {
  /** Registered MCPs are mounted on every active agent (I3, M7.H1). */
  mount: boolean;
  /** A live probe (`POST /api/connectors/:id/health`, M7.H2). */
  health: boolean;
  /** Call one tool / send one event (`POST /api/connectors/:id/test`, M7.H2). */
  test: boolean;
  /** Per-bot opt-outs are stored (`PUT /api/pa/bots/:id/mcp-opt-outs`, P2, M7.H1). */
  optOuts: boolean;
  /** Each tool's permission as agents see it (the MCP tool manifest, M7.H1). */
  permissions: boolean;
}

export type ToolPermission = 'allowed' | 'asks' | 'blocked';
export interface ToolPermissionRow { tool: string; permission: ToolPermission }

export interface ConnectorTestResult { ok: boolean; message: string }

export interface ConnectorsApi {
  readonly capabilities: ConnectorCapabilities;
  checkHealth(id: string): Promise<ConnectorHealth>;
  test(id: string): Promise<ConnectorTestResult>;
  /** Turn one MCP off (or back on) for one bot. Resolves once stored. */
  setOptOut(entryId: string, botId: string, on: boolean): Promise<void>;
  permissions(entryId: string): Promise<ToolPermissionRow[]>;
}

/** Production Host adapter backed by Go Host /api/connectors/* and /api/pa/bots/:id/mcp-opt-outs. */
export function createHostConnectorsApi(): ConnectorsApi {
  return {
    capabilities: { mount: true, health: true, test: true, optOuts: true, permissions: true },
    async checkHealth(id) {
      const body = await runCheckConnectorHealth({ connectorId: id });
      if (!body) throw new Error(`Health check for ${id} returned no result`);
      const state: ConnectorHealth['state'] = body.state === 'alive' || body.state === 'unreachable' || body.state === 'disabled'
        ? body.state
        : (body.ok || body.status === 'alive' || body.status === 'ok' || body.status === 'healthy' ? 'alive' : 'unreachable');
      const health: ConnectorHealth = {
        state,
        checkedAt: typeof body.checkedAt === 'number' ? body.checkedAt : Date.now(),
        ...(typeof body.latencyMs === 'number' ? { latencyMs: body.latencyMs } : {}),
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
      };
      writeRegistry(registryCache.map(entry => (entry.id === id ? { ...entry, health } : entry)));
      return health;
    },
    async test(id) {
      if (id === BUILTIN_ID) return { ok: true, message: 'Gian Built-in MCP is ready' };
      const body = await runTestConnector({ connectorId: id });
      if (!body) throw new Error(`Test for ${id} returned no result`);
      return {
        ok: body.ok === true,
        message: body.message ?? body.error ?? (body.ok === false ? 'Test failed' : 'Connection OK'),
      };
    },
    async setOptOut(entryId, botId, on) {
      setMcpOn(entryId, botId, on);
      const optOuts = registryCache
        .filter(entry => !isMcpOn(entry.id, botId))
        .map(entry => entry.id);
      await runSetConnectorOptOut({ botId, optOuts });
    },
    async permissions(entryId) {
      const tools = entryId === BUILTIN_ID
        ? BUILTIN_TOOLS
        : entryId === BROWSER_USE_ID
          ? browserUseStatus?.tools ?? BROWSER_USE_TOOLS
          : registryCache.find(entry => entry.id === entryId)?.mcp.tools ?? [];
      return tools.map(tool => ({
        tool,
        permission: /^(send|post|write|delete|create|update)_/.test(tool) && entryId !== BUILTIN_ID ? 'asks' : 'allowed',
      }));
    },
  };
}

/**
 * Fixture adapter (harness and tests): mounts, probes and tests against the
 * local registry records. `probe` decides each server's answer; by default
 * http servers on 127.0.0.1:7801 are down and everything else is alive.
 */
export function createMockConnectorsApi(options: {
  capabilities?: Partial<ConnectorCapabilities>;
  probe?: (record: RegistryRecord) => ConnectorHealth;
} = {}): ConnectorsApi {
  const capabilities = { mount: true, health: true, test: true, optOuts: true, permissions: true, ...options.capabilities };
  const probe = options.probe ?? (record => (record.mcp.url?.includes('127.0.0.1:7801')
    ? { state: 'unreachable', checkedAt: Date.now(), error: `ECONNREFUSED ${record.mcp.url.replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`,
        lastAliveAt: record.health?.lastAliveAt ?? null, failedChecks: (record.health?.failedChecks ?? 0) + 1 }
    : { state: 'alive', checkedAt: Date.now(), latencyMs: 40 + (record.name.length % 7) * 6 }));
  return {
    capabilities,
    async checkHealth(id) {
      if (!capabilities.health) throw new ConnectorEndpointMissingError('POST /api/connectors/:id/health');
      const record = registryCache.find(entry => entry.id === id);
      if (!record) throw new Error('Unknown connector');
      const health = record.enabled ? probe(record) : { state: 'disabled' as const, checkedAt: record.health?.checkedAt ?? null };
      writeRegistry(registryCache.map(entry => (entry.id === id ? { ...entry, health } : entry)));
      return health;
    },
    async test(id) {
      if (!capabilities.test) throw new ConnectorEndpointMissingError('POST /api/connectors/:id/test');
      const record = registryCache.find(entry => entry.id === id);
      if (!record) throw new Error('Unknown connector');
      const health = probe(record);
      if (health.state !== 'alive') return { ok: false, message: health.error ?? 'No answer' };
      const tool = record.mcp.tools[0];
      return { ok: true, message: tool ? `${tool} answered in ${health.latencyMs ?? 0} ms` : `Listed tools in ${health.latencyMs ?? 0} ms` };
    },
    async setOptOut(entryId, botId, on) {
      if (!capabilities.optOuts) throw new ConnectorEndpointMissingError('PUT /api/pa/bots/:id/mcp-opt-outs');
      setMcpOn(entryId, botId, on);
    },
    async permissions(entryId) {
      if (!capabilities.permissions) throw new ConnectorEndpointMissingError('GET /api/connectors/:id/tools');
      const tools = entryId === BUILTIN_ID ? BUILTIN_TOOLS : entryId === BROWSER_USE_ID ? browserUseStatus?.tools ?? BROWSER_USE_TOOLS : registryCache.find(entry => entry.id === entryId)?.mcp.tools ?? [];
      // Fixture rule: tools that change things outside Gian ask first.
      return tools.map(tool => ({ tool, permission: /^(send|post|write|delete|create|update)_/.test(tool) && entryId !== BUILTIN_ID ? 'asks' : 'allowed' }));
    },
  };
}

let configured: ConnectorsApi | null = null;

/** Replace the app-wide implementation (harness, tests). `null` restores the Host. */
export function configureConnectorsApi(api: ConnectorsApi | null): void { configured = api; }

export function connectorsApi(): ConnectorsApi {
  configured ??= createHostConnectorsApi();
  return configured;
}

/** Check health: Gian Built-in MCP answers locally; the rest go through the adapter. */
export async function checkConnectorHealth(id: string): Promise<ConnectorHealth> {
  if (id === BUILTIN_ID) return { state: 'alive', checkedAt: Date.now() };
  if (id === BROWSER_USE_ID) {
    const status = await hostRequest<BrowserUseStatus>('/api/browser-use/status');
    writeBrowserUseStatus(status);
    return {
      state: !status.enabled ? 'disabled' : status.driver === 'unavailable' ? 'unreachable' : 'alive',
      checkedAt: Date.now(),
      ...(status.driver_note ? { error: status.driver_note } : {}),
    };
  }
  return connectorsApi().checkHealth(id);
}

export async function testConnector(id: string): Promise<ConnectorTestResult> {
  if (id === BROWSER_USE_ID) {
    const status = await hostRequest<BrowserUseStatus>('/api/browser-use/status');
    writeBrowserUseStatus(status);
    return { ok: status.enabled && status.driver !== 'unavailable', message: status.driver_note ?? `${status.driver} is active` };
  }
  return connectorsApi().test(id);
}

// ── Per-bot MCP opt-outs, hydrated from the Host ──

const optOuts = new Map<string, ReadonlySet<string>>();
const optOutListeners = new Set<() => void>();
let optOutRevision = 0;

export function isMcpOn(entryId: string, botId: string): boolean {
  return !(optOuts.get(entryId)?.has(botId) ?? false);
}

export function setMcpOn(entryId: string, botId: string, on: boolean): void {
  const next = new Set(optOuts.get(entryId) ?? []);
  if (on) next.delete(botId); else next.add(botId);
  optOuts.set(entryId, next);
  optOutRevision += 1;
  for (const listener of optOutListeners) listener();
}

export function useBotMcpOptOuts(bots: readonly BotView[]): void {
  const key = bots.map(bot => `${bot.id}:${(bot.mcpOptOuts ?? []).join(',')}`).join('|');
  useEffect(() => {
    optOuts.clear();
    for (const bot of bots) {
      for (const entryId of bot.mcpOptOuts ?? []) {
        const ids = new Set(optOuts.get(entryId) ?? []);
        ids.add(bot.id);
        optOuts.set(entryId, ids);
      }
    }
    optOutRevision += 1;
    for (const listener of optOutListeners) listener();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

export function useMcpOptOutRevision(): number {
  return useSyncExternalStore(
    listener => { optOutListeners.add(listener); return () => optOutListeners.delete(listener); },
    () => optOutRevision,
    () => optOutRevision,
  );
}

export function __resetConnectorsAdapterForTests(): void {
  registryCache = [];
  browserUseStatus = null;
  configured = null;
  optOuts.clear();
  optOutRevision += 1;
}

// ── Real: inbound bindings, grouped into entries by name (C7) ──

/** Every bot's inbound bindings (`GET /api/pa/bots/:id/connectors`). */
export function useInboundBindings(bots: readonly BotView[] | null): Record<string, BotConnector[]> | null {
  const revision = useConnectorsRevision();
  const [bindings, setBindings] = useState<Record<string, BotConnector[]> | null>(null);
  const key = (bots ?? []).map(bot => bot.id).join(',');
  useEffect(() => {
    if (bots === null) return;
    const controller = new AbortController();
    void Promise.all(bots.map(bot =>
      loadBotConnectors(bot.id, controller.signal).then(result => result.bindings).catch(() => [] as BotConnector[])))
      .then(lists => {
        if (!controller.signal.aborted) setBindings(Object.fromEntries(bots.map((bot, index) => [bot.id, lists[index]!])));
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, bots === null, revision]);
  return bindings;
}

const nameKey = (name: string) => name.trim().toLowerCase();

/** The registry: built-ins, then registered MCPs merged with inbound bindings of the same name. */
export function buildRegistry(
  records: readonly RegistryRecord[],
  bots: readonly BotView[],
  bindings: Record<string, BotConnector[]> | null,
  computer?: import('./computer-use-api.js').ComputerUseConnector | null,
): ConnectorEntry[] {
  const canProbe = connectorsApi().capabilities.health;
  const registered: ConnectorEntry[] = records.map(record => ({
    id: record.id,
    name: record.name,
    description: record.description ?? '',
    group: 'registered',
    caps: { inbound: false, mcp: true },
    icon: record.icon ?? 'plug',
    enabled: record.enabled,
    // Without a live probe there is no health to show: a recorded state would be stale or invented.
    health: !record.enabled ? { state: 'disabled', checkedAt: canProbe ? record.health?.checkedAt ?? null : null }
      : canProbe ? record.health ?? { state: 'unchecked', checkedAt: null } : { state: 'unchecked', checkedAt: null },
    mcp: record.mcp,
    toolCount: record.mcp.tools.length,
    inbound: [],
    mounted: record.enabled && connectorsApi().capabilities.mount,
  }));
  for (const bot of bots) {
    for (const binding of bindings?.[bot.id] ?? []) {
      const link: InboundLink = {
        botId: bot.id, botName: bot.name, bindingId: binding.id, wake: binding.wake,
        ...(binding.description ? { description: binding.description } : {}),
        lastEventAt: binding.lastEventAt ?? null,
      };
      const existing = registered.find(entry => nameKey(entry.name) === nameKey(binding.name));
      if (existing) {
        existing.caps.inbound = true;
        existing.inbound.push(link);
      } else {
        registered.push({
          id: `inbound:${nameKey(binding.name)}`, name: binding.name, description: binding.description ?? '', group: 'registered',
          caps: { inbound: true, mcp: false }, icon: 'webhook', enabled: true, health: { state: 'unchecked', checkedAt: null }, inbound: [link],
          mounted: false,
        });
      }
    }
  }
  for (const entry of registered) {
    if (entry.caps.inbound && entry.icon === 'plug') entry.icon = entry.caps.mcp ? 'chat' : 'webhook';
  }
  return [...builtinEntries(computer), ...registered];
}

/**
 * The coverage summary. `mcps` counts what agents really get (mounted);
 * `configured` counts registered MCPs kept here but not mounted (I3: the
 * summary must not claim mounts the Host doesn't make). P2 counts opt-outs
 * among mounted MCPs only.
 */
export function coverage(entries: readonly ConnectorEntry[], bots: readonly BotView[], sessions: readonly Session[]) {
  const activeBots = bots.filter(bot => !bot.pausedAt && !bot.deletedAt);
  const botSessions = new Set(bots.map(bot => bot.sessionId).filter(Boolean));
  const coding = sessions.filter(session => session.archived === 0 && session.type !== 'manager' && !botSessions.has(session.id));
  const mcps = entries.filter(entry => entry.caps.mcp && entry.enabled && !entry.reserved && entry.mounted);
  const configured = entries.filter(entry => entry.caps.mcp && entry.enabled && !entry.reserved && !entry.mounted);
  const optable = mcps.filter(entry => !entry.alwaysOn);
  const optedOutBots = activeBots.filter(bot => optable.some(entry => !isMcpOn(entry.id, bot.id)));
  return {
    bots: activeBots.length, sessions: coding.length, mcps: mcps.length, configured: configured.length,
    optedOut: optedOutBots.length, activeBots, coding,
  };
}

export function lastEventAt(entry: ConnectorEntry): number | null {
  const times = entry.inbound.map(link => link.lastEventAt ?? 0).filter(Boolean);
  return times.length ? Math.max(...times) : null;
}
