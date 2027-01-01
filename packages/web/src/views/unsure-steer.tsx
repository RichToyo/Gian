import { useState } from 'react';
import type { TranscriptExtra } from '@gian/chat-ui';
import { servedAttachmentUrl } from '../attachments.js';
import { useT } from '../i18n/index.js';
import { putBack } from '../operations/steer.js';
import type { SentWords } from '../session-outbox.js';
import { UserMessage } from '../transcript/items.js';
import type { MsgItem, QueueEntry } from '../types.js';

function UnsureStatus({ sent }: { sent: SentWords }) {
  const t = useT();
  const [looks, setLooks] = useState(false);
  return (
    <p className="cv-say" role="status" data-testid="steer-unsure">
      <span>{t(sent.waits ? 'steer.unsure.waits' : 'transcript.sendUnknown')}</span>
      {!sent.waits && (
        <button type="button" className="cv-retry" disabled={looks} onClick={() => { setLooks(true); void putBack(sent).finally(() => setLooks(false)); }}>
          {t('steer.unsure.putBack')}
        </button>
      )}
    </p>
  );
}

/** Words for a running answer of which nobody knows whether they arrived
 *  (operations/steer.ts), as the transcript shows an ordinary message like
 *  that. The Host may have put them in the queue: then they stand there. */
export function unsureSteers(outbox: readonly SentWords[], queue: readonly QueueEntry[], exec: MsgItem['exec']): TranscriptExtra[] {
  return outbox.filter(sent => sent.draft && sent.state === 'unsure' && !queue.some(entry => entry.text === sent.text)).map(sent => {
    const { document, attachments, contextItems } = sent.draft!;
    const item: MsgItem = {
      kind: 'user', id: `steer:${sent.id}`, text: sent.text, exec, ts: sent.at, turn: 0, pending: true,
      ...(attachments.length > 0 ? { attachments: attachments.map(({ name, mime, size, path }) => ({ name, mime, size, url: servedAttachmentUrl(sent.session, path) })) } : {}),
      ...(contextItems.length > 0 ? { contextItems } : {}),
      ...(document.segments.some(segment => segment.type !== 'text') ? { composerDocument: document } : {}),
    };
    return { id: item.id, afterTs: sent.at, author: 'user', node: place => <UserMessage item={item} sendStatus={<UnsureStatus sent={sent} />} {...place} /> };
  });
}
