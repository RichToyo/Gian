/**
 * Pure presentation helpers for the Timer surface (Issue #51): trigger
 * summaries, relative next-run labels, interval editor conversion, draft
 * validation, and run duration. Deterministic — every clock input is
 * injected.
 */
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';
import {
  buildCronFromSpec,
  DEFAULT_CUSTOM_FREQUENCY,
  formatInterval,
  formatNextRun,
  formatScheduleDateTime,
  frequencySummary,
  instantToLocalInput,
  nextRunIn,
  nextRunLong,
  nextRunWords,
  runErrorWords,
  runOutcomeWords,
  runStatusLabelKey,
  scheduleStatusReasonLabelKey,
  runTimeWords,
  dayMonthWords,
  intervalPartsToMs,
  intervalToParts,
  localInputToInstant,
  parseCronToSpec,
  runDurationLabel,
  validateScheduleDraft,
  watchWords,
} from '../src/presentation/schedule.js';
import type { ScheduleRun } from '@gian/shared';

const t = (key: string) => EN[key] ?? key;

describe('frequencySummary', () => {
  // Local wall-clock instants (the words are in the viewer's time zone).
  const NOW = new Date(2026, 11, 4, 14, 14).getTime(); // Fri 4 Dec 14:14
  const local = (month: number, day: number, hour: number, minute = 0) =>
    new Date(2026, month - 1, day, hour, minute).toISOString();

  it('renders once in words, full and compact', () => {
    const at = local(12, 4, 14, 30);
    expect(frequencySummary({ kind: 'once', at }, t, { now: NOW })).toBe('Once, today at 14:30');
    expect(frequencySummary({ kind: 'once', at }, t, { now: NOW, compact: true })).toBe('Once · today 14:30');
    expect(frequencySummary({ kind: 'once', at: local(12, 5, 7, 30) }, t, { now: NOW, compact: true })).toBe('Once · tomorrow 07:30');
    expect(frequencySummary({ kind: 'once', at: local(12, 20, 9) }, t, { now: NOW })).toBe('Once, Sun 20 Dec at 09:00');
  });

  it('renders intervals humanized per unit', () => {
    expect(frequencySummary({ kind: 'interval', every_ms: 1_800_000, anchor_at: '2026-09-01T00:00:00.000Z' }, t))
      .toBe('Every 30 min');
    expect(frequencySummary({ kind: 'interval', every_ms: 3_600_000 * 2, anchor_at: '2026-09-01T00:00:00.000Z' }, t))
      .toBe('Every 2 h');
    expect(frequencySummary({ kind: 'interval', every_ms: 86_400_000, anchor_at: '2026-09-01T00:00:00.000Z' }, t))
      .toBe('Every 1 d');
  });

  it('renders structured cron shapes without the raw expression', () => {
    expect(frequencySummary({ kind: 'cron', expression: '0 9 * * *' }, t)).toBe('Daily at 09:00');
    expect(frequencySummary({ kind: 'cron', expression: '30 23 * * *' }, t)).toBe('Daily at 23:30');
    expect(frequencySummary({ kind: 'cron', expression: '5 */2 * * *' }, t)).toBe('Every 2 hours at :05');
    expect(frequencySummary({ kind: 'cron', expression: '15 * * * *' }, t)).toBe('Hourly at :15');
    expect(frequencySummary({ kind: 'cron', expression: '0 10 * * 1' }, t)).toBe('Mondays at 10:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 20 * * 0' }, t)).toBe('Sundays at 20:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 10 * * 1,3' }, t)).toBe('Mon, Wed at 10:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 10 * * 0,3' }, t)).toBe('Wed, Sun at 10:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 9 * * 1,2,3,4,5' }, t)).toBe('Weekdays at 09:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 9 * * 1-5' }, t)).toBe('Weekdays at 09:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 10 * * 0,6' }, t)).toBe('Weekends at 10:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 10 * * 0-6' }, t)).toBe('Daily at 10:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 9 1 * *' }, t)).toBe('Monthly on day 1 at 09:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 9 1 */3 *' }, t))
      .toBe('Every 3 months on day 1 at 09:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 9 15 6 *' }, t)).toBe('Yearly on 6/15 at 09:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 9 */2 * *' }, t)).toBe('Every 2 days at 09:00');
  });

  it('drops "at" in the compact form (list rows)', () => {
    expect(frequencySummary({ kind: 'cron', expression: '0 9 * * 1-5' }, t, { compact: true })).toBe('Weekdays 09:00');
    expect(frequencySummary({ kind: 'cron', expression: '0 23 * * *' }, t, { compact: true })).toBe('Daily 23:00');
    expect(frequencySummary({ kind: 'cron', expression: '15 * * * *' }, t, { compact: true })).toBe('Hourly at :15');
  });

  it('falls back to the verbatim expression for unparseable cron', () => {
    expect(frequencySummary({ kind: 'cron', expression: '0 9 1-7 * 1' }, t)).toBe('0 9 1-7 * 1');
    expect(frequencySummary({ kind: 'cron', expression: '0 9 * * 5-1' }, t)).toBe('0 9 * * 5-1');
    expect(frequencySummary({ kind: 'cron', expression: '@daily' }, t)).toBe('@daily');
  });
});

