/**
 * One view's tabs (v0.8.4): up to two panes side by side, each with its own
 * tabs. IM, Bots and Files have one such set each (views.ts). Pure and
 * serializable, so every rule is unit-tested without a DOM.
 *
 * Whatever somebody opens has a tab of its own, for as long as they like: no
 * other click takes it, and nothing closes by itself. The same thing is never
 * open twice, opening it again brings its tab to the front. So a tab is found
 * by what it shows (`id`, from `tabKey`).
 */
import { ONE_PANE } from './this-window.js';

/** What a Summary / side chat / detail tab shows for a conversation. The
 *  panel request is the chat panel's own (presentation/chat-panel.ts); the
 *  model only reads its `kind` and an optional id for the key. */
export interface PanelRequestLike {
  kind: string;
  id?: string;
  [field: string]: unknown;
}

export type TabRef =
  /** A conversation: an agent chat, a bot's chat, a Worker or a subtask. */
  | { kind: 'chat'; sessionId: string }
  /** The new-chat page. (Its Task form and the Task page went with the
   *  Tasks view, owner 2026-12-07; see `restoredRef`.) */
  | { kind: 'new-chat' }
  /** Something that belongs to a conversation, shown beside it: its pinned
   *  Summary, its side chats, a plan, an Agent's detail… */
  | { kind: 'panel'; sessionId: string; panel: PanelRequestLike }
  /** A document: a file, a diff, a commit, a worktree. `docId` is the
   *  document store's id; `path` lets a file come back after a restart. */
  | { kind: 'doc'; docId: string | null; path?: string; name?: string }
  /** One of a bot's memory files (MEMORY.md, a journal day, a note). */
  | { kind: 'memory'; botId: string; path: string; mode?: 'preview' | 'source' }
  /** A local bot's page in Bots & Sessions (0.8 M5): Activity ·
   *  Automations · Connectors, with the `.botpane`. */
  | { kind: 'bot'; botId: string }
  /** A file in the editor. `path` is inside its working tree; without one it
   *  is absolute, and the file is for reading. `line`: opened at it. */
  | { kind: 'file'; workingTreeId: string | null; path: string; line?: number | null }
  /** A picture or a file sent in a conversation, in a window without Preview. */
  | { kind: 'attachment'; key: string; name: string; url: string; type?: string; size?: number }
  /** A Side Chat of a conversation, as its own tab. */
  | { kind: 'sidechat'; sideChatId: string; parentSessionId: string }
  /** A channel or DM (0.7.4, only on a Host that serves the channel reads;
   *  conversations/HostConversations.tsx). */
  | { kind: 'conversation'; channelId: string }
  /** One of IM's lists: Threads, Later or Drafts. */
  | { kind: 'im'; view: 'threads' | 'later' | 'drafts' };

/** What the main pane shows without a tab (views.ts). */
export type PageRef =
  | { kind: 'settings' }
  /** The Automations page, or one automation (`scheduleId`, titled `name`). */
  | { kind: 'automations'; scheduleId?: string | null; name?: string }
  /** The Connectors page with what is picked in its list (`entryId`), or with
   *  the connector of one bot's binding (`connectorId`, `<bot>:<binding>`). */
  | { kind: 'connectors'; entryId?: string | null; connectorId?: string | null; name?: string }
  | { kind: 'agents' };

const PAGE_KINDS: ReadonlySet<string> = new Set<PageRef['kind']>(['settings', 'agents', 'automations', 'connectors']);
export const isPage = (ref: { kind: string }): ref is PageRef => PAGE_KINDS.has(ref.kind);

export interface Tab {
  /** Equal to `tabKey(ref)`: what the tab shows. */
  id: string;
  ref: TabRef;
}

export interface Pane {
  id: string;
  tabs: Tab[];
  activeTabId: string | null;
  /** Recently active tab ids, most recent last: closing the active tab
   *  returns to the one used before it. */
  recent: string[];
  /** The tab opened last behind the one in front, since that came to the front. */
  behind?: string;
}

