import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Copy, Dices, Upload } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import type { SkinMode } from '../../theme.js';
import { THEME_NAME_MAX } from '../../theme-engine/app-theme.js';
import { customThemeVars } from '../../theme-engine/apply.js';
import { parseHex, toSlotHex } from '../../theme-engine/color.js';
import { darkerSidebarAvailable, deriveCustomTheme, SLOTS, type CustomTheme, type Slot, type SlotColors } from '../../theme-engine/custom.js';
import type { ModeScrims, RailScrim } from '../../theme-engine/rail-scrim.js';
import { parseImport, type ImportError } from '../../theme-engine/share.js';
import { readSlackTheme, type SlackTheme } from '../../theme-engine/slack-themes.js';
import { randomSeed, surpriseRoll } from '../../theme-engine/surprise.js';
import { Button, Card, Dialog, Row, Switch } from '../../ui/index.js';
import type { T } from '../theme-names.js';

/** What paints a preview of `theme` in `mode`: its inline custom properties
 *  and the scrim on its sidebar (`pick` is the user's, if any). */
function customPreview(theme: CustomTheme, mode: SkinMode, gradient: boolean, pick: RailScrim | null): { style: CSSProperties; scrim: RailScrim | null } {
  const derived = deriveCustomTheme({ ...theme, windowGradient: gradient }, mode, true, pick);
  return { style: Object.fromEntries(customThemeVars(derived)) as CSSProperties, scrim: derived.scrim };
}

/** A hex field value as `#RRGGBB`, or null (3 or 6 digits, `#` optional). */
export function readHexField(value: string): string | null {
  const trimmed = value.trim();
  if (!/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(trimmed)) return null;
  const parsed = parseHex(trimmed);
  return parsed ? toSlotHex(parsed.rgb) : null;
}

export function slotList(t: T, slots: readonly Slot[]): string {
  return slots.map(slot => t(`settings.customTheme.slot.${slot}`)).join(', ');
}

/** The import error as one sentence for the dialog. */
export function importErrorText(t: T, error: ImportError): string {
  switch (error.code) {
    case 'empty': return t('settings.customTheme.import.error.empty');
    case 'count': return t('settings.customTheme.import.error.count').replace('{count}', String(error.count));
    case 'value': return t('settings.customTheme.import.error.value').replace('{position}', String(error.position)).replace('{value}', error.value);
  }
}

/** What the editor has open: nothing of it is stored until Save. */
export interface ThemeEdit {
  /** The saved theme it changes; null for a new one. */
  id: string | null;
  /** Null until it is typed: the suggestion. */
  name: string | null;
  theme: CustomTheme;
  scrims: ModeScrims;
  /** The Surprise me theme its colours are a copy of. */
  copyOf?: string;
  /** Something was changed since it opened. */
  dirty?: boolean;
}

/**
 * The editor of a theme of four colours: its name, the colours, a preview
 * and the darker sidebar. The window shows every change at once
 * (setThemeDraft, by ThemeSection) and none is stored before Save.
 */
