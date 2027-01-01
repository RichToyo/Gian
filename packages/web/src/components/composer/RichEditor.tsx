/**
 * The one text box of the app (v0.8.5): what you write in sessions, messages,
 * threads and when you edit. It is formatted as you type and keeps what a
 * place stores (`EditorFormat`): a document with chips, or Markdown.
 *
 * - Enter goes to `onKeyDown` (it sends), Shift+Enter is a new line; an input
 *   method (Chinese, Japanese) keeps its Enter.
 * - A paste goes to `onPaste` first (files, long text); code and plain words
 *   keep their lines, anything else its formats.
 * - `flush` reports a letter the editor has not committed yet (#130).
 * - Undo never leads to another place's words (`set` with `place`), and the
 *   caret is where it was in each of them (box-caret.ts).
 */
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent, type Ref } from 'react';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { MarkdownShortcutPlugin } from '@lexical/react/LexicalMarkdownShortcutPlugin';
import { ListPlugin } from '@lexical/react/LexicalListPlugin';
import { HeadingNode, QuoteNode } from '@lexical/rich-text';
import { ListItemNode, ListNode } from '@lexical/list';
import { LinkNode } from '@lexical/link';
import { CodeHighlightNode, CodeNode } from '@lexical/code-core';
import type { ElementTransformer } from '@lexical/markdown';
import {
  $createParagraphNode, $createRangeSelectionFromDom, $createTextNode, $getRoot, $getSelection, $isElementNode, $isRangeSelection, $isTextNode, $setSelection, BLUR_COMMAND, CLEAR_HISTORY_COMMAND,
  COMMAND_PRIORITY_LOW, HISTORY_MERGE_TAG, KEY_BACKSPACE_COMMAND, type BaseSelection, type ElementNode, type LexicalEditor, type LexicalNode, type RangeSelection,
} from 'lexical';
import type { ComposerReferenceSegment } from '@gian/shared';
import { hasUncommittedEdit } from '../../utils/lexical-uncommitted.js';
import { beforePack } from '../../workbench/carry.js';
import { $caretOf, $keepCaret, registerBox } from './box-caret.js';
import { $trailingInlineContainer, type EditorFormat } from './editor-formats.js';
import { BoundaryFormatPlugin, CommandPlugin, SoftLineElementMarkdownPlugin, type EditorKeys } from './editor-plugins.js';
import { applyFormat, FormatFloat, FormatPlugin, FormatRow, type RichFormat } from './format-bar.js';
import { MentionMarks } from './mention-marks.js';
import { $createReferenceNode, $isReferenceNode, ReferenceNode } from './reference-node.js';
import { SuggestPlugin, type SuggestSource } from './suggest.js';

export interface RichEditorHandle<Value> {
  focus(): void;
  rootElement(): HTMLElement | null;
  /** Another draft. `place`: it belongs to another place, and undo ends here. */
  set(value: Value, options?: { place?: boolean }): void;
  /** Before what is in the box, with a blank line between; the caret stays where it was. Undo ends here, or it would take them away again. */
  putFirst(value: Value): void;
  /** At the caret, also when the focus is in a menu or a picker. */
  insertText(text: string): void;
  /** `@`, `/` or `:` so that its list opens: at the start of a word. */
  insertSign(sign: string): void;
  insertReference(reference: Omit<ComposerReferenceSegment, 'type'>): void;
  /** The chip with this id becomes this one, where it is: no step for undo. */
  turnReference(reference: Omit<ComposerReferenceSegment, 'type'>): void;
  removeReference(id: string): void;
  deleteBackward(): void;
  format(kind: Exclude<RichFormat, 'link'>): void;
  /** Reports an edit the editor has taken but not committed yet, so that
   *  `onChange` has everything typed so far. */
  flush(): void;
}

function $referenceNode(id: string, from: LexicalNode = $getRoot()): ReferenceNode | null {
  if ($isReferenceNode(from)) return from.reference().id === id ? from : null;
  if ($isElementNode(from)) for (const child of from.getChildren()) { const found = $referenceNode(id, child); if (found) return found; }
  return null;
}

