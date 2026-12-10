/**
 * Channel rows on Remote Web, mirroring desktop (packages/web/src/bots/channel/
 * ChannelRows.tsx, BotJobCard.tsx, QuestionCard.tsx) for the Remote DTOs:
 * left-aligned rows with avatar and header, one card per job, questions with
 * the existing answer action (bots.answer at the original ask), finished-job
 * excerpts muted with a link to their thread, and "N replies" / "Reply in
 * thread" links. Remote rows carry no reactions or receipts, so none show.
 */

import { createContext, useContext, useState, type MouseEvent } from 'react';
import {
  ChevronRight, CircleCheck, CircleHelp, CircleX, CornerDownRight, ListChecks, MessageSquareReply, MessageSquareText, User,
} from 'lucide-react';
import { MarkdownText } from '@gian/chat-ui';
import type { BotsReadResult, RemoteBot } from '@gian/remote-protocol';
import { botsState } from '../../controller/bots.js';
import { channelRowAuthor, sameLocalDay, type RemoteAnyRow, type RemoteChannelRow, type RemoteThreadRow } from '../../controller/channel.js';
import { mutationsEnabled } from '../../controller/types.js';
import { useT } from '../../i18n/index.js';
import { useRemoteActions, useRemoteState } from '../controller-context.js';
import { BotAvatar } from '../bots.js';
import { formatClock } from '../format.js';

export interface OpenThread { rootId: string; focusEntryId?: string; returnFocus?: HTMLElement | null }

export interface ChannelEnv {
  bot: RemoteBot;
  detail: BotsReadResult | undefined;
  /** Root titles by id for backlinks (job titles, message leads). */
  titles: Map<string, string>;
  activeRootId: string | null;
  openThread: (open: OpenThread) => void;
  /** Pending native approvals exist for the bot's conversation. */
  approvalsBelow: boolean;
}

export const ChannelEnvContext = createContext<ChannelEnv | null>(null);

export function useChannelEnv(): ChannelEnv {
  const env = useContext(ChannelEnvContext);
  if (!env) throw new Error('ChannelEnvContext is missing');
  return env;
}

type Summary = { reply_count: number; new_count: number; question_count: number; question_entry_id?: string };
type Job = Extract<RemoteChannelRow, { kind: 'job' }>;
type Question = Extract<RemoteChannelRow | RemoteThreadRow, { kind: 'question' }>;

/** "Today", "Yesterday", else the date. */
export function DaySeparator({ at, now = Date.now() }: { at: number; now?: number }) {
  const t = useT();
  const label = sameLocalDay(at, now) ? t('channel.day.today')
    : sameLocalDay(at, now - 86_400_000) ? t('channel.day.yesterday')
      : new Date(at).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric',
        ...(new Date(at).getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }) });
  return <div className="rw-ch-day" role="separator"><span>{label}</span></div>;
}

function OwnerAvatar({ size }: { size: number }) {
  return <span className="rw-ch-owner" style={{ width: size, height: size }} aria-hidden="true"><User size={Math.round(size * 0.6)} /></span>;
}

function Avatar({ row, size }: { row: RemoteAnyRow; size: number }) {
  const env = useChannelEnv();
  return channelRowAuthor(row) === 'owner' ? <OwnerAvatar size={size} /> : <BotAvatar bot={env.bot} size={size} />;
}

function Header({ row }: { row: RemoteAnyRow }) {
  const t = useT();
  const env = useChannelEnv();
  const owner = channelRowAuthor(row) === 'owner';
  return (
    <div className="rw-ch-hd">
      <b>{owner ? t('channel.you') : env.bot.name}</b>
      {!owner && <span className="rw-ch-tag">{t('channel.botTag')}</span>}
      <time dateTime={new Date(row.created_at).toISOString()}>{formatClock(row.created_at)}</time>
    </div>
  );
}

