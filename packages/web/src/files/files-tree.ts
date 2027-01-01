/**
 * What Files shows: a folder of this Mac as a tree. One store for each window,
 * so the tree is as you left it when Files comes back, and after a restart the
 * same folders are open again. Nothing in here knows a session or a repo.
 *
 * A folder is read when it is opened and when Files refreshes (`refresh`); a
 * closed one costs nothing.
 */
import { useSyncExternalStore } from 'react';
import { LocalFilesError, loadLocalFolder, loadLocalRoots, loadTree, noLocalFiles, type LocalEntry, type LocalListing } from '../api.js';
import { joinPath, parentPath, rememberRecentFolder, resolveInTrees, trimSlash, type TreeRoot } from '../panels8/folder-nav.js';
import { keyHere } from '../workbench/this-window.js';

const OF_MAIN = 'gian.files.tree.v1';
const KEY = keyHere(OF_MAIN);
/** How many of a folder's entries come without asking; the rest as you scroll. */
export const FIRST_ENTRIES = 10_000;
const KEPT_FOLDERS = 400;
/** The Host reads four folders at a time, a search takes its share. */
const AT_ONCE = 2;

export interface TreeFolder {
  entries: LocalEntry[];
  /** Asks for more entries; '' when all are here. */
  cursor: string;
  reading: boolean;
  /** Why it could not be read (LocalFilesError). */
  error: string | null;
  /** The folder's own time when its parent was read: unchanged, nothing was
   *  added to it, removed or renamed. */
  time: string | null;
}

export type TreeRow =
  | { kind: 'entry'; path: string; entry: LocalEntry; depth: number; open: boolean; index: number; count: number }
  | { kind: 'note'; path: string; folder: string; note: 'loading' | 'empty' | 'more' | 'error'; error: string | null; depth: number }
  /** The second line of a note about a folder that can't be read. */
  | { kind: 'space'; path: string };

export interface TreeState {
  /** The home folder, once the Host has said. */
  home: string | null;
  /** The folder on top; null is the home folder. */
  root: string | null;
  open: ReadonlySet<string>;
  selected: string | null;
  scrollTop: number;
  hidden: boolean;
  /** What is in the search field. */
  query: string;
  /** Counts up when the selected row should come into view. */
  seek: number;
  folders: ReadonlyMap<string, TreeFolder>;
  /** Why there is no home folder to show. */
  error: string | null;
}

interface Stored { root?: unknown; open?: unknown; selected?: unknown; scrollTop?: unknown; asked?: unknown; revealed?: unknown }

