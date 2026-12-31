/** Where a menu or a tooltip goes: beside its anchor, inside the window. */

export interface Box { left: number; top: number; right: number; bottom: number }
export interface Size { width: number; height: number }

export type Side = 'above' | 'below' | 'right' | 'left';

export const pointBox = (x: number, y: number): Box => ({ left: x, top: y, right: x, bottom: y });

export const windowSize = (): Size => ({ width: window.innerWidth, height: window.innerHeight });

/** Without the desktop app, page zoom is CSS zoom: a fixed element's offsets
 *  are then in zoomed pixels, a measured box is not (display-prefs.ts). */
export const pageZoom = (): number => Number(document.documentElement.style.zoom) || 1;

export const within = (value: number, size: number, room: number, edge: number): number =>
  Math.max(edge, Math.min(value, room - size - edge));

/** Below or above the anchor: the wanted side if it fits, else the one with
 *  more room. The other axis starts or ends with the anchor. */
export function dropAt(anchor: Box, size: Size, room: Size, { gap = 4, edge = 8, side = 'below', align = 'start' }: {
  gap?: number; edge?: number; side?: 'below' | 'above'; align?: 'start' | 'end' | 'center';
} = {}): { left: number; top: number; side: 'below' | 'above' } {
  const below = room.height - edge - anchor.bottom - gap;
  const above = anchor.top - gap - edge;
  const wanted = side === 'below' ? below : above;
  const at = wanted >= size.height || wanted >= (side === 'below' ? above : below) ? side : side === 'below' ? 'above' : 'below';
  const left = align === 'start' ? anchor.left : align === 'end' ? anchor.right - size.width : (anchor.left + anchor.right - size.width) / 2;
  return {
    left: within(left, size.width, room.width, edge),
    top: within(at === 'below' ? anchor.bottom + gap : anchor.top - gap - size.height, size.height, room.height, edge),
    side: at,
  };
}

/** Does it lie on the page? Beside it is not on it, whatever the last digits of
 *  a measure at another interface zoom say (controllers/browser-overlays.ts). */
export const onPage = (place: { left: number; top: number }, size: Size, page: Box): boolean =>
  place.left < page.right - 0.1 && place.left + size.width > page.left + 0.1 && place.top < page.bottom - 0.1 && place.top + size.height > page.top + 0.1;

/** Off the Browser's page. In the desktop app that page lies over everything:
 *  showing a tooltip on it means hiding it for a moment. What is beside the page
 *  gets a push when that is enough. What is above it, its tabs and its tools,
 *  never has its tooltip on it: pushed up, else beside the control, else over it. */
export function offPage<P extends { left: number; top: number; side?: Side }>(place: P, size: Size, anchor: Box, page: Box | undefined, room: Size, { gap = 8, edge = 4 } = {}):
  P | { left: number; top: number; side?: Side } {
  if (!page || !onPage(place, size, page)) return place;
  if ((anchor.left + anchor.right) / 2 < page.left && page.left >= size.width) return { ...place, left: page.left - size.width };
  const middle = (anchor.top + anchor.bottom) / 2;
  if (middle >= page.top) return place;
  if (page.top - size.height >= middle) return { ...place, top: page.top - size.height };
  const top = Math.max(0, Math.min(Math.max(edge, middle - size.height / 2), page.top - size.height));
  if (anchor.right + gap + size.width <= room.width - edge) return { left: anchor.right + gap, top, side: 'right' };
  if (anchor.left - gap - size.width >= edge) return { left: anchor.left - gap - size.width, top, side: 'left' };
  return { left: within((anchor.left + anchor.right - size.width) / 2, size.width, room.width, edge), top };
}

/** Beside a box: on its right, or on the left when there is no room. `overlap`
 *  pixels lie on it. */
export function besideAt(anchor: Box, size: Size, room: Size, { overlap = 0, edge = 8, top = anchor.top }: { overlap?: number; edge?: number; top?: number } = {}):
  { left: number; top: number; side: 'right' | 'left' } {
  const right = anchor.right - overlap;
  const fits = right + size.width <= room.width - edge || anchor.left + overlap - size.width < edge;
  return {
    left: within(fits ? right : anchor.left + overlap - size.width, size.width, room.width, edge),
    top: within(top, size.height, room.height, edge),
    side: fits ? 'right' : 'left',
  };
}
