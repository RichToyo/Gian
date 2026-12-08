/**
 * One card per job, updated in place (0.7.3): title and state chip, step
 * progress while it runs, each Worker as an Agent-logo chip, the latest
 * update (two lines) and a footer with participants, replies, new or last
 * reply, a question chip and "Open thread". The whole card opens its
 * thread; the footer's buttons are its keyboard stops (no nested buttons).
 */
import { formatTime, MarkdownText } from '@gian/chat-ui';
import type { JobCard } from '@gian/shared/bot-channel';
import { ChevronRight, CircleCheck, CircleHelp, CircleX, CornerDownRight, ListChecks, MessageSquareText } from 'lucide-react';
import { AgentLogo } from '../../components/AgentLogo.js';
import { BotAvatar } from '../../components/AssistantAvatar.js';
import { useT } from '../../i18n/index.js';
import { useChannelEnv } from './channel-context.js';
import { elapsedWords } from './channel-model.js';
import { OwnerAvatar } from './avatars.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

const TERMINAL = new Set(['done', 'failed', 'cancelled']);

function chipTone(state: JobCard['state']): string {
  switch (state) {
    case 'working': return 'work';
    case 'needs_you': return 'need';
    case 'done': return 'done';
    case 'failed': return 'fail';
    default: return 'idle';
  }
}

export function useJobStateLabel(): (card: Pick<JobCard, 'state' | 'startedAt' | 'closedAt'>, now: number) => string {
  const t = useT();
  return (card, now) => {
    const label = t(`channel.job.state.${card.state}`);
    if (card.state === 'working') return `${label} · ${elapsedWords(now - card.startedAt)}`;
    if (card.state === 'done' && card.closedAt) return `${label} · ${elapsedWords(card.closedAt - card.startedAt)}`;
    return label;
  };
}

export function BotJobCard({ card, inThread = false, now: nowProp }: {
  card: JobCard;
  /** The thread's root preview: no footer, never a door. */
  inThread?: boolean;
  now?: number;
}) {
  const t = useT();
  const env = useChannelEnv();
  const now = nowProp ?? env.now;
  const stateLabel = useJobStateLabel();
  const terminal = TERMINAL.has(card.state);
  const selected = env.activeRootId === card.id && !inThread;
  const summary = card.summary;
  const open = (event: React.MouseEvent<HTMLElement>, focusEntryId?: string) => {
    if ((event.target as Element).closest('a')) return;
    if (inThread) return;
    // Text selection inside the card is not a click.
    if (window.getSelection()?.toString()) return;
    event.stopPropagation();
    const returnFocus = (event.currentTarget as HTMLElement).closest('.bc-job')?.querySelector<HTMLElement>('.bc-open') ?? null;
    env.openThread({ rootId: card.id, ...(focusEntryId ? { focusEntryId } : {}), returnFocus });
  };
  return (
    <article
      className={['bc-job', terminal ? 'done' : '', card.state === 'failed' ? 'fail' : '', selected ? 'sel' : '', inThread ? 'root' : '']
        .filter(Boolean).join(' ')}
      data-job={card.jobId}
      data-state={card.state}
      data-testid={`job-card-${card.id}`}
      aria-label={`${card.title}, ${stateLabel(card, now)}`}
      onClick={inThread ? undefined : event => open(event)}
    >
      <div className="bc-j1">
        <span className="bc-ji" aria-hidden>
          {card.state === 'done' ? <CircleCheck /> : card.state === 'failed' || card.state === 'cancelled' ? <CircleX /> : <ListChecks />}
        </span>
        <b><MarkdownText linksOnly>{card.title}</MarkdownText></b>
        <span className={`bc-chip ${chipTone(card.state)}`} data-testid="job-state">{stateLabel(card, now)}</span>
      </div>
      {card.step && (
        <div className="bc-steps">
          <span className="bc-bar" aria-hidden>
            {Array.from({ length: card.step.total }, (_, index) => (
              <i key={index} className={index + 1 < card.step!.index ? 'd' : index + 1 === card.step!.index ? 'c' : ''} />
            ))}
          </span>
          <span>{fill(t('channel.job.step'), { index: card.step.index, total: card.step.total, title: card.step.title })}</span>
        </div>
      )}
      {card.workers.length > 0 && (
        <div className="bc-wk">
          {card.workers.map(worker => (
            <span key={worker.sessionId} className="bc-wchip" data-state={worker.state}>
              <AgentLogo proxy={worker.agentKind} fallback={worker.agent} size={16} />
              <span>{worker.agent} · {worker.title}</span>
              <span className="st">{t(`channel.worker.${worker.state}`)}</span>
            </span>
          ))}
        </div>
      )}
      {card.latestUpdate && (
        <div className="bc-last">
          <CornerDownRight aria-hidden />
          <span>
            <MarkdownText linksOnly>{card.latestUpdate}</MarkdownText>
            {card.latestUpdateAt && <time dateTime={new Date(card.latestUpdateAt).toISOString()}>{formatTime(card.latestUpdateAt)}</time>}
          </span>
        </div>
      )}
      {!inThread && (
        <div className="bc-jf">
          {summary.participants.length > 0 && (
            <span className="avs" aria-hidden>
              {summary.participants.slice(0, 5).map((person, index) => (
                <span key={index} className="av">
                  {person.kind === 'worker'
                    ? <AgentLogo proxy={person.agentKind} fallback={person.name} size={16} />
                    : person.kind === 'bot' ? <BotAvatar bot={env.bot} size={16} /> : <OwnerAvatar size={16} />}
                </span>
              ))}
            </span>
          )}
          <span className="rep">
            {summary.replyCount === 0 ? t('channel.job.noReplies')
              : fill(t(summary.replyCount === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: summary.replyCount })}
          </span>
          {summary.newCount > 0
            ? <span className="bc-nw">{fill(t('channel.new'), { n: summary.newCount })}</span>
            : summary.lastReplyAt ? <span className="sub">{fill(t('channel.lastReply'), { time: formatTime(summary.lastReplyAt) })}</span> : null}
          {summary.questionCount > 0 && summary.questionEntryId && (
            <button type="button" className="q" data-testid={`job-question-${card.id}`}
                    onClick={event => open(event, summary.questionEntryId!)}>
              <CircleHelp aria-hidden />
              {fill(t(summary.questionCount === 1 ? 'channel.questions.one' : 'channel.questions.many'), { n: summary.questionCount })}
            </button>
          )}
          <button type="button" className="bc-open" data-testid={`job-open-${card.id}`}
                  aria-current={selected ? 'true' : undefined} onClick={event => open(event)}>
            <MessageSquareText aria-hidden />{t('channel.openThread')}<ChevronRight aria-hidden />
          </button>
        </div>
      )}
    </article>
  );
}
