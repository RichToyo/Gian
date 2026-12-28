// The pages that open without the Host can't load the web app's styles, so
// renderer/look.css has a copy of the values they use (v0.8.5). This keeps it one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const look = read('../renderer/look.css');
const styles = '../../web/src/styles/';
const values = (css: string) => new Map([...css.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(match => [match[1]!, match[2]!] as const));
const skin = (name: string) => values(new RegExp(`body\\[data-skin="${name}"\\][^{]*\\{([^}]*)\\}`).exec(read(`${styles}skins/skins.css`))![1]!);
const [light, dark] = look.split('@media (prefers-color-scheme: dark)').map(part => values(part!.split('[hidden]')[0]!)) as [Map<string, string>, Map<string, string>];
const own = /^tip-(?:bg|text|edge)$/;

describe('the look of the desktop pages', () => {
  it('has the default skin\'s colors, light and dark', () => {
    const [lightSkin, darkSkin] = [skin('default-light'), skin('default-dark')];
    const colors = [...dark.keys()].filter(name => !own.test(name));
    assert.ok(colors.length > 10);
    for (const name of colors) {
      assert.equal(light.get(name), lightSkin.get(name), `--${name}, light`);
      assert.equal(dark.get(name), darkSkin.get(name), `--${name}, dark`);
    }
  });

  it('has the app\'s sizes and times, and stands still with Reduce Motion as it does', () => {
    const REDUCED = '@media (prefers-reduced-motion: reduce)';
    const [sizes, still] = read(`${styles}sizes.css`).split(REDUCED).map(values) as [Map<string, string>, Map<string, string>];
    const stillHere = values(look.split(REDUCED)[1]!.split('}')[0]!);
    assert.deepEqual([...stillHere.keys()], [...light.keys()].filter(name => name.startsWith('time-')));
    for (const [name, value] of stillHere) assert.equal(value, still.get(name), `--${name}, still`);
    const names = [...light.keys()].filter(name => !dark.has(name));
    assert.ok(names.length > 10);
    for (const name of names) assert.equal(light.get(name), sizes.get(name), `--${name}`);
  });

  it('has the app\'s tooltip', () => {
    const tip = /\.ui-tip \{([^}]*)\}/.exec(read(`${styles}controls.css`))![1]!;
    const inDark = /body\[data-theme="dark"\] \.ui-tip \{([^}]*)\}/.exec(read(`${styles}controls.css`))![1]!;
    assert.equal(light.get('tip-bg'), values(tip).get('tip-bg'));
    assert.equal(dark.get('tip-bg'), values(inDark).get('tip-bg'));
    // Its shade is a name of tokens.css, which may read another one there.
    const shades = values(read(`${styles}tokens.css`));
    const plain = (value: string): string => value.replace(/var\(--([\w-]+)\)/g, (_, name: string) => plain(shades.get(name)!));
    const edge = (rule: string) => plain(/filter: ([^;]+);/.exec(rule)![1]!);
    assert.equal(light.get('tip-edge'), edge(tip));
    assert.equal(dark.get('tip-edge'), edge(inDark));
    const waits = (code: string) => ['DELAY', 'WARM'].map(name => new RegExp(`(?:TIP_)?${name} = (\\d+)`).exec(code)![1]);
    assert.deepEqual(waits(read('../renderer/tip.js')), waits(read('../../web/src/ui/Tooltip.tsx')));
  });

  it('is on each page after the font, and brings nothing no page uses', () => {
    const pages = ['screenshot', 'starting', 'unavailable'];
    for (const page of pages) {
      assert.match(read(`../renderer/${page}.html`), /href="\.\/lato\.css" \/>\n\s*<link rel="stylesheet" href="\.\/look\.css" \/>\n\s*<link rel="stylesheet"/, page);
    }
    const css = [look, ...pages.map(page => read(`../renderer/${page}.css`))].join('\n');
    for (const name of light.keys()) assert.ok(css.includes(`var(--${name}`), `--${name}`);
  });
});
