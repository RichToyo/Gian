import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * How long each step of a capture took, from the trigger until its overlay is
 * on screen (v0.8.7). One line per capture for the local log: milliseconds, the
 * number of displays and their sizes. Never pixels, titles or names.
 */

/** What the overlay page measured. `received` is its wall clock, the only one
 *  that two processes share; the other two are durations. */
export interface OverlayPaintReport {
  captureId: string;
  received: number;
  decode: number;
  paint: number;
}

/** Times on the main process's own clock, in the order they happen. */
export interface CaptureMarks {
  trigger: number;
  /** The overlay pages had finished warming up. */
  ready: number;
  /** Gian was out of the picture. */
  hidden: number;
  /** The picture went to the overlay that was shown first. */
  sent: number;
  /** The same moment on the wall clock. */
  sentAt: number;
  shown: number;
  /** Every overlay was on screen. */
  allShown: number;
}

export interface CaptureTimingDetails {
  way: string;
  sizes: readonly string[];
  /** The first capture after the start pays for what later ones find ready. */
  first: boolean;
}

/** A page is not trusted with what ends up in the log, which is three plain
 *  numbers. The capture they belong to is only compared. */
export function paintReport(value: unknown): OverlayPaintReport | null {
  if (!value || typeof value !== 'object') return null;
  const { captureId, received, decode, paint } = value as Record<string, unknown>;
  const duration = (number: unknown): number is number =>
    typeof number === 'number' && Number.isFinite(number) && number >= 0 && number < 60_000;
  return typeof captureId === 'string' && typeof received === 'number' && Number.isFinite(received)
    && duration(decode) && duration(paint)
    ? { captureId, received, decode, paint }
    : null;
}

/** `show` is what is left, so the steps always add up to the total. */
export function captureTimingLine(
  marks: CaptureMarks, report: OverlayPaintReport | null, { way, sizes, first }: CaptureTimingDetails,
): string {
  const ms = (value: number) => Math.max(0, Math.round(value));
  const total = ms(marks.shown - marks.trigger);
  const steps: [string, number][] = [
    ['wait', ms(marks.ready - marks.trigger)],
    ['hide', ms(marks.hidden - marks.ready)],
    ['capture', ms(marks.sent - marks.hidden)],
  ];
  if (report) {
    steps.push(['ipc', ms(report.received - marks.sentAt)], ['decode', ms(report.decode)], ['paint', ms(report.paint)]);
  }
  steps.push(['show', ms(total - steps.reduce((sum, [, value]) => sum + value, 0))]);
  return `[desktop] screenshot shown in ${total} ms (${steps.map(([name, value]) => `${name} ${value}`).join(', ')})`
    + `${sizes.length > 1 ? `, all ${sizes.length} displays in ${ms(marks.allShown - marks.trigger)} ms` : ''}`
    + `; ${sizes.join(' + ')} by ${way}${first ? ', first since the start' : ''}`;
}

/** The Host's log is the one that a packaged app keeps on this Mac. */
export async function logTiming(directory: string, line: string, now = new Date()): Promise<void> {
  console.log(line);
  try {
    await appendFile(join(directory, 'desktop-host.log'), `${now.toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {
    // No log folder (`pnpm dev`): the console has the line.
  }
}
