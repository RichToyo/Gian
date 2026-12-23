import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, Lock, Monitor, Moon, Palette, Sparkles, Sun, X } from 'lucide-react';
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
  useSystemDark,
  type AppearanceConfig,
  type FrameState,
  type SkinMode,
} from '../../theme.js';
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

interface StoredNote {
  mode: SkinMode;
  skin: SkinId;
  previous: SkinId;
}

function AppearanceBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const systemDark = useSystemDark();
  const settings = readAppearance(config);
  const shownMode = resolveMode(settings.appearance_mode, systemDark);
  const shownSkin = getSkinEntry(shownMode === 'dark' ? settings.skin_dark : settings.skin_light);
  const environment = currentFrameEnvironment();
  const frame = frameState(shownSkin, settings, environment);
  const [note, setNote] = useState<StoredNote | null>(null);
  const [pointerOpen, setPointerOpen] = useState(() => !readPointerDismissed() && violetPointerApplies(config));
  const zoomPercent = useZoomPercent();
  const skinName = (skin: SkinCatalogEntry) => t(`skins.${skin.id}.name`);

  // A stored-for-later note goes once its mode is the one showing.
  useEffect(() => {
    if (note && note.mode === shownMode) setNote(null);
  }, [note, shownMode]);

  const dismissPointer = () => {
    writePointerDismissed();
    setPointerOpen(false);
  };

  const pick = (mode: SkinMode, skin: SkinId) => {
    const previous = mode === 'dark' ? settings.skin_dark : settings.skin_light;
    if (skin === previous) return;
    patch(mode === 'dark' ? { skin_dark: skin } : { skin_light: skin });
    if (pointerOpen && (skin === 'wisteria' || skin === 'lantern')) dismissPointer();
    if (mode === shownMode) {
      if (note?.mode === mode) setNote(null);
      return;
    }
    // Q18: the other mode's skin is stored for later; the window stays.
    setNote({ mode, skin, previous: note?.mode === mode ? note.previous : previous });
    toast({ kind: 'success', message: t(`settings.appearance.storedToast.${mode}`).replace('{skin}', skinName(getSkinEntry(skin))) });
  };

  const undo = (stored: StoredNote) => {
    patch(stored.mode === 'dark' ? { skin_dark: stored.previous } : { skin_light: stored.previous });
    setNote(null);
  };

  const modeName = (mode: SkinMode) => t(mode === 'dark' ? 'settings.theme.dark' : 'settings.theme.light');
  const storedNote = (mode: SkinMode) => (note?.mode === mode ? (
    <>
      <span>{t(settings.appearance_mode === 'system' ? 'settings.appearance.storedNote.system' : 'settings.appearance.storedNote.app').replace('{mode}', modeName(mode))}</span>
      <button type="button" className="apr-link" data-testid={`appearance-preview-${mode}`} onClick={() => previewSkin(document.body, note.skin)}>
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
              value={mode === 'dark' ? settings.skin_dark : settings.skin_light}
              onPick={skin => pick(mode, skin)}
            />
            <div className="apr-note" role="status" aria-live="polite" data-testid={`appearance-note-${mode}`}>
              {storedNote(mode)}
            </div>
          </Card>
        </Section>
      ))}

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
              skinName={skinName(shownSkin)}
              frame={frame}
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
function SkinGrid({ mode, value, onPick }: { mode: SkinMode; value: SkinId; onPick: (skin: SkinId) => void }) {
  const t = useT();
  const groupId = useId();
  const refs = useRef(new Map<SkinId, HTMLButtonElement>());
  const skins = SKIN_CATALOG.filter(skin => skin.mode === mode);
  const ordered = [...skins.filter(skin => skin.kind === 'solid'), ...skins.filter(skin => skin.kind === 'gradient')];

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
    refs.current.get(next.id)?.focus();
    onPick(next.id);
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
            {ordered.filter(skin => skin.kind === kind).map(skin => {
              const index = ordered.indexOf(skin);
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
                    <span className="apr-mini-paint" data-skin-scope={skin.id} aria-hidden>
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
    </div>
  );
}

/**
 * The Translucent sidebar switch and the Sidebar opacity slider for the
 * skin on screen (settings-ux.md §4.3, §4.4). Gradient skins lock both
 * off and never write either key; the disabled switch stays focusable so
 * its reason is reachable. The slider paints live while dragging and
 * saves on release.
 */
function TranslucencyRows({ skin, skinName, frame, storedOpacity, reduced, patch }: {
  skin: SkinCatalogEntry;
  skinName: string;
  frame: FrameState;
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

  const unavailable = frame.locked || reduced;
  const switchHelp = frame.locked ? (
    <span className="apr-why"><Lock aria-hidden />{t('settings.appearance.sidebarTranslucency.locked').replace('{skin}', skinName)}</span>
  ) : reduced ? (
    <span className="apr-why"><Lock aria-hidden />{t('settings.appearance.sidebarTranslucency.reduced')}</span>
  ) : frame.on ? t('settings.appearance.sidebarTranslucency.on')
    : t(frame.defaultOn ? 'settings.appearance.sidebarTranslucency.offTranslucent' : 'settings.appearance.sidebarTranslucency.offOpaque').replace('{skin}', skinName);

  const value = draft ?? frame.opacity;
  const sliderHelp = frame.locked ? t('settings.appearance.sidebarOpacity.locked')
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
