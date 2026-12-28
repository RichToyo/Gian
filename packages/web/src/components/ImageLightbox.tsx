import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { enter, focusables, goBack, isOnTop, keepTrail, lastFocus, trailOf } from '../ui/dialog-stack.js';
import { named } from '../ui/index.js';

export interface ZoomImage {
  src: string;
  alt?: string;
}

/** The images around the one shown (the Search panel's Images). */
export interface ZoomGallery {
  /** Absent at that end. */
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  /** What it is, where it is among the others, and what can be done with it. */
  caption: ReactNode;
}

/**
 * In-page image preview overlay ("lightbox"). Replaces the old behavior of
 * opening image attachments in a new browser tab — clicking a thumbnail now
 * blows the image up over the current page. Dismisses on backdrop click, the
 * close button, or Escape. Rendered once at the App root; `image` drives
 * visibility (null = closed).
 *
 * v0.8.4: it takes the focus while it is open and gives it back. With a
 * `gallery` the arrow keys and two buttons go from image to image.
 */
export function ImageLightbox({
  image,
  onClose,
  gallery = null,
  returnTo,
}: {
  image: ZoomImage | null;
  onClose: () => void;
  gallery?: ZoomGallery | null;
  /** Where the focus goes in the end, when not back to where it was. */
  returnTo?: () => HTMLElement | null;
}) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef({ onClose, gallery, returnTo });
  latest.current = { onClose, gallery, returnTo };
  const [missing, setMissing] = useState<string | null>(null);
  const open = image !== null;

  useEffect(() => {
    if (!open) return;
    const frame = root.current!;
    const trail = trailOf(lastFocus());
    keepTrail(frame, trail);
    const leave = enter(frame);
    frame.focus({ preventScroll: true });
    function onKey(e: KeyboardEvent) {
      // A dialog over it (opened by one of its buttons) has the keys.
      if (!isOnTop(frame)) return;
      const { onClose: close, gallery: images } = latest.current;
      if (e.key === 'Escape') {
        // The panel or the page under it stays.
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === 'Tab') {
        const stops = focusables(frame);
        const at = stops.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        stops[(at + (e.shiftKey ? (at < 0 ? 0 : -1) : 1) + stops.length) % stops.length]?.focus();
        return;
      }
      const step = e.key === 'ArrowLeft' ? images?.onPrevious : e.key === 'ArrowRight' ? images?.onNext : undefined;
      if (!step || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      step();
    }
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      leave();
      const now = document.activeElement;
      if (now && now !== document.body && !frame.contains(now)) return;
      const to = latest.current.returnTo?.();
      if (to) to.focus({ preventScroll: true });
      else goBack(trail);
    };
  }, [open]);

  if (!image) return null;

  const step = (label: string, side: 'previous' | 'next', go: (() => void) | undefined) => (
    <button
      type="button"
      className={`img-lightbox-step ${side}`}
      {...named(label)}
      disabled={!go}
      onClick={event => { event.stopPropagation(); go?.(); }}
    >
      {side === 'previous' ? <ChevronLeft aria-hidden /> : <ChevronRight aria-hidden />}
    </button>
  );

  return createPortal(
    <div
      ref={root}
      className={`img-lightbox${gallery ? ' has-gallery' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={image.alt || t('common.close')}
      tabIndex={-1}
      onClick={onClose}
      // The page it was opened from is not under these keys.
      onKeyDown={event => event.stopPropagation()}
    >
      <button
        type="button"
        className="img-lightbox-close"
        {...named(t('common.close'))}
        onClick={onClose}
      >
        <X aria-hidden />
      </button>
      {gallery && step(t('lightbox.previous'), 'previous', gallery.onPrevious)}
      {/* Stop propagation so clicking the image itself doesn't dismiss. */}
      {missing === image.src ? (
        <p className="img-lightbox-missing" role="status" onClick={e => e.stopPropagation()}>{t('lightbox.missing')}</p>
      ) : (
        <img
          key={image.src}
          className="img-lightbox-img"
          src={image.src}
          alt={image.alt ?? ''}
          onClick={(e) => e.stopPropagation()}
          onError={() => setMissing(image.src)}
        />
      )}
      {gallery && step(t('lightbox.next'), 'next', gallery.onNext)}
      {gallery && <div className="img-lightbox-caption" onClick={e => e.stopPropagation()}>{gallery.caption}</div>}
    </div>,
    document.body,
  );
}