export function ThemeEditor({ edit, suggested, mode, forcedSolid, controls, onChange, onImport, onShare, onSave, onCancel }: {
  edit: ThemeEdit;
  /** The name it gets when none is typed. */
  suggested: string;
  mode: SkinMode;
  /** Reduce Transparency or Increase Contrast force the solid frame. */
  forcedSolid: boolean;
  /** The window gradient and the rail scrim of the draft. */
  controls: ReactNode;
  onChange: (change: Partial<ThemeEdit>) => void;
  onImport: () => void;
  onShare: () => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const { theme, scrims } = edit;
  const { colors } = theme;
  /** A hex field while it is typed in. */
  const [typed, setTyped] = useState<{ index: number; text: string; wrong?: boolean } | null>(null);
  const name = useRef<HTMLInputElement>(null);
  const ids = useId();
  useEffect(() => { name.current?.focus({ preventScroll: true }); }, []);

  const gradientOn = theme.windowGradient && !forcedSolid;
  const adjusted = useMemo(() => deriveCustomTheme(theme, mode, !forcedSolid).adjusted, [theme, mode, forcedSolid]);
  const pick = forcedSolid ? null : scrims[mode] ?? null;
  const preview = useMemo(() => customPreview(theme, mode, gradientOn, pick), [theme, mode, gradientOn, pick]);
  const darkerAvailable = darkerSidebarAvailable(mode, colors[0]);
  const darkerUsable = darkerAvailable && gradientOn;

  const setSlot = (index: number, color: string) => {
    if (color !== colors[index]) onChange({ theme: { ...theme, colors: colors.map((old, slot) => (slot === index ? color : old)) as unknown as SlotColors } });
  };
  const commitHex = (index: number) => {
    if (typed?.index !== index) return;
    const color = readHexField(typed.text);
    if (color) setSlot(index, color);
    setTyped(color ? null : { ...typed, wrong: true });
  };

  const modeName = t(`settings.theme.${mode}`);
  const darkerHelp = mode === 'dark' ? 'settings.customTheme.darker.darkMode'
    : !darkerAvailable ? 'settings.customTheme.darker.lightNavigation'
      : !gradientOn ? 'settings.customTheme.darker.needsGradient'
        : 'settings.customTheme.darker.help';

  return (
    <Card className="apr-ct" data-testid="theme-editor">
      <h4 className="apr-ct-title">{t(edit.id ? 'settings.themes.editor.edit' : 'settings.themes.editor.new')}</h4>
      {edit.copyOf && <p className="thm-help" data-testid="theme-editor-copy">{t('settings.themes.editor.copy').replace('{theme}', edit.copyOf)}</p>}
      <div className="apr-ct-name">
        <label htmlFor={`${ids}-name`}>{t('settings.themes.name')}</label>
        <input
          ref={name}
          id={`${ids}-name`}
          type="text"
          className="apr-ct-field"
          autoComplete="off"
          maxLength={THEME_NAME_MAX}
          placeholder={suggested}
          value={edit.name ?? ''}
          data-testid="theme-editor-name"
          onChange={event => onChange({ name: event.target.value })}
          onKeyDown={event => { if (event.key === 'Enter') onSave(); }}
        />
      </div>
      <div className="apr-ct-top">
        <CustomPreview {...preview} gradient={gradientOn} label={t('settings.customTheme.preview').replace('{mode}', modeName)} />
        <div className="apr-ct-slots" role="group" aria-label={t('settings.customTheme.colours')}>
          {SLOTS.map((slot, index) => {
            const label = t(`settings.customTheme.slot.${slot}`);
            const field = typed?.index === index ? typed : null;
            const errorId = `${ids}-${slot}-error`;
            return (
              <div key={slot} className="apr-ct-slot" data-testid={`custom-theme-slot-${slot}`}>
                <label className="apr-ct-slot-label" htmlFor={`${ids}-${slot}-hex`}>
                  {label}
                  <small>{t(`settings.customTheme.slot.${slot}.help`)}</small>
                </label>
                <span className="apr-ct-slot-controls">
                  <input
                    type="color"
                    className="apr-ct-swatch"
                    value={colors[index]!.toLowerCase()}
                    aria-label={t('settings.customTheme.pick').replace('{slot}', label)}
                    data-testid={`custom-theme-picker-${slot}`}
                    onChange={event => { setTyped(null); setSlot(index, event.target.value.toUpperCase()); }}
                  />
                  <input
                    id={`${ids}-${slot}-hex`}
                    type="text"
                    className="apr-ct-field apr-ct-hex"
                    spellCheck={false}
                    autoComplete="off"
                    maxLength={7}
                    value={field?.text ?? colors[index]}
                    aria-invalid={field?.wrong || undefined}
                    aria-describedby={field?.wrong ? errorId : undefined}
                    data-testid={`custom-theme-hex-${slot}`}
                    onChange={event => setTyped({ index, text: event.target.value })}
                    onBlur={() => commitHex(index)}
                    onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                      if (event.key === 'Enter') commitHex(index);
                      if (event.key === 'Escape') setTyped(null);
                    }}
                  />
                </span>
                {field?.wrong && <span className="apr-ct-error" id={errorId} role="alert">{t('settings.customTheme.hexError')}</span>}
              </div>
            );
          })}
        </div>
      </div>
      <div className="apr-ct-note" role="status" aria-live="polite" data-testid="custom-theme-adjusted">
        {adjusted.length > 0 && t('settings.customTheme.adjusted').replace('{mode}', modeName).replace('{slots}', slotList(t, adjusted))}
      </div>
      <div className="apr-ct-actions">
        <Button size="sm" icon={<Dices size={14} />} data-testid="custom-theme-random" onClick={() => { setTyped(null); onChange({ theme: { ...theme, colors: surpriseRoll(mode, randomSeed()).colors }, scrims: {} }); }}>
          {t('settings.customTheme.random')}
        </Button>
        <Button size="sm" icon={<Upload size={14} />} data-testid="custom-theme-import" onClick={onImport}>{t('settings.customTheme.import')}</Button>
        <Button size="sm" icon={<Copy size={14} />} data-testid="custom-theme-share" onClick={onShare}>{t('settings.customTheme.share')}</Button>
      </div>
      {controls}
      <Row
        id="settings-control-appearance.darkerSidebar"
        className={darkerUsable ? undefined : 'apr-row-disabled'}
        label={t('settings.customTheme.darker')}
        help={t(darkerHelp)}
        control={(
          <Switch
            checked={darkerUsable && theme.darkerSidebar}
            aria-label={t('settings.customTheme.darker')}
            aria-disabled={!darkerUsable || undefined}
            className={darkerUsable ? undefined : 'apr-switch-locked'}
            data-testid="custom-theme-darker"
            // Its own pane takes the place of a scrim picked for light mode.
            onCheckedChange={next => { if (darkerUsable) onChange({ theme: { ...theme, darkerSidebar: next }, scrims: scrims.dark ? { dark: scrims.dark } : {} }); }}
          />
        )}
      />
      <div className="apr-ct-foot">
        <Button onClick={onCancel} data-testid="theme-editor-cancel">{t('common.cancel')}</Button>
        <Button variant="primary" onClick={onSave} data-testid="theme-editor-save">{t('settings.themes.save')}</Button>
      </div>
    </Card>
  );
}