describe('watchWords', () => {
  it('turns what the Go Host sends into words and leaves words alone', () => {
    expect(watchWords('0 9 * * 1-5', t)).toBe('Weekdays at 09:00');
    // One no wording covers stays as it is, here as everywhere.
    expect(watchWords('*/15 * * * *', t)).toBe(frequencySummary({ kind: 'cron', expression: '*/15 * * * *' }, t));
    expect(watchWords(new Date(2020, 0, 5, 9).toISOString(), t)).toMatch(/^Once, .*5 Jan 2020 at 09:00$/);
    for (const words of ['Every 2h', 'Daily at 23:00', 'Every first Monday of April', '']) expect(watchWords(words, t)).toBe(words);
  });
});

describe('time in words', () => {
  const NOW = new Date(2026, 11, 4, 14, 14).getTime(); // Fri 4 Dec 14:14
  const local = (month: number, day: number, hour: number, minute = 0, year = 2026) =>
    new Date(year, month - 1, day, hour, minute).toISOString();

  it('says when a list row runs next', () => {
    expect(nextRunWords(local(12, 4, 14, 30), t, NOW)).toBe('in 16m');
    expect(nextRunWords(local(12, 4, 23), t, NOW)).toBe('today 23:00');
    expect(nextRunWords(local(12, 5, 7, 30), t, NOW)).toBe('tomorrow 07:30');
    expect(nextRunWords(local(12, 7, 9), t, NOW)).toBe('Mon 09:00');
    expect(nextRunWords(local(12, 14, 9), t, NOW)).toBe('Mon 14 Dec 09:00');
    expect(nextRunWords(null, t, NOW)).toBe('—');
  });

  it('says it in a list as short as an age', () => {
    expect([local(12, 4, 14, 30), local(12, 4, 23), local(12, 7, 9)].map(at => nextRunIn(at, t, NOW))).toEqual(['in 16m', 'in 9h', 'in 3d']);
    expect(nextRunIn(new Date(NOW + 60 * 86_400_000).toISOString(), t, NOW)).toBe('in 9w');
    // From a day on in days.
    expect([23, 24, 47].map(hours => nextRunIn(new Date(NOW + hours * 3_600_000).toISOString(), t, NOW))).toEqual(['in 23h', 'in 1d', 'in 2d']);
    expect(nextRunIn(new Date(NOW - 5_000).toISOString(), t, NOW)).toBe('in 1m');
    expect([nextRunIn(null, t, NOW), nextRunIn('soon', t, NOW)]).toEqual(['', '']);
  });

  it('says when the detail runs next, with minutes when close', () => {
    expect(nextRunLong(local(12, 7, 9), t, NOW)).toBe('Mon 7 Dec at 09:00');
    expect(nextRunLong(local(12, 4, 14, 30), t, NOW)).toBe('Today at 14:30 (in 16 min)');
    expect(nextRunLong(local(12, 5, 7, 30), t, NOW)).toBe('Tomorrow at 07:30');
    expect(nextRunLong(local(12, 5, 7, 30), t, NOW, { inSentence: true })).toBe('tomorrow at 07:30');
    expect(nextRunLong(local(12, 7, 9), t, NOW, { inSentence: true })).toBe('Mon 7 Dec at 09:00');
    expect(nextRunLong(local(1, 4, 9, 0, 2027), t, NOW)).toBe('Mon 4 Jan 2027 at 09:00');
  });

  it('says when a run happened and the day something was made', () => {
    expect(runTimeWords(local(12, 4, 9), t, NOW)).toBe('Today 09:00');
    expect(runTimeWords(local(12, 3, 23), t, NOW)).toBe('Yesterday 23:00');
    expect(runTimeWords(local(12, 1, 9), t, NOW)).toBe('Tue 1 Dec 09:00');
    expect(dayMonthWords(local(11, 28, 9), t, NOW)).toBe('28 Nov');
  });

  it('never shows an unknown run error code as a key', () => {
    expect(runErrorWords('SCHEDULE_SEND_FAILED', 'no answer', t)).toBe('Send failed: no answer');
    expect(runErrorWords('SEND_FAILED', 'The Agent did not answer', t)).toBe('The Agent did not answer');
    expect(runErrorWords('SEND_FAILED', null, t)).toBe('SEND_FAILED');
  });
});

