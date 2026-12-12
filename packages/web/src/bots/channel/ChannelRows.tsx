/**
 * Rows of the bot channel and its threads (0.7.3): left-aligned for
 * everyone (avatar, name, time), the body through the shared Markdown
 * renderer, images through the app's image viewer, reactions as soft
 * signals, the bot's status reaction on the owner's sends, an always-visible
 * thread link and a hover/focus toolbar with a labelled "Reply in thread".
 */
import { SentAttachments } from '../../im-composer/SentAttachments.js';
import { isStoredPasteName } from '../../im-composer/model.js';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CircleCheck, CircleHelp, CircleX, CornerDownRight, FileText, Image as ImageIcon, MessageSquareReply,
  MessageSquareText, ShieldCheck, ShieldX, SmilePlus, ChevronRight,
} from 'lucide-react';
import { formatTime, ImageZoomContext, MarkdownText } from '@gian/chat-ui';
import { reactionEmojiSchema, type ChannelReaction } from '@gian/shared/bot-channel';
import { AgentLogo } from '../../components/AgentLogo.js';
import { BotAvatar } from '../../components/AssistantAvatar.js';
import { useT } from '../../i18n/index.js';
import { useChannelEnv } from './channel-context.js';
import { OwnerAvatar } from './avatars.js';
import {
  QUICK_REACTIONS, reactionChips, receiptEmoji, rowAuthor, toggleReaction,
  type AnyRow, type ChannelRow, type ThreadRow,
} from './channel-model.js';
import { BotJobCard } from './BotJobCard.js';
import { TurnActivityFold } from './TurnActivityFold.js';
import { QuestionCard } from './QuestionCard.js';
import { MessageCopyButton } from '../../conversations/MessageCopyButton.js';
import { ImMessageTranslateButton, ImMessageTranslation } from '../../translation/TranslationControls.js';
import { useImTranslationContext } from '../../translation/use-im-translation.js';

type Message = Extract<AnyRow, { kind: 'message' | 'reply' | 'mirror' }>;
type Summary = Extract<ChannelRow, { kind: 'message' }>['summary'];

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

function Avatar({ row, size }: { row: AnyRow; size: number }) {
  const { bot } = useChannelEnv();
  if (row.kind === 'timeline' && row.actor.kind === 'worker') {
    return <AgentLogo proxy={row.actor.agentKind} fallback={row.actor.name} size={size} />;
  }
  return rowAuthor(row) === 'owner' ? <OwnerAvatar size={size} /> : <BotAvatar bot={bot} size={size} />;
}

function Header({ row }: { row: AnyRow }) {
  const t = useT();
  const { bot } = useChannelEnv();
  const owner = rowAuthor(row) === 'owner';
  return (
    <div className="bc-hd">
      <b>{owner ? t('channel.you') : bot.name}</b>
      {!owner && <span className="bc-tag">{t('channel.botTag')}</span>}
      <time dateTime={new Date(row.createdAt).toISOString()}>{formatTime(row.createdAt)}</time>
    </div>
  );
}

/** Images and files of a message, resolved through the adapter. */
export function Attachments({ attachments, entryId }: { attachments: Message['attachments']; entryId: string }) {
  const { adapter } = useChannelEnv();
  const zoom = useContext(ImageZoomContext);
  // A paste stored as a text attachment shows as a paste (SentAttachments).
  const shown = attachments.filter(attachment => !isStoredPasteName(attachment.name));
  if (shown.length === 0) return null;
  return (
    <div className="bc-atts">
      {shown.map(attachment => {
        // Pictures only: the route serves images (a file has no URL).
        const url = attachment.kind === 'image' ? adapter.attachmentUrl(attachment.ref, entryId) : null;
        if (attachment.kind === 'image' && url) {
          return (
            <figure key={attachment.ref} className="bc-img">
              <button type="button" className="bc-img-open" onClick={() => zoom?.(url, attachment.name)}
                      aria-label={attachment.name}>
                <img src={url} alt={attachment.name} loading="lazy" />
              </button>
              <figcaption><ImageIcon aria-hidden /><span>{attachment.name}</span></figcaption>
            </figure>
          );
        }
        return (
          <span key={attachment.ref} className="bc-file">
            {attachment.kind === 'image' ? <ImageIcon aria-hidden /> : <FileText aria-hidden />}
            {url ? <a href={url} target="_blank" rel="noreferrer">{attachment.name}</a> : <span>{attachment.name}</span>}
          </span>
        );
      })}
    </div>
  );
}

