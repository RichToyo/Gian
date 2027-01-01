import { forwardRef, useRef, useState } from 'react';
import type { CompositionEvent, FocusEvent, InputHTMLAttributes, KeyboardEvent as ReactKeyboardEvent } from 'react';

/**
 * A key that belongs to an input method (v0.8.6): Enter takes a word, Escape
 * drops it, the arrows walk its list. Safari ends a composition before it
 * reports the key that ended it: only the key code still says whose key that
 * was. The one question for every field and every shortcut.
 */
export function ofInputMethod(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  return ('nativeEvent' in event ? event.nativeEvent : event).isComposing || event.keyCode === 229;
}

let composesIn: Node | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('compositionstart', event => { composesIn = event.target as Node; }, true);
  window.addEventListener('compositionend', () => { composesIn = null; }, true);
}
/** No input method is in the middle of a word (any more): what changes the text around it would write that word twice. */
export async function whenComposed(): Promise<void> {
  while (composesIn?.isConnected) await new Promise(go => { setTimeout(go, 50); });
}

export interface LiveInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue' | 'onChange' | 'title'> {
  value: string;
  /** Every change somebody made. What an input method is still writing is none:
   *  the word comes in one piece when it is done, also when another input
   *  source is chosen in the middle of it. */
  onValueChange: (value: string) => void;
}

/**
 * A field whose words are used while somebody types (v0.8.6): Search, the
 * address of the Browser, the filter of a list, find in a conversation. While
 * an input method writes, the field shows it and draws only itself; nothing
 * searches, filters or submits, and the keys are the input method's. A word
 * that is dropped again has changed nothing, and nobody hears of it.
 */
export const LiveInput = forwardRef<HTMLInputElement, LiveInputProps>(function LiveInput(
  { value, onValueChange, onKeyDown, onCompositionStart, onCompositionEnd, onBlur, ...rest },
  ref,
) {
  // What the field shows until the input method is done.
  const [draft, setDraft] = useState<string | null>(null);
  const writing = useRef(false);
  const done = (field: HTMLInputElement) => {
    if (!writing.current) return;
    writing.current = false;
    setDraft(null);
    if (field.value !== value) onValueChange(field.value);
  };
  return (
    <input
      ref={ref}
      {...rest}
      value={draft ?? value}
      onChange={event => {
        const next = event.target.value;
        // Some engines say it once more after the end.
        if (writing.current) setDraft(next); else if (next !== value) onValueChange(next);
      }}
      onCompositionStart={(event: CompositionEvent<HTMLInputElement>) => { writing.current = true; onCompositionStart?.(event); }}
      onCompositionEnd={(event: CompositionEvent<HTMLInputElement>) => { done(event.currentTarget); onCompositionEnd?.(event); }}
      onBlur={(event: FocusEvent<HTMLInputElement>) => { done(event.currentTarget); onBlur?.(event); }}
      onKeyDown={event => {
        // Nothing around the field hears it either: no list, no panel, no page.
        if (writing.current || ofInputMethod(event)) event.stopPropagation(); else onKeyDown?.(event);
      }}
    />
  );
});