/** A mini window painted with a theme's own tokens (inline properties):
 *  top bar, sidebar pane with an active row, a badge and presence, and a
 *  content island with a mention and an accent button. */
function CustomPreview({ style, scrim, gradient, label }: { style: CSSProperties; scrim: RailScrim | null; gradient: boolean; label: string }) {
  return (
    <div className="apr-ct-preview" role="img" aria-label={label} data-window-gradient={gradient ? 'on' : 'off'} data-rail-scrim={scrim ?? undefined} style={style} data-testid="custom-theme-preview">
      <span className="apr-ct-pv-top"><i className="apr-ct-pv-search" /></span>
      <span className="apr-ct-pv-side">
        <i className="apr-ct-pv-muted" />
        <span className="apr-ct-pv-row"><i className="apr-ct-pv-fg" /><b className="apr-ct-pv-badge">3</b></span>
        <span className="apr-ct-pv-row is-active"><i /></span>
        <span className="apr-ct-pv-row"><i className="apr-ct-pv-fg short" /></span>
        <i className="apr-ct-pv-muted" />
        <span className="apr-ct-pv-row"><em className="apr-ct-pv-dot" /><i className="apr-ct-pv-fg" /></span>
        <span className="apr-ct-pv-row"><em className="apr-ct-pv-dot" /><i className="apr-ct-pv-fg short" /></span>
      </span>
      <span className="apr-ct-pv-island">
        <i className="apr-ct-pv-text" />
        <i className="apr-ct-pv-text2" />
        <span className="apr-ct-pv-mention"><i /></span>
        <i className="apr-ct-pv-text2 short" />
        <span className="apr-ct-pv-button" />
      </span>
    </div>
  );
}

