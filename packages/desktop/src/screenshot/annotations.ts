// Browser module shared by the sandboxed overlay and the desktop tests.
// All geometry except floating UI is in the frozen image's native pixels.
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Rect = Point & Size;

export type Annotation =
  | { kind: 'rect' | 'ellipse' | 'line' | 'arrow'; start: Point; end: Point; color: string; width: number }
  | { kind: 'pen' | 'mosaic' | 'blur'; points: Point[]; color: string; width: number }
  | { kind: 'text'; point: Point; text: string; color: string; fontSize: number }
  | FillAnnotation
  | StampAnnotation;

/** A solid rectangle that hides what is below it. `rect` is in whole image
 * pixels, so no edge pixel is ever half covered. */
export type FillAnnotation = { kind: 'fill'; rect: Rect; color: string };

/** A numbered marker. `point` is its centre and `size` its outer diameter. */
export type StampAnnotation = { kind: 'stamp'; point: Point; number: number; color: string; size: number };

/** Undo history over immutable layer lists, so adding, moving and deleting a
 * layer are all the same kind of step. States share their layer objects. */
export class AnnotationHistory {
  private readonly past: (readonly Annotation[])[] = [];
  private readonly future: (readonly Annotation[])[] = [];
  private present: readonly Annotation[] = [];

  get layers(): readonly Annotation[] { return this.present; }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }

  push(layer: Annotation): void {
    this.commit([...this.present, layer]);
  }

  replace(index: number, layer: Annotation): void {
    this.commit(this.present.map((old, i) => i === index ? layer : old));
  }

  remove(index: number): void {
    this.commit(this.present.filter((_, i) => i !== index));
  }

  undo(): void {
    const layers = this.past.pop();
    if (!layers) return;
    this.future.push(this.present);
    this.present = layers;
  }

  redo(): void {
    const layers = this.future.pop();
    if (!layers) return;
    this.past.push(this.present);
    this.present = layers;
  }

  clear(): void {
    this.past.length = this.future.length = 0;
    this.present = [];
  }

  private commit(layers: readonly Annotation[]): void {
    this.past.push(this.present);
    this.present = layers;
    this.future.length = 0;
  }
}

/** The numbering rule: one more than the highest number on the canvas, or 1.
 * Nothing is stored, so undoing a stamp gives its number back, and deleting
 * one from the middle leaves a gap instead of renumbering the others. A stamp
 * outside the current selection still counts: moving the selection back must
 * not reveal two stamps with the same number. */
export function nextStampNumber(layers: readonly Annotation[]): number {
  return layers.reduce((next, layer) => layer.kind === 'stamp' ? Math.max(next, layer.number + 1) : next, 1);
}

/** Outer diameter in CSS pixels for the shared thin, medium and thick sizes. */
export function stampDiameter(width: number): number {
  return 20 + width * 3;
}

/** Index of the topmost stamp under a point, or -1. */
export function stampAt(layers: readonly Annotation[], point: Point): number {
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]!;
    if (layer.kind === 'stamp'
      && Math.hypot(point.x - layer.point.x, point.y - layer.point.y) <= layer.size / 2) return i;
  }
  return -1;
}

/** Keep a whole stamp inside the crop, or centre it if the crop is smaller. */
export function stampPoint(point: Point, selection: Rect, size: number): Point {
  const inside = (value: number, start: number, length: number) => length < size
    ? Math.round(start + length / 2)
    : clamp(value, start + size / 2, start + length - size / 2);
  return {
    x: inside(point.x, selection.x, selection.width),
    y: inside(point.y, selection.y, selection.height),
  };
}

/** The whole image pixels touched by a drag between two exact points. Edges
 * move outward, so a pixel that is only partly inside is covered as well. */
export function fillRect(a: Point, b: Point): Rect {
  const x = Math.floor(Math.min(a.x, b.x));
  const y = Math.floor(Math.min(a.y, b.y));
  return { x, y, width: Math.ceil(Math.max(a.x, b.x)) - x, height: Math.ceil(Math.max(a.y, b.y)) - y };
}

export function fillsOf(layers: readonly Annotation[]): FillAnnotation[] {
  return layers.filter(layer => layer.kind === 'fill');
}

/** Index of the topmost filled rectangle under a point, or -1. */
export function fillAt(layers: readonly Annotation[], point: Point): number {
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]!;
    if (layer.kind !== 'fill') continue;
    const { x, y, width, height } = layer.rect;
    if (point.x >= x && point.x < x + width && point.y >= y && point.y < y + height) return i;
  }
  return -1;
}

/** Move a filled rectangle, stopping at the edges of the crop. One that already
 * reaches past an edge, because the crop changed, never jumps back inside: that
 * would uncover what it hides. */
