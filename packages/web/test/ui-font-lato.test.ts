// The UI font is Lato (v0.8.4): bundled, loaded with the page, in the three
// weights it has. JetBrains Mono stays the code face, and nothing loads or
// names Instrument Sans any more.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_FONT_FAMILY_STACKS } from '@gian/shared';
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';

const root = join(__dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const plain = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, '');
const SYSTEM = '-apple-system, BlinkMacSystemFont, "SF Pro Text", ui-sans-serif, system-ui, sans-serif';
const FACES = [...plain('src/styles/tokens.css').matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body]) => {
  const value = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(body!)?.[1]?.trim() ?? '';
  return { family: value('font-family'), style: value('font-style'), weight: value('font-weight'), display: value('font-display'), file: /url\("([^"]+)"\)/.exec(value('src'))![1]!, range: value('unicode-range') };
});
const LATO = FACES.filter(face => face.family === '"Lato"');
const covers = (range: string, character: string) => range.split(',').some(part => {
  const [from, to = from] = part.trim().replace(/^U\+/, '').split('-').map(hex => parseInt(hex, 16));
  return character.codePointAt(0)! >= from! && character.codePointAt(0)! <= to!;
});

describe('the UI font', () => {
  it('is Lato, then the system font; code stays JetBrains Mono', () => {
    expect(read('src/styles/sizes.css')).toContain(`--font-sans: "Lato", ${SYSTEM};`);
    expect(read('src/styles/tokens.css')).toMatch(/--font-mono: "JetBrains Mono",/);
  });

  it('comes from the app itself, unmodified and with its licence', () => {
    // latofonts.com, Lato2OFLWeb.zip, version 2.015 (OFL.txt with this repo's line ends).
    const files = readdirSync(join(root, 'public/fonts/lato')).sort();
    const sums = Object.fromEntries(files.map(name => [name, createHash('sha256').update(readFileSync(join(root, 'public/fonts/lato', name))).digest('hex').slice(0, 16)]));
    expect(sums).toEqual({
      'Lato-Black.woff2': '34bb46634d07ac57',
      'Lato-Bold.woff2': 'ae88fc0d7a961832',
      'Lato-BoldItalic.woff2': 'c0916a33340d063f',
      'Lato-Italic.woff2': '4465765f2f6eddcd',
      'Lato-Regular.woff2': '983b0caf336e8542',
      'LatoLatin-Black.woff2': 'e2c997abb38ede22',
      'LatoLatin-Bold.woff2': '276401632a998400',
      'LatoLatin-BoldItalic.woff2': '7836ce59bd4d5c17',
      'LatoLatin-Italic.woff2': '23d062b46761d214',
      'LatoLatin-Regular.woff2': 'ddd4ef7f97f4361b',
      'OFL.txt': '636351bc82f621d9',
    });
    expect(read('public/fonts/lato/OFL.txt')).toMatch(/with Reserved Font Name Lato[\s\S]*SIL OPEN FONT LICENSE Version 1\.1/);
    expect(LATO.map(face => face.file.replace('/fonts/lato/', '')).sort()).toEqual(files.filter(name => name.endsWith('.woff2')));
    for (const face of FACES) expect(face.file).toMatch(/^\/fonts\//);
  });

  it('loads with the page, so no other font shows first', () => {
    for (const page of ['index.html', 'menubar.html']) {
      const files = [...read(page).matchAll(/<link rel="preload" href="([^"]+)" as="font" type="font\/woff2" crossorigin \/>/g)].map(match => match[1]);
      expect(files, page).toEqual(['/fonts/lato/LatoLatin-Regular.woff2', '/fonts/lato/LatoLatin-Bold.woff2']);
    }
    for (const face of LATO) expect(face.display, face.file).toBe('block');
  });

  it('is for Latin only, and one file has each character', () => {
    for (const [style, weight] of [['normal', '400'], ['normal', '700'], ['normal', '900'], ['italic', '400'], ['italic', '700 900']]) {
      const ranges = LATO.filter(face => face.style === style && face.weight === weight).map(face => face.range);
      expect(ranges, `${style} ${weight}`).toHaveLength(2);
      const files = (character: string) => ranges.filter(range => covers(range, character)).length;
      for (const character of ['A', '0', ' ', '\u00e9', '\u0142', '\u2019', '\u2026', '\u20ac', '\u1ec7', '\u01b0']) expect(files(character), character).toBe(1);
      // Greek, Cyrillic, arrows, the ideographs, kana, Hangul and emoji.
      for (const code of [0x3b1, 0x3a9, 0x3bc, 0x434, 0x2192, 0x4e00, 0x3042, 0xac00, 0x3002, 0xff0c, 0x1f600, 0xf8ff]) expect(files(String.fromCodePoint(code)), code.toString(16)).toBe(0);
    }
  });

  it('no longer bundles, preloads or names Instrument Sans', () => {
    const styles = readdirSync(join(root, 'src/styles')).filter(name => name.endsWith('.css'));
    for (const name of styles) expect(read(`src/styles/${name}`), name).not.toMatch(/Instrument Sans|instrument-sans/);
    expect(read('index.html')).not.toMatch(/instrument-sans/);
    expect(readdirSync(join(root, 'public/fonts'))).not.toContain('instrument-sans');
  });
});

describe('its weights', () => {
  const sheets = ['src/styles', 'src/styles/skins', 'src/menubar', '../chat-ui/styles'].flatMap(dir => readdirSync(join(root, dir)).filter(name => name.endsWith('.css')).map(name => `${dir}/${name}`));

  it('are 400, 700 and 900: no style asks for one it does not have', () => {
    expect(sheets.length).toBeGreaterThan(50);
    const other: string[] = [];
    for (const sheet of sheets) {
      for (const [, selector, body] of plain(sheet).matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
        // The code font has every weight.
        if (selector!.includes('@font-face') || (/var\(--font-mono\)/.test(body!) && !/--fw-/.test(body!))) continue;
        for (const [text, weight] of body!.matchAll(/(?:font-weight:\s*|(?<![\w-])font:\s*(?:italic\s+)?|--fw-[\w-]+:\s*)(\d{3})\b/g)) {
          if (!['400', '700', '900'].includes(weight!)) other.push(`${sheet} ${selector!.trim()} ${text}`);
        }
      }
    }
    expect(other).toEqual([]);
  });
});

describe('the Chat font', () => {
  it('nothing chosen is Lato; the font of macOS is a choice of its own', () => {
    expect(EN['settings.chat.font.system']).toBe('Lato (default)');
    expect(EN['settings.chat.font.macos']).toBe('macOS system font');
    expect(CHAT_FONT_FAMILY_STACKS.macos).toBe(SYSTEM);
    expect(Object.keys(CHAT_FONT_FAMILY_STACKS)).toEqual(['system', 'macos', 'manrope', 'serif', 'mono']);
  });

  it('the default follows --font-sans, and the shared stack names the same faces', () => {
    expect(read('src/App.tsx')).toContain("displayConfig.chat_font_family === 'system' ? 'var(--font-sans)'");
    expect(CHAT_FONT_FAMILY_STACKS.system).toBe(/--font-sans:\s*([^;]+);/.exec(read('src/styles/sizes.css'))?.[1]?.trim());
  });
});
