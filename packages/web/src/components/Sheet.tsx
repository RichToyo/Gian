import { PreviewActions, PreviewUnavailable } from '../editor/PreviewActions.js';
import { useEffect, useRef, useState } from 'react';
import type { OpenAppPrefs } from '@gian/shared';
import {
  Bot,
  CopyPlus,
  Globe,
  ListFilter,
  MessageSquare,
  OctagonX,
  Pencil,
  Plus,
  RotateCw,
  TriangleAlert,
} from 'lucide-react';
import { MarkdownText } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { languageForFile } from './file-language.js';
import { DiffBody } from './DiffBody.js';
import { useDiffViewPreferences } from './DiffViewControls.js';
import { FilePath, FileViewSwitch, ToolRow } from './DocParts.js';
import { PanelTabs, closeEntries, type RowTab } from './shell/TabRow.js';
import { DocIcon } from '../workbench/doc-icon.js';
import type { GianBrowserTabSnapshot } from '@gian/shared';
import { lockedByAgent, subscribeBrowserTabCycle, useAgentTabs, useBrowserTabRegistry } from '../controllers/browser-tab-registry.js';
import { browserMonogram, browserMonogramTint } from '../presentation/browser-address.js';
import { browserWork, tabWork } from '../presentation/browser-work.js';
import {
  type SheetActions,
  type SheetGroup,
  type SheetOpenWith,
  type SheetTab,
} from './sheet-model.js';
import { Button, EmptyLine, EmptyState, Marked, named, Spinner, tip, type MenuEntry } from '../ui/index.js';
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

