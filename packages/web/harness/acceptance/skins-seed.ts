// The appearance settings in the harness.
//
// Parameters (after `?host=…&theme=warm|dark`):
//   `&lightskin=<id>` / `&darkskin=<id>`  the stored skins, as an older client
//                                         wrote them: a skin's theme is in use
//                                         for both modes;
//   `&saved=<n>`                          that many of the user's own themes;
//   `&savedtheme=<n>`                     the n-th of them (from 1) in use;
//   `&note=<light>,<dark>`                the one-time note about a theme that
//                                         changed by itself, with the skins
//                                         there were before;
//   `&mode=light|dark|system`             the stored mode (default: the
//                                         `theme` parameter's mode);
//   `&trans=on|off`, `&op=<20..100>`      the stored sidebar translucency
//                                         and frame opacity;
//   `&glass=mac`                          plays the macOS desktop app's frame
//                                         (vibrancy), so Settings › Appearance
//                                         shows the translucency controls, over
//                                         a fixed wallpaper; `&reduce=1` adds
//                                         macOS Reduce Transparency.
// Theme engine (v0.8.4):
//   `&wg=on|off`                          the stored app-wide window gradient;
//   `&custom=<hex>,<hex>,<hex>,<hex>`     a stored custom theme (slot order),
//     `&customwg=off`, `&darker=on`        with its window gradient off /
//                                         darker sidebar on;
//   `&lightskin=custom` / `&darkskin=custom`  the custom theme as the skin;
//   `&seeds=<n>,<n>,…`                    the seeds Surprise me rolls with, in
//                                         order (reproducible shots).
// Slack themes (v0.8.5): `&slack=…` was taken by the Slack Bridge seeds, so
//   `&slacktheme=<theme id>`              a Slack theme for both modes, e.g.
//                                         `aubergine`, or a Surprise me result
//                                         `surprise-<nav>-<step>-<accent>-<presence>-<badge>`.
// Rail scrims (v0.8.4):
//   `&scrim=none|light|dark`              the stored pick, in both modes, for the
//                                         custom theme and the Surprise me result;
//   `&solid=1`                            plays macOS Reduce Transparency.
// Any of the skin parameters makes the fixture config a 0.8.2 one (the
// Host's `appearance_mode`, `skin_light`, `skin_dark`); without them the
// fixture keeps its 0.8.1 keys, which the web migrates on read.
// PATCH /api/settings merges into the served config (a null clears a key),
// so picks persist for the rest of the scene.
import { DEFAULT_DARK_SKIN, DEFAULT_LIGHT_SKIN, isDarkSkinId, isLightSkinId, type SystemConfig } from '@gian/shared';
import { configureFrameEnvironment } from '../../src/theme.js';
import { savedEntry, savedThemeId, type SavedTheme } from '../../src/theme-engine/app-theme.js';
import type { SlotColors } from '../../src/theme-engine/custom.js';
import { readSlackTheme } from '../../src/theme-engine/slack-themes.js';
import { configureSurpriseSeeds } from '../../src/theme-engine/surprise.js';

const KEYS = ['lightskin', 'darkskin', 'mode', 'trans', 'op', 'wg', 'custom', 'slacktheme', 'saved', 'note'] as const;

const four = (...colors: string[]) => ({ colors: colors as unknown as SlotColors, windowGradient: true, darkerSidebar: false });
/** The user's own themes, newest first (fictional). */
const SAVED: readonly SavedTheme[] = [
  { id: 'seed1', name: 'Harbor at Dusk', theme: four('#1F3A5F', '#E8833A', '#3FA796', '#D64545'), scrims: {}, createdAt: 6 },
  { id: 'seed2', name: 'Ocean and Tangerine', theme: readSlackTheme('slack-surprise-ocean-70-tangerine-jade-tomato')!, scrims: {}, createdAt: 5 },
  { id: 'seed3', name: 'Paper and Ink', theme: four('#ECE7DD', '#33415C', '#5B8C5A', '#C8553D'), scrims: {}, createdAt: 4 },
  { id: 'seed4', name: 'Aubergine and Honey', theme: readSlackTheme('slack-surprise-aubergine-80-honeycomb-grass-flamingo')!, scrims: { light: 'light' }, createdAt: 3 },
  { id: 'seed5', name: 'A Longer Name for a Theme with Quite a Few Words', theme: four('#5B2A86', '#F2A65A', '#7785AC', '#E4572E'), scrims: {}, createdAt: 2 },
];

