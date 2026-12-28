/**
 * What draws itself gets the theme's colours by hand (v0.8.5): the code editor
 * and the terminal. In every theme the code can be read, on the pane, on the
 * line the caret is in and in a selection, and both follow a change of theme.
 */
import { readFileSync } from 'node:fs';
import { act, render } from '@testing-library/react';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '../src/components/Terminal.js';
import { editorTheme, followTheme } from '../src/editor/editor-theme.js';
import { composite, contrast, paint, toHex, type Paint } from '../src/theme-engine/color.js';
import { DARK_CANVAS_TOKENS } from '../src/theme-engine/dark-canvas.js';
import { parseComputed, type Ink } from '../src/theme-engine/ink.js';

const terminals = vi.hoisted(() => [] as Array<{ options: Record<string, unknown> }>);
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  options: Record<string, unknown>;
  _core = { viewport: { syncScrollArea() {} } };
  cols = 80; rows = 24;
  constructor(options: Record<string, unknown>) { this.options = { ...options }; terminals.push(this); }
  loadAddon() {} open() {} write() {} reset() {} dispose() {}
  onData() { return { dispose() {} }; }
} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));

interface Skin { id: string; mode: string; tokens: Record<string, string> }
const skins = Object.values((JSON.parse(readFileSync('src/styles/skins/skins.json', 'utf8')) as { skins: Skin[] }).skins);
const inkOf = (mode: string, token: (name: string) => string): Ink => ({
  dark: mode === 'dark', ground: paint(token('surface.base')), raised: paint(token('surface.raised')), sunken: paint(token('fill.subtle')),
  text: paint(token('text.primary')), quiet: paint(token('text.secondary')), accent: paint(token('accent.base')), line: paint(token('line.border')), focus: paint(token('accent.base')),
});
/** On the pane, on the caret's line and in a selection. */
const weakest = (theme: ReturnType<typeof editorTheme>, color: string) => {
  const at = (name: string) => paint(theme.colors[name]!), ground = at('editor.background').rgb;
  return Math.min(...[ground, composite(at('editor.lineHighlightBackground'), ground), composite(at('editor.selectionBackground'), ground)].map(under => contrast(paint(color).rgb, under)));
};

afterEach(() => { document.body.removeAttribute('data-theme'); document.body.removeAttribute('style'); });

describe('the code editor', () => {
  // The skins, and the accents that are hardest on a white and a dark pane.
  const inks: Array<[string, Ink]> = [
    ...skins.map((skin): [string, Ink] => [skin.id, inkOf(skin.mode, name => skin.tokens[name]!)]),
    ...['#ffd400', '#7f7f7f', '#101218'].flatMap((accent): Array<[string, Ink]> => [
      [`white pane, ${accent}`, inkOf('light', name => ({ 'surface.base': '#ffffff', 'surface.raised': '#ffffff', 'fill.subtle': '#f4f4f4', 'text.primary': '#1d1c1d', 'text.secondary': '#616061', 'line.border': '#1d1c1d21' } as Record<string, string>)[name] ?? accent)],
      [`dark pane, ${accent}`, inkOf('dark', name => (DARK_CANVAS_TOKENS as Record<string, string>)[name] ?? accent)],
    ]),
  ];

  it.each(inks)('%s: every kind of word, the numbers of the lines and the brackets can be read', (_, ink) => {
    const theme = editorTheme(ink);
    for (const { token, foreground } of theme.rules) if (foreground) expect(weakest(theme, foreground), token).toBeGreaterThanOrEqual(4.5);
    for (const name of ['editorLineNumber.foreground', 'editorLineNumber.activeForeground', 'editor.foreground', 'editorBracketHighlight.foreground1', 'editorBracketHighlight.foreground2', 'editorBracketHighlight.foreground3']) {
      expect(weakest(theme, theme.colors[name]!), name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('has the pane’s ground, whatever the theme', () => {
    for (const [name, ink] of inks) {
      const { colors } = editorTheme(ink);
      expect([name, colors['editor.background'], colors['editorGutter.background']]).toEqual([name, toHex(ink.ground.rgb), toHex(ink.ground.rgb)]);
    }
  });

  it('follows the theme while a file is open, and only when it changed', async () => {
    const editor = { defineTheme: vi.fn(), setTheme: vi.fn() };
    followTheme({ editor } as unknown as Parameters<typeof followTheme>[0]);
    expect(editor.setTheme.mock.calls).toEqual([['gian']]);
    expect(editor.defineTheme.mock.calls[0]![1]).toMatchObject({ base: 'vs' });
    document.body.style.setProperty('--chat-zone-scale', '1.2');
    await act(async () => {});
    expect(editor.setTheme).toHaveBeenCalledTimes(1);
    document.body.dataset.theme = 'dark';
    await act(async () => {});
    expect(editor.setTheme).toHaveBeenCalledTimes(2);
    expect(editor.defineTheme.mock.calls[1]![1]).toMatchObject({ base: 'vs-dark' });
  });
});

describe('the terminal', () => {
  it('has the pane’s colours, a selection that shows the words, and readable colours of programs', async () => {
    const variables: Record<string, string> = { '--surface': 'rgb(255, 255, 255)', '--text': 'rgb(29, 28, 29)', '--accent': 'oklch(0.55024 0.15076 37.666)', '--text-2': 'rgb(97, 96, 97)' };
    const computed = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const name = /var\((--[\w-]+)\)/.exec((element as HTMLElement).style?.color ?? '')?.[1];
      return name ? { color: variables[name] ?? 'rgb(0, 0, 0)' } as CSSStyleDeclaration : computed(element, pseudo);
    });
    const wire = { sendInput: vi.fn(), sendResize: vi.fn(), requestReplay: vi.fn(), subscribe: () => () => {} };
    render(<Terminal instanceKey="one" wire={wire} preferences={DEFAULT_TERMINAL_PREFERENCES} />);
    const term = terminals.at(-1)!;
    expect(term.options.minimumContrastRatio).toBe(4.5);
    // The browser computes the accent as oklch(), which has to become a tint.
    expect(term.options.theme).toMatchObject({ background: '#ffffff', foreground: '#1d1c1d', brightBlack: '#616061' });
    const { selectionBackground, cursor } = term.options.theme as { selectionBackground: string; cursor: string };
    expect(selectionBackground).toBe(`${cursor}4d`);
    variables['--surface'] = 'rgb(26, 29, 33)';
    document.body.dataset.theme = 'dark';
    await act(async () => {});
    expect(term.options.theme).toMatchObject({ background: '#1a1d21' });
    spy.mockRestore();
  });
});

describe('a computed colour', () => {
  it.each<[string, string | null]>([
    ['rgb(255, 251, 243)', '#fffbf3'], ['rgba(0, 0, 0, 0.5)', '#00000080'], ['oklch(0.97913 0 none)', '#f8f8f8'], ['oklch(0.58539 0.00842 260.73 / 0.502)', '#797c8180'], ['oklch(100% 0 0)', '#ffffff'], ['#1a1d21', '#1a1d21'],
    ['var(--surface)', null], ['', null],
  ])('%s', (value, wanted) => {
    const read: Paint | null = parseComputed(value);
    expect(read && toHex(read.rgb, read.alpha)).toBe(wanted);
  });
});
