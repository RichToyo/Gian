/**
 * The status colours where they stand (v0.8.5, styles/status.css).
 *
 * A theme has one green, amber, red and blue, picked for its content. On its
 * sidebar, on a selected row or on a status's own tint one of them can vanish.
 * Here each is held against every ground it stands on, and only one that does
 * not read is moved, towards the text of that ground, until it does: a dot
 * has 3:1, a word 4.5:1. What is not written keeps the theme's own colour.
 *
 * The custom properties are `--st-<ground>-<tone>` for the dot, `…-word` for
 * the word and `…-fill` for the ground of a chip. window-theme.ts sets them on
 * body for the Slack and the custom themes, backdrop-skins.css for the others.
 */
import { lightnessOf } from './backdrop.js';
import { composite, contrast, mixOklab, paint, toHex, type Paint, type Rgb } from './color.js';
import type { TokenKey } from './gate.js';

/** Per tone: the dot, the word and the tint, and a second colour to try before
 *  the first is moved. The names are in styles/status.css too. */
export const STATUS_TOKENS = {
  accent: { dot: 'accent.base', word: 'accent.text', fill: 'accent.soft', or: 'accent.text' },
  ok: { dot: 'success.fg', word: 'success.fg', fill: 'success.soft', or: 'success.fg' },
  warn: { dot: 'warning.fg', word: 'warning.fg', fill: 'warning.soft', or: 'warning.fill' },
  danger: { dot: 'danger.fg', word: 'danger.fg', fill: 'danger.soft', or: 'danger.fg' },
  info: { dot: 'info.fg', word: 'info.fg', fill: 'info.soft', or: 'info.fg' },
  neutral: { dot: 'text.tertiary', word: 'text.secondary', fill: 'fill.subtle', or: 'text.secondary' },
  /** A dot only. */
  unread: { dot: 'badge.bg', word: null, fill: null, or: 'badge.bg' },
} as const satisfies Record<string, { dot: TokenKey; word: TokenKey | null; fill: TokenKey | null; or: TokenKey }>;

type Colors = Readonly<Record<string, string>>;

interface Ground {
  at: 'pane' | 'side' | 'on';
  /** Every colour it can show: at rest and under the pointer. */
  under: readonly Rgb[];
  /** What the tones are there; `text.primary` is what one that does not read
   *  moves towards. */
  tokens: Colors;
  /** A chip has a ground of its own there, opaque, so its tint is none. */
  opaque?: boolean;
  own?: SidebarFields;
}

/** A Slack theme's sidebar: the tint of a chip and a count, and the green of
 *  who is there. */
export interface SidebarFields { fill: string; ok: string }

const least = (color: Paint, grounds: readonly Rgb[]) => Math.min(...grounds.map(ground => contrast(composite(color, ground), ground)));

/** A word on a tint. */
const reads = (word: string, tint: string, grounds: readonly Rgb[]) => least(paint(word), grounds.map(ground => composite(paint(tint), ground))) >= 4.5;

function readable(colors: readonly string[], grounds: readonly Rgb[], min: number, text: string): string {
  const fits = colors.find(color => least(paint(color), grounds) >= min);
  if (fits) return fits;
  const from = colors.reduce((a, b) => (least(paint(b), grounds) > least(paint(a), grounds) ? b : a));
  for (let part = 0.05; part < 1; part += 0.05) {
    const moved = toHex(mixOklab(paint(from).rgb, paint(text).rgb, part));
    // A little more than the limit: the screen rounds what lies on a tint.
    if (least(paint(moved), grounds) >= min * 1.01) return moved;
  }
  return text;
}

function statusInk({ at, under, tokens, opaque, own }: Ground): [string, string][] {
  const out: [string, string][] = [];
  const text = tokens['text.primary']!;
  for (const [tone, keys] of Object.entries(STATUS_TOKENS)) {
    const fill = keys.fill && (own?.fill ?? tokens[keys.fill]!);
    const grounds = opaque || !fill ? under : [...under, ...under.map(ground => composite(paint(fill), ground))];
    const put = (part: string, value: string, theme: string) => { if (value !== theme) out.push([`--st-${at}-${tone}${part}`, value]); };
    put('', readable(own && tone === 'ok' ? [own.ok] : [tokens[keys.dot]!, tokens[keys.or]!], grounds, 3, text), tokens[keys.dot]!);
    if (keys.word) put('-word', readable([tokens[keys.word]!, tokens[keys.or]!], grounds, 4.5, text), tokens[keys.word]!);
    if (fill && own) put('-fill', fill, tokens[keys.fill!]!);
  }
  return out;
}

/** What is under the rail, its text, and the fill and text of its selected
 *  tile. `chosen`: the presence colour somebody chose, for the avatar there. */
export interface RailGround { under: readonly Rgb[]; text: string; active: string; activeText: string; chosen?: string }

/** The rail's ground (styles/side-rail.css): with `top`, the text of the top
 *  bar, its tiles are a tint of that, else the sidebar's selection. */
