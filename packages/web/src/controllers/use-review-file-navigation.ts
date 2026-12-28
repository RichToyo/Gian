import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

function fileElement(root: HTMLElement, path: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`.cs-file[data-path="${CSS.escape(path)}"]`);
}

/** Last file whose row has reached the top of what scrolls. */
export function reviewFileIndexAtAnchor(fileTops: readonly number[], anchorTop: number): number {
  if (fileTops.length === 0) return -1;
  let active = 0;
  for (let index = 0; index < fileTops.length; index += 1) {
    if (fileTops[index]! > anchorTop) break;
    active = index;
  }
  return active;
}

/** Which file of a page of diffs is at its top, and the way to the next one. */
export function useReviewFileNavigation(
  /** What scrolls, with the files in it. */
  scrollRef: RefObject<HTMLDivElement | null>,
  paths: readonly string[],
  /** A folded file opens before the page goes to it. */
  expandFile?: (path: string) => void,
) {
  const [activeIndex, setActiveIndex] = useState(0);
  const shown = useRef(activeIndex);
  shown.current = activeIndex;
  const pathKey = paths.join('\u0000');

  useEffect(() => {
    setActiveIndex(current => Math.max(0, Math.min(current, paths.length - 1)));
  }, [pathKey, paths.length]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || paths.length === 0) return;
    const update = () => {
      // Behind another tab it has no size, and no place either.
      if (scroller.clientHeight === 0) return;
      const top = scroller.getBoundingClientRect().top;
      const next = reviewFileIndexAtAnchor(paths.map(path => fileElement(scroller, path)?.getBoundingClientRect().top ?? Infinity), top + 1);
      // At the end, a file chosen by its button may stand below the top.
      const atEnd = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
      const file = atEnd && shown.current > next ? shown.current : next;
      // Asked at every step of the wheel: the page is drawn again only for another file.
      if (next >= 0 && file !== shown.current) setActiveIndex(file);
    };
    update();
    scroller.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      scroller.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [pathKey, paths, scrollRef]);

  const go = useCallback((delta: -1 | 1) => {
    const root = scrollRef.current;
    if (!root || paths.length === 0) return;
    const next = Math.max(0, Math.min(activeIndex + delta, paths.length - 1));
    const target = fileElement(root, paths[next]!);
    if (!target) return;
    expandFile?.(paths[next]!);
    target.scrollIntoView({ block: 'start' });
    setActiveIndex(next);
  }, [activeIndex, paths, scrollRef, expandFile]);

  return {
    activeIndex,
    canPrevious: paths.length > 0 && activeIndex > 0,
    canNext: paths.length > 0 && activeIndex < paths.length - 1,
    previous: () => go(-1),
    next: () => go(1),
  };
}
