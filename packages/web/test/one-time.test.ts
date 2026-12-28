/**
 * One way to write a time (v0.8.5): `formatTime` and `formatDayTime` of
 * @gian/shared. A list, a page and the menu bar panel never write the same
 * moment as 14:05 and as 2:05 PM.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatDayTime, formatTime } from '@gian/shared';
import { describe, expect, it } from 'vitest';
import { bucketRangeLabel } from '../src/menubar/format.js';
import { formatExactLocalTime } from '../src/menubar/quota-row.js';
import { formatScheduleDateTime } from '../src/presentation/schedule.js';
import { formatSince } from '../src/settings/slack-bridge/status-model.js';
import { searchTime } from '../src/conversations/HistoryRows.js';

const sources = ['src', '../chat-ui/src', '../desktop/src'].flatMap(root =>
  readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/.test(file)).map(file => join(root, file)));

/** Not a time somebody reads in a sentence: the name of a file, and the value of a field of the browser. */
const VALUES = ['src/im-composer/model.ts', 'src/presentation/schedule.ts'];

describe('a time', () => {
  it('is written in one place only', () => {
    const own = sources.filter(file => {
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      if (/toLocaleTimeString|timeStyle|toTimeString|hour12|hourCycle|\bhour: ?'(?:numeric|2-digit)'/.test(code)) return true;
      if (/new Date\([^)]*\)+\.toLocaleString\(/.test(code)) return true;
      return /pad\w*\([^()]*getHours\(\)|getHours\(\)\)\.padStart/.test(code) && !VALUES.includes(file);
    });
    expect(sources.length).toBeGreaterThan(400);
    expect(own).toEqual([]);
  });

  it('reads the same in a list, on a page and in the menu bar panel', () => {
    const now = new Date(2026, 11, 27, 18, 30);
    const at = new Date(2026, 11, 27, 14, 5);
    const iso = at.toISOString();
    expect(formatTime(at)).toBe('14:05');
    expect([formatDayTime(at, now), searchTime(iso, now), formatSince(iso, now)]).toEqual(['14:05', '14:05', '14:05']);
    expect(formatExactLocalTime(at.getTime())).toBe('Sun, Dec 27, 14:05');
    expect(bucketRangeLabel({ from: at.getTime(), to: at.getTime() + 3_600_000, tokens: 1, coverage: 'complete' }, false, { mode: 'calendar', period: 'day' })).toBe('14:05 – 15:05');
    const past = new Date(2024, 1, 3, 9, 0);
    expect(formatScheduleDateTime(past.toISOString())).toBe('Feb 3, 2024, 09:00');
  });
});
