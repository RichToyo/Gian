import { PreviewActions, selectQuickOpenApps } from '../editor/PreviewActions.js';
import { canQuickLook } from '../presentation/quick-look.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PortalMenu } from './PortalMenu.js';
import type { OpenAppPrefs } from '@gian/shared';
import {
  Bot,
  CopyPlus,
  EllipsisVertical,
  ExternalLink,
  Eye,
  FileIcon,
  GitCommitHorizontal,
  GitCompare,
  Globe,
  ImageIcon,
  LayoutGrid,
  ListChecks,
  ListFilter,
  MessageSquare,
  OctagonX,
  Pencil,
  Plus,
  RotateCw,
  Settings,
  SquareTerminal,
  TriangleAlert,
} from 'lucide-react';
import { ICON_SIZE_SMALL, MarkdownText } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { parseUnifiedDiff } from '../transcript/apply.js';
import { AppIcon } from './AppIcon.js';
import type { ContextMenuEntry } from './ContextMenu.js';
import { languageForFile } from './file-language.js';

export { languageForFile };
import { TabStrip, closeMenuEntries, type StripTab } from './shell/TabStrip.js';
import type { GianBrowserTabSnapshot } from '@gian/shared';
import { subscribeBrowserTabCycle, useBrowserTabRegistry } from '../controllers/browser-tab-registry.js';
import { browserMonogram, browserMonogramTint } from '../presentation/browser-address.js';
import {
  SHEET_GROUP_ORDER,
  openCategoryFor,
  resolveOpenTarget,
  type SheetActions,
  type SheetGroup,
  type SheetOpenWith,
  type SheetTab,
} from './sheet-model.js';
export {
  DEFAULT_OPEN_TARGET,
  IMAGE_EXTS,
  openCategoryFor,
  resolveOpenTarget,
} from './sheet-model.js';
export type {
  FileViewMode,
  RailId,
  SheetActions,
  SheetGroup,
  SheetOpenWith,
  SheetTab,
  SheetTabKind,
} from './sheet-model.js';

/** File preview capability matrix.
 *  - canPreviewInApp: shows the eye/code toggle inside the sheet. Only
 *    Markdown today (we render it via MarkdownPreview). Other text-based
 *    formats (json/ts/css/...) only have the source view, so the toggle
 *    is redundant and hidden.
 *  - canOpenInBrowser: shows the "open in new tab" button. Only file types
 *    that the browser RENDERS visually (different from raw text). HTML/SVG
 *    qualify; plain code/text doesn't (a browser tab would just show the
 *    same source we already show in-app). Markdown is also excluded —
 *    the rendered view exists in-app; a browser tab would only show source. */
function fileCapabilities(tab: SheetTab): { canPreviewInApp: boolean; canOpenInBrowser: boolean; mime: string | null } {
  if (tab.kind !== 'file') return { canPreviewInApp: false, canOpenInBrowser: false, mime: null };
  const name = tab.fullPath ?? tab.name;
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  switch (ext) {
    case 'md':
      return { canPreviewInApp: true, canOpenInBrowser: false, mime: 'text/markdown' };
    case 'html':
    case 'htm':
      return { canPreviewInApp: false, canOpenInBrowser: true, mime: 'text/html' };
    case 'svg':
      return { canPreviewInApp: false, canOpenInBrowser: true, mime: 'image/svg+xml' };
    default:
      return { canPreviewInApp: false, canOpenInBrowser: false, mime: null };
  }
}

interface Props {
  tabs: SheetTab[];
  /** Active tab id per group — each rail remembers its own selection. */
  activeByGroup: Partial<Record<SheetGroup, string | null>>;
  /** Group shown for the current rail; null hides every group (they stay
   *  mounted so terminals keep running). */
  activeGroup: SheetGroup | null;
  actions: SheetActions;
  /** Render content for non-file tab kinds. Sheet renders file/plan bodies
   *  inline; term/settings are externally-provided so the host can decide
   *  data sources. */
  renderTab?: (tab: SheetTab) => React.ReactNode | null;
  /** Called when the user clicks the trailing "+" in the terminal tab strip. */
  onAddTab?: (group: SheetGroup) => void;
  /** Why no new terminal opens (the active session runs on another Gian):
   *  greys the terminal strip's "+" with this tooltip. */
  terminalUnavailableReason?: string;
  /** Whole-sheet display:none — element stays in the DOM so child
   *  terminals stay mounted across visibility flips. */
  hidden?: boolean;
  /** Configured external editors / apps surfaced in a file tab's "Open with…"
   *  menu (managed in Settings). The fixed system openers are always shown. */
  externalEditors?: Array<{ id: string; name: string }>;
  /** Per-category Open target prefs (Settings → Default apps). Drives what the
   *  main Open button does + which icon it shows. */
  openApps?: OpenAppPrefs;
  /** Installed macOS applications for quick access in "Open with…". */
  installedApps?: string[];
  /** Open the given file tab with the chosen target. Undefined hides the
   *  "Open with…" control (e.g. when there's no working-tree context). */
  onOpenWith?: (tab: SheetTab, target: SheetOpenWith) => void;
  /** Jump to the editor-config settings (footer of the "Open with…" menu). */
  onConfigureEditors?: () => void;
  /** Browser tab owners: which Session opened each tab (the desktop's
   *  `sourceSessionId`) and how to name it. Undefined hides owner badges. */
  browserOwners?: BrowserTabOwners;
}

export interface BrowserTabOwners {
  activeSessionId: string | null;
  label: (sessionId: string) => string | null;
}

/** Tab-leading icon: one Lucide mark per tab/file type. Colors come from the
 *  `.ext-ico.<kind>` CSS classes; the glyph inherits currentColor. */
