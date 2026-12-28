import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, HTMLAttributes, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Button, IconButton } from './Button.js';
import { cx } from './cx.js';
import { enter, focusables, goBack, isOnTop, keepTrail, lastFocus, trailOf, type Trail } from './dialog-stack.js';
import { Alert } from './Notice.js';
import { watchTyped, type Typed } from './typed.js';

export interface DialogPanelProps extends Omit<HTMLAttributes<HTMLElement>, 'title' | 'onSubmit'> {
  title: ReactNode;
  description?: ReactNode;
  /** At the right: the harmless one first, then the main one (primary or
   *  danger). `is-apart` stands at the left. */
  footer?: ReactNode;
  /** `sm` for a question with nothing to fill in, else 580 px. */
  size?: 'sm' | 'md';
  /** Shows a close button in the header. */
  onClose?: () => void;
  /** It is a form: its main button is of the type "submit". */
  onSubmit?: () => void;
  /** It is being saved: everything in it is locked. The main button says so
   *  (`busy` there too). */
  busy?: boolean;
  /** Why it could not be saved. What was typed stays. */
  error?: ReactNode;
  errorTestId?: string;
  children?: ReactNode;
  titleId?: string;
  descriptionId?: string;
}

/** What scrolls between the title and the buttons, with a line where it is
 *  cut. */
function useCut(ref: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    const look = () => {
      const above = box.scrollTop > 0;
      const below = box.scrollTop + box.clientHeight < box.scrollHeight - 1;
      box.dataset.cut = `${above ? 'above ' : ''}${below ? 'below' : ''}`.trim();
    };
    look();
    box.addEventListener('scroll', look, { passive: true });
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(look);
    sizes?.observe(box);
    for (const child of box.children) sizes?.observe(child);
    return () => { box.removeEventListener('scroll', look); sizes?.disconnect(); };
  });
}

/** The dialog's surface on its own, without the veil and the keys. `Dialog`
 *  draws it; the gallery shows it inline. */
export function DialogPanel({
  title, description, footer, size = 'md', onClose, onSubmit, busy = false, error, errorTestId, children, className, titleId, descriptionId, ...rest
}: DialogPanelProps) {
  const t = useT();
  const autoTitle = useId();
  const autoDescription = useId();
  const scroll = useRef<HTMLDivElement>(null);
  useCut(scroll);
  const Panel = onSubmit ? 'form' : 'div';
  return (
    <Panel
      className={cx('ui-dialog', size === 'sm' && 'is-ask', className)}
      {...rest}
      // What is wrong is said in the dialog's own words, not in the system's bubble.
      {...(onSubmit && { noValidate: true, onSubmit: (event: FormEvent) => { event.preventDefault(); event.stopPropagation(); if (!busy) onSubmit(); } })}
    >
      <div className={cx('ui-dialog-head', onClose && 'has-close')}>
        <h2 className="ui-dialog-title" id={titleId ?? autoTitle}>{title}</h2>
        {onClose && <IconButton className="ui-dialog-close" label={t('ui.dialog.close')} icon={<X />} disabled={busy} onClick={onClose} />}
      </div>
      <fieldset className="ui-dialog-lock" disabled={busy}>
        {(description || children) && (
          <div className="ui-dialog-scroll" ref={scroll}>
            {description && <p className="ui-dialog-description" id={descriptionId ?? autoDescription}>{description}</p>}
            {children && <div className="ui-dialog-body">{children}</div>}
          </div>
        )}
        {error && <Alert tone="danger" small data-testid={errorTestId}>{error}</Alert>}
        {footer && <div className="ui-dialog-footer">{footer}</div>}
      </fieldset>
    </Panel>
  );
}

export interface DialogProps extends Omit<DialogPanelProps, 'onClose'> {
  open?: boolean;
  /** Escape, a click beside it and the close button ask for this. */
  onClose: () => void;
  /** Hide the header close button (the footer has Cancel). */
  hideClose?: boolean;
  /** `alertdialog` for a question that has to be answered. */
  role?: 'dialog' | 'alertdialog';
  /** Only its own buttons close it (a sign-in under way), and no key from a
   *  text presses one. */
  stays?: boolean;
  /** Nobody asked for it, so somebody may be typing when it comes: no key
   *  answers it before one of its buttons has the focus. */
  unasked?: boolean;
  /** Closing it would lose something: it asks first. Without it, whether
   *  something has been typed (question 65). */
  unsaved?: boolean;
}