/** The emoji picker: the contract's emoji set and what reactions mean. */
function EmojiPicker({ onPick, onClose }: { onPick: (emoji: ChannelReaction['emoji']) => void; onClose: () => void }) {
  const t = useT();
  const { bot } = useChannelEnv();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onDown = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [onClose]);
  return (
    <div ref={ref} className="bc-picker" role="dialog" aria-label={t('channel.react.pick')}
         onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
      <div className="bc-picker-grid">
        {reactionEmojiSchema.options.map(emoji => (
          <button key={emoji} type="button" aria-label={emoji} onClick={() => { onPick(emoji); onClose(); }}>{emoji}</button>
        ))}
      </div>
      <p className="bc-picker-note">{fill(t('channel.react.note'), { bot: bot.name })}</p>
    </div>
  );
}

/** The canonical entry a reaction goes to (a mirror reacts on its origin). */
function reactionTarget(row: Message): string {
  return row.kind === 'mirror' ? row.originEntryId : row.id;
}

function useReact(row: Message) {
  const env = useChannelEnv();
  const target = reactionTarget(row);
  const current = env.reactions[target] ?? row.reactions;
  return {
    current,
    toggle: (emoji: ChannelReaction['emoji']) => {
      const on = !current.some(reaction => reaction.actorId === env.viewerActorId && reaction.emoji === emoji);
      env.setReactions(target, toggleReaction(current, env.viewerActorId, emoji));
      env.adapter.react(target, emoji, on)
        .then(result => env.setReactions(target, result.reactions))
        .catch(() => env.setReactions(target, null));
    },
  };
}

function Reactions({ row, picker, setPicker }: { row: Message; picker: boolean; setPicker: (open: boolean) => void }) {
  const t = useT();
  const env = useChannelEnv();
  const { current, toggle } = useReact(row);
  const chips = reactionChips(current, env.viewerActorId, env.bot.id);
  const receipt = row.author === 'owner' ? receiptEmoji(row.receipt) : null;
  if (chips.length === 0 && !receipt && !picker) return null;
  return (
    <div className="bc-rx">
      {receipt && (
        <span className="bc-rc bc-receipt" data-receipt={row.receipt}
              title={fill(t(`channel.receipt.${row.receipt}`), { bot: env.bot.name })}
              aria-label={fill(t(`channel.receipt.${row.receipt}`), { bot: env.bot.name })}>
          <BotAvatar bot={env.bot} size={14} />
          <span className="e" aria-hidden>{receipt}</span>
        </span>
      )}
      {chips.map(chip => {
        const head = fill(t(chip.mine ? 'channel.react.tipMineHead' : 'channel.react.tipHead'), { emoji: chip.emoji, n: chip.count });
        const body = fill(t(chip.mine ? 'channel.react.tipMine' : 'channel.react.tip'), { bot: env.bot.name });
        return (
          <button key={chip.emoji} type="button" className={`bc-rc${chip.mine ? ' mine' : ''}`}
                  aria-pressed={chip.mine} aria-label={`${chip.emoji} ${chip.count}. ${head}. ${body}`}
                  disabled={env.readOnly} onClick={() => toggle(chip.emoji as ChannelReaction['emoji'])}>
            <span className="e" aria-hidden>{chip.emoji}</span>
            <span aria-hidden>{chip.count}</span>
            <span className="bc-tip" aria-hidden><b>{head}</b><span>{body}</span></span>
          </button>
        );
      })}
      {!env.readOnly && (chips.length > 0 || receipt) && (
        <span className="bc-rx-add-wrap">
          <button type="button" className="bc-rx-add" aria-label={t('channel.react.add')} title={t('channel.react.add')}
                  aria-expanded={picker} onClick={() => setPicker(!picker)}>
            <SmilePlus aria-hidden />
          </button>
        </span>
      )}
    </div>
  );
}