describe('buildCronFromSpec / parseCronToSpec', () => {
  const spec = (partial: Partial<typeof DEFAULT_CUSTOM_FREQUENCY>) => ({
    ...DEFAULT_CUSTOM_FREQUENCY,
    ...partial,
  });

  it('round-trips every structured shape', () => {
    const cases: Array<[ReturnType<typeof spec>, string]> = [
      [spec({ repeats: 'hourly', every: 1, minute: 15 }), '15 * * * *'],
      [spec({ repeats: 'hourly', every: 2, minute: 5 }), '5 */2 * * *'],
      [spec({ repeats: 'daily', every: 1, time: '09:00' }), '0 9 * * *'],
      [spec({ repeats: 'daily', every: 2, time: '23:30' }), '30 23 */2 * *'],
      [spec({ repeats: 'weekly', weekdays: [1], time: '10:00' }), '0 10 * * 1'],
      [spec({ repeats: 'weekly', weekdays: [3, 1], time: '10:00' }), '0 10 * * 1,3'],
      [spec({ repeats: 'monthly', every: 1, monthDay: 1, time: '09:00' }), '0 9 1 * *'],
      [spec({ repeats: 'monthly', every: 3, monthDay: 15, time: '09:00' }), '0 9 15 */3 *'],
      [spec({ repeats: 'yearly', month: 6, monthDay: 15, time: '09:00' }), '0 9 15 6 *'],
    ];
    for (const [input, expression] of cases) {
      expect(buildCronFromSpec(input)).toBe(expression);
      expect(parseCronToSpec(expression)).toEqual(
        input.repeats === 'weekly'
          ? { ...input, weekdays: [...input.weekdays].sort((a, b) => a - b) }
          : input,
      );
    }
  });

  it('treats cron Sunday 0 and 7 as the same weekday', () => {
    expect(parseCronToSpec('0 9 * * 0')?.weekdays).toEqual([0]);
    expect(parseCronToSpec('0 9 * * 7')?.weekdays).toEqual([0]);
  });

  it('rejects expressions outside the structured shapes', () => {
    expect(parseCronToSpec('0 9 * * 1-5')).toBeNull();
    expect(parseCronToSpec('@daily')).toBeNull();
    expect(parseCronToSpec('0 9 * *')).toBeNull();
    expect(parseCronToSpec('61 * * * *')).toBeNull();
    expect(parseCronToSpec('0 25 * * *')).toBeNull();
    expect(parseCronToSpec('0 9 32 * *')).toBeNull();
    expect(parseCronToSpec('0 9 1 13 *')).toBeNull();
  });
});