/** A tab somebody closed, and where it stood. */
export interface ClosedTab {
  ref: TabRef;
  paneId: string;
  index: number;
}

export interface WorkbenchState {
  /** One or two panes, left to right. */
  panes: Pane[];
  focusedPaneId: string;
  /** Pane 1's share of the main area when there are two panes. */
  split: number;
  /** The owner closed the last tab: the view stays empty. Without it the app
   *  starts with the last conversation; it is not stored, so a start does too. */
  emptied?: true;
  /** What was closed, the last one last. Not stored either. */
  closed?: readonly ClosedTab[];
}

export type PaneTarget =
  /** The focused pane (default). */
  | 'focused'
  /** The pane opposite `relativeTo` (the focused pane when omitted),
   *  created on the right when there is only one. */
  | 'other'
  | { paneId: string };

export interface OpenOptions {
  target?: PaneTarget;
  relativeTo?: string;
  /** Leave the tab in front where it is; the new one waits behind it. */
  background?: boolean;
  /** Where the new tab goes in the row (a drop); else after the one in front. */
  index?: number;
}

/** What a stored share may be; what fits in the window is fit.ts. */
export const MIN_SPLIT = 0.05;
export const MAX_SPLIT = 0.95;
/** How many closed tabs a view can open again. */
export const CLOSED_LIMIT = 10;

export function tabKey(ref: TabRef | PageRef): string {
  switch (ref.kind) {
    case 'chat': return `chat:${ref.sessionId}`;
    case 'new-chat': return 'new-chat:';
    case 'settings': return 'settings';
    case 'automations': return ref.scheduleId ? `automation:${ref.scheduleId}` : 'automations';
    case 'connectors': return ref.connectorId ? `connector:${ref.connectorId}` : ref.entryId ? `connectors:${ref.entryId}` : 'connectors';
    case 'agents': return 'agents';
    case 'panel': return `panel:${ref.sessionId}:${ref.panel.kind}${ref.panel.id ? `:${ref.panel.id}` : ''}`;
    case 'doc': return ref.docId ? `doc:${ref.docId}` : `doc-path:${ref.path ?? ''}`;
    case 'memory': return `memory:${ref.botId}:${ref.path}`;
    case 'bot': return `bot:${ref.botId}`;
    case 'file': return `file:${ref.workingTreeId ?? ''}:${ref.path}`;
    case 'sidechat': return `sidechat:${ref.sideChatId}`;
    case 'conversation': return `conversation:${ref.channelId}`;
    case 'im': return `im:${ref.view}`;
    case 'attachment': return `attachment:${ref.key}`;
  }
}

export function makeTab(ref: TabRef): Tab {
  return { id: tabKey(ref), ref };
}

export function emptyPane(id: string): Pane {
  return { id, tabs: [], activeTabId: null, recent: [] };
}

export function initialWorkbench(): WorkbenchState {
  return { panes: [emptyPane('pane-1')], focusedPaneId: 'pane-1', split: 0.5 };
}

function nextPaneId(state: WorkbenchState): string {
  let n = 1;
  const used = new Set(state.panes.map(pane => pane.id));
  while (used.has(`pane-${n}`)) n += 1;
  return `pane-${n}`;
}

function clampSplit(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, value));
}

export function paneById(state: WorkbenchState, paneId: string): Pane | undefined {
  return state.panes.find(pane => pane.id === paneId);
}

export function focusedPane(state: WorkbenchState): Pane {
  return paneById(state, state.focusedPaneId) ?? state.panes[0]!;
}

export function activeTab(pane: Pane | undefined): Tab | undefined {
  if (!pane || !pane.activeTabId) return undefined;
  return pane.tabs.find(tab => tab.id === pane.activeTabId);
}

/** Where a tab is open, if anywhere. */
export function findTab(state: WorkbenchState, id: string): { pane: Pane; tab: Tab; index: number } | null {
  for (const pane of state.panes) {
    const index = pane.tabs.findIndex(tab => tab.id === id);
    if (index >= 0) return { pane, tab: pane.tabs[index]!, index };
  }
  return null;
}