/** Text of an input method that is not in the field yet. */
const composing = (event: KeyboardEvent): boolean => event.isComposing || event.keyCode === 229;

/** The first field to fill in; one to tick is no start. */
const firstField = (frame: HTMLElement): HTMLElement | undefined =>
  [...frame.querySelectorAll<HTMLElement>('.ui-dialog-body input, .ui-dialog-body textarea, .ui-dialog-body [role="combobox"]')]
    .find(field => !field.matches(':disabled') && !['hidden', 'checkbox', 'radio', 'file', 'range'].includes(field.getAttribute('type') ?? ''));

/** What Enter does. A button that is neither the main nor the red one is
 *  another way out ("Create a channel instead"), also when it stands alone. */
const mainButton = (frame: HTMLElement): HTMLElement | null =>
  [...frame.querySelectorAll<HTMLElement>('.ui-dialog-footer :is(.ui-btn-primary, .ui-btn-danger)')].pop() ?? null;
const loneButton = (frame: HTMLElement): HTMLElement | null => {
  const buttons = frame.querySelectorAll<HTMLElement>('.ui-dialog-footer .ui-btn');
  return buttons.length === 1 ? buttons[0]! : null;
};

/**
 * The one dialog (v0.8.5). The focus goes in, stays in and goes back. Enter
 * does the main action, except in a text of several lines (there with ⌘) and
 * on another button. Escape and a click beside it close it, and ask first
 * when something typed would be lost; with one dialog over the other they
 * close only the upper one. A question whose red button throws away what
 * somebody typed opens on the other one (`data-autofocus`).
 */
export function Dialog({ open = true, ...rest }: DialogProps) {
  return open && typeof document !== 'undefined' ? <OpenDialog {...rest} /> : null;
}

