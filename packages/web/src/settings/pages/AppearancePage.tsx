import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, Lock, Monitor, Moon, Palette, Sparkles, Sun, X } from 'lucide-react';
import type { CSSProperties } from 'react';
import { SKIN_CATALOG, getSkinEntry, type AppearanceMode, type SkinCatalogEntry, type SkinId, type SystemConfig } from '@gian/shared';
import {
  MAX_ZOOM_PERCENT,
  MIN_ZOOM_PERCENT,
  ZOOM_STEP_PERCENT,
  setZoomPercent,
  useZoomPercent,
} from '../../display-prefs.js';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import {
  currentFrameEnvironment,
  frameState,
  previewSkin,
  readAppearance,
  resolveMode,
  themeEnginePatch,
  useSystemDark,
  windowGradientState,
  type AppearanceConfig,
  type FrameState,
  type ReadAppearance,
  type SkinMode,
  type WindowGradientState,
} from '../../theme.js';
import { CUSTOM_SKIN_ID, STARTER_CUSTOM_THEME, toCustomThemeSetting, type CustomTheme } from '../../theme-engine/custom.js';
import { CustomThemeEditor, customPreviewStyle } from './CustomThemeEditor.js';
import { Card, Row, Section, Segmented, Switch } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { SelectRow, SettingsPageBody } from './page-kit.js';

/** Zoom steps: the lattice Cmd+/- also snaps to. */
const ZOOM_OPTIONS: readonly number[] = (() => {
  const options: number[] = [];
  for (let p = MIN_ZOOM_PERCENT; p <= MAX_ZOOM_PERCENT; p += ZOOM_STEP_PERCENT) options.push(p);
  return options;
})();

/** Thumbnails per row in a skin grid (Up/Down move by one row). A narrow
 *  grid (appearance.css container query) shows half as many; both divide
 *  the six solid skins, so every kind still starts a new row. */
const GRID_COLUMNS = 6;
const NARROW_GRID_COLUMNS = 3;

/** The columns the grid of `thumb` is laid out in right now. */
function gridColumns(thumb: HTMLElement): number {
  const grid = thumb.closest('.apr-grid');
  const tracks = grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).filter(track => /px$/.test(track)).length : 0;
  return tracks === NARROW_GRID_COLUMNS ? NARROW_GRID_COLUMNS : GRID_COLUMNS;
}

/** "Use skin default" clears both app-wide keys; the Host deletes a key
 *  sent as null (settings-ux.md §4.2). SystemConfig types them without
 *  null, hence the cast. */
const CLEAR_FRAME_SETTINGS = { sidebar_translucency: null, frame_opacity: null } as unknown as Partial<SystemConfig>;

const VIOLET_POINTER_KEY = 'gian.appearance.violetPointer.v1';

/**
 * Whether the one-time pointer to the violet skins applies (Q19 / Q20,
 * settings-ux.md §6.3). Plum, the 0.8.1 default accent, migrates to
 * Default Light (or Porcelain) with Default Dark, so violet users land on
 * that pair. A Host with the 0.8.2 settings migrates on load and does not
 * report the old accent, so the pair is the signal there; a Host without
 * them still sends `accent`, and only plum gets the pointer.
 */
export function violetPointerApplies(config: AppearanceConfig | null | undefined): boolean {
  const settings = readAppearance(config);
  if (settings.source === 'migrated') return config?.accent == null || config.accent === 'plum';
  return (settings.skin_light === 'default-light' || settings.skin_light === 'porcelain') && settings.skin_dark === 'default-dark';
}

function readPointerDismissed(): boolean {
  try { return localStorage.getItem(VIOLET_POINTER_KEY) === 'dismissed'; } catch { return false; }
}

function writePointerDismissed(): void {
  try { localStorage.setItem(VIOLET_POINTER_KEY, 'dismissed'); } catch { /* localStorage may be unavailable */ }
}

/**
 * Settings › Appearance (v0.8.2 WS-6a, skins/settings-ux.md): the mode
 * (Light, Dark, System), a light skin and a dark skin from the 20-skin
 * catalog, and the app-wide sidebar translucency with zoom. Every change
 * saves at once through `settings.save` and shows live; a skin picked for
 * the mode that is not showing is only stored (Q18). Integrated skins
 * replace the 0.8.1 Theme and Accent settings, so there is no accent
 * picker.
 */
