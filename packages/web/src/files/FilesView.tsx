import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import {
  ChevronRight, Copy, Ellipsis, FileSymlink, Folder, FolderInput, FolderOpen, FolderSearch, FolderSymlink, FolderX, MessageSquarePlus, Package, Pin, PinOff,
  RefreshCw, Search, SearchX, X,
} from 'lucide-react';
import { loadLocalFolder, type LocalEntry } from '../api.js';
import { newTabEntry, useAnchoredMenu, useRowMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { desktopBridge } from '../desktop-bridge.js';
import { fileIcoKind } from '../editor/file-kind.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatchOptional } from '../operations/use-operations.js';
import '../operations/files.js';
import { FolderBar, type FolderNav, type FolderOverlay } from '../panels8/FolderBar.js';
import { displayPath, homeOf, linkPath, parentPath } from '../panels8/folder-nav.js';
import { updateV08Prefs, useV08Prefs } from '../settings/prefs-adapter.js';
import { Button, EmptyState } from '../ui/index.js';
import { DocIcon } from '../workbench/doc-icon.js';
import { OPENS, openHow, type OpenHow } from '../workbench/open-gesture.js';
import { codeOf, filesTree, useFilesTree, type TreeRow } from './files-tree.js';
import { SHOWN_RESULTS, useFileSearch, useMarks, type FileSearch } from './files-search.js';
import '../styles/panels-v08.css';
import '../styles/files.css';

type T = (key: string) => string;
type EntryRow = Extract<TreeRow, { kind: 'entry' }>;

/** Rows drawn beyond both edges, so a fast scroll shows no gap. */
const SPARE = 12;
const TYPE_AHEAD_MS = 700;

export interface FilesOptions {
  hidden: boolean;
  /** Search also in node_modules, caches and build folders. */
  ignored: boolean;
  /** Follow the file in the tab in front. */
  reveal: boolean;
  openOn: 'single-click' | 'double-click';
}

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path;

/** A folder in a sentence: the home folder has a name there. */
const inWords = (path: string, home: string | null, t: T) => (path === home ? t('files.home') : displayPath(path, home));

/** Shows a file in the tree, or offers to go to its folder. */
export function showInFiles(path: string, t: T): void {
  filesTree.setQuery('');
  if (filesTree.reveal(path)) return;
  toast({
    message: t('files.reveal.elsewhere').replace('{name}', nameOf(path)).replace('{folder}', inWords(filesTree.top() ?? '/', filesTree.get().home, t)),
    action: { label: t('files.reveal.go'), run: () => { filesTree.setRoot(parentPath(path)); filesTree.reveal(path); } },
  });
}

function usePins(): { pinned: (path: string) => boolean; toggle: (path: string) => void } {
  const { pinnedFolders } = useV08Prefs();
  return {
    pinned: path => pinnedFolders.includes(path),
    toggle: path => updateV08Prefs(prefs => ({
      ...prefs,
      pinnedFolders: prefs.pinnedFolders.includes(path) ? prefs.pinnedFolders.filter(item => item !== path) : [...prefs.pinnedFolders, path],
    })),
  };
}

/** Beside the sidebar's title: reload, and what else there is. */
export function FilesActions({ front, hidden, onHidden, onSettings }: {
  /** The file in the tab in front. */
  front: string | null;
  hidden: boolean;
  onHidden: (hidden: boolean) => void;
  onSettings: () => void;
}) {
  const t = useT();
  const openMenu = useAnchoredMenu();
  const { home, root } = useFilesTree();
  const pins = usePins();
  const top = root ?? home;
  return (
    <span className="side-acts">
      <button type="button" className="ib" data-testid="files-reload" aria-label={t('files.reload')} title={t('files.reload')} onClick={() => filesTree.refresh({ all: true })}>
        <RefreshCw aria-hidden />
      </button>
      <button type="button" className="ib" data-testid="files-menu" aria-label={t('files.more')} title={t('files.more')} aria-haspopup="menu"
              onClick={event => openMenu(event.currentTarget, [
                { id: 'hidden', label: t('files.showHidden'), checked: hidden, onSelect: () => onHidden(!hidden) },
                { id: 'collapse', label: t('files.collapseAll'), onSelect: () => filesTree.collapseAll() },
                { id: 'reveal', label: t('files.reveal'), disabled: !front, onSelect: () => { if (front) showInFiles(front, t); } },
                { kind: 'separator', id: 'sep-pin' },
                { id: 'pin', label: t(top && pins.pinned(top) ? 'files.unpinThis' : 'files.pinThis'), disabled: !top, onSelect: () => { if (top) pins.toggle(top); } },
                { kind: 'separator', id: 'sep-settings' },
                { id: 'settings', label: t('files.settings'), onSelect: onSettings },
              ])}>
        <Ellipsis aria-hidden />
      </button>
    </span>
  );
}

/**
 * The rail's Files (v0.8.4): one folder of this Mac as a tree, and a search by
 * name in it. It knows no session and no repo, so nothing in it changes when
 * another conversation comes to the front. What is picked opens in the tabs of
 * the view.
 */
export function FilesView({ nav, options, front, onOpenFile, onNewSession }: {
  nav: Pick<FolderNav, 'defaultWorkspace' | 'workspaces' | 'trees' | 'onPickFolder'>;
  options: FilesOptions;
  /** The file in the tab in front, as an absolute path. */
  front: string | null;
  onOpenFile: (path: string, how: OpenHow) => void;
  onNewSession: (folder: string) => void;
}) {
  const t = useT();
  const tree = useFilesTree();
  const section = useRef<HTMLElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [overlay, setOverlay] = useState<FolderOverlay>(null);
  const top = tree.root ?? tree.home;
  /** For showing paths: an older Host doesn't say where home is. */
  const home = tree.home ?? homeOf(top);
  filesTree.trees = nav.trees;

  useLayoutEffect(() => filesTree.setHidden(options.hidden), [options.hidden]);
  // Read when Files comes on screen and when the window comes back.
  useEffect(() => {
    void filesTree.start();
    const back = () => filesTree.refresh();
    window.addEventListener('focus', back);
    return () => { window.removeEventListener('focus', back); filesTree.saveNow(); };
  }, []);
  useEffect(() => {
    if (!options.reveal || !front || !top || front === filesTree.revealed) return;
    filesTree.revealed = front;
    filesTree.reveal(front);
  }, [front, options.reveal, top]);

  // ⌘F while Files has the focus, or nothing has.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f') return;
      if (event.target !== document.body && !section.current?.contains(event.target as Node)) return;
      event.preventDefault();
      field.current?.focus();
      field.current?.select();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const dispatch = useOperationDispatchOptional();
  const pins = usePins();
  const finder = (path: string) => dispatch?.('files.openExternal', { absolutePath: path, target: { kind: 'builtin', builtin: 'finder' } });
  const copy = (value: string) => { void navigator.clipboard?.writeText(value).catch(() => undefined); };

  const showFolder = (path: string) => { if (filesTree.reveal(path)) filesTree.setOpen(path, true); else filesTree.setRoot(path); };
  /** A link is never opened in place: it leads to where the original is. */
  const follow = async (link: LocalEntry, how: OpenHow) => {
    if (link.linkTarget === null) { toast({ message: t('files.link.broken').replace('{name}', link.name) }); return; }
    const target = linkPath(link.path, link.linkTarget);
    if (link.linkIsDir === false) { onOpenFile(target, how); return; }
    try {
      // The Host can't tell before it looks, and it looks where somebody clicks.
      if (link.linkIsDir === null) await loadLocalFolder(target);
      filesTree.setQuery('');
      showFolder(target);
    } catch (error) {
      const code = codeOf(error);
      if (code === 'not_a_folder') onOpenFile(target, how);
      else toast({ message: code === 'not_found' ? t('files.link.broken').replace('{name}', link.name) : problem(code, t).text });
    }
  };
  const open = (entry: LocalEntry, how: OpenHow = openHow()) => {
    if (entry.kind === 'link') void follow(entry, how);
    else if (entry.kind === 'folder') { filesTree.setQuery(''); showFolder(entry.path); }
    else onOpenFile(entry.path, how);
  };
  const menuOf = (entry: LocalEntry, { found = false, isOpen = false } = {}): ContextMenuEntry[] => {
    const folder = entry.kind === 'folder';
    const show = () => { filesTree.setQuery(''); filesTree.reveal(entry.path); };
    return [
      { id: 'open', label: t(isOpen ? 'files.close' : 'rowMenu.open'), onSelect: () => (folder && !found ? filesTree.setOpen(entry.path, !isOpen) : open(entry)) },
      ...(folder ? [
        { id: 'top', label: t('files.openAsTop'), icon: FolderInput, onSelect: () => { filesTree.setQuery(''); filesTree.setRoot(entry.path); } },
        { kind: 'separator' as const, id: 'sep-session' },
        { id: 'session', label: t('files.newSession'), icon: MessageSquarePlus, onSelect: () => onNewSession(entry.path) },
      ] : [newTabEntry(t, () => open(entry))]),
      { kind: 'separator', id: 'sep-place' },
      ...(found && !folder ? [{ id: 'show', label: t('files.showInFolder'), icon: FolderSearch, onSelect: show }] : []),
      { id: 'finder', label: t('coding.sidebar.ws.reveal'), icon: FolderOpen, onSelect: () => { finder(entry.path); } },
      { id: 'path', label: t('sheet.copyPath'), icon: Copy, onSelect: () => copy(entry.path) },
      { id: 'name', label: t('files.copyName'), onSelect: () => copy(entry.name) },
      ...(folder ? [
        { kind: 'separator' as const, id: 'sep-pin' },
        { id: 'pin', label: t(pins.pinned(entry.path) ? 'files.unpin' : 'files.pin'), icon: pins.pinned(entry.path) ? PinOff : Pin, onSelect: () => pins.toggle(entry.path) },
      ] : []),
    ];
  };

  const query = tree.query.trim();
  const { asked, rest } = top ? filesTree.protectedIn(top) : { asked: [], rest: [] };
  const search = useFileSearch(query, top, asked, options);
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => { setPicked(null); }, [query]);
  const found = search.results;
  const active = Math.max(0, found.findIndex(entry => entry.path === picked));
  const move = (by: 1 | -1) => {
    if (!query) { section.current?.querySelector<HTMLElement>('.ft-row[tabindex="0"]')?.focus(); return; }
    const next = (active + by + found.length) % found.length;
    if (!found[next]) return;
    setPicked(found[next]!.path);
    document.getElementById(`files-result-${next}`)?.scrollIntoView?.({ block: 'nearest' });
  };
  const bar: FolderNav = { ...nav, root: tree.home ?? '', sessionLabel: null };
  const failed = top ? tree.folders.get(top)?.error ?? null : tree.error;
  return (
    <section ref={section} className="sv files" data-testid="files-view" data-own-find
             onKeyDown={event => {
               if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key.toLowerCase() !== 'g') return;
               event.preventDefault();
               setOverlay('goto');
             }}>
      <FolderBar nav={bar} current={top ?? ''} home={home} overlay={overlay} setOverlay={setOverlay}
                 onGo={path => { filesTree.setQuery(''); filesTree.setRoot(path); }} testId="files-root" />
      <SearchField field={field} value={tree.query} listId={query ? 'files-results' : undefined} activeId={query && found.length ? `files-result-${active}` : undefined}
                   onMove={move} onEnter={() => { if (query && found[active]) open(found[active]!); }} />
      {query ? (
        <Results query={query} search={search} active={active} onPick={setPicked} where={inWords(top ?? '', home, t)} home={home} options={options} open={open} menuOf={menuOf}
                 rest={rest} onAsk={() => { filesTree.ask(rest); field.current?.focus(); }} />
      ) : failed ? (
        <Failed code={failed} onRetry={() => filesTree.refresh({ all: true })} onHome={tree.root && tree.home && failed !== 'permission_denied' ? () => filesTree.setRoot(null) : null}
                onSwitch={() => setOverlay('switcher')} />
      ) : <Tree options={options} open={open} menuOf={menuOf} />}
    </section>
  );
}

