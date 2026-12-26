/**
 * A list of messages left at its end stays there when its own size changes:
 * the row of tabs appears, the composer grows, the working line comes, the
 * window or a panel is resized. One that isn't at its end keeps its place.
 * New messages move it only when the view says which one is the last.
 *
 * "At its end" is what was true before the change. The observer runs after
 * layout and before paint, so nobody sees the wrong place first.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { AT_BOTTOM_PX } from '@gian/chat-ui';

/** The height messages have: a composer docked inside the scroller covers the rest. */
export const roomOf = (element: HTMLElement, dock?: HTMLElement | null): number =>
  element.clientHeight - (dock?.offsetHeight ?? 0);

const below = (element: HTMLElement): number =>
  Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop);

export const isAtEnd = (element: HTMLElement): boolean => below(element) <= AT_BOTTOM_PX;

/**
 * `shown` names what the scroller shows; another value starts afresh. Call it
 * after the effects that restore a place, so it starts from that place.
 *
 * `last` names the last message of a list that follows new ones: who is at the
 * end goes along to the next. Null while somebody doesn't see the latest.
 */
export function useStayAtEnd(ref: RefObject<HTMLElement | null>, shown: string, dock?: RefObject<HTMLElement | null>, last: string | null = null): void {
  const follows = useRef({ shown, last, seen: last });
  const arrived = useRef((_before: boolean) => {});
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    let room = 0;
    let width = 0;
    let top = 0;
    let gap = 0;
    let saw = false; // the latest messages, when it was measured
    const measure = () => {
      room = roomOf(element, dock?.current);
      width = element.clientWidth;
      top = element.scrollTop;
      gap = below(element);
      saw = follows.current.last !== null;
    };
    /** Somebody scrolled. If the size changed since, judge by the size they saw. */
    const scrolled = () => {
      if (element.scrollTop === top) return;
      top = element.scrollTop;
      gap = Math.max(0, below(element) - Math.max(0, room - roomOf(element, dock?.current)));
    };
    const resized = () => {
      if (!element.clientHeight) return; // hidden behind another tab
      scrolled();
      const changed = width > 0 && (room !== roomOf(element, dock?.current) || width !== element.clientWidth);
      const kept = gap;
      const grown = saw && follows.current.last !== null && kept <= AT_BOTTOM_PX;
      if (changed && kept <= AT_BOTTOM_PX) element.scrollTop = element.scrollHeight - element.clientHeight - kept;
      measure();
      // A size isn't a decision: who was away from the end still is. Nor is
      // what grows below somebody who follows, like the replies under a message.
      if (changed || grown) gap = kept;
    };
    /** `before`: they saw the message before it. If not, it stays below them. */
    arrived.current = before => {
      scrolled();
      if (!before) gap = below(element);
      else if (gap <= AT_BOTTOM_PX) { element.scrollTop = element.scrollHeight; measure(); }
    };
    measure();
    const observer = new ResizeObserver(resized);
    // What is in it too: messages that came since then are not a reason to jump over them.
    for (const box of [element, ...element.children]) observer.observe(box);
    element.addEventListener('scroll', scrolled, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', scrolled);
    };
  }, [ref, shown, dock]);
  useLayoutEffect(() => {
    const was = follows.current;
    const same = was.shown === shown;
    follows.current = { shown, last, seen: last ?? (same ? was.seen : null) };
    if (same && last !== null && last !== was.seen) arrived.current(was.last !== null);
  }, [shown, last]);
}
