/**
 * Which sidebar sections are collapsed (owner feedback 2026-12-08: Channels,
 * Bots and Sessions all collapse, each remembered). One stored set shared
 * with the 0.7.3 Messages list, which already folds `bots` and `repos` (its
 * Sessions header), so a section keeps its state across both sidebars.
 */
import { useCallback, useState, useSyncExternalStore } from 'react';

export type SidebarSectionId = 'channels' | 'bots' | 'repos' | 'dms';

export const SECTIONS_COLLAPSED_KEY = 'gian.messages.sections.collapsed';

export function loadCollapsedSections(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(SECTIONS_COLLAPSED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

export function saveCollapsedSections(sections: ReadonlySet<string>): void {
  try { globalThis.localStorage?.setItem(SECTIONS_COLLAPSED_KEY, JSON.stringify([...sections])); } catch { /* not essential */ }
}

/** The collapsed set (read once on mount) and a setter that persists it. */
export function useCollapsedSections(): [ReadonlySet<string>, (id: SidebarSectionId, collapsed: boolean) => void] {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(loadCollapsedSections);
  const set = useCallback((id: SidebarSectionId, next: boolean) => {
    setCollapsed(current => {
      if (current.has(id) === next) return current;
      const updated = new Set(current);
      if (next) updated.add(id); else updated.delete(id);
      saveCollapsedSections(updated);
      return updated;
    });
  }, []);
  return [collapsed, set];
}

/**
 * v0.8.2 IM sidebar view (im.md §4, change #9 "Unreads view"): `all` lists
 * every conversation, `unreads` only those that are unread or need the owner.
 * One stored value, shared by every mounted toggle (the sidebar's own and a
 * shell header's), so they never disagree.
 */
export type ImSidebarView = 'all' | 'unreads';

export const IM_SIDEBAR_VIEW_KEY = 'gian.im.sidebar.view';

const viewListeners = new Set<() => void>();

export function loadImSidebarView(): ImSidebarView {
  try {
    return globalThis.localStorage?.getItem(IM_SIDEBAR_VIEW_KEY) === 'unreads' ? 'unreads' : 'all';
  } catch {
    return 'all';
  }
}

export function saveImSidebarView(view: ImSidebarView): void {
  try { globalThis.localStorage?.setItem(IM_SIDEBAR_VIEW_KEY, view); } catch { /* not essential */ }
  for (const listener of [...viewListeners]) listener();
}

function subscribeImSidebarView(listener: () => void): () => void {
  viewListeners.add(listener);
  return () => { viewListeners.delete(listener); };
}

/** The IM sidebar view and its setter (persisted, live across toggles). */
export function useImSidebarView(): [ImSidebarView, (view: ImSidebarView) => void] {
  const view = useSyncExternalStore(subscribeImSidebarView, loadImSidebarView, () => 'all' as const);
  return [view, saveImSidebarView];
}
