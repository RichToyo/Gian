import { createContext, forwardRef, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { HTMLAttributes, InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react';
import { CircleAlert, Search, X } from 'lucide-react';
import { clockHours, formatClock, readClock } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { IconButton } from './Button.js';
import { cx } from './cx.js';
import { LiveInput, ofInputMethod } from './LiveInput.js';

/** What a field tells the control in it. */
export interface FieldLink {
  id?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}
const FieldContext = createContext<FieldLink>({});

/** The control's own words win; both descriptions are read. */
export function useFieldLink(own: FieldLink & { 'aria-label'?: string | undefined }): FieldLink {
  const field = useContext(FieldContext);
  const described = [own['aria-describedby'], field['aria-describedby']].filter(Boolean).join(' ');
  const labelled = own['aria-labelledby'] ?? (own['aria-label'] ? undefined : field['aria-labelledby']);
  return {
    ...(own.id ?? field.id ? { id: own.id ?? field.id } : {}),
    ...(labelled ? { 'aria-labelledby': labelled } : {}),
    ...(described ? { 'aria-describedby': described } : {}),
    ...(own['aria-invalid'] || field['aria-invalid'] ? { 'aria-invalid': true as const } : {}),
  };
}

export function FieldError({ children, ...rest }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className="ui-field-error" role="alert" {...rest}><CircleAlert aria-hidden /><span>{children}</span></p>;
}

export interface FieldProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  label: ReactNode;
  /** At the end of the label's line: "optional", a count. */
  aside?: ReactNode;
  help?: ReactNode;
  /** What is wrong: under the field, with an icon, and read with it. */
  error?: ReactNode;
  errorTestId?: string;
  /** Several controls (boxes to tick, buttons): the label names the group. */
  group?: boolean;
}

/** One field of a form (v0.8.5): its label, the control, a help text, and
 *  what is wrong with it. */
export function Field({ label, aside, help, error, errorTestId, group = false, className, children, ...rest }: FieldProps) {
  const id = useId();
  const described = [error && `${id}-error`, help && `${id}-help`].filter(Boolean).join(' ') || undefined;
  const invalid = Boolean(error);
  const link = useMemo<FieldLink>(() => (group ? {} : {
    id: `${id}-field`,
    'aria-labelledby': `${id}-label`,
    ...(described && { 'aria-describedby': described }),
    ...(invalid && { 'aria-invalid': true as const }),
  }), [described, group, id, invalid]);
  const Label = group ? 'div' : 'label';
  return (
    <div className={cx('ui-field', className)} {...(group && { role: 'group', 'aria-labelledby': `${id}-label`, 'aria-describedby': described })} {...rest}>
      <Label
        className="ui-field-label"
        {...(!group && {
          htmlFor: `${id}-field`,
          // The label of a select puts the focus on it and opens nothing.
          onClick: (event: React.MouseEvent) => {
            const control = document.getElementById(`${id}-field`);
            if (control?.getAttribute('role') === 'combobox' && control.tagName === 'BUTTON') { event.preventDefault(); control.focus(); }
          },
        })}
      >
        <span id={`${id}-label`}>{label}</span>
        {aside && <span className="ui-field-aside">{aside}</span>}
      </Label>
      <FieldContext.Provider value={link}>{children}</FieldContext.Provider>
      {error && <FieldError id={`${id}-error`} data-testid={errorTestId}>{error}</FieldError>}
      {help && <p className="ui-field-help" id={`${id}-help`}>{help}</p>}
    </div>
  );
}

type FieldSize = 'sm' | 'md' | 'lg';

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size' | 'title'> {
  size?: FieldSize;
  /** Paths, keys, addresses. */
  code?: boolean;
  /** Before what is typed. */
  icon?: ReactNode;
  /** After it: a button of the size "sm". */
  end?: ReactNode;
  /** In place of `onChange`, for words that are used while somebody types (LiveInput). */
  onValueChange?: (value: string) => void;
}

/** The one line to type in. */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = 'md', code, icon, end, className, type = 'text', onValueChange, ...rest },
  ref,
) {
  const link = useFieldLink(rest as FieldLink);
  const look = cx('ui-input', size !== 'md' && `ui-input-${size}`, code && 'is-code');
  const field = (own?: string) => (onValueChange
    ? <LiveInput ref={ref} type={type} className={own} {...rest} {...link} value={String(rest.value ?? '')} onValueChange={onValueChange} />
    : <input ref={ref} type={type} className={own} {...rest} {...link} />);
  if (!icon && end === undefined) return field(cx(look, className));
  return (
    // A click on the picture is one into the field.
    <span className={cx(look, 'ui-input-box', className)} onMouseDown={event => { if (!(event.target as Element).closest('input, button')) { event.preventDefault(); event.currentTarget.querySelector('input')?.focus(); } }}>
      {icon}
      {field()}
      {end}
    </span>
  );
});

export interface TimeInputProps extends Omit<InputProps, 'value' | 'onValueChange' | 'onChange' | 'type' | 'icon' | 'end' | 'code'> {
  /** As it is stored: "16:05", or empty. */
  value: string;
  onValueChange: (time: string) => void;
}

/** The parts of a time as it stands in the field: the hour, the minutes, AM or PM. */
const partOf = (text: string, at: number) => (at <= text.indexOf(':') ? 0 : / /.test(text.slice(0, at)) ? 2 : 1);
const STEP = [60, 1, 12 * 60] as const;