/** "N replies · Last reply 09:03" or "Reply in thread", always visible. */
function ThreadLink({ rootId, summary, label, quiet = false }: {
  rootId: string;
  summary: Summary | null;
  label?: ReactNode;
  /** A read-styled post links back without "N new" or a question. */
  quiet?: boolean;
}) {
  const t = useT();
  const env = useChannelEnv();
  const replies = summary?.replyCount ?? 0;
  const open = (event: React.MouseEvent<HTMLButtonElement>, focusEntryId?: string) =>
    env.openThread({ rootId, ...(focusEntryId ? { focusEntryId } : {}), returnFocus: event.currentTarget });
  return (
    <div className="bc-tl" data-empty={replies === 0 ? 'true' : undefined}>
      <button type="button" className="bc-threadlink" data-testid={`thread-link-${rootId}`}
              aria-current={env.activeRootId === rootId ? 'true' : undefined} onClick={event => open(event)}>
        {replies === 0 ? <MessageSquareReply aria-hidden /> : <MessageSquareText aria-hidden />}
        {replies === 0 ? t('channel.replyInThread')
          : fill(t(replies === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: replies })}
      </button>
      {!quiet && summary && summary.questionCount > 0 && summary.questionEntryId && (
        <button type="button" className="bc-qchip" onClick={event => open(event, summary.questionEntryId!)}>
          <CircleHelp aria-hidden />
          {fill(t(summary.questionCount === 1 ? 'channel.questions.one' : 'channel.questions.many'), { n: summary.questionCount })}
        </button>
      )}
      {!quiet && summary && summary.newCount > 0 && (
        <span className="bc-nw">{fill(t('channel.new'), { n: summary.newCount })}</span>
      )}
      {label ? <span className="bc-tl-sub">{label}</span>
        : summary?.lastReplyAt && (quiet || summary.newCount === 0)
          ? <span className="bc-tl-sub">{fill(t('channel.lastReply'), { time: formatTime(summary.lastReplyAt) })}</span>
          : null}
      {replies > 0 && <span className="bc-tl-go" aria-hidden>{t('channel.openThread')}<ChevronRight /></span>}
    </div>
  );
}

function Toolbar({ row, text, rootId, onPicker, reactable }: {
  row: AnyRow;
  text: string;
  rootId: string | null;
  onPicker: () => void;
  reactable: Message | null;
}) {
  const t = useT();
  const env = useChannelEnv();
  const react = useReactOptional(reactable);
  const translation = useImTranslationContext();
  const canTranslate = Boolean(rowAuthor(row) !== 'owner' && text.trim() && translation?.ready);
  return (
    <div className="bc-tb" role="toolbar" aria-label={t('channel.toolbar')}>
      {react && !env.readOnly && QUICK_REACTIONS.map(emoji => (
        <button key={emoji} type="button" className="q" aria-label={fill(t('channel.react.with'), { emoji })}
                title={fill(t('channel.react.with'), { emoji })} onClick={() => react.toggle(emoji)}>
          {emoji}
        </button>
      ))}
      {react && !env.readOnly && (
        <>
          <button type="button" aria-label={t('channel.react.add')} title={t('channel.react.add')} onClick={onPicker}>
            <SmilePlus aria-hidden />
          </button>
          <span className="tsep" aria-hidden />
        </>
      )}
      {canTranslate && translation && (
        <ImMessageTranslateButton messageId={row.id} text={text} controller={translation} />
      )}
      {rootId && (
        <button type="button" className="lbl" data-testid={`toolbar-thread-${row.id}`}
                onClick={event => env.openThread({ rootId, returnFocus: event.currentTarget })}>
          <MessageSquareReply aria-hidden />{t('channel.replyInThread')}
        </button>
      )}
      {text.trim().length > 0 && (
        <MessageCopyButton entryId={row.id} text={text} onCopy={env.copy} />
      )}
    </div>
  );
}

function useReactOptional(row: Message | null) {
  const env = useChannelEnv();
  if (!row) return null;
  const target = reactionTarget(row);
  const current = env.reactions[target] ?? row.reactions;
  return {
    toggle: (emoji: ChannelReaction['emoji']) => {
      const on = !current.some(reaction => reaction.actorId === env.viewerActorId && reaction.emoji === emoji);
      env.setReactions(target, toggleReaction(current, env.viewerActorId, emoji));
      env.adapter.react(target, emoji, on)
        .then(result => env.setReactions(target, result.reactions))
        .catch(() => env.setReactions(target, null));
    },
  };
}