export function paneOfTab(state: WorkbenchState, id: string): string | null {
  return findTab(state, id)?.pane.id ?? null;
}

/** The pane opposite `paneId`, or null with a single pane. */
export function otherPaneId(state: WorkbenchState, paneId: string): string | null {
  if (state.panes.length < 2) return null;
  return state.panes.find(pane => pane.id !== paneId)?.id ?? null;
}

/** "Left" or "right" for menus ("Open in left pane"): the side the other
 *  pane is on, or would be created on. */
export function otherPaneSide(state: WorkbenchState, paneId: string): 'left' | 'right' {
  const index = state.panes.findIndex(pane => pane.id === paneId);
  return state.panes.length === 2 && index === 1 ? 'left' : 'right';
}

/** Two panes: the pane opposite `paneId`. One pane: a new pane is added on
 *  the right. A window for one pane has no other: it is the same one. */
export function ensureOtherPane(state: WorkbenchState, paneId: string): { state: WorkbenchState; paneId: string } {
  if (ONE_PANE) return { state, paneId };
  const existing = otherPaneId(state, paneId);
  if (existing) return { state, paneId: existing };
  const id = nextPaneId(state);
  return { state: { ...state, panes: [...state.panes, emptyPane(id)] }, paneId: id };
}

function replacePane(state: WorkbenchState, pane: Pane): WorkbenchState {
  return { ...state, panes: state.panes.map(candidate => candidate.id === pane.id ? pane : candidate) };
}

function activateInPane({ behind, ...pane }: Pane, id: string): Pane {
  return {
    ...pane,
    activeTabId: id,
    recent: pane.recent.at(-1) === id ? pane.recent : [...pane.recent.filter(candidate => candidate !== id), id],
    ...(behind && pane.activeTabId === id ? { behind } : {}),
  };
}

/** Drop a pane that ran out of tabs, as long as another pane remains. */
function collapseEmptyPanes(state: WorkbenchState): WorkbenchState {
  if (state.panes.length < 2) return state;
  const panes = state.panes.filter(pane => pane.tabs.length > 0);
  if (panes.length === state.panes.length) return state;
  if (panes.length === 0) {
    const keep = paneById(state, state.focusedPaneId) ?? state.panes[0]!;
    return { ...state, panes: [keep] };
  }
  const focusedPaneId = panes.some(pane => pane.id === state.focusedPaneId)
    ? state.focusedPaneId
    : panes[0]!.id;
  return { ...state, panes, focusedPaneId };
}

function resolveTarget(state: WorkbenchState, options: OpenOptions): { state: WorkbenchState; paneId: string } {
  const target = options.target ?? 'focused';
  if (target === 'focused') return { state, paneId: focusedPane(state).id };
  if (target === 'other') {
    const origin = options.relativeTo && paneById(state, options.relativeTo)
      ? options.relativeTo
      : focusedPane(state).id;
    return ensureOtherPane(state, origin);
  }
  if (paneById(state, target.paneId)) return { state, paneId: target.paneId };
  return { state, paneId: focusedPane(state).id };
}

/** Where a new tab goes: right after the one in front, or, opened behind it,
 *  after the last one opened there, so several in a row stand in that order. */
function newTabIndex(pane: Pane, background: boolean): number {
  const at = (id: string | null | undefined) => pane.tabs.findIndex(tab => tab.id === id) + 1;
  return Math.max(at(pane.activeTabId), background ? at(pane.behind) : 0) || pane.tabs.length;
}

/**
 * Shows what `ref` points at, always in a tab of its own. Open already, that
 * tab comes to the front, in whichever pane it is. Else a new one does, or it
 * waits behind the tab in front (`background`).
 */
