/** Where a menu, a submenu and a tooltip go (v0.8.5): beside their anchor, inside the window. */
import { describe, expect, it } from 'vitest';
import { besideAt, dropAt, offPage, pointBox } from '../src/ui/place.js';

const ROOM = { width: 1000, height: 700 };
const button = (left: number, top: number, width = 100, height = 28) => ({ left, top, right: left + width, bottom: top + height });
const MENU = { width: 300, height: 400 };

describe('under or over the anchor', () => {
  it('starts or ends with it, or has it in the middle', () => {
    expect(dropAt(button(200, 100), MENU, ROOM)).toEqual({ left: 200, top: 132, side: 'below' });
    expect(dropAt(button(500, 100), MENU, ROOM, { align: 'end' })).toEqual({ left: 300, top: 132, side: 'below' });
    expect(dropAt(button(500, 100), MENU, ROOM, { align: 'center' })).toEqual({ left: 400, top: 132, side: 'below' });
  });

  it('goes to the other side when it does not fit, and stays when that has even less room', () => {
    expect(dropAt(button(200, 600), MENU, ROOM)).toEqual({ left: 200, top: 196, side: 'above' });
    expect(dropAt(button(200, 100), MENU, ROOM, { side: 'above' })).toEqual({ left: 200, top: 132, side: 'below' });
    expect(dropAt(button(200, 500), { width: 300, height: 480 }, ROOM, { side: 'above' })).toMatchObject({ side: 'above', top: 16 });
    expect(dropAt(button(200, 300), { width: 300, height: 690 }, ROOM)).toMatchObject({ side: 'below', top: 8 });
  });

  it('keeps 8 px to every edge of the window', () => {
    expect(dropAt(button(950, 100, 40), MENU, ROOM).left).toBe(692);
    expect(dropAt(button(20, 100, 40), MENU, ROOM, { align: 'end' }).left).toBe(8);
    expect(dropAt(pointBox(995, 695), MENU, ROOM, { gap: 0 })).toEqual({ left: 692, top: 292, side: 'above' });
  });
});

describe('beside a box', () => {
  it('is on its right, or on its left when there is no room', () => {
    expect(besideAt(button(100, 100, 300), { width: 240, height: 200 }, ROOM, { overlap: 2 })).toEqual({ left: 398, top: 100, side: 'right' });
    expect(besideAt(button(600, 100, 300), { width: 240, height: 200 }, ROOM, { overlap: 2 })).toEqual({ left: 362, top: 100, side: 'left' });
    // No room on either side: over the item rather than out of the window.
    expect(besideAt(button(100, 100, 850), { width: 240, height: 200 }, ROOM)).toMatchObject({ left: 752, side: 'right' });
  });

  it('goes up as far as it needs', () => {
    expect(besideAt(button(100, 600, 300), { width: 240, height: 200 }, ROOM).top).toBe(492);
  });
});

describe('off the Browser page', () => {
  const page = { left: 600, top: 130, right: 1000, bottom: 700 };
  const tip = { width: 200, height: 32 };
  it('to the left of it for what is on its left, up for what is above it', () => {
    expect(offPage({ left: 480, top: 500 }, tip, button(560, 540, 28), page, ROOM)).toEqual({ left: 400, top: 500 });
    expect(offPage({ left: 700, top: 104 }, tip, button(750, 70, 100, 26), page, ROOM)).toEqual({ left: 700, top: 98 });
  });

  it('stays where it does not touch it, for what is over the page itself, and where a push would put it out of the window', () => {
    for (const place of [{ left: 400, top: 500 }, { left: 700, top: 98 }]) expect(offPage(place, tip, button(560, 540, 28), page, ROOM)).toBe(place);
    const over = { left: 700, top: 120 };
    expect(offPage(over, tip, button(750, 200), page, ROOM)).toBe(over);
    const narrow = { left: 20, top: 500 };
    expect(offPage(narrow, tip, button(60, 540, 28), { ...page, left: 150 }, ROOM)).toBe(narrow);
    expect(offPage(narrow, tip, button(60, 540, 28), undefined, ROOM)).toBe(narrow);
  });

  it('beside it to the last digit is not on it', () => {
    const at = { left: 700, top: 98.05 };
    expect(offPage(at, tip, button(750, 70, 100, 26), page, ROOM)).toBe(at);
  });

  it('beside its control where a push would cover that: right, else left, else over it', () => {
    const high = { width: 200, height: 90 }, over = { left: 700, top: 120 };
    expect(offPage(over, high, button(620, 70, 100, 40), page, ROOM)).toEqual({ left: 728, top: 40, side: 'right' });
    expect(offPage(over, high, button(850, 70, 100, 40), page, ROOM)).toEqual({ left: 642, top: 40, side: 'left' });
    expect(offPage({ left: 100, top: 120 }, { width: 900, height: 90 }, button(620, 70, 100, 40), page, ROOM)).toEqual({ left: 96, top: 40 });
  });

  /* The Browser's tabs and tools as they are measured in the app: the row of tabs
     from 48 to 78, the tools from 84 to 112, the page from 118. */
  const rows = [['a tab', 48, 30], ['a tool', 84, 28]] as const;
  const panels = [['narrow', 1113, 1440], ['wide', 613, 1440], ['over the whole window', 61, 1440], ['in a small window', 500, 800]] as const;
  it.each(rows.flatMap(([what, top, height]) => panels.map(([panel, left, right]) => [what, panel, top, height, left, right] as const)))(
    '%s, %s panel: at every place, for every length of the words, never on the page and never out of the window', (_what, _panel, top, height, left, right) => {
      const room = { width: right, height: 860 }, web = { left, top: 118, right, bottom: 860 };
      for (let x = left; x + 28 <= right; x += 7) for (const [wide, high] of [[44, 32], [320, 48.5], [320, 64.7], [320, 97.2], [320, 113.4], [780, 113.4], [right - 8, 114]] as const) {
        const anchor = button(x, top, 28, height), size = { width: wide, height: high };
        const at = offPage(dropAt(anchor, size, room, { side: 'above', align: 'center', gap: 8, edge: 4 }), size, anchor, web, room);
        const said = `${x} ${wide}x${high} at ${at.left},${at.top}`;
        expect(at.top + high, said).toBeLessThanOrEqual(118);
        expect(at.top, said).toBeGreaterThanOrEqual(0);
        expect(at.left, said).toBeGreaterThanOrEqual(0);
        expect(at.left + wide, said).toBeLessThanOrEqual(right);
      }
    });
});
