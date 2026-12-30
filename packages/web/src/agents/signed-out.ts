import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ProxyCatalog, RuntimeProbeResponse, Session, UserAgentStatus } from '@gian/shared';
import { loadAgentDraftDefaults, loadAgents, loadProxyCapabilities } from '../api.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';
import type { OperationStore } from '../operations/store.js';
import { useOperationDispatchOptional, useOperationStoreOptional, waitForRunSettle } from '../operations/use-operations.js';
import '../operations/catalog.js';
import { TabInFrontContext } from '../workbench/dirty-tabs.js';
import { officialAgent } from './official-agents.js';

/**
 * Whether nobody is signed in to an Agent (v0.8.6): one answer for the
 * getting-started guide, the Agents page and a message that failed. It is yes
 * only where the Agent itself says so, asked for the HOME and the settings it
 * runs with. Anything else is "not known", and then nothing is said.
 */
export type SignedOutAgent = Pick<UserAgentStatus, 'id' | 'pluginId' | 'enabled' | 'home' | 'ready' | 'cli' | 'launch'>;

/** Asks the Host to check a CLI; null when that failed. */
export type CheckCli = (pluginId: string, path: string) => Promise<RuntimeProbeResponse | null>;

export function checkCliWith(dispatch: OperationDispatcher['dispatch'], store: OperationStore): CheckCli {
  return async (pluginId, path) => {
    const settled = await waitForRunSettle(store, dispatch('catalog.probeRuntime', { pluginId, path }).id);
    return settled.phase === 'confirmed' ? settled.result as RuntimeProbeResponse : null;
  };
}

/** Whether there is anything to ask it. */
export function canTellSignedOut(agent: SignedOutAgent): boolean {
  return agent.ready && Boolean(agent.home?.path && agent.cli.path)
    && officialAgent(agent.pluginId)?.signedOut !== undefined;
}

const hasModel = (options: ProxyCatalog['configOptions']): boolean => options.some(option => option.role === 'model' || option.id === 'model');

/** Whether an Agent's own list has a model, read with its own HOME. Null: not
 *  known. The Host sends a list without a revision when it could not be read. */
async function listsModel(agent: SignedOutAgent): Promise<boolean | null> {
  if (agent.enabled === false) return null;
  const list: Partial<ProxyCatalog> | null = await loadProxyCapabilities(agent.pluginId, agent.id).catch(() => null);
  return list?.catalogRevision && Array.isArray(list.configOptions) ? hasModel(list.configOptions) : null;
}

/** Null: it could not be asked. */
export async function nobodySignedIn(agent: SignedOutAgent, checkCli: CheckCli): Promise<boolean | null> {
  const how = officialAgent(agent.pluginId)?.signedOut;
  if (!how || !canTellSignedOut(agent)) return false;
  if (how.check) {
    // The Host checks a CLI with its usual HOME and no settings, so its answer
    // says nothing about an Agent with another HOME or a secret of its own.
    if (agent.launch?.secretEnvKeys?.length) return false;
    const usual = await loadAgentDraftDefaults(agent.pluginId).catch(() => null);
    if (!usual) return null;
    if (usual.home?.kind !== 'default' || usual.home.path !== agent.home?.path) return false;
    const answer = await checkCli(agent.pluginId, agent.cli.path!);
    if (!answer) return null;
    if (answer.readinessIssue?.code !== how.check) return false;
  }
  if (!how.noModel) return true;
  const model = await listsModel(agent);
  return model === null ? null : !model;
}

/**
 * Whether a session was opened while nobody was signed in, and its Agent has a
 * model now. Such a session has none of its own and takes none up later: every
 * further message fails. A new session works.
 */
export function useBeganSignedOut(session: Pick<Session, 'turn_config_options'>, agent: SignedOutAgent | undefined, ask: boolean): boolean {
  const own = session.turn_config_options;
  const without = ask && agent !== undefined && officialAgent(agent.pluginId)?.signedOut?.noModel === true
    && Array.isArray(own) && !hasModel(own);
  const [found, setFound] = useState(false);
  const latest = useRef(agent);
  latest.current = agent;
  useEffect(() => {
    if (!without) return;
    let alive = true;
    void listsModel(latest.current!).then(model => { if (alive) setFound(model === true); });
    return () => { alive = false; setFound(false); };
  }, [without, agent?.id]);
  return without && found;
}

// ── What was found last ─────────────────────────────────────────────────────

/** Counts the questions and the answers, to tell which came first. */
let clock = 0;
const asked = new Map<string, { at: number; about: string; answer: Promise<boolean> }>();
/** `at`: when the answer came. */
const found = new Map<string, { at: number; about: string; out: boolean }>();
/** Failures that happened while nobody was signed in. */
const explained = new Set<string>();
/** Failures that a page in front of somebody speaks for. */
const spokenFor = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

/** An answer is about an Agent as it was asked: with this CLI, HOME and settings. */
const aboutOf = (agent: SignedOutAgent): string => [agent.id, agent.cli.path, agent.home?.path, ...agent.launch?.secretEnvKeys ?? []].join(' ');

/**
 * Asks one Agent and tells everybody who shows it. `again`: it may have changed
 * since it was asked, by a login for example. Then a check that is under way
 * won't do, and what was found stands while it can't be asked.
 */
