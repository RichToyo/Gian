import { getSkinEntry, type MenubarAppearance, type MenubarTheme } from '@gian/shared';
import { readCustomTheme } from '../theme-engine/custom.js';
import { readSlackTheme } from '../theme-engine/slack-themes.js';
import { paintVars, SOLID_WINDOW_QUERIES, wantsWindowGradient, windowThemePaint, type WindowTheme } from '../theme-engine/window-theme.js';

/** The Slack theme or custom theme the Desktop names, read as the app reads
 * its settings; null (an unknown id) leaves the catalog skin. */
function panelTheme(theme: MenubarTheme | undefined): WindowTheme | null {
  if (!theme) return null;
  return theme.id === 'custom' ? readCustomTheme(theme.custom) : readSlackTheme(theme.id);
}

/**
 * Mirrors the appearance onto body, as the app window does (theme.ts). A
 * catalog skin selects its token map; a Slack theme or the custom theme sets
 * its tokens inline from the same engine as the app window, solid while the
 * system asks for less transparency or more contrast.
 */
export function paintPanel(body: HTMLElement, appearance: MenubarAppearance): void {
  const skin = getSkinEntry(appearance.skin);
  const theme = panelTheme(appearance.theme);
  // The skin's own mode, so the legacy warm palette never mixes into its tokens.
  body.dataset.theme = skin.mode;
  body.dataset.glass = appearance.glass ? 'on' : 'off';
  body.style.setProperty('--frame-opacity', String(appearance.opacity));
  if (!theme) {
    body.dataset.skin = skin.id;
    body.dataset.sidebarTranslucency = 'adjustable';
    delete body.dataset.windowGradient;
    delete body.dataset.railScrim;
    delete body.dataset.sidebarInk;
    body.style.colorScheme = '';
    paintVars(body, []);
    return;
  }
  const { id, windowGradient, railScrim } = appearance.theme!;
  const forcedSolid = SOLID_WINDOW_QUERIES.some(query => window.matchMedia(query).matches);
  const gradientOn = wantsWindowGradient(theme, windowGradient) && !forcedSolid;
  const { vars, scrim, ink } = windowThemePaint(theme, skin.mode, { gradientOn, forcedSolid, pick: railScrim });
  body.dataset.skin = id;
  body.dataset.sidebarTranslucency = 'locked';
  body.dataset.windowGradient = gradientOn ? 'on' : 'off';
  if (scrim) body.dataset.railScrim = scrim;
  else delete body.dataset.railScrim;
  if (ink.length > 0) body.dataset.sidebarInk = ink.join(' ');
  else delete body.dataset.sidebarInk;
  body.style.colorScheme = skin.mode;
  paintVars(body, vars);
}

/** Paints the panel, and again when the system's transparency or contrast
 * setting changes while it is open. Returns a function that stops it. */
export function followAppearance(body: HTMLElement, appearance: MenubarAppearance): () => void {
  const repaint = () => paintPanel(body, appearance);
  repaint();
  if (!appearance.theme) return () => {};
  const queries = SOLID_WINDOW_QUERIES.map(query => window.matchMedia(query));
  for (const query of queries) query.addEventListener('change', repaint);
  return () => { for (const query of queries) query.removeEventListener('change', repaint); };
}
