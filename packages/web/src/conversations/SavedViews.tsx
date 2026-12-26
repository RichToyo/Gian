/**
 * Later and Drafts as local IM tabs (screens 3b, 3c; PRD §4.2; M4.2–M4.3).
 *
 * - Later: saved messages with source (channel / DM / thread), author, time
 *   and snippet. Open jumps to the exact message — its thread and entry, or
 *   the entry in the timeline (the harness passed only the conversation,
 *   Later.tsx:55). Done moves it to Completed (collapsed at the bottom);
 *   the bookmark removes it.
 * - Drafts: every unsent composer, per conversation and thread root, with
 *   its destination, snippet and when it was edited. Resume opens the
 *   conversation (or the thread) with the draft in its composer; the bin
 *   discards it.
 */
import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUpRight, Bookmark, BookmarkX, Check, ChevronDown, ChevronRight, CornerDownRight, FilePenLine, Hash, MessagesSquare, Pencil, Trash2 } from 'lucide-react';
import { formatTime } from '@gian/chat-ui';
import { projectSearchText } from '@gian/shared';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { AuthorAvatar, botLookFor, type BotLook } from './ConversationMessages.js';
import { forwardAuthorName } from './ForwardedCard.js';
import type { LaterState } from './later-model.js';
import { ConversationMentions, MentionMarkdown } from './MentionText.js';
import type { LaterItem } from './local-im-extras.js';
import { discardDraft, draftsVersion, listDrafts, subscribeDrafts, type DraftEntry } from './scope-memory.js';
import type { ConversationActor, ConversationDirectoryEntry } from './shared-types.js';
import { OPENS } from '../workbench/open-gesture.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** Maximum rendered height (px) of a saved message body before clamping behind Show more. */
export const LATER_COLLAPSE_HEIGHT = 260;

const EMPTY_BOTS: ReadonlyMap<string, BotLook> = new Map();

