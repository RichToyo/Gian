/**
 * The one right pane of a page (v0.8.5): a thread, the members, the search, a
 * bot's tasks. It stands under the page's own header and tabs, from there to
 * the bottom, parted by one line: no card, no gap.
 *
 * - 40 % of the page wide, at least 300, and the messages keep 300. A width
 *   somebody dragged stays, for all it shows.
 * - A page too narrow for both (under about 690) shows the pane in the
 *   messages' place; one narrower still (a phone) in the place of everything,
 *   header and tabs too. Its body stays mounted, in its place in the tree,
 *   from one form to the other, and so does what it covers: unseen and out of
 *   reach (`inert`), but where it was.
 * - Its head: Back when it covers, or when it was opened from another thing in
 *   the pane; the title, what stands after it, and Close.
 *
 * The page is `.right-pane-page` (its header and tabs) around `.right-pane-host`
 * (`hostRef`: the main column and this pane, in a row).
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import type { KeyId } from '../shortcut-prefs.js';
import { goBack, lastFocus, trailOf } from '../ui/dialog-stack.js';
import { IconButton } from '../ui/index.js';
import { PaneResizeHandle, usePaneWidth } from './pane-resize.js';
import '../styles/right-pane.css';

/** Its share of the page, its narrowest, and what the messages keep. */
export const RIGHT_PANE_SHARE = 0.4;
export const RIGHT_PANE_MIN = 300;
export const RIGHT_PANE_MAIN_MIN = 300;
/** Narrower than this, the pane covers the messages; than that, everything. */
export const RIGHT_PANE_BESIDE = 690;
export const RIGHT_PANE_UNDER_HEAD = 480;
/** It goes back beside them this much later, so that it does not flip back
 *  and forth under a drag at that width. */
export const RIGHT_PANE_HYSTERESIS = 16;

/** Beside the messages, over them, or over the whole page. */
export type RightPaneForm = 'beside' | 'over' | 'page';

export function rightPaneForm(width: number, now: RightPaneForm = 'beside'): RightPaneForm {
  if (width <= 0) return 'beside';
  if (width >= RIGHT_PANE_BESIDE + (now === 'beside' ? 0 : RIGHT_PANE_HYSTERESIS)) return 'beside';
  return width >= RIGHT_PANE_UNDER_HEAD + (now === 'page' ? RIGHT_PANE_HYSTERESIS : 0) ? 'over' : 'page';
}

const widthOf = (host: RefObject<HTMLElement | null>) => {
  const element = host.current;
  return element ? Math.round(element.clientWidth || element.getBoundingClientRect().width) : 0;
};

/** The form the pane has on this page now, as the page's width changes. */
export function useRightPaneForm(hostRef: RefObject<HTMLElement | null>): RightPaneForm {
  const [form, setForm] = useState<RightPaneForm>('beside');
  useLayoutEffect(() => {
    const measure = () => setForm(now => rightPaneForm(widthOf(hostRef), now));
    measure();
    window.addEventListener('resize', measure);
    const observer = hostRef.current && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (hostRef.current) observer?.observe(hostRef.current);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [hostRef]);
  return form;
}

export interface RightPaneProps {
  hostRef: RefObject<HTMLElement | null>;
  /** From `useRightPaneForm` on the same host: the page marks what is covered. */
  form: RightPaneForm;
  /** Its width is kept as `gian.pane.width.<widthId>`: one for the page. */
  widthId: string;
  title: ReactNode;
  /** The pane's name for a screen reader; the title without one. */
  label?: string;
  /** After the title: the conversation a thread belongs to. */
  sub?: ReactNode;
  /** Before Close. */
  actions?: ReactNode;
  testId?: string;
  titleTestId?: string;
  closeTestId?: string;
  className?: string;
  /** Escape closes it, also from its own fields or (for forms) not from them. */
  escape?: 'always' | 'outside-fields';
  /** Back to what it was opened from. Without one, Back is there only while the
   *  pane covers the messages, and closes it. */
  back?: { label: string; onBack: () => void } | null;
  /** What Back says when it closes the pane. */
  coverLabel?: string;
  closeLabel?: string;
  closeCommand?: KeyId;
  onClose: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}

export function RightPane({ hostRef, form, widthId, title, label, sub, actions, testId, titleTestId, closeTestId, className, escape = 'outside-fields', back = null, coverLabel, closeLabel, closeCommand, onClose, headingRef, children }: RightPaneProps) {
  const t = useT();
  const width = usePaneWidth({
    id: widthId,
    min: RIGHT_PANE_MIN,
    defaultWidth: () => widthOf(hostRef) * RIGHT_PANE_SHARE,
    max: () => { const host = widthOf(hostRef); return host > 0 ? host - RIGHT_PANE_MAIN_MIN : Infinity; },
    target: hostRef,
    cssVar: '--right-pane-w',
  });
  const covers = form !== 'beside';
  const pane = useRef<HTMLElement>(null);
  // A page that opens with its pane has not got its own ref yet.
  useLayoutEffect(() => {
    const host = hostRef.current ?? pane.current?.parentElement;
    host?.style.setProperty('--right-pane-w', `${width.width}px`);
  }, [hostRef, width.width]);
  // Escape goes the way Close does. A menu, an edit or a dialog takes it first
  // (it prevents the default), and what the pane shows may have its own use.
  const closing = useRef(onClose);
  closing.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const from = event.target instanceof HTMLElement ? event.target : null;
      // In a dialog over the page, it is the dialog's: also in one the browser
      // closes by itself, which prevents nothing.
      const dialog = from?.closest('dialog, [role="dialog"], [role="alertdialog"]');
      if (dialog && !dialog.contains(pane.current)) return;
      // In the page beside this one, it is that page's.
      const page = from?.closest('.right-pane-page');
      if (page && !page.contains(pane.current)) return;
      if (escape === 'outside-fields' && from && pane.current?.contains(from) && from.closest('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault();
      closing.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [escape]);
  // Closed, the keyboard goes back to what opened it, on this page: a page that
  // is gone too has nothing to go back to.
  const [trail] = useState(() => { const all = trailOf(lastFocus()); return all.slice(0, all.findIndex(element => element.classList.contains('right-pane-page')) + 1); });
  useEffect(() => {
    const element = pane.current;
    return () => { if (element && !element.isConnected) goBack(trail); };
  }, [trail]);
  const way = back ?? (covers ? { label: coverLabel ?? t('rightPane.back'), onBack: onClose } : null);
  return (
    <>
      {!covers && <PaneResizeHandle control={width} scope={widthId} />}
      <aside ref={pane} className={`right-pane${className ? ` ${className}` : ''}`} data-form={form} data-testid={testId}
             aria-label={label ?? (typeof title === 'string' ? title : undefined)}>
        <header className="right-pane-head" data-testid={testId ? `${testId}-head` : undefined}>
          {way && <IconButton icon={<ChevronLeft />} label={way.label} data-testid="right-pane-back" onClick={way.onBack} />}
          <h2 ref={headingRef} tabIndex={-1} className="right-pane-title" data-testid={titleTestId ?? (testId ? `${testId}-title` : undefined)}>{title}</h2>
          {sub}
          <span className="right-pane-fill" />
          {actions}
          <IconButton icon={<X />} label={closeLabel ?? t('common.close')} command={closeCommand} data-testid={closeTestId ?? (testId ? `${testId}-close` : undefined)} onClick={onClose} />
        </header>
        {children}
      </aside>
    </>
  );
}