const THEME = {
  paragraph: 'composer-rich-paragraph',
  heading: {
    h1: 'composer-md-h composer-md-h1',
    h2: 'composer-md-h composer-md-h2',
    h3: 'composer-md-h composer-md-h3',
    h4: 'composer-md-h composer-md-h4',
    h5: 'composer-md-h composer-md-h5',
    h6: 'composer-md-h composer-md-h6',
  },
  quote: 'composer-md-quote',
  code: 'composer-md-codeblock',
  list: {
    ul: 'composer-md-ul',
    ol: 'composer-md-ol',
    listitem: 'composer-md-li',
    nested: {
      listitem: 'composer-md-li-nested',
    },
  },
  link: 'composer-md-link',
  text: {
    bold: 'composer-md-bold',
    italic: 'composer-md-italic',
    strikethrough: 'composer-md-strikethrough',
    code: 'composer-md-inline-code',
  },
};
const NODES = [ReferenceNode, HeadingNode, QuoteNode, ListNode, ListItemNode, LinkNode, CodeNode, CodeHighlightNode];
const NO_NAMES: readonly string[] = [];

function $appendTarget(): ElementNode {
  const container = $trailingInlineContainer();
  if (container) return container;
  const paragraph = $createParagraphNode();
  $getRoot().append(paragraph);
  return paragraph;
}

/** Whether the editor's selection is a caret somebody sees: only while it has
 *  the focus. Without it, some browsers move it to the start of the text. */
function hasLiveCaret(editor: LexicalEditor): boolean {
  const root = editor.getRootElement();
  return root !== null && document.activeElement !== null && (root === document.activeElement || root.contains(document.activeElement));
}

/** The caret the box was left with, or null when its words are gone. */
function $leftCaret(at: BaseSelection | null): RangeSelection | null {
  try {
    return $isRangeSelection(at) && [at.anchor, at.focus].every(point => {
      const node = point.getNode();
      return node.isAttached() && point.offset <= ($isElementNode(node) ? node.getChildrenSize() : node.getTextContentSize());
    }) ? at.clone() : null;
  } catch { return null; }
}

/** The caret in the box as the browser has it: the editor only takes over a
 *  move of it with the next letter. */
function $caretNow(editor: LexicalEditor): BaseSelection | null {
  const dom = window.getSelection();
  const root = editor.getRootElement();
  try {
    if (dom?.anchorNode && dom.focusNode && root?.contains(dom.anchorNode) && root.contains(dom.focusNode)) return $createRangeSelectionFromDom(dom, editor);
  } catch { /* a place the editor doesn't know */ }
  return null;
}

