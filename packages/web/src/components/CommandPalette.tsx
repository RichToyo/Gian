/**
 * Global search palette (Issue #168 / 0.6.7): replaces the session-name-only
 * model with typed groups. Business kinds come from the Host `/api/search`
 * contract (shared/search.ts); messages of channels and direct messages from
 * its `/api/im/search` (conversations/use-global-search.ts, v0.8.4); settings
 * and commands come from the local static registry (search/registry.ts) keyed
 * by real section anchors and keymap command ids.
 *
 * It lies on its field in the top bar (v0.8.5) and moves nothing in the window.
 * Before a word is typed it shows the last searches, then recent sessions and
 * common available commands. What was typed is kept as the last search, also
 * when it closes without a choice.
 *
 * Requests are debounced and cancelled; a stale response can never overwrite
 * a newer query. Partial index coverage is labelled, never presented as
 * exhaustive. Archived hits are marked. Settings deep-link to their real
 * section anchor; commands run through the App's keymap dispatcher with
 * their availability predicates.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Bot, CalendarClock, Command, Folder, GitBranch, Hash, History, Inbox, MessageSquare, MessageSquareText, MessagesSquare, Search, Settings, X, type LucideIcon,
} from 'lucide-react';
import {
  isHidden,
  type SearchBusinessKind,
  type SearchResult,
  type Session,
  type Workspace,
} from '@gian/shared';
import { useT } from '../i18n/index.js';
import { EN } from '../i18n/en.js';
import type { AppCommand } from '../shortcut-prefs.js';
import { SearchApiError, searchGlobal } from '../api.js';
import type { NavKey } from '../settings/aliases.js';
import { highlight, highlightRanges, plainWords, searchTerms } from '../conversations/search-words.js';
import { searchTime } from '../conversations/HistoryRows.js';
import { isOwnerId, SEARCH_MAX_QUERY } from '../conversations/history-client.js';
import { NO_FILTERS, type SearchFilters, type SearchHit, type SearchKind } from '../conversations/search-client.js';
import { useGlobalSearch } from '../conversations/use-global-search.js';
import { useBotActivityCapability } from '../settings/bot-activity/capability.js';
import { useDelegationCapability } from '../settings/delegation/capability.js';
import { useSlackBridgeCapability } from '../settings/slack-bridge/capability.js';
import {
  COMMANDS_SEARCH_REGISTRY,
  availableSettingEntries,
  matchRegistryEntries,
  settingAnchorId,
  type CommandSearchEntry,
  type SearchPaletteContext,
  type SettingSearchEntry,
} from '../search/registry.js';
import { forgetSearch, lastSearches, rememberSearch, type LastSearch } from '../search/last-searches.js';
import { Alert, Button, cx, EmptyLine, IconButton, KeyHelp, LiveInput, ofInputMethod, Select } from '../ui/index.js';
import { focusables } from '../ui/dialog-stack.js';
import { pageZoom } from '../ui/place.js';

/** `im`: messages of channels and direct messages; `message`: what was said in sessions. */
type KindFilter = 'all' | 'im' | SearchBusinessKind | 'setting' | 'command';
const isLocal = (kind: KindFilter) => kind === 'im' || kind === 'setting' || kind === 'command';

/** What the Host is asked for. Task hits are not shown (owner 2026-12-07: the
 *  Tasks view is gone; a Task's chats are found as chats); the messages of
 *  channels and direct messages come from their own search. */
const KIND_ORDER: readonly SearchBusinessKind[] = [
  'session', 'message', 'workspace', 'worktree', 'agent', 'schedule', 'inbox',
];

/** Common commands offered on the empty query, first available first. */
const EMPTY_QUERY_COMMANDS: readonly AppCommand[] = [
  'session.new', 'app.settings', 'tool.files', 'tool.terminal',
];

const KIND_ICON: Record<SearchBusinessKind, LucideIcon> = {
  session: MessageSquareText, message: MessagesSquare, workspace: Folder, worktree: GitBranch, agent: Bot, schedule: CalendarClock, inbox: Inbox, task: MessageSquareText,
};

const RECENT_LIMIT = 8;
const CONVERSATION_LIMIT = 8;
/** Messages among the other results; the rest is under Messages. */
const MESSAGE_LIMIT = 5;
const SEARCH_DEBOUNCE_MS = 200;

