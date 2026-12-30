// The colours of a status on every theme and every place it stands (v0.8.5):
// a dot has 3:1 and a word 4.5:1, at rest, under the pointer, on a selected
// row and on the tint of its own chip. Read from styles/status.css and
// theme-engine/status-ink.ts together, as the browser does.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composite, contrast, hexToOklch, oklchToSrgbRaw, paint, toHex, type Rgb } from '../src/theme-engine/color.js';
import { STATUS_TOKENS } from '../src/theme-engine/status-ink.js';
import { activeOf, EXPECTED, has, lowest, over, painted, surface, type Painted } from './painted-themes.js';

const css = readFileSync('src/styles/status.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selector: selector!.trim(), body: body!, set: new Map([...body!.matchAll(/(--st-[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()])),
}));
const zone = (start: string) => rules.find(({ selector, set }) => selector.startsWith(start) && set.has('--st-ok'))!.set;
const ZONES = { pane: zone('body,'), card: zone('body,'), side: zone('body .ide-sidebar'), on: new Map([...zone('body .ide-sidebar'), ...zone('body .ide-sidebar [aria-current="page"],')]) };

const ZONE_RAIL = zone('body .ide-rail');

/** The skin's custom properties the zones name, as tokens. In the sidebar the
 *  quiet tints are its own text, faint (styles/skins/frame.css). */
const TOKEN: Record<string, string> = {
  '--text-2': 'text.secondary', '--text-3': 'text.tertiary', '--accent': 'accent.base', '--accent-text': 'accent.text', '--accent-soft': 'accent.soft',
  '--ok': 'success.fg', '--ok-soft': 'success.soft', '--warn-text': 'warning.fg', '--warn-soft': 'warning.soft', '--danger': 'danger.fg', '--danger-soft': 'danger.soft',
  '--info': 'info.fg', '--info-soft': 'info.soft', '--badge-bg': 'badge.bg', '--surface-2': 'fill.subtle',
  '--sb-muted': 'sidebar.muted', '--sb-active-fg': 'sidebar.activeFg', '--sb-badge-bg': 'sidebar.badgeBg',
};
type At = keyof typeof ZONES;
const faint = (color: string, alpha: number) => toHex(paint(color).rgb, alpha);

/** What the browser makes of a value of status.css. */
function resolve({ t, vars, own }: Painted, at: At, value: string): string {
  const mix = value.match(/^color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, transparent\)$/);
  if (mix) return faint(t[TOKEN[mix[1]!]!]!, Number(mix[2]) / 100);
  const [, name, rest] = value.match(/^var\((--[\w-]+)(?:, (.+))?\)$/) ?? [];
  if (!name) throw new Error(value);
  if (vars.has(name)) return vars.get(name)!;
  if (rest) return resolve({ t, vars, own } as Painted, at, rest);
  if (name.startsWith('--st-')) return resolve({ t, vars, own } as Painted, at, ZONES[at].get(name)!);
  if (at !== 'pane' && name === '--surface-2') return faint(t['sidebar.fg']!, 0.08);
  if (at !== 'pane' && name === '--surface-3') return faint(t['sidebar.fg']!, 0.13);
  // A selected chat is a card of the pane in the sidebar, which has remapped the quiet text and the badge.
  const color = t[(at === 'card' && { '--text-2': 'sidebar.muted', '--text-3': 'sidebar.muted', '--badge-bg': 'sidebar.badgeBg' }[name]) || TOKEN[name]!];
  if (!color) throw new Error(`${value} is no token`);
  return color;
}
const PLACES = ['pane', 'card', 'side', 'on'] as const;
const color = (theme: Painted, at: At, name: string) => resolve(theme, at, ZONES[at].get(name)!);

/** Light text on the sidebar in light mode, or dark in dark mode. */
const flipped = (theme: Painted) => !theme.slack && has(theme, 'rows');
/** Where a chip in the sidebar is a piece of the pane. */
const pieces = (theme: Painted) => flipped(theme) || theme.name.startsWith('custom');

