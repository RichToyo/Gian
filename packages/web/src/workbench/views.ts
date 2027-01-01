/**
 * What the main pane shows (v0.8.4). IM, Bots and Files each have their own
 * tabs (model.ts); one of the three is on screen, and the sidebar has its list.
 * Settings, Agents, Automations and Connectors are pages: they have no tab,
 * there is one of each, and they lie over the view they were opened from.
 * Settings lies over the other three as well, and has a page of its own over it.
 *
 * Which view something belongs to depends on the thing alone (`viewOf`), so
 * opening it goes there from anywhere, and a tab never changes its view. A small
 * window (this-window.ts) has one view, for tabs of every kind.
 */
import {
  activeTab,
  buildWorkbench,
  deserializeWorkbench,
  findTab,
  focusedPane,
  initialWorkbench,
  isPage,
  openTab,
  readPanes,
  reopenTab,
  serializeWorkbench,
  tabKey,
  readPage,
  type OpenOptions,
  type PageRef,
  type Pane,
  type PersistedWorkbench,
  type StoredPanes,
  type Tab,
  type TabRef,
  type WorkbenchState,
} from './model.js';
import { SMALL } from './this-window.js';

export type ViewId = 'im' | 'bots' | 'files';
export const VIEWS: readonly ViewId[] = ['im', 'bots', 'files'];
export type PageKind = PageRef['kind'];
/** The pages the rail opens: their list has the sidebar. */
export const LIST_PAGES = ['agents', 'automations', 'connectors'] as const;
export type ListPage = (typeof LIST_PAGES)[number];
export const isListPage = (kind: string | undefined): kind is ListPage => LIST_PAGES.includes(kind as ListPage);

export function viewOf(ref: TabRef): ViewId {
  if (SMALL) return 'bots';
  switch (ref.kind) {
    case 'conversation':
    case 'im': return 'im';
    case 'file':
    case 'attachment':
    case 'doc': return 'files';
    // Sessions, bots and what belongs to them.
    case 'chat':
    case 'new-chat':
    case 'panel':
    case 'memory':
    case 'bot':
    case 'sidechat': return 'bots';
  }
}

/** Where the conversations are, and where the sessions are. */
export const IM_VIEW: ViewId = SMALL ? 'bots' : 'im';

export interface Screens {
  views: Readonly<Record<ViewId, WorkbenchState>>;
  /** The view on screen, or the one under the page that is. */
  view: ViewId;
  /** The open pages over it, the one on screen last. */
  over: readonly PageKind[];
  /** Where each page was left. */
  pages: Readonly<Partial<Record<PageKind, PageRef>>>;
}

export const initialScreens = (): Screens => ({
  views: { im: initialWorkbench(), bots: initialWorkbench(), files: initialWorkbench() }, view: 'im', over: [], pages: {},
});

/** The page on screen, if one is. */
export function pageOf(state: Screens): PageRef | null {
  const kind = state.over.at(-1);
  return kind ? state.pages[kind] ?? ({ kind } as PageRef) : null;
}
/** The tabs of the view on screen, also while a page lies over it. */
export const workbenchOf = (state: Screens): WorkbenchState => state.views[state.view];
/** The panes somebody can see. */
export const panesOnScreen = (state: Screens): readonly Pane[] => (state.over.length > 0 ? [] : workbenchOf(state).panes);
/** The tab somebody looks at. */
export const tabOnScreen = (state: Screens): Tab | undefined => (state.over.length > 0 ? undefined : activeTab(focusedPane(workbenchOf(state))));

export const showView = <S extends Screens>(state: S, view: ViewId): S => (state.view === view && state.over.length === 0 ? state : { ...state, view, over: [] });

/** What the page `kind` lies over, and the page. */
function pagesUpTo(over: readonly PageKind[], kind: PageKind): PageKind[] {
  return isListPage(kind) ? [kind] : [...over.filter(isListPage), kind];
}

/** Shows a page where it was left (`kind`), or at a place in it. */
export function showPage<S extends Screens>(state: S, page: PageKind | PageRef): S {
  const ref = typeof page === 'string' ? state.pages[page] ?? { kind: page } : page;
  if (state.over.at(-1) === ref.kind && state.pages[ref.kind] === ref) return state;
  return { ...state, over: pagesUpTo(state.over, ref.kind), pages: { ...state.pages, [ref.kind]: ref } };
}

/** What was there before the page comes back. */
export const leavePage = <S extends Screens>(state: S): S => (state.over.length > 0 ? { ...state, over: state.over.slice(0, -1) } : state);

export function changeView<S extends Screens>(state: S, view: ViewId, change: (tabs: WorkbenchState) => WorkbenchState): S {
  const tabs = change(state.views[view]);
  return tabs === state.views[view] ? state : { ...state, views: { ...state.views, [view]: tabs } };
}
export const changeViews = <S extends Screens>(state: S, change: (tabs: WorkbenchState) => WorkbenchState): S =>
  VIEWS.reduce((next, view) => changeView(next, view, change), state);

/** Whether opening `ref` leads away from what is on screen. */
export const isElsewhere = (state: Screens, ref: TabRef): boolean => state.over.length > 0 || state.view !== viewOf(ref);

/**
 * Shows `ref` in its view, in its own tab there (`openTab`). Opened behind
 * from another view or a page, it waits there and the screen stays as it is.
 * That is the only place that says so: without `waits` the click goes there.
 */
