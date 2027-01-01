/**
 * The caret of the message boxes (v0.8.5): where it was when you left one, for
 * each place that keeps a draft, and the box a shortcut took you away from. In
 * memory only: after a restart the caret stands behind the words.
 */
import { $createRangeSelection, $getRoot, $getSelection, $isElementNode, $isRangeSelection, type BaseSelection, type LexicalNode, type PointType, type RangeSelection } from 'lexical';
import { carries } from '../../workbench/carry.js';

/** A point by the way to it from the start of the text: keys of nodes are new in every editor. */
interface Spot { way: number[]; offset: number; type: 'text' | 'element' }
interface Caret { words: string; anchor: Spot; focus: Spot }

const MOST = 200;
const carets = new Map<string, Caret>();
/** The places a tab's boxes have: a session's id, a conversation's or one of its threads'. */
carries<Array<[string, Caret]>>('caret', {
  pack: ref => {
    const of = ref.kind === 'chat' ? ref.sessionId : ref.kind === 'conversation' ? ref.channelId : null;
    const mine = [...carets].filter(([place]) => place.split('\u0000')[0] === of);
    return mine.length > 0 ? mine : undefined;
  },
  unpack: kept => { for (const [place, caret] of kept) carets.set(place, caret); },
});

const spotOf = (point: PointType): Spot => {
  const way: number[] = [];
  for (let node: LexicalNode | null = point.getNode(); node?.getParent(); node = node.getParent()) way.unshift(node.getIndexWithinParent());
  return { way, offset: point.offset, type: point.type };
};

/** Keeps the caret of the place while its words are still in the editor. */
export function $keepCaret(place: string, selection: BaseSelection | null = $getSelection()): void {
  if (!$isRangeSelection(selection)) return;
  try {
    const caret = { words: $getRoot().getTextContent(), anchor: spotOf(selection.anchor), focus: spotOf(selection.focus) };
    carets.delete(place);
    carets.set(place, caret);
    if (carets.size > MOST) carets.delete(carets.keys().next().value!);
  } catch { /* a node that is gone: the caret goes to the end */ }
}

/** The caret of the place again, or null when its words are others by now. */
export function $caretOf(place: string): RangeSelection | null {
  const caret = carets.get(place);
  if (!caret || caret.words !== $getRoot().getTextContent()) return null;
  const selection = $createRangeSelection();
  for (const end of ['anchor', 'focus'] as const) {
    const { way, offset, type } = caret[end];
    let node: LexicalNode | null = $getRoot();
    for (const index of way) node = $isElementNode(node) ? node.getChildAtIndex(index) : null;
    if (!node || $isElementNode(node) !== (type === 'element')) return null;
    selection[end].set(node.getKey(), offset, type);
  }
  return selection;
}

/** The boxes on the page, with how to give each the caret back. */
const boxes = new Map<HTMLElement, { place: string | undefined; focus: () => void }>();
let left: { box: HTMLElement | null; place: string | undefined } | null = null;
/** The box that had the caret when the pointer was pressed last. */
let pressedFrom: HTMLElement | null = null;

export function registerBox(box: HTMLElement, place: string | undefined, focus: () => void): () => void {
  boxes.set(box, { place, focus });
  return () => { boxes.delete(box); };
}

export const messageBoxOf = (target: EventTarget | null): HTMLElement | null =>
  (target instanceof Element ? target.closest<HTMLElement>('.composer-rich-editor') : null);

/** The caret into the message box of this page. */
export function toBoxIn(page: Element | null): void {
  for (const [box, { focus }] of boxes) if (page?.contains(box) && shows(box)) { focus(); return; }
}

/** A shortcut pressed in this box may take you to somewhere else. */
export function leaveBox(box: HTMLElement): void {
  left = { box, place: boxes.get(box)?.place };
}

/** The place of the box you were in when you pressed what takes you elsewhere. */
export const caretPlace = (): string | null => (pressedFrom && boxes.get(pressedFrom)?.place) ?? null;
/** The caret goes to this place's box, once it shows; a pane that opens with it has a field that would take it. */
export function caretTo(place: string): void { left = { box: null, place }; }

const shows = (box: HTMLElement) => box.isConnected && !box.closest('[hidden]');

/** Back in the box a shortcut took you away from, once it shows again: a panel
 *  went that had the focus, or its view is in front. Somebody at work in
 *  another field stays there, unless they asked to be here (`caretTo`). */
export function backToBox(): void {
  if (!left) return;
  const at = document.activeElement;
  if (left.box && at && at !== document.body && !at.closest('.ide-rail') && shows(at as HTMLElement)) return;
  const { box, place } = left;
  const again = box && boxes.has(box) && shows(box) ? box
    : place === undefined ? undefined : [...boxes.keys()].find(other => boxes.get(other)!.place === place && shows(other));
  if (!again) return;
  left = null;
  boxes.get(again)!.focus();
}

/** A click beside the box, in the view it is in: you are done with it. */
export function clickedElsewhere(target: EventTarget | null): void {
  // What opened on the way (a face, a menu) has the focus, and is no place of its own.
  if (!(target instanceof Element && target.closest('[role="dialog"], [role="menu"]'))) pressedFrom = messageBoxOf(document.activeElement);
  if (left && (!left.box || (target instanceof Element && shows(left.box) && left.box.closest('.wb-view')?.contains(target)))) left = null;
}