/** A line to type a time of the day in, written as every time in the app: "4:05
 *  PM" or "16:05". It reads both, and "4pm"; the up and down keys change the
 *  part the caret is in. What it can't read goes when you leave it. */
export const TimeInput = forwardRef<HTMLInputElement, TimeInputProps>(function TimeInput({ value, onValueChange, onKeyDown, onBlur, ...rest }, ref) {
  // `useT` draws the field again when the clock changes.
  useT();
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => field.current!);
  const [typed, setTyped] = useState<string | null>(null);
  const shown = typed ?? formatClock(value).replace('\u00a0', ' ');
  const stepped = useRef<number | null>(null);
  useLayoutEffect(() => {
    const part = stepped.current;
    stepped.current = null;
    if (part === null) return;
    const ends = [0, shown.indexOf(':') + 1, shown.indexOf(' ') + 1];
    field.current?.setSelectionRange(ends[part]!, part === 0 ? ends[1]! - 1 : part === 1 && ends[2]! > 0 ? ends[2]! - 1 : shown.length);
  }, [shown]);
  return (
    <Input
      ref={field}
      autoComplete="off"
      spellCheck={false}
      placeholder={clockHours() === 12 ? '--:-- --' : '--:--'}
      {...rest}
      value={shown}
      onChange={event => {
        setTyped(event.target.value);
        const time = readClock(event.target.value, value);
        if (time !== null && time !== value) onValueChange(time);
      }}
      onKeyDown={event => {
        onKeyDown?.(event);
        if (event.defaultPrevented || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || event.metaKey || event.altKey || event.ctrlKey || rest.disabled || rest.readOnly) return;
        event.preventDefault();
        const part = partOf(shown, event.currentTarget.selectionStart ?? 0);
        const [hour, minute] = (value || '09:00').split(':').map(Number) as [number, number];
        const step = event.key === 'ArrowUp' ? 1 : -1;
        // The minutes go round without taking the hour along.
        const next = part === 1 ? hour * 60 + (minute + step + 60) % 60 : (hour * 60 + minute + step * STEP[part] + 24 * 60) % (24 * 60);
        setTyped(null);
        stepped.current = part;
        onValueChange(`${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`);
      }}
      onBlur={event => { setTyped(null); onBlur?.(event); }}
    />
  );
});

export interface TextAreaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'title'> {
  size?: 'sm' | 'md';
  code?: boolean;
}

/** Several lines to type in. */
export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(function TextArea({ size = 'md', code, className, ...rest }, ref) {
  const link = useFieldLink(rest as FieldLink);
  return <textarea ref={ref} className={cx('ui-input', size === 'sm' && 'ui-input-sm', code && 'is-code', className)} {...rest} {...link} />;
});

export interface SearchInputProps extends Omit<InputProps, 'value' | 'onValueChange' | 'onChange' | 'icon' | 'end' | 'code'> {
  value: string;
  onValueChange: (value: string) => void;
  clearTestId?: string;
  /** Enter after some words: takes the first hit. */
  onEnter?: () => void;
}

/** A line to look for something: with a button that empties it. */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput({ value, onValueChange, clearTestId, onEnter, onKeyDown, ...rest }, ref) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => field.current!);
  return (
    <Input
      ref={field}
      type="search"
      icon={<Search aria-hidden />}
      aria-label={rest.placeholder}
      spellCheck={false}
      autoComplete="off"
      value={value}
      onValueChange={onValueChange}
      onKeyDown={event => {
        onKeyDown?.(event);
        if (!onEnter || event.key !== 'Enter' || event.defaultPrevented || !value.trim()) return;
        event.preventDefault();
        if (!event.repeat) onEnter();
      }}
      end={value ? (
        <IconButton size={rest.size === 'sm' ? 'row' : 'sm'} icon={<X />} label={t('common.clear')} data-testid={clearTestId} onClick={() => { onValueChange(''); field.current?.focus(); }} />
      ) : undefined}
      {...rest}
    />
  );
});

/** A name changed in its place (v0.8.5), in the header of a page and on a tab:
 *  Enter and leaving the field keep what is typed, Escape the name there was,
 *  and so does an empty field. */
export function NameField({ initial, label, on, onSubmit, onCancel, testId }: {
  initial: string; label: string; on: 'head' | 'tab'; onSubmit: (name: string) => void; onCancel: () => void; testId?: string;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const finish = (keep: boolean) => {
    if (done.current) return;
    done.current = true;
    const name = value.trim();
    if (keep && name && name !== initial) onSubmit(name);
    else onCancel();
  };
  return (
    <input
      ref={ref}
      className={cx('ui-name-field', `is-${on}`)}
      data-testid={testId}
      aria-label={label}
      value={value}
      spellCheck={false}
      onChange={event => setValue(event.target.value)}
      // The tab under it is not chosen, dragged or closed by these.
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onKeyDown={event => {
        // The app's shortcuts still go on.
        if (!event.metaKey && !event.ctrlKey) event.stopPropagation();
        if (ofInputMethod(event)) return;
        if (event.key === 'Enter') finish(true);
        // The pane beside it stays open.
        if (event.key === 'Escape') { event.preventDefault(); finish(false); }
      }}
      onBlur={() => finish(true)}
    />
  );
}
