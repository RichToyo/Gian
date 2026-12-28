/**
 * What an agent offers for the next turn (v0.8.5): model, effort, speed and
 * approval mode as quiet buttons in the tool row. What has no room goes into
 * one "…" menu; `leaves` says in which order, so the model and the mode are
 * the last to go. The agent's other options are always in that menu.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Ellipsis } from 'lucide-react';
import type { ConfigOption, ConfigValue, NativeConfigOption, NativeConfigValue } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { cx } from '../../ui/cx.js';
import { IconButton, tip, useMenuButton, type MenuEntry } from '../../ui/index.js';
import { nativeChoiceDisplayLabel, nativeChoiceLabel, type NativeOptionRole } from './capabilities.js';

export interface OptionChoice {
  id: string;
  label: string;
  detail?: string | null | undefined;
  checked: boolean;
  testId?: string;
  onSelect: () => void;
}

/** A question and its answers, one of them checked. */
export const choiceEntries = (id: string, label: string, choices: OptionChoice[], disabled = false): MenuEntry[] => [
  { kind: 'header', id, label },
  ...choices.map(({ detail, ...choice }) => ({ ...choice, ...(detail && { detail, wrap: true }), id: `${id}-${choice.id}`, radio: true, disabled })),
];

export interface ComposerOption {
  id: string;
  /** What it is about: its tooltip, and its name in the "…" menu. */
  about: string;
  /** What is chosen now. */
  label: string;
  /** Before the words, e.g. whose model it is. */
  picture?: ReactNode;
  /** 1 leaves the row first. */
  leaves: number;
  disabled?: boolean | undefined;
  testId?: string | undefined;
  /** Its choices. */
  choices?: OptionChoice[] | undefined;
  /** A switch instead: on or off. */
  on?: boolean | undefined;
  onSwitch?: (() => void) | undefined;
  /** Only says what is set (a side chat has its session's). */
  still?: boolean | undefined;
}

function OptionButton({ option }: { option: ComposerOption }) {
  const { about, label, picture, disabled, testId, choices, on, onSwitch, still, id } = option;
  const { button, menu } = useMenuButton(() => choiceEntries(id, about, choices ?? []), { label: about, side: 'above' });
  const words = <>{picture && <span className="composer-option-picture" aria-hidden>{picture}</span>}<span className="name">{label}</span></>;
  if (still) return <span className="composer-option is-still" data-option={id} data-testid={testId} {...tip(about)}>{words}</span>;
  return (
    <span className="composer-option-slot" data-option={id}>
      <button type="button" className={cx('composer-option', on !== undefined && 'is-switch')} data-testid={testId} disabled={disabled} {...tip(about)}
              {...(onSwitch ? { 'aria-pressed': on, onClick: onSwitch } : button)}>
        {words}
        {!onSwitch && <ChevronDown className="composer-option-caret" aria-hidden />}
      </button>
      {!onSwitch && menu}
    </span>
  );
}

/** In the menu, an option opens its choices beside it. */
const inMenu = ({ id, about, label, choices, on, onSwitch, disabled, still }: ComposerOption): MenuEntry => (onSwitch
  ? { id: `more-${id}`, testId: `composer-more-${id}`, label, checked: on === true, keepOpen: true, disabled: disabled === true, onSelect: onSwitch }
  : { id: `more-${id}`, testId: `composer-more-${id}`, label: about, hint: label, disabled: disabled === true || still === true, submenu: choiceEntries(id, about, choices ?? []).slice(1), onSelect: () => undefined });

const GAP = 4;
const MORE = 28;

