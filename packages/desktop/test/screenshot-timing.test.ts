// The line that says how long a capture took, and what never gets into it.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { captureTimingLine, logTiming, paintReport } from '../src/screenshot/timing.js';

const marks = { trigger: 1_000, ready: 1_004, hidden: 1_106, sent: 1_240, sentAt: 50_000, shown: 1_300, allShown: 1_420 };
const report = { captureId: 'capture-1', received: 50_012, decode: 20.4, paint: 9.7 };
const one = { way: 'screencapture', sizes: ['1920x1080'], first: false };

describe('the timing line of a capture', () => {
  it('names every step once, and the steps add up to the total', () => {
    const line = captureTimingLine(marks, report, one);
    assert.equal(line, '[desktop] screenshot shown in 300 ms (wait 4, hide 102, capture 134, ipc 12, decode 20, paint 10, show 18); 1920x1080 by screencapture');
    const [total, ...steps] = [...line.slice(0, line.indexOf(')')).matchAll(/ (\d+)/g)].map(match => Number(match[1]));
    assert.equal(steps.reduce((sum, value) => sum + value, 0), total);
  });

  it('says how long the last display took, and whether it was the first capture', () => {
    const line = captureTimingLine(marks, report, { way: 'desktopCapturer', sizes: ['5120x2880', '1920x1080'], first: true });
    assert.match(line, /^\[desktop\] screenshot shown in 300 ms \(.*\), all 2 displays in 420 ms; 5120x2880 \+ 1920x1080 by desktopCapturer, first since the start$/);
  });

  it('stays readable without a report and when a clock was set back', () => {
    assert.equal(captureTimingLine(marks, null, one), '[desktop] screenshot shown in 300 ms (wait 4, hide 102, capture 134, show 60); 1920x1080 by screencapture');
    assert.match(captureTimingLine(marks, { ...report, received: 1 }, one), /ipc 0,/);
  });

  it('takes three plain numbers from the page and the capture they belong to, nothing else', () => {
    assert.deepEqual(paintReport({ ...report, title: 'Secret' }), report);
    for (const value of [undefined, null, 'text', {}, { ...report, decode: '20' }, { ...report, paint: -1 },
      { ...report, decode: Number.NaN }, { ...report, received: Infinity }, { ...report, paint: 60_000 }, { ...report, captureId: 1 }]) {
      assert.equal(paintReport(value), null, JSON.stringify(value));
    }
  });

  it('appends to the log of the app, and is quiet without a log folder', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'gian-timing-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const printed = t.mock.method(console, 'log', () => {});
    const now = new Date('2026-12-30T12:00:00.000Z');
    await logTiming(directory, 'one', now);
    await logTiming(directory, 'two', now);
    assert.equal(await readFile(join(directory, 'desktop-host.log'), 'utf8'), '2026-12-30T12:00:00.000Z one\n2026-12-30T12:00:00.000Z two\n');
    await logTiming(join(directory, 'missing'), 'three', now);
    assert.deepEqual(printed.mock.calls.map(call => call.arguments), [['one'], ['two'], ['three']]);
  });
});
