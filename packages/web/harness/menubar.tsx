/**
 * Menubar harness (0.8.3 WS-3): the real panel entry (src/menubar/main.tsx)
 * on a seeded fake window.gianMenubar, so no Host is involved.
 *
 *   ?menubar=<seed>   normal | mixed | quota-states | refresh | v1 | empty |
 *                     live | near-limit (acceptance/menubar-seed.ts)
 *   &theme=warm|dark  the appearance the bridge reports
 *   &skin=<id>        (WS-3b) report this catalog skin instead of the
 *                     theme's default skin; when its mode differs from
 *                     &theme, its partner skin (Harbor <-> Tidewater)
 *   &glass=on         (WS-3b) report a translucent frame at the skin's default
 *                     opacity. The browser has no native window material, so
 *                     the harness paints a flat stand-in for it behind the
 *                     panel (light or dark by the skin's mode). Harness only.
 *   &engine=<id>      (0.8.5) report a Slack theme (slack-...) or the custom
 *                     theme (custom), as the Desktop does, with
 *                     &gradient=on|off  the stored window gradient
 *                     &scrim=<name>     the rail scrim picked for it
 *                     &colors=<4 hex>   the custom theme's colours, no "#"
 *                     &deep=on          its darker sidebar
 *
 *   &state=<name>     (0.8.5) loading | offline | lost | quota-failed |
 *                     partial | started | models: what the Host does, or
 *                     what its numbers lack; missing: no bridge at all
 *
 * window.menubarEmit(change) sends a change to the open panel, as the
 * Desktop does when a setting changes.
 *
 * Shoot it at the real panel width (392 px); the Desktop sizes the window to
 * the panel's preferred height, up to 640 px.
 */
import './clock.js';
import { getSkinEntry, isSkinId, type MenubarTheme } from '@gian/shared';
import { STARTER_CUSTOM_THEME, toCustomThemeSetting } from '../src/theme-engine/custom.js';
import { createSeedBridge, isMenubarSeed, MENUBAR_STATES } from './acceptance/menubar-seed.js';

const params = new URLSearchParams(location.search);
const requested = params.get('menubar');
const seed = isMenubarSeed(requested) ? requested : 'normal';
const requestedTheme = params.get('theme') === 'dark' ? 'dark' : 'warm';
const requestedSkin = params.get('skin');
const named = isSkinId(requestedSkin) ? getSkinEntry(requestedSkin) : null;
const skin = named ? ((named.mode === 'dark') === (requestedTheme === 'dark') ? named.id : named.partner) : undefined;
const theme = skin ? (getSkinEntry(skin).mode === 'dark' ? 'dark' : 'warm') : requestedTheme;
const glass = params.get('glass') === 'on';
const engine = params.get('engine');
const gradient = params.get('gradient');
const colors = params.get('colors')?.split(',').map(color => `#${color}`);
const engineTheme: MenubarTheme | undefined = engine ? {
  id: engine,
  custom: engine === 'custom' ? {
    ...toCustomThemeSetting(STARTER_CUSTOM_THEME),
    ...(colors ? { colors } : {}),
    window_gradient: gradient !== 'off',
    darker_sidebar: params.get('deep') === 'on',
  } : null,
  windowGradient: gradient ? gradient === 'on' : null,
  railScrim: params.get('scrim') as MenubarTheme['railScrim'],
} : undefined;

const state = params.get('state');
const bridge = createSeedBridge(seed, theme, { skin, glass, theme: engineTheme, state: MENUBAR_STATES.find(name => name === state) });
if (state !== 'missing') window.gianMenubar = bridge;
Object.assign(window, { menubarEmit: bridge.emit });
document.body.dataset.theme = theme;
if (glass) {
  // Stand-in for the macOS window material under a translucent panel: a flat
  // neutral fill clipped to the panel's rounded rectangle.
  const style = document.createElement('style');
  style.textContent = `#root { border-radius: 12px; overflow: hidden; background: ${theme === 'dark' ? 'rgb(44 44 48)' : 'rgb(226 226 230)'}; }`;
  document.head.append(style);
}
void import('../src/menubar/main.js');