describe('what came of a run, and why an automation stands still', () => {
  const run = (over: Partial<ScheduleRun>) => ({ status: 'failed', summary: null, error_code: null, error_message: null, ...over }) as ScheduleRun;
  const words = (over: Partial<ScheduleRun>) => runOutcomeWords(run(over), t);

  it('words the error, whether the Host sends a code, a message or both', () => {
    expect(words({ error_code: 'SCHEDULE_SEND_FAILED', error_message: 'no answer' })).toBe('Send failed: no answer');
    expect(words({ error_message: 'The Agent did not answer' })).toBe('The Agent did not answer');
    expect(words({ error_message: 'host_restarted_during_execution' })).toBe('Gian restarted while it ran');
    expect(words({ error_message: 'delivery_outcome_uncertain_after_restart' })).toBe('Gian restarted before it knew how it ended');
    expect(words({ status: 'skipped' as ScheduleRun['status'], error_message: 'misfire_skipped' })).toBe('Gian wasn’t running at that time');
  });

  it('the summary comes after the error, and stands for a code without words', () => {
    expect(words({ status: 'succeeded', summary: '212 passed' })).toBe('212 passed');
    expect(words({ error_code: 'SCHEDULE_FORK_FAILED', summary: 'Half done' })).toBe('Fork failed · Half done');
    expect(words({ error_code: 'TURN_FAILED' as ScheduleRun['error_code'], summary: '1 failed: checkout.spec.ts' })).toBe('1 failed: checkout.spec.ts');
    expect(words({ error_code: 'TURN_FAILED' as ScheduleRun['error_code'] })).toBe('TURN_FAILED');
    expect(words({ error_message: 'No room', summary: 'No room' })).toBe('No room');
    expect(words({})).toBeNull();
  });

  it('every state and every reason the Host may send has words', () => {
    const states = ['scheduled', 'starting', 'running', 'waiting_interaction', 'succeeded', 'failed', 'interrupted', 'skipped_overlap', 'skipped', 'missed', 'unknown'];
    for (const state of states) expect(t(runStatusLabelKey(state as ScheduleRun['status'])), state).not.toContain('schedule.');
    for (const reason of ['manual', 'unknown_run', 'lifecycle_blocked', 'invalid_definition'] as const) expect(t(scheduleStatusReasonLabelKey(reason)!), reason).not.toContain('schedule.');
    expect(scheduleStatusReasonLabelKey(null)).toBeNull();
  });
});

describe('formatNextRun', () => {
  const now = Date.parse('2026-09-03T04:00:00.000Z');

  it('renders relative labels for future runs', () => {
    expect(formatNextRun(null, t, now)).toBe('—');
    expect(formatNextRun('2026-09-03T04:00:30.000Z', t, now)).toBe('under a minute');
    expect(formatNextRun('2026-09-03T04:30:00.000Z', t, now)).toBe('in 30m');
    expect(formatNextRun('2026-09-03T09:00:00.000Z', t, now)).toBe('in 5h');
    expect(formatNextRun('2026-09-06T04:00:00.000Z', t, now)).toBe('in 3d');
  });

  it('falls back to the absolute timestamp for past/invalid values', () => {
    expect(formatNextRun('2026-09-01T04:00:00.000Z', t, now)).toMatch(/^(Aug 31|Sep 1)(, \d{4})?, \d{2}:\d{2}$/);
    expect(formatNextRun('not-a-date', t, now)).toBe('not-a-date');
  });
});