export const railGround = (under: readonly Rgb[], tokens: Colors, top?: string): RailGround => (top
  ? { under, text: top, active: toHex(paint(top).rgb, 0.14), activeText: top }
  : { under, text: tokens['sidebar.fg']!, active: tokens['sidebar.active']!, activeText: tokens['sidebar.activeFg']! });

/** The grounds of a theme, as custom properties. `under`: what is under the
 *  sidebar's rows. On a Slack theme the rail's badge is as measured. */
export function statusVars(tokens: Colors, mode: 'light' | 'dark', under: readonly Rgb[], place: SidebarFields | RailGround): [string, string][] {
  const own = 'ok' in place ? place : undefined;
  const over = (grounds: readonly Rgb[], ...keys: string[]) => [...grounds, ...keys.flatMap(key => grounds.map(ground => composite(paint(tokens[key]!), ground)))];
  const flat = (key: TokenKey) => paint(tokens[key]!).rgb;
  const faint = (key: TokenKey, alpha: number) => toHex(flat(key), alpha);
  const flipped = (lightnessOf(tokens['sidebar.fg']!) > 0.6) !== (mode === 'dark');
  // A chip is a piece of the pane where the theme's tints are opaque, or made
  // for dark text only (styles/status.css).
  const opaque = !own && (flipped || paint(tokens['success.soft']!).alpha === 1);
  const rest = over(under, 'sidebar.hover');
  const chosen = under.map(ground => composite(paint(tokens['sidebar.active']!), ground));
  // The frame's quiet text, tints and badge (styles/skins/frame.css). On a
  // selected row the quiet text is the row's own, faded.
  const frame = { ...tokens, 'fill.subtle': faint('sidebar.fg', 0.08), 'badge.bg': tokens['sidebar.badgeBg']! };
  const side = { ...frame, 'text.primary': tokens['sidebar.fg']!, 'text.secondary': tokens['sidebar.muted']!, 'text.tertiary': tokens['sidebar.muted']! };
  const on = { ...frame, 'text.primary': tokens['sidebar.activeFg']!, 'text.secondary': faint('sidebar.activeFg', 0.8), 'text.tertiary': faint('sidebar.activeFg', 0.66) };
  // Where a word does not read on Slack's tint, a chip and a count have an
  // outline of the row's text instead, the count also on the other themes
  // (Slack's own count at rest stays as measured).
  const outline = faint('sidebar.activeFg', 0.4);
  const bare = own && !reads(on['text.primary'], own.fill, chosen);
  // The filter of the Bots stands on a track of its own.
  const bareRest = own && !reads(side['text.primary'], own.fill, [...under, ...under.map(ground => composite(paint(side['fill.subtle']), ground))]);
  const none = own && { ...own, fill: faint('sidebar.fg', 0) };
  const vars: [string, string][] = [
    ...statusInk({ at: 'pane', tokens, under: [...over([flat('surface.base')], 'list.hover', 'list.active'), ...over([flat('surface.raised')], 'list.hover'), flat('bg.app')] }),
    ...statusInk({ at: 'side', tokens: side, under: rest, opaque, own: bareRest ? none : own }),
    ...statusInk({ at: 'on', tokens: on, under: chosen, opaque, own: bare ? none : own }),
  ];
  if (bareRest) vars.push(['--st-side-chip-line', faint('sidebar.fg', 0.4)]);
  if (bare) vars.push(['--st-on-chip-line', outline]);
  if ('text' in place) {
    const badge = tokens['sidebar.badgeBg']!;
    const dot = readable([badge], place.under, 3, place.text);
    const onTile = readable([badge], place.under.map(ground => composite(paint(place.active), ground)), 3, place.activeText);
    if (dot !== badge) vars.push(['--st-rail-unread', dot]);
    if (onTile !== badge) vars.push(['--st-rail-on-unread', onTile]);
    if (place.chosen) vars.push(['--st-rail-ok', readable([place.chosen], place.under, 3, place.text)]);
  }
  const count = own ? tokens['sidebar.fg']! : tokens['sidebar.muted']!;
  const tint = own?.fill ?? faint('sidebar.fg', 0.13);
  if (own || !reads(count, tint, rest)) vars.push(['--st-side-count', tokens['sidebar.fg']!]);
  if (!own && !reads(tokens['sidebar.fg']!, tint, rest)) {
    // A weaker tint, and an outline where none will do.
    const weaker = [0.1, 0.07, 0.04].map(alpha => faint('sidebar.fg', alpha)).find(fill => reads(tokens['sidebar.fg']!, fill, rest));
    vars.push(['--st-side-count-fill', weaker ?? 'transparent']);
    if (!weaker) vars.push(['--st-side-count-line', faint('sidebar.fg', 0.4)]);
  }
  if (!reads(count, tint, chosen)) {
    vars.push(['--st-on-count', tokens['sidebar.activeFg']!], ['--st-on-count-fill', 'transparent'], ['--st-on-count-line', outline]);
  } else if (own) vars.push(['--st-on-count', count]);
  return vars;
}
