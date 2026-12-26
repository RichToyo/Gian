import { useId, useMemo } from 'react';
import { Lock } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import type { SkinMode, WindowGradientState } from '../../theme.js';
import { customScrimChoices, deriveCustomTheme } from '../../theme-engine/custom.js';
import { RAIL_SCRIMS, type ModeScrims, type RailScrim } from '../../theme-engine/rail-scrim.js';
import { slackRail, slackScrimChoices } from '../../theme-engine/slack-themes.js';
import { isSlackTheme, type WindowTheme } from '../../theme-engine/window-theme.js';
import { Row, Segmented, Switch } from '../../ui/index.js';

/**
 * How the theme on screen fills the window: the one Window gradient switch
 * and, for a Surprise me theme or four colours, the rail scrim. The switch is
 * the app-wide setting, or the own one of four colours; Reduce Transparency
 * and Increase Contrast force it off, and it stays focusable for the reason.
 */
export function ThemeControls({ theme, name, mode, scrims, gradient, onGradient, onDefaultGradient, onScrim }: {
  theme: WindowTheme | null;
  /** What the help calls it. */
  name: string;
  mode: SkinMode;
  scrims: ModeScrims;
  gradient: WindowGradientState;
  onGradient: (next: boolean) => void;
  onDefaultGradient: () => void;
  onScrim: (next: RailScrim) => void;
}) {
  const t = useT();
  const labelId = useId();
  const helpId = useId();
  const { wanted, forced } = gradient;
  const help = forced ? <span className="apr-why"><Lock aria-hidden />{t('settings.windowGradient.forced')}</span>
    : wanted ? t(!theme ? 'settings.windowGradient.on' : isSlackTheme(theme) ? 'settings.windowGradient.onSlack' : 'settings.windowGradient.onCustom').replace('{theme}', name)
      : t('settings.windowGradient.off');
  return (
    <div className="apr-theme-controls" data-testid="theme-controls">
      <Row
        id="settings-control-appearance.windowGradient"
        className={forced ? 'apr-row-disabled' : undefined}
        label={t('settings.windowGradient')}
        help={help}
        labelId={labelId}
        helpId={helpId}
        control={(
          <Switch
            checked={gradient.on}
            aria-labelledby={labelId}
            aria-describedby={helpId}
            aria-disabled={forced || undefined}
            className={forced ? 'apr-switch-locked' : undefined}
            data-testid="appearance-window-gradient"
            onCheckedChange={next => { if (!forced) onGradient(next); }}
          />
        )}
      >
        {gradient.overridden && (
          <button type="button" className="apr-link" data-testid="appearance-gradient-default" onClick={onDefaultGradient}>
            {t('settings.appearance.useThemeDefault')}
          </button>
        )}
      </Row>
      {theme && !(isSlackTheme(theme) && theme.preset) && (
        <RailScrimRow theme={theme} mode={mode} pick={scrims[mode] ?? null} gradientOn={wanted} forced={forced} onChange={onScrim} />
      )}
    </div>
  );
}

function RailScrimRow({ theme, mode, pick, gradientOn, forced, onChange }: {
  theme: WindowTheme;
  mode: SkinMode;
  pick: RailScrim | null;
  gradientOn: boolean;
  forced: boolean;
  onChange: (next: RailScrim) => void;
}) {
  const t = useT();
  const helpId = useId();
  const { value, choices } = useMemo((): { value: RailScrim; choices: readonly RailScrim[] } => {
    if (!isSlackTheme(theme)) return { value: deriveCustomTheme(theme, mode, true, pick).scrim ?? 'none', choices: customScrimChoices(theme, mode, gradientOn) };
    const { scrim } = slackRail(theme, mode, { gradientOn, scrim: pick });
    return { value: scrim === 'measured' ? 'none' : scrim, choices: slackScrimChoices(theme, mode, gradientOn) };
  }, [JSON.stringify(theme), mode, pick, gradientOn]);
  const name = (scrim: RailScrim) => t(`settings.railScrim.${scrim}`);
  /** They would make this theme's sidebar text too faint. */
  const missing = RAIL_SCRIMS.filter(scrim => !choices.includes(scrim));
  return (
    <Row
      id="settings-control-appearance.railScrim"
      className={forced ? 'apr-row-disabled' : undefined}
      label={t('settings.railScrim')}
      helpId={helpId}
      help={forced ? <span className="apr-why"><Lock aria-hidden />{t('settings.railScrim.forced')}</span> : (
        <>
          {t('settings.railScrim.help').replace('{mode}', t(`settings.theme.${mode}`).toLowerCase())}
          {missing.length > 0 && ` ${t('settings.railScrim.unavailable').replace('{scrims}', missing.map(name).join(', '))}`}
        </>
      )}
      control={(
        <Segmented<RailScrim>
          label={t('settings.railScrim')}
          describedBy={helpId}
          locked={forced}
          value={value}
          onValueChange={onChange}
          testIdPrefix="rail-scrim"
          options={RAIL_SCRIMS.map(scrim => ({ value: scrim, label: name(scrim), disabled: !forced && missing.includes(scrim) }))}
        />
      )}
    />
  );
}