function Bridge<Value>({ handleRef, place, disabled, format, report }: {
  handleRef: Ref<RichEditorHandle<Value>>;
  place: string | undefined;
  disabled: boolean;
  format: EditorFormat<Value>;
  report: (value: Value) => void;
}) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => editor.setEditable(!disabled), [disabled, editor]);
  // Where the caret was when the focus went to a picker.
  const left = useRef<BaseSelection | null>(null);
  useEffect(() => editor.registerCommand(BLUR_COMMAND, () => {
    left.current = $caretNow(editor) ?? $getSelection()?.clone() ?? null;
    return false;
  }, COMMAND_PRIORITY_LOW), [editor]);
  const placeRef = useRef(place);
  placeRef.current = place;
  // Before another place's words come, and before the box goes.
  useLayoutEffect(() => {
    if (place === undefined) return;
    const keep = () => editor.read('latest', () => $keepCaret(place, hasLiveCaret(editor) ? $caretNow(editor) : left.current));
    const packs = beforePack(keep);
    return () => { packs(); keep(); };
  }, [editor, place]);
  const focus = useCallback(() => {
    if (!hasLiveCaret(editor)) {
      editor.update(() => {
        const now = $getSelection();
        const again = $leftCaret(left.current) ?? (now || placeRef.current === undefined ? null : $caretOf(placeRef.current));
        if (again && !again.is(now)) $setSelection(again);
      }, { discrete: true });
    }
    editor.focus(undefined, { defaultSelection: 'rootEnd' });
    // A box that was drawn a moment ago is not in the editor's hands yet: it would only take the caret.
    const root = editor.getRootElement();
    if (root && document.activeElement !== root) root.focus({ preventScroll: true });
  }, [editor]);
  useLayoutEffect(() => {
    let forget: (() => void) | null = null;
    const off = editor.registerRootListener(root => {
      forget?.();
      forget = root ? registerBox(root, place, focus) : null;
    });
    return () => { off(); forget?.(); };
  }, [editor, focus, place]);
  useImperativeHandle(handleRef, () => {
    /** The caret to put something at, or null: at the end then. */
    const $caret = () => {
      if (hasLiveCaret(editor)) return $getSelection();
      const again = $leftCaret(left.current);
      if (again) $setSelection(again);
      return again;
    };
    const $safeCaret = () => { try { return $caret(); } catch { return null; } };
    /** Something stands right before the caret, so what goes in needs a space first. */
    const $joined = (): boolean => {
      const at = $safeCaret();
      const before = (node: LexicalNode | null): boolean => node !== null && ($isReferenceNode(node) || /\S$/.test(node.getTextContent()));
      if (!$isRangeSelection(at)) return before($appendTarget().getLastChild());
      const node = at.isBackward() ? at.focus.getNode() : at.anchor.getNode();
      const offset = at.isBackward() ? at.focus.offset : at.anchor.offset;
      if (!$isTextNode(node)) return before($isElementNode(node) && offset > 0 ? node.getChildAtIndex(offset - 1) : null);
      return offset > 0 ? /\S$/.test(node.getTextContent().slice(0, offset)) : before(node.getPreviousSibling());
    };
    const insert = (text: string) => editor.update(() => {
      const node = $createTextNode(text);
      const selection = $safeCaret();
      if ($isRangeSelection(selection)) selection.insertNodes([node]);
      else $appendTarget().append(node);
      node.selectEnd();
      left.current = $getSelection()?.clone() ?? null;
    }, { discrete: true });
    return {
      focus,
      rootElement: () => editor.getRootElement(),
      set: (value, options) => {
        left.current = null;
        // If the caret was in the box: where it was in this place, else behind the new words. A box without one stays so.
        const live = hasLiveCaret(editor);
        editor.update(() => {
          format.write(value);
          const again = live && options?.place && placeRef.current !== undefined ? $caretOf(placeRef.current) : null;
          if (again || !live) $setSelection(again); else $getRoot().selectEnd();
        }, { discrete: true });
        if (options?.place) editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      },
      putFirst: value => {
        editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
        editor.update(() => {
          const at = $getSelection()?.clone() ?? null;
          const here = $getRoot().getTextContent().trim() === '' ? [] : $getRoot().getChildren();
          format.write(value);
          $getRoot().append(...here);
          if (here.length > 0) $setSelection(at);
          else if (hasLiveCaret(editor)) $getRoot().selectEnd();
          else $setSelection(null);
        }, { discrete: true });
      },
      insertText: insert,
      insertSign: sign => {
        let joined = false;
        editor.update(() => { joined = $joined(); }, { discrete: true });
        insert(joined ? ` ${sign}` : sign);
      },
      insertReference: reference => {
        editor.update(() => {
          const trailing = $createTextNode(' ');
          const nodes = [...($joined() ? [$createTextNode(' ')] : []), $createReferenceNode(reference), trailing];
          const selection = $safeCaret();
          if ($isRangeSelection(selection)) selection.insertNodes(nodes);
          else $appendTarget().append(...nodes);
          trailing.selectEnd();
          left.current = $getSelection()?.clone() ?? null;
        }, { discrete: true });
      },
      turnReference: reference => {
        editor.update(() => { $referenceNode(reference.id)?.replace($createReferenceNode(reference)); }, { discrete: true, tag: HISTORY_MERGE_TAG });
      },
      removeReference: id => {
        editor.update(() => { $referenceNode(id)?.remove(); }, { discrete: true });
      },
      deleteBackward: () => { editor.dispatchCommand(KEY_BACKSPACE_COMMAND, new KeyboardEvent('keydown', { key: 'Backspace' })); },
      format: kind => applyFormat(editor, kind),
      flush: () => {
        if (hasUncommittedEdit(editor, () => JSON.stringify(format.read()))) report(editor.read('pending', format.read));
      },
    };
  }, [editor, focus, format, report]);
  return null;
}

