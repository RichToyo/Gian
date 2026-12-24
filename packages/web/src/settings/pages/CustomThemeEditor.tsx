import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Copy, Dices, Upload } from 'lucide-react';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { setCustomThemeDraft, themeEnginePatch, type SkinMode } from '../../theme.js';
import { customThemeVars } from '../../theme-engine/apply.js';
import { parseHex, toSlotHex } from '../../theme-engine/color.js';
import {
  CUSTOM_SKIN_ID, correctSlots, darkerSidebarAvailable, deriveCustomTheme, SLOTS, toCustomThemeSetting,
  type CustomTheme, type Slot, type SlotColors,
} from '../../theme-engine/custom.js';
import { formatShare, parseImport, type ImportError } from '../../theme-engine/share.js';
import { randomSeed, surpriseRoll } from '../../theme-engine/surprise.js';
import { Button, Card, Dialog, Row, Section, Switch } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';

type T = ReturnType<typeof useT>;

/** The inline custom properties that paint a preview of `theme` in `mode`. */
export function customPreviewStyle(theme: CustomTheme, mode: SkinMode, gradient: boolean): CSSProperties {
  const derived = deriveCustomTheme({ ...theme, windowGradient: gradient }, mode);
  return Object.fromEntries(customThemeVars(derived)) as CSSProperties;
}

/** A hex field value as `#RRGGBB`, or null (3 or 6 digits, `#` optional). */
export function readHexField(value: string): string | null {
  const trimmed = value.trim();
  if (!/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(trimmed)) return null;
  const parsed = parseHex(trimmed);
  return parsed ? toSlotHex(parsed.rgb) : null;
}

function withSlot(colors: SlotColors, index: number, color: string): SlotColors {
  const next = [...colors];
  next[index] = color;
  return next as unknown as SlotColors;
}

