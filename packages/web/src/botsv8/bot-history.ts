import type { PaTaskSummary } from '@gian/shared';
import { BOT_MEMORY_CORE } from '../bots/BotMemoryTab.js';

/** History (PRD §5.5): finished work, newest first, under Today / Yesterday / the day. */
export interface HistoryDay { key: string; label: { kind: 'today' | 'yesterday' } | { kind: 'date'; at: number }; tasks: PaTaskSummary[] }

function dayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

export function historyDays(tasks: readonly PaTaskSummary[], now = Date.now(), limit = tasks.length): HistoryDay[] {
  const today = dayKey(now);
  const yesterday = dayKey(now - 86_400_000);
  const days = new Map<string, HistoryDay>();
  const at = (task: PaTaskSummary) => task.finishedAt ?? task.updatedAt;
  for (const task of [...tasks].sort((a, b) => at(b) - at(a)).slice(0, limit)) {
    const key = dayKey(at(task));
    const day = days.get(key) ?? {
      key,
      label: key === today ? { kind: 'today' as const } : key === yesterday ? { kind: 'yesterday' as const } : { kind: 'date' as const, at: at(task) },
      tasks: [],
    };
    day.tasks.push(task);
    days.set(key, day);
  }
  return [...days.values()];
}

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