/** Every colour a sign has under it at one place. */
function grounds(theme: Painted, at: At): readonly Rgb[] {
  const { t, under } = theme;
  const base = surface(theme);
  const raised = [paint(t['surface.raised']!).rgb];
  if (at === 'pane') return [...base, ...over(t['list.hover']!, base), ...over(t['list.active']!, base), ...raised, ...over(t['list.hover']!, raised), paint(t['bg.app']!).rgb];
  if (at === 'card') return theme.slack || flipped(theme) ? [] : base;
  if (at === 'side') return [...under, ...over(t['sidebar.hover']!, under)];
  return activeOf(theme);
}
/** What a word can have at most: 4.5, or what the name in the same row has. */
function limit(theme: Painted, at: At, under: readonly Rgb[]): number {
  const name = at === 'pane' ? 'text.primary' : at === 'on' ? 'sidebar.activeFg' : 'sidebar.fg';
  return Math.min(4.5, lowest(theme.t[name]!, under));
}

const TONES = Object.entries(STATUS_TOKENS).map(([tone, keys]) => ({ tone, word: keys.word !== null }));
const failures = (check: (theme: Painted) => [string, number, number][]) =>
  painted.flatMap(theme => check(theme).filter(([, ratio, min]) => ratio < min).map(([what, ratio, min]) => `${theme.name}: ${what} ${ratio.toFixed(2)} < ${min}`));

describe('a status on every theme', () => {
  it('stands on all themes there are', () => expect(painted.length).toBe(EXPECTED));

  it.each(PLACES)('%s: every dot has 3:1 and every word 4.5:1', at => {
    expect(failures(theme => TONES.flatMap(({ tone, word }) => [
      [`${tone} dot`, lowest(color(theme, at, `--st-${tone}`), grounds(theme, at)), 3],
      ...(word ? [[`${tone} word`, lowest(color(theme, at, `--st-${tone}-word`), grounds(theme, at)), limit(theme, at, grounds(theme, at))]] : []),
    ] as [string, number, number][]))).toEqual([]);
  });

  it.each(PLACES)('%s: so do the dot and the word of a chip, on the chip', at => {
    expect(failures(theme => TONES.filter(({ word }) => word).flatMap(({ tone }) => {
      const [as, under] = at !== 'pane' && pieces(theme) ? ['pane' as const, surface(theme)] : [at, grounds(theme, at)];
      const chip = over(color(theme, as, `--st-${tone}-fill`), under);
      return [[`${tone} dot`, lowest(color(theme, as, `--st-${tone}`), chip), 3], [`${tone} word`, lowest(color(theme, as, `--st-${tone}-word`), chip), limit(theme, as, chip)]] as [string, number, number][];
    }))).toEqual([]);
  });

  it('a quiet count reads in a row and on the selection, where its tint may become an outline', () => {
    expect(failures(theme => (['side', 'on'] as const).map(at => {
      const written = theme.vars.get(`--st-${at}-count-fill`);
      const fill = written === 'transparent' ? null : written ?? theme.own?.fill ?? faint(theme.t['sidebar.fg']!, 0.13);
      const under = at === 'on' ? activeOf(theme) : theme.under;
      const text = at === 'side' ? theme.vars.get('--st-side-count') ?? theme.t['sidebar.muted']! : theme.vars.get('--st-on-count') ?? theme.t['sidebar.muted']!;
      // Slack's own grey on its own field is as measured, at rest.
      return [`count ${at}`, lowest(text, fill ? over(fill, under) : under), at === 'side' && theme.slack ? 0 : limit(theme, at, fill ? over(fill, under) : under)] as [string, number, number];
    }))).toEqual([]);
  });
});

describe('an added line', () => {
  /** What status.css makes of a colour for `--st-added…` on this theme. */
  function added({ name, mode }: Painted, prop: '--st-added' | '--st-added-word', from: string): Rgb {
    const selectors = ['body', ...(name.startsWith('custom') ? ['body[data-skin="custom"]', `body[data-skin="custom"][data-theme="${mode}"]`] : [])];
    const value = rules.filter(({ selector, set }) => selectors.includes(selector) && set.has(prop)).at(-1)!.set.get(prop)!;
    const [, most, least, low, high] = value.match(/^oklch\(from var\([\w-]+\) (?:l|min\(l, ([\d.]+)\)) max\(c, ([\d.]+)\) clamp\((\d+), h, (\d+)\)\)$/) ?? [];
    if (!low) { expect(value).toMatch(/^var\(--st-ok(-word)?\)$/); return paint(from).rgb; }
    const { l, c, h } = hexToOklch(from);
    // The screen cuts off what it can't show.
    return oklchToSrgbRaw({ l: Math.min(l, Number(most ?? 1)), c: Math.max(c, Number(least)), h: Math.min(Math.max(h, Number(low)), Number(high)) })
      .map(part => Math.min(Math.max(part, 0), 1)) as unknown as Rgb;
  }

  it('is green on every theme, whatever colour stands for "fine" there, and reads on the page and on its wash', () => {
    const wrong = painted.flatMap(theme => {
      const word = added(theme, '--st-added-word', color(theme, 'pane', '--st-ok-word'));
      const page = surface(theme)[0]!, wash = composite({ rgb: added(theme, '--st-added', color(theme, 'pane', '--st-ok')), alpha: 0.1 }, page);
      const { h, c } = hexToOklch(toHex(word));
      const ratio = Math.min(contrast(word, page), contrast(word, wash));
      return h > 130 && h < 180 && c > 0.05 && ratio >= 4.5 ? [] : [`${theme.name}: hue ${h.toFixed(0)}, ${ratio.toFixed(2)}`];
    });
    expect(wrong).toEqual([]);
  });
});

