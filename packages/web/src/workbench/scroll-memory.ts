/**
 * Where each page was scrolled to when its tab showed something else, and the
 * way back there (v0.8.4). It covers any page in a tab. IM conversations and
 * their threads keep their own place (conversations/scope-memory.ts), because
 * a new-messages line can matter more than the old place, and so do the
 * editors.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { isAtEnd } from '../utils/stay-at-end.js';
import { carries } from './carry.js';

const OWN = '.cv-scroll, .cv-thread-body, .monaco-editor *, textarea';
/** A transcript left at its end follows new messages, so there is no place to keep. */
const FOLLOWS_END = '.main-scroll';
/** Content that loads later may still make the page tall enough; then it is over. */
const GIVE_UP_MS = 3000;
const STEADY_FRAMES = 4;

/** Tab id → scrolling element → its place. */
const places = new Map<string, Map<string, number>>();
carries<Array<[string, number]>>('scroll', {
  pack: (_ref, id) => (places.has(id) ? [...places.get(id)!] : undefined),
  unpack: (kept, _ref, id) => { places.set(id, new Map(kept)); },
});

/** The page opens at a message instead (search, a link, a notification). */
export const forgetScroll = (tabId: string): void => { places.delete(tabId); };

const nameOf = (root: HTMLElement, element: HTMLElement): string | null => {
  const name = element.classList[0];
  return name ? `${name} ${[...root.getElementsByClassName(name)].indexOf(element)}` : null;
};
const find = (root: HTMLElement, name: string): HTMLElement | undefined => {
  const [className, index] = name.split(' ');
  return root.getElementsByClassName(className!)[Number(index)] as HTMLElement | undefined;
};

/** For the element around a tab's page. With an element that is there already
 *  (`given`), `on` says when it is, and has something to keep. */
export function useScrollMemory(tabId: string, given?: RefObject<HTMLElement | null>, on = true): RefObject<HTMLDivElement | null> {
  const own = useRef<HTMLDivElement>(null);
  const ref = given ?? own;
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !on) return;
    const back = new Map(places.get(tabId));
    let frame = 0;
    let steady = 0;
    const until = performance.now() + GIVE_UP_MS;
    const stop = () => {
      cancelAnimationFrame(frame);
      back.clear();
    };
    const step = () => {
      if (!places.has(tabId)) { stop(); return; } // forgotten meanwhile
      let there = true;
      const over = performance.now() > until;
      for (const [name, top] of back) {
        const element = find(root, name);
        if (!element || (!over && element.scrollHeight - element.clientHeight < top)) there = false;
        else if (Math.abs(element.scrollTop - top) > 1) { element.scrollTop = top; there = false; }
      }
      steady = there ? steady + 1 : 0;
      if (over || steady >= STEADY_FRAMES) stop();
      else frame = requestAnimationFrame(step);
    };
    if (back.size > 0) step();

    const onScroll = (event: Event) => {
      const element = event.target;
      if (back.size > 0 || !(element instanceof HTMLElement) || element.matches(OWN)) return;
      const name = nameOf(root, element);
      if (!name) return;
      const kept = places.get(tabId) ?? new Map<string, number>();
      const atEnd = element.matches(FOLLOWS_END) && isAtEnd(element);
      if (element.scrollTop <= 0 || atEnd) kept.delete(name);
      else kept.set(name, element.scrollTop);
      if (kept.size > 0) places.set(tabId, kept); else places.delete(tabId);
    };
    root.addEventListener('scroll', onScroll, { capture: true, passive: true });
    // Whoever scrolls now decides.
    const inputs = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
    for (const input of inputs) root.addEventListener(input, stop, { capture: true, passive: true });
    return () => {
      stop();
      root.removeEventListener('scroll', onScroll, { capture: true });
      for (const input of inputs) root.removeEventListener(input, stop, { capture: true });
    };
  }, [tabId, ref, on]);
  return own;
}

/** The sidebar (v0.8.5): each list comes back where it was scrolled to, unless
 *  something else has been opened since; then the list shows that instead. The
 *  list of the settings always shows the open page, and Files has its own
 *  memory (files/files-tree.ts). */
export function useSidebarScroll(side: RefObject<HTMLElement | null>, kind: string, openNow: string, shown: boolean): void {
  const left = useRef({ kind: '', open: new Map<string, string>() });
  const keeps = shown && kind !== 'settings' && kind !== 'files';
  useLayoutEffect(() => {
    const { kind: before, open } = left.current;
    if (before !== kind && open.get(kind) !== openNow) forgetScroll(`sidebar ${kind}`);
    left.current.kind = shown ? kind : '';
    if (shown) open.set(kind, openNow);
  }, [kind, openNow, shown]);
  useScrollMemory(`sidebar ${kind}`, side, keeps);
}

export const __resetScrollMemoryForTests = (): void => places.clear();
