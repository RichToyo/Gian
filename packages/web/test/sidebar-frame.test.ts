// The conversation's Status pane beside the conversation is a pane of the same
// box, as the PanelSideDrawer is (v0.8.4; it was an inset rounded card): one
// line on its left, no margin, corner or ring. A narrow window's floating pane
// keeps its own frame.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/styles/conversations.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({ selector: selectors!.trim(), body: body! }));
const rule = (selector: string) => rules.find(item => item.selector === selector)?.body ?? null;
const decl = (body: string, property: string) => new RegExp(`(^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body)?.[2]?.trim().replace(/\s+/g, ' ') ?? null;

describe('the right sidebar’s frame', () => {
  const side = rule('.cv-pane')!;
  it('is no card: a line on its left and nothing else', () => {
    expect(rule('.cv-pane:not([data-mode="float"])')).toBeNull();
    expect(decl(side, 'box-shadow')).toBe('inset 1px 0 0 var(--hairline)');
    for (const property of ['margin', 'border-radius', 'border']) expect(decl(side, property), property).toBeNull();
    expect(decl(side, 'background')).toBe('var(--surface)');
  });
  it('is exactly --cv-pane-width wide, where the drag handle is', () => {
    expect(decl(side, 'width')).toBe('var(--cv-pane-width, 380px)');
  });
  it('the floating pane keeps its frame', () => {
    expect(decl(rule('.cv-pane[data-mode="float"]')!, 'border-radius')).toBe('var(--r-3)');
  });
});
