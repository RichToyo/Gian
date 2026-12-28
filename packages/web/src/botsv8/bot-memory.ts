import { BOT_MEMORY_CORE } from '../bots/BotMemoryTab.js';

/** Memory (PRD §5.5): `MEMORY.md`, `journal/YYYY-MM-DD.md` (newest first) and `notes/*`. */
export interface MemoryTree { core: string | null; journal: string[]; notes: string[]; other: string[] }

export function memoryTree(paths: readonly string[]): MemoryTree {
  const tree: MemoryTree = { core: null, journal: [], notes: [], other: [] };
  for (const path of paths) {
    if (path === BOT_MEMORY_CORE) tree.core = path;
    else if (path.startsWith('journal/')) tree.journal.push(path);
    else if (path.startsWith('notes/')) tree.notes.push(path);
    else tree.other.push(path);
  }
  tree.journal.sort((a, b) => b.localeCompare(a));
  tree.notes.sort((a, b) => a.localeCompare(b));
  tree.other.sort((a, b) => a.localeCompare(b));
  return tree;
}

/** A file's name inside its folder (`journal/2026-12-10.md` → `2026-12-10.md`). */
export function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