function FailNote({ row }: { row: Message }) {
  const t = useT();
  const env = useChannelEnv();
  const [busy, setBusy] = useState(false);
  if (row.author !== 'owner' || row.receipt !== 'failed') return null;
  const target = row.kind === 'mirror' ? row.originEntryId : row.id;
  return (
    <div className="bc-fail" role="status">
      <CircleX aria-hidden />
      <span>{row.receiptDetail ? fill(t('channel.failedWith'), { reason: row.receiptDetail }) : t('channel.failed')}</span>
      {!env.readOnly && (
        <button type="button" disabled={busy} onClick={() => {
          setBusy(true);
          env.adapter.retry(target, { clientKey: crypto.randomUUID(), expectedRevision: row.revision })
            .catch(() => undefined).finally(() => setBusy(false));
        }}>
          {busy ? t('channel.retrying') : t('channel.retry')}
        </button>
      )}
    </div>
  );
}

/** Where a post came from: "Finished <job> · posted from its thread". */
function ViaLine({ row }: { row: Extract<AnyRow, { kind: 'excerpt' | 'mirror' }> }) {
  const t = useT();
  const env = useChannelEnv();
  const open = (event: React.MouseEvent<HTMLButtonElement>) =>
    env.openThread({ rootId: row.originRootId, focusEntryId: row.originEntryId, returnFocus: event.currentTarget });
  if (row.kind === 'mirror') {
    return (
      <div className="bc-via">
        <CornerDownRight aria-hidden />
        <span>{t('channel.mirror.from')}</span>
        <button type="button" onClick={open}>{row.originTitle}</button>
      </div>
    );
  }
  const word = row.outcome === 'done' ? 'channel.excerpt.finished' : row.outcome === 'failed' ? 'channel.excerpt.failed' : 'channel.excerpt.closed';
  return (
    <div className={`bc-via fin`} data-outcome={row.outcome}>
      {row.outcome === 'done' ? <CircleCheck aria-hidden /> : <CircleX aria-hidden />}
      <span>{t(word)}</span>
      <button type="button" onClick={open}>{row.originTitle}</button>
      <span className="bc-via-sub">· {t('channel.excerpt.posted')}</span>
      <span className="bc-via-sub quiet">· {t('channel.excerpt.notUnread')}</span>
    </div>
  );
}

function timelineIcon(row: Extract<ThreadRow, { kind: 'timeline' }>) {
  if (row.event === 'decision') return row.tone === 'denied' ? <ShieldX aria-hidden /> : <ShieldCheck aria-hidden />;
  return null;
}

/** A Worker or bot line in a job thread: compact, like a system line. */
export function TimelineLine({ row }: { row: Extract<ThreadRow, { kind: 'timeline' }> }) {
  const env = useChannelEnv();
  const icon = timelineIcon(row);
  const openable = row.workerSessionId && env.openWorker;
  return (
    <div className="bc-sys" data-entry-id={row.id} data-tone={row.tone} data-event={row.event}>
      <span className="bc-gut">{icon ?? <Avatar row={row} size={16} />}</span>
      <span className="bc-ln">
        {openable
          ? <button type="button" className="bc-worker-link" onClick={() => env.openWorker!(row.workerSessionId!)}>{row.actor.name}</button>
          : <b>{row.actor.name}</b>}
        <span className="x"><MarkdownText linksOnly>{row.text}</MarkdownText></span>
        <time dateTime={new Date(row.createdAt).toISOString()}>{formatTime(row.createdAt)}</time>
      </span>
    </div>
  );
}

export interface RowProps {
  row: AnyRow;
  continued: boolean;
  /** In a thread pane: no thread link, smaller avatars. */
  inThread?: boolean;
  /** Summary of an excerpt or mirror's origin root, when it is loaded. */
  originSummary?: Summary | null;
  flash?: boolean;
}