describe('an agent at work', () => {
  const part = (selector: string) => rules.find(rule => rule.selector === selector)!.body;
  const tint = Number(part('.ui-at-work').match(/background: color-mix\(in srgb, var\(--st-ok\) (\d+)%, transparent\)/)![1]) / 100;
  const light = Math.max(...[...part('.ui-at-work > i').matchAll(/var\(--st-ok\) (\d+)%/g)].map(([, percent]) => Number(percent))) / 100;

  it('the words of its tab and its mark read through the light where that is brightest', () => {
    expect([tint, light]).toEqual([0.07, 0.16]);
    expect(failures(theme => {
      const ok = color(theme, 'pane', '--st-ok'), base = surface(theme);
      const lit = [base, over(theme.t['list.hover']!, base)].map(under => over(faint(ok, tint), under)).flatMap(under => [...under, ...over(faint(ok, light), under)]);
      return [['the open tab', lowest(theme.t['text.primary']!, lit), 4.5], ['another tab', lowest(theme.t['text.secondary']!, lit), 4.5], ['its mark', lowest(color(theme, 'pane', '--st-ok-word'), lit), 3]];
    })).toEqual([]);
  });

  it('the top bar is the window like the rail and has its colours, so its dot shows there', () => {
    expect(rules.filter(({ selector }) => selector.includes('.ide-topbar')).map(({ selector }) => selector)).toEqual(['body .ide-rail, body .ide-topbar']);
    expect(failures(({ vars, rail }) => {
      if (!rail || vars.has('--st-rail-ok')) return [];
      const l = Math.min(Math.max((hexToOklch(rail.text).l - 0.6) * 100, 0.4), 0.88);
      const dot = oklchToSrgbRaw({ l, c: 0.14, h: 152 }).map(part => Math.min(Math.max(part, 0), 1)) as unknown as Rgb;
      return [['the dot', lowest(toHex(dot), rail.under), 3]];
    })).toEqual([]);
  });

  it('only its light moves, by nothing but a transform, and not with Reduce Motion', () => {
    expect(css.match(/@keyframes ui-light \{((?:[^{}]*\{[^{}]*\})+)\s*\}/)![1]!.match(/[\w-]+(?=:)/g)!.filter(name => name !== 'transform')).toEqual([]);
    expect(rules.filter(({ body }) => body.includes('ui-light')).map(({ selector }) => selector)).toEqual(['.ui-at-work > i']);
    expect(part('.ui-at-work > i')).toContain('animation: ui-light var(--time-light) ');
    const sizes = readFileSync('src/styles/sizes.css', 'utf8');
    expect(sizes.slice(sizes.indexOf('prefers-reduced-motion'))).toContain('--time-light: 0s;');
    // The close button takes the place of its mark, as of a dot.
    expect(readFileSync('src/styles/ide-shell.css', 'utf8')).toContain('.wtab:is(:hover, :focus-visible) .wtab-mark.is-work { opacity: 0; }');
    // Nothing of it takes a place or a click.
    expect(part('.ui-at-work')).toMatch(/position: absolute;.*pointer-events: none;/);
  });
});

