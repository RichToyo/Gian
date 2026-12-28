/**
 * What every text box of the app does with keys, chips and a paste (v0.8.5):
 * the parts of RichEditor that draw nothing.
 */
import { useEffect, useRef } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { $isListItemNode } from '@lexical/list';
import { $isCodeNode } from '@lexical/code-core';
import type { ElementTransformer } from '@lexical/markdown';
import { $getClipboardDataFromSelection, $insertDataTransferForRichText, setLexicalClipboardDataTransfer } from '@lexical/clipboard';
import {
  $addUpdateTag, $createNodeSelection, $createParagraphNode, $getSelection, $isLineBreakNode, $isNodeSelection, $isRangeSelection, $isRootOrShadowRoot,
  $isTextNode, $setSelection, COLLABORATION_TAG, COMMAND_PRIORITY_HIGH, COMMAND_PRIORITY_LOW, COMPOSITION_END_TAG, COPY_COMMAND, CUT_COMMAND, DROP_COMMAND,
  HISTORIC_TAG, HISTORY_PUSH_TAG, INSERT_LINE_BREAK_COMMAND, INSERT_PARAGRAPH_COMMAND, IS_BOLD, IS_CODE, IS_ITALIC, KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_LEFT_COMMAND, KEY_ARROW_RIGHT_COMMAND, KEY_ARROW_UP_COMMAND, KEY_BACKSPACE_COMMAND, KEY_DELETE_COMMAND, KEY_ENTER_COMMAND, KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND, PASTE_COMMAND, SELECTION_CHANGE_COMMAND, type NodeKey, type TextNode,
} from 'lexical';
import { $isReferenceNode } from './reference-node.js';
import { isCodeEditorPaste } from './paste.js';

function lexicalClipboardReference(dataTransfer: DataTransfer): { namespace: string | null } | null {
  if (typeof dataTransfer.getData !== 'function') return null;
  const raw = dataTransfer.getData('application/x-lexical-editor');
  if (!raw) return null;
  try {
    const payload = JSON.parse(raw) as { namespace?: unknown; nodes?: unknown };
    if (!Array.isArray(payload.nodes)) return null;
    const containsReference = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false;
      const node = value as { type?: unknown; children?: unknown };
      return node.type === 'composer-reference'
        || (Array.isArray(node.children) && node.children.some(containsReference));
    };
    if (!payload.nodes.some(containsReference)) return null;
    return { namespace: typeof payload.namespace === 'string' ? payload.namespace : null };
  } catch {
    return null;
  }
}

function nativeClipboardData(event: ClipboardEvent | KeyboardEvent | null): DataTransfer | null {
  return event && 'clipboardData' in event ? event.clipboardData : null;
}

// Inline formats the caret must be able to escape at a segment boundary.
// Lexical syncs selection.format from the anchor text node on every native
// selection change, so a caret parked at the edge of a bold/italic/code run
// inherits its bits and typed text extends the run forever (the reported
// bold/inline-code stickiness). When the caret sits at a boundary whose
// neighbor does not continue the run (plain text, a reference chip, or the
// block edge), strip the ending bits from selection.format: the next
// insertion then takes Lexical's format-mismatch path and starts a plain
// sibling node instead of splicing into the formatted one. Interior carets
// keep the format; a caret at the very start of a block (no previous
// sibling) also keeps it, since the run deliberately begins there. Code
// fences own their text, so they are excluded.
const BOUNDARY_ESCAPABLE_FORMAT = IS_BOLD | IS_ITALIC | IS_CODE;

export function BoundaryFormatPlugin() {
  const [editor] = useLexicalComposerContext();
  useEffect(() => editor.registerCommand(
    SELECTION_CHANGE_COMMAND,
    () => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
      const anchor = selection.anchor;
      if (anchor.type !== 'text') return false;
      const node = anchor.getNode();
      const nodeMask = node.getFormat() & BOUNDARY_ESCAPABLE_FORMAT;
      if (nodeMask === 0 || $isCodeNode(node.getParent())) return false;
      let ending = 0;
      if (anchor.offset === node.getTextContentSize()) {
        const next = node.getNextSibling();
        const nextMask = $isTextNode(next) ? next.getFormat() & BOUNDARY_ESCAPABLE_FORMAT : 0;
        ending |= nodeMask & ~nextMask;
      }
      if (anchor.offset === 0 && node.getPreviousSibling() !== null) {
        const prev = node.getPreviousSibling();
        const prevMask = $isTextNode(prev) ? prev.getFormat() & BOUNDARY_ESCAPABLE_FORMAT : 0;
        ending |= nodeMask & ~prevMask;
      }
      if (ending !== 0 && (selection.format & ending) !== 0) {
        selection.setFormat(selection.format & ~ending);
      }
      return false;
    },
    COMMAND_PRIORITY_LOW,
  ), [editor]);
  return null;
}