const text = (value: unknown): value is string => typeof value === 'string' && value.startsWith('/');
const isIn = (path: string, folder: string) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`);

/** Every folder from `root` down to the one that holds `path`. */
export function foldersTo(path: string, root: string): string[] {
  const out: string[] = [];
  for (let at = parentPath(path); isIn(at, root) && at !== root; at = parentPath(at)) out.unshift(at);
  return out;
}

const order = new Intl.Collator(undefined, { numeric: true });
export const asInFinder = (entries: LocalEntry[]): LocalEntry[] =>
  [...entries].sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || order.compare(a.name, b.name));

class FilesTree {
  private state: TreeState = { home: null, root: null, open: new Set(), selected: null, scrollTop: 0, hidden: false, query: '', seek: 0, folders: new Map(), error: null };
  private listeners = new Set<() => void>();
  private rowsOf: { state: TreeState; rows: TreeRow[] } | null = null;
  /** Protected folders somebody opened or searched: macOS has asked. */
  private asked = new Set<string>();
  /** The working trees of the Host. One without local folders lists these. */
  trees: readonly TreeRoot[] = [];
  /** What "Reveal the active file" showed last, so a restart keeps the place. */
  revealed: string | null = null;
  /** Files was open in this window before. */
  private known = false;
  private running = new Map<string, AbortController>();
  private waiting: Array<() => Promise<void>> = [];
  private active = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() { this.restore(); }

  private restore(): void {
    let stored: Stored = {};
    try {
      const own = localStorage.getItem(KEY);
      this.known = own !== null;
      // A new small window has what the main one shows.
      stored = JSON.parse(own ?? localStorage.getItem(OF_MAIN) ?? '{}') as Stored ?? {};
    } catch { /* damaged or no storage */ }
    const list = (value: unknown) => (Array.isArray(value) ? value.filter(text) : []);
    this.asked = new Set(list(stored.asked));
    this.revealed = text(stored.revealed) ? stored.revealed : null;
    this.state = {
      ...this.state,
      root: text(stored.root) ? stored.root : null,
      open: new Set(list(stored.open)),
      selected: text(stored.selected) ? stored.selected : null,
      scrollTop: typeof stored.scrollTop === 'number' && stored.scrollTop > 0 ? stored.scrollTop : 0,
    };
  }

  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveNow(); }, 200);
  }

  saveNow(): void {
    const { root, open, selected, scrollTop } = this.state;
    try {
      localStorage.setItem(KEY, JSON.stringify({ root, open: [...open].slice(-KEPT_FOLDERS), selected, scrollTop: Math.round(scrollTop), asked: [...this.asked], revealed: this.revealed }));
    } catch { /* storage full or off: it just won't come back */ }
  }

  private set(change: Partial<TreeState>): void {
    this.state = { ...this.state, ...change };
    this.save();
    for (const listener of [...this.listeners]) listener();
  }

  private setFolder(path: string, change: Partial<TreeFolder>): void {
    const folders = new Map(this.state.folders);
    folders.set(path, { entries: [], cursor: '', reading: false, error: null, time: null, ...folders.get(path), ...change });
    this.set({ folders });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get = (): TreeState => this.state;

  /** The folder on top as a path; null until the home folder is known. */
  top(): string | null { return this.state.root ?? this.state.home; }

  rows(): TreeRow[] {
    if (this.rowsOf?.state === this.state) return this.rowsOf.rows;
    const rows: TreeRow[] = [];
    const add = (path: string, depth: number) => {
      const folder = this.state.folders.get(path);
      const note = (note: Extract<TreeRow, { kind: 'note' }>['note']) =>
        rows.push({ kind: 'note', path: `${path}\0${note}`, folder: path, note, error: folder?.error ?? null, depth });
      if (folder?.error) {
        note('error');
        if (depth > 0) rows.push({ kind: 'space', path: `${path}\0space` });
        return;
      }
      if (!folder?.entries.length) { note(!folder || folder.reading ? 'loading' : 'empty'); return; }
      const count = folder.cursor ? -1 : folder.entries.length;
      folder.entries.forEach((entry, index) => {
        const open = entry.kind === 'folder' && this.state.open.has(entry.path);
        rows.push({ kind: 'entry', path: entry.path, entry, depth, open, index, count });
        if (open) add(entry.path, depth + 1);
      });
      if (folder.cursor) note(folder.reading ? 'loading' : 'more');
    };
    const top = this.top();
    if (top) add(top, 0);
    this.rowsOf = { state: this.state, rows };
    return rows;
  }

  // ── reading ──

  /** The home folder, then whatever is open. Files is on screen. */
  async start(): Promise<void> {
    if (!this.state.home) {
      try {
        const { roots } = await loadLocalRoots();
        this.set({ home: trimSlash(roots[0]!.path), error: null });
      } catch (error) {
        this.set({ error: codeOf(error) });
        if (!this.state.root) return;
      }
    }
    this.refresh();
  }

  /** Reads again what is on screen. Without `all`, a folder in which nothing
   *  is open and whose time did not change is left alone. */
  refresh({ all = false }: { all?: boolean } = {}): void {
    const top = this.top();
    if (!top) { if (all) void this.start(); return; }
    void this.read(top, { all, deep: true });
  }

  private limit<T>(run: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const go = async () => {
        this.active += 1;
        try { resolve(await run()); } catch (error) { reject(error as Error); }
        this.active -= 1;
        void this.waiting.shift()?.();
      };
      if (this.active < AT_ONCE) void go(); else this.waiting.push(go);
    });
  }

  private async page(path: string, cursor: string, signal: AbortSignal) {
    for (let wait = 100; ; wait *= 2) {
      signal.throwIfAborted();
      try {
        return await this.limit(() => { signal.throwIfAborted(); return this.list(path, cursor, signal); });
      } catch (error) {
        if (codeOf(error) !== 'busy' || wait > 3000) throw error;
        await new Promise(resolve => setTimeout(resolve, wait));
      }
    }
  }

  private async list(path: string, cursor: string, signal: AbortSignal): Promise<LocalListing> {
    try {
      return await loadLocalFolder(path, { hidden: this.state.hidden, cursor, signal });
    } catch (error) {
      const hit = noLocalFiles(error) ? resolveInTrees(path, this.trees) : null;
      if (!hit) throw error;
      const entries = (await loadTree(hit.treeId, hit.rel)).map(({ name, type }): LocalEntry => ({
        name, path: joinPath(path, name), kind: type === 'dir' ? 'folder' : 'file', hidden: name.startsWith('.'), modTime: '', linkTarget: null, linkIsDir: null,
      }));
      return { path, entries, nextCursor: '' };
    }
  }

  /** Reads one folder; with `deep` also the open ones in it. What was there
   *  stays until the new entries are. */
  private async read(path: string, { all = false, deep = false, more = false }: { all?: boolean; deep?: boolean; more?: boolean } = {}): Promise<void> {
    if (more && this.running.has(path)) return;
    this.running.get(path)?.abort();
    const abort = new AbortController();
    this.running.set(path, abort);
    const before = this.state.folders.get(path);
    const time = this.timeOf(path);
    const first = !before?.entries.length || more;
    const want = Math.max(FIRST_ENTRIES, before?.entries.length ?? 0) + (more ? FIRST_ENTRIES / 4 : 0);
    this.setFolder(path, { reading: true });
    try {
      let entries = more ? before!.entries : [];
      let cursor = more ? before!.cursor : '';
      do {
        const page = await this.page(path, cursor, abort.signal);
        entries = [...entries, ...page.entries];
        cursor = page.nextCursor;
        if (first && cursor) this.setFolder(path, { entries, cursor, error: null });
      } while (cursor && entries.length < want);
      if (abort.signal.aborted) return;
      if (!cursor) entries = asInFinder(entries);
      this.running.delete(path);
      this.noteAsked(path);
      const gone = new Set(before?.entries.filter(entry => entry.kind === 'folder').map(entry => entry.path));
      for (const entry of entries) gone.delete(entry.path);
      const folders = new Map(this.state.folders);
      folders.set(path, { entries, cursor, reading: false, error: null, time });
      const open = new Set(this.state.open);
      if (!cursor) {
        for (const folder of gone) {
          for (const item of [...open]) if (isIn(item, folder)) open.delete(item);
          for (const item of [...folders.keys()]) if (isIn(item, folder)) folders.delete(item);
        }
      }
      this.set({ folders, open });
      if (deep) this.readOpenIn(path, all);
    } catch (error) {
      if (abort.signal.aborted) return;
      this.running.delete(path);
      this.setFolder(path, { entries: [], cursor: '', reading: false, error: codeOf(error) });
    }
  }

  private readOpenIn(path: string, all: boolean): void {
    for (const entry of this.state.folders.get(path)?.entries ?? []) {
      if (entry.kind !== 'folder' || !this.state.open.has(entry.path)) continue;
      const known = this.state.folders.get(entry.path);
      const inner = [...this.state.open].some(item => item !== entry.path && isIn(item, entry.path));
      if (!all && !inner && known && !known.error && known.time && known.time === entry.modTime) continue;
      void this.read(entry.path, { all, deep: true });
    }
  }

  private timeOf(path: string): string | null {
    return this.state.folders.get(parentPath(path))?.entries.find(entry => entry.path === path)?.modTime ?? null;
  }

  more(folder: string): void { void this.read(folder, { more: true }); }

  // ── what somebody does ──

  setOpen(path: string, open: boolean): void {
    const next = new Set(this.state.open);
    next.delete(path);
    if (open) next.add(path);
    this.set({ open: next });
    if (open) void this.read(path, { deep: true });
    else { this.running.get(path)?.abort(); this.running.delete(path); }
  }

  collapseAll(): void {
    const top = this.top();
    if (!top) return;
    this.set({ open: new Set([...this.state.open].filter(path => !isIn(path, top) || path === top)), scrollTop: 0 });
  }

  select(path: string | null): void { if (path !== this.state.selected) this.set({ selected: path }); }

  /** Kept without a render: the view scrolls itself. */
  setScroll(scrollTop: number): void { this.state.scrollTop = scrollTop; this.save(); }

  setHidden(hidden: boolean): void {
    if (hidden === this.state.hidden) return;
    this.state = { ...this.state, hidden };
    if (this.state.folders.size > 0) this.refresh({ all: true });
  }

  /** Files opens in this small window: for the first time in this folder, if there is one. */
  startIn(path: string | null): void {
    if (this.known) return;
    this.known = true;
    if (path) this.setRoot(path);
  }

  /** Puts another folder on top; null is the home folder. */
  setRoot(path: string | null): void {
    const next = path === null || trimSlash(path) === this.state.home ? null : trimSlash(path);
    if (next) rememberRecentFolder(next);
    if (next === this.state.root) { this.refresh(); return; }
    this.set({ root: next, scrollTop: 0, selected: null });
    this.refresh();
  }

  setQuery(query: string): void { if (query !== this.state.query) this.set({ query }); }

  /** Opens the folders on the way to `path`, selects it and brings it into
   *  view. False when it is not below the folder on top. */
  reveal(path: string): boolean {
    const top = this.top();
    if (!top || path === top || !isIn(path, top)) return false;
    const missing = foldersTo(path, top).filter(folder => !this.state.open.has(folder));
    this.set({ open: new Set([...this.state.open, ...missing]), selected: path, seek: this.state.seek + 1 });
    for (const folder of missing) void this.read(folder);
    return true;
  }

  // ── folders macOS asks about ──

  /** Desktop, Documents and Downloads, when a search of `root` would have to
   *  look into them: the ones somebody has opened, and the others. */
  protectedIn(root: string): { asked: string[]; rest: string[] } {
    const { home } = this.state;
    if (!home || !isIn(home, root)) return { asked: [], rest: [] };
    const folders = ['Documents', 'Desktop', 'Downloads'].map(name => joinPath(home, name));
    return { asked: folders.filter(path => this.asked.has(path)), rest: folders.filter(path => !this.asked.has(path)) };
  }

  ask(folders: readonly string[]): void {
    for (const folder of folders) this.asked.add(folder);
    this.set({});
  }

  private noteAsked(path: string): void {
    const { home } = this.state;
    if (!home) return;
    for (const name of ['Documents', 'Desktop', 'Downloads']) if (isIn(path, joinPath(home, name))) this.asked.add(joinPath(home, name));
  }

  resetForTests(): void {
    for (const abort of this.running.values()) abort.abort();
    this.running.clear();
    this.waiting = [];
    this.active = 0;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.state = { home: null, root: null, open: new Set(), selected: null, scrollTop: 0, hidden: false, query: '', seek: 0, folders: new Map(), error: null };
    this.restore();
  }
}

export function codeOf(error: unknown): string {
  return error instanceof LocalFilesError ? error.code : 'failed';
}

export const filesTree = new FilesTree();

export function useFilesTree(): TreeState {
  return useSyncExternalStore(filesTree.subscribe, filesTree.get, filesTree.get);
}