export function moveFill(rect: Rect, dx: number, dy: number, selection: Rect): Rect {
  const along = (at: number, length: number, by: number, start: number, space: number) => {
    const end = start + space - length;
    return clamp(at + by, Math.min(at, start, end), Math.max(at, start, end));
  };
  return {
    ...rect,
    x: along(rect.x, rect.width, Math.round(dx), selection.x, selection.width),
    y: along(rect.y, rect.height, Math.round(dy), selection.y, selection.height),
  };
}

/** Black or white, whichever has the higher contrast with `color`: at least
 * 4.5:1 for every colour. */
export function stampInk(color: string): string {
  const [r, g, b] = [1, 3, 5].map(i => {
    const channel = parseInt(color.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  // White and black are equally readable where 1.05 / L equals L / 0.05.
  return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05 > Math.sqrt(1.05 * 0.05) ? '#000000' : '#ffffff';
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Where a pointer is on the image, between pixels too. */
export function exactImagePoint(point: Point, bounds: Rect, image: Size): Point {
  return {
    x: clamp((point.x - bounds.x) * image.width / bounds.width, 0, image.width),
    y: clamp((point.y - bounds.y) * image.height / bounds.height, 0, image.height),
  };
}

export function imagePoint(point: Point, bounds: Rect, image: Size): Point {
  const { x, y } = exactImagePoint(point, bounds, image);
  return { x: Math.round(x), y: Math.round(y) };
}

export function normalizedRect(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y),
  };
}

export function moveSelection(rect: Rect, start: Point, point: Point, image: Size): Rect {
  return {
    ...rect,
    x: clamp(rect.x + point.x - start.x, 0, image.width - rect.width),
    y: clamp(rect.y + point.y - start.y, 0, image.height - rect.height),
  };
}

export function resizeSelection(rect: Rect, handle: string, point: Point, min: number): Rect {
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const x = handle.includes('w') ? Math.min(right - min, point.x) : rect.x;
  const y = handle.includes('n') ? Math.min(bottom - min, point.y) : rect.y;
  return {
    x, y,
    width: handle.includes('e') ? Math.max(min, point.x - x) : right - x,
    height: handle.includes('s') ? Math.max(min, point.y - y) : bottom - y,
  };
}

const FREE = 8;
const GAP = 12;

const overlap = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/** Where the tools go: below the selection, above it, or beside it, whichever
 * the display has room for. Only a selection with no such place has them on it. */
export function toolbarPosition(rect: Rect, bar: Size, viewport: Size): Point {
  const maxX = viewport.width - bar.width - FREE;
  const maxY = viewport.height - bar.height - FREE;
  const bottom = rect.y + rect.height;
  const x = clamp(rect.x + rect.width - bar.width, FREE, maxX);
  if (bottom + GAP <= maxY) return { x, y: bottom + GAP };
  if (rect.y - GAP - bar.height >= FREE) return { x, y: rect.y - GAP - bar.height };
  const beside = clamp(bottom - bar.height, FREE, maxY);
  if (rect.x + rect.width + GAP <= maxX) return { x: rect.x + rect.width + GAP, y: beside };
  if (rect.x - GAP - bar.width >= FREE) return { x: rect.x - GAP - bar.width, y: beside };
  return { x, y: clamp(bottom - GAP - bar.height, FREE, maxY) };
}

/** The menu of the tool in use: centred on its button at `middle`, over the bar
 * or under it. It goes where there is room, and rather not onto the selection. */
export function optionsPosition(middle: number, menu: Size, bar: Rect, selection: Rect, viewport: Size): Point & { side: 'above' | 'below' } {
  const maxY = viewport.height - menu.height - FREE;
  const x = clamp(Math.round(middle - menu.width / 2), FREE, viewport.width - menu.width - FREE);
  const above = { x, y: bar.y - 6 - menu.height, side: 'above' as const };
  const below = { x, y: bar.y + bar.height + 6, side: 'below' as const };
  const cost = (at: Point) => (at.y < FREE || at.y > maxY ? 2 : 0) + (overlap({ ...at, ...menu }, selection) ? 1 : 0);
  const best = cost(below) < cost(above) ? below : above;
  return { ...best, y: clamp(best.y, FREE, maxY) };
}

/** Top of a message: in the middle of the display, or next to the toolbar if
 * it would overlap that. A display too small for both keeps it on screen. */
export function statusTop(height: number, bar: { y: number; height: number } | null, viewportHeight: number): number {
  const middle = (viewportHeight - height) / 2;
  if (!bar || middle + height + GAP <= bar.y || middle >= bar.y + bar.height + GAP) return middle;
  const above = bar.y - GAP - height;
  return above >= FREE ? above
    : Math.max(FREE, Math.min(bar.y + bar.height + GAP, viewportHeight - height - FREE));
}

// Downsample the full frame once, then expand each sample into a hard-edged
// block. Fractional scale keeps the last block flush with the display edge.
export function mosaicGrid(image: Size, scale: number) {
  const block = Math.max(1, Math.round(12 * scale));
  const width = Math.max(1, Math.round(image.width / block));
  const height = Math.max(1, Math.round(image.height / block));
  return { width, height, scaleX: image.width / width, scaleY: image.height / height };
}

// The desktop build has Node globals, not lib.dom. Depend only on the
// drawing primitives we use, keeping document and image lifetimes in the UI.
interface DrawingContext {
  fillStyle: string | object;
  strokeStyle: string | object;
  lineCap: string;
  lineJoin: string;
  lineWidth: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  imageSmoothingEnabled: boolean;
  save(): void;
  restore(): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void;
  strokeRect(x: number, y: number, width: number, height: number): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  ellipse(x: number, y: number, rx: number, ry: number, rotation: number, start: number, end: number): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  fillText(text: string, x: number, y: number): void;
  measureText(text: string): { width: number; actualBoundingBoxAscent: number; actualBoundingBoxDescent: number };
  stroke(): void;
  fill(): void;
}

const FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

/** A white ring inside a dark one keeps the disc visible on any background,
 * including one that matches its own colour. */
function drawStamp(ctx: DrawingContext, { point, number, color, size }: StampAnnotation): void {
  const ring = size / 26;
  ctx.save();
  for (const [style, inset] of [['#111111', 0], ['#ffffff', ring], [color, ring * 3]] as const) {
    ctx.fillStyle = style;
    ctx.beginPath();
    ctx.arc(point.x, point.y, size / 2 - inset, 0, Math.PI * 2);
    ctx.fill();
  }
  const text = String(number);
  const font = (px: number) => `700 ${px}px ${FONT_FAMILY}`;
  const fontSize = size * 0.56;
  ctx.fillStyle = stampInk(color);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.font = font(fontSize);
  // Long numbers shrink to fit. Centre the digits themselves, not their line box.
  ctx.font = font(fontSize * Math.min(1, (size - ring * 6) * 0.78 / ctx.measureText(text).width));
  const { actualBoundingBoxAscent: ascent, actualBoundingBoxDescent: descent } = ctx.measureText(text);
  ctx.fillText(text, point.x, point.y + (ascent - descent) / 2);
  ctx.restore();
}

/** `cover` is the pattern that a mosaic or blur stroke paints with. */
export function drawAnnotation(ctx: DrawingContext, action: Annotation, cover: object | null): void {
  if (action.kind === 'stamp') {
    drawStamp(ctx, action);
    return;
  }
  ctx.fillStyle = ctx.strokeStyle = action.color;
  if (action.kind === 'fill') {
    const { x, y, width, height } = action.rect;
    ctx.fillRect(x, y, width, height);
    return;
  }
  ctx.lineCap = ctx.lineJoin = 'round';

  if (action.kind === 'text') {
    ctx.font = `600 ${action.fontSize}px ${FONT_FAMILY}`;
    ctx.textBaseline = 'top';
    action.text.split('\n').forEach((line, i) => {
      ctx.fillText(line, action.point.x, action.point.y + i * action.fontSize * 1.35);
    });
    return;
  }

  ctx.lineWidth = action.width;
  ctx.beginPath();
  if ('points' in action) {
    const [first] = action.points;
    if (!first) return;
    const covering = action.kind !== 'pen';
    if (covering) {
      if (!cover) throw new Error(`Missing ${action.kind} pattern`);
      ctx.save();
      ctx.imageSmoothingEnabled = action.kind === 'blur';
      ctx.strokeStyle = cover;
    }
    ctx.moveTo(first.x, first.y);
    for (let i = 1; i < action.points.length; i++) {
      const prev = action.points[i - 1]!;
      const next = action.points[i]!;
      ctx.quadraticCurveTo(prev.x, prev.y, (prev.x + next.x) / 2, (prev.y + next.y) / 2);
    }
    const last = action.points.at(-1)!;
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
    if (covering) ctx.restore();
    return;
  }

  const { start, end } = action;
  const { x, y, width, height } = normalizedRect(start, end);
  if (action.kind === 'rect') {
    ctx.strokeRect(x, y, width, height);
  } else if (action.kind === 'ellipse') {
    ctx.ellipse(x + width / 2, y + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (action.kind === 'line') {
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();
  } else {
    const length = Math.hypot(width, height);
    const head = Math.min(length, action.width * 5);
    ctx.save();
    ctx.translate(end.x, end.y);
    ctx.rotate(Math.atan2(end.y - start.y, end.x - start.x));
    if (length > head) {
      ctx.moveTo(-length, 0);
      ctx.lineTo(-head * 0.75, 0);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-head, -head * 0.45);
    ctx.lineTo(-head, head * 0.45);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}
