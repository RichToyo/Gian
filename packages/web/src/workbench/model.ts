/**
 * The IDE workbench model (0.7.0 Track A): up to two panes side by side, each
 * with its own tab strip. Pure and serializable so every rule (preview tabs,
 * the "other pane" rule, moving and splitting, persistence) is unit-tested
 * without a DOM.
 *
 * A tab is identified by what it shows (`tabKey`): the same conversation or
 * file is never open twice, so opening something that is already open
 * activates it where it is.
 */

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
  | { kind: 'settings' }
  /** The Automations page, or one automation (`scheduleId`, titled `name`). */
  | { kind: 'automations'; scheduleId?: string | null; name?: string }
  /** The Connectors page, or one connector (`connectorId`, titled `name`). */
  | { kind: 'connectors'; connectorId?: string | null; name?: string; attach?: string }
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
  /** A file of a working tree, in the editor; `path` is inside the tree. */
  | { kind: 'file'; workingTreeId: string; path: string }
  /** A Side Chat of a conversation, as its own tab. */
  | { kind: 'sidechat'; sideChatId: string; parentSessionId: string }
  /** A channel or DM (0.7.4, only on a Host that serves the channel reads;
   *  conversations/HostConversations.tsx). Not restored after a restart. */
  | { kind: 'conversation'; channelId: string }
  /** Legacy followed Threads, normalized into the shared IM utility tab. */
  | { kind: 'threads' }
  /** The shared IM utility tab (always placed at index 0 when open): Threads, Later, or Drafts. */
  | { kind: 'im'; view: 'threads' | 'later' | 'drafts' };

export interface Tab {
  /** Equal to `tabKey(ref)`. */
  id: string;
  ref: TabRef;
  /** A preview tab (italic) is replaced by the next preview opened in its
   *  pane; double-click, typing, acting in it or dragging it pins it. */
  preview: boolean;
}

export interface Pane {
  id: string;
  tabs: Tab[];
  activeTabId: string | null;
  /** Recently active tab ids, most recent last: closing the active tab
   *  returns to the one used before it. */
  recent: string[];
}

export interface WorkbenchState {
  /** One or two panes, left to right. */
  panes: Pane[];
  focusedPaneId: string;
  /** Pane 1's share of the main area when there are two panes. */
  split: number;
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
  preview?: boolean;
  /** Focus the pane the tab lands in (default true). */
  focus?: boolean;
  /** Insert at this index instead of after the active tab. */
  index?: number;
}

export const MIN_SPLIT = 0.2;
export const MAX_SPLIT = 0.8;

export function tabKey(ref: TabRef): string {
  switch (ref.kind) {
    case 'chat': return `chat:${ref.sessionId}`;
    case 'new-chat': return 'new-chat:';
    case 'settings': return 'settings';
    case 'automations': return ref.scheduleId ? `automation:${ref.scheduleId}` : 'automations';
    case 'connectors': return ref.connectorId ? `connector:${ref.connectorId}` : 'connectors';
    case 'panel': return `panel:${ref.sessionId}:${ref.panel.kind}${ref.panel.id ? `:${ref.panel.id}` : ''}`;
    case 'doc': return ref.docId ? `doc:${ref.docId}` : `doc-path:${ref.path ?? ''}`;
    case 'memory': return `memory:${ref.botId}:${ref.path}`;
    case 'bot': return `bot:${ref.botId}`;
    case 'file': return `file:${ref.workingTreeId}:${ref.path}`;
    case 'sidechat': return `sidechat:${ref.sideChatId}`;
    case 'conversation': return `conversation:${ref.channelId}`;
    case 'threads': return 'im:utility';
    case 'im': return 'im:utility';
  }
}

export function makeTab(ref: TabRef, preview = false): Tab {
  return { id: tabKey(ref), ref, preview };
}

export function isPinnedImUtility(tab: Tab): tab is Tab & { ref: Extract<TabRef, { kind: 'im' | 'threads' }> } {
  return tab.ref.kind === 'im' || tab.ref.kind === 'threads';
}

