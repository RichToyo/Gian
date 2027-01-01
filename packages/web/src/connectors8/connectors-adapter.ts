import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { isListed, type Session } from '@gian/shared';
import { agentName, officialAgent } from '../agents/official-agents.js';
import { hostFetch, loadHostCapabilities, type ConnectorHealthApiResponse, type ConnectorTestApiResponse } from '../api.js';
import type { BotConnector, BotView } from '../bots/bots-client.js';
import { refreshBots } from '../bots/bots-store.js';
import { runCheckConnectorHealth, runSetConnectorOptOut, runTestConnector } from '../operations/connectors.js';
import { takesHeaders, takesSse, useHostFeatures } from '../utils/host-features.js';
import { installRuns, type ComputerUseConnector } from './computer-use-api.js';

/**
 * The connectors of this Gian: its own, the MCP servers registered with it
 * (`/api/connectors`) and what sends events to its bots (inbound.ts), as one
 * list in which the same name is one connector. Everything here is what the Host
 * said, and what it has not said is missing: no health nobody checked, no tools
 * nobody listed. See README.md and docs/connectors-custom-api.md.
 */

export type HealthState =
  /** It answered as an MCP server. */
  | 'alive'
  /** The command exists. Only a test starts it. */
  | 'found'
  | 'unreachable' | 'misconfigured' | 'checking' | 'disabled' | 'unchecked';

export interface ConnectorHealth {
  state: HealthState;
  checkedAt: number | null;
  durationMs?: number;
  /** Why not, as one of the Host's codes; its own words when there is none. */
  reason?: string;
  detail?: string;
  exitCode?: number;
  httpStatus?: number;
  /** The last time it answered since the app started. */
  lastAliveAt?: number | null;
}

export type McpTransport = 'stdio' | 'streamable-http' | 'sse';

export interface McpConfig {
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  /** Names of variables. Their values stay where the Host runs. */
  envKeys: string[];
  /** What only a Host with `stdioMcpGateway` takes for a command; not there
   *  otherwise. The folder it starts in, */
  cwd?: string;
  /** variables with their values, for everybody to read, */
  env?: Record<string, string>;
  /** and the names of those whose values are in the Keychain. */
  secretKeys?: string[];
  /** What only a Host with `mcpHttpHeaders` takes for an address: the headers
   *  it sends along, for everybody to read, */
  headers?: Record<string, string>;
  /** and the names of the secret ones. */
  secretHeaders?: string[];
}

export interface McpTool { name: string; description?: string }
/** What a test starts, and the variables it gets and misses. */
export interface McpLaunch { command?: string; env: string[]; missing: string[] }

export interface InboundLink { bot: BotView; binding: BotConnector }

export interface ConnectorEntry {
  id: string;
  name: string;
  description: string;
  /** One of the names in connector-parts.tsx; '' takes the usual one. */
  icon: string;
  group: 'builtin' | 'registered';
  caps: { inbound: boolean; mcp: boolean };
  /** On for every agent, and nobody can switch it off. */
  alwaysOn?: boolean;
  emergencyStopped?: boolean;
  notInstalled?: boolean;
  /** Gian is installing it. */
  installing?: boolean;
  enabled: boolean;
  health: ConnectorHealth;
  mcp?: McpConfig;
  launch?: McpLaunch;
  /** null: nobody has asked it for them. */
  tools: McpTool[] | null;
  inbound: InboundLink[];
  /** Whether agents get this MCP server: one at an address (`streamable-http`,
   *  and SSE with `mcpSseServers`), and a command where the Host runs it for
   *  them (`stdioMcpGateway`). */
  mounted: boolean;
}

export const BUILTIN_ID = 'gian-builtin';
export const BROWSER_USE_ID = 'browser-use';
export const COMPUTER_USE_ID = 'computer-use';
const BUILTIN_NAMES = ['Gian Built-in MCP', 'Browser Use', 'Computer Use'];

export const store = <T,>(first: T) => {
  let value = first;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: T) => { value = next; for (const listener of [...listeners]) listener(); },
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
};
export const useStore = <T,>(from: ReturnType<typeof store<T>>): T => useSyncExternalStore(from.subscribe, from.get, from.get);

const words = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

