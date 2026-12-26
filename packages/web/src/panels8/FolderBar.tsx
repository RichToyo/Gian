import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { Check, ChevronsUpDown, Clock, File, Folder, FolderGit2, FolderPlus, House, Info, Pin } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { useV08Prefs } from '../settings/prefs-adapter.js';
import {
  FOLDER_LIMIT, FolderGatedError, canBrowse, completeFolder, displayPath, expandPath, listFolder, trimSlash, useRecentFolders,
  type FolderEntry, type TreeRoot,
} from './folder-nav.js';

/** Where the bar can go: beside a Session (its Files), and in the rail's Files. */
export interface FolderNav {
  /** What Home goes back to: the Session's own folder (its working tree), or
   *  the home folder ('' while it is not known). */
  root: string;
  /** The Session's workspace, for "This session · {name}"; null in Files. */
  sessionLabel: string | null;
  /** Settings › General › Default Workspace (or the Host's workspace root). */
  defaultWorkspace: string | null;
  /** Gian Workspaces, each with a line under its name. */
  workspaces: ReadonlyArray<{ id: string; name: string; path: string; sub?: string }>;
  /** Working trees the Host serves (also an older one lists these). */
  trees: readonly TreeRoot[];
  /** Open Folder…: the desktop picker; absent where there is none. */
  onPickFolder?: () => Promise<string | null>;
}

export type FolderOverlay = 'goto' | 'switcher' | null;

function basename(path: string): string {
  const clean = trimSlash(path);
  return clean.slice(clean.lastIndexOf('/') + 1) || clean;
}

function crumbsOf(path: string, home: string | null): Array<{ label: string; path: string }> {
  if (!path) return [];
  const clean = trimSlash(path);
  const underHome = !!home && (clean === home || clean.startsWith(`${home}/`));
  const start = underHome ? home! : '';
  const rest = clean.slice(start.length).split('/').filter(Boolean);
  const out = [{ label: underHome ? '~' : '/', path: underHome ? home! : '/' }];
  let at = start;
  for (const part of rest) {
    at = `${at}/${part}`;
    out.push({ label: part, path: at });
  }
  return out;
}

/** Home · editable breadcrumb · folder switcher (mock 8 `pbar`, Q19). */
export function FolderBar({ nav, current, home, overlay, setOverlay, onGo, testId }: {
  nav: FolderNav;
  /** Absolute folder being shown (the root when at Home). */
  current: string;
  home: string | null;
  overlay: FolderOverlay;
  setOverlay: (overlay: FolderOverlay) => void;
  /** Shows a folder; null is Home. */
  onGo: (path: string | null) => void;
  testId: string;
}) {
  const t = useT();
  const atHome = !!current && trimSlash(current) === trimSlash(nav.root);
  const go = (path: string | null) => {
    onGo(path);
    setOverlay(null);
  };
  const crumbs = crumbsOf(current, home);
  // A path too long for the bar shows its end: that is where you are.
  const crumbsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (crumbsRef.current) crumbsRef.current.scrollLeft = crumbsRef.current.scrollWidth; });
  return (
    <div className="s8-folder" data-testid={testId} title={current}>
      <div className="s8-pbar">
        <button type="button" className={`s8-ibtn${atHome ? ' on' : ''}`} aria-label={t('panels8.folder.homeLabel')} disabled={!nav.root}
                title={t(nav.sessionLabel === null ? 'panels8.folder.homeFolder' : 'panels8.folder.home')}
                data-testid="s8-folder-home" onClick={() => go(null)}>
          <House aria-hidden />
        </button>
        <div ref={crumbsRef} className={`s8-crumbs${overlay === 'goto' ? ' editing' : ''}`} title={t('panels8.folder.crumbsTitle')} data-testid="s8-crumbs">
          {crumbs.map((crumb, index) => (
            <span key={crumb.path} className="s8-cr-wrap">
              {index > 0 && <span className="s8-crs" aria-hidden>/</span>}
              <button type="button" className={`s8-cr${index === crumbs.length - 1 ? ' last' : ''}`} data-testid={`s8-crumb-${index}`}
                      aria-current={index === crumbs.length - 1 ? 'location' : undefined}
                      onClick={() => go(crumb.path)}>{crumb.label}</button>
            </span>
          ))}
          <button type="button" className="s8-cr-end" aria-label={t('panels8.folder.typePath')} data-testid="s8-crumb-end"
                  onClick={() => setOverlay(overlay === 'goto' ? null : 'goto')} />
        </div>
        <button type="button" className={`s8-ibtn${overlay === 'switcher' ? ' on' : ''}`} aria-label={t('panels8.folder.switch')} title={t('panels8.folder.switch')}
                aria-expanded={overlay === 'switcher'} data-testid="s8-folder-switch" onClick={() => setOverlay(overlay === 'switcher' ? null : 'switcher')}>
          <ChevronsUpDown aria-hidden />
        </button>
      </div>
      {overlay === 'goto' && (
        <GotoPopover start={current} home={home} trees={nav.trees} onGo={go} onClose={() => setOverlay(null)} />
      )}
      {overlay === 'switcher' && (
        <SwitcherPopover nav={nav} current={current} atHome={atHome} home={home} onGo={go} onClose={() => setOverlay(null)} />
      )}
    </div>
  );
}

