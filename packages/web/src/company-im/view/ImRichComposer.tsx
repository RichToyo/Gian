/**
 * The company IM composer (M1): WYSIWYG over Lexical with markdown
 * shortcuts, the Aa formatting bar, emoji and @. It sends markdown text
 * (company rooms carry text, @mentions and threads; files, cards and
 * translation stay local, Rev 6). Also used for inline edit
 * (Esc cancels, ⌘↵ saves).
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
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
import { INSERT_ORDERED_LIST_COMMAND, INSERT_UNORDERED_LIST_COMMAND, ListItemNode, ListNode } from '@lexical/list';
import { LinkNode } from '@lexical/link';
import { CodeHighlightNode, CodeNode } from '@lexical/code-core';
import {
  $convertFromMarkdownString, $convertToMarkdownString, BOLD_ITALIC_STAR, BOLD_STAR, BOLD_UNDERSCORE, CODE, INLINE_CODE,
  ITALIC_STAR, ITALIC_UNDERSCORE, LINK, ORDERED_LIST, QUOTE, STRIKETHROUGH, UNORDERED_LIST, type Transformer,
} from '@lexical/markdown';
import {
  $getRoot, $getSelection, $isRangeSelection, COMMAND_PRIORITY_HIGH, FORMAT_TEXT_COMMAND, KEY_ENTER_COMMAND, KEY_ESCAPE_COMMAND,
  type LexicalEditor,
} from 'lexical';
import { AtSign, Bold, Code, Italic, List, ListOrdered, SendHorizontal, Smile, Strikethrough, Type } from 'lucide-react';

const TRANSFORMERS: Transformer[] = [
  QUOTE, UNORDERED_LIST, ORDERED_LIST, CODE, INLINE_CODE, BOLD_ITALIC_STAR, BOLD_STAR, BOLD_UNDERSCORE,
  ITALIC_STAR, ITALIC_UNDERSCORE, STRIKETHROUGH, LINK,
];
const EMOJI = ['👍', '✅', '👀', '🎉', '🙏', '🔥', '😄', '🚀'];

export interface ImRichComposerHandle {
  focus(): void;
  insertText(text: string): void;
  /** The text before the caret in the current paragraph (for @ typeahead). */
  textBeforeCaret(): string;
  /** Replace the last `length` characters before the caret with `text`. */
  replaceBeforeCaret(length: number, text: string): void;
  /** Replace the whole content (Resume a draft). */
  setMarkdown(markdown: string): void;
  clear(): void;
}

export interface ImRichComposerProps {
  placeholder: string;
  initialMarkdown?: string;
  mode?: 'compose' | 'edit';
  /** Resolve true to clear the composer. */
  onSubmit: (markdown: string) => Promise<boolean> | boolean;
  onCancel?: () => void;
  /** Every edit, as markdown (drafts, @ typeahead). */
  onChange?: (markdown: string) => void;
  /** Return true when a key was handled by an overlay (the @ picker). */
  onKeyIntercept?: (key: 'ArrowUp' | 'ArrowDown' | 'Enter' | 'Tab' | 'Escape') => boolean;
  disabled?: boolean;
  disabledNote?: ReactNode;
  /** Above the editor inside the box (the @ picker anchors here). */
  overlay?: ReactNode;
  /** Shown in the footer before the send hint. */
  extra?: ReactNode;
  testId?: string;
  toolbarOpen?: boolean;
}

function EditorBridge({ onReady }: { onReady: (editor: LexicalEditor) => void }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => { onReady(editor); }, [editor, onReady]);
  return null;
}