/** One field and its Save, for a name or for what Share copied. `onSubmit`
 *  answers what is wrong with the text, or null. */
function FieldDialog({ open, title, label, initial = '', help, placeholder, maxLength, submit, testId, onSubmit, onClose }: {
  open: boolean;
  title: string;
  label: string;
  initial?: string;
  help?: string;
  placeholder?: string;
  maxLength?: number;
  submit: string;
  testId: string;
  onSubmit: (text: string) => string | null;
  onClose: () => void;
}) {
  const t = useT();
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    setText(initial);
    setError(null);
  }, [open]);
  const send = () => setError(onSubmit(text));
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      title={title}
      data-testid={`${testId}-dialog`}
      footer={(
        <>
          <Button onClick={onClose} data-testid={`${testId}-cancel`}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={send} data-testid={`${testId}-apply`}>{submit}</Button>
        </>
      )}
    >
      <label className="apr-ct-import-label" htmlFor={id}>{label}</label>
      <input
        id={id}
        type="text"
        className="apr-ct-field apr-ct-import-field"
        spellCheck={false}
        autoComplete="off"
        placeholder={placeholder}
        maxLength={maxLength}
        value={text}
        aria-invalid={error ? true : undefined}
        aria-describedby={[error && `${id}-error`, help && `${id}-help`].filter(Boolean).join(' ') || undefined}
        data-testid={`${testId}-field`}
        onChange={event => {
          setText(event.target.value);
          setError(null);
        }}
        onFocus={event => event.target.select()}
        onKeyDown={event => { if (event.key === 'Enter') send(); }}
        autoFocus
      />
      {error && <p className="apr-ct-error" id={`${id}-error`} role="alert" data-testid={`${testId}-error`}>{error}</p>}
      {help && <p className="apr-ct-import-help" id={`${id}-help`}>{help}</p>}
    </Dialog>
  );
}

/** Asks for a theme's name, with one to start from. */
export function NameDialog({ open, title, initial, onSave, onClose }: { open: boolean; title: string; initial: string; onSave: (name: string) => void; onClose: () => void }) {
  const t = useT();
  return (
    <FieldDialog
      open={open}
      title={title}
      label={t('settings.themes.name')}
      initial={initial}
      maxLength={THEME_NAME_MAX}
      submit={t('settings.themes.save')}
      testId="theme-name"
      onClose={onClose}
      onSubmit={text => {
        const name = text.trim();
        if (!name) return t('settings.themes.name.error');
        onSave(name);
        return null;
      }}
    />
  );
}

/** Reads what Share copied: colours, or the id of a Surprise me theme. */
export function ImportDialog({ open, onApply, onClose }: { open: boolean; onApply: (theme: SlotColors | SlackTheme) => void; onClose: () => void }) {
  const t = useT();
  return (
    <FieldDialog
      open={open}
      title={t('settings.customTheme.import.title')}
      label={t('settings.customTheme.import.label')}
      help={t('settings.customTheme.import.help')}
      placeholder="#262A6B, #3D5AFE, #455C00, #E53935"
      submit={t('settings.customTheme.import.apply')}
      testId="theme-import"
      onClose={onClose}
      onSubmit={text => {
        const theme = readSlackTheme(text.trim().toLowerCase());
        const result = theme ? null : parseImport(text);
        if (result && !result.ok) return importErrorText(t, result.error);
        onApply(theme ?? (result as { colors: SlotColors }).colors);
        return null;
      }}
    />
  );
}
