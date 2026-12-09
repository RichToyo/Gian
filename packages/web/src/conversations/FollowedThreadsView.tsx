/**
 * Threads (owner feedback 2026-12-08): every thread the owner follows,
 * across DMs and shared channels, in the contract order (newest activity
 * first). Unread ones are marked with their count of new replies; the
 * "Unread" toggle narrows the list locally (default: all). A thread with no
 * replies yet is listed too. A row opens its conversation with the thread
 * pane; "Unfollow" takes it off the list, and a failed unfollow offers Retry
 * (same mutation key). Data: `FollowedThreadsStore` (followed-threads.ts).
 */
import { BellOff, Hash, MessagesSquare, RotateCw } from 'lucide-react';
import { formatTime } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { AuthorAvatar, type BotLook } from './ConversationMessages.js';
import { followedKey, isUnreadThread, visibleFollowed, type FollowedThread, type PendingFollowing } from './followed-threads.js';
import { messageTitle } from './thread-model.js';
import { BotAvatar } from '../components/AssistantAvatar.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export function FollowedThreadsView({ threads, loaded, error, unreadOnly, onUnreadOnly, unreadThreadCount, pending = new Map(), bots,
  onOpen, onUnfollow, onRetry }: {
  threads: readonly FollowedThread[];
  loaded: boolean;
  error: string | null;
  unreadOnly: boolean;
  onUnreadOnly: (unreadOnly: boolean) => void;
  /** The Host's count over the whole set (the badge), not the loaded rows. */
  unreadThreadCount: number;
  pending?: ReadonlyMap<string, PendingFollowing>;
  bots: ReadonlyMap<string, BotLook>;
  onOpen: (thread: FollowedThread) => void;
  onUnfollow: (thread: FollowedThread) => void;
  onRetry?: (thread: FollowedThread) => void;
}) {
  const t = useT();
  const shown = visibleFollowed(threads, unreadOnly);
  return (
    <section className="cv-threads" aria-labelledby="cv-threads-title" data-testid="threads-view">
      <header className="cv-head cv-threads-hd">
        <MessagesSquare className="cv-head-hash" aria-hidden />
        <h2 id="cv-threads-title">{t('conversations.threads.title')}</h2>
        <span className="cv-head-sub">{t('conversations.threads.sub')}</span>
        <span className="cv-head-fill" />
        <div className="cv-seg" role="group" aria-label={t('conversations.threads.show')}>
          <button type="button" aria-pressed={!unreadOnly} data-testid="threads-all" onClick={() => onUnreadOnly(false)}>
            {t('conversations.threads.all')}
          </button>
          <button type="button" aria-pressed={unreadOnly} data-testid="threads-unread" onClick={() => onUnreadOnly(true)}>
            {t('conversations.threads.unread')}
            {unreadThreadCount > 0 && <span className="cv-filter-n">{unreadThreadCount}</span>}
          </button>
        </div>
      </header>
      <div className="cv-threads-list" data-testid="threads-list">
        {error && <p className="cv-empty" role="alert">{t('conversations.threads.error')}</p>}
        {loaded && shown.length === 0 && (
          <p className="cv-empty" data-testid="threads-empty">
            {t(unreadOnly ? 'conversations.threads.emptyUnread' : 'conversations.threads.empty')}
          </p>
        )}
        {shown.map(thread => (
          <FollowedRow key={followedKey(thread)} thread={thread} bots={bots} failed={pending.get(followedKey(thread))?.error ?? null}
                       onOpen={() => onOpen(thread)} onUnfollow={() => onUnfollow(thread)}
                       onRetry={onRetry ? () => onRetry(thread) : undefined} />
        ))}
      </div>
    </section>
  );
}

function FollowedRow({ thread, bots, failed, onOpen, onUnfollow, onRetry }: {
  thread: FollowedThread;
  bots: ReadonlyMap<string, BotLook>;
  failed: string | null;
  onOpen: () => void;
  onUnfollow: () => void;
  onRetry?: () => void;
}) {
  const t = useT();
  const { root } = thread;
  const { replyCount, unreadReplyCount, latestReply } = root.summary;
  const unread = isUnreadThread(thread);
  const dmBot = thread.channelKind === 'dm'
    ? [root.author, latestReply?.author].find(actor => actor?.kind === 'bot')
    : undefined;
  const testId = `followed-${thread.channelId}-${root.id}`;
  const title = messageTitle(root, t('conversations.thread.untitled'));
  const who = (actor: { kind: string; name: string }) => (actor.kind === 'owner' ? t('channel.you') : actor.name);
  return (
    <article className="cv-followed" data-unread={unread ? 'true' : undefined} data-testid={testId}>
      <button type="button" className="cv-followed-open" onClick={onOpen}
              aria-label={fill(t('conversations.threads.open'), { title, where: thread.channelTitle })}>
        <span className="cv-followed-where">
          {thread.channelKind === 'group'
            ? <Hash aria-hidden />
            : <BotAvatar bot={(dmBot && bots.get(dmBot.id)) ?? { id: dmBot?.id ?? thread.channelId, name: dmBot?.name ?? thread.channelTitle }} size={14} />}
          {thread.channelTitle}
          {thread.channelKind === 'dm' && <span className="cv-followed-kind">{t('conversations.threads.dm')}</span>}
        </span>
        <span className="cv-followed-root">
          <AuthorAvatar author={root.author} bots={bots} size={20} />
          <span className="cv-followed-text">{title}</span>
        </span>
        {latestReply && (
          <span className="cv-followed-latest" data-testid={`${testId}-latest`}>
            <b>{who(latestReply.author)}:</b> {latestReply.excerpt}
          </span>
        )}
        <span className="cv-followed-meta">
          {unread && <i className="cv-dot" data-tone="unread" role="img" aria-label={t('conversations.thread.unread')} />}
          {replyCount === 0
            ? <span>{t('conversations.threads.noReplies')}</span>
            : <b>{fill(t(replyCount === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: replyCount })}</b>}
          {unreadReplyCount > 0 && <span className="cv-followed-new">· {fill(t('conversations.threads.newN'), { n: unreadReplyCount })}</span>}
          <time dateTime={new Date(thread.lastActivityAt).toISOString()}>{formatTime(thread.lastActivityAt)}</time>
        </span>
      </button>
      {failed && onRetry ? (
        <span className="cv-followed-failed" role="alert" data-testid={`${testId}-failed`}>
          {t('conversations.threads.updateFailed')}
          <button type="button" className="cv-followed-retry" data-testid={`${testId}-retry`} onClick={onRetry}>
            <RotateCw aria-hidden />{t('conversations.threads.retry')}
          </button>
        </span>
      ) : (
        <button type="button" className="cv-followed-unfollow" data-testid={`${testId}-unfollow`}
                aria-label={fill(t('conversations.threads.unfollow'), { title })} title={t('conversations.threads.unfollowShort')}
                onClick={onUnfollow}>
          <BellOff aria-hidden />
        </button>
      )}
    </article>
  );
}