export function normalizeImUtilityTabs(state: WorkbenchState, ensure = false): WorkbenchState {
  let selected: Extract<TabRef, { kind: 'im' }> = { kind: 'im', view: 'threads' };
  let found = false;
  for (const pane of state.panes) {
    for (const tab of pane.tabs) {
      if (!isPinnedImUtility(tab)) continue;
      if (!found || pane.activeTabId === tab.id) {
        selected = { kind: 'im', view: tab.ref.kind === 'im' && (tab.ref.view === 'later' || tab.ref.view === 'drafts') ? tab.ref.view : 'threads' };
      }
      found = true;
    }
  }
  if (!found && !ensure) return state;
  const existing = state.panes.flatMap(pane => pane.tabs).filter(isPinnedImUtility);
  if (found && existing.length === 1 && state.panes[0]?.tabs[0] === existing[0] && existing[0]!.ref.kind === 'im'
      && (existing[0]!.ref.view === 'threads' || existing[0]!.ref.view === 'later' || existing[0]!.ref.view === 'drafts')
      && existing[0]!.id === 'im:utility' && !existing[0]!.preview) return state;
  const id = tabKey(selected);
  const panes = state.panes.map((pane, index) => {
    const hadUtility = pane.tabs.some(isPinnedImUtility);
    const utilityActive = pane.activeTabId === 'threads' || pane.activeTabId === 'im:utility'
      || pane.activeTabId?.startsWith('im:') === true;
    const tabs = pane.tabs.filter(tab => !isPinnedImUtility(tab));
    if (index === 0) tabs.unshift(makeTab(selected));
    const activeTabId = index === 0 && (!pane.activeTabId || utilityActive || (!found && tabs.length === 1))
      ? id
      : hadUtility && utilityActive ? tabs[0]?.id ?? null : pane.activeTabId;
    const recent = pane.recent.filter(candidate => candidate !== 'threads' && !candidate.startsWith('im:'));
    if (index === 0 && activeTabId === id) recent.push(id);
    return { ...pane, tabs, activeTabId, recent };
  });
  return collapseEmptyPanes({ ...state, panes });
}