export function openTab(state: WorkbenchState, ref: TabRef, options: OpenOptions = {}): WorkbenchState {
  const id = tabKey(ref);
  const existing = findTab(state, id);
  if (existing) {
    // Only asked for beside something, or dropped at a place, does it move.
    const resolved = options.target === 'other' || options.index !== undefined ? resolveTarget(state, options) : null;
    if (resolved && resolved.paneId !== existing.pane.id) return moveTab(resolved.state, id, resolved.paneId, options.index);
    const pane = activateInPane(existing.pane, id);
    const tabs = pane.tabs.map(tab => (tab.id === id ? { ...tab, ref } : tab));
    return { ...replacePane(state, { ...pane, tabs }), focusedPaneId: pane.id };
  }
  const { state: { emptied: _emptied, ...resolved }, paneId } = resolveTarget(state, options);
  const pane = paneById(resolved, paneId)!;
  const background = options.background === true && !!activeTab(pane);
  const tabs = pane.tabs.slice();
  tabs.splice(Math.max(0, Math.min(options.index ?? newTabIndex(pane, background), tabs.length)), 0, makeTab(ref));
  const next: Pane = { ...pane, tabs };
  return background ? replacePane(resolved, { ...next, behind: id }) : { ...replacePane(resolved, activateInPane(next, id)), focusedPaneId: pane.id };
}

export function activateTab(state: WorkbenchState, id: string): WorkbenchState {
  const found = findTab(state, id);
  if (!found) return state;
  const { pane } = found;
  if (state.focusedPaneId === pane.id && pane.activeTabId === id && pane.recent.at(-1) === id) return state;
  return { ...replacePane(state, activateInPane(pane, id)), focusedPaneId: pane.id };
}

export function focusPane(state: WorkbenchState, paneId: string): WorkbenchState {
  if (state.focusedPaneId === paneId || !paneById(state, paneId)) return state;
  return { ...state, focusedPaneId: paneId };
}

export function setSplit(state: WorkbenchState, split: number): WorkbenchState {
  const next = clampSplit(split);
  return next === state.split ? state : { ...state, split: next };
}

/** The tab to show after the active one closes: the most recently used
 *  remaining tab, else the nearest one to its right, else to its left. */
function successor(pane: Pane, closing: ReadonlySet<string>, remaining: Tab[]): string | null {
  if (remaining.length === 0) return null;
  for (let i = pane.recent.length - 1; i >= 0; i -= 1) {
    const id = pane.recent[i]!;
    if (!closing.has(id) && remaining.some(tab => tab.id === id)) return id;
  }
  const index = pane.tabs.findIndex(tab => tab.id === pane.activeTabId);
  for (let i = index + 1; i < pane.tabs.length; i += 1) {
    if (!closing.has(pane.tabs[i]!.id)) return pane.tabs[i]!.id;
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    if (!closing.has(pane.tabs[i]!.id)) return pane.tabs[i]!.id;
  }
  return remaining[0]!.id;
}

function removeFromPane(pane: Pane, ids: ReadonlySet<string>): Pane {
  if (!pane.tabs.some(tab => ids.has(tab.id))) return pane;
  const remaining = pane.tabs.filter(tab => !ids.has(tab.id));
  const activeTabId = pane.activeTabId && ids.has(pane.activeTabId)
    ? successor(pane, ids, remaining)
    : pane.activeTabId;
  return {
    ...pane,
    tabs: remaining,
    activeTabId,
    recent: pane.recent.filter(id => !ids.has(id)),
  };
}

/** What a closed tab comes back as. A document goes with its tab, its file doesn't. */
function closedRef(ref: TabRef): TabRef | null {
  if (ref.kind !== 'doc') return ref;
  return ref.path?.startsWith('/') ? { kind: 'file', workingTreeId: null, path: ref.path } : null;
}

