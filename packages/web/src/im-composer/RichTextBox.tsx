/**
 * The local IM composer's WYSIWYG box (PRD §4.9, M1.10): lane 1's Lexical
 * setup (markdown shortcuts and the same transformers as ImRichComposer),
 * bound to the scope draft's markdown so drafts, client keys, @ picks and
 * the existing paste / upload rules keep working.
 *
 * - Enter sends; Shift+Enter is a new line; inside a list or a code block
 *   Enter stays in the block (⌘/Ctrl+Enter sends from anywhere).
 * - A paste goes to `onPaste` first (images, files, paths, large text fold
 *   into chips); plain text the composer leaves inline goes to Lexical.
 * - Dropped files bubble to the composer form (its drop rules).
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { ListPlugin } from '@lexical/react/LexicalListPlugin';
import { MarkdownShortcutPlugin } from '@lexical/react/LexicalMarkdownShortcutPlugin';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { QuoteNode } from '@lexical/rich-text';
import { $isListNode, INSERT_ORDERED_LIST_COMMAND, INSERT_UNORDERED_LIST_COMMAND, ListItemNode, ListNode } from '@lexical/list';
import { LinkNode, TOGGLE_LINK_COMMAND } from '@lexical/link';
import { $createCodeNode, $isCodeNode, CodeHighlightNode, CodeNode } from '@lexical/code-core';
import { $createQuoteNode } from '@lexical/rich-text';
import { $setBlocksType } from '@lexical/selection';
import {
  $convertFromMarkdownString, $convertToMarkdownString, BOLD_ITALIC_STAR, BOLD_STAR, BOLD_UNDERSCORE, CODE, INLINE_CODE,
  ITALIC_STAR, ITALIC_UNDERSCORE, LINK, ORDERED_LIST, QUOTE, STRIKETHROUGH, UNORDERED_LIST, type Transformer,
} from '@lexical/markdown';
import {
  $createParagraphNode, $getRoot, $getSelection, $isRangeSelection, COMMAND_PRIORITY_HIGH, DROP_COMMAND, FORMAT_TEXT_COMMAND, KEY_ENTER_COMMAND,
  PASTE_COMMAND, type LexicalEditor, type TextFormatType,
} from 'lexical';

export const RICH_TRANSFORMERS: Transformer[] = [
  QUOTE, UNORDERED_LIST, ORDERED_LIST, CODE, INLINE_CODE, BOLD_ITALIC_STAR, BOLD_STAR, BOLD_UNDERSCORE,
  ITALIC_STAR, ITALIC_UNDERSCORE, STRIKETHROUGH, LINK,
];

export type RichFormat = TextFormatType | 'link' | 'ul' | 'ol' | 'quote' | 'codeblock';

export interface RichTextBoxHandle {
  focus(): void;
  insertText(text: string): void;
  format(kind: RichFormat): void;
}

export interface RichTextBoxProps {
  value: string;
  onChange: (markdown: string) => void;
  onSubmit: () => void;
  /** First look at a paste; true when the composer took it (chips). */
  onPaste: (event: ClipboardEvent) => boolean;
  placeholder: string;
  disabled?: boolean;
  testId: string;
}

/** Whether the caret is inside a list or a code block (Enter stays there). */
function inBlock(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return false;
  const top = selection.anchor.getNode().getTopLevelElement();
  return $isListNode(top) || $isCodeNode(top);
}

function Bridge({ onReady, value, emitted }: { onReady: (editor: LexicalEditor) => void; value: string; emitted: { current: string } }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => { onReady(editor); }, [editor, onReady]);
  // The draft changed from outside (an @ pick, a sent message cleared, another scope): show it.
  useEffect(() => {
    if (value === emitted.current) return;
    emitted.current = value;
    editor.update(() => {
      const root = $getRoot();
      if (!value) {
        root.clear().append($createParagraphNode());
        return;
      }
      $convertFromMarkdownString(value, RICH_TRANSFORMERS);
      root.selectEnd();
    });
  }, [editor, value, emitted]);
  return null;
}

