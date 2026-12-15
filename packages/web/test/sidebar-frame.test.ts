// 0.8 UI v2 (owner-confirmed, supersedes the flush split): the
// conversation's legacy right sidebar (Status) sits beside the conversation
// as the same inset rounded card as the unified PanelSideDrawer -- a white
// margin on its top, right and bottom, rounded corners and a hairline ring,
// no seam line. Its outer footprint stays exactly --cv-pane-width, so the
// invisible drag handle (right: var(--cv-pane-width)) sits on its left edge.
// A narrow window's floating pane keeps its own frame.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/styles/conversations.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({ selectors: selectors!.split(',').map(part => part.trim()), body: body! }));
/** The rule for exactly this selector (else one listing it among others). */
const rule = (selector: string) => (rules.find(item => item.selectors.length === 1 && item.selectors[0] === selector)
  ?? rules.find(item => item.selectors.includes(selector)))?.body ?? null;
const decl = (body: string, property: string) => new RegExp(`(^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body)?.[2]?.trim().replace(/\s+/g, ' ') ?? null;

describe('the right sidebar’s frame', () => {
  const side = rule('.cv-pane:not([data-mode="float"])')!;
  it('is an inset rounded card: white margin, radius, hairline ring, no seam line', () => {
    expect(decl(side, 'margin')).toBe('var(--psd-inset, 8px) var(--psd-inset, 8px) var(--psd-inset, 8px) 0');
    expect(decl(side, 'border-radius')).toBe('var(--psd-radius, 16px)');
    expect(decl(side, 'box-shadow')).toBe('inset 0 0 0 1px var(--hairline-2)');
    expect(decl(side, 'border-left')).toBeNull();
    expect(decl(side, 'overflow')).toBe('hidden');
  });
  it('keeps its outer footprint at exactly --cv-pane-width (the drag handle’s edge)', () => {
    expect(decl(side, 'width')).toBe('calc(var(--cv-pane-width, 380px) - var(--psd-inset, 8px))');
    expect(decl(side, 'box-sizing')).toBe('border-box');
  });
  it('changes nothing inside: the same background; the floating pane as before', () => {
    expect(decl(rule('.cv-pane')!, 'background')).toBe('var(--surface)');
    expect(decl(side, 'background')).toBeNull();
    expect(decl(rule('.cv-pane[data-mode="float"]')!, 'border-radius')).toBe('var(--r-3)');
  });
});