/** The owner closes tabs. */
export function closeTabs(state: WorkbenchState, ids: Iterable<string>): WorkbenchState {
  const set = new Set(ids);
  const next = dropTabs(state, set);
  if (next === state) return state;
  // As if closed one by one from the right: opened again, each finds its place.
  const closing = state.panes.flatMap(pane => pane.tabs.flatMap((tab, index): ClosedTab[] => {
    const ref = set.has(tab.id) ? closedRef(tab.ref) : null;
    return ref ? [{ ref, paneId: pane.id, index }] : [];
  }).reverse());
  const closed = [...(state.closed ?? []).filter(old => !closing.some(({ ref }) => tabKey(ref) === tabKey(old.ref))), ...closing].slice(-CLOSED_LIMIT);
  return { ...next, closed, ...emptied(next) };
}
const emptied = (state: WorkbenchState) => (state.panes.every(pane => pane.tabs.length === 0) ? { emptied: true as const } : {});

/** The tab is in another window now: gone as if closed, but not to be opened again here. */
export function takeOut(state: WorkbenchState, id: string): WorkbenchState {
  const next = dropTabs(state, new Set([id]));
  return next === state ? state : { ...next, ...emptied(next) };
}

/** The tab "Reopen closed tab" opens: the last one closed that isn't open again
 *  and still is there (`exists`). */
export const lastClosed = (state: WorkbenchState, exists: (ref: TabRef) => boolean): ClosedTab | undefined =>
  [...state.closed ?? []].reverse().find(({ ref }) => !findTab(state, tabKey(ref)) && exists(ref));

/** Opens it in front, where it stood; without its pane, after the tab in front. */
export function reopenTab(state: WorkbenchState, exists: (ref: TabRef) => boolean): WorkbenchState {
  const tab = lastClosed(state, exists);
  if (!tab) return state;
  const closed = state.closed!.slice(0, state.closed!.indexOf(tab));
  return openTab({ ...state, closed }, tab.ref, paneById(state, tab.paneId) ? { target: { paneId: tab.paneId }, index: tab.index } : {});
}

function dropTabs(state: WorkbenchState, set: ReadonlySet<string>): WorkbenchState {
  if (set.size === 0) return state;
  let changed = false;
  const panes = state.panes.map(pane => {
    const next = removeFromPane(pane, set);
    if (next !== pane) changed = true;
    return next;
  });
  if (!changed) return state;
  return collapseEmptyPanes({ ...state, panes });
}

export function closeAllTabs(state: WorkbenchState, paneId: string): WorkbenchState {
  const pane = paneById(state, paneId);
  if (!pane) return state;
  return closeTabs(state, pane.tabs.map(tab => tab.id));
}

/** Remove every tab whose ref no longer resolves (a deleted conversation, a
 *  closed document). */
export function pruneTabs(state: WorkbenchState, keep: (tab: Tab) => boolean): WorkbenchState {
  const drop: string[] = [];
  for (const pane of state.panes) for (const tab of pane.tabs) if (!keep(tab)) drop.push(tab.id);
  return dropTabs(state, new Set(drop));
}

/** Point an open tab at something else in place (the new-chat page turning
 *  into the chat it created). */
export function replaceTabRef(state: WorkbenchState, id: string, ref: TabRef): WorkbenchState {
  const found = findTab(state, id);
  if (!found) return state;
  const nextId = tabKey(ref);
  if (nextId === id) {
    return replacePane(state, {
      ...found.pane,
      tabs: found.pane.tabs.map(tab => tab.id === id ? { ...tab, ref } : tab),
    });
  }
  // The target is already open elsewhere: close this one and show that.
  if (findTab(state, nextId)) return activateTab(dropTabs(state, new Set([id])), nextId);
  const tabs = found.pane.tabs.map(tab => tab.id === id ? { ...tab, id: nextId, ref } : tab);
  return replacePane(state, {
    ...found.pane,
    tabs,
    activeTabId: found.pane.activeTabId === id ? nextId : found.pane.activeTabId,
    recent: found.pane.recent.map(candidate => candidate === id ? nextId : candidate),
  });
}

/**
 * Drag and drop: move a tab to `toPaneId` at `index` (reorder within its
 * pane, or move across). A pane left without tabs closes.
 */
