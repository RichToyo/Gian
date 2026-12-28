/**
 * What nothing uses any more is not kept (v0.8.5): a stylesheet no page loads,
 * a class no source names, a variable nobody reads, a text nobody shows.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';

const files = (root: string, kind: RegExp) => readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => kind.test(file)).map(file => join(root, file));
const read = (file: string) => readFileSync(file, 'utf8');
const sheets = [...files('src', /\.css$/), ...files('../chat-ui/styles', /\.css$/)];
/** Remote Web shows @gian/chat-ui's parts too: what it reads is in use. Its own sheets are not looked through. */
const remoteSheets = files('../remote-web/src', /\.css$/).map(read).join('\n');
const css = new Map(sheets.map(file => [file, read(file).replace(/\/\*[\s\S]*?\*\//g, '')]));
const code = [...files('src', /\.tsx?$/), ...files('../chat-ui/src', /\.tsx?$/), ...files('../desktop/src', /\.ts$/), ...files('../remote-web/src', /\.tsx?$/), 'index.html', 'menubar.html', '../remote-web/index.html'];
const words = code.filter(file => !file.endsWith('i18n/en.ts')).map(read).join('\n');

/** Classes that Monaco, the terminal, the icons, highlight.js and KaTeX set. */
const THEIRS = /^(?:lucide|hljs|katex|xterm|monaco|mtk|view-overlays|margin-view-overlays|current-line)/;

describe('nothing is left over', () => {
  it('every stylesheet is loaded', () => {
    const loaded = new Set<string>();
    const add = (from: string, spec: string) => {
      const file = spec === '@gian/chat-ui/styles.css' ? join('../chat-ui/styles', 'chat-ui.css') : normalize(join(dirname(from), spec));
      if (loaded.has(file) || !existsSync(file)) return;
      loaded.add(file);
      for (const [, next] of read(file).matchAll(/@import\s+(?:url\()?["']([^"']+)["']/g)) add(file, next!);
    };
    for (const file of code) for (const [, spec] of read(file).matchAll(/["']([^"']+\.css)["']/g)) add(file, spec!);
    expect(sheets.filter(file => !loaded.has(file))).toEqual([]);
  });

  it('every class of a stylesheet is named in the app, whole or as the start of one that is put together', () => {
    const named = new Set(words.match(/[A-Za-z_][\w-]*/g));
    const starts = [...new Set([...words.matchAll(/([A-Za-z_][\w-]*-)\$\{/g)].map(([, start]) => start!))];
    const unused = [...css].flatMap(([file, text]) => [...text.replace(/"[^"]*"/g, '').matchAll(/([^{};]+)\{/g)]
      .flatMap(([, selector]) => [...selector!.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)].map(([, name]) => name!))
      .filter(name => !named.has(name) && !THEIRS.test(name) && !starts.some(start => name.startsWith(start)))
      .map(name => `${file} .${name}`));
    expect([...new Set(unused)]).toEqual([]);
  });

  it('every variable that is set is read', () => {
    const all = [...css.values(), remoteSheets, words].join('\n');
    const used = new Set([...all.matchAll(/var\(\s*(--[\w-]+)/g), ...words.matchAll(/(?<![\w-])(--[\w-]+)/g)].map(([, name]) => name!));
    const set = new Set([...css.values()].flatMap(text => [...text.matchAll(/(?<![\w-])(--[\w-]+)\s*:/g)].map(([, name]) => name!)));
    // Monaco reads its own.
    expect([...set].filter(name => !used.has(name) && !name.startsWith('--vscode-'))).toEqual([]);
  });

  it('every colour comes from the theme, but for code and what a page of HTML lies on', () => {
    const own = [...css].filter(([file]) => !/tokens\.css$|\/skins\//.test(file)).flatMap(([file, text]) =>
      [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selector, body]) => body!.split(';')
        // A mask has no colour, only more or less of what it covers; a mix starts at the theme's own.
        .filter(line => !/^\s*(?:-webkit-)?mask/.test(line) && !/color-mix\(in oklab, var\(--[\w-]+\), black/.test(line))
        .filter(line => /#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|oklch|oklab)\((?!\s*from var)|(?<![\w-])(?:white|black|red|green|blue|gray|grey)(?![\w-])/.test(line.replace(/"[^"]*"/g, '')))
        .map(line => `${file.split('/').at(-1)} ${selector!.trim().split('\n').at(-1)} ${line.trim()}`)));
    expect(own.filter(line => !/^chat-ui\.css .*\.hljs-/.test(line) && line !== 'file-editor.css .file-editor .file-html background: #fff')).toEqual([]);
  });

  it('every text is shown somewhere', () => {
    const starts = [...new Set([...words.matchAll(/[`']([\w.]+[.-])(?:\$\{|' ?\+)/g)].map(([, start]) => start!))];
    const said = (key: string) => [`'${key}'`, `"${key}"`, `\`${key}\``].some(quoted => words.includes(quoted));
    // One or many: `count` puts the end on.
    const unused = Object.keys(EN).filter(key => !said(key) && !said(key.replace(/\.(?:one|many)$/, '')) && !starts.some(start => key.startsWith(start)));
    expect(unused).toEqual([]);
  });

  it('every function and value a file hands out is used, by the app or by a test', () => {
    const plain = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
    const own = new Map([...files('src', /\.tsx?$/), ...files('../chat-ui/src', /\.tsx?$/)].map(file => [file, plain(read(file))]));
    const count = new Map<string, number>();
    for (const text of [...own.values(), ...[...files('test', /\.(?:tsx?|mjs)$/), ...files('harness', /\.tsx?$/), ...files('../remote-web/src', /\.tsx?$/), ...files('../remote-web/test', /\.tsx?$/), ...files('../chat-ui/test', /\.tsx?$/)].map(read)]) {
      for (const [name] of text.matchAll(/[A-Za-z_$][\w$]*/g)) count.set(name, (count.get(name) ?? 0) + 1);
    }
    const unused = [...own].flatMap(([file, text]) => [...text.matchAll(/^export\s+(?:async\s+)?(?:function|const|class)\s+([A-Za-z_$][\w$]*)/gm)]
      .filter(([, name]) => count.get(name!) === 1).map(([, name]) => `${file} ${name}`));
    expect(unused).toEqual([]);
  });
});
