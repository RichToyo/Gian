// R-UI2 cut down (owner 2026-12-09): the conversation's right sidebar (a
// thread or Status) takes the mockup's inset rounded panel frame — 10px in
// from the main panel's top, right and bottom, rounded, a hairline ring and
// no vertical divider — and nothing inside changes. Its outer footprint is
// still --cv-pane-width, so the drag handle (right: var(--cv-pane-width))
// stays on its edge. A narrow window's floating pane keeps its own frame.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/styles/conversations.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({ selectors: selectors!.split(',').map(part => part.trim()), body: body! }));
/** The rule for exactly this selector (else one listing it among others). */
const rule = (selector: string) => (rules.find(item => item.selectors.length === 1 && item.selectors[0] === selector)
  ?? rules.find(item => item.selectors.includes(selector)))?.body ?? null;
const decl = (body: string, property: string) => new RegExp(`(^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body)?.[2]?.trim() ?? null;

describe('the right sidebar’s frame', () => {
  const side = rule('.cv-pane:not([data-mode="float"])')!;
  it('is an inset rounded panel with a hairline ring, no divider', () => {
    expect(decl(side, 'margin')).toBe('10px 10px 10px 0');
    expect(decl(side, 'border-radius')).toBe('var(--r-4)');
    expect(decl(side, 'box-shadow')).toBe('inset 0 0 0 1px var(--hairline-2)');
    expect(decl(side, 'overflow')).toBe('hidden');
  });
  it('keeps its outer footprint at --cv-pane-width (the drag handle’s edge)', () => {
    expect(decl(side, 'width')).toBe('calc(var(--cv-pane-width, 380px) - 10px)');
  });
  it('changes nothing inside: the same background; the floating pane as before', () => {
    expect(decl(rule('.cv-pane')!, 'background')).toBe('var(--surface)');
    expect(decl(side, 'background')).toBeNull();
    expect(decl(rule('.cv-pane[data-mode="float"]')!, 'border-radius')).toBe('var(--r-3)');
  });
});
