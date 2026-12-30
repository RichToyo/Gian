import type { GianBrowserBounds } from '@gian/shared';

/**
 * The app's pixels and the window's units. The app measures in CSS pixels, and
 * the interface zoom makes those larger or smaller; macOS places a native view
 * in whole units of the window (points). This file is the one place that turns
 * one into the other: the app sends what it measured, with no idea of its zoom.
 */
export interface AppScale {
  /** Window units in one of the app's pixels: the window's real zoom factor. */
  zoom: number;
  /** Device pixels in one window unit: 1, or 2 on a Retina display. */
  density: number;
}

/** The engine lays out in 64ths of a device pixel and paints an edge at the
 *  nearest whole one. The answer is in window units: on a Retina display, halves. */
const paintedAt = (edge: number, { zoom, density }: AppScale): number =>
  Math.round(Math.round(edge * zoom * density * 64) / 64) / density;

/**
 * The window's place for what the app measured. Each side goes inward to a
 * whole unit from where the app paints it, so a native view, which lies over
 * everything, never covers a neighbour. Largest error per side: nothing at 1x,
 * one device pixel at 2x.
 */
export function toWindowUnits(place: GianBrowserBounds, scale: AppScale): GianBrowserBounds {
  const x = Math.ceil(paintedAt(place.x, scale));
  const y = Math.ceil(paintedAt(place.y, scale));
  return {
    x,
    y,
    width: Math.max(0, Math.floor(paintedAt(place.x + place.width, scale)) - x),
    height: Math.max(0, Math.floor(paintedAt(place.y + place.height, scale)) - y),
  };
}

/** The way back: where that place is for the app. */
export function toAppPixels(place: GianBrowserBounds, { zoom }: AppScale): GianBrowserBounds {
  return { x: place.x / zoom, y: place.y / zoom, width: place.width / zoom, height: place.height / zoom };
}
