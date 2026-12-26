/**
 * Search in a conversation's right drawer (v0.8.4). It is always about this one
 * conversation, replies in its threads included; the messages of all
 * conversations are in Cmd+K, and "Search everywhere for …" under the results
 * goes there with the same words.
 *
 * - Five tabs: All (what was written and the names of files), Messages, Files,
 *   Links and Images. Without words the last three show what was shared, newest
 *   first, by month (HistoryRows.tsx). The words and the sender stay when the
 *   tab changes; each tab keeps its place in the list.
 * - The numbers on the tabs are the Host's, for the whole conversation. They
 *   count messages, and the line under the tabs says so.
 * - A result opens in the conversation: the timeline row, or the reply inside
 *   its thread, which then flashes for a moment (jump-flash.ts). Floating over a
 *   narrow conversation, the panel makes way for the row it opens. Opened again
 *   after that, it carries on with the same search.
 * - Where the Host has no tabs for the conversation, All and Messages are its
 *   older search (use-history.ts) and the others say why they are empty.
 * - Keyboard: ↓ from the box into the results, ↑ / ↓ between them, ← / → between
 *   the tabs and in the images, Enter opens one; Esc closes the panel
 *   (panel-keys.ts).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ChevronDown, Download, FileText, Image as ImageIcon, Link2, MessageSquareText, Search, X, type LucideIcon } from 'lucide-react';
import { useAnchoredMenu } from '../components/ContextMenu.js';
import { ImageLightbox } from '../components/ImageLightbox.js';
import { usePanelSideMode } from '../components/PanelSideDrawer.js';
import { comboDisplayParts, useKeymap } from '../shortcut-prefs.js';
import { useT } from '../i18n/index.js';
import type { BotLook } from './ConversationMessages.js';
import type { ConversationDirectoryEntry } from './shared-types.js';
import { moveInList } from './panel-keys.js';
import { HISTORY_TABS, isOwnerId, OLDER_SEARCH_LIMIT, readKeptSearch, readSenders, sameMember, SEARCH_MAX_QUERY, takeKeptSearch, type HistoryItem, type HistorySender, type HistoryTab } from './history-client.js';
import { useHistory } from './use-history.js';
import { searchTerms } from './search-words.js';
import { Face, FileRows, fill, ImageGrid, LinkRows, MessageRows, moveInGrid, searchTime, sharedFiles, sharedLinks, useFileActions, useSenderName, type People } from './HistoryRows.js';
import './im-panels.css';

/** The next page is read this close to the end of the list, in pixels or rows. */
const MORE_WITHIN = { px: 320, rows: 5 };
const TAB_ICON: Record<HistoryTab, LucideIcon> = { all: Search, messages: MessageSquareText, files: FileText, links: Link2, images: ImageIcon };
/** Without words these two have nothing to show. */
const needsWords = (tab: HistoryTab) => tab === 'all' || tab === 'messages';
const many = (n: number) => n.toLocaleString('en-US');

