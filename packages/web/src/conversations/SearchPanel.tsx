/**
 * v0.8.4 WS-B2: Search in a conversation's right drawer.
 *
 * - Live: the Host's message search for each word typed (200 ms debounce);
 *   every matching word is highlighted in the results as you type.
 * - Filters: In (this conversation, or all of them: the Host searches one
 *   conversation at a time, so "All" asks each conversation in the
 *   directory and merges the answers, newest first), then quiet chips for
 *   the senders found (From) and, under All, the conversations found.
 * - A result opens where it lives: the timeline row, or the reply inside its
 *   thread, which then flashes for a moment (jump-flash.ts). A result in
 *   another conversation opens that conversation first.
 * - Keyboard: ↓ from the box into the results, ↑ / ↓ between them, Enter
 *   opens one; Esc closes the panel (panel-keys.ts).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Hash, MessagesSquare, Search, X } from 'lucide-react';
import { formatTime } from '@gian/chat-ui';
import { hostFetch } from '../api.js';
import { useT } from '../i18n/index.js';
import { AuthorAvatar, botLookFor, type BotLook } from './ConversationMessages.js';
import type { ConversationActor, ConversationDirectoryEntry } from './shared-types.js';
import { moveInList } from './panel-keys.js';
import './im-panels.css';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** One message the Host found (its search route's item). */
export type ConversationSearchResult = { entryId: string; senderId?: string; sender: string; timestamp: string; snippet: string; rootId: string | null };
/** A result and the conversation it is in. */
export interface SearchHit extends ConversationSearchResult { channelId: string }

/** At most this many conversations are asked under "All conversations". */
export const SEARCH_ALL_LIMIT = 30;

async function searchOne(entry: Pick<ConversationDirectoryEntry, 'channelId' | 'kind'>, q: string, signal: AbortSignal): Promise<SearchHit[]> {
  const base = entry.kind === 'group' ? `/api/pa/channels/${encodeURIComponent(entry.channelId)}` : `/api/im/conversations/${encodeURIComponent(entry.channelId)}`;
  const response = await hostFetch(`${base}/search?q=${encodeURIComponent(q)}`, { signal });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  const body = await response.json() as { items?: ConversationSearchResult[] };
  return (body.items ?? []).map(item => ({ ...item, channelId: entry.channelId }));
}

/** The words of a query, longest first (a longer word wins where two overlap). */
export function queryTerms(query: string): string[] {
  const words = query.trim().split(/\s+/).filter(Boolean).map(word => word.toLocaleLowerCase());
  return [...new Set(words)].sort((a, b) => b.length - a.length);
}

