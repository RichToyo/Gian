/**
 * How long something moves is written in one place, styles/sizes.css (v0.8.5).
 * Colours, marks and what lies over the page fade; rows, panes and pages
 * follow at once. With Reduce Motion everything stands still.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const files = (root: string, kind: RegExp) => readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => kind.test(file)).map(file => join(root, file));
const plain = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rulesOf = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body!.trim().replace(/\s+/g, ' ') }));
const sheets = [...files('src', /\.css$/), ...files('../chat-ui/styles', /\.css$/), ...files('../desktop/renderer', /\.css$/)];
const pages = ['index.html', 'menubar.html', ...files('../desktop/renderer', /\.html$/)];
const sizes = plain('src/styles/sizes.css');
const [always, reduced] = sizes.split('@media (prefers-reduced-motion: reduce)') as [string, string];
const times = (css: string) => Object.fromEntries([...css.matchAll(/(--time-[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!]));

/** Every `transition` and `animation` of every sheet: "file | selector | property: value". */
const moves = sheets.flatMap(file => rulesOf(plain(file)).flatMap(({ selector, body }) =>
  body.split(';').map(line => line.trim()).filter(line => /^(?:transition|animation)[\w-]*:/.test(line)).map(line => ({ file, selector, line }))));

describe('the times of the app', () => {
  it('are the measured ones', () => {
    expect(times(always)).toEqual({
      '--time-control': '80ms', '--time-layer': '80ms', '--time-switch': '40ms', '--time-knob': '200ms',
      '--time-rail': '125ms', '--time-field': '160ms', '--time-line': '150ms', '--time-snap': '80ms',
      '--time-bar': '100ms', '--time-bar-wait': '160ms',
      '--time-flash': '1600ms', '--time-spin': '800ms', '--time-work': '1600ms', '--time-light': '3600ms', '--time-dots': '1200ms',
    });
  });

  it('stand in sizes.css and nowhere else', () => {
    expect(moves.length).toBeGreaterThan(60);
    expect(moves.filter(({ line }) => /\d\s*m?s\b/.test(line.replace(/var\([^()]*\)/g, '')))).toEqual([]);
    const known = new Set(Object.keys(times(always)));
    expect(moves.flatMap(({ line }) => [...line.matchAll(/--(?:time|dur)[\w-]*/g)].map(([name]) => name)).filter(name => !known.has(name))).toEqual([]);
    // The pages of the desktop app have a copy (its test keeps them equal), and nobody else a name of their own.
    expect(sheets.filter(file => !/(?:sizes|look)\.css$/.test(file) && /--(?:time|dur)-[\w-]+\s*:/.test(plain(file)))).toEqual([]);
    expect(pages.filter(file => /transition:|animation:/.test(readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('are none for a row, a pane or a page: these follow at once', () => {
    const PLACE = /\b(?:width|height|inset|left|right|top|bottom|margin|padding|flex|grid|all)\b/;
    // How full something is, and the marks beside a conversation.
    const MARKS = ['.ui-meter > i', '.tm-tick', '.progress.determinate span'];
    expect(moves.filter(({ line, selector }) => /^transition/.test(line) && PLACE.test(line.replace(/var\([^()]*\)/g, '')) && !MARKS.includes(selector))).toEqual([]);
    expect([...files('src', /\.tsx?$/), ...files('../chat-ui/src', /\.tsx?$/)].filter(file =>
      /behavior:\s*['"]smooth|\.animate\(|\btransition:\s*['"`]|scroll-behavior/.test(readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('are all nothing with Reduce Motion, but for a ring of work, which turns slowly', () => {
    const none = times(reduced);
    expect(Object.keys(none)).toEqual(Object.keys(times(always)));
    expect(Object.entries(none).filter(([, value]) => value !== '0s')).toEqual([['--time-spin', '2400ms']]);
    expect(moves.filter(({ line }) => line.includes('--time-spin')).map(({ line }) => line)).toEqual(['animation: ui-spin var(--time-spin) linear infinite']);
    // Another sheet only says how something looks at rest.
    for (const file of sheets) {
      for (const block of plain(file).split('prefers-reduced-motion').slice(1)) {
        const inside = block.slice(0, /\n\}|\} \}/.exec(block)?.index);
        expect(/transition|animation/.test(inside), file).toBe(false);
      }
    }
  });

  it('let a layer come in one way: a menu, a dialog, a tooltip, a toast and a picture', () => {
    const layers = moves.filter(({ line }) => /--time-layer/.test(line) && /^animation/.test(line));
    expect(layers.map(({ selector }) => selector)).toEqual(expect.arrayContaining(['.ui-menu', '.ui-tip', '.ui-scrim', '.ui-toast', '.img-lightbox', '.mb-panel']));
    expect([...new Set(layers.map(({ line }) => line))]).toEqual(['animation: ui-fade var(--time-layer) linear']);
  });

  it('let the bar of a pane come 160 ms after the pointer, in 100', () => {
    const index = rulesOf(plain('src/styles/index.css'));
    expect(index.filter(({ body }) => /transition: scrollbar-color var\(--time-bar\) linear var\(--time-bar-wait\)/.test(body))).toHaveLength(1);
    expect(index.filter(({ selector, body }) => /:not\(:hover\)$/.test(selector) && /scrollbar-color: transparent transparent/.test(body))).toHaveLength(1);
  });
});
