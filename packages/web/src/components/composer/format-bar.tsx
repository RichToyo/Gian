/**
 * Formatting in a text box (v0.8.5): one set of buttons, as a row in the box
 * (its button shows and hides it) or over the words you select while that row
 * is hidden. Both say what the selection has, and give a link its own field.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bold, Code, Italic, Link2, List, ListOrdered, RemoveFormatting, SquareCode, Strikethrough, TextQuote, type LucideIcon } from 'lucide-react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { $setBlocksType } from '@lexical/selection';
import { $createCodeNode, $isCodeNode } from '@lexical/code-core';
import { $createLinkNode, $isLinkNode, $toggleLink, TOGGLE_LINK_COMMAND, type LinkNode } from '@lexical/link';
import { $isListItemNode, $isListNode, INSERT_ORDERED_LIST_COMMAND, INSERT_UNORDERED_LIST_COMMAND, REMOVE_LIST_COMMAND } from '@lexical/list';
import { $createQuoteNode, $isQuoteNode } from '@lexical/rich-text';
import {
  $createParagraphNode, $createTextNode, $getRoot, $getSelection, $isRangeSelection, $isTextNode, $selectAll, $setSelection, COMMAND_PRIORITY_LOW,
  COMMAND_PRIORITY_NORMAL, FORMAT_TEXT_COMMAND, KEY_MODIFIER_COMMAND, SELECTION_CHANGE_COMMAND, type LexicalEditor, type LexicalNode, type RangeSelection,
  type TextFormatType,
} from 'lexical';
import { useT } from '../../i18n/index.js';
import { IconButton, Input } from '../../ui/index.js';
import { type KeyId, comboMatches, FIXED_KEYS } from '../../shortcut-prefs.js';
import { ofInputMethod } from '../../ui/LiveInput.js';

export type RichFormat = 'bold' | 'italic' | 'strikethrough' | 'link' | 'ol' | 'ul' | 'quote' | 'code' | 'codeblock' | 'clear';

/** The buttons in their order; a gap after each group. */
const FORMATS: ReadonlyArray<ReadonlyArray<{ kind: RichFormat; icon: LucideIcon; id: string; label: string; command?: KeyId }>> = [
  [
    { kind: 'bold', icon: Bold, id: 'bold', label: 'composer.format.bold', command: 'format.bold' },
    { kind: 'italic', icon: Italic, id: 'italic', label: 'composer.format.italic', command: 'format.italic' },
    { kind: 'strikethrough', icon: Strikethrough, id: 'strikethrough', label: 'composer.format.strikethrough', command: 'format.strikethrough' },
  ],
  [{ kind: 'link', icon: Link2, id: 'link', label: 'composer.format.link' }],
  [
    { kind: 'ol', icon: ListOrdered, id: 'ordered-list', label: 'composer.format.orderedList' },
    { kind: 'ul', icon: List, id: 'bullet-list', label: 'composer.format.bulletList' },
  ],
  [{ kind: 'quote', icon: TextQuote, id: 'quote', label: 'composer.format.quote' }],
  [
    { kind: 'code', icon: Code, id: 'inline-code', label: 'composer.format.inlineCode', command: 'format.inlineCode' },
    { kind: 'codeblock', icon: SquareCode, id: 'code-block', label: 'composer.format.codeBlock' },
  ],
  [{ kind: 'clear', icon: RemoveFormatting, id: 'clear', label: 'composer.format.clearFormat' }],
];

type BlockKind = 'paragraph' | 'quote' | 'codeblock' | 'ul' | 'ol';
type FormatState = ReadonlySet<RichFormat>;
const NO_FORMATS: FormatState = new Set();

function $blockOf(selection: RangeSelection): BlockKind {
  const anchor = selection.anchor.getNode();
  const chain: LexicalNode[] = [anchor, ...anchor.getParents()];
  for (const node of chain) {
    if ($isListItemNode(node)) {
      const list = node.getParent();
      return $isListNode(list) && list.getListType() === 'number' ? 'ol' : 'ul';
    }
    if ($isQuoteNode(node)) return 'quote';
    if ($isCodeNode(node)) return 'codeblock';
  }
  return 'paragraph';
}

const $linksOf = (selection: RangeSelection): LinkNode[] => {
  const links = new Set<LinkNode>();
  for (const node of selection.getNodes()) for (const at of [node, ...node.getParents()]) if ($isLinkNode(at)) links.add(at);
  return [...links];
};

/** What the selection has, or what the next letter will. */
function $formats(): FormatState {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return NO_FORMATS;
  const block = $blockOf(selection);
  const has = new Set<RichFormat>((['bold', 'italic', 'strikethrough', 'code'] as const).filter(format => selection.hasFormat(format)));
  if ($linksOf(selection).length) has.add('link');
  if (block !== 'paragraph') has.add(block);
  return has;
}

