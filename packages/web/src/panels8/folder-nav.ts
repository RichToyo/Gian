import { useSyncExternalStore } from 'react';
import { loadLocalFolder, loadTree, noLocalFiles } from '../api.js';

/**
 * Where a Session's File sidebar is looking (Q19, B4.4, mock 8 `pbar`).
 * `null` is the Session's own folder (⌂ Home returns there). The choice is
 * per Session and lasts for this window, like the File/Git toggle.
 *
 * Reading folders: a folder inside a working tree the Host already serves
 * (this Session's or any Gian Workspace's) is listed with the existing
 * `GET /api/working_trees/:id/tree` call. Any other folder (Default
 * Workspace, Pinned, Recent, Open Folder…, ~/Downloads) is listed by the
 * Host's local folders (docs/desktop-local-files.md), which only the desktop
 * app may read. An older Host has none: the first try says so, and the bar
 * then offers what it can list. Tests put a fixture tree in (`FolderApi`).
 */

export interface FolderEntry {
  name: string;
  dir: boolean;
  /** Absolute path. */
  path: string;
}

export interface FolderCapabilities {
  /** List folders outside the working trees the Host serves. */
  browseAny: boolean;
}

export interface FolderApi {
  capabilities: FolderCapabilities;
  list(path: string): Promise<FolderEntry[]>;
}

/** A list beside a conversation is not for more; Files shows all of them. */
export const FOLDER_LIMIT = 2000;

export function createHostFolderApi(): FolderApi {
  const capabilities = { browseAny: true };
  return {
    capabilities,
    async list(path) {
      const out: FolderEntry[] = [];
      let cursor = '';
      try {
        do {
          const page = await loadLocalFolder(path, { cursor });
          for (const { name, kind, linkIsDir, linkTarget, path: at } of page.entries) {
            const linked = linkIsDir && linkTarget !== null;
            out.push({ name, path: linked ? linkPath(at, linkTarget) : at, dir: kind === 'folder' || !!linked });
          }
          cursor = page.nextCursor;
        } while (cursor && out.length < FOLDER_LIMIT);
      } catch (error) {
        if (!noLocalFiles(error)) throw error;
        capabilities.browseAny = false;
        emit();
        throw new FolderGatedError(path);
      }
      return out;
    },
  };
}

/** Fixture folders: `{ '/Users/me/Downloads': ['a.zip', 'shots/'] }`
 *  (a trailing `/` marks a folder). */
export function createMockFolderApi(tree: Record<string, string[]>): FolderApi {
  return {
    capabilities: { browseAny: true },
    async list(path) {
      const names = tree[trimSlash(path)];
      if (!names) throw new Error(`No such folder: ${path}`);
      return names.map(name => {
        const dir = name.endsWith('/');
        const clean = dir ? name.slice(0, -1) : name;
        return { name: clean, dir, path: joinPath(path, clean) };
      });
    },
  };
}

let hostApi = createHostFolderApi();
let configured: FolderApi | null = null;
export function configureFolderApi(api: FolderApi | null): void { configured = api; }
export function folderApi(): FolderApi { return configured ?? hostApi; }

export interface TreeRoot { id: string; path: string }

export function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

