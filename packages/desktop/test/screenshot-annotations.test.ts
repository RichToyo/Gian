import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AnnotationHistory,
  drawAnnotation,
  fillAt,
  fillRect,
  fillsOf,
  imagePoint,
  mosaicGrid,
  moveFill,
  moveSelection,
  nextStampNumber,
  normalizedRect,
  optionsPosition,
  resizeSelection,
  stampAt,
  stampDiameter,
  stampInk,
  stampPoint,
  statusTop,
  toolbarPosition,
  type Annotation,
} from '../src/screenshot/annotations.js';

const frame = { width: 1920, height: 1320 };
const viewport = { width: 960, height: 660 };
const rect = { x: 100, y: 80, width: 400, height: 200 };

describe('screenshot selection and floating controls', () => {
  it('maps reverse drags to a 2x crop using the actual canvas offset and clamps both ends', () => {
    const bounds = { ...viewport, x: 10, y: 20 };
    const from = imagePoint({ x: 760, y: 570 }, bounds, frame);
    const to = imagePoint({ x: 110, y: 120 }, bounds, frame);
    assert.deepEqual(normalizedRect(from, to), { x: 200, y: 200, width: 1300, height: 900 });
    assert.deepEqual(imagePoint({ x: -100, y: 900 }, bounds, frame), { x: 0, y: 1320 });
    assert.deepEqual(imagePoint({ x: 1100, y: 0 }, bounds, frame), { x: 1920, y: 0 });
    assert.deepEqual(imagePoint({ x: 10.5, y: 20.5 }, bounds, frame), { x: 1, y: 1 });
  });

  it('keeps the full selection inside the source when moving past either corner', () => {
    const start = { x: 120, y: 120 };
    assert.deepEqual(moveSelection(rect, start, { x: 0, y: 0 }, frame), { ...rect, x: 0, y: 0 });
    assert.deepEqual(moveSelection(rect, start, { x: 1920, y: 1320 }, frame), { ...rect, x: 1520, y: 1120 });
  });

  it('resizes all eight handles while leaving opposite edges fixed', () => {
    const expected = {
      nw: [50, 40, 450, 240], n: [100, 40, 400, 240], ne: [100, 40, 500, 240],
      e: [100, 80, 500, 200], se: [100, 80, 500, 320], s: [100, 80, 400, 320],
      sw: [50, 80, 450, 320], w: [50, 80, 450, 200],
    };
    for (const [handle, [x, y, width, height]] of Object.entries(expected)) {
      const point = { x: handle.includes('w') ? 50 : 600, y: handle.includes('n') ? 40 : 400 };
      assert.deepEqual(resizeSelection(rect, handle, point, 6), { x, y, width, height }, handle);
    }
    assert.deepEqual(resizeSelection(rect, 'nw', { x: 900, y: 800 }, 6), {
      x: 494, y: 274, width: 6, height: 6,
    });
    assert.deepEqual(resizeSelection(rect, 'se', { x: 0, y: 0 }, 6), { ...rect, width: 6, height: 6 });
  });

  it('places tools below, flips above near the bottom, then moves inside a full-screen crop', () => {
    const bar = { width: 540, height: 48 };
    assert.deepEqual(toolbarPosition(rect, bar, viewport), { x: 8, y: 292 });
    const corner = { ...rect, x: 560, y: 460 };
    assert.deepEqual(toolbarPosition(corner, bar, viewport), { x: 412, y: 400 });
    const full = { ...viewport, x: 0, y: 0 };
    assert.deepEqual(toolbarPosition(full, { ...bar, height: 90 }, viewport), { x: 412, y: 558 });
    const wrapped = { width: 304, height: 150 };
    assert.deepEqual(toolbarPosition({ ...full, width: 320, height: 200 }, wrapped,
      { width: 320, height: 200 }), { x: 8, y: 38 });
  });

  it('places tools beside a selection as high as the display, right or left of it', () => {
    const bar = { width: 300, height: 40 };
    const wide = { width: 1600, height: 600 };
    const tall = { x: 200, y: 0, width: 900, height: 600 };
    assert.deepEqual(toolbarPosition(tall, bar, wide), { x: 1112, y: 552 });
    assert.deepEqual(toolbarPosition({ ...tall, x: 500 }, bar, wide), { x: 188, y: 552 });
    // No side is wide enough: on the selection, at its bottom.
    assert.deepEqual(toolbarPosition({ ...tall, x: 300, width: 1000 }, bar, wide), { x: 1000, y: 548 });
  });

  it('opens the menu of a tool over its button, or under it to stay off the selection', () => {
    const menu = { width: 200, height: 40 };
    const bar = { x: 200, y: 300, width: 400, height: 40 };
    const free = { x: 0, y: 0, width: 10, height: 10 };
    assert.deepEqual(optionsPosition(300, menu, bar, free, viewport), { x: 200, y: 254, side: 'above' });
    assert.deepEqual(optionsPosition(300, menu, bar, { x: 100, y: 100, width: 300, height: 188 }, viewport), { x: 200, y: 346, side: 'below' });
    // No room below: over the selection rather than off the display.
    const low = { ...bar, y: viewport.height - 60 };
    assert.deepEqual(optionsPosition(300, menu, low, { ...viewport, x: 0, y: 0 }, viewport), { x: 200, y: low.y - 46, side: 'above' });
    assert.deepEqual(optionsPosition(300, menu, { ...bar, y: 20 }, free, viewport), { x: 200, y: 66, side: 'below' });
    // Inside the display, whatever button it belongs to.
    assert.equal(optionsPosition(20, menu, bar, free, viewport).x, 8);
    assert.equal(optionsPosition(viewport.width - 5, menu, bar, free, viewport).x, viewport.width - 208);
  });

  it('keeps a message in the middle, or next to a toolbar that is there', () => {
    assert.equal(statusTop(60, null, 600), 270);
    assert.equal(statusTop(60, { y: 400, height: 90 }, 600), 270);
    assert.equal(statusTop(60, { y: 100, height: 90 }, 600), 270);
    assert.equal(statusTop(60, { y: 290, height: 90 }, 600), 218);
    assert.equal(statusTop(60, { y: 40, height: 220 }, 300), 232);
    assert.equal(statusTop(100, { y: 8, height: 150 }, 240), 132);
    assert.equal(statusTop(300, { y: 8, height: 150 }, 240), 8);
  });
});