export function moveTab(state: WorkbenchState, id: string, toPaneId: string, index?: number): WorkbenchState {
  const found = findTab(state, id);
  const target = paneById(state, toPaneId);
  if (!found || !target) return state;
  const place = (pane: Pane): Pane => {
    const tabs = pane.tabs.filter(tab => tab.id !== id);
    tabs.splice(index === undefined ? tabs.length : Math.max(0, Math.min(index, tabs.length)), 0, found.tab);
    return activateInPane({ ...pane, tabs }, id);
  };
  const source = found.pane.id === toPaneId ? state : replacePane(state, removeFromPane(found.pane, new Set([id])));
  return collapseEmptyPanes({ ...replacePane(source, place(target)), focusedPaneId: toPaneId });
}

/** ⌘\ and "Open in split": move the tab to the pane opposite its own,
 *  creating that pane on the right if needed. The only tab of the only pane
 *  stays where it is (there would be nothing left beside it). */
export function splitTab(state: WorkbenchState, id: string): WorkbenchState {
  const found = findTab(state, id);
  if (!found) return state;
  if (state.panes.length === 1 && found.pane.tabs.length === 1) return state;
  const { state: withPane, paneId } = ensureOtherPane(state, found.pane.id);
  return paneId === found.pane.id ? state : moveTab(withPane, id, paneId);
}

/** Drop a tab on the right part of a single pane: a new pane on the right. */
export function moveTabToNewPane(state: WorkbenchState, id: string, side: 'left' | 'right' = 'right'): WorkbenchState {
  const found = findTab(state, id);
  if (!found || state.panes.length >= 2) return found ? splitTab(state, id) : state;
  if (found.pane.tabs.length === 1) return state;
  const paneIdNew = nextPaneId(state);
  const panes = side === 'right'
    ? [...state.panes, emptyPane(paneIdNew)]
    : [emptyPane(paneIdNew), ...state.panes];
  return moveTab({ ...state, panes }, id, paneIdNew);
}

/** Keyboard tab cycling within the focused pane. */
export function cycleTab(state: WorkbenchState, delta: 1 | -1): WorkbenchState {
  const pane = focusedPane(state);
  if (pane.tabs.length < 2) return state;
  const index = Math.max(0, pane.tabs.findIndex(tab => tab.id === pane.activeTabId));
  const next = pane.tabs[(index + delta + pane.tabs.length) % pane.tabs.length]!;
  return activateTab(state, next.id);
}

// ─── Persistence ────────────────────────────────────────────────────────────

const PERSISTED_PANEL_KINDS = new Set(['summary']);

/** Tabs that can come back after a restart: their content can be found
 *  again from the ref alone. */
export function isPersistable(ref: TabRef): boolean {
  if (ref.kind === 'panel') return PERSISTED_PANEL_KINDS.has(ref.panel.kind);
  if (ref.kind === 'doc') return typeof ref.path === 'string' && ref.path.length > 0;
  return true;
}

export function persistedRef(ref: TabRef): TabRef {
  // A document comes back by path; its store id is gone with the session.
  if (ref.kind === 'doc') return { kind: 'doc', docId: null, path: ref.path, ...(ref.name ? { name: ref.name } : {}) };
  if (ref.kind === 'file') return { kind: 'file', workingTreeId: ref.workingTreeId, path: ref.path };
  return ref;
}

/** Older versions start with this too: they read `ref` and leave out the kinds
 *  and fields they don't know. In some of them a click took a tab that wasn't
 *  `kept`, so every tab is stored as one that was. Nothing here reads it. */
export interface PersistedWorkbench {
  v: 1;
  panes: Array<{ id: string; tabs: Array<{ ref: TabRef; kept: true }>; active: string | null }>;
  focused: string;
  split: number;
}

