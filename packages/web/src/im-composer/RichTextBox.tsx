/**
 * The local IM composer's WYSIWYG box (PRD §4.9, M1.10): lane 1's Lexical
 * setup (markdown shortcuts and its transformers),
 * bound to the scope draft's markdown so drafts, client keys, @ picks and
 * the existing paste / upload rules keep working.
 *
 * - Enter sends from prose, quotes and lists; Shift+Enter inserts a line break
 *   in prose and quotes, or the next list item in a list (exiting an empty
 *   item). Enter stays in a code block. Cmd/Ctrl+Enter sends from anywhere,
 *   and IME composition never sends.
 * - A paste goes to `onPaste` first (images, files, paths, large text fold
 *   into chips); plain text the composer leaves inline goes to Lexical.
 * - Dropped files bubble to the composer form (its drop rules).
 * - v0.8.2 (im.md §9, §11, D-09): the same box edits a sent message
 *   (`submitOn: 'mod-enter'`: Enter is a new line, ⌘↵ saves, Esc cancels),
 *   so there is one IM editor. ↑ in an empty box asks to edit your last
 *   message (`onArrowUpEmpty`), and a non-empty selection is reported
 *   (`onSelectionChange`) so the format toolbar can show for it.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LexicalTypeaheadMenuPlugin, MenuOption, useBasicTypeaheadTriggerMatch } from '@lexical/react/LexicalTypeaheadMenuPlugin';
import { BotAvatar } from '../components/AssistantAvatar.js';
import type { ConversationActor } from '../conversations/shared-types.js';
import { mentionRanges, type MentionTarget } from '../conversations/mentions.js';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { hasUncommittedEdit } from '../utils/lexical-uncommitted.js';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { ListPlugin } from '@lexical/react/LexicalListPlugin';
import { MarkdownShortcutPlugin } from '@lexical/react/LexicalMarkdownShortcutPlugin';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { QuoteNode } from '@lexical/rich-text';
import { $isListNode, INSERT_ORDERED_LIST_COMMAND, INSERT_UNORDERED_LIST_COMMAND, ListItemNode, ListNode } from '@lexical/list';
import { $isLinkNode, LinkNode, TOGGLE_LINK_COMMAND } from '@lexical/link';
import { $createCodeNode, $isCodeNode, CodeHighlightNode, CodeNode } from '@lexical/code-core';
import { $createQuoteNode } from '@lexical/rich-text';
import { $setBlocksType } from '@lexical/selection';
import {
  $convertFromMarkdownString, $convertToMarkdownString, BOLD_ITALIC_STAR, BOLD_STAR, BOLD_UNDERSCORE, CODE, INLINE_CODE,
  ITALIC_STAR, ITALIC_UNDERSCORE, LINK, ORDERED_LIST, QUOTE, STRIKETHROUGH, UNORDERED_LIST, type Transformer,
} from '@lexical/markdown';
import {
  $createParagraphNode, $getRoot, $getSelection, $isRangeSelection, $isTextNode, $selectAll, COMMAND_PRIORITY_CRITICAL, COMMAND_PRIORITY_HIGH, DROP_COMMAND, FORMAT_TEXT_COMMAND,
  INSERT_PARAGRAPH_COMMAND, KEY_ARROW_UP_COMMAND, KEY_ENTER_COMMAND, KEY_ESCAPE_COMMAND, PASTE_COMMAND, type LexicalEditor, type TextFormatType,
} from 'lexical';

export const RICH_TRANSFORMERS: Transformer[] = [
  QUOTE, UNORDERED_LIST, ORDERED_LIST, CODE, INLINE_CODE, BOLD_ITALIC_STAR, BOLD_STAR, BOLD_UNDERSCORE,
  ITALIC_STAR, ITALIC_UNDERSCORE, STRIKETHROUGH, LINK,
];

const boxMarkdown = () => $convertToMarkdownString(RICH_TRANSFORMERS, undefined, true);

export type RichFormat = TextFormatType | 'link' | 'ul' | 'ol' | 'quote' | 'codeblock' | 'clear';

export interface RichTextBoxHandle {
  focus(): void;
  insertText(text: string): void;
  format(kind: RichFormat): void;
  /** Reports an edit Lexical has taken but not committed yet, so that
   *  `onChange` has everything typed so far. */
  flush(): void;
}

