// v0.8.2 WS-7 (owner decision 2026-12-21): the UI font is the platform's
// system stack; JetBrains Mono stays the code face, and nothing loads or
// names Instrument Sans any more (the Chat picker's default is "System").
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_FONT_FAMILY_STACKS } from '@gian/shared';
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';

const root = join(__dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('UI font (WS-7)', () => {
  it('uses the native system stack for --font-sans and keeps JetBrains Mono for --font-mono', () => {
    const tokens = read('src/styles/tokens.css');
    expect(tokens).toContain('--font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", ui-sans-serif, system-ui, sans-serif;');
    expect(tokens).toMatch(/--font-mono: "JetBrains Mono",/);
  });

  it('no longer bundles, preloads or names Instrument Sans', () => {
    const styles = readdirSync(join(root, 'src/styles')).filter(name => name.endsWith('.css'));
    for (const name of styles) expect(read(`src/styles/${name}`), name).not.toMatch(/Instrument Sans|instrument-sans/);
    expect(read('index.html')).not.toMatch(/instrument-sans/);
    expect(readdirSync(join(root, 'public/fonts'))).not.toContain('instrument-sans');
    expect(EN['settings.chat.font.system']).toBe('System (default)');
  });

  it('the Chat font default follows --font-sans, and the shared system stack names the same faces', () => {
    expect(read('src/App.tsx')).toContain("displayConfig.chat_font_family === 'system' ? 'var(--font-sans)'");
    const fontSans = /--font-sans:\s*([^;]+);/.exec(read('src/styles/tokens.css'))?.[1]?.trim();
    expect(fontSans).toBeTruthy();
    expect(CHAT_FONT_FAMILY_STACKS.system).toBe(fontSans);
  });
});