describe('what is a theme\'s own', () => {
  it('stays: only a colour that does not read is written', () => {
    for (const theme of painted) for (const [tone, keys] of Object.entries(STATUS_TOKENS)) {
      const written = theme.vars.get(`--st-pane-${tone}-word`);
      if (!keys.word || written === undefined) continue;
      const plain = theme.t[keys.word]!;
      const under = grounds(theme, 'pane');
      expect(Math.min(lowest(plain, under), lowest(plain, over(theme.t[keys.fill!]!, under))), `${theme.name} ${tone}`).toBeLessThan(4.5);
    }
  });

  it('a Slack theme keeps its presence green on every avatar of the sidebar, wherever the row stands', () => {
    expect(css).toContain('body[data-skin^="slack-"] .ide-sidebar .ui-presence { --st-here: var(--slk-presence); }');
    // A dot and a word have the same green there, unless it does not show.
    for (const theme of painted) if (theme.own) for (const at of ['side', 'on'] as const) {
      const ok = color(theme, at, '--st-ok');
      if (ok !== theme.own.ok) expect(lowest(theme.own.ok, [...grounds(theme, at), ...over(theme.own.fill, grounds(theme, at))]), theme.name).toBeLessThan(3);
    }
  });

  it('on the rail an own theme has the presence colour somebody chose, moved only where it does not show; the others keep theirs', () => {
    expect(ZONE_RAIL.get('--st-ok')).toMatch(/^var\(--st-rail-ok, oklch\(/);
    expect(ZONE_RAIL.get('--st-here')).toBe('var(--st-ok)');
    let chosen = 0;
    for (const { name, t, vars, rail } of painted) {
      const here = vars.get('--st-rail-ok');
      expect(here !== undefined, name).toBe(name.startsWith('custom'));
      if (!here) continue;
      if (here === t['success.fg']) chosen += 1;
      else expect(lowest(t['success.fg']!, rail!.under), name).toBeLessThan(3);
      expect(lowest(here, rail!.under), name).toBeGreaterThanOrEqual(Math.min(3, lowest(rail!.text, rail!.under)));
    }
    expect(chosen).toBeGreaterThan(200);
  });

  it('the badge\'s dot on the rail shows on what is painted there', () => {
    expect(ZONE_RAIL.get('--st-unread')).toBe('var(--st-rail-unread, var(--badge-bg))');
    expect(css).toContain('body .ide-rail .rail-go.on { --st-unread: var(--st-rail-on-unread, var(--badge-bg)); }');
    expect(ZONE_RAIL.get('--st-accent')).toBe('var(--st-rail-unread, var(--badge-bg))');
    for (const { name, t, vars, rail } of painted) {
      if (!rail) expect(vars.has('--st-rail-unread'), name).toBe(false);
      else for (const [ground, dot, text] of [[rail.under, '--st-rail-unread', rail.text], [over(rail.active, rail.under), '--st-rail-on-unread', rail.activeText]] as const) {
        expect(lowest(vars.get(dot) ?? t['sidebar.badgeBg']!, ground), `${name} ${dot}`).toBeGreaterThanOrEqual(Math.min(3, lowest(text, ground)));
      }
    }
  });

  it('no row of the sidebar is a card of the pane: the open one has the selection in every theme', () => {
    for (const { selector } of rules) expect(selector).not.toMatch(/session-row|\.active/);
  });

  it('one rule for all themes: status.css names no skin, only what Slack and the custom theme have of their own', () => {
    for (const { selector } of rules) for (const [skin] of selector.matchAll(/\[data-skin[^\]]*\]/g)) expect(['[data-skin^="slack-"]', '[data-skin="custom"]']).toContain(skin);
    expect(css).not.toMatch(/:is\([^)]*::/);
  });
});

describe('light text on the sidebar in light mode, and the custom theme', () => {
  it('a chip, an amber count and a chat\'s state are an opaque piece of the pane', () => {
    const piece = rules.find(({ selector }) => selector.startsWith('body:is([data-skin="custom"], [data-sidebar-ink~="rows"]:not([data-skin^="slack-"])) .ide-sidebar .ui-chip,'));
    // With the pane's own text on it, which "Unread" has.
    for (const text of ['', '-2', '-3']) expect(piece!.body).toContain(`--text${text}: var(--content-text${text});`);
    expect(piece!.body).toContain('background: linear-gradient(var(--tone-fill) 0 0), var(--surface);');
    const names = new Set(painted.filter(theme => flipped(theme) && !theme.name.startsWith('custom')).map(({ name }) => name.split(' ')[0]));
    expect([...names].sort()).toEqual(['harbor', 'spruce', 'terracotta']);
    for (const theme of painted) if (pieces(theme)) expect(paint(theme.t['surface.base']!).alpha, theme.name).toBe(1);
  });
});
