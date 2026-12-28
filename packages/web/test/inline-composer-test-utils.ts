import { act } from '@testing-library/react';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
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
      // As after typing: the caret stands behind the last letter.
      $getRoot().selectEnd();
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

/** Letters one after the other at the caret, as a keyboard gives them: each is
 *  a step of its own for the editor, which joins them for undo. */
export function typeKeys(element: HTMLElement, text: string): void {
  const editor = (element as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
  if (!editor) throw new Error('expected a Lexical editor root');
  element.focus();
  act(() => {
    editor.update(() => { if (!$isRangeSelection($getSelection())) $getRoot().selectEnd(); }, { discrete: true });
    for (const letter of text) {
      editor.update(() => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText(letter);
      }, { discrete: true });
    }
  });
}

/** `letters` taken off the end, one key each. */
export function backspace(element: HTMLElement, letters: number): void {
  const editor = (element as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
  if (!editor) throw new Error('expected a Lexical editor root');
  act(() => {
    editor.update(() => { $getRoot().selectEnd(); }, { discrete: true });
    for (let left = letters; left > 0; left -= 1) {
      editor.update(() => {
        const at = $getSelection();
        const node = $isRangeSelection(at) ? at.anchor.getNode() : null;
        if ($isTextNode(node)) node.spliceText(node.getTextContentSize() - 1, 1, '', true);
      }, { discrete: true });
    }
  });
}

/** The box emptied, as after selecting everything and deleting it. */
export function clearInlineComposer(element: HTMLElement): void {
  const editor = (element as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
  if (!editor) throw new Error('expected a Lexical editor root');
  act(() => { editor.update(() => { $getRoot().clear().append($createParagraphNode()).selectEnd(); }, { discrete: true }); });
}

/** Words into the box and Enter. */
export function sendInline(element: HTMLElement, text: string): void {
  typeInlineComposer(element, text);
  act(() => press(element, 'Enter'));
}

/** Where the caret stands in its piece of text. */
export function caretOf(element: HTMLElement): number | null {
  const editor = (element as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
  return editor ? editor.getEditorState().read(() => { const at = $getSelection(); return $isRangeSelection(at) ? at.anchor.offset : null; }) : null;
}