export function ComposerOptions({ options, more, moreHint, after }: {
  options: ComposerOption[];
  /** The rest of the agent's options, only in the menu. */
  more?: (() => MenuEntry[]) | null | undefined;
  /** What they are set to, in the menu button's tooltip. */
  moreHint?: string | undefined;
  /** Stays at the end of the row, e.g. how full the context is. */
  after?: ReactNode;
}) {
  const t = useT();
  const row = useRef<HTMLSpanElement>(null);
  const widths = useRef(new Map<string, number>());
  const hasMore = Boolean(more);
  // Until the app's own font is there, the words have other widths.
  const [fonts, setFonts] = useState(() => (document.fonts?.status ?? 'loaded') === 'loaded');
  useEffect(() => { if (!fonts) void document.fonts.ready.then(() => setFonts(true)); }, [fonts]);
  const words = JSON.stringify([options.map(option => [option.id, option.label, option.leaves, Boolean(option.picture)]), hasMore, Boolean(after), fonts]);
  /** What is out, for these words. Other words are measured first, with all of them in the row. */
  const [out, setOut] = useState<{ words: string; ids: readonly string[] }>({ words: '', ids: [] });
  const gone = out.words === words ? out.ids : [];
  const latest = useRef(options);
  latest.current = options;
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    const fit = () => {
      for (const slot of element.querySelectorAll<HTMLElement>(':scope > [data-option]')) widths.current.set(slot.dataset.option!, slot.offsetWidth);
      const room = element.clientWidth;
      if (!room) return;
      const rest = element.querySelector<HTMLElement>(':scope > .composer-options-after')?.offsetWidth ?? 0;
      const ids: string[] = [];
      const needs = () => latest.current.filter(option => !ids.includes(option.id)).reduce((sum, option) => sum + (widths.current.get(option.id) ?? 0) + GAP, 0)
        + (ids.length || hasMore ? MORE + GAP : 0) + (rest ? rest + GAP : 0) - GAP;
      for (const option of [...latest.current].sort((a, b) => a.leaves - b.leaves)) {
        if (needs() <= room) break;
        ids.push(option.id);
      }
      setOut(previous => (previous.words === words && previous.ids.join() === ids.join() ? previous : { words, ids }));
    };
    fit();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [words, hasMore]);
  const menu = useMenuButton(() => [...options.filter(option => gone.includes(option.id)).map(inMenu), ...(more?.() ?? [])], { label: t('composer.more'), side: 'above' });
  return (
    <span className="composer-options" ref={row}>
      {options.filter(option => !gone.includes(option.id)).map(option => <OptionButton key={option.id} option={option} />)}
      {(gone.length > 0 || hasMore) && (
        <IconButton size="composer" className="composer-more" icon={<Ellipsis />} label={t('composer.more')} hint={moreHint} data-testid="composer-more" {...menu.button} />
      )}
      {menu.menu}
      {after && <span className="composer-options-after">{after}</span>}
    </span>
  );
}

/** An agent's own option, where its catalog names none of the three. */
export const nativeOption = (option: NativeConfigOption, role: NativeOptionRole, onChange: (value: NativeConfigValue) => void): Pick<ComposerOption, 'about' | 'label' | 'choices'> => ({
  about: option.description ?? option.name,
  label: nativeChoiceLabel(option, role),
  choices: (option.choices ?? []).map(choice => ({
    id: String(choice.value),
    label: nativeChoiceDisplayLabel(role, choice),
    detail: choice.description,
    checked: String(choice.value ?? '') === String(option.currentValue ?? ''),
    onSelect: () => onChange(choice.value),
  })),
});

/** What those options are set to. */
export const catalogSummary = (options: ConfigOption[], values: Record<string, ConfigValue>): string => options.map(option => {
  const value = values[option.id] ?? option.defaultValue;
  const words = option.choices?.find(candidate => Object.is(candidate.value, value))?.displayName ?? String(value ?? '');
  return words ? `${option.displayName}: ${words}` : option.displayName;
}).join(' · ');

/** Everything an agent's catalog offers beyond model, effort, speed and mode. */
export const catalogEntries = (options: ConfigOption[], values: Record<string, ConfigValue>, optionDisabled: (option: ConfigOption) => boolean, onOptionChange: (option: ConfigOption, value: ConfigValue) => void): MenuEntry[] =>
  options.flatMap((option): MenuEntry[] => {
    const value = values[option.id] ?? option.defaultValue;
    const disabled = optionDisabled(option);
    const id = `catalog-option-${option.id}`;
    return [
      { kind: 'separator', id: `sep-${option.id}` },
      ...(option.control === 'boolean' ? [{
        id, testId: id, label: option.displayName, ...(option.description && { detail: option.description, wrap: true }),
        checked: value === true, keepOpen: true, disabled, onSelect: () => onOptionChange(option, value !== true),
      }]
        : option.control === 'select' ? choiceEntries(id, option.displayName, (option.choices ?? []).map(choice => ({
          id: String(choice.value ?? ''), testId: `${id}-${String(choice.value ?? '')}`, label: choice.displayName, detail: choice.description,
          checked: String(choice.value ?? '') === String(value ?? ''), onSelect: () => onOptionChange(option, choice.value),
        })), disabled)
          : [{ kind: 'field' as const, id, label: option.displayName, field: <OptionField option={option} value={value} disabled={disabled} onChange={next => onOptionChange(option, next)} /> }]),
    ];
  });

function OptionField({ option, value, disabled, onChange }: {
  option: ConfigOption;
  value: ConfigValue | undefined;
  disabled: boolean;
  onChange: (value: ConfigValue) => void;
}) {
  return (
    <input
      key={`${option.id}:${String(value)}`}
      type={option.presentation?.sensitive ? 'password' : option.control === 'number' ? 'number' : 'text'}
      defaultValue={String(value ?? '')}
      disabled={disabled}
      placeholder={option.presentation?.placeholder}
      min={option.constraints?.minimum}
      max={option.constraints?.maximum}
      step={option.constraints?.step}
      onBlur={event => onChange(option.control === 'number' ? Number(event.target.value) : event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
    />
  );
}
