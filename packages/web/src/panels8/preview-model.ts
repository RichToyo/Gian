import { useSyncExternalStore } from 'react';
import { isPersistable, persistedRef, readTabRef, tabKey, type TabRef } from '../workbench/model.js';

/**
 * Panel 2 › Preview (0.8 M9 as superseded by Rev 3–5, mock 8): its own tab
 * bar, never shared with Panel 1, Browser or Terminal. Only Preview tells
 * clicks apart: a single click opens an **ephemeral** (italic) tab that the
 * next single click replaces; a double click (or editing) pins it.
 */
export type PreviewRef =
  /** A file in a working tree (rendered by the 0.7.7 file editor). */
  | { kind: 'file'; workingTreeId: string; path: string; line?: number | null }
  /** A document from the Sheet store: a diff, a commit, a path outside a tree. */
  | { kind: 'doc'; docId: string; name: string; path?: string }
  /** A Side Chat of a Session (Rev 4 #5). */
  | { kind: 'sidechat'; sideChatId: string; parentSessionId: string; name?: string }
  /** A Panel 1 tab duplicated here with Split right (mock 8 `--split`,
   *  R5-D3): `tab` is the Panel 1 tab's ref, rendered live a second time. */
  | { kind: 'split'; key: string; name: string; tab: TabRef }
  /** A picture or a file sent in a conversation (Q20, M1.12): its attachment URL. */
  | { kind: 'attachment'; key: string; name: string; url: string; type?: string; size?: number };

export interface PreviewTab {
  id: string;
  ref: PreviewRef;
  ephemeral: boolean;
}

export interface PreviewState {
  tabs: PreviewTab[];
  activeId: string | null;
}

export const EMPTY_PREVIEW: PreviewState = { tabs: [], activeId: null };

export function previewKey(ref: PreviewRef): string {
  switch (ref.kind) {
    case 'file': return `file:${ref.workingTreeId}:${ref.path}`;
    case 'doc': return `doc:${ref.docId}`;
    case 'sidechat': return `sidechat:${ref.sideChatId}`;
    case 'split': return `split:${ref.key}`;
    case 'attachment': return `attachment:${ref.key}`;
  }
}

/** The id the page in a Preview tab goes by (its unsaved edits, workbench/dirty-tabs.ts): the same file can be open in the window's tabs too. */
export const previewPageId = (tab: PreviewTab): string => (tab.ref.kind === 'split' ? tab.id : `preview:${tab.id}`);

/**
 * Open `ref`. An open tab for the same thing is activated (and pinned when
 * `pin`). Otherwise an ephemeral open replaces the current ephemeral tab in
 * place; a pinned open adds a tab after the active one. Side Chats and
 * split tabs always pin (they are never a passing glance).
 */
export function openPreview(state: PreviewState, ref: PreviewRef, options: { pin?: boolean } = {}): PreviewState {
  const key = previewKey(ref);
  const pin = options.pin === true || ref.kind === 'sidechat' || ref.kind === 'split';
  const existing = state.tabs.find(tab => tab.id === key);
  if (existing) {
    return {
      tabs: state.tabs.map(tab => (tab.id === key ? { ...tab, ref, ephemeral: tab.ephemeral && !pin } : tab)),
      activeId: key,
    };
  }
  const next: PreviewTab = { id: key, ref, ephemeral: !pin };
  const ephemeralIndex = state.tabs.findIndex(tab => tab.ephemeral);
  if (!pin && ephemeralIndex >= 0) {
    const tabs = state.tabs.slice();
    tabs[ephemeralIndex] = next;
    return { tabs, activeId: key };
  }
  const activeIndex = state.tabs.findIndex(tab => tab.id === state.activeId);
  const tabs = state.tabs.slice();
  tabs.splice(activeIndex >= 0 ? activeIndex + 1 : tabs.length, 0, next);
  return { tabs, activeId: key };
}

export function pinPreview(state: PreviewState, id: string): PreviewState {
  return { ...state, tabs: state.tabs.map(tab => (tab.id === id ? { ...tab, ephemeral: false } : tab)) };
}