const plainExcerpt = (text: string, max = 48): string => {
  const clean = projectSearchText(text).replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

const sameMember = (member: ConversationDirectoryEntry['members'][number], author: ConversationActor): boolean =>
  member.id === author.id
  || (member.kind === 'bot' && !author.remote && !member.remote
    && member.id.replace(/^bot_/, '') === author.id.replace(/^bot_/, ''));

const readableMemberName = (
  member: ConversationDirectoryEntry['members'][number] | undefined,
  author: ConversationActor,
  t: (key: string) => string,
): string | null => {
  const trimmed = member?.name?.trim() ?? '';
  if (!trimmed || trimmed === author.id) return null;
  const resolved = forwardAuthorName({ ...author, name: trimmed }, EMPTY_BOTS, t);
  return resolved === trimmed ? trimmed : null;
};

/** Resolve a saved message author's display name: You, the local bot, a known
 *  directory member (this conversation first, then any other), or a safe
 *  non-raw fallback — never a bare `bot_<uuid>` or member ID. */
export function resolveLaterAuthorName(
  author: ConversationActor,
  bots: ReadonlyMap<string, BotLook>,
  entry: ConversationDirectoryEntry | null,
  directory: readonly ConversationDirectoryEntry[],
  t: (key: string) => string,
): string {
  if (author.kind === 'owner' || author.id === 'mem_local_owner') return t('channel.you');
  if (!author.remote) {
    const look = botLookFor(bots, author.id);
    if (look?.name?.trim()) return look.name.trim();
  }
  const inEntry = entry ? readableMemberName(entry.members.find(member => sameMember(member, author)), author, t) : null;
  if (inEntry) return inEntry;
  for (const other of directory) {
    if (other === entry) continue;
    const found = readableMemberName(other.members.find(member => sameMember(member, author)), author, t);
    if (found) return found;
  }
  return forwardAuthorName(author, author.remote ? EMPTY_BOTS : bots, t);
}

export type OpenAt = (channelId: string, at: { rootId: string | null; entryId: string | null }) => void;

function Where({ entry, channelId, rootId, rootText, bots }: {
  entry: ConversationDirectoryEntry | null; channelId: string; rootId: string | null; rootText?: string | null; bots: ReadonlyMap<string, BotLook>;
}) {
  const t = useT();
  const title = entry?.title ?? channelId;
  const place = entry?.kind === 'group' ? `#${title}` : title;
  if (rootId) {
    const excerpt = rootText ? plainExcerpt(rootText) : '';
    const label = excerpt ? fill(t('im.saved.threadQuoted'), { where: place, root: excerpt }) : fill(t('im.home.inThread'), { where: place });
    return (
      <span className="cv-li-src" title={label}><MessagesSquare aria-hidden /><span className="cv-li-src-text">{label}</span></span>
    );
  }
  if (entry?.kind === 'group') return <span className="cv-li-src"><Hash aria-hidden /><span className="cv-li-src-text">{title}</span></span>;
  const bot = entry?.members.find(member => member.kind === 'bot');
  const look = bot ? botLookFor(bots, bot.id) ?? { id: bot.id, name: bot.name } : null;
  const label = fill(t('im.home.dm'), { where: title });
  return <span className="cv-li-src">{look ? <BotAvatar bot={look} size={14} /> : <MessagesSquare aria-hidden />}<span className="cv-li-src-text">{label}</span></span>;
}

function LaterCard({ item, entry, directory, bots, rootExcerpt, onOpenAt, onSetDone, onRemove }: {
  item: LaterItem;
  entry: ConversationDirectoryEntry | null;
  directory: readonly ConversationDirectoryEntry[];
  bots: ReadonlyMap<string, BotLook>;
  rootExcerpt: string | null;
  onOpenAt: OpenAt;
  onSetDone: (done: boolean) => void;
  onRemove: () => void;
}) {
  const t = useT();
  const bodyId = useId();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const authorName = resolveLaterAuthorName(item.author, bots, entry, directory, t);
  const at = new Date(item.at);
  const collapsed = overflows && !expanded;

  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (!element) return;
    const measure = () => setOverflows(element.scrollHeight > LATER_COLLAPSE_HEIGHT + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [item.text]);

  return (
    <article className="cv-li" data-kind="later" data-done={item.done ? 'true' : undefined} data-testid={`later-item-${item.id}`}>
      <div className="cv-later-top">
        <Where entry={entry} channelId={item.channelId} rootId={item.rootId} rootText={rootExcerpt} bots={bots} />
        <div className="cv-li-a">
          <button type="button" className="cv-li-btn" data-testid={`later-open-${item.id}`}
                  {...OPENS} onClick={() => onOpenAt(item.channelId, { rootId: item.rootId, entryId: item.entryId })}><ArrowUpRight aria-hidden />{t('im.home.open')}</button>
          <button type="button" className="cv-li-btn" data-testid={`later-done-${item.id}`} onClick={() => onSetDone(!item.done)}>
            <Check aria-hidden />{t(item.done ? 'im.saved.undone' : 'im.home.done')}
          </button>
          <button type="button" className="cv-tr-btn" data-testid={`later-remove-${item.id}`} aria-label={t('im.saved.remove')} title={t('im.saved.remove')}
                  onClick={onRemove}><BookmarkX aria-hidden /></button>
        </div>
      </div>
      <div className="cv-later-msg">
        <AuthorAvatar author={{ ...item.author, name: authorName }} bots={bots} size={32} />
        <div className="cv-li-b">
          <div className="cv-li-hd">
            <b>{authorName}</b>
            {Number.isFinite(at.getTime()) && <time dateTime={at.toISOString()}>{formatTime(item.at)}</time>}
          </div>
          <div ref={bodyRef} id={bodyId} className="cv-later-body cv-bd msg-text md" data-testid={`later-body-${item.id}`}
               data-collapsed={collapsed ? 'true' : undefined}>
            <ConversationMentions entry={entry} bots={bots}><MentionMarkdown softBreaks text={item.text} /></ConversationMentions>
          </div>
          {overflows && (
            <button type="button" className="cv-later-toggle" data-testid={`later-toggle-${item.id}`}
                    aria-expanded={expanded} aria-controls={bodyId} onClick={() => setExpanded(value => !value)}>
              {t(expanded ? 'im.forward.less' : 'im.forward.showMore')}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

export function LaterView({ later, directory, bots, onOpenAt, rootText }: {
  later: LaterState;
  directory: readonly ConversationDirectoryEntry[];
  bots: ReadonlyMap<string, BotLook>;
  onOpenAt: OpenAt;
  /** A thread root's words, when loaded (the source line quotes it). */
  rootText: (channelId: string, rootId: string) => string | null;
}) {
  const t = useT();
  const [completedOpen, setCompletedOpen] = useState(false);
  const entries = useMemo(() => new Map(directory.map(entry => [entry.channelId, entry])), [directory]);
  const open = later.items.filter(item => !item.done);
  const done = later.items.filter(item => item.done);
  const row = (item: LaterItem) => (
    <LaterCard key={item.id} item={item} entry={entries.get(item.channelId) ?? null} directory={directory} bots={bots}
               rootExcerpt={item.rootId ? rootText(item.channelId, item.rootId) : null} onOpenAt={onOpenAt}
               onSetDone={value => { void later.setDone(item.id, value); }} onRemove={() => { void later.remove(item.id); }} />
  );
  return (
    <section className="cv-list-view" data-testid="im-later" aria-labelledby="im-later-title">
      <header className="cv-head cv-list-head">
        <Bookmark className="cv-head-hash" aria-hidden />
        <h2 id="im-later-title">{t('im.saved.later')}</h2>
        <span className="cv-head-sub">{fill(t(open.length === 1 ? 'im.saved.countOne' : 'im.saved.countMany'), { n: open.length })}</span>
      </header>
      <div className="cv-scroll cv-list-scroll">
        <div className="cv-list-content cv-later-list">
        {!later.served && <p className="cv-list-empty" data-testid="im-later-gated">{t('im.saved.gated')}</p>}
        {later.served && later.error && <p className="cv-list-empty" role="alert">{later.error}</p>}
        {later.served && later.loaded && !later.error && open.length === 0 && <p className="cv-list-empty" data-testid="im-later-empty">{t('im.saved.empty')}</p>}
        {open.map(row)}
        {done.length > 0 && (
          <div className="cv-done-group">
            <button type="button" className="cv-done-row" aria-expanded={completedOpen} data-testid="later-completed" onClick={() => setCompletedOpen(value => !value)}>
              {completedOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}{t('im.saved.completed')}<span className="cv-hgroup-n">{done.length}</span>
            </button>
            {completedOpen && done.map(row)}
          </div>
        )}
        </div>
      </div>
    </section>
  );
}

const ago = (at: number, t: (key: string) => string): string => {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 1) return t('im.drafts.justNow');
  if (minutes < 60) return fill(t('im.drafts.minutes'), { n: minutes });
  return formatTime(at);
};

export function DraftsView({ directory, bots, onOpenAt, rootText }: {
  directory: readonly ConversationDirectoryEntry[];
  bots: ReadonlyMap<string, BotLook>;
  onOpenAt: OpenAt;
  rootText: (channelId: string, rootId: string) => string | null;
}) {
  const t = useT();
  useSyncExternalStore(subscribeDrafts, draftsVersion);
  const drafts = listDrafts();
  const entries = new Map(directory.map(entry => [entry.channelId, entry]));
  const row = (draft: DraftEntry) => {
    const key = `${draft.channelId}:${draft.rootId ?? ''}`;
    return (
      <article key={key} className="cv-li" data-kind="draft" data-testid={`draft-${key}`}>
        <span className="cv-li-pen" aria-hidden><Pencil /></span>
        <div className="cv-li-b">
          <Where entry={entries.get(draft.channelId) ?? null} channelId={draft.channelId} rootId={draft.rootId}
                 rootText={draft.rootId ? rootText(draft.channelId, draft.rootId) : null} bots={bots} />
          <div className="cv-li-txt">{draft.text || fill(t('im.drafts.attachments'), { n: draft.attachments })}</div>
          <div className="cv-li-tm">{fill(t('im.drafts.edited'), { when: ago(draft.editedAt, t) })}</div>
        </div>
        <div className="cv-li-a">
          <button type="button" className="cv-li-btn primary" data-testid={`draft-resume-${key}`}
                  {...OPENS} onClick={() => onOpenAt(draft.channelId, { rootId: draft.rootId, entryId: null })}><CornerDownRight aria-hidden />{t('im.drafts.resume')}</button>
          <button type="button" className="cv-tr-btn" data-testid={`draft-discard-${key}`} aria-label={t('im.drafts.discard')} title={t('im.drafts.discard')}
                  onClick={() => discardDraft(draft.channelId, draft.rootId)}><Trash2 aria-hidden /></button>
        </div>
      </article>
    );
  };
  return (
    <section className="cv-list-view" data-testid="im-drafts" aria-labelledby="im-drafts-title">
      <header className="cv-head cv-list-head">
        <FilePenLine className="cv-head-hash" aria-hidden />
        <h2 id="im-drafts-title">{t('im.drafts.title')}</h2>
        <span className="cv-head-sub">{t('im.drafts.sub')}</span>
      </header>
      <div className="cv-scroll cv-list-scroll">
        <div className="cv-list-content">
        {drafts.length === 0 && <p className="cv-list-empty" data-testid="im-drafts-empty">{t('im.drafts.empty')}</p>}
        {drafts.map(row)}
        </div>
      </div>
    </section>
  );
}