function KeysPlugin({ mode, submit, cancel, intercept }: {
  mode: 'compose' | 'edit'; submit: () => void; cancel?: () => void;
  intercept?: ImRichComposerProps['onKeyIntercept'];
}) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    const offEnter = editor.registerCommand(KEY_ENTER_COMMAND, event => {
      if (intercept?.('Enter')) { event?.preventDefault(); return true; }
      if (!event) return false;
      const meta = event.metaKey || event.ctrlKey;
      if (mode === 'edit' ? meta : !event.shiftKey && !meta) {
        event.preventDefault();
        submit();
        return true;
      }
      return false;
    }, COMMAND_PRIORITY_HIGH);
    const offEscape = editor.registerCommand(KEY_ESCAPE_COMMAND, event => {
      if (intercept?.('Escape')) { event.preventDefault(); return true; }
      if (mode === 'edit' && cancel) { event.preventDefault(); cancel(); return true; }
      return false;
    }, COMMAND_PRIORITY_HIGH);
    const root = editor.getRootElement();
    const onKey = (event: KeyboardEvent) => {
      if ((event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Tab') && intercept?.(event.key)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    root?.addEventListener('keydown', onKey, true);
    return () => { offEnter(); offEscape(); root?.removeEventListener('keydown', onKey, true); };
  }, [editor, mode, submit, cancel, intercept]);
  return null;
}