// MarkdownShortcutPlugin only converts a trigger typed at the start of a
// BLOCK (its element pass requires the anchor to be the block's first
// child). The composer's editing newline is Shift+Enter — a soft line break
// INSIDE the block — so a heading/quote/list trigger typed on a later visual
// line stayed literal text (owner report: `# 1` … `###### 6` on Shift+Enter
// lines never converted). This mirrors registerMarkdownShortcuts' typed-
// character guards and, when the caret sits at the start of a soft-wrapped
// line (the anchor's previous sibling is the line break), splits that line
// into its own block and runs the same element-transformer replace ritual.
export function SoftLineElementMarkdownPlugin({ elements }: { elements: readonly ElementTransformer[] }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => editor.registerUpdateListener(({ tags, dirtyLeaves, editorState, prevEditorState }) => {
    if (tags.has(COLLABORATION_TAG) || tags.has(HISTORIC_TAG)) return;
    if (editor.isComposing()) return;
    const isCompositionEnd = tags.has(COMPOSITION_END_TAG);
    const selection = editorState.read($getSelection);
    const prevSelection = prevEditorState.read($getSelection);
    if (
      !$isRangeSelection(prevSelection)
      || !$isRangeSelection(selection)
      || !selection.isCollapsed()
      || (selection.is(prevSelection) && !isCompositionEnd)
    ) return;
    const anchorKey = selection.anchor.key;
    const anchorOffset = selection.anchor.offset;
    const anchorNode = editorState._nodeMap.get(anchorKey);
    if (
      !$isTextNode(anchorNode)
      || !dirtyLeaves.has(anchorKey)
      || (!isCompositionEnd && anchorOffset !== 1 && anchorOffset > prevSelection.anchor.offset + 1)
    ) return;
    editor.update(() => {
      if ($convertSoftLineElement(anchorNode, anchorOffset, elements)) {
        $addUpdateTag(HISTORY_PUSH_TAG);
      }
    });
  }), [editor, elements]);
  return null;
}

function $convertSoftLineElement(anchorNode: TextNode, anchorOffset: number, elements: readonly ElementTransformer[]): boolean {
  if (anchorNode.hasFormat('code')) return false;
  const parentNode = anchorNode.getParent();
  if (parentNode === null || $isCodeNode(parentNode)) return false;
  if (!$isRootOrShadowRoot(parentNode.getParent())) return false;
  // Only soft-wrapped line starts; block starts are MarkdownShortcutPlugin's
  // job, and its listener is registered first.
  const lineBreak = anchorNode.getPreviousSibling();
  if (!$isLineBreakNode(lineBreak)) return false;
  const textContent = anchorNode.getTextContent();
  if (textContent[anchorOffset - 1] !== ' ') return false;
  for (const { regExp, replace } of elements) {
    const match = textContent.match(regExp);
    const expectedMatchLength = match && match[0].endsWith(' ')
      ? anchorOffset
      : anchorOffset - 1;
    if (!match || match[0].length !== expectedMatchLength) continue;
    const lineBlock = $createParagraphNode();
    parentNode.insertAfter(lineBlock);
    lineBlock.append(anchorNode, ...anchorNode.getNextSiblings());
    lineBreak.remove();
    const nextSiblings = anchorNode.getNextSiblings();
    const [leadingNode, remainderNode] = anchorNode.splitText(anchorOffset);
    const siblings = remainderNode ? [remainderNode, ...nextSiblings] : nextSiblings;
    if (replace(lineBlock, siblings, match, false) === false) return false;
    leadingNode?.remove();
    return true;
  }
  return false;
}

/** Where the caret stands: in a list, in a block of code, or in text. */
function $caretBlock(): 'list' | 'code' | 'text' {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return 'text';
  const anchor = selection.anchor.getNode();
  const chain = [anchor, ...anchor.getParents()];
  return chain.some($isListItemNode) ? 'list' : chain.some($isCodeNode) ? 'code' : 'text';
}

