// Browser module shared by the sandboxed overlay and the desktop tests.
import { clamp } from './annotations.js';

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Rect = Point & Size;

/** Image pixels along each side. Odd, so one pixel is in the middle. */
export const LOUPE_PIXELS = 15;
const GAP = 20;
const MARGIN = 8;

/** Device pixels per image pixel: whole, so every enlarged pixel is a sharp
 * square, and about 8 CSS pixels on any display. */
export function loupeCell(devicePixelRatio: number): number {
  return Math.max(1, Math.round(8 * devicePixelRatio));
}

/** The image pixel under the pointer. Unlike a selection edge, which lies
 * between two pixels, this is always inside the image. */
export function pixelAt(point: Point, bounds: Rect, image: Size): Point {
  return {
    x: clamp(Math.floor((point.x - bounds.x) * image.width / bounds.width), 0, image.width - 1),
    y: clamp(Math.floor((point.y - bounds.y) * image.height / bounds.height), 0, image.height - 1),
  };
}

/** Below and to the right of the pointer, flipping on each axis that has no
 * room. In a tiny viewport one axis may have no room either way. The other
 * one still keeps the loupe off the pointer. */
export function loupePosition(cursor: Point, loupe: Size, viewport: Size): Point {
  const place = (at: number, length: number, limit: number) => {
    const after = at + GAP;
    const fits = after + length + MARGIN <= limit;
    return clamp(fits ? after : at - GAP - length, MARGIN, Math.max(MARGIN, limit - length - MARGIN));
  };
  return {
    x: place(cursor.x, loupe.width, viewport.width),
    y: place(cursor.y, loupe.height, viewport.height),
  };
}

export function hexColor(r: number, g: number, b: number): string {
  return `#${[r, g, b].map(value => value.toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}
