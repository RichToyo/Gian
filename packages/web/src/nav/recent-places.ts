/**
 * The History list (v0.8.4): recent places, newest first, each once. Kept in
 * this browser's storage only, at most RECENT_LIMIT, with what a row needs:
 * how to get there, its name, where it belongs and when. One list for all
 * windows of Gian.
 */
import { useSyncExternalStore } from 'react';
import { onStored } from '../other-pages.js';
import { previewKey, type PreviewRef } from '../panels8/preview-model.js';
import { readPage } from '../workbench/model.js';
import { placeKey, type NavLocation, type NavPlace } from './nav-model.js';

/** A place in the main area, or a file in Panel 2 › Preview. */
export type RecentTarget = { place: NavPlace } | { file: Extract<PreviewRef, { kind: 'file' | 'sidechat' }> };
export interface RecentPlace {
  target: RecentTarget;
  /** The name and context when last there; the list prefers the live ones. */
  name: string;
  context: string;
  at: number;
}

export const RECENT_KEY = 'gian.nav.recent.v1';
export const RECENT_LIMIT = 40;
const NAME_LIMIT = 80;

export const recentKey = (target: RecentTarget): string => ('file' in target ? previewKey(target.file) : placeKey(target.place));

/** What a location puts in the list: its place, and the file beside it. A new
 *  session is not a place yet; documents and split tabs do not survive a
 *  restart, so the list leaves them out. */
export function recentTargets(location: NavLocation): RecentTarget[] {
  const { place, file } = location;
  const listed = place.kind === 'page' ? !['new-chat', 'doc', 'panel'].includes(place.ref.kind) : place.kind !== 'empty';
  return [
    ...(listed ? [{ place }] : []),
    ...(file && (file.kind === 'file' || file.kind === 'sidechat') ? [{ file }] : []),
  ];
}

/** Puts `items` first (the last one newest), each place once. */
export function touch(list: readonly RecentPlace[], items: readonly RecentPlace[]): RecentPlace[] {
  let next = [...list];
  for (const item of items) {
    const key = recentKey(item.target);
    const before = next.find(row => recentKey(row.target) === key);
    const row = { ...item, name: (item.name || before?.name || '').slice(0, NAME_LIMIT), context: (item.context || before?.context || '').slice(0, NAME_LIMIT) };
    next = [row, ...next.filter(other => other !== before)];
  }
  return next.slice(0, RECENT_LIMIT);
}

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const orNull = (value: unknown) => value === null || text(value);
const PAGES: Record<string, (ref: Record<string, unknown>) => boolean> = {
  agents: () => true,
  automations: () => true,
  connectors: () => true,
  memory: ref => text(ref.botId) && text(ref.path),
  file: ref => text(ref.path) && (ref.workingTreeId === null ? ref.path.startsWith('/') : text(ref.workingTreeId)),
  sidechat: ref => text(ref.sideChatId) && text(ref.parentSessionId),
};

function isTarget(value: unknown): value is RecentTarget {
  const target = (value ?? {}) as { file?: Record<string, unknown>; place?: Record<string, unknown> };
  if (target.file) return (target.file.kind === 'file' || target.file.kind === 'sidechat') && PAGES[target.file.kind]!(target.file);
  const { place } = target;
  if (!place) return false;
  switch (place.kind) {
    case 'im': return ['threads', 'later', 'drafts'].includes(place.view as string);
    case 'conversation': return text(place.channelId) && orNull(place.rootId);
    case 'bot': return text(place.botId) && orNull(place.workerId);
    case 'session': return text(place.sessionId);
    case 'settings': return text(place.section);
    case 'page': {
      const ref = (place.ref ?? {}) as Record<string, unknown>;
      return PAGES[ref.kind as string]?.(ref) ?? false;
    }
    default: return false;
  }
}

/** A page as the app has it now (workbench/model.ts `readPage`). */
function asNow(row: Partial<RecentPlace> | null): Partial<RecentPlace> | null {
  const { place } = (row?.target ?? {}) as { place?: NavPlace };
  const ref = place?.kind === 'page' ? readPage(place.ref) : null;
  return ref && ref.kind !== 'settings' ? { ...row, target: { place: { kind: 'page', ref } } } : row;
}

/** Whatever is valid in a stored list. */
export function parseRecent(raw: unknown): RecentPlace[] {
  if (!Array.isArray(raw)) return [];
  const rows = raw.map(asNow).filter((row): row is RecentPlace => !!row && typeof row === 'object' && isTarget(row.target)
    && typeof row.name === 'string' && typeof row.context === 'string' && Number.isFinite(row.at));
  return touch([], rows.map(({ target, name, context, at }) => ({ target, name, context, at })).reverse());
}

// ── store ──

const listeners = new Set<() => void>();
let current: RecentPlace[] | null = null;
onStored(RECENT_KEY, () => {
  current = null;
  for (const listener of listeners) listener();
});

function load(): RecentPlace[] {
  if (!current) {
    try { current = parseRecent(JSON.parse(localStorage.getItem(RECENT_KEY) ?? 'null')); } catch { current = []; }
  }
  return current;
}

export function updateRecent(update: (list: RecentPlace[]) => RecentPlace[]): void {
  const next = update(load());
  if (next === current) return;
  current = next;
  try {
    if (next.length > 0) localStorage.setItem(RECENT_KEY, JSON.stringify(next)); else localStorage.removeItem(RECENT_KEY);
  } catch { /* storage full or disabled: the list lasts until the window closes */ }
  for (const listener of listeners) listener();
}

/** The list as it is, without following it. */
export const recentPlaces = (): readonly RecentPlace[] => load();

export function useRecent(): RecentPlace[] {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, load, load);
}

/** Drops the copy in memory; `keepStorage` plays a restart. */
export function __resetRecentForTests({ keepStorage = false } = {}): void {
  current = null;
  if (!keepStorage) try { localStorage.removeItem(RECENT_KEY); } catch { /* ignore */ }
}