export interface RichTextBoxProps {
  mentionBots?: readonly ConversationActor[];
  onPick?: (id: string, name: string) => void;
  /** The picked members' names: each `@Name` of them in the words is highlighted (v0.8.4). */
  mentionNames?: readonly string[];
  value: string;
  onChange: (markdown: string) => void;
  onSubmit: () => void;
  /** First look at a paste; true when the composer took it (chips). */
  onPaste: (event: ClipboardEvent) => boolean;
  placeholder: string;
  disabled?: boolean;
  testId: string;
  /** `enter` (compose, thread): Enter sends. `mod-enter` (edit): only ⌘↵ / Ctrl+↵ saves; Enter is a new line. */
  submitOn?: 'enter' | 'mod-enter';
  /** Esc in the box; true when it was used (an edit cancelled). */
  onEscape?: () => boolean;
  /** ↑ with no modifier in an empty box; true when it was used (your last message opens for edit). */
  onArrowUpEmpty?: () => boolean;
  /** Whether a non-empty range is selected (the format toolbar shows for it). */
  onSelectionChange?: (selected: boolean) => void;
}

function inList(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return false;
  return $isListNode(selection.anchor.getNode().getTopLevelElement());
}

function inCode(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return false;
  return $isCodeNode(selection.anchor.getNode().getTopLevelElement());
}

function Bridge({ onReady, value, emitted }: { onReady: (editor: LexicalEditor) => void; value: string; emitted: { current: string } }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => { onReady(editor); }, [editor, onReady]);
  // The draft changed from outside (an @ pick, a sent message cleared, another scope): show it.
  // In the same step as the render: a letter typed between the two would look
  // like an older draft from outside, and the box would go back to that.
  useLayoutEffect(() => {
    if (value === emitted.current) return;
    emitted.current = value;
    editor.update(() => {
      const root = $getRoot();
      if (!value) {
        root.clear().append($createParagraphNode());
        return;
      }
      $convertFromMarkdownString(value, RICH_TRANSFORMERS, undefined, true);
      root.selectEnd();
    });
  }, [editor, value, emitted]);
  return null;
}

function KeysPlugin({ submit, paste, submitOn, escape, arrowUpEmpty, selection }: {
  submit: () => void; paste: (event: ClipboardEvent) => boolean; submitOn: 'enter' | 'mod-enter';
  escape?: () => boolean; arrowUpEmpty?: () => boolean; selection?: (selected: boolean) => void;
}) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    const offEnter = editor.registerCommand(KEY_ENTER_COMMAND, event => {
      if (!event || event.isComposing) return false;
      if (event.metaKey || event.ctrlKey) { event.preventDefault(); submit(); return true; }
      if (submitOn === 'mod-enter') return false;
      if (event.shiftKey && inList()) {
        event.preventDefault();
        return editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
      }
      if (event.shiftKey || inCode()) return false;
      event.preventDefault();
      submit();
      return true;
    }, COMMAND_PRIORITY_HIGH);
    const offPaste = editor.registerCommand(PASTE_COMMAND, event => ('clipboardData' in event ? paste(event as ClipboardEvent) : false), COMMAND_PRIORITY_HIGH);
    // Files dropped on the box go to the composer's drop rules (the form).
    const offDrop = editor.registerCommand(DROP_COMMAND, event => Boolean(event.dataTransfer?.types?.includes('Files')), COMMAND_PRIORITY_HIGH);
    const offEscape = editor.registerCommand(KEY_ESCAPE_COMMAND, event => {
      if (!escape?.()) return false;
      event.preventDefault();
      return true;
    }, COMMAND_PRIORITY_HIGH);
    const offUp = editor.registerCommand(KEY_ARROW_UP_COMMAND, event => {
      if (!arrowUpEmpty || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing) return false;
      const empty = editor.getEditorState().read(() => $getRoot().getTextContent().trim() === '');
      if (!empty || !arrowUpEmpty()) return false;
      event.preventDefault();
      return true;
    }, COMMAND_PRIORITY_HIGH);
    const offSelection = selection ? editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const current = $getSelection();
        selection($isRangeSelection(current) && !current.isCollapsed() && current.getTextContent().trim() !== '');
      });
    }) : () => undefined;
    return () => { offEnter(); offPaste(); offDrop(); offEscape(); offUp(); offSelection(); };
  }, [editor, submit, paste, submitOn, escape, arrowUpEmpty, selection]);
  return null;
}