export function ExtIco({ kind }: { kind: SheetTab['icoKind'] }) {
  const Glyph =
    kind === 'gear' ? Settings
    : kind === 'plan' ? ListChecks
    : kind === 'img' ? ImageIcon
    : kind === 'diff' ? GitCompare
    : kind === 'commit' ? GitCommitHorizontal
    : kind === 'term' ? SquareTerminal
    : kind === 'browser' ? Globe
    : kind === 'grid' ? LayoutGrid
    : FileIcon;
  return <span className={`ext-ico ${kind}`}><Glyph size={ICON_SIZE_SMALL} aria-hidden /></span>;
}

/** Image tab body — renders the file directly from the host `/raw` endpoint
 *  (correct Content-Type + security headers) instead of loading it as text. */
function ImageBody({ src, name }: { src: string; name: string }) {
  return (
    <div className="sheet-image">
      <img src={src} alt={name} />
    </div>
  );
}

function FileBody({ lines, scrollLine }: { lines: Array<[string, string, string?, string?]>; scrollLine?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!scrollLine || !ref.current) return;
    const el = ref.current.querySelector<HTMLElement>(`[data-ln="${scrollLine}"]`);
    if (el) el.scrollIntoView({ block: 'center' });
  }, [scrollLine]);
  return (
    <div className="sheet-file" ref={ref}>
      {lines.map(([n, t, cls, diff], i) => (
        <div className={`ln ${diff || ''}${scrollLine && Number(n) === scrollLine ? ' ln-jump' : ''}`} key={i} data-ln={n}>
          <span className="num">{n}</span>
          <span className={`txt ${cls || ''}`}>{t}</span>
        </div>
      ))}
    </div>
  );
}

/** Markdown renderer for file preview & plan bodies. Mounts chat-ui's
 *  MarkdownText — the same enhanced pipeline the transcript uses (remark-gfm
 *  + table repair, mermaid diagrams, remark-math/KaTeX, syntax highlighting,
 *  LinkAnchor) — so a previewed file renders exactly like the same markdown
 *  in chat. Raw HTML stays disabled (react-markdown's default: no
 *  rehype-raw) so previewed file contents can't inject markup. File-ref
 *  linkification stays off: FileRefRehypeContext is null here, and previewed
 *  paths belong to the file, not the session's file index. Styling hangs off
 *  the shared `.md-preview` class; KaTeX/highlight styles arrive with the
 *  chat-ui stylesheet the app already loads. */
function MarkdownPreview({ source }: { source: string }) {
  return (
    <div className="md-preview">
      <MarkdownText>{source}</MarkdownText>
    </div>
  );
}

function PlanBody({ source }: { source: string }) {
  return <MarkdownPreview source={source} />;
}

/** Level-3 transcript detail body (P3): full command output / reasoning
 *  trace / long result list — mono, pre-wrap, scrollable. */
function TextBody({ text }: { text: string }) {
  return <div className="sheet-text">{text}</div>;
}

/** One row of a side-by-side hunk: each side is null when that side has no
 *  cell on this row (e.g. a pure add has no left cell). `n` is the 1-based
 *  line number in that file; `text` is the line body. */
type SplitCell = { n: number; text: string } | null;
/** `ctx` marks an unchanged context row (same text both sides) so the
 *  renderer can pick neutral styling instead of add/del coloring. */
type SplitRow = { left: SplitCell; right: SplitCell; ctx: boolean };
type DiffHunk = {
  header: string;
  lines: Array<{ kind: 'add' | 'del' | 'ctx'; text: string }>;
};

/** Turn a hunk's unified `lines` into aligned side-by-side rows.
 *  - ctx  → both sides, same text, both numbers advance.
 *  - del  → left only, old# advances.
 *  - add  → right only, new# advances.
 *  Consecutive del/add runs are paired row-by-row (del[i] with add[i]); any
 *  surplus del or add lines fall onto their own rows with the other side blank.
 *  Line numbers are seeded from the hunk header (`@@ -old +new @@`). */
function splitHunkRows(header: string, lines: Array<{ kind: 'add' | 'del' | 'ctx'; text: string }>): SplitRow[] {
  const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
  let oldN = m ? Number(m[1]) : 1;
  let newN = m ? Number(m[2]) : 1;
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i]!;
    if (ln.kind === 'ctx') {
      rows.push({ left: { n: oldN++, text: ln.text }, right: { n: newN++, text: ln.text }, ctx: true });
      i++;
      continue;
    }
    // Gather a contiguous run of del then add and pair them up by index.
    const dels: Array<{ n: number; text: string }> = [];
    const adds: Array<{ n: number; text: string }> = [];
    while (i < lines.length && lines[i]!.kind === 'del') dels.push({ n: oldN++, text: lines[i++]!.text });
    while (i < lines.length && lines[i]!.kind === 'add') adds.push({ n: newN++, text: lines[i++]!.text });
    const pairs = Math.max(dels.length, adds.length);
    for (let p = 0; p < pairs; p++) {
      rows.push({ left: dels[p] ?? null, right: adds[p] ?? null, ctx: false });
    }
  }
  return rows;
}

function SplitSide({
  side,
  cell,
  ctx,
}: {
  side: 'old' | 'new';
  cell: SplitCell;
  ctx: boolean;
}) {
  const change = side === 'old' ? 'del' : 'add';
  return (
    <div className={`sheet-diff-side ${side}${cell ? (ctx ? ' ctx' : ` ${change}`) : ' empty'}`}>
      <span className="num">{cell ? cell.n : ''}</span>
      <span className="txt">{cell ? cell.text : ''}</span>
    </div>
  );
}

