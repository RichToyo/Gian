/**
 * Global search palette (Issue #168 / 0.6.7): replaces the session-name-only
 * model with typed groups. Business kinds come from the Host `/api/search`
 * contract (shared/search.ts); messages of channels and direct messages from
 * its `/api/im/search` (conversations/use-global-search.ts, v0.8.4); settings
 * and commands come from the local static registry (search/registry.ts) keyed
 * by real section anchors and keymap command ids. An empty query shows recent sessions plus common
 * available commands.
 *
 * Requests are debounced and cancelled; a stale response can never overwrite
 * a newer query. Partial index coverage is labelled, never presented as
 * exhaustive. Archived hits are marked. Settings deep-link to their real
 * section anchor; commands run through the App's keymap dispatcher with
 * their availability predicates.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Hash, MessageSquare, MessagesSquare, Search } from 'lucide-react';
import type {
  KeymapCommand,
  SearchBusinessKind,
  SearchResult,
  Session,
  Workspace,
} from '@gian/shared';
import { useT } from '../i18n/index.js';
import { EN } from '../i18n/en.js';
import { SearchApiError, searchGlobal } from '../api.js';
import type { NavKey } from '../settings/aliases.js';
import { highlight, highlightRanges, plainWords, searchTerms } from '../conversations/search-words.js';
import { searchTime } from '../conversations/HistoryRows.js';
import { isOwnerId, SEARCH_MAX_QUERY } from '../conversations/history-client.js';
import { NO_FILTERS, type SearchFilters, type SearchHit, type SearchKind } from '../conversations/search-client.js';
import { useGlobalSearch } from '../conversations/use-global-search.js';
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
const EMPTY_QUERY_COMMANDS: readonly KeymapCommand[] = [
  'session.new', 'app.settings', 'tool.files', 'tool.terminal',
];

const RECENT_LIMIT = 8;
const CONVERSATION_LIMIT = 8;
/** Messages among the other results; the rest is under Messages. */
const MESSAGE_LIMIT = 5;
const SEARCH_DEBOUNCE_MS = 200;

