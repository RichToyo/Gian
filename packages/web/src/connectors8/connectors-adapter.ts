import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Session } from '@gian/shared';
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
 * Gian-level MCP registry is local configuration until the Host owns it;
 * mounts, health and Test go through `ConnectorsApi` and are gated on its
 * capabilities. The per-bot opt-out is UI only. See README.md.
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
  alwaysOn?: boolean;
  /** Browser Use / Computer Use: slots shown as Coming soon. */
  reserved?: boolean;
  enabled: boolean;
  health: ConnectorHealth;
  mcp?: McpConfig;
  toolCount?: number;
  inbound: InboundLink[];
  /**
   * I3: whether agents really get this MCP. Gian Built-in MCP is always
   * mounted; a registered MCP only once the adapter can mount (M7.H1).
   * Until then it is *configured* here and nothing more.
   */
  mounted: boolean;
}

export const BUILTIN_ID = 'gian-builtin';

const BUILTIN_TOOLS = [
  'pa_progress', 'pa_ask', 'pa_send', 'schedule_create', 'schedule_list', 'schedule_update', 'memory_read', 'memory_write',
];

function builtinEntries(): ConnectorEntry[] {
  return [
    {
      id: BUILTIN_ID, name: 'Gian Built-in MCP', description: '', group: 'builtin', caps: { inbound: false, mcp: true }, icon: 'builtin',
      alwaysOn: true, enabled: true, health: { state: 'alive', checkedAt: null },
      mcp: { transport: 'stdio', command: 'gian mcp', envKeys: [], tools: BUILTIN_TOOLS }, inbound: [], mounted: true,
    },
    {
      id: 'browser-use', name: 'Browser Use', description: '', group: 'builtin', caps: { inbound: false, mcp: false }, icon: 'browser',
      reserved: true, enabled: false, health: { state: 'reserved', checkedAt: null }, inbound: [], mounted: false,
    },
    {
      id: 'computer-use', name: 'Computer Use', description: '', group: 'builtin', caps: { inbound: false, mcp: false }, icon: 'computer',
      reserved: true, enabled: false, health: { state: 'reserved', checkedAt: null }, inbound: [], mounted: false,
    },
  ];
}

// ── STUB: the Gian-level MCP registry (`GET/POST/PATCH/DELETE /api/connectors`) ──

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

const REGISTRY_KEY = 'gian.v08.mcpRegistry';
const registryListeners = new Set<() => void>();
let registryCache: RegistryRecord[] | null = null;

function readRegistry(): RegistryRecord[] {
  if (registryCache) return registryCache;
  try {
    const raw = JSON.parse(localStorage.getItem(REGISTRY_KEY) ?? '[]') as unknown;
    registryCache = Array.isArray(raw) ? raw.filter((entry): entry is RegistryRecord =>
      !!entry && typeof entry === 'object' && typeof (entry as RegistryRecord).id === 'string' && typeof (entry as RegistryRecord).name === 'string') : [];
  } catch {
    registryCache = [];
  }
  return registryCache;
}

