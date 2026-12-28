import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { keyText, type KeyId } from '../shortcut-prefs.js';
import { besideAt, dropAt, offPage, pageZoom, windowSize, within, type Box } from './place.js';

/** The pointer rests this long before a tooltip shows. */
export const TIP_DELAY = 150;
/** Coming from another control's tooltip, the next one shows at once. */
export const TIP_WARM = 300;
/** Free pixels between the control and the tooltip. */
const GAP = 8;
const TIPPED = '[data-tip], [data-tip-cut], [title]';

interface Shown {
  owner: HTMLElement;
  text: string;
  keys: string;
  /** Where the pointer was, for controls too wide or high to point at. */
  at: { x: number; y: number } | null;
}

/** The shared transcript package still sets `title`; the window has one kind
 *  of tooltip, so it is taken over the first time the pointer gets there. */
function adopt(element: HTMLElement): void {
  if (!element.title || element.tagName === 'IFRAME') return;
  const text = element.title;
  element.removeAttribute('title');
  element.dataset.tip = text;
  if (element.hasAttribute('aria-label')) return;
  element.setAttribute(element.textContent?.trim() ? 'aria-description' : 'aria-label', text);
}

/** Its words don't fit, or a narrow pane leaves them out. */
const cutOff = (element: Element): boolean => {
  const { display, fontSize, overflowX, overflowY, webkitLineClamp } = getComputedStyle(element);
  if (display === 'none' || fontSize === '0px') return !!element.textContent?.trim();
  if (element.scrollWidth > element.clientWidth + 1 && overflowX !== 'visible') return !element.matches('.visually-hidden');
  return element.scrollHeight > element.clientHeight + 1 && overflowY !== 'visible' && webkitLineClamp !== 'none';
};

/** What `from` or the nearest thing around it has to say. Reads the layout only
 *  for cut-off texts, and only when a tooltip is about to show. */
function tipFor(from: HTMLElement): Omit<Shown, 'at'> | null {
  for (let owner: HTMLElement | null = from; owner; owner = owner.parentElement?.closest<HTMLElement>(TIPPED) ?? null) {
    adopt(owner);
    // A control with its menu open says no more.
    if (owner.getAttribute('aria-expanded') === 'true' && owner.hasAttribute('aria-haspopup')) return null;
    const key = owner.dataset.tipKey as KeyId | undefined;
    if (owner.dataset.tip) return { owner, text: owner.dataset.tip, keys: key ? keyText(key) : '' };
    if (owner.dataset.tipCut !== undefined && [owner, ...owner.querySelectorAll('*')].some(cutOff)) {
      const text = owner.dataset.tipCut || owner.textContent?.trim();
      if (text) return { owner, text, keys: '' };
    }
  }
  return null;
}

/**
 * The window's tooltips (v0.8.5), mounted once. One listener on the document
 * watches which control the pointer is on; nothing is measured until a tooltip
 * shows, so moving over a long conversation costs nothing. It shows after a
 * short rest, or at once coming from another one, and for the keyboard's focus;
 * a click, a key, scrolling and the window's loss of focus take it away.
 */