function SearchField({ field, value, listId, activeId, onMove, onEnter }: {
  field: RefObject<HTMLInputElement | null>;
  value: string;
  /** The list it moves through, and the row picked there. */
  listId: string | undefined;
  activeId: string | undefined;
  onMove: (by: 1 | -1) => void;
  onEnter: () => void;
}) {
  const t = useT();
  return (
    <label className="ft-search">
      <Search aria-hidden />
      <input ref={field} type="text" role="combobox" value={value} placeholder={t('files.search')} aria-label={t('files.search')} spellCheck={false} autoComplete="off"
             data-testid="files-search" aria-autocomplete="list" aria-expanded={!!listId} aria-controls={listId} aria-activedescendant={activeId}
             onChange={event => filesTree.setQuery(event.target.value)}
             onKeyDown={event => {
               if (event.nativeEvent.isComposing) return;
               if (event.key === 'Escape') {
                 if (value) filesTree.setQuery(''); else onMove(1);
               } else if (event.key === 'ArrowDown') onMove(1);
               else if (event.key === 'ArrowUp') onMove(-1);
               else if (event.key === 'Enter') onEnter();
               else return;
               event.preventDefault();
               event.stopPropagation();
             }} />
      {value && (
        <button type="button" className="ft-clear" aria-label={t('common.clear')} title={t('common.clear')} data-testid="files-search-clear"
                onClick={() => { filesTree.setQuery(''); field.current?.focus(); }}>
          <X aria-hidden />
        </button>
      )}
    </label>
  );
}

