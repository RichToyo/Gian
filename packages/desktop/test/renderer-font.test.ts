// The pages that open without the Host have the app's font too (v0.8.4). They
// can't load it from the web app, so the desktop app carries the two files.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';

const renderer = new URL('../renderer/', import.meta.url);
const web = new URL('../../web/', import.meta.url);
const read = (name: string, base = renderer) => readFileSync(new URL(name, base), 'utf8');
const PAGES = ['screenshot.html', 'starting.html', 'unavailable.html'];

describe('the font of the desktop pages', () => {
  it('is the web app\'s own file, with its licence', () => {
    assert.deepEqual(readdirSync(new URL('fonts/', renderer)).sort(), ['LatoLatin-Black.woff2', 'LatoLatin-Bold.woff2', 'LatoLatin-Regular.woff2', 'OFL.txt']);
    for (const name of readdirSync(new URL('fonts/', renderer))) {
      assert.ok(readFileSync(new URL(`fonts/${name}`, renderer)).equals(readFileSync(new URL(`public/fonts/lato/${name}`, web))), name);
    }
  });

  it('has the web app\'s ranges and fallback fonts', () => {
    const css = read('lato.css');
    const faces = [...css.matchAll(/@font-face \{([^}]*)\}/g)].map(match => match[1]!);
    assert.deepEqual(faces.map(face => /font-weight: (\d+)/.exec(face)![1]), ['400', '700', '900']);
    const range = /LatoLatin-Regular\.woff2"\) format\("woff2"\);\s*unicode-range: ([^;]+);/.exec(read('src/styles/tokens.css', web))![1];
    for (const face of faces) assert.equal(/unicode-range: ([^;]+);/.exec(face)![1], range);
    const stack = /--font-sans: ([^;]+);/.exec(read('src/styles/sizes.css', web))![1];
    assert.match(css, /:root \{ font-family: "Lato", /);
    assert.equal(/:root \{ font-family: ([^;]+);/.exec(css)![1], stack);
  });

  it('is on each page, before the page\'s own style, and the page may load it', () => {
    for (const page of PAGES) {
      const html = read(page);
      assert.match(html, /<link rel="stylesheet" href="\.\/lato\.css" \/>\n\s*<link rel="stylesheet"/, page);
      assert.match(/Content-Security-Policy"\s+content="([^"]+)"/.exec(html)![1]!, /font-src 'self'/, page);
    }
    assert.doesNotMatch(read('unavailable.css'), /Inter\b|\b(?:500|600|650)\b(?![^;]*mono)/);
    assert.doesNotMatch(read('starting.css'), /font-family|font-weight/);
  });

  it('text in a screenshot is typed in the font it is drawn in', () => {
    const drawn = /const FONT_FAMILY = '([^']+)'/.exec(read('../src/screenshot/annotations.ts'))![1];
    assert.equal(/\.text-editor \{[^}]*font-family: ([^;]+);/.exec(read('screenshot.css'))![1], drawn);
  });
});