type PaletteRow =
  | { kind: 'last'; id: string; search: LastSearch }
  | { kind: 'result'; id: string; result: SearchResult }
  | { kind: 'setting'; id: string; entry: SettingSearchEntry }
  | { kind: 'command'; id: string; entry: CommandSearchEntry }
  | { kind: 'recent'; id: string; session: Session }
  | { kind: 'conversation'; id: string; conversation: PaletteConversation }
  | { kind: 'im'; id: string; hit: SearchHit }
  /** Leads to all messages with these words. */
  | { kind: 'im-more'; id: string };

export interface PaletteConversation { id: string; title: string; icon: ReactNode }

interface RemoteState {
  status: 'idle' | 'loading' | 'error' | 'ready';
  page: import('@gian/shared').SearchPage | null;
  /** The query/filters this page answers. Rows of a page answering an older
   *  query render dimmed and refuse pick while the new query is in flight. */
  query: string;
  loadingMore: boolean;
}

const IDLE_REMOTE: RemoteState = { status: 'idle', page: null, query: '', loadingMore: false };

/** Search first-party settings by their English titles. */
function registryTitles(entry: { titleKey: string }): string[] {
  const titles: string[] = [];
  const en = EN[entry.titleKey];
  if (en) titles.push(en);
  if (titles.length === 0) titles.push(entry.titleKey);
  return titles;
}

/** What a message says, without its Markdown marks; the Host's positions count in the text with them. */
function Said({ hit, terms }: { hit: SearchHit; terms: readonly string[] }) {
  const plain = plainWords(hit.snippet, terms);
  return <>{plain === hit.snippet ? highlightRanges(hit.snippet, hit.ranges) : highlight(plain, terms)}</>;
}

/** Ranges are UTF-16 offsets into `text` (the returned snippet). */
function Snippet({ text, ranges }: { text: string; ranges: Array<{ start: number; end: number }> }) {
  const parts: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, Math.min(range.start, text.length));
    const end = Math.max(start, Math.min(range.end, text.length));
    if (start > cursor) parts.push({ text: text.slice(cursor, start), hit: false });
    if (end > start) parts.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return (
    <>{parts.map((part, index) => part.hit ? <mark key={index}>{part.text}</mark> : part.text)}</>
  );
}

/** One of the filters of the messages: who wrote them, or where. */
function FacetSelect({ label, any, testId, value, options, onChange }: {
  label: string;
  any: string;
  testId: string;
  value: string | null;
  options: ReadonlyArray<{ id: string; name: string; count: number }>;
  onChange: (id: string | null) => void;
}) {
  // The chosen one keeps its place, also when these words have no match of it.
  const known = useRef(new Map<string, string>()).current;
  for (const option of options) known.set(option.id, option.name);
  return (
    <Select size="sm" className="pal-select" aria-label={label} data-testid={testId} value={value ?? ''} onValueChange={id => onChange(id || null)} options={[
      { value: '', label: `${label}: ${any}` },
      ...(value !== null && !options.some(option => option.id === value) ? [{ value, label: known.get(value) ?? value }] : []),
      ...options.map(option => ({ value: option.id, label: `${option.name} (${option.count.toLocaleString('en-US')})` })),
    ]} />
  );
}

/** One line of the list. The focus stays in the field; the keys move `now`. */
function PaletteLine({ id, index, now, stale, testId, icon, name, sub, end, className, onNow, onPick }: {
  id: string;
  index: number;
  now: boolean;
  /** Answers other words than the ones in the field: it can't be chosen. */
  stale?: boolean;
  testId?: string;
  icon: ReactNode;
  name: ReactNode;
  sub?: ReactNode;
  end?: ReactNode;
  className?: string;
  onNow: () => void;
  onPick: () => void;
}) {
  return (
    <button
      type="button" id={id} role="option" tabIndex={-1} aria-selected={now} aria-disabled={stale || undefined}
      className={cx('ui-pick-row pal-row', className, now && 'is-now', stale && 'is-stale')}
      data-idx={index} data-testid={testId}
      onMouseDown={event => event.preventDefault()}
      // Moves, not enters: the list changing under a resting pointer chooses nothing.
      onPointerMove={() => { if (!now) onNow(); }}
      onClick={onPick}
    >
      <span className="ui-pick-icon" aria-hidden>{icon}</span>
      <span className="ui-pick-text">
        <span className="ui-pick-name">{name}</span>
        {sub && <span className="ui-pick-sub pal-snippet">{sub}</span>}
      </span>
      {end && <span className="ui-pick-end">{end}</span>}
    </button>
  );
}