/** No-wrap split view: one horizontal scroller per side for the whole file. */
function NoWrapSplitHunks({ hunks }: { hunks: DiffHunk[] }) {
  const prepared = hunks.map(hunk => ({
    header: hunk.header,
    rows: splitHunkRows(hunk.header, hunk.lines),
  }));
  return (
    <div className="sheet-diff-split-panes">
      {(['old', 'new'] as const).map(side => (
        <div className={`sheet-diff-pane ${side}`} key={side} data-side={side}>
          {prepared.map((hunk, hunkIndex) => (
            <div className="sheet-diff-hunk" key={hunkIndex}>
              <div className="sheet-diff-hunk-head">{hunk.header}</div>
              {hunk.rows.map((row, rowIndex) => (
                <SplitSide
                  key={rowIndex}
                  side={side}
                  cell={side === 'old' ? row.left : row.right}
                  ctx={row.ctx}
                />
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Render a unified diff as hunks with +/- coloring. Uses the shared
 *  `parseUnifiedDiff` so the format matches DiffCard / Changes events.
 *  `split` swaps the single-column unified view for a side-by-side
 *  (old | new) view; `wrap` mirrors the sheet's word-wrap preference. With
 *  split + nowrap, each side owns one horizontal scroller for the whole file.
 *  Each file block carries `data-path` so cross-panel anchors (the Changes
 *  inspector's row click) can target one file inside a stacked diff.
 *  Exported for the History commit change-set body and the Diffs rail's
 *  Changes multi-diff view — both share this one renderer. */
export function DiffBody({ diffText, path, split, wrap }: { diffText: string; path?: string; split?: boolean; wrap?: boolean }) {
  const t = useT();
  const files = parseUnifiedDiff(diffText);
  if (files.length === 0 || files.every(f => f.hunks.length === 0)) {
    return (
      <div className="sheet-diff-empty">
        {path ? `${t('sheet.noUncommittedChanges')} ${path}.` : t('sheet.noChanges')}
      </div>
    );
  }
  const rootClass = `sheet-diff${split ? ' split' : ''}${wrap ? '' : ' nowrap'}`;
  return (
    <div className={rootClass}>
      {files.map((f, fi) => (
        <div key={fi} className="sheet-diff-file" data-path={f.path}>
          {files.length > 1 && (
            <div className="sheet-diff-file-head">
              <span className="path">{f.path}</span>
              <span className="stat">
                {f.add > 0 && <span className="add">+{f.add}</span>}
                {f.del > 0 && <span className="del">−{f.del}</span>}
              </span>
            </div>
          )}
          {split && !wrap ? (
            <NoWrapSplitHunks hunks={f.hunks} />
          ) : f.hunks.map((h, hi) => (
              <div key={hi} className="sheet-diff-hunk">
                <div className="sheet-diff-hunk-head">{h.header}</div>
                {split
                  ? splitHunkRows(h.header, h.lines).map((row, ri) => (
                      <div key={ri} className="sheet-diff-row">
                        <SplitSide side="old" cell={row.left} ctx={row.ctx} />
                        <SplitSide side="new" cell={row.right} ctx={row.ctx} />
                      </div>
                    ))
                  : h.lines.map((ln, li) => (
                      <div key={li} className={`sheet-diff-ln ${ln.kind}`}>
                        <span className="sig">{ln.kind === 'add' ? '+' : ln.kind === 'del' ? '−' : ' '}</span>
                        <span className="txt">{ln.text}</span>
                      </div>
                    ))}
              </div>
            ))}
        </div>
      ))}
    </div>
  );
}

/** Floating top-right action bar for a file tab: md preview/source toggle,
 *  open-in-browser, an "Open with…" dropdown (system default / configured
 *  editors / installed apps), and a "more" menu (copy path, copy contents,
 *  word-wrap toggle). Owns its own popover open/close state. */
// System openers listed in the "Open with…" menu. `default` + `browser` are NOT
// here — they're the two outcomes of the smart Open button (see smartOpen).
const SYSTEM_OPENERS: Array<{ name: 'finder' | 'terminal'; key: string; app: string }> = [
  { name: 'finder', key: 'sheet.openWith.finder', app: 'Finder' },
  { name: 'terminal', key: 'sheet.openWith.terminal', app: 'Terminal' },
];

function FileActions({
  tab, caps, actions, tr, wrap, onToggleWrap, externalEditors, openApps, installedApps, onOpenWith, onConfigureEditors,
}: {
  tab: SheetTab;
  caps: { canPreviewInApp: boolean; canOpenInBrowser: boolean; mime: string | null };
  actions: SheetActions;
  tr: ReturnType<typeof useT>;
  wrap: boolean;
  onToggleWrap: () => void;
  externalEditors?: Array<{ id: string; name: string }>;
  openApps?: OpenAppPrefs;
  installedApps?: string[];
  onOpenWith?: (tab: SheetTab, target: SheetOpenWith) => void;
  onConfigureEditors?: () => void;
}) {
  const [menu, setMenu] = useState<null | 'open' | 'more'>(null);
  const [copied, setCopied] = useState<null | 'path' | 'contents'>(null);
  const openWrapRef = useRef<HTMLSpanElement>(null);
  const openCaretRef = useRef<HTMLButtonElement>(null);
  const moreWrapRef = useRef<HTMLSpanElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);

  const closeMenu = useCallback(() => setMenu(null), []);

  const hasPath = !!tab.fullPath;
  const editors = externalEditors ?? [];
  const quickApps = useMemo(
    () => selectQuickOpenApps(installedApps, editors),
    [installedApps, editors],
  );

  function copy(text: string, which: 'path' | 'contents') {
    try { void navigator.clipboard?.writeText(text); } catch { /* clipboard blocked */ }
    setCopied(which);
    setMenu(null);
    setTimeout(() => setCopied(c => (c === which ? null : c)), 1200);
  }

  // Open by category, using the user's per-category target (Settings) or the
  // built-in default. The button shows that target's icon.
  const openTarget = resolveOpenTarget(openCategoryFor(tab.fullPath ?? tab.name), openApps);
  function smartOpen() {
    if (!onOpenWith) return;
    setMenu(null);
    onOpenWith(tab, openTarget);
  }

  const quickLookPath = canQuickLook(tab.fullPath) ? tab.fullPath : null;

  return (
    <span className="sheet-content-actions">
      {quickLookPath && (
        <button
          className="sheet-tabs-act sheet-quick-look"
          data-testid="sheet-quick-look"
          title={tr('sheet.quickLook')}
          aria-label={tr('sheet.quickLook')}
          onClick={() => { void window.gianDesktop?.quickLook?.(quickLookPath); }}
        >
          <Eye aria-hidden />
        </button>
      )}
      {/* Open split — to the LEFT of the ⋮ menu. */}
      {onOpenWith && (
        <span className="sheet-act-wrap sheet-open-split" ref={openWrapRef}>
          {/* Smart main click: renderable → new browser tab, else default app.
              The caret opens the configured-apps menu. */}
          <button
            className="sheet-tabs-act sheet-open-main"
            title={
              openTarget.kind === 'app' ? tr('sheet.openIn').replace('{app}', openTarget.app)
              : openTarget.kind === 'system' && openTarget.name === 'finder' ? tr('sheet.openWith.finder')
              : tr('sheet.openInNewTab')
            }
            onClick={smartOpen}
          >
            {openTarget.kind === 'app'
              ? <AppIcon name={openTarget.app} size={14} />
              : openTarget.kind === 'system' && openTarget.name === 'finder'
                ? <AppIcon name="Finder" size={14} />
                : <ExternalLink size={ICON_SIZE_SMALL} aria-hidden />}
            <span className="sheet-open-label">{tr('sheet.open')}</span>
          </button>
          <button
            ref={openCaretRef}
            className={`sheet-tabs-act sheet-open-caret${menu === 'open' ? ' active' : ''}`}
            title={tr('sheet.openWith')}
            aria-label={tr('sheet.openWith')}
            aria-haspopup="menu"
            aria-expanded={menu === 'open'}
            onClick={() => setMenu(m => (m === 'open' ? null : 'open'))}
          >
            <span className="sheet-act-caret">▾</span>
          </button>
          <PortalMenu
            open={menu === 'open'}
            anchorRef={openWrapRef}
            returnFocusRef={openCaretRef}
            onClose={closeMenu}
            ariaLabel={tr('sheet.openWith')}
          >
            {SYSTEM_OPENERS.map(o => (
              <button key={o.name} className="sheet-act-item app-item" role="menuitem"
                      onClick={() => { setMenu(null); onOpenWith(tab, { kind: 'system', name: o.name }); }}>
                <AppIcon name={o.app} />
                <span>{tr(o.key)}</span>
              </button>
            ))}
            {editors.length > 0 && <div className="sheet-act-sep" />}
            {editors.map(ed => (
              <button key={ed.id} className="sheet-act-item app-item" role="menuitem"
                      onClick={() => { setMenu(null); onOpenWith(tab, { kind: 'editor', id: ed.id }); }}>
                <AppIcon name={ed.name} />
                <span>{ed.name || ed.id}</span>
              </button>
            ))}
            {quickApps.length > 0 && (
              <>
                <div className="sheet-act-sep" />
                <div className="sheet-act-section" role="presentation">{tr('sheet.openWith.installed')}</div>
                {quickApps.map(app => (
                  <button key={app} className="sheet-act-item app-item" role="menuitem"
                          onClick={() => { setMenu(null); onOpenWith(tab, { kind: 'app', app }); }}>
                    <AppIcon name={app} />
                    <span>{app}</span>
                  </button>
                ))}
              </>
            )}
            {onConfigureEditors && (
              <>
                <div className="sheet-act-sep" />
                <button className="sheet-act-item dim" role="menuitem"
                        onClick={() => { setMenu(null); onConfigureEditors(); }}>
                  {tr('sheet.openWith.configure')}
                </button>
              </>
            )}
          </PortalMenu>
        </span>
      )}
      {/* "More" (⋮) — rightmost. */}
      <span className="sheet-act-wrap" ref={moreWrapRef}>
        <button
          ref={moreBtnRef}
          className={`sheet-tabs-act${menu === 'more' ? ' active' : ''}`}
          title={tr('sheet.more')}
          aria-label={tr('sheet.more')}
          aria-haspopup="menu"
          aria-expanded={menu === 'more'}
          onClick={() => setMenu(m => (m === 'more' ? null : 'more'))}
        >
          <EllipsisVertical aria-hidden />
        </button>
        <PortalMenu
          open={menu === 'more'}
          anchorRef={moreWrapRef}
          returnFocusRef={moreBtnRef}
          onClose={closeMenu}
          ariaLabel={tr('sheet.more')}
        >
          {/* md (and other previewable) tabs default to the rendered view;
              source is a de-emphasised toggle here rather than a button. */}
          {caps.canPreviewInApp && (
            <>
              <button className="sheet-act-item" role="menuitem"
                      onClick={() => { actions.setTabViewMode(tab.id, tab.viewMode === 'preview' ? 'source' : 'preview'); setMenu(null); }}>
                {tab.viewMode === 'preview' ? tr('sheet.viewSource') : tr('sheet.viewRendered')}
              </button>
              <div className="sheet-act-sep" />
            </>
          )}
          {hasPath && (
            <button className="sheet-act-item" role="menuitem"
                    onClick={() => copy(tab.fullPath!, 'path')}>
              {copied === 'path' ? tr('common.copied') : tr('sheet.copyPath')}
            </button>
          )}
          {tab.lines && (
            <button className="sheet-act-item" role="menuitem"
                    onClick={() => copy(tab.lines!.map(r => r[1]).join('\n'), 'contents')}>
              {copied === 'contents' ? tr('common.copied') : tr('sheet.copyContents')}
            </button>
          )}
          <div className="sheet-act-sep" />
          <button className="sheet-act-item" role="menuitem"
                  onClick={() => { onToggleWrap(); setMenu(null); }}>
            {wrap ? tr('sheet.wordwrap.disable') : tr('sheet.wordwrap.enable')}
          </button>
        </PortalMenu>
      </span>
    </span>
  );
}

/** Word-wrap preference for file bodies. Wrap is the historical default
 *  (`.txt { white-space: pre-wrap }`); toggling off switches to `pre` +
 *  horizontal scroll. Persisted so it sticks across tabs and reloads. */
function useWordWrap(): [boolean, () => void] {
  const [wrap, setWrap] = useState<boolean>(() => {
    try { return localStorage.getItem('gian.sheet.wordwrap') !== 'off'; } catch { return true; }
  });
  const toggleWrap = () => setWrap(w => {
    const next = !w;
    try { localStorage.setItem('gian.sheet.wordwrap', next ? 'on' : 'off'); } catch { /* storage disabled */ }
    return next;
  });
  return [wrap, toggleWrap];
}

/**
 * One document shown as a main-area tab (0.7.0 IDE shell): a file, a plan,
 * a diff snapshot, or — through `renderTab` — a commit, the Changes view or
 * a worktree. Files get a slim header (language · lines, Source | Preview
 * for Markdown, the open/copy actions); the top bar shows the path.
 */
export function SheetDocument({
  tab,
  actions,
  renderTab,
  externalEditors,
  openApps,
  installedApps,
  onOpenWith,
  onConfigureEditors,
}: {
  tab: SheetTab;
  actions: SheetActions;
  renderTab?: (tab: SheetTab) => React.ReactNode | null;
  externalEditors?: Array<{ id: string; name: string }>;
  openApps?: OpenAppPrefs;
  installedApps?: string[];
  onOpenWith?: (tab: SheetTab, target: SheetOpenWith) => void;
  onConfigureEditors?: () => void;
}) {
  const tr = useT();
  const [wrap, toggleWrap] = useWordWrap();
  const caps = fileCapabilities(tab);
  if (tab.loading) {
    return <div className="sheet-empty"><span className="spinner" aria-hidden="true" /> {tr('sheet.loading')}</div>;
  }
  if ((tab.kind === 'file' || tab.kind === 'text') && tab.loadError) {
    return (
      <div className="sheet-empty">
        {tab.kind === 'file' && tab.fullPath
          ? <PreviewActions fallback path={tab.fullPath}
              open={onOpenWith && (name => onOpenWith(tab, { kind: 'system', name }))} />
          : tab.loadError}
        {tab.kind === 'file' && tab.fullPath && tab.retryLoad && <span>{tab.loadError}</span>}
        {tab.retryLoad && (
          <button className="btn sm secondary" type="button" onClick={tab.retryLoad}>
            {tr('sheet.retry')}
          </button>
        )}
      </div>
    );
  }
  if (tab.kind === 'file') {
    const preview = caps.canPreviewInApp && tab.viewMode === 'preview';
    return (
      <div className={`doc-view${wrap ? '' : ' nowrap'}`} data-testid="doc-file">
        <div className="fhead">
          <span>{languageForFile(tab.fullPath ?? tab.name)}</span>
          {tab.lines && <span>{tr('ide.file.lines').replace('{n}', String(tab.lines.length))}</span>}
          <span className="sp" />
          {caps.canPreviewInApp && (
            <span className="seg-sm" role="group" aria-label={tr('ide.file.view')}>
              <button type="button" className={!preview ? 'on' : ''} aria-pressed={!preview}
                      onClick={() => actions.setTabViewMode(tab.id, 'source')}>{tr('ide.file.source')}</button>
              <button type="button" className={preview ? 'on' : ''} aria-pressed={preview}
                      onClick={() => actions.setTabViewMode(tab.id, 'preview')}>{tr('ide.file.preview')}</button>
            </span>
          )}
          <FileActions
            tab={tab}
            caps={caps}
            actions={actions}
            tr={tr}
            wrap={wrap}
            onToggleWrap={toggleWrap}
            externalEditors={externalEditors}
            openApps={openApps}
            installedApps={installedApps}
            onOpenWith={onOpenWith}
            onConfigureEditors={onConfigureEditors}
          />
        </div>
        <div className="doc-body sheet-content">
          {tab.rawSrc
            ? <ImageBody src={tab.rawSrc} name={tab.name} />
            : preview && tab.lines
              ? <MarkdownPreview source={tab.lines.map(r => r[1]).join('\n')} />
              : tab.lines
                ? <FileBody lines={tab.lines} scrollLine={tab.scrollLine} />
                : null}
        </div>
      </div>
    );
  }
  if (tab.kind === 'plan' && tab.planBody) {
    return <div className="doc-view"><div className="doc-body sheet-content"><PlanBody source={tab.planBody} /></div></div>;
  }
  if (tab.kind === 'text' && tab.text !== undefined) {
    return (
      <div className={`doc-view${wrap ? '' : ' nowrap'}`}>
        <div className="doc-body sheet-content">
          {tab.textDiff
            ? <DiffBody diffText={tab.text} path={tab.fullPath ?? tab.name} wrap={wrap} />
            : <TextBody text={tab.text} />}
        </div>
      </div>
    );
  }
  return <div className="doc-view doc-slot sheet-review-slot">{renderTab?.(tab) ?? null}</div>;
}

/** A group's tabs (the right panel's Browser and Terminal): the main panes'
 *  folder tabs, with Close / Close others / Close all and the group's own
 *  items on right-click, drag to reorder, and "+" as a quiet icon at the
 *  strip's right end. */
function SheetStrip({ group, tabs, activeId, actions, onAddTab, terminalUnavailableReason, decorate, extraActions, className }: {
  group: SheetGroup;
  tabs: SheetTab[];
  activeId: string | null;
  actions: SheetActions;
  onAddTab?: (group: SheetGroup) => void;
  terminalUnavailableReason?: string;
  /** Per-tab face overrides (the Browser strip's page icon and badges). */
  decorate?: (tab: SheetTab) => Partial<Pick<StripTab, 'face' | 'after' | 'extraClass'>>;
  /** Quiet icons placed before the "+" at the strip's right end. */
  extraActions?: React.ReactNode;
  className?: string;
}) {
  const tr = useT();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const ids = tabs.map(tab => tab.id);
  const menu = (id: string): ContextMenuEntry[] => {
    const tab = tabs.find(candidate => candidate.id === id);
    const own: ContextMenuEntry[] = [];
    if (tab?.kind === 'browser') {
      if (actions.reloadTab) own.push({ id: 'reload', label: tr('tabs.reload'), icon: RotateCw, onSelect: () => actions.reloadTab?.(id) });
      if (actions.duplicateTab) own.push({ id: 'duplicate', label: tr('tabs.duplicate'), icon: CopyPlus, onSelect: () => actions.duplicateTab?.(id) });
    }
    if (tab?.kind === 'term') {
      own.push({ id: 'rename', label: tr('tabs.rename'), icon: Pencil, onSelect: () => setRenamingId(id) });
      if (actions.killTab) own.push({ id: 'kill', label: tr('tabs.killTerminal'), icon: OctagonX, onSelect: () => actions.killTab?.(id) });
    }
    return [
      ...own,
      ...(own.length > 0 ? [{ kind: 'separator' as const, id: 'sep-own' }] : []),
      ...closeMenuEntries({ id, ids, close: actions.closeTab, t: tr }),
    ];
  };
  const canAdd = !!onAddTab && (group === 'term' || group === 'browser');
  const addTitle = group === 'term' ? terminalUnavailableReason ?? tr('sheet.newTerminal') : tr('browser.newTab');
  return (
    <TabStrip
      label={tr(group === 'term' ? 'dock.terminal' : group === 'browser' ? 'dock.browser' : 'tabs.strip')}
      testId={`sheet-strip-${group}`}
      {...(className ? { className } : {})}
      tabs={tabs.map(tab => {
        const extra = decorate?.(tab) ?? {};
        return {
          id: tab.id,
          face: {
            title: tab.kind === 'commit' && tab.orphaned ? `${tab.name} · ${tr('history.orphaned.tag')}` : tab.name,
            icon: <ExtIco kind={tab.icoKind} />,
            tooltip: tab.fullPath || (tab.preview ? `${tab.name} · ${tr('sheet.preview.singleClick')}` : tab.name),
            ...extra.face,
          },
          preview: tab.preview,
          testId: `sheet-tab-${tab.kind}`,
          ...(extra.after !== undefined ? { after: extra.after } : {}),
          ...(extra.extraClass ? { extraClass: extra.extraClass } : {}),
        };
      })}
      activeId={activeId}
      onActivate={actions.activateTab}
      onClose={actions.closeTab}
      onPin={actions.pinTab}
      {...(actions.reorderTab ? { onReorder: actions.reorderTab } : {})}
      tabMenu={menu}
      {...(canAdd ? {
        stripMenu: () => [{
          id: 'new',
          label: addTitle,
          icon: Plus,
          disabled: group === 'term' && terminalUnavailableReason !== undefined,
          onSelect: () => onAddTab!(group),
        }],
      } : {})}
      renamingId={renamingId}
      onRename={(id, name) => { actions.setTabName(id, name); setRenamingId(null); }}
      onRenameCancel={() => setRenamingId(null)}
      actions={canAdd || extraActions ? (
        <>
        {extraActions}
        {canAdd && <button
          className="ib strip-act tab-add"
          type="button"
          data-testid={`sheet-add-${group}`}
          disabled={group === 'term' && terminalUnavailableReason !== undefined}
          title={addTitle}
          aria-label={addTitle}
          onClick={() => onAddTab!(group)}
        >
          <Plus aria-hidden />
        </button>}
        </>
      ) : undefined}
    />
  );
}

/** The page icon in a Browser tab: a small activity ring while loading, a
 *  warning after a failed load, the site's monogram, or a globe when blank.
 *  Monograms stand in for site icons, which the engine does not report. */
function BrowserTabIcon({ record }: { record: GianBrowserTabSnapshot | undefined }) {
  const state = record?.state;
  if (state?.loading) return <span className="browser-tab-ico is-loading" data-testid="browser-tab-loading"><span /></span>;
  if (record && (record.lifecycle === 'error' || record.lifecycle === 'crashed')) {
    return <span className="browser-tab-ico is-failed"><TriangleAlert aria-hidden /></span>;
  }
  return <BrowserTabFace url={state?.url ?? ''} faviconUrl={state?.faviconUrl ?? null} />;
}

/** The page's own icon when it has one (checked and size-capped by the
 *  desktop); the letter mark otherwise, or when that image fails. */
function BrowserTabFace({ url, faviconUrl }: { url: string; faviconUrl: string | null }) {
  const [brokenIcon, setBrokenIcon] = useState<string | null>(null);
  if (faviconUrl && faviconUrl !== brokenIcon) {
    return (
      <img
        className="browser-tab-ico is-favicon"
        data-testid="browser-tab-favicon"
        src={faviconUrl}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        onError={() => setBrokenIcon(faviconUrl)}
      />
    );
  }
  const letter = url ? browserMonogram(url) : null;
  if (!letter) return <ExtIco kind="browser" />;
  return <span className="browser-tab-ico" data-testid="browser-tab-monogram" data-tint={browserMonogramTint(url)}>{letter}</span>;
}

/** The Browser strip: the shared Sheet strip with page icons, loading and
 *  failure marks, owner badges, an owner filter, and Cmd+Option+Left/Right
 *  to move between Browser tabs while the strip is shown. */
function BrowserSheetStrip({ tabs, activeId, actions, onAddTab, owners, keyboardActive }: {
  tabs: SheetTab[];
  activeId: string | null;
  actions: SheetActions;
  onAddTab?: (group: SheetGroup) => void;
  owners?: BrowserTabOwners;
  keyboardActive: boolean;
}) {
  const tr = useT();
  const registry = useBrowserTabRegistry();
  const [onlyThisSession, setOnlyThisSession] = useState(false);
  const activeSessionId = owners?.activeSessionId ?? null;
  const ownerOf = (id: string) => registry.get(id)?.sourceSessionId ?? null;
  const distinctOwners = new Set(tabs.map(tab => ownerOf(tab.id)));
  const showOwners = !!owners && distinctOwners.size > 1;
  const canFilter = showOwners && !!activeSessionId && distinctOwners.has(activeSessionId);
  const filtering = canFilter && onlyThisSession;
  const shown = filtering
    ? tabs.filter(tab => tab.id === activeId || ownerOf(tab.id) === activeSessionId)
    : tabs;
  const hiddenCount = tabs.length - shown.length;

  const shownIdsRef = useRef<string[]>([]);
  shownIdsRef.current = shown.map(tab => tab.id);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const activateRef = useRef(actions.activateTab);
  activateRef.current = actions.activateTab;
  useEffect(() => {
    if (!keyboardActive) return;
    const cycle = (step: -1 | 1): boolean => {
      const ids = shownIdsRef.current;
      if (ids.length < 2) return false;
      const at = Math.max(0, ids.indexOf(activeIdRef.current ?? ''));
      activateRef.current(ids[(at + step + ids.length) % ids.length]!);
      return true;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || !event.altKey || event.shiftKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (cycle(event.key === 'ArrowLeft' ? -1 : 1)) event.preventDefault();
    };
    document.addEventListener('keydown', onKeyDown);
    // The same keys pressed while the native page has focus, forwarded by
    // the desktop. Only for a tab this strip shows.
    const unsubscribe = subscribeBrowserTabCycle((tabId, direction) => {
      if (shownIdsRef.current.includes(tabId)) cycle(direction);
    });
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      unsubscribe();
    };
  }, [keyboardActive]);

  const decorate = (tab: SheetTab): Partial<Pick<StripTab, 'face' | 'after' | 'extraClass'>> => {
    const record = registry.get(tab.id);
    if (!record) return {};
    const url = record.state.url;
    const failed = record.lifecycle === 'error' || record.lifecycle === 'crashed';
    const status = record.state.loading ? tr('browser.tab.loading') : failed ? tr('browser.tab.failed') : '';
    const owner = record.sourceSessionId;
    const ownerLabel = owner ? owners?.label(owner) ?? tr('browser.tab.ownerUnknown') : null;
    const ownerText = ownerLabel ? tr('browser.tab.owner').replace('{owner}', ownerLabel) : '';
    const controlled = record.control === 'controlled';
    const tooltip = [tab.name, url, status, ownerText, controlled ? tr('browser.tab.controlled') : '']
      .filter(Boolean).join('\n');
    const badge = controlled ? (
      <span className="browser-tab-owner is-controlled" data-testid="browser-tab-controlled"
            role="img" aria-label={tr('browser.tab.controlled')} title={tr('browser.tab.controlled')}>
        <Bot aria-hidden />
      </span>
    ) : showOwners && ownerLabel && owner !== activeSessionId ? (
      // Quiet by default: only tabs from another Session carry a badge; the
      // tooltip names the owner on every tab.
      <span className="browser-tab-owner"
            data-testid="browser-tab-owner" role="img" aria-label={ownerText} title={ownerText}>
        <MessageSquare aria-hidden />
      </span>
    ) : null;
    return {
      face: { title: tab.name, icon: <BrowserTabIcon record={record} />, tooltip },
      after: badge,
      extraClass: `browser-tab${record.state.loading ? ' is-loading' : ''}${failed ? ' is-failed' : ''}`,
    };
  };

  const filterLabel = filtering ? tr('browser.tabs.showAll') : tr('browser.tabs.filterSession');
  // Reordering a filtered strip would compute indexes against the subset.
  const { reorderTab: _reorderTab, ...withoutReorder } = actions;
  return (
    <SheetStrip
      group="browser"
      tabs={shown}
      activeId={activeId}
      actions={filtering ? withoutReorder : actions}
      onAddTab={onAddTab}
      decorate={decorate}
      className="browser-strip"
      extraActions={canFilter ? (
        <button
          className={`ib strip-act browser-strip-filter${filtering ? ' is-active' : ''}`}
          type="button"
          data-testid="browser-tabs-filter"
          aria-pressed={filtering}
          title={filterLabel}
          aria-label={filterLabel}
          onClick={() => setOnlyThisSession(value => !value)}
        >
          <ListFilter aria-hidden />
          {filtering && hiddenCount > 0 && (
            <span className="browser-strip-hidden">{tr('browser.tabs.hidden').replace('{count}', String(hiddenCount))}</span>
          )}
        </button>
      ) : undefined}
    />
  );
}

export function Sheet({ tabs, activeByGroup, activeGroup, actions, renderTab, onAddTab, terminalUnavailableReason, hidden, externalEditors, openApps, installedApps, onOpenWith, onConfigureEditors, browserOwners }: Props) {
  const tr = useT();
  const [wrap, toggleWrap] = useWordWrap();
  const byGroup = new Map<SheetGroup, SheetTab[]>();
  tabs.forEach(t => {
    const list = byGroup.get(t.group) ?? [];
    list.push(t);
    byGroup.set(t.group, list);
  });
  // One section per group. Only the active rail's group is visible; the rest
  // stay mounted under display:none so xterm sessions (and later iframes)
  // keep running across rail switches.
  if (byGroup.size === 0) return null;

  return (
    <section className="sheet" data-testid="workbench-sheet" style={hidden ? { display: 'none' } : undefined}>
      {SHEET_GROUP_ORDER.filter(g => byGroup.has(g)).map(g => {
        const gTabs = byGroup.get(g)!;
        const activeId = activeByGroup[g] || gTabs[0]?.id || null;
        const tab = gTabs.find(t => t.id === activeId) || gTabs[0]!;
        const caps = fileCapabilities(tab);
        // File tabs always get the action bar now (copy / open-with / wrap
        // live there too — not just the md-preview & browser affordances).
        const showActions = tab.kind === 'file';
        // Path row: the full path + the action buttons, shown only for tabs
        // that have a path (file). Terminal/settings have none → no row.
        // Split into dir + filename so the filename is never truncated; the
        // directory part ellipsizes on the left when the path is too long.
        const showPathRow = showActions && !!tab.fullPath;
        const pathSlash = tab.fullPath ? tab.fullPath.lastIndexOf('/') : -1;
        const pathDir = pathSlash >= 0 ? tab.fullPath!.slice(0, pathSlash + 1) : '';
        const pathFile = tab.fullPath ? (pathSlash >= 0 ? tab.fullPath.slice(pathSlash + 1) : tab.fullPath) : '';
        // Host-rendered groups with their own live state keep every tab mounted
        // in its own slot, hidden with display:none when inactive. File/plan bodies are stateless
        // renders of tab data, so those groups render only the active tab.
        // History commit tabs and the diffs group's Changes multi-diff view
        // hold lazily-loaded detail/diff state and scroll — they get slots too
        // so switching tabs or rails never refetches.
        const slotGroup = g === 'term' || g === 'browser' || g === 'workspaces'
          || g === 'settings' || g === 'history' || g === 'diffs';
        // Singleton groups (workspaces/settings/history) can only ever hold
        // one tab — the tab strip would be a one-tab header of pure noise, so
        // their content renders headerless (items carry their own headers).
        // HistoryCommitBody shows the commit's own sha/subject/stats header.
        // The diffs group hides its strip while only the singleton Changes tab
        // exists; a text detail tab brings the strip back ([Changes][text…])
        // so the user can click back or close it.
        // Browser deliberately keeps the standard tab strip so it matches the
        // established Terminal surface and can be closed/reopened from Dock.
        const hideTabStrip = g === 'workspaces' || g === 'settings' || g === 'history'
          || (g === 'diffs' && gTabs.length <= 1);
        return (
          <div
            className="sheet-group"
            key={g}
            data-active-tab-id={tab.id}
            style={g === activeGroup ? undefined : { display: 'none' }}
          >
            {!hideTabStrip && g === 'browser' && (
              <BrowserSheetStrip
                tabs={gTabs}
                activeId={activeId}
                actions={actions}
                onAddTab={onAddTab}
                owners={browserOwners}
                keyboardActive={g === activeGroup && !hidden}
              />
            )}
            {!hideTabStrip && g !== 'browser' && (
              <SheetStrip
                group={g}
                tabs={gTabs}
                activeId={activeId}
                actions={actions}
                onAddTab={onAddTab}
                terminalUnavailableReason={terminalUnavailableReason}
              />
            )}
            <div className={`sheet-content${wrap ? '' : ' nowrap'}`}>
              {slotGroup
                  ? gTabs.map(slotTab => (
                    <div
                      className={`sheet-tab-slot${
                        slotTab.kind === 'changes' || slotTab.kind === 'commit'
                          ? ' sheet-review-slot'
                          : ''
                      }`}
                      data-tab-id={slotTab.id}
                      key={slotTab.id}
                      style={slotTab.id === activeId ? undefined : { display: 'none' }}
                    >
                      {/* Text detail tabs (diffs group) render inline — their
                          body is tab data, no host round-trip — including the
                          loading/error states of their async fill. */}
                      {slotTab.loading
                        ? <div className="sheet-empty"><span className="spinner" aria-hidden="true" /> {tr('sheet.loading')}</div>
                        : slotTab.kind === 'text' && slotTab.loadError
                          ? (
                            <div className="sheet-empty">
                              {slotTab.loadError}
                              {slotTab.retryLoad && (
                                <button className="btn sm secondary" type="button" onClick={slotTab.retryLoad}>
                                  {tr('sheet.retry')}
                                </button>
                              )}
                            </div>
                          )
                          : slotTab.kind === 'text' && slotTab.text !== undefined
                            ? slotTab.textDiff
                              ? <DiffBody diffText={slotTab.text} path={slotTab.fullPath ?? slotTab.name} wrap={wrap} />
                              : <TextBody text={slotTab.text} />
                            : renderTab?.(slotTab)}
                    </div>
                  ))
                : (
                    <>
                      {showPathRow && (
                        <div className="sheet-path-row">
                          <span className="sheet-path" title={tab.fullPath}>
                            {pathDir && <span className="sheet-path-dir">{pathDir}</span>}
                            <span className="sheet-path-file">{pathFile}</span>
                          </span>
                          <FileActions
                            tab={tab}
                            caps={caps}
                            actions={actions}
                            tr={tr}
                            wrap={wrap}
                            onToggleWrap={toggleWrap}
                            externalEditors={externalEditors}
                            openApps={openApps}
                            installedApps={installedApps}
                            onOpenWith={onOpenWith}
                            onConfigureEditors={onConfigureEditors}
                          />
                        </div>
                      )}
                      {tab.loading
                        ? <div className="sheet-empty"><span className="spinner" aria-hidden="true" /> {tr('sheet.loading')}</div>
                        : tab.kind === 'file' && tab.loadError
                        ? (
                          <div className="sheet-empty">
                            {tab.loadError}
                            {tab.retryLoad && (
                              <button className="btn sm secondary" type="button" onClick={tab.retryLoad}>
                                {tr('sheet.retry')}
                              </button>
                            )}
                          </div>
                        )
                        : tab.kind === 'file' && tab.rawSrc
                        ? <ImageBody src={tab.rawSrc} name={tab.name} />
                        : tab.kind === 'file' && tab.icoKind === 'md' && tab.viewMode === 'preview' && tab.lines
                        ? <MarkdownPreview source={tab.lines.map(r => r[1]).join('\n')} />
                        : tab.kind === 'file' && tab.lines
                          ? <FileBody lines={tab.lines} scrollLine={tab.scrollLine} />
                          : tab.kind === 'plan' && tab.planBody
                            ? <PlanBody source={tab.planBody} />
                            : tab.kind === 'text' && tab.text !== undefined
                              ? tab.textDiff
                                ? <DiffBody diffText={tab.text} path={tab.fullPath ?? tab.name} wrap={wrap} />
                                : <TextBody text={tab.text} />
                              : renderTab
                                ? renderTab(tab)
                                : null}
                    </>
                  )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
