import type * as Monaco from 'monaco-editor';
import { composite, paint } from '../theme-engine/color.js';
import { hex, onInkChange, readable, readInk, type Ink } from '../theme-engine/ink.js';

/** The hues of code, for light and dark; every theme gets them as light or
 *  dark as its own ground needs. */
const HUES = {
  light: { keyword: '#7c3b8b', string: '#2b7440', number: '#ad5c15', type: '#036884', attribute: '#344f8f' },
  dark: { keyword: '#d3a1df', string: '#98c79f', number: '#e3a06a', type: '#7fc4d6', attribute: '#9db4ec' },
} as const;

/** The code editor in the colours of the theme (v0.8.5): the pane's ground, its
 *  text and lines, and code that can be read on it, also on the line the caret
 *  is in and in a selection. */
export function editorTheme(ink: Ink): Monaco.editor.IStandaloneThemeData {
  const flat = (color: typeof ink.text, share: number) => ({ rgb: composite({ rgb: color.rgb, alpha: share }, ink.ground.rgb), alpha: 1 });
  const now = flat(ink.text, 0.04), chosen = 0.18, grounds = [ink.ground, now, flat(ink.accent, chosen)];
  const code = (color: typeof ink.text) => hex(readable(color, grounds));
  const { keyword, string, number, type, attribute } = Object.fromEntries(Object.entries(HUES[ink.dark ? 'dark' : 'light']).map(([name, value]) => [name, code(paint(value))])) as Record<keyof typeof HUES.light, string>;
  const text = code(ink.text), quiet = code(ink.quiet), accent = code(ink.accent);
  const rule = (token: string, foreground: string, fontStyle?: string) => ({ token, foreground: foreground.slice(1), ...(fontStyle && { fontStyle }) });
  return {
    base: ink.dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [
      rule('', text), rule('identifier', text), rule('delimiter', quiet), rule('comment', quiet, 'italic'),
      rule('keyword', keyword), rule('tag', keyword), rule('metatag', keyword),
      rule('string', string), rule('attribute.value', string),
      rule('number', number), rule('regexp', number), rule('variable', number),
      rule('type', type), rule('type.identifier', type), rule('attribute.name', attribute),
      { token: 'strong', fontStyle: 'bold' }, { token: 'emphasis', fontStyle: 'italic' },
    ],
    colors: {
      'editor.background': hex(ink.ground),
      'editor.foreground': text,
      'editorGutter.background': hex(ink.ground),
      'editorLineNumber.foreground': quiet,
      'editorLineNumber.activeForeground': text,
      'editorCursor.foreground': accent,
      'editor.selectionBackground': hex(ink.accent, chosen),
      'editor.inactiveSelectionBackground': hex(ink.accent, chosen / 2),
      'editor.selectionHighlightBackground': hex(ink.accent, chosen / 2),
      'editor.lineHighlightBackground': hex(now),
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': hex(ink.text, 0.08),
      'editorIndentGuide.activeBackground1': hex(ink.text, 0.2),
      'editorWhitespace.foreground': hex(ink.text, 0.14),
      'editor.findMatchBackground': hex(paint(HUES.dark.number), 0.5),
      'editor.findMatchHighlightBackground': hex(paint(HUES.dark.number), 0.25),
      'editorBracketMatch.background': hex(ink.accent, 0.08),
      'editorBracketMatch.border': hex(ink.accent, 0.4),
      // A pair of brackets has a colour, and the pair in it the next one.
      ...Object.fromEntries([attribute, string, number, attribute, string, number].map((color, at) => [`editorBracketHighlight.foreground${at + 1}`, color])),
      'editorOverviewRuler.border': '#00000000',
      // What lies over the text: the search, the suggestions, a hint.
      ...Object.fromEntries(['editorWidget', 'editorSuggestWidget', 'editorHoverWidget'].flatMap(name => [
        [`${name}.background`, hex(ink.raised)], [`${name}.border`, hex(ink.line)], [`${name}.foreground`, hex(ink.text)],
      ])),
      'widget.shadow': ink.dark ? '#0000008c' : hex(ink.text, 0.18),
      'editorSuggestWidget.selectedBackground': hex(ink.accent, 0.14),
      'editorSuggestWidget.selectedForeground': hex(ink.text),
      'editorSuggestWidget.highlightForeground': accent,
      'editorSuggestWidget.focusHighlightForeground': accent,
      'list.activeSelectionForeground': hex(ink.text),
      'list.hoverBackground': hex(ink.text, 0.05),
      'input.background': hex(ink.sunken),
      'input.border': hex(ink.line),
      'input.foreground': hex(ink.text),
      'inputOption.activeBorder': accent,
      'inputOption.activeBackground': hex(ink.accent, 0.14),
      focusBorder: hex(ink.focus),
      'scrollbarSlider.background': hex(ink.text, 0.12),
      'scrollbarSlider.hoverBackground': hex(ink.text, 0.2),
      'scrollbarSlider.activeBackground': hex(ink.text, 0.26),
      'scrollbar.shadow': '#00000000',
    },
  };
}

/** Every editor has the one theme `gian`: the colours of the app as it is now,
 *  read again when they change. */
export function followTheme(monaco: Pick<typeof Monaco, 'editor'>): void {
  let shown = '';
  const apply = () => {
    const ink = readInk(document.body), key = JSON.stringify(ink);
    if (key === shown) return;
    shown = key;
    monaco.editor.defineTheme('gian', editorTheme(ink));
    monaco.editor.setTheme('gian');
  };
  apply();
  onInkChange(apply);
}
