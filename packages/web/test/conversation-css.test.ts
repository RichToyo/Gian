// 0.7.3 regressions guarded for the 0.7.4 conversation views (fix on
// codex/fix-073-font-hover): the .cv-* chat containers follow the chat font
// size setting (--chat-zone-scale) through the type tokens, and hovering
// never changes layout (a hover only toggles visibility/opacity/colors).
// The rendered check (computed sizes at two settings, 0px hover delta) is
// harness/check-conversation-layout.mjs.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Tests run from packages/web (as the other stylesheet tests).
const read = (name: string) => readFileSync(`src/styles/${name}`, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');
const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));
const CONTAINERS = ['.cv-col', '.cv-pane', '.cv-threads'];

describe('conversation typography follows the chat font size', () => {
  const tokens = rules(read('tokens.css'));

  it('declares the type tokens on the .cv-* chat containers', () => {
    const typeScale = tokens.find(rule => rule.body.includes('--fz-13: calc(14px * var(--zone-scale, 1))'))!;
    for (const container of CONTAINERS) expect(typeScale.selector.split(',').map(part => part.trim())).toContain(container);
  });

  it('drives their --zone-scale from --chat-zone-scale', () => {
    const chat = tokens.filter(rule => /--zone-scale:\s*var\(--chat-zone-scale/.test(rule.body))
      .flatMap(rule => rule.selector.split(',').map(part => part.trim()));
    for (const container of CONTAINERS) expect(chat).toContain(container);
  });

  it('gives the containers a chat-scaled base size for text without its own token', () => {
    const base = rules(read('conversations.css')).find(rule => rule.selector === CONTAINERS.join(', '))!;
    expect(base.body).toMatch(/font-size:\s*var\(--fz-13\)/);
  });

  it('uses type tokens, never fixed px, for every font size in conversations.css', () => {
    const fixed = rules(read('conversations.css'))
      .filter(rule => /font(-size)?\s*:[^;]*\d(\.\d+)?px/.test(rule.body))
      .map(rule => rule.selector);
    expect(fixed).toEqual([]);
  });
});

describe('sidebar filters stay on one row', () => {
  const css = rules(read('conversations.css'));
  const rule = (selector: string) => css.find(item => item.selector === selector)!.body;

  it('never wraps the row; it scrolls sideways when the chips cannot fit', () => {
    expect(rule('.cv-filters')).toMatch(/flex-wrap:\s*nowrap/);
    expect(rule('.cv-filters')).toMatch(/overflow-x:\s*auto/);
  });

  it('keeps every chip whole: no shrinking, no wrapped or clipped label, a usable target', () => {
    const chip = rule('.cv-filter');
    expect(chip).toMatch(/flex:\s*none/);
    expect(chip).toMatch(/white-space:\s*nowrap/);
    expect(chip).not.toMatch(/text-overflow|overflow:\s*hidden/);
    expect(Number(chip.match(/height:\s*(\d+)px/)![1])).toBeGreaterThanOrEqual(24);
  });
});

describe('DM presence dots', () => {
  const css = rules(read('conversations.css'));
  const rule = (selector: string) => css.find(item => item.selector.split(',').map(part => part.trim()).includes(selector))!.body;

  it('shows active idle and working bots as solid green', () => {
    for (const state of ['idle', 'working']) {
      const body = rule(`.cv-presence[data-presence="${state}"]`);
      expect(body).toMatch(/background:\s*var\(--ok\)/);
      expect(body).not.toMatch(/inset/);
    }
  });

  it('shows paused and offline bots as hollow grey', () => {
    for (const state of ['paused', 'offline']) {
      const body = rule(`.cv-presence[data-presence="${state}"]`);
      expect(body).toMatch(/background:\s*var\(--surface-3\)/);
      expect(body).toMatch(/inset 0 0 0 1\.6px var\(--hairline-2\)/);
    }
  });
});

describe('hovering a conversation row never moves the layout', () => {
  it('changes no display, size, spacing or position on :hover / :focus-within', () => {
    const layout = /(^|;|\s)(display|width|height|min-width|min-height|max-width|margin[\w-]*|padding[\w-]*|position|font-size|font-weight|gap|border(-width)?|flex[\w-]*)\s*:/;
    const moving = rules(read('conversations.css'))
      .filter(rule => /:hover|:focus-within/.test(rule.selector) && layout.test(rule.body))
      .map(rule => rule.selector);
    expect(moving).toEqual([]);
  });

  it('keeps the thread hint in the row at rest (hidden, not removed)', () => {
    const css = rules(read('conversations.css'));
    const hint = css.find(rule => rule.selector === '.cv-tl-go')!;
    expect(hint.body).toMatch(/visibility:\s*hidden/);
    expect(hint.body).not.toMatch(/display:\s*none/);
  });
});