/** Mutates the fixture config for the skin parameters. Returns whether any applied. */
export function seedSkins(params: URLSearchParams, config: SystemConfig): boolean {
  if (params.get('glass') === 'mac') {
    configureFrameEnvironment({ vibrancy: true, reducedTransparency: params.get('reduce') === '1' });
    // A fixed wallpaper behind the translucent frame (the native material
    // in the app): a soft photo-like wash, light or dark with the theme.
    const dark = params.get('theme') === 'dark';
    document.documentElement.style.background = dark
      ? 'linear-gradient(135deg, #1d2b3a 0%, #3b2f4a 45%, #4c3b2a 100%)'
      : 'linear-gradient(135deg, #b9d3e8 0%, #e7cfe0 45%, #f1d9b8 100%)';
  }
  if (params.get('solid') === '1') configureFrameEnvironment({ vibrancy: false, reducedTransparency: true });
  const seeds = (params.get('seeds') ?? '').split(',').map(Number).filter(Number.isFinite);
  if (seeds.length > 0) {
    let next = 0;
    configureSurpriseSeeds(() => seeds[next++ % seeds.length]!);
  }
  if (!KEYS.some(key => params.has(key))) return false;
  const theme = params.get('theme');
  const mode = params.get('mode');
  config.appearance_mode = mode === 'light' || mode === 'dark' || mode === 'system' ? mode : theme === 'dark' ? 'dark' : 'light';
  const light = params.get('lightskin');
  const dark = params.get('darkskin');
  config.skin_light = isLightSkinId(light) ? light : DEFAULT_LIGHT_SKIN;
  config.skin_dark = isDarkSkinId(dark) ? dark : DEFAULT_DARK_SKIN;
  const target = config as unknown as Record<string, unknown>;
  const custom = (params.get('custom') ?? '').split(',').map(value => value.trim().toUpperCase());
  if (custom.length === 4 && custom.every(value => /^#[0-9A-F]{6}$/.test(value))) {
    target.custom_theme = { colors: custom, window_gradient: params.get('customwg') !== 'off', darker_sidebar: params.get('darker') === 'on' };
    if (light === 'custom') target.skin_light = 'custom';
    if (dark === 'custom') target.skin_dark = 'custom';
  } else {
    delete target.custom_theme;
  }
  const slack = readSlackTheme(`slack-${params.get('slacktheme') ?? ''}`);
  if (slack) {
    target.skin_light = slack.skinId;
    target.skin_dark = slack.skinId;
  }
  const saved = SAVED.slice(0, Number(params.get('saved')) || 0);
  target.saved_themes = saved.map(theme => ({ id: theme.id, ...savedEntry(theme) }));
  const own = saved[Number(params.get('savedtheme')) - 1];
  if (own) target.app_theme = savedThemeId(own);
  else delete target.app_theme;
  const [before, after] = (params.get('note') ?? '').split(',');
  if (before && after) target.theme_note = { light: before, dark: after };
  const scrim = params.get('scrim');
  if (scrim) target.rail_scrims = Object.fromEntries(['custom', ...(slack && !slack.preset ? [slack.skinId] : [])].map(id => [id, { light: scrim, dark: scrim }]));
  else delete target.rail_scrims;
  const wg = params.get('wg');
  if (wg === 'on' || wg === 'off') target.window_gradient = wg === 'on';
  else delete target.window_gradient;
  const trans = params.get('trans');
  if (trans === 'on' || trans === 'off') config.sidebar_translucency = trans;
  else delete config.sidebar_translucency;
  const op = Number(params.get('op'));
  if (params.has('op') && Number.isFinite(op)) config.frame_opacity = op;
  else delete config.frame_opacity;
  return true;
}
