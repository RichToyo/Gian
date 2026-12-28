/**
 * What a timeline or a thread shows while it is open at older messages
 * (page-window.ts): the next page at the end of the list, and a line above
 * the composer that says so and leads back to the latest.
 */
import { useT } from '../i18n/index.js';
import type { PageWindow } from './page-window.js';
import { Alert, Button } from '../ui/index.js';

/** "Show later messages", while there is a later page to read. */
export function LaterRow({ window, replies = false }: { window: Pick<PageWindow<unknown>, 'page' | 'later' | 'readLater'>; replies?: boolean }) {
  const t = useT();
  if (!(window.page as { newerCursor?: string | null } | null)?.newerCursor) return null;
  return (
    <div className="cv-earlier-row cv-later-row">
      <Button size="sm" data-testid={replies ? 'thread-later' : 'history-later'} busy={window.later === 'loading'} onClick={window.readLater}>
        {t(window.later === 'loading' ? 'im.older.loading' : replies ? 'im.older.laterReplies' : 'im.older.later')}
      </Button>
      {window.later === 'failed' && <Alert small tone="danger">{t('im.older.laterFailed')}</Alert>}
    </div>
  );
}

/** "You’re looking at older messages": and the way back to the latest. */
export function OlderNote({ onLatest, replies = false }: { onLatest: () => void; replies?: boolean }) {
  const t = useT();
  return (
    <div className="cv-older-note" role="status" data-testid={replies ? 'thread-older-note' : 'history-older-note'}>
      <span>{t(replies ? 'im.older.noteReplies' : 'im.older.note')}</span>
      <Button size="sm" data-testid={replies ? 'thread-latest' : 'history-latest'} onClick={onLatest}>{t('im.older.latest')}</Button>
    </div>
  );
}
