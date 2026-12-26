/**
 * The outbox rows at the end of an IM timeline or thread (v0.8.2 im.md §10):
 * your messages the Host has not taken yet, drawn like your other rows.
 *
 * - Sending: the body at 60 % with a small clock after it ("Sending").
 * - Failed: the body as usual, then a red "Not sent" line with Retry · Edit
 *   · Delete. Retry sends the same message again (same client key); Edit
 *   puts it back into the composer; Delete removes it with an Undo toast.
 *   The reason is the line's tooltip. No toast for the failure itself.
 *
 * Rows group like the timeline (thread-model.ts, Q14): one header for your
 * run of messages, continuation rows show their time in the gutter.
 */
import { Clock } from 'lucide-react';
import { formatTime, MarkdownText } from '@gian/chat-ui';
import { OwnerAvatar } from '../bots/channel/avatars.js';
import { useT } from '../i18n/index.js';
import './im-composer.css';
import { paneToast } from '../feedback.js';
import type { ScopeComposer } from '../conversations/scope-memory.js';
import { restoreOutboxItem, type ImOutbox, type OutboxItem } from './outbox.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** The 5-minute grouping window (im.md §6, Q14). */
const GROUP_MS = 5 * 60_000;

const partCount = (item: OutboxItem) => item.send.parts.uploads.length + item.send.parts.pastes.length + item.send.parts.paths.length;

/** Puts a failed send back into the composer (Edit): another send, new key. */
export function refill(composer: ScopeComposer, item: OutboxItem, nameOf?: (botId: string) => string | null): void {
  const { text, also, parts, mentionedBotIds } = item.send;
  const shown = composer.latest().text;
  composer.edit({ text: shown.trim() ? `${shown.replace(/\s+$/, '')}\n${text}` : text, also });
  if (parts.uploads.length + parts.pastes.length + parts.paths.length > 0) {
    composer.editParts(current => ({
      uploads: [...current.uploads, ...parts.uploads],
      pastes: [...current.pastes, ...parts.pastes],
      paths: [...current.paths, ...parts.paths],
    }));
  }
  for (const botId of mentionedBotIds) {
    const name = nameOf?.(botId);
    if (name) composer.mention(botId, name);
  }
}

export function ImOutboxRows({ outbox, composer, where, continues = null, nameOf, testId = 'outbox', className = '' }: {
  outbox: ImOutbox;
  /** The scope's composer (Edit puts the message back into it). */
  composer: ScopeComposer;
  /** The pane that shows the Undo toast (the conversation's channel ID). */
  where: string;
  /** When your last delivered message in this scope was sent (ms), if it was the last row: the first outbox row continues it. */
  continues?: number | null;
  nameOf?: (botId: string) => string | null;
  testId?: string;
  /** The timeline's column class (`cv-rows`), so the rows line up with it. */
  className?: string;
}) {
  const t = useT();
  if (outbox.items.length === 0) return null;
  const focusComposer = (from: HTMLElement) => {
    const pane = from.closest('.cv-col, .cv-pane-body, .cv-thread-dock, .cv-thread-drawer') ?? from.ownerDocument;
    pane.querySelector<HTMLElement>('.im-composer [contenteditable="true"], .im-composer textarea')?.focus();
  };
  let previous = continues;
  return (
    <div className={`imc-outbox${className ? ` ${className}` : ''}`} data-testid={testId}>
      {outbox.items.map(item => {
        const grouped = previous !== null && item.at - previous >= 0 && item.at - previous < GROUP_MS;
        previous = item.at;
        const time = <time dateTime={new Date(item.at).toISOString()}>{formatTime(item.at)}</time>;
        const count = partCount(item);
        const sending = item.state === 'sending';
        return (
          <article key={item.id} className="cv-msg imc-out" data-author="owner" data-outbox={item.state}
                   data-continued={grouped ? 'true' : undefined} data-testid={`${testId}-${item.id}`}>
            <div className="cv-gut">
              {grouped ? <span className="cv-gut-time">{time}</span> : <OwnerAvatar size={32} />}
            </div>
            <div className="cv-main">
              {grouped ? <span className="visually-hidden">{t('channel.you')}</span> : (
                <header className="cv-hd"><b>{t('channel.you')}</b>{time}</header>
              )}
              <div className="cv-bd msg-text md imc-out-body">
                <span className="imc-out-text"><MarkdownText softBreaks>{item.send.text}</MarkdownText></span>
                {sending && (
                  <span className="imc-out-clock" role="img" aria-label={t('imComposer.outbox.sending')} title={t('imComposer.outbox.sending')}
                        data-testid={`${testId}-sending-${item.id}`}><Clock aria-hidden /></span>
                )}
              </div>
              {count > 0 && (
                <p className="imc-out-parts">{count === 1 ? t('imComposer.outbox.parts.one') : fill(t('imComposer.outbox.parts.many'), { n: count })}</p>
              )}
              {item.state === 'failed' && (
                <div className="imc-out-fail" role="alert" title={item.error ?? undefined} data-testid={`${testId}-failed-${item.id}`}>
                  <i className="imc-out-dot" aria-hidden />
                  <span className="imc-out-label">{t('imComposer.outbox.notSent')}</span>
                  <button type="button" className="imc-out-btn" data-testid={`${testId}-retry-${item.id}`}
                          onClick={() => { void outbox.retry(item.id); }}>{t('imComposer.outbox.retry')}</button>
                  <button type="button" className="imc-out-btn" data-testid={`${testId}-edit-${item.id}`}
                          onClick={event => {
                            const from = event.currentTarget;
                            const taken = outbox.take(item.id);
                            if (!taken) return;
                            refill(composer, taken, nameOf);
                            focusComposer(from);
                          }}>{t('imComposer.outbox.edit')}</button>
                  <button type="button" className="imc-out-btn" data-testid={`${testId}-delete-${item.id}`}
                          onClick={() => {
                            const taken = outbox.take(item.id);
                            if (!taken) return;
                            paneToast({ where, message: t('imComposer.outbox.deleted'), undo: () => restoreOutboxItem(taken), testId: 'im-toast' });
                          }}>{t('imComposer.outbox.delete')}</button>
                </div>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