const style = { color: '#ff4d4f', width: 4 };
const start = { x: 100, y: 120 };
const end = { x: 20, y: 60 };
const shape = { ...style, start, end };
const stampLayer: Annotation = { kind: 'stamp', number: 1, point: { x: 30, y: 15 }, color: '#ff4d4f', size: 52 };
const commands: Annotation[] = [
  { ...shape, kind: 'rect' }, { ...shape, kind: 'ellipse' },
  { ...shape, kind: 'line' }, { ...shape, kind: 'arrow' },
  { ...style, kind: 'pen', points: [start, end] },
  { ...style, kind: 'mosaic', points: [start, end], width: 48 },
  { kind: 'text', text: 'Line one\nLine two', fontSize: 40, point: end, color: style.color },
];

// Record canvas operations without requiring a browser or GPU in the unit suite.
function trace(action: Annotation, pattern: object | null = null) {
  const calls: unknown[][] = [];
  const ctx = new Proxy({} as Parameters<typeof drawAnnotation>[0], {
    get: (_, name) => (...args: unknown[]) => calls.push([name, ...args]),
    set: (_, name, value) => {
      calls.push([name, value]);
      return true;
    },
  });
  drawAnnotation(ctx, action, pattern);
  return calls;
}

describe('native-pixel annotation commands', () => {
  it('replays every tool in order, discards branched redo and forgets both stacks on clear', () => {
    const history = new AnnotationHistory();
    history.undo();
    for (const command of commands) history.push(command);
    for (let i = commands.length; i > 0; i--) {
      history.undo();
      assert.deepEqual(history.layers, commands.slice(0, i - 1));
    }
    assert.ok(history.canRedo);
    for (const _ of commands) history.redo();
    assert.deepEqual(history.layers, commands);
    history.undo();
    history.push(commands[0]!);
    history.redo();
    assert.equal(history.layers.at(-1)?.kind, 'rect');
    assert.equal(history.canRedo, false);
    history.undo();
    history.clear();
    history.redo();
    assert.deepEqual(history.layers, []);
    assert.equal(history.canRedo, false);
  });

  it('normalizes rectangles and ellipses without rescaling physical strokes', () => {
    const box = trace(commands[0]!);
    assert.deepEqual(box.find(([key]) => key === 'lineWidth'), ['lineWidth', 4]);
    assert.deepEqual(box.at(-1), ['strokeRect', 20, 60, 80, 60]);
    assert.deepEqual(trace(commands[1]!).slice(-2), [
      ['ellipse', 60, 90, 40, 30, 0, 0, Math.PI * 2], ['stroke'],
    ]);
  });

  it('preserves line direction and draws the arrowhead at the end of the shaft', () => {
    assert.deepEqual(trace(commands[2]!).slice(-3), [['moveTo', 100, 120], ['lineTo', 20, 60], ['stroke']]);
    const arrow = trace(commands[3]!);
    assert.deepEqual(arrow.find(([name]) => name === 'translate'), ['translate', 20, 60]);
    assert.deepEqual(arrow.find(([name]) => name === 'rotate'), ['rotate', Math.atan2(-60, -80)]);
    assert.deepEqual(arrow.slice(-6), [
      ['moveTo', 0, 0], ['lineTo', -20, -9], ['lineTo', -20, 9], ['closePath'], ['fill'], ['restore'],
    ]);
  });

  it('smooths brush samples and reaches the final point', () => {
    assert.deepEqual(trace(commands[4]!).slice(-4), [
      ['moveTo', 100, 120], ['quadraticCurveTo', 100, 120, 60, 90], ['lineTo', 20, 60], ['stroke'],
    ]);
  });

  it('expands source samples to crisp 24 px blocks at 2x and paints the mosaic pattern, not the pen color', () => {
    assert.deepEqual(mosaicGrid(frame, 2), { width: 80, height: 55, scaleX: 24, scaleY: 24 });
    const odd = mosaicGrid({ width: 3024, height: 1964 }, 2);
    assert.equal(Math.round(odd.height * odd.scaleY), 1964);
    const pattern = { name: 'frozen screen' };
    const calls = trace(commands[5]!, pattern);
    assert.deepEqual(calls.filter(([name]) => name === 'strokeStyle').at(-1), ['strokeStyle', pattern]);
    assert.deepEqual(calls.find(([name]) => name === 'imageSmoothingEnabled'), ['imageSmoothingEnabled', false]);
    assert.deepEqual(calls.slice(-2), [['stroke'], ['restore']]);
  });

  it('paints a blur with the same brush, smoothing between its cells', () => {
    const pattern = { name: 'blurred crop' };
    const blur = { ...commands[5]!, kind: 'blur' } as Annotation;
    const calls = trace(blur, pattern);
    assert.deepEqual(calls.find(([name]) => name === 'imageSmoothingEnabled'), ['imageSmoothingEnabled', true]);
    assert.deepEqual(calls.filter(([name]) => name !== 'imageSmoothingEnabled'),
      trace(commands[5]!, pattern).filter(([name]) => name !== 'imageSmoothingEnabled'));
    assert.throws(() => trace(blur), /Missing blur pattern/);
  });

  it('renders multiline text using the same font and leading as the editor', () => {
    const calls = trace(commands[6]!);
    assert.match(String(calls.find(([name]) => name === 'font')?.[1]), /^600 40px /);
    assert.deepEqual(calls.slice(-3), [
      ['textBaseline', 'top'], ['fillText', 'Line one', 20, 60], ['fillText', 'Line two', 20, 114],
    ]);
  });
});

