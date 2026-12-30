import { forwardRef, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useT } from '../i18n/index.js';
import type { ControlSize } from './Button.js';
import { cx } from './cx.js';
import { useFieldLink } from './Field.js';
import { letterKeys, type Letters } from './letters.js';
import { Menu, type MenuEntry } from './Menu.js';
import { ofInputMethod } from './LiveInput.js';

export interface SelectOption {
  value: string;
  label: string;
  /** A second, quiet line. */
  detail?: string;
  /** Before the name, here and in the field: an agent's logo. */
  picture?: ReactNode;
  disabled?: boolean;
  /** Why it is greyed. */
  tip?: string;
  /** The options of one group stand together, under its name. */
  group?: string;
}

/** So many options get a field that looks for them. */
const LONG = 12;

export interface SelectProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'value' | 'onChange' | 'title' | 'children' | 'type'> {
  value: string;
  options: readonly SelectOption[];
  onValueChange: (value: string) => void;
  size?: ControlSize;
  /** While the value is none of the options. */
  placeholder?: string;
  /** Names that are read letter by letter: models, commands. */
  code?: boolean;
}

const entriesOf = (options: readonly SelectOption[], value: string, pick: (value: string) => void): MenuEntry[] => {
  const entries: MenuEntry[] = [];
  let group: string | undefined;
  for (const option of options) {
    if (option.group !== group) {
      if (entries.length) entries.push({ kind: 'separator', id: `sep:${option.value}` });
      if (option.group) entries.push({ kind: 'header', id: `group:${option.group}`, label: option.group });
      group = option.group;
    }
    entries.push({
      id: option.value, label: option.label, testId: `option-${option.value}`, radio: true, checked: option.value === value,
      ...(option.detail && { detail: option.detail }), ...(option.picture && { picture: option.picture }), ...(option.disabled && { disabled: true }), ...(option.tip && { tip: option.tip }),
      onSelect: () => pick(option.value),
    });
  }
  return entries;
};

/**
 * The one select (v0.8.5): a field with its value, and the app's menu with
 * the others. Space and the arrows open it, a letter goes to the next name
 * that starts with it, as in the system's own; in a form Enter is the form's.
 */
export const Select = forwardRef<HTMLButtonElement, SelectProps>(function Select(
  { value, options, onValueChange, size = 'md', placeholder, code, className, disabled, onKeyDown, ...rest },
  ref,
) {
  const t = useT();
  const [anchor, setAnchor] = useState<Element | null>(null);
  const letters = useRef<Letters>(undefined);
  letters.current ??= letterKeys();
  const link = useFieldLink(rest as Parameters<typeof useFieldLink>[0]);
  const at = options.findIndex(option => option.value === value);
  const shown = options[at];
  const pick = (next: string) => { if (next !== value) onValueChange(next); };

  const onKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || ofInputMethod(event)) return;
    const spelling = letters.current!.spelling();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (event.key === ' ' && !spelling)) setAnchor(event.currentTarget);
    else if (event.key === 'Enter') {
      // Where there is something to send, Enter sends it; else it opens this.
      const form = event.currentTarget.form;
      if (event.currentTarget.closest('.ui-dialog-frame')) return;
      if (form) form.requestSubmit(); else setAnchor(event.currentTarget);
    } else if (event.key.length === 1) {
      const next = letters.current!.next(event.key, options, at);
      if (next) pick(next.value);
    } else return;
    event.preventDefault();
  };

  return (
    <>
      <button
        ref={ref}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={anchor !== null}
        value={value}
        disabled={disabled}
        className={cx('ui-select', size === 'sm' && 'ui-select-sm', !shown && 'is-unset', code && 'is-code', className)}
        {...rest}
        {...link}
        onKeyDown={onKey}
        onClick={event => { const to = event.currentTarget; setAnchor(open => (open ? null : to)); }}
      >
        {shown?.picture}
        <span className="ui-select-value">{shown?.label ?? placeholder ?? value}</span>
        <ChevronDown aria-hidden />
      </button>
      {anchor && !disabled && (
        <Menu
          anchor={anchor}
          choices
          first
          label={rest['aria-label'] ?? (link['aria-labelledby'] && document.getElementById(link['aria-labelledby'])?.textContent) ?? undefined}
          entries={entriesOf(options, value, pick)}
          testId="select-menu"
          onClose={() => setAnchor(null)}
          {...(options.length > LONG && { filter: { placeholder: t('ui.select.search'), empty: t('ui.select.none') } })}
        />
      )}
    </>
  );
});