export function openImUtility(state: WorkbenchState, view: Extract<TabRef, { kind: 'im' }>['view']): WorkbenchState {
  const normalized = normalizeImUtilityTabs(state, true);
  return openTab(normalized, { kind: 'im', view }, {
    target: { paneId: normalized.panes[0]!.id }, index: 0, preview: false,
  });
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
 *  the right. */
export function ensureOtherPane(state: WorkbenchState, paneId: string): { state: WorkbenchState; paneId: string } {
  const existing = otherPaneId(state, paneId);
  if (existing) return { state, paneId: existing };
  const id = nextPaneId(state);
  return { state: { ...state, panes: [...state.panes, emptyPane(id)] }, paneId: id };
}

function replacePane(state: WorkbenchState, pane: Pane): WorkbenchState {
  return { ...state, panes: state.panes.map(candidate => candidate.id === pane.id ? pane : candidate) };
}

function touchRecent(recent: string[], id: string): string[] {
  const next = recent.filter(candidate => candidate !== id);
  next.push(id);
  return next.length > 30 ? next.slice(next.length - 30) : next;
}

function activateInPane(pane: Pane, id: string): Pane {
  if (pane.activeTabId === id && pane.recent[pane.recent.length - 1] === id) return pane;
  return { ...pane, activeTabId: id, recent: touchRecent(pane.recent, id) };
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

function insertTab(pane: Pane, tab: Tab, index?: number): Pane {
  const firstNormalIndex = pane.tabs.some(isPinnedImUtility) ? 1 : 0;
  // A preview replaces the pane's preview tab in place.
  if (tab.preview) {
    const previewIndex = pane.tabs.findIndex(candidate => candidate.preview);
    if (previewIndex >= 0 && index === undefined) {
      const replaced = pane.tabs[previewIndex]!;
      const tabs = pane.tabs.slice();
      tabs[previewIndex] = tab;
      return {
        ...pane,
        tabs,
        recent: pane.recent.filter(id => id !== replaced.id),
        activeTabId: pane.activeTabId === replaced.id ? tab.id : pane.activeTabId,
      };
    }
  }
  const tabs = pane.tabs.slice();
  let at: number;
  if (index !== undefined) at = Math.max(firstNormalIndex, Math.min(index, tabs.length));
  else {
    const activeIndex = pane.activeTabId ? tabs.findIndex(candidate => candidate.id === pane.activeTabId) : -1;
    at = Math.max(firstNormalIndex, activeIndex >= 0 ? activeIndex + 1 : tabs.length);
  }
  tabs.splice(at, 0, tab);
  return { ...pane, tabs };
}

/**
 * Open (or reveal) what `ref` points at. Already open: activate it where it
 * is (pinning it unless this is a preview open) — except that opening it in
 * the other pane of the pane it is in moves it there. Not open: add it to
 * the target pane, a preview replacing that pane's preview tab.
 */
export function openTab(state: WorkbenchState, ref: TabRef, options: OpenOptions = {}): WorkbenchState {
  const id = tabKey(ref);
  const preview = options.preview ?? false;
  const focus = options.focus ?? true;
  const existing = findTab(state, id);
  if (existing) {
    const explicitTarget = options.target !== undefined && options.target !== 'focused';
    if (explicitTarget) {
      const resolved = resolveTarget(state, options);
      if (resolved.paneId !== existing.pane.id) {
        return moveTab(resolved.state, id, resolved.paneId, options.index, { focus });
      }
    }
    let pane = activateInPane(existing.pane, id);
    const tab = { ...existing.tab, ref, preview: existing.tab.preview && preview };
    pane = { ...pane, tabs: pane.tabs.map(candidate => candidate.id === id ? tab : candidate) };
    const next = replacePane(state, pane);
    return focus ? { ...next, focusedPaneId: pane.id } : next;
  }
  const resolved = resolveTarget(state, options);
  const pane = paneById(resolved.state, resolved.paneId)!;
  const inserted = activateInPane(insertTab(pane, makeTab(ref, preview), options.index), id);
  const next = replacePane(resolved.state, inserted);
  return focus ? { ...next, focusedPaneId: inserted.id } : next;
}

export function activateTab(state: WorkbenchState, id: string, options: { focus?: boolean } = {}): WorkbenchState {
  const found = findTab(state, id);
  if (!found) return state;
  const pane = activateInPane(found.pane, id);
  const next = pane === found.pane ? state : replacePane(state, pane);
  return options.focus === false || next.focusedPaneId === pane.id ? next : { ...next, focusedPaneId: pane.id };
}

export function pinTab(state: WorkbenchState, id: string): WorkbenchState {
  const found = findTab(state, id);
  if (!found || !found.tab.preview) return state;
  return replacePane(state, {
    ...found.pane,
    tabs: found.pane.tabs.map(tab => tab.id === id ? { ...tab, preview: false } : tab),
  });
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

export function closeTab(state: WorkbenchState, id: string): WorkbenchState {
  return closeTabs(state, [id]);
}

export function closeTabs(state: WorkbenchState, ids: Iterable<string>): WorkbenchState {
  const set = new Set(ids);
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

export function closeOtherTabs(state: WorkbenchState, id: string): WorkbenchState {
  const found = findTab(state, id);
  if (!found) return state;
  return closeTabs(state, found.pane.tabs.filter(tab => tab.id !== id).map(tab => tab.id));
}

export function closeTabsToRight(state: WorkbenchState, id: string): WorkbenchState {
  const found = findTab(state, id);
  if (!found) return state;
  return closeTabs(state, found.pane.tabs.slice(found.index + 1).map(tab => tab.id));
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
  return closeTabs(state, drop);
}

/** Point an open tab at something else in place (the new-chat page turning
 *  into the chat it created). Pins it. */
export function replaceTabRef(state: WorkbenchState, id: string, ref: TabRef): WorkbenchState {
  const found = findTab(state, id);
  if (!found) return state;
  const nextId = tabKey(ref);
  if (nextId === id) {
    return replacePane(state, {
      ...found.pane,
      tabs: found.pane.tabs.map(tab => tab.id === id ? { ...tab, ref, preview: false } : tab),
    });
  }
  // The target is already open elsewhere: close this one and show that.
  if (findTab(state, nextId)) return activateTab(closeTab(state, id), nextId);
  const tabs = found.pane.tabs.map(tab => tab.id === id ? { id: nextId, ref, preview: false } : tab);
  return replacePane(state, {
    ...found.pane,
    tabs,
    activeTabId: found.pane.activeTabId === id ? nextId : found.pane.activeTabId,
    recent: found.pane.recent.map(candidate => candidate === id ? nextId : candidate),
  });
}

/**
 * Drag and drop: move a tab to `toPaneId` at `index` (reorder within its
 * pane, or move across). A dragged tab is pinned. A pane left without tabs
 * closes.
 */
export function moveTab(
  state: WorkbenchState,
  id: string,
  toPaneId: string,
  index?: number,
  options: { focus?: boolean } = {},
): WorkbenchState {
  const found = findTab(state, id);
  const target = paneById(state, toPaneId);
  if (!found || !target || isPinnedImUtility(found.tab)) return state;
  const tab = { ...found.tab, preview: false };
  const targetMinimum = target.tabs.some(isPinnedImUtility) ? 1 : 0;
  if (found.pane.id === toPaneId) {
    const tabs = found.pane.tabs.filter(candidate => candidate.id !== id);
    const at = index === undefined ? tabs.length : Math.max(targetMinimum, Math.min(index, tabs.length));
    tabs.splice(at, 0, tab);
    const pane = activateInPane({ ...found.pane, tabs }, id);
    const next = replacePane(state, pane);
    return options.focus === false ? next : { ...next, focusedPaneId: pane.id };
  }
  const source = removeFromPane(found.pane, new Set([id]));
  const targetTabs = target.tabs.slice();
  const at = index === undefined ? targetTabs.length : Math.max(targetMinimum, Math.min(index, targetTabs.length));
  // A preview tab already in the target stays: the moved tab is pinned.
  targetTabs.splice(at, 0, tab);
  const moved = activateInPane({ ...target, tabs: targetTabs }, id);
  let next = replacePane(replacePane(state, source), moved);
  if (options.focus !== false) next = { ...next, focusedPaneId: moved.id };
  return collapseEmptyPanes(next);
}

/** ⌘\ and "Open in split": move the tab to the pane opposite its own,
 *  creating that pane on the right if needed. The only tab of the only pane
 *  stays where it is (there would be nothing left beside it). */
export function splitTab(state: WorkbenchState, id: string): WorkbenchState {
  const found = findTab(state, id);
  if (!found || isPinnedImUtility(found.tab)) return state;
  if (state.panes.length === 1 && found.pane.tabs.length === 1) return state;
  const { state: withPane, paneId } = ensureOtherPane(state, found.pane.id);
  return moveTab(withPane, id, paneId);
}

/** Drop a tab on the right part of a single pane: a new pane on the right. */
export function moveTabToNewPane(state: WorkbenchState, id: string, side: 'left' | 'right' = 'right'): WorkbenchState {
  const found = findTab(state, id);
  if (found && isPinnedImUtility(found.tab)) return state;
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

const PERSISTED_PANEL_KINDS = new Set(['summary', 'activity']);

/** Tabs that can come back after a restart: their content can be found
 *  again from the ref alone. */
export function isPersistable(ref: TabRef): boolean {
  // Conversations depend on a live Host; the utility view restores and waits for it.
  if (ref.kind === 'conversation') return false;
  if (ref.kind === 'panel') return PERSISTED_PANEL_KINDS.has(ref.panel.kind);
  if (ref.kind === 'doc') return typeof ref.path === 'string' && ref.path.length > 0;
  return true;
}

function persistedRef(ref: TabRef): TabRef {
  // A document comes back by path; its store id is gone with the session.
  if (ref.kind === 'doc') return { kind: 'doc', docId: null, path: ref.path, ...(ref.name ? { name: ref.name } : {}) };
  return ref;
}

export interface PersistedWorkbench {
  v: 1;
  panes: Array<{ id: string; tabs: Array<{ ref: TabRef; preview: boolean }>; active: string | null }>;
  focused: string;
  split: number;
}

export function serializeWorkbench(state: WorkbenchState): PersistedWorkbench {
  return {
    v: 1,
    panes: state.panes.map(pane => {
      const tabs = pane.tabs.filter(tab => isPersistable(tab.ref)).map(tab => {
        const ref = persistedRef(tab.ref);
        return { ref, preview: tab.preview };
      });
      const activeRef = activeTab(pane)?.ref;
      const active = activeRef && isPersistable(activeRef) ? tabKey(persistedRef(activeRef)) : null;
      return { id: pane.id, tabs, active };
    }),
    focused: state.focusedPaneId,
    split: state.split,
  };
}

/** A stored tab as it comes back, or null to drop it. The Tasks view is
 *  gone (owner 2026-12-07): a Task's page (`task`) is dropped, and a Task's
 *  new-chat page (`new-chat` with a `taskId`) comes back as a plain new
 *  chat. A 0.7.5 thread tab (`thread`) is dropped too: threads open in their
 *  conversation's right sidebar again (R-UI1, 0.7.6), and the pane falls
 *  back to another tab. */
function restoredRef(value: unknown): TabRef | null {
  if (!value || typeof value !== 'object') return null;
  const ref = value as Record<string, unknown>;
  if (ref.kind === 'new-chat') return { kind: 'new-chat' };
  if (ref.kind === 'threads') return { kind: 'im', view: 'threads' };
  if (ref.kind === 'im' && ref.view === 'home') return { kind: 'im', view: 'threads' };
  if (ref.kind === 'im' && (ref.view === 'threads' || ref.view === 'later' || ref.view === 'drafts')) {
    return { kind: 'im', view: ref.view };
  }
  return validRef(ref) ? ref : null;
}

/** The key a stored tab id had before `restoredRef` (a Task's new-chat
 *  page was `new-chat:<taskId>`), mapped to the restored tab's key. */
function restoredKey(id: string): string {
  if (id.startsWith('new-chat:')) return 'new-chat:';
  if (id === 'threads' || id.startsWith('im:')) return 'im:utility';
  return id;
}

function validRef(value: unknown): value is TabRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  switch (ref.kind) {
    case 'chat': return typeof ref.sessionId === 'string' && ref.sessionId.length > 0;
    case 'new-chat': return true;
    case 'settings': return true;
    case 'automations': return ref.scheduleId === undefined || ref.scheduleId === null || typeof ref.scheduleId === 'string';
    case 'connectors': return (ref.connectorId === undefined || ref.connectorId === null || typeof ref.connectorId === 'string')
      && (ref.attach === undefined || typeof ref.attach === 'string');
    case 'panel': {
      const panel = ref.panel as Record<string, unknown> | undefined;
      return typeof ref.sessionId === 'string' && !!panel && typeof panel.kind === 'string'
        && PERSISTED_PANEL_KINDS.has(panel.kind);
    }
    case 'doc': return typeof ref.path === 'string' && ref.path.length > 0;
    case 'bot': return typeof ref.botId === 'string' && ref.botId.length > 0;
    case 'memory': return typeof ref.botId === 'string' && ref.botId.length > 0
      && typeof ref.path === 'string' && ref.path.length > 0;
    case 'file': return typeof ref.workingTreeId === 'string' && ref.workingTreeId.length > 0
      && typeof ref.path === 'string' && ref.path.length > 0;
    case 'sidechat': return typeof ref.sideChatId === 'string' && ref.sideChatId.length > 0
      && typeof ref.parentSessionId === 'string' && ref.parentSessionId.length > 0;
    default: return false;
  }
}

/** Rebuild a workbench from storage, dropping anything malformed. Never
 *  throws; falls back to one empty pane. */
export function deserializeWorkbench(raw: unknown): WorkbenchState {
  if (!raw || typeof raw !== 'object') return initialWorkbench();
  const data = raw as Partial<PersistedWorkbench>;
  if (data.v !== 1 || !Array.isArray(data.panes)) return initialWorkbench();
  const seen = new Set<string>();
  const panes: Pane[] = [];
  for (const entry of data.panes.slice(0, 2)) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue;
    if (panes.some(pane => pane.id === entry.id)) continue;
    const tabs: Tab[] = [];
    const activeOriginal = typeof entry.active === 'string' ? entry.active : null;
    for (const persisted of Array.isArray(entry.tabs) ? entry.tabs : []) {
      const ref = persisted ? restoredRef(persisted.ref) : null;
      if (!ref) continue;
      const tab = makeTab(ref, persisted.preview === true);
      if (isPinnedImUtility(tab) && tabs.some(isPinnedImUtility)) {
        if (activeOriginal === (ref.kind === 'im' ? `im:${ref.view}` : 'threads')) {
          const index = tabs.findIndex(isPinnedImUtility);
          tabs[index] = tab;
        }
        continue;
      }
      if (seen.has(tab.id) && !isPinnedImUtility(tab)) continue;
      seen.add(tab.id);
      tabs.push(tab);
    }
    // At most one preview tab per pane.
    let previewSeen = false;
    for (let i = tabs.length - 1; i >= 0; i -= 1) {
      if (!tabs[i]!.preview) continue;
      if (previewSeen) tabs[i] = { ...tabs[i]!, preview: false };
      previewSeen = true;
    }
    const stored = typeof entry.active === 'string' ? restoredKey(entry.active) : null;
    const active = stored !== null && tabs.some(tab => tab.id === stored)
      ? stored
      : tabs[0]?.id ?? null;
    panes.push({ id: entry.id, tabs, activeTabId: active, recent: active ? [active] : [] });
  }
  if (panes.length === 0) return initialWorkbench();
  const state: WorkbenchState = {
    panes,
    focusedPaneId: typeof data.focused === 'string' && panes.some(pane => pane.id === data.focused)
      ? data.focused
      : panes[0]!.id,
    split: clampSplit(typeof data.split === 'number' ? data.split : 0.5),
  };
  return normalizeImUtilityTabs(collapseEmptyPanes(state));
}
