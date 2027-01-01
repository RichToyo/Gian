import { useEffect, useMemo } from 'react';
import { hostFetch } from '../api.js';
import { takesSse, useHostFeatures } from '../utils/host-features.js';
import type { BotView } from '../bots/bots-client.js';
import { onConnectorsChanged } from '../bots/connectors-changed.js';
import { runSetAgentPermission } from '../operations/connectors.js';
import { onStored } from '../other-pages.js';
import { BROWSER_USE_ID, COMPUTER_USE_ID, refreshRegistry, registeredServers, store, useMcpRegistry, useStore, type ConnectorEntry } from './connectors-adapter.js';

/**
 * Which agent may use which MCP server (v0.8.6): one switch for each agent and
 * server, for all bots and sessions of that agent. It is the owner's wish and
 * nothing else: whether a server is on for everybody, and whether it works,
 * stands with the server. A server that isn't in the Host's list can't be
 * switched off for one agent.
 *
 * An older Host doesn't have the address (404). There each bot has its own
 * switches, as before (connectors-adapter.ts `setMcpOn`).
 */

const PATH = '/api/mcp/agent-permissions';
/** Gian's own, by the names the Host has for them. */
const OWN_SERVERS = [{ id: BROWSER_USE_ID, name: 'Browser Use' }, { id: COMPUTER_USE_ID, name: 'Computer Use' }];

interface Matrix {
  agents: Array<{ id: string; name: string }>;
  /** By the page's id of the server: the Host calls Browser Use `browser`. */
  servers: Array<{ id: string; source: string; name: string; on: Record<string, boolean> }>;
}

interface Read {
  /** null: not known yet. */
  host: 'older' | 'has-it' | null;
  matrix: Matrix | null;
  /** Why the last read failed; what was there before stays. */
  failed: string | null;
}

const read = store<Read>({ host: null, matrix: null, failed: null });
/** What somebody just switched, until the Host has saved it. */
const wishes = store<ReadonlyMap<string, boolean>>(new Map());

const cell = (server: string, agent: string) => JSON.stringify([server, agent]);
const words = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

let asked = 0;
/** Counts what was saved: an answer that was on its way meanwhile is older. */
let saves = 0;
const savedAt = new Map<string, number>();
let watching = 0;

interface HostMatrix {
  agents: Array<{ agent_id: string; name: string }>;
  sources: Array<{ source_id: string; name: string; enabled_by_agent: Record<string, boolean> }>;
}

function fromHost(body: HostMatrix, since: number): Matrix {
  const before = new Map(read.get().matrix?.servers.map(server => [server.id, server.on]));
  return {
    agents: body.agents.map(({ agent_id: id, name }) => ({ id, name })),
    servers: body.sources.map(({ source_id: source, name, enabled_by_agent: saved }) => {
      const id = source === 'browser' ? BROWSER_USE_ID : source;
      const on = Object.fromEntries(Object.entries(saved).map(([agent, enabled]) => [
        agent, (savedAt.get(cell(id, agent)) ?? 0) > since ? before.get(id)?.[agent] ?? enabled : enabled,
      ]));
      return { id, source, name, on };
    }),
  };
}

/** Reads the list; the answer to the last question counts. */
export async function refreshAgentPermissions(): Promise<void> {
  const mine = asked += 1;
  const since = saves;
  let next: Read;
  try {
    const response = await hostFetch(PATH);
    if (response.status === 404) next = { host: 'older', matrix: null, failed: null };
    else if (!response.ok) {
      const answer = await response.json().catch(() => null) as { error?: string } | null;
      // The Host answers 500 where it has the list and can't read it.
      next = { ...read.get(), ...(response.status === 500 ? { host: 'has-it' as const } : {}), failed: answer?.error ?? `Request failed (${response.status})` };
    } else next = { host: 'has-it', matrix: fromHost(await response.json() as HostMatrix, since), failed: null };
  } catch (failure) {
    next = { ...read.get(), failed: words(failure) };
  }
  if (mine === asked) read.set(next);
}

/** The page is in front again: the Host has no message for a change. */
export function agentPermissionsInFront(): void {
  if (watching === 0 || read.get().host === 'older') return;
  void refreshAgentPermissions().then(() => {
    // Added somewhere else meanwhile: what it is stands with the servers.
    const known = new Set([...OWN_SERVERS, ...registeredServers()].map(({ id }) => id));
    if (read.get().matrix?.servers.some(({ id }) => !known.has(id))) void refreshRegistry().catch(() => undefined);
  });
}
// After a reconnect it may be another Host. Until then an older one isn't asked again.
onConnectorsChanged(botId => {
  if (botId !== null) return;
  if (watching > 0) void refreshAgentPermissions();
  else if (read.get().host === 'older') read.set({ host: null, matrix: null, failed: null });
});

const saving = new Map<string, Promise<void>>();
const newest = new Map<string, object>();

function setWish(key: string, on: boolean | null): void {
  const next = new Map(wishes.get());
  if (on === null) next.delete(key); else next.set(key, on);
  wishes.set(next);
}

/**
 * Switches one server on or off for one agent. It shows at once; the saves of
 * one switch go one after another, and only the last click still counts. When
 * that one fails, the switch goes back and the list is read again.
 */
