import { act } from '@testing-library/react';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isElementNode,
  type LexicalEditor,
} from 'lexical';

/** jsdom cannot perform native contenteditable editing. Drive the same Lexical
 *  update used by the editor's imperative insertion path instead. */
export function typeInlineComposer(element: HTMLElement, text: string): void {
  const editor = (element as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
  if (!editor) throw new Error('expected a Lexical editor root');
  element.focus();
  act(() => {
    editor.update(() => {
      const last = $getRoot().getLastChild();
      const paragraph = $isElementNode(last) ? last : $createParagraphNode();
      if (!$isElementNode(last)) $getRoot().append(paragraph);
      paragraph.append($createTextNode(text));
    }, { discrete: true });
  });
}

/** Adds `text` at the end of the box and then runs `next` before React can
 *  render: what a key pressed at once finds on a busy page. `committed: false`
 *  also leaves the edit uncommitted in Lexical, as after a script that types
 *  and presses Enter in one step. */
export function typeAndThen(element: HTMLElement, text: string, next: () => void, { committed = true } = {}): void {
  const editor = (element as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
  if (!editor) throw new Error('expected a Lexical editor root');
  act(() => {
    editor.update(() => {
      const last = $getRoot().getLastChild();
      const paragraph = $isElementNode(last) ? last : $createParagraphNode();
      if (!$isElementNode(last)) $getRoot().append(paragraph);
      paragraph.append($createTextNode(text));
      $getRoot().selectEnd();
    }, committed ? { discrete: true } : undefined);
    next();
  });
}

/** A key on the box, straight to it: no `act`, no waiting. */
export function press(element: HTMLElement, key: string, init: KeyboardEventInit = {}): void {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
}