// ── v0.8.4 WS-B1: picked @Name highlights ──────────────────────────────────
//
// The words stay plain text in Lexical (the draft is Markdown; the wire
// format is unchanged). A layer behind the editable box draws a soft,
// rounded pill under each picked `@Name`, from the DOM ranges of the text
// Lexical rendered, so the caret, IME composition, paste, undo and the @
// menu work exactly as before. Where the CSS Custom Highlight API exists
// (Chromium, Safari), the same ranges also take the pill's text colour.

interface MentionMark { left: number; top: number; width: number; height: number }

/** Every editor's mention ranges, painted as one `::highlight(im-mention)`. */
const highlightRanges = new Map<object, Range[]>();
function paintHighlights(owner: object, ranges: Range[]): void {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightType = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (ranges.length) highlightRanges.set(owner, ranges); else highlightRanges.delete(owner);
  if (!registry || !HighlightType) return;
  const all = [...highlightRanges.values()].flat();
  if (all.length) registry.set('im-mention', new HighlightType(...all));
  else registry.delete('im-mention');
}

const sameMarks = (a: readonly MentionMark[], b: readonly MentionMark[]) => a.length === b.length
  && a.every((mark, i) => mark.left === b[i]!.left && mark.top === b[i]!.top && mark.width === b[i]!.width && mark.height === b[i]!.height);

function MentionHighlights({ names }: { names: readonly string[] }) {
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
        if (!text.includes('@') || node.parentElement?.closest('code, pre, .imc-code, .imc-pre')) continue;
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
    <div ref={layer} className="imc-mention-layer" aria-hidden data-testid="imc-mention-layer" data-count={marks.length}>
      {marks.map((mark, index) => (
        <span key={index} className="imc-mention-mark" style={{ left: mark.left, top: mark.top, width: mark.width, height: mark.height }} />
      ))}
    </div>
  );
}

class BotOption extends MenuOption {
  constructor(readonly bot: ConversationActor) { super(bot.id); }
}

function BotTypeahead({ bots, pick }: { bots: readonly ConversationActor[]; pick: (bot: ConversationActor) => void }) {
  const [query, setQuery] = useState<string | null>(null);
  const match = useBasicTypeaheadTriggerMatch('@', { minLength: 0 });
  const options = useMemo(() => bots.filter(bot => bot.name.toLocaleLowerCase().includes((query ?? '').toLocaleLowerCase()))
    .map(bot => new BotOption(bot)), [bots, query]);
  return <LexicalTypeaheadMenuPlugin
    commandPriority={COMMAND_PRIORITY_CRITICAL}
    triggerFn={(text, editor) => inCode() ? null : match(text, editor)}
    onQueryChange={setQuery}
    options={options}
    onSelectOption={({ bot }, node, close) => {
      if (node) {
        node.setTextContent(`@${bot.name} `).selectEnd();
        pick(bot);
      }
      close();
    }}
    menuRenderFn={(_, { selectedIndex, selectOptionAndCleanUp, setHighlightedIndex }) => options.length ? (
      <div className="grp-pop grp-pop-up imc-bot-menu">
        <ul className="grp-list" role="listbox">
          {options.map((option, index) => (
            <li key={option.key} ref={option.setRefElement} role="option" aria-selected={selectedIndex === index}
                onMouseEnter={() => setHighlightedIndex(index)} onMouseDown={event => event.preventDefault()}
                onClick={() => selectOptionAndCleanUp(option)}>
              <BotAvatar bot={option.bot} remote={option.bot.remote ? { avatarUrl: option.bot.avatarUrl } : undefined} />
              <span className="grp-name">@{option.bot.name}</span>
              {option.bot.remote && <small>{option.bot.remote.environmentName}</small>}
            </li>
          ))}
        </ul>
      </div>
    ) : null}
  />;
}