describe('numbered stamps', () => {
  const stamp = (number: number, x = number * 100, y = 100) =>
    ({ kind: 'stamp', number, point: { x, y }, color: '#ff4d4f', size: 52 }) as const;
  const numbers = (history: AnnotationHistory) =>
    history.layers.map(layer => layer.kind === 'stamp' ? layer.number : layer.kind);

  it('numbers from the highest stamp on the canvas, ignoring other layers and gaps', () => {
    assert.equal(nextStampNumber([]), 1);
    assert.equal(nextStampNumber(commands), 1);
    assert.equal(nextStampNumber([stamp(1), commands[0]!, stamp(2)]), 3);
    assert.equal(nextStampNumber([stamp(7), stamp(2)]), 8);
  });

  it('gives a number back on undo, and keeps the others when one is deleted', () => {
    const history = new AnnotationHistory();
    const place = () => history.push(stamp(nextStampNumber(history.layers)));
    place(); place(); place();
    history.undo();
    assert.equal(nextStampNumber(history.layers), 3);
    place();
    assert.equal(history.canRedo, false);
    history.remove(1);
    assert.deepEqual(numbers(history), [1, 3]);
    place();
    assert.deepEqual(numbers(history), [1, 3, 4]);
    // Deleting the highest one frees its number, the same as undoing it.
    history.remove(2);
    assert.equal(nextStampNumber(history.layers), 4);
  });

  it('undoes and redoes placing, moving and deleting in order, even back to an empty canvas', () => {
    const history = new AnnotationHistory();
    const moved = stamp(1, 640, 480);
    history.push(stamp(1));
    history.push(commands[0]!);
    history.replace(0, moved);
    history.remove(0);
    history.remove(0);
    const states = [[], [commands[0]], [moved, commands[0]], [stamp(1), commands[0]], [stamp(1)], []];
    assert.equal(history.layers.length, 0);
    for (const state of states.slice(1)) {
      assert.ok(history.canUndo);
      history.undo();
      assert.deepEqual(history.layers, state);
    }
    assert.equal(history.canUndo, false);
    for (const state of states.reverse().slice(1)) {
      history.redo();
      assert.deepEqual(history.layers, state);
    }
    assert.equal(history.canRedo, false);
  });

  it('picks the topmost stamp under the pointer', () => {
    const layers = [stamp(1, 100), stamp(2, 130), commands[0]!];
    assert.equal(stampAt(layers, { x: 115, y: 100 }), 1);
    assert.equal(stampAt(layers, { x: 90, y: 100 }), 0);
    assert.equal(stampAt(layers, { x: 100, y: 126 }), 0);
    assert.equal(stampAt(layers, { x: 100, y: 127 }), -1);
  });

  it('keeps the whole disc inside the crop, or centres it in a smaller one', () => {
    assert.deepEqual(stampPoint({ x: 300, y: 200 }, rect, 52), { x: 300, y: 200 });
    assert.deepEqual(stampPoint({ x: 100, y: 80 }, rect, 52), { x: 126, y: 106 });
    assert.deepEqual(stampPoint({ x: 500, y: 280 }, rect, 52), { x: 474, y: 254 });
    assert.deepEqual(stampPoint({ x: 100, y: 80 }, { ...rect, width: 20 }, 52), { x: 110, y: 106 });
  });

  it('has three sizes and at least 4.5:1 digit contrast on any colour', () => {
    assert.deepEqual([2, 4, 8].map(stampDiameter), [26, 32, 44]);
    const luminance = (hex: string) => [1, 3, 5].reduce((sum, i, channel) => {
      const value = parseInt(hex.slice(i, i + 2), 16) / 255;
      const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][channel]!;
    }, 0);
    for (let r = 0; r < 256; r += 15) for (let g = 0; g < 256; g += 15) for (let b = 0; b < 256; b += 15) {
      const color = `#${[r, g, b].map(value => value.toString(16).padStart(2, '0')).join('')}`;
      const [low, high] = [luminance(color), luminance(stampInk(color))].sort((x, y) => x - y) as [number, number];
      assert.ok((high + 0.05) / (low + 0.05) >= 4.5, color);
    }
  });
});