/** One press of a button. In a list, a quote or a block of code the same button leads out again. */
export function applyFormat(editor: LexicalEditor, kind: Exclude<RichFormat, 'link'>): void {
  const active = editor.read('latest', $formats).has(kind);
  if (kind === 'clear') editor.update($clearFormats);
  else if (kind === 'ul' || kind === 'ol') {
    editor.dispatchCommand(active ? REMOVE_LIST_COMMAND : kind === 'ul' ? INSERT_UNORDERED_LIST_COMMAND : INSERT_ORDERED_LIST_COMMAND, undefined);
  } else if (kind === 'quote' || kind === 'codeblock') {
    editor.update(() => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) $setBlocksType(selection, () => (active ? $createParagraphNode() : kind === 'quote' ? $createQuoteNode() : $createCodeNode()));
    });
  } else editor.dispatchCommand(FORMAT_TEXT_COMMAND, kind);
}

/** Plain words again: the selected ones, or all without a selection. */
function $clearFormats(): void {
  const current = $getSelection();
  if (!$isRangeSelection(current)) return;
  const all = current.isCollapsed();
  const selection = all ? $selectAll() : current;
  const text = selection.getNodes().filter($isTextNode);
  for (const link of $linksOf(selection)) {
    if (!link.isAttached()) continue;
    for (const child of link.getChildren()) link.insertBefore(child);
    link.remove();
  }
  $setBlocksType(selection, () => $createParagraphNode());
  for (const node of text) node.setFormat(0);
  // The selection remembers its formats too: the next letter is plain as well.
  if (selection.format !== 0) selection.setFormat(0);
  if (all) $getRoot().selectEnd();
}

/** `example.test` is meant as an address. */
const addressOf = (typed: string): string => (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(typed) ? typed : `https://${typed}`);

/** Puts the address on the selected words, or itself where nothing is selected. */
function $applyLink(at: RangeSelection, typed: string): void {
  $setSelection(at);
  const url = addressOf(typed);
  if (!at.isCollapsed()) { $toggleLink(url); return; }
  const link = $createLinkNode(url);
  link.append($createTextNode(typed));
  at.insertNodes([link]);
  link.selectEnd();
}

function FormatButtons({ prefix, formats, refresh, linkAt, editLink }: {
  prefix: string;
  formats: FormatState;
  refresh: () => void;
  /** Where the link goes whose address is being typed. */
  linkAt: RangeSelection | null;
  editLink: (at: RangeSelection | null) => void;
}) {
  const [editor] = useLexicalComposerContext();
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (linkAt) inputRef.current?.focus(); }, [linkAt]);
  const press = (kind: RichFormat) => {
    if (kind !== 'link') applyFormat(editor, kind);
    else if (formats.has('link')) editor.dispatchCommand(TOGGLE_LINK_COMMAND, null);
    else {
      editor.read('latest', () => {
        const selection = $getSelection();
        editLink($isRangeSelection(selection) ? selection.clone() : null);
      });
      return;
    }
    refresh();
  };
  if (linkAt) {
    const leave = () => { editLink(null); editor.focus(); };
    return (
      <Input
        ref={inputRef}
        size="sm"
        className="composer-format-link"
        data-testid={`${prefix}-link-input`}
        placeholder={t('composer.format.linkPlaceholder')}
        aria-label={t('composer.format.link')}
        onKeyDown={event => {
          if (ofInputMethod(event) || (event.key !== 'Enter' && event.key !== 'Escape')) return;
          event.preventDefault();
          event.stopPropagation();
          const typed = event.currentTarget.value.trim();
          if (event.key === 'Enter' && typed) editor.update(() => $applyLink(linkAt, typed));
          leave();
          refresh();
        }}
      />
    );
  }
  return FORMATS.map((group, index) => (
    <span key={group[0]!.kind} className="composer-format-group">
      {index > 0 && <span className="composer-divider" aria-hidden />}
      {group.map(({ kind, icon: Icon, id, label, command }) => (
        <IconButton key={kind} size="composer" icon={<Icon />} label={t(label)} {...(command && { command })} data-testid={`${prefix}-${id}`}
                    aria-pressed={kind === 'clear' ? undefined : formats.has(kind)} onClick={() => press(kind)} />
      ))}
    </span>
  ));
}

/** What the selection has, kept up to date while `on`. */
function useFormats(on: boolean): [FormatState, () => void] {
  const [editor] = useLexicalComposerContext();
  const [formats, setFormats] = useState<FormatState>(NO_FORMATS);
  const show = useCallback((next: FormatState) => {
    setFormats(previous => (previous.size === next.size && [...next].every(kind => previous.has(kind)) ? previous : next));
  }, []);
  useEffect(() => {
    if (!on) return;
    show(editor.getEditorState().read($formats));
    return editor.registerUpdateListener(({ editorState }) => show(editorState.read($formats)));
  }, [editor, on, show]);
  return [formats, useCallback(() => show(editor.getEditorState().read($formats)), [editor, show])];
}

const keepFocus = (event: React.MouseEvent) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); };

