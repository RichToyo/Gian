import type { SystemConfig, TerminalOptions, TerminalPreferences } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { SettingsStepper } from '../../components/SettingsStepper.js';
import { useT } from '../../i18n/index.js';
import { Button, Card, Row, Section, Segmented } from '../../ui/index.js';
import { useSettingsAppData } from '../host.js';
import type { SettingsPageProps } from '../registry.js';
import { SettingsHeaderActions } from '../SettingsView.js';
import { SelectRow, SettingsPageBody, ToggleRow } from './page-kit.js';
import { toolPreferences } from './tool-preferences.js';

/**
 * Settings › Terminal (v0.8.2 WS-3b): the terminal's font, size, line
 * height, cursor, scrollback, shell and start folder (`config.terminal`,
 * saved as one validated object), then its behaviour switches
 * (`config.tools.terminal`). "Reset defaults" sits on the title row. Was
 * the Terminal half of General › More › Browser & Terminal.
 */
export function TerminalPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-terminal" sections={['terminal']} config={config}>
      {loaded => <TerminalBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

export function terminalPreferencesEqual(a: TerminalPreferences, b: Readonly<TerminalPreferences>): boolean {
  return a.font_family === b.font_family
    && a.font_size === b.font_size
    && a.line_height === b.line_height
    && a.cursor_style === b.cursor_style
    && a.cursor_blink === b.cursor_blink
    && a.scrollback_lines === b.scrollback_lines
    && a.shell === b.shell
    && a.start_directory === b.start_directory;
}

function TerminalBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const { terminalOptions } = useSettingsAppData();
  const preferences = config.terminal ?? DEFAULT_TERMINAL_PREFERENCES;
  const { tools, update } = toolPreferences(config, patch);
  return (
    <>
      <SettingsHeaderActions>
        <Button
          size="sm"
          data-testid="settings8-terminal-reset"
          disabled={terminalPreferencesEqual(preferences, DEFAULT_TERMINAL_PREFERENCES)}
          onClick={() => patch({ terminal: { ...DEFAULT_TERMINAL_PREFERENCES } })}
        >
          {t('settings.terminal.reset')}
        </Button>
      </SettingsHeaderActions>
      <Section id="settings-section-terminal" data-settings-section="terminal">
        <TerminalPreferenceRows
          preferences={preferences}
          options={terminalOptions}
          onChange={terminal => patch({ terminal })}
        />
      </Section>
      <Section title={t('settings.terminal.behavior')}>
        <Card>
          <ToggleRow label={t('settings.tool.terminal.meta')} checked={tools.terminal.option_as_meta} onChange={option_as_meta => update('terminal', { option_as_meta })} />
          <ToggleRow label={t('settings.tool.terminal.copy')} checked={tools.terminal.copy_on_selection} onChange={copy_on_selection => update('terminal', { copy_on_selection })} />
          <ToggleRow label={t('settings.tool.terminal.bell')} checked={tools.terminal.bell} onChange={bell => update('terminal', { bell })} />
          <ToggleRow label={t('settings.tool.terminal.integration')} checked={tools.terminal.shell_integration} onChange={shell_integration => update('terminal', { shell_integration })} />
        </Card>
      </Section>
    </>
  );
}

function TerminalPreferenceRows({ preferences, options, onChange }: {
  preferences: TerminalPreferences;
  options: TerminalOptions | null;
  onChange: (next: TerminalPreferences) => void;
}) {
  const t = useT();
  const set = (change: Partial<TerminalPreferences>) => onChange({ ...preferences, ...change });
  const shellAvailable = preferences.shell === ''
    || options?.shells.some(shell => shell.path === preferences.shell);
  return (
    <Card className="set-terminal">
      <SelectRow
        mono
        label={t('settings.terminal.fontFamily')}
        value={preferences.font_family}
        onChange={font_family => set({ font_family: font_family as TerminalPreferences['font_family'] })}
        options={[
          { value: 'jetbrains-mono', label: 'JetBrains Mono' },
          { value: 'system-mono', label: t('settings.terminal.font.system') },
          { value: 'sf-mono', label: 'SF Mono' },
          { value: 'menlo', label: 'Menlo' },
        ]}
      />
      <Row
        label={t('settings.terminal.fontSize')}
        control={(
          <SettingsStepper
            label={t('settings.terminal.fontSize')}
            value={preferences.font_size}
            min={10}
            max={22}
            decreaseLabel={t('settings.terminal.fontSize.decrease')}
            increaseLabel={t('settings.terminal.fontSize.increase')}
            formatValue={value => `${value}px`}
            onChange={font_size => set({ font_size })}
          />
        )}
      />
      <Row
        label={t('settings.terminal.lineHeight')}
        control={(
          <SettingsStepper
            label={t('settings.terminal.lineHeight')}
            value={preferences.line_height}
            min={1}
            max={1.6}
            step={0.05}
            decreaseLabel={t('settings.stepper.decrease').replace('{label}', t('settings.terminal.lineHeight'))}
            increaseLabel={t('settings.stepper.increase').replace('{label}', t('settings.terminal.lineHeight'))}
            formatValue={value => value.toFixed(2).replace(/0$/, '')}
            onChange={line_height => set({ line_height })}
          />
        )}
      />
      <Row
        label={t('settings.terminal.cursorStyle')}
        control={(
          <Segmented<TerminalPreferences['cursor_style']>
            size="sm"
            label={t('settings.terminal.cursorStyle')}
            value={preferences.cursor_style}
            onValueChange={cursor_style => set({ cursor_style })}
            options={[
              { value: 'block', label: t('settings.terminal.cursor.block') },
              { value: 'bar', label: t('settings.terminal.cursor.bar') },
              { value: 'underline', label: t('settings.terminal.cursor.underline') },
            ]}
          />
        )}
      />
      <ToggleRow
        label={t('settings.terminal.cursorBlink.label')}
        checked={preferences.cursor_blink}
        onChange={cursor_blink => set({ cursor_blink })}
      />
      <SelectRow
        mono
        label={t('settings.terminal.scrollback')}
        value={preferences.scrollback_lines}
        onChange={value => set({ scrollback_lines: Number(value) as TerminalPreferences['scrollback_lines'] })}
        options={[
          { value: '1000', label: '1,000' },
          { value: '5000', label: '5,000' },
          { value: '10000', label: '10,000' },
          { value: '50000', label: '50,000' },
        ]}
      />
      <SelectRow
        mono
        label={t('settings.terminal.shell')}
        value={preferences.shell}
        disabled={!options}
        onChange={shell => set({ shell })}
      >
        <option value="">
          {options ? `${t('settings.terminal.shell.system')} · ${options.system_shell}` : t('common.loading')}
        </option>
        {!shellAvailable && preferences.shell && <option value={preferences.shell}>{preferences.shell}</option>}
        {options?.shells.map(shell => (
          <option key={shell.path} value={shell.path}>{shell.label} · {shell.path}</option>
        ))}
      </SelectRow>
      <Row
        label={t('settings.terminal.startDirectory')}
        control={(
          <Segmented<TerminalPreferences['start_directory']>
            size="sm"
            label={t('settings.terminal.startDirectory')}
            value={preferences.start_directory}
            onValueChange={start_directory => set({ start_directory })}
            options={[
              { value: 'context', label: t('settings.terminal.startDirectory.context') },
              { value: 'home', label: t('settings.terminal.startDirectory.home') },
            ]}
          />
        )}
      />
    </Card>
  );
}