export const RichTextBox = forwardRef<RichTextBoxHandle, RichTextBoxProps>(function RichTextBox({
  mentionBots, onPick, mentionNames,
  value, onChange, onSubmit, onPaste, placeholder, disabled = false, testId, submitOn = 'enter', onEscape, onArrowUpEmpty, onSelectionChange,
}, ref) {
  const editorRef = useRef<LexicalEditor | null>(null);
  const emitted = useRef(value);
  const onReady = useCallback((editor: LexicalEditor) => { editorRef.current = editor; }, []);
  useEffect(() => { editorRef.current?.setEditable(!disabled); }, [disabled]);
  /** Tells the draft what is in the box, if that is new. In an editor read or update. */
  const report = () => {
    const markdown = boxMarkdown();
    if (markdown === emitted.current) return;
    emitted.current = markdown;
    onChange(markdown);
  };
  useImperativeHandle(ref, () => ({
    flush: () => {
      const editor = editorRef.current;
      if (editor && hasUncommittedEdit(editor, boxMarkdown)) editor.read('pending', report);
    },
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
      if (kind === 'clear') {
        editor.update(() => {
          const current = $getSelection();
          if (!$isRangeSelection(current)) return;
          const selection = current.isCollapsed() ? $selectAll() : current;
          const selectedNodes = selection.getNodes();
          const textNodes = selectedNodes.filter($isTextNode);
          const links = new Set<LinkNode>();
          for (const node of selectedNodes) {
            if ($isLinkNode(node)) links.add(node);
            const parent = node.getParent();
            if ($isLinkNode(parent)) links.add(parent);
          }
          editor.dispatchCommand(TOGGLE_LINK_COMMAND, null);
          for (const link of links) {
            if (!link.isAttached()) continue;
            for (const child of link.getChildren()) link.insertBefore(child);
            link.remove();
          }
          $setBlocksType(selection, () => $createParagraphNode());
          for (const node of textNodes) node.setFormat(0);
          if (current.isCollapsed()) $getRoot().selectEnd();
        });
      } else if (kind === 'ul') editor.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined);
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
    editorState: value ? () => $convertFromMarkdownString(value, RICH_TRANSFORMERS, undefined, true) : undefined,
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
        {mentionNames?.length ? <MentionHighlights names={mentionNames} /> : null}
        {mentionBots?.length && onPick ? <BotTypeahead bots={mentionBots} pick={bot => {
          // Commit the replacement before recording the ID so the draft does not append a second tag.
          report();
          onPick(bot.id, bot.name);
        }} /> : null}
        <RichTextPlugin
          contentEditable={<ContentEditable className="imc-input" aria-label={placeholder} aria-multiline data-testid={`${testId}-input`} />}
          placeholder={<div className="imc-placeholder">{placeholder}</div>}
          ErrorBoundary={LexicalErrorBoundary}
        />
      </div>
      <HistoryPlugin />
      <ListPlugin />
      <MarkdownShortcutPlugin transformers={RICH_TRANSFORMERS} />
      <OnChangePlugin ignoreSelectionChange onChange={state => state.read(report)} />
      <KeysPlugin submit={onSubmit} paste={onPaste} submitOn={submitOn} escape={onEscape} arrowUpEmpty={onArrowUpEmpty} selection={onSelectionChange} />
    </LexicalComposer>
  );
});
