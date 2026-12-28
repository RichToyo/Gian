// The right pane of a page is a pane of the same box (v0.8.4; it was an inset
// rounded card) and stands under the page's head and tabs (v0.8.5): one line
// on its left, no margin, corner or ring.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/styles/right-pane.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({ selector: selectors!.trim(), body: body! }));
const rule = (selector: string) => rules.find(item => item.selector === selector)?.body ?? null;
const decl = (body: string, property: string) => new RegExp(`(^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body)?.[2]?.trim().replace(/\s+/g, ' ') ?? null;

describe('the right pane’s frame', () => {
  const side = rule('.right-pane')!;
  it('is no card: a line on its left and nothing else', () => {
    expect(decl(side, 'border-left')).toBe('var(--frame-line) solid var(--hairline)');
    for (const property of ['margin', 'border-radius', 'border', 'box-shadow']) expect(decl(side, property), property).toBeNull();
    expect(decl(side, 'background')).toBe('var(--surface)');
  });
  it('is exactly as wide as its drag handle says', () => {
    expect(decl(side, 'width')).toBe('var(--right-pane-w, 40%)');
    expect(decl(side, 'box-sizing')).toBe('border-box');
  });
  it('covering, it fills the place of the messages, with no line of its own', () => {
    const over = rule('.right-pane:not([data-form="beside"])')!;
    expect(['position', 'inset', 'width', 'border-left'].map(property => decl(over, property))).toEqual(['absolute', '0', 'auto', '0']);
    // What it covers keeps its box, so its place, and is neither seen nor reached.
    expect(decl(rule('.right-pane-covered')!, 'visibility')).toBe('hidden');
  });
  it('its head is as high as the page’s, and its title 15 at 900', () => {
    expect(decl(rule('.right-pane-head')!, 'height')).toBe('var(--head-h)');
    expect(decl(rule('.right-pane-title')!, 'font')).toBe('var(--fw-black) var(--fs-text)/var(--lh-text) var(--font-sans)');
  });
});
