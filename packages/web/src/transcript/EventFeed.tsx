import { useLayoutEffect, useRef } from 'react';
import { EventRow } from '@gian/chat-ui';
import type { TranscriptItem } from '../types.js';
import { transcriptItemIdentity } from './identity.js';

/**
 * The panel-2 event feed (2026-08-24): the event box expanded into
 * ChatContextPanel. Same live projection as the box, rendered as full-width
 * rows that expand IN PLACE (`.trow-detail` below the row, same grammar as
 * the transcript's level-2 rows) — no navigation to a separate detail
 * view, no extra layer. Every row has SOME detail: the structured payload
 * when one exists, otherwise the raw-item JSON dump. Resolved approval
 * lines stay static (they already are the full record).
 *
 * `anchorId` (2026-08-29): a transcript item identity the feed locates
 * after render — the row opens in place, scrolls into view, and flashes once
 * (`.trow.is-anchor-flash`, ~1.6s × 2). The turn work block sets it when a
 * preview row is clicked.
 */
export function EventFeed({
  items,
  anchorId,
  anchorRequest,
}: {
  items: TranscriptItem[];
  anchorId?: string;
  /** Stable for live feed updates, new for each Panel-2 navigation request. */
  anchorRequest?: object;
}) {
  const rowsRef = useRef(new Map<string, HTMLElement>());
  useLayoutEffect(() => {
    if (!anchorId) return;
    const el = rowsRef.current.get(anchorId);
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    el.classList.add('is-anchor-flash');
    const timer = window.setTimeout(() => el.classList.remove('is-anchor-flash'), 3_400);
    return () => {
      window.clearTimeout(timer);
      el.classList.remove('is-anchor-flash');
    };
  }, [anchorId, anchorRequest]);
  return (
    <section className="chat-context-feed" data-testid="chat-event-feed">
      {items.map(item => {
        const id = transcriptItemIdentity(item);
        return (
          <EventFeedRow
            key={id}
            item={item}
            autoOpen={id === anchorId}
            autoOpenRequest={id === anchorId ? (anchorRequest ?? anchorId) : undefined}
            rowRef={(el) => {
              if (el) rowsRef.current.set(id, el);
              else rowsRef.current.delete(id);
            }}
          />
        );
      })}
    </section>
  );
}

/** The feed's row is the shared in-place row from `@gian/chat-ui`. */
export function EventFeedRow(props: Parameters<typeof EventRow>[0]) {
  return <EventRow {...props} />;
}
