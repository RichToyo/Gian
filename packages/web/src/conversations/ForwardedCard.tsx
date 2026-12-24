/**
 * A merged forward inside the conversation timeline (M4.1): a calm quote card
 * (Slack / WeChat style) under the forwarding message. The card is rendered in
 * the row of the message that carries it (same avatar, name and time as any
 * other row), so it sits in its real chronological place inside the reading
 * column. A forward the timeline does not hold yet (just sent, before the
 * history reloads) gets a row of its own, merged by time (`ForwardedRow`).
 *
 * The header names the source once: a channel with a single `#` icon, a DM
 * with the peer's avatar (never a `#`). Each forwarded message shows a small
 * avatar, a resolved display name (never a raw `bot_<id>`), its time and the
 * body through the shared Markdown renderer. Long forwards start collapsed.
 */
import { useId, useState } from 'react';
import { Hash, MessageSquare } from 'lucide-react';
import { formatTime } from '@gian/chat-ui';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { OwnerAvatar } from '../bots/channel/avatars.js';
import { useT } from '../i18n/index.js';
import { AuthorAvatar, botLookFor, type BotLook } from './ConversationMessages.js';
import type { ForwardCard, ForwardedMessage } from './local-im-extras.js';
import { MentionMarkdown } from './MentionText.js';
import type { ConversationActor } from './shared-types.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** More than this many messages, or this much text, starts collapsed. */
export const FORWARD_COLLAPSE_MESSAGES = 2;
export const FORWARD_COLLAPSE_CHARS = 400;

/** The note typed with a forward; empty when there was none. The Host stores
 *  "Forwarded" as the body of a forward without a note, and a company room's
 *  body carries a plain-text transcript after a "--- Forwarded from" line. */
export function forwardNote(text: string | null | undefined): string {
  const raw = text ?? '';
  const cut = raw.search(/(^|\n)\s*--- Forwarded from .* ---\s*(\n|$)/);
  const note = (cut >= 0 ? raw.slice(0, cut) : raw).trim();
  return /^forwarded$/i.test(note) ? '' : note;
}

/** A source title without any leading `#` (the Host prefixes channels with one). */
export function forwardSourceTitle(title: string): string {
  return title.replace(/^[\s#]+/, '').trim();
}

/** A channel or a DM: the card's own kind, else the Host's `#name` convention. */
export function forwardSourceKind(source: ForwardCard['source']): 'group' | 'dm' {
  return source.kind === 'group' || /^\s*#/.test(source.title) ? 'group' : 'dm';
}

const RAW_ID = /^(bot|mem|member|usr|user|human)_[\w-]{6,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A forwarded message's author as people read it: You, the bot's name, the
 *  member's name; a raw member ID never shows. */
export function forwardAuthorName(author: ConversationActor, bots: ReadonlyMap<string, BotLook>, t: (key: string) => string): string {
  if (author.kind === 'owner' || author.id === 'mem_local_owner') return t('channel.you');
  const look = botLookFor(bots, author.id);
  if (look?.name) return look.name;
  const name = author.name?.trim() ?? '';
  if (name && name !== author.id && !RAW_ID.test(name)) return name;
  return t(author.kind === 'bot' || author.id.startsWith('bot_') ? 'im.forward.unknownBot' : 'im.forward.unknownMember');
}

function ForwardedItem({ message, bots }: { message: ForwardedMessage; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const owner = message.author.kind === 'owner' || message.author.id === 'mem_local_owner';
  const name = forwardAuthorName(message.author, bots, t);
  const at = new Date(message.at);
  return (
    <li className="cv-fwd-item" data-testid={`forwarded-item-${message.entryId}`}>
      <div className="cv-fwd-meta">
        <span className="cv-fwd-av" aria-hidden>
          {owner ? <OwnerAvatar size={16} /> : <AuthorAvatar author={{ ...message.author, name }} bots={bots} size={16} />}
        </span>
        <b className="cv-fwd-name">{name}</b>
        {message.author.remote && <span className="cv-fwd-host">· {message.author.remote.environmentName}</span>}
        {message.at > 0 && Number.isFinite(at.getTime()) && <time dateTime={at.toISOString()}>{formatTime(message.at)}</time>}
      </div>
      <div className="cv-fwd-body msg-text md"><MentionMarkdown text={message.text} /></div>
    </li>
  );
}

/** The quote card itself (note excluded: the row above shows it). */
export function ForwardedCardBody({ card, bots }: { card: ForwardCard; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const listId = useId();
  const count = card.messages.length;
  const chars = card.messages.reduce((total, message) => total + message.text.length, 0);
  const collapsible = count > FORWARD_COLLAPSE_MESSAGES || chars > FORWARD_COLLAPSE_CHARS;
  const [open, setOpen] = useState(false);
  const collapsed = collapsible && !open;
  const kind = forwardSourceKind(card.source);
  const title = forwardSourceTitle(card.source.title);
  const peer = kind === 'dm' ? [...bots.values()].find(look => look.name === title) ?? null : null;
  return (
    <section className="cv-fwd" data-testid={`forwarded-card-${card.id}`} data-collapsed={collapsed ? 'true' : undefined}
             aria-label={fill(t('im.forward.from'), { title })}>
      <header className="cv-fwd-hd" data-testid={`forwarded-source-${card.id}`} data-source-kind={kind}>
        <span>{t('im.forward.fromLabel')}</span>
        <span className="cv-fwd-src">
          {kind === 'group' ? <Hash size={12} aria-hidden data-testid="forwarded-source-hash" />
            : peer ? <BotAvatar bot={peer} size={14} /> : <MessageSquare size={12} aria-hidden data-testid="forwarded-source-dm" />}
          <b>{title || t('im.forward.unknownSource')}</b>
        </span>
        <span className="cv-fwd-count">· {fill(t(count === 1 ? 'im.forward.countOne' : 'im.forward.countMany'), { n: count })}</span>
      </header>
      <ul className="cv-fwd-items" id={listId} data-testid={`forwarded-items-${card.id}`}>
        {card.messages.map(message => <ForwardedItem key={message.entryId} message={message} bots={bots} />)}
      </ul>
      {collapsible && (
        <button type="button" className="cv-fwd-toggle" aria-expanded={open} aria-controls={listId}
                data-testid={`forwarded-more-${card.id}`} onClick={() => setOpen(value => !value)}>
          {open ? t('im.forward.less') : count > 1 ? fill(t('im.forward.showAll'), { n: count }) : t('im.forward.showMore')}
        </button>
      )}
    </section>
  );
}

/** A forward the timeline does not hold (yet): a row of its own, by the owner. */
export function ForwardedRow({ card, bots }: { card: ForwardCard; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const note = forwardNote(card.note);
  const at = new Date(card.at);
  return (
    <article className="cv-msg cv-fwd-row" data-entry-id={card.id} data-testid={`forwarded-${card.id}`} data-author="owner">
      <div className="cv-gut"><OwnerAvatar size={32} /></div>
      <div className="cv-main">
        <header className="cv-hd">
          <b>{t('channel.you')}</b>
          {card.at > 0 && Number.isFinite(at.getTime()) && <time dateTime={at.toISOString()}>{formatTime(card.at)}</time>}
        </header>
        {note && <div className="cv-bd msg-text md" data-testid={`forwarded-note-${card.id}`}><MentionMarkdown text={note} /></div>}
        <ForwardedCardBody card={card} bots={bots} />
      </div>
    </article>
  );
}