function slotList(t: T, slots: readonly Slot[]): string {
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

/**
 * Settings › Appearance › Custom theme (v0.8.4): four colour slots, the
 * darker sidebar switch, a live preview, and Share, Import and Surprise
 * me. The theme's window gradient is set by the one Window gradient switch
 * below the editor (AppearancePage), which drives it while the theme is
 * on screen. A committed change saves the theme and makes it
 * the skin of the mode on screen; while a colour picker is open, the
 * window shows the unsaved colour live (setCustomThemeDraft).
 */
export function CustomThemeEditor({ stored, starter, shownMode, inUse, forcedSolid, patch }: {
  /** The stored custom theme (null: none yet; the editor starts from
   *  `starter` and saves on the first change). */
  stored: CustomTheme | null;
  starter: CustomTheme;
  shownMode: SkinMode;
  /** The custom theme is the skin of the mode on screen. */
  inUse: boolean;
  /** Reduce Transparency or Increase Contrast force the solid frame. */
  forcedSolid: boolean;
  patch: SettingsPageProps['patch'];
}) {
  const t = useT();
  const base = stored ?? starter;
  const baseKey = JSON.stringify(base);
  const [draft, setDraft] = useState<CustomTheme>(base);
  const [hexText, setHexText] = useState<string[]>([...base.colors]);
  const [hexError, setHexError] = useState<number | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const pickers = useRef<(HTMLInputElement | null)[]>([]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const ids = useId();

  // A saved (or externally changed) theme resets the draft.
  useEffect(() => {
    setDraft(base);
    setHexText([...base.colors]);
    setHexError(null);
  }, [baseKey]);
  // Leaving the page ends any live preview.
  useEffect(() => () => setCustomThemeDraft(null), []);

  const gradientOn = draft.windowGradient && !forcedSolid;
  const derived = useMemo(() => deriveCustomTheme(draft, shownMode, !forcedSolid), [draft, shownMode, forcedSolid]);
  const preview = useMemo(() => customPreviewStyle(draft, shownMode, gradientOn), [draft, shownMode, gradientOn]);
  const darkerAvailable = darkerSidebarAvailable(shownMode, draft.colors[0]);
  const darkerUsable = darkerAvailable && gradientOn;

  const save = (next: CustomTheme) => {
    setDraft(next);
    setHexText([...next.colors]);
    setHexError(null);
    setCustomThemeDraft(null);
    const setting = toCustomThemeSetting(next);
    patch(themeEnginePatch(shownMode === 'dark'
      ? { custom_theme: setting, skin_dark: CUSTOM_SKIN_ID }
      : { custom_theme: setting, skin_light: CUSTOM_SKIN_ID }));
  };

  // The native `change` event fires when a colour picker commits (React's
  // onChange fires on every input, which only previews).
  useEffect(() => {
    const cleanups = pickers.current.map((input, index) => {
      if (!input) return () => {};
      const commit = () => save({ ...draftRef.current, colors: withSlot(draftRef.current.colors, index, input.value.toUpperCase()) });
      input.addEventListener('change', commit);
      return () => input.removeEventListener('change', commit);
    });
    return () => cleanups.forEach(cleanup => cleanup());
  }, [shownMode]);

  const previewSlot = (index: number, value: string) => {
    const next = { ...draft, colors: withSlot(draft.colors, index, value.toUpperCase()) };
    setDraft(next);
    setHexText(next.colors.map(String));
    if (inUse) setCustomThemeDraft(next);
  };

  const commitHex = (index: number) => {
    const value = readHexField(hexText[index] ?? '');
    if (!value) {
      setHexError(index);
      return;
    }
    setHexError(null);
    if (value !== draft.colors[index] || !stored) save({ ...draft, colors: withSlot(draft.colors, index, value) });
    else setHexText(draft.colors.map(String));
  };

  const share = async () => {
    const value = formatShare(draft.colors);
    try {
      await navigator.clipboard.writeText(value);
      toast({ kind: 'success', message: t('settings.customTheme.share.copied').replace('{value}', value) });
    } catch {
      toast({ kind: 'error', message: t('settings.customTheme.share.failed').replace('{value}', value) });
    }
  };

  const surprise = () => {
    const roll = surpriseRoll(shownMode, randomSeed());
    save({ ...draft, colors: roll.colors });
  };

  const applyImport = (colors: SlotColors) => {
    const corrected = correctSlots(colors, shownMode);
    save({ ...draft, colors: corrected.colors });
    setImportOpen(false);
    toast({
      kind: 'success',
      message: corrected.adjusted.length === 0
        ? t('settings.customTheme.import.done')
        : t('settings.customTheme.import.adjusted').replace('{slots}', slotList(t, corrected.adjusted)),
    });
  };

  const modeName = t(shownMode === 'dark' ? 'settings.theme.dark' : 'settings.theme.light');
  const darkerHelp = shownMode === 'dark' ? t('settings.customTheme.darker.darkMode')
    : !darkerAvailable ? t('settings.customTheme.darker.lightNavigation')
      : !gradientOn ? t('settings.customTheme.darker.needsGradient')
        : t('settings.customTheme.darker.help');

  return (
    <Section
      id="settings-control-appearance.customTheme"
      title={t('settings.customTheme.section')}
      aside={stored && !inUse ? (
        <button
          type="button"
          className="apr-link"
          data-testid="custom-theme-use"
          onClick={() => patch(themeEnginePatch(shownMode === 'dark' ? { skin_dark: CUSTOM_SKIN_ID } : { skin_light: CUSTOM_SKIN_ID }))}
        >
          {t('settings.customTheme.use').replace('{mode}', modeName)}
        </button>
      ) : undefined}
    >
      <Card className="apr-ct" data-testid="custom-theme-editor">
        <div className="apr-ct-top">
          <CustomPreview style={preview} gradient={gradientOn} label={t('settings.customTheme.preview').replace('{mode}', modeName)} />
          <div className="apr-ct-slots" role="group" aria-label={t('settings.customTheme.colours')}>
            {SLOTS.map((slot, index) => {
              const label = t(`settings.customTheme.slot.${slot}`);
              const errorId = `${ids}-${slot}-error`;
              return (
                <div key={slot} className="apr-ct-slot" data-testid={`custom-theme-slot-${slot}`}>
                  <label className="apr-ct-slot-label" htmlFor={`${ids}-${slot}-hex`}>
                    {label}
                    <small>{t(`settings.customTheme.slot.${slot}.help`)}</small>
                  </label>
                  <span className="apr-ct-slot-controls">
                    <input
                      ref={element => { pickers.current[index] = element; }}
                      type="color"
                      className="apr-ct-swatch"
                      value={draft.colors[index]!.toLowerCase()}
                      aria-label={t('settings.customTheme.pick').replace('{slot}', label)}
                      data-testid={`custom-theme-picker-${slot}`}
                      onChange={event => previewSlot(index, event.target.value)}
                    />
                    <input
                      id={`${ids}-${slot}-hex`}
                      type="text"
                      className="apr-ct-hex"
                      spellCheck={false}
                      autoComplete="off"
                      maxLength={7}
                      value={hexText[index] ?? ''}
                      aria-invalid={hexError === index || undefined}
                      aria-describedby={hexError === index ? errorId : undefined}
                      data-testid={`custom-theme-hex-${slot}`}
                      onChange={event => {
                        const next = [...hexText];
                        next[index] = event.target.value;
                        setHexText(next);
                        if (hexError === index) setHexError(null);
                      }}
                      onBlur={() => commitHex(index)}
                      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                        if (event.key === 'Enter') commitHex(index);
                        if (event.key === 'Escape') {
                          setHexText(draft.colors.map(String));
                          setHexError(null);
                        }
                      }}
                    />
                  </span>
                  {hexError === index && <span className="apr-ct-error" id={errorId} role="alert">{t('settings.customTheme.hexError')}</span>}
                </div>
              );
            })}
          </div>
        </div>
        <div className="apr-ct-note" role="status" aria-live="polite" data-testid="custom-theme-adjusted">
          {derived.adjusted.length > 0 && t('settings.customTheme.adjusted').replace('{mode}', modeName).replace('{slots}', slotList(t, derived.adjusted))}
        </div>
        <div className="apr-ct-actions">
          <Button size="sm" icon={<Copy size={14} />} data-testid="custom-theme-share" onClick={() => void share()}>
            {t('settings.customTheme.share')}
          </Button>
          <Button size="sm" icon={<Upload size={14} />} data-testid="custom-theme-import" onClick={() => setImportOpen(true)}>
            {t('settings.customTheme.import')}
          </Button>
          <Button size="sm" icon={<Dices size={14} />} data-testid="custom-theme-surprise" onClick={surprise}>
            {t('settings.customTheme.surprise')}
          </Button>
        </div>
        <Row
          id="settings-control-appearance.darkerSidebar"
          className={darkerUsable ? undefined : 'apr-row-disabled'}
          label={t('settings.customTheme.darker')}
          help={darkerHelp}
          control={(
            <Switch
              checked={darkerUsable && draft.darkerSidebar}
              aria-label={t('settings.customTheme.darker')}
              aria-disabled={!darkerUsable || undefined}
              className={darkerUsable ? undefined : 'apr-switch-locked'}
              data-testid="custom-theme-darker"
              onCheckedChange={next => { if (darkerUsable) save({ ...draft, darkerSidebar: next }); }}
            />
          )}
        />
      </Card>
      <ImportDialog open={importOpen} onClose={() => setImportOpen(false)} onApply={applyImport} />
    </Section>
  );
}