export function TooltipHost() {
  const id = useId();
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    let over: HTMLElement | null = null;
    let owner: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let leftAt = -Infinity;
    let byKeyboard = false;
    const at = { x: 0, y: 0 };
    // What the tooltip is about can go away under the pointer.
    const watcher = new MutationObserver(() => { if (owner && !owner.isConnected) hide(); });

    const hide = () => {
      clearTimeout(timer);
      if (!owner) return;
      if (owner.getAttribute('aria-describedby') === id) owner.removeAttribute('aria-describedby');
      owner = null;
      watcher.disconnect();
      setShown(null);
    };
    const show = (from: HTMLElement, focused: boolean) => {
      const next = from.isConnected ? tipFor(from) : null;
      if (!next) { hide(); return; }
      if (owner && owner !== next.owner && owner.getAttribute('aria-describedby') === id) owner.removeAttribute('aria-describedby');
      if (!owner) watcher.observe(document.body, { childList: true, subtree: true });
      owner = next.owner;
      // The name is read anyway; the shortcut and longer texts are not.
      if (focused && !owner.hasAttribute('aria-describedby') && (next.keys || owner.getAttribute('aria-label') !== next.text)) owner.setAttribute('aria-describedby', id);
      setShown({ ...next, at: focused ? null : { ...at } });
    };
    const wait = (from: HTMLElement, focused: boolean) => {
      clearTimeout(timer);
      if (owner || performance.now() - leftAt < TIP_WARM) show(from, focused);
      else timer = setTimeout(show, TIP_DELAY, from, focused);
    };

    const onOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || !(event.target instanceof Element)) return;
      at.x = event.clientX; at.y = event.clientY;
      const next = event.target.closest<HTMLElement>(TIPPED);
      if (next === over) return;
      over = next;
      if (next && event.buttons === 0) { wait(next, false); return; }
      if (owner) leftAt = performance.now();
      hide();
    };
    const onOut = (event: PointerEvent) => {
      if (event.relatedTarget) return;
      over = null;
      hide();
    };
    const onDown = () => { byKeyboard = false; leftAt = -Infinity; hide(); };
    const onKey = () => { byKeyboard = true; leftAt = -Infinity; hide(); };
    const onScroll = (event: Event) => { if (!(event.target instanceof Node) || !owner || event.target.contains(owner)) hide(); };
    const onFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!byKeyboard || !(target instanceof HTMLElement) || !target.matches(TIPPED) || target.matches('input, textarea, [contenteditable]')) return;
      wait(target, true);
    };

    const options = { capture: true, passive: true };
    document.addEventListener('pointerover', onOver, options);
    document.addEventListener('pointerout', onOut, options);
    document.addEventListener('pointerdown', onDown, options);
    document.addEventListener('keydown', onKey, options);
    document.addEventListener('scroll', onScroll, options);
    document.addEventListener('focusin', onFocus, options);
    document.addEventListener('focusout', hide, options);
    window.addEventListener('blur', hide);
    return () => {
      clearTimeout(timer);
      watcher.disconnect();
      document.removeEventListener('pointerover', onOver, options);
      document.removeEventListener('pointerout', onOut, options);
      document.removeEventListener('pointerdown', onDown, options);
      document.removeEventListener('keydown', onKey, options);
      document.removeEventListener('scroll', onScroll, options);
      document.removeEventListener('focusin', onFocus, options);
      document.removeEventListener('focusout', hide, options);
      window.removeEventListener('blur', hide);
    };
  }, [id]);

  const boxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !shown) return;
    const zoom = pageZoom();
    const { width, height } = box.getBoundingClientRect();
    const own = shown.owner.getBoundingClientRect();
    const beside = shown.owner.closest('[data-tip-side="right"]') !== null;
    const near: Box = {
      left: shown.at && own.width > 320 && !beside ? shown.at.x - 1 : own.left,
      right: shown.at && own.width > 320 && !beside ? shown.at.x + 1 : own.right,
      top: shown.at && own.height > 120 ? shown.at.y - 10 : own.top,
      bottom: shown.at && own.height > 120 ? shown.at.y + 10 : own.bottom,
    };
    const place = offPage(beside
      ? besideAt({ ...near, left: near.left - GAP, right: near.right + GAP }, { width, height }, windowSize(), { edge: 4, top: (near.top + near.bottom - height) / 2 })
      : dropAt(near, { width, height }, windowSize(), { side: 'above', align: 'center', gap: GAP, edge: 4 }),
    { width, height }, near, document.querySelector('.browser-viewport')?.getBoundingClientRect());
    box.style.left = `${place.left / zoom}px`;
    box.style.top = `${place.top / zoom}px`;
    box.dataset.side = place.side;
    // The arrow points at the control's middle, also when the window's edge
    // pushed the tooltip aside.
    const middle = beside ? within((near.top + near.bottom) / 2 - place.top, 0, height, 12) : within((near.left + near.right) / 2 - place.left, 0, width, 14);
    box.style.setProperty('--tip-at', `${middle / zoom}px`);
    box.style.visibility = '';
  }, [shown]);

  return shown && createPortal(
    <div ref={boxRef} id={id} role="tooltip" className="ui-tip" data-testid="tooltip" style={{ left: 0, top: 0, visibility: 'hidden' }}>
      {shown.text}
      {shown.keys && <kbd>{shown.keys}</kbd>}
    </div>,
    document.body,
  );
}