/** "N replies · 1 question · 2 new" or "Reply in thread"; opens the thread. */
function ThreadLink({ rootId, summary }: { rootId: string; summary: Summary }) {
  const t = useT();
  const env = useChannelEnv();
  const replies = summary.reply_count;
  const open = (event: MouseEvent<HTMLButtonElement>, focusEntryId?: string) =>
    env.openThread({ rootId, ...(focusEntryId ? { focusEntryId } : {}), returnFocus: event.currentTarget });
  return (
    <div className="rw-ch-tl">
      <button type="button" className="rw-ch-threadlink" data-testid={`thread-link-${rootId}`}
        aria-current={env.activeRootId === rootId ? 'true' : undefined} onClick={event => open(event)}>
        {replies === 0 ? <MessageSquareReply size={14} aria-hidden /> : <MessageSquareText size={14} aria-hidden />}
        {replies === 0 ? t('channel.replyInThread') : t(replies === 1 ? 'channel.replies.one' : 'channel.replies.many', { n: replies })}
      </button>
      {summary.question_count > 0 && summary.question_entry_id && (
        <button type="button" className="rw-ch-qchip" onClick={event => open(event, summary.question_entry_id)}>
          <CircleHelp size={13} aria-hidden />
          {t(summary.question_count === 1 ? 'channel.questions.one' : 'channel.questions.many', { n: summary.question_count })}
        </button>
      )}
      {summary.new_count > 0 && <span className="rw-ch-new">{t('channel.new', { n: summary.new_count })}</span>}
    </div>
  );
}

const TERMINAL = new Set(['done', 'failed', 'cancelled']);
function tone(state: Job['state']): string {
  return state === 'working' ? 'work' : state === 'needs_you' ? 'need' : state === 'done' ? 'done' : state === 'failed' ? 'fail' : 'idle';
}

/** One card per job, updated in place; the card and its footer open the thread. */
export function JobCard({ card, inThread = false }: { card: Job | Extract<RemoteThreadRow | RemoteChannelRow, { kind: 'job' }>; inThread?: boolean }) {
  const t = useT();
  const env = useChannelEnv();
  const terminal = TERMINAL.has(card.state);
  const selected = env.activeRootId === card.id && !inThread;
  const open = (event: MouseEvent<HTMLElement>, focusEntryId?: string) => {
    if ((event.target as Element).closest('a')) return;
    if (inThread || window.getSelection()?.toString()) return;
    event.stopPropagation();
    const returnFocus = (event.currentTarget as HTMLElement).closest('.rw-ch-job')?.querySelector<HTMLElement>('.rw-ch-open') ?? null;
    env.openThread({ rootId: card.id, ...(focusEntryId ? { focusEntryId } : {}), returnFocus });
  };
  const stateLabel = t(`channel.job.state.${card.state}`);
  return (
    <article className={['rw-ch-job', terminal ? 'done' : '', card.state === 'failed' ? 'fail' : '', selected ? 'sel' : '', inThread ? 'root' : '']
      .filter(Boolean).join(' ')} data-state={card.state} data-testid={`job-card-${card.id}`}
      aria-label={`${card.title}, ${stateLabel}`} onClick={inThread ? undefined : event => open(event)}>
      <div className="rw-ch-j1">
        <span className="rw-ch-ji" aria-hidden>
          {card.state === 'done' ? <CircleCheck size={15} /> : card.state === 'failed' || card.state === 'cancelled' ? <CircleX size={15} /> : <ListChecks size={15} />}
        </span>
        <b><MarkdownText linksOnly>{card.title}</MarkdownText></b>
        <span className={`rw-ch-chip ${tone(card.state)}`} data-testid="job-state">{stateLabel}</span>
      </div>
      {card.step && (
        <div className="rw-ch-steps">
          <span className="rw-ch-bar" aria-hidden>
            {Array.from({ length: card.step.total }, (_, index) => (
              <i key={index} className={index + 1 < card.step!.index ? 'd' : index + 1 === card.step!.index ? 'c' : ''} />
            ))}
          </span>
          <span>{t('channel.job.step', { index: card.step.index, total: card.step.total, title: card.step.title })}</span>
        </div>
      )}
      {card.workers.length > 0 && (
        <div className="rw-ch-wk">
          {card.workers.map((worker, index) => (
            <span key={`${worker.name}-${index}`} className="rw-ch-wchip" data-state={worker.state}>
              <span className="rw-ch-wdot" aria-hidden />
              <span className="rw-ch-wname">{worker.name}</span>
              <span className="st">{t(`channel.worker.${worker.state}`)}</span>
            </span>
          ))}
        </div>
      )}
      {card.text && (
        <div className="rw-ch-last"><CornerDownRight size={13} aria-hidden /><span><MarkdownText linksOnly>{card.text}</MarkdownText></span></div>
      )}
      {!inThread && (
        <div className="rw-ch-jf">
          <span className="rep">
            {card.reply_count === 0 ? t('channel.job.noReplies')
              : t(card.reply_count === 1 ? 'channel.replies.one' : 'channel.replies.many', { n: card.reply_count })}
          </span>
          {card.new_count > 0 && <span className="rw-ch-new">{t('channel.new', { n: card.new_count })}</span>}
          {card.question_count > 0 && card.question_entry_id && (
            <button type="button" className="rw-ch-qchip" data-testid={`job-question-${card.id}`}
              onClick={event => open(event, card.question_entry_id)}>
              <CircleHelp size={13} aria-hidden />
              {t(card.question_count === 1 ? 'channel.questions.one' : 'channel.questions.many', { n: card.question_count })}
            </button>
          )}
          <button type="button" className="rw-ch-open" data-testid={`job-open-${card.id}`}
            aria-current={selected ? 'true' : undefined} onClick={event => open(event)}>
            <MessageSquareText size={14} aria-hidden />{t('channel.openThread')}<ChevronRight size={14} aria-hidden />
          </button>
        </div>
      )}
    </article>
  );
}