export const ImRichComposer = forwardRef<ImRichComposerHandle, ImRichComposerProps>(function ImRichComposer({
  placeholder, initialMarkdown = '', mode = 'compose', onSubmit, onCancel, onChange, onKeyIntercept, disabled = false,
  disabledNote, overlay, extra, testId = 'im-composer', toolbarOpen = false,
}, ref) {
  const editorRef = useRef<LexicalEditor | null>(null);
  const [toolbar, setToolbar] = useState(toolbarOpen || mode === 'edit');
  const [emoji, setEmoji] = useState(false);
  const [empty, setEmpty] = useState(!initialMarkdown.trim());
  const [busy, setBusy] = useState(false);
  const onReady = useCallback((editor: LexicalEditor) => { editorRef.current = editor; }, []);
  const markdown = () => {
    let text = '';
    editorRef.current?.getEditorState().read(() => { text = $convertToMarkdownString(TRANSFORMERS); });
    return text.trim();
  };
  const clear = () => editorRef.current?.update(() => { $getRoot().clear(); });
  const insertText = (text: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    editor.update(() => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertText(text);
      else $getRoot().selectEnd().insertText(text);
    });
  };
  const submit = useCallback(async () => {
    const text = markdown();
    if (!text || disabled || busy) return;
    setBusy(true);
    try { if (await onSubmit(text)) clear(); } finally { setBusy(false); }
  }, [onSubmit, disabled, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  useImperativeHandle(ref, () => ({
    focus: () => editorRef.current?.focus(),
    insertText,
    clear,
    textBeforeCaret: () => {
      let before = '';
      editorRef.current?.getEditorState().read(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
        const node = selection.anchor.getNode();
        before = node.getTextContent().slice(0, selection.anchor.offset);
      });
      return before;
    },
    setMarkdown: markdown => {
      editorRef.current?.update(() => { $convertFromMarkdownString(markdown, TRANSFORMERS); $getRoot().selectEnd(); });
    },
    replaceBeforeCaret: (length, text) => {
      editorRef.current?.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;
        for (let i = 0; i < length; i += 1) selection.deleteCharacter(true);
        selection.insertText(text);
      });
    },
  }));

  const format = (kind: 'bold' | 'italic' | 'strikethrough' | 'code') => editorRef.current?.dispatchCommand(FORMAT_TEXT_COMMAND, kind);
  const initialConfig = {
    namespace: `company-im-${mode}`,
    editable: !disabled,
    nodes: [QuoteNode, ListNode, ListItemNode, LinkNode, CodeNode, CodeHighlightNode],
    onError: (error: Error) => { throw error; },
    editorState: initialMarkdown ? () => $convertFromMarkdownString(initialMarkdown, TRANSFORMERS) : undefined,
    theme: {
      text: { bold: 'imc-b', italic: 'imc-i', strikethrough: 'imc-s', code: 'imc-code' },
      list: { ul: 'imc-ul', ol: 'imc-ol', listitem: 'imc-li' },
      quote: 'imc-quote', code: 'imc-pre', link: 'imc-link', paragraph: 'imc-p',
    },
  };

  return (
    <div className={`imc imc-${mode}${disabled ? ' disabled' : ''}`} data-testid={testId}>
      {overlay}
      <LexicalComposer initialConfig={initialConfig}>
        <EditorBridge onReady={onReady} />
        {toolbar && (
          <div className="imc-toolbar" role="toolbar" aria-label="Formatting">
            <button type="button" aria-label="Bold" title="Bold ⌘B" onMouseDown={e => e.preventDefault()} onClick={() => format('bold')}><Bold /></button>
            <button type="button" aria-label="Italic" title="Italic ⌘I" onMouseDown={e => e.preventDefault()} onClick={() => format('italic')}><Italic /></button>
            <button type="button" aria-label="Strikethrough" onMouseDown={e => e.preventDefault()} onClick={() => format('strikethrough')}><Strikethrough /></button>
            <button type="button" aria-label="Bulleted list" onMouseDown={e => e.preventDefault()}
                    onClick={() => editorRef.current?.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined)}><List /></button>
            <button type="button" aria-label="Numbered list" onMouseDown={e => e.preventDefault()}
                    onClick={() => editorRef.current?.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined)}><ListOrdered /></button>
            <button type="button" aria-label="Code" onMouseDown={e => e.preventDefault()} onClick={() => format('code')}><Code /></button>
          </div>
        )}
        <div className="imc-editor">
          <RichTextPlugin
            contentEditable={<ContentEditable className="imc-input" aria-label={placeholder} data-testid={`${testId}-input`} />}
            placeholder={<div className="imc-placeholder">{placeholder}</div>}
            ErrorBoundary={LexicalErrorBoundary}
          />
        </div>
        <HistoryPlugin />
        <ListPlugin />
        <MarkdownShortcutPlugin transformers={TRANSFORMERS} />
        <OnChangePlugin ignoreSelectionChange={false} onChange={state => {
          state.read(() => {
            const text = $getRoot().getTextContent();
            setEmpty(!text.trim());
            onChange?.($convertToMarkdownString(TRANSFORMERS));
          });
        }} />
        <KeysPlugin mode={mode} submit={() => void submit()} cancel={onCancel} intercept={onKeyIntercept} />
      </LexicalComposer>
      {mode === 'compose' ? (
        <div className="imc-foot">
          <button type="button" className={`imc-tool${toolbar ? ' on' : ''}`} aria-pressed={toolbar} aria-label="Formatting" title="Formatting"
                  onClick={() => setToolbar(v => !v)} disabled={disabled}><Type /></button>
          <span className="imc-emoji-wrap">
            <button type="button" className="imc-tool" aria-label="Emoji" title="Emoji" onClick={() => setEmoji(v => !v)} disabled={disabled}><Smile /></button>
            {emoji && (
              <span className="imc-emoji" role="menu">
                {EMOJI.map(e => <button key={e} type="button" role="menuitem" onClick={() => { insertText(e); setEmoji(false); }}>{e}</button>)}
              </span>
            )}
          </span>
          <button type="button" className="imc-tool" aria-label="Mention someone" title="Mention" disabled={disabled}
                  data-testid={`${testId}-at`} onClick={() => insertText('@')}><AtSign /></button>
          {extra}
          <span className="imc-hint">{disabled ? disabledNote : 'Enter to send · Shift+Enter new line'}</span>
          <button type="button" className="imc-send" aria-label="Send" disabled={disabled || empty || busy}
                  onClick={() => void submit()} data-testid={`${testId}-send`}><SendHorizontal /></button>
        </div>
      ) : (
        <div className="imc-foot edit">
          <span className="imc-hint"><kbd>Esc</kbd> cancel · <kbd>⌘↵</kbd> save</span>
          <button type="button" className="btn sm secondary" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn sm primary" disabled={empty || busy} onClick={() => void submit()} data-testid={`${testId}-save`}>Save</button>
        </div>
      )}
    </div>
  );
});
