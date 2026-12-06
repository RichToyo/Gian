import { useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowDown } from 'lucide-react';
import { useT } from '../i18n/index.js';
import '../styles/back-to-bottom.css';

/** How far above the bottom the reader must be before the button shows. */
const AWAY_PX = 120;

/**
 * Back to the latest message (0.7.0, owner 2026-12-03): nothing sits above
 * the composer; while the reader is scrolled up, a round button floats over
 * the bottom of the conversation and slides away again at the bottom. When
 * new messages arrive meanwhile it says so.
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

  const label = fresh ? t('transcript.backToBottom.new') : t('transcript.backToBottom');
  return (
    <div className="back-to-bottom-anchor" aria-hidden={!away}>
      <button
        type="button"
        className={`back-to-bottom${away ? ' shown' : ''}${fresh ? ' fresh' : ''}`}
        data-testid="back-to-bottom"
        tabIndex={away ? 0 : -1}
        title={label}
        aria-label={label}
        onClick={() => {
          const element = scrollRef.current;
          element?.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
        }}
      >
        {fresh && <span className="back-to-bottom-label">{t('transcript.backToBottom.new')}</span>}
        <ArrowDown aria-hidden />
      </button>
    </div>
  );
}
