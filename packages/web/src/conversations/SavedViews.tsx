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
import { useState, useSyncExternalStore } from 'react';
import { ArrowUpRight, Bookmark, BookmarkX, Check, ChevronDown, ChevronRight, CornerDownRight, FilePenLine, Hash, MessagesSquare, Pencil, Trash2 } from 'lucide-react';
import { formatTime } from '@gian/chat-ui';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { AuthorAvatar, botLookFor, type BotLook } from './ConversationMessages.js';
import type { LaterState } from './later-model.js';
import type { LaterItem } from './local-im-extras.js';
import { discardDraft, draftsVersion, listDrafts, subscribeDrafts, type DraftEntry } from './scope-memory.js';
import type { ConversationDirectoryEntry } from './shared-types.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export type OpenAt = (channelId: string, at: { rootId: string | null; entryId: string | null }) => void;

function Where({ entry, channelId, rootId, rootText, bots }: {
  entry: ConversationDirectoryEntry | null; channelId: string; rootId: string | null; rootText?: string | null; bots: ReadonlyMap<string, BotLook>;
}) {
  const t = useT();
  const title = entry?.title ?? channelId;
  const place = entry?.kind === 'group' ? `#${title}` : title;
  if (rootId) {
    return (
      <span className="cv-li-src"><MessagesSquare aria-hidden />
        {rootText ? fill(t('im.saved.threadQuoted'), { where: place, root: rootText.slice(0, 48) }) : fill(t('im.home.inThread'), { where: place })}
      </span>
    );
  }
  if (entry?.kind === 'group') return <span className="cv-li-src"><Hash aria-hidden />{title}</span>;
  const bot = entry?.members.find(member => member.kind === 'bot');
  const look = bot ? botLookFor(bots, bot.id) ?? { id: bot.id, name: bot.name } : null;
  return <span className="cv-li-src">{look ? <BotAvatar bot={look} size={14} /> : <MessagesSquare aria-hidden />}{fill(t('im.home.dm'), { where: title })}</span>;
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
  const entries = new Map(directory.map(entry => [entry.channelId, entry]));
  const open = later.items.filter(item => !item.done);
  const done = later.items.filter(item => item.done);
  const row = (item: LaterItem) => (
    <article key={item.id} className="cv-li" data-kind="later" data-done={item.done ? 'true' : undefined} data-testid={`later-item-${item.id}`}>
      <AuthorAvatar author={item.author} bots={bots} size={32} />
      <div className="cv-li-b">
        <Where entry={entries.get(item.channelId) ?? null} channelId={item.channelId} rootId={item.rootId}
               rootText={item.rootId ? rootText(item.channelId, item.rootId) : null} bots={bots} />
        <div className="cv-li-hd">
          <b>{item.author.kind === 'owner' ? t('channel.you') : item.author.name}</b>
          <time dateTime={new Date(item.at).toISOString()}>{formatTime(item.at)}</time>
        </div>
        <div className="cv-li-txt">{item.text}</div>
      </div>
      <div className="cv-li-a">
        <button type="button" className="cv-li-btn" data-testid={`later-open-${item.id}`}
                onClick={() => onOpenAt(item.channelId, { rootId: item.rootId, entryId: item.entryId })}><ArrowUpRight aria-hidden />{t('im.home.open')}</button>
        <button type="button" className="cv-li-btn" data-testid={`later-done-${item.id}`} onClick={() => { void later.setDone(item.id, !item.done); }}>
          <Check aria-hidden />{t(item.done ? 'im.saved.undone' : 'im.home.done')}
        </button>
        <button type="button" className="cv-tr-btn" data-testid={`later-remove-${item.id}`} aria-label={t('im.saved.remove')} title={t('im.saved.remove')}
                onClick={() => { void later.remove(item.id); }}><BookmarkX aria-hidden /></button>
      </div>
    </article>
  );
  return (
    <section className="cv-list-view" data-testid="im-later" aria-labelledby="im-later-title">
      <header className="cv-head cv-list-head">
        <Bookmark className="cv-head-hash" aria-hidden />
        <h2 id="im-later-title">{t('im.saved.later')}</h2>
        <span className="cv-head-sub">{fill(t(open.length === 1 ? 'im.saved.countOne' : 'im.saved.countMany'), { n: open.length })}</span>
      </header>
      <div className="cv-scroll cv-list-scroll">
        <div className="cv-list-content">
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
                  onClick={() => onOpenAt(draft.channelId, { rootId: draft.rootId, entryId: null })}><CornerDownRight aria-hidden />{t('im.drafts.resume')}</button>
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