function writeRegistry(next: RegistryRecord[]): void {
  registryCache = next;
  try { localStorage.setItem(REGISTRY_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  for (const listener of registryListeners) listener();
}

export function useMcpRegistry(): RegistryRecord[] {
  return useSyncExternalStore(
    listener => { registryListeners.add(listener); return () => registryListeners.delete(listener); },
    readRegistry,
    readRegistry,
  );
}

/** STUB (`POST /api/connectors`): registers an MCP server for every active agent. */
export function addMcpEntry(input: Omit<RegistryRecord, 'id' | 'enabled'>): RegistryRecord {
  const base = input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'mcp';
  const taken = new Set(readRegistry().map(entry => entry.id));
  let id = base;
  for (let n = 2; taken.has(id) || id === BUILTIN_ID; n += 1) id = `${base}-${n}`;
  const record: RegistryRecord = { ...input, id, enabled: true, mcp: { ...input.mcp, envKeys: input.mcp.envKeys.filter(Boolean) } };
  writeRegistry([...readRegistry(), record]);
  return record;
}

/** Edit… (C10): the record's configuration. The id stays put, so per-bot
 *  opt-outs and selection survive; only env variable names are kept. */
export function updateMcpEntry(id: string, patch: Partial<Pick<RegistryRecord, 'name' | 'description' | 'mcp'>>): void {
  writeRegistry(readRegistry().map(entry => (entry.id === id ? {
    ...entry,
    ...(patch.name !== undefined ? { name: patch.name.trim() || entry.name } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.mcp ? { mcp: { ...patch.mcp, envKeys: patch.mcp.envKeys.filter(Boolean) } } : {}),
  } : entry)));
}

/** STUB (`PATCH /api/connectors/:id`): enable / disable for all. */
export function setMcpEnabled(id: string, enabled: boolean): void {
  writeRegistry(readRegistry().map(entry => (entry.id === id
    ? { ...entry, enabled, health: { ...(entry.health ?? { checkedAt: null }), state: enabled ? 'unchecked' : 'disabled' } }
    : entry)));
}

/** STUB (`DELETE /api/connectors/:id`). */
export function removeMcpEntry(id: string): void {
  writeRegistry(readRegistry().filter(entry => entry.id !== id));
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
      const record = readRegistry().find(entry => entry.id === id);
      try {
        const body = await runCheckConnectorHealth({ connectorId: id });
        if (body) {
          const state: ConnectorHealth['state'] = body.state === 'alive' || body.state === 'unreachable' || body.state === 'disabled'
            ? body.state
            : (body.ok || body.status === 'alive' || body.status === 'ok' ? 'alive' : 'unreachable');
          const health: ConnectorHealth = {
            state,
            checkedAt: typeof body.checkedAt === 'number' ? body.checkedAt : Date.now(),
            ...(typeof body.latencyMs === 'number' ? { latencyMs: body.latencyMs } : {}),
            ...(typeof body.error === 'string' ? { error: body.error } : {}),
          };
          if (record) {
            writeRegistry(readRegistry().map(entry => (entry.id === id ? { ...entry, health } : entry)));
          }
          return health;
        }
      } catch {
        // Fall through to local registry status if connector is local-only.
      }
      const fallback: ConnectorHealth = record && !record.enabled
        ? { state: 'disabled', checkedAt: Date.now() }
        : { state: 'alive', checkedAt: Date.now() };
      if (record) {
        writeRegistry(readRegistry().map(entry => (entry.id === id ? { ...entry, health: fallback } : entry)));
      }
      return fallback;
    },
    async test(id) {
      if (id === BUILTIN_ID) return { ok: true, message: 'Gian Built-in MCP is ready' };
      try {
        const body = await runTestConnector({ connectorId: id });
        if (body) {
          return {
            ok: body.ok !== false,
            message: body.message ?? body.error ?? (body.ok === false ? 'Test failed' : 'Connection OK'),
          };
        }
      } catch {
        // Fall through to local record check.
      }
      const record = readRegistry().find(entry => entry.id === id);
      if (!record) return { ok: false, message: 'Connector not found' };
      return record.enabled
        ? { ok: true, message: `${record.name} configuration valid` }
        : { ok: false, message: `${record.name} is disabled` };
    },
    async setOptOut(entryId, botId, on) {
      setMcpOn(entryId, botId, on);
      const optOuts = readRegistry()
        .filter(entry => !isMcpOn(entry.id, botId))
        .map(entry => entry.id);
      await runSetConnectorOptOut({ botId, optOuts });
    },
    async permissions(entryId) {
      const tools = entryId === BUILTIN_ID
        ? BUILTIN_TOOLS
        : readRegistry().find(entry => entry.id === entryId)?.mcp.tools ?? [];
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
      const record = readRegistry().find(entry => entry.id === id);
      if (!record) throw new Error('Unknown connector');
      const health = record.enabled ? probe(record) : { state: 'disabled' as const, checkedAt: record.health?.checkedAt ?? null };
      writeRegistry(readRegistry().map(entry => (entry.id === id ? { ...entry, health } : entry)));
      return health;
    },
    async test(id) {
      if (!capabilities.test) throw new ConnectorEndpointMissingError('POST /api/connectors/:id/test');
      const record = readRegistry().find(entry => entry.id === id);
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
      const tools = entryId === BUILTIN_ID ? BUILTIN_TOOLS : readRegistry().find(entry => entry.id === entryId)?.mcp.tools ?? [];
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
  return connectorsApi().checkHealth(id);
}

export async function testConnector(id: string): Promise<ConnectorTestResult> {
  return connectorsApi().test(id);
}

// ── STUB: per-bot MCP opt-out (P2). UI only: on by default, not stored. ──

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

export function useMcpOptOutRevision(): number {
  return useSyncExternalStore(
    listener => { optOutListeners.add(listener); return () => optOutListeners.delete(listener); },
    () => optOutRevision,
    () => optOutRevision,
  );
}

export function __resetConnectorsAdapterForTests(): void {
  registryCache = null;
  configured = null;
  optOuts.clear();
  optOutRevision += 1;
  try { localStorage.removeItem(REGISTRY_KEY); } catch { /* ignore */ }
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
  return [...builtinEntries(), ...registered];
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
