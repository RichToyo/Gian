/** A moment as a Host sends it: a number, a date with its zone, or one of its
 *  database ("2026-12-26 09:30:05"), which is UTC and has no part of a second.
 *  0: none. */
export function hostTime(value: unknown): number {
  const time = typeof value === 'number' ? value
    : typeof value === 'string' ? Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value) : NaN;
  return Number.isFinite(time) ? time : 0;
}

const AGO = new Intl.RelativeTimeFormat('en');
const UNITS = [['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400], ['hour', 3_600], ['minute', 60], ['second', 1]] as const;

/** How long ago a moment is, as Git says it ("19 hours ago"); empty without one. */
export function agoOf(value: unknown, now = Date.now()): string {
  const at = hostTime(value);
  if (!at) return '';
  const seconds = Math.max(1, Math.round((now - at) / 1000));
  const [unit, size] = UNITS.find(([, length]) => seconds >= length)!;
  return AGO.format(-Math.floor(seconds / size), unit);
}
