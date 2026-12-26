// Pure geometry shared by the main process, the sandboxed overlay and the tests.
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Rect = Point & Size;

/** Each pin is a window with its own decoded image, so there is a limit. */
export const MAX_PINS = 8;

/** Smallest side, in points, that is still easy to grab. */
const MIN_SIDE = 24;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Window bounds, in points, that put a crop back exactly where it was.
 *
 * `crop` is in the captured image's pixels. The image covers `bounds`, which
 * may have any scale and a negative origin. A pin keeps the crop's size on
 * screen, so one image pixel is one physical pixel. It only shrinks if the
 * visible area is smaller, and only grows if it would be too small to grab. */
export function pinBounds(crop: Rect, image: Size, display: { bounds: Rect; workArea: Rect }): Rect {
  const { bounds, workArea } = display;
  const scaleX = bounds.width / image.width;
  const scaleY = bounds.height / image.height;
  const width = crop.width * scaleX;
  const height = crop.height * scaleY;
  const zoom = Math.min(
    Math.max(1, MIN_SIDE / Math.min(width, height)),
    workArea.width / width, workArea.height / height,
  );
  // Windows have whole-point sizes. Round up, or an odd crop loses a pixel.
  const whole = (value: number, limit: number) => Math.min(Math.ceil(value * zoom - 1e-6), limit);
  const size = { width: whole(width, workArea.width), height: whole(height, workArea.height) };
  return {
    x: clamp(Math.round(bounds.x + crop.x * scaleX), workArea.x, workArea.x + workArea.width - size.width),
    y: clamp(Math.round(bounds.y + crop.y * scaleY), workArea.y, workArea.y + workArea.height - size.height),
    ...size,
  };
}

/** Limits for resizing: the short side stays large enough to grab. */
export function pinMinimumSize({ width, height }: Size): Size {
  const zoom = Math.min(1, MIN_SIDE / Math.min(width, height));
  return { width: Math.max(1, Math.round(width * zoom)), height: Math.max(1, Math.round(height * zoom)) };
}

/** Where a pin has to go after the displays change. It stays put while enough
 * of it can still be grabbed. Otherwise it moves into the nearest display. */
export function reachablePin(pin: Rect, workAreas: readonly Rect[]): Rect {
  const overlap = (start: number, length: number, areaStart: number, areaLength: number) =>
    Math.min(start + length, areaStart + areaLength) - Math.max(start, areaStart);
  const reachable = workAreas.some(area =>
    overlap(pin.x, pin.width, area.x, area.width) >= Math.min(MIN_SIDE, pin.width)
    && overlap(pin.y, pin.height, area.y, area.height) >= Math.min(MIN_SIDE, pin.height));
  if (reachable || !workAreas.length) return pin;
  const moved = workAreas.map(area => ({
    ...pin,
    x: clamp(pin.x, area.x, Math.max(area.x, area.x + area.width - pin.width)),
    y: clamp(pin.y, area.y, Math.max(area.y, area.y + area.height - pin.height)),
  }));
  const distance = (rect: Rect) => Math.hypot(rect.x - pin.x, rect.y - pin.y);
  return moved.reduce((nearest, rect) => distance(rect) < distance(nearest) ? rect : nearest);
}
