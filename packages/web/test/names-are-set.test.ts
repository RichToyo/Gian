/**
 * A declaration that reads a name nobody set is void: the colour, the time or
 * the ring is gone, and nothing says so. Each app loads its own choice of the
 * shared sheets, so each has to set every name they read (v0.8.5).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(file, 'utf8');
const plain = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '');
const SHARED: Record<string, string> = { '@gian/chat-ui/styles.css': '../chat-ui/styles/chat-ui.css', '@gian/chat-ui': '../chat-ui/src/index.ts' };

/** The file an import of `from` means, or nothing (a package, not a file of ours). */
function fileOf(from: string, spec: string): string | undefined {
  if (SHARED[spec]) return SHARED[spec];
  if (!spec.startsWith('.')) return undefined;
  const path = normalize(join(dirname(from), spec)), stem = path.replace(/\.js$/, '');
  return [path, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`].find(file => /\.(?:css|js|tsx?)$/.test(file) && existsSync(file));
}

/** Everything an app loads, from the file it starts with. */
function loadedBy(start: string): { css: string; code: string } {
  const files = new Set<string>(), next = [start];
  for (let file = next.pop(); file; file = next.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    for (const [, spec] of plain(read(file)).matchAll(/(?:from|import|import\(|href=|src=|url\()\s*["']([^"']+)["']/g)) {
      const found = fileOf(file, spec!);
      if (found) next.push(found);
    }
  }
  const text = (kind: RegExp) => [...files].filter(file => kind.test(file)).map(file => plain(read(file))).join('\n');
  return { css: text(/\.css$/), code: text(/\.(?:tsx?|js|html)$/) };
}

const APPS = {
  'Gian Web': 'src/main.tsx',
  'the menu bar': 'src/menubar/main.tsx',
  'Remote Web': '../remote-web/src/main.tsx',
  'the page of a starting Host': '../desktop/renderer/starting.html',
  'the page of a Host that is away': '../desktop/renderer/unavailable.html',
  'the screenshot': '../desktop/renderer/screenshot.html',
  'a pinned screenshot': '../desktop/renderer/screenshot-pin.html',
};

describe('every name a sheet reads is set', () => {
  for (const [app, start] of Object.entries(APPS)) {
    it(`in ${app}`, () => {
      const { css, code } = loadedBy(start);
      expect(css.length).toBeGreaterThan(500);
      const set = new Set([...css.matchAll(/(?<![\w-])(--[\w-]+)\s*:/g), ...code.matchAll(/["'`](--[\w-]+)["'`]/g)].map(([, name]) => name!));
      const asked = new Set([...css.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].map(([, name]) => name!));
      expect([...asked].filter(name => !set.has(name)).sort()).toEqual([]);
    });
  }

  it('Remote Web marks a picture and shades a day as Gian Web does', () => {
    const value = (file: string, name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(plain(read(file)))?.[1];
    for (const name of ['--pic-ink', '--pic-mark', '--shade-box']) {
      expect(value('../remote-web/src/styles/tokens.css', name), name).toBe(value('src/styles/tokens.css', name));
    }
  });

  it('Remote Web moves as Gian Web does, and stands still with Reduce Motion', () => {
    const REDUCED = '@media (prefers-reduced-motion: reduce)';
    const values = (text: string) => Object.fromEntries([...text.matchAll(/(--(?:time|ease-control)[\w-]*):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!]));
    const [always, still] = plain(read('src/styles/sizes.css')).split(REDUCED).map(values) as [Record<string, string>, Record<string, string>];
    const [here, stillHere] = plain(read('../remote-web/src/styles/tokens.css')).split(REDUCED).map(values) as [Record<string, string>, Record<string, string>];
    expect(Object.keys(here)).toContain('--time-work');
    expect(always).toMatchObject(here);
    expect(still).toMatchObject(stillHere);
    expect(Object.keys(stillHere)).toEqual(Object.keys(here).filter(name => name.startsWith('--time')));
  });
});