function useDismiss(ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const node = ref.current;
      if (!node || node.contains(event.target as Node)) return;
      // The bar's own buttons toggle the popover themselves.
      if ((event.target as Element | null)?.closest?.('.s8-pbar')) return;
      onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [ref, onClose]);
}

/** Go to folder (⌘⇧G): type a path, Tab completes, ↵ opens, Esc closes. */
function GotoPopover({ start, home, trees, onGo, onClose }: {
  start: string;
  home: string | null;
  trees: readonly TreeRoot[];
  onGo: (path: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState(() => `${displayPath(trimSlash(start), home)}/`);
  const [rows, setRows] = useState<string[]>([]);
  const [selected, setSelected] = useState(0);
  const [moved, setMoved] = useState(false);
  useDismiss(ref, onClose);
  const treesKey = trees.map(tree => `${tree.id}=${tree.path}`).join('|');
  const treesRef = useRef(trees);
  treesRef.current = trees;
  const base = trimSlash(start);
  const expanded = expandPath(value, home, base);
  const parent = /\/$/.test(value.trim()) ? expanded : expanded.slice(0, Math.max(1, expanded.lastIndexOf('/')));
  const browsable = canBrowse(parent, trees);
  useEffect(() => {
    let live = true;
    void completeFolder(value, home, base, treesRef.current).then(next => {
      if (!live) return;
      setRows(next);
      setSelected(0);
    });
    return () => { live = false; };
  }, [value, home, base, treesKey]);
  const shown = rows.map(path => `${displayPath(path, home)}/`);
  const ghost = shown[0]?.startsWith(value) ? shown[0].slice(value.length) : '';
  const onKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    if (event.key === 'ArrowDown' && rows.length) { event.preventDefault(); setMoved(true); setSelected(i => (i + 1) % rows.length); return; }
    if (event.key === 'ArrowUp' && rows.length) { event.preventDefault(); setMoved(true); setSelected(i => (i - 1 + rows.length) % rows.length); return; }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      if (shown[selected]) { setValue(shown[selected]!); setMoved(false); }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      onGo(moved && rows[selected] ? rows[selected]! : expanded);
    }
  };
  return (
    <div ref={ref} className="s8-pop s8-goto" role="dialog" aria-label={t('panels8.folder.goto.title')} data-testid="s8-goto">
      <div className="s8-pop-k">{t('panels8.folder.goto.title')}<kbd>⌘⇧G</kbd></div>
      <label className="s8-goto-in">
        <Folder aria-hidden />
        <span className="s8-goto-field">
          <input autoFocus value={value} spellCheck={false} aria-label={t('panels8.folder.goto.input')} data-testid="s8-goto-input"
                 aria-controls="s8-goto-rows" aria-activedescendant={rows.length ? `s8-goto-row-${selected}` : undefined}
                 onChange={event => { setValue(event.target.value); setMoved(false); }} onKeyDown={onKey} />
          {ghost && <span className="s8-goto-ghost" aria-hidden><span>{value}</span>{ghost}</span>}
        </span>
      </label>
      <div id="s8-goto-rows" role="listbox" aria-label={t('panels8.folder.goto.title')}>
        {shown.map((label, index) => {
          const cut = label.lastIndexOf('/', label.length - 2) + 1;
          return (
            <div key={rows[index]} id={`s8-goto-row-${index}`} role="option" aria-selected={index === selected}
                 className={`s8-goto-r${index === selected ? ' on' : ''}`} data-testid={`s8-goto-row-${index}`}
                 onMouseDown={event => event.preventDefault()} onClick={() => onGo(rows[index]!)}>
              <Folder aria-hidden /><span>{label.slice(0, cut)}<b>{label.slice(cut)}</b></span>
              {index === selected && <kbd>Tab</kbd>}
            </div>
          );
        })}
        {!browsable && <p className="s8-gate" data-testid="s8-goto-gated"><Info aria-hidden />{t('panels8.folder.goto.gated')}</p>}
      </div>
      <div className="s8-pop-f">{t('panels8.folder.goto.foot')}</div>
    </div>
  );
}

