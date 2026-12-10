/**
 * The IM composer's box grows with its text (0.7.6, owner: "MAX HEIGHT").
 * 0.7.5 kept the textarea at its `rows` (1 line in a DM or channel, 2 in a
 * thread): with more lines typed only the last one showed. Now it is as
 * tall as its text, up to the larger of 8 lines and 40% of the pane it sits
 * in (the conversation column, or the right sidebar), never more than 70%
 * of that pane; past that it scrolls inside, keeping the caret in view.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type Ref } from 'react';

export const GROW_MIN_LINES = 8;
export const GROW_PANE_SHARE = 0.4;
export const GROW_PANE_CAP = 0.7;

/** The box's height for content this tall: [min, max], and whether it scrolls. */
export function composerBoxHeight({ content, lineHeight, minLines, pane }: {
  content: number; lineHeight: number; minLines: number; pane: number | null;
}): { height: number; scrolls: boolean } {
  const min = Math.ceil(minLines * lineHeight);
  let max = Math.max(GROW_MIN_LINES * lineHeight, pane ? pane * GROW_PANE_SHARE : 0);
  if (pane) max = Math.max(min, Math.min(max, pane * GROW_PANE_CAP));
  max = Math.floor(max);
  const height = Math.min(Math.max(content, min), max);
  return { height, scrolls: content > max + 1 };
}

/** The pane a composer sizes against: the right sidebar or the conversation column. */
const paneOf = (element: HTMLElement): HTMLElement | null =>
  element.closest<HTMLElement>('.cv-pane, .status-panel, .cv-col, [data-composer-pane]');

/** Sizes `ref`'s textarea to its text on every change of `value` (and of the window). */
export function useAutoGrow(value: string, minLines: number, forward?: Ref<HTMLTextAreaElement>) {
  const element = useRef<HTMLTextAreaElement | null>(null);
  const ref = useCallback((node: HTMLTextAreaElement | null) => {
    element.current = node;
    if (typeof forward === 'function') forward(node);
    else if (forward) (forward as { current: HTMLTextAreaElement | null }).current = node;
  }, [forward]);
  const fit = useCallback(() => {
    const box = element.current;
    if (!box) return;
    const style = getComputedStyle(box);
    const lineHeight = parseFloat(style.lineHeight) || 20;
    const pane = paneOf(box)?.clientHeight || null;
    box.style.height = 'auto';
    const { height, scrolls } = composerBoxHeight({ content: box.scrollHeight, lineHeight, minLines, pane });
    box.style.height = `${height}px`;
    box.style.overflowY = scrolls ? 'auto' : 'hidden';
    // Typing at the end of a long draft: its last line stays in view.
    if (scrolls && box.selectionEnd === box.value.length) box.scrollTop = box.scrollHeight;
  }, [minLines]);
  useLayoutEffect(fit, [fit, value]);
  useEffect(() => {
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [fit]);
  return ref;
}
