import { useContext, useEffect, useState } from 'react';
import { Check, CirclePause, File as FileIcon, Pencil, X } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import { isNativeImageMime } from '../attachments.js';
import { useT } from '../i18n/index.js';
import { useQueueWithOverlays, useSessionOperationPending } from '../operations/use-operations.js';
import { ImageZoomContext } from '../transcript/items.js';
import type { QueueEntry } from '../types.js';
import { ContextCards } from './composer/context-cards.js';
import { InlineReferenceDocument } from './composer/InlineReferenceDocument.js';
import { HoldTab } from '../workbench/dirty-tabs.js';

/** Host-served URL for a queued attachment: the upload already lives in the
 *  per-session attachment store, so the queue drawer renders the same
 *  `/api/sessions/:id/attachments/:filename` endpoint the transcript uses. */
function attachmentUrl(sessionId: string, path: string): string {
  const filename = path.split('/').pop() ?? path;
  return `/api/sessions/${sessionId}/attachments/${filename}`;
}

/** The Host's reasons (host-go session/queue_runner.go), by how they start.
 *  A reason the web doesn't know gets a general sentence. */
const HOLD_REASONS: readonly (readonly [start: string, key: string])[] = [
  ['Waited since before the last start of Gian', 'queue.hold.old'],
  ['Gian doesn\'t know which conversation', 'queue.hold.noOrigin'],
  ['Gian doesn\'t know whether the agent got this message', 'queue.hold.unknown'],
  ['The agent didn\'t take this message', 'queue.hold.refused'],
  ['Waiting: the agent failed', 'queue.hold.failing'],
];

export function holdReasonKey(reason: string): string {
  return HOLD_REASONS.find(([start]) => reason.startsWith(start))?.[1] ?? 'queue.hold.other';
}

/** "Send now" sends every set-aside entry but one that may have arrived. */
function sendable(entry: QueueEntry): boolean {
  return !!entry.hold_reason && holdReasonKey(entry.hold_reason) !== 'queue.hold.unknown';
}

