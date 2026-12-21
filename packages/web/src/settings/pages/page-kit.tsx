import { useId, type ReactNode } from 'react';
import type { SystemConfig } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { Row, Select, Switch, type SelectOption } from '../../ui/index.js';
import type { NavKey } from '../aliases.js';

/**
 * Shared parts of the Settings pages ported from the 0.7.7 SettingsBody
 * (v0.8.2 WS-3b). Every page is grouped rows in cards (visual-language.md
 * §7): label and help on the left, the control on the right, inset
 * separators only.
 */

/**
 * A page's body. `sections` names the 0.7.7 section keys the page now
 * holds (`data-sections`), so an old deep link can be checked against the
 * page it opens. The body renders once the config has loaded.
 */
export function SettingsPageBody({ testId, sections, config, children }: {
  testId: string;
  sections: readonly NavKey[];
  config: SystemConfig | null;
  children: (config: SystemConfig) => ReactNode;
}) {
  const t = useT();
  return (
    <div className="set-stack set-page" data-testid={testId} data-sections={sections.join(' ')}>
      {config ? children(config) : <p className="set-foot" role="status">{t('common.loading')}</p>}
    </div>
  );
}

/** A row whose control is the one Switch; the switch is named by the label. */
export function ToggleRow({ label, help, checked, onChange, disabled, id, testId, extra }: {
  label: string;
  help?: ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Deep-link anchor (`settings-control-…`) on the row. */
  id?: string;
  testId?: string;
  /** More controls left of the switch (a small button). */
  extra?: ReactNode;
}) {
  const labelId = useId();
  const helpId = useId();
  return (
    <Row
      id={id}
      label={label}
      help={help}
      labelId={labelId}
      helpId={helpId}
      control={(
        <>
          {extra}
          <Switch
            checked={checked}
            onCheckedChange={onChange}
            disabled={disabled}
            aria-labelledby={labelId}
            aria-describedby={help ? helpId : undefined}
            data-testid={testId}
          />
        </>
      )}
    />
  );
}

/** A row whose control is the one Select (a styled native select). */
export function SelectRow({ label, help, value, options, onChange, disabled, id, mono, children }: {
  label: string;
  help?: ReactNode;
  value: string | number;
  options?: readonly SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  id?: string;
  mono?: boolean;
  /** `<option>`s instead of `options`. */
  children?: ReactNode;
}) {
  return (
    <Row
      id={id}
      label={label}
      help={help}
      control={(
        <Select
          size="sm"
          className={mono ? 'set-select-mono' : undefined}
          aria-label={label}
          value={String(value)}
          options={options}
          disabled={disabled}
          onChange={event => onChange(event.target.value)}
        >
          {children}
        </Select>
      )}
    />
  );
}

/** `[value, label]` pairs as Select options. */
export function selectOptions(pairs: ReadonlyArray<readonly [string, string]>): SelectOption[] {
  return pairs.map(([value, label]) => ({ value, label }));
}