async function hostRequest<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await hostFetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(detail?.error ?? `Request failed (${response.status})`);
  }
  return await response.json() as T;
}

// ── Browser Use ──

export interface BrowserUseStatus {
  enabled: boolean;
  driver: 'agent-browser' | 'legacy-cdp' | 'unavailable';
  driver_note?: string;
  tools: string[];
}

const browserUse = store<{ status: BrowserUseStatus; at: number } | null>(null);

async function readBrowserUse(): Promise<void> {
  const from = Date.now();
  const status = await hostRequest<BrowserUseStatus>('/api/browser-use/status');
  if (from >= (browserUse.get()?.at ?? 0)) browserUse.set({ status, at: Date.now() });
}

export function useBrowserUseStatus(): BrowserUseStatus | null {
  useEffect(() => { void readBrowserUse().catch(() => undefined); }, []);
  return useStore(browserUse)?.status ?? null;
}

export async function setBrowserUseEnabled(enabled: boolean): Promise<void> {
  await hostRequest('/api/browser-use/status', 'PUT', { enabled });
  await readBrowserUse();
}

// ── The registry of MCP servers ──

export interface RegistryRecord {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  enabled: boolean;
  mcp: McpConfig;
}

interface HostConnector {
  id: string; name: string; description?: string; icon?: string;
  /** `http`: how it was written before; the Host reads it as `streamable-http`. */
  transport: McpTransport | 'http';
  command?: string; args?: string[]; url?: string; env_keys?: string[]; enabled: boolean;
  cwd?: string; env?: Record<string, string>; secret_env_keys?: string[];
  headers?: Record<string, string>; secret_header_keys?: string[];
}

interface Registry {
  records: RegistryRecord[];
  /** Gian's own MCP server and what it can do. */
  builtin: { tools: McpTool[] } | null;
  /** When the Host last said all this. */
  at: number | null;
  failed: string | null;
}

const registry = store<Registry>({ records: [], builtin: null, at: null, failed: null });
let registryRead = 0;

const fromHost = (record: HostConnector): RegistryRecord => ({
  id: record.id, name: record.name, description: record.description, icon: record.icon, enabled: record.enabled,
  mcp: {
    transport: record.transport === 'http' ? 'streamable-http' : record.transport, command: record.command, args: record.args ?? [], url: record.url, envKeys: record.env_keys ?? [],
    ...(record.cwd ? { cwd: record.cwd } : {}), ...(record.env ? { env: record.env } : {}), ...(record.secret_env_keys ? { secretKeys: record.secret_env_keys } : {}),
    ...(record.headers ? { headers: record.headers } : {}), ...(record.secret_header_keys ? { secretHeaders: record.secret_header_keys } : {}),
  },
});

/** Reads the registry; the answer to the last question counts. */
export async function refreshRegistry(): Promise<void> {
  const mine = ++registryRead;
  try {
    const body = await hostRequest<{ connectors: HostConnector[]; builtin?: { methods?: string[] } }>('/api/connectors');
    if (mine !== registryRead) return;
    registry.set({
      records: body.connectors.map(fromHost),
      builtin: body.builtin ? { tools: (body.builtin.methods ?? []).map(name => ({ name })) } : null,
      at: Date.now(), failed: null,
    });
  } catch (failure) {
    if (mine !== registryRead) return;
    registry.set({ ...registry.get(), failed: words(failure) });
    throw failure;
  }
}

export const registeredServers = (): readonly RegistryRecord[] => registry.get().records;

/** Read each time a page with it opens: a bot or another window may have changed it. */
export function useMcpRegistry(): Registry {
  useEffect(() => { void refreshRegistry().catch(() => undefined); }, []);
  return useStore(registry);
}

/** Shows a change at once; what the Host then has is what stays. */
async function mutate(shown: RegistryRecord[] | null, request: () => Promise<unknown>): Promise<void> {
  registryRead += 1;
  if (shown) registry.set({ ...registry.get(), records: shown });
  try {
    await request();
  } finally {
    await refreshRegistry().catch(() => undefined);
  }
}

export interface McpInput { name: string; description?: string; icon?: string; mcp: McpConfig }

