// @vitest-environment node
import { describe, expect, it } from 'vitest';
import config, { FONT_FILE } from '../vite.config';

// The Remote Server serves Remote Web under `font-src 'self'`; a font
// inlined as a data: URL would be blocked, so fonts must never be inlined.
describe('Remote Web font assets', () => {
  const limit = config.build?.assetsInlineLimit;

  it('never inlines a font file', () => {
    expect(typeof limit).toBe('function');
    const decide = limit as (file: string, content: Buffer) => boolean | undefined;
    for (const file of [
      '/x/node_modules/katex/dist/fonts/KaTeX_Size3-Regular.woff2',
      '/x/a.woff',
      '/x/a.ttf?v=1',
    ]) {
      expect(decide(file, Buffer.alloc(10))).toBe(false);
    }
  });

  it('keeps the default threshold for other assets', () => {
    const decide = limit as (file: string, content: Buffer) => boolean | undefined;
    expect(decide('/x/icon.svg', Buffer.alloc(10))).toBeUndefined();
    expect(FONT_FILE.test('/x/icon.svg')).toBe(false);
  });
});