/** Safari ends a composition before it reports the Enter that ended it: only
 *  the key code still says whose key that was. */
const endsComposition = (event: KeyboardEvent) => !event.isComposing && event.keyCode === 229;

export interface EditorKeys {
  /** Enter (with any other key but Shift), Tab, Escape, Up and Down; true when it was used. */
  onKeyDown?: ((event: KeyboardEvent) => boolean) | undefined;
  /** First look at a paste; true when it was taken (a file, a card). */
  onPaste?: ((event: ClipboardEvent) => boolean) | undefined;
  /** `line`: Enter in a block of code goes on writing. */
  enterInCode: 'submit' | 'line';
}

export function CommandPlugin({ onKeyDown, onPaste, enterInCode, namespace }: EditorKeys & { namespace: string }) {
  const [editor] = useLexicalComposerContext();
  const keys = useRef<EditorKeys>({ onKeyDown, onPaste, enterInCode });
  keys.current = { onKeyDown, onPaste, enterInCode };
  const highlightedRef = useRef<Set<NodeKey>>(new Set());

  useEffect(() => {
    // Tab is among them so a menu can take a row without the focus leaving the
    // box; unused, it keeps what the browser does with it.
    const unregister = [KEY_ARROW_UP_COMMAND, KEY_ARROW_DOWN_COMMAND, KEY_ESCAPE_COMMAND, KEY_TAB_COMMAND].map(command => editor.registerCommand(
      command,
      event => (event instanceof KeyboardEvent ? (keys.current.onKeyDown?.(event) ?? false) : false),
      COMMAND_PRIORITY_HIGH,
    ));
    unregister.push(editor.registerCommand(
      KEY_ENTER_COMMAND,
      event => {
        if (!(event instanceof KeyboardEvent)) return false;
        if (endsComposition(event)) return true;
        if (event.isComposing) return false;
        const block = $caretBlock();
        // Shift+Enter is the new line of a text that Enter sends: the next item
        // in a list (an empty one leaves it), the next line of code, and else
        // the editor's own line break. An input method keeps its key.
        if (event.shiftKey && !event.metaKey && !event.ctrlKey) {
          if (block === 'text') return false;
          event.preventDefault();
          return block === 'list'
            ? editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined)
            : editor.dispatchCommand(INSERT_LINE_BREAK_COMMAND, false);
        }
        if (block === 'code' && keys.current.enterInCode === 'line' && !event.metaKey && !event.ctrlKey) return false;
        return keys.current.onKeyDown?.(event) ?? false;
      },
      COMMAND_PRIORITY_HIGH,
    ));
    // Once a chip is selected (NodeSelection), ← / → collapse the caret to
    // the corresponding side of it so the cursor never gets stuck on a chip.
    for (const [command, forward] of [[KEY_ARROW_LEFT_COMMAND, false], [KEY_ARROW_RIGHT_COMMAND, true]] as const) {
      unregister.push(editor.registerCommand(
        command,
        event => {
          const selection = $getSelection();
          if (!$isNodeSelection(selection)) return false;
          const nodes = selection.getNodes();
          if (nodes.length !== 1 || !$isReferenceNode(nodes[0])) return false;
          event?.preventDefault();
          if (forward) nodes[0].selectNext();
          else nodes[0].selectPrevious();
          return true;
        },
        COMMAND_PRIORITY_HIGH,
      ));
    }
    // MD-editor style two-step delete: the first Backspace/Delete next to a
    // reference SELECTS the chip (highlighted via `.is-selected`), the second
    // one actually removes it. Never a one-stroke atomic delete.
    unregister.push(editor.registerCommand(
      KEY_BACKSPACE_COMMAND,
      event => {
        const selection = $getSelection();
        if ($isNodeSelection(selection)) {
          const nodes = selection.getNodes();
          if (nodes.length === 0 || !nodes.every($isReferenceNode)) return false;
          event?.preventDefault();
          for (const node of nodes) node.remove();
          return true;
        }
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
        const anchor = selection.anchor.getNode();
        if (!$isTextNode(anchor)) return false;
        const previous = anchor.getPreviousSibling();
        if (!$isReferenceNode(previous)) return false;
        if (selection.anchor.offset > 0) {
          const before = anchor.getTextContent().slice(0, selection.anchor.offset);
          if (!/^\s+$/.test(before)) return false;
          anchor.spliceText(0, selection.anchor.offset, '');
        }
        event?.preventDefault();
        const nodeSelection = $createNodeSelection();
        nodeSelection.add(previous.getKey());
        $setSelection(nodeSelection);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    ));
    unregister.push(editor.registerCommand(
      KEY_DELETE_COMMAND,
      event => {
        const selection = $getSelection();
        if ($isNodeSelection(selection)) {
          const nodes = selection.getNodes();
          if (nodes.length === 0 || !nodes.every($isReferenceNode)) return false;
          event?.preventDefault();
          for (const node of nodes) node.remove();
          return true;
        }
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
        const anchor = selection.anchor.getNode();
        if (!$isTextNode(anchor)) return false;
        const next = anchor.getNextSibling();
        if (!$isReferenceNode(next)) return false;
        if (selection.anchor.offset < anchor.getTextContentSize()) {
          const after = anchor.getTextContent().slice(selection.anchor.offset);
          if (!/^\s+$/.test(after)) return false;
          anchor.spliceText(selection.anchor.offset, after.length, '');
        }
        event?.preventDefault();
        const nodeSelection = $createNodeSelection();
        nodeSelection.add(next.getKey());
        $setSelection(nodeSelection);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    ));
    // Sync the `.is-selected` highlight onto reference chip DOM elements so
    // the first delete/arrow step is visible (MD-editor selected-block look).
    unregister.push(editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const selection = $getSelection();
        const selected = new Set<NodeKey>();
        if ($isNodeSelection(selection)) {
          for (const node of selection.getNodes()) {
            if ($isReferenceNode(node)) selected.add(node.getKey());
          }
        }
        for (const key of highlightedRef.current) {
          if (!selected.has(key)) editor.getElementByKey(key)?.classList.remove('is-selected');
        }
        for (const key of selected) {
          editor.getElementByKey(key)?.classList.add('is-selected');
        }
        highlightedRef.current = selected;
      });
    }));
    unregister.push(editor.registerCommand(
      COPY_COMMAND,
      event => {
        const selection = $getSelection();
        const clipboardData = nativeClipboardData(event);
        if (!selection || selection.isCollapsed() || !clipboardData) return false;
        event?.preventDefault();
        setLexicalClipboardDataTransfer(
          clipboardData,
          $getClipboardDataFromSelection(selection),
        );
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    ));
    unregister.push(editor.registerCommand(
      CUT_COMMAND,
      event => {
        const selection = $getSelection();
        const clipboardData = nativeClipboardData(event);
        if (!$isRangeSelection(selection) || selection.isCollapsed() || !clipboardData) return false;
        event?.preventDefault();
        setLexicalClipboardDataTransfer(
          clipboardData,
          $getClipboardDataFromSelection(selection),
        );
        selection.removeText();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    ));
    unregister.push(editor.registerCommand(
      PASTE_COMMAND,
      event => {
        if (!event) return false;
        const clipboardEvent = event as ClipboardEvent;
        const clipboardData = nativeClipboardData(clipboardEvent);
        const selection = $getSelection();
        if (clipboardData && $isRangeSelection(selection)) {
          const referencePayload = lexicalClipboardReference(clipboardData);
          if (referencePayload) {
            clipboardEvent.preventDefault();
            if (referencePayload.namespace === namespace) {
              $insertDataTransferForRichText(clipboardData, selection, editor);
            } else {
              // A chip copied from another composer points at context items
              // this composer doesn't own; paste the quoted-label plain text
              // instead of a dangling reference.
              selection.insertText(clipboardData.getData('text/plain'));
            }
            return true;
          }
        }
        if (keys.current.onPaste?.(clipboardEvent)) return true;
        if (!clipboardData || !$isRangeSelection(selection)) return false;
        // Plain words, code, and anything pasted into code: exactly those
        // lines. The library would make a paragraph of each.
        const text = clipboardData.getData('text/plain');
        const plain = !clipboardData.getData('text/html') && !clipboardData.getData('application/x-lexical-editor');
        if (!text || !(plain || isCodeEditorPaste(clipboardData) || $caretBlock() === 'code')) return false;
        clipboardEvent.preventDefault();
        selection.insertRawText(text.replace(/\r\n?/g, '\n'));
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    ));
    // Files dropped on the box go to the form around it.
    unregister.push(editor.registerCommand(DROP_COMMAND, event => Boolean(event.dataTransfer?.types?.includes('Files')), COMMAND_PRIORITY_HIGH));
    return () => unregister.forEach(dispose => dispose());
  }, [editor, namespace]);
  return null;
}
