/**
 * The text box of a conversation, a thread and an edit: the one editor
 * (`RichEditor`) with the scope draft's Markdown.
 *
 * - `enter`: Enter sends, Shift+Enter is a new line; in a block of code Enter
 *   goes on writing. `mod-enter` (an edit): only ⌘↵ / Ctrl+↵ saves.
 * - A paste goes to `onPaste` first; what it leaves goes into the words.
 * - Esc asks `onEscape`; ↑ in an empty box asks `onArrowUpEmpty`.
 */
import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { ConversationActor } from '../conversations/shared-types.js';
import { markdownFormat } from '../components/composer/editor-formats.js';
import { RichEditor, type RichEditorHandle } from '../components/composer/RichEditor.js';
import { useSources } from '../components/composer/suggest-sources.js';
import { useEmojiSource } from './emoji.js';
import { useMemberSource } from './members-source.js';

export type RichTextBoxHandle = Omit<RichEditorHandle<string>, 'set'>;

export interface RichTextBoxProps {
  /** Where the draft belongs: undo doesn't lead from one conversation to another, and each has its caret. */
  place?: string | undefined;
  mentionBots?: readonly ConversationActor[] | undefined;
  onPick?: ((id: string, name: string) => void) | undefined;
  /** The picked members' names: each `@Name` of them in the words is highlighted (v0.8.4). */
  mentionNames?: readonly string[] | undefined;
  value: string;
  onChange: (markdown: string) => void;
  onSubmit: () => void;
  /** First look at a paste; true when the composer took it (chips). */
  onPaste: (event: ClipboardEvent) => boolean;
  placeholder: string;
  disabled?: boolean | undefined;
  testId: string;
  submitOn?: 'enter' | 'mod-enter' | undefined;
  /** Esc in the box; true when it was used (an edit cancelled). */
  onEscape?: (() => boolean) | undefined;
  /** ↑ with no modifier in an empty box; true when it was used (your last message opens for edit). */
  onArrowUpEmpty?: (() => boolean) | undefined;
  /** The formatting row's test ID while the row shows. */
  formatRow?: string | null | undefined;
}

export const RichTextBox = forwardRef<RichTextBoxHandle, RichTextBoxProps>(function RichTextBox({
  place, mentionBots, onPick, mentionNames, value, onChange, onSubmit, onPaste, placeholder, disabled = false, testId, submitOn = 'enter', onEscape, onArrowUpEmpty, formatRow = null,
}, ref) {
  const editor = useRef<RichEditorHandle<string>>(null);
  useImperativeHandle(ref, () => editor.current!, []);
  /** What the box holds, as far as the draft knows. */
  const known = useRef(value);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const report = useCallback((markdown: string) => {
    if (markdown === known.current) return;
    known.current = markdown;
    changeRef.current(markdown);
  }, []);
  // The draft changed from outside (a sent message cleared, another conversation): show it.
  // In the same step as the render: a letter typed between the two would look
  // like an older draft from outside, and the box would go back to that.
  const shown = useRef(place);
  useLayoutEffect(() => {
    const moved = shown.current !== place;
    shown.current = place;
    if (value === known.current && !moved) return;
    known.current = value;
    editor.current?.set(value, { place: moved });
  }, [value, place]);

  const onKeyDown = (event: KeyboardEvent): boolean => {
    const mod = event.metaKey || event.ctrlKey;
    if (event.key === 'Enter') {
      if (!mod && (submitOn === 'mod-enter' || event.shiftKey)) return false;
      event.preventDefault();
      onSubmit();
      return true;
    }
    const used = event.key === 'Escape' ? onEscape?.()
      : event.key === 'ArrowUp' && !mod && !event.altKey && !event.shiftKey && known.current.trim() === '' ? onArrowUpEmpty?.() : false;
    if (used) event.preventDefault();
    return used === true;
  };
  const suggest = useSources(useMemberSource(mentionBots, onPick), useEmojiSource());
  return (
    <RichEditor handle={editor} place={place} format={markdownFormat} initial={value} enterInCode="line" disabled={disabled} placeholder={placeholder} testId={`${testId}-input`}
                onChange={report} onKeyDown={onKeyDown} onPaste={onPaste} suggest={suggest} mentionNames={mentionNames} formatRow={formatRow} />
  );
});
