/**
 * What Slack Bridge says, for whoever needs it outside its settings page
 * (v0.8.6): a channel's details and members, and a bot's settings. One status
 * for all of them, and the settings page adds what it reads.
 *
 * Gian makes a change first and brings it to Slack after its answer. Nobody is
 * told when Slack refuses: the Host keeps the refusals as
 * `managementWarnings`, an earlier one the last as `managementWarning`. So
 * `followSlack()` reads the status a few times after a change. It never makes
 * the change again.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { loadSlackBridgeStatus, type SlackBridgeStatus, type SlackManagementWarning } from '../../api.js';
import { onStored } from '../../other-pages.js';
import { refreshSlackBridgeCapability, slackBridgeCapability } from './capability.js';
import { isSettled } from './slack-words.js';
import { managesSlack, ownSlackApp } from './status-model.js';

export type SlackWatch =
  /** Nobody has asked yet. */
  | { kind: 'unknown' }
  /** This Host has no Slack Bridge. */
  | { kind: 'none' }
  /** The Host couldn't say. */
  | { kind: 'unreadable' }
  | { kind: 'ready'; status: SlackBridgeStatus };

/** After a change: Slack mostly answers at once, and it may be slow. */
export const FOLLOW_MS = [1_200, 4_000, 12_000] as const;
/** The refusals somebody has put away, a line each. No secret in them: an
 *  operation, an ID, a time. */
const SEEN_KEY = 'gian.slack-warning-seen.v1';

let watch: SlackWatch = { kind: 'unknown' };
let seen: string[] | undefined;
let asking: Promise<SlackWatch> | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function set(next: SlackWatch): void {
  watch = next;
  listeners.forEach(listener => listener());
}
// Put away in another window.
onStored(SEEN_KEY, () => { seen = undefined; if (watch.kind === 'ready') set({ ...watch }); });

async function ask(): Promise<SlackWatch> {
  const known = slackBridgeCapability();
  const bridge = known === 'unknown' ? await refreshSlackBridgeCapability() : known;
  if (bridge !== 'available') return { kind: bridge === 'unavailable' ? 'none' : 'unreadable' };
  const status = await loadSlackBridgeStatus();
  return 'unavailable' in status ? { kind: 'none' } : { kind: 'ready', status };
}

/** Reads it again, one read at a time. One that fails keeps what is known. */
export function readSlackWatch(): Promise<SlackWatch> {
  asking ??= ask().catch((): SlackWatch => ({ kind: 'unreadable' })).then(next => {
    if (next.kind !== 'unreadable' || watch.kind !== 'ready') set(next);
    return watch;
  }).finally(() => { asking = null; });
  return asking;
}

/** What the settings page has read. */
export function noteSlackStatus(status: SlackBridgeStatus): void {
  if (watch.kind === 'ready' && watch.status === status) return;
  set({ kind: 'ready', status });
}

export function useSlackWatch(): SlackWatch {
  return useSyncExternalStore(subscribe, () => watch, () => watch);
}

/** The same, read again whenever one of `on` changes. */
export function useFreshSlackWatch(on: string): SlackWatch {
  useEffect(() => { void readSlackWatch(); }, [on]);
  return useSlackWatch();
}

/** Whether a channel of this Host is mirrored from Slack. */
export function useSlackChannels(): boolean {
  const now = useFreshSlackWatch('');
  return now.kind === 'ready' && now.status.localChannelMappings.length > 0;
}

const warningKey = (warning: SlackManagementWarning): string => `${warning.operation}|${warning.target}|${warning.at}`;
/** All that the Host keeps, the newest first. */
const refusals = (status: SlackBridgeStatus): SlackManagementWarning[] => status.managementWarnings ?? (status.managementWarning ? [status.managementWarning] : []);

function seenKeys(): string[] {
  if (seen === undefined) { try { seen = localStorage.getItem(SEEN_KEY)?.split('\n') ?? []; } catch { seen = []; } }
  return seen;
}

/** What Slack refused, the newest first: each until it went through, nothing is
 *  left of it, or somebody puts it away. */
export function openWarnings(status: SlackBridgeStatus): SlackManagementWarning[] {
  return managesSlack(status) ? refusals(status).filter(warning => !isSettled(status, warning) && !seenKeys().includes(warningKey(warning))) : [];
}

export function dismissSlackWarning(warning: SlackManagementWarning): void {
  // Those the Host has forgotten needn't be remembered here.
  const kept = watch.kind === 'ready' ? refusals(watch.status).map(warningKey) : seenKeys();
  seen = [...seenKeys().filter(key => kept.includes(key)), warningKey(warning)];
  try { localStorage.setItem(SEEN_KEY, seen.join('\n')); } catch { /* it comes back with the next start */ }
  // A new object: who shows it asks again.
  if (watch.kind === 'ready') set({ ...watch });
}

const refusalsOf = (of: SlackWatch) => (of.kind === 'ready' ? refusals(of.status) : []);
const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** Whether the change goes to Slack at all: a channel's only while the bridge is
 *  on, a bot's also while it is off, but only to an app of its own. */
const follows = (of: SlackWatch, botId?: string) =>
  of.kind === 'ready' && managesSlack(of.status) && (botId === undefined ? of.status.enabled : ownSlackApp(of.status, botId) !== null);

/** Looks how the change that was just made got on in Slack: that of a channel,
 *  or with `botId` of a bot. Answers with what Slack refused since, or null when
 *  nothing came of it. */
export async function followSlack(botId?: string): Promise<SlackManagementWarning | null> {
  if (watch.kind === 'unknown') await readSlackWatch();
  if (!follows(watch, botId)) return null;
  const before = refusalsOf(watch).map(warningKey);
  let passed = 0;
  for (const at of FOLLOW_MS) {
    await wait(at - passed);
    passed = at;
    const now = refusalsOf(await readSlackWatch());
    const refused = now.find(warning => !before.includes(warningKey(warning)));
    // One less: that change went through, and the others are older.
    if (refused || now.length < before.length) return refused ?? null;
  }
  return null;
}

/** Tests: as after a start. */
export function resetSlackWatch(next: SlackWatch = { kind: 'unknown' }): void {
  asking = null;
  seen = undefined;
  set(next);
}