function OpenDialog({ onClose, hideClose, role = 'dialog', unasked = false, stays = unasked, unsaved, ...panel }: Omit<DialogProps, 'open'>) {
  const t = useT();
  const { busy = false } = panel;
  const frameRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const [asking, setAsking] = useState(false);
  const pressedBeside = useRef(false);
  const waits = useRef(false);
  const typed = useRef<Typed>(undefined);
  typed.current ??= watchTyped();
  // Before a field with autoFocus takes it: what opened the dialog.
  const [trail] = useState<Trail>(() => trailOf(lastFocus()));

  useLayoutEffect(() => {
    const frame = frameRef.current!;
    keepTrail(frame, trail);
    return enter(frame);
  }, [trail]);

  useEffect(() => {
    const frame = frameRef.current!;
    if (unasked || !frame.contains(document.activeElement)) {
      const wanted = unasked ? null : frame.querySelector<HTMLElement>('[data-autofocus]');
      waits.current = wanted?.matches(':disabled') ?? false;
      // Never the close button: Enter would take the dialog away again.
      const first = unasked || waits.current ? null : [wanted, firstField(frame), mainButton(frame), loneButton(frame)].find(one => one && !one.matches(':disabled'));
      (first ?? frame).focus({ preventScroll: true });
    }
    return () => { goBack(trail); };
  }, [trail, unasked]);

  // Where it starts is still locked (what it is about is loading): as soon as
  // it can take the focus, unless somebody has gone on by then.
  useEffect(() => {
    if (!waits.current) return;
    const frame = frameRef.current!;
    const wanted = frame.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)');
    if (wanted || document.activeElement !== frame) waits.current = false;
    if (wanted && document.activeElement === frame) wanted.focus({ preventScroll: true });
  });

  // The fields that are there: also those that a next step brings.
  useEffect(() => { typed.current!.look(frameRef.current); });

  // A locked field or button can't keep the focus: it comes back to it.
  const before = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const frame = frameRef.current!;
    if (busy) {
      before.current = document.activeElement;
      if (frame.contains(before.current) && isOnTop(frame)) frame.focus({ preventScroll: true });
    } else if (before.current) {
      if (before.current instanceof HTMLElement && before.current.isConnected && isOnTop(frame)) before.current.focus({ preventScroll: true });
      before.current = null;
    }
  }, [busy]);

  const leave = () => {
    if (busy) return;
    if (unsaved ?? typed.current!.any()) setAsking(true);
    else onClose();
  };
  const onKey = (event: KeyboardEvent | ReactKeyboardEvent): void => {
    const native = 'nativeEvent' in event ? event.nativeEvent : event;
    const frame = frameRef.current!;
    const target = event.target instanceof Element ? event.target : null;
    if (event.defaultPrevented || composing(native) || !isOnTop(frame)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!stays) leave();
    } else if (event.key === 'Enter') {
      // The key that opened it, still held down, is no answer.
      if (event.repeat && !target?.closest('textarea, [contenteditable="true"]')) { event.preventDefault(); return; }
      if (target?.closest('textarea, [contenteditable="true"]') && (stays || (!event.metaKey && !event.ctrlKey))) return;
      if (target?.closest('button, [href], summary') && !target.matches('[role="switch"], [role="combobox"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy && !unasked && !(stays && target?.closest('input'))) { const main = mainButton(frame); if (main && !main.matches(':disabled')) main.click(); }
    } else if (event.key === 'Tab') {
      const items = focusables(frame);
      const first = items[0];
      const last = items[items.length - 1];
      const at = document.activeElement;
      if (!first || !last) event.preventDefault();
      else if (event.shiftKey ? at === first || at === frame || !frame.contains(at) : at === last || !frame.contains(at)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
  };
  // The focus is nowhere (what had it is gone): the keys are still for it.
  const latest = useRef(onKey);
  latest.current = onKey;
  useEffect(() => {
    const onNowhere = (event: KeyboardEvent) => {
      const nowhere = event.target === document || event.target === document.body || event.target === document.documentElement;
      if (nowhere && isOnTop(frameRef.current)) latest.current(event);
    };
    document.addEventListener('keydown', onNowhere);
    return () => document.removeEventListener('keydown', onNowhere);
  }, []);

  return createPortal(
    <div
      className="ui-scrim"
      // Closes with the click, so that nothing under it gets one. A press that
      // starts in the dialog (text being selected) and ends here is none.
      onPointerDown={event => { pressedBeside.current = event.target === event.currentTarget; }}
      // The focus stays in the dialog, for Escape and Tab.
      onMouseDown={event => { if (event.target === event.currentTarget) event.preventDefault(); }}
      onClick={(event: ReactMouseEvent) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && pressedBeside.current && !stays) leave();
        pressedBeside.current = false;
      }}
    >
      <div
        ref={frameRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={panel.description ? descriptionId : undefined}
        aria-busy={busy || undefined}
        tabIndex={-1}
        className="ui-dialog-frame"
        onKeyDown={onKey}
        onInput={event => typed.current!.note(event.target)}
        onChange={event => typed.current!.note(event.target)}
        onPasteCapture={event => typed.current!.note(event.target)}
        onClickCapture={event => { if (!(event.target as Element).closest('input, textarea')) typed.current!.note(event.target); }}
      >
        <DialogPanel {...panel} titleId={titleId} descriptionId={descriptionId} onClose={hideClose ? undefined : leave} />
      </div>
      {asking && (
        <Dialog
          role="alertdialog"
          size="sm"
          hideClose
          title={t('ui.dialog.discard')}
          description={t('ui.dialog.discardBody')}
          data-testid="dialog-discard"
          onClose={() => setAsking(false)}
          footer={(
            <>
              <Button data-autofocus data-testid="dialog-keep" onClick={() => setAsking(false)}>{t('ui.dialog.keep')}</Button>
              <Button variant="danger" data-testid="dialog-discard-ok" onClick={() => { setAsking(false); onClose(); }}>{t('ui.dialog.discardOk')}</Button>
            </>
          )}
        />
      )}
    </div>,
    document.body,
  );
}