describe('filled rectangles', () => {
  const fill = (x: number, y: number, width = 40, height = 20) => ({ kind: 'fill', rect: { x, y, width, height }, color: '#111111' }) as const;

  it('moves the edges of a drag outward to whole pixels, in every direction', () => {
    const expected = { x: 10, y: 20, width: 21, height: 11 };
    for (const [a, b] of [
      [{ x: 10.2, y: 20.9 }, { x: 30.1, y: 30.5 }], [{ x: 30.1, y: 30.5 }, { x: 10.2, y: 20.9 }], [{ x: 30.1, y: 20.9 }, { x: 10.2, y: 30.5 }],
    ] as const) assert.deepEqual(fillRect(a, b), expected);
    assert.deepEqual(fillRect({ x: 10, y: 20 }, { x: 30, y: 30 }), { x: 10, y: 20, width: 20, height: 10 });
  });

  it('paints its colour over exactly its rectangle, without a stroke', () => {
    assert.deepEqual(trace(fill(5, 6)), [['strokeStyle', '#111111'], ['fillStyle', '#111111'], ['fillRect', 5, 6, 40, 20]]);
  });

  it('finds the topmost one under the pointer, and all of them in order', () => {
    const layers = [fill(0, 0), commands[0]!, fill(20, 10), stampLayer];
    assert.equal(fillAt(layers, { x: 25, y: 15 }), 2);
    assert.equal(fillAt(layers, { x: 5, y: 5 }), 0);
    assert.equal(fillAt(layers, { x: 60, y: 15 }), -1);
    assert.deepEqual(fillsOf(layers), [layers[0], layers[2]]);
  });

  it('stops at the edges of the crop, and never moves further than asked', () => {
    const { rect: box } = fill(200, 100);
    const at = ({ x, y }: { x: number; y: number }) => [x, y];
    assert.deepEqual(at(moveFill(box, 30, -5, rect)), [230, 95]);
    assert.deepEqual(at(moveFill(box, -900, -900, rect)), [100, 80]);
    assert.deepEqual(at(moveFill(box, 900, 900, rect)), [460, 260]);
    // Past the left edge, because the crop was made smaller: no jump inside.
    assert.deepEqual(at(moveFill({ ...box, x: 80 }, 1, 0, rect)), [81, 100]);
    assert.deepEqual(at(moveFill({ ...box, x: 80 }, -1, 0, rect)), [80, 100]);
    // Larger than the crop: it can move while it still covers all of it.
    assert.deepEqual(at(moveFill({ ...box, x: 90, width: 500 }, -900, 0, rect)), [0, 100]);
    assert.deepEqual(at(moveFill({ ...box, x: 90, width: 500 }, 900, 0, rect)), [100, 100]);
  });
});
