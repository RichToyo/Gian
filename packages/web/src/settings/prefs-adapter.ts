import { useSyncExternalStore } from 'react';
import type { Accent } from '@gian/shared';
import { onStored } from '../other-pages.js';

/**
 * Thin adapter for the 0.8 Settings values the Host does not store yet
 * (see ./README.md). Values live in this browser's localStorage under one
 * key, so the owner can rewire each getter/setter to a Host endpoint later
 * without touching the pages.
 *
 * - `defaultWorkspace`: override of SystemConfig.workspace_root (null = use it).
 * - `pinnedFolders`: the File sidebar folder switcher's Pinned group.
 * - `startView`: Open at launch (IM, Bots & Sessions, or the last view).
 * - `owner`: your display name and avatar (Upload image or Default letter).
 */
export type StartView = 'im' | 'bots' | 'last';

export interface OwnerProfile {
  name: string;
  avatar: { kind: 'letter'; dataUrl?: string; color: Accent } | { kind: 'image'; dataUrl: string; color: Accent };
}

export interface V08Prefs {
  defaultWorkspace: string | null;
  pinnedFolders: string[];
  startView: StartView;
  owner: OwnerProfile;
}

const STORAGE_KEY = 'gian.v08.prefs';

export const DEFAULT_V08_PREFS: V08Prefs = {
  defaultWorkspace: null,
  pinnedFolders: [],
  startView: 'last',
  owner: { name: '', avatar: { kind: 'letter', color: 'ember' } },
};

function read(): V08Prefs {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_V08_PREFS;
    const parsed = JSON.parse(raw) as Partial<V08Prefs>;
    return {
      ...DEFAULT_V08_PREFS,
      ...parsed,
      owner: { ...DEFAULT_V08_PREFS.owner, ...(parsed.owner ?? {}) },
      pinnedFolders: Array.isArray(parsed.pinnedFolders) ? parsed.pinnedFolders.filter(item => typeof item === 'string') : [],
    };
  } catch {
    return DEFAULT_V08_PREFS;
  }
}

let current: V08Prefs = read();
const listeners = new Set<() => void>();
onStored(STORAGE_KEY, () => {
  current = read();
  for (const listener of listeners) listener();
});

export function getV08Prefs(): V08Prefs {
  return current;
}

export function updateV08Prefs(update: (prefs: V08Prefs) => V08Prefs): void {
  current = update(current);
  try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(current)); } catch { /* private mode: memory only */ }
  for (const listener of listeners) listener();
}

/** Tests: forget the stored values. */
export function resetV08Prefs(): void {
  try { globalThis.localStorage?.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  current = DEFAULT_V08_PREFS;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useV08Prefs(): V08Prefs {
  return useSyncExternalStore(subscribe, getV08Prefs, getV08Prefs);
}

/** The 8 Default-avatar colours (Rev 4 D1, PR #1 palette = the accent set). */
export const AVATAR_COLORS: ReadonlyArray<{ key: Accent; name: string; css: string }> = [
  { key: 'ember', name: 'Ember', css: 'oklch(0.62 0.14 35)' },
  { key: 'rose', name: 'Rose', css: 'oklch(0.6 0.15 5)' },
  { key: 'plum', name: 'Plum', css: 'oklch(0.56 0.14 320)' },
  { key: 'ink', name: 'Ink', css: 'oklch(0.55 0.13 270)' },
  { key: 'azure', name: 'Azure', css: 'oklch(0.58 0.13 230)' },
  { key: 'teal', name: 'Teal', css: 'oklch(0.58 0.11 195)' },
  { key: 'moss', name: 'Moss', css: 'oklch(0.58 0.11 150)' },
  { key: 'citron', name: 'Citron', css: 'oklch(0.62 0.13 95)' },
];

export function avatarColorCss(key: Accent): string {
  return AVATAR_COLORS.find(color => color.key === key)?.css ?? AVATAR_COLORS[0]!.css;
}

/** Upload limits (Rev 3, R5-D4). */
export const AVATAR_UPLOAD = { maxBytes: 5 * 1024 * 1024, size: 256, types: ['image/png', 'image/jpeg', 'image/webp'] } as const;