function KeysPlugin({ submit, paste }: { submit: () => void; paste: (event: ClipboardEvent) => boolean }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    const offEnter = editor.registerCommand(KEY_ENTER_COMMAND, event => {
      if (!event || event.isComposing) return false;
      if (event.metaKey || event.ctrlKey) { event.preventDefault(); submit(); return true; }
      if (event.shiftKey || inBlock()) return false;
      event.preventDefault();
      submit();
      return true;
    }, COMMAND_PRIORITY_HIGH);
    const offPaste = editor.registerCommand(PASTE_COMMAND, event => ('clipboardData' in event ? paste(event as ClipboardEvent) : false), COMMAND_PRIORITY_HIGH);
    // Files dropped on the box go to the composer's drop rules (the form).
    const offDrop = editor.registerCommand(DROP_COMMAND, event => Boolean(event.dataTransfer?.types?.includes('Files')), COMMAND_PRIORITY_HIGH);
    return () => { offEnter(); offPaste(); offDrop(); };
  }, [editor, submit, paste]);
  return null;
}

export const RichTextBox = forwardRef<RichTextBoxHandle, RichTextBoxProps>(function RichTextBox({ value, onChange, onSubmit, onPaste, placeholder, disabled = false, testId }, ref) {
  const editorRef = useRef<LexicalEditor | null>(null);
  const emitted = useRef(value);
  const onReady = useCallback((editor: LexicalEditor) => { editorRef.current = editor; }, []);
  useEffect(() => { editorRef.current?.setEditable(!disabled); }, [disabled]);
  useImperativeHandle(ref, () => ({
    focus: () => editorRef.current?.focus(),
    insertText: text => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      editor.update(() => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText(text);
        else $getRoot().selectEnd().insertText(text);
      });
    },
    format: kind => {
      const editor = editorRef.current;
      if (!editor) return;
      if (kind === 'ul') editor.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined);
      else if (kind === 'ol') editor.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined);
      else if (kind === 'link') {
        const url = globalThis.prompt?.('Link');
        if (url) editor.dispatchCommand(TOGGLE_LINK_COMMAND, url);
      } else if (kind === 'quote' || kind === 'codeblock') {
        editor.update(() => {
          const selection = $getSelection();
          if ($isRangeSelection(selection)) $setBlocksType(selection, () => (kind === 'quote' ? $createQuoteNode() : $createCodeNode()));
        });
      } else editor.dispatchCommand(FORMAT_TEXT_COMMAND, kind);
      editor.focus();
    },
  }));
  const initialConfig = {
    namespace: 'local-im-composer',
    editable: !disabled,
    nodes: [QuoteNode, ListNode, ListItemNode, LinkNode, CodeNode, CodeHighlightNode],
    onError: (error: Error) => { console.error('IM editor update failed', error); },
    editorState: value ? () => $convertFromMarkdownString(value, RICH_TRANSFORMERS) : undefined,
    theme: {
      text: { bold: 'imc-b', italic: 'imc-i', strikethrough: 'imc-s', code: 'imc-code' },
      list: { ul: 'imc-ul', ol: 'imc-ol', listitem: 'imc-li' },
      quote: 'imc-quote', code: 'imc-pre', link: 'imc-link', paragraph: 'imc-p',
    },
  };
  return (
    <LexicalComposer initialConfig={initialConfig}>
      <Bridge onReady={onReady} value={value} emitted={emitted} />
      <div className="imc-editor cv-rich-editor">
        <RichTextPlugin
          contentEditable={<ContentEditable className="imc-input" aria-label={placeholder} aria-multiline data-testid={`${testId}-input`} />}
          placeholder={<div className="imc-placeholder">{placeholder}</div>}
          ErrorBoundary={LexicalErrorBoundary}
        />
      </div>
      <HistoryPlugin />
      <ListPlugin />
      <MarkdownShortcutPlugin transformers={RICH_TRANSFORMERS} />
      <OnChangePlugin ignoreSelectionChange onChange={state => {
        state.read(() => {
          const markdown = $convertToMarkdownString(RICH_TRANSFORMERS);
          if (markdown === emitted.current) return;
          emitted.current = markdown;
          onChange(markdown);
        });
      }} />
      <KeysPlugin submit={onSubmit} paste={onPaste} />
    </LexicalComposer>
  );
});
