/**
 * The theme's colours for what draws itself and can't take a CSS variable: the
 * code editor and the terminal (v0.8.5). Both read them here from a place on
 * the page, and again when the theme changes.
 */
import { oklchToSrgb, parseHex, toHex, type Paint } from './color.js';
import { correctLightness } from './gate.js';

/** A colour as the browser computes it: `oklch()` for a skin's, else `rgb()`. */
export function parseComputed(value: string): Paint | null {
  const [, kind, inner] = /^(oklch|rgba?)\(([^)]*)\)$/.exec(value.trim()) ?? [];
  if (!kind) return parseHex(value);
  const [a = 0, b = 0, c = 0, alpha = 1] = inner!.split(/[\s,/]+/).filter(Boolean).map(part => (part === 'none' ? 0 : parseFloat(part) / (part.endsWith('%') ? 100 : 1)));
  if ([a, b, c, alpha].some(Number.isNaN)) return null;
  return { rgb: kind === 'oklch' ? oklchToSrgb({ l: a, c: b, h: c }) : [a / 255, b / 255, c / 255], alpha };
}

export interface Ink {
  dark: boolean;
  ground: Paint; raised: Paint; sunken: Paint;
  text: Paint; quiet: Paint; accent: Paint; line: Paint; focus: Paint;
}

const INK = {
  ground: '--surface', raised: '--surface-raised', sunken: '--surface-2',
  text: '--text', quiet: '--text-2', accent: '--accent', line: '--border', focus: '--focus-ring',
} as const;
const PLAIN: Paint = { rgb: [.5, .5, .5], alpha: 1 };

/** What the variables are at this place of the page. */
export function readInk(host: HTMLElement): Ink {
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;';
  host.appendChild(probe);
  const entries = Object.entries(INK).map(([name, variable]) => {
    probe.style.color = `var(${variable})`;
    return [name, parseComputed(getComputedStyle(probe).color) ?? PLAIN];
  });
  probe.remove();
  return { ...Object.fromEntries(entries), dark: document.body.dataset.theme === 'dark' } as Ink;
}

/** Runs when the theme, its mode or a custom theme's colours change. */
export function onInkChange(run: () => void): () => void {
  const observer = new MutationObserver(run);
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-theme', 'data-accent', 'data-skin', 'style'] });
  return () => observer.disconnect();
}

export const hex = ({ rgb, alpha }: Paint, share = 1): string => toHex(rgb, alpha * share);
/** The colour, as far darker or lighter as it takes to be read on these grounds. */
export const readable = (color: Paint, on: readonly Paint[], least = 4.5): Paint => correctLightness(color, [{ bgs: on.map(({ rgb }) => rgb), min: least }]).paint;
