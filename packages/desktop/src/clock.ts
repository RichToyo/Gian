/**
 * 12 or 24 hours, as the Mac is set (System Settings > General > Language &
 * Region), for every window (v0.8.5). Read when it is asked for and only read:
 * at a window's start, when the Mac says that its settings changed, and when a
 * window comes to the front.
 */
import { clockHoursOf, type ClockHours } from '@gian/shared';

export const CLOCK_CHANNEL = 'desktop:clock';
export const CLOCK_CHANGED_CHANNEL = 'desktop:clock-changed';

type ReadDefault = (key: string, type: 'boolean' | 'string') => unknown;

/** The switch "24-hour time" where somebody moved it, else what is usual in the region. */
export function macClockHours(read: ReadDefault, systemLocale: () => string): ClockHours {
  if (read('AppleICUForce24HourTime', 'boolean') === true) return 24;
  if (read('AppleICUForce12HourTime', 'boolean') === true) return 12;
  // "en_US", "zh-Hans_CN", "en_US@rg=dezzzz" (English, the region Germany).
  const [name = '', more = ''] = String(read('AppleLocale', 'string') ?? '').split('@');
  const region = /(?:^|;)rg=([a-z]{2}zzzz)/i.exec(more)?.[1];
  for (const tag of [`${name.replaceAll('_', '-')}${region ? `-u-rg-${region}` : ''}`, systemLocale()]) {
    try {
      // The region decides on a Mac, whatever its language: German in the US has 12 hours.
      const [usual] = (new Intl.Locale(tag) as Intl.Locale & { getHourCycles(): string[] }).getHourCycles();
      return usual === 'h11' || usual === 'h12' ? 12 : 24;
    } catch { /* a name nobody knows */ }
  }
  return clockHoursOf();
}

export interface ClockParts {
  read: ReadDefault;
  systemLocale: () => string;
  /** Tells every window. */
  send: (hours: ClockHours) => void;
  /** Each calls back when the setting may have changed. */
  signals: ReadonlyArray<(check: () => void) => void>;
  answer: (hours: () => ClockHours) => void;
}

/** Hands the clock to the windows; a change reaches them once. */
export function followMacClock({ read, systemLocale, send, signals, answer }: ClockParts): void {
  let hours: ClockHours | null = null;
  const check = () => {
    const now = macClockHours(read, systemLocale);
    if (hours !== null && now !== hours) send(now);
    hours = now;
    return now;
  };
  answer(check);
  for (const signal of signals) signal(check);
}