export function serializeWorkbench(state: WorkbenchState): PersistedWorkbench {
  return {
    v: 1,
    panes: state.panes.map(pane => {
      const tabs = pane.tabs.filter(tab => isPersistable(tab.ref)).map(tab => ({ ref: persistedRef(tab.ref), kept: true as const }));
      const activeRef = activeTab(pane)?.ref;
      const active = activeRef && isPersistable(activeRef) ? tabKey(persistedRef(activeRef)) : null;
      return { id: pane.id, tabs, active };
    }),
    focused: state.focusedPaneId,
    split: state.split,
  };
}

/** One stored tab as it comes back; null for a page, and for what is malformed or gone. */
export function readTabRef(value: unknown): TabRef | null {
  const ref = restoredRef(value);
  return ref && !isPage(ref) ? ref : null;
}

/** A stored tab as it comes back, or null to drop it. The Tasks view is
 *  gone (owner 2026-12-07): a Task's page (`task`) is dropped, and a Task's
 *  new-chat page (`new-chat` with a `taskId`) comes back as a plain new
 *  chat. A 0.7.5 thread tab (`thread`) is dropped too: threads open in their
 *  conversation's right sidebar again (R-UI1, 0.7.6), and the pane falls
 *  back to another tab. */
function restoredRef(value: unknown): TabRef | PageRef | null {
  if (!value || typeof value !== 'object') return null;
  const ref = value as Record<string, unknown>;
  if (ref.kind === 'new-chat') return { kind: 'new-chat' };
  if (ref.kind === 'threads') return { kind: 'im', view: 'threads' };
  if (ref.kind === 'im' && ref.view === 'home') return { kind: 'im', view: 'threads' };
  if (ref.kind === 'im' && (ref.view === 'threads' || ref.view === 'later' || ref.view === 'drafts')) {
    return { kind: 'im', view: ref.view };
  }
  // A document's own id ends with the app; its path opens in the editor.
  if (ref.kind === 'doc') return typeof ref.path === 'string' && ref.path.startsWith('/') ? { kind: 'file', workingTreeId: null, path: ref.path } : null;
  return readPage(ref) ?? (validRef(ref) ? ref : null);
}

/** The tab a stored id means now. A Task's new-chat page was
 *  `new-chat:<taskId>`; Threads, Later and Drafts shared one tab. */
function restoredActive(id: string, refs: ReadonlyArray<TabRef | PageRef>): TabRef | PageRef | undefined {
  return refs.find(ref => tabKey(ref) === id)
    ?? (id.startsWith('doc-path:') ? refs.find(ref => tabKey(ref) === `file::${id.slice('doc-path:'.length)}`) : undefined)
    ?? (id.startsWith('new-chat:') ? refs.find(ref => ref.kind === 'new-chat') : undefined)
    ?? (id.startsWith('connector:') ? refs.find(ref => ref.kind === 'connectors') : undefined)
    ?? (id === 'threads' || id.startsWith('im:') ? refs.find(ref => ref.kind === 'im') : undefined);
}

/** A stored page as it comes back, or null. Until 0.8.4 a bot's binding had a
 *  page of its own, also in Settings (`settings-connector`), and a form for a
 *  new one, stored with only the bot (`attach`): Connectors has all of it. */
export function readPage(value: unknown): PageRef | null {
  if (!value || typeof value !== 'object') return null;
  const ref = value as Record<string, unknown>;
  const maybe = (id: unknown) => id === undefined || id === null || typeof id === 'string';
  switch (ref.kind) {
    case 'settings':
    case 'agents': return ref as PageRef;
    case 'automations': return maybe(ref.scheduleId) ? ref as PageRef : null;
    case 'settings-connector':
    case 'connectors': {
      if (!maybe(ref.entryId) || !maybe(ref.connectorId)) return null;
      const { kind: _kind, attach, connectorId, ...rest } = ref;
      if (typeof connectorId === 'string' && connectorId) {
        return !attach && connectorId.includes(':') ? { ...rest, kind: 'connectors', connectorId } : { kind: 'connectors' };
      }
      return ref.kind === 'connectors' ? { ...rest, kind: 'connectors' } : null;
    }
    default: return null;
  }
}

