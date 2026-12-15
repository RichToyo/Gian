/**
 * Which sidebar sections are collapsed (owner feedback 2026-12-08: Channels,
 * Bots and Sessions all collapse, each remembered). One stored set shared
 * with the 0.7.3 Messages list, which already folds `bots` and `repos` (its
 * Sessions header), so a section keeps its state across both sidebars.
 */
import { useCallback, useState } from 'react';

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