const toHost = ({ name, description, icon, mcp }: McpInput) => ({
  name, description: description ?? '', icon: icon ?? '', transport: mcp.transport,
  command: mcp.transport === 'stdio' ? mcp.command ?? '' : '', args: mcp.transport === 'stdio' ? mcp.args ?? [] : [],
  url: mcp.transport === 'stdio' ? '' : mcp.url ?? '', env_keys: mcp.envKeys,
  ...(mcp.cwd === undefined ? {} : { cwd: mcp.cwd }), ...(mcp.env ? { env: mcp.env } : {}), ...(mcp.secretKeys ? { secret_env_keys: mcp.secretKeys } : {}),
  ...(mcp.headers ? { headers: mcp.headers } : {}), ...(mcp.secretHeaders ? { secret_header_keys: mcp.secretHeaders } : {}),
});

/** Values for the Keychain, by name. They go to the Host once: neither the
 *  registry here nor an answer of the Host has them. */
export interface Secrets { env?: Record<string, string>; headers?: Record<string, string> }
const some = (values: object | undefined): boolean => Object.keys(values ?? {}).length > 0;
const withSecrets = (input: McpInput, { env, headers }: Secrets) => ({ ...toHost(input), ...(some(env) ? { secret_env: env } : {}), ...(some(headers) ? { secret_headers: headers } : {}) });

/** The Host doesn't say that it takes headers. */
export class HeadersNotTaken extends Error {}
/** Asked right before headers are sent: the Host may be another one by now, and
 *  an older one would save the server without them and say nothing. */
async function mayTakeHeaders({ mcp }: McpInput, secrets: Secrets): Promise<void> {
  if ((some(mcp.headers) || some(secrets.headers)) && !takesHeaders((await loadHostCapabilities())?.features ?? {})) throw new HeadersNotTaken('headers not taken');
}

const one = (id: string) => `/api/connectors/${encodeURIComponent(id)}`;

export async function addMcpServer(input: McpInput, secrets: Secrets = {}): Promise<RegistryRecord> {
  await mayTakeHeaders(input, secrets);
  const saved: { record?: RegistryRecord } = {};
  await mutate(null, async () => { saved.record = fromHost(await hostRequest<HostConnector>('/api/connectors', 'POST', withSecrets(input, secrets))); });
  return saved.record!;
}

/** `sameHeaders`: nobody changed them here, so they aren't sent, and what another
 *  window made of them stays. The Host replaces all of them otherwise. */
export async function updateMcpServer(id: string, input: McpInput, secrets: Secrets = {}, sameHeaders = false): Promise<void> {
  const { headers: _headers, secretHeaders: _names, ...rest } = input.mcp;
  const sent = sameHeaders ? { ...input, mcp: rest } : input;
  await mayTakeHeaders(sent, secrets);
  await mutate(registry.get().records.map(record => (record.id === id ? { ...record, ...input } : record)),
    () => hostRequest(one(id), 'PATCH', withSecrets(sent, secrets)));
}

export function setMcpEnabled(id: string, enabled: boolean): Promise<void> {
  return mutate(registry.get().records.map(record => (record.id === id ? { ...record, enabled } : record)),
    () => hostRequest(one(id), 'PATCH', { enabled }));
}

export function removeMcpServer(id: string): Promise<void> {
  return mutate(registry.get().records.filter(record => record.id !== id), () => hostRequest(one(id), 'DELETE'));
}

/** A command line as the words it starts with; null when a quote is left open.
 *  There is no shell, so nothing else in it means anything. */