/** A question to the owner, answered at its origin with bots.answer. */
export function QuestionCard({ question }: { question: Question }) {
  const t = useT();
  const env = useChannelEnv();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const [text, setText] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  const askId = question.ask_id ?? null;
  const answering = askId ? botsState(state).answering[askId] : undefined;
  const online = mutationsEnabled(state.connection);
  const resolved = question.resolution ?? (answering?.phase === 'failed' ? null : sent);
  const busy = !online || answering?.phase === 'pending';
  const answer = (value: string) => {
    const trimmed = value.trim();
    if (!askId || !trimmed || busy) return;
    setSent(trimmed);
    setText('');
    actions.answerBotAsk?.(env.bot.id, askId, trimmed);
  };
  return (
    <div className={`rw-ch-q${resolved ? ' answered' : ''}`} role="group" aria-label={t('channel.question.label')}
      data-testid={`question-${question.id}`}>
      <div className="rw-ch-q-head">
        <CircleHelp size={14} aria-hidden />
        <span>{resolved ? t('channel.question.answered') : t('channel.question.label')}</span>
      </div>
      <div className="rw-ch-q-text"><MarkdownText>{question.text}</MarkdownText></div>
      {resolved ? (
        <div className="rw-ch-q-chose">
          {t(question.resolution ? 'channel.question.chose' : 'channel.question.sent', { answer: resolved })}
        </div>
      ) : askId ? (
        <>
          {question.options.length > 0 && (
            <div className="rw-ch-q-opts">
              {question.options.map(option => (
                <button key={option} type="button" className="btn xs secondary" disabled={busy} onClick={() => answer(option)}>{option}</button>
              ))}
            </div>
          )}
          <form className="rw-ch-q-form" onSubmit={event => { event.preventDefault(); answer(text); }}>
            <input className="rw-bot-ask-input" value={text} maxLength={8000} placeholder={t('channel.question.ownPlaceholder')}
              aria-label={t('channel.question.own')} onChange={event => setText(event.target.value)} />
            <button type="submit" className="btn xs primary" disabled={busy || !text.trim()}>{t('channel.question.send')}</button>
          </form>
          {answering?.phase === 'failed' && <div className="rw-bot-ask-error" role="alert">{answering.error || t('channel.question.failed')}</div>}
        </>
      ) : (
        <>
          {question.options.length > 0 && (
            <div className="rw-ch-q-opts" aria-hidden="true">
              {question.options.map(option => <span key={option} className="rw-ch-q-opt">{option}</span>)}
            </div>
          )}
          <p className="rw-ch-q-note">{t(env.approvalsBelow ? 'channel.question.approvalBelow' : 'channel.question.approvalMac')}</p>
        </>
      )}
    </div>
  );
}

