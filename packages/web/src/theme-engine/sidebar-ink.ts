/**
 * Where the sidebar's colours do not go together with what is drawn on them
 * (v0.8.4, styles/skins/sidebar-ink.css).
 *
 * In the sidebar `--text` is the sidebar's own text colour, but `--surface`
 * is still the content panes'. With light text on the sidebar in light mode
 * that gave white on white (the Deny button, the selected chat). theme.ts
 * writes the cases a theme has to body as
 * data-sidebar-ink, and only those are painted apart. The status colours have
 * their own way (status-ink.ts).
 *
 *   rows      the sidebar's text is light in light mode, or dark in dark mode
 *   hover     its quiet text does not read on the row under the pointer
 */
import type { SkinId } from '@gian/shared';
import { lightnessOf } from './backdrop.js';
import { composite, contrast, paint, type Rgb } from './color.js';

export type SidebarInk = 'rows' | 'hover';

export interface SidebarInkColors {
  /** `sidebar.fg` and `.muted`. */
  fg: string;
  muted: string;
  /** `sidebar.hover`. Not given for a Slack theme: a name there stays as quiet
   *  under the pointer as it is in Slack. */
  hover?: string;
  /** What is under the hovered row, should it be translucent. */
  under: readonly Rgb[];
}

/** Text this light is light text (the same line as the bands, skin-backdrops.ts). */
const isLight = (color: string) => lightnessOf(color) > 0.6;

export function sidebarInk(colors: SidebarInkColors, mode: 'light' | 'dark'): SidebarInk[] {
  const reads = (color: string, fill: string) => colors.under.map(rgb => composite(paint(fill), rgb)).every(rgb => contrast(composite(paint(color), rgb), rgb) >= 4.5);
  const ink: SidebarInk[] = [];
  if (isLight(colors.fg) !== (mode === 'dark')) ink.push('rows');
  if (colors.hover && !reads(colors.muted, colors.hover)) ink.push('hover');
  return ink;
}

/** The built-in skins have their colours in skins.css, so theme.ts reads
 *  their cases here, with the window gradient off and on.
 *  test/sidebar-ink.test.ts keeps this list equal to what `sidebarInk` says
 *  about skins.json, for every skin. */
export const SKIN_SIDEBAR_INK: Partial<Record<SkinId, Readonly<Record<'solid' | 'gradient', readonly SidebarInk[]>>>> = {
  harbor: { solid: ['rows'], gradient: ['rows'] },
  spruce: { solid: ['rows'], gradient: ['rows'] },
  terracotta: { solid: ['rows'], gradient: ['rows'] },
};