export function joinPath(parent: string, name: string): string {
  return `${trimSlash(parent)}/${name}`.replace(/^\/\//, '/');
}

export function parentPath(path: string): string {
  const clean = trimSlash(path);
  const at = clean.lastIndexOf('/');
  return at <= 0 ? '/' : clean.slice(0, at);
}

/** Where a link leads, as a path. The Host lists no folder through a link. */
export function linkPath(link: string, target: string): string {
  const out: string[] = [];
  for (const part of (target.startsWith('/') ? target : joinPath(parentPath(link), target)).split('/')) {
    if (part === '..') out.pop(); else if (part && part !== '.') out.push(part);
  }
  return `/${out.join('/')}`;
}

/** The deepest served working tree that holds `path`. */
export function resolveInTrees(path: string, trees: readonly TreeRoot[]): { treeId: string; rel: string } | null {
  const target = trimSlash(path);
  let best: { treeId: string; rel: string; depth: number } | null = null;
  for (const tree of trees) {
    const root = trimSlash(tree.path);
    if (target !== root && !target.startsWith(`${root}/`)) continue;
    if (best && best.depth >= root.length) continue;
    best = { treeId: tree.id, rel: target === root ? '' : target.slice(root.length + 1), depth: root.length };
  }
  return best ? { treeId: best.treeId, rel: best.rel } : null;
}

export function canBrowse(path: string, trees: readonly TreeRoot[]): boolean {
  return !!resolveInTrees(path, trees) || folderApi().capabilities.browseAny;
}

export class FolderGatedError extends Error {
  constructor(readonly path: string) {
    super(`Listing ${path} needs a Host folder listing`);
    this.name = 'FolderGatedError';
  }
}

export async function listFolder(path: string, trees: readonly TreeRoot[]): Promise<FolderEntry[]> {
  const hit = resolveInTrees(path, trees);
  let entries: FolderEntry[];
  if (hit) {
    entries = (await loadTree(hit.treeId, hit.rel)).map(entry => ({
      name: entry.name, dir: entry.type === 'dir', path: joinPath(path, entry.name),
    }));
  } else if (folderApi().capabilities.browseAny) {
    entries = await folderApi().list(path);
  } else {
    throw new FolderGatedError(path);
  }
  return [...entries].sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
}

/** `~` for the owner's home (derived from a known absolute path). */
export function homeOf(path: string | null | undefined): string | null {
  return path?.match(/^\/(?:Users|home)\/[^/]+/)?.[0] ?? null;
}

export function displayPath(path: string, home: string | null): string {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

export function expandPath(input: string, home: string | null, base: string): string {
  const raw = input.trim();
  if (!raw) return base;
  if (raw === '~' || raw.startsWith('~/')) return trimSlash(home ? `${home}${raw.slice(1)}` : raw);
  if (raw.startsWith('/')) return trimSlash(raw);
  return trimSlash(joinPath(base, raw));
}

/** Folders under the typed path's parent that start with its last part
 *  (case-insensitive), as absolute paths; [] when that parent can't be read. */
export async function completeFolder(input: string, home: string | null, base: string, trees: readonly TreeRoot[], limit = 8): Promise<string[]> {
  const raw = input.trim();
  const expanded = expandPath(raw, home, base);
  const endsWithSlash = /\/$/.test(raw);
  const parent = endsWithSlash ? expanded : parentPath(expanded);
  const prefix = endsWithSlash ? '' : expanded.slice(trimSlash(parent).length + 1).toLowerCase();
  if (!canBrowse(parent, trees)) return [];
  try {
    const entries = await listFolder(parent, trees);
    return entries.filter(entry => entry.dir && entry.name.toLowerCase().startsWith(prefix)).slice(0, limit).map(entry => entry.path);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- store

const locations = new Map<string, string>();
const listeners = new Set<() => void>();
let revision = 0;
const RECENT_KEY = 'gian.v08.recentFolders';
const RECENT_MAX = 6;

function emit(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function sessionFolder(sessionId: string): string | null {
  return locations.get(sessionId) ?? null;
}

/** Point a Session's File sidebar at `path` (null = its own folder). A
 *  folder outside the Session joins Recent. */
export function setSessionFolder(sessionId: string, path: string | null, root?: string | null): void {
  const next = path && root && trimSlash(path) === trimSlash(root) ? null : (path ? trimSlash(path) : null);
  if (next) locations.set(sessionId, next); else locations.delete(sessionId);
  if (next && !(root && (next === trimSlash(root) || next.startsWith(`${trimSlash(root)}/`)))) rememberRecentFolder(next);
  emit();
}

export function useSessionFolder(sessionId: string): string | null {
  useSyncExternalStore(subscribe, () => revision, () => revision);
  return sessionFolder(sessionId);
}

export function recentFolders(): string[] {
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(RECENT_KEY) ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string').slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function rememberRecentFolder(path: string): void {
  const next = [path, ...recentFolders().filter(item => item !== path)].slice(0, RECENT_MAX);
  try { globalThis.localStorage?.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* memory only */ }
}

export function useRecentFolders(): string[] {
  useSyncExternalStore(subscribe, () => revision, () => revision);
  return recentFolders();
}

export function __resetFolderNavForTests(): void {
  locations.clear();
  configured = null;
  hostApi = createHostFolderApi();
  try { globalThis.localStorage?.removeItem(RECENT_KEY); } catch { /* ignore */ }
  emit();
}