export interface BrowserTabOwners {
  activeSessionId: string | null;
  label: (sessionId: string) => string | null;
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

/** Markdown of a file or a plan. Mounts chat-ui's
 *  MarkdownText — the same enhanced pipeline the transcript uses (remark-gfm
 *  + table repair, mermaid diagrams, remark-math/KaTeX, syntax highlighting,
 *  LinkAnchor) — so a previewed file renders exactly like the same markdown
 *  in chat. Raw HTML stays disabled (react-markdown's default: no
 *  rehype-raw) so previewed file contents can't inject markup. File-ref
 *  linkification stays off: FileRefRehypeContext is null here, and previewed
 *  paths belong to the file, not the session's file index. Styling hangs off
 *  the shared `.md-preview` class; KaTeX/highlight styles arrive with the
 *  chat-ui stylesheet the app already loads. */
function Markdown({ source }: { source: string }) {
  return (
    <div className="md-preview">
      <MarkdownText>{source}</MarkdownText>
    </div>
  );
}

/**
 * One document of Preview that isn't a file of a working tree: a file from
 * elsewhere, a plan, a text or a patch from a conversation, or, through
 * `renderTab`, a commit and the page of all changes.
 */
export function SheetDocument({ tab, actions, renderTab, externalEditors, openApps, installedApps, onOpenWith, onConfigureEditors }: {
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
  const { wrap, toggleWrap } = useDiffViewPreferences();
  const { lines, fullPath } = tab;
  const wrapping: MenuEntry = { id: 'wrap', label: tr(wrap ? 'sheet.wordwrap.disable' : 'sheet.wordwrap.enable'), onSelect: toggleWrap };
  const more: MenuEntry[] = tab.kind === 'file' && lines ? [
    { id: 'copy-contents', label: tr('sheet.copyContents'), done: tr('common.copied'),
      onSelect: () => { try { void navigator.clipboard?.writeText(lines.map(line => line[1]).join('\n')); } catch { /* clipboard blocked */ } } },
    wrapping,
  ] : tab.kind === 'text' ? [wrapping] : [];
  const row = (tab.kind === 'file' || tab.kind === 'text') && (
    <ToolRow>
      <FilePath path={fullPath ?? tab.name} />
      {lines && (
        <span className="tool-note">
          <span>{languageForFile(fullPath ?? tab.name)}</span>
          <span>{tr('ide.file.lines').replace('{n}', String(lines.length))}</span>
        </span>
      )}
      <span className="tool-gap" />
      {tab.kind === 'file' && tab.icoKind === 'md' && lines && (
        <FileViewSwitch value={tab.viewMode === 'preview' ? 'preview' : 'source'} onChange={mode => actions.setTabViewMode(tab.id, mode)} />
      )}
      <PreviewActions path={fullPath ?? null} externalEditors={externalEditors} openApps={openApps} installedApps={installedApps}
                      onOpenWith={fullPath && onOpenWith ? target => onOpenWith(tab, target) : undefined} onConfigureEditors={onConfigureEditors} more={more} />
    </ToolRow>
  );
  let body: React.ReactNode;
  if (tab.loading) body = <EmptyLine middle busy>{tr('sheet.loading')}</EmptyLine>;
  else if ((tab.kind === 'file' || tab.kind === 'text') && tab.loadError) {
    const retry = tab.retryLoad && <Button size="sm" onClick={tab.retryLoad}>{tr('sheet.retry')}</Button>;
    body = tab.kind === 'file' && fullPath
      ? <PreviewUnavailable path={fullPath} {...(tab.retryLoad ? { reason: tab.loadError } : {})} action={retry}
                            onOpenWith={onOpenWith && (target => onOpenWith(tab, target))} />
      : <EmptyState kind="unavailable" role="alert" title={tab.loadError} action={retry} />;
  } else if (tab.kind === 'file') {
    body = tab.rawSrc ? <div className="doc-picture"><img src={tab.rawSrc} alt={tab.name} /></div>
      : !lines ? null
      : tab.icoKind === 'md' && tab.viewMode === 'preview' ? <Markdown source={lines.map(line => line[1]).join('\n')} />
      : <FileBody lines={lines} scrollLine={tab.scrollLine} />;
  } else if (tab.kind === 'plan') body = tab.planBody ? <Markdown source={tab.planBody} /> : null;
  else if (tab.kind === 'text') {
    body = tab.text === undefined ? null : tab.textDiff
      ? <DiffBody diffText={tab.text} path={fullPath ?? tab.name} wrap={wrap} />
      : <div className="sheet-text">{tab.text}</div>;
  } else return <div className="doc-view" data-testid={`doc-${tab.kind}`}>{renderTab?.(tab) ?? null}</div>;
  return (
    <div className="doc-view" data-testid={`doc-${tab.kind}`}>
      {row}
      <div className={`doc-body${wrap ? '' : ' nowrap'}`}>{body}</div>
    </div>
  );
}

type SheetTabFace = Pick<RowTab, 'face' | 'mark' | 'work'>;

/** The tabs of Browser or Terminal: the row every tab has, with what a page or
 *  a shell can do in its menu. */
function SheetTabs({ group, tabs, activeId, actions, onAddTab, describe, extraActions }: {
  group: 'browser' | 'term';
  tabs: SheetTab[];
  activeId: string | null;
  actions: SheetActions;
  onAddTab: (group: SheetGroup) => void;
  /** A page's own icon, what it is doing and who uses it. */
  describe?: (tab: SheetTab) => SheetTabFace | null;
  extraActions?: React.ReactNode;
}) {
  const tr = useT();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const add = {
    label: group === 'term' ? tr('sheet.newTerminal') : tr('browser.newTab'),
    testId: `sheet-add-${group}`,
    onClick: () => onAddTab(group),
  };
  const menu = (id: string): MenuEntry[] => {
    const own: MenuEntry[] = group === 'browser' ? [
      ...(actions.reloadTab ? [{ id: 'reload', label: tr('tabs.reload'), icon: RotateCw, onSelect: () => actions.reloadTab?.(id) }] : []),
      ...(actions.duplicateTab ? [{ id: 'duplicate', label: tr('tabs.duplicate'), icon: CopyPlus, onSelect: () => actions.duplicateTab?.(id) }] : []),
    ] : [
      { id: 'rename', label: tr('tabs.rename'), icon: Pencil, onSelect: () => setRenamingId(id) },
      ...(actions.killTab ? [{ id: 'kill', label: tr('tabs.killTerminal'), icon: OctagonX, onSelect: () => actions.killTab?.(id) }] : []),
    ];
    return [
      ...own,
      { kind: 'separator' as const, id: 'sep-own' },
      ...closeEntries(tr, id, tabs.map(tab => tab.id), closing => closing.forEach(id => actions.closeTab(id))),
    ];
  };
  return (
    <PanelTabs
      label={tr(group === 'term' ? 'dock.terminal' : 'dock.browser')}
      testId={`sheet-strip-${group}`}
      tabs={tabs.map(tab => ({
        id: tab.id,
        face: { title: tab.name, icon: <DocIcon kind={tab.icoKind} /> },
        page: `sheet-page-${encodeURIComponent(tab.id)}`,
        testId: `sheet-tab-${tab.kind}`,
        ...describe?.(tab),
      }))}
      activeId={activeId}
      onActivate={actions.activateTab}
      onClose={actions.closeTab}
      onReorder={actions.reorderTab}
      tabMenu={menu}
      rowMenu={() => [{ id: 'new', label: add.label, icon: Plus, onSelect: add.onClick }]}
      add={add}
      renamingId={renamingId}
      onRename={(id, name) => { actions.setTabName(id, name); setRenamingId(null); }}
      onRenameCancel={() => setRenamingId(null)}
      actions={extraActions}
    />
  );
}

/** The page icon in a Browser tab: a small activity ring while loading, a
 *  warning after a failed load, the site's monogram, or a globe when blank.
 *  Monograms stand in for site icons, which the engine does not report. */
function BrowserTabIcon({ record }: { record: GianBrowserTabSnapshot | undefined }) {
  const state = record?.state;
  if (state?.loading) return <span className="browser-tab-ico is-loading" data-testid="browser-tab-loading"><Spinner /></span>;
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
  if (!letter) return <Globe size={16} aria-hidden />;
  return <span className="browser-tab-ico" data-testid="browser-tab-monogram" data-tint={browserMonogramTint(url)}>{letter}</span>;
}

/** The tabs of Browser: page icons, loading and failure marks, whose page it
 *  is, only this session's pages, and Cmd+Option+Left/Right to move between
 *  them while they are shown. */
function BrowserTabs({ tabs, activeId, actions, onAddTab, owners, keyboardActive }: {
  tabs: SheetTab[];
  activeId: string | null;
  actions: SheetActions;
  onAddTab: (group: SheetGroup) => void;
  owners?: BrowserTabOwners;
  keyboardActive: boolean;
}) {
  const tr = useT();
  const registry = useBrowserTabRegistry();
  const agents = useAgentTabs();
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
  const unseen = new Map([...agents].filter(([id]) => hiddenCount > 0 && !shown.some(tab => tab.id === id)));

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

  const describe = (tab: SheetTab): SheetTabFace | null => {
    const record = registry.get(tab.id);
    if (!record) return null;
    const failed = record.lifecycle === 'error' || record.lifecycle === 'crashed';
    const status = record.state.loading ? tr('browser.tab.loading') : failed ? tr('browser.tab.failed') : '';
    const owner = record.sourceSessionId;
    const ownerLabel = owner ? owners?.label(owner) ?? tr('browser.tab.ownerUnknown') : null;
    const ownerText = ownerLabel ? tr('browser.tab.owner').replace('{owner}', ownerLabel) : '';
    const agent = agents.get(tab.id);
    const work = agent === undefined ? undefined : tabWork(tr, agent === null ? null : owners?.label(agent) ?? null);
    const controlled = lockedByAgent(record);
    // Quiet by default: only a page of another session has a mark; the tooltip
    // names the session on every tab.
    const mark = controlled
      ? { id: 'browser-tab-controlled', label: tr('browser.tab.controlled'), icon: <Bot aria-hidden /> }
      : showOwners && ownerLabel && owner !== activeSessionId ? { id: 'browser-tab-owner', label: ownerText, icon: <MessageSquare aria-hidden /> } : null;
    return {
      face: {
        title: tab.name,
        icon: <BrowserTabIcon record={record} />,
        tooltip: [tab.name, record.state.url, status, ownerText, work ?? (controlled ? tr('browser.tab.controlled') : '')].filter(Boolean).join('\n'),
      },
      work,
      mark: mark && <span className="wtab-mark" data-testid={mark.id} role="img" {...named(mark.label)}>{mark.icon}</span>,
    };
  };

  const filterLabel = filtering ? tr('browser.tabs.showAll') : tr('browser.tabs.filterSession');
  const filterTip = unseen.size > 0 ? `${filterLabel}\n${browserWork(tr, unseen, id => owners?.label(id) ?? null)}` : filterLabel;
  // Reordering a filtered strip would compute indexes against the subset.
  const { reorderTab: _reorderTab, ...withoutReorder } = actions;
  return (
    <SheetTabs
      group="browser"
      tabs={shown}
      activeId={activeId}
      actions={filtering ? withoutReorder : actions}
      onAddTab={onAddTab}
      describe={describe}
      extraActions={canFilter && (
        <Button size="sm" variant="ghost" icon={unseen.size > 0 ? <Marked state="running"><ListFilter /></Marked> : <ListFilter />} data-testid="browser-tabs-filter"
                aria-pressed={filtering} {...named(filterLabel)} {...(filterTip !== filterLabel && tip(filterTip))} onClick={() => setOnlyThisSession(value => !value)}>
          {filtering && hiddenCount > 0 && tr('browser.tabs.hidden').replace('{count}', String(hiddenCount))}
        </Button>
      )}
    />
  );
}

/**
 * Panel 2 › Browser and Terminal. Every page and every shell stays mounted
 * behind the one that shows, so nothing loads or ends when you switch.
 */
export function Sheet({ tabs, activeByGroup, activeGroup, actions, renderTab, onAddTab, hidden, browserOwners }: {
  tabs: SheetTab[];
  /** The tab in front, for each of the two. */
  activeByGroup: Partial<Record<SheetGroup, string | null>>;
  /** Which of the two shows; null hides both. */
  activeGroup: SheetGroup | null;
  actions: SheetActions;
  renderTab: (tab: SheetTab) => React.ReactNode;
  /** The + behind the tabs. */
  onAddTab: (group: SheetGroup) => void;
  /** Neither shows; both stay mounted. */
  hidden?: boolean;
  /** Which session opened a page (the desktop's `sourceSessionId`) and its name. Without it no page is marked. */
  browserOwners?: BrowserTabOwners;
}) {
  const groups = (['browser', 'term'] as const).filter(group => tabs.some(tab => tab.group === group));
  if (groups.length === 0) return null;
  return (
    <section className="sheet" data-testid="workbench-sheet" style={hidden ? { display: 'none' } : undefined}>
      {groups.map(group => {
        const own = tabs.filter(tab => tab.group === group);
        const activeId = (own.find(tab => tab.id === activeByGroup[group]) ?? own[0]!).id;
        const shown = group === activeGroup;
        return (
          <div className="sheet-group" key={group} data-active-tab-id={activeId} style={shown ? undefined : { display: 'none' }}>
            {group === 'browser'
              ? <BrowserTabs tabs={own} activeId={activeId} actions={actions} onAddTab={onAddTab} owners={browserOwners} keyboardActive={shown && !hidden} />
              : <SheetTabs group="term" tabs={own} activeId={activeId} actions={actions} onAddTab={onAddTab} />}
            <div className="sheet-content">
              {own.map(tab => (
                <div className="sheet-tab-slot" key={tab.id} role="tabpanel" id={`sheet-page-${encodeURIComponent(tab.id)}`} data-tab-id={tab.id}
                     style={tab.id === activeId ? undefined : { display: 'none' }}>
                  {renderTab(tab)}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}
