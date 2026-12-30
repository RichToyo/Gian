import assert from 'node:assert/strict';
import test from 'node:test';
import type { GianBrowserBounds } from '@gian/shared';
import { toAppPixels, toWindowUnits } from '../src/app-pixels.js';
import { MAX_ZOOM_PERCENT, MIN_ZOOM_PERCENT, ZOOM_STEP_PERCENT } from '../src/zoom.js';

const STEPS: number[] = [];
for (let percent = MIN_ZOOM_PERCENT; percent <= MAX_ZOOM_PERCENT; percent += ZOOM_STEP_PERCENT) STEPS.push(percent);
/** The engine's own numbers: 64ths of a device pixel, told in the app's. */
const laidOut = (value: number, zoom: number, density: number) => Math.round(value * zoom * density * 64) / 64 / zoom / density;
const sides = ({ x, y, width, height }: GianBrowserBounds) => [x, y, x + width, y + height] as const;

test('what was measured in the app at each zoom is a place in the window', () => {
  // Panel 2 in a window of 1440 by 860, as the app measured it on a Retina display.
  for (const [percent, x, y, width, height, ...units] of [
    [80, 1387, 118, 408, 953, 1110, 95, 1436, 857],
    [90, 1187, 118, 408, 833.56, 1069, 106, 1435, 856],
    [100, 1027, 118, 408, 738, 1027, 118, 1435, 856],
    [110, 896.08, 118, 408, 659.82, 986, 130, 1434, 855],
    [120, 787, 118, 408, 594.67, 945, 142, 1434, 855],
    [130, 694.69, 118, 408, 539.54, 903, 154, 1433, 855],
    [140, 615.57, 118, 408, 492.29, 862, 165, 1433, 854],
    [150, 547, 118, 408, 451.33, 821, 177, 1432, 854],
  ] as const) {
    assert.deepEqual(sides(toWindowUnits({ x, y, width, height }, { zoom: percent / 100, density: 2 })), units, `${percent}%`);
  }
});

test('at every zoom each side is inside its place, by less than a unit and never a device pixel too far', () => {
  for (const percent of [...STEPS, 125]) for (const density of [1, 2]) {
    const zoom = percent / 100;
    let largest = 0;
    for (let i = 0; i < 900; i++) {
      const place = {
        x: laidOut(480 + i * 0.37, zoom, density), y: laidOut(78 + (i % 60) * 1.13, zoom, density),
        width: laidOut(300 + i * 0.29, zoom, density), height: laidOut(380 + (i % 90) * 0.71, zoom, density),
      };
      const units = sides(toWindowUnits(place, { zoom, density }));
      const painted = sides(place).map(edge => Math.round(Math.round(edge * zoom * density * 64) / 64));
      units.forEach((unit, side) => {
        assert.ok(Number.isInteger(unit));
        const inside = side < 2 ? unit * density - painted[side]! : painted[side]! - unit * density;
        assert.ok(inside >= 0, `${percent}% at ${density}x: ${inside} device px over a neighbour`);
        largest = Math.max(largest, inside);
      });
    }
    // The number the file promises: 0 device pixels at 1x, 1 at 2x.
    assert.equal(largest, density - 1, `${percent}% at ${density}x`);
  }
});

test('whole pixels at 100% are the same numbers in the window', () => {
  for (const density of [1, 2]) {
    const place = { x: 1027, y: 118, width: 408, height: 738 };
    assert.deepEqual(toWindowUnits(place, { zoom: 1, density }), place);
    assert.deepEqual(toAppPixels(place, { zoom: 1, density }), place);
  }
});

test('the zoom factor of the engine, which is not exact, moves nothing', () => {
  // 1.1 comes back as a power of 1.2.
  const zoom = 1.2 ** (Math.log(1.1) / Math.log(1.2));
  for (let unit = 900; unit < 1100; unit++) {
    const place = toAppPixels({ x: unit, y: 130, width: 300, height: 700 }, { zoom, density: 2 });
    assert.deepEqual(toWindowUnits(place, { zoom, density: 2 }), { x: unit, y: 130, width: 300, height: 700 });
  }
});

test('a place without a size has none in the window, and not less', () => {
  assert.deepEqual(toWindowUnits({ x: 0, y: 0, width: 0, height: 0 }, { zoom: 1.1, density: 2 }), { x: 0, y: 0, width: 0, height: 0 });
  const thin = toWindowUnits({ x: 10.3, y: 10.3, width: 0.2, height: 0.2 }, { zoom: 1, density: 2 });
  assert.deepEqual([thin.width, thin.height], [0, 0]);
});