function EntryIcon({ entry, open = false }: { entry: LocalEntry; open?: boolean }): ReactNode {
  const Icon = entry.kind === 'folder' ? (open ? FolderOpen : Folder)
    : entry.kind === 'package' ? Package
    : entry.kind === 'link' ? (entry.linkIsDir ? FolderSymlink : FileSymlink) : null;
  return <span className="ft-icon" data-kind={entry.kind}>{Icon ? <Icon aria-hidden /> : <DocIcon kind={fileIcoKind(entry.name)} />}</span>;
}

/** What a row says when you rest on it, and to a screen reader. */
const titleOf = (entry: LocalEntry, t: T) => (entry.kind === 'link' && entry.linkTarget !== null ? `${entry.path}\n${t('files.link.to').replace('{target}', entry.linkTarget)}` : entry.path);
const labelOf = (entry: LocalEntry, t: T) => (entry.kind === 'link' && entry.linkTarget !== null ? `${entry.name}, ${t('files.link.to').replace('{target}', entry.linkTarget)}` : entry.name);

// ── the tree ──

/** The height of the list and of a row, which the density setting changes. */
function useSizes(box: RefObject<HTMLElement | null>, probe: RefObject<HTMLElement | null>) {
  const [sizes, setSizes] = useState({ height: 600, row: 28 });
  useLayoutEffect(() => {
    const measure = () => {
      const next = { height: box.current?.clientHeight || 600, row: probe.current?.offsetHeight || 28 };
      setSizes(old => (old.height === next.height && old.row === next.row ? old : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    if (box.current) observer.observe(box.current);
    if (probe.current) observer.observe(probe.current);
    return () => observer.disconnect();
  }, [box, probe]);
  return sizes;
}

function Tree({ options, open, menuOf }: {
  options: FilesOptions;
  open: (entry: LocalEntry) => void;
  menuOf: (entry: LocalEntry, state: { isOpen: boolean }) => ContextMenuEntry[];
}) {
  const t = useT();
  const state = useFilesTree();
  const rowMenu = useRowMenu();
  const rows = filesTree.rows();
  const box = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLDivElement>(null);
  const { height, row } = useSizes(box, probe);
  const [scrollTop, setScrollTop] = useState(state.scrollTop);
  /** The place to go back to, until its rows are there or somebody scrolls. */
  const back = useRef<number | null>(state.scrollTop);
  const seen = useRef(state.seek);
  const seeking = useRef(false);
  const focusNext = useRef(false);
  const typed = useRef({ text: '', at: 0 });
  const top = state.root ?? state.home;

  const at = rows.findIndex(item => item.path === state.selected && item.kind === 'entry');
  /** The one row that Tab goes to. */
  const active = at >= 0 ? at : rows.findIndex(item => item.kind === 'entry');

  useLayoutEffect(() => { back.current = filesTree.get().scrollTop; }, [top]);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    if (state.seek !== seen.current) { seen.current = state.seek; seeking.current = true; back.current = null; }
    if (seeking.current && at >= 0) {
      seeking.current = false;
      const y = at * row;
      if (y < element.scrollTop || y + row > element.scrollTop + element.clientHeight) element.scrollTop = Math.max(0, y - (element.clientHeight - row) / 2);
    }
    if (back.current !== null) {
      const place = back.current;
      if (Math.abs(element.scrollTop - place) > 1) element.scrollTop = place;
      if (Math.abs(element.scrollTop - place) <= 1) back.current = null;
    }
  }, [rows, at, row, state.seek]);
  useLayoutEffect(() => {
    if (!focusNext.current || at < 0) return;
    focusNext.current = false;
    const element = box.current!;
    const y = at * row;
    if (y < element.scrollTop) element.scrollTop = y;
    else if (y + row > element.scrollTop + element.clientHeight) element.scrollTop = y + row - element.clientHeight;
    element.querySelector<HTMLElement>('.ft-row[tabindex="0"]')?.focus({ preventScroll: true });
  });

  const from = Math.max(0, Math.floor(scrollTop / row) - SPARE);
  const to = Math.min(rows.length, Math.ceil((scrollTop + height) / row) + SPARE);
  // The rest of a very large folder comes when its last row does.
  const more = rows.slice(from, to).find(item => item.kind === 'note' && item.note === 'more') as Extract<TreeRow, { kind: 'note' }> | undefined;
  useEffect(() => { if (more) filesTree.more(more.folder); }, [more]);

  const go = (index: number) => {
    const item = rows[index];
    if (item?.kind !== 'entry') return;
    back.current = null;
    focusNext.current = true;
    filesTree.select(item.path);
    if (item.path === state.selected) box.current?.querySelector<HTMLElement>('.ft-row[tabindex="0"]')?.focus();
  };
  const step = (index: number, by: 1 | -1) => {
    let next = index + by;
    while (rows[next] && rows[next]!.kind !== 'entry') next += by;
    go(next);
  };
  const near = (index: number) => {
    let next = Math.max(0, Math.min(rows.length - 1, index));
    while (next > 0 && rows[next]!.kind !== 'entry') next -= 1;
    go(next);
  };
  const onKey = (event: ReactKeyboardEvent) => {
    const item = rows[active];
    if (event.defaultPrevented || item?.kind !== 'entry' || !(event.target as Element).matches('.ft-row')) return;
    if ((event.metaKey || event.ctrlKey || event.altKey) && event.key !== 'Enter') return;
    const folder = item.entry.kind === 'folder';
    const page = Math.max(1, Math.floor(height / row) - 1);
    switch (event.key) {
      case 'ArrowDown': step(active, 1); break;
      case 'ArrowUp': step(active, -1); break;
      case 'Home': near(0); break;
      case 'End': near(rows.length - 1); break;
      case 'PageDown': near(active + page); break;
      case 'PageUp': near(active - page); break;
      case 'ArrowRight':
        if (folder && !item.open) filesTree.setOpen(item.path, true);
        else if (folder) step(active, 1);
        break;
      case 'ArrowLeft':
        if (item.open) filesTree.setOpen(item.path, false);
        else if (item.depth > 0) go(rows.findIndex(other => other.path === parentPath(item.path)));
        break;
      case 'Enter':
      case ' ':
        if (folder) filesTree.setOpen(item.path, !item.open); else open(item.entry);
        break;
      default: {
        if (event.key.length !== 1) return;
        const now = Date.now();
        const again = now - typed.current.at < TYPE_AHEAD_MS;
        typed.current = { text: (again ? typed.current.text : '') + event.key.toLowerCase(), at: now };
        const { text } = typed.current;
        const start = text.length > 1 ? active : active + 1;
        const index = [...rows.keys()].map(key => (key + start) % rows.length)
          .find(key => rows[key]!.kind === 'entry' && (rows[key] as EntryRow).entry.name.toLowerCase().startsWith(text));
        if (index !== undefined) go(index);
      }
    }
    event.preventDefault();
  };

  const entryRow = (item: EntryRow, index: number) => {
    const { entry } = item;
    const folder = entry.kind === 'folder';
    const select = () => { back.current = null; filesTree.select(entry.path); };
    return (
      <div key={item.path} role="treeitem" className="ft-row" tabIndex={index === active ? 0 : -1} style={{ top: index * row, paddingLeft: `calc(4px + ${item.depth} * var(--ft-step))` }}
           aria-level={item.depth + 1} aria-posinset={item.index + 1} aria-setsize={item.count} aria-selected={item.path === state.selected} aria-label={labelOf(entry, t)}
           {...(folder ? { 'aria-expanded': item.open } : OPENS)} title={titleOf(entry, t)} data-hidden={entry.hidden || undefined} data-path={entry.path}
           {...rowMenu(entry.name, menuOf(entry, { isOpen: item.open }))}
           onClick={event => {
             select();
             event.currentTarget.focus({ preventScroll: true });
             if (folder) filesTree.setOpen(entry.path, !item.open);
             else if (options.openOn === 'single-click' || openHow().background) open(entry);
           }}
           onDoubleClick={() => { if (!folder && options.openOn !== 'single-click') open(entry); }}>
        <span className="ft-twist">{folder && <ChevronRight aria-hidden />}</span>
        <EntryIcon entry={entry} open={item.open} />
        <span className="ft-name">{entry.name}</span>
      </div>
    );
  };
  const draw = (item: TreeRow | undefined, index: number): ReactNode => {
    if (!item || item.kind === 'space') return null;
    if (item.kind === 'entry') return entryRow(item, index);
    const { text } = item.note === 'error' ? problem(item.error!, t) : { text: t(item.note === 'empty' ? 'panels8.folder.empty' : 'panels8.folder.loading') };
    return (
      <div key={item.path} role="treeitem" aria-level={item.depth + 1} aria-disabled className={`ft-note${item.note === 'error' ? ' ft-note-error' : ''}`} data-testid={`files-note-${item.note}`}
           style={{ top: index * row, paddingLeft: `calc(24px + ${item.depth} * var(--ft-step))` }}>
        <span title={text}>{text}</span>
        {item.note === 'error' && item.error === 'permission_denied' && <PrivacyButton />}
      </div>
    );
  };
  return (
    <div ref={box} className="ft-scroll" data-testid="files-scroll"
         onScroll={event => {
           const y = event.currentTarget.scrollTop;
           // In this frame: a fast scroll must not show rows that aren't drawn yet.
           flushSync(() => setScrollTop(y));
           if (back.current === null) filesTree.setScroll(y);
         }}
         onWheel={() => { back.current = null; }} onPointerDown={() => { back.current = null; }}>
      <div ref={probe} className="ft-probe" aria-hidden />
      <div role="tree" aria-label={top ? inWords(top, state.home, t) : t('ide.view.files')} className="ft-tree" data-testid="files-tree" aria-busy={!!state.folders.get(top ?? '')?.reading} style={{ height: rows.length * row }} onKeyDown={onKey}>
        {(active >= 0 && active < from) && draw(rows[active], active)}
        {rows.slice(from, to).map((item, offset) => draw(item, from + offset))}
        {(active >= to) && draw(rows[active], active)}
      </div>
    </div>
  );
}

// ── the search ──

function Results({ query, search, active, onPick, where, home, options, open, menuOf, rest, onAsk }: {
  query: string;
  search: FileSearch;
  active: number;
  onPick: (path: string) => void;
  /** The folder searched, as it is shown. */
  where: string;
  home: string | null;
  options: FilesOptions;
  open: (entry: LocalEntry) => void;
  menuOf: (entry: LocalEntry, state: { found: true }) => ContextMenuEntry[];
  /** Folders left out until somebody asks for them. */
  rest: readonly string[];
  onAsk: () => void;
}) {
  const t = useT();
  const rowMenu = useRowMenu();
  const marks = useMarks(query);
  const found = search.results;
  const names = (folders: readonly string[]) => {
    const all = folders.map(nameOf);
    return all.length < 2 ? all.join('') : t('files.and').replace('{first}', all.slice(0, -1).join(', ')).replace('{last}', all.at(-1)!);
  };
  const answered = search.query !== null;
  const cut = search.limits.some(limit => limit !== 'results');
  return (
    <>
      <p className="visually-hidden" role="status">{answered && !search.searching ? t('files.search.count').replace('{n}', String(found.length)) : ''}</p>
      <div className="ft-scroll" data-testid="files-found" aria-busy={search.searching}>
        <div id="files-results" role="listbox" aria-label={t('files.search.results')} className="ft-results">
          {found.map((entry, index) => (
            <div key={entry.path} id={`files-result-${index}`} role="option" aria-selected={index === active} className="ft-hit" title={titleOf(entry, t)} data-path={entry.path}
                 {...(entry.kind === 'folder' ? {} : OPENS)} {...rowMenu(entry.name, menuOf(entry, { found: true }))}
                 onMouseDown={event => { if (event.button === 0) onPick(entry.path); }}
                 onClick={() => { if (options.openOn === 'single-click' || entry.kind === 'folder' || openHow().background) open(entry); }}
                 onDoubleClick={() => { if (entry.kind !== 'folder' && options.openOn !== 'single-click') open(entry); }}>
              <EntryIcon entry={entry} />
              <span className="ft-hit-text">
                <span className="ft-name">{marks(entry.name).map((part, key) => (part.hit ? <mark key={key}>{part.text}</mark> : part.text))}</span>
                <span className="ft-in"><bdi>{displayPath(parentPath(entry.path), home)}</bdi></span>
              </span>
            </div>
          ))}
        </div>
        {!answered && search.searching && <p className="ft-line" data-testid="files-searching">{t('files.search.searching')}</p>}
        {answered && !search.error && !search.searching && found.length === 0 && (
          <EmptyState className="ft-empty" kind="no-results" data-testid="files-nothing" icon={<SearchX />} title={t('files.search.none').replace('{query}', query)}
                      description={t('files.search.noneWhere').replace('{folder}', where)} />
        )}
        {search.error && <Failed code={search.error} />}
        {!search.searching && search.limits.includes('results') && <p className="ft-line" data-testid="files-limit-results">{t('files.search.best').replace('{n}', String(SHOWN_RESULTS))}</p>}
        {!search.searching && cut && <p className="ft-line" data-testid="files-limit-cut">{t('files.search.cut').replace('{folder}', where)}</p>}
        {search.denied.length > 0 && (
          <div className="ft-line" data-testid="files-denied">{t('files.search.denied').replace('{folders}', names(search.denied))} <PrivacyButton /></div>
        )}
        {rest.length > 0 && (
          <button type="button" className="ft-offer" data-testid="files-offer" onClick={onAsk}>
            {t('files.search.offer').replace('{folders}', names(rest))}
          </button>
        )}
      </div>
    </>
  );
}

// ── what went wrong ──

function problem(code: string, t: T): { text: string; more?: string } {
  switch (code) {
    case 'permission_denied': return { text: t('files.error.permission'), more: t('files.error.permissionMore') };
    case 'not_found':
    case 'not_a_folder': return { text: t('files.error.gone') };
    case 'scan_limit': return { text: t('files.error.large') };
    case 'unavailable': return { text: t('panels8.folder.gated') };
    case 'desktop_client_required':
    case 'desktop_origin_required':
    case 'unauthorized': return { text: t('files.error.desktop'), more: t('files.error.desktopMore') };
    default: return { text: t('panels8.folder.failed') };
  }
}

/** macOS asks once. After a no, only its settings can change it. */
function PrivacyButton() {
  const t = useT();
  const files = desktopBridge()?.files;
  if (!files?.openPrivacySettings) return null;
  return <button type="button" className="ft-link" data-testid="files-privacy" onClick={() => { void files.openPrivacySettings!(); }}>{t('files.error.settings')}</button>;
}

function Failed({ code, onRetry, onHome, onSwitch }: { code: string; onRetry?: () => void; onHome?: (() => void) | null; onSwitch?: () => void }) {
  const t = useT();
  const { text, more } = problem(code, t);
  const elsewhere = ['unavailable', 'desktop_client_required', 'desktop_origin_required', 'unauthorized'].includes(code);
  return (
    <EmptyState className="ft-empty" kind="unavailable" data-testid="files-failed" data-code={code} icon={<FolderX />} title={text} {...(more ? { description: more } : {})}
                action={<>
                  {code === 'permission_denied' && <PrivacyButton />}
                  {elsewhere && onSwitch && <Button size="sm" onClick={onSwitch}>{t('panels8.folder.switch')}</Button>}
                  {!elsewhere && onHome && <Button size="sm" onClick={onHome}>{t('files.error.home')}</Button>}
                  {!elsewhere && onRetry && <Button size="sm" onClick={onRetry}>{t('editor.retry')}</Button>}
                </>} />
  );
}