export function QueueList({
  sessionId,
  queue,
  onRemove,
  onUpdate,
  onClear,
  onSendNow,
  onSendHeld,
  readOnly = false,
}: {
  sessionId: string;
  queue: QueueEntry[];
  onRemove?: (queueId: string) => void;
  onUpdate?: (queueId: string, text: string) => void;
  onClear?: () => void;
  onSendNow?: () => void;
  /** Send now for entries that are set aside, while no turn is running. An
   *  agent that can't take a message during a turn can still start one. */
  onSendHeld?: () => void;
  readOnly?: boolean;
}) {
  const t = useT();
  const zoomImage = useContext(ImageZoomContext);
  /** Inline edit (2026-08-05): the row swaps to a textarea; Enter saves,
   *  Escape cancels. Position in the queue is kept (host `queue:update`). */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  // Rendered queue = canonical + the whole-array overlay (proposal §4.3):
  // add/update/remove/clear reflect immediately, the queue:updated broadcast
  // + operation:result settle, a failure reveals the canonical array again.
  const displayQueue = useQueueWithOverlays(sessionId, queue);
  // Pending queue.sendNow run: the button disables and duplicate dispatches
  // are blocked by the operation layer (⌘Enter included).
  const sendingNow = useSessionOperationPending(sessionId, 'queue.sendNow');
  useEffect(() => {
    if (!readOnly) return;
    setEditingId(null);
    setEditText('');
  }, [readOnly]);
  if (displayQueue.length === 0) return null;
  const heldSendable = displayQueue.some(sendable);
  const sendNow = onSendNow ?? (heldSendable ? onSendHeld : undefined);

  function startEdit(entry: QueueEntry) {
    setEditingId(entry.id);
    setEditText(entry.text);
  }

  function commitEdit() {
    if (!editingId) return;
    const next = editText.trim();
    const original = displayQueue.find(e => e.id === editingId);
    // Attachments-only entries have no text — an empty save keeps the old
    // text rather than blanking it (blank text + items is still sendable,
    // but never silently mutate on an accidental Enter).
    if (!readOnly && original && next && next !== original.text) onUpdate?.(editingId, next);
    setEditingId(null);
  }

  return (
    <div className="queue-drawer">
      <div className="qd-head">
        <span className="qd-title">{t('queue.title')}</span>
        <div className="qd-actions">
          {sendNow != null ? (
            <button className="btn xs secondary" onClick={sendNow} disabled={sendingNow}>
              {sendingNow ? t('queue.sending') : t('queue.sendNow')}
            </button>
          ) : null}
          {!readOnly ? (
            <button className="btn xs ghost" onClick={onClear}>
              {t('common.clear')}
            </button>
          ) : null}
        </div>
      </div>
      {heldSendable && sendNow != null && <p className="qd-note">{t('queue.hold.sendNow')}</p>}
      <div className="qd-body">
        {displayQueue.map((entry, i) => {
          const attachments = (entry.items ?? []).filter(
            item => item.type === 'localImage' || item.type === 'localFile',
          );
          return (
            <div key={entry.id} className="qd-item">
              <span className="qd-idx">{i + 1}</span>
              {editingId === entry.id && <HoldTab />}
              {editingId === entry.id && !readOnly ? (
                <textarea
                  className="qd-edit"
                  autoFocus
                  rows={Math.min(6, Math.max(1, editText.split('\n').length))}
                  value={editText}
                  onChange={e => setEditText(e.target.value)}
                  onKeyDown={e => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitEdit(); }
                    if (e.key === 'Escape') { e.preventDefault(); setEditingId(null); }
                  }}
                />
              ) : (
                <span className="qd-text-cell">
                  {entry.composer_document ? (
                    <InlineReferenceDocument
                      document={entry.composer_document}
                      contextItems={entry.context_items}
                      attachments={attachments.map(item => ({
                        name: item.name ?? item.path.split('/').pop() ?? '',
                        mime: item.mime,
                        size: item.size,
                        url: attachmentUrl(sessionId, item.path),
                      }))}
                      className="qd-text"
                      // Queued image preview: the chip popover's thumbnail
                      // opens the in-app lightbox, same as the plain thumbs
                      // below (2026-09-09 owner report: it was a no-op).
                      onAttachmentActivate={attachment => {
                        if (!zoomImage || !attachment.url || !isNativeImageMime(attachment.mime ?? '')) return false;
                        zoomImage(attachment.url, attachment.name);
                        return true;
                      }}
                    />
                  ) : (
                    <>
                      <ContextCards items={entry.context_items ?? []} className="queue-context-cards" />
                      {entry.text && <span className="qd-text" title={entry.text}>{entry.text}</span>}
                    </>
                  )}
                  {!entry.composer_document && attachments.length > 0 && (
                    <span className="qd-atts">
                      {attachments.map((item, j) => {
                        const url = attachmentUrl(sessionId, item.path);
                        const name = item.name ?? item.path.split('/').pop() ?? '';
                        return isNativeImageMime(item.mime ?? '') ? (
                          <button
                            key={j}
                            type="button"
                            className="qd-att-thumb"
                            title={name}
                            onClick={() => zoomImage?.(url, name)}
                          >
                            <img src={url} alt={name} />
                          </button>
                        ) : (
                          <span key={j} className="qd-att-file" title={name}>
                            <FileIcon size={ICON_SIZE_SMALL} aria-hidden />
                            {name}
                          </span>
                        );
                      })}
                    </span>
                  )}
                  {entry.hold_reason && (
                    <span className="qd-hold" title={entry.hold_reason}>
                      <CirclePause size={ICON_SIZE_SMALL} aria-hidden />
                      <span>{t(holdReasonKey(entry.hold_reason))}</span>
                    </span>
                  )}
                </span>
              )}
              {!readOnly ? (
                <div className="qd-item-act">
                  {editingId === entry.id ? (
                    <button
                      className="btn xs ghost icon"
                      onClick={commitEdit}
                      title={t('queue.save')}
                      aria-label={t('queue.save')}
                    >
                      <Check size={ICON_SIZE_SMALL} aria-hidden />
                    </button>
                  ) : !entry.composer_document ? (
                    <button
                      className="btn xs ghost icon"
                      onClick={() => startEdit(entry)}
                      title={t('queue.edit')}
                      aria-label={t('queue.edit')}
                    >
                      <Pencil size={ICON_SIZE_SMALL} aria-hidden />
                    </button>
                  ) : null}
                  <button
                    className="btn xs ghost icon"
                    onClick={() => onRemove?.(entry.id)}
                    title={t('queue.remove')}
                    aria-label={t('queue.remove')}
                  >
                    <X size={ICON_SIZE_SMALL} aria-hidden />
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
