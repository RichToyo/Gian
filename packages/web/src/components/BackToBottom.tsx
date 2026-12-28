import { useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowDown } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { tip } from '../ui/index.js';
import '../styles/message-row.css';

/** How far above the bottom the reader must be before the button shows. */
const AWAY_PX = 120;

/**
 * Back to the latest message (0.7.0, owner 2026-12-03), as in IM: a pill over
 * the end of the conversation, only while the reader is away from it. When
 * something new came meanwhile it says so.
 */
export function BackToBottom({
  scrollRef,
  contentKey,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  /** Changes when the conversation grows (the last item's id or text). */
  contentKey: string;
}) {
  const t = useT();
  const [away, setAway] = useState(false);
  const [fresh, setFresh] = useState(false);
  const lastKey = useRef(contentKey);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
      const nowAway = distance > AWAY_PX;
      setAway(nowAway);
      if (!nowAway) setFresh(false);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(measure); };
    element.addEventListener('scroll', onScroll, { passive: true });
    const observer = new ResizeObserver(onScroll);
    observer.observe(element);
    measure();
    return () => {
      element.removeEventListener('scroll', onScroll);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scrollRef]);

  useEffect(() => {
    if (lastKey.current === contentKey) return;
    lastKey.current = contentKey;
    if (away) setFresh(true);
  }, [contentKey, away]);

  if (!away) return null;
  const label = fresh ? t('transcript.backToBottom.new') : t('transcript.backToBottom');
  return (
    <button
      type="button"
      className={fresh ? 'cv-pill cv-pill-new' : 'cv-pill cv-pill-down'}
      data-testid="back-to-bottom"
      {...(fresh ? {} : tip(label))}
      aria-label={label}
      onClick={() => {
        const element = scrollRef.current;
        element?.scrollTo({ top: element.scrollHeight });
      }}
    >
      {fresh && label}
      <ArrowDown aria-hidden />
    </button>
  );
}