export function checkSignedOut(agent: SignedOutAgent, checkCli: CheckCli, again = false): Promise<boolean> {
  const about = aboutOf(agent);
  const running = asked.get(agent.id);
  if (!again && running?.about === about) return running.answer;
  const at = ++clock;
  const answer = nobodySignedIn(agent, checkCli).catch(() => null).then(says => {
    const before = found.get(agent.id);
    const out = says ?? (again && before?.about === about && before.out);
    // A later check knows better.
    if (asked.get(agent.id)?.at !== at) return out;
    asked.delete(agent.id);
    found.set(agent.id, { at: ++clock, about, out });
    version += 1;
    for (const listener of listeners) listener();
    return out;
  });
  asked.set(agent.id, { at, about, answer });
  return answer;
}

/** The Agent a session was asked for, by the run that asked: an answer that it
 *  could not be made names none, and outlives the page that asked. */
const askedFor = new Map<string, string>();

export function rememberAskedFor(runId: string, agentId: string, executor: string): void {
  if (officialAgent(executor)?.signedOut) askedFor.set(runId, agentId);
}

export const agentAskedFor = (runId: string | undefined): string | undefined => (runId ? askedFor.get(runId) : undefined);

/** Whether a page in front says itself why this run failed. */
export const isSpokenFor = (runId: string | undefined): boolean => runId !== undefined && spokenFor.has(runId);

/** Longer than this nobody waits to hear why a message failed. */
const ANSWER_MS = 5_000;

/** The Agent behind a message that was just refused, if the reason is that
 *  nobody is signed in to it. */
export async function refusedSignedOut(agentId: string, checkCli: CheckCli): Promise<UserAgentStatus | null> {
  const ask = async () => {
    const agent = (await loadAgents()).find(one => one.id === agentId);
    return agent && await checkSignedOut(agent, checkCli) ? agent : null;
  };
  const late = new Promise<null>(resolve => { setTimeout(() => resolve(null), ANSWER_MS); });
  return Promise.race([ask().catch(() => null), late]);
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => version;

/** Where a conversation leads from here. */
export interface SignedOutWays {
  /** To where this Agent says how to sign in to it. */
  signIn: (agentId: string) => void;
  /** To the page of a new session with the same Agent and these words. */
  newSession: (session: Session, text: string) => void;
}

export interface SignedOut {
  /** True: nobody is signed in to it. False: not known, or somebody is. Null: being asked. */
  of: (agentId: string) => boolean | null;
  /** The failure happened while nobody was signed in, and that is no longer so. */
  over: (agentId: string) => boolean;
  /** Its login has just ended. */
  again: (agent: SignedOutAgent) => void;
}

/**
 * Asks these Agents once, again when one of them changes, and on coming back
 * to the window while nobody is signed in to one: the login may have been in
 * Terminal. `failure` is what the question is about, if anything failed: each
 * one is a new question.
 */
export function useSignedOut(agents: readonly SignedOutAgent[], failure = ''): SignedOut {
  const dispatch = useOperationDispatchOptional();
  const store = useOperationStoreOptional();
  const checkCli = useMemo(() => (dispatch && store ? checkCliWith(dispatch, store) : null), [dispatch, store]);
  useSyncExternalStore(subscribe, snapshot, snapshot);

  const toAsk = agents.filter(canTellSignedOut);
  const latest = useRef(toAsk);
  latest.current = toAsk;
  const key = [failure, ...toAsk.map(aboutOf)].join('\n');
  // What was found before something failed is no answer to why.
  const question = useRef({ key: '', since: 0 });
  if (question.current.key !== key) question.current = { key, since: clock };
  const { since } = question.current;

  useEffect(() => {
    if (!checkCli) return;
    for (const agent of latest.current) void checkSignedOut(agent, checkCli);
  }, [key, checkCli]);

  /** A page shows what is known of it until the new answer comes. */
  const out = (agent: SignedOutAgent | undefined): boolean | null => {
    const one = agent && found.get(agent.id);
    return one && (failure ? one.at > since : one.about === aboutOf(agent)) ? one.out : null;
  };
  const byId = (agentId: string) => toAsk.find(agent => agent.id === agentId);
  const anyOut = toAsk.some(agent => out(agent));
  useEffect(() => {
    if (!anyOut || !checkCli) return;
    const look = () => { for (const agent of latest.current) void checkSignedOut(agent, checkCli, true); };
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [anyOut, checkCli]);

  const inFront = useContext(TabInFrontContext);
  const speaks = failure !== '' && toAsk.length > 0 && inFront;
  useEffect(() => {
    if (!speaks) return;
    spokenFor.add(failure);
    return () => { spokenFor.delete(failure); };
  }, [failure, speaks]);
  useEffect(() => { if (failure && anyOut) explained.add(failure); }, [failure, anyOut]);
  return {
    of: agentId => (byId(agentId) ? out(byId(agentId)) : false),
    over: agentId => explained.has(failure) && out(byId(agentId)) === false,
    again: agent => { if (checkCli) void checkSignedOut(agent, checkCli, true); },
  };
}

export function __resetSignedOutForTests(): void {
  asked.clear();
  found.clear();
  explained.clear();
  askedFor.clear();
}
