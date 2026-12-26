/**
 * What the Search panel lists of one conversation: messages, files, links and
 * images, newest first, by month where a tab shows what was shared.
 *
 * - A message says who, when and in a thread, with its words marked; a file
 *   shared without a word shows the file.
 * - A file opens in Preview (a single click is a passing tab, a double click or
 *   a click with Cmd stays). One that is gone says so once that is known.
 * - A link opens as links in messages do. The same address several times is one
 *   row that says how often.
 * - Images keep their proportions in cells of one size, so nothing jumps; the
 *   arrow keys go in all four directions.
 * - Every file, link and image has a menu with "Show in conversation":
 *   right-click, Shift+F10, or the row's "…".
 */
import { Fragment, memo, useCallback, useId, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Copy, Download, ExternalLink, FileX2, Image as ImageIcon, ImageOff, Link2, MessageSquareText, MessagesSquare, MoreHorizontal } from 'lucide-react';
import { formatTime, useLinkBehavior } from '@gian/chat-ui';
import { fmtBytes } from '../attachments.js';
import { useAnchoredMenu, useRowMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { toast } from '../feedback.js';
import { TypeIcon } from '../im-composer/ImChips.js';
import { useT } from '../i18n/index.js';
import { usePreviewRoute } from '../panels8/preview-routing.js';
import { checkFile, downloadFile, useFileGone } from '../panels8/shared-file.js';
import { AuthorAvatar, botLookFor, type BotLook } from './ConversationMessages.js';
import { isOwnerId, sameMember, type HistoryFile, type HistoryItem } from './history-client.js';
import { findTerms, highlight, plainWords } from './search-words.js';
import type { ConversationActor, ConversationDirectoryEntry } from './shared-types.js';

export const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** "14:05" today, "Dec 3" this year, else "Dec 3, 2025". */
export function searchTime(timestamp: string, now = new Date()): string {
  const at = Date.parse(timestamp);
  if (!Number.isFinite(at)) return timestamp;
  const date = new Date(at);
  if (date.toDateString() === now.toDateString()) return formatTime(at);
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

export function When({ at }: { at: string }) {
  const time = Date.parse(at);
  return <time {...(Number.isFinite(time) ? { dateTime: at, title: new Date(time).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) } : {})}>{searchTime(at)}</time>;
}

/** "December 2026", the heading over what was shared then. */
export function monthOf(timestamp: string): string {
  const at = Date.parse(timestamp);
  return Number.isFinite(at) ? new Date(at).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : '';
}

function byMonth<T>(rows: readonly T[], at: (row: T) => string): Array<{ month: string; rows: T[] }> {
  const months: Array<{ month: string; rows: T[] }> = [];
  for (const row of rows) {
    const month = monthOf(at(row));
    if (months.at(-1)?.month === month) months.at(-1)!.rows.push(row);
    else months.push({ month, rows: [row] });
  }
  return months;
}

/** Who wrote it, as the conversation shows them. */
export interface People { entry: ConversationDirectoryEntry | null; bots: ReadonlyMap<string, BotLook> }

export function authorOf({ entry, bots }: People, senderId: string, name: string): ConversationActor | null {
  if (!senderId) return null;
  if (isOwnerId(senderId)) return { kind: 'owner', id: 'owner', name };
  const member = entry?.members.find(candidate => sameMember(candidate.id, senderId));
  const bot = botLookFor(bots, senderId);
  // Somebody who left still has a face, as their messages in the timeline do.
  return { ...(member ?? {}), kind: member?.kind ?? (bot || senderId.startsWith('bot_') ? 'bot' : 'human'), id: member?.id ?? senderId, name: bot?.name ?? member?.name ?? name };
}

export function Face({ people, id, name, size }: { people: People; id: string; name: string; size: number }) {
  const author = authorOf(people, id, name);
  return author ? <AuthorAvatar author={author} bots={people.bots} size={size} />
    : <span className="cv-sp-noface" style={{ width: size, height: size }} aria-hidden>{name.slice(0, 1)}</span>;
}

/** The owner is "You", as in the timeline. */
export const useSenderName = () => {
  const t = useT();
  return (id: string, name: string) => (isOwnerId(id) ? t('channel.you') : name);
};

interface RowsProps { items: readonly HistoryItem[]; terms: readonly string[]; people: People; onShow: (item: HistoryItem) => void }

// ── messages ──

/** Files named in a message's row before "+N". */
const NAMED = 3;

export function MessageRows({ items, terms, people, onShow }: RowsProps) {
  return <>{items.map(item => <MessageRow key={item.entryId} item={item} terms={terms} people={people} onShow={onShow} />)}</>;
}

/** Memo, as every row here: reading on doesn't draw the rows again that are there. */
const MessageRow = memo(function MessageRow({ item, terms, people, onShow }: Omit<RowsProps, 'items'> & { item: HistoryItem }) {
  const t = useT();
  const sender = useSenderName()(item.senderId, item.sender);
  const said = useId();
  return (
    <button type="button" className="cv-sp-result" data-nav-item data-testid={`search-result-${item.entryId}`}
            aria-label={fill(t(item.rootId ? 'im.history.openReply' : 'im.history.openMessage'), { sender, time: searchTime(item.timestamp) })}
            aria-describedby={said} onClick={() => onShow(item)}>
      <span className="cv-sp-face"><Face people={people} id={item.senderId} name={sender} size={24} /></span>
      <span className="cv-sp-main">
        <span className="cv-sp-head"><b>{sender}</b>{item.rootId && <InThread id={item.entryId} />}<When at={item.timestamp} /></span>
        <span className="cv-sp-said" id={said}>
          {item.snippet && <span className="cv-sp-snippet">{highlight(plainWords(item.snippet, terms), terms)}</span>}
          {item.files.length > 0 && (
            <span className="cv-sp-files">
              {item.files.slice(0, NAMED).map(file => (
                <span key={file.id} className="cv-sp-file"><TypeIcon name={file.kind === 'image' ? 'a.png' : file.name} /><span>{highlight(file.name || t('im.history.unnamed'), terms)}</span></span>
              ))}
              {item.files.length > NAMED && <span className="cv-sp-file">+{item.files.length - NAMED}</span>}
            </span>
          )}
        </span>
      </span>
    </button>
  );
});

function InThread({ id }: { id: string }) {
  const t = useT();
  return <span className="cv-sp-where" data-testid={`search-thread-${id}`}><MessagesSquare aria-hidden /><span>{t('im.search.inThread')}</span></span>;
}

// ── what was shared: a list or a grid by month ──

function Months<T>({ rows, at, className, children }: { rows: readonly T[]; at: (row: T) => string; className?: string; children: (row: T) => ReactNode }) {
  const months = useMemo(() => byMonth(rows, at), [rows, at]);
  return <>{months.map(({ month, rows: shared }, index) => (
    <section key={`${month}-${index}`} className="cv-sh-month" aria-label={month}>
      <h4>{month}</h4>
      <div className={className}>{shared.map(row => <Fragment key={(row as { key: string }).key}>{children(row)}</Fragment>)}</div>
    </section>
  ))}</>;
}

/** The "…" of a row, for its menu. */
function MoreButton({ label, entries }: { label: string; entries: () => ContextMenuEntry[] }) {
  const t = useT();
  const open = useAnchoredMenu();
  return (
    <button type="button" className="cv-sh-more" tabIndex={-1} aria-haspopup="menu" aria-label={fill(t('im.history.more'), { name: label })} title={t('im.acts.more')}
            onClick={event => open(event.currentTarget, entries(), { label })}><MoreHorizontal aria-hidden /></button>
  );
}

export interface SharedFile { key: string; file: HistoryFile; item: HistoryItem }

const rowsOf = new WeakMap<HistoryItem, SharedFile[]>();
/** The files (or images) of the messages, one by one, in the order shared; a message always gives the same rows. */
export function sharedFiles(items: readonly HistoryItem[], kind: HistoryFile['kind']): SharedFile[] {
  return items.flatMap(item => {
    let rows = rowsOf.get(item);
    if (!rows) rowsOf.set(item, rows = item.files.map(file => ({ key: `${item.entryId}:${file.id}`, file, item })));
    return rows.filter(row => row.file.kind === kind);
  });
}
const sharedAt = (row: { item: HistoryItem }) => row.item.timestamp;

/** What can be done with a shared file, besides opening it. */
export function useFileActions() {
  const t = useT();
  const route = usePreviewRoute();
  return useMemo(() => {
    const save = (file: HistoryFile) => downloadFile(file).then(result => {
      if (result !== 'started') toast({ kind: 'error', message: fill(t(result === 'gone' ? 'im.history.goneNamed' : 'im.history.downloadFailed'), { name: file.name || t('im.history.unnamed') }) });
    });
    const open = ({ key, file }: SharedFile, pin: boolean) => {
      if (route) route.openAttachment({ key, name: file.name || t('im.history.unnamed'), url: file.url, type: file.type }, { pin });
      else void save(file);
    };
    const entries = (row: SharedFile, onShow: (item: HistoryItem) => void): ContextMenuEntry[] => [
      { id: 'show', label: t('im.history.show'), icon: MessageSquareText, onSelect: () => onShow(row.item) },
      ...(route ? [{ id: 'new-tab', label: t('rowMenu.newTab'), icon: ExternalLink, onSelect: () => open(row, true) }] : []),
      { id: 'download', label: t('message.attachment.download'), icon: Download, onSelect: () => { void save(row.file); } },
    ];
    return { open, save, entries };
  }, [t, route]);
}

const FileRow = memo(function FileRow({ row, terms, onShow, actions }: { row: SharedFile; terms: readonly string[]; onShow: RowsProps['onShow']; actions: ReturnType<typeof useFileActions> }) {
  const t = useT();
  const nameOf = useSenderName();
  const menu = useRowMenu();
  const gone = useFileGone(row.file.url);
  const { file, item } = row;
  const name = file.name || t('im.history.unnamed');
  const sender = nameOf(item.senderId, item.sender);
  const entries = () => actions.entries(row, onShow);
  // Found by the words written with it: they say why it is here.
  const said = terms.length > 0 && item.snippet && findTerms(file.name, terms).length === 0;
  return (
    <div className="cv-sh-row" data-gone={gone || undefined}>
      <button type="button" className="cv-sh-open" data-nav-item data-testid={`history-file-${row.key}`} title={item.snippet || undefined}
              {...menu(name, entries())} onClick={event => actions.open(row, event.metaKey || event.ctrlKey)} onDoubleClick={() => actions.open(row, true)}>
        <span className="cv-sh-icon">{gone ? <FileX2 aria-hidden /> : <TypeIcon name={file.name} />}</span>
        <span className="cv-sp-main">
          <span className="cv-sh-name">{highlight(name, terms)}</span>
          {said && <span className="cv-sp-snippet cv-sh-said">{highlight(plainWords(item.snippet, terms), terms)}</span>}
          <span className="cv-sh-meta">
            {gone ? <span data-testid="file-gone">{t('im.history.gone')}</span> : file.size > 0 && <span>{fmtBytes(file.size)}</span>}
            <span className="cv-sh-who">{sender}</span>
            {item.rootId && <InThread id={row.key} />}
            <When at={item.timestamp} />
          </span>
        </span>
      </button>
      <MoreButton label={name} entries={entries} />
    </div>
  );
});

export const FileRows = memo(function FileRows({ items, terms, onShow }: Omit<RowsProps, 'people'>) {
  const rows = useMemo(() => sharedFiles(items, 'file'), [items]);
  const actions = useFileActions();
  return <Months rows={rows} at={sharedAt}>{row => <FileRow row={row} terms={terms} onShow={onShow} actions={actions} />}</Months>;
});

// ── links ──

/** The titles a message gives its links: [the plan](https://…). */
export function linkTitles(text: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const [, title, url] of text.matchAll(/\[([^\][]+)\]\(<?(https?:\/\/[^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+"[^"]*")?\)/gi)) {
    const plain = title!.replace(/[*_~`]+/g, '').trim();
    if (plain && plain !== url) titles.set(url!, plain);
  }
  return titles;
}

const address = (url: string) => url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
const domain = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };
/** One address, however its host is written. */
const sameLink = (url: string) => { try { return new URL(url).href; } catch { return url; } };

export interface SharedLink { key: string; url: string; title: string | null; item: HistoryItem; places: HistoryItem[] }

/** Each address once, at its newest place, with every message it is in. */
export function sharedLinks(items: readonly HistoryItem[]): SharedLink[] {
  const links = new Map<string, SharedLink>();
  for (const item of items) {
    const titles = item.links.length > 0 ? linkTitles(item.snippet) : null;
    for (const url of item.links) {
      const key = sameLink(url);
      const known = links.get(key);
      const title = titles!.get(url) ?? null;
      if (!known) links.set(key, { key, url, title, item, places: [item] });
      else {
        if (known.places.at(-1) !== item) known.places.push(item);
        known.title ??= title;
      }
    }
  }
  return [...links.values()];
}

/** Places offered in the menu of a link that is there several times. */
const PLACES = 8;

const LinkRow = memo(function LinkRow({ row, terms, onShow, more }: { row: SharedLink; terms: readonly string[]; onShow: RowsProps['onShow']; more: boolean }) {
  const t = useT();
  const nameOf = useSenderName();
  const menu = useRowMenu();
  const openWebUrl = useLinkBehavior()?.openWebUrl;
  const { item, url } = row;
  const label = row.title ?? address(url);
  const placeOf = (place: HistoryItem) => fill(t('im.history.place'), { sender: nameOf(place.senderId, place.sender), time: searchTime(place.timestamp) });
  const entries = (): ContextMenuEntry[] => [
    row.places.length === 1 ? { id: 'show', label: t('im.history.show'), icon: MessageSquareText, onSelect: () => onShow(item) }
      : { id: 'show', label: t('im.history.show'), icon: MessageSquareText, onSelect: () => undefined,
          submenu: row.places.slice(0, PLACES).map(place => ({ id: `place-${place.entryId}`, label: placeOf(place), onSelect: () => onShow(place) })) },
    { id: 'open', label: t('rowMenu.open'), icon: ExternalLink, onSelect: () => { if (openWebUrl) openWebUrl(url); else window.open(url, '_blank', 'noopener,noreferrer'); } },
    { id: 'copy', label: t('im.history.copyLink'), icon: Copy, onSelect: () => {
      void Promise.resolve(navigator.clipboard?.writeText(url)).then(
        () => toast({ kind: 'success', message: t('im.history.linkCopied') }),
        () => toast({ kind: 'error', message: t('im.history.copyFailed') }));
    } },
  ];
  const times = row.places.length;
  return (
    <div className="cv-sh-row">
      <a className="cv-sh-open" href={url} target="_blank" rel="noreferrer noopener" data-nav-item data-testid={`history-link-${row.key}`}
         title={item.snippet || undefined} {...menu(label, entries())}
         onClick={event => { if (openWebUrl) { event.preventDefault(); openWebUrl(url, event.metaKey); } }}>
        <span className="cv-sh-icon"><Link2 aria-hidden /></span>
        <span className="cv-sp-main">
          <span className="cv-sh-name" data-address={row.title === null || undefined}>{highlight(label, terms)}</span>
          <span className="cv-sh-meta">
            {row.title && <span className="cv-sh-who">{domain(url)}</span>}
            <span className="cv-sh-who">{nameOf(item.senderId, item.sender)}</span>
            {(times > 1) && <span data-testid="link-times">{fill(t(more ? 'im.history.timesSoFar' : 'im.history.times'), { n: times })}</span>}
            <When at={item.timestamp} />
          </span>
        </span>
      </a>
      <MoreButton label={label} entries={entries} />
    </div>
  );
}, (a, b) => a.terms === b.terms && a.onShow === b.onShow && a.row.url === b.row.url && a.row.title === b.row.title && a.row.item === b.row.item
  && a.row.places.length === b.row.places.length && (a.more === b.more || a.row.places.length === 1));

export const LinkRows = memo(function LinkRows({ items, terms, onShow, more }: Omit<RowsProps, 'people'> & { more: boolean }) {
  const rows = useMemo(() => sharedLinks(items), [items]);
  return <Months rows={rows} at={sharedAt}>{row => <LinkRow row={row} terms={terms} onShow={onShow} more={more} />}</Months>;
});

// ── images ──

interface Box { left: number; right: number; top: number; bottom: number }

/** Where an arrow key goes from tile `at`; -1: out of the top. */
export function gridStep(tiles: readonly Box[], at: number, key: string): number | null {
  const from = tiles[at];
  if (!from) return null;
  switch (key) {
    case 'ArrowLeft': return Math.max(0, at - 1);
    case 'ArrowRight': return Math.min(tiles.length - 1, at + 1);
    case 'Home': return 0;
    case 'End': return tiles.length - 1;
    case 'ArrowUp':
    case 'ArrowDown': break;
    default: return null;
  }
  const down = key === 'ArrowDown';
  const middle = (box: Box) => (box.left + box.right) / 2;
  let best = -1;
  let row: number | null = null;
  // The nearest row that way, and in it the tile right above or below.
  for (let index = down ? at + 1 : at - 1; index >= 0 && index < tiles.length; index += down ? 1 : -1) {
    const box = tiles[index]!;
    if (down ? box.top < from.bottom : box.bottom > from.top) continue;
    if (row === null) row = box.top;
    else if (Math.abs(box.top - row) > 1) break;
    if (best < 0 || Math.abs(middle(box) - middle(from)) < Math.abs(middle(tiles[best]!) - middle(from))) best = index;
  }
  return best >= 0 ? best : down ? at : -1;
}

/** The arrow keys in the grid; from its first row up into `search`. */
export function moveInGrid(event: ReactKeyboardEvent, list: HTMLElement | null, search: HTMLElement | null): boolean {
  if (!list || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false;
  const tiles = [...list.querySelectorAll<HTMLElement>('.cv-sh-image')];
  const at = tiles.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return false;
  const next = gridStep(tiles.map(tile => tile.getBoundingClientRect()), at, event.key);
  if (next === null) return false;
  event.preventDefault();
  const to = next < 0 ? search : tiles[next]!;
  to?.focus();
  to?.scrollIntoView?.({ block: 'nearest' });
  return true;
}

function ImageTile({ row, index, current, onFocus, onOpen, onShow, actions }: {
  row: SharedFile; index: number; current: boolean; onFocus: (index: number) => void; onOpen: (index: number) => void;
  onShow: RowsProps['onShow']; actions: ReturnType<typeof useFileActions>;
}) {
  const t = useT();
  const nameOf = useSenderName();
  const menu = useRowMenu();
  const gone = useFileGone(row.file.url);
  const [failed, setFailed] = useState(false);
  const name = row.file.name || t('im.history.unnamed');
  const label = fill(t('im.history.imageFrom'), { name, sender: nameOf(row.item.senderId, row.item.sender), time: searchTime(row.item.timestamp) });
  return (
    <button type="button" className="cv-sh-image" data-nav-item data-testid={`history-image-${row.key}`} tabIndex={current ? 0 : -1} title={gone ? `${name}. ${t('im.history.gone')}` : label}
            aria-label={gone ? `${label}. ${t('im.history.gone')}` : label} {...menu(name, actions.entries(row, onShow))} onFocus={() => onFocus(index)} onClick={() => onOpen(index)}>
      {gone || failed ? <span className="cv-sh-noimage">{gone ? <ImageOff aria-hidden /> : <ImageIcon aria-hidden />}<span>{gone ? t('im.history.goneShort') : name}</span></span>
        : <img src={row.file.url} alt="" loading="lazy" decoding="async" onError={() => { setFailed(true); void checkFile(row.file.url); }} />}
    </button>
  );
}
const Tile = memo(ImageTile);

export const ImageGrid = memo(function ImageGrid({ rows, onShow, onOpen, onFocus }: {
  rows: readonly SharedFile[]; onShow: RowsProps['onShow']; onOpen: (index: number) => void; onFocus: (index: number) => void;
}) {
  const actions = useFileActions();
  // One stop for the Tab key; the arrows do the rest.
  const [at, setAt] = useState(0);
  const numbered = useMemo(() => rows.map((row, index) => ({ ...row, row, index })), [rows]);
  const current = Math.min(at, Math.max(0, rows.length - 1));
  const focus = useCallback((index: number) => { setAt(index); onFocus(index); }, [onFocus]);
  return (
    <Months rows={numbered} at={sharedAt} className="cv-sh-grid">
      {({ row, index }) => <Tile row={row} index={index} current={index === current} onFocus={focus} onOpen={onOpen} onShow={onShow} actions={actions} />}
    </Months>
  );
});