/** Where the search field is; styles/search.css lays the panel on it. */
function useField(open: boolean): CSSProperties | undefined {
  const [place, setPlace] = useState<{ x: number; w: number } | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const field = document.querySelector('[data-testid="topbar-search"]');
    if (!field) return;
    const measure = () => {
      const box = field.getBoundingClientRect();
      const next = box.width > 0 ? { x: box.left / pageZoom(), w: box.width / pageZoom() } : null;
      setPlace(before => (before?.x === next?.x && before?.w === next?.w ? before : next));
    };
    measure();
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    sizes?.observe(field);
    window.addEventListener('resize', measure);
    return () => { sizes?.disconnect(); window.removeEventListener('resize', measure); };
  }, [open]);
  return place ? { '--field-x': `${place.x}px`, '--field-w': `${place.w}px` } as CSSProperties : undefined;
}

export function CommandPalette({
  open,
  onClose,
  sessions,
  workspaces,
  context,
  onNavigate,
  onOpenSetting,
  onCommand,
  initialQuery,
  initialKind = 'all',
  conversations = [],
  conversationsFirst = false,
  onOpenConversation,
  onOpenMessage,
}: {
  open: boolean;
  onClose: () => void;
  sessions: Session[];
  workspaces: Workspace[];
  context: SearchPaletteContext;
  onNavigate: (result: SearchResult) => void;
  onOpenSetting: (navKey: NavKey, anchorId: string | null) => void;
  onCommand: (command: AppCommand) => void;
  initialQuery?: string;
  /** `im`: opened to look for messages (Search everywhere). */
  initialKind?: 'all' | 'im';
  /** The channels and DMs of this Host; matched here, by name. */
  conversations?: readonly PaletteConversation[];
  /** Somebody looking for one of them (IM): the first ones show before a word is typed. */
  conversationsFirst?: boolean;
  onOpenConversation?: (id: string) => void;
  /** Opens a message where it is. Absent: no messages are looked for (no conversations here). */
  onOpenMessage?: ((hit: SearchHit) => void) | undefined;
}) {
  const t = useT();
  // Entries of a page that needs a Host feature are offered only when the Host has it.
  const slackBridge = useSlackBridgeCapability(open) === 'available';
  const routingProfiles = useDelegationCapability(open) === 'available';
  const paLifecycleV2 = useBotActivityCapability(open) === 'available';
  const [query, setQuery] = useState(initialQuery ?? '');
  // The chosen row by what it is: results that arrive above it don't move the choice.
  const [chosen, setChosen] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>(initialKind);
  const [imFilters, setImFilters] = useState<SearchFilters>(NO_FILTERS);
  const [workspaceFilter, setWorkspaceFilter] = useState<string>('');
  const [includeArchived, setIncludeArchived] = useState(true);
  const [remote, setRemote] = useState<RemoteState>(IDLE_REMOTE);
  const [retryNonce, setRetryNonce] = useState(0);
  const [last, setLast] = useState<LastSearch[]>(lastSearches);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const field = useField(open);
  const listId = useId();
  const requestSeqRef = useRef(0);
  const picked = useRef(false);
  const keepWords = useRef(() => {});

  useEffect(() => {
    if (!open) {
      setQuery('');
      setChosen(null);
      setRemote(IDLE_REMOTE);
      return;
    }
    setQuery(initialQuery ?? '');
    setKindFilter(initialKind);
    setLast(lastSearches());
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    picked.current = false;
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      clearTimeout(timer);
      // However it closes (Escape, a click beside it, ⌘K again, another page):
      // what was typed is the last search.
      if (!picked.current) keepWords.current();
      // Closed without a choice: back to where the keyboard was.
      setTimeout(() => { if (!picked.current && before?.isConnected && (!document.activeElement || document.activeElement === document.body)) before.focus({ preventScroll: true }); }, 0);
    };
  }, [open, initialQuery, initialKind]);

  // Messages belong to no repo, so choosing one leaves them out.
  const imHere = kindFilter === 'im';
  const im = useGlobalSearch(query, imHere ? imFilters : NO_FILTERS, open && onOpenMessage !== undefined && (imHere || (kindFilter === 'all' && !workspaceFilter)));
  const terms = useMemo(() => searchTerms(query), [query]);
  const imStale = im.page !== null && im.answered !== query.trim();

  // Business kinds from the Host index. UI-only kinds are matched locally —
  // the Host contract rejects `setting`/`command` types.
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q || isLocal(kindFilter)) {
      requestSeqRef.current += 1;
      setRemote(IDLE_REMOTE);
      return;
    }
    setRemote(previous => ({ ...previous, status: 'loading', loadingMore: false }));
    const seq = ++requestSeqRef.current;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchGlobal({
        q,
        types: kindFilter === 'all' ? [...KIND_ORDER] : [kindFilter as SearchBusinessKind],
        workspaceId: workspaceFilter || null,
        includeArchived,
        limit: 20,
      }, controller.signal)
        .then(page => {
          if (requestSeqRef.current !== seq) return;
          setRemote({ status: 'ready', page, query: q, loadingMore: false });
        })
        .catch(() => {
          if (controller.signal.aborted || requestSeqRef.current !== seq) return;
          setRemote({ status: 'error', page: null, query: q, loadingMore: false });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, kindFilter, workspaceFilter, includeArchived, retryNonce]);

  /** Continue the current query: the cursor binds query/filters/index
   *  revision Host-side; a 409 stale cursor restarts the same query from
   *  the top instead of failing the list. */
  function loadMoreResults() {
    const page = remote.page;
    if (!page?.next_cursor || remote.loadingMore) return;
    const seq = requestSeqRef.current;
    const cursor = page.next_cursor;
    setRemote(previous => ({ ...previous, loadingMore: true }));
    void searchGlobal({
      q: remote.query,
      types: kindFilter === 'all' ? [...KIND_ORDER] : [kindFilter as SearchBusinessKind],
      workspaceId: workspaceFilter || null,
      includeArchived,
      limit: 20,
      cursor,
    })
      .then(next => {
        if (requestSeqRef.current !== seq) return;
        setRemote(previous => {
          if (!previous.page) return previous;
          const seen = new Set(previous.page.results.map(result => result.id));
          return {
            ...previous,
            loadingMore: false,
            page: {
              ...next,
              results: [...previous.page.results, ...next.results.filter(result => !seen.has(result.id))],
            },
          };
        });
      })
      .catch(error => {
        if (requestSeqRef.current !== seq) return;
        if (error instanceof SearchApiError && error.code === 'stale_cursor') {
          setRetryNonce(nonce => nonce + 1);
          return;
        }
        setRemote(previous => ({ ...previous, loadingMore: false }));
      });
  }

  const groups = useMemo(() => {
    const q = query.trim();
    const out: Array<{ key: string; label: string; rows: PaletteRow[] }> = [];
    const addConversations = () => {
      if (kindFilter !== 'all') return;
      const at = (title: string) => title.toLowerCase().indexOf(q.toLowerCase());
      const rows = conversations.filter(({ title }) => at(title) >= 0)
        .sort((a, b) => Number(at(a.title) > 0) - Number(at(b.title) > 0))
        .slice(0, CONVERSATION_LIMIT)
        .map(conversation => ({ kind: 'conversation' as const, id: `conversation:${conversation.id}`, conversation }));
      if (rows.length > 0) out.push({ key: 'conversation', label: t('palette.group.conversation'), rows });
    };
    const addMessages = () => {
      const page = im.page;
      if (!page || page.hits.length === 0) return;
      const few = kindFilter === 'all';
      const rows: PaletteRow[] = (few ? page.hits.slice(0, MESSAGE_LIMIT) : page.hits).map(hit => ({ kind: 'im' as const, id: `im:${hit.channelId}:${hit.entryId}`, hit }));
      if (few && (page.hits.length > MESSAGE_LIMIT || page.nextCursor)) rows.push({ kind: 'im-more', id: 'im-more' });
      out.push({ key: 'im', label: t('palette.group.im'), rows });
    };
    if (!q && kindFilter === 'all' && last.length > 0) {
      out.push({ key: 'last', label: t('palette.last'), rows: last.map(search => ({ kind: 'last' as const, id: `last:${search.im ? 'im:' : ''}${search.words}`, search })) });
    }
    if (conversationsFirst) { addConversations(); addMessages(); }
    if (!q) {
      const recents = sessions
        .filter(session => session.archived === 0 && !isHidden(session))
        .slice()
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, RECENT_LIMIT)
        .map(session => ({ kind: 'recent' as const, id: `recent:${session.id}`, session }));
      if (recents.length > 0) out.push({ key: 'recent', label: t('palette.group.recent'), rows: recents });
      const common = EMPTY_QUERY_COMMANDS
        .map(command => COMMANDS_SEARCH_REGISTRY.find(entry => entry.command === command))
        .filter((entry): entry is CommandSearchEntry => !!entry && entry.available(context))
        .map(entry => ({ kind: 'command' as const, id: `command:${entry.command}`, entry }));
      if (common.length > 0) out.push({ key: 'command', label: t('palette.group.command'), rows: common });
      return out;
    }
    const page = remote.page;
    if (page) {
      const byKind = new Map<SearchBusinessKind, SearchResult[]>();
      for (const result of page.results) {
        const list = byKind.get(result.kind) ?? [];
        list.push(result);
        byKind.set(result.kind, list);
      }
      for (const kind of KIND_ORDER) {
        const results = byKind.get(kind);
        if (!results || results.length === 0) continue;
        out.push({
          key: kind,
          label: t(`palette.group.${kind}`),
          rows: results.map(result => ({ kind: 'result' as const, id: `result:${result.id}`, result })),
        });
      }
    }
    if (!conversationsFirst) { addConversations(); addMessages(); }
    if (kindFilter === 'all' || kindFilter === 'setting') {
      const rows = matchRegistryEntries(availableSettingEntries({ slackBridge, routingProfiles, paLifecycleV2 }), q, registryTitles)
        .map(({ entry }) => ({ kind: 'setting' as const, id: `setting:${entry.id}`, entry }));
      if (rows.length > 0) out.push({ key: 'setting', label: t('palette.group.setting'), rows });
    }
    if (kindFilter === 'all' || kindFilter === 'command') {
      const rows = matchRegistryEntries(
        COMMANDS_SEARCH_REGISTRY.filter(entry => entry.available(context)),
        q,
        registryTitles,
      ).map(({ entry }) => ({ kind: 'command' as const, id: `command:${entry.command}`, entry }));
      if (rows.length > 0) out.push({ key: 'command', label: t('palette.group.command'), rows });
    }
    return out;
  }, [query, remote.page, sessions, context, kindFilter, t, slackBridge, routingProfiles, paLifecycleV2, conversations, conversationsFirst, im.page, last]);

  const flatRows = useMemo(() => groups.flatMap(group => group.rows), [groups]);
  const idx = Math.max(0, flatRows.findIndex(row => row.id === chosen));
  const choose = (index: number) => setChosen(flatRows[index]?.id ?? null);

  // A page answering an older query stays visible (no flash) but refuses
  // selection — Enter must never jump to a stale target.
  const remoteStale = remote.page !== null && remote.query !== query.trim();

  useEffect(() => {
    setChosen(null);
  }, [query, kindFilter, workspaceFilter, includeArchived, imFilters]);

  // Near the last message, the next ones.
  const { loadMore: moreMessages, more: imMore } = im;
  useEffect(() => {
    if (imHere && imMore === 'idle' && flatRows.length > 0 && idx >= flatRows.length - 3) moreMessages();
  }, [imHere, imMore, idx, flatRows.length, moreMessages]);

  useEffect(() => {
    if (!listRef.current) return;
    listRef.current.querySelector(`[data-idx="${idx}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [idx]);

  /** Puts the words back into the field, where they can still be changed. */
  function searchAgain(search: LastSearch) {
    setQuery(search.words);
    setKindFilter(search.im && onOpenMessage ? 'im' : 'all');
    inputRef.current?.focus();
  }
  const remember = () => rememberSearch({ words: query, ...(imHere && { im: true }) });
  keepWords.current = remember;

  function pick(row: PaletteRow) {
    switch (row.kind) {
      case 'last':
        searchAgain(row.search);
        return;
      case 'result':
        if (remoteStale) return;
        onNavigate(row.result);
        break;
      case 'setting':
        onOpenSetting(row.entry.navKey, settingAnchorId(row.entry));
        break;
      case 'command':
        onCommand(row.entry.command);
        break;
      case 'conversation':
        onOpenConversation?.(row.conversation.id);
        break;
      case 'im':
        if (imStale) return;
        onOpenMessage?.(row.hit);
        break;
      case 'im-more':
        setKindFilter('im');
        inputRef.current?.focus();
        return;
      case 'recent':
        onNavigate({
          id: `recent:${row.session.id}`,
          kind: 'session',
          title: row.session.name?.trim() || '',
          ranges: [],
          target: { type: 'session', session_id: row.session.id, archived: false },
          updated_at: row.session.updated_at,
          archived: false,
        });
        break;
    }
    picked.current = true;
    // A command is no search.
    if (row.kind !== 'command') remember();
    onClose();
  }

  /** In the field: the arrows and Enter are the list's. */
  function onFieldKey(event: ReactKeyboardEvent) {
    if (event.key === 'ArrowDown') choose(Math.min(idx + 1, flatRows.length - 1));
    else if (event.key === 'ArrowUp') choose(Math.max(idx - 1, 0));
    else if (event.key === 'Enter') {
      const row = flatRows[idx];
      if (row && !event.repeat) pick(row);
    } else return;
    event.preventDefault();
  }
  /** Anywhere in it. */
  function onPanelKey(event: ReactKeyboardEvent) {
    // A list that opened from here is in the page, not in the panel.
    const at = event.target as Node;
    if (event.defaultPrevented || ofInputMethod(event) || !panelRef.current?.contains(at)) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
    if (event.key !== 'Tab') return;
    const stops = focusables(panelRef.current);
    const from = event.shiftKey ? stops[0] : stops[stops.length - 1];
    if (at !== from) return;
    event.preventDefault();
    (event.shiftKey ? stops[stops.length - 1] : stops[0])?.focus();
  }

  if (!open) return null;

  const kindFilters: Array<{ key: KindFilter; label: string }> = [
    { key: 'all', label: t('palette.filter.all') },
    ...(onOpenMessage ? [{ key: 'im' as const, label: t('palette.group.im') }] : []),
    { key: 'session', label: t('palette.group.session') },
    { key: 'message', label: t('palette.group.message') },
    { key: 'agent', label: t('palette.group.agent') },
    { key: 'schedule', label: t('palette.group.schedule') },
    { key: 'inbox', label: t('palette.group.inbox') },
    { key: 'setting', label: t('palette.group.setting') },
    { key: 'command', label: t('palette.group.command') },
  ];

  const words = query.trim();
  const showRemoteStatus = words !== '' && !isLocal(kindFilter);
  const imTooLong = [...words].length > SEARCH_MAX_QUERY;
  const imFiltered = imFilters.from !== null || imFilters.inChannel !== null || imFilters.kind !== null;
  const busy = remote.status === 'loading' || im.state === 'loading';
  const nameOf = (id: string | undefined, name: string) => (id && isOwnerId(id) ? t('channel.you') : name);
  const placeOf = (hit: SearchHit) => conversations.find(conversation => conversation.id === hit.channelId)
    ?? { title: hit.place.title, icon: hit.place.kind === 'channel' ? <Hash aria-hidden /> : <MessageSquare aria-hidden /> };

  let flatIndex = -1;
  const line = (row: PaletteRow) => {
    flatIndex += 1;
    const index = flatIndex;
    const common = { id: `${listId}-${index}`, index, now: index === idx, onNow: () => choose(index), onPick: () => pick(row) };
    switch (row.kind) {
      case 'last':
        return (
          <div className="pal-last" role="presentation" key={row.id}>
            <PaletteLine {...common} testId="pal-last" icon={<History />}
                         name={<><span className="pal-row-label">{row.search.words}</span>{row.search.im && <span className="ui-pick-handle"> {t('palette.last.inMessages')}</span>}</>} />
            <IconButton size="sm" icon={<X />} label={t('palette.last.remove').replace('{words}', row.search.words)} data-testid="pal-last-remove"
                        onClick={() => { setLast(forgetSearch(row.search)); inputRef.current?.focus(); }} />
          </div>
        );
      case 'result': {
        const { result } = row;
        const Icon = KIND_ICON[result.kind];
        return (
          <PaletteLine {...common} key={row.id} stale={remoteStale} icon={<Icon />}
                       name={<><span className="pal-row-label">{result.title}</span>{result.subtitle && <span className="ui-pick-handle pal-row-sub">{result.subtitle}</span>}</>}
                       sub={result.snippet && <Snippet text={result.snippet} ranges={result.ranges} />}
                       end={result.archived && t('palette.archived')} />
        );
      }
      case 'im': {
        const { hit } = row;
        const place = placeOf(hit);
        return (
          <PaletteLine {...common} key={row.id} stale={imStale} className="pal-row-im" testId={`pal-im-${hit.entryId}`} icon={place.icon}
                       name={(
                         <>
                           <span className="pal-row-label">{place.title}</span>
                           <span className="ui-pick-handle pal-im-sender">{nameOf(hit.senderId, hit.sender)}</span>
                           {hit.rootId && <span className="ui-pick-handle pal-im-thread"><MessagesSquare aria-hidden />{t('im.search.inThread')}</span>}
                         </>
                       )}
                       sub={<Said hit={hit} terms={terms} />}
                       end={<time dateTime={hit.timestamp}>{searchTime(hit.timestamp)}</time>} />
        );
      }
      case 'im-more': {
        const total = im.page?.total;
        return (
          <PaletteLine {...common} key={row.id} stale={imStale} className="pal-row-more" testId="pal-im-all" icon={<Search />}
                       name={<span className="pal-row-label">{t(total?.complete ? 'palette.im.all' : 'palette.im.allMany').replace('{n}', (total?.count ?? 0).toLocaleString('en-US'))}</span>} />
        );
      }
      case 'conversation':
        return <PaletteLine {...common} key={row.id} icon={row.conversation.icon} name={<span className="pal-row-label">{row.conversation.title}</span>} />;
      case 'setting':
      case 'command':
        return <PaletteLine {...common} key={row.id} icon={row.kind === 'setting' ? <Settings /> : <Command />} name={<span className="pal-row-label">{t(row.entry.titleKey)}</span>} />;
      case 'recent': {
        const where = workspaces.find(workspace => workspace.id === row.session.workspace_id)?.name;
        return (
          <PaletteLine {...common} key={row.id} icon={<MessageSquareText />}
                       name={<><span className="pal-row-label">{row.session.name?.trim() || t('coding.session.untitled')}</span>{where && <span className="ui-pick-handle pal-row-sub">{where}</span>}</>} />
        );
      }
    }
  };
  const hint = imHere && (words === '' || imTooLong || !im.available);
  const chip = (key: string, label: string, on: boolean, onClick: () => void) => (
    <button key={key} type="button" className="pal-chip" aria-pressed={on} data-testid={`pal-filter-${key}`} onClick={onClick}>{label}</button>
  );

  // Two layers: a click beside the panel closes it and does nothing else, and
  // a toast stands between them, so its button can still be pressed.
  return createPortal(
    <>
      <div className="pal-overlay" onMouseDown={event => event.preventDefault()} onClick={onClose} />
      <div className="pal-modal" ref={panelRef} role="dialog" aria-modal="true" aria-label={t('palette.dialog')} style={field} onKeyDown={onPanelKey}>
        <div className="pal-search-row">
          <Search aria-hidden />
          <LiveInput
            ref={inputRef}
            className="pal-input"
            type="text"
            role="combobox"
            aria-expanded={!hint && groups.length > 0}
            aria-controls={listId}
            aria-activedescendant={!hint && flatRows.length > 0 ? `${listId}-${idx}` : undefined}
            aria-label={t('palette.dialog')}
            placeholder={t('palette.placeholder')}
            value={query}
            onValueChange={setQuery}
            onKeyDown={onFieldKey}
            autoComplete="off"
            spellCheck={false}
          />
          {query && <Button size="sm" variant="ghost" data-testid="pal-clear" onClick={() => { setQuery(''); inputRef.current?.focus(); }}>{t('common.clear')}</Button>}
          <IconButton icon={<X />} label={t('palette.closeSearch')} data-testid="pal-close" onClick={onClose} />
        </div>

        <div className="pal-filters" role="group" aria-label={t('palette.filters')}>
          {kindFilters.map(filter => chip(filter.key, filter.label, kindFilter === filter.key, () => setKindFilter(filter.key)))}
          {imHere ? (
            <>
              <Select size="sm" className="pal-select" aria-label={t('palette.im.where')} data-testid="pal-im-kind" value={imFilters.kind ?? ''}
                      onValueChange={kind => setImFilters({ ...imFilters, kind: (kind || null) as SearchKind | null })}
                      options={[{ value: '', label: t('palette.im.anyKind') }, ...(['channel', 'dm', 'thread'] as const).map(kind => ({ value: kind, label: t(`im.search.type.${kind}`) }))]} />
              <FacetSelect label={t('im.search.from')} any={t('im.search.anyone')} testId="pal-im-from" value={imFilters.from}
                           options={(im.page?.senders ?? []).map(sender => ({ id: sender.id, name: nameOf(sender.id, sender.name), count: sender.count }))}
                           onChange={from => setImFilters({ ...imFilters, from })} />
              <FacetSelect label={t('palette.im.in')} any={t('im.search.anywhere')} testId="pal-im-in" value={imFilters.inChannel}
                           options={(im.page?.places ?? []).map(place => ({ id: place.id, name: `${place.kind === 'channel' ? '#' : ''}${place.title}`, count: place.count }))}
                           onChange={inChannel => setImFilters({ ...imFilters, inChannel })} />
            </>
          ) : (
            <>
              {chip('archived', t('palette.includeArchived'), includeArchived, () => setIncludeArchived(value => !value))}
              <Select size="sm" className="pal-select" aria-label={t('palette.allWorkspaces')} data-testid="pal-workspace" value={workspaceFilter} onValueChange={setWorkspaceFilter}
                      options={[{ value: '', label: t('palette.allWorkspaces') }, ...workspaces.map(workspace => ({ value: workspace.id, label: workspace.name }))]} />
            </>
          )}
        </div>

        <div ref={listRef} className="pal-list" aria-busy={busy}>
          {showRemoteStatus && remote.status === 'error' && (
            <Alert small tone="danger" action={<Button size="sm" onClick={() => setRetryNonce(nonce => nonce + 1)}>{t('palette.retry')}</Button>}>{t('palette.error')}</Alert>
          )}
          {showRemoteStatus && remote.page && !remote.page.coverage.complete && <Alert small tone="warning">{t('palette.partial')}</Alert>}
          {words !== '' && im.state === 'failed' && (
            <Alert small tone="danger" data-testid="pal-im-error" action={<Button size="sm" onClick={im.retry}>{t('palette.retry')}</Button>}>{t('palette.im.failed')}</Alert>
          )}
          {im.page && !im.page.coverage.complete && (
            <Alert small tone="warning" data-testid="pal-im-note">{t(im.page.coverage.state === 'error' ? 'im.search.indexError' : 'im.search.building')}</Alert>
          )}
          {hint ? (
            <EmptyLine data-testid="pal-im-hint">
              {!im.available ? t('palette.im.older') : imTooLong ? t('im.search.tooLong').replace('{n}', String(SEARCH_MAX_QUERY)) : t('palette.im.hint')}
            </EmptyLine>
          ) : groups.length === 0 && !busy ? (
            im.state === 'failed' ? null : (
              <EmptyLine data-testid="pal-empty">
                {imHere && imFiltered ? t('palette.im.emptyFiltered') : <span>{t('palette.noResults')} "{query}"</span>}
                {imHere && imFiltered && <Button size="sm" data-testid="pal-im-clear" onClick={() => setImFilters(NO_FILTERS)}>{t('palette.im.clear')}</Button>}
              </EmptyLine>
            )
          ) : null}
          <div id={listId} role="listbox" aria-label={t('palette.results')} data-stale={remoteStale || imStale || undefined}>
            {!hint && groups.map(group => (
              <div key={group.key} role="group" aria-labelledby={`${listId}-${group.key}`} data-group={group.key}>
                <div className="pal-section-head">
                  <span id={`${listId}-${group.key}`}>{group.label}</span>
                  {group.key === 'last' && (
                    <Button size="sm" variant="ghost" data-testid="pal-last-clear" onClick={() => { setLast(forgetSearch()); inputRef.current?.focus(); }}>{t('palette.last.clear')}</Button>
                  )}
                </div>
                {group.rows.map(line)}
              </div>
            ))}
          </div>
          {imHere && !imStale && im.page?.nextCursor && (
            <Button size="sm" className="pal-more" data-testid="pal-im-load-more" busy={im.more === 'loading'} disabled={im.more === 'loading'} onClick={im.loadMore}>
              {t(im.more === 'loading' ? 'inbox.loading' : im.more === 'failed' ? 'im.search.moreFailed' : 'palette.loadMore')}
            </Button>
          )}
          {!remoteStale && remote.page?.next_cursor && (
            <Button size="sm" className="pal-more" data-testid="pal-load-more" busy={remote.loadingMore} disabled={remote.loadingMore} onClick={loadMoreResults}>
              {remote.loadingMore ? t('inbox.loading') : t('palette.loadMore')}
            </Button>
          )}
        </div>

        <KeyHelp />
      </div>
    </>,
    document.body,
  );
}