/** `text` with every query word wrapped in a highlight mark. */
export function highlight(text: string, terms: readonly string[]): ReactNode[] {
  if (terms.length === 0 || !text) return [text];
  const escaped = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(${escaped.join('|')})`, 'giu');
  return text.split(pattern).map((part, index) => (index % 2 === 1
    ? <mark key={index} className="cv-hit" data-testid="search-hit">{part}</mark>
    : part));
}

const senderKey = (hit: SearchHit) => hit.senderId ?? `name:${hit.sender}`;
const timeOf = (timestamp: string) => {
  const at = Date.parse(timestamp);
  return Number.isFinite(at) ? formatTime(at) : timestamp;
};

export function SearchPanel({ channelId, entry, directory, bots, onOpen }: {
  channelId: string;
  entry: ConversationDirectoryEntry | null;
  /** Every conversation the owner has (for "All conversations"). */
  directory: readonly ConversationDirectoryEntry[];
  bots: ReadonlyMap<string, BotLook>;
  onOpen: (hit: SearchHit) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'here' | 'all'>('here');
  const [from, setFrom] = useState<string | null>(null);
  const [inChannel, setInChannel] = useState<string | null>(null);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const kind = entry?.kind ?? 'dm';
  const others = useMemo(() => directory.slice(0, SEARCH_ALL_LIMIT), [directory]);
  const targetKey = scope === 'all' ? others.map(item => `${item.kind}:${item.channelId}`).join(',') : `${kind}:${channelId}`;

  useEffect(() => {
    const q = query.trim();
    if (!q) { setHits([]); setState('idle'); return; }
    const controller = new AbortController();
    const targets = scope === 'all' ? others : [{ channelId, kind }];
    const timer = window.setTimeout(() => {
      setState('loading');
      void Promise.allSettled(targets.map(target => searchOne(target, q, controller.signal))).then(results => {
        if (controller.signal.aborted) return;
        const found = results.flatMap(result => (result.status === 'fulfilled' ? result.value : []));
        if (found.length === 0 && results.length > 0 && results.every(result => result.status === 'rejected')) { setState('failed'); return; }
        found.sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
        setHits(found);
        setState('idle');
      });
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, scope, targetKey]);
  // A filter that no longer matches anything found lets go.
  useEffect(() => { if (from && !hits.some(hit => senderKey(hit) === from)) setFrom(null); }, [hits, from]);
  useEffect(() => { if (inChannel && !hits.some(hit => hit.channelId === inChannel)) setInChannel(null); }, [hits, inChannel]);
  useEffect(() => { setInChannel(null); }, [scope]);

  const terms = useMemo(() => queryTerms(query), [query]);
  const entries = useMemo(() => new Map(directory.map(item => [item.channelId, item])), [directory]);
  const senders = useMemo(() => {
    const seen = new Map<string, { key: string; name: string; count: number; sample: SearchHit }>();
    for (const hit of hits) {
      const key = senderKey(hit);
      const row = seen.get(key);
      if (row) row.count += 1; else seen.set(key, { key, name: hit.sender, count: 1, sample: hit });
    }
    return [...seen.values()];
  }, [hits]);
  const channels = useMemo(() => {
    const seen = new Map<string, number>();
    for (const hit of hits) seen.set(hit.channelId, (seen.get(hit.channelId) ?? 0) + 1);
    return [...seen.entries()].map(([id, count]) => ({ id, count }));
  }, [hits]);
  const shown = hits.filter(hit => (!from || senderKey(hit) === from) && (!inChannel || hit.channelId === inChannel));
  const authorOf = (hit: SearchHit): ConversationActor | null => {
    const where = entries.get(hit.channelId) ?? (hit.channelId === channelId ? entry : null);
    const member = where?.members.find(candidate => candidate.id === hit.senderId);
    const bot = hit.senderId ? botLookFor(bots, hit.senderId) : undefined;
    if (!member && !bot) return null;
    return { ...(member ?? {}), kind: member?.kind ?? 'bot', id: hit.senderId!, name: bot?.name ?? member?.name ?? hit.sender };
  };
  const placeOf = (id: string) => {
    const where = entries.get(id);
    return where?.kind === 'group' ? `#${where.title}` : where?.title ?? id;
  };
  const q = query.trim();

  return (
    <div className="cv-sp" onKeyDown={event => { moveInList(event, listRef.current, searchRef.current); }}>
      <label className="cv-panel-search">
        <Search aria-hidden />
        <input ref={searchRef} type="search" autoFocus value={query} aria-label={t('im.search.label')} placeholder={t('im.search.placeholder')}
               data-testid="conversation-search-input" onChange={event => setQuery(event.target.value)} />
        {query && (
          <button type="button" className="cv-panel-clear" aria-label={t('common.clear')} title={t('common.clear')}
                  onClick={() => { setQuery(''); searchRef.current?.focus(); }}><X aria-hidden /></button>
        )}
      </label>
      <div className="cv-sp-filters">
        <div className="cv-sp-seg" role="group" aria-label={t('im.search.in')}>
          <button type="button" aria-pressed={scope === 'here'} data-testid="search-scope-here" onClick={() => setScope('here')}>{t('im.search.here')}</button>
          <button type="button" aria-pressed={scope === 'all'} data-testid="search-scope-all" onClick={() => setScope('all')}>{t('im.search.all')}</button>
        </div>
        {/* "All" fans out over at most SEARCH_ALL_LIMIT conversations: say so. */}
        {scope === 'all' && (
          <p className="cv-sp-note" data-testid="search-all-note">
            {directory.length > SEARCH_ALL_LIMIT ? fill(t('im.search.allLimit'), { n: SEARCH_ALL_LIMIT }) : t('im.search.allEvery')}
          </p>
        )}
        {senders.length > 1 && (
          <div className="cv-sp-chips" role="group" aria-label={t('im.search.from')} data-testid="search-from">
            <span className="cv-panel-label">{t('im.search.from')}</span>
            <button type="button" className="cv-chip" aria-pressed={from === null} data-testid="search-from-any" onClick={() => setFrom(null)}>{t('im.search.anyone')}</button>
            {senders.map(sender => {
              const author = authorOf(sender.sample);
              return (
                <button key={sender.key} type="button" className="cv-chip" aria-pressed={from === sender.key} data-testid={`search-from-${sender.sample.senderId ?? sender.name}`}
                        onClick={() => setFrom(current => (current === sender.key ? null : sender.key))}>
                  {author && <AuthorAvatar author={author} bots={bots} size={14} />}
                  {sender.name}<span className="cv-chip-n">{sender.count}</span>
                </button>
              );
            })}
          </div>
        )}
        {scope === 'all' && channels.length > 1 && (
          <div className="cv-sp-chips" role="group" aria-label={t('im.search.channels')} data-testid="search-in">
            <span className="cv-panel-label">{t('im.search.in')}</span>
            {channels.map(channel => (
              <button key={channel.id} type="button" className="cv-chip" aria-pressed={inChannel === channel.id} data-testid={`search-in-${channel.id}`}
                      onClick={() => setInChannel(current => (current === channel.id ? null : channel.id))}>
                {placeOf(channel.id)}<span className="cv-chip-n">{channel.count}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="cv-sp-status" role="status" aria-live="polite" data-testid="search-status">
        {state === 'loading' ? t('im.sidebars.search.loading')
          : state === 'failed' ? ''
          : q ? (shown.length === 0 ? t('im.sidebars.search.empty') : fill(t(shown.length === 1 ? 'im.search.count.one' : 'im.search.count.many'), { n: shown.length }))
          : t('im.search.hint')}
      </p>
      {state === 'failed' && <p role="alert" className="cv-panel-error">{t('im.sidebars.search.failed')}</p>}
      <div className="cv-sp-results" ref={listRef} data-testid="search-results">
        {shown.map(hit => {
          const author = authorOf(hit);
          // A DM named after the sender says nothing new ("Inbox" from Inbox): no label.
          const place = entries.get(hit.channelId);
          const sameAsSender = place?.kind !== 'group' && (place?.title ?? '').trim().toLocaleLowerCase() === hit.sender.trim().toLocaleLowerCase();
          const elsewhere = hit.channelId !== channelId && !sameAsSender;
          return (
            <button key={`${hit.channelId}:${hit.entryId}`} type="button" className="cv-sp-result" data-nav-item data-testid={`search-result-${hit.entryId}`}
                    aria-label={fill(t('im.search.open'), { sender: hit.sender })} onClick={() => onOpen(hit)}>
              <span className="cv-sp-face">{author ? <AuthorAvatar author={author} bots={bots} size={24} /> : <span className="cv-sp-noface" aria-hidden>{hit.sender.slice(0, 1)}</span>}</span>
              <span className="cv-sp-main">
                <span className="cv-sp-head">
                  <b>{hit.sender}</b>
                  {elsewhere && (
                    <span className="cv-sp-where" data-testid={`search-where-${hit.entryId}`}>
                      {place?.kind === 'group' ? <><Hash aria-hidden />{place.title}</> : placeOf(hit.channelId)}
                    </span>
                  )}
                  {hit.rootId && <span className="cv-sp-where" data-testid={`search-thread-${hit.entryId}`}><MessagesSquare aria-hidden />{t('im.search.inThread')}</span>}
                  <time>{timeOf(hit.timestamp)}</time>
                </span>
                <span className="cv-sp-snippet">{highlight(hit.snippet, terms)}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