type PaletteRow =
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
    <span className="pal-snippet">
      {parts.map((part, index) => part.hit ? <mark key={index}>{part.text}</mark> : part.text)}
    </span>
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
    <select className="pal-ws-select" aria-label={label} data-testid={testId} value={value ?? ''} onChange={event => onChange(event.target.value || null)}>
      <option value="">{label}: {any}</option>
      {value !== null && !options.some(option => option.id === value) && <option value={value}>{known.get(value) ?? value}</option>}
      {options.map(option => <option key={option.id} value={option.id}>{option.name} ({option.count.toLocaleString('en-US')})</option>)}
    </select>
  );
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
  onCommand: (command: KeymapCommand) => void;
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
  // Slack Bridge entries are offered only when the Host reports the bridge.
  const slackBridge = useSlackBridgeCapability(open);
  const [query, setQuery] = useState(initialQuery ?? '');
  // The chosen row by what it is: results that arrive above it don't move the choice.
  const [chosen, setChosen] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>(initialKind);
  const [imFilters, setImFilters] = useState<SearchFilters>(NO_FILTERS);
  const [workspaceFilter, setWorkspaceFilter] = useState<string>('');
  const [includeArchived, setIncludeArchived] = useState(true);
  const [remote, setRemote] = useState<RemoteState>(IDLE_REMOTE);
  const [retryNonce, setRetryNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);
  const picked = useRef(false);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setChosen(null);
      setRemote(IDLE_REMOTE);
      return;
    }
    setQuery(initialQuery ?? '');
    setKindFilter(initialKind);
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    picked.current = false;
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      clearTimeout(timer);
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
    if (conversationsFirst) { addConversations(); addMessages(); }
    if (!q) {
      const recents = sessions
        .filter(session => session.archived === 0)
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
      const rows = matchRegistryEntries(availableSettingEntries({ slackBridge: slackBridge === 'available' }), q, registryTitles)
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
  }, [query, remote.page, sessions, context, kindFilter, t, slackBridge, conversations, conversationsFirst, im.page]);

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

  function pick(row: PaletteRow) {
    switch (row.kind) {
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
    onClose();
  }

  function handleKeyDown(event: React.KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      choose(Math.min(idx + 1, flatRows.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      choose(Math.max(idx - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const row = flatRows[idx];
      if (row) pick(row);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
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

  return (
    <div className="pal-overlay" onPointerDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="pal-modal" role="dialog" aria-modal="true" aria-label={t('palette.dialog')}>
        <div className="pal-search-row">
          <Search className="pal-search-ico" aria-hidden />
          <input
            ref={inputRef}
            className="pal-input"
            type="text"
            placeholder={t('palette.placeholder')}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            autoComplete="off"
            spellCheck={false}
          />
          <kbd className="pal-esc-hint">Esc</kbd>
        </div>

        <div className="pal-filters">
          {kindFilters.map(filter => (
            <button
              key={filter.key}
              type="button"
              className={`pal-chip${kindFilter === filter.key ? ' active' : ''}`}
              data-testid={`pal-filter-${filter.key}`}
              onClick={() => setKindFilter(filter.key)}
            >
              {filter.label}
            </button>
          ))}
          {imHere ? (
            <>
              <select className="pal-ws-select" aria-label={t('palette.im.where')} data-testid="pal-im-kind" value={imFilters.kind ?? ''}
                      onChange={event => setImFilters({ ...imFilters, kind: (event.target.value || null) as SearchKind | null })}>
                <option value="">{t('palette.im.anyKind')}</option>
                {(['channel', 'dm', 'thread'] as const).map(kind => <option key={kind} value={kind}>{t(`im.search.type.${kind}`)}</option>)}
              </select>
              <FacetSelect label={t('im.search.from')} any={t('im.search.anyone')} testId="pal-im-from" value={imFilters.from}
                           options={(im.page?.senders ?? []).map(sender => ({ id: sender.id, name: nameOf(sender.id, sender.name), count: sender.count }))}
                           onChange={from => setImFilters({ ...imFilters, from })} />
              <FacetSelect label={t('palette.im.in')} any={t('im.search.anywhere')} testId="pal-im-in" value={imFilters.inChannel}
                           options={(im.page?.places ?? []).map(place => ({ id: place.id, name: `${place.kind === 'channel' ? '#' : ''}${place.title}`, count: place.count }))}
                           onChange={inChannel => setImFilters({ ...imFilters, inChannel })} />
            </>
          ) : (
            <>
            <select
              className="pal-ws-select"
              aria-label={t('palette.allWorkspaces')}
              value={workspaceFilter}
              onChange={event => setWorkspaceFilter(event.target.value)}
            >
              <option value="">{t('palette.allWorkspaces')}</option>
              {workspaces.map(workspace => (
                <option key={workspace.id} value={workspace.id}>{workspace.name}</option>
              ))}
            </select>
            <button
              type="button"
              className={`pal-chip${includeArchived ? ' active' : ''}`}
              data-testid="pal-filter-archived"
              aria-pressed={includeArchived}
              onClick={() => setIncludeArchived(value => !value)}
            >
              {t('palette.includeArchived')}
            </button>
            </>
          )}
        </div>

        <div ref={listRef} className="pal-list" aria-busy={busy}>
          {showRemoteStatus && remote.status === 'error' && (
            <div className="pal-error" role="alert">
              <span>{t('palette.error')}</span>
              <button type="button" className="pal-retry" onClick={() => setRetryNonce(nonce => nonce + 1)}>
                {t('palette.retry')}
              </button>
            </div>
          )}
          {showRemoteStatus && remote.page && !remote.page.coverage.complete && (
            <div className="pal-partial" role="status">{t('palette.partial')}</div>
          )}
          {words !== '' && im.state === 'failed' && (
            <div className="pal-error" role="alert" data-testid="pal-im-error">
              <span>{t('palette.im.failed')}</span>
              <button type="button" className="pal-retry" onClick={im.retry}>{t('palette.retry')}</button>
            </div>
          )}
          {im.page && !im.page.coverage.complete && (
            <div className="pal-partial" role="status" data-testid="pal-im-note">{t(im.page.coverage.state === 'error' ? 'im.search.indexError' : 'im.search.building')}</div>
          )}
          {imHere && (words === '' || imTooLong || !im.available) ? (
            <div className="pal-empty" data-testid="pal-im-hint">
              {!im.available ? t('palette.im.older') : imTooLong ? t('im.search.tooLong').replace('{n}', String(SEARCH_MAX_QUERY)) : t('palette.im.hint')}
            </div>
          ) : groups.length === 0 && !busy ? (
            im.state === 'failed' ? null : (
              <div className="pal-empty">
                {imHere && imFiltered ? t('palette.im.emptyFiltered') : <>{t('palette.noResults')} "{query}"</>}
                {imHere && imFiltered && <button type="button" className="pal-retry" data-testid="pal-im-clear" onClick={() => setImFilters(NO_FILTERS)}>{t('palette.im.clear')}</button>}
              </div>
            )
          ) : (
            groups.map(group => (
              <div key={group.key}>
                <div className="pal-section-head">{group.label}</div>
                {group.rows.map(row => {
                  flatIndex += 1;
                  const rowIndex = flatIndex;
                  const active = rowIndex === idx;
                  if (row.kind === 'result') {
                    const { result } = row;
                    return (
                      <button
                        type="button"
                        className={`pal-row${active ? ' active' : ''}${remoteStale ? ' stale' : ''}`}
                        data-idx={rowIndex}
                        key={row.id}
                        onPointerDown={event => { event.preventDefault(); pick(row); }}
                        onMouseEnter={() => choose(rowIndex)}
                      >
                        <span className="pal-row-main">
                          <span className="pal-row-label">{result.title}</span>
                          {result.snippet && <Snippet text={result.snippet} ranges={result.ranges} />}
                        </span>
                        {result.subtitle && <span className="pal-row-sub">{result.subtitle}</span>}
                        {result.archived && <span className="pal-row-tag">{t('palette.archived')}</span>}
                        <span className="pal-row-tag">{t(`palette.group.${result.kind}`)}</span>
                      </button>
                    );
                  }
                  if (row.kind === 'im') {
                    const { hit } = row;
                    const place = placeOf(hit);
                    return (
                      <button
                        type="button"
                        className={`pal-row pal-row-im${active ? ' active' : ''}${imStale ? ' stale' : ''}`}
                        data-idx={rowIndex}
                        data-testid={`pal-im-${hit.entryId}`}
                        key={row.id}
                        onPointerDown={event => { event.preventDefault(); pick(row); }}
                        onMouseEnter={() => choose(rowIndex)}
                      >
                        <span className="pal-row-icon" aria-hidden>{place.icon}</span>
                        <span className="pal-row-main">
                          <span className="pal-im-head">
                            <span className="pal-row-label">{place.title}</span>
                            <span className="pal-im-sender">{nameOf(hit.senderId, hit.sender)}</span>
                            {hit.rootId && <span className="pal-im-thread"><MessagesSquare aria-hidden />{t('im.search.inThread')}</span>}
                          </span>
                          <span className="pal-snippet"><Said hit={hit} terms={terms} /></span>
                        </span>
                        <time className="pal-im-time" dateTime={hit.timestamp}>{searchTime(hit.timestamp)}</time>
                      </button>
                    );
                  }
                  if (row.kind === 'im-more') {
                    const total = im.page?.total;
                    return (
                      <button
                        type="button"
                        className={`pal-row pal-row-more${active ? ' active' : ''}${imStale ? ' stale' : ''}`}
                        data-idx={rowIndex}
                        data-testid="pal-im-all"
                        key={row.id}
                        onPointerDown={event => { event.preventDefault(); pick(row); }}
                        onMouseEnter={() => choose(rowIndex)}
                      >
                        <span className="pal-row-label">
                          {t(total?.complete ? 'palette.im.all' : 'palette.im.allMany').replace('{n}', (total?.count ?? 0).toLocaleString('en-US'))}
                        </span>
                      </button>
                    );
                  }
                  if (row.kind === 'conversation') {
                    return (
                      <button
                        type="button"
                        className={`pal-row${active ? ' active' : ''}`}
                        data-idx={rowIndex}
                        key={row.id}
                        onPointerDown={event => { event.preventDefault(); pick(row); }}
                        onMouseEnter={() => choose(rowIndex)}
                      >
                        <span className="pal-row-icon" aria-hidden>{row.conversation.icon}</span>
                        <span className="pal-row-label">{row.conversation.title}</span>
                      </button>
                    );
                  }
                  if (row.kind === 'setting') {
                    return (
                      <button
                        type="button"
                        className={`pal-row${active ? ' active' : ''}`}
                        data-idx={rowIndex}
                        key={row.id}
                        onPointerDown={event => { event.preventDefault(); pick(row); }}
                        onMouseEnter={() => choose(rowIndex)}
                      >
                        <span className="pal-row-label">{t(row.entry.titleKey)}</span>
                        <span className="pal-row-tag cmd">{t('palette.group.setting')}</span>
                      </button>
                    );
                  }
                  if (row.kind === 'command') {
                    return (
                      <button
                        type="button"
                        className={`pal-row${active ? ' active' : ''}`}
                        data-idx={rowIndex}
                        key={row.id}
                        onPointerDown={event => { event.preventDefault(); pick(row); }}
                        onMouseEnter={() => choose(rowIndex)}
                      >
                        <span className="pal-row-label">{t(row.entry.titleKey)}</span>
                        <span className="pal-row-tag cmd">{t('palette.group.command')}</span>
                      </button>
                    );
                  }
                  return (
                    <button
                      type="button"
                      className={`pal-row${active ? ' active' : ''}`}
                      data-idx={rowIndex}
                      key={row.id}
                      onPointerDown={event => { event.preventDefault(); pick(row); }}
                      onMouseEnter={() => choose(rowIndex)}
                    >
                      <span className="pal-row-label">{row.session.name?.trim() || t('coding.session.untitled')}</span>
                      <span className="pal-row-sub">
                        {workspaces.find(workspace => workspace.id === row.session.workspace_id)?.name ?? ''}
                      </span>
                      <span className="pal-row-tag">{t('palette.tag.session')}</span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
          {imHere && !imStale && im.page?.nextCursor && (
            <button type="button" className="pal-more" data-testid="pal-im-load-more" disabled={im.more === 'loading'} onClick={im.loadMore}>
              {t(im.more === 'loading' ? 'inbox.loading' : im.more === 'failed' ? 'im.search.moreFailed' : 'palette.loadMore')}
            </button>
          )}
          {!remoteStale && remote.page?.next_cursor && (
            <button
              type="button"
              className="pal-more"
              data-testid="pal-load-more"
              disabled={remote.loadingMore}
              onClick={loadMoreResults}
            >
              {remote.loadingMore ? t('inbox.loading') : t('palette.loadMore')}
            </button>
          )}
        </div>

        <div className="pal-footer">
          <span><kbd className="kc">↑↓</kbd> {t('palette.navigate')}</span>
          <span><kbd className="kc">↵</kbd> {t('palette.select')}</span>
          <span><kbd className="kc">Esc</kbd> {t('palette.close')}</span>
        </div>
      </div>
    </div>
  );
}