/** Switch folder: this Session, Default Workspace, Gian Workspaces,
 *  Pinned, Recent and Open Folder… (mock 8 `qsw`). */
function SwitcherPopover({ nav, current, atHome, home, onGo, onClose }: {
  nav: FolderNav;
  current: string;
  atHome: boolean;
  home: string | null;
  onGo: (path: string | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const prefs = useV08Prefs();
  const recent = useRecentFolders();
  const [picking, setPicking] = useState(false);
  useDismiss(ref, onClose);
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus(); }, []);
  const here = trimSlash(current);
  const sections = useMemo(() => {
    const out: Array<{ key: string; label?: string; rows: Array<{ id: string; icon: 'home' | 'folder' | 'repo' | 'pin' | 'clock'; title: string; sub: string; path: string | null }> }> = [];
    if (nav.sessionLabel !== null) {
      out.push({ key: 'session', rows: [{ id: 'session', icon: 'home', title: t('panels8.folder.this').replace('{name}', nav.sessionLabel), sub: t('panels8.folder.thisSub').replace('{path}', displayPath(nav.root, home)), path: null }] });
    } else if (nav.root) {
      out.push({ key: 'home', rows: [{ id: 'home', icon: 'home', title: t('panels8.folder.homeLabel'), sub: nav.root, path: null }] });
    }
    if (nav.defaultWorkspace) {
      out.push({ key: 'default', rows: [{ id: 'default', icon: 'folder', title: t('panels8.folder.default'), sub: t('panels8.folder.defaultSub').replace('{path}', displayPath(nav.defaultWorkspace, home)), path: nav.defaultWorkspace }] });
    }
    const workspaces = nav.workspaces.filter(ws => trimSlash(ws.path) !== trimSlash(nav.root));
    if (workspaces.length) out.push({ key: 'workspaces', label: t('panels8.folder.workspaces'), rows: workspaces.map(ws => ({ id: `ws-${ws.id}`, icon: 'repo', title: ws.name, sub: ws.sub ? `${displayPath(ws.path, home)} · ${ws.sub}` : displayPath(ws.path, home), path: ws.path })) });
    if (prefs.pinnedFolders.length) out.push({ key: 'pinned', label: t('panels8.folder.pinned'), rows: prefs.pinnedFolders.map(path => ({ id: `pin-${path}`, icon: 'pin', title: basename(path), sub: displayPath(path, home), path })) });
    if (recent.length) out.push({ key: 'recent', label: t('panels8.folder.recent'), rows: recent.map(path => ({ id: `recent-${path}`, icon: 'clock', title: basename(path), sub: displayPath(path, home), path })) });
    return out;
  }, [t, nav, home, prefs.pinnedFolders, recent]);
  const gatedAny = sections.some(section => section.rows.some(row => row.path && !canBrowse(row.path, nav.trees)));
  const pick = async () => {
    if (!nav.onPickFolder || picking) return;
    setPicking(true);
    try {
      const path = await nav.onPickFolder();
      if (path) onGo(path);
    } finally {
      setPicking(false);
    }
  };
  const Icon = ({ kind }: { kind: 'home' | 'folder' | 'repo' | 'pin' | 'clock' }) => {
    const C = kind === 'home' ? House : kind === 'repo' ? FolderGit2 : kind === 'pin' ? Pin : kind === 'clock' ? Clock : Folder;
    return <span className="s8-qs-ic"><C aria-hidden /></span>;
  };
  return (
    <div ref={ref} className="s8-pop s8-qsw" role="menu" aria-label={t('panels8.folder.switch')} data-testid="s8-switcher"
         onKeyDown={event => {
           if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
           if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') { event.preventDefault(); void pick(); }
         }}>
      {sections.map(section => (
        <div key={section.key} className="s8-qs-sec">
          {section.label && <div className="s8-pop-k">{section.label}</div>}
          {section.rows.map(row => {
            const on = row.path === null ? atHome : !atHome && trimSlash(row.path) === here;
            const gated = !!row.path && !canBrowse(row.path, nav.trees);
            return (
              <button key={row.id} type="button" role="menuitemradio" aria-checked={on} className={`s8-qs-r${on ? ' on' : ''}`}
                      disabled={gated} title={gated ? t('panels8.folder.gated') : row.sub} data-testid={`s8-place-${row.id}`}
                      onClick={() => onGo(row.path)}>
                <Icon kind={row.icon} />
                <span className="s8-qs-t"><b>{row.title}</b><small>{gated ? `${row.sub} · ${t('panels8.folder.gatedShort')}` : row.sub}</small></span>
                {on && <Check aria-hidden className="s8-qs-check" />}
              </button>
            );
          })}
        </div>
      ))}
      {gatedAny && <p className="s8-gate" data-testid="s8-switcher-gated"><Info aria-hidden />{t('panels8.folder.gated')}</p>}
      <button type="button" role="menuitem" className="s8-qs-f" disabled={!nav.onPickFolder || picking} data-testid="s8-open-folder"
              title={nav.onPickFolder ? undefined : t('panels8.folder.openFolderUnavailable')} onClick={() => { void pick(); }}>
        <FolderPlus aria-hidden />{t('panels8.folder.openFolder')}<kbd>⌘O</kbd>
      </button>
    </div>
  );
}

