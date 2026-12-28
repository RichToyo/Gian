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
import { MarkdownText, MESSAGE_FACE, MessageRow } from '@gian/chat-ui';
import { OwnerAvatar } from '../bots/channel/avatars.js';
import { useT } from '../i18n/index.js';
import './im-composer.css';
import { paneToast } from '../feedback.js';
import { readDraft, writeDraft } from '../conversations/scope-memory.js';
import { INTERRUPTED } from '../conversations/kept-drafts.js';
import { restoreOutboxItem, type ImOutbox, type OutboxItem } from './outbox.js';
import { named, Status, tip, Button } from '../ui/index.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** The 5-minute grouping window (im.md §6, Q14). */
const GROUP_MS = 5 * 60_000;

const partCount = (item: OutboxItem) => item.send.parts.uploads.length + item.send.parts.pastes.length + item.send.parts.paths.length;

/** Puts a failed send back into its composer (Edit), behind what is written there: another send, new key. */
export function refill(scope: string, { send }: OutboxItem): void {
  const draft = readDraft(scope);
  writeDraft(scope, {
    ...draft, key: null, also: send.also,
    text: draft.text.trim() ? `${draft.text.trimEnd()}\n${send.text}` : send.text,
    parts: { uploads: [...draft.parts.uploads, ...send.parts.uploads], pastes: [...draft.parts.pastes, ...send.parts.pastes], paths: [...draft.parts.paths, ...send.parts.paths] },
    mentionedBotIds: [...new Set([...draft.mentionedBotIds, ...send.mentionedBotIds])],
  });
}

export function ImOutboxRows({ outbox, scope, where, continues = null, testId = 'outbox', className = '' }: {
  outbox: ImOutbox;
  /** Whose draft Edit puts the message back into. */
  scope: string;
  /** The pane that shows the Undo toast (the conversation's channel ID). */
  where: string;
  /** When your last delivered message in this scope was sent (ms), if it was the last row: the first outbox row continues it. */
  continues?: number | null;
  testId?: string;
  /** The timeline's column class (`cv-rows`), so the rows line up with it. */
  className?: string;
}) {
  const t = useT();
  if (outbox.items.length === 0) return null;
  const focusComposer = (from: HTMLElement) => {
    const pane = from.closest('.cv-col, .cv-pane-body, .cv-thread-dock, .cv-thread-drawer') ?? from.ownerDocument;
    pane.querySelector<HTMLElement>('.cv-composer [contenteditable="true"]')?.focus();
  };
  let previous = continues;
  return (
    <div className={`imc-outbox${className ? ` ${className}` : ''}`} data-testid={testId}>
      {outbox.items.map(item => {
        const grouped = previous !== null && item.at - previous >= 0 && item.at - previous < GROUP_MS;
        previous = item.at;
        const count = partCount(item);
        const sending = item.state === 'sending';
        return (
          <MessageRow key={item.id} className="imc-out" data-author="owner" data-outbox={item.state} data-testid={`${testId}-${item.id}`}
                      face={<OwnerAvatar size={MESSAGE_FACE} />} name={<b>{t('channel.you')}</b>} spoken={t('channel.you')} at={item.at} continued={grouped}>
            <div className="cv-bd msg-text md imc-out-body">
              <span className="imc-out-text"><MarkdownText softBreaks>{item.send.text}</MarkdownText></span>
              {sending && (
                <span className="imc-out-clock" role="img" {...named(t('imComposer.outbox.sending'))}
                      data-testid={`${testId}-sending-${item.id}`}><Clock aria-hidden /></span>
              )}
            </div>
            {count > 0 && (
              <p className="imc-out-parts">{count === 1 ? t('imComposer.outbox.parts.one') : fill(t('imComposer.outbox.parts.many'), { n: count })}</p>
            )}
            {item.state === 'failed' && (
              <div className="imc-out-fail" role="alert" {...tip(item.error === INTERRUPTED ? t('imComposer.interrupted') : item.error)} data-testid={`${testId}-failed-${item.id}`}>
                <Status state="failed" as="dot" beside small />
                <span className="imc-out-label">{t('imComposer.outbox.notSent')}</span>
                <Button size="sm" variant="ghost" data-testid={`${testId}-retry-${item.id}`} onClick={() => { void outbox.retry(item.id); }}>{t('imComposer.outbox.retry')}</Button>
                <Button size="sm" variant="ghost"
                  data-testid={`${testId}-edit-${item.id}`}
                  onClick={event => {
                          const from = event.currentTarget;
                          const taken = outbox.take(item.id);
                          if (!taken) return;
                          refill(scope, taken);
                          focusComposer(from);
                        }}>{t('imComposer.outbox.edit')}</Button>
                <Button size="sm" variant="ghost"
                  data-testid={`${testId}-delete-${item.id}`}
                  onClick={() => {
                          const taken = outbox.take(item.id);
                          if (!taken) return;
                          paneToast({ where, message: t('imComposer.outbox.deleted'), undo: () => restoreOutboxItem(taken), testId: 'im-toast' });
                        }}>{t('imComposer.outbox.delete')}</Button>
              </div>
            )}
          </MessageRow>
        );
      })}
    </div>
  );
}