export async function setAgentPermission(server: string, agent: string, on: boolean): Promise<void> {
  const source = read.get().matrix?.servers.find(entry => entry.id === server)?.source;
  if (!source) return;
  const key = cell(server, agent);
  const mine = {};
  newest.set(key, mine);
  setWish(key, on);
  const save = (saving.get(key) ?? Promise.resolve()).then(async () => {
    if (newest.get(key) !== mine) return;
    const saved = await runSetAgentPermission({ sourceId: source, agentId: agent, enabled: on });
    savedAt.set(key, saves += 1);
    const { matrix } = read.get();
    if (matrix) {
      read.set({ ...read.get(), matrix: { ...matrix, servers: matrix.servers.map(entry => (entry.id === server ? { ...entry, on: { ...entry.on, [agent]: saved.enabled } } : entry)) } });
    }
  });
  const settled = save.catch(() => undefined);
  saving.set(key, settled);
  try {
    await save;
  } catch (failure) {
    void refreshAgentPermissions();
    void refreshRegistry().catch(() => undefined);
    if (newest.get(key) === mine) throw failure;
  } finally {
    if (newest.get(key) === mine) { newest.delete(key); setWish(key, null); }
    if (saving.get(key) === settled) saving.delete(key);
  }
}

export interface AgentPermissions extends Read {
  agents: Matrix['agents'];
  servers: Matrix['servers'];
  /** The switch as it stands; null for a server that isn't in the list. */
  isOn: (server: string, agent: string) => boolean | null;
}

/** For a page: read when it opens and each time the servers were read. */
export function useAgentPermissions(): AgentPermissions {
  const { at, failed: registryFailed, records } = useMcpRegistry();
  const sse = takesSse(useHostFeatures());
  useEffect(() => {
    watching += 1;
    return () => { watching -= 1; };
  }, []);
  useEffect(() => { if ((at !== null || registryFailed) && read.get().host !== 'older') void refreshAgentPermissions(); }, [at, registryFailed]);
  const now = useStore(read);
  const wished = useStore(wishes);
  return useMemo(() => {
    // The Host lists an SSE server also where no agent can take it: a switch for it would mean nothing.
    const servers = (now.matrix?.servers ?? []).filter(({ id }) => sse || records.find(record => record.id === id)?.mcp.transport !== 'sse');
    return {
      ...now, agents: now.matrix?.agents ?? [], servers,
      isOn: (server, agent) => wished.get(cell(server, agent)) ?? servers.find(entry => entry.id === server)?.on[agent] ?? null,
    };
  }, [now, wished, records, sse]);
}

// ── What was switched off for a single bot, before ──

/** A bot's switch that an older Host kept to. This one doesn't look at it. */
export interface OldSwitch { bot: BotView; server: string; name: string }

const OLD_IDS: Record<string, string> = { browser: BROWSER_USE_ID, 'browser.*': BROWSER_USE_ID };
export const oldKey = ({ bot, server }: OldSwitch): string => cell(bot.id, server);

/** The bots' old switches that make a difference: the server is still there, and
 *  the bot's agent has it. */
export function oldSwitches(bots: readonly BotView[], servers: ReadonlyArray<Pick<ConnectorEntry, 'id' | 'name'>>, isOn: AgentPermissions['isOn']): OldSwitch[] {
  return bots.flatMap(bot => [...new Set((bot.mcpOptOuts ?? []).map(id => OLD_IDS[id] ?? id))].flatMap(id => {
    const server = servers.find(entry => entry.id === id);
    // A bot that changes its agent still has the old one: its switch isn't known here.
    const off = !bot.pendingAgentId && isOn(id, bot.agentId) === false;
    return server && !off ? [{ bot, server: id, name: server.name }] : [];
  }));
}

/** Who was told: once by the note over the app, and until "Got it" on the page.
 *  Kept in this browser. The Host's own list stays as it is, for the way back
 *  to an older version. */
const TOLD = 'gian.connectors.bot-switches.v1';
type Told = Record<string, 'told' | 'done'>;

function loadTold(): Told {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(TOLD) ?? '{}');
    return kept && typeof kept === 'object' ? kept as Told : {};
  } catch { return {}; }
}
const told = store<Told | null>(null);
onStored(TOLD, () => told.set(loadTold()));
/** Tells again when somebody was told. */
export const useTold = (): unknown => useStore(told);
export const toldOf = (old: OldSwitch): Told[string] | undefined => (told.get() ?? loadTold())[oldKey(old)];

export function tell(switches: readonly OldSwitch[], how: Told[string]): void {
  const next = { ...loadTold() };
  for (const old of switches) if (next[oldKey(old)] !== 'done') next[oldKey(old)] = how;
  told.set(next);
  try { localStorage.setItem(TOLD, JSON.stringify(next)); } catch { /* It comes back with the next start. */ }
}

/** The old switches that nobody has put away yet. */
export function useOldSwitches(bots: readonly BotView[], servers: readonly ConnectorEntry[], permissions: AgentPermissions): OldSwitch[] {
  useTold();
  return permissions.host === 'has-it' && permissions.matrix
    ? oldSwitches(bots, servers, permissions.isOn).filter(old => toldOf(old) !== 'done') : [];
}

/** What the page would know, for somebody who hasn't opened it. */
export async function readOldSwitches(bots: readonly BotView[], records: () => ReadonlyArray<{ id: string; name: string }>): Promise<OldSwitch[]> {
  await Promise.all([refreshRegistry().catch(() => undefined), refreshAgentPermissions()]);
  const { matrix } = read.get();
  if (!matrix) return [];
  const isOn: AgentPermissions['isOn'] = (server, agent) => matrix.servers.find(entry => entry.id === server)?.on[agent] ?? null;
  return oldSwitches(bots, [...OWN_SERVERS, ...records()], isOn).filter(old => !toldOf(old));
}

export function __resetAgentPermissionsForTests(): void {
  asked += 1;
  read.set({ host: null, matrix: null, failed: null });
  wishes.set(new Map());
  told.set(null);
  savedAt.clear();
  saving.clear();
  newest.clear();
}