export function splitCommand(line: string): string[] | null {
  const found: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (let at = 0; at < line.length; at += 1) {
    const letter = line[at]!;
    if (quote) {
      if (letter === quote) quote = '';
      else if (letter === '\\' && quote === '"' && /["\\]/.test(line[at + 1] ?? '')) word += line[++at]!;
      else word += letter;
    } else if (letter === '"' || letter === "'") {
      quote = letter;
      word ??= '';
    } else if (letter === '\\' && at + 1 < line.length) word = (word ?? '') + line[++at]!;
    else if (/\s/.test(letter)) {
      if (word !== null) found.push(word);
      word = null;
    } else word = (word ?? '') + letter;
  }
  if (quote) return null;
  return word === null ? found : [...found, word];
}

/** The line `splitCommand` makes these words of. */
export const joinCommand = (command = '', args: readonly string[] = []): string => [command, ...args]
  .map(word => (/^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`)).join(' ');

// ── Health and Test ──

interface Probe {
  /** The settings it was for: after a change it says nothing any more. */
  config: string;
  running: 'check' | 'test' | null;
  health: ConnectorHealth | null;
  launch?: McpLaunch;
  tools: McpTool[] | null;
  /** What the last test said, until the next check. */
  tested: { ok: boolean; tools: number } | null;
  /** The Host could not be asked. */
  failed: string | null;
}

const probes = store<ReadonlyMap<string, Probe>>(new Map());
const configOf = (record: RegistryRecord) => JSON.stringify([record.enabled, toHost({ name: '', mcp: record.mcp })]);
const probeOf = (record: RegistryRecord): Probe | null => {
  const probe = probes.get().get(record.id);
  return probe?.config === configOf(record) ? probe : null;
};

/** The Host's answer to a check or a test, as the page shows it. */
export function readHealth(answer: ConnectorHealthApiResponse, before: ConnectorHealth | null = null): ConnectorHealth {
  const at = Date.parse(answer.checked_at);
  const checkedAt = Number.isFinite(at) ? at : Date.now();
  const state: HealthState = answer.status === 'healthy' ? (answer.scope === 'command' ? 'found' : 'alive')
    : answer.status === 'disabled' || answer.status === 'misconfigured' ? answer.status : 'unreachable';
  return {
    state, checkedAt, durationMs: answer.duration_ms,
    lastAliveAt: state === 'alive' ? checkedAt : before?.lastAliveAt ?? null,
    ...(state === 'alive' || state === 'found' ? {} : {
      ...(answer.reason ? { reason: answer.reason } : {}), detail: answer.detail,
      ...(answer.exit_code === undefined ? {} : { exitCode: answer.exit_code }),
      ...(answer.http_status === undefined ? {} : { httpStatus: answer.http_status }),
    }),
  };
}

const none: Omit<Probe, 'config'> = { running: null, health: null, tools: null, tested: null, failed: null };

function setProbe(record: RegistryRecord, change: Partial<Probe>): void {
  const next = new Map(probes.get());
  const current = registry.get().records.find(entry => entry.id === record.id);
  // Edited or removed while the Host was asked: its answer is about something else.
  if (!current || configOf(current) !== configOf(record)) next.delete(record.id);
  else next.set(record.id, { ...none, ...probeOf(record), config: configOf(record), ...change });
  probes.set(next);
}

async function probe(id: string, kind: 'check' | 'test'): Promise<void> {
  const record = registry.get().records.find(entry => entry.id === id);
  if (!record || probeOf(record)?.running) return;
  setProbe(record, { running: kind, failed: null });
  try {
    const answer: ConnectorHealthApiResponse & Partial<ConnectorTestApiResponse> = kind === 'test'
      ? await runTestConnector({ connectorId: id }) : await runCheckConnectorHealth({ connectorId: id });
    setProbe(record, {
      running: null, health: readHealth(answer, probeOf(record)?.health),
      launch: { command: answer.command, env: answer.env ?? [], missing: answer.env_missing ?? [] },
      ...(kind === 'test' ? { tested: { ok: answer.ok === true, tools: answer.tools?.length ?? 0 } } : { tested: null }),
      ...(kind === 'test' && answer.ok ? { tools: answer.tools ?? [] } : {}),
    });
  } catch (failure) {
    setProbe(record, { running: null, failed: words(failure) });
  }
}

/** Asks whether a connector answers. It starts nothing. */
export function checkConnector(id: string): Promise<void> {
  if (id === BUILTIN_ID) return refreshRegistry().catch(() => undefined);
  if (id === BROWSER_USE_ID) return readBrowserUse().catch(() => undefined);
  return probe(id, 'check');
}

/** Starts a server once, or asks it at its address, and lists its tools. */
export const testConnector = (id: string): Promise<void> => probe(id, 'test');

/** The last test and what went wrong with asking, for the page of a server. */
export function useProbe(id: string): Pick<Probe, 'running' | 'tested' | 'failed'> {
  useStore(probes);
  const record = useStore(registry).records.find(entry => entry.id === id);
  return (record && probeOf(record)) || none;
}

// ── Servers a bot has switched off: only on a Host without a switch for each agent (agent-permissions.ts) ──

const optOuts = store<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
const saving = new Map<string, Promise<void>>();

const setOptOuts = (botId: string, off: Iterable<string>) => optOuts.set(new Map(optOuts.get()).set(botId, new Set(off)));
export const isMcpOn = (entryId: string, botId: string): boolean => !(optOuts.get().get(botId)?.has(entryId) ?? false);

function flip(entryId: string, botId: string, on: boolean): void {
  const off = new Set(optOuts.get().get(botId));
  if (on) off.delete(entryId); else off.add(entryId);
  setOptOuts(botId, off);
}

/**
 * Switches one MCP server off (or on again) for one bot. The Host stores a bot's
 * whole list at once, so the list goes as it is then, one save after another.
 */
export async function setMcpOn(entryId: string, botId: string, on: boolean): Promise<void> {
  if (isMcpOn(entryId, botId) === on) return;
  flip(entryId, botId, on);
  const save = (saving.get(botId) ?? Promise.resolve()).then(
    () => runSetConnectorOptOut({ botId, optOuts: [...optOuts.get().get(botId) ?? []].sort() }));
  const settled = save.catch(() => undefined);
  saving.set(botId, settled);
  try {
    await save;
  } catch (failure) {
    if (isMcpOn(entryId, botId) === on) flip(entryId, botId, !on);
    throw failure;
  } finally {
    if (saving.get(botId) === settled) {
      saving.delete(botId);
      void refreshBots();
    }
  }
}

/** Takes over what the Host says about these bots. */
export function useBotMcpOptOuts(bots: readonly BotView[]): void {
  const key = JSON.stringify(bots.map(bot => [bot.id, bot.mcpOptOuts ?? []]));
  useEffect(() => {
    const next = new Map(optOuts.get());
    for (const bot of bots) if (!saving.has(bot.id)) next.set(bot.id, new Set(bot.mcpOptOuts ?? []));
    optOuts.set(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

// ── One list ──

const NOT_CHECKED: ConnectorHealth = { state: 'unchecked', checkedAt: null };
const toolNames = (names: readonly string[] | null | undefined): McpTool[] | null => names?.map(name => ({ name })) ?? null;

function builtinEntries(computer: ComputerUseConnector | null | undefined): ConnectorEntry[] {
  const { builtin, at, failed } = registry.get();
  const browser = browserUse.get();
  const base = { group: 'builtin' as const, caps: { inbound: false, mcp: true }, inbound: [], description: '', mounted: true };
  return [
    {
      ...base, id: BUILTIN_ID, name: BUILTIN_NAMES[0]!, icon: 'builtin', alwaysOn: true, enabled: true, tools: builtin?.tools ?? null,
      health: failed ? { state: 'unreachable', checkedAt: at, detail: failed } : builtin ? { state: 'alive', checkedAt: at } : NOT_CHECKED,
    },
    {
      ...base, id: BROWSER_USE_ID, name: BUILTIN_NAMES[1]!, icon: 'browser', enabled: browser?.status.enabled ?? true,
      mounted: browser?.status.enabled ?? true, tools: toolNames(browser?.status.tools),
      health: !browser ? NOT_CHECKED : {
        state: !browser.status.enabled ? 'disabled' : browser.status.driver === 'unavailable' ? 'unreachable' : 'alive',
        checkedAt: browser.at, ...(browser.status.driver_note ? { detail: browser.status.driver_note } : {}),
      },
    },
    {
      ...base, id: COMPUTER_USE_ID, name: BUILTIN_NAMES[2]!, icon: 'computer', enabled: computer?.enabled ?? false,
      notInstalled: computer?.status?.installed === false, installing: installRuns(computer), emergencyStopped: computer?.status?.emergency_stopped ?? false,
      tools: toolNames(computer?.status?.tools),
      health: { state: !computer ? 'unchecked' : computer.status?.emergency_stopped || !computer.enabled ? 'disabled' : 'alive', checkedAt: null },
    },
  ];
}

export const nameKey = (name: string): string => name.trim().toLowerCase();
export const inboundId = (name: string): string => `inbound:${nameKey(name)}`;
export const isBuiltinName = (name: string): boolean => BUILTIN_NAMES.some(own => nameKey(own) === nameKey(name));

/** Gian's own, then the registered servers with what sends events under the same name. */
export function buildConnectors(
  records: readonly RegistryRecord[], links: readonly InboundLink[], computer?: ComputerUseConnector | null,
  /** Agents can use a command, too (`stdioMcpGateway`). */
  commands = false,
  /** And an SSE server (`mcpSseServers`). */
  sse = false,
): ConnectorEntry[] {
  const registered = new Map<string, ConnectorEntry>();
  const entries: ConnectorEntry[] = records.map(record => {
    const known = probeOf(record);
    return {
      id: record.id, name: record.name, description: record.description ?? '', icon: record.icon ?? '',
      group: 'registered', caps: { inbound: false, mcp: true }, enabled: record.enabled, mcp: record.mcp, inbound: [],
      health: known?.running ? { ...known.health, state: 'checking', checkedAt: known.health?.checkedAt ?? null }
        : !record.enabled ? { state: 'disabled', checkedAt: null } : known?.health ?? NOT_CHECKED,
      launch: known?.launch, tools: known?.tools ?? null,
      mounted: record.enabled && (record.mcp.transport === 'streamable-http' || (record.mcp.transport === 'stdio' ? commands : sse)),
    };
  });
  for (const entry of entries) if (!registered.has(nameKey(entry.name))) registered.set(nameKey(entry.name), entry);
  for (const link of links) {
    const { name, description = '', icon = '' } = link.binding;
    let entry = registered.get(nameKey(name));
    if (!entry) {
      entry = {
        id: inboundId(name), name, description, icon, group: 'registered', caps: { inbound: true, mcp: false }, enabled: true,
        health: NOT_CHECKED, tools: null, inbound: [], mounted: false,
      };
      registered.set(nameKey(name), entry);
      entries.push(entry);
    }
    entry.caps.inbound = true;
    entry.inbound.push(link);
    entry.description ||= description;
    entry.icon ||= icon;
  }
  return [...builtinEntries(computer), ...entries];
}

/** The list, again whenever something in it was found out. */
export function useConnectors(links: readonly InboundLink[], computer?: ComputerUseConnector | null): ConnectorEntry[] {
  const { records, builtin, at, failed } = useMcpRegistry();
  const known = useStore(probes);
  useBrowserUseStatus();
  const browser = useStore(browserUse);
  const features = useHostFeatures();
  const commands = features.stdioMcpGateway === true;
  const sse = takesSse(features);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => buildConnectors(records, links, computer, commands, sse), [records, builtin, at, failed, known, browser, links, computer, commands, sse]);
}

/** Who gets MCP servers, and how many bots have switched one off. */
export function coverage(entries: readonly ConnectorEntry[], bots: readonly BotView[], sessions: readonly Session[]) {
  const activeBots = bots.filter(bot => !bot.pausedAt && !bot.deletedAt);
  const botSessions = new Set(bots.map(bot => bot.sessionId).filter(Boolean));
  const open = sessions.filter(session => isListed(session) && !botSessions.has(session.id));
  const cant = (session: Session) => officialAgent(session.proxy_plugin_id ?? session.executor)?.noHostTools === true;
  const coding = open.filter(session => !cant(session));
  const without = [...new Set(open.filter(cant).map(session => agentName(session.proxy_plugin_id ?? session.executor)))];
  const mcps = entries.filter(entry => entry.caps.mcp && entry.enabled && entry.mounted);
  const optedOut = activeBots.filter(bot => mcps.some(entry => !entry.alwaysOn && !isMcpOn(entry.id, bot.id)));
  return { bots: activeBots.length, sessions: coding.length, mcps: mcps.length, optedOut: optedOut.length, activeBots, coding, without };
}

export const useMcpOptOuts = (): unknown => useStore(optOuts);

export function __resetConnectorsAdapterForTests(): void {
  registryRead += 1;
  registry.set({ records: [], builtin: null, at: null, failed: null });
  probes.set(new Map());
  browserUse.set(null);
  optOuts.set(new Map());
  saving.clear();
}