export function AppearancePage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-appearance" sections={['appearance']} config={config}>
      {loaded => <AppearanceBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

/** A skin pick: a catalog skin or the custom theme. */
type SkinPick = SkinId | typeof CUSTOM_SKIN_ID;

interface StoredNote {
  mode: SkinMode;
  skin: SkinPick;
  previous: SkinPick;
}

/** The pick stored for a mode (the custom theme when it is the skin). */
function storedPick(settings: ReadAppearance, mode: SkinMode): SkinPick {
  if (mode === 'dark') return settings.custom_dark ? CUSTOM_SKIN_ID : settings.skin_dark;
  return settings.custom_light ? CUSTOM_SKIN_ID : settings.skin_light;
}

const CLEAR_WINDOW_GRADIENT = themeEnginePatch({ window_gradient: null });

function AppearanceBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const systemDark = useSystemDark();
  const settings = readAppearance(config);
  const shownMode = resolveMode(settings.appearance_mode, systemDark);
  const shownSkin = getSkinEntry(shownMode === 'dark' ? settings.skin_dark : settings.skin_light);
  const environment = currentFrameEnvironment();
  const shownCustom = storedPick(settings, shownMode) === CUSTOM_SKIN_ID ? settings.custom ?? null : null;
  const frame = frameState(shownSkin, settings, environment);
  const gradient = windowGradientState(shownSkin, settings, environment, shownCustom);
  /** Whether a grid thumbnail shows the window gradient. */
  const thumbGradient = (skin: SkinCatalogEntry) => windowGradientState(skin, settings, environment).on;
  const [note, setNote] = useState<StoredNote | null>(null);
  const [pointerOpen, setPointerOpen] = useState(() => !readPointerDismissed() && violetPointerApplies(config));
  const zoomPercent = useZoomPercent();
  const skinName = (skin: SkinCatalogEntry) => t(`skins.${skin.id}.name`);
  const pickName = (pick: SkinPick) => (pick === CUSTOM_SKIN_ID ? t('settings.customTheme.name') : skinName(getSkinEntry(pick)));

  // A stored-for-later note goes once its mode is the one showing.
  useEffect(() => {
    if (note && note.mode === shownMode) setNote(null);
  }, [note, shownMode]);

  const dismissPointer = () => {
    writePointerDismissed();
    setPointerOpen(false);
  };

  const pick = (mode: SkinMode, skin: SkinPick) => {
    const previous = storedPick(settings, mode);
    if (skin === previous) return;
    patch(themeEnginePatch(mode === 'dark' ? { skin_dark: skin } : { skin_light: skin }));
    if (pointerOpen && (skin === 'wisteria' || skin === 'lantern')) dismissPointer();
    if (mode === shownMode) {
      if (note?.mode === mode) setNote(null);
      return;
    }
    // Q18: the other mode's skin is stored for later; the window stays.
    setNote({ mode, skin, previous: note?.mode === mode ? note.previous : previous });
    toast({ kind: 'success', message: t(`settings.appearance.storedToast.${mode}`).replace('{skin}', pickName(skin)) });
  };

  const undo = (stored: StoredNote) => {
    patch(themeEnginePatch(stored.mode === 'dark' ? { skin_dark: stored.previous } : { skin_light: stored.previous }));
    setNote(null);
  };

  /** The one Window gradient switch drives the window on screen: the
   *  custom theme's own gradient while it is showing, otherwise the
   *  app-wide setting the built-in skins follow. */
  const setWindowGradient = (next: boolean) => {
    if (shownCustom) patch(themeEnginePatch({ custom_theme: toCustomThemeSetting({ ...shownCustom, windowGradient: next }) }));
    else patch(themeEnginePatch({ window_gradient: next }));
  };

  const modeName = (mode: SkinMode) => t(mode === 'dark' ? 'settings.theme.dark' : 'settings.theme.light');
  const storedNote = (mode: SkinMode) => (note?.mode === mode ? (
    <>
      <span>{t(settings.appearance_mode === 'system' ? 'settings.appearance.storedNote.system' : 'settings.appearance.storedNote.app').replace('{mode}', modeName(mode))}</span>
      <button type="button" className="apr-link" data-testid={`appearance-preview-${mode}`} onClick={() => previewSkin(document.body, note.skin, undefined, mode)}>
        {t('settings.appearance.preview')}
      </button>
      <button type="button" className="apr-link" data-testid={`appearance-undo-${mode}`} onClick={() => undo(note)}>
        {t('settings.appearance.undo')}
      </button>
    </>
  ) : null);

  return (
    <>
      {pointerOpen && (
        <div className="apr-pointer" role="note" data-testid="appearance-violet-pointer">
          <Palette aria-hidden className="apr-pointer-icon" />
          <p>{t('settings.appearance.violetPointer')}</p>
          <button type="button" className="apr-pointer-close" aria-label={t('common.dismiss')} title={t('common.dismiss')} onClick={dismissPointer}>
            <X aria-hidden />
          </button>
        </div>
      )}

      <Section id="settings-section-appearance" data-settings-section="appearance" title={t('settings.appearance.modeSection')}>
        <Card>
          <Row
            id="settings-control-appearance.theme"
            label={t('settings.appearance.mode')}
            help={t('settings.appearance.mode.help')}
            control={(
              <Segmented<AppearanceMode>
                label={t('settings.appearance.mode')}
                value={settings.appearance_mode}
                onValueChange={mode => patch({ appearance_mode: mode })}
                testIdPrefix="appearance-mode"
                options={[
                  { value: 'light', label: t('settings.theme.light'), icon: <Sun /> },
                  { value: 'dark', label: t('settings.theme.dark'), icon: <Moon /> },
                  { value: 'system', label: t('settings.theme.system'), icon: <Monitor /> },
                ]}
              />
            )}
          />
        </Card>
      </Section>

      {(['light', 'dark'] as const).map(mode => (
        <Section
          key={mode}
          id={mode === 'light' ? 'settings-control-appearance.lightSkin' : 'settings-control-appearance.darkSkin'}
          title={t(mode === 'light' ? 'settings.appearance.lightSkin' : 'settings.appearance.darkSkin')}
        >
          <Card id={mode === 'light' ? 'settings-control-appearance.accent' : undefined} className="apr-skins">
            <SkinGrid
              mode={mode}
              value={storedPick(settings, mode)}
              custom={settings.custom ?? null}
              customGradient={!!settings.custom?.windowGradient && !gradient.forced}
              thumbGradient={thumbGradient}
              onPick={skin => pick(mode, skin)}
            />
            <div className="apr-note" role="status" aria-live="polite" data-testid={`appearance-note-${mode}`}>
              {storedNote(mode)}
            </div>
          </Card>
        </Section>
      ))}

      <CustomThemeEditor
        stored={settings.custom ?? null}
        starter={STARTER_CUSTOM_THEME}
        shownMode={shownMode}
        inUse={!!shownCustom}
        forcedSolid={gradient.forced}
        patch={patch}
      />

      <Section
        title={t('settings.windowGradient.section')}
        aside={gradient.overridden ? (
          <button type="button" className="apr-link" data-testid="appearance-gradient-default" onClick={() => patch(CLEAR_WINDOW_GRADIENT)}>
            {t('settings.appearance.useSkinDefault')}
          </button>
        ) : undefined}
      >
        <Card>
          <WindowGradientRow
            gradient={gradient}
            skinName={skinName(shownSkin)}
            custom={!!shownCustom}
            onChange={setWindowGradient}
          />
        </Card>
      </Section>

      <Section
        title={environment.vibrancy ? t('settings.appearance.sidebarSection') : undefined}
        aside={environment.vibrancy && !frame.locked && frame.overridden ? (
          <button type="button" className="apr-link" data-testid="appearance-use-skin-default" onClick={() => patch(CLEAR_FRAME_SETTINGS)}>
            {t('settings.appearance.useSkinDefault')}
          </button>
        ) : undefined}
      >
        <Card>
          {environment.vibrancy && (
            <TranslucencyRows
              skin={shownSkin}
              skinName={shownCustom ? t('settings.customTheme.name') : skinName(shownSkin)}
              frame={shownCustom ? { ...frame, locked: true } : frame}
              gradientOn={gradient.on}
              custom={!!shownCustom}
              storedOpacity={settings.frame_opacity}
              reduced={environment.reducedTransparency}
              patch={patch}
            />
          )}
          <SelectRow
            id="settings-control-appearance.zoom"
            label={t('settings.appearance.zoom')}
            help={t('settings.appearance.zoom.help')}
            value={zoomPercent}
            options={ZOOM_OPTIONS.map(percent => ({ value: String(percent), label: `${percent}%` }))}
            onChange={value => setZoomPercent(Number(value))}
          />
        </Card>
      </Section>
    </>
  );
}

