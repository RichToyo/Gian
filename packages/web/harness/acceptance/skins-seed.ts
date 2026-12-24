// 0.8.2 acceptance (WS-6a): theme skins in the harness.
//
// Parameters (after `?host=…&theme=warm|dark`):
//   `&lightskin=<id>` / `&darkskin=<id>`  the stored skins (0.8.2 keys);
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
// Any of the skin parameters makes the fixture config a 0.8.2 one (the
// Host's `appearance_mode`, `skin_light`, `skin_dark`); without them the
// fixture keeps its 0.8.1 keys, which the web migrates on read.
// PATCH /api/settings merges into the served config (a null clears a key),
// so picks persist for the rest of the scene.
import { DEFAULT_DARK_SKIN, DEFAULT_LIGHT_SKIN, isDarkSkinId, isLightSkinId, type SystemConfig } from '@gian/shared';
import { configureFrameEnvironment } from '../../src/theme.js';
import { configureSurpriseSeeds } from '../../src/theme-engine/surprise.js';

const KEYS = ['lightskin', 'darkskin', 'mode', 'trans', 'op', 'wg', 'custom'] as const;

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

/** PATCH /api/settings for the fake Host: merges, deleting null keys. */
export function patchHarnessSettings(config: SystemConfig, body: unknown): SystemConfig {
  const patch = (typeof body === 'string' ? JSON.parse(body) : {}) as Record<string, unknown>;
  const target = config as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete target[key];
    else target[key] = value;
  }
  return config;
}