describe('formatScheduleDateTime', () => {
  it('formats a deterministic local YYYY-MM-DD HH:mm', () => {
    expect(formatScheduleDateTime('2026-09-03T04:00:00.000Z')).toMatch(/^Sep [23](, \d{4})?, \d{2}:\d{2}$/);
    expect(formatScheduleDateTime('garbage')).toBe('garbage');
  });
});

describe('formatInterval', () => {
  it('picks the largest exact unit', () => {
    expect(formatInterval(86_400_000 * 2)).toBe('2d');
    expect(formatInterval(3_600_000 * 6)).toBe('6h');
    expect(formatInterval(300_000)).toBe('5m');
    expect(formatInterval(390_000)).toBe('7m');
  });
});

describe('interval editor conversion', () => {
  it('splits and rebuilds exact values', () => {
    expect(intervalToParts(3_600_000 * 12)).toEqual({ value: 12, unit: 'hours' });
    expect(intervalToParts(86_400_000)).toEqual({ value: 1, unit: 'days' });
    expect(intervalToParts(900_000)).toEqual({ value: 15, unit: 'minutes' });
    expect(intervalPartsToMs(12, 'hours')).toBe(3_600_000 * 12);
    expect(intervalPartsToMs(2, 'days')).toBe(86_400_000 * 2);
  });
});

describe('local datetime conversion', () => {
  it('round-trips datetime-local values', () => {
    const iso = localInputToInstant('2026-09-05T09:30');
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(instantToLocalInput(iso!)).toBe('2026-09-05T09:30');
    expect(localInputToInstant('')).toBeNull();
  });
});

describe('validateScheduleDraft', () => {
  const base = {
    name: 'Nightly',
    prompt: 'do the thing',
    trigger: { kind: 'cron', expression: '0 9 * * *' } as const,
  };

  it('accepts a complete draft and rejects the broken shapes', () => {
    expect(validateScheduleDraft(base)).toBeNull();
    expect(validateScheduleDraft({ ...base, name: '  ' })).toBe('schedule.form.error.nameRequired');
    expect(validateScheduleDraft({ ...base, prompt: '' })).toBe('schedule.form.error.promptRequired');
    expect(validateScheduleDraft({ ...base, trigger: { kind: 'cron', expression: ' ' } }))
      .toBe('schedule.form.error.cronRequired');
    expect(validateScheduleDraft({ ...base, trigger: { kind: 'once', at: 'nope' } }))
      .toBe('schedule.form.error.onceInvalid');
    expect(validateScheduleDraft({
      ...base,
      trigger: { kind: 'interval', every_ms: 60_000, anchor_at: '2026-09-01T00:00:00.000Z' },
    })).toBe('schedule.form.error.intervalTooShort');
    expect(validateScheduleDraft({
      ...base,
      trigger: { kind: 'interval', every_ms: 300_000, anchor_at: '2026-09-01T00:00:00.000Z' },
    })).toBeNull();
  });
});

describe('runDurationLabel', () => {
  const run = (overrides: Partial<ScheduleRun>): ScheduleRun => overrides as ScheduleRun;

  it('formats start→finish durations', () => {
    expect(runDurationLabel(run({
      started_at: '2026-09-03T04:00:00.000Z',
      finished_at: '2026-09-03T04:00:08.000Z',
    }))).toBe('8s');
    expect(runDurationLabel(run({
      started_at: '2026-09-03T04:00:00.000Z',
      finished_at: '2026-09-03T04:01:03.000Z',
    }))).toBe('1m 03s');
    expect(runDurationLabel(run({ started_at: null, finished_at: null }))).toBeNull();
    expect(runDurationLabel(run({ started_at: '2026-09-03T04:00:00.000Z', finished_at: null }))).toBeNull();
  });
});