/**
 * One mode's skins: a radio group with a Solid row and a Gradient row
 * (settings-ux.md §2, §5). One tab stop; arrows move by one or by a row
 * and select, Home and End jump. Each thumbnail is drawn from the skin's
 * own tokens (`data-skin-scope`, styles/skins/skins.css).
 */
function SkinGrid({ mode, value, custom, customGradient, thumbGradient, onPick }: {
  mode: SkinMode;
  value: SkinPick;
  /** The stored custom theme: shown as one "Custom" entry when set. */
  custom: CustomTheme | null;
  customGradient: boolean;
  thumbGradient: (skin: SkinCatalogEntry) => boolean;
  onPick: (skin: SkinPick) => void;
}) {
  const t = useT();
  const groupId = useId();
  const refs = useRef(new Map<SkinPick, HTMLButtonElement>());
  const skins = SKIN_CATALOG.filter(skin => skin.mode === mode);
  const ordered: SkinPick[] = [
    ...skins.filter(skin => skin.kind === 'solid').map(skin => skin.id),
    ...skins.filter(skin => skin.kind === 'gradient').map(skin => skin.id),
    ...(custom ? [CUSTOM_SKIN_ID as SkinPick] : []),
  ];

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = ordered.length - 1;
    const columns = gridColumns(event.currentTarget);
    const target = {
      ArrowRight: index + 1,
      ArrowLeft: index - 1,
      ArrowDown: index + columns,
      ArrowUp: index - columns,
      Home: 0,
      End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = ordered[Math.min(last, Math.max(0, target))]!;
    refs.current.get(next)?.focus();
    onPick(next);
  };

  const label = t(mode === 'light' ? 'settings.appearance.lightSkin' : 'settings.appearance.darkSkin');
  return (
    <div className="apr-grid-group" role="radiogroup" aria-label={label} data-testid={`appearance-skins-${mode}`}>
      {(['solid', 'gradient'] as const).map(kind => (
        <div key={kind} className="apr-kind">
          <div className="apr-kind-label" id={`${groupId}-${kind}`}>
            {kind === 'gradient' && <Sparkles aria-hidden />}
            {t(`settings.appearance.kind.${kind}`)}
          </div>
          <div className="apr-grid" role="group" aria-labelledby={`${groupId}-${kind}`}>
            {skins.filter(skin => skin.kind === kind).map(skin => {
              const index = ordered.indexOf(skin.id);
              const checked = skin.id === value;
              const caption = skin.kind === 'gradient' ? 'gradient' : skin.translucency.default ? 'translucent' : 'solid';
              const name = t(`skins.${skin.id}.name`);
              const character = t(`skins.${skin.id}.character`);
              return (
                <button
                  key={skin.id}
                  ref={element => { if (element) refs.current.set(skin.id, element); else refs.current.delete(skin.id); }}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  aria-label={t(`settings.appearance.skinName.${caption}`).replace('{skin}', name)}
                  aria-describedby={`${groupId}-${skin.id}-character`}
                  title={character}
                  tabIndex={checked ? 0 : -1}
                  className="apr-thumb"
                  data-testid={`appearance-skin-${skin.id}`}
                  onClick={() => onPick(skin.id)}
                  onKeyDown={event => onKeyDown(event, index)}
                >
                  <span className="apr-mini">
                    <MiniPaint scope={skin.id} gradient={thumbGradient(skin)} />
                  </span>
                  <span className="apr-cap">
                    {name}
                    <small>{t(`settings.appearance.caption.${caption}`)}</small>
                  </span>
                  <span className="apr-tick" aria-hidden><Check /></span>
                  <span id={`${groupId}-${skin.id}-character`} hidden>{character}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
      {custom && (
        <div className="apr-kind">
          <div className="apr-kind-label" id={`${groupId}-custom`}>
            <Palette aria-hidden />
            {t('settings.customTheme.kind')}
          </div>
          <div className="apr-grid" role="group" aria-labelledby={`${groupId}-custom`}>
            <button
              ref={element => { if (element) refs.current.set(CUSTOM_SKIN_ID, element); else refs.current.delete(CUSTOM_SKIN_ID); }}
              type="button"
              role="radio"
              aria-checked={value === CUSTOM_SKIN_ID}
              aria-label={t('settings.customTheme.name')}
              tabIndex={value === CUSTOM_SKIN_ID ? 0 : -1}
              className="apr-thumb"
              data-testid="appearance-skin-custom"
              onClick={() => onPick(CUSTOM_SKIN_ID)}
              onKeyDown={event => onKeyDown(event, ordered.indexOf(CUSTOM_SKIN_ID))}
            >
              <MiniPaint style={customPreviewStyle(custom, mode, customGradient)} gradient={customGradient} />
              <span className="apr-cap">
                {t('settings.customTheme.name')}
                <small>{custom.colors.join(' ')}</small>
              </span>
              <span className="apr-tick" aria-hidden><Check /></span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** A thumbnail's mini window, from a skin's own tokens (`scope`) or from
 *  inline properties (the custom theme). */
function MiniPaint({ scope, style, gradient }: { scope?: SkinId; style?: CSSProperties; gradient: boolean }) {
  return (
    <span className="apr-mini">
      <span className="apr-mini-paint" data-skin-scope={scope} data-window-gradient={gradient ? 'on' : 'off'} style={style} aria-hidden>
        <span className="apr-mini-side">
          <i className="apr-bar-fg" />
          <i className="apr-bar-active" />
          <i className="apr-bar-muted" />
          <i className="apr-bar-badge" />
        </span>
        <span className="apr-mini-island">
          <i className="apr-bar-text" />
          <i className="apr-bar-text3" />
          <i className="apr-bar-text2" />
          <span className="apr-mini-pill" />
        </span>
      </span>
    </span>
  );
}

/** The one Window gradient switch on the page: the app-wide setting for a
 *  built-in skin, the custom theme's own gradient while that theme is on
 *  screen (the editor has no switch of its own). Forced off by Reduce
 *  Transparency or Increase Contrast; the switch then stays focusable to
 *  reach its reason. */
function WindowGradientRow({ gradient, skinName, custom, onChange }: {
  gradient: WindowGradientState;
  skinName: string;
  /** The custom theme is on screen. */
  custom: boolean;
  onChange: (next: boolean) => void;
}) {
  const t = useT();
  const labelId = useId();
  const helpId = useId();
  const help = gradient.forced
    ? <span className="apr-why"><Lock aria-hidden />{t('settings.windowGradient.forced')}</span>
    : custom
      ? t(gradient.wanted ? 'settings.customTheme.windowGradient.help' : 'settings.windowGradient.off')
      : t(gradient.wanted ? 'settings.windowGradient.on' : gradient.defaultOn ? 'settings.windowGradient.offDefaultOn' : 'settings.windowGradient.off').replace('{skin}', skinName);
  return (
    <Row
      id="settings-control-appearance.windowGradient"
      className={gradient.forced ? 'apr-row-disabled' : undefined}
      label={t('settings.windowGradient')}
      help={help}
      labelId={labelId}
      helpId={helpId}
      control={(
        <Switch
          checked={gradient.on}
          aria-labelledby={labelId}
          aria-describedby={helpId}
          aria-disabled={gradient.forced || undefined}
          className={gradient.forced ? 'apr-switch-locked' : undefined}
          data-testid="appearance-window-gradient"
          onCheckedChange={next => { if (!gradient.forced) onChange(next); }}
        />
      )}
    />
  );
}

/**
 * The Translucent sidebar switch and the Sidebar opacity slider for the
 * skin on screen (settings-ux.md §4.3, §4.4). Gradient skins lock both
 * off and never write either key; the disabled switch stays focusable so
 * its reason is reachable. The slider paints live while dragging and
 * saves on release.
 */
function TranslucencyRows({ skin, skinName, frame, gradientOn, custom, storedOpacity, reduced, patch }: {
  skin: SkinCatalogEntry;
  skinName: string;
  frame: FrameState;
  /** The window gradient paints an opaque backdrop: no translucency. */
  gradientOn: boolean;
  /** The custom theme is on screen (its frame is always opaque). */
  custom: boolean;
  storedOpacity: number | undefined;
  reduced: boolean;
  patch: SettingsPageProps['patch'];
}) {
  const t = useT();
  const switchLabelId = useId();
  const switchHelpId = useId();
  const sliderLabelId = useId();
  const sliderHelpId = useId();
  const [draft, setDraft] = useState<number | null>(null);
  // A different skin (or a saved value) resets the slider to what is stored.
  useEffect(() => { setDraft(null); }, [skin.id, frame.opacity]);

  const unavailable = frame.locked || reduced || gradientOn;
  const switchHelp = gradientOn ? (
    <span className="apr-why"><Lock aria-hidden />{t('settings.appearance.sidebarTranslucency.gradient')}</span>
  ) : custom ? (
    <span className="apr-why"><Lock aria-hidden />{t('settings.appearance.sidebarTranslucency.custom')}</span>
  ) : frame.locked ? (
    <span className="apr-why"><Lock aria-hidden />{t('settings.appearance.sidebarTranslucency.locked').replace('{skin}', skinName)}</span>
  ) : reduced ? (
    <span className="apr-why"><Lock aria-hidden />{t('settings.appearance.sidebarTranslucency.reduced')}</span>
  ) : frame.on ? t('settings.appearance.sidebarTranslucency.on')
    : t(frame.defaultOn ? 'settings.appearance.sidebarTranslucency.offTranslucent' : 'settings.appearance.sidebarTranslucency.offOpaque').replace('{skin}', skinName);

  const value = draft ?? frame.opacity;
  const sliderHelp = gradientOn ? t('settings.appearance.sidebarOpacity.gradient')
    : custom ? t('settings.appearance.sidebarOpacity.custom')
    : frame.locked ? t('settings.appearance.sidebarOpacity.locked')
    : frame.clamped && storedOpacity !== undefined && storedOpacity < frame.min
      ? t('settings.appearance.sidebarOpacity.raised').replace('{value}', String(frame.opacity)).replace('{skin}', skinName).replace('{stored}', String(storedOpacity))
      : t('settings.appearance.sidebarOpacity.range').replace('{skin}', skinName).replace('{min}', String(frame.min)).replace('{max}', String(frame.max));

  const commit = () => {
    if (draft === null || unavailable) return;
    if (draft !== storedOpacity) patch({ sidebar_translucency: 'on', frame_opacity: draft });
  };

  return (
    <>
      <Row
        id="settings-control-appearance.frameOpacity"
        className={unavailable ? 'apr-row-disabled' : undefined}
        label={t('settings.appearance.sidebarTranslucency')}
        help={switchHelp}
        labelId={switchLabelId}
        helpId={switchHelpId}
        control={(
          <Switch
            checked={unavailable ? false : frame.on}
            aria-labelledby={switchLabelId}
            aria-describedby={switchHelpId}
            aria-disabled={unavailable || undefined}
            className={unavailable ? 'apr-switch-locked' : undefined}
            data-testid="appearance-translucency"
            onCheckedChange={next => {
              if (unavailable) return;
              patch({ sidebar_translucency: next ? 'on' : 'off' });
            }}
          />
        )}
      />
      <Row
        id="settings-control-appearance.sidebarOpacity"
        className={unavailable || !frame.on ? 'apr-row-disabled' : undefined}
        label={t('settings.appearance.sidebarOpacity')}
        help={sliderHelp}
        labelId={sliderLabelId}
        helpId={sliderHelpId}
        control={(
          <span className="apr-slider">
            <input
              type="range"
              min={frame.locked ? 40 : frame.min}
              max={frame.locked ? 100 : frame.max}
              step={frame.step}
              value={frame.locked ? 100 : value}
              disabled={unavailable || !frame.on}
              aria-labelledby={sliderLabelId}
              aria-describedby={sliderHelpId}
              aria-valuetext={`${frame.locked ? 100 : value}%`}
              data-testid="appearance-opacity"
              onChange={event => {
                const next = Number(event.target.value);
                setDraft(next);
                // Live while dragging; saved on release.
                if (frame.glass) document.body.style.setProperty('--frame-opacity', String(next));
              }}
              onPointerUp={commit}
              onKeyUp={commit}
              onBlur={commit}
            />
            <output>{`${frame.locked ? 100 : value}%`}</output>
          </span>
        )}
      />
    </>
  );
}
