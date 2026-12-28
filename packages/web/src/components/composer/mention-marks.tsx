/**
 * Picked `@Name`s in the words of a draft (v0.8.4 WS-B1). They stay plain text
 * in the editor: a layer behind the box draws a soft pill under each, from the
 * DOM ranges of the text, so the caret, input methods, paste and undo work as
 * without it. Where the CSS Custom Highlight API exists (Chromium, Safari),
 * the same ranges also take the pill's text colour.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { mentionRanges, type MentionTarget } from '../../conversations/mentions.js';

interface MentionMark { left: number; top: number; width: number; height: number }

/** Every editor's mention ranges, painted as one `::highlight(composer-mention)`. */
const highlightRanges = new Map<object, Range[]>();
function paintHighlights(owner: object, ranges: Range[]): void {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightType = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (ranges.length) highlightRanges.set(owner, ranges); else highlightRanges.delete(owner);
  if (!registry || !HighlightType) return;
  const all = [...highlightRanges.values()].flat();
  if (all.length) registry.set('composer-mention', new HighlightType(...all));
  else registry.delete('composer-mention');
}

const sameMarks = (a: readonly MentionMark[], b: readonly MentionMark[]) => a.length === b.length
  && a.every((mark, i) => mark.left === b[i]!.left && mark.top === b[i]!.top && mark.width === b[i]!.width && mark.height === b[i]!.height);

export function MentionMarks({ names }: { names: readonly string[] }) {
  const [editor] = useLexicalComposerContext();
  const layer = useRef<HTMLDivElement>(null);
  const [marks, setMarks] = useState<MentionMark[]>([]);
  // By value: the caller's list is a new array on every render.
  const key = names.join('\n');
  const targets = useMemo<MentionTarget[]>(() => (key ? key.split('\n') : []).map(name => ({ id: name, kind: 'bot', name, labels: [name], self: false })), [key]);
  const measure = useCallback(() => {
    const root = editor.getRootElement();
    const host = layer.current?.parentElement;
    const ranges: Range[] = [];
    const next: MentionMark[] = [];
    if (root && host && targets.length && typeof document.createRange === 'function') {
      const box = host.getBoundingClientRect();
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        // A mention inside code is code.
        if (!text.includes('@') || node.parentElement?.closest('code, pre, .composer-md-inline-code, .composer-md-codeblock')) continue;
        for (const found of mentionRanges(text, targets)) {
          const range = document.createRange();
          range.setStart(node, found.start);
          range.setEnd(node, found.end);
          ranges.push(range);
          if (typeof range.getClientRects !== 'function') continue;
          for (const rect of range.getClientRects()) {
            if (rect.width < 1) continue;
            next.push({ left: rect.left - box.left, top: rect.top - box.top, width: rect.width, height: rect.height });
          }
        }
      }
    }
    paintHighlights(layer, ranges);
    setMarks(previous => (sameMarks(previous, next) ? previous : next));
  }, [editor, targets]);
  useLayoutEffect(() => {
    measure();
    const offUpdate = editor.registerUpdateListener(() => measure());
    const root = editor.getRootElement();
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measure()) : null;
    if (root) resize?.observe(root);
    root?.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      offUpdate();
      resize?.disconnect();
      root?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      paintHighlights(layer, []);
    };
  }, [editor, measure]);
  return (
    <div ref={layer} className="composer-mention-layer" aria-hidden data-testid="composer-mention-layer" data-count={marks.length}>
      {marks.map((mark, index) => (
        <span key={index} className="composer-mention-mark" style={{ left: mark.left, top: mark.top, width: mark.width, height: mark.height }} />
      ))}
    </div>
  );
}
