/**
 * Where the sidebar's colours do not go together with what is drawn on them
 * (v0.8.4, styles/skins/sidebar-ink.css).
 *
 * In the sidebar `--text` is the sidebar's own text colour, but `--surface`
 * and the status colours are still the content panes'. With light text on the
 * sidebar in light mode that gave white on white (the Deny button, the
 * selected chat) and dark green on dark blue. The same happens on the
 * selection, where a count kept the sidebar's text colour. theme.ts writes
 * the cases a theme has to body as data-sidebar-ink, and only those are
 * painted apart:
 *
 *   rows      the sidebar's text is light in light mode, or dark in dark mode
 *   selected  the same for the text on a selected chat
 *   words     the status colours do not read on a selected chat
 *   dots      nor do the status colours as dots on the sidebar
 *   muted     the sidebar's row text does not read on its selection
 *   icons     nor do its icons
 *   accent    nor does an icon in the accent colour (Settings)
 *   count     nor does the text of a count, on the count's fill
 *   chip      a chip's fill leaves the selection's own text too little
 *   chip-dots the fill is fine, but a status colour does not show on it as the
 *             chip's dot
 *   faded     nor does the second line of a selected bot, a faded text
 *   dimmed    nor does a selected Worker's name, which is faded less
 *   running, failed, done                    a Worker's dot of that status does
 *                                            not show on the sidebar
 *   on-running, on-failed, on-done           nor on the selection
 */
import type { SkinId } from '@gian/shared';
import { lightnessOf } from './backdrop.js';
import { composite, contrast, paint, toHex, type Rgb } from './color.js';

export type SidebarInk = 'rows' | 'selected' | 'words' | 'dots' | 'muted' | 'icons' | 'accent' | 'count' | 'chip' | 'chip-dots' | 'faded' | 'dimmed' | Mark | `on-${Mark}`;
type Mark = (typeof MARKS)[number];

export interface SidebarInkColors {
  /** `sidebar.fg`, `.muted`, `.active` and `.activeFg`. */
  fg: string;
  muted: string;
  active: string;
  activeFg: string;
  /** What is under the selection, should it be translucent. */
  under: readonly Rgb[];
  /** The status colours a chat's state is written in. */
  status: readonly string[];
  /** The accent as text, `accent.text`. */
  accent: string;
  /** The colours of a dot on the sidebar. */
  dots: readonly string[];
  /** The dot of a running, a failed and a finished Worker. */
  marks: readonly string[];
  /** A count: its text and its fill. */
  count: { text: string; fill: string };
  /** The fill of a chip, where it is a tint of the sidebar (the Slack
   *  themes; elsewhere a chip is opaque or fades with its row). */
  chip?: string;
}

/** --surface-3 in the frame (styles/skins/frame.css), a count's fill. */
export const COUNT_FILL = 0.13;
/** --text-3 and --text-2 on a selected bot (frame.css). */
const FADED = 0.66;
const DIMMED = 0.8;

/** The tokens behind `status` and `dots`. */
export const STATUS = ['success.fg', 'warning.fg', 'danger.fg', 'accent.text'] as const;
export const DOTS = ['success.fg', 'danger.fg', 'info.fg', 'accent.base'] as const;
const MARKS = ['running', 'failed', 'done'] as const;
/** The tokens behind `marks`; on a Slack theme running is its own presence colour. */
export const MARK = ['success.fg', 'danger.fg', 'info.fg'] as const;

/** Text this light is light text (the same line as --sb-needs). */
const isLight = (color: string) => lightnessOf(color) > 0.6;

/** `ownSelection`: a selected chat has the sidebar's selection colour in this
 *  theme also where its rows are fine (the Slack themes). Elsewhere it is a
 *  card of the content panes, with their text, unless the theme has `rows`. */
export function sidebarInk(colors: SidebarInkColors, mode: 'light' | 'dark', ownSelection: boolean): SidebarInk[] {
  const flipped = (color: string) => isLight(color) !== (mode === 'dark');
  const active = colors.under.map(rgb => composite(paint(colors.active), rgb));
  const on = (samples: readonly Rgb[], color: string, min: number, fill?: string) => samples.every(rgb => {
    const back = fill ? composite(paint(fill), rgb) : rgb;
    return contrast(composite(paint(color), back), back) >= min;
  });
  const reads = (color: string, fill?: string) => on(active, color, 4.5, fill);
  const ink: SidebarInk[] = [];
  const rows = flipped(colors.fg);
  if (rows) ink.push('rows');
  if (rows || ownSelection) {
    if (flipped(colors.activeFg)) ink.push('selected');
    if (!colors.status.every(color => reads(color))) ink.push('words');
  }
  if (rows && !colors.dots.every(color => on(colors.under, color, 3))) ink.push('dots');
  if (!reads(colors.muted)) ink.push('muted');
  if (!on(active, colors.muted, 3)) ink.push('icons');
  if (!on(active, colors.accent, 3)) ink.push('accent');
  if (!reads(colors.count.text, colors.count.fill)) ink.push('count');
  if (colors.chip && !reads(colors.activeFg, colors.chip)) ink.push('chip');
  else if (colors.chip && ![...colors.status, ...colors.dots].every(color => on(active, color, 3, colors.chip))) ink.push('chip-dots');
  if (!colors.chip) {
    const text = paint(colors.activeFg).rgb;
    if (!reads(toHex(text, FADED))) ink.push('faded');
    if (!reads(toHex(text, DIMMED))) ink.push('dimmed');
  }
  MARKS.forEach((mark, i) => {
    if (!on(colors.under, colors.marks[i]!, 3)) ink.push(mark);
    if (!on(active, colors.marks[i]!, 3)) ink.push(`on-${mark}`);
  });
  return ink;
}

/** Light text on the sidebar in light mode. */
const FLIPPED = ['rows', 'selected', 'words', 'dots'] as const;
const EVERY_MARK = ['running', 'on-running', 'failed', 'on-failed', 'done', 'on-done'] as const;

/** The built-in skins have their colours in skins.css, so theme.ts reads
 *  their cases here, with the window gradient off and on.
 *  test/sidebar-ink.test.ts keeps this list equal to what `sidebarInk` says
 *  about skins.json, for every skin. */
export const SKIN_SIDEBAR_INK: Partial<Record<SkinId, Readonly<Record<'solid' | 'gradient', readonly SidebarInk[]>>>> = {
  harbor: { solid: [...FLIPPED, 'muted', 'accent', 'count', 'faded', 'dimmed', ...EVERY_MARK], gradient: [...FLIPPED, 'muted', 'accent', 'count', 'faded', 'dimmed', ...EVERY_MARK] },
  spruce: { solid: [...FLIPPED, 'accent', 'count', 'faded', ...EVERY_MARK], gradient: [...FLIPPED, 'accent', 'count', 'faded', ...EVERY_MARK] },
  terracotta: { solid: [...FLIPPED, 'accent', ...EVERY_MARK], gradient: [...FLIPPED, 'accent', ...EVERY_MARK] },
  'default-dark': { solid: [], gradient: ['count'] },
  basalt: { solid: [], gradient: ['count'] },
  lantern: { solid: [], gradient: ['count'] },
  tidewater: { solid: ['count'], gradient: ['count'] },
  fernlight: { solid: ['count'], gradient: ['count'] },
  mulberry: { solid: ['count'], gradient: ['count'] },
};