export function SearchPanel({ channelId, entry, bots, onOpen, onEverywhere }: {
  channelId: string;
  entry: ConversationDirectoryEntry | null;
  bots: ReadonlyMap<string, BotLook>;
  /** `covered`: the panel floats over the conversation it opens the message in. */
  onOpen: (item: HistoryItem, covered: boolean) => void;
  /** Looks for the words in every conversation (Cmd+K). */
  onEverywhere?: ((words: string) => void) | undefined;
}) {
  const t = useT();
  const nameOf = useSenderName();
  const paletteKeys = useKeymap()['app.quickSwitcher'];
  const kept = useState(() => readKeptSearch(channelId))[0];
  const [query, setQuery] = useState(kept?.query ?? '');
  const [tab, setTab] = useState<HistoryTab>(kept?.tab ?? 'all');
  const [from, setFrom] = useState<HistorySender | null>(kept?.from ?? null);
  // Left with the conversation, it is here again on the way back; closed, only
  // after one of its results was opened (ConversationView.tsx).
  const latest = useRef({ query, tab, from, opened: false });
  if (latest.current.query !== query || latest.current.tab !== tab || latest.current.from !== from) latest.current = { query, tab, from, opened: false };
  useEffect(() => {
    const keep = takeKeptSearch(channelId);
    return () => { keep(latest.current.query.trim() || latest.current.tab !== 'all' ? latest.current : null); };
  }, [channelId]);

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const q = query.trim();
  const long = [...q].length > SEARCH_MAX_QUERY;
  const history = useHistory(channelId, entry?.kind ?? 'dm', tab, query, from?.id ?? null);
  const { state, items, counts, more, hasMore, loadMore } = history;
  // The words the results on screen answer, not the ones just typed.
  const terms = useMemo(() => searchTerms(history.words), [history.words]);
  const people = useMemo<People>(() => ({ entry, bots }), [entry, bots]);
  const covered = usePanelSideMode() === 'overlay';
  // The words again from a search that is carried on, ready to be typed over.
  useEffect(() => { if (kept) searchRef.current?.select(); }, [kept]);

  const open = useRef({ onOpen, covered });
  open.current = { onOpen, covered };
  const show = useCallback((item: HistoryItem) => {
    latest.current.opened = true;
    open.current.onOpen(item, open.current.covered);
  }, []);

  // ── who ──
  const [members, setMembers] = useState<readonly HistorySender[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void readSenders(channelId, controller.signal).then(found => { if (!controller.signal.aborted) setMembers(found); }, () => undefined);
    return () => controller.abort();
  }, [channelId]);
  // Somebody who left has still written here.
  const wrote = useRef(new Map<string, HistorySender>()).current;
  for (const item of items) if (item.senderId && !wrote.has(item.senderId)) wrote.set(item.senderId, { id: item.senderId, name: item.sender });
  const menuUnder = useAnchoredMenu();
  const chooseSender = (anchor: Element, first: boolean) => {
    const known = [...members, ...[...wrote.values(), ...(from ? [from] : [])].filter(sender => !members.some(member => sameMember(member.id, sender.id)))]
      .filter((sender, index, all) => all.findIndex(other => sameMember(other.id, sender.id)) === index)
      .sort((a, b) => Number(isOwnerId(b.id)) - Number(isOwnerId(a.id)) || a.name.localeCompare(b.name));
    menuUnder(anchor, [
      { id: 'from-anyone', label: t('im.search.anyone'), checked: from === null, onSelect: () => setFrom(null) },
      { kind: 'separator', id: 'from-line' },
      ...known.map(sender => ({ id: `from-${sender.id}`, label: nameOf(sender.id, sender.name), checked: from !== null && sameMember(from.id, sender.id),
        picture: <Face people={people} id={sender.id} name={sender.name} size={16} />, onSelect: () => setFrom(sender) })),
    ], { label: t('im.search.from'), first });
  };

  // ── the list: more of it near its end, and its place while another tab shows ──
  const canLoad = hasMore && more === 'idle' && state === 'idle';
  const nearEnd = (list: HTMLElement) => list.scrollHeight - list.scrollTop - list.clientHeight < MORE_WITHIN.px;
  const asked = `${from?.id ?? ''}\n${q}`;
  const places = useRef({ asked, at: new Map<HistoryTab, number>() });
  if (places.current.asked !== asked) places.current = { asked, at: new Map() };
  const shownTab = useRef(tab);
  const choose = (next: HistoryTab) => {
    if (next === tab) return;
    places.current.at.set(tab, listRef.current?.scrollTop ?? 0);
    setTab(next);
  };
  useLayoutEffect(() => {
    if (shownTab.current === tab) return;
    shownTab.current = tab;
    if (listRef.current) listRef.current.scrollTop = places.current.at.get(tab) ?? 0;
  }, [tab]);
  // Other words or another sender: the list begins at its top again.
  useLayoutEffect(() => { if (listRef.current) listRef.current.scrollTop = 0; }, [history.words, from]);
  // After the place is back, or it would look at another tab's.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (canLoad && list && list.clientHeight > 0 && nearEnd(list)) loadMore();
  }, [canLoad, items, loadMore]);

  // ── the images, and the one that is open large ──
  const images = useMemo(() => (tab === 'images' ? sharedFiles(items, 'image') : []), [tab, items]);
  const [viewing, setViewing] = useState<string | null>(null);
  const at = viewing === null ? -1 : images.findIndex(image => image.key === viewing);
  const viewed = images[at];
  useEffect(() => { if (viewing !== null && at < 0) setViewing(null); }, [viewing, at]);
  const openImage = useCallback((index: number) => setViewing(images[index]?.key ?? null), [images]);
  const nearImageEnd = useCallback((index: number) => { if (canLoad && index >= images.length - MORE_WITHIN.rows) loadMore(); }, [canLoad, images.length, loadMore]);
  useEffect(() => { if (at >= 0) nearImageEnd(at); }, [at, nearImageEnd]);
  const actions = useFileActions();
  const lastViewed = useRef(-1);
  if (at >= 0) lastViewed.current = at;

  // ── what it says ──
  const count = counts ? counts.of[tab] : null;
  const shared = tab === 'files' ? sharedFiles(items, 'file').length : tab === 'images' ? images.length : tab === 'links' ? sharedLinks(items).length : 0;
  const idle = state === 'idle';
  const tooLong = long && !needsWords(tab);
  const nothing = !tooLong && needsWords(tab) && !q ? t(`im.history.hint.${tab}`)
    : tooLong ? fill(t('im.search.tooLong'), { n: SEARCH_MAX_QUERY })
    : !idle || items.length > 0 ? null
    : !history.tabs && !needsWords(tab) ? t('im.history.noTabs')
    : from ? fill(t(q ? 'im.history.emptyFrom' : `im.history.none.from.${tab}`), { name: nameOf(from.id, from.name) })
    : t(q ? `im.history.empty.${tab}` : `im.history.none.${tab}`);
  const total = (one: string, more_: string, n: number) => (n === 1 ? t(one) : fill(t(more_), { n: many(n) }));
  // The number on the tab counts messages: with two pictures in one of them both are said.
  const inMessages = (what: string) => (count === null || count === shared ? what : fill(t(count === 1 ? 'im.history.inOne' : 'im.history.inMany'), { what, n: many(count) }));
  const status = nothing ?? (state === 'loading' ? t(q ? 'im.sidebars.search.loading' : 'im.history.loading')
    : state === 'failed' ? ''
    : needsWords(tab) ? (count === null ? total('im.search.count.one', 'im.search.count.many', items.length) : total('im.search.count.one', 'im.search.count.many', count))
    : hasMore ? (count === null ? '' : fill(t(`im.history.messagesWith.${tab}`), { n: many(count) }))
    : inMessages(total(`im.history.count.${tab}.one`, `im.history.count.${tab}.many`, shared)));
  const numberOf = (id: HistoryTab) => (!counts || long || (needsWords(id) && !(counts.words && q)) ? null : counts.of[id]);

  const onTabKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    const now = HISTORY_TABS.indexOf(tab);
    const next = event.key === 'ArrowRight' ? (now + 1) % HISTORY_TABS.length : event.key === 'ArrowLeft' ? (now + HISTORY_TABS.length - 1) % HISTORY_TABS.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? HISTORY_TABS.length - 1 : -1;
    if (next < 0 || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    choose(HISTORY_TABS[next]!);
    const button = event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next];
    button?.focus();
    button?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  };
  const Icon = TAB_ICON[tab];

  return (
    <div className="cv-sp">
      <div className="cv-sp-body" onKeyDown={event => { if (!event.defaultPrevented && !moveInGrid(event, listRef.current, searchRef.current)) moveInList(event, listRef.current, searchRef.current); }}>
        <label className="cv-panel-search">
          <Search aria-hidden />
          <input ref={searchRef} type="search" autoFocus value={query} aria-label={t('im.history.label')} placeholder={t('im.history.placeholder')}
                 data-testid="conversation-search-input" onChange={event => setQuery(event.target.value)} />
          {query && (
            <button type="button" className="cv-panel-clear" aria-label={t('common.clear')} title={t('common.clear')}
                    onClick={() => { setQuery(''); searchRef.current?.focus(); }}><X aria-hidden /></button>
          )}
        </label>
        <div className="cv-sp-tabs" role="tablist" aria-label={t('im.history.tabs')} onKeyDown={onTabKey}>
          {HISTORY_TABS.map(id => {
            const n = numberOf(id);
            const label = t(`im.history.tab.${id}`);
            const says = n === null ? undefined : fill(t(n === 1 ? 'im.history.tabCount.one' : 'im.history.tabCount.many'), { tab: label, n: many(n) });
            return (
              <button key={id} type="button" role="tab" className="cv-sp-tab" aria-selected={id === tab} aria-controls="cv-sp-results" tabIndex={id === tab ? 0 : -1}
                      aria-label={says} title={says} data-testid={`search-tab-${id}`} onClick={() => choose(id)}>
                {label}{n !== null && <span className="cv-sp-n">{n > 999 ? '999+' : n}</span>}
              </button>
            );
          })}
        </div>
        <div className="cv-sp-bar">
          {/* What fills the empty list is read out from here. */}
          <p className={nothing === null ? 'cv-sp-status' : 'visually-hidden'} role="status" aria-live="polite" title={nothing === null ? status : undefined} data-testid="search-status">{status}</p>
          <button type="button" className="cv-sp-from" aria-haspopup="menu" data-testid="search-from" data-chosen={from !== null || undefined}
                  onClick={event => chooseSender(event.currentTarget, event.detail === 0)}>
            <span>{t('im.search.from')}: <b>{from ? nameOf(from.id, from.name) : t('im.search.anyone')}</b></span><ChevronDown aria-hidden />
          </button>
        </div>
        {history.newestOnly && q && idle && items.length > 0 && (
          <p className="cv-sp-note" role="status" data-testid="search-newest-note">{fill(t('im.search.newestOnly'), { n: OLDER_SEARCH_LIMIT })}</p>
        )}
        {state === 'failed' && (
          <p role="alert" className="cv-panel-error">
            {t(q ? 'im.search.failed' : 'im.history.failed')}
            <button type="button" className="cv-sp-link" data-testid="search-retry" onClick={history.retry}>{t('im.search.tryAgain')}</button>
          </p>
        )}
        <div className="cv-sp-results" id="cv-sp-results" ref={listRef} data-testid="search-results" data-tab={tab} role="tabpanel" tabIndex={-1} aria-label={t(`im.history.tab.${tab}`)}
             aria-busy={state === 'loading'}
             onFocus={event => {
               if (!canLoad || tab === 'images') return;
               const rows = event.currentTarget.querySelectorAll('[data-nav-item]');
               if ([...rows].indexOf(event.target) >= rows.length - MORE_WITHIN.rows) loadMore();
             }}
             onScroll={event => { if (canLoad && nearEnd(event.currentTarget)) loadMore(); }}>
          {nothing !== null && (
            <div className="cv-sp-nothing" data-testid="search-nothing">
              <Icon aria-hidden /><p aria-hidden>{nothing}</p>
              {idle && from && !tooLong && (
                <button type="button" className="cv-sp-link" data-testid="search-clear-filters" onClick={() => setFrom(null)}>{t('im.history.showAnyone')}</button>
              )}
            </div>
          )}
          {nothing === null && (needsWords(tab) ? <MessageRows items={items} terms={terms} people={people} onShow={show} />
            : tab === 'files' ? <FileRows items={items} terms={terms} onShow={show} />
            : tab === 'links' ? <LinkRows items={items} terms={terms} onShow={show} more={hasMore} />
            : <ImageGrid rows={images} onShow={show} onOpen={openImage} onFocus={nearImageEnd} />)}
          {items.length > 0 && more !== 'idle' && (
            <p className="cv-sp-more" role="status" data-testid="search-more">
              {t(more === 'loading' ? 'im.search.loadingMore' : 'im.search.moreFailed')}
              {more === 'failed' && <button type="button" className="cv-sp-link" data-nav-item data-testid="search-more-retry" onClick={loadMore}>{t('im.search.tryAgain')}</button>}
            </p>
          )}
        </div>
        {q && !long && onEverywhere && (
          <button type="button" className="cv-sp-everywhere" data-testid="search-everywhere" title={fill(t('im.history.everywhere'), { words: q })} onClick={() => onEverywhere(q)}>
            <Search aria-hidden /><span>{fill(t('im.history.everywhere'), { words: q })}</span>{paletteKeys && <kbd>{comboDisplayParts(paletteKeys).join('')}</kbd>}
          </button>
        )}
      </div>
      {viewed && (
        <ImageLightbox image={{ src: viewed.file.url, alt: viewed.file.name || t('im.history.unnamed') }} onClose={() => setViewing(null)}
          returnTo={() => listRef.current?.querySelectorAll<HTMLElement>('.cv-sh-image')[lastViewed.current] ?? null}
          gallery={{
            ...(at > 0 && { onPrevious: () => openImage(at - 1) }),
            ...(at < images.length - 1 && { onNext: () => openImage(at + 1) }),
            caption: (
              <>
                <span className="img-lightbox-what"><b>{viewed.file.name || t('im.history.unnamed')}</b>
                  <span>{fill(t('im.history.place'), { sender: nameOf(viewed.item.senderId, viewed.item.sender), time: searchTime(viewed.item.timestamp) })}</span></span>
                <span role="status">{hasMore ? many(at + 1) : fill(t('im.history.position'), { n: many(at + 1), of: many(images.length) })}</span>
                <button type="button" data-testid="lightbox-show" onClick={() => { setViewing(null); show(viewed.item); }}><MessageSquareText aria-hidden />{t('im.history.show')}</button>
                <button type="button" data-testid="lightbox-download" onClick={() => { void actions.save(viewed.file); }}><Download aria-hidden />{t('message.attachment.download')}</button>
              </>
            ),
          }} />
      )}
    </div>
  );
}