/** Where a post came from: "Finished <job> · posted from its thread". */
function ViaLine({ row }: { row: Extract<RemoteChannelRow, { kind: 'excerpt' | 'mirror' }> }) {
  const t = useT();
  const env = useChannelEnv();
  const origin = row.origin;
  const title = origin ? env.titles.get(origin.root_id) ?? t('channel.itsThread') : null;
  const link = origin && title ? (
    <button type="button" onClick={event => env.openThread({ rootId: origin.root_id, focusEntryId: origin.entry_id, returnFocus: event.currentTarget })}>
      {title}
    </button>
  ) : null;
  if (row.kind === 'mirror') {
    return <div className="rw-ch-via"><CornerDownRight size={13} aria-hidden /><span>{t('channel.mirror.from')}</span>{link}</div>;
  }
  const word = row.outcome === 'done' ? 'channel.excerpt.finished' : row.outcome === 'failed' ? 'channel.excerpt.failed' : 'channel.excerpt.closed';
  return (
    <div className="rw-ch-via fin" data-outcome={row.outcome}>
      {row.outcome === 'done' ? <CircleCheck size={13} aria-hidden /> : <CircleX size={13} aria-hidden />}
      <span>{t(word)}</span>
      {link}
      <span className="rw-ch-via-sub">· {t('channel.excerpt.posted')}</span>
    </div>
  );
}

/** A Worker or bot line in a job thread: compact and muted. */
function TimelineLine({ row }: { row: Extract<RemoteThreadRow, { kind: 'timeline' }> }) {
  return (
    <div className="rw-ch-sys" data-entry-id={row.id} data-testid={`row-${row.id}`}>
      <span className="rw-ch-sys-dot" aria-hidden />
      <span className="x"><MarkdownText linksOnly>{row.text}</MarkdownText></span>
      <time dateTime={new Date(row.created_at).toISOString()}>{formatClock(row.created_at)}</time>
    </div>
  );
}

/** One row of the channel or of a thread. */
export function ChannelRowView({ row, continued, inThread = false, flash = false }: {
  row: RemoteAnyRow; continued: boolean; inThread?: boolean; flash?: boolean;
}) {
  const t = useT();
  if (row.kind === 'timeline') return <TimelineLine row={row} />;
  const quiet = row.kind === 'excerpt' || row.kind === 'result';
  // A root links to its thread; posts from a thread link back in their via line.
  const rootId = !inThread && (row.kind === 'message' || row.kind === 'question') ? row.id : null;
  const className = ['rw-ch-msg', continued ? 'cont' : '', quiet ? 'fin' : '', flash ? 'flash' : '',
    channelRowAuthor(row) === 'owner' ? 'me' : ''].filter(Boolean).join(' ');
  return (
    <div className={className} data-entry-id={row.id} data-kind={row.kind} data-testid={`row-${row.id}`}>
      <div className="rw-ch-gut">
        {continued
          ? <time className="rw-ch-ctm" dateTime={new Date(row.created_at).toISOString()}>{formatClock(row.created_at)}</time>
          : <Avatar row={row} size={inThread ? 26 : 32} />}
      </div>
      <div className="rw-ch-main">
        {(row.kind === 'excerpt' || row.kind === 'mirror') && <ViaLine row={row} />}
        {row.kind === 'result' && (
          <div className="rw-ch-via fin" data-outcome={row.outcome}>
            {row.outcome === 'done' ? <CircleCheck size={13} aria-hidden /> : <CircleX size={13} aria-hidden />}
            <span>{t(row.outcome === 'done' ? 'channel.result.finished' : row.outcome === 'failed' ? 'channel.result.failed' : 'channel.result.closed')}</span>
          </div>
        )}
        {!continued && <Header row={row} />}
        {row.kind === 'job' ? <JobCard card={row} inThread={inThread} />
          : row.kind === 'question' ? <QuestionCard question={row} />
            // The session transcript's Markdown classes: @gian/chat-ui styles the body (t076-md).
            : row.text ? <div className="rw-ch-bd msg-text md"><MarkdownText>{row.text}</MarkdownText></div> : null}
        {rootId && 'reply_count' in row && <ThreadLink rootId={rootId} summary={row} />}
      </div>
    </div>
  );
}