export function openRef<S extends Screens>(state: S, ref: TabRef | PageRef, options: OpenOptions = {}): S {
  if (isPage(ref)) return showPage(state, ref);
  const view = viewOf(ref);
  if (!isElsewhere(state, ref)) return changeView(state, view, tabs => openTab(tabs, ref, options));
  // The panes and places meant are those of the view the click was in.
  const { target: _target, relativeTo: _relativeTo, index: _index, background: waits, ...rest } = options;
  if (waits) return changeView(state, view, tabs => (findTab(tabs, tabKey(ref)) ? tabs : openTab(tabs, ref, { ...rest, background: true })));
  return showView(changeView(state, view, tabs => openTab(tabs, ref, rest)), view);
}

/** Opens the last closed tab of the view again (`reopenTab`), and shows the view. */
export function reopenIn<S extends Screens>(state: S, exists: (ref: TabRef) => boolean): S {
  const next = changeView(state, state.view, tabs => reopenTab(tabs, exists));
  return next === state ? state : showView(next, state.view);
}

// ─── Persistence ────────────────────────────────────────────────────────────

export interface PersistedScreens {
  views: Record<ViewId, PersistedWorkbench>;
  view: ViewId;
  over: readonly PageKind[];
  pages: Screens['pages'];
  /** Every tab in the one row older versions have, the front one in front. */
  workbench: PersistedWorkbench;
}

export function serializeScreens(state: Screens): PersistedScreens {
  const views = { im: serializeWorkbench(state.views.im), bots: serializeWorkbench(state.views.bots), files: serializeWorkbench(state.views.files) };
  const shown = views[state.view];
  const others = VIEWS.filter(view => view !== state.view).flatMap(view => views[view].panes.flatMap(pane => pane.tabs));
  const workbench = { ...shown, panes: shown.panes.map((pane, index) => (index === 0 ? { ...pane, tabs: [...pane.tabs, ...others] } : pane)) };
  return { views, view: state.view, over: state.over, pages: state.pages, workbench };
}

/** A bot's binding in Settings, until 0.8.4 a page (model.ts `readPage`). */
const OLD_BINDING = 'settings-connector';

const isView = (value: unknown): value is ViewId => VIEWS.includes(value as ViewId);

/** Rebuilds what is on screen from a stored layout; whatever is malformed is
 *  left out. `listed`: the list the sidebar of an older version showed. */
export function parseScreens(data: Record<string, unknown>, listed: ViewId): Screens {
  if (!data.views || typeof data.views !== 'object') return sorted(readPanes(data.workbench), listed);
  const stored = data.views as Record<ViewId, unknown>;
  const read = (view: ViewId) => deserializeWorkbench(stored[view], ref => viewOf(ref) === view);
  const kinds: unknown[] = Array.isArray(data.over) ? data.over : [];
  const { [OLD_BINDING]: old, ...found } = (data.pages ?? {}) as Record<string, unknown>;
  // The binding on screen opens in Connectors; one that isn't is not worth its place there.
  const bound = kinds.at(-1) === OLD_BINDING ? readPage(old) : null;
  const pages = Object.fromEntries([...Object.values(found).map(readPage), bound].flatMap(ref => (ref ? [[ref.kind, ref]] : [])));
  const over: PageKind[] = bound ? [bound.kind]
    : kinds.filter((kind, index): kind is PageKind => isPage({ kind: String(kind) }) && kinds.indexOf(kind) === index);
  return { views: { im: read('im'), bots: read('bots'), files: read('files') }, view: isView(data.view) ? data.view : listed, over, pages };
}

/** One row for everything, as versions before 0.8.4 stored it: each tab goes to
 *  its view, in its order. Two panes stay two in the view that was in front. */
function sorted(stored: StoredPanes, listed: ViewId): Screens {
  const { panes } = stored;
  const focus = panes.find(pane => pane.id === stored.focused);
  const frontOf = (pane: StoredPanes['panes'][number] | undefined) => pane?.tabs.find(ref => tabKey(ref) === pane.active) ?? pane?.tabs[0];
  const front = frontOf(focus);
  const tabs = panes.flatMap(pane => pane.tabs);
  const has = (view: ViewId) => tabs.some(ref => !isPage(ref) && viewOf(ref) === view);
  const view = front && !isPage(front) ? viewOf(front) : has(listed) ? listed : VIEWS.find(has) ?? listed;
  // The rest of the two panes, in one: its front tab is the one that was in front somewhere.
  const fronts = [front, ...panes.filter(pane => pane !== focus).map(frontOf)].flatMap(ref => (ref ? [ref] : []));
  const one = (at: ViewId): StoredPanes => ({
    panes: [{ id: 'pane-1', tabs, active: tabs.length > 0 ? tabKey(fronts.find(ref => !isPage(ref) && viewOf(ref) === at) ?? [...tabs].reverse().find(ref => !isPage(ref) && viewOf(ref) === at) ?? tabs[0]!) : null }],
    focused: 'pane-1', split: 0.5,
  });
  const read = (at: ViewId) => buildWorkbench(at === view ? stored : one(at), ref => viewOf(ref) === at);
  const pages = tabs.filter(isPage);
  return {
    views: { im: read('im'), bots: read('bots'), files: read('files') },
    view,
    over: front && isPage(front) ? [front.kind] : [],
    pages: Object.fromEntries([...pages, ...(front && isPage(front) ? [front] : [])].map(ref => [ref.kind, ref])),
  };
}