function validRef(value: unknown): value is TabRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  switch (ref.kind) {
    // What was only picked, and not sent yet, is gone with its page.
    case 'attachment': return typeof ref.key === 'string' && typeof ref.name === 'string' && typeof ref.url === 'string' && ref.url.startsWith('/');
    case 'chat': return typeof ref.sessionId === 'string' && ref.sessionId.length > 0;
    case 'new-chat': return true;
    case 'conversation': return typeof ref.channelId === 'string' && ref.channelId.length > 0;
    case 'panel': {
      const panel = ref.panel as Record<string, unknown> | undefined;
      return typeof ref.sessionId === 'string' && !!panel && typeof panel.kind === 'string'
        && PERSISTED_PANEL_KINDS.has(panel.kind);
    }
    case 'bot': return typeof ref.botId === 'string' && ref.botId.length > 0;
    case 'memory': return typeof ref.botId === 'string' && ref.botId.length > 0
      && typeof ref.path === 'string' && ref.path.length > 0;
    case 'file': return typeof ref.path === 'string' && (ref.workingTreeId === null
      ? ref.path.startsWith('/') : typeof ref.workingTreeId === 'string' && ref.workingTreeId.length > 0 && ref.path.length > 0);
    case 'sidechat': return typeof ref.sideChatId === 'string' && ref.sideChatId.length > 0
      && typeof ref.parentSessionId === 'string' && ref.parentSessionId.length > 0;
    default: return false;
  }
}

/** A stored set of tabs as it was written, with the pages that were tabs in
 *  older versions; whatever is malformed is left out. */
export interface StoredPanes {
  panes: Array<{ id: string; tabs: Array<TabRef | PageRef>; active: string | null }>;
  focused: string | null;
  split: number;
}

export function readPanes(raw: unknown): StoredPanes {
  const data = (raw ?? {}) as Partial<PersistedWorkbench>;
  const seen = new Set<string>();
  const panes: StoredPanes['panes'] = [];
  for (const entry of data.v === 1 && Array.isArray(data.panes) ? data.panes.slice(0, 2) : []) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || panes.some(pane => pane.id === entry.id)) continue;
    const tabs = (Array.isArray(entry.tabs) ? entry.tabs : []).flatMap(stored => {
      const ref = stored ? restoredRef(stored.ref) : null;
      if (!ref || seen.has(tabKey(ref))) return [];
      seen.add(tabKey(ref));
      return [ref];
    });
    const active = typeof entry.active === 'string' ? restoredActive(entry.active, tabs) : undefined;
    panes.push({ id: entry.id, tabs, active: active ? tabKey(active) : null });
  }
  return {
    panes,
    focused: typeof data.focused === 'string' && panes.some(pane => pane.id === data.focused) ? data.focused : panes[0]?.id ?? null,
    split: clampSplit(typeof data.split === 'number' ? data.split : 0.5),
  };
}

/** The tabs of `stored` that belong here, as a set of their own. */
export function buildWorkbench(stored: StoredPanes, belongs: (ref: TabRef) => boolean): WorkbenchState {
  const panes = stored.panes.map((entry): Pane => {
    const tabs = entry.tabs.flatMap(ref => (!isPage(ref) && belongs(ref) ? [makeTab(ref)] : []));
    const active = (tabs.find(tab => tab.id === entry.active) ?? tabs[0])?.id ?? null;
    return { id: entry.id, tabs, activeTabId: active, recent: active ? [active] : [] };
  });
  if (panes.length === 0) return initialWorkbench();
  return collapseEmptyPanes({ panes, focusedPaneId: stored.focused ?? panes[0]!.id, split: stored.split });
}

/** Rebuild a view's tabs from storage. Never throws; falls back to one empty pane. */
export function deserializeWorkbench(raw: unknown, belongs: (ref: TabRef) => boolean = () => true): WorkbenchState {
  return buildWorkbench(readPanes(raw), belongs);
}
