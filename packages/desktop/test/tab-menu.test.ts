import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../../web/src/desktop-bridge.ts', import.meta.url), 'utf8');
/** The tab actions a source declares. */
const declared = (source: string) => [...source.match(/type: 'tab'; action: ([^}]+)/)![1]!.matchAll(/'(\w+)'/g)].map(match => match[1]).sort();

// With one tab there is no row of tabs, so the menu bar has to offer all of it.
test('the menu bar has one entry for every tab action the page knows', () => {
  const entries = [...main.matchAll(/\btab\('[^']+', '(\w+)'\)/g)].map(match => match[1]).sort();
  assert.deepEqual(entries, declared(main));
  assert.deepEqual(declared(page), declared(main));
});

// The page has the shortcuts, which can be changed there: the menu names only the fixed ones.
test('New Tab and Reopen Closed Tab show their shortcuts and do not take them from the page', () => {
  assert.match(main, /tab\('New Tab', 'new'\), accelerator: 'CmdOrCtrl\+T', registerAccelerator: false/);
  assert.match(main, /tab\('Reopen Closed Tab', 'reopen'\), accelerator: 'CmdOrCtrl\+Shift\+T', registerAccelerator: false/);
  // Nothing else in the menu bar has either of them.
  assert.deepEqual([...main.matchAll(/accelerator: '(CmdOrCtrl\+(?:Shift\+)?T)'/g)].map(match => match[1]), ['CmdOrCtrl+T', 'CmdOrCtrl+Shift+T']);
});