/** The row at the top of the box. */
export function FormatRow({ testId }: { testId: string }) {
  const t = useT();
  const [formats, refresh] = useFormats(true);
  const [linkAt, editLink] = useState<RangeSelection | null>(null);
  return (
    <div className="composer-format" role="toolbar" aria-label={t('composer.format.toolbar')} data-testid={testId} onMouseDown={keepFocus}>
      <FormatButtons prefix={`${testId}-format`} formats={formats} refresh={refresh} linkAt={linkAt} editLink={editLink} />
    </div>
  );
}

const VIEWPORT_EDGE = 12;
const CLEARANCE = 8;

/** The same buttons over the selected words. It goes with the selection, with
 *  Escape, a press elsewhere, scrolling and the window's size. */
export function FormatFloat() {
  const [editor] = useLexicalComposerContext();
  const t = useT();
  const barRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; bottom: number } | null>(null);
  const [linkAt, editLink] = useState<RangeSelection | null>(null);
  const [formats, refresh] = useFormats(place !== null);
  const shown = useRef(false);
  shown.current = place !== null;

  const close = useCallback(() => { setPlace(null); editLink(null); }, []);
  // The caller is in a read or an update of the editor: a read of its own here
  // would commit an update that is still running and break the steps of undo.
  const $sync = useCallback(() => {
    const selection = $getSelection();
    const native = window.getSelection();
    const root = editor.getRootElement();
    if (!$isRangeSelection(selection) || selection.isCollapsed() || !native || native.isCollapsed || native.rangeCount === 0
      || !native.anchorNode || !root?.contains(native.anchorNode)) { close(); return; }
    const rect = native.getRangeAt(0).getBoundingClientRect();
    if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top)) { close(); return; }
    setPlace({ left: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom });
  }, [editor, close]);
  useEffect(() => editor.registerCommand(SELECTION_CHANGE_COMMAND, () => { $sync(); return false; }, COMMAND_PRIORITY_LOW), [editor, $sync]);
  // A format doesn't move the selection, but the words may move.
  useEffect(() => editor.registerUpdateListener(({ editorState }) => { if (shown.current) editorState.read($sync); }), [editor, $sync]);

  useEffect(() => {
    if (!place) return;
    const own = (event: Event) => event.target instanceof Node && Boolean(barRef.current?.contains(event.target));
    const onPointerDown = (event: PointerEvent) => { if (!own(event)) close(); };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !own(event)) close(); };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [place, close]);

  if (!place) return null;
  const width = barRef.current?.offsetWidth ?? 360;
  const height = barRef.current?.offsetHeight ?? 38;
  const below = place.top < height + CLEARANCE;
  const left = Math.max(VIEWPORT_EDGE, Math.min(place.left - width / 2, window.innerWidth - width - VIEWPORT_EDGE));
  return createPortal(
    <div ref={barRef} className={`composer-format is-float is-${below ? 'below' : 'above'}`} role="toolbar" aria-label={t('composer.format.toolbar')}
         data-testid="composer-format-toolbar" style={{ left, top: below ? place.bottom + CLEARANCE : place.top - CLEARANCE }} onMouseDown={keepFocus}>
      <FormatButtons prefix="composer-format" formats={formats} refresh={refresh} linkAt={linkAt} editLink={editLink} />
    </div>,
    document.body,
  );
}

// Cmd+E inline code, Shift+Cmd+X strikethrough (Ctrl elsewhere). On a Mac only
// with Cmd: Ctrl+B, Ctrl+E and the others move the caret there. Read for every
// event so tests can stub the platform. Bold and italic are not here: the
// browser turns their keys into `beforeinput`, which the editor knows; taken
// here as well, the format would be toggled twice.
const isApplePlatform = (): boolean => /Mac|iPod|iPhone|iPad/.test(navigator.platform);

/** The keys for formats, and the one place that turns words into a link. */
export function FormatPlugin(): null {
  const [editor] = useLexicalComposerContext();
  useEffect(() => editor.registerCommand(
    KEY_MODIFIER_COMMAND,
    (event: KeyboardEvent) => {
      if (ofInputMethod(event)) return false;
      if (isApplePlatform() && !event.metaKey) return false;
      const format: TextFormatType | null = comboMatches(event, FIXED_KEYS['format.inlineCode']) ? 'code'
        : comboMatches(event, FIXED_KEYS['format.strikethrough']) ? 'strikethrough' : null;
      if (!format) return false;
      event.preventDefault();
      editor.dispatchCommand(FORMAT_TEXT_COMMAND, format);
      return true;
    },
    COMMAND_PRIORITY_NORMAL,
  ), [editor]);
  useEffect(() => editor.registerCommand(TOGGLE_LINK_COMMAND, payload => {
    if (payload !== null && typeof payload !== 'string') return false;
    $toggleLink(payload);
    return true;
  }, COMMAND_PRIORITY_NORMAL), [editor]);
  return null;
}