/** A mini window painted with a theme's own tokens (inline properties):
 *  top bar, sidebar pane with an active row, a badge and presence, and a
 *  content island with a mention and an accent button. */
export function CustomPreview({ style, gradient, label }: { style: CSSProperties; gradient: boolean; label: string }) {
  return (
    <div className="apr-ct-preview" role="img" aria-label={label} data-window-gradient={gradient ? 'on' : 'off'} style={style} data-testid="custom-theme-preview">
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

function ImportDialog({ open, onClose, onApply }: { open: boolean; onClose: () => void; onApply: (colors: SlotColors) => void }) {
  const t = useT();
  const [text, setText] = useState('');
  const [error, setError] = useState<ImportError | null>(null);
  const fieldId = useId();
  const errorId = useId();
  const helpId = useId();
  useEffect(() => {
    if (!open) return;
    setText('');
    setError(null);
  }, [open]);

  const apply = () => {
    const result = parseImport(text);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onApply(result.colors);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      title={t('settings.customTheme.import.title')}
      data-testid="custom-theme-import-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="custom-theme-import-cancel">{t('common.cancel')}</Button>
          <Button variant="primary" onClick={apply} data-testid="custom-theme-import-apply">{t('settings.customTheme.import.apply')}</Button>
        </>
      )}
    >
      <label className="apr-ct-import-label" htmlFor={fieldId}>{t('settings.customTheme.import.label')}</label>
      <input
        id={fieldId}
        type="text"
        className="apr-ct-import-field"
        spellCheck={false}
        autoComplete="off"
        placeholder="#262A6B, #3D5AFE, #455C00, #E53935"
        value={text}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${errorId} ${helpId}` : helpId}
        data-testid="custom-theme-import-field"
        onChange={event => {
          setText(event.target.value);
          if (error) setError(null);
        }}
        onKeyDown={event => { if (event.key === 'Enter') apply(); }}
        autoFocus
      />
      {error && <p className="apr-ct-error" id={errorId} role="alert" data-testid="custom-theme-import-error">{importErrorText(t, error)}</p>}
      <p className="apr-ct-import-help" id={helpId}>{t('settings.customTheme.import.help')}</p>
    </Dialog>
  );
}
