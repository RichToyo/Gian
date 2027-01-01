import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { windowTitle } from '../src/window-title.js';

const title = (name: unknown) => windowTitle(name, 'Gian');

describe('what a window is called', () => {
  it('is the name of what it shows, and nothing else', () => {
    for (const name of ['#build', 'Tidy the importer', 'R&D & more', '-', 'Αθήνα 👩‍👩‍👧', 'می‌خواهم', 'x'.repeat(80)]) assert.equal(title(name), name);
  });

  it('is the app’s own name where there is none', () => {
    for (const name of [null, undefined, '', '  \n\t ', '\u200B\u202E\uFEFF', '\u200D', '\uD800', 7, {}, ['#build'], { toString: () => '#build' }]) assert.equal(title(name), 'Gian', JSON.stringify(name));
  });

  it('has the sign of an app that isn’t the ordinary Gian', () => {
    assert.equal(windowTitle('#build', 'GianDev · Dev'), '#build · GianDev · Dev');
    assert.equal(windowTitle('\n', 'GianDev · Dev'), 'GianDev · Dev');
  });

  it('is one line, whatever somebody called their channel', () => {
    assert.equal(title(' Pay\r\nroll\u2028now\u0000\u0085\t \u001Bdone '), 'Pay roll now done');
    // Written from right to left it would read "exe.jpg".
    assert.equal(title('\u202Egpj.exe\u202C \u2066a\u2069\u200Fb\u061C\u00ADc\u{E0041}'), 'gpj.exe abc');
    assert.equal(title('a\uDC00b'), 'a b');
  });

  it('is short, and no letter of it is cut in two', () => {
    assert.equal(title(`${'x'.repeat(70)} ${'y'.repeat(5_000)}`), `${'x'.repeat(70)} ${'y'.repeat(8)}…`);
    assert.equal(title(`${'x'.repeat(78)} yy`), `${'x'.repeat(78)}…`, 'no space before the dots');
    assert.equal(title(`${'x'.repeat(75)}👩‍👩‍👧 and more`), `${'x'.repeat(75)}…`);
    assert.equal(title(`e${'\u0301'.repeat(5_000)}`), 'Gian', 'a heap of accents on one letter');
    assert.ok(title('👩‍👩‍👧'.repeat(2_000)).length <= 80);
  });
});

// main.ts needs a real Electron. That it does so there, the walk through the app shows.
describe('where it is set', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  it('only by the window’s own page, over the entry that asks who is calling', () => {
    assert.match(main, /gianIpc\.on\('desktop:windows:report', \(\{ gian, window \}[^}]+const title = windowTitle\(name, displayName\);\s+if \(window\.getTitle\(\) !== title\) window\.setTitle\(title\)/);
    assert.match(main, /'page-title-updated', event => \{ event\.preventDefault\(\); \}/);
  });
  it('and gone with the page', () => {
    assert.match(main, /window\.webContents\.on\('did-navigate', \(\) => \{ window\.setTitle\(displayName\); \}\);/);
    assert.equal(main.match(/\.setTitle\(/g)?.length, 2, 'and nowhere else');
  });
  it('macOS lists Gian’s windows in the Window menu, and not its panels', () => {
    assert.match(main, /role: 'window',\s+submenu: \[/);
    assert.match(main, /function createScreenshotWindow[^}]+window\.excludedFromShownWindowsMenu = true;/);
    assert.match(readFileSync(new URL('../src/menubar-controller.ts', import.meta.url), 'utf8'), /panel\.excludedFromShownWindowsMenu = true;/);
  });
});
