/**
 * Home (screen 3d; PRD §4.2 B2.1, Q1; home-model.ts): Needs you, Mentions
 * and Thread replies, each item with its source, author, time and words.
 * A decision is answered in place through the channel's decision handlers
 * (use-channel-decisions.ts); Open jumps to the message (its thread, or the
 * entry in the timeline); Done clears a mention or a thread reply.
 */
import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowUpRight, AtSign, Check, Hand, Hash, House, MessageSquareReply, MessagesSquare } from 'lucide-react';
import { formatTime } from '@gian/chat-ui';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { AuthorAvatar, botLookFor, DecideContext, DecidedContext, DecisionCard, type BotLook } from './ConversationMessages.js';
import type { DecisionAction } from './decision-actions.js';
import type { DecisionTarget } from './decision-answers.js';
import { HOME_GROUPS, type HomeItem, type HomeWhere } from './home-model.js';
import { ConversationMentions, MentionMarkdown } from './MentionText.js';
import type { HostConversationsRuntime } from './HostConversations.js';
import { useChannelDecisions } from './use-channel-decisions.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export interface HomeActions {
  /** Opens a conversation at a thread (and the entry in it), or at a top-level entry. */
  openAt(channelId: string, at: { rootId: string | null; entryId: string | null }): void;
  onOpenWorker: (sessionId: string) => void;
  onResolve?: (action: Extract<DecisionAction, { kind: 'resolve' }>) => void;
  done(key: string): void;
}

const GROUP_ICON: Record<HomeItem['kind'], ReactNode> = { needs: <Hand aria-hidden />, mention: <AtSign aria-hidden />, reply: <MessageSquareReply aria-hidden /> };
const GROUP_LABEL: Record<HomeItem['kind'], string> = { needs: 'im.home.needs', mention: 'im.home.mentions', reply: 'im.home.replies' };

export function HomeView({ runtime, items, bots, actions, mentionsServed }: {
  runtime: HostConversationsRuntime;
  items: readonly HomeItem[];
  bots: ReadonlyMap<string, BotLook>;
  actions: HomeActions;
  /** Whether the Host serves owner mentions (local IM extras); else a note says they are not shown yet. */
  mentionsServed: boolean;
}) {
  const t = useT();
  return (
    <section className="cv-list-view cv-home" data-testid="im-home" aria-labelledby="im-home-title">
      <header className="cv-head cv-list-head">
        <House className="cv-head-hash" aria-hidden />
        <h2 id="im-home-title">{t('im.home.title')}</h2>
        <span className="cv-head-sub">{t('im.home.sub')}</span>
      </header>
      <div className="cv-scroll cv-list-scroll">
        <div className="cv-list-content">
        {items.length === 0 && <p className="cv-list-empty" data-testid="im-home-empty">{t('im.home.empty')}</p>}
        {HOME_GROUPS.map(kind => {
          const list = items.filter(item => item.kind === kind);
          if (list.length === 0) return null;
          return (
            <div key={kind} className="cv-hgroup" data-testid={`im-home-group-${kind}`}>
              <div className="cv-hgroup-k">{GROUP_ICON[kind]}{t(GROUP_LABEL[kind])}<span className="cv-hgroup-n">{list.length}</span></div>
              {list.map(item => <HomeRow key={item.key} item={item} runtime={runtime} bots={bots} actions={actions} />)}
            </div>
          );
        })}
        {!mentionsServed && <p className="cv-list-note" data-testid="im-home-mentions-gated">{t('im.home.mentionsGated')}</p>}
        </div>
      </div>
    </section>
  );
}