export interface RichEditorProps<Value> extends EditorKeys {
  handle: Ref<RichEditorHandle<Value>>;
  /** Where the draft belongs: its caret is kept while you are somewhere else. */
  place?: string | undefined;
  format: EditorFormat<Value>;
  initial: Value;
  disabled?: boolean;
  placeholder: string;
  ariaLabel?: string | undefined;
  testId?: string | undefined;
  onChange: (value: Value) => void;
  onReferenceActivate?: ((id: string, referenceType: ComposerReferenceSegment['referenceType'], anchor: HTMLElement) => void) | undefined;
  /** The lists for `@`, `/` and `:`. Keep the array while nothing in it changed. */
  suggest?: readonly SuggestSource[] | undefined;
  /** Picked names: each `@Name` of them in the words is marked. */
  mentionNames?: readonly string[] | undefined;
  /** The formatting row's test ID while the row shows. */
  formatRow?: string | null | undefined;
}

export function RichEditor<Value>({
  handle, place, format, initial, disabled = false, placeholder, ariaLabel, testId, onChange, onKeyDown, onPaste, enterInCode, onReferenceActivate, suggest,
  mentionNames = NO_NAMES, formatRow = null,
}: RichEditorProps<Value>) {
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const report = useCallback((value: Value) => changeRef.current(value), []);
  const namespace = useRef(`GianComposer-${crypto.randomUUID()}`).current;
  const elements = useMemo(() => format.transformers.filter((transformer): transformer is ElementTransformer => transformer.type === 'element'), [format]);
  const initialConfig = {
    namespace,
    nodes: NODES,
    editable: !disabled,
    editorState: () => format.write(initial),
    // The box goes back to what it held before the change that failed.
    onError(error: Error) { console.error('The text box could not take a change', error); },
    theme: THEME,
  };

  function activateReference(event: ReactMouseEvent<HTMLElement>): void {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-reference-id]') : null;
    const { referenceId, referenceType } = target?.dataset ?? {};
    if (!target || !referenceId || (referenceType !== 'attachment' && referenceType !== 'context')) return;
    event.preventDefault();
    onReferenceActivate?.(referenceId, referenceType, target);
  }

  return (
    <LexicalComposer initialConfig={initialConfig}>
      {/* Before the box itself: it keeps the caret while the box is still there. */}
      <Bridge handleRef={handle} place={place} disabled={disabled} format={format} report={report} />
      {!disabled && formatRow && <FormatRow testId={formatRow} />}
      <div className="composer-rich-wrap">
        {mentionNames.length > 0 && <MentionMarks names={mentionNames} />}
        <RichTextPlugin
          contentEditable={(
            <ContentEditable
              className="composer-rich-editor"
              data-testid={testId}
              aria-label={ariaLabel ?? placeholder}
              aria-multiline
              aria-placeholder={placeholder}
              placeholder={<div className="composer-rich-placeholder">{placeholder}</div>}
              onClick={activateReference}
            />
          )}
          ErrorBoundary={LexicalErrorBoundary}
        />
      </div>
      <HistoryPlugin />
      <ListPlugin />
      <MarkdownShortcutPlugin transformers={format.transformers} />
      <SoftLineElementMarkdownPlugin elements={elements} />
      <BoundaryFormatPlugin />
      <FormatPlugin />
      {!disabled && !formatRow && <FormatFloat />}
      <OnChangePlugin ignoreSelectionChange onChange={state => report(state.read(format.read))} />
      <CommandPlugin namespace={namespace} onKeyDown={onKeyDown} onPaste={onPaste} enterInCode={enterInCode} />
      {!disabled && suggest && suggest.length > 0 && <SuggestPlugin sources={suggest} />}
    </LexicalComposer>
  );
}
