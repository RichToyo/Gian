import { useEffect, useId, useState } from 'react';
import { Lock, Monitor, Moon, Palette, Sun, X } from 'lucide-react';
import type { AppearanceMode, SkinCatalogEntry, SystemConfig } from '@gian/shared';
import {
  MAX_ZOOM_PERCENT,
  MIN_ZOOM_PERCENT,
  ZOOM_STEP_PERCENT,
  setZoomPercent,
  useZoomPercent,
} from '../../display-prefs.js';
import { useT } from '../../i18n/index.js';
import {
  currentFrameEnvironment,
  frameState,
  readAppearance,
  resolveMode,
  skinOf,
  useSystemDark,
  windowGradientState,
  type AppearanceConfig,
  type FrameState,
} from '../../theme.js';
import { ThemeSection } from './ThemeSection.js';
import { Card, Row, Section, Segmented, Switch } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { SelectRow, SettingsPageBody } from './page-kit.js';

/** Zoom steps: the lattice Cmd+/- also snaps to. */
const ZOOM_OPTIONS: readonly number[] = (() => {
  const options: number[] = [];
  for (let p = MIN_ZOOM_PERCENT; p <= MAX_ZOOM_PERCENT; p += ZOOM_STEP_PERCENT) options.push(p);
  return options;
})();

/** "Use the theme's default" clears both app-wide keys; the Host deletes a key
 *  sent as null (settings-ux.md §4.2). SystemConfig types them without
 *  null, hence the cast. */
const CLEAR_FRAME_SETTINGS = { sidebar_translucency: null, frame_opacity: null } as unknown as Partial<SystemConfig>;

const VIOLET_POINTER_KEY = 'gian.appearance.violetPointer.v1';

/**
 * Whether the one-time pointer to the violet theme applies (Q19 / Q20,
 * settings-ux.md §6.3). Plum, the 0.8.1 default accent, migrates to Default
 * or, from the cool light theme, to Porcelain. A Host with the 0.8.2 settings
 * migrates on load and does not report the old accent; a Host without them
 * still sends `accent`, and only plum gets the pointer.
 */
export function violetPointerApplies(config: AppearanceConfig | null | undefined): boolean {
  const { window, id } = readAppearance(config).theme;
  if (window || (id !== 'default' && id !== 'porcelain')) return false;
  return config?.app_theme != null || config?.skin_light != null || config?.accent == null || config.accent === 'plum';
}

function readPointerDismissed(): boolean {
  try { return localStorage.getItem(VIOLET_POINTER_KEY) === 'dismissed'; } catch { return false; }
}

function writePointerDismissed(): void {
  try { localStorage.setItem(VIOLET_POINTER_KEY, 'dismissed'); } catch { /* localStorage may be unavailable */ }
}

/**
 * Settings › Appearance: the mode (Light, Dark, System), one theme for both
 * modes from one list (ThemeSection), and the app-wide sidebar translucency
 * with zoom. Every change is saved at once through `settings.save` and shows
 * live. Mode and theme never change each other.
 */
export function AppearancePage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-appearance" sections={['appearance']} config={config}>
      {loaded => <AppearanceBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

function AppearanceBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const systemDark = useSystemDark();
  const settings = readAppearance(config, systemDark);
  const mode = resolveMode(settings.appearance_mode, systemDark);
  const { window } = settings.theme;
  const environment = currentFrameEnvironment();
  const skin = skinOf(settings.theme, mode);
  const frame = frameState(skin, settings, environment);
  const [pointerOpen, setPointerOpen] = useState(() => !readPointerDismissed() && violetPointerApplies(config));
  const zoomPercent = useZoomPercent();

  const dismissPointer = () => {
    writePointerDismissed();
    setPointerOpen(false);
  };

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
                onValueChange={next => patch({ appearance_mode: next })}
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

      <ThemeSection
        settings={settings}
        mode={mode}
        environment={environment}
        patch={patch}
        onPicked={id => { if (pointerOpen && id === 'wisteria') dismissPointer(); }}
      />

      <Section
        title={environment.vibrancy ? t('settings.appearance.sidebarSection') : undefined}
        aside={environment.vibrancy && !window && frame.overridden ? (
          <button type="button" className="apr-link" data-testid="appearance-use-theme-default" onClick={() => patch(CLEAR_FRAME_SETTINGS)}>
            {t('settings.appearance.useThemeDefault')}
          </button>
        ) : undefined}
      >
        <Card>
          {environment.vibrancy && (
            <TranslucencyRows
              skin={skin}
              skinName={t(`skins.${skin.id}.name`)}
              frame={frame}
              own={window ? 'window' : windowGradientState(window, settings, environment).on ? 'gradient' : null}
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
 * The Translucent sidebar switch and the Sidebar opacity slider for the
 * plain theme on screen (settings-ux.md §4.3, §4.4). A Slack theme, four
 * colours and the window gradient paint a sidebar of their own: both are
 * locked then, nothing is written, and the disabled switch stays focusable
 * so its reason is reachable. The slider paints live while dragging and
 * saves on release.
 */
function TranslucencyRows({ skin, skinName, frame, own, storedOpacity, reduced, patch }: {
  skin: SkinCatalogEntry;
  skinName: string;
  frame: FrameState;
  /** What paints an opaque sidebar of its own, if anything does. */
  own: 'window' | 'gradient' | null;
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

  const unavailable = own !== null || reduced;
  const switchHelp = unavailable
    ? <span className="apr-why"><Lock aria-hidden />{t(`settings.appearance.sidebarTranslucency.${own ?? 'reduced'}`)}</span>
    : frame.on ? t('settings.appearance.sidebarTranslucency.on')
      : t(frame.defaultOn ? 'settings.appearance.sidebarTranslucency.offTranslucent' : 'settings.appearance.sidebarTranslucency.offOpaque').replace('{skin}', skinName);

  const value = own === 'window' ? 100 : draft ?? frame.opacity;
  const sliderHelp = own ? t(`settings.appearance.sidebarOpacity.${own}`)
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
              min={frame.min}
              max={own === 'window' ? 100 : frame.max}
              step={frame.step}
              value={value}
              disabled={unavailable || !frame.on}
              aria-labelledby={sliderLabelId}
              aria-describedby={sliderHelpId}
              aria-valuetext={`${value}%`}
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
            <output>{`${value}%`}</output>
          </span>
        )}
      />
    </>
  );
}