/** A folder other than the Session's own: folders first, then files.
 *  Click a file for an ephemeral Preview tab, double-click to keep it. */
export function FolderListing({ path, trees, onNavigate, onOpenFile, onHome }: {
  path: string;
  trees: readonly TreeRoot[];
  onNavigate: (path: string) => void;
  onOpenFile: (path: string, permanent: boolean) => void;
  onHome: () => void;
}) {
  const t = useT();
  const [state, setState] = useState<{ path: string; entries?: FolderEntry[]; error?: 'gated' | 'failed' } | null>(null);
  const treesKey = trees.map(tree => `${tree.id}=${tree.path}`).join('|');
  const treesRef = useRef(trees);
  treesRef.current = trees;
  useEffect(() => {
    let live = true;
    setState(null);
    listFolder(path, treesRef.current).then(
      entries => { if (live) setState({ path, entries }); },
      (error: unknown) => { if (live) setState({ path, error: error instanceof FolderGatedError ? 'gated' : 'failed' }); },
    );
    return () => { live = false; };
  }, [path, treesKey]);
  if (!state || state.path !== path) return <p className="s8-folder-note" role="status">{t('panels8.folder.loading')}</p>;
  if (state.error) {
    return (
      <div className="s8-folder-note" data-testid={state.error === 'gated' ? 's8-folder-gated' : 's8-folder-failed'}>
        <p className="s8-gate"><Info aria-hidden />{t(state.error === 'gated' ? 'panels8.folder.gated' : 'panels8.folder.failed')}</p>
        <button type="button" className="s8-folder-back" onClick={onHome}><House aria-hidden />{t('panels8.folder.back')}</button>
      </div>
    );
  }
  if (!state.entries!.length) return <p className="s8-folder-note" data-testid="s8-folder-empty">{t('panels8.folder.empty')}</p>;
  return (
    <ul className="s8-folder-list" data-testid="s8-folder-list" aria-label={displayPath(path, null)}>
      {state.entries!.map(entry => (
        <li key={entry.path}>
          <button type="button" className="s8-ft" data-testid={`s8-folder-entry-${entry.name}`}
                  onClick={() => (entry.dir ? onNavigate(entry.path) : onOpenFile(entry.path, false))}
                  onDoubleClick={() => { if (!entry.dir) onOpenFile(entry.path, true); }}>
            {entry.dir ? <Folder aria-hidden /> : <File aria-hidden />}
            <span>{entry.name}</span>
          </button>
        </li>
      ))}
      {state.entries!.length >= FOLDER_LIMIT && <li className="s8-folder-note">{t('panels8.folder.many').replace('{n}', FOLDER_LIMIT.toLocaleString())}</li>}
    </ul>
  );
}