function Source({ where, rootId, bots }: { where: HomeWhere; rootId: string | null; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const place = where.kind === 'group' ? `#${where.title}` : where.title;
  if (rootId) return <span className="cv-li-src"><MessagesSquare aria-hidden />{fill(t('im.home.inThread'), { where: place })}</span>;
  if (where.kind === 'group') return <span className="cv-li-src"><Hash aria-hidden />{where.title}</span>;
  const look = [...bots.values()].find(bot => bot.name === where.title);
  return <span className="cv-li-src">{look ? <BotAvatar bot={look} size={14} /> : <MessagesSquare aria-hidden />}{fill(t('im.home.dm'), { where: where.title })}</span>;
}

function HomeRow({ item, runtime, bots, actions }: { item: HomeItem; runtime: HostConversationsRuntime; bots: ReadonlyMap<string, BotLook>; actions: HomeActions }) {
  const t = useT();
  // v0.8.4 WS-B2: the row's words show their @mentions as pills, against its conversation's members.
  const entry = useSyncExternalStore(runtime.store.subscribe, () => runtime.store.entry(item.where.channelId) ?? null);
  const author = item.kind === 'needs' ? (item.botId ? { kind: 'bot' as const, id: item.botId, name: botLookFor(bots, item.botId)?.name ?? item.where.title } : null)
    : item.kind === 'mention' ? item.mention.author : item.thread.root.summary.latestReply?.author ?? item.thread.root.author;
  const rootId = item.kind === 'needs' ? item.rootId : item.kind === 'mention' ? item.mention.rootId : item.thread.root.id;
  const text = item.kind === 'needs' ? item.text || item.task.title
    : item.kind === 'mention' ? item.mention.text : item.thread.root.summary.latestReply?.excerpt ?? item.thread.root.text;
  const open = () => {
    if (item.kind === 'needs') actions.openAt(item.where.channelId, { rootId: item.rootId, entryId: item.entryId });
    else if (item.kind === 'mention') actions.openAt(item.where.channelId, { rootId: item.mention.rootId, entryId: item.mention.entryId });
    else actions.openAt(item.where.channelId, { rootId: item.thread.root.id, entryId: item.thread.root.summary.latestReply?.id ?? null });
  };
  return (
    <article className="cv-li" data-kind={item.kind} data-testid={`im-home-item-${item.key}`}>
      {author ? <AuthorAvatar author={author} bots={bots} size={32} /> : <span className="cv-li-av" aria-hidden />}
      <div className="cv-li-b">
        <Source where={item.where} rootId={rootId} bots={bots} />
        <div className="cv-li-hd">
          <b>{author ? (author.kind === 'owner' ? t('channel.you') : author.name) : item.where.title}</b>
          {item.at > 0 && <time dateTime={new Date(item.at).toISOString()}>{formatTime(item.at)}</time>}
        </div>
        <div className="cv-li-txt"><ConversationMentions entry={entry} bots={bots}><MentionMarkdown text={text} /></ConversationMentions></div>
        {item.kind === 'needs' && <HomeDecision item={item} runtime={runtime} actions={actions} />}
      </div>
      <div className="cv-li-a">
        <button type="button" className="cv-li-btn" onClick={open} data-testid={`im-home-open-${item.key}`}><ArrowUpRight aria-hidden />{t('im.home.open')}</button>
        {item.kind !== 'needs' && (
          <button type="button" className="cv-li-btn" onClick={() => actions.done(item.key)} data-testid={`im-home-done-${item.key}`}>
            <Check aria-hidden />{t('im.home.done')}
          </button>
        )}
      </div>
    </article>
  );
}

const stay = (_target: DecisionTarget): void => undefined;

/** A waiting decision, answered here through its channel's handlers. */
function HomeDecision({ item, runtime, actions }: { item: Extract<HomeItem, { kind: 'needs' }>; runtime: HostConversationsRuntime; actions: HomeActions }) {
  // The card's own words live in its thread: read it once if it is not loaded.
  const { channelId } = item.where;
  const { rootId } = item;
  const missing = !item.text;
  useEffect(() => {
    if (missing && rootId) void runtime.store.loadThread(channelId, rootId).catch(() => undefined);
  }, [runtime, channelId, rootId, missing]);
  const { decide, decided } = useChannelDecisions(runtime, item.where.channelId, {
    onOpenWorker: actions.onOpenWorker, ...(actions.onResolve ? { onResolve: actions.onResolve } : {}),
    // Answered from Home: stay on Home (the card leaves it once the Host confirms).
    goTo: stay,
  });
  return (
    <DecideContext.Provider value={decide}>
      <DecidedContext.Provider value={decided}>
        <DecisionCard card={item.card} />
      </DecidedContext.Provider>
    </DecideContext.Provider>
  );
}