export function activatePreview(state: PreviewState, id: string): PreviewState {
  return state.tabs.some(tab => tab.id === id) ? { ...state, activeId: id } : state;
}

/** Put a tab at `index` among the others. */
export function movePreview(state: PreviewState, id: string, index: number): PreviewState {
  const moved = state.tabs.find(tab => tab.id === id);
  if (!moved || state.tabs.indexOf(moved) === index) return state;
  const tabs = state.tabs.filter(tab => tab !== moved);
  tabs.splice(Math.max(0, Math.min(index, tabs.length)), 0, moved);
  return { ...state, tabs };
}

/** Close a tab; the neighbour to its right (else left) becomes active. */
export function closePreview(state: PreviewState, id: string): PreviewState {
  const index = state.tabs.findIndex(tab => tab.id === id);
  if (index < 0) return state;
  const tabs = state.tabs.filter(tab => tab.id !== id);
  const activeId = state.activeId !== id ? state.activeId : (tabs[index] ?? tabs[index - 1])?.id ?? null;
  return { tabs, activeId };
}

/** Drop tabs whose subject is gone (a closed Side Chat, an evicted doc). */
export function prunePreview(state: PreviewState, keep: (tab: PreviewTab) => boolean): PreviewState {
  const tabs = state.tabs.filter(keep);
  if (tabs.length === state.tabs.length) return state;
  return { tabs, activeId: tabs.some(tab => tab.id === state.activeId) ? state.activeId : tabs.at(-1)?.id ?? null };
}

// ── store: one Preview per window, restored after a reload ──

const STORAGE_KEY = 'gian.v08.preview';
const listeners = new Set<() => void>();
let current: PreviewState | null = null;

/** What comes back after a restart, or null. A document lives in memory only. */
function storedRef(ref: PreviewRef): PreviewRef | null {
  if (ref.kind === 'file' || ref.kind === 'sidechat') return ref;
  return ref.kind === 'split' && isPersistable(ref.tab) ? { ...ref, tab: persistedRef(ref.tab) } : null;
}
function readRef(value: unknown): PreviewRef | null {
  if (!value || typeof value !== 'object') return null;
  const ref = value as Record<string, unknown>;
  if (ref.kind === 'file') return typeof ref.workingTreeId === 'string' && typeof ref.path === 'string' ? value as PreviewRef : null;
  if (ref.kind === 'sidechat') return typeof ref.sideChatId === 'string' && typeof ref.parentSessionId === 'string' ? value as PreviewRef : null;
  const tab = ref.kind === 'split' ? readTabRef(ref.tab) : null;
  return tab && { kind: 'split', key: tabKey(tab), name: '', tab };
}

function load(): PreviewState {
  if (current) return current;
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as { tabs?: unknown[]; activeId?: unknown } | null;
    const tabs = (raw?.tabs ?? []).flatMap((stored): PreviewTab[] => {
      const tab = stored as Partial<PreviewTab> | null, ref = readRef(tab?.ref);
      return ref ? [{ id: previewKey(ref), ref, ephemeral: tab?.ephemeral === true }] : [];
    });
    const activeId = typeof raw?.activeId === 'string' && tabs.some(tab => tab.id === raw.activeId) ? raw.activeId : tabs.at(-1)?.id ?? null;
    current = { tabs, activeId };
  } catch {
    current = EMPTY_PREVIEW;
  }
  return current;
}

export function getPreview(): PreviewState {
  return load();
}

export function updatePreview(update: (state: PreviewState) => PreviewState): void {
  const next = update(load());
  if (next === current) return;
  current = next;
  try {
    const persisted = { tabs: next.tabs.flatMap(tab => { const ref = storedRef(tab.ref); return ref ? [{ ...tab, ref }] : []; }), activeId: next.activeId };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persisted));
  } catch { /* private mode */ }
  for (const listener of listeners) listener();
}

export function usePreview(): PreviewState {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    load,
    load,
  );
}

/** Drop the in-memory copy; `keepStorage` simulates a reload. */
export function __resetPreviewForTests(options: { keepStorage?: boolean } = {}): void {
  current = null;
  if (!options.keepStorage) {
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }
  for (const listener of listeners) listener();
}