/** One row of the channel or a thread. */
export function ChannelRowView({ row, continued, inThread = false, originSummary, flash }: RowProps) {
  const t = useT();
  const env = useChannelEnv();
  const translation = useImTranslationContext();
  const [picker, setPicker] = useState(false);
  const size = inThread ? 26 : 32;
  const message = row.kind === 'message' || row.kind === 'reply' || row.kind === 'mirror' ? row : null;
  // The thread a row's link and toolbar open: its own (a root), else its
  // origin's (a post from a thread). Rows inside a thread have none.
  const rootId = inThread ? null
    : row.kind === 'message' || row.kind === 'question' ? row.id
      : row.kind === 'excerpt' || row.kind === 'mirror' ? row.originRootId : null;
  const text = 'text' in row ? row.text : row.kind === 'job' ? row.title : '';
  const quiet = row.kind === 'excerpt' || row.kind === 'result';
  // The transcript message this row shows (conversation Find, tool history).
  const source = (row.kind === 'message' || row.kind === 'reply' || row.kind === 'result') ? row.source ?? null : null;
  const findId = source?.messageId ?? null;
  // Kept for the view's life: a root shows in the channel and its thread.
  useEffect(() => { if (findId && text) env.findTexts.set(findId, text); }, [env.findTexts, findId, text]);
  const fold = source && (row.kind === 'result' || (message?.author === 'bot' && row.kind !== 'mirror'));
  if (row.kind === 'timeline') return <TimelineLine row={row} />;
  const className = ['bc-msg', continued ? 'cont' : '', quiet ? 'fin' : '', flash ? 'flash' : '',
    picker ? 'menu-open' : '', rowAuthor(row) === 'owner' ? 'me' : ''].filter(Boolean).join(' ');
  return (
    <div className={className} data-entry-id={row.id} data-kind={row.kind} data-testid={`row-${row.id}`}>
      <div className="bc-gut">
        {continued
          ? <time className="bc-ctm" dateTime={new Date(row.createdAt).toISOString()}>{formatTime(row.createdAt)}</time>
          : <Avatar row={row} size={size} />}
      </div>
      <div className="bc-main">
        {(row.kind === 'excerpt' || row.kind === 'mirror') && <ViaLine row={row} />}
        {row.kind === 'result' && (
          <div className="bc-via fin" data-outcome={row.outcome}>
            {row.outcome === 'done' ? <CircleCheck aria-hidden /> : <CircleX aria-hidden />}
            <span>{t(row.outcome === 'done' ? 'channel.result.finished' : row.outcome === 'failed' ? 'channel.result.failed' : 'channel.result.closed')}</span>
            <span className="bc-via-sub quiet">· {t('channel.excerpt.notUnread')}</span>
          </div>
        )}
        {!continued && <Header row={row} />}
        {row.kind === 'job' ? (
          <BotJobCard card={row} />
        ) : row.kind === 'question' ? (
          <QuestionCard question={row} />
        ) : (
          <>
            {text && (
              <div className="bc-bd" {...(findId ? { 'data-find-source-id': findId } : {})}>
                <MarkdownText>{text}</MarkdownText>
              </div>
            )}
            {rowAuthor(row) !== 'owner' && translation && text.trim().length > 0 && (
              <ImMessageTranslation messageId={row.id} text={text} controller={translation} />
            )}
            {message && <Attachments attachments={message.attachments} entryId={message.id} />}
            {/* Folded pastes and paths sent from this window (images and files are above). */}
            {message && <SentAttachments entryId={message.id} attachments={message.attachments.filter(attachment => isStoredPasteName(attachment.name))}
                                         context={message.context_items ?? null} testId={`sent-context-${message.id}`} />}
            {fold && source && <TurnActivityFold source={source} result={row.kind === 'result'} />}
          </>
        )}
        {message && <FailNote row={message} />}
        {message && <Reactions row={message} picker={picker} setPicker={setPicker} />}
        {picker && message && (
          <EmojiPicker onClose={() => setPicker(false)} onPick={emoji => {
            const target = reactionTarget(message);
            const current = env.reactions[target] ?? message.reactions;
            const on = !current.some(reaction => reaction.actorId === env.viewerActorId && reaction.emoji === emoji);
            if (!on) return;
            env.setReactions(target, toggleReaction(current, env.viewerActorId, emoji));
            env.adapter.react(target, emoji, true).then(result => env.setReactions(target, result.reactions))
              .catch(() => env.setReactions(target, null));
          }} />
        )}
        {rootId && row.kind !== 'job' && (
          <ThreadLink
            rootId={rootId}
            summary={'summary' in row ? row.summary : originSummary ?? null}
            {...(row.kind === 'excerpt' || row.kind === 'mirror'
              ? { label: fill(t('channel.inThread'), { title: row.originTitle }), quiet: true } : {})}
          />
        )}
      </div>
      {row.kind !== 'job' && (
        <Toolbar row={row} text={text} rootId={rootId} reactable={env.readOnly ? null : message}
                 onPicker={() => setPicker(true)} />
      )}
    </div>
  );
}
