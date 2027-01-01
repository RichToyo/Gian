import { useRef } from 'react';
import { X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Chip } from './Chip.js';
import { useFieldLink } from './Field.js';
import { LiveInput } from './LiveInput.js';
import { named, tipIfCut } from './tip.js';

export interface TagInputProps {
  tags: readonly string[];
  /** In the line, not yet one of them. */
  typed: string;
  onChange: (tags: readonly string[], typed: string) => void;
  /** Makes tags of what was typed or pasted. What can't be one stays in the line. */
  add: (tags: readonly string[], typed: string) => { tags: readonly string[]; typed: string };
  placeholder?: string;
  'data-testid': string;
}

/** Several words in one field (v0.8.8). A space, a comma, Enter or leaving it
 *  makes a tag of what is typed; Backspace in the empty line takes the last
 *  one back to type on. */
export function TagInput({ tags, typed, onChange, add, placeholder, 'data-testid': testId }: TagInputProps) {
  const t = useT();
  const line = useRef<HTMLInputElement>(null);
  const link = useFieldLink({});
  const take = (words: string) => { const next = add(tags, words); onChange(next.tags, next.typed); };
  return (
    // A click beside the words is one into the line.
    <span className="ui-input ui-input-box ui-tags" data-testid={testId}
          onMouseDown={event => { if (!(event.target as Element).closest('input, button')) { event.preventDefault(); line.current?.focus(); } }}>
      {tags.length > 0 && (
        <span className="ui-tag-list" role="list">
          {tags.map(tag => (
            <Chip key={tag} className="ui-tag" role="listitem">
              <span {...tipIfCut(tag)}>{tag}</span>
              <button type="button" {...named(t('ui.tags.remove').replace('{tag}', () => tag))} data-testid={`${testId}-remove-${tag}`}
                      onClick={() => { onChange(tags.filter(other => other !== tag), typed); line.current?.focus(); }}><X aria-hidden /></button>
            </Chip>
          ))}
        </span>
      )}
      <LiveInput
        ref={line} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} data-testid={`${testId}-line`}
        placeholder={tags.length > 0 ? undefined : placeholder} {...link} value={typed}
        onValueChange={words => { if (/[\s,]/.test(words)) take(words); else onChange(tags, words); }}
        onKeyDown={event => {
          // With nothing in the line Enter is the dialog's.
          if (event.key === 'Enter' && typed.trim()) { event.preventDefault(); take(typed); }
          if (event.key === 'Backspace' && typed === '' && tags.length > 0 && !event.repeat) { event.preventDefault(); onChange(tags.slice(0, -1), tags.at(-1)!); }
        }}
        // What an input method was still writing is in the field already.
        onBlur={event => { const words = event.currentTarget.value; if (words.trim()) take(words); }}
      />
    </span>
  );
}
